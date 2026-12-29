// A bounded projection of a single bound My Digital Connect card. The card
// alias comes from the collector, never the partially masked number or name.
import { hasExactKeys, isRecord } from "./guards.ts";
import { parseLocalDate } from "./time.ts";
import { DECIMAL_DIGIT_LIMIT } from "./values.ts";

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("mufg_card_unsupported");
}

function exact(value: unknown, keys: string[]): Record<string, unknown> {
  check(isRecord(value) && hasExactKeys(value, keys));
  return value;
}

function cells(value: unknown, length: number): string[] {
  check(Array.isArray(value) && value.length === length);
  return Array.from(value, (item) => {
    check(
      typeof item === "string" &&
        item.length <= 256 &&
        item === item.trim() &&
        !/[\x00-\x1f\x7f]/u.test(item),
    );
    return item;
  });
}

function labels(value: unknown, expected: string[]): void {
  check(cells(value, expected.length).every((item, i) => item === expected[i]));
}

function quantity(value: string, suffix: string) {
  check(value.endsWith(suffix));
  const digits = value.slice(0, value.length - suffix.length).trimEnd();
  check(/^(?:0|[1-9]\d*|[1-9]\d{0,2}(?:,\d{3})+)$/u.test(digits));
  const amount = digits.replaceAll(",", "");
  check(amount.length <= DECIMAL_DIGIT_LIMIT);
  return amount;
}

/** Yen with the provider's sign. Only the half-width `-` was seen. */
function yen(value: string, suffix: string) {
  if (!value.startsWith("-")) return quantity(value, suffix);
  const magnitude = quantity(value.slice(1), suffix);
  check(magnitude !== "0" && magnitude.length < DECIMAL_DIGIT_LIMIT);
  return "-" + magnitude;
}

function date(value: unknown) {
  check(typeof value === "string");
  const parts = /^(\d{4})年(\d{1,2})月(\d{1,2})日$/u.exec(value);
  check(parts);
  const day = [parts[1], parts[2]!.padStart(2, "0"), parts[3]!.padStart(2, "0")].join("-");
  check(parseLocalDate(day) !== null);
  return day;
}

function cardAlias(value: unknown) {
  check(typeof value === "string" && /^card-[a-z]{16}$/u.test(value));
  return value;
}

// A confirmed bill below zero was seen on its month page only. That the overview
// shows it in the same form is inferred. No other sign was seen, so the
// provisional amount takes none.
function bill(value: unknown, expected: "未確定分" | "確定分") {
  const [state, day, amount] = cells(value, 3);
  check(state === expected);
  const read = state === "確定分" ? yen : quantity;
  return { scheduledOn: date(day), amount: read(amount!, "円") };
}

function exchangeable(value: unknown) {
  const [name, points] = cells(value, 2);
  check(name === "交換可能ポイント");
  return quantity(points!, "ポイント");
}

// `points` is null for a card whose page names no point balance.
export function readMufgCardOverview(value: unknown) {
  const data = exact(value, ["card", "heading", "section", "headers", "bills", "points"]);
  check(data.heading === "請求額・利用明細照会" && data.section === "請求額一覧");
  labels(data.headers, ["", "お支払日", "お支払合計額", "ご利用明細", "お支払方法"]);
  check(Array.isArray(data.bills) && data.bills.length === 2);
  const provisional = bill(data.bills[0], "未確定分");
  const confirmed = bill(data.bills[1], "確定分");
  check(provisional.scheduledOn > confirmed.scheduledOn);
  return {
    card: cardAlias(data.card),
    confirmed,
    provisional,
    points: data.points === null ? null : exchangeable(data.points),
  };
}

const COUNTED = ["ご利用日", "ご利用店名", "支払回数", "何回目", "ご利用金額（円）", "摘要"];
const UNCOUNTED = ["ご利用日", "ご利用店名", "ご利用金額（円）", "摘要"];
const OVERSEAS = ["海外ご利用店名/海外都市名", "現地通貨額", "通貨名称", "換算レート"];

function usage(value: unknown, scheduledOn: string, counted: boolean) {
  // The cells follow the two header rows. A cell the row does not show is
  // projected as "". Every line read so far that has the two columns of the
  // payment count says "１"; one card's table lacks them. One card notes
  // a month on each line, another leaves the note blank. As far as the log of
  // their form tells, months were refused for a day like "2096/1/4" and a note
  // like "０１月分", so both are read with and without leading zeros. A line that
  // lowers the bill has a "-" and says no reason, so none is concluded from it.
  // Any other note, and any overseas cell, was never seen filled, so a foreign
  // purchase or a changed payment is refused, not misread.
  const [day, place, ...rest] = cells(value, (counted ? COUNTED : UNCOUNTED).length + 4);
  if (counted) {
    const [count, installment] = rest.splice(0, 2);
    check(count === "１" && installment === "");
  }
  const [amount, note, ...overseas] = rest;
  const parts = /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/u.exec(day!);
  check(parts);
  const usedOn = [parts[1], parts[2]!.padStart(2, "0"), parts[3]!.padStart(2, "0")].join("-");
  check(parseLocalDate(usedOn) !== null && usedOn <= scheduledOn);
  check(place);
  check(note === "" || /^(?:０?[１-９]|１[０-２])月分$/u.test(note!));
  check(overseas.every((cell) => cell === ""));
  return { usedOn, place, amount: yen(amount!, ""), note: note!.replace(/^０/u, "") || null };
}

/** Whether the provider can still change a month's lines. */
export type MufgCardMonthState = "confirmed" | "unconfirmed";
export const MUFG_CARD_MONTH_HEADINGS: Readonly<Record<MufgCardMonthState, string>> = {
  confirmed: "ご利用明細の照会(確定分)",
  unconfirmed: "ご利用明細の照会(未確定分)",
};

// Two domestic layouts are understood: with the payment count of each line, and
// without. The browser removes the structural cardholder separator, and from the
// second layout also the card of each line and the line that adds them up.
// A different heading or incomplete body cannot prove an empty month. The page
// of the unconfirmed month has the same tables under its own heading, so the
// caller says which of the two it expects.
export function readMufgCardDetail(value: unknown, state: MufgCardMonthState) {
  const data = exact(value, ["card", "heading", "payment", "section", "headers", "rows"]);
  check(data.heading === MUFG_CARD_MONTH_HEADINGS[state] && data.section === "ご利用明細");
  const [label, day] = cells(data.payment, 2);
  check(label === "お支払日");
  const scheduledOn = date(day);
  check(Array.isArray(data.headers) && data.headers.length === 2);
  const [first, second] = data.headers as unknown[];
  const counted = !Array.isArray(first) || first.length !== UNCOUNTED.length;
  labels(first, counted ? COUNTED : UNCOUNTED);
  labels(second, OVERSEAS);
  check(Array.isArray(data.rows) && data.rows.length > 0 && data.rows.length <= 1000);
  return {
    card: cardAlias(data.card),
    scheduledOn,
    /** What each line says, or null when the table has no such column. */
    paymentCount: counted ? 1 : null,
    rows: Array.from(data.rows, (row) => usage(row, scheduledOn, counted)),
  };
}
