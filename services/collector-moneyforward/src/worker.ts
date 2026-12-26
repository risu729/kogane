import { readRange, type ReadRange } from "../../../packages/collection/src/read-range";
import {
  CollectionLeaseAbort,
  withCollectionLease,
} from "../../../packages/collection/src/schedule-lease";
import { readAssertion, type RecludatVault } from "../../../packages/collection/src/recludat-login";
import {
  scheduledFailure,
  scheduledResult,
  type ScheduledResult,
} from "../../../packages/collection/src/schedule-result";
import { logEvent, logFailure, logStage, safeFailure, type Stage } from "./diagnostics";
import { collectMoneyForward, type MoneyForwardCollection } from "./moneyforward";
import { persistSharedRun, sharedBucket, sharedRunDiagnostic } from "./shared-collection";
import type { CollectionFailure, CollectionManifest, RawArtifact } from "./types";
import { createTrace } from "../../../packages/collector-diagnostics/src/trace";
import { recordProviderLogin } from "../../../packages/collection/src/provider-login";
export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json(
        {
          ok: true,
          source: "moneyforward-me",
          schemaVersion: env.COLLECTOR_SCHEMA_VERSION,
        },
        { headers: { "cache-control": "no-store" } },
      );
    }
    return Response.json({ error: "Not found" }, { status: 404 });
  },
} satisfies ExportedHandler<Env>;
interface SharedResult {
  readonly runId: string;
  readonly status: CollectionManifest["status"];
  /**
   * Present only when the collection finished. A run that stopped earlier
   * never learned them, so they are absent, never 0 (INV05); its failure is
   * the reason.
   */
  readonly accountDetailCount?: number;
  readonly monthlyFragmentCount?: number;
  readonly artifactCount: number;
  readonly failureCount: number;
  readonly persistence: string;
  readonly terminalKey: string;
}
/**
 * The shared-target run (unified plan U09): the same collection, persisted to
 * the common DATA bucket through `packages/collection` with the terminal
 * written last. The per-source bucket is not written and the importer is not
 * called, so the run's bytes exist once (G1-15).
 */
/**
 * Module-only executor; the entrypoint exposes it solely through validated private RPC.
 * `range`: which months to ask for (ADR 0158).
 */
export async function runSharedCollection(
  env: Env,
  range: ReadRange = readRange(new Date(), false),
): Promise<SharedResult> {
  return withCollectionLease(env, "moneyforward-me", async (signal) => {
    // One clock read: the terminal's startedAt and the month window agree.
    const started = new Date();
    const startedAt = started.toISOString();
    const runId = crypto.randomUUID();
    const failures: CollectionFailure[] = [];
    let artifacts: readonly RawArtifact[] = [];
    // Unknown until the collection returns: a run that stops earlier reports
    // no counts rather than zeros (INV05).
    let counts: CollectionCounts | undefined;
    let stage: Stage = "login-entry";
    // Every provider request writes a `collector-trace` line (ADR 0135).
    const trace = createTrace("moneyforward-me", runId);
    const onStage = (next: Stage) => {
      stage = next;
      trace.setStage(stage);
      logStage(runId, stage);
    };
    try {
      const vault = {
        // The generated type knows the binding, not the other repository's entrypoint.
        vault: env.LOGIN as unknown as RecludatVault,
        identity: env.IDENTITY,
        trace,
        signal,
      };
      const collection = await trace.op("collect", () =>
        collectMoneyForward({
          onStage,
          startedAt: started,
          range,
          sign: ({ request }) => readAssertion(vault, request),
          fetcher: trace.fetch((input, init) => fetch(input, init)),
          beforeLogin: () => recordProviderLogin(env.SCHEDULE_DB, "moneyforward-me", "passkey"),
          onLinkListFailure: (error) =>
            logEvent({
              event: "moneyforward-link-list-unavailable",
              source: "moneyforward-me",
              runId,
              ...safeFailure(error),
            }),
        }),
      );
      trace.count("account-details", collection.accountDetailCount);
      trace.count("monthly-fragments", collection.monthlyFragmentCount);
      trace.count("asset-histories", collection.assetHistoryCount);
      if (collection.linkCount !== null) trace.count("links", collection.linkCount);
      counts = {
        accountDetailCount: collection.accountDetailCount,
        monthlyFragmentCount: collection.monthlyFragmentCount,
      };
      artifacts = collection.artifacts;
    } catch (error) {
      // The lease ended while the vault signed. The site got no signature.
      if (error instanceof CollectionLeaseAbort) throw error;
      failures.push(failure("collect", error, runId, stage));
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
      range,
      ...counts,
      artifacts,
      failures,
    } as const;
    const outcome = await persistSharedRun(sharedBucket(env.DATA), input);
    logEvent(sharedRunDiagnostic(input, outcome));
    return {
      runId,
      status,
      ...counts,
      artifactCount: outcome.artifactCount,
      failureCount: failures.length,
      persistence: outcome.result.outcome,
      terminalKey: outcome.result.terminalKey,
    };
  });
}
type CollectionCounts = Pick<MoneyForwardCollection, "accountDetailCount" | "monthlyFragmentCount">;
function failure(
  operation: string,
  error: unknown,
  runId: string,
  stage: Stage,
): CollectionFailure {
  const detail = logFailure(runId, stage, error);
  return { operation, ...detail, message: detail.failureCode, stage };
}

/** Private service-binding collection; public HTTP cannot invoke collection. */
export async function alarmCollection(
  env: Env,
  _cron: string,
  scheduledTime: number,
  /** An operations-API request, which reads every month again (ADR 0158). */
  requested = false,
): Promise<ScheduledResult> {
  try {
    return scheduledResult(
      await runSharedCollection(env, readRange(new Date(scheduledTime), requested)),
    );
  } catch (error) {
    return scheduledFailure(error);
  }
}
