import puppeteer, { type BrowserWorker, type Page } from "@cloudflare/puppeteer";
import { signatureOnce } from "../../../packages/collection/src/one-signature";
import type { SignPasskey } from "../../../packages/collection/src/passkey";
import { installPasskeyBridge } from "../../../packages/collection/src/passkey-bridge";
import { LoginReadFailure } from "../../../packages/collection/src/recludat-login";
import { CollectionLeaseAbort } from "../../../packages/collection/src/schedule-lease";
import { readPageContext } from "../../../packages/collector-diagnostics/src/trace";
import { CookieJar } from "./cookie-jar";
import { allowedUrl, MYJCB_ORIGIN } from "./policy";
import { HumanRequiredError, StopConditionError, type StopConditionCode } from "./types";

const LOGIN_TIMEOUT_MS = 45_000;
/** From the click to mypage. The signature is made in it, and it alone can take a minute. */
const LANDING_TIMEOUT_MS = 105_000;
/** Where the login page's script goes when the provider refuses. */
const LOGIN_ERROR_PATH = "/iss-pc/member/user_manage/userLoginPasskeyAjaxError.html";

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
}

const untraced: LoginTrace = {
  op: (_name, task) => task(),
  requestFailed: () => {},
  page: () => {},
  secret: () => {},
};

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
 * Signs in on the official page with its own scripts. `sign` answers the page's
 * passkey request, so the browser never holds a private key (ADR 0160).
 */
export async function loginWithPasskey(
  browserBinding: BrowserRun,
  sign: SignPasskey,
  trace: LoginTrace = untraced,
): Promise<ProtectedLoginResult> {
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
  const signature = signatureOnce(sign);
  let answered = false;
  try {
    const page = await stage("passkey-browser-setup", async () => {
      const pages = await browser.pages();
      const page = pages[0] ?? (await browser.newPage());
      open.page = page;
      observePage(page, trace);
      await page.setViewport({ width: 1365, height: 768, deviceScaleFactor: 1 });
      // The provider's script tells its server whether the browser has a passkey.
      await installPasskeyBridge(page, MYJCB_ORIGIN, signature.answer, {
        platform: true,
        onAnswer: (taken) => {
          answered = taken;
        },
      });
      return page;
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
      signature.start();
      await page.click(selector);
      // Without an answer the page only loads itself again, so why there was no
      // signature ends the wait. A wait that ends by its time is judged below,
      // by the page it left.
      const landed = page
        .waitForFunction(
          (mypagePath, errorPath) =>
            (location.pathname === mypagePath || location.pathname === errorPath) &&
            document.readyState !== "loading",
          { timeout: LANDING_TIMEOUT_MS },
          allowedUrl("mypage").pathname,
          LOGIN_ERROR_PATH,
        )
        .catch(() => null);
      await Promise.race([landed, signature.refused]);
    });

    signature.stop();

    const current = new URL(page.url());
    const html = await page.content();
    if (current.origin !== MYJCB_ORIGIN || current.pathname !== allowedUrl("mypage").pathname) {
      // The provider's refusal and its login page speak of the passkey anyway,
      // which is nothing for the owner to do.
      if (current.pathname !== LOGIN_ERROR_PATH) {
        const onLogin = current.pathname === allowedUrl("login-page").pathname;
        await assertNoHumanChallenge(html, page.url(), onLogin);
      }
      throw new StopConditionError(
        `Unexpected MyJCB passkey landing path: ${current.pathname}`,
        answered ? "passkey-landing" : "passkey-assertion",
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
    // First, so that a signature that is still being made is not used.
    signature.stop();
    // A failed close must not replace why the login stopped.
    await browser.close().catch(() => undefined);
    throw error;
  }
}

async function passkeyStage<T>(code: StopConditionCode, action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (isOwnReason(error)) throw error;
    throw new StopConditionError(`MyJCB passkey bootstrap stopped at ${code}`, code);
  }
}

/** An error that already says why the login stopped, which no stage may replace. */
export function isOwnReason(error: unknown): boolean {
  return (
    error instanceof HumanRequiredError ||
    // Why the vault did not sign, or that the lease ended while it did.
    error instanceof LoginReadFailure ||
    error instanceof CollectionLeaseAbort ||
    (error instanceof StopConditionError && error.code !== "unknown-upstream-state")
  );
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
