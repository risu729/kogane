import puppeteer, { type BrowserWorker, type Page } from "@cloudflare/puppeteer";
import {
  readPageContext,
  type createTrace,
} from "../../../packages/collector-diagnostics/src/trace";
import { guardSingleSubmit } from "../../../packages/collection/src/single-submit";
import { YodobashiFailure, type Failure, type MemberSession } from "./collection";
import { historyState, interruption, loginForm, readAccountWidget } from "./page";

const ORIGIN = "https://order.yodobashi.com";
export const LOGIN = ORIGIN + "/yc/login/index.html";
export const LOGIN_POST = ORIGIN + "/yc/login/action.html";
export const ACCOUNT = ORIGIN + "/yc/mypage/index.html";
export const HISTORY = ORIGIN + "/yc/mypage/pointhistory/index.html";
/** The only addresses whose responses are traced. */
const TRACED: ReadonlySet<string> = new Set([LOGIN, LOGIN_POST, ACCOUNT, HISTORY]);
const NAV = { waitUntil: "domcontentloaded" as const };
const NAVIGATION_MS = 30_000;
/** Typing one of these presses a key, and a line break can submit the form. */
const CONTROL = /\p{Cc}/u;
type Trace = ReturnType<typeof createTrace>;
type Navigation = Awaited<ReturnType<Page["goto"]>>;

export interface Credentials {
  memberId: string;
  password: string;
  beforeLogin: () => Promise<void>;
}

/** Provider and browser exceptions are replaced by a closed code before they
 * reach a result. The trace gets the page's redacted address and title. */
function step<T>(
  trace: Trace,
  name: string,
  code: Failure,
  task: () => Promise<T>,
  page?: Page,
): Promise<T> {
  return trace.op(
    name,
    async () => {
      try {
        return await task();
      } catch (error) {
        throw error instanceof YodobashiFailure ? error : new YodobashiFailure(code);
      }
    },
    page ? { page: () => readPageContext(page) } : {},
  );
}

function refused(response: Navigation): boolean {
  return response?.status() === 403 || response?.status() === 429;
}

/** Stops at a refusal or a challenge. Nothing here answers either. */
async function assertAdmitted(page: Page, response: Navigation): Promise<"sign-in" | "none"> {
  if (refused(response)) throw new YodobashiFailure("access-refused");
  const state = await page.evaluate(interruption);
  if (state === "challenge") throw new YodobashiFailure("verification-required");
  return state;
}

/** The first answer of a page function that is not null, for pages that finish
 * rendering after their document has loaded. */
async function settled<T>(page: Page, read: () => T, timeout: number): Promise<Awaited<T> | null> {
  try {
    const handle = await page.waitForFunction(read, { timeout });
    return (await handle.jsonValue()) as Awaited<T>;
  } catch {
    return null;
  }
}

async function openLogin(page: Page): Promise<void> {
  // Asking for the account page first lets the provider return there itself.
  const opened = await page.goto(ACCOUNT, NAV);
  await assertAdmitted(page, opened);
  if (!opened?.ok() || page.url() !== LOGIN) throw new YodobashiFailure("login-form-unsupported");
}

async function checkForm(page: Page, ...expected: Parameters<typeof loginForm>): Promise<void> {
  if ((await page.evaluate(loginForm, ...expected)) !== "ready")
    throw new YodobashiFailure("login-form-unsupported");
}

/** What the guard let through or stopped. */
interface LoginGuard {
  /** Set just before the click. The page may not submit its form by itself. */
  armed: boolean;
  stopped: number;
}

async function fillLogin(
  page: Page,
  { memberId, password, beforeLogin }: Credentials,
  guard: LoginGuard,
): Promise<void> {
  await checkForm(page, "", "", false);
  await page.type("#memberId", memberId);
  await checkForm(page, memberId, "", false);
  await page.type("#password", password);
  await checkForm(page, memberId, password, false);
  // A page that tried to submit by itself is not the checked form. Its request
  // can be reported a moment after the page has answered.
  const unsent = () => {
    if (guard.stopped) throw new YodobashiFailure("login-form-unsupported");
  };
  await new Promise((resolve) => setTimeout(resolve, 500));
  unsent();
  await beforeLogin();
  unsent();
}

async function submitLogin(
  page: Page,
  { memberId, password }: Credentials,
  guard: LoginGuard,
  repeated: Promise<never>,
): Promise<void> {
  guard.armed = true;
  const [answered] = await Promise.all([
    Promise.race([page.waitForNavigation(NAV), repeated]),
    checkForm(page, memberId, password, true),
  ]);
  if ((await assertAdmitted(page, answered)) === "sign-in" || !answered?.ok())
    throw new YodobashiFailure("login-unconfirmed");
}

async function openAccount(page: Page): Promise<void> {
  // Another member page after sign-in proves nothing about the account view.
  if (page.url() === ACCOUNT) return;
  const response = await page.goto(ACCOUNT, NAV);
  if ((await assertAdmitted(page, response)) === "sign-in")
    throw new YodobashiFailure("login-unconfirmed");
  if (!response?.ok() || page.url() !== ACCOUNT) throw new YodobashiFailure("navigation-failed");
}

export async function openSession(
  binding: BrowserRun,
  credentials: Credentials,
  trace: Trace,
  settleMs = 3_000,
  navigationMs = NAVIGATION_MS,
): Promise<MemberSession> {
  if ([credentials.memberId, credentials.password].some((value) => !value || CONTROL.test(value)))
    throw new YodobashiFailure("login-unsupported");
  trace.secret(credentials.memberId);
  trace.secret(credentials.password);
  const browser = await step(trace, "browser-launch", "browser-unavailable", () =>
    puppeteer.launch(binding as unknown as BrowserWorker),
  );
  const close = () => step(trace, "browser-close", "browser-unavailable", () => browser.close());
  try {
    const page = await step(trace, "member-tab", "browser-unavailable", () => browser.newPage());
    // The provider leaves a browser that names itself headless without an answer.
    // The owner chose the ordinary name for this collector (ADR 0144, 2026-12-25).
    await page.setUserAgent((await browser.userAgent()).replace("HeadlessChrome/", "Chrome/"));
    await page.setViewport({ width: 1365, height: 768, deviceScaleFactor: 1 });
    page.setDefaultTimeout(navigationMs);
    let stopWaiting = () => {};
    let answered: Failure = "login-unconfirmed";
    const repeated = new Promise<never>((_resolve, reject) => {
      stopWaiting = () => reject(new YodobashiFailure(answered));
    });
    repeated.catch(() => {});
    const guard: LoginGuard = { armed: false, stopped: 0 };
    await guardSingleSubmit(page, LOGIN_POST, {
      allowed: () => guard.armed,
      onSubmit: (sent) => trace.count("login-posts", sent),
      onRepeat: (blocked) => {
        trace.count("login-repeats-blocked", (guard.stopped = blocked));
        // A stopped repeat leaves the navigation open until its time limit.
        stopWaiting();
      },
    });
    page.on("response", (response) => {
      if (response.url() === LOGIN_POST && refused(response)) answered = "access-refused";
      if (TRACED.has(response.url()))
        trace.response({
          url: response.url(),
          method: response.request().method(),
          status: response.status(),
        });
    });
    return {
      async signIn() {
        // The guard lets a login leave in the last of the three steps only, so
        // a failure of the first two has used no sign-in.
        await step(trace, "login-page", "login-not-sent", () => openLogin(page), page);
        await step(
          trace,
          "login-form",
          "login-not-sent",
          () => fillLogin(page, credentials, guard),
          page,
        );
        await step(
          trace,
          "member-login",
          "login-unconfirmed",
          () => submitLogin(page, credentials, guard, repeated),
          page,
        );
        await step(trace, "account-page", "navigation-failed", () => openAccount(page), page);
      },
      readBalance: () =>
        step(
          trace,
          "read-balance",
          "balance-unsupported",
          async () => {
            const shown = await settled(page, readAccountWidget, settleMs);
            if (shown === null) throw new YodobashiFailure("balance-unsupported");
            return shown;
          },
          page,
        ),
      readHistory: () =>
        step(
          trace,
          "point-history",
          "navigation-failed",
          async () => {
            const response = await page.goto(HISTORY, NAV);
            // The provider can ask for the password again here. One submit is
            // the limit of a run, so the state stays unknown with its reason.
            if ((await assertAdmitted(page, response)) === "sign-in") return "sign-in-required";
            return (response?.ok() && (await settled(page, historyState, settleMs))) || "unknown";
          },
          page,
        ),
      close,
    };
  } catch {
    await close();
    throw new YodobashiFailure("browser-unavailable");
  }
}
