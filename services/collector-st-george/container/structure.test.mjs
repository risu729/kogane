import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { answerLines, createStructureReader, stepLine, structureLines } from "./structure.mjs";

const origin = "https://ibanking.stgeorge.com.au";
const run = { runId: "11111111-1111-4111-8111-111111111111", invocation: "abc123" };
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

/** The parts of one synthetic page's lines, and the lines' whole text. */
async function describe(html, where = { page: "account-details", ordinal: 0 }) {
  const context = await browser.newContext();
  try {
    let requests = 0;
    await context.route("**/*", (route) => {
      requests++;
      return route.fulfill({ contentType: "text/html", body: html });
    });
    const page = await context.newPage();
    await page.goto(origin + "/ibank/accountDetails.action?index=0");
    const markup = await page.content();
    const lines = [];
    await createStructureReader(run, (line) => lines.push(line))(page, where);
    assert.equal(requests, 1);
    assert.equal(await page.content(), markup);
    const parts = {};
    for (const line of lines.map((text) => JSON.parse(text))) {
      const { event, source, runId, invocation, kind, page: name } = line;
      assert.deepEqual(
        { event, source, runId, invocation, kind, page: name },
        {
          event: "collector-trace",
          source: "st-george",
          kind: "structure",
          ...run,
          page: where.page,
        },
      );
      (parts[line.part] ??= []).push(...line.items);
    }
    return { parts, text: lines.join("\n") };
  } finally {
    await context.close();
  }
}

test("a date-range form is named with its route, controls and page sizes", async () => {
  const { parts } = await describe(`
    <form id="dateRange" method="post" action="/ibank/accountDetails.action;jsessionid=AB12?index=0">
      <input type="hidden" name="method" value="private">
      <label for="acctDetDateFrom">Date from</label>
      <input type="text" id="acctDetDateFrom" name="dateFrom" maxlength="10" placeholder="dd/mm/yyyy">
      <select name="pageSize"><option value="25">25</option><option value="500">500</option></select>
      <select name="toDateDD"><option value="C">Custom range</option><option value="30">Last 30 days</option>
        <option value="Holiday">Holiday</option></select>
      <input type="radio" name="range" value="All">
      <input type="submit" id="searchButton" value="Search" onclick="return submitSearch(this)">
    </form>
    <div id="filters"><input id="loose" type="text" value="close loan" onclick="pick()"></div>`);
  assert.deepEqual(parts.forms, [
    {
      id: "dateRange",
      method: "post",
      routes: [{ path: "/ibank/accountDetails.action", query: ["index"] }],
      controls: [
        {
          id: "acctDetDateFrom",
          name: "dateFrom",
          type: "text",
          shown: true,
          maxLength: 10,
          hint: "dd/mm/yyyy",
          words: ["date", "from"],
        },
        { name: "pageSize", type: "select", shown: true, options: ["25", "500"] },
        {
          name: "toDateDD",
          type: "select",
          shown: true,
          options: ["other | custom range", "# | day last", "other"],
        },
        { name: "range", type: "radio", shown: true, options: ["all"] },
        { name: "method", type: "hidden", shown: false },
      ],
    },
  ]);
  assert.deepEqual(parts.controls, [{ in: "filters", id: "loose", type: "text", shown: true }]);
  assert.deepEqual(parts.links, [
    {
      id: "searchButton",
      in: "dateRange",
      shown: true,
      calls: ["submitSearch"],
      words: ["search"],
    },
    { id: "loose", in: "filters", shown: true, calls: ["pick"] },
  ]);
});

test("an eStatement link keeps its route however the page writes it", async () => {
  const { parts } = await describe(`<div id="menu">
    <a href="/ibank/viewStatements.action;jsessionid=AB12?index=0">eStatements</a>
    <a href="javascript:openIt('statementList.action?index=0&amp;id=1')">x</a>
    <a href="javascript:void(0)" onclick="document.forms[0].action='estatementList.action'">x</a>
    <a href="https://webapps.stgeorge.com.au/estatements/list">x</a>
    <a href="https://www.example.test/estatements">x</a>
    <span data-url="/ibank/statementFile.action">x</span>
    <div onclick="goTo('/ibank/eStatementList?index=0')">x</div>
    <a href="#statements" role="tab">Statements</a></div>`);
  assert.deepEqual(
    parts.links.map(({ calls, routes, fragment }) => [calls, routes, fragment]),
    [
      [undefined, [{ path: "/ibank/viewStatements.action", query: ["index"] }], undefined],
      [["openIt"], [{ path: "/ibank/statementList.action", query: ["index", "id"] }], undefined],
      [["void"], [{ path: "/ibank/estatementList.action" }], undefined],
      [undefined, [{ host: "webapps.stgeorge.com.au", path: "/estatements/list" }], undefined],
      [undefined, [{ host: "other" }], undefined],
      [undefined, [{ path: "/ibank/statementFile.action" }], undefined],
      [["goTo"], [{ path: "/ibank/eStatementList", query: ["index"] }], undefined],
      [undefined, undefined, "statements"],
    ],
  );
  assert.deepEqual(parts.links[0].words, ["estatement"]);
});

test("each account card keeps its own labels, so another product stands out", async () => {
  const { parts } = await describe(
    `<ul id="acctSummaryList">
      <li class="account"><dl><dt class="account-balance">Current balance</dt><dd>$1.00</dd></dl></li>
      <li class="account"><dl><dt class="account-balance">Current balance</dt><dd>$1.00</dd></dl></li>
      <li class="account term"><a href="/ibank/term.action">x</a><dl><dt class="maturity-date">Maturity date</dt><dd>x</dd></dl></li>
    </ul>`,
    { page: "portfolio" },
  );
  const transaction = {
    shown: true,
    classes: ["account"],
    labels: [{ classes: ["account-balance"], words: ["balance", "current"] }],
  };
  assert.deepEqual(parts.cards, [
    { place: 0, ...transaction },
    { place: 1, ...transaction },
    {
      place: 2,
      shown: true,
      classes: ["account", "term"],
      labels: [{ classes: ["maturity-date"], words: ["date", "maturity"] }],
    },
  ]);
  assert.deepEqual(parts.links, [
    { in: "acctSummaryList", card: 2, shown: true, routes: [{ path: "/ibank/term.action" }] },
  ]);
});

test("a history of 500 rows does not hide a later link, and row ids repeat as one", async () => {
  const row = (index) => `<tr><td><a id="txn_${index}" href="/ibank/row.action">x</a></td></tr>`;
  const rows = Array.from({ length: 500 }, (_, index) => row(index)).join("");
  const { parts } = await describe(
    `<table id="txnHistoryTable"><tbody>${rows}</tbody></table>
     <table id="other"><tbody>${rows}</tbody></table>
     <a href="/ibank/eStatements.action">x</a>`,
  );
  assert.deepEqual(parts.links, [
    { id: "txn_#", in: "other", shown: true, routes: [{ path: "/ibank/row.action" }] },
    { shown: true, routes: [{ path: "/ibank/eStatements.action" }] },
  ]);
  assert.deepEqual(
    parts.tables.map(({ id, rows: count }) => [id, count]),
    [
      ["txnHistoryTable", 500],
      ["other", 500],
    ],
  );
});

test("no value, visible text, account number or token reaches a line", async () => {
  const tokens = ["Qx7LkpTzRwvBnM2sYhUd", "aZ3kQ9vLmX7p", "0f3a9c7e5b1d2f4a6c8e0b2d4f6a8c0e"];
  const values = [
    ...tokens,
    ...tokens.map((token) => "x-" + token),
    "Holiday",
    "J.Smith",
    "John_Smith",
    "12345678",
    "123-456",
    "\uff11\uff12\uff13\uff14\uff15\uff16\uff17\uff18",
    "$9.99",
    "987.65",
    "Dec-24",
    "14/12/2026",
    "A".repeat(39) + "12345678",
  ];
  const html = values
    .map(
      (value, index) => `<form><select name="pick"><option value="${value}">x</option>
        <option>${value}</option></select><input type="radio" name="r" value="${value}">
        <input type="hidden" name="h" value="${value}"><input name="t" value="${value}"
        placeholder="${value}"><label>${value}<input name="l"></label></form>
        <a href="/ibank/x.action?index=${encodeURIComponent(value)}" title="${value}">${value}</a>
        <a href="https://${index}.example.test/${encodeURIComponent(value)}">${value}</a>
        <a onclick="mail('${value}@example.test')">${value}</a><button>${value}</button>
        <input type="button" value="${value}">
        <table><thead><tr><th>${value}</th></tr></thead><tbody><tr><td>${value}</td></tr></tbody></table>
        <div id="accountDetailWrap"><dl><dt>${value}</dt><dd>${value}</dd></dl></div>`,
    )
    .join("");
  const { parts, text } = await describe(html);
  assert.ok(parts.forms.length > 0 && parts.links.length > 0);
  // "Dec-24" must not leave "Dec"; a path or value is `other` or a pattern.
  for (const value of [...values, "Smith", "Dec", "987", "2026"])
    assert.ok(!text.includes(value), value);
  // The same numbers and tokens in names, where a page's own ids would be.
  const named = await describe(
    [...tokens, "acct-12345678", "row1234", "x\uff11\uff12\uff13\uff14"]
      .map(
        (name) => `<a id="${name}" href="#${name}" onclick="${name}()">x</a>
          <a href="/ibank/${name}/x.action?${name}=1">x</a><table id="${name}"></table>
          <form id="${name}"><input id="${name}" name="${name}"></form>`,
      )
      .join(""),
  );
  for (const value of [...tokens, "12345678", "1234", "\uff11"])
    assert.ok(!named.text.includes(value), value);
});

test("a limit is the bank's own sentence, never a piece of another number", async () => {
  const { parts, text } = await describe(`
    <p>Statements from the last 7 years. Up to 500 transactions. Showing 26 to 50 of 60</p>
    <p>Savings 112 879 123 456 789 statements</p><p>Card 4321-8765-1234-5678 of 2025</p>
    <p>Spent $1,234 transactions</p><p>$12.50 month</p><p>Paid $1,250.75 year</p>
    <p>Rent 01-12 of 2024</p><p>01/12/24 statement</p><p>Jan 31 statement</p><p>within 47 days</p>
    <p>Payment 1 to 5 of 112 879 123 456</p><p>1 to 25 of 112<b>879456</b></p>
    <p>4321–001 to 005 of 678</p><textarea>last 90 days</textarea><h2>last 30 year loan</h2><a>last 90 days</a>
    <dl><dd>last 60 days</dd></dl>
    <table><tr><td>last 12 months</td></tr></table>`);
  assert.deepEqual(parts.limits, ["7 year", "500 transaction", "paged", "other"]);
  for (const value of [
    "112",
    "26",
    "789",
    "5678",
    "1234",
    "234 ",
    "75 year",
    "2024",
    "24 s",
    "31",
    "47",
    "30",
  ])
    assert.ok(!text.replace(run.runId, "").includes(value), value);
});

test("what the page answers is filtered again outside it", () => {
  const lines = structureLines(
    {
      limits: ["1234-5678 of 2025", "1 to 5 of 112", "31 statement", "last 7 years", "7 year"],
      tables: [
        {
          rows: 2,
          yearsBack: "J.Smith",
          shapes: [
            ["date text money", 2],
            ["date Shop money", "$1.00"],
          ],
        },
      ],
    },
    { ...run, page: "portfolio" },
  ).map((line) => JSON.parse(line));
  assert.deepEqual(lines.find(({ part }) => part === "limits").items, ["other", "7 year"]);
  assert.deepEqual(lines.find(({ part }) => part === "tables").items, [
    { shown: false, rows: 2, shapes: ["date text money: 2", "other: 0"] },
  ]);
});

test("a failing, unanswered or refused read writes nothing more and never throws", async () => {
  const lines = [];
  let reads = 0;
  const answered = { evaluate: async () => (reads++, { tables: [{ rows: 1 }] }) };
  for (const broken of [
    { evaluate: () => Promise.reject(new Error("synthetic")) },
    { evaluate: () => new Promise(() => {}) },
  ]) {
    const read = createStructureReader(run, (line) => lines.push(line));
    await read(broken, { page: "portfolio" });
    await read(answered, { page: "account-details", ordinal: 0 });
  }
  assert.deepEqual([lines.length, reads], [0, 0]);
  const refused = createStructureReader(run, () => {
    throw new Error("synthetic");
  });
  await refused(answered, { page: "portfolio" });
  await refused(answered, { page: "portfolio" });
  assert.equal(reads, 1);
});

test("lines are bounded in size and number, and a bad run id is unknown", () => {
  const name = (index) =>
    "open" +
    "abcdefghij"[index % 10] +
    "klmnopqrst"[Math.floor(index / 10) % 10] +
    "uvwxyz"[Math.floor(index / 100) % 6];
  const link = (index) => ({ calls: [name(index)], in: "container".repeat(8), shown: true });
  const raw = {
    links: Array.from({ length: 600 }, (_, index) => link(index)),
    forms: [
      { id: "large", controls: Array.from({ length: 200 }, () => ({ name: "field".repeat(15) })) },
      { id: "short" },
    ],
    tables: null,
    cards: [
      {
        labels: Array.from({ length: 30 }, () => ({
          classes:
            "long".repeat(18) +
            " " +
            Array.from({ length: 9 }, (_, n) => "name".repeat(15) + "abcdefghi"[n]).join(" "),
        })),
      },
    ],
  };
  const lines = structureLines(raw, { runId: "not a run id", page: "portfolio" });
  assert.ok(lines.length > 3 && lines.length <= 80);
  // Workers Logs cuts a container's line here.
  assert.ok(lines.every((line) => Buffer.byteLength(line) < 4_096));
  const parsed = lines.map((line) => JSON.parse(line));
  assert.ok(parsed.every((line) => line.runId === "unknown" && !("ordinal" in line)));
  assert.deepEqual(parsed[0].items, [
    { id: "large", method: "get", tooLong: true },
    { id: "short", method: "get" },
  ]);
  const many = {
    links: Array.from({ length: 5_000 }, (_, index) => ({ ...link(index), card: index })),
  };
  assert.equal(structureLines(many, { ...run, page: "portfolio" }).length, 80);
  const key = "field".repeat(15);
  const keys = Array.from({ length: 40 }, (_, index) => key + "abcdefgh"[index % 8]);
  const step = stepLine(run, {
    page: "statements",
    outcome: "opened",
    routes: Array(9).fill(`https://ibanking.stgeorge.com.au/${key}?${keys.join("&")}`),
  });
  assert.ok(Buffer.byteLength(step) < 4_096);
  assert.deepEqual(parsed.find(({ part }) => part === "cards")?.items, [{ tooLong: true }]);
  assert.equal(
    parsed.filter(({ part }) => part === "links").flatMap(({ items }) => items).length,
    600,
  );
});

test("an answer is described by its keys and kinds, never a value", () => {
  const describe = (given) =>
    answerLines(
      { ...run },
      { page: "date-range-1y", ordinal: 0, path: "/ibank/x.action", ...given },
    );
  const secret = { Qx7LkpTzRwvBnM2sYhUd: "J Smith", 12345678: "$5.00", date: "3 Jun 2024" };
  const [request, answer] = describe({
    status: 200,
    type: "application/json",
    sent: "refTk=Qx7LkpTzRwvBnM2sYhUd&index=0&selectedAmountFrom=",
    body: JSON.stringify({ rows: [secret], html: "<b>Smith</b>", nextPage: null, rate: 1.25 }),
  }).map((line) => JSON.parse(line));
  assert.deepEqual(request.items, [
    "refTk: text 1",
    "index: digits 1",
    "selectedAmountFrom: empty 1",
  ]);
  assert.deepEqual(answer.items, [
    "rows[]: row 1",
    "rows[].other: money 1, text 1",
    "rows[].date: date 1",
    "html: html 1",
    "nextPage: null 1",
    "rate: decimal 1",
  ]);
  // An object keyed by data, not by its developer.
  const payees = { Smith: 1, smith: 1, "john-smith": 2, WOOLWORTHS: "$5.00", "J.Smith": 3 };
  const [, data] = describe({
    status: 200,
    type: "json",
    sent: "Smith",
    body: JSON.stringify({
      ...payees,
      k9Qz2x: 1,
      Jun24: 1,
      tranDate: "",
      tran_id2: "a",
      trandate: "",
    }),
  }).map((line) => JSON.parse(line));
  assert.deepEqual(data.items, [
    "other: integer 6, money 1",
    "tranDate: empty 1",
    "tran_id#: text 1",
    "trandate: empty 1",
  ]);
  // A page, a file or a broken answer is only named.
  const [file] = describe({ status: 200, type: "application/pdf", sent: null, body: "Smith" });
  assert.deepEqual(
    [JSON.parse(file).status, JSON.parse(file).type, JSON.parse(file).items],
    [200, "pdf", undefined],
  );
  // Deep, wide and long answers stay within Workers Logs' line.
  const parts = "Alpha Bravo Carol Delta Eagle Fancy Giant Hotel India Joker".split(" ");
  const names = Array.from(
    { length: 1_000 },
    (_, index) =>
      `tran${[...String(index)].map((digit) => parts[digit]).join("")}${"Field".repeat(10)}`,
  );
  const wide = Object.fromEntries(names.map((name) => [name, 1]));
  const long = Object.fromEntries(
    names.map((name) => [name, { [name]: { [name]: { [name]: { [name]: { [name]: 1 } } } } }]),
  );
  let deep = { date: 1 };
  for (let level = 0; level < 500; level++) deep = { list: [deep] };
  const linesOf = (body) => describe({ status: 200, type: "json", body: JSON.stringify(body) });
  const lines = [wide, long, deep].map(linesOf);
  assert.ok(lines[0].length > 1 && lines[0].length < 12);
  assert.equal(lines[1].length, 12);
  assert.equal(JSON.parse(lines[2].at(-1)).items.length, 4);
  assert.ok(lines.flat().every((line) => Buffer.byteLength(line) < 4_096));
  // A key too long to be a name is not looked at.
  const started = performance.now();
  linesOf({ [`${"date".repeat(100_000)}1`]: 1 });
  assert.ok(performance.now() - started < 1_000);
});
