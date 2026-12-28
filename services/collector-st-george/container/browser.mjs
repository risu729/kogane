import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { startConnectRelay } from "./connect-relay.mjs";
import { INTERNAL_RELAY_HOST, validRelayAccess } from "./relay-access.mjs";
import { observeChildProcess } from "./child-lifecycle.mjs";
import { createTrace, observePage, readPageContext } from "./collector-trace.mjs";
import { guardSingleSubmit } from "./single-submit.mjs";
import { openFurtherPages } from "./further-pages.mjs";
import { createStructureReader, lineOf, stepLine } from "./structure.mjs";

/** This collector's own Worker: its public relay, and the only host a relay check opens. */
const OWN_HOST = "kogane-st-george-collector.takuanimal.workers.dev";
const ORIGIN = "https://ibanking.stgeorge.com.au";
const LOGIN = ORIGIN + "/ibank/loginPage.action";
const LOGIN_POST = ORIGIN + "/ibank/logonActionSimple.action";
const PORTFOLIO = ORIGIN + "/ibank/viewAccountPortfolio.html";
const MAX_ACCOUNTS = 20;
const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;
// With the minute between two heartbeats, below the five minutes of silence
// after which the operator may free the lease (ADR 0085).
const RUN_TIMEOUT_MS = 230_000;
// Further pages end this long after the run's start, well before its deadline,
// so that looking at them can never cost the accounts already read.
const FURTHER_PAGES_UNTIL_MS = 215_000;
const PROXY_HOSTS = new Set([
  "ibanking.stgeorge.com.au",
  "www.stgeorge.com.au",
  "webapps.stgeorge.com.au",
  "digital-api.stgeorge.com.au",
]);
const FAILURE_CODES = new Set([
  "invalid-request",
  "runtime-unavailable",
  "runtime-failed",
  "deadline-exceeded",
  "bank-request-error",
  "authentication-challenge",
  "http-denied",
  "unexpected-route",
  "login-layout-unknown",
  "login-rejected",
  "session-expired",
  "navigation-failed",
  "snapshot-shape",
  "account-limit",
  "snapshot-limit",
  "download-blocked",
]);
export class CollectionError extends Error {
  constructor(code) {
    super(FAILURE_CODES.has(code) ? code : "runtime-failed");
  }
}
const fail = (code) => {
  throw new CollectionError(code);
};
// Errors a traced wait already wrote, so the run's catch-all writes them once.
const tracedErrors = new WeakSet();
export function publicFailure(error, diagnostic) {
  return {
    status: "failed",
    reason:
      error instanceof CollectionError && FAILURE_CODES.has(error.message)
        ? error.message
        : "runtime-failed",
    ...(diagnostic ? { diagnostic } : {}),
  };
}
export const MAX_NOTICES = 4;
export const MAX_NOTICE_CHARS = 160;
// The bank's own visible notice, as a person would read it on screen, kept so a
// failed run can say what the bank showed. Digit runs (account, card, customer
// or phone numbers) and anything shaped like an email address are replaced, and
// each notice is bounded. The Worker applies the same rule again.
export function redactNotice(text) {
  if (typeof text !== "string") return "";
  return text
    .replace(/[\p{Cc}\p{Cf}]+/gu, " ")
    .replace(/\S*@\S*/gu, "[email]")
    .replace(/\p{N}(?:[\s./-]*\p{N})+/gu, "#")
    .replace(/\p{N}/gu, "#")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, MAX_NOTICE_CHARS);
}
export function redactNotices(values) {
  if (!Array.isArray(values)) return [];
  const notices = [];
  for (const value of values) {
    const notice = redactNotice(value);
    if (notice && !notices.includes(notice)) notices.push(notice);
    if (notices.length === MAX_NOTICES) break;
  }
  return notices;
}
const RUNTIME_STAGES = new Set([
  "request-validation",
  "profile-create",
  "relay-start",
  "display-start",
  "browser-start",
  "browser-ready",
  "browser-connect",
  "extractor-load",
  "login-navigate",
  "login-state",
  "login-form",
  "credential-user-id",
  "credential-security-number",
  "credential-password",
  "login-pre-submit-state",
  "login-submit",
  "login-navigation",
  "login-result-state",
  "portfolio-extract",
  "portfolio-result-state",
  "portfolio-validate",
  "account-validate",
  "account-navigate",
  "account-state",
  "account-extract",
  "account-result-state",
  "snapshot-validate",
]);
const RUNTIME_REFUSALS = new Set([
  "response-inspection",
  "route-other-origin",
  "route-userinfo",
  "route-fragment",
  "route-path",
  "route-invalid",
  "route-login-post",
  "route-changed",
  "result-route-not-portfolio",
  "portfolio-marker-missing",
]);
const RUNTIME_ERROR_TYPES = new Set([
  "Error",
  "TypeError",
  "SyntaxError",
  "RangeError",
  "TimeoutError",
  "AbortError",
  "DOMException",
]);
// Mirror collector-diagnostics' closed-label policy in this standalone Node
// container. No exception message, stack, URL or credential is read. The only
// page text kept is the bank's visible notice on a failed run (readNotices),
// redacted by redactNotice.
export function createRuntimeDiagnostics({
  emit = (value) => console.error(value),
  now = Date.now,
} = {}) {
  const startedAt = now();
  let stage = "request-validation";
  let emitted = false;
  let loginPostCount = 0;
  let refusal = "unknown";
  let notices = [];
  return {
    stage(value) {
      stage = RUNTIME_STAGES.has(value) ? value : "unknown";
    },
    refusal(value) {
      refusal = RUNTIME_REFUSALS.has(value) ? value : "unknown";
    },
    notices(values) {
      try {
        notices = redactNotices(values);
      } catch {
        notices = [];
      }
    },
    loginPost() {
      // Two represents two or more browser-issued login requests. Observing a
      // request does not establish that the bank received or accepted it.
      loginPostCount = Math.min(2, loginPostCount + 1);
    },
    // Returns the closed labels and redacted notices for the failed run's
    // manifest; the log line keeps only the labels and the notice count.
    failure(error) {
      if (emitted) return undefined;
      emitted = true;
      try {
        let errorType = "unknown";
        try {
          if (error instanceof CollectionError) errorType = "CollectionError";
          else {
            const name = error?.name;
            if (RUNTIME_ERROR_TYPES.has(name)) errorType = name;
          }
        } catch {
          /* Throwing accessors and proxies remain unknown. */
        }
        const elapsed = now() - startedAt;
        const summary = {
          stage,
          errorType,
          refusal,
          loginPostCount,
          durationMs: Number.isSafeInteger(elapsed) && elapsed >= 0 ? elapsed : 0,
          notices,
        };
        try {
          const { notices: shown, ...labels } = summary;
          emit(
            JSON.stringify({
              event: "st-george-runtime-failure",
              ...labels,
              noticeCount: shown.length,
            }),
          );
        } catch {
          /* A failed log line still leaves the summary for the run. */
        }
        return summary;
      } catch {
        /* Diagnostics never replace the collection result or prevent cleanup. */
        return undefined;
      }
    },
  };
}
const exactKeys = (value, keys) =>
  value &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  Object.keys(value).every((key) => keys.includes(key));
/** What earlier runs stored of the eStatements (src/statements.ts); none from an older Worker. */
const validArchive = (value) =>
  value === undefined ||
  (exactKeys(value, ["stored", "missing", "walked"]) &&
    [value.stored, value.missing].every(
      (keys) =>
        Array.isArray(keys) && keys.every((key) => /^[a-f0-9]{64}\/\d{4}-\d{2}-\d{2}$/u.test(key)),
    ) &&
    exactKeys(value.walked, Object.keys(value.walked ?? {})) &&
    Object.entries(value.walked).every(
      ([key, day]) => /^[a-f0-9]{64}$/u.test(key) && /^\d{4}-\d{2}-\d{2}$/u.test(day),
    ));
export function validateRequest(value) {
  if (
    // `runId` only labels trace lines: a malformed one is "unknown" there
    // (createTrace checks it) and never fails the run.
    !exactKeys(value, ["credential", "egress", "relayUrl", "relayToken", "runId", "archive"]) ||
    !exactKeys(value.credential, ["userId", "securityNumber", "password"]) ||
    !["direct", "tamia"].includes(value.egress) ||
    !validArchive(value.archive)
  )
    fail("invalid-request");
  for (const key of ["userId", "securityNumber", "password"]) {
    const field = value.credential[key];
    if (
      typeof field !== "string" ||
      field.length === 0 ||
      field.length > 512 ||
      /[\r\n\0]/u.test(field)
    )
      fail("invalid-request");
  }
  if (value.egress === "tamia") {
    try {
      const url = new URL(value.relayUrl);
      if (
        !validRelayAccess(value) ||
        url.hostname !== (url.protocol === "wss:" ? OWN_HOST : INTERNAL_RELAY_HOST) ||
        url.username ||
        url.password ||
        url.hash ||
        url.port ||
        url.pathname !== "/tcp" ||
        url.searchParams.size > 1 ||
        [...url.searchParams.keys()].some((key) => key !== "runId") ||
        (url.searchParams.has("runId") &&
          !/^[0-9a-f-]{36}$/iu.test(url.searchParams.get("runId"))) ||
        value.relayToken?.length > 4096 ||
        /[\r\n\0]/u.test(value.relayToken ?? "")
      )
        fail("invalid-request");
    } catch {
      fail("invalid-request");
    }
  } else if (value.relayUrl !== undefined || value.relayToken !== undefined)
    fail("invalid-request");
  return value;
}

function inspectRoute(raw) {
  const rejected = (refusal) => ({ route: "unknown", refusal });
  try {
    const url = new URL(raw);
    if (url.origin !== ORIGIN) return rejected("route-other-origin");
    if (url.username || url.password) return rejected("route-userinfo");
    if (url.hash) return rejected("route-fragment");
    if (url.pathname === "/ibank/loginPage.action") return { route: "login" };
    if (url.pathname === "/ibank/viewAccountPortfolio.html") return { route: "portfolio" };
    if (url.pathname === "/ibank/accountDetails.action") return { route: "transactions" };
    // Recognize the existing form destination for diagnostics only. It remains
    // an unsupported landing/read route and is never added to the allowlist.
    if (url.pathname === "/ibank/logonActionSimple.action") return rejected("route-login-post");
    return rejected("route-path");
  } catch {
    return rejected("route-invalid");
  }
}
function routeOf(raw) {
  return inspectRoute(raw).route;
}

// Runs in the page, returning fixed labels/booleans only. No body or value leaves it.
export function readState() {
  const visible = (node) => node.getClientRects().length > 0;
  const has = (selector) => [...document.querySelectorAll(selector)].some(visible);
  const notices = [...document.querySelectorAll("h1,h2,[role=alert],.error")]
    .filter(visible)
    .map((node) => node.textContent ?? "")
    .join(" ");
  let reason = null;
  if (/request\s+error/iu.test(notices)) reason = "bank-request-error";
  else if (
    /captcha|verify your identity|unusual (?:activity|location)|account locked|secure code|one.time (?:code|password)|approve.*(?:app|device)/iu.test(
      notices,
    ) ||
    has(
      'iframe[src*="recaptcha"],iframe[src*="hcaptcha"],[id*="captcha"],input[autocomplete="one-time-code"]',
    )
  )
    reason = "authentication-challenge";
  else if (/access denied/iu.test(notices)) reason = "http-denied";
  else if (/session (?:has )?expired|session invalid|logged out|signed out/iu.test(notices))
    reason = "session-expired";
  return {
    reason,
    login:
      has('input[name="userId"]') &&
      has('input[name="securityNumber"]') &&
      has('input[name="password"]'),
    portfolio: has("#acctSummaryList > li"),
  };
}

// Runs in the page on a failed run only: the visible text of alerts, then
// headings, bounded before it leaves the page; redactNotices applies outside.
// The page itself is checked here, so a navigation between the caller's URL
// check and this read cannot hand over another page. Only the login page is
// read once a login was submitted: any later page may greet the customer by
// name. Before a submit nobody is logged in, so any page of the bank is read.
export function readNotices(loginSubmitted) {
  if (location.origin !== "https://ibanking.stgeorge.com.au") return [];
  if (loginSubmitted !== false && location.pathname !== "/ibank/loginPage.action") return [];
  const visible = (node) => node.getClientRects().length > 0;
  const nodes = [
    ...document.querySelectorAll("[role=alert],.error"),
    ...document.querySelectorAll("h1,h2"),
  ];
  return nodes
    .filter((node, index) => nodes.indexOf(node) === index && visible(node))
    .slice(0, 8)
    .map((node) => (node.textContent ?? "").slice(0, 400));
}

// Check the observed form destination and control ownership before filling any
// credential. A familiar-looking input on a different form is not sufficient.
export function hasExpectedLoginForm() {
  const form = document.querySelector("#logonAction");
  if (!(form instanceof HTMLFormElement) || form.method.toLowerCase() !== "post") return false;
  const action = new URL(form.action, location.href);
  if (action.href !== "https://ibanking.stgeorge.com.au/ibank/logonActionSimple.action")
    return false;
  return [
    ["#access-number", "userId"],
    ["#securityNumber", "securityNumber"],
    ["#internet-password", "password"],
    ["#logonButton", "Login"],
  ].every(([selector, name]) => {
    const control = document.querySelector(selector);
    return control?.form === form && control.name === name;
  });
}

// A page.route guard misses server redirect hops. Fetch pauses every main-frame
// Document GET before sending it, including those hops; auth itself is not replayed.
async function navigateReadOnly(page, url) {
  if (routeOf(url) === "unknown") fail("unexpected-route");
  const session = await page.context().newCDPSession(page);
  const pending = [];
  let guardFailed = false;
  try {
    const { frameTree } = await session.send("Page.getFrameTree");
    session.on("Fetch.requestPaused", (event) => {
      const blocked =
        event.frameId === frameTree.frame.id &&
        (event.request.method !== "GET" || routeOf(event.request.url) === "unknown");
      pending.push(
        session
          .send(
            blocked ? "Fetch.failRequest" : "Fetch.continueRequest",
            blocked
              ? { requestId: event.requestId, errorReason: "BlockedByClient" }
              : { requestId: event.requestId },
          )
          .catch(() => {
            guardFailed = true;
          }),
      );
    });
    await session.send("Fetch.enable", {
      patterns: [{ resourceType: "Document", requestStage: "Request" }],
    });
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await Promise.all(pending);
    if (guardFailed) fail("navigation-failed");
  } finally {
    await Promise.allSettled(pending);
    await session.send("Fetch.disable").catch(() => {});
    await session.detach().catch(() => {});
  }
}

export async function collectFromPage(
  page,
  credential,
  extractors,
  stage = () => {},
  onLoginPost = () => {},
  onRefusal = () => {},
  onNotices = () => {},
  trace = undefined,
  onStructure = async () => {},
  onCollected = async () => undefined,
  onTermDeposit = () => {},
) {
  // Named waits write `collector-trace` lines with the page they ended on
  // (ADR 0135); without a trace they run as before.
  const wait = (name, action) =>
    trace
      ? trace
          .op(name, action, { kind: "wait", page: () => readPageContext(page) })
          .catch((error) => {
            if (error !== null && typeof error === "object") tracedErrors.add(error);
            throw error;
          })
      : action();
  // Only the bank's own hosts: a relay refuses any other, and each refusal
  // would be a failed line.
  if (trace) observePage(page, trace, { hosts: PROXY_HOSTS });
  let stopReason = null;
  let loginSubmitted = false;
  const rejectRoute = (refusal) => {
    try {
      onRefusal(refusal);
    } catch {
      /* Diagnostics cannot replace the existing refusal or prevent cleanup. */
    }
    fail("unexpected-route");
  };
  const request = (event) => {
    if (event.method() === "POST" && event.url() === LOGIN_POST) {
      loginSubmitted = true;
      onLoginPost();
    }
  };
  const response = (event) => {
    try {
      if ([401, 403, 429].includes(event.status()) && new URL(event.url()).origin === ORIGIN)
        stopReason ??= "http-denied";
    } catch {
      stopReason ??= "unexpected-route";
    }
  };
  const download = (event) => {
    stopReason ??= "download-blocked";
    void event.cancel().catch(() => {});
  };
  page.on("response", response);
  page.on("download", download);
  page.on("request", request);
  const check = async () => {
    if (stopReason === "unexpected-route") rejectRoute("response-inspection");
    if (stopReason) fail(stopReason);
    const before = inspectRoute(page.url());
    if (before.route === "unknown") rejectRoute(before.refusal);
    const state = await page.evaluate(readState);
    if (stopReason === "unexpected-route") rejectRoute("response-inspection");
    if (stopReason) fail(stopReason);
    if (state.reason) fail(state.reason);
    if (before.route !== routeOf(page.url())) rejectRoute("route-changed");
    return { ...state, route: before.route };
  };
  try {
    page.setDefaultTimeout(10_000);
    stage("login-navigate");
    await wait("login-navigate", () => navigateReadOnly(page, LOGIN));
    stage("login-state");
    const initial = await check();
    if (initial.route !== "login" || !initial.login) fail("login-layout-unknown");
    stage("login-form");
    if (!(await page.evaluate(hasExpectedLoginForm))) fail("login-layout-unknown");
    stage("credential-user-id");
    await page.locator("#access-number").fill(credential.userId);
    stage("credential-security-number");
    await page.locator("#securityNumber").fill(credential.securityNumber);
    await page.locator("#securityNumber").press("Tab");
    stage("credential-password");
    await page.locator("#internet-password").fill(credential.password);
    await page.locator("#internet-password").press("Tab");
    stage("login-pre-submit-state");
    await check();
    // Exactly one genuine button click: blur mapping and onclick device-print
    // handlers belong to the bank. Never form.submit(), guessed POST, or retry.
    // The guard stops a bank page that reloads the login POST by itself.
    stage("login-submit");
    await guardSingleSubmit(page, LOGIN_POST, () =>
      trace?.failure("login-repeat", new Error("a repeated login POST was stopped")),
    );
    await page.locator("#logonButton").click({ timeout: 30_000 });
    if (routeOf(page.url()) === "login") {
      stage("login-navigation");
      await wait("login-navigation", () =>
        page.waitForURL((url) => url.pathname !== "/ibank/loginPage.action", {
          waitUntil: "domcontentloaded",
          timeout: 30_000,
        }),
      ).catch(async () => {
        stage("login-result-state");
        await check();
        fail("login-rejected");
      });
    }
    stage("login-result-state");
    // The known portfolio URL can commit before its account cards render.
    // Wait only for DOM readiness on that already-allowed route, checking the
    // existing refusal/challenge guards each time. Never navigate or resubmit.
    const portfolioDeadline = Date.now() + 10_000;
    await wait("portfolio-ready", async () => {
      for (;;) {
        const authenticated = await check();
        if (authenticated.login || authenticated.route === "login") fail("login-rejected");
        if (authenticated.route !== "portfolio") rejectRoute("result-route-not-portfolio");
        if (authenticated.portfolio) break;
        if (Date.now() >= portfolioDeadline) rejectRoute("portfolio-marker-missing");
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      // The first card can stand before the rest of the page has arrived, and a
      // snapshot without an account ends that account's balance.
      await page.waitForLoadState("domcontentloaded", { timeout: 30_000 });
    });
    // Before the extraction: a card it refuses is the one worth describing.
    await onStructure(page, { page: "portfolio" });
    stage("portfolio-extract");
    const {
      accounts: portfolio,
      seen: termDepositSeen,
      ...answer
    } = await wait("portfolio-extract", () => page.evaluate(extractors.extractPortfolio));
    // The answer of the term deposit usage check (ADR 0152).
    let { termDeposit } = answer;
    onTermDeposit(termDepositSeen);
    stage("portfolio-result-state");
    const portfolioState = await check();
    if (portfolioState.route !== "portfolio" || !portfolioState.portfolio) fail("unexpected-route");
    stage("portfolio-validate");
    if (!Array.isArray(portfolio) || portfolio.length === 0) fail("snapshot-shape");
    if (portfolio.length > MAX_ACCOUNTS) fail("account-limit");
    const accounts = [];
    const seen = new Set();
    const opened = [];
    for (const account of portfolio) {
      stage("account-state");
      await check();
      stage("account-validate");
      if (typeof account.accountKey !== "string" || seen.has(account.accountKey))
        fail("snapshot-shape");
      seen.add(account.accountKey);
      const details = new URL(account.detailsUrl, PORTFOLIO);
      if (
        routeOf(details.href) !== "transactions" ||
        details.searchParams.size !== 1 ||
        !/^[0-9]+$/u.test(details.searchParams.get("index") ?? "")
      )
        fail("snapshot-shape");
      stage("account-navigate");
      await wait("account-navigate", () => navigateReadOnly(page, details.href));
      stage("account-state");
      const state = await check();
      if (state.login) fail("session-expired");
      await onStructure(page, { page: "account-details", ordinal: accounts.length });
      stage("account-extract");
      const projected = await wait("account-extract", () =>
        page.evaluate(extractors.extractAccountDetails),
      );
      stage("account-result-state");
      const projectedState = await check();
      if (projectedState.login) fail("session-expired");
      if (projectedState.route !== "transactions") fail("unexpected-route");
      if (!projected || projected.accountKey !== account.accountKey) fail("snapshot-shape");
      // Listed like the others, yet its page is not like theirs.
      if (projected.historyTabs !== true && termDeposit === "unused") termDeposit = "unreadable";
      opened.push({ accountKey: account.accountKey, href: details.href });
      accounts.push({
        accountKey: account.accountKey,
        label: account.label,
        currentBalanceText: account.currentBalanceText,
        availableBalanceText: account.availableBalanceText,
        transactions: projected.transactions,
        historyState: projected.historyState,
        pendingState: projected.pendingState,
        openingBalanceText: projected.openingBalanceText,
        closingBalanceText: projected.closingBalanceText,
        // Of the history search below, or null when it gave nothing.
        historyFrom: null,
        historyTo: null,
      });
    }
    stage("snapshot-validate");
    const snapshot = {
      schema: "st-george-browser-v1",
      observedAt: new Date().toISOString(),
      currency: "AUD",
      currencyEvidence: "source-configured",
      accounts,
    };
    const fits = (value) => Buffer.byteLength(JSON.stringify(value)) <= MAX_SNAPSHOT_BYTES;
    if (!fits(snapshot)) fail("snapshot-limit");
    // Whatever happens on a further page, the accounts above are the result;
    // a history found there takes the place of the first view's rows.
    const further = await onCollected(page, opened).catch(() => undefined);
    for (const [index, account] of accounts.entries()) {
      const history = further?.histories?.[index];
      if (history?.accountKey !== account.accountKey) continue;
      accounts[index] = { ...account, ...history };
      if (!fits(snapshot)) accounts[index] = account;
    }
    return {
      status: "success",
      snapshot,
      termDeposit,
      ...(further?.statements && { statements: further.statements }),
    };
  } catch (error) {
    await keepNotices(page, onNotices, loginSubmitted);
    throw error;
  } finally {
    page.off("response", response);
    page.off("download", download);
    page.off("request", request);
  }
}

// Only on the bank's origin; after a submitted login only on the login page
// (readNotices checks the page itself again).
async function keepNotices(page, onNotices, loginSubmitted) {
  let timer;
  try {
    const url = new URL(page.url());
    if (url.origin !== ORIGIN) return;
    if (loginSubmitted && url.pathname !== "/ibank/loginPage.action") return;
    const values = await Promise.race([
      page.evaluate(readNotices, loginSubmitted),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve([]), 2_000);
      }),
    ]);
    onNotices(values);
  } catch {
    /* Notices are best effort and never replace the failure. */
  } finally {
    clearTimeout(timer);
  }
}

async function freePort() {
  const server = net.createServer();
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        typeof address === "object" && address
          ? resolve(address.port)
          : reject(new CollectionError("runtime-unavailable")),
      );
    });
  });
}
async function stopChild(child, lifecycle) {
  if (!child) return;
  lifecycle.stopping();
  if (lifecycle.isStopped()) return;
  child.kill("SIGTERM");
  for (let attempt = 0; attempt < 20 && !lifecycle.isStopped(); attempt++)
    await new Promise((resolve) => setTimeout(resolve, 100));
  if (!lifecycle.isStopped()) child.kill("SIGKILL");
}

function startDisplay() {
  return spawn("Xvfb", [":99", "-screen", "0", "1365x768x24", "-nolisten", "tcp"], {
    stdio: "ignore",
  });
}
function startChrome(profile, port, relay) {
  return spawn(
    process.env.CHROMIUM_PATH || chromium.executablePath(),
    [
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--no-first-run",
      "--no-default-browser-check",
      `--user-data-dir=${profile}`,
      `--remote-debugging-port=${port}`,
      "--remote-debugging-address=127.0.0.1",
      "--window-size=1365,768",
      ...(relay ? [`--proxy-server=http://127.0.0.1:${relay.port}`] : []),
      "about:blank",
    ],
    { env: { ...process.env, DISPLAY: ":99" }, stdio: "ignore" },
  );
}
/** Whether the browser answers within its 15 seconds; not once `expired` says so. */
async function browserReady(endpoint, lifecycle, expired = () => false) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && !expired()) {
    lifecycle.assertRunning();
    try {
      if ((await fetch(endpoint + "/json/version", { signal: AbortSignal.timeout(1000) })).ok)
        return true;
    } catch {
      /* Startup only; never retries bank requests. */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}
async function removeProfile(profile) {
  const absolute = path.resolve(profile);
  if (
    path.dirname(absolute) === path.resolve(os.tmpdir()) &&
    path.basename(absolute).startsWith("kogane-st-george-")
  )
    await rm(absolute, { recursive: true, force: true }).catch(() => {});
}

/**
 * Whether the collection's browser reaches this collector's own Worker through
 * the relay. No bank page is opened.
 */
export async function checkRelay({ relayToken, relayUrl }) {
  const startedAt = Date.now();
  const profile = await mkdtemp(path.join(os.tmpdir(), "kogane-st-george-check-"));
  let relay, display, displayLifecycle, chrome, chromeLifecycle, browser;
  try {
    relay = await startConnectRelay({ relayToken, relayUrl, allowedHosts: new Set([OWN_HOST]) });
    display = startDisplay();
    displayLifecycle = observeChildProcess(display, "xvfb", { relayUrl });
    await new Promise((resolve) => setTimeout(resolve, 300));
    displayLifecycle.assertRunning();
    const port = await freePort();
    const endpoint = `http://127.0.0.1:${port}`;
    chrome = startChrome(profile, port, relay);
    chromeLifecycle = observeChildProcess(chrome, "chrome", { relayUrl });
    if (!(await browserReady(endpoint, chromeLifecycle))) fail("runtime-unavailable");
    browser = await chromium.connectOverCDP(endpoint, { timeout: 10_000 });
    const browserMs = Date.now() - startedAt;
    const page = await browser.contexts()[0].newPage();
    const response = await page.goto(`https://${OWN_HOST}/health`, {
      waitUntil: "domcontentloaded",
      timeout: 30_000,
    });
    return {
      ok: response?.status() === 200,
      httpStatus: response?.status() ?? null,
      browserMs,
      pageMs: Date.now() - startedAt - browserMs,
    };
  } finally {
    // Each step runs whatever the one before it did; the Worker destroys the
    // container next.
    await browser?.close().catch(() => {});
    await stopChild(chrome, chromeLifecycle);
    await relay?.close().catch(() => {});
    await stopChild(display, displayLifecycle);
    await removeProfile(profile);
  }
}

/**
 * The run's `collector-trace` emitter (ADR 0135): labelled with the run id the
 * Worker sent ("unknown" when missing or malformed), with every credential and
 * the relay token registered before its first line.
 */
export function createRunTrace(options, traceOptions = {}) {
  const trace = createTrace(
    "st-george",
    typeof options.runId === "string" ? options.runId : "unknown",
    traceOptions,
  );
  for (const value of [
    options.credential.userId,
    options.credential.securityNumber,
    options.credential.password,
    options.relayToken,
  ])
    trace.secret(value);
  return trace;
}

export async function runBrowserCollection(input) {
  const diagnostic = createRuntimeDiagnostics();
  // `collector-trace` lines (ADR 0135), once the request names its run.
  let trace;
  let stageName = "request-validation";
  const stage = (value) => {
    stageName = value;
    diagnostic.stage(value);
    trace?.setStage(value);
  };
  let browser, page, chromeChild, chromeLifecycle, xvfbChild, xvfbLifecycle, relay, profile;
  let expired = false;
  const startedAt = Date.now();
  const timer = setTimeout(() => {
    expired = true;
    void browser?.close().catch(() => {});
    chromeChild?.kill("SIGTERM");
  }, RUN_TIMEOUT_MS);
  try {
    stage("request-validation");
    const options = validateRequest(input);
    trace = createRunTrace(options);
    trace.setStage(stageName);
    if (process.env.DEBUG || process.env.PWDEBUG) fail("runtime-unavailable");
    stage("profile-create");
    profile = await mkdtemp(path.join(os.tmpdir(), "kogane-st-george-"));
    if (options.egress === "tamia") {
      stage("relay-start");
      relay = await startConnectRelay({
        relayToken: options.relayToken,
        relayUrl: options.relayUrl,
        allowedHosts: PROXY_HOSTS,
      });
    }
    stage("display-start");
    xvfbChild = startDisplay();
    xvfbLifecycle = observeChildProcess(xvfbChild, "xvfb");
    await new Promise((resolve) => setTimeout(resolve, 300));
    xvfbLifecycle.assertRunning();
    const port = await freePort();
    const endpoint = `http://127.0.0.1:${port}`;
    stage("browser-start");
    chromeChild = startChrome(profile, port, relay);
    chromeLifecycle = observeChildProcess(chromeChild, "chrome");
    stage("browser-ready");
    const ready = await browserReady(endpoint, chromeLifecycle, () => expired);
    if (!ready || expired) fail(expired ? "deadline-exceeded" : "runtime-unavailable");
    stage("browser-connect");
    browser = await chromium.connectOverCDP(endpoint, { timeout: 10_000 });
    page = browser.contexts()[0]?.pages()[0];
    if (!page) fail("runtime-unavailable");
    stage("extractor-load");
    const extractors = await import("./extract.mjs");
    const run = { runId: options.runId, invocation: trace.invocation };
    const result = await collectFromPage(
      page,
      options.credential,
      extractors,
      stage,
      diagnostic.loginPost,
      diagnostic.refusal,
      diagnostic.notices,
      trace,
      createStructureReader(run),
      (current, opened) =>
        openFurtherPages(current, opened, {
          extract: extractors.extractAccountDetails,
          inspect: (opening) => opening.evaluate(readState),
          // A reader each: one slow page must not hide the next.
          read: (opening, where) => createStructureReader(run)(opening, where),
          report: (step) => console.log(stepLine(run, step)),
          archive: options.archive,
          deadlineAt: startedAt + FURTHER_PAGES_UNTIL_MS,
        }),
      (seen) =>
        console.log(
          lineOf({ ...run, page: "portfolio" }, { part: "term-deposit", items: seen ?? [] }),
        ),
    );
    if (expired) fail("deadline-exceeded");
    return result;
  } catch (error) {
    // The error's code or first line and the page it was on, redacted.
    // A run the deadline stopped says so, whatever the error it left.
    if (expired)
      trace?.failure(
        stageName,
        new CollectionError("deadline-exceeded"),
        await readPageContext(page),
      );
    else if (!(error !== null && typeof error === "object" && tracedErrors.has(error)))
      trace?.failure(stageName, error, await readPageContext(page));
    const summary = diagnostic.failure(error);
    return expired
      ? publicFailure(new CollectionError("deadline-exceeded"), summary)
      : publicFailure(error, summary);
  } finally {
    clearTimeout(timer);
    await browser?.close().catch(() => {});
    await stopChild(chromeChild, chromeLifecycle);
    await relay?.close().catch(() => {});
    await stopChild(xvfbChild, xvfbLifecycle);
    if (profile) await removeProfile(profile);
  }
}
