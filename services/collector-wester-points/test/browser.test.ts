// Drives the real browser module against synthetic pages in an offline
// Chromium. The signature is made up. Only the Browser Run launch and a few
// Puppeteer names differ.
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { chromium, type Page } from "playwright";
import type { SignPasskey } from "../../../packages/collection/src/passkey";
import { createTrace } from "../../../packages/collector-diagnostics/src/trace";
import { traceText } from "../../../packages/collector-diagnostics/test/trace-text";
import { WesterFailure } from "../src/collection";
import {
  ERROR_PAGE,
  LOGIN_PAGE,
  historyPage,
  inquiryPage,
  westerFixture,
  westerHistoryMonth,
} from "./markup";

const ENTRY = "https://clubj.jr-odekake.net/shared/pc/login1.do";
const AUTHORIZE = "https://auth.westjr.co.jp/oauth2/v1/authorization";
const LOGIN = "https://auth.westjr.co.jp/web/v1/login";
const LOGIN_POST = LOGIN + "/do_login_passkey";
const ACCEPT = "https://clubj.jr-odekake.net/shared/pc/authacceptance.do";
const INQUIRY = "https://icoca.jr-odekake.net/pc/pointref.do";
const SEARCH = "https://icoca.jr-odekake.net/pc/pointref_search.do";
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
let asked: Parameters<SignPasskey>[0][] = [];
let launchedWith: unknown;
let closed = 0;
let closeDelay = 0;
let tabFails = false;
let interceptable = true;
let tab: Page;
const lines: string[] = [];
/** Each test replaces the answers it needs. A search answers by its month. */
let answers: Record<string, Reply | ((body: URLSearchParams) => Reply)> = {};

await mock.module("@cloudflare/puppeteer", () => ({
  default: {
    launch: async (_binding: unknown, options: unknown) => {
      launchedWith = options;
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
              const answer = answers[url] ?? { status: 404 };
              const {
                path,
                html = "",
                status = 200,
              } = typeof answer === "function" ? answer(posts.at(-1)!.body) : answer;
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
              postData: () => request.postData,
              hasPostData: () => request.hasPostData ?? false,
              redirectChain: () => [],
              continue: respond,
              abort: refuse,
            });
          });
          await cdp.send("Fetch.enable");
          const waitForFunction = page.waitForFunction.bind(page);
          const on = page.on.bind(page) as (event: string, task: unknown) => unknown;
          let intercepting = false;
          // A hosted browser has no passkey of its own to offer.
          await page.addInitScript(() => {
            PublicKeyCredential.isConditionalMediationAvailable = async () => false;
          });
          return Object.assign(page, {
            createCDPSession: () => context.newCDPSession(page),
            evaluateOnNewDocument: (task: (...given: unknown[]) => void, ...given: unknown[]) =>
              page.addInitScript(`(${task.toString()})(...${JSON.stringify(given)})`),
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
          await Bun.sleep(closeDelay);
          await context.close();
        },
      };
    },
  },
}));
const { openSession } = await import("../src/browser");

beforeEach(() => {
  posts = [];
  asked = [];
  closed = 0;
  closeDelay = 0;
  tabFails = false;
  interceptable = true;
  lines.length = 0;
  answers = {
    [ENTRY]: { html: hop(AUTHORIZE + "?code_challenge=one-time-value") },
    [AUTHORIZE]: { path: LOGIN },
    [LOGIN]: { html: LOGIN_PAGE },
    [LOGIN_POST]: { path: ACCEPT + "?code=one-time-value" },
    [ACCEPT]: { html: hop(INQUIRY) },
    [INQUIRY]: { html: inquiryPage() },
  };
});

const text = (value: string) => Buffer.from(value).toString("base64url");
const signs: SignPasskey = async (request) => {
  asked.push(request);
  return {
    credentialId: text("synthetic-credential"),
    clientDataJSON: text("synthetic-client-data"),
    authenticatorData: text("synthetic-authenticator"),
    signature: Buffer.alloc(70, 0xfb).toString("base64url"),
    userHandle: text("synthetic-user"),
  };
};

function open(beforeLogin = async () => {}, sign = signs) {
  const trace = createTrace("wester-points", "synthetic", {
    sink: { log: (line) => void lines.push(line), warn: (line) => void lines.push(line) },
  });
  return openSession({} as BrowserRun, { sign, beforeLogin }, trace, 2_000);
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
  expect(posts[0]!.body.get("answer")).toContain(text("synthetic-credential"));
  expect(asked).toEqual([
    {
      origin: "https://auth.westjr.co.jp",
      request: {
        challenge: Buffer.alloc(32, 7).toString("base64url"),
        rpId: "auth.westjr.co.jp",
        allowCredentials: [],
        userVerification: "required",
      },
    },
  ]);
  expect(closed).toBe(1);
  // The vault may take longer than a browser waits for a command by default.
  expect(launchedWith).toEqual({ keep_alive: 120_000 });
  const log = traceText(lines);
  expect(log).toContain("login1.do");
  expect(log).not.toMatch(/c3ludGhldGlj|one-time-value|架空|1200/u);
});

describe("a sign-in that does not reach the inquiry stops after one submit with its reason", () => {
  test.each([
    [{ [LOGIN_POST]: { html: LOGIN_PAGE + "<p>ログインできません</p>" } }, "login-unconfirmed"],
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
      `<form id="f" method="post" action="/web/v1/login/again"><input name="v" value="${Buffer.alloc(70, 0xfb).toString("base64url")}"></form>
      <script>document.getElementById("f").submit();</script>`,
    ],
  ])("%s", async (_, html) => {
    answers = { ...answers, [LOGIN_POST]: { html } };
    const session = await open();
    expect(await code(session.signIn())).toBe("login-unconfirmed");
    expect(posts.map((post) => post.url)).toEqual([LOGIN_POST]);
    expect(lines.join("\n")).toContain("login-posts-stopped");
    await session.close();
  });

  test("a browser that cannot hold a request back posts nothing", async () => {
    interceptable = false;
    expect(await code(open())).toBe("browser-unavailable");
    // The guard comes before the first page, so not even that one was opened.
    expect(tab.url()).toBe("about:blank");
    expect(posts).toEqual([]);
    expect(closed).toBe(1);
  });
});

describe("an unfamiliar form, a refused page, a challenge or an unrecorded attempt posts nothing", () => {
  const captcha = '<iframe title="reCAPTCHA" width="300" height="80"></iframe>';
  test.each([
    [
      { [LOGIN]: { html: LOGIN_PAGE.replace('type="password"', 'type="text"') } },
      "login-form-unsupported",
    ],
    [
      { [LOGIN]: { html: LOGIN_PAGE.replace('maxlength="12"', 'value="synthetic"') } },
      "login-form-unsupported",
    ],
    [{ [ENTRY]: { html: "", status: 403 } }, "login-form-unsupported"],
    [{ [LOGIN]: { html: captcha + LOGIN_PAGE } }, "verification-required"],
  ] as [Record<string, Reply>, string][])("page %#", async (change, reason) => {
    answers = { ...answers, ...change };
    const session = await open(async () => {
      throw new Error("the attempt must not be recorded");
    });
    expect(await code(session.signIn())).toBe(reason);
    await session.close();
    expect([asked, posts]).toEqual([[], []]);
  });

  test("a challenge that appears while the signature is made", async () => {
    let recorded = 0;
    const count = async () => void recorded++;
    const session = await open(count, async (request) => {
      // Known by its address only: it has no title.
      await tab.evaluate(() =>
        document.body.insertAdjacentHTML(
          "beforeend",
          '<iframe src="https://challenges.cloudflare.com/x" width="300" height="80"></iframe>',
        ),
      );
      return signs(request);
    });
    expect(await code(session.signIn())).toBe("verification-required");
    await session.close();
    expect(recorded).toBe(0);
    expect(posts).toEqual([]);
  });

  test("an attempt that could not be recorded", async () => {
    const session = await open(async () => {
      throw new Error("synthetic");
    });
    expect(await code(session.signIn())).toBe("login-not-submitted");
    await session.close();
    expect(posts).toEqual([]);
  });

  test("a page that no longer waits for the signature", async () => {
    const session = await open(undefined, async (request) => {
      await tab.evaluate("waiting.abort()");
      return signs(request);
    });
    expect(await code(session.signIn())).toBe("login-not-submitted");
    await session.close();
    expect(posts).toEqual([]);
  });

  test("a signature that is not given keeps its own reason", async () => {
    const session = await open(undefined, async () => {
      throw new WesterFailure("login-refused");
    });
    expect(await code(session.signIn())).toBe("login-refused");
    await session.close();
    expect(posts).toEqual([]);
  });

  test("a run that ends while the signature is made or recorded", async () => {
    closeDelay = 1_000;
    let close: Promise<void> | undefined;
    const end = () => {
      close = session.close();
    };
    let session = await open(undefined, async (request) => {
      end();
      return signs(request);
    });
    expect(await code(session.signIn())).toBe("login-not-submitted");
    await close;
    session = await open(async () => end());
    expect(await code(session.signIn())).toBe("login-not-submitted");
    await close;
    expect(posts).toEqual([]);
  });
});

test("a dialog after the sign-in does not hold the run", async () => {
  answers[LOGIN_POST] = { html: `<script>alert("synthetic")</script>` + hop(ACCEPT) };
  const session = await open();
  await session.signIn();
  await session.close();
  expect(posts).toHaveLength(1);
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

describe("the history", () => {
  const { rows } = westerHistoryMonth();
  const signedIn = async () => {
    const session = await open();
    await session.signIn();
    return session;
  };

  test("is searched month by month with the page's own form", async () => {
    answers[SEARCH] = (body) => {
      const month = body.get("ymref")!;
      return { html: historyPage(month, month === "209602" ? rows : []) };
    };
    const session = await signedIn();
    expect(await session.read()).toEqual(westerFixture());
    // The first search starts from the inquiry, the next ones from a result.
    expect(await session.readMonth("2096-03")).toEqual([]);
    expect(await session.readMonth("2096-02")).toEqual(rows);
    expect(await session.readMonth("2096-03")).toEqual([]);
    expect(await code(session.readMonth("2095-01"))).toBe("history-unavailable");
    await session.close();
    expect(posts.slice(1).map(({ url, body }) => [url, body.get("ymref")])).toEqual([
      [SEARCH, "209603"],
      [SEARCH, "209602"],
      [SEARCH, "209603"],
    ]);
    expect(traceText(lines)).not.toMatch(/架空|300 P/u);
  });

  const page = historyPage("209602", rows);
  test.each([
    [{ html: ERROR_PAGE }, "history-unsupported"],
    [{ html: page, status: 503 }, "history-unavailable"],
    // Another month than the one asked for.
    [{ html: historyPage("209603", rows) }, "history-unsupported"],
    // Neither rows nor the sentence that denies them.
    [{ html: inquiryPage().replace('"209602"', '"209602" selected') }, "history-unsupported"],
    [
      { html: page.replace('<div class="content">', '$&<div class="noData">架空のお知らせ</div>') },
      "history-unsupported",
    ],
    [
      { html: historyPage("209602", []).replace("検索されませんでした", "表示できません") },
      "history-unsupported",
    ],
    [{ html: page.replace("<th>備考</th>", "<th>架空</th>") }, "history-unsupported"],
    [{ html: page.replace("<td>架空の店</td>", "") }, "history-unsupported"],
    [{ html: page.replace('class="typeE tableFixed"', 'class="typeX"') }, "history-unsupported"],
    [{ html: page.replaceAll(/<ul class="prevNext">.*?<\/ul>/gu, "") }, "history-unsupported"],
    [{ html: page.replaceAll("次へ&gt;", '<a href="#">次へ&gt;</a>') }, "history-paged"],
    [{ html: historyPage("209602", Array(100).fill(rows[0])) }, "history-paged"],
    [{ html: page.replaceAll("<li>次へ", "<li>2</li>$&") }, "history-paged"],
  ] as [Reply, string][])("refuses another answer %#", async (answer, reason) => {
    answers[SEARCH] = answer;
    const session = await signedIn();
    expect(await code(session.readMonth("2096-02"))).toBe(reason);
    await session.close();
  });

  test("99 rows are one page", async () => {
    const many = Array(99).fill(rows[0]);
    answers[SEARCH] = { html: historyPage("209602", many) };
    const session = await signedIn();
    expect(await session.readMonth("2096-02")).toEqual(many);
    await session.close();
  });

  test("a result that is left for the next month is not read as that month", async () => {
    answers[SEARCH] = { html: historyPage("209603", []) };
    const session = await signedIn();
    expect(await session.readMonth("2096-03")).toEqual([]);
    const { readHistory, searchMonth } = await import("../src/page");
    // The next answer is still on its way.
    await tab.evaluate("search = () => {}");
    expect(await tab.evaluate(searchMonth, "209602")).toBe("searched");
    expect(await tab.evaluate(readHistory, "209602")).toBe("history-unsupported");
    await session.close();
  });

  test("a page without the observed search posts nothing", async () => {
    for (const html of [
      inquiryPage().replace('name="Select"', 'name="Update"'),
      inquiryPage().replace('type="image"', 'type="button"'),
    ]) {
      answers[INQUIRY] = { html };
      posts = [];
      const session = await signedIn();
      expect(await code(session.readMonth("2096-02"))).toBe("history-unsupported");
      await session.close();
      expect(posts.map((post) => post.url)).toEqual([LOGIN_POST]);
    }
  });
});

test("a browser without a tab is closed again", async () => {
  tabFails = true;
  expect(await code(open())).toBe("browser-unavailable");
  expect(closed).toBe(1);
});
