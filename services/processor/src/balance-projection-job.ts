// Builds the latest-balance projection of migration 0030 (review D10/D11,
// addendum A07; unified plan 05, migration 0038). Bounded work per
// invocation, resumable through the snapshot's build cursor, and off unless
// BALANCE_PROJECTION_ENABLED is "1".
//
// The job only writes derived rows. It never touches a Layer A or Layer B
// row, never republishes a parse, and never deletes an observation: a wrong
// projection is repaired by retiring the snapshot and building a new one.
//
// Determinism. A build fixes its input once, at a CORE revision that did not
// move while it was reading (05 §3), stores the canonical bytes of that input
// in the DATA bucket, and resumes from those bytes rather than from CORE's
// current state. The snapshot id is
// `sha256(inputContentDigest ‖ projectionBuildDigest ‖ contractVersion)`
// (05 §4): the content digest says what was read, the build digest says what
// this code would make of it. `sourceRevision` detects and orders change; it
// is never used as the identity, because a write that changes nothing the
// projection reads still moves it.
//
// Completion. A snapshot is sealed and the active pointer switched in one
// batch, under the writer's fence, after the written rows have been verified
// against the build. Only then may the CORE side of a decision be reported
// complete (05 §5); a lost response converges on the next tick by re-reading
// the active pointer instead of rebuilding.

import { snapshotEligibility, type CoverageClaim } from "../../../packages/domain/src/coverage.ts";
import type { BalanceRow } from "../../../packages/observation-shared/src/api-contract.ts";
import {
  projectBalanceRows,
  type BalanceProjectionInput,
} from "../../../packages/observation-shared/src/balance-semantics.ts";
import { resolveFinancialProduct } from "../../../packages/observation-shared/src/financial-products.ts";
import {
  validNormalizedDecimal,
  type NormalizedDecimal,
} from "../../../packages/observation-shared/src/normalized-decimal.ts";
import {
  authorityRank,
  createCoreProjectionSource,
  d1Executor,
  DECIMAL_POLICY_RELEASE,
  LATEST_IDENTITY_RELEASE,
  organizationSql,
  projectionBuildDigest,
  projectionInputManifest,
  projectionRelationsSql,
  readLatestBalanceCandidates,
  ResultLimitExceededError,
  statementMonthKey,
  type CoreRevisionRow,
  type EntityRelationRow,
  type ProjectionCandidate,
  type ProjectionInputs,
  type SnapshotSource,
  type SubjectStatus,
  UNORGANIZED_SUBJECT_PREFIX,
  unorganizedSubjectScopeKey,
} from "../../../packages/read-model/src/index";
import {
  blockedOutcome,
  completedOutcome,
  pendingOutcome,
  retryableOutcome,
  type OutboxProcessor,
} from "./decision-outbox.ts";
// The structural D1 binding the shared CORE package uses (U05); a real
// `D1Database` satisfies it, and typing the projection against it is what
// lets `balanceProjectionOutboxProcessor` be an `OutboxProcessor`.
import { type D1Like } from "../../../packages/storage-d1/src/d1.ts";
import {
  captureDigest,
  fixedInput,
  type CapturedProjectionInput,
  type ProjectionInputStore,
} from "./projection-input.ts";
import { readPublishedSnapshotAt, runReadProjection } from "./read-projection.ts";
import { withSnapshotSelection } from "./snapshot-memo-step.ts";

/** The 5,000 candidate bound of the read model; a larger set is refused, never cut. */
const CANDIDATE_BOUND = 5000;
/** Rows written per invocation, so one cron tick is bounded whatever the size. */
const PROJECTION_WRITE_BUDGET = 1000;
const ORGANIZATION_CHUNK = 500;
const DECIMAL_CHUNK = 80;
/** Coverage claims supporting the current candidates and the newest attempts in their groups. */
const COVERAGE_CLAIM_LIMIT = 5000;
/** Declared relations read per build, and derived relations stored per build. */
const RELATION_ROW_BOUND = 5000;
/** Optimistic input captures before the job yields and waits for a quiet tick. */
const CAPTURE_ATTEMPTS = 3;
/**
 * How long a build waits for identity to organize published parses (ADR
 * 0093's amendment of 2026-12-04, part B). Counted from the oldest
 * publication among the candidates identity has not organized, so builds are
 * held back at most this long however many sources keep publishing; after it
 * the build proceeds and those rows stay unresolved.
 */
export const IDENTITY_WAIT_MS = 6 * 60 * 60 * 1000;
/**
 * A publication time ahead of the capture by more than this is not waited
 * for: the wait must end even if a clock or a stored time is wrong.
 */
const PUBLICATION_SKEW_MS = 5 * 60 * 1000;

/**
 * A declared budget was exceeded. Every one of these is fail-closed: the build
 * refuses and seals nothing rather than sealing a truncated set that looks
 * complete (05 §3). The code travels to the outbox as a `blocked` reason.
 */
class ProjectionBudgetError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = "ProjectionBudgetError";
    this.code = code;
  }
}

export interface BalanceProjectionResult {
  enabled: boolean;
  snapshotId: string | null;
  /**
   * `refused` is a fail-closed budget refusal, `retryable` a transient failure
   * (a lost writer fence, an unreadable stored input) and `pending` a context
   * that would not hold still long enough to be captured. None of them is a
   * completed build.
   */
  status: "skipped" | "unchanged" | "building" | "complete" | "refused" | "retryable" | "pending";
  written: number;
  rowCount: number;
  retired: number;
  reasonCode: string | null;
  /** The CORE revision the fixed input was captured at. */
  sourceRevision: number | null;
  /** Content digest of the fixed input; the first half of the snapshot id. */
  inputDigest: string | null;
  /** Whether the active pointer publishes this snapshot. */
  active: boolean;
}

/** Reads the operator flag as a plain string; the binding type pins the default. */
function projectionFlagOn(env: Env): boolean {
  const flag: string = env.BALANCE_PROJECTION_ENABLED;
  return flag === "1";
}

const skipped = (reasonCode: string | null): BalanceProjectionResult => ({
  enabled: false,
  snapshotId: null,
  status: "skipped",
  written: 0,
  rowCount: 0,
  retired: 0,
  reasonCode,
  sourceRevision: null,
  inputDigest: null,
  active: false,
});

/** A build that did not finish, with the safe code that says why. */
const halted = (
  status: BalanceProjectionResult["status"],
  reasonCode: string,
  snapshotId: string | null = null,
  written = 0,
): BalanceProjectionResult => ({
  enabled: true,
  snapshotId,
  status,
  written,
  rowCount: 0,
  retired: 0,
  reasonCode,
  sourceRevision: null,
  inputDigest: null,
  active: false,
});

interface OrganizationFields {
  account_reference: string | null;
  account_target: string | null;
  account_status: SubjectStatus | null;
  raw_locator: string | null;
  parser_name: string | null;
  artifact_id: number | null;
  parse_run_id: number | null;
  dataset: string | null;
  product_extra: string | null;
  product_currency: string | null;
  product_as_of: string | null;
  product_observed_at: string | null;
  source: string | null;
  source_account: string | null;
}

type CandidateRow = BalanceRow & { measureView: "balances" | "summaries"; latestInGroup: boolean };

/**
 * The candidate set: the rows the reader's latest-balance query returns
 * unfiltered and for each measure view, taken from one flagged read (ADR 0129,
 * slice 1), so the projection holds their union and every view selects the
 * same rows it does today. The read refuses more than 5,000 rows in any one
 * view; the job records that refusal and seals nothing rather than projecting
 * a partial set.
 */
async function readCandidates(db: D1Like, source: SnapshotSource): Promise<CandidateRow[]> {
  let latest: BalanceRow[];
  let balances: BalanceRow[];
  let summaries: BalanceRow[];
  try {
    ({ latest, balances, summaries } = await readLatestBalanceCandidates(d1Executor(db), source));
  } catch (error) {
    // The 5,000-row bound is the read contract, so the job reports the
    // refusal and seals nothing rather than projecting a silently partial set.
    if (error instanceof ResultLimitExceededError)
      throw new ProjectionBudgetError("candidate_limit_exceeded");
    throw error;
  }
  const latestIds = new Set(latest.map((row) => row.id));
  const summaryIds = new Set(summaries.map((row) => row.id));
  const union = new Map<number, CandidateRow>();
  for (const row of [...balances, ...summaries])
    union.set(row.id, {
      ...row,
      measureView: summaryIds.has(row.id) ? "summaries" : "balances",
      latestInGroup: latestIds.has(row.id),
    });
  if (union.size > CANDIDATE_BOUND) throw new ProjectionBudgetError("candidate_limit_exceeded");
  return [...union.values()].sort((a, b) => a.id - b.id);
}

async function readOrganization(
  db: D1Like,
  ids: readonly number[],
): Promise<Map<number, OrganizationFields>> {
  const sql = organizationSql("latest");
  const found = new Map<number, OrganizationFields>();
  for (let start = 0; start < ids.length; start += ORGANIZATION_CHUNK) {
    const refs = ids
      .slice(start, start + ORGANIZATION_CHUNK)
      .map((id) => ({ kind: "balance" as const, id }));
    const result = await db
      .prepare(sql)
      .bind(JSON.stringify(refs))
      .all<OrganizationFields & { observation_id: number }>();
    // The organization query returns one row per instrument use; the account
    // and product columns repeat, so the first row of an observation is enough.
    for (const row of result.results)
      if (!found.has(row.observation_id)) found.set(row.observation_id, row);
  }
  return found;
}

interface OriginRow {
  observation_id: number;
  parse_run_id: number;
  fetch_artifact_id: number;
  dataset: string | null;
  /** The artifact's fetch unit key; '' when the artifact has no fetch unit. */
  unit: string;
}

/** Parse, artifact, dataset and fetch unit of each candidate, straight from Layer B. */
async function readOrigins(db: D1Like, ids: readonly number[]): Promise<Map<number, OriginRow>> {
  const found = new Map<number, OriginRow>();
  for (let start = 0; start < ids.length; start += ORGANIZATION_CHUNK) {
    const page = ids.slice(start, start + ORGANIZATION_CHUNK);
    const result = await db
      .prepare(
        `SELECT b.id AS observation_id, b.parse_run_id, p.fetch_artifact_id, fa.dataset,
           coalesce(fa.fetch_unit_key,'') AS unit
         FROM balance_observations b
         JOIN parse_runs p ON p.id = b.parse_run_id
         JOIN observation_fetch_artifacts fa ON fa.id = p.fetch_artifact_id
         WHERE b.id IN (SELECT value FROM json_each(?1))`,
      )
      .bind(JSON.stringify(page))
      .all<OriginRow>();
    for (const row of result.results) found.set(row.observation_id, row);
  }
  return found;
}

async function readDecimals(
  db: D1Like,
  ids: readonly number[],
): Promise<Map<number, NormalizedDecimal>> {
  const found = new Map<number, NormalizedDecimal>();
  for (let start = 0; start < ids.length; start += DECIMAL_CHUNK) {
    const page = ids.slice(start, start + DECIMAL_CHUNK);
    const result = await db
      .prepare(
        `SELECT observation_id,policy_version AS policyVersion,status,coefficient,scale,basis
         FROM observation_decimal_values
         WHERE kind='balance' AND policy_version='${DECIMAL_POLICY_RELEASE}'
           AND observation_id IN (${page.map(() => "?").join(",")})`,
      )
      .bind(...page)
      .all<NormalizedDecimal & { observation_id: number }>();
    for (const row of result.results) {
      const { observation_id, ...value } = row;
      if (validNormalizedDecimal(value)) found.set(observation_id, value);
    }
  }
  return found;
}

/** The coverage group of one (source, dataset, fetch unit); '' stands for an absent part. */
function coverageGroupKey(sourceId: string, dataset: string, unit: string): string {
  return JSON.stringify([sourceId, dataset, unit]);
}

interface CoverageFacts {
  /** Per (source, dataset, unit): the newest published claim and whether it re-observed. */
  groups: Map<string, { parseRunId: number; replacesPrevious: boolean; reasonCode: string }>;
  /** Per parse run: the weakest completeness its own claims declare. */
  byParseRun: Map<number, { completeness: "complete" | "partial" | "unknown"; reasonCode: string }>;
}

// A candidate needs its own claims and the newest published attempt in
// its (source, dataset, unit), including a failed attempt with no balance.
// CORE 0132 indexes those attempts by parse id. The last two sort keys
// retain the previous reverse walk of parse_coverage_claims_parse_run
// (scope_key, then rowid) for parses with several claims.
//
// Two parsers read one St.George snapshot, and CORE 0046 lets only
// st-george-balances establish balance membership. The history parse of a
// snapshot whose balances parse is indexed is not an attempt to read balances:
// that sibling states the outcome (ADR 0001, amendment 2026-12-23).
export const BALANCE_COVERAGE_SQL = `WITH origins AS MATERIALIZED (
  SELECT DISTINCT b.parse_run_id, fa.source_id, coalesce(fa.dataset,'') dataset_key,
         coalesce(fa.fetch_unit_key,'') unit_key
  FROM json_each(?1) requested
  CROSS JOIN balance_observations b ON b.id=requested.value
  CROSS JOIN parse_runs p ON p.id=b.parse_run_id
  CROSS JOIN observation_fetch_artifacts fa ON fa.id=p.fetch_artifact_id
), requested_groups AS (
  SELECT DISTINCT source_id,dataset_key,unit_key FROM origins
), needed AS MATERIALIZED (
  SELECT parse_run_id FROM origins
  UNION
  SELECT (SELECT s.parse_run_id FROM balance_coverage_scopes s
          WHERE s.source_id=g.source_id AND s.dataset_key=g.dataset_key AND s.unit_key=g.unit_key
            AND (s.parser_name<>'st-george-transactions'
              OR NOT EXISTS (SELECT 1 FROM balance_coverage_scopes sibling
                WHERE sibling.fetch_artifact_id=s.fetch_artifact_id
                  AND sibling.parser_name='st-george-balances'))
          ORDER BY s.parse_run_id DESC LIMIT 1)
  FROM requested_groups g
)
SELECT c.parse_run_id, c.claim_id, c.scope_key, c.mode, c.completeness,
    c.membership_complete, c.observed_count, c.expected_count, c.evidence_refs_json,
    c.policy_version, c.failure_cause, c.absence_meaning,
    fa.source_id, coalesce(fa.dataset,'') AS dataset, coalesce(fa.fetch_unit_key,'') AS unit
  FROM needed n
  CROSS JOIN parse_coverage_claims c ON c.parse_run_id=n.parse_run_id
  CROSS JOIN published_parse_runs pub ON pub.parse_run_id=c.parse_run_id
  CROSS JOIN parse_runs p ON p.id=c.parse_run_id
  CROSS JOIN observation_fetch_artifacts fa ON fa.id=p.fetch_artifact_id
  ORDER BY c.parse_run_id DESC,c.scope_key DESC,c.id DESC LIMIT ${COVERAGE_CLAIM_LIMIT + 1}`;

interface CoverageRow {
  parse_run_id: number;
  claim_id: string;
  scope_key: string;
  mode: CoverageClaim["mode"];
  completeness: CoverageClaim["completeness"];
  membership_complete: number;
  observed_count: number;
  expected_count: number | null;
  evidence_refs_json: string;
  policy_version: string;
  failure_cause: CoverageClaim["failureCause"];
  absence_meaning: CoverageClaim["absenceMeaning"];
  source_id: string;
  dataset: string;
  unit: string;
}

export async function readBalanceCoverage(
  db: D1Like,
  ids: readonly number[],
): Promise<CoverageFacts> {
  const result = await db
    .prepare(BALANCE_COVERAGE_SQL)
    .bind(JSON.stringify(ids))
    .all<CoverageRow>();
  // One row over the bound: a supporting set that does not fit is refused
  // like the candidate set, never silently cut to size (05 §3).
  if (result.results.length > COVERAGE_CLAIM_LIMIT)
    throw new ProjectionBudgetError("coverage_claim_budget_exceeded");
  const groups: CoverageFacts["groups"] = new Map();
  const byParseRun: CoverageFacts["byParseRun"] = new Map();
  for (const row of result.results) {
    const claim: CoverageClaim = {
      claimId: row.claim_id,
      scopeKey: row.scope_key,
      mode: row.mode,
      completeness: row.completeness,
      membershipComplete: row.membership_complete === 1,
      observedCount: row.observed_count,
      expectedCount: row.expected_count,
      evidenceRefs: [],
      policyVersion: row.policy_version,
      failureCause: row.failure_cause,
      absenceMeaning: row.absence_meaning,
    };
    const eligibility = snapshotEligibility(claim);
    const key = coverageGroupKey(row.source_id, row.dataset, row.unit);
    const current = groups.get(key);
    if (!current || row.parse_run_id > current.parseRunId)
      groups.set(key, {
        parseRunId: row.parse_run_id,
        replacesPrevious: eligibility.replacesPrevious,
        reasonCode: eligibility.reasonCode,
      });
    const existing = byParseRun.get(row.parse_run_id);
    const weakest =
      row.completeness === "unknown" || existing?.completeness === "unknown"
        ? "unknown"
        : row.completeness === "partial" || existing?.completeness === "partial"
          ? "partial"
          : "complete";
    byParseRun.set(row.parse_run_id, { completeness: weakest, reasonCode: eligibility.reasonCode });
  }
  return { groups, byParseRun };
}

// The newest decision of each relation triple: a later rejection withdraws an
// earlier acceptance (ADR 0001's amendment of 2026-11-06).
const RELATION_SQL = projectionRelationsSql(RELATION_ROW_BOUND);

/**
 * The declared relations of one build, the current row of each triple; over
 * the bound (current triples) is a refusal, not a cut.
 */
async function readRelationRows(db: D1Like): Promise<EntityRelationRow[]> {
  const rows = await db.prepare(RELATION_SQL).all<EntityRelationRow>();
  if (rows.results.length > RELATION_ROW_BOUND)
    throw new ProjectionBudgetError("relation_budget_exceeded");
  return rows.results;
}

/**
 * Scope key of one candidate row: the provider coordinates that make it a
 * distinct measurement. It is a projection key, never a cursor value. A
 * statement-month total adds its statement month (`statementMonthKey`) and
 * its observation, so each row the request-time summaries view shows is its
 * own row here too: one month is no longer kept and the rest dropped as
 * repeats, and neither is a second item of one capture that names the same
 * month, which shares the month's adoption target and contends there
 * (ADR 0001's amendment of 2026-12-01). Every other key is unchanged.
 */
function statementMonthParts(month: string | null, id: number): string[] {
  if (month === null) return [];
  const observation = `observation:${String(id)}`;
  return month === observation ? [month] : [month, observation];
}

function scopeKeyFor(row: CandidateRow, dataset: string | null): string {
  const month = statementMonthKey({
    sourceId: row.source_id,
    parserName: row.parser.split("@")[0] ?? "",
    metric: row.metric,
    asOf: row.as_of,
    observationId: row.id,
  });
  return [
    "bal",
    row.source_id,
    dataset ?? "",
    row.parser.split("@")[0] ?? "",
    row.source_account,
    row.metric,
    row.instrument,
    ...statementMonthParts(month, row.id),
  ].join("");
}

/**
 * The scope adoption reasons about. An identity-resolved account reference is
 * the scope other routes can be related to, so a decision recorded against
 * `source_account:<id>` in migration 0029 lines up with it. Without a
 * reference the observation is unorganized: its `source-local:` scope stays
 * outside every disjointness policy (SC06; ADR 0093's amendment of
 * 2026-12-04, `distinct-identified-accounts-v4`).
 */
function subjectScopeFor(row: CandidateRow, organization: OrganizationFields | undefined): string {
  const reference = organization?.account_reference;
  return reference
    ? `source_account:${reference}`
    : unorganizedSubjectScopeKey(row.source_id, row.source_account);
}

function projectionInput(
  row: CandidateRow,
  organization: OrganizationFields | undefined,
): BalanceProjectionInput & { row: CandidateRow } {
  const parserName = row.parser.split("@")[0] ?? "";
  const rawLocator = organization?.raw_locator ?? null;
  const product =
    organization &&
    organization.parse_run_id !== null &&
    organization.artifact_id !== null &&
    rawLocator
      ? resolveFinancialProduct({
          parserName: organization.parser_name ?? parserName,
          asOf: organization.product_as_of ?? null,
          observedAt: organization.product_observed_at ?? null,
          kind: "balance",
          id: row.id,
          parseRunId: organization.parse_run_id,
          artifactId: organization.artifact_id,
          rawLocator,
          sourceId: organization.source ?? row.source_id,
          dataset: organization.dataset ?? "",
          sourceAccount: organization.source_account ?? row.source_account,
          currency: organization.product_currency ?? row.instrument,
          subject: null,
          extra: JSON.parse(organization.product_extra ?? "{}") as unknown,
        })
      : null;
  return {
    row,
    id: row.id,
    sourceId: row.source_id,
    parserName,
    metric: row.metric,
    sourceAccount: row.source_account,
    accountReference: organization?.account_reference ?? null,
    accountTarget: organization?.account_target ?? null,
    currency: row.instrument,
    amountMinor: row.amount_minor,
    amountText: row.amount_text,
    artifactId: organization?.artifact_id ?? null,
    parseRunId: organization?.parse_run_id ?? null,
    rawLocator,
    asOf: row.as_of,
    observedAt: row.observed_at,
    product,
  };
}

/**
 * Candidate assembly. Witness bundling reuses `projectBalanceRows` exactly as
 * the current API does, so the strict same-provider-witness rule (identical
 * provider minor units and identical raw text, one identified product, one
 * parse) is unchanged: this PR does not relax it, and disagreeing evidence
 * stays a conflict rather than being collapsed.
 */
async function collectCandidates(db: D1Like): Promise<ProjectionCandidate[]> {
  // The candidates take the current snapshots from the memo (ADR 0129).
  const rows = await withSnapshotSelection(db, (source) => readCandidates(db, source));
  const ids = rows.map((row) => row.id);
  const [organization, origins, decimals, coverage] = await Promise.all([
    readOrganization(db, ids),
    readOrigins(db, ids),
    readDecimals(db, ids),
    readBalanceCoverage(db, ids),
  ]);
  const groups = projectBalanceRows(
    rows.map((row) => projectionInput(row, organization.get(row.id))),
  );
  const candidates: ProjectionCandidate[] = [];
  for (const group of groups) {
    const row = group.representative.row;
    const fields = organization.get(row.id);
    // Provenance comes from Layer B, not from the identity read: a row the
    // identity pipeline has not organized still has a parse, an artifact and
    // a dataset, and its freshness must not depend on that.
    const origin = origins.get(row.id);
    const dataset = origin?.dataset ?? null;
    const parseRunId = origin?.parse_run_id ?? 0;
    const claim = coverage.byParseRun.get(parseRunId);
    // The newest attempt over this candidate's own fetch unit: a unit of
    // the same dataset is another connection or card, whose attempts can
    // neither re-observe this scope nor fail to (the latest-balance query
    // keys a measurement by its unit for the same reason).
    const newest = coverage.groups.get(
      coverageGroupKey(row.source_id, dataset ?? "", origin?.unit ?? ""),
    );
    const stale =
      newest !== undefined && !newest.replacesPrevious && newest.parseRunId > parseRunId;
    candidates.push({
      scopeKey: scopeKeyFor(row, dataset),
      subjectScopeKey: subjectScopeFor(row, fields),
      subjectStatus: fields?.account_status ?? "unresolved",
      observationId: row.id,
      parseRunId,
      fetchArtifactId: origin?.fetch_artifact_id ?? 0,
      sourceId: row.source_id,
      sourceAccount: row.source_account,
      parser: row.parser,
      parserName: row.parser.split("@")[0] ?? "",
      metric: row.metric,
      instrument: row.instrument,
      amountMinor: row.amount_minor,
      amountText: row.amount_text,
      asOf: row.as_of,
      observedAt: row.observed_at,
      normalized: decimals.get(row.id) ?? {
        policyVersion: "decimal-v1",
        status: "missing",
        coefficient: null,
        scale: null,
        basis: "none",
      },
      memberEvidence: group.evidence.map((evidence) => ({
        ref: `balance:${String(evidence.id)}`,
        observationId: evidence.id,
        metric: evidence.metric,
      })),
      witnessConflict: group.conflict,
      // A candidate that survived the dataset's snapshot policy already has
      // complete membership under the existing read contract; a stored
      // coverage claim can only weaken that, never invent it.
      coverage: {
        completeness: claim?.completeness ?? "complete",
        reasonCode: claim?.reasonCode ?? null,
      },
      freshness: stale
        ? { state: "stale", reasonCode: newest.reasonCode }
        : { state: "current", reasonCode: null },
      authorityRank: authorityRank(row.source_id),
      measureView: row.measureView,
      latestInGroup: row.latestInGroup,
      // The current mapping's account entity: two references of one entity
      // are never declared disjoint (ADR 0001's amendment of 2026-11-20).
      accountEntity: fields?.account_target ?? null,
    });
  }
  // Two witnesses of one measurement collapse into one candidate, so the
  // scope key can repeat only if two provider rows are genuinely the same
  // coordinates; the later one is kept out rather than overwriting silently.
  const unique = new Map<string, ProjectionCandidate>();
  for (const candidate of candidates)
    if (!unique.has(candidate.scopeKey)) unique.set(candidate.scopeKey, candidate);
  return [...unique.values()];
}

/**
 * The operational summary of the store. Since migration 0038 this is not the
 * snapshot identity and not the change detector: `max(parse_run_id)` cannot
 * tell that an artifact's adopted parse moved from 100 to 150 while an
 * unrelated run 900 exists (01 §5). It is kept because it is cheap to log and
 * because `publishedHighWaterParseRunId` still pins a snapshot's history
 * window.
 */
async function currentProjectionInputs(db: D1Like): Promise<ProjectionInputs> {
  const row = await createCoreProjectionSource(d1Executor(db)).projectionInputs();
  return {
    publishedHighWaterParseRunId: row.published_high_water,
    visibleFetchRunCount: row.visible_runs,
    visibleFetchRunHighWater: row.visible_high_water,
    adoptedRelationCount: row.adopted_relations,
    decisionRevisionCount: row.decision_revisions,
    identityRelease: LATEST_IDENTITY_RELEASE,
    decimalPolicyRelease: DECIMAL_POLICY_RELEASE,
  };
}

/** The CORE change detector; one read, one definition for builder and reader. */
export async function currentCoreRevision(db: D1Like): Promise<CoreRevisionRow> {
  return await createCoreProjectionSource(d1Executor(db)).coreRevision();
}

/**
 * Whether the build should wait for identity: some candidate that identity has
 * not organized comes from a published parse, and the oldest such publication
 * (ignoring times more than `PUBLICATION_SKEW_MS` after `capturedAt`) is less
 * than `IDENTITY_WAIT_MS` before `capturedAt`. Identity organizes oldest
 * parses first, so a parse it has left for longer than the bound will not be
 * organized by waiting for newer ones. One read of the publication pointer by
 * its unique `parse_run_id` index per 500 unorganized candidate parses.
 */
async function awaitingIdentity(
  db: D1Like,
  candidates: readonly ProjectionCandidate[],
  capturedAt: string,
): Promise<boolean> {
  const parses = [
    ...new Set(
      candidates
        .filter(
          (candidate) =>
            candidate.subjectScopeKey.startsWith(UNORGANIZED_SUBJECT_PREFIX) &&
            candidate.parseRunId > 0,
        )
        .map((candidate) => candidate.parseRunId),
    ),
  ];
  const now = Date.parse(capturedAt);
  if (parses.length === 0 || !Number.isFinite(now)) return false;
  let oldest = Number.POSITIVE_INFINITY;
  for (let start = 0; start < parses.length; start += ORGANIZATION_CHUNK) {
    const page = parses.slice(start, start + ORGANIZATION_CHUNK);
    const result = await db
      .prepare(
        `SELECT published_at FROM published_parse_runs
         WHERE parse_run_id IN (SELECT value FROM json_each(?1))`,
      )
      .bind(JSON.stringify(page))
      .all<{ published_at: string }>();
    for (const row of result.results) {
      const published = Date.parse(row.published_at);
      if (Number.isFinite(published) && published - now <= PUBLICATION_SKEW_MS)
        oldest = Math.min(oldest, published);
    }
  }
  return Number.isFinite(oldest) && now - oldest < IDENTITY_WAIT_MS;
}

export type CaptureOutcome =
  | { ok: true; captured: CapturedProjectionInput }
  | { ok: false; status: "refused" | "pending"; code: string };

/**
 * Fix the input of one build (05 §3).
 *
 *     read revision r0
 *       -> read candidates, relations and the declared releases
 *     read revision r1
 *     r0 == r1  -> this is the input
 *     r0 != r1  -> discard it and retry, bounded
 *
 * A mixture of two contexts is never accepted: what was read before a
 * publication and what was read after it do not go into one snapshot. After
 * `CAPTURE_ATTEMPTS` unstable reads the job yields `pending` and waits for a
 * quieter tick rather than spinning.
 *
 * A candidate identity has not organized yet, from a parse published less than
 * `IDENTITY_WAIT_MS` ago, also yields `pending` (`input_identity_pending`):
 * built now, it would hold back its source's rows as an unknown overlap
 * (`distinct-identified-accounts-v4`), and identity normally organizes it
 * within a tick or two.
 */
export async function captureFixedInput(
  db: D1Like,
  options: BalanceProjectionOptions = {},
): Promise<CaptureOutcome> {
  const now = options.now ?? (() => new Date().toISOString());
  for (let attempt = 1; attempt <= CAPTURE_ATTEMPTS; attempt += 1) {
    const before = await currentCoreRevision(db);
    const capturedAt = now();
    const manifest = projectionInputManifest(await currentProjectionInputs(db));
    let candidates: ProjectionCandidate[];
    let relations: EntityRelationRow[];
    try {
      candidates = await collectCandidates(db);
      relations = await readRelationRows(db);
    } catch (error) {
      if (error instanceof ProjectionBudgetError)
        return { ok: false, status: "refused", code: error.code };
      throw error;
    }
    if (await awaitingIdentity(db, candidates, capturedAt))
      return { ok: false, status: "pending", code: "input_identity_pending" };
    // Test seam: a writer that lands between the two revision reads.
    await options.duringCapture?.(attempt);
    const after = await currentCoreRevision(db);
    if (
      after.source_revision !== before.source_revision ||
      after.visibility_revision !== before.visibility_revision ||
      after.core_epoch !== before.core_epoch
    )
      continue;
    return {
      ok: true,
      captured: await captureDigest(
        fixedInput({
          sourceRevision: before.source_revision,
          visibilityRevision: before.visibility_revision,
          coreEpoch: before.core_epoch,
          capturedAt,
          content: { manifest, candidates, relations },
        }),
      ),
    };
  }
  return { ok: false, status: "pending", code: "input_capture_unstable" };
}

/**
 * The snapshot id a fresh capture would produce. Only the flag-off and
 * diagnostic paths need it: a build takes the id from the input it fixed.
 */
function projectionInputBucket(env: Env): ProjectionInputStore {
  const bound = (env as unknown as { DATA?: ProjectionInputStore }).DATA;
  return bound ?? (env.EVIDENCE as unknown as ProjectionInputStore);
}

async function publishedSnapshotFor(
  env: Env,
  db: D1Like,
  required: number | null,
): Promise<string | null> {
  const revision = await currentCoreRevision(db);
  return await readPublishedSnapshotAt(env, required, revision.core_epoch);
}

/**
 * One bounded step of the projection build.
 *
 * `unchanged` means the fixed input digests to a snapshot that is already
 * sealed, `building` that the write budget ran out, `complete` that the
 * snapshot was sealed and the active pointer considered in this invocation.
 * `refused`, `retryable` and `pending` are the three ways a step declines to
 * produce a snapshot at all; none of them is ever reported as completion.
 */
export async function runBalanceProjection(
  env: Env,
  options: BalanceProjectionOptions = {},
): Promise<BalanceProjectionResult> {
  try {
    return await projectionStep(env, options);
  } catch (error) {
    // A declared budget was exceeded: seal nothing, say which budget, and let
    // an operator decide. Never a truncated set presented as complete.
    if (error instanceof ProjectionBudgetError) return halted("refused", error.code);
    throw error;
  }
}

async function projectionStep(
  env: Env,
  options: BalanceProjectionOptions,
): Promise<BalanceProjectionResult> {
  if (!projectionFlagOn(env)) return skipped("flag_off");
  return await runReadProjection(
    env,
    {
      capture: captureFixedInput,
      revision: currentCoreRevision,
      buildDigest: async () => options.buildDigest ?? (await projectionBuildDigest()),
    },
    options,
    projectionInputBucket(env),
    options.writeBudget ?? PROJECTION_WRITE_BUDGET,
  );
}

/**
 * The `balance-projection` decision outbox processor (A09 hands the target to
 * A07 through `dispatchDecisionOutbox`'s `processors` argument).
 *
 * An accepted decision changes which scopes overlap, and therefore which
 * candidates are adopted, without publishing a single new parse. The decision
 * moved the CORE revision, so this processor's job is to answer one question:
 * does the snapshot the read model publishes already cover that revision?
 *
 *   yes                     -> completed, with the snapshot as the evidence
 *   still building, flag off -> pending, with the progress code
 *   budget exceeded          -> blocked
 *   fence lost, input gone   -> retryable
 *
 * It never reports completion because a rebuild was started, and never
 * rebuilds twice: a lost response converges on the next tick because the
 * active pointer already carries the revision (05 §5–§6, G2-11..G2-13).
 */
export function balanceProjectionOutboxProcessor(
  env: Env,
  options: BalanceProjectionOptions = {},
  // The dispatcher's own processor shape (packages/storage-d1 since U05): the
  // structural D1 binding, which a real `D1Database` satisfies, and the row
  // the dispatcher claimed, which carries the revision this effect must cover.
): OutboxProcessor {
  return async (db, row) => {
    if (!projectionFlagOn(env)) return pendingOutcome("projection_flag_off");
    const required = row.required_source_revision;
    const already = await publishedSnapshotFor(env, db, required);
    if (already) return completedOutcome("balance_projection_active", already);
    const result = await runBalanceProjection(env, options);
    switch (result.status) {
      case "complete":
      case "unchanged": {
        const active = await publishedSnapshotFor(env, db, required);
        return active
          ? completedOutcome("balance_projection_active", active)
          : pendingOutcome("projection_behind_decision");
      }
      case "building":
        return pendingOutcome("projection_building");
      case "pending":
        return pendingOutcome(result.reasonCode ?? "projection_input_unstable");
      case "refused":
        return blockedOutcome(result.reasonCode ?? "projection_budget_exceeded");
      case "retryable":
        return retryableOutcome(result.reasonCode ?? "projection_writer_fenced");
      default:
        // `skipped`: the flag went off between the two reads above.
        return pendingOutcome("projection_flag_off");
    }
  };
}

export interface BalanceProjectionOptions {
  /** Rows written in this invocation; the rest continue on the next tick. */
  writeBudget?: number;
  now?: () => string;
  /** The writer's fence token; a fresh one per invocation unless a test pins it. */
  writerToken?: string;
  /**
   * Test seam only: a concurrent writer landing between the two revision reads
   * of the capture protocol. Production never passes it.
   */
  duringCapture?: (attempt: number) => Promise<void>;
  /**
   * Test seam only: the build digest of a different deployment, so a test can
   * show the same input building a new snapshot after a code change. The
   * production build digest is `projectionBuildDigest()`.
   */
  buildDigest?: string;
}
