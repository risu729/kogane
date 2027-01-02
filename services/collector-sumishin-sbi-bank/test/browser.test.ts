// Drives the real browser module against synthetic pages in an offline
// Chromium. Only the Browser Run launch and two Puppeteer names differ.
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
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
import type {
  Assertion,
  PasskeyRequest,
  SignPasskey,
} from "../../../packages/collection/src/passkey";
import type { Cookies, Visit } from "../src/browser";
import { furtherCheck } from "../src/page";
import { SIGNATURE } from "../src/reads";
import {
  apiHost,
  balanceAnswer,
  CUSTOMER_NUMBER,
  dataPage,
  homePath,
  LOGIN_PAGE,
  loginLink,
  monthAnswer,
  pointsAnswer,
  STATEMENT_PAGE,
  SUBMIT,
} from "./bank";

const PAGES = "https://www.netbk.co.jp/contents/pages/";
const LOGIN = PAGES + "wpl010101E/i010101CT/DI01010240";
const HOME = PAGES + homePath.slice("/contents/pages/".length).split("?")[0]!;
const STATEMENT = PAGES + "wpl020201/i020201CT/DI02020100";
const MEMO = apiHost + "wpl020201/v2/doDecideMemoEdit";
/** A request of the sign-in, which may leave only until the home page. */
const CHECK = apiHost + "login/v1/doTelCertification";
/** Another site's address that sends a request on to the bank. */
const MOVED = "https://statistics.example/moved";
const chrome = await chromium.launch({
  executablePath: process.env["CHROMIUM_PATH"] ?? chromium.executablePath(),
});
afterAll(() => chrome.close());
/** Ends the browser of a test, also when the test failed before it did. */
let release = async () => {};
afterEach(() => release());

let pages: Record<string, string> = {};
let api: Record<string, (url: URL) => unknown> = {};
let submitted: string[][] = [];
let asked: PasskeyRequest[] = [];
/** Every request that left the browser, as method and address. */
let arrived: string[] = [];
let closed = 0;
let tabFails = false;
const lines: string[] = [];

interface Sent {
  method: string;
  url: string;
  postData?: string;
}

/** The bank and every other site: the answer to a request that left. */
function site({ method, url: sent, postData }: Sent) {
  const url = new URL(sent);
  const address = url.origin + url.pathname;
  arrived.push(`${method} ${address}`);
  const reply = (responseCode: number, body = "", headers: Record<string, string> = {}) => ({
    responseCode,
    responseHeaders: Object.entries({
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "*",
      "access-control-allow-methods": "*",
      "content-type": "text/html; charset=utf-8",
      ...headers,
    }).map(([name, value]) => ({ name, value })),
    body: Buffer.from(body).toString("base64"),
  });
  if (method === "OPTIONS") return reply(204);
  if (address === MOVED) return reply(307, "", { location: MEMO });
  if (address === SUBMIT) submitted.push(JSON.parse(postData!));
  if (!address.startsWith(apiHost) && address !== SIGNATURE && address !== SUBMIT) {
    const html = pages[address];
    return reply(html === undefined ? 404 : 200, "<!doctype html>" + (html ?? ""));
  }
  const path =
    address === SIGNATURE
      ? "signature"
      : address === SUBMIT
        ? "login"
        : address.slice(apiHost.length);
  const json = api[path]?.(url);
  return reply(json === undefined ? 403 : 200, JSON.stringify(json ?? {}), {
    "content-type": "application/json",
  });
}

await mock.module("@cloudflare/puppeteer", () => ({
  default: {
    launch: async () => {
      const context = await chrome.newContext({ serviceWorkers: "block", offline: true });
      // Of the whole browser, as Puppeteer's session of the browser's target.
      // What the Worker lets go on is answered here, so nothing needs a network.
      const session = await chrome.newBrowserCDPSession();
      release = async () => {
        release = async () => {};
        await context.close();
        await session.detach();
      };
      const held = new Map<string, Sent>();
      session.on("Fetch.requestPaused", (event) => void held.set(event.requestId, event.request));
      const client = {
        on: session.on.bind(session),
        send: (name: "Fetch.failRequest", values: { requestId: string; errorReason: "Aborted" }) =>
          (name as string) === "Fetch.continueRequest"
            ? session.send("Fetch.fulfillRequest", {
                requestId: values.requestId,
                ...site(held.get(values.requestId)!),
              })
            : session.send(name, values),
      };
      return {
        target: () => ({ createCDPSession: async () => client }),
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
          await release();
        },
      };
    },
  },
}));
const { openSession } = await import("../src/browser");

beforeEach(() => {
  submitted = [];
  asked = [];
  arrived = [];
  closed = 0;
  kept = undefined;
  tabFails = false;
  lines.length = 0;
  pages = {
    [LOGIN]: LOGIN_PAGE,
    [HOME]: "<h1>ホーム</h1>",
    [PAGES + "wpl020101A/i020101CT/DI02010105"]: dataPage("wpl020101A/v1/doInit"),
    [STATEMENT]: STATEMENT_PAGE,
    [PAGES + "wpl021103/i021103CT/DI02110300"]: dataPage("wpl021103/v1/doShow", "POST"),
  };
  api = {
    "login/v1/doAutoFilLogin": () => ({}),
    "login/v1/doPasskeyLogin": () => ({}),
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

let kept: Cookies | "unread" | undefined;
const left = () => kept as Cookies;
const open = (
  sign: SignPasskey = signs,
  beforeLogin = async () => {},
  visit: Partial<Visit> = {},
) =>
  openSession(
    {} as BrowserRun,
    sign,
    beforeLogin,
    createTrace("sumishin-sbi-bank", "synthetic", {
      sink: { log: (line) => void lines.push(line), warn: (line) => void lines.push(line) },
    }),
    { keep: async (cookies) => void (kept = cookies), ...visit },
  );
/** The values the trace has under this name. */
const counted = (wanted: string) =>
  lines
    .map((line) => JSON.parse(line))
    .filter(({ kind, name }) => kind === "count" && name === wanted)
    .map(({ value }) => value);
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
    params: {
      totalPoint: "77",
      usuallyPointBalance: "77",
      limitPointBalance: "0",
      expirationBalanceInfo: [],
      pointDetailInfo: [{ kept: "1" }],
    },
  });
  expect([balance.body, ...months.map(([, body]) => body), points].join()).not.toContain(
    CUSTOMER_NUMBER,
  );
  const log = traceText(lines);
  expect(log).toContain("doMonthlyShow");
  expect(counted("signature-taken")).toEqual([1]);
  expect(log).not.toMatch(/2096|2095|synthetic-|12,?300|架空|9900000001|c3ludGhldGlj/u);
}, 30_000);

test("from the signature on only the sign-in, and after it only the reads leave the browser", async () => {
  pages[LOGIN] = LOGIN_PAGE.replace(
    "location.href = (await response.json()).next;",
    `const post = (address) => fetch(address, { method: "POST" }).catch(() => {});
    await post("${MEMO}");
    await post("${CHECK}");
    location.href = "${homePath}";`,
  );
  // A page that also asks for changes in every way it can.
  const other = PAGES + "wpl040101/i040101CT/DI04010100";
  const inWorker = (name: string) =>
    `new Blob(['fetch("${apiHost}${name}", { mode: "no-cors" })'])`;
  pages[STATEMENT] += `<script>
    const attempt = (address, options) => fetch(address, options).then(({ status }) => status, () => "stopped");
    const report = async () => {
      const got = [
        await attempt("${MEMO}", { method: "POST", body: "{}" }),
        await attempt("${MOVED}", { method: "POST", body: "{}" }),
        await attempt("${CHECK}", { method: "POST", body: "{}" }),
        await attempt("${apiHost}wpl020201/v1/doMonthlyShow", { method: "DELETE" }),
        await attempt("/wpl/NBGate/p900517CT", { method: "POST" }),
      ];
      new Worker(URL.createObjectURL(${inWorker("worker")}));
      new SharedWorker(URL.createObjectURL(${inWorker("sharedWorker")}));
      window.open("${other}?popup");
      document.body.insertAdjacentHTML("beforeend", '<iframe src="${other}"></iframe><iframe sandbox="allow-scripts"></iframe><form method="post" action="${other}"></form>');
      document.querySelector("iframe[sandbox]").srcdoc = '<script>fetch("${apiHost}frame", { mode: "no-cors" })</' + "script>";
      await attempt("https://statistics.example/" + got.join("-"));
      document.forms[0].submit();
    };
    report();
  </script>`;
  pages[other] = "<h1>振込</h1>";
  for (const address of [MEMO, CHECK]) api[address.slice(apiHost.length)] = () => ({});
  for (const path of ["worker", "sharedWorker", "frame"]) api[path] = () => ({});
  const session = await open();
  await session.signIn();
  expect(arrived).toContain(`POST ${CHECK}`);
  expect(arrived).not.toContain(`POST ${MEMO}`);
  arrived = [];
  lines.length = 0;
  // The trace names what was stopped, so a new read of the pages is found.
  const stopped = () =>
    lines
      .map((line) => JSON.parse(line))
      .filter(({ status }) => status === 0)
      .map(({ method, path }) => `${method} ${path.split("/").pop()}`)
      .sort();
  const expected = [
    "DELETE doMonthlyShow",
    "GET DI04010100",
    "GET DI04010100",
    "GET frame",
    "GET sharedWorker",
    "GET worker",
    "POST DI04010100",
    "POST doDecideMemoEdit",
    "POST doDecideMemoEdit",
    "POST doTelCertification",
    "POST p**17CT",
  ];
  captureBalance(await session.balance());
  await readMonths(session, ["2096-02", "2096-01"]);
  for (let wait = 0; stopped().length < expected.length && wait < 100; wait++)
    await new Promise((resolve) => setTimeout(resolve, 50));
  capturePoints(await session.points());
  await session.close();
  expect(stopped()).toEqual(expected);
  expect(new Set(arrived)).toEqual(
    new Set([
      `GET ${PAGES}wpl020101A/i020101CT/DI02010105`,
      `GET ${apiHost}wpl020101A/v1/doInit`,
      `GET ${STATEMENT}`,
      `GET ${apiHost}wpl020201/v2/doInit`,
      `GET ${apiHost}wpl020201/v1/doMonthlyShow`,
      `POST ${MOVED}`,
      "GET https://statistics.example/stopped-stopped-stopped-stopped-204",
      `GET ${PAGES}wpl021103/i021103CT/DI02110300`,
      `POST ${apiHost}wpl021103/v1/doShow`,
      ...[
        "020101A/v1/doInit",
        "020201/v2/doInit",
        "020201/v1/doMonthlyShow",
        "021103/v1/doShow",
      ].map((path) => `OPTIONS ${apiHost}wpl${path}`),
    ]),
  );
}, 30_000);

test("a sign-in that did not succeed leaves only the reads too", async () => {
  api["login/v1/doTelCertification"] = () => ({});
  // The page stays: a sign-in that reached the home page before the first look
  // at the field would have succeeded.
  api["login"] = () => ({ next: "#" });
  pages[LOGIN] =
    LOGIN_PAGE +
    `<input autocomplete="one-time-code"><script>
      setInterval(() => fetch("${CHECK}", { method: "POST" }).catch(() => {}), 50);
    </script>`;
  // The second one ends before there is a signature.
  for (const reason of ["verification-required", "login-form-unsupported"]) {
    const session = await open();
    expect(await code(session.signIn())).toBe(reason);
    expect(arrived).toContain(`POST ${CHECK}`);
    arrived = [];
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(arrived).toEqual([]);
    await session.close();
    delete api["login/v1/doPasskeyLogin"];
  }
}, 20_000);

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
  pages[LOGIN] = LOGIN_PAGE.replace(
    "location.href = (await response.json()).next;",
    `get().catch(() => {}); setTimeout(() => { location.href = "${homePath}"; }, 500);
    location.href = "?again";`,
  );
  const session = await open();
  await session.signIn();
  // Nor does the login page open once more.
  expect(arrived.filter((request) => request === `GET ${LOGIN}`)).toHaveLength(1);
  expect(asked).toHaveLength(1);
  expect(submitted).toHaveLength(1);
  await session.close();
}, 20_000);

test("no signature is asked for before the link was pressed or after the end", async () => {
  const ask = `navigator.credentials.get({ publicKey: { challenge: new Uint8Array(32) } }).catch(() => {})`;
  pages[LOGIN] = `<script>${ask}</script>`;
  const closedPage = await open();
  setTimeout(() => void closedPage.close(), 1000);
  expect(await code(closedPage.signIn())).toBe("login-form-unsupported");
  pages[LOGIN] =
    `${loginLink()}<input autocomplete="one-time-code">` +
    `<script>setTimeout(() => ${ask}, 2500)</script>`;
  const session = await open();
  expect(await code(session.signIn())).toBe("verification-required");
  await new Promise((resolve) => setTimeout(resolve, 3000));
  expect(asked).toEqual([]);
  await session.close();
}, 20_000);

test("a page that asks on opening keeps the signature made for that request", async () => {
  pages[LOGIN] = LOGIN_PAGE.replace("</script>", "signIn();</script>");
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
    api["signature"] = () => ++sends;
    pages[LOGIN] = LOGIN_PAGE.replace(
      'const response = await fetch("',
      `const raw = credential.response.signature, value = credential.toJSON().response.signature;
      for (let i = 0; i < 5; i++)
        await fetch("${SIGNATURE}", { method: "POST", body: ${body} }).catch(() => {});
      const response = await fetch("`,
    );
    // Its base64 has both characters that base64url writes in another way.
    const odd = Buffer.from([0xfb, 0xff, 0xfe, 0xfb, 0xef, 0xbe]).toString("base64url");
    const session = await open(async () => ({ ...signature, signature: odd }));
    await session.signIn();
    expect(sends).toBe(1);
    expect(counted("signature-sent")).toEqual([1]);
    await session.close();
  }, 20_000);
}

test("the signature leaves only for the address that takes it", async () => {
  let elsewhere = 0;
  let taken = 0;
  api["elsewhere"] = () => ++elsewhere;
  api["signature"] = () => ++taken;
  pages[LOGIN] = LOGIN_PAGE.replace(
    'const response = await fetch("',
    `const body = credential.toJSON().response.signature;
    await fetch("${apiHost}elsewhere", { method: "POST", body }).catch(() => {});
    await fetch("${SIGNATURE}?" + body).catch(() => {});
    await fetch("${SIGNATURE}", { method: "POST", body });
    const response = await fetch("`,
  );
  const session = await open();
  await session.signIn();
  // A stopped request does not use up the one that may leave.
  expect([elsewhere, taken]).toEqual([0, 1]);
  expect(arrived).not.toContain(`GET ${SIGNATURE}`);
  expect(counted("signature-sent")).toEqual([1]);
  await session.close();
}, 20_000);

const dialog = (title: string, rest = "") =>
  `<div class="password-pane-class"><p class="onetime_title"> ${title}
</p>${rest}</div>`;
for (const [kind, shown] of [
  ["sms-code", dialog("認証コードの入力", "<div>*******0000にメッセージを送信しました。</div>")],
  ["code", dialog("認証コードの入力", '<input type="password">')],
  ["call", dialog("電話着信認証", "<a>この番号で着信する</a>")],
  ["password", dialog("", '<input type="password"><button>SMS認証</button>')],
  ["other", '<div class="password-pane-class">確認</div>'],
] as const)
  test(`a further check ends the sign-in and is named in the trace: ${kind}`, async () => {
    pages[LOGIN] = LOGIN_PAGE.replace(
      "location.href = (await response.json()).next;",
      `document.body.insertAdjacentHTML("beforeend", ${JSON.stringify(shown)});`,
    );
    const session = await open();
    expect(await code(session.signIn())).toBe("verification-required");
    expect(submitted).toHaveLength(1);
    expect(counted(`check-${kind}`)).toEqual([1]);
    expect(traceText(lines)).not.toMatch(/0000|メッセージ|認証|番号|確認/u);
    await session.close();
  }, 20_000);

test("the owner passes the check, and a new browser with the cookies meets none", async () => {
  const shown = dialog("電話着信認証", "<a>この番号で着信する</a>");
  // The home page also asks for a change, which must not leave.
  pages[HOME] = `<h1>ホーム</h1><script>
    setInterval(() => fetch("${MEMO}", { method: "POST" }).catch(() => {}), 50);
  </script>`;
  api["wpl020201/v2/doDecideMemoEdit"] = () => ({});
  // What the owner does sends a request of the sign-in, and the bank then marks
  // the browser. A change the page asks for meanwhile must not leave.
  pages[LOGIN] = LOGIN_PAGE.replace(
    "location.href = (await response.json()).next;",
    `const { next } = await response.json();
    if (/(^|; )device=synthetic-device/.test(document.cookie)) { location.href = next; return; }
    document.body.insertAdjacentHTML("beforeend", ${JSON.stringify(shown)});
    fetch("${MEMO}", { method: "POST" }).catch(() => {});
    setTimeout(async () => {
      await fetch("${apiHost}login/v1/doTelCertification", { method: "POST" });
      document.cookie = "device=synthetic-device; domain=netbk.co.jp; path=/; max-age=999999; secure";
      document.cookie = "own=synthetic-own; path=/; max-age=999999";
      document.cookie = "short=synthetic-short; path=/; max-age=9999";
      document.cookie = "visit=synthetic-visit; path=/";
      location.href = next;
    }, 1500);`,
  );
  api["login/v1/doTelCertification"] = () => ({});
  const first = await open(signs, undefined, { owner: new AbortController().signal });
  expect(await first.signIn()).toBeGreaterThan(0);
  expect(arrived).toContain(`POST ${apiHost}login/v1/doTelCertification`);
  expect(arrived.filter((request) => request.endsWith(MEMO))).toEqual([]);
  expect(["check-call", "owner-passed"].map(counted)).toEqual([[1], [1]]);
  // Stored at once: the owner's call is not lost when the run ends early.
  expect(kept).toHaveLength(2);
  kept = undefined;
  // Only the reads are left once the owner is through.
  arrived = [];
  lines.length = 0;
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(arrived).toEqual([]);
  expect(traceText(lines)).toContain("doDecideMemoEdit");
  captureBalance(await first.balance());
  await first.close();
  const names = () =>
    left()
      .map(({ name, domain }) => [name, domain])
      .sort();
  const lasting = [
    ["device", ".netbk.co.jp"],
    ["own", "www.netbk.co.jp"],
  ];
  expect(names()).toEqual(lasting);
  expect(counted("cookies-kept")).toEqual([2]);
  const cookies = left();
  kept = undefined;
  const second = await open(signs, undefined, { cookies });
  expect(await second.signIn()).toBe(0);
  expect(counted("check-call")).toEqual([]);
  await second.close();
  // The next run gets them from this browser.
  expect(names()).toEqual(lasting);
  expect(closed).toBe(2);
  expect(traceText(lines)).not.toMatch(/synthetic-|device/u);
}, 30_000);

test("the run does not wait for a check with a password, or for an owner whose run has ended", async () => {
  const ended = AbortSignal.abort();
  const running = new AbortController().signal;
  for (const [shown, signal, passed] of [
    [dialog("", '<input type="password">'), running, []],
    [dialog("電話着信認証"), ended, [0]],
  ] as const) {
    lines.length = 0;
    pages[LOGIN] = LOGIN_PAGE.replace(
      "location.href = (await response.json()).next;",
      `document.body.insertAdjacentHTML("beforeend", ${JSON.stringify(shown)});
      setInterval(() => fetch("${MEMO}", { method: "POST" }).catch(() => {}), 50);`,
    );
    const session = await open(signs, undefined, { owner: signal });
    expect(await code(session.signIn())).toBe("verification-required");
    expect(counted("owner-passed")).toEqual([...passed]);
    arrived = [];
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(arrived).toEqual([]);
    await session.close();
    // The cookies of a browser the bank did not let in replace none.
    expect(kept).toBeUndefined();
  }
}, 20_000);

test("a signature that comes after a further check was seen is not used", async () => {
  // The field shows while the signature is still being made.
  pages[LOGIN] = LOGIN_PAGE.replace(
    "const credential = await get();",
    `const wanted = get();
    document.body.insertAdjacentHTML("beforeend", '<input autocomplete="one-time-code">');
    const credential = await wanted;`,
  );
  let recorded = 0;
  const late: SignPasskey = async (request) => {
    await new Promise((resolve) => setTimeout(resolve, 600));
    return signs(request);
  };
  const session = await open(late, async () => void recorded++);
  expect(await code(session.signIn())).toBe("verification-required");
  expect([asked.length, recorded, submitted.length]).toEqual([1, 0, 0]);
  await session.close();
}, 20_000);

test("a page that does not answer is named so and holds the run only shortly", async () => {
  pages[LOGIN] = LOGIN_PAGE.replace(
    "location.href = (await response.json()).next;",
    `document.body.insertAdjacentHTML("beforeend", '<div class="password-pane-class">確認</div>');
    setTimeout(() => { const end = Date.now() + 6000; while (Date.now() < end); }, 400);`,
  );
  const session = await open();
  expect(await code(session.signIn())).toBe("verification-required");
  expect(counted("check-unseen")).toEqual([1]);
  await session.close();
}, 20_000);

test("a page without a dialog says whether a number for SMS is missing", async () => {
  const context = await chrome.newContext({ offline: true });
  const page = await context.newPage();
  await page.setContent("<p>SMS認証が可能な携帯電話番号の登録をお願いします。</p>");
  expect(await page.evaluate(furtherCheck)).toBe("no-number");
  await page.setContent("<p>ログイン</p><input hidden autocomplete='one-time-code'>");
  expect(await page.evaluate(furtherCheck)).toBe("none");
  await page.setContent("<input autocomplete='one-time-code'>");
  expect(await page.evaluate(furtherCheck)).toBe("other");
  await context.close();
});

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
  pages["https://other.netbk.co.jp/login"] = `${loginLink("ask()")}<script>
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
    `${loginLink()}<iframe src="/frame"></iframe><input autocomplete="one-time-code" hidden>`;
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

test("a page that refuses the press ends the run before a signature", async () => {
  delete api["login/v1/doPasskeyLogin"];
  const session = await open();
  expect(await code(session.signIn())).toBe("login-form-unsupported");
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

test("a statement that opens with the month before loses only the current month", async () => {
  pages[STATEMENT] = STATEMENT_PAGE.replace("Date.UTC(2096, 1, 1)", "Date.UTC(2096, 0, 1)");
  const session = await open();
  await session.signIn();
  const read: string[] = [];
  const reading = (async () => {
    for await (const { month, answer } of session.months(["2096-02", "2096-01", "2095-12"])) {
      expect(answer.query["dspYearMonth"]).toBe(month.replace("-", ""));
      read.push(month);
    }
  })();
  expect(await code(reading)).toBe("activity-unavailable");
  expect(read).toEqual(["2096-01", "2095-12"]);
  expect(counted("opened-months-late")).toEqual([1]);
  await session.close();
}, 20_000);

test("a statement that opens with any other month is not read", async () => {
  pages[STATEMENT] = STATEMENT_PAGE.replace("Date.UTC(2096, 1, 1)", "Date.UTC(2096, 2, 1)");
  const session = await open();
  await session.signIn();
  expect(await code(readMonths(session, ["2096-02", "2096-01"]))).toBe("activity-unavailable");
  expect(counted("opened-with-other-month")).toEqual([1]);
  await session.close();
}, 20_000);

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
