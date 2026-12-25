import { expect, test } from "bun:test";
import { coverageClaimViolations, snapshotEligibility } from "../../domain/src/coverage.ts";
import { resolveMetric } from "../../domain/src/metrics.ts";
import { DECIMAL_DIGIT_LIMIT } from "../../domain/src/values.ts";
import { classifyActivity } from "../../observation-shared/src/activity-semantics.ts";
import { PARSERS } from "../src/parsers/registry.ts";
import { jmbMileageActivity } from "../src/parsers/jmb-activity.ts";
import type { ArtifactMeta, TransactionObservation } from "../src/types.ts";
import { jmbActivityMonth, jmbEmptyMonth } from "./jmb-fixture.ts";

const artifact: ArtifactMeta = {
  id: 1,
  sourceId: "jal",
  dataset: "miles-activity",
  artifactKey: "miles-activity/2096-02.json",
  fetchUnitKey: "miles-activity:2096-02",
  mime: "application/json",
  url: null,
  runStatus: "success",
  runFailureCount: 0,
  fetchedAt: "2096-03-01T00:00:00.000Z",
  sha256: "a".repeat(64),
};
const parse = (value: unknown, overrides: Partial<ArtifactMeta> = {}) =>
  jmbMileageActivity.parse(new TextEncoder().encode(JSON.stringify(value)), {
    ...artifact,
    ...overrides,
  });

test("a month yields its rows in order, and equal rows stay two", () => {
  expect(PARSERS.filter((parser) => parser.accepts(artifact))).toEqual([jmbMileageActivity]);
  const { observations, coverage } = parse(jmbActivityMonth());
  expect(observations).toHaveLength(3);
  expect(observations[0]).toEqual({
    kind: "transaction",
    sourceAccount: "jal-mileage-bank:member:miles",
    status: "reported-increase",
    currency: "JMB_MILE",
    amountText: "400",
    amountScale: 0,
    observedAt: artifact.fetchedAt,
    asOf: "2096-02-03",
    description: "AA0001 架空-架空",
    rawLocator: "json:$.rows[0]",
    extra: {
      _kogane: {
        amountBasis: "signed-miles",
        dateBasis: "displayed-date",
        miles: "300",
        bonusMiles: "100",
        validMilesAfter: "1400",
        flight: { number: "AA0001", route: "架空-架空", mark: "◆", cabin: "Y" },
        flyOnPoints: "450",
        flightCount: "1",
        providerStableId: "unavailable",
      },
    },
  });
  const [, second, third] = observations as TransactionObservation[];
  expect(second).toMatchObject({
    description: "架空の提携サービス",
    amountText: "50",
    extra: { _kogane: { flight: null, validMilesAfter: "1450" } },
  });
  expect(third).toMatchObject({ amountText: "50", rawLocator: "json:$.rows[2]" });
  expect(coverageClaimViolations(coverage![0]!)).toEqual([]);
  expect(snapshotEligibility(coverage![0]!).replacesPrevious).toBe(false);
  const key = { sourceId: "jal", parserName: jmbMileageActivity.name };
  expect(
    resolveMetric({
      ...key,
      family: "transaction",
      metric: null,
      sourceAccount: "jal-mileage-bank:member:miles",
      amountBasis: null,
    }),
  ).toMatchObject({
    aggregationRule: "non-additive",
    unitDimension: "reward",
    overlapGroup: "jal-mileage-bank:member:miles",
  });
});

test("the sign alone gives the status, and the reader names no kind", () => {
  const month = {
    ...jmbEmptyMonth("2096-02"),
    rows: [
      ["96/02/01", "架空の特典交換", "-1,000", "0", "-1,000", "0", "0", "0"],
      ["96/02/02", "架空の調整", "20", "-20", "0", "0", "0", "0"],
      ["96/02/03", "架空の積算", "1,234,567", "0", "1,234,567", "1,234,567", "0", "0"],
    ],
  };
  const { observations } = parse(month);
  expect(
    (observations as TransactionObservation[]).map((row) => [row.status, row.amountText]),
  ).toEqual([
    ["reported-decrease", "-1000"],
    ["reported-unchanged", "0"],
    ["reported-increase", "1234567"],
  ]);
  const labels = (observations as TransactionObservation[]).map(
    ({ status }) =>
      classifyActivity({
        sourceId: "jal",
        parserName: jmbMileageActivity.name,
        status: status ?? null,
      } as Parameters<typeof classifyActivity>[0]).statusLabel,
  );
  expect(labels).toEqual(["減少の記録", "増減なしの記録", "増加の記録"]);
});

test("a month without rows claims nothing about other months", () => {
  const { observations, coverage } = parse(jmbEmptyMonth("2096-02"));
  expect(observations).toEqual([]);
  expect(coverage).toMatchObject([
    {
      mode: "window",
      completeness: "unknown",
      membershipComplete: false,
      absenceMeaning: "unknown",
      evidenceRefs: ["json:$.month", "json:$.opening"],
    },
  ]);
});

test("a lost, reordered or shifted row and another page are refused", () => {
  const month = jmbActivityMonth();
  const [flight, first, second] = month.rows as [string[], string[], string[]];
  const withRow = (row: unknown) => ({ ...month, rows: [flight, row] });
  for (const candidate of [
    null,
    [],
    { ...month, member: "private" },
    { ...month, page: month.page + "?code=1" },
    { ...month, title: "JAL | 会員ログイン" },
    { ...month, month: "2096-13" },
    { ...month, month: "2096-03" },
    { ...month, opening: "" },
    { ...month, opening: "-1" },
    { ...month, opening: "1,001" },
    { ...month, rows: {} },
    { ...month, rows: [first, second] },
    { ...month, rows: [flight, second] },
    { ...month, rows: [first, flight, second] },
    withRow(null),
    withRow(first.slice(1)),
    withRow([...first, ""]),
    withRow(["", ...first.slice(1)]),
    withRow(["96/02/30", ...first.slice(1)]),
    withRow(["96/01/10", ...first.slice(1)]),
    withRow(["96/02/02", ...first.slice(1)]),
    withRow(["2096/02/10", ...first.slice(1)]),
    withRow([first[0], "", ...first.slice(2)]),
    withRow([first[0], "九".repeat(201), ...first.slice(2)]),
    withRow([first[0], first[1], "0", "50", "50", "1,450", "", "0"]),
    withRow([first[0], first[1], "50", "1", "50", "1,450", "0", "0"]),
    ...[
      "+50",
      "50マイル",
      "５０",
      "050",
      "-0",
      "5,0",
      "5.0",
      "9".repeat(DECIMAL_DIGIT_LIMIT + 1),
    ].map((text) => withRow([first[0], first[1], text, "0", text, "1,450", "0", "0"])),
  ])
    expect(() => parse(candidate)).toThrow(/^jmb_activity_unsupported$/u);
});

test("only the month's own unit of a signed-in run is read", () => {
  const partial = { runStatus: "partial", runFailureCount: 1 } as const;
  expect(
    parse(jmbActivityMonth(), { ...partial, unitScopeEligibility: "unit-independent-v1" })
      .observations,
  ).toHaveLength(3);
  for (const change of [
    { sourceId: "jal-pay" },
    { dataset: "miles-balance" },
    { mime: "text/html" },
    { url: "https://example.invalid" },
    { artifactKey: "miles-activity/2096-01.json" },
    { fetchUnitKey: null },
    { fetchUnitKey: "miles-balance" },
    { fetchUnitKey: "miles-activity:2096-01", artifactKey: "miles-activity/2096-01.json" },
    { period: "2096-01" },
    { statementState: "confirmed" },
    { runStatus: "failed" },
    partial,
  ] as const)
    expect(() => parse(jmbActivityMonth(), change)).toThrow("jmb_activity_unit_ineligible");
  for (const bytes of [new Uint8Array([0xff]), new Uint8Array([123])])
    expect(() => jmbMileageActivity.parse(bytes, artifact)).toThrow("jmb_activity_json_invalid");
  expect(() => jmbMileageActivity.parse(new Uint8Array(256 * 1024 + 1), artifact)).toThrow(
    "jmb_activity_unit_ineligible",
  );
});
