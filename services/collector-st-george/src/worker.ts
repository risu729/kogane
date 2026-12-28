import {
  CONTAINER_RUN_HEADER,
  ContainerRunOwner,
  endOnAbort,
  type ContainerRun,
} from "../../../packages/collection/src/container-run";
import { withCollectionLease } from "../../../packages/collection/src/schedule-lease";
import {
  scheduledFailure,
  type ScheduledResult,
} from "../../../packages/collection/src/schedule-result";
import { Container, getContainer } from "@cloudflare/containers";
import { DurableObject } from "cloudflare:workers";
import {
  createDiagnostics,
  safeErrorDetails,
} from "../../../packages/collector-diagnostics/src/index";
import { createTrace } from "../../../packages/collector-diagnostics/src/trace";
import {
  readPasswordLogin,
  type RecludatVault,
} from "../../../packages/collection/src/recludat-login";
import { emitDiagnostic } from "./log";
import { logStGeorgeResult, stGeorgeScheduledResult } from "./result";
import type { R2BucketLike } from "../../../packages/collection/src/index";
import { persistSharedRun } from "./shared-collection";
import { requestCollection } from "./container-request";
import type { StatementArchive } from "./statements";
import { startTcpRelay } from "./tcp-relay";
import {
  authorized,
  CollectionCoordinator,
  loginCredential,
  type BeginLogin,
  type CollectionOutput,
  type StateStorage,
} from "./worker-policy";

const RELAY_HOSTS = new Set([
  "ibanking.stgeorge.com.au",
  "www.stgeorge.com.au",
  "webapps.stgeorge.com.au",
  "digital-api.stgeorge.com.au",
]);
/** This Worker's own public host, the only one a relay check may reach. */
export const OWN_HOST = "kogane-st-george-collector.takuanimal.workers.dev";
/** One container for the source, so a run finds and ends what an interrupted one left. */
const CONTAINER_ID = "st-george-collection";
/**
 * The container that will take over the collection (`managed.ts`, ADR 0043,
 * amendment of 2026-12-24). It has no region constraint; this only asks for one.
 */
export function managedContainer(env: Env) {
  return env.COLLECTOR.getByName("st-george", { locationHint: "apac-ne" });
}
export class StGeorgeCollectorContainer extends Container<Env> {
  override defaultPort = 8080;
  override requiredPorts = [8080];
  override sleepAfter = "30s";
  override enableInternet = true;
  override envVars = { TZ: "Australia/Sydney" };
  readonly #owner = new ContainerRunOwner(this.ctx.storage, {
    running: () => this.ctx.container?.running === true,
    destroy: () => this.destroy(),
    start: () => this.startAndWaitForPorts(),
    reset: () => this.ctx.abort("container_destroy_stuck"),
  });
  /** Starts a fresh container for `run`, ending one an interrupted run left. */
  async beginRun(run: ContainerRun): Promise<void> {
    const { replaced } = await this.#owner.begin(run);
    if (replaced) emitDiagnostic("warn", { event: "st-george-container-replaced", ...run });
  }
  /** Stops the container for a run that collects through the managed one. */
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
}

/** One named object serializes every trigger and persists uncertainty across eviction. */
export class StGeorgeCollectionState extends DurableObject<Env> {
  private readonly coordinator: CollectionCoordinator;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.coordinator = new CollectionCoordinator(
      ctx.storage as unknown as StateStorage,
      (runId, archive, begin) =>
        withCollectionLease(env, "st-george", (signal) =>
          collect(env, runId, archive, begin, signal),
        ),
      (run) => persistSharedRun(env.DATA as unknown as R2BucketLike, run),
    );
  }
  override async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (request.method !== "POST" || !["/trigger", "/operator-trigger"].includes(path))
      return Response.json({ error: "not-found" }, { status: 404 });
    try {
      const result = await this.coordinator.trigger({
        operatorRequested: path === "/operator-trigger",
      });
      logStGeorgeResult(result);
      return Response.json(result, {
        status:
          result.status === "busy" || result.status === "blocked" || result.status === "paused"
            ? 409
            : result.status === "failed"
              ? 503
              : 200,
      });
    } catch {
      // Never forward provider text, exception details, or credentials to the caller.
      logStGeorgeResult({ status: "failed", reason: "state-unavailable" });
      return Response.json({ status: "failed", reason: "state-unavailable" }, { status: 503 });
    }
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health")
      return Response.json({
        ok: true,
        source: "st-george",
        schemaVersion: env.COLLECTOR_SCHEMA_VERSION,
      });
    if (request.headers.get("upgrade")?.toLowerCase() === "websocket" && url.pathname === "/tcp") {
      return relayTcp(request, env, ctx, url);
    }
    // Collection is requested through the operations API (ADR 0069,
    // 2026-11-08 amendment), which reaches this Worker only over the private
    // `ScheduledCollection` binding. There is no public trigger.
    return Response.json({ error: "not-found" }, { status: 404 });
  },
} satisfies ExportedHandler<Env>;

function collectionConfiguration(env: Env) {
  const egress: string = env.EGRESS_MODE;
  if (egress !== "direct" && egress !== "tamia") throw new Error("invalid-configuration");
  let relay: { relayUrl: string; relayToken: string } | undefined;
  if (egress === "tamia") {
    let url: URL;
    try {
      url = new URL(env.RELAY_PUBLIC_URL);
    } catch {
      throw new Error("invalid-configuration");
    }
    if (
      url.protocol !== "wss:" ||
      url.hostname !== OWN_HOST ||
      url.pathname !== "/tcp" ||
      url.port ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !env.RELAY_TOKEN ||
      env.RELAY_TOKEN.length < 32
    )
      throw new Error("invalid-configuration");
    relay = { relayUrl: url.href, relayToken: env.RELAY_TOKEN };
  }
  return { egress, relay };
}

async function collect(
  env: Env,
  runId: string,
  archive: StatementArchive,
  begin: BeginLogin,
  signal: AbortSignal,
): Promise<CollectionOutput> {
  // After the lease was claimed: of two runs, the later holds the lease.
  const startedAt = new Date().toISOString();
  const diagnostic = createDiagnostics("st-george", runId);
  const { egress, relay } = await diagnostic.step("configuration", () =>
    collectionConfiguration(env),
  );
  // Read once, before a container starts and anything contacts the bank (ADR 0160).
  const credential = await diagnostic.step("login-read", async () =>
    loginCredential(
      await readPasswordLogin({
        // The generated type knows the binding, not the other repository's entrypoint.
        vault: env.LOGIN as unknown as RecludatVault,
        identity: env.IDENTITY,
        trace: createTrace("st-george", runId),
        signal,
      }),
    ),
  );
  // Never a browser in both containers: this fails the run before a login if the
  // other one cannot be stopped (ADR 0085). It comes before `begin`, so such a
  // run keeps a login pause.
  try {
    await managedContainer(env).standAside({ runId, startedAt });
  } catch (error) {
    emitDiagnostic("error", {
      event: "st-george-managed-container",
      phase: "stand-aside-failed",
      runId,
      ...safeErrorDetails(error),
    });
    throw error;
  }
  signal.throwIfAborted();
  await begin(credential);
  const container = getContainer(env.COLLECTOR_CONTAINER, CONTAINER_ID);
  endOnAbort(signal, () => container.endRun(runId));
  try {
    signal.throwIfAborted();
    await diagnostic.step("container-start", () => container.beginRun({ runId, startedAt }));
    signal.throwIfAborted();
    const output = await requestCollection(
      (body) =>
        diagnostic.step("container-request", () =>
          container.fetch(
            new Request("http://container/collect", {
              method: "POST",
              headers: { "content-type": "application/json", [CONTAINER_RUN_HEADER]: runId },
              body: JSON.stringify(body),
            }),
          ),
        ),
      // The container's `collector-trace` lines carry this run's id
      // (ADR 0135); its relay URL takes no query.
      { credential, egress, ...relay, runId },
      archive,
      (read) => diagnostic.step("browser-collection", read),
    );
    if (output.status === "failed")
      diagnostic.failure("browser-collection", new Error(output.reason));
    diagnostic.finish(output.status);
    return output;
  } catch (error) {
    diagnostic.finish("failed");
    throw error;
  } finally {
    // The process owns the credentials and ephemeral browser; tear it down on every path.
    try {
      await diagnostic.step("container-destroy", () => container.endRun(runId));
    } catch {
      try {
        console.warn(JSON.stringify({ event: "st-george-container-destroy-failed" }));
      } catch {
        /* Logging cannot replace a collected result or original error. */
      }
    }
  }
}

interface VpcNetworkBinding extends Fetcher {
  connect(address: SocketAddress | string, options?: SocketOptions): Socket;
}
function relayTcp(request: Request, env: Env, ctx: ExecutionContext, url: URL): Response {
  if (!authorized(request, env.RELAY_TOKEN))
    return Response.json({ error: "unauthorized" }, { status: 401 });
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
  const port = url.searchParams.get("port");
  if (!hosts.has(hostname) || port !== "443")
    return Response.json({ error: "target-denied" }, { status: 403 });
  const pair = new WebSocketPair();
  pair[1].accept();
  startTcpRelay({
    connect: () => (env.TAMIA as VpcNetworkBinding).connect({ hostname, port: 443 }),
    server: pair[1],
    waitUntil: (promise) => ctx.waitUntil(promise),
  });
  return new Response(null, { status: 101, webSocket: pair[0] });
}

/**
 * Private service-binding collection. `operatorRequested` is an accepted
 * operations-API request: the operator's explicit decision to try one login
 * again after a refused or challenged one. The alarm never sets it.
 */
export async function alarmCollection(
  env: Env,
  _cron: string,
  _scheduledTime: number,
  options: { operatorRequested?: boolean } = {},
): Promise<ScheduledResult> {
  try {
    const state = env.SESSION_STATE.get(env.SESSION_STATE.idFromName("st-george"));
    const path = options.operatorRequested ? "/operator-trigger" : "/trigger";
    const response = await state.fetch(new Request(`https://state${path}`, { method: "POST" }));
    return stGeorgeScheduledResult(await response.json());
  } catch (error) {
    return scheduledFailure(error);
  }
}
