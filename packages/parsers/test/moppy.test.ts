import { expect, test } from "bun:test";
import { coverageClaimViolations, snapshotEligibility } from "../../domain/src/coverage.ts";
import { resolveMetric } from "../../domain/src/metrics.ts";
import { readMoppyBalance } from "../../domain/src/moppy.ts";
import { DECIMAL_DIGIT_LIMIT } from "../../domain/src/values.ts";
import { classifyBalance } from "../../observation-shared/src/balance-semantics.ts";
import { PARSERS } from "../src/parsers/registry.ts";
import { moppyBalance } from "../src/parsers/moppy.ts";
import type { ArtifactMeta } from "../src/types.ts";
import { moppyFixture } from "./moppy-fixture.ts";

const artifact: ArtifactMeta = {
  id: 1,
  sourceId: "moppy",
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
  moppyBalance.parse(new TextEncoder().encode(JSON.stringify(value)), {
    ...artifact,
    ...overrides,
  });

test("keep held and pending Moppy quantities separate and exclude the latter from assets", () => {
  expect(PARSERS.filter((parser) => parser.accepts(artifact))).toEqual([moppyBalance]);
  const { observations, coverage } = parse(moppyFixture());
  expect(observations).toMatchObject([
    {
      kind: "balance",
      sourceAccount: "moppy:member:held",
      metric: "displayed_moppy_held",
      instrument: "MOPPY_POINT",
      amountText: "1200",
      amountScale: 0,
      observedAt: artifact.fetchedAt,
      rawLocator: "json:$.summary[0]",
      extra: { _kogane: { amountBasis: "displayed-held", displayed: "1,200P" } },
    },
    {
      kind: "balance",
      sourceAccount: "moppy:member:pending",
      metric: "displayed_moppy_pending",
      instrument: "MOPPY_POINT",
      amountText: "300",
      amountScale: 0,
      observedAt: artifact.fetchedAt,
      rawLocator: "json:$.summary[1].amount",
      extra: { _kogane: { amountBasis: "pending-decision", displayed: "300P" } },
    },
  ]);
  expect(coverage).toMatchObject([
    {
      scopeKey: "moppy/balance/unit=balance",
      expectedCount: 2,
      observedCount: 2,
      membershipComplete: true,
    },
  ]);
  expect(coverageClaimViolations(coverage![0]!)).toEqual([]);
  expect(snapshotEligibility(coverage![0]!).replacesPrevious).toBe(true);
  for (const slot of ["held", "pending"]) {
    const key = {
      sourceId: artifact.sourceId,
      parserName: moppyBalance.name,
      metric: "displayed_moppy_" + slot,
      sourceAccount: "moppy:member:" + slot,
    };
    expect(resolveMetric({ ...key, family: "balance", amountBasis: null })).toMatchObject({
      aggregationRule: "non-additive",
      netAssetEligible: false,
      unitDimension: "reward",
      measurementKind: slot === "held" ? "stock" : "qualification",
      overlapGroup: "moppy:member",
      sourceAuthority: "provider-reported",
    });
    expect(classifyBalance(key)).toMatchObject({
      kind: slot === "held" ? "asset" : "other",
      assetClass: slot === "held" ? "reward" : "unknown",
      netAssetEligible: false,
    });
  }
});

test("the summary preserves grouping and exact quantities without a passbook date", () => {
  const view = moppyFixture();
  expect(
    readMoppyBalance({
      ...view,
      summary: ["9007199254740993P", { label: "判定中ポイント", amount: "12,000P" }],
    }),
  ).toEqual({
    held: { amount: "9007199254740993", displayed: "9007199254740993P" },
    pending: { amount: "12000", displayed: "12,000P" },
  });
  expect(
    readMoppyBalance({ ...view, summary: ["1P", { label: "判定中ポイント", amount: "0P" }] })
      .pending.amount,
  ).toBe("0");
});

test("refuse an extra point figure, yearless activity or an unlabelled pending number", () => {
  const view = moppyFixture();
  const [held, pending] = view.summary;
  for (const candidate of [
    null,
    [],
    [view, view],
    {},
    { ...view, asOf: "2096/03/01 00:00 時点" },
    { ...view, page: "https://pc.moppy.jp/mypage/?id=1" },
    { ...view, page: "https://pc.moppy.jp.invalid/mypage/" },
    { ...view, summary: [held] },
    { ...view, summary: ["0P", pending] },
    { ...view, summary: [pending, held] },
    { ...view, summary: [held, pending, pending] },
    { ...view, summary: [held, "300P"] },
    { ...view, summary: [held, { label: "承認", amount: "300P" }] },
    { ...view, summary: [held, { label: "判定中ポイント", amount: "300P", used: "03/05" }] },
    ...[
      "",
      "-1P",
      "1,2P",
      "01,200P",
      "12,3456P",
      "1,200PP",
      " 1200P",
      "012P",
      "1200.0P",
      "１２００P",
      "1200ポイント",
      "9".repeat(DECIMAL_DIGIT_LIMIT + 1) + "P",
      1200,
    ].flatMap((amount) => [
      { ...view, summary: [amount, pending] },
      { ...view, summary: [held, { label: "判定中ポイント", amount }] },
    ]),
  ])
    expect(() => parse(candidate)).toThrow("moppy_balance_unsupported");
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
    expect(() => parse(moppyFixture(), change)).toThrow("moppy_unit_ineligible");
  for (const bytes of [new Uint8Array([0xff]), new Uint8Array([123])])
    expect(() => moppyBalance.parse(bytes, artifact)).toThrow("moppy_json_invalid");
  expect(() => moppyBalance.parse(new Uint8Array(8 * 1024 + 1), artifact)).toThrow(
    "moppy_unit_ineligible",
  );
});
