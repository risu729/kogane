import { expect, test } from "bun:test";
import { oldestRecentMonth, readRange } from "../src/read-range";

test("a scheduled run reads everything on the 1st and the 15th in Tokyo", () => {
  // 21:05 UTC is 06:05 the next day in Tokyo.
  expect(readRange(new Date("2026-12-31T21:05:00Z"), false)).toBe("all");
  expect(readRange(new Date("2027-01-14T21:05:00Z"), false)).toBe("all");
  expect(readRange(new Date("2027-01-15T14:59:59Z"), false)).toBe("all");
  expect(readRange(new Date("2027-01-15T15:00:00Z"), false)).toBe("recent");
  expect(readRange(new Date("2027-01-01T21:05:00Z"), false)).toBe("recent");
});

test("a requested run always reads everything", () => {
  expect(readRange(new Date("2027-01-20T03:00:00Z"), true)).toBe("all");
});

test("recent months count from the month in Tokyo, across a year", () => {
  expect(oldestRecentMonth(new Date("2026-12-24T00:00:00Z"), 2)).toBe("2026-11");
  expect(oldestRecentMonth(new Date("2026-12-31T15:00:00Z"), 2)).toBe("2026-12");
  expect(oldestRecentMonth(new Date("2027-01-10T00:00:00Z"), 3)).toBe("2026-11");
  expect(oldestRecentMonth(new Date("2027-01-10T00:00:00Z"), 1)).toBe("2027-01");
});
