// The parser boundary starts at the sealed run. No collector, dispatch,
// credential, ingest client or provider connection is registered by this test.
import { afterAll, expect, test } from "bun:test";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket.ts";
import { resolveIdentity } from "../../../packages/identity/src/index.ts";
import { moppyFixture } from "../../../packages/parsers/test/moppy-fixture.ts";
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

test("a Moppy inquiry retains both point states on one member with no reward promotion", async () => {
  const source = "moppy";
  const sample = moppyFixture();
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
    db.query("SELECT count(*) AS n FROM source_accounts WHERE source_id='moppy'").get(),
  ).toEqual({ n: 1 });
  const reader = createD1ObservationReader(env.DB);
  const latest = () => reader.listLatestBalances({ source, offset: 0, limit: PAGE_LIMIT });
  const first = await latest();
  expect(first.map((row) => row.metric).sort()).toEqual([
    "displayed_moppy_held",
    "displayed_moppy_pending",
  ]);
  expect(
    db
      .query(
        "SELECT metric, amount_text, amount_minor, json_extract(extra_json,'$._kogane.amountBasis') AS basis FROM balance_observations ORDER BY metric",
      )
      .all(),
  ).toEqual([
    {
      metric: "displayed_moppy_held",
      amount_text: "1200",
      amount_minor: null,
      basis: "displayed-held",
    },
    {
      metric: "displayed_moppy_pending",
      amount_text: "300",
      amount_minor: null,
      basis: "pending-decision",
    },
  ]);
  await seed(821, { ...sample, summary: ["500P"] });
  expect(await sweep(env)).toMatchObject({ parsed: 0, error: 1 });
  expect(
    db
      .query(
        "SELECT fetch_artifact_id,parser_name FROM published_parse_runs ORDER BY fetch_artifact_id",
      )
      .all(),
  ).toEqual([{ fetch_artifact_id: 820, parser_name: "moppy-balance" }]);
  expect(await latest()).toEqual(first);
  expect(await reader.listTransactions({ source, offset: 0 })).toHaveLength(0);
  expect(await promoteRewardClaims(env.DB)).toMatchObject({ promoted: 0 });
});
