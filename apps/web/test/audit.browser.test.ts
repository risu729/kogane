// 監査ログ in the production client against a server whose pages the
// application's own `readAuditPage` produces from the synthetic audit store
// (audit-fixture.ts), on a desktop and a phone viewport. The page sends only
// the server's closed filters, pages by the server's cursor without a total,
// refuses a malformed page, and tells a non-operator plainly that the log is
// the operator's. Every value is synthetic.
import { afterAll, beforeAll, beforeEach, describe, expect } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { CENTRAL_STORE_CAPABILITIES } from "../../../packages/observation-shared/src/api-schema.ts";
import { auditView } from "./a11y-audit.ts";
import { auditFixture, FILLER_READS, type AuditFixture } from "./audit-fixture.ts";
import { settledTest } from "./settle.ts";

const client = join(import.meta.dir, "../dist-production");
const executablePath = process.env["CHROMIUM_PATH"] ?? chromium.executablePath();
const runnable = existsSync(join(client, "index.html")) && existsSync(executablePath);
if (!runnable && (!existsSync(join(client, "index.html")) || process.env["CI"] === "true"))
  process.exitCode = 1;

const VIEWPORTS = [
  { name: "desktop", width: 1280, height: 1000 },
  { name: "mobile", width: 390, height: 844 },
] as const;

// Launched while the module loads, and only for a suite that runs: a timeout
// kills a browser a hook launched (test/settle.ts).
let browser: Browser;
if (runnable) browser = await chromium.launch({ executablePath });
const test = settledTest();

describe.if(runnable)("the operator's audit log page", () => {
  let server: ReturnType<typeof Bun.serve>;
  let origin: string;
  let fixture: AuditFixture;
  let operator = true;
  /** The caller Access did not verify: the App answers 401 before any route. */
  let unverified = false;
  let malformed = false;
  let staleCursor = false;
  const reads: URLSearchParams[] = [];

  beforeEach(() => {
    operator = true;
    unverified = false;
    malformed = false;
    staleCursor = false;
    reads.length = 0;
  });
  beforeAll(async () => {
    fixture = await auditFixture();
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/api/meta")
          return Response.json({
            apiVersion: 1,
            source: { kind: "central-store", classification: "financial" },
            capabilities: CENTRAL_STORE_CAPABILITIES,
          });
        if (url.pathname === "/api/v2/audit") {
          reads.push(url.searchParams);
          if (request.method !== "GET")
            return Response.json({ error: "method_not_allowed" }, { status: 405 });
          if (unverified)
            return Response.json({ error: "authentication_required" }, { status: 401 });
          if (!operator) return Response.json({ error: "operator_required" }, { status: 403 });
          if (staleCursor && url.searchParams.has("cursor"))
            return Response.json(
              { error: "cursor_mismatch", mustMatch: ["operation"] },
              { status: 400 },
            );
          const { status, body } = await fixture.answer(url.searchParams);
          if (malformed && status === 200) {
            const page = body as { records: { result: string }[] };
            page.records[0]!.result = "approved";
          }
          return Response.json(body, { status });
        }
        if (url.pathname.startsWith("/api/"))
          return Response.json({ error: "not_found" }, { status: 404 });
        const file = Bun.file(join(client, url.pathname === "/" ? "index.html" : url.pathname));
        return new Response((await file.exists()) ? file : Bun.file(join(client, "index.html")));
      },
    });
    origin = `http://127.0.0.1:${server.port}`;
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
    server?.stop(true);
  });

  const rows = (page: Page) => page.locator(".audit-table tbody tr");
  const noPageOverflow = (page: Page) =>
    page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);

  for (const viewport of VIEWPORTS)
    test(`${viewport.name}: navigation, labels and cursor paging without a total`, async () => {
      const page = await browser.newPage({
        viewport: { width: viewport.width, height: viewport.height },
      });
      try {
        await page.goto(`${origin}/`);
        await page.locator("h1").first().waitFor();
        // The navigation entry is always listed, like the schedule settings'.
        const link = page.getByRole("link", { name: "監査ログ", exact: true });
        await link.click();
        await page.getByRole("heading", { level: 1, name: "監査ログ" }).waitFor();
        expect(page.url()).toBe(`${origin}/audit`);
        await page.waitForFunction(() => document.title === "監査ログ | kogane");
        expect(await page.evaluate(() => document.activeElement?.tagName)).toBe("H1");
        expect(await link.getAttribute("aria-current")).toBe("page");

        await rows(page).first().waitFor();
        expect(await rows(page).count()).toBe(50);
        expect(reads).toHaveLength(1);
        expect([...reads[0]!.keys()]).toEqual([]);
        await page.getByText("1ページ目 · このページ50件", { exact: true }).waitFor();
        // The pager's status speaks its label before the state.
        await page.getByText("監査ログのページ：続きがあります", { exact: true }).waitFor();
        // Closed codes appear with their Japanese names; no total is ever shown.
        const text = (await page.locator("main").innerText()).replace(/\s+/gu, " ");
        for (const expected of [
          "確認待ちとして準備",
          "委任されたエージェント",
          "拒否",
          "actor_not_supported",
          "失敗",
          "upstream_unavailable",
          "改訂 1 → 2",
          "変更した項目: 有効・無効、実行パターン",
          "判断の改訂 2件",
          "依頼の状態: 受付済み",
          "停止した実行を解除",
          "1日の上限（2000件）を超えた読み取り37件を集計",
          "記録の照会",
          // The Processor's own alarm and lane records.
          "定期収集の実行の受付",
          "alarm:synthetic-bank-collect",
          "定期実行",
          "処理レーンの1回の実行",
          "lane:purchase-recognition",
          "処理レーン",
          "自動処理",
          "判断の改訂 2件 · 確定の記録 2件",
          "照合の提案（未確定の明細と確定の明細）: 3件",
          "照合の提案（取得元が示す同一の取引）: 1件",
          "判断の改訂 0件 · 確定の記録 0件",
          "定例停止の再調査の提案（案内の変更）: 1件",
          "lane_failed",
        ])
          expect(text).toContain(expected);
        expect(text).not.toMatch(/件中|全\d+件|合計/u);

        // The disclosure holds the identifiers that tie a record to the other logs.
        const details = page.locator(".audit-table details").first();
        await details.locator("summary").click();
        expect(await details.innerText()).toContain("記録ID");

        await page.getByRole("button", { name: "次のページ", exact: true }).click();
        await page
          .getByText("2ページ目 · このページ" + String(FILLER_READS + 13 - 50) + "件", {
            exact: true,
          })
          .waitFor();
        expect(await rows(page).count()).toBe(FILLER_READS + 13 - 50);
        expect(reads.at(-1)!.get("cursor")).toMatch(/^[A-Za-z0-9_-]+$/u);
        await page.getByText("監査ログのページ：最後のページです", { exact: true }).waitFor();
        expect(
          await page.getByRole("button", { name: "次のページ", exact: true }).isDisabled(),
        ).toBe(true);
        await page.getByRole("button", { name: "前のページ", exact: true }).click();
        await page.getByText("1ページ目 · このページ50件", { exact: true }).waitFor();

        // The table scrolls inside its region; the page itself never scrolls sideways.
        expect(await noPageOverflow(page)).toBe(true);
        const prefix = process.env["AUDIT_SCREENSHOT_PREFIX"];
        if (prefix)
          await page.screenshot({ path: `${prefix}-${viewport.name}.png`, fullPage: true });
      } finally {
        await page.close();
      }
    }, 60_000);

  test("filters are the server's closed values, sent as query parameters and reset paging", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
    try {
      await page.goto(`${origin}/audit`);
      await rows(page).first().waitFor();
      // Read a second page first: its cursor belongs to the unfiltered read.
      await page.getByRole("button", { name: "次のページ", exact: true }).click();
      await page
        .getByText(`2ページ目 · このページ${FILLER_READS + 13 - 50}件`, { exact: true })
        .waitFor();
      expect(reads.at(-1)!.has("cursor")).toBe(true);
      const result = page.getByLabel("結果", { exact: true });
      const options = await result.locator("option").allInnerTexts();
      expect(options).toEqual([
        "すべての結果",
        "適用",
        "受付",
        "確認待ちとして準備",
        "読み取り",
        "同じ依頼の再送",
        "拒否",
        "失敗",
        "上限を超えた分の集計",
      ]);
      expect(await page.getByLabel("経路", { exact: true }).locator("option").count()).toBe(6);
      await result.selectOption("refused");
      await page.getByLabel("開始日（日本時間）").fill("2026-10-09");
      await page.getByLabel("終了日（日本時間）").fill("2026-10-09");
      await page.getByRole("button", { name: "条件を適用" }).click();
      await page.waitForURL(`${origin}/audit?result=refused&from=2026-10-09&to=2026-10-09`);
      // A new filter is a new read from the newest record: the earlier cursor is not sent.
      await page.getByText("1ページ目 · このページ1件", { exact: true }).waitFor();
      expect(Object.fromEntries(reads.at(-1)!)).toEqual({
        result: "refused",
        from: "2026-10-09",
        to: "2026-10-09",
      });
      expect(await rows(page).count()).toBe(1);
      expect(await rows(page).first().innerText()).toContain("actor_not_supported");
      // The heading keeps its place: a filter is not a navigation.
      expect(await page.evaluate(() => document.activeElement?.tagName)).not.toBe("H1");

      // A range that ends before it starts is not sent.
      await page.getByLabel("開始日（日本時間）").fill("2026-10-10");
      await page.getByText("開始日を終了日以前にしてください。").waitFor();
      expect(await page.getByRole("button", { name: "条件を適用" }).isDisabled()).toBe(true);

      await page.getByRole("button", { name: "条件をクリア" }).click();
      await page.waitForURL(`${origin}/audit`);
      await page.getByText("1ページ目 · このページ50件", { exact: true }).waitFor();
      expect(reads.at(-1)!.has("cursor")).toBe(false);

      // Browser history changes the filters too, and paging starts again with them.
      await page.goBack();
      await page.waitForURL(`${origin}/audit?result=refused&from=2026-10-09&to=2026-10-09`);
      await page.getByText("1ページ目 · このページ1件", { exact: true }).waitFor();
      expect(await page.getByLabel("結果", { exact: true }).inputValue()).toBe("refused");

      // The Processor's own paths are filters like any other.
      await page.goto(`${origin}/audit?path=lane`);
      await page.getByText("1ページ目 · このページ2件", { exact: true }).waitFor();
      expect(Object.fromEntries(reads.at(-1)!)).toEqual({ path: "lane" });
      expect(await page.getByLabel("経路", { exact: true }).inputValue()).toBe("lane");

      // An empty answer says so, and says nothing about a total.
      await page.goto(`${origin}/audit?operation=reconcile.propose`);
      await page.getByText("この条件に当てはまる記録はありません。").waitFor();
    } finally {
      await page.close();
    }
  }, 60_000);

  test("an operations request's target opens its 依頼の経過 page", async () => {
    const page = await browser.newPage();
    try {
      await page.goto(`${origin}/audit?operation=ops.collection.request`);
      await rows(page).first().waitFor();
      const link = page.getByRole("link", { name: "依頼の経過を見る" });
      expect(await link.count()).toBe(1);
      const target = `/operations/op_${"e".repeat(64)}`;
      expect(await link.getAttribute("href")).toBe(target);
      // Only an `op_` target is a link; plans, schedules and leases stay codes.
      await link.click();
      await page.getByRole("heading", { level: 1, name: "依頼の経過" }).waitFor();
      expect(new URL(page.url()).pathname).toBe(target);
      // This server serves no operation record: the page says it is not found.
      await page.getByText("この依頼は見つかりません。", { exact: false }).waitFor();
    } finally {
      await page.close();
    }
  }, 60_000);

  test("a URL filter outside the closed values is refused before any request", async () => {
    const page = await browser.newPage();
    try {
      await page.goto(`${origin}/audit?result=approved`);
      await page.getByText("このURLの絞り込み条件は指定できません。").waitFor();
      expect(reads).toHaveLength(0);
      await page.getByRole("button", { name: "条件をクリア" }).click();
      await rows(page).first().waitFor();
      expect(reads).toHaveLength(1);
    } finally {
      await page.close();
    }
  }, 60_000);

  // The same two answers the 依頼の一覧 and 依頼の経過 pages explain this way.
  for (const status of [403, 401] as const)
    test(`a ${String(status)} caller is told the log is the operator's, and sees no record`, async () => {
      if (status === 401) unverified = true;
      else operator = false;
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      try {
        await page.goto(`${origin}/audit`);
        await page.getByText("監査ログは管理者だけが表示できます", { exact: true }).waitFor();
        expect(await rows(page).count()).toBe(0);
        expect(await page.locator("h1").innerText()).toBe("監査ログ");
        // The page's own refusal, not the shared error state with its retry.
        expect(await page.getByRole("button", { name: "監査ログを再試行" }).count()).toBe(0);
        expect(await noPageOverflow(page)).toBe(true);
      } finally {
        await page.close();
      }
    }, 60_000);

  test("a malformed page is an error, never a partial table", async () => {
    malformed = true;
    const page = await browser.newPage();
    try {
      await page.goto(`${origin}/audit`);
      await page
        .getByText("受信したデータの形式が対応していません。接続先を確認してください。")
        .waitFor();
      expect(await rows(page).count()).toBe(0);
    } finally {
      await page.close();
    }
  }, 60_000);

  test("a cursor the server no longer honours restarts from the newest record", async () => {
    const page = await browser.newPage();
    try {
      await page.goto(`${origin}/audit`);
      await rows(page).first().waitFor();
      staleCursor = true;
      await page.getByRole("button", { name: "次のページ", exact: true }).click();
      await page.getByText("このページの続きを読み込めません", { exact: true }).waitFor();
      expect(await rows(page).count()).toBe(0);
      await page.getByRole("button", { name: "最新の記録から読み直す" }).click();
      await page.getByText("1ページ目 · このページ50件", { exact: true }).waitFor();
    } finally {
      await page.close();
    }
  }, 60_000);

  test("the log and the non-operator notice pass the accessibility audit", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
    try {
      await page.goto(`${origin}/audit`);
      await rows(page).first().waitFor();
      expect(await auditView(page)).toEqual([]);
      operator = false;
      await page.goto(`${origin}/audit`);
      await page.getByText("監査ログは管理者だけが表示できます", { exact: true }).waitFor();
      expect(await auditView(page)).toEqual([]);
    } finally {
      await page.close();
    }
  }, 60_000);
});
