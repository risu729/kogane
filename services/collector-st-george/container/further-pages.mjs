// Reads what a signed-in run needs further pages for, once its balances are
// read: the history of each account over the seven years the bank keeps (#1246,
// #450). Then it reads the eStatements that no earlier run stored (#1254). It
// only follows the bank's own view links and presses its history search and
// "View eStatement", and never costs the run its balances. While it works, the
// browser sends no other write to the bank.
const ORIGIN = "https://ibanking.stgeorge.com.au";
const DETAILS = "/ibank/accountDetails.action";
// What the history search and the eStatement form send. Ordering an older
// statement is another page (`orderAccountStatement.do`), never opened here.
const HISTORY = "/ibank/showTransactionHistory.action";
const STATEMENTS = "/ibank/viewStmt_processSubmit.action";
const STATEMENT = "/ibank/viewStmt_processStatement.action";
const VIEW_PAGE = /^\/ibank\/viewStmt\w*\.(?:action|html)$/u;
// A statement request is an order to the bank, not a page to look at.
const ORDER =
  /request|confirm|submit|order|accept|agree|update|save|register|change|cancel|delete|remove|opt(?:in|out)|enrol|activate|subscribe|switch|pay|send|apply|close/iu;
const SIGNED_OUT = /\/(?:loginPage|logon\w*|processLogoff)\./iu;
const STEP_TIMEOUT_MS = 15_000;
// An account page took over 15 s on 2026-12-25, others 12 to 14 s.
const OPEN_TIMEOUT_MS = 40_000;
const INSPECT_TIMEOUT_MS = 5_000;
// How long the rows of an answered search may take to appear.
const ROWS_TIMEOUT_MS = 4_000;
// The history search and the eStatements both reach this far back.
const HISTORY_YEARS = 7;
// The bank gives at most this many transactions for one search.
const FULL_ANSWER = 500;
const MAX_TRANSACTIONS = 5_000;
const MONEY = /^-?\$?(?:\d{1,12}|\d{1,3}(?:,\d{3}){1,3})\.\d{2}$/u;
// Set on the rows a search finds in its table, which are not its answer.
const EARLIER = "data-kogane-earlier";
const HISTORY_ROWS = "#transaction-date-range table#txnHistoryTable tbody > tr";
// The eStatement form states a limit of two years.
const STATEMENT_MONTHS = 23;
// Its id changes with the first list it shows.
const STATEMENT_FORM = "form#viewStmt_processSelectedAcct,form#viewStmt_processSubmit";
// The Worker's limits for one file and for one run (src/statements.ts).
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_STATEMENT_BYTES = 6 * 1024 * 1024;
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

const DAY_MS = 86_400_000;
/** The bank's day at this moment, as midnight UTC. */
const bankDay = (at) =>
  new Date(
    new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Sydney" }).format(at) + "T00:00:00Z",
  );
const iso = (date) => date.toISOString().slice(0, 10);
/** The same day some months earlier, or the last of that month. */
function back(date, months) {
  const moved = new Date(date);
  moved.setUTCMonth(moved.getUTCMonth() - months);
  if (moved.getUTCDate() !== date.getUTCDate()) moved.setUTCDate(0);
  return moved;
}
const day = (date) =>
  [
    String(date.getUTCDate()).padStart(2, "0"),
    String(date.getUTCMonth() + 1).padStart(2, "0"),
    date.getUTCFullYear(),
  ].join("/");

// Runs in the page: the target of the account page's own eStatement link.
const statementsLink = () => document.querySelector("a#acctDetEStatement")?.href ?? "";
/**
 * Runs in the page: the rows of the form's one table below its heading, each
 * with its text and the statements it links; nothing when the page has another
 * shape, cuts the list into pages, or has a statement anywhere else.
 */
const listedStatements = ({ selector, file }) => {
  const [form, other] = document.querySelectorAll(selector);
  const tables = form?.querySelectorAll("table") ?? [];
  if (other || tables.length > 1 || /\d to \d+ of \d/iu.test(form?.textContent ?? "")) return null;
  const statements = (node) =>
    [...node.querySelectorAll("a")].map(({ href }) => href).filter((href) => href.includes(file));
  const text = (row) => row.textContent.replace(/\s+/gu, " ").trim();
  const [heading, ...rows] = tables[0]?.rows ?? [];
  const found = rows.map((row) => ({ text: text(row), links: statements(row) }));
  const elsewhere = statements(document).length > found.flatMap(({ links }) => links).length;
  return elsewhere || (heading && /^\d/u.test(text(heading))) ? null : found;
};
/**
 * Runs in the page: a statement in base64, or what its address gives instead.
 * Where it is sent on to is only for the page itself, whose addresses are checked.
 */
const readFile = async ({ href, timeout, limit }) => {
  let answer;
  let bytes;
  try {
    answer = await fetch(href, { redirect: "manual", signal: AbortSignal.timeout(timeout) });
    bytes = new Uint8Array(await answer.arrayBuffer());
  } catch {
    return { kind: "unanswered" };
  }
  if (answer.type === "opaqueredirect") return { kind: "moved" };
  if (answer.status >= 500) return { kind: "unanswered" };
  if (!answer.ok) return { kind: "refused" };
  const start = new TextDecoder("latin1").decode(bytes.subarray(0, 512));
  if (!start.startsWith("%PDF-"))
    return { kind: /^\s*<(?:!doctype|html|head|!--)/iu.test(start) ? "html" : "other" };
  if (bytes.length > limit) return { kind: "large" };
  let binary = "";
  for (let at = 0; at < bytes.length; at += 32_768)
    binary += String.fromCharCode(...bytes.subarray(at, at + 32_768));
  return { kind: "pdf", size: bytes.length, pdf: btoa(binary) };
};

/**
 * `accounts` are the accounts the run already read, each with its key and the
 * address of its page. Answers `histories`, the history of each account in their
 * order: `extract`'s answer for the searched range with `historyFrom` and
 * `historyTo`, or nothing where it could not be read; and `statements`, the
 * files `archive` (src/statements.ts) lacks, the listed statements it could not
 * get, how far back each account's list was read, and the answer of the usage check (ADR 0152), or nothing without an
 * `archive`: a Worker that sends none takes no statements. `inspect` is the
 * collector's own page check, `read` writes the structure of the open page and
 * `report` one step's outcome. A login page, a refusal or a request for a code
 * ends every later step. Never throws, and returns by `deadlineAt`; a step still
 * running then ends with the browser, and its requests are refused.
 */
export async function openFurtherPages(
  page,
  accounts,
  { extract, inspect, read, report, deadlineAt, archive, now = Date.now },
) {
  const histories = accounts.map(() => undefined);
  const files = [];
  const walked = {};
  const finished = new Set();
  // By `<account key>/<date>`: the listed statements this run could not get, and
  // those of them whose address gave something else than a file the Worker takes.
  const missing = new Set();
  const withoutFile = new Set();
  const links = [];
  let size = 0;
  let stopped = false;
  let timer;
  let session;
  let denied = false;
  let signedOut = false;
  // What the page check said of the page the last step ended on.
  let reason;
  // Pages refused to the main frame, and requests refused to anything else.
  const refused = [];
  const held = [];
  const onResponse = (response) => {
    const request = response.request();
    if (
      [401, 403, 429].includes(response.status()) &&
      (fromSearch(request) ||
        new URL(request.url()).pathname.startsWith(STATEMENT) ||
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
    // The browser's own error page would interrupt the next address.
    const errorPage = () =>
      page.waitForURL("chrome-error://**", { timeout: 2_000 }).catch(() => {});
    const step = async (where, action, describe = () => true) => {
      if (stopped) return false;
      refused.length = 0;
      held.length = 0;
      reason = undefined;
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
        await errorPage();
      } else {
        const state = await within(inspect(page), INSPECT_TIMEOUT_MS, { reason: "unreadable" });
        reason = state.reason;
        if (state.login || ENDING.has(state.reason)) {
          outcome = state.reason ?? "session-expired";
          stopped = true;
        }
      }
      report({ ...where, outcome, routes: [...refused, ...held] });
      if (stopped || refused.length > 0) return false;
      // Also after a search that could not be made: the page says why.
      if (describe(outcome)) await read(page, where);
      if (!stopped && (denied || signedOut)) {
        report({ ...where, outcome: ended(), routes: [...refused, ...held] });
        stopped = true;
      }
      return !stopped && (outcome === "opened" || outcome === "stayed");
    };
    // The run left the last account's page open, which can take 15 s to load.
    let standing = page.url();
    const open = async (href, kind = "view") => {
      if (!href) throw new StepEnd("link-missing");
      if (kindOf(href) === "details" && kind !== "details") throw new StepEnd("link-unexpected");
      if (!mayLoad("GET", href)) {
        refused.push(href);
        return;
      }
      const stands = standing === href;
      standing = undefined;
      if (stands) return;
      try {
        return await page.goto(href, { waitUntil: "domcontentloaded", timeout: OPEN_TIMEOUT_MS });
      } catch (error) {
        await errorPage();
        throw error;
      }
    };
    for (const [ordinal, { accountKey, href: details }] of [...accounts.entries()].reverse()) {
      // The page was read before; only its links and its search are needed.
      const opened = await step(
        { page: "account-details-again", ordinal },
        async () => {
          await open(details, "details");
          if ((await page.evaluate(extract)).accountKey !== accountKey)
            throw new StepEnd("account-changed");
          links[ordinal] = await page.evaluate(statementsLink);
        },
        () => false,
      );
      if (opened)
        await step(
          { page: "history", ordinal },
          async () => {
            histories[ordinal] = await readHistory(page, extract, now());
          },
          (outcome) => outcome !== "opened",
        );
    }
    if (!archive) return;
    // The account whose eStatement form is open, and the choice each one showed.
    let shown;
    const chosenBy = [];
    const openForm = async (ordinal) => {
      if (shown === ordinal) return true;
      shown = undefined;
      const isOpen = await step({ page: "statements", ordinal }, async () => {
        await open(links[ordinal]);
        if (refused.length > 0) return;
        const chosen = await chosenAccount(page);
        // One account shows one choice, and no other account shows it.
        if (chosenBy.some((choice, other) => (other === ordinal) !== (choice === chosen)))
          throw new StepEnd("account-changed");
        chosenBy[ordinal] = chosen;
      });
      if (isOpen) shown = ordinal;
      return isOpen;
    };
    const today = bankDay(now());
    // Another one comes first the next day, in case the time does not reach the last.
    const turned = (list) => {
      const turn = (today.getTime() / DAY_MS) % (list.length || 1);
      return [...list.slice(turn), ...list.slice(0, turn)];
    };
    const order = turned([...accounts.keys()]);
    // A form may show another account than the one it was opened for, so no file
    // is read before each account has shown its own.
    for (const ordinal of [...order].reverse()) if (!(await openForm(ordinal))) return;
    const tried = new Set();
    /**
     * Reads the statements a range lists that no run asked for yet or, to
     * `retry`, those that earlier runs could not get. Answers whether it asked
     * for all of them; what it did not get is in `missing`.
     */
    const readRange = async (ordinal, from, to, retry = false) => {
      const { accountKey } = accounts[ordinal];
      if (!(await openForm(ordinal))) return false;
      let listed = [];
      const isListed = await step({ page: "statement-list", ordinal }, async () => {
        await listStatements(page, from, to);
        listed = statementsIn(
          await page.evaluate(listedStatements, { selector: STATEMENT_FORM, file: STATEMENT }),
        );
        if (!listed.every(({ date }) => from <= date && date <= to))
          throw new StepEnd("list-unexpected");
        refused.push(...listed.map(({ href }) => href).filter((href) => kindOf(href) !== "view"));
      });
      if (!isListed) {
        shown = undefined;
        return false;
      }
      const wanted = listed
        .map((item) => ({ ...item, key: `${accountKey}/${item.date}` }))
        .filter(
          ({ key }) =>
            !archive.stored.includes(key) &&
            !tried.has(key) &&
            archive.missing.includes(key) === retry,
        );
      if (wanted.length === 0) return true;
      // The range begins with the one whose turn it is: another may end the run.
      if (retry) wanted.reverse();
      let ended = false;
      let first;
      // Only one page is opened to see what it is.
      let instead;
      let isOpened = false;
      await step(
        { page: "statement-files", ordinal },
        async () => {
          for (const { key, href, date } of wanted) {
            tried.add(key);
            missing.add(key);
            const file = await named(
              "file-failed",
              page.evaluate(readFile, { href, timeout: STEP_TIMEOUT_MS, limit: MAX_FILE_BYTES }),
            );
            if (denied || stopped) return;
            if (file.kind === "pdf") {
              missing.delete(key);
              // The next run goes on from here.
              if (size + file.size > MAX_STATEMENT_BYTES) throw new StepEnd("files-full");
              size += file.size;
              files.push({ accountKey, date, pdf: file.pdf });
              continue;
            }
            first ??= file.kind;
            if (file.kind === "html" || file.kind === "moved")
              instead ??= { key, href, kind: file.kind };
            else if (file.kind !== "unanswered") withoutFile.add(key);
          }
          ended = true;
          if (instead) {
            shown = undefined;
            const answer = await open(instead.href);
            isOpened = answer?.ok() && /html/iu.test(answer.headers()["content-type"]);
          }
          if (first) throw new StepEnd(`file-${instead?.kind ?? first}`);
        },
        (outcome) => outcome === "file-html" || outcome === "file-moved",
      );
      if (stopped || !ended) return false;
      // An error page of the bank says nothing about the statement.
      const isSeen =
        refused.length > 0
          ? !refused.some((address) => /error/iu.test(new URL(address).pathname))
          : isOpened && !["bank-request-error", "unreadable"].includes(reason);
      if (instead && isSeen) withoutFile.add(instead.key);
      return true;
    };
    const limit = iso(back(today, HISTORY_YEARS * 12));
    const walks = order.map((ordinal) => {
      const { accountKey } = accounts[ordinal];
      const first = firstDay(histories[ordinal], accountKey);
      return {
        accountKey,
        ordinal,
        oldest: first > limit ? first : limit,
        reached: archive.walked[accountKey] ?? iso(today),
        ended: false,
      };
    });
    const walk = async (state, from, to) => {
      state.ended = !(await readRange(state.ordinal, from, to));
      if (state.ended) return;
      if (from < state.reached) state.reached = from;
      walked[state.accountKey] = state.reached;
      if (state.reached > state.oldest) return;
      // Older ones there are none.
      if (limit < state.reached) walked[state.accountKey] = limit;
      finished.add(state.accountKey);
    };
    // The newest range of every account first, every day.
    for (const state of walks) await walk(state, iso(back(today, STATEMENT_MONTHS)), iso(today));
    // Then back from where the last runs ended, the least walked account first,
    // and of two equal ones the one whose form is open.
    walks.reverse().sort((a, b) => (a.reached === b.reached ? 0 : a.reached < b.reached ? 1 : -1));
    for (const state of walks)
      while (!state.ended && state.reached > state.oldest) {
        let to = iso(new Date(new Date(state.reached).getTime() - DAY_MS));
        let from = iso(back(new Date(to), STATEMENT_MONTHS));
        // The oldest range is as long as the others, so that it holds a statement.
        if (from < state.oldest) {
          from = state.oldest;
          to = iso(back(new Date(from), -STATEMENT_MONTHS));
          if (to > iso(today)) to = iso(today);
        }
        await walk(state, from, to);
      }
    // Last what earlier runs could not get, so that it holds up nothing else.
    const known = [...accounts.entries()].flatMap(([ordinal, { accountKey }]) =>
      archive.missing
        .filter((key) => key.startsWith(`${accountKey}/`))
        .sort()
        .map((key) => ({ key, ordinal })),
    );
    for (const { key, ordinal } of turned(known)) {
      if (tried.has(key)) continue;
      const from = key.slice(-10);
      const to = iso(back(new Date(from), -STATEMENT_MONTHS));
      await readRange(ordinal, from, to < iso(today) ? to : iso(today), true);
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
    page.off?.("response", onResponse);
  }
  if (!archive) return { histories };
  const kept = files.map((file) => `${file.accountKey}/${file.date}`);
  const isWhole = accounts.every(
    ({ accountKey }) =>
      finished.has(accountKey) &&
      ![...archive.missing, ...missing].some(
        (key) => key.startsWith(`${accountKey}/`) && !kept.includes(key),
      ),
  );
  return {
    histories,
    statements: {
      files: [...files],
      result: withoutFile.size > 0 ? "in_use" : isWhole ? "unused" : "unreadable",
      missing: [...missing],
      walked: { ...walked },
    },
  };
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

const MONTHS = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ");
/** The listed statements, newest first, by the dates the list gives in words. */
function statementsIn(rows) {
  if (!rows) throw new StepEnd("list-unexpected");
  const found = new Map();
  for (const { links, text } of rows) {
    const [, day, month, year] = /^(\d{1,2}) ([A-Za-z]{3,9}) (\d{4})$/u.exec(text) ?? [];
    const [href, ...others] = new Set(links);
    // A notice alone. Every statement must have its own link, though.
    if (!day && !href && rows.length === 1) break;
    const at = MONTHS.indexOf((month ?? "").slice(0, 3).toLowerCase());
    const date = new Date(Date.UTC(Number(year), at, Number(day)));
    const known = at >= 0 && date.getUTCDate() === Number(day) && !found.has(iso(date));
    if (!known || !href || others.length > 0) throw new StepEnd("list-unexpected");
    found.set(iso(date), href);
  }
  // How the bank writes an empty list is not known: it may as well be a failure.
  if (found.size === 0) throw new StepEnd("list-empty");
  return [...found]
    .map(([date, href]) => ({ date, href }))
    .sort((a, b) => (a.date < b.date ? 1 : -1));
}
/** The day of an account's first transaction, where its whole history was read. */
const firstDay = (history, accountKey) =>
  history?.accountKey === accountKey && !/[1-9]/u.test(history.openingBalanceText)
    ? dateOf(history.transactions.at(-1))
    : "";

const dateOf = ({ dateText }) => dateText.split("/").reverse().join("-");
/** Whether the Worker takes this row: it refuses the whole snapshot, balances included, for another. */
function acceptable(row) {
  const date = new Date(`${dateOf(row)}T00:00:00Z`);
  const moved = row.debitText || row.creditText;
  return (
    !Number.isNaN(date.getTime()) &&
    iso(date) === dateOf(row) &&
    MONEY.test(moved) &&
    !moved.startsWith("-") &&
    MONEY.test(row.balanceText) &&
    row.description.length <= 4_096 &&
    row.category.length <= 256 &&
    !/[\u0000-\u001f]/u.test(row.description + row.category)
  );
}

/**
 * All the bank keeps of the open account's history, newest first. The parser
 * compares it with the opening and closing balances the bank gives.
 */
async function readHistory(page, extract, at) {
  const to = bankDay(at);
  const from = new Date(to);
  from.setUTCFullYear(from.getUTCFullYear() - HISTORY_YEARS);
  // The page asks for its first view by itself. Coming later than the search,
  // that would look like its answer.
  await named("page-busy", page.waitForLoadState("networkidle", { timeout: STEP_TIMEOUT_MS }));
  const parts = await searchRange(page, extract, from, to);
  const found = parts.filter(Boolean);
  if (found.length === 0) throw new StepEnd("history-empty");
  const balances = found.flatMap((part) => [part.openingBalanceText, part.closingBalanceText]);
  const transactions = found.flatMap((part) => part.transactions);
  if (!balances.every((text) => MONEY.test(text)) || !transactions.every(acceptable))
    throw new StepEnd("history-unexpected");
  // An answer without rows may as well be a failed one. Between two others the
  // balances would show it; before the oldest the account must start at zero.
  const started = !/[1-9]/u.test(found.at(-1).openingBalanceText);
  if (!parts[0] || !(parts.at(-1) || started)) throw new StepEnd("history-part-empty");
  if (transactions.length > MAX_TRANSACTIONS) throw new StepEnd("history-long");
  return {
    accountKey: found[0].accountKey,
    historyState: "observed",
    openingBalanceText: found.at(-1).openingBalanceText,
    closingBalanceText: found[0].closingBalanceText,
    transactions,
    historyFrom: iso(from),
    historyTo: iso(to),
  };
}

/**
 * The answers for a range, newest first, with nothing in place of one without
 * transactions. A full answer is asked for again in halves.
 */
async function searchRange(page, extract, from, to) {
  if ((await search(page, from, to)) === "unanswered") throw new StepEnd("unanswered");
  const [first, last] = [iso(from), iso(to)];
  const until = Date.now() + ROWS_TIMEOUT_MS;
  let full = false;
  while (!full) {
    const earlier = await page.locator(`[${EARLIER}]`).count();
    const found = await page.evaluate(extract, "transaction-date-range");
    const inRange = found.transactions.every((row) => first <= dateOf(row) && dateOf(row) <= last);
    // Not all rows may have come: the bank ends its answer with the balances on
    // both sides.
    const whole = found.openingBalanceText !== null && found.closingBalanceText !== null;
    if (earlier === 0 && found.historyState === "observed" && whole && inRange) {
      if (found.transactions.length < FULL_ANSWER) return [found];
      full = true;
    } else if (Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    } else {
      const rows = await page.locator(HISTORY_ROWS).count();
      // A notice that there is nothing in the range, or its two balances only.
      if (earlier === 0 && rows <= 2) return [undefined];
      if (earlier > 0 || rows < FULL_ANSWER) throw new StepEnd("history-unreadable");
      full = true;
    }
  }
  const days = Math.round((to - from) / DAY_MS);
  if (days === 0) throw new StepEnd("history-cut");
  const middle = new Date(from.getTime() + Math.floor(days / 2) * DAY_MS);
  const newer = await searchRange(page, extract, new Date(middle.getTime() + DAY_MS), to);
  return [...newer, ...(await searchRange(page, extract, from, middle))];
}

/**
 * The history search a person makes: the date-range tab, two dates, Search.
 * Answers `stayed` when the page answered without a new document.
 */
async function search(page, from, to) {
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
  await page.locator(HISTORY_ROWS).evaluateAll((rows, name) => {
    for (const row of rows) row.setAttribute(name, "");
  }, EARLIER);
  return press(page, searches[0], "search-failed");
}

/** The account the open eStatement form is for, as its select names it. */
const chosenAccount = (page) =>
  named(
    "account-missing",
    page.locator(STATEMENT_FORM).locator("select#stmtAcct").inputValue({ timeout: 3_000 }),
  );

/** The eStatement form's date range, then its own "View eStatement". */
async function listStatements(page, from, to) {
  const options = { timeout: 3_000 };
  const form = page.locator(STATEMENT_FORM);
  const chosen = await chosenAccount(page);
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
    ["stmtToDate", to],
  ]) {
    const field = form.locator(`#${id}`);
    await named("date-failed", field.fill(day(new Date(date)), options));
    await named("date-failed", field.press("Tab", options));
  }
  const views = [];
  // By its address: the date picker's own links come and go meanwhile.
  const targets = ["href", "onclick", "formaction"].map(
    (name) => `[${name}*="viewStmt_processSubmit.action"]:visible`,
  );
  for (const button of await page.locator(targets.join()).all()) {
    const label = await button.evaluate((node) => node.textContent?.trim() || node.value || "");
    if (/^view\b.*\be-?statements?\b/isu.test(label) && !ORDER.test(label)) views.push(button);
  }
  if (views.length !== 1) throw new StepEnd(views.length === 0 ? "view-missing" : "view-ambiguous");
  if ((await press(page, views[0], "view-failed", OPEN_TIMEOUT_MS)) !== "opened")
    throw new StepEnd("unanswered");
  // The list is of the account the form was opened for.
  if ((await chosenAccount(page)) !== chosen) throw new StepEnd("account-changed");
}

/**
 * Clicks, then waits for the new page (`opened`), or for the answer the page
 * shows inside itself (`stayed`).
 */
async function press(page, button, failure, timeout = STEP_TIMEOUT_MS) {
  const wait = { timeout };
  // A new document, not a changed fragment: `href="#"` only moves within the page.
  const loaded = page.waitForEvent("domcontentloaded", wait).then(
    () => "opened",
    () => "unanswered",
  );
  const replied = page
    .waitForRequest((request) => kindOf(request.url()) === "history", wait)
    .then((request) => request.response())
    .then(
      // A redirect goes on to the answer, or to the login.
      (response) => (response ? (response.status() < 400 ? "stayed" : "unanswered") : loaded),
      () => loaded,
    );
  await named(failure, click(button));
  return Promise.race([loaded, replied]);
}

/**
 * Clicks until the button itself gets the click. When the page moves at that
 * moment, as when its date picker goes away, the click lands beside it, and
 * with `noWaitAfter`, which a slow answer needs, Playwright does not say so.
 * It holds on to the one element: another that took its place is not clicked.
 */
async function click(button) {
  const options = { timeout: 3_000 };
  const node = await button.elementHandle(options);
  const seen = await node.evaluateHandle((element) => {
    const clicks = [];
    element.addEventListener("click", () => clicks.push(true), { capture: true, once: true });
    return clicks;
  });
  const isSeen = () => seen.evaluate(({ length }) => length > 0);
  for (let tries = 0; tries < 3; tries += 1) {
    await node.click({ ...options, noWaitAfter: true });
    // Once the click loads a new document, the old one no longer answers.
    if (await within(isSeen(), INSPECT_TIMEOUT_MS, true)) return;
  }
  throw new Error("The button did not get the click.");
}
