// Drives the real browser module against synthetic pages in an offline
// Chromium. Only the Browser Run launch differs.
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _connectToBrowser } from "@cloudflare/puppeteer/internal/common/BrowserConnector.js";
import { chromium } from "playwright";
import { createTrace } from "../../../packages/collector-diagnostics/src/trace";
import { traceText } from "../../../packages/collector-diagnostics/test/trace-text";
import { capture, type RecruitFailure } from "../src/collection";
import { INQUIRIES, ORIGIN, type Source } from "../src/inquiry";
import { FORM, render, sample } from "./markup";

const LOGIN = ORIGIN + "/member/OIDCLogin/index/?client_id=synthetic&prompt=login";
const LOGIN_POST = ORIGIN + "/member/OIDCLogin/doAuth";

/** Chromium names its debugging port in this file, which can appear, or fill,
 * only after Playwright has reported the browser as launched. */
async function devToolsEndpoint(file: string): Promise<string> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const text = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    const [, port, path] = /^(\d+)\n(\/devtools\/browser\/[\w-]{36})$/u.exec(text.trim()) ?? [];
    if (port && path) return `ws://127.0.0.1:${port}${path}`;
    if (Date.now() > deadline) throw new Error("Chromium named no debugging port in 20 s");
    await Bun.sleep(50);
  }
}

const profile = await mkdtemp(join(tmpdir(), "recruit-chromium-"));
const chrome = await chromium.launchPersistentContext(profile, {
  executablePath: process.env["CHROMIUM_PATH"] ?? chromium.executablePath(),
  offline: true,
  args: ["--remote-debugging-port=0"],
});
// Playwright would answer a dialog before the collector does.
chrome.on("page", (page) => page.on("dialog", () => {}));
const endpoint = await devToolsEndpoint(join(profile, "DevToolsActivePort"));
afterAll(async () => {
  await chrome.close();
  await rm(profile, { recursive: true, force: true });
});

let posts: string[] = [];
let closed = 0;
let closeDelay = 0;
let signedIn = false;
/** The login answers its POST with a page that reloads itself. */
let repeat = false;
let lines: string[] = [];
/** Where the login POST leads, and what each page shows. */
let afterLogin = "";
let pages: Record<string, string> = {};

function answer(method: string, url: string): { path?: string; html: string } {
  if (method === "POST" && url === LOGIN_POST) {
    if (repeat) return { html: "<script>location.reload()</script>" };
    signedIn = true;
    return { path: afterLogin, html: "" };
  }
  if (url === LOGIN) return { html: pages[LOGIN] ?? FORM };
  if (Object.values(INQUIRIES).some(({ page }) => page === url) && !signedIn)
    return { path: LOGIN, html: "" };
  return { html: pages[url] ?? "" };
}

const connect = () => _connectToBrowser({ browserWSEndpoint: endpoint, logger: () => undefined });

/** A page whose requests all end in `answer`. */
async function offlinePage() {
  const network = await connect();
  const page = await network.newPage();
  const cdp = await page.createCDPSession();
  cdp.on("Fetch.requestPaused", ({ requestId, request }) => {
    if (request.method !== "GET") posts.push(request.url);
    const { path, html } = answer(request.method, request.url);
    const reply = cdp.send("Fetch.fulfillRequest", {
      requestId,
      responseCode: path === undefined ? 200 : 302,
      responseHeaders: [
        path === undefined
          ? { name: "content-type", value: "text/html; charset=utf-8" }
          : { name: "location", value: path },
      ],
      body: Buffer.from(
        path === undefined ? "<!doctype html><meta charset=utf-8>" + html : "",
      ).toString("base64"),
    });
    // Closing the page can overtake the reply to a favicon request.
    reply.catch(() => {});
  });
  await cdp.send("Fetch.enable");
  const { targetInfo } = await cdp.send("Target.getTargetInfo");
  return { network, page, targetId: targetInfo.targetId };
}

// The pinned Browser Run library itself, connected to the local Chromium. The
// newest connection sees a request first, so the collector's own interception
// comes before the synthetic network.
await mock.module("@cloudflare/puppeteer", () => ({
  default: {
    launch: async () => {
      const { network, page, targetId } = await offlinePage();
      const browser = await connect();
      return {
        newPage: async () => {
          for (const target of browser.targets()) {
            const session = await target.createCDPSession();
            const { targetInfo } = await session.send("Target.getTargetInfo");
            await session.detach();
            if (targetInfo.targetId === targetId) return target.page();
          }
          throw new Error("synthetic page missing");
        },
        close: async () => {
          closed++;
          await Bun.sleep(closeDelay);
          await browser.disconnect();
          await page.close();
          await network.disconnect();
        },
      };
    },
  },
}));
const { openSession } = await import("../src/browser");

beforeEach(() => {
  posts = [];
  closed = 0;
  closeDelay = 0;
  signedIn = false;
  repeat = false;
  lines = [];
  afterLogin = ORIGIN + "/member/loginDelegate/done/";
  pages = {
    [INQUIRIES["recruit-point"].page]: render("recruit-point"),
    [INQUIRIES.ponta.page]: render("ponta"),
  };
});

async function open(source: Source, beforeLogin = async () => {}) {
  // The provider forwards a finished sign-in to the page that asked for it.
  pages[afterLogin] ??= `<script>location.replace("${INQUIRIES[source].page}")</script>`;
  const trace = createTrace(source, "synthetic", {
    sink: { log: (line) => void lines.push(line), warn: (line) => void lines.push(line) },
  });
  return openSession(
    {} as BrowserRun,
    source,
    { email: "synthetic@example.invalid", password: "synthetic", beforeLogin },
    trace,
  );
}

const code = (task: Promise<unknown>) =>
  task.then(
    () => "completed",
    (error: RecruitFailure) => error.code,
  );

for (const source of ["recruit-point", "ponta"] as const)
  test(`${source}: one submit leads to the page and its cells`, async () => {
    let recorded = 0;
    const session = await open(source, async () => {
      expect(posts).toEqual([]);
      recorded++;
    });
    await session.signIn();
    expect(capture(source, await session.read())).toBe(JSON.stringify(sample(source)));
    await session.close();
    expect(recorded).toBe(1);
    expect(posts).toEqual([LOGIN_POST]);
    expect(closed).toBe(1);
    expect(lines.length).toBeGreaterThan(0);
    expect(traceText(lines)).not.toMatch(/synthetic@example|private-member-name|1,380|1200/u);
  });

test("any other page after the submit ends the run with its own reason", async () => {
  const other = ORIGIN + "/member/other/";
  for (const [path, html, reason] of [
    [LOGIN, FORM + "<p>rejected</p>", "login-unconfirmed"],
    [other, "<p>確認コードを入力</p>", "verification-required"],
    [other, "<button>同意する</button>", "login-unconfirmed"],
  ] as const) {
    posts = [];
    signedIn = false;
    afterLogin = path;
    pages[path] = html;
    const session = await open("ponta");
    expect(await code(session.signIn())).toBe(reason);
    expect(posts).toEqual([LOGIN_POST]);
    await session.close();
  }
}, 60_000);

test("a page that reloads itself after the submit cannot send the password again", async () => {
  repeat = true;
  const session = await open("ponta");
  expect(await code(session.signIn())).toBe("login-unconfirmed");
  await session.close();
  expect(posts).toEqual([LOGIN_POST]);
  expect(lines.join("\n")).toContain("login-posts-stopped");
}, 60_000);

test("a page that submits a half-typed password by itself sends nothing", async () => {
  pages[LOGIN] =
    FORM +
    `<script>document.querySelector("#passwordText").addEventListener("input", (e) => {
      if (e.target.value.length === 3) e.target.form.submit();
    })</script>`;
  const session = await open("ponta", async () => {
    throw new Error("must not be recorded");
  });
  expect(await code(session.signIn())).toBe("login-form-unsupported");
  await session.close();
  expect(posts).toEqual([]);
}, 60_000);

test("a run that ends while the form is filled submits nothing afterwards", async () => {
  closeDelay = 2_000;
  let finish = () => {};
  const filled = Promise.withResolvers<void>();
  const session = await open("ponta", () => {
    filled.resolve();
    return new Promise((resolve) => (finish = resolve));
  });
  const signIn = code(session.signIn());
  await filled.promise;
  const close = session.close();
  finish();
  expect(await signIn).toBe("login-not-submitted");
  await close;
  expect(posts).toEqual([]);
}, 60_000);

test("a login page that asks before it is left still submits once", async () => {
  pages[LOGIN] =
    FORM + "<script>addEventListener('beforeunload', (e) => e.preventDefault())</script>";
  const session = await open("ponta");
  await session.signIn();
  await session.close();
  expect(posts).toEqual([LOGIN_POST]);
}, 60_000);

test("a changed login form or a check before it is not submitted", async () => {
  for (const [html, reason] of [
    [FORM.replace("doAuth", "other"), "login-form-unsupported"],
    [FORM + "<p>画像認証</p>", "verification-required"],
  ] as const) {
    pages[LOGIN] = html;
    const session = await open("recruit-point");
    expect(await code(session.signIn())).toBe(reason);
    expect(posts).toEqual([]);
    await session.close();
  }
});

test("a login that the form does not take is refused before a browser starts", async () => {
  for (const [email, password] of [
    ["", "synthetic"],
    ["synthetic-id", "synthetic"],
    ["synthetic@example.invalid\n", "synthetic"],
    ["synthetic@example.invalid", "synthetic\r"],
    ["synthetic@example.invalid", ""],
  ] as const)
    expect(
      await code(
        openSession(
          {} as BrowserRun,
          "ponta",
          { email, password, beforeLogin: async () => {} },
          createTrace("ponta", "synthetic", { sink: { log: () => {}, warn: () => {} } }),
        ),
      ),
    ).toBe("login-unsupported");
  expect(closed).toBe(0);
});

test("no login is posted when its attempt cannot be recorded", async () => {
  const session = await open("ponta", async () => {
    throw new Error("synthetic");
  });
  expect(await code(session.signIn())).toBe("login-not-submitted");
  expect(posts).toEqual([]);
  await session.close();
});

test("an unread page reports how many known elements it has and nothing it says", async () => {
  pages[INQUIRIES.ponta.page] = render("ponta").replace("ポイント通帳", "private-member-name");
  const session = await open("ponta");
  await session.signIn();
  expect(await code(session.read())).toBe("inquiry-unsupported");
  await session.close();
  expect(lines.join("\n")).toContain("summary-rows");
  expect(lines.join("\n")).not.toContain("private-member-name");
}, 60_000);

test("totals that do not agree yet are read again", async () => {
  const inquiry = INQUIRIES["recruit-point"].page;
  pages[inquiry] =
    render("recruit-point").replace("1,380", "0") +
    `<script>setTimeout(() => {
      document.querySelector(".point-total .pt-val-l").textContent = "1,380";
    }, 700)</script>`;
  const session = await open("recruit-point");
  await session.signIn();
  expect(await session.read()).toEqual(sample("recruit-point"));
  await session.close();
});

test("a sign-in or a check over the page ends the read", async () => {
  const inquiry = INQUIRIES["recruit-point"].page;
  for (const [overlay, reason] of [
    [FORM, "login-unconfirmed"],
    ['<div class="g-recaptcha">check</div>', "verification-required"],
  ] as const) {
    signedIn = false;
    // The page asks only once it has been shown.
    pages[inquiry] =
      render("recruit-point").replace("1,380", "synthetic") +
      `<template>${overlay}</template><script>setTimeout(() =>
        document.body.append(document.querySelector("template").content), 700)</script>`;
    const session = await open("recruit-point");
    await session.signIn();
    expect(await code(session.read())).toBe(reason);
    await session.close();
  }
}, 60_000);
