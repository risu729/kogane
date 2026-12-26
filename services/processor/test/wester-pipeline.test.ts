// The first test starts at a sealed run. The second registers a run written by
// the collector under the real ingest bootstrap. No provider is contacted.
import { afterAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket.ts";
import { persistRun } from "../../../packages/collection/src/writer.ts";
import { resolveIdentity } from "../../../packages/identity/src/index.ts";
import {
  westerFixture,
  westerHistoryMonth,
} from "../../../packages/parsers/test/wester-fixture.ts";
import { createD1ObservationReader, PAGE_LIMIT } from "../../../packages/read-model/src/index.ts";
import {
  coreDatabase,
  fullCoreDatabase,
  sqliteD1,
} from "../../../packages/storage-d1/test/sqlite.ts";
import { createSqliteReadDatabase } from "../../../packages/storage-d1/test/sqlite-read-database.ts";
import { identitySweep } from "../src/identity-store.ts";
import { promoteRewardClaims } from "../src/reward-claims-job.ts";
import { captureRewardInput } from "../src/reward-read-projection.ts";
import { sweep } from "../src/worker.ts";
import { capture } from "../../collector-wester-points/src/collection.ts";
import { captureMonth } from "../../collector-wester-points/src/history.ts";
import { westerPointsRunPlan } from "../../collector-wester-points/src/storage.ts";
import { registerCollectionRun } from "../src/collection/index.ts";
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

test("WESTER publishes one member snapshot with exact dated parts and rejects a later incomplete split", async () => {
  const source = "wester";
  const sample = westerFixture();
  const seed = (id: number, payload: typeof sample) =>
    seedUnitRun(env, {
      id,
      source,
      dataset: "points-balance",
      runOutcome: "success",
      fetchedAtMs: Date.parse("2096-03-01T00:00:00.000Z") + id * 1000,
      units: [
        {
          id: id * 10,
          key: "points-balance",
          outcome: "success",
          artifacts: [{ id, key: "points-balance.json", payload }],
        },
      ],
    });
  await seed(820, sample);
  expect(await sweep(env)).toMatchObject({ parsed: 1, error: 0 });
  // The dated rows are the basic points; the total and the zero are not added.
  expect(await promoteRewardClaims(env.DB)).toMatchObject({ scanned: 1, promoted: 2, skipped: 0 });
  const buckets = [
    ["row-1", "480", "2096-03-31"],
    ["row-2", "720", "2097-03-31"],
  ].map(([row, quantity, value]) => ({
    program_id: "program:wester",
    holding_ref: "program:wester:member",
    bucket_ref: `program:wester:wester:member:points:basic:${row}`,
    unit_ref: "points:wester",
    bucket_kind: "regular",
    quantity_coefficient: quantity,
    observed_expiry_json: JSON.stringify({
      kind: "local-date",
      value,
      zone: "Asia/Tokyo",
      basis: "provider",
    }),
  }));
  const claims = () =>
    db
      .query(
        `SELECT program_id,holding_ref,bucket_ref,unit_ref,bucket_kind,quantity_coefficient,observed_expiry_json
         FROM reward_bucket_claims_v2 ORDER BY id`,
      )
      .all();
  expect(claims()).toEqual(buckets);
  await identitySweep(env.DB, resolveIdentity, 40);
  expect(
    db.query("SELECT count(*) AS n FROM source_accounts WHERE source_id='wester'").get(),
  ).toEqual({ n: 1 });
  const reader = createD1ObservationReader(env.DB);
  const latest = () => reader.listLatestBalances({ source, offset: 0, limit: PAGE_LIMIT });
  const first = await latest();
  expect(first.map((row) => row.metric).sort()).toEqual([
    "displayed_wester_basic",
    "displayed_wester_limited",
    "displayed_wester_total",
  ]);
  expect(
    db
      .query(
        "SELECT amount_text,amount_minor,json_extract(extra_json,'$._kogane.validThroughRows[0].validThrough') AS through_day,json_extract(extra_json,'$._kogane.validThroughRows[0].quantity') AS dated_points FROM balance_observations WHERE metric='displayed_wester_basic'",
      )
      .get(),
  ).toEqual({
    amount_text: "1200",
    amount_minor: null,
    through_day: "2096-03-31",
    dated_points: "480",
  });
  await seed(821, { ...sample, sections: sample.sections.slice(0, 2) });
  expect(await sweep(env)).toMatchObject({ parsed: 0, error: 1 });
  expect(
    db
      .query(
        "SELECT fetch_artifact_id,parser_name FROM published_parse_runs ORDER BY fetch_artifact_id",
      )
      .all(),
  ).toEqual([{ fetch_artifact_id: 820, parser_name: "wester-points-balance" }]);
  expect(await latest()).toEqual(first);
  expect(await reader.listTransactions({ source, offset: 0 })).toHaveLength(0);
  expect(await promoteRewardClaims(env.DB)).toMatchObject({ scanned: 0, promoted: 0 });
  // The next good capture replaces each row's bucket, also when its day moved
  // or is one the job cannot read. The list of every programme goes on.
  const next = westerFixture();
  next.sections[1]!.rows[1] = ["2097/03/31 までの有効ポイント", "720ポイント"];
  next.sections[1]!.rows[2] = ["9999/12/31 までの有効ポイント", "480ポイント"];
  await seed(822, next);
  expect(await sweep(env)).toMatchObject({ parsed: 1, error: 0 });
  expect(await promoteRewardClaims(env.DB)).toMatchObject({ scanned: 1, promoted: 2 });
  const input = await captureRewardInput(env.DB);
  if (!input.ok) throw new Error(input.code);
  expect(
    input.captured.input.content.buckets.map((row) => [
      row.bucket_ref,
      row.quantity_coefficient,
      JSON.parse(row.observed_expiry_json!),
    ]),
  ).toEqual([
    [buckets[0]!.bucket_ref, "720", expect.objectContaining({ value: "2097-03-31" })],
    [buckets[1]!.bucket_ref, "480", { kind: "unknown", reasonCode: "provider_expiry_unparsed" }],
  ]);
});

test("a collector run registers under wester and publishes, and a failed one keeps its code", async () => {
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
      result: Parameters<typeof westerPointsRunPlan>[0]["result"],
      day: string,
      history: Parameters<typeof westerPointsRunPlan>[0]["history"] = [],
    ) => {
      const plan = await westerPointsRunPlan({
        runId,
        version: "wester-points-collector-v1",
        startedAt: `${day}T15:00:00.000Z`,
        completedAt: `${day}T15:00:20.000Z`,
        result,
        history,
        closeFailed: false,
      });
      expect((await persistRun(env.EVIDENCE, plan)).outcome).not.toBe("conflict");
      return registerCollectionRun(env, { source: "wester-points", runId });
    };
    expect(
      await register("wester-first", { body: capture(westerFixture()) }, "2023-12-30"),
    ).toMatchObject({
      outcome: "registered",
      artifacts: 1,
    });
    expect(await sweep(env)).toMatchObject({ parsed: 1, error: 0 });
    expect(
      db
        .query(`SELECT p.parser_name,r.source_id FROM published_parse_runs p
           JOIN fetch_artifacts a ON a.id=p.fetch_artifact_id
           JOIN fetch_runs r ON r.id=a.fetch_run_id`)
        .all(),
    ).toEqual([{ parser_name: "wester-points-balance", source_id: "wester" }]);
    await promoteRewardClaims(env.DB);
    const reader = createD1ObservationReader(env.DB);
    const latest = () =>
      reader.listLatestBalances({ source: "wester", offset: 0, limit: PAGE_LIMIT });
    expect(await latest()).toHaveLength(3);
    const usage = () =>
      db.query("SELECT source_id,check_name,scope,answer FROM usage_check_state").all();
    expect(usage()).toEqual([
      { source_id: "wester", check_name: "limited-points", scope: "", answer: "unused" },
    ]);
    // One month fails beside a complete balance and another month. The rows of a
    // month captured again replace the earlier ones, unless the month is empty.
    const february = westerHistoryMonth();
    const months = (rows: string[][]): Parameters<typeof register>[3] => [
      { month: "2096-03", error: "history-paged" },
      { month: "2096-02", body: captureMonth("2096-02", rows) },
    ];
    const listed = async () =>
      (await reader.listTransactions({ source: "wester", offset: 0 })).map((row) => [
        row.as_of,
        row.status,
        row.amount_text,
      ]);
    const balance = { body: capture(westerFixture()) };
    const again = [february.rows[0]!, february.rows[1]!];
    for (const [runId, day, rows, expected] of [
      ["wester-months", "2023-12-30", february.rows, 3],
      ["wester-revised", "2023-12-31", again, 2],
      ["wester-empty", "2024-01-01", [], 2],
    ] as const) {
      expect(await register(runId, balance, day, months(rows as string[][]))).toMatchObject({
        outcome: "registered",
        artifacts: 2,
      });
      expect(await sweep(env)).toMatchObject({ parsed: 2, error: 0 });
      expect(await listed()).toHaveLength(expected);
      // The expiry list follows the balance, although one month failed.
      expect(await promoteRewardClaims(env.DB)).toMatchObject({ promoted: 2, skipped: 0 });
      expect(
        db.query("SELECT max(observed_at) AS newest FROM reward_bucket_claims_v2").get(),
      ).toEqual({ newest: expect.stringContaining(day) });
    }
    expect((await listed()).sort()).toEqual([
      ["2096-02-10", "reported-increase", "120"],
      ["2096-02-20", "reported-decrease", "-300"],
    ]);
    await identitySweep(env.DB, resolveIdentity, 40);
    expect(
      db.query("SELECT count(*) AS n FROM source_accounts WHERE source_id='wester'").get(),
    ).toEqual({ n: 1 });
    const kept = await latest();
    expect(kept).toHaveLength(3);
    // A first campaign point: nothing is parsed, the last balance stays, and the
    // run says why in the column the collection-quality read shows.
    expect(
      await register("wester-limited", { error: "limited-points" }, "2024-01-02"),
    ).toMatchObject({
      outcome: "blocked",
      code: "provider_run_failed",
    });
    expect(await latest()).toEqual(kept);
    expect(
      db
        .query(
          "SELECT provider_outcome,provider_failure_code FROM collection_runs WHERE run_id='wester-limited'",
        )
        .get(),
    ).toEqual({ provider_outcome: "failed", provider_failure_code: "limited-points" });
    expect(usage()).toEqual([
      { source_id: "wester", check_name: "limited-points", scope: "", answer: "in_use" },
    ]);
  } finally {
    db.close();
    read.sqlite.close();
  }
}, 60_000);
