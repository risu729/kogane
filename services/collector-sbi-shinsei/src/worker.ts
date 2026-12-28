import { storedReportPeriods } from "./monthly-reports";
import {
  CONTAINER_RUN_HEADER,
  ContainerRunOwner,
  endOnAbort,
  type ContainerRun,
} from "../../../packages/collection/src/container-run";
import { safeErrorDetails } from "../../../packages/collector-diagnostics/src/index";
import { MANAGED_RELAY_HOST } from "../../../packages/collection/src/managed-check";
import { createTrace } from "../../../packages/collector-diagnostics/src/trace";
import {
  CollectionLeaseAbort,
  withCollectionLease,
} from "../../../packages/collection/src/schedule-lease";
import {
  readPasswordLogin,
  type RecludatVault,
} from "../../../packages/collection/src/recludat-login";
import {
  scheduledFailure,
  scheduledResult,
  type ScheduledResult,
} from "../../../packages/collection/src/schedule-result";
import { Container, getContainer, type StopParams } from "@cloudflare/containers";
import { createHash, timingSafeEqual } from "node:crypto";
import { collectSbiShinsei, type CollectorOutput } from "./collector";
import { loginCredentialJson } from "./credential";
import {
  containerLifecycleDetails,
  ContainerResponseError,
  containerResponseReason,
  containerStopDetails,
  emitDiagnostic,
  failure,
  safeErrorType,
  stageDiagnostics,
} from "./diagnostics";
import { liveReadsEnabled } from "./read-allowlist";
import {
  dataBucket,
  persistSharedRun,
  sharedRunPersisted,
  type SharedRunSummary,
} from "./shared-collection";
import { describeArtifact, runPrefix } from "./storage";
import { startTcpRelay } from "./tcp-relay";
import type { CollectionFailure, CollectionManifest, CollectionResult, RawArtifact } from "./types";
const MAX_CONTAINER_RESPONSE_BYTES = 10 * 1024 * 1024;
/** Every host a collection reaches. */
export const COLLECTION_HOSTS = [
  "bk.web.sbishinseibank.co.jp",
  "www.sbishinseibank.co.jp",
  "distribute.cafisbrain.com",
  "diproxy.cafisbrain.com",
  "platform-websdk.transmitsecurity.io",
];
const RELAY_HOSTS = new Set(COLLECTION_HOSTS);
/** The name of the container that collected before. */
const CONTAINER_ID = "sbi-shinsei-collection";
/** One container for the source, so a run finds and ends what an interrupted one left. */
const MANAGED_CONTAINER_ID = "sbi-shinsei";
/** Its relay: a host that only the container's own Worker answers. */
const INTERNAL_RELAY_URL = `ws://${MANAGED_RELAY_HOST}/tcp`;
/**
 * The container that collects (`managed.ts`, ADR 0043, amendment of
 * 2026-12-24). It has no region constraint; this only asks for one.
 */
function managedContainer(env: Env) {
  return env.COLLECTOR.getByName(MANAGED_CONTAINER_ID, { locationHint: "apac-ne" });
}
/**
 * The container that collected before (application
 * `kogane-sbi-shinsei-collector-poc-sbishinseicollectorcontainer`). It only
 * stands aside, until its removal.
 */
export class SbiShinseiCollectorContainer extends Container<Env> {
  override defaultPort = 8080;
  override requiredPorts = [8080];
  override sleepAfter = "30s";
  override enableInternet = true;
  override envVars = { TZ: "Asia/Tokyo" };
  readonly #owner = new ContainerRunOwner(this.ctx.storage, {
    running: () => this.ctx.container?.running === true,
    destroy: () => this.destroy(),
    start: () => this.startAndWaitForPorts(),
    reset: () => this.ctx.abort("container_destroy_stuck"),
  });
  /** Starts a fresh container for `run`, ending one an interrupted run left. */
  async beginRun(run: ContainerRun): Promise<void> {
    const { replaced } = await this.#owner.begin(run);
    if (replaced)
      emitDiagnostic("warn", { event: "sbi-shinsei-container-replaced", runId: run.runId });
  }
  /** Stops the container for a run, which collects through the managed one. */
  async standAside(run: ContainerRun): Promise<void> {
    await this.#owner.standAside(run);
  }
  /** Destroys the container unless another run has taken it over. */
  async endRun(runId: string): Promise<{ destroyed: boolean }> {
    return this.#owner.end(runId);
  }
  override async fetch(request: Request): Promise<Response> {
    if (!(await this.#owner.owns(request.headers.get(CONTAINER_RUN_HEADER))))
      return Response.json({ error: "container run superseded" }, { status: 409 });
    return super.fetch(request);
  }
  override onStart(): void {
    emitDiagnostic("log", { event: "sbi-shinsei-container-start" });
  }
  override onStop(params: StopParams): void {
    const details = containerStopDetails(params);
    emitDiagnostic(details.exitCode === 0 ? "log" : "warn", {
      event: "sbi-shinsei-container-stop",
      ...details,
    });
  }
  override onError(error: unknown): void {
    emitDiagnostic("error", {
      event: "sbi-shinsei-container-error",
      ...containerLifecycleDetails(error),
    });
  }
}
export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json({
        ok: true,
        source: "sbi-shinsei",
        schemaVersion: env.COLLECTOR_SCHEMA_VERSION,
        liveReadsEnabled: liveReadsEnabled(),
      });
    }
    if (request.headers.get("upgrade")?.toLowerCase() === "websocket" && url.pathname === "/tcp") {
      return relayTcp(request, env, ctx, url);
    }
    return Response.json({ error: "Not found" }, { status: 404 });
  },
} satisfies ExportedHandler<Env>;
/** Module-only executor; the entrypoint exposes it solely through validated private RPC. */
export async function runCollection(
  env: Env,
  // The hook U06's operations API fills in when it dispatches a run: the
  // operation it accepted and the attempt this invocation is. Both end up in
  // the shared terminal so a run can be traced back to its request.
  identity: {
    operationId?: string;
  } = {},
): Promise<CollectionResult> {
  return withCollectionLease(env, "sbi-shinsei", async (signal) => {
    const startedAt = new Date().toISOString();
    const runId = crypto.randomUUID();
    const attemptId = `attempt-${crypto.randomUUID()}`;
    const diagnostic = stageDiagnostics(runId);
    const prefix = runPrefix(startedAt, runId);
    // U09: decided once per run. `shared` writes the run only into DATA — the
    // staging bucket is not written at all — and skips the central upload
    // (plan 00: one canonical copy; G1-15). `legacy` is byte-for-byte the path
    // this collector has always taken.
    const target = "shared";
    const artifacts = [];
    // Every artifact admitted to this run, kept in memory for the shared-mode
    // terminal; they never include the container handoff.
    const collected: RawArtifact[] = [];
    const failures: CollectionFailure[] = [];
    let usageChecks: CollectorOutput["usageChecks"] = [];
    const container = managedContainer(env);
    // Each end takes a stub of its own: one whose call failed, for example
    // because the object restarted, may not work again.
    const endRun = () => managedContainer(env).endRun(runId);
    endOnAbort(signal, endRun);
    let stage = "credential-validation";
    try {
      stage = "report-inventory";
      const knownReports = await diagnostic.step(stage, () => storedReportPeriods(env.SCHEDULE_DB));
      // Read before a container starts and anything contacts the bank (ADR 0160).
      stage = "login-read";
      const login = await diagnostic.step(stage, () =>
        readPasswordLogin({
          // The generated type knows the binding, not the other repository's entrypoint.
          vault: env.LOGIN as unknown as RecludatVault,
          identity: env.IDENTITY,
          trace: createTrace("sbi-shinsei", runId),
          signal,
        }),
      );
      stage = "credential-validation";
      const output = await diagnostic.step(
        "collection",
        () =>
          collectSbiShinsei({
            credentialJson: loginCredentialJson(login),
            storedReportPeriods: knownReports,
            collectHandoff: async (credentialJson) => {
              stage = "container-start";
              signal.throwIfAborted();
              await diagnostic.step(stage, async () => {
                // Never a browser in both containers: this fails the run before a
                // login if the other one cannot be stopped (ADR 0085).
                try {
                  await getContainer(env.COLLECTOR_CONTAINER, CONTAINER_ID).standAside({
                    runId,
                    startedAt,
                  });
                } catch (error) {
                  emitDiagnostic("error", {
                    event: "sbi-shinsei-container-stand-aside-failed",
                    runId,
                    ...safeErrorDetails(error),
                  });
                  throw error;
                }
                signal.throwIfAborted();
                await container.beginRun({ runId, startedAt });
              });
              signal.throwIfAborted();
              stage = "container-request";
              const relayUrl = new URL(INTERNAL_RELAY_URL);
              relayUrl.searchParams.set("runId", runId);
              const response = await diagnostic.step(stage, async () => {
                const response = await container.fetch(
                  new Request("http://container/collect", {
                    method: "POST",
                    headers: {
                      "content-type": "application/json; charset=utf-8",
                      [CONTAINER_RUN_HEADER]: runId,
                    },
                    body: JSON.stringify({
                      credentialJson,
                      storedReportPeriods: knownReports,
                      relayUrl: relayUrl.href,
                    }),
                  }),
                );
                if (!response.ok) {
                  const reason = await containerResponseReason(response);
                  emitDiagnostic("error", {
                    event: "sbi-shinsei-container-response-failure",
                    runId,
                    httpStatus: response.status,
                    reason,
                  });
                  throw new ContainerResponseError(response.status, reason);
                }
                return response;
              });
              stage = "container-response";
              const handoff = await diagnostic.step(stage, () =>
                readBoundedText(response, MAX_CONTAINER_RESPONSE_BYTES),
              );
              stage = "browser-handoff";
              return handoff;
            },
          }),
        (value) =>
          value.failures.length === 0
            ? "success"
            : value.artifacts.length === 0
              ? "failed"
              : "partial",
      );
      failures.push(...output.failures);
      usageChecks = output.usageChecks;
      for (const artifact of output.artifacts) {
        try {
          artifacts.push(
            // Admission only (dataset, filename and media type are checked):
            // the bytes reach DATA content-addressed when the terminal is
            // written, and nothing is staged. This record describes the
            // capture before its token is stripped; the stored collector
            // manifest's entries are written by `buildSharedRunPlan` from the
            // bytes DATA holds instead.
            (await describeArtifact({ prefix, artifact })).record,
          );
          collected.push(artifact);
        } catch (error) {
          // `r2:<dataset>` is the manifest's operation name for "this artifact
          // was not admitted to the run"; in shared mode that is a validation
          // failure of the artifact itself rather than a staging put.
          failures.push(failure(`r2:${artifact.dataset}`, error));
        }
      }
    } catch (error) {
      // The lease ended while the vault was read. Nothing was asked of the bank.
      if (stage === "login-read" && error instanceof CollectionLeaseAbort) throw error;
      failures.push(failure("collect", error, stage));
    } finally {
      // Emit before teardown and before central import so a later failure cannot hide the cause.
      for (const entry of failures) {
        const { historyScope: _historyScope, ...diagnostic } = entry;
        emitDiagnostic("error", {
          event: "sbi-shinsei-collection-failure",
          runId,
          phase: "collection",
          ...diagnostic,
        });
      }
      emitDiagnostic("log", {
        event: "sbi-shinsei-container-teardown-start",
        runId,
        phase: "teardown",
        collectionFailed: failures.length > 0,
      });
      try {
        const { destroyed } = await diagnostic.step("teardown", endRun);
        emitDiagnostic("log", {
          event: "sbi-shinsei-container-destroyed",
          runId,
          phase: "teardown",
          destroyed,
        });
      } catch (error) {
        emitDiagnostic("warn", {
          event: "sbi-shinsei-container-destroy-failed",
          runId,
          phase: "teardown",
          errorType: safeErrorType(error),
        });
      }
    }
    const completedAt = new Date().toISOString();
    const status =
      failures.length === 0 ? "success" : artifacts.length === 0 ? "failed" : "partial";
    const manifest: CollectionManifest = {
      schemaVersion: env.COLLECTOR_SCHEMA_VERSION,
      source: "sbi-shinsei",
      runId,
      startedAt,
      completedAt,
      status,
      liveReadsEnabled: liveReadsEnabled(),
      artifacts,
      failures,
    };
    let manifestKey: string;
    let shared: SharedRunSummary | undefined;
    {
      // U09: the run's completion record is the terminal this Worker writes into
      // DATA, after the content-addressed objects; the staging bucket is not
      // written and the central upload is skipped, so exactly one copy exists
      // and the Processor reads it (G1-15). Source collection and persistence
      // are separate outcomes.
      diagnostic.terminal(status);
      shared = await diagnostic.step("shared-persist", () =>
        persistSharedRun(dataBucket(env.DATA), {
          manifest,
          artifacts: collected,
          usageChecks,
          identity: {
            attemptId,
            ...(identity.operationId === undefined ? {} : { operationId: identity.operationId }),
          },
        }),
      );
      emitDiagnostic(sharedRunPersisted(shared) ? "log" : "error", {
        event: "sbi-shinsei-shared-persist",
        runId,
        phase: "shared-persist",
        outcome: shared.outcome,
        objectCount: shared.objectCount,
        waitingForHuman: shared.waitingForHuman,
        ...(shared.reasonCode ? { errorCode: shared.reasonCode } : {}),
      });
      // No terminal means the run did not finish persisting; it is never
      // reported as stored (G1-01).
      if (!sharedRunPersisted(shared)) throw new Error("shared_persist_incomplete");
      // The collector manifest lives in DATA, content-addressed, like every
      // other artifact of the run.
      manifestKey = shared.manifestObjectKey;
    }
    emitDiagnostic("log", {
      event: "sbi-shinsei-collection-stored",
      runId,
      status,
      artifactCount: artifacts.length,
      failureCount: failures.length,
      liveReadsEnabled: manifest.liveReadsEnabled,
      manifestKey,
      collectionTarget: target,
      ...(shared ? { terminalKey: shared.terminalKey, terminalDigest: shared.terminalDigest } : {}),
    });
    return {
      ...manifest,
      failures: manifest.failures.map(({ historyScope: _historyScope, ...failure }) => failure),
      manifestKey,
    };
  });
}
async function readBoundedText(response: Response, maximumBytes: number): Promise<string> {
  const declared = response.headers.get("content-length");
  if (declared && Number(declared) > maximumBytes) {
    throw new Error("SBI Shinsei container response exceeded byte limit");
  }
  if (!response.body) throw new Error("SBI Shinsei container response was empty");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maximumBytes) {
        await reader.cancel();
        throw new Error("SBI Shinsei container response exceeded byte limit");
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } finally {
    reader.releaseLock();
  }
}
async function relayTcp(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  url: URL,
): Promise<Response> {
  if (!(await validRelayBearer(request, env.RELAY_TOKEN))) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  return openRelay(env, ctx, url, RELAY_HOSTS);
}
/** Opens the tunnel a relay request names, if it leads to one of `hosts`. */
export function openRelay(
  env: Env,
  ctx: Pick<ExecutionContext, "waitUntil">,
  url: URL,
  hosts: ReadonlySet<string>,
): Response {
  const hostname = url.searchParams.get("host") ?? "";
  const port = Number(url.searchParams.get("port"));
  if (!hosts.has(hostname) || port !== 443) {
    return Response.json({ error: "Target denied" }, { status: 403 });
  }
  // Only the collector-generated UUID is eligible for correlation, never a URL/token.
  const runIdValue = url.searchParams.get("runId");
  const runId =
    runIdValue &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(runIdValue)
      ? runIdValue
      : undefined;
  const relayIdValue = url.searchParams.get("relayId");
  const relayId =
    relayIdValue &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(relayIdValue)
      ? relayIdValue
      : undefined;
  const pair = new WebSocketPair();
  const client = pair[0];
  const server = pair[1];
  server.accept();
  startTcpRelay({
    connect: () => (env.MESH as VpcNetworkBinding).connect({ hostname, port }),
    server,
    waitUntil: (promise) => ctx.waitUntil(promise),
    ...(runId ? { runId } : {}),
    ...(relayId ? { relayId } : {}),
  });
  return new Response(null, { status: 101, webSocket: client });
}
async function validRelayBearer(request: Request, expected: string | undefined): Promise<boolean> {
  if (!expected || expected.length < 32) return false;
  const authorization = request.headers.get("authorization") ?? "";
  const provided = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  const providedHash = createHash("sha256").update(provided).digest();
  const expectedHash = createHash("sha256").update(expected).digest();
  return timingSafeEqual(providedHash, expectedHash);
}
interface VpcNetworkBinding extends Fetcher {
  connect(address: SocketAddress | string, options?: SocketOptions): Socket;
}

/** Private service-binding collection; public HTTP cannot invoke collection. */
export async function alarmCollection(
  env: Env,
  _cron: string,
  _scheduledTime: number,
): Promise<ScheduledResult> {
  try {
    return scheduledResult(await runCollection(env));
  } catch (error) {
    return scheduledFailure(error);
  }
}
