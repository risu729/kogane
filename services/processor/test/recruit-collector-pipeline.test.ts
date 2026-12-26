// Both Recruit ID connections from the collector's own terminal to READ, on the
// full CORE and READ schemas and the real shared-R2 registration grants. The
// balances' identities and reward claims are in recruit-point-pipeline.test.ts
// and ponta-pipeline.test.ts.
import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket.ts";
import { createD1ObservationReader, PAGE_LIMIT } from "../../../packages/read-model/src/index.ts";
import { fullCoreDatabase, sqliteD1 } from "../../../packages/storage-d1/test/sqlite.ts";
import { rewardProviderEvidence } from "../../../packages/storage-d1/src/read/reward-provider-expiry.ts";
import { createSqliteReadDatabase } from "../../../packages/storage-d1/test/sqlite-read-database.ts";
import { capture, type Failure } from "../../collector-recruit/src/collection.ts";
import type { Source } from "../../collector-recruit/src/inquiry.ts";
import { persistRecruitRun } from "../../collector-recruit/src/storage.ts";
import { sample } from "../../collector-recruit/test/markup.ts";
import { registerCollectionRun } from "../src/collection/index.ts";
import { promoteRewardClaims } from "../src/reward-claims-job.ts";
import { runRewardReadProjection } from "../src/reward-read-projection.ts";
import { sweep } from "../src/worker.ts";

let env: Env;
let db: ReturnType<typeof fullCoreDatabase>;
let read: ReturnType<typeof createSqliteReadDatabase>;
// Build the shared migrated image once, outside the per-case budget.
beforeAll(() => {
  fullCoreDatabase().close();
}, 60_000);

beforeEach(() => {
  db = fullCoreDatabase();
  db.exec(
    readFileSync(new URL("../../../infra/bootstrap/ingest-clients.sql", import.meta.url), "utf8"),
  );
  read = createSqliteReadDatabase();
  const bucket = new FakeR2Bucket();
  env = {
    DB: sqliteD1(db),
    READ: read.d1,
    EVIDENCE: bucket,
    DATA: bucket,
    SHARED_R2_INGEST_ENABLED: "true",
    COLLECTION_INGEST_CLIENT: "processor-shared-r2",
  } as unknown as Env;
});
afterEach(() => {
  db.close();
  read.sqlite.close();
});

async function register(source: Source, runId: string, day: number, error?: Failure) {
  const saved = await persistRecruitRun(env.EVIDENCE, {
    source,
    runId,
    version: "recruit-collector-v1",
    startedAt: `2024-01-0${day}T22:50:00.000Z`,
    completedAt: `2024-01-0${day}T22:50:30.000Z`,
    closeFailed: false,
    ...(error ? { error } : { body: capture(source, sample(source)) }),
  });
  expect(saved.outcome).not.toBe("conflict");
  expect(await registerCollectionRun(env, { source, runId })).toMatchObject(
    error
      ? { outcome: "blocked", code: "provider_run_failed" }
      : { outcome: "registered", artifacts: 1 },
  );
}
const latest = (source: Source) =>
  createD1ObservationReader(env.DB).listLatestBalances({ source, offset: 0, limit: PAGE_LIMIT });

test("each connection's run publishes its own source only", async () => {
  await register("recruit-point", "recruit-first", 1);
  await register("ponta", "ponta-first", 1);
  expect(await sweep(env)).toMatchObject({ parsed: 2, error: 0 });
  expect(
    db
      .query("SELECT parser_name,parser_version FROM published_parse_runs ORDER BY parser_name")
      .all(),
  ).toEqual([
    { parser_name: "ponta-balance", parser_version: "1.0.0" },
    { parser_name: "recruit-point-balances", parser_version: "1.0.0" },
  ]);
  expect(await latest("recruit-point")).toHaveLength(6);
  expect(await latest("ponta")).toHaveLength(1);
  expect(await promoteRewardClaims(env.DB)).toMatchObject({ promoted: 7, skipped: 0 });
  const built = await runRewardReadProjection(
    { ...env, REWARD_READ_PROJECTION_ENABLED: "true" } as unknown as Env,
    env.DATA,
    { now: () => "2024-01-02T00:00:00.000Z" },
  );
  expect(built).toMatchObject({ status: "complete", active: true });
  // Ponta's day dates its whole balance.
  expect(
    read.sqlite
      .query(
        "SELECT holding_ref,expires_on FROM reward_expiry_estimates_v2 WHERE program_id='program:ponta'",
      )
      .all(),
  ).toEqual([{ holding_ref: "program:ponta:member", expires_on: "2096-04-30" }]);
  // A Recruit site's day dates a part of an unknown size.
  const { sections } = await rewardProviderEvidence(env.READ, built.snapshotId!);
  expect(
    sections.flatMap((section) =>
      section.displays.map((display) => [display.expires, display.quantity.value.status]),
    ),
  ).toEqual(
    ["2099-08-31", "2099-08-24", "2099-10-01"].map((value) => [
      { kind: "local-date", value, zone: "Asia/Tokyo", basis: "provider" },
      "missing",
    ]),
  );
});

test("a failed run adds nothing and leaves the last balances in place", async () => {
  await register("recruit-point", "recruit-first", 1);
  await register("ponta", "ponta-first", 1);
  await sweep(env);
  const before = [await latest("recruit-point"), await latest("ponta")];
  await register("recruit-point", "recruit-second", 2, "unlisted-balance");
  await register("ponta", "ponta-second", 2, "verification-required");
  expect(await sweep(env)).toMatchObject({ parsed: 0, error: 0 });
  expect([await latest("recruit-point"), await latest("ponta")]).toEqual(before);
});
