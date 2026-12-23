// Projection of the three balance tables from one WESTER inquiry. Never
// carry the member prefix, account identifiers or personal links through.
import { hasExactKeys, isRecord } from "./guards.ts";
import { parseLocalDate } from "./time.ts";
import { DECIMAL_DIGIT_LIMIT } from "./values.ts";

function requireShape(condition: unknown): asserts condition {
  if (!condition) throw new Error("wester_points_unsupported");
}

// Digits without grouping: no grouped amount was seen, so its form is unknown.
function amount(value: unknown): string {
  requireShape(typeof value === "string");
  const digits = /^([1-9]\d*)ポイント$/u.exec(value)?.[1];
  requireShape(digits && digits.length <= DECIMAL_DIGIT_LIMIT);
  return digits;
}

// Zero was seen only in the limited section, whose sole known amount it is.
const LIMITED_ZERO = "0ポイント";

function section(value: unknown, heading: string, rowCount: number) {
  requireShape(
    isRecord(value) &&
      hasExactKeys(value, ["heading", "rows"]) &&
      value.heading === heading &&
      Array.isArray(value.rows) &&
      value.rows.length === rowCount,
  );
  const first: unknown = value.rows[0];
  requireShape(Array.isArray(first) && first.length === 2 && first[0] === "現在のポイント合計");
  return { displayed: first[1] as unknown, rows: value.rows };
}

function throughDay(row: unknown) {
  requireShape(Array.isArray(row) && row.length === 2 && typeof row[0] === "string");
  const displayedExpiry = row[0];
  const date = /^(\d{4}\/\d{2}\/\d{2}) までの有効ポイント$/u.exec(displayedExpiry)?.[1];
  requireShape(date && !date.startsWith("0000/"));
  const validThrough = date.replaceAll("/", "-");
  requireShape(parseLocalDate(validThrough) !== null);
  return { displayedExpiry, validThrough, quantity: amount(row[1]) };
}

export function readWesterPointsBalance(value: unknown) {
  requireShape(
    isRecord(value) &&
      hasExactKeys(value, ["heading", "sections"]) &&
      value.heading === "WESTERポイント照会" &&
      Array.isArray(value.sections) &&
      value.sections.length === 3,
  );
  const total = section(value.sections[0], "様の現在のWESTERポイント", 1);
  const basic = section(value.sections[1], "基本ポイント", 3);
  const limited = section(value.sections[2], "期間・用途限定ポイント", 1);
  // No evidence for a positive restricted layout or another point type.
  requireShape(limited.displayed === LIMITED_ZERO);
  const totalQuantity = amount(total.displayed);
  const basicQuantity = amount(basic.displayed);
  requireShape(totalQuantity === basicQuantity);
  const first = throughDay(basic.rows[1]);
  const second = throughDay(basic.rows[2]);
  requireShape(
    first.validThrough !== second.validThrough &&
      BigInt(first.quantity) + BigInt(second.quantity) === BigInt(basicQuantity),
  );
  return {
    total: totalQuantity,
    basic: basicQuantity,
    limited: "0",
    basicRows: [first, second],
  };
}
