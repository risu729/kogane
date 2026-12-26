// What the browser may send to the bank once the passkey's signature exists. The
// bank lets a passkey session make transactions without a further check, so the
// limit to reading is made here.

const SITE = "https://www.netbk.co.jp";
const PAGES = "/contents/pages/";
export const BALANCE = SITE + PAGES + "wpl020101A/i020101CT/DI02010105";
export const STATEMENT = SITE + PAGES + "wpl020201/i020201CT/DI02020100";
export const POINTS = SITE + PAGES + "wpl021103/i021103CT/DI02110300?CallerScreen=2";
const HOME = SITE + PAGES + "wpl010002/i010002CT/DI01000200";
/** The host the pages load their data from. */
export const API = "https://api.www.netbk.co.jp/web/";
/** The one address that takes the passkey's signature. */
export const SIGNATURE = "https://api.www.netbk.co.jp/wg/v1/auth/login/fido2/start";

/** The three pages, the point page under both its addresses. */
const DOCUMENTS = new Set([
  BALANCE,
  STATEMENT,
  POINTS.split("?")[0],
  SITE + PAGES + "wpl021103B/i021103CT/DI02110310",
]);

/** The data requests those pages make when they open or show another month. */
const DATA = new Map([
  [API + "wpl020101A/v1/doInit", "GET"],
  [API + "wpl020201/v2/doInit", "GET"],
  [API + "wpl020201/v1/doShowMonthlyChart", "GET"],
  [API + "wpl020201/v1/doMonthlyShow", "GET"],
  [API + "wpl021103/v1/doShow", "POST"],
]);

/** What the login page sends from the signature until the home page opens, the
 * owner's check by phone included. Recorded in six sign-ins on 2026-12-25 and 26. */
const SIGN_IN = new Map([
  [SIGNATURE, "POST"],
  ["https://authz.netbk.co.jp/api/connect/v1/authz", "GET"],
  ["https://authn.www.netbk.co.jp/auth/v1/request/authentication", "GET"],
  ["https://authn.www.netbk.co.jp/auth/v2/notify/authenticationResult", "POST"],
  ["https://authz.netbk.co.jp/api/cn10_web/v1/callback", "GET"],
  ["https://api.www.netbk.co.jp/wg/v1/auth/login/authcode/callback", "GET"],
  // Only when the bank wants the check.
  [API + "login/v1/doTelCertification", "POST"],
  [API + "auth/callback", "GET"],
]);

/** The script the bank checks its visitors with, and what that script sends. */
const VISITOR_CHECK = "/iyc0uk/";

/**
 * What happens to a request once the signature exists. `signingIn`: the home
 * page has not been seen yet, so the rest of the sign-in may leave too.
 * - `send`: it leaves the browser.
 * - `stop`: it fails in the page.
 * - `answer`: it does not leave, and the page gets an empty answer (204). The
 *   pages report their opening and every error to the bank's older gateway
 *   under `/wpl/`, which answers 204 too. A report that fails is itself an
 *   error to report, so stopping it would repeat without end.
 */
export function afterSignature(
  method: string,
  address: string,
  document: boolean,
  signingIn: boolean,
): "send" | "stop" | "answer" {
  if (!URL.canParse(address)) return "stop";
  const url = new URL(address);
  const place = url.origin + url.pathname;
  if (document) {
    const opens = DOCUMENTS.has(place) || (signingIn && place === HOME);
    return method === "GET" && opens ? "send" : "stop";
  }
  // Another site can't act for the member at the bank.
  if (!/(?:^|\.)netbk\.co\.jp\.?$/u.test(url.hostname)) return "send";
  if (url.origin === SITE) {
    // The signs could spell the gateway's path in another way.
    if (/[%;]|\/\/|^\/wpl(?:\/|$)/iu.test(url.pathname)) return "answer";
    const file = method === "GET" && url.pathname.startsWith("/contents/");
    return file || url.pathname.startsWith(VISITOR_CHECK) ? "send" : "stop";
  }
  // Another host asks first whether it may be asked.
  const wanted = DATA.get(place) ?? (signingIn ? SIGN_IN.get(place) : undefined);
  return wanted && (method === "OPTIONS" || method === wanted) ? "send" : "stop";
}
