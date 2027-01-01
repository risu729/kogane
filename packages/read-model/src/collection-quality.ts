// Collection quality (ADR 0045, docs/read-model.md "Collection quality"): what
// each stage of collection last did, per schedule, per CORE source and per
// source × fetch unit × dataset × period, in identifiers, times, counts and
// closed codes. Read-only and computed per request; nothing here is stored.
//
// The stages and where each is read:
//
//   attempt       collection_schedules, the newest collection_schedule_occurrences
//                 row per job (its UNIQUE(schedule_id, nominal_at) index) and the
//                 held collection_execution_leases row (CORE 0065).
//   acquisition   collection_runs for the exact run ids a receipt names, and the
//                 never-registered terminals per collector source (CORE 0039).
//   raw stored    a visible artifact whose raw object is reachable (`evidenceExists`).
//   parsed        observation_parse_jobs, recorded parse runs and the publication
//                 projection of each (artifact, parser) of a cell's newest capture.
//   current       membership in the current set under the rule the existing reads
//                 use: the dataset snapshot policies (`completeSnapshotCandidates`),
//                 the GLOBAL PASS, Vpass and MyJCB snapshot CTEs of sql.ts, and
//                 otherwise `activeStateProjection`. The rules are composed, never
//                 restated, so this read cannot disagree with the lists it explains.
//                 docs/read-model.md names the three cases where a cell and the
//                 Transactions rule for `UNIT_CAPTURE_PARSERS` differ.
//   freshness     the capture time of a cell's current capture, as stored. No
//                 "now minus" is computed and no age is judged here.
//
// Cost (D1 has no table statistics): the schedule, source and terminal reads
// are keyed by their primary keys and indexes, per configured job and per
// source. The cell read reaches one source's artifacts through
// `idx_fetch_artifacts_source_dataset_time` and every parse, job, publication,
// claim and unit row by key from them; the only whole-store passes are the
// ones the composed snapshot CTEs already make for the Transactions, Balances
// and Positions reads, and SQLite runs a per-source CTE only when a cell of its
// dataset reaches it. `test/collection-quality.test.ts` checks the plans on a
// scaled store with the complete CORE schema.
//
// Parameters: the cell read takes `?1` the CORE source id and `?2` the offset.
import {
  artifactContainerPoliciesCte,
  SNAPSHOT_POLICIES_TABLE,
  snapshotCtes,
  snapshotPoliciesCte,
} from "../../parsers/src/snapshot-query";
import {
  activeStateProjection,
  SNAPSHOT_RELATIONS,
  completeSnapshotCandidates,
  evidenceExists,
  publishedParses,
  recordedParses,
  successfulFetchRuns,
  unitParseable,
  visibleEvidence,
} from "./concepts";
import { PAGE_LIMIT } from "./scope";
import {
  GLOBAL_PASS_ACTIVITY_SNAPSHOT_CTES,
  GLOBAL_PASS_MONTH,
  MYJCB_LEDGER_MEMBER,
  MYJCB_LEDGER_SNAPSHOT_CTES,
  myjcbStatementSlot,
  VPASS_SNAPSHOT_MEMBER,
  VPASS_STATEMENT_MONTH,
  VPASS_STATEMENT_SNAPSHOT_CTES,
  vpassStatementSnapshotCtes,
} from "./sql";
import {
  ELIGIBLE_VPOINT_RUNS,
  MONEYFORWARD_MONTH,
  MONEYFORWARD_SNAPSHOT_CTES,
  MONEYFORWARD_MEMBER,
  MYJCB_PAST_MONTHS_CONNECTION,
  MYJCB_PAST_MONTHS_MEMBER,
  myjcbPastMonthsSnapshotCtes,
  SMBC_DIRECT_MEMBER,
  SMBC_DIRECT_SNAPSHOT_CTES,
  VPOINT_MEMBER,
} from "./current-captures";

/** More configured jobs or sources than this in one read is refused, never cut. */
export const COLLECTION_QUALITY_ROW_BOUND = 200;

// Kept as an explicit future-rule guard: every narrowed parser must be
// composed or named by the test which inspects the shipped read texts.
export const UNCOMPOSED_QUERY_RULE_PARSERS: readonly string[] = [];

// ── attempt ───────────────────────────────────────────────────────────────

export interface ScheduleQualityRow {
  id: string;
  source: string | null;
  kind: string;
  enabled: number;
  supported: number;
  next_nominal_at: string | null;
  next_run_at: string | null;
  occurrence_status: string | null;
  occurrence_failure_code: string | null;
  occurrence_nominal_at: string | null;
  occurrence_started_at: string | null;
  occurrence_finished_at: string | null;
  /** JSON array of the collector run ids the receipt names; never returned to a client. */
  occurrence_run_ids: string | null;
  lease_started_at: string | null;
}

/**
 * Every configured job, its newest receipt by nominal time and its held
 * lease. The jobs are the rows of `collection_schedules`, read here rather
 * than counted anywhere, so a job added or removed by a migration or the
 * settings API is what the read shows.
 */
export const SCHEDULE_QUALITY_SQL = `SELECT s.id, s.source, s.kind, s.enabled, s.supported, s.next_nominal_at, s.next_run_at,
       o.status AS occurrence_status, o.failure_code AS occurrence_failure_code,
       o.nominal_at AS occurrence_nominal_at, o.started_at AS occurrence_started_at, o.finished_at AS occurrence_finished_at,
       o.run_ids_json AS occurrence_run_ids,
       lease.started_at AS lease_started_at
  FROM collection_schedules s
  LEFT JOIN collection_schedule_occurrences o
    ON o.id = (SELECT newest.id FROM collection_schedule_occurrences newest
                WHERE newest.schedule_id = s.id
                ORDER BY newest.nominal_at DESC LIMIT 1)
  LEFT JOIN collection_execution_leases lease
    ON lease.source = s.source AND lease.lease_ref IS NOT NULL
 ORDER BY s.id
 LIMIT ${COLLECTION_QUALITY_ROW_BOUND + 1}`;

export interface SourceJobRow {
  kind: string;
  enabled: number;
  supported: number;
  occurrence_failure_code: string | null;
}

/**
 * The jobs whose source (the job vocabulary of `config/alarm-jobs.json`) is in
 * `?1`, a JSON array, with the failure code of each one's newest receipt: what
 * one source's cells need to say what the source waits on
 * (`collection-freshness-v1`). It scans the configured jobs by key and reads
 * the newest receipt only of the source's own jobs.
 */
export const SOURCE_JOBS_SQL = `SELECT s.kind, s.enabled, s.supported,
       (SELECT newest.failure_code FROM collection_schedule_occurrences newest
         WHERE newest.schedule_id = s.id
         ORDER BY newest.nominal_at DESC LIMIT 1) AS occurrence_failure_code
  FROM collection_schedules s
 WHERE s.source IN (SELECT wanted.value FROM json_each(?1) wanted)
 ORDER BY s.id`;

// ── acquisition ───────────────────────────────────────────────────────────

export interface TerminalQualityRow {
  id: number;
  source: string;
  run_id: string;
  provider_outcome: string | null;
  provider_failure_code: string | null;
  coverage_status: string | null;
  blocked_code: string | null;
  registered_at: string | null;
  /** The registered fetch run, only when it is visible evidence. */
  visible_fetch_run_id: number | null;
  registered_stage_state: string | null;
  registered_stage_failure_code: string | null;
}

/**
 * The `collection_runs` rows of exactly the (collector source, run id) pairs
 * in `?1`, a JSON array of two-element arrays: the runs a receipt names, never
 * the latest unrelated run. A run registered again under a newer contract has
 * several rows; the caller reads the registered one first.
 */
export const TERMINAL_QUALITY_SQL = `WITH wanted(source, run_id) AS (
  SELECT json_extract(pair.value, '$[0]'), json_extract(pair.value, '$[1]')
    FROM json_each(?1) pair
)
SELECT r.id, r.source, r.run_id, r.provider_outcome, r.provider_failure_code, r.coverage_status, r.blocked_code,
       r.registered_at,
       CASE WHEN EXISTS (SELECT 1 FROM ${visibleEvidence.fetchRuns} f WHERE f.id = r.fetch_run_id)
            THEN r.fetch_run_id END AS visible_fetch_run_id,
       (SELECT stage.state FROM collection_run_stages stage
         WHERE stage.collection_run_id = r.id AND stage.stage = 'registered'
         ORDER BY stage.id DESC LIMIT 1) AS registered_stage_state,
       (SELECT stage.failure_code FROM collection_run_stages stage
         WHERE stage.collection_run_id = r.id AND stage.stage = 'registered'
         ORDER BY stage.id DESC LIMIT 1) AS registered_stage_failure_code
  FROM wanted
  CROSS JOIN collection_runs r ON r.source = wanted.source AND r.run_id = wanted.run_id
 ORDER BY r.id`;

export interface UnregisteredQualityRow {
  source: string;
  blocked_code: string | null;
  provider_failure_code: string | null;
  runs: number;
  newest_seen_at: string;
}

/**
 * Terminals of the collector sources in `?1` (a JSON array) that never
 * registered, counted once per run by the run's newest row: still pending
 * (no code) or refused with a code. A run that registered under any contract
 * version is not counted.
 */
export const UNREGISTERED_QUALITY_SQL = `SELECT r.source, r.blocked_code, r.provider_failure_code, COUNT(*) AS runs,
       MAX(r.first_seen_at) AS newest_seen_at
  FROM json_each(?1) wanted
  CROSS JOIN collection_runs r ON r.source = wanted.value
 WHERE r.registered_at IS NULL
   AND r.id = (SELECT MAX(newest.id) FROM collection_runs newest
                WHERE newest.source = r.source AND newest.run_id = r.run_id)
   AND NOT EXISTS (SELECT 1 FROM collection_runs done
                    WHERE done.source = r.source AND done.run_id = r.run_id
                      AND done.registered_at IS NOT NULL)
 GROUP BY r.source, r.blocked_code, r.provider_failure_code
 ORDER BY r.source, r.blocked_code, r.provider_failure_code`;

// ── sources ───────────────────────────────────────────────────────────────

export interface SourceQualityRow {
  source_id: string;
  fetch_run_id: number | null;
  succeeded: number | null;
  completed_at: string | null;
}

/**
 * Each source's newest visible fetch run, then its fields by primary key. The
 * run view carries correlated columns, so it is only ever read by id here: an
 * outer join to it would make SQLite build the whole view first.
 */
const sourceQualitySql = (where: string, limit: string): string => `WITH latest AS (
  SELECT s.id AS source_id,
         (SELECT newest.id FROM ${visibleEvidence.fetchRuns} newest
           WHERE newest.source_id = s.id ORDER BY newest.id DESC LIMIT 1) AS fetch_run_id
    FROM ${visibleEvidence.sources} s${where}
)
SELECT latest.source_id, latest.fetch_run_id,
       (SELECT CASE WHEN ${successfulFetchRuns.predicate("f")} THEN 1 ELSE 0 END
          FROM ${visibleEvidence.fetchRuns} f WHERE f.id = latest.fetch_run_id) AS succeeded,
       (SELECT f.completed_at FROM ${visibleEvidence.fetchRuns} f
         WHERE f.id = latest.fetch_run_id) AS completed_at
  FROM latest
 ORDER BY latest.source_id${limit}`;

/** Every visible source with its newest visible fetch run. */
export const SOURCE_QUALITY_SQL = sourceQualitySql(
  "",
  `\n LIMIT ${COLLECTION_QUALITY_ROW_BOUND + 1}`,
);

/** One visible source (`?1`) with its newest visible fetch run; no row when it is not visible. */
export const ONE_SOURCE_QUALITY_SQL = sourceQualitySql("\n   WHERE s.id = ?1", "");

// ── cells ─────────────────────────────────────────────────────────────────

export interface CellQualityRow {
  dataset: string | null;
  /** The parser the cell is about; null for captures no parse job or recorded parse names. */
  parser_name: string | null;
  fetch_unit_key: string | null;
  period_kind: string;
  period: string | null;
  period_state: string | null;
  current_rule: string;
  newest_run_id: number;
  newest_captured_at: string;
  newest_run_succeeded: number;
  /** The newest visible run of the producer that made the newest capture (of its unit, for a unit's cell). */
  latest_producer_run_id: number;
  artifacts: number;
  observations: number;
  unresolved_identities: number;
  identity_missing: number;
  unit_outcome_unknown: number;
  raw_stored: number;
  not_queued: number;
  not_eligible: number;
  published: number;
  pending: number;
  failed: number;
  unpublished: number;
  /** JSON array; `null` entries stand for "none" and are dropped by the caller. */
  failure_codes_json: string;
  unit_failed: number;
  unit_failure_code: string | null;
  incomplete_coverage: number | null;
  coverage_causes_json: string | null;
  unreported_coverage: number;
  current_run_id: number | null;
  current_captured_at: string | null;
}

/**
 * The rule that decides whether `fa`'s capture is current for `parser`: the
 * per-source CTE whose dataset and parser it selects by, a container policy
 * (a `dataset_snapshot_policies` row for the parser and dataset, or the
 * artifact container Mizuho's account list is, matched as
 * `artifactContainerMatch` matches it), or else a published parse of an
 * eligible run. A capture no parser names is placed by its dataset alone.
 */
const CURRENT_RULE = (
  fa: string,
  parser: string,
  hasPolicy = `EXISTS (SELECT 1 FROM snapshot_policies policy
                         WHERE policy.dataset = ${fa}.dataset
                           AND coalesce(${parser}, policy.parser_name) = policy.parser_name)`,
): string => `CASE
           WHEN ${fa}.dataset = 'globalpass-activity'
             AND coalesce(${parser}, 'global-pass-activity') = 'global-pass-activity'
             THEN 'global-pass-month'
           WHEN ${fa}.dataset = 'statement-page'
             AND coalesce(${parser}, 'vpass-statement-page') = 'vpass-statement-page'
             THEN 'vpass-card-month'
           WHEN ${fa}.dataset = 'credit-ledger'
             AND coalesce(${parser}, 'myjcb-credit-ledger') = 'myjcb-credit-ledger'
             THEN 'myjcb-statement-slot'
           WHEN ${fa}.dataset = 'transactions-normalized'
             AND coalesce(${parser}, 'smbc-direct-transactions') = 'smbc-direct-transactions'
             THEN 'smbc-request-key'
           WHEN ${fa}.dataset = 'monthly-transactions'
             AND coalesce(${parser}, 'moneyforward-monthly-transactions') = 'moneyforward-monthly-transactions'
             THEN 'moneyforward-account-month'
           WHEN ${fa}.dataset = 'credit-past-months'
             AND coalesce(${parser}, 'myjcb-credit-past-month-balances') = 'myjcb-credit-past-month-balances'
             THEN 'myjcb-connection'
           WHEN (${fa}.dataset IN ('balance-info', 'smfg-point') OR ${fa}.dataset LIKE 'history-page-%')
             AND ${fa}.source_id = 'v-point'
             AND (${parser} IS NULL OR ${parser} IN ('v-point-balance-info', 'v-point-smfg-point', 'v-point-history-page'))
             THEN 'v-point-complete-run'
           WHEN ${hasPolicy}
             OR EXISTS (SELECT 1 FROM artifact_container_policies container_policy
                         WHERE container_policy.source_id = ${fa}.source_id
                           AND container_policy.artifact_key = ${fa}.artifact_key
                           AND container_policy.fetch_unit_key = ${fa}.fetch_unit_key
                           AND (${fa}.dataset IS NULL OR ${fa}.dataset = container_policy.dataset)
                           AND coalesce(${parser}, container_policy.parser_name) = container_policy.parser_name)
             THEN 'container-snapshot'
           ELSE 'published-eligible'
         END`;

/**
 * The policy test of `CURRENT_RULE` as two sets built once, for the read over
 * every source: the correlated form walks the whole policy list again for
 * each artifact. So does an `IN` whose NULL has to be told from false, and a
 * null dataset or parser makes one; a term of `WHEN` needs no such answer, so
 * the two stand there on their own and not inside another CASE. A null in
 * either side matches nothing, as in the correlated form (the policy table's
 * columns are NOT NULL).
 */
const POLICY_SETS = (fa: string, parser: string): string =>
  `(${parser} IS NULL AND ${fa}.dataset IN (SELECT dataset FROM snapshot_policies))
             OR (${fa}.dataset, ${parser}) IN (SELECT dataset, parser_name FROM snapshot_policies)`;

/** How the dataset names its period, and the period, by the expressions its snapshot CTE partitions on. */
const PERIOD_KIND = (fa: string): string => `CASE ${fa}.dataset
           WHEN 'globalpass-activity' THEN 'activity-month'
           WHEN 'statement-page' THEN 'statement-month'
           WHEN 'credit-ledger' THEN 'statement-slot'
           WHEN 'transactions-normalized' THEN 'request-key'
           WHEN 'monthly-transactions' THEN 'account-month'
           WHEN 'credit-past-months' THEN 'connection'
           ELSE 'latest'
         END`;
const PERIOD = (fa: string): string => `CASE ${fa}.dataset
           WHEN 'globalpass-activity' THEN ${GLOBAL_PASS_MONTH(fa)}
           WHEN 'statement-page' THEN ${VPASS_STATEMENT_MONTH(fa)}
           WHEN 'credit-ledger' THEN ${myjcbStatementSlot(fa)}
           WHEN 'transactions-normalized' THEN ${fa}.artifact_key
           WHEN 'monthly-transactions' THEN ${MONEYFORWARD_MONTH(fa)}
           WHEN 'credit-past-months' THEN ${MYJCB_PAST_MONTHS_CONNECTION(fa)}
         END`;

const CELL_KEY = [
  "dataset",
  "parser_name",
  "fetch_unit_key",
  "period_kind",
  "period",
  "period_state",
  "current_rule",
] as const;

/** The cell key of a read over several sources. */
const STATUS_CELL_KEY = ["source_id", ...CELL_KEY] as const;

/** The cell key columns, qualified by `alias` when one is given. */
const cellColumns = (alias?: string, key: readonly string[] = CELL_KEY): string =>
  key.map((column) => (alias ? `${alias}.${column}` : column)).join(", ");

/** The cell key, as a join condition between two relations carrying it. */
const SAME_CELL = (a: string, b: string, key: readonly string[] = CELL_KEY): string =>
  key.map((column) => `${a}.${column} IS ${b}.${column}`).join(" AND ");

/** The same slot (dataset, unit, period) whatever the parser. */
const SAME_SLOT = (a: string, b: string): string =>
  ["dataset", "fetch_unit_key", "period_kind", "period", "period_state"]
    .map((column) => `${a}.${column} IS ${b}.${column}`)
    .join(" AND ");

/** The currentness rules, over every capture or, for the status view, over the given ones. */
const currentRuleCtes = (containers: string, vpass: string): string => `${containers},
${GLOBAL_PASS_ACTIVITY_SNAPSHOT_CTES},
${vpass},
${MYJCB_LEDGER_SNAPSHOT_CTES},
${SMBC_DIRECT_SNAPSHOT_CTES},
${MONEYFORWARD_SNAPSHOT_CTES},
${ELIGIBLE_VPOINT_RUNS},
${myjcbPastMonthsSnapshotCtes("cq_")}`;

/** The members of `captures` that are in their rule's current set. */
const currentMembersCte = (captures: string): string => `cq_members AS MATERIALIZED (
  SELECT fa.*
    FROM ${captures} fa
   WHERE CASE fa.current_rule
     WHEN 'global-pass-month'
       THEN fa.id IN (SELECT fetch_artifact_id FROM current_global_pass_snapshots)
     WHEN 'vpass-card-month'
       THEN EXISTS (SELECT 1 FROM current_vpass_snapshots snapshot WHERE ${VPASS_SNAPSHOT_MEMBER})
     WHEN 'myjcb-statement-slot'
       THEN ${MYJCB_LEDGER_MEMBER}
     WHEN 'smbc-request-key' THEN ${SMBC_DIRECT_MEMBER}
     WHEN 'moneyforward-account-month' THEN ${MONEYFORWARD_MEMBER}
     WHEN 'myjcb-connection' THEN ${MYJCB_PAST_MONTHS_MEMBER}
       AND EXISTS (
         SELECT 1 FROM parse_runs p
         WHERE p.fetch_artifact_id = fa.id AND p.parser_name = fa.parser_name
           AND ${completeSnapshotCandidates.currentMember}
       )
     WHEN 'v-point-complete-run'
       THEN EXISTS (
         SELECT 1 FROM parse_runs p JOIN ${visibleEvidence.fetchRuns} f ON f.id = fa.fetch_run_id
         WHERE p.fetch_artifact_id = fa.id AND p.parser_name = fa.parser_name
           AND ${activeStateProjection.predicate} AND ${VPOINT_MEMBER}
           AND (p.parser_name = 'v-point-history-page'
             OR ${completeSnapshotCandidates.currentMember})
       )
     ELSE EXISTS (
       SELECT 1 FROM parse_runs p
         JOIN ${visibleEvidence.fetchRuns} f ON f.id = fa.fetch_run_id
        WHERE p.fetch_artifact_id = fa.id AND p.parser_name = fa.parser_name
          AND ${activeStateProjection.predicate}
          AND ${completeSnapshotCandidates.currentMember})
   END
     AND fa.parser_name IS NOT NULL
)`;

/** A visible artifact's parsers are its parse jobs' and its recorded parses'. */
const RECORDED_PARSE = (artifact: string, parser = ""): string => `EXISTS (
           SELECT 1 FROM parse_runs attempt
            WHERE attempt.fetch_artifact_id = ${artifact}.id${parser && ` AND attempt.parser_name = ${parser}`}
              AND ${recordedParses.predicate("attempt")})`;
const PARSE_JOB = (artifact: string, parser = ""): string => `EXISTS (
           SELECT 1 FROM observation_parse_jobs job
            WHERE job.fetch_artifact_id = ${artifact}.id${parser && ` AND job.parser_name = ${parser}`})`;

/** A capture time in milliseconds as the sealed view writes it. */
const CAPTURED_AT = (ms: string): string =>
  `strftime('%Y-%m-%dT%H:%M:%fZ', ${ms} / 1000.0, 'unixepoch')`;

/** The period columns of a cell, which do not depend on the parser. */
const SLOT_KEY = [
  "source_id",
  "dataset",
  "fetch_unit_key",
  "period_kind",
  "period",
  "period_state",
] as const;

/**
 * The status view's artifacts, from `captured`: a FROM that binds `a` to
 * artifacts of the visible runs in `cq_runs`. `cq_captures` then groups them.
 * The same artifacts, periods, parsers and rules as the detail read's
 * `cq_artifacts` to `cq_ordered`, written to cost less per artifact, because
 * long histories pass through here:
 *
 * - a run's visibility is decided once, in `cq_runs`, not per artifact;
 * - an artifact named twice for one parser stays twice: only the newest time
 *   and id of each (cell, run) are kept, so nothing has to be made distinct;
 * - those are grouped, by the run first (an integer, and the order the
 *   artifacts arrive in), where a window would keep and sort every row.
 */
const statusArtifactsCte = (
  name: string,
  captured: string,
  wanted = "",
): string => `${name} AS MATERIALIZED (
  SELECT fa.id, fa.fetch_run_id, fa.source_id, fa.dataset, fa.artifact_key, fa.fetch_unit_key, fa.captured_ms,
         ${PERIOD_KIND("fa")} AS period_kind,
         ${PERIOD("fa")} AS period,
         fa.statement_state AS period_state
    FROM (
      SELECT a.id, a.fetch_run_id, a.source_id, a.dataset, a.artifact_key,
             (SELECT unit.unit_key FROM fetch_units unit WHERE unit.id = a.fetch_unit_id) AS fetch_unit_key,
             coalesce(a.fetched_at_ms, a.recorded_at_ms) AS captured_ms,
             -- Only a credit ledger's period and state are not in its key.
             CASE WHEN a.dataset = 'credit-ledger'
               THEN ${CAPTURED_AT("coalesce(a.fetched_at_ms, a.recorded_at_ms)")} END AS fetched_at,
             m.statement_state, m.period
        ${captured}
        LEFT JOIN observation_artifact_metadata m
          ON m.fetch_artifact_id = a.id AND a.dataset = 'credit-ledger'
    ) fa${wanted}
)`;
const statusCapturesCte = (
  key: readonly string[],
  groups: readonly string[],
): string => `cq_captures AS MATERIALIZED (
  SELECT ${cellColumns("target", key)}, target.fetch_run_id,
         MAX(target.captured_ms) AS captured_ms, MAX(target.id) AS newest_id,
         MAX(EXISTS (SELECT 1 FROM ${publishedParses.relation} pub
                      WHERE pub.fetch_artifact_id = target.id
                        AND pub.parser_name = target.parser_name)) AS published
    FROM (
      SELECT targeted.*, ${CURRENT_RULE("targeted", "targeted.parser_name", POLICY_SETS("targeted", "targeted.parser_name"))} AS current_rule
        FROM (
          SELECT fa.*, job.parser_name
            FROM cq_artifacts fa LEFT JOIN observation_parse_jobs job ON job.fetch_artifact_id = fa.id
           WHERE job.parser_name IS NOT NULL
              OR (fa.dataset IS NOT NULL AND NOT ${RECORDED_PARSE("fa")})
          UNION ALL
          SELECT fa.*, attempt.parser_name
            FROM cq_artifacts fa CROSS JOIN parse_runs attempt ON attempt.fetch_artifact_id = fa.id
           WHERE NOT ${PARSE_JOB("fa", "attempt.parser_name")}
             AND ${recordedParses.predicate("attempt")}
        ) targeted
    ) target
   GROUP BY target.fetch_run_id, ${cellColumns("target", groups)}
)`;

/** The visible runs of the sources in the `value` column of `sources`. */
const visibleRunsCte = (sources: string): string => `cq_runs AS MATERIALIZED (
  SELECT run.id FROM ${sources} wanted
    CROSS JOIN ${visibleEvidence.fetchRuns} run ON run.source_id = wanted.value
)`;

/** The artifacts `fa` of the `cq_captures` row `capture`, in the same slot by `sameSlot`. */
const captureArtifact = (sameSlot: string): string => `fa.fetch_run_id = capture.fetch_run_id
     AND ${sameSlot}
   WHERE ${CURRENT_RULE("fa", "capture.parser_name", POLICY_SETS("fa", "capture.parser_name"))} = capture.current_rule
     AND CASE WHEN capture.parser_name IS NULL
           THEN fa.dataset IS NOT NULL AND NOT ${PARSE_JOB("fa")} AND NOT ${RECORDED_PARSE("fa")}
           ELSE ${PARSE_JOB("fa", "capture.parser_name")} OR ${RECORDED_PARSE("fa", "capture.parser_name")} END`;

/** No publication of `artifact` by `parser`, or by any parser. */
const UNPUBLISHED = (artifact: string, parser = ""): string => `NOT EXISTS (
           SELECT 1 FROM ${publishedParses.relation} pub
            WHERE pub.fetch_artifact_id = ${artifact}${parser && ` AND pub.parser_name = ${parser}`})`;

/** A cell's key in `STATUS_WAITING_CELLS_SQL`: its slot by number, which is cheap to group by. */
const SLOT_CELL_KEY = ["slot", "parser_name", "current_rule"] as const;

/**
 * The unpublished cells of every source in `?1` (a JSON array of distinct
 * source ids), at most `?2` rows, in no order: the cells with a dataset whose
 * newest capture has no publication, each with the artifacts of that capture.
 *
 * It starts from the artifacts that lack a publication (`cq_open`): by any
 * parser, or by one that a job or a recorded parse names. Only their slots can
 * hold an unpublished cell, so the captures of every other slot are not
 * grouped. All of those are published by every parser that names them, so the
 * newest of them is the newest time at which a cell there was published
 * (`cq_published_datasets`), and that is all the view reads of them.
 *
 * What the view needs to know about each cell is asked by
 * `STATUS_CELL_FACTS_SQL` and `STATUS_CURRENT_CAPTURES_SQL`, which take the
 * cells as an argument. SQLite expands a CTE's whole text at every reference,
 * so as further CTEs of this statement they cost more to compile than to run,
 * and D1 compiles a statement on every call.
 */
export const STATUS_WAITING_CELLS_SQL = `WITH ${snapshotPoliciesCte(SNAPSHOT_POLICIES_TABLE, "")}, ${artifactContainerPoliciesCte("")}, ${visibleRunsCte("json_each(?1)")}, cq_open AS MATERIALIZED (
  SELECT a.id, a.source_id, a.dataset
    FROM cq_runs run CROSS JOIN fetch_artifacts a ON a.fetch_run_id = run.id
   WHERE a.dataset IS NOT NULL
     AND (${UNPUBLISHED("a.id")}
       OR a.id IN (SELECT job.fetch_artifact_id FROM observation_parse_jobs job
                    WHERE ${UNPUBLISHED("job.fetch_artifact_id", "job.parser_name")})
       OR a.id IN (SELECT attempt.fetch_artifact_id FROM parse_runs attempt
                    WHERE ${recordedParses.predicate("attempt")}
                      AND ${UNPUBLISHED("attempt.fetch_artifact_id", "attempt.parser_name")}))
), ${statusArtifactsCte(
  "cq_dataset_artifacts",
  `FROM (SELECT DISTINCT source_id, dataset FROM cq_open) opened
        CROSS JOIN fetch_artifacts a
           ON a.source_id = opened.source_id AND a.dataset = opened.dataset
          AND coalesce(a.fetched_at_ms, a.recorded_at_ms) IS NOT NULL
          AND a.fetch_run_id IN (SELECT id FROM cq_runs)`,
)}, cq_slots AS MATERIALIZED (
  SELECT ROW_NUMBER() OVER () AS slot, ${cellColumns(undefined, SLOT_KEY)}
    FROM (SELECT DISTINCT ${cellColumns("fa", SLOT_KEY)}
            FROM cq_open opened CROSS JOIN cq_dataset_artifacts fa ON fa.id = opened.id)
), cq_placed AS MATERIALIZED (
  -- The slot is null when every artifact of it is published.
  SELECT fa.id, fa.fetch_run_id, fa.source_id, fa.dataset, fa.artifact_key, fa.fetch_unit_key,
         fa.captured_ms, slot.slot
    FROM cq_dataset_artifacts fa LEFT JOIN cq_slots slot ON ${SAME_CELL("slot", "fa", SLOT_KEY)}
), cq_artifacts AS (
  SELECT * FROM cq_placed WHERE slot IS NOT NULL
), ${statusCapturesCte(SLOT_CELL_KEY, SLOT_CELL_KEY)}, cq_heads AS MATERIALIZED (
  -- SQLite takes the other columns from the row that holds the MAX.
  SELECT ${cellColumns(undefined, SLOT_CELL_KEY)}, fetch_run_id, captured_ms, newest_id, published,
         SUM(published) > 0 AS ever_published,
         MAX(printf('%015d%015d', captured_ms, newest_id)) AS newest
    FROM cq_captures
   GROUP BY ${cellColumns(undefined, SLOT_CELL_KEY)}
), cq_waiting AS MATERIALIZED (
  SELECT * FROM cq_heads head
   WHERE published = 0
     AND (parser_name IS NOT NULL
          OR NOT EXISTS (SELECT 1 FROM cq_heads parsed
                          WHERE parsed.parser_name IS NOT NULL AND parsed.slot = head.slot
                            AND parsed.captured_ms > head.captured_ms))
), cq_waiting_artifacts AS MATERIALIZED (
  -- The join below indexes what it reads, so it gets these runs' files only.
  SELECT * FROM cq_artifacts WHERE fetch_run_id IN (SELECT fetch_run_id FROM cq_waiting)
), cq_published_datasets AS MATERIALIZED (
  SELECT source_id, dataset, MAX(captured_ms) AS captured_ms
    FROM (SELECT slot.source_id, slot.dataset, head.captured_ms
            FROM cq_heads head JOIN cq_slots slot ON slot.slot = head.slot
           WHERE head.published = 1
          UNION ALL
          SELECT source_id, dataset, captured_ms FROM cq_placed WHERE slot IS NULL)
   GROUP BY source_id, dataset
)
SELECT ${STATUS_CELL_KEY.map((column) => (column === "parser_name" || column === "current_rule" ? `capture.${column}` : `slot.${column}`)).join(", ")},
       capture.fetch_run_id AS newest_run_id, ${CAPTURED_AT("capture.captured_ms")} AS newest_captured_at,
       capture.ever_published, ${CAPTURED_AT("parsed.captured_ms")} AS dataset_published_at,
       json_group_array(fa.id) AS artifact_ids_json
  FROM cq_waiting capture
  CROSS JOIN cq_slots slot ON slot.slot = capture.slot
  LEFT JOIN cq_published_datasets parsed ON parsed.source_id = slot.source_id AND parsed.dataset = slot.dataset
  CROSS JOIN cq_waiting_artifacts fa ON ${captureArtifact("fa.slot = capture.slot")}
 GROUP BY ${cellColumns("capture", SLOT_CELL_KEY)}
 LIMIT ?2`;

/** `?2` of `STATUS_CELL_FACTS_SQL`: the cells, answered by their place in the array. */
const FACT_ARGUMENT = [
  "source_id",
  "dataset",
  "parser_name",
  "fetch_unit_key",
  "newest_run_id",
] as const;

/** The head of `STATUS_CELL_FACTS_SQL`: the artifacts of the given cells' newest captures. */
const STATUS_FACTS_HEAD = `cq_given AS MATERIALIZED (
  -- Once for each cell: the text of one also holds all of its artifact ids.
  SELECT given.key AS cell, ${FACT_ARGUMENT.map((column, index) => `json_extract(given.value, '$[${String(index)}]') AS ${column === "newest_run_id" ? "fetch_run_id" : column}`).join(", ")},
         json_extract(given.value, '$[${String(FACT_ARGUMENT.length)}]') AS artifact_ids
    FROM json_each(?2) given
), cq_newest AS MATERIALIZED (
  SELECT given.*, artifact.value AS id,
         (SELECT stored.sha256 FROM fetch_artifacts stored WHERE stored.id = artifact.value) AS sha256
    FROM cq_given given CROSS JOIN json_each(given.artifact_ids) artifact
), cq_newest_runs AS MATERIALIZED (
  SELECT run.* FROM (SELECT DISTINCT fetch_run_id FROM cq_newest) newest
    CROSS JOIN ${visibleEvidence.fetchRuns} run ON run.id = newest.fetch_run_id
), `;

/**
 * One page of cells of source `?1`, from offset `?2`. A cell is (dataset,
 * parser, fetch unit, period, MyJCB statement state, currentness rule) over
 * the source's visible artifacts that a parser dataset, a parse job or a
 * recorded parse names. Its newest capture is its newest fetch run by capture
 * time; its current capture is the newest fetch run with a member of the
 * current set. A capture no parser names is its own cell, shown only while it
 * is newer than every parsed capture of its slot.
 *
 * `CELL_RESULT_CTES` is the read up to and including `cq_result`, the whole
 * source's cells unpaged; the cell page and the account coverage read
 * (`ACCOUNT_COVERAGE_SQL`, ADR 0088) both select from it, so the two cannot
 * disagree about a cell. Splitting it out left the cell page's text
 * byte-identical (pinned by its digest in the test).
 */
function cellResultCtes(view: "detail" | "status"): string {
  const status = view === "status";
  // The status view is given its cells, of every source, so they are keyed by
  // number and the producers by source as well.
  const key = status ? ["cell"] : CELL_KEY;
  const columns = (alias?: string): string => cellColumns(alias, key);
  const sourceOf = (alias: string): string => (status ? `${alias}.source_id, ` : "");
  const sameSource = (a: string, b: string): string =>
    status ? `${a}.source_id = ${b}.source_id AND ` : "";
  const sourceColumn = status ? "source_id, " : "";
  const fromSource = (relation: string, alias: string): string =>
    status
      ? `FROM json_each(?1) wanted
    CROSS JOIN ${relation} ${alias} ON ${alias}.source_id = wanted.value`
      : `FROM ${relation} ${alias}`;
  // Whether a run succeeded reads its units and artifacts, so the status view
  // asks it once per run and not once per capture of it.
  const newestRuns = status ? "cq_newest_runs" : visibleEvidence.fetchRuns;
  // Status needs no observation, identity or claim counts, and asks for the
  // current captures of its unpublished cells on its own
  // (STATUS_CURRENT_CAPTURES_SQL).
  const detailCtes = `), cq_claims AS (
  SELECT ${cellColumns("n")}, COUNT(*) AS incomplete_coverage,
         json_group_array(DISTINCT claim.failure_cause) AS coverage_causes_json
    FROM cq_newest n
    CROSS JOIN published_parse_runs pub
      ON pub.fetch_artifact_id = n.id AND pub.parser_name = n.parser_name
    CROSS JOIN parse_coverage_claims claim ON claim.parse_run_id = pub.parse_run_id
   WHERE claim.completeness <> 'complete' OR claim.membership_complete <> 1
      OR claim.failure_cause IS NOT NULL
   GROUP BY ${cellColumns("n")}
), cq_publication AS (
  SELECT ${cellColumns("n")},
         SUM((SELECT COUNT(*) FROM transaction_observations o WHERE o.parse_run_id = pub.parse_run_id)
           + (SELECT COUNT(*) FROM balance_observations o WHERE o.parse_run_id = pub.parse_run_id)
           + (SELECT COUNT(*) FROM position_observations o WHERE o.parse_run_id = pub.parse_run_id)
           + (SELECT COUNT(*) FROM valuation_observations o WHERE o.parse_run_id = pub.parse_run_id)) AS observations,
         SUM(CASE WHEN NOT EXISTS (
           SELECT 1 FROM eligible_identity_runs r JOIN identity_run_seals seal ON seal.identity_run_id = r.id
            WHERE r.parse_run_id = pub.parse_run_id
         ) THEN 1 ELSE 0 END) AS identity_missing,
         SUM((SELECT COUNT(*) FROM identity_observations o
           JOIN eligible_identity_runs r ON r.id = o.identity_run_id
           JOIN identity_run_seals seal ON seal.identity_run_id = r.id
           JOIN current_account_mappings mapping ON mapping.source_account_id = o.source_account_id
           WHERE r.parse_run_id = pub.parse_run_id AND mapping.status = 'unresolved'
             AND r.policy_version = (SELECT MAX(newest.policy_version) FROM eligible_identity_runs newest
               JOIN identity_run_seals newest_seal ON newest_seal.identity_run_id = newest.id
               WHERE newest.parse_run_id = pub.parse_run_id))) AS unresolved_identities
    FROM cq_newest n
    JOIN published_parse_runs pub ON pub.fetch_artifact_id = n.id AND pub.parser_name = n.parser_name
   GROUP BY ${cellColumns("n")}
`;
  const detailColumns = `       cur.fetch_run_id AS current_run_id, cur.captured_at AS current_captured_at,
       coalesce(publication.observations, 0) AS observations,
       coalesce(publication.unresolved_identities, 0) AS unresolved_identities,
       coalesce(publication.identity_missing, 0) AS identity_missing,
`;
  const detailJoins = `  LEFT JOIN cq_publication publication ON ${SAME_CELL("publication", "c")}
  LEFT JOIN cq_claims claims ON ${SAME_CELL("claims", "c")}
  LEFT JOIN cq_current cur ON ${SAME_CELL("cur", "c")}
`;
  const detailResult = `${detailCtes}), cq_empty_units AS (
  SELECT u.unit_key, f.id AS fetch_run_id, coalesce(f.completed_at, f.started_at) AS captured_at,
         CASE WHEN ${successfulFetchRuns.predicate("f")} THEN 1 ELSE 0 END AS succeeded,
         report.normalized_outcome AS outcome, report.safe_failure_code AS failure_code,
         ROW_NUMBER() OVER (PARTITION BY u.unit_key
           ORDER BY coalesce(f.completed_at, f.started_at) DESC, f.id DESC) AS choice
    FROM cq_latest_units unit_latest
    CROSS JOIN ${visibleEvidence.fetchRuns} f ON f.id = unit_latest.fetch_run_id
    CROSS JOIN fetch_units u ON u.fetch_run_id = f.id AND u.unit_key = unit_latest.unit_key
    LEFT JOIN fetch_unit_reports report ON report.fetch_unit_id = u.id AND report.report_kind = 'terminal'
   WHERE NOT EXISTS (SELECT 1 FROM ${visibleEvidence.fetchArtifacts} a
                      WHERE a.fetch_run_id = f.id AND a.fetch_unit_key = u.unit_key)
), cq_result AS (
SELECT c.dataset, c.parser_name, c.fetch_unit_key, c.period_kind, c.period, c.period_state,
       c.current_rule, c.newest_run_id, c.newest_captured_at, c.newest_run_succeeded,
       c.latest_producer_run_id, c.artifacts, c.raw_stored, c.not_queued, c.not_eligible,
       c.published, c.pending, c.failed, c.unpublished, c.failure_codes_json,
       c.unit_failed, c.unit_failure_code,
       claims.incomplete_coverage, claims.coverage_causes_json, c.unreported_coverage,
${detailColumns}       c.unit_outcome_unknown
  FROM cq_cells c
${detailJoins} WHERE c.parser_name IS NOT NULL
    OR NOT EXISTS (SELECT 1 FROM cq_cells parsed
                    WHERE parsed.parser_name IS NOT NULL AND ${SAME_SLOT("parsed", "c")}
                      AND parsed.newest_captured_at > c.newest_captured_at)
 UNION ALL
 SELECT NULL, NULL, unit_key, 'latest', NULL, NULL, 'published-eligible',
        fetch_run_id, captured_at, succeeded, fetch_run_id,
        0, 0, 0, 0, 0, 0, 0, 0, '[]',
        CASE WHEN outcome IS NOT NULL AND (outcome <> 'success' OR failure_code IS NOT NULL)
             THEN 1 ELSE 0 END,
        failure_code, 0, '[]', 0, NULL, NULL, 0, 0, 0,
        CASE WHEN outcome IS NULL OR outcome = 'unknown' THEN 1 ELSE 0 END
   FROM cq_empty_units WHERE choice = 1
)`;
  const head = status
    ? STATUS_FACTS_HEAD
    : `${currentRuleCtes(completeSnapshotCandidates.ctes, VPASS_STATEMENT_SNAPSHOT_CTES)},
cq_artifacts AS MATERIALIZED (
  SELECT fa.id, fa.fetch_run_id, fa.source_id, fa.dataset, fa.artifact_key, fa.fetch_unit_key,
         fa.fetched_at, fa.sha256,
         ${PERIOD_KIND("fa")} AS period_kind,
         ${PERIOD("fa")} AS period,
         CASE WHEN fa.dataset = 'credit-ledger' THEN fa.statement_state END AS period_state
    FROM ${visibleEvidence.fetchArtifacts} fa
   WHERE fa.source_id = ?1
     AND (fa.dataset IS NOT NULL
          OR EXISTS (SELECT 1 FROM observation_parse_jobs job WHERE job.fetch_artifact_id = fa.id)
          OR EXISTS (SELECT 1 FROM parse_runs attempt
                      WHERE attempt.fetch_artifact_id = fa.id AND ${recordedParses.predicate("attempt")}))
), cq_parsers AS MATERIALIZED (
  SELECT fa.id AS artifact_id, job.parser_name
    FROM cq_artifacts fa CROSS JOIN observation_parse_jobs job ON job.fetch_artifact_id = fa.id
  UNION
  SELECT fa.id, attempt.parser_name
    FROM cq_artifacts fa CROSS JOIN parse_runs attempt ON attempt.fetch_artifact_id = fa.id
   WHERE ${recordedParses.predicate("attempt")}
), cq_targets AS MATERIALIZED (
  SELECT targeted.*, ${CURRENT_RULE("targeted", "targeted.parser_name")} AS current_rule
    FROM (
      SELECT fa.*, k.parser_name FROM cq_artifacts fa JOIN cq_parsers k ON k.artifact_id = fa.id
      UNION ALL
      SELECT fa.*, NULL FROM cq_artifacts fa
       WHERE NOT EXISTS (SELECT 1 FROM cq_parsers k WHERE k.artifact_id = fa.id)
    ) targeted
), cq_ordered AS MATERIALIZED (
  SELECT fa.*,
         MAX(fa.fetched_at) OVER capture AS run_captured_at,
         MAX(fa.id) OVER capture AS run_newest_id
    FROM cq_targets fa
  WINDOW capture AS (PARTITION BY ${cellColumns()}, fetch_run_id)
), cq_newest AS MATERIALIZED (
  SELECT * FROM (
    SELECT ordered.*, DENSE_RANK() OVER (
             PARTITION BY ${cellColumns()}
             ORDER BY run_captured_at DESC, run_newest_id DESC
           ) AS capture_rank
      FROM cq_ordered ordered
  ) WHERE capture_rank = 1
), ${currentMembersCte("cq_ordered")}, cq_current AS (
  SELECT * FROM (
    SELECT ${cellColumns()}, fetch_run_id, run_captured_at AS captured_at,
           ROW_NUMBER() OVER (
             PARTITION BY ${cellColumns()}
             ORDER BY run_captured_at DESC, run_newest_id DESC
           ) AS current_rank
      FROM (SELECT DISTINCT ${cellColumns()}, fetch_run_id, run_captured_at, run_newest_id
              FROM cq_members)
  ) WHERE current_rank = 1
), `;
  return `WITH ${head}cq_states AS MATERIALIZED (
  SELECT n.id AS artifact_id, n.parser_name,
         CASE
           WHEN EXISTS (SELECT 1 FROM published_parse_runs pub
                         WHERE pub.fetch_artifact_id = n.id AND pub.parser_name = n.parser_name)
             THEN 'published'
           WHEN EXISTS (SELECT 1 FROM observation_parse_jobs job
                         WHERE job.fetch_artifact_id = n.id AND job.parser_name = n.parser_name
                           AND job.status IN ('pending', 'running'))
             THEN 'pending'
           WHEN EXISTS (SELECT 1 FROM observation_parse_jobs job
                         WHERE job.fetch_artifact_id = n.id AND job.parser_name = n.parser_name
                           AND job.status = 'failed'
                           AND coalesce(job.last_error_code, '') <> 'parser_version_retired')
               OR EXISTS (SELECT 1 FROM parse_runs failed
                           WHERE failed.fetch_artifact_id = n.id
                             AND failed.parser_name = n.parser_name AND failed.status = 'error')
             THEN 'failed'
           ELSE 'unpublished'
         END AS state,
         coalesce(
           (SELECT job.last_error_code FROM observation_parse_jobs job
             WHERE job.fetch_artifact_id = n.id AND job.parser_name = n.parser_name
               AND job.status = 'failed'
               AND coalesce(job.last_error_code, '') <> 'parser_version_retired'
             ORDER BY job.created_at_ms DESC, job.parser_version DESC LIMIT 1),
           (SELECT failed.error FROM parse_runs failed
             WHERE failed.fetch_artifact_id = n.id
               AND failed.parser_name = n.parser_name AND failed.status = 'error'
             ORDER BY failed.id DESC LIMIT 1)
         ) AS failure_code
    FROM cq_newest n
   WHERE n.parser_name IS NOT NULL
), cq_latest_units AS MATERIALIZED (
  -- The newest visible run of each producer of the source, and of each unit
  -- it declared: a collector that runs once per card or connection is
  -- compared with its own newest run of that unit, and a unit that failed
  -- with no artifact still counts as captured by that run.
  SELECT ${sourceOf("latest")}latest.tool, unit.unit_key, MAX(latest.id) AS fetch_run_id
    ${fromSource(visibleEvidence.fetchRuns, "latest")}
    LEFT JOIN fetch_units unit ON unit.fetch_run_id = latest.id${status ? "" : "\n   WHERE latest.source_id = ?1"}
   GROUP BY ${sourceOf("latest")}latest.tool, unit.unit_key
), cq_latest_runs AS MATERIALIZED (
  SELECT ${sourceColumn}tool, MAX(fetch_run_id) AS fetch_run_id FROM cq_latest_units GROUP BY ${sourceColumn}tool
), cq_cells AS MATERIALIZED (
  SELECT ${columns("n")}, n.fetch_run_id AS newest_run_id,
${status ? "" : "         MAX(n.run_captured_at) AS newest_captured_at,\n"}         MAX(CASE WHEN ${successfulFetchRuns.predicate("f")} THEN 1 ELSE 0 END) AS newest_run_succeeded,
         MAX(CASE WHEN n.fetch_unit_key IS NULL THEN producer.fetch_run_id
                  ELSE producer_unit.fetch_run_id END) AS latest_producer_run_id,
         COUNT(*) AS artifacts,
         SUM(CASE WHEN ${evidenceExists.predicate("n")} THEN 1 ELSE 0 END) AS raw_stored,
         SUM(CASE WHEN n.parser_name IS NULL
                   AND ${unitParseable.policyPredicate("f", "n")} THEN 1 ELSE 0 END) AS not_queued,
         SUM(CASE WHEN n.parser_name IS NULL
                   AND NOT ${unitParseable.policyPredicate("f", "n")} THEN 1 ELSE 0 END) AS not_eligible,
         SUM(CASE WHEN k.state = 'published' THEN 1 ELSE 0 END) AS published,
         SUM(CASE WHEN k.state = 'published' AND NOT EXISTS (
           SELECT 1 FROM published_parse_runs pub JOIN parse_coverage_claims claim ON claim.parse_run_id = pub.parse_run_id
           WHERE pub.fetch_artifact_id = n.id AND pub.parser_name = n.parser_name
         ) THEN 1 ELSE 0 END) AS unreported_coverage,
         SUM(CASE WHEN k.state = 'pending' THEN 1 ELSE 0 END) AS pending,
         SUM(CASE WHEN k.state = 'failed' THEN 1 ELSE 0 END) AS failed,
         SUM(CASE WHEN k.state = 'unpublished' THEN 1 ELSE 0 END) AS unpublished,
         json_group_array(DISTINCT CASE WHEN k.state = 'failed' THEN k.failure_code END) AS failure_codes_json,
         MAX(CASE WHEN n.fetch_unit_key IS NOT NULL AND coalesce((
           SELECT report.normalized_outcome FROM fetch_units unit
           LEFT JOIN fetch_unit_reports report
             ON report.fetch_unit_id = unit.id AND report.report_kind = 'terminal'
           WHERE unit.fetch_run_id = n.fetch_run_id AND unit.unit_key = n.fetch_unit_key
         ), 'unknown') = 'unknown' THEN 1 ELSE 0 END) AS unit_outcome_unknown,
         MAX(CASE WHEN (SELECT unit.unit_status FROM observation_fetch_artifact_units unit
                         WHERE unit.fetch_artifact_id = n.id) = 'failed' THEN 1 ELSE 0 END) AS unit_failed,
         MAX((SELECT unit.unit_failure_code FROM observation_fetch_artifact_units unit
               WHERE unit.fetch_artifact_id = n.id)) AS unit_failure_code
    FROM cq_newest n
    JOIN ${newestRuns} f ON f.id = n.fetch_run_id
    LEFT JOIN cq_latest_runs producer ON ${sameSource("producer", "f")}producer.tool = f.tool
    LEFT JOIN cq_latest_units producer_unit
      ON ${sameSource("producer_unit", "f")}producer_unit.tool = f.tool AND producer_unit.unit_key = n.fetch_unit_key
    LEFT JOIN cq_states k ON k.artifact_id = n.id AND k.parser_name = n.parser_name
   GROUP BY ${columns("n")}, n.fetch_run_id
${status ? ")" : detailResult}`;
}

const CELL_RESULT_CTES = cellResultCtes("detail");

/** The cells' order, shared by the cell page and the account coverage read. */
const CELL_ORDER = ` ORDER BY dataset, fetch_unit_key, period_kind, period DESC, period_state,
          parser_name, current_rule`;

/** One page of the source's cells (`?1` the source, `?2` the offset), in `CELL_ORDER`. */
export const CELL_QUALITY_SQL = `${CELL_RESULT_CTES}
SELECT * FROM cq_result
${CELL_ORDER}
 LIMIT ${PAGE_LIMIT} OFFSET ?2`;

// ── accounts (ADR 0088) ───────────────────────────────────────────────────

/** More cells than this in one source's account coverage is refused, never cut. */
export const ACCOUNT_COVERAGE_CELL_BOUND = 2_000;

/**
 * Inputs to the status view only: a cell with a dataset whose newest capture
 * has no publication. `dataset_published_at` is when the newest capture of any
 * other cell of its source and dataset was published from, null when none is.
 * It stands in for all of those cells, which the view reads for nothing else.
 */
export type StatusCellRow = { source_id: string; dataset_published_at: string | null } & Omit<
  CellQualityRow,
  | "observations"
  | "unresolved_identities"
  | "identity_missing"
  | "incomplete_coverage"
  | "coverage_causes_json"
>;
/** A cell of `STATUS_WAITING_CELLS_SQL`. */
export type StatusWaitingRow = Pick<
  StatusCellRow,
  (typeof STATUS_CELL_KEY)[number] | "newest_run_id" | "newest_captured_at" | "dataset_published_at"
> & {
  /** 1 when an older capture of the cell has a publication. */
  ever_published: number;
  /** JSON array of the newest capture's artifact ids. */
  artifact_ids_json: string;
};

/**
 * What the status view reads about the newest capture of each cell in `?2`
 * (`statusFactCells`), by the same text as the detail read. `?1` is the JSON
 * array of the sources, whose newest runs tell whether a cell is in them.
 */
export const STATUS_CELL_FACTS_SQL = `${cellResultCtes("status")}
SELECT cell, newest_run_succeeded, latest_producer_run_id, artifacts, raw_stored, not_queued,
       not_eligible, published, unreported_coverage, pending, failed, unpublished,
       failure_codes_json, unit_outcome_unknown, unit_failed, unit_failure_code
  FROM cq_cells`;

export const statusFactCells = (rows: readonly StatusWaitingRow[]): string =>
  JSON.stringify(
    rows.map((row) => [
      ...FACT_ARGUMENT.map((column) => row[column]),
      JSON.parse(row.artifact_ids_json) as number[],
    ]),
  );

/** One cell's facts. A cell has none only when its run is not visible. */
export type StatusFactsRow = { cell: number } & Omit<
  StatusCellRow,
  keyof StatusWaitingRow | "current_run_id" | "current_captured_at"
>;

/**
 * The cells whose current capture the status view has to look up. Every rule
 * counts published captures only, so a cell that never had one has none, and
 * its rule would walk the history to find that.
 */
export const needsCurrentCapture = (row: StatusWaitingRow): boolean => row.ever_published === 1;

/** `?1` of `STATUS_CURRENT_CAPTURES_SQL`: the cells by key, answered by their place in the array. */
export const statusCellKeys = (rows: readonly StatusWaitingRow[]): string =>
  JSON.stringify(rows.map((row) => STATUS_CELL_KEY.map((column) => row[column])));

export interface StatusCurrentCaptureRow {
  /** The cell's index in `?1`. A cell with no current capture has no row. */
  cell: number;
  current_run_id: number;
  current_captured_at: string;
}

/** The sources and datasets of the asked cells, and a capture of them in `relation`. */
const ASKED_DATASET = (relation: string): string =>
  `(${relation}.source_id, ${relation}.dataset) IN (SELECT source_id, dataset FROM cq_asked)`;

/**
 * The current capture of each cell in `?1` (`statusCellKeys`), by the same
 * rules and ranking as the detail read. The cells are an argument and not a
 * CTE of `STATUS_WAITING_CELLS_SQL` because SQLite expands a CTE's whole text at every
 * reference, so narrowing each rule to them cost more to compile than it saved.
 *
 * Every rule counts published captures only, so the others are left out before
 * any rule runs: a cell that was never published, such as a closed card's,
 * would otherwise make its rule walk the whole history to find nothing. A rule
 * that ranks by more than one dataset or unit still sees all it ranks: the
 * container policies get every capture of the cells' datasets, and every
 * capture of their sources that states none (a container may be one).
 */
export const STATUS_CURRENT_CAPTURES_SQL = `WITH cq_asked AS MATERIALIZED (
  SELECT asked.key AS cell, ${STATUS_CELL_KEY.map((column, index) => `json_extract(asked.value, '$[${String(index)}]') AS ${column}`).join(", ")}
    FROM json_each(?1) asked
), ${currentRuleCtes(
  snapshotCtes({
    ...SNAPSHOT_RELATIONS,
    fetchArtifacts: `(SELECT * FROM ${visibleEvidence.fetchArtifacts} asked_fa
     WHERE asked_fa.source_id IN (SELECT source_id FROM cq_asked)
       AND (asked_fa.dataset IS NULL OR ${ASKED_DATASET("asked_fa")}))`,
  }),
  vpassStatementSnapshotCtes(`(SELECT * FROM vpass_statement_slots
           WHERE (source_id, unit_key, statement_month) IN (
             SELECT source_id, fetch_unit_key, period FROM cq_published_captures
              WHERE current_rule = 'vpass-card-month'))`),
)}, ${visibleRunsCte("(SELECT DISTINCT source_id AS value FROM cq_asked)")}, ${statusArtifactsCte(
  "cq_artifacts",
  `FROM (SELECT DISTINCT source_id, dataset FROM cq_asked) asked
        CROSS JOIN fetch_artifacts a
           ON a.source_id = asked.source_id AND a.dataset = asked.dataset
          AND coalesce(a.fetched_at_ms, a.recorded_at_ms) IS NOT NULL
          AND a.fetch_run_id IN (SELECT id FROM cq_runs)`,
  `
   WHERE EXISTS (SELECT 1 FROM cq_asked asked
                  WHERE asked.source_id = fa.source_id AND asked.dataset = fa.dataset
                    AND asked.fetch_unit_key IS fa.fetch_unit_key
                    AND asked.period_kind = ${PERIOD_KIND("fa")}
                    AND asked.period IS ${PERIOD("fa")}
                    AND asked.period_state IS fa.statement_state)`,
)}, ${statusCapturesCte(STATUS_CELL_KEY, [
  // The widest columns that differ most come first.
  ...["period", "fetch_unit_key", "parser_name", "dataset", "source_id"],
  ...["period_kind", "period_state", "current_rule"],
])}, cq_published_captures AS MATERIALIZED (
  SELECT asked.cell, fa.id, fa.fetch_run_id, fa.artifact_key, ${cellColumns("capture", STATUS_CELL_KEY)},
         capture.captured_ms, capture.newest_id
    FROM cq_asked asked
    CROSS JOIN cq_captures capture ON ${SAME_CELL("asked", "capture", STATUS_CELL_KEY)}
    CROSS JOIN cq_artifacts fa ON ${captureArtifact(SAME_CELL("capture", "fa", SLOT_KEY))}
     AND EXISTS (SELECT 1 FROM ${publishedParses.relation} pub
                  WHERE pub.fetch_artifact_id = fa.id AND pub.parser_name = capture.parser_name)
), ${currentMembersCte("cq_published_captures")}
SELECT cell, fetch_run_id AS current_run_id, ${CAPTURED_AT("captured_ms")} AS current_captured_at
  FROM (SELECT cell, fetch_run_id, captured_ms,
               ROW_NUMBER() OVER (PARTITION BY cell ORDER BY captured_ms DESC, newest_id DESC) AS current_rank
          FROM cq_members)
 WHERE current_rank = 1`;

/**
 * `rows` with their facts, and with the current captures answered for `asked`.
 * Two kinds of cell changed since the first statement ran and are left out: one
 * published meanwhile, whose capture is then the dataset's newest published one
 * for its other cells, and one whose run was excluded meanwhile, which has no
 * facts.
 */
export function statusCellRows(
  rows: readonly StatusWaitingRow[],
  facts: readonly StatusFactsRow[],
  asked: readonly StatusWaitingRow[],
  answers: readonly StatusCurrentCaptureRow[],
): StatusCellRow[] {
  const current = new Map(answers.map((answer) => [asked[answer.cell], answer]));
  const dataset = (row: StatusWaitingRow): string => JSON.stringify([row.source_id, row.dataset]);
  // The timestamps have one fixed-width UTC form, so text order is time order.
  const published = new Map<string, string>();
  for (const fact of facts) {
    const row = rows[fact.cell]!;
    if (fact.published > 0 && row.newest_captured_at > (published.get(dataset(row)) ?? ""))
      published.set(dataset(row), row.newest_captured_at);
  }
  return facts.flatMap(({ cell, ...fact }) => {
    if (fact.published > 0) return [];
    const row = rows[cell]!;
    const { ever_published: _looked, artifact_ids_json: _artifacts, ...waiting } = row;
    const meanwhile = published.get(dataset(row)) ?? null;
    return {
      ...waiting,
      dataset_published_at:
        meanwhile !== null && meanwhile > (row.dataset_published_at ?? "")
          ? meanwhile
          : row.dataset_published_at,
      ...fact,
      current_run_id: current.get(row)?.current_run_id ?? null,
      current_captured_at: current.get(row)?.current_captured_at ?? null,
    };
  });
}

export interface AccountCoverageRow extends CellQualityRow {
  /**
   * JSON array of `[capture, account_id, account_label, mapping_status, kind,
   * observations]`, one per account mapping status and observation kind that
   * the cell's `newest` or `current` capture names; `[]` when neither names
   * any account.
   */
  accounts_json: string;
}

/**
 * Every cell of source `?1`, unpaged and in the cell page's order (the
 * caller refuses more than `ACCOUNT_COVERAGE_CELL_BOUND`), each with the
 * accounts its captures name. A capture's accounts are read the way the
 * cell's `unresolved_identities` count reads them: the published parses of
 * the capture's artifacts, the newest sealed eligible identity run of each,
 * its identity observations, and each observation's current account
 * mapping. The newest capture is the cell's `cq_newest` artifacts; the
 * current capture is its `cq_members` artifacts of the run `cq_current`
 * chose. Nothing is inferred from a unit key: a cell neither capture's
 * observations name carries no account.
 */
export const ACCOUNT_COVERAGE_SQL = `${CELL_RESULT_CTES}, ca_captures AS MATERIALIZED (
  SELECT ${cellColumns("n")}, 'newest' AS capture, n.id AS artifact_id
    FROM cq_newest n
   WHERE n.parser_name IS NOT NULL
  UNION ALL
  SELECT ${cellColumns("m")}, 'current', m.id
    FROM cq_current cur
    CROSS JOIN cq_members m ON m.fetch_run_id = cur.fetch_run_id AND ${SAME_CELL("m", "cur")}
), ca_named AS MATERIALIZED (
  SELECT ${cellColumns("c")}, c.capture, mapping.account_id, account.label AS account_label,
         mapping.status AS mapping_status, o.kind, COUNT(*) AS observations
    FROM ca_captures c
    CROSS JOIN published_parse_runs pub
      ON pub.fetch_artifact_id = c.artifact_id AND pub.parser_name = c.parser_name
    CROSS JOIN eligible_identity_runs r ON r.parse_run_id = pub.parse_run_id
    CROSS JOIN identity_run_seals seal ON seal.identity_run_id = r.id
    CROSS JOIN identity_observations o ON o.identity_run_id = r.id
    CROSS JOIN current_account_mappings mapping ON mapping.source_account_id = o.source_account_id
    CROSS JOIN accounts account ON account.id = mapping.account_id
   WHERE r.policy_version = (SELECT MAX(newest.policy_version) FROM eligible_identity_runs newest
           JOIN identity_run_seals newest_seal ON newest_seal.identity_run_id = newest.id
           WHERE newest.parse_run_id = pub.parse_run_id)
   GROUP BY ${cellColumns("c")}, c.capture, mapping.account_id, account.label, mapping.status, o.kind
), ca_cells AS MATERIALIZED (
  SELECT ${cellColumns()},
         json_group_array(json_array(capture, account_id, account_label, mapping_status, kind,
                                     observations)) AS accounts_json
    FROM ca_named
   GROUP BY ${cellColumns()}
)
SELECT * FROM (
  SELECT cell_result.*, coalesce(named.accounts_json, '[]') AS accounts_json
    FROM cq_result cell_result
    LEFT JOIN ca_cells named ON ${SAME_CELL("named", "cell_result")}
)
${CELL_ORDER}
 LIMIT ${ACCOUNT_COVERAGE_CELL_BOUND + 1}`;

// ── status (ADR 0045, amendment 2026-11-19) ──────────────────────────────

/**
 * Receipts the status view reads per job: the newest this many, plus one that
 * only says older ones exist (`failuresSinceSuccess` answers `"100+"` then).
 */
export const STATUS_OCCURRENCE_WINDOW = 100;
/** Visible fetch runs the status view reads per source to see a recovery. */
export const STATUS_RUN_WINDOW = 100;

export interface StatusOccurrenceRow {
  schedule_id: string;
  nominal_at: string;
  started_at: string;
  finished_at: string | null;
  status: string;
  failure_code: string | null;
}

/**
 * The newest STATUS_OCCURRENCE_WINDOW + 1 receipts of each job in `?1` (a
 * JSON array of job ids), newest first per job; a job with fewer has all of
 * them. The window's edge is found by an OFFSET on UNIQUE(schedule_id,
 * nominal_at) and the window is a range of that index, so the cost is per
 * job and window, never per receipt the job holds.
 */
export const STATUS_OCCURRENCES_SQL = `SELECT o.schedule_id, o.nominal_at, o.started_at, o.finished_at, o.status, o.failure_code
  FROM json_each(?1) wanted
  CROSS JOIN collection_schedule_occurrences o ON o.schedule_id = wanted.value
 WHERE o.nominal_at >= coalesce((SELECT edge.nominal_at FROM collection_schedule_occurrences edge
                                  WHERE edge.schedule_id = wanted.value
                                  ORDER BY edge.nominal_at DESC
                                  LIMIT 1 OFFSET ${STATUS_OCCURRENCE_WINDOW}), '')
 ORDER BY o.schedule_id, o.nominal_at DESC`;

export interface StatusRunRow {
  source_id: string;
  id: number;
  /**
   * 1 when the run is a successful fetch run (`successfulFetchRuns`), the
   * predicate the summary's V Point recovery reads. Whether a parse of it is
   * published yet is the Processor's later stage, which the view's
   * `notPublishing` reports apart.
   */
  succeeded: number;
  completed_at: string | null;
}

/**
 * The newest STATUS_RUN_WINDOW visible fetch runs of each CORE source in `?1`
 * (a JSON array), newest first per source, through `idx_fetch_runs_source`:
 * whether each succeeded and when it completed.
 */
export const STATUS_RUNS_SQL = `SELECT f.source_id, f.id,
       CASE WHEN ${successfulFetchRuns.predicate("f")} THEN 1 ELSE 0 END AS succeeded,
       f.completed_at
  FROM json_each(?1) wanted
  CROSS JOIN ${visibleEvidence.fetchRuns} f ON f.source_id = wanted.value
 WHERE f.id >= coalesce((SELECT edge.id FROM ${visibleEvidence.fetchRuns} edge
                          WHERE edge.source_id = wanted.value
                          ORDER BY edge.id DESC
                          LIMIT 1 OFFSET ${STATUS_RUN_WINDOW - 1}), 0)
 ORDER BY f.source_id, f.id DESC`;

/** One usage check of a source, or of one scope of it (`usage_check_state`, ADR 0152). */
export interface UsageCheckRow {
  source_id: string;
  check_name: string;
  scope: string;
  answer: "unused" | "in_use" | "unreadable";
  answered_at: string;
  /** The newest answer that is not `unreadable`, when there ever was one. */
  conclusive_answer: "unused" | "in_use" | null;
  conclusive_at: string | null;
}

/** The held answers of each CORE source in `?1` (a JSON array), a handful per source. */
export const USAGE_CHECKS_SQL = `SELECT state.source_id, state.check_name, state.scope, state.answer,
       state.answered_at, state.conclusive_answer, state.conclusive_at
  FROM json_each(?1) wanted
  CROSS JOIN usage_check_state state ON state.source_id = wanted.value
 ORDER BY state.source_id, state.check_name, state.scope`;

/** The parser whose rows are an aggregator's own view of its links (ADR 0132). */
export const LINK_STATUS_PARSER = "moneyforward-link-status";

/** One indexed link. An empty published index still supplies its capture time. */
export interface ProviderLinkRow {
  ordinal: number | null;
  link_state: string | null;
  reason: string | null;
  provider_last_fetched_at: string | null;
  provider_failed_at: string | null;
  /** When the accounts index the row was read from was captured. */
  captured_at: string;
  /** The same run's `account-detail-NN.html` v2 unit key, or null (unattributed). */
  unit_key: string | null;
  /** Provider named by agreement of eligible reviews, never an account mapping. */
  related_source_id: string | null;
  /** Every currently eligible chain confirms this provider connection. */
  connection_confirmed: number | null;
}

/**
 * The links of the newest accounts index with a published link-status parse,
 * each with its v2 unit key and what its current connection reviews agree on
 * (`review`: the provider named, and whether every chain confirms it):
 * `PROVIDER_LINKS_SQL` below says what each part keeps out. Shared with
 * `INSTITUTION_TOTALS_SQL` (./institution-totals.ts), so both reads attribute
 * a link by one rule.
 */
export const PROVIDER_LINK_CTES = `newest AS (
  -- The source's accounts indexes only, through
  -- idx_fetch_artifacts_source_dataset_time (the index is a provider
  -- response, ARTIFACT_DATASETS), of visible runs, as the
  -- observation_fetch_artifacts view admits them.
  SELECT a.fetch_run_id, pub.parse_run_id,
         strftime('%Y-%m-%dT%H:%M:%fZ', coalesce(a.fetched_at_ms, a.recorded_at_ms) / 1000.0,
                  'unixepoch') AS fetched_at
    FROM fetch_artifacts a
    JOIN ${visibleEvidence.fetchRuns} r ON r.id = a.fetch_run_id
    JOIN published_parse_runs pub
      ON pub.fetch_artifact_id = a.id AND pub.parser_name = '${LINK_STATUS_PARSER}'
   WHERE a.source_id = ?1 AND a.artifact_role = 'provider_response'
     AND a.dataset = 'accounts-index'
   ORDER BY coalesce(a.fetched_at_ms, a.recorded_at_ms) DESC, a.id DESC
   LIMIT 1
), links AS MATERIALIZED (
SELECT l.ordinal, l.link_state, l.reason, l.provider_last_fetched_at, l.provider_failed_at,
       newest.fetched_at AS captured_at,
       (SELECT CASE WHEN COUNT(DISTINCT d.fetch_unit_key) = 1 THEN MAX(d.fetch_unit_key) END
          FROM ${visibleEvidence.fetchArtifacts} d
         WHERE d.fetch_run_id = newest.fetch_run_id
           AND d.artifact_key = printf('account-detail-%02d.html', l.ordinal)
           AND d.dataset = 'account-detail'
           AND length(d.fetch_unit_key) = 88
           AND substr(d.fetch_unit_key,1,24) = 'moneyforward-account-v2-'
           AND substr(d.fetch_unit_key,25) NOT GLOB '*[^a-f0-9]*') AS unit_key
  FROM newest
  LEFT JOIN aggregator_link_status_observations l
    ON l.parse_run_id = newest.parse_run_id
), reviewed AS MATERIALIZED (
SELECT l.*,
       -- Import routes may change while a stable connection keeps the same
       -- review chains. Every current chain must still name the same provider.
       (SELECT CASE WHEN COUNT(*) = COUNT(c.related_source_id)
                          AND COUNT(DISTINCT c.related_source_id) = 1
                          AND MIN(c.evidence_eligible) = 1
                     THEN json_array(MIN(c.related_source_id), MIN(c.status = 'confirmed')) END
          FROM current_account_connection_reviews c
         WHERE c.connection_key = l.unit_key) AS review
  FROM links l
)`;

/**
 * All links in the newest accounts index of CORE source
 * `?1` with a published `moneyforward-link-status` parse (ADR 0132). A row
 * names its fetch unit only through the same fetch run's
 * `account-detail-NN.html`, NN its ordinal, and only when that unit is a
 * `moneyforward-account-v2-` identity: a run that kept positional units, a
 * missing detail page or two candidates leave it null, and no older run's
 * page is ever used. A source with no such parse has no rows; one whose
 * newest read index has no links has a single empty row with its capture time.
 */
export const PROVIDER_LINKS_SQL = `WITH ${PROVIDER_LINK_CTES}
SELECT ordinal, link_state, reason, provider_last_fetched_at, provider_failed_at,
       captured_at, unit_key, json_extract(review, '$[0]') AS related_source_id,
       json_extract(review, '$[1]') AS connection_confirmed
  FROM reviewed
 ORDER BY ordinal`;
