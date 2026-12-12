// `GET /api/v2/decisions/pending`: what waits for the owner's decision, one
// line per kind of open proposal (ADR 0126), for the ホーム page. Operator-only,
// like the review pages it points at. The answer is the application service's
// (`readPendingDecisions`), the one an agent gets from
// `kogane.decisions.pending` under its own grant, so a page and an agent read
// one answer. It plans, approves and commits nothing.
import { ERROR_STATUS, fullGrant, type Grant } from "../../../packages/application/src/index";
import {
  readPendingDecisions,
  type PendingDecisionsOutcome,
} from "../../../packages/application/src/query/pending-decisions.ts";
import type { PendingDecisionLine } from "../../../packages/domain/src/pending-decisions.ts";
import { PENDING_DECISIONS_PATH } from "../../../packages/observation-shared/src/pending-decisions-contract.ts";
import { d1Executor } from "../../../packages/read-model/src/d1.ts";
import { cardPurchasesAvailable } from "./card-purchases-api";
import { cardSettlementsAvailable } from "./card-settlements-api";
import { commandsEnabled } from "./command-api";
import { principalFor } from "./grants";
import { assertMethod, HttpError, json, READ_METHODS } from "./http";
import { schedulesServed } from "./schedule-tools";

export { PENDING_DECISIONS_PATH };

/**
 * The summary for `grant`, with what this deployment serves: the route and
 * the MCP tool both call this, so the served lines are the same on both.
 */
export async function pendingDecisionsFor(
  env: Env,
  grant: Grant,
): Promise<PendingDecisionsOutcome> {
  const outcome = await readPendingDecisions({
    grant,
    sql: d1Executor(env.DB),
    served: {
      cardSettlements: await cardSettlementsAvailable(env),
      cardPurchases: await cardPurchasesAvailable(env),
      schedules: schedulesServed(env),
      commands: commandsEnabled(env),
    },
    now: new Date().toISOString(),
  });
  if (outcome.ok) logOverloadedLines(outcome.answer.kinds);
  return outcome;
}

/**
 * One closed line when the store refused a line's read as overloaded. The
 * answer still succeeds with that line `store_overloaded` (ADR 0126,
 * amendment 2026-12-12), so `catalogue` logs nothing for it; this line keeps
 * the overload visible in Workers Logs as `catalogue_read_failed` does for
 * every other read. The kinds only: closed codes, never the error's message.
 */
function logOverloadedLines(lines: readonly PendingDecisionLine[]): void {
  const kinds = lines.flatMap((line) => (line.reason === "store_overloaded" ? [line.kind] : []));
  if (kinds.length === 0) return;
  try {
    console.error(
      JSON.stringify({
        event: "pending_decisions_store_overloaded",
        errorKind: "overloaded",
        kinds,
      }),
    );
  } catch {
    /* Logging never changes the answer. */
  }
}

/**
 * Call only after the Access authentication gate; `subject` is the subject it
 * proved. Returns null for any other path. The route takes no parameter: any
 * query parameter is refused, never ignored. The operator reads with the
 * authority an MCP client holds (ADR 0084), so both see the same lines.
 */
export async function pendingDecisionsApi(
  request: Request,
  env: Env,
  url: URL,
  subject: string,
): Promise<Response | null> {
  if (url.pathname !== PENDING_DECISIONS_PATH) return null;
  assertMethod(request, READ_METHODS);
  const principal = principalFor(env, subject);
  if (principal.kind !== "human" || !principal.capabilities.includes("interpretation.accept"))
    throw new HttpError(403, "operator_required");
  if ([...url.searchParams.keys()].length > 0) throw new HttpError(400, "invalid_query");
  const outcome = await pendingDecisionsFor(env, fullGrant(subject));
  if (!outcome.ok) return json(outcome.error, ERROR_STATUS[outcome.error.code]);
  return json({ apiVersion: 2, ...outcome.answer });
}
