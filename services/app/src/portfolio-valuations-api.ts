// `GET /api/v2/portfolio-valuations`: the weekly portfolio valuation points
// SBI証券's My資産 asset history publishes (ADR 0098 and its 2026-12-09
// amendment), one latest witnessed revision of each point, as
// `ObservationReader.listPortfolioValuationHistory` selects them. Read-only,
// GET-only, under the reader authority every signed-in subject already has
// over the other GET routes; `kogane.portfolio-valuations.read` answers the
// same reader (ADR 0081).
//
// `detail=summary` (the default) says, per metric, how many weekly points the
// store holds, the first and last week and the weeks missing between them,
// so whether the history is whole can be read without walking it.
// `detail=full` lists the points, newest first, 500 a page, continued by
// `next.arguments` (ADR 0128). Amounts are the provider's exact integer yen
// text; nothing is added, converted or valued.
import type { PagedFields } from "../../../packages/observation-shared/src/paging-contract.ts";
import {
  ASSET_HISTORY_CATEGORIES,
  type AssetHistoryCategory,
} from "../../../packages/parsers/src/parsers/sbi-asset-history-schema.ts";
import type {
  PortfolioValuationHistoryQuery,
  PortfolioValuationHistoryRow,
} from "../../../packages/read-model/src/index";
import { readerGrant } from "./agent-api";
import { assertMethod, HttpError, json, READ_METHODS } from "./http";
import { evidenceReader } from "./observations";

export const PORTFOLIO_VALUATIONS_PATH = "/api/v2/portfolio-valuations";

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
/** Missing weeks the summary lists per metric; the rest are only counted. */
const MISSING_WEEKS_LISTED = 20;

const PARAMETERS = ["profile", "category", "metric", "from", "to", "offset", "detail"] as const;
const SOURCE = "sbi-securities";
const WEEK_MS = 7 * 86_400_000;

type Metric = (typeof PORTFOLIO_VALUATION_METRICS)[number];

interface ValuationRequest {
  profile: PortfolioValuationHistoryQuery["profile"];
  category: AssetHistoryCategory;
  metric: Metric | undefined;
  from: string | undefined;
  to: string | undefined;
  offset: number;
  detail: (typeof PORTFOLIO_VALUATION_DETAILS)[number];
}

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
  for (const key of params.keys()) {
    const value = params.get(key)!;
    if (
      !(PARAMETERS as readonly string[]).includes(key) ||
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
  const metric = params.get("metric");
  return {
    profile: oneOf(PORTFOLIO_VALUATION_PROFILES, params.get("profile"), "full"),
    category: oneOf(PORTFOLIO_VALUATION_CATEGORIES, params.get("category"), "ALL"),
    metric: metric === null ? undefined : oneOf(PORTFOLIO_VALUATION_METRICS, metric, "valuation"),
    from,
    to,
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

async function readPage(env: Env, request: ValuationRequest, offset: number) {
  return evidenceReader(env.DB).listPortfolioValuationHistory({
    profile: request.profile,
    category: request.category,
    ...(request.metric === undefined ? {} : { metric: request.metric }),
    ...(request.from === undefined ? {} : { from: request.from }),
    ...(request.to === undefined ? {} : { to: request.to }),
    offset,
  });
}

/** Saturdays between `first` and `last` (both held) with no point. */
function missingWeeks(weeks: ReadonlySet<string>, first: string, last: string): string[] {
  const missing: string[] = [];
  for (
    let time = Date.parse(`${first}T00:00:00Z`) + WEEK_MS;
    time < Date.parse(`${last}T00:00:00Z`);
    time += WEEK_MS
  ) {
    const week = new Date(time).toISOString().slice(0, 10);
    if (!weeks.has(week)) missing.push(week);
  }
  return missing;
}

async function summary(env: Env, request: ValuationRequest) {
  const byMetric = new Map<string, Set<string>>();
  let offset = 0;
  for (;;) {
    const rows = await readPage(env, request, offset);
    for (const row of rows.slice(0, PORTFOLIO_VALUATIONS_PAGE)) {
      const weeks = byMetric.get(row.metric) ?? new Set<string>();
      weeks.add(row.as_of);
      byMetric.set(row.metric, weeks);
    }
    if (rows.length <= PORTFOLIO_VALUATIONS_PAGE) break;
    offset += PORTFOLIO_VALUATIONS_PAGE;
    // Past the bound the summary would be a partial count: refused, never cut.
    if (offset >= PORTFOLIO_VALUATIONS_SUMMARY_ROWS)
      throw new HttpError(413, "result_limit_exceeded", [], { retryWith: { detail: "full" } });
  }
  const metrics = PORTFOLIO_VALUATION_METRICS.filter(
    (metric) => request.metric === undefined || request.metric === metric,
  ).map((metric) => {
    const weeks = byMetric.get(metric) ?? new Set<string>();
    const sorted = [...weeks].sort();
    const first = sorted[0] ?? null;
    const last = sorted.at(-1) ?? null;
    const missing = first !== null && last !== null ? missingWeeks(weeks, first, last) : [];
    return {
      metric,
      points: weeks.size,
      first,
      last,
      missingWeeks: missing.length,
      missing: missing.slice(0, MISSING_WEEKS_LISTED),
    };
  });
  return { metrics };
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
    source: SOURCE,
    profile: request.profile,
    category: request.category,
    detail: request.detail,
  };
  if (request.detail === "summary") return { ...scope, ...(await summary(env, request)) };
  const rows = await readPage(env, request, request.offset);
  const items = rows.slice(0, PORTFOLIO_VALUATIONS_PAGE).map(point);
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
