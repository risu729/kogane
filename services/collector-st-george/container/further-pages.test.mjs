import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { readState } from "./browser.mjs";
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
/** A synthetic account page: tabs, a date-range form and the view links. */
const details = ({ rows = "", search = "<button>Search</button>", links = "" } = {}) => `
  <div id="transhisttabs"><a href="#transaction-date-range"
    onclick="document.getElementById('transaction-date-range').hidden=false;return false">Select a date range</a></div>
  <div id="transaction-date-range" ${rows ? "" : "hidden"}>
    <form method="post" action="/ibank/accountDetails.action?index=0">
      <input id="acctDetDateFrom" name="dateFrom"><input id="acctDetDateTo" name="dateTo">${search}</form>
    <p>You can see up to 500 transactions from the last 7 years. Showing 1 to 25 of 60</p>
    <table id="txnHistoryTable"><tbody>${rows}</tbody></table></div>${links}`;
const LINKS = `<a id="acctDetEStatement" href="/ibank/viewStmt_processSelectedAcct.action?newPage=true&index=0">View</a>
  <a href="/ibank/financialYearInterest_getFYInterest.action">Interest</a>
  <a href="/ibank/transactionHistory.action?transHist=true">History</a>`;

/** Opens the further pages of a synthetic bank whose pages `answer` writes. */
async function open(answer, { accounts = 1, until = 30_000, onRead } = {}) {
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
    const lines = [];
    await openFurtherPages(
      page,
      Array.from(
        { length: accounts },
        (_, index) => `${origin}/ibank/accountDetails.action?index=${index}`,
      ),
      {
        inspect: (current) => current.evaluate(readState),
        read: async (current, where) => {
          await createStructureReader(run, (line) => lines.push(line))(current, where);
          await onRead?.(current, where);
        },
        report: (step) => lines.push(stepLine(run, step)),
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
    "GET /ibank/financialYearInterest_getFYInterest.action",
    "GET /ibank/transactionHistory.action",
  ]);
  assert.deepEqual(steps, [
    ["account-details-again", "opened"],
    ["date-range-1y", "opened"],
    ["date-range-7y", "opened"],
    ["statements", "opened"],
    ["interest-by-year", "opened"],
    ["transaction-history", "opened"],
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
  ])
    assert.equal(mayLoad(method, origin + path), allowed, `${method} ${path}`);
  assert.equal(mayLoad("GET", "https://www.stgeorge.com.au/ibank/viewStmt_list.action"), false);
  assert.equal(mayLoad("GET", "not an address"), false);
});

test("a redirect to an unknown page is stopped and named, and later pages still open", async () => {
  const { requests, parsed, steps } = await open((_method, url) =>
    url.pathname.includes("viewStmt")
      ? {
          status: 302,
          headers: { location: "/ibank/acceptTerms.action?token=Qx7LkpTzRwvBnM2sYhUd" },
        }
      : { body: details({ links: LINKS }) },
  );
  assert.ok(!requests.some((request) => request.includes("acceptTerms")));
  assert.deepEqual(steps.slice(3, 5), [
    ["statements", "route-refused"],
    ["interest-by-year", "opened"],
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
      ...["link-missing", "link-missing"],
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
      fetch("/ibank/rows.action").catch(() => {});
    </script><iframe name="inner"></iframe>
    <form id="f" method="post" target="inner" action="/ibank/order.action"></form>
    <script>document.getElementById("f").submit()</script>`;
  const { requests, parsed } = await open(() => ({ body: page + details() }));
  assert.ok(requests.includes("GET /ibank/rows.action"));
  assert.ok(
    requests.every((request) => !/saveSearch|order/u.test(request)),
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
