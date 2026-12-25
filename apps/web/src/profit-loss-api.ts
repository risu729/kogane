import { useQuery } from "@tanstack/react-query";
import { ApiError, getJson, useFeatures } from "./api.ts";
import {
  BITCOIN_GAINS_PATH,
  validBitcoinDaysPage,
  validBitcoinTradesPage,
  type BitcoinDay,
  type BitcoinTrade,
} from "../../../packages/observation-shared/src/bitcoin-gains-contract.ts";
import {
  HOLDING_GAINS_PATH,
  validHoldingGainsPage,
  type HoldingGain,
  type HoldingGainsPage,
} from "../../../packages/observation-shared/src/holding-gains-contract.ts";
import {
  INVESTMENT_INCOME_PATH,
  validInvestmentIncomePage,
  type DividendPayment,
  type InvestmentIncomePage,
  type StockSale,
} from "../../../packages/observation-shared/src/investment-income-contract.ts";
import type { PagedFields } from "../../../packages/observation-shared/src/paging-contract.ts";
import {
  PORTFOLIO_VALUATIONS_PATH,
  validPortfolioValuationsPage,
  type PortfolioValuationsPage,
} from "../../../packages/observation-shared/src/portfolio-valuations-contract.ts";

/** The most pages one list is read over; past it the page refuses to draw a part. */
const MAX_PAGES = 40;
const UNREADABLE = "受信したデータの形式が対応していません。接続先を確認してください。";
const CHANGED = "読み込んでいる間に新しい記録が届きました。もう一度読み込んでください。";
const TOO_LONG = "記録が多すぎて、一度に読み込めません。";

/** Every page of one list, following `next.arguments` only (ADR 0128). */
async function wholeList<T extends PagedFields>(
  path: string,
  parameters: Record<string, string>,
  valid: (value: unknown) => value is T,
  signal: AbortSignal,
): Promise<T[]> {
  const pages: T[] = [];
  let position: Record<string, string> = {};
  for (;;) {
    const page = await getJson<T>(
      `${path}?${new URLSearchParams({ ...parameters, ...position })}`,
      signal,
    );
    if (!valid(page)) throw new ApiError(200, UNREADABLE);
    pages.push(page);
    if (page.next === null) return pages;
    if (pages.length === MAX_PAGES) throw new ApiError(413, TOO_LONG);
    position = Object.fromEntries(
      Object.entries(page.next.arguments).map(([name, value]) => [name, String(value)]),
    );
  }
}

/** The categories of SBI証券's record without deposits: `ALL` is its own sum of the other two. */
export const STOCK_CATEGORIES = ["ALL", "DOMESTIC_STOCK_SPOT", "FOREIGN_STOCK_US"] as const;
export type StockCategory = (typeof STOCK_CATEGORIES)[number];

/** One week as SBI証券 states it; a metric it does not state is null. */
export interface WeeklyPoint {
  date: string;
  valuation: string | null;
  cost: string | null;
  gain: string | null;
}

function weeks(pages: readonly PortfolioValuationsPage[]): WeeklyPoint[] {
  const byDate = new Map<string, WeeklyPoint>();
  for (const item of pages.flatMap((page) => page.items)) {
    const week = byDate.get(item.asOf) ?? {
      date: item.asOf,
      valuation: null,
      cost: null,
      gain: null,
    };
    const field =
      item.metric === "valuation" ? "valuation" : item.metric === "profit_loss" ? "gain" : "cost";
    week[field] = item.amount.value;
    byDate.set(item.asOf, week);
  }
  return [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
}

/** SBI証券's weekly stock value, cost and gain, oldest week first, per category. */
export function useWeeklyStocks() {
  const features = useFeatures();
  return useQuery({
    queryKey: ["profit-loss", "weekly"],
    enabled: features.known && features.reportedStateOnDate,
    queryFn: async ({ signal }) => {
      const lists = await Promise.all(
        STOCK_CATEGORIES.map(async (category) =>
          weeks(
            await wholeList(
              PORTFOLIO_VALUATIONS_PATH,
              { profile: "without-deposit", category, detail: "full" },
              validPortfolioValuationsPage,
              signal,
            ),
          ),
        ),
      );
      return Object.fromEntries(
        STOCK_CATEGORIES.map((category, index) => [category, lists[index]!]),
      ) as Record<StockCategory, WeeklyPoint[]>;
    },
    retry: false,
  });
}

export interface IncomeList<T> {
  /** Oldest first. */
  items: T[];
  capturedAt: string | null;
}

function useIncome<T extends DividendPayment | StockSale>(view: "dividends" | "sales") {
  const features = useFeatures();
  return useQuery({
    queryKey: ["profit-loss", view],
    enabled: features.known && features.reportedStateOnDate,
    queryFn: async ({ signal }): Promise<IncomeList<T>> => {
      const pages: InvestmentIncomePage[] = await wholeList(
        INVESTMENT_INCOME_PATH,
        { view, detail: "full" },
        validInvestmentIncomePage,
        signal,
      );
      if (pages.some((page) => page.view !== view)) throw new ApiError(200, UNREADABLE);
      // Pages of two captures would list a payment twice or leave one out.
      if (pages.some((page) => page.capturedAt !== pages[0]!.capturedAt))
        throw new ApiError(409, CHANGED);
      return {
        items: pages.flatMap((page) => page.items as T[]).reverse(),
        capturedAt: pages[0]!.capturedAt,
      };
    },
    retry: false,
  });
}
/** Oldest first, both from one state of the store. */
export interface BitcoinGains {
  days: BitcoinDay[];
  trades: BitcoinTrade[];
  capturedAt: string | null;
}

/** The BTC at SBI VCトレード: each day's gain, and each trade's. */
export function useBitcoinGains() {
  const features = useFeatures();
  return useQuery({
    queryKey: ["profit-loss", "bitcoin"],
    enabled: features.known && features.reportedStateOnDate,
    queryFn: async ({ signal }): Promise<BitcoinGains> => {
      const [days, trades] = await Promise.all([
        wholeList(BITCOIN_GAINS_PATH, { view: "days" }, validBitcoinDaysPage, signal),
        wholeList(BITCOIN_GAINS_PATH, { view: "trades" }, validBitcoinTradesPage, signal),
      ]);
      const { capturedAt, tradesCapturedAt } = days[0]!;
      // A capture that lands in between would move a page's rows or pair two states.
      if (
        [...days, ...trades].some(
          (page) => page.capturedAt !== capturedAt || page.tradesCapturedAt !== tradesCapturedAt,
        )
      )
        throw new ApiError(409, CHANGED);
      return {
        days: days.flatMap((page) => page.items).reverse(),
        trades: trades.flatMap((page) => page.items).reverse(),
        capturedAt,
      };
    },
    retry: false,
  });
}
/** Every page of one view of the holdings, all of the same captures. */
async function holdings(
  parameters: Record<string, string>,
  signal: AbortSignal,
): Promise<LatestHoldings> {
  const pages = await wholeList(HOLDING_GAINS_PATH, parameters, validHoldingGainsPage, signal);
  const { captures } = pages[0]!;
  if (
    pages.some(
      (page) =>
        page.captures.domestic !== captures.domestic || page.captures.foreign !== captures.foreign,
    )
  )
    throw new ApiError(409, CHANGED);
  return { captures, items: pages.flatMap((page) => page.items) };
}
export type LatestHoldings = Pick<HoldingGainsPage, "captures" | "items">;

/** What SBI証券 states for each stock it holds now. */
export function useLatestHoldings() {
  const features = useFeatures();
  return useQuery({
    queryKey: ["profit-loss", "holdings"],
    enabled: features.known && features.reportedStateOnDate,
    queryFn: ({ signal }) => holdings({ view: "latest" }, signal),
    retry: false,
  });
}

/** One stock on every captured day, oldest first, in every account that held it. */
export function useHoldingHistory(code: string) {
  return useQuery({
    queryKey: ["profit-loss", "holding", code],
    queryFn: async ({ signal }): Promise<HoldingGain[]> =>
      (await holdings({ view: "history", code }, signal)).items.reverse(),
    retry: false,
  });
}
export const useDividends = () => useIncome<DividendPayment>("dividends");
export const useSales = () => useIncome<StockSale>("sales");
