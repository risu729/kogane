// End-to-end smoke tests through a real browser.
//
// These exist for the one thing the API tests cannot check: that the client
// actually renders, and that the invariants survive the round trip through
// JSON and React. They are deliberately few — the API tests cover the query
// logic far more cheaply, and duplicating them here would be pure cost.
//
// What is worth a browser is the provenance walk: holding an observation and
// the bytes it came from at the same time is the whole point of this tool.
//
// Skipped unless a Chromium binary is available. The environment provides one
// at PLAYWRIGHT_BROWSERS_PATH; CHROMIUM_PATH overrides it.

import { afterAll, beforeAll, describe, expect } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { createApi } from "../src/api.ts";
import { insertObservation, insertParseRun, publishParseRun } from "../src/store.ts";
import { buildFixture, RETIRED_DESCRIPTION } from "./fixture.ts";
import { auditPage, openDisclosures, tabWalk } from "../../../apps/web/test/a11y-audit.ts";
import { settledTest } from "../../../apps/web/test/settle.ts";

const CLIENT_DIR = join(import.meta.dir, "..", "..", "..", "apps", "web", "dist");

function chromiumPath(): string | undefined {
  const explicit = process.env["CHROMIUM_PATH"];
  if (explicit && existsSync(explicit)) return explicit;
  const installed = chromium.executablePath();
  if (existsSync(installed)) return installed;
  const root = process.env["PLAYWRIGHT_BROWSERS_PATH"];
  if (!root || !existsSync(root)) return undefined;
  // The installed build number varies; take whichever full chromium is present.
  for (const entry of readdirSync(root)) {
    if (!entry.startsWith("chromium-")) continue;
    for (const relative of [
      "chrome-linux/chrome",
      "chrome-linux64/chrome",
      "chrome-win64/chrome.exe",
    ]) {
      const candidate = join(root, entry, relative);
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

const executablePath = chromiumPath();
const clientBuilt = existsSync(join(CLIENT_DIR, "index.html"));
const runnable = executablePath !== undefined && clientBuilt;

if (!runnable) {
  const reason = !clientBuilt
    ? "the client is not built (run `mise run //apps/web:build`)"
    : "no Chromium binary was found";
  console.log(`browser tests skipped: ${reason}`);
  // A missing Chromium is an environment fact and skipping is right. A missing
  // build is a step the developer forgot, and reporting it as a green run
  // would let a broken client pass unnoticed, so it fails the suite instead.
  if (!clientBuilt || process.env["CI"] === "true") {
    process.exitCode = 1;
    console.log(
      "  -> failing the suite: `bun test` cannot vouch for a client that was never built",
    );
  }
}

// Launched while the module loads, and only for a suite that runs: a timeout
// kills a browser a hook launched (apps/web/test/settle.ts).
let browser: Browser;
if (runnable) browser = await chromium.launch({ executablePath: executablePath! });
const test = settledTest();

describe.if(runnable)("evidence browser in a real browser", () => {
  const fixture = buildFixture();
  let baseUrl: string;
  let server: ReturnType<typeof Bun.serve>;
  const consoleErrors: string[] = [];

  const TIMEOUT_MS = 60_000;

  beforeAll(async () => {
    // A second parse run whose output must never reach a current view, but
    // must stay reachable through the artifact that produced it.
    const staleRunId = insertParseRun(fixture.store, {
      artifactId: fixture.artifactId,
      parserName: "browser-probe",
      parserVersion: "0.1.0",
      parsedAt: "2026-08-28T00:00:00Z",
      status: "ok",
      warnings: [],
    });
    insertObservation(fixture.store, staleRunId, {
      kind: "transaction",
      sourceAccount: "probe:account",
      description: RETIRED_DESCRIPTION,
      amountMinor: 7,
      currency: "JPY",
      rawLocator: "json:$",
      extra: {},
    });
    const freshRunId = insertParseRun(fixture.store, {
      artifactId: fixture.artifactId,
      parserName: "browser-probe",
      parserVersion: "0.2.0",
      parsedAt: "2026-08-28T00:00:01Z",
      status: "ok",
      warnings: [],
    });
    insertObservation(fixture.store, freshRunId, {
      kind: "transaction",
      sourceAccount: "probe:account",
      // Provider text shaped like markup must reach the screen as text.
      description: "BROWSER_FRESH <script>window.__xss = true</script>",
      amountMinor: -1180,
      currency: "JPY",
      rawLocator: "json:$",
      extra: {},
    });
    publishParseRun(fixture.store, fixture.artifactId, "browser-probe", freshRunId);

    const app = createApi(fixture.store, {
      serveClient: async (request) => {
        const pathname = new URL(request.url).pathname;
        const candidate = join(CLIENT_DIR, pathname);
        if (candidate.startsWith(CLIENT_DIR) && pathname !== "/") {
          const file = Bun.file(candidate);
          if (await file.exists()) return new Response(file);
        }
        return new Response(Bun.file(join(CLIENT_DIR, "index.html")));
      },
    });
    server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.fetch });
    baseUrl = `http://127.0.0.1:${server.port}`;
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    server?.stop(true);
  });

  const views: Record<string, string> = {
    "/": "#sources",
    "/transactions": "#transactions",
    "/balances": "#latest-balances",
    "/positions": 'section[aria-label="保有資産の表示条件"]',
    "/artifacts": "#artifacts",
    [`/artifacts/${fixture.artifactId}`]: "#parse-runs",
    "/observations/transaction/1": "#stored-row",
    "/no-such-view": "main h1",
  };

  // An idle network can precede even the metadata fetch, and on a busy machine
  // React may not have rendered by then. These existing markers are inside each
  // view's data boundary (or the static 404 view), so a test reads a view's
  // state only once its marker is visible.
  async function viewReady(page: Page, path: string): Promise<void> {
    const selector = views[path];
    if (!selector) throw new Error(`No readiness marker for ${path}`);
    await page.locator(selector).waitFor({ state: "visible", timeout: 10_000 });
  }

  async function open(path: string, preparedPage?: Page): Promise<{ text: string; xss: boolean }> {
    if (!views[path]) throw new Error(`No readiness marker for ${path}`);
    const page = preparedPage ?? (await browser.newPage());
    page.on("console", (message) => {
      if (message.type() === "error") consoleErrors.push(`${path}: ${message.text()}`);
    });
    page.on("pageerror", (error) => consoleErrors.push(`${path}: ${error.message}`));
    try {
      await page.goto(baseUrl + path, { waitUntil: "networkidle" });
      await viewReady(page, path);
      const text = await page.locator("body").innerText();
      const xss = await page.evaluate(() => (globalThis as { __xss?: boolean }).__xss === true);
      return { text, xss };
    } finally {
      await page.close();
    }
  }

  test(
    "every view renders without a console error",
    async () => {
      for (const path of Object.keys(views)) {
        const { text } = await open(path);
        expect(text.length).toBeGreaterThan(100);
      }
      expect(consoleErrors).toEqual([]);
    },
    TIMEOUT_MS,
  );

  test(
    "every view passes the accessibility audit at desktop and phone widths",
    async () => {
      const findings: string[] = [];
      for (const [width, mobile] of [
        [1280, false],
        [390, true],
      ] as const) {
        const page = await browser.newPage({ viewport: { width, height: 900 } });
        try {
          for (const [path, selector] of Object.entries(views)) {
            await page.goto(baseUrl + path, { waitUntil: "networkidle" });
            await page.locator(selector).waitFor({ state: "visible", timeout: 10_000 });
            await page.locator(".skeleton-bar").first().waitFor({ state: "detached" });
            const prefix = `${String(width)}px ${path}: `;
            for (const finding of await auditPage(page, { mobile }))
              findings.push(prefix + finding);
            for (const finding of await tabWalk(page)) findings.push(prefix + finding);
            await openDisclosures(page);
            for (const finding of await auditPage(page, { mobile }))
              findings.push(`${prefix}(disclosures open) ${finding}`);
          }
        } finally {
          await page.close();
        }
      }
      expect(findings).toEqual([]);
    },
    TIMEOUT_MS,
  );

  test(
    "open waits for rendered views when API requests start after network idle",
    async () => {
      for (const path of Object.keys(views)) {
        const page = await browser.newPage();
        await page.addInitScript(() => {
          let release!: () => void;
          const gate = new Promise<void>((resolve) => {
            release = resolve;
          });
          Object.assign(globalThis, { releaseSyntheticApiStart: release });
          const originalFetch = globalThis.fetch;
          globalThis.fetch = Object.assign(async (...args: Parameters<typeof fetch>) => {
            if (typeof args[0] === "string" && args[0].startsWith("/api/")) await gate;
            return originalFetch(...args);
          }, originalFetch);
        });
        // Exercise the same helper as the current/retired/XSS assertions, not
        // a second implementation of its readiness wait.
        const snapshot = open(path, page);
        try {
          await page.waitForURL(baseUrl + path, { waitUntil: "networkidle" });
          // The gate holds every API request, so the loading state is stable
          // once React has rendered it; an idle network does not imply that.
          await page.getByText("接続情報を読み込んでいます").first().waitFor({ timeout: 10_000 });
          expect(await page.locator("body").innerText()).toContain("接続情報を読み込んでいます");
          expect(await page.locator(views[path]!).count()).toBe(0);
          await page.evaluate(() => {
            (
              globalThis as typeof globalThis & { releaseSyntheticApiStart(): void }
            ).releaseSyntheticApiStart();
          });
          const result = await snapshot;
          expect(result.text).not.toContain("接続情報を読み込んでいます");
          expect(result.xss).toBe(false);
          if (path === "/transactions") {
            expect(result.text).toContain("BROWSER_FRESH");
            expect(result.text).toContain("<script>window.__xss = true</script>");
            expect(result.text).not.toContain(RETIRED_DESCRIPTION);
          } else if (path === `/artifacts/${fixture.artifactId}`) {
            expect(result.text).toContain(RETIRED_DESCRIPTION);
            expect(result.text).toContain("旧");
          }
        } finally {
          await page.close();
          await snapshot.catch(() => undefined);
        }
      }
    },
    TIMEOUT_MS,
  );

  test(
    "a superseded observation is hidden here and reachable there",
    async () => {
      const current = await open("/transactions");
      expect(current.text).toContain("BROWSER_FRESH");
      expect(current.text).not.toContain(RETIRED_DESCRIPTION);

      const artifact = await open(`/artifacts/${fixture.artifactId}`);
      expect(artifact.text).toContain(RETIRED_DESCRIPTION);
      expect(artifact.text).toContain("旧");
    },
    TIMEOUT_MS,
  );

  test(
    "provider text shaped like markup renders as text, not as an element",
    async () => {
      const { text, xss } = await open("/transactions");
      expect(xss).toBe(false);
      expect(text).toContain("<script>window.__xss = true</script>");
    },
    TIMEOUT_MS,
  );

  test(
    "amounts are formatted from minor units, never through a float",
    async () => {
      const { text } = await open("/transactions");
      expect(text).toContain("-1,180 JPY");
      expect(text).toContain("1,024.53 USD");
    },
    TIMEOUT_MS,
  );

  test(
    "the provenance walk reaches the bytes for all four observation kinds",
    async () => {
      const page = await browser.newPage();
      for (const kind of ["transaction", "balance", "position", "valuation"]) {
        await page.goto(`${baseUrl}/observations/${kind}/1`, {
          waitUntil: "networkidle",
        });
        // The raw link is part of the loaded record, not of the loading state.
        await page.locator('a[href^="/api/raw/"]').first().waitFor({ timeout: 10_000 });
        const text = await page.locator("body").innerText();
        for (const step of ["解析", "原本", "取得"]) {
          expect(text).toContain(step);
        }
        const href = await page.locator('a[href^="/api/raw/"]').first().getAttribute("href");
        expect(href).toMatch(/^\/api\/raw\/[0-9a-f]{64}$/u);

        // The link is not decoration: it returns the exact stored bytes.
        const response = await page.request.get(baseUrl + href!);
        expect(response.status()).toBe(200);
        const digest = new Bun.CryptoHasher("sha256")
          .update(new Uint8Array(await response.body()))
          .digest("hex");
        expect(href).toBe(`/api/raw/${digest}`);
      }
      await page.close();
    },
    TIMEOUT_MS,
  );

  test(
    "refresh keeps unavailable source and account filters visible until cleared",
    async () => {
      const page = await browser.newPage();
      for (const path of ["transactions", "balances"]) {
        let changed = false;
        await page.route(`**/api/${path}`, async (route) => {
          const response = await route.fetch();
          const data = await response.json();
          if (changed) {
            for (const key of path === "transactions" ? ["transactions"] : ["latest", "history"]) {
              data[key] = data[key].map((row: Record<string, unknown>) => ({
                ...row,
                source_id: "replacement-bank",
                source_account: "replacement-account",
              }));
            }
          }
          await route.fulfill({ response, json: data });
        });
        await page.goto(`${baseUrl}/${path}`, { waitUntil: "networkidle" });
        const source = page.getByLabel("取得元", { exact: true });
        const account = page.getByLabel("口座", { exact: true });
        await source.selectOption("demo-bank");
        const accountValue = await account.locator("option").nth(1).getAttribute("value");
        expect(accountValue).toBeTruthy();
        await account.selectOption(accountValue!);
        changed = true;
        await page.getByRole("button", { name: "表示を更新", exact: true }).click();
        await source
          .locator("option", { hasText: "今回の記録に含まれません" })
          .waitFor({ state: "attached" });
        expect(await source.inputValue()).toBe("demo-bank");
        expect(await account.inputValue()).toBe(accountValue!);
        expect(await account.locator("option:checked").innerText()).toContain(
          "今回の記録に含まれません",
        );
        expect(await page.locator('tbody a[href^="/observations/"]').count()).toBe(0);
        const emptyRegion =
          path === "balances"
            ? page.getByRole("region", { name: "項目ごとの最新の記録", exact: true })
            : page.locator("tbody").first();
        expect(await emptyRegion.innerText()).toContain("ありません");
        await page.getByRole("button", { name: "条件をクリア", exact: true }).click();
        expect(await source.inputValue()).toBe("");
        expect(await account.inputValue()).toBe("");
        expect(await page.locator("tbody").first().innerText()).toContain("replacement-account");
      }
      await page.close();
    },
    TIMEOUT_MS,
  );

  test(
    "source and date filters narrow observations without treating missing dates as matches",
    async () => {
      const page = await browser.newPage();
      await page.goto(`${baseUrl}/transactions`, { waitUntil: "networkidle" });
      await page.getByLabel("取得元", { exact: true }).selectOption("demo-bank");
      await page.getByLabel("開始日", { exact: true }).fill("2026-08-20");
      await page.getByLabel("終了日", { exact: true }).fill("2026-08-20");
      const rows = page.locator("tbody");
      expect(await rows.innerText()).toContain("Inbound transfer");
      expect(await rows.innerText()).not.toContain("BROWSER_FRESH");
      expect(await rows.innerText()).not.toContain("Coffee");
      await page.getByLabel("開始日", { exact: true }).fill("2026-08-21");
      expect(await page.getByLabel("開始日", { exact: true }).getAttribute("aria-invalid")).toBe(
        "true",
      );
      expect(await page.getByRole("alert").innerText()).toContain("開始日を終了日以前");
      expect(await rows.innerText()).not.toContain("Inbound transfer");
      await page.getByRole("button", { name: "条件をクリア", exact: true }).click();
      expect(await rows.innerText()).toContain("BROWSER_FRESH");
      await page.close();
    },
    TIMEOUT_MS,
  );

  test(
    "request failures are visible and retry recovers instead of claiming an empty store",
    async () => {
      const page = await browser.newPage();
      let fail = true;
      await page.route("**/api/transactions", async (route) => {
        if (!fail) return route.continue();
        return route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({
            error: "private-upstream-diagnostic-must-not-render",
          }),
        });
      });
      await page.goto(`${baseUrl}/transactions`);
      await page.locator("main").getByRole("alert").waitFor();
      expect(await page.locator("body").innerText()).not.toContain("private-upstream-diagnostic");
      expect(await page.locator("tbody").count()).toBe(0);
      fail = false;
      await page.locator("main").getByRole("button", { name: "取引を再試行", exact: true }).click();
      await page.getByText("BROWSER_FRESH", { exact: false }).waitFor();
      await page.close();
    },
    TIMEOUT_MS,
  );

  test(
    "mobile views keep navigation and tables within the viewport",
    async () => {
      const page = await browser.newPage({
        viewport: { width: 390, height: 844 },
      });
      for (const path of ["/", "/transactions", "/balances", "/positions", "/artifacts"]) {
        await page.goto(baseUrl + path, { waitUntil: "networkidle" });
        // Measure the rendered view, not the page before React has drawn it.
        await viewReady(page, path);
        const dimensions = await page.evaluate(() => ({
          width: window.innerWidth,
          document: document.documentElement.scrollWidth,
        }));
        expect(dimensions.document).toBeLessThanOrEqual(dimensions.width + 1);
        expect(await page.getByRole("navigation").count()).toBeGreaterThan(0);
      }
      await page.close();
    },
    TIMEOUT_MS,
  );

  test(
    "large responses render 50 rows at a time and filtering resets the page",
    async () => {
      const page = await browser.newPage();
      await page.route("**/api/transactions", async (route) => {
        const original = await route.fetch();
        const data = await original.json();
        const transactions = Array.from({ length: 125 }, (_, index) => ({
          ...data.transactions[0],
          id: index + 1000,
          description: `Pagination item ${index + 1}`,
        }));
        await route.fulfill({ response: original, json: { transactions } });
      });
      await page.goto(`${baseUrl}/transactions`, { waitUntil: "networkidle" });
      // count() does not wait, and networkidle can settle before the rows render.
      await page.locator("tbody tr").first().waitFor();
      expect(await page.locator("tbody tr").count()).toBe(50);
      await page.getByRole("button", { name: "次へ", exact: true }).click();
      expect(await page.locator("tbody").innerText()).toContain("Pagination item 51");
      await page.getByRole("navigation").getByRole("link", { name: "残高", exact: true }).click();
      await page.goBack({ waitUntil: "networkidle" });
      await viewReady(page, "/transactions");
      expect(await page.locator("tbody").innerText()).toContain("Pagination item 51");
      await page.getByLabel("内容を検索", { exact: true }).fill("Pagination item 125");
      expect(await page.locator("tbody tr").count()).toBe(1);
      expect(await page.locator("tbody").innerText()).toContain("Pagination item 125");
      expect(await page.getByRole("button", { name: "前へ", exact: true }).isDisabled()).toBe(true);
      await page.close();
    },
    TIMEOUT_MS,
  );

  test(
    "a failed refresh preserves the previous records with a warning",
    async () => {
      const page = await browser.newPage();
      let fail = false;
      await page.route("**/api/transactions", async (route) => {
        if (!fail) return route.continue();
        return route.fulfill({
          status: 503,
          contentType: "application/json",
          body: "{}",
        });
      });
      await page.goto(`${baseUrl}/transactions`, { waitUntil: "networkidle" });
      // networkidle can settle before the transactions request starts on a
      // slow runner (metadata answers, then the page mounts and fetches).
      // Flipping the route before that first request is sent fails the
      // initial load instead of a refresh, so wait for the records to render.
      await page.locator("tbody").getByText("BROWSER_FRESH", { exact: false }).waitFor();
      fail = true;
      await page.getByRole("button", { name: "表示を更新", exact: true }).click();
      await page.locator("main").getByRole("alert").waitFor();
      expect(await page.locator("main").getByRole("alert").innerText()).toContain("前回");
      expect(await page.locator("tbody").innerText()).toContain("BROWSER_FRESH");
      fail = false;
      await page.locator("main").getByRole("button", { name: "取引を再試行", exact: true }).click();
      await page.locator("main").getByRole("alert").waitFor({ state: "detached" });
      await page.close();
    },
    TIMEOUT_MS,
  );

  for (const endpoint of ["transactions", "meta"]) {
    for (const status of [401, 403]) {
      test(
        `authorization failure on ${endpoint} (${status}) hides cached records until retry succeeds`,
        async () => {
          const page = await browser.newPage();
          let fail = false;
          let failureStatus = status;
          // The retry names the read that failed: the records, or the metadata.
          const retry = endpoint === "meta" ? "接続情報を再試行" : "取引を再試行";
          await page.route(`**/api/${endpoint}`, async (route) => {
            if (!fail) return route.continue();
            return route.fulfill({
              status: failureStatus,
              contentType: "application/json",
              body: "{}",
            });
          });
          try {
            await page.goto(`${baseUrl}/transactions`, { waitUntil: "networkidle" });
            expect(await page.locator("tbody").innerText()).toContain("BROWSER_FRESH");
            fail = true;
            await page.getByRole("button", { name: "表示を更新", exact: true }).click();
            await page.locator("main").getByRole("alert").waitFor();
            expect(await page.locator("main").innerText()).not.toContain("BROWSER_FRESH");
            expect(await page.locator("main tbody").count()).toBe(0);
            failureStatus = 503;
            await page.locator("main").getByRole("button", { name: retry, exact: true }).click();
            await page
              .locator("main")
              .getByText(/HTTP 503/)
              .waitFor();
            expect(await page.locator("main").innerText()).not.toContain("BROWSER_FRESH");
            expect(await page.locator("main tbody").count()).toBe(0);
            fail = false;
            await page.locator("main").getByRole("button", { name: retry, exact: true }).click();
            await page.locator("tbody").waitFor();
            expect(await page.locator("tbody").innerText()).toContain("BROWSER_FRESH");
          } finally {
            await page.close();
          }
        },
        TIMEOUT_MS,
      );
    }
  }

  test(
    "keyboard navigation updates the title and starts reading at the new heading",
    async () => {
      const page = await browser.newPage();
      await page.goto(baseUrl, { waitUntil: "networkidle" });
      // The title is set only once metadata resolves; networkidle can come first.
      await page.waitForFunction(() => document.title === "ホーム | kogane");
      const link = page.getByRole("navigation").getByRole("link", { name: "取引", exact: true });
      await link.focus();
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        () => document.title === "取引 | kogane" && document.activeElement?.tagName === "H1",
      );
      await page.getByLabel("内容を検索", { exact: true }).fill("Inbound");
      expect(await page.evaluate(() => document.activeElement?.getAttribute("type"))).toBe(
        "search",
      );
      await page.goBack({ waitUntil: "networkidle" });
      // The same effect sets the title and moves focus after the view renders.
      await page.waitForFunction(
        () => document.title === "ホーム | kogane" && document.activeElement?.tagName === "H1",
        undefined,
        { timeout: 10_000 },
      );
      await page.close();
    },
    TIMEOUT_MS,
  );

  test(
    "returning from a record preserves filters and sort only in the current tab",
    async () => {
      const page = await browser.newPage();
      await page.goto(`${baseUrl}/transactions`, { waitUntil: "networkidle" });
      await page.getByLabel("取得元", { exact: true }).selectOption("demo-bank");
      await page.getByLabel("開始日", { exact: true }).fill("2026-08-20");
      await page.getByLabel("終了日", { exact: true }).fill("2026-08-20");
      await page.getByLabel("内容を検索", { exact: true }).fill("Inbound transfer");
      const sort = page.getByRole("button", {
        name: "取引の基準日",
        exact: false,
      });
      await sort.click();
      const sortState = await page.locator("th").first().getAttribute("aria-sort");
      await page.locator("tbody").getByRole("link", { name: "詳細", exact: true }).click();
      await page.locator('a[href^="/api/raw/"]').first().waitFor();
      await page.goBack({ waitUntil: "networkidle" });
      await viewReady(page, "/transactions");
      expect(await page.getByLabel("取得元", { exact: true }).inputValue()).toBe("demo-bank");
      expect(await page.getByLabel("開始日", { exact: true }).inputValue()).toBe("2026-08-20");
      expect(await page.getByLabel("終了日", { exact: true }).inputValue()).toBe("2026-08-20");
      expect(await page.getByLabel("内容を検索", { exact: true }).inputValue()).toBe(
        "Inbound transfer",
      );
      expect(await page.locator("th").first().getAttribute("aria-sort")).toBe(sortState);
      expect(await page.locator("tbody tr").count()).toBe(1);
      expect(new URL(page.url()).search).toBe("");
      expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([
        0, 0,
      ]);
      await page.reload({ waitUntil: "networkidle" });
      await viewReady(page, "/transactions");
      expect(await page.getByLabel("内容を検索", { exact: true }).inputValue()).toBe("");
      expect(await page.getByLabel("取得元", { exact: true }).inputValue()).toBe("");
      await page.close();
    },
    TIMEOUT_MS,
  );

  test(
    "balance and position filters survive provenance navigation and clear without storage",
    async () => {
      const page = await browser.newPage();
      await page.goto(`${baseUrl}/balances`, { waitUntil: "networkidle" });
      const unit = page.getByLabel("通貨・単位", { exact: true });
      const kind = page.getByLabel("残高の種類", { exact: true });
      await unit.selectOption("JPY");
      await kind.selectOption("ledger");
      const latest = page.getByRole("region", { name: "項目ごとの最新の記録", exact: true });
      expect(await latest.locator("tbody tr").count()).toBeGreaterThan(0);
      for (const row of await latest.locator("tbody tr").all()) {
        expect(await row.locator("td").nth(1).innerText()).toContain("ledger");
        expect(await row.locator("td").nth(1).innerText()).toContain("JPY");
      }
      await latest.getByRole("link", { name: "詳細", exact: true }).first().click();
      await page.locator('a[href^="/api/raw/"]').first().waitFor();
      await page.goBack({ waitUntil: "networkidle" });
      await viewReady(page, "/balances");
      expect(await unit.inputValue()).toBe("JPY");
      expect(await kind.inputValue()).toBe("ledger");
      await page.getByRole("button", { name: "条件をクリア", exact: true }).click();
      expect(await unit.inputValue()).toBe("");
      expect(await kind.inputValue()).toBe("");

      await page
        .getByRole("navigation")
        .getByRole("link", { name: "保有資産", exact: true })
        .click();
      const source = page.getByLabel("取得元", { exact: true });
      const account = page.getByLabel("口座", { exact: true });
      await source.selectOption("demo-bank");
      const accountValue = await account.locator("option").nth(1).getAttribute("value");
      expect(accountValue).toBeTruthy();
      await account.selectOption(accountValue!);
      const count = await page.locator(".position-card").count();
      expect(count).toBeGreaterThan(0);
      await page.getByRole("link", { name: "詳細・原本を確認", exact: true }).first().click();
      await page.locator('a[href^="/api/raw/"]').first().waitFor();
      await page.goBack({ waitUntil: "networkidle" });
      await viewReady(page, "/positions");
      expect(await source.inputValue()).toBe("demo-bank");
      expect(await account.inputValue()).toBe(accountValue!);
      expect(await page.locator(".position-card").count()).toBe(count);
      await page.getByRole("button", { name: "条件をクリア", exact: true }).click();
      expect(await source.inputValue()).toBe("");
      expect(await account.inputValue()).toBe("");
      expect(new URL(page.url()).search).toBe("");
      expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([
        0, 0,
      ]);
      await page.close();
    },
    TIMEOUT_MS,
  );

  test(
    "a mismatched detail ID is rejected without showing another record",
    async () => {
      const page = await browser.newPage();
      await page.route("**/api/observations/transaction/1", async (route) => {
        const original = await route.fetch();
        const detail = await original.json();
        detail.row.id = 2;
        detail.row.description = "WRONG_RECORD_MUST_NOT_APPEAR";
        await route.fulfill({ response: original, json: detail });
      });
      await page.goto(`${baseUrl}/observations/transaction/1`);
      await page.locator("main").getByRole("alert").waitFor();
      expect(await page.locator("body").innerText()).not.toContain("WRONG_RECORD_MUST_NOT_APPEAR");
      expect(await page.locator('a[href^="/api/raw/"]').count()).toBe(0);
      await page.close();
    },
    TIMEOUT_MS,
  );
});
