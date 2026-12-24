import puppeteer, { type BrowserWorker, type HTTPRequest, type Page } from "@cloudflare/puppeteer";
import type { createTrace } from "../../../packages/collector-diagnostics/src/trace";
import { SmartExFailure, type Failure, type MemberSession } from "./collection";
import { arrival, loginForm, readBalance, readHistory, travelSite } from "./page";
import type { Target } from "./targets";

const LOGIN = "https://shinkansen2.jr-central.co.jp/RSV_P/smart_index.htm";
const LOGIN_POST = "https://shinkansen2.jr-central.co.jp/RSV_P/ClientService";
const MYPAGE = "https://ec2.travel.jr-central.co.jp/reserve/mypage/";
const HOSTS = new Set([
  "shinkansen2.jr-central.co.jp",
  "ec.travel.jr-central.co.jp",
  "ec2.travel.jr-central.co.jp",
]);
const NAV = { waitUntil: "domcontentloaded" as const, timeout: 20_000 };
type Trace = ReturnType<typeof createTrace>;

export interface Credentials {
  memberId: string;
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
      throw error instanceof SmartExFailure ? error : new SmartExFailure(code);
    }
  });
}

/** Lets one sign-in through. When the answer to a form post reloads itself, the
 * browser posts the form again on its own, password included, without end. The
 * address does not tell such a post, because the site can answer from another
 * one. So no page post of this tab follows the first, except a hop of the first
 * itself (307 or 308) that stays on the site. */
async function submitOnce(page: Page) {
  let submitted = false;
  page.on("request", (request: HTTPRequest) => {
    const url = new URL(request.url());
    const post = request.method() === "POST" && request.isNavigationRequest();
    const allowed =
      !post ||
      (request.redirectChain().length > 0
        ? url.origin === new URL(LOGIN_POST).origin
        : !submitted && url.origin + url.pathname === LOGIN_POST);
    submitted ||= post;
    // The page can be gone before the answer. There is nothing left to do then.
    (allowed ? request.continue() : request.abort()).catch(() => {});
  });
  await page.setRequestInterception(true);
}

async function checkForm(page: Page, phase: Parameters<typeof loginForm>[0]) {
  const state = await page.evaluate(loginForm, phase);
  if (state !== "ready")
    throw new SmartExFailure(
      state === "challenge" ? "verification-required" : "login-form-unsupported",
    );
}

/** Everything before the button. A failure here means that nothing was sent. */
async function fillLogin(page: Page, credentials: Credentials) {
  const check = (phase: Parameters<typeof loginForm>[0]) => checkForm(page, phase);
  await check("empty");
  await page.type('input[name="01"]', credentials.memberId);
  await check("identified");
  await page.type('input[name="02"]', credentials.password);
  await check("filled");
  await submitOnce(page);
  await credentials.beforeLogin();
}

async function submitLogin(page: Page) {
  await Promise.all([page.waitForNavigation(NAV), checkForm(page, "submit")]);
  const handle = await page.waitForFunction(arrival, { timeout: NAV.timeout, polling: 250 });
  const state = await handle.jsonValue();
  if (state !== "menu")
    throw new SmartExFailure(state === "challenge" ? "verification-required" : "login-unconfirmed");
}

/** Presses `EX旅先予約`, which signs in to the travel site in a new tab. The
 * press has to be a real one, or the browser refuses the tab. */
async function openTravelSite(page: Page, prepare: (tab: Page) => Promise<void>): Promise<Page> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const opened = new Promise<Page | null>((resolve) => {
    page.once("popup", resolve);
    timer = setTimeout(() => resolve(null), NAV.timeout);
  });
  try {
    await page.click('a[name="b-20"]');
    const tab = await opened;
    if (!tab) throw new SmartExFailure("travel-site-unavailable");
    await prepare(tab);
    await tab.waitForFunction(travelSite, { timeout: NAV.timeout, polling: 250 });
    return tab;
  } finally {
    clearTimeout(timer);
  }
}

function address(target: Target): string {
  return target.dataset === "points-balance"
    ? MYPAGE + "expointbalance"
    : MYPAGE +
        "expointrecord?page=0&tabIndex=3&size=0&pntHstDsplyYrMm=" +
        target.month.replace("-", "");
}

export async function openSession(
  binding: BrowserRun,
  credentials: Credentials,
  trace: Trace,
): Promise<MemberSession> {
  // Typing a line break would press Enter and send the form unguarded.
  if (!/^\d{10}$/u.test(credentials.memberId) || !/^[!-~]+$/u.test(credentials.password))
    throw new SmartExFailure("not-configured");
  trace.secret(credentials.memberId);
  trace.secret(credentials.password);
  const browser = await step(trace, "browser-launch", "browser-unavailable", () =>
    puppeteer.launch(binding as unknown as BrowserWorker),
  );
  const close = () => step(trace, "browser-close", "browser-unavailable", () => browser.close());
  const prepare = async (tab: Page) => {
    tab.on("response", (response) => {
      const url = new URL(response.url());
      // The query of a hop to the travel site can hold one-time values.
      if (response.request().isNavigationRequest() && HOSTS.has(url.hostname))
        trace.response({
          url: url.origin + url.pathname,
          method: response.request().method(),
          status: response.status(),
        });
    });
    tab.setDefaultTimeout(NAV.timeout);
    await tab.setViewport({ width: 1365, height: 768, deviceScaleFactor: 1 });
  };
  try {
    const page = await step(trace, "member-tab", "browser-unavailable", () => browser.newPage());
    await prepare(page);
    let travel: Page | undefined;
    return {
      async signIn() {
        await step(trace, "login-page", "login-form-unsupported", async () => {
          const response = await page.goto(LOGIN, NAV);
          if (!response?.ok() || page.url() !== LOGIN)
            throw new SmartExFailure("login-form-unsupported");
        });
        await step(trace, "login-form", "login-form-unsupported", () =>
          fillLogin(page, credentials),
        );
        await step(trace, "member-login", "login-unconfirmed", () => submitLogin(page));
      },
      async read(target) {
        const tab = (travel ??= await step(trace, "travel-site", "travel-site-unavailable", () =>
          openTravelSite(page, prepare),
        ));
        await step(trace, target.dataset, "navigation-failed", async () => {
          const link = address(target);
          const response = await tab.goto(link, NAV);
          if (tab.url() !== link) throw new SmartExFailure("session-ended");
          if (!response?.ok()) throw new SmartExFailure("navigation-failed");
        });
        return step(trace, "read-inquiry", "inquiry-unsupported", () =>
          target.dataset === "points-balance"
            ? tab.evaluate(readBalance)
            : tab.evaluate(readHistory, target.month),
        );
      },
      close,
    };
  } catch {
    await close();
    throw new SmartExFailure("browser-unavailable");
  }
}
