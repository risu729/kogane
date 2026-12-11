import puppeteer, { type BrowserWorker, type Page } from "@cloudflare/puppeteer";
import type { Protocol } from "devtools-protocol";
import { withDiagnosticShape } from "../../../packages/collector-diagnostics/src/index";
import { readPageContext } from "../../../packages/collector-diagnostics/src/trace";
import {
  type AssertionResult,
  assertionResultClass,
  jreIdOrigin,
  loginReturnShape,
  mobileSuicaOrigin,
  TermsAgreementRequiredError,
} from "./login-return";
import type { SessionEnvelope } from "./types";
import type { StoredJreCredential } from "./webauthn";

/**
 * Runs one named part of the login and reports how it ended, so a failure
 * says which wait stopped (`collector-diagnostic` with that stage).
 */
export type BootstrapStep = <T>(stage: string, operation: () => Promise<T>) => Promise<T>;

const unobserved: BootstrapStep = (_stage, operation) => operation();

/**
 * The `collector-trace` emitter's browser side (ADR 0135): named waits with
 * the page they ended on, failed requests, main-frame navigations, and
 * values that must never appear in a line.
 */
export interface BootstrapTrace {
  op<T>(
    name: string,
    task: () => Promise<T>,
    options?: {
      kind?: "op" | "wait";
      timeoutMs?: number;
      page?: () => Promise<{ url?: string; title?: string } | undefined>;
    },
  ): Promise<T>;
  requestFailed(url: unknown, errorText: unknown): void;
  page(context: { url?: string; title?: string }): void;
  secret(value: unknown): void;
}

const untraced: BootstrapTrace = {
  op: (_name, task) => task(),
  requestFailed: () => {},
  page: () => {},
  secret: () => {},
};

/**
 * Each step is also a traced wait whose failed line says where the page was
 * (its host, path and title, redacted).
 */
export function tracedStep(
  outerStep: BootstrapStep,
  trace: BootstrapTrace,
  current: { readonly page?: Pick<Page, "url" | "title"> },
): BootstrapStep {
  return (stage, operation) =>
    outerStep(stage, () =>
      trace.op(stage, operation, { kind: "wait", page: () => readPageContext(current.page) }),
    );
}

export async function bootstrapMobileSuicaSessionWithBrowser(
  browserBinding: BrowserRun,
  credential: StoredJreCredential,
  outerStep: BootstrapStep = unobserved,
  trace: BootstrapTrace = untraced,
  /** Records the login just before the passkey login is submitted (ADR 0140); never throws. */
  beforeLogin: () => Promise<void> = async () => {},
): Promise<SessionEnvelope> {
  const browserWorker: BrowserWorker = {
    fetch: browserBinding.fetch.bind(browserBinding) as typeof fetch,
  };
  // The forms the passkey takes on its way to the browser are secrets too.
  const passkey = virtualCredential(credential);
  for (const value of [passkey.credentialId, passkey.privateKey, passkey.userHandle])
    trace.secret(value);
  const current: { page?: Page } = {};
  const step = tracedStep(outerStep, trace, current);
  const browser = await step("browser-launch", () => puppeteer.launch(browserWorker));
  try {
    const page = await step("login-page-open", () =>
      openJreLoginPage(browser, credential, (opened) => {
        current.page = opened;
        observePage(opened, trace);
      }),
    );
    await performPasskeyLogin(page, credential, step, beforeLogin);
    await step("history-page-open", async () => {
      await clickMobileSuicaHistoryApplication(page);
      await submitMobileSuicaForm(page, "/iq/ir/SuicaDisp.aspx");
      await page.waitForSelector('input[name="baseVariable"]', { timeout: 20_000 });
    });
    const baseVariable = await page.$eval(
      'input[name="baseVariable"]',
      (input) => (input as HTMLInputElement).value,
    );
    if (!baseVariable) throw new Error("Mobile Suica history page had no form state");
    const historyUrl = new URL("/iq/ir/SuicaDisp.aspx", mobileSuicaOrigin).toString();
    const cookies = await page.cookies(historyUrl);
    for (const cookie of cookies) trace.secret(cookie.value);
    trace.secret(baseVariable);
    const cookieHeader = cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
    const userAgent = await page.evaluate(() => navigator.userAgent);
    return {
      capturedAt: new Date().toISOString(),
      cookieHeader,
      formBody: new URLSearchParams({ baseVariable }).toString(),
      userAgent,
    };
  } finally {
    await browser.close();
  }
}

/**
 * Writes a line for each failed request and each main-frame navigation. A
 * listener never throws into the page; dialogs stay with the login's own
 * counter.
 */
export function observePage(
  page: Pick<Page, "on" | "mainFrame">,
  trace: Pick<BootstrapTrace, "requestFailed" | "page">,
): void {
  page.on("requestfailed", (request) => {
    try {
      const errorText = request.failure()?.errorText;
      // A navigation cancels the old page's pending loads; that is no failure.
      if (errorText !== "net::ERR_ABORTED") trace.requestFailed(request.url(), errorText);
    } catch {
      /* Observability must not change the login. */
    }
  });
  page.on("framenavigated", (frame) => {
    try {
      if (frame === page.mainFrame()) trace.page({ url: frame.url() });
    } catch {
      /* Observability must not change the login. */
    }
  });
}

async function performPasskeyLogin(
  page: Page,
  credential: StoredJreCredential,
  step: BootstrapStep,
  beforeLogin: () => Promise<void>,
): Promise<void> {
  const challengeResponsePromise = page.waitForResponse(
    (response) =>
      isJreLoginResponse(
        response.url(),
        response.request().method(),
        response.request().postData(),
        false,
      ),
    { timeout: 30_000 },
  );
  const assertionResponsePromise = page.waitForResponse(
    (response) =>
      isJreLoginResponse(
        response.url(),
        response.request().method(),
        response.request().postData(),
        true,
      ),
    { timeout: 45_000 },
  );
  // Both waits start before the clicks; a step that stops first leaves them
  // pending, so their rejection is handled here and not reported twice. Their
  // timers run from here, so the passkey-challenge and passkey-assertion steps'
  // durationMs is shorter than the wait's timeout when one of them times out.
  challengeResponsePromise.catch(() => undefined);
  assertionResponsePromise.catch(() => undefined);
  // An alert or confirm left open stops the page's own scripts, so the login
  // never returns; only their number is kept for the login-return line.
  let dialogs = 0;
  page.on("dialog", () => {
    dialogs += 1;
  });
  let assertionResult: AssertionResult = "not-awaited";
  await step("passkey-form", async () => {
    const switched = await clickButton(page, "パスキーでログインする");
    if (!switched) throw new Error("JRE ID passkey screen switch was not available");
    await page.waitForFunction(() => document.title.includes("パスキーでログイン"), {
      timeout: 10_000,
    });
    await page.waitForSelector('input[name="id"]', { visible: true, timeout: 10_000 });
    await page.type('input[name="id"]', credential.username, { delay: 20 });
    // This click starts the challenge and the assertion the page posts itself.
    await beforeLogin();
    if (!(await clickButton(page, "パスキーでログインする"))) {
      throw new Error("JRE ID passkey submit button was not available");
    }
  });
  await step("passkey-challenge", async () => {
    const challengeResultCode = await responseResultCode(await challengeResponsePromise);
    if (
      challengeResultCode !== "unavailable" &&
      challengeResultCode !== "CO-SC0001" &&
      challengeResultCode !== "CO-SC0002"
    ) {
      throw new Error(`JRE ID passkey challenge failed; resultCode=${challengeResultCode}`);
    }
  });
  await step("passkey-assertion", async () => {
    const response = await assertionResponsePromise;
    // The body is read only for the diagnostic, so it may not hold the login.
    const resultCode = await Promise.race([
      responseResultCode(response),
      new Promise<string>((resolve) => setTimeout(() => resolve("unavailable"), 5_000)),
    ]);
    assertionResult = assertionResultClass(resultCode);
  });
  await step("login-return", async () => {
    let landed: unknown;
    try {
      // JRE ID shows its revised terms on the login page after a successful
      // assertion and waits there until the account agrees (2026-12-10).
      landed = await (
        await page.waitForFunction(
          (origin, termsTitle) =>
            location.origin === origin
              ? "returned"
              : document.title.includes(termsTitle)
                ? "terms"
                : false,
          { timeout: 45_000 },
          mobileSuicaOrigin,
          JRE_TERMS_TITLE,
        )
      ).jsonValue();
    } catch (error) {
      throw withDiagnosticShape(error, await loginReturnShape(page, assertionResult, dialogs));
    }
    if (landed === "terms") throw new TermsAgreementRequiredError();
  });
  await page.waitForNetworkIdle({ idleTime: 500, timeout: 10_000 }).catch(() => undefined);
}

/** The title JRE ID's terms page carries ("サービス利用規約 | JRE ID"). */
const JRE_TERMS_TITLE = "サービス利用規約";

async function clickButton(page: Page, text: string): Promise<boolean> {
  return page.evaluate((expected) => {
    const button = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (candidate) => candidate.textContent?.replace(/\s+/gu, "") === expected.replace(/\s+/gu, ""),
    );
    if (button && !button.disabled) button.click();
    return Boolean(button && !button.disabled);
  }, text);
}

async function mobileSuicaUrlFromPage(page: Page, pathname: string): Promise<string> {
  const value = await page.evaluate((expectedPath) => {
    const html = document.documentElement.outerHTML;
    const escapedPath = expectedPath.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const match = new RegExp(
      `(?:https:\\/\\/www\\.mobilesuica\\.com)?${escapedPath}[^'"<>\\s)]*`,
      "u",
    ).exec(html)?.[0];
    return match?.replaceAll("&amp;", "&");
  }, pathname);
  if (!value) {
    const summary = await page.evaluate(() => ({
      pathname: location.pathname,
      title: document.title.replace(/\s+/gu, " ").trim().slice(0, 100),
      internalPaths: [
        ...new Set(
          [...document.querySelectorAll<HTMLAnchorElement>("a[href]")]
            .map((link) => {
              try {
                const url = new URL(link.href, location.href);
                return url.origin === location.origin ? url.pathname : undefined;
              } catch {
                return undefined;
              }
            })
            .filter((entry): entry is string => Boolean(entry)),
        ),
      ]
        .sort()
        .slice(0, 30),
    }));
    throw new Error(
      `Mobile Suica page did not contain ${pathname}; ` +
        `current=${summary.pathname}; title=${summary.title}; paths=${summary.internalPaths.join("|")}`,
    );
  }
  const url = new URL(value, mobileSuicaOrigin);
  if (url.origin !== mobileSuicaOrigin || url.pathname !== pathname) {
    throw new Error("Mobile Suica page returned an unexpected internal URL");
  }
  return url.toString();
}

async function submitMobileSuicaForm(page: Page, pathname: string): Promise<void> {
  const navigation = page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 30_000 });
  const submitted = await page.evaluate((expectedPath) => {
    const form = [...document.forms].find((candidate) => {
      try {
        return new URL(candidate.action, location.href).pathname === expectedPath;
      } catch {
        return false;
      }
    });
    form?.submit();
    return Boolean(form);
  }, pathname);
  if (!submitted) {
    await navigation.catch(() => undefined);
    await mobileSuicaUrlFromPage(page, pathname);
    throw new Error(`Mobile Suica page did not have a form for ${pathname}`);
  }
  await navigation;
  const current = new URL(page.url());
  if (current.origin !== mobileSuicaOrigin || current.pathname !== pathname) {
    throw new Error(`Mobile Suica form for ${pathname} reached ${current.pathname}`);
  }
  await page.waitForNetworkIdle({ idleTime: 500, timeout: 10_000 }).catch(() => undefined);
}

async function clickMobileSuicaHistoryApplication(page: Page): Promise<void> {
  const navigation = page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 30_000 });
  const clicked = await page.evaluate(() => {
    const link = [...document.querySelectorAll<HTMLAnchorElement>("a[href]")].find((candidate) => {
      const source = candidate.getAttribute("href") ?? "";
      return (
        source.includes("/ka/lg/SuicaChangeTransfer.aspx") &&
        source.includes("LoginTransferId=SFRIQIRPC22") &&
        source.includes("returnId=SFRCMMEPC03")
      );
    });
    link?.click();
    return Boolean(link);
  });
  if (!clicked) {
    await navigation.catch(() => undefined);
    throw new Error("Mobile Suica member menu had no SF history application link");
  }
  await navigation;
  const current = new URL(page.url());
  if (
    current.origin !== mobileSuicaOrigin ||
    current.pathname !== "/ka/lg/SuicaChangeTransfer.aspx"
  ) {
    throw new Error(`Mobile Suica SF history application reached ${current.pathname}`);
  }
  await page.waitForNetworkIdle({ idleTime: 500, timeout: 10_000 }).catch(() => undefined);
}

async function openJreLoginPage(
  browser: Awaited<ReturnType<typeof puppeteer.launch>>,
  credential: StoredJreCredential,
  onPage: (page: Page) => void = () => {},
): Promise<Page> {
  const page = await browser.newPage();
  onPage(page);
  await installVirtualAuthenticator(page, credential);
  await page.setViewport({ width: 1365, height: 768, deviceScaleFactor: 1 });
  await page.setExtraHTTPHeaders({ "Accept-Language": "ja-JP,ja;q=0.9,en;q=0.8" });
  await page.goto(`${mobileSuicaOrigin}/`, { waitUntil: "domcontentloaded", timeout: 30_000 });
  const jreHref = await page.evaluate(() => {
    const links = [...document.querySelectorAll<HTMLAnchorElement>("a[href]")];
    const link = links.find((candidate) => {
      const source = `${candidate.getAttribute("href") ?? ""} ${candidate.getAttribute("onclick") ?? ""}`;
      return (
        source.includes("/ka/lg/RequestIdpAuthentication.aspx") &&
        source.includes("returnId=SFRKALGPC02")
      );
    });
    const source = `${link?.getAttribute("href") ?? ""} ${link?.getAttribute("onclick") ?? ""}`;
    return /https:\/\/www\.mobilesuica\.com\/ka\/lg\/RequestIdpAuthentication\.aspx\?[^'"\s)]+/u
      .exec(source)?.[0]
      ?.replaceAll("&amp;", "&");
  });
  if (!jreHref) throw new Error("Mobile Suica home page had no JRE ID authentication link");
  const startUrl = new URL(jreHref);
  if (
    startUrl.origin !== mobileSuicaOrigin ||
    startUrl.pathname !== "/ka/lg/RequestIdpAuthentication.aspx" ||
    startUrl.searchParams.get("returnId") !== "SFRKALGPC02" ||
    !startUrl.searchParams.get("pguid")
  ) {
    throw new Error("Mobile Suica home page had an invalid JRE ID authentication link");
  }
  await page.goto(startUrl.toString(), { waitUntil: "domcontentloaded", timeout: 30_000 });
  await page.waitForFunction(
    (origin) => location.origin === origin && location.pathname === "/idcs/contents/login",
    { timeout: 30_000 },
    jreIdOrigin,
  );
  await page.waitForSelector("input, button", { timeout: 20_000 });
  await page.waitForNetworkIdle({ idleTime: 500, timeout: 10_000 }).catch(() => undefined);
  return page;
}

async function installVirtualAuthenticator(
  page: Page,
  credential: StoredJreCredential,
): Promise<void> {
  const client = await page.createCDPSession();
  await client.send("WebAuthn.enable", { enableUI: false });
  const authenticator = await client.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      ctap2Version: "ctap2_1",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      automaticPresenceSimulation: true,
      isUserVerified: true,
      defaultBackupEligibility: true,
      defaultBackupState: true,
    },
  });
  await client.send("WebAuthn.addCredential", {
    authenticatorId: authenticator.authenticatorId,
    credential: virtualCredential(credential),
  });
}

function virtualCredential(credential: StoredJreCredential): Protocol.WebAuthn.Credential {
  return {
    credentialId: toBase64(credentialIdBytes(credential.credentialId)),
    isResidentCredential: true,
    rpId: credential.rpId,
    privateKey: toBase64(Buffer.from(credential.privateKeyPkcs8Base64Url, "base64url")),
    userHandle: toBase64(Buffer.from(credential.userHandle.replace(/=+$/u, ""), "base64url")),
    signCount: credential.counter,
    backupEligibility: true,
    backupState: true,
  };
}

function credentialIdBytes(value: string): Buffer {
  if (value.startsWith("b64.")) return Buffer.from(value.slice(4), "base64url");
  const hex = value.replaceAll("-", "");
  return /^[0-9a-f]{32}$/iu.test(hex) ? Buffer.from(hex, "hex") : Buffer.from(value, "base64url");
}

function toBase64(value: Uint8Array): string {
  return Buffer.from(value).toString("base64");
}

function isJreLoginResponse(
  url: string,
  method: string,
  postData: string | undefined,
  assertion: boolean,
): boolean {
  if (url !== `${jreIdOrigin}/idcs/account/login` || method !== "POST") return false;
  const hasAssertion = postData?.includes("Fs2AuthenticationResponse") ?? false;
  return assertion === hasAssertion;
}

async function responseResultCode(response: { json(): Promise<unknown> }): Promise<string> {
  let value: unknown;
  try {
    value = await response.json();
  } catch {
    return "unavailable";
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "missing";
  const resultCode = Reflect.get(value, "resultCode");
  return typeof resultCode === "string" ? resultCode : "missing";
}
