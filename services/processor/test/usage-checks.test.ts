// Usage check answers at registration (ADR 0152): a terminal's `usage-check`
// reports become the held answers of `usage_check_state`, and nothing else
// about the run changes, whatever they say. Synthetic throughout.
import { beforeAll, expect, test } from "bun:test";
import { registerTerminal } from "../../../packages/application/src/collection/index.ts";
import type { TerminalRunFields } from "../../../packages/collection/src/manifest.ts";
import {
  usageCheckReport,
  type UsageCheckResult,
} from "../../../packages/collection/src/usage-check.ts";
import { fullCoreDatabase } from "../../../packages/storage-d1/test/sqlite.ts";
import {
  CLIENT,
  collectionHarness,
  persistSyntheticRun,
  rows,
  SOURCE,
  type CollectionHarness,
} from "./collection-harness.ts";

beforeAll(() => {
  fullCoreDatabase().close();
}, 60_000);

const register = (harness: CollectionHarness, runId = "run-001") =>
  registerTerminal({
    env: harness.env,
    bucket: harness.env.EVIDENCE,
    clientId: CLIENT,
    source: SOURCE,
    runId,
    now: () => new Date("2026-09-02T00:00:00.000Z"),
  });

const held = (harness: CollectionHarness) =>
  rows(
    harness.db,
    `SELECT check_name, scope, answer, answered_at, conclusive_answer
       FROM usage_check_state WHERE source_id = ? ORDER BY check_name, scope`,
    SOURCE,
  );

const checked = (
  result: UsageCheckResult,
  overrides: Partial<TerminalRunFields> = {},
): Partial<TerminalRunFields> => ({
  units: [{ unitKey: "unit-1", unitKind: "account", artifactCount: 0, coverageStatus: "complete" }],
  reports: [
    { reportRef: "terminal", reportKind: "terminal", scope: "run", outcome: "success" },
    usageCheckReport("term-deposit", result),
  ],
  ...overrides,
});

/** Everything the run became in CORE that a reader could judge it by. */
const registeredAs = (harness: CollectionHarness) => ({
  runs: rows(harness.db, "SELECT source_id, status FROM observation_fetch_runs"),
  units: rows(harness.db, "SELECT unit_kind, unit_key FROM fetch_units"),
  unitReports: rows(harness.db, "SELECT normalized_outcome FROM fetch_unit_reports"),
  runReports: rows(harness.db, "SELECT report_kind, normalized_outcome FROM fetch_run_reports"),
  artifacts: rows(harness.db, "SELECT artifact_key FROM fetch_artifacts ORDER BY artifact_key"),
});

test("each answer is held, and the run registers exactly as without the check", async () => {
  const plain = collectionHarness();
  const { reports: _reports, ...without } = checked("unused");
  await persistSyntheticRun(plain, { run: without });
  expect((await register(plain)).outcome).toBe("registered");
  expect(held(plain)).toEqual([]);
  for (const result of ["unused", "in_use", "unreadable"] as const) {
    const harness = collectionHarness();
    await persistSyntheticRun(harness, { run: checked(result) });
    expect((await register(harness)).outcome).toBe("registered");
    expect(registeredAs(harness)).toEqual(registeredAs(plain));
    expect(held(harness)).toEqual([
      {
        check_name: "term-deposit",
        scope: "",
        answer: result,
        answered_at: "2026-09-01T00:01:00.000Z",
        conclusive_answer: result === "unreadable" ? null : result,
      },
    ]);
  }
});

test("two runs that each see one card keep both answers, and an older run registered later changes none", async () => {
  const harness = collectionHarness();
  const card = (scope: string, result: UsageCheckResult) => [
    usageCheckReport("card-loan", result, scope),
  ];
  await persistSyntheticRun(harness, {
    run: { runId: "run-b1", reports: card("card-1", "in_use") },
  });
  await persistSyntheticRun(harness, {
    run: { runId: "run-b2", reports: card("card-2", "unused") },
  });
  await persistSyntheticRun(harness, {
    run: {
      runId: "run-a1",
      startedAt: "2026-08-31T00:00:00.000Z",
      completedAt: "2026-08-31T00:01:00.000Z",
      reports: card("card-1", "unused"),
    },
  });
  for (const runId of ["run-b1", "run-b2", "run-a1"])
    expect((await register(harness, runId)).outcome).toBe("registered");
  expect(held(harness)).toMatchObject([
    { scope: "card-1", answer: "in_use", answered_at: "2026-09-01T00:01:00.000Z" },
    { scope: "card-2", answer: "unused" },
  ]);
});

test("a failed run that captured nothing still says what its checks saw", async () => {
  const harness = collectionHarness();
  await persistSyntheticRun(harness, {
    run: {
      providerOutcome: "failed",
      safeErrorCode: "synthetic_failure",
      reports: [usageCheckReport("term-deposit", "in_use")],
    },
    artifacts: [],
  });
  expect(await register(harness)).toMatchObject({
    outcome: "blocked",
    code: "provider_run_failed",
  });
  expect(held(harness)).toMatchObject([{ check_name: "term-deposit", answer: "in_use" }]);
});

test("a terminal registered twice holds its answer once", async () => {
  const harness = collectionHarness();
  await persistSyntheticRun(harness, { run: checked("in_use") });
  await register(harness);
  expect((await register(harness)).outcome).toBe("already_registered");
  expect(held(harness)).toHaveLength(1);
});

test("a source CORE has no active row for is blocked as such, and nothing is held", async () => {
  const harness = collectionHarness();
  harness.db.query("UPDATE sources SET active = 0 WHERE id = ?").run(SOURCE);
  await persistSyntheticRun(harness, { run: checked("in_use") });
  expect(await register(harness)).toMatchObject({ outcome: "blocked", code: "source_undeclared" });
  expect(held(harness)).toEqual([]);
});
