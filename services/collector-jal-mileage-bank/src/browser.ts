import puppeteer, { type BrowserWorker, type Page } from "@cloudflare/puppeteer";
import type { createTrace } from "../../../packages/collector-diagnostics/src/trace";
import { JmbFailure, type Failure, type MemberSession } from "./collection";
import {
  arrival,
  choosePasskey,
  chooseWholePeriod,
  passkeyForm,
  readActivity,
  readDetail,
} from "./page";
import { installPasskey, type Passkey } from "./passkey";

/** The mileage detail page. Signed out, it leads to the sign-in and back. */
const DETAIL = "https://www121.jal.co.jp/JmbWeb/JR/CnfMlg_ja.do";
const LOGIN_API = "https://jallogin.jal.co.jp/account/login";
const HOSTS = new Set(["jallogin.jal.co.jp", "www121.jal.co.jp"]);
const NAV = { waitUntil: "domcontentloaded" as const, timeout: 30_000 };
type Trace = ReturnType<typeof createTrace>;

/** Page and browser exceptions can carry provider text. Replace them with a
 * closed code before they reach the trace. */
function step<T>(trace: Trace, name: string, code: Failure, task: () => Promise<T>) {
  return trace.op(name, async () => {
    try {
      return await task();
    } catch (error) {
      throw error instanceof JmbFailure ? error : new JmbFailure(code);
    }
  });
}

/** Waits for the next settled page; anything but the wanted one is a failure. */
async function settle(page: Page, wanted: "login" | "passkey" | "detail", other: Failure) {
  const options = { timeout: NAV.timeout, polling: 250 };
  const handle = await page.waitForFunction(arrival, options, wanted === "detail");
  const state = await handle.jsonValue();
  if (state === wanted) return;
  if (state === "challenge") throw new JmbFailure("verification-required");
  if (state === "rejected") throw new JmbFailure("login-rejected");
  throw new JmbFailure(other);
}

/**
 * One sign-in sends the login API two requests: the JMB number and the
 * passkey's answer. A page that reloads itself makes Chromium repeat a form
 * POST, and a script can loop, so anything beyond that is stopped before it
 * leaves the browser. Other requests, such as the site's own checks, pass.
 * `guardSingleSubmit` allows one request per address and does not fit here.
 */
async function limitLogin(page: Page, onRepeat: () => void) {
  const client = await page.createCDPSession();
  const sent = new Map<string, number>();
  client.on("Fetch.requestPaused", ({ requestId, request, resourceType }) => {
    const address = request.url.split(/[?#]/u)[0]!;
    const limit = address === LOGIN_API ? 2 : resourceType === "Document" ? 1 : Infinity;
    const count = request.method === "POST" ? (sent.get(address) ?? 0) + 1 : 0;
    sent.set(address, Math.max(count, sent.get(address) ?? 0));
    const answer =
      count > limit
        ? client.send("Fetch.failRequest", { requestId, errorReason: "Aborted" })
        : client.send("Fetch.continueRequest", { requestId });
    // Closing the browser can overtake the answer.
    answer.catch(() => {});
    if (count > limit) onRepeat();
  });
  const patterns = [...HOSTS].map((host) => ({ urlPattern: `https://${host}/*` }));
  // A service worker would send requests where this session can't stop them.
  await client.send("Network.enable");
  await client.send("Network.setBypassServiceWorker", { bypass: true });
  await client.send("Fetch.enable", { patterns });
}

async function openForm(page: Page) {
  const response = await page.goto(DETAIL, NAV);
  if (!response?.ok()) throw new JmbFailure("login-form-unsupported");
  await settle(page, "login", "login-form-unsupported");
  if (!(await page.evaluate(choosePasskey))) throw new JmbFailure("login-form-unsupported");
  await settle(page, "passkey", "login-form-unsupported");
}

/** The page sends its form through the sign-in host and comes back signed in. */
async function openWholePeriod(page: Page) {
  await Promise.all([
    page.waitForNavigation(NAV),
    page.evaluate(chooseWholePeriod).then((chosen) => {
      if (!chosen) throw new JmbFailure("activity-unsupported");
    }),
  ]);
  await settle(page, "detail", "activity-unavailable");
}

async function submitPasskey(
  page: Page,
  passkey: Passkey,
  beforeLogin: () => Promise<void>,
  repeatStopped: () => boolean,
) {
  const unrepeated = () => {
    if (repeatStopped()) throw new JmbFailure("login-form-unsupported");
  };
  const check = async (phase: Parameters<typeof passkeyForm>[0]) => {
    if (!(await page.evaluate(passkeyForm, phase))) throw new JmbFailure("login-form-unsupported");
  };
  await check("empty");
  await page.type("#LB_input-jmbnumber", passkey.memberNumber);
  await check("filled");
  unrepeated();
  await beforeLogin();
  unrepeated();
  await check("submit");
}

export async function openSession(
  binding: BrowserRun,
  passkey: Passkey,
  beforeLogin: () => Promise<void>,
  trace: Trace,
  /** The provider's own answer codes, such as `CO-SC0001`, in order. */
  onAnswer: (code: string) => void = () => {},
): Promise<MemberSession> {
  const { credentialId, privateKey, userHandle } = passkey.credential;
  for (const value of [passkey.memberNumber, credentialId, privateKey, userHandle])
    trace.secret(value);
  const browser = await step(trace, "browser-launch", "browser-unavailable", () =>
    puppeteer.launch(binding as unknown as BrowserWorker),
  );
  const close = () => step(trace, "browser-close", "browser-unavailable", () => browser.close());
  let stopped = false;
  let onRepeat = () => {};
  const repeated = new Promise<never>((_, reject) => {
    onRepeat = () => {
      stopped = true;
      onAnswer("repeat-stopped");
      // The step it interrupts gives the reason.
      reject(new Error("repeat-stopped"));
    };
  });
  repeated.catch(() => {});
  try {
    const page = await step(trace, "member-tab", "browser-unavailable", async () => {
      const tab = await browser.newPage();
      await tab.setViewport({ width: 1365, height: 768, deviceScaleFactor: 1 });
      await installPasskey(tab, passkey);
      await limitLogin(tab, onRepeat);
      return tab;
    });
    page.setDefaultTimeout(NAV.timeout);
    page.on("response", (response) => {
      const url = new URL(response.url());
      const address = url.origin + url.pathname;
      const request = response.request();
      if (!HOSTS.has(url.hostname)) return;
      // The query of an authorization hop holds a one-time code.
      if (request.isNavigationRequest() || address === LOGIN_API)
        trace.response({ url: address, method: request.method(), status: response.status() });
      if (address !== LOGIN_API) return;
      response.json().then(
        (body: unknown) => {
          const code = (body as { resultCode?: unknown } | null)?.resultCode;
          onAnswer(
            typeof code === "string" && /^[A-Z]{2}-[A-Z]{2}\d{4}$/u.test(code) ? code : "unknown",
          );
        },
        () => onAnswer("unreadable"),
      );
    });
    return {
      async signIn() {
        await step(trace, "login-page", "login-form-unsupported", () =>
          Promise.race([openForm(page), repeated]),
        );
        await step(trace, "member-login", "login-unconfirmed", () =>
          submitPasskey(page, passkey, beforeLogin, () => stopped),
        );
        await step(trace, "login-return", "login-unconfirmed", () =>
          Promise.race([settle(page, "detail", "login-unconfirmed"), repeated]),
        );
      },
      read: () => step(trace, "read-detail", "detail-unsupported", () => page.evaluate(readDetail)),
      async readActivity(whole) {
        if (whole)
          await step(trace, "whole-period", "activity-unavailable", () =>
            Promise.race([openWholePeriod(page), repeated]),
          );
        return step(trace, "read-activity", "activity-unsupported", () =>
          page.evaluate(readActivity),
        );
      },
      close,
    };
  } catch {
    await close();
    throw new JmbFailure("browser-unavailable");
  }
}
