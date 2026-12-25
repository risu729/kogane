// The wire shape of `GET /api/collection-quality`,
// `GET /api/collection-quality/<sourceId>` (docs/evidence-browser.md, ADR 0045)
// and `GET /api/collection-quality/<sourceId>/accounts` (ADR 0088).
//
// What each collection stage of a source, and of each source × unit × dataset
// × period, last did, in codes. Nothing here is an amount or a merchant: every
// field is an identifier (fetch unit keys included, ADR 0045), a period, a
// capture or receipt time, a count of stored records, a code from a closed
// list, or a stored stage code of the safe-code shape (`unclassified` for any
// other stored text). The one stored label passed on as stored is a MyJCB
// period label the month rule does not read (`statement-slot` below). A
// state that is missing, unconfirmed or partial is a reason code, never a
// zero and never "complete" (INV05); a cell with no current capture is
// `no-current` with its reasons, not an empty success.
//
// Shape only: the client recalculates nothing, and an answer carrying a field
// the contract does not name is refused rather than displayed. The schemas
// are zod's (`zod/mini`, the tree-shakable build of the zod release services/app
// already pins), strict objects throughout, and the TypeScript types are
// inferred from them, so the shape is stated once.
import * as z from "zod/mini";
import { PAGE_READ_SCHEMA_VERSION } from "./api-contract.ts";
import {
  COLLECTION_FRESHNESS_POLICY,
  COLLECTION_FRESHNESS_STATES,
  collectionFreshness,
  consistentFreshness,
  tokyoDate,
} from "../../domain/src/collection-freshness.ts";
import { READ_DETAILS } from "../../domain/src/read-detail.ts";
import { AGGREGATOR_LINK_REASONS } from "../../parsers/src/aggregator-link-status.ts";
import { validInstantText } from "../../domain/src/time.ts";

export const COLLECTION_QUALITY_PATH = "/api/collection-quality";
export const COLLECTION_QUALITY_API_VERSION = 5;
/** Cells per page; the read fetches one more to report truncation. */
export const COLLECTION_QUALITY_PAGE = 500;
/** More schedules or sources than this in one summary is refused, never cut. */
export const COLLECTION_QUALITY_BOUND = 200;

/** `collection_schedules.kind` (CORE 0065). */
const SCHEDULE_KINDS = ["collection", "keepalive", "processor", "manual", "email"] as const;
/** `collection_schedule_occurrences.status` (CORE 0065). */
const OCCURRENCE_STATUSES = [
  "started",
  "completed",
  "failed",
  "uncertain",
  "not_dispatched",
] as const;
/** `collection_runs.provider_outcome`, the terminal's own claim (CORE 0039). */
const PROVIDER_OUTCOMES = ["success", "partial", "failed"] as const;
/** `collection_runs.coverage_status` (CORE 0039). */
const COVERAGE_STATUSES = ["complete", "partial", "unknown"] as const;
/**
 * Where a terminal named by a schedule receipt stands in CORE:
 * `registered` (its run is a visible fetch run), `pending` (seen, neither
 * registered nor blocked), `blocked` (seen and refused with a code),
 * `unrecorded` (no `collection_runs` row yet: the scan has not seen it).
 */
const REGISTRATION_STATES = ["registered", "pending", "blocked", "unrecorded"] as const;

/**
 * Which existing rule decides that a cell's capture is current:
 * SMBC request keys, MoneyForward account-months, V Point complete runs and
 * MyJCB connections compose Transactions/Balances' unchanged selections.
 * Capture membership is not a guarantee of full provider-history coverage;
 * missing published-parse claims are `coverage_not_recorded`.
 * `container-snapshot` the dataset snapshot policies (`completeSnapshotCandidates`),
 * `global-pass-month`, `vpass-card-month` and `myjcb-statement-slot` the
 * per-source snapshot CTEs of `packages/read-model/src/sql.ts`, and
 * `published-eligible` a published parse of a parse-eligible run
 * (`activeStateProjection`), the rule every other current list starts from.
 */
const CURRENT_RULES = [
  "container-snapshot",
  "global-pass-month",
  "vpass-card-month",
  "myjcb-statement-slot",
  "smbc-request-key",
  "moneyforward-account-month",
  "v-point-complete-run",
  "myjcb-connection",
  "published-eligible",
] as const;

/**
 * How a cell's period is named: `latest` (one period, the newest capture),
 * `request-key` (SMBC's complete artifact key, an opaque request partition,
 * not a parsed date range), `account-month` (MoneyForward's existing key
 * substring), `connection` (MyJCB's existing key prefix, an opaque connection,
 * not a payment month),
 * `activity-month` (GLOBAL PASS `YYYY-MM`), `statement-month` (Vpass
 * `YYYYMM`), `statement-slot` (MyJCB payment month `YYYY-MM` with its
 * statement state, as `myjcbStatementSlot` reads it: a relative label no rule
 * places has no value, and any other label the month reading does not place
 * is its own slot and is shown as stored, as card usage's `statement_period`
 * shows it).
 */
const PERIOD_KINDS = [
  "latest",
  "activity-month",
  "statement-month",
  "statement-slot",
  "request-key",
  "account-month",
  "connection",
] as const;

/** `current`: the newest capture is current; `older-current`: an older one is; `no-current`: none is. */
const CELL_STATES = ["current", "older-current", "no-current"] as const;

/** Why a source is not shown as collected end to end. Each is read from a stored state. */
export const SOURCE_REASONS = [
  "no_collector",
  "no_schedule",
  "schedule_disabled",
  "schedule_unsupported",
  "schedule_never_ran",
  "occurrence_running",
  "occurrence_failed",
  "occurrence_uncertain",
  "occurrence_not_dispatched",
  "user_action_required",
  "lease_held",
  "terminal_unrecorded",
  "terminal_registration_pending",
  "terminal_registration_blocked",
  "acquisition_partial",
  "acquisition_failed",
  "coverage_partial",
  "coverage_unknown",
  "unregistered_terminals",
  "no_registered_run",
  "latest_run_not_successful",
  "dataset_withheld",
] as const;

/** Why a cell is not shown as current and complete. Each is read from a stored state. */
export const CELL_REASONS = [
  "unit_without_artifacts",
  "unit_outcome_unknown",
  "identity_unresolved",
  "identity_not_recorded",
  "published_without_observations",
  "retention_not_assessed",
  "run_not_successful",
  "unit_failed",
  "user_action_required",
  "raw_not_reachable",
  "parse_not_queued",
  "not_parse_eligible",
  "parse_pending",
  "parse_failed",
  "parser_rejected",
  "parse_unpublished",
  "coverage_incomplete",
  "coverage_not_recorded",
  "newer_capture_not_current",
  "no_current_capture",
  "period_unplaced",
  "query_rule_not_composed",
  "not_in_latest_run",
] as const;

/**
 * The data types a provider offers, in the vocabulary of the roadmap's layers
 * 0–5 (`provider-data-types-v1`, ADR 0087). A type names what the data is,
 * not where it is shown: `balance` (a deposit, cash, stored-value or margin
 * balance), `cash_movement` (bank, wallet or stored-value movements),
 * `card_usage` (card purchases and refunds), `card_statement` (statement and
 * payment amounts), `position` (security or crypto holdings), `execution`
 * (trades), `settlement_cash` (the cash account of a securities or crypto
 * broker and its movements, kept apart from bank deposits because it settles
 * trades),
 * `asset_transfer` (security or crypto moved in or out), `income`
 * (dividends, distributions, interest, staking or lending rewards),
 * `valuation_history` (the provider's own valuation and its history, realized
 * gains), `term_deposit` (term and other deposit contracts: principal,
 * maturity, rate), `document` (statements and reports the provider delivers
 * as files), `fx_rate` (the provider's exchange rates), and
 * `reward_balance`, `reward_activity`, `reward_expiry` (points).
 */
export const PROVIDER_DATA_TYPES = [
  "balance",
  "cash_movement",
  "card_usage",
  "card_statement",
  "position",
  "execution",
  "settlement_cash",
  "asset_transfer",
  "income",
  "valuation_history",
  "term_deposit",
  "document",
  "fx_rate",
  "reward_balance",
  "reward_activity",
  "reward_expiry",
] as const;
/**
 * `collected`: parsers publish it; `partial`: parsers publish part of it
 * and the rest is tracked by an issue; `not_collected`: an issue tracks it.
 */
export const DATA_TYPE_STATUSES = ["collected", "partial", "not_collected"] as const;
export const PROVIDER_DATA_TYPES_VERSION = "provider-data-types-v1";
export type ProviderDataType = (typeof PROVIDER_DATA_TYPES)[number];
export type DataTypeStatus = (typeof DATA_TYPE_STATUSES)[number];

export type ScheduleKind = (typeof SCHEDULE_KINDS)[number];
export type OccurrenceStatus = (typeof OCCURRENCE_STATUSES)[number];
export type ProviderOutcome = (typeof PROVIDER_OUTCOMES)[number];
export type CoverageStatus = (typeof COVERAGE_STATUSES)[number];
export type CurrentRule = (typeof CURRENT_RULES)[number];
export type PeriodKind = (typeof PERIOD_KINDS)[number];
export type CellState = (typeof CELL_STATES)[number];
export type SourceReason = (typeof SOURCE_REASONS)[number];
export type CellReason = (typeof CELL_REASONS)[number];
export type { CollectionFreshness } from "../../domain/src/collection-freshness.ts";

const CODE = /^[a-z][a-z0-9_]{0,63}$/u;
const SOURCE = /^[a-z0-9][a-z0-9-]{0,99}$/u;

/** A safe code: what logs and stored records may carry, never provider text. */
const code = z.string().check(z.regex(CODE));
const sourceId = z.string().check(z.regex(SOURCE));
const text = z.string().check(z.minLength(1), z.maxLength(512));
const count = z.int().check(z.nonnegative());
const id = z.int().check(z.positive());
const instant = z.string().check(z.refine(validInstantText));
const date = z.string().check(z.regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/u));

/**
 * `collection-freshness-v1` (packages/domain/src/collection-freshness.ts): the
 * age in Asia/Tokyo civil days of the capture the data stands on, and its
 * state. The pair is checked against the policy, never taken on trust.
 */
const freshness = z
  .strictObject({
    state: z.enum(COLLECTION_FRESHNESS_STATES),
    ageDays: z.nullable(count),
  })
  .check(z.refine(consistentFreshness));

/** The instant every age of one answer is counted to, and its civil date. */
const freshnessAsOf = z
  .strictObject({
    policy: z.literal(COLLECTION_FRESHNESS_POLICY),
    at: instant,
    date,
  })
  .check(z.refine((value) => tokyoDate(value.at) === value.date));
/** An age is the civil days from its capture to the answer's as-of date (clamped at 0). */
function ageOf(
  capturedAt: string | null | undefined,
  asOfDate: string,
  ageDays: number | null,
): boolean {
  if (capturedAt == null) return ageDays === null;
  try {
    return collectionFreshness(capturedAt, asOfDate, null).ageDays === ageDays;
  } catch {
    return false;
  }
}
/** A list with no repeated entry: a reason or a code is stated once. */
const distinct = <T extends z.ZodMiniType<string>>(entry: T, bound = 100) =>
  z.array(entry).check(
    z.maxLength(bound),
    z.refine((values) => new Set(values).size === values.length),
  );

/** One terminal a schedule receipt names, as CORE has it. */
const terminal = z
  .strictObject({
    collector: sourceId,
    /** The terminal's own outcome; null while no `collection_runs` row validated it. */
    outcome: z.nullable(z.enum(PROVIDER_OUTCOMES)),
    coverage: z.nullable(z.enum(COVERAGE_STATUSES)),
    registration: z.enum(REGISTRATION_STATES),
    /** `collection_runs.blocked_code` or the newest `registered` stage failure code. */
    blockedCode: z.nullable(code),
    /** The validated failed terminal's own closed code, normalized for display. */
    failureCode: z.nullable(code),
    /** The visible CORE fetch run it became, for `/runs/...` links. */
    fetchRunId: z.nullable(id),
  })
  .check(
    // A validated terminal states both, an unvalidated one neither (CORE 0039).
    z.refine((value) => (value.outcome === null) === (value.coverage === null)),
    // Only a registered terminal links a fetch run.
    z.refine((value) => value.fetchRunId === null || value.registration === "registered"),
    z.refine((value) => value.failureCode === null || value.outcome === "failed"),
  );

const occurrence = z.strictObject({
  status: z.enum(OCCURRENCE_STATUSES),
  failureCode: z.nullable(code),
  nominalAt: instant,
  startedAt: instant,
  finishedAt: z.nullable(instant),
  terminals: z.array(terminal).check(z.maxLength(100)),
});

const schedule = z
  .strictObject({
    id: sourceId,
    kind: z.enum(SCHEDULE_KINDS),
    enabled: z.boolean(),
    supported: z.boolean(),
    nextNominalAt: z.nullable(instant),
    nextRunAt: z.nullable(instant),
    alarm: z
      .strictObject({
        status: z.enum(["observed", "unavailable"]),
        actualAt: z.nullable(instant),
      })
      .check(z.refine((value) => value.status === "observed" || value.actualAt === null)),
    /** A held execution lease: a collection is running or stopped without releasing it. */
    leaseStartedAt: z.nullable(instant),
    /** The newest receipt by nominal time; null when the job never ran. */
    latest: z.nullable(occurrence),
  })
  // An unsupported job is never enabled (CORE 0065's CHECK).
  .check(z.refine((value) => value.supported || !value.enabled));

const fetchRun = z.nullable(
  z.strictObject({
    id,
    /** `successfulFetchRuns`: terminal success with no unit failure or collector error. */
    succeeded: z.boolean(),
    completedAt: z.nullable(instant),
  }),
);

const parserName = z.string().check(z.regex(/^[a-z][a-z0-9-]{0,99}$/u));
/** One data type of the provider-offered catalogue and whether it is collected. */
const dataType = z
  .strictObject({
    type: z.enum(PROVIDER_DATA_TYPES),
    status: z.enum(DATA_TYPE_STATUSES),
    /** The parsers that publish it (registered parser names); none when not collected. */
    parsers: distinct(parserName, 20),
    /** The issue that tracks what is not collected; null when it is all collected. */
    issue: z.nullable(id),
  })
  .check(
    z.refine((value) =>
      value.status === "collected"
        ? value.parsers.length > 0 && value.issue === null
        : value.status === "partial"
          ? value.parsers.length > 0 && value.issue !== null
          : value.parsers.length === 0 && value.issue !== null,
    ),
  );
/** A catalogued source's data types, once each; null for a source the catalogue does not describe. */
const dataTypes = z.nullable(
  z.array(dataType).check(
    z.minLength(1),
    z.maxLength(PROVIDER_DATA_TYPES.length),
    z.refine((values) => new Set(values.map((value) => value.type)).size === values.length),
  ),
);

const unregistered = z.strictObject({
  collector: sourceId,
  blockedCode: z.nullable(code),
  failureCode: z.nullable(code),
  runs: id,
  newestSeenAt: instant,
});

const source = z
  .strictObject({
    sourceId,
    /** Collector (terminal) sources that register under this CORE source. */
    collectors: distinct(sourceId),
    schedules: z.array(schedule).check(z.maxLength(COLLECTION_QUALITY_BOUND)),
    latestFetchRun: fetchRun,
    unregistered: z.array(unregistered).check(z.maxLength(100)),
    reasons: distinct(z.enum(SOURCE_REASONS)),
    /** The age of `latestFetchRun` (whatever its outcome) and what the source waits on. */
    freshness,
    /** What the provider offers and whether each type is collected (`provider-data-types-v1`). */
    dataTypes,
  })
  .check(
    // An age is that of the newest fetch run's completion, and only of it.
    z.refine(
      (value) => (value.freshness.ageDays === null) === (value.latestFetchRun?.completedAt == null),
    ),
  );

const summary = z
  .strictObject({
    apiVersion: z.literal(COLLECTION_QUALITY_API_VERSION),
    freshnessAsOf,
    dataTypesVersion: z.literal(PROVIDER_DATA_TYPES_VERSION),
    sources: z.array(source).check(
      z.maxLength(COLLECTION_QUALITY_BOUND),
      z.refine((values) => new Set(values.map((value) => value.sourceId)).size === values.length),
    ),
    /** Jobs whose source registers under no CORE source (the Processor tick has none). */
    otherSchedules: z.array(schedule).check(z.maxLength(COLLECTION_QUALITY_BOUND)),
  })
  .check(
    z.refine((value) =>
      value.sources.every((entry) =>
        ageOf(entry.latestFetchRun?.completedAt, value.freshnessAsOf.date, entry.freshness.ageDays),
      ),
    ),
  );

// ── status view (ADR 0045, amendment 2026-11-19) ─────────────────────────

/**
 * `GET /api/collection-quality?view=status&detail=full`: one line per
 * configured job, unpaged. The default answer is its paged summary
 * (`CollectionStatusSummary`, amendment 2026-12-25).
 */
export const COLLECTION_STATUS_VIEW = "status";
export const COLLECTION_STATUS_API_VERSION = 1;
/** A `failuresSinceSuccess` past the receipts the view reads per job. */
export const FAILURES_BEYOND_WINDOW = "100+";
/** A dataset whose newest parsed capture is older than this many Tokyo days is `degraded`. */
export const STATUS_DEGRADED_AFTER_DAYS = 3;
/**
 * A job's state, most urgent first after `disabled`: `disabled` (the job is
 * not enabled), `needs-owner` (its newest unrecovered failure, or a dataset
 * it captures, waits on the owner: the `user_action_required` rule),
 * `failing` (failures since its newest success), `degraded` (its attempts
 * succeed, but a dataset's newest parsed capture is more than
 * STATUS_DEGRADED_AFTER_DAYS old, or a usage check found uncollected data in
 * use or has stopped telling, ADR 0152) and `ok`.
 */
const COLLECTION_STATUS_STATES = ["disabled", "needs-owner", "failing", "degraded", "ok"] as const;
/** Cell reasons a not-publishing dataset does not repeat: on every cell, or about identity. */
export const NOT_PUBLISHING_OMITTED_REASONS: readonly CellReason[] = [
  "retention_not_assessed",
  "identity_unresolved",
  "identity_not_recorded",
  "published_without_observations",
];
const FAILED_STATUSES: readonly OccurrenceStatus[] = ["failed", "uncertain", "not_dispatched"];
export type CollectionStatusState = (typeof COLLECTION_STATUS_STATES)[number];

const jobRun = z
  .strictObject({
    at: instant,
    status: z.enum(OCCURRENCE_STATUSES),
    failureCode: z.optional(code),
    /** A successful fetch run of the job's source after the failure and before the next receipt. */
    recovered: z.optional(z.strictObject({ at: instant, by: z.literal("fetch_run") })),
  })
  .check(
    z.refine(
      (value) =>
        value.recovered === undefined ||
        (FAILED_STATUSES.includes(value.status) &&
          Date.parse(value.recovered.at) > Date.parse(value.at)),
    ),
  );

const notPublishing = z.strictObject({
  dataset: text,
  /** Distinct fetch units among the dataset's cells that do not publish (0 when it has none). */
  units: count,
  newestParsedCapture: z.nullable(instant),
  ageDays: count,
  reasons: distinct(z.enum(CELL_REASONS)).check(
    z.refine(
      (values) =>
        values.every((value) => !NOT_PUBLISHING_OMITTED_REASONS.includes(value)) &&
        values.every(
          (value, index) =>
            index === 0 || CELL_REASONS.indexOf(values[index - 1]!) < CELL_REASONS.indexOf(value),
        ),
    ),
  ),
});

/** By dataset name, each once. */
const notPublishingList = z.array(notPublishing).check(
  z.maxLength(COLLECTION_QUALITY_BOUND),
  z.refine((values) =>
    values.every((value, index) => index === 0 || values[index - 1]!.dataset < value.dataset),
  ),
);

/** At most this many links of one aggregator are listed (the parser's row bound). */
export const PROVIDER_LINK_BOUND = 64;
const PROVIDER_LINK_UNIT = /^moneyforward-account-v2-[a-f0-9]{64}$/u;

/**
 * One link the aggregator itself shows as not updating (ADR 0132), from the
 * newest published read of its accounts index (`providerLinksCapturedAt`):
 * `error` with its closed reason and failure time, or `unrecognized` (a state
 * no capture has shown). `unit` is the fetch unit the same run's detail page
 * names, null when the run gives no v2 identity for it. `lastFetchedAt` is
 * when the aggregator last fetched from the institution; its age is in
 * Asia/Tokyo days to `asOf`. Listing a link never changes the job's `state`.
 */
const providerLinkError = z
  .strictObject({
    /** Another status row for this confirmed institution connection, never a leaf account. */
    directJob: z.optional(sourceId),
    source: z.optional(sourceId),
    unit: z.nullable(text),
    state: z.enum(["error", "unrecognized"]),
    reason: z.nullable(z.enum(AGGREGATOR_LINK_REASONS)),
    failedAt: z.nullable(instant),
    lastFetchedAt: z.nullable(instant),
    lastFetchedAgeDays: z.nullable(count),
  })
  .check(
    z.refine(
      (value) =>
        (value.directJob === undefined || value.source !== undefined) &&
        (value.source === undefined ||
          (value.unit !== null && PROVIDER_LINK_UNIT.test(value.unit))) &&
        (value.state === "error") === (value.reason !== null) &&
        (value.state === "error" || value.failedAt === null) &&
        (value.lastFetchedAt === null) === (value.lastFetchedAgeDays === null),
    ),
  );

/** An ok MF link may have no stated last fetch. Provider and account identity are independent. */
const providerLinkUpdate = z
  .strictObject({
    directJob: z.optional(sourceId),
    unit: z.nullable(z.string().check(z.regex(PROVIDER_LINK_UNIT))),
    source: z.nullable(sourceId),
    lastFetchedAt: z.nullable(instant),
    lastFetchedAgeDays: z.nullable(count),
  })
  .check(
    z.refine(
      (value) =>
        (value.lastFetchedAt === null) === (value.lastFetchedAgeDays === null) &&
        (value.directJob === undefined || value.source !== null) &&
        (value.unit !== null || value.source === null),
    ),
  );

/** Tokyo days a usage check may go without telling before it counts as not working. */
export const USAGE_CHECK_OVERDUE_DAYS = 35;
/** Tokyo days a scope may be missing while the check's other scopes answer, before it counts as closed. */
export const USAGE_CHECK_GONE_DAYS = 70;

/**
 * One usage check of the job's sources that does not read `unused` (ADR 0152):
 * data the provider offers and Kogane does not collect. `in_use`: a run saw
 * that the owner now holds or uses it, and none has seen it unused since.
 * `unreadable`: the newest run could not tell, an earlier one within
 * USAGE_CHECK_OVERDUE_DAYS read it as unused. `overdue`: no run could tell for
 * that long, or ever. `checkedAt` is the answer the state rests on; null only
 * when no run ever told. `check` and `issue` are from the repository's table.
 */
const uncollectedUse = z
  .strictObject({
    check: z.string().check(z.regex(/^[a-z][a-z0-9-]{0,63}$/u)),
    type: z.enum(PROVIDER_DATA_TYPES),
    issue: id,
    state: z.enum(["in_use", "unreadable", "overdue"]),
    checkedAt: z.nullable(instant),
  })
  .check(z.refine((value) => value.state === "overdue" || value.checkedAt !== null));

/** By check name; two sources of a job may each have a check of one name. */
const uncollectedUseList = z.array(uncollectedUse).check(
  z.maxLength(COLLECTION_QUALITY_BOUND),
  z.refine((values) =>
    values.every((value, index) => index === 0 || values[index - 1]!.check <= value.check),
  ),
);

/** Whether a line's link keys fit its job: an enabled one, read from one index, within the bound. */
function linksHold(value: {
  job: string;
  state: CollectionStatusState;
  providerLinksCapturedAt?: string | null | undefined;
  providerLinkErrors?: readonly unknown[] | undefined;
  providerLinkUpdates?: readonly unknown[] | undefined;
}): boolean {
  if (value.providerLinksCapturedAt !== undefined && value.state === "disabled") return false;
  if (value.providerLinkUpdates !== undefined && value.job !== "moneyforward-me") return false;
  const links = (value.providerLinkUpdates?.length ?? 0) + (value.providerLinkErrors?.length ?? 0);
  return (
    links <= PROVIDER_LINK_BOUND &&
    (links === 0 || typeof value.providerLinksCapturedAt === "string")
  );
}

/** Whether what a line says besides its failures allows its `state` (the rule of COLLECTION_STATUS_STATES). */
function stateHolds(value: {
  state: CollectionStatusState;
  failing: boolean;
  notPublishing: readonly { ageDays: number; reasons: readonly CellReason[] }[];
  uses: boolean;
}): boolean {
  if (value.state === "failing" && !value.failing) return false;
  if ((value.state === "ok" || value.state === "degraded") && value.failing) return false;
  const stale = value.notPublishing.some((entry) => entry.ageDays > STATUS_DEGRADED_AFTER_DAYS);
  const owner = value.notPublishing.some((entry) => entry.reasons.includes("user_action_required"));
  if (value.state === "degraded" && !stale && !value.uses) return false;
  return value.state !== "ok" || !(stale || owner || value.uses);
}

/** Whether a listed check makes an enabled job `degraded`. */
export function usageCheckDegrades(entry: { state: string }): boolean {
  return entry.state === "in_use" || entry.state === "overdue";
}

const statusRow = z
  .strictObject({
    job: sourceId,
    /** The job's source, in the job vocabulary of `config/alarm-jobs.json`; null for the Processor tick. */
    source: z.nullable(sourceId),
    enabled: z.boolean(),
    lastRun: z.nullable(jobRun),
    lastSuccessAt: z.nullable(instant),
    failuresSinceSuccess: z.union([count, z.literal(FAILURES_BEYOND_WINDOW)]),
    failureCode: z.nullable(code),
    state: z.enum(COLLECTION_STATUS_STATES),
    notPublishing: notPublishingList,
    /**
     * Only on a job whose sources have usage checks: those that do not read
     * `unused`, by name. Empty when every check does. A disabled job keeps its
     * list, without checks no run ever answered, and its state.
     */
    uncollectedUse: z.optional(uncollectedUseList),
    /**
     * Both only on an enabled job that collects an aggregator whose accounts
     * index is read (`moneyforward-me`): the capture of the newest index with
     * a published read (null when none has one), and its links that are not
     * `ok`, by the collector's account ordinal. The list is empty when every
     * link is `ok` or no index has been read.
     */
    providerLinksCapturedAt: z.optional(z.nullable(instant)),
    /** Optional for stored answers that predate the successful link details. */
    providerLinkUpdates: z.optional(
      z.array(providerLinkUpdate).check(z.maxLength(PROVIDER_LINK_BOUND)),
    ),
    providerLinkErrors: z.optional(
      z.array(providerLinkError).check(z.maxLength(PROVIDER_LINK_BOUND)),
    ),
  })
  .check(
    z.refine((value) => {
      const failing = value.failuresSinceSuccess !== 0;
      if (failing !== (value.failureCode !== null)) return false;
      if (
        (value.providerLinksCapturedAt === undefined) !==
        (value.providerLinkErrors === undefined)
      )
        return false;
      if (value.providerLinkUpdates !== undefined && value.providerLinkErrors === undefined)
        return false;
      if (!linksHold(value)) return false;
      if ((value.state === "disabled") === value.enabled) return false;
      return stateHolds({
        state: value.state,
        failing,
        notPublishing: value.notPublishing,
        uses: value.uncollectedUse?.some(usageCheckDegrades) ?? false,
      });
    }),
  );

const collectionStatus = z
  .strictObject({
    apiVersion: z.literal(COLLECTION_STATUS_API_VERSION),
    view: z.literal(COLLECTION_STATUS_VIEW),
    asOf: instant,
    sources: z.array(statusRow).check(
      z.maxLength(COLLECTION_QUALITY_BOUND),
      z.refine((values) =>
        values.every((value, index) => index === 0 || values[index - 1]!.job < value.job),
      ),
    ),
  })
  .check(
    z.refine((value) => {
      const date = tokyoDate(value.asOf);
      return (
        date !== null &&
        value.sources.every(
          (row) =>
            row.notPublishing.every(
              (entry) =>
                entry.newestParsedCapture === null ||
                ageOf(entry.newestParsedCapture, date, entry.ageDays),
            ) &&
            [...(row.providerLinkErrors ?? []), ...(row.providerLinkUpdates ?? [])].every(
              (entry) =>
                ageOf(entry.lastFetchedAt, date, entry.lastFetchedAgeDays) &&
                (entry.directJob === undefined ||
                  value.sources.some(
                    (target) =>
                      target.job === entry.directJob &&
                      target.job !== row.job &&
                      target.source !== null &&
                      target.source !== row.source,
                  )),
            ),
        )
      );
    }),
  );

export type CollectionStatusRun = z.output<typeof jobRun>;
export type CollectionStatusNotPublishing = z.output<typeof notPublishing>;
export type CollectionStatusRow = z.output<typeof statusRow>;
export type CollectionStatusUncollectedUse = z.output<typeof uncollectedUse>;
export type CollectionStatusProviderLinkUpdate = z.output<typeof providerLinkUpdate>;
export type CollectionStatusProviderLinkError = z.output<typeof providerLinkError>;
export type CollectionStatus = z.output<typeof collectionStatus>;

/** `GET /api/collection-quality?view=status&detail=full`. */
export function validCollectionStatus(value: unknown): value is CollectionStatus {
  return collectionStatus.safeParse(value).success;
}

const period = z
  .strictObject({
    kind: z.enum(PERIOD_KINDS),
    value: z.nullable(text),
    /** MyJCB statement state (`confirmed`/`unconfirmed`); null elsewhere. */
    state: z.nullable(text),
  })
  .check(
    // `latest` names no period; only a MyJCB slot carries a state. A named
    // period whose label no rule places has no value, and the cell says so
    // (`period_unplaced`).
    z.refine((value) =>
      value.kind === "latest"
        ? value.value === null && value.state === null
        : value.kind === "statement-slot" || value.state === null,
    ),
  );

/**
 * Where the newest capture's artifacts stand. A parser's cell counts its
 * artifacts by the state of that parser's parse; a cell with no parser counts
 * them by why no parse job names them.
 */
const parses = z.strictObject({
  published: count,
  pending: count,
  failed: count,
  /** A recorded parse that is not published, and no job is pending or failed. */
  unpublished: count,
  /** No parse job or recorded parse names the artifact, on a parse-eligible run. */
  notQueued: count,
  /** No parse job names the artifact because its run (or unit) is not parse-eligible. */
  notEligible: count,
});

const capture = z.strictObject({ fetchRunId: id, capturedAt: instant });

const newest = z
  .strictObject({
    fetchRunId: id,
    capturedAt: instant,
    runSucceeded: z.boolean(),
    unitFailed: z.boolean(),
    unitFailureCode: z.nullable(code),
    artifacts: count,
    /** Stored rows of published parses; zero never asserts provider-history emptiness. */
    observations: count,
    /** Current sealed interpretation of the newest capture, without account identifiers. */
    unresolvedIdentities: count,
    /** Artifacts whose raw object is reachable (`evidenceExists`). */
    rawStored: count,
    parses,
    /** Failure codes of the failed parses, as stored (a hyphen read as `_`) when safe codes, else `unclassified`. */
    failureCodes: distinct(code),
    /** Published parses whose coverage claim is not complete. */
    incompleteCoverage: count,
    coverageCauses: distinct(code),
  })
  .check(
    z.refine((value) => value.rawStored <= value.artifacts),
    z.refine((value) => value.unitFailureCode === null || value.unitFailed),
    z.refine((value) => value.failureCodes.length === 0 || value.parses.failed > 0),
  );

const cell = z
  .strictObject({
    dataset: z.nullable(text),
    /** The parser the cell is about; null for a newest capture no parse job or parse names. */
    parser: z.nullable(text),
    unitKey: z.nullable(text),
    period,
    currentRule: z.enum(CURRENT_RULES),
    newest,
    current: z.nullable(capture),
    state: z.enum(CELL_STATES),
    reasons: distinct(z.enum(CELL_REASONS)),
    /** The age of `current` (none: no current capture) and what the source waits on. */
    freshness,
  })
  .check(
    // A declared attempt with no artifacts is never a current empty capture.
    z.refine(
      (value) =>
        value.newest.artifacts > 0 ||
        (value.parser === null &&
          value.dataset === null &&
          value.current === null &&
          value.newest.observations === 0 &&
          value.newest.unresolvedIdentities === 0 &&
          value.reasons.includes("unit_without_artifacts")),
    ),
    // Every artifact of the capture is counted once, under the cell's own kind.
    z.refine((value) => {
      const n = value.newest.parses;
      const parsed = n.published + n.pending + n.failed + n.unpublished;
      const waiting = n.notQueued + n.notEligible;
      return value.parser === null
        ? parsed === 0 && waiting === value.newest.artifacts
        : waiting === 0 && parsed === value.newest.artifacts;
    }),
    // An age is that of the current capture, and only of it.
    z.refine((value) => (value.freshness.ageDays === null) === (value.current === null)),
    // The state is what the two captures say, never asserted on its own.
    z.refine((value) =>
      value.current === null
        ? value.state === "no-current"
        : value.state ===
          (value.current.fetchRunId === value.newest.fetchRunId ? "current" : "older-current"),
    ),
  );

const cells = z
  .strictObject({
    apiVersion: z.literal(COLLECTION_QUALITY_API_VERSION),
    freshnessAsOf,
    sourceId,
    latestFetchRun: fetchRun,
    cells: z.array(cell).check(z.maxLength(COLLECTION_QUALITY_PAGE)),
    coverage: z
      .strictObject({
        limit: z.literal(COLLECTION_QUALITY_PAGE),
        truncated: z.boolean(),
        nextOffset: z.nullable(count),
      })
      .check(z.refine((value) => (value.nextOffset === null) === !value.truncated)),
  })
  .check(
    z.refine((value) =>
      value.cells.every((entry) =>
        ageOf(entry.current?.capturedAt, value.freshnessAsOf.date, entry.freshness.ageDays),
      ),
    ),
  );

/**
 * `GET /api/collection-quality/<sourceId>/accounts` (ADR 0088); version 3
 * dates every named capture and includes its provider data type catalogue.
 */
export const ACCOUNT_COVERAGE_API_VERSION = 3;
export const ACCOUNT_COVERAGE_SUFFIX = "/accounts";
/** More cells than this in one source is refused (413), never cut. */
export const ACCOUNT_COVERAGE_CELL_BOUND = 2_000;
/** More account period entries than this in one answer is refused (413), never cut. */
export const ACCOUNT_COVERAGE_ENTRY_BOUND = 10_000;
/** `account_mappings.status` (CORE 0018), the current mapping of each source account. */
export const MAPPING_STATUSES = [
  "identified",
  "provider-local",
  "aggregate",
  "unresolved",
] as const;
/** `identity_observations.kind` (CORE 0018). */
export const OBSERVATION_KINDS = ["transaction", "balance", "position", "valuation"] as const;
/**
 * Which of a cell's captures names the account: `current` (the current
 * capture, which is the newest), `older-current` (the current capture, while
 * a newer one is not current) or `newest-not-current` (only the newest
 * capture, which is not, or not wholly, current).
 */
const ACCOUNT_STANDINGS = ["current", "older-current", "newest-not-current"] as const;
export type MappingStatus = (typeof MAPPING_STATUSES)[number];
export type ObservationKind = (typeof OBSERVATION_KINDS)[number];
export type AccountStanding = (typeof ACCOUNT_STANDINGS)[number];

/** One cell the account's observations are in, under one observation kind. */
const accountPeriod = z
  .strictObject({
    unitKey: z.nullable(text),
    period,
    currentRule: z.enum(CURRENT_RULES),
    cellState: z.enum(CELL_STATES),
    standing: z.enum(ACCOUNT_STANDINGS),
    /** The capture that names the account: the current one, else the newest. */
    capture,
    /** The account's observations of this kind in that capture; never zero. */
    observations: id,
    /** The cell's own reasons, as the cell page states them. */
    reasons: distinct(z.enum(CELL_REASONS)),
    /**
     * The age of this named capture. Standing independently states whether
     * that capture contributes to current data.
     */
    freshness,
  })
  .check(
    z.refine((value) =>
      value.standing === "newest-not-current" ? true : value.standing === value.cellState,
    ),
    z.refine((value) => value.freshness.ageDays !== null),
  );

/** A group's value must belong to a newest named capture, including its wait state. */
function newestFreshnessMatches(
  periods: readonly {
    capture: { capturedAt: string };
    freshness: { state: string; ageDays: number | null };
  }[],
  value: { state: string; ageDays: number | null },
): boolean {
  const newest = Math.max(...periods.map((entry) => Date.parse(entry.capture.capturedAt)));
  return periods.some(
    (entry) =>
      Date.parse(entry.capture.capturedAt) === newest &&
      entry.freshness.state === value.state &&
      entry.freshness.ageDays === value.ageDays,
  );
}

const accountDataType = z
  .strictObject({
    dataset: z.nullable(text),
    parser: text,
    providerTypes: distinct(z.enum(PROVIDER_DATA_TYPES), PROVIDER_DATA_TYPES.length),
    kind: z.enum(OBSERVATION_KINDS),
    periods: z
      .array(accountPeriod)
      .check(z.minLength(1), z.maxLength(ACCOUNT_COVERAGE_ENTRY_BOUND)),
    /** That of its newest named capture, with that period's wait state. */
    freshness,
  })
  .check(z.refine((value) => newestFreshnessMatches(value.periods, value.freshness)));

const coveredAccount = z
  .strictObject({
    accountId: text,
    /** The account's own label (`accounts.label`), as the identities page shows it. */
    label: z.string().check(z.maxLength(512)),
    /** The current mapping statuses of the source accounts that name it here. */
    statuses: distinct(z.enum(MAPPING_STATUSES)).check(z.minLength(1)),
    dataTypes: z.array(accountDataType).check(z.minLength(1), z.maxLength(1_000)),
    /** That of its freshest period over every data type. */
    freshness,
  })
  .check(
    z.refine((value) =>
      newestFreshnessMatches(
        value.dataTypes.flatMap((entry) => entry.periods),
        value.freshness,
      ),
    ),
  );

/** A cell neither of whose captures names an account, with the cell's own reasons. */
const unattributed = z.strictObject({
  dataset: z.nullable(text),
  parser: z.nullable(text),
  unitKey: z.nullable(text),
  period,
  currentRule: z.enum(CURRENT_RULES),
  state: z.enum(CELL_STATES),
  reasons: distinct(z.enum(CELL_REASONS)),
});

const accountCoverage = z
  .strictObject({
    apiVersion: z.literal(ACCOUNT_COVERAGE_API_VERSION),
    freshnessAsOf,
    dataTypesVersion: z.literal(PROVIDER_DATA_TYPES_VERSION),
    dataTypes,
    sourceId,
    latestFetchRun: fetchRun,
    /** Every cell of the source was read: no page, no cut. */
    cells: count,
    accounts: z.array(coveredAccount).check(
      z.maxLength(ACCOUNT_COVERAGE_ENTRY_BOUND),
      z.refine((values) =>
        values.every(
          (value, index) => index === 0 || values[index - 1]!.accountId < value.accountId,
        ),
      ),
    ),
    unattributed: z.array(unattributed).check(z.maxLength(ACCOUNT_COVERAGE_CELL_BOUND)),
  })
  .check(
    z.refine((value) => value.cells <= ACCOUNT_COVERAGE_CELL_BOUND),
    z.refine((value) => value.unattributed.length <= value.cells),
    z.refine(
      (value) =>
        value.accounts.reduce(
          (sum, account) =>
            sum + account.dataTypes.reduce((inner, type) => inner + type.periods.length, 0),
          0,
        ) <= ACCOUNT_COVERAGE_ENTRY_BOUND,
    ),
    // A period's age is that of the capture it names, counted to the answer's date.
    z.refine((value) =>
      value.accounts.every((account) =>
        account.dataTypes.every((type) =>
          type.periods.every((entry) =>
            ageOf(entry.capture.capturedAt, value.freshnessAsOf.date, entry.freshness.ageDays),
          ),
        ),
      ),
    ),
    // Reverse membership is checked against this answer's self-contained catalogue.
    z.refine((value) =>
      value.accounts.every((account) =>
        account.dataTypes.every((type) => {
          const expected = (value.dataTypes ?? [])
            .filter((entry) => entry.parsers.includes(type.parser))
            .map((entry) => entry.type);
          return (
            expected.length === type.providerTypes.length &&
            expected.every((entry, index) => entry === type.providerTypes[index])
          );
        }),
      ),
    ),
  );

export type CollectionQualityTerminal = z.output<typeof terminal>;
export type CollectionQualityOccurrence = z.output<typeof occurrence>;
export type CollectionQualitySchedule = z.output<typeof schedule>;
const alarms = z.strictObject({
  alarms: z
    .array(
      z.strictObject({
        id: sourceId,
        enabled: z.boolean(),
        nextNominalAt: z.nullable(instant),
        nextRunAt: z.nullable(instant),
        alarm: z
          .strictObject({
            status: z.enum(["observed", "unavailable"]),
            actualAt: z.nullable(instant),
          })
          .check(z.refine((value) => value.status === "observed" || value.actualAt === null)),
      }),
    )
    .check(
      z.maxLength(COLLECTION_QUALITY_BOUND),
      z.refine((values) => new Set(values.map((value) => value.id)).size === values.length),
    ),
});
export type CollectionQualityAlarms = z.output<typeof alarms>;
export function validCollectionQualityAlarms(value: unknown): value is CollectionQualityAlarms {
  return alarms.safeParse(value).success;
}
export type CollectionQualityFetchRun = NonNullable<z.output<typeof fetchRun>>;
export type CollectionQualitySource = z.output<typeof source>;
export type ProviderDataTypeEntry = z.output<typeof dataType>;
export type CollectionQualitySummary = z.output<typeof summary>;
export type CollectionQualityPeriod = z.output<typeof period>;
export type CollectionQualityCell = z.output<typeof cell>;
export type CollectionQualityCells = z.output<typeof cells>;
export type AccountCoveragePeriod = z.output<typeof accountPeriod>;
export type AccountCoverageAccount = z.output<typeof coveredAccount>;
export type AccountCoverage = z.output<typeof accountCoverage>;

/** `GET /api/collection-quality`. */
function validCollectionQualitySummary(value: unknown): value is CollectionQualitySummary {
  return summary.safeParse(value).success;
}

/** `GET /api/collection-quality/<sourceId>`. */
export function validCollectionQualityCells(value: unknown): value is CollectionQualityCells {
  return cells.safeParse(value).success;
}

/** `GET /api/collection-quality/<sourceId>/accounts`. */
export function validAccountCoverage(value: unknown): value is AccountCoverage {
  return accountCoverage.safeParse(value).success;
}

/**
 * The three routes, by path; any other path under the prefix is not this
 * contract. The summary, cell and account routes answer either detail
 * (ADR 0123 and its amendment of 2026-11-20): `detail`, when the caller names
 * the one it asked for, accepts that shape only, so a page that asked for
 * `full` never takes a summary for it. The status view (`?view=status`,
 * ADR 0045 amendment 2026-11-19) shares the summary's path and takes the same
 * two details (amendment 2026-12-25).
 */
export function validCollectionQualityResponse(
  path: string,
  value: unknown,
  detail?: CollectionQualityDetail,
): boolean {
  const full = detail !== "summary";
  const summary = detail !== "full";
  if (path === COLLECTION_QUALITY_PATH)
    return (
      (full && (validCollectionQualitySummary(value) || validCollectionStatus(value))) ||
      (summary && (summaryLines.safeParse(value).success || validCollectionStatusSummary(value)))
    );
  const accounts = /^\/api\/collection-quality\/([^/]+)\/accounts$/u.exec(path);
  if (accounts !== null) {
    if (full && validAccountCoverage(value)) return value.sourceId === accounts[1];
    const parsed = accountSummary.safeParse(value);
    return summary && parsed.success && parsed.data.sourceId === accounts[1];
  }
  const match = /^\/api\/collection-quality\/([^/]+)$/u.exec(path);
  if (match === null) return false;
  if (full && validCollectionQualityCells(value)) return value.sourceId === match[1];
  const parsed = cellSummary.safeParse(value);
  return summary && parsed.success && parsed.data.sourceId === match[1];
}

/**
 * The `summary` detail of the collection quality reads (ADR 0123), the
 * default of the summary and cell routes and of
 * `kogane.collection-quality.read`; `full` is the answer above. A summary is
 * derived from the full answer alone: it adds no state, keeps every closed
 * code and count it collapses, and says how much it collapsed. The account
 * view (ADR 0088) takes the same two details (ADR 0123, amendment
 * 2026-11-20), and so does the status view (ADR 0045, amendment 2026-12-25).
 */
export const COLLECTION_QUALITY_DETAILS = READ_DETAILS;
export type CollectionQualityDetail = (typeof COLLECTION_QUALITY_DETAILS)[number];
/** Summary lines per page: of the sources, and of one source's cells. */
export const COLLECTION_QUALITY_LINE_PAGE = 20;
/**
 * The bytes every summary page is held to (ADR 0123, amendments of
 * 2026-11-20 and 2026-11-21): the UTF-8 bytes of the tool's answer,
 * `{ schemaVersion, data }` serialized as the MCP adapter writes it
 * (`pageReadAnswerBytes`), which is what an MCP client shows (issue 1414). A
 * page ends before the line that would pass it, and a page that cannot hold
 * its first line is refused (413), never cut.
 */
export const COLLECTION_QUALITY_SUMMARY_BYTES = 8_192;
/** More cells than this in one source's summary is refused (413), never cut. */
export const COLLECTION_QUALITY_SUMMARY_CELL_BOUND = 2_000;

type Freshness = z.output<typeof freshness>;

/**
 * One line of the summary: a source's freshness, newest fetch run, reasons,
 * jobs and data type counts. Sources whose lines are otherwise the same
 * share one, and `sourceIds` names each of them.
 */
export interface CollectionQualitySourceLine {
  sourceIds: string[];
  freshness: Freshness;
  latestFetchRun: CollectionQualityFetchRun | null;
  reasons: CollectionQualitySource["reasons"];
  /** Each job with its newest receipt's nominal time, status and closed failure code. */
  schedules: CollectionQualityScheduleLine[];
  /** How many collectors registered runs under no CORE source. */
  unregistered: number;
  /** Their distinct closed blocked and failure codes. */
  unregisteredCodes: string[];
  /** The provider data types by status; null where the catalogue does not describe the source. */
  dataTypes: { collected: number; partial: number; notCollected: number } | null;
}

export interface CollectionQualityScheduleLine {
  id: string;
  enabled: boolean;
  latest:
    | (Pick<CollectionQualityOccurrence, "nominalAt" | "status" | "failureCode"> & {
        /** The distinct closed blocked and failure codes of the receipt's terminals. */
        terminalCodes: string[];
      })
    | null;
}

export interface CollectionQualitySummaryLines {
  apiVersion: typeof COLLECTION_QUALITY_API_VERSION;
  detail: "summary";
  freshnessAsOf: CollectionQualitySummary["freshnessAsOf"];
  /** This page's source lines, from `coverage.offset` in the summary's order. */
  sources: CollectionQualitySourceLine[];
  /** The jobs under no CORE source, on every page. */
  otherSchedules: CollectionQualityScheduleLine[];
  /**
   * The whole answer's source and line counts and where the next page starts
   * (ADR 0123, amendment 2026-11-21): up to `limit` lines a page, fewer when
   * the next would carry the tool's answer past
   * `COLLECTION_QUALITY_SUMMARY_BYTES`.
   */
  coverage: {
    sources: number;
    lines: number;
    limit: typeof COLLECTION_QUALITY_LINE_PAGE;
    offset: number;
    truncated: boolean;
    nextOffset: number | null;
  };
}

/**
 * One dataset, parser and fetch unit of a source, collapsed over its periods:
 * how many cells (periods) it has and in which state, the named periods it
 * spans, its newest capture, the freshness of its newest current capture,
 * and the union of its cells' reasons.
 */
export interface CollectionQualityCellLine {
  dataset: string | null;
  parser: string | null;
  unitKey: string | null;
  cells: number;
  /** The smallest and largest named period value; both null when no cell names one. */
  periods: { first: string | null; last: string | null };
  current: number;
  olderCurrent: number;
  noCurrent: number;
  newestCapturedAt: string;
  /** That of the cell whose current capture is newest; with none, that of its first cell. */
  freshness: Freshness;
  reasons: CollectionQualityCell["reasons"];
  /** The distinct unit and parse failure codes of the cells' newest captures. */
  failureCodes: string[];
  /** The distinct coverage causes of the cells' newest captures. */
  coverageCauses: string[];
}

export interface CollectionQualityCellSummary {
  apiVersion: typeof COLLECTION_QUALITY_API_VERSION;
  detail: "summary";
  freshnessAsOf: CollectionQualityCells["freshnessAsOf"];
  sourceId: string;
  latestFetchRun: CollectionQualityCells["latestFetchRun"];
  lines: CollectionQualityCellLine[];
  /**
   * Every cell of the source was read; `offset` pages the lines, up to
   * `limit` a page and fewer when the next would carry the tool's answer past
   * `COLLECTION_QUALITY_SUMMARY_BYTES` (ADR 0123, amendment 2026-11-21).
   */
  coverage: {
    cells: number;
    lines: number;
    limit: typeof COLLECTION_QUALITY_LINE_PAGE;
    truncated: boolean;
    nextOffset: number | null;
  };
}

const scheduleLine = z.strictObject({
  id: sourceId,
  enabled: z.boolean(),
  latest: z.nullable(
    z.strictObject({
      nominalAt: instant,
      status: z.enum(OCCURRENCE_STATUSES),
      failureCode: z.nullable(code),
      terminalCodes: distinct(code),
    }),
  ),
});
const summaryLines = z
  .strictObject({
    apiVersion: z.literal(COLLECTION_QUALITY_API_VERSION),
    detail: z.literal("summary"),
    freshnessAsOf,
    sources: z
      .array(
        z.strictObject({
          sourceIds: z.array(sourceId).check(z.minLength(1), z.maxLength(COLLECTION_QUALITY_BOUND)),
          freshness,
          latestFetchRun: fetchRun,
          reasons: distinct(z.enum(SOURCE_REASONS)),
          schedules: z.array(scheduleLine).check(z.maxLength(COLLECTION_QUALITY_BOUND)),
          unregistered: count,
          unregisteredCodes: distinct(code),
          dataTypes: z.nullable(
            z.strictObject({ collected: count, partial: count, notCollected: count }),
          ),
        }),
      )
      .check(z.maxLength(COLLECTION_QUALITY_LINE_PAGE)),
    otherSchedules: z.array(scheduleLine).check(z.maxLength(COLLECTION_QUALITY_BOUND)),
    coverage: z.strictObject({
      /** Sources in the whole answer, each on exactly one line. */
      sources: count,
      /** Lines in the whole answer. */
      lines: count,
      limit: z.literal(COLLECTION_QUALITY_LINE_PAGE),
      offset: count,
      truncated: z.boolean(),
      nextOffset: z.nullable(count),
    }),
  })
  .check(
    z.refine((value) => {
      const { coverage } = value;
      const listed = value.sources.length;
      const end = coverage.offset + listed;
      const named = value.sources.flatMap((line) => line.sourceIds);
      return (
        new Set(named).size === named.length &&
        named.length <= coverage.sources &&
        coverage.lines <= coverage.sources &&
        // A page ends where the next one starts, or at the last line; an
        // empty page lies past the last line.
        (listed === 0
          ? !coverage.truncated && coverage.nextOffset === null && coverage.offset >= coverage.lines
          : coverage.truncated
            ? coverage.nextOffset === end && end < coverage.lines
            : coverage.nextOffset === null && end === coverage.lines)
      );
    }),
    // What a client shows: the page fits it by construction.
    z.refine((value) => pageReadAnswerBytes(value) <= COLLECTION_QUALITY_SUMMARY_BYTES),
  );
const cellSummary = z
  .strictObject({
    apiVersion: z.literal(COLLECTION_QUALITY_API_VERSION),
    detail: z.literal("summary"),
    freshnessAsOf,
    sourceId,
    latestFetchRun: fetchRun,
    lines: z
      .array(
        z
          .strictObject({
            dataset: z.nullable(text),
            parser: z.nullable(text),
            unitKey: z.nullable(text),
            cells: id,
            periods: z.strictObject({ first: z.nullable(text), last: z.nullable(text) }),
            current: count,
            olderCurrent: count,
            noCurrent: count,
            newestCapturedAt: instant,
            freshness,
            reasons: distinct(z.enum(CELL_REASONS)),
            failureCodes: distinct(code),
            coverageCauses: distinct(code),
          })
          .check(
            // Every collapsed cell is counted once, under its state.
            z.refine(
              (value) => value.current + value.olderCurrent + value.noCurrent === value.cells,
            ),
          ),
      )
      .check(z.maxLength(COLLECTION_QUALITY_LINE_PAGE)),
    coverage: z.strictObject({
      cells: count,
      lines: count,
      limit: z.literal(COLLECTION_QUALITY_LINE_PAGE),
      truncated: z.boolean(),
      nextOffset: z.nullable(count),
    }),
  })
  .check(
    z.refine((value) => (value.coverage.nextOffset === null) === !value.coverage.truncated),
    z.refine((value) => value.coverage.lines <= value.coverage.cells),
    // A page that says more follow lists at least one line.
    z.refine((value) => !value.coverage.truncated || value.lines.length > 0),
    // What a client shows: the page fits it by construction.
    z.refine((value) => pageReadAnswerBytes(value) <= COLLECTION_QUALITY_SUMMARY_BYTES),
  );

/**
 * The `summary` detail of the account view (ADR 0123, amendment 2026-11-20):
 * one line per account the full answer lists (in its order, by id), then one
 * line per dataset, parser and fetch unit of its unattributed cells (in order
 * of first appearance), paged by line. A page holds at most this many lines,
 * and fewer when the next would carry the tool's answer past
 * `ACCOUNT_SUMMARY_BYTES`.
 */
export const ACCOUNT_SUMMARY_LINE_PAGE = 20;
/**
 * The bytes a page of the account summary is held to: the UTF-8 bytes of the
 * tool's answer, `{ schemaVersion, data }` serialized as the MCP adapter
 * writes it, which is what an MCP client shows (issue 1414).
 */
export const ACCOUNT_SUMMARY_BYTES = COLLECTION_QUALITY_SUMMARY_BYTES;
/** The bytes of `data` as a page read tool answers it (`{ schemaVersion, data }`, serialized). */
export function pageReadAnswerBytes(data: unknown): number {
  return new TextEncoder().encode(JSON.stringify({ schemaVersion: PAGE_READ_SCHEMA_VERSION, data }))
    .length;
}

/** Job lines per page of the status view's summary; its bytes usually end a page first. */
export const COLLECTION_STATUS_LINE_PAGE = 50;
/** The order of the summary's lines: what needs somebody first. */
export const COLLECTION_STATUS_URGENCY: readonly CollectionStatusState[] = [
  "needs-owner",
  "failing",
  "degraded",
  "ok",
  "disabled",
];

/**
 * One job of the status view's summary (ADR 0045, amendment 2026-12-25): the
 * full line without the keys that hold their default or an empty list. No
 * `source` means the job's own id; no other key means the full line lists or
 * counts nothing there, which for a disabled job's `notPublishing` is because
 * its datasets are not read. The full line's `enabled` is `state` other than
 * `disabled`. Only `full` tells a job whose checks all read unused from one
 * without checks.
 */
const statusLine = z
  .strictObject({
    job: sourceId,
    source: z.optional(z.nullable(sourceId)),
    state: z.enum(COLLECTION_STATUS_STATES),
    lastRun: z.nullable(jobRun),
    lastSuccessAt: z.nullable(instant),
    failuresSinceSuccess: z.optional(z.union([id, z.literal(FAILURES_BEYOND_WINDOW)])),
    failureCode: z.optional(code),
    notPublishing: z.optional(notPublishingList.check(z.minLength(1))),
    /** The checks some run could tell; those none ever could are only named, in `neverConclusive`. */
    uncollectedUse: z.optional(
      uncollectedUseList.check(
        z.minLength(1),
        z.refine((values) => values.every((value) => value.checkedAt !== null)),
      ),
    ),
    /** The `check` names of the full line's `overdue` checks with no `checkedAt`. */
    neverConclusive: z.optional(
      z.array(uncollectedUse.shape.check).check(
        z.minLength(1),
        z.maxLength(COLLECTION_QUALITY_BOUND),
        z.refine((values) =>
          values.every((value, index) => index === 0 || values[index - 1]! <= value),
        ),
      ),
    ),
    providerLinksCapturedAt: z.optional(z.nullable(instant)),
    providerLinkErrors: z.optional(z.array(providerLinkError).check(z.minLength(1))),
    providerLinkUpdates: z.optional(z.array(providerLinkUpdate).check(z.minLength(1))),
  })
  .check(
    z.refine((value) => value.source !== value.job),
    z.refine(
      (value) => (value.failuresSinceSuccess === undefined) === (value.failureCode === undefined),
    ),
    z.refine(linksHold),
    z.refine((value) =>
      stateHolds({
        state: value.state,
        failing: value.failuresSinceSuccess !== undefined,
        notPublishing: value.notPublishing ?? [],
        uses:
          value.neverConclusive !== undefined ||
          (value.uncollectedUse?.some(usageCheckDegrades) ?? false),
      }),
    ),
  );

const collectionStatusSummary = z
  .strictObject({
    apiVersion: z.literal(COLLECTION_STATUS_API_VERSION),
    view: z.literal(COLLECTION_STATUS_VIEW),
    detail: z.literal("summary"),
    asOf: instant,
    /** Every configured job counted by its state, on every page. */
    states: z.strictObject({
      "needs-owner": count,
      failing: count,
      degraded: count,
      ok: count,
      disabled: count,
    }),
    /** This page's jobs, by COLLECTION_STATUS_URGENCY, then by id. */
    sources: z.array(statusLine).check(z.maxLength(COLLECTION_STATUS_LINE_PAGE)),
    coverage: z.strictObject({
      /** Jobs in the whole answer, each on one line. */
      lines: count,
      limit: z.literal(COLLECTION_STATUS_LINE_PAGE),
      offset: count,
      truncated: z.boolean(),
      nextOffset: z.nullable(count),
    }),
  })
  .check(
    z.refine((value) => {
      const { coverage, sources, states } = value;
      const listed = sources.length;
      const end = coverage.offset + listed;
      return (
        coverage.lines === Object.values(states).reduce((sum, jobs) => sum + jobs, 0) &&
        // A page ends where the next one starts, or at the last line; an
        // empty page lies past the last line.
        (listed === 0
          ? !coverage.truncated && coverage.nextOffset === null && coverage.offset >= coverage.lines
          : coverage.truncated
            ? coverage.nextOffset === end && end < coverage.lines
            : coverage.nextOffset === null && end === coverage.lines)
      );
    }),
    // The line at each place of the whole order has the state the counts put there.
    z.refine((value) => {
      const order = COLLECTION_STATUS_URGENCY.flatMap((state) =>
        Array.from(
          { length: Math.min(value.states[state], COLLECTION_QUALITY_BOUND) },
          () => state,
        ),
      );
      return value.sources.every((line, index) => {
        const before = value.sources[index - 1];
        return (
          line.state === order[value.coverage.offset + index] &&
          (before === undefined || before.state !== line.state || before.job < line.job)
        );
      });
    }),
    z.refine((value) => {
      const date = tokyoDate(value.asOf);
      return (
        date !== null &&
        value.sources.every(
          (line) =>
            (line.notPublishing ?? []).every(
              (entry) =>
                entry.newestParsedCapture === null ||
                ageOf(entry.newestParsedCapture, date, entry.ageDays),
            ) &&
            // `directJob` names a job of the whole answer, on this page or another.
            [...(line.providerLinkErrors ?? []), ...(line.providerLinkUpdates ?? [])].every(
              (entry) =>
                ageOf(entry.lastFetchedAt, date, entry.lastFetchedAgeDays) &&
                entry.directJob !== line.job,
            ),
        )
      );
    }),
    // What a client shows: the page fits it by construction.
    z.refine((value) => pageReadAnswerBytes(value) <= COLLECTION_QUALITY_SUMMARY_BYTES),
  );
export type CollectionStatusLine = z.output<typeof statusLine>;
export type CollectionStatusSummary = z.output<typeof collectionStatusSummary>;

/** `GET /api/collection-quality?view=status`. */
export function validCollectionStatusSummary(value: unknown): value is CollectionStatusSummary {
  return collectionStatusSummary.safeParse(value).success;
}

/**
 * One account, collapsed over its data types and periods: what the full
 * answer lists for it, counted. Its id reads it further (`detail: "full"`,
 * the identity pages); its label is the stored label the full answer shows.
 */
const accountLine = z
  .strictObject({
    accountId: text,
    label: z.string().check(z.maxLength(512)),
    statuses: distinct(z.enum(MAPPING_STATUSES)).check(z.minLength(1)),
    /** The account's freshness: that of its newest named capture, as in `full`. */
    freshness,
    /** The distinct observation kinds of its data types. */
    kinds: distinct(z.enum(OBSERVATION_KINDS)).check(z.minLength(1)),
    /** How many data types (dataset, parser, observation kind) name it. */
    dataTypes: id,
    /** The distinct provider data types of those data types (`provider-data-types-v1`). */
    providerTypes: distinct(z.enum(PROVIDER_DATA_TYPES), PROVIDER_DATA_TYPES.length),
    /** How many periods (cells under one kind) name it, and the smallest and largest named one. */
    periods: z.strictObject({ count: id, first: z.nullable(text), last: z.nullable(text) }),
    /** Its periods counted by standing. */
    standings: z.strictObject({
      current: count,
      olderCurrent: count,
      newestNotCurrent: count,
    }),
    /** The same periods counted by their cell's state. */
    cellStates: z.strictObject({ current: count, olderCurrent: count, noCurrent: count }),
    /** The newest capture that names it. */
    newestCapturedAt: instant,
    /** The union of its periods' cell reasons. */
    reasons: distinct(z.enum(CELL_REASONS)),
  })
  .check(
    // Every collapsed period is counted once by standing and once by cell state.
    z.refine(
      (value) =>
        value.standings.current +
          value.standings.olderCurrent +
          value.standings.newestNotCurrent ===
          value.periods.count &&
        value.cellStates.current + value.cellStates.olderCurrent + value.cellStates.noCurrent ===
          value.periods.count,
    ),
    // A `current` or `older-current` standing is its cell's state.
    z.refine(
      (value) =>
        value.standings.current <= value.cellStates.current &&
        value.standings.olderCurrent <= value.cellStates.olderCurrent,
    ),
    z.refine(
      (value) => value.kinds.length <= value.dataTypes && value.dataTypes <= value.periods.count,
    ),
    z.refine(
      (value) =>
        (value.periods.first === null) === (value.periods.last === null) &&
        (value.periods.first === null || value.periods.first <= value.periods.last!),
    ),
    // A named capture always has an age.
    z.refine((value) => value.freshness.ageDays !== null),
  );

/** Unattributed cells of one dataset, parser and fetch unit, collapsed over periods. */
const unattributedLine = z
  .strictObject({
    dataset: z.nullable(text),
    parser: z.nullable(text),
    unitKey: z.nullable(text),
    cells: id,
    periods: z.strictObject({ first: z.nullable(text), last: z.nullable(text) }),
    current: count,
    olderCurrent: count,
    noCurrent: count,
    reasons: distinct(z.enum(CELL_REASONS)),
  })
  .check(z.refine((value) => value.current + value.olderCurrent + value.noCurrent === value.cells));

const accountSummary = z
  .strictObject({
    apiVersion: z.literal(ACCOUNT_COVERAGE_API_VERSION),
    detail: z.literal("summary"),
    freshnessAsOf,
    dataTypesVersion: z.literal(PROVIDER_DATA_TYPES_VERSION),
    /** The source's catalogue: each data type under its status; null as in `full`. */
    dataTypes: z.nullable(
      z
        .strictObject({
          collected: distinct(z.enum(PROVIDER_DATA_TYPES), PROVIDER_DATA_TYPES.length),
          partial: distinct(z.enum(PROVIDER_DATA_TYPES), PROVIDER_DATA_TYPES.length),
          notCollected: distinct(z.enum(PROVIDER_DATA_TYPES), PROVIDER_DATA_TYPES.length),
        })
        .check(
          z.refine((value) => {
            const all = [...value.collected, ...value.partial, ...value.notCollected];
            return all.length > 0 && new Set(all).size === all.length;
          }),
        ),
    ),
    sourceId,
    latestFetchRun: fetchRun,
    /** Every cell of the source was read, as in `full`. */
    cells: count,
    accounts: z.array(accountLine).check(
      z.maxLength(ACCOUNT_SUMMARY_LINE_PAGE),
      z.refine((values) =>
        values.every(
          (value, index) => index === 0 || values[index - 1]!.accountId < value.accountId,
        ),
      ),
    ),
    unattributed: z.array(unattributedLine).check(z.maxLength(ACCOUNT_SUMMARY_LINE_PAGE)),
    coverage: z.strictObject({
      /** Accounts in the whole answer: the first lines. */
      accounts: count,
      /** Cells listed apart in the whole answer. */
      unattributedCells: count,
      /** Lines in the whole answer: its accounts, then its unattributed lines. */
      lines: count,
      limit: z.literal(ACCOUNT_SUMMARY_LINE_PAGE),
      offset: count,
      truncated: z.boolean(),
      nextOffset: z.nullable(count),
    }),
  })
  .check(
    z.refine((value) => value.cells <= ACCOUNT_COVERAGE_CELL_BOUND),
    z.refine((value) => {
      const { coverage } = value;
      const listed = value.accounts.length + value.unattributed.length;
      const end = coverage.offset + listed;
      return (
        listed <= ACCOUNT_SUMMARY_LINE_PAGE &&
        coverage.accounts <= coverage.lines &&
        coverage.lines - coverage.accounts <= coverage.unattributedCells &&
        coverage.unattributedCells <= value.cells &&
        // The accounts come first: a page lists those its range holds, then unattributed lines.
        value.accounts.length === Math.max(0, Math.min(end, coverage.accounts) - coverage.offset) &&
        value.unattributed.reduce((sum, line) => sum + line.cells, 0) <=
          coverage.unattributedCells &&
        // A page ends where the next one starts, or at the last line; an
        // empty page lies past the last line.
        (listed === 0
          ? !coverage.truncated && coverage.nextOffset === null && coverage.offset >= coverage.lines
          : coverage.truncated
            ? coverage.nextOffset === end && end < coverage.lines
            : coverage.nextOffset === null && end === coverage.lines)
      );
    }),
    // An account's age is that of its newest named capture, to the answer's date.
    z.refine((value) =>
      value.accounts.every((line) =>
        ageOf(line.newestCapturedAt, value.freshnessAsOf.date, line.freshness.ageDays),
      ),
    ),
    // What a client shows: the page fits it by construction.
    z.refine((value) => pageReadAnswerBytes(value) <= ACCOUNT_SUMMARY_BYTES),
  );
export type AccountCoverageAccountLine = z.output<typeof accountLine>;
export type AccountCoverageUnattributedLine = z.output<typeof unattributedLine>;
export type AccountCoverageSummary = z.output<typeof accountSummary>;
