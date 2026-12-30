// Each row in the table below is a rendered, synthetic month. Keep the expected
// signed amounts separate from parser output, including identical occurrences.
import { expect, test } from "bun:test";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket.ts";
import { dPointEmptyMonth, dPointMonth } from "../../../packages/parsers/test/d-point-fixture.ts";
import { eposEmpty, eposUsage } from "../../../packages/parsers/test/epos-fixture.ts";
import { jmbActivityMonth, jmbEmptyMonth } from "../../../packages/parsers/test/jmb-fixture.ts";
import { confirmedUsage, testCard } from "../../../packages/parsers/test/mufg-card-fixture.ts";
import {
  smartExEmptyMonth,
  smartExMonth,
} from "../../../packages/parsers/test/smart-ex-fixture.ts";
import { westerHistoryMonth } from "../../../packages/parsers/test/wester-fixture.ts";
import { UNIT_CAPTURE_PARSERS } from "../../../packages/read-model/src/current-captures.ts";
import { createD1ObservationReader } from "../../../packages/read-model/src/index.ts";
import { coreDatabase, sqliteD1 } from "../../../packages/storage-d1/test/sqlite.ts";
import { sweep } from "../src/worker.ts";
import { seedUnitRun } from "./harness.ts";

interface Sample {
  payload: unknown;
  /** Null means invalid input, [] means an explicit empty month. */
  amounts: number[] | null;
}

interface History {
  source: string;
  dataset: string;
  parser: string;
  unit: string;
  currency: string;
  original: Sample;
  corrected: Sample;
  empty: Sample;
}

function histories(): History[] {
  const points = dPointMonth();
  points.rows.splice(1, 1);
  points.rows[1]!.amount = "-13";
  const epos = eposUsage();
  epos.shopping.rows.splice(1, 1);
  const miles = jmbActivityMonth();
  miles.rows.pop();
  const card = confirmedUsage();
  card.rows.pop();
  card.rows[0]![4] = "1,300";
  const rides = smartExMonth();
  rides.rows.splice(1, 1);
  const wester = westerHistoryMonth();
  wester.rows.pop();
  return [
    {
      source: "d-point",
      dataset: "history",
      parser: "d-point-history",
      unit: "history:2096-02",
      currency: "D_POINT",
      original: { payload: dPointMonth(), amounts: [1200, 1200, -10, 2] },
      corrected: { payload: points, amounts: [1200, -13, 2] },
      empty: { payload: dPointEmptyMonth(), amounts: [] },
    },
    {
      source: "epos",
      dataset: "monthly-usage",
      parser: "epos-monthly-usage",
      unit: "usage:2096-02",
      currency: "JPY",
      original: { payload: eposUsage(), amounts: [1230, 1230, -1230] },
      corrected: { payload: epos, amounts: [1230, -1230] },
      empty: { payload: eposEmpty(), amounts: [] },
    },
    {
      source: "jal",
      dataset: "miles-activity",
      parser: "jal-mileage-bank-miles-activity",
      unit: "miles-activity:2096-02",
      currency: "JMB_MILE",
      original: { payload: jmbActivityMonth(), amounts: [400, 50, 50] },
      corrected: { payload: miles, amounts: [400, 50] },
      empty: { payload: jmbEmptyMonth("2096-02"), amounts: [] },
    },
    {
      source: "mufg-card",
      dataset: "confirmed-usage",
      parser: "mufg-card-confirmed-usage",
      unit: `confirmed:${testCard}:2096-02`,
      currency: "JPY",
      original: { payload: confirmedUsage(), amounts: [1200, 1200] },
      corrected: { payload: card, amounts: [1300] },
      empty: { payload: { ...confirmedUsage(), rows: [] }, amounts: null },
    },
    {
      source: "smart-ex",
      dataset: "points-history",
      parser: "smart-ex-points-history",
      unit: "points-history:2096-02",
      currency: "EX_POINT",
      original: { payload: smartExMonth(), amounts: [120, 120, 1000, -880] },
      corrected: { payload: rides, amounts: [120, 1000, -880] },
      empty: { payload: smartExEmptyMonth(), amounts: [] },
    },
    {
      source: "wester",
      dataset: "points-history",
      parser: "wester-points-history",
      unit: "points-history:2096-02",
      currency: "WESTER_POINT",
      original: { payload: westerHistoryMonth(), amounts: [-300, 120, 120] },
      corrected: { payload: wester, amounts: [-300, 120] },
      empty: { payload: { ...wester, rows: [] }, amounts: [] },
    },
  ];
}

const cases = histories();

test("every whole-unit transaction parser has a recapture history", () => {
  expect(cases.map(({ parser }) => parser)).toEqual([...UNIT_CAPTURE_PARSERS]);
});

for (const { source, dataset, parser, unit, currency, original, corrected, empty } of cases) {
  test(`${source} lists one intact month after each correction, replay and empty capture`, async () => {
    const db = coreDatabase();
    const bucket = new FakeR2Bucket();
    const env = { DB: sqliteD1(db), DATA: bucket, EVIDENCE: bucket } as unknown as Env;
    try {
      const reader = createD1ObservationReader(env.DB);
      const origin = db.query<{ artifact: number }, [number]>(
        `SELECT p.fetch_artifact_id AS artifact FROM transaction_observations t
         JOIN parse_runs p ON p.id=t.parse_run_id WHERE t.id=?`,
      );
      // [capture day, input, expected artifact id] in publication order.
      const history: [number, Sample, number][] = [
        [1, original, 1],
        [3, corrected, 2],
        [2, original, 2], // a delayed older capture
        [4, empty, 2],
        [5, { payload: {}, amounts: null }, 2],
        [3, original, 6], // the later artifact breaks a capture-time tie
        [6, corrected, 7],
        [7, corrected, 8], // identical payload, new evidence
      ];
      for (const [index, [day, sample, expected]] of history.entries()) {
        const id = index + 1;
        await seedUnitRun(env, {
          id,
          source,
          dataset,
          runOutcome: "success",
          fetchedAtMs: Date.UTC(2096, 2, day),
          units: [
            {
              id,
              key: unit,
              outcome: "success",
              artifacts: [
                { id, key: unit.replaceAll(":", "/") + ".json", payload: sample.payload },
              ],
            },
          ],
        });
        expect(await sweep(env)).toMatchObject(
          sample.amounts === null ? { parsed: 0, error: 1 } : { parsed: 1, error: 0 },
        );
        const rows = await reader.listTransactions({ source, offset: 0 });
        const amounts = history[expected - 1]![1].amounts!;
        expect(rows.map((row) => row.amount_text).sort()).toEqual(amounts.map(String).sort());
        expect(new Set(rows.map((row) => row.id)).size).toBe(amounts.length);
        for (const row of rows) {
          expect(row.parser.split("@")[0]).toBe(parser);
          expect(row.currency).toBe(currency);
          expect(origin.get(row.id)?.artifact).toBe(expected);
        }
      }
    } finally {
      db.close();
    }
  });
}
