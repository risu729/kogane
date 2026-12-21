import { describe, expect, test } from "bun:test";
import { resolveMetric } from "../../domain/src/metrics.ts";
import {
  readEposMonthlyUsage,
  readEposPayments,
  readEposPaymentHistory,
  readEposPoints,
  readEposPrepaidBalance,
} from "../../domain/src/epos.ts";
import type { ArtifactMeta, Parser } from "../src/types.ts";
import {
  eposMonthlyUsage,
  eposPayments,
  eposPaymentHistory,
  eposPoints,
  eposPrepaidBalance,
} from "../src/parsers/epos.ts";
import { PARSERS } from "../src/parsers/registry.ts";
import {
  eposBills,
  eposEmpty,
  eposPaid,
  eposReward,
  eposUsage,
  eposWallet,
} from "./epos-fixture.ts";

function meta(parser: Parser): ArtifactMeta {
  const dataset = parser.name.slice("epos-".length);
  return {
    id: 1,
    sourceId: "epos",
    dataset,
    runStatus: "success",
    runFailureCount: 0,
    url: null,
    mime: "application/json",
    fetchedAt: "2096-07-01T00:00:00.000Z",
    sha256: "0".repeat(64),
    ...(parser === eposMonthlyUsage
      ? { artifactKey: "usage/2096-02.json", fetchUnitKey: "usage:2096-02", period: "2096-02" }
      : { artifactKey: dataset + ".json", fetchUnitKey: dataset }),
  };
}
function parse(parser: Parser, value: unknown, overrides: Partial<ArtifactMeta> = {}) {
  return parser.parse(new TextEncoder().encode(JSON.stringify(value)), {
    ...meta(parser),
    ...overrides,
  });
}
const samples = [
  [eposMonthlyUsage, eposUsage()],
  [eposPayments, eposBills()],
  [eposPaymentHistory, eposPaid()],
  [eposPoints, eposReward()],
  [eposPrepaidBalance, eposWallet()],
] as const;
for (const [parser, value] of samples) {
  describe(parser.name, () => {
    test("metadata binds source, unit, key, period, MIME, clean eligibility and one parser", () => {
      expect(PARSERS.filter((p) => p.accepts(meta(parser)))).toEqual([parser]);
      const invalid: Partial<ArtifactMeta>[] = [
        { sourceId: "other" },
        { mime: "text/html" },
        { dataset: "unknown" },
        { artifactKey: "other.json" },
        { fetchUnitKey: null },
        { url: "https://example.invalid/" },
        { period: "2095-05" },
        { statementState: "confirmed" },
        { runStatus: "partial", runFailureCount: 1 },
        { runFailureCount: 1 },
        { runStatus: "failed", unitScopeEligibility: "unit-independent-v1" },
      ];
      for (const override of invalid)
        expect(() => parse(parser, value, override)).toThrow("epos_unit_ineligible");
      expect(
        parse(parser, value, {
          runStatus: "partial",
          runFailureCount: 1,
          unitScopeEligibility: "unit-independent-v1",
        }),
      ).toEqual(parse(parser, value));
      expect(() => parser.parse(new Uint8Array([0xff]), meta(parser))).toThrow("epos_json_invalid");
      expect(() => parse(parser, { ...value, unrelated: "synthetic" })).toThrow(
        /^epos_shape_unsupported$/u,
      );
    });
    test("every measurement stays provider reported and non-additive", () => {
      const { observations } = parse(parser, value);
      expect(observations.length).toBeGreaterThan(0);
      for (const item of observations) {
        expect(["transaction", "balance"]).toContain(item.kind);
        const metric = resolveMetric({
          family: item.kind,
          sourceId: "epos",
          parserName: parser.name,
          metric: item.kind === "balance" ? item.metric : null,
          sourceAccount: item.sourceAccount,
          amountBasis: null,
        });
        expect(metric).toMatchObject({
          sourceAuthority: "provider-reported",
          aggregationRule: "non-additive",
          netAssetEligible: false,
        });
      }
    });
  });
}

test("month membership requires both tables and their explicit empty markers", () => {
  expect(parse(eposMonthlyUsage, eposEmpty(), { period: null })).toMatchObject({
    observations: [],
    coverage: [
      {
        observedCount: 0,
        expectedCount: null,
        scopeKey: "epos/monthly-usage/unit=usage:2096-02",
        absenceMeaning: "complete-empty",
      },
    ],
  });
  expect(() => readEposMonthlyUsage(eposEmpty(), "2096-04")).toThrow();
  expect(() =>
    readEposMonthlyUsage({ ...eposEmpty(), cashAdvances: undefined }, "2096-02"),
  ).toThrow();
  for (const rows of [[], [[""]], eposUsage().shopping.rows]) {
    const input = eposEmpty();
    input.cashAdvances.rows = rows;
    expect(() => readEposMonthlyUsage(input, input.month)).toThrow();
  }
  const mixed = eposUsage();
  mixed.shopping.rows.push(["ご利用履歴はございません。"]);
  expect(() => readEposMonthlyUsage(mixed, mixed.month)).toThrow();
});
test("preserve duplicate usage and cancellation across reorder, with no posting claim", () => {
  const usage = eposUsage();
  const initial = parse(eposMonthlyUsage, usage).observations;
  const ids = (rows: typeof initial) =>
    rows.map((item) => (item.kind === "transaction" ? item.externalId : null));
  expect(new Set(ids(initial)).size).toBe(3);
  expect(initial[0]).toMatchObject({
    status: "reported-usage",
    amountText: "1230",
    amountMinor: 1230,
    description: "合成 店舗",
    asOf: "2096-02-29",
  });
  expect(initial[2]).toMatchObject({
    status: "reported-cancellation",
    amountText: "-1230",
    amountMinor: -1230,
    extra: {
      _kogane: { usageMonth: "2096-02", cancelledOn: "2096-03-01", paymentStartMonth: "2096-04" },
    },
  });
  usage.shopping.rows[2]![6] = "お取消日2096年03月01日";
  usage.shopping.rows.reverse();
  expect(ids(parse(eposMonthlyUsage, usage).observations).sort()).toEqual(ids(initial).sort());
  usage.shopping.rows[1]![3] = "9,007,199,254,740,993円";
  const exact = parse(eposMonthlyUsage, usage).observations[1]!;
  expect(exact).toMatchObject({ amountText: "9007199254740993", amountScale: 0 });
  expect(exact).not.toHaveProperty("amountMinor");
});
test("wrong usage date, unknown payment type and conflicting cancellation signs fail the whole unit", () => {
  for (const [column, invalid] of [
    [0, "2096/03/01"],
    [0, "2096/02/30"],
    [1, ""],
    [2, "-"],
    [3, "1,23円"],
    [3, "-1,230円"],
    [4, "2回払い"],
    [5, "2096/13"],
    [6, "お取消日2096年03月01日"],
  ] as const) {
    const usage = eposUsage();
    usage.shopping.rows[0]![column] = invalid;
    expect(() => parse(eposMonthlyUsage, usage)).toThrow("epos_shape_unsupported");
  }
  for (const invalid of ["", "お取消日：2096年03月01日", "お取消日2096年02月30日"]) {
    const usage = eposUsage();
    usage.shopping.rows[2]![6] = invalid;
    expect(() => parse(eposMonthlyUsage, usage)).toThrow("epos_shape_unsupported");
  }
});
test("bill dates, bank dates and explicit finality stay separate, including exact zero", () => {
  const { observations } = parse(eposPayments, eposBills());
  expect(observations).toMatchObject([
    {
      kind: "balance",
      metric: "displayed_current_payment_yen",
      amountText: "2010",
      extra: { _kogane: { scheduledOn: "2096-02-28", debitOn: "2096-02-29", finality: "確定" } },
    },
    {
      kind: "balance",
      metric: "displayed_next_payment_yen",
      amountText: "0",
      extra: { _kogane: { scheduledOn: "2096-03-28", debitOn: null, finality: "未確定" } },
    },
  ]);
  for (const invalid of ["10円", "", "10円(仮)", "100.00円(確定)", "1,00円(確定)"]) {
    const input = eposBills();
    input.amounts[2] = invalid;
    expect(() => readEposPayments(input)).toThrow();
  }
  const wrongDate = eposBills();
  wrongDate.dates[1] = "2096年02月28日(お引落し日 2096年02月30日)";
  expect(() => readEposPayments(wrongDate)).toThrow();
});
test("reported payments preserve their own method and dates without inventing absent months", () => {
  const { observations } = parse(eposPaymentHistory, eposPaid());
  expect(observations).toMatchObject([
    {
      kind: "transaction",
      status: "reported-payment",
      asOf: "2096-02-09",
      amountText: "12000",
      extra: { _kogane: { paymentMethod: "口座引落" } },
    },
    { kind: "transaction", status: "reported-payment", asOf: "2095-12-09", amountText: "100" },
  ]);
  for (const rows of [
    [],
    [["2096/02/29", "120円", "振込", ""]],
    [["2096/02/30", "120円", "口座引落", ""]],
    [["2096/02/29", "120円", "口座引落", "synthetic"]],
  ])
    expect(() => readEposPaymentHistory({ ...eposPaid(), rows })).toThrow();
});
test("point movement counters never become holdings or lot expiries, prepaid keeps a dated yen balance", () => {
  const reward = parse(eposPoints, eposReward()).observations;
  expect(reward).toMatchObject([
    {
      sourceAccount: "epos:member:points:total",
      metric: "displayed_epos_point_total",
      amountText: "1004",
      instrument: "EPOS_POINT",
    },
  ]);
  const facts = reward[0]!.extra._kogane as Record<string, unknown>;
  expect(facts.monthlyMovements).toHaveLength(6);
  expect(facts.monthlyMovements).toContainEqual({ month: "2096-06", credit: "55", debit: "20" });
  expect(facts).not.toHaveProperty("observedExpiry");
  expect(parse(eposPrepaidBalance, eposWallet()).observations).toMatchObject([
    {
      sourceAccount: "epos:member:prepaid",
      amountText: "1200",
      asOf: "2096-02-29",
      instrument: "JPY",
    },
  ]);
  const rewardInput = eposReward();
  rewardInput.months[0]!.month = "2096年05月";
  expect(() => readEposPoints(rewardInput)).toThrow();
  expect(() => readEposPoints({ ...eposReward(), months: [] })).toThrow();
  const signed = eposReward();
  signed.months[1]!.debit = "減算：-20ポイント";
  expect(() => readEposPoints(signed)).toThrow();
  expect(() =>
    readEposPrepaidBalance({ label: "現在の残高(2096/02/30現在)", balance: "1円" }),
  ).toThrow();
  expect(() => readEposPrepaidBalance({ ...eposWallet(), balance: "0ポイント" })).toThrow();
});

test("reject values outside the stored decimal contract", () => {
  expect(() => readEposPoints({ ...eposReward(), balance: "1".repeat(4097) + "ポイント" })).toThrow(
    "epos_shape_unsupported",
  );
  const usage = eposUsage();
  usage.shopping.rows[2]![3] = "-" + "1".repeat(4096) + "円";
  expect(() => readEposMonthlyUsage(usage, usage.month)).toThrow("epos_shape_unsupported");
});
