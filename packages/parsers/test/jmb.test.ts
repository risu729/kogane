import { expect, test } from "bun:test";
import { coverageClaimViolations, snapshotEligibility } from "../../domain/src/coverage.ts";
import { resolveMetric } from "../../domain/src/metrics.ts";
import { readJmbMileageBalance } from "../../domain/src/jmb.ts";
import { DECIMAL_DIGIT_LIMIT } from "../../domain/src/values.ts";
import { classifyBalance } from "../../observation-shared/src/balance-semantics.ts";
import { PARSERS } from "../src/parsers/registry.ts";
import { jmbMileageBalance } from "../src/parsers/jmb.ts";
import type { ArtifactMeta } from "../src/types.ts";
import { jmbFixture } from "./jmb-fixture.ts";

const artifact: ArtifactMeta = {
  id: 1,
  sourceId: "jal",
  dataset: "miles-balance",
  artifactKey: "miles-balance.json",
  fetchUnitKey: "miles-balance",
  mime: "application/json",
  url: null,
  runStatus: "success",
  runFailureCount: 0,
  fetchedAt: "2096-03-01T00:00:00.000Z",
  sha256: "a".repeat(64),
};
const parse = (value: unknown, overrides: Partial<ArtifactMeta> = {}) =>
  jmbMileageBalance.parse(new TextEncoder().encode(JSON.stringify(value)), {
    ...artifact,
    ...overrides,
  });

test("the signed-in summary yields one non-additive JMB mileage balance", () => {
  expect(PARSERS.filter((parser) => parser.accepts(artifact))).toEqual([jmbMileageBalance]);
  const { observations, coverage } = parse(jmbFixture());
  expect(observations).toEqual([
    {
      kind: "balance",
      sourceAccount: "jal-mileage-bank:member:miles",
      metric: "displayed_jmb_valid_miles",
      instrument: "JMB_MILE",
      amountScale: 0,
      amountText: "1200",
      observedAt: artifact.fetchedAt,
      rawLocator: "json:$.rows[0][1]",
      extra: { _kogane: { amountBasis: "displayed-valid-miles", displayed: "1,200マイル" } },
    },
  ]);
  expect(coverage).toMatchObject([
    {
      scopeKey: "jal/miles-balance/unit=miles-balance",
      expectedCount: 1,
      observedCount: 1,
      membershipComplete: true,
    },
  ]);
  expect(coverageClaimViolations(coverage![0]!)).toEqual([]);
  expect(snapshotEligibility(coverage![0]!).replacesPrevious).toBe(true);
  const key = {
    sourceId: artifact.sourceId,
    parserName: jmbMileageBalance.name,
    metric: "displayed_jmb_valid_miles",
    sourceAccount: "jal-mileage-bank:member:miles",
  };
  expect(resolveMetric({ ...key, family: "balance", amountBasis: null })).toMatchObject({
    aggregationRule: "non-additive",
    netAssetEligible: false,
    unitDimension: "reward",
    measurementKind: "stock",
    overlapGroup: "jal-mileage-bank:member:miles",
    sourceAuthority: "provider-reported",
  });
  expect(classifyBalance(key)).toMatchObject({
    kind: "asset",
    assetClass: "reward",
    netAssetEligible: false,
  });
});

test("grouped and ungrouped counts keep full precision", () => {
  for (const [displayed, amount] of [
    ["15マイル", "15"],
    ["9,007,199,254,740,993マイル", "9007199254740993"],
  ] as const) {
    expect(readJmbMileageBalance({ ...jmbFixture(), rows: [["有効マイル", displayed]] })).toEqual({
      displayed,
      amount,
    });
  }
});

test("signed out, ambiguous and foreign product displays are never valid mileage", () => {
  const view = jmbFixture();
  expect(() =>
    readJmbMileageBalance({
      ...view,
      rows: [["有効マイル", "9".repeat(DECIMAL_DIGIT_LIMIT + 1) + "マイル"]],
    }),
  ).toThrow("jmb_mileage_unsupported");
  for (const candidate of [
    null,
    [],
    {},
    [view],
    { rows: view.rows },
    { ...view, member: "private" },
    { ...view, page: "https://www.member.jal-globalwallet.com/" },
    { ...view, page: "https://www.jal.co.jp.invalid/ja-jp/mileage.html" },
    { ...view, page: view.page + "?user=1" },
    { ...view, signedInLink: "ログイン" },
    { ...view, signedInLink: "" },
    { ...view, rows: [] },
    { ...view, rows: [view.rows[0], view.rows[0]] },
    { ...view, rows: [["有効マイル", "1,200マイル", "extra"]] },
    {
      ...view,
      rows: [
        ["有効マイル", "1,200マイル"],
        ["FLY ON", "300P"],
      ],
    },
    ...["マイル", "JAL Pay", "有効期限", "FLY ON ポイント", "家族のマイル", "有効マイル数"].map(
      (label) => ({ ...view, rows: [[label, "1,200マイル"]] }),
    ),
    ...[
      "",
      "12",
      "0マイル",
      "-1マイル",
      "1,2マイル",
      "1,23,000マイル",
      "1,200マイルマイル",
      " 12マイル",
      "012マイル",
      "1.2マイル",
      "１２マイル",
      "1200ポイント",
      "¥1200",
      1200,
    ].map((amount) => ({ ...view, rows: [["有効マイル", amount]] })),
  ])
    expect(() => parse(candidate)).toThrow(/^jmb_mileage_unsupported$/u);
});

test("only a successful signed-in balance inquiry can replace the previous snapshot", () => {
  for (const change of [
    { sourceId: "jal-pay" },
    { dataset: "balance" },
    { mime: "text/html" },
    { url: "https://example.invalid" },
    { artifactKey: "points-balance.json" },
    { fetchUnitKey: null },
    { fetchUnitKey: "wallet" },
    { period: "2096-02" },
    { statementState: "confirmed" },
    { runFailureCount: 1 },
    { runStatus: "failed" },
    { runWindow: { from: "2096-01-01", to: "2096-12-31" } },
    { runStatus: "partial", runFailureCount: 1, unitScopeEligibility: "unit-independent-v1" },
  ] as const)
    expect(() => parse(jmbFixture(), change)).toThrow("jmb_mileage_unit_ineligible");
  for (const bytes of [new Uint8Array([0xff]), new Uint8Array([123])])
    expect(() => jmbMileageBalance.parse(bytes, artifact)).toThrow("jmb_mileage_json_invalid");
  expect(() => jmbMileageBalance.parse(new Uint8Array(4 * 1024 + 1), artifact)).toThrow(
    "jmb_mileage_unit_ineligible",
  );
});
