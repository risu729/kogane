// What the BTC bought and sold at SBI VC Trade cost and gained (issue #557,
// ADR 0051, amendment of 2026-12-25). The first caller of the lot engine: spot
// trades of one book under the moving average, in yen.
//
// A trade's yen is what the exchange books for it, not price × quantity: the
// yen of a sale is cut to a whole yen, the yen of a purchase raised to one, and
// the commission it states on a sale is yen it pays (docs/sources/
// sbi-vc-trade.md, "Yen of a spot trade"). A commission in any other shape was
// not observed, so that trade's yen, and every cost behind it, stays unknown.
//
// The cost holds for a balance only while the trades explain that balance
// exactly. BTC that came or went another way has no cost here, so a day whose
// balance differs has no gain, never a guessed one. Nothing here is a tax
// result: another cost method gives other gains from the same trades.
import type { ExactDecimal, Quantity } from "./values.ts";
import {
  addDecimals,
  compareDecimals,
  decimalEquals,
  exactQuantity,
  integerDecimal,
  isZeroDecimal,
  multiplyByRatio,
  multiplyDecimals,
  subtractDecimals,
} from "./values.ts";
import { computeLots, LOT_INPUT_CONTRACT, type LotInput, type LotPolicy } from "./lots.ts";
import { parseInstant } from "./time.ts";

const COIN = "BTC";
const YEN = "JPY";
const ZERO = integerDecimal(0);

/** One stored execution, its texts already read as exact decimals. */
export interface SpotTrade {
  observationId: number;
  parseRunId: number;
  /** The provider's instant with its offset. */
  executedAt: string;
  direction: "buy" | "sell";
  quantity: ExactDecimal;
  price: ExactDecimal;
  commission: ExactDecimal;
}

/** The balance the exchange stated at one capture, with its own yen amount. */
export interface StatedCoinBalance {
  capturedAt: string;
  quantity: ExactDecimal;
  value: ExactDecimal | null;
}

/** Every trade of one direction in one second: the engine cannot order them, and they share one cost. */
export interface TradeResult {
  executedAt: string;
  direction: SpotTrade["direction"];
  fills: SpotTrade[];
  quantity: ExactDecimal;
  /** The yen paid for a purchase or received for a sale; null when its commission is of an unobserved shape. */
  yen: ExactDecimal | null;
  /** The part of the cost a sale took away; null for a purchase or an unknown cost. */
  soldCost: ExactDecimal | null;
  gain: ExactDecimal | null;
  heldQuantity: ExactDecimal | null;
  heldCost: ExactDecimal | null;
  /** Every sale's gain up to here; null once one is unknown. */
  realisedGain: ExactDecimal | null;
}

export const COIN_DAY_REASONS = [
  "balance_not_explained_by_trades",
  "cost_unknown",
  "provider_value_missing",
] as const;
export type CoinDayReason = (typeof COIN_DAY_REASONS)[number];

export interface CoinDay extends StatedCoinBalance {
  cost: ExactDecimal | null;
  gain: ExactDecimal | null;
  reasonCode: CoinDayReason | null;
}

const POLICY: LotPolicy = {
  policyId: "policy:btc-moving-average",
  version: 1,
  purpose: "investment-analysis",
  method: "moving-average",
  scope: "holder-instrument-wrapper",
  timeBasis: "trade-date",
  ordering: "temporal-then-indeterminate",
  // Both are already inside the yen of a trade.
  acquisitionFee: "capitalize",
  disposalFee: "reduce-proceeds",
  fx: "lot-currency",
  fxPolicyRef: "policy:no-fx",
  costUnitRef: null,
  // A sale takes a whole number of yen of the cost; the rest stays with what is held.
  rounding: {
    policyId: "policy:btc-moving-average:whole-yen",
    where: "leg",
    mode: "half-even",
    precision: 0,
    residual: "carry",
  },
};

/** Orders by the instant itself, whatever offset it is written with. */
function byInstant(a: string, b: string): number {
  const [x, y] = [parseInstant(a)!, parseInstant(b)!];
  return x.epochSeconds - y.epochSeconds || x.nanoseconds - y.nanoseconds;
}

/** The yen the exchange books for one trade, or null for a commission shape it was not seen to book. */
function bookedYen(trade: SpotTrade): ExactDecimal | null {
  const sale = trade.direction === "sell";
  const sign = compareDecimals(trade.commission, ZERO);
  if (sign < 0 || (sign > 0 && !sale)) return null;
  const whole = multiplyByRatio(
    multiplyDecimals(trade.quantity, trade.price),
    { numerator: "1", denominator: "1" },
    { scale: 0, mode: sale ? "floor" : "ceiling" },
  );
  return whole.ok ? addDecimals(whole.value, trade.commission) : null;
}

const sum = (values: readonly (ExactDecimal | null)[]): ExactDecimal | null =>
  values.reduce<ExactDecimal | null>(
    (total, value) => (total === null || value === null ? null : addDecimals(total, value)),
    ZERO,
  );

const known = (quantity: Quantity | null): ExactDecimal | null =>
  quantity !== null && quantity.value.status === "exact" ? quantity.value.value : null;

function grouped(trades: readonly SpotTrade[]): SpotTrade[][] {
  const groups: SpotTrade[][] = [];
  for (const trade of [...trades].sort(
    (a, b) =>
      byInstant(a.executedAt, b.executedAt) ||
      (a.direction === b.direction ? 0 : a.direction < b.direction ? -1 : 1) ||
      a.observationId - b.observationId,
  )) {
    const last = groups.at(-1)?.[0];
    if (last?.direction === trade.direction && byInstant(last.executedAt, trade.executedAt) === 0)
      groups.at(-1)!.push(trade);
    else groups.push([trade]);
  }
  return groups;
}

function lotInput(fills: readonly SpotTrade[], quantity: ExactDecimal, yen: ExactDecimal | null) {
  const [first] = fills as [SpotTrade];
  return {
    contract: LOT_INPUT_CONTRACT,
    ref: {
      source: "observation",
      factKind: "transaction",
      observationId: first.observationId,
      parseRunId: first.parseRunId,
      jsonPath: null,
    },
    kind: first.direction === "buy" ? "acquisition" : "disposal",
    holderRef: "account:sbi-vc-trade",
    instrumentRef: COIN,
    wrapperKey: "spot",
    instrumentClass: "crypto-asset",
    time: {
      trade: { kind: "instant", value: first.executedAt, zone: "Asia/Tokyo", basis: "provider" },
      settlement: { kind: "unknown", reasonCode: "not_stated" },
    },
    quantity: exactQuantity(COIN, quantity),
    consideration: yen === null ? null : exactQuantity(YEN, yen),
    fees: [],
    fx: null,
    split: null,
    lotSelections: null,
  } satisfies LotInput;
}

/** Every trade with the cost and gain it leaves, oldest first. */
export function coinTrades(trades: readonly SpotTrade[]): TradeResult[] {
  const groups = grouped(trades).map((fills) => ({
    fills,
    quantity: sum(fills.map((fill) => fill.quantity))!,
    yen: sum(fills.map(bookedYen)),
  }));
  if (groups.length === 0) return [];
  const lots = computeLots(
    groups.map(({ fills, quantity, yen }) => lotInput(fills, quantity, yen)),
    POLICY,
  );
  if (lots.status !== "computed" || lots.books[0]?.status !== "computed")
    throw new Error("coin_lots_refused");
  const { disposals, indeterminateFrom } = lots.books[0];
  // Disposals come back in the order of time, which is the order of the groups.
  const sales = disposals.values();
  let held: ExactDecimal | null = ZERO;
  let cost: ExactDecimal | null = ZERO;
  let realised: ExactDecimal | null = ZERO;
  return groups.map(({ fills, quantity, yen }): TradeResult => {
    const [first] = fills as [SpotTrade];
    const ref = `transaction:${first.observationId}@parse_run:${first.parseRunId}`;
    // From here on the trades cannot be put in order, or more was sold than bought.
    if (indeterminateFrom?.refs.includes(ref)) held = cost = null;
    let soldCost: ExactDecimal | null = null;
    let gain: ExactDecimal | null = null;
    if (first.direction === "buy") {
      held = sum([held, quantity]);
      cost = held === null ? null : sum([cost, yen]);
    } else {
      soldCost = known(sales.next().value?.allocatedCost ?? null);
      if (yen !== null && soldCost !== null) gain = subtractDecimals(yen, soldCost);
      realised = sum([realised, gain]);
      held = held === null ? null : subtractDecimals(held, quantity);
      cost = cost === null || soldCost === null ? null : subtractDecimals(cost, soldCost);
      // Nothing is held, so nothing of an unknown cost is left either.
      if (held !== null && isZeroDecimal(held)) cost = ZERO;
    }
    return {
      executedAt: first.executedAt,
      direction: first.direction,
      fills,
      quantity,
      yen,
      soldCost,
      gain,
      heldQuantity: held,
      heldCost: cost,
      realisedGain: realised,
    };
  });
}

/** What each stated balance cost and gained, in the order given. */
export function coinDays(
  trades: readonly TradeResult[],
  balances: readonly StatedCoinBalance[],
): CoinDay[] {
  return balances.map((balance): CoinDay => {
    const last = trades
      .filter((trade) => byInstant(trade.executedAt, balance.capturedAt) <= 0)
      .at(-1);
    const held = last === undefined ? ZERO : last.heldQuantity;
    const refused = (cost: ExactDecimal | null, reasonCode: CoinDayReason): CoinDay => ({
      ...balance,
      cost,
      gain: null,
      reasonCode,
    });
    if (held === null) return refused(null, "cost_unknown");
    if (!decimalEquals(held, balance.quantity))
      return refused(null, "balance_not_explained_by_trades");
    const cost = last === undefined ? ZERO : last.heldCost;
    if (cost === null) return refused(null, "cost_unknown");
    if (balance.value === null) return refused(cost, "provider_value_missing");
    return { ...balance, cost, gain: subtractDecimals(balance.value, cost), reasonCode: null };
  });
}
