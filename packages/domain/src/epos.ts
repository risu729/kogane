// The closed, rendered-cell projections collected from EPOS Net. Validate at
// both boundaries. Do not retain a member page, identifiers or unrelated cells.
import { hasExactKeys, isRecord } from "./guards.ts";
import { parseLocalDate } from "./time.ts";
import { DECIMAL_DIGIT_LIMIT } from "./values.ts";

type Table = { headers: string[]; rows: string[][] };
type MonthlyUsage = { month: string; shopping: Table; cashAdvances: Table };
type Payments = { columns: string[]; dates: string[]; amounts: string[] };
type PointMonth = { month: string; credit: string; debit: string };
type Points = { label: string; balance: string; months: PointMonth[] };
type PrepaidBalance = { label: string; balance: string };

function requireShape(condition: unknown): asserts condition {
  if (!condition) throw new Error("epos_shape_unsupported");
}

function text(value: unknown): string {
  requireShape(typeof value === "string");
  return value.trim();
}
function cells(value: unknown): string[] {
  requireShape(Array.isArray(value));
  return Array.from(value, text);
}
function labels(value: unknown, expected: string[]): string[] {
  const row = cells(value);
  requireShape(row.length === expected.length && row.every((cell, i) => cell === expected[i]));
  return row;
}
function table(value: unknown, expected: string[]): Table {
  requireShape(
    isRecord(value) &&
      hasExactKeys(value, ["headers", "rows"]) &&
      Array.isArray(value.rows) &&
      value.rows.length > 0,
  );
  return { headers: labels(value.headers, expected), rows: Array.from(value.rows, cells) };
}
function calendar(value: string): string {
  requireShape(parseLocalDate(value) !== null);
  return value;
}
function month(value: string): string {
  calendar(value + "-01");
  return value;
}
function japaneseDay(value: string): string {
  return calendar(value.replace(/^(\d{4})年(\d{2})月(\d{2})日$/u, "$1-$2-$3"));
}
function units(value: string, unit: string): string {
  requireShape(value.endsWith(unit));
  const count = value.slice(0, -unit.length).trimEnd();
  requireShape(/^(?:0|[1-9]\d*|[1-9]\d{0,2}(?:,\d{3})+)$/u.test(count));
  const digits = count.replaceAll(",", "");
  requireShape(digits.length <= DECIMAL_DIGIT_LIMIT);
  return digits;
}

const shoppingHeaders = [
  "ご利用年月日",
  "ご利用場所",
  "ご利用内容",
  "ご利用金額（元金）",
  "支払区分",
  "お支払開始月",
  "備考",
];
export function eposEmptyUsage(rows: readonly string[][]): boolean {
  return rows.length === 1 && rows[0]!.length === 1 && rows[0]![0] === "ご利用履歴はございません。";
}
export function eposShoppingRow(row: string[], selected: string) {
  requireShape(row.length === shoppingHeaders.length);
  const [date, place, content, amount, method, start, remark] = row;
  requireShape(
    /^\d{4}\/\d{2}\/\d{2}$/u.test(date!) &&
      place !== "" &&
      content === "－" &&
      method === "1回払い" &&
      /^\d{4}\/\d{2}$/u.test(start!),
  );
  const usedOn = calendar(date!.replaceAll("/", "-"));
  requireShape(usedOn.slice(0, 7) === selected);
  const negative = amount!.startsWith("-");
  const magnitude = units(negative ? amount!.slice(1) : amount!, "円");
  requireShape(!negative || magnitude.length < DECIMAL_DIGIT_LIMIT);
  const cancellation = /^お取消日\s*(\d{4}年\d{2}月\d{2}日)$/u.exec(remark!);
  requireShape(negative ? cancellation && magnitude !== "0" : remark === "");
  return {
    usedOn,
    place: place!,
    amount: negative ? "-" + magnitude : magnitude,
    paymentStartMonth: month(start!.replace("/", "-")),
    cancelledOn: cancellation ? japaneseDay(cancellation[1]!) : null,
  };
}
export function readEposMonthlyUsage(value: unknown, selected: string): MonthlyUsage {
  requireShape(
    isRecord(value) &&
      hasExactKeys(value, ["month", "shopping", "cashAdvances"]) &&
      typeof selected === "string" &&
      value.month === month(selected),
  );
  const shopping = table(value.shopping, shoppingHeaders);
  const cashAdvances = table(
    value.cashAdvances,
    shoppingHeaders.filter((label) => label !== "ご利用内容"),
  );
  requireShape(eposEmptyUsage(cashAdvances.rows));
  if (!eposEmptyUsage(shopping.rows)) {
    for (const row of shopping.rows) eposShoppingRow(row, selected);
  }
  return { month: selected, shopping, cashAdvances };
}

export function eposBill(payments: Payments, index: 1 | 2) {
  const date =
    /^(\d{4}年\d{2}月\d{2}日)(?:\s*\(\s*お引落し日\s*(\d{4}年\d{2}月\d{2}日)\s*\))?$/u.exec(
      payments.dates[index]!,
    );
  const amount = /^([0-9,]+\s*円)\s*\(\s*(確定|未確定)\s*\)$/u.exec(payments.amounts[index]!);
  requireShape(date && amount);
  return {
    scheduledOn: japaneseDay(date[1]!),
    debitOn: date[2] ? japaneseDay(date[2]) : null,
    amount: units(amount[1]!, "円"),
    finality: amount[2]!,
  };
}
export function readEposPayments(value: unknown): Payments {
  requireShape(isRecord(value) && hasExactKeys(value, ["columns", "dates", "amounts"]));
  const columns = labels(value.columns, ["", "今回お支払い分", "次回お支払い分"]);
  const dates = cells(value.dates);
  const amounts = cells(value.amounts);
  requireShape(
    dates.length === 3 &&
      dates[0] === "お支払い予定日" &&
      amounts.length === 3 &&
      amounts[0] === "お支払い予定額",
  );
  const payments = { columns, dates, amounts };
  eposBill(payments, 1);
  eposBill(payments, 2);
  return payments;
}

export function eposPaymentRow(row: string[]) {
  const date = /^(\d{4})\/(\d{1,2})\/(\d{2})$/u.exec(row[0]!);
  requireShape(date && row.length === 4 && row[2] === "口座引落" && row[3] === "");
  return {
    paidOn: calendar(date[1] + "-" + date[2]!.padStart(2, "0") + "-" + date[3]),
    amount: units(row[1]!, "円"),
  };
}
export function readEposPaymentHistory(value: unknown): Table {
  const history = table(value, ["お支払日", "お支払額", "お支払方法", ""]);
  for (const row of history.rows) eposPaymentRow(row);
  return history;
}

export function eposPointsBalance(balance: string): string {
  return units(balance, "ポイント");
}
export function eposPointMonth(row: PointMonth) {
  const period = /^(\d{4})年(\d{1,2})月$/u.exec(row.month);
  requireShape(period && row.credit.startsWith("加算：") && row.debit.startsWith("減算："));
  return {
    month: month(period[1] + "-" + period[2]!.padStart(2, "0")),
    credit: eposPointsBalance(row.credit.slice(3).trimStart()),
    debit: eposPointsBalance(row.debit.slice(3).trimStart()),
  };
}
export function readEposPoints(value: unknown): Points {
  requireShape(
    isRecord(value) &&
      hasExactKeys(value, ["label", "balance", "months"]) &&
      value.label === "現在のポイント残高" &&
      Array.isArray(value.months) &&
      value.months.length === 6,
  );
  const balance = text(value.balance);
  eposPointsBalance(balance);
  const seen = new Set<string>();
  const months = Array.from(value.months, (item: unknown) => {
    requireShape(isRecord(item) && hasExactKeys(item, ["month", "credit", "debit"]));
    const row = { month: text(item.month), credit: text(item.credit), debit: text(item.debit) };
    const normalized = eposPointMonth(row);
    requireShape(!seen.has(normalized.month));
    seen.add(normalized.month);
    return row;
  });
  return { label: value.label, balance, months };
}

export function eposPrepaid(row: PrepaidBalance) {
  const label = /^現在の残高\s*\(\s*(\d{4}\/\d{2}\/\d{2})現在\s*\)$/u.exec(row.label);
  requireShape(label);
  return { asOf: calendar(label[1]!.replaceAll("/", "-")), amount: units(row.balance, "円") };
}
export function readEposPrepaidBalance(value: unknown): PrepaidBalance {
  requireShape(isRecord(value) && hasExactKeys(value, ["label", "balance"]));
  const row = { label: text(value.label), balance: text(value.balance) };
  eposPrepaid(row);
  return row;
}
