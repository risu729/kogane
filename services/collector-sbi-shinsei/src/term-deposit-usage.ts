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
 * `termDeposits` is the handoff's `{ yen, foreign }`: the text of
 * `getYenProductDetails` and of `getForeignCurrencyProductDetails`, each `""`
 * when that read failed. It is used for this only and not stored.
 */
export function termDepositUsage(termDeposits: unknown): TerminalReport[] {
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
      contracts("sbi-shinsei-yen-holdings-v1", yen, (response) => response),
    ),
  ];
}

/** `tdDetails` lists time deposits, `sdDetails` structured ones; one row in either is enough. */
function contracts(
  schema: ResponseSchemaId,
  raw: unknown,
  holdings: (response: JsonObject) => unknown,
): UsageCheckResult {
  if (typeof raw !== "string") return "unreadable";
  let lists: unknown[];
  try {
    const { responseParam } = validateKnownResponse(schema, JSON.parse(raw));
    const { tdDetails, sdDetails } = holdings(responseParam as JsonObject) as JsonObject;
    lists = [tdDetails, sdDetails];
  } catch {
    return "unreadable";
  }
  if (lists.some((list) => Array.isArray(list) && list.length > 0)) return "in_use";
  return lists.every((list) => Array.isArray(list)) ? "unused" : "unreadable";
}
