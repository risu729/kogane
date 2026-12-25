// Drives the real browser module against synthetic pages in an offline
// Chromium. Only the Browser Run launch differs.
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _connectToBrowser } from "@cloudflare/puppeteer/internal/common/BrowserConnector.js";
import { chromium } from "playwright";
import type { SignPasskey } from "../../../packages/collection/src/passkey";
import { createTrace } from "../../../packages/collector-diagnostics/src/trace";
import { traceText } from "../../../packages/collector-diagnostics/test/trace-text";
import { capture, RecruitFailure } from "../src/collection";
import { INQUIRIES, ORIGIN, type Source } from "../src/inquiry";
import { FORM, LOGIN_PAGE, PASSKEY_POST, render, sample } from "./markup";

const LOGIN = ORIGIN + "/member/OIDCLogin/index/?client_id=synthetic&prompt=login";
const LOGIN_POST = ORIGIN + PASSKEY_POST;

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
let asked: Parameters<SignPasskey>[0][] = [];
let launchedWith: unknown;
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
  if (url === LOGIN) return { html: pages[LOGIN] ?? LOGIN_PAGE };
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
  // A hosted browser has no passkey of its own to offer.
  await page.evaluateOnNewDocument(() => {
    PublicKeyCredential.isConditionalMediationAvailable = async () => false;
  });
  const { targetInfo } = await cdp.send("Target.getTargetInfo");
  return { network, page, targetId: targetInfo.targetId };
}

// The pinned Browser Run library itself, connected to the local Chromium. The
// newest connection sees a request first, so the collector's own interception
// comes before the synthetic network.
await mock.module("@cloudflare/puppeteer", () => ({
  default: {
    launch: async (_binding: unknown, options: unknown) => {
      launchedWith = options;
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
  asked = [];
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

const text = (value: string) => Buffer.from(value).toString("base64url");
const SIGNATURE = Buffer.alloc(70, 0xfb).toString("base64url");
const signs: SignPasskey = async (request) => {
  asked.push(request);
  return {
    credentialId: text("synthetic-credential"),
    clientDataJSON: text("synthetic-client-data"),
    authenticatorData: text("synthetic-authenticator"),
    signature: SIGNATURE,
    userHandle: text("synthetic-user"),
  };
};

async function open(source: Source, beforeLogin = async () => {}, sign = signs) {
  // The provider forwards a finished sign-in to the page that asked for it.
  pages[afterLogin] ??= `<script>location.replace("${INQUIRIES[source].page}")</script>`;
  const trace = createTrace(source, "synthetic", {
    sink: { log: (line) => void lines.push(line), warn: (line) => void lines.push(line) },
  });
  return openSession({} as BrowserRun, source, { sign, beforeLogin }, trace, 3_000);
}

const code = (task: Promise<unknown>) =>
  task.then(
    () => "completed",
    (error: RecruitFailure) => error.code,
  );

for (const source of ["recruit-point", "ponta"] as const)
  test(`${source}: one signature leads to the page and its cells`, async () => {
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
    expect(asked).toEqual([
      {
        origin: ORIGIN,
        request: {
          challenge: Buffer.alloc(32, 7).toString("base64url"),
          rpId: "point.recruit.co.jp",
          allowCredentials: [],
          userVerification: "required",
        },
      },
    ]);
    expect(closed).toBe(1);
    // The vault may take longer than a browser waits for a command by default.
    expect(launchedWith).toEqual({ keep_alive: 120_000 });
    expect(lines.length).toBeGreaterThan(0);
    expect(traceText(lines)).not.toMatch(/c3ludGhldGlj|private-member-name|1,380|1200/u);
  });

test("any other page after the submit ends the run with its own reason", async () => {
  const other = ORIGIN + "/member/other/";
  for (const [path, html, reason] of [
    [LOGIN + "&rejected=1", FORM + "<p>rejected</p>", "login-unconfirmed"],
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

test("a page that reloads itself after the submit cannot send the signature again", async () => {
  repeat = true;
  const session = await open("ponta");
  expect(await code(session.signIn())).toBe("login-unconfirmed");
  await session.close();
  expect(posts).toEqual([LOGIN_POST]);
  expect(lines.join("\n")).toContain("login-posts-stopped");
}, 60_000);

test("a script that sends the signature twice is stopped", async () => {
  pages[LOGIN] = LOGIN_PAGE.replace(
    "form.submit();",
    `await fetch("/member/passkey/first/", { method: "POST", body: form.elements.answer.value }).catch(() => {}); form.submit();`,
  );
  const session = await open("ponta");
  const signIn = code(session.signIn());
  while (!lines.join().includes("login-posts-stopped")) await Bun.sleep(50);
  await session.close();
  expect(await signIn).toBe("login-unconfirmed");
  expect(posts).toEqual([ORIGIN + "/member/passkey/first/"]);
}, 60_000);

test("a page can put its own toJSON on the answer, as @github/webauthn-json does", async () => {
  pages[LOGIN] = LOGIN_PAGE.replace(
    "const form =",
    `(function () { "use strict"; const { id, response } = answer; answer.toJSON = () => ({
      id, signature: btoa(String.fromCharCode(...new Uint8Array(response.signature))) }); })();
    const form =`,
  );
  const session = await open("ponta");
  await session.signIn();
  await session.close();
  expect(posts).toEqual([LOGIN_POST]);
  expect(lines.join()).toContain('"login-posts"');
}, 60_000);

test("a page whose script fails with the answer says where, without a value", async () => {
  pages[LOGIN] = LOGIN_PAGE.replace(
    "const form =",
    `for (const fail of [() => answer.response.getTransports(answer.response.userHandle.byteLength), () => answer.none.privateName]) {
      try { fail(); } catch (error) {
        await fetch("/member/passkey/error/", { method: "POST", body: new URLSearchParams({ error, user: "Private Name" }) });
      }
    }
    await navigator.credentials.get({ publicKey: { challenge: new Uint8Array(32) } }).catch(() => {});
    await new Promise(() => {});
    const form =`,
  );
  const session = await open("ponta");
  expect(await code(session.signIn())).toBe("login-unconfirmed");
  await session.close();
  const notes = lines.map((line) => JSON.parse(line)).filter(({ kind }) => kind === "count");
  expect(notes.map(({ name }) => name)).toEqual([
    "passkey-read-response",
    "passkey-read-response-get-transports-undefined",
    "passkey-read-response-user-handle",
    "passkey-error-type-error",
    "passkey-error-get-transports",
    "passkey-read-other-undefined",
    "passkey-error-other",
    "passkey-asked-again",
  ]);
  expect(traceText(lines)).not.toMatch(/private.?name/iu);
}, 60_000);

test("what the page reports about the browser does not take the place of the sign-in", async () => {
  const report = `navigator.sendBeacon("/member/log/", new Blob(["synthetic"]))`;
  pages[LOGIN] =
    LOGIN_PAGE.replace("form.submit();", `${report}; form.submit();`) +
    `<script>setInterval(() => ${report}, 50)</script>`;
  const session = await open("ponta", () => Bun.sleep(300));
  await session.signIn();
  await session.close();
  expect(posts.filter((url) => url === LOGIN_POST)).toEqual([LOGIN_POST]);
}, 60_000);

test("a run that ends while the signature is made sends nothing afterwards", async () => {
  closeDelay = 2_000;
  let finish = () => {};
  const signing = Promise.withResolvers<void>();
  const session = await open("ponta", undefined, async (request) => {
    signing.resolve();
    await new Promise<void>((resolve) => (finish = resolve));
    return signs(request);
  });
  const signIn = code(session.signIn());
  await signing.promise;
  const close = session.close();
  finish();
  expect(await signIn).toBe("login-not-submitted");
  await close;
  expect(posts).toEqual([]);
}, 60_000);

test("a run that ends while the login is recorded gives the page no signature", async () => {
  closeDelay = 2_000;
  let close: Promise<void> | undefined;
  const session = await open("ponta", async () => {
    close = session.close();
  });
  expect(await code(session.signIn())).toBe("login-not-submitted");
  await close;
  expect(posts).toEqual([]);
}, 60_000);

test("a signature that the page still holds when the run ends does not leave", async () => {
  closeDelay = 2_000;
  pages[LOGIN] = LOGIN_PAGE.replace("form.submit();", "setTimeout(() => form.submit(), 500);");
  const session = await open("ponta");
  const signIn = code(session.signIn());
  while (!lines.join().includes('"op":"member-login"')) await Bun.sleep(20);
  await session.close();
  await signIn;
  expect(posts).toEqual([]);
  expect(lines.join()).toContain("login-posts-stopped");
}, 60_000);

test("a page that changes while the signature is made does not get it", async () => {
  for (const [script, reason] of [
    ["document.body.append('画像認証')", "verification-required"],
    ["stopWaiting.abort()", "login-not-submitted"],
    ["location.reload()", "login-not-submitted"],
  ] as const) {
    let recorded = 0;
    pages[LOGIN] =
      "<script>const stopWaiting = new AbortController()</script>" +
      LOGIN_PAGE.replace("credentials.get({", "credentials.get({ signal: stopWaiting.signal,") +
      `<script>setTimeout(() => { if (!sessionStorage.done) { sessionStorage.done = 1; ${script}; } }, 1000)</script>`;
    const session = await open(
      "ponta",
      async () => void recorded++,
      async (request) => {
        await Bun.sleep(2_000);
        return signs(request);
      },
    );
    expect(await code(session.signIn())).toBe(reason);
    await session.close();
    expect(posts).toEqual([]);
    expect(recorded).toBe(reason === "verification-required" ? 0 : 1);
  }
}, 60_000);

test("a signature that is not given ends the run with its own reason", async () => {
  const session = await open("ponta", undefined, async () => {
    throw new RecruitFailure("login-refused");
  });
  expect(await code(session.signIn())).toBe("login-refused");
  await session.close();
  expect(posts).toEqual([]);
});

test("a login page that asks before it is left still submits once", async () => {
  pages[LOGIN] =
    LOGIN_PAGE + "<script>addEventListener('beforeunload', (e) => e.preventDefault())</script>";
  const session = await open("ponta");
  await session.signIn();
  await session.close();
  expect(posts).toEqual([LOGIN_POST]);
}, 60_000);

test("a changed login form or a check before it is not submitted", async () => {
  for (const [html, reason] of [
    [LOGIN_PAGE.replace("doAuth", "other"), "login-form-unsupported"],
    [LOGIN_PAGE + "<p>画像認証</p>", "verification-required"],
  ] as const) {
    pages[LOGIN] = html;
    const session = await open("recruit-point");
    expect(await code(session.signIn())).toBe(reason);
    await session.close();
    expect([asked, posts]).toEqual([[], []]);
  }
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
