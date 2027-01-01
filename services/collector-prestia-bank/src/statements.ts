import { parse, type DefaultTreeAdapterMap } from "parse5";

/**
 * PRESTIA Mobile statement list (取引明細書, #1253), read as observed on
 * 2026-12-10 (docs/sources/prestia.md "PRESTIA Mobile deposit-account activity
 * and statements"). Only the year choices and each row's issue month and row
 * index are read; nothing else on the page is kept.
 */
type Node = DefaultTreeAdapterMap["node"];

export class PrestiaStatementError extends Error {
  constructor(
    readonly code: PrestiaStatementErrorCode,
    /** The codes a provider message printed, such as `ACKSDSP13`; never its text. */
    readonly messageCodes: readonly string[] = [],
  ) {
    super(code);
    this.name = "PrestiaStatementError";
  }
}
/** Closed codes of the statement walk; a refused year list skips that year, any other failure stops the walk, never the run. */
export const PRESTIA_STATEMENT_ERROR_CODES = [
  "statement-http-error",
  "statement-list-unknown",
  "statement-provider-message",
  "statement-type-unknown",
  "statement-too-large",
  "statement-not-attempted",
  "statement-time-budget",
  "request-timeout",
  "network-error",
  "redirect-rejected",
  "response-too-large",
  "response-type-unknown",
  "response-encoding-unknown",
  "invalid-form-state",
  "invalid-cookie-update",
] as const;
export type PrestiaStatementErrorCode = (typeof PRESTIA_STATEMENT_ERROR_CODES)[number];

/** One statement PDF as the bank sent it. */
export interface PrestiaStatement {
  /** The listed issue month, `YYYY-MM`. */
  issueMonth: string;
  bytes: Uint8Array;
}
/** At most this many bytes per PDF, and over every PDF of one run. */
export const PRESTIA_STATEMENT_MAX_BYTES = 8 * 1024 * 1024;
export const PRESTIA_STATEMENT_RUN_MAX_BYTES = 64 * 1024 * 1024;
const PDF_PREFIX = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-
export function isPdf(bytes: Uint8Array): boolean {
  return bytes.byteLength > PDF_PREFIX.length && PDF_PREFIX.every((byte, i) => bytes[i] === byte);
}

function nodes(node: Node): Node[] {
  return [node, ...("childNodes" in node ? node.childNodes.flatMap(nodes) : [])];
}
function attr(node: Node, key: string): string | undefined {
  return "attrs" in node ? node.attrs.find((a) => a.name === key)?.value : undefined;
}
function tag(node: Node): string | undefined {
  return "tagName" in node ? node.tagName : undefined;
}
function text(node: Node): string {
  if (tag(node) === "script" || tag(node) === "style") return "";
  if (node.nodeName === "#text" && "value" in node) return node.value.replace(/\s+/gu, " ").trim();
  return ("childNodes" in node ? node.childNodes : [])
    .map(text)
    .join(" ")
    .replace(/\s+/gu, " ")
    .trim();
}
const fail = (): never => {
  throw new PrestiaStatementError("statement-list-unknown");
};
/** What a year search prints when the year has no statement (observed 2026-12-24). */
export const EMPTY_YEAR_CODE = "ACESLST01";

/**
 * A provider message fails the page, except `accepted` as its only code
 * (then true); only the codes it prints in brackets are kept.
 */
function refuseMessage(doc: Node, accepted?: string): boolean {
  const messages = nodes(doc)
    .filter((n) => ["errorMsgArea", "dispErrorMsgArea"].includes(attr(n, "id") ?? ""))
    .map(text)
    .filter((notice) => notice !== "");
  if (!messages.length) return false;
  const perNotice = messages.map((notice) =>
    [...notice.matchAll(/[(（]([A-Z_]{1,12}\d{1,6})[)）]/gu)].map((match) => match[1]!),
  );
  if (
    accepted !== undefined &&
    perNotice.every((codes) => codes.length === 1 && codes[0] === accepted)
  )
    return true;
  throw new PrestiaStatementError(
    "statement-provider-message",
    [...new Set(perNotice.flat())].slice(0, 4),
  );
}

/** The years the list offers (`select[name=selectOutputYear]`), newest first. */
export function readStatementYears(html: string): number[] {
  const doc = parse(html) as unknown as Node;
  refuseMessage(doc);
  const selects = nodes(doc).filter(
    (n) => tag(n) === "select" && attr(n, "name") === "selectOutputYear",
  );
  if (selects.length !== 1) fail();
  const years = nodes(selects[0]!)
    .filter((n) => tag(n) === "option")
    .map((n) => attr(n, "value") ?? "")
    .filter((value) => value !== "");
  if (!years.length || years.length > 8 || years.some((y) => !/^\d{4}$/u.test(y))) fail();
  const numbers = years.map(Number).sort((a, b) => b - a);
  if (new Set(numbers).size !== numbers.length) fail();
  return numbers;
}

const VIEW_LINK =
  /^(?:javascript:)?doTransaction\('\/accountinfo\/ACESLSTnext2','(\d{1,2})',[^)]*\bACESLST\b[^)]*\);?$/u;

/**
 * The rows of a statement list: issue month `YYYY/MM` and the row index its
 * 閲覧する link posts as `_SUBINDEX`. The menu page lists the most recent
 * months (`year` undefined); a year search (`ACESLSTnext1`, month すべて) lists
 * one year, and every row must belong to it. Months must be distinct and the
 * indexes 0, 1, 2… in row order. A year search whose only message is
 * `EMPTY_YEAR_CODE` has no row. Such a page still links statements, by its size the
 * menu's recent months: its list must be readable and hold no month of `year`.
 * Any other provider message, or a list with no row, fails closed.
 */
export function readStatementRows(
  html: string,
  year?: number,
): { issueMonth: string; index: number }[] {
  const doc = parse(html) as unknown as Node;
  if (!refuseMessage(doc, year === undefined ? undefined : EMPTY_YEAR_CODE))
    return listRows(doc, year);
  try {
    if (nodes(doc).some((n) => tag(n) === "td" && text(n).startsWith(`${year}/`))) fail();
    if (nodes(doc).some((n) => tag(n) === "a" && text(n) === "閲覧する")) listRows(doc);
  } catch (error) {
    if (!(error instanceof PrestiaStatementError)) throw error;
    throw new PrestiaStatementError(error.code, [EMPTY_YEAR_CODE]);
  }
  return [];
}

function listRows(doc: Node, year?: number): { issueMonth: string; index: number }[] {
  const tables = nodes(doc).filter(
    (n) =>
      tag(n) === "table" && (attr(n, "class") ?? "").split(/\s+/u).includes("mc_table-normal__1"),
  );
  if (tables.length !== 1) fail();
  const rows = nodes(tables[0]!)
    .filter((n) => tag(n) === "tr")
    .map((tr) =>
      ("childNodes" in tr ? tr.childNodes : []).filter((n) => ["td", "th"].includes(tag(n) ?? "")),
    )
    .filter((cells) => cells.some((cell) => tag(cell) === "td"));
  // An empty list without that message was never observed: it fails closed.
  if (!rows.length || rows.length > 13) fail();
  const months = new Set<string>();
  return rows.map((cells, position) => {
    if (cells.length !== 2 || cells.some((cell) => tag(cell) !== "td")) fail();
    const month = /^(\d{4})\/(\d{2})$/u.exec(text(cells[0]!));
    if (
      !month ||
      (year !== undefined && Number(month[1]) !== year) ||
      Number(month[2]) < 1 ||
      Number(month[2]) > 12
    )
      fail();
    const links = nodes(cells[1]!).filter((n) => tag(n) === "a" && text(n) === "閲覧する");
    const calls =
      links.length === 1
        ? [attr(links[0]!, "href"), attr(links[0]!, "onclick")]
            .map((value) => VIEW_LINK.exec(value ?? ""))
            .filter((match) => match !== null)
        : [];
    if (calls.length !== 1 || Number(calls[0]![1]) !== position) fail();
    const issueMonth = `${month![1]}-${month![2]}`;
    if (months.has(issueMonth)) fail();
    months.add(issueMonth);
    return { issueMonth, index: position };
  });
}

/**
 * Which statements a run downloads, with no stored state (ADR 0042 amendments
 * 2026-12-10, statements, and 2026-12-24). On the first day of a JST month, or
 * when the caller asks for every statement: every offered year up to the
 * newest year the menu lists (a newer year has no statement yet). Otherwise: only the menu's rows for the
 * current and previous issue months, so a new statement is kept within a day
 * of appearing.
 */
export function statementPlan(
  today: string,
  everyStatement = false,
): {
  full: boolean;
  years: (offered: readonly number[], menuMonths: readonly string[]) => number[];
  wanted: (issueMonth: string) => boolean;
} {
  const year = Number(today.slice(0, 4)),
    month = Number(today.slice(5, 7));
  const full = everyStatement || today.slice(8, 10) === "01";
  const current = today.slice(0, 7).replace("/", "-");
  const previous = month === 1 ? `${year - 1}-12` : `${year}-${String(month - 1).padStart(2, "0")}`;
  return {
    full,
    years: (offered, menuMonths) => {
      if (!full || !menuMonths.length) return [];
      const newest = Math.max(...menuMonths.map((m) => Number(m.slice(0, 4))));
      return offered.filter((y) => y <= newest);
    },
    wanted: (issueMonth) => issueMonth === current || issueMonth === previous,
  };
}
