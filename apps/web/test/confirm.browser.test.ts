// The correction confirmation screen (A09, addendum 11 §5). Local synthetic
// fixtures only; no connection to a real account. What is proved here:
//
//  * without the advertised `commands` capability the screen is read-only,
//  * a stale plan cannot be approved or committed from the screen,
//  * the server-computed diff is what is shown (the client never recomputes),
//  * `accepted` and `published` are shown as different states,
//  * after a commit the plan, which the server would report stale because the
//    commit moved its pins, is not simulated again and reads as committed,
//    never as a refused approval,
//  * a commit the server refused reads the plan again; one whose answer was
//    lost keeps the plan as read so the same confirmation can be sent again,
//  * a pending-to-posted card usage review compares every pinned revision
//    with the candidate the server shows now, names its invalidation and its
//    effect, and cannot be approved while any of them disagrees.
import { afterAll, beforeAll, beforeEach, describe, expect } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Browser } from "playwright";
import { auditView } from "./a11y-audit.ts";
import { CENTRAL_STORE_CAPABILITIES } from "../../../packages/observation-shared/src/api-schema.ts";
import {
  capturedPurchase,
  purchasePage,
} from "../../../packages/application/test/card-purchase-view-fixture.ts";
import type {
  CardPurchaseCandidate,
  CardPurchaseView,
} from "../../../packages/domain/src/card-purchase-view.ts";
import {
  authorizedCandidate,
  authorizedPendingPurchase,
  linkPlanPins,
  linkPlanTargets,
  mergedCandidate,
  mergedPurchase,
  PENDING_EVENT,
  POSTED_EVENT,
  serverPlanPins,
} from "./card-purchase-link-fixture.ts";
import { settledTest } from "./settle.ts";

const client = join(import.meta.dir, "../dist-production");
const executablePath = process.env["CHROMIUM_PATH"] ?? chromium.executablePath();
const runnable = existsSync(join(client, "index.html")) && existsSync(executablePath);
if (!runnable) {
  console.log("confirm browser: build:production and Chromium required");
  if (!existsSync(join(client, "index.html")) || process.env["CI"] === "true") process.exitCode = 1;
}

const PLAN_ID = "a".repeat(64);
const SUBJECT = "account_mapping:synthetic-reference";
const simulation = {
  kind: "identity.assign",
  targets: [
    {
      subjectRef: SUBJECT,
      currentRevision: 7,
      currentTargetRef: "acct-rule",
      proposedTargetRef: "acct-operator",
    },
  ],
  before: { attributedObservations: 12, relations: 0 },
  after: { attributedObservations: 12, relations: 0 },
  invalidations: ["read-model:identity-catalogue", "read-model:balances"],
  affectedScopes: ["synthetic-source"],
  affectedParseRuns: 3,
  outboxTargets: ["identity-projection", "balance-projection"],
};

// A release of a manual mapping: it proposes no target and lists that the
// rule applies at a later identity run, never that the commit re-applies it.
const releaseSimulation = {
  ...simulation,
  kind: "identity.release-override",
  targets: [{ ...simulation.targets[0]!, proposedTargetRef: null }],
  invalidations: ["read-model:identity-catalogue", "policy:rule-at-next-identity-run"],
};

// A debit-account record that applies the owner default (ADR 0139, amendment
// 2026-12-12): it invalidates the card-ownership review's read and pins the
// two ownership subjects, but names no settlement candidate.
const SETTING_PINS = {
  "card-debit-account:acct-card": 0,
  "ownership:beneficial_owner|acct-bank": 0,
  "ownership:liable_party|acct-card": 0,
};
const settingSimulation = {
  kind: "card-debit-account.record",
  targets: [
    {
      subjectRef: "card-debit-account:acct-card",
      currentRevision: 0,
      currentTargetRef: null,
      proposedTargetRef: "account:acct-bank",
    },
    {
      subjectRef: "ownership:liable_party|acct-card",
      currentRevision: 0,
      currentTargetRef: null,
      proposedTargetRef: "party:owner",
    },
    {
      subjectRef: "ownership:beneficial_owner|acct-bank",
      currentRevision: 0,
      currentTargetRef: null,
      proposedTargetRef: "party:owner",
    },
  ],
  before: { attributedObservations: 0, relations: 0 },
  after: { attributedObservations: 0, relations: 1 },
  invalidations: [
    "read-model:card-debit-accounts",
    "read-model:relations",
    "read-model:card-settlements",
    "review:card-ownership",
  ],
  affectedScopes: ["myjcb"],
  affectedParseRuns: 0,
  outboxTargets: ["identity-projection"],
};

// Launched while the module loads, and only for a suite that runs: a timeout
// kills a browser a hook launched (test/settle.ts).
let browser: Browser;
if (runnable) browser = await chromium.launch({ executablePath });
const test = settledTest();

describe.if(runnable)("change confirmation screen", () => {
  let server: ReturnType<typeof Bun.serve>;
  let origin: string;
  let commands = true;
  let stale = false;
  let published = false;
  // Set once a commit is answered: as the server does, a later simulate of
  // the plan reports the pinned subject at the revision the commit wrote, so
  // the plan reads as stale.
  let committed = false;
  /** Holds the commit's answer until it resolves; the decision is written on arrival. */
  let commitHeld: Promise<void> | null = null;
  /** A receipt status other than the accepted/published pair the outbox drives. */
  let receiptStatus: "failed" | null = null;
  /**
   * The next commit's answer when it is not a receipt: an HTTP status and
   * closed code, and whether the decision was written before the answer was
   * lost. Used once; a resend is answered as the server does.
   */
  let commitFailure: { status: number; error: string; written: boolean } | null = null;
  // The server reports no current revision for the subject (it reads one only
  // for a pinned subject, 0 when none exists) and the plan reaches no source.
  let vanished = false;
  /** The plan is a release of a manual mapping (`releaseSimulation`). */
  let release = false;
  /** The plan is a debit-account record applying the owner default (`settingSimulation`). */
  let setting = false;
  /** That release plan was stored before #1599 and lists `policy:reapplied`. */
  let legacyRelease = false;
  const posted: string[] = [];
  /**
   * A pending-to-posted review plan: its kind, its pins, the proposal status
   * the simulation names (the server's own by default) and the purchase the
   * server shows now.
   */
  let link: {
    kind: "relation.accept" | "relation.reject";
    planned: CardPurchaseCandidate;
    pins?: Record<string, number>;
    proposedStatus?: string | null;
    purchase: CardPurchaseView;
    /** The other pinned purchases the server serves, as they list their candidates now. */
    others?: CardPurchaseView[];
  } | null = null;
  let purchaseAdvertised = true;
  const purchaseReads: string[] = [];
  beforeEach(() => {
    committed = false;
    commitHeld = null;
    receiptStatus = null;
    commitFailure = null;
    vanished = false;
    release = false;
    legacyRelease = false;
    setting = false;
    link = null;
    purchaseAdvertised = true;
    purchaseReads.length = 0;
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
              commands,
              cardPurchaseRecognition: purchaseAdvertised,
            },
          });
        if (url.pathname === "/api/v2/card-purchases") {
          const eventId = url.searchParams.get("eventId") ?? "";
          purchaseReads.push(eventId);
          const served =
            link === null
              ? undefined
              : [link.purchase, ...(link.others ?? [])].find((view) => view.eventId === eventId);
          return served
            ? Response.json({ apiVersion: 2, ...purchasePage([served]) })
            : Response.json({ error: "not_found" }, { status: 404 });
        }
        if (url.pathname.startsWith("/api/command/v1/")) {
          posted.push(url.pathname);
          const operation = url.pathname.slice("/api/command/v1/".length);
          if (operation === "simulate" && link !== null) {
            // Stored plans keep their expected revisions sorted by subject.
            const pins = Object.fromEntries(
              Object.entries(link.pins ?? serverPlanPins(link.planned)).sort(([a], [b]) =>
                a < b ? -1 : 1,
              ),
            );
            return Response.json({
              report: {
                planId: PLAN_ID,
                planDigest: PLAN_ID,
                simulation: {
                  kind: link.kind,
                  targets:
                    link.proposedStatus === undefined
                      ? linkPlanTargets(link.planned, link.kind, pins)
                      : linkPlanTargets(link.planned, link.kind, pins, link.proposedStatus),
                  before: { attributedObservations: 0, relations: link.planned.relationRevision },
                  after: {
                    attributedObservations: 0,
                    relations: link.planned.relationRevision + 1,
                  },
                  invalidations: ["review:card-purchase-link"],
                  affectedScopes: ["vpass"],
                  affectedParseRuns: 0,
                  outboxTargets: [],
                },
                expectedRevisions: pins,
                currentRevisions: pins,
                stale: false,
                resimulatedPlanId: PLAN_ID,
              },
            });
          }
          if (operation === "simulate" && setting)
            return Response.json({
              report: {
                planId: PLAN_ID,
                planDigest: PLAN_ID,
                simulation: settingSimulation,
                expectedRevisions: SETTING_PINS,
                currentRevisions: SETTING_PINS,
                stale: false,
                resimulatedPlanId: PLAN_ID,
              },
            });
          if (operation === "simulate")
            return Response.json({
              report: {
                planId: PLAN_ID,
                planDigest: PLAN_ID,
                simulation: release
                  ? legacyRelease
                    ? { ...releaseSimulation, invalidations: ["policy:reapplied"] }
                    : releaseSimulation
                  : vanished
                    ? { ...simulation, affectedScopes: [] }
                    : simulation,
                expectedRevisions: { [SUBJECT]: 7 },
                currentRevisions: vanished ? {} : { [SUBJECT]: stale || committed ? 8 : 7 },
                stale: stale || committed,
                resimulatedPlanId: stale || committed ? "b".repeat(64) : PLAN_ID,
              },
            });
          if (operation === "approve")
            return Response.json({
              approval: {
                approvalId: `ap_${"c".repeat(64)}`,
                planId: PLAN_ID,
                planDigest: PLAN_ID,
                approverActor: "operator@synthetic.test",
                expiresAt: "2098-01-01T00:10:00.000Z",
                usesRemaining: 1,
              },
            });
          if (operation === "commit" && commitFailure !== null) {
            const failure = commitFailure;
            commitFailure = null;
            committed = failure.written;
            return Response.json({ error: failure.error }, { status: failure.status });
          }
          if (operation === "commit") {
            committed = true;
            if (commitHeld) await commitHeld;
          }
          const receipt = {
            operationId: "op-synthetic",
            operationKind: release ? "identity.release-override" : "identity.assign",
            planId: PLAN_ID,
            status: receiptStatus ?? (published ? "published" : "accepted"),
            acceptedAt: "2098-01-01T00:00:00.000Z",
            publishedAt: published ? "2098-01-01T00:05:00.000Z" : null,
            decisionRevisionId: `dr_${"d".repeat(64)}`,
            outboxTargets: simulation.outboxTargets,
            result: release
              ? { action: "release-override", revision: 7 }
              : { action: "assign", revision: 8 },
          };
          return Response.json({ receipt });
        }
        const path = url.pathname === "/" ? "/index.html" : url.pathname;
        const file = Bun.file(join(client, path));
        return (await file.exists())
          ? new Response(file)
          : new Response(Bun.file(join(client, "index.html")));
      },
    });
    origin = `http://127.0.0.1:${String(server.port)}`;
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
    server?.stop(true);
  });

  const open = async (viewport?: { width: number; height: number }) => {
    const page = await browser.newPage(viewport ? { viewport } : {});
    await page.goto(`${origin}/confirm/${PLAN_ID}`);
    await page.getByRole("heading", { name: "変更の確認" }).waitFor();
    // The page head renders before the plan resolves; wait for every loading
    // skeleton (outer plan and nested evidence boundaries) to be gone.
    await page.locator(".skeleton-bar").first().waitFor({ state: "detached" });
    return page;
  };

  test("shows the server's diff and is read-only without the capability", async () => {
    commands = false;
    const page = await open();
    // Counts come from the response; nothing is recomputed in the browser.
    const main = await page.locator("main").innerText();
    expect(main).toContain("12 件 → 12 件");
    expect(main).toContain("read-model:identity-catalogue");
    expect(main).toContain("synthetic-source");
    expect(await page.getByRole("button", { name: "承認する" }).isDisabled()).toBe(true);
    expect(await page.getByRole("button", { name: "確定する" }).isDisabled()).toBe(true);
    expect(main).toContain("この接続先では確認操作が有効ではないため、承認・確定は行えません。");
    await page.close();
  }, 30_000);

  test("names an absent current revision and an empty source list in words, never a dash (INV05)", async () => {
    commands = false;
    stale = false;
    vanished = true;
    const page = await open();
    const targets = page
      .getByRole("region", { name: "変更の対象", exact: true })
      .locator("tbody tr");
    expect(await targets.count()).toBe(1);
    expect(await targets.first().locator("td").nth(1).innerText()).toBe("現在の版の報告なし");
    const diff = await page
      .getByRole("region", { name: "サーバーが計算した差分", exact: true })
      .innerText();
    expect(diff).toMatch(/影響する取得元\s+なし/u);
    expect(diff).not.toContain("—");
    expect(await targets.first().innerText()).not.toContain("—");
    await page.close();
  }, 30_000);

  test("refuses to act on a stale plan and offers the re-simulated plan id", async () => {
    commands = true;
    stale = true;
    const page = await open();
    const main = await page.locator("main").innerText();
    expect(main).toContain("対象が変更されています");
    expect(main).toContain("b".repeat(64));
    expect(await page.getByRole("button", { name: "承認する" }).isDisabled()).toBe(true);
    expect(await page.getByRole("button", { name: "確定する" }).isDisabled()).toBe(true);
    await page.close();
  }, 30_000);

  test("approve then commit shows accepted, and published only once the outbox reports it", async () => {
    commands = true;
    stale = false;
    published = false;
    posted.length = 0;
    const page = await open();
    expect(await page.getByRole("button", { name: "確定する" }).isDisabled()).toBe(true);
    await page.getByRole("button", { name: "承認する" }).click();
    await page.getByRole("button", { name: "承認済み" }).waitFor();
    await page.getByRole("button", { name: "確定する" }).click();
    await page.getByRole("button", { name: "反映状況を再確認" }).waitFor();
    const accepted = await page.locator("main").innerText();
    expect(accepted).toContain("受理");
    expect(accepted).toContain(
      "判断は保存されました。読み取りモデルへの反映はまだ完了していません。",
    );
    expect(accepted).not.toContain("2098-01-01T00:05:00.000Z");
    // The plan is not simulated again: the commit moved the revision it
    // pinned, so the server would report it stale. The screen says the plan is
    // committed and that what it shows was read before the commit, never that
    // its approval does not apply.
    await page.getByText("確定済み", { exact: true }).waitFor();
    expect(
      await page.getByRole("status").filter({ hasText: "この計画は確定しました" }).count(),
    ).toBe(1);
    const committedText = await page.locator("main").innerText();
    expect(committedText).toContain("版は計画時と、確定前に読んだサーバーの値です。");
    expect(committedText).not.toContain("古い承認は適用されません");
    expect(committedText).not.toContain("対象が変更されています");
    expect(committedText).not.toContain("再試算後の計画ID");
    expect(await page.getByRole("alert").count()).toBe(0);
    // Accepted is not published: the screen offers a re-check, not a claim.
    published = true;
    await page.getByRole("button", { name: "反映状況を再確認" }).click();
    await page
      .getByRole("region", { name: "操作の記録" })
      .getByText("反映済み", { exact: true })
      .waitFor();
    expect(await page.locator("main").innerText()).toContain("2098-01-01T00:05:00.000Z");
    // The commit neither simulates the committed plan again nor mutates a
    // local copy of it; the receipt is re-read on request only.
    expect(posted).toEqual([
      "/api/command/v1/simulate",
      "/api/command/v1/approve",
      "/api/command/v1/commit",
      "/api/command/v1/operation",
    ]);
    await page.close();
  }, 30_000);

  test("a debit-account record that applies the owner default can be approved without an ownership review", async () => {
    commands = true;
    stale = false;
    setting = true;
    const page = await open();
    const targets = await page
      .getByRole("region", { name: "変更の対象", exact: true })
      .locator("tbody tr")
      .allInnerTexts();
    expect(targets.join("\n")).toContain("ownership:liable_party|acct-card");
    expect(targets.join("\n")).toContain("ownership:beneficial_owner|acct-bank");
    // No candidate is named, so the ownership review's panel and checks do
    // not apply; the server judges the pins.
    expect(await page.locator("#ownership-review").count()).toBe(0);
    const approve = page.getByRole("button", { name: "承認する" });
    expect(await approve.isDisabled()).toBe(false);
    await approve.click();
    await page.getByRole("button", { name: "承認済み" }).waitFor();
    expect(await page.getByRole("button", { name: "確定する" }).isDisabled()).toBe(false);
    await page.close();
  }, 30_000);

  test("a release says the rule applies at the next identity run, before and after it is published", async () => {
    commands = true;
    stale = false;
    published = true;
    release = true;
    const page = await open();
    expect(await page.getByRole("heading", { level: 2 }).allInnerTexts()).toContain(
      "手動確定の解除（自動方針は次の識別で適用）",
    );
    const diff = await page
      .getByRole("region", { name: "サーバーが計算した差分", exact: true })
      .innerText();
    expect(diff).toContain("自動方針はこの確定では適用されず、次の識別で適用");
    expect(diff).toContain("read-model:identity-catalogue");
    expect(diff).toContain("この解除は手動の判断を外すだけで、対応付けは変更しません。");
    // The counts name what the released mapping covers, never a change or a
    // reprocessing this commit makes.
    expect(diff).toMatch(/解除する対応付けの明細\s+12 件（この確定では対応付けは変わりません）/u);
    expect(diff).toMatch(/対象の参照を含む解析実行\s+3 件（この確定では再処理しません）/u);
    expect(diff).not.toContain("対応付けが変わる明細");
    expect(diff).not.toContain("再処理対象の解析実行");
    const proposed = await page
      .getByRole("region", { name: "変更の対象", exact: true })
      .locator("tbody tr")
      .first()
      .locator("td")
      .nth(3)
      .innerText();
    expect(proposed).toBe("未定（次の識別で自動方針が決定）");
    await page.getByRole("button", { name: "承認する" }).click();
    await page.getByRole("button", { name: "承認済み" }).waitFor();
    await page.getByRole("button", { name: "確定する" }).click();
    const receipt = page.getByRole("region", { name: "操作の記録" });
    await receipt.getByText("反映済み", { exact: true }).waitFor();
    const text = await receipt.innerText();
    expect(text).toContain("自動方針はまだ適用されていません。");
    expect(text).not.toContain("判断が保存され、対象の読み取りモデルへの反映も完了しました。");
    const main = await page.locator("main").innerText();
    for (const claim of ["自動方針に戻す", "policy:reapplied", "再適用"])
      expect(main).not.toContain(claim);
    await page.close();
    // A release plan stored before #1599 lists `policy:reapplied`; it reads
    // the same, never as a re-application.
    legacyRelease = true;
    const stored = await open();
    const storedDiff = await stored
      .getByRole("region", { name: "サーバーが計算した差分", exact: true })
      .innerText();
    expect(storedDiff).toContain("自動方針はこの確定では適用されず、次の識別で適用");
    expect(storedDiff).not.toContain("policy:reapplied");
    await stored.close();
  }, 30_000);

  test("a window refocused while the commit is in flight does not read the plan again", async () => {
    commands = true;
    stale = false;
    published = false;
    posted.length = 0;
    let release = (): void => {};
    commitHeld = new Promise((resolve) => {
      release = resolve;
    });
    const page = await open();
    await page.getByRole("button", { name: "承認する" }).click();
    await page.getByRole("button", { name: "承認済み" }).waitFor();
    await page.getByRole("button", { name: "確定する" }).click();
    await page.getByRole("button", { name: "確定中…" }).waitFor();
    // The server has written the decision; a re-read now would be answered stale.
    await page.evaluate(() => {
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("visibilitychange"));
    });
    await page.waitForTimeout(300);
    release();
    await page.getByText("確定済み", { exact: true }).waitFor();
    expect(await page.getByRole("alert").count()).toBe(0);
    expect(posted.filter((path) => path.endsWith("/simulate"))).toHaveLength(1);
    await page.close();
  }, 30_000);

  test("a receipt that is neither accepted nor published is not shown as committed", async () => {
    commands = true;
    stale = false;
    published = false;
    receiptStatus = "failed";
    const page = await open();
    await page.getByRole("button", { name: "承認する" }).click();
    await page.getByRole("button", { name: "承認済み" }).waitFor();
    await page.getByRole("button", { name: "確定する" }).click();
    await page
      .getByRole("region", { name: "操作の記録" })
      .getByText("失敗", { exact: true })
      .waitFor();
    const main = await page.locator("main").innerText();
    expect(main).not.toContain("確定済み");
    expect(main).not.toContain("この計画は確定しました");
    expect(main).toContain("この計画の判断は保存されましたが、操作は失敗として記録されています");
    expect(main).toContain("操作の記録を確認してください");
    await page.close();
  }, 30_000);

  test("a commit whose answer is lost keeps the plan as read, and the same confirmation sent again shows its receipt", async () => {
    commands = true;
    stale = false;
    published = false;
    posted.length = 0;
    // The decision is written, then the Processor's answer is lost on the way
    // back (the App answers 500 internal_error): a re-read now would be
    // answered stale and block the resend.
    commitFailure = { status: 500, error: "internal_error", written: true };
    const page = await open();
    await page.getByRole("button", { name: "承認する" }).click();
    await page.getByRole("button", { name: "承認済み" }).waitFor();
    await page.getByRole("button", { name: "確定する" }).click();
    await page.getByRole("alert").filter({ hasText: "時間をおいて再試行" }).waitFor();
    await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
    await page.waitForTimeout(300);
    expect(await page.locator("main").innerText()).not.toContain("古い承認は適用されません");
    await page.getByRole("button", { name: "確定する" }).click();
    await page.getByText("確定済み", { exact: true }).waitFor();
    expect(await page.getByRole("alert").count()).toBe(0);
    expect(posted.filter((path) => path.endsWith("/simulate"))).toHaveLength(1);
    expect(posted.filter((path) => path.endsWith("/commit"))).toHaveLength(2);
    await page.close();
  }, 30_000);

  test("a commit refused for a stale plan reads the plan again and offers the re-simulated plan id", async () => {
    commands = true;
    stale = false;
    published = false;
    posted.length = 0;
    commitFailure = { status: 409, error: "stale_context", written: false };
    const page = await open();
    await page.getByRole("button", { name: "承認する" }).click();
    await page.getByRole("button", { name: "承認済み" }).waitFor();
    // The targets move after approval; the commit is refused and writes nothing.
    stale = true;
    await page.getByRole("button", { name: "確定する" }).click();
    await page.getByText("b".repeat(64)).waitFor();
    const main = await page.locator("main").innerText();
    expect(main).toContain("古い承認は適用されません");
    expect(main).toContain("対象が変更されました。再試算した新しい計画で確認し直してください。");
    expect(await page.getByRole("button", { name: "確定する" }).isDisabled()).toBe(true);
    expect(posted.filter((path) => path.endsWith("/simulate"))).toHaveLength(2);
    await page.close();
  }, 30_000);

  const linkReview = (page: Awaited<ReturnType<typeof open>>) =>
    page.getByRole("region", { name: "未確定と確定の明細の対応", exact: true });
  const approveButton = (page: Awaited<ReturnType<typeof open>>) =>
    page.getByRole("button", { name: "承認する", exact: true });

  test("a pending-to-posted merge shows each pin against the candidate, its invalidation and effect, then approves and commits", async () => {
    commands = true;
    stale = false;
    published = false;
    posted.length = 0;
    link = {
      kind: "relation.accept",
      planned: authorizedCandidate(),
      purchase: authorizedPendingPurchase(),
      // The posted event's pin sorts first, but its ten newest candidates are
      // other pairs: the candidate is found on the pending event instead.
      others: [{ ...capturedPurchase(), candidates: [] }],
    };
    const page = await open();
    const review = linkReview(page);
    await review.getByText("同一の利用として統合", { exact: true }).waitFor();
    const text = await review.innerText();
    // One event, authorized → captured, and no amount added or removed.
    expect(text).toContain("未確定 → 確定");
    expect(text).toContain("確定の合計は変わりません");
    expect(text).toContain("review:card-purchase-link");
    for (const subject of Object.keys(linkPlanPins(authorizedCandidate())))
      expect(text).toContain(subject);
    expect(await review.getByText("一致", { exact: true }).count()).toBe(4);
    expect(await review.getByText("不一致", { exact: true }).count()).toBe(0);
    // The candidate is read back from the pinned purchases, here the pending-origin one.
    expect(purchaseReads).toContain(PENDING_EVENT);
    for (const eventId of purchaseReads) expect([PENDING_EVENT, POSTED_EVENT]).toContain(eventId);
    expect(
      await page.getByRole("link", { name: "カード利用の説明に戻る" }).getAttribute("href"),
    ).toBe(`/purchases/${PENDING_EVENT}`);
    expect(await review.getByRole("list", { name: "未確定の明細と確定の明細" }).count()).toBe(1);
    await approveButton(page).click();
    await page.getByRole("button", { name: "承認済み", exact: true }).waitFor();
    await page.getByRole("button", { name: "確定する", exact: true }).click();
    await page.getByRole("button", { name: "反映状況を再確認" }).waitFor();
    expect(posted).toContain("/api/command/v1/commit");
    await page.close();
  }, 30_000);

  test("a withdrawal of a merged link names the split and its one merged pin", async () => {
    commands = true;
    stale = false;
    // The server also pins the posted event the merge absorbed, at 0, first.
    link = { kind: "relation.reject", planned: mergedCandidate(), purchase: mergedPurchase() };
    expect(Object.keys(serverPlanPins(mergedCandidate()))[0]).toBe(`card-purchase:${POSTED_EVENT}`);
    const page = await open();
    const review = linkReview(page);
    await review.getByText("統合を取り消す", { exact: true }).waitFor();
    const text = await review.innerText();
    expect(text).toContain("元の2件の記録に戻します");
    expect(text).toContain("確定の合計は変わりません");
    expect(await review.getByText("一致", { exact: true }).count()).toBe(3);
    // The candidate is read from the live merged event, never the absorbed one.
    expect(new Set(purchaseReads)).toEqual(new Set([PENDING_EVENT]));
    expect(await approveButton(page).isDisabled()).toBe(false);
    await page.close();
  }, 30_000);

  test("an action the plan does not state as the server's own cannot be approved", async () => {
    commands = true;
    stale = false;
    // Every pin matches, but the simulation names a proposal status that is
    // not a merge although the plan's kind is `relation.accept`.
    link = {
      kind: "relation.accept",
      planned: authorizedCandidate(),
      proposedStatus: "rejected",
      purchase: authorizedPendingPurchase(),
    };
    const page = await open();
    const review = linkReview(page);
    await review
      .getByRole("alert")
      .filter({ hasText: "この候補では計画した操作を実行できません" })
      .waitFor();
    // The candidate stays readable; only the decision is refused.
    expect(await review.getByRole("list", { name: "未確定の明細と確定の明細" }).count()).toBe(1);
    expect(await review.getByText("不一致", { exact: true }).count()).toBe(0);
    expect(await review.getByText("計画作成後に変わっています").count()).toBe(0);
    expect(await approveButton(page).isDisabled()).toBe(true);
    await page.close();
  }, 30_000);

  test("a pin that moved since planning, or an action no longer offered, blocks approval and commit", async () => {
    commands = true;
    stale = false;
    posted.length = 0;
    // The proposal gained a decision after the plan was made.
    const moved = authorizedPendingPurchase();
    moved.candidates = [{ ...authorizedCandidate(), proposalRevision: 1 }];
    link = { kind: "relation.accept", planned: authorizedCandidate(), purchase: moved };
    const page = await open();
    const review = linkReview(page);
    await review.getByRole("alert").filter({ hasText: "計画作成後に変わっています" }).waitFor();
    expect(await review.getByText("不一致", { exact: true }).count()).toBe(1);
    expect(await approveButton(page).isDisabled()).toBe(true);
    expect(await page.getByRole("button", { name: "確定する", exact: true }).isDisabled()).toBe(
      true,
    );
    await page.close();

    // The same pins, but a blocker took the merge away.
    const blocked = authorizedPendingPurchase();
    blocked.candidates = [
      { ...authorizedCandidate(), actions: ["reject"], blockers: ["posted_not_captured"] },
    ];
    link = { kind: "relation.accept", planned: authorizedCandidate(), purchase: blocked };
    const refused = await open();
    await linkReview(refused)
      .getByRole("alert")
      .filter({ hasText: "この候補では計画した操作を実行できません" })
      .waitFor();
    expect(await approveButton(refused).isDisabled()).toBe(true);
    expect(posted.some((path) => path.endsWith("/approve") || path.endsWith("/commit"))).toBe(
      false,
    );
    await refused.close();
  }, 30_000);

  test("a review whose candidate cannot be read back cannot be approved", async () => {
    commands = true;
    stale = false;
    // A merge plan without the holder pins names no purchase to read the candidate from.
    link = {
      kind: "relation.accept",
      planned: authorizedCandidate(),
      pins: Object.fromEntries(
        Object.entries(linkPlanPins(authorizedCandidate())).filter(
          ([ref]) => !ref.startsWith("card-purchase:"),
        ),
      ),
      purchase: authorizedPendingPurchase(),
    };
    const page = await open();
    await linkReview(page)
      .getByRole("alert")
      .filter({ hasText: "計画した候補と利用の記録を特定できない" })
      .waitFor();
    expect(await approveButton(page).isDisabled()).toBe(true);
    expect(purchaseReads).toHaveLength(0);
    await page.close();

    // A connection that does not serve card purchases cannot show the candidate either.
    purchaseAdvertised = false;
    link = {
      kind: "relation.accept",
      planned: authorizedCandidate(),
      purchase: authorizedPendingPurchase(),
    };
    const unserved = await open();
    await linkReview(unserved)
      .getByRole("alert")
      .filter({ hasText: "カード利用の説明を取得できない接続先" })
      .waitFor();
    expect(await approveButton(unserved).isDisabled()).toBe(true);
    expect(purchaseReads).toHaveLength(0);
    await unserved.close();
  }, 30_000);

  test("the confirmation passes the accessibility audit", async () => {
    commands = true;
    stale = false;
    published = false;
    posted.length = 0;
    const page = await open();
    expect(await auditView(page)).toEqual([]);
    await page.close();
  }, 60_000);
});
