// The synthetic store the asset value of a date is tested over
// (portfolio-value-query.test.ts, and the web page's tests): container
// captures, a Sony history and an exchange-rate board, and prices written as
// the promotion lane writes them. Every account, code, quantity, price, rate
// and time is invented.
import type { SQLQueryBindings } from "bun:sqlite";
import { FOREIGN_POSITION_SNAPSHOT_VERSION } from "../../parsers/src/snapshot-query.ts";
import type { SqlExecutor } from "../../read-model/src/reader.ts";
import {
  DatedStore,
  type BalanceSpec,
  type Capture,
} from "../../read-model/test/dated-state-fixture.ts";
import type { PortfolioValueRequest } from "../src/query/portfolio-value.ts";

export const executor = (store: DatedStore): SqlExecutor => ({
  all: async <T>(text: string, args: readonly unknown[]) =>
    store.db.query(text).all(...(args as SQLQueryBindings[])) as T[],
  first: async <T>(text: string, args: readonly unknown[]) =>
    (store.db.query(text).get(...(args as SQLQueryBindings[])) as T | null) ?? null,
});

// 2026-09-10 is a Thursday; 21:00Z the day before is 06:00 in Tokyo.
export const DATE = "2026-09-10";
export const MORNING = "2026-09-09T21:00:00Z";
export const EVENING = "2026-09-10T09:00:00Z";
export const REQUEST: PortfolioValueRequest = { date: DATE, today: "2026-09-12" };

/** A complete capture, at the parser version the container's snapshot policy asks for. */
export function container(
  store: DatedStore,
  source: string,
  dataset: string,
  parser: string,
  balances: readonly BalanceSpec[],
  fetchedAt = MORNING,
): Capture {
  const policy = store.db
    .query<{ version: string | null }, [string, string]>(
      "SELECT required_parser_version AS version FROM dataset_snapshot_policies WHERE parser_name=? AND dataset=?",
    )
    .get(parser, dataset);
  return store.capture({
    source,
    dataset,
    parser,
    fetchedAt,
    balances,
    claim: "complete",
    version: policy?.version ?? "1.0.0",
  });
}

let sequence = 70_000;
export function price(
  store: DatedStore,
  options: {
    rule: string;
    base: string;
    quote: string;
    amount: string;
    at: string;
    /** The capture whose position at `index` (the first by default) the price is claimed from. */
    from: Capture;
    index?: number;
  },
): void {
  sequence += 1;
  const id = `price-${sequence}`;
  const observation = options.from.positions[options.index ?? 0]!;
  const [whole, fraction = ""] = options.amount.split(".");
  store.db.run(
    `INSERT INTO price_observations(id,base_instrument_ref,base_quantity_coefficient,base_quantity_scale,
       quote_unit_ref,quote_amount_coefficient,quote_amount_scale,price_kind,effective_time,source_claim_ref,recorded_at)
     VALUES(?,?,'1',0,?,?,?,'reference',?,?,?)`,
    [
      id,
      options.base,
      options.quote,
      String(BigInt(`${whole}${fraction}`)),
      fraction.length,
      JSON.stringify({ kind: "instant", value: options.at, zone: "UTC", basis: "collector" }),
      `position_observations/${observation}#$.price`,
      "2026-09-10T12:00:00.000Z",
    ],
  );
  store.db.run(
    `INSERT INTO price_observation_claims(price_id,rule_id,claim_kind,observation_id,parse_run_id,json_path,created_at)
     VALUES(?,?,'position',?,?,'$.price','2026-09-10T12:00:00.000Z')`,
    [id, options.rule, observation, options.from.parse],
  );
}

/** Rates captured at `at`, each claimed from a row of a published synthetic board. */
export function rates(store: DatedStore, at: string, quotes: Record<string, string>): void {
  const entries = Object.entries(quotes);
  const board = store.capture({
    source: "sbi-shinsei-bank",
    dataset: "synthetic-board",
    parser: "synthetic-board",
    fetchedAt: at,
    positions: entries.map(([code]) => ({ account: "synthetic-board", code, quantity: "1" })),
  });
  entries.forEach(([currency, amount], index) =>
    price(store, {
      rule: "fx-sbi-shinsei-board-v1",
      base: currency,
      quote: "JPY",
      amount,
      at,
      from: board,
      index,
    }),
  );
}

export function sony(
  store: DatedStore,
  dataset: string,
  currency: string,
  rows: readonly (readonly [string, number])[],
  fetchedAt = MORNING,
): void {
  container(
    store,
    "sony-bank",
    dataset,
    "sony-bank-history-csv",
    rows.map(([asOf, minor]) => ({
      account: `sony-bank:deposit:${currency}`,
      metric: "available_after_transaction",
      instrument: currency,
      minor,
      asOf,
    })),
    fetchedAt,
  );
}

export const CASH = (minor: number) => ({ "summaryDetails:DOMESTIC_DEPOSIT": minor });
export const HYPER = { "summaryDetails:SBI_HYBRID_DEPOSIT": 200_000 };

/** SBI Securities' asset summary with these valuation lines, each in yen. */
export function assets(
  store: DatedStore,
  fetchedAt: string,
  lines: Record<string, number>,
): Capture {
  const capture = container(
    store,
    "sbi-securities",
    "account-assets-current",
    "sbi-account-assets-current",
    [],
    fetchedAt,
  );
  for (const [subject, minor] of Object.entries(lines))
    store.db.run(
      `INSERT INTO valuation_observations(parse_run_id,source_account,subject,metric,amount_minor,amount_text,amount_scale,currency,raw_locator,extra_json)
       VALUES(?,'sbi-securities:account-assets',?,'valuation',?,?,0,'JPY',?,'{}')`,
      [capture.parse, `portfolio:${subject}`, minor, String(minor), `$.${subject}`],
    );
  return capture;
}

/** One holding or balance of every supported kind, all captured for the date. */
export function world(): DatedStore {
  const store = new DatedStore();
  const domestic = store.capture({
    source: "sbi-securities",
    dataset: "domestic-cash-positions",
    parser: "sbi-domestic-cash-positions",
    fetchedAt: EVENING,
    positions: [{ account: "sbi-a", code: "1001", quantity: "100" }],
  });
  store.identify(domestic, "sbi-securities", "acct-sbi", "identified", ["inst-1001"]);
  price(store, {
    rule: "sbi-domestic-current-price-v1",
    base: "instrument:sbi-securities:-:1001",
    quote: "JPY",
    amount: "1500",
    at: EVENING,
    from: domestic,
  });
  const foreign = store.capture({
    source: "sbi-securities",
    dataset: "foreign-cash-positions",
    parser: "sbi-foreign-cash-positions",
    version: FOREIGN_POSITION_SNAPSHOT_VERSION,
    fetchedAt: MORNING,
    positions: [{ account: "sbi-a", code: "ALPHA", quantity: "12", currency: "USD" }],
  });
  store.identify(foreign, "sbi-securities", "acct-sbi", "identified", ["inst-alpha"]);
  price(store, {
    rule: "sbi-foreign-stock-price-last-v1",
    base: "instrument:sbi-securities:-:ALPHA",
    quote: "USD",
    amount: "130.70",
    at: MORNING,
    from: foreign,
  });
  rates(store, MORNING, { USD: "146.25", AUD: "97.1" });
  container(
    store,
    "sbi-shinsei-bank",
    "top-accounts-balance-and-activity",
    "sbi-shinsei-top-balances-and-activity",
    [
      { account: "shinsei-1", metric: "account_balance", instrument: "JPY", minor: 200_000 },
      { account: "shinsei-2", metric: "account_balance", instrument: "TRY", minor: 0 },
    ],
  );
  // The second view of the same yen account: never added again.
  container(store, "sbi-shinsei-bank", "yen-deposit-account", "sbi-shinsei-yen-deposit-account", [
    {
      account: "shinsei-1",
      metric: "yen_deposit_savings_balance",
      instrument: "JPY",
      minor: 200_000,
    },
  ]);
  container(store, "st-george", "account-snapshot", "st-george-balances", [
    { account: "st-george-1", metric: "account_balance", instrument: "AUD", minor: 100_050 },
    { account: "st-george-1", metric: "available_balance", instrument: "AUD", minor: 100_050 },
  ]);
  container(store, "sbi-vc-trade", "cash-balances", "sbi-vc-cash-balances", [
    {
      account: "sbi-vc-trade:main",
      metric: "cash_balance",
      instrument: "BTC",
      minor: null,
      text: "0.0125",
      extra: { baseCurrencyAmount: "123,456.7" },
    },
  ]);
  sony(store, "yen-history-csv", "JPY", [
    ["2026-09-01", 900],
    ["2026-09-08", 5_000],
    ["2026-09-08", 3_000],
  ]);
  sony(store, "foreign-history-usd-csv", "USD", [["2026-08-01", 10_010]]);
  return store;
}
