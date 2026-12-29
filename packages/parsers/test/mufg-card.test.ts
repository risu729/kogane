import fc from "fast-check";
import { expect, test } from "vitest";
import type { ArtifactMeta, Parser } from "../src/types.ts";
import { PARSERS } from "../src/parsers/registry.ts";
import {
  mufgCardOverview,
  mufgCardConfirmedUsage,
  mufgCardUnconfirmedUsage,
} from "../src/parsers/mufg-card.ts";
import { cardOverview, confirmedUsage, testCard, unconfirmedUsage } from "./mufg-card-fixture.ts";
import { resolveMetric } from "../../domain/src/metrics.ts";

const month = (state: string, period: string) => ({
  dataset: state + "-usage",
  artifactKey: state + "/" + testCard + "/" + period + ".json",
  fetchUnitKey: state + ":" + testCard + ":" + period,
  period,
});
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
      : parser === mufgCardConfirmedUsage
        ? month("confirmed", "2096-02")
        : month("unconfirmed", "2096-03")),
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

// ADR 0148. A line keeps its occurrence when another purchase moves or the
// payment columns disappear. The count itself must reflect the table we read.
test("MUFG spellings and layouts preserve exact yen, coverage and occurrence identities", () => {
  const data = confirmedUsage();
  const withoutPaymentColumns = (cells: string[]) => [...cells.slice(0, 2), ...cells.slice(4)];
  const headers = [withoutPaymentColumns(data.headers[0]!), data.headers[1]];
  const grouped = new Intl.NumberFormat("en-US");
  const limit = BigInt(Number.MAX_SAFE_INTEGER);
  fc.assert(
    fc.property(
      fc.bigInt({ min: -(10n ** 19n), max: 10n ** 19n }),
      fc.integer({ min: 1, max: 31 }),
      fc.boolean(),
      (yen, day, hasNote) => {
        const padded = String(day).padStart(2, "0");
        const note = hasNote ? "１月分" : null;
        const line = (amount: bigint, compact: boolean) => [
          compact ? `2096/1/${day}` : `2096/01/${padded}`,
          "架空ショップ",
          "１",
          "",
          compact ? String(amount) : grouped.format(amount),
          hasNote ? (compact ? "１月分" : "０１月分") : "",
          "",
          "",
          "",
          "",
        ];
        const read = (amounts: bigint[], compact: boolean) => {
          const rows = amounts.map((amount) => line(amount, compact));
          const result = usage({ ...data, rows });
          const uncounted = usage({ ...data, headers, rows: rows.map(withoutPaymentColumns) });
          expect(result.coverage).toMatchObject([
            { completeness: "complete", observedCount: rows.length },
          ]);
          expect(uncounted.coverage).toEqual(result.coverage);
          expect(result.observations).toHaveLength(rows.length);
          expect(uncounted.observations).toHaveLength(rows.length);
          return result.observations.map((row, index) => {
            const expected = amounts[index]!;
            if (row.kind !== "transaction") throw new Error("expected a transaction");
            expect(row).toMatchObject({
              amountText: String(expected),
              amountScale: 0,
              currency: "JPY",
              status: "reported-usage",
              asOf: `2096-01-${padded}`,
              rawLocator: `json:$.rows[${index}]`,
              extra: { _kogane: { note, paymentCount: 1 } },
            });
            if (expected < -limit || expected > limit) {
              expect(row).not.toHaveProperty("amountMinor");
              expect(uncounted.observations[index]).not.toHaveProperty("amountMinor");
            } else expect(row.amountMinor).toBe(Number(expected));
            expect(row.externalId).toBeTruthy();
            expect(uncounted.observations[index]).toMatchObject({
              ...row,
              extra: { _kogane: { note, paymentCount: null } },
            });
            return row.externalId;
          });
        };

        const ids = read([yen, yen + 1n, yen], false);
        expect(new Set(ids).size).toBe(3);
        expect(read([yen, yen, yen + 1n], true)).toEqual([ids[0], ids[2], ids[1]]);
      },
    ),
    {
      examples: [
        [-1200n, 4, true],
        [0n, 31, false],
        [limit, 1, true],
        [-limit - 1n, 9, false],
      ],
    },
  );
});

test("the unconfirmed month has the lines of a confirmed one under a status of its own", () => {
  const data = unconfirmedUsage();
  const open = (value: unknown, meta = artifact(mufgCardUnconfirmedUsage)) =>
    mufgCardUnconfirmedUsage.parse(encode(value), meta).observations;
  const rows = open(data);
  // Once confirmed, the same month has the same ids: only the status differs.
  const confirmed = mufgCardConfirmedUsage.parse(
    encode({ ...data, heading: confirmedUsage().heading }),
    { ...artifact(mufgCardConfirmedUsage), ...month("confirmed", "2096-03") },
  ).observations;
  expect(rows).toHaveLength(2);
  expect(rows).toEqual(confirmed.map((row) => ({ ...row, status: "reported-unconfirmed-usage" })));
  // Neither page is read as the other one.
  expect(() => open({ ...data, heading: confirmedUsage().heading })).toThrow();
  expect(() => usage({ ...confirmedUsage(), heading: data.heading })).toThrow();
  expect(() => open({ ...data, rows: [] })).toThrow();
});

test("the parsers bind the card, dataset and period to their unit and refuse stray fields", () => {
  for (const [parser, data] of [
    [mufgCardOverview, cardOverview()],
    [mufgCardConfirmedUsage, confirmedUsage()],
    [mufgCardUnconfirmedUsage, unconfirmedUsage()],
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
    [],
    "",
  ])
    expect(() => overview({ ...valid, points })).toThrow();
  const { points: _points, ...without } = valid;
  expect(() => overview(without)).toThrow();
});

test("a card without this provider's points reports its two amounts and no zero", () => {
  const data = cardOverview();
  expect(overview({ ...data, points: null }).observations).toEqual(
    overview(data).observations.slice(0, 2),
  );
});

test("a day without leading zeros and a month note with one are the same line", () => {
  const data = confirmedUsage();
  const [, ...cells] = data.rows[0]!;
  const read = (day: string, note: string) =>
    usage({ ...data, rows: [[day, ...cells.slice(0, 4), note, ...cells.slice(5)]] }).observations;
  for (const day of ["2096/1/4", "2096/1/04", "2096/01/4"])
    expect(read(day, "０１月分")).toEqual(read("2096/01/04", "１月分"));
  expect(read("2095/12/31", "１０月分")).toMatchObject([
    { asOf: "2095-12-31", extra: { _kogane: { note: "１０月分" } } },
  ]);
  for (const day of ["96/1/4", "2096/1/32", "2096/0/4", "2096/001/4", "2096/1", "2096/2/10"])
    expect(() => read(day, "１月分")).toThrow();
});

test("a line that lowers the bill keeps its sign, and a blank note is none", () => {
  const data = confirmedUsage();
  const line = (amount: string) => [
    "2096/1/4",
    "架空ショップ",
    "１",
    "",
    amount,
    "",
    "",
    "",
    "",
    "",
  ];
  const rows = usage({ ...data, rows: [line("1,200"), line("-1,200")] }).observations;
  expect(rows).toMatchObject([
    { amountText: "1200", amountMinor: 1200, extra: { _kogane: { note: null } } },
    { amountText: "-1200", amountMinor: -1200, extra: { _kogane: { note: null } } },
  ]);
  expect(rows[1]).toMatchObject({ status: "reported-usage" });
  const { bills } = cardOverview();
  expect(
    overview({ ...cardOverview(), bills: [bills[0], ["確定分", "2096年2月9日", "-1,200円"]] })
      .observations[0],
  ).toMatchObject({ metric: "displayed_confirmed_payment_yen", amountMinor: -1200 });
  for (const amount of ["-0円", "－3円", "△3円", "--3円"])
    expect(() =>
      overview({ ...cardOverview(), bills: [bills[0], ["確定分", "2096年2月9日", amount]] }),
    ).toThrow();
});

test("a table without the payment count states none", () => {
  const data = confirmedUsage();
  const [first, second] = data.headers;
  const headers = [first!.filter((label) => !["支払回数", "何回目"].includes(label)), second];
  const line = ["2096/1/4", "架空ショップ", "1,200", "", "", "", "", ""];
  const row = usage({ ...data, headers, rows: [line] }).observations[0];
  expect(row).toMatchObject({
    asOf: "2096-01-04",
    description: "架空ショップ",
    amountMinor: 1200,
    status: "reported-usage",
    extra: { _kogane: { paymentCount: null, note: null, scheduledOn: "2096-02-09" } },
  });
  expect(usage(data).observations[0]).toMatchObject({ extra: { _kogane: { paymentCount: 1 } } });
  // The lines of one layout are not read with the headers of the other.
  expect(() => usage({ ...data, headers })).toThrow();
  expect(() => usage({ ...data, rows: [line] })).toThrow();
  for (const [at, text] of [
    [0, "2096/02/10"],
    [1, ""],
    [2, ""],
    [3, "返品"],
    [5, "1"],
  ] as const) {
    const changed = line.map((cell, index) => (index === at ? text : cell));
    expect(() => usage({ ...data, headers, rows: [changed] })).toThrow();
  }
  expect(() => usage({ ...data, headers: [["ご利用者", ...headers[0]!], second] })).toThrow();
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
  const purchase = ["2096/01/01", "店", "１", "", "2"];
  const noted = (note: string) => [...purchase, note, ...overseas];
  for (const note of ["１月分", "９月分", "１０月分", "１２月分"])
    expect(usage({ ...data, rows: [data.rows[0], noted(note)] }).observations[1]).toMatchObject({
      extra: { _kogane: { note } },
    });
  for (const row of [
    ["", "会員名", "", "", "", "", ...overseas],
    ["2096/02/10", "店", "１", "", "2", "１月分", ...overseas],
    ["2095/02/29", "店", "１", "", "2", "１月分", ...overseas],
    ["2096/01/01", "", "１", "", "2", "１月分", ...overseas],
    ["2096/01/01", "店", "1", "", "2", "１月分", ...overseas],
    ["2096/01/01", "店", "２", "１", "2", "１月分", ...overseas],
    ["2096/01/01", "店", "１", "１", "2", "１月分", ...overseas],
    ...["-0", "--2", "- 2", "－2", "△2", "+2", ""].map((amount) => [
      ...purchase.slice(0, 4),
      amount,
      "",
      ...overseas,
    ]),
    // Another note is unread text and refuses the month.
    ...[
      "返品",
      "１３月分",
      "０月分",
      "００月分",
      "０１０月分",
      "1月分",
      "01月分",
      "１月分 返品",
    ].map(noted),
    // So does any overseas cell.
    ...overseas.map((_, filled) => [
      ...purchase,
      "１月分",
      ...overseas.map((cell, i) => (i === filled ? "USD" : cell)),
    ]),
    [...purchase, "１月分"],
    [...noted("１月分"), ""],
  ])
    expect(() => usage({ ...data, rows: [data.rows[0], row] })).toThrow();
});
