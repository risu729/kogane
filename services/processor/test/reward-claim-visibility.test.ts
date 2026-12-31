// A run can be excluded after promotion. Its published parse and append-only
// claims remain, but neither the live reader nor the next READ build may use them.
import { expect, test } from "bun:test";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket.ts";
import { pontaFixture } from "../../../packages/parsers/test/ponta-fixture.ts";
import { yodobashiFixture } from "../../../packages/parsers/test/yodobashi-fixture.ts";
import {
  createD1ObservationReader,
  currentRewardBucketsSql,
  PAGE_LIMIT,
  REWARD_READ_RELEASE,
} from "../../../packages/read-model/src/index.ts";
import { coreDatabase, sqliteD1 } from "../../../packages/storage-d1/test/sqlite.ts";
import { createSqliteReadDatabase } from "../../../packages/storage-d1/test/sqlite-read-database.ts";
import { promoteRewardClaims } from "../src/reward-claims-job.ts";
import { runRewardReadProjection } from "../src/reward-read-projection.ts";
import { sweep } from "../src/worker.ts";
import { seedUnitRun } from "./harness.ts";

test("excluding a promoted run reveals the previous visible claim or removes the slot", async () => {
  const db = coreDatabase();
  const read = createSqliteReadDatabase();
  const objects = new FakeR2Bucket();
  const env = {
    DB: sqliteD1(db),
    DATA: objects,
    EVIDENCE: objects,
    READ: read.d1,
    REWARD_CLAIMS_ENABLED: "true",
    REWARD_READ_PROJECTION_ENABLED: "true",
  } as unknown as Env;
  try {
    for (const [day, amount] of [
      [1, "1200"],
      [2, "1550"],
    ] as const) {
      const ponta = pontaFixture();
      ponta.detail.amount = amount + "ポイント";
      ponta.summary.amount = ponta.detail.amount;
      for (const [source, id, payload] of [
        ["yodobashi", 800 + day, { ...yodobashiFixture(), amount }],
        ["ponta", 900 + day, ponta],
      ] as const)
        await seedUnitRun(env, {
          id,
          source,
          dataset: "balance",
          runOutcome: "success",
          fetchedAtMs: Date.UTC(2096, 2, day),
          units: [
            {
              id: id * 10,
              key: "balance",
              outcome: "success",
              artifacts: [{ id, key: "balance.json", payload }],
            },
          ],
        });
      expect(await sweep(env)).toMatchObject({ parsed: 2, error: 0 });
      expect(await promoteRewardClaims(env.DB)).toMatchObject({ promoted: 2 });
    }

    const reader = createD1ObservationReader(env.DB);
    const hide = db.query(
      "INSERT INTO fetch_run_annotations(fetch_run_id,annotation_kind) VALUES(?,'exclude_from_financial_views')",
    );
    const buckets = db.query<
      { program_id: string; quantity_coefficient: string },
      [string, string | null, number]
    >(currentRewardBucketsSql());
    const build = () =>
      runRewardReadProjection(
        env,
        objects as unknown as Parameters<typeof runRewardReadProjection>[1],
        {
          now: () => "2096-03-03T00:00:00.000Z",
        },
      );
    const check = async (expected: [source: string, amount: string][]) => {
      const balances = await reader.listLatestBalances({ offset: 0, limit: PAGE_LIMIT });
      expect(balances.map((row) => [row.source_id, row.amount_text])).toEqual(expected);
      const claims = expected.map(([source, amount]) => ["program:" + source, amount]);
      for (const filter of [null, "program:ponta", "program:yodobashi"]) {
        const rows = buckets.all(REWARD_READ_RELEASE, filter, 0);
        expect(rows.map((row) => [row.program_id, row.quantity_coefficient])).toEqual(
          claims.filter(([program]) => filter === null || program === filter),
        );
      }
      const result = await build();
      expect(result.active).toBe(true);
      expect(
        read.sqlite
          .query("SELECT policy_release FROM reward_expiry_snapshots WHERE snapshot_id=?")
          .get(result.snapshotId!),
      ).toEqual({ policy_release: "reward-projection-v9" });
      const estimates = read.sqlite
        .query<{ program_id: string; amount_coefficient: string }, [string]>(
          `SELECT program_id, amount_coefficient FROM reward_expiry_estimates_v2
           WHERE snapshot_id=? ORDER BY program_id`,
        )
        .all(result.snapshotId!);
      expect(estimates.map((row) => [row.program_id, row.amount_coefficient])).toEqual(claims);
      expect(await build()).toMatchObject({ status: "unchanged", snapshotId: result.snapshotId });
    };

    await check([
      ["ponta", "1550"],
      ["yodobashi", "1550"],
    ]);
    hide.run(802);
    await check([
      ["ponta", "1550"],
      ["yodobashi", "1200"],
    ]);
    hide.run(801);
    await check([["ponta", "1550"]]);
    hide.run(902);
    await check([["ponta", "1200"]]);
    hide.run(901);
    await check([]);
    expect(db.query("SELECT count(*) AS n FROM published_parse_runs").get()).toEqual({ n: 4 });
    expect(db.query("SELECT count(*) AS n FROM reward_bucket_claims_v2").get()).toEqual({ n: 4 });
  } finally {
    db.close();
    read.sqlite.close();
  }
});
