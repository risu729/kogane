import type { ReadRange } from "../../../packages/collection/src/read-range";
import {
  logEvent,
  MoneyForwardHttpError,
  MoneyForwardProtocolError,
  type Stage,
} from "./diagnostics";
import { isLedgerlessDetail } from "./account-identity";
import { CookieJar } from "./cookies";
import { refreshLinks, type LinkRefreshResult } from "./link-refresh";
import type { MoneyForwardCredential, RawArtifact } from "./types";
import { createAssertion } from "./webauthn";

const ID_ORIGIN = "https://id.moneyforward.com";
const ME_ORIGIN = "https://moneyforward.com";
const ACCOUNT_ORIGIN = "https://account.moneyforward.com";
const ALLOWED_HOSTS = new Set([
  "id.moneyforward.com",
  "moneyforward.com",
  "account.moneyforward.com",
  "api.account.moneyforward.com",
]);
type Fetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
const BROWSER_HEADERS = {
  "accept-language": "ja,en-US;q=0.9,en;q=0.8",
  "cache-control": "no-cache",
  pragma: "no-cache",
  "user-agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
    "(KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36",
} as const;

export interface MoneyForwardCollection {
  artifacts: RawArtifact[];
  accountDetailCount: number;
  monthlyFragmentCount: number;
  /** Below `accountDetailCount` when an account's history could not be read. */
  assetHistoryCount: number;
  /** 0 when the list of every link could not be read, 2 when a link was pressed and it was read again. */
  linkListCount: number;
}

/**
 * How many calendar months, the current JST month included, each account is asked
 * for. The current month and the two before it are the ones seen to change (ADR 0158).
 */
const MONTH_WINDOW: Record<ReadRange, number> = { all: 12, recent: 3 };

/** How long one asset history may take, its body included, before the run goes on without it. */
const ASSET_HISTORY_TIMEOUT_MS = 30_000;

export async function collectMoneyForward(options: {
  credential: MoneyForwardCredential;
  fetcher?: Fetcher;
  onStage?: (stage: Stage) => void;
  /**
   * The run's start instant. The month window is computed from it once, so
   * every account is asked for the same months even when the run crosses a
   * JST month boundary. Without it, the clock is read once here.
   */
  startedAt?: Date;
  /** Which months to ask for; every one the window holds unless `recent`. */
  range?: ReadRange;
  /** Shortened in tests. */
  assetHistoryTimeoutMs?: number;
  /** Records the login just before the passkey assertion is submitted (ADR 0140); never throws. */
  beforeLogin?: () => Promise<void>;
  /** Presses MoneyForward's 更新 before the pages are read; absent, nothing is pressed. */
  linkRefresh?: {
    /** Records what the press will cause, before it is sent; never throws. */
    beforePress: (institution: string) => Promise<void>;
    onResult: (result: LinkRefreshResult) => void;
    /** The refresh stopped, or the index could not be read after it; the collection goes on. */
    onFailure: (error: unknown) => void;
    /** A link id that the caller's log must not show. */
    secret?: (id: string) => void;
    sleep?: (ms: number) => Promise<void>;
  };
}): Promise<MoneyForwardCollection> {
  const months = recentMonths(
    options.startedAt ?? new Date(),
    MONTH_WINDOW[options.range ?? "all"],
  );
  const fetcher = options.fetcher ?? ((input, init) => fetch(input, init));
  let cookies = new CookieJar();
  const onStage = (stage: Stage) => {
    try {
      options.onStage?.(stage);
    } catch {
      /* Diagnostics are best effort. */
    }
  };
  onStage("login-entry");
  const signIn = await followGetRedirects(new URL("/sign_in", ID_ORIGIN), cookies, fetcher);
  if (signIn.url.hostname !== "id.moneyforward.com" || signIn.response.status !== 200) {
    throw new MoneyForwardProtocolError("unexpected-redirect", signIn.response.status);
  }
  const signInHtml = await signIn.response.text();
  const csrf = extractCsrfToken(signInHtml);
  onStage("passkey-options");
  const requestOptionsResponse = await fetchWithCookies(
    new URL("/webauthn/assertion/options", ID_ORIGIN),
    {
      method: "POST",
      headers: {
        ...BROWSER_HEADERS,
        accept: "application/json, text/plain, */*",
        "content-type": "application/json",
        origin: ID_ORIGIN,
        referer: signIn.url.toString(),
        "x-csrf-token": csrf,
      },
      body: JSON.stringify({
        userIdentifier: {},
        authenticationContext: "sign_in",
      }),
    },
    cookies,
    fetcher,
  );
  if (!requestOptionsResponse.ok) {
    throw new MoneyForwardHttpError(requestOptionsResponse.status);
  }
  const requestOptions = objectValue(
    await requestOptionsResponse.json(),
    "Money Forward passkey options",
  );
  const challenge = requiredString(requestOptions["challenge"], "passkey challenge");
  const rpId = optionalString(requestOptions["rpId"]);
  onStage("passkey-sign");
  const assertion = await createAssertion(options.credential, {
    challenge,
    ...(rpId ? { rpId } : {}),
  });
  onStage("passkey-assert");
  await options.beforeLogin?.();
  const assertionResponse = await fetchWithCookies(
    new URL("/webauthn/assertion", ID_ORIGIN),
    {
      method: "POST",
      headers: {
        ...BROWSER_HEADERS,
        accept: "application/json, text/plain, */*",
        "content-type": "application/json",
        origin: ID_ORIGIN,
        referer: signIn.url.toString(),
        "x-csrf-token": csrf,
      },
      body: JSON.stringify({
        authenticatorResponse: assertion,
        authenticationContext: "sign_in",
        returnUrl: "",
      }),
    },
    cookies,
    fetcher,
  );
  if (!assertionResponse.ok) {
    throw new MoneyForwardHttpError(assertionResponse.status);
  }
  const assertionResult = objectValue(
    await assertionResponse.json(),
    "Money Forward assertion result",
  );
  const redirectPath = requiredString(assertionResult["redirectPath"], "assertion redirect path");
  onStage("auth-redirect");
  const postAssertion = await followGetRedirects(
    checkedUrl(redirectPath, ID_ORIGIN),
    cookies,
    fetcher,
  );
  if (
    postAssertion.url.hostname !== "id.moneyforward.com" ||
    postAssertion.url.pathname !== "/me" ||
    postAssertion.response.status !== 200
  ) {
    throw new MoneyForwardProtocolError("unexpected-redirect", postAssertion.response.status);
  }
  onStage("accounts-index");
  let accounts = await followGetRedirects(new URL("/accounts", ME_ORIGIN), cookies, fetcher);
  onStage("account-selector");
  accounts = await selectActiveAccount(accounts, cookies, fetcher);
  if (
    accounts.url.hostname !== "moneyforward.com" ||
    accounts.url.pathname !== "/accounts" ||
    !accounts.response.ok
  ) {
    throw new MoneyForwardProtocolError("unexpected-redirect", accounts.response.status);
  }
  onStage("accounts-index");
  let accountsHtml = await accounts.response.text();
  if (looksSignedOut(accountsHtml))
    throw new MoneyForwardProtocolError("session-not-authenticated");
  const linkLists: string[] = [];
  if (options.linkRefresh) {
    onStage("link-refresh");
    const refreshed = await runLinkRefresh(
      options.linkRefresh,
      cookies.clone(),
      fetcher,
      (json) => {
        // The first list, and the last one read while waiting for the updates.
        linkLists[Math.min(linkLists.length, 1)] = json;
      },
    );
    if (refreshed) ({ cookies, accountsHtml } = refreshed);
    onStage("accounts-index");
  }
  const detailPaths = extractAccountDetailPaths(accountsHtml);
  const artifacts: RawArtifact[] = [
    {
      dataset: "accounts-index",
      filename: "accounts.html",
      mediaType: "text/html; charset=utf-8",
      body: accountsHtml,
    },
    ...linkLists.map((json, index) => ({
      dataset: "link-list",
      filename: `link-list-${index === 0 ? "before" : "after"}.json`,
      mediaType: "application/json",
      body: json,
    })),
  ];
  let monthlyFragmentCount = 0;
  let assetHistoryCount = 0;
  for (const [index, path] of detailPaths.entries()) {
    const ordinal = String(index + 1).padStart(2, "0");
    onStage("account-detail");
    const response = await fetchWithCookies(
      new URL(path, ME_ORIGIN),
      {
        headers: {
          ...BROWSER_HEADERS,
          accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          referer: new URL("/accounts", ME_ORIGIN).toString(),
        },
      },
      cookies,
      fetcher,
    );
    if (!response.ok) {
      throw new MoneyForwardHttpError(response.status);
    }
    const detailHtml = await response.text();
    artifacts.push({
      dataset: "account-detail",
      filename: `account-detail-${ordinal}.html`,
      mediaType: "text/html; charset=utf-8",
      body: detailHtml,
    });
    // A securities account has no transactions to ask for (ADR 0027, amendment 2026-12-24).
    const context = isLedgerlessDetail(detailHtml) ? null : extractAccountContext(detailHtml);
    onStage("asset-history");
    const history = await assetHistory(
      path,
      ordinal,
      cookies,
      fetcher,
      options.assetHistoryTimeoutMs ?? ASSET_HISTORY_TIMEOUT_MS,
    );
    if (history !== null) {
      artifacts.push({
        dataset: "asset-history",
        filename: `account-${ordinal}-asset-history.js`,
        mediaType: "text/javascript; charset=utf-8",
        body: history,
      });
      assetHistoryCount += 1;
    }
    if (context === null) continue;
    for (const month of months) {
      onStage("monthly-detail");
      const fragment = await fetchWithCookies(
        new URL("/cf/fetch", ME_ORIGIN),
        {
          method: "POST",
          headers: {
            ...BROWSER_HEADERS,
            accept: "text/html, */*; q=0.01",
            "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
            origin: ME_ORIGIN,
            referer: new URL(path, ME_ORIGIN).toString(),
            "x-csrf-token": context.csrf,
            "x-requested-with": "XMLHttpRequest",
          },
          body: new URLSearchParams({
            from: `${month.year}/${month.month}/1`,
            account_id_hash: context.accountIdHash,
            service_id: context.serviceId,
          }),
        },
        cookies,
        fetcher,
      );
      if (!fragment.ok) {
        throw new MoneyForwardHttpError(fragment.status);
      }
      artifacts.push({
        dataset: "monthly-transactions",
        filename: `account-${ordinal}-month-${month.label}.html`,
        mediaType: "text/html; charset=utf-8",
        body: await fragment.text(),
      });
      monthlyFragmentCount += 1;
    }
  }
  return {
    artifacts,
    accountDetailCount: detailPaths.length,
    monthlyFragmentCount,
    assetHistoryCount,
    linkListCount: linkLists.length,
  };
}

/**
 * The script behind the 全期間 button of the detail page's 資産の時系列推移
 * chart: one total per day, which Money Forward erases when the link is
 * deleted. It is an addition to the page: without a usable answer the run goes
 * on, logs the reason and stores nothing for it.
 */
async function assetHistory(
  detailPath: string,
  ordinal: string,
  cookies: CookieJar,
  fetcher: Fetcher,
  timeoutMs: number,
): Promise<string | null> {
  const url = new URL("/update_chart/all", ME_ORIGIN);
  // The path's id is the page's `account[id_hash]` (`account-identity.ts` checks it).
  url.searchParams.set("account_id_hash", detailPath.slice("/accounts/show/".length));
  url.searchParams.set("include_lia", "true");
  url.searchParams.set("type", "account");
  const unavailable = (reasonCode: string, httpStatus?: number): null => {
    logEvent({
      event: "moneyforward-asset-history-unavailable",
      source: "moneyforward-me",
      account: ordinal,
      reasonCode,
      ...(httpStatus === undefined ? {} : { httpStatus }),
    });
    return null;
  };
  try {
    const response = await fetchWithCookies(
      url,
      {
        headers: {
          ...BROWSER_HEADERS,
          accept: "text/javascript, application/javascript, */*; q=0.01",
          referer: new URL(detailPath, ME_ORIGIN).toString(),
          "x-requested-with": "XMLHttpRequest",
        },
        signal: AbortSignal.timeout(timeoutMs),
      },
      cookies,
      fetcher,
      "when-ok",
    );
    if (!response.ok) return unavailable("http-status", response.status);
    const body = await response.text();
    // The days of the chart's axis; an error page or a chart without days has none.
    if (!/categoriesData\s*=\s*\[\s*'\d{4}-\d{2}-\d{2}'/u.test(body)) {
      return unavailable("unexpected-body", response.status);
    }
    return body;
  } catch {
    return unavailable("request-failed");
  }
}

/** One request of the refresh, its body included. */
const REFRESH_REQUEST_TIMEOUT_MS = 20_000;
/** The whole refresh, its sign-in and the second index included; the waits end at five minutes. */
const REFRESH_TIMEOUT_MS = 6 * 60 * 1000;

/**
 * The index read again after the refresh, with the session as the refresh left
 * it. Null when either did not work: the collection then goes on with the index
 * and the session it had before, so `cookies` must be a copy.
 */
async function runLinkRefresh(
  refresh: NonNullable<Parameters<typeof collectMoneyForward>[0]["linkRefresh"]>,
  cookies: CookieJar,
  fetcher: Fetcher,
  onList: (json: string) => void,
): Promise<{ cookies: CookieJar; accountsHtml: string } | null> {
  const whole = AbortSignal.timeout(REFRESH_TIMEOUT_MS);
  const bounded: Fetcher = (input, init) =>
    fetcher(input, {
      ...init,
      signal: AbortSignal.any([whole, AbortSignal.timeout(REFRESH_REQUEST_TIMEOUT_MS)]),
    });
  try {
    const result = await refreshLinks({
      open: async (url) =>
        selectActiveAccount(await followGetRedirects(url, cookies, bounded), cookies, bounded),
      send: (url, init) => {
        const headers = new Headers({ ...BROWSER_HEADERS, origin: ACCOUNT_ORIGIN });
        new Headers(init.headers).forEach((value, name) => headers.set(name, value));
        headers.set("referer", `${ACCOUNT_ORIGIN}/`);
        return fetchWithCookies(url, { ...init, headers }, cookies, bounded);
      },
      onList,
      beforePress: refresh.beforePress,
      secret: refresh.secret ?? (() => {}),
      sleep: refresh.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
      now: () => Date.now(),
    });
    refresh.onResult(result);
    const { url, response } = await followGetRedirects(
      new URL("/accounts", ME_ORIGIN),
      cookies,
      bounded,
    );
    if (url.hostname !== "moneyforward.com" || url.pathname !== "/accounts" || !response.ok)
      throw new MoneyForwardProtocolError("unexpected-redirect", response.status);
    const accountsHtml = await response.text();
    if (looksSignedOut(accountsHtml))
      throw new MoneyForwardProtocolError("session-not-authenticated");
    return { cookies, accountsHtml };
  } catch (error) {
    refresh.onFailure(error);
    return null;
  }
}

async function selectActiveAccount(
  current: { url: URL; response: Response },
  cookies: CookieJar,
  fetcher: Fetcher,
): Promise<{ url: URL; response: Response }> {
  if (
    current.url.hostname !== "id.moneyforward.com" ||
    current.url.pathname !== "/account_selector" ||
    current.response.status !== 200
  ) {
    return current;
  }
  const html = await current.response.text();
  const match = html.match(/(?:window\.)?gon\.accounts=(\[[\s\S]*?\]);gon\./u);
  if (!match?.[1]) throw new MoneyForwardProtocolError("invalid-response");
  const value: unknown = JSON.parse(match[1]);
  if (!Array.isArray(value)) throw new MoneyForwardProtocolError("invalid-response");
  const active = value
    .map((entry) => objectValue(entry, "Money Forward account selector entry"))
    .find((entry) => entry["active"] === true);
  if (!active) throw new MoneyForwardProtocolError("invalid-response");
  const formAction = requiredString(active["formAction"], "account selector form action");
  return followGetRedirects(checkedUrl(formAction, ID_ORIGIN), cookies, fetcher);
}

export function extractAccountDetailPaths(html: string): string[] {
  const paths = new Set<string>();
  for (const match of html.matchAll(/href=["'](\/accounts\/show\/[A-Za-z0-9_-]+)(?:[?"'#])/giu)) {
    const path = match[1];
    if (path) paths.add(path);
  }
  return [...paths].sort();
}

export function extractAccountContext(html: string): {
  accountIdHash: string;
  serviceId: string;
  csrf: string;
} {
  return {
    accountIdHash: extractInputValue(html, "account[id_hash]"),
    serviceId: extractInputValue(html, "service[id]"),
    csrf: extractCsrfToken(html),
  };
}

export function recentMonths(
  now: Date,
  count: number,
): Array<{
  year: number;
  month: number;
  label: string;
}> {
  const tokyoNow = new Date(now.getTime() + 9 * 60 * 60 * 1_000);
  const result = [];
  for (let offset = 0; offset < count; offset += 1) {
    const date = new Date(Date.UTC(tokyoNow.getUTCFullYear(), tokyoNow.getUTCMonth() - offset, 1));
    const year = date.getUTCFullYear();
    const month = date.getUTCMonth() + 1;
    result.push({ year, month, label: `${year}-${String(month).padStart(2, "0")}` });
  }
  return result;
}

async function followGetRedirects(
  initialUrl: URL,
  cookies: CookieJar,
  fetcher: Fetcher,
): Promise<{ url: URL; response: Response }> {
  let url = checkedUrl(initialUrl.toString(), initialUrl.origin);
  for (let index = 0; index < 12; index += 1) {
    const response = await fetchWithCookies(
      url,
      {
        headers: {
          ...BROWSER_HEADERS,
          accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "upgrade-insecure-requests": "1",
        },
      },
      cookies,
      fetcher,
    );
    if (![301, 302, 303, 307, 308].includes(response.status)) {
      return { url, response };
    }
    const location = response.headers.get("location");
    if (!location) throw new MoneyForwardProtocolError("missing-location");
    const next = checkedUrl(location, url.toString());
    url = next;
  }
  throw new MoneyForwardProtocolError("redirect-limit");
}

async function fetchWithCookies(
  url: URL,
  init: RequestInit,
  cookies: CookieJar,
  fetcher: Fetcher,
  /** `when-ok` keeps a refused answer from ending the session the other requests use. */
  absorb: "always" | "when-ok" = "always",
): Promise<Response> {
  if (!ALLOWED_HOSTS.has(url.hostname) || url.protocol !== "https:") {
    throw new MoneyForwardProtocolError("unexpected-redirect");
  }
  const headers = new Headers(init.headers);
  const cookie = cookies.header(url);
  if (cookie) headers.set("cookie", cookie);
  const response = await fetcher(url, { ...init, headers, redirect: "manual" });
  if (absorb === "always" || response.ok) cookies.absorb(url, response);
  return response;
}

function checkedUrl(value: string, base: string): URL {
  const url = new URL(value, base);
  if (url.protocol !== "https:" || !ALLOWED_HOSTS.has(url.hostname)) {
    throw new MoneyForwardProtocolError("unexpected-redirect");
  }
  return url;
}

function extractCsrfToken(html: string): string {
  const match =
    html.match(/<meta[^>]+name=["']csrf-token["'][^>]+content=["']([^"']+)["']/iu) ??
    html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']csrf-token["']/iu);
  if (!match?.[1]) throw new MoneyForwardProtocolError("missing-csrf");
  return htmlDecode(match[1]);
}

function extractInputValue(html: string, name: string): string {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const patterns = [
    new RegExp(`<input[^>]+name=["']${escaped}["'][^>]+value=["']([^"']+)["']`, "iu"),
    new RegExp(`<input[^>]+value=["']([^"']+)["'][^>]+name=["']${escaped}["']`, "iu"),
  ];
  for (const pattern of patterns) {
    const match = html.match(pattern);
    if (match?.[1]) return htmlDecode(match[1]);
  }
  throw new MoneyForwardProtocolError("missing-account-context");
}

function looksSignedOut(html: string): boolean {
  return /id\.moneyforward\.com\/sign_in/iu.test(html) && !/\/sign_out/iu.test(html);
}

function htmlDecode(value: string): string {
  return value.replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&amp;", "&");
}

function objectValue(value: unknown, _name: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new MoneyForwardProtocolError("invalid-response");
  }
  return value as Record<string, unknown>;
}

function requiredString(value: unknown, _name: string): string {
  if (typeof value !== "string" || value.length === 0)
    throw new MoneyForwardProtocolError("invalid-response");
  return value;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
