// The yen value of what the direct sources listed on a date (ADR 0056,
// amendment "Asset value on a date"; docs/calculation-and-reports.md §2). Pure:
// no I/O and no clock. The owner approved the policies below on 2026-12-24.
//
// Two kinds of item are put side by side:
//
//   - securities, as `valueHoldingsOnDate` valued them: quantity × the price
//     selected for the date × the rate selected for the date;
//   - balances: a deposit, or cash at a broker or an exchange, is worth the
//     balance the provider stated, converted at the same rates when it is not
//     in yen; a BTC balance is worth the yen amount the provider stated beside
//     it. That last case is the only one where a provider's own valuation is
//     used as a value.
//
// An item is either valued, with every price and rate it used, or not valued,
// with one closed reason; it is never zero for want of a price (INV05). A
// balance of exactly zero needs no rate and is counted, not listed.
//
// The total adds the valued items and is always called partial: debts, points,
// prepaid balances and products no reading here covers are not in it, so it is
// never the whole of what the owner holds. Which balances count is a closed
// table with one direct reading per account, so no amount is added twice
// (INV06): a reading that restates another is reported as not used, and two
// rows of one account and unit are both left unvalued. SBI Securities' summary
// line `SBI_HYBRID_DEPOSIT` is such a restatement: it is the SBI Hyper deposit
// at SBI Shinsei Bank, which that bank states itself.
import { canonicalDigest } from "./context.ts";
import {
  convertToBase,
  deepFrozen,
  type ConversionRefusal,
  type FxConversionPolicy,
  type PriceSelection,
  type PriceSelectionPolicy,
} from "./market-data.ts";
import { SBI_SHINSEI_FX_PER_UNIT_CURRENCIES } from "./price-sources.ts";
import type { TemporalValue } from "./time.ts";
import {
  fxCurrenciesFor,
  type HoldingValueOnDate,
  type HoldingValueOutcome,
  type ValuationOnDate,
} from "./valuation-on-date.ts";
import {
  compareDecimals,
  decimalFromString,
  exactQuantity,
  sumQuantities,
  type ExactDecimal,
  type Quantity,
} from "./values.ts";

export const PORTFOLIO_VALUE_SCHEMA = "portfolio-value-v1";
/** Bumped whenever a rule of this module changes what an item's outcome is. */
export const PORTFOLIO_VALUE_ENGINE = "portfolio-value-engine-v1";
export const PORTFOLIO_VALUE_UNIT = "JPY";

// ---------------------------------------------------------------------------
// The approved policies
// ---------------------------------------------------------------------------

const EVERY_DAY = [1, 2, 3, 4, 5, 6, 7];

/**
 * SBI Securities' price of a holding, at most 3 calendar days after its
 * capture. A domestic price counts only when captured outside the Tokyo
 * session (09:00 to 15:30 on weekdays), so it is a closing price; a US price
 * only when captured in the morning (from 06:00), after the US session.
 */
export const ASSET_PRICE_POLICY: PriceSelectionPolicy = deepFrozen<PriceSelectionPolicy>({
  policyId: "asset-price-sbi-securities-v1",
  admittedRules: ["sbi-domestic-current-price-v1", "sbi-foreign-stock-price-last-v1"],
  priceKinds: ["reference"],
  acceptedBases: ["provider", "collector"],
  zone: "Asia/Tokyo",
  freshness: { unit: "calendar-days", maxAgeDays: 3 },
  dateOnly: "exclude",
  multiSource: "refuse-on-overlap",
  candidateScope: "latest-in-window",
  captureWindows: [
    {
      ruleId: "sbi-domestic-current-price-v1",
      weekdays: [1, 2, 3, 4, 5],
      from: "00:00",
      to: "09:00",
    },
    {
      ruleId: "sbi-domestic-current-price-v1",
      weekdays: [1, 2, 3, 4, 5],
      from: "15:30",
      to: "24:00",
    },
    { ruleId: "sbi-domestic-current-price-v1", weekdays: [6, 7], from: "00:00", to: "24:00" },
    {
      ruleId: "sbi-foreign-stock-price-last-v1",
      weekdays: EVERY_DAY,
      from: "06:00",
      to: "12:00",
    },
  ],
});

/** SBI Shinsei's mid rate, at most 4 calendar days after its capture. */
const ASSET_FX_SELECTION_POLICY: PriceSelectionPolicy = deepFrozen<PriceSelectionPolicy>({
  policyId: "asset-fx-selection-sbi-shinsei-mid-v1",
  admittedRules: ["fx-sbi-shinsei-board-v1"],
  priceKinds: ["reference"],
  acceptedBases: ["provider", "collector"],
  zone: "Asia/Tokyo",
  freshness: { unit: "calendar-days", maxAgeDays: 4 },
  dateOnly: "exclude",
  multiSource: "refuse-on-overlap",
  candidateScope: "latest-in-window",
});

/** Into yen only, at that rate, for foreign currency held at any institution. */
export const ASSET_FX_POLICY: FxConversionPolicy = deepFrozen<FxConversionPolicy>({
  policyId: "asset-fx-sbi-shinsei-mid-v1",
  pivot: PORTFOLIO_VALUE_UNIT,
  currencies: [...SBI_SHINSEI_FX_PER_UNIT_CURRENCIES],
  selection: ASSET_FX_SELECTION_POLICY,
  inverse: null,
});

/** A balance is used up to this many days after its capture (`dated-state-freshness-v1`). */
const ASSET_BALANCE_MAX_AGE_DAYS = 3;

/**
 * The balances that count, one direct reading per account:
 *
 *   - `stated-balance`: worth what the provider stated, in its currency;
 *   - `provider-yen`: worth the yen amount the provider stated beside it, for
 *     the units listed only.
 *
 * Together they are part of the manifest, so a changed table is a new context.
 */
export interface BalanceValueRule {
  sourceId: string;
  /** The provider metric of the balance (or, for `sbi-securities` yen, the category). */
  metric: string;
  kind: "deposit" | "cash" | "crypto";
  basis: "stated-balance" | "provider-yen";
  /** Units the rule reads; null for every currency. */
  units: readonly string[] | null;
}

export const BALANCE_VALUE_RULES: readonly BalanceValueRule[] = deepFrozen<BalanceValueRule[]>([
  {
    sourceId: "mizuho-bank",
    metric: "account_balance",
    kind: "deposit",
    basis: "stated-balance",
    units: null,
  },
  {
    sourceId: "prestia",
    metric: "available_balance",
    kind: "deposit",
    basis: "stated-balance",
    units: null,
  },
  {
    sourceId: "prestia",
    metric: "term_deposit_principal",
    kind: "deposit",
    basis: "stated-balance",
    units: null,
  },
  {
    sourceId: "sbi-securities",
    metric: "keep_cash",
    kind: "cash",
    basis: "stated-balance",
    units: null,
  },
  {
    sourceId: "sbi-securities",
    metric: "portfolio:summaryDetails:DOMESTIC_DEPOSIT",
    kind: "cash",
    basis: "stated-balance",
    units: ["JPY"],
  },
  {
    sourceId: "sbi-shinsei-bank",
    metric: "account_balance",
    kind: "deposit",
    basis: "stated-balance",
    units: null,
  },
  {
    sourceId: "sbi-vc-trade",
    metric: "cash_balance",
    kind: "cash",
    basis: "stated-balance",
    units: ["JPY"],
  },
  {
    sourceId: "sbi-vc-trade",
    metric: "cash_balance",
    kind: "crypto",
    basis: "provider-yen",
    units: ["BTC"],
  },
  {
    sourceId: "smbc-bank",
    metric: "account_balance",
    kind: "deposit",
    basis: "stated-balance",
    units: null,
  },
  {
    sourceId: "sony-bank",
    metric: "available_after_transaction",
    kind: "deposit",
    basis: "stated-balance",
    units: null,
  },
  {
    sourceId: "st-george",
    metric: "account_balance",
    kind: "deposit",
    basis: "stated-balance",
    units: null,
  },
  {
    sourceId: "sumishin-sbi-bank",
    metric: "account_balance",
    kind: "deposit",
    basis: "stated-balance",
    units: null,
  },
]);

/** The rule that reads a balance, or null when none does. */
export function balanceValueRule(
  sourceId: string,
  metric: string,
  unit: string,
): BalanceValueRule | null {
  return (
    BALANCE_VALUE_RULES.find(
      (rule) =>
        rule.sourceId === sourceId &&
        rule.metric === metric &&
        (rule.units === null || rule.units.includes(unit)),
    ) ?? null
  );
}

/** Whether some rule reads this metric of the source, whatever the unit. */
export function balanceMetricIsValued(sourceId: string, metric: string): boolean {
  return BALANCE_VALUE_RULES.some((rule) => rule.sourceId === sourceId && rule.metric === metric);
}

/** What the total never includes, whatever the date. Closed; stated in every answer. */
export const PORTFOLIO_VALUE_EXCLUSIONS = [
  "aggregator_balances",
  "liabilities",
  "points",
  "prepaid_balances",
  "products_without_a_reading",
] as const;
export type PortfolioValueExclusion = (typeof PORTFOLIO_VALUE_EXCLUSIONS)[number];

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

/**
 * Why an item has no value. Closed: the reasons of `valueHoldingsOnDate` for a
 * security, the rate's refusal for a conversion, and the balance's own.
 */
export const PORTFOLIO_ITEM_REASONS = [
  "snapshot_stale",
  "quantity_unknown",
  "instrument_unresolved",
  "policy_mismatch",
  "price_unavailable",
  "rate_unavailable",
  "balance_negative",
  "balance_repeated",
  "provider_value_missing",
  "unit_not_supported",
] as const;
export type PortfolioItemReason = (typeof PORTFOLIO_ITEM_REASONS)[number];

/** One price or rate an item was valued with. */
export interface PortfolioLeg {
  leg: "price" | "fx";
  base: string;
  quote: string;
  priceId: string;
  /** Units of `quote` for `baseQuantity` units of `base`. */
  amount: ExactDecimal;
  baseQuantity: ExactDecimal;
  effectiveTime: TemporalValue;
  ageDays: number;
}

export type PortfolioItemKind = "security" | BalanceValueRule["kind"];

interface PortfolioItemBase {
  /** `position:<id>`, `balance:<id>` or `valuation:<id>`: the observation it came from. */
  ref: string;
  kind: PortfolioItemKind;
  sourceId: string;
  sourceAccount: string;
  accountId: string | null;
  /** The provider metric of a balance, the security code of a security. */
  code: string;
  name: string | null;
  snapshotRef: string;
  capturedAt: string;
  ageDays: number;
  quantity: Quantity;
}

export type PortfolioItem = PortfolioItemBase &
  (
    | {
        outcome: "valued";
        /** In yen, exact. */
        value: Quantity;
        /** `market-price`, the balance itself, or the provider's own yen amount. */
        basis: "market-price" | BalanceValueRule["basis"];
        legs: PortfolioLeg[];
      }
    | {
        outcome: "not_valued";
        reason: PortfolioItemReason;
        /** The price's or rate's own refusal code, or the stored reason of the quantity. */
        detail: string | null;
      }
  );

/** A security of the reported state, with what the valuation does not carry. */
export type SecurityOnDate = Omit<PortfolioItemBase, "kind">;

/** A balance some rule of `BALANCE_VALUE_RULES` names by source and metric. */
export type BalanceOnDate = Omit<PortfolioItemBase, "kind" | "code" | "name"> & {
  metric: string;
  /** The provider's own yen amount as it sent it, for `provider-yen`; else null. */
  providerYenText: string | null;
};

export interface PortfolioContainer {
  sourceId: string;
  parserName: string;
  dataset: string;
}

export interface PortfolioValueInput {
  date: string;
  valuation: Extract<ValuationOnDate, { status: "computed" }>;
  securities: readonly SecurityOnDate[];
  balances: readonly BalanceOnDate[];
  /** The price selections the valuation was given and the rates of both. */
  prices: readonly PriceSelection[];
  fx: readonly PriceSelection[];
  fxPolicy: FxConversionPolicy;
  /** The containers items come from that have no capture on the date. */
  containersWithoutSnapshot: readonly PortfolioContainer[];
  /** Captures too old to use from which no item came: what they listed then says nothing now. */
  staleWithoutItems: readonly (PortfolioContainer & { ref: string; ageDays: number })[];
  /** Balances a rule reads that a usable capture did not state: absent there, not zero. */
  balancesNotStated: readonly (PortfolioContainer & { ref: string; metric: string })[];
  /** Balances of the captures no rule reads, counted per source and metric. */
  balancesNotUsed: readonly { sourceId: string; metric: string; count: number }[];
}

export interface PortfolioValue {
  schemaVersion: typeof PORTFOLIO_VALUE_SCHEMA;
  date: string;
  unit: typeof PORTFOLIO_VALUE_UNIT;
  items: PortfolioItem[];
  counts: { valued: number; notValued: number; zeroBalances: number };
  total: {
    /** Always partial: see `coverage.excluded` and the items without a value. */
    status: "partial";
    /** Null when no item is valued; never a zero for that. */
    value: Quantity | null;
  };
  /** The valued items added up per source, in source order. */
  bySource: { sourceId: string; value: Quantity | null; valued: number; notValued: number }[];
  coverage: {
    excluded: PortfolioValueExclusion[];
    containersWithoutSnapshot: PortfolioContainer[];
    staleWithoutItems: (PortfolioContainer & { ref: string; ageDays: number })[];
    balancesNotStated: (PortfolioContainer & { ref: string; metric: string })[];
    balancesNotUsed: { sourceId: string; metric: string; count: number }[];
  };
  policies: { price: string; fx: string };
  contextId: string;
}

const ZERO: ExactDecimal = { coefficient: "0", scale: 0 };
/** Plain or comma-grouped decimal text, as the exchange sends yen amounts. */
const YEN_TEXT = /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/u;

/** The exact yen amount a provider stated, or null when it is not one. */
export function providerYen(text: string | null): Quantity | null {
  if (text === null || !YEN_TEXT.test(text)) return null;
  const parsed = decimalFromString(text.replaceAll(",", ""));
  return parsed.ok ? exactQuantity(PORTFOLIO_VALUE_UNIT, parsed.value) : null;
}

/** The currencies whose rate the balances need, so a caller selects exactly what is read. */
export function balanceCurrencies(
  balances: readonly BalanceOnDate[],
  policy: FxConversionPolicy,
): string[] {
  const currencies = new Set<string>();
  for (const balance of balances) {
    const rule = balanceValueRule(balance.sourceId, balance.metric, balance.quantity.unitRef);
    if (rule?.basis !== "stated-balance" || isExactZero(balance.quantity)) continue;
    for (const code of fxCurrenciesFor(balance.quantity.unitRef, PORTFOLIO_VALUE_UNIT, policy))
      currencies.add(code);
  }
  return [...currencies].sort();
}

function isExactZero(quantity: Quantity): boolean {
  return quantity.value.status === "exact" && compareDecimals(quantity.value.value, ZERO) === 0;
}

const SECURITY_REASONS: Record<Exclude<HoldingValueOutcome, "valued">, PortfolioItemReason> = {
  unpriced: "price_unavailable",
  unconverted: "rate_unavailable",
  quantity_unknown: "quantity_unknown",
  snapshot_stale: "snapshot_stale",
  instrument_unresolved: "instrument_unresolved",
  policy_mismatch: "policy_mismatch",
};

function detailOf(holding: Exclude<HoldingValueOnDate, { outcome: "valued" }>): string | null {
  switch (holding.outcome) {
    case "snapshot_stale":
      return null;
    case "instrument_unresolved":
      return holding.status;
    default:
      return holding.reason;
  }
}

type LegIndex = ReadonlyMap<string, Extract<PriceSelection, { status: "selected" }>>;

function legsOf(
  legs: readonly { leg: "price" | "fx"; base: string; quote: string; priceId: string }[],
  selected: LegIndex,
): PortfolioLeg[] {
  return legs.map((leg) => {
    const selection = selected.get(leg.priceId);
    if (selection === undefined) throw new RangeError("leg_price_absent");
    const { price } = selection.candidate;
    return {
      leg: leg.leg,
      base: leg.base,
      quote: leg.quote,
      priceId: leg.priceId,
      amount: price.quoteAmount,
      baseQuantity: price.baseQuantity,
      effectiveTime: price.effectiveTime,
      ageDays: selection.ageDays,
    };
  });
}

function securityItem(
  security: SecurityOnDate,
  holding: HoldingValueOnDate,
  selected: LegIndex,
): PortfolioItem {
  const base = { ...security, kind: "security" as const };
  if (holding.outcome === "valued")
    return {
      ...base,
      outcome: "valued",
      value: holding.value,
      basis: "market-price",
      legs: legsOf(holding.legs, selected),
    };
  return {
    ...base,
    outcome: "not_valued",
    reason: SECURITY_REASONS[holding.outcome],
    detail: detailOf(holding),
  };
}

const accountUnit = (balance: BalanceOnDate): string =>
  JSON.stringify([
    balance.sourceId,
    balance.sourceAccount,
    balance.metric,
    balance.quantity.unitRef,
  ]);

function balanceItem(
  balance: BalanceOnDate,
  repeated: boolean,
  fx: ReadonlyMap<string, PriceSelection>,
  policy: FxConversionPolicy,
  selected: LegIndex,
): PortfolioItem {
  const { metric, providerYenText, ...rest } = balance;
  const rule = balanceValueRule(balance.sourceId, metric, balance.quantity.unitRef);
  const base = { ...rest, kind: rule?.kind ?? ("crypto" as const), code: metric, name: null };
  const refused = (reason: PortfolioItemReason, detail: string | null = null): PortfolioItem => ({
    ...base,
    outcome: "not_valued",
    reason,
    detail,
  });
  if (rule === null) return refused("unit_not_supported", balance.quantity.unitRef);
  if (repeated) return refused("balance_repeated");
  if (balance.ageDays > ASSET_BALANCE_MAX_AGE_DAYS) return refused("snapshot_stale");
  const amount = balance.quantity.value;
  if (amount.status !== "exact")
    return refused("quantity_unknown", `${amount.status}:${amount.reasonCode}`);
  // A negative deposit is a debt; debts are not part of this answer.
  if (compareDecimals(amount.value, ZERO) < 0) return refused("balance_negative");
  if (rule.basis === "provider-yen") {
    const value = providerYen(providerYenText);
    // A holding above zero is not worth exactly nothing: such a figure is no valuation.
    if (value === null || isExactZero(value)) return refused("provider_value_missing");
    return { ...base, outcome: "valued", value, basis: rule.basis, legs: [] };
  }
  const converted = convertToBase(balance.quantity, PORTFOLIO_VALUE_UNIT, fx, policy);
  if (!converted.ok) {
    const reason: ConversionRefusal = converted.reason;
    return refused("rate_unavailable", reason);
  }
  return {
    ...base,
    outcome: "valued",
    value: converted.value,
    basis: rule.basis,
    legs: legsOf(converted.legs, selected),
  };
}

function sumOf(items: readonly PortfolioItem[]): Quantity | null {
  const values = items.flatMap((item) => (item.outcome === "valued" ? [item.value] : []));
  if (values.length === 0) return null;
  const sum = sumQuantities(PORTFOLIO_VALUE_UNIT, values);
  if (!sum.ok) throw new RangeError("total_not_exact");
  return sum.quantity;
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const containerText = (entry: PortfolioContainer): string =>
  JSON.stringify([entry.sourceId, entry.parserName, entry.dataset]);

/**
 * Value the securities and balances of a date in yen and add the valued ones.
 * `input.valuation` must be of exactly `input.securities`, and `prices` and
 * `fx` the selections it was given; a selection an item needs and was not
 * handed is a caller error and throws. The context id is the digest of the
 * valuation's own context, the engine, the balance table, every balance with
 * its capture and outcome, the rates used and the coverage.
 */
export async function valuePortfolioOnDate(input: PortfolioValueInput): Promise<PortfolioValue> {
  if (input.valuation.baseUnit !== PORTFOLIO_VALUE_UNIT) throw new RangeError("base_unit_mismatch");
  const selected = new Map<string, Extract<PriceSelection, { status: "selected" }>>();
  for (const selection of [...input.prices, ...input.fx])
    if (selection.status === "selected") selected.set(selection.candidate.price.id, selection);
  const fx = new Map(input.fx.map((rate) => [rate.key.baseInstrumentRef, rate]));
  if (input.valuation.holdings.length !== input.securities.length)
    throw new RangeError("securities_mismatch");
  const securities = new Map(input.securities.map((security) => [security.ref, security]));

  const items: PortfolioItem[] = input.valuation.holdings.map((holding) => {
    const security = securities.get(holding.holdingRef);
    if (security === undefined) throw new RangeError("securities_mismatch");
    return securityItem(security, holding, selected);
  });

  const rows = new Map<string, number>();
  for (const balance of input.balances)
    rows.set(accountUnit(balance), (rows.get(accountUnit(balance)) ?? 0) + 1);
  let zeroBalances = 0;
  for (const balance of input.balances) {
    const repeated = rows.get(accountUnit(balance))! > 1;
    // Zero of anything is zero yen; one too old to say so still needs its reason.
    if (
      !repeated &&
      balance.ageDays <= ASSET_BALANCE_MAX_AGE_DAYS &&
      isExactZero(balance.quantity)
    ) {
      zeroBalances += 1;
      continue;
    }
    items.push(balanceItem(balance, repeated, fx, input.fxPolicy, selected));
  }
  items.sort(
    (a, b) =>
      byText(a.sourceId, b.sourceId) ||
      byText(a.sourceAccount, b.sourceAccount) ||
      byText(a.code, b.code) ||
      byText(a.quantity.unitRef, b.quantity.unitRef) ||
      byText(a.ref, b.ref),
  );

  const valued = items.filter((item) => item.outcome === "valued").length;
  const sources = [...new Set(items.map((item) => item.sourceId))];
  const coverage: PortfolioValue["coverage"] = {
    excluded: [...PORTFOLIO_VALUE_EXCLUSIONS],
    containersWithoutSnapshot: [...input.containersWithoutSnapshot].sort((a, b) =>
      byText(containerText(a), containerText(b)),
    ),
    staleWithoutItems: [...input.staleWithoutItems].sort(
      (a, b) => byText(containerText(a), containerText(b)) || byText(a.ref, b.ref),
    ),
    balancesNotStated: [...input.balancesNotStated].sort(
      (a, b) => byText(containerText(a), containerText(b)) || byText(a.metric, b.metric),
    ),
    balancesNotUsed: [...input.balancesNotUsed].sort(
      (a, b) => byText(a.sourceId, b.sourceId) || byText(a.metric, b.metric),
    ),
  };
  const manifest = {
    schema: PORTFOLIO_VALUE_SCHEMA,
    engine: PORTFOLIO_VALUE_ENGINE,
    date: input.date,
    valuationContextId: input.valuation.contextId,
    balanceRules: await canonicalDigest(BALANCE_VALUE_RULES),
    fxPolicy: await canonicalDigest(input.fxPolicy),
    // Ids and codes only: no amount is held here.
    items: items.map((item) => ({
      ref: item.ref,
      snapshotRef: item.snapshotRef,
      accountId: item.accountId,
      outcome: item.outcome,
      reason: item.outcome === "valued" ? null : item.reason,
      detail: item.outcome === "valued" ? null : item.detail,
      priceIds: item.outcome === "valued" ? item.legs.map((leg) => leg.priceId) : [],
    })),
    zeroBalances: input.balances
      .filter((balance) => !items.some((item) => item.ref === balance.ref))
      .map((balance) => balance.ref)
      .sort(byText),
    coverage,
  };
  return {
    schemaVersion: PORTFOLIO_VALUE_SCHEMA,
    date: input.date,
    unit: PORTFOLIO_VALUE_UNIT,
    items,
    counts: { valued, notValued: items.length - valued, zeroBalances },
    total: { status: "partial", value: sumOf(items) },
    bySource: sources.map((sourceId) => {
      const own = items.filter((item) => item.sourceId === sourceId);
      const ownValued = own.filter((item) => item.outcome === "valued").length;
      return {
        sourceId,
        value: sumOf(own),
        valued: ownValued,
        notValued: own.length - ownValued,
      };
    }),
    coverage,
    policies: { price: ASSET_PRICE_POLICY.policyId, fx: input.fxPolicy.policyId },
    contextId: await canonicalDigest(manifest),
  };
}
