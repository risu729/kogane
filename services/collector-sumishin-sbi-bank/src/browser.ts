import puppeteer, {
  type Browser,
  type CDPSession,
  type BrowserWorker,
  type HTTPResponse,
  type Page,
} from "@cloudflare/puppeteer";
import type { SignPasskey } from "../../../packages/collection/src/passkey";
import { installPasskeyBridge } from "../../../packages/collection/src/passkey-bridge";
import { signatureFinder } from "../../../packages/collection/src/single-submit";
import type { createTrace } from "../../../packages/collector-diagnostics/src/trace";
import { SbiBankFailure, type Answer, type Failure, type MemberSession } from "./collection";
import { arrival, control, furtherCheck } from "./page";
import { afterSignature, API, BALANCE, POINTS, SIGNATURE, STATEMENT } from "./reads";

const ORIGIN = "https://www.netbk.co.jp";
const LOGIN = ORIGIN + "/contents/pages/wpl010101E/i010101CT/DI01010240";
const NAV = { waitUntil: "domcontentloaded" as const, timeout: 30_000 };
/** The page still works on an answer that has arrived: it draws a month, or
 * makes its passkey offer. */
const DRAWN_MS = 700;
/** How long a run waits for the owner to pass the bank's further check. */
const OWNER_MS = 360_000;
/** Only cookies that would still be there for the next day's run are kept. */
const NEXT_RUN_MS = 25 * 3_600_000;
/** The checks the owner passes with a call or a message to a registered number. */
const OWNER_CHECKS = ["call", "code", "sms-code"];
type Trace = ReturnType<typeof createTrace>;

/** What a browser keeps when it is closed and opened again. */
export type Cookies = {
  name: string;
  value: string;
  domain: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  /** In seconds, as the browser gives it. */
  expires: number;
  sameSite?: "Strict" | "Lax" | "None";
}[];

export interface Visit {
  /** The cookies of an earlier browser. */
  cookies?: Cookies;
  /** Called with what the bank left: on closing if the home page was reached,
   * and before that as soon as the owner passed the check. */
  keep(cookies: Cookies | "unread"): Promise<void>;
  /** The owner is there and passes the further check in this browser, until
   * this signal ends the wait. */
  owner?: AbortSignal;
}

/** Page and browser exceptions can carry provider text. Replace them with a
 * closed code before they reach the trace. */
function step<T>(trace: Trace, name: string, code: Failure, task: () => Promise<T>) {
  return trace.op(name, async () => {
    try {
      return await task();
    } catch (error) {
      throw error instanceof SbiBankFailure ? error : new SbiBankFailure(code);
    }
  });
}

/**
 * Holds the requests before they leave the browser; the README names what is
 * not seen. The session is the browser's own: one of the tab does not see a
 * popup, a shared worker or a frame that runs in a process of its own.
 *
 * `onSignature`: from then on `afterSignature` decides about each request. One
 * request with the signature may leave, to the address the bank takes it at; a
 * script can loop.
 *
 * `onlyReads`: the requests of the sign-in may not leave any more either.
 */
async function limitRequests(browser: Browser, page: Page, trace: Trace) {
  const client = await browser.target().createCDPSession();
  let holds = (_text: string) => false;
  let sent = false;
  let phase: "open" | "signing-in" | "reading" = "open";
  client.on("Fetch.requestPaused", ({ requestId, request, resourceType }) => {
    const { method, url } = request;
    const carries = holds(url) || holds(request.postData ?? "");
    const next =
      carries && (sent || method !== "POST" || url.split(/[?#]/u)[0] !== SIGNATURE)
        ? "stop"
        : phase === "open"
          ? "send"
          : afterSignature(method, url, resourceType === "Document", phase === "signing-in");
    if (carries && next === "send") trace.count("signature-sent", 1);
    sent ||= carries && next === "send";
    if (next !== "send") trace.response({ url: url.split(/[?#]/u)[0], method, status: 0 });
    const done =
      next === "send"
        ? client.send("Fetch.continueRequest", { requestId })
        : next === "answer"
          ? client.send("Fetch.fulfillRequest", { requestId, responseCode: 204 })
          : client.send("Fetch.failRequest", { requestId, errorReason: "Aborted" });
    // Closing the browser can overtake the answer.
    done.catch(() => {});
  });
  // Through a service worker the one request with the signature would come here
  // twice, and the second is stopped.
  const tab = await page.createCDPSession();
  await tab.send("Network.enable");
  await tab.send("Network.setBypassServiceWorker", { bypass: true });
  await client.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
  return {
    tab,
    onSignature: (signature: string) => {
      holds = signatureFinder(signature);
      if (phase === "open") phase = "signing-in";
    },
    onlyReads: () => {
      phase = "reading";
    },
  };
}

/** Waits until one of the page's own requests is answered while `action` runs.
 * The site asks another host, so a preflight goes to the same address first. */
async function answered(
  page: Page,
  path: string,
  action: () => Promise<unknown>,
  query: Record<string, string> = {},
) {
  const wanted = (response: HTTPResponse) => {
    const url = new URL(response.url());
    return (
      url.origin + url.pathname === API + path &&
      response.request().method() !== "OPTIONS" &&
      Object.entries(query).every(([key, value]) => url.searchParams.get(key) === value)
    );
  };
  const [response] = await Promise.all([
    page.waitForResponse(wanted, { timeout: NAV.timeout }),
    action(),
  ]);
  if (!response.ok()) throw new Error("answer-refused");
  return response;
}

async function answerTo(...request: Parameters<typeof answered>): Promise<Answer> {
  const response = await answered(...request);
  return {
    query: Object.fromEntries(new URL(response.url()).searchParams),
    body: await response.json(),
  };
}

/** The cookies of the bank that the next day's run would still have. Never log
 * them; `cookies.ts` stores them encrypted. */
async function lastingCookies(tab: CDPSession): Promise<Cookies> {
  const { cookies } = await tab.send("Network.getAllCookies");
  return cookies
    .filter(
      ({ domain, session, expires }) =>
        !session &&
        expires * 1000 > Date.now() + NEXT_RUN_MS &&
        /(?:^|\.)netbk\.co\.jp$/u.test(domain),
    )
    .map(({ name, value, domain, path, secure, httpOnly, sameSite, expires }) => ({
      name,
      value,
      domain,
      path,
      secure,
      httpOnly,
      expires,
      ...(sameSite && { sameSite }),
    }));
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Waits while the owner passes the check in the open browser. The Worker only
 * looks at where the page is; it presses and reads nothing. */
async function ownerPasses(page: Page, signal: AbortSignal): Promise<boolean> {
  const end = Date.now() + OWNER_MS;
  while (Date.now() < end && !signal.aborted) {
    // A page that is just loading, or shows a dialog of the browser, gives no answer.
    const at = await Promise.race([page.evaluate(arrival).catch(() => false), pause(2_000)]);
    if (at === "home") return true;
    await pause(1_000);
  }
  return false;
}

async function press(page: Page, text: string) {
  await page.waitForFunction(control, { timeout: NAV.timeout, polling: 250 }, text, false);
  if (!(await page.evaluate(control, text, true))) throw new Error("control-missing");
}

/** The month before `month`, both as `YYYY-MM`. */
const before = (month: string) =>
  new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)) - 2, 1))
    .toISOString()
    .slice(0, 7);

/**
 * The page asks for a month only when its own link is pressed. It opens with a
 * month from another answer, so the first two steps go back and forward once.
 * Early in January it seems to open with December still: then the
 * months it has are read, and only the current one is missing. Months are read
 * one after another; the page fails when two are asked for at the same time.
 */
async function* statements(page: Page, wanted: readonly string[], trace: Trace) {
  const [current] = wanted;
  if (current === undefined) return;
  const show = async (text: string, month?: string) => {
    await pause(DRAWN_MS);
    return answerTo(
      page,
      "wpl020201/v1/doMonthlyShow",
      () => press(page, text),
      month === undefined ? {} : { dspYearMonth: month.replace("-", "") },
    );
  };
  await answerTo(page, "wpl020201/v2/doInit", () => page.goto(STATEMENT, NAV));
  const asked = (await show("前の月")).query["dspYearMonth"];
  const opened = [current, before(current)].find(
    (month) => before(month).replace("-", "") === asked,
  );
  trace.count("opened-with-previous-month", opened && opened !== current ? 1 : 0);
  if (opened === undefined) throw new SbiBankFailure("activity-unavailable");
  const shown = wanted.filter((month) => month <= opened);
  for (const [index, month] of shown.entries())
    yield { month, answer: await show(index === 0 ? "次の月" : "前の月", month) };
  if (opened !== current) throw new SbiBankFailure("activity-unavailable");
}

export async function openSession(
  binding: BrowserRun,
  sign: SignPasskey,
  /** Called with a signature in hand, right before the page can submit it. */
  beforeLogin: () => Promise<void>,
  trace: Trace,
  visit: Visit,
): Promise<MemberSession> {
  const browser = await step(trace, "browser-launch", "browser-unavailable", () =>
    // The signature can take a minute, in which the browser gets no command.
    // Browser Run ends an idle one after 60 seconds.
    puppeteer.launch(binding as unknown as BrowserWorker, { keep_alive: 120_000 }),
  );
  // The tab, once it reached the home page.
  let member: CDPSession | undefined;
  const keepCookies = async () => {
    if (!member) return;
    const cookies = await lastingCookies(member).catch(() => "unread" as const);
    if (cookies !== "unread") trace.count("cookies-kept", cookies.length);
    await visit.keep(cookies);
  };
  const close = () =>
    step(trace, "browser-close", "browser-unavailable", async () => {
      await keepCookies();
      await browser.close();
    });
  // Why no signature was given. The page only sees that none came.
  let refusal: SbiBankFailure | undefined;
  let onRefusal = () => {};
  const refused = new Promise<never>((_, reject) => {
    onRefusal = () => reject(refusal);
  });
  refused.catch(() => {});
  // A signature that comes after the sign-in was given up is not used.
  let waiting = true;
  // None is asked for before the link was pressed, also when the page asks on
  // opening. So a login page that fails has used no signature.
  let onPressed = () => {};
  const pressed = new Promise<void>((resolve) => (onPressed = resolve));
  try {
    const { page, tab, onlyReads } = await step(
      trace,
      "member-tab",
      "browser-unavailable",
      async () => {
        const page = await browser.newPage();
        await page.setViewport({ width: 1365, height: 768, deviceScaleFactor: 1 });
        const { tab, onSignature, onlyReads } = await limitRequests(browser, page, trace);
        if (visit.cookies) await tab.send("Network.setCookies", { cookies: visit.cookies });
        const answer: SignPasskey = async (request) => {
          try {
            await pressed;
            if (!waiting) throw new SbiBankFailure("login-unconfirmed");
            const assertion = await sign(request);
            if (!waiting) throw new SbiBankFailure("login-unconfirmed");
            for (const value of Object.values(assertion)) if (value) trace.secret(value);
            onSignature(assertion.signature);
            await beforeLogin();
            if (!waiting) throw new SbiBankFailure("login-unconfirmed");
            return assertion;
          } catch (error) {
            refusal =
              error instanceof SbiBankFailure ? error : new SbiBankFailure("passkey-unavailable");
            onRefusal();
            throw refusal;
          }
        };
        await installPasskeyBridge(page, ORIGIN, answer, {
          onAnswer: (taken) => trace.count("signature-taken", taken ? 1 : 0),
        });
        return { page, tab, onlyReads };
      },
    );
    page.setDefaultTimeout(NAV.timeout);
    page.on("response", (response) => {
      const url = new URL(response.url());
      const request = response.request();
      // The query can name a month or hold a one-time value.
      if (
        url.hostname.endsWith(".netbk.co.jp") &&
        (request.isNavigationRequest() || ["fetch", "xhr"].includes(request.resourceType()))
      )
        trace.response({
          url: url.origin + url.pathname,
          method: request.method(),
          status: response.status(),
        });
    });
    return {
      async signIn() {
        try {
          await step(trace, "login-page", "login-form-unsupported", async () => {
            // The link is there before the page listens to it. The page is
            // ready once it has made its own offer.
            await answered(page, "login/v1/doAutoFilLogin", async () => {
              const response = await page.goto(LOGIN, NAV);
              if (!response?.ok()) throw new Error("login-page");
            });
            await pause(DRAWN_MS);
            // This answer has what the passkey is to sign.
            await answered(page, "login/v1/doPasskeyLogin", () =>
              press(page, "パスキーでログイン"),
            );
          });
          return await step(trace, "member-login", "login-unconfirmed", async () => {
            onPressed();
            // The signature, which can take a minute, is made within this time too.
            const settled = page
              .waitForFunction(arrival, { timeout: 90_000, polling: 250 })
              .then(async (handle): Promise<unknown> => handle.jsonValue())
              .catch(() => false);
            const reached = await Promise.race([settled, refused]);
            waiting = false;
            if (reached === "home") {
              member = tab;
              return 0;
            }
            // Which check it is decides whether it can be answered at all.
            const drawn = () => pause(DRAWN_MS);
            await drawn();
            const kind = await Promise.race([
              page.evaluate(furtherCheck).catch(() => "unseen"),
              // A page that is busy or shows a dialog of the browser never answers.
              drawn()
                .then(drawn)
                .then(() => "unseen"),
            ]);
            trace.count(`check-${kind}`, 1);
            if (visit.owner && reached === "challenge" && OWNER_CHECKS.includes(kind)) {
              const since = Date.now();
              const passed = await ownerPasses(page, visit.owner);
              trace.count("owner-passed", passed ? 1 : 0);
              if (passed) {
                member = tab;
                await keepCookies();
                return Date.now() - since;
              }
            }
            throw new SbiBankFailure(
              reached === "challenge" ? "verification-required" : "login-unconfirmed",
            );
          });
        } finally {
          waiting = false;
          onPressed();
          onlyReads();
        }
      },
      balance: () =>
        step(trace, "read-balance", "balance-unavailable", () =>
          answerTo(page, "wpl020101A/v1/doInit", () => page.goto(BALANCE, NAV)),
        ),
      async *months(wanted) {
        const months = statements(page, wanted, trace);
        for (;;) {
          const next = await step(trace, "read-month", "activity-unavailable", () => months.next());
          if (next.done) return;
          yield next.value;
        }
      },
      points: () =>
        step(trace, "read-points", "points-unavailable", () =>
          answerTo(page, "wpl021103/v1/doShow", () => page.goto(POINTS, NAV)),
        ),
      close,
    };
  } catch {
    await close();
    throw new SbiBankFailure("browser-unavailable");
  }
}
