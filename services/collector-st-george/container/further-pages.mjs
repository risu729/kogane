// Opens the pages a signed-in run does not collect yet, once its accounts are
// read, so that their structure lines say how to collect them: a date-range
// search and the eStatement list of each account, interest by financial year and
// the transaction-history page (#1246, #450, #1254). It only follows the bank's
// own view links and its history search, and never changes the run's result.
const ORIGIN = "https://ibanking.stgeorge.com.au";
const DETAILS = "/ibank/accountDetails.action";
const VIEW_PAGE =
  /^\/ibank\/(?:viewStmt|transactionHistory|financialYearInterest)\w*\.(?:action|html)$/u;
// A statement request is an order to the bank, not a page to look at.
const ORDER = /request|confirm|submit|order|accept|agree|update|save|register|change/iu;
const STEP_TIMEOUT_MS = 15_000;
const YEARS_BACK = [1, 7];
const ENDING = new Set(["authentication-challenge", "http-denied", "session-expired"]);

/** Whether the main frame may load this: a view page, or the history search. */
export function mayLoad(method, raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.origin !== ORIGIN || url.username || url.password) return false;
  // A path parameter (`;jsessionid=…`) is not part of the route.
  const path = url.pathname.split(";")[0];
  if (path === DETAILS)
    return (
      (method === "GET" || method === "POST") && [...url.searchParams.keys()].join() === "index"
    );
  return method === "GET" && VIEW_PAGE.test(path) && !ORDER.test(path);
}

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
 * still running then ends with the browser.
 */
export async function openFurtherPages(
  page,
  accounts,
  { inspect, read, report, deadlineAt, now = Date.now },
) {
  let stopped = false;
  let timer;
  let session;
  const refused = [];
  const steps = async () => {
    session = await page.context().newCDPSession(page);
    const { frameTree } = await session.send("Page.getFrameTree");
    session.on("Fetch.requestPaused", ({ requestId, frameId, request }) => {
      const allowed = frameId !== frameTree.frame.id || mayLoad(request.method, request.url);
      if (!allowed) refused.push(request.url);
      void session
        .send(
          allowed && !stopped ? "Fetch.continueRequest" : "Fetch.failRequest",
          allowed && !stopped ? { requestId } : { requestId, errorReason: "BlockedByClient" },
        )
        .catch(() => {});
    });
    await session.send("Fetch.enable", {
      patterns: [{ resourceType: "Document", requestStage: "Request" }],
    });
    const step = async (where, action) => {
      if (stopped) return false;
      refused.length = 0;
      let outcome;
      try {
        outcome = (await action()) ?? "opened";
      } catch (error) {
        outcome = error instanceof StepEnd ? error.outcome : "failed";
      }
      if (stopped) return false;
      if (refused.length > 0) {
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
      report({ ...where, outcome, routes: refused.slice(0, 3) });
      if (outcome !== "opened" && outcome !== "stayed") return false;
      await read(page, where);
      return true;
    };
    const open = async (href) => {
      if (!href) throw new StepEnd("link-missing");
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
        await open(details);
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
    if (/\bsearch\b/iu.test(label)) searches.push(button);
  }
  if (searches.length !== 1)
    throw new StepEnd(searches.length === 0 ? "search-missing" : "search-ambiguous");
  const navigated = page
    .waitForEvent("framenavigated", {
      predicate: (frame) => frame === page.mainFrame(),
      timeout: STEP_TIMEOUT_MS,
    })
    .then(
      () => true,
      () => false,
    );
  await named("search-failed", searches[0].click({ ...options, noWaitAfter: true }));
  // A search that answers inside the page leaves its rows there to be read.
  if (!(await navigated)) return "stayed";
  await page.waitForLoadState("domcontentloaded", { timeout: STEP_TIMEOUT_MS });
}
