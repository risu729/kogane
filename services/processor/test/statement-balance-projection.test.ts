import { expect, test } from "bun:test";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket.ts";
import { resolveIdentity } from "../../../packages/identity/src/index.ts";
import { BALANCE_PROJECTION_RELEASE } from "../../../packages/read-model/src/index.ts";
import { vpassHeader } from "../../../packages/read-model/test/card-statement-history.ts";
import { webPayload } from "../../../packages/read-model/test/card-usage-fixture.ts";
import { coreDatabase, sqliteD1 } from "../../../packages/storage-d1/test/sqlite.ts";
import { createSqliteReadDatabase } from "../../../packages/storage-d1/test/sqlite-read-database.ts";
import { runBalanceProjection } from "../src/balance-projection-job.ts";
import { identitySweep } from "../src/identity-store.ts";
import { sweep } from "../src/worker.ts";
import { seedUnitRun } from "./harness.ts";

test("READ keeps the corrected Vpass bill when the original arrives later", async () => {
  const db = coreDatabase();
  const read = createSqliteReadDatabase();
  const objects = new FakeR2Bucket();
  const env = {
    DB: sqliteD1(db),
    DATA: objects,
    EVIDENCE: objects,
    READ: read.d1,
    BALANCE_PROJECTION_ENABLED: "1",
  } as unknown as Env;
  try {
    for (const [id, day, payTotal] of [
      [1, 2, "200"],
      [2, 1, "100"],
    ] as const) {
      const bytes = webPayload([], { ...vpassHeader("vpass", "209901"), payTotal });
      const payload = JSON.parse(new TextDecoder().decode(bytes));
      await seedUnitRun(env, {
        id,
        source: "vpass",
        dataset: "statement-page",
        runOutcome: "success",
        fetchedAtMs: Date.UTC(2099, 1, day),
        units: [
          {
            id,
            key: "card-001",
            kind: "card",
            outcome: "success",
            artifacts: [{ id, key: "months/209901/top-000.json", payload }],
          },
        ],
      });
      expect(await sweep(env)).toMatchObject({ parsed: 1, error: 0 });
      await identitySweep(env.DB, resolveIdentity, 40);
      const result = await runBalanceProjection(env);
      expect(result.active).toBe(true);
      expect(
        read.sqlite
          .query(`SELECT b.fetch_artifact_id, b.amount_text, s.projection_release
        FROM current_balance_projection b JOIN balance_read_snapshots s USING(snapshot_id)
        WHERE b.snapshot_id=? AND b.metric='credit_statement_payment_amount'`)
          .all(result.snapshotId!),
      ).toEqual([
        {
          fetch_artifact_id: 1,
          amount_text: "200",
          projection_release: BALANCE_PROJECTION_RELEASE,
        },
      ]);
      expect(await runBalanceProjection(env)).toMatchObject({
        status: "unchanged",
        snapshotId: result.snapshotId,
      });
    }
  } finally {
    db.close();
    read.sqlite.close();
  }
});
