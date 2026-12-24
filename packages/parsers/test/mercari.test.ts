import { expect, test } from "bun:test";
import { coverageClaimViolations, snapshotEligibility } from "../../domain/src/coverage.ts";
import { transactionFamilyEntry } from "../../domain/src/event-families.ts";
import { readMercariSalesHistory } from "../../domain/src/mercari.ts";
import { resolveMetric } from "../../domain/src/metrics.ts";
import { classifyActivity } from "../../observation-shared/src/activity-semantics.ts";
import { mercariSalesHistory } from "../src/parsers/mercari.ts";
import { PARSERS } from "../src/parsers/registry.ts";
import type { ArtifactMeta } from "../src/types.ts";
import { mercariFixture, mercariYearFixture, mercariShortYear } from "./mercari-fixture.ts";

const artifact: ArtifactMeta = {
  id: 1,
  sourceId: "mercari-family",
  dataset: "sales-history",
  artifactKey: "sales-history.json",
  fetchUnitKey: "sales-history",
  mime: "application/json",
  url: null,
  runStatus: "success",
  runFailureCount: 0,
  fetchedAt: "2096-03-01T00:00:00.000Z",
  sha256: "a".repeat(64),
};
const parse = (value: unknown, overrides: Partial<ArtifactMeta> = {}) =>
  mercariSalesHistory.parse(new TextEncoder().encode(JSON.stringify(value)), {
    ...artifact,
    ...overrides,
  });

test("the completed-sale table preserves the price and costs without assuming a wallet posting", () => {
  expect(PARSERS.filter((p) => p.accepts(artifact))).toEqual([mercariSalesHistory]);
  const view = mercariFixture(3);
  const { observations, coverage } = parse(view);
  expect(observations).toHaveLength(60);
  expect(observations[0]).toEqual({
    kind: "transaction",
    sourceAccount: "mercari:member:sales",
    externalId: view.pages[0]!.rows[0]![0]!,
    status: "reported-sale",
    amountText: "1140",
    amountScale: 0,
    amountMinor: 1140,
    currency: "JPY",
    asOf: "2096-02-29",
    observedAt: artifact.fetchedAt,
    rawLocator: "json:$.pages[0].rows[0]",
    extra: {
      _kogane: {
        identityOrigin: "collector-fingerprint",
        amountBasis: "displayed-sale-profit",
        dateBasis: "purchase-completion-day",
        selectedYear: null,
        purchaseCompletionDay: "2096-02-29",
        grossYen: "1500",
        salesFeeYen: "150",
        shippingYen: "210",
        otherCosts: "---",
        taxRate: "10%",
        donation: "---",
      },
    },
  });
  expect(observations[59]).toMatchObject({
    externalId: view.pages[2]!.rows[19]![0]!,
    rawLocator: "json:$.pages[2].rows[19]",
  });
  expect(coverage).toMatchObject([
    {
      scopeKey: "mercari-family/sales-history/unit=sales-history",
      mode: "window",
      completeness: "unknown",
      membershipComplete: false,
      observedCount: 60,
      expectedCount: null,
      absenceMeaning: "not-applicable",
    },
  ]);
  expect(coverageClaimViolations(coverage![0]!)).toEqual([]);
  expect(snapshotEligibility(coverage![0]!).replacesPrevious).toBe(false);
  const lookup = { sourceId: "mercari-family", parserName: "mercari-sales-history" };
  expect(
    resolveMetric({
      ...lookup,
      family: "transaction",
      metric: null,
      sourceAccount: "mercari:member:sales",
      amountBasis: "displayed-sale-profit",
    }),
  ).toMatchObject({
    aggregationRule: "non-additive",
    netAssetEligible: false,
    sourceAuthority: "provider-reported",
  });
  expect(classifyActivity({ ...lookup, status: "reported-sale" })).toMatchObject({
    kind: "unknown",
    direction: "unknown",
    settlementDate: null,
    amountLabel: "販売利益",
    dateLabel: "購入完了日",
  });
  expect(transactionFamilyEntry(lookup.sourceId, lookup.parserName)).toMatchObject({
    identity: { externalId: "collector_fingerprint", stageAReads: "fingerprint" },
    families: [{ family: "marketplace-sale", writer: "unsupported" }],
  });
});

test("the active year, route and every day must agree even on a short first page", () => {
  const more = mercariYearFixture(2);
  const short = mercariShortYear();
  expect(parse(more).observations).toHaveLength(40);
  const result = parse(short);
  expect(result.observations).toHaveLength(2);
  expect(result.observations[0]).toMatchObject({ extra: { _kogane: { selectedYear: "2096" } } });
  expect(result.coverage).toMatchObject([
    { observedCount: 2, mode: "window", completeness: "unknown", membershipComplete: false },
  ]);
  const [first, second] = more.pages;
  const only = short.pages[0]!;
  for (const candidate of [
    mercariYearFixture(3),
    { pages: [{ ...only, rows: [] }] },
    { pages: [{ ...only, next: "次へ" }] },
    { pages: [{ ...only, selected: "全期間" }] },
    { pages: [{ ...only, selected: "2095年" }] },
    { pages: [{ ...only, selected: "2096" }] },
    { pages: [{ ...only, route: only.route + "&page=1" }] },
    { pages: [{ ...first, next: null }] },
    { pages: [only, second] },
    { pages: [first, { ...second, next: null, rows: second!.rows.slice(1) }] },
    { pages: [first, { ...second, selected: "全期間", route: mercariFixture(2).pages[1]!.route }] },
    { pages: [first, { ...second, route: second!.route.replace("&page=2", "&page=3") }] },
    { pages: [first, { ...second, route: second!.route.replace("2096", "2095") }] },
  ])
    expect(() => parse(candidate)).toThrow("mercari_sales_history_unsupported");
  second!.rows[19]![8] = "2095/12/31";
  expect(() => parse(more)).toThrow("mercari_sales_history_unsupported");
});

test("use exact integer costs, preserving equal-looking sales under distinct pseudonyms", () => {
  const view = mercariFixture();
  const row = view.pages[0]!.rows[0]!;
  row[1] = "¥9007199254741353";
  row[6] = "¥9007199254740993";
  const { observations } = parse(view);
  expect(observations[0]).toMatchObject({ amountText: "9007199254740993" });
  expect(observations[0]).not.toHaveProperty("amountMinor");
  expect(observations[1]).toMatchObject({ amountText: "1140" });
  row[6] = "¥9007199254740992";
  expect(() => parse(view)).toThrow("mercari_sales_history_unsupported");
});

test("unknown routes, inactive filters, unverified pagination and repeated references fail the unit", () => {
  const { pages } = mercariFixture(3);
  const [first, second, third] = pages;
  const mutate = (change: Record<string, unknown>) => ({ pages: [{ ...first, ...change }] });
  for (const candidate of [
    null,
    [],
    {},
    { pages: [] },
    { pages: mercariFixture(4).pages },
    { pages, member: "extra" },
    { pages: [second] },
    { pages: [first, third] },
    { pages: [first, first] },
    { pages: [first, { ...second, selected: "2096年" }] },
    { pages: [first, { ...second, previous: null }] },
    mutate({ route: "https://jp.mercari.com/mypage/listings/completed" }),
    mutate({ route: "https://jp.mercari.com.invalid/mypage/listings/sold" }),
    mutate({ route: first!.route + "?page=1" }),
    mutate({ heading: "取引画面" }),
    mutate({ tab: "売却済み" }),
    mutate({ active: null }),
    mutate({ periodLabel: "期間" }),
    mutate({ selected: "" }),
    mutate({ completionNotice: "" }),
    mutate({ startNotice: "" }),
    mutate({ previous: "前へ" }),
    mutate({ next: null }),
    mutate({ headers: first!.headers.slice().reverse() }),
    mutate({ rows: [] }),
    mutate({ rows: first!.rows.slice(1) }),
    mutate({ rows: [...first!.rows, first!.rows[0]] }),
  ])
    expect(() => parse(candidate)).toThrow("mercari_sales_history_unsupported");
  const repeated = mercariFixture(2);
  repeated.pages[1]!.rows[5]![0] = repeated.pages[0]!.rows[19]![0]!;
  expect(() => parse(repeated)).toThrow("mercari_sales_history_unsupported");
});

test("unsupported cells or private references never enter sale observations or error text", () => {
  const changes: [number, string][] = [
    [0, "private-title"],
    [0, "/transaction/raw"],
    [0, "mercari-sale-v1-" + "g".repeat(64)],
    [0, mercariFixture().pages[0]!.rows[1]![0]!],
    [1, "¥1,500"],
    [1, "¥01500"],
    [1, "¥-1500"],
    [1, "1500円"],
    [1, "¥１５００"],
    [2, "¥151"],
    [3, "---"],
    [4, "¥0"],
    [5, "101%"],
    [5, "10"],
    [6, "¥1100"],
    [7, "¥50"],
    [8, "2095/02/29"],
    [8, "2019/12/31"],
    [8, "2096/2/29"],
    [8, "2096/02/29 00:00"],
    [9, "extra"],
  ];
  for (const [index, text] of changes) {
    const view = mercariFixture();
    view.pages[0]!.rows[0]![index] = text;
    expect(() => parse(view)).toThrow(/^mercari_sales_history_unsupported$/u);
  }
  const view = mercariFixture();
  view.pages[0]!.rows[0]!.pop();
  expect(() => readMercariSalesHistory(view)).toThrow("mercari_sales_history_unsupported");
});

test("a completion day may not be later than the capture's day in Japan", () => {
  const view = mercariFixture();
  view.pages[0]!.rows[0]![8] = "2096/03/01";
  // 15:00 UTC is midnight in Japan.
  expect(parse(view, { fetchedAt: "2096-02-29T15:00:00.000Z" }).observations).toHaveLength(20);
  expect(() => parse(view, { fetchedAt: "2096-02-29T14:59:59.999Z" })).toThrow(
    "mercari_sales_history_unsupported",
  );
});

test("one successful independent history unit can contribute a window in a partial run", () => {
  const sample = mercariFixture();
  const partial = {
    runStatus: "partial",
    runFailureCount: 1,
    unitScopeEligibility: "unit-independent-v1",
  } as const;
  expect(parse(sample, partial)).toEqual(parse(sample));
  for (const change of [
    { sourceId: "merpay" },
    { dataset: "balance" },
    { mime: "text/html" },
    { url: "https://example.invalid" },
    { artifactKey: "history.json" },
    { fetchUnitKey: null },
    { fetchUnitKey: "balance" },
    { period: "2096" },
    { runWindow: { from: "2096-01-01", to: "2096-12-31" } },
    { statementState: "confirmed" },
    { runFailureCount: 1 },
    { runStatus: "partial", runFailureCount: 1 },
    { ...partial, runStatus: "failed" },
  ] as const)
    expect(() => parse(sample, change)).toThrow("mercari_sales_unit_ineligible");
  expect(() => mercariSalesHistory.parse(new Uint8Array(128 * 1024 + 1), artifact)).toThrow(
    "mercari_sales_unit_ineligible",
  );
  for (const bytes of [new Uint8Array([0xff]), new Uint8Array([123])])
    expect(() => mercariSalesHistory.parse(bytes, artifact)).toThrow("mercari_sales_json_invalid");
});
