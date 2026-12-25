// The compact answer of `GET /api/v2/asset-value` and `kogane.asset-value.read`
// (`detail=summary`, the default; ADR 0056, amendment "Asset value on a
// date"): the same valuation as `queryPortfolioValue`, reshaped to fit the
// 8 KB an MCP client shows. Pure: it reads and computes nothing else.
//
// It lists the items without a value first, then the valued ones from the
// largest, and stops before the answer would pass the bytes; the rest are
// counted in `itemsOmitted`. The total, the sources and the coverage are always
// whole. Each currency's rate is stated once, in `rates`.
import type { PortfolioItem, PortfolioValue } from "../../../domain/src/portfolio-value.ts";
import type { TemporalValue } from "../../../domain/src/time.ts";
import {
  compareDecimals,
  decimalToString,
  type ExactDecimal,
  type Quantity,
} from "../../../domain/src/values.ts";
import {
  ASSET_VALUE_SUMMARY_SCHEMA,
  type AssetValueLine,
  type AssetValueRate,
  type AssetValueSummary,
} from "../../../observation-shared/src/asset-value-contract.ts";
import { pageReadAnswerBytes } from "../../../observation-shared/src/collection-quality-contract.ts";

/** What an MCP client shows of an answer (#1414). */
export const ASSET_VALUE_SUMMARY_BYTES = 8192;

const amountOf = (quantity: Quantity | null): string | null =>
  quantity !== null && quantity.value.status === "exact"
    ? decimalToString(quantity.value.value)
    : null;

/** The policies admit prices with an instant only; anything else keeps its kind. */
function timeText(time: TemporalValue): string {
  return time.kind === "instant" || time.kind === "local-date" ? time.value : time.kind;
}

function lineOf(item: PortfolioItem): AssetValueLine {
  const base = {
    ref: item.ref,
    source: item.sourceId,
    account: item.sourceAccount,
    kind: item.kind,
    code: item.code,
    name: item.name,
    amount: amountOf(item.quantity),
    amountStatus: item.quantity.value.status,
    unit: item.kind === "security" ? null : item.quantity.unitRef,
    capturedAt: item.capturedAt,
  };
  if (item.outcome === "not_valued")
    return { ...base, value: null, reason: item.reason, reasonDetail: item.detail };
  const price = item.legs.find((leg) => leg.leg === "price");
  return {
    ...base,
    value: amountOf(item.value)!,
    basis: item.basis,
    price:
      price === undefined
        ? null
        : {
            amount: decimalToString(price.amount),
            currency: price.quote,
            per: decimalToString(price.baseQuantity),
            at: timeText(price.effectiveTime),
            ageDays: price.ageDays,
          },
  };
}

function ratesOf(items: readonly PortfolioItem[]): AssetValueRate[] {
  const rates = new Map<string, AssetValueRate>();
  for (const item of items)
    if (item.outcome === "valued")
      for (const leg of item.legs)
        if (leg.leg === "fx")
          rates.set(leg.base, {
            currency: leg.base,
            yen: decimalToString(leg.amount),
            per: decimalToString(leg.baseQuantity),
            at: timeText(leg.effectiveTime),
            ageDays: leg.ageDays,
          });
  return [...rates.values()].sort((a, b) => (a.currency < b.currency ? -1 : 1));
}

const exactValue = (item: PortfolioItem): ExactDecimal | null =>
  item.outcome === "valued" && item.value.value.status === "exact" ? item.value.value.value : null;

/** Unvalued first, then the largest value; equal ones keep the answer's order. */
function bySize(a: PortfolioItem, b: PortfolioItem): number {
  const [left, right] = [exactValue(a), exactValue(b)];
  if (left === null || right === null) return Number(left !== null) - Number(right !== null);
  return compareDecimals(right, left);
}

export function summarizeAssetValue(
  answer: PortfolioValue,
  bytes: number = ASSET_VALUE_SUMMARY_BYTES,
): AssetValueSummary {
  const { coverage } = answer;
  const unique = (entries: string[]): string[] => [...new Set(entries)];
  const container = (entry: { sourceId: string; dataset: string }): string =>
    `${entry.sourceId}/${entry.dataset}`;
  const lines = [...answer.items].sort(bySize).map(lineOf);
  const build = (listed: number): AssetValueSummary => ({
    schemaVersion: ASSET_VALUE_SUMMARY_SCHEMA,
    date: answer.date,
    unit: answer.unit,
    total: { status: answer.total.status, value: amountOf(answer.total.value) },
    counts: answer.counts,
    bySource: answer.bySource.map(({ sourceId, value, valued, notValued }) => ({
      source: sourceId,
      value: amountOf(value),
      valued,
      notValued,
    })),
    rates: ratesOf(answer.items),
    items: lines.slice(0, listed),
    itemsOmitted: lines.length - listed,
    coverage: {
      excluded: coverage.excluded,
      withoutCapture: unique(coverage.containersWithoutSnapshot.map(container)),
      staleWithoutItems: unique(coverage.staleWithoutItems.map(container)),
      balancesNotStated: unique(
        coverage.balancesNotStated.map((entry) => `${container(entry)}#${entry.metric}`),
      ),
      balancesNotUsed: coverage.balancesNotUsed.map(
        ({ sourceId, metric }) => `${sourceId}/${metric}`,
      ),
    },
    policies: answer.policies,
    contextId: answer.contextId,
  });
  // The adapter's `apiVersion` is part of what the client shows.
  const fits = (listed: number): boolean =>
    pageReadAnswerBytes({ apiVersion: 2, ...build(listed) }) <= bytes;
  let listed = 0;
  while (listed < lines.length && fits(listed + 1)) listed += 1;
  return build(listed);
}
