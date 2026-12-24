import { expect, test } from "bun:test";
import type { ArtifactMeta, Parser } from "../src/types.ts";
import { PARSERS } from "../src/parsers/registry.ts";
import { mufgCardOverview, mufgCardConfirmedUsage } from "../src/parsers/mufg-card.ts";
import { cardOverview, confirmedUsage, testCard } from "./mufg-card-fixture.ts";
import { resolveMetric } from "../../domain/src/metrics.ts";

function artifact(parser: Parser): ArtifactMeta {
  return {
    sourceId: "mufg-card",
    id: 1,
    runStatus: "success",
    runFailureCount: 0,
    url: null,
    mime: "application/json",
    fetchedAt: "2096-02-04T08:30:00.000Z",
    sha256: "0".repeat(64),
    ...(parser === mufgCardOverview
      ? {
          dataset: "billing-overview",
          artifactKey: "overview/" + testCard + ".json",
          fetchUnitKey: "overview:" + testCard,
        }
      : {
          dataset: "confirmed-usage",
          artifactKey: "confirmed/" + testCard + "/2096-02.json",
          fetchUnitKey: "confirmed:" + testCard + ":2096-02",
          period: "2096-02",
        }),
  };
}
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const overview = (data: unknown) =>
  mufgCardOverview.parse(encode(data), artifact(mufgCardOverview));
const usage = (data: unknown) =>
  mufgCardConfirmedUsage.parse(encode(data), artifact(mufgCardConfirmedUsage));

test("report both separately labelled amounts and exchangeable points with distinct units", () => {
  const result = overview(cardOverview());
  expect(result.observations).toMatchObject([
    {
      sourceAccount: "mufg-card:" + testCard,
      metric: "displayed_confirmed_payment_yen",
      amountMinor: 2400,
      instrument: "JPY",
      extra: { _kogane: { scheduledOn: "2096-02-09", finality: "confirmed" } },
    },
    {
      sourceAccount: "mufg-card:" + testCard,
      metric: "displayed_provisional_payment_yen",
      amountMinor: 0,
      instrument: "JPY",
      extra: { _kogane: { scheduledOn: "2096-03-09", finality: "provisional" } },
    },
    {
      sourceAccount: "mufg-card:" + testCard + ":exchangeable",
      amountText: "13",
      instrument: "MDC_EXCHANGEABLE_POINT",
    },
  ]);
  for (const obs of result.observations) {
    if (obs.kind !== "balance") throw new Error("unexpected event");
    const metric = resolveMetric({
      sourceId: "mufg-card",
      parserName: mufgCardOverview.name,
      family: "balance",
      metric: obs.metric,
      sourceAccount: obs.sourceAccount,
      amountBasis: null,
    });
    expect(metric).toMatchObject({ netAssetEligible: false, aggregationRule: "non-additive" });
    expect(obs.asOf).toBeUndefined();
  }
});

test("one-payment purchase dates are not the payment month, identical rows remain distinct", () => {
  const rows = usage(confirmedUsage()).observations;
  expect(rows).toHaveLength(2);
  const ids = rows.map((row) => {
    if (row.kind !== "transaction") throw new Error("unexpected amount");
    expect(row).toMatchObject({
      asOf: "2096-01-04",
      amountMinor: 1200,
      currency: "JPY",
      status: "reported-usage",
      extra: { _kogane: { scheduledOn: "2096-02-09", note: "１月分" } },
    });
    return row.externalId;
  });
  expect(new Set(ids).size).toBe(2);
  expect(usage(confirmedUsage()).observations).toEqual(rows);
});

test("both parsers bind the card, dataset and period to their unit and refuse stray fields", () => {
  for (const [parser, data] of [
    [mufgCardOverview, cardOverview()],
    [mufgCardConfirmedUsage, confirmedUsage()],
  ] as const) {
    const meta = artifact(parser);
    expect(PARSERS.filter((p) => p.accepts(meta))).toEqual([parser]);
    for (const patch of [
      { sourceId: "epos" },
      { dataset: "other" },
      { mime: "text/html" },
      { url: "https://example.invalid/" },
      { fetchUnitKey: "other" },
      { artifactKey: "other" },
      { period: "2095-08" },
      { statementState: "pending" },
      { runStatus: "failed" as const },
      { runStatus: "partial" as const, runFailureCount: 1 },
    ])
      expect(() => parser.parse(encode(data), { ...meta, ...patch })).toThrow();
    for (const change of [
      { card: "card-0000000000000000" },
      { card: "card-othercardfixture" },
      { name: "private example" },
      { heading: "ログイン" },
      { section: "ご請求明細" },
    ])
      expect(() => parser.parse(encode({ ...data, ...change }), meta)).toThrow();
    for (const bytes of [
      new Uint8Array([255]),
      new Uint8Array(1024 * 1024 + 1),
      encode(null),
      encode([]),
    ])
      expect(() => parser.parse(bytes, meta)).toThrow();
  }
});

test("unknown amounts stay unknown and swapped states or ambiguous days are refused", () => {
  const valid = cardOverview();
  for (const bills of [
    [],
    [...valid.bills].reverse(),
    [...valid.bills, valid.bills[0]],
    ...["－", "0", "△34円", "-3円", "00円", "1,0円", "", "9".repeat(300) + "円"].map((b) => [
      ["未確定分", "2096年3月9日", b],
      valid.bills[1],
    ]),
    ...["2096年2月9日", "2096年2月30日", "2096年1月11日", "2096-03-09"].map((d) => [
      ["未確定分", d, "12円"],
      valid.bills[1],
    ]),
  ])
    expect(() => overview({ ...valid, bills })).toThrow();
  for (const points of [
    ["ポイント", "2ポイント"],
    ["交換可能ポイント", ""],
    ["交換可能ポイント", "5円"],
    null,
  ])
    expect(() => overview({ ...valid, points })).toThrow();
});

test("only a known, non-empty confirmed detail can state purchases", () => {
  const data = confirmedUsage();
  for (const patch of [
    { heading: "ご利用明細の照会(未確定分)" },
    { headers: data.headers.slice(0, 1) },
    { payment: ["お支払日", "2096年02月30日"] },
    { payment: ["お支払日", "2096年03月09日"] },
    { rows: [] },
    { rows: Array.from({ length: 1001 }, () => data.rows[0]) },
  ])
    expect(() => usage({ ...data, ...patch })).toThrow();
  const overseas = ["", "", "", ""];
  const purchase = ["2096/01/01", "店", "１", "", "2", ""];
  const plain = usage({ ...data, rows: [data.rows[0], [...purchase, ...overseas]] }).observations;
  expect(plain).toHaveLength(2);
  expect(plain[1]!.extra).not.toHaveProperty("_kogane.note");
  const noted = (note: string) => [...purchase.slice(0, 5), note, ...overseas];
  for (const note of ["１月分", "９月分", "１０月分", "１２月分"])
    expect(usage({ ...data, rows: [noted(note)] }).observations[0]).toMatchObject({
      extra: { _kogane: { note } },
    });
  for (const row of [
    ["", "会員名", "", "", "", "", ...overseas],
    ["2096/02/10", "店", "１", "", "2", "", ...overseas],
    ["2095/02/29", "店", "１", "", "2", "", ...overseas],
    ["2096/01/01", "", "１", "", "2", "", ...overseas],
    ["2096/01/01", "店", "1", "", "2", "", ...overseas],
    ["2096/01/01", "店", "２", "１", "2", "", ...overseas],
    ["2096/01/01", "店", "１", "１", "2", "", ...overseas],
    ["2096/01/01", "店", "１", "", "-2", "", ...overseas],
    // Another note is unread text and refuses the month.
    ...["返品", "１３月分", "０月分", "1月分", "１月分 返品"].map(noted),
    // So does any overseas cell.
    ...overseas.map((_, filled) => [
      ...purchase,
      ...overseas.map((cell, i) => (i === filled ? "USD" : cell)),
    ]),
    purchase,
    [...purchase, ...overseas, ""],
  ])
    expect(() => usage({ ...data, rows: [data.rows[0], row] })).toThrow();
});
