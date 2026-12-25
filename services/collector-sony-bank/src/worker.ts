import { withCollectionLease } from "../../../packages/collection/src/schedule-lease";
import { createTrace } from "../../../packages/collector-diagnostics/src/trace";
import {
  scheduledFailure,
  scheduledResult,
  type ScheduledResult,
} from "../../../packages/collection/src/schedule-result";
import {
  oldestRecentMonth,
  readRange,
  type ReadRange,
} from "../../../packages/collection/src/read-range";
import { atStage, emitDiagnostic, failure } from "./diagnostics";
import {
  persistRefusalCode,
  persistSharedRun,
  sharedBucket,
  sharedRunDiagnostic,
} from "./shared-collection";
import { collectSonyBank, coreProgress, parseCredential, type Supplement } from "./sony-bank";
import type { CollectionFailure, CollectionManifest, RawArtifact } from "./types";
export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json({
        ok: true,
        source: "sony-bank",
        schemaVersion: env.COLLECTOR_SCHEMA_VERSION,
      });
    }
    return Response.json({ error: "Not found" }, { status: 404 });
  },
  async scheduled(_controller, env): Promise<void> {
    {
      const shared = await runSharedCollection(env, readWindow(new Date(), new Date(), false));
      // A run whose terminal was not written is not a finished run (G1-01).
      if (sharedRunFailed(shared)) {
        throw new Error(`Sony Bank shared collection did not complete; run=${shared.runId}`);
      }
      return;
    }
  },
} satisfies ExportedHandler<Env>;
interface SharedResult {
  readonly runId: string;
  readonly runIds: string[];
  readonly status: CollectionManifest["status"];
  readonly window: {
    from: string | null;
    to: string;
  };
  /** Null when the canonical history was not collected (INV05), never a default 0. */
  readonly transactionCount: number | null;
  readonly artifactCount: number;
  readonly failureCount: number;
  readonly persistence: string;
  readonly terminalKey: string;
}
function sharedRunFailed(result: SharedResult): boolean {
  return (
    result.status === "failed" ||
    (result.persistence !== "persisted" && result.persistence !== "already_persisted")
  );
}
/**
 * The shared-target run (unified plan U09): the same collection, persisted to
 * the common DATA bucket through `packages/collection` with the terminal
 * written last. Nothing is written to the per-source bucket and the importer
 * is never called, so the run's bytes exist once (G1-15).
 */
/** Module-only executor; the entrypoint exposes it solely through validated private RPC. */
export async function runSharedCollection(env: Env, read: ReadWindow): Promise<SharedResult> {
  // What the canonical history files hold: every retained row, or the window's.
  const window = { from: read.range === "all" ? null : read.from, to: read.to };
  return withCollectionLease(env, "sony-bank", async () => {
    const startedAt = new Date().toISOString();
    const runId = crypto.randomUUID();
    const failures: CollectionFailure[] = [];
    let artifacts: readonly RawArtifact[] = [];
    let transactionCount: number | null = null;
    let supplements: Supplement[] = [];
    const progress = coreProgress();
    // Every provider request writes a `collector-trace` line (ADR 0135).
    const trace = createTrace("sony-bank", runId);
    try {
      const credential = await atStage("credential", async () =>
        parseCredential(requiredSecret(env.SONY_BANK_CREDENTIAL_JSON, "SONY_BANK_CREDENTIAL_JSON")),
      );
      // The three-digit branch number is not a credential, and registering it
      // would blank every screen name or number holding those digits.
      trace.secret(credential.accountNum);
      trace.secret(credential.loginPwd);
      const collection = await collectSonyBank({
        credential,
        from: read.from,
        to: read.to,
        runId,
        fetcher: trace.fetch((input, init) => fetch(input, init)),
        onStage: trace.setStage,
        includeRetainedHistory: read.range === "all",
        includeSupplementaryData: true,
        progress,
      });
      transactionCount = collection.transactionCount;
      artifacts = collection.artifacts;
      supplements = collection.supplements;
    } catch (error) {
      // A core step threw: the steps that finished before it keep their
      // validated artifacts, and the run is `partial` when any exist
      // (ADR 0099, amendment 2026-11-18). The failing step keeps nothing.
      failures.push(failure(progress.stopped?.failed ?? "collect", error));
      artifacts = progress.artifacts;
      transactionCount = progress.transactionCount;
    }
    for (const entry of failures) {
      emitDiagnostic("error", {
        event: "sony-bank-collection-failure",
        runId,
        phase: "collection",
        ...entry,
      });
    }
    const completedAt = new Date().toISOString();
    const status =
      failures.length === 0 ? "success" : artifacts.length === 0 ? "failed" : "partial";
    const input = {
      schemaVersion: env.COLLECTOR_SCHEMA_VERSION,
      runId,
      startedAt,
      completedAt,
      status,
      window,
      transactionCount,
      artifacts,
      failures,
      acquisitionSessionRef: runId,
      ...(progress.stopped === undefined ? {} : { coreSteps: progress.stopped }),
    } as const;
    const outcome = await persistSharedRun(sharedBucket(env.DATA), input).catch(
      (error: unknown) => {
        // A refused plan (central safety, or a stopped core run's scope) writes
        // no terminal and the alarm reports only `collection_failed`; the
        // closed code is logged here, then the run fails as before.
        emitDiagnostic("error", {
          event: "sony-bank-shared-persistence-refused",
          runId,
          status,
          reason: persistRefusalCode(error),
        });
        throw error;
      },
    );
    emitDiagnostic(
      outcome.result.outcome === "persisted" || outcome.result.outcome === "already_persisted"
        ? "log"
        : "error",
      sharedRunDiagnostic(input, outcome),
    );
    const persisted = [outcome];
    const runIds =
      outcome.result.outcome === "persisted" || outcome.result.outcome === "already_persisted"
        ? [runId]
        : [];
    let supplementalPersistenceFailed = false;
    for (const supplement of supplements) {
      // A supplement is its own run written by the same attempt: like the
      // core run, it names the session as its acquisition session (ADR 0100)
      // and as the attempt that wrote it (collection contract).
      const supplementalInput = {
        ...input,
        runId: crypto.randomUUID(),
        attemptId: runId,
        acquisitionSessionRef: runId,
        status:
          supplement.failures.length === 0
            ? "success"
            : supplement.artifacts.length === 0
              ? "failed"
              : "partial",
        window: supplement.window,
        transactionCount: 0,
        artifacts: supplement.artifacts,
        failures: supplement.failures,
        ...(supplement.coverageLimit === undefined
          ? {}
          : { coverageLimit: supplement.coverageLimit }),
      } as const;
      try {
        const supplementalOutcome = await persistSharedRun(
          sharedBucket(env.DATA),
          supplementalInput,
        );
        persisted.push(supplementalOutcome);
        emitDiagnostic("log", sharedRunDiagnostic(supplementalInput, supplementalOutcome));
        if (
          supplementalOutcome.result.outcome === "persisted" ||
          supplementalOutcome.result.outcome === "already_persisted"
        )
          runIds.push(supplementalInput.runId);
      } catch {
        supplementalPersistenceFailed = true;
        emitDiagnostic("error", {
          event: "sony-bank-supplement-persistence-failed",
          reason: "persistence_failed",
        });
      }
    }
    const allPersisted =
      !supplementalPersistenceFailed &&
      persisted.every(
        (entry) =>
          entry.result.outcome === "persisted" || entry.result.outcome === "already_persisted",
      );
    return {
      runId,
      runIds,
      status:
        status === "success" && supplements.some((entry) => entry.failures.length > 0)
          ? "partial"
          : status,
      window,
      transactionCount,
      artifactCount: persisted.reduce((sum, entry) => sum + entry.artifactCount, 0),
      failureCount:
        failures.length + supplements.reduce((sum, entry) => sum + entry.failures.length, 0),
      persistence: allPersisted ? outcome.result.outcome : "incomplete",
      terminalKey: outcome.result.terminalKey,
    };
  });
}
/**
 * Yesterday's JST date and the JST month it falls in, from that month's first
 * day. The bank's dates are Japanese calendar dates, so the window is computed
 * in JST whatever the Worker's UTC clock says, and it ends on the last finished
 * JST day: a window ending today would mark a day still in progress `complete`,
 * and a month's last day would never be requested again once the next run's
 * window starts on the new month. On the first of a month the run therefore
 * requests the whole previous month; the new month's first day comes the next day.
 * A run that reads everything additionally requests all retained history through
 * the same end date.
 */
export function defaultWindow(now: Date): {
  from: string;
  to: string;
} {
  const to = new Date(now.getTime() + (9 - 24) * 60 * 60 * 1000).toISOString().slice(0, 10);
  return { from: `${to.slice(0, 8)}01`, to };
}
/** How many months of the ledger a daily run reads; no older row has changed (ADR 0158). */
const RECENT_MONTHS = 2;

export interface ReadWindow {
  readonly range: ReadRange;
  readonly from: string;
  readonly to: string;
}

/**
 * The dates one run requests: the recent months on most days, and everything,
 * with the month window beside it (ADR 0099), on the 1st and the 15th in Tokyo
 * and when `requested`. The range follows the day the run was `due`, the dates
 * the day it started.
 */
export function readWindow(now: Date, due: Date, requested: boolean): ReadWindow {
  const range = readRange(due, requested);
  const month = defaultWindow(now);
  return range === "all"
    ? { range, ...month }
    : { range, from: `${oldestRecentMonth(now, RECENT_MONTHS)}-01`, to: month.to };
}
function requiredSecret(value: string | undefined, name: string): string {
  if (!value) throw new Error(`Missing Worker secret: ${name}`);
  return value;
}

/** Private service-binding collection; public HTTP cannot invoke collection. */
export async function alarmCollection(
  env: Env,
  _cron: string,
  scheduledTime: number,
  requested = false,
): Promise<ScheduledResult> {
  try {
    const result = await runSharedCollection(
      env,
      readWindow(new Date(), new Date(scheduledTime), requested),
    );
    return result.persistence === "incomplete"
      ? scheduledFailure(new Error("collection_failed"), result.runIds)
      : scheduledResult(result);
  } catch (error) {
    return scheduledFailure(error);
  }
}
