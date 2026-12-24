import puppeteer, { type BrowserWorker, type Page } from "@cloudflare/puppeteer";
import type { createTrace } from "../../../packages/collector-diagnostics/src/trace";
import { FAILURES, WesterFailure, type Failure, type MemberSession } from "./collection";
import { arrival, loginForm, readInquiry } from "./page";

/** The `ポイント履歴` link of My Page. Opened directly it leads through one
 * sign-in to the inquiry; opened from the portal it asks for a second one. */
const ENTRY =
  "https://clubj.jr-odekake.net/shared/pc/login1.do?JRSSID=0401&RTURL=member_support_top.do&NTURL=https://icoca.jr-odekake.net/pc/pointref.do";
const LOGIN = "https://auth.westjr.co.jp/web/v1/login";
const LOGIN_POST = LOGIN + "/do_login";
const INQUIRY = "https://icoca.jr-odekake.net/pc/pointref.do";
const HOSTS = new Set(["clubj.jr-odekake.net", "auth.westjr.co.jp", "icoca.jr-odekake.net"]);
const NAV = { waitUntil: "domcontentloaded" as const, timeout: 20_000 };
type Trace = ReturnType<typeof createTrace>;

export interface Credentials {
  westerId: string;
  password: string;
  beforeLogin: () => Promise<void>;
}

/** Page and browser exceptions can carry provider text. Replace them with a
 * closed code before they reach the trace. */
function step<T>(trace: Trace, name: string, code: Failure, task: () => Promise<T>) {
  return trace.op(name, async () => {
    try {
      return await task();
    } catch (error) {
      throw error instanceof WesterFailure ? error : new WesterFailure(code);
    }
  });
}

/** Every hop loads a page whose script opens the next one, so one navigation
 * event does not end the walk. */
async function settle(page: Page) {
  const handle = await page.waitForFunction(arrival, { timeout: NAV.timeout, polling: 250 });
  const state = await handle.jsonValue();
  if (state === "challenge") throw new WesterFailure("verification-required");
  return state;
}

async function openForm(page: Page) {
  const response = await page.goto(ENTRY, NAV);
  if (!response?.ok() || (await settle(page)) !== "login" || page.url() !== LOGIN)
    throw new WesterFailure("login-form-unsupported");
}

/** A page that answers the sign-in can make Chromium send it again, with
 * `location.reload()` or a 307 redirect. Let the password leave once, to the
 * one address the button posts to. `refused` rejects when it would leave
 * otherwise, because the page then stays where it is. */
async function sendPasswordOnce(page: Page): Promise<{ refused: Promise<never> }> {
  let sent = false;
  let reject: (error: WesterFailure) => void = () => {};
  const refused = new Promise<never>((_, no) => (reject = no));
  // It can reject while nothing waits for it.
  refused.catch(() => {});
  // A service worker's own requests would not be seen below.
  await page.setBypassServiceWorker(true);
  await page.setRequestInterception(true);
  page.on("request", (request) => {
    // Known by its address too, whatever the body looks like. A navigation
    // whose body is not reported could hold it.
    const body = request.postData() ?? (request.isNavigationRequest() ? "password=" : "");
    const holds =
      request.method() !== "GET" &&
      (request.url() === LOGIN_POST || /(?:^|&)password=/u.test(body));
    const allowed =
      !holds || (!sent && request.isNavigationRequest() && request.url() === LOGIN_POST);
    if (holds) sent = true;
    if (!allowed) reject(new WesterFailure("login-unconfirmed"));
    // Closing the browser can overtake the answer.
    (allowed ? request.continue() : request.abort("aborted")).catch(() => {});
  });
  return { refused };
}

async function submitLogin(page: Page, credentials: Credentials, refused: Promise<never>) {
  const check = async (phase: Parameters<typeof loginForm>[0]) => {
    const state = await page.evaluate(loginForm, phase);
    if (state !== "ready")
      throw new WesterFailure(
        state === "challenge" ? "verification-required" : "login-form-unsupported",
      );
  };
  await check("empty");
  await page.type("#label-westerid", credentials.westerId);
  await check("identified");
  await page.type("#textPassword", credentials.password);
  await check("filled");
  await credentials.beforeLogin();
  await Promise.race([Promise.all([page.waitForNavigation(NAV), check("submit")]), refused]);
}

/** A page still on the sign-in host means the login itself was not accepted. */
async function reachInquiry(page: Page) {
  const state = await settle(page).catch((error: unknown) => {
    if (error instanceof WesterFailure) throw error;
    return "unsettled";
  });
  if (state === "inquiry" && page.url() === INQUIRY) return;
  throw new WesterFailure(
    new URL(page.url()).origin === new URL(LOGIN).origin
      ? "login-unconfirmed"
      : "navigation-failed",
  );
}

export async function openSession(
  binding: BrowserRun,
  credentials: Credentials,
  trace: Trace,
): Promise<MemberSession> {
  if (!credentials.westerId || !credentials.password) throw new WesterFailure("not-configured");
  trace.secret(credentials.westerId);
  trace.secret(credentials.password);
  const browser = await step(trace, "browser-launch", "browser-unavailable", () =>
    puppeteer.launch(binding as unknown as BrowserWorker),
  );
  const close = () => step(trace, "browser-close", "browser-unavailable", () => browser.close());
  try {
    const page = await step(trace, "member-tab", "browser-unavailable", () => browser.newPage());
    await page.setViewport({ width: 1365, height: 768, deviceScaleFactor: 1 });
    page.setDefaultTimeout(NAV.timeout);
    page.on("response", (response) => {
      const url = new URL(response.url());
      // The query of an authorization hop holds one-time codes.
      if (response.request().isNavigationRequest() && HOSTS.has(url.hostname))
        trace.response({
          url: url.origin + url.pathname,
          method: response.request().method(),
          status: response.status(),
        });
    });
    return {
      async signIn() {
        await step(trace, "login-page", "login-form-unsupported", () => openForm(page));
        const { refused } = await step(trace, "login-guard", "login-form-unsupported", () =>
          sendPasswordOnce(page),
        );
        await step(trace, "member-login", "login-unconfirmed", () =>
          submitLogin(page, credentials, refused),
        );
        await step(trace, "login-return", "login-unconfirmed", () =>
          Promise.race([reachInquiry(page), refused]),
        );
      },
      read: () =>
        step(trace, "read-inquiry", "inquiry-unsupported", async () => {
          const value = await page.evaluate(readInquiry);
          if (typeof value !== "string") return value;
          throw new WesterFailure(FAILURES.find((code) => code === value) ?? "inquiry-unsupported");
        }),
      close,
    };
  } catch {
    await close();
    throw new WesterFailure("browser-unavailable");
  }
}
