import {
  LoginReadFailure,
  readPasswordLogin,
  type RecludatVault,
} from "../../../packages/collection/src/recludat-login";
import { withCollectionLease } from "../../../packages/collection/src/schedule-lease";
import {
  scheduledFailure,
  scheduledResult,
  type ScheduledResult,
} from "../../../packages/collection/src/schedule-result";
import { objectKey } from "../../../packages/collection/src/index";
import {
  CONTAINER_RUN_HEADER,
  ContainerRunOwner,
  endOnAbort,
  type ContainerRun,
} from "../../../packages/collection/src/container-run";
import { MANAGED_RELAY_HOST } from "../../../packages/collection/src/managed-check";
import { Container, getContainer } from "@cloudflare/containers";
import { createHash, timingSafeEqual } from "node:crypto";
import {
  closedErrorName,
  closedErrorType,
  createDiagnostics,
  safeErrorDetails,
} from "../../../packages/collector-diagnostics/src/index";
import { createTrace } from "../../../packages/collector-diagnostics/src/trace";
import { logEvent, relayRunId, withRunId } from "./log-context";
import {
  artifactFilename,
  assertCanonicalMonths,
  GLOBALPASS_CONTAINER_FAILURE_CODES,
  GLOBALPASS_CONTAINER_STAGES,
  GLOBALPASS_DATASET,
  GLOBALPASS_MEDIA_TYPE,
  GLOBALPASS_PAGINATION_STATUS,
  GLOBALPASS_SCHEMA_VERSION,
  collectionModeFor,
  safeMonth,
  selectedMonthsForMode,
  strictCollectionStatus,
  type CollectionFailure,
  type CollectionManifest,
  type CollectionMode,
  type ContainerRecord,
  type StoredArtifact,
} from "./model";
import {
  ACTIVITY_PAGE_CAP,
  monthCoverageCode,
  readActivityPage,
  type CapturedActivityPage,
} from "./pagination";
import {
  globalPassRefusalShape,
  sanitizeGlobalPassActivityHtml,
  sanitizerCode,
  sanitizerExpectation,
} from "./sanitize";
import {
  dataBucket,
  persistSharedRun,
  sharedRunPersisted,
  sharedOutcome,
  type SharedCapture,
  type SharedRunSummary,
} from "./shared-collection";
const GLOBALPASS_HOST = "www.debit.vpass.ne.jp";
const TURNSTILE_HOST = "challenges.cloudflare.com";
const TURNSTILE_HELPER_HOST = "brunhild.challenges.cloudflare.com";
const PROBE_EGRESS_HOST = "kogane-globalpass-collector-poc.takuanimal.workers.dev";
/** Every host a collection reaches. */
export const COLLECTION_HOSTS = [GLOBALPASS_HOST, TURNSTILE_HOST, TURNSTILE_HELPER_HOST];
const RELAY_HOSTS = new Set([...COLLECTION_HOSTS, PROBE_EGRESS_HOST]);
const MAX_NDJSON_LINE_BYTES = 3 * 1024 * 1024;
const CONTAINER_ID = "prestia-globalpass-read-only-v20";
/** The Durable Object-managed container's name (`managed.ts`). */
const MANAGED_CONTAINER_ID = "prestia-globalpass";
/** Its relay: a host that only the container's own Worker answers. */
const INTERNAL_RELAY_URL = `ws://${MANAGED_RELAY_HOST}/tcp`;
/**
 * The container that collects (ADR 0043, amendment of 2026-12-24). It has no
 * region constraint; this only asks for one.
 */
function managedContainer(env: Env) {
  return env.COLLECTOR.getByName(MANAGED_CONTAINER_ID, { locationHint: "apac-ne" });
}
/**
 * The container that collected before (application
 * `kogane-globalpass-collector-poc`). It only stands aside, until its removal.
 */
export class GlobalPassCollectorContainer extends Container<Env> {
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
      logEvent(
        "warn",
        JSON.stringify({ event: "globalpass-container-replaced", runId: run.runId }),
      );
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
    console.log(JSON.stringify({ event: "globalpass-container-start" }));
  }
  override onStop(): void {
    console.log(JSON.stringify({ event: "globalpass-container-stop" }));
  }
  override onError(error: unknown): void {
    logEvent(
      "error",
      JSON.stringify({
        event: "globalpass-container-error",
        ...safeErrorDetails(error),
      }),
    );
  }
}
export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json({
        ok: true,
        source: "prestia-globalpass",
        schemaVersion: env.COLLECTOR_SCHEMA_VERSION,
      });
    }
    if (request.method === "GET" && url.pathname === "/egress") {
      return Response.json(
        {
          ip: request.headers.get("cf-connecting-ip"),
          country: request.cf?.country ?? null,
          colo: request.cf?.colo ?? null,
          asn: request.cf?.asn ?? null,
          httpProtocol: request.cf?.httpProtocol ?? null,
        },
        { headers: { "cache-control": "no-store" } },
      );
    }
    if (request.headers.get("upgrade")?.toLowerCase() === "websocket" && url.pathname === "/tcp") {
      return relayTcp(request, env, ctx, url);
    }
    return Response.json({ error: "Not found" }, { status: 404 });
  },
} satisfies ExportedHandler<Env>;
type CollectionResult = CollectionManifest & {
  manifestKey: string;
  /** What `persistRun` did in the DATA bucket. */
  shared?: SharedRunSummary;
};
/** Module-only executor; the entrypoint exposes it solely through validated private RPC. */
export async function runCollection(
  env: Env,
  mode: CollectionMode,
  // The hook U06's operations API fills in when it dispatches a run: the
  // operation it accepted. It ends up in the shared terminal so a run can be
  // traced back to its request.
  identity: {
    operationId?: string;
  } = {},
): Promise<CollectionResult> {
  return withCollectionLease(env, "prestia-globalpass", async (signal) => {
    const startedAt = new Date().toISOString();
    const runId = crypto.randomUUID();
    // Each end takes a stub of its own: one whose call failed, for example
    // because the object restarted, may not work again.
    const endRun = () => managedContainer(env).endRun(runId);
    endOnAbort(signal, endRun);
    const diagnostics = createDiagnostics("prestia-globalpass", runId);
    try {
      const result = await collectWithContainer(
        env,
        mode,
        managedContainer(env),
        startedAt,
        runId,
        diagnostics,
        signal,
        identity,
      );
      diagnostics.finish(result.status);
      return result;
    } catch (error) {
      diagnostics.failure("collection", error);
      diagnostics.finish("failed");
      throw error;
    } finally {
      try {
        const { destroyed } = await diagnostics.step("container-destroy", endRun);
        logEvent(
          "log",
          JSON.stringify({
            event: "globalpass-collection-container-destroyed",
            runId,
            mode,
            destroyed,
          }),
        );
      } catch (error) {
        logEvent(
          "warn",
          JSON.stringify({
            event: "globalpass-collection-container-destroy-failed",
            runId,
            mode,
            ...safeErrorDetails(error),
          }),
        );
      }
    }
  });
}
async function collectWithContainer(
  env: Env,
  mode: CollectionMode,
  container: ReturnType<typeof managedContainer>,
  startedAt: string,
  runId: string,
  diagnostics: ReturnType<typeof createDiagnostics>,
  signal: AbortSignal,
  identity: {
    operationId?: string;
  },
): Promise<CollectionResult> {
  const attemptId = `attempt-${crypto.randomUUID()}`;
  // U09: decided once per run. `shared` writes the run only into DATA — the
  // staging bucket is not written at all — and skips the central upload
  // (plan 00: one canonical copy; G1-15). `legacy` is byte-for-byte the path
  // this collector has always taken.
  const target = "shared";
  const artifacts: StoredArtifact[] = [];
  // The sanitized page of every month admitted to the run, kept in memory for
  // the shared-mode terminal. The unredacted page is never retained.
  const captures: SharedCapture[] = [];
  const failures: CollectionFailure[] = [];
  let availableMonths: string[] = [];
  let selectedMonths: string[] = [];
  let runtimeRevision: string | undefined;
  let metadataSeen = false;
  let containerErrorSeen = false;
  let logoutFailed: boolean | undefined;
  let streamStarted = false;
  const attemptedMonths = new Set<string>();
  // The month whose pages are arriving. A month starts with its page 1 and is
  // decided (`monthCoverageCode`) when the next month starts, the container
  // reports an error, or the stream ends.
  let walk:
    | {
        month: string;
        monthIndex: number;
        pageCount: number;
        pages: CapturedActivityPage[];
      }
    | undefined;
  const walkFinished = (current: NonNullable<typeof walk>): boolean =>
    current.pages.length === Math.min(current.pageCount, ACTIVITY_PAGE_CAP);
  const finishMonth = (): void => {
    if (!walk) return;
    const code = monthCoverageCode(walk.pages);
    // Counts and a closed code only: the month's position, never the month.
    logEvent(
      "log",
      JSON.stringify({
        event: "globalpass-activity-coverage",
        runId,
        monthIndex: walk.monthIndex,
        pagesCaptured: walk.pages.length,
        walkPageCount: walk.pageCount,
        ...(code ? { errorCode: code } : {}),
      }),
    );
    if (code) {
      failures.push({
        operation: "pagination",
        errorType: "PaginationError",
        errorCode: code,
        artifactKey: artifactFilename(walk.month),
      });
    }
    walk = undefined;
  };
  try {
    signal.throwIfAborted();
    // Read before a container starts and anything contacts the provider (ADR 0160).
    const { username, password } = await readPasswordLogin({
      // The generated type knows the binding, not the other repository's entrypoint.
      vault: env.LOGIN as unknown as RecludatVault,
      identity: env.IDENTITY,
      trace: createTrace("prestia-globalpass", runId),
      signal,
    });
    await diagnostics.step("container-start", async () => {
      // Never a browser in both containers: this fails the run before a login
      // if the other one cannot be stopped (ADR 0085).
      try {
        await getContainer(env.COLLECTOR_CONTAINER, CONTAINER_ID).standAside({ runId, startedAt });
      } catch (error) {
        logEvent(
          "error",
          JSON.stringify({
            event: "globalpass-container-stand-aside-failed",
            runId,
            ...safeErrorDetails(error),
          }),
        );
        throw error;
      }
      signal.throwIfAborted();
      await container.beginRun({ runId, startedAt });
    });
    signal.throwIfAborted();
    const response = await diagnostics.step("container-request", async () => {
      const result = await container.fetch(
        new Request("http://container/collect", {
          method: "POST",
          headers: { "content-type": "application/json", [CONTAINER_RUN_HEADER]: runId },
          body: JSON.stringify({
            mode,
            user: username,
            password,
            relayUrl: withRunId(INTERNAL_RELAY_URL, runId),
          }),
        }),
      );
      if (!result.ok || !result.body) {
        throw Object.assign(new Error("GLOBAL PASS container request failed"), {
          httpStatus: result.status,
        });
      }
      return result;
    });
    streamStarted = true;
    for await (const record of readNdjson(response.body!)) {
      if (record.type === "logout") {
        if (
          !metadataSeen ||
          containerErrorSeen ||
          logoutFailed !== undefined ||
          attemptedMonths.size !== selectedMonths.length ||
          !walk ||
          !walkFinished(walk)
        )
          throw new CollectionContractError();
        finishMonth();
        logoutFailed = record.failed;
        continue;
      }
      if (logoutFailed !== undefined && record.type !== "error")
        throw new CollectionContractError();
      if (record.type === "metadata") {
        if (metadataSeen || containerErrorSeen) throw new CollectionContractError();
        try {
          assertCanonicalMonths(record.availableMonths, "availableMonths");
          assertCanonicalMonths(record.selectedMonths, "selectedMonths");
        } catch {
          throw new CollectionContractError();
        }
        const expected = selectedMonthsForMode(mode, record.availableMonths);
        if (!sameStrings(record.selectedMonths, expected)) {
          throw new CollectionContractError();
        }
        availableMonths = [...record.availableMonths];
        selectedMonths = [...record.selectedMonths];
        runtimeRevision = record.runtimeRevision;
        metadataSeen = true;
        continue;
      }
      if (record.type === "error") {
        if (containerErrorSeen) throw new CollectionContractError();
        containerErrorSeen = true;
        // The closed code is the diagnostic's `code`, so the Worker's log line
        // names the failed step instead of `category: unknown`.
        diagnostics.failure(
          "browser-collection",
          Object.assign(new Error(record.errorCode), {
            name: record.errorType,
            code: record.errorCode,
          }),
        );
        failures.push({
          operation: record.operation,
          errorType: record.errorType,
          errorCode: record.errorCode,
          ...(record.stage === undefined ? {} : { stage: record.stage }),
          ...(record.challengeAttempts === undefined
            ? {}
            : { challengeAttempts: record.challengeAttempts }),
          ...(record.lastHttpStatus === undefined ? {} : { lastHttpStatus: record.lastHttpStatus }),
        });
        // The container stopped; a month it was walking is decided on the
        // pages it sent, after the container's own failure.
        finishMonth();
        continue;
      }
      if (!metadataSeen || containerErrorSeen) throw new CollectionContractError();
      const month = safeMonth(record.month);
      if (record.page === 1) {
        // A new month: the previous one must have sent every page it said it
        // would walk, and months arrive in selected order, once each.
        if (walk && !walkFinished(walk)) throw new CollectionContractError();
        finishMonth();
        const expectedMonth = selectedMonths[attemptedMonths.size];
        if (
          month !== expectedMonth ||
          !selectedMonths.includes(month) ||
          attemptedMonths.has(month)
        ) {
          throw new CollectionContractError();
        }
        attemptedMonths.add(month);
        walk = {
          month,
          monthIndex: attemptedMonths.size - 1,
          pageCount: record.pageCount,
          pages: [],
        };
      } else if (
        !walk ||
        walk.month !== month ||
        record.page !== walk.pages.length + 1 ||
        record.pageCount !== walk.pageCount ||
        record.page > Math.min(walk.pageCount, ACTIVITY_PAGE_CAP)
      ) {
        throw new CollectionContractError();
      }
      const artifactKey = artifactFilename(month, record.page);
      // Read before sanitizing, so a refused page still counts in its month's
      // decision. Counts only: the log line carries the month's position in
      // the run and the page's position in the walk, never the month, and no
      // provider text.
      const read = readActivityPage(record.html);
      walk.pages.push({ page: record.page, pageCount: record.pageCount, read });
      logEvent(
        "log",
        JSON.stringify({
          event: "globalpass-activity-pages",
          runId,
          monthIndex: walk.monthIndex,
          page: record.page,
          walkPageCount: record.pageCount,
          statedTotal: read.statedTotal,
          pageIndex: read.pageIndex,
          pageCount: read.pageCount,
          statementBlocks: read.statementBlocks,
        }),
      );
      let sanitizedHtml: string;
      try {
        sanitizedHtml = sanitizeGlobalPassActivityHtml(record.html);
      } catch (error) {
        // Counts, booleans and closed codes only: which expectation failed and
        // what the refused page's markup looked like, never its text.
        diagnostics.failure("artifact-write", error, {
          shape: globalPassRefusalShape(record.html, error),
        });
        const expectation = sanitizerExpectation(error);
        failures.push({
          ...collectionFailure(
            "sanitization",
            error,
            sanitizerCode(error) ?? "html_sanitization_failed",
            artifactKey,
          ),
          ...(expectation ? { expectationCode: expectation } : {}),
        });
        continue;
      }
      try {
        artifacts.push(
          // The manifest entry only: the bytes reach DATA content-addressed
          // when the terminal is written, and nothing is staged.
          (await describeHtml(month, record.page, sanitizedHtml)).record,
        );
        captures.push({ month, page: record.page, sanitizedHtml });
      } catch (error) {
        failures.push(collectionFailure("r2", error, "artifact_store_failed", artifactKey));
      }
    }
    // The stream ended without a container error: the last month must have
    // sent every page it said it would walk.
    if (walk && !walkFinished(walk)) throw new CollectionContractError();
  } catch (error) {
    const loginError = error instanceof LoginReadFailure ? error.code : undefined;
    if (loginError)
      logEvent(
        "error",
        JSON.stringify({ event: "globalpass-login-read-failed", runId, errorCode: loginError }),
      );
    else diagnostics.failure("browser-collection", error);
    failures.push(
      loginError
        ? collectionFailure("login-read", error, loginError)
        : collectionFailure(
            streamStarted ? "contract" : "browser-collection",
            error,
            streamStarted ? "container_contract_invalid" : "browser_collection_failed",
          ),
    );
  }
  // A month still open here was cut short by a contract failure; it is
  // decided on the pages that arrived, after the contract entry.
  finishMonth();
  if (!metadataSeen && failures.length === 0) {
    failures.push(
      collectionFailure("contract", new CollectionContractError(), "container_contract_invalid"),
    );
  }
  const storedMonths = new Set(artifacts.map((artifact) => artifact.month));
  const failedArtifactKeys = new Set(
    failures.flatMap((failure) => (failure.artifactKey ? [failure.artifactKey] : [])),
  );
  for (const month of selectedMonths) {
    const artifactKey = artifactFilename(month);
    if (!storedMonths.has(month) && !failedArtifactKeys.has(artifactKey)) {
      failures.push({
        operation: "contract",
        errorType: "CollectionContractError",
        errorCode: "selected_month_missing",
        artifactKey,
      });
    }
  }
  const { status, captureComplete } = strictCollectionStatus(artifacts, failures, selectedMonths);
  const manifest: CollectionManifest = {
    schemaVersion: GLOBALPASS_SCHEMA_VERSION,
    source: "prestia-globalpass",
    runtimeRevision,
    runId,
    mode,
    startedAt,
    completedAt: new Date().toISOString(),
    status,
    availableMonths,
    selectedMonths,
    captureComplete,
    paginationStatus: GLOBALPASS_PAGINATION_STATUS,
    artifacts,
    failures,
    ...(logoutFailed === undefined ? {} : { logoutFailed }),
  };
  const manifestJson = JSON.stringify(manifest);
  {
    // U09: the run's completion record is the terminal this Worker writes into
    // DATA, after the content-addressed objects; the staging bucket is not
    // written and the central upload is skipped, so exactly one copy exists
    // and the Processor reads it (G1-15). Reported under the existing
    // `central-import` stage: it is the same step in the run's life, and the
    // log line below carries `collectionTarget` and `sharedOutcome` so the two
    // paths stay distinguishable.
    const shared = await diagnostics.step("central-import", () =>
      persistSharedRun(dataBucket(env.DATA), {
        manifest,
        manifestJson,
        captures,
        identity: {
          attemptId,
          ...(identity.operationId === undefined ? {} : { operationId: identity.operationId }),
        },
      }),
    );
    // The collector manifest lives in DATA, content-addressed, like every
    // other artifact of the run.
    const manifestKey = shared.manifestObjectKey;
    logEvent(
      sharedRunPersisted(shared) ? "log" : "error",
      JSON.stringify({
        event: "globalpass-collection-stored",
        runId,
        mode,
        status,
        artifactCount: artifacts.length,
        failureCount: failures.length,
        logoutFailed: logoutFailed === true,
        coverageStatus: sharedOutcome(manifest).coverageStatus,
        unitCoverageStatus: sharedOutcome(manifest).unitCoverageStatus,
        coverageReason: status === "failed" ? "collection-unavailable" : "rolling-window",
        manifestKey,
        collectionTarget: target,
        sharedOutcome: shared.outcome,
        terminalKey: shared.terminalKey,
        terminalDigest: shared.terminalDigest,
        ...(shared.reasonCode ? { errorCode: shared.reasonCode } : {}),
      }),
    );
    // No terminal means the run did not finish persisting; it is never reported
    // as stored (G1-01).
    if (!sharedRunPersisted(shared)) throw new Error("globalpass_shared_persist_incomplete");
    return { ...manifest, manifestKey, shared };
  }
}
/**
 * The manifest entry of one month's page, without writing it anywhere. The
 * bytes reach DATA content-addressed when the terminal is written (U09) and
 * nothing is staged, so the entry names that object
 * (`objects/<2 hex>/<sha256>`), the key the terminal's `storageRef` gives the
 * same bytes. Until 2026-11-08 it named a run-prefix staging key
 * (`raw/prestia-globalpass/<date>/<runId>/…`) that shared mode never writes.
 */
async function describeHtml(
  month: string,
  page: number,
  html: string,
): Promise<{
  record: StoredArtifact;
  body: Uint8Array;
}> {
  const body = new TextEncoder().encode(html);
  const sha256 = hex(await crypto.subtle.digest("SHA-256", body));
  const key = objectKey(sha256);
  return {
    record: {
      dataset: GLOBALPASS_DATASET,
      month,
      page,
      key,
      mediaType: GLOBALPASS_MEDIA_TYPE,
      bytes: body.byteLength,
      sha256,
    },
    body,
  };
}
async function* readNdjson(stream: ReadableStream<Uint8Array>): AsyncGenerator<ContainerRecord> {
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        if (new TextEncoder().encode(line).byteLength > MAX_NDJSON_LINE_BYTES) {
          throw new Error("GLOBAL PASS container record exceeded byte limit");
        }
        buffer = buffer.slice(newline + 1);
        if (line) yield parseContainerRecord(line);
        newline = buffer.indexOf("\n");
      }
      if (new TextEncoder().encode(buffer).byteLength > MAX_NDJSON_LINE_BYTES) {
        throw new Error("GLOBAL PASS container record exceeded byte limit");
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      if (new TextEncoder().encode(buffer).byteLength > MAX_NDJSON_LINE_BYTES) {
        throw new Error("GLOBAL PASS container record exceeded byte limit");
      }
      yield parseContainerRecord(buffer);
    }
  } finally {
    reader.releaseLock();
  }
}
function parseContainerRecord(line: string): ContainerRecord {
  const value: unknown = JSON.parse(line);
  if (typeof value !== "object" || value === null || !("type" in value)) {
    throw new Error("GLOBAL PASS container returned an invalid record");
  }
  const record: Record<string, unknown> = value;
  if (
    record["type"] === "logout" &&
    exactKeys(record, ["type", "failed"]) &&
    typeof record["failed"] === "boolean"
  ) {
    return { type: "logout", failed: record["failed"] };
  }
  if (
    record["type"] === "metadata" &&
    exactKeys(
      record,
      ["type", "availableMonths", "selectedMonths", "browserVersion"],
      ["runtimeRevision"],
    ) &&
    Array.isArray(record["availableMonths"]) &&
    Array.isArray(record["selectedMonths"]) &&
    record["availableMonths"].every((item) => typeof item === "string") &&
    record["selectedMonths"].every((item) => typeof item === "string") &&
    typeof record["browserVersion"] === "string" &&
    (record["runtimeRevision"] === undefined ||
      (typeof record["runtimeRevision"] === "string" &&
        /^[a-z0-9-]{1,64}$/u.test(record["runtimeRevision"])))
  ) {
    return {
      type: "metadata",
      runtimeRevision:
        typeof record["runtimeRevision"] === "string" ? record["runtimeRevision"] : undefined,
      availableMonths: record["availableMonths"],
      selectedMonths: record["selectedMonths"],
      browserVersion: record["browserVersion"],
    };
  }
  if (
    record["type"] === "artifact" &&
    exactKeys(record, ["type", "month", "page", "pageCount", "html"]) &&
    typeof record["month"] === "string" &&
    Number.isInteger(record["page"]) &&
    (record["page"] as number) >= 1 &&
    (record["page"] as number) <= ACTIVITY_PAGE_CAP &&
    Number.isInteger(record["pageCount"]) &&
    (record["pageCount"] as number) >= 1 &&
    (record["pageCount"] as number) <= 9999 &&
    typeof record["html"] === "string"
  ) {
    return {
      type: "artifact",
      month: record["month"],
      page: record["page"] as number,
      pageCount: record["pageCount"] as number,
      html: record["html"],
    };
  }
  if (
    record["type"] === "error" &&
    exactKeys(
      record,
      ["type", "operation", "errorType", "errorCode"],
      ["stage", "challengeAttempts", "lastHttpStatus"],
    ) &&
    record["operation"] === "browser-collection" &&
    typeof record["errorType"] === "string" &&
    /^[A-Za-z][A-Za-z0-9]{0,79}$/u.test(record["errorType"]) &&
    oneOf(GLOBALPASS_CONTAINER_FAILURE_CODES, record["errorCode"]) &&
    (record["stage"] === undefined || oneOf(GLOBALPASS_CONTAINER_STAGES, record["stage"])) &&
    (record["challengeAttempts"] === undefined || integerIn(record["challengeAttempts"], 0, 10)) &&
    (record["lastHttpStatus"] === undefined || integerIn(record["lastHttpStatus"], 400, 599))
  ) {
    return {
      type: "error",
      operation: record["operation"],
      // The container's name is data, not a code: only a closed one is kept.
      errorType: closedErrorName(record["errorType"]),
      errorCode: record["errorCode"],
      ...(record["stage"] === undefined ? {} : { stage: record["stage"] }),
      ...(record["challengeAttempts"] === undefined
        ? {}
        : { challengeAttempts: record["challengeAttempts"] as number }),
      ...(record["lastHttpStatus"] === undefined
        ? {}
        : { lastHttpStatus: record["lastHttpStatus"] as number }),
    };
  }
  throw new Error("GLOBAL PASS container returned an invalid record shape");
}
export async function relayTcp(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  url: URL,
): Promise<Response> {
  if (!(await validBearer(request, env.RELAY_TOKEN))) {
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
  const network = url.searchParams.get("network") ?? "tamia";
  if (!hosts.has(hostname) || port !== 443) {
    return Response.json({ error: "Target denied" }, { status: 403 });
  }
  if (network !== "tamia" && network !== "cf-gateway") {
    return Response.json({ error: "Network denied" }, { status: 403 });
  }
  const runId = relayRunId(url);
  const relayId = crypto.randomUUID();
  const startedAt = Date.now();
  let peerClosed = false;
  let bytesUp = 0;
  let bytesDown = 0;
  // The first failure on either side, and whether the container had already
  // closed its end when it happened (then it is teardown, not a fault).
  let failure: { side: "read" | "write"; error: unknown; afterPeerClosed: boolean } | undefined;
  const pair = new WebSocketPair();
  const client = pair[0];
  const server = pair[1];
  server.accept();
  const binding = network === "cf-gateway" ? env.CF_EGRESS : env.MESH;
  const socket = (binding as VpcNetworkBinding).connect({ hostname, port });
  let opened = false;
  void Promise.resolve(socket.opened).then(
    () => {
      opened = true;
    },
    () => undefined,
  );
  const writer = socket.writable.getWriter();
  let writeChain = Promise.resolve();
  ctx.waitUntil(
    (async () => {
      const reader = socket.readable.getReader();
      let readEnded = false;
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          bytesDown += value.byteLength;
          server.send(value);
        }
        readEnded = true;
      } catch (error) {
        failure ??= { side: "read", error, afterPeerClosed: peerClosed };
      } finally {
        reader.releaseLock();
        try {
          server.close(1000, "upstream closed");
        } catch {}
        // One closed record per tunnel: which host class and network, how
        // long, bytes each way and how it ended. Counts and codes only.
        const outcome = relayOutcome({
          failure,
          peerClosed,
          readEnded,
          opened,
        });
        logEvent(
          outcome.endsWith("-failed") ? "error" : "log",
          JSON.stringify({
            event: "globalpass-relay-closed",
            phase: "relay",
            runId,
            relayId,
            host: relayHostClass(hostname),
            network,
            outcome,
            durationMs: Date.now() - startedAt,
            bytesUp,
            bytesDown,
            // Error fields only on a failure: teardown reads as teardown.
            ...(failure && outcome.endsWith("-failed") ? safeErrorDetails(failure.error) : {}),
          }),
        );
      }
    })(),
  );
  server.addEventListener("message", (event) => {
    writeChain = writeChain.then(async () => {
      if (failure?.side === "write") return;
      try {
        const bytes = await websocketBytes(event.data);
        await writer.write(bytes);
        bytesUp += bytes.byteLength;
      } catch (error) {
        failure ??= { side: "write", error, afterPeerClosed: peerClosed };
        // The tunnel cannot carry the browser's bytes any more: end it so the
        // browser sees a closed connection instead of a stalled one.
        try {
          server.close(1011, "upstream write failed");
        } catch {}
        await socket.close().catch(() => undefined);
      }
    });
    ctx.waitUntil(writeChain);
  });
  server.addEventListener("close", () => {
    peerClosed = true;
    ctx.waitUntil(
      writeChain
        .then(() => writer.close())
        .catch(() => undefined)
        .finally(() => socket.close()),
    );
  });
  return new Response(null, { status: 101, webSocket: client });
}
/** A relay host as a closed class, so a log line never carries a host name. */
function relayHostClass(
  hostname: string,
): "globalpass" | "turnstile" | "turnstile-helper" | "egress-probe" {
  if (hostname === GLOBALPASS_HOST) return "globalpass";
  if (hostname === TURNSTILE_HOST) return "turnstile";
  if (hostname === TURNSTILE_HELPER_HOST) return "turnstile-helper";
  return "egress-probe";
}

export type RelayOutcome =
  | "peer-closed"
  | "upstream-closed"
  | "upstream-connect-failed"
  | "upstream-read-failed"
  | "upstream-write-failed";

/**
 * How one relay tunnel ended. A read or write error after the container closed
 * its end is the teardown of a tunnel the browser no longer needs
 * (`peer-closed`), not a fault; before that it is a failure of the upstream
 * side, and `upstream-connect-failed` when the upstream never opened.
 */
export function relayOutcome(input: {
  failure: { side: "read" | "write"; afterPeerClosed: boolean } | undefined;
  peerClosed: boolean;
  readEnded: boolean;
  opened: boolean;
}): RelayOutcome {
  const { failure } = input;
  if (failure && !failure.afterPeerClosed) {
    if (!input.opened) return "upstream-connect-failed";
    return failure.side === "write" ? "upstream-write-failed" : "upstream-read-failed";
  }
  if (input.peerClosed) return "peer-closed";
  return input.readEnded ? "upstream-closed" : "upstream-read-failed";
}

async function websocketBytes(data: string | ArrayBuffer | Blob): Promise<Uint8Array> {
  if (typeof data === "string") return new TextEncoder().encode(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(await data.arrayBuffer());
}
async function validBearer(request: Request, expected: string | undefined): Promise<boolean> {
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
function collectionFailure(
  operation: CollectionFailure["operation"],
  error: unknown,
  errorCode: CollectionFailure["errorCode"],
  artifactKey?: string,
): CollectionFailure {
  return {
    operation,
    errorType: safeErrorType(error),
    errorCode,
    ...(artifactKey ? { artifactKey } : {}),
  };
}
/**
 * The Worker's own error names a failure entry may carry besides the shared
 * closed set (`closedErrorType`); every other thrown name is `UnknownError`.
 */
const GLOBALPASS_ERROR_TYPES = ["CollectionContractError", "LoginReadFailure"] as const;
function safeErrorType(error: unknown): string {
  return closedErrorType(error, GLOBALPASS_ERROR_TYPES);
}
function oneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}
function integerIn(value: unknown, min: number, max: number): boolean {
  return Number.isInteger(value) && (value as number) >= min && (value as number) <= max;
}
function sameStrings(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}
function exactKeys(
  value: Record<string, unknown>,
  required: string[],
  optional: string[] = [],
): boolean {
  const allowed = new Set([...required, ...optional]);
  const keys = Object.keys(value);
  return (
    keys.every((key) => allowed.has(key)) && required.every((key) => Object.hasOwn(value, key))
  );
}

class CollectionContractError extends Error {
  constructor() {
    super("GLOBAL PASS container contract invalid");
    this.name = "CollectionContractError";
  }
}
function hex(value: ArrayBuffer): string {
  return [...new Uint8Array(value)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Private service-binding collection; public HTTP cannot invoke collection. */
export async function alarmCollection(
  env: Env,
  _cron: string,
  scheduledTime: number,
  requested = false,
): Promise<ScheduledResult> {
  try {
    return scheduledResult(await runCollection(env, collectionModeFor(scheduledTime, requested)));
  } catch (error) {
    return scheduledFailure(error);
  }
}
