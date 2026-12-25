import puppeteer, { type BrowserWorker, type Page } from "@cloudflare/puppeteer";
import { guardSingleSubmit } from "../../../packages/collection/src/single-submit";
import { observePage } from "../../../packages/collector-diagnostics/src/page";
import {
  readPageContext,
  type createTrace,
  type PageContext,
} from "../../../packages/collector-diagnostics/src/trace";
import { RECRUIT_LIMITED_SITES } from "../../../packages/domain/src/recruit-point";
import { capture, RecruitFailure, type Failure, type MemberSession } from "./collection";
import { INQUIRIES, ORIGIN, type Source } from "./inquiry";
import { loginForm, memberState } from "./page-controls";
import { pageShape, readPontaPoints, readRecruitPoints, type ReadCells } from "./page-reader";

const LOGIN = ORIGIN + "/member/OIDCLogin/index/";
const LOGIN_POST = ORIGIN + "/member/OIDCLogin/doAuth";
const NAV = { timeout: 20_000 };
/** How long a shown page may take to forward itself or to fill its cells. */
const SETTLE = { attempts: 8, everyMs: 500 };
type Trace = ReturnType<typeof createTrace>;

export interface Credentials {
  email: string;
  password: string;
  beforeLogin: () => Promise<void>;
}

const SHAPES: Readonly<Record<Source, Readonly<Record<string, string>>>> = {
  "recruit-point": {
    summaries: ".pc-left > .total-point > .block-shadow",
    "summary-rows": ".pc-left > .total-point > .block-shadow > ul.list > li",
    "site-lists": ".site-list",
    "site-rows": ".site-list ul.list-body > li.list-item",
  },
  ponta: {
    headings: "h1,h2,h3,h4",
    "summary-rows": "li.messageBalanceref01",
    "summary-labels": "li.messageBalanceref01 strong.pontaPoint01",
    details: "div.pointDetailPonta",
    "detail-cells": "div.pointDetailPonta :is(p.pointType, p.usablePoint, p.limitday)",
  },
};

/** Untrusted page and browser exceptions are replaced before reaching
 * diagnostics. A failed step adds where the page was, redacted by the trace. */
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
        throw error instanceof RecruitFailure ? error : new RecruitFailure(code);
      }
    },
    page ? { page } : {},
  );
}

const pause = () => new Promise((resolve) => setTimeout(resolve, SETTLE.everyMs));

/** The state after the submit. A page that forwards itself gets a few
 * seconds. Nothing is clicked or requested meanwhile. */
async function landed(page: Page, inquiry: string) {
  for (let attempt = 1; ; attempt++) {
    // A navigation can end the script. The next attempt reads the new page.
    const state = await page.evaluate(memberState, inquiry).catch(() => "elsewhere" as const);
    if (state !== "elsewhere" || attempt === SETTLE.attempts) return state;
    await pause();
  }
}

/** One login POST per run, and only while `armed`: the page can submit its form
 * by itself, before the run does or after the run has ended. */
async function guardLogin(page: Page, trace: Trace) {
  const login = { armed: false, stopped: 0 };
  await guardSingleSubmit(page, LOGIN_POST, {
    allowed: () => login.armed,
    onSubmit: (sent) => trace.count("login-posts", sent),
    onRepeat: (stopped) => trace.count("login-posts-stopped", (login.stopped = stopped)),
  });
  return login;
}
type LoginGuard = Awaited<ReturnType<typeof guardLogin>>;

/** Everything before the submit. A failure here has used no sign-in. */
async function fillLogin(page: Page, inquiry: string, credentials: Credentials, login: LoginGuard) {
  // The member page sends a signed-out browser to the login form, with the
  // request that brings it back.
  const response = await page.goto(inquiry, { ...NAV, waitUntil: "load" });
  if (!response?.ok() || page.url().split("?", 1)[0] !== LOGIN)
    throw new RecruitFailure("login-form-unsupported");
  await checkLogin(page, "empty");
  await page.type("#mainEmail", credentials.email);
  await checkLogin(page, "identified");
  await page.type("#passwordText", credentials.password);
  await checkLogin(page, "filled");
  // A page that tried to submit by itself is not the checked form. Its request
  // can be reported a moment after the page has answered.
  await pause();
  if (login.stopped) throw new RecruitFailure("login-form-unsupported");
  await credentials.beforeLogin();
}

async function checkLogin(page: Page, phase: Parameters<typeof loginForm>[0]) {
  const state = await page.evaluate(loginForm, phase);
  if (state !== "ready")
    throw new RecruitFailure(
      state === "challenge" ? "verification-required" : "login-form-unsupported",
    );
}

async function submitLogin(page: Page, inquiry: string) {
  await Promise.all([
    page.waitForNavigation({ ...NAV, waitUntil: "domcontentloaded" }),
    checkLogin(page, "submit"),
  ]);
  const state = await landed(page, inquiry);
  // A rejected password, a second check, a notice to accept or any other page
  // ends the run here.
  if (state !== "member")
    throw new RecruitFailure(state === "challenge" ? "verification-required" : "login-unconfirmed");
}

function admitted(source: Source, cells: ReadCells): boolean {
  try {
    capture(source, cells);
    return true;
  } catch {
    return false;
  }
}

async function readCells(page: Page, source: Source): Promise<ReadCells> {
  const url = INQUIRIES[source].page;
  for (let attempt = 1; ; attempt++) {
    // A sign-in or a check shown over the page ends the run.
    const state = await page.evaluate(memberState, url);
    if (state !== "member")
      throw new RecruitFailure(
        state === "challenge" ? "verification-required" : "login-unconfirmed",
      );
    const cells =
      source === "ponta"
        ? await page.evaluate(readPontaPoints, { url })
        : await page.evaluate(readRecruitPoints, {
            url,
            sites: RECRUIT_LIMITED_SITES.map(({ label }) => label as string),
          });
    // A page can be read while it fills in. Only cells that agree are taken.
    if (cells === "unlisted" || attempt === SETTLE.attempts || admitted(source, cells))
      return cells;
    await pause();
  }
}

export async function openSession(
  binding: BrowserRun,
  source: Source,
  credentials: Credentials,
  trace: Trace,
): Promise<MemberSession> {
  // The vault item can be edited, and another kind of ID would be a wrong sign-in.
  // The browser types a line break as Enter, which submits the form unchecked.
  if (
    !/^[^\s@\p{Cc}]+@[^\s@\p{Cc}]+$/u.test(credentials.email) ||
    !/^\P{Cc}+$/u.test(credentials.password)
  )
    throw new RecruitFailure("login-unsupported");
  trace.secret(credentials.email);
  trace.secret(credentials.password);
  const browser = await step(trace, "browser-launch", "browser-unavailable", () =>
    puppeteer.launch(binding as unknown as BrowserWorker),
  );
  const close = () => step(trace, "browser-close", "browser-unavailable", () => browser.close());
  try {
    const page = await step(trace, "member-tab", "browser-unavailable", () => browser.newPage());
    await page.setViewport({ width: 1365, height: 768, deviceScaleFactor: 1 });
    page.setDefaultTimeout(NAV.timeout);
    observePage(page, trace, { hosts: new Set([new URL(ORIGIN).hostname]) });
    // An open dialog stops every script in the page.
    page.on("dialog", (dialog) => {
      // Dismissing this one would cancel the navigation it asks about.
      const answer = dialog.type() === "beforeunload" ? dialog.accept() : dialog.dismiss();
      answer.catch(() => {});
    });
    const login = await guardLogin(page, trace);
    let closing = false;
    const where = () => readPageContext(page);
    return {
      signIn: async () => {
        const inquiry = INQUIRIES[source].page;
        await step(
          trace,
          "login-form",
          "login-not-submitted",
          () => fillLogin(page, inquiry, credentials, login),
          where,
        );
        // The run can have ended while the form was being filled.
        if (closing) throw new RecruitFailure("login-not-submitted");
        login.armed = true;
        await step(
          trace,
          "member-login",
          "login-unconfirmed",
          () => submitLogin(page, inquiry),
          where,
        );
      },
      read: () =>
        step(
          trace,
          "read-inquiry",
          "inquiry-unsupported",
          async () => {
            const cells = await readCells(page, source);
            if (cells === "unlisted" || admitted(source, cells)) return cells;
            const shapes = Object.entries(SHAPES[source]);
            const counts = await page.evaluate(
              pageShape,
              shapes.map(([, selector]) => selector),
            );
            for (const [index, [name]] of shapes.entries()) trace.count(name, counts[index] ?? 0);
            throw new RecruitFailure("inquiry-unsupported");
          },
          where,
        ),
      close: () => {
        // From here on, a sign-in that is still going cannot submit.
        closing = true;
        login.armed = false;
        return close();
      },
    };
  } catch {
    await close();
    throw new RecruitFailure("browser-unavailable");
  }
}
