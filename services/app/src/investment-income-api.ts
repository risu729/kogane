// `GET /api/v2/investment-income?view=dividends|sales`: the dividends and the
// sales SBI証券 reports since 2021-08-01, from the latest complete history it
// stored (ADR 0106 and its 2026-12-25 amendment), as
// `ObservationReader.listSbiIncomeHistory` selects them. Read-only, GET-only,
// under the reader authority every signed-in subject already has over the
// other GET routes; `kogane.investment-income.read` answers the same reader
// (ADR 0081).
//
// `detail=summary` (the default) adds the rows up by year and currency.
// `detail=full` lists them, newest first, 100 a page (ADR 0128). A row is one
// payment or one sale with the amounts the provider states for it; one it does
// not state is null, and so is the year's sum it belongs to. Nothing is
// converted, and no dividend is added to a gain.
import {
  DIVIDEND_AMOUNTS,
  DIVIDEND_TOTALS,
  INVESTMENT_INCOME_DETAILS,
  INVESTMENT_INCOME_PATH,
  INVESTMENT_INCOME_SINCE,
  INVESTMENT_INCOME_VIEWS,
  SALE_AMOUNTS,
  SALE_TOTALS,
  type InvestmentIncomeCurrency,
  type InvestmentIncomeView,
} from "../../../packages/observation-shared/src/investment-income-contract.ts";
import { offsetPagedFields } from "../../../packages/observation-shared/src/paging-contract.ts";
import { isOneOf } from "../../../packages/domain/src/guards.ts";
import { validLocalDateText } from "../../../packages/domain/src/time.ts";
import {
  decimalLiteral,
  decimalToString,
  sumDecimals,
} from "../../../packages/domain/src/values.ts";
import { PAGE_LIMIT } from "../../../packages/read-model/src/scope.ts";
import type { SbiIncomeHistoryRow } from "../../../packages/read-model/src/index";
import { readerGrant } from "./agent-api";
import { assertMethod, HttpError, json, READ_METHODS } from "./http";
import { evidenceReader } from "./observations";

export { INVESTMENT_INCOME_PATH };

/** Payments or sales on one `full` page. */
export const INVESTMENT_INCOME_PAGE = 100;
/** The deepest offset a `full` page reaches. */
export const INVESTMENT_INCOME_MAX_OFFSET = 10_000;
/** The most stored rows one answer walks: about 2,000 payments. */
const MAX_ROWS = 10_000;

/** The stored metric of each amount the answer names. */
const METRICS: Record<InvestmentIncomeView, Readonly<Record<string, string>>> = {
  dividends: {
    gross: "income_gross",
    tax: "income_tax",
    incomeTax: "income_income_tax",
    residentTax: "income_resident_tax",
    net: "income_net",
  } satisfies Record<(typeof DIVIDEND_AMOUNTS)[number], string>,
  sales: {
    proceeds: "sale_proceeds",
    gainBeforeTax: "realised_gain_before_tax",
    unitPrice: "sale_unit_price",
    averageAcquisitionUnitCost: "average_acquisition_unit_cost",
  } satisfies Record<(typeof SALE_AMOUNTS)[number], string>,
};
const PARAMETERS = ["view", "detail", "from", "to", "offset"];

interface IncomeRequest {
  view: InvestmentIncomeView;
  detail: (typeof INVESTMENT_INCOME_DETAILS)[number];
  from: string | undefined;
  to: string | undefined;
  offset: number;
}

function parse(params: URLSearchParams): IncomeRequest {
  for (const [key, value] of params)
    if (!PARAMETERS.includes(key) || params.getAll(key).length !== 1 || value === "")
      throw new HttpError(400, "invalid_query");
  const view = params.get("view");
  const detail = params.get("detail") ?? "summary";
  if (!isOneOf(INVESTMENT_INCOME_VIEWS)(view) || !isOneOf(INVESTMENT_INCOME_DETAILS)(detail))
    throw new HttpError(400, "invalid_query");
  const from = params.get("from") ?? undefined;
  const to = params.get("to") ?? undefined;
  for (const date of [from, to])
    if (date !== undefined && !validLocalDateText(date)) throw new HttpError(400, "invalid_date");
  if (from !== undefined && to !== undefined && from > to)
    throw new HttpError(400, "invalid_date_range");
  const offsetText = params.get("offset");
  // The summary is unpaged: a position on it is a request for something else.
  if (offsetText !== null && detail === "summary")
    throw new HttpError(400, "invalid_query", ["offset"]);
  const offset = Number(offsetText ?? "0");
  if (!/^(0|[1-9]\d{0,5})$/u.test(offsetText ?? "0") || offset > INVESTMENT_INCOME_MAX_OFFSET)
    throw new HttpError(400, "invalid_offset");
  return { view, detail, from, to, offset };
}

/** Every stored row of the view's window, a bounded walk refused past its end. */
async function rowsOf(env: Env, request: IncomeRequest): Promise<SbiIncomeHistoryRow[]> {
  const reader = evidenceReader(env.DB);
  const rows: SbiIncomeHistoryRow[] = [];
  // The reader answers one row past its page to say that more follow.
  const step = PAGE_LIMIT - 1;
  for (let offset = 0; offset < MAX_ROWS; offset += step) {
    const page = await reader.listSbiIncomeHistory({
      kind: request.view === "dividends" ? "income" : "gains",
      ...(request.from === undefined ? {} : { from: request.from }),
      ...(request.to === undefined ? {} : { to: request.to }),
      offset,
    });
    rows.push(...page.slice(0, step));
    if (page.length <= step) return rows;
  }
  // A list cut at the bound would be a smaller sum: refused, never cut.
  throw new HttpError(413, "result_limit_exceeded");
}

interface Item {
  ref: string;
  date: string;
  settledOn?: string;
  code: string;
  name: string;
  accountType: string;
  quantity: string;
  currency: InvestmentIncomeCurrency;
  amounts: Record<string, string | null>;
}

const isoDate = (compact: unknown): string =>
  String(compact).replace(/^(\d{4})(\d{2})(\d{2})$/u, "$1-$2-$3");

/** One item per payment or sale, in the reader's order: newest first. */
function itemsOf(rows: readonly SbiIncomeHistoryRow[], view: InvestmentIncomeView): Item[] {
  const names = Object.entries(METRICS[view]);
  const items = new Map<string, Item>();
  for (const row of rows) {
    // The subject is the row's own identity within the one selected history.
    const key = `${row.source_account}\u0000${row.subject}`;
    let item = items.get(key);
    if (item === undefined) {
      const extra = JSON.parse(row.extra_json) as Record<string, unknown> & {
        _kogane: { quantityText: string };
      };
      item = {
        ref: `valuation:${row.id}`,
        date: row.as_of,
        ...(view === "sales" ? { settledOn: isoDate(extra["dispositionDate"]) } : {}),
        code: String(extra["productCode"]),
        name: String(extra["productName"]),
        accountType: String(extra["accountType"]),
        quantity: extra._kogane.quantityText,
        currency: row.currency,
        amounts: Object.fromEntries(names.map(([name]) => [name, null])),
      };
      items.set(key, item);
    }
    const name = names.find(([, metric]) => metric === row.metric)?.[0];
    if (name !== undefined) item.amounts[name] = row.amount_text;
  }
  return [...items.values()];
}

/** The exact sum of what every row states, or null when one does not state it. */
function total(items: readonly Item[], name: string): string | null {
  const amounts = items.map((item) => item.amounts[name] ?? null);
  return amounts.includes(null)
    ? null
    : decimalToString(sumDecimals(amounts.map((amount) => decimalLiteral(amount!))));
}

function byYear(items: readonly Item[], view: InvestmentIncomeView) {
  const groups = new Map<string, Item[]>();
  for (const item of items) {
    const key = `${item.date.slice(0, 4)} ${item.currency}`;
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  const totals: readonly string[] = view === "dividends" ? DIVIDEND_TOTALS : SALE_TOTALS;
  return [...groups]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([key, group]) => ({
      year: key.slice(0, 4),
      currency: group[0]!.currency,
      count: group.length,
      ...Object.fromEntries(totals.map((name) => [name, total(group, name)])),
    }));
}

/**
 * The answer of the route and of `kogane.investment-income.read` for these
 * query parameters, once the caller's authority is known. Its refusals are
 * `HttpError`s with the route's closed codes.
 */
export async function readInvestmentIncome(
  env: Env,
  params: URLSearchParams,
): Promise<Record<string, unknown>> {
  const request = parse(params);
  const rows = await rowsOf(env, request);
  const items = itemsOf(rows, request.view);
  const head = {
    apiVersion: 2,
    source: "sbi-securities",
    view: request.view,
    detail: request.detail,
    since: INVESTMENT_INCOME_SINCE,
    capturedAt: rows[0]?.fetched_at ?? null,
  };
  if (request.detail === "summary")
    return {
      ...head,
      count: items.length,
      first: items.at(-1)?.date ?? null,
      last: items[0]?.date ?? null,
      byYear: byYear(items, request.view),
    };
  const page = items.slice(request.offset, request.offset + INVESTMENT_INCOME_PAGE);
  return {
    ...head,
    items: page.map(({ amounts, ...item }) => ({ ...item, ...amounts })),
    ...offsetPagedFields({
      offset: request.offset,
      limit: INVESTMENT_INCOME_PAGE,
      returned: page.length,
      hasMore: items.length > request.offset + page.length,
    }),
  };
}

export async function investmentIncomeApi(
  request: Request,
  env: Env,
  url: URL,
  subject: string,
): Promise<Response | null> {
  if (url.pathname !== INVESTMENT_INCOME_PATH) return null;
  assertMethod(request, READ_METHODS);
  // The reader authority: every source and account, summaries and records.
  if (!readerGrant(subject).capabilities.includes("records.read"))
    throw new HttpError(403, "forbidden");
  return json(await readInvestmentIncome(env, url.searchParams));
}
