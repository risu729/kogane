import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { inspectSavingsPeriod } from "../../../packages/parsers/src/sbi-shinsei-period-contract.ts";
import { diagnoseSavingsPeriod } from "../src/period-diagnosis";
import { parseSavingsHistory } from "../src/savings-activity";

const fixture = () =>
  JSON.parse(
    readFileSync(
      `${import.meta.dir}/../../../tests/fixtures/observation-pipeline/sbi-shinsei-parser-boundaries/savings-activity.json`,
      "utf8",
    ),
  );
const activity = (response: any) => response.responseParam.activity;
const rows = (response: any) => activity(response).responseParam.activityDetails;
const memo = (response: any) => response.responseParam.memoInquiry.responseParam.memoInquiryDetails;

// Each mutation is one way the selected-period contract refuses an answer, and
// the closed check the diagnosis must name for it.
const cases: [string, (response: any) => void, Record<string, unknown>][] = [
  ["root-shape", (r) => (r.extra = ""), { check: "root-shape" }],
  [
    "request-not-empty",
    (r) => r.requestParam.accountActivityDetails.push({}),
    { check: "request-not-empty" },
  ],
  [
    "adapter-result-code",
    (r) => (r.header.adapterResultCode = "1"),
    { check: "adapter-result-code" },
  ],
  [
    "response-shape",
    (r) => delete r.responseParam.sysTimeForCsvDownload,
    { check: "response-shape" },
  ],
  [
    "activity-wrapper-shape",
    (r) => delete activity(r).errorInfo,
    { check: "activity-wrapper-shape" },
  ],
  ["activity-shape", (r) => (activity(r).responseParam.type = 1), { check: "activity-shape" }],
  [
    "activity-status with a provider code",
    (r) => (activity(r).errorInfo.statusID = "30013"),
    { check: "activity-status", providerStatus: "30013" },
  ],
  [
    "activity-status without a code",
    (r) => (activity(r).errorInfo.statusID = "E"),
    { check: "activity-status" },
  ],
  [
    "empty-not-blank",
    (r) => (activity(r).errorInfo.statusID = "30024"),
    { check: "empty-not-blank" },
  ],
  ["purge-flag", (r) => (activity(r).responseParam.purgeflag = "N"), { check: "purge-flag" }],
  ["rows-empty", (r) => (activity(r).responseParam.activityDetails = []), { check: "rows-empty" }],
  [
    "scope-to-date earlier",
    (r) => (activity(r).responseParam.toDate = "2099/01/13"),
    { check: "scope-to-date", dayOffset: -2 },
  ],
  [
    "scope-from-date",
    (r) => (activity(r).responseParam.fromDate = "2097/01/02"),
    { check: "scope-from-date", dayOffset: 1 },
  ],
  [
    "scope-currency",
    (r) => (activity(r).responseParam.currency = "USD"),
    { check: "scope-currency" },
  ],
  [
    "scope-account",
    (r) => (activity(r).responseParam.accountNo = "000000000000002"),
    { check: "scope-account" },
  ],
  [
    "row-posting-date-after-to",
    (r) => (rows(r)[3].postingDate = "2099/01/30"),
    { check: "row-posting-date-after-to", dayOffset: 15 },
  ],
  [
    "row-posting-date-before-from",
    (r) => (rows(r)[0].postingDate = "2096/12/31"),
    { check: "row-posting-date-before-from", dayOffset: -1 },
  ],
  [
    "memo-status",
    (r) => (r.responseParam.memoInquiry.errorInfo.statusID = "30013"),
    { check: "memo-status" },
  ],
  [
    "row-amount-side",
    (r) => {
      rows(r)[0].credit = "";
      rows(r)[0].debit = "";
    },
    { check: "row-amount-side" },
  ],
  ["row-shape", (r) => (rows(r)[0].memo = ""), { check: "row-shape" }],
  [
    "row-reference-duplicate",
    (r) => (rows(r)[1].txnReferenceNo = rows(r)[0].txnReferenceNo),
    { check: "row-reference-duplicate" },
  ],
  ["memo-count", (r) => memo(r).pop(), { check: "memo-count" }],
  [
    "memo-entry",
    (r) => (memo(r)[0].txnReferenceNo = "synthetic-unknown-ref"),
    { check: "memo-entry" },
  ],
  [
    "transformation-wrapper-shape",
    (r) => delete r.responseParam.summaryColumnTransformation,
    { check: "transformation-wrapper-shape" },
  ],
];

test("the unchanged fixture passes the contract, so nothing is named", () => {
  const input = fixture();
  expect(() => inspectSavingsPeriod(input.response, input.scope)).not.toThrow();
  expect(diagnoseSavingsPeriod(input.response, input.scope)).toEqual({ check: "unclassified" });
});

test("a row dated on a coming business day is kept with the answer", () => {
  const input = fixture();
  rows(input.response)[0].postingDate = "2099/01/18";
  rows(input.response)[1].postingDate = "2099/01/29";
  expect(diagnoseSavingsPeriod(input.response, input.scope)).toEqual({ check: "unclassified" });
  const result = parseSavingsHistory(
    {
      fromDate: input.scope.fromDate,
      toDate: input.scope.toDate,
      accounts: [
        {
          accountNo: input.scope.accountNo,
          currency: input.scope.currency,
          productCode: input.scope.productCode,
          raw: JSON.stringify(input.response),
        },
      ],
    },
    { responseParam: { overview: { responseParam: { savingsDetails: [input.scope] } } } },
    new Date("2099-01-15T03:00:00Z"),
  );
  expect(result.failures).toEqual([]);
  expect(result.artifacts.map((artifact) => artifact.dataset)).toEqual([
    "period-activity-capture",
    "savings-activity",
  ]);
  // The stored answer still holds the row the parser leaves for later.
  expect(String(result.artifacts[0]!.body)).toContain("2099/01/18");
});

for (const [name, mutate, expected] of cases) {
  test(`a refused answer names its check: ${name}`, () => {
    const input = fixture();
    mutate(input.response);
    // The diagnosis must agree with the contract it explains.
    expect(() => inspectSavingsPeriod(input.response, input.scope)).toThrow();
    expect(diagnoseSavingsPeriod(input.response, input.scope)).toEqual(expected as never);
  });
}

test("the history failure carries the step and the closed check, never provider values", () => {
  const input = fixture();
  activity(input.response).responseParam.toDate = "2099/01/13";
  const result = parseSavingsHistory(
    {
      fromDate: input.scope.fromDate,
      toDate: input.scope.toDate,
      accounts: [
        {
          accountNo: input.scope.accountNo,
          currency: input.scope.currency,
          productCode: input.scope.productCode,
          raw: JSON.stringify(input.response),
        },
      ],
    },
    { responseParam: { overview: { responseParam: { savingsDetails: [input.scope] } } } },
    new Date("2099-01-15T03:00:00Z"),
  );
  expect(result.artifacts).toHaveLength(0);
  const { historyScope: _scope, ...logged } = result.failures[0]!;
  expect(logged).toEqual({
    operation: "read:history-0001",
    errorType: "ResponseSchemaError",
    message: "provider_response_invalid",
    diagnostics: { stage: "history-contract", contractCheck: "scope-to-date", dayOffset: -2 },
  });
  expect(JSON.stringify(logged)).not.toContain(input.scope.accountNo);
});

test("an answer that is not JSON is named by its step", () => {
  const input = fixture();
  const result = parseSavingsHistory(
    {
      fromDate: input.scope.fromDate,
      toDate: input.scope.toDate,
      accounts: [
        {
          accountNo: input.scope.accountNo,
          currency: input.scope.currency,
          productCode: input.scope.productCode,
          raw: "{",
        },
      ],
    },
    { responseParam: { overview: { responseParam: { savingsDetails: [input.scope] } } } },
    new Date("2099-01-15T03:00:00Z"),
  );
  expect(result.failures[0]!.diagnostics).toEqual({ stage: "history-json" });
});
