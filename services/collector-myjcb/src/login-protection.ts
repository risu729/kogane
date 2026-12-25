import puppeteer, { type BrowserWorker, type Page } from "@cloudflare/puppeteer";
import { guardSingleSubmit } from "../../../packages/collection/src/single-submit";
import { readPageContext } from "../../../packages/collector-diagnostics/src/trace";
import { CookieJar } from "./cookie-jar";
import { allowedUrl, assertAllowedRequest, MYJCB_ORIGIN } from "./policy";
import type { PasskeyCredential, PasswordCredential } from "./types";
import { HumanRequiredError, StopConditionError, type StopConditionCode } from "./types";

const LOGIN_TIMEOUT_MS = 45_000;

/**
 * The `collector-trace` emitter's browser side (ADR 0135): named waits with
 * the page they ended on, failed requests, main-frame navigations, and values
 * that must never appear in a line.
 */
export interface LoginTrace {
  op<T>(
    name: string,
    task: () => Promise<T>,
    options?: {
      kind?: "op" | "wait";
      timeoutMs?: number;
      page?: () => Promise<{ url?: string; title?: string } | undefined>;
    },
  ): Promise<T>;
  requestFailed(url: unknown, errorText: unknown): void;
  page(context: { url?: string; title?: string }): void;
  secret(value: unknown): void;
  count(name: string, value: number): void;
}

const untraced: LoginTrace = {
  op: (_name, task) => task(),
  requestFailed: () => {},
  page: () => {},
  secret: () => {},
  count: () => {},
};

/** A named wait whose failed line says where the page was. */
function waitOn<T>(
  trace: LoginTrace,
  page: Pick<Page, "url" | "title">,
  name: string,
  task: () => Promise<T>,
): Promise<T> {
  return trace.op(name, task, { kind: "wait", page: () => readPageContext(page) });
}

/**
 * Writes a line for each failed request and each main-frame navigation; a
 * listener never throws into the page.
 */
export function observePage(
  page: Pick<Page, "on" | "mainFrame">,
  trace: Pick<LoginTrace, "requestFailed" | "page">,
): void {
  page.on("requestfailed", (request) => {
    try {
      const errorText = request.failure()?.errorText;
      // A navigation cancels the old page's pending loads; that is no failure.
      if (errorText !== "net::ERR_ABORTED") trace.requestFailed(request.url(), errorText);
    } catch {
      /* Observability must not change the login. */
    }
  });
  page.on("framenavigated", (frame) => {
    try {
      if (frame === page.mainFrame()) trace.page({ url: frame.url() });
    } catch {
      /* Observability must not change the login. */
    }
  });
}

export interface ProtectedLoginResult {
  readonly jar: CookieJar;
  readonly userAgent: string;
  readonly mypageHtml: string;
  readonly close: () => Promise<void>;
}

/**
 * Opens the login page so that one login POST can leave it. The answer to that
 * POST may reload itself, which would send the password again.
 */
export async function openPasswordLogin(
  page: Pick<
    Page,
    "url" | "title" | "goto" | "on" | "setBypassServiceWorker" | "setRequestInterception"
  >,
  trace: LoginTrace = untraced,
): Promise<void> {
  await guardSingleSubmit(page, allowedUrl("login-submit").href, {
    onSubmit: (sent) => trace.count("login-posts", sent),
    onRepeat: (blocked) => trace.count("login-repeats-blocked", blocked),
  });
  const response = await waitOn(trace, page, "login-page", () =>
    page.goto(allowedUrl("login-page").href, {
      waitUntil: "domcontentloaded",
      timeout: LOGIN_TIMEOUT_MS,
    }),
  );
  if (!response) throw new StopConditionError("MyJCB login page gave no response");
}

export async function loginWithOfficialProtection(
  browserBinding: BrowserRun,
  credential: PasswordCredential,
  trace: LoginTrace = untraced,
): Promise<ProtectedLoginResult> {
  trace.secret(credential.userId);
  trace.secret(credential.password);
  const browser = await trace.op("browser-launch", () =>
    puppeteer.launch(browserBinding as BrowserWorker, {
      keep_alive: 600_000,
    }),
  );
  try {
    const pages = await browser.pages();
    const page = pages[0] ?? (await browser.newPage());
    observePage(page, trace);
    await page.setViewport({ width: 1365, height: 768, deviceScaleFactor: 1 });
    await openPasswordLogin(page, trace);
    await assertNoHumanChallenge(await page.content(), page.url(), true);
    const form = await page.evaluate(() => {
      const element = document.querySelector<HTMLFormElement>('form[name="loginForm"][action]');
      return element ? { action: element.action, method: element.method || "get" } : undefined;
    });
    if (!form) throw new StopConditionError("MyJCB login form was not found");
    assertAllowedRequest("login-submit", form.method, form.action);

    const userSelector = 'input[name="userId"]';
    const passwordSelector = 'input[name="password"]';
    await waitOn(trace, page, "login-form", async () => {
      await page.waitForSelector(userSelector, { timeout: LOGIN_TIMEOUT_MS });
      await page.waitForSelector(passwordSelector, { timeout: LOGIN_TIMEOUT_MS });
    });
    await page.type(userSelector, credential.userId, { delay: 25 });
    await page.type(passwordSelector, credential.password, { delay: 25 });

    const navigation = page
      .waitForNavigation({
        waitUntil: "domcontentloaded",
        timeout: LOGIN_TIMEOUT_MS,
      })
      .catch(() => null);
    await waitOn(trace, page, "login-submit", async () => {
      await page.evaluate(() => {
        const formElement = document.querySelector<HTMLFormElement>(
          'form[name="loginForm"][action]',
        );
        if (!formElement) throw new Error("login form disappeared");
        formElement.requestSubmit();
      });
      await navigation;
    });

    const current = new URL(page.url());
    const html = await page.content();
    if (current.origin !== MYJCB_ORIGIN || current.pathname !== allowedUrl("mypage").pathname) {
      await assertNoHumanChallenge(html, page.url(), false);
      throw new StopConditionError(`Unexpected MyJCB login landing path: ${current.pathname}`);
    }
    const jar = new CookieJar();
    const cookies = await page.cookies();
    for (const cookie of cookies) trace.secret(cookie.value);
    jar.importBrowserCookies(cookies, current);
    const userAgent = await page.evaluate(() => navigator.userAgent);
    return { jar, userAgent, mypageHtml: html, close: async () => browser.close() };
  } catch (error) {
    await browser.close();
    throw error;
  }
}

export async function loginWithBitwardenPasskey(
  browserBinding: BrowserRun,
  credential: PasskeyCredential,
  trace: LoginTrace = untraced,
): Promise<ProtectedLoginResult> {
  for (const value of [
    credential.credentialId,
    credential.privateKey,
    credential.userHandle,
    credential.userName,
    credential.userDisplayName,
    // The forms they take on their way to the browser.
    bitwardenCredentialIdToBase64(credential.credentialId),
    base64UrlToBase64(credential.privateKey),
    base64UrlToBase64(credential.userHandle),
  ])
    trace.secret(value);
  const browser = await trace.op("browser-launch", () =>
    puppeteer.launch(browserBinding as BrowserWorker, {
      keep_alive: 600_000,
    }),
  );
  const open: { page?: Page } = {};
  // The trace sees the stage's own error; the stop code wraps it after.
  const stage = <T>(code: StopConditionCode, action: () => Promise<T>) =>
    passkeyStage(code, () =>
      trace.op(code, action, { kind: "wait", page: () => readPageContext(open.page) }),
    );
  try {
    const { page, cdp } = await stage("passkey-browser-setup", async () => {
      const pages = await browser.pages();
      const page = pages[0] ?? (await browser.newPage());
      open.page = page;
      observePage(page, trace);
      await page.setViewport({ width: 1365, height: 768, deviceScaleFactor: 1 });
      return { page, cdp: await page.createCDPSession() };
    });
    await stage("passkey-cdp-enable", async () => {
      await cdp.send("WebAuthn.enable", { enableUI: false });
    });
    const { authenticatorId } = await stage(
      "passkey-authenticator-add",
      async () =>
        await cdp.send("WebAuthn.addVirtualAuthenticator", {
          options: {
            protocol: "ctap2",
            ctap2Version: "ctap2_1",
            transport: "internal",
            hasResidentKey: true,
            hasUserVerification: true,
            automaticPresenceSimulation: true,
            isUserVerified: true,
            defaultBackupEligibility: true,
            defaultBackupState: true,
          },
        }),
    );
    await stage("passkey-credential-add", async () => {
      await cdp.send("WebAuthn.addCredential", {
        authenticatorId,
        credential: {
          credentialId: bitwardenCredentialIdToBase64(credential.credentialId),
          isResidentCredential: true,
          rpId: credential.rpId,
          privateKey: base64UrlToBase64(credential.privateKey),
          userHandle: base64UrlToBase64(credential.userHandle),
          signCount: -1,
          backupEligibility: true,
          backupState: true,
          ...(credential.userName === undefined ? {} : { userName: credential.userName }),
          ...(credential.userDisplayName === undefined
            ? {}
            : { userDisplayName: credential.userDisplayName }),
        },
      });
    });
    let assertionObserved = false;
    cdp.on("WebAuthn.credentialAsserted", (event) => {
      if (event.authenticatorId === authenticatorId) assertionObserved = true;
    });

    await stage("passkey-login-page", async () => {
      await page.goto(allowedUrl("login-page").href, {
        waitUntil: "domcontentloaded",
        timeout: LOGIN_TIMEOUT_MS,
      });
      await assertNoHumanChallenge(await page.content(), page.url(), true);
    });
    const selector = "#passkeyLoginButtonAD";
    const control = await stage("passkey-control", async () => {
      await page.waitForSelector(selector, { timeout: LOGIN_TIMEOUT_MS });
      return await page.evaluate((passkeySelector) => {
        const element = document.querySelector<HTMLAnchorElement>(passkeySelector);
        return element
          ? { tagName: element.tagName, text: element.textContent?.trim() ?? "" }
          : undefined;
      }, selector);
    });
    if (control?.tagName !== "A" || control.text !== "パスキーでログイン") {
      throw new StopConditionError("MyJCB passkey login control changed", "passkey-control");
    }

    await stage("passkey-trigger", async () => {
      const navigation = page
        .waitForNavigation({
          waitUntil: "domcontentloaded",
          timeout: LOGIN_TIMEOUT_MS,
        })
        .catch(() => null);
      await page.click(selector);
      await navigation;
      await page
        .waitForFunction(
          (mypagePath) => location.pathname === mypagePath,
          { timeout: LOGIN_TIMEOUT_MS },
          allowedUrl("mypage").pathname,
        )
        .catch(() => null);
    });

    const current = new URL(page.url());
    const html = await page.content();
    if (current.origin !== MYJCB_ORIGIN || current.pathname !== allowedUrl("mypage").pathname) {
      await assertNoHumanChallenge(html, page.url(), false);
      throw new StopConditionError(
        `Unexpected MyJCB passkey landing path: ${current.pathname}`,
        assertionObserved ? "passkey-landing" : "passkey-assertion",
      );
    }
    const { jar, userAgent } = await stage("passkey-session-import", async () => {
      const jar = new CookieJar();
      const cookies = await page.cookies();
      for (const cookie of cookies) trace.secret(cookie.value);
      jar.importBrowserCookies(cookies, current);
      const userAgent = await page.evaluate(() => navigator.userAgent);
      return { jar, userAgent };
    });
    return { jar, userAgent, mypageHtml: html, close: async () => browser.close() };
  } catch (error) {
    await browser.close();
    throw error;
  }
}

async function passkeyStage<T>(code: StopConditionCode, action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof HumanRequiredError) throw error;
    if (error instanceof StopConditionError && error.code !== "unknown-upstream-state") throw error;
    throw new StopConditionError(`MyJCB passkey bootstrap stopped at ${code}`, code);
  }
}

export function bitwardenCredentialIdToBase64(value: string): string {
  if (value.startsWith("b64.")) return base64UrlToBase64(value.slice(4));
  const hex = value.replace(/-/gu, "");
  if (!/^[0-9a-f]{32}$/iu.test(hex)) {
    throw new StopConditionError("Bitwarden passkey credentialId is malformed");
  }
  const bytes = new Uint8Array(16);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytesToBase64(bytes);
}

export function base64UrlToBase64(value: string): string {
  const standard = value.replace(/-/gu, "+").replace(/_/gu, "/");
  return standard.padEnd(Math.ceil(standard.length / 4) * 4, "=");
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function assertNoHumanChallenge(
  html: string,
  url: string,
  isLoginEntry: boolean,
): Promise<void> {
  const reason = humanChallengeReason(html, isLoginEntry);
  if (reason !== undefined) throw new HumanRequiredError(reason);
  const current = new URL(url);
  if (current.origin !== MYJCB_ORIGIN) {
    throw new StopConditionError(`MyJCB redirected to an unexpected origin: ${current.origin}`);
  }
}

export function humanChallengeReason(html: string, isLoginEntry: boolean): string | undefined {
  const text = html.replace(/<[^>]+>/gu, " ").replace(/\s+/gu, " ");
  const challenges: [RegExp, string][] = [
    [/(?:CAPTCHA|私はロボットではありません)/iu, "captcha"],
    [/(?:アクセスが制限|Access Denied|不正なアクセス)/iu, "access-denied"],
  ];
  if (!isLoginEntry) {
    challenges.unshift(
      [/(?:ワンタイムパスワード|認証コード|OTP)/iu, "otp"],
      [/(?:秘密の合い言葉|秘密の質問)/u, "secret-question"],
      [/(?:パスキー|passkey)/iu, "passkey"],
    );
  }
  for (const [pattern, reason] of challenges) {
    if (pattern.test(text)) return reason;
  }
  return undefined;
}
