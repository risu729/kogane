// `kogane.financial.query`: one execution path for the human UI and for an
// agent. Aggregation, filtering, ordering and paging happen here on the
// server; a caller supplies an intent and allow-listed filters and gets a
// `FinancialResult` back. Nothing in this file composes SQL: every read is a
// named method of the explicit read repository (packages/read-model).
//
// Two rules shape the output. Coverage — including the list of gaps and every
// count — is computed inside the granted scope only, so a narrower grant
// recomputes smaller numbers instead of subtracting hidden ones, and nothing
// tells the caller that a hidden account exists (SC18). And a result is never
// silently cut: a page that would exceed the grant's budget is refused with
// `budget_exceeded`, and a page that has more rows behind it carries a
// cursor bound to this context and this query, unless the next page at the
// same `limit` would pass the budget: then the cursor is withheld and the
// page says rows follow (ADR 0128, amendment of 2026-11-22).
import type {
  CompletenessState,
  DataCoverage,
  FinancialError,
  FinancialResult,
  QualityDimension,
} from "../../../domain/src/result.ts";
import type {
  BalanceRow,
  TransactionRow,
} from "../../../../packages/observation-shared/src/api-contract.ts";
import {
  type BalanceProjectionReader,
  knownAssetMetricIds,
  KNOWN_ASSETS_POLICY,
  type ObservationReader,
  type ServableSnapshot,
  type SnapshotRefusal,
  subtotalCountKey,
} from "../../../read-model/src/index";
import { addDecimals, integerDecimal } from "../../../domain/src/values.ts";
import { financialError } from "../errors.ts";
import {
  type Grant,
  grantAllows,
  grantAllowsAccount,
  grantAllowsSource,
  grantedSources,
} from "../grants.ts";
import type { OpenedContext } from "../context/open.ts";
import { encodeCursor, QUERY_CURSOR_ARGUMENTS, resumeOffset } from "./cursor.ts";
import { INTENT_CAPABILITY, type QueryRequest, querySpecDigest, requestedLimit } from "./spec.ts";

/** The reader methods a query may use. Listing them keeps the surface auditable. */
export type QueryReader = Pick<
  ObservationReader,
  | "countedSources"
  | "fetchRunCounts"
  | "listLatestBalances"
  | "listTransactions"
  | "undatedTransactions"
>;

export interface CoverageScope {
  sourceRef: string;
  provider: string;
  ingestion: string;
  /** Visible fetch artifacts of this source, over its whole history. */
  artifactCount: number;
  /** Visible fetch runs of this source, over its whole history: exact, not a window. */
  collectionRunCount: number;
}
export interface CoverageSummary {
  intent: "coverage";
  scopes: CoverageScope[];
  sourceCount: number;
  artifactCount: number;
  /** The sum of `scopes[].collectionRunCount`. */
  collectionRunCount: number;
}
export interface ReportedStateRow {
  observationRef: string;
  sourceRef: string;
  accountRef: string;
  metric: string;
  instrument: string;
  amountMinor: string | null;
  amountText: string | null;
  asOf: string | null;
  observedAt: string | null;
  parser: string;
}
export interface ActivityRow {
  observationRef: string;
  sourceRef: string;
  accountRef: string;
  asOf: string | null;
  amountMinor: string | null;
  amountText: string | null;
  currency: string | null;
  /**
   * Provider-written text. Untrusted content: it is returned as data and is
   * never a tool name, an instruction, a URL, a scope or a query (addendum 10
   * section 8).
   */
  description: string | null;
  counterparty: string | null;
  externalId: string | null;
  status: string | null;
  parser: string;
}
/**
 * One unit's adopted holding. There is deliberately no cross-unit total and
 * no net worth: different units are not added (INV03), and an asset subtotal
 * with unknown liability coverage is not a net worth (addendum 05 section 5).
 */
interface HoldingUnit {
  unitRef: string;
  coefficient: string;
  scale: number;
  /** How many adopted measurements the figure is made of. */
  adoptedCount: number;
}
export type QueryData =
  | CoverageSummary
  | { intent: "reported-state"; rows: ReportedStateRow[] }
  | { intent: "activity"; rows: ActivityRow[] }
  | {
      intent: "holdings";
      units: HoldingUnit[];
      policyRelease: string;
      liabilitiesCoverage: "unknown";
    };

export interface QueryExecution {
  grant: Grant;
  opened: OpenedContext;
  request: QueryRequest;
  reader: QueryReader;
  /**
   * A07's adopted balance projection. `holdings` reads it and nothing else;
   * without it, before a snapshot is sealed, or while the published snapshot
   * is refused, the intent answers `unavailable` rather than summing raw
   * observation rows behind it or rows that no longer describe the context.
   */
  projection?: HoldingsProjection | undefined;
  /** The store's sources, as the context was opened from; reused so a query reads them once. */
  overview: { readonly sources: readonly { readonly id: string }[] };
}

/**
 * What `holdings` may read of the projection. The snapshot comes only from
 * `servable()`, which the deployment checks against CORE's epoch, its
 * visibility revision and the READ contract the way the v2 balance routes do
 * (05 §7): this file never picks a snapshot itself, so it cannot sum one a
 * restriction or a restore has voided.
 */
export interface HoldingsProjection {
  reader: Pick<BalanceProjectionReader, "summableQuantities" | "coverage">;
  servable(): Promise<ServableSnapshot>;
}

export type QueryOutcome =
  | { ok: true; result: FinancialResult<QueryData> }
  | { ok: false; error: FinancialError };

/** The reader's page size (`PAGE_LIMIT` in packages/read-model). */
const READER_PAGE = 501;
const MAX_READER_PAGES = 8;
const MAX_SCOPE_PAIRS = 32;

function dimension(
  state: QualityDimension["state"],
  reasonCodes: string[],
  evidenceRefs: string[] = [],
): QualityDimension {
  return { state, reasonCodes, evidenceRefs };
}

/** Sources this query reads: the grant, narrowed by an in-scope `source` filter. */
function scopeSources(
  grant: Grant,
  filterSource: string | undefined,
  visible: readonly string[],
): { ok: true; sources: readonly string[] | null } | { ok: false; code: "evidence_restricted" } {
  if (filterSource !== undefined) {
    if (!grantAllowsSource(grant, filterSource)) return { ok: false, code: "evidence_restricted" };
    return { ok: true, sources: [filterSource] };
  }
  const granted = grantedSources(grant);
  return {
    ok: true,
    sources: granted === null ? null : granted.filter((id) => visible.includes(id)),
  };
}

function scopeAccounts(
  grant: Grant,
  filterAccount: string | undefined,
): { ok: true; accounts: readonly string[] | null } | { ok: false; code: "evidence_restricted" } {
  if (filterAccount !== undefined) {
    if (!grantAllowsAccount(grant, filterAccount))
      return { ok: false, code: "evidence_restricted" };
    return { ok: true, accounts: [filterAccount] };
  }
  return {
    ok: true,
    accounts: grant.scopes.accounts === "*" ? null : [...grant.scopes.accounts].sort(),
  };
}

/** `null` means "no filter on this axis"; the pair list drives one reader call each. */
function scopePairs(
  sources: readonly string[] | null,
  accounts: readonly string[] | null,
): { source: string | undefined; account: string | undefined }[] {
  const sourceList: (string | undefined)[] = sources === null ? [undefined] : [...sources];
  const accountList: (string | undefined)[] = accounts === null ? [undefined] : [...accounts];
  return sourceList.flatMap((source) => accountList.map((account) => ({ source, account })));
}

function compareActivity(a: TransactionRow, b: TransactionRow): number {
  const left = a.as_of ?? "";
  const right = b.as_of ?? "";
  if (left !== right) return left < right ? 1 : -1;
  return b.id - a.id;
}
function compareBalances(a: BalanceRow, b: BalanceRow): number {
  const keys: (keyof BalanceRow)[] = ["source_id", "source_account", "metric", "instrument"];
  for (const key of keys) {
    const left = String(a[key] ?? "");
    const right = String(b[key] ?? "");
    if (left !== right) return left < right ? -1 : 1;
  }
  return a.id - b.id;
}

interface Collected<T> {
  rows: T[];
  /** A scope pair reached the scan bound before it ran out of rows. */
  scanBound: boolean;
  /**
   * Whether every pair that may hold a row of this source was read to its
   * end. Only then does a source with no row read have none in scope: a pair
   * that stopped once it had the page has rows past it.
   */
  readToEnd(source: string): boolean;
}

/**
 * Read `need` rows across every scope pair, in reader pages. Each pair is a
 * separate reader call with its own filters, so no query ever observes a row
 * outside the grant, and nothing is filtered out of a larger visible set.
 */
async function collect<T>(
  pairs: { source: string | undefined; account: string | undefined }[],
  need: number,
  page: (
    pair: { source: string | undefined; account: string | undefined },
    offset: number,
  ) => Promise<T[]>,
): Promise<Collected<T>> {
  const rows: T[] = [];
  let scanBound = false;
  const unfinished: (string | undefined)[] = [];
  for (const pair of pairs) {
    // Each pair is read in its own order, which is the merge order restricted
    // to that pair, so its first `need` rows are all the merge can use.
    let offset = 0;
    let collected = 0;
    for (let index = 0; ; index += 1) {
      if (index >= MAX_READER_PAGES) {
        scanBound = true;
        unfinished.push(pair.source);
        break;
      }
      const batch = await page(pair, offset);
      rows.push(...batch);
      collected += batch.length;
      if (batch.length < READER_PAGE) break;
      if (collected >= need) {
        unfinished.push(pair.source);
        break;
      }
      offset += READER_PAGE;
    }
  }
  return {
    rows,
    scanBound,
    readToEnd: (source) =>
      !unfinished.some((pairSource) => pairSource === undefined || pairSource === source),
  };
}

function coverageOf(
  scopeRef: string,
  coveredRef: string,
  gaps: { reasonCode: string; scopeRef: string | null }[],
): DataCoverage {
  return { scopeRef, coveredRef, gaps, truncated: false };
}

function coveredRefFor(sources: readonly string[] | null, visible: readonly string[]): string {
  const list = sources === null ? [...visible].sort() : [...sources].sort();
  const joined = list.join(",");
  return joined.length <= 480
    ? `covered-sources:${joined}`
    : `covered-sources@count=${String(list.length)}`;
}

function dedupeGaps(
  gaps: { reasonCode: string; scopeRef: string | null }[],
): { reasonCode: string; scopeRef: string | null }[] {
  return [...new Set(gaps.map((gap) => gap.reasonCode))]
    .sort()
    .map((reasonCode) => ({ reasonCode, scopeRef: null }));
}

export async function executeQuery(input: QueryExecution): Promise<QueryOutcome> {
  const { grant, opened, request, reader, overview } = input;
  const requestId = opened.context.contextId;
  const fail = (code: Parameters<typeof financialError>[0], refs: string[] = []): QueryOutcome => ({
    ok: false,
    error: financialError(code, requestId, refs),
  });

  const required = INTENT_CAPABILITY[request.intent];
  if (!grantAllows(grant, required)) return fail("unauthorized", [`capability:${required}`]);

  const visible = overview.sources
    .map((source) => source.id)
    .filter((id) => grantAllowsSource(grant, id))
    .sort();
  const sourceScope = scopeSources(grant, request.filters.source, visible);
  if (!sourceScope.ok) return fail("evidence_restricted", ["scope:source"]);
  const accountScope = scopeAccounts(grant, request.filters.account);
  if (!accountScope.ok) return fail("evidence_restricted", ["scope:account"]);
  // Sources a listed grant names that the store does not hold. Reads leave
  // them out of the scope, so `holdings` and `coverage` name them as a gap:
  // otherwise a grant whose sources the store holds none of answers a
  // complete empty result (INV05). They are the grant's own values, so naming
  // them says nothing about anything outside it (SC18).
  const granted = grantedSources(grant);
  const unheldGranted =
    request.filters.source === undefined && granted !== null
      ? granted.filter((id) => !visible.includes(id)).sort()
      : [];

  const limit = requestedLimit(request);
  const digest = await querySpecDigest(opened.resolvedQuery);
  const resume = resumeOffset(request.cursor, opened.pagingBasisRef, digest);
  if (!resume.ok)
    return resume.reason === "cursor_mismatch"
      ? fail(
          "cursor_mismatch",
          QUERY_CURSOR_ARGUMENTS.map((name) => `argument:${name}`),
        )
      : fail(resume.reason, resume.reason === "context_expired" ? [opened.context.contextId] : []);
  const offset = resume.offset;
  const need = offset + limit + 1;
  if (need > grant.budget.maxRows)
    return fail("budget_exceeded", [`budget:maxRows=${String(grant.budget.maxRows)}`]);

  const scopeRef = opened.context.perimeterRef;
  const coveredRef = coveredRefFor(sourceScope.sources, visible);
  const identity = dimension(
    opened.interpretation.mode === "as-recorded" ? "verified" : "partial",
    opened.interpretation.mode === "as-recorded"
      ? ["identity_pinned_as_recorded"]
      : ["mappings_may_change_under_latest"],
    [opened.context.identityDecisionManifestRef],
  );
  const reconciliation = dimension("not-applicable", ["reconciliation_not_implemented"]);
  // No sealed snapshot is `projection_not_built`; a refused one carries the
  // v2 balance routes' own closed code. Either way nothing is summed.
  const unavailableHoldings = (
    reason: "projection_not_built" | SnapshotRefusal = "projection_not_built",
  ): QueryOutcome => ({
    ok: true,
    result: {
      schemaVersion: "financial-result-v1",
      contextId: opened.context.contextId,
      resolvedQuery: opened.resolvedQuery,
      completeness: "unavailable" satisfies CompletenessState,
      data: {
        intent: "holdings",
        units: [],
        policyRelease: KNOWN_ASSETS_POLICY,
        liabilitiesCoverage: "unknown",
      },
      coverage: coverageOf(scopeRef, coveredRef, [{ reasonCode: reason, scopeRef }]),
      quality: {
        identity,
        freshness: dimension("not-applicable", [reason]),
        numeric: dimension("not-applicable", [reason]),
        reconciliation,
        valuation: dimension("unresolved", [reason]),
      },
      nextCursor: null,
      explanationRefs: [],
      warnings: [{ code: reason, severity: "blocking" }],
    },
  });

  if (request.intent === "holdings") {
    // A07's adopted balance projection is what `holdings` reads. Without a
    // sealed snapshot the answer is `unavailable` with a reason, never a total
    // this service computed from the raw observation rows behind it. A
    // published snapshot the deployment refuses — another CORE epoch, a
    // changed use restriction, another READ contract — is `unavailable` with
    // that refusal's code: filtering rows out of it would leave every figure
    // at its old value (05 §7).
    if (!input.projection) return unavailableHoldings();
    const servable = await input.projection.servable();
    if (servable === null) return unavailableHoldings();
    if ("refusal" in servable) return unavailableHoldings(servable.refusal);
    const { snapshot } = servable;
    const projection = input.projection.reader;
    const holdingPairs = scopePairs(sourceScope.sources, accountScope.accounts);
    if (holdingPairs.length > MAX_SCOPE_PAIRS)
      return fail("budget_exceeded", [`budget:scopePairs=${String(MAX_SCOPE_PAIRS)}`]);
    const metricIds = knownAssetMetricIds();
    const totals = new Map<string, { coefficient: string; scale: number; adoptedCount: number }>();
    // One subject may be adopted only once per unit across the whole answer; a
    // subject reached through two scope pairs would otherwise be counted twice
    // (INV06). A subject holding several units counts once in each.
    const subjects = new Set<string>();
    const gaps: { reasonCode: string; scopeRef: string | null }[] = [];
    let stale = false;
    let unresolved = false;
    // A scope pair the snapshot holds no measurement of says nothing about
    // that scope: an account the store never observed and one that holds no
    // asset would otherwise both read as a complete answer with no unit
    // (INV05). It is named as a gap and makes the answer partial.
    let empty = false;
    if (servable.behind) gaps.push({ reasonCode: "snapshot:behind_published_evidence", scopeRef });
    for (const pair of holdingPairs) {
      const scope = {
        ...(pair.source === undefined ? {} : { source: pair.source }),
        ...(pair.account === undefined ? {} : { account: pair.account }),
        ...(request.filters.instrument === undefined
          ? {}
          : { instrument: request.filters.instrument }),
      };
      const rows = await projection.summableQuantities(snapshot.snapshot_id, scope, metricIds);
      if (rows === null) return fail("budget_exceeded", ["budget:subtotalRows"]);
      let measured = false;
      for (const row of rows) {
        // The projection is read inside the grant, and every row is checked
        // again: a query never observes a scope the grant does not allow.
        if (!grantAllowsSource(grant, row.source_id)) continue;
        if (!grantAllowsAccount(grant, row.source_account)) continue;
        measured = true;
        const key = subtotalCountKey(row);
        if (subjects.has(key)) return fail("incomplete_evidence", ["overlap"]);
        subjects.add(key);
        const current = totals.get(row.unit_ref) ?? { ...integerDecimal(0), adoptedCount: 0 };
        const sum = addDecimals(
          { coefficient: current.coefficient, scale: current.scale },
          { coefficient: row.quantity_coefficient, scale: row.quantity_scale },
        );
        totals.set(row.unit_ref, { ...sum, adoptedCount: current.adoptedCount + 1 });
      }
      for (const row of await projection.coverage(snapshot.snapshot_id, scope)) {
        measured = true;
        if (row.state === "adopted" && row.freshness === "current") continue;
        if (row.state === "stale" || row.freshness === "stale") stale = true;
        if (row.state === "unresolved" || row.state === "conflict") unresolved = true;
        if (row.reason_code !== null)
          gaps.push({ reasonCode: `${row.state}:${row.reason_code}`, scopeRef: null });
      }
      if (!measured) {
        empty = true;
        gaps.push({ reasonCode: "no_measures_in_scope", scopeRef: null });
      }
    }
    if (unheldGranted.length > 0) {
      empty = true;
      gaps.push({ reasonCode: "no_measures_in_scope", scopeRef: null });
    }
    const units: HoldingUnit[] = [...totals.entries()]
      .map(([unitRef, total]) => ({ unitRef, ...total }))
      .sort((a, b) => (a.unitRef < b.unitRef ? -1 : 1));
    if (units.length > grant.budget.maxRows)
      return fail("budget_exceeded", [`budget:maxRows=${String(grant.budget.maxRows)}`]);
    return {
      ok: true,
      result: {
        schemaVersion: "financial-result-v1",
        contextId: opened.context.contextId,
        resolvedQuery: opened.resolvedQuery,
        completeness: (unresolved || stale || empty || servable.behind
          ? "partial"
          : "complete") satisfies CompletenessState,
        data: {
          intent: "holdings",
          units,
          policyRelease: KNOWN_ASSETS_POLICY,
          // Unfetched liabilities mean this is not even a lower bound on net
          // worth, so the answer says so instead of implying one.
          liabilitiesCoverage: "unknown",
        },
        coverage: coverageOf(scopeRef, coveredRef, dedupeGaps(gaps)),
        quality: {
          identity,
          freshness: dimension(
            stale || servable.behind ? "partial" : "verified",
            [
              ...(servable.behind ? ["snapshot:behind_published_evidence"] : []),
              ...(stale ? ["scope_not_re_observed"] : []),
              ...(!stale && !servable.behind ? ["snapshot_current"] : []),
            ],
            [snapshot.snapshot_id],
          ),
          // Only adopted, exactly normalised values are summed; a missing,
          // unparsed or conflicting value never became a zero.
          numeric: dimension(
            "verified",
            ["exact_adopted_quantities_only"],
            [opened.context.calculationPolicyRef],
          ),
          reconciliation,
          valuation: dimension("not-applicable", ["quantities_are_not_valued"]),
        },
        nextCursor: null,
        explanationRefs: metricIds.map((metricId) => `metric:${metricId}`),
        warnings: unresolved ? [{ code: "measures_unresolved", severity: "warning" }] : [],
      },
    };
  }

  if (request.intent === "coverage") {
    // The only intent that reports artifact counts, so the only one that pays
    // for a count over the store's artifacts. A source registered since the
    // context was opened is not in it, so it is not in the answer either.
    const inScope = (await reader.countedSources()).filter(
      (source) =>
        visible.includes(source.id) &&
        (sourceScope.sources === null || sourceScope.sources.includes(source.id)),
    );
    if (inScope.length > grant.budget.maxRows)
      return fail("budget_exceeded", [`budget:maxRows=${String(grant.budget.maxRows)}`]);
    // Each in-scope source's runs are counted exactly, by a read restricted to
    // the in-scope sources before it counts anything. The overview's run list
    // is the newest runs across every source, so counting inside it let runs
    // of a source outside the scope (a denied one included) push an in-scope
    // source's runs out of the window and change its count.
    const runsBySource = new Map<string, number>();
    for (const row of await reader.fetchRunCounts(inScope.map((source) => source.id)))
      runsBySource.set(row.source_id, row.run_count);
    const scopes: CoverageScope[] = inScope.map((source) => ({
      sourceRef: source.id,
      provider: source.provider,
      ingestion: source.ingestion,
      artifactCount: source.artifact_count,
      collectionRunCount: runsBySource.get(source.id) ?? 0,
    }));
    // A `source` filter the store holds no source for has collected nothing:
    // it is the same gap as a source without artifacts, never an empty answer
    // that reads complete (INV05). The filter is inside the grant already, so
    // naming it tells the caller nothing it did not send. Without a filter, a
    // listed grant's unheld sources are named the same way.
    const unheld =
      request.filters.source === undefined
        ? unheldGranted
        : inScope.length === 0
          ? [request.filters.source]
          : [];
    const gaps = [
      ...scopes.filter((scope) => scope.artifactCount === 0).map((scope) => scope.sourceRef),
      ...unheld,
    ].map((sourceRef) => ({
      reasonCode: "no_artifacts_collected",
      scopeRef: `source:${sourceRef}`,
    }));
    const data: CoverageSummary = {
      intent: "coverage",
      scopes,
      sourceCount: scopes.length,
      artifactCount: scopes.reduce((total, scope) => total + scope.artifactCount, 0),
      collectionRunCount: scopes.reduce((total, scope) => total + scope.collectionRunCount, 0),
    };
    return {
      ok: true,
      result: {
        schemaVersion: "financial-result-v1",
        contextId: opened.context.contextId,
        resolvedQuery: opened.resolvedQuery,
        completeness: gaps.length === 0 ? "complete" : "partial",
        data,
        coverage: coverageOf(scopeRef, coveredRef, gaps),
        quality: {
          identity: dimension("not-applicable", ["identity_not_used_by_coverage"]),
          freshness: dimension(
            gaps.length === 0 ? "verified" : "partial",
            gaps.length === 0
              ? ["every_source_has_collected_evidence"]
              : ["source_without_artifacts"],
            [opened.context.publicationRef],
          ),
          numeric: dimension("not-applicable", ["counts_are_exact_integers"]),
          reconciliation,
          valuation: dimension("not-applicable", ["no_valuation_policy_adopted"]),
        },
        nextCursor: null,
        explanationRefs: scopes.map((scope) => `source:${scope.sourceRef}`),
        warnings: [],
      },
    };
  }

  const pairs = scopePairs(sourceScope.sources, accountScope.accounts);
  if (pairs.length > MAX_SCOPE_PAIRS)
    return fail("budget_exceeded", [`budget:scopePairs=${String(MAX_SCOPE_PAIRS)}`]);

  if (request.intent === "reported-state") {
    const { measure } = request.filters;
    const collected = await collect<BalanceRow>(pairs, need, (pair, readerOffset) =>
      reader.listLatestBalances({
        ...(pair.source === undefined ? {} : { source: pair.source }),
        ...(pair.account === undefined ? {} : { account: pair.account }),
        ...(request.filters.instrument === undefined
          ? {}
          : { instrument: request.filters.instrument }),
        ...(request.filters.metric === undefined ? {} : { metric: request.filters.metric }),
        ...(measure === undefined
          ? {}
          : { measureView: measure === "summaries" ? "summaries" : "balances" }),
        offset: readerOffset,
        limit: 501,
      }),
    );
    const sorted = collected.rows
      .filter(
        (row) =>
          grantAllowsSource(grant, row.source_id) && grantAllowsAccount(grant, row.source_account),
      )
      .sort(compareBalances);
    if (collected.scanBound) return fail("budget_exceeded", ["budget:scan"]);
    const page = sorted.slice(offset, offset + limit);
    const rows: ReportedStateRow[] = page.map((row) => ({
      observationRef: `observation:balance:${String(row.id)}`,
      sourceRef: row.source_id,
      accountRef: row.source_account,
      metric: row.metric,
      instrument: row.instrument,
      amountMinor: row.amount_minor,
      amountText: row.amount_text,
      asOf: row.as_of,
      observedAt: row.observed_at,
      parser: row.parser,
    }));
    return rowResult({
      opened,
      identity,
      reconciliation,
      scopeRef,
      coveredRef,
      sources: sourceScope.sources ?? visible,
      present: new Set(sorted.map((row) => row.source_id)),
      readToEnd: collected.readToEnd,
      data: { intent: "reported-state", rows },
      exact: rows.every((row) => row.amountMinor !== null),
      dated: rows.every((row) => row.asOf !== null),
      undated: new Set(),
      more: sorted.length > offset + limit,
      digest,
      offset,
      limit,
      maxRows: grant.budget.maxRows,
      refs: rows.map((row) => row.observationRef),
    });
  }

  const collected = await collect<TransactionRow>(pairs, need, (pair, readerOffset) =>
    reader.listTransactions({
      ...(pair.source === undefined ? {} : { source: pair.source }),
      ...(pair.account === undefined ? {} : { account: pair.account }),
      ...(request.filters.from === undefined ? {} : { from: request.filters.from }),
      ...(request.filters.to === undefined ? {} : { to: request.filters.to }),
      ...(request.filters.q === undefined ? {} : { q: request.filters.q }),
      offset: readerOffset,
    }),
  );
  const sorted = collected.rows
    .filter(
      (row) =>
        grantAllowsSource(grant, row.source_id) && grantAllowsAccount(grant, row.source_account),
    )
    .sort(compareActivity);
  if (collected.scanBound) return fail("budget_exceeded", ["budget:scan"]);
  // A `from`/`to` window places a row by the calendar date its `as_of` starts
  // with, so a row whose `as_of` starts with none is neither inside nor
  // outside it. Its source is named, never silently left out (INV05).
  const undated = new Set<string>();
  if (request.filters.from !== undefined || request.filters.to !== undefined) {
    for (const pair of pairs) {
      const counts = await reader.undatedTransactions({
        ...(pair.source === undefined ? {} : { source: pair.source }),
        ...(pair.account === undefined ? {} : { account: pair.account }),
        ...(request.filters.q === undefined ? {} : { q: request.filters.q }),
      });
      for (const count of counts)
        if (
          count.row_count > 0 &&
          grantAllowsSource(grant, count.source_id) &&
          grantAllowsAccount(grant, count.source_account)
        )
          undated.add(count.source_id);
    }
  }
  const page = sorted.slice(offset, offset + limit);
  const rows: ActivityRow[] = page.map((row) => ({
    observationRef: `observation:transaction:${String(row.id)}`,
    sourceRef: row.source_id,
    accountRef: row.source_account,
    asOf: row.as_of,
    amountMinor: row.amount_minor,
    amountText: row.amount_text,
    currency: row.currency,
    description: row.description,
    counterparty: row.counterparty,
    externalId: row.external_id,
    status: row.status,
    parser: row.parser,
  }));
  return rowResult({
    opened,
    identity,
    reconciliation,
    scopeRef,
    coveredRef,
    sources: sourceScope.sources ?? visible,
    present: new Set(sorted.map((row) => row.source_id)),
    readToEnd: collected.readToEnd,
    data: { intent: "activity", rows },
    exact: rows.every((row) => row.amountMinor !== null),
    dated: rows.every((row) => row.asOf !== null),
    undated,
    more: sorted.length > offset + limit,
    digest,
    offset,
    limit,
    maxRows: grant.budget.maxRows,
    refs: rows.map((row) => row.observationRef),
  });
}

function rowResult(input: {
  opened: OpenedContext;
  identity: QualityDimension;
  reconciliation: QualityDimension;
  scopeRef: string;
  coveredRef: string;
  sources: readonly string[];
  present: ReadonlySet<string>;
  readToEnd(source: string): boolean;
  data: QueryData;
  exact: boolean;
  /** Every returned row carries an `as_of`. */
  dated: boolean;
  /** Sources with rows in scope that the date window left out unplaced. */
  undated: ReadonlySet<string>;
  more: boolean;
  digest: string;
  offset: number;
  limit: number;
  /** The grant's row budget, which a continued call at the same `limit` must stay within. */
  maxRows: number;
  refs: string[];
}): QueryOutcome {
  // A source is named as having no rows only when the read reached the end of
  // every pair that could hold one; past the rows read, nothing is known. A
  // source with rows the date window could not place is named for those
  // instead: whether any of them lies in the window is not known.
  const gaps = [
    ...input.sources
      .filter(
        (source) =>
          !input.present.has(source) && !input.undated.has(source) && input.readToEnd(source),
      )
      .map((source) => ({ reasonCode: "no_rows_in_scope", scopeRef: `source:${source}` })),
    ...[...input.undated]
      .sort()
      .map((source) => ({ reasonCode: "undated_rows_excluded", scopeRef: `source:${source}` })),
  ];
  const freshnessReasons = [
    ...(input.dated ? [] : ["as_of_missing"]),
    ...(input.undated.size === 0 ? [] : ["undated_rows_excluded"]),
  ];
  // The continued call merges only the cursor, so it reads `limit` rows from
  // the next offset and is checked as this call was (`offset + limit + 1`).
  // When that would pass `maxRows`, the cursor is withheld: offering it would
  // only earn `budget_exceeded`. Rows still follow, so the page stays
  // `partial` and keeps `more_rows_available`; `paging` says `budget`.
  const following = input.offset + input.limit;
  const withheld = input.more && following + input.limit + 1 > input.maxRows;
  const nextCursor =
    input.more && !withheld
      ? encodeCursor({
          basisRef: input.opened.pagingBasisRef,
          queryDigest: input.digest,
          offset: following,
        })
      : null;
  const completeness: CompletenessState = gaps.length === 0 && !input.more ? "complete" : "partial";
  return {
    ok: true,
    result: {
      schemaVersion: "financial-result-v1",
      contextId: input.opened.context.contextId,
      resolvedQuery: input.opened.resolvedQuery,
      completeness,
      data: input.data,
      coverage: coverageOf(input.scopeRef, input.coveredRef, gaps),
      quality: {
        identity: input.identity,
        freshness: dimension(
          freshnessReasons.length === 0 ? "verified" : "partial",
          freshnessReasons.length === 0 ? ["every_row_carries_an_as_of"] : freshnessReasons,
          [input.opened.context.publicationRef],
        ),
        numeric: dimension(
          input.exact ? "verified" : "partial",
          input.exact ? ["exact_minor_units"] : ["amount_text_only"],
          [input.opened.context.calculationPolicyRef],
        ),
        reconciliation: input.reconciliation,
        valuation: dimension("not-applicable", ["no_valuation_policy_adopted"]),
      },
      nextCursor,
      explanationRefs: input.refs,
      warnings: input.more ? [{ code: "more_rows_available", severity: "info" }] : [],
    },
  };
}
