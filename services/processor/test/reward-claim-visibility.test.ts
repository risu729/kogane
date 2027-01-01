// A run can be excluded after promotion. Its published parse and append-only
// claims remain, but neither the live reader nor the next READ build may use them.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket.ts";
import { FIXTURES_ROOT } from "../../../packages/parsers/test/fixture-root.ts";
import { pontaFixture } from "../../../packages/parsers/test/ponta-fixture.ts";
import { westerFixture } from "../../../packages/parsers/test/wester-fixture.ts";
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
import { racedBeforeBatch, seedArtifact, seedUnitRun, setUnitScope } from "./harness.ts";

function rewardStore() {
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
  async function seed(
    source: "ponta" | "yodobashi" | "v-point-pay",
    id: number,
    day: number,
    amount: string,
  ) {
    if (source === "v-point-pay") {
      const notice = JSON.parse(
        readFileSync(`${FIXTURES_ROOT}v-point-pay-parser-boundaries/usage.json`, "utf8"),
      ) as Record<string, unknown>;
      await seedArtifact(
        env,
        id,
        source,
        "notification-event",
        "normalized-event.json",
        {
          ...notice,
          id: id.toString(16).padStart(64, "0"),
          sourceMessageId: `event-${id}@example.invalid`,
          occurredAt: new Date(Date.UTC(2096, 2, day)).toISOString(),
          balanceYen: Number(amount),
        },
        true,
        Date.UTC(2096, 2, day, 0, 0, 0, id),
      );
      return;
    }
    const payload = source === "ponta" ? pontaBalance(amount) : { ...yodobashiFixture(), amount };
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
  }
  function pontaBalance(amount: string) {
    const ponta = pontaFixture();
    ponta.detail.amount = amount + "ポイント";
    ponta.summary.amount = ponta.detail.amount;
    return ponta;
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
    for (const filter of [null, "program:ponta", "program:yodobashi", "program:v-point-pay"]) {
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
    ).toEqual({ policy_release: "reward-projection-v10" });
    const estimates = read.sqlite
      .query<{ program_id: string; amount_coefficient: string }, [string]>(
        `SELECT program_id, amount_coefficient FROM reward_expiry_estimates_v2
         WHERE snapshot_id=? ORDER BY program_id`,
      )
      .all(result.snapshotId!);
    expect(estimates.map((row) => [row.program_id, row.amount_coefficient])).toEqual(claims);
    expect(await build()).toMatchObject({ status: "unchanged", snapshotId: result.snapshotId });
  };

  function close() {
    db.close();
    read.sqlite.close();
  }
  return { db, env, read, seed, build, check, hide, close };
}

test("excluding a promoted run reveals the previous visible claim or removes the slot", async () => {
  const { db, env, seed, check, hide, close } = rewardStore();
  try {
    for (const [day, amount] of [
      [1, "1200"],
      [2, "1550"],
    ] as const) {
      await seed("yodobashi", 800 + day, day, amount);
      await seed("ponta", 900 + day, day, amount);
      expect(await sweep(env)).toMatchObject({ parsed: 2, error: 0 });
      expect(await promoteRewardClaims(env.DB)).toMatchObject({ promoted: 2 });
    }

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
    close();
  }
});

test("WESTER keeps both dated amounts when an equal-time split publishes late", async () => {
  const { env, read, build, hide, close } = rewardStore();
  try {
    const publish = async (id: number, payload: ReturnType<typeof westerFixture>) => {
      await seedUnitRun(env, {
        id,
        source: "wester",
        dataset: "points-balance",
        runOutcome: "success",
        fetchedAtMs: Date.UTC(2096, 2, 1),
        units: [
          {
            id: id * 10,
            key: "points-balance",
            outcome: "success",
            artifacts: [{ id, key: "points-balance.json", payload }],
          },
        ],
      });
      expect(await sweep(env)).toMatchObject({ parsed: 1, error: 0 });
      expect(await promoteRewardClaims(env.DB)).toMatchObject({ scanned: 1, promoted: 2 });
    };
    const estimates = async () => {
      const result = await build();
      expect(result.active).toBe(true);
      return read.sqlite
        .query(
          `SELECT expires_on, amount_coefficient FROM reward_expiry_estimates_v2
           WHERE snapshot_id=? AND program_id='program:wester' ORDER BY expires_on`,
        )
        .values(result.snapshotId!);
    };

    // The basic subtotal stays at 1,200. Both dated rows share one balance
    // observation, so checking the subtotal or the winning fact alone misses a lost row.
    const newer = westerFixture();
    newer.sections[1]!.rows[1]![1] = "720ポイント";
    newer.sections[1]!.rows[2]![1] = "480ポイント";
    await publish(802, newer);
    await publish(801, westerFixture());
    expect(await estimates()).toEqual([
      ["2096-03-31", "720"],
      ["2097-03-31", "480"],
    ]);
    hide.run(802);
    expect(await estimates()).toEqual([
      ["2096-03-31", "480"],
      ["2097-03-31", "720"],
    ]);
  } finally {
    close();
  }
});

for (const [source, firstId, secondId, first, second] of [
  ["ponta", 801, 802, "1550", "1200"],
  ["ponta", 802, 801, "1550", "1200"],
  ["yodobashi", 801, 802, "1200", "1550"],
  ["yodobashi", 802, 801, "1200", "1550"],
  ["v-point-pay", 802, 801, "1550", "1200"],
] as const) {
  test(`${source} agrees with Balances when tied artifacts ${firstId}, ${secondId} publish in reverse`, async () => {
    const { db, env, seed, check, hide, close } = rewardStore();
    try {
      // Both captures have the same instant. Let the second sweep
      // publish and promote before the first sweep can publish its balance.
      await seed(source, firstId, 1, first);
      const staged = db.query("SELECT 1 FROM balance_observations LIMIT 1");
      const delayed = racedBeforeBatch(
        env.DB,
        async () => {
          await seed(source, secondId, 1, second);
          expect(await sweep(env)).toMatchObject({ parsed: 1, error: 0 });
          expect(await promoteRewardClaims(env.DB)).toMatchObject({ promoted: 1 });
          await check([[source, second]]);
        },
        () => staged.get() !== null,
      );
      expect(await sweep({ ...env, DB: delayed })).toMatchObject({ parsed: 1, error: 0 });
      expect(await promoteRewardClaims(env.DB)).toMatchObject({ promoted: 1 });
      expect(
        db.query("SELECT quantity_coefficient FROM reward_bucket_claims_v2 ORDER BY id").values(),
      ).toEqual([[second], [first]]);
      // At one instant complete snapshots use the greater artifact ID.
      // V Point Pay uses the last balance row even for an earlier capture.
      const winner = source === "v-point-pay" ? secondId : Math.max(firstId, secondId);
      await check([[source, winner === firstId ? first : second]]);
      if (source === "v-point-pay") {
        // An eligibility-only policy cannot turn an event into a snapshot.
        await setUnitScope(env, {
          sourceId: source,
          dataset: "notification-event",
          parserName: "v-point-pay-notification-event",
          scope: "run",
          snapshotSelection: 0,
        });
        await check([[source, second]]);
      }
      hide.run(winner);
      await check([[source, winner === firstId ? second : first]]);
    } finally {
      close();
    }
  });
}
