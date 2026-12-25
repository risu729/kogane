// `summarizeAssetValue` (src/query/asset-value-summary.ts) and the wire
// contract (observation-shared/src/asset-value-contract.ts) over answers the
// query itself produces. Every amount is invented (portfolio-value-world.ts).
import { beforeAll, describe, expect, test } from "bun:test";
import type { PortfolioItem, PortfolioValue } from "../../domain/src/portfolio-value.ts";
import {
  ASSET_VALUE_PATH,
  assetValueQueryRefusal,
  validAssetValue,
  validAssetValueSummary,
} from "../../observation-shared/src/asset-value-contract.ts";
import { validApiResponse } from "../../observation-shared/src/api-validation.ts";
import { pageReadAnswerBytes } from "../../observation-shared/src/collection-quality-contract.ts";
import { migrated } from "../../read-model/test/card-usage-fixture.ts";
import {
  ASSET_VALUE_SUMMARY_BYTES,
  summarizeAssetValue,
} from "../src/query/asset-value-summary.ts";
import { queryPortfolioValue } from "../src/query/portfolio-value.ts";
import {
  assets,
  container,
  executor,
  HYPER,
  MORNING,
  REQUEST,
  world,
} from "./portfolio-value-world.ts";

let answer: PortfolioValue;
beforeAll(async () => {
  migrated().close();
  const store = world();
  assets(store, MORNING, HYPER);
  container(store, "prestia", "prestia-bank-balance-html", "prestia-bank-balances", [
    { account: "prestia-1", metric: "available_balance", instrument: "SEK", minor: 100 },
    { account: "prestia-2", metric: "available_balance", instrument: "JPY", minor: null },
  ]);
  answer = await queryPortfolioValue(executor(store), REQUEST);
}, 60_000);

const wire = <T>(value: T) =>
  JSON.parse(JSON.stringify({ apiVersion: 2, ...value })) as Record<string, any>;

describe("the summary", () => {
  test("states the full answer's total, sources and every item, unvalued first, then by value", () => {
    const summary = summarizeAssetValue(answer);
    expect(summary.total).toEqual({ status: "partial", value: "817623.375" });
    expect(summary.items.map((item) => [item.source, item.unit, item.value])).toEqual([
      ["prestia", "SEK", null],
      ["prestia", "JPY", null],
      ["sbi-securities", null, "229378.5"],
      ["sbi-shinsei-bank", "JPY", "200000"],
      ["sbi-securities", null, "150000"],
      ["sbi-vc-trade", "BTC", "123456.7"],
      ["st-george", "AUD", "97148.55"],
      ["sony-bank", "USD", "14639.625"],
      ["sony-bank", "JPY", "3000"],
    ]);
    expect(summary.itemsOmitted).toBe(0);
    // An amount that is not exact has no number, and neither has its value.
    expect(summary.items[1]).toMatchObject({
      amount: null,
      value: null,
      reason: "quantity_unknown",
    });
    expect(summary.rates).toEqual([
      { currency: "AUD", yen: "97.1", per: "1", at: MORNING, ageDays: 0 },
      { currency: "USD", yen: "146.25", per: "1", at: MORNING, ageDays: 0 },
    ]);
    expect(summary.items[2]).toMatchObject({
      code: "ALPHA",
      amount: "12",
      basis: "market-price",
      price: { amount: "130.70", currency: "USD", per: "1", at: MORNING, ageDays: 0 },
    });
    expect(summary.coverage.balancesNotUsed).toContain(
      "sbi-securities/portfolio:summaryDetails:SBI_HYBRID_DEPOSIT",
    );
    expect(summary.coverage.balancesNotStated).toEqual([
      "sbi-securities/account-assets-current#portfolio:summaryDetails:DOMESTIC_DEPOSIT",
    ]);
    expect(summary.contextId).toBe(answer.contextId);
  });

  test("stays under 8 KB by leaving out the smallest values, and counts them", () => {
    const [sample] = answer.items.filter((item) => item.code === "ALPHA");
    const items: PortfolioItem[] = Array.from({ length: 200 }, (_, index) => ({
      ...(sample as Extract<PortfolioItem, { outcome: "valued" }>),
      ref: `position:${index + 1}`,
      value: {
        unitRef: "JPY",
        value: {
          status: "exact",
          value: { coefficient: String(1000 + index), scale: 0 },
          normalizationVersion: "decimal-v1",
        },
      },
    }));
    const bySource = answer.bySource
      .filter((source) => source.sourceId === sample!.sourceId)
      .map((source) => ({ ...source, valued: 200, notValued: 0 }));
    const counts = { valued: 200, notValued: 0, zeroBalances: 0 };
    const many = { ...answer, items, bySource, counts };
    const summary = summarizeAssetValue(many);
    expect(pageReadAnswerBytes(wire(summary))).toBeLessThanOrEqual(ASSET_VALUE_SUMMARY_BYTES);
    expect(summary.items[0]!.value).toBe("1199");
    expect(summary.items.length).toBeGreaterThan(10);
    expect(summary.items.length + summary.itemsOmitted).toBe(200);
    expect(validAssetValueSummary(wire(summary))).toBe(true);
  });
});

describe("the wire contract", () => {
  test("accepts what the query answers, in the detail that was asked", () => {
    const [full, summary] = [wire(answer), wire(summarizeAssetValue(answer))];
    expect(validApiResponse(ASSET_VALUE_PATH, full)).toBe(true);
    expect(validApiResponse(ASSET_VALUE_PATH, summary)).toBe(true);
    expect(validApiResponse(ASSET_VALUE_PATH, full, "full")).toBe(true);
    expect(validApiResponse(ASSET_VALUE_PATH, summary, "full")).toBe(false);
    expect(validApiResponse(ASSET_VALUE_PATH, full, "summary")).toBe(false);
  });

  test("refuses a total that claims to be whole, a zero for an unknown and an unnamed figure", () => {
    const mutated = (
      value: unknown,
      valid: (copy: unknown) => boolean,
      change: (copy: any) => unknown,
    ): boolean => {
      const copy = wire(value);
      change(copy);
      return valid(copy);
    };
    const full = (change: (copy: any) => unknown) => mutated(answer, validAssetValue, change);
    expect(full(() => {})).toBe(true);
    expect(full((copy) => (copy.total.status = "complete"))).toBe(false);
    expect(full((copy) => (copy.total.value = null))).toBe(false);
    expect(full((copy) => (copy.netWorth = "1"))).toBe(false);
    expect(full((copy) => (copy.coverage.excluded = []))).toBe(false);
    expect(full((copy) => delete copy.coverage.balancesNotStated)).toBe(false);
    expect(full((copy) => (copy.counts.notValued = 0))).toBe(false);
    expect(full((copy) => (copy.bySource = []))).toBe(false);
    expect(full((copy) => (copy.bySource[0].value = copy.bySource[1].value))).toBe(false);
    const valued = answer.items.findIndex((item) => item.outcome === "valued");
    const missing = { status: "missing", reasonCode: "source_field_missing" };
    expect(full((copy) => (copy.items[valued].quantity.value = missing))).toBe(false);
    const unvalued = answer.items.findIndex((item) => item.outcome === "not_valued");
    expect(full((copy) => (copy.items[unvalued].value = "0"))).toBe(false);
    expect(full((copy) => (copy.items[unvalued].reason = "unknown"))).toBe(false);

    const summary = (change: (copy: any) => unknown) =>
      mutated(summarizeAssetValue(answer), validAssetValueSummary, change);
    expect(summary(() => {})).toBe(true);
    expect(summary((copy) => (copy.items[0].value = "0"))).toBe(false);
    expect(summary((copy) => (copy.items[1].amount = "0"))).toBe(false);
    expect(summary((copy) => copy.items.pop())).toBe(false);
    expect(summary((copy) => (copy.bySource = []))).toBe(false);
    expect(summary((copy) => (copy.bySource[0].value = "0"))).toBe(false);
  });

  test("a query takes one date and one detail", () => {
    const refusal = (query: string) => assetValueQueryRefusal(new URLSearchParams(query));
    expect(refusal("date=2026-09-10")).toBeNull();
    expect(refusal("date=2026-09-10&detail=full")).toBeNull();
    expect(refusal("")).toBe("invalid_date");
    expect(refusal("date=2026-02-30")).toBe("invalid_date");
    for (const query of [
      "date=2026-09-10&detail=all",
      "date=2026-09-10&date=2026-09-11",
      "date=2026-09-10&detail=",
      "date=2026-09-10&unit=USD",
    ])
      expect(refusal(query)).toBe("invalid_query");
  });
});
