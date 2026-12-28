import { documentBudget } from "./documents";
import { readAssertion, type RecludatVault } from "../../../packages/collection/src/recludat-login";
import {
  CollectionLeaseAbort,
  withCollectionLease,
} from "../../../packages/collection/src/schedule-lease";
import {
  scheduledFailure,
  scheduledResult,
  type ScheduledResult,
} from "../../../packages/collection/src/schedule-result";
import { createDiagnostics } from "../../../packages/collector-diagnostics/src/index";
import { createTrace } from "../../../packages/collector-diagnostics/src/trace";
import { myJcbSwitchedConnectionId } from "../../../packages/domain/src/myjcb-cards";
import { parseCardSwitchConfig } from "./card-switch";
import {
  collectConnection,
  connectionStopCode,
  failedSwitchedCard,
  type ConnectionCollection,
} from "./collector";
import { loginWithPasskey } from "./login-protection";
import {
  connectionErrorCode,
  persistSharedRun,
  sharedBucket,
  logSharedRunDiagnostic,
  type SharedConnectionRun,
} from "./shared-collection";
import type { CollectionFailure, CollectionManifest } from "./types";
/** The one login. Its name is in every stored key of its cards. */
const CONNECTION_ID = "first-card";
type MyJcbEnv = Env & {
  /** Which cards each login switches to (ADR 0137); plain config, keys only. */
  readonly MYJCB_CARD_SWITCH?: string;
};
/**
 * No card switch starts later than this after the run started, so the run
 * persists well inside the 13-minute holder (ADR 0085, ADR 0137).
 */
const SWITCH_WINDOW_MS = 9 * 60_000;
export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json({
        ok: true,
        source: "myjcb",
        schemaVersion: env.COLLECTOR_SCHEMA_VERSION,
      });
    }
    return Response.json({ error: "Not found" }, { status: 404 });
  },
} satisfies ExportedHandler<MyJcbEnv>;
interface SharedResult {
  readonly runId: string;
  readonly status: CollectionManifest["status"];
  readonly connectionCount: number;
  readonly artifactCount: number;
  readonly failureCount: number;
  readonly blockers: readonly {
    connectionId: string;
    code: string;
  }[];
  readonly persistence: string;
  readonly terminalKey: string;
}
/**
 * The shared-target run (unified plan U09): the same collection, persisted to
 * the common DATA bucket through `packages/collection` with the terminal
 * written last. The per-source bucket is not written and the importer is not
 * called, so the run's bytes exist once (G1-15). A connection that needs a
 * human stays a reported state on its own unit and is never retried here
 * (G3-10, G3-11).
 */
/** Module-only executor; the entrypoint exposes it solely through validated private RPC. */
export async function runSharedCollection(
  env: MyJcbEnv,
  trigger: CollectionManifest["trigger"],
): Promise<SharedResult> {
  return withCollectionLease(env, "myjcb", async (signal) => {
    const startedAt = new Date().toISOString();
    const runId = crypto.randomUUID();
    // A run reads each connection's credit months, exports, debit and point
    // pages, so it writes more than the default cap (ADR 0135).
    const trace = createTrace("myjcb", runId, { maxLines: 1500 });
    const diagnostic = createDiagnostics("myjcb", runId, { onStage: trace.setStage });
    try {
      const plan = await diagnostic.step("configuration", () =>
        parseCardSwitchConfig(env.MYJCB_CARD_SWITCH, [CONNECTION_ID]).get(CONNECTION_ID),
      );
      const vault = {
        // The generated type knows the binding, not the other repository's entrypoint.
        vault: env.LOGIN as unknown as RecludatVault,
        identity: env.IDENTITY,
        trace,
        signal,
      };
      const connections: SharedConnectionRun[] = [];
      const failures: CollectionFailure[] = [];
      let artifactCount = 0;
      const runDocumentBudget = documentBudget();
      const switchDeadline = Date.parse(startedAt) + SWITCH_WINDOW_MS;
      const record = (collected: ConnectionCollection): void => {
        artifactCount += collected.artifacts.length;
        connections.push({ summary: collected.summary, artifacts: collected.artifacts });
        // A connection that stopped at a month keeps the months before it
        // and is recorded as a failure with its stage and position
        // (ADR 0005's amendment).
        const { stopCode, stopPosition } = collected.summary;
        if (stopCode !== undefined) {
          failures.push({
            connectionId: collected.summary.connectionId,
            operation: "collect",
            code: stopCode,
            ...(stopPosition === undefined ? {} : { position: stopPosition }),
          });
        }
      };
      try {
        const collected = await diagnostic.step("connection-collection", () =>
          collectConnection({
            connectionId: CONNECTION_ID,
            login: () =>
              loginWithPasskey(env.BROWSER, ({ request }) => readAssertion(vault, request), trace),
            diagnostic,
            documentBudget: runDocumentBudget,
            trace,
            ...(plan === undefined ? {} : { cardSwitch: plan, switchDeadline }),
          }),
        );
        record(collected);
        for (const card of collected.switched ?? []) record(card);
      } catch (error) {
        // The lease ended while the vault signed. No login was sent.
        if (error instanceof CollectionLeaseAbort) throw error;
        // Stopped before its first credit month: nothing is kept.
        const code = connectionStopCode(error);
        connections.push({
          summary: {
            connectionId: CONNECTION_ID,
            bootstrapMode: "passkey",
            status: code === "human_required" ? "human-required" : "failed",
            cardCount: 0,
            periodCount: 0,
            artifactCount: 0,
            stopCode: code,
            capturedMonthCount: 0,
            ...(plan === undefined
              ? {}
              : {
                  cardSwitch: {
                    code: "partial" as const,
                    cardCount: plan.cards.length,
                    reachedCount: 0,
                  },
                }),
          },
          artifacts: [],
        });
        failures.push({ connectionId: CONNECTION_ID, operation: "collect", code });
        // Every card the login would have switched to is a unit that says
        // why it was not reached, never a missing one (ADR 0137).
        for (const key of plan?.cards ?? [])
          record(
            failedSwitchedCard(
              myJcbSwitchedConnectionId(CONNECTION_ID, key),
              { bootstrapMode: "passkey", rootConnectionId: CONNECTION_ID },
              "card_switch_stopped",
            ),
          );
      }
      const completedAt = new Date().toISOString();
      // A connection that reports itself partial makes the run partial even
      // without a failure (ADR 0026).
      const whole =
        failures.length === 0 &&
        connections.every(
          (connection) =>
            connection.summary.status === "success" &&
            connection.summary.documentCode !== "partial" &&
            !(connection.summary.documentResults ?? []).some((doc) => doc.code !== "collected"),
        );
      const status = whole ? "success" : artifactCount === 0 ? "failed" : "partial";
      const input = {
        schemaVersion: env.COLLECTOR_SCHEMA_VERSION,
        runId,
        startedAt,
        completedAt,
        status,
        trigger,
        connections,
        failures,
      } as const;
      const outcome = await diagnostic.step("artifact-write", () =>
        persistSharedRun(sharedBucket(env.DATA), input),
      );
      logSharedRunDiagnostic(input, outcome);
      diagnostic.finish(status);
      return {
        runId,
        status,
        connectionCount: connections.length,
        artifactCount: outcome.artifactCount,
        failureCount: failures.length,
        // The blocker is reported as a code, never as upstream text.
        blockers: connections.flatMap((connection) =>
          connection.summary.status === "success"
            ? []
            : [
                {
                  connectionId: connection.summary.connectionId,
                  // The unit's code: the stop code, or for a connection that
                  // ran to the end but kept months unread,
                  // `scheduled_payments_page` or `collector_partial`.
                  code: connectionErrorCode(connection.summary) ?? "collector_partial",
                },
              ],
        ),
        persistence: outcome.result.outcome,
        terminalKey: outcome.result.terminalKey,
      };
    } catch (error) {
      diagnostic.finish("failed");
      throw error;
    }
  });
}
/** Private service-binding collection; public HTTP cannot invoke collection. */
export async function alarmCollection(
  env: Env,
  _cron: string,
  _scheduledTime: number,
): Promise<ScheduledResult> {
  try {
    return scheduledResult(await runSharedCollection(env, "scheduled"));
  } catch (error) {
    return scheduledFailure(error);
  }
}
