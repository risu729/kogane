// Drives the real browser module against synthetic pages in an offline
// Chromium. Only the Browser Run launch and one Puppeteer name differ.
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { chromium } from "playwright";
import { createTrace } from "../../../packages/collector-diagnostics/src/trace";
import { yodobashiFixture } from "../../../packages/parsers/test/yodobashi-fixture";
import { capture, type YodobashiFailure } from "../src/collection";
import {
  ACTIVE_HISTORY,
  EMPTY_HISTORY,
  EXPIRATION,
  FORM,
  GOLD_POINT,
  ORIGIN,
  PASSWORD_AGAIN,
  accountPage,
} from "./markup";

const LOGIN = ORIGIN + "/yc/login/index.html";
const LOGIN_POST = ORIGIN + "/yc/login/action.html";
const ACCOUNT = ORIGIN + "/yc/mypage/index.html";
const HISTORY = ORIGIN + "/yc/mypage/pointhistory/index.html";
const SHOP = "https://www.yodobashi.com/";

interface Answer {
  redirect?: string;
  status?: number;
  html?: string;
}
let signedIn = false;
/** What the login POST answers, and whether it opens a member session. */
let login: Answer & { accepted: boolean };
let account: Answer;
let history: Answer;
let form = FORM;
let posts: { url: string; body: string }[] = [];
let closed = 0;
const lines: string[] = [];

function answer(method: string, url: string, body: string): Answer {
  if (method === "POST") {
    posts.push({ url, body });
    signedIn = login.accepted;
    return login;
  }
  if (url === LOGIN) return { html: form };
  if (url === ACCOUNT) return signedIn ? account : { redirect: LOGIN };
  if (url === HISTORY) return signedIn ? history : { redirect: LOGIN };
  return { html: "<p>synthetic page</p>" };
}

const chrome = await chromium.launch({
  executablePath: process.env["CHROMIUM_PATH"] ?? chromium.executablePath(),
});
afterAll(() => chrome.close());

await mock.module("@cloudflare/puppeteer", () => ({
  default: {
    launch: async () => {
      const context = await chrome.newContext({ serviceWorkers: "block", offline: true });
      return {
        newPage: async () => {
          const page = await context.newPage();
          // Fetch pauses each redirect hop again. A Playwright route does not.
          const cdp = await context.newCDPSession(page);
          cdp.on("Fetch.requestPaused", ({ requestId, request }) => {
            const { redirect, status, html } = answer(
              request.method,
              request.url,
              request.postData ?? "",
            );
            const reply = cdp.send("Fetch.fulfillRequest", {
              requestId,
              responseCode: redirect ? 302 : (status ?? 200),
              responseHeaders: [
                redirect
                  ? { name: "location", value: redirect }
                  : { name: "content-type", value: "text/html; charset=utf-8" },
              ],
              body: redirect
                ? ""
                : Buffer.from("<!doctype html><meta charset=utf-8>" + html).toString("base64"),
            });
            // Closing the session can overtake the reply to a favicon request.
            reply.catch(() => {});
          });
          await cdp.send("Fetch.enable");
          return Object.assign(page, {
            setViewport: (size: { width: number; height: number }) => page.setViewportSize(size),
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
  signedIn = false;
  login = { accepted: true, redirect: ACCOUNT };
  account = { html: accountPage() };
  history = { html: EMPTY_HISTORY };
  form = FORM;
  posts = [];
  closed = 0;
  lines.length = 0;
});

function open(beforeLogin = async () => {}) {
  const trace = createTrace("yodobashi", "synthetic", {
    sink: { log: (line) => void lines.push(line), warn: (line) => void lines.push(line) },
  });
  return openSession(
    {} as BrowserRun,
    { memberId: "synthetic@example.invalid", password: "syntheticpassword", beforeLogin },
    trace,
  );
}

const code = (task: Promise<unknown>) =>
  task.then(
    () => "completed",
    (error: YodobashiFailure) => error.code,
  );

test("one submit reaches the dated balance and the empty history", async () => {
  let recorded = 0;
  const session = await open(async () => {
    expect(posts).toEqual([]);
    recorded++;
  });
  await session.signIn();
  expect(capture(await session.readBalance())).toBe(JSON.stringify(yodobashiFixture()));
  expect(await session.readHistory()).toBe("empty");
  await session.close();
  expect(recorded).toBe(1);
  expect(posts.map((post) => post.url)).toEqual([LOGIN_POST]);
  const sent = new URLSearchParams(posts[0]!.body);
  expect(Object.fromEntries(sent)).toEqual({
    postToken: "synthetic-token",
    loginType: "002",
    memberId: "synthetic@example.invalid",
    password: "syntheticpassword",
    mailAddress: "",
    login: "login",
  });
  expect(closed).toBe(1);
  expect(lines.length).toBeGreaterThan(0);
  expect(lines.join("\n")).not.toMatch(/synthetic@|syntheticpassword|synthetic-token|1200|2096/u);
});

test("another landing page after sign-in still ends on the account page", async () => {
  login = { accepted: true, redirect: SHOP };
  const session = await open();
  await session.signIn();
  expect(await session.readBalance()).toEqual(yodobashiFixture());
  expect(posts).toHaveLength(1);
  await session.close();
});

test("a sign-in that is not accepted stops after its one submit", async () => {
  const cases: [typeof login, string][] = [
    [{ accepted: false, redirect: LOGIN }, "login-unconfirmed"],
    [{ accepted: false, html: FORM + "<p>rejected</p>" }, "login-unconfirmed"],
    [{ accepted: false, redirect: SHOP }, "login-unconfirmed"],
    [{ accepted: false, html: "<p>認証コードを入力してください</p>" }, "verification-required"],
    [{ accepted: false, status: 403, html: "<p>Access Denied</p>" }, "access-refused"],
    [{ accepted: false, status: 500, html: "<p>error</p>" }, "login-unconfirmed"],
  ];
  for (const [response, reason] of cases) {
    posts = [];
    signedIn = false;
    login = response;
    const session = await open();
    expect(await code(session.signIn())).toBe(reason);
    expect(posts).toHaveLength(1);
    await session.close();
  }
});

test("nothing is submitted when the form differs or the attempt cannot be recorded", async () => {
  const replaced = (from: string, to: string) => {
    expect(FORM).toContain(from);
    return FORM.replace(from, to);
  };
  for (const [html, reason] of [
    [replaced("/yc/login/action.html", "/yc/other.html"), "login-form-unsupported"],
    [replaced('value="002" checked', 'value="002"'), "login-form-unsupported"],
    [replaced('value="003"', 'value="003" checked'), "login-form-unsupported"],
    [
      replaced('type="text" id="memberId"', 'type="hidden" id="memberId"'),
      "login-form-unsupported",
    ],
    [replaced("<strong>ログイン", "<strong>同意してログイン"), "login-form-unsupported"],
    [FORM + PASSWORD_AGAIN, "login-form-unsupported"],
    [FORM + '<iframe title="reCAPTCHA"></iframe>', "verification-required"],
  ] as const) {
    form = html;
    const session = await open();
    expect(await code(session.signIn())).toBe(reason);
    await session.close();
  }
  form = FORM;
  const session = await open(async () => {
    throw new Error("synthetic");
  });
  expect(await code(session.signIn())).toBe("login-unconfirmed");
  await session.close();
  expect(posts).toEqual([]);
});

test("a widget that shows more or less than one dated total is refused", async () => {
  const second = `<div class="gpUnit"><table><tr><th>期間限定ポイント</th>
    <td class="txtArea">${GOLD_POINT}${EXPIRATION}</td></tr></table></div>`;
  for (const html of [
    accountPage(GOLD_POINT, ""),
    accountPage(GOLD_POINT, `<div class="expiration"><span>2096年4月30日</span></div>`),
    accountPage(GOLD_POINT, EXPIRATION, second),
    accountPage(GOLD_POINT.replace("</div>", "うち期間限定 100</div>")),
    accountPage(GOLD_POINT.replace("<span", '<span style="display:none"')),
    "<p>1200 ゴールドポイント</p>",
  ]) {
    signedIn = false;
    account = { html };
    const session = await open();
    await session.signIn();
    expect(await code(session.readBalance())).toBe("balance-unsupported");
    await session.close();
  }
});

test("the history reports activity or why it is unknown and never submits again", async () => {
  for (const [response, state] of [
    [{ html: ACTIVE_HISTORY }, "activity"],
    [{ html: "<p>maintenance</p>" }, "unknown"],
    [{ status: 500, html: EMPTY_HISTORY }, "unknown"],
    [{ redirect: LOGIN }, "sign-in-required"],
    [{ html: PASSWORD_AGAIN }, "sign-in-required"],
  ] as const) {
    signedIn = false;
    posts = [];
    history = response;
    const session = await open();
    await session.signIn();
    expect(await session.readHistory()).toBe(state);
    expect(posts).toHaveLength(1);
    await session.close();
  }
  expect(lines.join("\n")).not.toContain("SYNTHETIC ROW");
});
