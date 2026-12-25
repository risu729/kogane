// What an SBI Securities execution row states, which run decides a trade date,
// and what makes two revisions of a trade the same (ADR 0157). Every value is
// synthetic.
import { describe, expect, test } from "bun:test";
import type { ConsumptionKey } from "../src/economic-contract.ts";
import {
  judgedDates,
  judgingRun,
  readSecuritiesTrade,
  replacedDates,
  securitiesTradeDay,
  securitiesTradeDigest,
  securitiesTradeEventId,
  type SecuritiesTradeContent,
} from "../src/securities-trade.ts";

const DAY = "2098-02-10";
const domestic = {
  tradeType: "株式現物買",
  accountLabel: "特定",
  quantity: "1,200",
  valueDate: "2098-02-12",
};
const foreign = {
  tradeRecordTypeCode: "TRADE_BUY",
  specificAccountCode: "SPECIFIC",
  _kogane: { quantityText: "1.5", valueDate: "2098-02-12" },
};

describe("one listed row", () => {
  test("a domestic row states its side, quantity, days and the custody its holding is listed under", () => {
    expect(readSecuritiesTrade("domestic", DAY, domestic)).toEqual({
      ok: true,
      trade: {
        side: "increase",
        quantity: { coefficient: "1200", scale: 0 },
        tradeDate: DAY,
        settlementDate: "2098-02-12",
        custody: ["sbi-securities:domestic:deposit-type=0"],
      },
    });
    expect(
      readSecuritiesTrade("domestic", DAY, {
        ...domestic,
        tradeType: "株式現物売",
        accountLabel: "NISA(成)",
        quantity: "100",
      }),
    ).toMatchObject({
      trade: { side: "decrease", custody: ["sbi-securities:domestic:deposit-type=H"] },
    });
  });

  test("a foreign row states a fractional quantity and its own custody code", () => {
    expect(readSecuritiesTrade("foreign", DAY, foreign)).toMatchObject({
      ok: true,
      trade: {
        side: "increase",
        quantity: { coefficient: "15", scale: 1 },
        custody: ["sbi-securities:foreign", "specificAccountCode", "SPECIFIC"],
      },
    });
  });

  test.each([
    ["domestic", { ...domestic, tradeType: "信用新規買" }, "trade_type_unmapped"],
    ["foreign", { ...foreign, tradeRecordTypeCode: "TRADE_SELL" }, "trade_type_unmapped"],
    ["foreign", null, "trade_type_unmapped"],
    ["domestic", { ...domestic, accountLabel: "一般" }, "custody_unmapped"],
    ["foreign", { ...foreign, specificAccountCode: "" }, "custody_unmapped"],
    ["domestic", { ...domestic, quantity: "0" }, "quantity_unreadable"],
    ["domestic", { ...domestic, quantity: "12,00" }, "quantity_unreadable"],
    ["domestic", { ...domestic, quantity: 100 }, "quantity_unreadable"],
    ["domestic", { ...domestic, quantity: "-100" }, "quantity_unreadable"],
    ["foreign", { ...foreign, _kogane: { valueDate: "2098-02-12" } }, "quantity_unreadable"],
    ["domestic", { ...domestic, valueDate: "2098-02-30" }, "settlement_date_unreadable"],
    ["domestic", { ...domestic, valueDate: "2098-02-09" }, "settlement_date_unreadable"],
  ] as const)("%s row %#: %s is no event", (market, extra, skip) => {
    expect(readSecuritiesTrade(market, DAY, extra)).toEqual({ ok: false, skip });
  });

  test("a listed day is a day in Japan", () => {
    expect(securitiesTradeDay(DAY)).toEqual({
      kind: "local-date",
      value: DAY,
      zone: "Asia/Tokyo",
      basis: "provider",
    });
  });
});

describe("the run that decides a date", () => {
  const window = (
    fetchRunId: number,
    capturedAtMs: number,
    from: string,
    to: string,
    usable = true,
  ) => ({ fetchRunId, capturedAtMs, from, to, usable });

  test("windows of one run that meet are one period; its first and last days are not decided", () => {
    const judged = judgedDates([
      window(1, 10, "2098-02-01", "2098-02-10"),
      window(1, 11, "2098-02-11", "2098-02-20"),
    ]);
    expect(judgingRun(judged, "2098-02-01")).toBeNull();
    expect(judgingRun(judged, "2098-02-02")).toBe(1);
    expect(judgingRun(judged, "2098-02-10")).toBe(1);
    expect(judgingRun(judged, "2098-02-11")).toBe(1);
    expect(judgingRun(judged, "2098-02-20")).toBeNull();
  });

  test("a run with a window missing decides nothing beside the gap, and an older run does", () => {
    const judged = judgedDates([
      window(1, 10, "2098-01-01", "2098-02-28"),
      window(2, 20, "2098-02-01", "2098-02-10"),
      window(2, 20, "2098-02-12", "2098-02-20"),
    ]);
    expect(judgingRun(judged, "2098-02-05")).toBe(2);
    for (const day of ["2098-02-10", "2098-02-11", "2098-02-12", "2098-02-25"])
      expect(judgingRun(judged, day)).toBe(1);
    expect(judgingRun(judged, "2098-02-13")).toBe(2);
  });

  test("a date beside a listing of the newest run that cannot be read is not judged, by an older run either", () => {
    const judged = judgedDates([
      window(1, 10, "2098-01-01", "2098-02-28"),
      window(2, 20, "2098-02-01", "2098-02-10"),
      window(2, 20, "2098-02-11", "2098-02-20", false),
    ]);
    expect(judgingRun(judged, "2098-02-09")).toBe(2);
    for (const day of ["2098-02-10", "2098-02-11", "2098-02-19"])
      expect(judgingRun(judged, day)).toBeNull();
    expect(judgingRun(judged, "2098-02-20")).toBe(1);
  });

  test("a missing row counts as replaced when its date lists as many new ones", () => {
    const [a, b, c] = ["2098-02-10", "2098-02-11", "2098-02-12"] as const;
    expect([...replacedDates([a, b, b, c], [a, b, c, c])]).toEqual([a, c]);
    expect(replacedDates([a], []).size).toBe(0);
  });

  test("the newest run by capture time decides, whatever the order or the ids", () => {
    const windows = [
      window(9, 10, "2098-02-01", "2098-02-20"),
      window(3, 20, "2098-02-01", "2098-02-20"),
    ];
    expect(judgingRun(judgedDates(windows), DAY)).toBe(3);
    expect(judgingRun(judgedDates([...windows].reverse()), DAY)).toBe(3);
    // Captured at the same time: the run recorded later.
    expect(
      judgingRun(judgedDates(windows.map((each) => ({ ...each, capturedAtMs: 10 }))), DAY),
    ).toBe(9);
  });

  test("a date that is no calendar day has no run, and a window that is none is refused", () => {
    expect(judgingRun(judgedDates([]), "2098-02-30")).toBeNull();
    expect(() => judgedDates([window(1, 1, "2098-02", "2098-03")])).toThrow(RangeError);
  });
});

test("the event id is the row's key, and the digest what the revision says", async () => {
  const key: ConsumptionKey = [
    "sbi-securities",
    "collector-sbi-securities",
    null,
    "sbi-securities:domestic",
    "synthetic-1",
  ];
  const eventId = await securitiesTradeEventId(key);
  expect(eventId).toMatch(/^trade:[0-9a-f]{64}$/u);
  expect(await securitiesTradeEventId([...key.slice(0, 4), "synthetic-2"] as never)).not.toBe(
    eventId,
  );
  const content: SecuritiesTradeContent = {
    eventId,
    revision: 1,
    identityEpoch: "1",
    executed: {
      subjectRef: "account:a",
      unitRef: "ii-a",
      quantity: { coefficient: "1", scale: 0 },
      side: "increase",
      tradeDate: securitiesTradeDay(DAY),
      settlementDate: securitiesTradeDay(DAY),
      key,
      pins: { "account_mapping:s": 1 },
    },
  };
  const digest = await securitiesTradeDigest(content);
  expect(await securitiesTradeDigest(structuredClone(content))).toBe(digest);
  for (const other of [
    { ...content, revision: 2 },
    { ...content, identityEpoch: "2" },
    { ...content, executed: null },
    { ...content, executed: { ...content.executed!, pins: { "account_mapping:s": 2 } } },
  ])
    expect(await securitiesTradeDigest(other)).not.toBe(digest);
});
