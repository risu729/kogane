// The usage checks of SBI証券 (ADR 0152): which products and cash movements the
// owner started to use that this collector does not collect. Every answer but
// one is read from responses the run already holds.
//
// `unused` needs a whole answer: no error marker, and rows that add up to the
// total beside them. For a cash statement that is one the collector accepted.
// My資産 states no number of rows, and whether its rows add up to the summary's
// valuation is not verified, so there only the markers are checked. A new
// category is `in_use` even in an answer that is not whole.
//
// My資産 lists only the categories the account has something in, and none for
// FX, CFDs, futures, options or metals: those sit in product accounts of their
// own, funded by transfers the yen statement counts apart. What neither shows is
// named in docs/sources/sbi-securities.md, 2026-12-24.
import type { TerminalReport } from "../../../packages/collection/src/index";
import {
  usageCheckReport,
  type UsageCheckResult,
} from "../../../packages/collection/src/usage-check";
import { cashPageMetadata } from "../../../packages/parsers/src/parsers/sbi-cash-history-schema";
import type { Artifact } from "./types";

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Holdings and deposits the collector stores, or that are no product of their own. */
const COLLECTED_CATEGORIES = new Set([
  "DOMESTIC_STOCK_SPOT",
  "FOREIGN_STOCK_US",
  "DOMESTIC_DEPOSIT",
  "FOREIGN_DEPOSIT",
  "SBI_HYBRID_DEPOSIT",
]);
const FUND = ["FUND"];
const FOREIGN_MMF = ["FOREIGN_MMF"];
const BOND = ["DOMESTIC_BOND", "FOREIGN_BOND"];
const MARGIN = ["DOMESTIC_STOCK_MARGIN"];
const NAMED_CATEGORIES = new Set([...FUND, ...FOREIGN_MMF, ...BOND, ...MARGIN]);

/** The `detailKbn` labels the yen statement parser reads. */
const COLLECTED_YEN_KINDS = new Set([
  "その他",
  "利金・配当金",
  "金融機関への出金",
  "金融機関からの入金",
]);
const COLLECTED_INCOME = new Set(["DOMESTIC_STOCK_SPOT", "FOREIGN_STOCK_US"]);
const COLLECTED_GAINS = new Set(["DOMESTIC_STOCK_SPOT"]);
const USD = "011";

/** A retained response, or undefined when it is missing or is no JSON object. */
function jsonOf(artifact: Artifact | undefined): Json | undefined {
  if (artifact === undefined) return undefined;
  if (artifact.bytes === undefined) return isObject(artifact.body) ? artifact.body : undefined;
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(artifact.bytes));
    return isObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

interface Seen {
  /** Every name readable in the answer. */
  readonly names: readonly string[];
  /** Whether the answer is whole, so that a name it lacks is absent. */
  readonly whole: boolean;
}

/** The named string of every row of each list; a row without one is not whole. */
function read(lists: readonly unknown[], key: string): Seen {
  const values = lists.flatMap((list) =>
    Array.isArray(list)
      ? list.map((row: unknown) => (isObject(row) ? row[key] : undefined))
      : [undefined],
  );
  const names = values.filter((name): name is string => typeof name === "string" && name !== "");
  return { names, whole: names.length === values.length };
}

function answer(seen: Seen, uncollected: (name: string) => boolean): UsageCheckResult {
  if (seen.names.some(uncollected)) return "in_use";
  return seen.whole ? "unused" : "unreadable";
}

const rowsOf = (value: unknown): Json[] => (Array.isArray(value) ? value.filter(isObject) : []);
const sum = (rows: readonly Json[], key: string): number =>
  rows.reduce((total, row) => total + (typeof row[key] === "number" ? row[key] : Number.NaN), 0);

/**
 * The categories of My資産; the cash is always one of them, so none is no answer.
 * A detail item is named by its detail too, unless that is the ordinary deposit.
 */
function heldCategories(assets: Json | undefined): Seen {
  const details = assets?.["summaryDetails"];
  const items = assets?.["summaryDetailItems"];
  const seen = read([details, items], "category");
  const kinds = read([items], "categoryDetail");
  const summary = assets?.["summary"];
  const marked = [summary, ...rowsOf(details), ...rowsOf(items)].some(
    (row) => !isObject(row) || row["assetsErrorType"] !== null,
  );
  return {
    names: [...seen.names, ...kinds.names.filter((kind) => kind !== "DEPOSIT_GENERAL")],
    whole: seen.whole && kinds.whole && !marked && rowsOf(details).length > 0,
  };
}

function incomeCategories(summary: Json | undefined): Seen {
  const rows = summary?.["dividendsSummaries"];
  const seen = read([rows], "category");
  return {
    names: seen.names,
    whole: seen.whole && sum(rowsOf(rows), "count") === summary?.["countTotal"],
  };
}

function gainCategories(answered: Json | undefined): Seen {
  const rows = answered?.["profitLossSummaryDetails"];
  const total = answered?.["profitLossSummary"];
  const seen = read([rows], "assetsBalanceCategory");
  return {
    names: seen.names,
    whole:
      seen.whole &&
      isObject(total) &&
      [total, ...rowsOf(rows)].every((row) => row["assetsErrorType"] === null) &&
      sum(rowsOf(rows), "total") === total["total"],
  };
}

/** The statement's own counts of transfers to and from the product accounts. */
function productAccountTransfer(firstPage: Json | undefined, accepted: boolean): UsageCheckResult {
  const counts = ["totalTransDepositCount", "totalTransPaymentCount"].map((key) => {
    const count = firstPage?.[key];
    return typeof count === "string" && /^\d+$/u.test(count) ? Number(count) : undefined;
  });
  if (counts.some((count) => count !== undefined && count > 0)) return "in_use";
  return accepted && counts.every((count) => count === 0) ? "unused" : "unreadable";
}

/** The total of a first page of the foreign statement, or undefined when the page contradicts itself. */
function foreignTotal(page: unknown): number | undefined {
  try {
    return cashPageMetadata(page, "foreign", 1).totalCount;
  } catch {
    return undefined;
  }
}

/**
 * Whether the statement of every foreign currency holds more than the USD one.
 * Its first page has the newest rows only, so an older row in another currency
 * shows only in the total. A USD row that arrives between the two requests looks
 * the same until the next run.
 */
function otherForeignCash(
  everyCurrency: unknown,
  usdPages: readonly (Json | undefined)[],
  accepted: boolean,
): UsageCheckResult {
  const every = isObject(everyCurrency) ? everyCurrency : undefined;
  const seen = read(
    [every, ...usdPages].map((page) => page?.["items"]),
    "cometCurrencyCode",
  );
  if (seen.names.some((currency) => currency !== USD)) return "in_use";
  const [total, usdTotal] = [foreignTotal(every), foreignTotal(usdPages[0])];
  if (total === undefined || usdTotal === undefined) return "unreadable";
  // Both totals passed the page checks, so this needs no accepted statement.
  if (total > usdTotal) return "in_use";
  return accepted && seen.whole && total === usdTotal ? "unused" : "unreadable";
}

/** The run's answers; a response it does not hold is `unreadable`, never unused. */
export function sbiUsageChecks(run: {
  readonly artifacts: readonly Artifact[];
  /** The first page of the foreign statement asked for every currency. */
  readonly everyForeignCurrency?: unknown;
}): TerminalReport[] {
  const of = (dataset: string) => run.artifacts.filter((entry) => entry.dataset === dataset);
  const first = (dataset: string) => jsonOf(of(dataset)[0]);
  const held = heldCategories(first("account-assets-current"));
  const holds = (categories: readonly string[]) =>
    answer(held, (category) => categories.includes(category));
  // The pages are stored as they arrive, the statement only once they passed
  // together: every row there once, the range uncut and no filter applied.
  const accepted = (statement: string) => of(statement).length === 1;
  const yenPages = of("yen-detail-history-page-source").map(jsonOf);
  const yenAccepted = yenPages.length > 0 && accepted("yen-detail-history");
  const yenKinds = read(
    yenPages.map((page) => page?.["depositRecordList"]),
    "detailKbn",
  );
  return [
    usageCheckReport("bond", holds(BOND)),
    usageCheckReport("foreign-mmf", holds(FOREIGN_MMF)),
    usageCheckReport("fund", holds(FUND)),
    usageCheckReport("margin-position", holds(MARGIN)),
    usageCheckReport(
      "other-holding",
      answer(held, (name) => !COLLECTED_CATEGORIES.has(name) && !NAMED_CATEGORIES.has(name)),
    ),
    usageCheckReport("product-account-transfer", productAccountTransfer(yenPages[0], yenAccepted)),
    usageCheckReport(
      "other-yen-cash",
      answer(
        { names: yenKinds.names, whole: yenKinds.whole && yenAccepted },
        (kind) => !COLLECTED_YEN_KINDS.has(kind),
      ),
    ),
    usageCheckReport(
      "other-foreign-cash",
      otherForeignCash(
        run.everyForeignCurrency,
        of("foreign-cash-history-page-source").map(jsonOf),
        accepted("foreign-cash-history"),
      ),
    ),
    usageCheckReport(
      "other-income",
      answer(
        incomeCategories(first("income-payments-summary-source")),
        (category) => !COLLECTED_INCOME.has(category),
      ),
    ),
    usageCheckReport(
      "other-realised-gain",
      answer(
        gainCategories(first("realised-gains-all-summary-source")),
        (category) => !COLLECTED_GAINS.has(category),
      ),
    ),
  ];
}
