// The parser boundary starts at the sealed run. No collector, dispatch,
// credential, ingest client or provider connection is registered by this test.
import { afterAll, expect, test } from "bun:test";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket.ts";
import { resolveIdentity } from "../../../packages/identity/src/index.ts";
import { pontaFixture } from "../../../packages/parsers/test/ponta-fixture.ts";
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

test("one Ponta member balance and its expiry survive a later mismatch between the two copies", async () => {
  const source = "ponta";
  const sample = pontaFixture();
  const seed = (id: number, payload: typeof sample) =>
    seedUnitRun(env, {
      id,
      source,
      dataset: "balance",
      runOutcome: "success",
      fetchedAtMs: Date.parse("2096-03-01T00:00:00.000Z") + id * 1000,
      units: [
        {
          id: id * 10,
          key: "balance",
          outcome: "success",
          artifacts: [{ id, key: "balance.json", payload }],
        },
      ],
    });
  await seed(820, sample);
  expect(await sweep(env)).toMatchObject({ parsed: 1, error: 0 });
  await identitySweep(env.DB, resolveIdentity, 40);
  expect(
    db.query("SELECT count(*) AS n FROM source_accounts WHERE source_id='ponta'").get(),
  ).toEqual({ n: 1 });
  const reader = createD1ObservationReader(env.DB);
  const latest = () => reader.listLatestBalances({ source, offset: 0, limit: PAGE_LIMIT });
  const first = await latest();
  expect(first.map((row) => row.metric)).toEqual(["displayed_ponta_points"]);
  expect(
    db
      .query(
        "SELECT amount_text, amount_minor, json_extract(extra_json,'$._kogane.validThrough') AS valid_through FROM balance_observations",
      )
      .all(),
  ).toEqual([{ amount_text: "1200", amount_minor: null, valid_through: "2096-04-30" }]);
  // An inconsistent detail must leave the last matching passbook in place.
  await seed(821, { ...sample, detail: { ...sample.detail, amount: "300ポイント" } });
  expect(await sweep(env)).toMatchObject({ parsed: 0, error: 1 });
  expect(
    db
      .query(
        "SELECT fetch_artifact_id,parser_name FROM published_parse_runs ORDER BY fetch_artifact_id",
      )
      .all(),
  ).toEqual([{ fetch_artifact_id: 820, parser_name: "ponta-balance" }]);
  expect(await latest()).toEqual(first);
  expect(await reader.listTransactions({ source, offset: 0 })).toHaveLength(0);
  // The day covers the whole displayed amount, so it is the holding's own expiry.
  expect(await promoteRewardClaims(env.DB)).toMatchObject({ promoted: 1, skipped: 0 });
  expect(await promoteRewardClaims(env.DB)).toMatchObject({ promoted: 0 });
  expect(
    db
      .query(
        `SELECT program_id,holding_ref,unit_ref,bucket_kind,quantity_coefficient,observed_expiry_json
         FROM reward_bucket_claims_v2`,
      )
      .all(),
  ).toEqual([
    {
      program_id: "program:ponta",
      holding_ref: "program:ponta:member",
      unit_ref: "points:ponta",
      bucket_kind: "unclassified",
      quantity_coefficient: "1200",
      observed_expiry_json: JSON.stringify({
        kind: "local-date",
        value: "2096-04-30",
        zone: "Asia/Tokyo",
        basis: "provider",
      }),
    },
  ]);
});
