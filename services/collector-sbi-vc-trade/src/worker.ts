import {
  CollectionLeaseAbort,
  withCollectionLease,
  type CollectionLeaseOptions,
  type LeaseTiming,
} from "../../../packages/collection/src/schedule-lease";
import {
  scheduledFailure,
  scheduledResult,
  type ScheduledResult,
} from "../../../packages/collection/src/schedule-result";
import { DurableObject } from "cloudflare:workers";
import { createDiagnostics } from "../../../packages/collector-diagnostics/src/index";
import { createTrace } from "../../../packages/collector-diagnostics/src/trace";
import { objectKey } from "../../../packages/collection/src/index";
import { readRange, type ReadRange } from "../../../packages/collection/src/read-range";
import {
  LoginReadFailure,
  readAssertion,
  type RecludatVault,
} from "../../../packages/collection/src/recludat-login";
import { recordProviderLogin } from "../../../packages/collection/src/provider-login";
import { collectSbiVcTrade, isLocalSbiVcCashflowFailure } from "./collector";
import { collectSbiVcDocuments, isLocalSbiVcReportFailure } from "./documents";
import { collectSbiVcLeverageExecutions, isLocalSbiVcLeverageFailure } from "./leverage-executions";
import { readLendingUse, type LendingUse } from "./usage-checks";
import { decryptSession, encryptSession } from "./crypto";
import { classifyCryptoError, classifyError } from "./error-code";
import { createPasskeySession } from "./passkey";
import { logRefusal } from "./refusal";
import { applySessionUpdates, cookieHeader, parseGatewayMeta, parseSession } from "./session";
import {
  blockedErrorCode,
  blockedRunManifest,
  dataBucket,
  persistSharedRun,
  sharedRunPersisted,
  waitingForHuman,
  TerminalPersistenceError,
  type SharedCapture,
  type SharedRunSummary,
} from "./shared-collection";
import { describeArtifact, runPrefix } from "./storage";
import {
  blockedScheduleResult,
  manualAgreementPendingSince,
  reauthWaits,
  sessionFailureCode,
  shouldReauthenticate,
} from "./session-policy";
import type {
  CollectionFailure,
  CollectionManifest,
  CollectionSummary,
  CollectionUnit,
  CollectorArtifact,
  EncryptedSession,
  HealthState,
  SessionMaterial,
  StoredArtifact,
} from "./types";
const ORIGIN = "https://simple.sbivc.co.jp";
const TRADE_URL = `${ORIGIN}/api/cccmdipresen/gw/trade`;
const MAX_RESPONSE_BYTES = 64 * 1024;
const KEEPALIVE_CRON = "*/15 * * * *";
/** The spacing of logins forced by requested session refreshes (ADR 0069, 2026-11-08). */
export const FORCED_REAUTH_SPACING_MS = 60 * 60 * 1000;
const INITIAL_HEALTH: HealthState = {
  initializedAt: null,
  lastAttemptAt: null,
  lastSuccessAt: null,
  lastHttpStatus: null,
  lastGatewayStatus: null,
  lastCookieUpdateCount: 0,
  consecutiveFailures: 0,
  lastErrorCode: null,
  lastReauthAttemptAt: null,
  lastReauthSuccessAt: null,
  lastReauthErrorCode: null,
  manualAgreementPendingSince: null,
  lastSignatureFailure: null,
  sessionRefreshRequired: false,
};
export class SbiVcSessionState extends DurableObject<Env> {
  #running: Promise<HealthState> | null = null;
  #reauthRunning: Promise<HealthState> | null = null;
  #collectionRunning: Promise<CollectionSummary> | null = null;
  #operationTail: Promise<void> = Promise.resolve();
  /**
   * Every request to the site leaves through the tamia tunnel: the site refuses
   * a Worker's own egress (docs/sources/sbi-vc-trade.md section 19).
   */
  readonly #site = (input: string | URL | Request, init?: RequestInit): Promise<Response> =>
    this.env.TAMIA.fetch(input, init);
  /** Classify local persistence errors before the RPC boundary loses their identity. */
  async runScheduledCollection(
    cron: string,
    options: CollectionOptions = {},
  ): Promise<ScheduledResult> {
    try {
      const health = await ensureHealthySession(this, options.forceReauth === true);
      if (cron === KEEPALIVE_CRON)
        return {
          status: health.lastErrorCode === null ? "completed" : "failed",
          runIds: [],
          failureCode: sessionFailureCode(health),
        };
      if (health.lastErrorCode !== null)
        return blockedScheduleResult(health, await this.recordBlockedCollection());
      return scheduledResult(
        await this.runCollection(
          readRange(new Date(options.scheduledTime ?? Date.now()), options.requested === true),
        ),
      );
    } catch (error) {
      if (error instanceof TerminalPersistenceError)
        return { status: "failed", runIds: [], failureCode: "terminal_persistence_failed" };
      return scheduledFailure(error);
    }
  }
  /**
   * A requested refresh logs in without the cooldown at most once per
   * `FORCED_REAUTH_SPACING_MS`, whoever sends it; after that it keeps the
   * alarm's own policy. Read and written inside `#exclusive`, so two requests
   * cannot both take the same hour.
   */
  async #claimForcedReauth(attemptAt: string): Promise<boolean> {
    const last = await this.ctx.storage.get<string>("forcedReauthAt");
    const elapsed = last === undefined ? Infinity : Date.parse(attemptAt) - Date.parse(last);
    if (Number.isFinite(elapsed) && elapsed < FORCED_REAUTH_SPACING_MS) return false;
    await this.ctx.storage.put("forcedReauthAt", attemptAt);
    return true;
  }
  async getHealth(): Promise<HealthState> {
    const health = { ...INITIAL_HEALTH, ...(await this.ctx.storage.get<HealthState>("health")) };
    // A record written before the status was closed may still hold the
    // gateway's own string; it is read, and so re-written, as `rejected`.
    const status: unknown = health.lastGatewayStatus;
    health.lastGatewayStatus = status === "OK" ? "OK" : status == null ? null : "rejected";
    return health;
  }
  async runKeepAlive(): Promise<HealthState> {
    return withCollectionLease(
      this.env,
      "sbi-vc-trade",
      async (signal) => {
        if (this.#running) return this.#running;
        this.#running = this.#exclusive(() => this.#performKeepAlive(signal));
        try {
          return await this.#running;
        } finally {
          this.#running = null;
        }
      },
      this.#leaseOptions(),
    );
  }
  /** `requested`: a session-refresh request, which may force one login per hour. */
  async runReauthenticate(requested = false): Promise<HealthState> {
    return withCollectionLease(
      this.env,
      "sbi-vc-trade",
      async (signal) => {
        if (this.#reauthRunning) return this.#reauthRunning;
        this.#reauthRunning = this.#exclusive(() => this.#performReauthenticate(requested, signal));
        try {
          return await this.#reauthRunning;
        } finally {
          this.#reauthRunning = null;
        }
      },
      this.#leaseOptions(),
    );
  }
  /** `range`: which report documents to download (ADR 0158). */
  async runCollection(range: ReadRange = readRange(new Date(), false)): Promise<CollectionSummary> {
    return withCollectionLease(
      this.env,
      "sbi-vc-trade",
      async () => {
        if (this.#collectionRunning) return this.#collectionRunning;
        this.#collectionRunning = this.#exclusive(() => this.#performCollection(range));
        try {
          return await this.#collectionRunning;
        } finally {
          this.#collectionRunning = null;
        }
      },
      this.#leaseOptions(),
    );
  }
  /**
   * U09: record a collection that could not start because the session was
   * unusable. In legacy mode nothing is written — the caller's 502 and the
   * health record are the whole story, exactly as before. In shared mode the
   * blocked attempt becomes a `failed` terminal so the operations API can see
   * that the scheduled collection did not happen and whether a person has to
   * act (G3-10, G3-11). No login is retried here.
   */
  async recordBlockedCollection(): Promise<SharedRunSummary> {
    const health = await this.getHealth();
    const startedAt = new Date().toISOString();
    const runId = crypto.randomUUID();
    const manifest = blockedRunManifest({
      schemaVersion: this.env.COLLECTOR_SCHEMA_VERSION,
      runId,
      startedAt,
      completedAt: new Date().toISOString(),
      errorCode: blockedErrorCode(health),
    });
    const summary = await persistSharedRun(
      dataBucket(this.env.DATA),
      {
        manifest,
        manifestJson: JSON.stringify(manifest),
        captures: [],
        identity: {
          attemptId: `attempt-${crypto.randomUUID()}`,
          ...(await this.#acquisitionSessionRef()),
        },
      },
      { waitingForHuman: waitingForHuman(health) },
    );
    try {
      console.error(
        JSON.stringify({
          message: "sbi_vc_collection_blocked",
          runId,
          errorCode: manifest.failures[0]?.errorCode,
          waitingForHuman: summary.waitingForHuman,
          sharedOutcome: summary.outcome,
        }),
      );
    } catch {
      /* A failed diagnostic cannot hide the persisted blocked run. */
    }
    return summary;
  }
  /**
   * The generation of the stored session, as an opaque id. It is minted when a
   * session is established and rotated when a new one replaces it; cookie
   * rotation inside a live session keeps the same generation. Only the id ever
   * leaves the Durable Object — never the session itself (12 §4).
   */
  async #acquisitionSessionRef(): Promise<{
    acquisitionSessionRef?: string;
  }> {
    const stored = await this.ctx.storage.get<string>("sessionRef");
    return stored === undefined ? {} : { acquisitionSessionRef: stored };
  }
  async #performCollection(range: ReadRange): Promise<CollectionSummary> {
    const startedAt = new Date().toISOString();
    const runId = crypto.randomUUID();
    const attemptId = `attempt-${crypto.randomUUID()}`;
    // Every gateway request writes a `collector-trace` line under the
    // diagnostic stage it belongs to (ADR 0135). The session's cookies and
    // secure key are registered as they rotate, so no line can carry them.
    const trace = createTrace("sbi-vc-trade", runId);
    const diagnostic = createDiagnostics("sbi-vc-trade", runId, { onStage: trace.setStage });
    const fetcher = trace.fetch(this.#site);
    const registerSession = (session: SessionMaterial) => {
      trace.secret(session.secureKey);
      for (const value of Object.values(session.cookies).flat()) trace.secret(value);
    };
    try {
      const prefix = runPrefix(startedAt, runId);
      // U09: decided once per run. `shared` writes the run only into DATA — the
      // staging bucket is not written at all — and skips the central upload
      // (plan 00: one canonical copy; G1-15). `legacy` is byte-for-byte the
      // path this collector has always taken.

      const artifacts: StoredArtifact[] = [];
      // The sanitized body of every artifact admitted to the run, kept in
      // memory for the shared-mode terminal.
      const captures: SharedCapture[] = [];
      const failures: CollectionFailure[] = [];
      let classicComplete = false;
      let liveSession: SessionMaterial | undefined;
      let lendingUse: LendingUse | undefined;
      let operation = "load_session";
      const onSession = async (updated: SessionMaterial) => {
        operation = "persist_session";
        await diagnostic.step("session-persist", async () =>
          this.ctx.storage.put(
            "session",
            await encryptSession(updated, this.env.SESSION_ENCRYPTION_KEY),
          ),
        );
        registerSession(updated);
        liveSession = updated;
        operation = "collect";
      };
      const onArtifact = async (artifact: CollectorArtifact) => {
        operation =
          artifact.document !== undefined ||
          artifact.dataset.startsWith("report-") ||
          artifact.dataset.startsWith("pnl-")
            ? "r2_document_evidence"
            : `r2_${artifact.dataset}`;
        const { record } = await describeArtifact({ prefix, artifact });
        artifacts.push({ ...record, key: objectKey(record.sha256) });
        captures.push({
          dataset: artifact.dataset,
          body: artifact.body,
          ...(record.artifactKey === undefined ? {} : { artifactKey: record.artifactKey }),
          ...(artifact.document === undefined ? {} : { document: artifact.document }),
        });
        operation = "collect";
      };
      try {
        const session = await diagnostic.step("session-load", () => this.loadSession(startedAt));
        registerSession(session);
        liveSession = session;
        operation = "collect";
        await diagnostic.step("collection", () =>
          collectSbiVcTrade({
            session,
            diagnostic,
            fetcher,
            onClassicComplete: () => {
              classicComplete = true;
            },
            onSession,
            onArtifact,
          }),
        );
      } catch (error) {
        failures.push({ operation, errorCode: classifyError(error) });
      }
      const baseStatus: CollectionManifest["status"] =
        failures.length === 0 ? "success" : artifacts.length === 0 ? "failed" : "partial";
      const units: CollectionUnit[] = [
        {
          unitKey: "account",
          status: classicComplete ? "success" : baseStatus,
          ...(!classicComplete && failures[0] ? { errorCode: failures[0].errorCode } : {}),
        },
        ...(classicComplete
          ? [
              {
                unitKey: "full-cashflows" as const,
                status: baseStatus,
                ...(failures[0] ? { errorCode: failures[0].errorCode } : {}),
              },
            ]
          : []),
      ];
      if (classicComplete && liveSession !== undefined) {
        try {
          const documents = await collectSbiVcDocuments({
            session: liveSession,
            captures,
            cashflowsComplete: baseStatus === "success",
            onSession,
            onArtifact,
            diagnostic,
            fetcher,
            now: new Date(startedAt),
            range,
          });
          units.push(...documents.units);
          failures.push(...documents.failures);
        } catch (error) {
          const errorCode = classifyError(error);
          failures.push({ operation: "reports", errorCode });
          units.push({ unitKey: "report-year-range", status: "failed", errorCode });
        }
      }
      if (classicComplete && liveSession !== undefined) {
        // Only closed local-data refusals permit new reads after a prior failure.
        const sessionStopped = failures.some(
          ({ errorCode }) =>
            !isLocalSbiVcCashflowFailure(errorCode) && !isLocalSbiVcReportFailure(errorCode),
        );
        const leverage = await collectSbiVcLeverageExecutions({
          sessionStopped,
          session: liveSession,
          onSession,
          onArtifact,
          diagnostic,
          fetcher,
        });
        units.push(...leverage.units);
        failures.push(...leverage.failures);
        // Last, and only on a session nothing has refused: its own refusal must
        // not cost a read that is collected. The step says whether it was asked;
        // the terminal's usage-check reports hold the answers.
        if (
          !sessionStopped &&
          !leverage.failures.some(({ errorCode }) => !isLocalSbiVcLeverageFailure(errorCode))
        )
          lendingUse = await diagnostic.step("gateway-lending-use", () =>
            readLendingUse({ session: liveSession!, onSession, fetcher }),
          );
      }
      const completedAt = new Date().toISOString();
      const status: CollectionManifest["status"] =
        failures.length === 0 ? "success" : artifacts.length === 0 ? "failed" : "partial";
      const manifest: CollectionManifest = {
        schemaVersion: this.env.COLLECTOR_SCHEMA_VERSION,
        source: "sbi-vc-trade",
        runId,
        startedAt,
        completedAt,
        status,
        artifacts,
        failures,
        units,
        range,
      };
      {
        // U09: the run's completion record is the terminal this Durable Object
        // writes into DATA, after the content-addressed objects; the staging
        // bucket is not written and the central upload is skipped, so exactly
        // one copy exists and the Processor reads it (G1-15). No importer
        // is called, so a run with many historical pages
        // finishes here instead of deferring to the backfill route.
        const identity = { attemptId, ...(await this.#acquisitionSessionRef()) };
        const shared = await diagnostic.step("central-import", () =>
          persistSharedRun(dataBucket(this.env.DATA), {
            manifest,
            manifestJson: JSON.stringify(manifest),
            captures,
            identity,
            ...(lendingUse === undefined ? {} : { lendingUse }),
          }),
        );
        // The collector manifest lives in DATA, content-addressed, like every
        // other artifact of the run.
        const manifestKey = shared.manifestObjectKey;
        console.log(
          JSON.stringify({
            message: "sbi_vc_collection",
            runId,
            range,
            status,
            artifactCount: artifacts.length,
            failureCount: failures.length,
            manifestKey,
            collectionTarget: "shared",
            sharedOutcome: shared.outcome,
            terminalKey: shared.terminalKey,
            terminalDigest: shared.terminalDigest,
          }),
        );
        // No terminal means the run did not finish persisting; it is never
        // reported as stored (G1-01).
        if (!sharedRunPersisted(shared))
          throw new TerminalPersistenceError("terminal_persistence_failed");
        diagnostic.finish(status);
        return {
          runId,
          status,
          artifactCount: artifacts.length,
          failureCount: failures.length,
          manifestKey,
          shared,
        };
      }
    } catch (error) {
      diagnostic.finish("failed");
      throw error;
    }
  }
  async #performReauthenticate(requested: boolean, signal: AbortSignal): Promise<HealthState> {
    const previous = await this.getHealth();
    const attemptAt = new Date().toISOString();
    const force = requested && (await this.#claimForcedReauth(attemptAt));
    // Inside the hour a request gets exactly what the alarm would do.
    if (requested && !force && !shouldReauthenticate(previous)) return previous;
    if (!force && reauthWaits(previous, Date.now())) return previous;
    const runId = crypto.randomUUID();
    try {
      const vault = {
        // The generated type knows the binding, not the other repository's entrypoint.
        vault: this.env.LOGIN as unknown as RecludatVault,
        identity: this.env.IDENTITY,
        trace: createTrace("sbi-vc-trade", runId),
        signal,
      };
      const session = await createPasskeySession(
        ({ request }) => readAssertion(vault, request),
        this.#site,
        () => recordProviderLogin(this.env.SCHEDULE_DB, "sbi-vc-trade", "passkey"),
      );
      const encrypted = await encryptSession(session, this.env.SESSION_ENCRYPTION_KEY);
      const health: HealthState = {
        ...previous,
        initializedAt: previous.initializedAt ?? attemptAt,
        lastReauthAttemptAt: attemptAt,
        lastReauthSuccessAt: attemptAt,
        lastReauthErrorCode: null,
        manualAgreementPendingSince: null,
        lastSignatureFailure: null,
        sessionRefreshRequired: false,
      };
      // New session, new generation — written in the same batch as the session
      // it names, so a failed re-authentication above leaves the previous
      // generation and its session intact (12 §4, G3-09).
      await this.ctx.storage.put({
        session: encrypted,
        health,
        sessionRef: `session-${crypto.randomUUID()}`,
      });
      console.log(JSON.stringify({ message: "sbi_vc_reauth", runId, outcome: "success" }));
      return health;
    } catch (error) {
      // The lease ended while the vault signed. No login was sent, so none is recorded.
      if (error instanceof CollectionLeaseAbort) throw error;
      const errorCode = classifyError(error);
      const unsigned = error instanceof LoginReadFailure;
      const health: HealthState = {
        ...previous,
        ...(unsigned
          ? { lastSignatureFailure: { at: attemptAt, code: errorCode } }
          : {
              lastReauthAttemptAt: attemptAt,
              lastReauthErrorCode: errorCode,
              manualAgreementPendingSince: manualAgreementPendingSince(
                previous,
                errorCode,
                attemptAt,
              ),
              lastSignatureFailure: null,
            }),
      };
      // No login was sent, so a request may still force one within the hour.
      if (unsigned && force) await this.ctx.storage.delete("forcedReauthAt");
      await this.ctx.storage.put("health", health);
      console.error(
        JSON.stringify({ message: "sbi_vc_reauth", runId, outcome: "failure", errorCode }),
      );
      return health;
    }
  }
  /**
   * A holder that stopped itself but whose operation did not settle is ended
   * by resetting this object (ADR 0085): its in-memory operation chain goes
   * with it, so a hung provider request cannot keep the lease alive. The
   * reset fails the object's in-flight calls with the reason as their error
   * message, so the abort's own code is the reason: the Worker's
   * `scheduledFailure` then still reports it, and the run ends `uncertain`.
   */
  #leaseOptions(): CollectionLeaseOptions {
    return {
      forceStop: (code) => this.ctx.abort(code),
      ...(this.leaseTiming ? { timing: this.leaseTiming } : {}),
    };
  }
  /** Test seam: shorter lease clocks. Never set outside tests. */
  leaseTiming: LeaseTiming | undefined;
  async #exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.#operationTail;
    let release!: () => void;
    this.#operationTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }
  async #performKeepAlive(signal?: AbortSignal): Promise<HealthState> {
    const attemptAt = new Date().toISOString();
    const previous = await this.getHealth();
    // After a refusal, wait for session replacement instead of probing during the login cooldown.
    if (previous.sessionRefreshRequired) return previous;
    let stage = "load_session";
    try {
      const session = await this.loadSession(attemptAt);
      stage = "fetch_gateway";
      const response = await this.#site(TRADE_URL, {
        method: "POST",
        redirect: "manual",
        // The holder's stop (ADR 0085) cuts off a provider response that never comes.
        ...(signal ? { signal } : {}),
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Cookie: cookieHeader(session),
          Origin: ORIGIN,
          Referer: `${ORIGIN}/`,
        },
        body: JSON.stringify({ event: "informationTitle", data: { secureKey: session.secureKey } }),
      });
      if (!response.ok) {
        await logRefusal("keepalive", response);
        return await this.recordFailure(previous, attemptAt, response.status, "http_rejected");
      }
      const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
      if (!contentType.includes("application/json")) {
        return await this.recordFailure(previous, attemptAt, response.status, "non_json_response");
      }
      stage = "read_body";
      const parsed = JSON.parse(await readBoundedText(response, MAX_RESPONSE_BYTES)) as unknown;
      stage = "parse_gateway";
      const meta = parseGatewayMeta(parsed);
      if (meta.status !== "OK") {
        // The provider's status string is provider text: health keeps only
        // that the gateway did not answer `OK`, never what it said instead.
        return await this.recordFailure(
          previous,
          attemptAt,
          response.status,
          "gateway_rejected",
          "rejected",
        );
      }
      stage = "apply_cookie";
      const updated = applySessionUpdates(session, response.headers.getSetCookie(), meta);
      stage = "persist_session";
      const encrypted = await encryptSession(updated.session, this.env.SESSION_ENCRYPTION_KEY);
      const health: HealthState = {
        ...previous,
        initializedAt: previous.initializedAt ?? attemptAt,
        lastAttemptAt: attemptAt,
        lastSuccessAt: attemptAt,
        lastHttpStatus: response.status,
        lastGatewayStatus: "OK",
        lastCookieUpdateCount: updated.updateCount,
        consecutiveFailures: 0,
        lastErrorCode: null,
        lastSignatureFailure: null,
      };
      await this.ctx.storage.put({ session: encrypted, health });
      console.log(
        JSON.stringify({
          message: "sbi_vc_keepalive",
          outcome: "success",
          httpStatus: response.status,
          cookieUpdateCount: updated.updateCount,
        }),
      );
      return health;
    } catch (error) {
      // A holder that stopped itself (ADR 0085) does not know what the gateway
      // did with the request: the stop's own code reaches the caller, which
      // records the run uncertain, and the health record is left as it was.
      if (signal?.aborted) throw signal.reason;
      const code = `${stage}_${classifyError(error)}`;
      return await this.recordFailure(previous, attemptAt, null, code);
    }
  }
  private async loadSession(initializedAt: string): Promise<SessionMaterial> {
    const encrypted = await this.ctx.storage.get<EncryptedSession>("session");
    if (encrypted) return decryptSession(encrypted, this.env.SESSION_ENCRYPTION_KEY);
    if (typeof this.env.SESSION_SEED !== "string" || !this.env.SESSION_SEED)
      throw new Error("missing_session_seed");
    if (typeof this.env.SESSION_ENCRYPTION_KEY !== "string" || !this.env.SESSION_ENCRYPTION_KEY) {
      throw new Error("missing_encryption_key");
    }
    let seed: unknown;
    try {
      seed = JSON.parse(this.env.SESSION_SEED) as unknown;
    } catch {
      throw new Error("session_seed_json_invalid");
    }
    const session = parseSession(seed);
    let stored: EncryptedSession;
    try {
      stored = await encryptSession(session, this.env.SESSION_ENCRYPTION_KEY);
    } catch (error) {
      // oxlint-disable-next-line preserve-caught-error -- Only the classified crypto error may cross the RPC boundary.
      throw new Error(classifyCryptoError(error));
    }
    const health = await this.getHealth();
    // Seeding is also a new session, so it opens a new generation (12 §4).
    const sessionRef = `session-${crypto.randomUUID()}`;
    if (!health.initializedAt) {
      await this.ctx.storage.put({
        session: stored,
        health: { ...health, initializedAt },
        sessionRef,
      });
    } else {
      await this.ctx.storage.put({ session: stored, sessionRef });
    }
    return session;
  }
  private async recordFailure(
    previous: HealthState,
    attemptAt: string,
    httpStatus: number | null,
    errorCode: string,
    gatewayStatus: HealthState["lastGatewayStatus"] = null,
  ): Promise<HealthState> {
    const health: HealthState = {
      ...previous,
      lastAttemptAt: attemptAt,
      lastHttpStatus: httpStatus,
      lastGatewayStatus: gatewayStatus,
      lastCookieUpdateCount: 0,
      consecutiveFailures: previous.consecutiveFailures + 1,
      lastErrorCode: errorCode,
    };
    health.sessionRefreshRequired = shouldReauthenticate(health);
    await this.ctx.storage.put("health", health);
    console.error(
      JSON.stringify({ message: "sbi_vc_keepalive", outcome: "failure", httpStatus, errorCode }),
    );
    return health;
  }
}
export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    // CD liveness only: no session, storage, credentials or provider calls.
    if (request.method === "GET" && path === "/healthz") {
      return Response.json({ status: "ok", schemaVersion: env.COLLECTOR_SCHEMA_VERSION });
    }
    // Every other operation goes through the operations API (ADR 0069,
    // 2026-11-08 amendment): collection and session refresh reach this Worker
    // only over the private `ScheduledCollection` binding.
    return new Response(null, { status: 404 });
  },
} satisfies ExportedHandler<Env>;
/**
 * A keepalive, then a passkey login when its result calls for one. `requested`
 * is a session-refresh request: any failed keepalive is followed by a login
 * without the cooldown the alarm keeps, at most once per
 * `FORCED_REAUTH_SPACING_MS`; inside that hour the alarm's own policy applies.
 */
async function ensureHealthySession(
  stub: Pick<SbiVcSessionState, "runKeepAlive" | "runReauthenticate">,
  requested = false,
): Promise<HealthState> {
  let health = await stub.runKeepAlive();
  if (requested ? health.lastErrorCode === null : !shouldReauthenticate(health)) return health;
  const previousReauthSuccessAt = health.lastReauthSuccessAt;
  const reauthenticated = await stub.runReauthenticate(requested);
  if (
    reauthenticated.lastReauthErrorCode === null &&
    reauthenticated.lastReauthSuccessAt !== previousReauthSuccessAt
  ) {
    health = await stub.runKeepAlive();
  } else {
    health = reauthenticated;
  }
  return health;
}
async function readBoundedText(response: Response, limit: number): Promise<string> {
  if (!response.body) throw new Error("missing_response_body");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error("response_too_large");
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(body);
}

interface CollectionOptions {
  forceReauth?: boolean;
  /** An operations-API request, which reads every document again. */
  requested?: boolean;
  /** When the run was due: a run that starts late keeps its range (ADR 0158). */
  scheduledTime?: number;
}

/** Private service-binding collection: the alarm, and the operations API's requests. */
export async function alarmCollection(
  env: Env,
  cron: string,
  scheduledTime: number,
  options: Omit<CollectionOptions, "scheduledTime"> = {},
): Promise<ScheduledResult> {
  try {
    const stub = env.SESSION_STATE.getByName("singleton");
    return await stub.runScheduledCollection(cron, { ...options, scheduledTime });
  } catch (error) {
    return scheduledFailure(error);
  }
}
