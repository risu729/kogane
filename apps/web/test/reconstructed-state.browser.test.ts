// 残高の再構成 in the production client against a server whose answers the
// application service itself produces (packages/application/test/reconstructed-state-world.ts),
// refusals included. One answer is reshaped by hand to the form the fold gives
// once coverage is declared (a complete cell with an unexplained difference),
// which no store can produce today: the page must show it as unexplained, with
// its figure, never as an adjustment or a zero. Every value is invented.
import { afterAll, beforeAll, beforeEach, describe, expect } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { auditView } from "./a11y-audit.ts";
import { RECONSTRUCTED_STATE_REFUSALS } from "../../../packages/application/src/query/reconstructed-state-read.ts";
import { reportedStateBody } from "../../../packages/application/test/reported-state-world.ts";
import {
  reconstructedStateOutcome,
  reconstructedStateWorlds,
  WORLD_BANK,
  WORLD_BROKER,
  WORLD_CARD,
  WORLD_EMPTY_LOG,
  WORLD_FROM,
  WORLD_NO_GUARD,
  WORLD_NO_TIME,
  WORLD_SCOPE_BANK,
  WORLD_SCOPE_SAVINGS,
  WORLD_TO,
} from "../../../packages/application/test/reconstructed-state-world.ts";
import { CENTRAL_STORE_CAPABILITIES } from "../../../packages/observation-shared/src/api-schema.ts";
import { settledTest } from "./settle.ts";

const client = join(import.meta.dir, "../dist-production");
const executablePath = process.env["CHROMIUM_PATH"] ?? chromium.executablePath();
const runnable = existsSync(join(client, "index.html")) && existsSync(executablePath);
if (!runnable && (!existsSync(join(client, "index.html")) || process.env["CI"] === "true"))
  process.exitCode = 1;

/** Not a world: the bank answer reshaped to a complete cell with an unexplained difference. */
const UNEXPLAINED = "acct-unexplained";
/** Not a world: the bank answer with its start figure reshaped to a liability-positive metric. */
const LIABILITY = "acct-liability";

// Launched while the module loads, and only for a suite that runs: a timeout
// kills a browser a hook launched (test/settle.ts).
let browser: Browser;
if (runnable) browser = await chromium.launch({ executablePath });
const test = settledTest();

describe.if(runnable)("reconstructed state", () => {
  let server: ReturnType<typeof Bun.serve>;
  let origin: string;
  let advertised = true;
  let tooMany = false;
  /** Whether the reported state is the broker's. */
  let holdings = false;
  const requests: URL[] = [];
  const worlds = reconstructedStateWorlds();
  beforeEach(() => {
    advertised = true;
    tooMany = false;
    holdings = false;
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
              reportedStateOnDate: true,
              reconstructedStateOnDate: advertised,
            },
          });
        if (url.pathname === "/api/v2/reported-state")
          return Response.json(
            await reportedStateBody(
              worlds.get(holdings ? WORLD_BROKER : WORLD_BANK)!.store,
              url.searchParams.get("date")!,
            ),
          );
        if (url.pathname === "/api/v2/reconstructed-state") {
          requests.push(url);
          if (tooMany) return Response.json({ error: "result_limit_exceeded" }, { status: 413 });
          const params = new URLSearchParams(url.searchParams);
          const unexplained = params.get("account") === UNEXPLAINED;
          const liability = params.get("account") === LIABILITY;
          if (unexplained || liability) params.set("account", WORLD_BANK);
          const outcome = await reconstructedStateOutcome(worlds, params);
          if (!outcome.ok)
            return Response.json(
              { error: outcome.refusal, requestId: "synthetic" },
              { status: RECONSTRUCTED_STATE_REFUSALS[outcome.refusal].status },
            );
          if (liability) {
            // As the fold orients a liability-positive figure: negated.
            const body = structuredClone(outcome.body);
            const start = body.reconstruction!.cells[0]!.start!;
            start.signMeaning = "liability-positive";
            const negated = structuredClone(start.reported);
            if (negated.value.status === "exact")
              negated.value.value = { ...negated.value.value, coefficient: "-10000" };
            start.oriented = negated;
            // The scope stays the bank account's: the client checks it against the fold's.
            return Response.json(body);
          }
          if (!unexplained) return Response.json(outcome.body);
          const body = structuredClone(outcome.body);
          const cell = body.reconstruction!.cells[0]!;
          cell.gaps = [];
          cell.partition = "complete";
          cell.explanation.status = "difference_unexplained";
          cell.explanation.reasonCode = null;
          // The fold reaches a complete cell only when the families are evented.
          body.reconstruction!.accounts[0]!.familyCoverage = "evented";
          return Response.json({ ...body, status: "complete", reasons: [] });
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

  async function open(): Promise<Page> {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
    await page.goto(`${origin}/reconstruction`);
    await page.getByRole("heading", { name: "残高の再構成", exact: true }).waitFor();
    return page;
  }
  async function ask(
    page: Page,
    account: string,
    fields: { from?: string; to?: string } = {},
  ): Promise<void> {
    await page.getByLabel("口座 ID", { exact: true }).fill(account);
    await page.getByLabel("開始日", { exact: true }).fill(fields.from ?? WORLD_FROM);
    await page.getByLabel("終了日", { exact: true }).fill(fields.to ?? WORLD_TO);
    await page.getByRole("button", { name: "表示する", exact: true }).click();
  }
  async function answered(page: Page): Promise<string> {
    await page
      .getByRole("heading", { name: `${WORLD_FROM} → ${WORLD_TO} の再構成`, exact: true })
      .waitFor();
    return page.locator("main").innerText();
  }

  test("an unadvertised feature has no navigation entry and requests nothing", async () => {
    advertised = false;
    const page = await open();
    expect(await page.getByRole("link", { name: "残高の再構成", exact: true }).count()).toBe(0);
    await page.getByText("この接続先は残高の再構成を提供していません。").waitFor();
    expect(requests).toHaveLength(0);
    await page.close();
  }, 30_000);

  test("nothing is asked until an account and a range are chosen", async () => {
    const page = await open();
    expect(
      await page.getByRole("link", { name: "残高の再構成", exact: true }).getAttribute("href"),
    ).toBe("/reconstruction");
    await page.getByText("口座と期間を選ぶと、報告値と再構成値を並べて表示します。").waitFor();
    // The accounts reported on the end date are offered; any id may be typed.
    await page.getByLabel("終了日", { exact: true }).fill(WORLD_TO);
    await page.locator("#reconstructed-accounts option").first().waitFor({ state: "attached" });
    expect(
      await page
        .locator("#reconstructed-accounts option")
        .evaluateAll((options) => options.map((option) => (option as HTMLOptionElement).value)),
    ).toContain(WORLD_BANK);
    expect(requests).toHaveLength(0);
    await page.close();
  }, 30_000);

  test("reported, reconstructed and reported side by side, the difference kept as it is", async () => {
    const page = await open();
    await ask(page, WORLD_BANK);
    const main = await answered(page);
    const table = await page.getByRole("region", { name: "残高ごとの比較" }).innerText();
    expect(table).toContain("10,000 JPY");
    expect(table).toContain("9,000 JPY");
    expect(table).toContain("8,500 JPY");
    // reported − reconstructed, exact; not a zero and not an adjustment.
    expect(table).toContain("-500 JPY");
    expect(table).toContain("比較できない");
    expect(table).toContain("reconstruction_incomplete");
    expect(table).toContain("適用 1 件 -1,000 JPY");
    // The status and every reason as closed codes.
    expect(main).toContain("一部のみ");
    expect(main).toContain("family_not_evented");
    expect(main).toContain("history_coverage_unknown");
    // The knowledge the answer used.
    const knowledge = await page.getByRole("region", { name: "使用した採用知識" }).innerText();
    expect(knowledge).toContain("使用したコミット");
    expect(knowledge).toContain("2 番");
    expect(knowledge).toContain("確定");
    expect(knowledge).toContain("core-epoch-1");
    expect(knowledge).toContain("口座対応の世代");
    expect(knowledge).toContain("採用知識の版");
    // The card purchase on the card account is another basis, listed as such.
    const dispositions = await page
      .getByRole("region", { name: "イベントの扱いの一覧" })
      .innerText();
    expect(dispositions).toContain("ev-settle@1#0");
    // A row with no gap says so in words, never a dash (INV05).
    const reasons = await page
      .getByRole("region", { name: "イベントの扱いの一覧" })
      .locator("tbody tr td:last-child")
      .allInnerTexts();
    expect(reasons).toEqual(["なし", "なし"]);
    expect(requests.at(-1)?.searchParams.get("account")).toBe(WORLD_BANK);
    await page.close();
  }, 30_000);

  test("the bank's own list says what the change is made of, each row linked", async () => {
    const page = await open();
    await ask(page, WORLD_BANK);
    await answered(page);
    const region = page.getByRole("region", { name: "銀行の明細で見た残高の変化の一覧" });
    const cells = await region.locator("tbody td").allInnerTexts();
    // The change, and which two captures it lies between.
    expect(cells[0]).toStartWith("-1,500 JPY");
    expect(cells[0]).toContain("開始の取得 2026-03-01T03:00:00.000Z");
    expect(cells[0]).toContain("終了の取得 2026-03-31T03:00:00.000Z");
    expect(cells[1]).toContain("1 件 -1,000 JPY");
    expect(cells[2]).toContain("1 件 -500 JPY");
    expect(cells[3]).toContain("0 JPY");
    expect(cells[3]).toContain("合計は一致");
    await region.getByText("記録していない明細", { exact: true }).click();
    const row = region.getByRole("link", { name: "2026-03-20 Synthetic cash machine" });
    expect(await row.getAttribute("href")).toMatch(/^\/observations\/transaction\/\d+$/u);
    await region.getByText("記録済みの明細", { exact: true }).click();
    await region.getByRole("link", { name: "2026-03-15 Synthetic card debit" }).waitFor();
    // A list that cannot be compared says why, never a figure.
    await ask(page, WORLD_NO_TIME);
    await region.getByText("合計を出せません").waitFor();
    expect(await region.innerText()).toContain("start_list_missing");
    expect(await region.innerText()).not.toContain("合計は一致");
    await page.close();
  }, 30_000);

  test("an answer can be pinned to its commit and asked again by sequence", async () => {
    const page = await open();
    await ask(page, WORLD_BANK);
    await answered(page);
    await page.getByRole("button", { name: "このコミットに固定して表示する" }).click();
    await page.waitForFunction(() => document.body.innerText.includes("コミット 2"));
    const pinned = requests.at(-1)!;
    expect(pinned.searchParams.get("commitSeq")).toBe("2");
    expect(pinned.searchParams.get("coreEpoch")).toBe("core-epoch-1");
    await page.close();
  }, 30_000);

  test("an unexplained difference is shown as unexplained, with its figure", async () => {
    const page = await open();
    await ask(page, UNEXPLAINED);
    await answered(page);
    const table = await page.getByRole("region", { name: "残高ごとの比較" }).innerText();
    expect(table).toContain("説明できない差");
    expect(table).toContain("-500 JPY");
    expect(table).not.toContain("一致");
    await page.close();
  }, 30_000);

  test("a figure the fold cannot compute is shown absent with its reason, never as zero", async () => {
    const page = await open();
    await ask(page, WORLD_NO_TIME);
    await answered(page);
    const table = await page.getByRole("region", { name: "残高ごとの比較" }).innerText();
    expect(table).toContain("算出できない");
    expect(table).toContain("event_time_unknown");
    expect(table).not.toMatch(/(?:^|\s)0 JPY/u);
    expect(table).not.toContain("-0 JPY");
    await page.close();
  }, 30_000);

  test("a liability-positive figure is shown as compared, with the provider's figure and a sign note", async () => {
    const page = await open();
    await ask(page, LIABILITY);
    await answered(page);
    const table = await page.getByRole("region", { name: "残高ごとの比較" }).innerText();
    expect(table).toContain("-10,000 JPY");
    expect(table).toContain("取得元の表示 10,000 JPY");
    expect(table).toContain("符号を反転");
    // The asset-positive end figure carries no such note.
    expect(table.match(/符号を反転/gu)).toHaveLength(1);
    await page.close();
  }, 30_000);

  test("refusals are shown as refusals with their codes", async () => {
    const page = await open();
    await ask(page, "acct-nowhere");
    await page.getByText("登録されていない口座 ID があります。").waitFor();
    expect(await page.locator("main").innerText()).toContain("unknown_account");
    // A cut past the log's end, asked by sequence.
    await page.getByLabel("口座 ID", { exact: true }).fill(WORLD_BANK);
    await page.locator('select[name="reconstructed-cut"]').selectOption("sequence");
    await page.getByLabel("コミット記録の世代", { exact: true }).fill("core-epoch-1");
    await page.getByLabel("コミット番号", { exact: true }).fill("99");
    await page.getByRole("button", { name: "表示する", exact: true }).click();
    await page.getByText("指定したコミット番号はまだ記録されていません。").waitFor();
    // A range the route would refuse is not sent at all.
    const sent = requests.length;
    await page.locator('select[name="reconstructed-cut"]').selectOption("latest");
    await page.getByLabel("開始日", { exact: true }).fill("2025-01-01");
    await page.getByText("期間は366日以内にしてください。").waitFor();
    expect(await page.getByRole("button", { name: "表示する", exact: true }).isDisabled()).toBe(
      true,
    );
    expect(requests).toHaveLength(sent);
    await page.close();
  }, 30_000);

  test("a store without CORE 0070 and a card account are refused as statuses, never as zero", async () => {
    const page = await open();
    await ask(page, WORLD_NO_GUARD);
    let main = await answered(page);
    expect(main).toContain("再構成できません。");
    expect(main).toContain("economic_guard_missing");
    expect(await page.getByRole("region", { name: "残高ごとの比較" }).count()).toBe(0);
    await ask(page, WORLD_CARD);
    await page.waitForFunction(() => document.body.innerText.includes("no_reported_container"));
    main = await page.locator("main").innerText();
    expect(main).toContain("再構成の対象外");
    expect(main).toContain("0 という意味ではありません");
    await page.close();
  }, 30_000);

  test("several accounts are asked at once and shown per account, never added", async () => {
    const page = await open();
    await ask(page, `${WORLD_SCOPE_SAVINGS}, ${WORLD_SCOPE_BANK}`);
    const main = await answered(page);
    // As typed, one parameter per account; the answer lists them sorted.
    expect(requests.at(-1)?.searchParams.getAll("account")).toEqual([
      WORLD_SCOPE_SAVINGS,
      WORLD_SCOPE_BANK,
    ]);
    expect(main).toContain("口座（2件）");
    expect(main).toContain("判定と理由は指定した口座全体のものです。");
    const table = await page.getByRole("region", { name: "残高ごとの比較" }).innerText();
    expect(table).toContain(WORLD_SCOPE_BANK);
    expect(table).toContain(WORLD_SCOPE_SAVINGS);
    expect(table).toContain("9,000 JPY");
    expect(table).toContain("49,900 JPY");
    expect(table).toContain("49,800 JPY");
    // Nothing totalled across the two accounts, grouped or not.
    for (const total of ["58,900", "58,800", "58900", "58800"]) expect(table).not.toContain(total);
    const accounts = await page
      .getByRole("region", { name: "口座ごとの状況", exact: true })
      .innerText();
    expect(accounts).toContain(WORLD_SCOPE_BANK);
    expect(accounts).toContain(WORLD_SCOPE_SAVINGS);
    const dispositions = await page
      .getByRole("region", { name: "イベントの扱いの一覧" })
      .innerText();
    expect(dispositions).toContain("ev-scope-savings@1#0");
    expect(await auditView(page)).toEqual([]);
    // A repeated id is named before anything is sent.
    const sent = requests.length;
    await page
      .getByLabel("口座 ID", { exact: true })
      .fill(`${WORLD_SCOPE_BANK} ${WORLD_SCOPE_BANK}`);
    await page.getByText("同じ口座 ID が2回以上入力されています。").waitFor();
    expect(await page.getByRole("button", { name: "表示する", exact: true }).isDisabled()).toBe(
      true,
    );
    expect(requests).toHaveLength(sent);
    await page.close();
  }, 60_000);

  test("the holdings by trade date are named and counted in units, not in an instrument id", async () => {
    holdings = true;
    const page = await open();
    await page.locator('select[name="reconstructed-basis"]').selectOption("trade-date");
    await ask(page, WORLD_BROKER);
    await answered(page);
    expect(requests.at(-1)!.searchParams.get("basis")).toBe("trade-date");
    const rows = page.getByRole("region", { name: "残高ごとの比較" }).locator("tbody tr");
    const row = rows.filter({ hasText: "inst-alpha" });
    await row.getByText("Synthetic 9001 9001").waitFor();
    const text = await row.innerText();
    expect(text).toContain("inst-alpha");
    expect(text).toContain("適用 1 件 50");
    expect(text).not.toContain("50 inst-alpha");
    expect(await row.locator("td.num").allInnerTexts()).toEqual([
      expect.stringMatching(/^100\b/u),
      "150",
      expect.stringMatching(/^150\b/u),
      expect.stringMatching(/^0\b/u),
    ]);
    // A security reported on neither date is a holding too, never a balance.
    const passing = await rows.filter({ hasText: "inst-passing" }).innerText();
    expect(passing).toContain("数量");
    expect(passing).not.toContain("残高");
    expect(passing).toContain("適用 1 件 5");
    expect(passing).not.toContain("5 inst-passing");
    // An edited but unsent end date does not change what the answer shows.
    const shown = await page.locator('input[name="reconstructed-to"]').inputValue();
    await page.locator('input[name="reconstructed-to"]').fill("2026-01-15");
    await page.waitForLoadState("networkidle");
    expect(await row.innerText()).toBe(text);
    await page.locator('input[name="reconstructed-to"]').fill(shown);
    const main = await page.locator("main").innerText();
    expect(main).toContain("保有数量（約定日）");
    expect(main).not.toContain("positions_not_folded");
    expect(await auditView(page)).toEqual([]);
    const prefix = process.env["RECONSTRUCTED_STATE_SCREENSHOT_PREFIX"];
    if (prefix) await page.screenshot({ path: `${prefix}-holdings.png`, fullPage: true });
    // The balances leave the holdings out, and say where they are.
    await page.locator('select[name="reconstructed-basis"]').selectOption("cash");
    await page.getByRole("button", { name: "表示する", exact: true }).click();
    await page
      .getByText("対象で「保有数量」を選ぶと再構成します", { exact: false })
      .first()
      .waitFor();
    await page.close();
  }, 60_000);

  test("one account shows no per-account columns", async () => {
    const page = await open();
    await ask(page, WORLD_BANK);
    await answered(page);
    expect(await page.getByRole("region", { name: "口座ごとの状況", exact: true }).count()).toBe(0);
    const header = await page
      .getByRole("region", { name: "残高ごとの比較" })
      .locator("thead")
      .innerText();
    expect(header).not.toContain("口座");
    await page.close();
  }, 30_000);

  test("a cut at or after the log's last commit is marked provisional", async () => {
    const page = await open();
    await ask(page, WORLD_EMPTY_LOG);
    await answered(page);
    const knowledge = await page.getByRole("region", { name: "使用した採用知識" }).innerText();
    expect(knowledge).toContain("暫定");
    expect(await page.locator("main").innerText()).toContain("log_empty");
    await page.close();
  }, 30_000);

  test("an account past the bounds says so instead of a partial answer", async () => {
    tooMany = true;
    const page = await open();
    await ask(page, WORLD_BANK);
    await page.getByText("一部だけの再構成はしません。", { exact: false }).waitFor();
    await page.close();
  }, 30_000);

  test("the page fits a phone width without sideways page scroll", async () => {
    const page = await open();
    await ask(page, WORLD_BANK);
    await answered(page);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
    ).toBe(true);
    const prefix = process.env["RECONSTRUCTED_STATE_SCREENSHOT_PREFIX"];
    if (prefix) {
      await page.screenshot({ path: `${prefix}-mobile.png`, fullPage: true });
      await page.setViewportSize({ width: 1280, height: 1000 });
      await page.screenshot({ path: `${prefix}-desktop.png`, fullPage: true });
    }
    await page.close();
  }, 30_000);

  test("the asking and answered page pass the accessibility audit", async () => {
    const page = await open();
    expect(await auditView(page)).toEqual([]);
    await ask(page, WORLD_BANK);
    await answered(page);
    expect(await auditView(page)).toEqual([]);
    await page.close();
  }, 60_000);
});
