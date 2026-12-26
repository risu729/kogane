// Drives the real login against synthetic pages in an offline Chromium. The
// signature is made up. Only the Browser Run launch and the Puppeteer names
// that Playwright lacks differ.
import { beforeEach, expect, mock, test } from "bun:test";
import { chromium } from "playwright";
import type { PasskeyRequest, SignPasskey } from "../../../packages/collection/src/passkey";
import { LoginReadFailure } from "../../../packages/collection/src/recludat-login";
import { ASSERTION } from "../../../packages/collection/test/login-fixture";

const JCB = "https://my.jcb.co.jp";
const MEMBER = `${JCB}/iss-pc/member`;
const ERROR_PAGE = `${MEMBER}/user_manage/userLoginPasskeyAjaxError.html`;
const MYPAGE = `<p>synthetic mypage</p>`;

/** As the provider's scripts do it: ask whether there is a passkey, get the
 * signature, send it, and load the page again when none came. */
const LOGIN_PAGE = `<a id="passkeyLoginButtonAD">パスキーでログイン</a>
  <script>
    const text = (buffer) => btoa(String.fromCharCode(...new Uint8Array(buffer))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
    let supported = false;
    PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable().then((available) => (supported = available));
    const go = (path) => { const form = document.createElement("form"); form.method = "post"; form.action = path; document.body.append(form); form.submit(); };
    document.getElementById("passkeyLoginButtonAD").onclick = async () => {
      let credential;
      try {
        credential = await navigator.credentials.get({ signal: new AbortController().signal, publicKey: {
          rpId: "my.jcb.co.jp", userVerification: "required", timeout: 60000, challenge: new Uint8Array([1, 2, 3]) } });
      } catch { location.reload(); return; }
      const answer = await fetch("/check", { method: "POST", body: JSON.stringify({ supported, id: credential.id,
        attachment: credential.authenticatorAttachment, signature: text(credential.response.signature) }) });
      go(await answer.text());
    };
  </script>`;

let checks: unknown[] = [];
let landing = "";
let closed = 0;
/** How long the login may wait for a page, when a test shortens it. */
let patience = Number.POSITIVE_INFINITY;

await mock.module("@cloudflare/puppeteer", () => ({
  default: {
    launch: async (binding?: unknown) => {
      // This mock stays for the test files that run after this one, and one of
      // them has no browser binding.
      if (!binding) throw new TypeError("no browser binding");
      const chrome = await chromium.launch({
        executablePath: process.env["CHROMIUM_PATH"] ?? chromium.executablePath(),
      });
      const context = await chrome.newContext({ serviceWorkers: "block", offline: true });
      await context.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        const html = (body: string) =>
          route.fulfill({ contentType: "text/html; charset=utf-8", body });
        if (url.href === `${JCB}/Login`) return html(LOGIN_PAGE);
        if (url.href === `${JCB}/check`) {
          checks.push(JSON.parse(route.request().postData() ?? ""));
          return route.fulfill({ body: landing });
        }
        return html(url.href === ERROR_PAGE ? "<p>パスキーでログインできませんでした</p>" : MYPAGE);
      });
      const page = await context.newPage();
      const waitForFunction = page.waitForFunction.bind(page);
      Object.assign(page, {
        cookies: async () => [{ name: "synthetic", value: "cookie", domain: "my.jcb.co.jp" }],
        createCDPSession: () => context.newCDPSession(page),
        evaluateOnNewDocument: (task: (...names: string[]) => void, ...names: unknown[]) =>
          page.addInitScript(`(${task.toString()})(...${JSON.stringify(names)})`),
        setViewport: (size: { width: number; height: number }) => page.setViewportSize(size),
        // Playwright hands the page function one value and takes its options last.
        waitForFunction: (
          task: () => unknown,
          options: { timeout: number },
          ...values: unknown[]
        ) =>
          waitForFunction(`(${task.toString()})(...${JSON.stringify(values)})`, undefined, {
            timeout: Math.min(options.timeout, patience),
          }),
      });
      return {
        pages: async () => [page],
        close: async () => {
          closed += 1;
          await chrome.close();
        },
      };
    },
  },
}));
const { loginWithPasskey } = await import("../src/login-protection");

beforeEach(() => {
  checks = [];
  landing = `${MEMBER}/mypage/mypage.html`;
  closed = 0;
  patience = Number.POSITIVE_INFINITY;
});

const login = (sign: SignPasskey) => loginWithPasskey({} as BrowserRun, sign);
/** Not `expect(…).rejects`: Bun then runs the event loop once a second only. */
const failure = (sign: SignPasskey) =>
  login(sign).then(
    () => undefined,
    (error: unknown) => error,
  );

test("the page's own login gets the vault's signature and gives the session", async () => {
  const asked: PasskeyRequest[] = [];
  const session = await login(async (input) => {
    asked.push(input);
    return ASSERTION;
  });
  expect(session.mypageHtml).toContain(MYPAGE);
  expect(session.jar.count()).toBe(1);
  expect(asked).toEqual([
    {
      origin: JCB,
      request: {
        challenge: "AQID",
        rpId: "my.jcb.co.jp",
        allowCredentials: [],
        userVerification: "required",
      },
    },
  ]);
  expect(checks).toEqual([
    {
      supported: true,
      id: ASSERTION.credentialId,
      attachment: "platform",
      signature: ASSERTION.signature,
    },
  ]);
  expect(closed).toBe(0);
  await session.close();
  expect(closed).toBe(1);
}, 30_000);

test("a refused signature ends the login at once with its own code", async () => {
  const reason = new LoginReadFailure("login-refused");
  const started = Date.now();
  expect(await failure(() => Promise.reject(reason))).toBe(reason);
  expect(checks).toEqual([]);
  expect(closed).toBe(1);
  // Not after the 105 seconds that the login may take.
  expect(Date.now() - started).toBeLessThan(25_000);
}, 30_000);

test("a signature that the provider refuses stops at its error page", async () => {
  landing = ERROR_PAGE;
  expect(await failure(async () => ASSERTION)).toMatchObject({ code: "passkey-landing" });
  expect(checks).toHaveLength(1);
  expect(closed).toBe(1);
}, 30_000);

test("ending on the login page is no work for the owner", async () => {
  landing = `${JCB}/Login`;
  patience = 2_000;
  expect(await failure(async () => ASSERTION)).toMatchObject({ code: "passkey-landing" });
  expect(checks).toHaveLength(1);
  expect(closed).toBe(1);
}, 30_000);
