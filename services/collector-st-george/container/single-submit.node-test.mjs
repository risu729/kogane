import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { after, before, test } from "node:test";
import { chromium } from "playwright";
import { collectFromPage, publicFailure } from "./browser.mjs";
import { guardSingleSubmit } from "./single-submit.mjs";

const credential = { userId: "synthetic", securityNumber: "synthetic", password: "synthetic" };
const html = { "content-type": "text/html" };
const RELOAD = "<p>one moment</p><script>location.reload()</script>";
let browser;
before(async () => {
  browser = await chromium.launch({
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
  });
});
after(() => browser?.close());

const WORKER = `oninstall = () => skipWaiting();
onactivate = (event) => event.waitUntil(clients.claim());
onfetch = (event) => event.respondWith(fetch(event.request));`;

/** A loopback site that answers each POST with `answer(count)`. */
async function site(answer) {
  const posts = [];
  const server = http.createServer(async (request, response) => {
    if (request.method === "POST") {
      let body = "";
      for await (const chunk of request) body += chunk;
      posts.push(`${request.url} ${body}`);
      const { status = 200, headers = html, body: page = "" } = answer(posts.length);
      response.writeHead(status, headers).end(page);
      return;
    }
    if (request.url === "/worker.js") {
      response.writeHead(200, { "content-type": "text/javascript" }).end(WORKER);
      return;
    }
    response
      .writeHead(200, html)
      .end('<form method="post" action="/login"><input name="password"><button>Go</button></form>');
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { origin, posts, close: () => new Promise((resolve) => server.close(resolve)) };
}

async function submit(answer, { guarded = true, serviceWorker = false } = {}) {
  const { origin, posts, close } = await site(answer);
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    // As in the GLOBAL PASS container: Playwright intercepts every request too.
    await context.route("**/*", (route) => route.continue());
    await page.goto(`${origin}/`);
    await page.locator("input").fill("synthetic");
    if (serviceWorker) {
      await page.evaluate(() => navigator.serviceWorker.register("/worker.js"));
      await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
    }
    let calls = 0;
    const guard = guarded
      ? await guardSingleSubmit(page, `${origin}/login`, () => (calls += 1))
      : undefined;
    await page.locator("button").click();
    await page.waitForTimeout(700);
    return { posts, url: page.url().slice(origin.length), repeats: guard?.repeats(), calls };
  } finally {
    await context.close();
    await close();
  }
}

test("without the guard Chromium repeats the login POST of a reloading answer", async () => {
  const { posts } = await submit(() => ({ body: RELOAD }), { guarded: false });
  assert.ok(posts.length > 2, `${posts.length} POSTs`);
});

test("a reloading answer sends the login once", async () => {
  const result = await submit(() => ({ body: RELOAD }));
  assert.deepEqual(result.posts, ["/login password=synthetic"]);
  assert.equal(result.url, "/login");
  assert.equal(result.calls, 1);
  assert.ok(result.repeats >= 1);
});

test("a late reload is stopped too", async () => {
  const late = "<script>setTimeout(() => location.reload(), 300)</script>";
  const result = await submit(() => ({ body: late }));
  assert.equal(result.posts.length, 1);
  assert.equal(result.repeats, 1);
});

test("a 307 redirect back to the login address is stopped", async () => {
  const result = await submit(() => ({ status: 307, headers: { location: "/login?again" } }));
  assert.equal(result.posts.length, 1);
  assert.equal(result.repeats, 1);
});

test("a session id in the path does not hide a repeat", async () => {
  const result = await submit(() => ({
    status: 307,
    headers: { location: "/login;jsessionid=synthetic" },
  }));
  assert.equal(result.posts.length, 1);
  assert.equal(result.repeats, 1);
});

test("a 307 hop to another address passes once and is then guarded", async () => {
  const result = await submit((count) =>
    count === 1 ? { status: 307, headers: { location: "/moved" } } : { body: RELOAD },
  );
  assert.deepEqual(result.posts, ["/login password=synthetic", "/moved password=synthetic"]);
  assert.ok(result.repeats >= 1);
});

test("a service worker cannot send the login again", async () => {
  const result = await submit(() => ({ body: RELOAD }), { serviceWorker: true });
  assert.equal(result.posts.length, 1);
  assert.ok(result.repeats >= 1);
});

test("a later POST to another address passes, also below the login prefix", async () => {
  const next =
    '<form method="post" action="/login-out"></form><script>document.forms[0].submit()</script>';
  const result = await submit((count) => ({ body: count === 1 ? next : "<p>signed out</p>" }));
  assert.deepEqual(
    result.posts.map((post) => post.split(" ")[0]),
    ["/login", "/login-out"],
  );
  assert.equal(result.repeats, 0);
});

test("an ordinary redirect passes", async () => {
  const result = await submit(() => ({ status: 302, headers: { location: "/home" } }));
  assert.equal(result.posts.length, 1);
  assert.equal(result.url, "/home");
  assert.equal(result.repeats, 0);
  assert.equal(result.calls, 0);
});

test("a bank login answer that reloads itself ends the run after one POST", async () => {
  const context = await browser.newContext();
  let posts = 0;
  let observed = 0;
  try {
    const page = await context.newPage();
    const session = await context.newCDPSession(page);
    session.on("Fetch.requestPaused", ({ requestId, request }) => {
      const posted = request.method === "POST";
      if (posted) posts += 1;
      const body = posted
        ? RELOAD
        : `<form id="logonAction" method="POST" action="/ibank/logonActionSimple.action">
           <input id="access-number" name="userId"><input id="securityNumber" name="securityNumber">
           <input id="internet-password" name="password">
           <button id="logonButton" name="Login">Logon</button></form>`;
      session
        .send("Fetch.fulfillRequest", {
          requestId,
          responseCode: 200,
          responseHeaders: [{ name: "content-type", value: "text/html" }],
          body: Buffer.from(body).toString("base64"),
        })
        .catch(() => {});
    });
    await session.send("Fetch.enable");
    const result = await collectFromPage(
      page,
      credential,
      {},
      () => {},
      () => (observed += 1),
    ).catch(publicFailure);
    // The answer's own address is no known page: the run stops and, with a
    // login POST observed, pauses later logins.
    assert.deepEqual(result, { status: "failed", reason: "unexpected-route" });
    // The page keeps reloading after the run gave up on it.
    await page.waitForTimeout(500);
    assert.equal(posts, 1);
    assert.ok(observed >= 1);
  } finally {
    await context.close();
  }
});
