// A Mizuho run of the account list plus the first history page of each of its
// ten accounts, eleven artifacts, built by the collector's own `mizuhoRunPlan`,
// registers in one invocation of the per-invocation operation budget (#250).
// The largest run, which adds each account's statement CSV and PDF (31
// artifacts, ADR 0136), registers by resuming in a further invocation, never
// failing. So does that run with 40 more pages, the most a run reads for
// histories that do not fit on one page (71 artifacts). A partial run, with a failed unit for each account past that limit,
// persists and registers too. Synthetic HTML and file bytes only.
import { beforeAll, expect, test } from "bun:test";
import {
  REGISTRATION_OPERATION_BUDGET,
  RegistrationBudget,
  registerTerminal,
} from "../../../packages/application/src/collection/index.ts";
import { persistRun } from "../../../packages/collection/src/writer.ts";
import { sanitizeMizuhoPage } from "../../../packages/parsers/src/parsers/mizuho-html.ts";
import {
  mizuhoAccountCard,
  mizuhoAccountHtml,
  mizuhoEmptyHistoryHtml,
  mizuhoHistoryHtml,
} from "../../../packages/parsers/test/mizuho-fixture.ts";
import type { MizuhoArtifact } from "../../collector-mizuho/src/client.ts";
import { mizuhoRunPlan } from "../../collector-mizuho/src/storage.ts";
import { CLIENT, collectionHarness } from "./collection-harness.ts";
import { fullCoreDatabase } from "../../../packages/storage-d1/test/sqlite.ts";

// The first build of the migrated CORE image runs every migration; pay it
// here under its own budget, not inside whichever test first asks for a copy
// (see packages/storage-d1/test/sqlite.ts).
beforeAll(() => {
  fullCoreDatabase().close();
}, 60_000);

const ACCOUNTS = 10;
const account = (index: number) => String(1_234_560 + index);

async function persistedRun(pastLimit: number, statements = false, periodPages = 0) {
  const harness = collectionHarness();
  harness.db.exec(`
    INSERT OR IGNORE INTO producers (id, kind, display_name)
      VALUES ('collector-mizuho-bank', 'collector', 'Mizuho collector');
    INSERT INTO producer_sources (producer_id, source_id)
      VALUES ('collector-mizuho-bank', 'mizuho-bank');
    INSERT INTO ingest_client_producers (ingest_client_id, producer_id)
      VALUES ('${CLIENT}', 'collector-mizuho-bank');
    INSERT INTO ingest_client_routes (ingest_client_id, producer_id, source_id)
      VALUES ('${CLIENT}', 'collector-mizuho-bank', 'mizuho-bank');
  `);
  const cards = Array.from({ length: ACCOUNTS }, (_, index) =>
    mizuhoAccountCard(String(index).padStart(3, "0"), `001-${account(index)}`),
  ).join("");
  const artifacts: MizuhoArtifact[] = [
    {
      artifactKey: "account-list.html",
      unitKey: "account-list",
      dataset: "mizuho-account-list-html",
      body: sanitizeMizuhoPage(mizuhoAccountHtml(cards)),
      mediaType: "text/html",
      partial: false,
    },
    ...Array.from({ length: ACCOUNTS }, (_, index) => ({
      artifactKey: `ordinary/001-${account(index)}/history/1-1.html`,
      unitKey: `ordinary:001:${account(index)}:page:1:1`,
      dataset: "mizuho-ordinary-history-html" as const,
      body: sanitizeMizuhoPage(mizuhoHistoryHtml().replace("1234567", account(index))),
      mediaType: "text/html" as const,
      partial: false,
    })),
    ...Array.from({ length: periodPages }, (_, index): MizuhoArtifact => {
      const day = new Date(Date.UTC(2026, 6, 1 + index))
        .toISOString()
        .slice(0, 10)
        .replaceAll("-", "");
      return {
        artifactKey: `ordinary/001-${account(0)}/history/${day}-${day}/empty.html`,
        unitKey: `ordinary:001:${account(0)}:period:${day}:${day}:page:empty`,
        dataset: "mizuho-ordinary-history-html",
        body: sanitizeMizuhoPage(mizuhoEmptyHistoryHtml().replace("1234567", account(0))),
        mediaType: "text/html",
        partial: false,
      };
    }),
    ...(statements
      ? Array.from({ length: ACCOUNTS }, (_, index) =>
          (["csv", "pdf"] as const).map((kind): MizuhoArtifact => ({
            artifactKey: `ordinary/001-${account(index)}/statement/20260701-20260901.${kind}`,
            unitKey: `ordinary:001:${account(index)}:statement-${kind}:20260701:20260901`,
            dataset: `mizuho-ordinary-statement-${kind}`,
            body:
              kind === "pdf"
                ? new TextEncoder().encode(`%PDF-1.4 synthetic ${index}`)
                : new Uint8Array([0x8e, 0x78, 0x93, 0x58, 0x96, 0xbc, 0x2c, 0x30 + index]),
            mediaType: kind === "csv" ? "text/csv" : "application/pdf",
            partial: false,
          })),
        ).flat()
      : []),
  ];
  const plan = await mizuhoRunPlan({
    runId: "mizuho-run-001",
    startedAt: "2026-09-01T00:00:00.000Z",
    completedAt: "2026-09-01T00:01:00.000Z",
    version: "mizuho-collector-v1",
    artifacts,
    failedUnits: Array.from(
      { length: pastLimit },
      (_, index) => `ordinary:001:${account(ACCOUNTS + index)}`,
    ),
    partial: pastLimit > 0,
    failed: false,
  });
  const artifactCount = ACCOUNTS * (statements ? 3 : 1) + 1 + periodPages;
  expect(plan.artifacts).toHaveLength(artifactCount);
  expect(plan.run.units).toHaveLength(artifactCount + pastLimit);
  expect((await persistRun(harness.bucket, plan)).outcome).toBe("persisted");
  const register = async () => {
    const budget = new RegistrationBudget(REGISTRATION_OPERATION_BUDGET);
    const outcome = await registerTerminal({
      env: { DB: harness.env.DB, EVIDENCE: harness.env.EVIDENCE },
      bucket: harness.env.EVIDENCE,
      clientId: CLIENT,
      source: "mizuho-bank",
      runId: "mizuho-run-001",
      budget,
    });
    expect(budget.used).toBeLessThanOrEqual(REGISTRATION_OPERATION_BUDGET);
    return outcome;
  };
  const count = (sql: string) => (harness.db.query(sql).get() as { n: number }).n;
  return { plan, register, count, artifactCount };
}

test("a Mizuho run at the collector's account limit registers in one invocation", async () => {
  const { plan, register, count } = await persistedRun(0);
  expect(plan.run.providerOutcome).toBe("success");
  expect(await register()).toMatchObject({ outcome: "registered", artifacts: ACCOUNTS + 1 });
  expect(count("SELECT count(*) AS n FROM fetch_run_seals")).toBe(1);
  expect(count("SELECT count(*) AS n FROM fetch_artifacts WHERE source_id='mizuho-bank'")).toBe(
    ACCOUNTS + 1,
  );
});

test("a partial Mizuho run with accounts past the limit persists and registers", async () => {
  // The manifest refuses a non-success run without a run-level safe error
  // code; before the collector named one, every partial run failed to persist.
  const pastLimit = 15;
  const { plan, register, count } = await persistedRun(pastLimit);
  expect(plan.run).toMatchObject({
    providerOutcome: "partial",
    coverageStatus: "partial",
    safeErrorCode: "collection-unit-failed",
  });
  // Extra units may take a second invocation; the budget resumes, never fails.
  let outcome = await register();
  for (let invocation = 1; outcome.outcome === "pending" && invocation < 3; invocation++)
    outcome = await register();
  expect(outcome).toMatchObject({ outcome: "registered", artifacts: ACCOUNTS + 1 });
  expect(count("SELECT count(*) AS n FROM fetch_run_seals")).toBe(1);
  expect(count("SELECT count(*) AS n FROM fetch_units")).toBe(ACCOUNTS + 1 + pastLimit);
});

test("the largest Mizuho run, with every account's statement files, registers by resuming", async () => {
  const { plan, register, count, artifactCount } = await persistedRun(0, true);
  expect(artifactCount).toBe(31);
  expect(plan.run.providerOutcome).toBe("success");
  let outcome = await register();
  let invocations = 1;
  for (; outcome.outcome === "pending" && invocations < 3; invocations++)
    outcome = await register();
  expect(outcome).toMatchObject({ outcome: "registered", artifacts: artifactCount });
  expect(invocations).toBeLessThanOrEqual(2);
  expect(
    count(
      "SELECT count(*) AS n FROM fetch_artifacts WHERE source_id='mizuho-bank' AND artifact_role='provider_export'",
    ),
  ).toBe(ACCOUNTS * 2);
});

test("the largest Mizuho run with the most shorter periods registers by resuming", async () => {
  const { register, count, artifactCount } = await persistedRun(0, true, 40);
  expect(artifactCount).toBe(71);
  let outcome = await register();
  let invocations = 1;
  for (; outcome.outcome === "pending" && invocations < 8; invocations++)
    outcome = await register();
  expect(outcome).toMatchObject({ outcome: "registered", artifacts: artifactCount });
  expect(count("SELECT count(*) AS n FROM fetch_run_seals")).toBe(1);
});
