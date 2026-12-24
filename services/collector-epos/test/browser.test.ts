// Drives the real browser module against synthetic pages in an offline
// Chromium. Only the Browser Run launch and three Puppeteer names differ.
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { chromium } from "playwright";
import { createTrace } from "../../../packages/collector-diagnostics/src/trace";
import { capture, type EposFailure } from "../src/collection";
import { INQUIRIES, requestedTargets } from "../src/inquiry";
import { sample, startedAt } from "./fixture";
import { render } from "./markup";

const base = "https://www.eposcard.co.jp/memberservice/pc/";
const LOGIN = base + "login/login_certify_advertised.do";
const LOGIN_POST = base + "login/login_dispatch.do";
const HOME = base + "webservicetop/web_service_top_preload.do";
const MONTH_POST = base + "usehistoryreference/use_history_dispatch.do";
const PREPAID = base + "prepaid/disp_prepaid_card_reference.do";
const EXPIRED = "<p>一定時間が経過しました</p>";
const MEMBER = "<a>ログアウト</a>";
const FORM = `<form method="post" name="loginForm" action="/memberservice/pc/login/login_dispatch.do">
  <input name="loginId" id="loginId" type="text"><input name="passWord" id="passWord" type="password">
  <input type="submit" value="ログイン"></form>`;

const chrome = await chromium.launch({
  executablePath: process.env["CHROMIUM_PATH"] ?? chromium.executablePath(),
});
afterAll(() => chrome.close());

const targets = requestedTargets(startedAt);
let posts: string[] = [];
let closed = 0;
const lines: string[] = [];
/** The page answering the login POST. Each test replaces what it needs. */
let afterLogin = { path: HOME, html: MEMBER };
let expired = false;
let monthExpired = false;
let interceptable = true;
let loginPage = FORM;

/** The provider preselects the current month on every fresh inquiry. */
function usagePage(month: string): string {
  const html = render({ dataset: "monthly-usage", month }) + MEMBER;
  const options = (values: string[], chosen: string, text: (value: string) => string) =>
    values
      .map(
        (value) =>
          `<option value="${value}"${value === chosen ? " selected" : ""}>${text(value)}</option>`,
      )
      .join("");
  const [year, number] = month.split("-") as [string, string];
  return html
    .replace(/<option value="\d{4}">[^<]*<\/option>/u, () =>
      options(["2023", "2024"], year, (value) => value + "年"),
    )
    .replace(/<option value="\d{2}">[^<]*<\/option>/u, () =>
      options(["01", "11", "12"], number, (value) => Number(value) + "月"),
    );
}

function answer(method: string, url: string, body: string): { path?: string; html: string } {
  if (method === "POST" && url === LOGIN_POST) return afterLogin;
  if (method === "POST" && url === MONTH_POST) {
    if (monthExpired) return { html: EXPIRED };
    const sent = new URLSearchParams(body);
    return {
      html: usagePage(
        sent.get("monthSelectTagsDateYear") + "-" + sent.get("monthSelectTagsDateMonth"),
      ),
    };
  }
  if (url === LOGIN) return { html: loginPage };
  if (url === afterLogin.path) return { html: afterLogin.html };
  if (expired) return { html: EXPIRED };
  if (url === base + INQUIRIES["monthly-usage"]) return { html: usagePage("2024-01") };
  if (url === base + INQUIRIES["prepaid-balance"]) return { path: PREPAID, html: "" };
  if (url === PREPAID) return { html: render({ dataset: "prepaid-balance" }) + MEMBER };
  const target = targets.find((item) => base + INQUIRIES[item.dataset] === url);
  return { html: target ? render(target) + MEMBER : "" };
}

await mock.module("@cloudflare/puppeteer", () => ({
  default: {
    launch: async () => {
      const context = await chrome.newContext({ serviceWorkers: "block", offline: true });
      return {
        newPage: async () => {
          const page = await context.newPage();
          // Fetch pauses each redirect hop again. A Playwright route does not.
          const cdp = await context.newCDPSession(page);
          let decide: ((request: object) => void) | undefined;
          let intercepting = false;
          cdp.on("Fetch.requestPaused", async ({ requestId, request }) => {
            // Puppeteer asks its "request" listener before a request leaves.
            const sends =
              !intercepting ||
              (await new Promise<boolean>((resolve) =>
                decide!({
                  url: () => request.url,
                  method: () => request.method,
                  redirectChain: () => [],
                  continue: async () => resolve(true),
                  abort: async () => resolve(false),
                }),
              ));
            if (!sends) {
              await cdp
                .send("Fetch.failRequest", { requestId, errorReason: "Aborted" })
                .catch(() => {});
              return;
            }
            if (request.method !== "GET") posts.push(request.url);
            const { path, html } = answer(request.method, request.url, request.postData ?? "");
            const moved = path !== undefined && path !== request.url;
            const reply = cdp.send("Fetch.fulfillRequest", {
              requestId,
              responseCode: moved ? 302 : 200,
              responseHeaders: [
                moved
                  ? { name: "location", value: path }
                  : { name: "content-type", value: "text/html; charset=utf-8" },
              ],
              body: moved
                ? ""
                : Buffer.from("<!doctype html><meta charset=utf-8>" + html).toString("base64"),
            });
            // Closing the session can overtake the reply to a favicon request.
            reply.catch(() => {});
          });
          await cdp.send("Fetch.enable");
          const on = page.on.bind(page) as (event: string, listener: unknown) => unknown;
          return Object.assign(page, {
            on: (event: string, listener: (request: object) => void) =>
              event === "request" ? (decide = listener) : on(event, listener),
            setBypassServiceWorker: async () => {},
            setRequestInterception: async (value: boolean) => {
              if (!interceptable) throw new Error("synthetic");
              intercepting = value;
            },
            setViewport: (size: { width: number; height: number }) => page.setViewportSize(size),
            // Puppeteer answers an unknown value at once with an empty list.
            select: (selector: string, value: string) =>
              page.selectOption(selector, value, { timeout: 2_000 }).catch(() => [] as string[]),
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
  posts = [];
  closed = 0;
  lines.length = 0;
  expired = false;
  monthExpired = false;
  interceptable = true;
  loginPage = FORM;
  afterLogin = { path: HOME, html: MEMBER };
});

async function open(beforeLogin = async () => {}, password = "synthetic") {
  const trace = createTrace("epos", "synthetic", {
    sink: { log: (line) => void lines.push(line), warn: (line) => void lines.push(line) },
  });
  return openSession({} as BrowserRun, { userId: "test-identity", password, beforeLogin }, trace);
}

const code = (task: Promise<unknown>) =>
  task.then(
    () => "completed",
    (error: EposFailure) => error.code,
  );

test("one login and an explicit month change reach all seven scopes", async () => {
  let recorded = 0;
  const session = await open(async () => {
    expect(posts).toEqual([]);
    recorded++;
  });
  await session.signIn();
  for (const target of targets)
    expect(capture(target, await session.read(target))).toBe(capture(target, sample(target)));
  await session.close();
  expect(recorded).toBe(1);
  // The current month is preselected. Only the two earlier months are posted.
  expect(posts).toEqual([LOGIN_POST, MONTH_POST, MONTH_POST]);
  expect(closed).toBe(1);
  expect(lines.length).toBeGreaterThan(0);
  expect(lines.join("\n")).not.toMatch(/test-identity|SYNTHETIC STORE/u);
});

test("an unconfirmed login stops after one submit with its own reason", async () => {
  const other = base + "login/other.do";
  for (const [path, html, reason] of [
    [other, FORM + "<p>rejected</p>", "login-unconfirmed"],
    [other, MEMBER + "<button>同意する</button>", "login-unconfirmed"],
    [other, "<p>セキュリティコードを入力</p>", "verification-required"],
  ] as const) {
    posts = [];
    afterLogin = { path, html };
    const session = await open();
    expect(await code(session.signIn())).toBe(reason);
    expect(posts).toEqual([LOGIN_POST]);
    await session.close();
  }
});

test("an answer that reloads itself does not send the login again", async () => {
  afterLogin = {
    path: LOGIN_POST,
    html: "<script>addEventListener('load', () => location.reload())</script><p>checking</p>",
  };
  const session = await open();
  expect(await code(session.signIn())).toBe("login-unconfirmed");
  const counts = () =>
    lines
      .map((line) => JSON.parse(line))
      .filter((r) => r.kind === "count")
      .map((r) => [r.name, r.value]);
  // The page can ask for its reload after the sign-in has already ended.
  while (counts().length < 2) await Bun.sleep(5);
  await session.close();
  expect(posts).toEqual([LOGIN_POST]);
  expect(counts()).toEqual([
    ["login-posts", 1],
    ["login-repeats-blocked", 1],
  ]);
});

test("nothing is submitted when the repeat can't be stopped", async () => {
  interceptable = false;
  let recorded = 0;
  const session = await open(async () => void recorded++);
  expect(await code(session.signIn())).toBe("login-unconfirmed");
  await session.close();
  expect(posts).toEqual([]);
  expect(recorded).toBe(0);
});

test("a refused login leaves the answer, the page and the notice in the trace", async () => {
  afterLogin = {
    path: base + "login/other.do",
    html:
      FORM +
      "<title>ログイン</title><p>ログインできませんか？</p>" +
      "<p>test-identity または synthetic に誤りがあります</p>",
  };
  const session = await open();
  expect(await code(session.signIn())).toBe("login-unconfirmed");
  await session.close();
  const records = lines.map((line) => JSON.parse(line));
  expect(records).toContainEqual(
    expect.objectContaining({ kind: "count", name: "login-posts", value: 1 }),
  );
  expect(records).toContainEqual(
    expect.objectContaining({
      kind: "http",
      method: "POST",
      path: "/memberservice/pc/login/login_dispatch.do",
      status: 302,
    }),
  );
  expect(records.find((r) => r.op === "login-submit" && r.outcome === "failed")).toMatchObject({
    message: "login-unconfirmed",
    page: {
      path: "/memberservice/pc/login/other.do",
      title: "ログイン",
      notice: "<secret> または <secret> に誤りがあります",
    },
  });
  expect(lines.join("\n")).not.toMatch(/test-identity|または synthetic/u);
});

test("an unexpected member page leaves only its path and a fixed word in the trace", async () => {
  afterLogin = {
    path: base + "login/other.do",
    // The logout is an image here, so no text says that this is a member page.
    html: "<title>SYNTHETIC NAME</title><p>SYNTHETIC STORE のご利用が制限されています</p>",
  };
  const session = await open();
  expect(await code(session.signIn())).toBe("login-unconfirmed");
  await session.close();
  const failed = lines
    .map((line) => JSON.parse(line))
    .filter((r) => r.outcome === "failed" && r.page);
  expect(failed.map((r) => [r.op, r.page])).toEqual(
    ["login-submit", "member-login"].map((op) => [
      op,
      {
        host: "www.eposcard.co.jp",
        path: "/memberservice/pc/login/other.do",
        notice: "制限され",
      },
    ]),
  );
});

test("a dialog on the login page is dismissed and counted", async () => {
  afterLogin = {
    path: base + "login/other.do",
    html: "<script>alert('synthetic')</script>" + FORM,
  };
  const session = await open();
  expect(await code(session.signIn())).toBe("login-unconfirmed");
  await session.close();
  expect(lines.map((line) => JSON.parse(line))).toContainEqual(
    expect.objectContaining({ kind: "count", name: "dialogs", value: 1 }),
  );
});

test("a login page that asks before it is left still sends the login", async () => {
  loginPage = FORM + "<script>addEventListener('beforeunload', (e) => e.preventDefault())</script>";
  const session = await open();
  await session.signIn();
  await session.close();
  expect(posts).toEqual([LOGIN_POST]);
  expect(lines.map((line) => JSON.parse(line))).toContainEqual(
    expect.objectContaining({ kind: "count", name: "dialogs", value: 1 }),
  );
});

test("a secret with a line break is refused before a browser starts", async () => {
  expect(await code(open(undefined, "synthetic\n"))).toBe("not-configured");
  expect(lines).toEqual([]);
});

test("no login is posted when its attempt cannot be recorded", async () => {
  const session = await open(async () => {
    throw new Error("synthetic");
  });
  expect(await code(session.signIn())).toBe("login-unconfirmed");
  expect(posts).toEqual([]);
  await session.close();
});

test("an expiry after login is reported as one and never signs in again", async () => {
  const session = await open();
  await session.signIn();
  expired = true;
  expect(await code(session.read({ dataset: "points" }))).toBe("session-ended");
  expect(posts).toEqual([LOGIN_POST]);
  await session.close();
});

test("an expiry on the month change is not read as that month", async () => {
  const session = await open();
  await session.signIn();
  monthExpired = true;
  expect(await code(session.read({ dataset: "monthly-usage", month: "2023-12" }))).toBe(
    "session-ended",
  );
  expect(posts).toEqual([LOGIN_POST, MONTH_POST]);
  await session.close();
});

test("a month the provider does not offer is not read as another month", async () => {
  const session = await open();
  await session.signIn();
  expect(await code(session.read({ dataset: "monthly-usage", month: "2023-10" }))).toBe(
    "period-unavailable",
  );
  expect(posts).toEqual([LOGIN_POST]);
  await session.close();
});
