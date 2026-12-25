// Rule `securities-trade-auto-v1` (ADR 0157): which SBI Securities execution
// rows are events, read from what the provider lists. Pure: no storage, no
// clock. The lane is services/processor/src/securities-trade-auto.ts.
//
// SBI gives an execution no number. A row's id is a fingerprint of its content,
// so the same execution gets another id when the provider changes the content
// (seen once: a foreign row changed the day after). Two ids may therefore be one
// execution, and only one listing at a time says what was executed: the newest
// run whose requested period covers the trade date with a day on either side
// (`judgedDates`). A row of that run is an execution. A date no run covers that
// way, or whose newest run has a listing that cannot be read, is not judged:
// its events stay and none is added. So an execution that only left the
// collected period keeps its event, and one of today waits until a run covers
// tomorrow.
//
// An event whose row that run does not list is not taken back for that alone: a
// listing can be short for other reasons (a changed page, a provider that keeps
// less than was asked for). It is withdrawn only when the same date lists at
// least as many new rows as it misses (`replacedDates`); otherwise the date
// keeps its events and takes no new one, so nothing is counted twice.
//
// The margin of a day is for the foreign rows: whether their period selects by
// the listed trade date is not stated, so an execution at the edge of a period
// may be listed on neither side of it.
import { canonicalDigest } from "./context.ts";
import { isRecord } from "./guards.ts";
import { consumptionKeyText, type ConsumptionKey, type IdentityPins } from "./economic-contract.ts";
import { daysFromCivil, parseLocalDate, validLocalDateText, type LocalDateValue } from "./time.ts";
import { decimalFromString, type ExactDecimal } from "./values.ts";

export const SECURITIES_TRADE_RULE = "securities-trade-auto-v1";
/** The actor every decision of the rule is recorded under. */
export const SECURITIES_TRADE_ACTOR = `rule:${SECURITIES_TRADE_RULE}`;
/** The writer release its revisions are sealed under. */
export const SECURITIES_TRADE_WRITER_RELEASE = "securities-trade-v1:economic-guard-v1";

export const SECURITIES_TRADE_SOURCE = "sbi-securities";
/**
 * The two listings, by the dataset that holds them. Another parser or producer
 * is not read: the same execution has another id there.
 */
export const SECURITIES_TRADE_LISTINGS = {
  domestic: { dataset: "domestic-trade-records", parser: "sbi-domestic-trade-records" },
  foreign: { dataset: "foreign-trade-records", parser: "sbi-foreign-trade-records" },
} as const;
export type SecuritiesTradeMarket = keyof typeof SECURITIES_TRADE_LISTINGS;
export const SECURITIES_TRADE_MARKETS = [
  "domestic",
  "foreign",
] as const satisfies readonly SecuritiesTradeMarket[];

// ---------------------------------------------------------------------------
// One row
// ---------------------------------------------------------------------------

type TradeSide = "increase" | "decrease";
/** 取引 of the domestic table: the cash trades collected so far. */
const DOMESTIC_SIDES: ReadonlyMap<string, TradeSide> = new Map([
  ["株式現物買", "increase"],
  ["株式現物売", "decrease"],
]);
/** `tradeRecordTypeCode`. No foreign sale has been collected, so its code is not known. */
const FOREIGN_SIDES: ReadonlyMap<string, TradeSide> = new Map([["TRADE_BUY", "increase"]]);
/**
 * 預り of the domestic trade table to the deposit type the holdings are listed
 * under. The trade table prints a label and the holdings page a code; adding
 * the trades of each label to the holdings of its code gives the later
 * holdings (ADR 0157).
 */
const DOMESTIC_CUSTODY: ReadonlyMap<string, string> = new Map([
  ["特定", "0"],
  ["NISA(成)", "H"],
]);

/** Why a listed row is no event. Closed. */
export const SECURITIES_TRADE_SKIPS = [
  "trade_type_unmapped",
  "custody_unmapped",
  "quantity_unreadable",
  "settlement_date_unreadable",
  /** The row's security has no resolved identifier. */
  "instrument_unresolved",
  /** The account the holdings are listed under is not recorded, or not resolved. */
  "account_unresolved",
] as const;
export type SecuritiesTradeSkip = (typeof SECURITIES_TRADE_SKIPS)[number];

export interface SecuritiesTrade {
  side: TradeSide;
  quantity: ExactDecimal;
  /** The trade's day as the provider prints it. */
  tradeDate: string;
  settlementDate: string;
  /** The source account reference the holdings of this custody are identified by. */
  custody: readonly string[];
}

const DOMESTIC_QUANTITY = /^(?:[0-9]+|[0-9]{1,3}(?:,[0-9]{3})+)$/u;

function positive(text: unknown): ExactDecimal | null {
  if (typeof text !== "string") return null;
  const parsed = decimalFromString(text);
  return parsed.ok && BigInt(parsed.value.coefficient) > 0n ? parsed.value : null;
}

/** What one listed row states, or why it is no event. `tradeDate` is the row's `as_of`. */
export function readSecuritiesTrade(
  market: SecuritiesTradeMarket,
  tradeDate: string,
  extra: unknown,
): { ok: true; trade: SecuritiesTrade } | { ok: false; skip: SecuritiesTradeSkip } {
  const row = isRecord(extra) ? extra : {};
  const kogane = isRecord(row["_kogane"]) ? row["_kogane"] : {};
  const domestic = market === "domestic";
  const side = domestic
    ? DOMESTIC_SIDES.get(String(row["tradeType"]))
    : FOREIGN_SIDES.get(String(row["tradeRecordTypeCode"]));
  if (side === undefined) return { ok: false, skip: "trade_type_unmapped" };
  let custody: string[];
  if (domestic) {
    const deposit = DOMESTIC_CUSTODY.get(String(row["accountLabel"]));
    if (deposit === undefined) return { ok: false, skip: "custody_unmapped" };
    custody = [`${SECURITIES_TRADE_SOURCE}:domestic:deposit-type=${deposit}`];
  } else {
    const code = row["specificAccountCode"];
    if (typeof code !== "string" || code === "") return { ok: false, skip: "custody_unmapped" };
    custody = [`${SECURITIES_TRADE_SOURCE}:foreign`, "specificAccountCode", code];
  }
  const stated = domestic ? row["quantity"] : kogane["quantityText"];
  const quantity =
    domestic && !(typeof stated === "string" && DOMESTIC_QUANTITY.test(stated))
      ? null
      : positive(domestic ? String(stated).replaceAll(",", "") : stated);
  if (quantity === null) return { ok: false, skip: "quantity_unreadable" };
  const settlementDate = domestic ? row["valueDate"] : kogane["valueDate"];
  if (
    typeof settlementDate !== "string" ||
    !validLocalDateText(settlementDate) ||
    settlementDate < tradeDate
  )
    return { ok: false, skip: "settlement_date_unreadable" };
  return { ok: true, trade: { side, quantity, tradeDate, settlementDate, custody } };
}

/**
 * A day as either listing prints it. Both are Japan's: in production every
 * foreign settlement day was the second Japanese business day after its trade
 * day (ADR 0157), so an execution in New York is listed under a later day here.
 */
export function securitiesTradeDay(value: string): LocalDateValue {
  return { kind: "local-date", value, zone: "Asia/Tokyo", basis: "provider" };
}

// ---------------------------------------------------------------------------
// Which run says what was executed on a date
// ---------------------------------------------------------------------------

/** One listing of a run: the period it asked for. */
export interface TradeListingWindow {
  fetchRunId: number;
  capturedAtMs: number;
  from: string;
  to: string;
  /** Published, parsed without a warning and identified: what it lists can be read. */
  usable: boolean;
}

const dayNumber = (date: string): number => {
  const parsed = parseLocalDate(date);
  if (parsed === null) throw new RangeError("trade listing window is not a date range");
  return daysFromCivil(parsed);
};

/**
 * The run that decides each date (a civil day number): the newest one whose
 * windows together cover the date, the day before and the day after. Null when
 * one of those windows is not usable: an older run may list a row the newest
 * one replaced, so it does not decide in its place.
 */
export function judgedDates(windows: readonly TradeListingWindow[]): Map<number, number | null> {
  const runs = new Map<number, { at: number; days: Map<number, boolean> }>();
  for (const window of windows) {
    const run = runs.get(window.fetchRunId) ?? { at: 0, days: new Map<number, boolean>() };
    run.at = Math.max(run.at, window.capturedAtMs);
    for (let day = dayNumber(window.from); day <= dayNumber(window.to); day += 1)
      run.days.set(day, window.usable && run.days.get(day) !== false);
    runs.set(window.fetchRunId, run);
  }
  const judged = new Map<number, number | null>();
  for (const [runId, run] of [...runs].sort(([a, x], [b, y]) => y.at - x.at || b - a))
    for (const [day, usable] of run.days) {
      const before = run.days.get(day - 1);
      const after = run.days.get(day + 1);
      if (!judged.has(day) && before !== undefined && after !== undefined)
        judged.set(day, usable && before && after ? runId : null);
    }
  return judged;
}

/** The run that decides a date, or null when none does. */
export const judgingRun = (
  judged: ReadonlyMap<number, number | null>,
  date: string,
): number | null => (validLocalDateText(date) ? (judged.get(dayNumber(date)) ?? null) : null);

/**
 * Of the dates of one market's events whose row is no longer listed, those whose
 * missing rows count as replaced: the date lists at least as many new rows.
 */
export function replacedDates(missing: readonly string[], fresh: readonly string[]): Set<string> {
  const count = (dates: readonly string[], date: string) =>
    dates.filter((each) => each === date).length;
  return new Set(missing.filter((date) => count(fresh, date) >= count(missing, date)));
}

// ---------------------------------------------------------------------------
// The event
// ---------------------------------------------------------------------------

/** One event per listed row: its id is the row's own key. */
export async function securitiesTradeEventId(key: ConsumptionKey): Promise<string> {
  return `trade:${await canonicalDigest(["securities-trade-event", consumptionKeyText(key)])}`;
}

/** What a revision says, without the captures it was read from. */
export interface SecuritiesTradeContent {
  eventId: string;
  revision: number;
  identityEpoch: string;
  /** Null for a withdrawal: no leg, no claim, no time. */
  executed: {
    subjectRef: string;
    /** The security's instrument identifier id. */
    unitRef: string;
    quantity: ExactDecimal;
    side: TradeSide;
    tradeDate: LocalDateValue;
    settlementDate: LocalDateValue;
    key: ConsumptionKey;
    pins: IdentityPins;
  } | null;
}

/**
 * The digest a seal states. The captures cited are left out on purpose: every
 * new capture of an unchanged row has other ids, and the event says the same.
 * So a live revision whose digest equals the wanted one needs no write.
 */
export function securitiesTradeDigest(content: SecuritiesTradeContent): Promise<string> {
  return canonicalDigest({ kind: "trade", release: SECURITIES_TRADE_WRITER_RELEASE, ...content });
}
