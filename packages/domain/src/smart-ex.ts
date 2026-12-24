// Projections of the two EX point pages. The member's name and number and the
// rest of the page never enter them. The reason of a history row is kept: it
// is the only place that names the journey (docs/sources/smart-ex.md).
import { hasExactKeys, isRecord } from "./guards.ts";
import { parseLocalDate } from "./time.ts";
import { DECIMAL_DIGIT_LIMIT } from "./values.ts";

function requireShape(condition: unknown): asserts condition {
  if (!condition) throw new Error("smart_ex_shape_unsupported");
}

function points(value: unknown): string {
  requireShape(
    typeof value === "string" && /^(?:0|[1-9]\d*|[1-9]\d{0,2}(?:,\d{3})+)$/u.test(value),
  );
  const digits = value.replaceAll(",", "");
  requireShape(digits.length < DECIMAL_DIGIT_LIMIT);
  return digits;
}

function date(value: unknown): string {
  requireShape(typeof value === "string" && /^\d{4}\/\d{2}\/\d{2}$/u.test(value));
  const day = value.replaceAll("/", "-");
  requireShape(parseLocalDate(day) !== null);
  return day;
}

/** The two kinds of EX point, as both pages label them. */
const CATEGORIES = { basic: "EXポイント(基本)", limited: "EXポイント(限定)" } as const;
type Category = keyof typeof CATEGORIES;

function throughDay(value: unknown) {
  requireShape(
    isRecord(value) &&
      hasExactKeys(value, ["label", "through", "amount", "unit"]) &&
      value.label === "有効期限" &&
      value.unit === "ポイント",
  );
  const quantity = points(value.amount);
  requireShape(quantity !== "0");
  return { validThrough: date(value.through), quantity };
}

function categoryBalance(value: unknown, category: Category) {
  requireShape(
    isRecord(value) &&
      hasExactKeys(value, ["label", "amount", "unit", "rows"]) &&
      value.label === CATEGORIES[category] &&
      value.unit === "ポイント" &&
      Array.isArray(value.rows),
  );
  const amount = points(value.amount);
  const rows = Array.from(value.rows, throughDay);
  // The dated rows are the whole of the amount. A row the capture lost, or a
  // point without a date, does not add up.
  requireShape(rows.reduce((sum, row) => sum + BigInt(row.quantity), 0n) === BigInt(amount));
  return { amount, rows };
}

export function readSmartExPointsBalance(value: unknown) {
  requireShape(
    isRecord(value) &&
      hasExactKeys(value, ["label", "amount", "unit", "categories"]) &&
      value.label === "現在の利用可能EXポイント" &&
      value.unit === "ポイント" &&
      Array.isArray(value.categories) &&
      value.categories.length === 2,
  );
  const total = points(value.amount);
  const basic = categoryBalance(value.categories[0], "basic");
  const limited = categoryBalance(value.categories[1], "limited");
  requireShape(BigInt(basic.amount) + BigInt(limited.amount) === BigInt(total));
  return { total, basic, limited };
}

// 利用 was not seen in a history yet, so its sign and reason are unknown.
const ACTIONS = {
  獲得: { status: "reported-award", sign: "+" },
  失効: { status: "reported-expiry", sign: "-" },
} as const;

/** `乗車日：2096/02/10 ／お預り番号：0001` above the journey, or one plain line. */
function reason(value: unknown) {
  requireShape(typeof value === "string" && value.trim() !== "" && value.length <= 1024);
  const ride = /^乗車日：(\d{4}\/\d{2}\/\d{2}) ?／お預り番号：(\d+)\n([^\n]+)$/u.exec(value);
  if (!ride) {
    // A ride written in another form would hide its day and number in the text.
    requireShape(!value.includes("乗車日"));
    return { description: value, rideDate: null, reservationNumber: null };
  }
  return { description: ride[3]!, rideDate: date(ride[1]), reservationNumber: ride[2]! };
}

function activity(value: unknown, month: string) {
  requireShape(
    isRecord(value) &&
      hasExactKeys(value, ["reflectedDate", "action", "category", "amount", "reason"]) &&
      typeof value.action === "string" &&
      Object.hasOwn(ACTIONS, value.action) &&
      typeof value.amount === "string",
  );
  const { status, sign } = ACTIONS[value.action as keyof typeof ACTIONS];
  const reflectedDate = date(value.reflectedDate);
  const category = (Object.keys(CATEGORIES) as Category[]).find(
    (key) => CATEGORIES[key] === value.category,
  );
  requireShape(reflectedDate.startsWith(month + "-") && category && value.amount[0] === sign);
  const quantity = points(value.amount.slice(1));
  requireShape(quantity !== "0");
  return {
    reflectedDate,
    status,
    category,
    signedPoints: sign === "-" ? "-" + quantity : quantity,
    ...reason(value.reason),
  };
}

export function readSmartExPointsHistory(value: unknown, month: string) {
  requireShape(
    isRecord(value) &&
      hasExactKeys(value, ["month", "rows", "pagerItems", "emptyMessage"]) &&
      /^\d{4}-\d{2}$/u.test(month) &&
      parseLocalDate(month + "-01") !== null &&
      value.month === month.replace("-", "/") &&
      Array.isArray(value.rows) &&
      // One page is all of a month. A second page has not been seen, and a month
      // cut at its first page would replace a fuller capture in Transactions.
      value.pagerItems === (value.rows.length === 0 ? 0 : 1) &&
      value.emptyMessage ===
        (value.rows.length === 0 ? "参照可能なポイント情報はございません。" : null),
  );
  return Array.from(value.rows, (row) => activity(row, month));
}
