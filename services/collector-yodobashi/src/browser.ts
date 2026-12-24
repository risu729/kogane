import puppeteer, { type BrowserWorker, type Page } from "@cloudflare/puppeteer";
import {
  readPageContext,
  type createTrace,
} from "../../../packages/collector-diagnostics/src/trace";
import { YodobashiFailure, type Failure, type MemberSession } from "./collection";
import { historyState, interruption, loginForm, readAccountWidget } from "./page";

const ORIGIN = "https://order.yodobashi.com";
export const LOGIN = ORIGIN + "/yc/login/index.html";
export const LOGIN_POST = ORIGIN + "/yc/login/action.html";
export const ACCOUNT = ORIGIN + "/yc/mypage/index.html";
export const HISTORY = ORIGIN + "/yc/mypage/pointhistory/index.html";
/** The only addresses whose responses are traced. */
const TRACED: ReadonlySet<string> = new Set([LOGIN, LOGIN_POST, ACCOUNT, HISTORY]);
const NAV = { waitUntil: "domcontentloaded" as const, timeout: 30_000 };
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

async function submitLogin(page: Page, credentials: Credentials): Promise<void> {
  // Asking for the account page first lets the provider return there itself.
  const opened = await page.goto(ACCOUNT, NAV);
  await assertAdmitted(page, opened);
  if (!opened?.ok() || page.url() !== LOGIN) throw new YodobashiFailure("login-form-unsupported");
  const check = async (phase: Parameters<typeof loginForm>[0]) => {
    if ((await page.evaluate(loginForm, phase)) !== "ready")
      throw new YodobashiFailure("login-form-unsupported");
  };
  await check("empty");
  await page.type("#memberId", credentials.memberId);
  await check("identified");
  await page.type("#password", credentials.password);
  await check("filled");
  await credentials.beforeLogin();
  const [answered] = await Promise.all([page.waitForNavigation(NAV), check("submit")]);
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
): Promise<MemberSession> {
  if (!credentials.memberId || !credentials.password) throw new YodobashiFailure("not-configured");
  trace.secret(credentials.memberId);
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
      if (TRACED.has(response.url()))
        trace.response({
          url: response.url(),
          method: response.request().method(),
          status: response.status(),
        });
    });
    return {
      async signIn() {
        await step(
          trace,
          "member-login",
          "login-unconfirmed",
          () => submitLogin(page, credentials),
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
            const shown = await page.evaluate(readAccountWidget);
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
            return response?.ok() ? await page.evaluate(historyState) : "unknown";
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
