// `valuePortfolioOnDate` (src/portfolio-value.ts) at its edges; the whole answer
// over a store is packages/application/test/portfolio-value-query.test.ts.
// Every amount, account and rate is invented.
import { describe, expect, test } from "bun:test";
import {
  ASSET_FX_POLICY,
  ASSET_PRICE_POLICY,
  balanceCurrencies,
  balanceValueRule,
  providerYen,
  valuePortfolioOnDate,
  type BalanceOnDate,
} from "../src/portfolio-value.ts";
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
    balancesNotUsed: [],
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
