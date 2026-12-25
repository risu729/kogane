// 振替・売買の記録 in the production client against synthetic answers: which
// list each kind asks for, how a transfer and a trade read, that nothing is
// shown as a name that has none, and that taking a transfer back only opens a
// plan. Every account, security, amount and date is invented.
import { afterAll, beforeAll, beforeEach, describe, expect } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { validFilteredActivity } from "../../../packages/observation-shared/src/activity-contract.ts";
import { CENTRAL_STORE_CAPABILITIES } from "../../../packages/observation-shared/src/api-schema.ts";
import { auditView } from "./a11y-audit.ts";
import { settledTest } from "./settle.ts";

const client = join(import.meta.dir, "../dist-production");
const executablePath = process.env["CHROMIUM_PATH"] ?? chromium.executablePath();
const runnable = existsSync(join(client, "index.html")) && existsSync(executablePath);
if (!runnable && (!existsSync(join(client, "index.html")) || process.env["CI"] === "true"))
  process.exitCode = 1;

const PLAN = "a".repeat(64);
const exact = (unitRef: string, coefficient: string) => ({
  unitRef,
  value: {
    status: "exact",
    value: { coefficient, scale: 0 },
    normalizationVersion: "decimal-v1",
  },
});
const leg = (
  legIndex: number,
  account: string,
  role: "increase" | "decrease",
  unit: string,
  amount: string,
  basis: string,
) => ({ legIndex, subjectRef: `account:${account}`, role, basis, quantity: exact(unit, amount) });
const row = (id: number) => ({
  kind: "transaction",
  id: `transaction:${id}`,
  revision: "parse_run:7",
});
const day = (value: string) => ({ kind: "local-date", value, zone: null, basis: "provider" });

const transfer = (eventId: string, date: string, amount: string, revision = 1) => ({
  eventId,
  revision,
  kind: "transfer",
  state: "credited",
  effectiveTime: day(date),
  legs: [
    leg(0, "acct-main", "decrease", "JPY", amount, "cash-movement"),
    leg(1, "acct-savings", "increase", "JPY", amount, "cash-movement"),
  ],
  evidence: [row(11), row(12)],
  decisionRevisionRef: `dr_${eventId}`,
});
const TRANSFERS = [
  transfer("own-transfer-a", "2099-01-05", "1000"),
  transfer("own-transfer-b", "2099-02-05", "2500"),
];
const TRADES = [
  {
    eventId: "trade-a",
    revision: 1,
    kind: "trade",
    state: "executed",
    effectiveTime: day("2099-03-02"),
    legs: [leg(0, "acct-broker", "increase", "ii-alpha", "300", "trade-date")],
    evidence: [row(21)],
    decisionRevisionRef: "dr_trade-a",
  },
  {
    eventId: "trade-b",
    revision: 1,
    kind: "trade",
    state: "executed",
    effectiveTime: day("2099-03-03"),
    legs: [leg(0, "acct-broker", "decrease", "ii-unnamed", "40", "trade-date")],
    evidence: [row(22)],
    decisionRevisionRef: "dr_trade-b",
  },
];
const answer = (kind: string, items: object[], nextCursor: string | null = null) => ({
  apiVersion: 2,
  basis: kind === "trade" ? "trade-date" : "cash-movement",
  filters: { since: null, before: null, account: null, source: null, kind },
  items,
  nextCursor,
});

// Launched while the module loads, and only for a suite that runs: a timeout
// kills a browser a hook launched (test/settle.ts).
let browser: Browser;
if (runnable) browser = await chromium.launch({ executablePath });
const test = settledTest();

describe.if(runnable)("the recorded transfers and trades", () => {
  let server: ReturnType<typeof Bun.serve>;
  let origin: string;
  let advertised = true;
  let commands = true;
  let empty = false;
  let split = false;
  /** The withdrawal was committed: the list no longer has the transfer. */
  let withdrawn = false;
  /** The status a page after the first is refused with. */
  let refused: number | null = null;
  /** Holds a page after the first until it settles. */
  let held: Promise<void> | null = null;
  /** The revision the plan answers for the transfer. */
  let planned = 1;
  const requests: URL[] = [];
  const plans: Record<string, any>[] = [];
  beforeEach(() => {
    advertised = commands = true;
    empty = split = withdrawn = false;
    planned = 1;
    refused = held = null;
    requests.length = plans.length = 0;
  });
  beforeAll(() => {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/api/meta")
          return Response.json({
            apiVersion: 1,
            source: { kind: "central-store", classification: "financial" },
            capabilities: { ...CENTRAL_STORE_CAPABILITIES, eventsV2: advertised, commands },
          });
        if (url.pathname === "/api/v2/activity") {
          requests.push(url);
          const kind = url.searchParams.get("kind")!;
          if (url.searchParams.has("cursor")) {
            await held;
            if (refused !== null)
              return Response.json(
                { error: refused === 400 ? "cursor_mismatch" : "unavailable" },
                { status: refused },
              );
          }
          const items = empty
            ? []
            : kind === "trade"
              ? TRADES
              : withdrawn
                ? TRANSFERS.slice(1)
                : TRANSFERS;
          return Response.json(
            !split
              ? answer(kind, items)
              : url.searchParams.has("cursor")
                ? answer(kind, items.slice(1))
                : answer(kind, items.slice(0, 1), "c_next"),
          );
        }
        const page = (rows: object[]) =>
          Response.json({
            rows,
            next: null,
            paging: { limit: 100, returned: rows.length, hasMore: false, stoppedBy: null },
            coverage: { limit: 100, nextOffset: null, truncated: false },
          });
        if (url.pathname === "/api/identity/account-list")
          return page([
            {
              account: "acct-main",
              label: "Synthetic main account",
              labelOrigin: "mapping",
              role: "asset",
              status: "identified",
              sources: ["sbi-shinsei-bank"],
              references: 1,
              observedCount: 1,
              connection: null,
              lastFetchedAt: null,
            },
          ]);
        if (url.pathname === "/api/identity/instruments") {
          expect(url.searchParams.get("source")).toBe("sbi-securities");
          return page([
            {
              referenceId: "ii-alpha",
              targetId: "inst-alpha",
              label: "Synthetic alpha share",
              kind: "security",
              status: "identified",
              source: "sbi-securities",
              namespace: "synthetic",
              scope: "s",
              value: "9001",
              reason: "synthetic",
              revision: 1,
              observedCount: 1,
              origin: { kind: "transaction", id: 21 },
            },
          ]);
        }
        if (url.pathname === "/api/command/v1/plan") {
          const body = (await request.json()) as Record<string, any>;
          plans.push(body);
          const subject = `economic-event:${body["payload"].eventId}`;
          return Response.json({
            plan: {
              planId: PLAN,
              planDigest: PLAN,
              kind: body["kind"],
              baseContextId: body["baseContextId"],
              expectedRevisions: { [subject]: planned },
              simulation: {},
              createdBy: "human:synthetic",
              createdAt: "2099-03-01T00:00:00Z",
              expiresAt: "2099-04-01T00:00:00Z",
              status: "planned",
            },
          });
        }
        if (url.pathname === "/api/command/v1/simulate")
          return Response.json({
            report: {
              planId: PLAN,
              planDigest: PLAN,
              simulation: {
                kind: "economic-event.withdraw",
                targets: [
                  {
                    subjectRef: "economic-event:own-transfer-a",
                    currentRevision: 1,
                    currentTargetRef: "live",
                    proposedTargetRef: "withdrawn",
                  },
                ],
                before: { attributedObservations: 2, relations: 0 },
                after: { attributedObservations: 0, relations: 0 },
                invalidations: ["read-model:economic-events"],
                affectedScopes: ["sbi-shinsei-bank"],
                affectedParseRuns: 1,
                outboxTargets: ["identity-projection"],
              },
              expectedRevisions: { "economic-event:own-transfer-a": 1 },
              currentRevisions: { "economic-event:own-transfer-a": 1 },
              stale: false,
              resimulatedPlanId: PLAN,
            },
          });
        if (url.pathname === "/api/command/v1/approve")
          return Response.json({
            approval: {
              approvalId: "ap-synthetic",
              planId: PLAN,
              planDigest: PLAN,
              approverActor: "human:synthetic",
              expiresAt: "2099-04-01T00:00:00Z",
              usesRemaining: 1,
            },
          });
        if (url.pathname === "/api/command/v1/commit") {
          withdrawn = true;
          return Response.json({
            receipt: {
              operationId: "op-synthetic",
              operationKind: "economic-event.withdraw",
              planId: PLAN,
              status: "published",
              acceptedAt: "2099-03-01T00:00:00.000Z",
              publishedAt: "2099-03-01T00:01:00.000Z",
              decisionRevisionId: `dr_${"d".repeat(64)}`,
              outboxTargets: ["identity-projection"],
            },
          });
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
    await page.goto(`${origin}/activity`);
    await page.getByRole("heading", { name: "振替・売買の記録", exact: true }).waitFor();
    return page;
  }
  const table = (page: Page, name: string) => page.getByRole("region", { name: `${name}の表` });

  test("the synthetic answers are ones the client accepts", () => {
    expect(validFilteredActivity(answer("transfer", TRANSFERS))).toBe(true);
    expect(validFilteredActivity(answer("trade", TRADES))).toBe(true);
    // Another kind, or no leg on the answer's basis, is not what was asked for.
    expect(validFilteredActivity(answer("transfer", TRADES))).toBe(false);
    expect(validFilteredActivity({ ...answer("trade", TRADES), basis: "cash-movement" })).toBe(
      false,
    );
  });

  test("a store without the events has no navigation entry and is asked nothing", async () => {
    advertised = false;
    const page = await open();
    await page.getByText("この接続先は振替・売買の記録を提供していません。").waitFor();
    expect(await page.getByRole("link", { name: "振替・売買の記録", exact: true }).count()).toBe(0);
    expect(requests).toEqual([]);
    await page.close();
  }, 30_000);

  test("a transfer reads from one account to another, newest first, with its two records", async () => {
    const page = await open();
    const region = table(page, "口座間の振替");
    await region.getByText("Synthetic main account").first().waitFor();
    expect(Object.fromEntries(requests[0]!.searchParams)).toEqual({
      basis: "cash-movement",
      kind: "transfer",
    });
    const rows = region.locator("tbody tr");
    expect(await rows.count()).toBe(2);
    const first = await rows.first().innerText();
    expect(first).toContain("2099-02-05");
    expect(first).toContain("2,500 JPY");
    // An account without a listed name is shown by its id, never by another's name.
    expect(await rows.first().locator("td").nth(1).innerText()).toBe("acct-savings");
    expect(
      await rows
        .first()
        .getByRole("link")
        .evaluateAll((links) => links.map((link) => link.getAttribute("href"))),
    ).toEqual(["/observations/transaction/11", "/observations/transaction/12"]);
    expect(await auditView(page)).toEqual([]);
    const prefix = process.env["ACTIVITY_SCREENSHOT_PREFIX"];
    if (prefix) await page.screenshot({ path: `${prefix}-transfers.png`, fullPage: true });
    await page.close();
  }, 30_000);

  test("taking a transfer back needs a reason and opens the confirmation of its plan", async () => {
    const page = await open();
    const oldest = table(page, "口座間の振替").locator("tbody tr").nth(1);
    await oldest.getByText("記録を取り消す", { exact: true }).click();
    const send = oldest.getByRole("button", { name: "取り消す内容を確認", exact: true });
    expect(await send.isDisabled()).toBe(true);
    await oldest.getByLabel("取り消す理由").fill(" wrong pair ");
    expect(await auditView(page)).toEqual([]);
    await send.click();
    await page.waitForURL(`${origin}/confirm/${PLAN}`);
    expect(plans).toEqual([
      {
        kind: "economic-event.withdraw",
        payload: {
          family: "bank-movement",
          eventId: "own-transfer-a",
          revision: 1,
          decisionRevisionId: "dr_own-transfer-a",
          reason: "wrong pair",
        },
        baseContextId: "economic-event:own-transfer-a@1",
      },
    ]);
    // The confirmation names the transfer, and only that one.
    const named = page.getByRole("region", { name: "取り消す振替の内容" });
    await named.getByText("Synthetic main account").waitFor();
    expect(await named.locator("tbody tr").count()).toBe(1);
    expect(await named.innerText()).toContain("1,000 JPY");
    await page.getByText("あとから記録し直せません", { exact: false }).waitFor();
    expect(await auditView(page)).toEqual([]);
    const prefix = process.env["ACTIVITY_SCREENSHOT_PREFIX"];
    if (prefix) await page.screenshot({ path: `${prefix}-confirm.png`, fullPage: true });
    // It stays on screen after the commit, though the list has it no more.
    await page.getByRole("button", { name: "承認する", exact: true }).click();
    await page.getByRole("button", { name: "確定する", exact: true }).click();
    await page.getByText("反映済み", { exact: true }).waitFor();
    expect(await named.innerText()).toContain("1,000 JPY");
    await page.getByRole("link", { name: "振替・売買の記録に戻る", exact: true }).click();
    await table(page, "口座間の振替").getByText("2,500 JPY").waitFor();
    await page.waitForFunction(() => document.querySelectorAll("tbody tr").length === 1);
    await page.goto(`${origin}/confirm/${PLAN}`);
    await page.getByText("すでに取り消されています。", { exact: false }).waitFor();
    await page.close();
  }, 30_000);

  test("a plan made on another revision is refused and the list is read again", async () => {
    planned = 2;
    const page = await open();
    const oldest = table(page, "口座間の振替").locator("tbody tr").nth(1);
    await oldest.getByText("記録を取り消す", { exact: true }).click();
    await oldest.getByLabel("取り消す理由").fill("wrong pair");
    const before = requests.length;
    const reread = page.waitForResponse((response) => response.url().includes("/api/v2/activity"));
    await oldest.getByRole("button", { name: "取り消す内容を確認", exact: true }).click();
    await page.getByText("この振替の記録が更新されています。", { exact: false }).waitFor();
    await reread;
    expect(requests.length).toBeGreaterThan(before);
    expect(new URL(page.url()).pathname).toBe("/activity");
    await page.close();
  }, 30_000);

  test("without the commands there is nothing to take back with", async () => {
    commands = false;
    const page = await open();
    await table(page, "口座間の振替").getByText("2,500 JPY").waitFor();
    expect(await page.getByText("記録を取り消す", { exact: true }).count()).toBe(0);
    await page.close();
  }, 30_000);

  test("a trade reads as a quantity bought or sold, and offers no withdrawal", async () => {
    const page = await open();
    await page.locator('select[name="activity-kind"]').selectOption("trade");
    const region = table(page, "証券の売買");
    await region.getByText("Synthetic alpha share").waitFor();
    expect(Object.fromEntries(requests.at(-1)!.searchParams)).toEqual({
      basis: "trade-date",
      kind: "trade",
    });
    const cells = (await region.locator("tbody tr").allInnerTexts()).map((text) =>
      text.split(/\s*\t\s*|\n+/u).filter((part) => part !== ""),
    );
    expect(cells).toEqual([
      ["2099-03-03", "売り", "ii-unnamed", "40", "acct-broker", "元の記録"],
      ["2099-03-02", "買い", "Synthetic alpha share", "ii-alpha", "300", "acct-broker", "元の記録"],
    ]);
    expect(await page.getByText("記録を取り消す", { exact: true }).count()).toBe(0);
    expect(await auditView(page)).toEqual([]);
    const prefix = process.env["ACTIVITY_SCREENSHOT_PREFIX"];
    if (prefix) await page.screenshot({ path: `${prefix}-trades.png`, fullPage: true });
    await page.close();
  }, 30_000);

  test("a list of several pages says so and follows the cursor", async () => {
    split = true;
    const page = await open();
    await page.getByText("1ページ目 · このページ1件").waitFor();
    await page.getByRole("button", { name: "次のページ", exact: true }).click();
    await page.getByText("2ページ目 · このページ1件").waitFor();
    expect(requests.at(-1)!.searchParams.get("cursor")).toBe("c_next");
    await table(page, "口座間の振替").getByText("2,500 JPY").waitFor();
    await page.close();
  }, 30_000);

  test("the pressed pager button keeps the focus while the next page is read", async () => {
    split = true;
    const release = Promise.withResolvers<void>();
    held = release.promise;
    const page = await open();
    const next = page.getByRole("button", { name: "次のページ", exact: true });
    await next.focus();
    const asked = page.waitForRequest((request) => request.url().includes("cursor=c_next"));
    await page.keyboard.press("Enter");
    await asked;
    const focused = () => page.evaluate(() => document.activeElement?.textContent);
    expect(await focused()).toBe("次のページ");
    // The first page stays, and is still named as the first page.
    await page.getByText("1ページ目 · このページ1件").waitFor();
    release.resolve();
    await page.getByText("2ページ目 · このページ1件").waitFor();
    await page.close();
  }, 30_000);

  test("a later page that cannot be read leads back to the first", async () => {
    split = true;
    for (const status of [400, 503]) {
      refused = status;
      const page = await open();
      await page.getByRole("button", { name: "次のページ", exact: true }).click();
      await page.getByText("このページの続きを読み込めません").waitFor();
      // A cursor the server refuses is refused again: no retry is offered.
      expect(await page.getByRole("button", { name: "再試行", exact: true }).count()).toBe(
        status === 400 ? 0 : 1,
      );
      await page.getByRole("button", { name: "最初のページから読み直す", exact: true }).click();
      await page.getByText("1ページ目 · このページ1件").waitFor();
      await page.close();
    }
  }, 30_000);

  test("no record is said as no record", async () => {
    empty = true;
    const page = await open();
    await page.getByText("記録された振替はありません。").waitFor();
    await page.close();
  }, 30_000);
});
