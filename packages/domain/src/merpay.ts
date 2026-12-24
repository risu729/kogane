// The two inquiries are public path labels only. An authenticated URL,
// another product's balance or a movement caption invalidates the capture.
import { hasExactKeys, isRecord } from "./guards.ts";
import { parseLocalDate } from "./time.ts";
import { DECIMAL_DIGIT_LIMIT } from "./values.ts";

function requireShape(condition: unknown): asserts condition {
  if (!condition) throw new Error("merpay_points_unsupported");
}

function quantity(value: unknown) {
  requireShape(
    typeof value === "string" &&
      value.length <= DECIMAL_DIGIT_LIMIT + 1 &&
      /^P[1-9]\d*$/u.test(value),
  );
  return value.slice(1);
}

function throughDay(row: unknown, seen: Set<string>) {
  requireShape(Array.isArray(row) && row.length === 2 && typeof row[0] === "string");
  const displayedExpiry = row[0];
  const match = /^([0-9]{4})\/([1-9]\d?)\/([1-9]\d?)$/u.exec(displayedExpiry);
  requireShape(match && match[1] !== "0000");
  const validThrough =
    match[1] + "-" + match[2]!.padStart(2, "0") + "-" + match[3]!.padStart(2, "0");
  requireShape(parseLocalDate(validThrough) !== null && !seen.has(validThrough));
  seen.add(validThrough);
  return { displayedExpiry, validThrough, quantity: quantity(row[1]) };
}

export function readMerpayPointsBalance(value: unknown) {
  requireShape(isRecord(value) && hasExactKeys(value, ["summary", "expiry"]));
  const { summary, expiry } = value;
  requireShape(
    isRecord(summary) &&
      hasExactKeys(summary, ["page", "heading", "label", "amount"]) &&
      summary.page === "https://jp.mercari.com/mypage/points" &&
      summary.heading === "ポイント" &&
      summary.label === "ポイント",
  );
  requireShape(
    isRecord(expiry) &&
      hasExactKeys(expiry, ["page", "heading", "tab", "active", "rows"]) &&
      expiry.page === "https://jp.mercari.com/mypage/point/expiration" &&
      expiry.heading === "ポイント履歴" &&
      expiry.tab === "有効期限" &&
      expiry.active === "page" &&
      Array.isArray(expiry.rows) &&
      expiry.rows.length > 0,
  );
  const amount = quantity(summary.amount);
  const seen = new Set<string>();
  const validThroughRows = Array.from(expiry.rows, (row: unknown) => throughDay(row, seen));
  // The rows explain one amount. Reject a changed balance, duplicate
  // rendering or incomplete list rather than creating another holding.
  requireShape(
    validThroughRows.reduce((sum, row) => sum + BigInt(row.quantity), 0n) === BigInt(amount),
  );
  return { amount, validThroughRows };
}
