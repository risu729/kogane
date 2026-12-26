import { afterAll, beforeAll, beforeEach, describe, expect } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { auditView } from "./a11y-audit.ts";
import { CENTRAL_STORE_CAPABILITIES } from "../../../packages/observation-shared/src/api-schema.ts";
import { settlementReview } from "../../../packages/application/test/card-settlement-fixture.ts";
import { cardSettlementImpact } from "../../../packages/domain/src/card-settlement.ts";
import type { CardSettlementReview } from "../../../packages/domain/src/card-settlement-review.ts";
import { settledTest } from "./settle.ts";

const client = join(import.meta.dir, "../dist-production");
const executablePath = process.env["CHROMIUM_PATH"] ?? chromium.executablePath();
const runnable = existsSync(join(client, "index.html")) && existsSync(executablePath);
if (!runnable && (!existsSync(join(client, "index.html")) || process.env["CI"] === "true"))
  process.exitCode = 1;
const PLAN = "a".repeat(64);
const yen = (coefficient: string) => ({
  unitRef: "JPY",
  value: {
    status: "exact",
    value: { coefficient, scale: 0 },
    normalizationVersion: "exact-arith-v1",
  },
});
/** Each card's debit account, as the service answers it (ADR 0114); every value invented. */
const SMBC_ACCOUNT = { bankSourceId: "smbc-bank", bankSourceAccount: "smbc-bank:synthetic-a" };
const SHINSEI_ACCOUNT = {
  bankSourceId: "sbi-shinsei-bank",
  bankSourceAccount: "sbi-shinsei:synthetic-b",
};
const namedReading = {
  readingRef: {
    kind: "typed-claim",
    id: "card_debit_account_statement:7",
    revision: "reader:synthetic-1",
  },
  observedAt: "2098-01-12T00:00:00Z",
  accounts: [SMBC_ACCOUNT],
  visibleDigitCount: 4,
  reasons: [],
};
const noReader = {
  status: "absent",
  reason: "source_has_no_debit_account_statement",
  latest: null,
  lastNamed: null,
};
const exact = (value: string) => ({ value, unit: "JPY", status: "exact" });
const bankLine = {
  account: "acct-bank-a",
  sourceAccount: "smbc-bank:synthetic-a",
  label: "架空銀行 普通",
  notes: ["other_debits_not_modelled"],
};
/** The 次回の引落 view (ADR 0114's 2026-11-19 amendment). Every value is invented. */
const upcomingBills = {
  apiVersion: 2,
  schemaVersion: "kogane-card-upcoming-bills-v1",
  view: "upcoming",
  date: "2098-03-20",
  zone: "Asia/Tokyo",
  rules: ["card-upcoming-bills-v1", "card-debit-account-answer-v2"],
  cardsMax: 100,
  bills: [
    {
      card: { source: "vpass", sourceAccount: "vpass:card-001", label: "架空カード（card-001）" },
      statementPeriod: "2098-03",
      debitDate: "2098-03-26",
      amount: exact("30000"),
      debitAccount: {
        answer: "accepted-settlement",
        account: "acct-bank-a",
        sourceAccount: "smbc-bank:synthetic-a",
        label: "架空銀行 普通",
        since: "2098-02-26",
        codes: [],
      },
    },
    {
      card: { source: "vpass", sourceAccount: "vpass:card-002", label: null },
      statementPeriod: "2098-03",
      debitDate: "2098-03-27",
      amount: { unit: "JPY", status: "unparsed", reason: "stored:unparsed" },
      debitAccount: {
        answer: "unknown",
        account: null,
        sourceAccount: null,
        label: null,
        since: null,
        codes: ["no_debit_account_evidence"],
      },
    },
  ],
  byDebitAccount: [
    {
      ...bankLine,
      debitDate: "2098-03-26",
      bills: 1,
      cardBills: exact("30000"),
      balance: { ...exact("50000"), capturedAt: "2098-03-19T01:00:00.000Z" },
      covers: "yes",
      reasons: [],
    },
    {
      account: null,
      sourceAccount: null,
      label: null,
      debitDate: "2098-03-27",
      bills: 1,
      cardBills: { unit: "JPY", status: "missing", reason: "bill_not_exact" },
      balance: null,
      covers: "unknown",
      reasons: ["debit_account_unknown", "bill_not_exact"],
      notes: ["other_debits_not_modelled"],
    },
  ],
  notListed: [
    {
      card: "vpass:card-003",
      source: "vpass",
      reason: "payment_date_not_published",
      last: { period: "2098-03", debitDate: null },
    },
    {
      card: "vpass:card-004",
      source: "vpass",
      reason: "statement_total_refund_or_zero",
      last: { period: "2098-03", debitDate: "2098-03-26" },
    },
  ],
  cardsTruncated: false,
};
const debitAccounts = {
  apiVersion: 2,
  schemaVersion: "kogane-card-debit-accounts-v2",
  manifest: {
    rule: "card-debit-account-answer-v2",
    statedPolicy: "card-debit-account-statement-v4",
    readerVersion: "myjcb-card-information-1.0.0",
    bases: ["owner-setting", "provider-stated", "accepted-settlement"],
    cardsMax: 100,
    settingsMax: 500,
  },
  items: [
    {
      card: {
        sourceId: "myjcb",
        sourceAccount: "myjcb:synthetic:root",
        accountId: null,
        label: null,
      },
      latestStatement: {
        ref: { kind: "balance", id: "balance:31", revision: "parse_run:9" },
        period: "2098-02",
        paymentDate: {
          kind: "local-date",
          value: "2098-02-10",
          zone: "Asia/Tokyo",
          basis: "provider",
        },
        amount: yen("0"),
      },
      stated: { status: "named", reason: null, latest: namedReading, lastNamed: namedReading },
      settled: [],
      proposed: [],
      settings: [] as unknown[],
      answer: {
        basis: "provider-stated",
        account: SMBC_ACCOUNT,
        readingRef: namedReading.readingRef,
        observedAt: namedReading.observedAt,
        codes: [],
      },
    },
    {
      card: {
        sourceId: "vpass",
        sourceAccount: "vpass:card-001",
        accountId: "acct-card-001",
        label: "架空ゴールド（card-001）",
      },
      latestStatement: null,
      stated: noReader,
      settled: [
        {
          ...SHINSEI_ACCOUNT,
          statements: 2,
          latest: { proposalId: "cs_settled-1", debitDate: "2098-01-27", period: "2098-01" },
        },
      ],
      proposed: [],
      settings: [] as unknown[],
      answer: {
        basis: "accepted-settlement",
        account: SHINSEI_ACCOUNT,
        proposalId: "cs_settled-1",
        debitDate: "2098-01-27",
        codes: [],
      },
    },
    {
      card: { sourceId: "vpass", sourceAccount: "vpass:card-002", accountId: null, label: null },
      latestStatement: null,
      stated: noReader,
      settled: [],
      proposed: [
        {
          ...SMBC_ACCOUNT,
          statements: 1,
          latest: { proposalId: "cs_open-1", debitDate: "2098-01-26", period: "2098-01" },
        },
      ],
      settings: [] as unknown[],
      answer: { basis: "unknown", reason: "only_unreviewed_candidates" },
    },
  ],
  cardsTruncated: false,
  otherSettings: [] as unknown[],
  settingsTruncated: false,
  bankAccounts: [
    { accountId: "acct-bank", label: "架空銀行 普通", references: [SMBC_ACCOUNT] },
    { accountId: "acct-shinsei", label: "架空信託", references: [SHINSEI_ACCOUNT] },
    // A foreign-currency account: never a choice for a yen card.
    {
      accountId: "acct-aud",
      label: "架空外貨",
      references: [
        { bankSourceId: "smbc-bank", bankSourceAccount: "smbc-bank:ordinary-foreign-aud" },
      ],
    },
  ],
  bankAccountsTruncated: false,
};
/** A page of statements without a candidate, as the service answers it; every value invented. */
const unmatched = {
  apiVersion: 2,
  schemaVersion: "kogane-card-statements-unmatched-v1",
  query: { offset: 0 },
  manifest: {
    codes: [],
    planner: {
      release: "card-statement-allocation-v3",
      policy: {
        policyVersion: "card-statement-unmatched-display-v1",
        window: { minDaysFromDue: -3, maxDaysFromDue: 3 },
        maxDebitsPerAllocation: 3,
      },
      partition: "page-overlapping-windows",
      bounds: { statements: 16, debits: 32, allocations: 50 },
    },
    pageSize: 50,
    acceptance: "single-debit-candidates-only",
  },
  items: [
    {
      statement: {
        ref: { kind: "balance", id: "balance:21", revision: "parse_run:5" },
        sourceId: "myjcb",
        sourceAccount: "synthetic-card",
        accountId: null,
        amount: yen("3000"),
        paymentDate: {
          kind: "local-date",
          value: "2098-01-10",
          zone: "Asia/Tokyo",
          basis: "provider",
        },
        period: "2098-01",
      },
      code: "no_equal_amount_debit",
      debitsInWindow: 2,
      planner: {
        status: "proposed",
        codes: [],
        allocations: [
          {
            kind: "multiple-debits",
            ownership: "unknown",
            rejectionConditions: ["owner_not_established"],
            members: [
              {
                ref: { kind: "transaction", id: "transaction:31", revision: "parse_run:6" },
                sourceId: "smbc-bank",
                sourceAccount: "synthetic-bank",
                accountId: null,
                amount: yen("1000"),
              },
              {
                ref: { kind: "transaction", id: "transaction:32", revision: "parse_run:6" },
                sourceId: "smbc-bank",
                sourceAccount: "synthetic-bank",
                accountId: null,
                amount: yen("2000"),
              },
            ],
          },
        ],
        allocationCount: 1,
        allocationsTruncated: false,
      },
      acceptable: false,
    },
    {
      statement: {
        ref: { kind: "balance", id: "balance:22", revision: "parse_run:5" },
        sourceId: "vpass",
        sourceAccount: "synthetic-card-2",
        accountId: null,
        amount: yen("-1200"),
        paymentDate: {
          kind: "local-date",
          value: "2098-02-10",
          zone: "Asia/Tokyo",
          basis: "provider",
        },
        period: "2098-02",
      },
      code: "statement_total_refund_or_zero",
      debitsInWindow: 0,
      planner: null,
      acceptable: false,
    },
  ],
  nextOffset: null,
  nextPage: "none",
};
/** One statement whose window holds 32 equal debits: 4,960 exact sums, the first 50 listed. */
const truncated = {
  ...unmatched,
  items: [
    {
      ...unmatched.items[0]!,
      debitsInWindow: 32,
      planner: {
        status: "needs_review",
        codes: ["candidate_not_unique"],
        allocations: Array.from({ length: 50 }, (_, index) => ({
          kind: "multiple-debits",
          ownership: "unknown",
          rejectionConditions: ["owner_not_established"],
          members: [0, 1, 2].map((offset) => ({
            ref: {
              kind: "transaction",
              id: `transaction:${100 + index + offset}`,
              revision: "parse_run:6",
            },
            sourceId: "smbc-bank",
            sourceAccount: "synthetic-bank",
            accountId: null,
            amount: yen("1000"),
          })),
        })),
        allocationCount: 4960,
        allocationsTruncated: true,
      },
    },
  ],
};

// Launched while the module loads, and only for a suite that runs: a timeout
// kills a browser a hook launched (test/settle.ts).
let browser: Browser;
if (runnable) browser = await chromium.launch({ executablePath });
const test = settledTest();

describe.if(runnable)("card settlement review", () => {
  let server: ReturnType<typeof Bun.serve>;
  let origin: string;
  let review = settlementReview();
  let advertised = true;
  let commandsAdvertised = true;
  let detailRevision = 0;
  let planRevision = 0;
  /** Holds the plan's answer until it resolves, when a test sets it. */
  let planGate: Promise<void> | null = null;
  let action = "accept";
  /**
   * Set once a commit is answered: as the server does, the candidate then
   * reads accepted at the next revision, and a simulate of the plan is
   * refused (`stale_context`: the candidate is no longer proposed).
   */
  let committed = false;
  /** The receipt status the commit answers with. */
  let receiptStatus: "accepted" | "failed" = "accepted";
  /**
   * When set, the next commit writes its decision and its answer is lost (a
   * gateway fault); a resend of the same operation id answers with the receipt.
   */
  let commitLost = false;
  let older: ReturnType<typeof settlementReview>[] = [];
  let leadSearch = "not_searched";
  /** A second statement's candidates, newest first; empty serves one statement. */
  let second: ReturnType<typeof settlementReview>[] = [];
  /** The candidates a `relatedTo` read returns, and the reads of them. */
  let related: CardSettlementReview[] = [];
  const relatedReads: URLSearchParams[] = [];
  let unmatchedPage: unknown = unmatched;
  /** The unmatched pages by `offset`, when a test serves more than one. */
  let unmatchedPages: Map<string, unknown> | null = null;
  const unmatchedReads: string[] = [];
  let debitAccountsPage: unknown = debitAccounts;
  const debitAccountReads: string[] = [];
  let upcomingPage: unknown = upcomingBills;
  /** Why the grouped list has no next page. */
  let statementsEnd = "none";
  const posted: { operation: string; body: Record<string, unknown> }[] = [];
  beforeEach(() => {
    review = settlementReview();
    advertised = true;
    commandsAdvertised = true;
    detailRevision = 0;
    planRevision = 0;
    planGate = null;
    action = "accept";
    committed = false;
    receiptStatus = "accepted";
    commitLost = false;
    older = [];
    leadSearch = "not_searched";
    second = [];
    related = [];
    relatedReads.length = 0;
    unmatchedPage = unmatched;
    unmatchedPages = null;
    unmatchedReads.length = 0;
    debitAccountsPage = debitAccounts;
    debitAccountReads.length = 0;
    upcomingPage = upcomingBills;
    statementsEnd = "none";
    posted.length = 0;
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
              commands: commandsAdvertised,
              cardSettlementReconciliation: advertised,
            },
          });
        if (url.pathname === "/api/v2/reconciliation/card-settlements/statements")
          return Response.json({
            statements: [
              {
                statementKey: "statement-synthetic",
                candidateCount: older.length + 1,
                candidates: [review, ...older.slice(0, 1)],
                leadSearch,
              },
              ...(second.length
                ? [
                    {
                      statementKey: "statement-synthetic-2",
                      candidateCount: second.length,
                      candidates: second.slice(0, 2),
                      leadSearch: "not_searched",
                    },
                  ]
                : []),
            ],
            nextOffset: null,
            nextPage: statementsEnd,
            coverage: {
              scope: "card-statement-bank-debit-candidates",
              completeTransactionHistory: false,
              netAssets: "unknown",
              limit: 10,
              candidatesPerStatement: 5,
              olderCandidatesSearched: 200,
            },
          });
        if (
          url.pathname === "/api/v2/reconciliation/card-settlements" &&
          url.searchParams.has("statementKey")
        )
          return Response.json({
            items:
              url.searchParams.get("statementKey") === "statement-synthetic-2"
                ? second
                : [review, ...older],
            nextOffset: null,
            nextPage: "none",
            coverage: {
              scope: "card-statement-bank-debit-candidates",
              completeTransactionHistory: false,
              netAssets: "unknown",
              limit: 50,
            },
          });
        if (
          url.pathname === "/api/v2/reconciliation/card-settlements" &&
          url.searchParams.has("relatedTo")
        ) {
          relatedReads.push(url.searchParams);
          return Response.json({
            items: related,
            nextOffset: null,
            nextPage: "none",
            coverage: {
              scope: "card-statement-bank-debit-candidates",
              completeTransactionHistory: false,
              netAssets: "unknown",
              limit: 50,
            },
          });
        }
        if (url.pathname === "/api/v2/reconciliation/card-settlements")
          return Response.json({
            items: [
              committed
                ? { ...review, revision: planRevision + 1, status: "accepted" }
                : {
                    ...review,
                    revision: url.searchParams.has("proposalId") ? detailRevision : review.revision,
                  },
            ],
            nextOffset: null,
            nextPage: "none",
            coverage: {
              scope: "card-statement-bank-debit-candidates",
              completeTransactionHistory: false,
              netAssets: "unknown",
              limit: 50,
            },
          });
        if (url.pathname === "/api/v2/reconciliation/card-statements-unmatched") {
          const offset = url.searchParams.get("offset") ?? "0";
          unmatchedReads.push(offset);
          return Response.json(unmatchedPages?.get(offset) ?? unmatchedPage);
        }
        if (
          url.pathname === "/api/v2/reconciliation/card-debit-accounts" &&
          url.search === "?view=upcoming"
        )
          return Response.json(upcomingPage);
        if (url.pathname === "/api/v2/reconciliation/card-debit-accounts") {
          debitAccountReads.push(url.search);
          return Response.json(debitAccountsPage);
        }
        if (url.pathname.startsWith("/api/command/v1/")) {
          const operation = url.pathname.split("/").at(-1)!;
          const body = (await request.json()) as Record<string, unknown>;
          posted.push({ operation, body });
          if (operation === "plan") action = String(body.kind).split(".")[1]!;
          const subject = `card-settlement:${review.proposalId}`;
          const simulation = {
            kind: `card-settlement.${action}`,
            targets: [
              {
                subjectRef: subject,
                currentRevision: planRevision,
                currentTargetRef: null,
                proposedTargetRef: review.proposalId,
              },
            ],
            before: { attributedObservations: 0, relations: 0 },
            after: { attributedObservations: 0, relations: 1 },
            invalidations: [],
            affectedScopes: ["myjcb", "sony-bank"],
            affectedParseRuns: 0,
            outboxTargets: [],
          };
          const plan = {
            planId: PLAN,
            planDigest: PLAN,
            kind: simulation.kind,
            baseContextId: "test",
            expectedRevisions: { [subject]: planRevision },
            simulation,
            createdBy: "human:synthetic",
            createdAt: "2026-09-11T00:00:00Z",
            expiresAt: "2099-01-01",
            status: "planned",
          };
          if (operation === "plan" && planGate) await planGate;
          if (operation === "plan") return Response.json({ plan });
          if (operation === "simulate" && committed)
            return Response.json({ error: "stale_context" }, { status: 409 });
          if (operation === "simulate")
            return Response.json({
              report: {
                ...plan,
                currentRevisions: { [subject]: planRevision },
                stale: false,
                resimulatedPlanId: PLAN,
              },
            });
          if (operation === "approve")
            return Response.json({
              approval: {
                approvalId: `ap_${"b".repeat(64)}`,
                planId: PLAN,
                planDigest: PLAN,
                approverActor: "human:synthetic",
                expiresAt: "2099-01-01",
                usesRemaining: 1,
              },
            });
          committed = true;
          if (commitLost) {
            commitLost = false;
            // As the App answers when the Processor's answer is lost.
            return Response.json({ error: "internal_error" }, { status: 500 });
          }
          return Response.json({
            receipt: {
              operationId: "op-synthetic",
              operationKind: simulation.kind,
              planId: PLAN,
              status: receiptStatus,
              acceptedAt: "2026-09-11T00:00:00Z",
              publishedAt: null,
              decisionRevisionId: "decision-synthetic",
              outboxTargets: [],
              result: {},
            },
          });
        }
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
  async function open(path = "/reconciliation") {
    const page = await browser.newPage({ viewport: { width: 1100, height: 1000 } });
    await page.goto(origin + path);
    await page
      .getByRole("heading", {
        name: path.startsWith("/confirm/")
          ? "変更の確認"
          : path === "/reconciliation"
            ? "カード請求と引落の照合"
            : "請求と引落の照合候補",
        exact: true,
      })
      .waitFor();
    // The page head renders before the list or plan resolves; wait for every
    // loading skeleton (outer and nested boundaries) to be gone.
    await page.locator(".skeleton-bar").first().waitFor({ state: "detached" });
    return page;
  }

  test("a candidate's statement with no period recorded says so, never a bare 不明 (INV05)", async () => {
    const base = settlementReview();
    review = {
      ...base,
      facts: { ...base.facts, statement: { ...base.facts.statement, period: null } },
    };
    const page = await open();
    expect(await page.locator("main").innerText()).toMatch(/請求対象期間\s+未記録/u);
    await page.close();
  });

  test("unknown ownership blocks adoption, preserves evidence access and allows explicit rejection planning", async () => {
    review = settlementReview(true);
    const page = await open();
    expect(await page.getByRole("button", { name: "採用内容を確認" }).isDisabled()).toBe(true);
    await page.getByLabel("判断の理由", { exact: true }).fill("同一保有者の根拠がないため");
    expect(await page.getByRole("button", { name: "採用内容を確認" }).isDisabled()).toBe(true);
    expect(
      await page.getByRole("link", { name: "請求の記録と原本", exact: true }).getAttribute("href"),
    ).toBe("/observations/balance/11");
    expect(
      await page.getByRole("link", { name: "銀行明細と原本", exact: true }).getAttribute("href"),
    ).toBe("/observations/transaction/12");
    const details = await page.locator("main").innerText();
    expect(details).toContain("純資産への影響");
    // An unknown fee breakdown says why, never a bare 不明 (INV05).
    expect(details).toMatch(/手数料の内訳\s+不明（請求総額だけでは元本と手数料を分けられません）/u);
    await page.getByRole("button", { name: "却下内容を確認" }).click();
    await page.getByRole("heading", { name: "変更の確認", exact: true }).waitFor();
    expect(posted.filter((row) => row.operation === "plan")[0]?.body).toMatchObject({
      kind: "card-settlement.reject",
      payload: { proposalId: review.proposalId, reason: "同一保有者の根拠がないため" },
    });
    expect(posted.some((row) => row.operation === "approve" || row.operation === "commit")).toBe(
      false,
    );
    await page.close();
  });

  test("each card's debit account names the evidence it rests on, and offers no action", async () => {
    const page = await open();
    const section = page.getByRole("region", { name: "カードの引落口座" });
    await section.getByText("vpass:card-002").waitFor();
    const cards = section.locator(".debit-account-card");
    expect(await cards.count()).toBe(3);
    const stated = await cards.nth(0).innerText();
    expect(stated).toContain("カード会社の表示");
    // A stated answer with no note is the confirmed one.
    expect(
      await cards.nth(0).locator(".badge", { hasText: "カード会社の表示" }).getAttribute("class"),
    ).toContain("badge-ok");
    expect(stated).toContain("三井住友銀行 · smbc-bank:synthetic-a");
    expect(stated).toContain("2098-01-12T00:00:00Z に取得した明細");
    // The newest statement is a zero total, and the last known account still shows.
    expect(stated).toContain("最新の請求 2098-02");
    const settled = await cards.nth(1).innerText();
    // A card is named as the account list names it; one without an account is not.
    expect(settled).toContain("Vpass · 架空ゴールド（card-001） · vpass:card-001");
    expect(await cards.nth(2).innerText()).toContain("Vpass · vpass:card-002");
    expect(settled).toContain("採用済みの照合から");
    expect(settled).toContain("カード会社が示す口座ではありません");
    expect(settled).toContain("このカード会社の画面からは引落口座を読み取っていません");
    expect(await cards.nth(1).getByRole("link", { name: "照合を見る" }).getAttribute("href")).toBe(
      "/reconciliation/cs_settled-1",
    );
    const open_ = await cards.nth(2).innerText();
    expect(open_).toContain("引落口座は不明");
    expect(open_).toContain("まだ誰も採用していません");
    expect(open_).toContain("未判断の照合候補（判断には使いません）");
    expect(await section.getByRole("button").count()).toBe(0);
    expect(debitAccountReads).toEqual([""]);
    await page.close();
  });

  test("次回の引落 lists each bill, its debit account and the server's covers, with no action", async () => {
    const page = await open();
    const section = page.getByRole("region", { name: "次回の引落" });
    await section.getByText("vpass:card-001").first().waitFor();
    const text = await section.innerText();
    expect(text).toContain("2098-03-20 以降に引き落とされるカードの請求です。");
    expect(text).toContain("架空カード（card-001）");
    expect(text).toContain("30,000 JPY");
    // Not exact: its reason, never a zero (INV05).
    expect(text).toContain("不明（stored:unparsed） · JPY");
    expect(text).toContain("架空銀行 普通");
    const lines = section.locator(".debit-account-card");
    expect(await lines.count()).toBe(2);
    expect(await lines.nth(0).locator(".badge").getAttribute("class")).toContain("badge-ok");
    expect(await lines.nth(0).innerText()).toContain("残高で足ります");
    const unknown = await lines.nth(1).innerText();
    expect(unknown).toContain("判定できません");
    expect(unknown).toContain("引落口座が分かりません。");
    expect(unknown).toContain("請求額が確定していない請求があります。");
    expect(text).toContain("ほかの引落や入金は含みません");
    expect(text).toContain("カード会社が引落日を示していません");
    // A missing date or account carries the server's reason (INV05).
    expect(text).toContain("引落日 不明（payment_date_not_published）");
    expect(text).toContain("引落口座は不明 引落口座を示す記録がありません。");
    // A refund statement is listed apart, never netted against a bill.
    expect(text).toContain("最新の請求総額が0円以下（返金など）のため");
    expect(await section.getByRole("button").count()).toBe(0);
    expect(await auditView(page)).toEqual([]);
    await page.close();
  });

  // One test per case: each opens a page of its own.
  test.each([
    ["at least the bills", {}, "合計は請求額以上ですが、この口座で足りるとは限りません"],
    ["below the bills", { ...exact("20000"), atLeastBills: false }, "合計でも請求額に足りません"],
    [
      "a product with no amount",
      { atLeastBills: null },
      "金額のない商品があるため、請求額と比べていません",
    ],
  ] as const)(
    "beside a balance too old to compare, the bank's Money Forward total shows with its time: %s",
    async (_name, change, words) => {
      const first = upcomingBills.byDebitAccount[0]!;
      const institutionTotal = {
        source: "moneyforward-me",
        ...exact("200000"),
        providerFetchedAt: "2098-03-18T07:44:00.000Z",
        atLeastBills: true as boolean | null,
        ...change,
      };
      upcomingPage = {
        ...upcomingBills,
        byDebitAccount: [
          {
            ...first,
            balance: { ...exact("50000"), capturedAt: "2098-02-26T01:00:00.000Z" },
            covers: "unknown",
            reasons: ["balance_before_previous_debit"],
            institutionTotal,
          },
          upcomingBills.byDebitAccount[1]!,
        ],
      };
      const page = await open();
      const lines = page.getByRole("region", { name: "次回の引落" }).locator(".debit-account-card");
      await lines.first().waitFor();
      const text = await lines.nth(0).innerText();
      // The answer stays the server's: the total never decides it.
      expect(text).toContain("判定できません");
      expect(text).toContain("Money Forwardの合計（他の口座を含む）");
      expect(text).toContain("取得 2098-03-18T07:44:00.000Z");
      expect(text).toContain(words);
      expect(await lines.nth(1).innerText()).not.toContain("Money Forward");
      expect(await auditView(page)).toEqual([]);
      await page.close();
    },
  );

  test("a covers its figures do not carry is refused before it renders", async () => {
    upcomingPage = {
      ...upcomingBills,
      byDebitAccount: [
        { ...upcomingBills.byDebitAccount[0]!, balance: { ...exact("100"), capturedAt: null } },
        upcomingBills.byDebitAccount[1]!,
      ],
    };
    const page = await open();
    const section = page.getByRole("region", { name: "次回の引落" });
    await section.getByRole("alert").waitFor();
    expect(await section.innerText()).not.toContain("残高で足ります");
    await page.close();
  });

  test("an older stated account says a newer reading does not confirm it, and a cut list says so", async () => {
    const unresolved = {
      ...namedReading,
      readingRef: { ...namedReading.readingRef, id: "card_debit_account_statement:8" },
      observedAt: "2098-02-12T00:00:00Z",
      accounts: [],
      visibleDigitCount: null,
      reasons: ["bank_not_resolved"],
    };
    const first = debitAccounts.items[0]!;
    debitAccountsPage = {
      ...debitAccounts,
      items: [
        {
          ...first,
          stated: {
            status: "not_named",
            reason: null,
            latest: unresolved,
            lastNamed: namedReading,
          },
          answer: { ...first.answer, codes: ["newer_reading_unresolved"] },
        },
      ],
      cardsTruncated: true,
    };
    const page = await open();
    const section = page.getByRole("region", { name: "カードの引落口座" });
    await section.getByText("myjcb:synthetic:root").waitFor();
    const text = await section.innerText();
    expect(text).toContain("2098-01-12T00:00:00Z に取得した明細");
    expect(text).toContain("より新しいカード情報ではこの口座を確認できませんでした");
    expect(text).toContain("引落口座が変わった可能性があります");
    expect(text).toContain("口座を特定できず");
    // The stated answer is a warning, not the confirmed badge.
    const badge = section.locator(".badge", { hasText: "カード会社の表示" });
    expect(await badge.getAttribute("class")).toContain("badge-warn");
    expect(await section.getByRole("note").innerText()).toBe(
      "カードが多いため、先頭の1枚だけを表示しています。",
    );
    expect(await auditView(page)).toEqual([]);
    await page.close();
  });

  test("an answer the evidence beside it does not carry is refused before it renders", async () => {
    debitAccountsPage = {
      ...debitAccounts,
      items: [
        {
          ...debitAccounts.items[0]!,
          answer: { ...debitAccounts.items[0]!.answer, account: SHINSEI_ACCOUNT },
        },
      ],
    };
    const page = await open();
    const section = page.getByRole("region", { name: "カードの引落口座" });
    await section.getByRole("alert").waitFor();
    expect(await section.innerText()).not.toContain("sbi-shinsei:synthetic-b");
    await page.close();
  });

  test("an owner setting answers first and is listed with its period; other cards' settings are listed apart", async () => {
    const first = debitAccounts.items[0]!;
    const setting = (overrides: Record<string, unknown>) => ({
      settingId: "cdas_" + "a".repeat(64),
      revision: 1,
      status: "live",
      bankAccountId: "acct-bank",
      accounts: [SMBC_ACCOUNT],
      validFrom: "2098-01-01",
      validTo: null,
      decisionRevisionId: "dr-1",
      recordedAt: "2098-01-01T00:00:00.000Z",
      changedAt: "2098-01-01T00:00:00.000Z",
      ...overrides,
    });
    debitAccountsPage = {
      ...debitAccounts,
      items: [
        {
          ...first,
          card: { ...first.card, accountId: "acct-jcb", label: "架空カード" },
          settings: [
            setting({
              settingId: "cdas_" + "0".repeat(64),
              revision: 2,
              status: "withdrawn",
              validFrom: "2097-01-01",
              validTo: "2097-12-31",
              recordedAt: "2096-12-01T00:00:00.000Z",
              changedAt: "2097-06-01T00:00:00.000Z",
            }),
            setting({}),
          ],
          answer: {
            basis: "owner-setting",
            account: SMBC_ACCOUNT,
            bankAccountId: "acct-bank",
            settingId: "cdas_" + "a".repeat(64),
            validFrom: "2098-01-01",
            validTo: null,
            codes: [],
          },
        },
      ],
      otherSettings: [
        {
          ...setting({ settingId: "cdas_" + "c".repeat(64), validTo: "2098-06-30" }),
          cardAccountId: "acct-other-card",
        },
      ],
    };
    const page = await open();
    const section = page.getByRole("region", { name: "カードの引落口座" });
    await section.getByText("myjcb:synthetic:root").waitFor();
    const text = await section.innerText();
    const badge = section.locator(".badge", { hasText: "設定した口座" });
    expect(await badge.getAttribute("class")).toContain("badge-ok");
    expect(text).toContain("引落予定日 2098-01-01 から");
    expect(text).toContain("取り消し済み");
    expect(text).toContain("引落予定日 2097-01-01 から 2097-12-31 まで");
    expect(text).toContain("請求が表示されていないカードの設定");
    expect(text).toContain("カード acct-other-card");
    expect(text).toContain("引落予定日 2098-01-01 から 2098-06-30 まで");
    // When it was recorded, and for a later revision when it last changed.
    expect(text).toContain("2096-12-01T00:00:00.000Z に記録 · 2097-06-01T00:00:00.000Z に変更");
    expect(await auditView(page)).toEqual([]);
    await page.close();
  });

  test("past the settings bound a card says no setting was read, rather than none", async () => {
    debitAccountsPage = { ...debitAccounts, settingsTruncated: true };
    const truncated = await open();
    const bounded = truncated.getByRole("region", { name: "カードの引落口座" });
    await bounded.getByText("myjcb:synthetic:root").waitFor();
    const boundedText = await bounded.innerText();
    expect(boundedText).toContain("設定が多いため表示していません");
    expect(boundedText).toContain(
      "引落口座の設定が多いため、設定を表示せず、回答にも使っていません。",
    );
    await truncated.close();
  });

  /** Answers the next plan with `kind` pinning the card at `revision`, and records its body. */
  async function settingPlan(page: Page, revision: number): Promise<Record<string, unknown>[]> {
    const bodies: Record<string, unknown>[] = [];
    await page.route("**/api/command/v1/plan", async (route) => {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      bodies.push(body);
      const subject = "card-debit-account:acct-jcb";
      await route.fulfill({
        json: {
          plan: {
            planId: PLAN,
            planDigest: PLAN,
            kind: body.kind,
            baseContextId: body.baseContextId,
            expectedRevisions: { [subject]: revision },
            simulation: {
              kind: body.kind,
              targets: [
                {
                  subjectRef: subject,
                  currentRevision: revision,
                  currentTargetRef: null,
                  proposedTargetRef: null,
                },
              ],
              before: { attributedObservations: 0, relations: 0 },
              after: { attributedObservations: 0, relations: 0 },
              invalidations: ["read-model:card-debit-accounts"],
              affectedScopes: ["myjcb", "smbc-bank"],
              affectedParseRuns: 0,
              outboxTargets: ["agent-notify"],
            },
            createdBy: "human:synthetic",
            createdAt: "2098-03-01T00:00:00Z",
            expiresAt: "2099-01-01",
            status: "planned",
          },
        },
      });
    });
    return bodies;
  }

  test("a card's debit account is recorded from the page: the provider's account is a choice, foreign accounts are not", async () => {
    const first = debitAccounts.items[0]!;
    debitAccountsPage = {
      ...debitAccounts,
      items: [{ ...first, card: { ...first.card, accountId: "acct-jcb", label: "架空カード" } }],
    };
    const page = await open();
    const section = page.getByRole("region", { name: "カードの引落口座" });
    await section.getByText("myjcb:synthetic:root").waitFor();
    await section.getByText("引落口座を設定する").click();
    const bank = section.getByLabel("引落口座", { exact: true });
    const options = await bank
      .locator("option")
      .evaluateAll((nodes) => nodes.map((node) => (node as HTMLOptionElement).value));
    expect(options).toEqual(["", "acct-bank", "acct-shinsei"]);
    // The provider's account is offered, never chosen for the owner.
    expect(await bank.inputValue()).toBe("");
    const hint = section.getByRole("note").filter({ hasText: "カード会社の表示" });
    expect(await hint.innerText()).toContain("架空銀行 普通");
    await hint.getByRole("button", { name: "この口座を選ぶ" }).click();
    expect(await bank.inputValue()).toBe("acct-bank");
    // The first due date starts at the newest statement's.
    expect(await section.getByLabel("最初の引落予定日").inputValue()).toBe("2098-02-10");
    const confirm = section.getByRole("button", { name: "この設定の内容を確認" });
    expect(await confirm.isDisabled()).toBe(true);
    await section.getByLabel("根拠（手元の記録など）").fill("synthetic notes");
    const bodies = await settingPlan(page, 0);
    await confirm.click();
    await page.waitForURL(`**/confirm/${PLAN}`);
    expect(bodies).toEqual([
      {
        kind: "card-debit-account.record",
        payload: {
          cardAccountId: "acct-jcb",
          bankAccountId: "acct-bank",
          validFrom: "2098-02-10",
          validTo: null,
          reason: "synthetic notes",
        },
        baseContextId: "card-debit-accounts:acct-jcb",
      },
    ]);
    await page.close();
  });

  // One page per case: each opens and renders the whole page once.
  const liveSetting = {
    settingId: "cdas_" + "a".repeat(64),
    revision: 1,
    status: "live",
    bankAccountId: "acct-bank",
    accounts: [SMBC_ACCOUNT],
    validFrom: "2098-01-01",
    validTo: null,
    decisionRevisionId: "dr-1",
    recordedAt: "2098-01-01T00:00:00.000Z",
    changedAt: "2098-01-01T00:00:00.000Z",
  };
  async function openLiveSetting() {
    const first = debitAccounts.items[0]!;
    debitAccountsPage = {
      ...debitAccounts,
      items: [
        {
          ...first,
          card: { ...first.card, accountId: "acct-jcb", label: "架空カード" },
          settings: [liveSetting],
          answer: {
            basis: "owner-setting",
            account: SMBC_ACCOUNT,
            bankAccountId: "acct-bank",
            settingId: liveSetting.settingId,
            validFrom: "2098-01-01",
            validTo: null,
            codes: [],
          },
        },
      ],
    };
    const page = await open();
    const section = page.getByRole("region", { name: "カードの引落口座" });
    await section.getByText("myjcb:synthetic:root").waitFor();
    return { page, section };
  }

  test("a live setting is ended from the page, and a plan on another revision is refused", async () => {
    const { page, section } = await openLiveSetting();
    // A setting already answers: the provider's account is not offered again.
    await section.getByText("引落口座を設定する").click();
    expect(await section.getByRole("button", { name: "この口座を選ぶ" }).count()).toBe(0);
    await section.getByText("この設定を終了・取り消す").click();
    await section.getByLabel("最後の引落予定日", { exact: true }).fill("2098-02-10");
    await section.getByLabel("理由", { exact: true }).fill("synthetic change of bank");
    // Another setting row was written meanwhile: the plan pins revision 2.
    const bodies = await settingPlan(page, 2);
    await section.getByRole("button", { name: "この日で終了する内容を確認" }).click();
    await section.getByRole("alert").filter({ hasText: "設定が更新されています" }).waitFor();
    expect(new URL(page.url()).pathname).toBe("/reconciliation");
    expect(bodies[0]).toMatchObject({
      kind: "card-debit-account.end",
      payload: {
        settingId: liveSetting.settingId,
        validTo: "2098-02-10",
        reason: "synthetic change of bank",
      },
    });
    await page.close();
  });

  test("a live setting is withdrawn from the page as a mistake", async () => {
    const { page, section } = await openLiveSetting();
    await section.getByText("この設定を終了・取り消す").click();
    await section.getByLabel("理由", { exact: true }).fill("synthetic mistake");
    const bodies = await settingPlan(page, 1);
    await section.getByRole("button", { name: "間違いとして取り消す内容を確認" }).click();
    await page.waitForURL(`**/confirm/${PLAN}`);
    expect(bodies[0]).toEqual({
      kind: "card-debit-account.withdraw",
      payload: { settingId: liveSetting.settingId, reason: "synthetic mistake" },
      baseContextId: "card-debit-accounts:acct-jcb",
    });
    await page.close();
  });

  // One page per case: each opens and renders the whole page once.
  const settingForms = async (overrides: Record<string, unknown>) => {
    const first = debitAccounts.items[0]!;
    debitAccountsPage = {
      ...debitAccounts,
      items: [{ ...first, card: { ...first.card, accountId: "acct-jcb", label: "架空カード" } }],
      ...overrides,
    };
    const page = await open();
    const section = page.getByRole("region", { name: "カードの引落口座" });
    await section.getByText("myjcb:synthetic:root").waitFor();
    const count = await section.getByText("引落口座を設定する").count();
    const text = await section.innerText();
    await page.close();
    return { count, text };
  };

  test("a card whose account is known offers one setting form", async () => {
    expect((await settingForms({})).count).toBe(1);
  });

  test("past the bank bound the page offers no record form, and says why", async () => {
    const banks = await settingForms({ bankAccounts: [], bankAccountsTruncated: true });
    expect(banks.count).toBe(0);
    expect(banks.text).toContain("口座が多いため、引落口座の設定をこの画面から記録できません。");
  });

  test("past the settings bound the page offers no setting form", async () => {
    expect((await settingForms({ settingsTruncated: true })).count).toBe(0);
  });

  test("without the command feature the page offers no setting form", async () => {
    commandsAdvertised = false;
    expect((await settingForms({})).count).toBe(0);
  });

  test("two cards resolving to one account each get their own form ids", async () => {
    const first = debitAccounts.items[0]!;
    const live = {
      settingId: "cdas_" + "b".repeat(64),
      revision: 1,
      status: "live",
      bankAccountId: "acct-bank",
      accounts: [SMBC_ACCOUNT],
      validFrom: "2098-01-01",
      validTo: null,
      decisionRevisionId: "dr-1",
      recordedAt: "2098-01-01T00:00:00.000Z",
      changedAt: "2098-01-01T00:00:00.000Z",
    };
    const item = (sourceAccount: string) => ({
      ...first,
      card: { ...first.card, sourceAccount, accountId: "acct-jcb", label: "架空カード" },
      settings: [live],
      answer: {
        basis: "owner-setting",
        account: SMBC_ACCOUNT,
        bankAccountId: "acct-bank",
        settingId: live.settingId,
        validFrom: "2098-01-01",
        validTo: null,
        codes: [],
      },
    });
    // Two references whose characters an id would otherwise fold together.
    debitAccountsPage = {
      ...debitAccounts,
      items: [item("myjcb:synthetic.root"), item("myjcb:synthetic:root")],
    };
    const page = await open();
    const section = page.getByRole("region", { name: "カードの引落口座" });
    await section.getByText("myjcb:synthetic.root").waitFor();
    const ids = await section.locator("[id]").evaluateAll((nodes) => nodes.map((node) => node.id));
    expect(ids.length).toBeGreaterThan(0);
    expect(new Set(ids).size).toBe(ids.length);
    // Every label names exactly one control.
    expect(await section.getByLabel("最後の引落予定日", { exact: true }).count()).toBe(2);
    await page.close();
  });

  // One page per case (INV05 below): each opens and renders the whole page once.
  const withLatestTotal = (amount: unknown) => {
    const first = debitAccounts.items[0]!;
    return {
      ...debitAccounts,
      items: [{ ...first, latestStatement: { ...first.latestStatement!, amount } }],
    };
  };

  test("a statement total that is not exact shows its reason (INV05)", async () => {
    debitAccountsPage = withLatestTotal({
      unitRef: "JPY",
      value: { status: "unparsed", reasonCode: "stored:unparsed" },
    });
    const page = await open();
    const section = page.getByRole("region", { name: "カードの引落口座" });
    await section.getByText("myjcb:synthetic:root").waitFor();
    expect(await section.innerText()).toContain("請求総額 不明（stored:unparsed） · JPY");
    await page.close();
  });

  test("a statement total the server sends as a bare null is refused (INV05)", async () => {
    debitAccountsPage = withLatestTotal(null);
    const page = await open();
    const section = page.getByRole("region", { name: "カードの引落口座" });
    await section.getByRole("alert").waitFor();
    expect(await section.innerText()).not.toContain("myjcb:synthetic:root");
    await page.close();
  });

  const undated = (paymentDateReason: string | undefined, debitDateReason: string | undefined) => {
    const [stated, settled] = debitAccounts.items;
    const match = settled!.settled[0]!;
    return {
      ...debitAccounts,
      items: [
        {
          ...stated!,
          latestStatement: { ...stated!.latestStatement!, paymentDate: null, paymentDateReason },
        },
        {
          ...settled!,
          settled: [{ ...match, latest: { ...match.latest, debitDate: null, debitDateReason } }],
          answer: { ...settled!.answer, debitDate: null, debitDateReason },
        },
      ],
    };
  };

  test("a due or debit date the server sends as null shows its reason (INV05)", async () => {
    debitAccountsPage = undated("payment_date_absent", "debit_date_invalid");
    const page = await open();
    const section = page.getByRole("region", { name: "カードの引落口座" });
    await section.getByText("myjcb:synthetic:root").waitFor();
    const text = await section.innerText();
    expect(text).toContain("引落予定日 不明（payment_date_absent）");
    expect(text).toContain("引落日 不明（debit_date_invalid） · 照合を見る");
    expect(text).toContain("最新の引落日 不明（debit_date_invalid）");
    expect(text).not.toContain("年月日として読める記録なし");
    await page.close();
  });

  test("a due or debit date sent as null without its reason is refused before anything renders (INV05)", async () => {
    debitAccountsPage = undated(undefined, undefined);
    const page = await open();
    const section = page.getByRole("region", { name: "カードの引落口座" });
    await section.getByRole("alert").waitFor();
    expect(await section.innerText()).not.toContain("myjcb:synthetic:root");
    await page.close();
  });

  test("statements without a candidate show their reason and the planner's answer, with no action", async () => {
    const page = await open();
    const section = page.getByRole("region", { name: "照合候補のない請求" });
    await section.getByText("組み合わせ 1", { exact: false }).waitFor();
    const text = await section.innerText();
    expect(text).toContain("請求総額と同じ金額の出金はありません");
    expect(text).toContain("複数の出金の合計が一致");
    expect(text).toContain("三井住友銀行 · synthetic-bank · 1,000 JPY");
    expect(text).toContain("三井住友銀行 · synthetic-bank · 2,000 JPY");
    expect(text).toContain("返金の割り当ては未対応");
    expect(text).toContain("まだ採用できません");
    expect(await section.getByRole("button", { name: /採用/u }).count()).toBe(0);
    await page.close();
  });

  const withUnmatchedTotal = (amount: unknown) => {
    const [first] = unmatched.items;
    return {
      ...unmatched,
      items: [
        {
          ...first!,
          statement: { ...first!.statement, amount },
          code: "statement_not_comparable",
          debitsInWindow: null,
          planner: null,
        },
      ],
    };
  };

  test("an unmatched statement total that is not exact shows its reason (INV05)", async () => {
    unmatchedPage = withUnmatchedTotal({
      unitRef: "JPY",
      value: { status: "unparsed", reasonCode: "stored:unparsed" },
    });
    const page = await open();
    const section = page.getByRole("region", { name: "照合候補のない請求" });
    await section.getByText("MyJCB · 対象月 2098-01", { exact: false }).waitFor();
    expect(await section.innerText()).toContain("請求総額 不明（stored:unparsed） · JPY");
    await page.close();
  });

  test("an unmatched statement's due date the server sends as null shows the reason it carries (INV05)", async () => {
    const [first] = unmatched.items;
    unmatchedPage = {
      ...unmatched,
      items: [
        {
          ...first!,
          statement: {
            ...first!.statement,
            paymentDate: null,
            paymentDateReason: "payment_date_invalid",
          },
          code: "statement_not_comparable",
          debitsInWindow: null,
          planner: null,
        },
      ],
    };
    const page = await open();
    const section = page.getByRole("region", { name: "照合候補のない請求" });
    await section.getByText("MyJCB · 対象月 2098-01", { exact: false }).waitFor();
    expect(await section.innerText()).toContain("引落予定日 不明（payment_date_invalid）");
    await page.close();
  });

  test("an unmatched statement total the server sends as a bare null is refused (INV05)", async () => {
    unmatchedPage = withUnmatchedTotal(null);
    const page = await open();
    const section = page.getByRole("region", { name: "照合候補のない請求" });
    await section.getByRole("alert").waitFor();
    expect(await section.innerText()).not.toContain("対象月 2098-01");
    await page.close();
  });

  test("a statement with more combinations than the server lists says how many it does not show", async () => {
    unmatchedPage = truncated;
    const page = await open();
    const section = page.getByRole("region", { name: "照合候補のない請求" });
    const note = section.getByRole("note");
    await note.waitFor();
    expect(await note.innerText()).toContain(
      "一致する組み合わせ 4960件のうち、出金の件数が少ない順に先頭の50件を表示しています。",
    );
    expect(await section.locator(".unmatched-allocation").count()).toBe(50);
    expect(await section.innerText()).toContain("組み合わせが一つに決まりません");
    expect(await section.getByRole("button", { name: /採用/u }).count()).toBe(0);
    await page.close();
  });

  test("a later page the list no longer reaches keeps its pager and never says no statement is left", async () => {
    // A statement leaves this list once the sweep pairs it with a debit, so a
    // later page read again can come back empty while the first still lists
    // statements. Every value is invented.
    const later = (refs: number[]) => ({
      ...unmatched,
      query: { offset: 50 },
      items: refs.map((ref) => ({
        ...unmatched.items[1]!,
        statement: {
          ...unmatched.items[1]!.statement,
          ref: { kind: "balance", id: `balance:${ref}`, revision: "parse_run:5" },
          period: "2098-03",
        },
      })),
    });
    unmatchedPages = new Map<string, unknown>([
      ["0", { ...unmatched, nextOffset: 50, nextPage: "offered" }],
      ["50", later([71])],
    ]);
    const page = await open();
    const section = page.getByRole("region", { name: "照合候補のない請求" });
    await section.getByText("2098-01", { exact: false }).waitFor();
    await section.getByRole("button", { name: "次の請求", exact: true }).click();
    await section.getByText("2098-03", { exact: false }).waitFor();
    // The sweep pairs the statements of the later page; the page is read again.
    unmatchedPages.set("50", later([]));
    const reads = unmatchedReads.length;
    await page.getByRole("button", { name: "表示を更新", exact: true }).click();
    await section.getByText("2098-03", { exact: false }).waitFor({ state: "detached" });
    expect(unmatchedReads.length).toBeGreaterThan(reads);
    expect(unmatchedReads.at(-1)).toBe("50");
    const text = await section.innerText();
    expect(text).not.toContain("照合候補のない請求はありません。");
    expect(text).toContain("このページに表示する請求はありません。");
    // The way back to the statements the first page still lists stays.
    const back = section.getByRole("button", { name: "先頭に戻る", exact: true });
    expect(await back.isDisabled()).toBe(false);
    await back.click();
    await section.getByText("2098-01", { exact: false }).waitFor();
    expect(await auditView(page)).toEqual([]);
    await page.close();
  });

  test("two sections that fail to load each offer a retry named for its own read", async () => {
    // Shapes the client refuses, so both reads fail on one page.
    debitAccountsPage = { schemaVersion: "synthetic-invalid" };
    unmatchedPage = { schemaVersion: "synthetic-invalid" };
    const page = await open();
    for (const label of ["カードの引落口座", "照合候補のない請求"])
      await page.getByText(`${label}を読み込めませんでした`, { exact: false }).waitFor();
    expect(await auditView(page)).toEqual([]);
    // Each retry repeats its own read and no other. The response is awaited
    // from before the click, so a fast answer is never missed; 次回の引落 reads
    // the debit-account path too (view=upcoming), so its answer never counts.
    for (const [label, path, own, other] of [
      [
        "照合候補のない請求",
        "/api/v2/reconciliation/card-statements-unmatched",
        unmatchedReads,
        debitAccountReads,
      ],
      [
        "カードの引落口座",
        "/api/v2/reconciliation/card-debit-accounts",
        debitAccountReads,
        unmatchedReads,
      ],
    ] as const) {
      const ownBefore = own.length;
      const otherBefore = other.length;
      const answered = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return url.pathname === path && url.searchParams.get("view") !== "upcoming";
      });
      await page.getByRole("button", { name: `${label}を再試行`, exact: true }).click();
      await answered;
      expect(own.length).toBe(ownBefore + 1);
      expect(other.length).toBe(otherBefore);
    }
    await page.close();
  });

  test("the bank is named by its adapter", async () => {
    review.facts.bankDebit.sourceId = "sbi-shinsei-bank";
    const page = await open();
    const text = await page.locator("main").innerText();
    expect(text).toContain("SBI新生銀行 · synthetic-bank");
    expect(text).not.toContain("sbi-shinsei-bank");
    await page.close();
  });

  test("a bank source with no label is shown as stored", async () => {
    const page = await open();
    const text = await page.locator("main").innerText();
    expect(text).toContain("sony-bank · synthetic-bank");
    await page.close();
  });

  // One page load per outcome: each is its own test, so one slow load cannot
  // spend the budget of the others.
  const debitStatementRef = {
    kind: "typed-claim",
    id: "card_debit_account_statement:7",
    revision: "reader:myjcb-card-information-1.0.0",
  } as const;
  async function debitAccountText(
    debitAccount: ReturnType<typeof settlementReview>["debitAccount"],
  ): Promise<string> {
    review.debitAccount = debitAccount;
    const page = await open();
    const text = await page.locator("main").innerText();
    await page.close();
    return text;
  }

  test("the provider-stated debit account is shown as evidence and never unblocks adoption", async () => {
    review = settlementReview(true);
    review.debitAccount = {
      outcome: "supports",
      reason: null,
      policy: "card-debit-account-statement-v4",
      statementRef: debitStatementRef,
      bankSourceId: "sbi-shinsei-bank",
      bankSourceAccount: "synthetic-bank",
      visibleDigitCount: 4,
      recordedAt: "2026-09-11T00:00:00Z",
    };
    const page = await open();
    const text = await page.locator("main").innerText();
    expect(text).toContain("カード会社が示す引落口座");
    expect(text).toContain("照合した銀行口座と同じ");
    expect(text).toContain("先頭4桁が一致");
    expect(await page.getByRole("button", { name: "採用内容を確認" }).isDisabled()).toBe(true);
    await page.close();
  });

  test("a provider-stated debit account that names another account is shown as such", async () => {
    const text = await debitAccountText({
      outcome: "names_other_account",
      reason: null,
      policy: "card-debit-account-statement-v4",
      statementRef: debitStatementRef,
      bankSourceId: "sbi-shinsei-bank",
      bankSourceAccount: "synthetic-other-bank",
      visibleDigitCount: 4,
      recordedAt: "2026-09-11T00:00:00Z",
    });
    expect(text).toContain("照合した銀行口座とは別の口座 · SBI新生銀行 · synthetic-other-bank");
  });

  test("an undecided debit account statement shows its reason", async () => {
    const text = await debitAccountText({
      outcome: "not_proposed",
      reason: "ambiguous_accounts",
      policy: "card-debit-account-statement-v4",
      statementRef: debitStatementRef,
      bankSourceId: null,
      bankSourceAccount: null,
      visibleDigitCount: null,
      recordedAt: "2026-09-11T00:00:00Z",
    });
    expect(text).toContain("判定なし（預金種目と口座番号の先頭桁が一致する口座が複数あります）");
  });

  test("a candidate with no recorded debit account outcome says it is not recorded", async () => {
    const text = await debitAccountText(settlementReview().debitAccount);
    expect(text).toContain("記録なし（この候補についての判定はまだ記録されていません）");
  });

  test("an absent debit account statement shows why it is absent", async () => {
    const text = await debitAccountText({
      outcome: "absent",
      reason: "card_information_table_invalid",
      policy: "card-debit-account-statement-v4",
      statementRef: null,
      bankSourceId: null,
      bankSourceAccount: null,
      visibleDigitCount: null,
      recordedAt: null,
    });
    expect(text).toContain("記録なし（「カード情報」の表の形が想定と異なります）");
  });

  test("server impact remains separate from purchase expense and requires approve then commit", async () => {
    const page = await open();
    const text = await page.locator("main").innerText();
    expect(text).toContain("3,000 JPY");
    expect(text).toContain("追加する現金移動");
    expect(text).toContain("0 JPY");
    expect(text).toContain("候補・未適用");
    await page.getByLabel("判断の理由", { exact: true }).fill("請求原本と銀行明細の対応を確認した");
    await page.getByRole("button", { name: "採用内容を確認" }).click();
    await page.getByRole("heading", { name: "変更の確認", exact: true }).waitFor();
    expect(await page.getByRole("button", { name: "確定する", exact: true }).isDisabled()).toBe(
      true,
    );
    await page.getByRole("button", { name: "承認する", exact: true }).click();
    await page.getByRole("button", { name: "承認済み", exact: true }).waitFor();
    await page.getByRole("button", { name: "確定する", exact: true }).click();
    await page
      .getByRole("status")
      .filter({ hasText: "読み取りモデルへの反映はまだ完了" })
      .waitFor();
    expect(posted.map((row) => row.operation)).toContain("commit");
    // The candidate is read again after the commit and shows the decision;
    // the revision the commit itself wrote is not reported as a change made
    // since planning, and the plan, not simulated again (the server would
    // refuse it), reads as committed.
    const evidence = page.getByRole("region", { name: "請求・銀行原本と金額の確認", exact: true });
    await evidence.getByText("採用済み", { exact: true }).waitFor();
    await page.getByText("確定済み", { exact: true }).waitFor();
    const after = await page.locator("main").innerText();
    expect(after).not.toContain("候補の判断が計画作成後に更新されています");
    expect(after).not.toContain("この候補では計画した操作を実行できません");
    expect(after).not.toContain("古い承認は適用されません");
    expect(await page.getByRole("alert").count()).toBe(0);
    expect(posted.filter((row) => row.operation === "simulate")).toHaveLength(1);
    await page.close();
  });

  test("a commit whose answer is lost stays resendable when the candidate, read again, shows the decision it may have written", async () => {
    commitLost = true;
    const page = await open(`/confirm/${PLAN}`);
    await page.getByRole("button", { name: "承認する", exact: true }).click();
    await page.getByRole("button", { name: "承認済み", exact: true }).waitFor();
    await page.getByRole("button", { name: "確定する", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "時間をおいて再試行" }).waitFor();
    // A refocused window reads the candidate again; the commit landed, so it
    // reads accepted at a revision newer than the plan pinned.
    await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
    const evidence = page.getByRole("region", { name: "請求・銀行原本と金額の確認", exact: true });
    await evidence.getByText("採用済み", { exact: true }).waitFor();
    const lost = await page.locator("main").innerText();
    expect(lost).not.toContain("候補の判断が計画作成後に更新されています");
    expect(lost).not.toContain("この候補では計画した操作を実行できません");
    // The warnings are silent, so the screen says the outcome is unknown and
    // that the resend is the same operation.
    expect(lost).toContain("判断が保存されたかどうか分かりません");
    expect(lost).toContain("同じ操作IDで送るため二重には保存されず");
    const resend = page.getByRole("button", { name: "確定する", exact: true });
    expect(await resend.isDisabled()).toBe(false);
    await resend.click();
    await page.getByText("確定済み", { exact: true }).waitFor();
    const commits = posted.filter((row) => row.operation === "commit");
    expect(commits).toHaveLength(2);
    expect(commits[1]!.body.operationId).toBe(commits[0]!.body.operationId);
    expect(posted.filter((row) => row.operation === "simulate")).toHaveLength(1);
    await page.close();
  });

  test("a failed receipt says the decision was saved and does not report its own revision as a change since planning", async () => {
    receiptStatus = "failed";
    const page = await open(`/confirm/${PLAN}`);
    await page.getByRole("button", { name: "承認する", exact: true }).click();
    await page.getByRole("button", { name: "承認済み", exact: true }).waitFor();
    await page.getByRole("button", { name: "確定する", exact: true }).click();
    const evidence = page.getByRole("region", { name: "請求・銀行原本と金額の確認", exact: true });
    await evidence.getByText("採用済み", { exact: true }).waitFor();
    await page.getByText("操作の記録を確認してください", { exact: true }).waitFor();
    const after = await page.locator("main").innerText();
    expect(after).toContain("この計画の判断は保存されましたが、操作は失敗として記録されています");
    expect(after).not.toContain("確定済み");
    expect(after).not.toContain("候補の判断が計画作成後に更新されています");
    expect(after).not.toContain("この候補では計画した操作を実行できません");
    expect(posted.filter((row) => row.operation === "simulate")).toHaveLength(1);
    await page.close();
  });

  test("a detail revision newer than the plan blocks both approval and commit", async () => {
    detailRevision = 1;
    const page = await open(`/confirm/${PLAN}`);
    await page.getByRole("alert").filter({ hasText: "候補の判断が計画作成後に更新" }).waitFor();
    expect(await page.getByRole("button", { name: "承認する", exact: true }).isDisabled()).toBe(
      true,
    );
    expect(await page.getByRole("button", { name: "確定する", exact: true }).isDisabled()).toBe(
      true,
    );
    expect(posted.some((row) => row.operation === "approve" || row.operation === "commit")).toBe(
      false,
    );
    await page.close();
  });

  test("accepted correspondence offers withdrawal, with original evidence and history retained", async () => {
    review = {
      ...review,
      revision: 1,
      status: "accepted",
      impact: cardSettlementImpact(review.facts, "accepted"),
      history: [
        {
          revision: 1,
          status: "accepted",
          decisionRevisionId: "decision-1",
          createdAt: "2026-09-11T00:00:00Z",
        },
      ],
    };
    detailRevision = 1;
    planRevision = 1;
    const page = await open();
    // A decided candidate starts collapsed; the withdrawal form is behind its disclosure.
    await page.getByText("候補の詳細と判断", { exact: true }).click();
    expect(await page.getByRole("button", { name: "採用内容を確認" }).count()).toBe(0);
    await page.getByLabel("判断の理由", { exact: true }).fill("別の銀行明細が支払に対応していた");
    await page.getByRole("button", { name: "採用を解除する内容を確認" }).click();
    await page.getByRole("heading", { name: "変更の確認", exact: true }).waitFor();
    // As in open(): the page head renders before the plan resolves.
    await page.locator(".skeleton-bar").first().waitFor({ state: "detached" });
    expect(await page.locator("main").innerText()).toContain("現金が返却されたことにはなりません");
    expect(posted.find((row) => row.operation === "plan")?.body.kind).toBe(
      "card-settlement.withdraw",
    );
    await page.close();
  });

  test("a plan in flight holds the buttons without taking focus, and its refusal leaves focus on the pressed button", async () => {
    // The plan pins a newer revision than the one on screen: refused here.
    planRevision = 1;
    let release!: () => void;
    planGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const page = await open();
    await page.getByLabel("判断の理由", { exact: true }).fill("synthetic");
    const button = page.getByRole("button", { name: "却下内容を確認", exact: true });
    await button.focus();
    await page.keyboard.press("Enter");
    await page.waitForFunction(() =>
      [...document.querySelectorAll("button")].some(
        (element) =>
          element.textContent === "却下内容を確認" &&
          element.getAttribute("aria-disabled") === "true",
      ),
    );
    expect(await button.evaluate((element) => element === document.activeElement)).toBe(true);
    // Another press while the plan is in flight sends nothing.
    await page.keyboard.press("Enter");
    release();
    await page.getByRole("alert").filter({ hasText: "候補が更新されています" }).waitFor();
    expect(await button.getAttribute("aria-disabled")).toBeNull();
    expect(await button.evaluate((element) => element === document.activeElement)).toBe(true);
    expect(posted.filter((row) => row.operation === "plan")).toHaveLength(1);
    await page.close();
  });

  test("an unadvertised feature has no review actions", async () => {
    advertised = false;
    const page = await open();
    expect(await page.getByRole("button", { name: "採用内容を確認" }).count()).toBe(0);
    expect(posted).toHaveLength(0);
    await page.close();
  });

  test("a changed acceptance condition blocks approval even before the proposal revision changes", async () => {
    review = { ...review, acceptanceBlockers: ["allocation_already_used"] };
    const page = await open(`/confirm/${PLAN}`);
    await page
      .getByRole("alert")
      .filter({ hasText: "この候補では計画した操作を実行できません" })
      .waitFor();
    expect(await page.getByRole("button", { name: "承認する", exact: true }).isDisabled()).toBe(
      true,
    );
    expect(posted.some((row) => row.operation === "approve" || row.operation === "commit")).toBe(
      false,
    );
    await page.close();
  });
  test("long evidence references wrap and confirmation actions remain usable on narrow screens", async () => {
    review = {
      ...review,
      facts: { ...review.facts, ownershipEvidenceRefs: [`ownership-evidence-${"a".repeat(128)}`] },
    };
    const page = await open();
    await page.getByText("再確認する条件と判断の履歴", { exact: true }).click();
    expect(
      await page
        .locator(".settlement-history")
        .evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
    ).toBe(true);
    const prefix = process.env["SETTLEMENT_SCREENSHOT_PREFIX"];
    if (prefix) await page.screenshot({ path: `${prefix}-desktop.png`, fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
    ).toBe(true);
    await page.getByLabel("判断の理由", { exact: true }).fill("原本と口座の保有者を確認した");
    expect(
      await page
        .locator(".settlement-history")
        .evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
    ).toBe(true);
    if (prefix) await page.screenshot({ path: `${prefix}-mobile.png`, fullPage: true });
    await page.getByRole("button", { name: "採用内容を確認", exact: true }).click();
    await page.getByRole("heading", { name: "変更の確認", exact: true }).waitFor();
    await page.getByRole("button", { name: "承認する", exact: true }).waitFor();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
    ).toBe(true);
    const bounds = await page.getByRole("button", { name: "確定する", exact: true }).boundingBox();
    expect(bounds !== null && bounds.x >= 0 && bounds.x + bounds.width <= 390).toBe(true);
    if (prefix) await page.screenshot({ path: `${prefix}-confirm-mobile.png`, fullPage: true });
    await page.close();
  });
  test("terminal candidates have no mutable action and review fits a narrow screen", async () => {
    review = {
      ...review,
      status: "rejected",
      revision: 1,
      impact: cardSettlementImpact(review.facts, "rejected"),
    };
    const page = await open();
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.getByLabel("判断の理由", { exact: true }).count()).toBe(0);
    expect(await page.getByRole("button", { name: "採用内容を確認" }).count()).toBe(0);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
    ).toBe(true);
    await page.close();
  });
  test("the list links each candidate to its own page", async () => {
    const page = await open();
    expect(
      await page
        .getByRole("link", { name: "同じ請求・出金の他の候補を確認", exact: true })
        .getAttribute("href"),
    ).toBe(`/reconciliation/${review.proposalId}`);
    // The list itself reads no competitors.
    expect(relatedReads).toHaveLength(0);
    await page.close();
  });

  test("a wrong acceptance is corrected from its page: withdrawn there, the competitor opened from it", async () => {
    review = {
      ...review,
      revision: 1,
      status: "accepted",
      impact: cardSettlementImpact(review.facts, "accepted"),
      history: [
        {
          revision: 1,
          status: "accepted",
          decisionRevisionId: "decision-1",
          createdAt: "2026-09-11T00:00:00Z",
        },
      ],
    };
    detailRevision = 1;
    planRevision = 1;
    const other = settlementReview();
    other.proposalId = "cs-other-debit";
    other.facts.bankDebit.sourceAccount = "synthetic-bank-other";
    other.acceptanceBlockers = ["allocation_already_used"];
    related = [other];
    const page = await open(`/reconciliation/${review.proposalId}`);
    await page.getByRole("list", { name: "他の候補" }).waitFor();
    expect(relatedReads.map((params) => params.toString())).toEqual([
      `relatedTo=${review.proposalId}`,
    ]);
    const competitors = page.getByRole("list", { name: "他の候補" });
    const text = await competitors.innerText();
    expect(text).toContain("確認待ち");
    expect(text).toContain("synthetic-bank-other");
    expect(text).toContain("同じ請求・出金を別の決済へ配賦済みの場合は採用不可");
    expect(await competitors.getByRole("link").first().getAttribute("href")).toBe(
      "/reconciliation/cs-other-debit",
    );
    // The candidate's own review starts open, with its withdrawal and history.
    expect(await page.locator("main").innerText()).toContain(
      "解除しても、この判断と原本は履歴に残ります",
    );
    expect(
      await page
        .getByRole("link", { name: "照合候補の一覧に戻る", exact: true })
        .getAttribute("href"),
    ).toBe("/reconciliation");
    await page.getByLabel("判断の理由", { exact: true }).fill("別の銀行明細が支払に対応していた");
    await page.getByRole("button", { name: "採用を解除する内容を確認" }).click();
    await page.getByRole("heading", { name: "変更の確認", exact: true }).waitFor();
    await page.locator(".skeleton-bar").first().waitFor({ state: "detached" });
    expect(posted.find((row) => row.operation === "plan")?.body).toMatchObject({
      kind: "card-settlement.withdraw",
      payload: { proposalId: review.proposalId },
    });
    // The confirmation returns to the candidate's page, not the list.
    expect(
      await page.getByRole("link", { name: "照合候補に戻る", exact: true }).getAttribute("href"),
    ).toBe(`/reconciliation/${review.proposalId}`);
    expect(posted.some((row) => row.operation === "approve" || row.operation === "commit")).toBe(
      false,
    );
    await page.close();
  });

  test("a candidate with no competitor says so, and fits a narrow screen", async () => {
    const page = await open(`/reconciliation/${review.proposalId}`);
    await page.getByText("同じ請求・出金を対象とする他の候補はありません。").waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
    ).toBe(true);
    await page.close();
  });

  test("the review and its confirmation pass the accessibility audit", async () => {
    const page = await open();
    expect(await auditView(page)).toEqual([]);
    await page.getByLabel("判断の理由", { exact: true }).fill("同一保有者の根拠がないため");
    await page.getByRole("button", { name: "却下内容を確認" }).click();
    await page.getByRole("heading", { name: "変更の確認", exact: true }).waitFor();
    await page.locator(".skeleton-bar").first().waitFor({ state: "detached" });
    expect(await auditView(page)).toEqual([]);
    await page.close();
  }, 60_000);
  test("one statement's earlier candidates are collapsed under the one to review and stay reachable", async () => {
    const stale = (n: number) => ({
      ...settlementReview(),
      proposalId: `card-settlement-stale-${n}`,
      createdAt: `2026-09-0${n}T00:00:00Z`,
      acceptanceBlockers: ["statement_changed"],
    });
    older = [stale(2), stale(1)];
    const page = await open();
    // One statement, so one candidate is open for a decision.
    expect(await page.getByRole("button", { name: "採用内容を確認" }).count()).toBe(1);
    const summary = page.getByText("この請求のほかの候補（2 件）", {
      exact: true,
    });
    await summary.waitFor();
    expect(await page.locator(".settlement-older > section").first().isVisible()).toBe(false);
    await summary.click();
    expect(await page.locator(".settlement-older > section").count()).toBe(1);
    await page.getByRole("button", { name: "この請求の候補をすべて表示（3 件）" }).click();
    // The pager names its statement, and so does its spoken count.
    const pager = page.getByRole("navigation", {
      name: "請求 1 件目（MyJCB · synthetic-card · 2026-09）の候補のページ",
      exact: true,
    });
    expect(await pager.getByRole("status").textContent()).toBe(
      "請求 1 件目（MyJCB · synthetic-card · 2026-09）の候補：1–3 件目 / 3 件",
    );
    // The full list adds the one the group did not carry, and repeats none.
    expect(await page.locator(".settlement-older section.panel").count()).toBe(2);
    expect(await page.getByRole("button", { name: "採用内容を確認" }).count()).toBe(3);
    expect(await auditView(page)).toEqual([]);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
    ).toBe(true);
    await page.close();
  });

  // One page per case: each opens and renders the whole page once.
  const withOlderCandidates = (search: typeof leadSearch) => {
    const stale = (n: number) => ({
      ...settlementReview(),
      proposalId: `card-settlement-stale-${n}`,
      createdAt: `2026-09-0${n}T00:00:00Z`,
      acceptanceBlockers: ["statement_changed"],
    });
    review = { ...review, acceptanceBlockers: ["bank_debit_changed"] };
    older = [stale(2), stale(1)];
    leadSearch = search;
  };

  test("a lead search the server stopped at its limit is said, and the full list stays one click away", async () => {
    withOlderCandidates("truncated");
    const page = await open();
    const note = page.getByRole("note").filter({ hasText: "この請求の古い候補" });
    await note.waitFor();
    expect(await note.textContent()).toContain("新しい順に 200 件まで確かめました");
    expect(await note.textContent()).toContain("採用できる候補がないとは限りません");
    // It names where the full list is: under the collapsed other candidates.
    expect(await note.textContent()).toContain(
      "「この請求のほかの候補」を開き、「この請求の候補をすべて表示」",
    );
    expect(await auditView(page)).toEqual([]);
    await page.close();
  });

  test("a lead search that found no candidate ready says nothing of a limit", async () => {
    withOlderCandidates("none_ready");
    const searched = await open();
    await searched.getByText("この請求のほかの候補（2 件）", { exact: true }).waitFor();
    expect(await searched.getByRole("note").filter({ hasText: "この請求の古い候補" }).count()).toBe(
      0,
    );
    await searched.close();
  });

  const BOUND = "一度に先頭から読める件数の上限に達したため";

  test("the last page of each list ends where every page ends: nothing is said of the row budget", async () => {
    const ended = await open();
    await ended.getByRole("navigation", { name: "照合候補のページ" }).waitFor();
    await ended.getByRole("navigation", { name: "照合候補のない請求のページ" }).waitFor();
    expect(await ended.getByRole("note").filter({ hasText: BOUND }).count()).toBe(0);
    await ended.close();
  });

  test("a list cut at the reader's row budget says so, never that nothing follows", async () => {
    // Rows follow that the server may not page to: the pager stops, and says why.
    statementsEnd = "budget_exceeded";
    unmatchedPage = { ...unmatched, nextPage: "budget_exceeded" };
    const page = await open();
    const statements = page.getByRole("note").filter({ hasText: "照合候補の請求はこの先にも" });
    await statements.waitFor();
    expect(await statements.innerText()).toContain(BOUND);
    expect(await statements.innerText()).toContain("続きがないという意味ではありません。");
    expect(
      await page
        .getByRole("navigation", { name: "照合候補のページ" })
        .getByRole("button", { name: "次の請求" })
        .isDisabled(),
    ).toBe(true);
    const section = page.getByRole("region", { name: "照合候補のない請求" });
    const unmatchedNote = section
      .getByRole("note")
      .filter({ hasText: "照合候補のない請求はこの先にも" });
    await unmatchedNote.waitFor();
    expect(await unmatchedNote.innerText()).toContain(BOUND);
    expect(await section.getByRole("button", { name: "次の請求" }).isDisabled()).toBe(true);
    expect(await auditView(page)).toEqual([]);
    await page.close();
  });

  test("two statements' full candidate lists are paged under their own names", async () => {
    const stale = (n: number) => ({
      ...settlementReview(),
      proposalId: `card-settlement-stale-${n}`,
      createdAt: `2026-09-0${n}T00:00:00Z`,
      acceptanceBlockers: ["statement_changed"],
    });
    older = [stale(2), stale(1)];
    // Another statement of the same card, account and month: the importer-era
    // and collector-era captures of one month are two statements
    // (docs/card-settlements.md). Every value is invented.
    const recaptured = (n: number) => ({
      ...settlementReview(),
      proposalId: `card-settlement-recaptured-${n}`,
      createdAt: `2026-09-2${n}T00:00:00Z`,
      acceptanceBlockers: n === 3 ? [] : ["statement_changed"],
    });
    second = [recaptured(3), recaptured(2), recaptured(1)];
    const page = await open();
    for (const summary of await page.locator(".settlement-older > summary").all())
      await summary.click();
    // Each click replaces its button with the list, so take the first twice.
    const show = page.getByRole("button", { name: "この請求の候補をすべて表示（3 件）" });
    await show.first().click();
    await page.locator(".settlement-older nav").first().waitFor();
    await show.first().click();
    await page.locator(".settlement-older nav").nth(1).waitFor();
    const pagers = await page
      .locator(".settlement-older nav")
      .evaluateAll((navs) => navs.map((nav) => nav.getAttribute("aria-label")));
    // Each statement's pager says which statement it pages, by its place in
    // the list where card, account and month are the same.
    expect(pagers).toEqual([
      "請求 1 件目（MyJCB · synthetic-card · 2026-09）の候補のページ",
      "請求 2 件目（MyJCB · synthetic-card · 2026-09）の候補のページ",
    ]);
    expect(await auditView(page)).toEqual([]);
    await page.close();
  }, 60_000);

  /** Answers every plan with the refusal the server gives, as `fail` in the Processor does. */
  async function refusePlans(page: Page, status: number, error: string): Promise<void> {
    await page.route("**/api/command/v1/plan", (route) =>
      route.fulfill({
        status,
        json: { error, refs: [`card-settlement:${review.proposalId}`] },
      }),
    );
  }

  /** The next answer to a read of the candidate list or of one candidate. */
  function nextRead(page: Page, view: "statements" | "detail") {
    return page.waitForResponse((response) => {
      const url = new URL(response.url());
      return view === "statements"
        ? url.pathname === "/api/v2/reconciliation/card-settlements/statements"
        : url.pathname === "/api/v2/reconciliation/card-settlements" &&
            url.searchParams.has("proposalId");
    });
  }

  test("a plan refused as stale reads the list again, and a candidate accepted meanwhile shows its refusal at the top", async () => {
    const page = await open();
    // After the list was shown, the candidate was accepted elsewhere: the
    // server refuses to plan its acceptance (`stale_context`, not proposed).
    review = { ...review, status: "accepted", revision: 1 };
    await refusePlans(page, 409, "stale_context");
    await page.getByLabel("判断の理由", { exact: true }).fill("synthetic");
    const reread = nextRead(page, "statements");
    await page.getByRole("button", { name: "採用内容を確認", exact: true }).click();
    await reread;
    // The card reads accepted, collapsed as an accepted candidate starts; its
    // own refusal is hidden with it, so the page shows it and moves focus there.
    const notice = page.getByRole("alert").filter({ hasText: "読み直した表示には" });
    await notice.waitFor();
    expect(await notice.innerText()).toContain("対象が変更されました");
    expect(await notice.evaluate((element) => element === document.activeElement)).toBe(true);
    expect(await page.locator(".settlement-head .badge").first().innerText()).toBe("採用済み");
    expect(await page.getByRole("button", { name: "採用内容を確認" }).count()).toBe(0);
    expect(new URL(page.url()).pathname).toBe("/reconciliation");
    await page.close();
  });

  test("on a candidate's own page, a stale refusal reads it again and keeps the refusal on the card", async () => {
    const page = await open(`/reconciliation/${review.proposalId}`);
    review = { ...review, status: "accepted", revision: 1 };
    detailRevision = 1;
    await refusePlans(page, 409, "stale_context");
    await page.getByLabel("判断の理由", { exact: true }).fill("synthetic");
    const reread = nextRead(page, "detail");
    await page.getByRole("button", { name: "採用内容を確認", exact: true }).click();
    await reread;
    // The accepted candidate offers its withdrawal instead; the pressed
    // button is gone, so focus moves to the refusal beside it.
    await page.getByRole("button", { name: "採用を解除する内容を確認", exact: true }).waitFor();
    const alert = page.locator(".settlement-decision").getByRole("alert");
    await page.waitForFunction(
      () => !!document.activeElement?.closest(".settlement-decision [role=alert]"),
    );
    expect(await alert.innerText()).toContain("対象が変更されました");
    expect(await page.getByRole("alert").count()).toBe(1);
    await page.close();
  });

  test("a candidate that is gone is read again on its own page", async () => {
    const page = await open(`/reconciliation/${review.proposalId}`);
    await refusePlans(page, 400, "target_missing");
    await page.getByLabel("判断の理由", { exact: true }).fill("synthetic");
    const reread = nextRead(page, "detail");
    await page.getByRole("button", { name: "却下内容を確認", exact: true }).click();
    await reread;
    await page
      .getByRole("alert")
      .filter({ hasText: "対象の記録が見つかりません" })
      .first()
      .waitFor();
    expect(posted.filter((row) => row.operation === "plan")).toEqual([]);
    await page.close();
  });

  test("a plan pinned to a newer revision than shown reads the list again", async () => {
    planRevision = 1;
    const page = await open();
    await page.getByLabel("判断の理由", { exact: true }).fill("synthetic");
    const reread = nextRead(page, "statements");
    await page.getByRole("button", { name: "却下内容を確認", exact: true }).click();
    await reread;
    await page.getByRole("alert").filter({ hasText: "候補が更新されています" }).waitFor();
    expect(new URL(page.url()).pathname).toBe("/reconciliation");
    await page.close();
  });

  test("a refusal that is not about the candidate changing reads nothing again", async () => {
    const page = await open();
    const lists: string[] = [];
    page.on("request", (request) => {
      if (new URL(request.url()).pathname.startsWith("/api/v2/reconciliation/card-settlements"))
        lists.push(request.url());
    });
    // As the planner answers an acceptance whose facts are not eligible
    // (`needs_scope_resolution` answers accept and withdraw, never reject).
    await refusePlans(page, 400, "needs_scope_resolution");
    await page.getByLabel("判断の理由", { exact: true }).fill("synthetic");
    await page.getByRole("button", { name: "採用内容を確認", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "口座や保有者の対応が未解決です" }).waitFor();
    // A read again would have been sent before the refusal was shown.
    expect(lists).toEqual([]);
    await page.close();
  });
});
