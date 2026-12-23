// Only the labelled My Page widget has both fields. The header and history
// page repeat the balance without necessarily displaying a validity date.
import { hasExactKeys, isRecord } from "./guards.ts";
import { parseLocalDate } from "./time.ts";
import { DECIMAL_DIGIT_LIMIT } from "./values.ts";

function requireShape(condition: unknown): asserts condition {
  if (!condition) throw new Error("yodobashi_balance_unsupported");
}

export function readYodobashiBalance(value: unknown) {
  requireShape(
    isRecord(value) &&
      hasExactKeys(value, ["label", "amount", "unit", "through", "validity"]) &&
      value.label === "ゴールドポイント" &&
      value.unit === "ゴールドポイント" &&
      value.validity === "まで有効" &&
      typeof value.amount === "string" &&
      value.amount.length <= DECIMAL_DIGIT_LIMIT &&
      /^[1-9]\d*$/u.test(value.amount) &&
      typeof value.through === "string",
  );
  const parts = /^(\d{4})年(\d{1,2})月(\d{1,2})日$/u.exec(value.through);
  requireShape(parts && parts[1] !== "0000");
  const validThrough =
    parts[1] + "-" + parts[2]!.padStart(2, "0") + "-" + parts[3]!.padStart(2, "0");
  requireShape(parseLocalDate(validThrough) !== null);
  return { amount: value.amount, displayedExpiry: value.through, validThrough };
}
