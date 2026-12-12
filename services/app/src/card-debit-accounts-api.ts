// `GET /api/v2/reconciliation/card-debit-accounts`: which bank account each
// credit card is debited from, with the evidence each answer rests on, for
// the `カード照合` page (docs/card-settlements.md, Debit account per card;
// ADR 0114). Operator-only, like the candidate list it sits beside. The
// answer is the application service's (`reviewCardDebitAccounts`), the one an
// agent gets from `kogane.card-settlements.debit-accounts` under its own
// grant, so a page and an agent read one answer. It plans, approves and
// commits nothing. `?view=upcoming` is the `次回の引落` section: each card's
// next bill and whether its debit account's reported balance covers it
// (`reviewUpcomingCardBills`, the same service as the tool's
// `view: "upcoming"`; ADR 0114's 2026-11-19 amendment). `?view=automation`
// counts what automatic settlement would do under the owner's debit-account
// settings (`reviewCardSettingAutomation`, the tool's `view: "automation"`;
// ADR 0139's shadow amendment).
import { ERROR_STATUS } from "../../../packages/application/src/index";
import { reviewCardDebitAccounts } from "../../../packages/application/src/query/card-debit-accounts.ts";
import { reviewCardSettingAutomation } from "../../../packages/application/src/query/card-setting-automation.ts";
import {
  reviewUpcomingCardBills,
  tokyoDate,
} from "../../../packages/application/src/query/card-upcoming-bills.ts";
import { CARD_DEBIT_ACCOUNTS_PATH } from "../../../packages/observation-shared/src/card-debit-accounts-contract.ts";
import { d1Executor } from "../../../packages/read-model/src/d1.ts";
import { readerGrant } from "./agent-api";
import { cardSettlementsAvailable } from "./card-settlements-api";
import { principalFor } from "./grants";
import { assertMethod, HttpError, json, READ_METHODS } from "./http";

export { CARD_DEBIT_ACCOUNTS_PATH };

/**
 * Call only after the Access authentication gate; `subject` is the subject it
 * proved. Returns null for any other path. The route takes one optional
 * parameter, `view=upcoming` or `view=automation`; any other parameter, or that one repeated or
 * with another value, is refused, never ignored.
 */
export async function cardDebitAccountsApi(
  request: Request,
  env: Env,
  url: URL,
  subject: string,
): Promise<Response | null> {
  if (url.pathname !== CARD_DEBIT_ACCOUNTS_PATH) return null;
  assertMethod(request, READ_METHODS);
  if (!(await cardSettlementsAvailable(env))) throw new HttpError(404, "not_found");
  const principal = principalFor(env, subject);
  if (principal.kind !== "human" || !principal.capabilities.includes("interpretation.accept"))
    throw new HttpError(403, "operator_required");
  const keys = [...url.searchParams.keys()];
  const view = keys.length === 1 ? url.searchParams.getAll("view").join() : null;
  const upcoming = view === "upcoming";
  const automation = view === "automation";
  if (keys.length > 0 && !upcoming && !automation) throw new HttpError(400, "invalid_query");
  if (automation) {
    const shadow = await reviewCardSettingAutomation({
      grant: readerGrant(subject),
      sql: d1Executor(env.DB),
    });
    if (!shadow.ok) return json(shadow.error, ERROR_STATUS[shadow.error.code]);
    return json({ apiVersion: 2, ...shadow.review });
  }
  if (upcoming) {
    const bills = await reviewUpcomingCardBills({
      grant: readerGrant(subject),
      sql: d1Executor(env.DB),
      date: tokyoDate(Date.now()),
    });
    if (!bills.ok) return json(bills.error, ERROR_STATUS[bills.error.code]);
    return json({ apiVersion: 2, ...bills.review });
  }
  const outcome = await reviewCardDebitAccounts({
    grant: readerGrant(subject),
    sql: d1Executor(env.DB),
  });
  if (!outcome.ok) return json(outcome.error, ERROR_STATUS[outcome.error.code]);
  return json({ apiVersion: 2, ...outcome.review });
}
