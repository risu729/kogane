import { readInquiry } from "../src/page-reader";
// No live context or network. Playwright serializes each function into
// Chromium, just as Browser Run must do after the Worker has been bundled.
import { afterAll, expect, test } from "bun:test";
import { chromium } from "playwright";
import { capture } from "../src/collection";
import { INQUIRIES, requestedTargets, type Target } from "../src/inquiry";
import { loginForm, memberState, usageForm } from "../src/page-controls";
import { sample, startedAt } from "./fixture";

const base = "https://www.eposcard.co.jp/memberservice/pc/";
const login = "login/login_certify_advertised.do";
const browser = await chromium.launch({
  executablePath: process.env["CHROMIUM_PATH"] ?? chromium.executablePath(),
});
const page = await browser.newPage({ serviceWorkers: "block" });
let markup = "";
const posts: string[] = [];
await page.context().setOffline(true);
await page.route("**/*", async (route) => {
  if (route.request().method() !== "GET") posts.push(route.request().url());
  await route.fulfill({ contentType: "text/html; charset=utf-8", body: markup });
});
afterAll(async () => {
  await browser.close();
});

async function visit(path: string, html: string) {
  markup = "<!doctype html><meta charset=utf-8>" + html;
  await page.goto(base + path);
}

const form = `<form method="post" name="loginForm" action="/memberservice/pc/login/login_dispatch.do">
<input name="loginId" id="loginId" type="text">
<input name="passWord" id="passWord" type="password">
<input type="submit" value="ログイン">
</form>`;
test("only the confirmed public form can submit one ordinary login", async () => {
  await visit(login, form);
  expect(await page.evaluate(loginForm, "empty" as const)).toBe("ready");
  expect(await page.evaluate(loginForm, "submit" as const)).toBe("unsupported");
  await page.locator("#loginId").fill("test-identity");
  expect(await page.evaluate(loginForm, "identified" as const)).toBe("ready");
  await page.locator("#passWord").fill("synthetic");
  expect(await page.evaluate(loginForm, "filled" as const)).toBe("ready");
  const [state] = await Promise.all([
    page.evaluate(loginForm, "submit" as const),
    page.waitForURL(base + "login/login_dispatch.do"),
  ]);
  expect(state).toBe("ready");
  expect(await page.evaluate(loginForm, "submit" as const)).toBe("unsupported");
  expect(posts).toEqual([base + "login/login_dispatch.do"]);
});

test("stop on challenges, unrelated forms, action changes and expiry", async () => {
  const initial = posts.length;
  for (const bad of [
    form.replace("post", "get"),
    form.replace("login_dispatch.do", "unrelated.do"),
    form.replace('action="/', 'action="https://different.invalid/'),
    form.replace('type="submit"', 'type="submit" formaction="/other"'),
    form + form,
  ]) {
    await visit(login, bad);
    expect(await page.evaluate(loginForm, "empty" as const)).toBe("unsupported");
  }
  await visit("other", form);
  expect(await page.evaluate(loginForm, "empty" as const)).toBe("unsupported");
  await visit(login, form + '<input autocomplete="one-time-code"><a>ログアウト</a>');
  expect(await page.evaluate(loginForm, "empty" as const)).toBe("challenge");
  expect(await page.evaluate(memberState)).toBe("challenge");
  await visit("member", "<a>ログアウト</a>");
  expect(await page.evaluate(memberState)).toBe("member");
  await visit("ended", "<p>一定時間が経過しました</p>");
  expect(await page.evaluate(memberState)).toBe("absent");
  expect(posts.length).toBe(initial);
});

function table(headers: string[], rows: string[][]) {
  return `<table class="table01 narrow">
    <tr>${headers.map((h) => `<th>${h}</th>`).join("")}</tr>
    ${rows.map((row) => `<tr>${row.length === 1 ? `<td colspan="${headers.length}">${row[0]}</td>` : row.map((s) => `<td>${s}</td>`).join("")}</tr>`).join("")}
    </table>`;
}

function render(target: Target): string {
  const value = sample(target);
  if (value.shopping) {
    const [year, month] = value.month.split("-");
    return `<h1 class="heading01">月別ご利用履歴照会</h1>
      <form name="useHistoryPForm" method="post" action="/memberservice/pc/usehistoryreference/use_history_dispatch.do">
      <select name="monthSelectTagsDateYear"><option value="${year}">${year}年</option></select>
      <select name="monthSelectTagsDateMonth"><option value="${month}">${Number(month)}月</option></select>
      <a href="javascript:void(0)" onclick="this.closest('form').requestSubmit()">履歴照会</a>
      </form><div class="js-moreTblWrap">${table(value.shopping.headers, value.shopping.rows)}</div>
      <div class="js-moreTblWrap">${table(value.cashAdvances.headers, value.cashAdvances.rows)}</div>`;
  }
  if (value.columns) return table(value.columns, [value.dates, value.amounts, ["other settings"]]);
  if (value.headers) return table(value.headers, value.rows);
  if (value.months)
    return `<div class="refColL">${value.label}</div><div class="refColR">${value.balance}</div>
    <div class="point-toggle-wrap">${value.months
      .map(
        (row) => `<div class="point-toggle-trigger">
    <span class="point-date">${row.month}</span><span class="point-increase">${row.credit}</span>
    <span class="point-decrease">${row.debit}</span></div>`,
      )
      .join("")}</div>`;
  return `<table class="mc37table"><tr><th>${value.label}</th><td>${value.balance}</td></tr></table>`;
}

test("all seven scopes survive the visible-DOM boundary, including 01 displayed as 1月", async () => {
  for (const target of requestedTargets(startedAt)) {
    await visit(INQUIRIES[target.dataset], render(target) + "<div>unrelated personal detail</div>");
    const actual = await page.evaluate(readInquiry, target);
    expect(capture(target, actual)).toBe(capture(target, sample(target)));
  }
});

const january = { dataset: "monthly-usage", month: "2024-01" } as const;
test("only the exact displayed period can post to the history inquiry", async () => {
  const before = posts.length;
  const use = INQUIRIES["monthly-usage"];
  await visit(use, render(january));
  expect(await page.evaluate(usageForm, null)).toBe("2024-01");
  expect(await page.evaluate(usageForm, "2023-12")).toBeNull();
  expect(posts.length).toBe(before);
  const [period] = await Promise.all([
    page.evaluate(usageForm, "2024-01"),
    page.waitForURL(base + "usehistoryreference/use_history_dispatch.do"),
  ]);
  expect(period).toBe("2024-01");
  expect(posts.slice(before)).toEqual([base + "usehistoryreference/use_history_dispatch.do"]);
  expect(await page.evaluate(usageForm, "2024-01")).toBeNull();
  await visit(use, render(january).replace("use_history_dispatch.do", "change.do"));
  expect(await page.evaluate(usageForm, "2024-01")).toBeNull();
});

test("failed scope proof cannot turn into an empty statement", async () => {
  const html = render(january);
  for (const broken of [
    html.replace(">1月<", ">2月<"),
    html.replace('colspan="6"', 'colspan="5"'),
    html.replace("js-moreTblWrap", "missing"),
    html + "<button>次へ</button>",
    html + html,
  ]) {
    await visit(INQUIRIES["monthly-usage"], broken);
    await expect(page.evaluate(readInquiry, january)).rejects.toThrow("epos-inquiry-unsupported");
  }
});
