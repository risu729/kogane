// The first test starts at a sealed run. The second registers a run written by
// the collector under the real ingest bootstrap. No provider is contacted.
import { afterAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { persistRun } from "../../../packages/collection/src/writer.ts";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket.ts";
import { resolveIdentity } from "../../../packages/identity/src/index.ts";
import {
  cardOverview,
  confirmedUsage,
  testCard,
} from "../../../packages/parsers/test/mufg-card-fixture.ts";
import { createD1ObservationReader, PAGE_LIMIT } from "../../../packages/read-model/src/index.ts";
import {
  coreDatabase,
  fullCoreDatabase,
  sqliteD1,
} from "../../../packages/storage-d1/test/sqlite.ts";
import { createSqliteReadDatabase } from "../../../packages/storage-d1/test/sqlite-read-database.ts";
import { captureMonth, captureOverview } from "../../collector-mufg-card/src/collection.ts";
import { mufgCardRunPlan } from "../../collector-mufg-card/src/storage.ts";
import { registerCollectionRun } from "../src/collection/index.ts";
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

test("a collector run of two cards publishes the read one and names the rejected one", async () => {
  const db = fullCoreDatabase();
  const read = createSqliteReadDatabase();
  try {
    db.exec(
      readFileSync(new URL("../../../infra/bootstrap/ingest-clients.sql", import.meta.url), "utf8"),
    );
    const bucket = new FakeR2Bucket();
    const env = {
      DB: sqliteD1(db),
      READ: read.d1,
      EVIDENCE: bucket,
      DATA: bucket,
      SHARED_R2_INGEST_ENABLED: "true",
      COLLECTION_INGEST_CLIENT: "processor-shared-r2",
    } as unknown as Env;
    const unread = {
      otherMethods: "unreadable",
      revolving: "unreadable",
      unconfirmed: "unreadable",
    } as const;
    const plan = await mufgCardRunPlan({
      runId: "mufg-first",
      version: "mufg-card-collector-v1",
      startedAt: "2023-12-31T15:00:00.000Z",
      completedAt: "2023-12-31T15:00:40.000Z",
      closeFailed: false,
      cards: [
        {
          card: testCard,
          overview: { body: captureOverview(testCard, cardOverview()) },
          months: [
            {
              month: "2096-02",
              result: { body: captureMonth(testCard, "2096-02", confirmedUsage(), "2400") },
            },
            { month: "2096-01", result: { error: "total-mismatch" } },
          ],
          checks: { otherMethods: "unused", revolving: "unused", unconfirmed: "in_use" },
        },
        {
          card: "card-syntheticseconds",
          overview: { error: "login-rejected" },
          months: [],
          checks: unread,
        },
      ],
    });
    expect((await persistRun(env.EVIDENCE, plan)).outcome).not.toBe("conflict");
    expect(
      await registerCollectionRun(env, { source: "mufg-card", runId: "mufg-first" }),
    ).toMatchObject({ outcome: "registered", artifacts: 2 });
    expect(await sweep(env)).toMatchObject({ parsed: 2, error: 0 });
    const reader = createD1ObservationReader(env.DB);
    expect(
      await reader.listLatestBalances({ source: "mufg-card", offset: 0, limit: PAGE_LIMIT }),
    ).toHaveLength(3);
    expect(await reader.listTransactions({ source: "mufg-card", offset: 0 })).toHaveLength(2);
    expect(
      db
        .query(
          `SELECT scope,answer FROM usage_check_state
           WHERE source_id='mufg-card' AND check_name='unconfirmed-usage' ORDER BY scope`,
        )
        .all(),
    ).toEqual([
      { scope: "card-syntheticfixture", answer: "in_use" },
      { scope: "card-syntheticseconds", answer: "unreadable" },
    ]);
  } finally {
    db.close();
    read.sqlite.close();
  }
}, 60_000);
