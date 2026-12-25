// The wire shape of a `full` page of `GET /api/v2/portfolio-valuations` for its
// default source (ADR 0098, amendment of 2026-12-09): SBI証券's own weekly
// points, as the profit and loss page draws them. The amounts are the
// provider's integer yen. The month-end points of `source=sbi-vc-trade` have
// another shape, which no page reads.
import { hasExactKeys, isOneOf, isRecord, isText } from "../../domain/src/guards.ts";
import { validLocalDateText } from "../../domain/src/time.ts";
import { validPagedFields, type PagedFields } from "./paging-contract.ts";

export const PORTFOLIO_VALUATIONS_PATH = "/api/v2/portfolio-valuations";
export const PORTFOLIO_VALUATION_METRICS = [
  "valuation",
  "acquisition_cost",
  "profit_loss",
] as const;
export type PortfolioValuationMetric = (typeof PORTFOLIO_VALUATION_METRICS)[number];

export interface PortfolioValuationPoint {
  observationId: string;
  /** A Saturday, 00:00 in Tokyo. */
  asOf: string;
  metric: PortfolioValuationMetric;
  amount: { value: string; unit: "JPY"; status: "exact"; scale: 0 };
  artifactId: string;
  fetchedAt: string;
  parser: { name: string; version: string };
}
export type PortfolioValuationsPage = PagedFields & {
  apiVersion: 2;
  source: "sbi-securities";
  profile: string;
  category: string;
  detail: "full";
  items: PortfolioValuationPoint[];
};

function validPoint(value: unknown): value is PortfolioValuationPoint {
  if (!isRecord(value)) return false;
  const { amount } = value;
  return (
    hasExactKeys(value, [
      "observationId",
      "asOf",
      "metric",
      "amount",
      "artifactId",
      "fetchedAt",
      "parser",
    ]) &&
    /^valuation:[1-9]\d*$/u.test(String(value["observationId"])) &&
    /^artifact:[1-9]\d*$/u.test(String(value["artifactId"])) &&
    validLocalDateText(value["asOf"]) &&
    isOneOf(PORTFOLIO_VALUATION_METRICS)(value["metric"]) &&
    isRecord(amount) &&
    /^-?\d+$/u.test(String(amount["value"])) &&
    amount["unit"] === "JPY" &&
    amount["status"] === "exact"
  );
}

export function validPortfolioValuationsPage(value: unknown): value is PortfolioValuationsPage {
  return (
    isRecord(value) &&
    value["apiVersion"] === 2 &&
    value["source"] === "sbi-securities" &&
    value["detail"] === "full" &&
    isText(value["profile"]) &&
    isText(value["category"]) &&
    validPagedFields(value) &&
    Array.isArray(value["items"]) &&
    value["items"].every(validPoint)
  );
}
