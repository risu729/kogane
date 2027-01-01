// The collection quality status view (ADR 0045, amendment 2026-11-19;
// docs/collection.md "Is anything stuck?"): one line per configured job, in
// closed codes, answering "which sources are failing, and is anything stuck?"
// in one small read. It composes what the summary and the cell page already
// read, never the Processor's schedule store:
//
//   jobs          SCHEDULE_QUALITY_SQL (every configured job);
//   receipts      the newest STATUS_OCCURRENCE_WINDOW + 1 receipts per job;
//   recoveries    the newest STATUS_RUN_WINDOW visible fetch runs per source,
//                 for a job that is the only one of its source;
//   publication   every source's unpublished cells (STATUS_WAITING_CELLS_SQL),
//                 their facts (STATUS_CELL_FACTS_SQL, with `cell` for waiting
//                 reasons) and the current captures of those once published
//                 (STATUS_CURRENT_CAPTURES_SQL);
//   links         an aggregator's own link states, from its newest read
//                 accounts index (PROVIDER_LINKS_SQL, ADR 0132);
//   usage         the held answers of the source's usage checks
//                 (USAGE_CHECKS_SQL, ADR 0152).
//
// Read-only; nothing is written, no amount or label is read, and a value the
// read cannot know is null or `"100+"`, never a zero (INV05).
import { coreSourceId } from "../collection/descriptors.ts";
import { usageChecks, type UsageCheck } from "../collection/usage-checks.ts";
import {
  ACCOUNT_COVERAGE_CELL_BOUND,
  needsCurrentCapture,
  STATUS_CELL_FACTS_SQL,
  STATUS_CURRENT_CAPTURES_SQL,
  STATUS_WAITING_CELLS_SQL,
  statusCellKeys,
  statusCellRows,
  statusFactCells,
  COLLECTION_QUALITY_ROW_BOUND,
  PROVIDER_LINKS_SQL,
  SCHEDULE_QUALITY_SQL,
  STATUS_OCCURRENCE_WINDOW,
  STATUS_OCCURRENCES_SQL,
  STATUS_RUNS_SQL,
  USAGE_CHECKS_SQL,
  type StatusCellRow,
  type StatusCurrentCaptureRow,
  type StatusFactsRow,
  type StatusWaitingRow,
  type ProviderLinkRow,
  type ScheduleQualityRow,
  type StatusOccurrenceRow,
  type StatusRunRow,
  type UsageCheckRow,
} from "../../../read-model/src/collection-quality.ts";
import type { SqlExecutor } from "../../../read-model/src/reader.ts";
import { collectionFreshness, tokyoDate } from "../../../domain/src/collection-freshness.ts";
import {
  CELL_REASONS,
  COLLECTION_STATUS_API_VERSION,
  COLLECTION_STATUS_VIEW,
  FAILURES_BEYOND_WINDOW,
  NOT_PUBLISHING_OMITTED_REASONS,
  PROVIDER_LINK_BOUND,
  STATUS_DEGRADED_AFTER_DAYS,
  USAGE_CHECK_GONE_DAYS,
  USAGE_CHECK_OVERDUE_DAYS,
  usageCheckDegrades,
  type CellReason,
  type CollectionStatus,
  type CollectionStatusNotPublishing,
  type CollectionStatusProviderLinkError,
  type CollectionStatusProviderLinkUpdate,
  type CollectionStatusRow,
  type CollectionStatusRun,
  type CollectionStatusState,
  type CollectionStatusUncollectedUse,
  type OccurrenceStatus,
} from "../../../observation-shared/src/collection-quality-contract.ts";
import {
  cell,
  COLLECTING_KINDS,
  CollectionQualityLimitError,
  safeCode,
  scheduleCollectors,
  userActionRequired,
  VPOINT_SESSION_CODES,
} from "./collection-quality.ts";

/** Receipt statuses that are a failed attempt: it did not complete. */
const FAILED: readonly string[] = ["failed", "uncertain", "not_dispatched"];

/**
 * One fetch run that counts as a successful collection: a successful fetch
 * run (`successfulFetchRuns`), the predicate the summary's V Point recovery
 * (`currentSessionFailure`) reads, so the two answers of one tool agree. A
 * run that only asks for re-authentication stored nothing and failed, so it
 * is never one.
 */
interface Success {
  at: string;
  time: number;
}

/** The CORE sources a job collects: none for a keepalive, the Processor tick or a job without a collector. */
export function jobCoreSources(job: Pick<ScheduleQualityRow, "kind" | "source">): string[] {
  if (!COLLECTING_KINDS.includes(job.kind)) return [];
  const sources = scheduleCollectors(job.source)
    .map((collector) => coreSourceId(collector))
    .filter((source): source is string => source !== null);
  return [...new Set(sources)].sort();
}

/**
 * The earliest successful collection that recovers a failed receipt: a
 * successful fetch run of the job's source that completed strictly after the
 * receipt finished (its start when it has no finish) and strictly before the
 * next receipt started. `successes` is empty for a job that shares its source
 * with another. Whether a parse of that run is published yet is the
 * Processor's later stage, which `notPublishing` reports. Nominal times decide
 * nothing (ADR 0045's V Point amendment).
 */
export function recoveryOf(
  receipt: Pick<StatusOccurrenceRow, "status" | "started_at" | "finished_at">,
  nextStartedAt: string | null,
  successes: readonly Success[],
): Success | null {
  if (!FAILED.includes(receipt.status)) return null;
  const after = Date.parse(receipt.finished_at ?? receipt.started_at);
  const before = nextStartedAt === null ? Infinity : Date.parse(nextStartedAt);
  if (!Number.isFinite(after) || Number.isNaN(before)) return null;
  let found: Success | null = null;
  for (const success of successes)
    if (
      success.time > after &&
      success.time < before &&
      (found === null || success.time < found.time)
    )
      found = success;
  return found;
}

/** The code whose "a person must act" reading decides `needs-owner`. */
function ownerCode(sources: readonly string[], code: string | null): string | null {
  // An unrecovered V Point session failure is its session-refresh action, as
  // the summary's `currentSessionFailure` reads it.
  if (sources.includes("v-point") && VPOINT_SESSION_CODES.includes(code ?? ""))
    return "human_required_session_refresh";
  return code;
}

/** Tokyo civil days from `at` to `asOfDate`. */
function ageDays(at: string, asOfDate: string): number {
  return collectionFreshness(at, asOfDate, null).ageDays!;
}

/** The newest of some instants, or undefined. */
function newestOf(values: readonly (string | null)[]): string | undefined {
  return values
    .filter((at): at is string => at !== null)
    .sort((a, b) => Date.parse(b) - Date.parse(a))[0];
}

/** A cell whose newest capture has no published parse. */
interface StatusCell {
  dataset: string;
  parser: string | null;
  unitKey: string | null;
  newestAt: string;
  /** The cell's own current capture. */
  parsedAt: string | null;
  /** The newest published capture of the dataset's other cells, in the cell's own source: a job has one. */
  datasetParsedAt: string | null;
  reasons: readonly CellReason[];
}

/**
 * The source's datasets with a cell whose newest capture has no published
 * parse, from those cells: per dataset, their units, the newest capture of the
 * dataset that is parsed (a cell's current capture, or a newest capture with a
 * published parse), its age and the cells' reasons. Only a dataset some parser
 * names (a parse job or a recorded parse of any of its cells) is listed: a
 * capture no parser is meant to read is not a stop. When no capture of a
 * listed dataset was ever published, the age is that of its oldest unpublished
 * newest capture.
 */
function notPublishing(
  cells: readonly StatusCell[],
  asOfDate: string,
): CollectionStatusNotPublishing[] {
  const groups = new Map<string, StatusCell[]>();
  for (const value of cells)
    groups.set(value.dataset, [...(groups.get(value.dataset) ?? []), value]);
  return [...groups.entries()]
    .filter(([, members]) =>
      // A published cell of the dataset had a parser too.
      members.some((value) => value.parser !== null || value.datasetParsedAt !== null),
    )
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([dataset, members]) => {
      const parsed = newestOf(members.flatMap((value) => [value.parsedAt, value.datasetParsedAt]));
      const waiting = members
        .map((member) => member.newestAt)
        .sort((a, b) => Date.parse(a) - Date.parse(b))[0]!;
      const reasons = new Set<CellReason>(members.flatMap((member) => member.reasons));
      return {
        dataset,
        units: new Set(members.map((member) => member.unitKey).filter((key) => key !== null)).size,
        newestParsedCapture: parsed ?? null,
        ageDays: ageDays(parsed ?? waiting, asOfDate),
        reasons: CELL_REASONS.filter(
          (reason) => reasons.has(reason) && !NOT_PUBLISHING_OMITTED_REASONS.includes(reason),
        ),
      };
    });
}

/** An aggregator's newest read accounts index: when it was captured, and its links that are not `ok`. */
interface ProviderLinks {
  capturedAt: string | null;
  errors: CollectionStatusProviderLinkError[];
  updates: CollectionStatusProviderLinkUpdate[];
}

/** CORE sources whose accounts index says which of their links update (ADR 0132). */
const LINK_STATUS_SOURCES: readonly string[] = ["moneyforward-me"];

/**
 * The one job that collects a link's institution directly (ADR 0132), named
 * only when every current review confirms the connection. The connection may
 * hold several accounts, so this compares jobs, never accounts. With several
 * candidate jobs none is chosen.
 */
export function directJobOf(
  row: ProviderLinkRow,
  rows: readonly ProviderLinkRow[],
  jobs: readonly ScheduleQualityRow[],
): { directJob?: string } {
  const source = row.related_source_id;
  if (
    row.connection_confirmed !== 1 ||
    !source ||
    LINK_STATUS_SOURCES.includes(source) ||
    !row.unit_key ||
    rows.filter((item) => item.unit_key === row.unit_key).length !== 1
  )
    return {};
  const matches = jobs.filter((job) => jobCoreSources(job).includes(source));
  const job = matches[0];
  if (matches.length !== 1 || !job) return {};
  // A stopped manual job keeps its earlier success, with scheduling unsupported.
  const comparable =
    (job.kind === "collection" && job.supported === 1) ||
    (job.kind === "manual" && job.enabled === 0);
  return comparable ? { directJob: job.id } : {};
}

/**
 * The link states and institution update times an aggregator reports, from its newest read
 * accounts index. Closed codes and instants only; a value outside them is a
 * contract failure, never a guess.
 */
async function providerLinks(
  executor: SqlExecutor,
  sourceId: string,
  asOfDate: string,
  jobs: readonly ScheduleQualityRow[],
): Promise<ProviderLinks> {
  const rows = await executor.all<ProviderLinkRow>(PROVIDER_LINKS_SQL, [sourceId]);
  if (rows.length > PROVIDER_LINK_BOUND) throw new CollectionQualityLimitError();
  const errors: CollectionStatusProviderLinkError[] = [];
  const updates: CollectionStatusProviderLinkUpdate[] = [];
  for (const row of rows) {
    if (row.ordinal === null) continue;
    const lastFetchedAt = row.provider_last_fetched_at;
    const updated = {
      ...directJobOf(row, rows, jobs),
      unit: row.unit_key,
      lastFetchedAt,
      lastFetchedAgeDays:
        lastFetchedAt === null ? null : collectionFreshness(lastFetchedAt, asOfDate, null).ageDays,
    };
    if (row.link_state === "ok") {
      updates.push({ ...updated, source: row.related_source_id });
    } else {
      errors.push({
        ...updated,
        ...(row.related_source_id === null ? {} : { source: row.related_source_id }),
        state: row.link_state as CollectionStatusProviderLinkError["state"],
        reason: row.reason as CollectionStatusProviderLinkError["reason"],
        failedAt: row.provider_failed_at,
      });
    }
  }
  return { capturedAt: rows[0]?.captured_at ?? null, errors, updates };
}

/**
 * A source's usage checks that do not read `unused` (ADR 0152), by name. A
 * scope that stopped answering while others still do is overdue like any other
 * check, or still in use, until USAGE_CHECK_GONE_DAYS: by then it is a card or
 * connection that was closed, and says nothing. Of the rest one in use is enough, whatever the others or a later unreadable run
 * say; it ends when a run reads that scope as unused.
 */
function uncollectedUse(
  checks: readonly UsageCheck[],
  rows: readonly UsageCheckRow[],
  asOfDate: string,
  enabled: boolean,
): CollectionStatusUncollectedUse[] {
  return checks.flatMap(({ check, type, issue }) => {
    const entry = (state: CollectionStatusUncollectedUse["state"], checkedAt: string | null) => [
      { check, type, issue, state, checkedAt },
    ];
    const scopes = rows.filter((row) => row.check_name === check);
    const newest = newestOf(scopes.map((row) => row.answered_at));
    // Nothing runs a disabled job on a schedule, so there it is not late.
    if (newest === undefined) return enabled ? entry("overdue", null) : [];
    const current = scopes.filter(
      (row) =>
        ageDays(row.answered_at, asOfDate) - ageDays(newest, asOfDate) <= USAGE_CHECK_GONE_DAYS,
    );
    const used = current.filter((row) => row.conclusive_answer === "in_use");
    if (used.length > 0) return entry("in_use", newestOf(used.map((row) => row.conclusive_at))!);
    const silent = current.filter(
      (row) =>
        row.conclusive_at === null ||
        ageDays(row.conclusive_at, asOfDate) > USAGE_CHECK_OVERDUE_DAYS,
    );
    if (silent.length > 0)
      return entry("overdue", newestOf(silent.map((row) => row.conclusive_at)) ?? null);
    const unread = current.filter((row) => row.answer === "unreadable");
    if (unread.length > 0)
      return entry("unreadable", newestOf(unread.map((row) => row.answered_at))!);
    return [];
  });
}

/**
 * The unpublished cells of every given source, in one statement, then what the
 * view says about them and the current captures of those that were ever
 * published, each in one more when there is a cell to ask about. A source with
 * more unpublished cells than the account view's bound is refused. The row
 * limit is one more than all of them may hold, so a cut answer has such a
 * source too.
 */
async function sourceCells(
  executor: SqlExecutor,
  sourceIds: readonly string[],
): Promise<Map<string, StatusCell[]>> {
  const cells = new Map<string, StatusCell[]>(sourceIds.map((source) => [source, []]));
  if (sourceIds.length === 0) return cells;
  const limit = ACCOUNT_COVERAGE_CELL_BOUND * sourceIds.length + 1;
  const rows = await executor.all<StatusWaitingRow>(STATUS_WAITING_CELLS_SQL, [
    JSON.stringify(sourceIds),
    limit,
  ]);
  const counts = new Map<string, number>();
  for (const { source_id } of rows) {
    const count = (counts.get(source_id) ?? 0) + 1;
    if (count > ACCOUNT_COVERAGE_CELL_BOUND) throw new CollectionQualityLimitError();
    counts.set(source_id, count);
  }
  if (rows.length === 0) return cells;
  const facts = await executor.all<StatusFactsRow>(STATUS_CELL_FACTS_SQL, [
    JSON.stringify(sourceIds),
    statusFactCells(rows),
  ]);
  const asked = rows.filter(needsCurrentCapture);
  const current =
    asked.length === 0
      ? []
      : await executor.all<StatusCurrentCaptureRow>(STATUS_CURRENT_CAPTURES_SQL, [
          statusCellKeys(asked),
        ]);
  for (const row of statusCellRows(rows, facts, asked, current))
    cells.get(row.source_id)!.push(statusCell(row));
  return cells;
}

function statusCell(row: StatusCellRow): StatusCell {
  return {
    dataset: row.dataset!,
    parser: row.parser_name,
    unitKey: row.fetch_unit_key,
    newestAt: row.newest_captured_at,
    parsedAt: row.current_captured_at,
    datasetParsedAt: row.dataset_published_at,
    // No publication means the publication joins in the detailed read have no rows.
    reasons: cell({
      ...row,
      observations: 0,
      unresolved_identities: 0,
      identity_missing: 0,
      incomplete_coverage: null,
      coverage_causes_json: null,
    }).reasons,
  };
}

/** One job's line, from its receipts (newest first), its source's successes and cells. */
function statusRow(
  job: Pick<ScheduleQualityRow, "id" | "source" | "kind" | "enabled">,
  receipts: readonly StatusOccurrenceRow[],
  successes: readonly Success[],
  cells: readonly StatusCell[] | null,
  asOfDate: string,
  links: ProviderLinks | null = null,
  uses: readonly CollectionStatusUncollectedUse[] | null = null,
): CollectionStatusRow {
  const sources = jobCoreSources(job);
  // Every receipt read, the edge one included: a success there still makes
  // the count exact (a running newest receipt is not counted, so 100 failures
  // can sit in 101 receipts); only with no success in all of them and more
  // than the window is it `"100+"`.
  const read = receipts.slice(0, STATUS_OCCURRENCE_WINDOW + 1);
  const recovery = (index: number) =>
    recoveryOf(read[index]!, index === 0 ? null : read[index - 1]!.started_at, successes);
  let failures = 0;
  let head: StatusOccurrenceRow | null = null;
  let reachedSuccess = false;
  let lastCompleted: string | null = null;
  for (const [index, receipt] of read.entries()) {
    if (receipt.status === "completed") {
      reachedSuccess = true;
      lastCompleted = receipt.finished_at ?? receipt.started_at;
      break;
    }
    if (!FAILED.includes(receipt.status)) continue;
    if (recovery(index) !== null) {
      reachedSuccess = true;
      break;
    }
    failures += 1;
    head ??= receipt;
  }
  // A completed receipt older than a recovery is still the newest completed one.
  if (lastCompleted === null) {
    const completed = read.find((receipt) => receipt.status === "completed");
    if (completed) lastCompleted = completed.finished_at ?? completed.started_at;
  }
  const beyond = !reachedSuccess && failures > 0 && receipts.length > STATUS_OCCURRENCE_WINDOW;
  const failureCode = head === null ? null : (safeCode(head.failure_code) ?? "unclassified");
  const newest = read[0];
  let lastRun: CollectionStatusRun | null = null;
  if (newest !== undefined) {
    const code = safeCode(newest.failure_code);
    const recovered = recovery(0);
    lastRun = {
      at: newest.started_at,
      status: newest.status as OccurrenceStatus,
      ...(code === null ? {} : { failureCode: code }),
      ...(recovered === null ? {} : { recovered: { at: recovered.at, by: "fetch_run" as const } }),
    };
  }
  const newestSuccess = successes.reduce<Success | null>(
    (found, success) => (found === null || success.time > found.time ? success : found),
    null,
  );
  const lastSuccessAt =
    lastCompleted !== null &&
    (newestSuccess === null || Date.parse(lastCompleted) >= newestSuccess.time)
      ? lastCompleted
      : (newestSuccess?.at ?? null);
  const datasets = job.enabled === 1 && cells !== null ? notPublishing(cells, asOfDate) : [];
  const owner =
    (head !== null && userActionRequired(ownerCode(sources, failureCode))) ||
    datasets.some((entry) => entry.reasons.includes("user_action_required"));
  const state: CollectionStatusState =
    job.enabled !== 1
      ? "disabled"
      : owner
        ? "needs-owner"
        : failures > 0
          ? "failing"
          : datasets.some((entry) => entry.ageDays > STATUS_DEGRADED_AFTER_DAYS) ||
              uses?.some(usageCheckDegrades)
            ? "degraded"
            : "ok";
  return {
    job: job.id,
    source: job.source,
    enabled: job.enabled === 1,
    lastRun,
    lastSuccessAt,
    failuresSinceSuccess: beyond ? FAILURES_BEYOND_WINDOW : failures,
    failureCode,
    state,
    notPublishing: datasets,
    ...(uses === null ? {} : { uncollectedUse: [...uses] }),
    // Listed beside the state, never folded into it (owner decision
    // 2026-11-29, ADR 0132): the job keeps `ok` or `failing` from its own runs.
    ...(links === null
      ? {}
      : {
          providerLinksCapturedAt: links.capturedAt,
          providerLinkErrors: links.errors,
          providerLinkUpdates: links.updates,
        }),
  };
}

/** `GET /api/collection-quality?view=status`, counted to `asOf` (an instant). */
export async function queryCollectionQualityStatus(
  executor: SqlExecutor,
  input: { asOf: string; checksOf?: (sourceId: string) => readonly UsageCheck[] },
): Promise<CollectionStatus> {
  const asOfDate = tokyoDate(input.asOf);
  if (asOfDate === null) throw new Error("invalid_as_of");
  const jobs = await executor.all<ScheduleQualityRow>(SCHEDULE_QUALITY_SQL, []);
  if (jobs.length > COLLECTION_QUALITY_ROW_BOUND) throw new CollectionQualityLimitError();
  const receipts =
    jobs.length === 0
      ? []
      : await executor.all<StatusOccurrenceRow>(STATUS_OCCURRENCES_SQL, [
          JSON.stringify(jobs.map((job) => job.id)),
        ]);
  const sources = [...new Set(jobs.flatMap((job) => jobCoreSources(job)))].sort();
  const runs =
    sources.length === 0
      ? []
      : await executor.all<StatusRunRow>(STATUS_RUNS_SQL, [JSON.stringify(sources)]);
  // The cells of every source an enabled job collects, each source read once.
  const cellSources = [
    ...new Set(jobs.filter((job) => job.enabled === 1).flatMap((job) => jobCoreSources(job))),
  ].sort();
  const links = new Map<string, ProviderLinks>();
  for (const source of cellSources.filter((source) => LINK_STATUS_SOURCES.includes(source)))
    links.set(source, await providerLinks(executor, source, asOfDate, jobs));
  const checksOf = input.checksOf ?? usageChecks;
  const checkedSources = sources.filter((source) => checksOf(source).length > 0);
  const answers =
    checkedSources.length === 0
      ? []
      : await executor.all<UsageCheckRow>(USAGE_CHECKS_SQL, [JSON.stringify(checkedSources)]);
  // The heaviest read goes last, so that the small reads above do not follow
  // it into D1's limit on the work done within ten seconds.
  const cells = await sourceCells(executor, cellSources);
  const usesOf = (
    own: readonly string[],
    enabled: boolean,
  ): CollectionStatusUncollectedUse[] | null => {
    const watched = own.filter((source) => checkedSources.includes(source));
    if (watched.length === 0) return null;
    return watched
      .flatMap((source) =>
        uncollectedUse(
          checksOf(source),
          answers.filter((row) => row.source_id === source),
          asOfDate,
          enabled,
        ),
      )
      .sort((a, b) => (a.check < b.check ? -1 : a.check > b.check ? 1 : 0));
  };
  return {
    apiVersion: COLLECTION_STATUS_API_VERSION,
    view: COLLECTION_STATUS_VIEW,
    asOf: input.asOf,
    sources: jobs.map((job) => {
      const own = jobCoreSources(job);
      // With one job for each account of a source (ADR 0165), a run does not
      // say whose it is: another account's success must not recover this job.
      const alone = own.filter(
        (source) => jobs.filter((other) => jobCoreSources(other).includes(source)).length === 1,
      );
      const successes = runs
        .filter((run) => alone.includes(run.source_id) && run.succeeded === 1)
        .flatMap((run) => {
          const time = Date.parse(run.completed_at ?? "");
          return Number.isFinite(time) ? [{ at: run.completed_at!, time }] : [];
        });
      return statusRow(
        job,
        receipts.filter((receipt) => receipt.schedule_id === job.id),
        successes,
        own.length === 0 ? null : own.flatMap((source) => cells.get(source) ?? []),
        asOfDate,
        job.enabled === 1 ? (own.map((source) => links.get(source)).find(Boolean) ?? null) : null,
        usesOf(own, job.enabled === 1),
      );
    }),
  };
}
