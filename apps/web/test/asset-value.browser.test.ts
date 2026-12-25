// 資産評価額 in the production client against a server whose answers the query
// itself produces (packages/application/test/portfolio-value-world.ts).
import { afterAll, beforeAll, beforeEach, describe, expect } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Browser } from "playwright";
import { auditView } from "./a11y-audit.ts";
import {
  assets,
  container,
  executor,
  HYPER,
  MORNING,
  world,
} from "../../../packages/application/test/portfolio-value-world.ts";
import { queryPortfolioValue } from "../../../packages/application/src/query/portfolio-value.ts";
import { CENTRAL_STORE_CAPABILITIES } from "../../../packages/observation-shared/src/api-schema.ts";
import { tokyoToday } from "../src/reported-state-api.ts";
import { settledTest } from "./settle.ts";

const client = join(import.meta.dir, "../dist-production");
const executablePath = process.env["CHROMIUM_PATH"] ?? chromium.executablePath();
const runnable = existsSync(join(client, "index.html")) && existsSync(executablePath);
if (!runnable && (!existsSync(join(client, "index.html")) || process.env["CI"] === "true"))
  process.exitCode = 1;

// Launched while the module loads, and only for a suite that runs: a timeout
// kills a browser a hook launched (test/settle.ts).
let browser: Browser;
if (runnable) browser = await chromium.launch({ executablePath });
const test = settledTest();

describe.if(runnable)("the asset value on a date", () => {
  let server: ReturnType<typeof Bun.serve>;
  let origin: string;
  let advertised = true;
  let tooMany = false;
  let altered: ((answer: Record<string, any>) => void) | null = null;
  const requests: URL[] = [];
  const store = world();
  assets(store, MORNING, HYPER);
  container(store, "prestia", "prestia-bank-balance-html", "prestia-bank-balances", [
    { account: "prestia-1", metric: "available_balance", instrument: "SEK", minor: 12_345 },
  ]);
  container(store, "epos", "prepaid-balance", "epos-prepaid-balance", [
    {
      account: "epos-1",
      metric: "displayed_epos_prepaid_balance",
      instrument: "JPY",
      minor: 4_321,
    },
  ]);
  beforeEach(() => {
    advertised = true;
    tooMany = false;
    altered = null;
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
            capabilities: { ...CENTRAL_STORE_CAPABILITIES, reportedStateOnDate: advertised },
          });
        if (url.pathname === "/api/v2/asset-value") {
          requests.push(url);
          if (tooMany) return Response.json({ error: "result_limit_exceeded" }, { status: 413 });
          const answer = {
            apiVersion: 2,
            ...(await queryPortfolioValue(executor(store), {
              date: url.searchParams.get("date")!,
              today: tokyoToday(),
            })),
          };
          altered?.(answer);
          return Response.json(answer);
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
  async function open() {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
    await page.goto(`${origin}/asset-value`);
    await page.getByRole("heading", { name: "資産評価額", exact: true }).waitFor();
    await page.locator(".skeleton-bar").first().waitFor({ state: "detached" });
    return page;
  }
  async function choose(page: Awaited<ReturnType<typeof open>>, date: string) {
    await page.getByRole("textbox", { name: "基準日", exact: true }).fill(date);
    await page.getByRole("button", { name: "表示する", exact: true }).click();
    await page.getByRole("heading", { name: `${date} の評価額`, exact: true }).waitFor();
  }

  /** Every figure in the page's tables, a capture time under it left out. */
  const figures = async (page: Awaited<ReturnType<typeof open>>) =>
    (await page.locator("td.num").allInnerTexts()).map((text) => text.split("\n")[0]!.trim());

  test("an unadvertised feature has no navigation entry and requests nothing", async () => {
    advertised = false;
    const page = await open();
    expect(await page.getByRole("link", { name: "資産評価額", exact: true }).count()).toBe(0);
    await page.getByText("この接続先は資産評価額を提供していません。").waitFor();
    expect(requests).toHaveLength(0);
    await page.close();
  }, 30_000);

  test("today is asked first, then the chosen date, each in full", async () => {
    const page = await open();
    expect(
      await page.getByRole("link", { name: "資産評価額", exact: true }).getAttribute("href"),
    ).toBe("/asset-value");
    await page.getByRole("heading", { name: `${tokyoToday()} の評価額` }).waitFor();
    expect(requests[0]?.search).toBe(`?date=${tokyoToday()}&detail=full`);
    await choose(page, "2026-09-10");
    expect(requests.at(-1)?.searchParams.get("date")).toBe("2026-09-10");
    await page.close();
  }, 30_000);

  test("the total says it is partial and each value shows its price, rate and capture time", async () => {
    const page = await open();
    await choose(page, "2026-09-10");
    const total = await page
      .getByRole("region", { name: "2026-09-10 の評価額", exact: true })
      .innerText();
    expect(total).toContain("817,623.375 円");
    expect(total).toContain("一部だけの合計（資産全体ではない）");
    expect(total).toContain("SBI証券");
    const valued = page.getByRole("region", { name: "評価したものの一覧", exact: true });
    const alpha = await valued.getByRole("row", { name: /ALPHA/u }).innerText();
    expect(alpha).toContain("12 株");
    expect(alpha).toContain("130.70 USD");
    expect(alpha).toContain("146.25 円");
    expect(alpha).toContain("229,378.5 円");
    // 21:00 UTC the day before is 06:00 in Tokyo.
    expect(alpha).toContain("2026-09-10 06:00");
    const btc = await valued.getByRole("row", { name: /BTC/u }).innerText();
    expect(btc).toContain("取引所の円換算額");
    expect(btc).toContain("123,456.7 円");
    await page.close();
  }, 30_000);

  test("what has no value is listed with its reason and never as zero", async () => {
    const page = await open();
    await choose(page, "2026-09-10");
    const missing = await page
      .getByRole("region", { name: "評価できないものの一覧", exact: true })
      .innerText();
    expect(missing).toContain("SMBC信託銀行 プレスティア");
    expect(missing).toContain("123.45 SEK");
    expect(missing).toContain("使える為替レートがありません");
    expect(missing).toContain("この通貨の仲値は取得していません");
    expect(await figures(page)).not.toContain("0 円");
    // Before every capture nothing is known: no total, not a zero.
    await choose(page, "2026-01-01");
    const main = await page.locator("main").innerText();
    expect(main).toContain("資産がないという意味ではありません。");
    expect(await page.locator(".asset-value-total").innerText()).toBe("評価できない");
    await page.close();
  }, 30_000);

  test("the page names what is not in the total", async () => {
    const page = await open();
    await choose(page, "2026-09-10");
    const never = await page.getByRole("list", { name: "いつも合計に入れないもの" }).innerText();
    for (const text of ["負債", "ポイント", "Money Forward"]) expect(never).toContain(text);
    expect(
      await page.getByRole("list", { name: "取得元が示していない残高" }).innerText(),
    ).toContain("証券口座の円の預り金");
    // A balance no rule reads is named as unused, not as a double count: it may be prepaid money.
    await page.getByText(/^この画面の計算に使わない残高 \d+ 種類$/u).click();
    const unused = await page.getByRole("list", { name: "計算に使わない残高" }).innerText();
    expect(unused).toContain("SBI新生銀行のハイパー預金");
    expect(unused).toContain("displayed_epos_prepaid_balance");
    await page.close();
  }, 30_000);

  test("a source with no usable capture at all is named beside the total", async () => {
    const page = await open();
    await choose(page, "2026-09-10");
    const total = page.getByRole("region", { name: "2026-09-10 の評価額", exact: true });
    expect(await total.innerText()).toMatch(/1件も出ていない取得元\s*みずほ銀行、三井住友銀行/u);
    await page.close();
  }, 30_000);

  test("an answer that claims a whole total is refused, and too many records say so", async () => {
    altered = (answer) => (answer["total"]["status"] = "complete");
    const page = await open();
    await page.getByRole("alert").first().waitFor();
    expect(await page.locator("main").innerText()).not.toContain("一部だけの合計");
    await page.close();
    altered = null;
    tooMany = true;
    const second = await open();
    await second.getByText("一部だけの合計は出しません。", { exact: false }).waitFor();
    await second.close();
  }, 30_000);

  test("the page fits a phone width and passes the accessibility audit", async () => {
    const page = await open();
    await choose(page, "2026-09-10");
    expect(await auditView(page)).toEqual([]);
    const prefix = process.env["ASSET_VALUE_SCREENSHOT_PREFIX"];
    if (prefix) await page.screenshot({ path: `${prefix}-desktop.png`, fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
    ).toBe(true);
    if (prefix) await page.screenshot({ path: `${prefix}-mobile.png`, fullPage: true });
    await page.close();
  }, 60_000);
});
