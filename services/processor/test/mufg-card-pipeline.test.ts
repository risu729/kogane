// The parser boundary starts at the sealed run. No collector, dispatch,
// credential, ingest client or provider connection is registered by this test.
import { afterAll, expect, test } from "bun:test";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket.ts";
import { resolveIdentity } from "../../../packages/identity/src/index.ts";
import {
  cardOverview,
  confirmedUsage,
  testCard,
} from "../../../packages/parsers/test/mufg-card-fixture.ts";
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

test("MDC publishes a bound card's payment and point displays and only the confirmed item rows", async () => {
  const source = "mufg-card";
  async function seed(
    id: number,
    details: boolean,
    payload: ReturnType<typeof cardOverview> | ReturnType<typeof confirmedUsage>,
  ) {
    await seedUnitRun(env, {
      id,
      source,
      dataset: details ? "confirmed-usage" : "billing-overview",
      runOutcome: "success",
      fetchedAtMs: Date.parse("2096-02-04T00:00:00.000Z") + id * 1000,
      units: [
        {
          id: id * 10,
          key: details ? "confirmed:" + testCard + ":2096-02" : "overview:" + testCard,
          outcome: "success",
          artifacts: [
            {
              id,
              key: details
                ? "confirmed/" + testCard + "/2096-02.json"
                : "overview/" + testCard + ".json",
              payload,
            },
          ],
        },
      ],
    });
  }
  await seed(901, false, cardOverview());
  await seed(902, true, confirmedUsage());
  expect(await sweep(env)).toMatchObject({ parsed: 2, error: 0 });
  await identitySweep(env.DB, resolveIdentity, 40);
  const reader = createD1ObservationReader(env.DB);
  const latest = () => reader.listLatestBalances({ source, offset: 0, limit: PAGE_LIMIT });
  const tx = () => reader.listTransactions({ source, offset: 0 });
  const balances = await latest();
  expect(balances.map((row) => row.metric).sort()).toEqual([
    "displayed_confirmed_payment_yen",
    "displayed_exchangeable_points",
    "displayed_provisional_payment_yen",
  ]);
  const events = await tx();
  expect(events).toHaveLength(2);
  expect(
    db.query("SELECT count(*) AS n FROM source_accounts WHERE source_id='mufg-card'").get(),
  ).toEqual({ n: 2 });
  expect(await promoteRewardClaims(env.DB)).toMatchObject({ promoted: 0 });
  await seed(903, false, { ...cardOverview(), card: "card-othercardfixture" });
  await seed(904, true, { ...confirmedUsage(), rows: [] });
  expect(await sweep(env)).toMatchObject({ parsed: 0, error: 2 });
  expect(await latest()).toEqual(balances);
  expect(await tx()).toEqual(events);
  expect(
    db.query("SELECT fetch_artifact_id FROM published_parse_runs ORDER BY fetch_artifact_id").all(),
  ).toEqual([{ fetch_artifact_id: 901 }, { fetch_artifact_id: 902 }]);
  // The same month again, with one line corrected: nothing is listed twice and
  // the old form of the corrected line is gone from the list.
  const [kept, corrected] = confirmedUsage().rows;
  await seed(905, true, {
    ...confirmedUsage(),
    rows: [kept!, corrected!.map((cell, index) => (index === 4 ? "1,300" : cell))],
  });
  expect(await sweep(env)).toMatchObject({ parsed: 1, error: 0 });
  expect((await tx()).map((row) => row.amount_minor).sort()).toEqual(["1200", "1300"]);
});
