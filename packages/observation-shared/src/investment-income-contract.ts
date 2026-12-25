// The wire shape of `GET /api/v2/investment-income` (ADR 0106, amendment of
// 2026-12-25): the dividends and the sales SBI証券 reports, from the latest
// complete history it stored. Every amount is the provider's exact text in its
// own currency; an amount it did not state is null and never a zero. The
// yearly lines are the only sums, one currency at a time.
import { hasExactKeys, isOneOf, isRecord, isSafeInt } from "../../domain/src/guards.ts";
import { READ_DETAILS } from "../../domain/src/read-detail.ts";
import { validInstantText, validLocalDateText } from "../../domain/src/time.ts";
import { decimalFromString } from "../../domain/src/values.ts";
import { validPagedFields, type PagedFields } from "./paging-contract.ts";

export const INVESTMENT_INCOME_PATH = "/api/v2/investment-income";
export const INVESTMENT_INCOME_VIEWS = ["dividends", "sales"] as const;
export type InvestmentIncomeView = (typeof INVESTMENT_INCOME_VIEWS)[number];
export const INVESTMENT_INCOME_DETAILS = READ_DETAILS;
/** The first day SBI証券's own history reaches; nothing before it is listed. */
export const INVESTMENT_INCOME_SINCE = "2021-08-01";

const CURRENCIES = ["JPY", "USD"] as const;
export type InvestmentIncomeCurrency = (typeof CURRENCIES)[number];

/** The amounts of each view, in the order the answer writes them. */
export const DIVIDEND_AMOUNTS = ["gross", "tax", "incomeTax", "residentTax", "net"] as const;
export const SALE_AMOUNTS = [
  "proceeds",
  "gainBeforeTax",
  "unitPrice",
  "averageAcquisitionUnitCost",
] as const;
/** The amounts a year's line adds up; a unit price is never added. */
export const DIVIDEND_TOTALS = ["gross", "tax", "net"] as const;
export const SALE_TOTALS = ["proceeds", "gainBeforeTax"] as const;

interface PaymentBase {
  /** One observation of the row; `kogane.observations.get` reads it. */
  ref: string;
  /** The provider's `dispositionDate` of a dividend, the contract date of a sale. */
  date: string;
  code: string;
  name: string;
  /** The provider's account class, such as `NISA_GROWTH`. */
  accountType: string;
  quantity: string;
  currency: InvestmentIncomeCurrency;
}
export type DividendPayment = PaymentBase &
  Record<(typeof DIVIDEND_AMOUNTS)[number], string | null>;
export type StockSale = PaymentBase & { settledOn: string } & Record<
    (typeof SALE_AMOUNTS)[number],
    string | null
  >;

interface YearBase {
  year: string;
  currency: InvestmentIncomeCurrency;
  count: number;
}
/** A year's sum is null when one of its rows does not state the amount. */
export type DividendYear = YearBase & Record<(typeof DIVIDEND_TOTALS)[number], string | null>;
export type SaleYear = YearBase & Record<(typeof SALE_TOTALS)[number], string | null>;

interface AnswerBase {
  apiVersion: 2;
  source: "sbi-securities";
  /**
   * When the history the answer is read from was captured; null when no row was
   * found, which is not a statement that there was no dividend or sale.
   */
  capturedAt: string | null;
  since: typeof INVESTMENT_INCOME_SINCE;
}
type Summary = { detail: "summary"; count: number; first: string | null; last: string | null };
export type InvestmentIncomeSummary = AnswerBase &
  Summary &
  ({ view: "dividends"; byYear: DividendYear[] } | { view: "sales"; byYear: SaleYear[] });
export type InvestmentIncomePage = AnswerBase & { detail: "full" } & PagedFields &
  ({ view: "dividends"; items: DividendPayment[] } | { view: "sales"; items: StockSale[] });

const BASE = ["apiVersion", "source", "capturedAt", "since", "view", "detail"];
const ROW = ["ref", "date", "code", "name", "accountType", "quantity", "currency"];
const YEAR = ["year", "currency", "count"];

const text = (value: unknown): value is string => typeof value === "string" && value !== "";
const decimal = (value: unknown): boolean =>
  typeof value === "string" && decimalFromString(value).ok;
const amount = (value: unknown): boolean => value === null || decimal(value);
const currency = isOneOf(CURRENCIES);

function validRow(value: unknown, view: InvestmentIncomeView): boolean {
  const amounts: readonly string[] = view === "dividends" ? DIVIDEND_AMOUNTS : SALE_AMOUNTS;
  return (
    isRecord(value) &&
    hasExactKeys(value, [...ROW, ...(view === "sales" ? ["settledOn"] : []), ...amounts]) &&
    /^valuation:[1-9]\d*$/u.test(String(value["ref"])) &&
    validLocalDateText(value["date"]) &&
    value["date"] >= INVESTMENT_INCOME_SINCE &&
    (view === "dividends" || validLocalDateText(value["settledOn"])) &&
    text(value["code"]) &&
    text(value["name"]) &&
    text(value["accountType"]) &&
    decimal(value["quantity"]) &&
    currency(value["currency"]) &&
    amounts.every((key) => amount(value[key]))
  );
}

function validYear(value: unknown, view: InvestmentIncomeView): boolean {
  const totals: readonly string[] = view === "dividends" ? DIVIDEND_TOTALS : SALE_TOTALS;
  return (
    isRecord(value) &&
    hasExactKeys(value, [...YEAR, ...totals]) &&
    /^\d{4}$/u.test(String(value["year"])) &&
    currency(value["currency"]) &&
    isSafeInt(value["count"], 1) &&
    totals.every((key) => amount(value[key]))
  );
}

function validBase(value: unknown): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    value["apiVersion"] === 2 &&
    value["source"] === "sbi-securities" &&
    value["since"] === INVESTMENT_INCOME_SINCE &&
    isOneOf(INVESTMENT_INCOME_VIEWS)(value["view"]) &&
    (value["capturedAt"] === null || validInstantText(value["capturedAt"]))
  );
}

export function validInvestmentIncomeSummary(value: unknown): value is InvestmentIncomeSummary {
  if (
    !validBase(value) ||
    !hasExactKeys(value, [...BASE, "count", "first", "last", "byYear"]) ||
    value["detail"] !== "summary" ||
    !isSafeInt(value["count"], 0) ||
    !Array.isArray(value["byYear"])
  )
    return false;
  const view = value["view"] as InvestmentIncomeView;
  const years = value["byYear"] as unknown[];
  const empty = value["count"] === 0;
  return (
    years.every((year) => validYear(year, view)) &&
    (years as YearBase[]).reduce((sum, year) => sum + year.count, 0) === value["count"] &&
    [value["first"], value["last"], value["capturedAt"]].every((at) => (at === null) === empty) &&
    (empty || (validLocalDateText(value["first"]) && validLocalDateText(value["last"])))
  );
}

export function validInvestmentIncomePage(value: unknown): value is InvestmentIncomePage {
  return (
    validBase(value) &&
    hasExactKeys(value, [...BASE, "items", "next", "paging"]) &&
    value["detail"] === "full" &&
    validPagedFields(value) &&
    Array.isArray(value["items"]) &&
    value["items"].every((row) => validRow(row, value["view"] as InvestmentIncomeView))
  );
}

export const validInvestmentIncomeAnswer = (value: unknown): boolean =>
  validInvestmentIncomeSummary(value) || validInvestmentIncomePage(value);
