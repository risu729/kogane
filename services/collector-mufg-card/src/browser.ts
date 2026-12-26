import puppeteer, { type BrowserWorker, type Page, type CDPEvents } from "@cloudflare/puppeteer";
import type { UsageCheckResult } from "../../../packages/collection/src/usage-check";
import { redactText, redactUrl } from "../../../packages/collector-diagnostics/src/redact";
import type { createTrace } from "../../../packages/collector-diagnostics/src/trace";
import {
  MufgCardFailure,
  type Detail,
  type Failure,
  type MemberSession,
  type MonthPage,
  type OverviewPage,
} from "./collection";
import type { Connection } from "./connections";
import {
  asksForCode,
  cutsConnection,
  factForm,
  inquiryLink,
  inquiryState,
  loginForm,
  monthForm,
  openConfirmedBill,
  outline,
  readMonth,
  readOverview,
  signInState,
  unconfirmedUse,
} from "./page";

/** The brand is chosen in the address; without it a fresh browser first gets
 * a page that asks for the service logo. */
const ENTRY = "https://www2.cr.mufg.jp/newsplus/?cardBrand=0011";
const LOGIN_ACTION = "https://www2.cr.mufg.jp/newsplus/loginaction.html";
const HOSTS = new Set(["www2.cr.mufg.jp", "www2.mufgcard.com"]);
const NAV = { waitUntil: "domcontentloaded" as const, timeout: 20_000 };
type Trace = ReturnType<typeof createTrace>;

/** Writes one line about the structure of the page a step ended on. */
type Describe = MemberSession["describe"];

/** Page and browser exceptions can carry provider text. Replace them with a
 * closed code before they reach the trace. */
function step<T>(
  trace: Trace,
  name: string,
  code: Failure,
  task: () => Promise<T>,
  describe?: Describe,
) {
  return trace.op(name, async () => {
    try {
      return await task();
    } catch (error) {
      const failure = error instanceof MufgCardFailure ? error : new MufgCardFailure(code);
      // A refusal the page states is understood.
      if (failure.code !== "login-rejected") {
        const part = /mufg-card-unsupported-([a-z]+)/u.exec(String(error))?.[1];
        await describe?.(name, { code: failure.code, ...(part ? { part } : {}) });
      }
      throw failure;
    }
  });
}

/** The outline as a log line may carry it (ADR 0135). Its texts hold no value
 * already; this is for names and addresses from the markup. */
function redacted(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === "string") {
    const url = /^https?:/u.test(value) ? redactUrl(value, undefined, secrets) : undefined;
    // Only the provider's own paths say which page a link leads to.
    if (url && !HOSTS.has(url.host)) return "other-host";
    const text = url
      ? url.path.replace(/[^/]+/gu, (part) => (/^[\w.-]+$/u.test(part) ? part : "*"))
      : (redactText(value, secrets) ?? "");
    return (url?.host ?? "") + text.replace(/[0-9０-９]+/gu, "#");
  }
  if (Array.isArray(value)) return value.map((item) => redacted(item, secrets));
  if (typeof value === "object" && value !== null)
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, redacted(item, secrets)]),
    );
  return value;
}

/** What the page answers, unless it is busy: a page that waits for its own
 * request answers nothing. */
async function answered<T>(answer: Promise<T>): Promise<T | "no-answer" | "failed"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      answer,
      new Promise<"no-answer">((resolve) => {
        timer = setTimeout(() => resolve("no-answer"), 1_000);
      }),
    ]);
  } catch {
    return "failed";
  } finally {
    clearTimeout(timer);
  }
}

/** Describing a page never changes the result of the step that failed, and a
 * page that no longer answers does not hold up the run. */
function describer(
  page: Page,
  secrets: readonly string[],
  structure: (line: Record<string, unknown>) => void,
): Describe {
  return async (at: string, detail: Detail) => {
    const found = await answered(page.evaluate(outline));
    try {
      structure({
        at,
        ...detail,
        page: redacted(page.url(), secrets),
        found: redacted(found, secrets),
      });
    } catch {
      /* Logging is best effort. */
    }
  };
}

/** The provider's notice of a cut connection comes before any other reason for a
 * failed step. */
async function stated(page: Page, error: unknown): Promise<unknown> {
  const cut = await answered(page.evaluate(cutsConnection));
  return cut === true ? new MufgCardFailure("access-refused") : error;
}

/** A step of the signed-in pages. A page that is not the expected one may ask
 * for a verification or say that the connection was cut, which ends the run and
 * not only this login. */
function memberStep<T>(
  trace: Trace,
  page: Page,
  name: string,
  code: Failure,
  task: () => Promise<T>,
  describe: Describe,
) {
  return step(
    trace,
    name,
    code,
    async () => {
      try {
        return await task();
      } catch (error) {
        const failure = await stated(page, error);
        if (failure === error && (await page.evaluate(asksForCode).catch(() => false)))
          throw new MufgCardFailure("verification-required");
        throw failure;
      }
    },
    describe,
  );
}

/** Lets the page send exactly what one sign-in needs: two background checks and
 * then the one form post. A page that reloads itself after a post makes the
 * browser repeat it, password included. The page also takes a check that failed
 * for one that passed, so the answer is read here, before the page gets it. The
 * shared `guardSingleSubmit` allows a single post and reads no answer. */
async function guardLogin(page: Page) {
  const cdp = await page.createCDPSession();
  let checks = 0;
  let marker = "";
  let passed = false;
  let signIns = 0;
  let last = false;
  let refused = false;

  const refuse = (requestId: string) => {
    refused = true;
    return cdp.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
  };
  async function settle(event: CDPEvents["Fetch.requestPaused"]) {
    const { requestId, request, resourceType, responseStatusCode, responseErrorReason } = event;
    const signsIn = resourceType === "Document";
    if (responseStatusCode === undefined && responseErrorReason === undefined) {
      const allowed =
        request.method === "GET" || (!refused && (signsIn ? signIns-- : checks--) > 0);
      if (!allowed) return refuse(requestId);
    } else if (request.method !== "GET") {
      // These make the browser send the same body to another address.
      if (responseStatusCode === 307 || responseStatusCode === 308) return refuse(requestId);
      if (!signsIn && responseStatusCode === 200) {
        // The answer can hold a message, so only the comparison leaves this place.
        const { body, base64Encoded } = await cdp.send("Fetch.getResponseBody", { requestId });
        passed = (base64Encoded ? atob(body) : body).includes(marker);
      }
      if (!signsIn && passed && last) signIns = 1;
    }
    return cdp.send("Fetch.continueRequest", { requestId });
  }
  cdp.on("Fetch.requestPaused", (event) => {
    settle(event)
      .catch(() => refuse(event.requestId))
      // A request whose page is gone by now needs no answer.
      .catch(() => {});
  });
  await cdp.send("Fetch.enable", {
    patterns: (["Request", "Response"] as const).map((requestStage) => ({
      urlPattern: LOGIN_ACTION + "*",
      requestStage,
    })),
  });
  return {
    /** Whether the page's check was answered without an error, and nothing
     * else was posted. */
    passed: () => passed && !refused,
    /** Allows the next check. `noError` is its answer when it has nothing to
     * object to; after the last one the form post is allowed too. */
    expectCheck(noError: string, isLast: boolean) {
      [checks, marker, passed, last] = [1, noError, false, isLast];
    },
    /** Lets nothing more through, once the sign-in has failed: an answer that
     * arrives late would still make the page post its form. */
    stop() {
      refused = true;
    },
  };
}
type LoginGuard = Awaited<ReturnType<typeof guardLogin>>;

async function signInAnswer(page: Page, waitingFor: "fact" | "member") {
  const handle = await page.waitForFunction(
    signInState,
    { timeout: NAV.timeout, polling: 250 },
    waitingFor,
  );
  const state = await handle.jsonValue();
  if (state === waitingFor) return;
  throw new MufgCardFailure(
    state === "rejected"
      ? "login-rejected"
      : state === "challenge"
        ? "verification-required"
        : "login-unconfirmed",
  );
}

function ready(state: "ready" | "challenge" | "unsupported") {
  if (state !== "ready")
    throw new MufgCardFailure(
      state === "challenge" ? "verification-required" : "login-form-unsupported",
    );
}

async function onLogin(page: Page, phase: Parameters<typeof loginForm>[0]) {
  ready(await page.evaluate(loginForm, phase));
}

async function onFact(page: Page, phase: Parameters<typeof factForm>[0]) {
  ready(await page.evaluate(factForm, phase));
}

async function sendPassword(
  page: Page,
  connection: Connection,
  guard: LoginGuard,
  beforeLogin: () => Promise<void>,
) {
  await page.type('#loginFormNavi input[name="webId"]', connection.userId);
  await onLogin(page, "identified");
  await page.type('#loginFormNavi input[name="webPassword"]', connection.password);
  await onLogin(page, "filled");
  await beforeLogin();
  guard.expectCheck("errMsgberrMsga", false);
  // The press returns only after the page's check, which has no limit itself.
  await Promise.all([onLogin(page, "submit"), signInAnswer(page, "fact")]);
  if (!guard.passed()) throw new MufgCardFailure("login-unconfirmed");
}

async function sendFact(page: Page, connection: Connection, guard: LoginGuard) {
  await onFact(page, "choose");
  await onFact(page, "chosen");
  await page.type("#webPhoneNum", connection.phoneLast4);
  await onFact(page, "filled");
  guard.expectCheck("errAAMsgberrAAMsga", true);
  await Promise.all([onFact(page, "submit"), signInAnswer(page, "member")]);
}

/** The sign-in for the inquiry's own host moves on by script, so one
 * navigation event does not end it. */
async function inquiry(page: Page) {
  const handle = await page.waitForFunction(inquiryState, { timeout: NAV.timeout, polling: 250 });
  const state = await handle.jsonValue();
  if (state === "challenge") throw new MufgCardFailure("verification-required");
  return state;
}

async function openOverview(page: Page) {
  const link = await page.evaluate(inquiryLink);
  if (!link) throw new MufgCardFailure("navigation-failed");
  // The page may move on before this load ends; where it arrives decides.
  await page.goto(link, { ...NAV, referer: page.url() }).catch(() => {});
  if ((await inquiry(page)) !== "overview") throw new MufgCardFailure("navigation-failed");
}

/** Presses a control of the page and checks which month's page it opened. */
async function openMonth(page: Page, press: () => Promise<boolean>, month: string | null) {
  await Promise.all([
    page.waitForNavigation(NAV),
    press().then((pressed) => {
      if (!pressed) throw new MufgCardFailure("navigation-failed");
    }),
  ]);
  const state = await inquiry(page);
  const form = await page.evaluate(monthForm, null);
  if ((state !== "detail" && state !== "empty") || !form || (month && form.selected !== month))
    throw new MufgCardFailure("navigation-failed");
  return form;
}

export async function openSession(
  binding: BrowserRun,
  connection: Connection,
  trace: Trace,
  beforeLogin: () => Promise<void>,
  structure: (line: Record<string, unknown>) => void,
): Promise<MemberSession> {
  const secrets = [connection.userId, connection.password, connection.phoneLast4];
  for (const secret of secrets) trace.secret(secret);
  const browser = await step(trace, "browser-launch", "browser-unavailable", () =>
    puppeteer.launch(binding as unknown as BrowserWorker),
  );
  const close = () => step(trace, "browser-close", "browser-unavailable", () => browser.close());
  try {
    const page = await step(trace, "member-tab", "browser-unavailable", () => browser.newPage());
    await page.setViewport({ width: 1365, height: 768, deviceScaleFactor: 1 });
    page.setDefaultTimeout(NAV.timeout);
    // A service worker would send the page's posts where the guard cannot see.
    await page.setBypassServiceWorker(true);
    const guard = await guardLogin(page);
    // The guard sees this tab only, and no step here needs another one.
    page.on("popup", (popup) => {
      popup?.close().catch(() => {});
    });
    // An open dialog stops every script in the page.
    page.on("dialog", (dialog) => {
      // Dismissing this one would cancel the navigation it asks about.
      const answer = dialog.type() === "beforeunload" ? dialog.accept() : dialog.dismiss();
      answer.catch(() => {});
    });
    page.on("response", (response) => {
      const url = new URL(response.url());
      const request = response.request();
      if (
        HOSTS.has(url.hostname) &&
        (request.isNavigationRequest() || url.origin + url.pathname === LOGIN_ACTION)
      )
        trace.response({
          url: url.origin + url.pathname,
          method: request.method(),
          status: response.status(),
        });
    });
    const describe = describer(page, secrets, structure);
    /** A step of the signed-in pages, as `memberStep` above. */
    const read = <T>(name: string, code: Failure, task: () => Promise<T>) =>
      memberStep(trace, page, name, code, task, describe);
    const toMonth = async (month: string) => {
      const form = await page.evaluate(monthForm, null);
      if (form?.selected === month) return;
      await openMonth(page, async () => (await page.evaluate(monthForm, month)) !== null, month);
    };
    return {
      async signIn() {
        const attempt = (name: string, code: Failure, task: () => Promise<void>) =>
          step(
            trace,
            name,
            code,
            () =>
              task().catch(async (error: unknown) => {
                guard.stop();
                throw await stated(page, error);
              }),
            describe,
          );
        await attempt("login-page", "login-form-unsupported", async () => {
          const response = await page.goto(ENTRY, NAV);
          if (!response?.ok()) throw new MufgCardFailure("login-form-unsupported");
          await onLogin(page, "empty");
        });
        await attempt("member-password", "login-unconfirmed", () =>
          sendPassword(page, connection, guard, beforeLogin),
        );
        await attempt("member-fact", "login-unconfirmed", () => sendFact(page, connection, guard));
      },
      async overview() {
        await read("open-inquiry", "navigation-failed", () => openOverview(page));
        return read(
          "read-overview",
          "inquiry-unsupported",
          async () => (await page.evaluate(readOverview)) as OverviewPage,
        );
      },
      months: () =>
        read("open-confirmed", "navigation-failed", async () => {
          const { months, selected } = await openMonth(
            page,
            () => page.evaluate(openConfirmedBill),
            null,
          );
          const newest = months.indexOf(selected);
          return { unconfirmed: months.slice(0, newest), confirmed: months.slice(newest) };
        }),
      async confirmed(month) {
        await read("open-month", "navigation-failed", () => toMonth(month));
        return read(
          "read-month",
          "inquiry-unsupported",
          async () => (await page.evaluate(readMonth, month)) as MonthPage,
        );
      },
      async unconfirmed(month): Promise<UsageCheckResult> {
        await read("open-unconfirmed", "navigation-failed", () => toMonth(month));
        return read("read-unconfirmed", "inquiry-unsupported", () =>
          page.evaluate(unconfirmedUse, month),
        );
      },
      describe,
      close,
    };
  } catch {
    await close();
    throw new MufgCardFailure("browser-unavailable");
  }
}
