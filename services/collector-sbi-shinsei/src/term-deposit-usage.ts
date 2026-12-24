// The usage checks of this source (ADR 0152, issue 1242): does the owner hold a
// time or structured deposit now? No contract row has ever been seen, so none
// is parsed; a run only says whether the two holdings lists are still empty.
import {
  usageCheckReport,
  type TerminalReport,
  type UsageCheckResult,
} from "../../../packages/collection/src/index";
import { validateKnownResponse } from "./response-schemas";
import type { JsonObject, ResponseSchemaId } from "./types";

/**
 * - `termDeposits` is the handoff's `{ yen, foreign }`: the text of
 *   `getYenProductDetails` and of `getForeignCurrencyProductDetails`, each `""`
 *   when that read failed. It is used for this only and not stored.
 * - `yenDeposit` is the core `getYenDepositAccount` response, which has the two
 *   yen lists too. Whether it fills them was never seen, so a row there says
 *   `in_use`, but empty lists there prove nothing.
 */
export function termDepositUsage(
  termDeposits: unknown,
  yenDeposit: JsonObject | undefined,
): TerminalReport[] {
  const { yen, foreign } = (termDeposits ?? {}) as JsonObject;
  return [
    usageCheckReport(
      "foreign-term-deposit",
      contracts(
        "sbi-shinsei-foreign-holdings-v1",
        foreign,
        (response) => response.accountsNewOverview,
      ),
    ),
    usageCheckReport(
      "yen-term-deposit",
      hasContract(yenDeposit?.responseParam)
        ? "in_use"
        : contracts("sbi-shinsei-yen-holdings-v1", yen, (response) => response),
    ),
  ];
}

function contracts(
  schema: ResponseSchemaId,
  raw: unknown,
  holdings: (response: JsonObject) => unknown,
): UsageCheckResult {
  if (typeof raw !== "string") return "unreadable";
  try {
    const { responseParam } = validateKnownResponse(schema, JSON.parse(raw));
    const lists = holdings(responseParam as JsonObject);
    if (hasContract(lists)) return "in_use";
    const { tdDetails, sdDetails } = lists as JsonObject;
    return Array.isArray(tdDetails) && Array.isArray(sdDetails) ? "unused" : "unreadable";
  } catch {
    return "unreadable";
  }
}

/** `tdDetails` lists time deposits, `sdDetails` structured ones; one row in either is enough. */
function hasContract(holdings: unknown): boolean {
  const { tdDetails, sdDetails } = (holdings ?? {}) as JsonObject;
  return [tdDetails, sdDetails].some((list) => Array.isArray(list) && list.length > 0);
}
