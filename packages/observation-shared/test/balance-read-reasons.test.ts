// The closed reason codes of the v2 balance read (ADR 0123, amendment of
// 2026-12-01): every code the projection stores and the reads build from it
// is a member of a closed list, the lists follow the producers' own, the
// reads emit every member and the validator admits each, and it refuses any
// other code. Every value here is synthetic.
import { describe, expect, test } from "bun:test";
import {
  cashPerAccount,
  type OrganizedMeasureRow,
} from "../../application/src/query/cash-per-account.ts";
import { latestBalanceSummary } from "../../application/src/query/read-detail.ts";
import {
  BALANCE_ADOPTION_REASONS,
  BALANCE_FRESHNESS_REASONS,
  BALANCE_HISTORY_COVERAGE_REASONS,
  CASH_REPORTED_TWICE,
  LATEST_BALANCE_COVERAGE_REASONS,
  LATEST_BALANCE_SUMMARY_REASONS,
  type BalanceAdoptionState,
  type BalanceHistorySummaryPage,
  type LatestBalancePage,
} from "../src/api-contract.ts";
import { validApiResponse } from "../src/api-validation.ts";
import { EXCLUSION_REASONS, UNRESOLVED_REASONS } from "../../domain/src/scope.ts";
import {
  COMPLETENESS,
  COVERAGE_MODES,
  snapshotEligibility,
  type CoverageClaim,
} from "../../domain/src/coverage.ts";

const LATEST = "/api/v2/balances/latest";
const HISTORY = "/api/v2/balances/history";
const CASH = "/api/v2/balances/cash";

const PAGE = {
  limit: 500,
  hasMore: false,
  nextCursor: null,
  snapshotId: "snapshot-synthetic",
  paginationVersion: "keyset-v2",
} as const;
const SUBTOTALS = {
  policyRelease: "known-assets-subtotal-v1",
  knownAssetsSubtotal: null,
  liabilitiesCoverage: "unknown",
  reasonCode: "scope_exceeds_subtotal_bound",
} as const;
const INTERPRETATION = {
  mode: "latest",
  snapshotId: null,
  identityRelease: "synthetic",
  productCatalogueRelease: "synthetic",
  productResolverRelease: "synthetic",
  measurePolicyRelease: "synthetic",
  decimalPolicyRelease: "synthetic",
} as const;

/** Every (state, code) pair the projection stores, and an adopted row with none. */
const PAIRS: [BalanceAdoptionState, string | null][] = [
  ["adopted", null],
  ...Object.entries(BALANCE_ADOPTION_REASONS).flatMap(([state, codes]) =>
    codes.map((code): [BalanceAdoptionState, string] => [state as BalanceAdoptionState, code]),
  ),
];

/** One full latest item: a stale row carries its freshness reason as its adoption reason, as the projection writes it. */
function latestItem(id: number, state: BalanceAdoptionState, code: string | null) {
  return {
    observationId: id,
    row: {
      id,
      source_id: "synthetic-bank",
      source_account: `synthetic-bank:account-${id}`,
      metric: "balance",
      instrument: "JPY",
      amount_minor: null,
      amount_text: null,
      as_of: "2026-11-18",
      observed_at: null,
      parser: "synthetic-parser",
    },
    quantity: {
      normalized: {
        policyVersion: "decimal-v1",
        status: "missing",
        coefficient: null,
        scale: null,
        basis: "none",
      },
      unitReference: "JPY",
      sourceRepresentation: {
        amountText: null,
        legacyMinorUnits: null,
        legacyMinorUnitExponent: 0,
      },
    },
    metric: {
      metricId: "deposit.balance",
      definitionRelease: "synthetic-1",
      measurementKind: "stock",
      aggregationRule: "sum-disjoint",
    },
    adoption: { state, reasonCode: code, memberEvidence: [], evidenceCount: 0 },
    temporal: { role: "as_of", time: {} },
    freshness:
      state === "stale"
        ? { state: "stale", reasonCode: code }
        : { state: "current", reasonCode: null },
  };
}

function latestPage(items: ReturnType<typeof latestItem>[]): LatestBalancePage {
  return {
    schemaVersion: "snapshot-page-v1",
    items,
    page: PAGE,
    dataCoverage: { completeness: "partial", stale: true, reasons: [] },
    subtotals: SUBTOTALS,
    interpretationContext: INTERPRETATION,
  } as unknown as LatestBalancePage;
}

/** One cash projection row; a stale row carries its freshness reason as the projection writes it. */
let sequence = 0;
function cashRow(fields: Partial<OrganizedMeasureRow>): OrganizedMeasureRow {
  sequence += 1;
  return {
    subject_scope_key: `source_account:synthetic-ref-${sequence}`,
    row_seq: sequence,
    observation_id: 1000 + sequence,
    source_id: "smbc-bank",
    source_account: `smbc-bank:synthetic-${sequence}`,
    metric_id: "deposit.balance",
    unit_ref: "JPY",
    value_status: "exact",
    quantity_coefficient: String(1000 + sequence),
    quantity_scale: 0,
    state: "adopted",
    reason_code: null,
    freshness: "current",
    freshness_reason: null,
    as_of: "2026-11-18",
    account: `acc_${String(sequence).padStart(64, "0")}`,
    label: `合成普通預金 ${sequence}`,
    ...fields,
  };
}

describe("the closed lists follow their producers", () => {
  test("excluded and unresolved are selectAdoptedSet's codes, with the projection's own", () => {
    expect<readonly string[]>(BALANCE_ADOPTION_REASONS.excluded).toEqual([...EXCLUSION_REASONS]);
    // `conflicting_evidence` makes the row `conflict`, not `unresolved`.
    expect<readonly string[]>(BALANCE_ADOPTION_REASONS.unresolved).toEqual([
      ...UNRESOLVED_REASONS.filter((code) => code !== "conflicting_evidence"),
      "account_entity_shared",
      "adoption_target_oversized",
      "not_evaluated",
    ]);
    expect<readonly string[]>(BALANCE_ADOPTION_REASONS.conflict).toEqual([
      "conflicting_evidence",
      "witness_value_conflict",
    ]);
  });

  test("a stale row's reasons are exactly those of a claim that does not replace the previous holdings", () => {
    const reasons = new Set<string>();
    for (const mode of COVERAGE_MODES)
      for (const completeness of COMPLETENESS)
        for (const membershipComplete of [true, false])
          for (const failureCause of [null, "fetch_failed"] as const)
            for (const observedCount of [0, 1]) {
              const claim: CoverageClaim = {
                claimId: "claim-synthetic",
                scopeKey: "scope-synthetic",
                mode,
                completeness,
                membershipComplete,
                observedCount,
                expectedCount: null,
                evidenceRefs: [],
                policyVersion: "synthetic",
                failureCause,
                absenceMeaning: "not-applicable",
              };
              const eligibility = snapshotEligibility(claim);
              if (!eligibility.replacesPrevious) reasons.add(eligibility.reasonCode);
            }
    expect([...reasons].sort()).toEqual([...BALANCE_FRESHNESS_REASONS].sort());
    expect<readonly string[]>(BALANCE_ADOPTION_REASONS.stale).toEqual(BALANCE_FRESHNESS_REASONS);
  });
});

describe("a latest summary line's reasons", () => {
  const items = PAIRS.map(([state, code], index) => latestItem(index + 1, state, code));
  const summary = latestBalanceSummary(latestPage(items));

  test("the summary emits every member, and the validator admits each", () => {
    expect(new Set(summary.items.flatMap((line) => line.reasons))).toEqual(
      new Set(LATEST_BALANCE_SUMMARY_REASONS),
    );
    expect(validApiResponse(LATEST, summary, "summary")).toBe(true);
    // The full page the lines come from is admitted too.
    expect(validApiResponse(LATEST, latestPage(items))).toBe(true);
  });

  test("a code outside the list, or one that does not fit its line, is refused", () => {
    const line = summary.items.find((entry) => entry.adoption === "unresolved")!;
    const stale = summary.items.find((entry) => entry.adoption === "stale")!;
    for (const [base, reasons] of [
      // A code no producer writes.
      [line, ["adoption:unknown_overlap"]],
      [stale, ["adoption:no_new_observation", "freshness:older_than_policy"]],
      [line, ["parse:superseded"]],
      // Twice, or two adoption reasons.
      [line, [...line.reasons, ...line.reasons]],
      [line, ["adoption:value_not_exact", "adoption:overlap_unknown"]],
      // A code of another state, an adopted line with a reason, a fresh line with a freshness reason.
      [line, ["adoption:covered_by_total"]],
      [{ ...line, adoption: "adopted" }, line.reasons],
      [line, [...line.reasons, "freshness:no_new_observation"]],
    ] as const) {
      const page = {
        ...summary,
        items: [{ ...base, reasons }],
        accounts: summary.accounts.filter((account) => account.ref === base.account),
        metrics: summary.metrics.filter((metric) => metric.ref === base.metric),
      };
      expect(validApiResponse(LATEST, page, "summary"), JSON.stringify(reasons)).toBe(false);
    }
  });

  test("a full row whose reason is outside its state's list is refused", () => {
    for (const [state, code, freshness] of [
      ["unresolved", "unknown_overlap", { state: "current", reasonCode: null }],
      ["excluded", "value_not_exact", { state: "current", reasonCode: null }],
      ["adopted", "duplicate_evidence", { state: "current", reasonCode: null }],
      ["stale", "older_than_policy", { state: "stale", reasonCode: "older_than_policy" }],
      // A freshness reason on a row that is not stale.
      ["adopted", null, { state: "current", reasonCode: "no_new_observation" }],
    ] as const) {
      const page = latestPage([{ ...latestItem(1, state, code), freshness }]);
      expect(validApiResponse(LATEST, page), `${state}:${code}`).toBe(false);
    }
  });
});

describe("dataCoverage's reasons", () => {
  // Every (state, code) pair on a cash row, a row whose freshness is
  // unknown, two adopted amounts of one unit on one account, and a snapshot
  // behind the store: the coverage the cash read builds, as the latest page
  // builds its own, names every member.
  const rows = [
    ...PAIRS.filter(([state]) => state !== "adopted").map(([state, code]) =>
      cashRow({
        state,
        reason_code: code,
        ...(state === "stale" ? { freshness: "stale", freshness_reason: code } : {}),
      }),
    ),
    cashRow({ freshness: "unknown" }),
    cashRow({ account: "acc_synthetic_twice" }),
    cashRow({ account: "acc_synthetic_twice" }),
  ];
  const coverage = cashPerAccount(rows, true).dataCoverage;

  test("the reads emit every member of the latest and cash lists", () => {
    expect<string[]>(coverage.reasons).toEqual(
      [...LATEST_BALANCE_COVERAGE_REASONS, CASH_REPORTED_TWICE].sort(),
    );
  });

  test("each page admits its own list, and refuses another page's or an unknown code", () => {
    const latest = (reasons: string[]) =>
      ({ ...latestPage([]), dataCoverage: { ...coverage, reasons } }) as unknown;
    const withoutCash = coverage.reasons.filter((reason) => reason !== CASH_REPORTED_TWICE);
    expect(validApiResponse(LATEST, latest(withoutCash))).toBe(true);
    for (const reasons of [
      coverage.reasons,
      ["unresolved:unknown_overlap"],
      [...BALANCE_HISTORY_COVERAGE_REASONS],
      ["excluded:value_not_exact"],
      ["adopted:covered_by_total"],
      ["freshness:current"],
      ["snapshot:behind_published_evidence", "snapshot:behind_published_evidence"],
    ])
      expect(validApiResponse(LATEST, latest(reasons)), JSON.stringify(reasons)).toBe(false);

    const history = (reasons: string[]): BalanceHistorySummaryPage =>
      ({
        schemaVersion: "snapshot-page-v1",
        detail: "summary",
        accounts: [],
        metrics: [],
        items: [],
        page: PAGE,
        dataCoverage: { completeness: "unknown", stale: false, reasons },
      }) as unknown as BalanceHistorySummaryPage;
    expect(
      validApiResponse(HISTORY, history([...BALANCE_HISTORY_COVERAGE_REASONS]), "summary"),
    ).toBe(true);
    expect(validApiResponse(HISTORY, history(["stale:no_new_observation"]), "summary")).toBe(false);

    const cash = cashPerAccount([cashRow({})], false);
    const cashPage = (reasons: string[]) => ({
      schemaVersion: "snapshot-page-v1",
      collection: "cash",
      policyRelease: "known-assets-subtotal-v1",
      lines: cash.lines.map((entry) => entry.line),
      subtotals: cash.subtotals,
      leftOut: cash.leftOut,
      liabilitiesCoverage: "unknown",
      dataCoverage: { ...cash.dataCoverage, reasons },
      page: { ...PAGE, lines: cash.lines.length },
    });
    expect(validApiResponse(CASH, cashPage(coverage.reasons))).toBe(true);
    expect(validApiResponse(CASH, cashPage(["cash:unknown"]))).toBe(false);
  });
});
