import { describe, expect, test } from "bun:test";
import { amountTicks, dayOf, monthTicks, nearest } from "../src/chart-scale.ts";
import { formatDecimal } from "../src/money.ts";

const ticks = (low: number, high: number) => amountTicks(low, high).map(formatDecimal);

describe("the chart's axes", () => {
  test("round amounts enclose the values and always include zero", () => {
    expect(ticks(-30_000, 120_000)).toEqual(["-50,000", "0", "50,000", "100,000", "150,000"]);
    expect(ticks(40_000, 90_000)).toEqual(["0", "50,000", "100,000"]);
    expect(ticks(-90, -10)).toEqual(["-100", "-50", "0"]);
  });
  test("an amount below one keeps exact text", () => {
    expect(ticks(0, 0.3)).toEqual(["0", "0.1", "0.2", "0.3"]);
    expect(ticks(0, 12.34)).toEqual(["0", "5", "10", "15"]);
  });
  test("a flat zero still has an axis", () => {
    expect(ticks(0, 0)).toEqual(["0"]);
  });
  test("months are thinned from January", () => {
    expect(monthTicks("2098-11-15", "2099-04-10", 10)).toEqual([
      "2098-12-01",
      "2099-01-01",
      "2099-02-01",
      "2099-03-01",
      "2099-04-01",
    ]);
    expect(monthTicks("2098-11-15", "2099-12-10", 5)).toEqual([
      "2099-01-01",
      "2099-04-01",
      "2099-07-01",
      "2099-10-01",
    ]);
    expect(monthTicks("2099-01-03", "2099-01-20", 5)).toEqual([]);
  });
  test("the nearest date is chosen", () => {
    const days = ["2099-01-03", "2099-01-10", "2099-01-17"].map(dayOf);
    expect(nearest(days, dayOf("2099-01-12"))).toBe(1);
    expect(nearest(days, dayOf("2098-01-01"))).toBe(0);
    expect(nearest(days, dayOf("2100-01-01"))).toBe(2);
  });
});
