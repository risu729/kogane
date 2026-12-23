// The parser boundary starts at the sealed run. No collector, dispatch,
// credential, ingest client or provider connection is registered by this test.
import { afterAll, expect, test } from "bun:test";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket.ts";
import { resolveIdentity } from "../../../packages/identity/src/index.ts";
import { mercariShortYear } from "../../../packages/parsers/test/mercari-fixture.ts";
import { merpayFixture } from "../../../packages/parsers/test/merpay-fixture.ts";
import { createD1ObservationReader, PAGE_LIMIT } from "../../../packages/read-model/src/index.ts";
import { coreDatabase, sqliteD1 } from "../../../packages/storage-d1/test/sqlite.ts";
import { createSqliteReadDatabase } from "../../../packages/storage-d1/test/sqlite-read-database.ts";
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
} as unknown as Env;
afterAll(() => {
  db.close();
  read.sqlite.close();
});

test("Merpay points and Mercari sales use distinct observations under one source", async () => {
  const source = "mercari-family";
  const sample = merpayFixture();
  const at = Date.parse("2096-03-01T00:00:00.000Z");
  const seed = (id: number, payload: typeof sample) =>
    seedUnitRun(env, {
      id,
      source,
      dataset: "points-balance",
      runOutcome: "success",
      fetchedAtMs: at + id * 1000,
      units: [
        {
          id: id * 10,
          key: "points-balance",
          outcome: "success",
          artifacts: [{ id, key: "points-balance.json", payload }],
        },
      ],
    });
  await seed(881, sample);
  await seedUnitRun(env, {
    id: 882,
    source,
    dataset: "sales-history",
    runOutcome: "success",
    fetchedAtMs: at + 882000,
    units: [
      {
        id: 8820,
        key: "sales-history",
        outcome: "success",
        artifacts: [{ id: 882, key: "sales-history.json", payload: mercariShortYear() }],
      },
    ],
  });
  expect(await sweep(env)).toMatchObject({ parsed: 2, error: 0 });
  await identitySweep(env.DB, resolveIdentity, 40);
  expect(
    db.query("SELECT count(*) AS n FROM source_accounts WHERE source_id='mercari-family'").get(),
  ).toEqual({ n: 2 });
  const reader = createD1ObservationReader(env.DB);
  const latest = () => reader.listLatestBalances({ source, offset: 0, limit: PAGE_LIMIT });
  const first = await latest();
  expect(first.map((row) => row.metric)).toEqual(["displayed_merpay_points"]);
  expect(
    db
      .query(
        "SELECT amount_text,amount_minor,json_extract(extra_json,'$._kogane.validThroughRows[0].quantity') AS part,json_extract(extra_json,'$._kogane.validThroughRows[1].validThrough') AS day FROM balance_observations",
      )
      .all(),
  ).toEqual([{ amount_text: "1200", amount_minor: null, part: "480", day: "2096-11-30" }]);
  const sales = () => reader.listTransactions({ source, offset: 0 });
  expect(await sales()).toHaveLength(2);
  expect(db.query("SELECT DISTINCT status FROM transaction_observations").all()).toEqual([
    { status: "reported-sale" },
  ]);
  await seed(883, {
    ...sample,
    expiry: { ...sample.expiry, rows: sample.expiry.rows.slice(0, 1) },
  });
  expect(await sweep(env)).toMatchObject({ parsed: 0, error: 1 });
  expect(
    db
      .query(
        "SELECT fetch_artifact_id,parser_name FROM published_parse_runs ORDER BY fetch_artifact_id",
      )
      .all(),
  ).toEqual([
    { fetch_artifact_id: 881, parser_name: "merpay-points-balance" },
    { fetch_artifact_id: 882, parser_name: "mercari-sales-history" },
  ]);
  expect(await latest()).toEqual(first);
  expect(await sales()).toHaveLength(2);
  expect(await promoteRewardClaims(env.DB)).toMatchObject({ promoted: 0 });
});
