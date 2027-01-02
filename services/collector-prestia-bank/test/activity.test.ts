import { describe, expect, spyOn, test } from "bun:test";
import {
  collectPrestiaBank,
  prestiaJstDate,
  safePrestiaActivityError,
  safePrestiaStatementError,
  PrestiaBankError,
} from "../src/client";
import {
  PrestiaStatementError,
  readStatementRows,
  statementPlan,
  type PrestiaStatementErrorCode,
} from "../src/statements";
import { prestiaBankRunPlan } from "../src/storage";
import {
  parsePrestiaBankActivityDocument,
  PrestiaActivityError,
} from "../../../packages/parsers/src/parsers/prestia-bank-activity";
import {
  activityRows,
  prestiaActivityPage,
  prestiaBalanceWithLinks,
  prestiaHiddenForm,
} from "../../../packages/parsers/test/prestia-bank-activity-fixture";

// A synthetic PRESTIA Mobile: single-use form tokens, the observed routes and
// the observed page shapes. Every value is synthetic.
const NOW = Date.parse("2040-01-23T06:00:00.000Z"); // 15:00 JST
const TODAY = prestiaJstDate(NOW);
const FROM = prestiaJstDate(NOW, -179);
const credentials = { userId: "syntheticuser12", password: "Synthetic#password" };

interface Account {
  number: string;
  currency: string;
  label: string;
  rows: string[][];
}
const ACCOUNTS: Record<string, Account> = {
  "yenSaving-0": {
    number: "3141592",
    currency: "JPY",
    label: "合成円普通預金 3141592",
    rows: activityRows("JPY", 45, TODAY),
  },
  "yenSaving-1": {
    number: "24682468",
    currency: "JPY",
    label: "合成円普通預金 24682468 JPY",
    rows: [],
  },
  "foreignCurrencySaving-0": {
    number: "24682468",
    currency: "EUR",
    label: "合成外貨普通預金 24682468 EUR",
    rows: activityRows("EUR", 160, TODAY),
  },
  "foreignCurrencySaving-1": {
    number: "13571357",
    currency: "CHF",
    label: "合成外貨普通預金 13571357 CHF",
    rows: [
      ["2040/01/05", "合成手数料 / SYNTHETIC", "1.00 CHF", "", "-"],
      ["2040/01/05", "合成手数料 / SYNTHETIC", "1.00 CHF", "", "-"],
      ["2039/12/01", "合成入金 / SYNTHETIC", "", "100.50 CHF", "1 CHF につき 180.10 JPY"],
    ],
  },
  "foreignCurrencySaving-2": {
    number: "86428642",
    currency: "KWD",
    label: "合成外貨普通預金 86428642 KWD",
    rows: [["2040/01/02", "合成入金 / SYNTHETIC", "", "1.250 KWD", "-"]],
  },
};

// Statements: one per month from 2034/01 to 2039/12; the year choices are the
// current year and the six before it.
const STATEMENT_YEARS = [2040, 2039, 2038, 2037, 2036, 2035, 2034];
const STATEMENT_MONTHS = STATEMENT_YEARS.flatMap((year) =>
  Array.from({ length: 12 }, (_, i) => `${year}/${String(12 - i).padStart(2, "0")}`),
).filter((month) => month <= "2039/12");
const statementPdf = (month: string) =>
  new TextEncoder().encode(`%PDF-1.4\n% synthetic statement ${month}\n%%EOF\n`);
function statementPage(form: string, months: readonly string[]): string {
  const rows = months
    .map(
      (month, i) =>
        `<tr><td>${month}</td><td><a href="javascript:doTransaction('/accountinfo/ACESLSTnext2','${i}','ACESLST','_blank');">閲覧する</a></td></tr>`,
    )
    .join("");
  const years = STATEMENT_YEARS.map((y) => `<option value="${y}">${y}</option>`).join("");
  return (
    `<div id="errorMsgArea"></div><form name="ACESLST" action="/ib/accountinfo/ACESLSTnext1.prst">${form}` +
    `<select name="selectOutputYear"><option value=""></option>${years}</select>` +
    `<select name="selectOutputMonth"><option value=""></option><option value="13">すべて</option></select></form>` +
    `<table class="mc_table-normal__1"><thead><tr><th>発行年月</th><th>取引明細書</th></tr></thead><tbody>${rows}</tbody></table>`
  );
}

type Hook = (path: string, fields: URLSearchParams, page: string) => Response | string | undefined;
interface Call {
  path: string;
  fields: URLSearchParams;
}
function provider(hook: Hook = () => undefined) {
  const calls: Call[] = [];
  const issued = new Set<string>();
  let serial = 0;
  const token = () => {
    const value = `token-${++serial}`;
    issued.add(value);
    return value;
  };
  const html = (body: string) =>
    new Response(body, {
      status: 200,
      headers: {
        "content-type": "text/html; charset=UTF-8",
        "set-cookie": "JSESSIONID=private-cookie; Path=/ib",
      },
    });
  const top = () => `<form name="POMHTOP">${prestiaHiddenForm("POMHTOP", token())}</form>`;
  const balance = () =>
    prestiaBalanceWithLinks().replace(
      '<form name="ACKZDSP" action="/bank"><input name="csrf" value="synthetic-token">',
      `<form name="ACKZDSP" action="/bank">${prestiaHiddenForm("ACKZDSP", token())}`,
    );
  let current: Account | undefined;
  // Each list page's rows, by the token of its form: a PDF post names a row of
  // the list it came from, and does not spend the token (observed).
  const lists = new Map<string, readonly string[]>();
  const list = (months: readonly string[]) => {
    const value = token();
    lists.set(value, months);
    return statementPage(prestiaHiddenForm("ACESLST", value), months);
  };
  const result = (fields: URLSearchParams, pageIndex: number) => {
    const from = fields.get("tradingHistoryPeriodFrom")!;
    const to = fields.get("tradingHistoryPeriodTo")!;
    const rows = current!.rows.filter((row) => row[0]! >= from && row[0]! <= to);
    const base = { label: current!.label, from, to, currency: current!.currency, token: token() };
    if (!rows.length)
      return prestiaActivityPage({
        ...base,
        totalRow: 0,
        message: "照会期間内に該当するお取引はありません。(ACKSDSP13)",
        noTables: true,
      });
    return prestiaActivityPage({
      ...base,
      rows: rows.slice((pageIndex - 1) * 20, pageIndex * 20),
      totalRow: rows.length,
      pageIndex,
    });
  };
  const fetcher = async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    const fields = new URLSearchParams((init.body as string | undefined) ?? "");
    calls.push({ path, fields });
    if (path === "/ib/accountinfo/ACESLSTnext2.prst") {
      const months = lists.get(fields.get("_TOKEN") ?? "");
      const month = months?.[Number(fields.get("_SUBINDEX"))];
      const pdf = month
        ? new Response(statementPdf(month), {
            status: 200,
            headers: {
              "content-type": "application/pdf",
              "content-disposition": 'attachment; filename="private-name.pdf"',
            },
          })
        : html(`<h2>エラーが発生しました</h2>`);
      const replaced = hook(path, fields, month ?? "");
      return replaced instanceof Response ? replaced : pdf;
    }
    if (init.method === "POST" && path !== "/ib/portal/POSNIN1next.prst") {
      const used = fields.get("_TOKEN") ?? "";
      // A spent or unknown token is the provider's error page.
      if (!issued.delete(used))
        return html(
          `<form name="PRESTIAHEADERFORM"></form><form name="PRESTIABLANKFORM"></form><h2>エラーが発生しました</h2>`,
        );
    }
    let page: string;
    switch (path) {
      case "/ib/portal/POSNIN1prestiatop.prst":
        page = url.includes("LOCALE")
          ? `<form name="POSNIN1">${prestiaHiddenForm("POSNIN1", "login-token")}</form>`
          : top();
        break;
      case "/ib/portal/POSNIN1next.prst":
        page = top();
        break;
      case "/ib/top/TOMETOPaccountinfokozazandaka.prst":
        page = balance();
        break;
      case "/ib/accountinfo/ACKZDSPkozashosai.prst":
        current = ACCOUNTS[fields.get("_SUBINDEX") ?? ""];
        page = result(
          new URLSearchParams({
            tradingHistoryPeriodFrom: prestiaJstDate(NOW, -38),
            tradingHistoryPeriodTo: TODAY,
          }),
          1,
        );
        break;
      case "/ib/accountinfo/ACKSDSPnext2.prst":
        page = result(fields, 1);
        break;
      case "/ib/accountinfo/ACKSDSPpages.prst":
        page = result(fields, Number(fields.get("JUMP_PAGE")));
        break;
      case "/ib/top/TOMETOPaccountinfoestatement.prst":
        page = list(STATEMENT_MONTHS.slice(0, 12));
        break;
      case "/ib/accountinfo/ACESLSTnext1.prst":
        if (fields.get("selectOutputMonth") !== "13") throw new Error("unexpected month choice");
        page = list(
          STATEMENT_MONTHS.filter((m) => m.startsWith(`${fields.get("selectOutputYear")}/`)),
        );
        break;
      case "/ib/top/TOMETOPportalsignoff.prst":
        page = "<html>signed off</html>";
        break;
      default:
        throw new Error(`unexpected route ${path}`);
    }
    const replaced = hook(path, fields, page);
    if (replaced instanceof Response) return replaced;
    return html(replaced ?? page);
  };
  return { calls, fetcher };
}
const collect = (hook?: Hook, now = NOW, everyStatement?: boolean) => {
  const server = provider(hook);
  return {
    server,
    run: collectPrestiaBank(
      { ...credentials, ...(everyStatement === undefined ? {} : { everyStatement }) },
      server.fetcher,
      () => now,
    ),
  };
};
/** 2040-02-01 10:00 JST: the first day of a JST month, a full statement walk. */
const FIRST_OF_MONTH = Date.parse("2040-02-01T01:00:00.000Z");

describe("PRESTIA deposit-account activity walk", () => {
  test("reads every savings account's last 180 days with fresh tokens, paging and cap splits", async () => {
    const { server, run } = collect();
    const collection = await run;
    expect(collection.activityError).toBeUndefined();
    expect(collection.activitySkippedCount).toBe(1);
    expect(
      collection.activity.map((entry) => [
        entry.accountNumber,
        entry.currency,
        entry.rowCount,
        entry.errorCode,
      ]),
    ).toEqual([
      ["3141592", "JPY", 45, undefined],
      ["24682468", "JPY", 0, undefined],
      ["24682468", "EUR", 160, undefined],
      ["13571357", "CHF", 3, undefined],
      ["86428642", "KWD", 1, undefined],
    ]);
    const captures = collection.activity.map((entry) =>
      parsePrestiaBankActivityDocument(entry.body!),
    );
    expect(captures[0]!.queries).toEqual([
      expect.objectContaining({ from: FROM, to: TODAY, totalRow: 45, totalPage: 3 }),
    ]);
    expect(captures[0]!.queries[0]!.rows).toEqual(ACCOUNTS["yenSaving-0"]!.rows);
    expect(captures[1]!.queries).toEqual([
      { from: FROM, to: TODAY, totalRow: 0, totalPage: 1, rows: [] },
    ]);
    // 160 rows reach the cap: two non-overlapping whole-day halves replace the 180 days.
    const eur = captures[2]!.queries;
    expect(eur).toHaveLength(2);
    expect(eur[0]!.from).toBe(FROM);
    expect(eur[1]!.to).toBe(TODAY);
    expect(eur.map((q) => q.totalRow).reduce((a, b) => a + b)).toBe(160);
    expect(eur.every((q) => q.totalRow < 150)).toBe(true);
    expect([...eur[1]!.rows, ...eur[0]!.rows]).toEqual(ACCOUNTS["foreignCurrencySaving-0"]!.rows);
    // The app's flow per account: home page, balance, detail, query, pages.
    const paths = server.calls.map((call) => call.path.split("/").at(-1));
    expect(paths.slice(0, 9)).toEqual([
      "POSNIN1prestiatop.prst",
      "POSNIN1next.prst",
      "TOMETOPaccountinfokozazandaka.prst",
      "POSNIN1prestiatop.prst",
      "TOMETOPaccountinfokozazandaka.prst",
      "ACKZDSPkozashosai.prst",
      "ACKSDSPnext2.prst",
      "ACKSDSPpages.prst",
      "ACKSDSPpages.prst",
    ]);
    // No time deposit is opened, and sign-off uses a fresh home-page form.
    expect(
      server.calls.some((call) => call.fields.get("_SUBINDEX")?.startsWith("foreignCurrencyTime")),
    ).toBe(false);
    expect(paths.slice(-2)).toEqual(["POSNIN1prestiatop.prst", "TOMETOPportalsignoff.prst"]);
    expect(collection.signoffFailed).toBe(false);
    for (const call of server.calls.filter((c) => c.path.includes("ACKSDSP"))) {
      expect(call.fields.get("inquiryPeriodDesignate")).toBe("3");
      expect(call.fields.get("tradingHistoryPeriodFrom")).toMatch(/^\d{4}\/\d{2}\/\d{2}$/u);
    }
    for (const body of collection.activity.map((entry) => entry.body!))
      for (const secret of [
        "private-token",
        "token-",
        "private-cookie",
        "synthetic-secret",
        credentials.password,
      ])
        expect(body).not.toContain(secret);
    // The stored run: one complete unit per account.
    const plan = await prestiaBankRunPlan({
      runId: "prestia-activity-synthetic",
      startedAt: "2040-01-23T06:00:00.000Z",
      completedAt: "2040-01-23T06:00:30.000Z",
      version: "prestia-bank-collector-v1",
      body: collection.body,
      signoffFailed: collection.signoffFailed,
      activity: collection.activity,
    });
    expect(plan.run.providerOutcome).toBe("success");
    expect(plan.run.units.map((unit) => [unit.unitKey, unit.coverageStatus])).toEqual([
      ["balance-summary", "complete"],
      ["deposit-activity:3141592:JPY", "complete"],
      ["deposit-activity:24682468:JPY", "complete"],
      ["deposit-activity:24682468:EUR", "complete"],
      ["deposit-activity:13571357:CHF", "complete"],
      ["deposit-activity:86428642:KWD", "complete"],
    ]);
  });

  test("a provider message, label mismatch or paging change fails only that account", async () => {
    let pagesSeen = 0;
    const { run } = collect((path, fields, page) => {
      const key = fields.get("_SUBINDEX");
      if (path.endsWith("ACKZDSPkozashosai.prst") && key === "foreignCurrencySaving-1")
        return page.replace("13571357 CHF", "13571357 USD");
      if (path.endsWith("ACKSDSPnext2.prst") && page.includes("86428642"))
        // An input error that still shows the previous rows.
        return page.replace(
          '<div id="errorMsgArea"></div>',
          '<div id="errorMsgArea">照会開始日が範囲外です。(ACKSDSP07)</div>',
        );
      if (path.endsWith("ACKSDSPpages.prst") && page.includes("3141592") && ++pagesSeen === 2)
        return page.replace('name="TOTAL_ROW" value="45"', 'name="TOTAL_ROW" value="46"');
      return undefined;
    });
    const collection = await run;
    expect(collection.activity.map((entry) => entry.errorCode ?? entry.rowCount)).toEqual([
      "activity-paging-mismatch",
      0,
      160,
      "activity-account-mismatch",
      "activity-provider-message",
    ]);
    expect(
      collection.activity
        .filter((entry) => entry.body === undefined)
        .every((e) => e.rowCount === undefined),
    ).toBe(true);
    const plan = await prestiaBankRunPlan({
      runId: "prestia-activity-partial",
      startedAt: "2040-01-23T06:00:00.000Z",
      completedAt: "2040-01-23T06:00:30.000Z",
      version: "prestia-bank-collector-v1",
      body: collection.body,
      activity: collection.activity,
    });
    expect(plan.run).toMatchObject({
      providerOutcome: "partial",
      safeErrorCode: "activity-incomplete",
    });
    expect(plan.artifacts.map((artifact) => artifact.artifactKey)).toEqual([
      "balance.html",
      "activity/24682468-JPY.html",
      "activity/24682468-EUR.html",
    ]);
  });

  test("a single day at the cap is never accepted", async () => {
    const crowded = ACCOUNTS["yenSaving-0"]!;
    const saved = crowded.rows;
    crowded.rows = Array.from({ length: 150 }, () => [TODAY, "合成 / SYNTHETIC", "1 JPY", ""]);
    try {
      const collection = await collect().run;
      expect(collection.activity[0]!.errorCode).toBe("activity-cap-reached");
      expect(collection.activity[1]!.errorCode).toBeUndefined();
    } finally {
      crowded.rows = saved;
    }
  });

  test("a capture over the parser's size limit fails only that account", async () => {
    const large = ACCOUNTS["yenSaving-0"]!;
    const saved = large.rows;
    // 800 rows of 500-character descriptions: over 1 MiB of UTF-8 once rendered.
    large.rows = Array.from({ length: 800 }, (_, index) => [
      prestiaJstDate(NOW, -Math.floor(index / 5)),
      "合".repeat(500),
      `${index + 1} JPY`,
      "",
    ]);
    try {
      const collection = await collect().run;
      expect(collection.activity.map((entry) => entry.errorCode)).toEqual([
        "activity-capture-invalid",
        undefined,
        undefined,
        undefined,
        undefined,
      ]);
      expect(collection.activity[0]!.body).toBeUndefined();
      const plan = await prestiaBankRunPlan({
        runId: "prestia-activity-oversized",
        startedAt: "2040-01-23T06:00:00.000Z",
        completedAt: "2040-01-23T06:00:30.000Z",
        version: "prestia-bank-collector-v1",
        body: collection.body,
        activity: collection.activity,
      });
      expect(plan.run.providerOutcome).toBe("partial");
      expect(plan.artifacts).toHaveLength(5);
    } finally {
      large.rows = saved;
    }
  });

  test("a transport failure stops the walk; the balance and sign-off still happen", async () => {
    let failed = false;
    const { server, run } = collect((path, fields) => {
      if (
        path.endsWith("ACKSDSPnext2.prst") &&
        !failed &&
        fields.get("tradingHistoryPeriodFrom") === FROM
      ) {
        failed = true;
        throw new TypeError("private-network-error");
      }
      return undefined;
    });
    const collection = await run;
    expect(collection.activity.map((entry) => entry.errorCode)).toEqual([
      "network-error",
      "activity-not-attempted",
      "activity-not-attempted",
      "activity-not-attempted",
      "activity-not-attempted",
    ]);
    expect(collection.accountCount).toBe(6);
    expect(server.calls.at(-1)!.path).toBe("/ib/top/TOMETOPportalsignoff.prst");
  });

  test("an HTTP error on an activity route is a closed activity code", async () => {
    const { run } = collect((path) =>
      path.endsWith("ACKZDSPkozashosai.prst")
        ? new Response("private", { status: 500 })
        : undefined,
    );
    const collection = await run;
    expect(new Set(collection.activity.map((entry) => entry.errorCode))).toEqual(
      new Set(["activity-http-error"]),
    );
  });

  test("unreadable account links fail the activity container, not the balance", async () => {
    const { server, run } = collect((path, _fields, page) =>
      path.endsWith("TOMETOPaccountinfokozazandaka.prst")
        ? page.replace("yenSaving-0", "structuredDeposit-0")
        : undefined,
    );
    const collection = await run;
    expect(collection.activityError).toBe("activity-key-unknown");
    expect(collection.activity).toEqual([]);
    expect(server.calls.map((call) => call.path.split("/").at(-1))).toEqual([
      "POSNIN1prestiatop.prst",
      "POSNIN1next.prst",
      "TOMETOPaccountinfokozazandaka.prst",
      // Statements do not depend on the account links.
      "POSNIN1prestiatop.prst",
      "TOMETOPaccountinfoestatement.prst",
      "ACESLSTnext2.prst",
      "POSNIN1prestiatop.prst",
      "TOMETOPportalsignoff.prst",
    ]);
    expect(collection.statements.map((statement) => statement.issueMonth)).toEqual(["2039-12"]);
    const plan = await prestiaBankRunPlan({
      runId: "prestia-activity-keys",
      startedAt: "2040-01-23T06:00:00.000Z",
      completedAt: "2040-01-23T06:00:30.000Z",
      version: "prestia-bank-collector-v1",
      body: collection.body,
      activity: collection.activity,
      activityError: collection.activityError!,
    });
    expect(plan.run.units.at(-1)).toEqual({
      unitKey: "deposit-activity:accounts",
      unitKind: "container",
      artifactCount: 0,
      coverageStatus: "unknown",
      safeErrorCode: "activity-key-unknown",
    });
  });

  test("error codes stay closed", () => {
    expect(safePrestiaActivityError(new PrestiaActivityError("invalid-activity-amount"))).toBe(
      "activity-capture-invalid",
    );
    expect(safePrestiaActivityError(new PrestiaActivityError("activity-provider-message"))).toBe(
      "activity-provider-message",
    );
    expect(safePrestiaActivityError(new PrestiaBankError("network-error"))).toBe("network-error");
    expect(safePrestiaActivityError(new PrestiaBankError("balance-http-error"))).toBe(
      "activity-http-error",
    );
    expect(safePrestiaActivityError(new Error("private provider text"))).toBe(
      "activity-page-unknown",
    );
  });
});

describe("PRESTIA statement PDFs", () => {
  test("a future menu entry cannot stop the daily downloads or change their form indexes", async () => {
    // The menu starts in December, one month ahead of the collector's JST clock.
    const { server, run } = collect(
      (path, _fields, month) =>
        path.endsWith("ACESLSTnext2.prst") && month === "2039/12"
          ? new Response(null, { status: 503 })
          : undefined,
      Date.parse("2039-11-30T14:59:59.999Z"),
    );
    const collection = await run;
    const downloads = server.calls.filter((call) => call.path.endsWith("ACESLSTnext2.prst"));
    expect(downloads.map((call) => call.fields.get("_SUBINDEX"))).toEqual(["1", "2"]);
    expect(collection.statementError).toBeUndefined();
    expect(collection.statementListedCount).toBe(12);
    expect(collection.statements).toEqual([
      { issueMonth: "2039-11", bytes: statementPdf("2039/11") },
      { issueMonth: "2039-10", bytes: statementPdf("2039/10") },
    ]);
    expect(collection.signoffFailed).toBe(false);
  });

  test("a daily run keeps the current and previous months from the menu, after the activity", async () => {
    const { server, run } = collect();
    const collection = await run;
    expect(collection.statementError).toBeUndefined();
    expect(collection.statementFullWalk).toBe(false);
    expect(collection.statementListedCount).toBe(12);
    // 2040-01-23: the previous issue month is 2039-12 and 2040-01 is not issued yet.
    expect(collection.statements.map((statement) => statement.issueMonth)).toEqual(["2039-12"]);
    expect(collection.statements[0]!.bytes).toEqual(statementPdf("2039/12"));
    const paths = server.calls.map((call) => call.path.split("/").at(-1));
    expect(paths.slice(-5)).toEqual([
      "POSNIN1prestiatop.prst",
      "TOMETOPaccountinfoestatement.prst",
      "ACESLSTnext2.prst",
      "POSNIN1prestiatop.prst",
      "TOMETOPportalsignoff.prst",
    ]);
    expect(paths).not.toContain("ACESLSTnext1.prst");
    const pdf = server.calls.find((call) => call.path.endsWith("ACESLSTnext2.prst"))!;
    expect(pdf.fields.get("_SUBINDEX")).toBe("0");
    expect(pdf.fields.get("_FORMID")).toBe("ACESLST");
    const plan = await prestiaBankRunPlan({
      runId: "prestia-statements-daily",
      startedAt: "2040-01-23T06:00:00.000Z",
      completedAt: "2040-01-23T06:00:30.000Z",
      version: "prestia-bank-collector-v1",
      body: collection.body,
      activity: collection.activity,
      statements: collection.statements,
    });
    expect(plan.run.providerOutcome).toBe("success");
    expect(plan.artifacts.at(-1)).toMatchObject({
      artifactKey: "statement/2039-12.pdf",
      unitKey: "statement:2039-12",
      mediaType: "application/pdf",
      role: "provider_export",
    });
  });

  // Immediately before and at each JST midnight. The latest statement
  // is December's, still wanted on January 31 but outside February's daily run.
  for (const [instant, yearLists, pdfs] of [
    ["2040-01-31T14:59:59.999Z", 0, 1],
    ["2040-01-31T15:00:00.000Z", 6, 72],
    ["2040-02-01T14:59:59.999Z", 6, 72],
    ["2040-02-01T15:00:00.000Z", 0, 0],
  ] as const) {
    test(`the statement walk follows the JST date at ${instant}`, async () => {
      const { server, run } = collect(undefined, Date.parse(instant));
      const collection = await run;
      expect(collection.statementError).toBeUndefined();
      expect(collection.statementFullWalk).toBe(yearLists > 0);
      expect(server.calls.filter((call) => call.path.endsWith("ACESLSTnext1.prst"))).toHaveLength(
        yearLists,
      );
      expect(collection.statements).toHaveLength(pdfs);
      expect(server.calls.at(-1)?.path).toBe("/ib/top/TOMETOPportalsignoff.prst");
      expect(collection.signoffFailed).toBe(false);
    });
  }

  test("the first JST day of a month walks every year once, with each list's own form", async () => {
    const { server, run } = collect(undefined, FIRST_OF_MONTH);
    const collection = await run;
    expect(collection.statementError).toBeUndefined();
    expect(collection.statementFullWalk).toBe(true);
    // 2040 has no statement yet (the menu's newest is 2039/12), so it is not searched.
    const searched = server.calls
      .filter((call) => call.path.endsWith("ACESLSTnext1.prst"))
      .map((call) => call.fields.get("selectOutputYear"));
    expect(searched).toEqual(["2039", "2038", "2037", "2036", "2035", "2034"]);
    expect(collection.statements).toHaveLength(72);
    expect(collection.statementListedCount).toBe(72);
    expect(new Set(collection.statements.map((statement) => statement.issueMonth)).size).toBe(72);
    for (const statement of collection.statements)
      expect(statement.bytes).toEqual(statementPdf(statement.issueMonth.replace("-", "/")));
    const plan = await prestiaBankRunPlan({
      runId: "prestia-statements-full",
      startedAt: "2040-02-01T01:00:00.000Z",
      completedAt: "2040-02-01T01:02:00.000Z",
      version: "prestia-bank-collector-v1",
      body: collection.body,
      activity: collection.activity,
      statements: collection.statements,
    });
    expect(plan.run.units.filter((unit) => unit.unitKind === "document")).toHaveLength(72);
    expect(plan.run.transformations).toHaveLength(1 + collection.activity.length);
  });

  test("a requested run walks every year on any day of the month", async () => {
    const collection = await collect(undefined, NOW, true).run;
    expect(collection.statementError).toBeUndefined();
    expect(collection.statementFullWalk).toBe(true);
    expect(collection.statements).toHaveLength(72);
    expect((await collect(undefined, NOW, false).run).statementFullWalk).toBe(false);
  });

  test("a year the bank says has no statement is empty, not refused, unless the newest list shows one", async () => {
    const notice = (year: string, message: string, list = "<tbody></tbody>"): Hook => {
      return (path, fields, page) =>
        path.endsWith("ACESLSTnext1.prst") && fields.get("selectOutputYear") === year
          ? page
              .replace('<div id="errorMsgArea"></div>', `<div id="errorMsgArea">${message}</div>`)
              .replace(/<tbody>.*<\/tbody>/su, (rows) => list || rows)
          : undefined;
    };
    const message = "合成メッセージ (ACESLST01)";
    const empty = await collect(notice("2034", message), FIRST_OF_MONTH).run;
    expect(empty.statementError).toBeUndefined();
    expect(empty.statementMessageCodes).toEqual([]);
    expect(empty.statements).toHaveLength(60);
    expect(empty.statementListedCount).toBe(60);

    const refused: [Hook, PrestiaStatementErrorCode, string][] = [
      // Another code beside it.
      [notice("2034", `${message} (SYNTH01)`), "statement-provider-message", "ACESLST01+SYNTH01"],
      // The page still lists the year's statements.
      [notice("2034", message, ""), "statement-list-unknown", "ACESLST01"],
      // The menu's newest twelve months are 2039's.
      [notice("2039", message), "statement-list-unknown", "ACESLST01"],
    ];
    for (const [hook, code, printed] of refused) {
      const collection = await collect(hook, FIRST_OF_MONTH).run;
      expect(collection.statementError).toBe(code);
      expect(collection.statementMessageCodes).toEqual([printed]);
      expect(collection.statements).toHaveLength(60);
    }
  });

  test("a wrong file, a provider message or an HTTP error stops the walk, keeps what was read and the rest of the run", async () => {
    let pdfs = 0;
    const cases: [Hook, PrestiaStatementErrorCode, number][] = [
      [
        (path) =>
          path.endsWith("ACESLSTnext2.prst") && ++pdfs === 3
            ? new Response("<html></html>", { headers: { "content-type": "application/pdf" } })
            : undefined,
        "statement-type-unknown",
        2,
      ],
      [
        (path, fields, page) =>
          path.endsWith("ACESLSTnext1.prst") && fields.get("selectOutputYear") === "2035"
            ? page.replace(
                '<div id="errorMsgArea"></div>',
                '<div id="errorMsgArea">合成メッセージ (SYNTH01)</div>',
              )
            : undefined,
        "statement-provider-message",
        60,
      ],
      [
        (path) =>
          path.endsWith("ACESLSTnext1.prst") ? new Response("private", { status: 500 }) : undefined,
        "statement-http-error",
        0,
      ],
      [
        (path) =>
          path.endsWith("ACESLSTnext2.prst")
            ? new Response(new Uint8Array(9 * 1024 * 1024), {
                headers: { "content-type": "application/pdf" },
              })
            : undefined,
        "statement-too-large",
        0,
      ],
      [
        // A declared length over the cap is refused before reading.
        (path) =>
          path.endsWith("ACESLSTnext2.prst")
            ? new Response("%PDF-1.4", {
                headers: {
                  "content-type": "application/pdf",
                  "content-length": String(9 * 1024 * 1024),
                },
              })
            : undefined,
        "statement-too-large",
        0,
      ],
      [
        // An empty list without a message was never observed; the older years are still read.
        (path, fields, page) =>
          path.endsWith("ACESLSTnext1.prst") && fields.get("selectOutputYear") === "2036"
            ? page.replace(/<tbody>.*<\/tbody>/su, "<tbody></tbody>")
            : undefined,
        "statement-list-unknown",
        60,
      ],
      [
        // The code that stopped the walk wins over an earlier refused year.
        (path, fields, page) =>
          !path.endsWith("ACESLSTnext1.prst")
            ? undefined
            : fields.get("selectOutputYear") === "2036"
              ? page.replace(/<tbody>.*<\/tbody>/su, "<tbody></tbody>")
              : fields.get("selectOutputYear") === "2035"
                ? new Response("private", { status: 500 })
                : undefined,
        "statement-http-error",
        36,
      ],
    ];
    for (const [hook, code, kept] of cases) {
      pdfs = 0;
      const { server, run } = collect(hook, FIRST_OF_MONTH);
      const collection = await run;
      expect(collection.statementError).toBe(code);
      expect(collection.statements).toHaveLength(kept);
      expect(collection.activity.every((entry) => entry.body !== undefined)).toBe(true);
      expect(collection.signoffFailed).toBe(false);
      expect(server.calls.at(-1)!.path).toBe("/ib/top/TOMETOPportalsignoff.prst");
      const plan = await prestiaBankRunPlan({
        runId: "prestia-statements-stopped",
        startedAt: "2040-02-01T01:00:00.000Z",
        completedAt: "2040-02-01T01:02:00.000Z",
        version: "prestia-bank-collector-v1",
        body: collection.body,
        activity: collection.activity,
        statements: collection.statements,
        statementError: collection.statementError!,
      });
      expect(plan.run.providerOutcome).toBe("partial");
      expect(plan.run.safeErrorCode).toBe("statement-incomplete");
      expect(plan.run.units.at(-1)).toEqual({
        unitKey: "statements",
        unitKind: "container",
        artifactCount: 0,
        coverageStatus: "unknown",
        safeErrorCode: code,
      });
    }
  });

  test("statements are not attempted after the activity walk stopped", async () => {
    const { server, run } = collect((path) => {
      if (path.endsWith("ACKZDSPkozashosai.prst")) throw new Error("private network failure");
      return undefined;
    });
    const collection = await run;
    expect(collection.statementError).toBe("statement-not-attempted");
    expect(server.calls.some((call) => call.path.includes("ACESLST"))).toBe(false);
    expect(server.calls.some((call) => call.path.includes("estatement"))).toBe(false);
  });

  test("every year's list starts from a fresh home form", async () => {
    const { server, run } = collect(undefined, FIRST_OF_MONTH);
    await run;
    const paths = server.calls.map((call) => call.path.split("/").at(-1));
    const firstList = paths.indexOf("ACESLSTnext1.prst");
    // home, menu, list, twelve PDFs, then home again for the next year.
    expect(paths.slice(firstList - 2, firstList + 16)).toEqual([
      "POSNIN1prestiatop.prst",
      "TOMETOPaccountinfoestatement.prst",
      "ACESLSTnext1.prst",
      ...Array.from({ length: 12 }, () => "ACESLSTnext2.prst"),
      "POSNIN1prestiatop.prst",
      "TOMETOPaccountinfoestatement.prst",
      "ACESLSTnext1.prst",
    ]);
  });

  test("the run's statement bytes are capped across PDFs", async () => {
    const big = new Uint8Array(8 * 1024 * 1024 - 1);
    big.set(new TextEncoder().encode("%PDF-1.4"));
    const { run } = collect(
      (path) =>
        path.endsWith("ACESLSTnext2.prst")
          ? new Response(big, { headers: { "content-type": "application/pdf" } })
          : undefined,
      FIRST_OF_MONTH,
    );
    const collection = await run;
    expect(collection.statementError).toBe("statement-too-large");
    // Eight PDFs fit in 64 MiB; the ninth is not kept.
    expect(collection.statements).toHaveLength(8);
  });

  test("no statement request starts after the statement budget; sign-off still runs", async () => {
    const budget = new AbortController();
    const original = AbortSignal.timeout.bind(AbortSignal);
    const timeout = spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
      ms === 240_000 ? budget.signal : original(ms),
    );
    try {
      let pdfs = 0;
      const { server, run } = collect((path) => {
        if (path.endsWith("ACESLSTnext2.prst") && ++pdfs === 2) budget.abort();
        return undefined;
      }, FIRST_OF_MONTH);
      const collection = await run;
      expect(collection.statementError).toBe("statement-time-budget");
      expect(collection.statements).toHaveLength(2);
      expect(collection.signoffFailed).toBe(false);
      expect(server.calls.at(-1)!.path).toBe("/ib/top/TOMETOPportalsignoff.prst");
    } finally {
      timeout.mockRestore();
    }
  });

  test("a run whose activity and statements both failed names the activity", async () => {
    const { run } = collect((path, fields, page) => {
      if (path.endsWith("ACKZDSPkozashosai.prst") && fields.get("_SUBINDEX") === "yenSaving-1")
        return page.replace("24682468 JPY", "24682468 USD");
      if (path.endsWith("ACESLSTnext2.prst")) return new Response("private", { status: 500 });
      return undefined;
    });
    const collection = await run;
    expect(collection.statementError).toBe("statement-http-error");
    const plan = await prestiaBankRunPlan({
      runId: "prestia-both-partial",
      startedAt: "2040-01-23T06:00:00.000Z",
      completedAt: "2040-01-23T06:00:30.000Z",
      version: "prestia-bank-collector-v1",
      body: collection.body,
      activity: collection.activity,
      statements: collection.statements,
      statementError: collection.statementError!,
    });
    expect(plan.run.safeErrorCode).toBe("activity-incomplete");
    expect(plan.run.units.filter((unit) => unit.coverageStatus !== "complete")).toHaveLength(2);
  });

  test("the list reader and the plan fail closed on shapes not observed", () => {
    const page = (months: string[]) =>
      statementPage(prestiaHiddenForm("ACESLST", "synthetic"), months);
    expect(readStatementRows(page(["2039/12", "2039/11"]))).toEqual([
      { issueMonth: "2039-12", index: 0 },
      { issueMonth: "2039-11", index: 1 },
    ]);
    expect(
      readStatementRows(
        page(["2039/12"]).replace(
          `href="javascript:doTransaction`,
          `href="#" onclick="doTransaction`,
        ),
      ),
    ).toEqual([{ issueMonth: "2039-12", index: 0 }]);
    for (const bad of [
      page([]),
      page(["2039/12"]).replace("閲覧する", "合成"),
      page(["2039/12", "2039/12"]),
      page(["2039/13"]),
      page(["2039-12"]),
      page(["2039/12"]).replace("'0'", "'1'"),
      page(["2039/12"]).replace("ACESLSTnext2", "ACESLSTnext3"),
      page(["2039/12"]) + page(["2039/11"]),
      page(Array.from({ length: 14 }, (_, i) => `2039/${String((i % 12) + 1).padStart(2, "0")}`)),
    ])
      expect(() => readStatementRows(bad)).toThrow("statement-list-unknown");
    expect(() => readStatementRows(page(["2038/12"]), 2039)).toThrow("statement-list-unknown");
    expect(statementPlan("2040/01/23").wanted("2039-12")).toBe(true);
    expect(statementPlan("2040/01/23").wanted("2039-11")).toBe(false);
    expect(statementPlan("2040/01/23").years([2040, 2039], ["2039-12"])).toEqual([]);
    expect(statementPlan("2040/02/01").years([2040, 2039, 2038], ["2039-12"])).toEqual([
      2039, 2038,
    ]);
    expect(statementPlan("2040/02/01").years([2040], [])).toEqual([]);
    // A requested run walks every year on any day.
    expect(statementPlan("2040/01/23", true).full).toBe(true);
    expect(statementPlan("2040/01/23", true).years([2040, 2039], ["2039-12"])).toEqual([2039]);
    expect(safePrestiaStatementError(new PrestiaStatementError("statement-too-large"))).toBe(
      "statement-too-large",
    );
    expect(safePrestiaStatementError(new PrestiaBankError("network-error"))).toBe("network-error");
    expect(safePrestiaStatementError(new PrestiaBankError("balance-http-error"))).toBe(
      "statement-http-error",
    );
    expect(safePrestiaStatementError(new Error("private provider text"))).toBe(
      "statement-list-unknown",
    );
  });
});
