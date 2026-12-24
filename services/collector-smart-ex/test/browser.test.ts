// Drives the real browser module against synthetic pages in an offline
// Chromium. Playwright stands in for Puppeteer: the adapter below translates the
// launch, the interception and the event and wait calls, so these tests prove
// the page logic and not Puppeteer's own behavior.
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { chromium, type Page } from "playwright";
import { createTrace } from "../../../packages/collector-diagnostics/src/trace";
import {
  smartExBalance,
  smartExBalanceWithoutLimited,
  smartExEmptyMonth,
  smartExMonth,
} from "../../../packages/parsers/test/smart-ex-fixture";
import type { SmartExFailure } from "../src/collection";
import { balancePage, FORM, historyPage, MENU } from "./markup";

const RSV = "https://shinkansen2.jr-central.co.jp/RSV_P/";
const LOGIN = RSV + "smart_index.htm";
const LOGIN_POST = RSV + "ClientService";
const NEW_WINDOW = RSV + "p98/jsp/new_window.html";
const TRAVEL_POST = RSV + "p98/ClientService";
const TRAVEL = "https://ec.travel.jr-central.co.jp/extraindp/ex";
const MYPAGE = "https://ec2.travel.jr-central.co.jp/reserve/mypage/";
const BALANCE = MYPAGE + "expointbalance";
const RECORD = MYPAGE + "expointrecord";

const chrome = await chromium.launch({
  executablePath: process.env["CHROMIUM_PATH"] ?? chromium.executablePath(),
});
afterAll(() => chrome.close());

interface Reply {
  path?: string;
  html?: string;
  status?: number;
}
let posts: { url: string; body: URLSearchParams }[] = [];
let gets: string[] = [];
let closed = 0;
let tabFails = false;
const lines: string[] = [];
/** Each test replaces the answers it needs. */
let answers: Record<string, Reply> = {};

function adapt(page: Page) {
  const waitForFunction = page.waitForFunction.bind(page);
  const once = page.once.bind(page) as (event: string, listener: (value: Page) => void) => Page;
  const on = page.on.bind(page) as (event: string, listener: (value: never) => void) => Page;
  let requested: ((request: object) => void) | undefined;
  return Object.assign(page, {
    on: (event: string, listener: (value: never) => void) =>
      event === "request" ? void (requested = listener as typeof requested) : on(event, listener),
    setRequestInterception: () =>
      page.route("**/*", (route) =>
        requested!({
          method: () => route.request().method(),
          url: () => route.request().url(),
          // Playwright does not intercept the hops of a redirect.
          redirectChain: () => [],
          abort: () => route.abort(),
          continue: () => route.fallback(),
        }),
      ),
    setBypassServiceWorker: async () => {},
    setViewport: (size: { width: number; height: number }) => page.setViewportSize(size),
    // Playwright takes the page function's argument before its options.
    // A page that never settles is waited for only briefly here.
    waitForFunction: (task: () => unknown, options: object) =>
      waitForFunction(task, undefined, { ...options, timeout: 3000 }),
    once: (event: string, listener: (value: unknown) => void) =>
      once(event, (value) => listener(event === "popup" ? adapt(value) : value)),
  });
}

await mock.module("@cloudflare/puppeteer", () => ({
  default: {
    launch: async () => {
      const context = await chrome.newContext({ serviceWorkers: "block" });
      // The new tab's first request can start before a handler of its own.
      await context.route("**/*", async (route) => {
        const request = route.request();
        const url = request.url().split("?")[0]!;
        if (request.method() === "GET") gets.push(request.url());
        else posts.push({ url, body: new URLSearchParams(request.postData() ?? "") });
        const { path, html = "", status = 200 } = answers[url] ?? { status: 404 };
        await route.fulfill({
          status,
          contentType: "text/html; charset=utf-8",
          body:
            "<!doctype html><meta charset=utf-8>" +
            (path === undefined ? html : `<script>location.replace("${path}")</script>`),
        });
      });
      return {
        newPage: async () => {
          if (tabFails) throw new Error("synthetic");
          return adapt(await context.newPage());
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
  posts = [];
  gets = [];
  closed = 0;
  tabFails = false;
  lines.length = 0;
  answers = {
    [LOGIN]: { html: FORM },
    [LOGIN_POST]: { html: MENU },
    [NEW_WINDOW]: { html: "" },
    [TRAVEL_POST]: { path: TRAVEL + "?token=one-time-value" },
    [TRAVEL]: { html: "<h1>EX旅先予約</h1>" },
    [BALANCE]: { html: balancePage() },
    [RECORD]: { html: historyPage(smartExMonth()) },
  };
});

function open(beforeLogin = async () => {}) {
  const trace = createTrace("smart-ex", "synthetic", {
    sink: { log: (line) => void lines.push(line), warn: (line) => void lines.push(line) },
  });
  return openSession(
    {} as BrowserRun,
    { memberId: "9000000001", password: "synthpw1", beforeLogin },
    trace,
  );
}

const code = (task: Promise<unknown>) =>
  task.then(
    () => "completed",
    (error: SmartExFailure) => error.code,
  );
const february = { dataset: "points-history", month: "2096-02" } as const;

test("one sign-in opens the travel site once and reads both pages without the name", async () => {
  let recorded = 0;
  const session = await open(async () => {
    expect(posts).toEqual([]);
    recorded++;
  });
  await session.signIn();
  expect(await session.read({ dataset: "points-balance" })).toEqual(smartExBalance());
  expect(await session.read(february)).toEqual(smartExMonth());
  await session.close();
  expect(recorded).toBe(1);
  expect(closed).toBe(1);
  // The booking action beside the link is never sent.
  expect(posts.map(({ url, body }) => [url, body.get("_ActionID")])).toEqual([
    [LOGIN_POST, "RSWP100AIDP008"],
    [TRAVEL_POST, "RSWP120AIDP044"],
  ]);
  expect(posts[0]!.body.get("01")).toBe("9000000001");
  expect(posts[0]!.body.get("02")).toBe("synthpw1");
  expect(gets).toContain(RECORD + "?page=0&tabIndex=3&size=0&pntHstDsplyYrMm=209602");
  const log = lines.join("\n");
  expect(log).toContain("expointbalance");
  expect(log).not.toMatch(/9000000001|synthpw1|one-time-value|カクウ|架空|1,350/u);
});

test("a zero part and an empty month are read as displayed", async () => {
  answers[BALANCE] = { html: balancePage(smartExBalanceWithoutLimited()) };
  answers[RECORD] = { html: historyPage(smartExEmptyMonth()) };
  const session = await open();
  await session.signIn();
  expect(await session.read({ dataset: "points-balance" })).toEqual(smartExBalanceWithoutLimited());
  expect(await session.read(february)).toEqual(smartExEmptyMonth());
  await session.close();
});

test("what the parser does not read yet still reaches it", async () => {
  const month = smartExMonth();
  const used = { ...month.rows[0]!, action: "利用", amount: "-10", reason: "" };
  const value = { ...month, pagerItems: 2, rows: [used] };
  answers[RECORD] = { html: historyPage(value) };
  const session = await open();
  await session.signIn();
  expect(await session.read(february)).toEqual(value);
  await session.close();
});

test("another month, a missing cell and an unfamiliar balance page are not read", async () => {
  const session = await open();
  await session.signIn();
  answers[RECORD] = { html: historyPage(smartExEmptyMonth("2096/01")) };
  expect(await session.read(february)).toBeNull();
  answers[RECORD] = {
    html: historyPage(smartExMonth()).replaceAll("c-point-history_category", "other"),
  };
  expect(await session.read(february)).toBeNull();
  for (const html of [
    "<h1>メンテナンス中</h1>",
    balancePage().replace('id="riyoPsblPnt"', 'id="other"'),
    balancePage().replaceAll("c-point-balance_item", "other"),
    balancePage().replace("c-label-point-normal", "other"),
    balancePage().replace('<span class="c-text-point_unit">ポイント</span></dd>', "</dd>"),
    balancePage().replace(
      /<div class="c-point-balance_point">.*?<\/div>/u,
      '<div class="c-point-balance_point"></div>',
    ),
  ]) {
    answers[BALANCE] = { html };
    expect(await session.read({ dataset: "points-balance" })).toBeNull();
  }
  await session.close();
});

test("a sign-in that does not reach the menu stops after one submit with its reason", async () => {
  for (const [html, reason] of [
    ["<p>ワンタイムパスワードを入力してください</p>", "verification-required"],
    ['<input autocomplete="one-time-code">', "verification-required"],
    ['<iframe title="reCAPTCHA" width="300" height="80"></iframe>', "verification-required"],
  ] as const) {
    posts = [];
    answers[LOGIN_POST] = { html };
    const session = await open();
    expect(await code(session.signIn())).toBe(reason);
    expect(posts).toHaveLength(1);
    await session.close();
  }
});

test("a rejected password or an unfamiliar menu is an unconfirmed sign-in", async () => {
  for (const html of [
    FORM + "<p>会員IDまたはパスワードが違います</p>",
    MENU.replace("RSWP120AIDP044", "RSWP120AIDP001"),
  ]) {
    posts = [];
    answers[LOGIN_POST] = { html };
    const session = await open();
    expect(await code(session.signIn())).toBe("login-unconfirmed");
    expect(posts).toHaveLength(1);
    await session.close();
  }
}, 60_000);

test("an answer that reloads itself does not post the password again", async () => {
  answers[LOGIN_POST] = { html: "<script>location.reload()</script>" };
  const session = await open();
  expect(await code(session.signIn())).toBe("login-unconfirmed");
  expect(posts).toHaveLength(1);
  await session.close();
  expect(lines.join("\n")).toMatch(/"name":"login-repeats-blocked","value":1/u);
}, 60_000);

test("a question of the site is counted and never confirmed", async () => {
  answers[LOGIN_POST] = {
    html:
      MENU +
      `<script>if (confirm("synthetic")) fetch("${RSV}confirmed", {method: "POST"})</script>`,
  };
  const session = await open();
  await session.signIn();
  await session.close();
  expect(posts.map(({ url }) => url)).toEqual([LOGIN_POST]);
  expect(lines.join("\n")).toMatch(/"name":"dialogs","value":1/u);
});

const failedPage = () =>
  lines
    .map((line) => JSON.parse(line))
    .filter((line) => line.outcome === "failed" && line.page)
    .map((line) => [line.op, line.page]);

test("a refused sign-in leaves the page's refusal in the trace without the secrets", async () => {
  answers[LOGIN_POST] = {
    html: FORM + "<title>ログイン</title><p>9000000001 または synthpw1 に誤りがあります</p>",
  };
  const session = await open();
  expect(await code(session.signIn())).toBe("login-unconfirmed");
  await session.close();
  expect(failedPage()).toEqual([
    [
      "member-login",
      {
        host: "shinkansen2.jr-central.co.jp",
        path: "/RSV_P/ClientService",
        title: "ログイン",
        notice: expect.stringMatching(/^<\S+> または <\S+> に誤りがあります$/u),
      },
    ],
  ]);
  expect(lines.join("\n")).not.toMatch(/9000000001|synthpw1/u);
});

test("any other page after the sign-in leaves only a fixed word in the trace", async () => {
  answers[LOGIN_POST] = {
    // A password change beside a name is not the sign-in form.
    html:
      '<title>架空 会員</title><form name="main"><input type="password" name="02"></form>' +
      "<p>架空 会員 様 架空駅のパスワードを正しく入力してください</p>",
  };
  const session = await open();
  expect(await code(session.signIn())).toBe("login-unconfirmed");
  await session.close();
  expect(failedPage()).toEqual([
    [
      "member-login",
      {
        host: "shinkansen2.jr-central.co.jp",
        path: "/RSV_P/ClientService",
        notice: "正しく",
      },
    ],
  ]);
});

test("a secret that would press a key or is no member ID never reaches the browser", async () => {
  for (const [memberId, password] of [
    ["9000000001\n", "synthpw1"],
    ["9000000001", "synthpw1\n"],
    ["900000000", "synthpw1"],
    ["9000000001", ""],
  ] as const)
    expect(
      await code(
        openSession(
          {} as BrowserRun,
          { memberId, password, beforeLogin: async () => {} },
          createTrace("smart-ex", "synthetic", { sink: { log() {}, warn() {} } }),
        ),
      ),
    ).toBe("not-configured");
  expect(closed).toBe(0);
});

test("an unfamiliar form, a refused page or an aborted attempt posts nothing", async () => {
  for (const [reply, reason] of [
    [{ html: FORM.replace('type="password"', 'type="text"') }, "login-form-unsupported"],
    [{ html: FORM.replace("AIDP008", "AIDP007") }, "login-form-unsupported"],
    [
      { html: FORM.replace("https://shinkansen2.jr-central.co.jp", "https://other.invalid") },
      "login-form-unsupported",
    ],
    [{ html: "", status: 403 }, "login-form-unsupported"],
    [
      { html: '<iframe title="reCAPTCHA" width="300" height="80"></iframe>' + FORM },
      "verification-required",
    ],
  ] as [Reply, string][]) {
    answers[LOGIN] = reply;
    const session = await open();
    expect(await code(session.signIn())).toBe(reason);
    await session.close();
  }
  answers[LOGIN] = { html: FORM };
  const session = await open(async () => {
    throw new Error("synthetic");
  });
  expect(await code(session.signIn())).toBe("login-form-unsupported");
  await session.close();
  expect(posts).toEqual([]);
});

test("a travel site that sends the member away ends the session", async () => {
  answers[BALANCE] = { html: '<script>history.replaceState(null, "", "/login")</script>' };
  answers[RECORD] = { status: 503 };
  const session = await open();
  await session.signIn();
  expect(await code(session.read(february))).toBe("navigation-failed");
  expect(await code(session.read({ dataset: "points-balance" }))).toBe("session-ended");
  await session.close();
});

test("a travel link that opens no tab has its own reason", async () => {
  answers[LOGIN_POST] = { html: MENU.replace("window.open", "void") };
  answers[TRAVEL_POST] = { status: 204 };
  const session = await open();
  await session.signIn();
  expect(await code(session.read(february))).toBe("travel-site-unavailable");
  await session.close();
}, 60_000);

test("a browser without a tab is closed again", async () => {
  tabFails = true;
  expect(await code(open())).toBe("browser-unavailable");
  expect(closed).toBe(1);
});
