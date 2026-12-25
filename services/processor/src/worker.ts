import { delegatedMaintenanceRoute } from "./delegated-maintenance";
import { delegatedScheduleRoute } from "./delegated-schedules";
import { delegatedSurveyRoute } from "./delegated-survey";
import { retireReplacedJobsSql } from "./job-retirement-sql.ts";
import { READY_JOBS_SQL, RUNNABLE_JOB_SQL } from "./parse-jobs-sql.ts";
import { REPLAY_STEP_PROGRESS_SQL, WORK_ITEM_PROGRESS_SQL } from "./lane-progress-sql.ts";
import { PARSERS } from "../../../packages/parsers/src/parsers/registry.ts";
import type { PersistedObservation as ScheduledOrContract } from "../../../packages/parsers/src/scheduled-payment.ts";
import {
  AGGREGATOR_LINK_REASONS,
  AGGREGATOR_LINK_STATES,
  type AggregatorLinkStatusObservation,
} from "../../../packages/parsers/src/aggregator-link-status.ts";
import type { CardUseNoticeObservation } from "../../../packages/parsers/src/card-use-notice.ts";
import {
  CARD_USE_NOTICE_ISSUERS,
  CARD_USE_NOTICE_KINDS,
} from "../../../packages/domain/src/card-use-notice.ts";

/**
 * Every kind the processor persists: the contract's four, scheduled payments,
 * link statuses and card-use notices.
 */
type PersistedObservation =
  | ScheduledOrContract
  | AggregatorLinkStatusObservation
  | CardUseNoticeObservation;
import { resolveIdentity } from "../../../packages/identity/src/index.ts";
import {
  snapshotPolicyComparisonSql,
  type SnapshotPolicyComparisonRow,
} from "../../../packages/parsers/src/snapshot-query.ts";
import {
  coverageClaimViolations,
  validCoverageClaim,
  validParseIssue,
} from "../../../packages/domain/src/coverage.ts";
import { SNAPSHOT_RELATIONS, unitParseable } from "../../../packages/read-model/src/concepts";
import {
  balanceProjectionOutboxProcessor,
  runBalanceProjection,
} from "./balance-projection-job.ts";
import {
  IDENTITY_POLICY_VERSION,
  IDENTITY_SWEEP_OBSERVATIONS,
  identitySweep,
} from "./identity-store.ts";
import { executeIdentityCommand } from "./identity-commands.ts";
import { identitySweepLane } from "./identity-sweep-lane.ts";
import { changeCommandRoute } from "./change-commands.ts";
import { boundedText } from "./bounded-body.ts";
import { auditOverflowStage } from "./audit-overflow.ts";
import {
  IdentityObservationBoundExceeded,
  INSTRUMENT_AUTO_ADOPTION_LANE,
  instrumentAutoAdoptionLane,
} from "./instrument-auto-adoption.ts";
import {
  ACCOUNT_CONNECTION_REVIEW_LANE,
  accountConnectionReviewLane,
  ConnectionReviewBoundExceeded,
} from "./account-connection-review.ts";
import { scheduleRoute } from "./schedule-store";
import { collectionQualityAlarmRoute } from "./collection-quality-alarms";
import { maintenanceSurveyLane } from "./maintenance-survey/lane.ts";
import { maintenanceSurveyEnabled } from "./maintenance-survey/config.ts";
import { internalHealthRoute } from "./internal-health.ts";
import { runBatch } from "../../../packages/storage-d1/src/d1.ts";
import { dispatchDecisionOutbox } from "./decision-outbox.ts";
import { cardSettlementSweep } from "./card-settlement-job.ts";
import { cardSettlementAutoLane } from "./card-settlement-auto.ts";
import { ownTransferAutoLane } from "./own-transfer-auto.ts";
import { cardDebitAccountSweep } from "./card-debit-account-job.ts";
import { reconciliationEnabled, reconciliationSweep } from "./reconciliation-job.ts";
import { cardPurchaseSweep, purchaseRecognitionEnabled } from "./card-purchase-job.ts";
import { laneTickSummary, recordTick, type LaneTickResult } from "./lane-ticks.ts";
import { markLaneAudit, recordLaneAudit } from "./lane-audit.ts";
import {
  publicationConsistency,
  publishBatch,
  REPAIR_LIMIT_DEFAULT,
  repairPublication,
} from "./publication-gate.ts";
// The publish batch used to be defined here; it moved to packages/storage-d1
// with the rest of the gate (U05). Kept exported so the historical import
// path resolves to the one implementation.
export { publishBatch, type PublishInput } from "./publication-gate.ts";
import {
  extractMetadata,
  isMetadataExtractorRelease,
  LEGACY_METADATA_RELEASE,
  MetadataError,
  persistProjection,
  type MetadataExtractorRelease,
} from "./metadata-extractors/index.ts";
import {
  activeRelease,
  inputFingerprint,
  lookupRelease,
  registerDeployedReleases,
  releaseIdentity,
  releaseInsert,
} from "./releases.ts";
import {
  activateRelease,
  candidateBatch,
  candidatesEnabled,
  compareReleases,
  ReleaseCommandError,
  releaseStatus,
  rollbackRelease,
  type AdoptionRequest,
} from "./release-adoption.ts";
import {
  collectionScan,
  handleTerminalNotification,
  safeFailureCode,
  type ScanSummary,
} from "./collection/index.ts";
import {
  invocationContext,
  invocationProbe,
  meteredEnv,
  observeLane,
  platformLimitError,
  type InvocationContext,
} from "./invocation-probe.ts";
import { OperationMeter } from "../../../packages/application/src/collection/index.ts";
import { collectorBinding } from "./collector-binding.ts";
import { dispatchOperations, type CollectorRpc, type DispatchEnv } from "./operations/dispatch.ts";
import {
  RewardClaimWriteRefused,
  rewardClaimsEnabled,
  rewardClaimsStage,
} from "./reward-claims-job.ts";
import {
  rewardReadProjectionEnabled,
  rewardReadProjectionStage,
} from "./reward-read-projection.ts";
import { pricePromotionSweep } from "./price-promotion-job.ts";
import { reportsEnabled, runReportJob } from "./report-job.ts";
import {
  D1_ROWS_READ_DAILY_BUDGET,
  READ_BUDGET_THROTTLED_LANES,
  claimScheduledTick,
  identityBacklogDraining,
  readBudgetState,
  recordRowsRead,
} from "./read-budget.ts";
import {
  IDENTITY_RUNS_PER_TICK,
  LANE_BUDGETS,
  LANES,
  MAX_LANE_JOBS,
  PARSE_MAX_ATTEMPTS,
  type Lane,
} from "./lane-budgets.ts";
import { DECIMAL_POLICY_RELEASE } from "../../../packages/read-model/src/identity";
import type {
  ArtifactMeta,
  CoverageClaim,
  Parser,
  ParseIssue,
  ParseResult,
} from "../../../packages/parsers/src/types.ts";

// The holdings report is generated in one base unit against one perimeter;
// nothing is converted into the base unit without a price observation.
const REPORT_BASE_UNIT = "JPY";
const REPORT_PERIMETER = "perimeter:all-visible-evidence";
const SCAN_PAGE = 200;
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_ATTEMPTS = PARSE_MAX_ATTEMPTS;
const LEASE_MS = 10 * 60 * 1000;
// Contract v2 budgets: bounded like observation rows so one artifact cannot
// flood D1 with diagnostics. A parser exceeding them is a parser bug.
const MAX_ISSUES = 10_000;
const ISSUE_CHUNK = 500;
const MAX_COVERAGE_CLAIMS = 100;
/** The closed codes the pipeline throws; a failed lane may be logged and recorded with one. */
const PIPELINE_CODES = [
  "artifact_not_eligible",
  "artifact_too_large",
  "metadata_release_unknown",
  "observation_limit_exceeded",
  "observation_payload_too_large",
  "observation_row_too_large",
  "parse_contract_invalid",
  "parse_lease_expired",
  "parse_run_insert_failed",
  "parser_no_longer_accepts",
  "parser_release_conflict",
  "parser_version_invalid",
  "raw_checksum_mismatch",
  "raw_object_missing",
  "raw_size_mismatch",
  "release_manifest_mismatch",
] as const;
type PipelineCode = (typeof PIPELINE_CODES)[number];
class PipelineError extends Error {
  readonly code: PipelineCode;
  constructor(code: PipelineCode) {
    super(code);
    this.code = code;
  }
}
/**
 * The Processor's own lane errors whose class is their documented code
 * (docs/rewards.md, ADR 0055), matched by identity, never by name.
 */
const LANE_ERROR_CLASSES = [
  [RewardClaimWriteRefused, "RewardClaimWriteRefused"],
  [IdentityObservationBoundExceeded, "IdentityObservationBoundExceeded"],
  [ConnectionReviewBoundExceeded, "ConnectionReviewBoundExceeded"],
] as const;
/**
 * The code a failed lane or queue message is logged with, and a failed lane
 * tick stored with (docs/processor.md §6.1): a pipeline code, one of the
 * lane error classes above, else the error's built-in class
 * (`safeFailureCode`: `TypeError`, `Error`, …, or `unknown`). Never a class
 * name or message the thrower chose, and it never throws, whatever the value.
 */
function laneFailureCode(error: unknown): string {
  try {
    if (error instanceof PipelineError) {
      const code: unknown = error.code;
      if ((PIPELINE_CODES as readonly unknown[]).includes(code)) return code as PipelineCode;
    }
    for (const [type, code] of LANE_ERROR_CLASSES) if (error instanceof type) return code;
  } catch {
    // A hostile proxy may throw while instanceof walks its prototype chain.
  }
  return safeFailureCode(error);
}
interface ArtifactRow {
  id: number;
  fetch_run_id: number;
  source_id: string;
  dataset: string | null;
  artifact_key: string;
  fetch_unit_key: string | null;
  mime: string;
  fetched_at: string;
  sha256: string;
  blob_key: string;
  byte_size: number;
  window_start: string | null;
  window_end: string | null;
  run_status: "success" | "partial" | "failed";
  run_failure_count: number;
  /** The artifact's own fetch-unit terminal outcome (0037); NULL when it has no unit. */
  unit_outcome: string | null;
  /** 'success' when that unit is provably complete, else 'failed'; NULL when it has no unit. */
  unit_status: "success" | "failed" | null;
}
interface Job {
  fetch_artifact_id: number;
  parser_name: string;
  parser_version: string;
  attempts: number;
  /** Release a replay plan aims this job at (0035); NULL for ordinary jobs. */
  target_release?: string | null;
}
// Parse eligibility is the D13 `unitParseable` predicate, driven by the
// dataset's `dataset_snapshot_policies.unit_scope` row: `run` (the default and
// the only seeded value) requires the whole parent run to have succeeded;
// `unit` also admits an artifact whose own fetch unit succeeded on a sealed
// partial run. Every lane creates jobs through this same statement, so a
// partial run can only ever produce jobs for its eligible units. The run
// outcome and the unit outcome are selected so every coverage claim records
// which of the two allowed the parse.
const artifactSql = `SELECT a.*,o.blob_key,o.byte_size,r.status AS run_status,r.failure_count AS run_failure_count,
 (SELECT au.unit_outcome FROM observation_fetch_artifact_units au WHERE au.fetch_artifact_id=a.id) AS unit_outcome,
 (SELECT au.unit_status FROM observation_fetch_artifact_units au WHERE au.fetch_artifact_id=a.id) AS unit_status,
 coalesce((SELECT start_value FROM artifact_ranges q WHERE q.fetch_artifact_id=a.id AND q.range_kind='requested' ORDER BY q.id LIMIT 1),r.window_start) AS window_start,
 coalesce((SELECT end_value FROM artifact_ranges q WHERE q.fetch_artifact_id=a.id AND q.range_kind='requested' ORDER BY q.id LIMIT 1),r.window_end) AS window_end
 FROM observation_fetch_artifacts a JOIN observation_fetch_runs r ON r.id=a.fetch_run_id
 JOIN raw_objects o ON o.sha256=a.sha256 WHERE ${unitParseable.policyPredicate("r", "a")}`;

export function artifactMeta(row: ArtifactRow): ArtifactMeta {
  return {
    id: row.id,
    sourceId: row.source_id,
    runStatus: row.run_status,
    runFailureCount: row.run_failure_count,
    // `artifactSql` already applied the policy: a row whose parent run is not
    // a clean success can only have been admitted by `unit-independent-v1`,
    // and the parser's own precondition may rely on the unit instead (D13).
    unitScopeEligibility:
      row.run_status === "success" && row.run_failure_count === 0 ? null : "unit-independent-v1",
    ...(row.window_start && row.window_end
      ? { runWindow: { from: row.window_start, to: row.window_end } }
      : row.source_id === "sony-bank" &&
          /^(?:yen-history|foreign-history-[a-z]{3})-(?:csv|page-\d{4})$/u.test(
            row.dataset ?? "",
          ) &&
          row.window_start === null &&
          row.window_end
        ? { retainedHistoryEnd: row.window_end }
        : {}),
    dataset: row.dataset,
    artifactKey: row.artifact_key,
    fetchUnitKey: row.fetch_unit_key,
    statementState: null,
    period: null,
    url: null,
    mime: row.mime,
    fetchedAt: row.fetched_at,
    sha256: row.sha256,
  };
}

async function verifiedBytes(
  env: Env,
  row: { blob_key: string; byte_size: number; sha256: string },
): Promise<Uint8Array> {
  if (row.byte_size > MAX_BYTES) throw new PipelineError("artifact_too_large");
  const object = await env.EVIDENCE.get(row.blob_key);
  if (!object) throw new PipelineError("raw_object_missing");
  if (object.size !== row.byte_size || object.size > MAX_BYTES)
    throw new PipelineError("raw_size_mismatch");
  const bytes = new Uint8Array(await object.arrayBuffer());
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  if (Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("") !== row.sha256)
    throw new PipelineError("raw_checksum_mismatch");
  return bytes;
}

/**
 * Metadata for one artifact, produced by a versioned extractor and recorded
 * as a `metadata_projections` row (D02, docs/release-adoption.md). The
 * default release `legacy-metadata-v1` applies exactly the rules this
 * function applied before A04, including its reuse of an existing
 * `observation_artifact_metadata` row, so nothing a reader sees changes; the
 * projection is the append-only record of which extraction the parse read.
 */
async function hydrateMeta(
  env: Env,
  row: ArtifactRow,
  release: MetadataExtractorRelease,
): Promise<{ meta: ArtifactMeta; projectionId: number }> {
  const meta = artifactMeta(row);
  const extraction = await extractMetadata(
    { db: env.DB, read: (manifest) => verifiedBytes(env, manifest) },
    row,
    release,
  );
  meta.statementState = extraction.output.statementState;
  meta.period = extraction.output.period;
  // A manifest-stated media type replaces the declared one; the extractor
  // makes no claim when it returns null and Layer A's value stands.
  if (extraction.output.mime !== null) meta.mime = extraction.output.mime;
  const projectionId = await persistProjection(
    env.DB,
    row,
    release,
    extraction,
    new Date().toISOString(),
  );
  return { meta, projectionId };
}

function extractorRelease(value: string | null | undefined): MetadataExtractorRelease {
  if (value === null || value === undefined) return LEGACY_METADATA_RELEASE;
  if (!isMetadataExtractorRelease(value)) throw new PipelineError("metadata_release_unknown");
  return value;
}

const fields = {
  transaction: [
    "sourceAccount",
    "externalId",
    "status",
    "amountMinor",
    "amountText",
    "amountScale",
    "currency",
    "description",
    "counterparty",
    "asOf",
    "observedAt",
    "rawLocator",
    "extra",
  ],
  balance: [
    "sourceAccount",
    "metric",
    "amountMinor",
    "amountText",
    "amountScale",
    "instrument",
    "asOf",
    "observedAt",
    "rawLocator",
    "extra",
  ],
  position: [
    "sourceAccount",
    "securityCode",
    "securityName",
    "market",
    "quantityText",
    "quantityScale",
    "currency",
    "asOf",
    "observedAt",
    "rawLocator",
    "extra",
  ],
  valuation: [
    "sourceAccount",
    "subject",
    "metric",
    "amountMinor",
    "amountText",
    "amountScale",
    "currency",
    "asOf",
    "observedAt",
    "rawLocator",
    "extra",
  ],
  // A payment still to come (ADR 0005 amendment e, migration 0061). Declared
  // outside the parser contract's `Observation` union so that no deployed
  // parser's digest changes (`packages/parsers/src/scheduled-payment.ts`).
  scheduled_payment: [
    "sourceAccount",
    "externalId",
    "scheduleKind",
    "usageDate",
    "dueDate",
    "amountText",
    "amountScale",
    "currency",
    "counterparty",
    "asOf",
    "observedAt",
    "rawLocator",
    "extra",
  ],
  // What an aggregator says about one of its links (ADR 0132, migration
  // 0113). Declared outside the `Observation` union for the same reason
  // (`packages/parsers/src/aggregator-link-status.ts`).
  aggregator_link_status: [
    "ordinal",
    "linkState",
    "reason",
    "providerLastFetchedAt",
    "providerFailedAt",
    "observedAt",
    "rawLocator",
  ],
  // A card use the issuer mailed about (ADR 0158, migration 0180). Declared
  // outside the `Observation` union for the same reason
  // (`packages/parsers/src/card-use-notice.ts`).
  card_use_notice: [
    "mailRef",
    "issuerSourceId",
    "noticeKind",
    "cardName",
    "usageDate",
    "usedAt",
    "amountText",
    "amountScale",
    "currency",
    "merchant",
    "deliveredTo",
    "observedAt",
    "rawLocator",
  ],
} as const;
const snake = (field: string) =>
  field === "extra" ? "extra_json" : field.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

export function observationInsert(
  db: D1Database,
  id: number,
  kind: PersistedObservation["kind"],
  rows: PersistedObservation[],
): D1PreparedStatement {
  const names = fields[kind];
  return db
    .prepare(
      `INSERT INTO ${kind}_observations(parse_run_id,${names.map(snake).join(",")}) SELECT ?,${names.map((n) => `json_extract(value,'$.${n}')`).join(",")} FROM json_each(?)`,
    )
    .bind(id, JSON.stringify(rows));
}

/**
 * Contract v2 output, validated against the domain contract before anything
 * is written. A legacy parser (no issues, no coverage) yields empty lists and
 * nothing is persisted for it; no claim is ever synthesized.
 */
export function contractRows(result: ParseResult): {
  issues: ParseIssue[];
  coverage: CoverageClaim[];
} {
  const issues = result.issues ?? [];
  const coverage = result.coverage ?? [];
  if (issues.length > MAX_ISSUES || coverage.length > MAX_COVERAGE_CLAIMS)
    throw new PipelineError("parse_contract_invalid");
  for (const issue of issues)
    if (!validParseIssue(issue)) throw new PipelineError("parse_contract_invalid");
  for (const claim of coverage) {
    if (!validCoverageClaim(claim) || coverageClaimViolations(claim).length > 0)
      throw new PipelineError("parse_contract_invalid");
  }
  if (new Set(coverage.map((claim) => claim.claimId)).size !== coverage.length)
    throw new PipelineError("parse_contract_invalid");
  return { issues, coverage };
}

/** The parsers that may emit `scheduled_payment` rows (ADR 0005 amendment e). */
const SCHEDULED_PAYMENT_PARSERS: readonly string[] = ["myjcb-skip-payment-schedule"];
const ISO_DATE = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/u;
const CANONICAL_INTEGER = /^(?:0|-?[1-9]\d{0,17})$/u;

/**
 * `scheduled_payment` is declared outside the parser contract's `Observation`
 * union (`packages/parsers/src/scheduled-payment.ts`), so the type system
 * does not check what reaches `fields.scheduled_payment`. This is the
 * boundary instead: a row of that kind from any other parser, or with any
 * key, type or shape other than the declared one, fails the parse with
 * `parse_contract_invalid` before anything is written. The table's CHECK
 * constraints (migration 0061) stay the last line.
 */
export function scheduledPaymentRows(parserName: string, observations: readonly unknown[]): void {
  const keys = ["kind", ...fields.scheduled_payment].sort().join(",");
  for (const observation of observations) {
    const row = observation as Record<string, unknown> | null;
    if (row?.["kind"] !== "scheduled_payment") continue;
    const text = (name: string) => typeof row[name] === "string" && row[name] !== "";
    const date = (name: string) =>
      typeof row[name] === "string" &&
      ISO_DATE.test(row[name]) &&
      new Date(`${row[name]}T00:00:00Z`).toISOString().startsWith(row[name]);
    const extra = row["extra"];
    if (
      !SCHEDULED_PAYMENT_PARSERS.includes(parserName) ||
      Object.keys(row).sort().join(",") !== keys ||
      !["sourceAccount", "externalId", "counterparty", "observedAt", "rawLocator"].every(text) ||
      row["scheduleKind"] !== "card-skip-payment" ||
      !["usageDate", "dueDate", "asOf"].every(date) ||
      typeof row["amountText"] !== "string" ||
      !CANONICAL_INTEGER.test(row["amountText"]) ||
      row["amountScale"] !== 0 ||
      row["currency"] !== "JPY" ||
      typeof extra !== "object" ||
      extra === null ||
      Array.isArray(extra)
    )
      throw new PipelineError("parse_contract_invalid");
  }
}

/** The parsers that may emit `aggregator_link_status` rows (ADR 0132). */
const LINK_STATUS_PARSERS: readonly string[] = ["moneyforward-link-status"];
const UTC_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;

/**
 * `aggregator_link_status` reaches the processor through a cast, like
 * `scheduled_payment`: a row of that kind from any other parser, or with any
 * key, type or value outside the declared closed shape, fails the parse with
 * `parse_contract_invalid` before anything is written. The table's CHECK
 * constraints (migration 0113) stay the last line.
 */
export function linkStatusRows(parserName: string, observations: readonly unknown[]): void {
  const keys = ["kind", ...fields.aggregator_link_status].sort().join(",");
  for (const observation of observations) {
    const row = observation as Record<string, unknown> | null;
    if (row?.["kind"] !== "aggregator_link_status") continue;
    const instant = (value: unknown) =>
      typeof value === "string" &&
      UTC_INSTANT.test(value) &&
      new Date(value).toISOString() === value;
    const state = row["linkState"];
    const reason = row["reason"];
    const failedAt = row["providerFailedAt"];
    const lastFetchedAt = row["providerLastFetchedAt"];
    if (
      !LINK_STATUS_PARSERS.includes(parserName) ||
      Object.keys(row).sort().join(",") !== keys ||
      !Number.isInteger(row["ordinal"]) ||
      (row["ordinal"] as number) < 1 ||
      (row["ordinal"] as number) > 64 ||
      !(AGGREGATOR_LINK_STATES as readonly unknown[]).includes(state) ||
      (state === "error"
        ? !(AGGREGATOR_LINK_REASONS as readonly unknown[]).includes(reason)
        : reason !== null) ||
      (lastFetchedAt !== null && !instant(lastFetchedAt)) ||
      (failedAt !== null &&
        (state !== "error" ||
          !instant(failedAt) ||
          (lastFetchedAt !== null && (failedAt as string) < (lastFetchedAt as string)))) ||
      !["observedAt", "rawLocator"].every(
        (name) => typeof row[name] === "string" && row[name] !== "",
      )
    )
      throw new PipelineError("parse_contract_invalid");
  }
}

/** The parsers that may emit `card_use_notice` rows (ADR 0158). */
const CARD_USE_NOTICE_PARSERS: readonly string[] = ["card-use-notice"];

/**
 * `card_use_notice` reaches the processor through a cast, like the two kinds
 * above: a row from any other parser, or of any shape but the declared one,
 * fails the parse with `parse_contract_invalid`. The table's CHECK constraints
 * (migration 0180) stay the last line.
 */
export function cardUseNoticeRows(parserName: string, observations: readonly unknown[]): void {
  const keys = ["kind", ...fields.card_use_notice].sort().join(",");
  for (const observation of observations) {
    const row = observation as Record<string, unknown> | null;
    if (row?.["kind"] !== "card_use_notice") continue;
    const text = (name: string) => typeof row[name] === "string" && row[name] !== "";
    const matches = (name: string, pattern: RegExp) =>
      typeof row[name] === "string" && pattern.test(row[name]);
    const instant = (name: string) =>
      matches(name, UTC_INSTANT) && new Date(row[name] as string).toISOString() === row[name];
    const scale = row["amountScale"];
    if (
      !CARD_USE_NOTICE_PARSERS.includes(parserName) ||
      Object.keys(row).sort().join(",") !== keys ||
      !(CARD_USE_NOTICE_ISSUERS as readonly unknown[]).includes(row["issuerSourceId"]) ||
      !(CARD_USE_NOTICE_KINDS as readonly unknown[]).includes(row["noticeKind"]) ||
      !["cardName", "deliveredTo", "rawLocator"].every(text) ||
      !(row["merchant"] === null || text("merchant")) ||
      !matches("mailRef", /^[0-9a-f]{64}$/u) ||
      !matches("usageDate", ISO_DATE) ||
      !["usedAt", "observedAt"].every(instant) ||
      !matches("currency", /^[A-Z]{3}$/u) ||
      !matches("amountText", /^-?(?:0|[1-9]\d{0,14})(?:\.\d{1,8})?$/u) ||
      ((row["amountText"] as string).split(".")[1]?.length ?? 0) !== scale ||
      (row["noticeKind"] === "purchase" && (row["amountText"] as string).startsWith("-"))
    )
      throw new PipelineError("parse_contract_invalid");
  }
}

function issueInsert(db: D1Database, id: number, rows: ParseIssue[]): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO parse_issues(parse_run_id,code,locator,severity,impact,message) SELECT ?,json_extract(value,'$.code'),json_extract(value,'$.locator'),json_extract(value,'$.severity'),json_extract(value,'$.impact'),json_extract(value,'$.message') FROM json_each(?)`,
    )
    .bind(id, JSON.stringify(rows));
}

/**
 * The eligibility scope this parse was admitted under. `artifactSql` already
 * refused every ineligible artifact, so an artifact whose parent run is not a
 * clean success can only have arrived through `unit-independent-v1`.
 */
export function claimUnitScope(
  parent: Pick<ArtifactRow, "run_status" | "run_failure_count">,
): "run" | "unit" {
  return parent.run_status === "success" && parent.run_failure_count === 0 ? "run" : "unit";
}

function coverageInsert(
  db: D1Database,
  id: number,
  rows: CoverageClaim[],
  parent: Pick<ArtifactRow, "run_status" | "run_failure_count" | "unit_outcome">,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO parse_coverage_claims(parse_run_id,claim_id,scope_key,mode,completeness,membership_complete,observed_count,expected_count,evidence_refs_json,policy_version,failure_cause,absence_meaning,parent_run_status,parent_run_failure_count,unit_scope,unit_report_outcome)
       SELECT ?1,json_extract(value,'$.claimId'),json_extract(value,'$.scopeKey'),json_extract(value,'$.mode'),json_extract(value,'$.completeness'),
         CASE WHEN json_extract(value,'$.membershipComplete') THEN 1 ELSE 0 END,
         json_extract(value,'$.observedCount'),json_extract(value,'$.expectedCount'),json_extract(value,'$.evidenceRefs'),
         json_extract(value,'$.policyVersion'),json_extract(value,'$.failureCause'),json_extract(value,'$.absenceMeaning'),?3,?4,?5,?6
       FROM json_each(?2)`,
    )
    .bind(
      id,
      JSON.stringify(rows),
      parent.run_status,
      parent.run_failure_count,
      claimUnitScope(parent),
      parent.unit_outcome,
    );
}

function numericVersion(value: string): number[] {
  const parts = value.split(".").map(Number);
  if (
    !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.test(value) ||
    parts.some((part) => !Number.isSafeInteger(part))
  )
    throw new PipelineError("parser_version_invalid");
  return parts;
}

/** Retire only pending/failed or expired-lease jobs after a strictly newer
 * deployed version has a terminal job and parse result. Done jobs and live
 * leases remain unchanged; all parse evidence remains immutable. */
export async function retireReplacedJobs(
  db: D1Database,
  parsers: readonly Pick<Parser, "name" | "version">[] = PARSERS,
  artifactId?: number,
): Promise<void> {
  const registry = parsers.map((parser) => ({
    name: parser.name,
    version: parser.version,
    parts: numericVersion(parser.version),
  }));
  await db
    .prepare(retireReplacedJobsSql(artifactId !== undefined))
    .bind(JSON.stringify(registry), artifactId ?? null, Date.now())
    .run();
}

export async function parseJob(
  env: Env,
  job: Job,
  parser: Parser,
): Promise<"parsed" | "error" | "skipped"> {
  const result = await executeParseJob(env, job, parser);
  try {
    numericVersion(parser.version);
  } catch {
    return result;
  }
  // Keep maintenance errors outside the parser's catch: a published success
  // must never gain a fabricated parser-error attempt if retirement fails.
  await retireReplacedJobs(env.DB, [parser], job.fetch_artifact_id);
  return result;
}

async function executeParseJob(
  env: Env,
  job: Job,
  parser: Parser,
): Promise<"parsed" | "error" | "skipped"> {
  const now = Date.now();
  const token = crypto.randomUUID();
  const claim =
    await env.DB.prepare(`UPDATE observation_parse_jobs SET status='running',attempts=attempts+1,lease_token=?,lease_until_ms=?
    WHERE fetch_artifact_id=? AND parser_name=? AND parser_version=? AND attempts<? AND
    ((status='pending' AND available_at_ms<=?) OR (status='running' AND lease_until_ms<=?))`)
      .bind(
        token,
        now + LEASE_MS,
        job.fetch_artifact_id,
        parser.name,
        parser.version,
        MAX_ATTEMPTS,
        now,
        now,
      )
      .run();
  if (!claim.meta.changes) return "skipped";
  await env.DB.prepare(
    "UPDATE parse_runs SET status='error',error='parse_interrupted' WHERE fetch_artifact_id=? AND parser_name=? AND parser_version=? AND status='pending'",
  )
    .bind(job.fetch_artifact_id, parser.name, parser.version)
    .run();
  let parseId: number | undefined;
  let failureStage = "metadata_or_raw_read_failed";
  try {
    const version = numericVersion(parser.version);
    const row = await env.DB.prepare(artifactSql + " AND a.id=?")
      .bind(job.fetch_artifact_id)
      .first<ArtifactRow>();
    if (!row) throw new PipelineError("artifact_not_eligible");
    const already = await env.DB.prepare(
      "SELECT id FROM parse_runs WHERE fetch_artifact_id=? AND parser_name=? AND parser_version=? AND status='ok'",
    )
      .bind(row.id, parser.name, parser.version)
      .first();
    if (already) {
      await env.DB.prepare("UPDATE observation_parse_jobs SET status='done' WHERE lease_token=?")
        .bind(token)
        .run();
      return "skipped";
    }
    // Which transformation is this run? A job aimed at a registered release
    // that is not the dataset's active one is a candidate; anything else is a
    // normal run of the deployed code. With the flag off `target_release` is
    // ignored entirely and this is the pre-A04 path.
    const active = await activeRelease(env.DB, {
      sourceId: row.source_id,
      dataset: row.dataset,
      parserName: parser.name,
    });
    const target =
      candidatesEnabled(env) && job.target_release
        ? await lookupRelease(env.DB, job.target_release)
        : null;
    const candidate =
      target !== null &&
      target.parser_name === parser.name &&
      target.semantic_version === parser.version &&
      target.release_id !== (active?.release_id ?? null);
    const release = extractorRelease(
      candidate ? target!.metadata_extractor_release : active?.metadata_extractor_release,
    );
    const identity = await releaseIdentity(parser, release);
    if (candidate && identity.releaseId !== target!.release_id)
      throw new PipelineError("release_manifest_mismatch");
    // Registering here is what refuses a deployment that changed a parser
    // without changing its version: migration 0028's trigger aborts, and the
    // attempt fails loudly instead of writing an unidentifiable result.
    try {
      await releaseInsert(
        env.DB,
        { parser, metadataExtractorRelease: release, ...identity },
        new Date().toISOString(),
      ).run();
    } catch {
      throw new PipelineError("parser_release_conflict");
    }
    const { meta, projectionId } = await hydrateMeta(env, row, release);
    if (!parser.accepts(meta)) throw new PipelineError("parser_no_longer_accepts");
    const bytes = await verifiedBytes(env, row);
    failureStage = "parser_rejected";
    const result = parser.parse(bytes, meta);
    if (result.observations.length > 100_000) throw new PipelineError("observation_limit_exceeded");
    // Bound D1 statement count per invocation as well as in-memory raw bytes.
    if (new TextEncoder().encode(JSON.stringify(result.observations)).length > 2 * 1024 * 1024)
      throw new PipelineError("observation_payload_too_large");
    const contract = contractRows(result);
    scheduledPaymentRows(parser.name, result.observations);
    linkStatusRows(parser.name, result.observations);
    cardUseNoticeRows(parser.name, result.observations);
    failureStage = "persistence_failed";
    const inserted = await env.DB.prepare(
      `INSERT INTO parse_runs(fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json) VALUES(?,?,?,?,'pending',?) RETURNING id`,
    )
      .bind(
        row.id,
        parser.name,
        parser.version,
        new Date().toISOString(),
        JSON.stringify(result.warnings),
      )
      .first<{ id: number }>();
    if (!inserted) throw new PipelineError("parse_run_insert_failed");
    parseId = inserted.id;
    // The input identity of this attempt, recorded whatever the outcome:
    // H(raw digest, parser-visible metadata, transform manifest digest).
    // A plain INSERT: its key is the parse run inserted just above, and
    // parse runs are never deleted, so no earlier row can hold it. A reference
    // the schema refuses (a NOT NULL or CHECK failure, or a key already taken)
    // raises and fails the attempt as `persistence_failed`; `OR IGNORE` would
    // skip it and publish a parse with no input reference.
    await env.DB.prepare(
      "INSERT INTO parse_input_references(parse_run_id,metadata_projection_id,parser_release_id,input_fingerprint) VALUES(?,?,?,?)",
    )
      .bind(
        parseId,
        projectionId,
        identity.releaseId,
        await inputFingerprint({
          rawSha256: row.sha256,
          meta,
          manifestDigest: identity.manifestDigest,
        }),
      )
      .run();
    // A parse result's rows are persisted by their own `kind`; the kinds
    // `fields` names are every kind a registered parser emits.
    const persisted = result.observations as PersistedObservation[];
    for (const kind of Object.keys(fields) as PersistedObservation["kind"][]) {
      let chunk: PersistedObservation[] = [];
      let bytes = 0;
      for (const observation of persisted) {
        if (observation.kind !== kind) continue;
        const size = new TextEncoder().encode(JSON.stringify(observation)).length;
        if (size > 500_000) throw new PipelineError("observation_row_too_large");
        if (bytes + size > 500_000 && chunk.length) {
          await observationInsert(env.DB, parseId, kind, chunk).run();
          chunk = [];
          bytes = 0;
        }
        chunk.push(observation);
        bytes += size;
      }
      if (chunk.length) await observationInsert(env.DB, parseId, kind, chunk).run();
    }
    // Contract v2 rows belong to the same pending parse run as the
    // observations: invisible until the publish batch below sets status='ok',
    // and left attached to an error run if publication fails.
    for (let offset = 0; offset < contract.issues.length; offset += ISSUE_CHUNK)
      await issueInsert(env.DB, parseId, contract.issues.slice(offset, offset + ISSUE_CHUNK)).run();
    if (contract.coverage.length)
      await coverageInsert(env.DB, parseId, contract.coverage, row).run();
    // A lost lease cannot publish rows. All visibility and supersession changes
    // occur in one D1 transaction; empty successful parses are published too.
    // A candidate takes the other batch: it is marked ok and recorded as a
    // candidate of its release, and never reaches the publication pointer.
    const publish = await runBatch(
      env.DB,
      candidate
        ? candidateBatch(env.DB, {
            parseId,
            token,
            releaseId: identity.releaseId,
            fingerprint: await inputFingerprint({
              rawSha256: row.sha256,
              meta,
              manifestDigest: identity.manifestDigest,
            }),
            createdAt: new Date().toISOString(),
            now: Date.now(),
          })
        : publishBatch(env.DB, {
            parseId,
            token,
            version,
            artifactId: row.id,
            parserName: parser.name,
            publishedAt: new Date().toISOString(),
            now: Date.now(),
          }),
    );
    if (!publish[0]?.meta.changes) throw new PipelineError("parse_lease_expired");
    return "parsed";
  } catch (error) {
    // Parser exception strings may contain provider values; retain a safe code
    // and full provenance, never financial rows or secret-bearing error text.
    const code =
      error instanceof PipelineError || error instanceof MetadataError
        ? error.message
        : failureStage;
    if (parseId !== undefined) {
      await env.DB.prepare(
        "UPDATE parse_runs SET status='error',error=? WHERE id=? AND status='pending'",
      )
        .bind(code, parseId)
        .run();
    } else {
      await env.DB.prepare(
        "INSERT INTO parse_runs(fetch_artifact_id,parser_name,parser_version,parsed_at,status,error,warnings_json) VALUES(?,?,?,?,'error',?,'[]')",
      )
        .bind(job.fetch_artifact_id, parser.name, parser.version, new Date().toISOString(), code)
        .run();
    }
    // A parser that rejects its input or violates the output contract is
    // deterministic: retrying at the same version cannot succeed.
    await env.DB.prepare(
      `UPDATE observation_parse_jobs SET status=CASE WHEN attempts>=? OR ? IN ('parser_rejected','parse_contract_invalid') THEN 'failed' ELSE 'pending' END,available_at_ms=?,last_error_code=? WHERE lease_token=? AND status='running'`,
    )
      .bind(
        MAX_ATTEMPTS,
        code,
        Date.now() + Math.min(24 * 60 * 60 * 1000, 60_000 * 2 ** (job.attempts + 1)),
        code,
        token,
      )
      .run();
    return "error";
  }
}

const WORK_ITEMS_PER_SWEEP = 50;
const WORK_ITEM_PAGE = 100;
const WORK_ITEM_PAGES_PER_SWEEP = 5;
const REPAIR_SCAN_PAGE = 100;
const REPLAY_STEP = 200;
const REPLAY_PLANS_PER_SWEEP = 2;
const PLAN_STATUSES = ["planned", "running", "paused", "completed", "cancelled"] as const;
type PlanStatus = (typeof PLAN_STATUSES)[number];
interface PlanRow {
  id: number;
  created_at_ms: number;
  updated_at_ms: number;
  source_id: string;
  dataset: string | null;
  parser_name: string;
  parser_version: string;
  target_release: string | null;
  artifact_id_from: number;
  artifact_id_high_water: number;
  fetched_from: string | null;
  fetched_to: string | null;
  status: PlanStatus;
  estimated_artifacts: number;
  already_parsed: number;
  jobs_created: number;
  creation_cursor: number;
  creation_complete: number;
  reason: string;
}
export interface LaneSummary {
  created: number;
  parsed: number;
  error: number;
  skipped: number;
  scanned: number;
  workItems: number;
  plans: number;
  /** The lane's job budget for this sweep. */
  budget: number;
  /** Jobs that ran to a parse run this sweep (`parsed + error`). */
  executed: number;
  /** Pending jobs of the lane that can still run after this sweep, ready or
   * backing off; jobs out of attempts, of an undeployed parser or of a
   * stopped replay plan are not counted. */
  pending: number;
}
export interface SweepOptions {
  maxJobs?: number;
  lane?: Lane;
}

function jobInsert(
  env: Env,
  artifactId: number,
  parser: Pick<Parser, "name" | "version">,
  lane: Lane,
  now: number,
  plan?: Pick<PlanRow, "id" | "target_release">,
): D1PreparedStatement {
  // Explicit replay may claim untouched repair work without resetting retries,
  // stealing a lease, or changing the normal/candidate publication target.
  // Every other lane skips only a job that exists (its primary key, the only
  // key of the table): a re-issued page after an interrupted sweep. A job the
  // schema refuses (a CHECK or NOT NULL failure) raises and fails the sweep
  // before the cursor moves; `OR IGNORE` would skip it and move the cursor
  // past an artifact that then has no job.
  const replay = lane === "replay" && plan !== undefined;
  const conflict = replay
    ? `ON CONFLICT(fetch_artifact_id,parser_name,parser_version) DO UPDATE
       SET lane='replay',replay_plan_id=excluded.replay_plan_id
       WHERE observation_parse_jobs.lane='repair' AND observation_parse_jobs.status='pending'
        AND observation_parse_jobs.attempts=0 AND observation_parse_jobs.replay_plan_id IS NULL
        AND observation_parse_jobs.lease_token IS NULL AND observation_parse_jobs.lease_until_ms=0
        AND observation_parse_jobs.target_release IS excluded.target_release
        AND NOT EXISTS(SELECT 1 FROM parse_runs p
         WHERE p.fetch_artifact_id=observation_parse_jobs.fetch_artifact_id
          AND p.parser_name=observation_parse_jobs.parser_name
          AND p.parser_version=observation_parse_jobs.parser_version AND p.status='ok')`
    : "ON CONFLICT(fetch_artifact_id,parser_name,parser_version) DO NOTHING";
  return env.DB.prepare(
    `INSERT INTO observation_parse_jobs(fetch_artifact_id,parser_name,parser_version,status,lane,created_at_ms,replay_plan_id,target_release)
     VALUES(?,?,?,'pending',?,?,?,?) ${conflict}`,
  ).bind(
    artifactId,
    parser.name,
    parser.version,
    lane,
    now,
    plan?.id ?? null,
    plan?.target_release ?? null,
  );
}

/**
 * The release each dataset publishes from, as a lookup for job creation:
 * `${source}/${dataset}/${parser}` -> semantic version. Empty until an
 * operator activates a release, which is why job creation is unchanged for
 * every deployment that never uses the candidate lane.
 */
async function activeParserVersions(env: Env): Promise<Map<string, string>> {
  const rows = await env.DB.prepare(
    `SELECT ar.source_id,ar.dataset,ar.parser_name,r.semantic_version
      FROM active_releases ar JOIN parser_releases r ON r.release_id=ar.release_id`,
  ).all<{ source_id: string; dataset: string; parser_name: string; semantic_version: string }>();
  return new Map(
    rows.results.map((row) => [
      `${row.source_id}/${row.dataset}/${row.parser_name}`,
      row.semantic_version,
    ]),
  );
}

/**
 * Parsers whose jobs the normal lanes create for one artifact: the deployed
 * registry, narrowed to the active release's version where the dataset has a
 * pointer and that version is deployed. A pointer naming a version this build
 * does not carry falls back to the registry, so a rolled-back release never
 * strands the incremental lane on a version nothing can execute.
 */
function laneParsers(
  row: ArtifactRow,
  active: Map<string, string>,
  deployed: readonly Parser[] = PARSERS,
): readonly Parser[] {
  const meta = artifactMeta(row);
  return deployed.filter((parser) => {
    if (!parser.accepts(meta)) return false;
    const pinned =
      row.dataset === null
        ? undefined
        : active.get(`${row.source_id}/${row.dataset}/${parser.name}`);
    if (pinned === undefined) return true;
    if (!deployed.some((other) => other.name === parser.name && other.version === pinned))
      return true;
    return parser.version === pinned;
  });
}

// `changes` is the jobs each statement wrote: 0 for a skipped existing job,
// and `observation_parse_jobs` has no trigger that would add to it.
async function insertJobs(env: Env, inserts: D1PreparedStatement[]): Promise<number> {
  let created = 0;
  for (let offset = 0; offset < inserts.length; offset += 50)
    for (const result of await env.DB.batch(inserts.slice(offset, offset + 50)))
      created += result.meta.changes;
  return created;
}

/** Incremental lane: sealed-run notifications appended by the D1 trigger.
 * Each item is examined in bounded artifact pages with a durable cursor, so a
 * staged run of thousands of artifacts progresses across sweeps without
 * blocking other items or repeating work after an interruption. */
async function consumeWorkItems(env: Env, limit: number) {
  const summary = { processed: 0, created: 0, examined: 0, cursor: 0 };
  const active = await activeParserVersions(env);
  const items = await env.DB.prepare(
    "SELECT id,fetch_run_id,cursor_artifact_id FROM observation_work_items WHERE processed_at_ms IS NULL ORDER BY id LIMIT ?",
  )
    .bind(limit)
    .all<{ id: number; fetch_run_id: number; cursor_artifact_id: number }>();
  let pages = 0;
  for (const item of items.results) {
    let cursor = item.cursor_artifact_id;
    let created = 0;
    let complete = false;
    const examined: number[] = [];
    while (pages < WORK_ITEM_PAGES_PER_SWEEP) {
      pages++;
      const page = await env.DB.prepare(
        artifactSql + " AND a.fetch_run_id=? AND a.id>? ORDER BY a.id LIMIT ?",
      )
        .bind(item.fetch_run_id, cursor, WORK_ITEM_PAGE)
        .all<ArtifactRow>();
      summary.examined += page.results.length;
      const now = Date.now();
      const inserts: D1PreparedStatement[] = [];
      for (const row of page.results) examined.push(row.id);
      for (const row of page.results)
        for (const parser of laneParsers(row, active))
          inserts.push(jobInsert(env, row.id, parser, "incremental", now));
      created += await insertJobs(env, inserts);
      const last = page.results.at(-1);
      if (last) cursor = last.id;
      if (page.results.length < WORK_ITEM_PAGE) {
        complete = true;
        break;
      }
    }
    // The item's jobs are counted from the table, not from this sweep's
    // inserts: a sweep stopped between its inserts and this update leaves the
    // jobs and the old cursor, the next sweep re-reads the same pages, and its
    // re-issued inserts change nothing. An incremental job of an artifact of
    // this run is this item's (one item per run; only repair jobs ever change
    // lane). Fenced on the cursor it read, so a concurrent sweep never counts
    // the same pages twice.
    const progress = await env.DB.prepare(WORK_ITEM_PROGRESS_SQL)
      .bind(
        item.id,
        item.cursor_artifact_id,
        cursor,
        JSON.stringify(examined),
        complete ? 1 : 0,
        Date.now(),
      )
      .run();
    summary.created += created;
    if (complete && progress.meta.changes === 1) {
      summary.processed++;
      summary.cursor = item.id;
    }
    if (pages >= WORK_ITEM_PAGES_PER_SWEEP) break;
  }
  return summary;
}

/** Repair lane: the historical cyclic artifact cursor in observation_scan_state
 * row 1. It recovers lost notifications and discovers work for newly deployed
 * parser versions, one bounded page per sweep. */
async function repairScan(env: Env) {
  const state = await env.DB.prepare("SELECT cursor FROM observation_scan_state WHERE id=1").first<{
    cursor: number;
  }>();
  const from = state?.cursor ?? 0;
  const candidates = await env.DB.prepare(
    "SELECT id FROM fetch_artifacts WHERE id>? ORDER BY id LIMIT ?",
  )
    .bind(from, REPAIR_SCAN_PAGE)
    .all<{ id: number }>();
  const summary = { scanned: candidates.results.length, created: 0, cursor: 0 };
  if (!candidates.results.length) {
    await env.DB.prepare("UPDATE observation_scan_state SET cursor=0 WHERE id=1 AND cursor=?")
      .bind(from)
      .run();
    return summary;
  }
  const last = candidates.results.at(-1)!.id;
  const eligible = await env.DB.prepare(artifactSql + " AND a.id>? AND a.id<=? ORDER BY a.id")
    .bind(from, last)
    .all<ArtifactRow>();
  const known = await env.DB.prepare(
    "SELECT fetch_artifact_id,parser_name,parser_version FROM observation_parse_jobs WHERE fetch_artifact_id>? AND fetch_artifact_id<=?",
  )
    .bind(from, last)
    .all<Job>();
  const knownKeys = new Set(
    known.results.map((job) => `${job.fetch_artifact_id}/${job.parser_name}/${job.parser_version}`),
  );
  const now = Date.now();
  const active = await activeParserVersions(env);
  const inserts: D1PreparedStatement[] = [];
  for (const row of eligible.results)
    for (const parser of laneParsers(row, active)) {
      if (
        !knownKeys.has(`${row.id}/${parser.name}/${parser.version}`) &&
        inserts.length < SCAN_PAGE
      )
        inserts.push(jobInsert(env, row.id, parser, "repair", now));
    }
  summary.created = await insertJobs(env, inserts);
  await env.DB.prepare("UPDATE observation_scan_state SET cursor=? WHERE id=1 AND cursor=?")
    .bind(last, from)
    .run();
  summary.cursor = last;
  return summary;
}

// Range filters shared by plan estimation and bounded job creation. The
// artifact id high-water is fixed at plan time; ?3 is the creation cursor.
const replayFilterSql = ` AND a.source_id=?1 AND (?2 IS NULL OR a.dataset=?2) AND a.id>?3 AND a.id<=?4
 AND substr(a.fetched_at,1,10)>=coalesce(?5,'0000-00-00') AND substr(a.fetched_at,1,10)<=coalesce(?6,'9999-12-31')`;

/** One bounded creation step for a running plan. Untouched repair jobs with
 * the same target may join this explicit replay; other existing work keeps
 * its lane and retry state. Successful parses are never executed twice. */
async function replayStep(env: Env, plan: PlanRow) {
  const parser = PARSERS.find(
    (p) => p.name === plan.parser_name && p.version === plan.parser_version,
  );
  if (!parser || plan.status !== "running" || plan.creation_complete)
    return { created: 0, examined: 0, complete: plan.creation_complete === 1 };
  const rows = await env.DB.prepare(artifactSql + replayFilterSql + " ORDER BY a.id LIMIT ?7")
    .bind(
      plan.source_id,
      plan.dataset,
      Math.max(plan.creation_cursor, plan.artifact_id_from),
      plan.artifact_id_high_water,
      plan.fetched_from,
      plan.fetched_to,
      REPLAY_STEP,
    )
    .all<ArtifactRow>();
  const now = Date.now();
  const inserts = rows.results
    .filter((row) => parser.accepts(artifactMeta(row)))
    .map((row) => jobInsert(env, row.id, parser, "replay", now, plan));
  const created = await insertJobs(env, inserts);
  const complete = rows.results.length < REPLAY_STEP;
  const cursor = complete ? plan.artifact_id_high_water : rows.results.at(-1)!.id;
  // `jobs_created` counts the plan's jobs among the artifacts this step read,
  // from the table: a step stopped (or paused) between its inserts and this
  // update reads the same artifacts again, its re-issued inserts change
  // nothing, and the jobs are still the plan's. A job carries the plan id
  // only when this plan inserted or attached it. Fenced on the cursor the
  // step read, so a concurrent step never counts a range twice.
  await env.DB.prepare(REPLAY_STEP_PROGRESS_SQL)
    .bind(
      cursor,
      complete ? 1 : 0,
      now,
      JSON.stringify(rows.results.map((row) => row.id)),
      plan.id,
      plan.creation_cursor,
    )
    .run();
  return { created, examined: rows.results.length, complete };
}

async function replayCreation(env: Env) {
  const summary = { created: 0, examined: 0, plans: 0, cursor: 0 };
  const plans = await env.DB.prepare(
    "SELECT * FROM observation_replay_plans WHERE status='running' AND creation_complete=0 ORDER BY id LIMIT ?",
  )
    .bind(REPLAY_PLANS_PER_SWEEP)
    .all<PlanRow>();
  for (const plan of plans.results) {
    const step = await replayStep(env, plan);
    summary.created += step.created;
    summary.examined += step.examined;
    summary.plans++;
    summary.cursor = plan.id;
  }
  return summary;
}

async function completeReplayPlans(env: Env): Promise<number> {
  const result = await env.DB.prepare(
    `UPDATE observation_replay_plans SET status='completed',updated_at_ms=? WHERE status='running' AND creation_complete=1
      AND NOT EXISTS(SELECT 1 FROM observation_parse_jobs j WHERE j.replay_plan_id=observation_replay_plans.id AND j.status IN ('pending','running'))`,
  )
    .bind(Date.now())
    .run();
  return result.meta.changes;
}

async function maintenance(env: Env): Promise<void> {
  // An invocation terminated on its final attempt remains inspectable and does
  // not pin the work queue forever after its lease expires.
  await env.DB.prepare(
    "UPDATE observation_parse_jobs SET status='failed',last_error_code='lease_exhausted' WHERE status='running' AND attempts>=? AND lease_until_ms<=?",
  )
    .bind(MAX_ATTEMPTS, Date.now())
    .run();
  await env.DB.prepare(
    "UPDATE parse_runs SET status='error',error='parse_interrupted' WHERE status='pending' AND EXISTS(SELECT 1 FROM observation_parse_jobs j WHERE j.fetch_artifact_id=parse_runs.fetch_artifact_id AND j.parser_name=parse_runs.parser_name AND j.parser_version=parse_runs.parser_version AND j.status='failed' AND j.last_error_code IN ('lease_exhausted','replay_cancelled'))",
  ).run();
  // Also repairs an interrupted post-publication retirement on the next sweep.
  await retireReplacedJobs(env.DB);
  // Registers the deployed transformation identities. Idempotent, and the
  // 0028 trigger aborts here when a parser changed without a version change,
  // which fails the sweep loudly instead of writing unidentifiable results.
  await registerDeployedReleases(env.DB);
}

async function runLane(env: Env, lane: Lane, budget: number): Promise<LaneSummary> {
  const summary: LaneSummary = {
    created: 0,
    parsed: 0,
    error: 0,
    skipped: 0,
    scanned: 0,
    workItems: 0,
    plans: 0,
    budget,
    executed: 0,
    pending: 0,
  };
  let cursor = 0;
  if (lane === "incremental") {
    const items = await consumeWorkItems(env, WORK_ITEMS_PER_SWEEP);
    summary.created = items.created;
    summary.workItems = items.processed;
    summary.scanned = items.examined;
    cursor = items.cursor;
  } else if (lane === "repair") {
    const scan = await repairScan(env);
    summary.created = scan.created;
    summary.scanned = scan.scanned;
    cursor = scan.cursor;
  } else {
    const creation = await replayCreation(env);
    summary.created = creation.created;
    summary.scanned = creation.examined;
    summary.plans = creation.plans;
    cursor = creation.cursor;
  }
  const deployed = JSON.stringify(PARSERS.map(({ name, version }) => ({ name, version })));
  const ready = await env.DB.prepare(READY_JOBS_SQL)
    .bind(lane, MAX_ATTEMPTS, Date.now(), deployed, budget)
    .all<Job>();
  for (const job of ready.results) {
    const parser = PARSERS.find(
      (p) => p.name === job.parser_name && p.version === job.parser_version,
    );
    if (!parser) {
      summary.skipped++;
      continue;
    }
    summary[await parseJob(env, job, parser)]++;
  }
  if (lane === "replay") summary.plans += await completeReplayPlans(env);
  summary.executed = summary.parsed + summary.error;
  // Counts only: what is left for the next ticks, so the scheduled log line
  // shows a drain's progress. The ready query's own eligibility predicate
  // without its clock condition: a job backing off still drains, but one out
  // of attempts, of an undeployed parser or of a stopped plan never does and
  // is not counted. observation_jobs_lane_ready bounds it to the lane's
  // pending rows.
  summary.pending =
    (await env.DB.prepare(
      `SELECT count(*) AS n FROM observation_parse_jobs j WHERE ${RUNNABLE_JOB_SQL} AND j.status='pending'`,
    )
      .bind(lane, MAX_ATTEMPTS, null, deployed)
      .first<number>("n")) ?? 0;
  await env.DB.prepare(
    "UPDATE observation_lane_state SET cursor=coalesce(?,cursor),last_sweep_at_ms=?,last_created=?,last_executed=? WHERE lane=?",
  )
    // The repair cursor mirrors the scan, 0 included when it wraps. The
    // incremental and replay cursors name the last item processed and the last
    // plan stepped, so a sweep that did neither keeps them.
    .bind(
      lane !== "repair" && cursor === 0 ? null : cursor,
      Date.now(),
      summary.created,
      summary.executed,
      lane,
    )
    .run();
  return summary;
}

function clampJobs(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(MAX_LANE_JOBS, Math.trunc(value) || fallback));
}

/** Lanes consume independent budgets in order incremental → repair → replay.
 * `maxJobs` without a lane overrides the incremental budget only (the
 * historical meaning of the sweep budget); with `lane`, only that lane runs. */
export async function sweep(env: Env, options: SweepOptions = {}) {
  const budgets = { ...LANE_BUDGETS };
  const only = options.lane;
  budgets[only ?? "incremental"] = clampJobs(options.maxJobs, budgets[only ?? "incremental"]);
  await maintenance(env);
  const lanes: Partial<Record<Lane, LaneSummary>> = {};
  const totals = { scanned: 0, parsed: 0, error: 0, skipped: 0 };
  for (const lane of LANES) {
    if (only && lane !== only) continue;
    const summary = await runLane(env, lane, budgets[lane]);
    lanes[lane] = summary;
    totals.scanned += summary.scanned;
    totals.parsed += summary.parsed;
    totals.error += summary.error;
    totals.skipped += summary.skipped;
  }
  return { ...totals, lanes };
}

async function command(request: Request): Promise<Record<string, unknown> | null> {
  let value: unknown;
  try {
    // Malformed UTF-8 and a failing stream refuse the command like bad JSON.
    const body = await boundedText(request, 4096, { fatal: true });
    if (body === null) return null;
    value = JSON.parse(body);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

const invalid = (code: string) => Response.json({ error: code }, { status: 400 });
const conflict = (code: string) => Response.json({ error: code }, { status: 409 });

function optionalText(value: unknown, pattern: RegExp): string | null | undefined {
  if (value === undefined || value === null) return null;
  return typeof value === "string" && pattern.test(value) ? value : undefined;
}

async function inspectPlan(env: Env, id: number): Promise<Response> {
  const plan = await env.DB.prepare("SELECT * FROM observation_replay_plans WHERE id=?")
    .bind(id)
    .first<PlanRow>();
  if (!plan) return Response.json({ error: "plan_not_found" }, { status: 404 });
  const counts = await env.DB.prepare(
    "SELECT status,count(*) AS count FROM observation_parse_jobs WHERE replay_plan_id=? GROUP BY status",
  )
    .bind(id)
    .all<{ status: string; count: number }>();
  const jobs = { pending: 0, running: 0, done: 0, failed: 0 };
  for (const row of counts.results)
    if (Object.hasOwn(jobs, row.status)) jobs[row.status as keyof typeof jobs] = row.count;
  // The plan owns only its attached jobs. Show matching work left in other
  // lanes too, so zero created jobs cannot be mistaken for completed parsing.
  const scopeJobs = await env.DB.prepare(`SELECT j.lane,j.status,
    j.replay_plan_id IS ?1 AS attached,j.target_release IS ?2 AS same_target,
    j.attempts>0 AS attempted,count(*) AS jobs
    FROM observation_parse_jobs j JOIN observation_fetch_artifacts a ON a.id=j.fetch_artifact_id
    WHERE a.source_id=?3 AND (?4 IS NULL OR a.dataset=?4)
     AND a.id>?5 AND a.id<=?6 AND j.parser_name=?7 AND j.parser_version=?8
     AND substr(a.fetched_at,1,10)>=coalesce(?9,'0000-00-00')
     AND substr(a.fetched_at,1,10)<=coalesce(?10,'9999-12-31')
    GROUP BY j.lane,j.status,attached,same_target,attempted
    ORDER BY j.lane,j.status,attached,same_target,attempted`)
    .bind(
      plan.id,
      plan.target_release,
      plan.source_id,
      plan.dataset,
      plan.artifact_id_from,
      plan.artifact_id_high_water,
      plan.parser_name,
      plan.parser_version,
      plan.fetched_from,
      plan.fetched_to,
    )
    .all<{
      lane: string;
      status: string;
      attached: number;
      same_target: number;
      attempted: number;
      jobs: number;
    }>();
  return Response.json({
    plan,
    jobs,
    scopeJobs: scopeJobs.results,
    parserDeployed: PARSERS.some(
      (p) => p.name === plan.parser_name && p.version === plan.parser_version,
    ),
  });
}

async function planReplay(env: Env, v: Record<string, unknown>): Promise<Response> {
  const source = optionalText(v.source, /^[a-z0-9-]{1,100}$/);
  const dataset = optionalText(v.dataset, /^[A-Za-z0-9._-]{1,200}$/);
  const targetRelease = optionalText(v.targetRelease, /^[A-Za-z0-9._-]{1,100}$/);
  const fetchedFrom = optionalText(v.fetchedFrom, /^\d{4}-\d{2}-\d{2}$/);
  const fetchedTo = optionalText(v.fetchedTo, /^\d{4}-\d{2}-\d{2}$/);
  const reason = optionalText(v.reason, /^[^\p{Cc}]{1,500}$/u);
  const from = v.artifactIdFrom ?? 0;
  if (!source) return invalid("source_invalid");
  if (dataset === undefined) return invalid("dataset_invalid");
  if (targetRelease === undefined) return invalid("target_release_invalid");
  if (fetchedFrom === undefined || fetchedTo === undefined) return invalid("window_invalid");
  if (!reason) return invalid("reason_required");
  if (typeof from !== "number" || !Number.isSafeInteger(from) || from < 0)
    return invalid("artifact_id_from_invalid");
  // Only a deployed parser version can execute; the registry filter in the
  // ready query would leave any other version pending forever.
  const parser = PARSERS.find((p) => p.name === v.parser && p.version === v.version);
  if (!parser) return invalid("parser_not_deployed");
  const highWater =
    (await env.DB.prepare("SELECT coalesce(max(id),0) AS id FROM fetch_artifacts").first<number>(
      "id",
    )) ?? 0;
  // Parser acceptance is applied at job creation, so this is an upper bound
  // of eligible artifacts in range, never a financial value. "Already parsed"
  // means published (0026): a successful run the projection does not name is
  // not a result an operator should count as done, so replaying it is right.
  const estimate = await env.DB.prepare(
    `SELECT count(*) AS n,coalesce(sum(EXISTS(SELECT 1 FROM published_parse_runs pub WHERE pub.fetch_artifact_id=a.id AND pub.parser_name=?7 AND pub.parser_version=?8)),0) AS parsed
      FROM (${artifactSql}${replayFilterSql}) a`,
  )
    .bind(source, dataset, from, highWater, fetchedFrom, fetchedTo, parser.name, parser.version)
    .first<{ n: number; parsed: number }>();
  const now = Date.now();
  const inserted = await env.DB.prepare(
    `INSERT INTO observation_replay_plans(created_at_ms,updated_at_ms,source_id,dataset,parser_name,parser_version,target_release,artifact_id_from,artifact_id_high_water,fetched_from,fetched_to,status,estimated_artifacts,already_parsed,creation_cursor,reason)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,'planned',?,?,?,?) RETURNING id`,
  )
    .bind(
      now,
      now,
      source,
      dataset,
      parser.name,
      parser.version,
      targetRelease,
      from,
      highWater,
      fetchedFrom,
      fetchedTo,
      estimate?.n ?? 0,
      estimate?.parsed ?? 0,
      from,
      reason,
    )
    .first<{ id: number }>();
  if (!inserted) return conflict("plan_insert_failed");
  return inspectPlan(env, inserted.id);
}

/** Idempotent status transition: reaching `to` from any of `from` or being
 * there already succeeds; any other current status is a conflict. */
async function transition(
  env: Env,
  id: number,
  from: readonly PlanStatus[],
  to: PlanStatus,
): Promise<Response | null> {
  const result = await env.DB.prepare(
    "UPDATE observation_replay_plans SET status=?,updated_at_ms=? WHERE id=? AND status IN (SELECT value FROM json_each(?))",
  )
    .bind(to, Date.now(), id, JSON.stringify(from))
    .run();
  if (result.meta.changes) return null;
  const current = await env.DB.prepare("SELECT status FROM observation_replay_plans WHERE id=?")
    .bind(id)
    .first<PlanStatus>("status");
  if (!current) return Response.json({ error: "plan_not_found" }, { status: 404 });
  return current === to ? null : conflict(`plan_${current}`);
}

async function replayCommand(env: Env, action: string, request: Request): Promise<Response> {
  const v = await command(request);
  if (!v) return invalid("request_invalid");
  if (action === "plan") return planReplay(env, v);
  const id = v.planId;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1)
    return invalid("plan_id_invalid");
  let refused: Response | null = null;
  switch (action) {
    case "start": {
      refused = await transition(env, id, ["planned"], "running");
      if (refused) return refused;
      const plan = await env.DB.prepare("SELECT * FROM observation_replay_plans WHERE id=?")
        .bind(id)
        .first<PlanRow>();
      if (plan) await replayStep(env, plan);
      break;
    }
    case "pause":
      refused = await transition(env, id, ["planned", "running"], "paused");
      break;
    case "resume":
      refused = await transition(env, id, ["paused"], "running");
      break;
    case "cancel": {
      refused = await transition(env, id, ["planned", "running", "paused"], "cancelled");
      if (refused) return refused;
      // Unclaimed work only. Live leases finish; raw and Layer B stay intact.
      await env.DB.prepare(
        "UPDATE observation_parse_jobs SET status='failed',last_error_code='replay_cancelled',lease_token=NULL,lease_until_ms=0 WHERE replay_plan_id=? AND (status='pending' OR (status='running' AND lease_until_ms<=?))",
      )
        .bind(id, Date.now())
        .run();
      break;
    }
    case "inspect":
      break;
    default:
      return new Response("Not found", { status: 404 });
  }
  return refused ?? inspectPlan(env, id);
}

interface LaneJobRow {
  lane: string;
  status: string;
  count: number;
  oldest: number | null;
}

type LaneJobCounts = Record<"pending" | "running" | "done" | "failed", number> & {
  oldestPendingAgeMs: number | null;
};

/** The `lanes` block of `/status`: parse-job counts per lane the 0035 CHECK
 * allows. A stored lane outside them is skipped; the own-key lookup keeps a
 * name such as `__proto__` or `constructor` from reaching an inherited member. */
export function laneJobCounts(
  rows: readonly LaneJobRow[],
  now: number,
): Record<Lane, LaneJobCounts> {
  const lanes: Record<Lane, LaneJobCounts> = {
    incremental: { pending: 0, running: 0, done: 0, failed: 0, oldestPendingAgeMs: null },
    repair: { pending: 0, running: 0, done: 0, failed: 0, oldestPendingAgeMs: null },
    replay: { pending: 0, running: 0, done: 0, failed: 0, oldestPendingAgeMs: null },
  };
  for (const row of rows) {
    const lane = Object.hasOwn(lanes, row.lane) ? lanes[row.lane as Lane] : undefined;
    if (!lane) continue;
    if (
      row.status === "pending" ||
      row.status === "running" ||
      row.status === "done" ||
      row.status === "failed"
    )
      lane[row.status] = row.count;
    if (row.oldest !== null) lane.oldestPendingAgeMs = now - row.oldest;
  }
  return lanes;
}

async function status(env: Env): Promise<Response> {
  const now = Date.now();
  const jobs = await env.DB.prepare(
    "SELECT status,count(*) AS count FROM observation_parse_jobs GROUP BY status",
  ).all();
  const laneRows = await env.DB.prepare(
    "SELECT lane,status,count(*) AS count,min(CASE WHEN status='pending' AND created_at_ms>0 THEN created_at_ms END) AS oldest FROM observation_parse_jobs GROUP BY lane,status",
  ).all<LaneJobRow>();
  const lanes = laneJobCounts(laneRows.results, now);
  const workItems = await env.DB.prepare(
    "SELECT count(*) AS unprocessed,min(enqueued_at_ms) AS oldest FROM observation_work_items WHERE processed_at_ms IS NULL",
  ).first<{ unprocessed: number; oldest: number | null }>();
  const freshness = await env.DB.prepare(
    `SELECT (SELECT max(sealed_at_ms) FROM fetch_run_seals) AS latest_sealed_at_ms,
      (SELECT max(coalesce(a.fetched_at_ms,a.recorded_at_ms)) FROM fetch_artifacts a JOIN fetch_run_seals s ON s.fetch_run_id=a.fetch_run_id) AS latest_sealed_artifact_fetched_at_ms,
      (SELECT max(parsed_at) FROM published_observation_parses) AS latest_parsed_at`,
  ).first<{
    latest_sealed_at_ms: number | null;
    latest_sealed_artifact_fetched_at_ms: number | null;
    latest_parsed_at: string | null;
  }>();
  const laneState = await env.DB.prepare(
    "SELECT lane,cursor,last_sweep_at_ms,last_created,last_executed FROM observation_lane_state ORDER BY lane",
  ).all();
  const plans = await env.DB.prepare(
    `SELECT id,status,source_id,dataset,parser_name,parser_version,target_release,artifact_id_from,artifact_id_high_water,estimated_artifacts,already_parsed,jobs_created,creation_complete,updated_at_ms
      FROM observation_replay_plans WHERE status IN ('planned','running','paused') OR updated_at_ms>? ORDER BY id DESC LIMIT 50`,
  )
    .bind(now - 7 * 24 * 60 * 60 * 1000)
    .all();
  return Response.json({
    parsers: PARSERS.map((p) => ({ name: p.name, version: p.version })),
    jobs: jobs.results,
    lanes,
    workItems: {
      unprocessed: workItems?.unprocessed ?? 0,
      oldestUnprocessedAgeMs: workItems?.oldest == null ? null : now - workItems.oldest,
    },
    freshness: {
      latestSealedAtMs: freshness?.latest_sealed_at_ms ?? null,
      latestSealedArtifactFetchedAtMs: freshness?.latest_sealed_artifact_fetched_at_ms ?? null,
      latestParsedAt: freshness?.latest_parsed_at ?? null,
    },
    laneState: laneState.results,
    replayPlans: plans.results,
    // The latest tick of every lane that keeps no state of its own (0049).
    laneTicks: await laneTickSummary(env.DB, now),
  });
}

interface PolicyComparison {
  sourceId: string;
  parserName: string;
  dataset: string;
  legacy: { count: number };
  coverageV1: { count: number };
  /** Partitions whose current snapshot artifact differs between the two policies. */
  differences: {
    fetchUnitKey: string | null;
    legacyArtifactId: number | null;
    coverageArtifactId: number | null;
  }[];
}

/**
 * A03 shadow comparison: the current snapshot of every container dataset
 * under legacy-warning-compat-v1 and under coverage-v1, with the active row
 * of each dataset. Counts and artifact ids only; never observations,
 * warnings or raw bodies. A dataset is switched to coverage-v1 only after
 * every difference listed here is explained as an intended correction.
 */
export async function snapshotPolicyComparison(env: Env): Promise<Response> {
  const policies = await env.DB.prepare(
    "SELECT source_id,dataset,parser_name,policy_id,policy_version,required_parser_version,replaces_previous_on_complete_empty,unit_scope,snapshot_selection,updated_at_ms FROM dataset_snapshot_policies ORDER BY parser_name,dataset",
  ).all();
  const rows = await env.DB.prepare(
    snapshotPolicyComparisonSql(SNAPSHOT_RELATIONS),
  ).all<SnapshotPolicyComparisonRow>();
  const datasets = new Map<string, PolicyComparison>();
  for (const row of rows.results) {
    // NUL cannot occur in a source id, parser name or dataset, so it is a
    // safe composite-key separator; written as an escape so the file stays
    // text for grep, diff and review tooling.
    const key = `${row.source_id}\u0000${row.parser_name}\u0000${row.dataset}`;
    let entry = datasets.get(key);
    if (!entry) {
      entry = {
        sourceId: row.source_id,
        parserName: row.parser_name,
        dataset: row.dataset,
        legacy: { count: 0 },
        coverageV1: { count: 0 },
        differences: [],
      };
      datasets.set(key, entry);
    }
    if (row.legacy_artifact_id !== null) entry.legacy.count++;
    if (row.coverage_artifact_id !== null) entry.coverageV1.count++;
    if (row.legacy_artifact_id !== row.coverage_artifact_id)
      entry.differences.push({
        fetchUnitKey: row.fetch_unit_key,
        legacyArtifactId: row.legacy_artifact_id,
        coverageArtifactId: row.coverage_artifact_id,
      });
  }
  const comparison = [...datasets.values()];
  return Response.json({
    policies: policies.results,
    datasets: comparison,
    differingDatasets: comparison.filter((entry) => entry.differences.length > 0).length,
  });
}

// ── release adoption routes (A04) ─────────────────────────────────────────
//
// Internal service-binding routes at the same trust level as /sweep. Every
// write route is reachable only when RELEASE_CANDIDATES_ENABLED is "true";
// with the flag absent the pipeline has no adoption surface at all. Responses
// carry identifiers, counts and raw locators, never financial values.

const REEXTRACT_LIMIT_DEFAULT = 100;
const REEXTRACT_LIMIT_MAX = 500;
const DIFFERENCES_LIMIT_MAX = 500;

async function releaseRegister(env: Env, v: Record<string, unknown>): Promise<Response> {
  const parser = PARSERS.find((p) => p.name === v.parser && p.version === v.version);
  if (!parser) return invalid("parser_not_deployed");
  const release = v.metadataExtractorRelease ?? LEGACY_METADATA_RELEASE;
  if (typeof release !== "string" || !isMetadataExtractorRelease(release))
    return invalid("metadata_release_unknown");
  const identity = await releaseIdentity(parser, release);
  try {
    await releaseInsert(
      env.DB,
      { parser, metadataExtractorRelease: release, ...identity },
      new Date().toISOString(),
    ).run();
  } catch {
    // The 0028 guard: this name and version already exist with other code.
    return conflict("parser_release_conflict");
  }
  return Response.json({
    releaseId: identity.releaseId,
    manifestDigest: identity.manifestDigest,
    manifest: identity.manifest,
  });
}

function adoptionRequest(v: Record<string, unknown>): AdoptionRequest | null {
  const expected = v.expectedActiveReleaseId;
  if (
    typeof v.source !== "string" ||
    typeof v.dataset !== "string" ||
    typeof v.parser !== "string" ||
    typeof v.releaseId !== "string" ||
    typeof v.actor !== "string" ||
    typeof v.reason !== "string" ||
    (expected !== null && expected !== undefined && typeof expected !== "string")
  )
    return null;
  return {
    source: v.source,
    dataset: v.dataset,
    parser: v.parser,
    releaseId: v.releaseId,
    expectedActiveReleaseId: typeof expected === "string" ? expected : null,
    actor: v.actor,
    reason: v.reason,
  };
}

async function releaseCommand(env: Env, action: string, request: Request): Promise<Response> {
  const v = await command(request);
  if (!v) return invalid("request_invalid");
  try {
    if (action === "register") return await releaseRegister(env, v);
    if (action === "compare") {
      if (
        typeof v.source !== "string" ||
        typeof v.dataset !== "string" ||
        typeof v.parser !== "string" ||
        typeof v.releaseId !== "string"
      )
        return invalid("request_invalid");
      return Response.json(
        await compareReleases(env.DB, {
          source: v.source,
          dataset: v.dataset,
          parser: v.parser,
          releaseId: v.releaseId,
        }),
      );
    }
    const adoption = adoptionRequest(v);
    if (!adoption) return invalid("request_invalid");
    return Response.json(
      action === "activate"
        ? await activateRelease(env.DB, adoption)
        : await rollbackRelease(env.DB, adoption),
    );
  } catch (error) {
    if (!(error instanceof ReleaseCommandError)) throw error;
    return error.message === "release_activation_conflict"
      ? conflict(error.message)
      : invalid(error.message);
  }
}

/**
 * Bounded, explicit re-extraction. It never skips because a value already
 * exists - that is the D02 acceptance condition - and never writes
 * `observation_artifact_metadata`, so old projections and old parses keep
 * exactly the inputs they had.
 */
async function metadataReextract(env: Env, v: Record<string, unknown>): Promise<Response> {
  const source = optionalText(v.source, /^[a-z0-9-]{1,100}$/u);
  const dataset = optionalText(v.dataset, /^[A-Za-z0-9._-]{1,200}$/u);
  const release = v.extractorRelease;
  const from = v.artifactIdFrom ?? 0;
  const limit = v.limit ?? REEXTRACT_LIMIT_DEFAULT;
  if (!source) return invalid("source_invalid");
  if (dataset === undefined) return invalid("dataset_invalid");
  if (typeof release !== "string" || !isMetadataExtractorRelease(release))
    return invalid("metadata_release_unknown");
  if (typeof from !== "number" || !Number.isSafeInteger(from) || from < 0)
    return invalid("artifact_id_from_invalid");
  if (
    typeof limit !== "number" ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > REEXTRACT_LIMIT_MAX
  )
    return invalid("metadata_limit_invalid");
  const rows = await env.DB.prepare(
    `${artifactSql} AND a.source_id=?1 AND (?2 IS NULL OR a.dataset=?2) AND a.id>?3 ORDER BY a.id LIMIT ?4`,
  )
    .bind(source, dataset, from, limit)
    .all<ArtifactRow>();
  const summary = { examined: 0, ok: 0, absent: 0, errors: 0, cursor: from };
  const now = new Date().toISOString();
  for (const row of rows.results) {
    const extraction = await extractMetadata(
      { db: env.DB, read: (manifest) => verifiedBytes(env, manifest) },
      row,
      release,
      true,
    );
    await persistProjection(env.DB, row, release, extraction, now);
    summary.examined++;
    if (extraction.status === "ok") summary.ok++;
    else if (extraction.status === "absent") summary.absent++;
    else summary.errors++;
    summary.cursor = row.id;
  }
  return Response.json({
    release,
    ...summary,
    complete: rows.results.length < limit,
  });
}

/**
 * Artifacts whose newest projection under `release` disagrees with the legacy
 * one. Ids and changed field names only: no statement state, period or any
 * other provider value leaves this route.
 */
async function metadataDifferences(env: Env, url: URL): Promise<Response> {
  const release = url.searchParams.get("release") ?? "";
  const limit = Number(url.searchParams.get("limit") ?? "100");
  if (!isMetadataExtractorRelease(release) || release === LEGACY_METADATA_RELEASE)
    return invalid("metadata_release_unknown");
  if (!Number.isInteger(limit) || limit < 1 || limit > DIFFERENCES_LIMIT_MAX)
    return invalid("metadata_limit_invalid");
  const rows = await env.DB.prepare(
    `SELECT n.fetch_artifact_id AS artifact_id,n.status AS next_status,n.output_json AS next_json,
      l.status AS legacy_status,l.output_json AS legacy_json
      FROM metadata_projections n
      JOIN legacy_metadata_projections l ON l.fetch_artifact_id=n.fetch_artifact_id
      WHERE n.extractor_release=?1 AND n.id=(SELECT max(q.id) FROM metadata_projections q
        WHERE q.fetch_artifact_id=n.fetch_artifact_id AND q.extractor_release=?1)
      ORDER BY n.fetch_artifact_id LIMIT ?2`,
  )
    .bind(release, limit)
    .all<{
      artifact_id: number;
      next_status: string;
      next_json: string;
      legacy_status: string;
      legacy_json: string;
    }>();
  const differences: { artifactId: number; changed: string[] }[] = [];
  for (const row of rows.results) {
    const legacy = JSON.parse(row.legacy_json) as Record<string, unknown>;
    const next = JSON.parse(row.next_json) as Record<string, unknown>;
    const changed = Object.keys(legacy).filter(
      (field) => JSON.stringify(legacy[field] ?? null) !== JSON.stringify(next[field] ?? null),
    );
    if (row.legacy_status !== row.next_status) changed.push("status");
    if (changed.length) differences.push({ artifactId: row.artifact_id, changed: changed.sort() });
  }
  return Response.json({
    release,
    compared: rows.results.length,
    differing: differences.length,
    differences,
  });
}

export interface ScheduledStages {
  parse: (env: Env) => Promise<object>;
  identity: (env: Env) => Promise<object>;
  /**
   * A07 balance projection. Always present: the job itself reports `skipped`
   * when BALANCE_PROJECTION_ENABLED is off, so the caller never branches on
   * the flag.
   */
  balanceProjection: (env: Env) => Promise<object>;
  /**
   * U08 shared-R2 terminal scan. Always wired like the projection: the scan
   * itself reports `skipped` while SHARED_R2_INGEST_ENABLED is off, so the
   * log shows the lane exists and is off rather than nothing at all
   * (docs/processor.md). It spends the invocation's registration budget,
   * which it shares with `operations`.
   */
  collection?: (env: Env, context: InvocationContext) => Promise<object>;
  /**
   * Rule `instrument-auto-v1` (ADR 0055 amendment 2026-11-08): SBI's bare
   * domestic code adopted onto SBI's listing of the same code, as a rule
   * decision. No flag; a cheap gate ends the tick when no pair waits, and the
   * full candidate read runs at most hourly. Absent stage means it never runs.
   */
  instrumentAutoAdoption?: (env: Env) => Promise<object>;
  /**
   * ADR 0133: each MoneyForward connection reviewed against its provider's
   * direct captures by account number. No flag; a one-row gate ends the tick
   * until a new MoneyForward run arrives. Absent stage means it never runs.
   */
  accountConnectionReview?: (env: Env) => Promise<object>;
  /** A10 reconciliation. Absent stage, or the flag off, means the lane never runs. */
  reconcile?: (env: Env) => Promise<object>;
  /**
   * The card settlement candidate sweep (docs/card-settlements.md). Gated by
   * RECONCILIATION_ENABLED like `reconcile`, but its own lane: it fails, logs
   * and records its tick on its own (docs/processor.md §6).
   */
  settlements?: (env: Env) => Promise<object>;
  /**
   * Rule `card-settlement-auto-v1` (ADR 0139's rule amendment): accepts what
   * the owner's debit-account settings would settle and withdraws its own
   * acceptances no live setting covers. Same flag, right after the settlement
   * sweep whose complete candidate set it needs. Absent stage means it never runs.
   */
  settlementAuto?: (env: Env) => Promise<object>;
  /**
   * Rule `own-transfer-auto-v1` (ADR 0154): records a transfer between two of
   * the owner's SBI Shinsei accounts whose rows name each other as one event.
   * Same flag. Absent stage means it never runs.
   */
  ownTransferAuto?: (env: Env) => Promise<object>;
  /**
   * MyJCB 「カード情報」 readings (ADR 0032, migration 0060), under the same
   * flag as the settlement sweep, which reads them. Absent stage means the
   * lane never runs.
   */
  debitAccounts?: (env: Env) => Promise<object>;
  /**
   * Card purchase recognition (docs/economic-events.md). Absent stage, or
   * PURCHASE_RECOGNITION_ENABLED off, means the lane never runs and writes
   * nothing.
   */
  purchases?: (env: Env) => Promise<object>;
  /** A11 reward promotion. Absent stage, or the flag off, means the lane never runs. */
  rewards?: (env: Env) => Promise<object>;
  /**
   * U16: the reward expiry and simulation projection in the READ database.
   * Absent stage, or the flag off, means the lane never runs and nothing is
   * written to READ (docs/rewards.md).
   */
  rewardReadProjection?: (env: Env) => Promise<object>;
  /**
   * Provider prices promoted to `price_observations` by the closed rule list
   * (ADR 0020, docs/calculation-and-reports.md §1). No flag: it writes only
   * append-only prices and their claims, which no reader uses until it selects
   * them, and it records its tick like the other stateless lanes.
   */
  prices?: (env: Env) => Promise<object>;
  /** A12 report job. Absent stage, or the flag off, means the lane never runs. */
  reports?: (env: Env) => Promise<object>;
  /**
   * A09: accepted decisions reach the read models here, not at commit time.
   * Optional like `reconcile`, so a test may run a subset of the lanes; the
   * default stages always wire it, which is what the deployed cron runs.
   */
  decisions?: (env: Env) => Promise<object>;
  /**
   * U06/U08 operations dispatch. Reports `skipped` unless OPS_DISPATCH_ENABLED
   * is set; it runs before the decision outbox and never completes an
   * operation merely by handing its work over (contracts/stages.json). An
   * `import` spends the same registration budget as the scan.
   */
  operations?: (env: Env, context: InvocationContext) => Promise<object>;
  /**
   * The official-site maintenance re-survey (ADR 0050). Absent stage, or
   * MAINTENANCE_SURVEY_ENABLED off, means the lane never runs. It only ever
   * proposes: no rule changes until an operator accepts.
   */
  maintenanceSurvey?: (env: Env) => Promise<object>;
  /**
   * The audit log's daily overflow aggregate (ADR 0064): one `overflow`
   * record per counter row of a UTC day that has ended. No flag: it writes
   * only when an earlier day's cap was passed.
   */
  auditOverflow?: (env: Env) => Promise<object>;
}
const defaultStages: ScheduledStages = {
  parse: (env) => sweep(env),
  // Sized to what the incremental and repair lanes publish per tick, so a
  // re-parse is identified on the tick that published it unless the sweep's
  // 200-observation cap or an older backlog defers it (IDENTITY_RUNS_PER_TICK).
  // Reads only its gate row while nothing it reads has moved since a tick
  // found no candidate (src/identity-sweep-lane.ts, migration 0110).
  identity: (env) => identitySweepLane(env.DB, resolveIdentity, IDENTITY_RUNS_PER_TICK),
  instrumentAutoAdoption: (env) => instrumentAutoAdoptionLane(env.DB),
  accountConnectionReview: (env) => accountConnectionReviewLane(env.DB, env.EVIDENCE),
  // Lists and registers nothing unless SHARED_R2_INGEST_ENABLED is set; the
  // scan returns `skipped` without touching R2 or CORE (docs/processor.md).
  collection: (env, context) => collectionScanStage(env, context),
  // Off unless BALANCE_PROJECTION_ENABLED is "1"; the job itself returns
  // `skipped` rather than the caller branching on the flag.
  balanceProjection: (env) => runBalanceProjection(env),
  reconcile: (env) => reconciliationSweep(env.DB),
  settlements: (env) => cardSettlementSweep(env.DB),
  settlementAuto: (env) => cardSettlementAutoLane(env.DB),
  ownTransferAuto: (env) => ownTransferAutoLane(env.DB),
  debitAccounts: (env) => cardDebitAccountSweep(env),
  purchases: (env) => cardPurchaseSweep(env.DB),
  rewards: (env) => rewardClaimsStage(env),
  rewardReadProjection: (env) => rewardReadProjectionStage(env),
  prices: (env) => pricePromotionSweep(env.DB),
  reports: (env) => {
    // One clock reading for both fields: the run records when it ran, and the
    // cutoff admits everything recorded up to that same instant.
    const now = new Date().toISOString();
    return runReportJob(env, {
      actor: "report-job",
      now,
      unitRef: REPORT_BASE_UNIT,
      perimeterRef: REPORT_PERIMETER,
      knowledgeCutoff: now,
      decimalPolicyRelease: DECIMAL_POLICY_RELEASE,
    });
  },
  // A07 owns the balance-projection target: an accepted decision changes
  // which scopes overlap, so the projection rebuilds on the same tick instead
  // of waiting for the next cron (docs/balance-read-model.md).
  decisions: (env) =>
    dispatchDecisionOutbox(env.DB, {
      processors: { "balance-projection": balanceProjectionOutboxProcessor(env) },
    }),
  // ADR 0048: a collector request reaches the same named RPC binding the
  // alarm calls, for every connection. An import whose registration threw is
  // logged by its error class only; the lane goes on and the request is looked
  // at again later.
  operations: (env, context) =>
    dispatchOperations(collectionEnv(env), {
      budget: context.registration,
      collectors: (connection) => collectorBinding<CollectorRpc>(env, connection.workspace),
      onFailure: (code) =>
        console.log(JSON.stringify({ event: "operation_dispatch_registration_failed", code })),
    }),
  maintenanceSurvey: (env) =>
    maintenanceSurveyLane(env, { transport: (url, init) => fetch(url, init) }),
  auditOverflow: (env) => auditOverflowStage(env),
};

/**
 * The deployed `collection_scan` stage. A registration that throws is counted
 * in the scan's `failed` and never stops the page (G1-13); each one is also
 * logged here as one `collection_scan_registration_failed` line carrying the
 * error's class as a closed code (the 0049 grammar, else `unknown`), never
 * its message, which may quote a key.
 */
export function collectionScanStage(
  env: Env,
  context: InvocationContext,
  log: (line: string) => void = (line) => console.log(line),
): Promise<ScanSummary> {
  return collectionScan(collectionEnv(env), {
    budget: context.registration,
    onFailure: (code) =>
      log(
        JSON.stringify({
          event: "collection_scan_registration_failed",
          code: /^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(code) ? code : "unknown",
        }),
      ),
  });
}

/**
 * The Worker `Env` as the collection and dispatch lanes need it. The vars are
 * optional there, so a deployment that has not been given them behaves as if
 * the flags were off rather than failing to start.
 */
function collectionEnv(env: Env): DispatchEnv {
  return env as unknown as DispatchEnv;
}

/** The read budget's clock, threshold and error line, injectable for tests. */
export interface ReadBudgetGuard {
  now?: () => number;
  budget?: number;
  alert?: (line: string) => void;
}

/** Each stage is isolated: a parse-sweep failure is logged as its own event
 * and never stops the identity projection. Log lines carry counts and safe
 * codes only, never provider values or exception text. The stages of one
 * invocation share `context`: one registration budget, one count of failures
 * that named a platform limit.
 *
 * The lanes that otherwise leave only that log line also record each tick in
 * `processor_lane_ticks` (migration 0049, `src/lane-ticks.ts`): ran, skipped
 * because the flag is off, or failed with the same safe code. A lane whose
 * stage is not wired records nothing, and a flag that is off still logs
 * nothing. */
export async function runScheduled(
  env: Env,
  stages: ScheduledStages = defaultStages,
  log: (line: string) => void = (line) => console.log(line),
  context: InvocationContext = invocationContext(),
  guard: ReadBudgetGuard = {},
): Promise<void> {
  const reconciliation = reconciliationEnabled(env.RECONCILIATION_ENABLED);
  // ADR 0129: above the daily read budget, the derived lanes run on the first
  // scheduled tick of each hour only, and that tick logs the error once. The
  // tick counts itself before any lane runs, even when the budget could not be
  // read. A count that fails is logged at error level; over the budget the
  // tick then runs as throttled, since D1 is likely unable to record the
  // hour's first tick at all (src/read-budget.ts).
  const alert = guard.alert ?? ((line: string) => console.error(line));
  const nowMs = (guard.now ?? Date.now)();
  const budget = await readBudgetState(env.DB, nowMs, guard.budget);
  let throttled = budget?.throttled ?? false;
  try {
    if ((await claimScheduledTick(env.DB, nowMs)) > 1 && budget?.over) throttled = true;
  } catch {
    alert(JSON.stringify({ event: "read_budget_claim_failed", over: budget?.over ?? null }));
    if (budget?.over) throttled = true;
  }
  if (budget?.over && !throttled)
    alert(
      JSON.stringify({
        event: "d1_read_budget_exceeded",
        rowsRead24h: budget.rowsRead24h,
        budget: guard.budget ?? D1_ROWS_READ_DAILY_BUDGET,
      }),
    );
  // [event, stage, whether its flag lets it run this tick]
  const lanes: [
    string,
    ((env: Env, context: InvocationContext) => Promise<object>) | undefined,
    boolean,
  ][] = [
    ["observation_sweep", stages.parse, true],
    // U08: terminals persisted in the shared DATA bucket are registered
    // before the identity sweep, so a run found this tick can reach identity
    // and parsing on the same tick rather than waiting for the next one.
    // The stage reports itself `skipped` while SHARED_R2_INGEST_ENABLED is
    // off, like the projection lane, so an operator can see it is off.
    ["collection_scan", stages.collection, true],
    ["identity_sweep", stages.identity, true],
    // Right after identity, so a pair a tick's identity run created is
    // looked at on the same tick (ADR 0055 amendment 2026-11-08).
    [INSTRUMENT_AUTO_ADOPTION_LANE, stages.instrumentAutoAdoption, true],
    // After identity, so a connection's direct references a tick identified
    // can be pinned on the same tick (ADR 0133).
    [ACCOUNT_CONNECTION_REVIEW_LANE, stages.accountConnectionReview, true],
    // The projection lane always runs and reports itself skipped while its
    // own flag is off (docs/balance-read-model.md).
    ["balance_projection", stages.balanceProjection, true],
    // Off unless RECONCILIATION_ENABLED is set: a deploy with the flag off
    // logs nothing new and records only a skipped tick
    // (docs/economic-events.md).
    ["reconciliation_sweep", stages.reconcile, reconciliation],
    // Same flag, its own lane, so a failure of either sweep no longer hides
    // the other's counts (docs/card-settlements.md).
    // The debit accounts MyJCB pages state, read before the settlement sweep
    // that attaches them to candidates as evidence (docs/card-settlements.md).
    ["card_debit_account_sweep", stages.debitAccounts, reconciliation],
    ["card_settlement_sweep", stages.settlements, reconciliation],
    // The acceptance rule reads the candidates the sweep just proposed, and
    // waits while the sweep's pass is not clean (docs/card-settlements.md).
    ["card_settlement_auto", stages.settlementAuto, reconciliation],
    // Transfers between two own accounts whose bank rows name each other; it
    // reads only bank rows, no candidate (docs/economic-events.md).
    ["own_transfer_auto", stages.ownTransferAuto, reconciliation],
    // Off unless PURCHASE_RECOGNITION_ENABLED is set: then adopted Vpass and
    // MyJCB usage rows become purchase/refund events, each with a rule
    // decision. Right after reconciliation, which reads the same rows as
    // candidates and writes none of these events (docs/economic-events.md).
    [
      "purchase_recognition",
      stages.purchases,
      purchaseRecognitionEnabled(env.PURCHASE_RECOGNITION_ENABLED),
    ],
    // Off unless REWARD_CLAIMS_ENABLED is set, so a normal deploy promotes
    // nothing and logs nothing new (docs/rewards.md).
    ["reward_claims_sweep", stages.rewards, rewardClaimsEnabled(env.REWARD_CLAIMS_ENABLED)],
    // U16: the reward second stage reads the claims the sweep above promoted,
    // so it runs after it and before the report job. Off unless
    // REWARD_READ_PROJECTION_ENABLED is set (docs/rewards.md).
    [
      "reward_read_projection",
      stages.rewardReadProjection,
      rewardReadProjectionEnabled(env.REWARD_READ_PROJECTION_ENABLED),
    ],
    // After identity and before the report job, which reads the prices it
    // promotes: provider prices become `price_observations` rows by the closed
    // rule list, at most 500 claims a tick (docs/calculation-and-reports.md §1).
    // Always on; it writes append-only prices and claims only.
    ["price_promotion", stages.prices, true],
    // Off unless REPORTS_ENABLED is set, for the same reason
    // (docs/calculation-and-reports.md).
    ["report_job", stages.reports, reportsEnabled(env.REPORTS_ENABLED)],
    // Off unless MAINTENANCE_SURVEY_ENABLED is set: then it re-reads the
    // allowlisted official maintenance pages on their cadence and proposes
    // changed windows, never adopting one (ADR 0050, docs/schedules.md).
    ["maintenance_survey", stages.maintenanceSurvey, maintenanceSurveyEnabled(env)],
    // U06/U08: accepted operations are handed to their executor before the
    // outbox, so work this tick accepted can still reach it. Reports
    // `skipped` unless OPS_DISPATCH_ENABLED is set.
    ["operation_dispatch", stages.operations, true],
    // A09: the decision outbox runs last, after the projections a decision may
    // have invalidated (docs/change-lifecycle.md).
    ["decision_outbox", stages.decisions, true],
    // ADR 0064: the audit records of the reads and refusals a principal made
    // past a day's cap, aggregated once that day has ended.
    ["audit_overflow", stages.auditOverflow, true],
  ];
  // While throttled, the identity sweep still runs on every tick if its last
  // run took a full page, so a backlog drains in hours (src/read-budget.ts).
  const identityDraining =
    throttled &&
    (await identityBacklogDraining(
      env.DB,
      // The lane tick records' own clock (the loop below), not the guard's.
      Date.now(),
      IDENTITY_RUNS_PER_TICK,
      IDENTITY_SWEEP_OBSERVATIONS,
    ));
  // One correlation id for the lane audit records of this invocation.
  const correlationId = crypto.randomUUID();
  for (const [event, stage, enabled] of lanes) {
    if (!stage) continue;
    if (
      throttled &&
      enabled &&
      READ_BUDGET_THROTTLED_LANES.has(event) &&
      !(event === "identity_sweep" && identityDraining)
    ) {
      // Not a tick of the lane: it did not run, and its flag is not off.
      log(JSON.stringify({ event, skipped: "read_budget" }));
      continue;
    }
    const startedAtMs = Date.now();
    const observation = observeLane(env, context, event);
    if (!enabled) {
      observation.finish("skipped");
      await recordTick(env.DB, event, startedAtMs, { outcome: "skipped-by-flag" }, log);
      continue;
    }
    // The lanes that write decisions, proposals or settings get one audit
    // record per tick that wrote any (ADR 0064, src/lane-audit.ts). The mark
    // and the record are read and written outside the lane's metered scope.
    const mark = await markLaneAudit(env.DB, event, log);
    let tick: LaneTickResult;
    try {
      const result = await stage(observation.env, context);
      observation.finish("ran", result);
      log(JSON.stringify({ event, ...result }));
      tick = { outcome: "ran", result };
    } catch (error) {
      const code = laneFailureCode(error);
      // Whether the platform refused the invocation at a documented limit is
      // the one thing the probe keeps from the error; the text is dropped.
      const limit = platformLimitError(error);
      if (limit) context.limitErrors += 1;
      observation.finish("failed", undefined, limit);
      log(JSON.stringify({ event: `${event}_failed`, code, ...(limit ? { limit: true } : {}) }));
      tick = { outcome: "failed", code };
    }
    await recordTick(env.DB, event, startedAtMs, tick, log);
    await recordLaneAudit(env.DB, event, mark, tick, correlationId, log);
  }
}

/**
 * One cron or queue invocation, metered: every binding the lanes use counts
 * what they do, and one `invocation_budget` line reports it when the
 * invocation ends, however it ends (issue #87, docs/operations.md).
 */
export async function meteredInvocation(
  trigger: "scheduled" | "queue",
  env: Env,
  work: (env: Env, context: InvocationContext) => Promise<void>,
  log: (line: string) => void = (line) => console.log(line),
  now: () => number = Date.now,
): Promise<void> {
  const meter = new OperationMeter();
  const context = invocationContext();
  const startedAtMs = now();
  try {
    await work(meteredEnv(env, meter), context);
  } finally {
    // ADR 0129: the hour's rows read, outside the meter. A failed write only
    // loses this invocation's count; it never fails the invocation.
    if (typeof env.DB === "object" && env.DB !== null)
      try {
        await recordRowsRead(
          env.DB,
          startedAtMs,
          meter.summary().d1RowsRead.reported ?? 0,
          trigger,
        );
      } catch {
        console.log(JSON.stringify({ event: "read_budget_record_failed" }));
      }
    log(JSON.stringify(invocationProbe(trigger, meter, context)));
  }
}

/**
 * The queue consumer's work for one batch. Every message of the batch shares
 * the invocation's registration budget; a message whose registration did not
 * start because the budget was spent is retried, exactly like a retryable
 * one, and is idempotent when it runs again.
 */
export async function consumeTerminalNotifications(
  messages: readonly Pick<Message<unknown>, "body" | "ack" | "retry">[],
  env: Env,
  context: InvocationContext,
  log: (line: string) => void = (line) => console.log(line),
): Promise<void> {
  for (const message of messages) {
    const observation = observeLane(env, context, "collection_notification");
    let event: Record<string, unknown>;
    try {
      const result = await handleTerminalNotification(
        collectionEnv(observation.env),
        { body: message.body },
        { budget: context.registration },
      );
      event = { event: "collection_notification", ...result };
      if (result.outcome === "retryable" || result.outcome === "deferred") {
        message.retry();
        observation.queueAction("retry");
      } else {
        message.ack();
        observation.queueAction("ack");
      }
      observation.finish("ran", result);
    } catch (error) {
      // Closed codes only: never the exception text, a class name, a key or a value.
      const code = laneFailureCode(error);
      const limit = platformLimitError(error);
      if (limit) context.limitErrors += 1;
      event = { event: "collection_notification_failed", code, ...(limit ? { limit: true } : {}) };
      observation.finish("failed", undefined, limit);
      message.retry();
      observation.queueAction("retry");
    }
    log(JSON.stringify(event));
  }
}

export default {
  async scheduled(_event: ScheduledController, env: Env): Promise<void> {
    await meteredInvocation("scheduled", env, (metered, context) =>
      runScheduled(metered, defaultStages, undefined, context),
    );
  },
  /**
   * R2 event notifications for the shared DATA bucket (U08). The queue only
   * wakes the Processor sooner; the terminal in R2 is the record, so a
   * message that cannot be trusted is acknowledged and dropped rather than
   * retried forever — the `collection_scan` lane finds the run anyway
   * (G1-04). A registration that could not finish is retried through the
   * queue's own retry, and is idempotent when it runs again (G1-05). One that
   * stopped at the batch's registration budget is `pending` and acknowledged:
   * the scan continues it on the next tick (issue #87).
   */
  async queue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
    await meteredInvocation("queue", env, (metered, context) =>
      consumeTerminalNotifications(batch.messages, metered, context),
    );
  },
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    // The release postcheck (unified plan 11 §6, docs/processor.md). This
    // Worker is published on no hostname, so the App asks it over the
    // `PIPELINE` service binding after authenticating the caller; a request
    // that did not arrive that way is refused, not answered. Read-only.
    const delegatedScheduling =
      (await delegatedMaintenanceRoute(request, env, url)) ??
      (await delegatedScheduleRoute(request, env, url)) ??
      (await delegatedSurveyRoute(request, env, url));
    if (delegatedScheduling) return delegatedScheduling;
    const scheduling = await scheduleRoute(request, env, url);
    const qualityAlarms = await collectionQualityAlarmRoute(request, env, url);
    if (qualityAlarms) return qualityAlarms;
    if (scheduling) return scheduling;
    const health = await internalHealthRoute(request, env, path);
    if (health) return health;
    if (request.method === "POST" && path === "/identity-sweep") {
      const source = url.searchParams.get("source") ?? undefined;
      if (source && !/^[a-z0-9-]{1,100}$/.test(source))
        return new Response("Invalid source", { status: 400 });
      const maxRuns = Number(url.searchParams.get("maxRuns") ?? "8");
      if (!Number.isInteger(maxRuns) || maxRuns < 1 || maxRuns > 40)
        return new Response("Invalid batch", { status: 400 });
      return Response.json(await identitySweep(env.DB, resolveIdentity, maxRuns, source));
    }
    // A09 change lifecycle. Private service-binding routes with the same trust
    // level as /sweep: the evidence browser authenticates the human and
    // forwards the verified actor here, and this Worker stays the only writer
    // of the decision, approval, receipt and outbox tables.
    const changeResponse = await changeCommandRoute(env, request, path);
    if (changeResponse) return changeResponse;
    if (request.method === "POST" && path === "/identity-revise") {
      // Internal service-binding endpoint; no public route. Bound request bytes.
      // The body may carry an operation id and an action; the actor never
      // comes from the body. Without the trusted-caller header the actor is
      // the unverified legacy CLI. A09 replaces this with the authenticated
      // command path.
      const v = await command(request);
      if (!v) return new Response("Invalid request", { status: 400 });
      const action = v.action === undefined ? "assign" : v.action;
      if (
        (v.kind !== "account" && v.kind !== "instrument") ||
        typeof v.referenceId !== "string" ||
        (action === "assign" ? typeof v.targetId !== "string" : v.targetId !== null) ||
        typeof v.expectedRevision !== "number" ||
        typeof v.reason !== "string" ||
        (action !== "assign" && action !== "release-override") ||
        (v.operationId !== undefined && typeof v.operationId !== "string")
      )
        return new Response("Invalid request", { status: 400 });
      const verifiedActor = request.headers.get("x-kogane-verified-actor");
      if (verifiedActor !== null && !/^[a-z0-9][a-z0-9._:@/-]{0,127}$/u.test(verifiedActor))
        return new Response("Invalid request", { status: 400 });
      const result = await executeIdentityCommand(
        env.DB,
        {
          operationId: v.operationId ?? crypto.randomUUID(),
          actorId: verifiedActor ?? "legacy-cli",
          actorVerification: verifiedActor === null ? "legacy-unknown" : "server",
          action,
          kind: v.kind,
          referenceId: v.referenceId,
          expectedRevision: v.expectedRevision,
          targetId: action === "assign" ? (v.targetId as string) : null,
          reason: v.reason,
        },
        IDENTITY_POLICY_VERSION,
      );
      if (!result.ok)
        return new Response("Revision conflict or invalid identity", {
          status: 409,
          headers: { "x-kogane-error": result.error },
        });
      return Response.json({ revised: true, replayed: result.replayed, receipt: result.receipt });
    }
    if (request.method === "POST" && path === "/sweep") {
      const options: SweepOptions = {};
      const lane = url.searchParams.get("lane");
      if (lane !== null) {
        if (!LANES.includes(lane as Lane)) return invalid("lane_invalid");
        options.lane = lane as Lane;
      }
      const maxJobs = url.searchParams.get("maxJobs");
      if (maxJobs !== null) options.maxJobs = Number(maxJobs);
      return Response.json(await sweep(env, options));
    }
    // Replay commands share the private service-binding trust level of /sweep.
    const replay = /^\/replay\/(plan|start|pause|resume|cancel|inspect)$/.exec(path);
    if (request.method === "POST" && replay) return replayCommand(env, replay[1]!, request);
    if (request.method === "GET" && path === "/status") return status(env);
    // Release adoption (docs/release-adoption.md). The audit view is always
    // readable; every command needs the flag.
    if (request.method === "GET" && path === "/release/status")
      return Response.json(await releaseStatus(env.DB));
    if (request.method === "GET" && path === "/metadata/differences")
      return metadataDifferences(env, url);
    if (request.method === "POST" && candidatesEnabled(env)) {
      const release = /^\/release\/(register|compare|activate|rollback)$/.exec(path);
      if (release) return releaseCommand(env, release[1]!, request);
      if (path === "/metadata/reextract") {
        const v = await command(request);
        return v ? metadataReextract(env, v) : invalid("request_invalid");
      }
    }
    // Internal service-binding route, like /status: identifiers and counts only.
    if (request.method === "GET" && path === "/snapshot-policy/compare")
      return snapshotPolicyComparison(env);
    // Publication gate operations (docs/publication-gate.md): the consistency
    // check is read-only; repair is bounded, idempotent and records its actor.
    if (request.method === "GET" && path === "/publication/consistency")
      return Response.json(await publicationConsistency(env.DB));
    if (request.method === "POST" && path === "/publication/repair") {
      const v = await command(request);
      if (!v || typeof v.actor !== "string" || typeof v.reason !== "string")
        return invalid("publication_request_invalid");
      const limit = v.limit === undefined ? REPAIR_LIMIT_DEFAULT : v.limit;
      if (typeof limit !== "number") return invalid("publication_limit_invalid");
      try {
        return Response.json(
          await repairPublication(env.DB, { actor: v.actor, reason: v.reason, limit }),
        );
      } catch (error) {
        const code = error instanceof Error ? error.message : "";
        if (code.startsWith("publication_")) return invalid(code);
        throw error;
      }
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
