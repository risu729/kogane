// The yen value of what the direct sources listed on a date (ADR 0056,
// amendment "Asset value on a date"; docs/calculation-and-reports.md §2), under
// the policies the owner approved. It composes reads and the domain:
//
//   1. `queryDatedState`: positions, balances and which containers have a
//      capture, all sources, without the statement count;
//   2. the balances that state leaves out on purpose
//      (packages/read-model/src/portfolio-value.ts): Sony Bank's last balance
//      per currency and SBI Securities' yen cash line, and the yen amount
//      the exchange states beside a BTC balance;
//   3. `valueStateOnDate`: the positions at the prices of the date, with the
//      rates the balances need selected in the same read;
//   4. `valuePortfolioOnDate`: one outcome per item, the partial total and
//      what is not in it.
//
// It never writes, never fetches and has no clock: the caller states today.
import {
  ASSET_FX_POLICY,
  ASSET_PRICE_POLICY,
  balanceCurrencies,
  balanceMetricIsValued,
  balanceValueRule,
  PORTFOLIO_VALUE_UNIT,
  valuePortfolioOnDate,
  type BalanceOnDate,
  type PortfolioValue,
  type PortfolioValueInput,
  type SecurityOnDate,
} from "../../../domain/src/portfolio-value.ts";
import type { SelectionBound } from "../../../domain/src/market-data.ts";
import {
  reportedStateCutoff,
  snapshotFreshness,
  type ReportedSnapshot,
  type UncountedReportedState,
} from "../../../domain/src/reported-state.ts";
import { validLocalDateText } from "../../../domain/src/time.ts";
import { DATED_POSITION_CONTAINER_PARSERS } from "../../../read-model/src/dated-state.ts";
import {
  EXCHANGE_PROVIDER_YEN_SQL,
  SBI_ASSETS_DATASET,
  SBI_ASSETS_PARSER,
  SBI_YEN_DEPOSITS_SQL,
  SONY_HISTORY_DATASETS,
  SONY_HISTORY_PARSER,
  SONY_LAST_BALANCES_SQL,
  type PortfolioBalanceRow,
  type ProviderYenRow,
} from "../../../read-model/src/portfolio-value.ts";
import type { SqlExecutor } from "../../../read-model/src/reader.ts";
import { DatedStateLimitError, queryDatedState, storedQuantity } from "./dated-state.ts";
import type { MarketDataPolicies } from "./market-data.ts";
import { ValuationOnDateError, valueStateOnDate } from "./valuation-on-date.ts";

/** More items than this on one date is refused, never cut. */
export const PORTFOLIO_ITEM_BOUND = 500;

/** The approved policies, in the shape the price read takes. */
export const PORTFOLIO_POLICIES: MarketDataPolicies = {
  price: ASSET_PRICE_POLICY,
  fx: ASSET_FX_POLICY,
  calendars: [],
};

export type PortfolioValueRefusal = "invalid_request" | "date_in_future" | "result_limit_exceeded";

/** A request that cannot be answered is refused with a closed code, never repaired. */
export class PortfolioValueError extends Error {
  readonly code: PortfolioValueRefusal;
  constructor(code: PortfolioValueRefusal) {
    super(code);
    this.name = "PortfolioValueError";
    this.code = code;
  }
}

export interface PortfolioValueRequest {
  /** `YYYY-MM-DD`, a civil date in Asia/Tokyo. */
  date: string;
  /** The caller's own civil date in Asia/Tokyo; a later `date` is refused. */
  today: string;
}

/** The dated containers whose balances some rule reads: those a missing capture is a gap for. */
const VALUED_BALANCE_CONTAINERS: readonly (readonly [string, string])[] = [
  ["mizuho-bank", "mizuho-account-list"],
  ["prestia", "prestia-bank-balances"],
  ["sbi-securities", "sbi-foreign-cash-balances"],
  ["sbi-shinsei-bank", "sbi-shinsei-top-balances-and-activity"],
  ["sbi-vc-trade", "sbi-vc-cash-balances"],
  ["smbc-bank", "smbc-direct-balance"],
  ["smbc-bank", "smbc-foreign-ordinary-balance"],
  ["st-george", "st-george-balances"],
  ["sumishin-sbi-bank", "sumishin-sbi-bank-balance"],
];

function feedsItems(entry: { sourceId: string; parserName: string }): boolean {
  return (
    (DATED_POSITION_CONTAINER_PARSERS as readonly string[]).includes(entry.parserName) ||
    VALUED_BALANCE_CONTAINERS.some(
      ([source, parser]) => source === entry.sourceId && parser === entry.parserName,
    )
  );
}

function snapshotOf(snapshots: readonly ReportedSnapshot[], ref: string): ReportedSnapshot {
  const snapshot = snapshots.find((entry) => entry.ref === ref);
  if (snapshot === undefined) throw new Error("dated_snapshot_not_found");
  return snapshot;
}

type NotStated = PortfolioValueInput["balancesNotStated"][number];
type Stale = PortfolioValueInput["staleWithoutItems"][number];

/** The rows of one of this module's own balance reads: items, and what a capture did not state. */
function extraBalances(
  rows: readonly PortfolioBalanceRow[],
  date: string,
  source: { sourceId: string; parserName: string; ref: "balance" | "valuation" },
  countNotUsed: (sourceId: string, metric: string) => void,
): { balances: BalanceOnDate[]; notStated: NotStated[]; stale: Stale[] } {
  const balances: BalanceOnDate[] = [];
  const notStated: NotStated[] = [];
  const stale: Stale[] = [];
  for (const row of rows) {
    if (!balanceMetricIsValued(source.sourceId, row.metric)) {
      if (row.id !== null) countNotUsed(source.sourceId, row.metric);
      continue;
    }
    const { ageDays, freshness } = snapshotFreshness(row.fetched_at, date);
    const snapshotRef = `artifact:${row.artifact_id}`;
    if (row.id === null) {
      const container = {
        sourceId: source.sourceId,
        parserName: source.parserName,
        dataset: row.dataset,
        ref: snapshotRef,
      };
      if (freshness === "stale") stale.push({ ...container, ageDays });
      else notStated.push({ ...container, metric: row.metric });
      continue;
    }
    balances.push({
      ref: `${source.ref}:${row.id}`,
      sourceId: source.sourceId,
      sourceAccount: row.source_account!,
      accountId: null,
      metric: row.metric,
      snapshotRef,
      capturedAt: row.fetched_at,
      ageDays,
      quantity: storedQuantity(row.instrument!, row.value_status, row.coefficient, row.scale),
      providerYenText: null,
    });
  }
  return { balances, notStated, stale };
}

export async function queryPortfolioValue(
  sql: SqlExecutor,
  request: PortfolioValueRequest,
): Promise<PortfolioValue> {
  if (!validLocalDateText(request.date) || !validLocalDateText(request.today))
    throw new PortfolioValueError("invalid_request");
  if (request.date > request.today) throw new PortfolioValueError("date_in_future");
  const cutoff = reportedStateCutoff(request.date);
  const bound: SelectionBound = {
    effectiveBefore: cutoff,
    asOfDate: request.date,
    knowledge: { mode: "current" },
  };

  let state: UncountedReportedState;
  let sonyRows: PortfolioBalanceRow[];
  let yenRows: PortfolioBalanceRow[];
  try {
    [state, sonyRows, yenRows] = await Promise.all([
      queryDatedState(sql, { date: request.date, includeStatementsBeforeWindow: false }),
      sql.all<PortfolioBalanceRow>(SONY_LAST_BALANCES_SQL, [cutoff]),
      sql.all<PortfolioBalanceRow>(SBI_YEN_DEPOSITS_SQL, [cutoff]),
    ]);
  } catch (error) {
    if (error instanceof DatedStateLimitError)
      throw new PortfolioValueError("result_limit_exceeded");
    throw error;
  }

  const securities: Omit<SecurityOnDate, "quantity">[] = [];
  const listed: BalanceOnDate[] = [];
  const notUsed = new Map<string, { sourceId: string; metric: string; count: number }>();
  const countNotUsed = (sourceId: string, metric: string): void => {
    const key = JSON.stringify([sourceId, metric]);
    const entry = notUsed.get(key) ?? { sourceId, metric, count: 0 };
    entry.count += 1;
    notUsed.set(key, entry);
  };
  for (const account of state.accounts) {
    for (const position of account.positions) {
      const snapshot = snapshotOf(account.snapshots, position.snapshotRef);
      securities.push({
        ref: position.ref,
        sourceId: account.sourceId,
        sourceAccount: account.sourceAccount,
        accountId: account.accountId,
        code: position.securityCode,
        // The parsers keep an empty name as sent; here it is no name.
        name: position.securityName || null,
        snapshotRef: position.snapshotRef,
        capturedAt: snapshot.capturedAt,
        ageDays: snapshot.ageDays,
      });
    }
    for (const balance of account.balances) {
      if (!balanceMetricIsValued(account.sourceId, balance.providerMetric)) {
        countNotUsed(account.sourceId, balance.providerMetric);
        continue;
      }
      const snapshot = snapshotOf(account.snapshots, balance.snapshotRef);
      listed.push({
        ref: balance.ref,
        sourceId: account.sourceId,
        sourceAccount: account.sourceAccount,
        accountId: account.accountId,
        metric: balance.providerMetric,
        snapshotRef: balance.snapshotRef,
        capturedAt: snapshot.capturedAt,
        ageDays: snapshot.ageDays,
        quantity: balance.amount,
        providerYenText: null,
      });
    }
  }

  const sony = extraBalances(
    sonyRows,
    request.date,
    { sourceId: "sony-bank", parserName: SONY_HISTORY_PARSER, ref: "balance" },
    countNotUsed,
  );
  const yen = extraBalances(
    yenRows,
    request.date,
    { sourceId: "sbi-securities", parserName: SBI_ASSETS_PARSER, ref: "valuation" },
    countNotUsed,
  );
  const balances = [...listed, ...sony.balances, ...yen.balances];
  if (securities.length + balances.length > PORTFOLIO_ITEM_BOUND)
    throw new PortfolioValueError("result_limit_exceeded");

  const providerYenIds = balances
    .filter(
      (balance) =>
        balanceValueRule(balance.sourceId, balance.metric, balance.quantity.unitRef)?.basis ===
        "provider-yen",
    )
    .map((balance) => Number(balance.ref.slice("balance:".length)));
  if (providerYenIds.length > 0) {
    const rows = await sql.all<ProviderYenRow>(EXCHANGE_PROVIDER_YEN_SQL, [
      JSON.stringify(providerYenIds),
    ]);
    const texts = new Map(rows.map((row) => [`balance:${row.id}`, row.yen_text]));
    for (const balance of balances) balance.providerYenText = texts.get(balance.ref) ?? null;
  }

  let valued: Awaited<ReturnType<typeof valueStateOnDate>>;
  try {
    valued = await valueStateOnDate(
      sql,
      state,
      { baseUnit: PORTFOLIO_VALUE_UNIT },
      bound,
      PORTFOLIO_POLICIES,
      balanceCurrencies(balances, ASSET_FX_POLICY),
    );
  } catch (error) {
    // The policies and the bound are this module's own: only a limit can refuse.
    if (error instanceof ValuationOnDateError && error.code.endsWith("_limit_exceeded"))
      throw new PortfolioValueError("result_limit_exceeded");
    throw error;
  }

  const itemSnapshots = new Set([...securities, ...balances].map((item) => item.snapshotRef));
  return valuePortfolioOnDate({
    date: request.date,
    valuation: valued.result,
    securities: securities.map((security) => ({
      ...security,
      quantity: valued.quantities.get(security.ref)!,
    })),
    balances,
    prices: valued.prices,
    fx: valued.fx,
    fxPolicy: ASSET_FX_POLICY,
    containersWithoutSnapshot: [
      ...state.coverage.containersWithoutSnapshot.filter(feedsItems).map((entry) => ({
        sourceId: entry.sourceId,
        parserName: entry.parserName,
        dataset: entry.dataset,
      })),
      ...SONY_HISTORY_DATASETS.filter(
        (dataset) => !sonyRows.some((row) => row.dataset === dataset),
      ).map((dataset) => ({ sourceId: "sony-bank", parserName: SONY_HISTORY_PARSER, dataset })),
      ...(yenRows.length > 0
        ? []
        : [
            {
              sourceId: "sbi-securities",
              parserName: SBI_ASSETS_PARSER,
              dataset: SBI_ASSETS_DATASET,
            },
          ]),
    ],
    staleWithoutItems: [
      ...state.snapshots
        .filter(
          (snapshot) =>
            snapshot.freshness === "stale" &&
            feedsItems(snapshot) &&
            !itemSnapshots.has(snapshot.ref),
        )
        .map((snapshot) => ({
          sourceId: snapshot.sourceId,
          parserName: snapshot.parserName,
          dataset: snapshot.dataset,
          ref: snapshot.ref,
          ageDays: snapshot.ageDays,
        })),
      ...sony.stale,
      ...yen.stale,
    ],
    balancesNotStated: [...sony.notStated, ...yen.notStated],
    balancesNotUsed: [...notUsed.values()],
  });
}
