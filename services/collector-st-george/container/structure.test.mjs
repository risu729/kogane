import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { observeStructure, structureLines } from "./structure.mjs";

const origin = "https://ibanking.stgeorge.com.au";
const runId = "11111111-1111-4111-8111-111111111111";
// Every value a person or the bank put on the page; none may reach a line.
const PRIVATE = [
  "12345678",
  "123-456",
  "SYNTHETIC-TOKEN",
  "Synthetic",
  "Holiday",
  "987.65",
  "4321",
];
const details = `
  <dl><dt class="bsb-number">BSB</dt><dd>123-456</dd>
    <dt class="account-number">Account number</dt><dd>12345678</dd>
    <dt class="maturity-date">Maturity date for Holiday</dt><dd>01/02/2027</dd></dl>
  <form id="dateRange" method="post" action="/ibank/accountDetails.action?index=0&token=SYNTHETIC-TOKEN">
    <input type="hidden" name="struts.token" value="SYNTHETIC-TOKEN">
    <input type="text" id="acctDetDateFrom" name="dateFrom" value="01/02/2026">
    <select name="pageSize"><option value="25">25</option><option value="500">500</option>
      <option value="12345678">Synthetic account</option><option value="Holiday fund">x</option></select>
    <input type="radio" name="range" value="All">
  </form>
  <div id="tabs"><a href="#transaction-all">All transactions 987.65</a>
    <a href="javascript:openStatement('viewStatements.action?index=0&id=12345678')">eStatements for Synthetic</a>
    <a href="/ibank/account/12345678/view.action" style="display:none">Holiday</a>
    <a href="https://www.example.test/Synthetic">Synthetic</a>
    <button id="row4321" onclick="return showMore('Holiday')">More</button></div>
  <div id="transaction-all"><table id="txnHistoryTable"><thead><tr><th>Date</th><th>Holiday</th></tr></thead>
    <tbody><tr><td>Synthetic</td><td>987.65</td></tr></tbody></table></div>`;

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

test("a page's forms, links, tables and labels are named without any value or text", async () => {
  const context = await browser.newContext();
  try {
    let requests = 0;
    await context.route("**/*", (route) => {
      requests++;
      return route.fulfill({ contentType: "text/html", body: details });
    });
    const page = await context.newPage();
    await page.goto(origin + "/ibank/accountDetails.action?index=0");
    const lines = [];
    await observeStructure(page, { runId, page: "account-details", ordinal: 0 }, (line) =>
      lines.push(line),
    );
    assert.equal(requests, 1);
    for (const value of PRIVATE) assert.ok(!lines.join("\n").includes(value), value);
    const parts = Object.fromEntries(
      lines.map((line) => JSON.parse(line)).map((line) => [line.part, line]),
    );
    assert.ok(
      Object.values(parts).every(
        (line) =>
          line.event === "collector-trace" &&
          line.source === "st-george" &&
          line.kind === "structure" &&
          line.runId === runId &&
          line.page === "account-details" &&
          line.ordinal === 0,
      ),
    );
    assert.deepEqual(parts.forms.items, [
      {
        id: "dateRange",
        method: "post",
        path: "/ibank/accountDetails.action",
        query: ["index", "token"],
        controls: [
          { name: "struts.token", type: "hidden", shown: false },
          { id: "acctDetDateFrom", name: "dateFrom", type: "text", shown: true },
          {
            name: "pageSize",
            type: "select-one",
            shown: true,
            options: ["25", "500", "other", "other"],
          },
          { name: "range", type: "radio", shown: true, options: ["All"] },
        ],
      },
    ]);
    assert.deepEqual(parts.links.items, [
      { in: "tabs", shown: true, fragment: "transaction-all", words: ["transaction"] },
      {
        in: "tabs",
        shown: true,
        call: "openStatement",
        path: "/ibank/viewStatements.action",
        query: ["index", "id"],
        words: ["estatement"],
      },
      { in: "tabs", shown: false, path: "other" },
      { in: "tabs", shown: true },
      { id: "other", in: "tabs", shown: true, call: "showMore", words: ["more"] },
    ]);
    assert.deepEqual(parts.tables.items, [
      {
        id: "txnHistoryTable",
        in: "transaction-all",
        shown: true,
        rows: 1,
        headers: ["date", "other"],
      },
    ]);
    assert.deepEqual(
      parts.fields.items.map(({ classes, words }) => [classes, words]),
      [
        [["bsb-number"], ["bsb"]],
        [["account-number"], ["account"]],
        [["maturity-date"], ["date", "maturity"]],
      ],
    );
  } finally {
    await context.close();
  }
});

test("a failing or unanswered read writes nothing and never throws", async () => {
  const lines = [];
  const emit = (line) => lines.push(line);
  await observeStructure(
    { evaluate: () => Promise.reject(new Error("SYNTHETIC")) },
    { runId, page: "portfolio" },
    emit,
  );
  await observeStructure(
    { evaluate: () => new Promise(() => {}) },
    { runId, page: "portfolio" },
    emit,
  );
  await observeStructure(
    { evaluate: async () => ({ tables: [{ rows: 1 }] }) },
    { runId, page: "portfolio" },
    () => {
      throw new Error("SYNTHETIC");
    },
  );
  assert.deepEqual(lines, []);
});

test("many items are split over lines, repeats are written once and a bad run id is unknown", () => {
  const link = (index) => ({
    call: "open" + "abcdefghijklmnopqrstuvwxyz"[index % 26],
    shown: true,
  });
  const raw = {
    links: Array.from({ length: 60 }, (_, index) => link(index)),
    tables: null,
  };
  const lines = structureLines(raw, { runId: "not a run id", page: "portfolio" }).map((line) =>
    JSON.parse(line),
  );
  assert.deepEqual(
    lines.map(({ part, total, from, items }) => [part, total, from, items.length]),
    [
      ["links", 26, 0, 20],
      ["links", 26, 20, 6],
    ],
  );
  assert.ok(lines.every((line) => line.runId === "unknown" && !("ordinal" in line)));
});
