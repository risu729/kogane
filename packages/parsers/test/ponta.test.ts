import { expect, test } from "bun:test";
import { coverageClaimViolations, snapshotEligibility } from "../../domain/src/coverage.ts";
import { resolveMetric } from "../../domain/src/metrics.ts";
import { readRecruitPointBalances } from "../../domain/src/recruit-point.ts";
import { recruitBalancesFixture } from "./recruit-point-fixture.ts";
import { readPontaBalance } from "../../domain/src/ponta.ts";
import { DECIMAL_DIGIT_LIMIT } from "../../domain/src/values.ts";
import { classifyBalance } from "../../observation-shared/src/balance-semantics.ts";
import { PARSERS } from "../src/parsers/registry.ts";
import { pontaBalance } from "../src/parsers/ponta.ts";
import type { ArtifactMeta } from "../src/types.ts";
import { pontaFixture } from "./ponta-fixture.ts";

const artifact: ArtifactMeta = {
  id: 1,
  sourceId: "ponta",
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
  pontaBalance.parse(new TextEncoder().encode(JSON.stringify(value)), {
    ...artifact,
    ...overrides,
  });

test("the two PontaWeb blocks corroborate one non-additive balance and its displayed date", () => {
  expect(PARSERS.filter((parser) => parser.accepts(artifact))).toEqual([pontaBalance]);
  const { observations, coverage } = parse(pontaFixture());
  expect(observations).toEqual([
    {
      kind: "balance",
      sourceAccount: "ponta:member:points",
      metric: "displayed_ponta_points",
      instrument: "PONTA_POINT",
      amountText: "1200",
      amountScale: 0,
      observedAt: artifact.fetchedAt,
      rawLocator: "json:$.summary.amount",
      extra: {
        _kogane: {
          displayedExpiry: "（2096/4/30まで）",
          detailExpiry: "2096/4/30まで",
          validThrough: "2096-04-30",
          corroboratedBy: "json:$.detail",
        },
      },
    },
  ]);
  expect(coverage).toMatchObject([
    {
      scopeKey: "ponta/balance/unit=balance",
      expectedCount: 1,
      observedCount: 1,
      membershipComplete: true,
    },
  ]);
  expect(coverageClaimViolations(coverage![0]!)).toEqual([]);
  expect(snapshotEligibility(coverage![0]!).replacesPrevious).toBe(true);
  const key = {
    sourceId: artifact.sourceId,
    parserName: pontaBalance.name,
    metric: "displayed_ponta_points",
    sourceAccount: "ponta:member:points",
  };
  expect(resolveMetric({ ...key, family: "balance", amountBasis: null })).toMatchObject({
    aggregationRule: "non-additive",
    netAssetEligible: false,
    unitDimension: "reward",
    overlapGroup: "ponta:member",
    sourceAuthority: "provider-reported",
  });
  expect(classifyBalance(key)).toMatchObject({ assetClass: "reward", netAssetEligible: false });
});

test("one civil date can have different padding, keep both displays and exact large quantities", () => {
  const view = pontaFixture();
  const amount = "9007199254740993ポイント";
  const summary = { ...view.summary, amount, through: "（2096/2/29まで）" };
  const detail = { ...view.detail, amount, through: "2096/02/29まで" };
  expect(readPontaBalance({ ...view, summary, detail })).toEqual({
    amount: "9007199254740993",
    displayedExpiry: summary.through,
    detailExpiry: detail.through,
    validThrough: "2096-02-29",
  });
  expect(() =>
    parse({ ...view, summary, detail: { ...detail, amount: "9007199254740992ポイント" } }),
  ).toThrow("ponta_balance_unsupported");
});

test("the two passbooks sharing a host cannot exchange their evidence", () => {
  const view = pontaFixture();
  expect(() => parse(recruitBalancesFixture())).toThrow("ponta_balance_unsupported");
  expect(() => readRecruitPointBalances(view)).toThrow("recruit_point_balance_unsupported");
  expect(() => readRecruitPointBalances({ ...recruitBalancesFixture(), page: view.page })).toThrow(
    "recruit_point_balance_unsupported",
  );
  for (const page of [
    "https://point.recruit.co.jp/point/balanceRef/",
    "https://point.recruit.co.jp/point/pwbUsehist/",
    "https://point.recruit.co.jp/point/pwbBalanceRef/?id=1",
    "https://point.recruit.co.jp.invalid/point/pwbBalanceRef/",
    "",
    null,
  ])
    expect(() => parse({ ...view, page })).toThrow("ponta_balance_unsupported");
});

test("the exact labels, both matching amounts and real civil dates are required", () => {
  const view = pontaFixture();
  const { summary, detail } = view;
  // The two overlong witnesses together cross the artifact cap before JSON parsing.
  const amount = "9".repeat(DECIMAL_DIGIT_LIMIT + 1) + "ポイント";
  const tooLong = { ...view, summary: { ...summary, amount }, detail: { ...detail, amount } };
  expect(() => parse(tooLong)).toThrow("ponta_unit_ineligible");
  expect(() => readPontaBalance(tooLong)).toThrow("ponta_balance_unsupported");
  for (const candidate of [
    null,
    [],
    [view, view],
    {},
    { ...view, heading: "ポイント履歴" },
    { ...view, detail: null },
    { ...view, summary: detail, detail: summary },
    { ...view, account: "extra" },
    { ...view, summary: { ...summary, label: "リクルートポイント" } },
    { ...view, detail: { ...detail, label: "期間限定ポイント" } },
    { ...view, detail: { ...detail, code: "extra" } },
    { ...view, detail: { ...detail, amount: "9".repeat(DECIMAL_DIGIT_LIMIT + 1) + "ポイント" } },
    { ...view, summary: { ...summary, amount: 1200 } },
    { ...view, detail: { ...detail, amount: "1201ポイント" } },
    { ...view, detail: { ...detail, through: "2096/5/1まで" } },
    { ...view, summary: { ...summary, through: "(2096/4/30まで)" } },
    ...[
      "",
      "0ポイント",
      "-1ポイント",
      "1,200ポイント",
      " 1200ポイント",
      "012ポイント",
      "1200.0ポイント",
      "１２００ポイント",
      "1200円",
    ].map((amount) => ({
      ...view,
      summary: { ...summary, amount },
      detail: { ...detail, amount },
    })),
    ...["", "2095/2/29", "0000/1/1", "2096/4/31", "2096/0/1", "2096-04-30", "2096/4/30 00:00"].map(
      (date) => ({
        ...view,
        summary: { ...summary, through: "（" + date + "まで）" },
        detail: { ...detail, through: date + "まで" },
      }),
    ),
  ])
    expect(() => parse(candidate)).toThrow("ponta_balance_unsupported");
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
    expect(() => parse(pontaFixture(), change)).toThrow("ponta_unit_ineligible");
  for (const bytes of [new Uint8Array([0xff]), new Uint8Array([123])])
    expect(() => pontaBalance.parse(bytes, artifact)).toThrow("ponta_json_invalid");
  expect(() => pontaBalance.parse(new Uint8Array(8 * 1024 + 1), artifact)).toThrow(
    "ponta_unit_ineligible",
  );
});
