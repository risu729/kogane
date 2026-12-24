import { expect, test } from "bun:test";
import { coverageClaimViolations, snapshotEligibility } from "../../domain/src/coverage.ts";
import { resolveMetric } from "../../domain/src/metrics.ts";
import { readMerpayPointsBalance } from "../../domain/src/merpay.ts";
import { DECIMAL_DIGIT_LIMIT } from "../../domain/src/values.ts";
import { classifyBalance } from "../../observation-shared/src/balance-semantics.ts";
import { PARSERS } from "../src/parsers/registry.ts";
import { merpayPointsBalance } from "../src/parsers/merpay.ts";
import type { ArtifactMeta } from "../src/types.ts";
import { merpayFixture } from "./merpay-fixture.ts";

const artifact: ArtifactMeta = {
  id: 1,
  sourceId: "mercari-family",
  dataset: "points-balance",
  artifactKey: "points-balance.json",
  fetchUnitKey: "points-balance",
  mime: "application/json",
  url: null,
  runStatus: "success",
  runFailureCount: 0,
  fetchedAt: "2096-03-01T00:00:00.000Z",
  sha256: "a".repeat(64),
};
const parse = (value: unknown, overrides: Partial<ArtifactMeta> = {}) =>
  merpayPointsBalance.parse(new TextEncoder().encode(JSON.stringify(value)), {
    ...artifact,
    ...overrides,
  });

test("one points balance carries the dated amounts without publishing them again", () => {
  expect(PARSERS.filter((parser) => parser.accepts(artifact))).toEqual([merpayPointsBalance]);
  const { observations, coverage } = parse(merpayFixture());
  expect(observations).toEqual([
    {
      kind: "balance",
      sourceAccount: "merpay:member:points",
      metric: "displayed_merpay_points",
      instrument: "MERPAY_POINT",
      amountText: "1200",
      amountScale: 0,
      observedAt: artifact.fetchedAt,
      rawLocator: "json:$.summary.amount",
      extra: {
        _kogane: {
          amountBasis: "displayed-merpay-points",
          validThroughRows: [
            {
              displayedExpiry: "2096/3/9",
              validThrough: "2096-03-09",
              quantity: "480",
              rawLocator: "json:$.expiry.rows[0]",
            },
            {
              displayedExpiry: "2096/11/30",
              validThrough: "2096-11-30",
              quantity: "720",
              rawLocator: "json:$.expiry.rows[1]",
            },
          ],
        },
      },
    },
  ]);
  expect(coverage).toMatchObject([
    {
      scopeKey: "mercari-family/points-balance/unit=points-balance",
      expectedCount: 1,
      observedCount: 1,
      membershipComplete: true,
    },
  ]);
  expect(coverageClaimViolations(coverage![0]!)).toEqual([]);
  expect(snapshotEligibility(coverage![0]!).replacesPrevious).toBe(true);
  const key = {
    sourceId: artifact.sourceId,
    parserName: merpayPointsBalance.name,
    metric: "displayed_merpay_points",
    sourceAccount: "merpay:member:points",
  };
  expect(resolveMetric({ ...key, family: "balance", amountBasis: null })).toMatchObject({
    aggregationRule: "non-additive",
    netAssetEligible: false,
    unitDimension: "reward",
    measurementKind: "stock",
    overlapGroup: "merpay:member:points",
    sourceAuthority: "provider-reported",
  });
  expect(classifyBalance(key)).toMatchObject({
    kind: "asset",
    assetClass: "reward",
    netAssetEligible: false,
  });
});

test("the total reconciles exactly and the visible order survives", () => {
  const sample = merpayFixture();
  sample.summary.amount = "P9007199254740993";
  sample.expiry.rows = [
    ["2096/3/1", "P9007199254740992"],
    ["2096/2/29", "P1"],
  ];
  expect(readMerpayPointsBalance(sample)).toEqual({
    amount: "9007199254740993",
    validThroughRows: [
      { displayedExpiry: "2096/3/1", validThrough: "2096-03-01", quantity: "9007199254740992" },
      { displayedExpiry: "2096/2/29", validThrough: "2096-02-29", quantity: "1" },
    ],
  });
  sample.summary.amount = "P9007199254740992";
  expect(() => parse(sample)).toThrow("merpay_points_unsupported");
});

test("exclude d POINT, wallet activity, link metadata, unconfirmed tabs and partial lists", () => {
  const sample = merpayFixture();
  const { summary, expiry } = sample;
  // A pair of overlong values already exceeds the artifact byte limit.
  // Check the domain guard separately from that earlier refusal.
  const tooLong = "P" + "9".repeat(DECIMAL_DIGIT_LIMIT + 1);
  expect(() =>
    readMerpayPointsBalance({
      summary: { ...summary, amount: tooLong },
      expiry: { ...expiry, rows: [["2096/3/9", tooLong]] },
    }),
  ).toThrow("merpay_points_unsupported");
  const withSummary = (change: Record<string, unknown>) => ({
    summary: { ...summary, ...change },
    expiry,
  });
  const withExpiry = (change: Record<string, unknown>) => ({
    summary,
    expiry: { ...expiry, ...change },
  });
  for (const candidate of [
    null,
    [],
    [sample, sample],
    {},
    { ...sample, member: "private" },
    { summary },
    { expiry },
    withSummary({ page: summary.page + "?account=1" }),
    withSummary({ page: expiry.page }),
    withSummary({ heading: "ポイント履歴" }),
    withSummary({ label: "dポイント" }),
    withSummary({ label: "残高" }),
    withSummary({ amount: "P1201" }),
    withSummary({ dPoint: "P1200" }),
    withExpiry({ page: "https://jp.mercari.com/mypage/point/history" }),
    withExpiry({ page: "https://jp.mercari.com.invalid/mypage/point/expiration" }),
    withExpiry({ heading: "ポイント" }),
    withExpiry({ tab: "ポイント履歴" }),
    withExpiry({ active: null }),
    withExpiry({ rows: [] }),
    withExpiry({ rows: expiry.rows.slice(1) }),
    withExpiry({
      rows: [
        ["2096/3/9", "P600"],
        ["2096/3/9", "P600"],
      ],
    }),
    withExpiry({ rows: [["2096/3/9", "P1200", "P1200"]] }),
    ...[
      "0000/2/1",
      "2095/2/29",
      "2096/4/31",
      "2096/13/1",
      "2096/03/09",
      "2096-03-09",
      "2096/3/9 00:00",
      "3/9",
    ].map((day) => withExpiry({ rows: [[day, "P1200"]] })),
    ...[
      "",
      "P0",
      "P01",
      "-P1",
      "P-1",
      "1P",
      "P1,200",
      "P１２",
      "P1200P1200",
      " P1200",
      "P1200.0",
      1200,
    ].map((amount) => ({
      summary: { ...summary, amount },
      expiry: { ...expiry, rows: [["2096/3/9", amount]] },
    })),
    withExpiry({ rows: [["2096/3/9", "P01200"]] }),
  ])
    expect(() => parse(candidate)).toThrow(/^merpay_points_unsupported$/u);
});

test("only a successful inquiry can establish a points snapshot", () => {
  for (const change of [
    { sourceId: "merpay" },
    { dataset: "sales-history" },
    { mime: "text/html" },
    { url: "https://example.invalid" },
    { artifactKey: "sales-history.json" },
    { fetchUnitKey: null },
    { fetchUnitKey: "balance" },
    { period: "2096-02" },
    { statementState: "confirmed" },
    { runFailureCount: 1 },
    { runStatus: "failed" },
    { runWindow: { from: "2096-01-01", to: "2096-12-31" } },
    { runStatus: "partial", runFailureCount: 1, unitScopeEligibility: "unit-independent-v1" },
  ] as const)
    expect(() => parse(merpayFixture(), change)).toThrow("merpay_points_unit_ineligible");
  for (const bytes of [new Uint8Array([0xff]), new Uint8Array([123])])
    expect(() => merpayPointsBalance.parse(bytes, artifact)).toThrow("merpay_points_json_invalid");
  expect(() => merpayPointsBalance.parse(new Uint8Array(8 * 1024 + 1), artifact)).toThrow(
    "merpay_points_unit_ineligible",
  );
});
