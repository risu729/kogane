import { afterAll, beforeAll, beforeEach, describe, expect } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { auditView } from "./a11y-audit.ts";
import { CENTRAL_STORE_CAPABILITIES } from "../../../packages/observation-shared/src/api-schema.ts";
import { CARD_PURCHASE_PAGE_SIZE } from "../../../packages/application/src/query/card-purchases.ts";
import type { CardPurchaseView } from "../../../packages/domain/src/card-purchase-view.ts";
import {
  capturedPurchase,
  noticeList,
  purchasePage,
} from "../../../packages/application/test/card-purchase-view-fixture.ts";
import { settledTest } from "./settle.ts";

const client = join(import.meta.dir, "../dist-production");
const executablePath = process.env["CHROMIUM_PATH"] ?? chromium.executablePath();
const runnable = existsSync(join(client, "index.html")) && existsSync(executablePath);
if (!runnable && (!existsSync(join(client, "index.html")) || process.env["CI"] === "true"))
  process.exitCode = 1;

/**
 * A synthetic store longer than one server page: 55 purchases on the 2026-09
 * statement and 5 on 2026-10, each the captured fixture under its own id.
 */
const PAGED_STORE: CardPurchaseView[] = Array.from({ length: 60 }, (_, index) => {
  const base = capturedPurchase();
  const period = index < 55 ? "2026-09" : "2026-10";
  return {
    ...base,
    eventId: `purchase_${index.toString(16).padStart(64, "a")}`,
    statementPeriod: period,
    statement: base.statement.status === "linked" ? { ...base.statement, period } : base.statement,
    settlement: period === "2026-09" ? base.settlement : null,
  };
});

// Launched while the module loads, and only for a suite that runs: a timeout
// kills a browser a hook launched (test/settle.ts).
let browser: Browser;
if (runnable) browser = await chromium.launch({ executablePath });
const test = settledTest();

describe.if(runnable)("card purchase explanation", () => {
  let server: ReturnType<typeof Bun.serve>;
  let origin: string;
  let advertised = true;
  let empty = false;
  let tooMany = false;
  let paged = false;
  let noticed = false;
  const requests: URL[] = [];
  beforeEach(() => {
    advertised = true;
    empty = false;
    tooMany = false;
    paged = false;
    noticed = false;
    requests.length = 0;
  });
  beforeAll(async () => {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/api/meta")
          return Response.json({
            apiVersion: 1,
            source: { kind: "central-store", classification: "financial" },
            capabilities: {
              ...CENTRAL_STORE_CAPABILITIES,
              cardSettlementReconciliation: true,
              cardPurchaseRecognition: advertised,
            },
          });
        if (url.pathname === "/api/v2/card-purchases") {
          requests.push(url);
          // The server refuses a filter it cannot total completely.
          if (tooMany && !url.searchParams.has("period"))
            return Response.json({ error: "result_limit_exceeded" }, { status: 413 });
          const eventId = url.searchParams.get("eventId");
          if (paged && eventId === null) {
            // Pages the synthetic store the way the App route does.
            const period = url.searchParams.get("period");
            const matching = PAGED_STORE.filter(
              (item) => period === null || item.statementPeriod === period,
            );
            const offset = Number(url.searchParams.get("offset"));
            const answer = purchasePage(matching.slice(offset, offset + CARD_PURCHASE_PAGE_SIZE));
            return Response.json({
              apiVersion: 2,
              ...answer,
              nextOffset:
                offset + CARD_PURCHASE_PAGE_SIZE < matching.length
                  ? offset + CARD_PURCHASE_PAGE_SIZE
                  : null,
              summary: { ...answer.summary, events: matching.length },
            });
          }
          const page = purchasePage(empty ? [] : undefined);
          if (eventId !== null) {
            const item = page.items.find((entry) => entry.eventId === eventId);
            return item
              ? Response.json({ apiVersion: 2, ...purchasePage([item]) })
              : Response.json({ error: "not_found" }, { status: 404 });
          }
          return Response.json({ apiVersion: 2, ...page, notices: noticed ? noticeList() : null });
        }
        if (url.pathname.startsWith("/api/"))
          return Response.json({ error: "not_found" }, { status: 404 });
        const file = Bun.file(join(client, url.pathname === "/" ? "/index.html" : url.pathname));
        return (await file.exists())
          ? new Response(file)
          : new Response(Bun.file(join(client, "index.html")));
      },
    });
    origin = `http://127.0.0.1:${server.port}`;
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
    server?.stop(true);
  });
  async function open(path = "/purchases", heading = "カード利用") {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
    await page.goto(origin + path);
    await page.getByRole("heading", { name: heading, exact: true }).waitFor();
    await page.locator(".skeleton-bar").first().waitFor({ state: "detached" });
    return page;
  }
  /**
   * The browser's receipt of the next list answer for this statement month
   * (null: unfiltered). By then the server has recorded the request, which a
   * heading rendered from a cached answer does not prove.
   */
  function listAnswer(page: Page, period: string | null) {
    return page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.pathname === "/api/v2/card-purchases" && url.searchParams.get("period") === period;
    });
  }

  test("an unadvertised feature has no navigation entry and requests nothing", async () => {
    advertised = false;
    const page = await open();
    expect(await page.getByRole("link", { name: "カード利用", exact: true }).count()).toBe(0);
    await page.getByText("この接続先はカード利用の説明を提供していません。").waitFor();
    expect(requests).toHaveLength(0);
    await page.close();
  }, 30_000);

  test("captured, authorized, refunds and vanished rows are separate figures, never a total", async () => {
    const page = await open();
    expect(
      await page.getByRole("link", { name: "カード利用", exact: true }).getAttribute("href"),
    ).toBe("/purchases");
    const figures = page.getByRole("list", { name: "状態ごとの利用額" });
    const tiles = await figures.getByRole("listitem").allInnerTexts();
    expect(tiles.map((text) => text.replace(/\s+/gu, " ").trim())).toEqual([
      "1,234 JPY 確定",
      "1,200 JPY 未確定",
      "300 JPY 返金（対応不明）",
      "0 JPY 未確定の返金（対応不明）",
      "1件 取得元に表示されなくなった利用",
    ]);
    const main = await page.locator("main").innerText();
    // No figure adds captured and authorized, or subtracts a refund, grouped
    // as the shared formatter writes it or not.
    for (const combined of ["2434", "2734", "934", "2134", "2,434", "2,734", "2,134"])
      expect(main).not.toContain(combined);
    expect(main).toContain("引落は購入費用に加算しません");
    // The unrecognised count is across every statement month, and says so.
    expect(main).toContain("3 件は、カード利用として認識されていないため、どの請求月の一覧にも");
    // Each reason with its count, as the server counted it.
    expect(main).toContain("Vpass · 1回払い以外（分割・リボ・ボーナス払いなど）");
    expect(main).toContain("MyJCB · 対象の利用だが、まだ処理していない");
    expect(main).toContain("payment_type_unsupported");
    expect(main).not.toContain("理由は一部の明細についてだけ数えています");
    // The statement total is reference only, behind its own disclosure.
    await page.getByText("カード会社の請求総額（参考）", { exact: true }).click();
    expect(await page.locator("main").innerText()).toContain("1,734 JPY");
    const rows = page.getByRole("region", { name: "カード利用の一覧" }).locator("tbody tr");
    expect(await rows.count()).toBe(4);
    // A purchase not yet on a statement has no debit to follow, and says so
    // in words beside the statement reason, never a dash (INV05).
    const unbilled = rows.filter({ hasText: "架空の喫茶店" });
    expect(await unbilled.locator("td").nth(4).innerText()).toBe("未請求");
    expect(await unbilled.locator("td").nth(5).innerText()).toBe("引落をたどれません");
    expect(await rows.nth(3).innerText()).toContain("取得元に表示されなくなった");
    expect(await rows.nth(3).innerText()).toContain("合計に含めていません");
    expect(requests[0]?.searchParams.get("offset")).toBe("0");
    expect(requests[0]?.searchParams.has("period")).toBe(false);
    await page.close();
  }, 30_000);

  test("uses only a mail reports have their own list and subtotal, and leave the figures alone", async () => {
    let page = await open();
    const figures = () => page.getByRole("list", { name: "状態ごとの利用額" }).allInnerTexts();
    const before = await figures();
    expect(await page.getByRole("heading", { name: "通知のみの利用" }).count()).toBe(0);
    await page.close();
    noticed = true;
    page = await open();
    expect(await figures()).toEqual(before);
    const subtotal = page.getByRole("list", { name: "通知のみの利用額" });
    expect((await subtotal.innerText()).replace(/\s+/gu, " ").trim()).toBe(
      "1,500 JPY 通知のみ（1件）",
    );
    const rows = page.getByRole("region", { name: "通知のみの利用の一覧" }).locator("tbody tr");
    const texts = (await rows.allInnerTexts()).map((text) => text.replace(/\s+/gu, " ").trim());
    expect(texts).toHaveLength(4);
    // The minute is Japan's, and each use outside the subtotal says why.
    expect(texts[0]).toContain("2026/09/23 12:04");
    expect(texts[0]).toContain("架空の書店");
    expect(texts[1]).toContain("12.34 USD");
    expect(texts[1]).toContain("利用先未記録");
    expect(texts[1]).toContain("外貨のため明細と照合できません");
    expect(texts[2]).toContain("カード不明");
    expect(texts[3]).toContain("14日以内に明細を確認できず");
    expect(await rows.nth(0).getByRole("link").getAttribute("href")).toBe("/artifacts/64");
    expect(await page.locator("main").innerText()).toContain("3件は、この小計に含めていません。");
    const prefix = process.env["PURCHASE_SCREENSHOT_PREFIX"];
    if (prefix) await page.screenshot({ path: `${prefix}-notices.png`, fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
    ).toBe(true);
    await page.close();
  }, 30_000);

  test("the chain links usage, statement and bank debit to their records and to review", async () => {
    const page = await open();
    const item = capturedPurchase();
    await page
      .getByRole("row")
      .filter({ hasText: "2026-08-15" })
      .getByRole("link", { name: "説明を見る" })
      .click();
    await page.getByRole("heading", { name: "カード利用の説明", exact: true }).waitFor();
    expect(new URL(page.url()).pathname).toBe(`/purchases/${item.eventId}`);
    const chain = page.getByRole("list", { name: "利用から請求、引落までの経路" });
    await chain.waitFor();
    const href = (name: string) =>
      chain.getByRole("link", { name, exact: true }).getAttribute("href");
    expect(await href("明細の記録と原本")).toBe("/observations/transaction/21");
    expect(await href("請求の記録と原本")).toBe("/observations/balance/31");
    expect(await href("銀行明細と原本")).toBe("/observations/transaction/41");
    // The statement's own settlement review, where its match is corrected.
    expect(await href("カード照合で確認")).toBe(`/reconciliation/${item.settlement!.proposalId}`);
    const text = await chain.innerText();
    for (const expected of [
      "利用",
      "請求",
      "引落",
      "2026-09 請求分",
      "1,734 JPY",
      "採用済み",
      "三井住友銀行",
    ])
      expect(text).toContain(expected);
    expect(text).toContain("引落は購入費用に加算しません");
    expect(requests.at(-1)?.searchParams.get("eventId")).toBe(item.eventId);
    await page.getByText("記録の履歴と根拠の参照", { exact: true }).click();
    expect(await page.locator("main").innerText()).toContain(`event:${item.eventId}@1`);
    await page.close();
  }, 30_000);

  test("an empty list says it does not prove there were no purchases", async () => {
    empty = true;
    const page = await open();
    const main = await page.locator("main").innerText();
    expect(main).toContain("表示できるカード利用はありません。");
    expect(main).toContain("一覧が空でも、カードの利用がなかったことにはなりません。");
    await page.close();
  }, 30_000);

  test("the statement-month filter is sent to the server and resets paging", async () => {
    const page = await open();
    await page.getByLabel("請求月", { exact: true }).fill("2026-09");
    await page.getByRole("button", { name: "絞り込む", exact: true }).click();
    await page.getByRole("heading", { name: "2026-09 請求分の状態ごとの利用額" }).waitFor();
    expect(requests.at(-1)?.searchParams.get("period")).toBe("2026-09");
    expect(requests.at(-1)?.searchParams.get("offset")).toBe("0");
    // The unfiltered answer is cached from the first load, so its heading can
    // render before the refetch reaches the server. Wait for that refetch's
    // answer instead.
    const unfiltered = listAnswer(page, null);
    await page.getByRole("button", { name: "すべて表示", exact: true }).click();
    await unfiltered;
    await page.getByRole("heading", { name: "状態ごとの利用額", exact: true }).waitFor();
    expect(requests.at(-1)?.searchParams.has("period")).toBe(false);
    expect(requests.at(-1)?.searchParams.get("offset")).toBe("0");
    await page.close();
  }, 30_000);

  test("changing the filter on a later page asks for the new filter's first page", async () => {
    paged = true;
    const page = await open();
    const pager = page.getByRole("group", { name: "カード利用のページ" });
    const rows = page.getByRole("region", { name: "カード利用の一覧" }).locator("tbody tr");
    await pager.getByText("60件中 1–50件").waitFor();
    // Unfiltered, to the second page.
    const second = listAnswer(page, null);
    await pager.getByRole("button", { name: "次の50件", exact: true }).click();
    await second;
    await pager.getByText("60件中 51–60件").waitFor();
    expect(requests.at(-1)?.searchParams.get("offset")).toBe("50");
    expect(await rows.count()).toBe(10);
    // A statement month from there starts at that month's first page.
    await page.getByLabel("請求月", { exact: true }).fill("2026-09");
    const filtered = listAnswer(page, "2026-09");
    await page.getByRole("button", { name: "絞り込む", exact: true }).click();
    await filtered;
    expect(requests.at(-1)?.searchParams.get("period")).toBe("2026-09");
    expect(requests.at(-1)?.searchParams.get("offset")).toBe("0");
    await page.getByRole("heading", { name: "2026-09 請求分の状態ごとの利用額" }).waitFor();
    await pager.getByText("55件中 1–50件").waitFor();
    expect(await rows.count()).toBe(50);
    // The month's second page, then every month again from its first page.
    const monthSecond = listAnswer(page, "2026-09");
    await pager.getByRole("button", { name: "次の50件", exact: true }).click();
    await monthSecond;
    await pager.getByText("55件中 51–55件").waitFor();
    expect(requests.at(-1)?.searchParams.get("offset")).toBe("50");
    const unfiltered = listAnswer(page, null);
    await page.getByRole("button", { name: "すべて表示", exact: true }).click();
    await unfiltered;
    expect(requests.at(-1)?.searchParams.has("period")).toBe(false);
    expect(requests.at(-1)?.searchParams.get("offset")).toBe("0");
    await page.getByRole("heading", { name: "状態ごとの利用額", exact: true }).waitFor();
    await pager.getByText("60件中 1–50件").waitFor();
    expect(await rows.count()).toBe(50);
    expect(await page.getByLabel("請求月", { exact: true }).inputValue()).toBe("");
    await page.close();
  }, 30_000);

  test("a filter too large to total asks for a statement month instead of a partial sum", async () => {
    tooMany = true;
    const page = await open();
    await page.getByText("一部だけの合計は表示しないため、請求月で絞り込んでください。").waitFor();
    const main = await page.locator("main").innerText();
    // Neither a figure nor a generic failure with a retry that would be refused again.
    expect(main).not.toContain("読み込めませんでした");
    expect(await page.getByRole("list", { name: "状態ごとの利用額" }).count()).toBe(0);
    await page.getByLabel("請求月", { exact: true }).fill("2026-09");
    await page.getByRole("button", { name: "絞り込む", exact: true }).click();
    await page.getByRole("heading", { name: "2026-09 請求分の状態ごとの利用額" }).waitFor();
    expect(requests.at(-1)?.searchParams.get("period")).toBe("2026-09");
    await page.close();
  }, 30_000);

  test("list and explanation fit a phone width without sideways page scroll", async () => {
    const page = await open();
    await page.setViewportSize({ width: 390, height: 844 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
    ).toBe(true);
    await page.goto(`${origin}/purchases/${capturedPurchase().eventId}`);
    await page.getByRole("heading", { name: "カード利用の説明", exact: true }).waitFor();
    await page.getByRole("list", { name: "利用から請求、引落までの経路" }).waitFor();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
    ).toBe(true);
    const prefix = process.env["PURCHASE_SCREENSHOT_PREFIX"];
    if (prefix) await page.screenshot({ path: `${prefix}-detail-mobile.png`, fullPage: true });
    await page.close();
  }, 30_000);

  test("list and explanation pass the accessibility audit", async () => {
    const page = await open();
    expect(await auditView(page)).toEqual([]);
    await page.close();
    const detail = await open(`/purchases/${capturedPurchase().eventId}`, "カード利用の説明");
    await detail.getByRole("list", { name: "利用から請求、引落までの経路" }).waitFor();
    expect(await auditView(detail)).toEqual([]);
    await detail.close();
  }, 60_000);
});
