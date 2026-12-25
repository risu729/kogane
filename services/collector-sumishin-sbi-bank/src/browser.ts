import puppeteer, { type BrowserWorker, type HTTPResponse, type Page } from "@cloudflare/puppeteer";
import type { createTrace } from "../../../packages/collector-diagnostics/src/trace";
import { SbiBankFailure, type Answer, type Failure, type MemberSession } from "./collection";
import { arrival, control } from "./page";
import { installPasskeyBridge, type SignPasskey } from "./passkey";

const ORIGIN = "https://www.netbk.co.jp";
const PAGES = ORIGIN + "/contents/pages/";
const LOGIN = PAGES + "wpl010101E/i010101CT/DI01010240";
const BALANCE = PAGES + "wpl020101A/i020101CT/DI02010105";
const STATEMENT = PAGES + "wpl020201/i020201CT/DI02020100";
const POINTS = PAGES + "wpl021103/i021103CT/DI02110300?CallerScreen=2";
/** The host the pages load their data from. */
const API = "https://api.www.netbk.co.jp/web/";
const NAV = { waitUntil: "domcontentloaded" as const, timeout: 30_000 };
/** The page is still drawing one month when its answer has arrived. */
const DRAWN_MS = 700;
type Trace = ReturnType<typeof createTrace>;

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
 * Lets one request with the signature leave the browser. A page that loads
 * itself again makes Chromium repeat a form POST, and a script can loop. The
 * address the bank takes the signature at is not recorded, so
 * `guardSingleSubmit`, which needs it, does not fit here.
 */
async function limitSignature(page: Page) {
  const client = await page.createCDPSession();
  let signature: string | undefined;
  let sent = false;
  // A page may write base64 or base64url, and a form escapes both.
  const plain = (text: string) => text.replace(/%2B|\+/giu, "-").replace(/%2F|\//giu, "_");
  client.on("Fetch.requestPaused", ({ requestId, request }) => {
    const carries =
      signature !== undefined && plain(request.url + (request.postData ?? "")).includes(signature);
    const answer =
      carries && sent
        ? client.send("Fetch.failRequest", { requestId, errorReason: "Aborted" })
        : client.send("Fetch.continueRequest", { requestId });
    sent ||= carries;
    // Closing the browser can overtake the answer.
    answer.catch(() => {});
  });
  // A service worker would send requests where this session can't stop them.
  await client.send("Network.enable");
  await client.send("Network.setBypassServiceWorker", { bypass: true });
  await client.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
  return (value: string) => {
    signature = value;
  };
}

/** The answer one of the page's own requests gets while `action` runs. The site
 * asks another host, so a preflight goes to the same address first. */
async function answerTo(
  page: Page,
  path: string,
  action: () => Promise<unknown>,
  query: Record<string, string> = {},
): Promise<Answer> {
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
  return {
    query: Object.fromEntries(new URL(response.url()).searchParams),
    body: await response.json(),
  };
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
 * The page asks for a month only when its own link is pressed. It opens with
 * the current month from another answer, so the first two steps go back and
 * forward once. Months are read one after another; the page fails when two are
 * asked for at the same time.
 */
async function* statements(page: Page, wanted: readonly string[]) {
  const [current] = wanted;
  if (current === undefined) return;
  const show = async (text: string, month: string) => {
    await new Promise((resolve) => setTimeout(resolve, DRAWN_MS));
    return {
      month,
      answer: await answerTo(page, "wpl020201/v1/doMonthlyShow", () => press(page, text), {
        dspYearMonth: month.replace("-", ""),
      }),
    };
  };
  await answerTo(page, "wpl020201/v2/doInit", () => page.goto(STATEMENT, NAV));
  await show("前の月", before(current));
  yield await show("次の月", current);
  for (const month of wanted.slice(1)) yield await show("前の月", month);
}

export async function openSession(
  binding: BrowserRun,
  sign: SignPasskey,
  /** Called with a signature in hand, right before the page can submit it. */
  beforeLogin: () => Promise<void>,
  trace: Trace,
): Promise<MemberSession> {
  const browser = await step(trace, "browser-launch", "browser-unavailable", () =>
    puppeteer.launch(binding as unknown as BrowserWorker),
  );
  const close = () => step(trace, "browser-close", "browser-unavailable", () => browser.close());
  // Why no signature was given. The page only sees that none came.
  let refusal: SbiBankFailure | undefined;
  let onRefusal = () => {};
  const refused = new Promise<never>((_, reject) => {
    onRefusal = () => reject(refusal);
  });
  refused.catch(() => {});
  // A signature that comes after the sign-in was given up is not used.
  let waiting = true;
  try {
    const page = await step(trace, "member-tab", "browser-unavailable", async () => {
      const tab = await browser.newPage();
      await tab.setViewport({ width: 1365, height: 768, deviceScaleFactor: 1 });
      const onSignature = await limitSignature(tab);
      await installPasskeyBridge(tab, ORIGIN, async (request) => {
        try {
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
      });
      return tab;
    });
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
            const response = await page.goto(LOGIN, NAV);
            if (!response?.ok()) throw new Error("login-page");
            await press(page, "パスキーでログイン");
          });
          await step(trace, "member-login", "login-unconfirmed", async () => {
            // The signature is made within this time too.
            const settled = page.waitForFunction(arrival, { timeout: 60_000, polling: 250 });
            settled.catch(() => {});
            const handle = await Promise.race([settled, refused]);
            if ((await handle.jsonValue()) === "challenge")
              throw new SbiBankFailure("verification-required");
          });
        } finally {
          waiting = false;
        }
      },
      balance: () =>
        step(trace, "read-balance", "balance-unavailable", () =>
          answerTo(page, "wpl020101A/v1/doInit", () => page.goto(BALANCE, NAV)),
        ),
      async *months(wanted) {
        const months = statements(page, wanted);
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
