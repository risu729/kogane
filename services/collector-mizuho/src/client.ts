import iconv from "iconv-lite";
import { parse, type DefaultTreeAdapterMap } from "parse5";
import {
  MizuhoParseError,
  parseAccountPage,
  parseHistoryPage,
  sanitizeMizuhoPage,
} from "../../../packages/parsers/src/parsers/mizuho-html";

type Node = DefaultTreeAdapterMap["node"];
type Account = ReturnType<typeof parseAccountPage>["accounts"][number];
type History = ReturnType<typeof parseHistoryPage>;
type Fetcher = (input: string, init: RequestInit) => Promise<Response>;
const ACCOUNT_ROUTE = "/servlet/MENSRV0100002B.do";
const HISTORY_ROUTE = "/servlet/BALINQ0301002B.do";
const HISTORY_PERIOD_ROUTE = "/servlet/ACCHST0411009B.do";
// The history page's `CSVダウンロード` and `PDFダウンロード` controls, observed
// 2026-12-10 (docs/sources/mizuho-bank.md "Statement file downloads").
const STATEMENT_ROUTES = {
  csv: "/servlet/ACCHST0411003B.do",
  pdf: "/servlet/ACCHST0411004B.do",
} as const;
/** The CSV's column header row, as observed (also on an empty window). */
const STATEMENT_CSV_HEADER = "明細通番,日付,お引出金額,お預入金額,残高,お取引内容";
/** The CSV's first preamble label, as observed. */
const STATEMENT_CSV_FIRST_LABEL = "支店名,";
const CORE = ["_FRAMEID", "_TARGETID", "_LUID", "_TOKEN", "_FORMID", "_SUBINDEX", "POSTKEY"];
const FIELDS = new Set([
  ...CORE,
  "CLIENT_ENV",
  "lstDateFromDay",
  "lstDateFromMonth",
  "lstDateFromYear",
  "lstDateToDay",
  "lstDateToMonth",
  "lstDateToYear",
  "rdoPopDate",
  "rdoPopDaw",
  "txbSearchWord",
  "txtEndOfLastMonth",
  "txtLast7Days",
  "txtStartOfLastMonth",
  "txtStartOfThisMonth",
  "txtThisDay",
]);
const FORM_NAMES = new Set(["MENTOP_02000B", "BALINQ_03010B", "ACCHST_04110B"]);
const REDIRECT_FIELDS = new Set([
  "REQTYPE",
  "_FRAMEID",
  "_TARGETID",
  "_LUID",
  "_TOKEN",
  "_SUBINDEX",
]);
const MAX_BYTES = 1024 * 1024;
/** A refusal bound for one statement file, not a provider limit. */
const MAX_STATEMENT_BYTES = 2 * 1024 * 1024;
/**
 * One statement download's own bound, and the time kept back for each account
 * whose HTML reads are still to come: a download starts only while
 * `reserveMs` for each later account plus `reserveMs` for itself remains, and
 * its own timer leaves the later accounts' reserve untouched. So a slow bank
 * costs statement files, never a later account's balance or history.
 */
const STATEMENT_LIMITS = { timeoutMs: 15_000, reserveMs: 20_000 };
/**
 * The most shorter-period reads one run makes for histories that do not fit on
 * one page, over all accounts. A bound on this client, not a provider limit.
 */
const MAX_PERIOD_READS = 40;
const DAY_MS = 86_400_000;
/** Transport failures after which no later download in the run is tried. */
const STATEMENT_STOP_CODES = new Set<string>([
  "statement-timeout",
  "statement-network-error",
  "statement-http-error",
  "statement-unexpected-response",
]);

export interface MizuhoFormState {
  name: string;
  fields: Record<string, string>;
}
/** Private session material supplied by its owner; never log or persist unencrypted. */
export interface MizuhoSession {
  origin: string;
  cookies: string;
  userAgent: string;
  referer: string;
  form: MizuhoFormState;
}
export interface MizuhoCollection {
  accounts: Account[];
  /** Cards on the first account list that state a kind Kogane does not collect. */
  otherAccountCount: number;
  /**
   * The closed code of each statement download that did not yield a file. They never
   * make the run partial: the files are evidence only, and the next run's
   * overlapping window downloads them again.
   */
  statementIssues: string[];
  histories: History[];
  partial: boolean;
  issues: string[];
  failedUnits: string[];
  /** The closed code that stopped each failed unit, keyed by its unit key. */
  failedUnitCodes: Record<string, string>;
  artifacts: MizuhoArtifact[];
  session: MizuhoSession;
}
export type MizuhoArtifact =
  | {
      artifactKey: string;
      unitKey: string;
      dataset:
        | "mizuho-account-list-html"
        | "mizuho-ordinary-history-html"
        | "mizuho-ordinary-history-unparsed-html";
      body: string;
      mediaType: "text/html";
      partial: boolean;
    }
  | {
      artifactKey: string;
      unitKey: string;
      /** The bank's statement file, byte for byte (ADR 0136). */
      dataset: "mizuho-ordinary-statement-csv" | "mizuho-ordinary-statement-pdf";
      body: Uint8Array;
      mediaType: "text/csv" | "application/pdf";
      partial: false;
    };
/** Why a statement download yielded no file; logged only, never a failed unit. */
export const MIZUHO_STATEMENT_ISSUE_CODES = [
  "statement-skipped-budget",
  "statement-timeout",
  "statement-network-error",
  "statement-http-error",
  "statement-unexpected-response",
  "statement-too-large",
  "statement-invalid-pdf",
  "statement-invalid-csv",
] as const;
type StatementIssue = (typeof MIZUHO_STATEMENT_ISSUE_CODES)[number];
class StatementError extends Error {
  readonly code: StatementIssue;
  constructor(code: StatementIssue) {
    super(code);
    this.code = code;
  }
}
export const MIZUHO_CLIENT_ERROR_CODES = [
  "mizuho-credentials-missing",
  "invalid-login-credentials",
  "login-required",
  "login-challenge-required",
  "login-unrecognized-page",
  "login-redirect-rejected",
  "login-timeout",
  "login-network-error",
  "login-http-error",
  "invalid-session-origin",
  "invalid-session-referer",
  "invalid-form-state",
  "response-too-large",
  "authentication-required",
  "unrecognized-form",
  "unexpected-form-control",
  "duplicate-form-control",
  "unencodable-form-state",
  "invalid-session-cookies",
  "invalid-session-cookie-update",
  "unsupported-session-cookie-path",
  "read-redirect-rejected",
  "invalid-collection-limits",
  "invalid-session",
  "invalid-session-json",
  "collection-timeout",
  "invalid-history-transition",
  "invalid-history-period",
  "read-network-error",
  "read-http-error",
  "unexpected-response-type",
  "empty-response",
  "unexpected-read-page",
  "account-list-changed",
  "invalid-account-read-event",
  "read-parse-error",
  "internal-error",
] as const;
export const MIZUHO_LOGIN_CHECKS = [
  "form-count",
  "field-value",
  "missing-token",
  "credential-controls",
  "entry-base",
  "post-login-form",
] as const;
export const MIZUHO_LOGIN_FORMS = [
  "LOGBNK_00000B",
  "LOGBNK_00005B",
  "LOGCNF_02400B",
  "MENTOP_02000B",
] as const;
export const MIZUHO_HTTP_STATUS_CLASSES = ["2xx", "3xx", "4xx", "5xx"] as const;
export interface MizuhoLoginDiagnostic {
  loginCheck: (typeof MIZUHO_LOGIN_CHECKS)[number];
  httpStatusClass: (typeof MIZUHO_HTTP_STATUS_CLASSES)[number];
  expectedForm: (typeof MIZUHO_LOGIN_FORMS)[number];
}
export class MizuhoClientError extends Error {
  constructor(
    readonly code: string,
    readonly loginDiagnostic?: MizuhoLoginDiagnostic,
  ) {
    super(code);
    this.name = "MizuhoClientError";
  }
}
/**
 * Every code `parseAccountPage`, `parseHistoryPage` and `sanitizeMizuhoPage`
 * throw (packages/parsers/src/parsers/mizuho-html.ts). Kept here, not in the
 * parser, so the parser's code digest and version stay unchanged; a code the
 * parser gains later reads `internal-error` until it is listed.
 */
export const MIZUHO_HTML_ERROR_CODES = [
  "account-mismatch",
  "authentication-required",
  "conflicting-responsive-balances",
  "duplicate-account",
  "duplicate-row-index",
  "inconsistent-row-count",
  "invalid-account-context",
  "invalid-account-identifier",
  "invalid-amount-column",
  "invalid-count",
  "invalid-displayed-range",
  "invalid-html-size",
  "invalid-row-index",
  "invalid-text",
  "invalid-transaction-currency",
  "invalid-transaction-date",
  "invalid-yen-amount",
  "missing-or-duplicate-balance",
  "missing-or-duplicate-field",
  "unrecognized-empty-state",
  "unrecognized-page",
  "unsupported-account-kind",
  "unsupported-transaction-currency",
] as const;
/**
 * A page check the shared Mizuho HTML parser refused, as `parse-<its code>`:
 * the parser's own closed code, so a refused page names the check instead of
 * one `read-parse-error` for all of them.
 */
export const MIZUHO_PARSE_ERROR_CODES = MIZUHO_HTML_ERROR_CODES.map(
  (code) => `parse-${code}` as const,
);
export function safeMizuhoErrorCode(error: unknown): string {
  if (
    error instanceof MizuhoClientError &&
    (MIZUHO_CLIENT_ERROR_CODES as readonly string[]).includes(error.code)
  )
    return error.code;
  if (
    error instanceof MizuhoParseError &&
    (MIZUHO_HTML_ERROR_CODES as readonly string[]).includes(error.code)
  )
    return `parse-${error.code}`;
  return "internal-error";
}
function fail(code: string): never {
  throw new MizuhoClientError(code);
}
function attr(node: Node, name: string): string | undefined {
  return "attrs" in node ? node.attrs.find((a) => a.name === name)?.value : undefined;
}
function descendants(node: Node): Node[] {
  const pending = [node],
    result: Node[] = [];
  while (pending.length) {
    const current = pending.pop()!;
    result.push(current);
    if ("childNodes" in current) pending.push(...[...current.childNodes].reverse());
  }
  return result;
}
function tag(node: Node): string | undefined {
  return "tagName" in node ? node.tagName : undefined;
}
function officialOrigin(input: string): string {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return fail("invalid-session-origin");
  }
  if (
    url.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password ||
    !/^web\d*\.ib\.mizuhobank\.co\.jp$/u.test(url.hostname) ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    fail("invalid-session-origin");
  return url.origin;
}
function privateUrl(input: string, origin: string): string {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return fail("invalid-session-referer");
  }
  if (
    url.origin !== origin ||
    url.username ||
    url.password ||
    url.hash ||
    !/^\/servlet\/[A-Z]{6}\d{7}[A-Z](?:AJAX)?\.do$/u.test(url.pathname)
  )
    fail("invalid-session-referer");
  return url.href;
}
function validateForm(form: MizuhoFormState): void {
  if (!form || !FORM_NAMES.has(form.name) || !form.fields || typeof form.fields !== "object")
    fail("invalid-form-state");
  if (
    CORE.some((key) => typeof form.fields[key] !== "string") ||
    form.fields._FORMID !== form.name ||
    !form.fields._FRAMEID ||
    !form.fields._TOKEN ||
    !form.fields.POSTKEY
  )
    fail("invalid-form-state");
  if (
    Object.entries(form.fields).some(
      ([key, value]) =>
        !FIELDS.has(key) ||
        typeof value !== "string" ||
        value.length > 8192 ||
        /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value),
    )
  )
    fail("invalid-form-state");
  if (JSON.stringify(form.fields).length > 64 * 1024) fail("invalid-form-state");
}
/** A disabled fieldset excludes controls outside its first legend. A
 * nested fieldset can still disable a control within that legend. */
function disabledByFieldset(control: Node): boolean {
  let child = control;
  while ("parentNode" in child && child.parentNode) {
    const parent: Node = child.parentNode;
    if (tag(parent) === "fieldset" && attr(parent, "disabled") !== undefined) {
      const firstLegend =
        "childNodes" in parent ? parent.childNodes.find((n) => tag(n) === "legend") : undefined;
      if (child !== firstLegend) return true;
    }
    child = parent;
  }
  return false;
}
function enabledOption(option: Node): boolean {
  if (attr(option, "disabled") !== undefined) return false;
  const parent = "parentNode" in option ? option.parentNode : null;
  return !parent || tag(parent) !== "optgroup" || attr(parent, "disabled") === undefined;
}
/** Extract only successful controls needed to reproduce an already observed read event. */
export function extractMizuhoForm(html: string): MizuhoFormState {
  if (html.length > MAX_BYTES) fail("response-too-large");
  const all = descendants(parse(html));
  const forms = all.filter((node) => tag(node) === "form");
  if (forms.some((node) => /^LOG/u.test(attr(node, "name") ?? ""))) fail("authentication-required");
  if (forms.length !== 1) fail("unrecognized-form");
  const node = forms[0]!;
  const name = attr(node, "name") ?? "";
  const fields: Record<string, string> = {};
  for (const field of descendants(node)) {
    const fieldTag = tag(field);
    if (
      !["input", "select", "textarea", "button"].includes(fieldTag ?? "") ||
      attr(field, "disabled") !== undefined
    )
      continue;
    const key = attr(field, "name");
    if (!key) continue;
    const type = (attr(field, "type") ?? (fieldTag === "button" ? "submit" : "text")).toLowerCase();
    if (["submit", "reset", "button", "image"].includes(type)) continue;
    if (!FIELDS.has(key) || type === "password" || type === "file" || fieldTag === "textarea")
      fail("unexpected-form-control");
    if ((type === "radio" || type === "checkbox") && attr(field, "checked") === undefined) continue;
    if (disabledByFieldset(field)) fail("unexpected-form-control");
    let value = attr(field, "value") ?? (type === "radio" || type === "checkbox" ? "on" : "");
    if (fieldTag === "select") {
      if (attr(field, "multiple") !== undefined) fail("unexpected-form-control");
      const options = descendants(field).filter((n) => tag(n) === "option");
      const selected = options.filter((n) => attr(n, "selected") !== undefined);
      if (selected.length > 1) fail("unexpected-form-control");
      // A disabled choice is still the selection, but yields no field on
      // submission. Only a dropdown with no selection defaults to an option.
      const list = Number.parseInt(attr(field, "size") ?? "1", 10) > 1;
      const option = selected[0] ?? (list ? undefined : options.find(enabledOption));
      if (!option || !enabledOption(option) || attr(option, "value") === undefined)
        fail("unexpected-form-control");
      value = attr(option, "value")!;
    }
    if (Object.hasOwn(fields, key)) fail("duplicate-form-control");
    fields[key] = value;
  }
  const result = { name, fields };
  validateForm(result);
  return result;
}
export function encodeForm(fields: Record<string, string>): string {
  const encode = (value: string) => {
    const bytes = iconv.encode(value, "shift_jis");
    if (iconv.decode(bytes, "shift_jis") !== value) fail("unencodable-form-state");
    return [...bytes]
      .map((b) =>
        /[A-Za-z0-9*._-]/u.test(String.fromCharCode(b))
          ? String.fromCharCode(b)
          : b === 32
            ? "+"
            : `%${b.toString(16).toUpperCase().padStart(2, "0")}`,
      )
      .join("");
  };
  return Object.entries(fields)
    .map(([key, value]) => `${encode(key)}=${encode(value)}`)
    .join("&");
}
function accountReadIndexes(html: string, accounts: readonly Account[]): Map<string, string> {
  const result = new Map<string, string>();
  for (const card of descendants(parse(html)).filter((node) =>
    (attr(node, "class") ?? "").split(/\s+/u).includes("btn-account"),
  )) {
    const identifiers = descendants(card)
      .map((node) => attr(node, "id") ?? "")
      .filter((id) => /^txtAccType_\d{3}$/u.test(id));
    const event = /doTransaction\(\s*['"]\/BALINQ0301002B['"]\s*,\s*['"](0|[1-9]\d{0,2})['"]/u.exec(
      attr(card, "onclick") ?? "",
    );
    const index = identifiers[0]?.slice("txtAccType_".length);
    // A card of another kind opens a page nothing here reads.
    if (index && !accounts.some((account) => account.sourceIndex === index)) continue;
    if (
      identifiers.length !== 1 ||
      !index ||
      !event ||
      Number(index) !== Number(event[1]) ||
      result.has(index)
    )
      fail("invalid-account-read-event");
    result.set(index, event[1]!);
  }
  return result;
}
function cookieMap(header: string): Map<string, string> {
  if (
    typeof header !== "string" ||
    !header ||
    header.length > 32 * 1024 ||
    /[^\x20-\x7e]/u.test(header)
  )
    fail("invalid-session-cookies");
  const result = new Map<string, string>();
  for (const part of header.split(";")) {
    const match = /^\s*([!#$%&'*+.^_`|~A-Za-z0-9-]+)=([^;]*)$/u.exec(part);
    if (!match || result.has(match[1]!)) fail("invalid-session-cookies");
    result.set(match[1]!, match[2]!);
  }
  return result;
}
/** Strict secret JSON validation, without accepting passwords or captured HTML artifacts. */
export function parseSession(value: string): MizuhoSession {
  let input: MizuhoSession;
  try {
    if (typeof value !== "string" || value.length > 128 * 1024) fail("invalid-session-json");
    input = JSON.parse(value) as MizuhoSession;
  } catch {
    return fail("invalid-session-json");
  }
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).some(
      (key) => !["origin", "cookies", "userAgent", "referer", "form"].includes(key),
    ) ||
    !input.form ||
    typeof input.form !== "object" ||
    Array.isArray(input.form) ||
    Object.keys(input.form).some((key) => !["name", "fields"].includes(key)) ||
    typeof input.userAgent !== "string" ||
    !input.userAgent ||
    input.userAgent.length > 1024 ||
    /[^\x20-\x7e]/u.test(input.userAgent)
  )
    fail("invalid-session-json");
  const origin = officialOrigin(input.origin);
  const referer = privateUrl(input.referer, origin);
  validateForm(input.form);
  cookieMap(input.cookies);
  return {
    origin,
    cookies: input.cookies,
    userAgent: input.userAgent,
    referer,
    form: { name: input.form.name, fields: { ...input.form.fields } },
  };
}
export function absorbCookies(
  cookies: Map<string, string>,
  response: Response,
  origin: string,
): void {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  const combined = response.headers.get("set-cookie");
  const values =
    headers.getSetCookie?.() ?? (combined ? combined.split(/,(?=\s*[^;,=\s]+=)/u) : []);
  const host = new URL(origin).hostname;
  for (const value of values) {
    const [pair, ...parts] = value.split(";");
    const match = /^\s*([!#$%&'*+.^_`|~A-Za-z0-9-]+)=([^;\r\n]*)$/u.exec(pair ?? "");
    if (!match) fail("invalid-session-cookie-update");
    const attrs = new Map(
      parts.map((part) => {
        const [key, ...rest] = part.trim().split("=");
        return [key!.toLowerCase(), rest.join("=")] as const;
      }),
    );
    const domain = (attrs.get("domain") ?? host).replace(/^\./u, "").toLowerCase();
    if (
      !(host === domain || host.endsWith(`.${domain}`)) ||
      ![host, "ib.mizuhobank.co.jp", "mizuhobank.co.jp"].includes(domain)
    )
      fail("invalid-session-cookie-update");
    if (attrs.has("path") && !["/", "/servlet", "/servlet/"].includes(attrs.get("path")!))
      fail("unsupported-session-cookie-path");
    const age = attrs.get("max-age");
    if (
      match[2] === "" ||
      (age !== undefined && /^-?\d+$/u.test(age) && Number(age) <= 0) ||
      (age === undefined && attrs.has("expires") && Date.parse(attrs.get("expires")!) <= Date.now())
    )
      cookies.delete(match[1]!);
    else cookies.set(match[1]!, match[2]!);
  }
}
function redirectUrl(location: string | null, target: string, origin: string): string {
  if (!location) fail("read-redirect-rejected");
  let next: URL;
  try {
    next = new URL(location, target);
  } catch {
    return fail("read-redirect-rejected");
  }
  const names = [...next.searchParams.keys()];
  if (
    next.origin !== origin ||
    next.username ||
    next.password ||
    next.hash ||
    next.pathname !== new URL(target).pathname ||
    names.length !== REDIRECT_FIELDS.size ||
    names.some((key) => !REDIRECT_FIELDS.has(key)) ||
    new Set(names).size !== names.length
  )
    fail("read-redirect-rejected");
  return next.href;
}

/** Use the bank's query-day control, never a transaction date or caller-supplied window. */
function retainedHistoryFields(form: MizuhoFormState): Record<string, string> {
  const value = form.fields.txtThisDay;
  if (form.name !== "ACCHST_04110B" || !value || !/^\d{8}$/u.test(value))
    fail("invalid-history-period");
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(4, 6));
  const day = Number(value.slice(6, 8));
  const end = new Date(Date.UTC(year, month - 1, day));
  if (
    year < 2000 ||
    end.getUTCFullYear() !== year ||
    end.getUTCMonth() + 1 !== month ||
    end.getUTCDate() !== day
  )
    fail("invalid-history-period");
  // The observed selector exposes this month and the preceding two calendar months.
  const start = new Date(Date.UTC(year, month - 3, 1));
  return {
    rdoPopDate: "4",
    rdoPopDaw: "0",
    txbSearchWord: "",
    lstDateFromYear: String(start.getUTCFullYear()),
    lstDateFromMonth: String(start.getUTCMonth() + 1),
    lstDateFromDay: "1",
    lstDateToYear: String(year),
    lstDateToMonth: String(month),
    lstDateToDay: String(day),
  };
}
/** The selected period as whole UTC days, the unit a period is split in. */
interface DayRange {
  readonly from: number;
  readonly to: number;
}
function dayRange(fields: Record<string, string>): DayRange {
  const day = (edge: "From" | "To") =>
    Date.UTC(
      Number(fields[`lstDate${edge}Year`]),
      Number(fields[`lstDate${edge}Month`]) - 1,
      Number(fields[`lstDate${edge}Day`]),
    ) / DAY_MS;
  return { from: day("From"), to: day("To") };
}
function dayParts(day: number): [year: string, month: string, day: string] {
  const date = new Date(day * DAY_MS);
  return [String(date.getUTCFullYear()), String(date.getUTCMonth() + 1), String(date.getUTCDate())];
}
/** The retained period's own controls with only its two dates replaced. */
function periodFieldsFor(
  retained: Record<string, string>,
  range: DayRange,
): Record<string, string> {
  const [fromYear, fromMonth, fromDay] = dayParts(range.from);
  const [toYear, toMonth, toDay] = dayParts(range.to);
  return {
    ...retained,
    lstDateFromYear: fromYear,
    lstDateFromMonth: fromMonth,
    lstDateFromDay: fromDay,
    lstDateToYear: toYear,
    lstDateToMonth: toMonth,
    lstDateToDay: toDay,
  };
}
const compactDay = (day: number): string => yyyymmdd(...dayParts(day));
function matchesHistoryPeriod(form: MizuhoFormState, fields: Record<string, string>): boolean {
  return Object.entries(fields).every(([key, value]) => form.fields[key] === value);
}

/** Is this the observed statement CSV: Shift_JIS, the preamble, then the column header? */
function isStatementCsv(bytes: Uint8Array): boolean {
  const text = iconv.decode(bytes, "shift_jis");
  if (text.includes("\uFFFD") || !text.startsWith(STATEMENT_CSV_FIRST_LABEL)) return false;
  return text.split("\r\n").includes(STATEMENT_CSV_HEADER);
}
function yyyymmdd(year: string, month: string, day: string): string {
  return `${year}${month.padStart(2, "0")}${day.padStart(2, "0")}`;
}

/**
 * No login, retries, guessed pagination, or bank-write endpoints. A history
 * longer than one page is read as shorter periods, never through a next-page
 * control. The only downloads are the history page's observed statement CSV
 * and PDF.
 */
export async function collectMizuho(options: {
  session: MizuhoSession;
  fetcher?: Fetcher;
  timeoutMs?: number;
  maxAccounts?: number;
  /** Download each account's statement CSV and PDF after its history page (default on). */
  statements?: boolean;
  /** Tests only: shorter statement bounds than `STATEMENT_LIMITS`. */
  statementLimits?: { timeoutMs: number; reserveMs: number };
  onPhase?: (phase: "account-list" | "history" | "statement") => void;
}): Promise<MizuhoCollection> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const maxAccounts = options.maxAccounts ?? 10;
  if (
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 120_000 ||
    !Number.isInteger(maxAccounts) ||
    maxAccounts < 1 ||
    maxAccounts > 25
  )
    fail("invalid-collection-limits");
  const input = options.session;
  if (
    !input ||
    typeof input.userAgent !== "string" ||
    !input.userAgent ||
    input.userAgent.length > 1024 ||
    /[\r\n]/u.test(input.userAgent)
  )
    fail("invalid-session");
  const origin = officialOrigin(input.origin);
  let referer = privateUrl(input.referer, origin);
  validateForm(input.form);
  let state: MizuhoFormState = { name: input.form.name, fields: { ...input.form.fields } };
  const cookies = cookieMap(input.cookies);
  const fetcher = options.fetcher ?? fetch;
  const deadlineAt = Date.now() + timeoutMs;
  const controller = new AbortController();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let fileReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      void reader?.cancel().catch(() => {});
      void fileReader?.cancel().catch(() => {});
      reject(new MizuhoClientError("collection-timeout"));
    }, timeoutMs);
  });
  const cookieHeader = () => [...cookies].map(([key, value]) => `${key}=${value}`).join("; ");
  async function request(
    route: typeof ACCOUNT_ROUTE | typeof HISTORY_ROUTE | typeof HISTORY_PERIOD_ROUTE,
    index = "",
    periodFields?: Record<string, string>,
  ): Promise<string> {
    if (controller.signal.aborted) fail("collection-timeout");
    if (
      route === HISTORY_ROUTE &&
      (state.name !== "BALINQ_03010B" || !/^(0|[1-9]\d{0,2})$/u.test(index))
    )
      fail("invalid-history-transition");
    if (
      route === HISTORY_PERIOD_ROUTE &&
      (state.name !== "ACCHST_04110B" || index !== "" || !periodFields)
    )
      fail("invalid-history-transition");
    const fields = {
      ...state.fields,
      ...(route === HISTORY_PERIOD_ROUTE ? periodFields : {}),
      _SUBINDEX: index,
      _TARGETID: state.fields._FRAMEID!,
    };
    const target = origin + route;
    let url = target;
    let body: string | undefined = encodeForm(fields);
    for (let step = 0; step < 2; step++) {
      const headers: Record<string, string> = {
        accept: "text/html",
        "accept-language": "ja,en;q=0.8",
        "user-agent": input.userAgent,
        cookie: cookieHeader(),
        referer,
      };
      if (body !== undefined) {
        headers["content-type"] = "application/x-www-form-urlencoded";
        headers.origin = origin;
      }
      let response: Response;
      try {
        response = await fetcher(url, {
          method: body === undefined ? "GET" : "POST",
          headers,
          ...(body === undefined ? {} : { body }),
          redirect: "manual",
          credentials: "omit",
          cache: "no-store",
          signal: controller.signal,
        });
      } catch {
        return fail(controller.signal.aborted ? "collection-timeout" : "read-network-error");
      }
      if (controller.signal.aborted) {
        void response.body?.cancel().catch(() => {});
        fail("collection-timeout");
      }
      absorbCookies(cookies, response, origin);
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        void response.body?.cancel().catch(() => {});
        if (step !== 0 || ![302, 303].includes(response.status)) fail("read-redirect-rejected");
        url = redirectUrl(response.headers.get("location"), target, origin);
        body = undefined;
        continue;
      }
      if (response.status !== 200) {
        void response.body?.cancel().catch(() => {});
        fail([401, 403].includes(response.status) ? "authentication-required" : "read-http-error");
      }
      if (!/^text\/html(?:;|$)/iu.test(response.headers.get("content-type") ?? "")) {
        void response.body?.cancel().catch(() => {});
        fail("unexpected-response-type");
      }
      if (Number(response.headers.get("content-length")) > MAX_BYTES) {
        void response.body?.cancel().catch(() => {});
        fail("response-too-large");
      }
      reader = response.body?.getReader();
      if (!reader) fail("empty-response");
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (true) {
        const item = await reader.read();
        if (controller.signal.aborted) fail("collection-timeout");
        if (item.done) break;
        size += item.value.byteLength;
        if (size > MAX_BYTES) {
          void reader.cancel().catch(() => {});
          fail("response-too-large");
        }
        chunks.push(item.value);
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      const html = iconv.decode(bytes, "shift_jis");
      state = extractMizuhoForm(html);
      if (state.name !== (route === ACCOUNT_ROUTE ? "BALINQ_03010B" : "ACCHST_04110B"))
        fail("unexpected-read-page");
      referer = url;
      return html;
    }
    return fail("read-redirect-rejected");
  }
  /**
   * Download one statement file for the history page in `state`, with that
   * page's own form state and period (observed: the download neither
   * navigates nor consumes `_TOKEN`/`POSTKEY`, so `state` is kept). Returns the
   * bank's bytes unchanged; any refusal is a `StatementError`, never a run
   * failure.
   */
  const limits = options.statementLimits ?? STATEMENT_LIMITS;
  async function downloadStatement(
    kind: keyof typeof STATEMENT_ROUTES,
    laterReads: number,
  ): Promise<Uint8Array> {
    const kept = limits.reserveMs * laterReads;
    const remaining = deadlineAt - Date.now();
    if (controller.signal.aborted || remaining < kept + limits.reserveMs)
      throw new StatementError("statement-skipped-budget");
    if (state.name !== "ACCHST_04110B") throw new StatementError("statement-unexpected-response");
    const own = new AbortController();
    const abort = () => {
      own.abort();
      // A body that stops arriving ends here too, not only on the run deadline.
      void fileReader?.cancel().catch(() => {});
    };
    controller.signal.addEventListener("abort", abort, { once: true });
    const ownTimer = setTimeout(
      abort,
      Math.min(limits.timeoutMs, remaining - kept - limits.reserveMs / 2),
    );
    try {
      let response: Response;
      try {
        response = await fetcher(origin + STATEMENT_ROUTES[kind], {
          method: "POST",
          headers: {
            accept: "*/*",
            "accept-language": "ja,en;q=0.8",
            "user-agent": input.userAgent,
            cookie: cookieHeader(),
            referer,
            "content-type": "application/x-www-form-urlencoded",
            origin,
          },
          body: encodeForm({ ...state.fields, _SUBINDEX: "", _TARGETID: state.fields._FRAMEID! }),
          redirect: "manual",
          credentials: "omit",
          cache: "no-store",
          signal: own.signal,
        });
      } catch {
        throw new StatementError(
          own.signal.aborted ? "statement-timeout" : "statement-network-error",
        );
      }
      if (own.signal.aborted) {
        void response.body?.cancel().catch(() => {});
        throw new StatementError("statement-timeout");
      }
      // As a browser would: the bank's cookie updates apply whether or not
      // the file is kept (a refused download also stops later downloads).
      absorbCookies(cookies, response, origin);
      const disposition = response.headers.get("content-disposition") ?? "";
      if (response.status !== 200) {
        void response.body?.cancel().catch(() => {});
        throw new StatementError("statement-http-error");
      }
      // Observed: `application/octet-stream`, `attachment` with a `.csv`/`.pdf` name.
      // An HTML page here (a session or error page) is refused, never stored.
      if (
        !/^application\/octet-stream(?:;|$)/iu.test(response.headers.get("content-type") ?? "") ||
        !/^attachment\s*;/iu.test(disposition) ||
        !new RegExp(`filename\\*?=[^;]*\\.${kind}"?\\s*(?:;|$)`, "iu").test(disposition)
      ) {
        void response.body?.cancel().catch(() => {});
        throw new StatementError("statement-unexpected-response");
      }
      if (Number(response.headers.get("content-length")) > MAX_STATEMENT_BYTES) {
        void response.body?.cancel().catch(() => {});
        throw new StatementError("statement-too-large");
      }
      const fileBody = response.body?.getReader();
      if (!fileBody) throw new StatementError("statement-unexpected-response");
      fileReader = fileBody;
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (true) {
        let item: Awaited<ReturnType<typeof fileBody.read>>;
        try {
          item = await fileBody.read();
        } catch {
          throw new StatementError(
            own.signal.aborted ? "statement-timeout" : "statement-network-error",
          );
        }
        if (own.signal.aborted) throw new StatementError("statement-timeout");
        if (item.done) break;
        size += item.value.byteLength;
        if (size > MAX_STATEMENT_BYTES) throw new StatementError("statement-too-large");
        chunks.push(item.value);
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      if (kind === "pdf" && new TextDecoder().decode(bytes.subarray(0, 5)) !== "%PDF-")
        throw new StatementError("statement-invalid-pdf");
      if (kind === "csv" && !isStatementCsv(bytes))
        throw new StatementError("statement-invalid-csv");
      return bytes;
    } finally {
      clearTimeout(ownTimer);
      controller.signal.removeEventListener("abort", abort);
      void fileReader?.cancel().catch(() => {});
      fileReader = undefined;
    }
  }
  const snapshot = (): MizuhoSession => ({
    origin,
    cookies: cookieHeader(),
    userAgent: input.userAgent,
    referer,
    form: { name: state.name, fields: { ...state.fields } },
  });
  const artifacts: MizuhoArtifact[] = [];
  const accounts: Account[] = [];
  let otherAccountCount = 0;
  const histories: History[] = [];
  const issues: string[] = [];
  /** Units whose page showed more rows than it listed and no shorter reads completed. */
  const unverifiedPages = new Set<string>();
  let periodReads = 0;
  const statementIssues: string[] = [];
  let statementsStopped = false;
  const failedUnits: string[] = [];
  const failedUnitCodes: Record<string, string> = {};
  const unit = (account: Account) => `ordinary:${account.branchCode}:${account.accountNumber}`;
  const failUnits = (units: string[], code: string) => {
    for (const key of units) {
      failedUnits.push(key);
      failedUnitCodes[key] ??= code;
    }
  };
  const result = (): MizuhoCollection => ({
    accounts,
    histories,
    artifacts,
    otherAccountCount,
    statementIssues: [...statementIssues],
    partial: issues.length > 0 || unverifiedPages.size > 0,
    issues: [
      ...new Set([
        ...issues,
        ...(unverifiedPages.size > 0 ? ["history-pagination-unverified"] : []),
      ]),
    ],
    failedUnits: [...new Set(failedUnits)],
    failedUnitCodes: { ...failedUnitCodes },
    session: snapshot(),
  });
  /** Does the page list only part of the rows it counts? */
  const showsPartOfHistory = (history: History) =>
    history.state === "listed" && (history.hasMore || history.displayedRange.from !== 1);
  /** The parsed page's key: its displayed range, or the observed empty state. */
  const pageKey = (history: History) =>
    history.state === "empty"
      ? { key: "empty", unit: "empty" }
      : {
          key: `${history.displayedRange.from}-${history.displayedRange.to}`,
          unit: `${history.displayedRange.from}:${history.displayedRange.to}`,
        };
  /**
   * Read a history that does not fit on one page as shorter periods, with the
   * page's own period selection (observed: a shorter period is answered with
   * its dates echoed). A period whose page still shows more rows is halved, so
   * a day is never cut and every row keeps its identity. A single day that does
   * not fit is kept as the partial page it is. Returns whether the periods
   * together hold exactly `total` rows.
   */
  async function readByPeriod(
    account: Account,
    retained: Record<string, string>,
    total: number,
  ): Promise<boolean> {
    const halves = ({ from, to }: DayRange): DayRange[] => {
      const middle = Math.floor((from + to) / 2);
      return [
        { from: middle + 1, to },
        { from, to: middle },
      ];
    };
    const pending = halves(dayRange(retained));
    let rows = 0;
    for (let range = pending.pop(); range !== undefined; range = pending.pop()) {
      if (periodReads >= MAX_PERIOD_READS) return false;
      periodReads += 1;
      const fields = periodFieldsFor(retained, range);
      const raw = await request(HISTORY_PERIOD_ROUTE, "", fields);
      if (!matchesHistoryPeriod(state, fields)) fail("invalid-history-period");
      const html = sanitizeMizuhoPage(raw);
      const history = parseHistoryPage(html, account);
      const from = compactDay(range.from);
      const to = compactDay(range.to);
      const outside = history.transactions.some((row) => {
        const day = row.date.replaceAll("-", "");
        return day < from || day > to;
      });
      if (outside) fail("invalid-history-period");
      const cut = showsPartOfHistory(history);
      if (cut && range.from < range.to) {
        pending.push(...halves(range));
        continue;
      }
      if (!cut) rows += history.transactions.length;
      const page = pageKey(history);
      artifacts.push({
        artifactKey: `ordinary/${account.branchCode}-${account.accountNumber}/history/${from}-${to}/${page.key}.html`,
        unitKey: `${unit(account)}:period:${from}:${to}:page:${page.unit}`,
        dataset: "mizuho-ordinary-history-html",
        body: html,
        mediaType: "text/html",
        partial: cut,
      });
    }
    return rows === total;
  }
  async function run(): Promise<MizuhoCollection> {
    options.onPhase?.("account-list");
    const accountRawHtml = await request(ACCOUNT_ROUTE);
    const accountHtml = sanitizeMizuhoPage(accountRawHtml);
    const list = parseAccountPage(accountHtml);
    accounts.push(...list.accounts);
    otherAccountCount = list.otherAccountCount;
    artifacts.push({
      artifactKey: "account-list.html",
      unitKey: "account-list",
      dataset: "mizuho-account-list-html",
      body: accountHtml,
      mediaType: "text/html",
      partial: false,
    });
    let readIndexes = accountReadIndexes(accountRawHtml, accounts);
    /** Return to the account list and find the account again, by number, for its next read. */
    const reopenAccountList = async (account: Account): Promise<void> => {
      options.onPhase?.("account-list");
      const currentHtml = await request(ACCOUNT_ROUTE);
      const current = parseAccountPage(currentHtml).accounts;
      readIndexes = accountReadIndexes(currentHtml, current);
      const rediscovered = current.find(
        (a) => a.branchCode === account.branchCode && a.accountNumber === account.accountNumber,
      );
      if (!rediscovered || rediscovered.branchName !== account.branchName)
        fail("account-list-changed");
      account.sourceIndex = rediscovered.sourceIndex;
    };
    const openHistory = async (account: Account): Promise<string> => {
      const readIndex = readIndexes.get(account.sourceIndex);
      if (readIndex === undefined) fail("invalid-account-read-event");
      options.onPhase?.("history");
      return await request(HISTORY_ROUTE, readIndex);
    };
    const cutHistories: {
      account: Account;
      page: MizuhoArtifact;
      total: number;
      retained: Record<string, string>;
    }[] = [];
    if (accounts.length > maxAccounts) {
      issues.push("account-limit");
      failUnits(accounts.slice(maxAccounts).map(unit), "account-limit");
    }
    for (const account of accounts.slice(0, maxAccounts)) {
      if (histories.length) await reopenAccountList(account);
      let rawHistory = await openHistory(account);
      const periodFields = retainedHistoryFields(state);
      // Reuse a page only when its echoed controls already cover the entire observed window.
      if (!matchesHistoryPeriod(state, periodFields))
        rawHistory = await request(HISTORY_PERIOD_ROUTE, "", periodFields);
      if (
        !matchesHistoryPeriod(state, periodFields) ||
        !Object.entries(retainedHistoryFields(state)).every(
          ([key, value]) => periodFields[key] === value,
        )
      )
        fail("invalid-history-period");
      const html = sanitizeMizuhoPage(rawHistory);
      const prefix = `ordinary/${account.branchCode}-${account.accountNumber}`;
      let history: History;
      try {
        history = parseHistoryPage(html, account);
      } catch (error) {
        // Keep the sanitized page the collector could not read (raw first):
        // no parser accepts this key, so nothing is published from it; it is
        // kept for inspection and as a fixture for a parser fix. The account's history unit
        // still fails below. A page that does not sanitize to itself again
        // (misnested forms) is not kept: the run plan refuses such an
        // artifact, which would lose the whole partial run.
        if (sanitizeMizuhoPage(html) === html)
          artifacts.push({
            artifactKey: `${prefix}/history/unparsed.html`,
            unitKey: `${unit(account)}:page:unparsed`,
            dataset: "mizuho-ordinary-history-unparsed-html",
            body: html,
            mediaType: "text/html",
            partial: true,
          });
        throw error;
      }
      histories.push(history);
      // The observed empty page (no transaction block) is one complete page
      // with no rows; it is stored under `page:empty`, which only the empty
      // state parses from, never under an invented range.
      const partialPage = showsPartOfHistory(history);
      const page = pageKey(history);
      const pageArtifact: MizuhoArtifact = {
        artifactKey: `${prefix}/history/${page.key}.html`,
        unitKey: `${unit(account)}:page:${page.unit}`,
        dataset: "mizuho-ordinary-history-html",
        body: html,
        mediaType: "text/html",
        partial: partialPage,
      };
      artifacts.push(pageArtifact);
      if (history.state === "listed" && partialPage) {
        unverifiedPages.add(pageArtifact.unitKey);
        cutHistories.push({
          account,
          page: pageArtifact,
          total: history.displayedRange.total,
          retained: periodFields,
        });
      }
      if (options.statements ?? true) {
        options.onPhase?.("statement");
        const from = yyyymmdd(
          periodFields.lstDateFromYear!,
          periodFields.lstDateFromMonth!,
          periodFields.lstDateFromDay!,
        );
        const to = yyyymmdd(
          periodFields.lstDateToYear!,
          periodFields.lstDateToMonth!,
          periodFields.lstDateToDay!,
        );
        // A history still to be read by period keeps its time like an account.
        const laterReads =
          Math.min(accounts.length, maxAccounts) - histories.length + cutHistories.length;
        for (const kind of ["csv", "pdf"] as const) {
          if (statementsStopped) {
            statementIssues.push("statement-skipped-budget");
            continue;
          }
          try {
            const bytes = await downloadStatement(kind, laterReads);
            artifacts.push({
              artifactKey: `${prefix}/statement/${from}-${to}.${kind}`,
              unitKey: `${unit(account)}:statement-${kind}:${from}:${to}`,
              dataset: `mizuho-ordinary-statement-${kind}`,
              body: bytes,
              mediaType: kind === "csv" ? "text/csv" : "application/pdf",
              partial: false,
            });
          } catch (error) {
            // A statement file is evidence only: its loss never fails the
            // account, and the next run's overlapping window fetches it again.
            if (!(error instanceof StatementError)) throw error;
            statementIssues.push(error.code);
            if (STATEMENT_STOP_CODES.has(error.code)) statementsStopped = true;
          }
        }
      }
    }
    // Only now: a failed account keeps the whole run from publishing, so these
    // extra reads must never cost an account its first page, by time or by a
    // session the bank ends.
    try {
      for (const { account, page, total, retained } of cutHistories) {
        // The last account's history page may still be the open one.
        if (histories.length > 1) {
          await reopenAccountList(account);
          await openHistory(account);
        }
        options.onPhase?.("history");
        if (await readByPeriod(account, retained, total)) {
          // The periods hold every row this page counted, so the cut page
          // would only state part of the same rows again.
          artifacts.splice(artifacts.indexOf(page), 1);
          unverifiedPages.delete(page.unitKey);
        }
      }
    } catch (error) {
      // The cut pages and the periods already read stay; the run is partial.
      if (controller.signal.aborted) throw error;
      issues.push(safeMizuhoErrorCode(error));
    }
    return result();
  }
  try {
    return await Promise.race([run(), deadline]);
  } catch (error) {
    const code = controller.signal.aborted ? "collection-timeout" : safeMizuhoErrorCode(error);
    if (accounts.length) {
      issues.push(code);
      failUnits(
        accounts
          .filter(
            (a) =>
              !histories.some(
                (h) => h.branchCode === a.branchCode && h.accountNumber === a.accountNumber,
              ),
          )
          .map(unit),
        code,
      );
      return result();
    }
    return fail(code);
  } finally {
    clearTimeout(timer);
    controller.abort();
    void reader?.cancel().catch(() => {});
  }
}
