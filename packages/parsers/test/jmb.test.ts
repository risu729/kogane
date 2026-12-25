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

test("the detail page yields one non-additive JMB mileage balance", () => {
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
      asOf: "2096-03-01",
      observedAt: artifact.fetchedAt,
      rawLocator: "json:$.balance[2]",
      extra: {
        _kogane: {
          amountBasis: "displayed-valid-miles",
          displayed: "1,200マイル",
          expiryDisplay: "none-displayed",
        },
      },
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

const DAY = "（2096年03月01日現在）";
const amountOf = (displayed: unknown) => ({
  ...jmbFixture(),
  balance: ["現在の有効マイル残高", DAY, displayed],
});

test("grouped and ungrouped counts keep full precision", () => {
  for (const [displayed, amount] of [
    ["15マイル", "15"],
    ["9,007,199,254,740,993マイル", "9007199254740993"],
  ] as const)
    expect(readJmbMileageBalance(amountOf(displayed))).toMatchObject({ displayed, amount });
});

test("only the observed sentence over zero buckets says that no mile expires", () => {
  const { lines, buckets } = jmbFixture().expiry;
  const dated = buckets.map((row, index) => (index === 1 ? [row[0], "300"] : row));
  for (const expiry of [
    { lines, buckets: dated },
    { lines: ["2096年04月 300マイル"], buckets: dated },
    { lines: ["2096年04月 300マイル"], buckets },
    { lines: [...lines, "架空の案内"], buckets },
    { lines, buckets: [] },
    { lines: [], buckets: [] },
    { lines, buckets: [...buckets, ["", "0"]] },
    { lines, buckets: [...buckets, ["2096/02/30", "0"]] },
    { lines, buckets: [...buckets, ["2096/6/30", "0"]] },
  ]) {
    const { observations } = parse({ ...jmbFixture(), expiry });
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      amountText: "1200",
      extra: { _kogane: { expiryDisplay: "unread" } },
    });
  }
});

test("another page, label or amount is never valid mileage", () => {
  const view = jmbFixture();
  for (const candidate of [
    null,
    [],
    {},
    [view],
    { balance: view.balance },
    { ...view, member: "private" },
    { ...view, page: "https://www.jal.co.jp/ja-jp/mileage.html" },
    { ...view, page: view.page + "?code=1" },
    { ...view, title: "JAL | 会員ログイン" },
    { ...view, balance: [] },
    { ...view, balance: [...view.balance, "extra"] },
    { ...view, balance: ["生涯マイル", DAY, "1,200マイル"] },
    ...["", "2096年03月01日", "（2096年02月30日現在）", "（0000年03月01日現在）"].map((day) => ({
      ...view,
      balance: ["現在の有効マイル残高", day, "1,200マイル"],
    })),
    { ...view, expiry: null },
    { ...view, expiry: { ...view.expiry, extra: 1 } },
    { ...view, expiry: { ...view.expiry, lines: [1] } },
    { ...view, expiry: { ...view.expiry, lines: ["x".repeat(201)] } },
    { ...view, expiry: { ...view.expiry, buckets: [["2096/03/31"]] } },
    { ...view, expiry: { ...view.expiry, buckets: [["2096/03/31", "0".repeat(21)]] } },
    { ...view, expiry: { ...view.expiry, buckets: Array(61).fill(["2096/03/31", "0"]) } },
    { ...view, expiry: { ...view.expiry, lines: Array(61).fill("x") } },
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
      "9".repeat(DECIMAL_DIGIT_LIMIT + 1) + "マイル",
    ].map(amountOf),
  ])
    expect(() => parse(candidate)).toThrow(/^jmb_mileage_unsupported$/u);
});

test("only a successful signed-in balance inquiry can replace the previous snapshot", () => {
  const partial = { runStatus: "partial", runFailureCount: 1 } as const;
  // A month of the activity failed beside a complete balance.
  expect(
    parse(jmbFixture(), { ...partial, unitScopeEligibility: "unit-independent-v1" }).observations,
  ).toHaveLength(1);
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
    partial,
  ] as const)
    expect(() => parse(jmbFixture(), change)).toThrow("jmb_mileage_unit_ineligible");
  for (const bytes of [new Uint8Array([0xff]), new Uint8Array([123])])
    expect(() => jmbMileageBalance.parse(bytes, artifact)).toThrow("jmb_mileage_json_invalid");
  expect(() => jmbMileageBalance.parse(new Uint8Array(64 * 1024 + 1), artifact)).toThrow(
    "jmb_mileage_unit_ineligible",
  );
});
