// The parser boundary starts at the sealed run. No collector, dispatch,
// credential, ingest client or provider connection is registered by this test.
import { afterAll, expect, test } from "bun:test";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket.ts";
import { resolveIdentity } from "../../../packages/identity/src/index.ts";
import {
  dPointDetails,
  dPointEmptyMonth,
  dPointMonth,
} from "../../../packages/parsers/test/d-point-fixture.ts";
import { createD1ObservationReader, PAGE_LIMIT } from "../../../packages/read-model/src/index.ts";
import { coreDatabase, sqliteD1 } from "../../../packages/storage-d1/test/sqlite.ts";
import { createSqliteReadDatabase } from "../../../packages/storage-d1/test/sqlite-read-database.ts";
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

test("d POINT publishes one member's measured split and activity, never a projected loss as a debit", async () => {
  const source = "d-point";
  const fetchedAtMs = Date.parse("2096-03-01T00:00:00.000Z");
  await seedUnitRun(env, {
    id: 760,
    source,
    dataset: "balance",
    runOutcome: "success",
    fetchedAtMs,
    units: [
      {
        id: 7600,
        key: "balance",
        outcome: "success",
        artifacts: [{ id: 760, key: "balance.json", payload: dPointDetails() }],
      },
    ],
  });
  await seedUnitRun(env, {
    id: 761,
    source,
    dataset: "history",
    runOutcome: "partial",
    fetchedAtMs,
    units: [
      {
        id: 7610,
        key: "history:2096-02",
        outcome: "success",
        artifacts: [{ id: 761, key: "history/2096-02.json", payload: dPointMonth() }],
      },
      {
        id: 7611,
        key: "history:2096-01",
        outcome: "success",
        artifacts: [
          {
            id: 762,
            key: "history/2096-01.json",
            payload: { ...dPointEmptyMonth(), monthValue: "209601", monthLabel: "2096年01月分" },
          },
        ],
      },
      {
        id: 7612,
        key: "history:2095-12",
        outcome: "failed",
        failureCode: "unavailable",
        artifacts: [
          {
            id: 763,
            key: "history/2095-12.json",
            payload: { ...dPointEmptyMonth(), monthValue: "209512", monthLabel: "2095年12月分" },
          },
        ],
      },
    ],
  });
  expect(await sweep(env)).toMatchObject({ parsed: 3, error: 0 });
  expect(
    db
      .query(
        "SELECT fetch_artifact_id,parser_name FROM published_parse_runs ORDER BY fetch_artifact_id",
      )
      .all(),
  ).toEqual([
    { fetch_artifact_id: 760, parser_name: "d-point-balance" },
    { fetch_artifact_id: 761, parser_name: "d-point-history" },
    { fetch_artifact_id: 762, parser_name: "d-point-history" },
  ]);
  expect(
    db
      .query(
        "SELECT status,count(*) AS n FROM transaction_observations GROUP BY status ORDER BY status",
      )
      .all(),
  ).toEqual([
    { status: "reported-award", n: 3 },
    { status: "reported-use", n: 1 },
  ]);
  expect(
    db
      .query(`SELECT mode,completeness,membership_complete,observed_count
               FROM parse_coverage_claims WHERE parent_run_status='partial'
               ORDER BY observed_count`)
      .all(),
  ).toEqual(
    [0, 4].map((observed_count) => ({
      mode: "window",
      completeness: "unknown",
      membership_complete: 0,
      observed_count,
    })),
  );
  expect(
    db
      .query(`SELECT amount_text,as_of,json_extract(extra_json,'$._kogane.usedDate') AS used_on,
              json_extract(extra_json,'$._kogane.awardExpiresOn') AS through_day
              FROM transaction_observations WHERE amount_text='1200' ORDER BY raw_locator`)
      .all(),
  ).toEqual(
    Array.from({ length: 2 }, () => ({
      amount_text: "1200",
      as_of: "2096-02-29",
      used_on: "2096-01-28",
      through_day: "2096-04-30",
    })),
  );
  await identitySweep(env.DB, resolveIdentity, 40);
  expect(
    db.query("SELECT count(*) AS n FROM source_accounts WHERE source_id='d-point'").get(),
  ).toEqual({ n: 1 });
  const reader = createD1ObservationReader(env.DB);
  const latest = await reader.listLatestBalances({
    source,
    offset: 0,
    limit: PAGE_LIMIT,
  });
  expect(latest.map((row) => row.metric).sort()).toEqual([
    "derived_d_point_regular",
    "displayed_d_point_limited",
    "displayed_d_point_total",
  ]);
  const rows = await reader.listTransactions({ source, offset: 0 });
  expect(rows).toHaveLength(4);
  // The same month captured again has no row id to match on. Its rows are
  // listed once, from the newer capture, and the older rows stay stored.
  await seedUnitRun(env, {
    id: 764,
    source,
    dataset: "history",
    runOutcome: "success",
    fetchedAtMs: fetchedAtMs + 86_400_000,
    units: [
      {
        id: 7640,
        key: "history:2096-02",
        outcome: "success",
        artifacts: [{ id: 764, key: "history/2096-02.json", payload: dPointMonth() }],
      },
    ],
  });
  expect(await sweep(env)).toMatchObject({ parsed: 1, error: 0 });
  expect(db.query("SELECT count(*) AS n FROM transaction_observations").get()).toEqual({ n: 8 });
  const recaptured = await reader.listTransactions({ source, offset: 0 });
  expect(recaptured).toHaveLength(4);
  const firstIds = new Set(rows.map((row) => row.id));
  expect(recaptured.some((row) => firstIds.has(row.id))).toBe(false);
  expect(await promoteRewardClaims(env.DB)).toMatchObject({ promoted: 0 });
  // The total and its two parts are three measures of one subject. They stay
  // side by side: none is dropped as a duplicate of another, none conflicts.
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
    ["d-point.derived_d_point_regular", "930", "adopted"],
    ["d-point.displayed_d_point_limited", "310", "adopted"],
    ["d-point.displayed_d_point_total", "1240", "adopted"],
  ]);
  expect(new Set(projected.map((row) => row.subject_scope_key)).size).toBe(1);
});
