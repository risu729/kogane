import { expect, test } from "bun:test";
import { coverageClaimViolations, snapshotEligibility } from "../../domain/src/coverage.ts";
import { resolveMetric } from "../../domain/src/metrics.ts";
import { readYodobashiBalance } from "../../domain/src/yodobashi.ts";
import { DECIMAL_DIGIT_LIMIT } from "../../domain/src/values.ts";
import { classifyBalance } from "../../observation-shared/src/balance-semantics.ts";
import { PARSERS } from "../src/parsers/registry.ts";
import { yodobashiBalance } from "../src/parsers/yodobashi.ts";
import type { ArtifactMeta } from "../src/types.ts";
import { yodobashiFixture } from "./yodobashi-fixture.ts";

const artifact: ArtifactMeta = {
  id: 1,
  sourceId: "yodobashi",
  dataset: "balance",
  artifactKey: "balance.json",
  fetchUnitKey: "balance",
  mime: "application/json",
  url: null,
  runStatus: "success",
  runFailureCount: 0,
  fetchedAt: "2096-03-01T00:00:00.000Z",
  sha256: "a".repeat(64),
};
const parse = (value: unknown, overrides: Partial<ArtifactMeta> = {}) =>
  yodobashiBalance.parse(new TextEncoder().encode(JSON.stringify(value)), {
    ...artifact,
    ...overrides,
  });

test("the My Page inquiry names one non-additive total with its original through-day", () => {
  expect(PARSERS.filter((parser) => parser.accepts(artifact))).toEqual([yodobashiBalance]);
  const { observations, coverage } = parse(yodobashiFixture());
  expect(observations).toEqual([
    {
      kind: "balance",
      sourceAccount: "yodobashi:member:points",
      metric: "displayed_yodobashi_gold_points",
      instrument: "YODOBASHI_GOLD_POINT",
      amountText: "1200",
      amountScale: 0,
      observedAt: artifact.fetchedAt,
      rawLocator: "json:$.amount",
      extra: { _kogane: { displayedExpiry: "2096年4月30日", validThrough: "2096-04-30" } },
    },
  ]);
  expect(coverage).toMatchObject([
    {
      scopeKey: "yodobashi/balance/unit=balance",
      expectedCount: 1,
      observedCount: 1,
      membershipComplete: true,
    },
  ]);
  expect(coverageClaimViolations(coverage![0]!)).toEqual([]);
  expect(snapshotEligibility(coverage![0]!).replacesPrevious).toBe(true);
  const key = {
    sourceId: artifact.sourceId,
    parserName: yodobashiBalance.name,
    metric: "displayed_yodobashi_gold_points",
    sourceAccount: "yodobashi:member:points",
  };
  expect(resolveMetric({ ...key, family: "balance", amountBasis: null })).toMatchObject({
    aggregationRule: "non-additive",
    netAssetEligible: false,
    unitDimension: "reward",
    overlapGroup: "yodobashi:member",
    sourceAuthority: "provider-reported",
  });
  expect(classifyBalance(key)).toMatchObject({ assetClass: "reward", netAssetEligible: false });
});

test("keep integer precision and civil dates without relying on the fetch time", () => {
  const view = yodobashiFixture();
  expect(
    readYodobashiBalance({ ...view, amount: "9007199254740993", through: "2096年2月29日" }),
  ).toEqual({
    amount: "9007199254740993",
    displayedExpiry: "2096年2月29日",
    validThrough: "2096-02-29",
  });
  expect(readYodobashiBalance({ ...view, through: "2096年12月5日" }).validThrough).toBe(
    "2096-12-05",
  );
});

test("neither a repeated history-page total nor an unfamiliar layout qualifies", () => {
  const view = yodobashiFixture();
  for (const candidate of [
    null,
    [],
    [view, view],
    {},
    { label: view.label, unit: view.unit, amount: view.amount },
    { ...view, order: "unexpected" },
    { ...view, label: "ポイント" },
    { ...view, unit: "円" },
    { ...view, validity: "まで" },
    { ...view, amount: 1200 },
    ...[
      "",
      "0",
      "-1",
      "1,200",
      " 1200",
      "012",
      "1200.0",
      "１２００",
      "2e3",
      "9".repeat(DECIMAL_DIGIT_LIMIT + 1),
    ].map((amount) => ({ ...view, amount })),
    ...[
      "",
      "2095年2月29日",
      "0000年1月1日",
      "2096年4月31日",
      "2096年0月1日",
      "2096-04-30",
      "2096年4月30日まで有効",
      "2096年4月30日 00:00",
    ].map((through) => ({ ...view, through })),
  ])
    expect(() => parse(candidate)).toThrow("yodobashi_balance_unsupported");
});

test("the single inquiry requires the exact successful run and sealed projection", () => {
  for (const change of [
    { sourceId: "other" },
    { dataset: "history" },
    { mime: "text/html" },
    { url: "https://example.invalid" },
    { artifactKey: "history.json" },
    { fetchUnitKey: null },
    { fetchUnitKey: "history" },
    { period: "2096-02" },
    { statementState: "confirmed" },
    { runFailureCount: 1 },
    { runStatus: "failed" },
    { runStatus: "partial", runFailureCount: 1, unitScopeEligibility: "unit-independent-v1" },
  ] as const)
    expect(() => parse(yodobashiFixture(), change)).toThrow("yodobashi_unit_ineligible");
  for (const bytes of [new Uint8Array([0xff]), new Uint8Array([123])])
    expect(() => yodobashiBalance.parse(bytes, artifact)).toThrow("yodobashi_json_invalid");
  expect(() => yodobashiBalance.parse(new Uint8Array(8 * 1024 + 1), artifact)).toThrow(
    "yodobashi_unit_ineligible",
  );
});
