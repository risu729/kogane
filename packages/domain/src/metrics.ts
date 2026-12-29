// A metric is more than a provider's column name. The registry below moves the
// current classifyBalance / classifyActivity rules into a versioned, typed
// contract without changing them: every entry records the legacy classification
// it was seeded from, and tests compare the two. Unknown metrics resolve to an
// explicit non-additive definition; they are stored, never summed.
import { hasExactKeys, isOneOf, isRecord, isText, isTextOrNull } from "./guards.ts";
import { validTemporalValue, type TemporalValue } from "./time.ts";
import {
  exactQuantity,
  multiplyByRatio,
  validExactDecimal,
  type ExactDecimal,
  type Quantity,
  type QuantityResult,
  type Rounding,
} from "./values.ts";

export const METRIC_REGISTRY_RELEASE = "metric-registry-v3";

export const MEASUREMENT_KINDS = [
  "stock",
  "flow",
  "obligation",
  "capacity",
  "price",
  "valuation",
  "period-total",
  "qualification",
] as const;
export type MeasurementKind = (typeof MEASUREMENT_KINDS)[number];
export const SUBJECT_KINDS = [
  "account",
  "product",
  "pocket",
  "position",
  "instrument",
  "statement",
  "program",
  "connection",
  "unknown",
] as const;
export type SubjectKind = (typeof SUBJECT_KINDS)[number];
export const UNIT_DIMENSIONS = ["currency", "quantity", "reward", "ratio", "unknown"] as const;
export type UnitDimension = (typeof UNIT_DIMENSIONS)[number];
export const SIGN_MEANINGS = [
  "provider-sign",
  "asset-positive",
  "liability-positive",
  "unsigned",
  "unknown",
] as const;
export type SignMeaning = (typeof SIGN_MEANINGS)[number];
export const TIME_BASES = [
  "point-in-time",
  "event-reported",
  "period",
  "statement-month",
  "previous-calendar-month",
  "unknown",
] as const;
export type MetricTimeBasis = (typeof TIME_BASES)[number];
export const AGGREGATION_RULES = [
  "sum-disjoint",
  "select-one",
  "non-additive",
  "domain-specific",
] as const;
export type AggregationRule = (typeof AGGREGATION_RULES)[number];
export const SOURCE_AUTHORITIES = ["provider-reported", "derived", "unknown"] as const;
export type SourceAuthority = (typeof SOURCE_AUTHORITIES)[number];
export const CLAIM_FAMILIES = ["balance", "transaction", "position", "valuation"] as const;
export type ClaimFamily = (typeof CLAIM_FAMILIES)[number];

/** Legacy classification a registry entry was seeded from; compared against the PoC rules in tests. */
export interface LegacyBalanceSemantic {
  kind: "asset" | "liability" | "statement" | "aggregate" | "period_total" | "other";
  measurementKind:
    | "balance"
    | "aggregate_balance"
    | "period_total"
    | "statement_amount"
    | "capacity"
    | "unknown";
  assetClass: "cash" | "prepaid" | "reward" | "mixed" | "unknown";
  timeBasis:
    | "reported_snapshot"
    | "event_report"
    | "previous_calendar_month"
    | "statement_month"
    | "unknown";
}
export interface LegacyActivitySemantic {
  kind: "cash_movement" | "card_activity" | "statement_item" | "trade" | "notification" | "unknown";
}

export interface ProviderMetric {
  family: ClaimFamily;
  sourceId: string;
  parserName: string | null;
  metric: string | null;
}

export interface MetricDefinition {
  metricId: string;
  providerMetric: ProviderMetric | null;
  measurementKind: MeasurementKind;
  subjectKind: SubjectKind;
  unitDimension: UnitDimension;
  signMeaning: SignMeaning;
  timeBasis: MetricTimeBasis;
  aggregationRule: AggregationRule;
  /** Measures sharing a group describe overlapping sets (total vs breakdown, statement vs line). */
  overlapGroup: string | null;
  sourceAuthority: SourceAuthority;
  definitionRelease: string;
  /** Kept false for every entry, exactly as today; adoption decides eligibility, not the metric. */
  netAssetEligible: false;
  legacyBalance: LegacyBalanceSemantic | null;
  legacyActivity: LegacyActivitySemantic | null;
}

export interface MetricLookup {
  family: ClaimFamily;
  sourceId: string;
  parserName: string | null;
  metric: string | null;
  sourceAccount: string | null;
  /** `extra._kogane.amountBasis` for transaction rows, when the parser records one. */
  amountBasis: string | null;
}

interface Selector {
  family: ClaimFamily;
  sourceId: string;
  parserName: string;
  metrics?: readonly string[];
  sourceAccountEquals?: string;
  sourceAccountPrefix?: string;
  amountBasis?: string;
}

interface RegistryEntry {
  selectors: readonly Selector[];
  definition: MetricDefinition;
}

type Shape = Omit<
  MetricDefinition,
  "providerMetric" | "definitionRelease" | "netAssetEligible" | "legacyBalance" | "legacyActivity"
> & {
  legacyBalance?: LegacyBalanceSemantic;
  legacyActivity?: LegacyActivitySemantic;
};

const LEGACY_UNKNOWN: LegacyBalanceSemantic = {
  kind: "other",
  measurementKind: "unknown",
  assetClass: "unknown",
  timeBasis: "unknown",
};
const LEGACY_DEPOSIT: LegacyBalanceSemantic = {
  kind: "asset",
  measurementKind: "balance",
  assetClass: "cash",
  timeBasis: "reported_snapshot",
};
const LEGACY_CAPACITY: LegacyBalanceSemantic = {
  ...LEGACY_UNKNOWN,
  measurementKind: "capacity",
};

function entry(selectors: readonly Selector[], shape: Shape): RegistryEntry {
  const first = selectors[0]!;
  const metrics = first.metrics ?? null;
  return {
    selectors,
    definition: {
      metricId: shape.metricId,
      providerMetric: {
        family: first.family,
        sourceId: first.sourceId,
        parserName: first.parserName,
        metric: metrics && metrics.length === 1 ? metrics[0]! : null,
      },
      measurementKind: shape.measurementKind,
      subjectKind: shape.subjectKind,
      unitDimension: shape.unitDimension,
      signMeaning: shape.signMeaning,
      timeBasis: shape.timeBasis,
      aggregationRule: shape.aggregationRule,
      overlapGroup: shape.overlapGroup,
      sourceAuthority: shape.sourceAuthority,
      definitionRelease: METRIC_REGISTRY_RELEASE,
      netAssetEligible: false,
      legacyBalance: shape.legacyBalance ?? null,
      legacyActivity: shape.legacyActivity ?? null,
    },
  };
}

const balance = (sourceId: string, parserName: string, metrics: readonly string[]): Selector => ({
  family: "balance",
  sourceId,
  parserName,
  metrics,
});
// These bank provider measures are valuation observations. The balance selector
// retains the shared legacy classifier parity without reclassifying transactions.
const prestiaValuation = (metrics: readonly string[]): Selector[] => [
  { ...balance("prestia", "prestia-bank-balances", metrics), family: "valuation" },
  balance("prestia", "prestia-bank-balances", metrics),
];
const transaction = (sourceId: string, parserName: string, amountBasis?: string): Selector => ({
  family: "transaction",
  sourceId,
  parserName,
  ...(amountBasis === undefined ? {} : { amountBasis }),
});

/** Explicit definition for anything the registry does not know: kept, displayed, never summed. */
export const UNKNOWN_METRIC: MetricDefinition = {
  metricId: "unknown",
  providerMetric: null,
  measurementKind: "stock",
  subjectKind: "unknown",
  unitDimension: "unknown",
  signMeaning: "unknown",
  timeBasis: "unknown",
  aggregationRule: "non-additive",
  overlapGroup: null,
  sourceAuthority: "unknown",
  definitionRelease: METRIC_REGISTRY_RELEASE,
  netAssetEligible: false,
  legacyBalance: LEGACY_UNKNOWN,
  legacyActivity: { kind: "unknown" },
};

// Order matters and mirrors the branch order of classifyBalance / classifyActivity.
export const METRIC_REGISTRY: readonly RegistryEntry[] = [
  entry([balance("jal", "jal-mileage-bank-miles-balance", ["displayed_jmb_valid_miles"])], {
    metricId: "jmb.displayed-valid-miles",
    measurementKind: "stock",
    subjectKind: "program",
    unitDimension: "reward",
    signMeaning: "unsigned",
    timeBasis: "point-in-time",
    aggregationRule: "non-additive",
    overlapGroup: "jal-mileage-bank:member:miles",
    sourceAuthority: "provider-reported",
    legacyBalance: {
      kind: "asset",
      measurementKind: "balance",
      assetClass: "reward",
      timeBasis: "reported_snapshot",
    },
  }),
  entry([balance("mercari-family", "merpay-points-balance", ["displayed_merpay_points"])], {
    metricId: "merpay.displayed-points",
    measurementKind: "stock",
    subjectKind: "program",
    unitDimension: "reward",
    signMeaning: "unsigned",
    timeBasis: "point-in-time",
    aggregationRule: "non-additive",
    overlapGroup: "merpay:member:points",
    sourceAuthority: "provider-reported",
    legacyBalance: {
      kind: "asset",
      measurementKind: "balance",
      assetClass: "reward",
      timeBasis: "reported_snapshot",
    },
  }),
  entry([transaction("mercari-family", "mercari-sales-history")], {
    metricId: "mercari.reported-sale-profit",
    measurementKind: "flow",
    subjectKind: "account",
    unitDimension: "currency",
    signMeaning: "unsigned",
    timeBasis: "event-reported",
    aggregationRule: "non-additive",
    overlapGroup: "mercari:member:sales",
    sourceAuthority: "provider-reported",
    legacyActivity: { kind: "unknown" },
  }),
  // Only the first amount is held. Pending adjudication can still fail.
  entry([balance("moppy", "moppy-balance", ["displayed_moppy_held"])], {
    metricId: "moppy.displayed-held",
    measurementKind: "stock",
    subjectKind: "program",
    unitDimension: "reward",
    signMeaning: "unsigned",
    timeBasis: "point-in-time",
    aggregationRule: "non-additive",
    overlapGroup: "moppy:member",
    sourceAuthority: "provider-reported",
    legacyBalance: {
      kind: "asset",
      measurementKind: "balance",
      assetClass: "reward",
      timeBasis: "reported_snapshot",
    },
  }),
  // "qualification" is the closest kind: the quantity may still be refused,
  // so it is neither a stock nor a flow.
  entry([balance("moppy", "moppy-balance", ["displayed_moppy_pending"])], {
    metricId: "moppy.displayed-pending",
    measurementKind: "qualification",
    subjectKind: "program",
    unitDimension: "reward",
    signMeaning: "unsigned",
    timeBasis: "point-in-time",
    aggregationRule: "non-additive",
    overlapGroup: "moppy:member",
    sourceAuthority: "provider-reported",
    legacyBalance: {
      kind: "other",
      measurementKind: "unknown",
      assetClass: "unknown",
      timeBasis: "reported_snapshot",
    },
  }),
  // The two displayed totals corroborate one PontaWeb balance.
  entry([balance("ponta", "ponta-balance", ["displayed_ponta_points"])], {
    metricId: "ponta.displayed-points",
    measurementKind: "stock",
    subjectKind: "program",
    unitDimension: "reward",
    signMeaning: "unsigned",
    timeBasis: "point-in-time",
    aggregationRule: "non-additive",
    overlapGroup: "ponta:member",
    sourceAuthority: "provider-reported",
    legacyBalance: {
      kind: "asset",
      measurementKind: "balance",
      assetClass: "reward",
      timeBasis: "reported_snapshot",
    },
  }),
  // Subtotals and dated rows overlap with one displayed total.
  ...(["total", "basic", "limited"] as const).map((slot) =>
    entry([balance("wester", "wester-points-balance", ["displayed_wester_" + slot])], {
      metricId: "wester.displayed-" + slot,
      measurementKind: "stock",
      subjectKind: "program",
      unitDimension: "reward",
      signMeaning: "unsigned",
      timeBasis: "point-in-time",
      aggregationRule: "non-additive",
      overlapGroup: "wester:member:points",
      sourceAuthority: "provider-reported",
      legacyBalance: {
        kind: "asset",
        measurementKind: "balance",
        assetClass: "reward",
        timeBasis: "reported_snapshot",
      },
    }),
  ),
  // Both parts are inside the one displayed total of the member (ADR 0153).
  ...(["total", "basic", "limited"] as const).map((slot) =>
    entry([balance("smart-ex", "smart-ex-points-balance", ["displayed_ex_point_" + slot])], {
      metricId: "smart-ex.displayed-points-" + slot,
      measurementKind: "stock",
      subjectKind: "program",
      unitDimension: "reward",
      signMeaning: "unsigned",
      timeBasis: "point-in-time",
      aggregationRule: "non-additive",
      overlapGroup: "smart-ex:member:points",
      sourceAuthority: "provider-reported",
      legacyBalance: {
        kind: "asset",
        measurementKind: "balance",
        assetClass: "reward",
        timeBasis: "reported_snapshot",
      },
    }),
  ),
  // The rows add up to the change of the balance, which is read on its own.
  entry([transaction("jal", "jal-mileage-bank-miles-activity")], {
    metricId: "jmb.miles-activity",
    measurementKind: "flow",
    subjectKind: "program",
    unitDimension: "reward",
    signMeaning: "provider-sign",
    timeBasis: "event-reported",
    aggregationRule: "non-additive",
    overlapGroup: "jal-mileage-bank:member:miles",
    sourceAuthority: "provider-reported",
    legacyActivity: { kind: "unknown" },
  }),
  entry([transaction("wester", "wester-points-history")], {
    metricId: "wester.points-activity",
    measurementKind: "flow",
    subjectKind: "program",
    unitDimension: "reward",
    signMeaning: "provider-sign",
    timeBasis: "event-reported",
    aggregationRule: "non-additive",
    overlapGroup: "wester:member:points",
    sourceAuthority: "provider-reported",
    legacyActivity: { kind: "unknown" },
  }),
  entry([transaction("smart-ex", "smart-ex-points-history")], {
    metricId: "smart-ex.points-activity",
    measurementKind: "flow",
    subjectKind: "program",
    unitDimension: "reward",
    signMeaning: "provider-sign",
    timeBasis: "event-reported",
    aggregationRule: "non-additive",
    overlapGroup: "smart-ex:member:points",
    sourceAuthority: "provider-reported",
    legacyActivity: { kind: "unknown" },
  }),
  // The same money is on the statement of the card that paid.
  entry([transaction("smart-ex", "smart-ex-usage-history")], {
    metricId: "smart-ex.reported-purchases",
    measurementKind: "flow",
    subjectKind: "account",
    unitDimension: "currency",
    signMeaning: "provider-sign",
    timeBasis: "event-reported",
    aggregationRule: "non-additive",
    overlapGroup: "smart-ex:member:usage",
    sourceAuthority: "provider-reported",
    legacyActivity: { kind: "unknown" },
  }),
  // The online membership can include store activity after linkage.
  entry([balance("yodobashi", "yodobashi-balance", ["displayed_yodobashi_gold_points"])], {
    metricId: "yodobashi.displayed-gold-points",
    measurementKind: "stock",
    subjectKind: "program",
    unitDimension: "reward",
    signMeaning: "unsigned",
    timeBasis: "point-in-time",
    aggregationRule: "non-additive",
    overlapGroup: "yodobashi:member",
    sourceAuthority: "provider-reported",
    legacyBalance: {
      kind: "asset",
      measurementKind: "balance",
      assetClass: "reward",
      timeBasis: "reported_snapshot",
    },
  }),
  // All three d POINT measures describe one membership (ADR 0143).
  ...(
    ["displayed_d_point_total", "displayed_d_point_limited", "derived_d_point_regular"] as const
  ).map((metric) =>
    entry([balance("d-point", "d-point-balance", [metric])], {
      metricId: "d-point." + metric,
      measurementKind: "stock",
      subjectKind: "program",
      unitDimension: "reward",
      signMeaning: "unsigned",
      timeBasis: "point-in-time",
      aggregationRule: "non-additive",
      overlapGroup: "d-point:member",
      sourceAuthority: metric === "derived_d_point_regular" ? "derived" : "provider-reported",
      legacyBalance: {
        kind: "asset",
        measurementKind: "balance",
        assetClass: "reward",
        timeBasis: "reported_snapshot",
      },
    }),
  ),
  entry([transaction("d-point", "d-point-history")], {
    metricId: "d-point.activity",
    measurementKind: "flow",
    subjectKind: "program",
    unitDimension: "reward",
    signMeaning: "provider-sign",
    timeBasis: "event-reported",
    aggregationRule: "non-additive",
    overlapGroup: "d-point:member",
    sourceAuthority: "provider-reported",
    legacyActivity: { kind: "unknown" },
  }),
  // My Digital Connect exposes two distinct bill states and an exchangeable amount (ADR 0148).
  ...(["confirmed", "provisional"] as const).map((slot) =>
    entry(
      [balance("mufg-card", "mufg-card-billing-overview", ["displayed_" + slot + "_payment_yen"])],
      {
        metricId: "mufg-card." + slot + "-payment-inquiry",
        measurementKind: "obligation",
        subjectKind: "statement",
        unitDimension: "currency",
        signMeaning: "provider-sign",
        timeBasis: "point-in-time",
        aggregationRule: "non-additive",
        overlapGroup: "mufg-card:card",
        sourceAuthority: "provider-reported",
        legacyBalance: {
          kind: "statement",
          measurementKind: "statement_amount",
          assetClass: "unknown",
          timeBasis: "reported_snapshot",
        },
      },
    ),
  ),
  entry([balance("mufg-card", "mufg-card-billing-overview", ["displayed_exchangeable_points"])], {
    metricId: "mufg-card.displayed-points",
    measurementKind: "stock",
    subjectKind: "program",
    unitDimension: "reward",
    signMeaning: "provider-sign",
    timeBasis: "point-in-time",
    aggregationRule: "non-additive",
    overlapGroup: "mufg-card:points",
    sourceAuthority: "provider-reported",
    legacyBalance: {
      kind: "asset",
      measurementKind: "balance",
      assetClass: "reward",
      timeBasis: "reported_snapshot",
    },
  }),

  // A month's unconfirmed lines are the confirmed ones of a later day.
  ...(["confirmed", "unconfirmed"] as const).map((state) =>
    entry([transaction("mufg-card", "mufg-card-" + state + "-usage")], {
      metricId: "mufg-card." + state + "-usage",
      measurementKind: "flow",
      subjectKind: "account",
      unitDimension: "currency",
      signMeaning: "provider-sign",
      timeBasis: "event-reported",
      aggregationRule: "non-additive",
      overlapGroup: "mufg-card:card",
      sourceAuthority: "provider-reported",
      legacyActivity: { kind: "card_activity" },
    }),
  ),
  // EPOS screens overlap. Each amount retains its own unit and role (ADR 0141).
  ...(["current", "next"] as const).map((slot) =>
    entry([balance("epos", "epos-payments", ["displayed_" + slot + "_payment_yen"])], {
      metricId: "epos." + slot + "-payment-inquiry",
      measurementKind: "obligation",
      subjectKind: "statement",
      unitDimension: "currency",
      signMeaning: "provider-sign",
      timeBasis: "point-in-time",
      aggregationRule: "non-additive",
      overlapGroup: "epos:card",
      sourceAuthority: "provider-reported",
      legacyBalance: {
        kind: "statement",
        measurementKind: "statement_amount",
        assetClass: "unknown",
        timeBasis: "reported_snapshot",
      },
    }),
  ),
  entry([balance("epos", "epos-points", ["displayed_epos_point_total"])], {
    metricId: "epos.displayed-points",
    measurementKind: "stock",
    subjectKind: "program",
    unitDimension: "reward",
    signMeaning: "provider-sign",
    timeBasis: "point-in-time",
    aggregationRule: "non-additive",
    overlapGroup: "epos:points",
    sourceAuthority: "provider-reported",
    legacyBalance: {
      kind: "asset",
      measurementKind: "balance",
      assetClass: "reward",
      timeBasis: "reported_snapshot",
    },
  }),
  entry([balance("epos", "epos-prepaid-balance", ["displayed_epos_prepaid_balance"])], {
    metricId: "epos.displayed-prepaid",
    measurementKind: "stock",
    subjectKind: "account",
    unitDimension: "currency",
    signMeaning: "provider-sign",
    timeBasis: "point-in-time",
    aggregationRule: "non-additive",
    overlapGroup: "epos:prepaid",
    sourceAuthority: "provider-reported",
    legacyBalance: {
      kind: "asset",
      measurementKind: "balance",
      assetClass: "prepaid",
      timeBasis: "reported_snapshot",
    },
  }),
  ...(["monthly-usage", "payment-history"] as const).map((view) =>
    entry([transaction("epos", "epos-" + view)], {
      metricId: "epos." + view,
      measurementKind: "flow",
      subjectKind: "account",
      unitDimension: "currency",
      signMeaning: "provider-sign",
      timeBasis: "event-reported",
      aggregationRule: "non-additive",
      overlapGroup: "epos:card",
      sourceAuthority: "provider-reported",
      legacyActivity: { kind: "card_activity" },
    }),
  ),
  ...(["earned", "used", "expired"] as const).map((kind) =>
    entry([balance("myjcb", "myjcb-jpoint-history", [`jpoint_acquisition_${kind}`])], {
      metricId: `jpoint.monthly-${kind}`,
      measurementKind: "period-total",
      subjectKind: "program",
      unitDimension: "reward",
      signMeaning: "provider-sign",
      timeBasis: "period",
      aggregationRule: "non-additive",
      overlapGroup: "myjcb:jpoint-period-activity",
      sourceAuthority: "provider-reported",
      legacyBalance: {
        kind: "period_total",
        measurementKind: "period_total",
        assetClass: "reward",
        timeBasis: "unknown",
      },
    }),
  ),
  ...(["common", "site-limited"] as const).map((bucket) =>
    entry(
      [
        balance("recruit-point", "recruit-point-balances", [
          bucket === "common" ? "displayed_recruit_points" : "displayed_site_limited_points",
        ]),
      ],
      {
        metricId: "recruit-point." + bucket,
        measurementKind: "stock",
        subjectKind: "pocket",
        unitDimension: "reward",
        signMeaning: "provider-sign",
        timeBasis: "point-in-time",
        aggregationRule: "non-additive",
        overlapGroup: "recruit-point:member",
        sourceAuthority: "provider-reported",
        legacyBalance: {
          kind: "asset",
          measurementKind: "balance",
          assetClass: "reward",
          timeBasis: "reported_snapshot",
        },
      },
    ),
  ),
  entry([balance("myjcb", "myjcb-jpoint-history", ["jpoint_acquisition_remaining"])], {
    metricId: "jpoint.acquisition-balance",
    measurementKind: "stock",
    subjectKind: "pocket",
    unitDimension: "reward",
    signMeaning: "asset-positive",
    timeBasis: "point-in-time",
    aggregationRule: "non-additive",
    overlapGroup: "myjcb:jpoint-total-vs-acquisition",
    sourceAuthority: "provider-reported",
    legacyBalance: {
      kind: "asset",
      measurementKind: "balance",
      assetClass: "reward",
      timeBasis: "reported_snapshot",
    },
  }),
  ...(
    [
      "income_gross",
      "income_tax",
      "income_income_tax",
      "income_resident_tax",
      "income_net",
    ] as const
  ).map((metric) =>
    entry(
      [
        {
          family: "valuation",
          sourceId: "sbi-securities",
          parserName: "sbi-income-payments",
          metrics: [metric],
        },
      ],
      {
        metricId: `sbi-securities.${metric}`,
        measurementKind: "flow",
        subjectKind: "product",
        unitDimension: "currency",
        signMeaning: "provider-sign",
        timeBasis: "event-reported",
        aggregationRule: "non-additive",
        overlapGroup: "sbi-securities:income-and-cash",
        sourceAuthority: "provider-reported",
      },
    ),
  ),
  ...(
    [
      "sale_proceeds",
      "realised_gain_before_tax",
      "sale_unit_price",
      "average_acquisition_unit_cost",
    ] as const
  ).map((metric) =>
    entry(
      [
        {
          family: "valuation",
          sourceId: "sbi-securities",
          parserName: "sbi-realised-gains",
          metrics: [metric],
        },
      ],
      {
        metricId: `sbi-securities.${metric}`,
        measurementKind:
          metric === "sale_unit_price" || metric === "average_acquisition_unit_cost"
            ? "price"
            : "flow",
        subjectKind: "product",
        unitDimension: "currency",
        signMeaning: "provider-sign",
        timeBasis: "event-reported",
        aggregationRule: "non-additive",
        overlapGroup: "sbi-securities:gains-and-trades",
        sourceAuthority: "provider-reported",
      },
    ),
  ),
  ...(["overall", "card", "revolving", "installment_twice_bonus"] as const).flatMap((scope) =>
    (["limit", "outstanding", "available"] as const).map((measure) =>
      entry(
        [balance("vpass", "vpass-credit-snapshot", [`reported_${scope}_${measure}_thousand_yen`])],
        {
          metricId: `vpass.reported-${scope}-${measure}-thousand-yen`,
          measurementKind: measure === "outstanding" ? "stock" : "capacity",
          subjectKind: scope === "overall" ? "connection" : "account",
          unitDimension: "currency",
          signMeaning: "provider-sign",
          timeBasis: "point-in-time",
          aggregationRule: "non-additive",
          overlapGroup: "vpass:shared-card-credit",
          sourceAuthority: "provider-reported",
          legacyBalance:
            measure === "outstanding"
              ? { ...LEGACY_UNKNOWN, measurementKind: "balance", timeBasis: "reported_snapshot" }
              : LEGACY_CAPACITY,
        },
      ),
    ),
  ),
  entry([balance("vpass", "vpass-benefit-progress", ["reported_benefit_spending_yen"])], {
    metricId: "vpass.reported-benefit-spending-yen",
    measurementKind: "period-total",
    subjectKind: "account",
    unitDimension: "currency",
    signMeaning: "unsigned",
    timeBasis: "period",
    aggregationRule: "non-additive",
    overlapGroup: "vpass:benefit-progress",
    sourceAuthority: "provider-reported",
    legacyBalance: {
      kind: "period_total",
      measurementKind: "period_total",
      assetClass: "unknown",
      timeBasis: "unknown",
    },
  }),
  ...(["outstanding", "repayment"] as const).map((measure) =>
    entry([balance("vpass", "vpass-credit-snapshot", [`reported_revolving_${measure}_yen`])], {
      metricId: `vpass.reported-revolving-${measure}-yen`,
      measurementKind: measure === "outstanding" ? "stock" : "obligation",
      subjectKind: "account",
      unitDimension: "currency",
      signMeaning: "provider-sign",
      timeBasis: "point-in-time",
      aggregationRule: "non-additive",
      overlapGroup: "vpass:shared-card-credit",
      sourceAuthority: "provider-reported",
      legacyBalance:
        measure === "outstanding"
          ? { ...LEGACY_UNKNOWN, measurementKind: "balance", timeBasis: "reported_snapshot" }
          : LEGACY_UNKNOWN,
    }),
  ),
  ...(
    [
      [
        "reported_account_value_jpy",
        "moneyforward.reported-account-value",
        "valuation",
        "currency",
      ],
      ["reported_point_quantity", "moneyforward.reported-point-quantity", "stock", "reward"],
      ["reported_point_value_jpy", "moneyforward.reported-point-value", "valuation", "currency"],
    ] as const
  ).map(([metric, metricId, measurementKind, unitDimension]) =>
    entry([balance("moneyforward-me", "moneyforward-detail-balances", [metric])], {
      metricId,
      measurementKind,
      subjectKind: "connection",
      unitDimension,
      signMeaning: "provider-sign",
      timeBasis: "point-in-time",
      aggregationRule: "non-additive",
      overlapGroup: "moneyforward:reported-detail-values",
      sourceAuthority: "provider-reported",
      legacyBalance: LEGACY_UNKNOWN,
    }),
  ),
  entry([balance("prestia", "prestia-bank-balances", ["available_balance"])], {
    metricId: "prestia.available-balance",
    measurementKind: "capacity",
    subjectKind: "account",
    unitDimension: "currency",
    signMeaning: "unsigned",
    timeBasis: "point-in-time",
    aggregationRule: "non-additive",
    overlapGroup: "prestia:native-vs-provider-total",
    sourceAuthority: "provider-reported",
    legacyBalance: LEGACY_CAPACITY,
  }),
  entry([balance("prestia", "prestia-bank-balances", ["term_deposit_principal"])], {
    metricId: "prestia.term-deposit-principal",
    measurementKind: "stock",
    subjectKind: "account",
    unitDimension: "currency",
    signMeaning: "asset-positive",
    timeBasis: "point-in-time",
    aggregationRule: "non-additive",
    overlapGroup: "prestia:native-vs-provider-total",
    sourceAuthority: "provider-reported",
    legacyBalance: LEGACY_DEPOSIT,
  }),
  entry([...prestiaValuation(["provider_yen_equivalent"])], {
    metricId: "prestia.provider-yen-equivalent",
    measurementKind: "valuation",
    subjectKind: "connection",
    unitDimension: "currency",
    signMeaning: "provider-sign",
    timeBasis: "point-in-time",
    aggregationRule: "non-additive",
    overlapGroup: "prestia:native-vs-provider-total",
    sourceAuthority: "provider-reported",
    legacyBalance: {
      kind: "aggregate",
      measurementKind: "aggregate_balance",
      assetClass: "mixed",
      timeBasis: "reported_snapshot",
    },
  }),
  entry([...prestiaValuation(["provider_balance_group_total"])], {
    metricId: "prestia.provider-balance-group-total",
    measurementKind: "valuation",
    subjectKind: "connection",
    unitDimension: "currency",
    signMeaning: "provider-sign",
    timeBasis: "point-in-time",
    aggregationRule: "non-additive",
    overlapGroup: "prestia:native-vs-provider-total",
    sourceAuthority: "provider-reported",
    legacyBalance: {
      kind: "aggregate",
      measurementKind: "aggregate_balance",
      assetClass: "mixed",
      timeBasis: "reported_snapshot",
    },
  }),
  entry([...prestiaValuation(["provider_monthly_average_total_relationship_balance"])], {
    metricId: "prestia.monthly-average-total-relationship",
    measurementKind: "qualification",
    subjectKind: "program",
    unitDimension: "currency",
    signMeaning: "provider-sign",
    timeBasis: "period",
    aggregationRule: "non-additive",
    overlapGroup: "prestia:relationship-monthly-average",
    sourceAuthority: "provider-reported",
    legacyBalance: LEGACY_UNKNOWN,
  }),
  entry([...prestiaValuation(["provider_monthly_average_foreign_currency_balance"])], {
    metricId: "prestia.monthly-average-foreign-currency",
    measurementKind: "qualification",
    subjectKind: "program",
    unitDimension: "currency",
    signMeaning: "provider-sign",
    timeBasis: "period",
    aggregationRule: "non-additive",
    overlapGroup: "prestia:relationship-monthly-average",
    sourceAuthority: "provider-reported",
    legacyBalance: LEGACY_UNKNOWN,
  }),
  entry([...prestiaValuation(["provider_monthly_average_liquid_deposit_balance"])], {
    metricId: "prestia.monthly-average-liquid-deposit",
    measurementKind: "qualification",
    subjectKind: "program",
    unitDimension: "currency",
    signMeaning: "provider-sign",
    timeBasis: "period",
    aggregationRule: "non-additive",
    overlapGroup: "prestia:relationship-monthly-average",
    sourceAuthority: "provider-reported",
    legacyBalance: LEGACY_UNKNOWN,
  }),
  entry(
    [balance("myjcb", "myjcb-credit-past-month-balances", ["credit_statement_payment_amount"])],
    {
      metricId: "card.statement-payment-amount",
      measurementKind: "period-total",
      subjectKind: "statement",
      unitDimension: "currency",
      signMeaning: "provider-sign",
      timeBasis: "statement-month",
      aggregationRule: "non-additive",
      overlapGroup: "myjcb:statement",
      sourceAuthority: "provider-reported",
      legacyBalance: {
        kind: "statement",
        measurementKind: "statement_amount",
        assetClass: "unknown",
        timeBasis: "statement_month",
      },
    },
  ),
  entry([balance("sony-bank", "sony-bank-gross-balance", ["gross_asset_balance"])], {
    metricId: "bank.gross-asset-aggregate",
    measurementKind: "stock",
    subjectKind: "connection",
    unitDimension: "currency",
    signMeaning: "asset-positive",
    timeBasis: "point-in-time",
    aggregationRule: "non-additive",
    overlapGroup: "sony-bank:gross-vs-product",
    sourceAuthority: "provider-reported",
    legacyBalance: {
      kind: "aggregate",
      measurementKind: "aggregate_balance",
      assetClass: "unknown",
      timeBasis: "unknown",
    },
  }),
  entry([balance("sony-bank", "sony-bank-gross-balance", ["gross_loan_balance"])], {
    metricId: "bank.gross-loan-aggregate",
    measurementKind: "stock",
    subjectKind: "connection",
    unitDimension: "currency",
    signMeaning: "liability-positive",
    timeBasis: "point-in-time",
    aggregationRule: "non-additive",
    overlapGroup: "sony-bank:gross-vs-product",
    sourceAuthority: "provider-reported",
    legacyBalance: {
      kind: "aggregate",
      measurementKind: "aggregate_balance",
      assetClass: "unknown",
      timeBasis: "unknown",
    },
  }),
  entry([balance("myjcb", "myjcb-jpoint-balance", ["displayed_jpoint_total"])], {
    metricId: "reward.displayed-total-balance",
    measurementKind: "stock",
    subjectKind: "program",
    unitDimension: "reward",
    signMeaning: "provider-sign",
    timeBasis: "point-in-time",
    aggregationRule: "non-additive",
    overlapGroup: "myjcb:jpoint-total-vs-subset",
    sourceAuthority: "provider-reported",
    // The frozen legacy classifier has no J-POINT mapping; typed axes above define it.
    legacyBalance: LEGACY_UNKNOWN,
  }),
  entry([balance("v-point", "v-point-smfg-point", ["displayed_point_balance"])], {
    metricId: "reward.previous-month-earned",
    measurementKind: "period-total",
    subjectKind: "program",
    unitDimension: "reward",
    signMeaning: "provider-sign",
    timeBasis: "previous-calendar-month",
    aggregationRule: "non-additive",
    overlapGroup: null,
    sourceAuthority: "provider-reported",
    legacyBalance: {
      kind: "period_total",
      measurementKind: "period_total",
      assetClass: "reward",
      timeBasis: "previous_calendar_month",
    },
  }),
  entry(
    [
      {
        ...balance("v-point", "v-point-balance-info", ["available_point_bucket"]),
        sourceAccountPrefix: "v-point:store-limited:",
      },
    ],
    {
      metricId: "reward.store-limited-bucket-balance",
      measurementKind: "stock",
      subjectKind: "pocket",
      unitDimension: "reward",
      signMeaning: "asset-positive",
      timeBasis: "point-in-time",
      aggregationRule: "domain-specific",
      overlapGroup: null,
      sourceAuthority: "provider-reported",
      legacyBalance: {
        kind: "asset",
        measurementKind: "balance",
        assetClass: "reward",
        timeBasis: "reported_snapshot",
      },
    },
  ),
  entry([balance("v-point", "v-point-balance-info", ["available_point_bucket"])], {
    metricId: "reward.bucket-balance",
    measurementKind: "stock",
    subjectKind: "pocket",
    unitDimension: "reward",
    signMeaning: "asset-positive",
    timeBasis: "point-in-time",
    aggregationRule: "domain-specific",
    overlapGroup: null,
    sourceAuthority: "provider-reported",
    legacyBalance: {
      kind: "asset",
      measurementKind: "balance",
      assetClass: "reward",
      timeBasis: "reported_snapshot",
    },
  }),
  entry(
    [balance("v-point-pay", "v-point-pay-notification-event", ["prepaid_balance_after_event"])],
    {
      metricId: "prepaid.balance-after-notification",
      measurementKind: "stock",
      subjectKind: "account",
      unitDimension: "currency",
      signMeaning: "asset-positive",
      timeBasis: "event-reported",
      aggregationRule: "select-one",
      overlapGroup: null,
      sourceAuthority: "provider-reported",
      legacyBalance: {
        kind: "asset",
        measurementKind: "balance",
        assetClass: "prepaid",
        timeBasis: "event_report",
      },
    },
  ),
  entry(
    [
      balance("sbi-shinsei-bank", "sbi-shinsei-yen-deposit-account", [
        "yen_deposit_account_balance",
        "yen_deposit_savings_balance",
      ]),
      balance("sbi-shinsei-bank", "sbi-shinsei-top-balances-and-activity", ["account_balance"]),
      balance("smbc-bank", "smbc-direct-balance", ["account_balance"]),
      balance("mizuho-bank", "mizuho-account-list", ["account_balance"]),
      balance("sumishin-sbi-bank", "sumishin-sbi-bank-balance", ["account_balance"]),
    ],
    {
      metricId: "deposit.balance",
      measurementKind: "stock",
      subjectKind: "account",
      unitDimension: "currency",
      signMeaning: "asset-positive",
      timeBasis: "point-in-time",
      aggregationRule: "sum-disjoint",
      overlapGroup: null,
      sourceAuthority: "provider-reported",
      legacyBalance: LEGACY_DEPOSIT,
    },
  ),
  entry([balance("mizuho-bank", "mizuho-account-list", ["available_balance"])], {
    metricId: "deposit.available-balance",
    measurementKind: "capacity",
    subjectKind: "account",
    unitDimension: "currency",
    signMeaning: "unsigned",
    timeBasis: "point-in-time",
    aggregationRule: "non-additive",
    overlapGroup: "mizuho-bank:deposit-vs-available",
    sourceAuthority: "provider-reported",
    legacyBalance: LEGACY_CAPACITY,
  }),
  entry(
    [
      balance("sbi-shinsei-bank", "sbi-shinsei-top-balances-and-activity", [
        "activity_current_balance",
      ]),
      balance("sony-bank", "sony-bank-history-json", ["available_after_transaction"]),
      balance("sony-bank", "sony-bank-history-csv", ["available_after_transaction"]),
    ],
    {
      metricId: "deposit.balance-after-transaction",
      measurementKind: "stock",
      subjectKind: "account",
      unitDimension: "currency",
      signMeaning: "asset-positive",
      timeBasis: "event-reported",
      aggregationRule: "select-one",
      overlapGroup: null,
      sourceAuthority: "provider-reported",
      legacyBalance: LEGACY_DEPOSIT,
    },
  ),
  entry(
    [
      {
        ...balance("mobile-suica", "mobile-suica-sf-history", ["sf_balance_after_transaction"]),
        sourceAccountEquals: "mobile-suica:sf",
      },
    ],
    {
      metricId: "prepaid.sf-balance-after-transaction",
      measurementKind: "stock",
      subjectKind: "account",
      unitDimension: "currency",
      signMeaning: "asset-positive",
      timeBasis: "event-reported",
      aggregationRule: "select-one",
      overlapGroup: null,
      sourceAuthority: "provider-reported",
      legacyBalance: {
        kind: "asset",
        measurementKind: "balance",
        assetClass: "prepaid",
        timeBasis: "event_report",
      },
    },
  ),
  entry([balance("sbi-vc-trade", "sbi-vc-cash-balances", ["cash_balance"])], {
    metricId: "exchange.cash-balance",
    measurementKind: "stock",
    subjectKind: "account",
    unitDimension: "currency",
    signMeaning: "asset-positive",
    timeBasis: "point-in-time",
    aggregationRule: "sum-disjoint",
    overlapGroup: null,
    sourceAuthority: "provider-reported",
    legacyBalance: LEGACY_DEPOSIT,
  }),
  entry([balance("sbi-vc-trade", "sbi-vc-cashflows", ["cash_balance_after_cashflow"])], {
    metricId: "exchange.cash-balance-after-cashflow",
    measurementKind: "stock",
    subjectKind: "account",
    unitDimension: "currency",
    signMeaning: "asset-positive",
    timeBasis: "event-reported",
    aggregationRule: "select-one",
    overlapGroup: null,
    sourceAuthority: "provider-reported",
    legacyBalance: LEGACY_DEPOSIT,
  }),
  entry([balance("sbi-securities", "sbi-foreign-cash-balances", ["keep_cash"])], {
    metricId: "broker.foreign-cash-deposit",
    measurementKind: "stock",
    subjectKind: "account",
    unitDimension: "currency",
    signMeaning: "asset-positive",
    timeBasis: "point-in-time",
    aggregationRule: "sum-disjoint",
    overlapGroup: null,
    sourceAuthority: "provider-reported",
    legacyBalance: LEGACY_DEPOSIT,
  }),
  // SBI states these beside each other and they can differ, so each is a metric
  // of its own (#446). What sets the second apart from the first is unverified.
  ...(
    [
      ["buy_possible_amount", "broker.buying-power"],
      ["remaining_buy_possible_amount", "broker.remaining-buying-power"],
      ["transfer_possible_amount", "broker.transferable-amount"],
    ] as const
  ).map(([metric, metricId]) =>
    entry([balance("sbi-securities", "sbi-foreign-cash-balances", [metric])], {
      metricId,
      measurementKind: "capacity",
      subjectKind: "account",
      unitDimension: "currency",
      signMeaning: "unsigned",
      timeBasis: "point-in-time",
      aggregationRule: "non-additive",
      overlapGroup: "sbi-securities:foreign-cash-vs-capacity",
      sourceAuthority: "provider-reported",
      legacyBalance: LEGACY_CAPACITY,
    }),
  ),
  entry([balance("sbi-vc-trade", "sbi-vc-account-margin", ["withdrawal_limit"])], {
    metricId: "exchange.withdrawal-limit",
    measurementKind: "capacity",
    subjectKind: "account",
    unitDimension: "currency",
    signMeaning: "unsigned",
    timeBasis: "point-in-time",
    aggregationRule: "non-additive",
    overlapGroup: "sbi-vc-trade:cash-vs-capacity",
    sourceAuthority: "provider-reported",
    legacyBalance: LEGACY_CAPACITY,
  }),
  entry([transaction("myjcb", "myjcb-credit-ledger", "current-statement-payment")], {
    metricId: "card.statement-line-payment",
    measurementKind: "obligation",
    subjectKind: "statement",
    unitDimension: "currency",
    signMeaning: "provider-sign",
    timeBasis: "statement-month",
    aggregationRule: "non-additive",
    overlapGroup: "myjcb:statement",
    sourceAuthority: "provider-reported",
    legacyActivity: { kind: "statement_item" },
  }),
  entry([transaction("myjcb", "myjcb-credit-ledger", "unconfirmed-usage")], {
    metricId: "card.unconfirmed-usage",
    measurementKind: "flow",
    subjectKind: "statement",
    unitDimension: "currency",
    signMeaning: "provider-sign",
    timeBasis: "event-reported",
    aggregationRule: "non-additive",
    overlapGroup: "myjcb:statement",
    sourceAuthority: "provider-reported",
    legacyActivity: { kind: "statement_item" },
  }),
  entry([transaction("myjcb", "myjcb-credit-ledger")], {
    metricId: "card.statement-line",
    measurementKind: "flow",
    subjectKind: "statement",
    unitDimension: "currency",
    signMeaning: "provider-sign",
    timeBasis: "event-reported",
    aggregationRule: "non-additive",
    overlapGroup: "myjcb:statement",
    sourceAuthority: "provider-reported",
    legacyActivity: { kind: "statement_item" },
  }),
  entry([transaction("sbi-securities", "sbi-yen-detail-history")], {
    metricId: "broker.cash-movement",
    measurementKind: "flow",
    subjectKind: "account",
    unitDimension: "currency",
    signMeaning: "unsigned",
    timeBasis: "event-reported",
    aggregationRule: "domain-specific",
    overlapGroup: null,
    sourceAuthority: "provider-reported",
    legacyActivity: { kind: "cash_movement" },
  }),
  entry(
    [
      transaction("sbi-securities", "sbi-foreign-trade-records"),
      transaction("sbi-securities", "sbi-domestic-trade-records"),
      transaction("sbi-vc-trade", "sbi-vc-executions"),
    ],
    {
      metricId: "trade.execution-amount",
      measurementKind: "flow",
      subjectKind: "position",
      unitDimension: "currency",
      signMeaning: "provider-sign",
      timeBasis: "event-reported",
      aggregationRule: "non-additive",
      overlapGroup: null,
      sourceAuthority: "provider-reported",
      legacyActivity: { kind: "trade" },
    },
  ),
  entry([transaction("v-point-pay", "v-point-pay-notification-event")], {
    metricId: "prepaid.notified-amount",
    measurementKind: "flow",
    subjectKind: "account",
    unitDimension: "currency",
    signMeaning: "provider-sign",
    timeBasis: "event-reported",
    aggregationRule: "non-additive",
    overlapGroup: null,
    sourceAuthority: "provider-reported",
    legacyActivity: { kind: "notification" },
  }),
  entry(
    [
      transaction("vpass", "vpass-statement-page"),
      transaction("global-pass", "global-pass-activity"),
      transaction("sony-bank", "sony-bank-wallet-history"),
    ],
    {
      metricId: "card.activity-amount",
      measurementKind: "flow",
      subjectKind: "account",
      unitDimension: "currency",
      signMeaning: "provider-sign",
      timeBasis: "event-reported",
      aggregationRule: "non-additive",
      overlapGroup: null,
      sourceAuthority: "provider-reported",
      legacyActivity: { kind: "card_activity" },
    },
  ),
  entry(
    [
      transaction("sony-bank", "sony-bank-history-json"),
      transaction("sony-bank", "sony-bank-history-csv"),
      transaction("smbc-bank", "smbc-direct-transactions"),
      transaction("mizuho-bank", "mizuho-ordinary-history"),
      transaction("sbi-shinsei-bank", "sbi-shinsei-top-balances-and-activity"),
      transaction("sbi-shinsei-bank", "sbi-shinsei-savings-activity"),
      transaction("sumishin-sbi-bank", "sumishin-sbi-bank-activity"),
      transaction("sbi-vc-trade", "sbi-vc-cashflows"),
      transaction("mobile-suica", "mobile-suica-sf-history"),
      transaction("prestia", "prestia-bank-activity"),
      transaction("prestia", "prestia-bank-statement"),
    ],
    {
      metricId: "account.cash-movement",
      measurementKind: "flow",
      subjectKind: "account",
      unitDimension: "currency",
      signMeaning: "provider-sign",
      timeBasis: "event-reported",
      aggregationRule: "domain-specific",
      overlapGroup: null,
      sourceAuthority: "provider-reported",
      legacyActivity: { kind: "cash_movement" },
    },
  ),
];

function matches(selector: Selector, lookup: MetricLookup): boolean {
  if (selector.family !== lookup.family || selector.sourceId !== lookup.sourceId) return false;
  if (selector.parserName !== lookup.parserName) return false;
  if (selector.metrics && (lookup.metric === null || !selector.metrics.includes(lookup.metric)))
    return false;
  if (
    selector.sourceAccountEquals !== undefined &&
    lookup.sourceAccount !== selector.sourceAccountEquals
  )
    return false;
  if (
    selector.sourceAccountPrefix !== undefined &&
    !(lookup.sourceAccount ?? "").startsWith(selector.sourceAccountPrefix)
  )
    return false;
  if (selector.amountBasis !== undefined && lookup.amountBasis !== selector.amountBasis)
    return false;
  return true;
}

/** First matching registry entry in declaration order; otherwise the explicit unknown definition. */
export function resolveMetric(lookup: MetricLookup): MetricDefinition {
  for (const candidate of METRIC_REGISTRY)
    if (candidate.selectors.some((selector) => matches(selector, lookup)))
      return candidate.definition;
  return UNKNOWN_METRIC;
}

export function metricById(metricId: string): MetricDefinition | null {
  if (metricId === UNKNOWN_METRIC.metricId) return UNKNOWN_METRIC;
  return (
    METRIC_REGISTRY.find((candidate) => candidate.definition.metricId === metricId)?.definition ??
    null
  );
}

export type AdditivityVerdict =
  | { additive: true }
  | {
      additive: false;
      reasonCode:
        | "metric_mismatch"
        | "unit_dimension_mismatch"
        | "not_sum_disjoint"
        | "shared_overlap_group";
    };

/** Whether two measures of the same metric may ever be summed; scope disjointness is checked separately. */
export function additivityVerdict(a: MetricDefinition, b: MetricDefinition): AdditivityVerdict {
  if (a.metricId !== b.metricId) return { additive: false, reasonCode: "metric_mismatch" };
  if (a.unitDimension !== b.unitDimension)
    return { additive: false, reasonCode: "unit_dimension_mismatch" };
  if (a.aggregationRule !== "sum-disjoint" || b.aggregationRule !== "sum-disjoint")
    return { additive: false, reasonCode: "not_sum_disjoint" };
  if (a.overlapGroup !== null && a.overlapGroup === b.overlapGroup)
    return { additive: false, reasonCode: "shared_overlap_group" };
  return { additive: true };
}

export const PRICE_KINDS = [
  "execution",
  "bid",
  "ask",
  "reference",
  "nav",
  "provider-value",
] as const;
export type PriceKind = (typeof PRICE_KINDS)[number];

/** A price is `quoteAmount` per `baseQuantity` of the base instrument, never a bare number. */
export interface PriceObservation {
  id: string;
  baseInstrumentRef: string;
  baseQuantity: ExactDecimal;
  quoteUnitRef: string;
  quoteAmount: ExactDecimal;
  priceKind: PriceKind;
  effectiveTime: TemporalValue;
  sourceClaimRef: string;
  marketRef: string | null;
  adjustmentPolicyRef: string | null;
}

export function validPriceObservation(value: unknown): value is PriceObservation {
  return (
    isRecord(value) &&
    hasExactKeys(value, [
      "id",
      "baseInstrumentRef",
      "baseQuantity",
      "quoteUnitRef",
      "quoteAmount",
      "priceKind",
      "effectiveTime",
      "sourceClaimRef",
      "marketRef",
      "adjustmentPolicyRef",
    ]) &&
    isText(value.id, 256) &&
    isText(value.baseInstrumentRef, 256) &&
    validExactDecimal(value.baseQuantity) &&
    !value.baseQuantity.coefficient.startsWith("-") &&
    value.baseQuantity.coefficient !== "0" &&
    isText(value.quoteUnitRef, 128) &&
    validExactDecimal(value.quoteAmount) &&
    isOneOf(PRICE_KINDS)(value.priceKind) &&
    validTemporalValue(value.effectiveTime) &&
    isText(value.sourceClaimRef, 512) &&
    isTextOrNull(value.marketRef, 256) &&
    isTextOrNull(value.adjustmentPolicyRef, 256)
  );
}

/** `quantity × quoteAmount / baseQuantity` in the quote unit; the unit and price basis are checked, not assumed. */
export function valueAtPrice(
  quantity: Quantity,
  price: PriceObservation,
  rounding?: Rounding,
): QuantityResult {
  if (quantity.unitRef !== price.baseInstrumentRef)
    return {
      ok: false,
      error: {
        code: "unit_mismatch",
        message: "price base instrument differs from the quantity unit",
        refs: [quantity.unitRef, price.baseInstrumentRef],
      },
    };
  if (quantity.value.status !== "exact")
    return {
      ok: false,
      error: {
        code: "value_not_exact",
        message: "only exact quantities are valued",
        refs: [`${quantity.value.status}:${quantity.value.reasonCode}`],
      },
    };
  const scaled = multiplyByRatio(
    quantity.value.value,
    {
      numerator: (
        BigInt(price.quoteAmount.coefficient) *
        10n ** BigInt(price.baseQuantity.scale)
      ).toString(),
      denominator: (
        BigInt(price.baseQuantity.coefficient) *
        10n ** BigInt(price.quoteAmount.scale)
      ).toString(),
    },
    rounding,
  );
  if (!scaled.ok) return scaled;
  return { ok: true, quantity: exactQuantity(price.quoteUnitRef, scaled.value) };
}

export function validProviderMetric(value: unknown): value is ProviderMetric {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["family", "sourceId", "parserName", "metric"]) &&
    isOneOf(CLAIM_FAMILIES)(value.family) &&
    isText(value.sourceId, 128) &&
    isTextOrNull(value.parserName, 128) &&
    isTextOrNull(value.metric, 128)
  );
}

export function validMetricDefinition(value: unknown): value is MetricDefinition {
  return (
    isRecord(value) &&
    hasExactKeys(value, [
      "metricId",
      "providerMetric",
      "measurementKind",
      "subjectKind",
      "unitDimension",
      "signMeaning",
      "timeBasis",
      "aggregationRule",
      "overlapGroup",
      "sourceAuthority",
      "definitionRelease",
      "netAssetEligible",
      "legacyBalance",
      "legacyActivity",
    ]) &&
    isText(value.metricId, 128) &&
    (value.providerMetric === null || validProviderMetric(value.providerMetric)) &&
    isOneOf(MEASUREMENT_KINDS)(value.measurementKind) &&
    isOneOf(SUBJECT_KINDS)(value.subjectKind) &&
    isOneOf(UNIT_DIMENSIONS)(value.unitDimension) &&
    isOneOf(SIGN_MEANINGS)(value.signMeaning) &&
    isOneOf(TIME_BASES)(value.timeBasis) &&
    isOneOf(AGGREGATION_RULES)(value.aggregationRule) &&
    isTextOrNull(value.overlapGroup, 128) &&
    isOneOf(SOURCE_AUTHORITIES)(value.sourceAuthority) &&
    isText(value.definitionRelease, 64) &&
    value.netAssetEligible === false &&
    (value.legacyBalance === null || validLegacyBalance(value.legacyBalance)) &&
    (value.legacyActivity === null || validLegacyActivity(value.legacyActivity))
  );
}

function validLegacyBalance(value: unknown): value is LegacyBalanceSemantic {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["kind", "measurementKind", "assetClass", "timeBasis"]) &&
    isOneOf(["asset", "liability", "statement", "aggregate", "period_total", "other"] as const)(
      value.kind,
    ) &&
    isOneOf([
      "balance",
      "aggregate_balance",
      "period_total",
      "statement_amount",
      "capacity",
      "unknown",
    ] as const)(value.measurementKind) &&
    isOneOf(["cash", "prepaid", "reward", "mixed", "unknown"] as const)(value.assetClass) &&
    isOneOf([
      "reported_snapshot",
      "event_report",
      "previous_calendar_month",
      "statement_month",
      "unknown",
    ] as const)(value.timeBasis)
  );
}

function validLegacyActivity(value: unknown): value is LegacyActivitySemantic {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["kind"]) &&
    isOneOf([
      "cash_movement",
      "card_activity",
      "statement_item",
      "trade",
      "notification",
      "unknown",
    ] as const)(value.kind)
  );
}
