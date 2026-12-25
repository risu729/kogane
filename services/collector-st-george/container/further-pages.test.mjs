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
const statementForm = (view = "View eStatement") => `
  <form id="viewStmt_processSelectedAcct" method="post" action="/ibank/viewStmt_processSelectedAcct.action">
    <input type="radio" name="stmtType" id="t0" value="0" checked><label for="t0">Last eStatement</label>
    <input type="radio" name="stmtType" id="t1" value="1"><label for="t1">Select a date range</label>
    <input id="stmtFromDate" name="dateFrom"><input id="stmtToDate" name="dateTo">
    <a href="javascript:void 0" onclick="const f=document.getElementById('viewStmt_processSelectedAcct');f.action='/ibank/viewStmt_processSubmit.action';f.submit()">${view}</a>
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
      await route.fulfill({
        contentType: "text/html",
        ...(await answer(request.method(), url, request.postData())),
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
    const histories = await openFurtherPages(
      page,
      Array.from(
        { length: accounts },
        (_, index) => `${origin}/ibank/accountDetails.action?index=${index}`,
      ),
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
      },
    );
    // Once the look is over, the browser sends nothing more.
    await page.goto(origin + "/ibank/accountDetails.action?index=9").catch(() => {});
    const parsed = lines.map((line) => JSON.parse(line));
    return {
      requests,
      histories,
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
    ["statements", "opened"],
    ["statement-list", "choice-missing"],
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
    [
      ...["account-details-again", "history", "account-details-again", "history"],
      ...["statements", "statement-list", "statements", "statement-list"],
    ],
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
  assert.deepEqual(steps.pop(), ["statement-file", "file-missing"]);
  assert.equal(
    requests.at(-1),
    "POST /ibank/viewStmt_processSubmit.action stmtType=1&dateFrom=25%2F01%2F2025&dateTo=25%2F12%2F2026",
  );
  assert.deepEqual(steps.slice(-2), [
    ["statements", "opened"],
    ["statement-list", "opened"],
  ]);
  const described = parsed.filter(({ page }) => page === "statement-list");
  assert.deepEqual(described.find(({ part }) => part === "links").items[0].routes, [
    { path: "/ibank/viewStmt_open.action", query: ["id"] },
  ]);
});

test("a date picker that comes and goes does not hold up the button", async () => {
  // Leaving a date field shows a picker full of links for a short while.
  const picker = `<div id="picker" hidden>${"<a href='#'>1</a>".repeat(40)}</div><script>
    document.getElementById("stmtToDate").onblur = () => {
      const picker = document.getElementById("picker");
      picker.hidden = false;
      setTimeout(() => picker.remove(), 60);
    };</script>`;
  const { steps } = await open((method, url) => ({
    body: url.pathname.endsWith("accountDetails.action")
      ? details({ links: LINKS })
      : method === "POST"
        ? "<h1>List</h1>"
        : picker.replace("<script>", statementForm() + "<script>"),
  }));
  assert.deepEqual(steps.at(-2), ["statement-list", "opened"]);
});

test("the first listed statement is asked for once and only its kind is told", async () => {
  const link = (query) => `<a href="/ibank/viewStmt_processStatement.action?${query}">View</a>`;
  for (const [answer, outcome, query = "newPage=true&index=0"] of [
    [{ contentType: "application/pdf", body: "%PDF-1.4 Shop A" }, "opened"],
    [{ body: "<!DOCTYPE html><h1>Shop A</h1><iframe></iframe>" }, "file-html"],
    [{ contentType: "application/json", body: "{}" }, "file-other"],
    [{ status: 500, body: "<html>Shop A" }, "file-refused"],
    [undefined, "route-refused", "action=order"],
    [{ status: 403, body: "" }, "http-denied"],
    [{ status: 429, body: "" }, "http-denied"],
  ]) {
    const { requests, steps, text } = await open((method, url) =>
      url.pathname.endsWith("viewStmt_processStatement.action")
        ? answer
        : {
            body: url.pathname.endsWith("accountDetails.action")
              ? details({ links: LINKS })
              : method === "POST"
                ? link(query) + link("newPage=true&index=1")
                : statementForm(),
          },
    );
    assert.deepEqual(steps.at(-1), ["statement-file", outcome]);
    // A page instead of a file is opened, so that its structure can be read.
    const files = requests.filter((request) => request.includes("viewStmt_processStatement"));
    assert.equal(files.length, { "file-html": 2, "route-refused": 0 }[outcome] ?? 1);
    assert.ok(!text.includes("Shop"));
  }
});

test("a statement sent on to an order is not followed", async () => {
  const { requests, steps } = await open((method, url) => ({
    ...(url.pathname.endsWith("viewStmt_processStatement.action")
      ? { status: 302, headers: { location: "/ibank/viewStmt_confirm.action" } }
      : {
          body: url.pathname.endsWith("accountDetails.action")
            ? details({ links: LINKS })
            : method === "POST"
              ? '<a href="/ibank/viewStmt_processStatement.action?newPage=true&index=0">View</a>'
              : statementForm(),
        }),
  }));
  assert.deepEqual(steps.at(-1), ["statement-file", "route-refused"]);
  assert.ok(!requests.some((request) => request.includes("confirm")));
});

test("the account page the run left open is not loaded again", async () => {
  const { requests, histories } = await open(
    (method, url) => ({
      body: details({ rows: method === "POST" ? answered(ROWS) : "" })
        .replace("12345678", `1234567${url.searchParams.get("index")}`)
        .replace("index=0", `index=${url.searchParams.get("index")}`),
    }),
    { accounts: 2, startOn: 1 },
  );
  assert.deepEqual(
    requests.map((request) => request.split(" ")[0]),
    ["GET", "POST", "GET", "POST"],
  );
  const keys = ["12345670", "12345671"].map((number) =>
    createHash("sha256").update(["st-george", "123456", number].join("\0")).digest("hex"),
  );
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

test("a redirect to an unknown page is stopped and named, and later pages still open", async () => {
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
    [
      ["statements", "route-refused"],
      ["statements", "route-refused"],
    ],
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
      ...Array(4).fill("link-missing"),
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
    ["statements", "opened"],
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
  const { steps } = await open(() => ({ body: "<h1>Page</h1>" }), {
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
  await openFurtherPages({ context: () => assert.fail() }, ["x"], {
    deadlineAt: Date.now() + 1000,
  });
});
