// Opens the pages a signed-in run does not collect yet, once its accounts are
// read, so that their structure lines say how to collect them: a date-range
// search and the eStatement list of each account, interest by financial year and
// the transaction-history page (#1246, #450, #1254). It only follows the bank's
// own view links and presses its history search, and never changes the run's
// result. While it looks, the browser sends no other write to the bank.
const ORIGIN = "https://ibanking.stgeorge.com.au";
const DETAILS = "/ibank/accountDetails.action";
const VIEW_PAGE =
  /^\/ibank\/(?:viewStmt|transactionHistory|financialYearInterest)\w*\.(?:action|html)$/u;
// A statement request is an order to the bank, not a page to look at.
const ORDER =
  /request|confirm|submit|order|accept|agree|update|save|register|change|cancel|delete|remove|opt(?:in|out)|enrol|activate|subscribe|switch|pay|send|apply|close/iu;
const SIGNED_OUT = /\/(?:loginPage|logon\w*|processLogoff)\./iu;
const STEP_TIMEOUT_MS = 15_000;
// A search that has asked for no new page by then answers inside this one.
const IN_PAGE_MS = 5_000;
const YEARS_BACK = [1, 7];
const ENDING = new Set(["authentication-challenge", "http-denied", "session-expired"]);

/** `details`, `view` or nothing: what this module knows an address as. */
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
  return VIEW_PAGE.test(path) && !ORDER.test(path) && !ORDER.test(query) ? "view" : undefined;
}
/** Whether the main frame may load this: a view page, or the history search. */
export function mayLoad(method, raw) {
  const kind = kindOf(raw);
  return kind === "details"
    ? method === "GET" || method === "POST"
    : kind === "view" && method === "GET";
}
/** Whether a script or an inner frame may send this: a read, or the history search. */
const maySend = (method, raw) =>
  ["GET", "HEAD", "OPTIONS"].includes(method) || (method === "POST" && kindOf(raw) === "details");

const day = (date) =>
  [
    String(date.getUTCDate()).padStart(2, "0"),
    String(date.getUTCMonth() + 1).padStart(2, "0"),
    date.getUTCFullYear(),
  ].join("/");

// Runs in the page: the targets of the account page's own view links.
function viewLinks() {
  const target = (selector) => document.querySelector(selector)?.href ?? "";
  return {
    statements: target("a#acctDetEStatement"),
    "interest-by-year": target('a[href*="financialYearInterest_getFYInterest.action"]'),
    "transaction-history": target('a[href*="transactionHistory.action"]'),
  };
}

/**
 * `accounts` are the details addresses the run already read. `inspect` answers
 * the collector's own page check, `read` writes the structure of the open page
 * and `report` one step's outcome. A login page, a refusal or a request for a
 * code ends every later step. Never throws, and returns by `deadlineAt`; a step
 * still running then ends with the browser, and its requests are refused.
 */
export async function openFurtherPages(
  page,
  accounts,
  { inspect, read, report, deadlineAt, now = Date.now },
) {
  let stopped = false;
  let timer;
  let session;
  let denied = false;
  let signedOut = false;
  // Pages refused to the main frame, and requests refused to anything else.
  const refused = [];
  const held = [];
  const onResponse = (response) => {
    if (
      [401, 403, 429].includes(response.status()) &&
      response.request().isNavigationRequest() &&
      response.frame() === page.mainFrame()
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
    page.on("response", onResponse);
    await page.context().route("**/*", others);
    session.on("Fetch.requestPaused", ({ requestId, frameId, resourceType, request }) => {
      const main = resourceType === "Document" && frameId === frameTree.frame.id;
      const allowed = (main ? mayLoad : maySend)(request.method, request.url);
      if (!allowed) (main ? refused : held).push(request.url);
      if (main && SIGNED_OUT.test(request.url)) signedOut = true;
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
        const state = await inspect(page).catch(() => ({ reason: "unreadable" }));
        if (state.login || ENDING.has(state.reason)) {
          outcome = state.reason ?? "session-expired";
          stopped = true;
        }
      }
      report({ ...where, outcome, routes: [...refused, ...held] });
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
    const once = {};
    for (const [ordinal, details] of accounts.entries()) {
      let links;
      // The page was read before; only its links and its search are needed.
      const opened = await step({ page: "account-details-again", ordinal }, async () => {
        await open(details, "details");
        links = await page.evaluate(viewLinks);
      });
      if (!opened) continue;
      for (const years of YEARS_BACK)
        await step({ page: `date-range-${years}y`, ordinal }, () => search(page, years, now()));
      await step({ page: "statements", ordinal }, () => open(links.statements));
      for (const name of ["interest-by-year", "transaction-history"]) once[name] ||= links[name];
    }
    for (const [name, href] of Object.entries(once)) await step({ page: name }, () => open(href));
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
    page.off?.("response", onResponse);
  }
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
  // A new document, not a changed fragment: `href="#"` only moves within the page.
  const answered = page.waitForEvent("domcontentloaded", { timeout: STEP_TIMEOUT_MS }).then(
    () => true,
    () => false,
  );
  const asked = page
    .waitForRequest(
      (request) => request.isNavigationRequest() && request.frame() === page.mainFrame(),
      { timeout: IN_PAGE_MS },
    )
    .then(
      () => true,
      () => false,
    );
  await named("search-failed", searches[0].click({ ...options, noWaitAfter: true }));
  // A search that answers inside the page leaves its rows there to be read.
  return (await asked) && (await answered) ? "opened" : "stayed";
}
