import { readRange, type ReadRange } from "../../../packages/collection/src/read-range";
import { withCollectionLease } from "../../../packages/collection/src/schedule-lease";
import {
  scheduledFailure,
  scheduledResult,
  type ScheduledResult,
} from "../../../packages/collection/src/schedule-result";
import { logEvent, logFailure, logStage, safeFailure, type Stage } from "./diagnostics";
import { collectMoneyForward, type MoneyForwardCollection } from "./moneyforward";
import { persistSharedRun, sharedBucket, sharedRunDiagnostic } from "./shared-collection";
import type { CollectionFailure, CollectionManifest, RawArtifact } from "./types";
import { parseCredential } from "./webauthn";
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
  async scheduled(_controller, env): Promise<void> {
    {
      const shared = await runSharedCollection(env);
      // A run whose terminal was not written is not a finished run (G1-01).
      if (sharedRunFailed(shared)) {
        throw new Error("Money Forward shared collection did not complete");
      }
      return;
    }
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
function sharedRunFailed(result: SharedResult): boolean {
  return (
    result.status === "failed" ||
    (result.persistence !== "persisted" && result.persistence !== "already_persisted")
  );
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
  return withCollectionLease(env, "moneyforward-me", async () => {
    // One clock read: the terminal's startedAt and the month window agree.
    const started = new Date();
    const startedAt = started.toISOString();
    const runId = crypto.randomUUID();
    const failures: CollectionFailure[] = [];
    let artifacts: readonly RawArtifact[] = [];
    // Unknown until the collection returns: a run that stops earlier reports
    // no counts rather than zeros (INV05).
    let counts: CollectionCounts | undefined;
    let stage: Stage = "credential-load";
    // Every provider request writes a `collector-trace` line (ADR 0135).
    const trace = createTrace("moneyforward-me", runId);
    const onStage = (next: Stage) => {
      stage = next;
      trace.setStage(stage);
      logStage(runId, stage);
    };
    onStage(stage);
    try {
      const credential = parseCredential(
        requiredSecret(env.MONEYFORWARD_CREDENTIAL_JSON, "MONEYFORWARD_CREDENTIAL_JSON"),
      );
      trace.secret(credential.credentialId);
      trace.secret(credential.keyValue);
      trace.secret(credential.userHandle);
      const collection = await trace.op("collect", () =>
        collectMoneyForward({
          onStage,
          startedAt: started,
          range,
          credential,
          fetcher: trace.fetch((input, init) => fetch(input, init)),
          beforeLogin: () => recordProviderLogin(env.SCHEDULE_DB, "moneyforward-me", "passkey"),
          ...(env.LINK_REFRESH_ENABLED === "1"
            ? {
                linkRefresh: {
                  beforePress: (institution: string) => recordLinkRefresh(env, institution),
                  secret: (id: string) => trace.secret(id),
                  onResult: (result) =>
                    logEvent({
                      event: "moneyforward-link-refresh",
                      runId,
                      status: "completed",
                      ...result,
                    }),
                  onFailure: (error) =>
                    logEvent({
                      event: "moneyforward-link-refresh",
                      runId,
                      status: "failed",
                      ...safeFailure(error),
                    }),
                },
              }
            : {}),
        }),
      );
      trace.count("account-details", collection.accountDetailCount);
      trace.count("monthly-fragments", collection.monthlyFragmentCount);
      trace.count("asset-histories", collection.assetHistoryCount);
      trace.count("link-lists", collection.linkListCount);
      counts = {
        accountDetailCount: collection.accountDetailCount,
        monthlyFragmentCount: collection.monthlyFragmentCount,
      };
      artifacts = collection.artifacts;
    } catch (error) {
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
/**
 * The institutions whose login notice names no service, by how MoneyForward
 * names their links (ADR 0140, amendment 2026-12-24). SBI Securities names
 * MoneyForward in its notice, and no other pressed link sent one.
 */
const NOTICE_SOURCES: readonly [prefix: string, source: string][] = [["エポス", "epos"]];
async function recordLinkRefresh(env: Env, institution: string): Promise<void> {
  const source = NOTICE_SOURCES.find(([prefix]) => institution.startsWith(prefix))?.[1];
  if (source) await recordProviderLogin(env.SCHEDULE_DB, source, "moneyforward-refresh");
}
type CollectionCounts = Pick<MoneyForwardCollection, "accountDetailCount" | "monthlyFragmentCount">;
function requiredSecret(value: string | undefined, name: string): string {
  if (!value) throw new Error(`Missing Worker secret: ${name}`);
  return value;
}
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
