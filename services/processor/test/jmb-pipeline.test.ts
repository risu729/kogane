// The first test starts at a sealed run. The second registers a run written by
// the collector under the real ingest bootstrap. No provider is contacted.
import { afterAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket.ts";
import { persistRun } from "../../../packages/collection/src/writer.ts";
import { resolveIdentity } from "../../../packages/identity/src/index.ts";
import {
  jmbActivityMonth,
  jmbActivityTable,
  jmbFixture,
} from "../../../packages/parsers/test/jmb-fixture.ts";
import { createD1ObservationReader, PAGE_LIMIT } from "../../../packages/read-model/src/index.ts";
import {
  coreDatabase,
  fullCoreDatabase,
  sqliteD1,
} from "../../../packages/storage-d1/test/sqlite.ts";
import { createSqliteReadDatabase } from "../../../packages/storage-d1/test/sqlite-read-database.ts";
import { splitActivity } from "../../collector-jal-mileage-bank/src/activity.ts";
import { capture } from "../../collector-jal-mileage-bank/src/collection.ts";
import { jalMileageBankRunPlan } from "../../collector-jal-mileage-bank/src/storage.ts";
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

test("the JMB summary survives a signed-out replacement without wallet or transaction claims", async () => {
  const source = "jal";
  const sample = jmbFixture();
  const seed = (id: number, payload: typeof sample) =>
    seedUnitRun(env, {
      id,
      source,
      dataset: "miles-balance",
      runOutcome: "success",
      fetchedAtMs: Date.parse("2096-03-01T00:00:00.000Z") + id * 1000,
      units: [
        {
          id: id * 10,
          key: "miles-balance",
          outcome: "success",
          artifacts: [{ id, key: "miles-balance.json", payload }],
        },
      ],
    });
  await seed(891, sample);
  expect(await sweep(env)).toMatchObject({ parsed: 1, error: 0 });
  await identitySweep(env.DB, resolveIdentity, 40);
  expect(db.query("SELECT count(*) AS n FROM source_accounts WHERE source_id='jal'").get()).toEqual(
    { n: 1 },
  );
  const reader = createD1ObservationReader(env.DB);
  const latest = () => reader.listLatestBalances({ source, offset: 0, limit: PAGE_LIMIT });
  const first = await latest();
  expect(first.map((row) => row.metric)).toEqual(["displayed_jmb_valid_miles"]);
  expect(
    db
      .query(
        "SELECT amount_text, amount_minor, json_extract(extra_json,'$._kogane.displayed') AS shown FROM balance_observations",
      )
      .all(),
  ).toEqual([{ amount_text: "1200", amount_minor: null, shown: "1,200マイル" }]);
  await seed(892, { ...sample, title: "JAL | 会員ログイン" });
  expect(await sweep(env)).toMatchObject({ parsed: 0, error: 1 });
  expect(
    db
      .query(
        "SELECT fetch_artifact_id,parser_name FROM published_parse_runs ORDER BY fetch_artifact_id",
      )
      .all(),
  ).toEqual([{ fetch_artifact_id: 891, parser_name: "jal-mileage-bank-miles-balance" }]);
  expect(await latest()).toEqual(first);
  expect(await reader.listTransactions({ source, offset: 0 })).toHaveLength(0);
  expect(await promoteRewardClaims(env.DB)).toMatchObject({ promoted: 0 });
});

test("a month captured again replaces its rows, also when JAL revised one of them", async () => {
  const db = coreDatabase();
  const read = createSqliteReadDatabase();
  const objects = new FakeR2Bucket();
  const env = {
    DB: sqliteD1(db),
    READ: read.d1,
    EVIDENCE: objects,
    DATA: objects,
  } as unknown as Env;
  const month = jmbActivityMonth();
  const seed = (id: number, payload: typeof month) =>
    seedUnitRun(env, {
      id,
      source: "jal",
      dataset: "miles-activity",
      // The balance of the same run failed.
      runOutcome: "partial",
      fetchedAtMs: Date.parse("2096-03-01T00:00:00.000Z") + id * 1000,
      units: [
        {
          id: id * 10,
          key: "miles-activity:" + payload.month,
          outcome: "success",
          artifacts: [{ id, key: "miles-activity/" + payload.month + ".json", payload }],
        },
      ],
    });
  try {
    await seed(894, { ...month, month: "2096-01", rows: [], opening: "1,000" });
    await seed(895, month);
    // The first row was corrected to fewer miles.
    await seed(896, {
      ...month,
      rows: [
        ["96/02/03", "AA0001", "架空-架空", "◆", "Y", "300", "0", "300", "1,300", "450", "1"],
        ["96/02/10", "架空の提携サービス", "50", "0", "50", "1,350", "0", "0"],
        ["96/02/10", "架空の提携サービス", "50", "0", "50", "1,400", "0", "0"],
      ],
    });
    expect(await sweep(env)).toMatchObject({ parsed: 3, error: 0 });
    await identitySweep(env.DB, resolveIdentity, 40);
    const reader = createD1ObservationReader(env.DB);
    const rows = await reader.listTransactions({ source: "jal", offset: 0 });
    expect(rows.map((row) => [row.as_of, row.status, row.amount_text]).toSorted()).toEqual([
      ["2096-02-03", "reported-increase", "300"],
      ["2096-02-10", "reported-increase", "50"],
      ["2096-02-10", "reported-increase", "50"],
    ]);
    expect(
      db.query("SELECT count(*) AS n FROM source_accounts WHERE source_id='jal'").get(),
    ).toEqual({ n: 1 });
    expect(
      await reader.listLatestBalances({ source: "jal", offset: 0, limit: PAGE_LIMIT }),
    ).toEqual([]);
    expect(await promoteRewardClaims(env.DB)).toMatchObject({ promoted: 0 });
  } finally {
    db.close();
    read.sqlite.close();
  }
});

test("a collector run registers under jal and publishes, and a failed one keeps its code", async () => {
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
    const register = async (
      runId: string,
      result: Parameters<typeof jalMileageBankRunPlan>[0]["result"],
      activity: Parameters<typeof jalMileageBankRunPlan>[0]["activity"] = [],
    ) => {
      const plan = await jalMileageBankRunPlan({
        runId,
        version: "jal-mileage-bank-collector-v1",
        startedAt: "2023-12-31T15:00:00.000Z",
        completedAt: "2023-12-31T15:00:20.000Z",
        result,
        activity,
        closeFailed: false,
      });
      expect((await persistRun(env.EVIDENCE, plan)).outcome).not.toBe("conflict");
      return registerCollectionRun(env, { source: "jal-mileage-bank", runId });
    };
    const february = splitActivity(jmbActivityTable()).get("2096-02")!;
    expect(
      await register("jmb-first", capture(jmbFixture()), [
        { month: "2096-02", body: february },
        { month: "2096-01", error: "activity-unavailable" },
      ]),
    ).toMatchObject({ outcome: "registered", artifacts: 2 });
    // The failed month costs neither the balance nor the other month.
    expect(await sweep(env)).toMatchObject({ parsed: 2, error: 0 });
    expect(
      await createD1ObservationReader(env.DB).listTransactions({ source: "jal", offset: 0 }),
    ).toHaveLength(3);
    const latest = () =>
      createD1ObservationReader(env.DB).listLatestBalances({
        source: "jal",
        offset: 0,
        limit: PAGE_LIMIT,
      });
    const balances = await latest();
    expect(balances.map((row) => row.metric)).toEqual(["displayed_jmb_valid_miles"]);
    expect(await register("jmb-code", { error: "verification-required" })).toMatchObject({
      outcome: "blocked",
      code: "provider_run_failed",
    });
    expect(await latest()).toEqual(balances);
    expect(
      db
        .query(
          "SELECT provider_outcome,provider_failure_code FROM collection_runs WHERE run_id='jmb-code'",
        )
        .get(),
    ).toEqual({ provider_outcome: "failed", provider_failure_code: "verification-required" });
  } finally {
    db.close();
    read.sqlite.close();
  }
}, 60_000);
