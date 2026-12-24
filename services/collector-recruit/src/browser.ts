import puppeteer, { type BrowserWorker, type Page } from "@cloudflare/puppeteer";
import { observePage } from "../../../packages/collector-diagnostics/src/page";
import {
  readPageContext,
  type createTrace,
  type PageContext,
} from "../../../packages/collector-diagnostics/src/trace";
import { RECRUIT_LIMITED_SITES } from "../../../packages/domain/src/recruit-point";
import { RecruitFailure, type Failure, type MemberSession } from "./collection";
import { INQUIRIES, ORIGIN, type Source } from "./inquiry";
import { loginForm, memberState } from "./page-controls";
import { pageShape, readPontaPoints, readRecruitPoints, type ReadCells } from "./page-reader";

const LOGIN = ORIGIN + "/member/OIDCLogin/index/";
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

async function submitLogin(page: Page, inquiry: string, credentials: Credentials) {
  // The member page sends a signed-out browser to the login form, with the
  // request that brings it back.
  const response = await page.goto(inquiry, { ...NAV, waitUntil: "load" });
  if (!response?.ok() || page.url().split("?", 1)[0] !== LOGIN)
    throw new RecruitFailure("login-form-unsupported");
  const check = async (phase: Parameters<typeof loginForm>[0]) => {
    const state = await page.evaluate(loginForm, phase);
    if (state !== "ready")
      throw new RecruitFailure(
        state === "challenge" ? "verification-required" : "login-form-unsupported",
      );
  };
  await check("empty");
  await page.type("#mainEmail", credentials.email);
  await check("identified");
  await page.type("#passwordText", credentials.password);
  await check("filled");
  await credentials.beforeLogin();
  await Promise.all([
    page.waitForNavigation({ ...NAV, waitUntil: "domcontentloaded" }),
    check("submit"),
  ]);
  const state = await landed(page, inquiry);
  // A rejected password, a second check, a notice to accept or any other page
  // ends the run here.
  if (state !== "member")
    throw new RecruitFailure(state === "challenge" ? "verification-required" : "login-unconfirmed");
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
    if (cells !== null || attempt === SETTLE.attempts) return cells;
    await pause();
  }
}

export async function openSession(
  binding: BrowserRun,
  source: Source,
  credentials: Credentials,
  trace: Trace,
): Promise<MemberSession> {
  if (!credentials.email || !credentials.password) throw new RecruitFailure("not-configured");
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
    const where = () => readPageContext(page);
    return {
      signIn: () =>
        step(
          trace,
          "member-login",
          "login-unconfirmed",
          () => submitLogin(page, INQUIRIES[source].page, credentials),
          where,
        ),
      read: () =>
        step(
          trace,
          "read-inquiry",
          "inquiry-unsupported",
          async () => {
            const cells = await readCells(page, source);
            if (cells !== null) return cells;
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
      close,
    };
  } catch {
    await close();
    throw new RecruitFailure("browser-unavailable");
  }
}
