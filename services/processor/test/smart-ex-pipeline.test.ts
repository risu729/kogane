// The parser boundary starts at the sealed run. No collector, dispatch,
// credential, ingest client or provider connection is registered by this test.
import { afterAll, expect, test } from "bun:test";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket.ts";
import { resolveIdentity } from "../../../packages/identity/src/index.ts";
import {
  smartExBalance,
  smartExEmptyMonth,
  smartExMonth,
} from "../../../packages/parsers/test/smart-ex-fixture.ts";
import { createD1ObservationReader, PAGE_LIMIT } from "../../../packages/read-model/src/index.ts";
import { createSqliteReadDatabase } from "../../../packages/storage-d1/test/sqlite-read-database.ts";
import { coreDatabase, sqliteD1 } from "../../../packages/storage-d1/test/sqlite.ts";
import { runBalanceProjection } from "../src/balance-projection-job.ts";
import { identitySweep } from "../src/identity-store.ts";
import { promoteRewardClaims } from "../src/reward-claims-job.ts";
import { sweep } from "../src/worker.ts";
import { seedUnitRun } from "./harness.ts";

const db = coreDatabase();
const read = createSqliteReadDatabase();
const objects = new FakeR2Bucket();
const env = {
  DB: sqliteD1(db),
  READ: read.d1,
  EVIDENCE: objects,
  DATA: objects,
  BALANCE_PROJECTION_ENABLED: "1",
} as unknown as Env;
afterAll(() => {
  db.close();
  read.sqlite.close();
});

test("one member's EX points and monthly history publish from the units that succeeded", async () => {
  const source = "smart-ex";
  const fetchedAtMs = Date.parse("2096-03-01T00:00:00.000Z");
  await seedUnitRun(env, {
    id: 780,
    source,
    dataset: "points-balance",
    runOutcome: "success",
    fetchedAtMs,
    units: [
      {
        id: 7800,
        key: "points-balance",
        outcome: "success",
        artifacts: [{ id: 780, key: "points-balance.json", payload: smartExBalance() }],
      },
    ],
  });
  const month = (id: number, period: string, payload: unknown, failureCode?: string) => ({
    id: id * 10,
    key: "points-history:" + period,
    ...(failureCode === undefined
      ? { outcome: "success" as const }
      : { outcome: "failed" as const, failureCode }),
    artifacts: [{ id, key: "points-history/" + period + ".json", payload }],
  });
  await seedUnitRun(env, {
    id: 781,
    source,
    dataset: "points-history",
    runOutcome: "partial",
    fetchedAtMs,
    units: [
      month(781, "2096-02", smartExMonth()),
      month(782, "2096-01", smartExEmptyMonth("2096/01")),
      month(783, "2095-12", smartExEmptyMonth("2095/12"), "unavailable"),
    ],
  });
  expect(await sweep(env)).toMatchObject({ parsed: 3, error: 0 });
  expect(
    db
      .query(
        "SELECT status,count(*) AS n FROM transaction_observations GROUP BY status ORDER BY status",
      )
      .all(),
  ).toEqual([
    { status: "reported-award", n: 3 },
    { status: "reported-expiry", n: 1 },
  ]);
  await identitySweep(env.DB, resolveIdentity, 40);
  expect(
    db.query("SELECT count(*) AS n FROM source_accounts WHERE source_id='smart-ex'").get(),
  ).toEqual({ n: 1 });
  const reader = createD1ObservationReader(env.DB);
  const latest = await reader.listLatestBalances({ source, offset: 0, limit: PAGE_LIMIT });
  expect(latest.map((row) => row.metric).sort()).toEqual([
    "displayed_ex_point_basic",
    "displayed_ex_point_limited",
    "displayed_ex_point_total",
  ]);
  const rows = await reader.listTransactions({ source, offset: 0 });
  expect(rows).toHaveLength(4);
  // The same month captured again is listed once, from the newer capture.
  await seedUnitRun(env, {
    id: 784,
    source,
    dataset: "points-history",
    runOutcome: "success",
    fetchedAtMs: fetchedAtMs + 86_400_000,
    units: [month(784, "2096-02", smartExMonth())],
  });
  expect(await sweep(env)).toMatchObject({ parsed: 1, error: 0 });
  const recaptured = await reader.listTransactions({ source, offset: 0 });
  expect(recaptured).toHaveLength(4);
  const firstIds = new Set(rows.map((row) => row.id));
  expect(recaptured.some((row) => firstIds.has(row.id))).toBe(false);
  expect(await promoteRewardClaims(env.DB)).toMatchObject({ promoted: 0 });
  // The total and its parts stay three measures of one subject.
  expect(await runBalanceProjection(env)).toMatchObject({ status: "complete", rowCount: 3 });
  const projected = read.sqlite
    .query(
      `SELECT metric_id,subject_scope_key,quantity_coefficient,state
       FROM current_balance_projection ORDER BY metric_id`,
    )
    .all() as {
    metric_id: string;
    subject_scope_key: string;
    quantity_coefficient: string;
    state: string;
  }[];
  expect(projected.map((row) => [row.metric_id, row.quantity_coefficient, row.state])).toEqual([
    ["smart-ex.displayed-points-basic", "1230", "adopted"],
    ["smart-ex.displayed-points-limited", "120", "adopted"],
    ["smart-ex.displayed-points-total", "1350", "adopted"],
  ]);
  expect(new Set(projected.map((row) => row.subject_scope_key)).size).toBe(1);
});
