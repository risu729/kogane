// Offline, isolated Chromium. Every navigation is fulfilled locally or
// aborted. The test has no member browser, provider request or real capture.
import { afterAll, expect } from "bun:test";
import { chromium, type Page } from "playwright";
import { settledTest } from "../../../apps/web/test/settle.ts";
import { recruitBalancesFixture } from "../../../packages/parsers/test/recruit-point-fixture.ts";
import { readRecruitPointInquiry } from "../src/recruit-point-inquiry.ts";

const browser = await chromium.launch({
  executablePath: process.env["CHROMIUM_PATH"] ?? chromium.executablePath(),
});
const test = settledTest();
afterAll(async () => {
  await browser.close();
});

const url = "https://point.recruit.co.jp/point/balanceRef/";

function desktop() {
  const { total, common, limited, headers, sites } = recruitBalancesFixture();
  return `<!doctype html><meta charset="utf-8">
    <style>div { min-height: 18px } img { width: 120px; height: 20px }</style>
    <div class="member">synthetic-private-name</div>
    <div class="pc-left"><div class="total-point"><div class="block-shadow">
      <div class="point-total"><span class="text">${total.label}</span>
      <span class="pt-val-l">${total.points}</span></div>
      <ul class="list">
        <li class="ins-recruit-point">
          <div class="list-left"><div class="list-point-type">${common.label}</div>
          <div class="list-limit">${common.expiry}</div></div>
          <div class="list-right"><span class="pt-val-s">${common.points}</span></div></li>
        <li><div class="list-left"><div class="list-point-type">${limited.label}</div></div>
          <div class="list-right"><span class="pt-val-s">${limited.points}</span></div></li>
      </ul>
      <div class="point-connect"><ul class="list"><li>Ponta
        <span class="pt-val-s">777</span></li></ul></div>
    </div></div></div>
    <div class="site-list">
      <div class="list-head"><div class="list-item">${headers.map((name) => "<div>" + name + "</div>").join("")}</div></div>
      <ul class="list-body">${sites
        .map(
          (row) => `
        <li class="list-item${row.noPoint ? " no-point" : ""}">
          <div class="site"><div class="logo"><img alt="${row.site}"></div></div>
          <div class="limited-point"><span class="pt-val-s">${row.points}</span></div>
          <div class="date-shortest">${row.earliestExpiry}</div>
          <div class="point"><span class="pt-val total-point">8,888</span></div>
          <div class="use"><a href="/synthetic-redemption">synthetic action</a></div>
        </li>`,
        )
        .join("")}</ul>
    </div>
    <div class="js-selva-connect site-limited-point-list">
      <span class="total-point">9,999</span>
    </div>`;
}

async function withPage(run: (page: Page) => Promise<void>) {
  const context = await browser.newContext({ offline: true, serviceWorkers: "block" });
  try {
    const page = await context.newPage();
    const attempted: string[] = [];
    await context.route("**/*", async (route) => {
      if (route.request().isNavigationRequest() && route.request().frame() === page.mainFrame()) {
        await route.fulfill({ contentType: "text/html", body: desktop() });
      } else {
        attempted.push(route.request().resourceType());
        await route.abort();
      }
    });
    await page.goto(url);
    await run(page);
    expect(attempted).toEqual([]);
  } finally {
    await context.close();
  }
}

test("the rendered balance view yields just the approved cells, without opening links", async () => {
  await withPage(async (page) => {
    expect(await readRecruitPointInquiry(page)).toEqual(recruitBalancesFixture());
    expect(page.url()).toBe(url);
    expect(await page.locator(".member").innerText()).toBe("synthetic-private-name");
  });
});

test("unrelated routes, sign-in and challenge overlays never yield a projection", async () => {
  await withPage(async (page) => {
    for (const overlay of [
      '<input type="password">',
      '<input autocomplete="one-time-code">',
      '<div class="g-recaptcha">synthetic check</div>',
    ]) {
      await page.setContent(desktop() + overlay);
      expect(await readRecruitPointInquiry(page)).toBeNull();
    }
    for (const route of [
      "https://example.invalid/point/balanceRef/",
      "https://point.recruit.co.jp/point/usehist/",
      url + "?synthetic=other",
      url + "#synthetic",
    ]) {
      await page.goto(route);
      expect(await readRecruitPointInquiry(page)).toBeNull();
    }
  });
});

test("invisible, mislabeled, duplicate or incomplete amounts invalidate the whole view", async () => {
  await withPage(async (page) => {
    const fixture = desktop();
    for (const html of [
      fixture.replace('class="point-total"', 'class="point-total" hidden'),
      fixture.replace('class="date-shortest"', 'class="date-shortest" style="visibility:hidden"'),
      fixture.replace('class="ins-recruit-point"', 'class="ins-recruit-point" style="opacity:0"'),
      fixture.replace("1,380", "1,381"),
      fixture.replace("1,000", "synthetic-private-name"),
      fixture.replace("ポイント合計", "合計ポイント"),
      fixture.replace("最短の有効期限", "有効期限"),
      fixture.replace("2099/08/24", "2099/04/31"),
      fixture.replace("じゃらんnet", "Oisix"),
      fixture.replace("じゃらんnet", "synthetic-private-name"),
      fixture.replace(" no-point", ""),
      fixture.replace(
        '<span class="pt-val-l">',
        '<span class="pt-val-l">1,380</span><span class="pt-val-l">',
      ),
      fixture.replace('<ul class="list-body">', '<ul class="list-body"><li hidden></li>'),
    ]) {
      await page.setContent(html);
      expect(await readRecruitPointInquiry(page)).toBeNull();
    }
  });
});
