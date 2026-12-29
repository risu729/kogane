// Drives the real browser module against synthetic pages in an offline
// Chromium. Only the Browser Run launch and a few Puppeteer names differ.
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { chromium } from "playwright";
import { createTrace } from "../../../packages/collector-diagnostics/src/trace";
import { traceText } from "../../../packages/collector-diagnostics/test/trace-text";
import { collect, type MufgCardFailure } from "../src/collection";
import {
  connection,
  detailPage,
  SUMMED_HOLDER,
  summedRow,
  sumRow,
  emptyPage,
  HOLDER,
  HOP,
  LOGIN,
  MEMBER,
  monthView,
  overviewPage,
  overviewView,
  usageRow,
} from "./markup";

const HOST = "https://www2.cr.mufg.jp/newsplus/";
const ACTION = HOST + "loginaction.html";
const HOME = HOST + "member";
const INQUIRY = "https://www2.mufgcard.com/inet/dy/meisaisyokai/";
/** Each check has its own marker. */
const checked = (body: URLSearchParams) =>
  body.get("webAddAuthVFlg") === "1" ? "errMsgberrMsga" : "errAAMsgberrAAMsga";

const chrome = await chromium.launch({
  executablePath: process.env["CHROMIUM_PATH"] ?? chromium.executablePath(),
});
afterAll(() => chrome.close());

interface Post {
  url: string;
  body: URLSearchParams;
  signsIn: boolean;
}
type Reply = string | { path: string } | { status: number; body?: string };
/** A request that gets no answer. */
const NEVER = "never";
/** An answer that comes after the wait has ended. */
const LATE = "late";
let posts: Post[] = [];
let refused = 0;
let closed = 0;
let tabFails = false;
let bypassed = false;
let tabs = () => 0;
const lines: string[] = [];
let structures: Record<string, unknown>[] = [];
/** Each test replaces the answers it needs. */
let check: (body: URLSearchParams) => Reply;
let pages: Record<string, Reply>;
let months: Record<string, string>;

function answer(url: URL, post: Post | null): Reply {
  if (url.href === ACTION && post) return post.signsIn ? pages[ACTION]! : check(post.body);
  if (url.href.startsWith(INQUIRY + "detail.html"))
    return (
      months[(post ? post.body : url.searchParams).get("selectdt")!] ??
      "通信エラーが発生いたしました"
    );
  return pages[url.href] ?? { status: 404 };
}

/** The shortest wait that a page answered locally still meets. */
const WAIT = 1_500;

await mock.module("@cloudflare/puppeteer", () => ({
  default: {
    launch: async () => {
      const context = await chrome.newContext({ serviceWorkers: "block", offline: true });
      tabs = () => context.pages().length;
      return {
        newPage: async () => {
          if (tabFails) throw new Error("synthetic");
          const page = await context.newPage();
          // Fetch pauses each redirect hop again. A Playwright route does not.
          const cdp = await context.newCDPSession(page);
          cdp.on("Fetch.requestPaused", async ({ requestId, request, resourceType }) => {
            const url = new URL(request.url);
            const isPost = request.method !== "GET";
            const post = isPost
              ? {
                  url: url.href,
                  body: new URLSearchParams(request.postData ?? ""),
                  signsIn: resourceType === "Document",
                }
              : null;
            if (post && url.href === ACTION) posts.push(post);
            const reply = answer(url, post);
            if (reply === NEVER) return;
            if (reply === LATE) await Bun.sleep(WAIT + 400);
            const html =
              reply === LATE
                ? "errAAMsgberrAAMsga"
                : typeof reply === "string"
                  ? reply
                  : "status" in reply
                    ? (reply.body ?? "")
                    : "";
            void cdp
              .send("Fetch.fulfillRequest", {
                requestId,
                responseCode:
                  typeof reply === "string" ? 200 : "path" in reply ? 302 : reply.status,
                responseHeaders: [
                  typeof reply !== "string" && "path" in reply
                    ? { name: "location", value: reply.path }
                    : { name: "content-type", value: "text/html; charset=utf-8" },
                ],
                body: Buffer.from("<!doctype html><meta charset=utf-8>" + html).toString("base64"),
              })
              // Closing the session can overtake the reply to a favicon request.
              .catch(() => {});
          });
          await cdp.send("Fetch.enable");
          const waitForFunction = page.waitForFunction.bind(page);
          const waitForNavigation = page.waitForNavigation.bind(page);
          return Object.assign(page, {
            setBypassServiceWorker: async (bypass: boolean) => {
              expect(page.url()).toBe("about:blank");
              bypassed = bypass;
            },
            setViewport: (size: { width: number; height: number }) => page.setViewportSize(size),
            createCDPSession: async () => {
              const guard = await context.newCDPSession(page);
              const send = guard.send.bind(guard) as (name: string, value?: object) => unknown;
              return Object.assign(guard, {
                send: (name: string, value?: object) => {
                  if (name === "Fetch.failRequest") refused++;
                  return send(name, value);
                },
              });
            },
            waitForNavigation: (options: object) =>
              waitForNavigation({ ...options, timeout: WAIT }),
            // Playwright takes the page function's argument before its options.
            waitForFunction: (task: () => unknown, options: object, argument?: unknown) =>
              waitForFunction(task, argument as undefined, { ...options, timeout: WAIT }),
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
  refused = 0;
  closed = 0;
  tabFails = false;
  bypassed = false;
  lines.length = 0;
  structures = [];
  check = checked;
  pages = {
    [HOST + "?cardBrand=0011"]: LOGIN,
    [ACTION]: { path: HOME },
    [HOME]: MEMBER,
    [HOST + "seamless_login.html?siteCd=0002"]: HOP,
    [INQUIRY + "index.html"]: overviewPage(),
  };
  months = {
    "209603": emptyPage("209603"),
    "209602": detailPage("209602"),
    "209601": detailPage("209601"),
    "209512": emptyPage("209512"),
  };
});

function open(beforeLogin = async () => {}) {
  const trace = createTrace("mufg-card", "synthetic", {
    sink: { log: (line) => void lines.push(line), warn: (line) => void lines.push(line) },
  });
  return openSession({} as BrowserRun, connection, trace, beforeLogin, (line) => {
    structures.push(line);
  });
}
async function member() {
  const session = await open();
  await session.signIn();
  return session;
}
const code = (task: Promise<unknown>) =>
  task.then(
    () => "completed",
    (error: MufgCardFailure) => error.code,
  );

test("one sign-in with the phone digits reads the overview, the bills and the open month", async () => {
  let recorded = 0;
  const startedAt = new Date().toISOString();
  const run = await collect(
    startedAt,
    connection,
    () =>
      open(async () => {
        expect(posts).toEqual([]);
        recorded++;
      }),
    true,
  );
  expect(recorded).toBe(1);
  expect(bypassed).toBe(true);
  expect(closed).toBe(1);
  expect(refused).toBe(0);
  expect(posts.map((post) => [post.signsIn, post.body.get("webAddAuthVFlg")])).toEqual([
    [false, "1"],
    [false, "2"],
    [true, null],
  ]);
  expect(posts[0]!.body.get("webPassword")).toBe(connection.password);
  expect(posts[1]!.body.has("webPassword")).toBe(false);
  expect(posts[2]!.body.get("webPassword")).toBe(connection.password);
  expect(posts[2]!.body.get("webAddAuthType")).toBe("3");
  expect(posts[2]!.body.get("webPhoneNum")).toBe(connection.phoneLast4);
  expect(posts[2]!.body.has("webBirthDay")).toBe(false);
  const { card } = connection;
  expect(run).toEqual({
    closeFailed: false,
    card: {
      card,
      overview: { body: JSON.stringify({ card, ...overviewView() }) },
      months: ["2096-02", "2096-01"].map((month) => ({
        month,
        result: { body: expect.any(String) },
      })),
      unconfirmed: [],
      checks: { otherMethods: "unused", revolving: "unused", unread: "unused" },
    },
  });
  const [first] = run.card.months;
  expect(JSON.parse((first!.result as { body: string }).body)).toEqual({ card, ...monthView() });
  expect(structures).toEqual([]);
  const log = traceText(lines);
  expect(log).toContain("detail.html");
  expect(log).not.toMatch(/syntheticuser|syntheticpass|7391|架空|2,400|9999|2096/u);
});

describe("a sign-in ends with its reason and is not repeated", () => {
  const MESSAGE = "架空の理由";
  test.each([
    ["login-rejected", 1, () => void (check = () => `errMsgb${MESSAGE}errMsga`)],
    [
      "login-rejected",
      2,
      () =>
        void (check = (body) =>
          body.get("webAddAuthVFlg") === "2" ? `errAAMsgb${MESSAGE}errAAMsga` : checked(body)),
    ],
    [
      "login-rejected",
      3,
      () =>
        void (pages[ACTION] = LOGIN.replace('style="display:none"><p></p>', `><p>${MESSAGE}</p>`)),
    ],
    [
      "verification-required",
      1,
      () => void (check = () => "errMsgb本人確認のため認証コードが必要ですerrMsga"),
    ],
    [
      "verification-required",
      3,
      () =>
        void (pages[ACTION] =
          `<p id="errorText1">${MESSAGE}</p><p>認証コードを入力してください</p>`),
    ],
    ["login-unconfirmed", 3, () => void (pages[ACTION] = { path: HOST + "?cardBrand=0011" })],
    ["login-unconfirmed", 3, () => void (pages[ACTION] = "<p>架空の案内</p>")],
    [
      "verification-required",
      3,
      () => void (pages[ACTION] = "<p>認証コードを入力してください</p>"),
    ],
    [
      "verification-required",
      3,
      () => void (pages[ACTION] = '<input autocomplete="one-time-code">'),
    ],
  ] as [string, number, () => void][])("%s after %d posts", async (reason, count, arrange) => {
    arrange();
    const session = await open();
    expect(await code(session.signIn())).toBe(reason);
    expect(posts).toHaveLength(count);
    await session.close();
    expect(lines.join("\n")).not.toContain(MESSAGE);
  });

  // The page takes a failed check for a passed one, and posts its form when the
  // answer has no marker. Neither may send the next secret.
  test.each([
    ["1", 1, { status: 503, body: "errMsgberrMsga" }],
    ["1", 1, { status: 307, body: "errMsgberrMsga" }],
    ["1", 1, ""],
    ["1", 1, NEVER],
    ["2", 2, { status: 503, body: "errAAMsgberrAAMsga" }],
    ["2", 2, ""],
    ["2", 2, NEVER],
  ] as [string, number, Reply][])(
    "check %s without a usable answer ends the sign-in after %d posts",
    async (flag, count, reply) => {
      check = (body) => (body.get("webAddAuthVFlg") === flag ? reply : checked(body));
      const session = await open();
      expect(await code(session.signIn())).toBe("login-unconfirmed");
      expect(posts).toHaveLength(count);
      expect(posts.some((post) => post.signsIn)).toBe(false);
      // A page that still waits for its answer can't be described.
      expect(structures).toMatchObject([
        { code: "login-unconfirmed", found: reply === NEVER ? "no-answer" : { frames: [] } },
      ]);
      await session.close();
    },
  );

  test.each([
    ["while the password is typed", "loginFormNavi", "input", true, []],
    ["after its first check", "submit1", "click", false, [false]],
    ["before its second check", "submit", "click", true, [false, true]],
    ["after its second check", "submit", "click", false, [false, false]],
  ] as const)(
    "a page that posts more than its checks %s is not trusted",
    async (_name, id, event, first, sent) => {
      pages[HOST + "?cardBrand=0011"] =
        LOGIN +
        `<script>
          function extra() { try { ask({ extra: "1", webAddAuthVFlg: "2" }, /$/); } catch {} }
          at("${id}").addEventListener("${event}", extra, ${first});
        </script>`;
      const session = await open();
      expect(await code(session.signIn())).toBe("login-unconfirmed");
      expect(posts.map((post) => post.body.has("extra"))).toEqual([...sent]);
      expect(posts.some((post) => post.signsIn)).toBe(false);
      await session.close();
    },
  );

  test("an answer that comes after the sign-in has failed lets no form post through", async () => {
    check = (body) => (body.get("webAddAuthVFlg") === "2" ? LATE : checked(body));
    const session = await open();
    expect(await code(session.signIn())).toBe("login-unconfirmed");
    await Bun.sleep(300);
    expect(refused).toBe(1);
    expect(posts.map((post) => post.signsIn)).toEqual([false, false]);
    await session.close();
  });

  test("a page that reloads itself after the post does not send the password again", async () => {
    pages[ACTION] = "<script>location.reload()</script>";
    const session = await open();
    expect(await code(session.signIn())).toBe("login-unconfirmed");
    expect(posts).toHaveLength(3);
    expect(refused).toBeGreaterThan(0);
    await session.close();
  });
});

test("an unfamiliar form, a challenge or an unrecorded attempt posts nothing", async () => {
  const captcha = '<iframe title="reCAPTCHA" width="300" height="80"></iframe>';
  for (const [html, reason] of [
    [LOGIN.replace('type="password"', 'type="text"'), "login-form-unsupported"],
    [LOGIN.replace('value="0011"', 'value="0012"'), "login-form-unsupported"],
    [LOGIN.replace('class="addAuthPU button00"', ""), "login-form-unsupported"],
    [
      LOGIN.replace('action="/newsplus', 'action="https://other.invalid/newsplus'),
      "login-form-unsupported",
    ],
    [
      LOGIN.replace('class="addAuthPU', 'formtarget="_blank" class="addAuthPU'),
      "login-form-unsupported",
    ],
    ['<base target="_blank">' + LOGIN, "login-form-unsupported"],
    [captcha + LOGIN, "verification-required"],
    [
      LOGIN +
        `<script>document.forms[0].webPassword.addEventListener("input", () => {
          if (!document.querySelector("iframe")) document.body.insertAdjacentHTML("beforeend", '${captcha}');
        });</script>`,
      "verification-required",
    ],
  ] as [string, string][]) {
    pages[HOST + "?cardBrand=0011"] = html;
    const session = await open();
    expect(await code(session.signIn())).toBe(reason);
    await session.close();
  }
  pages[HOST + "?cardBrand=0011"] = LOGIN;
  const session = await open(async () => {
    throw new Error("synthetic");
  });
  expect(await code(session.signIn())).toBe("login-unconfirmed");
  await session.close();
  expect(posts).toEqual([]);
}, 60_000);

test("a changed dialog stops before the further fact is sent", async () => {
  for (const html of [
    LOGIN.replace('maxlength="4"', 'maxlength="8"'),
    LOGIN.replace("電話番号下4桁", "電話番号下8桁"),
    LOGIN.replace("追加確認項目の入力", "架空の確認"),
    LOGIN.replace('class="addAuthLogin', 'formaction="https://other.invalid/" class="addAuthLogin'),
  ]) {
    posts = [];
    pages[HOST + "?cardBrand=0011"] = html;
    const session = await open();
    expect(await code(session.signIn())).toBe("login-form-unsupported");
    expect(posts).toHaveLength(1);
    await session.close();
  }
}, 60_000);

test("an inquiry page that does not open is not read", async () => {
  for (const change of [
    { [HOME]: MEMBER.replace("siteCd=0002", "siteCd=0003") },
    { [HOST + "seamless_login.html?siteCd=0002"]: "<p>架空</p>" },
    { [INQUIRY + "index.html"]: '<h1 class="h1">架空</h1>' },
  ]) {
    const kept = pages;
    pages = { ...pages, ...change };
    const session = await member();
    expect(await code(session.overview())).toBe("navigation-failed");
    await session.close();
    pages = kept;
  }
}, 60_000);

test("a code asked for in words is reported as a check", async () => {
  const text = "<p>本人確認</p><p>認証コードを入力してください</p>";
  const kept = pages;
  for (const change of [
    { [HOST + "seamless_login.html?siteCd=0002"]: text },
    { [INQUIRY + "index.html"]: text },
    { [INQUIRY + "index.html"]: '<h1 class="h1">請求額・利用明細照会</h1>' + text },
    { [HOME]: '<a href="/newsplus/logout.html">ログアウト</a>' + text },
  ]) {
    pages = { ...kept, ...change };
    const session = await member();
    expect(await code(session.overview())).toBe("verification-required");
    await session.close();
  }
  // The same words on a page that reads as expected ask for nothing.
  pages = { ...kept, [INQUIRY + "index.html"]: overviewPage() + "<p>本人確認について</p>" };
  const session = await member();
  expect((await session.overview()).view).toEqual(overviewView());
  await session.close();
}, 60_000);

test("a page that sends its form to another tab does not keep that tab", async () => {
  pages[HOST + "?cardBrand=0011"] =
    LOGIN +
    `<script>
      at("submit").addEventListener("click", () => { at("loginFormNaviPU").target = "_blank"; }, true);
    </script>`;
  const session = await open();
  expect(await code(session.signIn())).toBe("login-unconfirmed");
  expect(tabs()).toBe(1);
  await session.close();
});

test("a dialog does not hold up the pages", async () => {
  pages[HOME] = MEMBER + "<script>setTimeout(() => { alert('架空'); confirm('架空'); })</script>";
  const session = await member();
  expect((await session.overview()).view).toEqual(overviewView());
  await session.close();
});

test("the provider's notice of a cut connection is told apart from an unknown page", async () => {
  const notice = "<h1>エラー</h1><p>不正な架空を検知したため、\n通信を遮断しました。</p>";
  const kept = pages;
  pages = { ...kept, [ACTION]: notice };
  const session = await open();
  expect(await code(session.signIn())).toBe("access-refused");
  expect(posts).toHaveLength(3);
  await session.close();
  pages = { ...kept, [INQUIRY + "index.html"]: notice };
  const later = await member();
  expect(await code(later.overview())).toBe("access-refused");
  await later.close();
  pages = { ...kept, [ACTION]: "<p>不正な利用を検知した場合</p><p>通信を遮断しました</p>" };
  const other = await open();
  expect(await code(other.signIn())).toBe("login-unconfirmed");
  await other.close();
}, 60_000);

test("a CAPTCHA that a press puts into the page is reported as a check", async () => {
  pages[INQUIRY + "index.html"] =
    overviewPage() +
    `<script>
      addEventListener("click", (event) => {
        event.preventDefault();
        document.body.insertAdjacentHTML("beforeend", '<iframe title="reCAPTCHA"></iframe>');
      });
    </script>`;
  const session = await member();
  await session.overview();
  expect(await code(session.months())).toBe("verification-required");
  await session.close();
});

test("an overview of another card layout or number of bills is refused", async () => {
  for (const html of [
    overviewPage(undefined, undefined, "<tr><th>カード番号</th><td>別</td></tr>"),
    overviewPage(undefined, undefined, "<tr><td><select></select></td></tr>"),
    overviewPage([]),
  ]) {
    pages[INQUIRY + "index.html"] = html;
    const session = await member();
    expect(await code(session.overview())).toBe("inquiry-unsupported");
    await session.close();
  }
}, 60_000);

test("an overview has no points only when the page does not name them anywhere", async () => {
  const table = /<table><tr><th>交換可能ポイント<[\s\S]*?<\/table>/u;
  const without = overviewPage().replace(table, "");
  pages[INQUIRY + "index.html"] = without + '<a href="#" style="display:none">ポイント照会</a>';
  const session = await member();
  expect((await session.overview()).view).toEqual({ ...overviewView(), points: null });
  await session.close();
  const table1 = "<table><tr><th>交換可能ポイント</th><td>1ポイント</td></tr></table>";
  for (const rest of [
    '<a href="#">ポイント照会・交換</a>',
    "<button>ポイント<br>照会</button>",
    '<a href="#"><img alt="ポイント照会" width="9" height="9"></a>',
    "<dl><dt>交換可能ポイント（※）</dt><dd>1ポイント</dd></dl>",
    table1 + table1,
    "<table><tr><th>交換可能ポイント</th><td>1ポイント</td></tr><tr><td>架空</td></tr></table>",
  ]) {
    pages[INQUIRY + "index.html"] = without + rest;
    const refused = await member();
    expect(await code(refused.overview())).toBe("inquiry-unsupported");
    await refused.close();
    expect(structures.at(-1)).toMatchObject({ at: "read-overview", part: "points" });
  }
}, 60_000);

test("the revolving plan is unused only when the page says it is not registered", async () => {
  for (const [plan, answer] of [
    ["登録済", "in_use"],
    ["", "unreadable"],
    ["未確認", "unreadable"],
  ] as const) {
    pages[INQUIRY + "index.html"] = overviewPage(undefined, plan);
    const session = await member();
    expect((await session.overview()).revolving).toBe(answer);
    await session.close();
  }
  // The value in a row of its own.
  pages[INQUIRY + "index.html"] = overviewPage().replace(
    "<td>未登録</td></tr>",
    "</tr><tr><td>未登録</td></tr>",
  );
  const session = await member();
  expect(await session.overview()).toEqual({ view: overviewView(), revolving: "unreadable" });
  await session.close();
}, 60_000);

describe("a confirmed month", () => {
  const [line] = monthView().rows as [string[]];
  const one = (row: string) => ({ rows: HOLDER + row, total: "1,200円" });
  test.each([
    ["a second cardholder", { rows: HOLDER + usageRow(line) + HOLDER + usageRow(line) }],
    ["no cardholder line", { rows: usageRow(line) + usageRow(line) }],
    ["filled overseas cells", one(usageRow(line).replace('colspan="3"', "") + "<td></td>")],
    ["a further page", { after: '<a href="#">次へ</a>' }],
    ["an unknown total", { total: "－" }],
  ] as [string, object][])("%s is refused", async (_name, change) => {
    months["209602"] = detailPage("209602", change);
    const session = await member();
    await session.overview();
    await session.months();
    expect(await code(session.confirmed("2096-02"))).toBe("inquiry-unsupported");
    await session.close();
  });

  test("says when another payment method is billed", async () => {
    months["209602"] = detailPage("209602", { other: "架空払い" });
    const session = await member();
    await session.overview();
    expect(await session.months()).toEqual({
      unconfirmed: ["2096-03"],
      confirmed: ["2096-02", "2096-01", "2095-12"],
    });
    expect(await session.confirmed("2096-02")).toMatchObject({
      state: "bill",
      total: "2400",
      otherMethods: "in_use",
    });
    expect(await session.confirmed("2095-12")).toEqual({ state: "empty" });
    await session.close();
  });

  test("is stored as shown when its day and month note have other zeros", async () => {
    const [, place, count, installment, amount] = line;
    const row = usageRow(["2096/1/4", place!, count!, installment!, amount!, "０１月分"]);
    months["209602"] = detailPage("209602", one(row));
    const run = await collect(new Date().toISOString(), connection, () => open(), false);
    const { result } = run.card.months[0]!;
    expect("body" in result && JSON.parse(result.body).rows).toEqual([
      ["2096/1/4", place, count, installment, amount, "０１月分", "", "", "", ""],
    ]);
  });

  test("adds lines that lower the bill, also to a total below zero", async () => {
    const [day, place, count, installment] = line;
    const row = (amount: string) => usageRow([day!, place!, count!, installment!, amount, ""]);
    const rows = HOLDER + row("300") + row("-1,500");
    for (const [total, stored] of [
      ["-1,200円", true],
      ["1,200円", false],
    ] as const) {
      months["209602"] = detailPage("209602", { rows, total });
      const run = await collect(new Date().toISOString(), connection, () => open(), false);
      const { result } = run.card.months[0]!;
      if (!stored) expect(result).toEqual({ error: "total-mismatch" });
      else
        expect("body" in result && JSON.parse(result.body).rows).toEqual([
          [day, place, count, installment, "300", "", "", "", "", ""],
          [day, place, count, installment, "-1,500", "", "", "", "", ""],
        ]);
    }
  });

  describe("whose table names the card and adds the lines up", () => {
    const bought = (amount: string, user = "0000", day = "2096/01/04") =>
      summedRow([user, day, "架空ショップ", amount, ""]);
    const page = (rows: string, total = "1,200円") =>
      detailPage("209602", { summed: true, rows: SUMMED_HOLDER + rows, total });
    const read = async (html: string) => {
      months["209602"] = html;
      const run = await collect(new Date().toISOString(), connection, () => open(), false);
      return run.card.months[0]!.result;
    };

    test("is stored without the card and the sum", async () => {
      const lines = bought("1,500") + bought("-300", "0000", "2096/1/5");
      for (const sum of [sumRow("1,200"), sumRow("1,200", "", "【通常払い ご利用合計】")]) {
        const result = await read(page(lines + sum));
        expect("body" in result && JSON.parse(result.body)).toMatchObject({
          headers: [
            ["ご利用日", "ご利用店名", "ご利用金額（円）", "摘要"],
            ["海外ご利用店名/海外都市名", "現地通貨額", "通貨名称", "換算レート"],
          ],
          rows: [
            ["2096/01/04", "架空ショップ", "1,500", "", "", "", "", ""],
            ["2096/1/5", "架空ショップ", "-300", "", "", "", "", ""],
          ],
        });
        expect(JSON.stringify(result)).not.toContain("0000");
      }
    }, 60_000);

    test.each([
      ["no sum", "holder", bought("1,200")],
      ["another sum than its lines", "difference", bought("1,200") + sumRow("1,300")],
      ["a last line of another kind", "sum", bought("1,200") + sumRow("1,200", "", "架空手数料")],
      ["a number beside the sum", "remark", bought("1,200") + sumRow("1,200", "手数料９円")],
      ["a line after the sum", "line", bought("1,200") + sumRow("1,200") + bought("0")],
      ["lines of two cards", "line", bought("1,000") + bought("200", "0001") + sumRow("1,200")],
      ["a line without a card", "line", bought("1,200", "") + sumRow("1,200")],
      ["a line without a day", "line", bought("1,200", "0000", "") + sumRow("1,200")],
    ])("is refused with %s", async (_name, part, rows) => {
      expect(await read(page(rows))).toEqual({ error: "inquiry-unsupported" });
      expect(structures).toMatchObject([{ at: "read-month", part }]);
    });

    test("is refused when the bill is another amount", async () => {
      expect(await read(page(bought("1,200") + sumRow("1,200"), "1,300円"))).toEqual({
        error: "total-mismatch",
      });
    });
  });

  test("the page of another month than the one asked for is not read", async () => {
    months["209601"] = detailPage("209602");
    const session = await member();
    await session.overview();
    await session.months();
    expect(await code(session.confirmed("2096-01"))).toBe("navigation-failed");
    await session.close();
  });

  test.each([
    ["with a gap", (html: string) => html.replace(/<option value="209601">.*?<\/option>/u, "")],
    [
      "without a chosen month",
      (html: string) =>
        html + '<script>document.querySelector("select").selectedIndex = -1</script>',
    ],
  ])("a month list %s is not trusted", async (_name, change) => {
    months["209602"] = change(detailPage("209602"));
    const session = await member();
    await session.overview();
    expect(await code(session.months())).toBe("navigation-failed");
    await session.close();
  });
});

describe("the unconfirmed month", () => {
  const state = "未確定分";
  const read = async (html: string) => {
    months["209603"] = html;
    const run = await collect(new Date().toISOString(), connection, () => open(), false);
    expect(run.card.months.map(({ result }) => "body" in result)).toEqual([true, true]);
    return run.card.unconfirmed;
  };

  test("is read like a confirmed one, in both tables", async () => {
    const { card } = connection;
    const [counted] = await read(detailPage("209603", { state }));
    expect(counted!.month).toBe("2096-03");
    expect(JSON.parse((counted!.result as { body: string }).body)).toEqual({
      card,
      ...monthView("2096-03", "unconfirmed"),
    });
    const line = summedRow(["0000", "2096/03/04", "架空ショップ", "1,200", ""]);
    const rows = SUMMED_HOLDER + line + sumRow("1,200");
    const [summed] = await read(
      detailPage("209603", { state, summed: true, rows, total: "1,200円" }),
    );
    expect(JSON.parse((summed!.result as { body: string }).body)).toMatchObject({
      heading: "ご利用明細の照会(未確定分)",
      rows: [["2096/03/04", "架空ショップ", "1,200", "", "", "", "", ""]],
    });
    expect(structures).toEqual([]);
  }, 60_000);

  test("without a line it can read fails alone and is described", async () => {
    const month = "2096-03";
    expect(await read(detailPage("209603", { state, rows: "" }))).toEqual([
      { month, result: { error: "inquiry-unsupported" } },
    ]);
    expect(await read(detailPage("209603", { state, total: "2,500円" }))).toEqual([
      { month, result: { error: "total-mismatch" } },
    ]);
    expect(structures).toMatchObject([
      { at: "read-unconfirmed", part: "holder" },
      { at: "unconfirmed-refused", code: "total-mismatch", refused: {} },
    ]);
    expect(JSON.stringify(structures)).toContain(state);
    expect(JSON.stringify(structures)).not.toContain("架空");
  }, 60_000);
});

test("a browser without a tab is closed again", async () => {
  tabFails = true;
  expect(await code(open())).toBe("browser-unavailable");
  expect(closed).toBe(1);
});

describe("a page that is not understood", () => {
  const text = () => JSON.stringify(structures);

  test("after the sign-in is described without personal data", async () => {
    pages[ACTION] =
      `<title>山田 太郎 様 1985</title><img name="body"><h1 class="title2"><img alt="山田 太郎 様への重要なお知らせ"></h1>
      <p>会員番号 1234-5678 の会員情報をご確認ください</p><p>会員名：架空 花子</p>
      <p>お住所</p><p>架空町１－２－３</p>
      <p>不正なアクセスです</p><p>重要なお知らせです。お客様情報の登録をお願いします</p>
      <p>syntheticuser1985</p><p>担当 山田太郎</p>
      <dl><dt>会員名</dt><dd>カクウ</dd><dd><a href="/newsplus/a.html">架空ハナコ</a></dd></dl>
      <p>表示の切替</p><select><option>架空ゴールド</option></select>
      <a href="/newsplus/show('SYNTH','4,980')">あとで</a>
      <a href="/newsplus/change12345.html?id=syntheticuser">syntheticuser1985 の変更</a>
      <iframe src="https://frame.invalid/a?b=synthetic"></iframe><iframe src="data:text/html,YAMADA"></iframe>
      <form id="next" method="post" action="/newsplus/next.html?sid=synthetic">
        <input name="action" type="checkbox" value="山田"><input name="webId" value="syntheticuser">
        <input type="image" alt="次へ進む"><button name="later">あとで</button></form>`;
    const session = await open();
    expect(await code(session.signIn())).toBe("login-unconfirmed");
    await session.close();
    expect(structures).toEqual([
      {
        at: "member-fact",
        code: "login-unconfirmed",
        page: "www2.cr.mufg.jp/newsplus/loginaction.html",
        found: {
          title: "<secret> 様 #",
          headings: [[1, "title#", "<secret> 様への重要なお知らせ"]],
          text: [
            "会員番号 <text> の会員情報をご確認ください",
            "会員名：<text>",
            "お住所",
            "<text>",
            "不正なアクセスです",
            "重要なお知らせです。お客様情報の登録をお願いします",
            "<secret>#",
            "担当 <secret>",
            "会員名",
            "あとで <secret># の変更",
            "あとで",
          ],
          links: [
            ["<text>", "www2.cr.mufg.jp/newsplus/a.html"],
            ["あとで", "www2.cr.mufg.jp/newsplus/*"],
            ["<secret># の変更", "www2.cr.mufg.jp/newsplus/change#.html"],
          ],
          frames: ["other-host", "data:"],
          forms: [["next", "post", "www2.cr.mufg.jp/newsplus/next.html"]],
          controls: [
            [-1, "", "select-one", "shown", ""],
            [0, "action", "checkbox", "shown", ""],
            [0, "webId", "text", "shown", ""],
            [0, "", "image", "shown", "次へ進む"],
            [0, "later", "submit", "shown", "あとで"],
          ],
          tables: [],
        },
      },
    ]);
  });

  test("in a month names the refused parts and the form of each line", async () => {
    const [line] = monthView().rows as [string[]];
    const [day, , count, installment] = line;
    months["209602"] = detailPage("209602", {
      rows:
        HOLDER +
        usageRow([day!, "架空書店 ２", count!, installment!, "－1,200", "年会費（１２月分）"]) +
        usageRow([
          "2097/01/01",
          '<a href="javascript:show(&quot;SYNTHSTORE&quot;,&quot;4,980&quot;)">架空リンク</a>',
          "ﾘﾎﾞ",
          installment!,
          "300",
          "新しい摘要",
        ]) +
        "<style>.bare { display: contents }</style>" +
        usageRow([day!, "架空食堂", count!, installment!, "400", ""]).replaceAll(
          "<td",
          '<td class="bare"',
        ),
    });
    const run = await collect(new Date().toISOString(), connection, () => open(), false);
    expect(run.card.months[0]).toEqual({
      month: "2096-02",
      result: { error: "inquiry-unsupported" },
    });
    expect(structures).toHaveLength(1);
    expect(structures[0]).toMatchObject({
      at: "month-refused",
      code: "inquiry-unsupported",
      refused: { count: 1, amount: 1, note: 2, "day-after-payment": 1 },
    });
    const { tables } = structures[0]!["found"] as { tables: { rows: unknown[][] }[] };
    const usage = tables.find(({ rows }) => JSON.stringify(rows[0]).includes("th:ご利用日"))!;
    const note = (said: string) => [`td:${said}`, 3, 1];
    expect(usage.rows.slice(2)).toEqual([
      [1, "shown", "td:", "td:<text>", "td:|", "td:", "td:", note("")],
      [1, "shown", "td:#/#/#", "td:<text>", "td:＃|", "td:", "td:－#", note("年会費（＃月分）")],
      [
        1,
        "shown",
        "td:#/#/#",
        ["td:<text>", 1, 1, "a"],
        "td:ﾘﾎﾞ|",
        "td:",
        "td:#",
        note("新しい摘要"),
      ],
      [1, "shown", "td:#/#/#", "td:<text>", "td:＃|", "td:", "td:#", note("")],
    ]);
    expect(text()).not.toMatch(/架空|SYNTH|980|1,200|2096|2097|99XX/u);
  });

  test("as an overview keeps the labels and drops the card", async () => {
    pages[INQUIRY + "index.html"] =
      overviewPage(
        undefined,
        undefined,
        "<tr><td>カード番号</td><td><select><option>架空カード 9999</option></select></td></tr>",
      ) +
      "<p>架空カードをお持ちの方へ</p><table><tr><td>一</td><td>架空</td><td>三</td></tr></table>";
    const session = await member();
    expect(await code(session.overview())).toBe("inquiry-unsupported");
    await session.close();
    expect(structures).toHaveLength(1);
    expect(structures[0]).toMatchObject({
      at: "read-overview",
      code: "inquiry-unsupported",
      part: "card",
    });
    for (const name of [
      '[2,"h#","請求額一覧"]',
      "th:カード番号",
      "td:カード番号",
      "th:交換可能ポイント",
      "td:#ポイント",
      '"td:<text>","td:<text>","td:<text>"',
      "<secret>をお持ちの方へ",
    ])
      expect(text()).toContain(name);
    expect(text()).not.toMatch(/架空|99|13|2096/u);
  });

  test("laid out in a table keeps its text", async () => {
    pages[ACTION] =
      `<table><tr><td><h1>エラー</h1>不正な架空を検知しました。<br>エラーコード：AB-0123</td></tr></table>
      <table><tr><th>カード名称</th><td><form>架空ゴールド <button>変更</button></form></td></tr></table>
      <table hidden><tr><td>金額</td><td><script>const name = "架空花子";</script>300</td></tr></table>`;
    const session = await open();
    expect(await code(session.signIn())).toBe("login-unconfirmed");
    await session.close();
    expect(structures[0]!["found"]).toMatchObject({
      text: ["エラー", "不正な架空を検知しました。", "エラーコード：AB-0123", "<text>"],
      tables: [
        { rows: [[1, "shown", "td:"]] },
        { rows: [[1, "shown", "th:カード名称", ["td:<text>", 1, 1, "button"]]] },
        { rows: [[1, "hidden", "td:金額", "td:#"]] },
      ],
    });
  });
});
