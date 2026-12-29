// The two parsers consume the same sealed artifact. Transaction history is
// deliberately incomplete, even when portfolio membership is exact.
import { afterAll, expect, test } from "bun:test";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket.ts";
import { resolveIdentity } from "../../../packages/identity/src/index.ts";
import { BALANCE_PROJECTION_RELEASE } from "../../../packages/read-model/src/index.ts";
import { coreDatabase, sqliteD1 } from "../../../packages/storage-d1/test/sqlite.ts";
import { createSqliteReadDatabase } from "../../../packages/storage-d1/test/sqlite-read-database.ts";
import { snapshot } from "../../collector-st-george/test/fixture.ts";
import { captureFixedInput, runBalanceProjection } from "../src/balance-projection-job.ts";
import { identitySweep } from "../src/identity-store.ts";
import { sweep } from "../src/worker.ts";
import { seedArtifact } from "./harness.ts";

const db = coreDatabase();
const read = createSqliteReadDatabase();
afterAll(() => {
  db.close();
  read.sqlite.close();
});

test("St.George transaction history does not age the same snapshot's two balance metrics", async () => {
  const storage = sqliteD1(db);
  const objects = new FakeR2Bucket();
  const env = {
    DB: storage,
    EVIDENCE: objects,
    DATA: objects,
    READ: read.d1,
    BALANCE_PROJECTION_ENABLED: "1",
  } as unknown as Env;
  await seedArtifact(env, 1, "st-george", "account-snapshot", "account-snapshot.json", snapshot());
  expect(await sweep(env)).toMatchObject({ parsed: 2, error: 0 });
  await identitySweep(env.DB, resolveIdentity, 40);
  expect(
    db
      .query(`SELECT p.parser_name, c.mode, c.completeness
      FROM published_parse_runs p JOIN parse_coverage_claims c USING(parse_run_id)
      ORDER BY p.parse_run_id`)
      .all(),
  ).toEqual([
    { parser_name: "st-george-balances", mode: "complete-container", completeness: "complete" },
    { parser_name: "st-george-transactions", mode: "evidence-only", completeness: "partial" },
  ]);
  const result = await captureFixedInput(storage);
  if (!result.ok) throw new Error(result.code);
  const { candidates } = result.captured.input.content;
  expect(candidates.map((c) => c.metric).sort()).toEqual(["account_balance", "available_balance"]);
  for (const candidate of candidates) {
    expect(candidate.coverage.completeness).toBe("complete");
    expect(candidate.freshness).toEqual({ state: "current", reasonCode: null });
  }
  expect(result.captured.input.content.manifest.projectionRelease).toBe(BALANCE_PROJECTION_RELEASE);
  const published = await runBalanceProjection(env);
  expect(published.status).toBe("complete");
  expect(
    read.sqlite
      .query(`SELECT metric, freshness, freshness_reason FROM current_balance_projection
      WHERE snapshot_id=? ORDER BY metric`)
      .all(published.snapshotId!),
  ).toEqual([
    { metric: "account_balance", freshness: "current", freshness_reason: null },
    { metric: "available_balance", freshness: "current", freshness_reason: null },
  ]);
  expect(await runBalanceProjection(env)).toMatchObject({
    status: "unchanged",
    snapshotId: published.snapshotId,
  });
});
