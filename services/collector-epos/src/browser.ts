import { readInquiry } from "./page-reader";
import { loginForm, loginNotice, memberState, usageForm } from "./page-controls";
import puppeteer, { type BrowserWorker, type Page } from "@cloudflare/puppeteer";
import { observePage } from "../../../packages/collector-diagnostics/src/page";
import { guardSingleSubmit } from "../../../packages/collection/src/single-submit";
import type { createTrace, PageContext } from "../../../packages/collector-diagnostics/src/trace";
import { EposFailure, type Failure, type MemberSession } from "./collection";
import { INQUIRIES, type Target } from "./inquiry";

const ORIGIN = "https://www.eposcard.co.jp";
const BASE = ORIGIN + "/memberservice/pc/";
export const LOGIN = BASE + "login/login_certify_advertised.do";
export const HOME = BASE + "webservicetop/web_service_top_preload.do";
const LOGIN_POST = BASE + "login/login_dispatch.do";
const MONTH_RESULT = BASE + "usehistoryreference/use_history_dispatch.do";
const PREPAID_DISPLAY = BASE + "prepaid/disp_prepaid_card_reference.do";
const NAV = { waitUntil: "domcontentloaded" as const, timeout: 20_000 };
/** The first production sign-in ended without a member page. Give the one
 * submission longer than an inquiry, so that a slow answer is not a failure. */
const LOGIN_NAV = { ...NAV, timeout: 45_000 };
type Trace = ReturnType<typeof createTrace>;

export interface Credentials {
  userId: string;
  password: string;
  beforeLogin: () => Promise<void>;
}

export function expectedPage(target: Target): string {
  return target.dataset === "prepaid-balance" ? PREPAID_DISPLAY : BASE + INQUIRIES[target.dataset];
}

function observedPage(url: string, target: Target): boolean {
  return (
    url === expectedPage(target) || (target.dataset === "monthly-usage" && url === MONTH_RESULT)
  );
}

async function verifiedMember(page: Page, absent: Failure = "session-ended"): Promise<void> {
  const state = await page.evaluate(memberState);
  if (state !== "member")
    throw new EposFailure(state === "challenge" ? "verification-required" : absent);
}

/** Untrusted page and browser exceptions become a closed code here. Only the
 * `login-submit` wait inside a sign-in traces one itself, redacted. */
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
        throw error instanceof EposFailure ? error : new EposFailure(code);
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

async function submitLogin(page: Page, credentials: Credentials, trace: Trace) {
  // An answer that never comes writes no line of its own, so count the POSTs.
  await guardSingleSubmit(page, LOGIN_POST, {
    onSubmit: (sent) => trace.count("login-posts", sent),
    onRepeat: (blocked) => trace.count("login-repeats-blocked", blocked),
  });
  const response = await page.goto(LOGIN, NAV);
  if (!response?.ok() || page.url() !== LOGIN) throw new EposFailure("login-form-unsupported");
  const check = async (phase: Parameters<typeof loginForm>[0]) => {
    const state = await page.evaluate(loginForm, phase);
    if (state !== "ready")
      throw new EposFailure(
        state === "challenge" ? "verification-required" : "login-form-unsupported",
      );
  };
  await check("empty");
  await page.type("#loginId", credentials.userId);
  await check("identified");
  await page.type("#passWord", credentials.password);
  await check("filled");
  await credentials.beforeLogin();
  await trace.op(
    "login-submit",
    async () => {
      const [result] = await Promise.all([page.waitForNavigation(LOGIN_NAV), check("submit")]);
      // No session exists yet. A rejected ID or password must not read as an expiry.
      await verifiedMember(page, "login-unconfirmed");
      if (!result?.ok() || page.url() !== HOME) throw new EposFailure("login-unconfirmed");
    },
    { kind: "wait", timeoutMs: LOGIN_NAV.timeout, page: () => loginContext(page) },
  );
}

async function toMonth(page: Page, month: string) {
  const current = await page.evaluate(usageForm, null);
  if (!current) throw new EposFailure("inquiry-unsupported");
  if (current === month) return;
  const [y, m] = month.split("-") as [string, string];
  const selectedYear = await page.select('select[name="monthSelectTagsDateYear"]', y);
  const selectedNumber = await page.select('select[name="monthSelectTagsDateMonth"]', m);
  if (
    selectedYear.length !== 1 ||
    selectedNumber.length !== 1 ||
    (await page.evaluate(usageForm, null)) !== month
  )
    throw new EposFailure("period-unavailable");
  const [result] = await Promise.all([
    page.waitForNavigation(NAV),
    page.evaluate(usageForm, month).then((ok) => {
      if (!ok) throw new EposFailure("navigation-failed");
    }),
  ]);
  await verifiedMember(page);
  if (!result?.ok() || page.url() !== MONTH_RESULT) throw new EposFailure("navigation-failed");
}

export async function openSession(
  binding: BrowserRun,
  credentials: Credentials,
  trace: Trace,
): Promise<MemberSession> {
  // Puppeteer types a line break as Enter, which would submit a half-filled form.
  if ([credentials.userId, credentials.password].some((value) => !value || /\p{Cc}/u.test(value)))
    throw new EposFailure("not-configured");
  trace.secret(credentials.userId);
  trace.secret(credentials.password);
  const browser = await step(trace, "browser-launch", "browser-unavailable", () =>
    puppeteer.launch(binding as unknown as BrowserWorker),
  );
  const close = () => step(trace, "browser-close", "browser-unavailable", () => browser.close());
  try {
    const page = await step(trace, "member-tab", "browser-unavailable", () => browser.newPage());
    await page.setViewport({ width: 1365, height: 768, deviceScaleFactor: 1 });
    page.setDefaultTimeout(NAV.timeout);
    let dialogs = 0;
    const paths = new Set([
      HOME,
      LOGIN,
      MONTH_RESULT,
      PREPAID_DISPLAY,
      ...Object.values(INQUIRIES).map((path) => BASE + path),
    ]);
    observePage(page, trace, { hosts: new Set([new URL(ORIGIN).hostname]) });
    // An open dialog stops every script in the page.
    page.on("dialog", (dialog) => {
      trace.count("dialogs", ++dialogs);
      // Dismissing this one would cancel the navigation it asks about.
      const answer = dialog.type() === "beforeunload" ? dialog.accept() : dialog.dismiss();
      answer.catch(() => {});
    });
    return {
      signIn: () =>
        step(
          trace,
          "member-login",
          "login-unconfirmed",
          () => submitLogin(page, credentials, trace),
          () => loginContext(page),
        ),
      async read(target) {
        const name = target.dataset;
        await step(trace, name, "navigation-failed", async () => {
          // Reload the inquiry for each month. A previous selector change
          // that did not submit cannot date the table for the next target.
          if (!paths.has(page.url())) throw new EposFailure("session-ended");
          const link = BASE + INQUIRIES[name];
          const response = await page.goto(link, { ...NAV, referer: page.url() });
          await verifiedMember(page);
          if (!response?.ok() || page.url() !== expectedPage(target))
            throw new EposFailure("navigation-failed");
          if (target.dataset === "monthly-usage") await toMonth(page, target.month);
        });
        return step(trace, "read-inquiry", "inquiry-unsupported", async () => {
          if (!observedPage(page.url(), target)) throw new EposFailure("navigation-failed");
          return await page.evaluate(readInquiry, target);
        });
      },
      close,
    };
  } catch {
    await close();
    throw new EposFailure("browser-unavailable");
  }
}
