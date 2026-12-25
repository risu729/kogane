import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { readState } from "./browser.mjs";
import { mayLoad, openFurtherPages } from "./further-pages.mjs";
import { answerLines, createStructureReader, stepLine } from "./structure.mjs";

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
/** A synthetic account page: tabs, a date-range form and the view links. */
const details = ({ rows = "", search = "<button>Search</button>", links = "" } = {}) => `
  <div id="transhisttabs"><a href="#transaction-date-range"
    onclick="document.getElementById('transaction-date-range').hidden=false;return false">Select a date range</a></div>
  <div id="transaction-date-range" ${rows ? "" : "hidden"}>
    <form method="post" action="/ibank/accountDetails.action?index=0">
      <input id="acctDetDateFrom" name="dateFrom"><input id="acctDetDateTo" name="dateTo">${search}</form>
    <p>You can see up to 500 transactions from the last 7 years. Showing 1 to 25 of 60</p>
    <table id="txnHistoryTable"><tbody>${rows}</tbody></table></div>${links}`;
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
const backgroundSearch = `<a href="#" onclick="
  fetch('/ibank/showTransactionHistory.action', { method: 'POST', body: new URLSearchParams(new FormData(this.closest('form'))) })
    .then((answer) => answer.json())
    .then(async (given) => { await new Promise((done) => setTimeout(done, 300)); return given; })
    .then(({ list }) => { document.querySelector('#txnHistoryTable tbody').innerHTML =
      list.map((item) => '<tr><td>' + item.date + '</td><td>' + item.desc + '</td><td>' + item.debit + '</td></tr>').join(''); });
  return false">Search</a>`;

/** Opens the further pages of a synthetic bank whose pages `answer` writes. */
async function open(
  answer,
  {
    accounts = 1,
    until = 30_000,
    onRead,
    sentOn,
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
        ...(await answer(request.method(), url)),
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
    const lines = [];
    await openFurtherPages(
      page,
      Array.from(
        { length: accounts },
        (_, index) => `${origin}/ibank/accountDetails.action?index=${index}`,
      ),
      {
        inspect,
        read: async (current, where) => {
          await createStructureReader(run, (line) => lines.push(line))(current, where);
          await onRead?.(current, where);
        },
        report: (step) => lines.push(stepLine(run, step)),
        answer: (given) => lines.push(...answerLines(run, given)),
        deadlineAt: at + until,
        now: () => at,
      },
    );
    // Once the look is over, the browser sends nothing more.
    await page.goto(origin + "/ibank/accountDetails.action?index=9").catch(() => {});
    const parsed = lines.map((line) => JSON.parse(line));
    return {
      requests,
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

test("each view page is opened once and a date range is searched as a person would", async () => {
  const rows =
    row(["", "Opening Balance", "", "", "", "$10.00"]) +
    row(["01/06/2024", "Shop A", "Food", "$4.00", "", "$6.00"]) +
    row(["02/06/2024", "Shop B", "Food", "$3.00", "", "$3.00"]) +
    row(["03/06/2024", "Bonus interest", "", "", "$1.00", "$4.00"]);
  const { requests, parsed, steps, text } = await open((method, url) => ({
    body: url.pathname.endsWith("accountDetails.action")
      ? details({ links: LINKS, rows: method === "POST" ? rows : "" })
      : "<h1>Page</h1>",
  }));
  const from = (year) =>
    `POST /ibank/accountDetails.action dateFrom=25%2F12%2F${year}&dateTo=25%2F12%2F2026`;
  assert.deepEqual(requests, [
    "GET /ibank/accountDetails.action",
    from(2025),
    from(2019),
    "GET /ibank/viewStmt_processSelectedAcct.action",
  ]);
  assert.deepEqual(steps, [
    ["account-details-again", "opened"],
    ["date-range-1y", "opened"],
    ["date-range-7y", "opened"],
    ["statements", "opened"],
    ["statement-list", "choice-missing"],
  ]);
  const found = parsed.find(({ page, part }) => page === "date-range-1y" && part === "tables");
  assert.deepEqual(found.items[0].shapes, [
    "empty opening empty empty empty money: 1",
    "date text text money empty money: 2",
    "date interest empty empty money money: 1",
  ]);
  assert.ok(found.items[0].yearsBack >= 1);
  assert.deepEqual(
    parsed.find(({ page, part }) => page === "date-range-1y" && part === "limits").items,
    ["500 transaction", "7 year", "paged"],
  );
  for (const value of ["Shop", "Food", "4.00", "06/2024", "2024", "Bonus"])
    assert.ok(!text.includes(value), value);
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

test("a search that answers inside the page is described by its keys and its rows", async () => {
  const list = Array.from({ length: 30 }, (_, index) => ({
    date: "01/06/2024",
    desc: "Shop A",
    debit: index % 2 ? "$4.00" : "",
    id: 9_876_543 + index,
  }));
  const { requests, steps, parsed, text } = await open((_method, url) =>
    url.pathname.endsWith("showTransactionHistory.action")
      ? {
          contentType: "application/json;charset=UTF-8",
          body: JSON.stringify({ list, total: 31, holder: { name: "J Smith", 12345678: true } }),
        }
      : { body: details({ search: backgroundSearch }) },
  );
  assert.equal(requests.filter((request) => request.includes("showTransactionHistory")).length, 2);
  assert.deepEqual(steps.slice(1, 3), [
    ["date-range-1y", "stayed"],
    ["date-range-7y", "stayed"],
  ]);
  const answers = parsed.filter(({ page, part }) => page === "date-range-7y" && part === "answer");
  assert.deepEqual(
    answers.map(({ path, status, type, of, items }) => [path, status, type, of, items]),
    [
      [
        ...["/ibank/showTransactionHistory.action", 200, "json", "request"],
        ["dateFrom: date 1", "dateTo: date 1"],
      ],
      [
        ...["/ibank/showTransactionHistory.action", 200, "json", "answer"],
        [
          "list[]: row 30",
          "list[].date: date 30",
          "list[].desc: text 30",
          "list[].debit: empty 15, money 15",
          "list[].id: integer 30",
          "total: integer 1",
          "other.other: boolean 1",
          "other.name: text 1",
        ],
      ],
    ],
  );
  const table = parsed.find(({ page, part }) => page === "date-range-7y" && part === "tables");
  assert.equal(table.items[0].rows, 30);
  for (const value of ["Shop", "4.00", "2024", "98765", "Smith", "12345678", "31"])
    assert.ok(!text.replaceAll("31557600", "").includes(value), value);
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
      ["date-range-1y", outcome],
    ]);
    assert.equal(requests.length, 2);
  }
});

test("a search is described by its own answers, and by no more than three", async () => {
  // Every search asks five times, four of them without a form; the answer is
  // too long to describe.
  const asking = backgroundSearch.replace(
    "fetch(",
    "for (let n = 0; n < 4; n++) fetch('/ibank/showTransactionHistory.action', { method: 'POST', body: 'date=1' }); fetch(",
  );
  const body = JSON.stringify({ list: [], text: "x".repeat(2_000_001) });
  const { parsed } = await open((_method, url) =>
    url.pathname.endsWith("showTransactionHistory.action")
      ? { contentType: "application/json", body }
      : { body: details({ search: asking }) },
  );
  const answers = parsed.filter(({ page, part }) => page === "date-range-7y" && part === "answer");
  assert.equal(answers.length, 3);
  assert.ok(answers.every((line) => line.of === undefined));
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
    "POST /ibank/viewStmt_processSubmit.action stmtType=1&dateFrom=25%2F01%2F2025&dateTo=25%2F12%2F2026",
  );
  assert.deepEqual(steps.slice(-2), [
    ["statements", "opened"],
    ["statement-list", "opened"],
  ]);
  const described = parsed.filter(({ page }) => page === "statement-list");
  assert.deepEqual(described.find(({ part }) => part === "answer").items, [
    "stmtType: digits 1",
    "dateFrom: date 1",
    "dateTo: date 1",
  ]);
  assert.deepEqual(described.find(({ part }) => part === "links").items[0].routes, [
    { path: "/ibank/viewStmt_open.action", query: ["id"] },
  ]);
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
  assert.deepEqual(steps.slice(3, 5), [
    ["statements", "route-refused"],
    ["account-details-again", "opened"],
  ]);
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
      ...["opened", "search-missing", "search-missing", "link-missing"],
      ...["opened", "search-ambiguous", "search-ambiguous", "link-missing"],
      ...["opened", "search-failed", "search-failed", "link-missing"],
      ...["opened", "search-missing", "search-missing", "link-missing"],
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
  const { requests, parsed } = await open((method) => ({
    body: details({ search, rows: method === "POST" ? row(["01/06/2024", "x"]) : "" }),
  }));
  assert.equal(requests.filter((request) => request.startsWith("POST")).length, 2);
  for (const name of ["date-range-1y", "date-range-7y"])
    assert.equal(
      parsed.find(({ page, part }) => page === name && part === "tables").items[0].rows,
      1,
    );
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
  assert.deepEqual(steps[3], ["statements", "link-unexpected"]);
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
