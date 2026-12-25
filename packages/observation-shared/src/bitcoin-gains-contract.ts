// The wire shape of `GET /api/v2/bitcoin-gains` (ADR 0051, amendment of
// 2026-12-25): what the BTC at SBI VC Trade cost under the moving average, what
// each sale gained, and what each day's balance would gain at the yen amount
// the exchange states beside it. Amounts are exact decimal text, in yen or BTC;
// one that is not known is null and never a zero.
import { hasExactKeys, isOneOf, isRecord, isSafeInt } from "../../domain/src/guards.ts";
import {
  COIN_DAY_REASONS,
  COIN_TRADE_REASONS,
  type CoinDayReason,
  type CoinTradeReason,
} from "../../domain/src/bitcoin-gains.ts";
import { validInstantText, validLocalDateText } from "../../domain/src/time.ts";
import { decimalFromString } from "../../domain/src/values.ts";
import { validPagedFields, type PagedFields } from "./paging-contract.ts";

export const BITCOIN_GAINS_PATH = "/api/v2/bitcoin-gains";
export const BITCOIN_GAINS_VIEWS = ["summary", "days", "trades"] as const;
export type BitcoinGainsView = (typeof BITCOIN_GAINS_VIEWS)[number];

/** The last balance captured on a Tokyo day. */
export interface BitcoinDay {
  date: string;
  capturedAt: string;
  /** The balance's observation; `kogane.observations.get` reads it. */
  ref: string;
  quantity: string;
  /** The exchange's own yen amount. */
  value: string | null;
  cost: string | null;
  gain: string | null;
  /** Why there is no gain; null when there is one. */
  reasonCode: CoinDayReason | null;
}
export interface BitcoinFill {
  ref: string;
  quantity: string;
  price: string | null;
  /** As the exchange states it: on a sale, yen it pays. */
  commission: string | null;
}
/** The trades of one direction in one second. */
export interface BitcoinTrade {
  executedAt: string;
  direction: "buy" | "sell";
  quantity: string;
  /** Paid for a purchase, received for a sale, commission included. */
  yen: string | null;
  soldCost: string | null;
  gain: string | null;
  heldQuantity: string | null;
  heldCost: string | null;
  realisedGain: string | null;
  /** Why the cost, or a sale's gain, is unknown; null when both are known. */
  reasonCode: CoinTradeReason | null;
  fills: BitcoinFill[];
}

interface AnswerBase {
  apiVersion: 2;
  source: "sbi-vc-trade";
  instrument: "BTC";
  method: "moving-average";
  /** When the newest balance was captured; null when none is stored. */
  capturedAt: string | null;
  /** The same for the trades, which are captured apart. */
  tradesCapturedAt: string | null;
}
export type BitcoinGainsSummary = AnswerBase & {
  view: "summary";
  /** `count` items of `view: trades`, made of `fills` executions. */
  trades: { count: number; fills: number; first: string | null; last: string | null };
  realisedGain: string | null;
  days: { count: number; withoutGain: number };
  latest: BitcoinDay | null;
};
export type BitcoinDaysPage = AnswerBase & { view: "days"; items: BitcoinDay[] } & PagedFields;
export type BitcoinTradesPage = AnswerBase & {
  view: "trades";
  items: BitcoinTrade[];
} & PagedFields;

const BASE = [
  "apiVersion",
  "source",
  "instrument",
  "method",
  "capturedAt",
  "tradesCapturedAt",
  "view",
];
const decimal = (value: unknown): boolean =>
  typeof value === "string" && decimalFromString(value).ok;
const amount = (value: unknown): boolean => value === null || decimal(value);
const instant = (value: unknown): boolean => value === null || validInstantText(value);
const ref = (kind: string, value: unknown): boolean =>
  new RegExp(`^${kind}:[1-9]\\d*$`, "u").test(String(value));

function validDay(value: unknown): value is BitcoinDay {
  return (
    isRecord(value) &&
    hasExactKeys(value, [
      "date",
      "capturedAt",
      "ref",
      "quantity",
      "value",
      "cost",
      "gain",
      "reasonCode",
    ]) &&
    validLocalDateText(value["date"]) &&
    validInstantText(value["capturedAt"]) &&
    ref("balance", value["ref"]) &&
    decimal(value["quantity"]) &&
    [value["value"], value["cost"], value["gain"]].every(amount) &&
    // A gain and a reason for none never stand together, nor are both absent.
    (value["reasonCode"] === null
      ? value["gain"] !== null
      : value["gain"] === null && isOneOf(COIN_DAY_REASONS)(value["reasonCode"]))
  );
}

function validTrade(value: unknown): value is BitcoinTrade {
  const amounts = ["yen", "soldCost", "gain", "heldQuantity", "heldCost", "realisedGain"];
  return (
    isRecord(value) &&
    hasExactKeys(value, [
      "executedAt",
      "direction",
      "quantity",
      ...amounts,
      "reasonCode",
      "fills",
    ]) &&
    validInstantText(value["executedAt"]) &&
    isOneOf(["buy", "sell"] as const)(value["direction"]) &&
    decimal(value["quantity"]) &&
    amounts.every((key) => amount(value[key])) &&
    (value["reasonCode"] === null
      ? value["heldCost"] !== null && (value["direction"] === "buy" || value["gain"] !== null)
      : value["gain"] === null && isOneOf(COIN_TRADE_REASONS)(value["reasonCode"])) &&
    Array.isArray(value["fills"]) &&
    value["fills"].length > 0 &&
    value["fills"].every(
      (fill) =>
        isRecord(fill) &&
        hasExactKeys(fill, ["ref", "quantity", "price", "commission"]) &&
        ref("transaction", fill["ref"]) &&
        decimal(fill["quantity"]) &&
        [fill["price"], fill["commission"]].every(amount),
    )
  );
}

function validBase(value: unknown, view: BitcoinGainsView): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    value["apiVersion"] === 2 &&
    value["source"] === "sbi-vc-trade" &&
    value["instrument"] === "BTC" &&
    value["method"] === "moving-average" &&
    value["view"] === view &&
    instant(value["capturedAt"]) &&
    instant(value["tradesCapturedAt"])
  );
}

export function validBitcoinGainsSummary(value: unknown): value is BitcoinGainsSummary {
  if (
    !validBase(value, "summary") ||
    !hasExactKeys(value, [...BASE, "trades", "realisedGain", "days", "latest"])
  )
    return false;
  const { trades, days } = value;
  return (
    isRecord(trades) &&
    hasExactKeys(trades, ["count", "fills", "first", "last"]) &&
    isSafeInt(trades["count"], 0) &&
    isSafeInt(trades["fills"], 0) &&
    instant(trades["first"]) &&
    instant(trades["last"]) &&
    isRecord(days) &&
    hasExactKeys(days, ["count", "withoutGain"]) &&
    isSafeInt(days["count"], 0) &&
    isSafeInt(days["withoutGain"], 0) &&
    amount(value["realisedGain"]) &&
    (value["latest"] === null || validDay(value["latest"]))
  );
}

const validPage = (value: unknown, view: "days" | "trades"): value is Record<string, unknown> =>
  validBase(value, view) &&
  hasExactKeys(value, [...BASE, "items", "next", "paging"]) &&
  validPagedFields(value) &&
  Array.isArray(value["items"]);

export const validBitcoinDaysPage = (value: unknown): value is BitcoinDaysPage =>
  validPage(value, "days") && (value["items"] as unknown[]).every(validDay);
export const validBitcoinTradesPage = (value: unknown): value is BitcoinTradesPage =>
  validPage(value, "trades") && (value["items"] as unknown[]).every(validTrade);

export const validBitcoinGainsAnswer = (value: unknown): boolean =>
  validBitcoinGainsSummary(value) || validBitcoinDaysPage(value) || validBitcoinTradesPage(value);
