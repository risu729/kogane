// Promotion of published balance observations into typed reward bucket claims
// (A11, migration 0033). This job does not parse anything and never touches a
// parser: it reads rows that are already published through the publication
// gate and writes one append-only claim per (source fact, promotion release),
// or one per dated part where the provider splits the whole row by day.
//
// Three rules shape the whole file.
//   * A provider-displayed expiry is carried across exactly as observed, or as
//     `unknown` with a reason code. No deadline is ever predicted here; that is
//     `estimateExpiry` in packages/domain, and its output is a projection.
//   * "Points earned last month" is not a holding. It is promoted as a
//     `qualification` bucket so it stays visible and stays out of every
//     consumable subtotal (docs/balance-presentation.md, addendum 08 §2).
//   * The job is idempotent: `claim_digest` is a digest of the source fact
//     reference, its part and the promotion release, and the insert skips a
//     conflict on that column only (`ON CONFLICT(claim_digest) DO NOTHING`).
//     Re-running it, or running it while another sweep runs, adds nothing new.
//     Any other refusal of the schema raises instead of being skipped, and
//     `promoted` counts the rows the inserts actually wrote.
import { RECRUIT_LIMITED_SITES } from "../../../packages/domain/src/recruit-point.ts";
import { unitScopedEligibilitySql } from "../../../packages/parsers/src/snapshot-query.ts";
import {
  JPOINT_PUBLISHED_COHORT_CTES,
  JPOINT_COHORT_MATCH,
} from "../../../packages/read-model/src/jpoint-history-cohort.ts";
import type { D1Like as RewardReadD1 } from "../../../packages/storage-d1/src/d1.ts";
import type { BucketKind } from "../../../packages/domain/src/rewards.ts";
import { validTemporalValue, type TemporalValue } from "../../../packages/domain/src/time.ts";
import { finishSweepPass, ONE_PAGE_CURSOR_SQL, openSweepTick, shortDigest } from "./sweep-pass.ts";

/** Bump to re-promote every published row under new mapping rules. */
export const REWARD_PROMOTION_RELEASE = "reward-promotion-v3";
/** Eligible, unpromoted rows examined per sweep. */
export const REWARD_PROMOTION_BATCH = 500;

interface D1Like {
  prepare(sql: string): D1PreparedStatement;
  batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]>;
}

/** One promotion rule: which published measure becomes which kind of bucket. */
interface PromotionRule {
  sourceId: string;
  parserName: string;
  metric: string;
  /** Matched against `source_account` when present; the first match wins. */
  sourceAccountPrefix?: string;
  sourceAccountEquals?: string;
  programId: string;
  /**
   * The member holding every bucket of this rule belongs to. It is the
   * programme's account, not the provider's per-bucket display slot: those
   * become bucket references below.
   */
  holdingRef: string | ((sourceAccount: string) => string);
  unitRef: string;
  bucketKind: BucketKind;
  /** The `_kogane.pointType` this rule reads; a row with another number is another rule's. */
  pointType?: number;
  restrictionRefs: string[];
}

/**
 * Only sources whose unit is documented in `docs/sources` are
 * promoted. The order matters: the store-limited prefix must be tried before
 * the general V Point bucket rule, exactly as `classifyBalance` does today.
 */
export const PROMOTION_RULES: readonly PromotionRule[] = [
  {
    sourceId: "epos",
    parserName: "epos-points",
    metric: "displayed_epos_point_total",
    sourceAccountEquals: "epos:member:points:total",
    programId: "program:epos",
    holdingRef: "program:epos:member",
    unitRef: "points:epos",
    bucketKind: "unclassified",
    restrictionRefs: [],
  },
  {
    sourceId: "epos",
    parserName: "epos-prepaid-balance",
    metric: "displayed_epos_prepaid_balance",
    sourceAccountEquals: "epos:member:prepaid",
    programId: "program:epos-prepaid",
    holdingRef: "program:epos-prepaid:member",
    unitRef: "JPY",
    bucketKind: "regular",
    restrictionRefs: [],
  },
  {
    sourceId: "yodobashi",
    parserName: "yodobashi-balance",
    metric: "displayed_yodobashi_gold_points",
    sourceAccountEquals: "yodobashi:member:points",
    programId: "program:yodobashi",
    holdingRef: "program:yodobashi:member",
    unitRef: "points:yodobashi",
    // The page shows one total without a split into regular and limited points.
    bucketKind: "unclassified",
    restrictionRefs: [],
  },
  {
    // Basic points only: the total repeats them, and the reader accepts the
    // limited subtotal only as an explicit zero. `claimParts` splits the row.
    sourceId: "wester",
    parserName: "wester-points-balance",
    metric: "displayed_wester_basic",
    sourceAccountEquals: "wester:member:points:basic",
    programId: "program:wester",
    holdingRef: "program:wester:member",
    unitRef: "points:wester",
    bucketKind: "regular",
    restrictionRefs: [],
  },
  {
    sourceId: "myjcb",
    parserName: "myjcb-jpoint-history",
    metric: "jpoint_acquisition_remaining",
    sourceAccountPrefix: "myjcb:",
    programId: "program:j-point",
    holdingRef: (sourceAccount) =>
      `program:j-point:${sourceAccount.replace(/:acquired:\d{4}-\d{2}-\d{2}$/u, ":total")}`,
    unitRef: "points:j-point",
    bucketKind: "time-limited",
    restrictionRefs: [],
  },
  {
    sourceId: "myjcb",
    parserName: "myjcb-jpoint-balance",
    metric: "displayed_jpoint_total",
    sourceAccountPrefix: "myjcb:",
    programId: "program:j-point",
    holdingRef: (sourceAccount) => `program:j-point:${sourceAccount}`,
    unitRef: "points:j-point",
    bucketKind: "unclassified",
    restrictionRefs: [],
  },
  {
    sourceId: "v-point",
    parserName: "v-point-balance-info",
    metric: "available_point_bucket",
    sourceAccountPrefix: "v-point:store-limited:",
    programId: "program:v-point",
    holdingRef: "program:v-point:member",
    unitRef: "points:v-point",
    bucketKind: "restricted",
    restrictionRefs: ["restriction:v-point:store-limited"],
  },
  {
    sourceId: "v-point",
    parserName: "v-point-balance-info",
    metric: "available_point_bucket",
    // The displayed expiry of a `point_type` 0 bucket moves with activity,
    // which a fixed expiry never does (docs/sources/v-point.md, 2026-12-24).
    pointType: 0,
    programId: "program:v-point",
    holdingRef: "program:v-point:member",
    unitRef: "points:v-point",
    bucketKind: "regular",
    restrictionRefs: [],
  },
  {
    sourceId: "v-point",
    parserName: "v-point-balance-info",
    metric: "available_point_bucket",
    // Any other number has not been observed, so its kind is not named. The
    // number stays in the balance row that source_fact_id refers to.
    programId: "program:v-point",
    holdingRef: "program:v-point:member",
    unitRef: "points:v-point",
    bucketKind: "unclassified",
    restrictionRefs: [],
  },
  {
    sourceId: "v-point",
    parserName: "v-point-smfg-point",
    metric: "displayed_point_balance",
    programId: "program:v-point",
    holdingRef: "program:v-point:member",
    unitRef: "points:v-point",
    // Last month's earnings: a period total, never part of the holding.
    bucketKind: "qualification",
    restrictionRefs: ["measure:v-point:previous-month-earned"],
  },
  {
    sourceId: "v-point-pay",
    parserName: "v-point-pay-notification-event",
    metric: "prepaid_balance_after_event",
    programId: "program:v-point-pay",
    holdingRef: "program:v-point-pay:prepaid-yen",
    unitRef: "JPY",
    bucketKind: "regular",
    restrictionRefs: ["restriction:v-point-pay:prepaid-usage"],
  },
  {
    sourceId: "recruit-point",
    parserName: "recruit-point-balances",
    metric: "displayed_recruit_points",
    sourceAccountEquals: "recruit-point:member:common",
    programId: "program:recruit-point",
    holdingRef: "program:recruit-point:member:common",
    unitRef: "points:recruit-point",
    // The guide describes both regular and campaign common awards. A
    // displayed date does not identify which of those terms apply.
    bucketKind: "unclassified",
    restrictionRefs: [],
  },
  {
    sourceId: "ponta",
    parserName: "ponta-balance",
    metric: "displayed_ponta_points",
    sourceAccountEquals: "ponta:member:points",
    programId: "program:ponta",
    holdingRef: "program:ponta:member",
    unitRef: "points:ponta",
    // The passbook shows one amount without naming regular or limited points.
    bucketKind: "unclassified",
    restrictionRefs: [],
  },
  ...RECRUIT_LIMITED_SITES.map(({ key }): PromotionRule => ({
    sourceId: "recruit-point",
    parserName: "recruit-point-balances",
    metric: "displayed_site_limited_points",
    sourceAccountEquals: "recruit-point:member:limited:" + key,
    programId: "program:recruit-point",
    holdingRef: "program:recruit-point:member:limited:" + key,
    unitRef: "points:recruit-point",
    bucketKind: "restricted",
    restrictionRefs: ["restriction:recruit-point:site:" + key],
  })),
  {
    sourceId: "mobile-suica",
    parserName: "mobile-suica-sf-history",
    metric: "sf_balance_after_transaction",
    sourceAccountEquals: "mobile-suica:sf",
    programId: "program:mobile-suica-sf",
    holdingRef: "program:mobile-suica-sf:sf",
    unitRef: "JPY",
    bucketKind: "regular",
    restrictionRefs: ["restriction:mobile-suica:sf-usage"],
  },
];

interface CandidateRow {
  id: number;
  parse_run_id: number;
  source_id: string;
  parser_name: string;
  source_account: string;
  metric: string;
  instrument: string;
  observed_at: string | null;
  as_of: string | null;
  extra_json: string;
  decimal_status: "exact" | "missing" | "unparsed" | "conflict" | null;
  coefficient: string | null;
  scale: number | null;
}

// `parser_name` on a parse run carries no version suffix; the eligibility
// filter is the publication projection plus the same successful-run predicate
// every other reader uses (docs/publication-gate.md).
// Apply the same source/parser/measure/account/unit eligibility before LIMIT.
// Otherwise an all-ineligible page never writes a claim and the derived cursor
// cannot advance. Values come from the mapping rules and remain SQL bindings.
const candidateBindings: string[] = [];
/** Each rule parser's own binding, once: the parsers the candidate walk starts from. */
const candidateParsers = new Map<string, string>();
const candidateScope = PROMOTION_RULES.map((rule) => {
  const parameter = (value: string) => {
    candidateBindings.push(value);
    return `?${candidateBindings.length + 2}`;
  };
  const source = parameter(rule.sourceId);
  const parser = parameter(rule.parserName);
  if (!candidateParsers.has(rule.parserName)) candidateParsers.set(rule.parserName, parser);
  const clauses = [
    `a.source_id=${source}`,
    `p.parser_name=${parser}`,
    `b.metric=${parameter(rule.metric)}`,
  ];
  if (rule.sourceAccountPrefix) {
    const prefix = parameter(rule.sourceAccountPrefix);
    clauses.push(`substr(b.source_account,1,length(${prefix}))=${prefix}`);
  }
  if (rule.sourceAccountEquals)
    clauses.push(`b.source_account=${parameter(rule.sourceAccountEquals)}`);
  if (rule.sourceId === "ponta") clauses.push(`b.instrument=${parameter("PONTA_POINT")}`);
  if (rule.sourceId === "recruit-point") clauses.push(`b.instrument=${parameter("RECRUIT_POINT")}`);
  if (rule.sourceId === "yodobashi")
    clauses.push(`b.instrument=${parameter("YODOBASHI_GOLD_POINT")}`);
  if (rule.sourceId === "wester") clauses.push(`b.instrument=${parameter("WESTER_POINT")}`);
  if (rule.unitRef === "JPY") clauses.push(`b.instrument=${parameter("JPY")}`);
  if (rule.programId === "program:epos") clauses.push(`b.instrument=${parameter("EPOS_POINT")}`);
  if (rule.programId === "program:j-point") {
    clauses.push(`b.instrument=${parameter("J_POINT")}`);
    // GLOB, not LIKE: LIKE ignores ASCII case, and a row this read selects but
    // `matches` skips is never claimed, so it would head every page for good.
    // For the same reason both filters check all that `matches` checks. The
    // length allows a connection of 1 to 64 characters between the fixed
    // prefix (6) and suffix (28 with the date, 14 for the total), so the
    // middle `substr` is exactly the connection. SQLite's `length`, `substr`
    // and GLOB stop at a NUL character while `matches` reads the whole text,
    // so the byte length must equal the character length (which also holds
    // only for ASCII). The date's digits are a pattern of their own: D1
    // refuses a GLOB pattern longer than 50 bytes.
    if (rule.parserName === "myjcb-jpoint-history") {
      clauses.push(`b.source_account GLOB ${parameter("myjcb:*:j-point:acquired:????-??-??")}`);
      clauses.push(
        `length(b.source_account) BETWEEN 35 AND 98 AND length(CAST(b.source_account AS BLOB))=length(b.source_account) AND substr(b.source_account,7,length(b.source_account)-34) NOT GLOB '*[^a-z0-9-]*' AND substr(b.source_account,7,1) GLOB '[a-z0-9]' AND substr(b.source_account,-10) GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'`,
      );
      clauses.push(`EXISTS (SELECT 1 FROM parse_coverage_claims hc WHERE hc.parse_run_id=p.id
        AND hc.completeness='complete' AND hc.membership_complete=1 AND hc.failure_cause IS NULL)`);
      clauses.push(`EXISTS (SELECT 1 FROM jpoint_histories h JOIN jpoint_totals t ON ${JPOINT_COHORT_MATCH}
        WHERE h.parse_run_id=p.id)`);
    } else {
      clauses.push(`b.source_account GLOB ${parameter("myjcb:*:j-point:total")}`);
      clauses.push(
        `length(b.source_account) BETWEEN 21 AND 84 AND length(CAST(b.source_account AS BLOB))=length(b.source_account) AND substr(b.source_account,7,length(b.source_account)-20) NOT GLOB '*[^a-z0-9-]*' AND substr(b.source_account,7,1) GLOB '[a-z0-9]'`,
      );
    }
  }
  return `(${clauses.join(" AND ")})`;
}).join(" OR ");

// The walk starts from the published parses of the rules' own parsers and
// probes each one's balance rows, instead of walking every balance row ever
// stored to keep the few a rule maps. `candidateScope` still decides: a
// publication names its parse run's own parser (the triggers of migration
// 0026), so the parser list drops only rows no rule can match. The `coalesce`
// predicate is always true and matches the partial index of migration 0108,
// which keeps that index out of the plans of other statements. The read still
// grows with the rule parsers' own history (ADR 0129, amendment 2026-12-24).
//
// The newest capture comes first. While a new release re-promotes the whole
// store over many ticks, a slot is then either not claimed yet or shows its
// newest amount, not an older one as current. Rows of one capture stay in id
// order, because the reader breaks their tie by the later claim.
const CANDIDATE_SQL = `WITH ${JPOINT_PUBLISHED_COHORT_CTES}
 SELECT b.id,b.parse_run_id,a.source_id,p.parser_name,b.source_account,b.metric,
 b.instrument,b.observed_at,b.as_of,b.extra_json,
 d.status AS decimal_status,d.coefficient,d.scale
 FROM published_parse_runs pub
 CROSS JOIN balance_observations b ON b.parse_run_id=pub.parse_run_id
 JOIN parse_runs p ON p.id=b.parse_run_id
 JOIN observation_fetch_artifacts a ON a.id=p.fetch_artifact_id
 JOIN observation_fetch_runs f ON f.id=a.fetch_run_id
 LEFT JOIN observation_decimal_values d
   ON d.kind='balance' AND d.observation_id=b.id AND d.policy_version='decimal-v1'
 WHERE coalesce(pub.parser_name,pub.parse_run_id) IS NOT NULL
 AND pub.parser_name IN (${[...candidateParsers.values()].join(",")})
 AND ((f.status='success' AND f.failure_count=0) OR (
   ((a.source_id='myjcb' AND p.parser_name IN ('myjcb-jpoint-balance','myjcb-jpoint-history') AND a.dataset IN ('jpoint-balance','jpoint-history'))
    OR (a.source_id='epos' AND ((a.dataset='points' AND p.parser_name='epos-points') OR (a.dataset='prepaid-balance' AND p.parser_name='epos-prepaid-balance')))
    OR (a.source_id='wester' AND a.dataset='points-balance' AND p.parser_name='wester-points-balance'))
   AND ${unitScopedEligibilitySql("f", "a")})) AND (${candidateScope})
 AND NOT EXISTS (
   SELECT 1 FROM reward_bucket_claims_v2 claimed
   WHERE claimed.source_fact_kind='balance' AND claimed.source_fact_id=b.id
     AND claimed.promotion_release=?1
 )
 ORDER BY coalesce(b.observed_at,b.as_of) DESC,b.id LIMIT ?2`;

/** The exact bounded candidate read shared by promotion and pending-input checks. */
export function rewardCandidateQuery(
  release: string,
  limit: number,
): { sql: string; bindings: readonly (string | number)[] } {
  return { sql: CANDIDATE_SQL, bindings: [release, limit, ...candidateBindings] };
}

const CURSOR_SQL = `SELECT COALESCE(MAX(source_fact_id),0) AS cursor FROM reward_bucket_claims_v2
 WHERE source_fact_kind='balance' AND promotion_release=?1`;

/**
 * One claim. The conflict target is `claim_digest`, the only key a retry or a
 * concurrent sweep can hit (`id` is never supplied, and the table has no other
 * unique key). Unlike `OR IGNORE`, which SQLite also applies to CHECK and NOT
 * NULL failures, a claim the schema refuses for any other reason raises; it is
 * never skipped with `changes=0`.
 */
export const REWARD_CLAIM_INSERT_SQL = `INSERT INTO reward_bucket_claims_v2
 (claim_digest,parse_run_id,source_fact_kind,source_fact_id,program_id,holding_ref,bucket_ref,
  bucket_kind,restriction_refs_json,unit_ref,quantity_coefficient,quantity_scale,quantity_status,
  observed_expiry_json,observed_at,promotion_release,recorded_at)
 VALUES(?1,?2,'balance',?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16)
 ON CONFLICT(claim_digest) DO NOTHING`;

/**
 * A claim batch the schema refused (a CHECK, NOT NULL, foreign key or trigger
 * failure). The scheduler records this class, matched by identity, as the
 * lane's failure code `RewardClaimWriteRefused` (`LANE_ERROR_CLASSES`, worker.ts);
 * the SQLite text is dropped, never kept or logged.
 */
export class RewardClaimWriteRefused extends Error {}

const CONSTRAINT_FAILURE = /constraint failed|SQLITE_CONSTRAINT/u;

function matches(rule: PromotionRule, row: CandidateRow): boolean {
  if (rule.sourceId !== row.source_id || rule.metric !== row.metric) return false;
  if (rule.sourceId === "ponta" && row.instrument !== "PONTA_POINT") return false;
  if (rule.sourceId === "recruit-point" && row.instrument !== "RECRUIT_POINT") return false;
  if (rule.sourceId === "yodobashi" && row.instrument !== "YODOBASHI_GOLD_POINT") return false;
  if (rule.sourceId === "wester" && row.instrument !== "WESTER_POINT") return false;
  if (rule.parserName !== row.parser_name) return false;
  if (rule.programId === "program:epos" && row.instrument !== "EPOS_POINT") return false;
  if (rule.sourceAccountPrefix && !row.source_account.startsWith(rule.sourceAccountPrefix))
    return false;
  if (rule.sourceAccountEquals && row.source_account !== rule.sourceAccountEquals) return false;
  if (rule.pointType !== undefined && koganeField(row.extra_json, "pointType") !== rule.pointType)
    return false;
  if (
    rule.programId === "program:j-point" &&
    (!(
      rule.parserName === "myjcb-jpoint-history"
        ? /^myjcb:[a-z0-9][a-z0-9-]{0,63}:j-point:acquired:\d{4}-\d{2}-\d{2}$/u
        : /^myjcb:[a-z0-9][a-z0-9-]{0,63}:j-point:total$/u
    ).test(row.source_account) ||
      row.instrument !== "J_POINT")
  )
    return false;
  return true;
}

const COMPACT = /^(20\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])$/u;
const DASHED = /^(20\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/u;
const SLASHED = /^(20\d{2})\/(0?[1-9]|1[0-2])\/(0?[1-9]|[12]\d|3[01])$/u;
const JAPANESE = /^(20\d{2})年(0?[1-9]|1[0-2])月(0?[1-9]|[12]\d|3[01])日$/u;

/**
 * The provider's own expiry text, converted to a local date only when it is
 * unambiguously one. Anything else becomes `unknown` with a reason code: an
 * unreadable expiry is never dropped and never guessed, so the row still
 * appears in a deadline-ordered list as "not confirmed" (addendum 08 §8).
 */
export function observedExpiry(text: unknown, zone: string): TemporalValue | null {
  if (typeof text !== "string" || text.trim() === "") return null;
  const value = text.trim();
  for (const pattern of [COMPACT, DASHED, SLASHED, JAPANESE]) {
    const match = pattern.exec(value);
    if (!match) continue;
    const iso = `${match[1]}-${match[2]!.padStart(2, "0")}-${match[3]!.padStart(2, "0")}`;
    const candidate: TemporalValue = {
      kind: "local-date",
      value: iso,
      zone,
      basis: "provider",
    };
    return validTemporalValue(candidate)
      ? candidate
      : { kind: "unknown", reasonCode: "provider_expiry_not_a_calendar_date" };
  }
  return { kind: "unknown", reasonCode: "provider_expiry_unparsed" };
}

function koganeField(extraJson: string, field: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(extraJson);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object") return undefined;
  const kogane = (parsed as Record<string, unknown>)._kogane;
  if (kogane === null || typeof kogane !== "object") return undefined;
  return (kogane as Record<string, unknown>)[field];
}

function bucketExpiry(rule: PromotionRule, row: CandidateRow): TemporalValue | null {
  if (rule.parserName === "myjcb-jpoint-history") {
    const expiry = koganeField(row.extra_json, "observedExpiry");
    return validTemporalValue(expiry)
      ? expiry
      : { kind: "unknown", reasonCode: "provider_expiry_unparsed" };
  }
  if (rule.sourceId === "v-point")
    return observedExpiry(koganeField(row.extra_json, "expiration"), "Asia/Tokyo");
  // The through-day is shown for the whole total, not for one lot of it.
  if (rule.sourceId === "yodobashi")
    return observedExpiry(koganeField(row.extra_json, "displayedExpiry"), "Asia/Tokyo");
  // Ponta's two display strings carry brackets and a suffix; the parser joined
  // them into one civil day.
  if (rule.sourceId === "ponta")
    return observedExpiry(koganeField(row.extra_json, "validThrough"), "Asia/Tokyo");
  // A restricted site's earliest expiry cannot date its entire quantity. The
  // expiry list shows it apart, without a quantity (`captureProviderExpirySections`).
  if (
    rule.sourceId === "recruit-point" &&
    rule.sourceAccountEquals === "recruit-point:member:common"
  )
    return observedExpiry(koganeField(row.extra_json, "displayedExpiry"), "Asia/Tokyo");
  return null;
}

interface ClaimPart {
  /** Appended to the bucket reference of the row, and to its claim's digest. */
  suffix: string;
  status: NonNullable<CandidateRow["decimal_status"]>;
  coefficient: string | null;
  scale: number | null;
  expiry: TemporalValue | null;
}

/**
 * The claims one balance row becomes: one, except for the WESTER basic
 * subtotal, whose dated rows are a complete split of it (ADR 0145). Each is a
 * bucket named by its place on the page, so the next capture's row replaces it
 * whatever day it shows. The reader accepts exactly two dated rows, so no place
 * is left behind with an old amount.
 *
 * A day this job cannot read is kept as `unknown`, like any other displayed
 * expiry. `null` when the two rows or a quantity are missing: the parser writes
 * both or refuses the capture, and half a split must not be published.
 */
function claimParts(rule: PromotionRule, row: CandidateRow): ClaimPart[] | null {
  if (rule.sourceId === "wester") {
    const dated = koganeField(row.extra_json, "validThroughRows");
    if (!Array.isArray(dated) || dated.length !== 2) return null;
    const parts: ClaimPart[] = [];
    for (const entry of dated as ({ quantity?: unknown; validThrough?: unknown } | null)[]) {
      const quantity = entry?.quantity;
      if (typeof quantity !== "string" || !/^[1-9]\d*$/u.test(quantity)) return null;
      parts.push({
        suffix: `:row-${parts.length + 1}`,
        status: "exact",
        coefficient: quantity,
        scale: 0,
        expiry: observedExpiry(entry?.validThrough, "Asia/Tokyo") ?? {
          kind: "unknown",
          reasonCode: "provider_expiry_unparsed",
        },
      });
    }
    return parts;
  }
  return [
    {
      suffix: "",
      status: row.decimal_status ?? "unparsed",
      coefficient: row.coefficient,
      scale: row.scale,
      expiry: bucketExpiry(rule, row),
    },
  ];
}

async function digest(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** A bounded promotion must finish before a new READ input is sealed.
 * Reuse the promoter's own eligibility/anti-join; a claim id high-water is
 * not a proof that a current source set has been promoted (late publication).
 */
export async function rewardPromotionPending(db: Pick<RewardReadD1, "prepare">): Promise<boolean> {
  const query = rewardCandidateQuery(REWARD_PROMOTION_RELEASE, 1);
  const row = await db
    .prepare(query.sql)
    .bind(...query.bindings)
    .first<{ id: number }>();
  return row !== null;
}

export interface RewardPromotionResult {
  enabled: true;
  /** Candidates the bounded read returned. */
  scanned: number;
  /** Claims this sweep wrote: the inserts' own `changes`, not the attempts. */
  promoted: number;
  /** Claims already present under the same `claim_digest` (a concurrent sweep wrote them). */
  known: number;
  /** Candidates no promotion rule maps, or whose instrument disagrees with the rule's unit. */
  skipped: number;
  /**
   * Candidates whose decimal row says `exact` without a coefficient and scale,
   * which the claim table's quantity CHECK refuses, and WESTER subtotals
   * without two dated rows that have a quantity. Nothing is written for
   * them, so they stay candidates and are counted again on every sweep.
   */
  quantity_incomplete: number;
  cursor: number;
  release: string;
}

/**
 * One bounded promotion sweep. Returns counts and identifiers only; no amount,
 * account label or provider text is ever logged.
 */
export async function promoteRewardClaims(
  db: D1Like,
  options: { limit?: number; release?: string; now?: string } = {},
): Promise<RewardPromotionResult> {
  const release = options.release ?? REWARD_PROMOTION_RELEASE;
  const limit = Math.min(Math.max(options.limit ?? REWARD_PROMOTION_BATCH, 1), 5_000);
  const now = options.now ?? new Date().toISOString();
  const start = await db.prepare(CURSOR_SQL).bind(release).first<{ cursor: number }>();
  const from = start?.cursor ?? 0;
  // Claims are the durable completion record. A lower-id observation may
  // become published after a higher-id one, so a high-water id cannot decide
  // eligibility; the indexed anti-join also makes retries idempotent.
  const query = rewardCandidateQuery(release, limit);
  const rows = await db
    .prepare(query.sql)
    .bind(...query.bindings)
    .all<CandidateRow>();
  const batches: D1PreparedStatement[][] = [];
  let cursor = from;
  let skipped = 0;
  let quantityIncomplete = 0;
  for (const row of rows.results) {
    cursor = Math.max(cursor, row.id);
    const rule = PROMOTION_RULES.find((candidate) => matches(candidate, row));
    if (!rule) {
      skipped += 1;
      continue;
    }
    // The programme decides the unit; a provider instrument label that
    // disagrees is a mapping error, not something to reconcile silently.
    if (rule.unitRef === "JPY" && row.instrument !== "JPY") {
      skipped += 1;
      continue;
    }
    const parts = claimParts(rule, row);
    // The claim's quantity CHECK, decided before the write: a candidate the
    // schema would refuse is counted by name and passed, so it can neither
    // abort the batch of every other candidate nor vanish uncounted. CORE's
    // decimal CHECK forbids such a row, so a migrated store never yields one.
    // An unreadable split of a dated subtotal is counted the same way.
    if (
      parts === null ||
      parts.some(
        (part) => part.status === "exact" && (part.coefficient === null || part.scale === null),
      )
    ) {
      quantityIncomplete += 1;
      continue;
    }
    const claims: D1PreparedStatement[] = [];
    for (const part of parts) {
      const claimDigest = await digest(
        `balance:${row.id}:${rule.programId}:${row.source_account}${part.suffix}:${release}`,
      );
      claims.push(
        db.prepare(REWARD_CLAIM_INSERT_SQL).bind(
          claimDigest,
          row.parse_run_id,
          row.id,
          rule.programId,
          typeof rule.holdingRef === "function"
            ? rule.holdingRef(row.source_account)
            : rule.holdingRef,
          // The provider's own display slot. A V Point array index is not a
          // durable account id (docs/sources/v-point.md §4.1), so a reader
          // takes the newest claim per slot rather than treating each claim as
          // a separate bucket.
          `${rule.programId}:${row.source_account}${part.suffix}`,
          rule.bucketKind,
          JSON.stringify(rule.restrictionRefs),
          rule.unitRef,
          part.status === "exact" ? part.coefficient : null,
          part.status === "exact" ? part.scale : null,
          part.status,
          part.expiry === null ? null : JSON.stringify(part.expiry),
          row.observed_at ?? row.as_of ?? now,
          release,
          now,
        ),
      );
    }
    // One row's claims share a batch: a claimed row is never a candidate again,
    // so a claim lost between two batches would stay missing.
    const open = batches.at(-1);
    if (open && open.length + claims.length <= 50) open.push(...claims);
    else batches.push(claims);
  }
  // D1 batches are bounded by the scan limit above; a `claim_digest` conflict
  // is skipped, so a retry after a partial failure re-inserts nothing. Each
  // statement writes one row or none, so a statement counts once whatever
  // `changes` a trigger adds. A refused batch rolls back as a whole and fails
  // the tick under a closed code; the batches before it stay written.
  let promoted = 0;
  for (const batch of batches) {
    let results: D1Result[];
    try {
      results = await db.batch(batch);
    } catch (error) {
      if (error instanceof Error && CONSTRAINT_FAILURE.test(error.message))
        throw new RewardClaimWriteRefused("reward_claim_write_refused");
      throw error;
    }
    promoted += results.filter((result) => result.meta.changes > 0).length;
  }
  return {
    enabled: true,
    scanned: rows.results.length,
    promoted,
    known: batches.reduce((count, batch) => count + batch.length, 0) - promoted,
    skipped,
    quantity_incomplete: quantityIncomplete,
    cursor,
    release,
  };
}

/** Off unless explicitly enabled; the default deploy promotes nothing. */
export function rewardClaimsEnabled(value: string | undefined): boolean {
  return value === "1" || value === "true";
}

/**
 * The definitions of the views the promotion's code can read, as a digest
 * that `test/sweep-pass.test.ts` checks against the migrated schema: a
 * migration that redefines one moves no revision, so it changes this value,
 * and with it the gate's policy, to read again.
 */
export const REWARD_CLAIMS_VIEWS = "ba736c878b995006";

/**
 * The gate policy of the scheduled promotion (src/sweep-pass.ts): the release,
 * a digest of the candidate statement and its bound values (which carry the
 * promotion rules), and the views it reads.
 */
export async function rewardClaimsPolicy(): Promise<string> {
  const query = rewardCandidateQuery(REWARD_PROMOTION_RELEASE, REWARD_PROMOTION_BATCH);
  const text = `${query.sql}\n${JSON.stringify(query.bindings)}`;
  return `reward-claims-v1+${REWARD_PROMOTION_RELEASE}+sql:${await shortDigest(text)}+views:${REWARD_CLAIMS_VIEWS}`;
}

/**
 * The scheduled lane. `runScheduled` skips it entirely while the flag is off.
 *
 * The candidate read visits every published balance row of the rule parsers,
 * so with nothing to promote it still costs their whole history (and before
 * ADR 0129's amendment of 2026-12-24 it visited every parser's rows: about
 * 187k a tick in production on 2026-11-27). It is a one-page pass of `src/sweep-pass.ts` (migration 0110):
 * a tick whose read returned no candidate marks the CORE revision it started
 * at clean, and later ticks read only the gate row while the revision and the
 * policy stay the same. Everything the read depends on is on the CORE ledger
 * (balance rows, their decimals, parse runs and their publication, coverage
 * claims, fetch run seals, and the claims it writes itself), written before a
 * run is sealed (reports, units, artifacts), or code carried in the policy;
 * it has no clock. Only an empty read closes the gate, so a candidate the
 * rules skip keeps it open, as before. A gated tick reads no cursor and
 * reports 0.
 */
export async function rewardClaimsStage(env: Env): Promise<RewardPromotionResult> {
  const tick = await openSweepTick(
    env.DB,
    "reward_claims",
    await rewardClaimsPolicy(),
    ONE_PAGE_CURSOR_SQL,
  );
  if (tick.skip)
    return {
      enabled: true,
      scanned: 0,
      promoted: 0,
      known: 0,
      skipped: 0,
      quantity_incomplete: 0,
      cursor: 0,
      release: REWARD_PROMOTION_RELEASE,
    };
  const result = await promoteRewardClaims(env.DB);
  if (result.scanned === 0) await finishSweepPass(env.DB, "reward_claims", tick.token);
  return result;
}
