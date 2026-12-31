// Reward read model (A11). The queries here are the only way the evidence
// browser reaches migration 0033's tables; the API never sees a table name.
//
// Three properties are enforced in the SQL rather than in a caller.
//   * A claim requires a visible run and a published parse. A later
//     exclusion or rollback removes it from the current set.
//   * V Point claims belong to the latest eligible capture, before
//     ranking slots. Old slots cannot fill a hole in that capture.
//   * Only the newest claim per bucket slot is current. Claims are append-only
//     history; the read picks one per slot instead of summing the history.
//
// Nothing in this module converts a reward quantity into an asset subtotal.
import {
  type BucketKind,
  BUCKET_KINDS,
  type ConversionOffer,
  type DeadlineCalendar,
  type ExpiryFamily,
  EXPIRY_FAMILIES,
  type ExpiryRule,
  type MembershipState,
  type OfferValidity,
  type QualificationMeasure,
  type RewardBucket,
  type RewardHolding,
  type RewardProgram,
  type RuleVerification,
  RULE_VERIFICATIONS,
  validOfferValidity,
} from "../../domain/src/rewards";
import { canonicalZone } from "../../domain/src/civil-date";
import { validTemporalValue, type TemporalValue } from "../../domain/src/time";
import {
  type ExactDecimal,
  type Quantity,
  validExactDecimal,
  validQuantity,
  validRounding,
  type ValueStatus,
} from "../../domain/src/values";
import type { SqlExecutor } from "./reader";
import { ELIGIBLE_VPOINT_RUNS } from "./current-captures";
import { MEMO_MEMBERS_CTE, MEMO_VPOINT_RUNS_CTES } from "./snapshot-memo";
import type { SnapshotSource } from "./sql";
import { visibleEvidence } from "./concepts";
import {
  JPOINT_CURRENT_COHORT_CTES,
  JPOINT_REWARD_MEMBERSHIP,
  JPOINT_HISTORY_COLUMNS,
} from "./jpoint-history-cohort";

/** Promotion release the read side treats as current (docs/rewards.md). */
export const REWARD_READ_RELEASE = "reward-promotion-v3";
/** One page plus one row, so truncation is reported without a count query. */
export const REWARD_PAGE_LIMIT = 200;

export interface Page<T> {
  rows: T[];
  coverage: { limit: number; truncated: boolean; nextOffset: number | null };
}

export function page<T>(rows: T[], offset: number, limit = REWARD_PAGE_LIMIT): Page<T> {
  const truncated = rows.length > limit;
  return {
    rows: rows.slice(0, limit),
    coverage: { limit, truncated, nextOffset: truncated ? offset + limit : null },
  };
}

// ── SQL ──────────────────────────────────────────────────────────────

/**
 * A Suica claim's observed_at is the movement day. The slot index already
 * found the last published day in c. Seek the newest capture that still
 * has a visible, published claim for that day, keeping the parser's oldest-first
 * row order within a capture. Claim allocation order can change on replay.
 */
const SUICA_DAY_CLAIM = `(
  SELECT movement.id
  FROM fetch_artifacts capture INDEXED BY idx_fetch_artifacts_source_dataset_capture
  CROSS JOIN published_parse_runs publication ON publication.fetch_artifact_id = capture.id
    AND publication.parser_name = 'mobile-suica-sf-history'
  CROSS JOIN reward_bucket_claims_v2 movement INDEXED BY reward_bucket_claims_v2_parse_run
    ON movement.parse_run_id = publication.parse_run_id
  CROSS JOIN ${visibleEvidence.fetchArtifacts} visible ON visible.id = capture.id
  WHERE capture.source_id = 'mobile-suica' AND capture.dataset = 'sf-history'
    AND coalesce(capture.fetched_at_ms, capture.recorded_at_ms) IS NOT NULL
    AND movement.program_id = c.program_id AND movement.holding_ref = c.holding_ref
    AND movement.bucket_ref = c.bucket_ref AND movement.promotion_release = c.promotion_release
    AND movement.observed_at = c.observed_at AND movement.source_fact_kind = 'balance'
  ORDER BY coalesce(capture.fetched_at_ms, capture.recorded_at_ms) DESC,
    movement.source_fact_id DESC, movement.id DESC LIMIT 1
)`;

const VISIBLE_PUBLICATIONS = `published_parse_runs pub
  CROSS JOIN fetch_artifacts artifact ON artifact.id = pub.fetch_artifact_id
  CROSS JOIN financial_fetch_runs visible ON visible.id = artifact.fetch_run_id`;

// Each promoted snapshot parser here has one artifact key per dataset.
// At the same instant Balances chooses the higher artifact ID first.
// Eligibility alone does not enroll an event in snapshot selection (CORE 0037).
const snapshotArtifactId = (publication: "pub" | "head"): string =>
  `CASE WHEN policy.snapshot_selection = 1 THEN ${publication}.fetch_artifact_id ELSE 0 END`;

/**
 * The visible slot head c has the greatest claim ID at this instant. A
 * delayed publication can give an earlier balance that ID. Look for a
 * better candidate only among smaller claim IDs at the same index key.
 * Without the slot index hint SQLite can walk unrelated claim history.
 */
const TIED_BALANCE_CLAIM = `(
  SELECT tied.id FROM reward_bucket_claims_v2 tied INDEXED BY reward_bucket_claims_v2_slot
  CROSS JOIN ${VISIBLE_PUBLICATIONS}
  CROSS JOIN published_parse_runs head ON head.parse_run_id = c.parse_run_id
  LEFT JOIN dataset_snapshot_policies policy
    ON policy.parser_name = pub.parser_name AND policy.dataset = artifact.dataset
  WHERE tied.program_id = c.program_id AND tied.holding_ref = c.holding_ref
    AND tied.bucket_ref = c.bucket_ref AND tied.promotion_release = c.promotion_release
    AND tied.observed_at = c.observed_at AND tied.id < c.id
    AND tied.source_fact_kind = 'balance' AND pub.parse_run_id = tied.parse_run_id
    AND (${snapshotArtifactId("pub")}, tied.source_fact_id) > (${snapshotArtifactId("head")}, c.source_fact_id)
  ORDER BY ${snapshotArtifactId("pub")} DESC, tied.source_fact_id DESC, tied.id DESC LIMIT 1
)`;

/**
 * The claims that can hold a current bucket, found by key instead of by a walk
 * of the claim history (ADR 0129, amendment 2026-12-23). `ranked` below still
 * applies every eligibility rule and picks the winner.
 *
 * - Most programmes: the newest visible published claim of each slot. `reward_slots`
 *   steps through a programme's distinct (holding, bucket) keys on CORE 0145's
 *   index, two seeks per slot. Within a slot and release that index is in
 *   `observed_at` and rowid order. Promotion requires a sealed run with
 *   a terminal report. Both are immutable, but a later annotation can
 *   exclude the run. Check financial_fetch_runs before LIMIT so an older
 *   visible claim can win. Suica then breaks day ties by capture.
 * - V Point: a slot absent from the chosen run is absent, so start from that
 *   run. A claim belongs to a visible artifact of the run, whichever parser of
 *   that artifact published it.
 * - J-POINT: every claim. `JPOINT_REWARD_MEMBERSHIP` decides below, and its
 *   cohort reads walk the J-POINT captures anyway.
 *
 * A programme filter skips the parts of the other programmes.
 */
const CURRENT_CLAIM_IDS = `reward_slots AS (
  SELECT c.program_id, c.holding_ref, c.bucket_ref
  FROM reward_programs program CROSS JOIN reward_bucket_claims_v2 c
  WHERE program.program_id NOT IN ('program:j-point', 'program:v-point')
    AND (?2 IS NULL OR program.program_id = ?2)
    AND c.id = (SELECT f.id FROM reward_bucket_claims_v2 f WHERE f.program_id = program.program_id
      ORDER BY f.holding_ref, f.bucket_ref LIMIT 1)
  UNION ALL
  SELECT c.program_id, c.holding_ref, c.bucket_ref
  FROM reward_slots s CROSS JOIN reward_bucket_claims_v2 c
  WHERE c.id = coalesce(
    (SELECT f.id FROM reward_bucket_claims_v2 f
     WHERE f.program_id = s.program_id AND f.holding_ref = s.holding_ref
       AND f.bucket_ref > s.bucket_ref
     ORDER BY f.bucket_ref LIMIT 1),
    (SELECT f.id FROM reward_bucket_claims_v2 f
     WHERE f.program_id = s.program_id AND f.holding_ref > s.holding_ref
     ORDER BY f.holding_ref, f.bucket_ref LIMIT 1))
), current_claim_ids AS (
  SELECT (SELECT CASE
      WHEN c.program_id = 'program:mobile-suica-sf' THEN coalesce(${SUICA_DAY_CLAIM}, c.id)
      WHEN c.source_fact_kind = 'balance' THEN coalesce(${TIED_BALANCE_CLAIM}, c.id)
      ELSE c.id END
    FROM reward_bucket_claims_v2 c
    WHERE c.program_id = s.program_id AND c.holding_ref = s.holding_ref
      AND c.bucket_ref = s.bucket_ref AND c.promotion_release = ?1
      AND EXISTS (SELECT 1 FROM ${VISIBLE_PUBLICATIONS} WHERE pub.parse_run_id = c.parse_run_id)
    ORDER BY c.observed_at DESC, c.id DESC LIMIT 1) AS id
  FROM reward_slots s
  UNION ALL
  SELECT c.id FROM reward_bucket_claims_v2 c WHERE c.program_id = 'program:j-point'
    AND (?2 IS NULL OR ?2 = 'program:j-point')
  UNION ALL
  SELECT c.id FROM current_vpoint_runs chosen
  CROSS JOIN ${visibleEvidence.fetchRuns} f ON f.id = chosen.fetch_run_id
  CROSS JOIN ${visibleEvidence.fetchArtifacts} fa ON fa.fetch_run_id = f.id
  CROSS JOIN published_parse_runs published ON published.fetch_artifact_id = fa.id
  CROSS JOIN reward_bucket_claims_v2 c ON c.parse_run_id = published.parse_run_id
  WHERE fa.source_id = 'v-point' AND c.program_id = 'program:v-point'
    AND (?2 IS NULL OR ?2 = 'program:v-point')
)`;

/**
 * Current buckets: the newest claim per (programme, holding, bucket slot),
 * restricted to visible runs whose parse is still published. V Point slots are
 * additionally confined to the latest eligible published fetch run, shared
 * with Transactions/Balances. An absent slot is absent, even when an older
 * run still has a published claim. Empty snapshots need no sentinel claim. `?1` is the
 * promotion release, `?2` an optional programme filter.
 * `source` picks where the latest V Point run comes from (see `SnapshotSource`).
 */
const currentRewardBucketsSelect = (
  source: SnapshotSource,
): string => `WITH ${source === "memo" ? `${MEMO_MEMBERS_CTE}, ${MEMO_VPOINT_RUNS_CTES}` : ELIGIBLE_VPOINT_RUNS}, ${JPOINT_CURRENT_COHORT_CTES}, ${CURRENT_CLAIM_IDS}, ranked AS (
  SELECT c.id,c.program_id,c.holding_ref,c.bucket_ref,c.bucket_kind,c.restriction_refs_json,
    c.unit_ref,c.quantity_coefficient,c.quantity_scale,c.quantity_status,c.observed_expiry_json,
    c.observed_at,c.parse_run_id,c.source_fact_kind,c.source_fact_id,
    row_number() OVER(PARTITION BY c.program_id,c.holding_ref,c.bucket_ref
      ORDER BY c.observed_at DESC,c.id DESC) AS rank
  FROM current_claim_ids candidate
  CROSS JOIN reward_bucket_claims_v2 c ON c.id = candidate.id
  CROSS JOIN published_parse_runs pub ON pub.parse_run_id=c.parse_run_id
  WHERE c.promotion_release=?1 AND (?2 IS NULL OR c.program_id=?2)
    AND ${JPOINT_REWARD_MEMBERSHIP}
)
SELECT r.id,r.program_id,r.holding_ref,r.bucket_ref,r.bucket_kind,r.restriction_refs_json,
  r.unit_ref,r.quantity_coefficient,r.quantity_scale,r.quantity_status,r.observed_expiry_json,
  r.observed_at,r.parse_run_id,r.source_fact_kind,r.source_fact_id,
  p.institution_ref,p.program_ref,p.source_id,p.unit_ref AS program_unit_ref,p.holding_kind,
  p.terms_evidence_refs_json,p.release_id,${JPOINT_HISTORY_COLUMNS}
FROM ranked r JOIN reward_programs p ON p.program_id=r.program_id
WHERE r.rank=1`;

/**
 * Current buckets in holding order, one bucket-row page of them. `?1` is the
 * promotion release, `?2` an optional programme filter, `?3` the offset in
 * bucket rows. The Processor's reward capture reads its first page.
 */
export const currentRewardBucketsSql = (source: SnapshotSource = "inline"): string =>
  `${currentRewardBucketsSelect(source)}
ORDER BY r.program_id,r.holding_ref,r.bucket_ref
LIMIT ${REWARD_PAGE_LIMIT + 1} OFFSET ?3`;

export const CURRENT_REWARD_BUCKETS_SQL = currentRewardBucketsSql();

/** The most holdings one holdings page lists (ADR 0128, amendment of 2026-11-22). */
export const REWARD_HOLDINGS_PAGE_LIMIT = 50;
/**
 * The most bucket rows one holdings page holds, the bound the bucket-row page
 * had: a page ends before a holding whose buckets would pass it, and a holding
 * whose buckets alone pass it is refused, never listed in part.
 */
export const REWARD_HOLDINGS_BUCKET_BOUND = REWARD_PAGE_LIMIT;

/**
 * The current buckets of one holdings page: every bucket of the holdings
 * numbered `?3 + 1` to `?3 + REWARD_HOLDINGS_PAGE_LIMIT + 1` in holding order
 * (`holding_seq`), the last of them only to tell whether holdings follow, cut
 * at one bucket row past `REWARD_HOLDINGS_BUCKET_BOUND`. `?1` and `?2` are
 * the bucket query's; `?3` is the offset in holdings.
 */
export const CURRENT_REWARD_HOLDINGS_PAGE_SQL = `SELECT * FROM (
  SELECT b.*, dense_rank() OVER(ORDER BY b.program_id,b.holding_ref) AS holding_seq
  FROM (${currentRewardBucketsSelect("inline")}) b
)
WHERE holding_seq > ?3 AND holding_seq <= ?3 + ${REWARD_HOLDINGS_PAGE_LIMIT + 1}
ORDER BY program_id,holding_ref,bucket_ref
LIMIT ${REWARD_HOLDINGS_BUCKET_BOUND + 1}`;

export const EXPIRY_RULES_SQL = `SELECT rule_id,version,family,program_id,applicability_json,
 qualifying_activity_policy_ref,deadline_calendar_ref,priority_policy_ref,evidence_refs_json,verification
 FROM expiry_rules WHERE (?1 IS NULL OR program_id=?1) ORDER BY program_id,rule_id,version`;

export const MEMBERSHIP_SQL = `WITH ranked AS (
  SELECT m.*, row_number() OVER(PARTITION BY m.program_id,m.holding_ref,m.tier
    ORDER BY m.id DESC) AS rank FROM membership_state_claims m
  WHERE (?1 IS NULL OR m.program_id=?1)
)
SELECT program_id,holding_ref,tier,valid_json,source,evidence_refs_json FROM ranked
WHERE rank=1 ORDER BY program_id,holding_ref,tier`;

export const CONVERSION_OFFERS_SQL = `SELECT offer_id,version,source_program_ref,destination_program_ref,
 from_unit_ref,to_unit_ref,ratio_numerator,ratio_denominator,minimum_coefficient,minimum_scale,
 increment_coefficient,increment_scale,maximum_per_request_coefficient,maximum_per_request_scale,
 shared_quota_ref,fixed_fees_json,variable_fee_policy_ref,eligibility_policy_ref,
 eligible_bucket_kinds_json,eligible_restriction_refs_json,eligible_tiers_json,
 valid_time_json,application_deadline_json,processing_policy_ref,processing_days,
 rounding_policy_ref,rounding_scale,rounding_mode,cancellation_policy_ref,evidence_refs_json,verification
 FROM conversion_offers
 WHERE (?1 IS NULL OR offer_id=?1) ORDER BY offer_id,version LIMIT ${REWARD_PAGE_LIMIT + 1} OFFSET ?2`;

// ── row shapes ───────────────────────────────────────────────────────

export interface RewardBucketSqlRow {
  jpoint_history_state?: "current" | "stale" | "unavailable" | null;
  jpoint_history_observed_at?: string | null;
  jpoint_history_fact_id?: number | null;
  id: number;
  program_id: string;
  holding_ref: string;
  bucket_ref: string;
  bucket_kind: string;
  restriction_refs_json: string;
  unit_ref: string;
  quantity_coefficient: string | null;
  quantity_scale: number | null;
  quantity_status: string;
  observed_expiry_json: string | null;
  observed_at: string;
  parse_run_id: number;
  source_fact_kind: string;
  source_fact_id: number;
  institution_ref: string;
  program_ref: string;
  source_id: string;
  program_unit_ref: string;
  holding_kind: string;
  terms_evidence_refs_json: string;
  release_id: string;
}

export interface ExpiryRuleSqlRow {
  rule_id: string;
  version: string;
  family: string;
  program_id: string;
  applicability_json: string;
  qualifying_activity_policy_ref: string | null;
  deadline_calendar_ref: string;
  priority_policy_ref: string | null;
  evidence_refs_json: string;
  verification: string;
}

export interface MembershipSqlRow {
  program_id: string;
  holding_ref: string;
  tier: string;
  valid_json: string;
  source: string;
  evidence_refs_json: string;
}

export interface ConversionOfferSqlRow {
  offer_id: string;
  version: string;
  source_program_ref: string;
  destination_program_ref: string;
  from_unit_ref: string;
  to_unit_ref: string;
  ratio_numerator: string;
  ratio_denominator: string;
  minimum_coefficient: string;
  minimum_scale: number;
  increment_coefficient: string;
  increment_scale: number;
  maximum_per_request_coefficient: string | null;
  maximum_per_request_scale: number | null;
  shared_quota_ref: string | null;
  fixed_fees_json: string;
  variable_fee_policy_ref: string | null;
  eligibility_policy_ref: string;
  eligible_bucket_kinds_json: string;
  eligible_restriction_refs_json: string;
  eligible_tiers_json: string | null;
  valid_time_json: string;
  application_deadline_json: string;
  processing_policy_ref: string;
  processing_days: number;
  rounding_policy_ref: string;
  rounding_scale: number;
  rounding_mode: string;
  cancellation_policy_ref: string | null;
  evidence_refs_json: string;
  verification: string;
}

// ── mappers ──────────────────────────────────────────────────────────

function refs(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

/** A stored temporal value that no longer validates becomes `unknown`, never a guess. */
function temporal(json: string | null, fallbackReason: string): TemporalValue | null {
  if (json === null) return null;
  try {
    const parsed: unknown = JSON.parse(json);
    return validTemporalValue(parsed) ? parsed : { kind: "unknown", reasonCode: fallbackReason };
  } catch {
    return { kind: "unknown", reasonCode: fallbackReason };
  }
}

/** An offer's stored validity; an open-ended period is kept, anything invalid is unknown. */
function offerValidity(json: string): OfferValidity | null {
  try {
    const parsed: unknown = JSON.parse(json);
    return validOfferValidity(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** An offer's stored deadline; JSON `null` is "no deadline", anything invalid is unknown. */
function offerDeadline(json: string): TemporalValue | null {
  const invalid: TemporalValue = { kind: "unknown", reasonCode: "stored_offer_time_invalid" };
  // Only the stored JSON text `null` means "no deadline": a missing value (SQL
  // NULL, which `JSON.parse` would coerce to `null`) stays unknown.
  if (typeof json !== "string") return invalid;
  try {
    const parsed: unknown = JSON.parse(json);
    if (parsed === null) return null;
    if (validTemporalValue(parsed)) return parsed;
  } catch {
    // An unparsable deadline is unknown, never "no deadline".
  }
  return invalid;
}

const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/u;

/** Stored `observed_at` text as a role-typed time; a date never becomes an instant. */
export function observedAtValue(text: string): TemporalValue {
  if (INSTANT.test(text)) {
    const candidate: TemporalValue = {
      kind: "instant",
      value: text,
      zone: "UTC",
      basis: "collector",
    };
    if (validTemporalValue(candidate)) return candidate;
  }
  if (DATE_ONLY.test(text)) {
    const candidate: TemporalValue = {
      kind: "local-date",
      value: text,
      zone: null,
      basis: "provider",
    };
    if (validTemporalValue(candidate)) return candidate;
  }
  return { kind: "unknown", reasonCode: "observed_at_unparsed" };
}

function quantity(row: RewardBucketSqlRow): Quantity {
  const status = row.quantity_status as ValueStatus;
  if (status === "exact" && row.quantity_coefficient !== null && row.quantity_scale !== null)
    return {
      unitRef: row.unit_ref,
      value: {
        status: "exact",
        value: { coefficient: row.quantity_coefficient, scale: row.quantity_scale },
        normalizationVersion: "decimal-v1",
      },
    };
  return {
    unitRef: row.unit_ref,
    value: {
      status: status === "exact" ? "unparsed" : status,
      reasonCode: `decimal-v1:${row.quantity_status}`,
    },
  };
}

function bucketKind(value: string): BucketKind {
  return (BUCKET_KINDS as readonly string[]).includes(value)
    ? (value as BucketKind)
    : "unclassified";
}

export function rewardBucket(row: RewardBucketSqlRow): RewardBucket {
  return {
    bucketRef: row.bucket_ref,
    programId: row.program_id,
    holdingRef: row.holding_ref,
    kind: bucketKind(row.bucket_kind),
    restrictionRefs: refs(row.restriction_refs_json),
    quantity: quantity(row),
    observedExpiry: temporal(row.observed_expiry_json, "stored_expiry_invalid"),
    observedAt: observedAtValue(row.observed_at),
    sourceFactRefs: [`${row.source_fact_kind}:${row.source_fact_id}`],
  };
}

export function rewardProgramOf(row: RewardBucketSqlRow): RewardProgram {
  return {
    programId: row.program_id,
    institutionRef: row.institution_ref,
    programRef: row.program_ref,
    unitRef: row.program_unit_ref,
    termsEvidenceRefs: refs(row.terms_evidence_refs_json),
    release: row.release_id,
  };
}

/**
 * Qualifying-activity policies, keyed by the reference migration 0033 seeds.
 * A policy exists here only when a `docs/sources` record cites the provider's
 * own terms; a rule whose reference is absent computes no deadline at all
 * rather than falling back to the newest activity of any kind (SC12).
 */
export const QUALIFYING_ACTIVITY_POLICIES: Readonly<
  Record<string, NonNullable<ExpiryRule["qualifyingActivity"]>>
> = {
  // docs/sources/v-point.md §4.1, from the Vポイントサービス利用規約: a regular
  // point expires one year after the last movement of a regular point, and
  // earning or spending a store-limited point is not such a movement.
  "policy:v-point:qualifying-activity:v1": {
    policyRef: "policy:v-point:qualifying-activity:v1",
    kinds: ["earn", "redeem", "exchange", "fixed-expiry-redeem"],
    excludedKinds: ["store-limited-earn", "store-limited-redeem", "fixed-expiry-earn"],
    extensionMonths: 12,
    endOfMonthPolicy: "clamp",
    // The provider displays the day before the anniversary as the last day.
    lastDay: "day-before-anniversary",
    dateBasis: "provider-posted",
  },
};

/**
 * A stored `zone:dayBoundary:zoneBasis` reference, read strictly: exactly three
 * parts, a zone the runtime's time-zone data knows (`canonicalZone`), and a
 * day boundary and zone basis from their closed lists. Anything else is
 * `null`, never a UTC, end-of-day or assumed default: a calendar nobody
 * recorded is not guessed (ADR 0004), and the rule computes no deadline
 * (`deadline_calendar_unreadable`, INV05).
 */
export function deadlineCalendar(ref: string): DeadlineCalendar | null {
  const parts = ref.split(":");
  if (parts.length !== 3) return null;
  const [zone, dayBoundary, zoneBasis] = parts as [string, string, string];
  if (canonicalZone(zone) === null) return null;
  if (dayBoundary !== "end-of-day" && dayBoundary !== "start-of-day") return null;
  if (zoneBasis !== "documented" && zoneBasis !== "assumed") return null;
  return { zone, dayBoundary, zoneBasis };
}

export function expiryRule(row: ExpiryRuleSqlRow): ExpiryRule {
  let applicability: ExpiryRule["applicability"] = {
    bucketKinds: [],
    tiers: null,
    validPeriod: null,
  };
  try {
    const parsed: unknown = JSON.parse(row.applicability_json);
    if (parsed !== null && typeof parsed === "object") {
      const record = parsed as Record<string, unknown>;
      applicability = {
        bucketKinds: Array.isArray(record.bucketKinds)
          ? record.bucketKinds.filter((kind): kind is BucketKind =>
              (BUCKET_KINDS as readonly unknown[]).includes(kind),
            )
          : [],
        // Only an explicit null is "every tier" or "open-ended". An unreadable
        // tier list requires a tier no claim can name, and an unreadable
        // period covers no day: neither widens the rule (ADR 0049).
        tiers:
          record.tiers === null
            ? null
            : Array.isArray(record.tiers)
              ? record.tiers.filter((tier): tier is string => typeof tier === "string")
              : [],
        validPeriod:
          record.validPeriod === null
            ? null
            : validTemporalValue(record.validPeriod)
              ? record.validPeriod
              : { kind: "unknown", reasonCode: "stored_rule_period_invalid" },
      };
    }
  } catch {
    /* An unreadable applicability leaves the rule scoped to nothing. */
  }
  const family = (EXPIRY_FAMILIES as readonly string[]).includes(row.family)
    ? (row.family as ExpiryFamily)
    : "unsupported";
  const verification = (RULE_VERIFICATIONS as readonly string[]).includes(row.verification)
    ? (row.verification as RuleVerification)
    : "needs-rule-verification";
  return {
    ruleId: row.rule_id,
    version: row.version,
    family,
    programId: row.program_id,
    applicability,
    // The policy body is resolved from the registry above. An unresolved
    // reference leaves it null, and `estimateExpiry` then reports
    // needs-rule-verification instead of computing anything. Only the
    // registry's own keys resolve: a reference such as `constructor` names an
    // inherited property, not a policy.
    qualifyingActivity:
      row.qualifying_activity_policy_ref !== null &&
      Object.hasOwn(QUALIFYING_ACTIVITY_POLICIES, row.qualifying_activity_policy_ref)
        ? QUALIFYING_ACTIVITY_POLICIES[row.qualifying_activity_policy_ref]!
        : null,
    // `zone:dayBoundary:zoneBasis`, kept separate from any display zone.
    deadlineCalendar: deadlineCalendar(row.deadline_calendar_ref),
    priorityPolicyRef: row.priority_policy_ref,
    evidenceRefs: refs(row.evidence_refs_json),
    verification,
  };
}

export function membershipState(row: MembershipSqlRow): MembershipState {
  return {
    programId: row.program_id,
    holdingRef: row.holding_ref,
    tier: row.tier,
    valid: temporal(row.valid_json, "stored_membership_period_invalid") ?? {
      kind: "unknown",
      reasonCode: "stored_membership_period_invalid",
    },
    source: row.source === "provider" ? "provider" : "self-reported",
    evidenceRefs: refs(row.evidence_refs_json),
  };
}

/**
 * The closed reason a stored offer is withheld with: a minimum, increment or
 * maximum that is not an exact decimal (`validExactDecimal`), a
 * `fixed_fees_json` that is not a JSON array of at most 20 quantities
 * (`validQuantity`), a rounding scale above 4096 (`validRounding`), or
 * processing days above 3650. CORE has no CHECK or no upper bound on these
 * columns, and the domain's arithmetic turns such a value into a `BigInt`
 * error (or a power of ten no Worker can compute), so the offer is not
 * answered at all rather than answered with terms nobody stated (ADR 0049,
 * amendment of 2026-12-01). The bounds are `validConversionOffer`'s.
 */
export const OFFER_TERMS_UNREADABLE = "offer_terms_unreadable";

/** A stored offer whose terms cannot be read, named but not answered. */
export interface WithheldOffer {
  /** `offerId@version`, as a plan names an offer. */
  offerRef: string;
  offerId: string;
  version: string;
  reasonCode: typeof OFFER_TERMS_UNREADABLE;
}

/** One stored offer row, read: the offer, or the reason it is withheld. */
export type StoredConversionOffer =
  | { readable: true; offer: ConversionOffer }
  | { readable: false; withheld: WithheldOffer };

/** A stored coefficient and scale, or null when they are not an exact decimal. */
function exactDecimal(coefficient: unknown, scale: unknown): ExactDecimal | null {
  const value = { coefficient, scale };
  return validExactDecimal(value) ? value : null;
}

/** The stored fixed fees, or null when the text is not a list of quantities. */
function fees(json: unknown): Quantity[] | null {
  if (typeof json !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) && parsed.length <= 20 && parsed.every(validQuantity)
      ? parsed
      : null;
  } catch {
    return null;
  }
}

/**
 * Read one stored offer. Its quantities are checked here, not by CORE: an
 * unreadable minimum, increment, maximum, fee list, rounding scale or
 * processing delay withholds this offer with `offer_terms_unreadable`, and
 * every other offer is still read.
 */
export function conversionOffer(row: ConversionOfferSqlRow): StoredConversionOffer {
  const minimum = exactDecimal(row.minimum_coefficient, row.minimum_scale);
  const increment = exactDecimal(row.increment_coefficient, row.increment_scale);
  // Both columns null is "no maximum"; CORE's CHECK keeps them null together.
  const maximumStored =
    row.maximum_per_request_coefficient !== null || row.maximum_per_request_scale !== null;
  const maximumPerRequest = maximumStored
    ? exactDecimal(row.maximum_per_request_coefficient, row.maximum_per_request_scale)
    : null;
  const fixedFees = fees(row.fixed_fees_json);
  const rounding = { scale: row.rounding_scale, mode: row.rounding_mode };
  if (
    minimum === null ||
    increment === null ||
    (maximumStored && maximumPerRequest === null) ||
    fixedFees === null ||
    !validRounding(rounding) ||
    !Number.isSafeInteger(row.processing_days) ||
    row.processing_days < 0 ||
    row.processing_days > 3650
  )
    return {
      readable: false,
      withheld: {
        offerRef: `${row.offer_id}@${row.version}`,
        offerId: row.offer_id,
        version: row.version,
        reasonCode: OFFER_TERMS_UNREADABLE,
      },
    };
  const unknownTime: TemporalValue = { kind: "unknown", reasonCode: "stored_offer_time_invalid" };
  return {
    readable: true,
    offer: {
      offerId: row.offer_id,
      version: row.version,
      sourceProgramRef: row.source_program_ref,
      destinationProgramRef: row.destination_program_ref,
      fromUnitRef: row.from_unit_ref,
      toUnitRef: row.to_unit_ref,
      ratio: { numerator: row.ratio_numerator, denominator: row.ratio_denominator },
      minimum,
      increment,
      maximumPerRequest,
      sharedQuotaRef: row.shared_quota_ref,
      fixedFees,
      variableFeePolicyRef: row.variable_fee_policy_ref,
      eligibilityPolicyRef: row.eligibility_policy_ref,
      eligibleBucketKinds: refs(row.eligible_bucket_kinds_json).filter((kind): kind is BucketKind =>
        (BUCKET_KINDS as readonly string[]).includes(kind),
      ),
      eligibleRestrictionRefs: refs(row.eligible_restriction_refs_json),
      eligibleTiers: row.eligible_tiers_json === null ? null : refs(row.eligible_tiers_json),
      validTime: offerValidity(row.valid_time_json) ?? unknownTime,
      applicationDeadline: offerDeadline(row.application_deadline_json),
      processingPolicyRef: row.processing_policy_ref,
      processingDays: row.processing_days,
      roundingPolicyRef: row.rounding_policy_ref,
      rounding,
      cancellationPolicyRef: row.cancellation_policy_ref,
      evidenceRefs: refs(row.evidence_refs_json),
      verification: (RULE_VERIFICATIONS as readonly string[]).includes(row.verification)
        ? (row.verification as RuleVerification)
        : "needs-rule-verification",
    },
  };
}

/** The readable offers of `rows`, in their order, and the withheld ones apart. */
export function readConversionOffers(rows: readonly ConversionOfferSqlRow[]): {
  offers: ConversionOffer[];
  withheld: WithheldOffer[];
} {
  const offers: ConversionOffer[] = [];
  const withheld: WithheldOffer[] = [];
  for (const row of rows) {
    const read = conversionOffer(row);
    if (read.readable) offers.push(read.offer);
    else withheld.push(read.withheld);
  }
  return { offers, withheld };
}

// ── reader ───────────────────────────────────────────────────────────

export interface RewardHoldingView {
  pointHistoryCoverage?: {
    state: "current" | "stale" | "unavailable";
    reasonCode: "history_not_current" | null;
    observedAt: string | null;
    sourceFactRefs: string[];
  };
  program: RewardProgram;
  holding: RewardHolding;
  holdingKind: "reward-points" | "prepaid-balance";
  sourceId: string;
  /** Observed-at text per bucket, exactly as the provider reported it. */
  observedAt: Record<string, string>;
  qualification: QualificationMeasure[];
}

/**
 * One holdings page (ADR 0128, amendment of 2026-11-22): whole holdings,
 * never a part of one, so a holding's totals are always over all its current
 * buckets. `coverage` counts holdings: `limit` is the most a page lists and
 * `nextOffset` the holdings before the next page.
 */
export interface RewardHoldingsPage extends Page<RewardHoldingView> {
  /**
   * What ended a page that holdings follow: `limit` when it lists `limit`
   * holdings, `walk` when the next holding's buckets would pass the page's
   * bucket bound first; null when none follow.
   */
  stoppedBy: "limit" | "walk" | null;
}

/** The first holding a page would list has more buckets than a page holds. */
export interface RewardHoldingTooLarge {
  refused: "holding_too_large";
  /** The bucket rows a page holds at most. */
  bucketBound: number;
}

export interface RewardReader {
  holdings(scope: {
    programId?: string;
    offset: number;
  }): Promise<RewardHoldingsPage | RewardHoldingTooLarge>;
  expiryRules(programId?: string): Promise<ExpiryRule[]>;
  membership(programId?: string): Promise<MembershipState[]>;
  offers(scope: { offerId?: string; offset: number }): Promise<OfferPage>;
}

/**
 * One page of stored offers: the readable ones as `rows`, and the page's rows
 * whose terms could not be read as `withheld`. `coverage` counts both, so a
 * withheld offer is never mistaken for an offer that is not stored.
 */
export interface OfferPage extends Page<ConversionOffer> {
  withheld: WithheldOffer[];
  /** `offerId@version` of every row of the page, readable or withheld, in reader order. */
  offerRefs: string[];
}

/** One holding's key among a page's bucket rows. */
function holdingKey(row: RewardBucketSqlRow): string {
  return `${row.program_id}\u0000${row.holding_ref}`;
}

export function createRewardReader(sql: SqlExecutor, release = REWARD_READ_RELEASE): RewardReader {
  return {
    async holdings(scope) {
      const rows = await sql.all<RewardBucketSqlRow & { holding_seq: number }>(
        CURRENT_REWARD_HOLDINGS_PAGE_SQL,
        [release, scope.programId ?? null, scope.offset],
      );
      // The query lists every bucket of up to one holding past the page, cut
      // at one row past the bucket bound. Past the bound, the last holding
      // read may be cut: the page keeps only the holdings before it.
      const cutByBound = rows.length > REWARD_HOLDINGS_BUCKET_BOUND;
      const lastSeq = rows.at(-1)?.holding_seq;
      const whole = cutByBound ? rows.filter((row) => row.holding_seq !== lastSeq) : rows;
      const views = new Map<string, RewardHoldingView>();
      let following = cutByBound;
      for (const row of whole) {
        const key = holdingKey(row);
        let view = views.get(key);
        if (!view) {
          if (views.size === REWARD_HOLDINGS_PAGE_LIMIT) {
            // A holding past the page: it starts the next one.
            following = true;
            break;
          }
          view = {
            program: rewardProgramOf(row),
            holding: {
              holdingRef: row.holding_ref,
              programId: row.program_id,
              unitRef: row.program_unit_ref,
              buckets: [],
            },
            holdingKind:
              row.holding_kind === "prepaid-balance" ? "prepaid-balance" : "reward-points",
            sourceId: row.source_id,
            observedAt: {},
            qualification: [],
          };
          views.set(key, view);
        }
        if (row.jpoint_history_state)
          view.pointHistoryCoverage = {
            state: row.jpoint_history_state,
            reasonCode: row.jpoint_history_state === "current" ? null : "history_not_current",
            observedAt: row.jpoint_history_observed_at ?? null,
            sourceFactRefs: row.jpoint_history_fact_id
              ? [`balance:${row.jpoint_history_fact_id}`]
              : [],
          };
        const bucket = rewardBucket(row);
        view.observedAt[bucket.bucketRef] = row.observed_at;
        // A qualification bucket is reported beside the holding, never inside
        // it, so no consumable subtotal can ever include it.
        if (bucket.kind === "qualification")
          view.qualification.push({
            measureRef: bucket.bucketRef,
            programId: bucket.programId,
            metricRef: "reward.qualification-measure",
            quantity: bucket.quantity,
            period: observedAtValue(row.observed_at),
            consumable: false,
            sourceFactRefs: bucket.sourceFactRefs,
          });
        else view.holding.buckets.push(bucket);
      }
      // The first holding alone passes the bound: no page can hold it whole.
      if (views.size === 0 && cutByBound)
        return { refused: "holding_too_large", bucketBound: REWARD_HOLDINGS_BUCKET_BOUND };
      const returned = views.size;
      return {
        rows: [...views.values()],
        coverage: {
          limit: REWARD_HOLDINGS_PAGE_LIMIT,
          truncated: following,
          nextOffset: following ? scope.offset + returned : null,
        },
        stoppedBy: !following ? null : returned === REWARD_HOLDINGS_PAGE_LIMIT ? "limit" : "walk",
      };
    },
    async expiryRules(programId) {
      return (await sql.all<ExpiryRuleSqlRow>(EXPIRY_RULES_SQL, [programId ?? null])).map(
        expiryRule,
      );
    },
    async membership(programId) {
      return (await sql.all<MembershipSqlRow>(MEMBERSHIP_SQL, [programId ?? null])).map(
        membershipState,
      );
    },
    async offers(scope) {
      const rows = await sql.all<ConversionOfferSqlRow>(CONVERSION_OFFERS_SQL, [
        scope.offerId ?? null,
        scope.offset,
      ]);
      const read = page(rows, scope.offset);
      const { offers, withheld } = readConversionOffers(read.rows);
      return {
        rows: offers,
        withheld,
        offerRefs: read.rows.map((row) => `${row.offer_id}@${row.version}`),
        coverage: read.coverage,
      };
    },
  };
}
