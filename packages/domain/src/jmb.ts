// Only the signed-in mileage home is attested. The adjacent link opens
// a different authentication boundary and its destination is excluded.
import { hasExactKeys, isRecord } from "./guards.ts";
import { DECIMAL_DIGIT_LIMIT } from "./values.ts";

function requireShape(condition: unknown): asserts condition {
  if (!condition) throw new Error("jmb_mileage_unsupported");
}

export function readJmbMileageBalance(value: unknown) {
  requireShape(
    isRecord(value) &&
      hasExactKeys(value, ["page", "signedInLink", "rows"]) &&
      value.page === "https://www.jal.co.jp/ja-jp/mileage.html" &&
      value.signedInLink === "ログアウト" &&
      Array.isArray(value.rows) &&
      value.rows.length === 1,
  );
  const row: unknown = value.rows[0];
  requireShape(Array.isArray(row) && row.length === 2 && row[0] === "有効マイル");
  const displayed: unknown = row[1];
  requireShape(typeof displayed === "string" && displayed.length <= DECIMAL_DIGIT_LIMIT * 2 + 3);
  const text = /^([1-9]\d*|[1-9]\d{0,2}(?:,\d{3})+)マイル$/u.exec(displayed)?.[1];
  requireShape(text);
  const amount = text.replaceAll(",", "");
  requireShape(amount.length <= DECIMAL_DIGIT_LIMIT);
  return { amount, displayed };
}
