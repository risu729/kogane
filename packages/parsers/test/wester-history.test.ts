import { expect, test } from "bun:test";
import { coverageClaimViolations, snapshotEligibility } from "../../domain/src/coverage.ts";
import { resolveMetric } from "../../domain/src/metrics.ts";
import { DECIMAL_DIGIT_LIMIT } from "../../domain/src/values.ts";
import { classifyActivity } from "../../observation-shared/src/activity-semantics.ts";
import { PARSERS } from "../src/parsers/registry.ts";
import { westerPointsHistory } from "../src/parsers/wester-history.ts";
import type { ArtifactMeta, TransactionObservation } from "../src/types.ts";
import { westerHistoryMonth } from "./wester-fixture.ts";

const artifact: ArtifactMeta = {
  id: 1,
  sourceId: "wester",
  dataset: "points-history",
  artifactKey: "points-history/2096-02.json",
  fetchUnitKey: "points-history:2096-02",
  mime: "application/json",
  url: null,
  runStatus: "success",
  runFailureCount: 0,
  fetchedAt: "2096-03-01T00:00:00.000Z",
  sha256: "a".repeat(64),
};
const parse = (value: unknown, overrides: Partial<ArtifactMeta> = {}) =>
  westerPointsHistory.parse(new TextEncoder().encode(JSON.stringify(value)), {
    ...artifact,
    ...overrides,
  });

test("a month yields its rows in order, and equal rows stay two", () => {
  expect(PARSERS.filter((parser) => parser.accepts(artifact))).toEqual([westerPointsHistory]);
  const { observations, coverage } = parse(westerHistoryMonth());
  expect(observations).toHaveLength(3);
  expect(observations[0]).toEqual({
    kind: "transaction",
    sourceAccount: "wester:member:points",
    status: "reported-decrease",
    currency: "WESTER_POINT",
    amountText: "-300",
    amountScale: 0,
    observedAt: artifact.fetchedAt,
    asOf: "2096-02-20",
    description: "架空のポイント利用 架空の店",
    rawLocator: "json:$.rows[0]",
    extra: {
      _kogane: {
        amountBasis: "signed-points",
        dateBasis: "displayed-date",
        place: "架空鉄道",
        content: "架空のポイント利用",
        note: "架空の店",
        providerStableId: "unavailable",
      },
    },
  });
  const [, second, third] = observations as TransactionObservation[];
  // The text says "use" here, but the page shows an increase.
  expect(second).toMatchObject({
    status: "reported-increase",
    description: "架空サービス利用",
    amountText: "120",
    extra: { _kogane: { note: null } },
  });
  expect(third).toMatchObject({ amountText: "120", rawLocator: "json:$.rows[2]" });
  expect(coverageClaimViolations(coverage![0]!)).toEqual([]);
  expect(snapshotEligibility(coverage![0]!).replacesPrevious).toBe(false);
  const key = { sourceId: "wester", parserName: westerPointsHistory.name };
  expect(
    resolveMetric({
      ...key,
      family: "transaction",
      metric: null,
      sourceAccount: "wester:member:points",
      amountBasis: null,
    }),
  ).toMatchObject({
    aggregationRule: "non-additive",
    unitDimension: "reward",
    overlapGroup: "wester:member:points",
  });
  expect(
    (observations as TransactionObservation[]).map(
      ({ status }) =>
        classifyActivity({ ...key, status: status ?? null } as Parameters<
          typeof classifyActivity
        >[0]).statusLabel,
    ),
  ).toEqual(["減少の記録", "増加の記録", "増加の記録"]);
});

test("a month without rows claims nothing about other months", () => {
  const { observations, coverage } = parse({ ...westerHistoryMonth(), rows: [] });
  expect(observations).toEqual([]);
  expect(coverage).toMatchObject([
    {
      mode: "window",
      completeness: "unknown",
      membershipComplete: false,
      absenceMeaning: "unknown",
    },
  ]);
});

test("a row of another form, day or order and another page are refused", () => {
  const month = westerHistoryMonth();
  const [use, award] = month.rows as [string[], string[]];
  const withCell = (index: number, text: unknown) => ({
    ...month,
    rows: [use.map((cell, at) => (at === index ? text : cell))],
  });
  expect(parse({ ...month, rows: Array(100).fill(award) }).observations).toHaveLength(100);
  expect(parse(withCell(3, "-1,234,567 P")).observations).toMatchObject([
    { amountText: "-1234567" },
  ]);
  for (const candidate of [
    null,
    [],
    { ...month, member: "private" },
    { ...month, heading: "WESTERポイント照会" },
    { ...month, month: "2096-13" },
    { ...month, month: "2096-03" },
    { ...month, rows: {} },
    { ...month, rows: [award, use] },
    { ...month, rows: Array(101).fill(award) },
    { ...month, rows: [null] },
    { ...month, rows: [use.slice(1)] },
    { ...month, rows: [[...use, ""]] },
    ...["", "2096/02/30", "2096/01/20", "2096-02-20", "96/02/20"].map((day) => withCell(0, day)),
    withCell(1, ""),
    withCell(2, ""),
    withCell(2, "九".repeat(201)),
    withCell(4, null),
    ...[
      "",
      "0 P",
      "-0 P",
      "+300 P",
      "▲300 P",
      "－300 P",
      "300",
      "300P",
      "300 ポイント",
      "３００ P",
      "0300 P",
      "3,00 P",
      "3.0 P",
      "9".repeat(DECIMAL_DIGIT_LIMIT + 1) + " P",
    ].map((points) => withCell(3, points)),
  ])
    expect(() => parse(candidate)).toThrow(/^wester_history_unsupported$/u);
});

test("only the month's own unit of a signed-in run is read", () => {
  const partial = { runStatus: "partial", runFailureCount: 1 } as const;
  expect(
    parse(westerHistoryMonth(), { ...partial, unitScopeEligibility: "unit-independent-v1" })
      .observations,
  ).toHaveLength(3);
  for (const change of [
    { sourceId: "smart-ex" },
    { dataset: "points-balance" },
    { mime: "text/html" },
    { url: "https://example.invalid" },
    { artifactKey: "points-history/2096-01.json" },
    { fetchUnitKey: null },
    { fetchUnitKey: "points-balance" },
    { fetchUnitKey: "points-history:2096-01", artifactKey: "points-history/2096-01.json" },
    { period: "2096-01" },
    { statementState: "confirmed" },
    { runStatus: "failed" },
    partial,
  ] as const)
    expect(() => parse(westerHistoryMonth(), change)).toThrow("wester_history_unit_ineligible");
  for (const bytes of [new Uint8Array([0xff]), new Uint8Array([123])])
    expect(() => westerPointsHistory.parse(bytes, artifact)).toThrow("wester_history_json_invalid");
  expect(() => westerPointsHistory.parse(new Uint8Array(256 * 1024 + 1), artifact)).toThrow(
    "wester_history_unit_ineligible",
  );
});
