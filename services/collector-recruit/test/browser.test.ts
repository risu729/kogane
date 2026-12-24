// Drives the real browser module against synthetic pages in an offline
// Chromium. Only the Browser Run launch and one Puppeteer name differ.
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { chromium } from "playwright";
import { createTrace } from "../../../packages/collector-diagnostics/src/trace";
import { capture, type RecruitFailure } from "../src/collection";
import { INQUIRIES, ORIGIN, type Source } from "../src/inquiry";
import { FORM, render, sample } from "./markup";

const LOGIN = ORIGIN + "/member/OIDCLogin/index/?client_id=synthetic&prompt=login";
const LOGIN_POST = ORIGIN + "/member/OIDCLogin/doAuth";

const chrome = await chromium.launch({
  executablePath: process.env["CHROMIUM_PATH"] ?? chromium.executablePath(),
});
afterAll(() => chrome.close());

let posts: string[] = [];
let closed = 0;
let signedIn = false;
let lines: string[] = [];
/** Where the login POST leads, and what each page shows. */
let afterLogin = "";
let pages: Record<string, string> = {};

function answer(method: string, url: string): { path?: string; html: string } {
  if (method === "POST" && url === LOGIN_POST) {
    signedIn = true;
    return { path: afterLogin, html: "" };
  }
  if (url === LOGIN) return { html: pages[LOGIN] ?? FORM };
  if (Object.values(INQUIRIES).some(({ page }) => page === url) && !signedIn)
    return { path: LOGIN, html: "" };
  return { html: pages[url] ?? "" };
}

await mock.module("@cloudflare/puppeteer", () => ({
  default: {
    launch: async () => {
      const context = await chrome.newContext({ serviceWorkers: "block", offline: true });
      return {
        newPage: async () => {
          const page = await context.newPage();
          // Fetch pauses each redirect hop again. A Playwright route does not.
          const cdp = await context.newCDPSession(page);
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
            // Closing the session can overtake the reply to a favicon request.
            reply.catch(() => {});
          });
          await cdp.send("Fetch.enable");
          return Object.assign(page, {
            setViewport: (size: { width: number; height: number }) => page.setViewportSize(size),
          });
        },
        close: async () => {
          closed++;
          await context.close();
        },
      };
    },
  },
}));
const { openSession } = await import("../src/browser");

beforeEach(() => {
  posts = [];
  closed = 0;
  signedIn = false;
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
    expect(lines.join("\n")).not.toMatch(/synthetic@example|synthetic-private-name|1,380|1200/u);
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
}, 20_000);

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

test("no login is posted when its attempt cannot be recorded", async () => {
  const session = await open("ponta", async () => {
    throw new Error("synthetic");
  });
  expect(await code(session.signIn())).toBe("login-unconfirmed");
  expect(posts).toEqual([]);
  await session.close();
});

test("an unread page reports how many known elements it has and nothing it says", async () => {
  pages[INQUIRIES.ponta.page] = render("ponta").replace("ポイント通帳", "synthetic-private-name");
  const session = await open("ponta");
  await session.signIn();
  expect(await code(session.read())).toBe("inquiry-unsupported");
  await session.close();
  expect(lines.join("\n")).toContain("summary-rows");
  expect(lines.join("\n")).not.toContain("synthetic-private-name");
}, 20_000);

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
}, 20_000);
