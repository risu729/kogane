// The cost and gain of synthetic BTC trades: the yen the exchange books, the
// moving average, sales of one second, and every case that must stay unknown.
import { describe, expect, test } from "bun:test";
import { coinHistory, type SpotTrade, type StatedCoinBalance } from "../src/bitcoin-gains.ts";
import { decimalLiteral, decimalToString, type ExactDecimal } from "../src/values.ts";

const d = decimalLiteral;
const text = (value: ExactDecimal | null) => (value === null ? null : decimalToString(value));
const coinTrades = (trades: SpotTrade[]) => coinHistory(trades, []).trades;
let id = 0;
const trade = (
  at: string,
  direction: SpotTrade["direction"],
  quantity: string,
  price: string,
  commission = "0",
): SpotTrade => ({
  observationId: (id += 1),
  parseRunId: 1,
  executedAt: `2099-${at}+09:00`,
  direction,
  quantity: d(quantity),
  price: d(price),
  commission: d(commission),
});
const read = (trades: SpotTrade[]) =>
  coinTrades(trades).map((one) => ({
    yen: text(one.yen),
    soldCost: text(one.soldCost),
    gain: text(one.gain),
    held: text(one.heldQuantity),
    cost: text(one.heldCost),
    realised: text(one.realisedGain),
  }));

describe("trades", () => {
  test("books a purchase up to a whole yen and a sale down to one, with the commission it pays", () => {
    const trades = [
      trade("01-02T10:00:00", "buy", "0.3", "1000001"), // 300,000.3
      trade("01-03T10:00:00", "sell", "0.1", "1200007", "12"), // 120,000.7
    ];
    expect(read(trades)).toEqual([
      { yen: "300001", soldCost: null, gain: null, held: "0.3", cost: "300001", realised: "0" },
      {
        yen: "120012",
        soldCost: "100000",
        gain: "20012",
        held: "0.2",
        cost: "200001",
        realised: "20012",
      },
    ]);
  });

  test("averages purchases, and the last sale takes the rest of the cost", () => {
    const rows = read([
      trade("01-02T10:00:00", "buy", "1", "100"),
      trade("01-03T10:00:00", "buy", "2", "200"),
      trade("01-04T10:00:00", "sell", "1", "300"),
      trade("01-05T10:00:00", "sell", "2", "100"),
    ]);
    // 500 yen for 3: one third is 167 yen, the other two keep 333.
    expect(rows.map((row) => row.cost)).toEqual(["100", "500", "333", "0"]);
    expect(rows.map((row) => row.gain)).toEqual([null, null, "133", "-133"]);
    expect(rows.at(-1)!.realised).toBe("0");
  });

  test("sales of one second are one sale, whatever order they are read in", () => {
    const buy = trade("01-02T10:00:00", "buy", "3", "100");
    const a = trade("01-03T10:00:00", "sell", "1", "150");
    const b = {
      ...trade("01-03T10:00:00", "sell", "1", "160"),
      executedAt: "2099-01-03T01:00:00Z",
    };
    const [, sold, ...rest] = coinTrades([b, buy, a]);
    expect(rest).toEqual([]);
    expect(sold!.fills).toHaveLength(2);
    expect([text(sold!.yen), text(sold!.gain), text(sold!.heldCost)]).toEqual([
      "310",
      "110",
      "100",
    ]);
    expect(coinTrades([a, b, buy])).toEqual(coinTrades([buy, b, a]));
  });

  test("a commission of a shape never seen leaves the cost unknown until nothing is held", () => {
    const rows = read([
      trade("01-02T10:00:00", "buy", "1", "100", "1"),
      trade("01-03T10:00:00", "sell", "1", "150"),
      trade("01-04T10:00:00", "buy", "1", "120"),
      trade("01-05T10:00:00", "sell", "0.5", "150", "-1"),
    ]);
    expect(rows.map((row) => row.yen)).toEqual([null, "150", "120", null]);
    expect(rows.map((row) => row.cost)).toEqual([null, "0", "120", "60"]);
    expect(rows.map((row) => row.gain)).toEqual([null, null, null, null]);
    expect(rows.map((row) => row.realised)).toEqual(["0", null, null, null]);
  });

  test("more sold than bought, or a purchase and a sale of one second, end what is known", () => {
    const oversold = read([
      trade("01-02T10:00:00", "buy", "1", "100"),
      trade("01-03T10:00:00", "sell", "2", "150"),
      trade("01-04T10:00:00", "buy", "1", "100"),
    ]);
    expect(oversold.map((row) => row.cost)).toEqual([null, null, null]);
    expect(oversold.map((row) => row.held)).toEqual([null, null, null]);
    const tied = read([
      trade("01-02T10:00:00", "buy", "1", "100"),
      trade("01-03T10:00:00", "buy", "1", "100"),
      trade("01-03T10:00:00", "sell", "1", "150"),
    ]);
    expect(tied.map((row) => row.cost)).toEqual(["100", null, null]);
    expect(tied.at(-1)!.gain).toBeNull();
  });

  test("no trade is no result", () => expect(coinTrades([])).toEqual([]));
});

const day = (at: string, quantity: string, value: string | null): StatedCoinBalance => ({
  statedAt: `2099-${at}Z`,
  quantity: d(quantity),
  value: value === null ? null : d(value),
});

describe("days", () => {
  const trades = [
    trade("01-02T10:00:00", "buy", "1", "100"),
    trade("01-04T10:00:00", "buy", "1", "200"),
  ];
  const result = (balance: ReturnType<typeof day>) => {
    const [one] = coinHistory(trades, [balance]).days;
    return [text(one!.cost), text(one!.gain), one!.reasonCode];
  };

  test("a balance has the cost of the trades before its capture", () => {
    expect(result(day("01-01T00:00:00", "0", "0"))).toEqual(["0", "0", null]);
    // 01:00 UTC is 10:00 in Tokyo, the second of the trade itself.
    expect(result(day("01-02T01:00:00", "1", "130.5"))).toEqual(["100", "30.5", null]);
    expect(result(day("01-04T00:59:59", "1", "90"))).toEqual(["100", "-10", null]);
    expect(result(day("01-04T01:00:00", "2", "400"))).toEqual(["300", "100", null]);
  });

  test("a balance the trades do not explain, or without a yen amount, has no gain", () => {
    expect(result(day("01-05T00:00:00", "2.1", "500"))).toEqual([
      null,
      null,
      "balance_not_explained_by_trades",
    ]);
    expect(result(day("01-05T00:00:00", "2", null))).toEqual([
      "300",
      null,
      "provider_value_missing",
    ]);
  });

  test("an unknown cost gives no gain", () => {
    const unknown = [trade("01-02T10:00:00", "buy", "1", "100", "1")];
    const { days } = coinHistory(unknown, [day("01-05T00:00:00", "1", "500")]);
    expect(days[0]!.reasonCode).toBe("cost_unknown");
  });
});

describe("a balance the trades do not explain", () => {
  const trades = [
    trade("01-02T10:00:00", "buy", "2", "100"),
    trade("01-04T10:00:00", "sell", "1", "300"),
    trade("01-06T10:00:00", "sell", "1", "300"),
    trade("01-08T10:00:00", "buy", "1", "400"),
    trade("01-09T10:00:00", "sell", "1", "500"),
  ];
  const read = (balances: StatedCoinBalance[]) => {
    const history = coinHistory(trades, balances);
    return {
      gains: history.trades.map((one) => text(one.gain)),
      costs: history.trades.map((one) => text(one.heldCost)),
      reasons: history.trades.map((one) => one.reasonCode),
      realised: text(history.trades.at(-1)!.realisedGain),
      days: history.days.map((one) => one.reasonCode),
    };
  };
  const doubted = "balance_not_explained_by_trades";

  test("leaves every trade since the last explained balance without a cost, and every later one", () => {
    expect(
      read([
        day("01-03T00:00:00", "2", "200"),
        day("01-05T00:00:00", "2", "200"), // One came in some time after the 3rd.
        day("01-07T00:00:00", "1", "200"),
      ]),
    ).toEqual({
      gains: [null, null, null, null, null],
      costs: ["200", null, null, null, null],
      reasons: [null, doubted, doubted, doubted, doubted],
      realised: null,
      days: [null, doubted, doubted],
    });
  });

  test("is not forgiven when a later balance happens to agree", () => {
    const { reasons, days } = read([
      day("01-03T00:00:00", "3", "200"),
      day("01-05T00:00:00", "1", "200"),
    ]);
    expect(reasons.every((reason) => reason === doubted)).toBe(true);
    expect(days).toEqual([doubted, "cost_unknown"]);
  });

  test("ends at an explained balance of zero, but the total stays unknown", () => {
    expect(
      read([
        day("01-05T00:00:00", "2", "200"),
        day("01-07T00:00:00", "0", "0"),
        day("01-08T12:00:00", "1", "450"),
      ]),
    ).toEqual({
      gains: [null, null, null, null, "100"],
      costs: [null, null, null, "400", "0"],
      reasons: [doubted, doubted, doubted, null, null],
      realised: null,
      days: [doubted, null, null],
    });
  });

  test("more sold than bought casts the same doubt back to the last explained balance", () => {
    const history = coinHistory(
      [...trades.slice(0, 2), trade("01-05T10:00:00", "sell", "2", "300")],
      [day("01-03T00:00:00", "2", "200"), day("01-07T00:00:00", "0", "0")],
    );
    expect(history.trades.map((one) => one.reasonCode)).toEqual([null, doubted, doubted]);
    expect(history.days.map((one) => one.reasonCode)).toEqual([null, doubted]);
    const last = coinHistory([trades[0]!, trade("01-05T10:00:00", "sell", "3", "300")], []);
    expect(last.trades.map((one) => one.reasonCode)).toEqual([doubted, doubted]);
  });

  test("a trade that does not state its yen says so", () => {
    const history = coinHistory(
      [{ ...trade("01-02T10:00:00", "buy", "1", "100"), commission: null }, trades[1]!],
      [],
    );
    expect(history.trades.map((one) => one.reasonCode)).toEqual([
      "trade_yen_unknown",
      "cost_unknown",
    ]);
  });
});
