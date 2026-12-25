import { transportOf, type Transport } from "./transport";
import { createHash } from "node:crypto";
import { callMts } from "./sbi";
import {
  collectHistoryArtifacts,
  jstDate,
  SbiHistoryError,
  historyYearStart,
  type HistoryWindow,
} from "./history-windows";
import type { Artifact, DomesticSession } from "./types";
import { assetHistoryArtifacts, readAssetHistoryResponse } from "./asset-history";
import { collectCashHistory, readCashHistoryResponse } from "./cash-history";
import { collectIncomeHistory, incomeHistoryUrl } from "./income-history";
import { collectMailbox, type MailboxUnit, type MailboxWalk } from "./mailbox";
import { MailboxHttp, mailboxMainLink } from "./mailbox-http";
import type { MailboxError } from "./mailbox-bootstrap";
import { IncomeHistoryError } from "../../../packages/parsers/src/parsers/sbi-income-history-schema";
import {
  CashHistoryError,
  CASH_HISTORY_PAGE_SIZE,
  cashRetentionRange,
  parseCashHistoryJson,
  type CashHistoryKind,
} from "../../../packages/parsers/src/parsers/sbi-cash-history-schema";
import {
  auditAssetHistoryJson,
  parseAssetHistoryJson,
} from "../../../packages/parsers/src/parsers/sbi-asset-history-json";
import {
  assetHistoryError,
  isAssetHistoryError,
  sanitizeAssetHistory,
  type AssetHistoryError,
  ASSET_HISTORY_SOURCE_KEY,
} from "../../../packages/parsers/src/parsers/sbi-asset-history-schema";

const MAIN_SITE_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";
const MEMBER_SITE_ORIGIN = "https://member.c.sbisec.co.jp";
const YEN_HISTORY_BUNDLE_SCHEMA = "sbi-yen-detail-history-bundle-v1";
const MAX_YEN_HISTORY_PAGES = 200;
const MAX_YEN_HISTORY_ROWS = 20_000;
const MAX_YEN_HISTORY_PAGE_SIZE = 1_000;
const YEN_HISTORY_PAGE_KEYS = new Set([
  "depositRecordList",
  "detailsConditions",
  "exceededMaxCount",
  "isExceededMaxCount",
  "nextBusinessDate",
  "pageCount",
  "pageNumber",
  "pageSize",
  "totalCount",
  "totalDepositAmount",
  "totalDepositCount",
  "totalPaymentAmount",
  "totalPaymentCount",
  "totalTransDepositAmount",
  "totalTransDepositCount",
  "totalTransPaymentAmount",
  "totalTransPaymentCount",
]);
const YEN_HISTORY_RECORD_KEYS = new Set([
  "detailKbn",
  "did",
  "dispAbstract",
  "payAmount",
  "payDepDate",
  "payDepKbn",
]);

export interface YenHistoryBundle {
  schemaVersion: typeof YEN_HISTORY_BUNDLE_SCHEMA;
  pageCount: number;
  pageSize: number;
  totalCount: number;
  complete: true;
  pageLimitExceeded: false;
  rowLimitExceeded: false;
  pages: Record<string, unknown>[];
}

interface ScopedCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  hostOnly: boolean;
  secure: boolean;
}

interface MainSiteAuth {
  baseUrl: string;
  assetsUrl: string;
  cookies: ScopedCookie[];
  /** The signing-in session's transport (`transport.ts`); absent means `DIRECT`. */
  transport?: Transport;
}

export async function collectMainSiteArtifacts(options: {
  session: DomesticSession;
  mainSiteBaseUrl: string;
  from?: string;
  to?: string;
  onHistoryError?: (error: SbiHistoryError) => void;
  onAssetHistoryError?: (error: AssetHistoryError) => void;
  onCashHistoryError?: (error: CashHistoryError, kind: CashHistoryKind) => void;
  /** The first page of the foreign statement for every currency; asked for only when given. */
  onEveryForeignCurrency?: (firstPage: unknown) => void;
  onIncomeHistoryError?: (error: IncomeHistoryError, kind: "income" | "gains") => void;
  onArtifact?: (artifact: Artifact) => void;
  onMailboxUnit?: (unit: MailboxUnit) => void;
  onMailboxError?: (error: MailboxError) => void;
  onMailboxArtifact?: (artifact: Artifact) => void;
  mailboxDeadline?: number;
  mailboxSignal?: AbortSignal;
  deferMailbox?: (collect: (walk: MailboxWalk) => Promise<void>) => void;
  onMailboxProgress?: (nextIdentity: string | null) => void;
}): Promise<Artifact[]> {
  const to = options.to ?? jstDate(new Date());
  const from = options.from ?? historyYearStart(to);
  const auth = await createMainSiteAuth(options.session, options.mainSiteBaseUrl);
  const artifacts: Artifact[] = [];
  const retain = (artifact: Artifact) => {
    artifacts.push(artifact);
    options.onArtifact?.(artifact);
  };

  // The report link lives on the classic site, which the assets session alone
  // does not sign in to: it answers 301 to the login host (2026-11-22). Sign
  // in there the way the history pages do, then open the link on that host.
  const collectReports = async (walk: MailboxWalk) => {
    const classic = await signInClassicSite(options.session, auth).catch(() => {
      console.log(
        JSON.stringify({
          event: "sbi-mailbox-refused",
          code: "sbi_mailbox_transport_failed",
          step: "session",
        }),
      );
      return undefined;
    });
    return transportOf(auth).op("mailbox", () =>
      collectMailbox({
        client: new MailboxHttp(
          // Only SBI cookies with an absolute path go to the mailbox client,
          // which refuses anything else.
          (classic?.cookies ?? auth.cookies).filter(
            (cookie) =>
              (cookie.domain === "sbisec.co.jp" || cookie.domain.endsWith(".sbisec.co.jp")) &&
              cookie.path.startsWith("/"),
          ),
          transportOf(auth).fetch,
          options.mailboxDeadline ?? Date.now(),
          options.mailboxSignal,
          mailboxMainLink(classic?.url),
        ),
        retain: options.onMailboxArtifact ?? retain,
        deadline: options.mailboxDeadline ?? Date.now(),
        signal: options.mailboxSignal ?? new AbortController().signal,
        walk,
        onProgress: (nextIdentity) => options.onMailboxProgress?.(nextIdentity),
        onUnit: (unit) => options.onMailboxUnit?.(unit),
        onError: (error) => {
          if (options.onMailboxError === undefined) throw error;
          options.onMailboxError(error);
        },
      }),
    );
  };
  options.deferMailbox?.(collectReports);

  const assets = await transportOf(auth).op("assets-current", () => fetchAssets(auth));
  retain({
    dataset: "account-assets-current",
    mediaType: "application/json",
    body: assets,
  });

  const op = <T>(name: string, task: () => Promise<T>) => transportOf(auth).op(name, task);
  try {
    const history = await op("asset-history", () => fetchAssetHistoryCapture(auth));
    retain({
      artifactKey: ASSET_HISTORY_SOURCE_KEY,
      dataset: "account-assets-history-source",
      mediaType: "application/json",
      role: "provider_response",
      body: history.body,
      bytes: history.bytes,
    });
    for (const artifact of await assetHistoryArtifacts(history)) retain(artifact);
  } catch (cause) {
    const error = isAssetHistoryError(cause)
      ? cause
      : assetHistoryError("sbi_asset_history_fetch_failed", { cause });
    if (options.onAssetHistoryError === undefined) throw error;
    options.onAssetHistoryError(error);
  }

  for (const kind of ["income", "gains"] as const) {
    try {
      await op(`income-history-${kind}`, () =>
        collectIncomeHistory({
          kind,
          today: jstDate(new Date()),
          retain,
          fetch: async (role, range, page) => {
            const url = incomeHistoryUrl(auth.assetsUrl, kind, role, range, page);
            const response = await transportOf(auth).fetch(url, {
              headers: {
                accept: "application/json, text/plain, */*",
                cookie: cookieHeader(auth.cookies, url),
                referer: auth.assetsUrl,
                "user-agent": MAIN_SITE_USER_AGENT,
              },
            });
            if (!response.ok) throw new IncomeHistoryError("sbi_income_history_fetch_failed");
            // Cash's bounded reader also counts the actual stream independently
            // of Content-Length; its transport failures are closed below.
            return readCashHistoryResponse(response);
          },
        }),
      );
    } catch (cause) {
      const error =
        cause instanceof IncomeHistoryError
          ? cause
          : new IncomeHistoryError("sbi_income_history_fetch_failed");
      if (options.onIncomeHistoryError === undefined) throw error;
      options.onIncomeHistoryError(error, kind);
    }
  }

  // Cash presets always cover all retained history, independently of the
  // legacy execution-only window arguments.
  for (const kind of ["yen", "foreign"] as const) {
    try {
      await op(`cash-history-${kind}`, () =>
        fetchCashHistory(options.session, auth, kind, retain, options.onEveryForeignCurrency),
      );
    } catch (cause) {
      const error =
        cause instanceof CashHistoryError
          ? cause
          : new CashHistoryError("sbi_cash_history_fetch_failed");
      if (options.onCashHistoryError === undefined) throw error;
      options.onCashHistoryError(error, kind);
    }
  }

  for (const artifact of await collectHistoryArtifacts({
    dataset: "domestic-trade-records",
    range: { from, to },
    collect: (window) =>
      op("domestic-trade-window", () =>
        fetchDomesticTradeHistory({ session: options.session, auth, ...window }),
      ),
    ...(options.onHistoryError === undefined ? {} : { onError: options.onHistoryError }),
  }))
    retain(artifact);
  if (options.deferMailbox === undefined)
    await collectReports({ since: null, startIdentity: null });
  return artifacts;
}

async function createMainSiteAuth(
  session: DomesticSession,
  mainSiteBaseUrl: string,
): Promise<MainSiteAuth> {
  const baseUrl = requiredHttpsBase(mainSiteBaseUrl, "SBI main-site base URL");
  const cookies: ScopedCookie[] = [];
  const siteLinkParam = await fetchMainSiteLinkParam(session);
  const etGateUrl = new URL("/ETGate/", baseUrl);
  setParams(etGateUrl, mainSiteAssetLoginParams(siteLinkParam));

  const etGateResponse = await transportOf(session).fetch(etGateUrl, {
    headers: {
      accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "user-agent": MAIN_SITE_USER_AGENT,
    },
    redirect: "manual",
  });
  updateCookieJar(cookies, etGateResponse, etGateUrl, transportOf(session));
  const etGateHtml = decodeShiftJis(await etGateResponse.arrayBuffer());
  if (!etGateResponse.ok) {
    throw Object.assign(
      new Error(`SBI main-site ETGate failed with HTTP ${etGateResponse.status}`),
      { httpStatus: etGateResponse.status },
    );
  }
  const form = parseHtmlForm(etGateHtml, etGateUrl);
  const switchResponse = await transportOf(session).fetch(form.action, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: cookieHeader(cookies, form.action),
      referer: etGateUrl.toString(),
      "user-agent": MAIN_SITE_USER_AGENT,
    },
    body: new URLSearchParams(form.fields),
    redirect: "manual",
  });
  updateCookieJar(cookies, switchResponse, form.action, transportOf(session));
  const ssoUrl = responseLocationUrl(switchResponse, form.action);
  const ssoResponse = await transportOf(session).fetch(ssoUrl, {
    headers: {
      cookie: cookieHeader(cookies, ssoUrl),
      referer: form.action.toString(),
      "user-agent": MAIN_SITE_USER_AGENT,
    },
    redirect: "manual",
  });
  updateCookieJar(cookies, ssoResponse, ssoUrl, transportOf(session));
  const assetsUrl = responseLocationUrl(ssoResponse, ssoUrl);
  const assetsResponse = await transportOf(session).fetch(assetsUrl, {
    headers: {
      cookie: cookieHeader(cookies, assetsUrl),
      referer: ssoUrl.toString(),
      "user-agent": MAIN_SITE_USER_AGENT,
    },
    redirect: "manual",
  });
  updateCookieJar(cookies, assetsResponse, assetsUrl, transportOf(session));
  if (!assetsResponse.ok) {
    throw Object.assign(
      new Error(`SBI main-site assets page failed with HTTP ${assetsResponse.status}`),
      { httpStatus: assetsResponse.status },
    );
  }
  return {
    baseUrl,
    assetsUrl: assetsUrl.toString(),
    cookies,
    ...(session.transport === undefined ? {} : { transport: session.transport }),
  };
}

async function fetchAssets(auth: MainSiteAuth): Promise<Record<string, unknown>> {
  const requestUrl = new URL("/account/api/assets/valuations/current", auth.assetsUrl);
  const response = await transportOf(auth).fetch(requestUrl, {
    headers: {
      accept: "application/json, text/plain, */*",
      cookie: cookieHeader(auth.cookies, requestUrl),
      referer: auth.assetsUrl,
      "user-agent": MAIN_SITE_USER_AGENT,
    },
  });
  const text = await response.text();
  if (!response.ok) {
    throw Object.assign(new Error(`SBI account assets failed with HTTP ${response.status}`), {
      httpStatus: response.status,
    });
  }
  return parseJsonObject(text, "SBI account assets");
}

/** The observed all-period endpoint has no period query or pagination. */
export async function fetchAssetHistory(
  auth: Pick<MainSiteAuth, "assetsUrl" | "cookies" | "transport">,
): Promise<unknown> {
  return parseAssetHistoryJson(
    new TextDecoder().decode((await fetchAssetHistoryCapture(auth)).bytes),
  );
}

async function fetchAssetHistoryCapture(
  auth: Pick<MainSiteAuth, "assetsUrl" | "cookies" | "transport">,
): Promise<{
  body: unknown;
  bytes: Uint8Array;
  capturedAt: string;
}> {
  const capturedAt = new Date().toISOString();
  const requestUrl = new URL("/account/api/assets/valuations", auth.assetsUrl);
  const response = await transportOf(auth).fetch(requestUrl, {
    headers: {
      accept: "application/json, text/plain, */*",
      cookie: cookieHeader(auth.cookies, requestUrl),
      referer: auth.assetsUrl,
      "user-agent": MAIN_SITE_USER_AGENT,
    },
  });
  if (!response.ok) throw assetHistoryError("sbi_asset_history_fetch_failed");
  const bytes = await readAssetHistoryResponse(response);
  const body = sanitizeAssetHistory(auditAssetHistoryJson(new TextDecoder().decode(bytes)));
  return { body, bytes, capturedAt };
}

const USAGE_CHECK_TIMEOUT_MS = 20_000;

async function fetchCashHistory(
  session: DomesticSession,
  auth: MainSiteAuth,
  kind: CashHistoryKind,
  retain: (artifact: Artifact) => void,
  onEveryForeignCurrency: ((firstPage: unknown) => void) | undefined,
): Promise<void> {
  const entryUrl = new URL("/ETGate/", auth.baseUrl);
  entryUrl.search = new URLSearchParams({
    _ControlID: "WPLETsmR001Control",
    _PageID: "WPLETsmR001Sdtl23",
    _ActionID: "NoActionID",
    _DataStoreID: "DSWPLETsmR001Control",
    OutSide: "on",
    getFlg: "on",
    path: `banking/${kind === "yen" ? "yen" : "fc"}/detail-history`,
  }).toString();
  const page = await fetchMainSiteAuthenticatedPage(session, auth, entryUrl);
  const html = await page.response.text();
  if (!page.response.ok) {
    throw Object.assign(
      new Error(`SBI yen history page failed with HTTP ${page.response.status}`),
      { httpStatus: page.response.status },
    );
  }
  if (html.includes("臨時メンテナンス")) {
    throw new Error("SBI yen history is under maintenance");
  }
  const csrfToken = extractCsrfToken(html);
  if (!csrfToken) throw new Error("SBI yen history page omitted CSRF token");
  const read = async (requestUrl: URL, signal?: AbortSignal): Promise<Uint8Array> => {
    const response = await transportOf(auth).fetch(requestUrl, {
      ...(signal === undefined ? {} : { signal }),
      headers: {
        accept: "application/json, text/plain, */*",
        cookie: page.cookieHeader,
        referer: new URL(
          `/banking/${kind === "yen" ? "yen" : "fc"}/detail-history`,
          MEMBER_SITE_ORIGIN,
        ).toString(),
        "user-agent": MAIN_SITE_USER_AGENT,
        "x-csrf-token": csrfToken,
      },
    });
    if (!response.ok) throw new CashHistoryError("sbi_cash_history_fetch_failed");
    return readCashHistoryResponse(response);
  };
  const today = jstDate(new Date());
  try {
    await collectCashHistory({
      kind,
      today,
      retain,
      fetchPage: (range, pageNumber) => read(cashHistoryRequestUrl(kind, range, pageNumber)),
    });
  } finally {
    // The usage check's own request (ADR 0152). Without an answer the check is
    // unreadable; the statement above is not affected.
    if (kind === "foreign" && onEveryForeignCurrency !== undefined) {
      try {
        const url = cashHistoryRequestUrl(kind, cashRetentionRange(today, kind), 1);
        url.searchParams.set("currencyCode", "");
        // The run is not stored before this ends, so it may not wait for long.
        const bytes = await read(url, AbortSignal.timeout(USAGE_CHECK_TIMEOUT_MS));
        onEveryForeignCurrency(parseCashHistoryJson(new TextDecoder().decode(bytes)));
      } catch {
        // Unreadable.
      }
    }
  }
}

/** Only the request values observed in the official statement UI. */
export function cashHistoryRequestUrl(
  kind: CashHistoryKind,
  range: { from: string; to: string },
  pageNumber: number,
): URL {
  const url = new URL(
    kind === "yen" ? "/banking/api/yen/detail/query" : "/banking/api/fc/detail-history/search",
    MEMBER_SITE_ORIGIN,
  );
  url.search = new URLSearchParams(
    kind === "yen"
      ? {
          depositDateFrom: range.from.replaceAll("-", ""),
          depositDateTo: range.to.replaceAll("-", ""),
          payDepKbnList: "1,2,5",
          detailKbnList: "11,12,13,14,15,16,17,18,21,22,23,24",
          sortDateType: "1",
          pageNumber: String(pageNumber),
          pageSize: String(CASH_HISTORY_PAGE_SIZE),
          totalCountKbn: "1",
        }
      : {
          startDate: range.from.replaceAll("-", "/"),
          endDate: range.to.replaceAll("-", "/"),
          tradeKind: "",
          currencyCode: "011",
          pageNumber: String(pageNumber),
          pageSize: String(CASH_HISTORY_PAGE_SIZE),
          termKind: "1",
          sortType: "1",
        },
  ).toString();
  return url;
}

export function bundleYenHistoryPages(pages: Record<string, unknown>[]): YenHistoryBundle {
  if (pages.length === 0) throw new Error("SBI yen history omitted its initial page");
  if (pages.length > MAX_YEN_HISTORY_PAGES) {
    throw new Error(`SBI yen history exceeded ${MAX_YEN_HISTORY_PAGES} pages`);
  }
  const first = yenHistoryPage(pages[0]!, 1);
  if (first.pageCount > MAX_YEN_HISTORY_PAGES) {
    throw new Error(`SBI yen history declared more than ${MAX_YEN_HISTORY_PAGES} pages`);
  }
  if (first.totalCount > MAX_YEN_HISTORY_ROWS) {
    throw new Error(`SBI yen history declared more than ${MAX_YEN_HISTORY_ROWS} rows`);
  }
  if (first.totalCount > 0 && pages.length !== first.pageCount) {
    const condition = pages.length < first.pageCount ? "incomplete" : "contains extra pages";
    throw new Error(
      `SBI yen history pagination ${condition}: collected ${pages.length} of ${first.pageCount} pages`,
    );
  }

  const seenIds = new Set<string>();
  let rowCount = 0;
  for (const [index, rawPage] of pages.entries()) {
    const page = yenHistoryPage(rawPage, index + 1);
    if (
      page.pageCount !== first.pageCount ||
      page.pageSize !== first.pageSize ||
      page.totalCount !== first.totalCount
    ) {
      throw new Error(`SBI yen history page ${index + 1} changed pagination metadata`);
    }
    rowCount += page.records.length;
    if (rowCount > MAX_YEN_HISTORY_ROWS) {
      throw new Error(`SBI yen history exceeded ${MAX_YEN_HISTORY_ROWS} collected rows`);
    }
    for (const [recordIndex, record] of page.records.entries()) {
      if (record === null || Array.isArray(record) || typeof record !== "object") {
        throw new Error(
          `SBI yen history page ${index + 1} record ${recordIndex + 1} is not an object`,
        );
      }
      const recordValue = record as Record<string, unknown>;
      const recordKeys = Object.keys(recordValue);
      if (
        recordKeys.length !== YEN_HISTORY_RECORD_KEYS.size ||
        recordKeys.some((key) => !YEN_HISTORY_RECORD_KEYS.has(key))
      ) {
        throw new Error(
          `SBI yen history page ${index + 1} record ${recordIndex + 1} fields changed`,
        );
      }
      const id = recordValue.did;
      if (!Number.isSafeInteger(id) || (id as number) < 0) {
        throw new Error(
          `SBI yen history page ${index + 1} record ${recordIndex + 1} has invalid did`,
        );
      }
      for (const field of [
        "detailKbn",
        "dispAbstract",
        "payAmount",
        "payDepDate",
        "payDepKbn",
      ] as const) {
        if (typeof recordValue[field] !== "string") {
          throw new Error(
            `SBI yen history page ${index + 1} record ${recordIndex + 1} has invalid ${field}`,
          );
        }
      }
      const key = String(id);
      if (seenIds.has(key)) throw new Error(`SBI yen history contains duplicate did ${key}`);
      seenIds.add(key);
    }
  }
  if (rowCount !== first.totalCount) {
    throw new Error(
      `SBI yen history pagination is incomplete: collected ${rowCount} of ${first.totalCount} rows`,
    );
  }
  return {
    schemaVersion: YEN_HISTORY_BUNDLE_SCHEMA,
    pageCount: pages.length,
    pageSize: first.pageSize,
    totalCount: first.totalCount,
    complete: true,
    pageLimitExceeded: false,
    rowLimitExceeded: false,
    pages,
  };
}

function yenHistoryPage(
  value: Record<string, unknown>,
  expectedPageNumber: number,
): { pageCount: number; pageSize: number; totalCount: number; records: unknown[] } {
  const keys = Object.keys(value);
  if (
    keys.length !== YEN_HISTORY_PAGE_KEYS.size ||
    keys.some((key) => !YEN_HISTORY_PAGE_KEYS.has(key))
  ) {
    throw new Error(`SBI yen history page ${expectedPageNumber} fields changed`);
  }
  const pageNumber = boundedInteger(
    value.pageNumber,
    0,
    MAX_YEN_HISTORY_PAGES,
    `SBI yen history page ${expectedPageNumber} has invalid pageNumber`,
  );
  const pageCount = boundedInteger(
    value.pageCount,
    0,
    MAX_YEN_HISTORY_PAGES + 1,
    `SBI yen history page ${expectedPageNumber} has invalid pageCount`,
  );
  const pageSize = boundedInteger(
    value.pageSize,
    1,
    MAX_YEN_HISTORY_PAGE_SIZE,
    `SBI yen history page ${expectedPageNumber} has invalid pageSize`,
  );
  const totalCount = boundedInteger(
    value.totalCount,
    0,
    MAX_YEN_HISTORY_ROWS + 1,
    `SBI yen history page ${expectedPageNumber} has invalid totalCount`,
  );
  if (!Array.isArray(value.depositRecordList) || value.depositRecordList.length > pageSize) {
    throw new Error(`SBI yen history page ${expectedPageNumber} has invalid depositRecordList`);
  }
  if (value.isExceededMaxCount !== false) {
    throw new Error(`SBI yen history page ${expectedPageNumber} exceeded the provider row limit`);
  }
  if (value.exceededMaxCount !== false) {
    throw new Error(`SBI yen history page ${expectedPageNumber} has exceededMaxCount=true`);
  }
  if (totalCount === 0) {
    if (!((pageCount === 0 && pageNumber === 0) || (pageCount === 1 && pageNumber === 1))) {
      throw new Error(`SBI yen history empty page has inconsistent page metadata`);
    }
  } else if (pageNumber !== expectedPageNumber) {
    throw new Error(
      `SBI yen history expected pageNumber ${expectedPageNumber} but received ${pageNumber}`,
    );
  }
  const expectedPageCount = Math.ceil(totalCount / pageSize);
  if (totalCount > 0 && pageCount !== expectedPageCount) {
    throw new Error(`SBI yen history page ${expectedPageNumber} has inconsistent pageCount`);
  }
  if (totalCount > 0 && pageNumber > pageCount) {
    throw new Error(`SBI yen history page ${expectedPageNumber} exceeds pageCount`);
  }
  return { pageCount, pageSize, totalCount, records: value.depositRecordList };
}

function boundedInteger(value: unknown, minimum: number, maximum: number, message: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum || (value as number) > maximum) {
    throw new Error(message);
  }
  return value as number;
}

async function fetchDomesticTradeHistory(options: {
  session: DomesticSession;
  auth: MainSiteAuth;
  from: string;
  to: string;
}): Promise<{ records: DomesticTradeRecord[]; hasMore: boolean }> {
  const initial = await fetchMainSiteAuthenticatedPage(
    options.session,
    options.auth,
    (authenticatedHtml, responseUrl) => {
      const historyLink = [
        ...authenticatedHtml.matchAll(
          /<a\b[^>]*href=["']([^"']*WPLETacR007Control[^"']*)["'][^>]*>[\s\S]*?<\/a>/giu,
        ),
      ][0]?.[1];
      if (!historyLink) {
        throw new Error("SBI authenticated page omitted the domestic trade-history link");
      }
      return new URL(historyLink.replaceAll("&amp;", "&"), responseUrl);
    },
  );
  let response = initial.response;
  let html = decodeShiftJis(await response.arrayBuffer());
  if (!response.ok) {
    throw Object.assign(
      new Error(`SBI domestic trade history failed with HTTP ${response.status}`),
      { httpStatus: response.status },
    );
  }
  if (titleText(html)?.includes("メンテナンス")) {
    throw new Error("SBI domestic trade history is under maintenance");
  }

  const form = parseHtmlFormContaining(html, new URL(response.url), "ACT_search");
  const [fromYear, fromMonth, fromDay] = options.from.split("-");
  const [toYear, toMonth, toDay] = options.to.split("-");
  const fields = new URLSearchParams(form.fields);
  fields.set("ref_from_yyyy", fromYear ?? "");
  fields.set("ref_from_mm", fromMonth ?? "");
  fields.set("ref_from_dd", fromDay ?? "");
  fields.set("ref_to_yyyy", toYear ?? "");
  fields.set("ref_to_mm", toMonth ?? "");
  fields.set("ref_to_dd", toDay ?? "");
  fields.set("max_cnt", "200");

  const searchResponse = await transportOf(options.auth).fetch(form.action, {
    method: form.method,
    headers: {
      accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "content-type": "application/x-www-form-urlencoded",
      cookie: cookieHeader(initial.cookies, form.action),
      referer: response.url,
      "user-agent": MAIN_SITE_USER_AGENT,
    },
    body: fields,
    redirect: "manual",
  });
  updateCookieJar(initial.cookies, searchResponse, form.action, transportOf(options.auth));
  response = searchResponse;
  if (response.headers.has("location")) {
    const resultUrl = responseLocationUrl(response, form.action);
    response = await transportOf(options.auth).fetch(resultUrl, {
      headers: {
        accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        cookie: cookieHeader(initial.cookies, resultUrl),
        referer: form.action.toString(),
        "user-agent": MAIN_SITE_USER_AGENT,
      },
      redirect: "manual",
    });
    updateCookieJar(initial.cookies, response, resultUrl, transportOf(options.auth));
  }
  html = decodeShiftJis(await response.arrayBuffer());
  if (!response.ok) {
    throw Object.assign(
      new Error(`SBI domestic trade-history search failed with HTTP ${response.status}`),
      { httpStatus: response.status },
    );
  }
  const returnedForm = parseHtmlFormContaining(html, new URL(response.url), "ACT_search");
  assertDomesticHistoryRange(new URLSearchParams(returnedForm.fields), options);
  return parseDomesticTradeRecords(html);
}

/** A server clamp or cleared form must not attest the requested old window. */
export function assertDomesticHistoryRange(fields: URLSearchParams, window: HistoryWindow): void {
  for (const [prefix, value] of [
    ["ref_from_", window.from],
    ["ref_to_", window.to],
  ] as const) {
    const expected = value.split("-");
    for (const [index, part] of ["yyyy", "mm", "dd"].entries()) {
      const actual = fields.get(`${prefix}${part}`);
      if (
        actual === null ||
        !(index === 0 ? /^\d{4}$/u : /^\d{1,2}$/u).test(actual) ||
        Number(actual) !== Number(expected[index])
      )
        throw new SbiHistoryError("sbi_domestic_history_range_mismatch");
    }
  }
}

async function fetchMainSiteAuthenticatedPage(
  session: DomesticSession,
  auth: MainSiteAuth,
  entry: URL | ((authenticatedHtml: string, responseUrl: URL) => URL),
): Promise<{
  response: Response;
  cookieHeader: string;
  cookies: ScopedCookie[];
}> {
  const {
    cookies,
    html: authenticatedHtml,
    url: authenticatedUrl,
  } = await signInClassicSite(session, auth, true);
  const requestUrl =
    typeof entry === "function" ? entry(authenticatedHtml ?? "", authenticatedUrl) : entry;
  const result = await followRedirects(requestUrl, auth.assetsUrl, cookies, transportOf(auth));
  return {
    response: result.response,
    cookieHeader: cookieHeader(cookies, result.url),
    cookies,
  };
}

/** The classic-site sign-in shared by the history pages and the report mailbox. */
async function signInClassicSite(
  session: DomesticSession,
  auth: MainSiteAuth,
  keepHtml = false,
): Promise<{ cookies: ScopedCookie[]; url: URL; html?: string }> {
  const cookies = auth.cookies.map((cookie) => ({ ...cookie }));
  const siteLinkParam = await fetchMainSiteLinkParam(session);
  const loginUrl = new URL("/ETGate/", auth.baseUrl);
  setParams(loginUrl, mainSiteAssetLoginParams(siteLinkParam));
  const loginResponse = await transportOf(auth).fetch(loginUrl, {
    headers: {
      accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      cookie: cookieHeader(cookies, loginUrl),
      referer: auth.assetsUrl,
      "user-agent": MAIN_SITE_USER_AGENT,
    },
    redirect: "manual",
  });
  updateCookieJar(cookies, loginResponse, loginUrl, transportOf(auth));

  let requestUrl: URL;
  let referer: string;
  const location = loginResponse.headers.get("location");
  if (location) {
    requestUrl = new URL(location, loginUrl);
    referer = loginUrl.toString();
  } else {
    const loginHtml = decodeShiftJis(await loginResponse.arrayBuffer());
    if (!loginResponse.ok) {
      throw Object.assign(
        new Error(`SBI main-site session switch failed with HTTP ${loginResponse.status}`),
        { httpStatus: loginResponse.status },
      );
    }
    const form = parseHtmlForm(loginHtml, loginUrl);
    const switchResponse = await transportOf(auth).fetch(form.action, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: cookieHeader(cookies, form.action),
        referer: loginUrl.toString(),
        "user-agent": MAIN_SITE_USER_AGENT,
      },
      body: new URLSearchParams(form.fields),
      redirect: "manual",
    });
    updateCookieJar(cookies, switchResponse, form.action, transportOf(auth));
    requestUrl = responseLocationUrl(switchResponse, form.action);
    referer = form.action.toString();
  }

  const authenticated = await followRedirects(requestUrl, referer, cookies, transportOf(auth));
  if (!keepHtml) {
    await authenticated.response.body?.cancel();
    return { cookies, url: authenticated.url };
  }
  const html = decodeShiftJis(await authenticated.response.arrayBuffer());
  return { cookies, url: authenticated.url, html };
}

async function followRedirects(
  initialUrl: URL,
  initialReferer: string,
  cookies: ScopedCookie[],
  transport: Transport,
): Promise<{ response: Response; url: URL }> {
  let requestUrl = initialUrl;
  let referer = initialReferer;
  for (let count = 0; count < 10; count += 1) {
    const response = await transport.fetch(requestUrl, {
      headers: {
        accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        cookie: cookieHeader(cookies, requestUrl),
        referer,
        "user-agent": MAIN_SITE_USER_AGENT,
      },
      redirect: "manual",
    });
    updateCookieJar(cookies, response, requestUrl, transport);
    const location = response.headers.get("location");
    if (!location) return { response, url: requestUrl };
    referer = requestUrl.toString();
    requestUrl = new URL(location, requestUrl);
  }
  throw new Error("SBI main-site navigation exceeded 10 redirects");
}

async function fetchMainSiteLinkParam(session: DomesticSession): Promise<string> {
  const response = await callMts(
    session,
    "F1132",
    fixedAscii(session.branchCode, 3) + fixedAscii(session.accountNumber, 7),
  );
  const value = decodeShiftJis(response.payload.subarray(0, 1000)).trim();
  if (!value) throw new Error("SBI MTS F1132 omitted the main-site link");
  transportOf(session).secret(value);
  return value;
}

interface DomesticTradeRecord {
  id: string;
  tradeDate?: string;
  issueName: string;
  issueCode: string;
  marketLabel: string;
  tradeType: string;
  accountLabel: string;
  orderKind: string;
  quantity: string;
  price: string;
  valueDate?: string;
  amount: string;
  rawCells: string[];
}

/** How each column's heading starts, as the page showed them on 2026-12-24. */
const DOMESTIC_TRADE_HEADINGS = [
  "約定日",
  "銘柄",
  "取引",
  "約定数量",
  "手数料",
  "受渡日",
  "株価",
] as const;

/**
 * Reads the whole result table or refuses it: a row left out would make a short
 * list look like a complete window.
 */
export function parseDomesticTradeRecords(html: string): {
  records: DomesticTradeRecord[];
  hasMore: boolean;
} {
  const table = [...html.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/giu)]
    .map((match) => match[1] ?? "")
    .find(
      (candidate) =>
        htmlText(candidate).includes("約定日") && htmlText(candidate).includes("約定数量"),
    );
  if (!table) {
    if (
      /\bname=["']ACT_search["']/iu.test(html) &&
      htmlText(html).includes("指定された条件での約定履歴は見つかりませんでした")
    ) {
      return { records: [], hasMore: false };
    }
    throw new Error("SBI domestic history response omitted its result table");
  }

  const [headings, ...rows] = [...table.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/giu)].map((row) =>
    [...(row[1] ?? "").matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/giu)].map((cell) =>
      htmlText(cell[1] ?? ""),
    ),
  );
  if (
    headings?.length !== DOMESTIC_TRADE_HEADINGS.length ||
    !DOMESTIC_TRADE_HEADINGS.every((heading, index) => headings[index]?.startsWith(heading)) ||
    !rows.every(
      (cells) =>
        cells.length === DOMESTIC_TRADE_HEADINGS.length &&
        /^\d{2}\/\d{2}\/\d{2}$/u.test(cells[0] ?? ""),
    )
  )
    throw new SbiHistoryError("sbi_domestic_history_rows_unreadable");
  if (rows.length >= 200) throw new SbiHistoryError("sbi_domestic_history_truncated");
  // 明細数 N件: the page's own number of executions in the window. Read from the
  // markup right after the label, so nothing elsewhere on the page can hide it.
  const stated = [...html.matchAll(/明細数(?=([\s\S]{0,300}))/gu)]
    .map((match) => htmlText(match[1] ?? "").match(/^[:：]? ?([\d,]+) ?件/u)?.[1])
    .find((count) => count !== undefined);
  if (stated === undefined || Number(stated.replaceAll(",", "")) !== rows.length)
    throw new SbiHistoryError("sbi_domestic_history_rows_unreadable");

  const occurrences = new Map<string, number>();
  const records = rows.map((cells) => {
    const issue = cells[1] ?? "";
    const issueMatch = issue.match(/^(.+?)\s+([0-9A-Z]{4})\s+(.+)$/u);
    const trade = (cells[2] ?? "").match(/^(.+?)\s+([^/]+)\/\s*(.*)$/u);
    const quantityPrice = (cells[3] ?? "").match(/^([\d,.+-]+)\s+([\d,.+-]+)$/u);
    const valueAmount = (cells[5] ?? "").match(/^(\d{2}\/\d{2}\/\d{2})\s+([\d,.+△()-]+)$/u);
    const fingerprint = createHash("sha256")
      .update(cells.join("\u001f"))
      .digest("hex")
      .slice(0, 24);
    const occurrence = (occurrences.get(fingerprint) ?? 0) + 1;
    occurrences.set(fingerprint, occurrence);
    const tradeDate = shortDate(cells[0] ?? "");
    const valueDate = shortDate(valueAmount?.[1] ?? "");
    return {
      id: `${fingerprint}:${occurrence}`,
      ...(tradeDate ? { tradeDate } : {}),
      issueName: issueMatch?.[1]?.trim() ?? issue,
      issueCode: issueMatch?.[2] ?? "",
      marketLabel: issueMatch?.[3] ?? "",
      tradeType: trade?.[1]?.trim() ?? cells[2] ?? "",
      accountLabel: trade?.[2]?.trim() ?? "",
      orderKind: trade?.[3]?.trim() ?? "",
      quantity: quantityPrice?.[1] ?? "",
      price: quantityPrice?.[2] ?? "",
      ...(valueDate ? { valueDate } : {}),
      amount: valueAmount?.[2] ?? "",
      rawCells: cells,
    };
  });
  return { records, hasMore: false };
}

function mainSiteAssetLoginParams(siteLinkParam: string): Record<string, string> {
  return {
    _ControlID: "WPLETlgR001Control",
    _PageID: "WPLETlgR001Rlgn20",
    _DataStoreID: "DSWPLETlgR001Control",
    _ActionID: "NoActionID",
    _ReturnPageInfo: "WPLETsmR001Control/WPLETsmR001Sdtl18/NoActionID/DSWPLETsmR001Control",
    getFlg: "on",
    sw_param1: "account",
    sw_param2: "assets",
    OutSide: "on",
    page_from: "3",
    allPrmFlg: "on",
    ACT_login: "",
    RSW: siteLinkParam,
  };
}

function parseHtmlForm(
  html: string,
  baseUrl: URL,
): { action: URL; fields: Array<[string, string]> } {
  const opening = html.match(/<form\b[^>]*>/iu)?.[0];
  if (!opening) throw new Error("SBI main-site response omitted a form");
  const action = attributeValue(opening, "action");
  if (!action) throw new Error("SBI main-site form omitted action");
  const fields: Array<[string, string]> = [];
  for (const match of html.matchAll(/<input\b[^>]*>/giu)) {
    const name = attributeValue(match[0], "name");
    if (name) fields.push([name, attributeValue(match[0], "value") ?? ""]);
  }
  if (fields.length === 0) throw new Error("SBI main-site form omitted fields");
  return { action: new URL(action, baseUrl), fields };
}

function parseHtmlFormContaining(
  html: string,
  baseUrl: URL,
  controlName: string,
): {
  action: URL;
  method: string;
  fields: Array<[string, string]>;
} {
  const match = [...html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/giu)].find((candidate) =>
    new RegExp(`\\bname=["']${controlName}["']`, "iu").test(candidate[2] ?? ""),
  );
  if (!match) throw new Error(`SBI main-site response omitted ${controlName}`);
  const opening = `<form${match[1] ?? ""}>`;
  const body = match[2] ?? "";
  const action = new URL(attributeValue(opening, "action") ?? baseUrl.toString(), baseUrl);
  const method = (attributeValue(opening, "method") ?? "GET").toUpperCase();
  const fields: Array<[string, string]> = [];
  for (const input of body.matchAll(/<input\b[^>]*>/giu)) {
    const tag = input[0];
    const name = attributeValue(tag, "name");
    if (!name || /\bdisabled\b/iu.test(tag)) continue;
    const type = (attributeValue(tag, "type") ?? "text").toLowerCase();
    if ((type === "checkbox" || type === "radio") && !/\bchecked\b/iu.test(tag)) {
      continue;
    }
    if ((type === "submit" || type === "button") && name !== controlName) {
      continue;
    }
    fields.push([name, attributeValue(tag, "value") ?? ""]);
  }
  for (const select of body.matchAll(/<select\b([^>]*)>([\s\S]*?)<\/select>/giu)) {
    const name = attributeValue(`<select${select[1] ?? ""}>`, "name");
    if (!name || /\bdisabled\b/iu.test(select[1] ?? "")) continue;
    const entries = [...(select[2] ?? "").matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/giu)];
    const selected = entries.find((entry) => /\bselected\b/iu.test(entry[1] ?? "")) ?? entries[0];
    if (selected) {
      fields.push([
        name,
        attributeValue(`<option${selected[1] ?? ""}>`, "value") ?? htmlText(selected[2] ?? ""),
      ]);
    }
  }
  return { action, method, fields };
}

/**
 * Absorbs the response's cookies and registers each value with the run's
 * transport, so no trace line can carry one (ADR 0135).
 */
function updateCookieJar(
  jar: ScopedCookie[],
  response: Response,
  requestUrl: URL,
  transport: Transport,
): void {
  try {
    updateCookieJarValues(jar, response, requestUrl);
  } finally {
    for (const cookie of jar) transport.secret(cookie.value);
  }
}

function updateCookieJarValues(jar: ScopedCookie[], response: Response, requestUrl: URL): void {
  for (const header of setCookieHeaders(response.headers)) {
    const parts = header.split(";").map((part) => part.trim());
    const nameValue = parts[0];
    const separator = nameValue?.indexOf("=") ?? -1;
    if (!nameValue || separator <= 0) continue;
    const attributes = new Map<string, string>();
    for (const part of parts.slice(1)) {
      const attributeSeparator = part.indexOf("=");
      const name = (
        attributeSeparator < 0 ? part : part.slice(0, attributeSeparator)
      ).toLowerCase();
      attributes.set(name, attributeSeparator < 0 ? "" : part.slice(attributeSeparator + 1));
    }
    const domainAttribute = attributes.get("domain")?.replace(/^\./u, "").toLowerCase();
    if (
      domainAttribute !== undefined &&
      ((requestUrl.hostname !== domainAttribute &&
        !requestUrl.hostname.endsWith(`.${domainAttribute}`)) ||
        (domainAttribute !== "sbisec.co.jp" && !domainAttribute.endsWith(".sbisec.co.jp")))
    )
      throw new Error("SBI main-site cookie domain invalid");
    const cookie: ScopedCookie = {
      name: nameValue.slice(0, separator),
      value: nameValue.slice(separator + 1),
      domain: domainAttribute ?? requestUrl.hostname.toLowerCase(),
      path: attributes.get("path") ?? defaultCookiePath(requestUrl.pathname),
      hostOnly: !domainAttribute,
      secure: attributes.has("secure"),
    };
    const existing = jar.findIndex(
      (entry) =>
        entry.name === cookie.name && entry.domain === cookie.domain && entry.path === cookie.path,
    );
    if (existing >= 0) jar.splice(existing, 1);
    if (cookie.value && attributes.get("max-age") !== "0") jar.push(cookie);
  }
}

function cookieHeader(jar: ScopedCookie[], requestUrl: URL): string {
  return jar
    .filter((cookie) => {
      const hostname = requestUrl.hostname.toLowerCase();
      const domainMatches = cookie.hostOnly
        ? hostname === cookie.domain
        : hostname === cookie.domain || hostname.endsWith(`.${cookie.domain}`);
      const pathMatches =
        requestUrl.pathname === cookie.path ||
        requestUrl.pathname.startsWith(cookie.path.endsWith("/") ? cookie.path : `${cookie.path}/`);
      return domainMatches && pathMatches && (!cookie.secure || requestUrl.protocol === "https:");
    })
    .sort((left, right) => right.path.length - left.path.length)
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join("; ");
}

function setCookieHeaders(headers: Headers): string[] {
  const extended = headers as Headers & { getSetCookie?: () => string[] };
  return extended.getSetCookie?.() ?? headers.get("set-cookie")?.split(/,(?=\s*[^;,]+=)/gu) ?? [];
}

function responseLocationUrl(response: Response, baseUrl: URL): URL {
  const location = response.headers.get("location");
  if (!location) {
    throw Object.assign(
      new Error(`SBI main-site expected redirect but received HTTP ${response.status}`),
      { httpStatus: response.status },
    );
  }
  return new URL(location, baseUrl);
}

function attributeValue(tag: string, name: string): string | undefined {
  const match = tag.match(new RegExp(`${name}=(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "iu"));
  const value = match?.[1] ?? match?.[2] ?? match?.[3];
  return value === undefined ? undefined : decodeHtml(value);
}

function extractCsrfToken(html: string): string | undefined {
  return (
    html.match(/<meta[^>]+name=["']_csrf["'][^>]+content=["']([^"']+)["']/iu)?.[1] ??
    html.match(/<input[^>]+name=["']_csrf["'][^>]+value=["']([^"']+)["']/iu)?.[1] ??
    html.match(/["']_csrf["']\s*:\s*["']([^"']+)["']/u)?.[1] ??
    html.match(/csrfToken["']?\s*[:=]\s*["']([^"']+)["']/u)?.[1]
  );
}

function htmlText(value: string): string {
  return decodeHtml(textOutsideTags(value))
    .replace(/&nbsp;|&#160;/giu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function textOutsideTags(value: string): string {
  let output = "";
  let inTag = false;
  let quote: '"' | "'" | undefined;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]!;
    if (!inTag) {
      if (character !== "<") {
        output += character;
        continue;
      }
      inTag = true;
      if (/^<br(?:\s|\/|>)/iu.test(value.slice(index, index + 5))) {
        output += " ";
      }
      continue;
    }
    if (quote) {
      if (character === quote) quote = undefined;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
    } else if (character === ">") {
      inTag = false;
    }
  }
  return output;
}

function decodeHtml(value: string): string {
  return value
    .replaceAll("&quot;", '"')
    .replaceAll("&#34;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&apos;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function decodeShiftJis(value: ArrayBuffer | Uint8Array): string {
  return new TextDecoder("shift-jis").decode(value);
}

function titleText(html: string): string | undefined {
  return html
    .match(/<title>(.*?)<\/title>/isu)?.[1]
    ?.replace(/\s+/gu, " ")
    .trim();
}

function shortDate(value: string): string | undefined {
  const match = value.match(/^(\d{2})\/(\d{2})\/(\d{2})$/u);
  return match ? `20${match[1]}-${match[2]}-${match[3]}` : undefined;
}

function setParams(url: URL, values: Record<string, string>): void {
  for (const [key, value] of Object.entries(values)) {
    url.searchParams.set(key, value);
  }
}

function defaultCookiePath(pathname: string): string {
  if (!pathname.startsWith("/") || pathname === "/") return "/";
  const lastSlash = pathname.lastIndexOf("/");
  return lastSlash <= 0 ? "/" : pathname.slice(0, lastSlash);
}

function fixedAscii(value: string, width: number): string {
  if (!/^[\x20-\x7e]*$/u.test(value)) {
    throw new Error("SBI MTS fixed field must contain ASCII only");
  }
  return value.slice(0, width).padEnd(width, " ");
}

function requiredHttpsBase(value: string, label: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:") throw new Error(`${label} must use HTTPS`);
  return url.toString();
}

function parseJsonObject(text: string, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${label} returned invalid JSON`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label} returned non-object JSON`);
  }
  return parsed as Record<string, unknown>;
}
