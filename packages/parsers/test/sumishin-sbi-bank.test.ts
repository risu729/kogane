import { describe, expect, test } from "bun:test";
import { snapshotEligibility } from "../../domain/src/coverage.ts";
import { resolveMetric } from "../../domain/src/metrics.ts";
import { classifyActivity } from "../../observation-shared/src/activity-semantics.ts";
import { classifyBalance } from "../../observation-shared/src/balance-semantics.ts";
import { PARSERS } from "../src/parsers/registry.ts";
import {
  sumishinSbiBankActivity,
  sumishinSbiBankBalance,
} from "../src/parsers/sumishin-sbi-bank.ts";
import type { ArtifactMeta, Parser } from "../src/types.ts";
import {
  sumishinSbiBalance,
  sumishinSbiEmptyMonth,
  sumishinSbiMonth,
} from "./sumishin-sbi-bank-fixture.ts";

const ACCOUNT = "sumishin-sbi-bank:main:ordinary:JPY";
const REFUSED = "sumishin_sbi_shape_unsupported";

const meta = (parser: Parser): ArtifactMeta => ({
  id: 1,
  sourceId: "sumishin-sbi-bank",
  runStatus: "success",
  runFailureCount: 0,
  url: null,
  mime: "application/json",
  fetchedAt: "2096-03-01T00:00:00.000Z",
  sha256: "0".repeat(64),
  ...(parser === sumishinSbiBankActivity
    ? {
        dataset: "activity",
        period: "2096-02",
        fetchUnitKey: "activity:JPY:2096-02",
        artifactKey: "activity/JPY/2096-02.json",
      }
    : { dataset: "balance", fetchUnitKey: "balance", artifactKey: "balance.json" }),
});
const parse = (parser: Parser, value: unknown, overrides: Partial<ArtifactMeta> = {}) =>
  parser.parse(new TextEncoder().encode(JSON.stringify(value)), { ...meta(parser), ...overrides });

for (const [parser, value] of [
  [sumishinSbiBankBalance, sumishinSbiBalance()],
  [sumishinSbiBankActivity, sumishinSbiMonth()],
] as const) {
  describe(parser.name, () => {
    test("binds the source, dataset, unit, file and month before reading", () => {
      expect(PARSERS.filter((candidate) => candidate.accepts(meta(parser)))).toEqual([parser]);
      for (const change of [
        { sourceId: "sbi-shinsei-bank" },
        { dataset: "points" },
        { mime: "text/html" },
        { url: "https://example.invalid" },
        { artifactKey: "other.json" },
        { fetchUnitKey: null },
        { fetchUnitKey: "activity:USD:2096-02" },
        { period: "2096-01" },
        { statementState: "confirmed" },
        { runFailureCount: 1 },
        { runStatus: "partial", runFailureCount: 1 },
        { runStatus: "failed", unitScopeEligibility: "unit-independent-v1" },
      ] as const)
        expect(() => parse(parser, value, change)).toThrow("sumishin_sbi_unit_ineligible");
      expect(
        parse(parser, value, {
          runStatus: "partial",
          runFailureCount: 1,
          unitScopeEligibility: "unit-independent-v1",
        }),
      ).toEqual(parse(parser, value));
      expect(() => parser.parse(new Uint8Array([123]), meta(parser))).toThrow(
        "sumishin_sbi_json_invalid",
      );
      expect(() => parser.parse(new Uint8Array(2 * 1024 * 1024 + 1), meta(parser))).toThrow(
        "sumishin_sbi_unit_ineligible",
      );
    });

    test("refuses an envelope with the customer number, another version or no time", () => {
      for (const bad of [
        { ...value, params: { ...value.params, customerNumber: "synthetic" } },
        { ...value, params: { ...value.params, transactionDate: "" } },
        { ...value, schema: "sumishin-sbi-bank-v0" },
        { ...value, headers: {} },
        { ...value, params: [] },
      ])
        expect(() => parse(parser, bad)).toThrow(REFUSED);
    });
  });
}

test("the main account's yen deposit is one deposit balance", () => {
  const { observations, issues, coverage } = parse(sumishinSbiBankBalance, sumishinSbiBalance());
  expect(observations).toHaveLength(1);
  expect(observations[0]).toMatchObject({
    sourceAccount: ACCOUNT,
    metric: "account_balance",
    amountMinor: 12300,
    instrument: "JPY",
    extra: { payableBal: "12300", finalTransDate: "20960210" },
  });
  expect(issues).toEqual([]);
  expect(snapshotEligibility(coverage![0]!).replacesPrevious).toBe(true);
  const key = {
    sourceId: "sumishin-sbi-bank",
    parserName: sumishinSbiBankBalance.name,
    metric: "account_balance",
    sourceAccount: ACCOUNT,
  };
  expect(classifyBalance(key)).toMatchObject({ kind: "asset", assetClass: "cash" });
  expect(resolveMetric({ ...key, family: "balance", amountBasis: null })).toMatchObject({
    metricId: "deposit.balance",
    aggregationRule: "sum-disjoint",
  });
});

test("another product is named by its place only and never hides the yen balance", () => {
  const { params, schema } = sumishinSbiBalance();
  const yenRow = params.mainAccountData[0]!;
  const { observations, issues, coverage } = parse(sumishinSbiBankBalance, {
    schema,
    params: {
      ...params,
      mainAccountData: [{ ...yenRow, crncyCode: "99", bal: "synthetic" }, yenRow],
      prpsAccountData: [{ pdName: "合成目的口座" }],
    },
  });
  expect(observations).toHaveLength(1);
  expect(observations[0]!.rawLocator).toBe("json:$.params.mainAccountData[1].bal");
  expect(issues!.map(({ locator, impact }) => [locator, impact])).toEqual([
    ["json:$.params.mainAccountData[0]", "none"],
    ["json:$.params.prpsAccountData", "none"],
  ]);
  expect(JSON.stringify(issues)).not.toContain("合成目的口座");
  expect(snapshotEligibility(coverage![0]!).replacesPrevious).toBe(true);
});

test("a balance without exactly one readable yen deposit is refused", () => {
  const { params, schema } = sumishinSbiBalance();
  const yenRow = params.mainAccountData[0]!;
  const { loanData: _, ...withoutLoans } = params;
  for (const bad of [
    { ...params, mainAccountData: [] },
    { ...params, mainAccountData: [yenRow, yenRow] },
    { ...params, mainAccountData: "" },
    { ...params, mainAccountData: [{ ...yenRow, customerNumber: "synthetic" }] },
    ...["", "1.5", "+1", "1,23", "01", "-0", "1".repeat(21), 12300].map((bal) => ({
      ...params,
      mainAccountData: [{ ...yenRow, bal }],
    })),
    withoutLoans,
  ])
    expect(() => parse(sumishinSbiBankBalance, { schema, params: bad })).toThrow(REFUSED);
});

test("a statement row keeps the bank's id and takes its sign from its column", () => {
  const { observations, coverage } = parse(sumishinSbiBankActivity, sumishinSbiMonth());
  expect(observations.map((row) => row.kind === "transaction" && row.amountMinor)).toEqual([
    -200, 1500, 1500,
  ]);
  expect(observations[0]).toMatchObject({
    sourceAccount: ACCOUNT,
    externalId: "000000000000000000000007",
    amountText: "-200",
    currency: "JPY",
    asOf: "2096-02-10",
    description: "架空の取引",
    extra: {
      balance: "12300",
      _kogane: { identityOrigin: "provider-id", amountSignSource: "withdrawalAmount" },
    },
  });
  expect(coverage![0]).toMatchObject({ completeness: "complete", observedCount: 3 });
  expect(parse(sumishinSbiBankActivity, sumishinSbiEmptyMonth()).coverage![0]).toMatchObject({
    observedCount: 0,
    absenceMeaning: "complete-empty",
  });
  const key = { sourceId: "sumishin-sbi-bank", parserName: sumishinSbiBankActivity.name };
  expect(classifyActivity({ ...key, status: null })).toMatchObject({ kind: "cash_movement" });
  expect(
    resolveMetric({
      ...key,
      family: "transaction",
      metric: null,
      sourceAccount: ACCOUNT,
      amountBasis: null,
    }).metricId,
  ).toBe("account.cash-movement");
});

test("a month refuses lost, repeated, reordered and foreign rows, and a further page", () => {
  const month = sumishinSbiMonth();
  const [first, second, third] = month.params.sbji020201Tr01 as [object, object, object];
  const withRows = (rows: unknown[]) => ({
    ...month,
    params: { ...month.params, ttlNumOfTransDtl: String(rows.length), sbji020201Tr01: rows },
  });
  for (const bad of [
    { ...month, params: { ...month.params, ttlNumOfTransDtl: "4" } },
    { ...month, params: { ...month.params, scStartKey: "next" } },
    { ...month, params: { ...month.params, nefssErrFlag: "1" } },
    { ...month, params: { ...month.params, sbji020201Tr01: "" } },
    { ...month, params: { ...month.params, warning: "unexpected" } },
    ...[
      { acctBusPdCode: "0101002" },
      { crncyCode: "02" },
      { dspYearMonth: "209601" },
      { scStartKey: "next" },
    ].map((change) => ({ ...month, request: { ...month.request, ...change } })),
    withRows([first, third]),
    withRows([first, second, second, third]),
    withRows([second, first, third]),
    ...[
      { dpstWthdrwlDate: "20960131" },
      { dpstWthdrwlDate: "20960230" },
      { dpstWthdrwlDate: "2096-02-10" },
      { irideDetailNo: "7" },
      { irideDetailNo: "7".padStart(20, "0") },
      { depositAmount: "200" },
      { withdrawalAmount: "0" },
      { withdrawalAmount: "-200" },
      { balance: "12301" },
      { sumry: 1 },
      { note: "unexpected" },
    ].map((change) => withRows([{ ...first, ...change }, second, third])),
  ])
    expect(() => parse(sumishinSbiBankActivity, bad)).toThrow(REFUSED);
});
