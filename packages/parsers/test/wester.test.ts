import { expect, test } from "bun:test";
import { coverageClaimViolations, snapshotEligibility } from "../../domain/src/coverage.ts";
import { resolveMetric } from "../../domain/src/metrics.ts";
import { readWesterPointsBalance } from "../../domain/src/wester.ts";
import { DECIMAL_DIGIT_LIMIT } from "../../domain/src/values.ts";
import { classifyBalance } from "../../observation-shared/src/balance-semantics.ts";
import { PARSERS } from "../src/parsers/registry.ts";
import { westerPointsBalance } from "../src/parsers/wester.ts";
import type { ArtifactMeta } from "../src/types.ts";
import { westerFixture } from "./wester-fixture.ts";

const artifact: ArtifactMeta = {
  id: 1,
  sourceId: "wester",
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
  westerPointsBalance.parse(new TextEncoder().encode(JSON.stringify(value)), {
    ...artifact,
    ...overrides,
  });

test("WESTER keeps the displayed amounts and the two dated basic quantities together", () => {
  expect(PARSERS.filter((parser) => parser.accepts(artifact))).toEqual([westerPointsBalance]);
  const { observations, coverage } = parse(westerFixture());
  expect(observations).toMatchObject([
    {
      sourceAccount: "wester:member:points:total",
      metric: "displayed_wester_total",
      amountText: "1200",
      rawLocator: "json:$.sections[0].rows[0][1]",
    },
    {
      sourceAccount: "wester:member:points:basic",
      metric: "displayed_wester_basic",
      amountText: "1200",
      extra: {
        _kogane: {
          includedIn: "json:$.sections[0].rows[0][1]",
          validThroughRows: [
            {
              displayedExpiry: "2096/03/31 までの有効ポイント",
              validThrough: "2096-03-31",
              quantity: "480",
              rawLocator: "json:$.sections[1].rows[1]",
            },
            {
              displayedExpiry: "2097/03/31 までの有効ポイント",
              validThrough: "2097-03-31",
              quantity: "720",
              rawLocator: "json:$.sections[1].rows[2]",
            },
          ],
        },
      },
    },
    {
      sourceAccount: "wester:member:points:limited",
      metric: "displayed_wester_limited",
      amountText: "0",
      extra: { _kogane: { includedIn: "json:$.sections[0].rows[0][1]" } },
    },
  ]);
  expect(coverage).toMatchObject([
    {
      scopeKey: "wester/points-balance/unit=points-balance",
      expectedCount: 3,
      observedCount: 3,
      membershipComplete: true,
    },
  ]);
  expect(coverageClaimViolations(coverage![0]!)).toEqual([]);
  expect(snapshotEligibility(coverage![0]!).replacesPrevious).toBe(true);
  for (const row of observations) {
    if (row.kind !== "balance") throw new Error("expected only point balances");
    expect(row).toMatchObject({
      instrument: "WESTER_POINT",
      amountScale: 0,
      observedAt: artifact.fetchedAt,
    });
    const key = {
      sourceId: artifact.sourceId,
      parserName: westerPointsBalance.name,
      metric: row.metric,
      sourceAccount: row.sourceAccount,
    };
    expect(resolveMetric({ ...key, family: "balance", amountBasis: null })).toMatchObject({
      aggregationRule: "non-additive",
      netAssetEligible: false,
      unitDimension: "reward",
      overlapGroup: "wester:member:points",
      sourceAuthority: "provider-reported",
    });
    expect(classifyBalance(key)).toMatchObject({ assetClass: "reward", netAssetEligible: false });
  }
});

test("integer reconciliation never rounds away a discrepancy, dates stay civil and in display order", () => {
  const view = westerFixture();
  const [total, basic] = view.sections;
  total!.rows[0]![1] = "9007199254740993ポイント";
  basic!.rows[0]![1] = "9007199254740993ポイント";
  basic!.rows[1] = ["2097/03/31 までの有効ポイント", "9007199254740992ポイント"];
  basic!.rows[2] = ["2096/02/29 までの有効ポイント", "1ポイント"];
  const actual = readWesterPointsBalance(view);
  expect(actual.total).toBe("9007199254740993");
  expect(actual.basicRows.map((row) => row.validThrough)).toEqual(["2097-03-31", "2096-02-29"]);
  basic!.rows[2]![1] = "0ポイント";
  expect(() => parse(view)).toThrow("wester_points_unsupported");
});

test("refuse missing categories, unverified positive limited amounts, duplicate days and malformed rows", () => {
  const view = westerFixture();
  const [total, basic, limited] = view.sections;
  const entries = basic!.rows;
  const mutate = (changes: Record<string, unknown>) => ({
    ...view,
    sections: [total, { ...basic, ...changes }, limited],
  });
  for (const candidate of [
    null,
    [],
    [view, view],
    {},
    { ...view, card: "unexpected" },
    { ...view, heading: "WESTERポイント履歴" },
    { ...view, sections: [total, basic] },
    { ...view, sections: [total, basic, limited, limited] },
    { ...view, sections: [{ ...total, heading: "会員様の現在のWESTERポイント" }, basic, limited] },
    {
      ...view,
      sections: [{ ...total, rows: [["現在のポイント合計", "1201ポイント"]] }, basic, limited],
    },
    {
      ...view,
      sections: [
        { ...total, rows: [["現在のポイント合計", "1201ポイント"]] },
        basic,
        { ...limited, rows: [["現在のポイント合計", "1ポイント"]] },
      ],
    },
    { ...view, sections: [total, basic, { ...limited, rows: [] }] },
    { ...view, sections: [total, basic, { ...limited, heading: "チャージ専用ポイント" }] },
    { ...view, sections: [total, basic, { ...limited, rows: [...limited!.rows, entries[1]] }] },
    mutate({ hidden: "extra" }),
    mutate({ heading: "ポイント" }),
    mutate({ rows: entries.slice(0, 2) }),
    mutate({ rows: [entries[0], entries[1], [entries[1]![0], "720ポイント"]] }),
    mutate({
      rows: [entries[0], entries[1], ["2097/03/31 までの有効ポイント", "720ポイント", "extra"]],
    }),
    // One or three dated rows, as after a rollover, were never seen.
    mutate({ rows: [...entries, ["2098/03/31 までの有効ポイント", "1ポイント"]] }),
    // Zero was seen only in the limited section.
    mutate({
      rows: [
        entries[0],
        ["2096/03/31 までの有効ポイント", "1200ポイント"],
        ["2097/03/31 までの有効ポイント", "0ポイント"],
      ],
    }),
    {
      ...view,
      sections: [
        { ...total, rows: [["現在のポイント合計", "0ポイント"]] },
        {
          ...basic,
          rows: [
            ["現在のポイント合計", "0ポイント"],
            ["2096/03/31 までの有効ポイント", "0ポイント"],
            ["2097/03/31 までの有効ポイント", "0ポイント"],
          ],
        },
        limited,
      ],
    },
    ...[
      "",
      "-720ポイント",
      "720P",
      "720.0ポイント",
      "0720ポイント",
      "７２０ポイント",
      "1,300ポイント",
      "9".repeat(DECIMAL_DIGIT_LIMIT + 1) + "ポイント",
    ].map((amount) => mutate({ rows: [entries[0], entries[1], [entries[2]![0], amount]] })),
    ...[
      "",
      "2095/02/29",
      "0000/01/01",
      "2097/04/31",
      "2097/3/31",
      "2097-03-31",
      "2097/03/31 00:00",
    ].map((date) =>
      mutate({ rows: [entries[0], entries[1], [date + " までの有効ポイント", "720ポイント"]] }),
    ),
  ])
    expect(() => parse(candidate)).toThrow("wester_points_unsupported");
});

test("the single inquiry requires its own complete unit and sealed projection", () => {
  // A month of the history can fail beside it.
  const partial = { runStatus: "partial", runFailureCount: 1 } as const;
  expect(
    parse(westerFixture(), { ...partial, unitScopeEligibility: "unit-independent-v1" }),
  ).toEqual(parse(westerFixture()));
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
    { runStatus: "partial", runFailureCount: 1 },
    { runStatus: "failed", runFailureCount: 1, unitScopeEligibility: "unit-independent-v1" },
  ] as const)
    expect(() => parse(westerFixture(), change)).toThrow("wester_unit_ineligible");
  for (const bytes of [new Uint8Array([0xff]), new Uint8Array([123])])
    expect(() => westerPointsBalance.parse(bytes, artifact)).toThrow("wester_json_invalid");
  expect(() => westerPointsBalance.parse(new Uint8Array(8 * 1024 + 1), artifact)).toThrow(
    "wester_unit_ineligible",
  );
});
