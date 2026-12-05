// Reads of the latest-balance projection (migration 0030).
//
// Every page is one keyed range scan of `current_balance_projection_order`
// inside one fixed snapshot. Nothing here re-ranks, re-groups or re-classifies
// candidates: that work happened once, when the snapshot was built. A filter
// narrows the ordered scan; it never changes the order or the grouping, so
// page N+1 cannot repeat or skip a row that page N already returned.

import { BALANCE_HISTORY_SQL } from "./sql";
import { scopePredicates, type CollectionScope, type PageSql, type ScopeKey } from "./scope";

/** Page sizes: one page plus one row, so `hasMore` needs no COUNT. */
export const PROJECTION_PAGE_LIMITS = [10, 25, 50, 100, 200, 500] as const;
export type ProjectionPageLimit = (typeof PROJECTION_PAGE_LIMITS)[number];
/** The page size of a `full` read (each row with its provenance). */
export const DEFAULT_PROJECTION_PAGE_LIMIT: ProjectionPageLimit = 100;
/**
 * The page size of a `summary` read (ADR 0123): one short line per row. Ten,
 * so a page whose every line names its own account and metric (about 650
 * bytes a line with both entries) stays under the 8 KB a client shows.
 */
export const DEFAULT_SUMMARY_PAGE_LIMIT: ProjectionPageLimit = 10;
/** Rows the subtotal may read for one filter scope before it reports itself unavailable. */
export const SUBTOTAL_ROW_BOUND = 5000;

// The metric filter is applied over every witness of a measurement, not only
// the representative, so a filter can never split a bundled group across
// pages or hide the group because its representative used the other column.
// On the v2 reads it also matches the row's registry metric (`metric_id`,
// `deposit.balance`), which is what a v2 answer names as `metric`; the
// provider's name (`account_balance`) stays its `providerMetric`. The v1
// compatibility list keeps the provider name alone, as the query it replaced.
const PROJECTION_SCOPE_KEYS: readonly ScopeKey[] = [
  "source",
  "account",
  "instrument",
  "measureView",
];
const MEMBER_METRIC_PREDICATE =
  "EXISTS (SELECT 1 FROM json_each(member_metrics_json) member WHERE member.value = ?)";

function projectionPredicates(
  scope: CollectionScope,
  { registryMetric }: { registryMetric: boolean } = { registryMetric: true },
): { where: string; args: unknown[] } {
  const { metric, ...rest } = scope;
  const base = scopePredicates(rest, PROJECTION_SCOPE_KEYS);
  if (metric === undefined) return base;
  if (!registryMetric)
    return { where: `${base.where} AND ${MEMBER_METRIC_PREDICATE}`, args: [...base.args, metric] };
  return {
    where: `${base.where} AND (metric_id = ? OR ${MEMBER_METRIC_PREDICATE})`,
    args: [...base.args, metric, metric],
  };
}

/**
 * Projected columns of one page. `scope_key` is the projection's own row key;
 * it never leaves the server inside a cursor (a cursor carries `row_seq`).
 */
const PAGE_COLUMNS = `snapshot_id, scope_key, subject_scope_key, row_seq,
  representative_observation_ref, member_evidence_refs_json, member_metrics_json, evidence_count,
  metric_id, definition_release, quantity_coefficient, quantity_scale, value_status, unit_ref,
  state, reason_code, as_of_role, as_of_kind, as_of_value, temporal_json,
  freshness, freshness_reason, sort_as_of,
  source_id, source_account, metric, instrument, parser,
  observation_id, parse_run_id, fetch_artifact_id,
  amount_minor, amount_text, as_of, observed_at, measure_view, latest_in_group`;

/**
 * The view predicate. Without an explicit view the list is exactly the latest
 * witness of each group, which is what `/api/balances` returns today; the
 * summaries view additionally keeps every statement month of the newest
 * capture, so it selects on the measure column instead.
 */
function viewPredicate(scope: CollectionScope): string {
  return scope.measureView === undefined ? " AND latest_in_group = 1" : "";
}

export interface ProjectionPageRow {
  snapshot_id: string;
  scope_key: string;
  subject_scope_key: string;
  row_seq: number;
  representative_observation_ref: string;
  member_evidence_refs_json: string;
  member_metrics_json: string;
  evidence_count: number;
  metric_id: string;
  definition_release: string;
  quantity_coefficient: string | null;
  quantity_scale: number | null;
  value_status: "exact" | "missing" | "unparsed" | "conflict";
  unit_ref: string;
  state: string;
  reason_code: string | null;
  as_of_role: string;
  as_of_kind: string;
  as_of_value: string | null;
  temporal_json: string;
  freshness: string;
  freshness_reason: string | null;
  sort_as_of: string;
  source_id: string;
  source_account: string;
  metric: string;
  instrument: string;
  parser: string;
  observation_id: number;
  parse_run_id: number;
  fetch_artifact_id: number;
  amount_minor: string | null;
  amount_text: string | null;
  as_of: string | null;
  observed_at: string | null;
  measure_view: "balances" | "summaries";
  latest_in_group: number;
}

/**
 * Monitoring values of the store, in one row.
 *
 * These used to BE the snapshot identity, and they cannot carry it: moving an
 * artifact's adopted parse from 100 to 150 leaves `max(parse_run_id)` alone
 * while some unrelated run 900 exists, and two opposite changes leave a count
 * alone (01 §5). Since migration 0038 the change detector is
 * `core_source_revision` and the identity is the digest of the captured input;
 * these values stay as a cheap operational summary, and
 * `publishedHighWaterParseRunId` still pins the history window of a snapshot.
 */
export const PROJECTION_INPUTS_SQL = `SELECT
    (SELECT coalesce(max(parse_run_id),0) FROM published_parse_runs) AS published_high_water,
    (SELECT count(*) FROM observation_fetch_runs) AS visible_runs,
    (SELECT coalesce(max(id),0) FROM observation_fetch_runs) AS visible_high_water,
    (SELECT count(*) FROM entity_relations WHERE status='accepted') AS adopted_relations,
    (SELECT count(*) FROM decision_revisions) AS decision_revisions`;

export interface ProjectionInputsRow {
  published_high_water: number;
  visible_runs: number;
  visible_high_water: number;
  adopted_relations: number;
  decision_revisions: number;
}

/**
 * The declared relations of one projection build: of every relation triple
 * (kind, from_ref, to_ref) of the four kinds the projection turns into scope
 * relations, only its current row (ADR 0001's amendment of 2026-11-06).
 * Relation decisions are append-only, so a `relation.reject` after a
 * `relation.accept` is a second row of the same triple; reading every row
 * kept the withdrawn acceptance in force.
 *
 * The current row is the newest decision (`accepted`, `rejected` or
 * `released`), and only a triple with no decision at all reads its newest
 * proposal. A proposal never supersedes a decision: an agent or rule may
 * append a `proposed` row to any triple, and it must not withdraw an
 * acceptance any more than it may make one (INV07). "Newest" is the change
 * lifecycle's order of a relation's history (`created_at`, then `id`, newest
 * first; `packages/application/src/operations/targets.ts`).
 *
 * Rows stay in `id` order, so a store with one row per triple reads exactly
 * what the shipped text read. `bound` counts current triples: one row over it
 * is read so the caller refuses rather than cuts.
 *
 * Cost: the rows of the four kinds are read once, by a range of
 * `entity_relations_to` or `_from` on the kind, exactly the rows the shipped
 * text read, and ranked by one sort (as `LISTED_AS_SQL` ranks `listed_as`).
 * No index covers the whole triple, so a correlated newer-row check would
 * read every row sharing (kind, one ref) once per candidate: quadratic in a
 * long history of one triple, or in many triples onto one reference.
 */
export function projectionRelationsSql(bound: number): string {
  if (!Number.isSafeInteger(bound) || bound < 0)
    throw new Error("read-model: projection relation bound out of range");
  return `SELECT id, kind, from_ref, to_ref, status, decision_revision_id FROM (
  SELECT r.id, r.kind, r.from_ref, r.to_ref, r.status, r.decision_revision_id,
   row_number() OVER (PARTITION BY r.kind, r.from_ref, r.to_ref
    ORDER BY r.status<>'proposed' DESC, r.created_at DESC, r.id DESC) AS rank
  FROM entity_relations r
  WHERE r.kind IN ('same_account','connection_contains','account_has_pocket','statement_covers')
 ) WHERE rank=1 ORDER BY id LIMIT ${bound + 1}`;
}

/**
 * One page: `snapshot_id` and `row_seq > cursor` are the leading columns of
 * the unique order index, so the plan is a keyed range scan whose cost is the
 * page size plus the rows the filter rejects inside that range.
 */
export function projectionPageSql(
  snapshotId: string,
  scope: CollectionScope,
  limit: number,
  afterRowSeq: number,
): PageSql {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500)
    throw new Error("read-model: projection page limit out of range");
  if (!Number.isSafeInteger(afterRowSeq) || afterRowSeq < -1)
    throw new Error("read-model: projection cursor position out of range");
  const { where, args } = projectionPredicates(scope);
  return {
    sql: `SELECT ${PAGE_COLUMNS} FROM current_balance_projection
      WHERE snapshot_id = ?1 AND row_seq > ?2 AND (${where})${viewPredicate(scope)}
      ORDER BY row_seq LIMIT ${limit + 1}`,
    args: [snapshotId, afterRowSeq, ...args],
  };
}

/**
 * The v1 `/api/balances` latest list, served from the projection. Same order
 * (`balancesByScope`), same offset paging and same 500-row window as the
 * compatibility route it replaces, so a client cannot tell the two apart.
 */
export function projectionLegacyPageSql(
  snapshotId: string,
  scope: CollectionScope,
  offset: number,
  limit: number,
): PageSql {
  if (!Number.isSafeInteger(offset) || offset < 0)
    throw new Error("read-model: legacy projection offset out of range");
  const { where, args } = projectionPredicates(scope, { registryMetric: false });
  // Placeholders are positional throughout, so the bound order is the order
  // they appear in the text; mixing them with numbered ones would silently
  // reuse an argument.
  return {
    sql: `SELECT ${PAGE_COLUMNS} FROM current_balance_projection
      WHERE snapshot_id = ? AND (${where})${viewPredicate(scope)}
      ORDER BY source_id, source_account, metric, instrument, observation_id
      LIMIT ${limit} OFFSET ?`,
    args: [snapshotId, ...args, offset],
  };
}

/**
 * Adopted exact quantities of the metrics the caller declared summable, for
 * the whole filter scope rather than the page (AT67). The sum itself is done
 * in exact integer arithmetic outside SQL; SQLite never sees a financial
 * addition. One row over the bound so an oversized scope reports itself
 * unavailable instead of returning a partial subtotal (INV05).
 */
export function projectionSubtotalSql(
  snapshotId: string,
  scope: CollectionScope,
  metricIds: readonly string[],
): PageSql {
  const { where, args } = projectionPredicates(scope);
  const placeholders = metricIds.map(() => "?").join(",");
  return {
    sql: `SELECT unit_ref, subject_scope_key, source_id, source_account, metric_id,
        quantity_coefficient, quantity_scale
      FROM current_balance_projection
      WHERE snapshot_id = ?1 AND state='adopted' AND value_status='exact'
        AND metric_id IN (${placeholders || "NULL"}) AND (${where})${viewPredicate(scope)}
      ORDER BY row_seq LIMIT ${SUBTOTAL_ROW_BOUND + 1}`,
    args: [snapshotId, ...metricIds, ...args],
  };
}

/**
 * One latest measurement of the projection, in the columns the cash read
 * (`/api/v2/balances/cash`) groups by account: its subject, its metric and
 * unit, its stored decimal-v1 value, its adoption and freshness, and the
 * provider coordinates the organization reads. No evidence list, no temporal
 * record and no amount text: the cash read names the observation instead.
 */
export interface ProjectionMeasureRow {
  subject_scope_key: string;
  row_seq: number;
  observation_id: number;
  source_id: string;
  source_account: string;
  metric_id: string;
  unit_ref: string;
  value_status: ProjectionPageRow["value_status"];
  quantity_coefficient: string | null;
  quantity_scale: number | null;
  state: string;
  reason_code: string | null;
  freshness: string;
  freshness_reason: string | null;
  as_of: string | null;
}

/**
 * Every latest measurement of the filter scope, in the projection's order,
 * one row over `SUBTOTAL_ROW_BOUND` so an oversized scope is refused instead
 * of answered in part (INV05). The same scope and view predicates as the
 * subtotal, so the cash read and the known-assets subtotal read one set of
 * rows. Nothing is added up in SQL.
 */
export function projectionMeasureSql(snapshotId: string, scope: CollectionScope): PageSql {
  const { where, args } = projectionPredicates(scope);
  return {
    sql: `SELECT subject_scope_key, row_seq, observation_id, source_id, source_account,
        metric_id, unit_ref, value_status, quantity_coefficient, quantity_scale,
        state, reason_code, freshness, freshness_reason, as_of
      FROM current_balance_projection
      WHERE snapshot_id = ?1 AND (${where})${viewPredicate(scope)}
      ORDER BY row_seq LIMIT ${SUBTOTAL_ROW_BOUND + 1}`,
    args: [snapshotId, ...args],
  };
}

/**
 * Balance history as a keyset page. History is not a projection: it is the
 * append-only record of visible parse results, and it is pinned to the
 * snapshot's published high-water parse run so a publication that lands
 * between two pages cannot insert a row into a page already read. The order
 * is the effective time descending with the observation id as the tie-break,
 * which is the order `/api/balances` history uses today.
 */
const HISTORY_SORT = "COALESCE(history.as_of, history.observed_at, '')";
export function balanceHistoryKeysetSql(
  highWaterParseRunId: number,
  scope: CollectionScope,
  limit: number,
  cursor: { sortValue: string; id: number } | null,
): PageSql {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500)
    throw new Error("read-model: history page limit out of range");
  const { where, args } = scopePredicates(scope, [
    "source",
    "account",
    "instrument",
    "metric",
    "measureView",
  ]);
  // Positional placeholders throughout: the bound order is the order they
  // appear in the text, so the sort value is bound twice on purpose.
  const keyset = cursor ? " AND (sort_key < ? OR (sort_key = ? AND id < ?))" : "";
  return {
    sql: `SELECT * FROM (
        SELECT ${HISTORY_SORT} AS sort_key, history.*
        FROM (${BALANCE_HISTORY_SQL} WHERE b.parse_run_id <= ?) history
      )
      WHERE (${where})${keyset}
      ORDER BY sort_key DESC, id DESC LIMIT ${limit + 1}`,
    args: [
      highWaterParseRunId,
      ...args,
      ...(cursor ? [cursor.sortValue, cursor.sortValue, cursor.id] : []),
    ],
  };
}

/** Reason codes and freshness of the whole filter scope, for `dataCoverage`. */
export function projectionCoverageSql(snapshotId: string, scope: CollectionScope): PageSql {
  const { where, args } = projectionPredicates(scope);
  return {
    sql: `SELECT state, reason_code, freshness, count(*) AS count
      FROM current_balance_projection
      WHERE snapshot_id = ?1 AND (${where})${viewPredicate(scope)}
      GROUP BY state, reason_code, freshness`,
    args: [snapshotId, ...args],
  };
}
