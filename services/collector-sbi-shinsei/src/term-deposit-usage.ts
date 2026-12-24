// The usage checks of this source (ADR 0152, issue 1242): does the owner hold a
// time or structured deposit now? No contract row has ever been seen, so none
// is parsed; a run only says whether the two contract lists are still empty.
import {
  usageCheckReport,
  type TerminalReport,
  type UsageCheckResult,
} from "../../../packages/collection/src/index";
import { validateKnownResponse } from "./response-schemas";
import type { JsonObject } from "./types";

/**
 * - `yenDeposit` is the validated `getYenDepositAccount` response, or nothing
 *   when that read failed.
 * - `foreignHoldings` is the text of `getForeignCurrencyProductDetails`, or
 *   `""` when that read failed. It is read for this only and not stored.
 */
export function termDepositUsage(input: {
  yenDeposit: JsonObject | undefined;
  foreignHoldings: unknown;
}): TerminalReport[] {
  return [
    usageCheckReport("foreign-term-deposit", foreignContracts(input.foreignHoldings)),
    usageCheckReport("yen-term-deposit", contracts(input.yenDeposit?.responseParam)),
  ];
}

function foreignContracts(raw: unknown): UsageCheckResult {
  if (typeof raw !== "string") return "unreadable";
  try {
    const response = validateKnownResponse("sbi-shinsei-foreign-holdings-v1", JSON.parse(raw));
    return contracts((response.responseParam as JsonObject).accountsNewOverview);
  } catch {
    return "unreadable";
  }
}

/** `tdDetails` lists time deposits, `sdDetails` structured ones; one row in either is enough. */
function contracts(holdings: unknown): UsageCheckResult {
  const { tdDetails, sdDetails } = (holdings ?? {}) as JsonObject;
  const lists = [tdDetails, sdDetails];
  if (lists.some((list) => Array.isArray(list) && list.length > 0)) return "in_use";
  return lists.every((list) => Array.isArray(list)) ? "unused" : "unreadable";
}
