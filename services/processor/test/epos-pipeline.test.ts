// Synthetic EPOS inquiries against the full CORE and READ schemas. Each case
// starts with a fresh database and the real shared-R2 registration grants.
import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { createD1ObservationReader, PAGE_LIMIT } from "../../../packages/read-model/src/index.ts";
import { readFileSync } from "node:fs";
import { fullCoreDatabase, sqliteD1 } from "../../../packages/storage-d1/test/sqlite.ts";
import { createSqliteReadDatabase } from "../../../packages/storage-d1/test/sqlite-read-database.ts";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket.ts";
import { persistRun } from "../../../packages/collection/src/writer.ts";
import { registerCollectionRun } from "../src/collection/index.ts";
import { sweep } from "../src/worker.ts";
import { promoteRewardClaims } from "../src/reward-claims-job.ts";
import { requestedTargets } from "../../collector-epos/src/inquiry.ts";
import { capture } from "../../collector-epos/src/collection.ts";
import { eposRunPlan } from "../../collector-epos/src/storage.ts";
import { sample, startedAt } from "../../collector-epos/test/fixture.ts";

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

async function publish(
  runId: string,
  missing: "payment-history" | "points" | null,
  payments?: string[][],
) {
  const results = requestedTargets(startedAt).map((target) => {
    if (target.dataset === missing) return { target, error: "inquiry-unsupported" as const };
    const value = sample(target);
    return {
      target,
      body: capture(
        target,
        target.dataset === "payment-history" && payments ? { ...value, rows: payments } : value,
      ),
    };
  });
  const plan = await eposRunPlan({
    runId,
    version: "epos-collector-v1",
    startedAt,
    completedAt: "2023-12-31T15:00:12.000Z",
    results,
    closeFailed: false,
  });
  expect(plan.run.providerOutcome).toBe(missing === null ? "success" : "partial");
  const count = missing === null ? 7 : 6;
  expect((await persistRun(env.EVIDENCE, plan)).outcome).not.toBe("conflict");
  expect(await registerCollectionRun(env, { source: "epos", runId })).toMatchObject({
    outcome: "registered",
    artifacts: count,
  });
  expect(await sweep(env)).toMatchObject({ parsed: count, error: 0 });
}

test("EPOS member inquiries reach the exact published parsers and separate reward holdings", async () => {
  await publish("epos-complete-first", null);
  const parsers = await env.DB.prepare(
    "SELECT parser_name,parser_version,count(*) AS n FROM published_parse_runs GROUP BY 1,2 ORDER BY 1",
  ).all();
  expect(parsers.results).toEqual(
    ["monthly-usage", "payment-history", "payments", "points", "prepaid-balance"].map((name) => ({
      parser_name: "epos-" + name,
      parser_version: "1.0.0",
      n: name === "monthly-usage" ? 3 : 1,
    })),
  );
  expect(
    await env.DB.prepare("SELECT count(*) AS n FROM transaction_observations").first(),
  ).toEqual({ n: 6 });
  expect(await env.DB.prepare("SELECT count(*) AS n FROM balance_observations").first()).toEqual({
    n: 4,
  });
  const reader = createD1ObservationReader(env.DB);
  const balances = await reader.listLatestBalances({
    source: "epos",
    offset: 0,
    limit: PAGE_LIMIT,
  });
  expect(balances).toHaveLength(4);
  const transactions = await reader.listTransactions({ source: "epos", offset: 0 });
  expect(transactions).toHaveLength(6);
  expect(await promoteRewardClaims(env.DB)).toMatchObject({ promoted: 2, skipped: 0 });
  expect(
    (
      await env.DB.prepare(`SELECT program_id,unit_ref,bucket_kind,quantity_coefficient,observed_expiry_json
      FROM reward_bucket_claims_v2 ORDER BY program_id`).all()
    ).results,
  ).toEqual([
    {
      program_id: "program:epos",
      unit_ref: "points:epos",
      bucket_kind: "unclassified",
      quantity_coefficient: "1000",
      observed_expiry_json: null,
    },
    {
      program_id: "program:epos-prepaid",
      unit_ref: "JPY",
      bucket_kind: "regular",
      quantity_coefficient: "1200",
      observed_expiry_json: null,
    },
  ]);
  expect(await promoteRewardClaims(env.DB)).toMatchObject({ promoted: 0 });
});

test("EPOS keeps independently captured rewards when the card payment history fails", async () => {
  await publish("epos-partial-history", "payment-history");
  expect(await promoteRewardClaims(env.DB)).toMatchObject({ promoted: 2, skipped: 0 });
});

test("a missing EPOS point capture creates no zero and leaves prepaid usable", async () => {
  await publish("epos-partial-points", "points");
  expect(await promoteRewardClaims(env.DB)).toMatchObject({ promoted: 1, skipped: 0 });
  expect(
    await env.DB.prepare(
      "SELECT program_id FROM reward_bucket_claims_v2 ORDER BY id DESC LIMIT 1",
    ).first(),
  ).toEqual({ program_id: "program:epos-prepaid" });
});

test("a repeated EPOS payment history lists each payment once and keeps rows that left the view", async () => {
  const payments = async () =>
    (await createD1ObservationReader(env.DB).listTransactions({ source: "epos", offset: 0 }))
      .filter((row) => row.parser.startsWith("epos-payment-history@"))
      .map((row) => [row.as_of, row.amount_minor]);
  await publish("epos-history-first", null);
  expect(await payments()).toEqual([
    ["2023-12-10", "1200"],
    ["2023-09-10", "100"],
  ]);
  // The oldest row left the rolling view. Two equal payments on one day are
  // separate lines, not a repeat.
  await publish("epos-history-second", null, [
    ["2023/12/27", "100円", "口座引落", ""],
    ["2023/12/27", "100円", "口座引落", ""],
    ["2023/12/10", "1,200円", "口座引落", ""],
  ]);
  expect(await payments()).toEqual([
    ["2023-12-27", "100"],
    ["2023-12-27", "100"],
    ["2023-12-10", "1200"],
    ["2023-09-10", "100"],
  ]);
});
