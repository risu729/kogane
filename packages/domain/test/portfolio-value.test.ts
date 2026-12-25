// `valuePortfolioOnDate` (src/portfolio-value.ts) at its edges; the whole answer
// over a store is packages/application/test/portfolio-value-query.test.ts.
// Every amount, account and rate is invented.
import { describe, expect, test } from "bun:test";
import {
  ASSET_FX_POLICY,
  ASSET_PRICE_POLICY,
  BALANCE_VALUE_RULES,
  balanceCurrencies,
  balanceValueRule,
  providerYen,
  valuePortfolioOnDate,
  type BalanceOnDate,
} from "../src/portfolio-value.ts";
import { resolveMetric } from "../src/metrics.ts";
import { valueHoldingsOnDate } from "../src/valuation-on-date.ts";
import { q, quantityText } from "./helpers.ts";

const DATE = "2026-09-10";

/** A computed valuation of no security. */
async function noSecurities() {
  const valuation = await valueHoldingsOnDate({
    policy: { price: ASSET_PRICE_POLICY, fx: ASSET_FX_POLICY, calendars: [] },
    baseUnit: "JPY",
    bound: {
      effectiveBefore: "2026-09-10T15:00:00.000Z",
      asOfDate: DATE,
      knowledge: { mode: "current" },
    },
    reportedState: {
      date: DATE,
      cutoff: "2026-09-10T15:00:00.000Z",
      filters: { source: null, account: null },
      quantityPolicy: "decimal-v1",
      contextId: "0".repeat(64),
      positionContainersWithoutSnapshot: [],
      stalePositionSnapshots: [],
    },
    holdings: [],
    prices: [],
    fx: [],
  });
  if (valuation.status !== "computed") throw new Error(valuation.status);
  return valuation;
}

const deposit = (overrides: Partial<BalanceOnDate> = {}): BalanceOnDate => ({
  ref: "balance:1",
  sourceId: "smbc-bank",
  sourceAccount: "synthetic-account",
  accountId: null,
  metric: "account_balance",
  snapshotRef: "artifact:1",
  capturedAt: "2026-09-09T21:00:00.000Z",
  ageDays: 0,
  quantity: q("JPY", "1200"),
  providerYenText: null,
  ...overrides,
});

const value = async (balances: BalanceOnDate[]) =>
  valuePortfolioOnDate({
    date: DATE,
    valuation: await noSecurities(),
    securities: [],
    balances,
    prices: [],
    fx: [],
    fxPolicy: ASSET_FX_POLICY,
    containersWithoutSnapshot: [],
    staleWithoutItems: [],
    balancesNotStated: [],
    balancesNotUsed: [],
  });

// Written out rather than read back: each number is the owner's decision
// (ADR 0056, amendment "Asset value on a date"), so changing one must fail here.
describe("the approved policies", () => {
  test("prices: the rules, the days and the hours a capture counts in", () => {
    expect(ASSET_PRICE_POLICY.admittedRules).toEqual([
      "sbi-domestic-current-price-v1",
      "sbi-foreign-stock-price-last-v1",
    ]);
    expect(ASSET_PRICE_POLICY.freshness).toEqual({ unit: "calendar-days", maxAgeDays: 3 });
    expect(ASSET_PRICE_POLICY.zone).toBe("Asia/Tokyo");
    expect(
      ASSET_PRICE_POLICY.captureWindows!.map((window) =>
        [window.ruleId, window.weekdays.join(""), window.from, window.to].join(" "),
      ),
    ).toEqual([
      "sbi-domestic-current-price-v1 12345 00:00 09:00",
      "sbi-domestic-current-price-v1 12345 15:30 24:00",
      "sbi-domestic-current-price-v1 67 00:00 24:00",
      "sbi-foreign-stock-price-last-v1 1234567 06:00 12:00",
    ]);
  });

  test("rates: SBI Shinsei's board into yen, 4 days, no inverse", () => {
    expect(ASSET_FX_POLICY.pivot).toBe("JPY");
    expect(ASSET_FX_POLICY.inverse).toBeNull();
    expect(ASSET_FX_POLICY.selection.admittedRules).toEqual(["fx-sbi-shinsei-board-v1"]);
    expect(ASSET_FX_POLICY.selection.freshness).toEqual({ unit: "calendar-days", maxAgeDays: 4 });
  });

  test("balances: one reading per account, and no metric the registry lost", () => {
    const rules = BALANCE_VALUE_RULES.map((rule) =>
      [rule.sourceId, rule.metric, rule.kind, rule.basis, rule.units?.join() ?? "*"].join(" "),
    );
    expect(rules).toEqual([
      "mizuho-bank account_balance deposit stated-balance *",
      "prestia available_balance deposit stated-balance *",
      "prestia term_deposit_principal deposit stated-balance *",
      "sbi-securities keep_cash cash stated-balance *",
      "sbi-securities portfolio:summaryDetails:DOMESTIC_DEPOSIT cash stated-balance JPY",
      "sbi-shinsei-bank account_balance deposit stated-balance *",
      "sbi-vc-trade cash_balance cash stated-balance JPY",
      "sbi-vc-trade cash_balance crypto provider-yen BTC",
      "smbc-bank account_balance deposit stated-balance *",
      "sony-bank available_after_transaction deposit stated-balance *",
      "st-george account_balance deposit stated-balance *",
      "sumishin-sbi-bank account_balance deposit stated-balance *",
    ]);
    // The registry names each parser's metric, so a renamed one fails here. It
    // has no entry for St.George's or for a valuation subject.
    for (const [sourceId, parserName, metric] of [
      ["mizuho-bank", "mizuho-account-list", "account_balance"],
      ["prestia", "prestia-bank-balances", "available_balance"],
      ["prestia", "prestia-bank-balances", "term_deposit_principal"],
      ["sbi-securities", "sbi-foreign-cash-balances", "keep_cash"],
      ["sbi-shinsei-bank", "sbi-shinsei-top-balances-and-activity", "account_balance"],
      ["sbi-vc-trade", "sbi-vc-cash-balances", "cash_balance"],
      ["smbc-bank", "smbc-direct-balance", "account_balance"],
      ["sony-bank", "sony-bank-history-csv", "available_after_transaction"],
    ] as const) {
      const { metricId } = resolveMetric({
        family: "balance",
        sourceId,
        parserName,
        metric,
        sourceAccount: null,
        amountBasis: null,
      });
      expect([sourceId, metric, metricId]).not.toEqual([sourceId, metric, "unknown"]);
      expect(rules.some((rule) => rule.startsWith(`${sourceId} ${metric} `))).toBe(true);
    }
  });

  test("SBI Securities' hybrid line is the bank's own Hyper deposit, so no rule reads it", () => {
    expect(
      balanceValueRule("sbi-securities", "portfolio:summaryDetails:SBI_HYBRID_DEPOSIT", "JPY"),
    ).toBeNull();
  });
});

describe("providerYen", () => {
  test("reads plain and comma-grouped yen exactly, and nothing else", () => {
    for (const [text, expected] of [
      ["0", "0"],
      ["1234567", "1234567"],
      ["1,234,567.89", "1234567.89"],
    ] as const) {
      const yen = providerYen(text);
      expect(yen !== null && quantityText(yen)).toBe(expected);
    }
    for (const text of [null, "", "-1", "--", "12,34", "1,2345", "1e3", "1.", " 1", "¥1"])
      expect(providerYen(text)).toBeNull();
  });
});

describe("valuePortfolioOnDate", () => {
  test("a balance is used up to 3 days after its capture, a zero one included", async () => {
    const at = async (ageDays: number, amount: string) => {
      const answer = await value([deposit({ ageDays, quantity: q("JPY", amount) })]);
      const [item] = answer.items;
      if (item === undefined) return `zero:${answer.counts.zeroBalances}`;
      return item.outcome === "valued" ? quantityText(item.value) : item.reason;
    };
    expect(await at(3, "1200")).toBe("1200");
    expect(await at(4, "1200")).toBe("snapshot_stale");
    expect(await at(3, "0")).toBe("zero:1");
    // Too old to say the account is still empty.
    expect(await at(4, "0")).toBe("snapshot_stale");
  });

  test("a total is null when nothing is valued, and says it is partial either way", async () => {
    expect((await value([deposit({ ageDays: 9 })])).total).toEqual({
      status: "partial",
      value: null,
    });
    expect((await value([deposit()])).total.status).toBe("partial");
  });

  test("another observation, or another outcome, is another context", async () => {
    const first = await value([deposit()]);
    expect((await value([deposit({ ref: "balance:2" })])).contextId).not.toBe(first.contextId);
    expect((await value([deposit({ ageDays: 4 })])).contextId).not.toBe(first.contextId);
  });

  test("a valuation in another unit throws", async () => {
    const valuation = await noSecurities();
    await expect(
      valuePortfolioOnDate({
        date: DATE,
        valuation: { ...valuation, baseUnit: "USD" },
        securities: [],
        balances: [],
        prices: [],
        fx: [],
        fxPolicy: ASSET_FX_POLICY,
        containersWithoutSnapshot: [],
        staleWithoutItems: [],
        balancesNotStated: [],
        balancesNotUsed: [],
      }),
    ).rejects.toThrow("base_unit_mismatch");
  });
});

describe("balance rules", () => {
  test("rates are asked for foreign balances above zero that a rule reads, once each", () => {
    expect(
      balanceCurrencies(
        [
          deposit(),
          deposit({ quantity: q("USD", "5") }),
          deposit({ quantity: q("USD", "6") }),
          deposit({ quantity: q("AUD", "0") }),
          deposit({ metric: "synthetic_metric", quantity: q("EUR", "7") }),
          deposit({ sourceId: "sbi-vc-trade", metric: "cash_balance", quantity: q("BTC", "1") }),
        ],
        ASSET_FX_POLICY,
      ),
    ).toEqual(["USD"]);
  });

  test("a coin other than BTC has no rule", () => {
    expect(balanceValueRule("sbi-vc-trade", "cash_balance", "BTC")?.basis).toBe("provider-yen");
    expect(balanceValueRule("sbi-vc-trade", "cash_balance", "ETH")).toBeNull();
  });
});
