// SQL text of every read, composed from the named concepts. Each function
// returns finished SQL plus bound arguments. Reading this file top to bottom
// answers "which view does this query read, and when is the filter applied".
//
// Filter/grouping order, per query:
//   listTransactions   pick the current captures (of the asked source), rank duplicates
//                      within (source, account, parser, external id) over all their rows,
//                      keep rank 1, THEN filter by the rest, order, page.
//   listLatestBalances rank witnesses within (source, parser family, unit, account,
//                      metric, instrument) over the whole active set, keep rank 1,
//                      THEN filter, order, page. Callers group again on the page.
//   listBalanceHistory no grouping; filter, order, page over visible parse results.
//   listPositions      no grouping; filter, order, page over the active set, then
//                      match valuations for the first 500 positions of that page.
//   listArtifacts      no grouping; id cursor and source filter inside the query.

import {
  activeStateProjection,
  completeSnapshotCandidates,
  OBSERVATION_TABLES,
  type ObservationKind,
  type ObservationTable,
  publishedParses,
  successfulFetchRuns,
  unitParseable,
  unitScopedDataset,
  unitSucceeded,
  visibleEvidence,
} from "./concepts";
import {
  CALENDAR_DATED_AS_OF,
  cardStatementTotalSql,
  suicaBalanceSql,
  type CollectionScope,
  GLOBAL_PASS_NOTICE_LIMIT,
  type MeasureView,
  ORDER_KEYS,
  PAGE_LIMIT,
  type PageLimit,
  type PageSql,
  pagedCollection,
  periodMeasureSql,
  RESULT_BOUND,
  scopePredicates,
  statementMonthTotalSql,
} from "./scope";
import {
  ELIGIBLE_VPOINT_RUNS,
  MONEYFORWARD_SNAPSHOT_CTES,
  myjcbPastMonthsSnapshotCtes,
  PUBLISHED_CAPTURES,
  publishedCapturesFrom,
  SMBC_DIRECT_SNAPSHOT_CTES,
  UNIT_CAPTURE_CTES,
  UNIT_CAPTURE_MEMBER,
  UNIT_CAPTURE_PARSER_LIST,
} from "./current-captures";
import {
  MEMO_CURRENT_SNAPSHOT,
  MEMO_MYJCB_PAST_MONTHS_CTES,
  MEMO_SNAPSHOT_CTES,
  MEMO_VPOINT_RUNS_CTES,
  memoBalanceChain,
  memoPositionChain,
} from "./snapshot-memo";

const ACTIVE = activeStateProjection.predicate;
const SNAPSHOT_CTES = completeSnapshotCandidates.ctes;
const CURRENT_SNAPSHOT = completeSnapshotCandidates.currentMember;

/**
 * Where a latest-state read takes the current snapshot set from: `inline`
 * computes it in the statement (the shipped selections, every caller but the
 * Processor's scheduled lanes); `memo` joins the members the Processor stored
 * for the current snapshot-input revision (snapshot-memo.ts, ADR 0129). The
 * two texts differ only in those CTEs and the membership predicate.
 */
export type SnapshotSource = "inline" | "memo";

interface SnapshotSelectionText {
  /** Defines `snapshot_policies`, `artifact_container_policies` and the current containers. */
  ctes: string;
  /** Whether parse `p` of artifact `fa` belongs to the current snapshot of its container. */
  currentMember: string;
  /** Defines `current_myjcb_snapshots(fetch_artifact_id)`. */
  myjcbPastMonths: string;
  /** Defines `current_vpoint_runs(fetch_run_id)`. */
  vpointRuns: string;
  /**
   * The observation chain (`p`, `fa`, `f`) and any CTE it needs (with its
   * leading comma). The memo's starts from the rows that can be current;
   * `governed` names the parsers the read admits only through a member.
   */
  chain(
    table: "balance_observations" | "position_observations",
    alias: string,
    governed: readonly string[],
  ): { cte: string; from: string };
}

export const SNAPSHOT_SELECTION_TEXT: Readonly<Record<SnapshotSource, SnapshotSelectionText>> = {
  inline: {
    ctes: SNAPSHOT_CTES,
    currentMember: CURRENT_SNAPSHOT,
    myjcbPastMonths: myjcbPastMonthsSnapshotCtes(),
    vpointRuns: ELIGIBLE_VPOINT_RUNS,
    chain: (table, alias) => ({
      cte: "",
      from: activeStateProjection.observationChain(table, alias),
    }),
  },
  memo: {
    ctes: MEMO_SNAPSHOT_CTES,
    currentMember: MEMO_CURRENT_SNAPSHOT,
    myjcbPastMonths: MEMO_MYJCB_PAST_MONTHS_CTES,
    vpointRuns: MEMO_VPOINT_RUNS_CTES,
    chain: (table, alias, governed) => {
      const { cte, from } =
        table === "balance_observations"
          ? memoBalanceChain(alias, governed)
          : memoPositionChain(alias);
      return { cte: `, ${cte}`, from };
    },
  },
};

/** The parsers the latest-balance read admits only through a member (its own filters below). */
const BALANCE_MEMBER_PARSERS = [
  "myjcb-credit-past-month-balances",
  "v-point-balance-info",
  "v-point-smfg-point",
] as const;

/** Counted under their contract names; each name reads its visible relation. */
export const COUNTED_RELATIONS: readonly (readonly [string, string])[] = [
  ["sources", visibleEvidence.sources],
  ["fetch_runs", visibleEvidence.fetchRuns],
  ["raw_objects", visibleEvidence.rawObjects],
  ["fetch_artifacts", visibleEvidence.fetchArtifacts],
  ["parse_runs", visibleEvidence.parseRuns],
  ["transaction_observations", visibleEvidence.observations("transaction_observations")],
  ["balance_observations", visibleEvidence.observations("balance_observations")],
  ["position_observations", visibleEvidence.observations("position_observations")],
  ["valuation_observations", visibleEvidence.observations("valuation_observations")],
];

export const countSql = (relation: string): string => `SELECT COUNT(*) AS n FROM ${relation}`;

export const OVERVIEW_SOURCES_SQL = `SELECT s.id, s.provider, s.ingestion,
       COUNT(a.id) AS artifact_count
  FROM ${visibleEvidence.sources} s
  LEFT JOIN ${visibleEvidence.fetchArtifacts} a ON a.source_id = s.id
  GROUP BY s.id, s.provider, s.ingestion
  ORDER BY s.id`;

/** The ids of `OVERVIEW_SOURCES_SQL` in its order, without reading an artifact. */
export const SOURCE_IDS_SQL = `SELECT s.id FROM ${visibleEvidence.sources} s ORDER BY s.id`;

export const OVERVIEW_FETCH_RUNS_SQL = `SELECT id, source_id, tool, external_run_id, status, started_at, completed_at
  FROM ${visibleEvidence.fetchRuns} ORDER BY id DESC LIMIT ${PAGE_LIMIT}`;

/**
 * Visible fetch runs per listed source, counted over each source's whole
 * history: the `coverage` intent's `collectionRunCount`. `?1` is a JSON array
 * of source ids, applied before anything is counted, so a run of a source
 * outside the list is never read and cannot move a listed source's count.
 * That is the difference from `OVERVIEW_FETCH_RUNS_SQL`, the operator
 * overview's newest-runs window, which is taken across every source before a
 * caller could filter it. One row per listed source that has a visible run,
 * reached through `idx_fetch_runs_source (source_id, id DESC)`.
 */
export const SOURCE_FETCH_RUN_COUNTS_SQL = `SELECT f.source_id, COUNT(*) AS run_count
  FROM ${visibleEvidence.fetchRuns} f
 WHERE f.source_id IN (SELECT value FROM json_each(?1))
 GROUP BY f.source_id
 ORDER BY f.source_id`;

/** `sourceParseRuns`: the overview's parse-run window over the listed sources only. */
export const SOURCE_PARSE_RUNS_SQL = `SELECT p.id, p.parser_name, p.parser_version
  FROM ${visibleEvidence.parseRuns} p
  JOIN observation_fetch_artifacts a ON a.id = p.fetch_artifact_id
 WHERE a.source_id IN (SELECT value FROM json_each(?1))
 ORDER BY p.id DESC LIMIT ${PAGE_LIMIT}`;

/**
 * The columns of a `dataset_snapshot_policies` row the current lists read
 * (the snapshot CTEs and the unit eligibility scope), as one JSON array per
 * row. The table is operational state an operator may update in place
 * (docs/parser-coverage.md), so the rows themselves are the mark.
 */
const SNAPSHOT_POLICY_ROW = `json_array(source_id, parser_name, dataset, policy_id,
    required_parser_version, replaces_previous_on_complete_empty, unit_scope, snapshot_selection)`;

/**
 * `publicationMarks` over every source: the newest publication event, the
 * number of runs excluded from financial views, and the dataset snapshot and
 * eligibility policies. The first two tables are append-only (migrations 0026
 * and 0003), so each mark moves with every pointer change and every
 * exclusion, including the ones that record no newer parse run; the policy
 * rows move with every update of the policy columns the lists read.
 */
export const PUBLICATION_MARKS_SQL = `SELECT
  (SELECT coalesce(max(id), 0) FROM publication_events) AS publication_event,
  (SELECT count(*) FROM fetch_run_annotations
    WHERE annotation_kind = 'exclude_from_financial_views') AS exclusions,
  (SELECT json_group_array(${SNAPSHOT_POLICY_ROW})
     FROM dataset_snapshot_policies) AS snapshot_policies`;

/**
 * `publicationMarks` over the listed sources only: no other source's change
 * moves them. A policy row counts for the source it names (`source_id`).
 */
export const SOURCE_PUBLICATION_MARKS_SQL = `SELECT
  (SELECT coalesce(max(e.id), 0) FROM publication_events e
    JOIN fetch_artifacts a ON a.id = e.fetch_artifact_id
   WHERE a.source_id IN (SELECT value FROM json_each(?1))) AS publication_event,
  (SELECT count(*) FROM fetch_run_annotations n
    JOIN fetch_runs r ON r.id = n.fetch_run_id
   WHERE n.annotation_kind = 'exclude_from_financial_views'
     AND r.source_id IN (SELECT value FROM json_each(?1))) AS exclusions,
  (SELECT json_group_array(${SNAPSHOT_POLICY_ROW})
     FROM dataset_snapshot_policies
    WHERE source_id IN (SELECT value FROM json_each(?1))) AS snapshot_policies`;

export const OVERVIEW_PARSE_RUNS_SQL = `SELECT id, fetch_artifact_id, parser_name, parser_version, parsed_at, status,
       error, warnings_json, superseded_by_parse_run_id
  FROM ${visibleEvidence.parseRuns} ORDER BY id DESC LIMIT ${PAGE_LIMIT}`;

/**
 * D13 partial-update signal: fetch runs that did NOT succeed as a whole, on a
 * dataset whose policy row names the `unit` scope, where at least one unit was
 * nevertheless parseable. One row per (source, dataset, run) with how many
 * units this run refreshed and how many it left on their previous evidence.
 *
 * This is what stops a partial run from being presented as a complete refresh
 * of a dataset: the reader can say "some units updated" and name the counts.
 * Identifiers and counts only — no unit keys, amounts or failure text, since
 * a unit key is a provider-owned card/connection label. The list is empty for
 * every dataset on the seeded `run` scope, so the response shape of every
 * existing dataset is unchanged.
 */
export const UNIT_UPDATES_SQL = `SELECT fa.source_id, fa.dataset, fa.fetch_run_id,
       MAX(fa.fetched_at) AS fetched_at,
       COUNT(DISTINCT CASE WHEN au.unit_status = 'success' THEN fa.fetch_unit_key END) AS updated_units,
       COUNT(DISTINCT CASE WHEN au.unit_status <> 'success' THEN fa.fetch_unit_key END) AS stale_units
  FROM ${visibleEvidence.fetchArtifacts} fa
  JOIN ${visibleEvidence.fetchRuns} f ON f.id = fa.fetch_run_id
  JOIN ${unitSucceeded.relation} au ON au.fetch_artifact_id = fa.id
 WHERE NOT (${successfulFetchRuns.predicate("f")})
   AND ${unitScopedDataset.predicate("fa")}
 GROUP BY fa.source_id, fa.dataset, fa.fetch_run_id
HAVING updated_units > 0
 ORDER BY fa.fetch_run_id DESC LIMIT ${PAGE_LIMIT}`;

/** Confirms the sealed read view is reachable before health is reported. */
export const VISIBLE_EVIDENCE_PROBE_SQL = `SELECT id FROM ${visibleEvidence.fetchArtifacts} LIMIT 1`;

/**
 * Registered parse jobs still pending, running, or failed. A failure counts
 * only until a newer published parse of the same parser repairs it; retired
 * parser versions are operational noise, not backlog. This "repaired" test is
 * a health notion about jobs and reads the job table and parse runs directly;
 * it is not a visibility rule.
 */
export const PARSING_HEALTH_SQL = `SELECT j.status, count(*) AS count FROM observation_parse_jobs j
      WHERE j.status IN ('pending','running','failed')
        AND coalesce(j.last_error_code, '') <> 'parser_version_retired'
        AND (j.status <> 'failed' OR NOT EXISTS (
          SELECT 1 FROM published_parse_runs published
          JOIN parse_runs success ON success.id = published.parse_run_id
          WHERE published.fetch_artifact_id = j.fetch_artifact_id
            AND published.parser_name = j.parser_name
            AND success.parsed_at > coalesce((
              SELECT max(failed.parsed_at) FROM parse_runs failed
              WHERE failed.fetch_artifact_id = j.fetch_artifact_id
                AND failed.parser_name = j.parser_name
                AND failed.parser_version = j.parser_version AND failed.status = 'error'
            ), '')
        )) GROUP BY j.status`;

/** The `YYYYMM` statement month of a Vpass statement-page artifact key. */
const VPASS_STATEMENT_MONTH = (artifact: string): string =>
  `CASE WHEN substr(${artifact}.artifact_key, 1, 7) = 'months/'
                   THEN substr(${artifact}.artifact_key, 8, 6)
                   ELSE substr(${artifact}.artifact_key, 23, 6)
                 END`;

// ── Card snapshot currentness ────────────────────────────────────────────
//
// Which card-usage capture is current is defined here once. The Transactions
// page (currentTransactionsSql below) and the current card usage read
// (card-usage.ts) compose these same CTEs, so the two can never disagree on
// which Vpass or MyJCB rows are the latest complete capture.

/** `value` with full-width digits as ASCII and every space removed, in SQL. */
const asciiCompact = (value: string): string =>
  [..."０１２３４５６７８９"].reduce(
    (text, digit, index) => `replace(${text}, '${digit}', '${index}')`,
    `replace(replace(${value}, ' ', ''), '　', '')`,
  );

/**
 * The payment month `YYYY-MM` a MyJCB credit-ledger capture shows, from its
 * `period` and `fetched_at` (SQL expressions), or NULL when the period does not
 * place one:
 *
 * - an absolute period in a shape `statementPeriod` reads
 *   (packages/domain/src/card-purchase.ts): the collector's `YYYY-MM` (the
 *   month a confirmed page names), and the past-months API's `YYYYMM` and
 *   `YYYY年M月お支払い分`, full-width digits and spaces allowed;
 * - `detailMonth-0` and `detailMonth-1` resolved from the capture's
 *   `fetched_at` by relative-statement-period-v1, the rule
 *   `resolveRelativePeriod` states (packages/domain/src/relative-period.ts):
 *   with d the capture's civil date in Asia/Tokyo, P0 is the month of d plus
 *   1 on days 1–15 and plus 2 from the 16th, and `detailMonth-N` is P0 − N.
 *   card-usage.test.ts checks this text against the domain rule;
 * - every other label, `detailMonth-2` and beyond included, is NULL.
 *
 * The stored label is never rewritten; this is a reading of it. Every GLOB
 * pattern stays within D1's 50-byte limit (SQLITE_MAX_LIKE_PATTERN_LENGTH), so
 * the shapes are checked piece by piece.
 */
export function myjcbStatementMonth(period: string, fetchedAt: string): string {
  const label = asciiCompact(period);
  const tokyo = `datetime(${fetchedAt}, '+9 hours')`;
  const year = `substr(${label}, 1, 4) GLOB '[0-9][0-9][0-9][0-9]'`;
  const twoDigits = (start: number) =>
    `substr(${label}, ${start}, 2) GLOB '[0-9][0-9]' AND substr(${label}, ${start}, 2) BETWEEN '01' AND '12'`;
  const japanese = `${year} AND substr(${label}, 5, 1) = '年'`;
  return `CASE
             WHEN length(${label}) = 7 AND ${year} AND substr(${label}, 5, 1) = '-'
               AND ${twoDigits(6)}
               THEN ${label}
             WHEN length(${label}) = 6 AND ${year} AND ${twoDigits(5)}
               THEN substr(${label}, 1, 4) || '-' || substr(${label}, 5, 2)
             WHEN ${japanese} AND substr(${label}, 6, 1) GLOB '[1-9]'
               AND substr(${label}, 7) IN ('月', '月お支払い分')
               THEN substr(${label}, 1, 4) || '-0' || substr(${label}, 6, 1)
             WHEN ${japanese} AND ${twoDigits(6)}
               AND substr(${label}, 8) IN ('月', '月お支払い分')
               THEN substr(${label}, 1, 4) || '-' || substr(${label}, 6, 2)
             WHEN ${period} IN ('detailMonth-0', 'detailMonth-1') AND ${tokyo} IS NOT NULL
               THEN strftime('%Y-%m', ${tokyo}, 'start of month', printf('%+d months',
                 CASE WHEN CAST(strftime('%d', ${tokyo}) AS INTEGER) <= 15 THEN 1 ELSE 2 END
                 - CAST(substr(${period}, 13) AS INTEGER)))
           END`;
}

/**
 * The snapshot slot of a MyJCB credit-ledger capture `fa` within its
 * connection and statement state: the statement it shows, whatever position it
 * was captured at. That is the payment month (`myjcbStatementMonth`), so a
 * statement captured at position 1 and later at position 2 is one slot and its
 * newest capture is current, never both; and two pending statements, position
 * 0 and position 1 while the newest closed cycle is not yet confirmed, are two
 * slots, both current (docs/adr/0016-myjcb-pending-statement-slots.md). A
 * relative label no rule places (`detailMonth-2` and beyond) is NULL: it names
 * a position, not a statement, and a position shows a different statement
 * every month, so such a capture is never current. The collector records a
 * confirmed page by the month the page names (docs/sources/myjcb.md, 明細の月);
 * only captures from before it did carry such a label, and no unconfirmed
 * capture ever did. Any other label the month reading does not place keeps
 * itself as its slot.
 */
export const myjcbStatementSlot = (fa: string): string =>
  `coalesce(${myjcbStatementMonth(`${fa}.period`, `${fa}.fetched_at`)},
              CASE WHEN substr(${fa}.period, 1, 12) = 'detailMonth-' THEN NULL ELSE ${fa}.period END)`;

/**
 * MyJCB credit ledger: the newest published capture per (source, connection,
 * statement state, statement slot), `myjcbStatementSlot`, so each statement is
 * one slot per state however its position moved. An unconfirmed capture is
 * current only while its position still shows it: it must also be the newest
 * published ledger capture of its artifact key (`<connection>/credit-ledger-NN.json`,
 * the position), in any state. A pending statement therefore stops being
 * current when its position is captured again showing the next cycle or the
 * same statement closed (a confirmed capture, which is current in its own
 * slot), and a pending row that left the newest capture of its position is
 * not current. A capture without a slot is never current. Defines
 * `current_myjcb_snapshots(fetch_artifact_id, statement_slot)`.
 */
export const MYJCB_LEDGER_SNAPSHOT_CTES = `ranked_myjcb_snapshots AS (
         SELECT fetch_artifact_id, statement_slot,
                ROW_NUMBER() OVER (
                  PARTITION BY source_id, connection, statement_state, statement_slot
                  ORDER BY fetched_at DESC, artifact_id DESC
                ) AS snapshot_rank,
                CASE WHEN statement_state = 'unconfirmed' THEN ROW_NUMBER() OVER (
                  PARTITION BY source_id, artifact_key
                  ORDER BY fetched_at DESC, artifact_id DESC
                ) ELSE 1 END AS position_rank
         FROM (
           SELECT p.fetch_artifact_id, fa.id AS artifact_id, fa.source_id, fa.fetched_at,
                  fa.artifact_key,
                  substr(fa.artifact_key, 1, instr(fa.artifact_key, '/') - 1) AS connection,
                  fa.statement_state,
                  ${myjcbStatementSlot("fa")} AS statement_slot
           ${PUBLISHED_CAPTURES}
             AND p.parser_name = 'myjcb-credit-ledger'
             AND fa.dataset = 'credit-ledger'
         ) captures
       ), current_myjcb_snapshots AS (
         SELECT fetch_artifact_id, statement_slot
         FROM ranked_myjcb_snapshots
         WHERE snapshot_rank = 1 AND position_rank = 1 AND statement_slot IS NOT NULL
       )`;

/** The capture time of a `fetch_artifacts` row: the sealed view's `fetched_at`, in milliseconds. */
const CAPTURE_MS = (artifact: string): string =>
  `coalesce(${artifact}.fetched_at_ms, ${artifact}.recorded_at_ms)`;

/**
 * The `fetch_artifacts` row is a statement page of the card-month `slot`. The
 * `IS NOT NULL` always holds; it is what lets the read use CORE 0160's partial
 * index. The unary `+` keeps the month's comparison free of a column affinity,
 * which the index expression doesn't have.
 */
const VPASS_SLOT_PAGE = (artifact: string): string =>
  `${CAPTURE_MS(artifact)} IS NOT NULL
             AND ${artifact}.dataset = 'statement-page'
             AND ${artifact}.source_id = slot.source_id
             AND ${VPASS_STATEMENT_MONTH(artifact)} = +slot.statement_month
             AND EXISTS (SELECT 1 FROM fetch_units page_unit
                         WHERE page_unit.id = ${artifact}.fetch_unit_id
                           AND page_unit.unit_key = slot.unit_key)`;

/**
 * Vpass statement pages: per (source, card unit, statement month) the newest
 * fetch run in which every statement-page artifact of that card-month has an
 * active parse. A month's capture is one snapshot whatever its family, so a
 * complete web (posted) capture replaces an older customized (unconfirmed)
 * one. Defines `current_vpass_snapshots(fetch_run_id, source_id,
 * fetch_unit_key, statement_month, fetched_at)`, where `fetched_at` is the
 * snapshot's newest artifact time.
 *
 * `eligible_vpass_snapshots` and what follows decide currentness. The two CTEs
 * before it only choose which pages it reads, so that a read costs the captures
 * that can be current and not the whole history (ADR 0129, amendment of
 * 2026-12-24):
 *
 * - `vpass_slot_heads`: per card-month ever published (CORE 0160), the time of
 *   the newest page whose run is visible and has no page of the card-month
 *   without an active parse. No complete capture is newer than that time.
 * - `vpass_candidate_pages`: every statement page of the runs that have a page
 *   of the card-month at exactly that time. Runs tied at it are all offered, and
 *   the ranking below chooses between them as before.
 *
 * A page's completeness reads the pages of its own unit in its run, not the
 * run. The unary `+` on those pages and on a run's pages leaves the unit or the
 * run as their only indexed term: without table statistics SQLite otherwise
 * built an automatic index over every statement page ever stored inside the
 * stale-key read.
 *
 * `slots` is the card-months to rank. A read that needs only some of them
 * passes a subquery over `vpass_statement_slots`; the sets then say nothing
 * about any other card-month.
 */
export const vpassStatementSnapshotCtes = (
  slots = "vpass_statement_slots",
): string => `vpass_slot_heads AS MATERIALIZED (
         SELECT slot.source_id, slot.unit_key, slot.statement_month, (
           SELECT ${CAPTURE_MS("page")}
           FROM fetch_artifacts page INDEXED BY idx_fetch_artifacts_statement_month
           WHERE ${VPASS_SLOT_PAGE("page")}
             AND EXISTS (SELECT 1 FROM ${visibleEvidence.fetchRuns} page_run
                         WHERE page_run.id = page.fetch_run_id)
             AND NOT EXISTS (
               SELECT 1 FROM fetch_units sibling_unit
               CROSS JOIN fetch_artifacts sibling ON sibling.fetch_unit_id = sibling_unit.id
               CROSS JOIN ${visibleEvidence.fetchArtifacts} sibling_fa ON sibling_fa.id = sibling.id
               CROSS JOIN ${visibleEvidence.fetchRuns} sibling_f ON sibling_f.id = sibling_fa.fetch_run_id
               WHERE sibling_unit.fetch_run_id = page.fetch_run_id
                 AND sibling_unit.unit_key = slot.unit_key
                 AND +sibling.fetch_run_id = page.fetch_run_id
                 AND +sibling.source_id = slot.source_id
                 AND +sibling.dataset = 'statement-page'
                 AND ${VPASS_STATEMENT_MONTH("sibling")} = slot.statement_month
                 AND (${unitParseable.policyPredicate("sibling_f", "sibling_fa")}
                      AND EXISTS (SELECT 1 FROM ${publishedParses.relation} sibling_p
                                  WHERE sibling_p.fetch_artifact_id = sibling_fa.id
                                    AND sibling_p.parser_name = 'vpass-statement-page')) IS NOT TRUE
             )
           ORDER BY ${CAPTURE_MS("page")} DESC, page.id DESC
           LIMIT 1
         ) AS head_ms
         FROM ${slots} slot
       ), vpass_candidate_pages AS MATERIALIZED (
         SELECT run_page.id
         FROM (
           SELECT DISTINCT page.fetch_run_id
           FROM vpass_slot_heads slot
           CROSS JOIN fetch_artifacts page INDEXED BY idx_fetch_artifacts_statement_month
             ON ${VPASS_SLOT_PAGE("page")}
             AND ${CAPTURE_MS("page")} = slot.head_ms
         ) head_run
         CROSS JOIN fetch_artifacts run_page
           ON run_page.fetch_run_id = head_run.fetch_run_id
          AND +run_page.dataset = 'statement-page'
       ), eligible_vpass_snapshots AS (
         SELECT fa.fetch_run_id, fa.source_id, fa.fetch_unit_key,
                ${VPASS_STATEMENT_MONTH("fa")} AS statement_month,
                MAX(fa.fetched_at) AS fetched_at
         ${publishedCapturesFrom(
           `vpass_candidate_pages candidate
         CROSS JOIN ${publishedParses.relation} p ON p.fetch_artifact_id = candidate.id`,
         )}
           AND p.parser_name = 'vpass-statement-page'
           AND fa.dataset = 'statement-page'
           AND fa.fetch_unit_key IS NOT NULL
         GROUP BY fa.fetch_run_id, fa.source_id, fa.fetch_unit_key, statement_month
         HAVING COUNT(DISTINCT fa.id) = (
           SELECT COUNT(*)
           FROM ${visibleEvidence.fetchArtifacts} expected_fa
           WHERE expected_fa.fetch_run_id = fa.fetch_run_id
             AND expected_fa.source_id = fa.source_id
             AND expected_fa.dataset = 'statement-page'
             AND expected_fa.fetch_unit_key = fa.fetch_unit_key
             AND ${VPASS_STATEMENT_MONTH("expected_fa")} = ${VPASS_STATEMENT_MONTH("fa")}
         )
       ), ranked_vpass_snapshots AS (
         SELECT fetch_run_id, source_id, fetch_unit_key, statement_month, fetched_at,
                ROW_NUMBER() OVER (
                  PARTITION BY source_id, fetch_unit_key, statement_month
                  ORDER BY fetched_at DESC, fetch_run_id DESC
                ) AS snapshot_rank
         FROM eligible_vpass_snapshots
       ), current_vpass_snapshots AS (
         SELECT fetch_run_id, source_id, fetch_unit_key, statement_month, fetched_at
         FROM ranked_vpass_snapshots
         WHERE snapshot_rank = 1
       )`;

export const VPASS_STATEMENT_SNAPSHOT_CTES = vpassStatementSnapshotCtes();

/** The month an activity key names: `activity-YYYY-MM.html` or `activity-YYYY-MM-pN.html`. */
const GLOBAL_PASS_MONTH = (alias: string): string => `substr(${alias}.artifact_key, 10, 7)`;

/**
 * GLOBAL PASS activity pages: per (source, month) the newest fetch run in
 * which every `globalpass-activity` artifact of that month has an active
 * parse, and all of that run's pages of the month. A walked month is one
 * snapshot of several pages (`activity-YYYY-MM.html`, `-p2`, ...; ADR 0026's
 * amendment of 2026-10-04), so a page a newer run no longer shows stops being
 * current with the rest of its month instead of staying current under its own
 * key. With one page per month and run (every run before the collector walked
 * pages) this selects exactly what ranking each artifact key alone selected:
 * the newest active page by `fetched_at`, then artifact id. Defines
 * `current_global_pass_snapshots(fetch_artifact_id)`.
 */
export const GLOBAL_PASS_ACTIVITY_SNAPSHOT_CTES = `eligible_global_pass_snapshots AS (
         SELECT fa.fetch_run_id, fa.source_id,
                ${GLOBAL_PASS_MONTH("fa")} AS activity_month,
                MAX(fa.fetched_at) AS fetched_at,
                MAX(fa.id) AS newest_artifact_id
         ${PUBLISHED_CAPTURES}
           AND p.parser_name = 'global-pass-activity'
           AND fa.dataset = 'globalpass-activity'
         GROUP BY fa.fetch_run_id, fa.source_id, activity_month
         HAVING COUNT(DISTINCT fa.id) = (
           SELECT COUNT(*)
           FROM ${visibleEvidence.fetchArtifacts} expected_fa
           WHERE expected_fa.fetch_run_id = fa.fetch_run_id
             AND expected_fa.source_id = fa.source_id
             AND expected_fa.dataset = 'globalpass-activity'
             AND ${GLOBAL_PASS_MONTH("expected_fa")} = ${GLOBAL_PASS_MONTH("fa")}
         )
       ), ranked_global_pass_snapshots AS (
         SELECT fetch_run_id, source_id, activity_month,
                ROW_NUMBER() OVER (
                  PARTITION BY source_id, activity_month
                  ORDER BY fetched_at DESC, newest_artifact_id DESC
                ) AS snapshot_rank
         FROM eligible_global_pass_snapshots
       ), current_global_pass_snapshots AS (
         SELECT member_fa.id AS fetch_artifact_id
         FROM ranked_global_pass_snapshots snapshot
         JOIN ${visibleEvidence.fetchArtifacts} member_fa
           ON member_fa.fetch_run_id = snapshot.fetch_run_id
          AND member_fa.source_id = snapshot.source_id
          AND member_fa.dataset = 'globalpass-activity'
          AND ${GLOBAL_PASS_MONTH("member_fa")} = snapshot.activity_month
         WHERE snapshot.snapshot_rank = 1
       )`;

/**
 * A visible transaction row of `snapshot`'s run and month, read through the
 * same active chain the Transactions page reads, so "had rows" means rows the
 * page showed while that snapshot was current.
 */
const GLOBAL_PASS_MONTH_ROWS = (snapshot: string): string => `SELECT 1
           FROM ${activeStateProjection.observationChain("transaction_observations", "t")}
           WHERE ${ACTIVE}
             AND p.parser_name = 'global-pass-activity'
             AND fa.dataset = 'globalpass-activity'
             AND fa.fetch_run_id = ${snapshot}.fetch_run_id
             AND fa.source_id = ${snapshot}.source_id
             AND ${GLOBAL_PASS_MONTH("fa")} = ${snapshot}.activity_month`;

/**
 * GLOBAL PASS months whose current snapshot is empty while an older snapshot
 * of the same month had rows (ADR 0026's amendment of 2026-10-08). The
 * currentness rule is `GLOBAL_PASS_ACTIVITY_SNAPSHOT_CTES`, composed verbatim
 * and unchanged: this read names the months where that rule hid rows, it never
 * moves a page back into the current set and never counts a row. Per month: the
 * current run, the newest older eligible run that had rows, and how many older
 * eligible runs had rows. Every current snapshot is probed once for a row (an
 * EXISTS that stops at the first), and only a month whose current snapshot has
 * none probes its older snapshots; each probe reaches the run's pages through
 * the artifact index. The result is bounded to `GLOBAL_PASS_NOTICE_LIMIT`
 * months plus one row for truncation.
 */
export const GLOBAL_PASS_EMPTY_MONTH_NOTICE_SQL = `WITH ${GLOBAL_PASS_ACTIVITY_SNAPSHOT_CTES}, emptied_global_pass_months AS (
         SELECT latest.source_id, latest.activity_month, latest.fetch_run_id
         FROM ranked_global_pass_snapshots latest
         WHERE latest.snapshot_rank = 1
           AND NOT EXISTS (${GLOBAL_PASS_MONTH_ROWS("latest")})
       ), superseded_global_pass_rows AS (
         SELECT emptied.source_id, emptied.activity_month,
                emptied.fetch_run_id AS current_fetch_run_id,
                older.fetch_run_id AS superseded_fetch_run_id,
                ROW_NUMBER() OVER (
                  PARTITION BY emptied.source_id, emptied.activity_month
                  ORDER BY older.snapshot_rank
                ) AS newest_superseded,
                COUNT(*) OVER (
                  PARTITION BY emptied.source_id, emptied.activity_month
                ) AS superseded_runs
         FROM emptied_global_pass_months emptied
         JOIN ranked_global_pass_snapshots older
           ON older.source_id = emptied.source_id
          AND older.activity_month = emptied.activity_month
          AND older.snapshot_rank > 1
         WHERE EXISTS (${GLOBAL_PASS_MONTH_ROWS("older")})
       )
       SELECT source_id, activity_month, current_fetch_run_id, superseded_fetch_run_id, superseded_runs
       FROM superseded_global_pass_rows
       WHERE newest_superseded = 1
       ORDER BY source_id, activity_month DESC
       LIMIT ${GLOBAL_PASS_NOTICE_LIMIT + 1}`;

/**
 * The artifact `fa` belongs to `snapshot`, a `current_vpass_snapshots` row:
 * the current snapshot of the artifact's own card-month.
 */
export const VPASS_SNAPSHOT_MEMBER = `snapshot.fetch_run_id = fa.fetch_run_id
                 AND snapshot.source_id = fa.source_id
                 AND snapshot.fetch_unit_key = fa.fetch_unit_key
                 AND snapshot.statement_month = ${VPASS_STATEMENT_MONTH("fa")}`;

/** The artifact `fa` is a current MyJCB credit-ledger capture. */
export const MYJCB_LEDGER_MEMBER =
  "fa.id IN (SELECT fetch_artifact_id FROM current_myjcb_snapshots)";

const TRANSACTION_CTES = `${MYJCB_LEDGER_SNAPSHOT_CTES}, ${SMBC_DIRECT_SNAPSHOT_CTES}, ${GLOBAL_PASS_ACTIVITY_SNAPSHOT_CTES}, ${MONEYFORWARD_SNAPSHOT_CTES}, ${ELIGIBLE_VPOINT_RUNS}, ${VPASS_STATEMENT_SNAPSHOT_CTES}, ${UNIT_CAPTURE_CTES}`;

const prestiaAmountOf = (row: string): string =>
  `CASE WHEN instr(${row}.amount_text, '.') > 0 THEN rtrim(rtrim(${row}.amount_text, '0'), '.') ELSE ${row}.amount_text END`;
/**
 * The movement key of a `prestia-bank-activity` 1.0.0 row, which states none:
 * what `prestiaMovementKeys` (packages/parsers) writes since 1.1.0. Rows are
 * stored in parse order, so counting the capture's earlier equal rows gives the
 * same index. Without it, a page published at 1.0.0 would show its movements
 * beside the statement's (ADR 0042, "reading the statement PDFs").
 */
const PRESTIA_KEY_OF_1_0_0 = `(CASE WHEN length(t.source_account) = length('prestia-bank:account:1234567:JPY')
                          THEN 'XXXX' || substr(t.source_account, 26) ELSE substr(t.source_account, 22) END
                        || ':' || substr(t.as_of, 1, 10)
                        || ':' || ${prestiaAmountOf("t")}
                        || ':' || (SELECT count(*) FROM transaction_observations earlier
                          WHERE earlier.parse_run_id = t.parse_run_id AND earlier.id < t.id
                            AND earlier.as_of = t.as_of AND ${prestiaAmountOf("earlier")} = ${prestiaAmountOf("t")}))`;

/**
 * St.George's views differ by spacing. The stored id counts occurrences
 * before removing spaces, so two purchases in one capture can both have
 * suffix zero. Number each capture by the same facts used across captures.
 * Start at the published parser index (0108), then visit its rows by run.
 */
const ST_GEORGE_FACTS = `t.source_account, t.as_of, t.amount_minor,
                        json_extract(t.extra_json, '$.balanceAfterMinor'), replace(t.description, ' ', ''),
                        json_extract(t.extra_json, '$.category')`;
const ST_GEORGE_OCCURRENCES = `st_george_occurrences AS (
         SELECT t.id, ROW_NUMBER() OVER (
                  PARTITION BY t.parse_run_id, ${ST_GEORGE_FACTS}
                  ORDER BY t.id
                ) AS occurrence
         FROM ${publishedParses.relation} published
         CROSS JOIN transaction_observations t ON t.parse_run_id = published.parse_run_id
         WHERE coalesce(published.parser_name, published.parse_run_id) IS NOT NULL
           AND published.parser_name = 'st-george-transactions'
       )`;
const ST_GEORGE_ROW = `json_array(capture.source_id, capture.parser_name, ${ST_GEORGE_FACTS}, sg.occurrence)`;

/**
 * The published captures whose rows Transactions shows, one row per parse:
 * visible, eligible and, for the parsers that restate a container, current.
 * Every rule here is about the capture, so it is decided once per capture, and
 * only then are the capture's rows read by `idx_txn_obs_parse_run`. Without
 * this start SQLite, which has no table statistics on D1, walked every
 * observation ever stored, superseded parses included, and looked up its
 * parse, artifact and run each time (docs/read-model.md, "Transactions").
 *
 * The identity of a row names its source or is the row's own id, so a `source`
 * scope (bound first) is applied here, before the ranking. An account, a date or a text is
 * not part of every identity and still filters the ranked rows.
 */
const transactionCaptures = (
  source: string | undefined,
): string => `transaction_parses AS MATERIALIZED (
         SELECT published.parse_run_id
         FROM ${publishedParses.relation} published
         WHERE EXISTS (SELECT 1 FROM transaction_observations parse_row
                       WHERE parse_row.parse_run_id = published.parse_run_id)
       ), transaction_captures AS MATERIALIZED (
         SELECT p.id AS parse_run_id, p.parser_name, p.parser_version, fa.source_id, fa.fetched_at
         FROM transaction_parses published
         CROSS JOIN parse_runs p ON p.id = published.parse_run_id
         CROSS JOIN ${visibleEvidence.fetchArtifacts} fa ON fa.id = p.fetch_artifact_id
         CROSS JOIN ${visibleEvidence.fetchRuns} f ON f.id = fa.fetch_run_id
         WHERE ${unitParseable.policyPredicate("f", "fa")}${
           source === undefined
             ? ""
             : `
           AND fa.source_id = ?`
         }
           AND p.parser_name <> 'sony-bank-history-json'
           AND (
             p.parser_name <> 'myjcb-credit-ledger'
             OR ${MYJCB_LEDGER_MEMBER}
           )
           AND (
             p.parser_name <> 'smbc-direct-transactions'
             OR fa.id IN (SELECT fetch_artifact_id FROM current_smbc_direct_snapshots)
           )
           AND (
             p.parser_name <> 'global-pass-activity'
             OR fa.id IN (SELECT fetch_artifact_id FROM current_global_pass_snapshots)
           )
           AND (
             p.parser_name <> 'v-point-history-page'
             OR f.id IN (SELECT fetch_run_id FROM current_vpoint_runs)
           )
           AND (
             p.parser_name <> 'vpass-statement-page'
             OR EXISTS (
               SELECT 1
               FROM current_vpass_snapshots snapshot
               WHERE ${VPASS_SNAPSHOT_MEMBER}
             )
           )
           AND (
             p.parser_name <> 'moneyforward-monthly-transactions'
             OR fa.id IN (SELECT fetch_artifact_id FROM current_moneyforward_snapshots)
           )
           AND (
             p.parser_name NOT IN (${UNIT_CAPTURE_PARSER_LIST})
             OR ${UNIT_CAPTURE_MEMBER}
           )
       )`;

/**
 * Current transactions: one row per provider transaction identity. Sources
 * whose exports overlap are ranked so the historical/official witness wins;
 * container datasets keep only their latest complete capture, and
 * `UNIT_CAPTURE_PARSERS` only the newest capture with rows of each unit.
 */
const currentTransactionsSql = (
  source: string | undefined,
): string => `WITH ${ST_GEORGE_OCCURRENCES}, ${TRANSACTION_CTES}, ${transactionCaptures(source)}
       SELECT id, source_id, source_account, as_of, amount_minor, amount_text,
              currency, description, counterparty, external_id, status, parser
       FROM (
         SELECT t.id, capture.source_id, t.source_account, t.as_of,
                CAST(t.amount_minor AS TEXT) AS amount_minor, t.amount_text,
                t.currency, t.description, t.counterparty, t.external_id, t.status,
                capture.parser_name || '@' || capture.parser_version AS parser,
                ROW_NUMBER() OVER (
                  PARTITION BY CASE
                    WHEN capture.parser_name IN ('prestia-bank-activity', 'prestia-bank-statement')
                         AND json_extract(t.extra_json, '$._kogane.movementKey') IS NOT NULL
                      THEN json_array(capture.source_id, 'prestia-deposit-movement',
                        json_extract(t.extra_json, '$._kogane.movementKey'))
                    WHEN capture.parser_name = 'prestia-bank-activity' AND capture.parser_version = '1.0.0'
                      THEN json_array(capture.source_id, 'prestia-deposit-movement', ${PRESTIA_KEY_OF_1_0_0})
                    WHEN capture.parser_name = 'st-george-transactions'
                      THEN ${ST_GEORGE_ROW}
                    WHEN capture.parser_name IN (
                           'sbi-vc-executions',
                           'sbi-vc-cashflows',
                           'mobile-suica-sf-history',
                           'sbi-yen-detail-history',
                           'sbi-foreign-cash-history',
                           'sbi-foreign-trade-records',
                           'sbi-domestic-trade-records',
                           'myjcb-credit-ledger',
                           'myjcb-debit-ledger',
                           'sony-bank-history-json',
                           'sony-bank-history-csv',
                           'sony-bank-wallet-history',
                           'smbc-direct-transactions',
                           'prestia-bank-activity',
                           'sbi-shinsei-top-balances-and-activity',
                           'sbi-shinsei-savings-activity',
                           'epos-payment-history',
                           'mizuho-ordinary-history',
                           'sumishin-sbi-bank-activity',
                           'v-point-pay-notification-event',
                           'mercari-sales-history',
                           'prestia-bank-statement',
                           'smart-ex-usage-history'
                         ) AND t.external_id IS NOT NULL
                      THEN json_array(capture.source_id, t.source_account,
                        CASE WHEN capture.parser_name IN (
                          'sony-bank-history-json', 'sony-bank-history-csv'
                        ) THEN 'sony-bank-deposit-history'
                        WHEN capture.parser_name = 'sbi-shinsei-savings-activity' THEN 'sbi-shinsei-top-balances-and-activity' ELSE capture.parser_name END,
                        t.external_id)
                    ELSE json_array('observation-row', t.id)
                  END
                  ORDER BY CASE WHEN capture.parser_name IN ('sbi-shinsei-top-balances-and-activity','sbi-shinsei-savings-activity') THEN capture.fetched_at END DESC,
                  CASE coalesce(json_extract(t.extra_json, '$._kogane.sourceView'),
                    CASE WHEN capture.parser_name = 'prestia-bank-activity' THEN 'recent' END)
                    WHEN 'historical' THEN 0
                    WHEN 'official-csv' THEN 0
                    WHEN 'wallet-monthly-html' THEN 0
                    WHEN 'provider-json' THEN 1
                    WHEN 'recent' THEN 1
                    ELSE 2
                  END,
                  capture.fetched_at DESC,
                  t.id DESC
                ) AS rank_in_identity
         FROM transaction_captures capture
         CROSS JOIN transaction_observations t ON t.parse_run_id = capture.parse_run_id
         LEFT JOIN st_george_occurrences sg ON sg.id = t.id
       )
       WHERE rank_in_identity = 1`;

/**
 * The current transactions of `scope`'s source, and the rest of the scope. The
 * inner text binds the source before the query around it binds anything, so
 * the arguments keep their order: source first.
 */
function scopedTransactions<T extends Pick<CollectionScope, "source">>(
  scope: T,
): { inner: string; rest: Omit<T, "source">; args: unknown[] } {
  const { source, ...rest } = scope;
  return {
    inner: currentTransactionsSql(source),
    rest,
    args: source === undefined ? [] : [source],
  };
}

export function transactionsSql(scope: CollectionScope, offset: number): PageSql {
  const { inner, rest, args } = scopedTransactions(scope);
  const page = pagedCollection(
    inner,
    rest,
    ["account", "from", "to", "q"],
    "transactionsByDateDesc",
    PAGE_LIMIT,
    offset,
  );
  return { ...page, args: [...args, ...page.args] };
}

/**
 * The current transactions in `scope` (source, account, `q`) whose `as_of`
 * does not start with a calendar date, counted per source account: the rows a
 * `from`/`to` window leaves out because it cannot place them, not because
 * they lie outside it. The row set is `currentTransactionsSql`'s and the predicate
 * is the exact complement of the window's own date check, so
 * `transactionsSql` without a window equals the rows any window can place
 * plus these.
 */
export function undatedTransactionsSql(
  scope: Pick<CollectionScope, "source" | "account" | "q">,
): PageSql {
  const { inner, rest, args } = scopedTransactions(scope);
  const predicates = scopePredicates(rest, ["account", "q"]);
  return {
    sql: `SELECT source_id, source_account, COUNT(*) AS row_count FROM (${inner})
      WHERE ${predicates.where} AND (${CALENDAR_DATED_AS_OF}) IS NOT 1
      GROUP BY source_id, source_account
      ORDER BY source_id, source_account`,
    args: [...args, ...predicates.args],
  };
}

/**
 * Latest balance per (source, parser family, fetch unit, account, metric,
 * instrument). The source is part of the key because `source_account` is only
 * the provider's own label. Computed on request and stored nowhere.
 */
function latestBalancesInner(
  measureView: MeasureView | undefined,
  flags: "" | "with flags" = "",
  source: SnapshotSource = "inline",
): string {
  const selection = SNAPSHOT_SELECTION_TEXT[source];
  const chain = selection.chain("balance_observations", "b", BALANCE_MEMBER_PARSERS);
  const bill = cardStatementTotalSql("fa.source_id", "p.parser_name", "b.metric");
  const suica = suicaBalanceSql("fa.source_id", "p.parser_name", "b.metric");
  // Period totals are one witness per statement month, so in the summaries
  // view every statement-month total (MyJCB's payment amounts) is kept, not
  // only the ranked latest.
  const keepPeriodTotals =
    measureView === "summaries"
      ? ` OR ${statementMonthTotalSql("source_id", "parser", "metric")}`
      : "";
  const flagColumns =
    flags === "with flags"
      ? `,
              CASE WHEN rank_in_group = 1 THEN 1 ELSE 0 END AS latest_in_group,
              CASE WHEN ${periodMeasureSql("source_id", "parser", "metric")} THEN 1 ELSE 0 END AS is_summary`
      : "";
  return `WITH ${selection.ctes}, ${selection.myjcbPastMonths}, ${selection.vpointRuns}${chain.cte}
       SELECT id, source_id, source_account, metric, instrument, amount_minor,
              amount_text, as_of, observed_at, parser${flagColumns}
       FROM (
         SELECT b.id, fa.source_id, b.source_account, b.metric, b.instrument,
                CAST(b.amount_minor AS TEXT) AS amount_minor, b.amount_text,
                b.as_of, b.observed_at,
                p.parser_name || '@' || p.parser_version AS parser,
                ROW_NUMBER() OVER (
                  PARTITION BY fa.source_id,
                               CASE WHEN p.parser_name IN (
                                 'sony-bank-history-json', 'sony-bank-history-csv'
                               ) THEN 'sony-bank-deposit-history' ELSE p.parser_name END,
                               fa.fetch_unit_key,
                               b.source_account, b.metric, b.instrument
                  ORDER BY
                    CASE WHEN p.parser_name = 'myjcb-credit-past-month-balances'
                      THEN CAST(json_extract(b.extra_json, '$._kogane.detailMonth') AS INTEGER)
                    END ASC,
                    -- A bill's payment day can be corrected within its month.
                    CASE WHEN ${bill} THEN substr(COALESCE(b.as_of, b.observed_at, ''), 1, 7)
                         WHEN p.parser_name <> 'myjcb-credit-past-month-balances'
                      THEN COALESCE(b.as_of, b.observed_at, '')
                    END DESC,
                    -- Within a Suica day, the parser emits the last payment
                    -- last. Only use its row order after comparing captures.
                    CASE WHEN ${bill} OR ${suica} THEN fa.fetched_at END DESC,
                    CASE WHEN ${bill} AND json_valid(b.extra_json)
                      THEN json_extract(b.extra_json, '$._kogane.paymentDate') IS NOT NULL
                      ELSE 0 END DESC,
                    -- Keep newer Sony captures ahead of older replays, then
                    -- prefer the complete CSV within the same capture cohort.
                    CASE WHEN fa.source_id = 'sony-bank' AND p.parser_name IN (
                        'sony-bank-history-json', 'sony-bank-history-csv'
                      ) THEN f.started_at END DESC,
                    CASE WHEN fa.source_id = 'sony-bank' AND p.parser_name IN (
                        'sony-bank-history-json', 'sony-bank-history-csv'
                      ) THEN f.id END DESC,
                    -- The complete official CSV has one chronological row order.
                    -- JSON pages may publish later and split a day's history.
                    CASE WHEN fa.source_id = 'sony-bank'
                           AND p.parser_name = 'sony-bank-history-csv'
                      THEN 1 ELSE 0 END DESC,
                    b.id DESC
                ) AS rank_in_group
         FROM ${chain.from}
         WHERE ${ACTIVE}
           AND ${selection.currentMember}
           AND (
             p.parser_name <> 'myjcb-credit-past-month-balances'
             OR fa.id IN (SELECT fetch_artifact_id FROM current_myjcb_snapshots)
           )
           AND (
             p.parser_name NOT IN ('v-point-balance-info', 'v-point-smfg-point')
             OR f.id IN (SELECT fetch_run_id FROM current_vpoint_runs)
           )
       )
       WHERE rank_in_group = 1${keepPeriodTotals}`;
}

export function latestBalancesSql(
  scope: CollectionScope,
  offset: number,
  limit: PageLimit,
): PageSql {
  return pagedCollection(
    latestBalancesInner(scope.measureView),
    scope,
    ["source", "account", "instrument", "metric", "measureView"],
    "balancesByScope",
    limit,
    offset,
  );
}

/**
 * Every latest-balance candidate in one read, for the balance projection's
 * capture: the summaries view's rows (the ranked latest of every group plus
 * every MyJCB statement-month payment amount), each flagged with whether it is
 * its group's ranked latest and whether it is a period total. The unfiltered
 * list, the balances view and the summaries view are exact subsets of it
 * (`latestBalanceCandidateSets`), so the capture no longer runs the same
 * selection three times (ADR 0129, slice 1). The read takes up to twice the
 * per-view bound plus one row: when every view is within its bound the union
 * is too, so a longer result already means one view is over it.
 */
export function latestBalanceCandidatesSql(source: SnapshotSource = "inline"): string {
  return `SELECT * FROM (${latestBalancesInner(
    "summaries",
    "with flags",
    source,
  )}) ORDER BY id LIMIT ${2 * RESULT_BOUND + 1}`;
}

export const LATEST_BALANCE_CANDIDATES_SQL = latestBalanceCandidatesSql();

/** The full append-only history over visible parse results, superseded rows included and marked. */
export const BALANCE_HISTORY_SQL = `SELECT b.id, fa.source_id, b.source_account, b.metric, b.instrument,
              CAST(b.amount_minor AS TEXT) AS amount_minor,
              b.amount_text, b.as_of, b.observed_at,
              p.parser_name || '@' || p.parser_version AS parser,
              p.superseded_by_parse_run_id, p.status AS parse_status
       FROM balance_observations b
       JOIN ${visibleEvidence.parseRuns} p ON p.id = b.parse_run_id
       JOIN ${visibleEvidence.fetchArtifacts} fa ON fa.id = p.fetch_artifact_id`;

export function balanceHistorySql(scope: CollectionScope, offset: number): PageSql {
  return pagedCollection(
    BALANCE_HISTORY_SQL,
    scope,
    ["source", "account", "instrument", "metric", "measureView"],
    "balanceHistoryByDateDesc",
    PAGE_LIMIT,
    offset,
  );
}

const positionsBaseSql = (source: SnapshotSource): string => {
  const selection = SNAPSHOT_SELECTION_TEXT[source];
  const chain = selection.chain("position_observations", "po", []);
  return `WITH ${selection.ctes}${chain.cte}
       SELECT po.id, fa.source_id, po.source_account, po.security_code, po.security_name,
              po.market, po.quantity_text, po.quantity_scale, po.currency, po.as_of,
              p.parser_name || '@' || p.parser_version AS parser
       FROM ${chain.from}
       WHERE ${ACTIVE} AND ${selection.currentMember}`;
};

export function positionsSql(
  scope: CollectionScope,
  offset: number,
  source: SnapshotSource = "inline",
): PageSql {
  return pagedCollection(
    positionsBaseSql(source),
    scope,
    ["source", "account"],
    "positionsByScope",
    PAGE_LIMIT,
    offset,
  );
}

/**
 * Whether the positions a caller read page by page from `positionsSql`
 * (unscoped) are one cut of the current positions. `?1` is the JSON array of
 * every position id the pages returned. Over the current positions, the same
 * text `positionsSql` pages, it counts all rows (`current_rows`), the read ids
 * among them (`read_current`), and the rows that sort at or before the
 * greatest read row in the page order (`prefix_rows`). The bound row is looked
 * up by id through its visible artifact, not through the current predicate: a
 * read row that stopped being current still bounds the prefix (and fails
 * `read_current` on its own).
 *
 * `read_current` equal to the number read says no row a page returned has
 * left the current set since; `prefix_rows` equal to it as well says the read
 * rows are exactly the current rows up to the last one, so none was skipped
 * and none is a second copy of a holding; `current_rows` equal to it says no
 * row follows. A snapshot republished between two page reads replaces rows an
 * earlier page returned, so the check fails (INV06).
 */
export const positionCutSql = (
  source: SnapshotSource = "inline",
): string => `SELECT count(*) AS current_rows,
       coalesce(sum(id IN (SELECT value FROM json_each(?1))), 0) AS read_current,
       coalesce(sum((${ORDER_KEYS.positionsByScope}) <= (
         SELECT bound_fa.source_id, bound.source_account, bound.security_code, bound.id
         FROM position_observations bound
         JOIN parse_runs bound_p ON bound_p.id = bound.parse_run_id
         JOIN ${visibleEvidence.fetchArtifacts} bound_fa ON bound_fa.id = bound_p.fetch_artifact_id
         WHERE bound.id IN (SELECT value FROM json_each(?1))
         ORDER BY 1 DESC, 2 DESC, 3 DESC, 4 DESC LIMIT 1)), 0) AS prefix_rows
  FROM (${positionsBaseSql(source)})`;

export const POSITION_CUT_SQL = positionCutSql();

/**
 * The provider row a valuation `v` belongs to, beside position `po` of parse
 * `p` with the same parse run, source account and code: source-specific
 * locator guards keep equal codes in two markets apart. Shared with the dated
 * reported state (dated-state.ts), so both match a valuation the same way.
 */
export const POSITION_VALUATION_LOCATOR = `CASE p.parser_name
      WHEN 'sbi-foreign-cash-positions'
        THEN v.raw_locator = po.raw_locator || '.evaluationProfitLoss'
      WHEN 'sbi-domestic-cash-positions'
        THEN CAST(substr(v.raw_locator, 28) AS INTEGER)
          BETWEEN CAST(substr(po.raw_locator, 28) AS INTEGER)
          AND CAST(substr(po.raw_locator, 28) AS INTEGER) + 422
      ELSE 1
    END`;

/**
 * Provider-reported valuations of the given positions, matched within the
 * same parse snapshot and provider row. Source-specific locator guards keep
 * equal codes in two markets apart. Valuations are never summed or converted.
 */
export const positionValuationsSql = (
  source: SnapshotSource = "inline",
): string => `WITH ${SNAPSHOT_SELECTION_TEXT[source].ctes}
    SELECT po.id AS position_id, v.id, fa.source_id, v.source_account, v.subject, v.metric,
      CAST(v.amount_minor AS TEXT) AS amount_minor, v.amount_text, v.currency, v.as_of,
      p.parser_name || '@' || p.parser_version AS parser
    FROM position_observations po
    JOIN valuation_observations v ON v.parse_run_id = po.parse_run_id
      AND v.source_account = po.source_account AND v.subject = po.security_code
    JOIN parse_runs p ON p.id = po.parse_run_id
    JOIN ${visibleEvidence.fetchArtifacts} fa ON fa.id = p.fetch_artifact_id
    JOIN ${visibleEvidence.fetchRuns} f ON f.id = fa.fetch_run_id
    WHERE po.id IN (SELECT value FROM json_each(?1))
      AND ${ACTIVE} AND ${SNAPSHOT_SELECTION_TEXT[source].currentMember} AND ${POSITION_VALUATION_LOCATOR}`;

export const POSITION_VALUATIONS_SQL = positionValuationsSql();

const observationCount = (table: ObservationTable, alias: string): string =>
  `(SELECT COUNT(*) FROM ${table} ${alias}
                 JOIN ${visibleEvidence.parseRuns} p ON p.id = ${alias}.parse_run_id
                WHERE p.fetch_artifact_id = a.id)`;

/** Visible artifacts newest first below an id cursor, with visible parse and observation counts. */
export const ARTIFACTS_SQL = `SELECT a.id, a.source_id, a.dataset, a.url, a.mime, a.fetched_at, a.sha256,
              (SELECT COUNT(*) FROM ${visibleEvidence.parseRuns} p WHERE p.fetch_artifact_id = a.id)
                AS parse_run_count,
              ${observationCount("transaction_observations", "t")} AS transaction_count,
              ${observationCount("balance_observations", "b")} AS balance_count,
              ${observationCount("position_observations", "o")} AS position_count,
              ${observationCount("valuation_observations", "v")} AS valuation_count
       FROM ${visibleEvidence.fetchArtifacts} a
       WHERE a.id < ?1 AND (?2 IS NULL OR a.source_id = ?2) ORDER BY a.id DESC LIMIT ${PAGE_LIMIT}`;

export const FILTER_SOURCES_SQL = `SELECT DISTINCT source_id FROM ${visibleEvidence.fetchArtifacts} ORDER BY source_id`;

/**
 * Filter membership. Transactions and positions offer the accounts of the
 * active set. Balances offer every account, instrument and metric among
 * visible parse results, so a historical row stays reachable through the
 * filter after its parse was superseded; the measure view narrows by family.
 */
export function filterAccountsSql(table: ObservationTable, balanceScope: string | null): string {
  return `SELECT DISTINCT fa.source_id, o.source_account FROM ${table} o
    JOIN ${visibleEvidence.parseRuns} p ON p.id=o.parse_run_id
    JOIN ${visibleEvidence.fetchArtifacts} fa ON fa.id=p.fetch_artifact_id
    JOIN ${visibleEvidence.fetchRuns} f ON f.id=fa.fetch_run_id
    WHERE ${balanceScope ?? ACTIVE} ORDER BY fa.source_id, o.source_account`;
}

export function filterDimensionsSql(balanceScope: string): string {
  return `SELECT DISTINCT o.instrument, o.metric FROM balance_observations o
    JOIN ${visibleEvidence.parseRuns} p ON p.id=o.parse_run_id
    JOIN ${visibleEvidence.fetchArtifacts} fa ON fa.id=p.fetch_artifact_id
    JOIN ${visibleEvidence.fetchRuns} f ON f.id=fa.fetch_run_id
    WHERE ${balanceScope}`;
}

export function balanceFilterScope(measureView: MeasureView | undefined): string {
  if (!measureView) return "1";
  const summary = periodMeasureSql(
    "fa.source_id",
    "(p.parser_name || '@' || p.parser_version)",
    "o.metric",
  );
  return measureView === "summaries" ? summary : `NOT ${summary}`;
}

export const ARTIFACT_DETAIL_SQL = `SELECT a.id, a.source_id, a.dataset, a.url, a.method, a.http_status, a.mime,
              a.fetched_at, a.sha256, r.size, r.content_type,
              f.id AS fetch_run_id, f.tool, f.external_run_id,
              f.status AS fetch_status, f.started_at, f.completed_at
       FROM ${visibleEvidence.fetchArtifacts} a
       JOIN ${visibleEvidence.rawObjects} r ON r.sha256 = a.sha256
       JOIN ${visibleEvidence.fetchRuns} f ON f.id = a.fetch_run_id
       WHERE a.id = ?1`;

/** Every recorded parse run over one artifact, superseded and failed included, oldest first. */
export const ARTIFACT_PARSE_RUNS_SQL = `SELECT id, parser_name, parser_version, parsed_at, status, error,
              warnings_json, superseded_by_parse_run_id
       FROM ${visibleEvidence.parseRuns} WHERE fetch_artifact_id = ?1 ORDER BY id`;

const REFERENCE_COLUMNS: Record<ObservationKind, string> = {
  transaction: "id, source_account, as_of, description",
  balance: "id, source_account, metric, instrument, as_of",
  position: "id, source_account, security_code, security_name",
  valuation: "id, source_account, subject, metric, currency",
};

export function parseRunObservationsSql(kind: ObservationKind): string {
  return `SELECT ${REFERENCE_COLUMNS[kind]}
       FROM ${visibleEvidence.observations(OBSERVATION_TABLES[kind])} WHERE parse_run_id = ?1 ORDER BY id`;
}

export function observationDetailSql(kind: ObservationKind): string {
  // Positions store a quantity, not an amount. Other kinds need the trailing
  // CAST to preserve every digit while still returning all stored columns.
  const columns = kind === "position" ? "*" : "*, CAST(amount_minor AS TEXT) AS amount_minor";
  return `SELECT ${columns} FROM ${visibleEvidence.observations(OBSERVATION_TABLES[kind])} WHERE id = ?1`;
}

export const PROVENANCE_SQL = `SELECT p.id AS parse_run_id, p.parser_name, p.parser_version, p.parsed_at,
              p.status AS parse_status, p.error, p.warnings_json,
              p.superseded_by_parse_run_id,
              a.id AS artifact_id, a.source_id, a.dataset, a.url, a.mime, a.fetched_at,
              r.sha256, r.size, r.content_type,
              f.id AS fetch_run_id, f.tool, f.external_run_id,
              f.status AS fetch_status, f.started_at, f.completed_at
       FROM ${visibleEvidence.parseRuns} p
       JOIN ${visibleEvidence.fetchArtifacts} a ON a.id = p.fetch_artifact_id
       JOIN ${visibleEvidence.rawObjects} r ON r.sha256 = a.sha256
       JOIN ${visibleEvidence.fetchRuns} f ON f.id = a.fetch_run_id
       WHERE p.id = ?1`;

/**
 * A raw object is downloadable only when reachable through a visible
 * artifact. Independent of every list limit: this join is re-evaluated for
 * the single hash on each download, after authentication.
 */
export const RAW_DOWNLOAD_SQL = `SELECT o.sha256, o.blob_key, o.byte_size,
        a.artifact_key, a.mime AS declared_media_type
      FROM raw_objects o JOIN ${visibleEvidence.fetchArtifacts} a ON a.sha256 = o.sha256
      WHERE o.sha256 = ? ORDER BY a.id ASC LIMIT 1`;

/** The period expressions the collection quality read groups by (collection-quality.ts). */
export { GLOBAL_PASS_MONTH, VPASS_STATEMENT_MONTH };
