import { expect, test } from "bun:test";
import {
  portfolioMonthEndHistorySql,
  portfolioValuationHistorySql,
  type PortfolioValuationHistoryQuery,
} from "../src/portfolio-valuation-history";

test("weekly history query rejects unsupported profiles, categories, dates and page inputs", () => {
  const valid: PortfolioValuationHistoryQuery = { profile: "full", offset: 0 };
  for (const patch of [
    { profile: "without-ideco" },
    { category: "UNKNOWN" },
    { metric: "profit_loss_rate" },
    { offset: -1 },
    { offset: 0.5 },
    { offset: Number.MAX_SAFE_INTEGER + 1 },
    { from: "2099-02-29" },
    { to: "2099-01-01' OR 1=1" },
    { from: "2099-01-10", to: "2099-01-03" },
  ])
    expect(() =>
      portfolioValuationHistorySql({ ...valid, ...patch } as PortfolioValuationHistoryQuery),
    ).toThrow("portfolio_valuation_history_query_invalid");
  expect(
    portfolioValuationHistorySql({ ...valid, from: "2096-02-29", to: "2096-03-01" }).args,
  ).toEqual(["portfolio:weekly:full:ALL", null, "2096-02-29", "2096-03-01", 0]);
});

test("month-end query rejects a malformed currency, date or page input", () => {
  for (const patch of [
    { currency: "" },
    { currency: "A%" },
    { currency: "A".repeat(21) },
    { offset: -1 },
    { from: "2099-02-29" },
    { from: "2099-03-31", to: "2099-02-28" },
  ])
    expect(() => portfolioMonthEndHistorySql({ offset: 0, ...patch })).toThrow(
      "portfolio_valuation_history_query_invalid",
    );
  expect(portfolioMonthEndHistorySql({ offset: 500 }).args).toEqual([null, null, null, 500]);
  expect(portfolioMonthEndHistorySql({ currency: "ALL", offset: 0 }).args[0]).toBe(
    "portfolio:month-end:ALL",
  );
});
