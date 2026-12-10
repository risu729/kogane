import { describe, expect, test } from "bun:test";
import {
  collectPrestiaBank,
  prestiaJstDate,
  safePrestiaActivityError,
  PrestiaBankError,
} from "../src/client";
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
const collect = (hook?: Hook) => {
  const server = provider(hook);
  return {
    server,
    run: collectPrestiaBank(credentials, server.fetcher, () => NOW),
  };
};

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

  test("splitting stops once the capture would exceed its query bound", async () => {
    const crowded = ACCOUNTS["yenSaving-0"]!;
    const saved = crowded.rows;
    // 75 rows a day: any two days reach the cap, so only single days are read.
    crowded.rows = Array.from({ length: 180 * 75 }, (_, index) => [
      prestiaJstDate(NOW, -Math.floor(index / 75)),
      "合成 / SYNTHETIC",
      "1 JPY",
      "",
    ]);
    try {
      const { server, run } = collect();
      const collection = await run;
      expect(collection.activity[0]!.errorCode).toBe("activity-cap-reached");
      expect(collection.activity[1]!.errorCode).toBeUndefined();
      const queries = server.calls.filter((call) => call.path.endsWith("ACKSDSPnext2.prst"));
      // At most 64 accepted single-day queries and the splits above them,
      // plus the other accounts' few queries; never the 359 a full split takes.
      expect(queries.length).toBeLessThan(140);
    } finally {
      crowded.rows = saved;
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
      "TOMETOPportalsignoff.prst",
    ]);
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
