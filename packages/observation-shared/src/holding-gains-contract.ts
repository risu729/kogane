// The wire shape of `GET /api/v2/holding-gains` (docs/calculation-and-reports.md,
// "Gains over time"): what SBI証券 states for each stock it holds, now or on the
// last capture of each day. Amounts are exact decimal text; one that is not
// stated is null and never a zero.
import { hasExactKeys, isOneOf, isRecord } from "../../domain/src/guards.ts";
import { validInstantText, validLocalDateText } from "../../domain/src/time.ts";
import { addDecimals, decimalEquals, decimalFromString } from "../../domain/src/values.ts";
import { validPagedFields, type PagedFields } from "./paging-contract.ts";

export const HOLDING_GAINS_PATH = "/api/v2/holding-gains";
export const HOLDING_GAINS_VIEWS = ["latest", "history"] as const;
export type HoldingGainsView = (typeof HOLDING_GAINS_VIEWS)[number];
const LISTS = ["domestic", "foreign"] as const;
/** A stock's code or ticker as SBI証券 writes it; a share class may follow a space. */
export const HOLDING_CODE = /^[0-9A-Za-z][0-9A-Za-z ._/-]{0,31}$/u;

export interface HoldingAmounts {
  /** For one share, as stated. */
  unitCost: string | null;
  /** `value` minus `gain`. */
  cost: string | null;
  value: string | null;
  gain: string | null;
}
/** One stock in one account; the amounts at the top are in yen. */
export interface HoldingGain extends HoldingAmounts {
  /** The Tokyo day of the capture. */
  date: string;
  capturedAt: string;
  /** The holding's observation; `kogane.observations.get` reads it. */
  ref: string;
  list: (typeof LISTS)[number];
  code: string;
  name: string | null;
  /** The account class as the list states it. */
  account: string | null;
  /**
   * The list, with its deposit type for a Japanese stock. Two items of one
   * stock and account class differ in it or in `market`.
   */
  sourceAccount: string;
  market: string | null;
  quantity: string | null;
  /** The same in the currency the stock is quoted in; null for a Japanese stock. */
  own: (HoldingAmounts & { currency: string }) | null;
  /**
   * `gain` of a stock quoted in another currency, split in whole yen:
   * `price` + `exchange` = `gain`. Null for a Japanese stock, and when an
   * amount the split needs is not stated.
   */
  gainParts: { price: string; exchange: string } | null;
}
export type HoldingGainsPage = {
  apiVersion: 2;
  source: "sbi-securities";
  view: HoldingGainsView;
  code: string | null;
  /** The newest complete capture of each list; null when none is stored. */
  captures: Record<(typeof LISTS)[number], string | null>;
  items: HoldingGain[];
} & PagedFields;

const AMOUNTS = ["unitCost", "cost", "value", "gain"];
const amount = (value: unknown): boolean =>
  value === null || (typeof value === "string" && decimalFromString(value).ok);
const text = (value: unknown): boolean =>
  value === null || (typeof value === "string" && value !== "");
const instant = (value: unknown): boolean => value === null || validInstantText(value);

/** Two stated parts that add up to the stated gain. */
function validParts(parts: unknown, gain: unknown): boolean {
  if (!isRecord(parts) || !hasExactKeys(parts, ["price", "exchange"])) return false;
  const [price, exchange, sum] = [parts["price"], parts["exchange"], gain].map((value) =>
    typeof value === "string" ? decimalFromString(value) : null,
  );
  return (
    price?.ok === true &&
    exchange?.ok === true &&
    sum?.ok === true &&
    decimalEquals(addDecimals(price.value, exchange.value), sum.value)
  );
}

function validItem(value: unknown, view: unknown, code: unknown): boolean {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, [
      "date",
      "capturedAt",
      "ref",
      "list",
      "code",
      "name",
      "account",
      "sourceAccount",
      "market",
      "quantity",
      ...AMOUNTS,
      "own",
      "gainParts",
    ])
  )
    return false;
  const { own, gainParts: parts } = value;
  return (
    validLocalDateText(value["date"]) &&
    validInstantText(value["capturedAt"]) &&
    /^position:[1-9]\d*$/u.test(String(value["ref"])) &&
    isOneOf(LISTS)(value["list"]) &&
    typeof value["code"] === "string" &&
    (view === "latest" ? value["code"] !== "" : value["code"] === code) &&
    text(value["name"]) &&
    text(value["account"]) &&
    typeof value["sourceAccount"] === "string" &&
    value["sourceAccount"] !== "" &&
    text(value["market"]) &&
    amount(value["quantity"]) &&
    AMOUNTS.every((key) => amount(value[key])) &&
    (own === null ||
      (isRecord(own) &&
        hasExactKeys(own, ["currency", ...AMOUNTS]) &&
        /^[A-Z]{3}$/u.test(String(own["currency"])) &&
        AMOUNTS.every((key) => amount(own[key])))) &&
    (parts === null || (own !== null && validParts(parts, value["gain"])))
  );
}

export function validHoldingGainsPage(value: unknown): value is HoldingGainsPage {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, [
      "apiVersion",
      "source",
      "view",
      "code",
      "captures",
      "items",
      "next",
      "paging",
    ])
  )
    return false;
  const { view, code, captures, items } = value;
  return (
    value["apiVersion"] === 2 &&
    value["source"] === "sbi-securities" &&
    isOneOf(HOLDING_GAINS_VIEWS)(view) &&
    (view === "latest" ? code === null : HOLDING_CODE.test(String(code))) &&
    isRecord(captures) &&
    hasExactKeys(captures, [...LISTS]) &&
    LISTS.every((list) => instant(captures[list])) &&
    validPagedFields(value) &&
    Array.isArray(items) &&
    items.every((item) => validItem(item, view, code))
  );
}
