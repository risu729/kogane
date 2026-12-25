// The first time deposit (issue 1242): its row is unread, but the savings
// account it was paid from must keep one adopted balance. Two synthetic runs go
// from the container handoff to the balance projection.
import { afterAll, beforeAll, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { Miniflare } from "miniflare";
import { persistRun } from "../../../packages/collection/src/writer.ts";
import { resolveIdentity } from "../../../packages/identity/src/index.ts";
import { collectSbiShinsei } from "../../collector-sbi-shinsei/src/collector.ts";
import { buildSharedRunPlan } from "../../collector-sbi-shinsei/src/shared-collection.ts";
import { runBalanceProjection } from "../src/balance-projection-job.ts";
import { registerCollectionRun } from "../src/collection/index.ts";
import { identitySweep } from "../src/identity-store.ts";
import { sweep } from "../src/worker.ts";
import { applyTestSql } from "./migration-setup.ts";
import { coreScripts, readScripts, startMigratedMiniflare } from "./migrated-miniflare.ts";
import { settledTest } from "./support/settle.ts";

let mf: Miniflare;
let env: Env;
// Started while the module loads, never in a hook (test/support/settle.ts).
mf = await startMigratedMiniflare(
  {
    modules: true,
    script: "export default {};",
    compatibilityDate: "2026-09-07",
    d1Databases: ["DB", "READ"],
    r2Buckets: ["EVIDENCE"],
  },
  { DB: coreScripts(), READ: readScripts() },
);
await mf.ready;
const test = settledTest();
beforeAll(async () => {
  const db = await mf.getD1Database("DB");
  await applyTestSql(
    db,
    readFileSync(new URL("../../../infra/bootstrap/ingest-clients.sql", import.meta.url), "utf8"),
  );
  env = {
    DB: db,
    READ: await mf.getD1Database("READ"),
    EVIDENCE: await mf.getR2Bucket("EVIDENCE"),
    BALANCE_PROJECTION_ENABLED: "1",
    SHARED_R2_INGEST_ENABLED: "true",
    COLLECTION_INGEST_CLIENT: "processor-shared-r2",
  } as unknown as Env;
}, 60_000);
afterAll(async () => {
  await mf?.dispose();
});

const fixtures = JSON.parse(
  readFileSync(
    new URL("../../collector-sbi-shinsei/test/fixtures/core-responses.json", import.meta.url),
    "utf8",
  ),
);

/** One day's run: what account 1 still holds, and the time deposits listed. */
async function collect(day: string, balance: string, tdDetails: unknown[]): Promise<void> {
  const { topBalances, balanceSummary, exchangeRate, yenDeposit } = structuredClone(fixtures);
  const overview = topBalances.responseParam.overview.responseParam;
  overview.savingsDetails[0].balance = balance;
  overview.savingsDetails[0].yenEqui = balance;
  topBalances.responseParam.systemResponseTime = `202608${day}060000`;
  const yen = yenDeposit.responseParam;
  yen.debitAccountDetails[0].balance = balance;
  yen.savingsDetails[0].balance = balance;
  yen.savingsDetails[0].yenEqui = balance;
  yen.transactionTime = `202608${day}060000`;
  yen.tdDetails = tdDetails;
  const now = new Date(`2026-08-${day}T00:00:00.000Z`);
  const output = await collectSbiShinsei({
    credentialJson: JSON.stringify({
      branchNumber: "000",
      accountNumber: "0000000",
      powerDirectPassword: "synthetic-password",
    }),
    collectHandoff: async () =>
      JSON.stringify({
        ok: true,
        responses: {
          topBalances: JSON.stringify(topBalances),
          balanceSummary: JSON.stringify(balanceSummary),
          exchangeRate: JSON.stringify(exchangeRate),
          yenDeposit: JSON.stringify(yenDeposit),
        },
      }),
    now: () => now,
  });
  expect(output.failures).toEqual([]);
  const runId = `00000000-0000-4000-8000-0000000012${day}`;
  const plan = await buildSharedRunPlan({
    manifest: {
      schemaVersion: "sbi-shinsei-worker-poc-v1",
      source: "sbi-shinsei",
      runId,
      startedAt: now.toISOString(),
      completedAt: now.toISOString(),
      status: "success",
      liveReadsEnabled: true,
      artifacts: [],
      failures: [],
    },
    artifacts: output.artifacts,
    usageChecks: output.usageChecks,
    identity: { attemptId: `synthetic-attempt-${day}` },
  });
  expect((await persistRun(env.EVIDENCE, plan)).outcome).toBe("persisted");
  expect(await registerCollectionRun(env, { source: "sbi-shinsei", runId })).toMatchObject({
    outcome: "registered",
  });
  expect(await sweep(env)).toMatchObject({ parsed: 4, error: 0 });
}

test("the account a time deposit was paid from keeps one adopted balance", async () => {
  await collect("30", "100000", []);
  await collect("31", "60000", [{ synthetic: "1" }]);
  while ((await identitySweep(env.DB, resolveIdentity, 40)).processedRuns > 0) {}
  expect(await runBalanceProjection(env)).toMatchObject({ status: "complete", active: true });
  const { results } = await env.READ.prepare(
    `SELECT metric,amount_text,state,reason_code FROM current_balance_projection
     WHERE source_account='sbi-shinsei:synthetic-account-1' AND metric_id='deposit.balance'
     ORDER BY metric`,
  ).all();
  const row = (metric: string, state: string, reason_code: string | null) => ({
    metric,
    amount_text: "60000",
    state,
    reason_code,
  });
  expect(results).toEqual([
    row("account_balance", "adopted", null),
    row("yen_deposit_account_balance", "excluded", "duplicate_evidence"),
    row("yen_deposit_savings_balance", "excluded", "duplicate_evidence"),
  ]);
}, 60_000);
