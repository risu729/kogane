// Drives the real browser module against synthetic pages in an offline
// Chromium. Only the Browser Run launch and two Puppeteer names differ.
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { chromium, type Page } from "playwright";
import { createTrace } from "../../../packages/collector-diagnostics/src/trace";
import { traceText } from "../../../packages/collector-diagnostics/test/trace-text";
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
let interceptable = true;
let tab: Page;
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
          tab = page;
          // Fetch pauses each redirect hop again. A Playwright route does not.
          const cdp = await context.newCDPSession(page);
          let intercept: ((request: object) => void) | undefined;
          cdp.on("Fetch.requestPaused", ({ requestId, request }) => {
            // Closing the session can overtake the reply to a favicon request.
            const refuse = () =>
              cdp.send("Fetch.failRequest", { requestId, errorReason: "Aborted" }).catch(() => {});
            const respond = async () => {
              const url = request.url.split("?")[0]!;
              if (request.method !== "GET")
                posts.push({ url, body: new URLSearchParams(request.postData ?? "") });
              const { path, html = "", status = 200 } = answers[url] ?? { status: 404 };
              await cdp
                .send("Fetch.fulfillRequest", {
                  requestId,
                  responseCode: path === undefined ? status : 302,
                  responseHeaders: [
                    path === undefined
                      ? { name: "content-type", value: "text/html; charset=utf-8" }
                      : { name: "location", value: path },
                  ],
                  body: Buffer.from("<!doctype html><meta charset=utf-8>" + html).toString(
                    "base64",
                  ),
                })
                .catch(() => {});
            };
            if (!intercepting) return void respond();
            // Puppeteer's request, as far as the guard uses it.
            intercept!({
              url: () => request.url,
              method: () => request.method,
              redirectChain: () => [],
              continue: respond,
              abort: refuse,
            });
          });
          await cdp.send("Fetch.enable");
          const waitForFunction = page.waitForFunction.bind(page);
          const on = page.on.bind(page) as (event: string, task: unknown) => unknown;
          let intercepting = false;
          return Object.assign(page, {
            setBypassServiceWorker: async () => {},
            setRequestInterception: async (value: boolean) => {
              if (!interceptable) throw new Error("synthetic");
              intercepting = value;
            },
            on: (event: string, task: (request: object) => void) => {
              if (event !== "request") return on(event, task);
              intercept = task;
            },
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
  interceptable = true;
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

function open(beforeLogin = async () => {}, password = "synthetic", westerId = "900000000001") {
  const trace = createTrace("wester-points", "synthetic", {
    sink: { log: (line) => void lines.push(line), warn: (line) => void lines.push(line) },
  });
  return openSession({} as BrowserRun, { westerId, password, beforeLogin }, trace);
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
  const log = traceText(lines);
  expect(log).toContain("login1.do");
  expect(log).not.toMatch(/900000000001|one-time-value|架空|1200/u);
});

describe("a sign-in that does not reach the inquiry stops after one submit with its reason", () => {
  test.each([
    [{ [LOGIN_POST]: { html: FORM + "<p>IDまたはパスワードが違います</p>" } }, "login-unconfirmed"],
    [{ [LOGIN_POST]: { html: "<p>認証コードを入力してください</p>" } }, "verification-required"],
    [{ [LOGIN_POST]: { html: '<input autocomplete="one-time-code">' } }, "verification-required"],
    [
      { [LOGIN_POST]: { html: '<form id="loginForm"><p>本人確認</p><input name="code"></form>' } },
      "verification-required",
    ],
    [{ [ACCEPT]: { html: ERROR_PAGE } }, "navigation-failed"],
    [{ [INQUIRY]: { html: ERROR_PAGE } }, "navigation-failed"],
  ] as [Record<string, Reply>, string][])("answer %#", async (change, reason) => {
    answers = { ...answers, ...change };
    const session = await open();
    expect(await code(session.signIn())).toBe(reason);
    expect(posts).toHaveLength(1);
    await session.close();
  });
});

describe("the sign-in is sent once, whatever the answer does", () => {
  test.each([
    ["a reload", "<script>location.reload();</script>"],
    [
      "a second form",
      `<form id="f" method="post" action="/web/v1/login/do_login?again"><input name="password" value="x"></form>
      <script>document.getElementById("f").submit();</script>`,
    ],
  ])("%s", async (_, html) => {
    answers = { ...answers, [LOGIN_POST]: { html } };
    const session = await open();
    expect(await code(session.signIn())).toBe("login-unconfirmed");
    expect(posts.map((post) => post.url)).toEqual([LOGIN_POST]);
    expect(lines.join("\n")).toContain("login-repeats-blocked");
    await session.close();
  });

  test("a browser that cannot hold a request back posts nothing", async () => {
    interceptable = false;
    const session = await open();
    expect(await code(session.signIn())).toBe("login-form-unsupported");
    // The guard comes before the first page, so not even that one was opened.
    expect(tab.url()).toBe("about:blank");
    expect(posts).toEqual([]);
    await session.close();
  });

  test("a login that the form can't take starts no browser", async () => {
    for (const password of ["", "synthetic\n"])
      expect(await code(open(undefined, password))).toBe("login-unsupported");
    for (const westerId of ["", "synthetic@example.invalid", "90000000000", "900000000001\n"])
      expect(await code(open(undefined, undefined, westerId))).toBe("login-unsupported");
    expect(closed).toBe(0);
  });
});

describe("an unfamiliar form, a refused page, a challenge or an unrecorded attempt posts nothing", () => {
  const captcha = '<iframe title="reCAPTCHA" width="300" height="80"></iframe>';
  const typed = `<script>document.getElementById("textPassword").addEventListener("input", () => {
    if (!document.querySelector("iframe")) document.body.insertAdjacentHTML("beforeend", '${captcha}');
  });</script>`;
  test.each([
    [
      { [LOGIN]: { html: FORM.replace('type="password"', 'type="text"') } },
      "login-form-unsupported",
    ],
    [
      { [LOGIN]: { html: FORM.replace('"loginAction()"', '"otherAction()"') } },
      "login-form-unsupported",
    ],
    [
      { [LOGIN]: { html: FORM.replace('action="/"', 'action="https://other.invalid/"') } },
      "login-form-unsupported",
    ],
    [
      { [LOGIN]: { html: FORM.replace('method="post"', 'method="post" enctype="text/plain"') } },
      "login-form-unsupported",
    ],
    [{ [ENTRY]: { html: "", status: 403 } }, "login-form-unsupported"],
    [{ [LOGIN]: { html: captcha + FORM } }, "verification-required"],
    [{ [LOGIN]: { html: FORM + typed } }, "verification-required"],
  ] as [Record<string, Reply>, string][])("page %#", async (change, reason) => {
    answers = { ...answers, ...change };
    const session = await open(async () => {
      throw new Error("the attempt must not be recorded");
    });
    expect(await code(session.signIn())).toBe(reason);
    await session.close();
    expect(posts).toEqual([]);
  });

  test("a challenge that appears while the attempt is recorded", async () => {
    let recorded = 0;
    const session = await open(async () => {
      recorded++;
      // Known by its address only: it has no title.
      await tab.evaluate(() =>
        document.body.insertAdjacentHTML(
          "beforeend",
          '<iframe src="https://challenges.cloudflare.com/x" width="300" height="80"></iframe>',
        ),
      );
    });
    expect(await code(session.signIn())).toBe("verification-required");
    await session.close();
    expect(recorded).toBe(1);
    expect(posts).toEqual([]);
  });

  test("an attempt that could not be recorded", async () => {
    const session = await open(async () => {
      throw new Error("synthetic");
    });
    expect(await code(session.signIn())).toBe("login-unconfirmed");
    await session.close();
    expect(posts).toEqual([]);
  });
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
    [
      inquiryPage([total, basic, { ...limited, rows: [["ポイント合計", "0ポイント"]] }]),
      "inquiry-unsupported",
    ],
    [
      inquiryPage([total, basic, { ...limited, rows: [["現在のポイント合計", "0P"]] }]),
      "inquiry-unsupported",
    ],
    [
      inquiryPage([total, basic, { ...limited, rows: [["対象のポイントはありません", ""]] }]),
      "inquiry-unsupported",
    ],
    [
      inquiryPage([
        total,
        basic,
        { ...limited, rows: [["2096/03/31 までの有効ポイント", "0ポイント"]] },
      ]),
      "inquiry-unsupported",
    ],
    [
      inquiryPage([total, basic, { ...limited, rows: [["現在のポイント合計", "1,000ポイント"]] }]),
      "limited-points",
    ],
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
