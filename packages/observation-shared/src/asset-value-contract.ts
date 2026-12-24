// The wire shape of `GET /api/v2/asset-value` (ADR 0056, amendment "Asset
// value on a date"; docs/calculation-and-reports.md §2). Shape and consistency
// only: the client recalculates nothing. Every object has exactly the fields
// the answer names, every reason is a closed code, an item has a value exactly
// when it says so, and the total is always partial and null exactly when
// nothing is valued. Amounts are not added up again here: the counts per source
// must agree with the items, the sums are the server's.
import {
  BALANCE_VALUE_RULES,
  PORTFOLIO_ITEM_REASONS,
  PORTFOLIO_VALUE_EXCLUSIONS,
  PORTFOLIO_VALUE_SCHEMA,
  PORTFOLIO_VALUE_UNIT,
  type PortfolioItem,
  type PortfolioItemReason,
  type PortfolioValue,
  type PortfolioValueExclusion,
} from "../../domain/src/portfolio-value.ts";
import { hasExactKeys, isOneOf, isRecord, isSafeInt } from "../../domain/src/guards.ts";
import { READ_DETAILS } from "../../domain/src/read-detail.ts";
import { validInstantText, validLocalDateText, validTemporalValue } from "../../domain/src/time.ts";
import {
  decimalFromString,
  validQuantity,
  VALUE_STATUSES,
  type ValueStatus,
} from "../../domain/src/values.ts";

export const ASSET_VALUE_PATH = "/api/v2/asset-value";
export const ASSET_VALUE_DETAILS = READ_DETAILS;
export const ASSET_VALUE_SUMMARY_SCHEMA = "asset-value-summary-v1";

/**
 * The route's refusal of a query string's shape: `invalid_query` for another,
 * repeated or empty parameter or an unknown `detail`, `invalid_date` for a
 * missing or impossible date; null when it is accepted.
 */
export function assetValueQueryRefusal(
  params: URLSearchParams,
): "invalid_query" | "invalid_date" | null {
  for (const [key, value] of params)
    if ((key !== "date" && key !== "detail") || params.getAll(key).length !== 1 || value === "")
      return "invalid_query";
  const detail = params.get("detail");
  if (detail !== null && !isOneOf(ASSET_VALUE_DETAILS)(detail)) return "invalid_query";
  return validLocalDateText(params.get("date")) ? null : "invalid_date";
}

/** The yen rate of one currency: `yen` for `per` units, as captured at `at`. */
export interface AssetValueRate {
  currency: string;
  yen: string;
  per: string;
  at: string;
  ageDays: number;
}

interface AssetValueLineBase {
  /** The observation it came from; `kogane.observations.get` reads it. */
  ref: string;
  source: string;
  account: string;
  kind: PortfolioItem["kind"];
  code: string;
  name: string | null;
  /** The exact amount held, or null with its status. */
  amount: string | null;
  amountStatus: ValueStatus;
  /** The currency or coin of a balance; null for a security, which is counted in units. */
  unit: string | null;
  capturedAt: string;
}

/** One item, its rate (when its currency is not yen) found in `rates`. */
export type AssetValueLine = AssetValueLineBase &
  (
    | {
        value: string;
        basis: Extract<PortfolioItem, { outcome: "valued" }>["basis"];
        price: {
          amount: string;
          currency: string;
          per: string;
          at: string;
          ageDays: number;
        } | null;
      }
    | { value: null; reason: PortfolioItemReason; reasonDetail: string | null }
  );

/** The compact answer: the items that fit in 8 KB, those without a value first. */
export interface AssetValueSummary {
  schemaVersion: typeof ASSET_VALUE_SUMMARY_SCHEMA;
  date: string;
  unit: typeof PORTFOLIO_VALUE_UNIT;
  total: { status: "partial"; value: string | null };
  counts: PortfolioValue["counts"];
  bySource: { source: string; value: string | null; valued: number; notValued: number }[];
  rates: AssetValueRate[];
  items: AssetValueLine[];
  /** Items left out to keep the answer under 8 KB; `detail: "full"` has them. */
  itemsOmitted: number;
  coverage: {
    excluded: PortfolioValueExclusion[];
    /** `source/dataset` of each container without a capture on the date. */
    withoutCapture: string[];
    /** `source/dataset` of each capture too old to use from which no item came. */
    staleWithoutItems: string[];
    /** `source/dataset#metric` of each balance a usable capture did not state. */
    balancesNotStated: string[];
    /** `source/metric` of the balances no rule reads. */
    balancesNotUsed: string[];
  };
  policies: PortfolioValue["policies"];
  contextId: string;
}

const REF = /^(?:position|balance|valuation):[1-9][0-9]*$/u;
const SNAPSHOT_REF = /^artifact:[1-9][0-9]*$/u;
const CONTEXT = /^[0-9a-f]{64}$/u;
const BOUND = 5000;
const KINDS = ["security", ...new Set(BALANCE_VALUE_RULES.map((rule) => rule.kind))] as const;
const BASES = ["market-price", "stated-balance", "provider-yen"] as const;

const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const nullableText = (value: unknown): boolean => value === null || text(value);
const count = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 0;
const list = (value: unknown, each: (entry: unknown) => boolean): value is unknown[] =>
  Array.isArray(value) && value.length <= BOUND && value.every(each);
const matches = (pattern: RegExp, value: unknown): boolean =>
  typeof value === "string" && pattern.test(value);
const shape = (value: unknown, checks: Record<string, (entry: unknown) => boolean>): boolean =>
  isRecord(value) &&
  hasExactKeys(value, Object.keys(checks)) &&
  Object.entries(checks).every(([key, check]) => check(value[key]));
/** An exact quantity in the answer's unit. */
const yen = (value: unknown): boolean =>
  validQuantity(value) && value.unitRef === PORTFOLIO_VALUE_UNIT && value.value.status === "exact";
const decimalText = (value: unknown): boolean =>
  typeof value === "string" && decimalFromString(value).ok;

/** A price or rate as stored: `130.70` keeps its scale, so it need not be canonical. */
const storedDecimal = (value: unknown): boolean =>
  shape(value, {
    coefficient: (coefficient) => matches(/^[0-9]{1,64}$/u, coefficient),
    scale: (scale) => isSafeInt(scale, 0, 64),
  });

const LEG = {
  leg: isOneOf(["price", "fx"] as const),
  base: text,
  quote: text,
  priceId: text,
  amount: storedDecimal,
  baseQuantity: storedDecimal,
  effectiveTime: validTemporalValue,
  ageDays: count,
};
/** Each source's figures add up to the answer's, and it has a value exactly when it lists one. */
const sourcesAgree = (
  sources: readonly { value: unknown; valued: number; notValued: number }[],
  counts: PortfolioValue["counts"],
): boolean =>
  sources.every((source) => (source.value === null) === (source.valued === 0)) &&
  sources.reduce((sum, source) => sum + source.valued, 0) === counts.valued &&
  sources.reduce((sum, source) => sum + source.notValued, 0) === counts.notValued;

const ITEM = {
  ref: (value: unknown) => matches(REF, value),
  kind: isOneOf(KINDS),
  sourceId: text,
  sourceAccount: text,
  accountId: nullableText,
  code: text,
  name: nullableText,
  snapshotRef: (value: unknown) => matches(SNAPSHOT_REF, value),
  capturedAt: validInstantText,
  ageDays: count,
  quantity: validQuantity,
};
const validItem = (value: unknown): boolean =>
  isRecord(value) &&
  (value["outcome"] === "valued"
    ? shape(value, {
        ...ITEM,
        outcome: text,
        quantity: (quantity) => validQuantity(quantity) && quantity.value.status === "exact",
        value: yen,
        basis: isOneOf(BASES),
        legs: (legs) => list(legs, (leg) => shape(leg, LEG)),
      })
    : shape(value, {
        ...ITEM,
        outcome: (outcome) => outcome === "not_valued",
        reason: isOneOf(PORTFOLIO_ITEM_REASONS),
        detail: nullableText,
      }));

const COUNTS = { valued: count, notValued: count, zeroBalances: count };
const CONTAINER = { sourceId: text, parserName: text, dataset: text };
const excludedInFull = (value: unknown): boolean =>
  Array.isArray(value) &&
  value.length === PORTFOLIO_VALUE_EXCLUSIONS.length &&
  PORTFOLIO_VALUE_EXCLUSIONS.every((code) => value.includes(code));
const POLICIES = { price: text, fx: text };

/** The full answer: every item with its provenance. */
export function validAssetValue(value: unknown): value is PortfolioValue & { apiVersion: 2 } {
  if (
    !shape(value, {
      apiVersion: (version) => version === 2,
      schemaVersion: (version) => version === PORTFOLIO_VALUE_SCHEMA,
      date: validLocalDateText,
      unit: (unit) => unit === PORTFOLIO_VALUE_UNIT,
      items: (items) => list(items, validItem),
      counts: (counts) => shape(counts, COUNTS),
      total: (total) =>
        shape(total, {
          status: (status) => status === "partial",
          value: (amount) => amount === null || yen(amount),
        }),
      bySource: (sources) =>
        list(sources, (source) =>
          shape(source, {
            sourceId: text,
            value: (amount) => amount === null || yen(amount),
            valued: count,
            notValued: count,
          }),
        ),
      coverage: (coverage) =>
        shape(coverage, {
          excluded: excludedInFull,
          containersWithoutSnapshot: (entries) => list(entries, (entry) => shape(entry, CONTAINER)),
          staleWithoutItems: (entries) =>
            list(entries, (entry) =>
              shape(entry, { ...CONTAINER, ref: ITEM.snapshotRef, ageDays: count }),
            ),
          balancesNotStated: (entries) =>
            list(entries, (entry) =>
              shape(entry, { ...CONTAINER, ref: ITEM.snapshotRef, metric: text }),
            ),
          balancesNotUsed: (entries) =>
            list(entries, (entry) => shape(entry, { sourceId: text, metric: text, count })),
        }),
      policies: (policies) => shape(policies, POLICIES),
      contextId: (contextId) => matches(CONTEXT, contextId),
    })
  )
    return false;
  const answer = value as PortfolioValue;
  const valued = answer.items.filter((item) => item.outcome === "valued").length;
  return (
    answer.counts.valued === valued &&
    answer.counts.notValued === answer.items.length - valued &&
    (answer.total.value === null) === (valued === 0) &&
    sourcesAgree(answer.bySource, answer.counts)
  );
}

const LINE = {
  ref: ITEM.ref,
  source: text,
  account: text,
  kind: ITEM.kind,
  code: text,
  name: nullableText,
  amount: (value: unknown) => value === null || decimalText(value),
  amountStatus: isOneOf(VALUE_STATUSES),
  unit: nullableText,
  capturedAt: validInstantText,
};
const validLine = (value: unknown): boolean =>
  isRecord(value) &&
  (value["amount"] === null) === (value["amountStatus"] !== "exact") &&
  (value["value"] === null
    ? shape(value, {
        ...LINE,
        value: () => true,
        reason: isOneOf(PORTFOLIO_ITEM_REASONS),
        reasonDetail: nullableText,
      })
    : shape(value, {
        ...LINE,
        amount: decimalText,
        value: decimalText,
        basis: isOneOf(BASES),
        price: (price) =>
          price === null ||
          shape(price, {
            amount: decimalText,
            currency: text,
            per: decimalText,
            at: text,
            ageDays: count,
          }),
      }));

/** The compact answer (`detail=summary`, the default). */
export function validAssetValueSummary(
  value: unknown,
): value is AssetValueSummary & { apiVersion: 2 } {
  const texts = (entries: unknown): boolean => list(entries, text);
  if (
    !shape(value, {
      apiVersion: (version) => version === 2,
      schemaVersion: (version) => version === ASSET_VALUE_SUMMARY_SCHEMA,
      date: validLocalDateText,
      unit: (unit) => unit === PORTFOLIO_VALUE_UNIT,
      total: (total) =>
        shape(total, {
          status: (status) => status === "partial",
          value: (amount) => amount === null || decimalText(amount),
        }),
      counts: (counts) => shape(counts, COUNTS),
      bySource: (sources) =>
        list(sources, (source) =>
          shape(source, {
            source: text,
            value: (amount) => amount === null || decimalText(amount),
            valued: count,
            notValued: count,
          }),
        ),
      rates: (rates) =>
        list(rates, (rate) =>
          shape(rate, {
            currency: text,
            yen: decimalText,
            per: decimalText,
            at: text,
            ageDays: count,
          }),
        ),
      items: (items) => list(items, validLine),
      itemsOmitted: count,
      coverage: (coverage) =>
        shape(coverage, {
          excluded: excludedInFull,
          withoutCapture: texts,
          staleWithoutItems: texts,
          balancesNotStated: texts,
          balancesNotUsed: texts,
        }),
      policies: (policies) => shape(policies, POLICIES),
      contextId: (contextId) => matches(CONTEXT, contextId),
    })
  )
    return false;
  const answer = value as AssetValueSummary;
  return (
    answer.items.length + answer.itemsOmitted === answer.counts.valued + answer.counts.notValued &&
    (answer.total.value === null) === (answer.counts.valued === 0) &&
    sourcesAgree(answer.bySource, answer.counts)
  );
}

/** Either detail of the route's answer. */
export function validAssetValueAnswer(value: unknown): boolean {
  return validAssetValueSummary(value) || validAssetValue(value);
}
