// Opens the pages a signed-in run does not collect yet, once its accounts are
// read, so that their structure lines say how to collect them: a date-range
// search of each account and its eStatements of the last two years (#1246, #450,
// #1254). It only follows the bank's own view links and presses its history
// search and "View eStatement", and never changes the run's result. While it
// looks, the browser sends no other write to the bank.
const ORIGIN = "https://ibanking.stgeorge.com.au";
const DETAILS = "/ibank/accountDetails.action";
// What the history search and the eStatement form send. Ordering an older
// statement is another page (`orderAccountStatement.do`), never opened here.
const HISTORY = "/ibank/showTransactionHistory.action";
const STATEMENTS = "/ibank/viewStmt_processSubmit.action";
const VIEW_PAGE = /^\/ibank\/viewStmt\w*\.(?:action|html)$/u;
// A statement request is an order to the bank, not a page to look at.
const ORDER =
  /request|confirm|submit|order|accept|agree|update|save|register|change|cancel|delete|remove|opt(?:in|out)|enrol|activate|subscribe|switch|pay|send|apply|close/iu;
const SIGNED_OUT = /\/(?:loginPage|logon\w*|processLogoff)\./iu;
const STEP_TIMEOUT_MS = 15_000;
const INSPECT_TIMEOUT_MS = 5_000;
// What the page may take to show an answer it received.
const RENDER_MS = 1_000;
// A page that asks again and again is described by its first answers.
const MAX_ANSWERS = 3;
const MAX_ANSWER_LENGTH = 2_000_000;
const YEARS_BACK = [1, 7];
// The eStatement form states a limit of two years.
const STATEMENT_MONTHS = 23;
const ENDING = new Set(["authentication-challenge", "http-denied", "session-expired"]);

/** `details`, `view`, `history`, `statements` or nothing: what this module knows an address as. */
function kindOf(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.origin !== ORIGIN || url.username || url.password) return undefined;
  // A path parameter (`;jsessionid=…`) ends the address and is not its route.
  const [, path] = /^([^;]*)(?:;[^/]*)?$/u.exec(url.pathname) ?? [];
  if (path === DETAILS)
    return [...url.searchParams.keys()].join() === "index" ? "details" : undefined;
  const query = [...url.searchParams].flat().join();
  if (path === HISTORY || path === STATEMENTS) {
    // A session token, whose letters are mixed with digits, may spell one of the words.
    const said = [...url.searchParams.values()].filter((value) => !/[a-z]\d+[a-z]/iu.test(value));
    if (ORDER.test([...url.searchParams.keys(), ...said].join())) return undefined;
    return path === HISTORY ? "history" : "statements";
  }
  return VIEW_PAGE.test(path) && !ORDER.test(path) && !ORDER.test(query) ? "view" : undefined;
}
/** Whether the main frame may load this: a view page, the history search or the eStatements. */
export function mayLoad(method, raw) {
  const kind = kindOf(raw);
  return kind === "details"
    ? method === "GET" || method === "POST"
    : (kind === "view" && method === "GET") || (kind === "statements" && method === "POST");
}
/** Whether a script or an inner frame may send this: a read, or the history search. */
const maySend = (method, raw) =>
  ["GET", "HEAD", "OPTIONS"].includes(method) ||
  (method === "POST" && ["details", "history"].includes(kindOf(raw)));

const day = (date) =>
  [
    String(date.getUTCDate()).padStart(2, "0"),
    String(date.getUTCMonth() + 1).padStart(2, "0"),
    date.getUTCFullYear(),
  ].join("/");

// Runs in the page: the target of the account page's own eStatement link.
const statementsLink = () => document.querySelector("a#acctDetEStatement")?.href ?? "";

/**
 * `accounts` are the details addresses the run already read. `inspect` answers
 * the collector's own page check, `read` writes the structure of the open page,
 * `report` one step's outcome and `answer` how the bank answered a search. A
 * login page, a refusal or a request for a code ends every later step. Never
 * throws, and returns by `deadlineAt`; a step still running then ends with the
 * browser, and its requests are refused.
 */
export async function openFurtherPages(
  page,
  accounts,
  { inspect, read, report, answer = () => {}, deadlineAt, now = Date.now },
) {
  let stopped = false;
  let timer;
  let session;
  let denied = false;
  let signedOut = false;
  // Pages refused to the main frame, and requests refused to anything else.
  const refused = [];
  const held = [];
  // This step's searches; a late answer to an earlier one is not among them.
  const asked = [];
  const onRequest = (request) => {
    if (asksBank(request) && asked.length < MAX_ANSWERS) asked.push(request);
  };
  const onResponse = (response) => {
    const request = response.request();
    if (
      [401, 403, 429].includes(response.status()) &&
      (fromSearch(request) ||
        (request.isNavigationRequest() && response.frame() === page.mainFrame()))
    )
      denied = true;
  };
  // The session below sees this tab only: another tab sends nothing at all, and
  // a frame with a process of its own is held to the same rule.
  const others = async (route) => {
    const request = route.request();
    let ours = false;
    try {
      ours = request.frame().page() === page;
    } catch {
      // A new tab's first request, or a worker's, has no frame.
    }
    const allowed =
      ours &&
      !stopped &&
      (request.frame() === page.mainFrame() || maySend(request.method(), request.url()));
    if (!allowed) held.push(request.url());
    await (allowed ? route.fallback() : route.abort("blockedbyclient")).catch(() => {});
  };
  const ended = () => (denied ? "http-denied" : "session-expired");
  const steps = async () => {
    session = await page.context().newCDPSession(page);
    const { frameTree } = await session.send("Page.getFrameTree");
    page.on("request", onRequest);
    page.on("response", onResponse);
    // The search and where it is sent on to: the login says the session is over.
    const searches = new Set();
    await page.context().route("**/*", others);
    session.on("Fetch.requestPaused", (paused) => {
      const { requestId, redirectedRequestId, frameId, resourceType, request } = paused;
      const main = resourceType === "Document" && frameId === frameTree.frame.id;
      const allowed = (main ? mayLoad : maySend)(request.method, request.url);
      if (!allowed) (main ? refused : held).push(request.url);
      if (kindOf(request.url) === "history" || searches.has(redirectedRequestId))
        searches.add(requestId);
      if ((main || searches.has(requestId)) && SIGNED_OUT.test(request.url)) signedOut = true;
      const goesOn = allowed && !stopped && !denied && !signedOut;
      void session
        .send(
          goesOn ? "Fetch.continueRequest" : "Fetch.failRequest",
          goesOn ? { requestId } : { requestId, errorReason: "BlockedByClient" },
        )
        .catch(() => {});
    });
    await session.send("Fetch.enable", { patterns: [{ requestStage: "Request" }] });
    const step = async (where, action) => {
      if (stopped) return false;
      refused.length = 0;
      held.length = 0;
      asked.length = 0;
      let outcome;
      try {
        outcome = (await action()) ?? "opened";
      } catch (error) {
        outcome = error instanceof StepEnd ? error.outcome : "failed";
      }
      if (stopped) return false;
      if (denied || signedOut) {
        outcome = ended();
        stopped = true;
      } else if (refused.length > 0) {
        outcome = "route-refused";
        // The browser's own error page would interrupt the next address.
        await page.waitForURL("chrome-error://**", { timeout: 2_000 }).catch(() => {});
      } else {
        const state = await within(inspect(page), INSPECT_TIMEOUT_MS, { reason: "unreadable" });
        if (state.login || ENDING.has(state.reason)) {
          outcome = state.reason ?? "session-expired";
          stopped = true;
        }
      }
      report({ ...where, outcome, routes: [...refused, ...held] });
      const given = asked.map((request) => within(answerTo(request), INSPECT_TIMEOUT_MS));
      for (const found of await Promise.all(given)) if (found) answer({ ...where, ...found });
      if (stopped || refused.length > 0) return false;
      // Also after a search that could not be made: the page says why.
      await read(page, where);
      if (!stopped && (denied || signedOut)) {
        report({ ...where, outcome: ended(), routes: [...refused, ...held] });
        stopped = true;
      }
      return !stopped && (outcome === "opened" || outcome === "stayed");
    };
    const open = async (href, kind = "view") => {
      if (!href) throw new StepEnd("link-missing");
      if (kindOf(href) === "details" && kind !== "details") throw new StepEnd("link-unexpected");
      if (!mayLoad("GET", href)) {
        refused.push(href);
        return;
      }
      await page.goto(href, { waitUntil: "domcontentloaded", timeout: STEP_TIMEOUT_MS });
    };
    for (const [ordinal, details] of accounts.entries()) {
      let statements;
      // The page was read before; only its links and its search are needed.
      const opened = await step({ page: "account-details-again", ordinal }, async () => {
        await open(details, "details");
        statements = await page.evaluate(statementsLink);
      });
      if (!opened) continue;
      for (const years of YEARS_BACK)
        await step({ page: `date-range-${years}y`, ordinal }, () => search(page, years, now()));
      if (await step({ page: "statements", ordinal }, () => open(statements)))
        await step({ page: "statement-list", ordinal }, () => listStatements(page, now()));
    }
  };
  try {
    await Promise.race([
      steps(),
      new Promise((resolve) => {
        timer = setTimeout(resolve, Math.max(0, deadlineAt - now()));
      }),
    ]);
  } catch {
    /* What a page could not show is not the run's failure. */
  } finally {
    stopped = true;
    clearTimeout(timer);
    page.off?.("request", onRequest);
    page.off?.("response", onResponse);
  }
}

/** What `promise` gives within `ms`, else, or when it fails, `otherwise`. */
async function within(promise, ms, otherwise) {
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(resolve, ms, otherwise);
  });
  return Promise.race([promise.catch(() => otherwise), late]).finally(() => clearTimeout(timer));
}
const asksBank = (request) =>
  request.method() === "POST" && ["history", "statements"].includes(kindOf(request.url()));
/** Whether a request is a search or what one was sent on to. */
const fromSearch = (request) =>
  Boolean(request) && (asksBank(request) || fromSearch(request.redirectedFrom()));
/** What a request was answered, with its text when that is no page of its own. */
async function answerTo(request) {
  const response = await request.response();
  if (!response) return undefined;
  const type = response.headers()["content-type"] ?? "";
  const text = request.isNavigationRequest() ? "" : await response.text().catch(() => "");
  return {
    path: new URL(response.url()).pathname.split(";")[0],
    status: response.status(),
    type,
    // Only a form or JSON has names to tell.
    sent: /json|urlencoded/iu.test(request.headers()["content-type"] ?? "")
      ? (request.postData() ?? "")
      : "",
    body: text.length <= MAX_ANSWER_LENGTH ? text : "",
  };
}
/** Why a step stopped, in this file's own words. */
class StepEnd extends Error {
  constructor(outcome) {
    super();
    this.outcome = outcome;
  }
}
/** Names the action a step could not do. */
const named = (outcome, action) =>
  action.catch(() => {
    throw new StepEnd(outcome);
  });

/**
 * The history search a person makes: the date-range tab, two dates, Search.
 * Answers `stayed` when the page answered without a new document.
 */
async function search(page, years, at) {
  const to = new Date(at);
  const from = new Date(at);
  from.setUTCFullYear(from.getUTCFullYear() - years);
  const options = { timeout: 3_000 };
  await named(
    "tab-failed",
    page.locator('a[href="#transaction-date-range"]').first().click(options),
  );
  const panel = page.locator("#transaction-date-range");
  for (const [id, date] of [
    ["acctDetDateFrom", from],
    ["acctDetDateTo", to],
  ]) {
    const field = panel.locator(`#${id}`);
    await named("date-failed", field.fill(day(date), options));
    await named("date-failed", field.press("Tab", options));
  }
  const buttons = panel.locator(
    "a:visible,button:visible,input[type=submit]:visible,input[type=button]:visible",
  );
  const searches = [];
  for (const button of await buttons.all()) {
    const label = await button.evaluate((node) => node.textContent?.trim() || node.value || "");
    if (/^search(?: now)?$/iu.test(label.trim())) searches.push(button);
  }
  if (searches.length !== 1)
    throw new StepEnd(searches.length === 0 ? "search-missing" : "search-ambiguous");
  return press(page, searches[0], "search-failed");
}

/** The eStatement form's date range, then its own "View eStatement". */
async function listStatements(page, at) {
  const from = new Date(at);
  from.setUTCMonth(from.getUTCMonth() - STATEMENT_MONTHS);
  const options = { timeout: 3_000 };
  const form = page.locator("form#viewStmt_processSelectedAcct");
  const choices = [];
  for (const choice of await form.locator("input[type=radio][name=stmtType]").all()) {
    const label = await choice.evaluate((node) =>
      [...(node.labels ?? [])].map((item) => item.textContent).join(" "),
    );
    if (/date\s+range/iu.test(label) && !ORDER.test(label)) choices.push(choice);
  }
  if (choices.length !== 1) throw new StepEnd("choice-missing");
  await named("choice-failed", choices[0].check(options));
  for (const [id, date] of [
    ["stmtFromDate", from],
    ["stmtToDate", new Date(at)],
  ]) {
    const field = form.locator(`#${id}`);
    await named("date-failed", field.fill(day(date), options));
    await named("date-failed", field.press("Tab", options));
  }
  const views = [];
  for (const button of await page.locator("a:visible,button:visible,input:visible").all()) {
    const { target, label } = await button.evaluate((node) => ({
      target: ["href", "onclick", "formaction"]
        .map((name) => node.getAttribute(name) ?? "")
        .join(" "),
      label: node.textContent?.trim() || node.value || "",
    }));
    if (
      target.includes("viewStmt_processSubmit.action") &&
      /^view\b.*\be-?statements?\b/isu.test(label) &&
      !ORDER.test(label)
    )
      views.push(button);
  }
  if (views.length !== 1) throw new StepEnd(views.length === 0 ? "view-missing" : "view-ambiguous");
  return press(page, views[0], "view-failed");
}

/**
 * Clicks, then waits for the new page (`opened`), or for the answer the page
 * shows inside itself (`stayed`).
 */
async function press(page, button, failure) {
  const wait = { timeout: STEP_TIMEOUT_MS };
  // A new document, not a changed fragment: `href="#"` only moves within the page.
  const loaded = page.waitForEvent("domcontentloaded", wait).then(
    () => "opened",
    () => "unanswered",
  );
  const replied = page
    .waitForRequest((request) => kindOf(request.url()) === "history", wait)
    .then((request) => request.response())
    .then(
      (response) => (response ? "stayed" : loaded),
      () => loaded,
    );
  await named(failure, button.click({ timeout: 3_000, noWaitAfter: true }));
  const outcome = await Promise.race([loaded, replied]);
  if (outcome === "stayed") await new Promise((resolve) => setTimeout(resolve, RENDER_MS));
  return outcome;
}
