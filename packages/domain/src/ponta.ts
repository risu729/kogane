// PontaWeb and Recruit Point use the same host and expose each other's
// balances. One projection includes only the two matching Ponta blocks.
import { hasExactKeys, isRecord } from "./guards.ts";
import { parseLocalDate } from "./time.ts";
import { DECIMAL_DIGIT_LIMIT } from "./values.ts";

function requireShape(condition: unknown): asserts condition {
  if (!condition) throw new Error("ponta_balance_unsupported");
}

function witness(value: unknown, parenthesized: boolean) {
  requireShape(
    isRecord(value) &&
      hasExactKeys(value, ["label", "amount", "through"]) &&
      value.label === "Pontaポイント" &&
      typeof value.amount === "string" &&
      typeof value.through === "string",
  );
  const digits = /^([1-9]\d*)ポイント$/u.exec(value.amount)?.[1];
  requireShape(digits && digits.length <= DECIMAL_DIGIT_LIMIT);
  const through = parenthesized ? /^（(.+)）$/u.exec(value.through)?.[1] : value.through;
  requireShape(through);
  const parts = /^(\d{4})\/(\d{1,2})\/(\d{1,2})まで$/u.exec(through);
  requireShape(parts && parts[1] !== "0000");
  const validThrough =
    parts[1] + "-" + parts[2]!.padStart(2, "0") + "-" + parts[3]!.padStart(2, "0");
  requireShape(parseLocalDate(validThrough) !== null);
  return { amount: digits, displayedExpiry: value.through, validThrough };
}

export function readPontaBalance(value: unknown) {
  requireShape(
    isRecord(value) &&
      hasExactKeys(value, ["page", "heading", "summary", "detail"]) &&
      value.page === "https://point.recruit.co.jp/point/pwbBalanceRef/" &&
      value.heading === "ポイント通帳",
  );
  const summary = witness(value.summary, true);
  const detail = witness(value.detail, false);
  requireShape(summary.amount === detail.amount && summary.validThrough === detail.validThrough);
  return { ...summary, detailExpiry: detail.displayedExpiry };
}
