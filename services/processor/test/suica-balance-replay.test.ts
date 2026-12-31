// The PC history ends yesterday. Two retained captures both include the
// same day, and the newer one reports one more payment on that day.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket.ts";
import { resolveIdentity } from "../../../packages/identity/src/index.ts";
import {
  createD1ObservationReader,
  currentRewardBucketsSql,
  PAGE_LIMIT,
  REWARD_PROJECTION_RELEASE,
  REWARD_READ_RELEASE,
} from "../../../packages/read-model/src/index.ts";
import { coreDatabase, sqliteD1 } from "../../../packages/storage-d1/test/sqlite.ts";
import { createSqliteReadDatabase } from "../../../packages/storage-d1/test/sqlite-read-database.ts";
import { runBalanceProjection } from "../src/balance-projection-job.ts";
import { identitySweep } from "../src/identity-store.ts";
import { promoteRewardClaims } from "../src/reward-claims-job.ts";
import { runRewardReadProjection } from "../src/reward-read-projection.ts";
import { sweep } from "../src/worker.ts";
import { seedArtifact } from "./harness.ts";

const source = "mobile-suica";
const program = "program:mobile-suica-sf";
const original = JSON.parse(
  readFileSync(
    new URL(
      "../../../tests/fixtures/observation-pipeline/mobile-suica-parser-boundaries/sf-history.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const latest = {
  ...original,
  transactionCount: 4,
  rows: [
    { ...original.rows[0], amount: -100, amountText: "-100", balance: 2480, balanceText: "2,480" },
    ...original.rows,
  ],
};

// A later capture reporting only older dates cannot move the last posted
// day back. The two heads within the last day still need capture order.
const earlierDays = { ...original, transactionCount: 2, rows: original.rows.slice(1) };
const captures = [original, latest, earlierDays];
for (const order of [
  [1, 2],
  [2, 1],
  [1, 2, 3],
  [1, 3, 2],
  [2, 1, 3],
  [2, 3, 1],
  [3, 1, 2],
  [3, 2, 1],
]) {
  test(`Suica keeps the last posted balance in capture order ${order.join(", ")}`, async () => {
    const db = coreDatabase();
    const read = createSqliteReadDatabase();
    const objects = new FakeR2Bucket();
    const env = {
      DB: sqliteD1(db),
      DATA: objects,
      EVIDENCE: objects,
      READ: read.d1,
      BALANCE_PROJECTION_ENABLED: "1",
      REWARD_CLAIMS_ENABLED: "true",
      REWARD_READ_PROJECTION_ENABLED: "true",
    } as unknown as Env;
    try {
      const reader = createD1ObservationReader(env.DB);
      const balances = async () =>
        (await reader.listLatestBalances({ source, offset: 0, limit: PAGE_LIMIT })).map(
          (row) => row.amount_text,
        );
      const currentBuckets = () =>
        db
          .query<{ quantity_coefficient: string }, [string, string, number]>(
            currentRewardBucketsSql(),
          )
          .all(REWARD_READ_RELEASE, program, 0)
          .map((row) => row.quantity_coefficient);
      const seen = new Set<number>();
      for (const [index, hour] of order.entries()) {
        const payload = captures[hour - 1];
        await seedArtifact(
          env,
          index + 1,
          source,
          "sf-history",
          "sf-history.json",
          payload,
          true,
          Date.UTC(2026, 7, 30, hour),
        );
        expect(await sweep(env)).toMatchObject({ parsed: 1, error: 0 });
        await identitySweep(env.DB, resolveIdentity, 40);
        expect(await promoteRewardClaims(env.DB)).toMatchObject({
          promoted: payload.transactionCount,
        });
        // Sum movements from the known opening balance. The three
        // overlapping histories witness a charge and up to two payments.
        seen.add(hour);
        const activity = [1000n];
        if (seen.has(1) || seen.has(2)) activity.push(-420n);
        if (seen.has(2)) activity.push(-100n);
        const expected = String(activity.reduce((total, amount) => total + amount, 2000n));
        const rows = await reader.listTransactions({ source, offset: 0 });
        expect(rows.map((row) => row.amount_text).sort()).toEqual(activity.map(String).sort());
        expect(await balances()).toEqual([expected]);
        expect(currentBuckets()).toEqual([expected]);
      }
      const balance = await runBalanceProjection(env);
      const projectRewards = () =>
        runRewardReadProjection(
          env,
          objects as unknown as Parameters<typeof runRewardReadProjection>[1],
          { now: () => "2026-08-30T04:00:00.000Z" },
        );
      const reward = await projectRewards();
      expect(balance.active).toBe(true);
      expect(reward.status).toBe("complete");
      const stored = read.sqlite
        .query(
          `SELECT b.amount_text, b.fetch_artifact_id, s.projection_release
           FROM current_balance_projection b JOIN balance_read_snapshots s USING(snapshot_id)
           WHERE b.snapshot_id=? AND b.metric='sf_balance_after_transaction'`,
        )
        .all(balance.snapshotId!);
      const estimates = read.sqlite
        .query(
          `SELECT e.amount_coefficient, s.policy_release
           FROM reward_expiry_estimates_v2 e JOIN reward_expiry_snapshots s USING(snapshot_id)
           WHERE e.snapshot_id=? AND e.program_id=?`,
        )
        .all(reward.snapshotId!, program);
      expect({ stored, estimates }).toEqual({
        stored: [
          {
            amount_text: "2480",
            fetch_artifact_id: order.indexOf(2) + 1,
            projection_release: "balance-projection-v5",
          },
        ],
        estimates: [{ amount_coefficient: "2480", policy_release: REWARD_PROJECTION_RELEASE }],
      });
      expect(await runBalanceProjection(env)).toMatchObject({
        status: "unchanged",
        snapshotId: balance.snapshotId,
      });
      expect(await projectRewards()).toMatchObject({
        status: "unchanged",
        snapshotId: reward.snapshotId,
      });
      // Both captures still have a published claim for the same day. A
      // capture excluded after promotion cannot win the tie.
      const hide = db.query(
        "INSERT INTO fetch_run_annotations(fetch_run_id,annotation_kind) VALUES(?,'exclude_from_financial_views')",
      );
      hide.run(order.indexOf(2) + 1);
      expect(currentBuckets()).toEqual(["2580"]);
      expect(await balances()).toEqual(["2580"]);
      // Once neither run of that day is visible, choose a new day before
      // breaking ties. The third history stops after the charge.
      hide.run(order.indexOf(1) + 1);
      const remaining = order.includes(3) ? ["3000"] : [];
      expect(currentBuckets()).toEqual(remaining);
      expect(await balances()).toEqual(remaining);
    } finally {
      db.close();
      read.sqlite.close();
    }
  });
}
