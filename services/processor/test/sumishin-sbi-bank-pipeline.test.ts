// The first test starts at a sealed run, the second at a run of the collector.
import { readFileSync } from "node:fs";
import { afterAll, expect, test } from "bun:test";
import { persistRun } from "../../../packages/collection/src/index.ts";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket.ts";
import { resolveIdentity } from "../../../packages/identity/src/index.ts";
import {
  sumishinSbiBalance,
  sumishinSbiMonth,
} from "../../../packages/parsers/test/sumishin-sbi-bank-fixture.ts";
import { createD1ObservationReader, PAGE_LIMIT } from "../../../packages/read-model/src/index.ts";
import { createSqliteReadDatabase } from "../../../packages/storage-d1/test/sqlite-read-database.ts";
import {
  coreDatabase,
  sqliteD1,
  fullCoreDatabase,
} from "../../../packages/storage-d1/test/sqlite.ts";
import {
  monthAnswer,
  balanceAnswer,
  pointsAnswer,
} from "../../collector-sumishin-sbi-bank/test/bank.ts";
import { collect } from "../../collector-sumishin-sbi-bank/src/collection.ts";
import { sumishinSbiBankRunPlan } from "../../collector-sumishin-sbi-bank/src/storage.ts";
import { registerCollectionRun } from "../src/collection/index.ts";
import { runBalanceProjection } from "../src/balance-projection-job.ts";
import { identitySweep } from "../src/identity-store.ts";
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

const source = "sumishin-sbi-bank";
const DAY = 86_400_000;
const start = Date.parse("2096-02-05T00:00:00.000Z");

const seedMonth = (id: number, payload: unknown, fetchedAtMs: number) =>
  seedUnitRun(env, {
    id,
    source,
    dataset: "activity",
    // Another month of the same run failed.
    runOutcome: "partial",
    fetchedAtMs,
    units: [
      {
        id: id * 10,
        key: "activity:JPY:2096-02",
        outcome: "success",
        artifacts: [{ id, key: "activity/JPY/2096-02.json", payload }],
      },
      {
        id: id * 10 + 1,
        key: "activity:JPY:2096-01",
        outcome: "failed",
        failureCode: "unavailable",
        artifacts: [{ id: id + 100, key: "activity/JPY/2096-01.json", payload }],
      },
    ],
  });

test("a month read again as it grows lists each row once, beside one deposit balance", async () => {
  const whole = sumishinSbiMonth();
  const early = whole.params.sbji020201Tr01.slice(1);
  await seedUnitRun(env, {
    id: 790,
    source,
    dataset: "balance",
    runOutcome: "success",
    fetchedAtMs: start,
    units: [
      {
        id: 7900,
        key: "balance",
        outcome: "success",
        artifacts: [{ id: 790, key: "balance.json", payload: sumishinSbiBalance() }],
      },
    ],
  });
  await seedMonth(
    791,
    { ...whole, params: { ...whole.params, ttlNumOfTransDtl: "2", sbji020201Tr01: early } },
    start,
  );
  await seedMonth(792, whole, start + 7 * DAY);
  expect(await sweep(env)).toMatchObject({ parsed: 3, error: 0 });
  expect(await identitySweep(env.DB, resolveIdentity, 40)).toBeDefined();
  expect(
    db.query("SELECT count(*) AS n FROM source_accounts WHERE source_id=?").get(source),
  ).toEqual({ n: 1 });

  const reader = createD1ObservationReader(env.DB);
  const rows = await reader.listTransactions({ source, offset: 0 });
  // The two rows of 02-03 have the same day, text and amount, and two ids.
  expect(rows.map((row) => [row.as_of, row.amount_text, row.external_id]).sort()).toEqual([
    ["2096-02-03", "1500", "000000000000000000000003"],
    ["2096-02-03", "1500", "000000000000000000000009"],
    ["2096-02-10", "-200", "000000000000000000000007"],
  ]);
  const latest = await reader.listLatestBalances({ source, offset: 0, limit: PAGE_LIMIT });
  expect(latest.map((row) => [row.metric, row.amount_text])).toEqual([
    ["account_balance", "12300"],
  ]);
  expect(await runBalanceProjection(env)).toMatchObject({ status: "complete", rowCount: 1 });
  expect(
    read.sqlite
      .query("SELECT metric_id,quantity_coefficient,state FROM current_balance_projection")
      .all(),
  ).toEqual([{ metric_id: "deposit.balance", quantity_coefficient: "12300", state: "adopted" }]);
});

test("a collector run registers through the bootstrap, and its points stay stored unread", async () => {
  const core = fullCoreDatabase();
  try {
    core.exec(
      readFileSync(new URL("../../../infra/bootstrap/ingest-clients.sql", import.meta.url), "utf8"),
    );
    const bucket = new FakeR2Bucket();
    const processor = {
      DB: sqliteD1(core),
      READ: read.d1,
      EVIDENCE: bucket,
      DATA: bucket,
      SHARED_R2_INGEST_ENABLED: "true",
      COLLECTION_INGEST_CLIENT: "processor-shared-r2",
    } as unknown as Env;
    const startedAt = "2024-01-31T15:00:00.000Z";
    const months = ["2024-02", "2024-01"];
    const collected = await collect(
      startedAt,
      months,
      async () => ({
        signIn: async () => 0,
        balance: async () => ({ query: {}, body: balanceAnswer() }),
        async *months(wanted) {
          for (const month of wanted) {
            const dspYearMonth = month.replace("-", "");
            const query = {
              acctBusPdCode: "0101001",
              crncyCode: "01",
              dspYearMonth,
              scStartKey: "",
            };
            yield { month, answer: { query, body: monthAnswer(dspYearMonth) } };
          }
        },
        points: async () => ({ query: {}, body: pointsAnswer() }),
        close: async () => {},
      }),
      () => Date.parse(startedAt),
    );
    const plan = await sumishinSbiBankRunPlan({
      ...collected,
      runId: "sumishin-first",
      version: "sumishin-sbi-bank-collector-v1",
      startedAt,
      completedAt: "2024-01-31T15:00:40.000Z",
    });
    expect((await persistRun(processor.EVIDENCE, plan)).outcome).not.toBe("conflict");
    expect(
      await registerCollectionRun(processor, { source, runId: "sumishin-first" }),
    ).toMatchObject({ outcome: "registered", artifacts: 4 });
    expect(await sweep(processor)).toMatchObject({ parsed: 3, error: 0 });
    expect(
      core
        .query(`SELECT p.parser_name,r.source_id FROM published_parse_runs p
           JOIN fetch_artifacts a ON a.id=p.fetch_artifact_id
           JOIN fetch_runs r ON r.id=a.fetch_run_id ORDER BY p.parser_name`)
        .all(),
    ).toEqual([
      { parser_name: "sumishin-sbi-bank-activity", source_id: source },
      { parser_name: "sumishin-sbi-bank-activity", source_id: source },
      { parser_name: "sumishin-sbi-bank-balance", source_id: source },
    ]);
  } finally {
    core.close();
  }
}, 60_000);
