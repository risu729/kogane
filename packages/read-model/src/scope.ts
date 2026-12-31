// Typed query scope: allow-listed filter columns, named ordering keys and
// explicit page limits. A query declares which scope keys it accepts; a key
// outside that list is a programming error, never a silently ignored input.

export type MeasureView = "balances" | "summaries";

export interface CollectionScope {
  source?: string;
  account?: string;
  instrument?: string;
  metric?: string;
  /** ISO date `YYYY-MM-DD`, validated by the HTTP layer before it reaches here. */
  from?: string;
  to?: string;
  /** Case-insensitive substring over description, counterparty, external id, source and account. */
  q?: string;
  measureView?: MeasureView;
}
export type ScopeKey = keyof CollectionScope;

/** Every scope key maps to fixed columns of the derived row; the request never names a column. */
export const SCOPE_COLUMNS = {
  source: "source_id",
  account: "source_account",
  instrument: "instrument",
  metric: "metric",
} as const;
const TEXT_SEARCH_COLUMNS = [
  "description",
  "counterparty",
  "external_id",
  "source_id",
  "source_account",
] as const;

/** Finalized bills ranked by payment month in card_statement_facts (CORE 0044). */
export function cardStatementTotalSql(source: string, parserName: string, metric: string): string {
  return `${metric} = 'credit_statement_payment_amount' AND (
                        (${source} = 'vpass' AND ${parserName} = 'vpass-statement-page')
                        OR (${source} = 'myjcb' AND ${parserName} = 'myjcb-credit-statement-total')
                      )`;
}

/** Mobile Suica reports a running balance after each posted movement, dated to the day. */
export function suicaBalanceSql(source: string, parserName: string, metric: string): string {
  return `(${source} = 'mobile-suica' AND ${parserName} = 'mobile-suica-sf-history'
                        AND ${metric} = 'sf_balance_after_transaction')`;
}

/**
 * The statement-month totals: the one audited period-total family in which
 * each statement month is its own fact, so a capture reports several of them
 * side by side (MyJCB's past-month payment amounts). The request-time
 * summaries view keeps every month of it rather than only its group's ranked
 * latest (`latestBalancesInner`), and the balance projection puts the month
 * in the family's scope key and adoption target (`statementMonthKey`), so
 * neither path folds one month into another and no month contends with
 * another (ADR 0001's amendment of 2026-12-01).
 */
const STATEMENT_MONTH_TOTAL = {
  sourceId: "myjcb",
  parserName: "myjcb-credit-past-month-balances",
  metric: "credit_statement_payment_amount",
} as const;

/** `STATEMENT_MONTH_TOTAL` over three SQL expressions; `parser` is `name@version`. */
export function statementMonthTotalSql(source: string, parser: string, metric: string): string {
  return `(${source} = '${STATEMENT_MONTH_TOTAL.sourceId}' AND ${parser} LIKE '${STATEMENT_MONTH_TOTAL.parserName}@%' AND ${metric} = '${STATEMENT_MONTH_TOTAL.metric}')`;
}

/** `STATEMENT_MONTH_TOTAL` over one row's provider coordinates; `parserName` has no version. */
export function isStatementMonthTotal(row: {
  sourceId: string;
  parserName: string;
  metric: string;
}): boolean {
  return (
    row.sourceId === STATEMENT_MONTH_TOTAL.sourceId &&
    row.parserName === STATEMENT_MONTH_TOTAL.parserName &&
    row.metric === STATEMENT_MONTH_TOTAL.metric
  );
}

/** Exact audited source/parser/metric families that are period totals rather than balances. */
export function periodMeasureSql(source: string, parser: string, metric: string): string {
  return `(${statementMonthTotalSql(source, parser, metric)} OR (${source} = 'v-point' AND ${parser} LIKE 'v-point-smfg-point@%' AND ${metric} = 'displayed_point_balance') OR (${source} = 'myjcb' AND ${parser} LIKE 'myjcb-jpoint-history@%' AND ${metric} IN ('jpoint_acquisition_earned','jpoint_acquisition_used','jpoint_acquisition_expired')) OR (${source} = 'vpass' AND ${parser} LIKE 'vpass-benefit-progress@%' AND ${metric} = 'reported_benefit_spending_yen'))`;
}

/**
 * True for a row whose `as_of` starts with a real calendar date
 * (`YYYY-MM-DD`): the only rows a `from`/`to` window can place. A null
 * `as_of`, a year-month, an impossible day and any other text make it NULL or
 * false, so `(CALENDAR_DATED_AS_OF) IS NOT 1` is its exact complement.
 */
export const CALENDAR_DATED_AS_OF = "date(substr(as_of,1,10), '+0 days') = substr(as_of,1,10)";

export interface Predicates {
  where: string;
  args: unknown[];
}

export function scopePredicates(scope: CollectionScope, allowed: readonly ScopeKey[]): Predicates {
  for (const key of Object.keys(scope) as ScopeKey[]) {
    if (scope[key] !== undefined && !allowed.includes(key))
      throw new Error(`read-model: scope key not allowed for this query: ${key}`);
  }
  const predicates: string[] = [];
  const args: unknown[] = [];
  if (scope.measureView) {
    const summary = periodMeasureSql("source_id", "parser", "metric");
    predicates.push(scope.measureView === "summaries" ? summary : `NOT ${summary}`);
  }
  for (const key of ["source", "account", "instrument", "metric"] as const) {
    const value = scope[key];
    if (value !== undefined) {
      predicates.push(`${SCOPE_COLUMNS[key]} = ?`);
      args.push(value);
    }
  }
  if (scope.from || scope.to) {
    // Only rows whose as_of starts with a real calendar date take part in a range.
    predicates.push(CALENDAR_DATED_AS_OF);
    if (scope.from) {
      predicates.push("substr(as_of,1,10) >= ?");
      args.push(scope.from);
    }
    if (scope.to) {
      predicates.push("substr(as_of,1,10) <= ?");
      args.push(scope.to);
    }
  }
  if (scope.q) {
    predicates.push(
      "(" +
        TEXT_SEARCH_COLUMNS.map(
          (column) => `instr(lower(coalesce(${column},'')), lower(?)) > 0`,
        ).join(" OR ") +
        ")",
    );
    args.push(...Array<string>(TEXT_SEARCH_COLUMNS.length).fill(scope.q));
  }
  return { where: predicates.join(" AND ") || "1", args };
}

/** Stable, total orderings: every key ends in the row id so paging is deterministic. */
export const ORDER_KEYS = {
  transactionsByDateDesc: "COALESCE(as_of, '') DESC, id DESC",
  balancesByScope: "source_id, source_account, metric, instrument, id",
  balanceHistoryByDateDesc: "COALESCE(as_of, observed_at, '') DESC, id DESC",
  positionsByScope: "source_id, source_account, security_code, id",
  artifactsByIdDesc: "a.id DESC",
} as const;
export type OrderKey = keyof typeof ORDER_KEYS;

/** One page plus one row, so the caller can report truncation without a count query. */
export const PAGE_LIMIT = 501;
/** The complete bounded candidate set for grouping callers; one row over the bound. */
export const CANDIDATE_LIMIT = 5001;
/** No list result may exceed this many rows; larger results are refused, never silently cut. */
export const RESULT_BOUND = 5000;
/** GLOBAL PASS empty-month notices reported per read, plus one row so truncation is visible. */
export const GLOBAL_PASS_NOTICE_LIMIT = 100;
export type PageLimit = typeof PAGE_LIMIT | typeof CANDIDATE_LIMIT;

export interface PageSql {
  sql: string;
  args: unknown[];
}

/**
 * Apply scope to the complete derived result, then order and page it. The
 * scope is applied after the inner query's grouping and ranking, so a filter
 * never removes a witness before its group is ranked.
 */
export function pagedCollection(
  inner: string,
  scope: CollectionScope,
  allowed: readonly ScopeKey[],
  order: OrderKey,
  limit: PageLimit,
  offset: number,
): PageSql {
  if (!Number.isSafeInteger(offset) || offset < 0)
    throw new Error("read-model: offset must be a non-negative safe integer");
  const { where, args } = scopePredicates(scope, allowed);
  return {
    sql: `SELECT * FROM (${inner})
      WHERE ${where}
      ORDER BY ${ORDER_KEYS[order]} LIMIT ${limit} OFFSET ?`,
    args: [...args, offset],
  };
}
