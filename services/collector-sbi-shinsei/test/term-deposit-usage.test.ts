import { expect, test } from "bun:test";
import { parseCollectionHandoff } from "../src/local/windows-chrome-collector";
import { buildSharedRunPlan } from "../src/shared-collection";
import { termDepositUsage } from "../src/term-deposit-usage";
import { foreignHoldings } from "./foreign-holdings-fixture";

const ROW = { synthetic: "1" };
const outcomes = (reports: readonly { reportRef: string; outcome: string }[]) =>
  Object.fromEntries(reports.map(({ reportRef, outcome }) => [reportRef, outcome]));

test.each([
  ["both lists empty", { tdDetails: [], sdDetails: [] }, "success"],
  ["a time deposit", { tdDetails: [ROW], sdDetails: [] }, "partial"],
  ["a structured deposit", { tdDetails: [], sdDetails: [ROW] }, "partial"],
  ["a time deposit without the other list", { tdDetails: [ROW] }, "partial"],
  ["one list missing", { tdDetails: [] }, "failed"],
  ["a list that is no array", { tdDetails: [], sdDetails: null }, "failed"],
  ["no list", {}, "failed"],
])("%s reads the same in yen and in foreign currency", (_name, lists, outcome) => {
  expect(
    outcomes(
      termDepositUsage({
        yenDeposit: { responseParam: lists },
        foreignHoldings: JSON.stringify(foreignHoldings(lists)),
      }),
    ),
  ).toEqual({
    "usage-check.foreign-term-deposit": outcome,
    "usage-check.yen-term-deposit": outcome,
  });
});

const empty = foreignHoldings({ tdDetails: [], sdDetails: [] });
test.each([
  ["not sent", undefined],
  ["not read", ""],
  ["no JSON", "<html>synthetic</html>"],
  ["null", "null"],
  ["a provider error", JSON.stringify({ ...empty, header: { adapterResultCode: "1" } })],
  ["no overview", JSON.stringify({ ...empty, responseParam: {} })],
])("a foreign answer that is %s is unreadable, and so is a missing yen one", (_name, raw) => {
  expect(outcomes(termDepositUsage({ yenDeposit: undefined, foreignHoldings: raw }))).toEqual({
    "usage-check.foreign-term-deposit": "failed",
    "usage-check.yen-term-deposit": "failed",
  });
});

test("a yen contract keeps the run whole and reaches the terminal as in use", async () => {
  const fixtures = await Bun.file(`${import.meta.dir}/fixtures/core-responses.json`).json();
  fixtures.yenDeposit.responseParam.tdDetails = [ROW];
  const result = parseCollectionHandoff(
    {
      ok: true,
      responses: Object.fromEntries(
        ["topBalances", "balanceSummary", "exchangeRate", "yenDeposit"].map((key) => [
          key,
          JSON.stringify(fixtures[key]),
        ]),
      ),
      foreignHoldings: JSON.stringify(empty),
    },
    new Date("2099-01-15T03:00:00Z"),
  );
  expect(result.failures).toEqual([]);
  expect(result.artifacts.map((artifact) => artifact.filename)).toContain(
    "raw-yen-deposit-account.json",
  );
  const plan = await buildSharedRunPlan({
    artifacts: result.artifacts,
    usageChecks: result.usageChecks,
    manifest: {
      schemaVersion: "synthetic-v1",
      source: "sbi-shinsei",
      runId: "synthetic-run",
      startedAt: "2099-01-15T03:00:00Z",
      completedAt: "2099-01-15T03:01:00Z",
      liveReadsEnabled: true,
      status: "success",
      failures: [],
      artifacts: [],
    },
    identity: { attemptId: "synthetic-attempt" },
  });
  expect(plan.run.units).toEqual([]);
  expect(plan.run.reports).toEqual([
    {
      reportRef: "usage-check.foreign-term-deposit",
      reportKind: "usage-check",
      scope: "run",
      outcome: "success",
    },
    {
      reportRef: "usage-check.yen-term-deposit",
      reportKind: "usage-check",
      scope: "run",
      outcome: "partial",
    },
  ]);
});
