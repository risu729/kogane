// `queryPortfolioValue` (src/query/portfolio-value.ts) end to end over the
// migrated CORE schema: synthetic container captures, a synthetic Sony history
// and exchange-rate board, and prices written as the promotion lane writes
// them. Every account, code, quantity, price, rate and time is invented.
import type { SQLQueryBindings } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { FOREIGN_POSITION_SNAPSHOT_VERSION } from "../../parsers/src/snapshot-query.ts";
import {
  ASSET_FX_POLICY,
  ASSET_PRICE_POLICY,
  BALANCE_VALUE_RULES,
  type PortfolioItem,
  type PortfolioValue,
} from "../../domain/src/portfolio-value.ts";
import {
  PROPOSAL_POLICY_PREFIX,
  validFxConversionPolicy,
  validPriceSelectionPolicy,
} from "../../domain/src/market-data.ts";
import { decimalToString, type Quantity } from "../../domain/src/values.ts";
import type { SqlExecutor } from "../../read-model/src/reader.ts";
import { migrated } from "../../read-model/test/card-usage-fixture.ts";
import {
  DatedStore,
  type BalanceSpec,
  type Capture,
} from "../../read-model/test/dated-state-fixture.ts";
import {
  PortfolioValueError,
  queryPortfolioValue,
  type PortfolioValueRequest,
} from "../src/query/portfolio-value.ts";

beforeAll(() => {
  migrated().close();
}, 60_000);

const executor = (store: DatedStore): SqlExecutor => ({
  all: async <T>(text: string, args: readonly unknown[]) =>
    store.db.query(text).all(...(args as SQLQueryBindings[])) as T[],
  first: async <T>(text: string, args: readonly unknown[]) =>
    (store.db.query(text).get(...(args as SQLQueryBindings[])) as T | null) ?? null,
});

// 2026-09-10 is a Thursday; 21:00Z the day before is 06:00 in Tokyo.
const DATE = "2026-09-10";
const MORNING = "2026-09-09T21:00:00Z";
const EVENING = "2026-09-10T09:00:00Z";
const REQUEST: PortfolioValueRequest = { date: DATE, today: "2026-09-12" };

/** A complete capture, at the parser version the container's snapshot policy asks for. */
function container(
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
function price(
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
function rates(store: DatedStore, at: string, quotes: Record<string, string>): void {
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

function sony(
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

const CASH = (minor: number) => ({ "summaryDetails:DOMESTIC_DEPOSIT": minor });
const HYPER = { "summaryDetails:SBI_HYBRID_DEPOSIT": 200_000 };

/** SBI Securities' asset summary with these valuation lines, each in yen. */
function assets(store: DatedStore, fetchedAt: string, lines: Record<string, number>): Capture {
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
function world(): DatedStore {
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

const text = (quantity: Quantity | null): string | null =>
  quantity !== null && quantity.value.status === "exact"
    ? decimalToString(quantity.value.value)
    : null;
const line = (item: PortfolioItem): (string | null)[] => [
  item.sourceId,
  item.kind,
  item.code,
  item.quantity.unitRef,
  item.outcome === "valued" ? text(item.value) : `${item.reason}:${item.detail}`,
];
const find = (answer: PortfolioValue, code: string, sourceId?: string): PortfolioItem => {
  const item = answer.items.find(
    (entry) => entry.code === code && (sourceId === undefined || entry.sourceId === sourceId),
  );
  if (item === undefined) throw new Error(`no item ${code}`);
  return item;
};

async function refusal(store: DatedStore, request: PortfolioValueRequest): Promise<string> {
  try {
    await queryPortfolioValue(executor(store), request);
  } catch (error) {
    return error instanceof PortfolioValueError ? error.code : String(error);
  }
  return "answered";
}

describe("queryPortfolioValue", () => {
  test("the approved policies are valid and are not proposals", () => {
    expect(validPriceSelectionPolicy(ASSET_PRICE_POLICY)).toBe(true);
    expect(validFxConversionPolicy(ASSET_FX_POLICY)).toBe(true);
    for (const policy of [ASSET_PRICE_POLICY, ASSET_FX_POLICY, ASSET_FX_POLICY.selection])
      expect(policy.policyId.startsWith(PROPOSAL_POLICY_PREFIX)).toBe(false);
  });

  test("values securities, deposits, foreign currency and BTC, and adds each account once", async () => {
    const answer = await queryPortfolioValue(executor(world()), REQUEST);
    expect(answer.items.map(line)).toEqual([
      ["sbi-securities", "security", "1001", "instrument:sbi-securities:-:1001", "150000"],
      ["sbi-securities", "security", "ALPHA", "instrument:sbi-securities:-:ALPHA", "229378.5"],
      ["sbi-shinsei-bank", "deposit", "account_balance", "JPY", "200000"],
      ["sbi-vc-trade", "crypto", "cash_balance", "BTC", "123456.7"],
      // The last row of the day, not the highest balance or the first row.
      ["sony-bank", "deposit", "available_after_transaction", "JPY", "3000"],
      ["sony-bank", "deposit", "available_after_transaction", "USD", "14639.625"],
      ["st-george", "deposit", "account_balance", "AUD", "97148.55"],
    ]);
    expect(answer.counts).toEqual({ valued: 7, notValued: 0, zeroBalances: 1 });
    expect(answer.total.status).toBe("partial");
    expect(text(answer.total.value)).toBe("817623.375");
    expect(answer.bySource.map((entry) => [entry.sourceId, text(entry.value)])).toEqual([
      ["sbi-securities", "379378.5"],
      ["sbi-shinsei-bank", "200000"],
      ["sbi-vc-trade", "123456.7"],
      ["sony-bank", "17639.625"],
      ["st-george", "97148.55"],
    ]);
    expect(answer.coverage.balancesNotUsed).toEqual([
      { sourceId: "sbi-shinsei-bank", metric: "yen_deposit_savings_balance", count: 1 },
      { sourceId: "st-george", metric: "available_balance", count: 1 },
    ]);
  });

  test("each valued item names the prices and rates it used and when they were captured", async () => {
    const answer = await queryPortfolioValue(executor(world()), REQUEST);
    const alpha = find(answer, "ALPHA");
    if (alpha.outcome !== "valued") throw new Error(alpha.reason);
    expect(
      alpha.legs.map((leg) => [
        leg.leg,
        leg.base,
        leg.quote,
        decimalToString(leg.amount),
        leg.ageDays,
        leg.effectiveTime.kind === "instant" && leg.effectiveTime.value,
      ]),
    ).toEqual([
      ["price", "instrument:sbi-securities:-:ALPHA", "USD", "130.70", 0, MORNING],
      ["fx", "USD", "JPY", "146.25", 0, MORNING],
    ]);
    const btc = find(answer, "cash_balance", "sbi-vc-trade");
    expect(btc.outcome === "valued" && [btc.basis, btc.legs]).toEqual(["provider-yen", []]);
  });

  test("a domestic price captured during the session is not used", async () => {
    const store = world();
    const session = store.capture({
      source: "sbi-securities",
      dataset: "domestic-cash-positions",
      parser: "sbi-domestic-cash-positions",
      fetchedAt: "2026-09-11T02:00:00Z",
      positions: [{ account: "sbi-a", code: "1001", quantity: "100" }],
    });
    store.identify(session, "sbi-securities", "acct-sbi", "identified", ["inst-1001"]);
    price(store, {
      rule: "sbi-domestic-current-price-v1",
      base: "instrument:sbi-securities:-:1001",
      quote: "JPY",
      amount: "9999",
      at: "2026-09-11T02:00:00Z",
      from: session,
    });
    const answer = await queryPortfolioValue(executor(store), { ...REQUEST, date: "2026-09-11" });
    expect(line(find(answer, "1001"))[4]).toBe("150000");
  });

  test("what cannot be valued says why, is never zero, and leaves the rest in the total", async () => {
    const store = world();
    container(store, "smbc-bank", "balance-normalized", "smbc-direct-balance", [
      { account: "smbc-1", metric: "account_balance", instrument: "JPY", minor: null },
      { account: "smbc-2", metric: "account_balance", instrument: "JPY", minor: -500 },
    ]);
    container(
      store,
      "smbc-bank",
      "foreign-ordinary-aud-balance",
      "smbc-foreign-ordinary-balance",
      [{ account: "smbc-3", metric: "account_balance", instrument: "AUD", minor: 5_000 }],
      "2026-09-05T21:00:00Z",
    );
    container(store, "prestia", "prestia-bank-balance-html", "prestia-bank-balances", [
      { account: "prestia-1", metric: "available_balance", instrument: "EUR", minor: 100 },
      { account: "prestia-2", metric: "available_balance", instrument: "SEK", minor: 100 },
      { account: "prestia-3", metric: "available_balance", instrument: "JPY", minor: 7 },
      { account: "prestia-3", metric: "available_balance", instrument: "JPY", minor: 7 },
    ]);
    const answer = await queryPortfolioValue(executor(store), REQUEST);
    expect(
      answer.items.filter((item) => ["prestia", "smbc-bank"].includes(item.sourceId)).map(line),
    ).toEqual([
      ["prestia", "deposit", "available_balance", "EUR", "rate_unavailable:missing"],
      ["prestia", "deposit", "available_balance", "SEK", "rate_unavailable:unsupported_pair"],
      ["prestia", "deposit", "available_balance", "JPY", "balance_repeated:null"],
      ["prestia", "deposit", "available_balance", "JPY", "balance_repeated:null"],
      [
        "smbc-bank",
        "deposit",
        "account_balance",
        "JPY",
        expect.stringMatching(/^quantity_unknown/u),
      ],
      ["smbc-bank", "deposit", "account_balance", "JPY", "balance_negative:null"],
      ["smbc-bank", "deposit", "account_balance", "AUD", "snapshot_stale:null"],
    ]);
    expect(answer.counts).toEqual({ valued: 7, notValued: 7, zeroBalances: 1 });
    expect(text(answer.total.value)).toBe("817623.375");
    expect(answer.bySource.find((entry) => entry.sourceId === "smbc-bank")).toEqual({
      sourceId: "smbc-bank",
      value: null,
      valued: 0,
      notValued: 3,
    });
  });

  test("only BTC is worth the exchange's yen amount, and only when it states one", async () => {
    const store = world();
    container(
      store,
      "sbi-vc-trade",
      "cash-balances",
      "sbi-vc-cash-balances",
      [
        {
          account: "sbi-vc-trade:main",
          metric: "cash_balance",
          instrument: "BTC",
          minor: null,
          text: "0.0125",
          extra: { baseCurrencyAmount: "0" },
        },
        {
          account: "sbi-vc-trade:main",
          metric: "cash_balance",
          instrument: "ETH",
          minor: null,
          text: "2",
          extra: { baseCurrencyAmount: "600,000" },
        },
        { account: "sbi-vc-trade:main", metric: "cash_balance", instrument: "JPY", minor: 40 },
      ],
      EVENING,
    );
    const answer = await queryPortfolioValue(executor(store), REQUEST);
    expect(answer.items.filter((item) => item.sourceId === "sbi-vc-trade").map(line)).toEqual([
      ["sbi-vc-trade", "crypto", "cash_balance", "BTC", "provider_value_missing:null"],
      ["sbi-vc-trade", "crypto", "cash_balance", "ETH", "unit_not_supported:ETH"],
      ["sbi-vc-trade", "cash", "cash_balance", "JPY", "40"],
    ]);
  });

  test("SBI Securities' own yen cash is added; its line for the SBI Shinsei deposit is not", async () => {
    const store = world();
    assets(store, MORNING, {
      summary: 999_999,
      ...CASH(1_000),
      ...HYPER,
      "summaryDetails:FOREIGN_DEPOSIT": 30_000,
    });
    const answer = await queryPortfolioValue(executor(store), REQUEST);
    expect(
      answer.items
        .filter((item) => item.sourceId === "sbi-securities" && item.kind !== "security")
        .map(line),
    ).toEqual([
      ["sbi-securities", "cash", "portfolio:summaryDetails:DOMESTIC_DEPOSIT", "JPY", "1000"],
    ]);
    expect(text(answer.total.value)).toBe("818623.375");
    expect(answer.coverage.balancesNotUsed).toContainEqual({
      sourceId: "sbi-securities",
      metric: "portfolio:summaryDetails:SBI_HYBRID_DEPOSIT",
      count: 1,
    });
    expect(answer.coverage.balancesNotStated).toEqual([]);
    expect(answer.coverage.containersWithoutSnapshot.map((entry) => entry.dataset)).not.toContain(
      "account-assets-current",
    );
  });

  test("a balance the newest capture does not state is named, not carried over or dropped", async () => {
    const store = world();
    assets(store, "2026-09-08T21:00:00Z", CASH(1_000));
    const capture = assets(store, MORNING, HYPER);
    // The history without a transaction.
    sony(store, "foreign-history-aud-csv", "AUD", []);
    const answer = await queryPortfolioValue(executor(store), REQUEST);
    expect(answer.items.map((item) => item.code)).not.toContain(
      "portfolio:summaryDetails:DOMESTIC_DEPOSIT",
    );
    expect(answer.coverage.balancesNotStated.map((entry) => [entry.dataset, entry.metric])).toEqual(
      [
        ["account-assets-current", "portfolio:summaryDetails:DOMESTIC_DEPOSIT"],
        ["foreign-history-aud-csv", "available_after_transaction"],
      ],
    );
    expect(answer.coverage.balancesNotStated[0]!.ref).toBe(`artifact:${capture.artifact}`);
    // Four days on, the same capture says nothing about the date.
    const later = await queryPortfolioValue(executor(store), {
      date: "2026-09-14",
      today: "2026-09-14",
    });
    expect(later.coverage.balancesNotStated).toEqual([]);
    expect(later.coverage.staleWithoutItems.map((entry) => entry.dataset)).toEqual([
      "account-assets-current",
      "foreign-history-aud-csv",
    ]);
  });

  test("a security without a usable price or a known instrument says which", async () => {
    const store = world();
    const holdings = store.capture({
      source: "sbi-securities",
      dataset: "domestic-cash-positions",
      parser: "sbi-domestic-cash-positions",
      fetchedAt: "2026-09-10T10:00:00Z",
      positions: [
        { account: "sbi-a", code: "1001", quantity: "10" },
        { account: "sbi-a", code: "1002", quantity: "10" },
        { account: "sbi-b", code: "1002", quantity: "10" },
        { account: "sbi-a", code: "1003", quantity: "10" },
        { account: "sbi-a", code: "1004", quantity: "10" },
      ],
    });
    store.identify(holdings, "sbi-securities", "acct-sbi", "identified", [
      "inst-1001",
      "inst-1002",
      "inst-1002",
      "inst-1003",
    ]);
    // 1001 keeps its evening price; the two rows of 1002 state two; 1003 has none.
    for (const [index, amount] of [
      [1, "10"],
      [2, "11"],
    ] as const)
      price(store, {
        rule: "sbi-domestic-current-price-v1",
        base: "instrument:sbi-securities:-:1002",
        quote: "JPY",
        amount,
        at: "2026-09-10T10:00:00Z",
        from: holdings,
        index,
      });
    const answer = await queryPortfolioValue(executor(store), REQUEST);
    expect(
      answer.items
        .filter((item) => item.code.startsWith("100"))
        .map((item) => [item.sourceAccount, item.code, line(item)[4]]),
    ).toEqual([
      ["sbi-a", "1001", "15000"],
      ["sbi-a", "1002", "price_unavailable:disagree"],
      ["sbi-a", "1003", "price_unavailable:missing"],
      ["sbi-a", "1004", expect.stringMatching(/^instrument_unresolved:/u)],
      ["sbi-b", "1002", "price_unavailable:disagree"],
    ]);
  });

  test("the captures of the date decide: later ones are not read, missing ones are named", async () => {
    const store = world();
    sony(store, "yen-history-csv", "JPY", [["2026-09-11", 77]], "2026-09-10T21:00:00Z");
    const answer = await queryPortfolioValue(executor(store), REQUEST);
    expect(
      answer.items.filter((item) => item.sourceId === "sony-bank").map((item) => line(item)[4]),
    ).toEqual(["3000", "14639.625"]);
    const missing = answer.coverage.containersWithoutSnapshot.map((entry) => entry.dataset);
    expect(missing).toContain("foreign-history-aud-csv");
    expect(missing).toContain("account-assets-current");
    expect(missing).toContain("balance-normalized");
    expect(missing).not.toContain("yen-history-csv");
    // A card's snapshot is not a gap in the value of assets.
    expect(answer.coverage.containersWithoutSnapshot.map((entry) => entry.sourceId)).not.toContain(
      "vpass",
    );
    const next = await queryPortfolioValue(executor(store), { ...REQUEST, date: "2026-09-11" });
    expect(
      next.items.filter((item) => item.sourceId === "sony-bank").map((i) => line(i)[4]),
    ).toEqual(["77", "14639.625"]);
  });

  test("an empty store has no total rather than a zero", async () => {
    const answer = await queryPortfolioValue(executor(new DatedStore()), REQUEST);
    expect(answer.items).toEqual([]);
    expect(answer.total).toEqual({ status: "partial", value: null });
  });

  test("the same store gives the same context; a new rate gives a new one", async () => {
    const store = world();
    const first = await queryPortfolioValue(executor(store), REQUEST);
    expect((await queryPortfolioValue(executor(store), REQUEST)).contextId).toBe(first.contextId);
    rates(store, EVENING, { AUD: "97.2" });
    const second = await queryPortfolioValue(executor(store), REQUEST);
    expect(second.contextId).not.toBe(first.contextId);
  });

  test("a malformed or future date is refused before anything is read", async () => {
    const store = new DatedStore();
    expect(await refusal(store, { ...REQUEST, date: "2026-02-30" })).toBe("invalid_request");
    expect(await refusal(store, { ...REQUEST, date: "2026-09-13" })).toBe("date_in_future");
  });

  test("no source's metric is valued under two rules in one unit", () => {
    const keys = BALANCE_VALUE_RULES.flatMap((rule) =>
      (rule.units ?? ["*"]).map((unit) => `${rule.sourceId}/${rule.metric}/${unit}`),
    );
    expect(new Set(keys).size).toBe(keys.length);
  });
});
