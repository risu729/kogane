import puppeteer, { type BrowserWorker, type Page } from "@cloudflare/puppeteer";
import { answerOfferedPasskey } from "../../../packages/collection/src/offered-passkey";
import type { SignPasskey } from "../../../packages/collection/src/passkey";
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
const NAV = { timeout: 20_000 };
/** How long a shown page may take to fill its cells. */
const SETTLE = { attempts: 8, everyMs: 500 };
type Trace = ReturnType<typeof createTrace>;

export interface Credentials {
  /** Rejects with a `RecruitFailure` that says why there is no signature. */
  sign: SignPasskey;
  /** Called with a signature in hand, right before the page can send it. */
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

/** Waits until the page has left the login form. Nothing is clicked or
 * requested meanwhile. A rejected passkey, a notice to accept or any other page
 * stays until the time is over and ends the run here, like a second check. */
async function landed(page: Page, inquiry: string, limitMs: number) {
  const deadline = Date.now() + limitMs;
  for (;;) {
    // A navigation can end the script. The next attempt reads the new page.
    const state = await page.evaluate(memberState, inquiry).catch(() => "elsewhere" as const);
    if (state === "member") return;
    if (state === "challenge") throw new RecruitFailure("verification-required");
    if (Date.now() > deadline) throw new RecruitFailure("login-unconfirmed");
    await pause();
  }
}

async function checkForm(page: Page) {
  const state = await page.evaluate(loginForm);
  if (state !== "ready")
    throw new RecruitFailure(
      state === "challenge" ? "verification-required" : "login-form-unsupported",
    );
}

/** Opens the login form and waits for its passkey request. A failure here has
 * used no sign-in. */
async function openLogin(
  page: Page,
  inquiry: string,
  asked: (timeoutMs: number) => Promise<boolean>,
) {
  // The member page sends a signed-out browser to the login form, with the
  // request that brings it back.
  const response = await page.goto(inquiry, { ...NAV, waitUntil: "load" });
  if (!response?.ok() || page.url().split("?", 1)[0] !== LOGIN)
    throw new RecruitFailure("login-form-unsupported");
  if (!(await asked(NAV.timeout))) throw new RecruitFailure("login-form-unsupported");
  await checkForm(page);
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
  /** How long the page may take from the signature to the member page. */
  signInMs = 30_000,
): Promise<MemberSession> {
  const browser = await step(trace, "browser-launch", "browser-unavailable", () =>
    // The wait for the signature sends the browser no command, and a session
    // without one ends after 60 seconds by default.
    puppeteer.launch(binding as unknown as BrowserWorker, { keep_alive: 120_000 }),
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
    const passkey = await answerOfferedPasskey(page, {
      origin: ORIGIN,
      sign: credentials.sign,
      beforeLogin: async () => {
        // The signature can take a minute, and the page can change meanwhile.
        await checkForm(page);
        await credentials.beforeLogin();
      },
      onSubmit: (sent) => trace.count("login-posts", sent),
      onRepeat: (stopped) => trace.count("login-posts-stopped", stopped),
      onNote: (label) => trace.count("passkey-" + label, 1),
    });
    const where = () => readPageContext(page);
    return {
      signIn: async () => {
        const inquiry = INQUIRIES[source].page;
        await step(
          trace,
          "login-form",
          "login-not-submitted",
          () => openLogin(page, inquiry, passkey.asked),
          where,
        );
        passkey.checked();
        // Until this ends, nothing was sent.
        await step(trace, "passkey", "login-not-submitted", () => passkey.answered);
        await step(
          trace,
          "member-login",
          "login-unconfirmed",
          () => landed(page, inquiry, signInMs),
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
        // From here on, a sign-in that is still going cannot send anything.
        passkey.stop();
        return close();
      },
    };
  } catch {
    await close();
    throw new RecruitFailure("browser-unavailable");
  }
}
