import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { sbiShinseiSavingsActivity as parser } from "../src/parsers/sbi-shinsei-savings-activity.ts";
import type { ArtifactMeta } from "../src/types.ts";
import { FIXTURES_ROOT } from "./fixture-root.ts";

const file = join(FIXTURES_ROOT, "sbi-shinsei-parser-boundaries/savings-activity.json");
const fixture = async () => JSON.parse(await readFile(file, "utf8"));
const meta: ArtifactMeta = {
  id: 1,
  sourceId: "sbi-shinsei-bank",
  dataset: "savings-activity",
  mime: "application/json",
  runStatus: "success",
  runFailureCount: 0,
  fetchedAt: "2099-01-15T03:00:00Z",
  url: null,
  sha256: "0".repeat(64),
};
const parse = (value: unknown, artifact = meta) =>
  parser.parse(new TextEncoder().encode(JSON.stringify(value)), artifact);

test("reads all money rows beyond the visible enrichment page with exact native amounts", async () => {
  const input = await fixture(),
    result = parse(input);
  expect(result.observations).toHaveLength(31);
  expect(result.coverage?.[0]).toMatchObject({
    completeness: "complete",
    observedCount: 31,
    expectedCount: null,
  });
  expect(result.observations[1]).toMatchObject({
    amountText: "-200",
    amountMinor: -200,
    currency: "JPY",
    externalId: "synthetic-ref-1",
    sourceAccount: "sbi-shinsei:000000000000001",
    extra: { _kogane: { identityOrigin: "provider-id", sourceView: "historical" } },
  });
  input.scope.currency = "USD";
  input.scope.productCode = "621";
  input.response.responseParam.activity.responseParam.currency = "USD";
  input.response.responseParam.activity.responseParam.activityDetails[0].credit = "1.23";
  expect(parse(input).observations[0]).toMatchObject({
    currency: "USD",
    amountText: "1.23",
    amountMinor: 123,
  });
});

test("a row dated after the period's end is left for the run that has it posted", async () => {
  const input = await fixture();
  const rows = input.response.responseParam.activity.responseParam.activityDetails;
  // The scope ends on 2099-01-15; the fourteenth day after it is still accepted.
  rows[0].postingDate = "2099/01/18";
  rows[2].postingDate = "2099/01/29";
  const result = parse(input);
  const references = result.observations.map((row) => (row as { externalId?: string }).externalId);
  expect(references).toHaveLength(29);
  expect(references).not.toContain(rows[0].txnReferenceNo);
  expect(references).not.toContain(rows[2].txnReferenceNo);
  // The rows after a skipped one keep their own place in the stored answer.
  expect(result.observations[0]).toMatchObject({
    externalId: rows[1].txnReferenceNo,
    rawLocator: "json:$.response.responseParam.activity.responseParam.activityDetails[1]",
  });
  const issue = { code: "row_unreadable", severity: "info", impact: "none" };
  expect(result.issues).toMatchObject([issue, issue]);
  expect(result.coverage?.[0]).toMatchObject({ completeness: "complete", observedCount: 29 });

  // Posted: the same reference is read once the period reaches its date.
  rows[0].postingDate = "2099/01/15";
  expect(parse(input).observations[0]).toMatchObject({
    externalId: rows[0].txnReferenceNo,
    asOf: "2099-01-15",
  });

  // Nothing posted in the period: complete and empty, with an issue per row.
  const none = await fixture();
  for (const row of none.response.responseParam.activity.responseParam.activityDetails)
    row.postingDate = "2099/01/18";
  const empty = parse(none);
  expect(empty.observations).toEqual([]);
  expect(empty.issues).toHaveLength(31);
  expect(empty.coverage?.[0]).toMatchObject({
    completeness: "complete",
    observedCount: 0,
    absenceMeaning: "complete-empty",
  });

  // A date no run of bank holidays explains is a wrong answer.
  rows[0].postingDate = "2099/01/30";
  expect(() => parse(input)).toThrow();
});

test("observed empty status binds the no-echo response to its requested account and range", async () => {
  const input = await fixture();
  const block = input.response.responseParam.activity;
  block.errorInfo.statusID = "30024";
  for (const field of Object.keys(block.responseParam))
    block.responseParam[field] = field === "activityDetails" ? [] : "";
  delete input.response.responseParam.memoInquiry;
  delete input.response.responseParam.summaryColumnTransformation;
  expect(parse(input).coverage?.[0]).toMatchObject({
    completeness: "complete",
    observedCount: 0,
    absenceMeaning: "complete-empty",
  });
  block.errorInfo.statusID = "30224";
  expect(() => parse(input)).toThrow();
});

test("rejects changed status, unknown keys, duplicates, invalid rows and mismatched request context", async () => {
  const mutations = [
    (i: any) => {
      i.response.responseParam.activity.errorInfo.statusID = "99999";
    },
    (i: any) => {
      i.response.responseParam.activity.responseParam.purgeflag = "N";
    },
    (i: any) => {
      i.response.responseParam.activity.responseParam.total = "32";
    },
    (i: any) => {
      i.response.responseParam.activity.responseParam.accountNo = "000000000000002";
    },
    (i: any) => {
      i.response.responseParam.activity.responseParam.currency = "EUR";
    },
    (i: any) => {
      i.response.responseParam.activity.responseParam.activityDetails[0].postingDate = "2096/12/31";
    },
    (i: any) => {
      i.response.responseParam.activity.responseParam.activityDetails[0].credit = "-1";
    },
    (i: any) => {
      i.response.responseParam.activity.responseParam.activityDetails.push(
        i.response.responseParam.activity.responseParam.activityDetails[0],
      );
    },
    (i: any) => {
      i.response.responseParam.memoInquiry.responseParam.memoInquiryDetails.pop();
    },
  ];
  for (const change of mutations) {
    const input = await fixture();
    change(input);
    expect(() => parse(input)).toThrow();
  }
});

test("successful unit survives another account's partial parent, but an unadmitted run does not", async () => {
  const input = await fixture();
  expect(() => parse(input, { ...meta, runStatus: "partial", runFailureCount: 1 })).toThrow();
  expect(
    parse(input, {
      ...meta,
      runStatus: "partial",
      runFailureCount: 1,
      unitScopeEligibility: "unit-independent-v1",
      fetchUnitKey: "savings-synthetic",
    }).observations,
  ).toHaveLength(31);
});
