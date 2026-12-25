import puppeteer, { type BrowserWorker, type Page } from "@cloudflare/puppeteer";
import { guardSingleSubmit } from "../../../packages/collection/src/single-submit";
import { observePage } from "../../../packages/collector-diagnostics/src/page";
import type { createTrace, PageContext } from "../../../packages/collector-diagnostics/src/trace";
import { SmartExFailure, type Failure, type MemberSession } from "./collection";
import {
  arrival,
  loginForm,
  loginNotice,
  pressAction,
  readBalance,
  readHistory,
  readUsage,
  selectUsageRange,
  travelSite,
} from "./page";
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
/** The controls of the usage history the collector presses, and no others. */
const USAGE = { selector: 'a[name="b-10"]', action: "RSWP120AIDP010" };
const USAGE_SEARCH = { selector: "button.re_search_btn", action: "RSWP360AIDP042" };
const USAGE_BACK = { selector: 'button[name="b5"]', action: "RSWP360AIDP020" };
/** A sign-in can be slower than a page of the member. It is sent only once. */
const LOGIN_NAV = { ...NAV, timeout: 45_000 };
type Trace = ReturnType<typeof createTrace>;

export interface Credentials {
  memberId: string;
  password: string;
  beforeLogin: () => Promise<void>;
}

/** Page and browser exceptions can carry provider text. Replace them with a
 * closed code before they reach the trace. */
function step<T>(
  trace: Trace,
  name: string,
  code: Failure,
  task: () => Promise<T>,
  page?: () => Promise<PageContext | undefined>,
) {
  return trace.op(
    name,
    async () => {
      try {
        return await task();
      } catch (error) {
        throw error instanceof SmartExFailure ? error : new SmartExFailure(code);
      }
    },
    page ? { page } : {},
  );
}

/** Where a failed sign-in stopped, and what `loginNotice` may say of it. */
async function loginContext(page: Page): Promise<PageContext | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const text = await Promise.race([
    page.evaluate(loginNotice).catch(() => null),
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), 2_000);
    }),
  ]);
  clearTimeout(timer);
  return { url: page.url(), ...text };
}

async function checkForm(page: Page, phase: Parameters<typeof loginForm>[0]) {
  const state = await page.evaluate(loginForm, phase);
  if (state !== "ready")
    throw new SmartExFailure(
      state === "challenge" ? "verification-required" : "login-form-unsupported",
    );
}

/** Everything before the button. A failure here means that nothing was sent. */
async function fillLogin(page: Page, credentials: Credentials, trace: Trace) {
  await guardSingleSubmit(page, LOGIN_POST, {
    onSubmit: (sent) => trace.count("login-posts", sent),
    onRepeat: (blocked) => trace.count("login-repeats-blocked", blocked),
  });
  const response = await page.goto(LOGIN, NAV);
  if (!response?.ok() || page.url() !== LOGIN) throw new SmartExFailure("login-form-unsupported");
  const check = (phase: Parameters<typeof loginForm>[0]) => checkForm(page, phase);
  await check("empty");
  await page.type('input[name="01"]', credentials.memberId);
  await check("identified");
  await page.type('input[name="02"]', credentials.password);
  await check("filled");
  await credentials.beforeLogin();
}

/** The page is the member menu, whose link to the travel site has the observed
 * action. Nothing on another page may be pressed. */
async function confirmMenu(page: Page, otherwise: "login-unconfirmed" | "travel-site-unavailable") {
  const handle = await page.waitForFunction(arrival, { timeout: NAV.timeout, polling: 250 });
  const state = await handle.jsonValue();
  if (state !== "menu")
    throw new SmartExFailure(state === "challenge" ? "verification-required" : otherwise);
}

async function submitLogin(page: Page) {
  await Promise.all([page.waitForNavigation(LOGIN_NAV), checkForm(page, "submit")]);
  await confirmMenu(page, "login-unconfirmed");
}

/** Presses a control that leads to another page of the reservation site. The
 * page ignores a control that is pressed before its load ends. */
async function follow(page: Page, control: typeof USAGE) {
  await Promise.all([
    page.waitForNavigation({ ...NAV, waitUntil: "load" }),
    page.evaluate(pressAction, control).then((pressed) => {
      if (!pressed) throw new SmartExFailure("inquiry-unsupported");
    }),
  ]);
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

function address(target: Exclude<Target, { dataset: "usage-history" }>): string {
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
  // The vault item can be edited, and another kind of ID would be a wrong sign-in.
  // Typing a line break would press Enter and send the form unguarded.
  if (!/^\d{10}$/u.test(credentials.memberId) || !/^[!-~]+$/u.test(credentials.password))
    throw new SmartExFailure("login-unsupported");
  trace.secret(credentials.memberId);
  trace.secret(credentials.password);
  const browser = await step(trace, "browser-launch", "browser-unavailable", () =>
    puppeteer.launch(binding as unknown as BrowserWorker),
  );
  const close = () => step(trace, "browser-close", "browser-unavailable", () => browser.close());
  let dialogs = 0;
  const prepare = async (tab: Page) => {
    observePage(tab, trace, { hosts: HOSTS });
    // An open dialog stops every script in the page.
    tab.on("dialog", (dialog) => {
      trace.count("dialogs", ++dialogs);
      // Dismissing this one would cancel the navigation it asks about.
      const answer = dialog.type() === "beforeunload" ? dialog.accept() : dialog.dismiss();
      answer.catch(() => {});
    });
    tab.setDefaultTimeout(NAV.timeout);
    await tab.setViewport({ width: 1365, height: 768, deviceScaleFactor: 1 });
  };
  try {
    const page = await step(trace, "member-tab", "browser-unavailable", () => browser.newPage());
    await prepare(page);
    let travel: Page | undefined;
    let menu = false;
    /** The travel site is opened from the menu, which the usage history left. */
    const openTravel = async () => {
      if (!menu) {
        // Without the menu there is no other way to the points.
        await follow(page, USAGE_BACK)
          .then(() => confirmMenu(page, "travel-site-unavailable"))
          .catch((error: unknown) => {
            throw error instanceof SmartExFailure && error.code === "verification-required"
              ? error
              : new SmartExFailure("travel-site-unavailable");
          });
        menu = true;
      }
      return openTravelSite(page, prepare);
    };
    return {
      async signIn() {
        await step(trace, "login-form", "login-form-unsupported", () =>
          fillLogin(page, credentials, trace),
        );
        await step(
          trace,
          "member-login",
          "login-unconfirmed",
          () => submitLogin(page),
          () => loginContext(page),
        );
        menu = true;
      },
      async read(target) {
        if (target.dataset === "usage-history") {
          // Opening the travel site ends the session of the menu.
          if (travel) throw new SmartExFailure("session-ended");
          await step(trace, target.dataset, "navigation-failed", async () => {
            // At night the menu shows the item without its link.
            await follow(page, USAGE);
            menu = false;
            if (!(await page.evaluate(selectUsageRange)))
              throw new SmartExFailure("inquiry-unsupported");
            await follow(page, USAGE_SEARCH);
          });
          return step(trace, "read-inquiry", "inquiry-unsupported", () => page.evaluate(readUsage));
        }
        const tab = (travel ??= await step(
          trace,
          "travel-site",
          "travel-site-unavailable",
          openTravel,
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
