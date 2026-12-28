import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { once } from "node:events";
import http from "node:http";
import { chromium } from "playwright";
import {
  collectFromPage,
  createRunTrace,
  createRuntimeDiagnostics,
  publicFailure,
  readNotices,
  validateRequest,
} from "./browser.mjs";
import { parseStGeorgeSnapshot } from "../../../packages/parsers/src/st-george-contract.ts";
import * as realExtractors from "./extract.mjs";
import { createServer } from "./server.mjs";

const secret = "SYNTHETIC_PRIVATE_CREDENTIAL_729";
const credential = { userId: secret, securityNumber: secret, password: secret };
// A fixture-local submit handler turns the observed POST/redirect into a fetch
// then a separate navigation, so each request is intercepted independently.
const login = `<form id="logonAction" method="POST" action="/ibank/logonActionSimple.action">
  <input id="access-number" name="userId">
  <input id="securityNumber" name="securityNumber" type="password">
  <input id="internet-password" name="password" type="password">
  <input name="devicePrint" type="hidden" id="device-print">
  <button id="logonButton" name="Login" type="submit" onclick="document.querySelector('#device-print').value='normal-handler'">Logon</button>
  </form><script>
  for (const id of ['securityNumber','internet-password']) document.getElementById(id).addEventListener('blur', (event) => { event.target.value = 'mapped'; });
  document.querySelector('form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const response = await fetch(event.target.action, { method: 'POST', body: new URLSearchParams(new FormData(event.target)) });
    if (response.ok) location.href = 'viewAccountPortfolio.html';
    else document.body.innerHTML = '<h1>Access Denied</h1>';
  });
  </script>`;
const portfolio = "<ul id=acctSummaryList><li>synthetic account</li></ul>";
const extractors = {
  extractPortfolio() {
    return {
      accounts: [
        {
          accountKey: "a".repeat(64),
          label: "Synthetic account",
          currentBalanceText: "$1.00",
          availableBalanceText: "$1.00",
          detailsUrl: "https://ibanking.stgeorge.com.au/ibank/accountDetails.action?index=0",
        },
      ],
      termDeposit: "unused",
    };
  },
  extractAccountDetails() {
    return {
      accountKey: "a".repeat(64),
      historyTabs: true,
      transactions: [],
      historyState: "unknown",
      pendingState: "unknown",
      openingBalanceText: null,
      closingBalanceText: null,
    };
  },
};
let browser;
let rejectingProxy;
let bankNetworkAttempts = 0;
let rejectedBankConnections = 0;
const observedRequests = new Set();
const interceptedRequests = new Set();
async function offlineContext() {
  const context = await browser.newContext();
  context.on("request", (request) => observedRequests.add(request));
  return context;
}
async function routeFixture(context, handler) {
  await context.route("**/*", (route) => {
    interceptedRequests.add(route.request());
    const url = new URL(route.request().url());
    if (
      url.origin !== "https://ibanking.stgeorge.com.au" ||
      ![
        "/ibank/loginPage.action",
        "/ibank/logonActionSimple.action",
        "/ibank/viewAccountPortfolio.html",
        "/ibank/accountDetails.action",
      ].includes(url.pathname)
    )
      return route.abort("blockedbyclient");
    return handler(route);
  });
}
before(async () => {
  // Defense in depth: even redirect hops which escape Playwright routing can
  // reach only this rejecting loopback proxy, never an upstream bank socket.
  rejectingProxy = http.createServer((_request, response) => {
    response.writeHead(502);
    response.end();
  });
  rejectingProxy.on("connect", (request, socket) => {
    if (request.url === "ibanking.stgeorge.com.au:443") bankNetworkAttempts++;
    socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    if (request.url === "ibanking.stgeorge.com.au:443") rejectedBankConnections++;
  });
  rejectingProxy.listen(0, "127.0.0.1");
  await once(rejectingProxy, "listening");
  browser = await chromium.launch({
    headless: true,
    proxy: { server: `http://127.0.0.1:${rejectingProxy.address().port}` },
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
  });
});
after(async () => {
  await browser?.close();
  await new Promise((resolve) => rejectingProxy.close(resolve));
  // Chromium may preconnect before Fetch pauses the request. Such TCP attempts
  // terminate at the rejecting proxy; every actual request is locally routed.
  assert.equal(rejectedBankConnections, bankNetworkAttempts);
  assert.ok(observedRequests.size > 0);
  assert.ok([...observedRequests].every((request) => interceptedRequests.has(request)));
});

test("validates a fixed egress and never reflects invalid credentials", () => {
  const KEY = "a".repeat(64);
  const archive = { stored: [`${KEY}/2026-06-30`], missing: [], walked: { [KEY]: "2019-12-25" } };
  for (const input of [{}, { archive }, { archive: { stored: [], missing: [], walked: {} } }])
    assert.equal(validateRequest({ credential, egress: "direct", ...input }).egress, "direct");
  const own = "wss://kogane-st-george-collector.takuanimal.workers.dev/tcp";
  const token = secret.repeat(2);
  for (const access of [
    { relayUrl: own, relayToken: token },
    { relayUrl: "ws://relay.internal/tcp?runId=00000000-0000-4000-8000-000000000000" },
  ])
    assert.equal(validateRequest({ credential, egress: "tamia", ...access }).egress, "tamia");
  for (const input of [
    { credential, egress: "automatic" },
    { credential, egress: "direct", relayToken: secret },
    { credential, egress: "tamia", relayToken: secret, relayUrl: "wss://other.invalid/tcp" },
    {
      credential,
      egress: "tamia",
      relayToken: secret.repeat(2),
      relayUrl: "wss://other.workers.dev/tcp",
    },
    { credential, egress: "tamia", relayUrl: own },
    { credential, egress: "tamia", relayUrl: own, relayToken: "short" },
    { credential, egress: "tamia", relayUrl: own, relayToken: `${token}\r\n` },
    { credential, egress: "tamia", relayUrl: "ws://relay.internal/tcp", relayToken: token },
    { credential, egress: "tamia", relayUrl: "ws://relay.internal/other" },
    { credential, egress: "tamia", relayUrl: "ws://relay.internal:8080/tcp" },
    { credential, egress: "tamia", relayUrl: "wss://relay.internal/tcp", relayToken: token },
    { credential, egress: "tamia", relayUrl: "ws://relay.internal/tcp?runId=x" },
    { credential, egress: "direct", retry: true },
    { credential, egress: "direct", archive: { ...archive, stored: [`${KEY}/../x`] } },
    { credential, egress: "direct", archive: { ...archive, missing: [], walked: [KEY] } },
    { credential, egress: "direct", archive: { ...archive, missing: [], walked: { [KEY]: "x" } } },
    { credential, egress: "direct", archive: { stored: [] } },
    { credential: { ...credential, token: secret }, egress: "direct" },
  ]) {
    try {
      validateRequest(input);
      assert.fail("expected rejection");
    } catch (error) {
      assert.deepEqual(publicFailure(error), { status: "failed", reason: "invalid-request" });
    }
  }
  assert.deepEqual(publicFailure(new Error(secret)), {
    status: "failed",
    reason: "runtime-failed",
  });
});

test("rejects a changed login destination before filling credentials", async () => {
  const context = await offlineContext();
  const events = [];
  const diagnostic = createRuntimeDiagnostics({ emit: (value) => events.push(JSON.parse(value)) });
  let posts = 0;
  try {
    await routeFixture(context, (route) => {
      if (route.request().method() === "POST") posts++;
      return route.fulfill({
        contentType: "text/html",
        body: login.replace("/ibank/logonActionSimple.action", "/ibank/viewAccountPortfolio.html"),
      });
    });
    const page = await context.newPage();
    const result = await collectFromPage(
      page,
      credential,
      extractors,
      diagnostic.stage,
      diagnostic.loginPost,
    ).catch((error) => {
      diagnostic.failure(error);
      return publicFailure(error);
    });
    assert.deepEqual(result, { status: "failed", reason: "login-layout-unknown" });
    assert.equal(await page.locator("#access-number").inputValue(), "");
    assert.equal(posts, 0);
    assert.equal(events.length, 1);
    assert.equal(events[0].stage, "login-form");
    assert.equal(events[0].loginPostCount, 0);
  } finally {
    await context.close();
  }
});

for (const [status, body, reason] of [
  [200, "<h1>Request Error</h1><p>private reference and VPN/TOR notice</p>", "bank-request-error"],
  [403, "<h1>Access Denied</h1>", "http-denied"],
  [
    200,
    "<h1>Verify your identity</h1><input autocomplete=one-time-code>",
    "authentication-challenge",
  ],
])
  test(`stops ${reason} before filling or submitting credentials`, async () => {
    const context = await offlineContext();
    let posts = 0;
    try {
      await routeFixture(context, (route) => {
        if (route.request().method() === "POST") posts++;
        return route.fulfill({ status, contentType: "text/html", body });
      });
      const page = await context.newPage();
      const failure = await collectFromPage(page, credential, extractors).catch(publicFailure);
      assert.deepEqual(failure, { status: "failed", reason });
      assert.equal(posts, 0);
      assert.equal(JSON.stringify(failure).includes(secret), false);
    } finally {
      await context.close();
    }
  });

test("normal form handlers run once and only schema projection leaves the browser", async () => {
  const context = await offlineContext();
  let submits = 0;
  let handlersRan = false;
  let detailsGets = 0;
  try {
    await routeFixture(context, (route) => {
      const request = route.request();
      const pathname = new URL(request.url()).pathname;
      if (request.method() === "POST") {
        submits++;
        const form = new URLSearchParams(request.postData());
        handlersRan =
          form.get("securityNumber") === "mapped" &&
          form.get("password") === "mapped" &&
          form.get("devicePrint") === "normal-handler";
        return route.fulfill({ status: 200, contentType: "text/html", body: portfolio });
      }
      if (pathname === "/ibank/accountDetails.action") detailsGets++;
      return route.fulfill({
        contentType: "text/html",
        body: pathname === "/ibank/loginPage.action" ? login : portfolio,
      });
    });
    const page = await context.newPage();
    // What runs once the accounts are read cannot change the result.
    const opened = [];
    const defaults = Array.from({ length: 6 });
    const result = await collectFromPage(
      page,
      credential,
      extractors,
      ...defaults,
      async (_page, accounts) => {
        opened.push(...accounts);
        throw new Error("synthetic");
      },
    );
    assert.equal(result.status, "success");
    assert.equal(submits, 1);
    assert.equal(handlersRan, true);
    assert.deepEqual(opened, [
      {
        accountKey: "a".repeat(64),
        href: "https://ibanking.stgeorge.com.au/ibank/accountDetails.action?index=0",
      },
    ]);
    // The Worker then answers `unreadable`.
    assert.equal("statements" in result, false);
    assert.equal(detailsGets, 1);
    assert.equal(result.snapshot.accounts[0].historyState, "unknown");
    assert.equal(result.termDeposit, "unused");
    assert.equal("detailsUrl" in result.snapshot.accounts[0], false);
    assert.equal(JSON.stringify(result).includes(secret), false);
    assert.equal(JSON.stringify(result).includes("devicePrint"), false);
  } finally {
    await context.close();
  }
});

test("the usage check's answer leaves the browser with the accounts", async () => {
  const both = (termDeposit, tabs) => ({
    extractPortfolio: `() => ({ termDeposit: "${termDeposit}", accounts: ["a", "b"].map((key, index) => ({
      accountKey: key.repeat(64),
      label: "Synthetic account",
      currentBalanceText: "$1.00",
      availableBalanceText: "$1.00",
      detailsUrl: "https://ibanking.stgeorge.com.au/ibank/accountDetails.action?index=" + index,
    })) })`,
    extractAccountDetails: `() => {
      const index = Number(new URL(location.href).searchParams.get("index"));
      return {
        accountKey: "ab"[index].repeat(64),
        historyTabs: ${JSON.stringify(tabs)}[index],
        transactions: [],
        historyState: "unknown",
        pendingState: "unknown",
        openingBalanceText: null,
        closingBalanceText: null,
      };
    }`,
  });
  for (const [answer, tabs, expected] of [
    ["unused", [true, true], "unused"],
    ["in_use", [true, true], "in_use"],
    ["unreadable", [true, true], "unreadable"],
    // An account page unlike the others: which kind it is, is not known.
    ["unused", [false, true], "unreadable"],
    ["in_use", [false, true], "in_use"],
  ]) {
    const context = await offlineContext();
    try {
      await routeFixture(context, (route) =>
        route.fulfill({
          contentType: "text/html",
          body: route.request().url().endsWith("/ibank/loginPage.action") ? login : portfolio,
        }),
      );
      const scripts = both(answer, tabs);
      const result = await collectFromPage(await context.newPage(), credential, {
        extractPortfolio: `(${scripts.extractPortfolio})()`,
        extractAccountDetails: `(${scripts.extractAccountDetails})()`,
      });
      assert.equal(result.termDeposit, expected);
      assert.equal(result.snapshot.accounts.length, 2);
      assert.equal("termDeposit" in result.snapshot, false);
    } finally {
      await context.close();
    }
  }
});

test("a portfolio that pauses after its first card is read whole", async () => {
  const card = (index) => `<li><h2><a href="accountDetails.action?index=${index}">Synthetic</a></h2>
    <dl><dt class="bsb-number">BSB</dt><dd>123-456</dd><dt class="account-number">No</dt><dd>1234567${index}</dd>
    <dt class="account-balance">Balance</dt><dd>$1.00</dd><dt class="available-balance">Available</dt><dd>$1.00</dd></dl></li>`;
  // The parser waits for the script, which answers late.
  const paused = `<ul id="acctSummaryList">${card(0)}<script src="loginPage.action?late"></script>${card(1)}</ul>`;
  const context = await offlineContext();
  try {
    await routeFixture(context, async (route) => {
      const url = new URL(route.request().url());
      if (url.search === "?late") {
        await new Promise((resolve) => setTimeout(resolve, 700));
        return route.fulfill({ contentType: "text/javascript", body: "" });
      }
      const index = url.searchParams.get("index");
      const body =
        url.pathname === "/ibank/loginPage.action"
          ? login
          : index === null
            ? paused
            : `<div id="transhisttabs"></div><div id="accountDetailWrap">${card(index)}</div>`;
      return route.fulfill({ contentType: "text/html", body });
    });
    const page = await context.newPage();
    // The bank's page can be there before the click has returned.
    const locator = page.locator.bind(page);
    page.locator = (selector) => {
      const found = locator(selector);
      if (selector === "#logonButton") {
        const click = found.click.bind(found);
        found.click = async (options) => {
          await click(options);
          await page.waitForURL("**/viewAccountPortfolio.html", { waitUntil: "commit" });
        };
      }
      return found;
    };
    const result = await collectFromPage(page, credential, realExtractors);
    assert.equal(result.snapshot.accounts.length, 2);
    assert.equal(result.termDeposit, "unused");
  } finally {
    await context.close();
  }
});

test("a traced run writes its page responses, navigations and waits, never a credential", async () => {
  const context = await offlineContext();
  const lines = [];
  const push = (line) => lines.push(JSON.parse(line));
  const trace = createRunTrace(
    { credential, relayToken: secret, runId: "11111111-1111-4111-8111-111111111111" },
    { sink: { log: push, warn: push } },
  );
  try {
    await routeFixture(context, (route) => {
      const request = route.request();
      const pathname = new URL(request.url()).pathname;
      if (request.method() === "POST")
        return route.fulfill({ status: 200, contentType: "text/html", body: portfolio });
      return route.fulfill({
        contentType: "text/html",
        body: pathname === "/ibank/loginPage.action" ? login : portfolio,
      });
    });
    const page = await context.newPage();
    const described = [];
    const result = await collectFromPage(
      page,
      credential,
      extractors,
      trace.setStage,
      () => {},
      () => {},
      () => {},
      trace,
      async (read, where) => {
        described.push([new URL(read.url()).pathname, where]);
      },
    );
    assert.equal(result.status, "success");
    // Each page the run reads is described once, where it is.
    assert.deepEqual(described, [
      ["/ibank/viewAccountPortfolio.html", { page: "portfolio" }],
      ["/ibank/accountDetails.action", { page: "account-details", ordinal: 0 }],
    ]);
    const http = lines.filter((line) => line.kind === "http");
    assert.ok(
      http.some(
        (line) =>
          line.method === "POST" &&
          line.path === "/ibank/logonActionSimple.action" &&
          line.status === 200,
      ),
    );
    assert.ok(http.some((line) => line.path === "/ibank/accountDetails.action"));
    assert.ok(
      lines.some((line) => line.kind === "page" && line.path === "/ibank/loginPage.action"),
    );
    for (const op of ["login-navigate", "portfolio-ready", "portfolio-extract", "account-extract"])
      assert.ok(
        lines.some((line) => line.op === op && line.kind === "wait" && line.outcome === "success"),
        op,
      );
    assert.ok(lines.every((line) => line.runId === "11111111-1111-4111-8111-111111111111"));
    assert.equal(JSON.stringify(lines).includes(secret), false);
  } finally {
    await context.close();
  }
});

test("a failed wait writes the page it stopped on", async () => {
  const context = await offlineContext();
  const lines = [];
  const push = (line) => lines.push(JSON.parse(line));
  // A short numeric security number must be masked as a whole digit run
  // wherever it shows, here in the page title the failed wait reads.
  const shortCredential = { ...credential, securityNumber: "4821" };
  const trace = createRunTrace(
    { credential: shortCredential, runId: "11111111-1111-4111-8111-111111111111" },
    { sink: { log: push, warn: push } },
  );
  try {
    await routeFixture(context, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<title>Log on 4821</title>${login}`,
      }),
    );
    const page = await context.newPage();
    const failure = await collectFromPage(
      page,
      shortCredential,
      extractors,
      trace.setStage,
      () => {},
      () => {},
      () => {},
      trace,
    ).catch(publicFailure);
    assert.equal(failure.status, "failed");
    // The bank answers the portfolio with its login page again.
    assert.equal(failure.reason, "login-rejected");
    const failed = lines.find((line) => line.kind === "wait" && line.outcome === "failed");
    assert.equal(failed?.op, "portfolio-ready");
    assert.equal(failed?.message, "login-rejected");
    assert.equal(failed?.page?.path, "/ibank/viewAccountPortfolio.html");
    assert.equal(failed?.page?.title, "Log on <secret>");
    assert.equal(JSON.stringify(lines).includes("4821"), false);
    assert.equal(JSON.stringify(lines).includes(secret), false);
  } finally {
    await context.close();
  }
});

test("native form POST and 302 redirect complete once without upstream bank I/O", async () => {
  // Fetch interception includes the native POST's server redirect, which
  // Playwright context.route deliberately does not intercept. The global
  // rejecting loopback proxy still blocks any accidental upstream connection.
  const context = await browser.newContext();
  const page = await context.newPage();
  const session = await context.newCDPSession(page);
  const pending = [];
  const fixtureFailures = [];
  const requests = [];
  const pausedRequests = [];
  page.on("request", (request) => requests.push(request));
  let submits = 0;
  let handlersRan = false;
  let portfolioGets = 0;
  let detailsGets = 0;
  const stages = [];
  let loginPostsObserved = 0;
  const nativeLogin =
    login.slice(0, login.indexOf("<script>")) +
    `<script>
    for (const id of ['securityNumber','internet-password'])
      document.getElementById(id).addEventListener('blur', event => { event.target.value = 'mapped'; });
    </script>`;
  session.on("Fetch.requestPaused", (event) => {
    pausedRequests.push({ url: event.request.url, method: event.request.method });
    const send = (method, params) =>
      pending.push(
        session.send(method, params).catch((error) => {
          fixtureFailures.push(error);
        }),
      );
    const url = new URL(event.request.url);
    let body = portfolio;
    let responseCode = 200;
    const responseHeaders = [{ name: "content-type", value: "text/html" }];
    if (url.origin !== "https://ibanking.stgeorge.com.au") {
      send("Fetch.failRequest", { requestId: event.requestId, errorReason: "BlockedByClient" });
      return;
    }
    if (url.pathname === "/ibank/loginPage.action" && event.request.method === "GET")
      body = nativeLogin;
    else if (
      url.pathname === "/ibank/logonActionSimple.action" &&
      event.request.method === "POST"
    ) {
      submits++;
      const form = new URLSearchParams(event.request.postData);
      handlersRan =
        form.get("securityNumber") === "mapped" &&
        form.get("password") === "mapped" &&
        form.get("devicePrint") === "normal-handler";
      responseCode = 302;
      body = "";
      responseHeaders.push({ name: "location", value: "/ibank/viewAccountPortfolio.html" });
    } else if (
      url.pathname === "/ibank/viewAccountPortfolio.html" &&
      event.request.method === "GET"
    )
      portfolioGets++;
    else if (url.pathname === "/ibank/accountDetails.action" && event.request.method === "GET")
      detailsGets++;
    else {
      send("Fetch.failRequest", { requestId: event.requestId, errorReason: "BlockedByClient" });
      return;
    }
    send("Fetch.fulfillRequest", {
      requestId: event.requestId,
      responseCode,
      responseHeaders,
      body: Buffer.from(body).toString("base64"),
    });
  });
  try {
    await session.send("Fetch.enable", { patterns: [{ requestStage: "Request" }] });
    const result = await collectFromPage(
      page,
      credential,
      extractors,
      (value) => stages.push(value),
      () => loginPostsObserved++,
    );
    assert.equal(result.status, "success");
    assert.equal(submits, 1);
    assert.equal(loginPostsObserved, 1);
    assert.equal(handlersRan, true);
    assert.equal(portfolioGets, 1);
    assert.equal(detailsGets, 1);
    const submitted = requests.find((request) => request.method() === "POST");
    const redirected = requests.find((request) => request.redirectedFrom() === submitted);
    assert.equal((await submitted.response()).status(), 302);
    assert.equal(redirected.method(), "GET");
    assert.equal(
      redirected.url(),
      "https://ibanking.stgeorge.com.au/ibank/viewAccountPortfolio.html",
    );
    assert.ok(
      requests.every((request) =>
        pausedRequests.some(
          (paused) => paused.url === request.url() && paused.method === request.method(),
        ),
      ),
    );
    await Promise.all(pending);
    assert.equal(fixtureFailures.length, 0);
    assert.ok(stages.includes("login-submit"));
    assert.ok(stages.includes("login-result-state"));
    assert.equal(JSON.stringify(result).includes(secret), false);
  } finally {
    await Promise.allSettled(pending);
    await session.detach().catch(() => {});
    await context.close();
  }
});

test("a page evaluation failure after submit is diagnosed at login-result-state", async () => {
  const context = await offlineContext();
  const events = [];
  const diagnostic = createRuntimeDiagnostics({ emit: (value) => events.push(JSON.parse(value)) });
  let submits = 0;
  try {
    await routeFixture(context, (route) => {
      const posted = route.request().method() === "POST";
      if (posted) submits++;
      return route.fulfill({
        contentType: "text/html",
        body:
          new URL(route.request().url()).pathname === "/ibank/loginPage.action" ? login : portfolio,
      });
    });
    const page = await context.newPage();
    const evaluate = page.evaluate.bind(page);
    page.evaluate = (...args) => {
      if (page.url().endsWith("/ibank/viewAccountPortfolio.html"))
        return Promise.reject(new Error(secret));
      return evaluate(...args);
    };
    const result = await collectFromPage(
      page,
      credential,
      extractors,
      diagnostic.stage,
      diagnostic.loginPost,
    ).catch((error) => {
      diagnostic.failure(error);
      return publicFailure(error);
    });
    assert.deepEqual(result, { status: "failed", reason: "runtime-failed" });
    assert.equal(submits, 1);
    assert.equal(events.length, 1);
    assert.equal(events[0].stage, "login-result-state");
    assert.equal(events[0].errorType, "Error");
    assert.equal(events[0].loginPostCount, 1);
    assert.equal(JSON.stringify(events).includes(secret), false);
  } finally {
    await context.close();
  }
});

test("a history found on a further page replaces the first view's rows of its own account", async () => {
  const row = (description) => ({
    dateText: "01/06/2024",
    description,
    category: "",
    debitText: "$1.00",
    creditText: "",
    balanceText: "$1.00",
  });
  const history = {
    accountKey: "a".repeat(64),
    historyState: "observed",
    openingBalanceText: "$2.00",
    closingBalanceText: "$1.00",
    transactions: [row("Synthetic purchase")],
    historyFrom: "2019-12-25",
    historyTo: "2026-12-25",
  };
  const statements = { files: [], result: "unused", missing: [], walked: {} };
  for (const [found, replaced] of [
    [[history], true],
    [[undefined], false],
    [undefined, false],
    [[{ ...history, accountKey: "b".repeat(64) }], false],
    [[{ ...history, transactions: Array(500).fill(row("x".repeat(5_000))) }], false],
  ]) {
    const context = await offlineContext();
    try {
      await routeFixture(context, (route) =>
        route.fulfill({
          contentType: "text/html",
          body:
            new URL(route.request().url()).pathname === "/ibank/loginPage.action"
              ? login
              : portfolio,
        }),
      );
      const result = await collectFromPage(
        await context.newPage(),
        credential,
        extractors,
        ...Array.from({ length: 6 }),
        async () => found && { histories: found, statements },
      );
      assert.equal(result.status, "success");
      assert.equal(result.statements, found && statements);
      const { accounts } = parseStGeorgeSnapshot(result.snapshot);
      assert.equal(accounts.length, 1);
      assert.equal(accounts[0].currentBalanceText, "$1.00");
      assert.equal(accounts[0].historyState, replaced ? "observed" : "unknown");
      assert.equal(accounts[0].historyFrom, replaced ? "2019-12-25" : null);
      assert.equal(accounts[0].transactions.length, replaced ? 1 : 0);
    } finally {
      await context.close();
    }
  }
});

test("rejects a challenge appearing during the final asynchronous extraction", async () => {
  const context = await offlineContext();
  try {
    await routeFixture(context, (route) =>
      route.fulfill({
        contentType: "text/html",
        body:
          new URL(route.request().url()).pathname === "/ibank/loginPage.action" ? login : portfolio,
      }),
    );
    const result = await collectFromPage(await context.newPage(), credential, {
      ...extractors,
      async extractAccountDetails() {
        await Promise.resolve();
        document.body.innerHTML = "<h1>Verify your identity</h1>";
        return {
          accountKey: "a".repeat(64),
          transactions: [],
          historyState: "unknown",
          pendingState: "unknown",
          openingBalanceText: null,
          closingBalanceText: null,
        };
      },
    }).catch(publicFailure);
    assert.deepEqual(result, { status: "failed", reason: "authentication-challenge" });
  } finally {
    await context.close();
  }
});

test("a rejection after the sole login POST is not retried", async () => {
  const context = await offlineContext();
  let submits = 0;
  try {
    await routeFixture(context, (route) => {
      const posted = route.request().method() === "POST";
      if (posted) submits++;
      return route.fulfill({
        status: posted ? 403 : 200,
        contentType: "text/html",
        body: posted ? "<h1>Access Denied</h1>" : login,
      });
    });
    const result = await collectFromPage(await context.newPage(), credential, extractors).catch(
      publicFailure,
    );
    assert.equal(result.status, "failed");
    assert.equal(submits, 1);
  } finally {
    await context.close();
  }
});

test("HTTP runtime serializes runs and sanitizes thrown errors", async () => {
  let release;
  let began;
  const started = new Promise((resolve) => {
    began = resolve;
  });
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const server = createServer(async () => {
    began();
    await gate;
    throw new Error(secret);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}/collect`;
  const init = { method: "POST", body: JSON.stringify({ credential, egress: "direct" }) };
  try {
    const first = fetch(url, init);
    await started;
    const second = await fetch(url, init);
    assert.equal(second.status, 409);
    assert.deepEqual(await second.json(), { status: "failed", reason: "busy" });
    release();
    assert.deepEqual(await (await first).json(), { status: "failed", reason: "runtime-failed" });
  } finally {
    release();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a relay check needs no login, and answers only with what it saw", async () => {
  const checked = [];
  const answer = { ok: true, httpStatus: 200, browserMs: 1, pageMs: 2 };
  const server = createServer(
    async () => assert.fail("a check never collects"),
    async (value) => {
      checked.push(value);
      if (checked.length > 1) throw new Error(secret);
      return answer;
    },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const ask = (body) =>
    fetch(`http://127.0.0.1:${server.address().port}/relay-check`, {
      method: "POST",
      body: JSON.stringify(body),
    });
  try {
    const access = { relayUrl: "ws://relay.internal/tcp" };
    const response = await ask(access);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), answer);
    assert.deepEqual(checked, [access]);
    for (const body of [{}, null, { relayUrl: "ws://other.invalid/tcp" }])
      assert.equal((await ask(body)).status, 400);
    const failed = await ask(access);
    assert.equal(failed.status, 503);
    assert.deepEqual(await failed.json(), { status: "failed", reason: "runtime-failed" });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

for (const [outcome, expected] of [
  ["portfolio", "success"],
  ["challenge", "authentication-challenge"],
])
  test(`waits for delayed portfolio rendering and stops a delayed ${outcome}`, async () => {
    const context = await offlineContext();
    let submits = 0;
    let sawEmptyPortfolio = false;
    let extractionCalls = 0;
    const delayedBody = `<main id="delayed"></main><script>
      setTimeout(() => {
        document.querySelector('#delayed').innerHTML = ${JSON.stringify(
          outcome === "portfolio"
            ? portfolio
            : '<h1>Verify your identity</h1><input autocomplete="one-time-code">',
        )};
      }, 750);
    </script>`;
    try {
      await routeFixture(context, (route) => {
        const request = route.request();
        if (request.method() === "POST") submits++;
        const pathname = new URL(request.url()).pathname;
        return route.fulfill({
          contentType: "text/html",
          body:
            pathname === "/ibank/loginPage.action"
              ? login
              : pathname === "/ibank/viewAccountPortfolio.html"
                ? delayedBody
                : portfolio,
        });
      });
      const page = await context.newPage();
      const evaluate = page.evaluate.bind(page);
      page.evaluate = async (fn, ...args) => {
        if (fn === extractors.extractPortfolio) extractionCalls++;
        const value = await evaluate(fn, ...args);
        if (
          fn.name === "readState" &&
          page.url().endsWith("/ibank/viewAccountPortfolio.html") &&
          value.portfolio === false
        )
          sawEmptyPortfolio = true;
        return value;
      };
      const result = await collectFromPage(page, credential, extractors).catch(publicFailure);
      assert.equal(sawEmptyPortfolio, true);
      assert.equal(submits, 1);
      if (expected === "success") {
        assert.equal(result.status, "success");
        assert.equal(extractionCalls, 1);
      } else {
        assert.deepEqual(result, { status: "failed", reason: expected });
        assert.equal(extractionCalls, 0);
      }
      assert.equal(JSON.stringify(result).includes(secret), false);
    } finally {
      await context.close();
    }
  });

test("notices are read in a real page: alerts first, visible only, login page after a submit", async () => {
  const context = await offlineContext();
  const notices = `<h1>Log on</h1><h2 style="display:none">Hidden ${secret}</h2>
    <div class="banner"><h2>Internet Banking</h2></div>
    <div role="alert">The details you entered don't match our records.</div>
    <p class="error">${"e".repeat(500)}</p>`;
  await routeFixture(context, (route) =>
    route.fulfill({ status: 200, contentType: "text/html", body: notices }),
  );
  const page = await context.newPage();
  try {
    await page.goto("https://ibanking.stgeorge.com.au/ibank/loginPage.action");
    const expected = [
      "The details you entered don't match our records.",
      "e".repeat(400),
      "Log on",
      "Internet Banking",
    ];
    assert.deepEqual(await page.evaluate(readNotices, true), expected);
    assert.deepEqual(await page.evaluate(readNotices, false), expected);
    // Any other page of the bank is read only before a login was submitted.
    await page.goto("https://ibanking.stgeorge.com.au/ibank/viewAccountPortfolio.html");
    assert.deepEqual(await page.evaluate(readNotices, true), []);
    assert.deepEqual(await page.evaluate(readNotices, undefined), []);
    assert.equal((await page.evaluate(readNotices, false)).length, 4);
    await page.goto("about:blank");
    assert.deepEqual(await page.evaluate(readNotices, false), []);
  } finally {
    await context.close();
  }
});
