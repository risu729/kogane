import { describe, expect, test } from "bun:test";
import { coverageClaimViolations, snapshotEligibility } from "../../domain/src/coverage.ts";
import { readDPointBalance, readDPointHistory } from "../../domain/src/d-point.ts";
import { resolveMetric } from "../../domain/src/metrics.ts";
import { classifyActivity } from "../../observation-shared/src/activity-semantics.ts";
import { classifyBalance } from "../../observation-shared/src/balance-semantics.ts";
import { dPointBalance, dPointHistory } from "../src/parsers/d-point.ts";
import { PARSERS } from "../src/parsers/registry.ts";
import type { ArtifactMeta, Parser } from "../src/types.ts";
import { dPointDetails, dPointEmptyMonth, dPointMonth } from "./d-point-fixture.ts";

function meta(parser: Parser): ArtifactMeta {
  return {
    id: 1,
    sourceId: "d-point",
    runStatus: "success",
    runFailureCount: 0,
    url: null,
    mime: "application/json",
    fetchedAt: "2096-03-01T00:00:00.000Z",
    sha256: "0".repeat(64),
    ...(parser === dPointHistory
      ? {
          dataset: "history",
          period: "2096-02",
          fetchUnitKey: "history:2096-02",
          artifactKey: "history/2096-02.json",
        }
      : { dataset: "balance", fetchUnitKey: "balance", artifactKey: "balance.json" }),
  };
}
const encoded = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const parse = (parser: Parser, value: unknown, overrides: Partial<ArtifactMeta> = {}) =>
  parser.parse(encoded(value), { ...meta(parser), ...overrides });

for (const [parser, value] of [
  [dPointBalance, dPointDetails()],
  [dPointHistory, dPointMonth()],
] as const) {
  describe(parser.name, () => {
    test("bind the inquiry, unit and displayed month before accepting a projection", () => {
      expect(PARSERS.filter((candidate) => candidate.accepts(meta(parser)))).toEqual([parser]);
      for (const change of [
        { sourceId: "other" },
        { dataset: "other" },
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
        expect(() => parse(parser, value, change)).toThrow("d_point_unit_ineligible");
      expect(
        parse(parser, value, {
          runStatus: "partial",
          runFailureCount: 1,
          unitScopeEligibility: "unit-independent-v1",
        }),
      ).toEqual(parse(parser, value));
      for (const bytes of [new Uint8Array([0xff]), new Uint8Array([123])])
        expect(() => parser.parse(bytes, meta(parser))).toThrow("d_point_json_invalid");
      expect(() => parser.parse(new Uint8Array(1024 * 1024 + 1), meta(parser))).toThrow(
        "d_point_unit_ineligible",
      );
      expect(() => parse(parser, { ...value, unexpected: true })).toThrow(
        "d_point_shape_unsupported",
      );
    });
  });
}

test("the included limited balance and the regular remainder stay non-additive", () => {
  const { observations, coverage } = parse(dPointBalance, dPointDetails());
  expect(observations).toHaveLength(3);
  expect(observations[0]).toMatchObject({
    metric: "displayed_d_point_total",
    amountText: "1240",
    sourceAccount: "d-point:member:total",
    extra: {
      _kogane: {
        oneYearExpiry: {
          completeness: "unknown",
          category: "unclassified",
          rows: [
            { through: "2096-04-30", signedPoints: "-120", rawLocator: "json:$.oneYearExpiry[0]" },
          ],
        },
      },
    },
  });
  expect(observations[1]).toMatchObject({
    metric: "displayed_d_point_limited",
    amountText: "310",
    sourceAccount: "d-point:member:limited",
    extra: { _kogane: { includedIn: "json:$.total.amount" } },
  });
  expect(observations[2]).toMatchObject({
    metric: "derived_d_point_regular",
    amountText: "930",
    sourceAccount: "d-point:member:regular",
    extra: {
      _kogane: {
        amountBasis: "total-minus-limited",
        inputs: ["json:$.total.amount", "json:$.limited.amount"],
      },
    },
  });
  for (const row of observations) {
    if (row.kind !== "balance") throw new Error("unexpected activity");
    expect(row.instrument).toBe("D_POINT");
    expect(row.amountScale).toBe(0);
    const key = {
      sourceId: "d-point",
      parserName: dPointBalance.name,
      metric: row.metric,
      sourceAccount: row.sourceAccount,
    };
    const metric = resolveMetric({ ...key, family: "balance", amountBasis: null });
    expect(metric).toMatchObject({
      aggregationRule: "non-additive",
      netAssetEligible: false,
      unitDimension: "reward",
      overlapGroup: "d-point:member",
      sourceAuthority: row.metric === "derived_d_point_regular" ? "derived" : "provider-reported",
    });
    expect(classifyBalance(key)).toMatchObject({ assetClass: "reward", netAssetEligible: false });
  }
  expect(snapshotEligibility(coverage![0]!).replacesPrevious).toBe(true);
});

test("missing preview carries no absence claim and arithmetic remains exact beyond safe integers", () => {
  const source = dPointDetails();
  expect(
    readDPointBalance({
      ...source,
      total: { ...source.total, amount: "9007199254740993" },
      oneYearExpiry: null,
    }),
  ).toEqual({
    total: "9007199254740993",
    limited: "310",
    regularRemainder: "9007199254740683",
    oneYearExpiry: null,
  });
  expect(
    readDPointBalance({ ...source, limited: { ...source.limited, amount: "1,240" } })
      .regularRemainder,
  ).toBe("0");
  const preview = Array.from({ length: 147 }, () => source.oneYearExpiry[0]);
  expect(readDPointBalance({ ...source, oneYearExpiry: preview }).oneYearExpiry).toHaveLength(147);
  expect(() => readDPointBalance({ ...source, oneYearExpiry: [...preview, ...preview] })).toThrow(
    "d_point_shape_unsupported",
  );
});

test("refuse wrong labels, units, negative remainders and speculative preview shapes", () => {
  const source = dPointDetails(),
    preview = source.oneYearExpiry[0]!;
  const bad = [
    { ...source, total: { ...source.total, label: "獲得予定" } },
    { ...source, limited: { ...source.limited, amount: "1241" } },
    { ...source, limited: { ...source.limited, unit: "円" } },
    { ...source, total: { ...source.total, memberId: "unexpected" } },
    ...["-1", "1,23", "01", "1.5", "1".repeat(4097)].map((amount) => ({
      ...source,
      total: { ...source.total, amount },
    })),
    { ...source, oneYearExpiry: [] },
    ...[
      { through: "2096/02/31まで" },
      { through: "2096/04/30" },
      { amount: "1" },
      { amount: "-0" },
      { unit: "円" },
      { category: "guessed" },
    ].map((change) => ({ ...source, oneYearExpiry: [{ ...preview, ...change }] })),
  ];
  for (const value of bad)
    expect(() => readDPointBalance(value)).toThrow("d_point_shape_unsupported");
});

test("select activity by reflection month and preserve occurrences, sign, other dates and uncertainty", () => {
  const { observations, coverage } = parse(dPointHistory, dPointMonth());
  expect(observations).toHaveLength(4);
  expect(observations[0]).toMatchObject({
    kind: "transaction",
    status: "reported-award",
    amountText: "1200",
    currency: "D_POINT",
    asOf: "2096-02-29",
    extra: {
      _kogane: { usedDate: "2096-01-28", awardExpiresOn: "2096-04-30", category: "limited" },
    },
  });
  expect(observations[0]).not.toHaveProperty("externalId");
  expect(observations[1]).toEqual({ ...observations[0]!, rawLocator: "json:$.rows[1]" });
  expect(observations[2]).toMatchObject({
    status: "reported-use",
    amountText: "-10",
    extra: { _kogane: { awardExpiresOn: null } },
  });
  expect(observations[3]).toMatchObject({
    extra: { _kogane: { category: "unclassified", usedDate: null, awardExpiresOn: null } },
  });
  const key = { sourceId: "d-point", parserName: dPointHistory.name };
  expect(classifyActivity({ ...key, status: "reported-use" })).toMatchObject({
    direction: "unknown",
    dateLabel: "反映日",
  });
  expect(
    resolveMetric({
      ...key,
      family: "transaction",
      metric: null,
      sourceAccount: "d-point:member",
      amountBasis: "signed-points",
    }),
  ).toMatchObject({
    unitDimension: "reward",
    aggregationRule: "non-additive",
    netAssetEligible: false,
  });
  for (const [claim, count] of [
    [coverage![0]!, 4],
    [parse(dPointHistory, dPointEmptyMonth()).coverage![0]!, 0],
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

test("a row without a marker, usage date or expiry stays, and only a marked award has an expiry", () => {
  const month = dPointMonth();
  const award = { ...month.rows[0]!, expirationDate: null };
  const use = { ...award, amount: "-10", action: "利用", actionClass: "point_use" };
  const rows = [award, use].flatMap((row) =>
    [row.icons, []].flatMap((icons) =>
      [row.usedDate, null].map((usedDate) => ({ ...row, icons, usedDate })),
    ),
  );
  expect(
    readDPointHistory({ ...month, rows }, "2096-02").map((row) => [
      row.status,
      row.category,
      row.usedDate,
      row.expiresOn,
    ]),
  ).toEqual(
    ["reported-award", "reported-use"].flatMap((status) =>
      ["limited", "unclassified"].flatMap((category) =>
        ["2096-01-28", null].map((usedDate) => [status, category, usedDate, null]),
      ),
    ),
  );
});

test("the explicit empty text is insufficient without the selected month and all filter", () => {
  const normal = dPointMonth(),
    empty = dPointEmptyMonth();
  const bad = [
    { ...empty, monthValue: "209601" },
    { ...empty, monthLabel: "2096年01月分" },
    { ...empty, filter: "失効" },
    { ...empty, emptyMessage: null },
    { ...empty, emptyMessage: "" },
    { ...normal, emptyMessage: empty.emptyMessage },
    ...[
      { reflectedDate: "2096/01/31" },
      { reflectedLabel: "利用日" },
      { usedDate: "利用日：2096/02/30" },
      { expirationDate: "有効期限：2095/02/29" },
      { description: " " },
      { amount: "-4" },
      { amount: "+0" },
      { amount: "+2.1" },
      { unit: "JPY" },
      { action: "失効" },
      { actionClass: "point_use" },
      { icons: ["未知"] },
      { icons: [] },
      { amount: "-1,200", action: "利用", actionClass: "point_use" },
    ].map((change) => ({ ...normal, rows: [{ ...normal.rows[0], ...change }] })),
  ];
  for (const value of bad)
    expect(() => readDPointHistory(value, "2096-02")).toThrow("d_point_shape_unsupported");
  expect(() =>
    readDPointHistory({ ...empty, monthValue: "209613", monthLabel: "2096年13月分" }, "2096-13"),
  ).toThrow("d_point_shape_unsupported");
});
