// Drives the real browser module against synthetic pages in an offline
// Chromium. Only the Browser Run launch and two Puppeteer names differ.
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { chromium } from "playwright";
import { createTrace } from "../../../packages/collector-diagnostics/src/trace";
import type { WesterFailure } from "../src/collection";
import { ERROR_PAGE, FORM, inquiryPage, westerFixture } from "./markup";

const ENTRY = "https://clubj.jr-odekake.net/shared/pc/login1.do";
const AUTHORIZE = "https://auth.westjr.co.jp/oauth2/v1/authorization";
const LOGIN = "https://auth.westjr.co.jp/web/v1/login";
const LOGIN_POST = LOGIN + "/do_login";
const ACCEPT = "https://clubj.jr-odekake.net/shared/pc/authacceptance.do";
const INQUIRY = "https://icoca.jr-odekake.net/pc/pointref.do";
/** The portal's own hop: the page's script opens the next address on load. */
const hop = (to: string) =>
  `<form name="f"><input type="hidden" name="u" value="${to}"></form>
   <script>addEventListener("load", () => { location.href = document.f.u.value; });</script>`;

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
let closed = 0;
let tabFails = false;
const lines: string[] = [];
/** Each test replaces the answers it needs. */
let answers: Record<string, Reply> = {};

await mock.module("@cloudflare/puppeteer", () => ({
  default: {
    launch: async () => {
      const context = await chrome.newContext({ serviceWorkers: "block", offline: true });
      return {
        newPage: async () => {
          if (tabFails) throw new Error("synthetic");
          const page = await context.newPage();
          // Fetch pauses each redirect hop again. A Playwright route does not.
          const cdp = await context.newCDPSession(page);
          cdp.on("Fetch.requestPaused", ({ requestId, request }) => {
            const url = request.url.split("?")[0]!;
            if (request.method !== "GET")
              posts.push({ url, body: new URLSearchParams(request.postData ?? "") });
            const { path, html = "", status = 200 } = answers[url] ?? { status: 404 };
            const reply = cdp.send("Fetch.fulfillRequest", {
              requestId,
              responseCode: path === undefined ? status : 302,
              responseHeaders: [
                path === undefined
                  ? { name: "content-type", value: "text/html; charset=utf-8" }
                  : { name: "location", value: path },
              ],
              body: Buffer.from("<!doctype html><meta charset=utf-8>" + html).toString("base64"),
            });
            // Closing the session can overtake the reply to a favicon request.
            reply.catch(() => {});
          });
          await cdp.send("Fetch.enable");
          const waitForFunction = page.waitForFunction.bind(page);
          return Object.assign(page, {
            setViewport: (size: { width: number; height: number }) => page.setViewportSize(size),
            // Playwright takes the page function's argument before its options.
            waitForFunction: (task: () => unknown, options: object) =>
              waitForFunction(task, undefined, options),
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
  tabFails = false;
  lines.length = 0;
  answers = {
    [ENTRY]: { html: hop(AUTHORIZE + "?code_challenge=one-time-value") },
    [AUTHORIZE]: { path: LOGIN },
    [LOGIN]: { html: FORM },
    [LOGIN_POST]: { path: ACCEPT + "?code=one-time-value" },
    [ACCEPT]: { html: hop(INQUIRY) },
    [INQUIRY]: { html: inquiryPage() },
  };
});

function open(beforeLogin = async () => {}) {
  const trace = createTrace("wester-points", "synthetic", {
    sink: { log: (line) => void lines.push(line), warn: (line) => void lines.push(line) },
  });
  return openSession(
    {} as BrowserRun,
    { westerId: "900000000001", password: "synthetic", beforeLogin },
    trace,
  );
}

const code = (task: Promise<unknown>) =>
  task.then(
    () => "completed",
    (error: WesterFailure) => error.code,
  );

test("one sign-in crosses the three hosts and reads the balances without the name", async () => {
  let recorded = 0;
  const session = await open(async () => {
    expect(posts).toEqual([]);
    recorded++;
  });
  await session.signIn();
  expect(await session.read()).toEqual(westerFixture());
  await session.close();
  expect(recorded).toBe(1);
  expect(posts.map((post) => post.url)).toEqual([LOGIN_POST]);
  expect(posts[0]!.body.get("westerId")).toBe("900000000001");
  expect(posts[0]!.body.get("password")).toBe("synthetic");
  expect(closed).toBe(1);
  const log = lines.join("\n");
  expect(log).toContain("login1.do");
  expect(log).not.toMatch(/900000000001|one-time-value|架空|1200/u);
});

test("a sign-in that does not reach the inquiry stops after one submit with its reason", async () => {
  for (const [change, reason] of [
    [{ [LOGIN_POST]: { html: FORM + "<p>IDまたはパスワードが違います</p>" } }, "login-unconfirmed"],
    [{ [LOGIN_POST]: { html: "<p>認証コードを入力してください</p>" } }, "verification-required"],
    [{ [LOGIN_POST]: { html: '<input autocomplete="one-time-code">' } }, "verification-required"],
    [
      { [LOGIN_POST]: { html: '<form id="loginForm"><p>本人確認</p><input name="code"></form>' } },
      "verification-required",
    ],
    [{ [ACCEPT]: { html: ERROR_PAGE } }, "navigation-failed"],
    [{ [INQUIRY]: { html: ERROR_PAGE } }, "navigation-failed"],
  ] as [Record<string, Reply>, string][]) {
    posts = [];
    const kept = answers;
    answers = { ...answers, ...change };
    const session = await open();
    expect(await code(session.signIn())).toBe(reason);
    expect(posts).toHaveLength(1);
    await session.close();
    answers = kept;
  }
});

test("an unfamiliar form, a refused page or an unrecorded attempt posts nothing", async () => {
  for (const [entry, form] of [
    [{ html: hop(AUTHORIZE) }, FORM.replace('type="password"', 'type="text"')],
    [{ html: hop(AUTHORIZE) }, FORM.replace('"loginAction()"', '"otherAction()"')],
    [{ html: hop(AUTHORIZE) }, FORM.replace('action="/"', 'action="https://other.invalid/"')],
    [{ html: "", status: 403 }, FORM],
  ] as [Reply, string][]) {
    answers = { ...answers, [ENTRY]: entry, [LOGIN]: { html: form } };
    const session = await open();
    expect(await code(session.signIn())).toBe("login-form-unsupported");
    await session.close();
  }
  const captcha = '<iframe title="reCAPTCHA" width="300" height="80"></iframe>';
  // A challenge that loads late is seen by the check before the button.
  for (const html of [
    captcha + FORM,
    FORM +
      `<script>document.getElementById("textPassword").addEventListener("input", () => {
        if (!document.querySelector("iframe")) document.body.insertAdjacentHTML("beforeend", '${captcha}');
      });</script>`,
  ]) {
    answers = { ...answers, [ENTRY]: { html: hop(AUTHORIZE) }, [LOGIN]: { html } };
    const session = await open();
    expect(await code(session.signIn())).toBe("verification-required");
    await session.close();
  }
  // The iframe without a title appears while the attempt is recorded.
  const LATE =
    FORM +
    `<script>document.getElementById("textPassword").addEventListener("input", (event) => {
    if (event.target.value.length === 9 && !document.querySelector("iframe")) setTimeout(() => document.body.insertAdjacentHTML(
      "beforeend", '<iframe src="https://challenges.cloudflare.com/x" width="300" height="80"></iframe>'), 300);
  });</script>`;
  answers = { ...answers, [LOGIN]: { html: LATE } };
  const late = await open(() => new Promise((resolve) => setTimeout(resolve, 600)));
  expect(await code(late.signIn())).toBe("verification-required");
  await late.close();
  answers = { ...answers, [ENTRY]: { html: hop(AUTHORIZE) }, [LOGIN]: { html: FORM } };
  const session = await open(async () => {
    throw new Error("synthetic");
  });
  expect(await code(session.signIn())).toBe("login-unconfirmed");
  await session.close();
  expect(posts).toEqual([]);
});

describe("what this collector does not read yet has a reason of its own", () => {
  const { sections } = westerFixture();
  const [total, basic, limited] = sections as [
    (typeof sections)[0],
    (typeof sections)[0],
    (typeof sections)[0],
  ];
  const positive = { ...limited, rows: [["現在のポイント合計", "30ポイント"]] };
  const dated = {
    ...limited,
    rows: [...limited.rows, ["2096/03/31 までの有効ポイント", "30ポイント"]],
  };
  const amount = "<table><tr><td>2096/03/31</td><td>30 ポイント</td></tr></table>";
  const charge = `<h3>チャージ専用ポイント</h3>${amount}`;
  const page = inquiryPage();
  const before = (mark: string, html: string) => page.replace(mark, html + mark);
  test.each([
    [inquiryPage([total, basic, positive]), "limited-points"],
    [inquiryPage([total, basic, dated]), "limited-points"],
    [page.replace(/(id="kigenDiv"[\s\S]*?<\/td>)/u, "$1<td>30 ポイント</td>"), "limited-points"],
    [inquiryPage(sections, "", amount), "limited-points"],
    [inquiryPage([total, basic, positive], "", amount), "limited-points"],
    [inquiryPage(sections, "", "<p>2096/03/31 30 ポイント</p>"), "unknown-section"],
    [inquiryPage(sections, charge), "unknown-section"],
    [inquiryPage(sections, "<p>チャージ 専用 5 P</p>"), "unknown-section"],
    [inquiryPage(sections, "<p>2097/01/31 まで有効 30P</p>"), "unknown-section"],
    [before("（当月", "30ポイント"), "unknown-section"],
    [before("架空 会員", "30"), "unknown-section"],
    [
      before('<table class="typeB', page.match(/<table class="typeB[\s\S]*?<\/table>/u)![0]),
      "unknown-section",
    ],
    [inquiryPage(sections, "<p>失効予定ポイント 5</p>"), "unknown-section"],
    [inquiryPage(sections, "<h3>架空の別区分</h3>"), "unknown-section"],
    [inquiryPage(sections, "<h4>架空の別区分</h4>"), "unknown-section"],
    [before("</main>", `<div class="content">${charge}</div>`), "unknown-section"],
    [before('<div class="content">', "<h3>架空の別区分</h3>"), "unknown-section"],
    [before('<div class="content">', amount), "unknown-section"],
    [before("<h2>", amount), "unknown-section"],
    [page.replace("<h3>基本ポイント</h3>", ""), "inquiry-unsupported"],
    [before("<h3>基本ポイント</h3>", amount), "inquiry-unsupported"],
    [page.replace(/<div id="kigenDiv"[\s\S]*?<\/div>/u, ""), "inquiry-unsupported"],
    [
      page.replace(/<h3>期間[\s\S]*?<\/h3>/u, "$&<table class='typeP'></table>"),
      "inquiry-unsupported",
    ],
  ] as [string, string][])("layout %#", async (html, reason) => {
    answers = { ...answers, [INQUIRY]: { html } };
    const session = await open();
    await session.signIn();
    expect(await code(session.read())).toBe(reason);
    await session.close();
  });
});

test("a browser without a tab is closed again", async () => {
  tabFails = true;
  expect(await code(open())).toBe("browser-unavailable");
  expect(closed).toBe(1);
});
