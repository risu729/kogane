// No live context or network. Playwright serializes each function into
// Chromium, just as Browser Run must do after the Worker has been bundled.
import { afterAll, expect } from "bun:test";
import { chromium } from "playwright";
import { settledTest } from "../../../apps/web/test/settle";
import { RECRUIT_LIMITED_SITES } from "../../../packages/domain/src/recruit-point";
import { capture } from "../src/collection";
import { INQUIRIES, ORIGIN, type Source } from "../src/inquiry";
import { loginForm, memberState } from "../src/page-controls";
import { pageShape, readPontaPoints, readRecruitPoints } from "../src/page-reader";
import { FORM, render, sample, siteRow } from "./markup";

const LOGIN = ORIGIN + "/member/OIDCLogin/index/?client_id=synthetic";
const SUBMIT = ORIGIN + "/member/OIDCLogin/doAuth";
const browser = await chromium.launch({
  executablePath: process.env["CHROMIUM_PATH"] ?? chromium.executablePath(),
});
const test = settledTest();
const page = await browser.newPage({ serviceWorkers: "block" });
let markup = "";
const posts: string[] = [];
let requests: string[] = [];
await page.context().setOffline(true);
await page.route("**/*", async (route) => {
  requests.push(route.request().url());
  if (route.request().method() !== "GET") posts.push(route.request().url());
  await route.fulfill({ contentType: "text/html; charset=utf-8", body: markup });
});
afterAll(() => browser.close());

async function visit(url: string, html: string) {
  markup = "<!doctype html><meta charset=utf-8>" + html;
  await page.goto(url);
}
const read = (source: Source) =>
  source === "ponta"
    ? page.evaluate(readPontaPoints, { url: INQUIRIES.ponta.page })
    : page.evaluate(readRecruitPoints, {
        url: INQUIRIES["recruit-point"].page,
        sites: RECRUIT_LIMITED_SITES.map(({ label }) => label as string),
      });
async function readHtml(source: Source, html: string) {
  await visit(INQUIRIES[source].page, html);
  return read(source);
}

test("only the confirmed public form can submit one ordinary login", async () => {
  await visit(LOGIN, FORM);
  expect(await page.evaluate(loginForm, "empty" as const)).toBe("ready");
  expect(await page.evaluate(loginForm, "submit" as const)).toBe("unsupported");
  await page.locator("#mainEmail").fill("synthetic@example.invalid");
  expect(await page.evaluate(loginForm, "identified" as const)).toBe("ready");
  await page.locator("#passwordText").fill("synthetic");
  expect(await page.evaluate(loginForm, "filled" as const)).toBe("ready");
  expect(posts).toEqual([]);
  const [state] = await Promise.all([
    page.evaluate(loginForm, "submit" as const),
    page.waitForURL(SUBMIT),
  ]);
  expect(state).toBe("ready");
  expect(await page.evaluate(loginForm, "submit" as const)).toBe("unsupported");
  expect(posts).toEqual([SUBMIT]);
});

test("a changed form or destination and a check are never submitted", async () => {
  const before = posts.length;
  for (const bad of [
    FORM.replace('method="post"', 'method="get"'),
    FORM.replace("doAuth", "unrelated"),
    FORM.replace('action="/', 'action="https://different.invalid/'),
    FORM.replace('type="submit"', 'type="submit" formaction="/other"'),
    FORM.replace("/member/loginDelegate/done/", "/member/other/"),
    FORM.replace("ログイン<", "同意して続ける<"),
    FORM.replace("</form>", "<button>変更</button></form>"),
    FORM + FORM,
  ]) {
    await visit(LOGIN, bad);
    expect(await page.evaluate(loginForm, "empty" as const)).toBe("unsupported");
  }
  await visit(ORIGIN + "/member/other/", FORM);
  expect(await page.evaluate(loginForm, "empty" as const)).toBe("unsupported");
  for (const check of ['<input autocomplete="one-time-code">', "<p>画像認証</p>"]) {
    await visit(LOGIN, FORM + check);
    expect(await page.evaluate(loginForm, "empty" as const)).toBe("challenge");
  }
  expect(posts.length).toBe(before);
});

test("only the requested page without a sign-in or a check counts as signed in", async () => {
  const inquiry = INQUIRIES.ponta.page;
  for (const [url, html, state] of [
    [inquiry, render("ponta") + "<a>本人確認について</a>", "member"],
    [inquiry, render("ponta") + FORM, "sign-in"],
    [inquiry, render("ponta") + '<div class="g-recaptcha">check</div>', "challenge"],
    [inquiry + "?synthetic=1", render("ponta"), "elsewhere"],
    [ORIGIN + "/member/notice/", "<button>同意する</button>", "elsewhere"],
    [ORIGIN + "/member/check/", "<p>確認コードを入力</p>", "challenge"],
  ] as const) {
    await visit(url, html);
    expect(await page.evaluate(memberState, inquiry)).toBe(state);
  }
});

test("each page yields exactly the cells its parser admits and opens nothing", async () => {
  for (const source of ["recruit-point", "ponta"] as const) {
    await visit(INQUIRIES[source].page, render(source));
    requests = [];
    const cells = await read(source);
    expect(requests).toEqual([]);
    expect(cells).toEqual(sample(source));
    expect(capture(source, cells)).toBe(JSON.stringify(sample(source)));
    expect(page.url()).toBe(INQUIRIES[source].page);
    // The other page, a query and another host are not this inquiry.
    for (const url of [
      INQUIRIES[source === "ponta" ? "recruit-point" : "ponta"].page,
      INQUIRIES[source].page + "?synthetic=other",
      INQUIRIES[source].page + "#synthetic",
      INQUIRIES[source].page.replace("point.recruit.co.jp", "example.invalid"),
    ]) {
      await visit(url, render(source));
      expect(await read(source)).toBeNull();
    }
  }
});

test("a site or a kind of point outside the known ones is reported as unlisted", async () => {
  const html = render("recruit-point");
  const row = siteRow({
    site: "private-member-name",
    points: "10",
    earliestExpiry: "2099/10/01",
    noPoint: false,
  });
  for (const added of [
    html.replace('<ul class="list-body">', '<ul class="list-body">' + row),
    html.replace(
      '<li class="ins-recruit-point">',
      '<li>private-member-name</li><li class="ins-recruit-point">',
    ),
  ]) {
    const cells = await readHtml("recruit-point", added);
    expect(cells).toBe("unlisted");
    expect(() => capture("recruit-point", cells)).toThrow("unlisted-balance");
  }
  // An unknown site that holds nothing is not a new balance.
  const empty = siteRow({
    site: "private-member-name",
    points: "0",
    earliestExpiry: "",
    noPoint: true,
  });
  expect(
    await readHtml(
      "recruit-point",
      html.replace('<ul class="list-body">', '<ul class="list-body">' + empty),
    ),
  ).toEqual(sample("recruit-point"));
});

test("an invisible, relabelled, duplicate or inconsistent cell invalidates the page", async () => {
  const recruit = render("recruit-point");
  const ponta = render("ponta");
  for (const [source, html] of [
    ["recruit-point", recruit.replace('class="point-total"', 'class="point-total" hidden')],
    [
      "recruit-point",
      recruit.replace('class="date-shortest"', 'class="date-shortest" style="visibility:hidden"'),
    ],
    [
      "recruit-point",
      recruit.replace('class="ins-recruit-point"', 'class="ins-recruit-point" style="opacity:0"'),
    ],
    ["recruit-point", recruit.replace("1,380", "1,381")],
    ["recruit-point", recruit.replace("1,000", "private-member-name")],
    ["recruit-point", recruit.replace("ポイント合計", "合計ポイント")],
    ["recruit-point", recruit.replace("最短の有効期限", "有効期限")],
    ["recruit-point", recruit.replace("2099/08/24", "2099/04/31")],
    ["recruit-point", recruit.replace("じゃらんnet", "Oisix")],
    ["recruit-point", recruit.replace(" no-point", "")],
    [
      "recruit-point",
      recruit.replace(
        '<span class="pt-val-l">',
        '<span class="pt-val-l">1</span><span class="pt-val-l">',
      ),
    ],
    [
      "recruit-point",
      recruit.replace('<ul class="list-body">', '<ul class="list-body"><li hidden></li>'),
    ],
    ["ponta", ponta.replace("ポイント通帳", "synthetic")],
    ["ponta", ponta.replace("<strong>1200</strong><span>", "<strong>1201</strong><span>")],
    ["ponta", ponta.replace("（2096/4/30まで）", "")],
    ["ponta", ponta.replace('class="limitday"', 'class="limitday" hidden')],
    ["ponta", ponta.replace("</p></div>", '</p><p class="limitday">2096/4/30まで</p></div>')],
    ["ponta", ponta.replace("1200</strong>ポイント</p>", "private-member-name</strong></p>")],
  ] as const) {
    expect(html).not.toBe(render(source));
    const cells = await readHtml(source, html);
    expect(JSON.stringify(cells) ?? "").not.toContain("private-member-name");
    expect(() => capture(source, cells)).toThrow("inquiry-unsupported");
  }
});

test("the shape of an unread page is counts alone", async () => {
  await visit(INQUIRIES.ponta.page, render("ponta"));
  expect(await page.evaluate(pageShape, ["li.messageBalanceref01", "h2", ".missing"])).toEqual([
    2, 1, 0,
  ]);
});
