// `GET /api/v2/portfolio-valuations`: the portfolio valuation points two
// providers state themselves (ADR 0098 and its amendments). `source` picks
// one: the weekly points of SBI証券's My資産 asset history (the default), each at
// its latest witnessed revision, or the month-end values of SBI VCトレード's
// monthly reports, each month whole from its latest parsed report, as the `ObservationReader` selects them. Read-only,
// GET-only, under the reader authority every signed-in subject already has
// over the other GET routes; `kogane.portfolio-valuations.read` answers the
// same reader (ADR 0081).
//
// `detail=summary` (the default) says, per metric or per currency, how many
// points the store holds, the first and the last, and the weeks or months
// missing between them, so whether the history is whole can be read without walking it.
// `detail=full` lists the points, newest first, 500 a page, continued by
// `next.arguments` (ADR 0128). Amounts are the provider's exact integer yen
// text; nothing is added, converted or valued.
import type { PagedFields } from "../../../packages/observation-shared/src/paging-contract.ts";
import {
  ASSET_HISTORY_CATEGORIES,
  type AssetHistoryCategory,
} from "../../../packages/parsers/src/parsers/sbi-asset-history-schema.ts";
import type {
  PortfolioMonthEndHistoryQuery,
  PortfolioValuationHistoryQuery,
  PortfolioValuationHistoryRow,
} from "../../../packages/read-model/src/index";
import { readerGrant } from "./agent-api";
import { assertMethod, HttpError, json, READ_METHODS } from "./http";
import { evidenceReader } from "./observations";

export const PORTFOLIO_VALUATIONS_PATH = "/api/v2/portfolio-valuations";

export const PORTFOLIO_VALUATION_SOURCES = ["sbi-securities", "sbi-vc-trade"] as const;
/** The asset-history profiles the reader serves; the iDeCo ones were only ever observed empty. */
export const PORTFOLIO_VALUATION_PROFILES = ["full", "without-deposit"] as const;
export const PORTFOLIO_VALUATION_CATEGORIES = ASSET_HISTORY_CATEGORIES;
export const PORTFOLIO_VALUATION_METRICS = [
  "valuation",
  "acquisition_cost",
  "profit_loss",
] as const;
export const PORTFOLIO_VALUATION_DETAILS = ["summary", "full"] as const;
/** Points on one `full` page; the reader fetches one more to know whether more follow. */
const PORTFOLIO_VALUATIONS_PAGE = 500;
/** The deepest offset a `full` page or the summary's walk reaches. */
export const PORTFOLIO_VALUATIONS_MAX_OFFSET = 100_000;
/**
 * The most rows the summary walks: every page re-ranks the whole history, so
 * the walk is bounded at 20 pages (one subject holds about 156 rows a year).
 */
const PORTFOLIO_VALUATIONS_SUMMARY_ROWS = 10_000;
/** Missing weeks or months one summary line lists; the rest are only counted. */
const MISSING_LISTED = 20;

/** Every parameter, with the source it belongs to when only one has it. */
const PARAMETERS: Readonly<Record<string, Source | null>> = {
  source: null,
  profile: "sbi-securities",
  category: "sbi-securities",
  metric: "sbi-securities",
  currency: "sbi-vc-trade",
  from: null,
  to: null,
  offset: null,
  detail: null,
};
const WEEK_MS = 7 * 86_400_000;

type Source = (typeof PORTFOLIO_VALUATION_SOURCES)[number];

interface Position {
  offset: number;
  detail: (typeof PORTFOLIO_VALUATION_DETAILS)[number];
}
type WeeklyRequest = Position & { source: "sbi-securities" } & Omit<
    PortfolioValuationHistoryQuery,
    "offset"
  > & { category: AssetHistoryCategory };
type MonthEndRequest = Position & { source: "sbi-vc-trade" } & Omit<
    PortfolioMonthEndHistoryQuery,
    "offset"
  >;
type ValuationRequest = WeeklyRequest | MonthEndRequest;

function validDate(value: string): boolean {
  const time = Date.parse(`${value}T00:00:00Z`);
  return (
    /^\d{4}-\d{2}-\d{2}$/u.test(value) &&
    Number.isFinite(time) &&
    new Date(time).toISOString().slice(0, 10) === value
  );
}

function oneOf<T extends string>(values: readonly T[], value: string | null, fallback: T): T {
  if (value === null) return fallback;
  if (!(values as readonly string[]).includes(value)) throw new HttpError(400, "invalid_query");
  return value as T;
}

function parse(params: URLSearchParams): ValuationRequest {
  const source = oneOf(PORTFOLIO_VALUATION_SOURCES, params.get("source"), "sbi-securities");
  for (const key of params.keys()) {
    const value = params.get(key)!;
    if (
      !Object.hasOwn(PARAMETERS, key) ||
      (PARAMETERS[key] ?? source) !== source ||
      params.getAll(key).length !== 1 ||
      !value ||
      value.length > 64 ||
      /[\u0000-\u001f]/u.test(value)
    )
      throw new HttpError(400, "invalid_query");
  }
  const from = params.get("from") ?? undefined;
  const to = params.get("to") ?? undefined;
  for (const date of [from, to])
    if (date !== undefined && !validDate(date)) throw new HttpError(400, "invalid_date");
  if (from !== undefined && to !== undefined && from > to)
    throw new HttpError(400, "invalid_date_range");
  const offsetText = params.get("offset");
  const offset = Number(offsetText ?? "0");
  if (
    !/^(0|[1-9]\d*)$/u.test(offsetText ?? "0") ||
    !Number.isSafeInteger(offset) ||
    offset > PORTFOLIO_VALUATIONS_MAX_OFFSET
  )
    throw new HttpError(400, "invalid_offset");
  const detail = oneOf(PORTFOLIO_VALUATION_DETAILS, params.get("detail"), "summary");
  // The summary is unpaged: a position on it is a request for something else.
  if (offsetText !== null && detail === "summary")
    throw new HttpError(400, "invalid_query", ["offset"]);
  const range = {
    ...(from === undefined ? {} : { from }),
    ...(to === undefined ? {} : { to }),
  };
  if (source === "sbi-vc-trade") {
    const currency = params.get("currency");
    if (currency !== null && !/^[A-Za-z0-9]{1,20}$/u.test(currency))
      throw new HttpError(400, "invalid_query");
    return { source, ...(currency === null ? {} : { currency }), ...range, offset, detail };
  }
  const metric = params.get("metric");
  return {
    source,
    profile: oneOf(PORTFOLIO_VALUATION_PROFILES, params.get("profile"), "full"),
    category: oneOf(PORTFOLIO_VALUATION_CATEGORIES, params.get("category"), "ALL"),
    ...(metric === null ? {} : { metric: oneOf(PORTFOLIO_VALUATION_METRICS, metric, "valuation") }),
    ...range,
    offset,
    detail,
  };
}

function point(row: PortfolioValuationHistoryRow) {
  return {
    observationId: `valuation:${row.id}`,
    asOf: row.as_of,
    metric: row.metric,
    amount: { value: row.amount_text, unit: row.currency, status: "exact", scale: 0 },
    artifactId: `artifact:${row.fetch_artifact_id}`,
    fetchedAt: row.fetched_at,
    parser: { name: row.parser_name, version: row.parser_version },
  };
}

const text = (value: unknown): string | null => (typeof value === "string" ? value : null);

/** A month-end point: the same fields, with the currency and the balance and rate beside it. */
function monthEndPoint(row: PortfolioValuationHistoryRow) {
  const extra = JSON.parse(row.extra_json) as Record<string, unknown>;
  const currency = monthEndCurrency(row);
  return {
    ...point(row),
    currency,
    // Read from the same line, without digit grouping: the balance held and the
    // yen per unit, null for yen itself.
    ...(currency === "ALL" ? {} : { balance: text(extra["balance"]), rate: text(extra["rate"]) }),
  };
}

const monthEndCurrency = (row: PortfolioValuationHistoryRow): string =>
  row.subject.slice("portfolio:month-end:".length);

function readPage(env: Env, request: ValuationRequest, offset: number) {
  const { source, detail: _, ...query } = request;
  const reader = evidenceReader(env.DB);
  return source === "sbi-vc-trade"
    ? reader.listPortfolioMonthEndHistory({ ...query, offset })
    : reader.listPortfolioValuationHistory({ ...(query as WeeklyRequest), offset });
}

const day = (time: number): string => new Date(time).toISOString().slice(0, 10);

/** The Saturday after a Saturday. */
const nextWeek = (date: string): string => day(Date.parse(`${date}T00:00:00Z`) + WEEK_MS);

/** The last day of the month after `date`'s. */
function nextMonthEnd(date: string): string {
  const [year, month] = date.split("-").map(Number) as [number, number];
  return day(Date.UTC(year, month + 1, 0));
}

/** Dates between the first and the last held one with no point. */
function span(held: ReadonlySet<string>, next: (date: string) => string) {
  const sorted = [...held].sort();
  const first = sorted[0] ?? null;
  const last = sorted.at(-1) ?? null;
  const missing: string[] = [];
  if (first !== null && last !== null)
    for (let date = next(first); date < last; date = next(date))
      if (!held.has(date)) missing.push(date);
  return { points: held.size, first, last, missing };
}

/** The dates held under each key, walked over every page of the request. */
async function heldDates(
  env: Env,
  request: ValuationRequest,
  key: (row: PortfolioValuationHistoryRow) => string,
): Promise<Map<string, Set<string>>> {
  const byKey = new Map<string, Set<string>>();
  let offset = 0;
  for (;;) {
    const rows = await readPage(env, request, offset);
    for (const row of rows.slice(0, PORTFOLIO_VALUATIONS_PAGE)) {
      const dates = byKey.get(key(row)) ?? new Set<string>();
      dates.add(row.as_of);
      byKey.set(key(row), dates);
    }
    if (rows.length <= PORTFOLIO_VALUATIONS_PAGE) return byKey;
    offset += PORTFOLIO_VALUATIONS_PAGE;
    // Past the bound the summary would be a partial count: refused, never cut.
    if (offset >= PORTFOLIO_VALUATIONS_SUMMARY_ROWS)
      throw new HttpError(413, "result_limit_exceeded", [], { retryWith: { detail: "full" } });
  }
}

async function weeklySummary(env: Env, request: WeeklyRequest) {
  const byMetric = await heldDates(env, request, (row) => row.metric);
  const metrics = PORTFOLIO_VALUATION_METRICS.filter(
    (metric) => request.metric === undefined || request.metric === metric,
  ).map((metric) => {
    const { missing, ...held } = span(byMetric.get(metric) ?? new Set(), nextWeek);
    return {
      metric,
      ...held,
      missingWeeks: missing.length,
      missing: missing.slice(0, MISSING_LISTED),
    };
  });
  return { metrics };
}

/**
 * One line per currency, the total `ALL` first. A month missing from `ALL` has
 * no report; one missing from a currency can also mean that none was held.
 */
async function monthEndSummary(env: Env, request: MonthEndRequest) {
  const byCurrency = await heldDates(env, request, monthEndCurrency);
  const currencies = [...byCurrency.keys()].sort(
    (a, b) => Number(b === "ALL") - Number(a === "ALL") || (a < b ? -1 : 1),
  );
  return {
    currencies: currencies.map((currency) => {
      const { missing, ...held } = span(byCurrency.get(currency)!, nextMonthEnd);
      return {
        currency,
        ...held,
        missingMonths: missing.length,
        missing: missing.slice(0, MISSING_LISTED),
      };
    }),
  };
}

/**
 * The answer of the route and of `kogane.portfolio-valuations.read` for these
 * query parameters, once the caller's authority is known. Its refusals are
 * `HttpError`s with the route's closed codes.
 */
export async function readPortfolioValuations(
  env: Env,
  params: URLSearchParams,
): Promise<Record<string, unknown>> {
  const request = parse(params);
  const scope = {
    apiVersion: 2,
    source: request.source,
    ...(request.source === "sbi-securities"
      ? { profile: request.profile, category: request.category }
      : { currency: request.currency ?? null }),
    detail: request.detail,
  };
  if (request.detail === "summary")
    return {
      ...scope,
      ...(request.source === "sbi-securities"
        ? await weeklySummary(env, request)
        : await monthEndSummary(env, request)),
    };
  const rows = await readPage(env, request, request.offset);
  const items = rows
    .slice(0, PORTFOLIO_VALUATIONS_PAGE)
    .map(request.source === "sbi-securities" ? point : monthEndPoint);
  const hasMore = rows.length > PORTFOLIO_VALUATIONS_PAGE;
  const paged: PagedFields = {
    next: hasMore ? { arguments: { offset: request.offset + PORTFOLIO_VALUATIONS_PAGE } } : null,
    paging: {
      limit: PORTFOLIO_VALUATIONS_PAGE,
      returned: items.length,
      hasMore,
      stoppedBy: hasMore ? "limit" : null,
    },
  };
  return { ...scope, items, ...paged };
}

export async function portfolioValuationsApi(
  request: Request,
  env: Env,
  url: URL,
  subject: string,
): Promise<Response | null> {
  if (url.pathname !== PORTFOLIO_VALUATIONS_PATH) return null;
  assertMethod(request, READ_METHODS);
  // The reader authority: every source and account, summaries and records.
  if (!readerGrant(subject).capabilities.includes("records.read"))
    throw new HttpError(403, "forbidden");
  return json(await readPortfolioValuations(env, url.searchParams));
}
