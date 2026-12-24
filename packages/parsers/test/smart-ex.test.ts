import { describe, expect, test } from "bun:test";
import { coverageClaimViolations, snapshotEligibility } from "../../domain/src/coverage.ts";
import { resolveMetric } from "../../domain/src/metrics.ts";
import { readSmartExPointsBalance, readSmartExPointsHistory } from "../../domain/src/smart-ex.ts";
import { classifyActivity } from "../../observation-shared/src/activity-semantics.ts";
import { classifyBalance } from "../../observation-shared/src/balance-semantics.ts";
import { PARSERS } from "../src/parsers/registry.ts";
import { smartExPointsBalance, smartExPointsHistory } from "../src/parsers/smart-ex.ts";
import type { ArtifactMeta, Parser } from "../src/types.ts";
import {
  smartExBalance,
  smartExBalanceWithoutLimited,
  smartExEmptyMonth,
  smartExMonth,
} from "./smart-ex-fixture.ts";

function meta(parser: Parser): ArtifactMeta {
  return {
    id: 1,
    sourceId: "smart-ex",
    runStatus: "success",
    runFailureCount: 0,
    url: null,
    mime: "application/json",
    fetchedAt: "2096-03-01T00:00:00.000Z",
    sha256: "0".repeat(64),
    ...(parser === smartExPointsHistory
      ? {
          dataset: "points-history",
          period: "2096-02",
          fetchUnitKey: "points-history:2096-02",
          artifactKey: "points-history/2096-02.json",
        }
      : {
          dataset: "points-balance",
          fetchUnitKey: "points-balance",
          artifactKey: "points-balance.json",
        }),
  };
}
const encoded = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const parse = (parser: Parser, value: unknown, overrides: Partial<ArtifactMeta> = {}) =>
  parser.parse(encoded(value), { ...meta(parser), ...overrides });
const REFUSED = "smart_ex_shape_unsupported";

for (const [parser, value] of [
  [smartExPointsBalance, smartExBalance()],
  [smartExPointsHistory, smartExMonth()],
] as const) {
  describe(parser.name, () => {
    test("binds the source, dataset, unit, file and month before reading a page", () => {
      expect(PARSERS.filter((candidate) => candidate.accepts(meta(parser)))).toEqual([parser]);
      for (const change of [
        { sourceId: "wester" },
        { dataset: "usage-history" },
        { mime: "text/html" },
        { url: "https://example.invalid" },
        { artifactKey: "other.json" },
        { fetchUnitKey: null },
        { period: "2096-01" },
        { statementState: "confirmed" },
        { runFailureCount: 1 },
        { runStatus: "partial", runFailureCount: 1 },
        { runStatus: "failed", unitScopeEligibility: "unit-independent-v1" },
      ] as const)
        expect(() => parse(parser, value, change)).toThrow("smart_ex_unit_ineligible");
      expect(
        parse(parser, value, {
          runStatus: "partial",
          runFailureCount: 1,
          unitScopeEligibility: "unit-independent-v1",
        }),
      ).toEqual(parse(parser, value));
      for (const bytes of [new Uint8Array([0xff]), new Uint8Array([123])])
        expect(() => parser.parse(bytes, meta(parser))).toThrow("smart_ex_json_invalid");
      expect(() => parser.parse(new Uint8Array(256 * 1024 + 1), meta(parser))).toThrow(
        "smart_ex_unit_ineligible",
      );
      expect(() => parse(parser, { ...value, memberName: "unexpected" })).toThrow(REFUSED);
    });
  });
}

test("the two parts stay inside the displayed total and keep their dated rows", () => {
  const { observations, coverage } = parse(smartExPointsBalance, smartExBalance());
  expect(observations).toHaveLength(3);
  expect(observations[0]).toMatchObject({
    metric: "displayed_ex_point_total",
    amountText: "1350",
    sourceAccount: "smart-ex:member:points:total",
    rawLocator: "json:$.amount",
  });
  expect(observations[1]).toMatchObject({
    metric: "displayed_ex_point_basic",
    amountText: "1230",
    sourceAccount: "smart-ex:member:points:basic",
    extra: {
      _kogane: {
        includedIn: "json:$.amount",
        validThroughRows: [
          {
            validThrough: "2097-03-31",
            quantity: "1200",
            rawLocator: "json:$.categories[0].rows[0]",
          },
          {
            validThrough: "2098-03-31",
            quantity: "30",
            rawLocator: "json:$.categories[0].rows[1]",
          },
        ],
      },
    },
  });
  expect(observations[2]).toMatchObject({
    metric: "displayed_ex_point_limited",
    amountText: "120",
    sourceAccount: "smart-ex:member:points:limited",
    extra: { _kogane: { validThroughRows: [{ validThrough: "2096-04-30", quantity: "120" }] } },
  });
  for (const row of observations) {
    if (row.kind !== "balance") throw new Error("unexpected activity");
    expect(row).toMatchObject({ instrument: "EX_POINT", amountScale: 0 });
    const key = {
      sourceId: "smart-ex",
      parserName: smartExPointsBalance.name,
      metric: row.metric,
      sourceAccount: row.sourceAccount,
    };
    expect(resolveMetric({ ...key, family: "balance", amountBasis: null })).toMatchObject({
      aggregationRule: "non-additive",
      netAssetEligible: false,
      unitDimension: "reward",
      overlapGroup: "smart-ex:member:points",
    });
    expect(classifyBalance(key)).toMatchObject({ assetClass: "reward", netAssetEligible: false });
  }
  expect(snapshotEligibility(coverage![0]!).replacesPrevious).toBe(true);
});

test("a part with nothing in it is a displayed zero without dated rows", () => {
  expect(readSmartExPointsBalance(smartExBalanceWithoutLimited())).toMatchObject({
    total: "1230",
    limited: { amount: "0", rows: [] },
  });
  const nothing = smartExBalance();
  expect(
    readSmartExPointsBalance({
      ...nothing,
      amount: "0",
      categories: nothing.categories.map((part) => ({ ...part, amount: "0", rows: [] })),
    }),
  ).toEqual({
    total: "0",
    basic: { amount: "0", rows: [] },
    limited: { amount: "0", rows: [] },
  });
});

test("a balance whose rows, parts or labels do not agree is refused", () => {
  const source = smartExBalance();
  const [basic, limited] = source.categories as [
    (typeof source.categories)[number],
    (typeof source.categories)[number],
  ];
  const dated = basic.rows[0]!;
  const bad = [
    { ...source, label: "獲得予定" },
    { ...source, unit: "円" },
    { ...source, amount: "1,349" },
    ...["-1", "1,23", "01", "1.5", "", "1".repeat(4097)].map((amount) => ({ ...source, amount })),
    { ...source, categories: [basic] },
    { ...source, categories: [limited, basic] },
    { ...source, categories: [basic, limited, limited] },
    // A lost dated row must not pass as a smaller holding.
    { ...source, categories: [{ ...basic, rows: [dated] }, limited] },
    { ...source, categories: [{ ...basic, rows: [] }, limited] },
    ...[
      { through: "2097/02/29" },
      { through: "2097-03-31" },
      { amount: "0" },
      { unit: "円" },
      { label: "獲得日" },
      { note: "unexpected" },
    ].map((change) => ({
      ...source,
      categories: [{ ...basic, rows: [{ ...dated, ...change }, basic.rows[1]!] }, limited],
    })),
  ];
  for (const value of bad) expect(() => readSmartExPointsBalance(value)).toThrow(REFUSED);
});

test("a history row keeps its sign, kind of point, journey and every repeat", () => {
  const { observations, coverage } = parse(smartExPointsHistory, smartExMonth());
  expect(observations).toHaveLength(4);
  expect(observations[0]).toMatchObject({
    kind: "transaction",
    sourceAccount: "smart-ex:member:points",
    status: "reported-award",
    amountText: "120",
    currency: "EX_POINT",
    asOf: "2096-02-11",
    description: "合成甲駅→合成乙駅／普通車指定席／1名／スマートEX",
    extra: {
      _kogane: { rideDate: "2096-02-10", reservationNumber: "0001", category: "basic" },
    },
  });
  expect(observations[0]).not.toHaveProperty("externalId");
  expect(observations[1]).toEqual({ ...observations[0]!, rawLocator: "json:$.rows[1]" });
  expect(observations[2]).toMatchObject({
    amountText: "1000",
    description: "合成キャンペーン",
    extra: { _kogane: { rideDate: null, reservationNumber: null, category: "limited" } },
  });
  expect(observations[3]).toMatchObject({
    status: "reported-expiry",
    amountText: "-880",
    asOf: "2096-02-29",
  });
  const key = { sourceId: "smart-ex", parserName: smartExPointsHistory.name };
  expect(classifyActivity({ ...key, status: "reported-expiry" })).toMatchObject({
    direction: "unknown",
    dateLabel: "反映日",
    statusLabel: "失効の記録",
    reason: expect.stringContaining("異なる場合があります"),
  });
  expect(
    resolveMetric({
      ...key,
      family: "transaction",
      metric: null,
      sourceAccount: "smart-ex:member:points",
      amountBasis: "signed-points",
    }),
  ).toMatchObject({
    unitDimension: "reward",
    aggregationRule: "non-additive",
    netAssetEligible: false,
  });
  for (const [claim, count] of [
    [coverage![0]!, 4],
    [parse(smartExPointsHistory, smartExEmptyMonth()).coverage![0]!, 0],
  ] as const) {
    expect(coverageClaimViolations(claim)).toEqual([]);
    expect(claim).toMatchObject({
      mode: "window",
      completeness: "unknown",
      membershipComplete: false,
      observedCount: count,
    });
    expect(snapshotEligibility(claim).replacesPrevious).toBe(false);
  }
});

test("a reason without a ride day is kept whole, and a ride in another form is refused", () => {
  const month = smartExMonth();
  const read = (reason: string) =>
    readSmartExPointsHistory({ ...month, rows: [{ ...month.rows[0]!, reason }] }, "2096-02")[0]!;
  for (const reason of ["限定ポイントの失効", "合成キャンペーン\n二行目"])
    expect(read(reason)).toMatchObject({
      description: reason,
      rideDate: null,
      reservationNumber: null,
    });
  for (const reason of [
    "乗車日：2096/02/10\n合成甲駅→合成乙駅",
    "乗車日:2096/02/10 ／お預り番号:0001\n合成甲駅→合成乙駅",
    "乗車日：2096/02/10 ／お預り番号：0001",
    "乗車日：2096/02/10 ／お預り番号：0001\n合成甲駅→合成乙駅\n合成乙駅→合成丙駅",
    "乗車日：2096/02/30 ／お預り番号：0001\n合成甲駅→合成乙駅",
  ])
    expect(() => read(reason)).toThrow(REFUSED);
});

test("a month refuses another month's rows, a second page, an unknown action and an unexplained empty list", () => {
  const month = smartExMonth(),
    empty = smartExEmptyMonth();
  const bad = [
    { ...month, month: "2096/01" },
    { ...month, emptyMessage: empty.emptyMessage },
    { ...month, pagerItems: 2 },
    { ...month, pagerItems: 0 },
    { ...empty, pagerItems: 1 },
    { ...empty, emptyMessage: null },
    { ...empty, emptyMessage: "エラーが発生しました。" },
    ...[
      { reflectedDate: "2096/01/31" },
      { reflectedDate: "2096/02/30" },
      { action: "利用", amount: "-120" },
      { action: "constructor" },
      { category: "EXポイント" },
      { amount: "120" },
      { amount: "-120" },
      { amount: "+0" },
      { amount: "+1.5" },
      { reason: " " },
      { reason: "あ".repeat(1025) },
      { unit: "ポイント" },
    ].map((change) => ({ ...month, rows: [{ ...month.rows[0]!, ...change }] })),
  ];
  for (const value of bad)
    expect(() => readSmartExPointsHistory(value, "2096-02")).toThrow(REFUSED);
  expect(() => readSmartExPointsHistory(smartExEmptyMonth("2096/13"), "2096-13")).toThrow(REFUSED);
});
