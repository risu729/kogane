// Drives the real browser module against synthetic pages in an offline Chromium.
// The signature is made up. Only the Browser Run launch and the Puppeteer names
// that Playwright lacks differ.
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { chromium } from "playwright";
import type { PasskeyRequest, SignPasskey } from "../../../packages/collection/src/passkey";
import { ASSERTION } from "../../../packages/collection/test/login-fixture";
import type { BootstrapStep } from "../src/browser-bootstrap";
import { HISTORY_PAGE, HOME_PAGE, LOGIN_PAGE, MENU_PAGE, TRANSFER_PAGE } from "./login-markup";

const SUICA = "https://www.mobilesuica.com";
const JRE = "https://id.jreast.co.jp";

const chrome = await chromium.launch({
  executablePath: process.env["CHROMIUM_PATH"] ?? chromium.executablePath(),
});
afterAll(() => chrome.close());

/** What the page posted to JRE ID's login, in order. */
let posts: Record<string, unknown>[] = [];
let closed = 0;
let loginPage = LOGIN_PAGE;
let launchOptions: unknown;

function answer(url: URL, body: string): { type: string; text: string } {
  const html = (text: string) => ({ type: "text/html; charset=utf-8", text });
  switch (url.origin + url.pathname) {
    case `${SUICA}/`:
      return html(HOME_PAGE);
    // The real site redirects to JRE ID here.
    case `${SUICA}/ka/lg/RequestIdpAuthentication.aspx`:
      return html(`<script>location.replace("${JRE}/idcs/contents/login")</script>`);
    case `${JRE}/idcs/contents/login`:
      return html(loginPage);
    case `${JRE}/idcs/account/login`: {
      const fields = JSON.parse(body) as Record<string, unknown>;
      posts.push(fields);
      return {
        type: "application/json",
        text: JSON.stringify(
          "Fs2AuthenticationResponse" in fields
            ? { resultCode: "CO-SC0003", next: `${SUICA}/menu` }
            : { resultCode: "CO-SC0001", challenge: btoa("synthetic") },
        ),
      };
    }
    case `${SUICA}/menu`:
      return html(MENU_PAGE);
    case `${SUICA}/ka/lg/SuicaChangeTransfer.aspx`:
      return html(TRANSFER_PAGE);
    case `${SUICA}/iq/ir/SuicaDisp.aspx`:
      return html(HISTORY_PAGE);
    default:
      return html("");
  }
}

await mock.module("@cloudflare/puppeteer", () => ({
  default: {
    launch: async (_binding: unknown, options: unknown) => {
      launchOptions = options;
      const context = await chrome.newContext({ serviceWorkers: "block", offline: true });
      await context.route("**/*", async (route) => {
        const { type, text } = answer(
          new URL(route.request().url()),
          route.request().postData() ?? "",
        );
        await route.fulfill({ contentType: type, body: text });
      });
      return {
        newPage: async () => {
          const page = await context.newPage();
          const waitForFunction = page.waitForFunction.bind(page);
          const waitForSelector = page.waitForSelector.bind(page);
          return Object.assign(page, {
            cookies: async () => [{ name: "synthetic", value: "cookie" }],
            createCDPSession: () => context.newCDPSession(page),
            evaluateOnNewDocument: (task: (...names: string[]) => void, ...names: unknown[]) =>
              page.addInitScript(`(${task.toString()})(...${JSON.stringify(names)})`),
            setViewport: (size: { width: number; height: number }) => page.setViewportSize(size),
            waitForNetworkIdle: () => page.waitForLoadState("networkidle"),
            waitForSelector: (selector: string, { timeout }: { timeout: number }) =>
              waitForSelector(selector, { state: "attached", timeout }),
            // Playwright hands the page function one value and takes its options last.
            waitForFunction: (
              task: ((...values: unknown[]) => unknown) | string,
              options: object,
              ...values: unknown[]
            ) =>
              waitForFunction(
                `(${task.toString()})(...${JSON.stringify(values)})`,
                undefined,
                options,
              ),
          });
        },
        close: async () => {
          closed += 1;
          await context.close();
        },
      };
    },
  },
}));
const { bootstrapMobileSuicaSessionWithBrowser } = await import("../src/browser-bootstrap");

beforeEach(() => {
  posts = [];
  closed = 0;
  loginPage = LOGIN_PAGE;
});

async function login(sign: SignPasskey) {
  const steps: string[] = [];
  let postsWhenRecorded: number | undefined;
  const step: BootstrapStep = (stage, operation) => {
    steps.push(stage);
    return operation();
  };
  const outcome = await bootstrapMobileSuicaSessionWithBrowser(
    { fetch: () => {} } as unknown as BrowserRun,
    { username: "fixture-user", sign },
    step,
    undefined,
    async () => {
      postsWhenRecorded = posts.length;
    },
  ).then(
    (session) => ({ session }),
    (error: Error) => ({ error }),
  );
  return { ...outcome, steps, postsWhenRecorded };
}

test("the page's own login gets the vault's signature and reaches the history page", async () => {
  const asked: PasskeyRequest[] = [];
  const outcome = await login(async (input) => {
    asked.push(input);
    return ASSERTION;
  });
  expect(outcome).toMatchObject({
    session: { cookieHeader: "synthetic=cookie", formBody: "baseVariable=synthetic-state" },
  });
  expect(asked).toEqual([
    {
      origin: JRE,
      request: {
        challenge: "c3ludGhldGlj",
        rpId: "id.jreast.co.jp",
        allowCredentials: [{ type: "public-key", id: "YWxsb3dlZA" }],
        userVerification: "required",
      },
    },
  ]);
  expect(posts).toHaveLength(2);
  expect(posts[0]).toMatchObject({ username: "fixture-user" });
  expect(posts[1]).toEqual({
    Fs2AuthenticationResponse: {
      id: ASSERTION.credentialId,
      signature: ASSERTION.signature,
      userHandle: ASSERTION.userHandle,
    },
  });
  // Recorded with the signature in hand and before the page submits it (ADR 0140).
  expect(outcome.postsWhenRecorded).toBe(1);
  // The signature can take longer than an idle session of Browser Run lasts.
  expect(launchOptions).toEqual({ keep_alive: 120_000 });
  expect(closed).toBe(1);
}, 30_000);

test("a refused signature ends the login at once with its own reason", async () => {
  const reason = new Error("login-refused");
  const started = Date.now();
  const outcome = await login(async () => {
    throw reason;
  });
  expect(outcome).toMatchObject({ error: reason });
  expect(outcome.steps.at(-1)).toBe("passkey-assertion");
  expect(outcome.postsWhenRecorded).toBeUndefined();
  expect(posts).toHaveLength(1);
  expect(closed).toBe(1);
  // Not after the 105 seconds that a signature may take.
  expect(Date.now() - started).toBeLessThan(25_000);
}, 30_000);

test("a page that asks for the passkey before the login gets no login ID", async () => {
  loginPage = LOGIN_PAGE.replace(
    "<script>",
    "<script>navigator.credentials.get({ publicKey: { challenge: new Uint8Array(8) } }).catch(() => {});",
  );
  let asked = 0;
  const outcome = await login(async () => {
    asked += 1;
    return ASSERTION;
  });
  expect(outcome).toMatchObject({
    error: { message: "The page asked for the passkey outside the login" },
  });
  expect(outcome.steps.at(-1)).toBe("passkey-form");
  expect(asked).toBe(0);
  expect(posts).toEqual([]);
  expect(closed).toBe(1);
}, 30_000);
