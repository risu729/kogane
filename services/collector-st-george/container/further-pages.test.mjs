import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chromium } from "playwright";
import { readState } from "./browser.mjs";
import { extractAccountDetails } from "./extract.mjs";
import { mayLoad, openFurtherPages } from "./further-pages.mjs";
import { createStructureReader, stepLine } from "./structure.mjs";

const origin = "https://ibanking.stgeorge.com.au";
const run = { runId: "11111111-1111-4111-8111-111111111111", invocation: "abc123" };
const at = Date.UTC(2026, 11, 25);
let browser;
before(async () => {
  browser = await chromium.launch({
    headless: true,
    proxy: { server: "http://127.0.0.1:9" },
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
  });
});
after(async () => {
  await browser?.close();
});

const keyOf = (number) =>
  createHash("sha256").update(["st-george", "123456", number].join("\0")).digest("hex");
const KEY = keyOf("12345678");
const row = (cells) => `<tr>${cells.map((cell) => `<td>${cell}</td>`).join("")}</tr>`;
const balance = (name, amount) => row(["", name, "", "", "", amount]);
const HEAD = `<thead><tr>${["Date", "Description", "Category", "Debit", "Credit", "Balance"]
  .map((name) => `<th>${name}</th>`)
  .join("")}</tr></thead>`;
/** What the bank writes for a range: newest first, between the balances around it. */
const answered = (rows, [closing, opening] = ["$4.00", "$10.00"]) =>
  balance("Closing Balance", closing) + rows.join("") + balance("Opening Balance", opening);
const NOTHING = row(["No transactions found"]);
/** A synthetic account page: tabs, a date-range form and the view links. */
const details = ({ rows = "", search = "<button>Search</button>", links = "" } = {}) => `
  <div id="transhisttabs"><a href="#transaction-date-range"
    onclick="document.getElementById('transaction-date-range').hidden=false;return false">Select a date range</a></div>
  <div id="accountDetailWrap"><dl><dt class="bsb-number">BSB</dt><dd>123-456</dd>
    <dt class="account-number">Account</dt><dd>12345678</dd></dl>
  <div id="transaction-date-range" ${rows ? "" : "hidden"}>
    <form method="post" action="/ibank/accountDetails.action?index=0">
      <input id="acctDetDateFrom" name="dateFrom"><input id="acctDetDateTo" name="dateTo">${search}</form>
    <p>You can see up to 500 transactions from the last 7 years. Showing 1 to 25 of 60</p>
    <table id="txnHistoryTable">${HEAD}<tbody>${rows}</tbody></table></div></div>${links}`;
const LINKS = `<a id="acctDetEStatement" href="/ibank/viewStmt_processSelectedAcct.action?newPage=true&index=0">View</a>`;
/** The eStatement form as observed: two choices, two dates, and a link that submits it. */
const statementForm = (
  view = "View eStatement",
  { id = "viewStmt_processSelectedAcct", account = "0", table = "" } = {},
) => `
  <form id="${id}" method="post" action="/ibank/viewStmt_processSelectedAcct.action">
    <select id="stmtAcct" name="acctIndex">${["0", "1"].map(
      (value) => `<option value="${value}"${value === account ? " selected" : ""}>Name</option>`,
    )}</select>${table}
    <input type="radio" name="stmtType" id="t0" value="0" checked><label for="t0">Last eStatement</label>
    <input type="radio" name="stmtType" id="t1" value="1"><label for="t1">Select a date range</label>
    <input id="stmtFromDate" name="dateFrom"><input id="stmtToDate" name="dateTo">
    <a href="javascript:void 0" onclick="const f=document.getElementById('${id}');f.action='/ibank/viewStmt_processSubmit.action';f.submit()">${view}</a>
    <a href="/ibank/orderAccountStatement.do">Order a statement</a></form>`;
/** A search that asks in the background and writes the rows into the page, as the bank's does. */
const searchIn = (delay) => `<a href="#" onclick="
  fetch('/ibank/showTransactionHistory.action', { method: 'POST', body: new URLSearchParams(new FormData(this.closest('form'))) })
    .then((answer) => answer.text())
    .then((rows) => setTimeout(() => { document.querySelector('#txnHistoryTable tbody').innerHTML = rows; }, ${delay}));
  return false">Search</a>`;
const backgroundSearch = searchIn(300);
/** The days a search asked for, as `YYYY-MM-DD`. */
const asked = (body) =>
  ["dateFrom", "dateTo"].map((name) =>
    new URLSearchParams(body).get(name).split("/").reverse().join("-"),
  );
/** A bank that answers a search in the page with what `rows` writes for its two days. */
const searched =
  (rows, page = { search: backgroundSearch }) =>
  (_method, url, body) =>
    url.pathname.endsWith("showTransactionHistory.action")
      ? { body: rows(...asked(body)) }
      : { body: details(page) };
/** Opens the further pages of a synthetic bank whose pages `answer` writes. */
async function open(
  answer,
  {
    accounts = 1,
    until = 30_000,
    clock = at,
    onRead,
    sentOn,
    startOn,
    archive = { stored: [], missing: [], walked: {} },
    inspect = (page) => page.evaluate(readState),
  } = {},
) {
  const context = await browser.newContext();
  try {
    const requests = [];
    await context.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      requests.push(
        [request.method(), url.pathname, request.postData()].filter((part) => part).join(" "),
      );
      const { body, lost, ...rest } = await answer(request.method(), url, request.postData());
      if (lost) return route.abort();
      // Each account's page names its own number.
      const index = Number(url.searchParams.get("index"));
      const own = url.pathname.endsWith("accountDetails.action") && index > 0;
      await route.fulfill({
        contentType: "text/html",
        ...rest,
        ...(body !== undefined && {
          body: own ? body.replace("12345678", `1234567${index}`) : body,
        }),
      });
    });
    const page = await context.newPage();
    if (sentOn) {
      // Playwright's routes do not see where a redirect leads.
      const bank = await context.newCDPSession(page);
      bank.on("Fetch.requestPaused", ({ requestId }) => {
        const responseHeaders = Object.entries(sentOn.headers ?? {}).map(([name, value]) => ({
          name,
          value,
        }));
        void bank.send("Fetch.fulfillRequest", {
          requestId,
          responseCode: sentOn.status,
          responseHeaders,
        });
      });
      await bank.send("Fetch.enable", { patterns: [{ urlPattern: "*/error.action*" }] });
    }
    if (startOn !== undefined)
      await page.goto(`${origin}/ibank/accountDetails.action?index=${startOn}`);
    const lines = [];
    const { histories, statements } = await openFurtherPages(
      page,
      Array.from({ length: accounts }, (_, index) => ({
        accountKey: keyOf(index === 0 ? "12345678" : `1234567${index}`),
        href: `${origin}/ibank/accountDetails.action?index=${index}`,
      })),
      {
        extract: extractAccountDetails,
        inspect,
        read: async (current, where) => {
          await createStructureReader(run, (line) => lines.push(line))(current, where);
          await onRead?.(current, where);
        },
        report: (step) => lines.push(stepLine(run, step)),
        deadlineAt: clock + until,
        now: () => clock,
        archive,
      },
    );
    // Once the look is over, the browser sends nothing more.
    await page.goto(origin + "/ibank/accountDetails.action?index=9").catch(() => {});
    const parsed = lines.map((line) => JSON.parse(line));
    return {
      requests,
      histories,
      statements,
      parsed,
      text: lines.join("\n"),
      steps: parsed
        .filter(({ part }) => part === "step")
        .map(({ page: name, outcome }) => [name, outcome]),
    };
  } finally {
    await context.close();
  }
}

const ROWS = [
  row(["03/06/2024", "Bonus interest", "", "", "$1.00", "$4.00"]),
  row(["02/06/2024", "Shop B", "Food", "$3.00", "", "$3.00"]),
  row(["01/06/2024", "Shop A", "Food", "$4.00", "", "$6.00"]),
];

test("the seven years of history are searched once and read, then the eStatements opened", async () => {
  const { requests, histories, steps, text } = await open((method, url) => ({
    body: url.pathname.endsWith("accountDetails.action")
      ? details({ links: LINKS, rows: method === "POST" ? answered(ROWS) : "" })
      : "<h1>Page</h1>",
  }));
  assert.deepEqual(requests, [
    "GET /ibank/accountDetails.action",
    "POST /ibank/accountDetails.action dateFrom=25%2F12%2F2019&dateTo=25%2F12%2F2026",
    "GET /ibank/viewStmt_processSelectedAcct.action",
  ]);
  assert.deepEqual(steps, [
    ["account-details-again", "opened"],
    ["history", "opened"],
    ["statements", "account-missing"],
  ]);
  const [{ accountKey, transactions, ...history }] = histories;
  assert.match(accountKey, /^[a-f0-9]{64}$/u);
  assert.deepEqual(history, {
    historyState: "observed",
    openingBalanceText: "$10.00",
    closingBalanceText: "$4.00",
    historyFrom: "2019-12-25",
    historyTo: "2026-12-25",
  });
  assert.deepEqual(
    transactions.map(({ dateText, creditText }) => [dateText, creditText]),
    [
      ["03/06/2024", "$1.00"],
      ["02/06/2024", ""],
      ["01/06/2024", ""],
    ],
  );
  for (const value of ["Shop", "Food", "4.00", "06/2024", "2024", "Bonus"])
    assert.ok(!text.includes(value), value);
});

test("the history of every account is read before any eStatement page", async () => {
  const { steps, histories } = await open(
    (method, url) => ({
      body: url.pathname.endsWith("accountDetails.action")
        ? details({
            links: LINKS,
            rows: method === "POST" ? answered(ROWS) : "",
          })
        : "<h1>Page</h1>",
    }),
    { accounts: 2 },
  );
  assert.deepEqual(
    steps.map(([name]) => name),
    [...["account-details-again", "history", "account-details-again", "history"], "statements"],
  );
  assert.equal(histories.filter(Boolean).length, 2);
});

test("the day is the bank's, not the clock's", async () => {
  const { requests } = await open(
    (method) => ({ body: details({ rows: method === "POST" ? answered(ROWS) : "" }) }),
    { clock: Date.UTC(2026, 11, 24, 13, 30) },
  );
  assert.match(requests[1], /dateFrom=25%2F12%2F2019&dateTo=25%2F12%2F2026$/u);
});

test("an order, another site and an unknown address are never loaded", () => {
  for (const [method, path, allowed] of [
    ["GET", "/ibank/viewStmt_processSelectedAcct.action?newPage=true&index=0", true],
    ["GET", "/ibank/viewStmt_list.action;jsessionid=AB12", true],
    ["POST", "/ibank/accountDetails.action?index=1", true],
    ["POST", "/ibank/viewStmt_processSelectedAcct.action", false],
    ["GET", "/ibank/viewStmt_requestStatement.action", false],
    ["GET", "/ibank/viewStmt_confirm.action", false],
    ["GET", "/ibank/viewStmt_cancelEStatement.action", false],
    ["GET", "/ibank/viewStmt_list.action?action=acceptTerms", false],
    ["GET", "/ibank/viewStmt_list.action?action=%61cceptTerms", false],
    ["GET", "/ibank/viewStmt_optIn.action", false],
    ["GET", "/ibank/viewStmt_switchToPaperless.action", false],
    ["GET", "/ibank/accountDetails.action;x/closeAccount.action?index=0", false],
    ["GET", "/ibank/viewStmt_%63onfirm.action", false],
    ["GET", "/ibank/accountDetails.action?index=1&action=close", false],
    ["GET", "/ibank/openTermDeposit.action", false],
    ["GET", "/ibank/processLogoff.html", false],
    ["POST", "/ibank/disputeCCTransaction.html", false],
    ["POST", "/ibank/viewStmt_processSubmit.action?token=x7Pay2", true],
    ["GET", "/ibank/viewStmt_processSubmit.action", false],
    ["POST", "/ibank/viewStmt_processSubmit.action?confirm=1", false],
    ["POST", "/ibank/viewStmt_processSubmit.action?mode=order", false],
    ["POST", "/ibank/viewStmt_processSubmit.action?mode=order_paper1", false],
    ["POST", "/ibank/viewStmt_processSubmit.action?mode=requestPaperStatementNow", false],
    ["POST", "/ibank/orderAccountStatement.do", false],
    ["GET", "/ibank/orderAccountStatement.do", false],
    // The search itself, but only from within the page.
    ["POST", "/ibank/showTransactionHistory.action", false],
  ])
    assert.equal(mayLoad(method, origin + path), allowed, `${method} ${path}`);
  assert.equal(mayLoad("GET", "https://www.stgeorge.com.au/ibank/viewStmt_list.action"), false);
  assert.equal(mayLoad("GET", "not an address"), false);
});

test("a history that fills one answer is asked for again in halves", async () => {
  // One row a day, newest first, ending on 25/12/2026.
  const days = Array.from({ length: 700 }, (_, index) =>
    new Date(at - index * 86_400_000).toISOString().slice(0, 10),
  );
  const { requests, histories, steps } = await open(
    searched((from, to) => {
      const found = days.filter((day) => from <= day && day <= to).slice(0, 500);
      if (found.length === 0) return NOTHING;
      return answered(
        found.map((day) =>
          row([day.split("-").reverse().join("/"), "Shop A", "", "$1.00", "", "$5.00"]),
        ),
        ["$4.00", "$0.00"],
      );
    }),
  );
  assert.deepEqual(steps[1], ["history", "opened"]);
  const [history] = histories;
  assert.deepEqual(
    history.transactions.map(({ dateText }) => dateText.split("/").reverse().join("-")),
    days,
  );
  assert.deepEqual([history.historyFrom, history.historyTo], ["2019-12-25", "2026-12-25"]);
  const ranges = requests
    .filter((request) => request.includes("showTransactionHistory"))
    .map((request) => asked(request.split(" ").at(-1)));
  assert.deepEqual(ranges[0], ["2019-12-25", "2026-12-25"]);
  // The answered ranges meet without a gap or a shared day.
  const answeredRanges = ranges
    .filter(([from, to]) => days.filter((day) => from <= day && day <= to).length < 500)
    .toReversed();
  assert.equal(answeredRanges[0][0], "2019-12-25");
  assert.equal(answeredRanges.at(-1)[1], "2026-12-25");
  for (const [index, [from]] of answeredRanges.slice(1).entries())
    assert.equal(Date.parse(from) - Date.parse(answeredRanges[index][1]), 86_400_000);
});

test("an answer that is not a whole history is left out and described", async () => {
  const bad = (change) => answered([ROWS[0], change(ROWS[1])]);
  for (const [rows, outcome] of [
    [NOTHING, "history-empty"],
    [ROWS.join(""), "history-unreadable"],
    [balance("Closing Balance", "$4.00") + ROWS.join(""), "history-unreadable"],
    [bad((text) => text.replace("02/06/2024", "02/06/2018")), "history-unreadable"],
    // The Worker would refuse the whole snapshot for one of these.
    ...[
      ["$3.00", "$3.00 CR"],
      ["$3.00", "-$3.00"],
      ["$3.00", "$9,999,999,999,999.00"],
      ["02/06/2024", "31/06/2024"],
      ["Shop B", "Shop \u0001"],
      ["Shop B", "x".repeat(4_097)],
      ["Food", "x".repeat(257)],
    ].map(([from, to]) => [bad((text) => text.replace(from, () => to)), "history-unexpected"]),
  ]) {
    const { histories, steps, parsed } = await open(searched(() => rows));
    assert.deepEqual(steps[1], ["history", outcome]);
    assert.deepEqual(histories, [undefined]);
    assert.ok(parsed.some(({ page, part }) => page === "history" && part === "tables"));
  }
});

/** An account with 700 days of a row each; `older` answers a search that ends before them. */
const splitHistory = (older, opening = "$0.00") =>
  searched(
    (from, to) => {
      if (to < "2025-01-01") return older;
      const days = Array.from({ length: 700 }, (_, index) =>
        new Date(at - index * 86_400_000).toISOString().slice(0, 10),
      ).filter((day) => from <= day && day <= to);
      return answered(
        days
          .slice(0, 500)
          .map((day) =>
            row([day.split("-").reverse().join("/"), "Shop A", "", "$1.00", "", "$5.00"]),
          ),
        ["$4.00", opening],
      );
    },
    { search: searchIn(20) },
  );

test("a part without rows is taken only where the account starts at zero", async () => {
  for (const [opening, notice, outcome] of [
    ["$0.00", NOTHING, "opened"],
    ["$0.00", balance("Closing Balance", "$0.00") + balance("Opening Balance", "$0.00"), "opened"],
    ["$7.00", NOTHING, "history-part-empty"],
    ["$7.00", "", "history-part-empty"],
  ]) {
    const { steps, histories } = await open(splitHistory(notice, opening));
    assert.deepEqual(steps[1], ["history", outcome]);
    assert.equal(histories[0] !== undefined, outcome === "opened");
  }
});

test("a newest part without rows is not taken for an idle account", async () => {
  const { steps } = await open(
    searched(
      (from, to) =>
        from > "2023-01-01"
          ? NOTHING
          : answered(
              Array(to > "2024-01-01" ? 500 : 10).fill(
                row(["01/06/2021", "Shop A", "", "$1.00", "", "$5.00"]),
              ),
            ),
      { search: searchIn(20) },
    ),
  );
  assert.deepEqual(steps[1], ["history", "history-part-empty"]);
});

test("a day with too many transactions and too long a history are left out", async () => {
  const many = (count) => (from, to) =>
    answered(
      Array(count(from, to)).fill(
        row([to.split("-").reverse().join("/"), "Shop A", "", "$1.00", "", "$5.00"]),
      ),
    );
  for (const [count, outcome] of [
    [() => 500, "history-cut"],
    [
      (from, to) => (Date.parse(to) - Date.parse(from) > 200 * 86_400_000 ? 500 : 400),
      "history-long",
    ],
  ]) {
    const { steps, histories } = await open(searched(many(count), { search: searchIn(5) }));
    assert.deepEqual(steps[1], ["history", outcome]);
    assert.deepEqual(histories, [undefined]);
  }
});

test("rows that stood in the panel before the search are not its answer", async () => {
  const page = { search: backgroundSearch, rows: answered(ROWS.slice(0, 1)) };
  const { histories } = await open(searched(() => answered(ROWS), page));
  assert.equal(histories[0].transactions.length, 3);
});

test("the page's own first view is waited for, not taken for the answer", async () => {
  const firstView = `<script>fetch("/ibank/showTransactionHistory.action", { method: "POST" })
    .then((answer) => answer.text())
    .then((rows) => { document.querySelector("#txnHistoryTable tbody").innerHTML = rows; });</script>`;
  const { histories } = await open(async (_method, url, body) => {
    if (!url.pathname.endsWith("showTransactionHistory.action"))
      return { body: details({ search: backgroundSearch, links: firstView }) };
    // Slower than the time the rows of a search may take.
    if (!body) await new Promise((resolve) => setTimeout(resolve, 5_000));
    return { body: answered(body ? ROWS : ROWS.slice(0, 1)) };
  });
  assert.equal(histories[0].transactions.length, 3);
});

test("a search the bank answers with an error is no empty history", async () => {
  const { steps } = await open((_method, url) =>
    url.pathname.endsWith("showTransactionHistory.action")
      ? { status: 500, body: NOTHING }
      : { body: details({ search: backgroundSearch }) },
  );
  assert.deepEqual(steps[1], ["history", "unanswered"]);
});

test("a search refused or sent to the login in the background ends the look", async () => {
  const to = (location) => ({ status: 302, headers: { location } });
  for (const [answers, outcome] of [
    [{ search: { status: 429, body: "{}" } }, "http-denied"],
    [{ search: to("/ibank/loginPage.action") }, "session-expired"],
    [
      { search: to("/ibank/error.action"), error: to("/ibank/loginPage.action") },
      "session-expired",
    ],
    [{ search: to("/ibank/error.action"), error: { status: 403, body: "" } }, "http-denied"],
  ]) {
    const { requests, steps } = await open(
      (_method, url) =>
        url.pathname.endsWith("showTransactionHistory.action")
          ? answers.search
          : { body: details({ search: backgroundSearch }) },
      { accounts: 2, sentOn: answers.error },
    );
    assert.deepEqual(steps, [
      ["account-details-again", "opened"],
      ["history", outcome],
    ]);
    assert.equal(requests.length, 2);
  }
});

test("the eStatements of the last two years are asked for with the form's own button", async () => {
  const { requests, steps, parsed } = await open((method, url) => ({
    body: url.pathname.endsWith("accountDetails.action")
      ? details({ links: LINKS })
      : method === "POST"
        ? '<table><tr><td>01/06/2024</td></tr></table><a href="/ibank/viewStmt_open.action?id=1">PDF</a>'
        : statementForm(),
  }));
  assert.equal(
    requests.at(-1),
    "POST /ibank/viewStmt_processSubmit.action acctIndex=0&stmtType=1&dateFrom=25%2F01%2F2025&dateTo=25%2F12%2F2026",
  );
  assert.deepEqual(steps.slice(-2), [
    ["statements", "opened"],
    ["statement-list", "account-missing"],
  ]);
  const described = parsed.filter(({ page }) => page === "statement-list");
  assert.deepEqual(described.find(({ part }) => part === "links").items[0].routes, [
    { path: "/ibank/viewStmt_open.action", query: ["id"] },
  ]);
});

test("a date picker that comes and goes does not hold up the button", async () => {
  // Leaving a date field shows a picker full of links, which goes away by itself
  // or just before or during the click: that moves the button from the mouse.
  for (const goes of [
    "setTimeout(() => picker.remove(), 60)",
    'addEventListener("mousemove", () => picker.remove(), true)',
    'addEventListener("pointerdown", () => picker.remove(), true)',
  ]) {
    const picker = `<div id="picker" hidden>${"<a href='#'>1</a>".repeat(40)}</div>
      ${statementForm()}<script>
      document.getElementById("stmtToDate").onblur = () => {
        const picker = document.getElementById("picker");
        if (!picker) return;
        picker.hidden = false;
        ${goes};
      };</script>`;
    const { requests, steps } = await open((method, url) => ({
      body: url.pathname.endsWith("accountDetails.action")
        ? details({ links: LINKS })
        : method === "POST"
          ? statementForm()
          : picker,
    }));
    assert.deepEqual(steps.at(-1), ["statement-list", "list-empty"]);
    assert.equal(
      requests.filter((request) => request.includes("viewStmt_processSubmit")).length,
      1,
    );
  }
});

test("a button that another took the place of is not pressed", async () => {
  const swapped = `<script>
    const listen = EventTarget.prototype.addEventListener;
    EventTarget.prototype.addEventListener = function (type, ...rest) {
      listen.call(this, type, ...rest);
      if (type === "click" && this.tagName === "A") this.replaceWith(this.cloneNode(true));
    };</script>`;
  const { requests, steps } = await open((method, url) => ({
    body: url.pathname.endsWith("accountDetails.action")
      ? details({ links: LINKS })
      : statementForm() + swapped,
  }));
  assert.deepEqual(steps.at(-1), ["statement-list", "view-failed"]);
  assert.equal(requests.filter((request) => request.includes("viewStmt_processSubmit")).length, 0);
});

const PDF = "%PDF-1.4 Shop A";
/**
 * A bank with statements of these days (`YYYY-MM-DD`), or of each account's own
 * (`{ 0: […], 1: […] }`): a search lists those in its range, and `file` answers
 * what each of them gives.
 */
function statementBank(
  days,
  {
    file = () => ({ contentType: "application/pdf", body: PDF }),
    list = (html) => html,
    rows = "",
  } = {},
) {
  const ranges = [];
  const read = [];
  let listed = [];
  const of = (account) => (Array.isArray(days) ? days : days[account]);
  const words = (day) =>
    new Intl.DateTimeFormat("en-GB", { dateStyle: "long", timeZone: "UTC" }).format(new Date(day));
  const answer = (method, url, body) => {
    const index = url.searchParams.get("index");
    if (url.pathname.endsWith("accountDetails.action"))
      return {
        body: details({ links: LINKS, rows: method === "POST" ? rows : "" }).replaceAll(
          "index=0",
          `index=${index}`,
        ),
      };
    if (url.pathname.endsWith("viewStmt_processStatement.action")) {
      const day = listed[Number(index)];
      read.push(day);
      return file(day);
    }
    if (method !== "POST") return { body: statementForm(undefined, { account: index }) };
    const account = new URLSearchParams(body).get("acctIndex");
    const [from, to] = asked(body);
    ranges.push([from, to]);
    listed = of(account).filter((day) => from <= day && day <= to);
    const table = listed.map(
      (day, at) =>
        `<tr><td><a href="/ibank/viewStmt_processStatement.action?newPage=true&index=${at}">
          ${words(day)}</a></td></tr>`,
    );
    return {
      body: list(
        statementForm(undefined, {
          id: "viewStmt_processSubmit",
          account,
          table: `<table><tr><td>eStatements</td></tr>${table.join("")}</table>`,
        }),
      ),
    };
  };
  return { answer, ranges, read };
}
const YEARLY = ["2026", "2025", "2024", "2023", "2022", "2021", "2020"].map(
  (year) => `${year}-06-30`,
);

test("every statement of seven years is read once, newest first, in ranges that meet", async () => {
  const bank = statementBank(YEARLY);
  const { statements, steps, text } = await open(bank.answer);
  assert.deepEqual(bank.read, YEARLY);
  assert.deepEqual(statements, {
    files: YEARLY.map((date) => ({ accountKey: KEY, date, pdf: btoa(PDF) })),
    result: "unused",
    missing: [],
    walked: { [KEY]: "2019-12-25" },
  });
  assert.deepEqual(bank.ranges, [
    ["2025-01-25", "2026-12-25"],
    ["2023-02-24", "2025-01-24"],
    ["2021-03-23", "2023-02-23"],
    // The oldest is as long as the others and may go over days already read.
    ["2019-12-25", "2021-11-25"],
  ]);
  assert.deepEqual(steps.at(-1), ["statement-files", "opened"]);
  assert.ok(!text.includes("Shop"));
});

test("a later run asks for the newest statements only and reads the new ones", async () => {
  const bank = statementBank(YEARLY);
  const archive = {
    stored: YEARLY.slice(1).map((date) => `${KEY}/${date}`),
    missing: [],
    walked: { [KEY]: "2019-12-20" },
  };
  const { statements } = await open(bank.answer, { archive });
  assert.equal(bank.ranges.length, 1);
  assert.deepEqual(bank.read, YEARLY.slice(0, 1));
  assert.equal(statements.result, "unused");
  assert.deepEqual(statements.walked, { [KEY]: "2019-12-20" });
  const again = statementBank(YEARLY);
  const whole = { ...archive, stored: YEARLY.map((date) => `${KEY}/${date}`) };
  const { statements: rest, steps } = await open(again.answer, { archive: whole });
  assert.deepEqual([again.read, rest.files, rest.result], [[], [], "unused"]);
  assert.deepEqual(steps.at(-1), ["statement-list", "opened"]);
});

test("a walk goes on where the last run ended", async () => {
  const bank = statementBank(YEARLY);
  const archive = {
    stored: YEARLY.slice(0, 3).map((date) => `${KEY}/${date}`),
    missing: [],
    walked: { [KEY]: "2023-07-24" },
  };
  const { statements } = await open(bank.answer, { archive });
  assert.deepEqual(bank.ranges[1], ["2021-08-23", "2023-07-23"]);
  assert.deepEqual(bank.read, YEARLY.slice(3));
  assert.deepEqual(statements.walked, { [KEY]: "2019-12-25" });
});

test("an account whose history starts at zero is walked back to its first transaction", async () => {
  // Its first statement is of 30 June 2025.
  const bank = statementBank(YEARLY.slice(0, 2), { rows: answered(ROWS, ["$4.00", "$0.00"]) });
  const { statements } = await open(bank.answer);
  assert.deepEqual(bank.ranges.at(-1), ["2024-06-01", "2026-05-01"]);
  assert.deepEqual(bank.read, YEARLY.slice(0, 2));
  assert.equal(statements.result, "unused");
  assert.deepEqual(statements.walked, { [KEY]: "2019-12-25" });
});

test("a statement that gives no file is not taken for stored and does not hide the others", async () => {
  const html = "<!DOCTYPE html><h1>Shop A</h1><iframe></iframe>";
  const large = { contentType: "application/pdf", body: PDF.padEnd(2 * 1024 * 1024 + 1) };
  for (const [bad, outcome] of [
    [{ body: html }, "file-html"],
    [{ contentType: "application/json", body: "{}" }, "file-other"],
    [{ status: 404, body: "<html>Shop A" }, "file-refused"],
    [large, "file-large"],
  ]) {
    const bank = statementBank(YEARLY, {
      file: (day) => (day === YEARLY[0] ? bad : { contentType: "application/pdf", body: PDF }),
    });
    const { steps, statements, text } = await open(bank.answer);
    assert.ok(steps.some(([page, ended]) => page === "statement-files" && ended === outcome));
    assert.deepEqual(statements.files.map(({ date }) => date).sort(), YEARLY.slice(1).sort());
    assert.deepEqual(
      [statements.result, statements.missing, statements.walked],
      ["in_use", [`${KEY}/${YEARLY[0]}`], { [KEY]: "2019-12-25" }],
    );
    assert.ok(!text.includes("Shop"));
  }
});

const keysOf = (days, key = KEY) => days.map((date) => `${key}/${date}`);
/** The next run's archive, as the Worker's `archiveWith` makes it. */
const nextArchive = (archive, { files, missing, walked }) => {
  const stored = [
    ...archive.stored,
    ...files.map(({ accountKey, date }) => `${accountKey}/${date}`),
  ];
  return {
    stored,
    missing: [...new Set([...archive.missing, ...missing])].filter((key) => !stored.includes(key)),
    walked: { ...archive.walked, ...walked },
  };
};
const pdf = { contentType: "application/pdf", body: PDF };

test("a statement that could not be got is asked for again last, however old", async () => {
  const archive = {
    stored: keysOf(YEARLY.slice(1, 5)),
    missing: keysOf([YEARLY[0], ...YEARLY.slice(5)]),
    walked: { [KEY]: "2025-12-01" },
  };
  const bank = statementBank(YEARLY, {
    file: (day) => (day === YEARLY[5] ? { status: 503 } : pdf),
  });
  const { statements } = await open(bank.answer, { archive });
  // Which of them comes first changes by the day.
  assert.deepEqual(bank.read, [YEARLY[5], YEARLY[0], YEARLY[6]]);
  // The walk ends before any of them is asked for.
  assert.deepEqual(bank.ranges.slice(-3), [
    ["2021-06-30", "2023-05-30"],
    ["2026-06-30", "2026-12-25"],
    ["2020-06-30", "2022-05-30"],
  ]);
  assert.equal(statements.result, "unreadable");
  const next = nextArchive(archive, statements);
  assert.deepEqual(next.missing, keysOf([YEARLY[5]]));
  const later = await open(statementBank(YEARLY).answer, { archive: next });
  assert.deepEqual([later.statements.files.length, later.statements.result], [1, "unused"]);
  // One the bank no longer lists stays missing.
  const gone = await open(statementBank(YEARLY.slice(0, 5)).answer, { archive: next });
  assert.equal(gone.statements.result, "unreadable");
});

test("a statement that could not be got is asked for again though the walk does not end", async () => {
  // The bank keeps none before 2024 and does not say so in a known way.
  const bank = statementBank(YEARLY.slice(0, 3));
  const archive = {
    stored: keysOf(YEARLY.slice(1, 3)),
    missing: keysOf(YEARLY.slice(0, 1)),
    walked: { [KEY]: "2023-02-24" },
  };
  const { steps, statements } = await open(bank.answer, { archive });
  assert.ok(steps.some(([, outcome]) => outcome === "list-empty"));
  assert.deepEqual([bank.read, statements.files.length], [YEARLY.slice(0, 1), 1]);
});

test("none that cannot be got keeps the others from being asked for again", async () => {
  // The bank does not list the first and always refuses the third.
  const [gone, near] = ["2026-12-01", "2025-12-31"];
  let archive = {
    stored: keysOf([...YEARLY.slice(1, 3), ...YEARLY.slice(4)]),
    missing: keysOf([gone, near, YEARLY[0], YEARLY[3]]),
    walked: { [KEY]: "2019-12-20" },
  };
  const bank = statementBank([YEARLY[0], near, ...YEARLY.slice(1)], {
    file: (day) => (day === YEARLY[0] ? { status: 403 } : pdf),
  });
  for (const day of [0, 1, 2, 3]) {
    const { statements } = await open(bank.answer, { archive, clock: at + day * 86_400_000 });
    archive = nextArchive(archive, statements);
    assert.equal(statements.result, "unreadable");
  }
  assert.deepEqual(archive.missing, keysOf([gone, YEARLY[0]]));
});

test("another account comes first the next day", async () => {
  for (const [day, first] of [
    [0, "12345678"],
    [1, "12345671"],
  ]) {
    const bank = statementBank({ 0: YEARLY, 1: YEARLY });
    const { statements } = await open(bank.answer, {
      accounts: 2,
      clock: at + day * 86_400_000,
    });
    assert.equal(statements.files[0].accountKey, keyOf(first));
    assert.equal(statements.result, "unused");
  }
});

test("a statement whose page could not be checked, or is an error's, is not one without a file", async () => {
  const page = { body: "<!DOCTYPE html><h1>Page</h1>" };
  const moved = { status: 302, headers: { location: "/ibank/error.action" } };
  for (const [bad, inspect] of [
    [page, async (tab) => (tab.url().includes("processStatement") ? { reason: "unreadable" } : {})],
    [moved, undefined],
  ]) {
    const bank = statementBank(YEARLY, { file: (day) => (day === YEARLY[0] ? bad : pdf) });
    const { statements } = await open(bank.answer, { inspect });
    assert.deepEqual(
      [statements.result, statements.missing],
      ["unreadable", keysOf(YEARLY.slice(0, 1))],
    );
  }
});

test("a statement the bank does not answer for does not hold up the others", async () => {
  const error = { body: "<!DOCTYPE html><h1>Request error</h1>" };
  const page = { body: "<!DOCTYPE html><h1>Page</h1>" };
  for (const answers of [
    [{ status: 503, body: "" }],
    [{ lost: true }],
    // What its page shows once it is opened.
    [error, error],
    [page, { status: 503, body: "" }],
    [page, { lost: true }],
    [page, pdf],
  ]) {
    const left = [...answers];
    const bank = statementBank(YEARLY, {
      file: (day) => (day === YEARLY[0] ? left.shift() : pdf),
    });
    const { statements, steps } = await open(bank.answer);
    assert.deepEqual(left, []);
    // The next page opens at once.
    const pages = steps.filter(([name]) => ["statements", "statement-list"].includes(name));
    assert.ok(pages.every(([, end]) => end === "opened"));
    assert.deepEqual(statements.files.map(({ date }) => date).sort(), YEARLY.slice(1).sort());
    assert.deepEqual(
      [statements.result, statements.missing, statements.walked],
      ["unreadable", keysOf([YEARLY[0]]), { [KEY]: "2019-12-25" }],
    );
  }
});

test("a login or a refusal in place of a file ends the look, and the next run goes past it", async () => {
  const login = '<input name="userId"><input name="securityNumber"><input name="password">';
  for (const [bad, outcome] of [
    [{ status: 403, body: "" }, "http-denied"],
    [{ status: 429, body: "" }, "http-denied"],
    [{ body: `<!DOCTYPE html>${login}` }, "session-expired"],
  ]) {
    const bank = statementBank(YEARLY, { file: (day) => (day === YEARLY[0] ? bad : pdf) });
    const { steps, statements } = await open(bank.answer);
    assert.deepEqual(steps.at(-1), ["statement-files", outcome]);
    assert.deepEqual(
      [statements.result, statements.missing, statements.walked],
      ["unreadable", keysOf([YEARLY[0]]), {}],
    );
    const archive = nextArchive({ stored: [], missing: [], walked: {} }, statements);
    const next = await open(bank.answer, { archive });
    assert.deepEqual(next.steps.at(-1), ["statement-files", outcome]);
    const all = nextArchive(archive, next.statements);
    assert.deepEqual(all.stored.sort(), keysOf(YEARLY.slice(1)).sort());
    assert.deepEqual(
      [next.statements.result, all.missing, all.walked],
      ["unreadable", keysOf([YEARLY[0]]), { [KEY]: "2019-12-25" }],
    );
  }
});

test("each account keeps its own statements, and every newest range comes first", async () => {
  const half = YEARLY.map((day) => day.replace("06-30", "03-31"));
  const bank = statementBank({ 0: YEARLY, 1: half });
  const { statements } = await open(bank.answer, { accounts: 2 });
  const other = keyOf("12345671");
  for (const [key, days] of [
    [KEY, YEARLY],
    [other, half],
  ])
    assert.deepEqual(
      statements.files.filter(({ accountKey }) => accountKey === key).map(({ date }) => date),
      days,
    );
  assert.deepEqual(bank.ranges.slice(0, 2), Array(2).fill(["2025-01-25", "2026-12-25"]));
  assert.equal(statements.result, "unused");
  assert.deepEqual(statements.walked, { [KEY]: "2019-12-25", [other]: "2019-12-25" });
  // The account that was walked less goes on first, and one alone is not all.
  const archive = {
    stored: [],
    missing: [],
    walked: { [other]: "2025-01-25", [KEY]: "2019-12-25" },
  };
  const late = statementBank({ 0: YEARLY, 1: half.slice(0, 2) });
  const cut = await open(late.answer, { accounts: 2, archive });
  assert.equal(cut.statements.files.length, 4);
  assert.equal(cut.statements.result, "unreadable");
  assert.deepEqual(cut.statements.walked, { [KEY]: "2019-12-25", [other]: "2025-01-25" });
});

test("no file is read before each account has shown its own choice", async () => {
  for (const [shown, outcome] of [
    [{ 0: "0", 1: "0" }, "account-changed"],
    [{ 0: "1", 1: "1" }, "account-changed"],
    [{ 0: "0" }, "account-missing"],
    [{ 1: "1" }, "account-missing"],
  ]) {
    const bank = statementBank({ 0: YEARLY, 1: YEARLY });
    const { statements, steps } = await open(
      (method, url, body) => {
        if (url.pathname.endsWith("viewStmt_processSelectedAcct.action")) {
          const account = shown[url.searchParams.get("index")];
          if (account === undefined) return { body: "<h1>Page</h1>" };
          url.searchParams.set("index", account);
        }
        return bank.answer(method, url, body);
      },
      { accounts: 2 },
    );
    assert.equal(steps.at(-1)[1], outcome);
    assert.deepEqual([bank.ranges, bank.read], [[], []]);
    assert.deepEqual(statements, { files: [], result: "unreadable", missing: [], walked: {} });
  }
});

test("an account page of another account is not searched", async () => {
  const { histories, steps, statements } = await open(() => ({
    body: details({ links: LINKS, rows: answered(ROWS) }).replace("12345678", "87654321"),
  }));
  assert.deepEqual(steps, [
    ["account-details-again", "account-changed"],
    ["statements", "link-missing"],
  ]);
  assert.deepEqual(histories, [undefined]);
  assert.deepEqual(statements, { files: [], result: "unreadable", missing: [], walked: {} });
});

test("without an archive no statement is asked for and none is answered", async () => {
  const bank = statementBank(YEARLY);
  const { statements, requests } = await open(bank.answer, { archive: null });
  assert.equal(statements, undefined);
  assert.ok(!requests.some((request) => request.includes("viewStmt")));
});

test("the files of one run stay under the Worker's limit, and the next run goes on", async () => {
  const body = PDF.padEnd(2 * 1024 * 1024);
  const bank = statementBank(YEARLY, { file: () => ({ contentType: "application/pdf", body }) });
  const { steps, statements } = await open(bank.answer);
  assert.deepEqual(steps.at(-1), ["statement-files", "files-full"]);
  assert.equal(statements.files.length, 3);
  assert.equal(statements.result, "unreadable");
  assert.deepEqual(statements.walked, { [KEY]: "2025-01-25" });
});

test("a list that is not the observed one is not taken for a whole one", async () => {
  const order = "/ibank/viewStmt_processStatement.action?action=order&index=0";
  for (const [list, outcome, days = YEARLY] of [
    [(html) => html, "list-empty", []],
    [(html) => html.replace("</table>", "<tr><td>None found</td></tr></table>"), "list-empty", []],
    [(html) => html.replace("</table>", "<tr><td>None found</td></tr></table>"), "list-unexpected"],
    // One that is listed but has no file of its own.
    [
      (html) => html.replace(/<a href="[^"]*processStatement[^>]*index=1">/u, "<a>"),
      "list-unexpected",
    ],
    [
      (html) => html.replace("</table>", "<tr><td>1 July 2025</td></tr></table>"),
      "list-unexpected",
    ],
    [(html) => html.replace("</table>", "</table>1 to 2 of 7"), "list-unexpected"],
    // No heading, or a statement beside the table.
    [(html) => html.replace("<tr><td>eStatements</td></tr>", ""), "list-unexpected"],
    [
      (html) =>
        `${html}<a href="/ibank/viewStmt_processStatement.action?newPage=true&index=9">x</a>`,
      "list-unexpected",
    ],
    [(html) => html.replace("</table>", "</table><table></table>"), "list-unexpected"],
    [(html) => html.replace("30 June 2026", "30 June 2026 (new)"), "list-unexpected"],
    [(html) => html.replace("30 June 2026", "31 June 2026"), "list-unexpected"],
    [(html) => html.replace("30 June 2026", "30 Jux 2026"), "list-unexpected"],
    [(html) => html.replace("30 June 2026", "30 June 2020"), "list-unexpected"],
    [(html) => html.replace("30 June 2026", "30 June 2025"), "list-unexpected"],
    [(html) => html.replace('value="0"', 'value="7"'), "account-changed"],
    [(html) => html.replace('id="stmtAcct"', ""), "account-missing"],
    [
      (html) => html.replace(/\/ibank\/viewStmt_processStatement[^"]*index=0/u, order),
      "route-refused",
    ],
  ]) {
    const bank = statementBank(days, { list });
    const { steps, statements } = await open(bank.answer);
    assert.equal(steps.at(-1)[1], outcome);
    assert.deepEqual(statements, { files: [], result: "unreadable", missing: [], walked: {} });
    assert.deepEqual(bank.read, []);
  }
});

test("one account's list that cannot be read does not cost another's", async () => {
  const bank = statementBank(YEARLY.slice(0, 2));
  const { statements } = await open(
    (method, url, body) => {
      const answer = bank.answer(method, url, body);
      return new URLSearchParams(body ?? "").get("acctIndex") === "0"
        ? { body: answer.body.replace("</table>", "</table>1 to 2 of 7") }
        : answer;
    },
    { accounts: 2 },
  );
  const other = keyOf("12345671");
  assert.deepEqual(
    statements.files.map(({ accountKey }) => accountKey),
    [other, other],
  );
  assert.deepEqual([statements.result, Object.keys(statements.walked)], ["unreadable", [other]]);
});

test("a statement sent on to an order is not followed", async () => {
  const bank = statementBank(YEARLY, {
    file: () => ({ status: 302, headers: { location: "/ibank/viewStmt_confirm.action" } }),
  });
  const { requests, steps, statements } = await open(bank.answer);
  assert.ok(steps.some(([page, end]) => page === "statement-files" && end === "route-refused"));
  assert.ok(!requests.some((request) => request.includes("confirm")));
  assert.deepEqual(statements, {
    files: [],
    result: "in_use",
    missing: keysOf(YEARLY),
    walked: { [KEY]: "2019-12-25" },
  });
});

test("the account page the run left open is not loaded again", async () => {
  const { requests, histories } = await open(
    (method, url) => ({
      body: details({ rows: method === "POST" ? answered(ROWS) : "" }).replace(
        "index=0",
        `index=${url.searchParams.get("index")}`,
      ),
    }),
    { accounts: 2, startOn: 1 },
  );
  assert.deepEqual(
    requests.map((request) => request.split(" ")[0]),
    ["GET", "POST", "GET", "POST"],
  );
  const keys = ["12345678", "12345671"].map(keyOf);
  assert.deepEqual(
    histories.map(({ accountKey }) => accountKey),
    keys,
  );
});

test("a statement form that is not the observed one is left alone", async () => {
  for (const [form, outcome] of [
    [statementForm().replace("Select a date range", "Order for a period"), "choice-missing"],
    [statementForm().replace("Select a", "Order statements for a"), "choice-missing"],
    [statementForm().replace("viewStmt_processSubmit", "viewStmt_order"), "view-missing"],
    [statementForm("Order paper statement"), "view-missing"],
    [statementForm("View and order an eStatement"), "view-missing"],
    [statementForm().replace('id="stmtToDate"', "disabled"), "date-failed"],
  ]) {
    const { requests, steps } = await open((_method, url) => ({
      body: url.pathname.endsWith("accountDetails.action") ? details({ links: LINKS }) : form,
    }));
    assert.deepEqual(steps.at(-1), ["statement-list", outcome]);
    assert.match(requests.at(-1), /^GET .*viewStmt_processSelectedAcct/u);
  }
});

test("a redirect to an unknown page is stopped and named", async () => {
  const { requests, parsed, steps } = await open(
    (_method, url) =>
      url.pathname.includes("viewStmt")
        ? {
            status: 302,
            headers: { location: "/ibank/acceptTerms.action?token=Qx7LkpTzRwvBnM2sYhUd" },
          }
        : { body: details({ links: LINKS }) },
    { accounts: 2 },
  );
  assert.ok(!requests.some((request) => request.includes("acceptTerms")));
  assert.deepEqual(
    steps.filter(([name]) => name === "statements"),
    [["statements", "route-refused"]],
  );
  assert.deepEqual(
    parsed.find(({ page, part }) => page === "statements" && part === "step").refused,
    [{ path: "/ibank/acceptTerms.action", query: ["token"] }],
  );
});

test("a search button that is missing, disabled or not the only one sends nothing", async () => {
  const { requests, steps } = await open(
    (_method, url) => ({
      body: details({
        links: "",
        search: [
          "",
          "<button>Search</button>".repeat(2),
          "<button disabled>Search</button>",
          "<button>Save this search</button>",
        ][Number(url.searchParams.get("index"))],
      }),
    }),
    { accounts: 4 },
  );
  assert.ok(requests.every((request) => request === "GET /ibank/accountDetails.action"));
  assert.deepEqual(
    steps.map(([, outcome]) => outcome),
    [
      // The last account first.
      ...["opened", "search-missing", "opened", "search-failed"],
      ...["opened", "search-ambiguous", "opened", "search-missing"],
      "link-missing",
    ],
  );
});

test("a login page, a refusal or a request for a code ends the look", async () => {
  for (const [body, outcome] of [
    [
      '<input name="userId"><input name="securityNumber"><input name="password">',
      "session-expired",
    ],
    ["<h1>Access denied</h1>", "http-denied"],
    ["<h2>Enter your secure code</h2>", "authentication-challenge"],
  ]) {
    const { requests, steps } = await open(() => ({ body }), { accounts: 2 });
    assert.deepEqual(steps, [["account-details-again", outcome]]);
    assert.equal(requests.length, 1);
  }
});

test("a sign-out redirect and a refused page end the look before another request", async () => {
  for (const [answer, outcome] of [
    [{ status: 302, headers: { location: "/ibank/loginPage.action" } }, "session-expired"],
    [{ status: 403, body: "<h1>Forbidden</h1>" }, "http-denied"],
    [{ status: 429, body: details({ links: LINKS }) }, "http-denied"],
  ]) {
    const { requests, steps } = await open(() => answer, { accounts: 3 });
    assert.deepEqual(steps, [["account-details-again", outcome]]);
    assert.equal(requests.length, 1);
  }
});

test("a page that goes to the login while it is read ends the look", async () => {
  const { requests, steps } = await open(() => ({ body: details({ links: LINKS }) }), {
    accounts: 3,
    onRead: async (page, where) => {
      if (where.page !== "statements") return;
      const refused = page.waitForEvent("requestfailed");
      await page.evaluate(() => void (location.href = "/ibank/loginPage.action"));
      await refused;
    },
  });
  assert.deepEqual(steps.slice(-2), [
    ["statements", "account-missing"],
    ["statements", "session-expired"],
  ]);
  assert.match(requests.at(-1), /viewStmt/u);
});

test("another tab sends nothing", async () => {
  const { requests, parsed } = await open(() => ({
    body: `${details()}<form id="q" method="post" target="_blank" action="/ibank/order.action"></form>
      <script>document.getElementById("acctDetDateTo").onblur = () =>
        document.getElementById("q").submit()</script>`,
  }));
  assert.ok(
    requests.every((request) => !request.includes("order")),
    requests.join(),
  );
  const named = parsed.filter(({ part }) => part === "step").flatMap(({ refused }) => refused);
  assert.ok(named.some(({ path }) => path === "/ibank/order.action"));
});

test("a search waits for the new page, not for a changed fragment", async () => {
  const search =
    '<a href="#" onclick="setTimeout(() => this.closest(\'form\').submit(), 100)">Search</a>';
  const { requests, histories } = await open((method) => ({
    body: details({ search, rows: method === "POST" ? answered(ROWS) : "" }),
  }));
  assert.equal(requests.filter((request) => request.startsWith("POST")).length, 1);
  assert.equal(histories[0].transactions.length, 3);
});

test("a script's or an inner frame's write is refused and named; its reads pass", async () => {
  const page = `<script>
      fetch("/ibank/saveSearch.action", { method: "POST", body: "x" }).catch(() => {});
      fetch("/ibank/viewStmt_processSubmit.action", { method: "POST", body: "x" }).catch(() => {});
      fetch("/ibank/rows.action").catch(() => {});
    </script><iframe name="inner"></iframe>
    <form id="f" method="post" target="inner" action="/ibank/order.action"></form>
    <script>document.getElementById("f").submit()</script>`;
  const { requests, parsed } = await open(() => ({ body: page + details() }));
  assert.ok(requests.includes("GET /ibank/rows.action"));
  assert.ok(
    requests.every((request) => !/saveSearch|processSubmit|order/u.test(request)),
    requests.join(),
  );
  const named = parsed.filter(({ part }) => part === "step").flatMap(({ refused }) => refused);
  assert.ok(named.some(({ path }) => path === "/ibank/saveSearch.action"));
});

test("an eStatement link that leads nowhere is not taken for the list", async () => {
  const { steps } = await open(() => ({
    body: details({ links: '<a id="acctDetEStatement" href="#">View</a>' }),
  }));
  assert.deepEqual(steps[2], ["statements", "link-unexpected"]);
});

test("a page check that hangs does not hold up the next step", async () => {
  const { steps } = await open(() => ({ body: details() }), {
    inspect: () => new Promise(() => {}),
    until: 7_000,
  });
  assert.deepEqual(steps, [["account-details-again", "opened"]]);
});

test("the look ends at its deadline and never throws", async () => {
  const slow = await open(
    async () => {
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      return { body: "" };
    },
    { until: 300 },
  );
  assert.deepEqual(slow.steps, []);
  assert.deepEqual(slow.requests, ["GET /ibank/accountDetails.action"]);
  await openFurtherPages({ context: () => assert.fail() }, [{ accountKey: KEY, href: "x" }], {
    deadlineAt: Date.now() + 1000,
  });
});
