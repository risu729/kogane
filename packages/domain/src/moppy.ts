// Project only the two children in display order. The separate passbook
// timestamp does not establish an observation minute for this summary.
import { hasExactKeys, isRecord } from "./guards.ts";
import { DECIMAL_DIGIT_LIMIT } from "./values.ts";

function requireShape(condition: unknown): asserts condition {
  if (!condition) throw new Error("moppy_balance_unsupported");
}

function points(value: unknown) {
  requireShape(
    typeof value === "string" &&
      value.length <= DECIMAL_DIGIT_LIMIT * 2 &&
      /^(?:0|[1-9]\d*|[1-9]\d{0,2}(?:,\d{3})+)P$/u.test(value),
  );
  const amount = value.slice(0, -1).replaceAll(",", "");
  requireShape(amount.length <= DECIMAL_DIGIT_LIMIT);
  return { amount, displayed: value };
}

export function readMoppyBalance(value: unknown) {
  requireShape(
    isRecord(value) &&
      hasExactKeys(value, ["page", "summary"]) &&
      value.page === "https://pc.moppy.jp/mypage/" &&
      Array.isArray(value.summary) &&
      value.summary.length === 2,
  );
  const pending: unknown = value.summary[1];
  requireShape(
    isRecord(pending) &&
      hasExactKeys(pending, ["label", "amount"]) &&
      pending.label === "判定中ポイント",
  );
  const held = points(value.summary[0]);
  // A zero held balance was never seen, so its layout is unknown.
  requireShape(held.amount !== "0");
  return { held, pending: points(pending.amount) };
}
