// The projection of the Smart EX usage history: what was bought, cancelled and
// charged for a refund. Neither the member nor a journey is part of it, only the
// ride day (docs/sources/smart-ex.md).
import { hasExactKeys, isRecord } from "./guards.ts";
import { parseLocalDate } from "./time.ts";
import { DECIMAL_DIGIT_LIMIT } from "./values.ts";

function requireShape(condition: unknown): asserts condition {
  if (!condition) throw new Error("smart_ex_shape_unsupported");
}

/** `2096年2月1日`, whose month and day carry no leading zero. */
function writtenDay(value: unknown): string {
  const day =
    typeof value === "string" && /^(\d{4})年([1-9]\d?)月([1-9]\d?)日$/u.exec(value)?.slice(1);
  requireShape(day);
  const written = day.map((part) => part.padStart(2, "0")).join("-");
  requireShape(parseLocalDate(written) !== null);
  return written;
}

// The sign says which way the money goes on the card: a cancellation gives back
// what the purchase took, and the fee of the refund is charged on its own.
const USAGE_KINDS = {
  購入: { status: "reported-purchase", sign: "" },
  取消: { status: "reported-cancellation", sign: "-" },
  払戻手数料: { status: "reported-refund-fee", sign: "" },
} as const;

function usageItem(value: unknown, from: string, to: string) {
  requireShape(
    isRecord(value) &&
      hasExactKeys(value, ["billedOn", "kind", "rideOn", "amount"]) &&
      typeof value.kind === "string" &&
      Object.hasOwn(USAGE_KINDS, value.kind) &&
      typeof value.amount === "string",
  );
  const kind = value.kind as keyof typeof USAGE_KINDS;
  const { status, sign } = USAGE_KINDS[kind];
  const billedOn = writtenDay(value.billedOn);
  requireShape(from <= billedOn && billedOn <= to);
  const amount = /^￥(-?)(0|[1-9]\d{0,2}(?:,\d{3})*)$/u.exec(value.amount);
  const digits = amount?.[2]!.replaceAll(",", "") ?? "";
  requireShape(amount?.[1] === sign && digits.length < DECIMAL_DIGIT_LIMIT);
  requireShape(sign === "" || digits !== "0");
  return {
    billedOn,
    kind,
    status,
    // A cancelled reservation no longer shows a ride day.
    rideDate: value.rideOn === "" ? null : writtenDay(value.rideOn),
    amountYen: sign + digits,
  };
}

/** Every item of the whole range the usage history offers, by reservation. */
export function readSmartExUsageHistory(value: unknown) {
  requireShape(
    isRecord(value) &&
      hasExactKeys(value, ["offered", "range", "count", "emptyMessage", "reservations"]) &&
      typeof value.range === "string" &&
      // The page opens with a shorter range. Only the whole one is read.
      value.offered === "照会期間（" + value.range + "）" &&
      Array.isArray(value.reservations),
  );
  const range = value.range.split("〜");
  requireShape(range.length === 2);
  const [from, to] = [writtenDay(range[0]), writtenDay(range[1])];
  requireShape(from <= to);
  const reservations = Array.from(value.reservations, (reservation) => {
    requireShape(
      isRecord(reservation) &&
        hasExactKeys(reservation, ["number", "rows"]) &&
        typeof reservation.number === "string" &&
        Array.isArray(reservation.rows) &&
        reservation.rows.length > 0,
    );
    const number = /^お預かり番号：(\d{4})$/u.exec(reservation.number)?.[1];
    requireShape(number);
    return { number, rows: Array.from(reservation.rows, (row) => usageItem(row, from, to)) };
  });
  const items = reservations.reduce((sum, { rows }) => sum + rows.length, 0);
  requireShape(
    value.count === "合計" + items + "件" &&
      value.emptyMessage === (items === 0 ? "指定された期間の履歴はありません。" : null),
  );
  return { from, to, reservations };
}
