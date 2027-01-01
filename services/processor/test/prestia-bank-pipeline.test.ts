import { applyTestSql } from "./migration-setup.ts";
// Synthetic PRESTIA page only: terminal -> real CORE registration -> parser
// publication through Miniflare D1. No bank or authentication request occurs.
import { afterAll, beforeAll, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { Database } from "bun:sqlite";
import { Miniflare } from "miniflare";
import { persistRun } from "../../../packages/collection/src/writer.ts";
import { sanitizePrestiaBankPage } from "../../../packages/parsers/src/parsers/prestia-bank-html.ts";
import { prestiaBankHtml } from "../../../packages/parsers/test/prestia-bank-fixture.ts";
import {
  chapter,
  savingsStatement,
  section,
  statementPdf,
  yenTable,
} from "../../../packages/parsers/test/prestia-bank-statement-fixture.ts";
import {
  prestiaMovementKeys,
  renderPrestiaBankActivity,
} from "../../../packages/parsers/src/parsers/prestia-bank-activity.ts";
import { resolveMetric } from "../../../packages/domain/src/metrics.ts";
import { createD1ObservationReader, PAGE_LIMIT } from "../../../packages/read-model/src/index.ts";
import { transactionsSql } from "../../../packages/read-model/src/sql.ts";
import { registerCollectionRun } from "../src/collection/index.ts";
import { sweep } from "../src/worker.ts";
import { prestiaBankRunPlan } from "../../collector-prestia-bank/src/storage.ts";
import { buildSharedRunPlan as globalPassRunPlan } from "../../collector-globalpass/src/shared-collection.ts";
import {
  GLOBALPASS_SCHEMA_VERSION,
  GLOBALPASS_PAGINATION_STATUS,
} from "../../collector-globalpass/src/model.ts";
import { settledTest } from "./support/settle.ts";
import { coreScripts, readScripts, startMigratedMiniflare } from "./migrated-miniflare.ts";

let mf: Miniflare;
let env: Env;
// Started while the module loads, never in a hook (test/support/settle.ts).
mf = await startMigratedMiniflare(
  {
    modules: true,
    script: "export default {};",
    compatibilityDate: "2026-09-07",
    d1Databases: ["DB", "READ"],
    r2Buckets: ["EVIDENCE", "DATA"],
  },
  { DB: coreScripts(), READ: readScripts() },
);
await mf.ready;
const test = settledTest();
beforeAll(async () => {
  const db = await mf.getD1Database("DB");
  const read = await mf.getD1Database("READ");
  const bootstrap = readFileSync(
    new URL("../../../infra/bootstrap/ingest-clients.sql", import.meta.url),
    "utf8",
  );
  await applyTestSql(db, bootstrap);
  env = {
    DB: db,
    READ: read,
    EVIDENCE: await mf.getR2Bucket("EVIDENCE"),
    DATA: await mf.getR2Bucket("DATA"),
    SHARED_R2_INGEST_ENABLED: "true",
    COLLECTION_INGEST_CLIENT: "processor-shared-r2",
  } as unknown as Env;
}, 60000);
afterAll(async () => {
  await mf?.dispose();
});

test("PRESTIA snapshot with failed signoff registers and publishes native, bank-yen and monthly qualification evidence", async () => {
  const clean = sanitizePrestiaBankPage(prestiaBankHtml());
  expect(clean).not.toContain("synthetic-secret");
  expect(clean).not.toContain("synthetic-owner");
  const plan = await prestiaBankRunPlan({
    runId: "prestia-bank-synthetic-1",
    startedAt: "2026-10-01T00:00:00.000Z",
    completedAt: "2026-10-01T00:00:01.000Z",
    version: "prestia-bank-collector-v1",
    body: clean,
    signoffFailed: true,
  });
  expect(plan.run.reports).toContainEqual({
    reportRef: "logout",
    reportKind: "logout",
    scope: "run",
    outcome: "failed",
    safeErrorCode: "logout_failed",
  });
  expect(plan.run.requestedScope).toEqual({
    scopeKind: "unspecified",
    startValue: null,
    endValue: null,
    unitKeys: ["balance-summary"],
  });
  expect(plan.run.units).toEqual([
    {
      unitKey: "balance-summary",
      unitKind: "container",
      artifactCount: 1,
      coverageStatus: "complete",
    },
  ]);
  const persisted = await persistRun(env.EVIDENCE, plan);
  expect(persisted.outcome).not.toBe("conflict");
  expect(
    await registerCollectionRun(env, { source: "prestia-bank", runId: "prestia-bank-synthetic-1" }),
  ).toMatchObject({ outcome: "registered", artifacts: 1 });
  expect(
    (await env.DB.prepare("SELECT source_id,producer_id FROM fetch_runs").all()).results,
  ).toEqual([{ source_id: "prestia", producer_id: "collector-prestia-bank" }]);
  expect(
    (await env.DB.prepare("SELECT unit_key,unit_kind FROM fetch_units").all()).results,
  ).toEqual([{ unit_key: "balance-summary", unit_kind: "container" }]);
  expect(
    (
      await env.DB.prepare(
        "SELECT dataset,artifact_key,artifact_role,payload_fidelity,lineage_disposition FROM fetch_artifacts",
      ).all()
    ).results,
  ).toEqual([
    {
      dataset: "prestia-bank-balance-html",
      artifact_key: "balance.html",
      artifact_role: "sanitized_provider_capture",
      payload_fidelity: "transformed",
      lineage_disposition: "source_not_retained_for_security",
    },
  ]);
  expect(await sweep(env)).toMatchObject({ parsed: 1, error: 0 });
  expect(
    (await env.DB.prepare("SELECT parser_name,parser_version FROM published_parse_runs").all())
      .results,
  ).toEqual([{ parser_name: "prestia-bank-balances", parser_version: "1.0.3" }]);
  expect(
    (
      await env.DB.prepare(
        "SELECT completeness,membership_complete,observed_count,parent_run_status,parent_run_failure_count FROM parse_coverage_claims",
      ).all()
    ).results,
  ).toEqual([
    {
      completeness: "complete",
      membership_complete: 1,
      observed_count: 12,
      parent_run_status: "success",
      parent_run_failure_count: 0,
    },
  ]);

  const native = (
    await env.DB.prepare(
      "SELECT source_account,metric,instrument,amount_text,amount_scale FROM balance_observations ORDER BY id",
    ).all<{
      source_account: string;
      metric: string;
      instrument: string;
      amount_text: string;
      amount_scale: number;
    }>()
  ).results;
  expect(native).toHaveLength(6);
  expect(native.filter((r) => r.metric === "available_balance")).toHaveLength(5);
  expect(native.find((r) => r.instrument === "KWD")).toMatchObject({
    amount_text: "0.00750",
    amount_scale: 5,
  });
  expect(
    native.find((r) => r.instrument === "EUR" && r.metric === "available_balance"),
  ).toMatchObject({ amount_text: "12.3400", amount_scale: 4 });
  expect(native.find((r) => r.metric === "term_deposit_principal")).toMatchObject({
    source_account: "prestia-bank:account:24682468:EUR:deposit:54321",
    amount_text: "700.230",
    amount_scale: 3,
  });

  const provider = (
    await env.DB.prepare(
      "SELECT id,source_account,subject,metric,currency,amount_text,extra_json FROM valuation_observations ORDER BY metric,subject",
    ).all<{
      id: number;
      source_account: string;
      subject: string;
      metric: string;
      currency: string;
      amount_text: string;
      extra_json: string;
    }>()
  ).results;
  expect(provider).toHaveLength(6);
  expect(provider.find((r) => r.metric === "provider_yen_equivalent")).toMatchObject({
    source_account: "prestia-bank:group:foreign-deposits",
    currency: "JPY",
    amount_text: "98765",
  });
  const monthly = provider.filter((r) => r.metric.startsWith("provider_monthly_average_"));
  expect(monthly.map((r) => r.metric)).toEqual([
    "provider_monthly_average_foreign_currency_balance",
    "provider_monthly_average_liquid_deposit_balance",
    "provider_monthly_average_total_relationship_balance",
  ]);
  for (const row of provider) {
    const definition = resolveMetric({
      family: "valuation",
      sourceId: "prestia",
      parserName: "prestia-bank-balances",
      metric: row.metric,
      sourceAccount: row.source_account,
      amountBasis: null,
    });
    expect(definition.metricId).not.toBe("unknown");
    expect(definition.aggregationRule).toBe("non-additive");
    expect(definition.netAssetEligible).toBe(false);
  }
  for (const row of monthly) {
    expect(row.source_account).toBe("prestia-bank:relationship");
    expect(JSON.parse(row.extra_json)._kogane).toMatchObject({
      timeBasis: "provider-monthly-average",
      periodBasis: "provider-reference-at-previous-business-day",
      periodStatus: "not-stated",
      aggregationRule: "non-additive",
    });
  }
  const fx = provider.find((r) => r.metric === "provider_yen_equivalent")!;
  expect(JSON.parse(fx.extra_json)._kogane).toMatchObject({
    valuationBasis: "bank-latest-ttb",
    allocation: "not-stated",
  });
  expect(
    await env.DB.prepare(
      "SELECT count(*) AS n FROM balance_observations b JOIN published_parse_runs p ON p.parse_run_id=b.parse_run_id",
    ).first<number>("n"),
  ).toBe(6);
  expect(
    await env.DB.prepare(
      "SELECT count(*) AS n FROM valuation_observations v JOIN published_parse_runs p ON p.parse_run_id=v.parse_run_id",
    ).first<number>("n"),
  ).toBe(6);
  expect(
    await env.DB.prepare("SELECT count(*) AS n FROM transaction_observations").first<number>("n"),
  ).toBe(0);
  // Existing evidence/detail readers expose bank valuations without inventing positions
  // or adding provider totals/monthly averages to the native balance screen.
  const reader = createD1ObservationReader(env.DB);
  const nativeRead = await reader.listLatestBalances({
    source: "prestia",
    offset: 0,
    limit: PAGE_LIMIT,
  });
  expect(nativeRead).toHaveLength(6);
  const artifactId = await env.DB.prepare("SELECT id FROM fetch_artifacts").first<number>("id");
  const detail = await reader.getArtifact(artifactId!);
  expect(detail?.parseRuns).toHaveLength(1);
  expect(detail?.parseRuns[0]?.observations).toHaveLength(12);
  expect(detail?.parseRuns[0]?.observations.filter((r) => r.kind === "valuation")).toHaveLength(6);
  for (const row of provider) {
    const observed = await reader.getObservation({ kind: "valuation", id: row.id });
    expect(observed?.row).toMatchObject({
      metric: row.metric,
      amount_text: row.amount_text,
      currency: "JPY",
    });
    expect(observed?.extraParsed).toBe(true);
    expect(observed?.provenance).toBeDefined();
    expect(observed?.extra).toEqual(JSON.parse(row.extra_json));
  }
});

test("GLOBAL PASS failed logout keeps complete activity evidence eligible for published parsing", async () => {
  const html = readFileSync(
    new URL(
      "../../../tests/fixtures/observation-pipeline/global-pass/activity-2099-02.html",
      import.meta.url,
    ),
    "utf8",
  );
  const manifest = {
    schemaVersion: GLOBALPASS_SCHEMA_VERSION,
    source: "prestia-globalpass" as const,
    runId: "globalpass-logout-synthetic-1",
    mode: "backfill" as const,
    startedAt: "2001-03-01T00:00:00.000Z",
    completedAt: "2001-03-01T00:00:01.000Z",
    status: "success" as const,
    availableMonths: ["2099-02"],
    selectedMonths: ["2099-02"],
    captureComplete: true,
    paginationStatus: GLOBALPASS_PAGINATION_STATUS,
    artifacts: [
      {
        dataset: "globalpass-activity" as const,
        month: "2099-02",
        page: 1,
        key: "activity-2099-02.html",
        mediaType: "text/html" as const,
        bytes: new TextEncoder().encode(html).length,
        sha256: "a".repeat(64),
      },
    ],
    failures: [],
    logoutFailed: true,
  };
  const plan = await globalPassRunPlan({
    manifest,
    manifestJson: JSON.stringify(manifest),
    captures: [{ month: "2099-02", page: 1, sanitizedHtml: html }],
    identity: { attemptId: "logout-synthetic" },
  });
  expect(plan.run.reports).toContainEqual({
    reportRef: "logout",
    reportKind: "logout",
    scope: "run",
    outcome: "failed",
    safeErrorCode: "logout_failed",
  });
  expect((await persistRun(env.EVIDENCE, plan)).outcome).toBe("persisted");
  expect(
    await registerCollectionRun(env, { source: "prestia-globalpass", runId: manifest.runId }),
  ).toMatchObject({ outcome: "registered", artifacts: 2 });
  expect(await sweep(env)).toMatchObject({ parsed: 1, error: 0 });
  expect(
    await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM published_parse_runs WHERE parser_name='global-pass-activity'",
    ).first<number>("n"),
  ).toBe(1);
  expect(
    await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM transaction_observations o JOIN parse_runs p ON p.id=o.parse_run_id JOIN fetch_artifacts a ON a.id=p.fetch_artifact_id WHERE a.source_id='global-pass'",
    ).first<number>("n"),
  ).toBe(1);
});

test("PRESTIA activity: a failed account leaves the balance and the other accounts published", async () => {
  const runId = "prestia-bank-synthetic-activity-1";
  const eur = renderPrestiaBankActivity({
    accountNumber: "24682468",
    currency: "EUR",
    queries: [
      {
        from: "2026/04/05",
        to: "2026/10/01",
        totalRow: 3,
        totalPage: 1,
        rows: [
          ["2026/09/20", "合成入金 / SYNTHETIC", "", "1,234.50 EUR", "1 EUR につき 160.12 JPY"],
          ["2026/09/10", "合成手数料 / SYNTHETIC", "0.75 EUR", "", "-"],
          ["2026/09/10", "合成手数料 / SYNTHETIC", "0.75 EUR", "", "-"],
        ],
      },
    ],
  });
  const plan = await prestiaBankRunPlan({
    runId,
    startedAt: "2026-10-01T06:00:00.000Z",
    completedAt: "2026-10-01T06:00:09.000Z",
    version: "prestia-bank-collector-v1",
    body: sanitizePrestiaBankPage(prestiaBankHtml()),
    signoffFailed: false,
    activity: [
      { accountNumber: "24682468", currency: "EUR", body: eur, rowCount: 3 },
      { accountNumber: "13571357", currency: "CHF", errorCode: "activity-provider-message" },
    ],
  });
  expect(plan.run).toMatchObject({
    providerOutcome: "partial",
    coverageStatus: "partial",
    safeErrorCode: "activity-incomplete",
  });
  expect(plan.run.units).toEqual([
    {
      unitKey: "balance-summary",
      unitKind: "container",
      artifactCount: 1,
      coverageStatus: "complete",
    },
    {
      unitKey: "deposit-activity:24682468:EUR",
      unitKind: "account",
      artifactCount: 1,
      coverageStatus: "complete",
    },
    {
      unitKey: "deposit-activity:13571357:CHF",
      unitKind: "account",
      artifactCount: 0,
      coverageStatus: "unknown",
      safeErrorCode: "activity-provider-message",
    },
  ]);
  expect(plan.artifacts.map((artifact) => artifact.artifactKey)).toEqual([
    "balance.html",
    "activity/24682468-EUR.html",
  ]);
  expect((await persistRun(env.EVIDENCE, plan)).outcome).toBe("persisted");
  expect(await registerCollectionRun(env, { source: "prestia-bank", runId })).toMatchObject({
    outcome: "registered",
    artifacts: 2,
  });
  const artifacts = (
    await env.DB.prepare(
      "SELECT a.dataset,a.artifact_key,a.artifact_role FROM fetch_artifacts a WHERE a.fetch_run_id=(SELECT max(id) FROM fetch_runs WHERE source_id='prestia') ORDER BY a.artifact_key",
    ).all()
  ).results;
  expect(artifacts).toEqual([
    {
      dataset: "prestia-bank-activity-html",
      artifact_key: "activity/24682468-EUR.html",
      artifact_role: "sanitized_provider_capture",
    },
    {
      dataset: "prestia-bank-balance-html",
      artifact_key: "balance.html",
      artifact_role: "sanitized_provider_capture",
    },
  ]);
  expect(await sweep(env)).toMatchObject({ parsed: 2, error: 0 });
  const published = (
    await env.DB.prepare(
      "SELECT p.parser_name,p.parser_version FROM published_parse_runs p JOIN parse_runs pr ON pr.id=p.parse_run_id JOIN fetch_artifacts a ON a.id=pr.fetch_artifact_id WHERE a.fetch_run_id=(SELECT max(id) FROM fetch_runs WHERE source_id='prestia') ORDER BY p.parser_name",
    ).all()
  ).results;
  expect(published).toEqual([
    { parser_name: "prestia-bank-activity", parser_version: "1.1.0" },
    { parser_name: "prestia-bank-balances", parser_version: "1.0.3" },
  ]);
  const transactions = (
    await env.DB.prepare(
      "SELECT o.source_account,o.amount_text,o.currency,o.status,o.external_id FROM transaction_observations o JOIN parse_runs pr ON pr.id=o.parse_run_id JOIN fetch_artifacts a ON a.id=pr.fetch_artifact_id WHERE a.source_id='prestia' ORDER BY o.id",
    ).all<{
      source_account: string;
      amount_text: string;
      currency: string;
      status: string;
      external_id: string;
    }>()
  ).results;
  expect(transactions.map((row) => [row.source_account, row.amount_text, row.status])).toEqual([
    ["prestia-bank:account:24682468:EUR", "1234.50", "posted"],
    ["prestia-bank:account:24682468:EUR", "-0.75", "posted"],
    ["prestia-bank:account:24682468:EUR", "-0.75", "posted"],
  ]);
  expect(new Set(transactions.map((row) => row.external_id)).size).toBe(3);
  for (const row of transactions) {
    const definition = resolveMetric({
      family: "transaction",
      sourceId: "prestia",
      parserName: "prestia-bank-activity",
      metric: null,
      sourceAccount: row.source_account,
      amountBasis: null,
    });
    expect(definition.metricId).toBe("account.cash-movement");
  }
  expect(
    (
      await env.DB.prepare(
        "SELECT c.completeness,c.observed_count,c.parent_run_status FROM parse_coverage_claims c JOIN parse_runs pr ON pr.id=c.parse_run_id WHERE pr.parser_name='prestia-bank-activity'",
      ).all()
    ).results,
  ).toEqual([{ completeness: "complete", observed_count: 3, parent_run_status: "partial" }]);

  // The next day's run reads an overlapping window: the same rows keep their
  // identities, so current transactions list each row once (ADR 0042
  // amendment 2026-12-10), while both captures stay as evidence.
  const next = await prestiaBankRunPlan({
    runId: "prestia-bank-synthetic-activity-2",
    startedAt: "2026-10-02T06:00:00.000Z",
    completedAt: "2026-10-02T06:00:09.000Z",
    version: "prestia-bank-collector-v1",
    body: sanitizePrestiaBankPage(prestiaBankHtml()),
    activity: [
      {
        accountNumber: "24682468",
        currency: "EUR",
        body: renderPrestiaBankActivity({
          accountNumber: "24682468",
          currency: "EUR",
          queries: [
            {
              from: "2026/04/06",
              to: "2026/10/02",
              totalRow: 4,
              totalPage: 1,
              rows: [
                ["2026/10/02", "合成振込 / SYNTHETIC", "10.00 EUR", "", "-"],
                [
                  "2026/09/20",
                  "合成入金 / SYNTHETIC",
                  "",
                  "1,234.50 EUR",
                  "1 EUR につき 160.12 JPY",
                ],
                ["2026/09/10", "合成手数料 / SYNTHETIC", "0.75 EUR", "", "-"],
                ["2026/09/10", "合成手数料 / SYNTHETIC", "0.75 EUR", "", "-"],
              ],
            },
          ],
        }),
        rowCount: 4,
      },
    ],
  });
  expect(next.run.providerOutcome).toBe("success");
  expect((await persistRun(env.EVIDENCE, next)).outcome).toBe("persisted");
  expect(
    await registerCollectionRun(env, {
      source: "prestia-bank",
      runId: "prestia-bank-synthetic-activity-2",
    }),
  ).toMatchObject({ outcome: "registered", artifacts: 2 });
  expect(await sweep(env)).toMatchObject({ error: 0 });
  expect(
    await env.DB.prepare(
      "SELECT count(*) AS n FROM transaction_observations o JOIN parse_runs pr ON pr.id=o.parse_run_id JOIN fetch_artifacts a ON a.id=pr.fetch_artifact_id WHERE a.source_id='prestia'",
    ).first<number>("n"),
  ).toBe(7);
  const current = await createD1ObservationReader(env.DB).listTransactions({
    source: "prestia",
    offset: 0,
  });
  expect(current.map((row) => row.amount_text).sort()).toEqual([
    "-0.75",
    "-0.75",
    "-10.00",
    "1234.50",
  ]);
}, 30_000);

test("PRESTIA statements: each PDF is its own unit, and a movement the activity also lists stays one row", async () => {
  const runId = "prestia-bank-synthetic-statements-1";
  const account = { number: "13571357", currency: "CHF" };
  const plan = await prestiaBankRunPlan({
    runId,
    startedAt: "2026-10-05T06:00:00.000Z",
    completedAt: "2026-10-05T06:00:09.000Z",
    version: "prestia-bank-collector-v1",
    body: sanitizePrestiaBankPage(prestiaBankHtml()),
    signoffFailed: false,
    activity: [
      {
        accountNumber: account.number,
        currency: account.currency,
        body: renderPrestiaBankActivity({
          accountNumber: account.number,
          currency: account.currency,
          queries: [
            {
              from: "2026/04/09",
              to: "2026/10/05",
              totalRow: 3,
              totalPage: 1,
              rows: [
                ["2026/10/01", "合成入金 / SYNTHETIC", "", "2.50 CHF", "-"],
                ["2026/09/10", "合成手数料 / FEE", "0.75 CHF", "", "-"],
                ["2026/09/10", "合成手数料 / FEE", "0.75 CHF", "", "-"],
              ],
            },
          ],
        }),
        rowCount: 3,
      },
    ],
    statements: [
      {
        issueMonth: "2026-09",
        bytes: savingsStatement(
          account,
          [
            ["2026/09/10", "0.75", "", ["合成手数料"], "9.25"],
            ["2026/09/10", "0.75", "", ["合成手数料"], "8.50"],
          ],
          ["2026/09/30", "8.50"],
        ),
      },
      {
        issueMonth: "2026-03",
        bytes: savingsStatement(
          account,
          [["2026/03/10", "", "10.00", ["合成入金", "SYNTHETIC"], "10.00"]],
          ["2026/03/31", "10.00"],
        ),
      },
      {
        issueMonth: "2026-02",
        bytes: new TextEncoder().encode("%PDF-1.4\n% no text\n%%EOF\n"),
      },
    ],
    statementError: "statement-type-unknown",
  });
  expect(plan.run).toMatchObject({
    providerOutcome: "partial",
    safeErrorCode: "statement-incomplete",
  });
  expect((await persistRun(env.EVIDENCE, plan)).outcome).toBe("persisted");
  expect(await registerCollectionRun(env, { source: "prestia-bank", runId })).toMatchObject({
    outcome: "registered",
    artifacts: 5,
  });
  const artifacts = (
    await env.DB.prepare(
      "SELECT a.dataset,a.artifact_key,a.artifact_role,a.declared_media_type AS media_type FROM fetch_artifacts a WHERE a.fetch_run_id=(SELECT max(id) FROM fetch_runs WHERE source_id='prestia') ORDER BY a.artifact_key",
    ).all()
  ).results;
  const statement = (month: string) => ({
    dataset: "prestia-bank-statement-pdf",
    artifact_key: `statement/${month}.pdf`,
    artifact_role: "provider_export",
    media_type: "application/pdf",
  });
  expect(artifacts).toEqual([
    {
      dataset: "prestia-bank-activity-html",
      artifact_key: "activity/13571357-CHF.html",
      artifact_role: "sanitized_provider_capture",
      media_type: "text/html",
    },
    {
      dataset: "prestia-bank-balance-html",
      artifact_key: "balance.html",
      artifact_role: "sanitized_provider_capture",
      media_type: "text/html",
    },
    statement("2026-02"),
    statement("2026-03"),
    statement("2026-09"),
  ]);
  // The unreadable statement fails alone.
  expect(await sweep(env)).toMatchObject({ parsed: 4, error: 1 });
  const published = (
    await env.DB.prepare(
      "SELECT p.parser_name,a.artifact_key FROM published_parse_runs p JOIN parse_runs pr ON pr.id=p.parse_run_id JOIN fetch_artifacts a ON a.id=pr.fetch_artifact_id WHERE a.fetch_run_id=(SELECT max(id) FROM fetch_runs WHERE source_id='prestia') ORDER BY a.artifact_key",
    ).all()
  ).results;
  expect(published).toEqual([
    { parser_name: "prestia-bank-activity", artifact_key: "activity/13571357-CHF.html" },
    { parser_name: "prestia-bank-balances", artifact_key: "balance.html" },
    { parser_name: "prestia-bank-statement", artifact_key: "statement/2026-03.pdf" },
    { parser_name: "prestia-bank-statement", artifact_key: "statement/2026-09.pdf" },
  ]);
  // Six rows are stored; the September fees show once each, as the activity
  // states them, and the March row only the statement has is added.
  const current = await createD1ObservationReader(env.DB).listTransactions({
    source: "prestia",
    account: "prestia-bank:account:13571357:CHF",
    offset: 0,
  });
  expect(current.map((row) => [row.as_of?.slice(0, 10), row.amount_text, row.parser])).toEqual([
    ["2026-10-01", "2.50", "prestia-bank-activity@1.1.0"],
    ["2026-09-10", "-0.75", "prestia-bank-activity@1.1.0"],
    ["2026-09-10", "-0.75", "prestia-bank-activity@1.1.0"],
    ["2026-03-10", "10.00", "prestia-bank-statement@1.0.1"],
  ]);
}, 30_000);

test("PRESTIA activity pages only 1.0.0 parsed state no key and still pair with the statements", async () => {
  const runId = "prestia-bank-synthetic-statements-2";
  const statement = statementPdf([
    [
      ...chapter(694.5, "お取引明細（異動明細）"),
      ...section(674.3, "■円普通預金"),
      ...yenTable(650.3, "XXXX468", [
        ["2026/08/10", "", "500", ["合成入金"], "500"],
        ["2026/09/10", "100", "", ["合成手数料"], "400"],
        ["2026/09/10", "100", "", ["合成手数料"], "300"],
        ["2026/09/20", "", "1,200", ["合成入金"], "1,500"],
      ]).texts,
    ],
  ]);
  const plan = await prestiaBankRunPlan({
    runId,
    startedAt: "2026-10-06T06:00:00.000Z",
    completedAt: "2026-10-06T06:00:09.000Z",
    version: "prestia-bank-collector-v1",
    body: sanitizePrestiaBankPage(prestiaBankHtml()),
    signoffFailed: false,
    activity: [
      {
        accountNumber: "1357468",
        currency: "JPY",
        body: renderPrestiaBankActivity({
          accountNumber: "1357468",
          currency: "JPY",
          queries: [
            {
              from: "2026/04/10",
              to: "2026/10/06",
              totalRow: 3,
              totalPage: 1,
              rows: [
                ["2026/09/20", "合成入金 / SYNTHETIC", "", "1,200 JPY"],
                ["2026/09/10", "合成手数料 / FEE", "100 JPY", ""],
                ["2026/09/10", "合成手数料 / FEE", "100 JPY", ""],
              ],
            },
          ],
        }),
        rowCount: 3,
      },
    ],
    statements: [
      {
        issueMonth: "2026-09",
        bytes: statement,
      },
    ],
  });
  expect((await persistRun(env.EVIDENCE, plan)).outcome).toBe("persisted");
  expect(await registerCollectionRun(env, { source: "prestia-bank", runId })).toMatchObject({
    outcome: "registered",
    artifacts: 3,
  });
  expect(await sweep(env)).toMatchObject({ parsed: 3, error: 0 });
  const shown = async () =>
    (
      await createD1ObservationReader(env.DB).listTransactions({ source: "prestia", offset: 0 })
    ).map((row) => [row.source_account, row.as_of?.slice(0, 10), row.amount_text, row.parser]);
  const keyed = await shown();
  const yen = "prestia-bank:account:1357468:JPY";
  expect(keyed.filter(([account]) => /JPY$/u.test(account ?? ""))).toEqual([
    [yen, "2026-09-20", "1200", "prestia-bank-activity@1.1.0"],
    [yen, "2026-09-10", "-100", "prestia-bank-activity@1.1.0"],
    [yen, "2026-09-10", "-100", "prestia-bank-activity@1.1.0"],
    ["prestia-bank:account:XXXX468:JPY", "2026-08-10", "500", "prestia-bank-statement@1.0.1"],
  ]);

  // Publish every activity page as 1.0.0 stored it: the same rows with neither key nor view.
  const pages = (
    await env.DB.prepare(
      "SELECT parse_run_id AS id FROM published_parse_runs WHERE parser_name='prestia-bank-activity' AND parser_version='1.1.0' ORDER BY parse_run_id",
    ).all<{ id: number }>()
  ).results;
  const columns = (
    await env.DB.prepare("SELECT name FROM pragma_table_info('transaction_observations')").all<{
      name: string;
    }>()
  ).results
    .map((column) => column.name)
    .filter((name) => !["id", "parse_run_id", "extra_json"].includes(name))
    .join(",");
  for (const page of pages) {
    const old = await env.DB.prepare(
      "INSERT INTO parse_runs(fetch_artifact_id,parser_name,parser_version,parsed_at,status) SELECT fetch_artifact_id,parser_name,'1.0.0',parsed_at,'ok' FROM parse_runs WHERE id=? RETURNING id",
    )
      .bind(page.id)
      .first<{ id: number }>();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO transaction_observations(parse_run_id,extra_json,${columns}) SELECT ?,json_remove(extra_json,'$._kogane.movementKey','$._kogane.sourceView'),${columns} FROM transaction_observations WHERE parse_run_id=? ORDER BY id`,
      ).bind(old!.id, page.id),
      env.DB.prepare(
        "UPDATE published_parse_runs SET parse_run_id=?,parser_version='1.0.0' WHERE parse_run_id=?",
      ).bind(old!.id, page.id),
    ]);
  }
  expect(await shown()).toEqual(
    keyed.map((row) => row.map((value) => value?.replace("activity@1.1.0", "activity@1.0.0"))),
  );

  // The next day's run holds the statement alone: the activity rows still win.
  const later = await prestiaBankRunPlan({
    runId: "prestia-bank-synthetic-statements-3",
    startedAt: "2026-10-07T06:00:00.000Z",
    completedAt: "2026-10-07T06:00:09.000Z",
    version: "prestia-bank-collector-v1",
    body: sanitizePrestiaBankPage(prestiaBankHtml()),
    signoffFailed: false,
    activity: [],
    statements: [{ issueMonth: "2026-09", bytes: statement }],
  });
  expect((await persistRun(env.EVIDENCE, later)).outcome).toBe("persisted");
  await registerCollectionRun(env, {
    source: "prestia-bank",
    runId: "prestia-bank-synthetic-statements-3",
  });
  expect(await sweep(env)).toMatchObject({ parsed: 2, error: 0 });
  expect(await shown()).toEqual(
    keyed.map((row) => row.map((value) => value?.replace("activity@1.1.0", "activity@1.0.0"))),
  );
}, 30_000);

test("the key derived for a 1.0.0 row is the one 1.1.0 writes, whatever the amount's scale", () => {
  const sql = transactionsSql({}, 0).sql;
  const derived =
    /capture\.parser_version = '1\.0\.0'\n\s*THEN json_array\(capture\.source_id, 'prestia-deposit-movement', (\([\s\S]*?ELSE t\.amount_text END\)\))\)\n/u.exec(
      sql,
    )![1]!;
  const db = new Database(":memory:");
  db.run(
    "CREATE TABLE transaction_observations(id INTEGER PRIMARY KEY,parse_run_id INTEGER,source_account TEXT,as_of TEXT,amount_text TEXT)",
  );
  const amounts = ["1.50", "1.5", "-1.5", "1.500", "100", "100.00", "0.05", "-2010.10", "10", "1"];
  const expected: string[] = [];
  for (const [run, accountNumber, currency] of [
    [1, "1357468", "JPY"],
    [2, "13571357", "USD"],
  ] as const) {
    const key = prestiaMovementKeys();
    for (const date of ["2026-09-10", "2026-09-11"])
      for (const amountText of amounts) {
        db.run(
          "INSERT INTO transaction_observations(parse_run_id,source_account,as_of,amount_text) VALUES(?,?,?,?)",
          [
            run,
            `prestia-bank:account:${accountNumber}:${currency}`,
            `${date}T00:00:00+09:00`,
            amountText,
          ],
        );
        expected.push(key({ accountNumber, currency, date, amountText }));
      }
  }
  const keys = db
    .query<{ key: string }, []>(
      `SELECT ${derived} AS key FROM transaction_observations t ORDER BY id`,
    )
    .all();
  expect(keys.map((row) => row.key)).toEqual(expected);
  db.close();
});
