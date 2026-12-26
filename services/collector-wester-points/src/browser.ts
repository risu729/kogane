import puppeteer, { type BrowserWorker, type Page } from "@cloudflare/puppeteer";
import { answerOfferedPasskey } from "../../../packages/collection/src/offered-passkey";
import type { SignPasskey } from "../../../packages/collection/src/passkey";
import type { createTrace } from "../../../packages/collector-diagnostics/src/trace";
import { FAILURES, WesterFailure, type Failure, type MemberSession } from "./collection";
import { arrival, loginForm, readHistory, readInquiry, searchMonth } from "./page";

/** The `ポイント履歴` link of My Page. Opened directly it leads through one
 * sign-in to the inquiry; opened from the portal it asks for a second one. */
const ENTRY =
  "https://clubj.jr-odekake.net/shared/pc/login1.do?JRSSID=0401&RTURL=member_support_top.do&NTURL=https://icoca.jr-odekake.net/pc/pointref.do";
const ORIGIN = "https://auth.westjr.co.jp";
const HOSTS = new Set(["clubj.jr-odekake.net", "auth.westjr.co.jp", "icoca.jr-odekake.net"]);
const NAV = { waitUntil: "domcontentloaded" as const, timeout: 20_000 };
type Trace = ReturnType<typeof createTrace>;

export interface Credentials {
  /** Rejects with a `WesterFailure` that says why there is no signature. */
  sign: SignPasskey;
  /** Called with a signature in hand, right before the page can send it. */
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

async function checkForm(page: Page) {
  const state = await page.evaluate(loginForm);
  if (state !== "ready")
    throw new WesterFailure(
      state === "challenge" ? "verification-required" : "login-form-unsupported",
    );
}

/** Opens the form and waits for its passkey request. A failure here has used no
 * sign-in. */
async function openForm(page: Page, asked: (timeoutMs: number) => Promise<boolean>) {
  const response = await page.goto(ENTRY, NAV);
  if (!response?.ok()) throw new WesterFailure("login-form-unsupported");
  // Every hop loads a page whose script opens the next one, so one navigation
  // event does not end the walk.
  const handle = await page.waitForFunction(arrival, { timeout: NAV.timeout, polling: 250 });
  const state = await handle.jsonValue();
  if (state === "challenge") throw new WesterFailure("verification-required");
  if (state !== "login" || !(await asked(NAV.timeout)))
    throw new WesterFailure("login-form-unsupported");
  await checkForm(page);
}

/** Waits until the page has left the form and crossed the hosts to the inquiry.
 * Nothing is pressed meanwhile. A rejected passkey or a page that is not known
 * stays until the time is over. */
async function reachInquiry(page: Page, limitMs: number) {
  const deadline = Date.now() + limitMs;
  for (;;) {
    // A navigation can end the script. The next attempt reads the new page.
    const state = await page.evaluate(arrival).catch(() => false as const);
    if (state === "inquiry") return;
    if (state === "challenge") throw new WesterFailure("verification-required");
    if (state === "error") throw new WesterFailure("navigation-failed");
    if (Date.now() > deadline)
      // A page still on the sign-in host means the sign-in was not accepted.
      throw new WesterFailure(
        new URL(page.url()).origin === ORIGIN ? "login-unconfirmed" : "navigation-failed",
      );
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/** Searches for one month (`YYYYMM`) and waits for the page with its result. */
async function openMonth(page: Page, month: string) {
  const [response] = await Promise.all([
    page.waitForNavigation(NAV),
    page.evaluate(searchMonth, month).then((state) => {
      if (state !== "searched")
        throw new WesterFailure(
          state === "not-offered" ? "history-unavailable" : "history-unsupported",
        );
    }),
  ]);
  if (!response?.ok()) throw new WesterFailure("history-unavailable");
}

export async function openSession(
  binding: BrowserRun,
  credentials: Credentials,
  trace: Trace,
  /** How long the page may take from the signature to the inquiry. */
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
    // An open dialog stops every script in the page.
    page.on("dialog", (dialog) => {
      // Dismissing this one would cancel the navigation it asks about.
      const answer = dialog.type() === "beforeunload" ? dialog.accept() : dialog.dismiss();
      answer.catch(() => {});
    });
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
    return {
      async signIn() {
        await step(trace, "login-page", "login-form-unsupported", () =>
          openForm(page, passkey.asked),
        );
        passkey.checked();
        // Until this ends, nothing was sent.
        await step(trace, "passkey", "login-not-submitted", () => passkey.answered);
        await step(trace, "login-return", "login-unconfirmed", () => reachInquiry(page, signInMs));
      },
      read: () =>
        step(trace, "read-inquiry", "inquiry-unsupported", async () => {
          const value = await page.evaluate(readInquiry);
          if (typeof value !== "string") return value;
          throw new WesterFailure(FAILURES.find((code) => code === value) ?? "inquiry-unsupported");
        }),
      async readMonth(month) {
        const value = month.replace("-", "");
        await step(trace, "search-month", "history-unavailable", () => openMonth(page, value));
        return step(trace, "read-month", "history-unsupported", async () => {
          const rows = await page.evaluate(readHistory, value);
          if (typeof rows === "string") throw new WesterFailure(rows);
          return rows;
        });
      },
      close: () => {
        // From here on, a sign-in that is still going cannot send anything.
        passkey.stop();
        return close();
      },
    };
  } catch {
    await close();
    throw new WesterFailure("browser-unavailable");
  }
}
