import { afterEach, expect, mock, setSystemTime, test } from "bun:test";
import { readFileSync } from "node:fs";
import { usageCheckAnswers } from "../../../packages/collection/src/index";
import { gainFixture, incomeFixture } from "../../../packages/parsers/test/fixtures/sbi-income.ts";
import { collectMainSiteArtifacts } from "../src/main-site";
import { sbiRunPlan, type SbiSharedRun } from "../src/shared-run";
import type { Artifact } from "../src/types";
import { sbiUsageChecks } from "../src/usage-checks";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  setSystemTime();
});

const CHECKS = [
  "bond",
  "foreign-mmf",
  "fund",
  "margin-position",
  "other-foreign-cash",
  "other-holding",
  "other-income",
  "other-realised-gain",
  "other-yen-cash",
  "product-account-transfer",
];
type Json = Record<string, unknown>;
const source = (dataset: string, body: unknown): Artifact => ({
  dataset,
  role: "provider_response",
  mediaType: "application/json",
  body: null,
  bytes: new TextEncoder().encode(JSON.stringify(body)),
});
const GENERAL_DEPOSIT = {
  category: "DOMESTIC_DEPOSIT",
  categoryDetail: "DEPOSIT_GENERAL",
  assetsErrorType: null,
};
const assets = (...categories: string[]): Artifact => ({
  dataset: "account-assets-current",
  mediaType: "application/json",
  body: {
    summary: { assetsErrorType: null },
    summaryDetails: categories.map((category) => ({ category, assetsErrorType: null })),
    summaryDetailItems: [GENERAL_DEPOSIT],
  },
});
const changed = (artifact: Artifact, change: Json): Artifact => ({
  ...artifact,
  body: { ...(artifact.body as Json), ...change },
});
const yenPage = (kinds: string[], page: Json = {}) =>
  source("yen-detail-history-page-source", {
    depositRecordList: kinds.map((detailKbn) => ({ detailKbn })),
    totalCount: kinds.length,
    totalTransDepositCount: "0",
    totalTransPaymentCount: "0",
    ...page,
  });
/** The statement itself, stored only when the collector accepted its pages. */
const statement = (dataset: string): Artifact => ({
  dataset,
  mediaType: "application/json",
  body: {},
});
const foreignPage = (codes: string[], totalCount = codes.length) => ({
  items: codes.map((cometCurrencyCode) => ({ cometCurrencyCode })),
  pageCount: 1,
  totalCount,
  businessErrorMessage: null as string | null,
});
const income = (categories: string[], countTotal = categories.length) =>
  source("income-payments-summary-source", {
    dividendsSummaries: categories.map((category) => ({ category, count: 1 })),
    countTotal,
  });
const gains = (categories: string[], change: Json = {}) =>
  source("realised-gains-all-summary-source", {
    profitLossSummary: { assetsErrorType: null, total: categories.length, ...change },
    profitLossSummaryDetails: categories.map((assetsBalanceCategory) => ({
      assetsErrorType: null,
      assetsBalanceCategory,
      total: 1,
    })),
  });

/** What the collector stores, and nothing else. */
const today = () => ({
  assets: assets(
    "DOMESTIC_STOCK_SPOT",
    "FOREIGN_STOCK_US",
    "DOMESTIC_DEPOSIT",
    "FOREIGN_DEPOSIT",
    "SBI_HYBRID_DEPOSIT",
  ),
  yen: [yenPage(["その他", "利金・配当金", "金融機関への出金", "金融機関からの入金"])],
  usd: [source("foreign-cash-history-page-source", foreignPage(["011", "011"]))],
  statements: [statement("yen-detail-history"), statement("foreign-cash-history")],
  income: income(["DOMESTIC_STOCK_SPOT", "FOREIGN_STOCK_US"]),
  gains: gains(["DOMESTIC_STOCK_SPOT"]),
  everyForeignCurrency: foreignPage(["011", "011"]) as unknown,
});
/** The checks that are not unused, by name. */
function others(change: Partial<ReturnType<typeof today>>): Record<string, string> {
  const run = { ...today(), ...change };
  const reports = sbiUsageChecks({
    artifacts: [run.assets, ...run.yen, ...run.usd, ...run.statements, run.income, run.gains],
    everyForeignCurrency: run.everyForeignCurrency,
  });
  const answers = usageCheckAnswers({ reports });
  expect(answers.map((entry) => entry.check).sort()).toEqual(CHECKS);
  return Object.fromEntries(
    answers
      .filter((entry) => entry.result !== "unused")
      .map((entry) => [entry.check, entry.result]),
  );
}

test("what the collector stores reads as unused", () => {
  expect(others({})).toEqual({});
  expect(others({ income: income([]), gains: gains([]) })).toEqual({});
});

test("each product My資産 names is its own check, and an unknown one is noticed", () => {
  for (const [category, check] of [
    ["FUND", "fund"],
    ["FOREIGN_MMF", "foreign-mmf"],
    ["DOMESTIC_BOND", "bond"],
    ["FOREIGN_BOND", "bond"],
    ["DOMESTIC_STOCK_MARGIN", "margin-position"],
    ["SBI_WRAP", "other-holding"],
    ["FOREIGN_STOCK_SYNTHETIC", "other-holding"],
  ])
    expect(others({ assets: assets("DOMESTIC_STOCK_SPOT", category!) })).toEqual({
      [check!]: "in_use",
    });
});

test("a category in the detail items is noticed too", () => {
  const today = assets("DOMESTIC_STOCK_SPOT");
  for (const change of [{ category: "SYNTHETIC_NEW" }, { categoryDetail: "DEPOSIT_CHILD_NISA" }])
    expect(
      others({
        assets: changed(today, { summaryDetailItems: [{ ...GENERAL_DEPOSIT, ...change }] }),
      }),
    ).toEqual({ "other-holding": "in_use" });
});

test("a holdings answer that is not whole is unreadable, and still shows a new product", () => {
  const unreadable = Object.fromEntries(
    ["bond", "foreign-mmf", "fund", "margin-position", "other-holding"].map((check) => [
      check,
      "unreadable",
    ]),
  );
  const today = assets("DOMESTIC_STOCK_SPOT");
  const row = { category: "DOMESTIC_STOCK_SPOT", assetsErrorType: null };
  for (const change of [
    { summary: undefined },
    { summary: { assetsErrorType: "SYNTHETIC" } },
    { summaryDetails: undefined },
    { summaryDetails: [] },
    { summaryDetails: [row, { assetsErrorType: null }] },
    { summaryDetails: [{ ...row, assetsErrorType: 1 }] },
    { summaryDetailItems: [{ ...GENERAL_DEPOSIT, categoryDetail: undefined }] },
    { summaryDetailItems: undefined },
    { summaryDetailItems: null },
  ])
    expect(others({ assets: changed(today, change) })).toEqual(unreadable);
  expect(others({ assets: { ...today, body: null } })).toEqual(unreadable);
  expect(
    others({ assets: changed(assets("FUND"), { summary: { assetsErrorType: "SYNTHETIC" } }) }),
  ).toEqual({ ...unreadable, fund: "in_use" });
});

test("a transfer to or from a product account is noticed in either direction", () => {
  for (const key of ["totalTransDepositCount", "totalTransPaymentCount"]) {
    expect(others({ yen: [yenPage(["その他"], { [key]: "1" })] })).toEqual({
      "product-account-transfer": "in_use",
    });
    expect(others({ yen: [yenPage(["その他"], { [key]: null })] })).toEqual({
      "product-account-transfer": "unreadable",
    });
  }
});

test("a new kind of yen movement is noticed on any page, and a missing page is unreadable", () => {
  const first = yenPage(["その他"]);
  const redemption = yenPage(["償還金"]);
  for (const yen of [[first, redemption], [redemption]])
    expect(others({ yen })).toEqual({ "other-yen-cash": "in_use" });
  expect(others({ yen: [] })).toEqual({
    "other-yen-cash": "unreadable",
    "product-account-transfer": "unreadable",
  });
});

test("a statement the collector refused shows a use and no absence", () => {
  const statements = [statement("foreign-cash-history")];
  expect(others({ statements })).toEqual({
    "other-yen-cash": "unreadable",
    "product-account-transfer": "unreadable",
  });
  expect(
    others({ statements, yen: [yenPage(["償還金"], { totalTransDepositCount: "1" })] }),
  ).toEqual({ "other-yen-cash": "in_use", "product-account-transfer": "in_use" });
  const yenOnly = [statement("yen-detail-history")];
  expect(others({ statements: yenOnly })).toEqual({ "other-foreign-cash": "unreadable" });
  // The other currency is on a page the check does not read: the totals show it.
  const eleven = { ...foreignPage(Array(10).fill("011"), 11), pageCount: 2 };
  expect(others({ statements: yenOnly, everyForeignCurrency: eleven })).toEqual({
    "other-foreign-cash": "in_use",
  });
});

test("a foreign currency other than USD is noticed", () => {
  // The second has its other currency on a later page.
  const eleven = { ...foreignPage(Array(10).fill("011"), 11), pageCount: 2 };
  for (const page of [foreignPage(["012", "011"], 3), eleven])
    expect(others({ everyForeignCurrency: page })).toEqual({ "other-foreign-cash": "in_use" });
  // Should the provider ever answer the USD request with every currency.
  const mixed = foreignPage(["011", "012"]);
  expect(
    others({
      usd: [source("foreign-cash-history-page-source", mixed)],
      statements: [statement("yen-detail-history")],
    }),
  ).toEqual({ "other-foreign-cash": "in_use" });
  const refused = { ...foreignPage(["011", "011"]), businessErrorMessage: "synthetic" };
  const cut = foreignPage(["011"], 2);
  for (const answer of [refused, cut, foreignPage(["011"]), {}, undefined, "<html></html>"])
    expect(others({ everyForeignCurrency: answer })).toEqual({
      "other-foreign-cash": "unreadable",
    });
});

test("a new category of income or gain is noticed", () => {
  expect(others({ income: income(["DOMESTIC_STOCK_SPOT", "FUND"]) })).toEqual({
    "other-income": "in_use",
  });
  expect(others({ gains: gains(["DOMESTIC_STOCK_SPOT", "FOREIGN_STOCK_US"]) })).toEqual({
    "other-realised-gain": "in_use",
  });
});

test("income or gains that do not add up to their total are unreadable", () => {
  expect(others({ income: income(["DOMESTIC_STOCK_SPOT"], 2) })).toEqual({
    "other-income": "unreadable",
  });
  for (const change of [{ total: 2 }, { assetsErrorType: 1 }])
    expect(others({ gains: gains(["DOMESTIC_STOCK_SPOT"], change) })).toEqual({
      "other-realised-gain": "unreadable",
    });
});

const run = (change: Partial<SbiSharedRun>): SbiSharedRun => ({
  runId: "usage-synthetic",
  producerVersion: "synthetic-v1",
  attemptId: "synthetic-attempt",
  startedAt: "2099-12-31T00:00:00Z",
  completedAt: "2099-12-31T00:01:00Z",
  status: "failed",
  scope: "all",
  artifacts: [],
  failures: [{ scope: "domestic", code: "authentication_required" }],
  ...change,
});

test("a failed run says it could not tell, and only the domestic terminal answers", async () => {
  const failed = await sbiRunPlan(run({}));
  const answers = usageCheckAnswers({ reports: failed.run.reports! });
  expect(answers.map((entry) => entry.check).sort()).toEqual(CHECKS);
  expect(new Set(answers.map((entry) => entry.result))).toEqual(new Set(["unreadable"]));
  expect((await sbiRunPlan(run({ scope: "foreign" }))).run.reports).toEqual([]);
  expect((await sbiRunPlan(run({ mailboxUnits: [] }))).run.reports).toEqual([]);
});

const fixture = (name: string): unknown =>
  JSON.parse(
    readFileSync(
      new URL(
        `../../../tests/fixtures/observation-pipeline/sbi-parser-boundaries/${name}.json`,
        import.meta.url,
      ),
      "utf8",
    ),
  );
/** The shared fixture under the category codes the provider really uses. */
const assetsAnswer = () => ({
  ...(fixture("account-assets-current") as Json),
  summaryDetails: ((fixture("account-assets-current") as Json)["summaryDetails"] as Json[]).map(
    (row, index) => ({
      ...row,
      category: ["DOMESTIC_STOCK_SPOT", "FOREIGN_DEPOSIT"][index],
    }),
  ),
  summaryDetailItems: [GENERAL_DEPOSIT],
});
const usdStatement = () => (fixture("foreign-cash-history") as { pages: Json[] }).pages[0]!;
const yenStatement = {
  depositRecordList: [
    {
      did: 1,
      detailKbn: "その他",
      dispAbstract: "synthetic",
      payAmount: "100",
      payDepDate: "2099/12/01",
      payDepKbn: "入金",
    },
  ],
  detailsConditions: ["入金：すべて", "出金：すべて"],
  exceededMaxCount: false,
  isExceededMaxCount: false,
  pageCount: 1,
  pageNumber: 1,
  pageSize: 10,
  totalCount: 1,
  totalDepositAmount: "100",
  totalDepositCount: "1",
  totalPaymentAmount: "0",
  totalPaymentCount: "0",
  totalTransDepositAmount: "0",
  totalTransDepositCount: "0",
  totalTransPaymentAmount: "0",
  totalTransPaymentCount: "0",
};

/** Answers the sign-in, My資産 and the member site's two statements. */
function memberSite(statement: (url: URL) => Response): string[] {
  const header = Buffer.alloc(70, " ");
  header.write("F1132", 34);
  header.write("000000", 45);
  const requested: string[] = [];
  let signIns = 0;
  globalThis.fetch = mock(async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin === "https://mts.invalid")
      return new Response(Buffer.concat([header, Buffer.from("SYNTHETIC_LINK")]));
    if (url.href === "https://main.invalid/switch")
      return new Response(null, { status: 302, headers: { location: "https://site.invalid/sso" } });
    if (url.href === "https://site.invalid/sso")
      return new Response(null, { status: 302, headers: { location: "/account/assets" } });
    if (url.href === "https://site.invalid/account/assets") return new Response("<html></html>");
    if (url.href === "https://site.invalid/classic") return new Response("<html></html>");
    if (url.pathname === "/account/api/assets/valuations/current")
      return Response.json(assetsAnswer());
    if (url.pathname === "/account/api/assets/dividends/category/summary")
      return Response.json(incomeFixture().summary);
    if (url.pathname === "/account/api/assets/dividends")
      return Response.json(incomeFixture().rows);
    if (url.pathname === "/account/api/assets/profit-loss/summary")
      return Response.json(gainFixture().summary);
    if (url.pathname === "/account/api/assets/profit-loss")
      return Response.json(gainFixture().rows);
    if (url.pathname === "/ETGate/" && url.searchParams.has("path"))
      return new Response('<meta name="_csrf" content="synthetic">');
    if (url.pathname === "/ETGate/" && !url.searchParams.has("path")) {
      signIns += 1;
      return signIns === 1
        ? new Response('<form action="/switch"><input name="synthetic" value="fixture"></form>')
        : new Response(null, {
            status: 302,
            headers: { location: "https://site.invalid/classic" },
          });
    }
    if (url.pathname === "/banking/api/yen/detail/query") return Response.json(yenStatement);
    if (url.pathname === "/banking/api/fc/detail-history/search") {
      requested.push(url.searchParams.get("currencyCode")!);
      return statement(url);
    }
    return new Response(null, { status: 503 });
  }) as unknown as typeof fetch;
  return requested;
}
async function collectForeign(statement: (url: URL) => Response) {
  const requested = memberSite(statement);
  const errors: string[] = [];
  const pages: unknown[] = [];
  const artifacts = await collectMainSiteArtifacts({
    session: {
      sessionId: "synthetic",
      branchCode: "001",
      accountNumber: "1234567",
      accountHash: "synthetic",
      mtsBaseUrl: "https://mts.invalid",
    },
    mainSiteBaseUrl: "https://main.invalid",
    from: "2026-01-01",
    to: "2026-01-01",
    onAssetHistoryError: () => {},
    onIncomeHistoryError: () => {},
    onHistoryError: () => {},
    onCashHistoryError: (error, kind) => errors.push(`${kind} ${error.code}`),
    onEveryForeignCurrency: (page) => pages.push(page),
    deferMailbox: () => {},
  });
  return { requested, errors, pages, artifacts };
}

test("the responses a run really stores answer every check, with one request more", async () => {
  setSystemTime(new Date("2099-12-31T00:00:00Z"));
  const result = await collectForeign(() => Response.json(usdStatement()));
  expect(result.errors).toEqual([]);
  expect(result.requested).toEqual(["011", ""]);
  // The extra answer is evidence for nothing but the check, so it is not stored.
  expect(result.pages).toEqual([usdStatement()]);
  expect(
    result.artifacts.filter((entry) => entry.dataset === "foreign-cash-history-page-source"),
  ).toHaveLength(1);
  const notUnused = async (artifacts: Artifact[]) => {
    const everyForeignCurrency = result.pages[0];
    const plan = await sbiRunPlan(
      run({ status: "success", failures: [], artifacts, everyForeignCurrency }),
    );
    return usageCheckAnswers({ reports: plan.run.reports! })
      .filter((entry) => entry.result !== "unused")
      .map((entry) => entry.check)
      .sort();
  };
  expect(await notUnused(result.artifacts)).toEqual([]);
  // A page of the yen statement alone, as a refused chain leaves it.
  expect(
    await notUnused(result.artifacts.filter((entry) => entry.dataset !== "yen-detail-history")),
  ).toEqual(["other-yen-cash", "product-account-transfer"]);
});

test("a refused extra request changes nothing about the USD statement", async () => {
  setSystemTime(new Date("2099-12-31T00:00:00Z"));
  const result = await collectForeign((url) =>
    url.searchParams.get("currencyCode") === ""
      ? new Response(null, { status: 500 })
      : Response.json(usdStatement()),
  );
  expect(result.requested).toEqual(["011", ""]);
  expect(result.pages).toEqual([]);
  expect(result.errors).toEqual([]);
  expect(result.artifacts.map((entry) => entry.dataset)).toContain("foreign-cash-history");
});
