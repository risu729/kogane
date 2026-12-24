// The first case starts at a sealed run and checks the reader alone. The
// second registers what the collector writes through the shared-R2 grants.
import { afterAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { persistRun } from "../../../packages/collection/src/writer.ts";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket.ts";
import { resolveIdentity } from "../../../packages/identity/src/index.ts";
import { yodobashiFixture } from "../../../packages/parsers/test/yodobashi-fixture.ts";
import { createD1ObservationReader, PAGE_LIMIT } from "../../../packages/read-model/src/index.ts";
import {
  coreDatabase,
  fullCoreDatabase,
  sqliteD1,
} from "../../../packages/storage-d1/test/sqlite.ts";
import { createSqliteReadDatabase } from "../../../packages/storage-d1/test/sqlite-read-database.ts";
import { type Balance, capture, type History } from "../../collector-yodobashi/src/collection.ts";
import { yodobashiRunPlan } from "../../collector-yodobashi/src/storage.ts";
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

test("only a complete dated inquiry publishes one member balance", async () => {
  const source = "yodobashi";
  const sample = yodobashiFixture();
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
    db.query("SELECT count(*) AS n FROM source_accounts WHERE source_id='yodobashi'").get(),
  ).toEqual({ n: 1 });
  const reader = createD1ObservationReader(env.DB);
  const latest = () => reader.listLatestBalances({ source, offset: 0, limit: PAGE_LIMIT });
  const first = await latest();
  expect(first.map((row) => row.metric)).toEqual(["displayed_yodobashi_gold_points"]);
  expect(
    db
      .query(
        "SELECT amount_text, amount_minor, json_extract(extra_json,'$._kogane.validThrough') AS valid_through FROM balance_observations",
      )
      .all(),
  ).toEqual([{ amount_text: "1200", amount_minor: null, valid_through: "2096-04-30" }]);
  // A later copy of the bare total must leave the dated inquiry in place.
  await seed(821, { ...sample, amount: "300", through: "", validity: "" });
  expect(await sweep(env)).toMatchObject({ parsed: 0, error: 1 });
  expect(
    db
      .query(
        "SELECT fetch_artifact_id,parser_name FROM published_parse_runs ORDER BY fetch_artifact_id",
      )
      .all(),
  ).toEqual([{ fetch_artifact_id: 820, parser_name: "yodobashi-balance" }]);
  expect(await latest()).toEqual(first);
  expect(await reader.listTransactions({ source, offset: 0 })).toHaveLength(0);
});

test("a collected balance becomes one reward holding with its displayed expiry", async () => {
  const collected = fullCoreDatabase();
  const readDatabase = createSqliteReadDatabase();
  try {
    collected.exec(
      readFileSync(new URL("../../../infra/bootstrap/ingest-clients.sql", import.meta.url), "utf8"),
    );
    const bucket = new FakeR2Bucket();
    const shared = {
      DB: sqliteD1(collected),
      READ: readDatabase.d1,
      EVIDENCE: bucket,
      DATA: bucket,
      SHARED_R2_INGEST_ENABLED: "true",
      COLLECTION_INGEST_CLIENT: "processor-shared-r2",
    } as unknown as Env;
    const publish = async (runId: string, balance: Balance, history: History) => {
      const plan = await yodobashiRunPlan({
        runId,
        version: "yodobashi-collector-v1",
        startedAt: "2023-12-31T15:00:00.000Z",
        completedAt: "2023-12-31T15:00:12.000Z",
        balance,
        history,
        closeFailed: false,
      });
      expect((await persistRun(shared.EVIDENCE, plan)).outcome).not.toBe("conflict");
      return registerCollectionRun(shared, { source: "yodobashi", runId });
    };
    // Activity nothing collects is reported beside the balance, not instead of it.
    expect(
      await publish("yodobashi-first", { body: capture(yodobashiFixture()) }, "activity"),
    ).toMatchObject({ outcome: "registered", artifacts: 1 });
    expect(await sweep(shared)).toMatchObject({ parsed: 1, error: 0 });
    expect(await promoteRewardClaims(shared.DB)).toMatchObject({ promoted: 1, skipped: 0 });
    // A refused sign-in is not registered at all and replaces nothing.
    expect(
      await publish("yodobashi-second", { error: "verification-required" }, "not-attempted"),
    ).toMatchObject({ outcome: "blocked", code: "provider_run_failed" });
    expect(await sweep(shared)).toMatchObject({ parsed: 0, error: 0 });
    expect(await promoteRewardClaims(shared.DB)).toMatchObject({ promoted: 0 });
    expect(
      collected
        .query(
          `SELECT program_id,holding_ref,unit_ref,bucket_kind,quantity_coefficient,observed_expiry_json
           FROM reward_bucket_claims_v2`,
        )
        .all(),
    ).toEqual([
      {
        program_id: "program:yodobashi",
        holding_ref: "program:yodobashi:member",
        unit_ref: "points:yodobashi",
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
  } finally {
    collected.close();
    readDatabase.sqlite.close();
  }
});
