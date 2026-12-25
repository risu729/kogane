// The first test starts at a sealed run. The second registers a run written by
// the collector under the real ingest bootstrap. No provider is contacted.
import { afterAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket.ts";
import { persistRun } from "../../../packages/collection/src/writer.ts";
import { resolveIdentity } from "../../../packages/identity/src/index.ts";
import {
  smartExBalance,
  smartExEmptyMonth,
  smartExMonth,
  smartExUsage,
} from "../../../packages/parsers/test/smart-ex-fixture.ts";
import { createD1ObservationReader, PAGE_LIMIT } from "../../../packages/read-model/src/index.ts";
import { createSqliteReadDatabase } from "../../../packages/storage-d1/test/sqlite-read-database.ts";
import {
  coreDatabase,
  fullCoreDatabase,
  sqliteD1,
} from "../../../packages/storage-d1/test/sqlite.ts";
import { capture } from "../../collector-smart-ex/src/collection.ts";
import { smartExRunPlan } from "../../collector-smart-ex/src/storage.ts";
import { requestedTargets } from "../../collector-smart-ex/src/targets.ts";
import { runBalanceProjection } from "../src/balance-projection-job.ts";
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
  BALANCE_PROJECTION_ENABLED: "1",
} as unknown as Env;
afterAll(() => {
  db.close();
  read.sqlite.close();
});

test("one member's EX points and monthly history publish from the units that succeeded", async () => {
  const source = "smart-ex";
  const fetchedAtMs = Date.parse("2096-03-01T00:00:00.000Z");
  await seedUnitRun(env, {
    id: 780,
    source,
    dataset: "points-balance",
    runOutcome: "success",
    fetchedAtMs,
    units: [
      {
        id: 7800,
        key: "points-balance",
        outcome: "success",
        artifacts: [{ id: 780, key: "points-balance.json", payload: smartExBalance() }],
      },
    ],
  });
  const month = (id: number, period: string, payload: unknown, failureCode?: string) => ({
    id: id * 10,
    key: "points-history:" + period,
    ...(failureCode === undefined
      ? { outcome: "success" as const }
      : { outcome: "failed" as const, failureCode }),
    artifacts: [{ id, key: "points-history/" + period + ".json", payload }],
  });
  await seedUnitRun(env, {
    id: 781,
    source,
    dataset: "points-history",
    runOutcome: "partial",
    fetchedAtMs,
    units: [
      month(781, "2096-02", smartExMonth()),
      month(782, "2096-01", smartExEmptyMonth("2096/01")),
      month(783, "2095-12", smartExEmptyMonth("2095/12"), "unavailable"),
    ],
  });
  expect(await sweep(env)).toMatchObject({ parsed: 3, error: 0 });
  expect(
    db
      .query(
        "SELECT status,count(*) AS n FROM transaction_observations GROUP BY status ORDER BY status",
      )
      .all(),
  ).toEqual([
    { status: "reported-award", n: 3 },
    { status: "reported-expiry", n: 1 },
  ]);
  await identitySweep(env.DB, resolveIdentity, 40);
  expect(
    db.query("SELECT count(*) AS n FROM source_accounts WHERE source_id='smart-ex'").get(),
  ).toEqual({ n: 1 });
  const reader = createD1ObservationReader(env.DB);
  const latest = await reader.listLatestBalances({ source, offset: 0, limit: PAGE_LIMIT });
  expect(latest.map((row) => row.metric).sort()).toEqual([
    "displayed_ex_point_basic",
    "displayed_ex_point_limited",
    "displayed_ex_point_total",
  ]);
  const rows = await reader.listTransactions({ source, offset: 0 });
  expect(rows).toHaveLength(4);
  // The same month captured again is listed once, from the newer capture.
  await seedUnitRun(env, {
    id: 784,
    source,
    dataset: "points-history",
    runOutcome: "success",
    fetchedAtMs: fetchedAtMs + 86_400_000,
    units: [month(784, "2096-02", smartExMonth())],
  });
  expect(await sweep(env)).toMatchObject({ parsed: 1, error: 0 });
  const recaptured = await reader.listTransactions({ source, offset: 0 });
  expect(recaptured).toHaveLength(4);
  const firstIds = new Set(rows.map((row) => row.id));
  expect(recaptured.some((row) => firstIds.has(row.id))).toBe(false);
  expect(await promoteRewardClaims(env.DB)).toMatchObject({ promoted: 0 });
  // The total and its parts stay three measures of one subject.
  expect(await runBalanceProjection(env)).toMatchObject({ status: "complete", rowCount: 3 });
  const projected = read.sqlite
    .query(
      `SELECT metric_id,subject_scope_key,quantity_coefficient,state
       FROM current_balance_projection ORDER BY metric_id`,
    )
    .all() as {
    metric_id: string;
    subject_scope_key: string;
    quantity_coefficient: string;
    state: string;
  }[];
  expect(projected.map((row) => [row.metric_id, row.quantity_coefficient, row.state])).toEqual([
    ["smart-ex.displayed-points-basic", "1230", "adopted"],
    ["smart-ex.displayed-points-limited", "120", "adopted"],
    ["smart-ex.displayed-points-total", "1350", "adopted"],
  ]);
  expect(new Set(projected.map((row) => row.subject_scope_key)).size).toBe(1);
});

test("overlapping usage histories list each purchase once and add up to no holding", async () => {
  const db = coreDatabase();
  const read = createSqliteReadDatabase();
  const objects = new FakeR2Bucket();
  const env = {
    DB: sqliteD1(db),
    READ: read.d1,
    EVIDENCE: objects,
    DATA: objects,
    BALANCE_PROJECTION_ENABLED: "1",
  } as unknown as Env;
  const source = "smart-ex";
  const seed = (id: number, day: string, payload: unknown) =>
    seedUnitRun(env, {
      id,
      source,
      dataset: "usage-history",
      runOutcome: "success",
      fetchedAtMs: Date.parse(day),
      units: [
        {
          id: id * 10,
          key: "usage-history",
          outcome: "success",
          artifacts: [{ id, key: "usage-history.json", payload }],
        },
      ],
    });
  try {
    await seed(785, "2096-03-01T00:00:00.000Z", smartExUsage());
    // A year later the cancelled trip has left the range, and the kept one was cancelled.
    const [trip] = smartExUsage().reservations;
    const range = "2095年12月1日〜2097年2月28日";
    await seed(786, "2097-03-01T00:00:00.000Z", {
      ...smartExUsage(),
      offered: "照会期間（" + range + "）",
      range,
      count: "合計2件",
      reservations: [
        {
          ...trip!,
          rows: [
            { billedOn: "2096年3月1日", kind: "取消", rideOn: "", amount: "￥-12,340" },
            { ...trip!.rows[0]!, rideOn: "" },
          ],
        },
      ],
    });
    expect(await sweep(env)).toMatchObject({ parsed: 2, error: 0 });
    await identitySweep(env.DB, resolveIdentity, 40);
    const reader = createD1ObservationReader(env.DB);
    const rows = await reader.listTransactions({ source, offset: 0 });
    expect(rows.map((row) => [row.as_of, row.status, row.amount_minor])).toEqual([
      ["2096-03-01", "reported-cancellation", "-12340"],
      ["2096-02-03", "reported-purchase", "12340"],
      ["2095-11-20", "reported-cancellation", "-7890"],
      ["2095-11-20", "reported-refund-fee", "560"],
      ["2095-11-02", "reported-purchase", "7890"],
    ]);
    // The purchase is the one the later capture shows, now without a ride day.
    expect(
      db
        .query(
          `SELECT json_extract(extra_json,'$._kogane.rideDate') AS ride
           FROM transaction_observations WHERE id=?`,
        )
        .get(rows[1]!.id),
    ).toEqual({ ride: null });
    expect(
      db.query("SELECT count(*) AS n FROM source_accounts WHERE source_id='smart-ex'").get(),
    ).toEqual({ n: 1 });
    expect(await runBalanceProjection(env)).toMatchObject({ rowCount: 0 });
  } finally {
    db.close();
    read.sqlite.close();
  }
});

test("a collector run registers and publishes, and a month with an unread row stays stored", async () => {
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
    const startedAt = "2024-01-31T15:00:00.000Z";
    const used = smartExMonth();
    const row = { ...used.rows[0]!, reflectedDate: "2024/01/10", action: "利用", amount: "-10" };
    const range = "2022年11月1日〜2024年1月31日";
    const [usage, balance, february, january, december] = requestedTargets(startedAt, false);
    const plan = await smartExRunPlan({
      runId: "smart-ex-first",
      version: "smart-ex-collector-v1",
      startedAt,
      completedAt: "2024-01-31T15:00:20.000Z",
      closeFailed: false,
      results: [
        {
          target: usage!,
          body: capture(usage!, {
            offered: "照会期間（" + range + "）",
            range,
            count: "合計1件",
            emptyMessage: null,
            reservations: [
              {
                number: "お預かり番号：0003",
                rows: [
                  {
                    billedOn: "2024年1月9日",
                    kind: "購入",
                    rideOn: "2024年1月10日",
                    amount: "￥980",
                  },
                ],
              },
            ],
          }),
        },
        { target: balance!, body: capture(balance!, smartExBalance()) },
        { target: february!, body: capture(february!, smartExEmptyMonth("2024/02")) },
        {
          target: january!,
          body: capture(january!, { ...used, month: "2024/01", rows: [row] }),
        },
        { target: december!, error: "session-ended" },
      ],
    });
    expect((await persistRun(env.EVIDENCE, plan)).outcome).not.toBe("conflict");
    expect(
      await registerCollectionRun(env, { source: "smart-ex", runId: "smart-ex-first" }),
    ).toMatchObject({ outcome: "registered", artifacts: 4 });
    expect(await sweep(env)).toMatchObject({ parsed: 3, error: 1 });
    expect(
      db
        .query(`SELECT p.parser_name,r.source_id FROM published_parse_runs p
           JOIN fetch_artifacts a ON a.id=p.fetch_artifact_id
           JOIN fetch_runs r ON r.id=a.fetch_run_id ORDER BY p.parser_name`)
        .all(),
    ).toEqual([
      { parser_name: "smart-ex-points-balance", source_id: "smart-ex" },
      { parser_name: "smart-ex-points-history", source_id: "smart-ex" },
      { parser_name: "smart-ex-usage-history", source_id: "smart-ex" },
    ]);
    const reader = createD1ObservationReader(env.DB);
    expect(
      await reader.listLatestBalances({ source: "smart-ex", offset: 0, limit: PAGE_LIMIT }),
    ).toHaveLength(3);
  } finally {
    db.close();
    read.sqlite.close();
  }
}, 60_000);
