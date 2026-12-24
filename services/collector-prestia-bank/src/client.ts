import { parse, type DefaultTreeAdapterMap } from "parse5";
import {
  parsePrestiaBankBalancePage,
  sanitizePrestiaBankPage,
} from "../../../packages/parsers/src/parsers/prestia-bank-html";
import {
  PRESTIA_ACTIVITY_MAX_QUERIES,
  PRESTIA_ACTIVITY_PAGE_SIZE,
  PRESTIA_ACTIVITY_ROW_CAP,
  PrestiaActivityError,
  parsePrestiaBankActivityDocument,
  prestiaAccountLabelMatches,
  readPrestiaActivityPage,
  readPrestiaBalanceDetailKeys,
  renderPrestiaBankActivity,
  type PrestiaActivityQuery,
  type PrestiaDetailKey,
} from "../../../packages/parsers/src/parsers/prestia-bank-activity";
import {
  EMPTY_YEAR_CODE,
  PRESTIA_STATEMENT_ERROR_CODES,
  PRESTIA_STATEMENT_MAX_BYTES,
  PRESTIA_STATEMENT_RUN_MAX_BYTES,
  PrestiaStatementError,
  isPdf,
  readStatementRows,
  readStatementYears,
  statementPlan,
  type PrestiaStatement,
  type PrestiaStatementErrorCode,
} from "./statements";

type Node = DefaultTreeAdapterMap["node"];
type Fetcher = (input: string, init: RequestInit) => Promise<Response>;
const LOGIN_ORIGIN = "https://mlogin.smbctb.co.jp";
const READ_ORIGIN = "https://mobile.smbctb.co.jp";
const BOOTSTRAP = "/ib/portal/POSNIN1prestiatop.prst?LOCALE=ja_JP";
const LOGIN = "/ib/portal/POSNIN1next.prst";
const BALANCE = "/ib/top/TOMETOPaccountinfokozazandaka.prst";
const SIGNOFF = "/ib/top/TOMETOPportalsignoff.prst";
// Deposit-account activity (#1235): the packaged app's routes, observed on the
// mobile host 2026-12-10 (docs/sources/prestia.md).
const TOP = "/ib/portal/POSNIN1prestiatop.prst";
const DETAIL = "/ib/accountinfo/ACKZDSPkozashosai.prst";
const QUERY = "/ib/accountinfo/ACKSDSPnext2.prst";
const PAGES = "/ib/accountinfo/ACKSDSPpages.prst";
const ACTIVITY_PATHS = new Set([TOP, DETAIL, QUERY, PAGES]);
// Statements (#1253), observed on the mobile host 2026-12-10.
const STATEMENT_MENU = "/ib/top/TOMETOPaccountinfoestatement.prst";
const STATEMENT_LIST = "/ib/accountinfo/ACESLSTnext1.prst";
const STATEMENT_PDF = "/ib/accountinfo/ACESLSTnext2.prst";
const STATEMENT_PATHS = new Set([STATEMENT_MENU, STATEMENT_LIST, STATEMENT_PDF]);
/** The provider accepts a start date at most 179 days before today (JST); 180 is ACKSDSP07. */
const ACTIVITY_DAYS = 179;
const MAX_BYTES = 1024 * 1024;
const CORE = ["_FRAMEID", "_TARGETID", "_LUID", "_TOKEN", "_FORMID", "_SUBINDEX", "LOCALE"];
// Hidden fields beyond CORE each form may carry, as observed.
const EXTRA_FIELDS: Record<string, readonly string[]> = {
  POSNIN1: ["hashedCIF"],
  POMHTOP: ["hashedCIF"],
  ACKZDSP: ["hashedCIF"],
  // Carried by the home and detail forms; allowed here too, never required.
  ACESLST: ["hashedCIF"],
  ACKSDSP: [
    "JUMP_PAGE",
    "TOTAL_PAGE",
    "TOTAL_ROW",
    "PAGE_INDEX",
    "SORT_INDEX",
    "SORT_ORDER",
    "EVENTID_PREFIX",
    "selectAccountIndex",
  ],
};
// Derived Android WebView profile used by the successful local HTTP trial;
// this is not a claim that a Worker's TLS stack equals Android's.
const PRESTIA_USER_AGENT =
  "Mozilla/5.0 (Linux; Android 15; XIG03 Build/AQ3A.240912.001; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/153.0.8010.36 Mobile Safari/537.36";
export const PRESTIA_ERROR_CODES = [
  "credentials-missing",
  "invalid-credentials",
  "invalid-user-agent",
  "login-http-error",
  "login-rejected",
  "login-challenge-required",
  "login-page-unknown",
  "response-too-large",
  "response-type-unknown",
  "response-encoding-unknown",
  "network-error",
  "request-timeout",
  "redirect-rejected",
  "invalid-form-state",
  "invalid-cookie-update",
  "balance-http-error",
  "balance-page-unknown",
  "balance-parse-error",
] as const;
/** Closed codes for one account's activity unit (#1235). */
export const PRESTIA_ACTIVITY_ERROR_CODES = [
  "activity-http-error",
  "activity-page-unknown",
  "activity-provider-message",
  "activity-key-unknown",
  "activity-account-mismatch",
  "activity-paging-mismatch",
  "activity-cap-reached",
  "activity-capture-invalid",
  "activity-not-attempted",
  "request-timeout",
  "network-error",
  "redirect-rejected",
  "response-too-large",
  "response-type-unknown",
  "response-encoding-unknown",
  "invalid-form-state",
  "invalid-cookie-update",
] as const;
export type PrestiaActivityErrorCode = (typeof PRESTIA_ACTIVITY_ERROR_CODES)[number];
export function safePrestiaActivityError(error: unknown): PrestiaActivityErrorCode {
  const code =
    error instanceof PrestiaBankError || error instanceof PrestiaActivityError
      ? error.code
      : undefined;
  if (code && (PRESTIA_ACTIVITY_ERROR_CODES as readonly string[]).includes(code))
    return code as PrestiaActivityErrorCode;
  // The walk's own balance request: an HTTP error there is an activity one.
  if (code === "balance-http-error") return "activity-http-error";
  return error instanceof PrestiaActivityError
    ? "activity-capture-invalid"
    : "activity-page-unknown";
}
type TransportCode =
  | (typeof PRESTIA_ERROR_CODES)[number]
  | "activity-http-error"
  | "statement-http-error";
export function safePrestiaStatementError(error: unknown): PrestiaStatementErrorCode {
  const code =
    error instanceof PrestiaBankError || error instanceof PrestiaStatementError
      ? error.code
      : undefined;
  if (code && (PRESTIA_STATEMENT_ERROR_CODES as readonly string[]).includes(code))
    return code as PrestiaStatementErrorCode;
  // The walk's own home-page request.
  if (code === "activity-http-error" || code === "balance-http-error")
    return "statement-http-error";
  return "statement-list-unknown";
}
export class PrestiaBankError extends Error {
  constructor(readonly code: TransportCode) {
    super(code);
    this.name = "PrestiaBankError";
  }
}
export function safePrestiaBankError(error: unknown): string {
  return error instanceof PrestiaBankError &&
    (PRESTIA_ERROR_CODES as readonly string[]).includes(error.code)
    ? error.code
    : "balance-parse-error";
}
function fail(code: TransportCode): never {
  throw new PrestiaBankError(code);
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
export function extractPrestiaForm(
  html: string,
  name: "POSNIN1" | "POMHTOP" | "ACKZDSP" | "ACKSDSP" | "ACESLST",
): Record<string, string> {
  if (html.length > MAX_BYTES) return fail("response-too-large");
  const forms = nodes(parse(html)).filter((n) => tag(n) === "form" && attr(n, "name") === name);
  if (forms.length !== 1) return fail("invalid-form-state");
  const fields: Record<string, string> = {};
  for (const input of nodes(forms[0]!).filter(
    (n) => tag(n) === "input" && attr(n, "type") === "hidden",
  )) {
    const key = attr(input, "name"),
      value = attr(input, "value") ?? "";
    if (
      !key ||
      (!CORE.includes(key) && !EXTRA_FIELDS[name]!.includes(key)) ||
      Object.hasOwn(fields, key) ||
      value.length > 8192 ||
      /[\u0000-\u001f\u007f]/u.test(value)
    )
      return fail("invalid-form-state");
    fields[key] = value;
  }
  if (
    CORE.some((k) => !Object.hasOwn(fields, k)) ||
    fields._FORMID !== name ||
    !fields._TOKEN ||
    fields.LOCALE !== "ja_JP"
  )
    return fail("invalid-form-state");
  return fields;
}
function formPresent(html: string, name: string): boolean {
  return nodes(parse(html)).some((n) => tag(n) === "form" && attr(n, "name") === name);
}
function hasProviderError(html: string): boolean {
  return nodes(parse(html)).some(
    (n) =>
      ["errorMsgArea", "dispErrorMsgArea"].includes(attr(n, "id") ?? "") &&
      nodes(n).some((t) => "value" in t && t.value.trim() !== ""),
  );
}
async function boundedHtml(response: Response, signal: AbortSignal): Promise<string> {
  if (!/^text\/html(?:;|$)/iu.test(response.headers.get("content-type") ?? ""))
    return fail("response-type-unknown");
  const bytes = await boundedBytes(response, signal, MAX_BYTES);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return fail("response-encoding-unknown");
  }
}
async function boundedBytes(
  response: Response,
  signal: AbortSignal,
  max: number,
): Promise<Uint8Array> {
  if (Number(response.headers.get("content-length")) > max) {
    void response.body?.cancel().catch(() => {});
    return fail("response-too-large");
  }
  if (!response.body) return fail("response-type-unknown");
  const reader = response.body.getReader(),
    chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      let aborted: (() => void) | undefined;
      const deadline = new Promise<never>((_, reject) => {
        aborted = () => reject(signal.reason);
        signal.addEventListener("abort", aborted, { once: true });
        if (signal.aborted) aborted();
      });
      let part: Awaited<ReturnType<typeof reader.read>>;
      try {
        part = await Promise.race([reader.read(), deadline]);
      } finally {
        if (aborted) signal.removeEventListener("abort", aborted);
      }
      if (part.done) break;
      size += part.value.byteLength;
      if (size > max) return fail("response-too-large");
      chunks.push(part.value);
    }
  } catch (error) {
    if (error instanceof PrestiaBankError) throw error;
    return fail(signal.aborted ? "request-timeout" : "network-error");
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}
export interface PrestiaActivityResult {
  accountNumber: string;
  currency: string;
  /** Sanitized capture (`renderPrestiaBankActivity`) when every query was read. */
  body?: string;
  rowCount?: number;
  errorCode?: PrestiaActivityErrorCode;
}
export interface PrestiaBankCollection {
  body: string;
  accountCount: number;
  foreignCurrencyCount: number;
  aggregateCount: number;
  monthlyAverageCount: number;
  /** One entry per savings account the balance page links (yen and foreign). */
  activity: PrestiaActivityResult[];
  /** Set when the balance page's account links could not be read at all. */
  activityError?: PrestiaActivityErrorCode;
  /** Linked rows outside the activity scope (foreign time deposits). */
  activitySkippedCount: number;
  /** Statement PDFs downloaded this run, unchanged (#1253). */
  statements: PrestiaStatement[];
  /** Rows the lists read showed, downloaded or not: the menu's on a daily run, every year's on a full walk. */
  statementListedCount: number;
  /** Whether this run read every listed year (the first JST day of a month, or a requested run). */
  statementFullWalk: boolean;
  /**
   * Set when a statement could not be read; the PDFs that could stay. The code
   * that stopped the walk, or else the first refused year list's.
   */
  statementError?: PrestiaStatementErrorCode;
  /** The codes a list's provider message printed, one entry per refused year list, newest first. */
  statementMessageCodes: string[];
  signoffFailed: boolean;
}
/** `YYYY/MM/DD` of a JST calendar day `offset` days from `now`'s JST day. */
export function prestiaJstDate(now: number, offset = 0): string {
  return new Date(now + 9 * 3_600_000 + offset * 86_400_000)
    .toISOString()
    .slice(0, 10)
    .replaceAll("-", "/");
}
const dayNumber = (date: string): number =>
  Date.parse(`${date.replaceAll("/", "-")}T00:00:00Z`) / 86_400_000;
const dateOf = (day: number): string =>
  new Date(day * 86_400_000).toISOString().slice(0, 10).replaceAll("-", "/");
/** One password POST; fixed read-only routes; private session exists only in this invocation. */
export async function collectPrestiaBank(
  input: {
    userId: string;
    password: string;
    userAgent?: string;
    /** Records the sign-on just before it is submitted (ADR 0140); never throws. */
    beforeLogin?: () => Promise<void>;
    /** Walk every offered year's statements, whatever the day (a requested run). */
    everyStatement?: boolean;
  },
  fetcher: Fetcher = fetch,
  now: () => number = Date.now,
): Promise<PrestiaBankCollection> {
  if (!input.userId || !input.password) return fail("credentials-missing");
  if (
    input.userId.length > 50 ||
    input.password.length > 128 ||
    /[\u0000-\u001f\u007f]/u.test(input.userId + input.password)
  )
    return fail("invalid-credentials");
  const userAgent = input.userAgent ?? PRESTIA_USER_AGENT;
  if (!userAgent || userAgent.length > 1024 || /[\u0000-\u001f\u007f]/u.test(userAgent))
    return fail("invalid-user-agent");
  const forwarded = `${userAgent} PrestiaApp/1.4.1`,
    cookies = new Map<string, string>();
  // Balance plus every savings account's 180 days (a handful of requests each).
  const runSignal = AbortSignal.timeout(300_000);
  // No statement request starts after this, so the sign-off keeps its time.
  const statementBudget = AbortSignal.timeout(240_000);
  // Sign-off runs on its own deadline, even after the run's has passed.
  let signingOff = false;
  async function request(origin: string, path: string, fields?: Record<string, string>) {
    const { response, signal } = await send(origin, path, fields);
    return boundedHtml(response, signal);
  }
  /** One statement PDF: 200, `application/pdf`, bounded, starting `%PDF-`. */
  async function requestPdf(path: string, fields: Record<string, string>): Promise<Uint8Array> {
    const { response, signal } = await send(READ_ORIGIN, path, fields);
    if (!/^application\/pdf(?:;|$)/iu.test(response.headers.get("content-type") ?? "")) {
      void response.body?.cancel().catch(() => {});
      throw new PrestiaStatementError("statement-type-unknown");
    }
    let bytes: Uint8Array;
    try {
      bytes = await boundedBytes(response, signal, PRESTIA_STATEMENT_MAX_BYTES);
    } catch (error) {
      if (error instanceof PrestiaBankError && error.code === "response-too-large")
        throw new PrestiaStatementError("statement-too-large");
      throw error;
    }
    if (!isPdf(bytes)) throw new PrestiaStatementError("statement-type-unknown");
    return bytes;
  }
  async function send(origin: string, path: string, fields?: Record<string, string>) {
    const cookie = `JSESSIONID=${cookies.get("JSESSIONID") ?? ""}; X-FORWARDED-UA=${encodeURIComponent(forwarded)};${cookies.has("co02") ? ` co02=${cookies.get("co02")};` : ""}`;
    let response: Response;
    const requestSignal = signingOff
      ? AbortSignal.timeout(30_000)
      : AbortSignal.any([runSignal, AbortSignal.timeout(30_000)]);
    try {
      response = await fetcher(origin + path, {
        method: fields ? "POST" : "GET",
        redirect: "manual",
        headers: {
          "User-Agent": userAgent,
          "X-FORWARDED-UA": forwarded,
          via: "appli",
          Cookie: cookie,
          "Content-Type": fields ? "application/x-www-form-urlencoded" : "text/html",
        },
        ...(fields ? { body: new URLSearchParams(fields).toString() } : {}),
        signal: requestSignal,
      });
    } catch (error) {
      return fail(
        error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name)
          ? "request-timeout"
          : "network-error",
      );
    }
    if (response.status >= 300 && response.status < 400) return fail("redirect-rejected");
    for (const header of response.headers.getSetCookie()) {
      const pair = header.split(";", 1)[0]!,
        cut = pair.indexOf("="),
        key = pair.slice(0, cut),
        value = pair.slice(cut + 1);
      if (!["JSESSIONID", "co02"].includes(key)) continue;
      if (cut < 1 || value.length > 8192 || /[\u0000-\u0020\u007f;,]/u.test(value))
        return fail("invalid-cookie-update");
      if (!value) cookies.delete(key);
      else cookies.set(key, value);
    }
    if (response.status !== 200) {
      void response.body?.cancel().catch(() => {});
      return fail(
        path === BALANCE
          ? "balance-http-error"
          : ACTIVITY_PATHS.has(path)
            ? "activity-http-error"
            : STATEMENT_PATHS.has(path)
              ? "statement-http-error"
              : "login-http-error",
      );
    }
    return { response, signal: requestSignal };
  }
  const bootstrap = await request(LOGIN_ORIGIN, BOOTSTRAP);
  const hidden = extractPrestiaForm(bootstrap, "POSNIN1");
  if (!cookies.has("JSESSIONID")) return fail("invalid-cookie-update");
  await input.beforeLogin?.();
  const home = await request(LOGIN_ORIGIN, LOGIN, {
    userId: input.userId,
    password: input.password,
    dispuserId: input.userId,
    disppassword: input.password,
    ...hidden,
  });
  if (formPresent(home, "AUOTIN1") || /name=["']AUOTIN/iu.test(home))
    return fail("login-challenge-required");
  if (hasProviderError(home) || formPresent(home, "POSNIN1")) return fail("login-rejected");
  if (!formPresent(home, "POMHTOP")) return fail("login-page-unknown");
  let signoffForm = extractPrestiaForm(home, "POMHTOP"),
    signoffFailed = false,
    walked = false;
  let result: Omit<PrestiaBankCollection, "signoffFailed">;
  try {
    const html = await request(READ_ORIGIN, BALANCE, signoffForm);
    if (!formPresent(html, "ACKZDSP") || hasProviderError(html))
      return fail("balance-page-unknown");
    signoffForm = extractPrestiaForm(html, "ACKZDSP");
    let body: string, parsed: ReturnType<typeof parsePrestiaBankBalancePage>;
    try {
      body = sanitizePrestiaBankPage(html);
      parsed = parsePrestiaBankBalancePage(body);
    } catch {
      return fail("balance-parse-error");
    }
    result = {
      body,
      accountCount: parsed.accounts.length,
      foreignCurrencyCount: new Set(
        parsed.accounts.filter((a) => a.currency !== "JPY").map((a) => a.currency),
      ).size,
      aggregateCount: parsed.aggregates.length,
      monthlyAverageCount: parsed.monthlyAverages.length,
      activity: [],
      activitySkippedCount: 0,
      statements: [],
      statementListedCount: 0,
      statementFullWalk: false,
      statementMessageCodes: [],
    };
    let keys: PrestiaDetailKey[] | undefined;
    try {
      keys = readPrestiaBalanceDetailKeys(html);
    } catch (error) {
      result.activityError = safePrestiaActivityError(error);
    }
    const savings = (keys ?? []).filter((k) => k.kind !== "foreign-time-deposit");
    result.activitySkippedCount = (keys ?? []).length - savings.length;
    let stopped: PrestiaActivityErrorCode | undefined;
    for (const account of savings) {
      const entry: PrestiaActivityResult = {
        accountNumber: account.accountNumber,
        currency: account.currency,
      };
      result.activity.push(entry);
      if (stopped) {
        entry.errorCode = "activity-not-attempted";
        continue;
      }
      walked = true;
      try {
        const queries = await accountActivity(account);
        try {
          const body = renderPrestiaBankActivity({
            accountNumber: account.accountNumber,
            currency: account.currency,
            queries,
          });
          // Only a capture the parser and the run plan will accept is kept: an
          // oversized or non-round-tripping one fails this account here
          // instead of failing the whole run's persistence or its parse.
          if (new TextEncoder().encode(body).byteLength > MAX_BYTES)
            throw new PrestiaActivityError("activity-capture-invalid");
          parsePrestiaBankActivityDocument(body);
          entry.body = body;
        } catch {
          throw new PrestiaActivityError("activity-capture-invalid");
        }
        entry.rowCount = queries.reduce((sum, q) => sum + q.rows.length, 0);
      } catch (error) {
        entry.errorCode = safePrestiaActivityError(error);
        // A transport failure or the run deadline ends the walk; a page that
        // fails its contract affects only its own account.
        if (["request-timeout", "network-error"].includes(entry.errorCode) || runSignal.aborted)
          stopped = entry.errorCode;
      }
    }
    // Statements come last: a failure there keeps the balance and activity.
    if (stopped || runSignal.aborted || statementBudget.aborted)
      result.statementError = "statement-not-attempted";
    else {
      walked = true;
      try {
        await statementWalk(result);
      } catch (error) {
        result.statementError = safePrestiaStatementError(error);
      }
    }
  } catch (error) {
    if (error instanceof PrestiaBankError) throw error;
    return fail("balance-parse-error");
  } finally {
    signingOff = true;
    try {
      // After the activity walk every earlier form token is spent: sign off
      // with the home page's fresh form, as the app does.
      if (walked) signoffForm = extractPrestiaForm(await request(READ_ORIGIN, TOP), "POMHTOP");
      await request(READ_ORIGIN, SIGNOFF, signoffForm);
    } catch {
      signoffFailed = true;
    }
  }

  /**
   * Statement PDFs (#1253): home → statement menu → the PDF of each wanted
   * menu row; on a full walk, home → menu → one year's list → its PDFs, per
   * year. A list post spends its form token and a PDF post does not
   * (observed), so the PDFs of one list use that list's form and every list
   * starts from a fresh home form. A year whose list can't be read is
   * recorded and the walk goes on with the next year.
   */
  async function statementWalk(into: Omit<PrestiaBankCollection, "signoffFailed">) {
    const plan = statementPlan(prestiaJstDate(now()), input.everyStatement);
    into.statementFullWalk = plan.full;
    const statementPage = async (path: string, fields: Record<string, string>) => {
      if (statementBudget.aborted) throw new PrestiaStatementError("statement-time-budget");
      return request(READ_ORIGIN, path, fields);
    };
    const openMenu = async () => {
      if (statementBudget.aborted) throw new PrestiaStatementError("statement-time-budget");
      const top = await request(READ_ORIGIN, TOP);
      return statementPage(STATEMENT_MENU, extractPrestiaForm(top, "POMHTOP"));
    };
    let total = 0;
    const download = async (
      rows: readonly { issueMonth: string; index: number }[],
      form: Record<string, string>,
    ) => {
      for (const row of rows) {
        if (statementBudget.aborted) throw new PrestiaStatementError("statement-time-budget");
        const bytes = await requestPdf(STATEMENT_PDF, { ...form, _SUBINDEX: String(row.index) });
        total += bytes.byteLength;
        if (total > PRESTIA_STATEMENT_RUN_MAX_BYTES)
          throw new PrestiaStatementError("statement-too-large");
        into.statements.push({ issueMonth: row.issueMonth, bytes });
      }
    };
    let menu = await openMenu();
    const offered = readStatementYears(menu);
    const recent = readStatementRows(menu);
    if (!plan.full) {
      into.statementListedCount = recent.length;
      await download(
        recent.filter((row) => plan.wanted(row.issueMonth)),
        extractPrestiaForm(menu, "ACESLST"),
      );
      return;
    }
    let first = true;
    for (const year of plan.years(
      offered,
      recent.map((row) => row.issueMonth),
    )) {
      if (!first) menu = await openMenu();
      first = false;
      const page = await statementPage(STATEMENT_LIST, {
        ...extractPrestiaForm(menu, "ACESLST"),
        selectOutputYear: String(year),
        selectOutputMonth: "13",
      });
      let rows: ReturnType<typeof readStatementRows>;
      try {
        rows = readStatementRows(page, year);
        // "No statement" for a year the newest list shows one in contradicts it.
        if (!rows.length && recent.some((row) => row.issueMonth.startsWith(`${year}-`)))
          throw new PrestiaStatementError("statement-list-unknown", [EMPTY_YEAR_CODE]);
      } catch (error) {
        // One year's list says nothing about the others: keep the first code
        // and go on, so an unreadable year does not hide the older ones.
        if (!(error instanceof PrestiaStatementError)) throw error;
        into.statementError ??= error.code;
        into.statementMessageCodes.push(error.messageCodes.join("+") || "none");
        continue;
      }
      into.statementListedCount += rows.length;
      if (rows.length) await download(rows, extractPrestiaForm(page, "ACESLST"));
    }
  }

  /** One account's last 180 days: the app's TOP → balance → detail → query → pages flow. */
  async function accountActivity(account: PrestiaDetailKey): Promise<PrestiaActivityQuery[]> {
    // Every form token is single-use and the home page issues a fresh one.
    const top = await request(READ_ORIGIN, TOP);
    const balance = await request(READ_ORIGIN, BALANCE, extractPrestiaForm(top, "POMHTOP"));
    if (
      !readPrestiaBalanceDetailKeys(balance).some(
        (k) =>
          k.key === account.key &&
          k.accountNumber === account.accountNumber &&
          k.currency === account.currency,
      )
    )
      throw new PrestiaActivityError("activity-key-unknown");
    let page = await request(READ_ORIGIN, DETAIL, {
      ...extractPrestiaForm(balance, "ACKZDSP"),
      _SUBINDEX: account.key,
    });
    if (!prestiaAccountLabelMatches(readPrestiaActivityPage(page).accountLabel, account))
      throw new PrestiaActivityError("activity-account-mismatch");
    let form = extractPrestiaForm(page, "ACKSDSP");
    const today = dayNumber(prestiaJstDate(now()));
    const queries: PrestiaActivityQuery[] = [];
    async function walk(fromDay: number, toDay: number): Promise<void> {
      // Every call adds at least one query; the capture holds a bounded number.
      if (queries.length >= PRESTIA_ACTIVITY_MAX_QUERIES)
        throw new PrestiaActivityError("activity-cap-reached");
      const period = {
        inquiryPeriodDesignate: "3",
        tradingHistoryPeriodFrom: dateOf(fromDay),
        tradingHistoryPeriodTo: dateOf(toDay),
      };
      page = await request(READ_ORIGIN, QUERY, { ...form, ...period });
      const first = readPrestiaActivityPage(page);
      form = extractPrestiaForm(page, "ACKSDSP");
      if (
        first.from !== period.tradingHistoryPeriodFrom ||
        first.to !== period.tradingHistoryPeriodTo ||
        first.pageIndex !== 1 ||
        !prestiaAccountLabelMatches(first.accountLabel, account)
      )
        throw new PrestiaActivityError("activity-paging-mismatch");
      if (first.totalRow >= PRESTIA_ACTIVITY_ROW_CAP) {
        // A capped query is never accepted: split it into two whole-day halves.
        if (fromDay === toDay) throw new PrestiaActivityError("activity-cap-reached");
        const middle = Math.floor((fromDay + toDay) / 2);
        await walk(fromDay, middle);
        await walk(middle + 1, toDay);
        return;
      }
      const pages = Math.max(1, Math.ceil(first.totalRow / PRESTIA_ACTIVITY_PAGE_SIZE));
      if (first.totalPage !== pages) throw new PrestiaActivityError("activity-paging-mismatch");
      const rows = [...first.rows];
      let previous = first;
      for (let index = 2; index <= pages; index++) {
        if (previous.rows.length !== PRESTIA_ACTIVITY_PAGE_SIZE)
          throw new PrestiaActivityError("activity-paging-mismatch");
        page = await request(READ_ORIGIN, PAGES, { ...form, JUMP_PAGE: String(index), ...period });
        const next = readPrestiaActivityPage(page);
        form = extractPrestiaForm(page, "ACKSDSP");
        if (
          next.pageIndex !== index ||
          next.totalRow !== first.totalRow ||
          next.totalPage !== first.totalPage ||
          next.from !== first.from ||
          next.to !== first.to ||
          next.notice !== null
        )
          throw new PrestiaActivityError("activity-paging-mismatch");
        rows.push(...next.rows);
        previous = next;
      }
      if (rows.length !== first.totalRow)
        throw new PrestiaActivityError("activity-paging-mismatch");
      queries.push({
        from: first.from,
        to: first.to,
        totalRow: first.totalRow,
        totalPage: first.totalPage,
        rows,
      });
    }
    await walk(today - ACTIVITY_DAYS, today);
    return queries;
  }
  return { ...result, signoffFailed };
}
