// Each row in the table below is a rendered, synthetic month. Keep the expected
// signed amounts separate from parser output, including identical occurrences.
import { expect, test } from "bun:test";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket.ts";
import { dPointEmptyMonth, dPointMonth } from "../../../packages/parsers/test/d-point-fixture.ts";
import { eposEmpty, eposUsage } from "../../../packages/parsers/test/epos-fixture.ts";
import { jmbActivityMonth, jmbEmptyMonth } from "../../../packages/parsers/test/jmb-fixture.ts";
import {
  confirmedUsage,
  testCard,
  unconfirmedUsage,
} from "../../../packages/parsers/test/mufg-card-fixture.ts";
import {
  smartExEmptyMonth,
  smartExMonth,
} from "../../../packages/parsers/test/smart-ex-fixture.ts";
import { westerHistoryMonth } from "../../../packages/parsers/test/wester-fixture.ts";
import {
  CELL_QUALITY_SQL,
  type CellQualityRow,
} from "../../../packages/read-model/src/collection-quality.ts";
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
  /** The statuses of positive and negative rows in these fixtures. */
  statuses: [positive: string, negative?: string];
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
  const pending = unconfirmedUsage();
  pending.rows.pop();
  pending.rows[0]![4] = "1,300";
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
      statuses: ["reported-award", "reported-use"],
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
      statuses: ["reported-usage", "reported-cancellation"],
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
      statuses: ["reported-increase"],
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
      statuses: ["reported-usage"],
      original: { payload: confirmedUsage(), amounts: [1200, 1200] },
      corrected: { payload: card, amounts: [1300] },
      empty: { payload: { ...confirmedUsage(), rows: [] }, amounts: null },
    },
    {
      source: "mufg-card",
      dataset: "unconfirmed-usage",
      parser: "mufg-card-unconfirmed-usage",
      unit: `unconfirmed:${testCard}:2096-03`,
      currency: "JPY",
      statuses: ["reported-unconfirmed-usage"],
      original: { payload: unconfirmedUsage(), amounts: [1200, 1200] },
      corrected: { payload: pending, amounts: [1300] },
      empty: { payload: { ...unconfirmedUsage(), rows: [] }, amounts: null },
    },
    {
      source: "smart-ex",
      dataset: "points-history",
      parser: "smart-ex-points-history",
      unit: "points-history:2096-02",
      currency: "EX_POINT",
      statuses: ["reported-award", "reported-expiry"],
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
      statuses: ["reported-increase", "reported-decrease"],
      original: { payload: westerHistoryMonth(), amounts: [-300, 120, 120] },
      corrected: { payload: wester, amounts: [-300, 120] },
      empty: { payload: { ...wester, rows: [] }, amounts: [] },
    },
  ];
}

async function capture(
  env: Env,
  { source, dataset, unit }: Pick<History, "source" | "dataset" | "unit">,
  id: number,
  day: number,
  sample: Sample,
) {
  await seedUnitRun(env, {
    id: 100 + id,
    source,
    dataset,
    runOutcome: "success",
    fetchedAtMs: Date.UTC(2096, 2, day),
    units: [
      {
        id: 200 + id,
        key: unit,
        outcome: "success",
        artifacts: [{ id, key: unit.replaceAll(":", "/") + ".json", payload: sample.payload }],
      },
    ],
  });
  expect(await sweep(env)).toMatchObject(
    sample.amounts === null ? { parsed: 0, error: 1 } : { parsed: 1, error: 0 },
  );
}

const cases = histories();

test("every whole-unit transaction parser has a recapture history", () => {
  expect(cases.map(({ parser }) => parser).sort()).toEqual([...UNIT_CAPTURE_PARSERS].sort());
});

for (const scenario of cases) {
  const { source, parser, unit, currency, statuses, original, corrected, empty } = scenario;
  test(`${parser} lists one intact month after each correction, replay and empty capture`, async () => {
    const db = coreDatabase();
    const bucket = new FakeR2Bucket();
    const env = { DB: sqliteD1(db), DATA: bucket, EVIDENCE: bucket } as unknown as Env;
    try {
      const reader = createD1ObservationReader(env.DB);
      const origin = db.query<{ artifact: number }, [number]>(
        `SELECT p.fetch_artifact_id AS artifact FROM transaction_observations t
         JOIN parse_runs p ON p.id=t.parse_run_id WHERE t.id=?`,
      );
      const quality = db.query<CellQualityRow, [string, number]>(CELL_QUALITY_SQL);
      // A published empty month stays current in the quality view for the
      // four points histories. EPOS needs a nonempty snapshot and MUFG
      // rejects the empty table. Transactions always keeps the last rows.
      const reportsEmpty = source !== "epos" && source !== "mufg-card";
      // Expected artifact numbers are one-based positions in this history.
      const history: [
        day: number,
        input: Sample,
        shown: number,
        newest: number,
        newerEmpty?: number,
      ][] = [
        [1, original, 1, 1],
        [3, corrected, 2, 2],
        [2, original, 2, 2], // a delayed older capture
        [4, empty, 2, 4, 4],
        [5, { payload: {}, amounts: null }, 2, 5, 4],
        [3, original, 6, 5, 4], // the later artifact breaks a capture-time tie
        [6, corrected, 7, 7],
        [7, corrected, 8, 8], // identical payload, new evidence
      ];
      for (const [index, [day, sample, expected, newest, emptyId]] of history.entries()) {
        const id = index + 1;
        await capture(env, scenario, id, day, sample);
        const rows = await reader.listTransactions({ source, offset: 0 });
        const amounts = history[expected - 1]?.[1].amounts;
        if (!amounts?.length) throw new Error(`Expected visible rows from artifact ${expected}`);
        expect(rows.map((row) => row.amount_text).sort(), `after artifact ${id}`).toEqual(
          amounts.map(String).sort(),
        );
        expect(new Set(rows.map((row) => row.id)).size).toBe(amounts.length);
        for (const row of rows) {
          expect(row.parser.split("@")[0]).toBe(parser);
          expect(row.currency).toBe(currency);
          const status = statuses[Number(row.amount_text) < 0 ? 1 : 0];
          if (!status) throw new Error(`Missing fixture status for ${row.amount_text}`);
          expect(row.status).toBe(status);
          expect(row.amount_minor).toBe(currency === "JPY" ? row.amount_text : null);
          expect(origin.get(row.id)?.artifact).toBe(expected);
        }
        const current = reportsEmpty && emptyId !== undefined ? emptyId : expected;
        expect(quality.all(source, 0)).toMatchObject([
          {
            parser_name: parser,
            fetch_unit_key: unit,
            current_run_id: 100 + current,
            newest_run_id: 100 + newest,
          },
        ]);
      }
    } finally {
      db.close();
    }
  });
}

test("a confirmed MUFG month wins even as its unconfirmed quality cell advances", async () => {
  const db = coreDatabase();
  const bucket = new FakeR2Bucket();
  const env = { DB: sqliteD1(db), DATA: bucket, EVIDENCE: bucket } as unknown as Env;
  try {
    const pending = cases.find(({ parser }) => parser === "mufg-card-unconfirmed-usage")!;
    const confirmed = {
      source: "mufg-card",
      dataset: "confirmed-usage",
      unit: `confirmed:${testCard}:2096-03`,
    };
    const bill = confirmedUsage();
    bill.payment = unconfirmedUsage().payment;
    bill.rows.pop();
    bill.rows[0]![4] = "777";
    const reader = createD1ObservationReader(env.DB);
    const transactions = () => reader.listTransactions({ source: "mufg-card", offset: 0 });
    const cells = db.query<CellQualityRow, [string, number]>(CELL_QUALITY_SQL);
    await capture(env, pending, 1, 2, pending.original);
    expect((await transactions()).map((row) => row.status)).toEqual([
      "reported-unconfirmed-usage",
      "reported-unconfirmed-usage",
    ]);
    // The bill predates both unconfirmed captures. Later evidence for the
    // open month must advance its own cell without reopening the bill.
    await capture(env, confirmed, 2, 1, { payload: bill, amounts: [777] });
    const billed = await transactions();
    expect(billed).toMatchObject([{ status: "reported-usage", amount_minor: "777" }]);
    await capture(env, pending, 3, 3, pending.corrected);
    expect(await transactions()).toEqual(billed);
    expect(
      cells
        .all("mufg-card", 0)
        .map((cell) => [cell.fetch_unit_key, cell.current_run_id])
        .sort(),
    ).toEqual([
      [confirmed.unit, 102],
      [pending.unit, 103],
    ]);
  } finally {
    db.close();
  }
});
