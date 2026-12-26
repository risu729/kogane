// 損益の推移 in the production client against synthetic answers.
import { afterAll, beforeAll, beforeEach, describe, expect } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { auditView } from "./a11y-audit.ts";
import { CENTRAL_STORE_CAPABILITIES } from "../../../packages/observation-shared/src/api-schema.ts";
import { validApiResponse } from "../../../packages/observation-shared/src/api-validation.ts";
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

const CAPTURED = "2099-12-30T21:00:00Z";
/** 48 Saturdays from 2099-01-03; the 21st and the 23rd have no record. */
const WEEKS = Array.from({ length: 48 }, (_, index) =>
  new Date(Date.UTC(2099, 0, 3 + index * 7)).toISOString().slice(0, 10),
).filter((_, index) => index !== 20 && index !== 22);
const amounts = (category: string, index: number) => {
  const domestic = { cost: 800_000 + index * 5000, gain: Math.round(Math.sin(index / 6) * 60_000) };
  const us = { cost: 500_000, gain: -40_000 + index * 3500 };
  const one =
    category === "DOMESTIC_STOCK_SPOT"
      ? domestic
      : category === "FOREIGN_STOCK_US"
        ? us
        : { cost: domestic.cost + us.cost, gain: domestic.gain + us.gain };
  return { valuation: one.cost + one.gain, acquisition_cost: one.cost, profit_loss: one.gain };
};
function weekly(category: string) {
  return WEEKS.flatMap((asOf, index) =>
    Object.entries(amounts(category, index)).map(([metric, value], place) => ({
      observationId: `valuation:${index * 3 + place + 1}`,
      asOf,
      metric,
      amount: { value: String(value), unit: "JPY", status: "exact", scale: 0 },
      artifactId: "artifact:1",
      fetchedAt: CAPTURED,
      parser: { name: "sbi-account-assets-history", version: "0.0.0" },
    })),
  ).reverse();
}
const row = (id: number, date: string, currency: "JPY" | "USD") => ({
  ref: `valuation:${id}`,
  date,
  code: `90${id}`,
  name: `合成銘柄 ${id}`,
  accountType: id % 2 === 0 ? "NISA_GROWTH" : "SPECIFIC_NORMAL",
  quantity: "100",
  currency,
});
const dividend = (id: number, date: string, currency: "JPY" | "USD", net: string | null) => ({
  ...row(id, date, currency),
  gross: net,
  tax: "0",
  incomeTax: "0",
  residentTax: "0",
  net,
});
const DIVIDENDS = [
  dividend(4, "2099-12-10", "USD", "4.50"),
  dividend(3, "2099-11-20", "JPY", "1500"),
  dividend(2, "2099-06-25", "JPY", "2000"),
  dividend(1, "2099-03-10", "USD", "3.25"),
];
const sale = (id: number, date: string, gain: string) => ({
  ...row(id, date, "JPY"),
  settledOn: date,
  proceeds: "120000",
  gainBeforeTax: gain,
  unitPrice: "1200",
  averageAcquisitionUnitCost: "1150.5",
});
const SALES = [sale(12, "2099-09-01", "-8000"), sale(11, "2099-05-01", "20000")];

const coinDay = (
  id: number,
  date: string,
  quantity: string,
  amounts: [value: string | null, cost: string | null, gain: string | null],
  reasonCode: string | null = null,
) => {
  const [value, cost, gain] = amounts;
  return {
    date,
    capturedAt: `${date}T12:00:00Z`,
    ref: `balance:${id}`,
    quantity,
    value,
    cost,
    gain,
    reasonCode,
  };
};
/** Two days, one missing, two more; on the newest the balance is not explained. */
const COIN_DAYS = [
  coinDay(5, "2099-12-30", "0.6", ["700000", null, null], "balance_not_explained_by_trades"),
  coinDay(4, "2099-12-29", "0.5", ["612345.5", "500000", "112345.5"]),
  coinDay(3, "2099-12-28", "0.5", ["590000", "500000", "90000"]),
  coinDay(2, "2099-12-26", "0.5", ["480000", "500000", "-20000"]),
  coinDay(1, "2099-12-25", "0.5", ["510000", "500000", "10000"]),
];
const holding = (
  id: number,
  date: string,
  code: string,
  account: string,
  [value, gain]: [string, string | null],
  own: object | null = null,
  gainParts: object | null = null,
) => ({
  date,
  capturedAt: `${date}T12:00:00Z`,
  ref: `position:${id}`,
  list: own === null ? "domestic" : "foreign",
  code,
  name: `合成銘柄 ${code}`,
  account,
  sourceAccount: `synthetic:${account}`,
  market: null as string | null,
  quantity: "100",
  unitCost: "1000",
  cost: gain === null ? null : "100000",
  value,
  gain,
  own,
  gainParts,
});
const HOLDINGS = [
  holding(31, "2099-12-30", "9001", "growth-investment", ["120000", "20000"]),
  holding(32, "2099-12-30", "9001", "specific", ["90000", "-10000"]),
  holding(
    33,
    "2099-12-30",
    "ZZZ",
    "NORMAL",
    ["150000", "50000"],
    { currency: "USD", unitCost: "10", cost: "1000", value: "1020.5", gain: "20.5" },
    { price: "3013", exchange: "46987" },
  ),
];
/** Two deposit types, then two markets, that share a code and an account class. */
const twin = (id: number, date: string, deposit: string, market: string, gain: string | null) => ({
  ...holding(id, date, "9300", "general", ["50000", gain]),
  sourceAccount: `synthetic:deposit-type=${deposit}`,
  market,
});
const TWINS = [
  twin(41, "2099-12-30", "1", "XTKS", "100"),
  twin(42, "2099-12-30", "-", "XTKS", "200"),
  twin(43, "2099-12-30", "-", "XNGO", null),
];
const HOLDING_DAYS: Record<string, unknown[]> = {
  "9300": [
    ...TWINS,
    twin(38, "2099-12-29", "1", "XTKS", "90"),
    twin(39, "2099-12-29", "-", "XTKS", "190"),
  ],
  "9001": [
    holding(31, "2099-12-30", "9001", "growth-investment", ["120000", "20000"]),
    holding(32, "2099-12-30", "9001", "specific", ["90000", "-10000"]),
    holding(29, "2099-12-29", "9001", "specific", ["95000", "-5000"]),
    // A day whose gain is not stated is no point.
    holding(28, "2099-12-28", "9001", "specific", ["95000", null]),
  ],
  ZZZ: [HOLDINGS[2]!],
};
const fill = (id: number, quantity: string, commission = "0") => ({
  ref: `transaction:${id}`,
  quantity,
  price: "1000000",
  commission,
});
const COIN_TRADES = [
  {
    executedAt: "2099-12-20T09:00:00+09:00",
    direction: "sell",
    quantity: "0.5",
    yen: "550007",
    soldCost: "500000",
    gain: "50007",
    heldQuantity: "0.5",
    heldCost: "500000",
    realisedGain: "50007",
    reasonCode: null,
    fills: [fill(22, "0.2", "3"), fill(23, "0.3", "4")],
  },
  {
    executedAt: "2099-12-01T09:00:00+09:00",
    direction: "buy",
    quantity: "1",
    yen: "1000000",
    soldCost: null,
    gain: null,
    heldQuantity: "1",
    heldCost: "1000000",
    realisedGain: "0",
    reasonCode: null,
    fills: [fill(21, "1")],
  },
];

describe.if(runnable)("gains over time", () => {
  let server: ReturnType<typeof Bun.serve>;
  let origin: string;
  let advertised = true;
  let empty = false;
  /** Another newest list, and which lists were captured. */
  let holdings:
    | { items: unknown[]; captures?: { domestic: string | null; foreign: string | null } }
    | undefined;
  let unstated = false;
  let invalid = false;
  let dollars = false;
  let replaced = false;
  let unknownCost = false;
  const requests: URL[] = [];
  beforeEach(() => {
    advertised = true;
    empty = unstated = invalid = dollars = replaced = unknownCost = false;
    holdings = undefined;
    requests.length = 0;
  });
  /** The page's items behind `offset`, `size` a page, as the server pages them. */
  function paged(items: readonly unknown[], url: URL, size: number) {
    const offset = Number(url.searchParams.get("offset") ?? "0");
    const page = items.slice(offset, offset + size);
    const hasMore = offset + size < items.length;
    return {
      items: page,
      next: hasMore ? { arguments: { offset: offset + size } } : null,
      paging: { limit: size, returned: page.length, hasMore, stoppedBy: hasMore ? "limit" : null },
    };
  }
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
        if (url.pathname === "/api/v2/portfolio-valuations") {
          requests.push(url);
          const category = url.searchParams.get("category")!;
          const answer = {
            apiVersion: 2,
            source: "sbi-securities",
            profile: url.searchParams.get("profile"),
            category,
            detail: "full",
            ...paged(empty ? [] : weekly(category), url, 100),
          };
          return Response.json(invalid ? { ...answer, source: "other" } : answer);
        }
        if (url.pathname === "/api/v2/investment-income") {
          requests.push(url);
          const view = url.searchParams.get("view")!;
          const items: unknown[] = empty
            ? []
            : view === "sales"
              ? [
                  ...(dollars ? [{ ...sale(13, "2099-10-01", "3.50"), currency: "USD" }] : []),
                  ...SALES,
                ]
              : [...(unstated ? [dividend(9, "2099-12-20", "JPY", null)] : []), ...DIVIDENDS];
          // Two dividends a page when a capture lands between the first and the second.
          const size = replaced && view === "dividends" ? 2 : 100;
          const later = replaced && url.searchParams.has("offset");
          const answer = {
            apiVersion: 2,
            source: "sbi-securities",
            view,
            detail: "full",
            since: "2021-08-01",
            capturedAt: empty ? null : later ? "2099-12-30T21:05:00Z" : CAPTURED,
            ...paged(items, url, size),
          };
          expect(validApiResponse(url.pathname, answer, "full")).toBe(true);
          return Response.json(answer);
        }
        if (url.pathname === "/api/v2/holding-gains") {
          const code = url.searchParams.get("code");
          const answer = {
            apiVersion: 2,
            source: "sbi-securities",
            view: url.searchParams.get("view"),
            code,
            captures: empty
              ? { domestic: null, foreign: null }
              : (holdings?.captures ?? { domestic: CAPTURED, foreign: CAPTURED }),
            ...paged(
              empty ? [] : code === null ? (holdings?.items ?? HOLDINGS) : HOLDING_DAYS[code]!,
              url,
              100,
            ),
          };
          expect(validApiResponse(url.pathname, answer)).toBe(true);
          return Response.json(answer);
        }
        if (url.pathname === "/api/v2/bitcoin-gains") {
          const view = url.searchParams.get("view")!;
          const trades = COIN_TRADES.map((trade, index) =>
            unknownCost && index === 0
              ? {
                  ...trade,
                  soldCost: null,
                  gain: null,
                  heldCost: null,
                  realisedGain: null,
                  reasonCode: "balance_not_explained_by_trades",
                }
              : trade,
          );
          const answer = {
            apiVersion: 2,
            source: "sbi-vc-trade",
            instrument: "BTC",
            method: "moving-average",
            // The trades answered after a newer balance was stored.
            capturedAt: empty
              ? null
              : replaced && view === "trades"
                ? "2099-12-30T12:05:00Z"
                : "2099-12-30T12:00:00Z",
            tradesCapturedAt: empty ? null : "2099-12-30T12:00:00Z",
            view,
            ...paged(empty ? [] : view === "days" ? COIN_DAYS : trades, url, 100),
          };
          expect(validApiResponse(url.pathname, answer)).toBe(true);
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
  async function open(given?: Page) {
    const page = given ?? (await browser.newPage({ viewport: { width: 1280, height: 1000 } }));
    await page.goto(`${origin}/profit-loss`);
    await page.getByRole("heading", { name: "損益の推移", exact: true }).waitFor();
    await page.locator(".skeleton-bar").first().waitFor({ state: "detached" });
    return page;
  }

  test("draws each category from every page of the weekly record", async () => {
    const page = await open();
    const chart = page.getByRole("slider", { name: /^持っている株の含み損益/u });
    const last = amounts("ALL", WEEKS.length - 1).profit_loss;
    const text = await chart.getAttribute("aria-valuetext");
    expect(text).toStartWith(`${WEEKS.at(-1)}: 合計 `);
    expect(text!.replaceAll(",", "")).toContain(`合計 ${last} 円`);
    // The two weeks without a record break each line, and the week alone between them is a dot.
    const lines = await chart
      .locator("path.chart-line")
      .evaluateAll((paths) => paths.map((path) => path.getAttribute("d")!));
    expect(lines.map((line) => line.split("M").length - 1)).toEqual([3, 3, 3]);
    for (const line of lines) expect(line.split("M")[2]).toMatch(/^[\d.]+ [\d.]+h0$/u);
    const read = requests.filter((url) => url.pathname.endsWith("portfolio-valuations"));
    expect(new Set(read.map((url) => url.searchParams.get("category")))).toEqual(
      new Set(["ALL", "DOMESTIC_STOCK_SPOT", "FOREIGN_STOCK_US"]),
    );
    expect(read.every((url) => url.searchParams.get("profile") === "without-deposit")).toBe(true);
    expect(read.some((url) => url.searchParams.get("offset") === "100")).toBe(true);
    await page.close();
  });

  test("the keyboard and the pointer choose a week", async () => {
    const page = await open();
    const chart = page.getByRole("slider", { name: /^持っている株の含み損益/u });
    await chart.focus();
    await page.keyboard.press("Home");
    expect(await chart.getAttribute("aria-valuetext")).toStartWith(`${WEEKS[0]}: `);
    await page.keyboard.press("ArrowRight");
    expect(await chart.getAttribute("aria-valuetext")).toStartWith(`${WEEKS[1]}: `);
    await chart.scrollIntoViewIfNeeded();
    const box = (await chart.boundingBox())!;
    await page.mouse.move(box.x + box.width - 13, box.y + box.height / 2);
    expect(await chart.getAttribute("aria-valuetext")).toStartWith(`${WEEKS.at(-1)}: `);
    await page.close();
  });

  test("a tap chooses a week", async () => {
    const context = await browser.newContext({
      hasTouch: true,
      viewport: { width: 390, height: 844 },
    });
    const page = await open(await context.newPage());
    const chart = page.getByRole("slider", { name: /^持っている株の含み損益/u });
    await chart.scrollIntoViewIfNeeded();
    const box = (await chart.boundingBox())!;
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    expect(await chart.getAttribute("aria-valuetext")).not.toStartWith(`${WEEKS.at(-1)}: `);
    await context.close();
  });

  test("adds up sales and each currency's dividends apart", async () => {
    const page = await open();
    const value = (name: RegExp) =>
      page.getByRole("slider", { name }).getAttribute("aria-valuetext");
    // The line runs to the capture's Tokyo day.
    expect(await value(/^売って確定した損益の積み上げ（円、2021年8月1日以降）/u)).toBe(
      "2099-12-31: 売って確定した損益の積み上げ 12,000 円",
    );
    expect(await value(/^配当の積み上げ（税引後）（円/u)).toContain("3,500 円");
    expect(await value(/^配当の積み上げ（税引後）（ドル/u)).toContain("7.75 USD");
    const sales = page.getByRole("region", { name: "売却の一覧" });
    expect(await sales.getByRole("row").nth(1).innerText()).toContain("2099-09-01");
    expect(await sales.innerText()).toContain("1,150.5 円");
    // The table holds the running total behind each row, and the page names the capture.
    expect(await sales.getByRole("row").nth(1).innerText()).toContain("12,000 円");
    expect(await sales.getByRole("row").nth(2).innerText()).toContain("20,000 円");
    expect(await page.getByText("SBI証券から 2099/12/31 6:00 に取得した記録です。").count()).toBe(
      2,
    );
    await page.close();
  });

  test("a sale in another currency has a total of its own", async () => {
    dollars = true;
    const page = await open();
    const value = (name: RegExp) =>
      page.getByRole("slider", { name }).getAttribute("aria-valuetext");
    expect(await value(/^売って確定した損益の積み上げ（円/u)).toContain(" 12,000 円");
    expect(await value(/^売って確定した損益の積み上げ（ドル/u)).toContain(" 3.5 USD");
    await page.close();
  });

  test("lists each stock, the largest first, and draws the chosen one", async () => {
    const page = await open();
    const list = page.getByRole("region", { name: "銘柄ごとの一覧" });
    const first = await list.getByRole("row").nth(1).innerText();
    expect(first).toContain("ZZZ 合成銘柄 ZZZ");
    expect(first).toContain("50,000 円");
    expect(first).toMatch(/うち株価 3,013 円\s*うち為替 46,987 円/u);
    expect(first).toContain("20.5 USD");
    // The largest is drawn until another is chosen.
    await page.getByRole("slider", { name: /^ZZZ 合成銘柄 ZZZ の含み損益/u }).waitFor();
    await list.getByRole("button", { name: "9001 合成銘柄 9001（specific）の推移を見る" }).click();
    const chart = page.getByRole("slider", { name: /^9001 合成銘柄 9001 の含み損益/u });
    // Only the days of the chosen account.
    expect(await chart.getAttribute("aria-valuemax")).toBe("2");
    expect(await chart.getAttribute("aria-valuetext")).toBe("2099-12-30: 含み損益 -10,000 円");
    expect(await list.locator('button[aria-pressed="true"]').count()).toBe(1);
    // The table under the chart has the day whose gain is not stated too.
    await page.getByText("この銘柄の日ごとの数字 3 日分").click();
    const days = page.getByRole("region", { name: "銘柄の日ごとの数字" });
    expect(await days.getByRole("row").nth(3).innerText()).toContain("記録なし");
    await page.close();
  });

  test("draws the BTC gain, its value beside its cost, and each trade", async () => {
    const page = await open();
    const gain = page.getByRole("slider", { name: /^持っている BTC の含み損益/u });
    // The newest day has no gain, so the line ends on the day before.
    expect(await gain.getAttribute("aria-valuetext")).toBe("2099-12-29: 含み損益 112,345.5 円");
    // The day without a balance breaks the line.
    const line = await gain.locator("path.chart-line").getAttribute("d");
    expect(line!.split("M")).toHaveLength(3);
    await page.getByText("1 日分は含み損益を計算できません。").waitFor();
    const value = page.getByRole("slider", { name: /^BTC の評価額と買った値段/u });
    expect(await value.getAttribute("aria-valuetext")).toBe(
      "2099-12-30: 評価額 700,000 円、買った値段 計算できません",
    );
    await page.getByText("BTC の日ごとの数字 5 日分").click();
    const days = page.getByRole("region", { name: "BTC の日ごとの数字" });
    expect(await days.getByRole("row").nth(1).innerText()).toContain(
      "残高が売買の記録と合いません",
    );
    const realised = page.getByRole("slider", { name: /^BTC を売って確定した損益の積み上げ/u });
    expect(await realised.getAttribute("aria-valuetext")).toBe(
      "2099-12-30: 確定した損益の積み上げ 50,007 円",
    );
    const trades = page.getByRole("region", { name: "BTC の売買の一覧" });
    expect(await trades.getByRole("row").nth(1).innerText()).toContain("50,007 円");
    expect(await trades.getByRole("link", { name: "約定の記録 2" }).getAttribute("href")).toBe(
      "/observations/transaction/23",
    );
    await page.close();
  });

  test("a sale of an unknown cost leaves no realised BTC total", async () => {
    unknownCost = true;
    const page = await open();
    await page.getByText("損益を計算できない売却があるため").waitFor();
    expect(await page.getByRole("slider", { name: /^BTC を売って確定した/u }).count()).toBe(0);
    const trades = page.getByRole("region", { name: "BTC の売買の一覧" });
    expect(await trades.getByRole("row").nth(1).innerText()).toContain(
      "残高が売買の記録と合いません",
    );
    await page.close();
  });

  test("refuses pages of two captures instead of joining them", async () => {
    replaced = true;
    const page = await open();
    const refusals = page.getByText("読み込んでいる間に新しい記録が届きました。");
    await refusals.nth(1).waitFor();
    expect(await page.getByRole("region", { name: "BTC の売買の一覧" }).count()).toBe(0);
    expect(await page.getByRole("region", { name: "配当の一覧" }).count()).toBe(0);
    await page.close();
  });

  test("gives no running total when an amount is not stated", async () => {
    unstated = true;
    const page = await open();
    await page.getByText("金額の記録がないものがあるため").waitFor();
    expect(await page.getByRole("slider", { name: /^配当の積み上げ（税引後）（円/u }).count()).toBe(
      0,
    );
    expect(
      await page.getByRole("slider", { name: /^配当の積み上げ（税引後）（ドル/u }).count(),
    ).toBe(1);
    await page.close();
  });

  test("tells holdings apart that share a stock and an account class", async () => {
    holdings = { items: TWINS };
    const page = await open();
    const list = page.getByRole("region", { name: "銘柄ごとの一覧" });
    await list
      .getByRole("button", {
        name: "9300 合成銘柄 9300（general、預り区分コード -、市場 XTKS）の推移を見る",
      })
      .click();
    await page.getByText("この銘柄の日ごとの数字 2 日分").click();
    const days = await page.getByRole("region", { name: "銘柄の日ごとの数字" }).innerText();
    expect(days).toContain("200 円");
    expect(days).toContain("190 円");
    expect(days).not.toContain("100 円");
    expect(await list.locator('button[aria-pressed="true"]').count()).toBe(1);
    // A holding whose gain no day states has its table, and no line.
    await list.getByRole("button", { name: /預り区分コード -、市場 XNGO/u }).click();
    await page.getByText("含み損益の記録がある日がないため、グラフは出しません。").waitFor();
    await page.getByText("この銘柄の日ごとの数字 1 日分").waitFor();
    await page.close();
  });

  test("says none is held only when both lists were captured", async () => {
    holdings = { items: [], captures: { domestic: CAPTURED, foreign: null } };
    const one = await open();
    await one.getByText("SBI証券の持ち株の記録がまだそろっていません。").waitFor();
    await one.getByText("米国株の記録はまだありません。").waitFor();
    expect(await one.getByText("SBI証券が示す持ち株はありません。").count()).toBe(0);
    await one.close();
    holdings = { items: [] };
    const both = await open();
    await both.getByText("SBI証券が示す持ち株はありません。").waitFor();
    await both.close();
  });

  test("an empty record is not shown as no gain", async () => {
    empty = true;
    const page = await open();
    await page.getByText("SBI証券の週ごとの記録がまだありません。").waitFor();
    await page.getByText("売却の記録はありません。").waitFor();
    await page.getByText("配当の記録はありません。").waitFor();
    await page.getByText("BTC の残高の記録がまだありません。").waitFor();
    await page.getByText("SBI証券の持ち株の記録がまだそろっていません。").waitFor();
    await page.getByText("BTC の売買の記録はありません。").waitFor();
    expect(await page.getByRole("slider").count()).toBe(0);
    await page.close();
  });

  test("refuses another shape, and says when the store does not serve it", async () => {
    invalid = true;
    const broken = await open();
    await broken.getByText("受信したデータの形式が対応していません。").first().waitFor();
    await broken.close();
    advertised = false;
    requests.length = 0;
    const absent = await open();
    await absent.getByText("この接続先は損益の推移を提供していません。").waitFor();
    expect(requests).toHaveLength(0);
    await absent.close();
  });

  test("reads at desktop and phone widths", async () => {
    const page = await open();
    expect(await auditView(page)).toEqual([]);
    const prefix = process.env["PROFIT_LOSS_SCREENSHOT_PREFIX"];
    if (prefix) await page.screenshot({ path: `${prefix}-desktop.png`, fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
    ).toBe(true);
    if (prefix) await page.screenshot({ path: `${prefix}-mobile.png`, fullPage: true });
    await page.close();
  }, 60_000);
});
