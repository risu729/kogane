// The splitting of a period under the provider's row cap, without a page: the
// collector test (activity.test.ts) covers what one read asks and refuses.
// Rendering and reading the bound's 300 pages there took seconds. Every count
// is synthetic.
import { describe, expect, test } from "bun:test";
import {
  PRESTIA_ACTIVITY_MAX_QUERIES,
  PRESTIA_ACTIVITY_ROW_CAP,
  type PrestiaActivityQuery,
} from "../../../packages/parsers/src/parsers/prestia-bank-activity";
import { walkActivityPeriod } from "../src/activity-walk";

/** Walks `days` days of a provider that lists `rowsOn(day)` rows a day. */
async function walked(days: number, rowsOn: (day: number) => number) {
  const reads: [from: number, to: number][] = [];
  let accepted = 0;
  const read = async (from: number, to: number): Promise<PrestiaActivityQuery | null> => {
    reads.push([from, to]);
    let totalRow = 0;
    for (let day = from; day <= to; day += 1) totalRow += rowsOn(day);
    if (totalRow >= PRESTIA_ACTIVITY_ROW_CAP) return null;
    accepted += 1;
    return { from: String(from), to: String(to), totalRow, totalPage: 1, rows: [] };
  };
  const outcome = await walkActivityPeriod(0, days - 1, read).then(
    (queries) => queries.map((query): [number, number] => [Number(query.from), Number(query.to)]),
    (error: { code?: unknown }) => error.code,
  );
  return { outcome, reads, accepted };
}

describe("the walk of a period under the row cap", () => {
  test("a period under the cap is one query, one at the cap is split into whole days", async () => {
    expect((await walked(180, () => 0)).outcome).toEqual([[0, 179]]);
    // 149 rows are accepted, 150 are not.
    expect((await walked(2, (day) => (day === 0 ? 149 : 0))).outcome).toEqual([[0, 1]]);
    expect((await walked(2, (day) => (day === 0 ? 149 : 1))).outcome).toEqual([
      [0, 0],
      [1, 1],
    ]);
  });

  test("the queries cover every day once, oldest first", async () => {
    const { outcome } = await walked(180, (day) => (day % 7 === 0 ? 40 : 1));
    if (!Array.isArray(outcome)) throw new Error(String(outcome));
    const days = outcome.flatMap(([from, to]) =>
      Array.from({ length: to - from + 1 }, (_, index) => from + index),
    );
    expect(outcome.length).toBeGreaterThan(1);
    expect(days).toEqual(Array.from({ length: 180 }, (_, day) => day));
  });

  test("a single day at the cap is never accepted", async () => {
    const { outcome, reads } = await walked(4, (day) => (day === 2 ? 150 : 0));
    expect(outcome).toBe("activity-cap-reached");
    // Halves of whole days, the older one first.
    expect(reads).toEqual([
      [0, 3],
      [0, 1],
      [2, 3],
      [2, 2],
    ]);
  });

  test("splitting stops once the capture would exceed its query bound", async () => {
    // 75 rows a day: any two days reach the cap, so only single days are accepted.
    const { outcome, reads, accepted } = await walked(180, () => 75);
    expect(outcome).toBe("activity-cap-reached");
    // The accepted queries and the splits above them; never the 359 a full split takes.
    expect(PRESTIA_ACTIVITY_MAX_QUERIES).toBe(64);
    expect(accepted).toBe(PRESTIA_ACTIVITY_MAX_QUERIES);
    expect(reads.length).toBeLessThan(140);
    // As many days as the bound still fit.
    const full = await walked(PRESTIA_ACTIVITY_MAX_QUERIES, () => 75);
    expect(full.outcome).toHaveLength(PRESTIA_ACTIVITY_MAX_QUERIES);
  });
});
