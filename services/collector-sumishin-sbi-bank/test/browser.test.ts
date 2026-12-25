// Drives the real browser module against synthetic pages in an offline
// Chromium. Only the Browser Run launch and two Puppeteer names differ.
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { chromium, type Response } from "playwright";
import { createTrace } from "../../../packages/collector-diagnostics/src/trace";
import { traceText } from "../../../packages/collector-diagnostics/test/trace-text";
import {
  captureBalance,
  captureMonth,
  capturePoints,
  SbiBankFailure,
  type MemberSession,
} from "../src/collection";
import type { Assertion, PasskeyRequest, SignPasskey } from "../src/passkey";
import {
  apiHost,
  balanceAnswer,
  CUSTOMER_NUMBER,
  dataPage,
  homePath,
  LOGIN_PAGE,
  monthAnswer,
  pointsAnswer,
  STATEMENT_PAGE,
} from "./bank";

const PAGES = "https://www.netbk.co.jp/contents/pages/";
const LOGIN = PAGES + "wpl010101E/i010101CT/DI01010240";
const STATEMENT = PAGES + "wpl020201/i020201CT/DI02020100";
const chrome = await chromium.launch({
  executablePath: process.env["CHROMIUM_PATH"] ?? chromium.executablePath(),
});
afterAll(() => chrome.close());

let pages: Record<string, string> = {};
let api: Record<string, (url: URL) => unknown> = {};
let submitted: string[][] = [];
let asked: PasskeyRequest[] = [];
let closed = 0;
let tabFails = false;
const lines: string[] = [];

await mock.module("@cloudflare/puppeteer", () => ({
  default: {
    launch: async () => {
      const context = await chrome.newContext({ serviceWorkers: "block", offline: true });
      await context.route("**/*", async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        const address = url.origin + url.pathname;
        if (!address.startsWith(apiHost)) {
          const html = pages[address];
          return route.fulfill({
            status: html === undefined ? 404 : 200,
            contentType: "text/html; charset=utf-8",
            body: "<!doctype html>" + (html ?? ""),
          });
        }
        const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "*" };
        const path = address.slice(apiHost.length);
        if (path === "login") submitted.push(JSON.parse(request.postData()!));
        const json = api[path]?.(url);
        return route.fulfill({ status: json === undefined ? 403 : 200, headers, json: json ?? {} });
      });
      return {
        newPage: async () => {
          if (tabFails) throw new Error("synthetic");
          const page = await context.newPage();
          const waitForFunction = page.waitForFunction.bind(page);
          const evaluate = page.evaluate.bind(page);
          const waitForResponse = page.waitForResponse.bind(page);
          return Object.assign(page, {
            createCDPSession: () => context.newCDPSession(page),
            setViewport: (size: { width: number; height: number }) => page.setViewportSize(size),
            // Puppeteer reports the preflight too. Playwright does not.
            waitForResponse: (wanted: (response: Response) => boolean, options: object) =>
              waitForResponse((response) => {
                const request = () => ({ method: () => "OPTIONS" });
                const preflight = { url: () => response.url(), request } as unknown as Response;
                expect(wanted(preflight)).toBe(false);
                return wanted(response);
              }, options),
            evaluateOnNewDocument: (task: Function, ...values: unknown[]) =>
              page.addInitScript(`(${task.toString()})(...${JSON.stringify(values)})`),
            // Playwright passes one argument to a page function, Puppeteer all of them.
            evaluate: (task: Function, ...values: unknown[]) =>
              evaluate(`(${task.toString()})(...${JSON.stringify(values)})`),
            waitForFunction: (task: Function, options: object, ...values: unknown[]) =>
              waitForFunction(`(${task.toString()})(...${JSON.stringify(values)})`, null, options),
          });
        },
        close: async () => {
          closed++;
          await context.close();
        },
      };
    },
  },
}));
const { openSession } = await import("../src/browser");

beforeEach(() => {
  submitted = [];
  asked = [];
  closed = 0;
  tabFails = false;
  lines.length = 0;
  pages = {
    [LOGIN]: LOGIN_PAGE,
    [PAGES + homePath.slice("/contents/pages/".length).split("?")[0]!]: "<h1>ホーム</h1>",
    [PAGES + "wpl020101A/i020101CT/DI02010105"]: dataPage("wpl020101A/v1/doInit"),
    [STATEMENT]: STATEMENT_PAGE,
    [PAGES + "wpl021103/i021103CT/DI02110300"]: dataPage("wpl021103/v1/doShow", "POST"),
  };
  api = {
    login: () => ({ next: homePath }),
    "wpl020101A/v1/doInit": balanceAnswer,
    "wpl020201/v2/doInit": () => ({ params: {} }),
    "wpl020201/v1/doMonthlyShow": (url) => monthAnswer(url.searchParams.get("dspYearMonth")!),
    "wpl021103/v1/doShow": pointsAnswer,
  };
});

const text = (value: string) => Buffer.from(value).toString("base64url");
const signature: Assertion = {
  credentialId: text("synthetic-id"),
  clientDataJSON: text("synthetic-client-data"),
  authenticatorData: text("synthetic-authenticator"),
  signature: text("synthetic-signature"),
  userHandle: text("synthetic-user"),
};
const signs = async (request: PasskeyRequest) => {
  asked.push(request);
  return signature;
};

const open = (sign: SignPasskey = signs, beforeLogin = async () => {}) =>
  openSession(
    {} as BrowserRun,
    sign,
    beforeLogin,
    createTrace("sumishin-sbi-bank", "synthetic", {
      sink: { log: (line) => void lines.push(line), warn: (line) => void lines.push(line) },
    }),
  );
const code = (task: Promise<unknown>) =>
  task.then(
    () => "completed",
    (error: SbiBankFailure) => error.code,
  );
const readMonths = async (session: MemberSession, wanted: string[]) => {
  const months = [];
  for await (const { month, answer } of session.months(wanted))
    months.push([month, captureMonth(answer, month)] as const);
  return months;
};

test("one passkey sign-in reads the three pages through their own requests", async () => {
  let recorded = 0;
  const session = await open(signs, async () => {
    expect(submitted).toEqual([]);
    recorded++;
  });
  await session.signIn();
  expect(recorded).toBe(1);
  expect(asked).toEqual([
    {
      origin: "https://www.netbk.co.jp",
      request: {
        challenge: Buffer.alloc(32, 7).toString("base64url"),
        rpId: "netbk.co.jp",
        allowCredentials: [],
        userVerification: "required",
      },
    },
  ]);
  expect(submitted).toEqual([
    [
      signature.credentialId,
      "public-key",
      "synthetic-client-data",
      "synthetic-authenticator",
      "synthetic-signature",
      "synthetic-user",
    ],
  ]);
  const balance = captureBalance(await session.balance());
  const months = await readMonths(session, ["2096-02", "2096-01", "2095-12"]);
  const points = capturePoints(await session.points());
  await session.close();
  expect(closed).toBe(1);
  expect(balance.unread).toEqual([]);
  expect(months.map(([month]) => month)).toEqual(["2096-02", "2096-01", "2095-12"]);
  expect(JSON.parse(points)).toEqual({
    schema: "sumishin-sbi-bank-points-v1",
    params: { totalPoint: "77", detail: [{ kept: "1" }] },
  });
  expect([balance.body, ...months.map(([, body]) => body), points].join()).not.toContain(
    CUSTOMER_NUMBER,
  );
  const log = traceText(lines);
  expect(log).toContain("doMonthlyShow");
  expect(log).not.toMatch(/2096|2095|synthetic-|12,?300|架空|9900000001|c3ludGhldGlj/u);
}, 30_000);

test("a failed signature submits nothing and keeps its own reason", async () => {
  for (const [error, reason] of [
    [new SbiBankFailure("run-deadline"), "run-deadline"],
    [new Error("private"), "passkey-unavailable"],
  ] as const) {
    const session = await open(async () => {
      throw error;
    });
    expect(await code(session.signIn())).toBe(reason);
    await session.close();
  }
  expect(submitted).toEqual([]);
  expect(traceText(lines)).not.toContain("private");
}, 20_000);

test("a page that asks again gets no second signature", async () => {
  api["login"] = () => ({ next: "/contents/pages/wpl010101E/i010101CT/DI01010240?again" });
  pages[LOGIN] = LOGIN_PAGE.replace(
    "</script>",
    'if (location.search) { document.querySelector("#passkey").click(); setTimeout(() => { location.href = "' +
      homePath +
      '"; }, 500); }</script>',
  );
  const session = await open();
  await session.signIn();
  expect(asked).toHaveLength(1);
  expect(submitted).toHaveLength(1);
  await session.close();
}, 20_000);

test("a page that asks on opening keeps the signature made for that request", async () => {
  pages[LOGIN] = LOGIN_PAGE.replace(
    "</script>",
    "document.querySelector('#passkey').onclick(new Event('click'));</script>",
  );
  const session = await open(async (request) => {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    return signs(request);
  });
  await session.signIn();
  expect(asked).toHaveLength(1);
  expect(submitted).toHaveLength(1);
  await session.close();
}, 20_000);

for (const [form, body] of [
  ["base64url", "JSON.stringify([value])"],
  ["base64", "JSON.stringify([btoa(String.fromCharCode(...new Uint8Array(raw)))])"],
  [
    "a form",
    "JSON.stringify([]) + new URLSearchParams({ v: btoa(String.fromCharCode(...new Uint8Array(raw))) })",
  ],
] as const) {
  test(`a page that sends the signature again as ${form} is stopped`, async () => {
    let sends = 0;
    api["repeat"] = () => ++sends;
    pages[LOGIN] = LOGIN_PAGE.replace(
      'const response = await fetch("',
      `const raw = credential.response.signature, value = credential.toJSON().response.signature;
      for (let i = 0; i < 5; i++)
        await fetch("${apiHost}repeat", { method: "POST", body: ${body} }).catch(() => {});
      const response = await fetch("`,
    );
    // Its base64 has both characters that base64url writes in another way.
    const odd = Buffer.from([0xfb, 0xff, 0xfe, 0xfb, 0xef, 0xbe]).toString("base64url");
    const session = await open(async () => ({ ...signature, signature: odd }));
    await session.signIn();
    expect(sends).toBe(1);
    await session.close();
  }, 20_000);
}

test("a signature that comes after the end is not used or recorded", async () => {
  let recorded = 0;
  let finish = () => {};
  const slow = new Promise<void>((resolve) => (finish = resolve));
  pages[LOGIN] = LOGIN_PAGE + '<input autocomplete="one-time-code">';
  const session = await open(
    async (request) => {
      await slow;
      return signs(request);
    },
    async () => void recorded++,
  );
  expect(await code(session.signIn())).toBe("verification-required");
  await session.close();
  finish();
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect([asked.length, recorded, submitted.length]).toEqual([1, 0, 0]);
}, 20_000);

test("a signature is not given when the sign-in ends while its attempt is recorded", async () => {
  let finish = () => {};
  const slow = new Promise<void>((resolve) => (finish = resolve));
  pages[LOGIN] = LOGIN_PAGE + '<input autocomplete="one-time-code">';
  const session = await open(signs, () => slow);
  expect(await code(session.signIn())).toBe("verification-required");
  finish();
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect([asked.length, submitted.length]).toEqual([1, 0]);
  await session.close();
}, 20_000);

test("a login page on another origin gets no signature", async () => {
  pages[LOGIN] = `<script>location.href = "https://other.netbk.co.jp/login"</script>`;
  pages["https://other.netbk.co.jp/login"] =
    `<a href="#" onclick="ask()">パスキーでログイン</a><script>
    const ask = () => navigator.credentials.get({ publicKey: { challenge: new Uint8Array(32) } })
      .catch(() => document.body.insertAdjacentHTML("beforeend", '<input autocomplete="one-time-code">'));
  </script>`;
  const session = await open();
  expect(await code(session.signIn())).toBe("verification-required");
  expect(asked).toEqual([]);
  await session.close();
}, 20_000);

test("a frame of the page gets no signature", async () => {
  pages[LOGIN] =
    `<a href="#">パスキーでログイン</a><iframe src="/frame"></iframe>` +
    `<input autocomplete="one-time-code" hidden>`;
  pages["https://www.netbk.co.jp/frame"] = `<script>
    navigator.credentials.get({ publicKey: { challenge: new Uint8Array(32) } })
      .catch(() => { parent.document.querySelector("input").hidden = false; });
  </script>`;
  const session = await open();
  // The page shows the field only after the frame's request was refused.
  expect(await code(session.signIn())).toBe("verification-required");
  expect(asked).toEqual([]);
  await session.close();
}, 20_000);

test("a login page that does not open ends the run before a signature", async () => {
  pages = {};
  const session = await open();
  expect(await code(session.signIn())).toBe("login-form-unsupported");
  expect(asked).toEqual([]);
  await session.close();
});

test("an answer the bank refuses costs only its own page", async () => {
  const session = await open();
  await session.signIn();
  delete api["wpl020101A/v1/doInit"];
  delete api["wpl020201/v1/doMonthlyShow"];
  delete api["wpl021103/v1/doShow"];
  expect(await code(session.balance())).toBe("balance-unavailable");
  expect(await code(readMonths(session, ["2096-02"]))).toBe("activity-unavailable");
  expect(await code(session.points())).toBe("points-unavailable");
  await session.close();
}, 20_000);

test("a browser without a tab is closed", async () => {
  tabFails = true;
  expect(await code(open())).toBe("browser-unavailable");
  expect(closed).toBe(1);
});
