// ObservationReader over any SqlExecutor. The bound on list results and the
// mapping from rows to contract types happen here once, for every query.

import type {
  ArtifactDetail,
  FilterOptions,
  ObservationDetail,
  Overview,
  ParseRunDetail,
  PositionWithValuations,
  UnitUpdateSummary,
} from "../../../packages/observation-shared/src/api-contract";
import { OBSERVATION_TABLES, type ObservationKind } from "./concepts";
import {
  type ArtifactDetailSqlRow,
  type ArtifactSqlRow,
  artifactDetailArtifact,
  artifactRow,
  type BalanceHistorySqlRow,
  type BalanceSqlRow,
  balanceHistoryRow,
  balanceRow,
  observationSummary,
  type OverviewFetchRunSqlRow,
  type OverviewParseRunSqlRow,
  type OverviewSourceSqlRow,
  overviewFetchRun,
  overviewParseRun,
  overviewSource,
  type ParseRunSqlRow,
  parseRunDetail,
  type PositionSqlRow,
  positionRow,
  type ProvenanceSqlRow,
  provenance,
  type TransactionSqlRow,
  transactionRow,
  type UnitUpdateSqlRow,
  unitUpdateSummary,
  type ValuationSqlRow,
  valuationRow,
} from "./mappers";
import {
  type ContextRecords,
  type ObservationReader,
  type ParsingHealth,
  type PublicationMarks,
  type RawDownload,
  type ReaderOptions,
  ResultLimitExceededError,
  type SourceFetchRunCount,
  type SourceParseRun,
  type SqlExecutor,
  type UndatedTransactionCount,
} from "./reader";
import { CANDIDATE_LIMIT, GLOBAL_PASS_NOTICE_LIMIT, RESULT_BOUND } from "./scope";
import { sbiIncomeHistorySql, type SbiIncomeHistoryRow } from "./sbi-income-history";
import {
  portfolioMonthEndHistorySql,
  portfolioValuationHistorySql,
  type PortfolioValuationHistoryRow,
} from "./portfolio-valuation-history";
import {
  ARTIFACT_DETAIL_SQL,
  ARTIFACT_PARSE_RUNS_SQL,
  ARTIFACTS_SQL,
  balanceFilterScope,
  balanceHistorySql,
  COUNTED_RELATIONS,
  countSql,
  FILTER_SOURCES_SQL,
  filterAccountsSql,
  GLOBAL_PASS_EMPTY_MONTH_NOTICE_SQL,
  filterDimensionsSql,
  latestBalancesSql,
  observationDetailSql,
  OVERVIEW_FETCH_RUNS_SQL,
  OVERVIEW_PARSE_RUNS_SQL,
  OVERVIEW_SOURCES_SQL,
  PARSING_HEALTH_SQL,
  UNIT_UPDATES_SQL,
  parseRunObservationsSql,
  positionValuationsSql,
  positionsSql,
  PROVENANCE_SQL,
  PUBLICATION_MARKS_SQL,
  RAW_DOWNLOAD_SQL,
  SOURCE_FETCH_RUN_COUNTS_SQL,
  SOURCE_IDS_SQL,
  SOURCE_PARSE_RUNS_SQL,
  SOURCE_PUBLICATION_MARKS_SQL,
  transactionsSql,
  undatedTransactionsSql,
  VISIBLE_EVIDENCE_PROBE_SQL,
} from "./sql";

const KINDS: readonly ObservationKind[] = ["transaction", "balance", "position", "valuation"];
const FILTER_TABLES = {
  transactions: OBSERVATION_TABLES.transaction,
  balances: OBSERVATION_TABLES.balance,
  positions: OBSERVATION_TABLES.position,
} as const;

export function createObservationReader(
  executor: SqlExecutor,
  options: ReaderOptions = {},
): ObservationReader {
  // Every list read is bounded: one row past the bound is fetched and the
  // result is refused, never returned as if complete. Page limits sit inside.
  const list = async <T>(sql: string, args: readonly unknown[] = []): Promise<T[]> => {
    const rows = await executor.all<T>(`SELECT * FROM (${sql}) LIMIT ${CANDIDATE_LIMIT}`, args);
    if (rows.length > RESULT_BOUND)
      throw options.limitExceeded ? options.limitExceeded() : new ResultLimitExceededError();
    return rows;
  };
  const one = <T>(sql: string, args: readonly unknown[] = []): Promise<T | null> =>
    executor.first<T>(sql, args);

  async function observationsForParseRun(
    parseRunId: number,
  ): Promise<ParseRunDetail["observations"]> {
    const out: ParseRunDetail["observations"] = [];
    for (const kind of KINDS) {
      const rows = await list<Record<string, unknown> & { id: number }>(
        parseRunObservationsSql(kind),
        [parseRunId],
      );
      for (const row of rows)
        out.push({ kind, id: row.id, summary: observationSummary(kind, row) });
    }
    return out;
  }

  async function readUnitUpdates(): Promise<UnitUpdateSummary[]> {
    return (await list<UnitUpdateSqlRow>(UNIT_UPDATES_SQL)).map(unitUpdateSummary);
  }

  async function countedSources(): Promise<Overview["sources"]> {
    return (await list<OverviewSourceSqlRow>(OVERVIEW_SOURCES_SQL)).map(overviewSource);
  }

  async function readParseRuns(): Promise<Overview["parseRuns"]> {
    return (await list<OverviewParseRunSqlRow>(OVERVIEW_PARSE_RUNS_SQL)).map(overviewParseRun);
  }

  return {
    async contextRecords(): Promise<ContextRecords> {
      return {
        sources: await list<{ id: string }>(SOURCE_IDS_SQL),
        parseRuns: await readParseRuns(),
      };
    },

    countedSources,

    async overview(): Promise<Overview> {
      const counts = await Promise.all(
        COUNTED_RELATIONS.map(async ([table, relation]) => ({
          table,
          rows: (await one<{ n: number }>(countSql(relation)))!.n,
        })),
      );
      const sources = await countedSources();
      const fetchRuns = (await list<OverviewFetchRunSqlRow>(OVERVIEW_FETCH_RUNS_SQL)).map(
        overviewFetchRun,
      );
      const parseRuns = await readParseRuns();
      // Absent, not empty, while every dataset is on the run scope: the
      // response shape of today's datasets is unchanged (D13/PR-14).
      const unitUpdates = await readUnitUpdates();
      return {
        counts,
        sources,
        fetchRuns,
        parseRuns,
        ...(unitUpdates.length ? { unitUpdates } : {}),
      };
    },

    async fetchRunCounts(sources): Promise<SourceFetchRunCount[]> {
      const listed = [...new Set(sources)].sort();
      if (listed.length === 0) return [];
      const rows = await list<SourceFetchRunCount>(SOURCE_FETCH_RUN_COUNTS_SQL, [
        JSON.stringify(listed),
      ]);
      return rows.map((row) => ({ source_id: row.source_id, run_count: Number(row.run_count) }));
    },

    async sourceParseRuns(sources): Promise<SourceParseRun[]> {
      const listed = [...new Set(sources)].sort();
      if (listed.length === 0) return [];
      return list<SourceParseRun>(SOURCE_PARSE_RUNS_SQL, [JSON.stringify(listed)]);
    },

    async publicationMarks(sources): Promise<PublicationMarks> {
      const listed = sources === null ? null : [...new Set(sources)].sort();
      if (listed !== null && listed.length === 0)
        return { publicationEvent: 0, exclusions: 0, snapshotPolicies: "[]" };
      const row = await one<{
        publication_event: number;
        exclusions: number;
        snapshot_policies: string | null;
      }>(
        listed === null ? PUBLICATION_MARKS_SQL : SOURCE_PUBLICATION_MARKS_SQL,
        listed === null ? [] : [JSON.stringify(listed)],
      );
      const policies = (JSON.parse(row?.snapshot_policies ?? "[]") as unknown[])
        .map((policy) => JSON.stringify(policy))
        .sort();
      return {
        publicationEvent: Number(row?.publication_event ?? 0),
        exclusions: Number(row?.exclusions ?? 0),
        snapshotPolicies: `[${policies.join(",")}]`,
      };
    },

    unitUpdates: readUnitUpdates,

    async parsingHealth(): Promise<ParsingHealth> {
      await one(VISIBLE_EVIDENCE_PROBE_SQL);
      const jobs = await executor.all<{ status: keyof ParsingHealth; count: number }>(
        PARSING_HEALTH_SQL,
        [],
      );
      const health: ParsingHealth = { pending: 0, running: 0, failed: 0 };
      for (const job of jobs) health[job.status] = job.count;
      return health;
    },

    async globalPassEmptyMonths() {
      const rows = await executor.all<{
        source_id: string;
        activity_month: string;
        current_fetch_run_id: number;
        superseded_fetch_run_id: number;
        superseded_runs: number;
      }>(GLOBAL_PASS_EMPTY_MONTH_NOTICE_SQL, []);
      return {
        months: rows.slice(0, GLOBAL_PASS_NOTICE_LIMIT).map((row) => ({
          source: row.source_id,
          month: row.activity_month,
          currentFetchRunId: row.current_fetch_run_id,
          supersededFetchRunId: row.superseded_fetch_run_id,
          supersededRuns: row.superseded_runs,
        })),
        truncated: rows.length > GLOBAL_PASS_NOTICE_LIMIT,
      };
    },

    async listTransactions({ offset, ...scope }) {
      const page = transactionsSql(scope, offset);
      return (await list<TransactionSqlRow>(page.sql, page.args)).map(transactionRow);
    },

    async undatedTransactions(scope) {
      const read = undatedTransactionsSql(scope);
      return list<UndatedTransactionCount>(read.sql, read.args);
    },

    async listLatestBalances({ offset, limit, ...scope }) {
      const page = latestBalancesSql(scope, offset, limit);
      return (await list<BalanceSqlRow>(page.sql, page.args)).map(balanceRow);
    },

    async listBalanceHistory({ offset, ...scope }) {
      const page = balanceHistorySql(scope, offset);
      return (await list<BalanceHistorySqlRow>(page.sql, page.args)).map(balanceHistoryRow);
    },

    async listSbiIncomeHistory(query) {
      const page = sbiIncomeHistorySql(query);
      return list<SbiIncomeHistoryRow>(page.sql, page.args);
    },
    async listPortfolioValuationHistory(query) {
      const page = portfolioValuationHistorySql(query);
      return list<PortfolioValuationHistoryRow>(page.sql, page.args);
    },
    async listPortfolioMonthEndHistory(query) {
      const page = portfolioMonthEndHistorySql(query);
      return list<PortfolioValuationHistoryRow>(page.sql, page.args);
    },

    async listPositions({ offset, ...scope }): Promise<PositionWithValuations[]> {
      const page = positionsSql(scope, offset, options.snapshotSource);
      const positions = (await list<PositionSqlRow>(page.sql, page.args)).map(positionRow);
      if (positions.length === 0) return [];
      // Only the 500 positions the caller can return need valuations; the
      // 501st row exists to report truncation.
      const pairs = await list<ValuationSqlRow & { position_id: number }>(
        positionValuationsSql(options.snapshotSource),
        [JSON.stringify(positions.slice(0, 500).map((row) => row.id))],
      );
      const byPosition = new Map<number, ReturnType<typeof valuationRow>[]>();
      for (const pair of pairs) {
        const bucket = byPosition.get(pair.position_id) ?? [];
        bucket.push(valuationRow(pair));
        byPosition.set(pair.position_id, bucket);
      }
      return positions.map((position) => ({
        position,
        valuations: byPosition.get(position.id) ?? [],
      }));
    },

    async listArtifacts({ before, source }) {
      return (await list<ArtifactSqlRow>(ARTIFACTS_SQL, [before, source ?? null])).map(artifactRow);
    },

    async filterOptions({ kind, measureView }): Promise<FilterOptions> {
      const balanceScope = kind === "balances" ? balanceFilterScope(measureView) : null;
      const sources = await list<{ source_id: string }>(FILTER_SOURCES_SQL);
      const accounts =
        kind === "artifacts"
          ? []
          : await list<{ source_id: string; source_account: string }>(
              filterAccountsSql(FILTER_TABLES[kind], balanceScope),
            );
      const dimensions =
        balanceScope === null
          ? []
          : await list<{ instrument: string; metric: string }>(filterDimensionsSql(balanceScope));
      return {
        // A measure view narrows sources to those with a matching account.
        sources: measureView
          ? [...new Set(accounts.map((row) => row.source_id))].sort()
          : sources.map((row) => row.source_id),
        accounts,
        instruments: [...new Set(dimensions.map((row) => row.instrument))].sort(),
        metrics: [...new Set(dimensions.map((row) => row.metric))].sort(),
      };
    },

    async getArtifact(id): Promise<ArtifactDetail | undefined> {
      const artifact = await one<ArtifactDetailSqlRow>(ARTIFACT_DETAIL_SQL, [id]);
      if (!artifact) return undefined;
      const runs = await list<ParseRunSqlRow>(ARTIFACT_PARSE_RUNS_SQL, [id]);
      return {
        artifact: artifactDetailArtifact(artifact),
        parseRuns: await Promise.all(
          runs.map(async (run) => parseRunDetail(run, await observationsForParseRun(run.id))),
        ),
      };
    },

    async getObservation({ kind, id }): Promise<ObservationDetail | undefined> {
      const row = await one<Record<string, unknown>>(observationDetailSql(kind), [id]);
      if (!row) return undefined;
      const extraRaw = typeof row["extra_json"] === "string" ? row["extra_json"] : "";
      let extra: unknown = extraRaw;
      let extraParsed = false;
      try {
        extra = JSON.parse(extraRaw);
        extraParsed = true;
      } catch {
        // Not valid JSON: hand back exactly what is stored rather than
        // inventing a shape the store does not have.
      }
      const parseRunId = typeof row["parse_run_id"] === "number" ? row["parse_run_id"] : 0;
      const provenanceRow = await one<ProvenanceSqlRow>(PROVENANCE_SQL, [parseRunId]);
      const { extra_json: _extraJson, ...rest } = row;
      return {
        kind,
        row: rest,
        extra,
        extraRaw,
        extraParsed,
        provenance: provenanceRow ? provenance(provenanceRow) : undefined,
      };
    },

    async getRawDownload({ sha256 }): Promise<RawDownload | undefined> {
      return (await one<RawDownload>(RAW_DOWNLOAD_SQL, [sha256])) ?? undefined;
    },
  };
}
