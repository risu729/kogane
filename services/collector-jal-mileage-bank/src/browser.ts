import puppeteer, { type BrowserWorker, type Page } from "@cloudflare/puppeteer";
import type { SignPasskey } from "../../../packages/collection/src/passkey";
import { installPasskeyBridge } from "../../../packages/collection/src/passkey-bridge";
import { signatureFinder } from "../../../packages/collection/src/single-submit";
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

/** The mileage detail page. Signed out, it leads to the sign-in and back. */
const DETAIL = "https://www121.jal.co.jp/JmbWeb/JR/CnfMlg_ja.do";
const LOGIN_API = "https://jallogin.jal.co.jp/account/login";
const LOGIN_ORIGIN = "https://jallogin.jal.co.jp";
const HOSTS = new Set(["jallogin.jal.co.jp", "www121.jal.co.jp"]);
const NAV = { waitUntil: "domcontentloaded" as const, timeout: 30_000 };
const SIGN_IN_TIMEOUT_MS = 90_000;
type Trace = ReturnType<typeof createTrace>;

export interface Credentials {
  /** The JMB number that the page asks for before it asks for the passkey. */
  memberNumber: string;
  /** Rejects with a `JmbFailure` that says why there is no signature. */
  sign: SignPasskey;
  /** Called right before the number is sent, which starts the sign-in at JAL. */
  beforeLogin: () => Promise<void>;
}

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
async function settle(
  page: Page,
  wanted: "login" | "passkey" | "detail",
  other: Failure,
  timeout = NAV.timeout,
) {
  const options = { timeout, polling: 250 };
  const handle = await page.waitForFunction(arrival, options, wanted === "detail");
  const state = await handle.jsonValue();
  if (state === wanted) return;
  if (state === "challenge") throw new JmbFailure("verification-required");
  if (state === "rejected") throw new JmbFailure("login-rejected");
  throw new JmbFailure(other);
}

/**
 * One sign-in sends the login API the JMB number and then the passkey's answer.
 * The page also sends it one request by itself when it opens. A page that
 * reloads itself makes Chromium repeat a form POST, and a script can loop, so
 * one request with the signature may leave, whatever its address, and the login
 * API gets two others before the number and two from the number on, itself
 * included. Anything beyond that is stopped before it leaves the browser. Other requests, such as the site's own checks,
 * pass. `guardSingleSubmit` allows one request per address and does not fit here.
 */
async function limitLogin(page: Page, onRepeat: () => void) {
  const client = await page.createCDPSession();
  const sent = new Map<string, number>();
  let part: "open" | "number" = "open";
  let holds: ((text: string) => boolean) | undefined;
  client.on("Fetch.requestPaused", ({ requestId, request, resourceType }) => {
    const address = request.url.split(/[?#]/u)[0]!;
    const { postData, hasPostData } = request;
    const login = address === LOGIN_API;
    // A body that the browser does not show can hold the signature too.
    const signed = holds && (postData === undefined ? login && hasPostData : holds(postData));
    const kind = signed ? "signature" : login ? part : address;
    const limit = signed ? 1 : login ? 2 : resourceType === "Document" ? 1 : Infinity;
    const count = request.method === "POST" ? (sent.get(kind) ?? 0) + 1 : 0;
    sent.set(kind, Math.max(count, sent.get(kind) ?? 0));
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
  return {
    onNumber: () => {
      part = "number";
    },
    onSignature: (signature: string) => {
      holds = signatureFinder(signature);
    },
  };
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

/** Sends the JMB number. The page then asks for the passkey by itself. */
async function submitNumber(page: Page, memberNumber: string, beforeLogin: () => Promise<void>) {
  const check = async (phase: Parameters<typeof passkeyForm>[0]) => {
    if (!(await page.evaluate(passkeyForm, phase))) throw new JmbFailure("login-form-unsupported");
  };
  await check("empty");
  await page.type("#LB_input-jmbnumber", memberNumber);
  await check("filled");
  await beforeLogin();
  await check("submit");
}

export async function openSession(
  binding: BrowserRun,
  { memberNumber: entered, sign, beforeLogin }: Credentials,
  trace: Trace,
  /** The provider's own answer codes, such as `CO-SC0001`, in order. */
  onAnswer: (code: string) => void = () => {},
): Promise<MemberSession> {
  // A password manager can save the number as it is printed on the card.
  const memberNumber = entered.replace(/[ -]/gu, "");
  // Another kind of ID would be a wrong sign-in.
  if (!/^(?:\d{7}|\d{9})$/u.test(memberNumber)) throw new JmbFailure("login-unsupported");
  trace.secret(entered);
  trace.secret(memberNumber);
  const browser = await step(trace, "browser-launch", "browser-unavailable", () =>
    // The wait for the signature sends the browser no command, and a session
    // without one ends after 60 seconds by default.
    puppeteer.launch(binding as unknown as BrowserWorker, { keep_alive: 120_000 }),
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
  // Why no signature was given. The page only sees that none came.
  let onRefusal: (reason: JmbFailure) => void = () => {};
  const refused = new Promise<never>((_, reject) => (onRefusal = reject));
  refused.catch(() => {});
  // Signed is only what the page asks between the recorded sending of the number
  // and the end of the sign-in.
  let phase: "form" | "sent" | "signing" | "signed" | "over" = "form";
  let early = false;
  const proceed = (expected: typeof phase) => {
    if (phase !== expected || stopped) throw new JmbFailure("login-unconfirmed");
  };
  let limits: Awaited<ReturnType<typeof limitLogin>>;
  const answer: SignPasskey = async (request) => {
    early ||= phase === "form";
    try {
      proceed("sent");
      phase = "signing";
      const assertion = await sign(request);
      proceed("signing");
      phase = "signed";
      limits.onSignature(assertion.signature);
      return assertion;
    } catch (error) {
      const reason = error instanceof JmbFailure ? error : new JmbFailure("login-unconfirmed");
      onRefusal(reason);
      throw reason;
    }
  };
  try {
    const page = await step(trace, "member-tab", "browser-unavailable", async () => {
      const tab = await browser.newPage();
      await tab.setViewport({ width: 1365, height: 768, deviceScaleFactor: 1 });
      await installPasskeyBridge(tab, LOGIN_ORIGIN, answer);
      limits = await limitLogin(tab, onRepeat);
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
        try {
          await step(trace, "member-login", "login-unconfirmed", () =>
            submitNumber(page, memberNumber, async () => {
              await beforeLogin();
              // The passkey can be asked for once only, so an early request ends it.
              if (stopped || early) throw new JmbFailure("login-form-unsupported");
              phase = "sent";
              limits.onNumber();
            }),
          );
          await step(trace, "login-return", "login-unconfirmed", () =>
            Promise.race([
              refused,
              // The signature is made within this time too.
              settle(page, "detail", "login-unconfirmed", SIGN_IN_TIMEOUT_MS),
              repeated,
            ]).catch((error: unknown) => {
              // The page gave up before it had a signature. That is no refusal by JAL.
              const gaveUp = error instanceof JmbFailure && error.code === "login-rejected";
              throw gaveUp && phase === "signing" ? new JmbFailure("login-unconfirmed") : error;
            }),
          );
        } finally {
          phase = "over";
        }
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
