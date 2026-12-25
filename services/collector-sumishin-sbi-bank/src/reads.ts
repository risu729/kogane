// What the browser may send to the bank once it is signed in. The bank lets a
// passkey session make transactions without a further check, so the limit to
// reading is made here.

const SITE = "https://www.netbk.co.jp";
const PAGES = "/contents/pages/";
export const BALANCE = SITE + PAGES + "wpl020101A/i020101CT/DI02010105";
export const STATEMENT = SITE + PAGES + "wpl020201/i020201CT/DI02020100";
export const POINTS = SITE + PAGES + "wpl021103/i021103CT/DI02110300?CallerScreen=2";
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

/** The script the bank checks its visitors with, and what that script sends. */
const VISITOR_CHECK = "/iyc0uk/";

/**
 * What happens to a request after the sign-in:
 * - `send`: it leaves the browser.
 * - `stop`: it fails in the page.
 * - `answer`: it does not leave, and the page gets an empty answer (204). The
 *   pages report their opening and every error to the bank's older gateway
 *   under `/wpl/`, which answers 204 too. A report that fails is itself an
 *   error to report, so stopping it would repeat without end.
 */
export function afterSignIn(
  method: string,
  address: string,
  document: boolean,
): "send" | "stop" | "answer" {
  if (!URL.canParse(address)) return "stop";
  const url = new URL(address);
  const place = url.origin + url.pathname;
  if (document) return method === "GET" && DOCUMENTS.has(place) ? "send" : "stop";
  // Another site can't act for the member at the bank.
  if (!/(?:^|\.)netbk\.co\.jp\.?$/u.test(url.hostname)) return "send";
  if (url.origin === SITE) {
    // The signs could spell the gateway's path in another way.
    if (/[%;]|\/\/|^\/wpl(?:\/|$)/iu.test(url.pathname)) return "answer";
    const file = method === "GET" && url.pathname.startsWith("/contents/");
    return file || url.pathname.startsWith(VISITOR_CHECK) ? "send" : "stop";
  }
  // Another host asks first whether it may be asked.
  return DATA.has(place) && (method === "OPTIONS" || method === DATA.get(place)) ? "send" : "stop";
}
