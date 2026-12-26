import { describe, expect, test } from "bun:test";
import iconv from "iconv-lite";
import {
  collectMizuho as collectWithStatements,
  extractMizuhoForm,
  parseSession,
  safeMizuhoErrorCode,
  type MizuhoSession,
} from "../src/client";
import { readFileSync } from "node:fs";
import { MizuhoParseError } from "../../../packages/parsers/src/parsers/mizuho-html";
import { MIZUHO_HTML_ERROR_CODES } from "../src/client";
import { mizuhoRunPlan } from "../src/storage";

// Synthetic values and markup only. These tests never contact a bank.

// The read-transport tests below predate statement downloads and script every
// response; the statement tests at the end turn the downloads on.
const collectMizuho = (options: Parameters<typeof collectWithStatements>[0]) =>
  collectWithStatements({ statements: false, ...options });
const ORIGIN = "https://web1.ib.mizuhobank.co.jp";
const ACCOUNT = "/servlet/MENSRV0100002B.do";
const HISTORY = "/servlet/BALINQ0301002B.do";
const PERIOD = "/servlet/ACCHST0411009B.do";
const fields = (name: string, token = "private-token") => ({
  _FRAMEID: "frame",
  _TARGETID: "old-target",
  _LUID: "private-luid",
  _TOKEN: token,
  _FORMID: name,
  _SUBINDEX: "old-index",
  POSTKEY: "private-postkey",
});
const session = (): MizuhoSession => ({
  origin: ORIGIN,
  cookies: "JSESSIONID=private-cookie",
  userAgent: "Owner Browser",
  referer: ORIGIN + HISTORY,
  form: { name: "ACCHST_04110B", fields: fields("ACCHST_04110B") },
});
const span = (id: string, text: string) => `<span id="${id}">${text}</span>`;
function form(name: string, content: string, token = "fresh-token"): string {
  return `<form name="${name}" method="POST">${Object.entries(fields(name, token))
    .map(([key, value]) => `<input name="${key}" type="hidden" value="${value}">`)
    .join("")}${content}</form>`;
}
function card(index = "000", number = "001-1234567"): string {
  return `<button class="btn-account" type="button" onclick="doTransaction('/BALINQ0301002B','${Number(index)}',false,null,this.form,null,null)">${span(`txtAccType_${index}`, "普通預金")}
    ${span(`txtBrnch_${index}`, "テスト支店")}${span(`txtAccNo_${index}`, number)}
    ${span(`txtCrntBalBrrwBal_${index}`, "1,234")}${span(`txtCrntBalBrrwBalCrenCode_${index}`, "円")}
    ${span(`txtBrrwUsblBal_${index}`, "1,234")}</button>`;
}
const accountHtml = (cards = card(), token = "account-token") =>
  form("BALINQ_03010B", cards, token);
function periodControls(overrides: Record<string, string> = {}): string {
  const values = {
    txtThisDay: "20261110",
    rdoPopDate: "4",
    rdoPopDaw: "0",
    txbSearchWord: "",
    lstDateFromYear: "2026",
    lstDateFromMonth: "9",
    lstDateFromDay: "1",
    lstDateToYear: "2026",
    lstDateToMonth: "11",
    lstDateToDay: "10",
    ...overrides,
  };
  return Object.entries(values)
    .map(([name, value]) => `<input name="${name}" value="${value}">`)
    .join("");
}
function historyHtml(total = 1, number = "1234567", period: Record<string, string> = {}): string {
  return form(
    "ACCHST_04110B",
    `${periodControls(period)}${span("txtBrnch", "テスト支店")}${span("txtTransType", "普通")}${span("txtAccNo", number)}
    <div class="box-row-tx-ditails"><div class="t1-1">${span("txtTransCntnt_000", "テスト入金")}
    ${span("txtDate_000", "2026年9月1日")}</div><div class="t1-2"><span class="amount">+ 1<small>円</small></span>
    ${span("txtEachBal_000", "1,234")}</div><div class="t1-3">${span("txtEachBal_000", "1,234")}</div></div>
    ${span("txtDispDetails", "1&nbsp;-&nbsp;1&nbsp;件")}${span("txtAllDispDetails", String(total))}`,
    "history-token",
  );
}
const html = (body: string, extra: Record<string, string> = {}) =>
  new Response(new Uint8Array(iconv.encode(body, "shift_jis")), {
    headers: { "content-type": "text/html; charset=Shift_JIS", ...extra },
  });
const redirect = (path: string, extra: Record<string, string> = {}) =>
  new Response(null, {
    status: 302,
    headers: {
      location: `${ORIGIN}:443${path}?REQTYPE=x&_FRAMEID=f&_TARGETID=f&_LUID=l&_TOKEN=t&_SUBINDEX=`,
      ...extra,
    },
  });
function queued(responses: Response[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  return {
    calls,
    fetcher: async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      const result = responses.shift();
      if (!result) throw new Error("unexpected synthetic call");
      return result;
    },
  };
}

/** The outcome the terminal reports for the account list's usage check (ADR 0152). */
async function usageOf(
  input: Omit<
    Parameters<typeof mizuhoRunPlan>[0],
    "runId" | "startedAt" | "completedAt" | "version"
  >,
): Promise<string | undefined> {
  const plan = await mizuhoRunPlan({
    runId: "synthetic-run",
    startedAt: "2026-11-10T00:00:00.000Z",
    completedAt: "2026-11-10T00:01:00.000Z",
    version: "synthetic-v1",
    ...input,
  });
  return plan.run.reports.find((report) => report.reportRef === "usage-check.other-accounts")
    ?.outcome;
}

describe("direct Mizuho read transport", () => {
  test("reads accounts and history with fresh forms, observed redirects and cookie rotation", async () => {
    const q = queued([
      redirect(ACCOUNT, { "set-cookie": "JSESSIONID=rotated; Path=/; Secure; HttpOnly" }),
      html(accountHtml()),
      redirect(HISTORY),
      html(historyHtml()),
    ]);
    const initial = session();
    const result = await collectMizuho({ session: initial, fetcher: q.fetcher });
    expect(result.partial).toBe(false);
    expect(result.accounts).toHaveLength(1);
    expect(result.histories[0]?.transactions[0]?.amountYen).toBe("1");
    expect(q.calls.map((call) => call.init.method)).toEqual(["POST", "GET", "POST", "GET"]);
    expect(q.calls[1]?.init.headers).toMatchObject({ cookie: "JSESSIONID=rotated" });
    const first = new URLSearchParams(String(q.calls[0]?.init.body));
    const history = new URLSearchParams(String(q.calls[2]?.init.body));
    expect(first.get("_TARGETID")).toBe("frame");
    expect(first.get("_SUBINDEX")).toBe("");
    expect(history.get("_TOKEN")).toBe("account-token");
    expect(history.get("_FORMID")).toBe("BALINQ_03010B");
    expect(history.get("_SUBINDEX")).toBe("0");
    expect(
      q.calls.every((call) => call.init.redirect === "manual" && call.init.credentials === "omit"),
    ).toBe(true);
    expect(result.artifacts.map((a) => a.artifactKey)).toEqual([
      "account-list.html",
      "ordinary/001-1234567/history/1-1.html",
    ]);
    expect(result.artifacts.map((a) => a.unitKey)).toEqual([
      "account-list",
      "ordinary:001:1234567:page:1:1",
    ]);
    expect(JSON.stringify(result.artifacts)).not.toContain("token");
    expect(JSON.stringify(result.artifacts)).not.toContain("private-cookie");
    expect(result.session.form.fields._TOKEN).toBe("history-token");
    expect(initial.form.fields._TOKEN).toBe("private-token");
  });
  test("an account of another kind is counted, reported in use and does not stop the run", async () => {
    const other = `<button class="btn-account" type="button" onclick="doTransaction('/OTHER','1',false,null,this.form,null,null)">${span("txtAccType_001", "定期預金")}</button>`;
    const usage = async (cards: string) => {
      const q = queued([html(accountHtml(cards)), html(historyHtml())]);
      const { artifacts, failedUnits, partial, otherAccountCount } = await collectMizuho({
        session: session(),
        fetcher: q.fetcher,
      });
      expect(partial).toBe(false);
      return usageOf({ artifacts, failedUnits, partial, otherAccountCount, failed: false });
    };
    expect(await usage(card())).toBe("success");
    expect(await usage(card() + other)).toBe("partial");
    // No account list was read.
    expect(
      await usageOf({ artifacts: [], failedUnits: ["account-list"], partial: false, failed: true }),
    ).toBe("failed");
  });
  test("selects the whole retained period with fresh state and clears narrower filters", async () => {
    const q = queued([
      html(accountHtml()),
      html(
        historyHtml(1, "1234567", {
          lstDateFromMonth: "11",
          rdoPopDate: "2",
          rdoPopDaw: "1",
          txbSearchWord: "検索",
        }),
      ),
      redirect(PERIOD),
      html(historyHtml()),
    ]);
    const result = await collectMizuho({ session: session(), fetcher: q.fetcher });
    expect(result.partial).toBe(false);
    expect(result.histories).toHaveLength(1);
    expect(q.calls.map((call) => [new URL(call.url).pathname, call.init.method])).toEqual([
      [ACCOUNT, "POST"],
      [HISTORY, "POST"],
      [PERIOD, "POST"],
      [PERIOD, "GET"],
    ]);
    const body = new URLSearchParams(String(q.calls[2]!.init.body));
    expect(Object.fromEntries(body)).toMatchObject({
      _FORMID: "ACCHST_04110B",
      _TOKEN: "history-token",
      _SUBINDEX: "",
      rdoPopDate: "4",
      rdoPopDaw: "0",
      txbSearchWord: "",
      lstDateFromYear: "2026",
      lstDateFromMonth: "9",
      lstDateFromDay: "1",
      lstDateToYear: "2026",
      lstDateToMonth: "11",
      lstDateToDay: "10",
    });
    expect(result.artifacts).toHaveLength(2);
    expect(JSON.stringify(result.artifacts)).not.toContain("history-token");
  });
  test.each([
    ["20260110", "2025", "11", "2026", "1", "10"],
    ["20240301", "2024", "1", "2024", "3", "1"],
    ["20240229", "2023", "12", "2024", "2", "29"],
  ])(
    "uses calendar months and the bank query day %s",
    async (today, fromYear, fromMonth, toYear, toMonth, toDay) => {
      const echo = {
        txtThisDay: today,
        lstDateFromYear: fromYear,
        lstDateFromMonth: fromMonth,
        lstDateToYear: toYear,
        lstDateToMonth: toMonth,
        lstDateToDay: toDay,
      };
      const q = queued([
        html(accountHtml()),
        html(historyHtml(1, "1234567", { ...echo, rdoPopDate: "0" })),
        html(historyHtml(1, "1234567", echo)),
      ]);
      const result = await collectMizuho({ session: session(), fetcher: q.fetcher });
      expect(result.partial).toBe(false);
      expect(Object.fromEntries(new URLSearchParams(String(q.calls[2]!.init.body)))).toMatchObject({
        lstDateFromYear: fromYear,
        lstDateFromMonth: fromMonth,
        lstDateFromDay: "1",
        lstDateToYear: toYear,
        lstDateToMonth: toMonth,
        lstDateToDay: toDay,
      });
    },
  );
  test.each(["", "private-token", "20260229", "20261301", "20260431"])(
    "refuses an absent or invalid bank query day without guessing: %s",
    async (txtThisDay) => {
      const q = queued([html(accountHtml()), html(historyHtml(1, "1234567", { txtThisDay }))]);
      const result = await collectMizuho({ session: session(), fetcher: q.fetcher });
      expect(result.partial).toBe(true);
      expect(result.issues).toEqual(["invalid-history-period"]);
      expect(result.failedUnits).toEqual(["ordinary:001:1234567"]);
      expect(result.artifacts).toHaveLength(1);
      expect(q.calls).toHaveLength(2);
    },
  );
  test.each([
    { lstDateFromDay: "2" },
    { rdoPopDaw: "1" },
    { txbSearchWord: "検索" },
    { txtThisDay: "20261111" },
  ])("withholds a clipped or changed filtered response", async (changed) => {
    const q = queued([
      html(accountHtml()),
      html(historyHtml(1, "1234567", { rdoPopDate: "0" })),
      html(historyHtml(1, "1234567", changed)),
    ]);
    const result = await collectMizuho({ session: session(), fetcher: q.fetcher });
    expect(result.partial).toBe(true);
    expect(result.histories).toHaveLength(0);
    expect(result.artifacts).toHaveLength(1);
    expect(result.issues).toEqual(["invalid-history-period"]);
    expect(q.calls).toHaveLength(3);
  });
  test.each([
    '<select name="lstDateFromMonth"><option value="9">9</option><option disabled selected value="10">10</option></select>',
    '<select name="lstDateFromMonth"><option value="9">9</option><optgroup disabled><option selected value="9">9</option></optgroup></select>',
    '<select name="lstDateFromMonth" size="2"><option value="9">9</option><option value="10">10</option></select>',
  ])("a month with no submittable option cannot prove the requested range", async (select) => {
    const page = historyHtml().replace('<input name="lstDateFromMonth" value="9">', select);
    const q = queued([html(accountHtml()), html(page)]);
    const result = await collectWithStatements({ session: session(), fetcher: q.fetcher });
    expect(result.partial).toBe(true);
    expect(result.issues).toEqual(["unexpected-form-control"]);
    expect(result.histories).toHaveLength(0);
    expect(result.artifacts).toHaveLength(1);
    expect(q.calls).toHaveLength(2);
  });
  test("a disabled fieldset excludes controls except inside its first legend", () => {
    const choice = '<select name="lstDateFromMonth"><option value="9">9</option></select>';
    const extract = (markup: string) => extractMizuhoForm(form("ACCHST_04110B", markup));
    for (const markup of [
      `<fieldset disabled>${choice}</fieldset>`,
      `<fieldset disabled><legend>First</legend><legend>${choice}</legend></fieldset>`,
      `<fieldset disabled><fieldset><legend>${choice}</legend></fieldset></fieldset>`,
      `<fieldset disabled><legend><fieldset disabled>${choice}</fieldset></legend></fieldset>`,
    ]) {
      expect(() => extract(markup)).toThrow("unexpected-form-control");
    }
    for (const markup of [
      `<fieldset>${choice}</fieldset>`,
      `<fieldset disabled><legend>${choice}</legend></fieldset>`,
    ]) {
      expect(extract(markup).fields.lstDateFromMonth).toBe("9");
    }
  });
  test("an ordinary dropdown defaults to its first enabled option", () => {
    const controls = extractMizuhoForm(
      form(
        "ACCHST_04110B",
        '<select name="lstDateFromMonth"><optgroup disabled><option value="7">7</option></optgroup>' +
          '<option disabled value="8">8</option><option value="9">9</option></select>',
      ),
    );
    expect(controls.fields.lstDateFromMonth).toBe("9");
  });
  test("keeps the cut page as partial when a shorter period can't be read", async () => {
    const q = queued([html(accountHtml()), html(historyHtml(2))]);
    const result = await collectMizuho({ session: session(), fetcher: q.fetcher });
    // The first shorter read fails (nothing is scripted for it) and is not retried.
    expect(q.calls.map((call) => new URL(call.url).pathname)).toEqual([ACCOUNT, HISTORY, PERIOD]);
    expect(result.partial).toBe(true);
    expect(result.issues).toEqual(["read-network-error", "history-pagination-unverified"]);
    expect(result.failedUnits).toEqual([]);
    expect(result.artifacts.map((a) => [a.unitKey, a.partial])).toEqual([
      ["account-list", false],
      ["ordinary:001:1234567:page:1:1", true],
    ]);
  });
  test("retains account evidence when authentication expires before history", async () => {
    const q = queued([
      html(accountHtml()),
      html('<form name="LOGBNK_00000B"><input name="txbCustNo"></form>'),
    ]);
    const result = await collectMizuho({ session: session(), fetcher: q.fetcher });
    expect(result.partial).toBe(true);
    expect(result.artifacts).toHaveLength(1);
    expect(result.issues).toEqual(["authentication-required"]);
    expect(result.failedUnits).toEqual(["ordinary:001:1234567"]);
    expect(result.failedUnitCodes).toEqual({ "ordinary:001:1234567": "authentication-required" });
  });
  test("refreshes the list before each account and uses rediscovered row indexes", async () => {
    const q = queued([
      html(accountHtml(card() + card("001", "002-7654321"))),
      html(historyHtml()),
      html(accountHtml(card("000", "002-7654321") + card("001"), "rediscovery-token")),
      html(historyHtml(1, "7654321")),
    ]);
    const result = await collectMizuho({ session: session(), fetcher: q.fetcher });
    expect(result.histories).toHaveLength(2);
    const last = new URLSearchParams(String(q.calls[3]?.init.body));
    expect(last.get("_SUBINDEX")).toBe("0");
    expect(last.get("_TOKEN")).toBe("rediscovery-token");
  });
  test("retains the first account history when rediscovery drops a later account", async () => {
    const q = queued([
      html(accountHtml(card() + card("001", "002-7654321"))),
      html(historyHtml()),
      html(accountHtml(card(), "rediscovery-token")),
    ]);
    const result = await collectMizuho({ session: session(), fetcher: q.fetcher });
    expect(q.calls.map((call) => call.init.method)).toEqual(["POST", "POST", "POST"]);
    expect(q.calls.map((call) => new URL(call.url).pathname)).toEqual([ACCOUNT, HISTORY, ACCOUNT]);
    const refresh = new URLSearchParams(String(q.calls[2]?.init.body));
    expect(refresh.get("_FORMID")).toBe("ACCHST_04110B");
    expect(refresh.get("_SUBINDEX")).toBe("");
    expect(refresh.get("_TOKEN")).toBe("history-token");
    expect(result.partial).toBe(true);
    expect(result.issues).toEqual(["account-list-changed"]);
    expect(
      result.accounts.map((account) => `${account.branchCode}:${account.accountNumber}`),
    ).toEqual(["001:1234567", "002:7654321"]);
    expect(
      result.histories.map((history) => `${history.branchCode}:${history.accountNumber}`),
    ).toEqual(["001:1234567"]);
    expect(result.histories[0]?.transactions).toHaveLength(1);
    expect(result.histories[0]?.displayedRange).toEqual({ from: 1, to: 1, total: 1 });
    expect(result.failedUnits).toEqual(["ordinary:002:7654321"]);
    expect(result.artifacts.map((artifact) => artifact.artifactKey)).toEqual([
      "account-list.html",
      "ordinary/001-1234567/history/1-1.html",
    ]);
    expect(result.artifacts.map((artifact) => artifact.unitKey)).toEqual([
      "account-list",
      "ordinary:001:1234567:page:1:1",
    ]);
    expect(result.artifacts.every((artifact) => artifact.partial === false)).toBe(true);
  });
  test("retains the first account history when a later history authentication expires", async () => {
    const q = queued([
      html(accountHtml(card() + card("001", "002-7654321"))),
      html(historyHtml()),
      html(accountHtml(card("000", "002-7654321") + card("001"), "rediscovery-token")),
      html('<form name="LOGBNK_00000B"><input name="txbCustNo"></form>'),
    ]);
    const result = await collectMizuho({ session: session(), fetcher: q.fetcher });
    expect(q.calls.map((call) => call.init.method)).toEqual(["POST", "POST", "POST", "POST"]);
    expect(q.calls.map((call) => new URL(call.url).pathname)).toEqual([
      ACCOUNT,
      HISTORY,
      ACCOUNT,
      HISTORY,
    ]);
    const refresh = new URLSearchParams(String(q.calls[2]?.init.body));
    expect(refresh.get("_TOKEN")).toBe("history-token");
    expect(refresh.get("_SUBINDEX")).toBe("");
    const history = new URLSearchParams(String(q.calls[3]?.init.body));
    expect(history.get("_FORMID")).toBe("BALINQ_03010B");
    expect(history.get("_SUBINDEX")).toBe("0");
    expect(history.get("_TOKEN")).toBe("rediscovery-token");
    expect(result.partial).toBe(true);
    expect(result.issues).toEqual(["authentication-required"]);
    expect(
      result.accounts.map((account) => `${account.branchCode}:${account.accountNumber}`),
    ).toEqual(["001:1234567", "002:7654321"]);
    expect(
      result.histories.map((history) => `${history.branchCode}:${history.accountNumber}`),
    ).toEqual(["001:1234567"]);
    expect(result.histories[0]?.transactions).toHaveLength(1);
    expect(result.histories[0]?.displayedRange).toEqual({ from: 1, to: 1, total: 1 });
    expect(result.failedUnits).toEqual(["ordinary:002:7654321"]);
    expect(result.artifacts.map((artifact) => artifact.artifactKey)).toEqual([
      "account-list.html",
      "ordinary/001-1234567/history/1-1.html",
    ]);
    expect(result.artifacts.map((artifact) => artifact.unitKey)).toEqual([
      "account-list",
      "ordinary:001:1234567:page:1:1",
    ]);
    expect(result.artifacts.every((artifact) => artifact.partial === false)).toBe(true);
  });
  test("reports an account cap as partial and retains all discovery evidence", async () => {
    const q = queued([html(accountHtml(card() + card("001", "002-7654321"))), html(historyHtml())]);
    const result = await collectMizuho({ session: session(), fetcher: q.fetcher, maxAccounts: 1 });
    expect(result.accounts).toHaveLength(2);
    expect(result.histories).toHaveLength(1);
    expect(result.issues).toContain("account-limit");
    expect(result.failedUnits).toContain("ordinary:002:7654321");
    expect(result.failedUnitCodes["ordinary:002:7654321"]).toBe("account-limit");
  });
  test("does not guess account transitions when the observed read event is missing", async () => {
    const q = queued([html(accountHtml().replace("/BALINQ0301002B", "/BALINQ0301003B"))]);
    const result = await collectMizuho({ session: session(), fetcher: q.fetcher });
    expect(q.calls).toHaveLength(1);
    expect(result.partial).toBe(true);
    expect(result.artifacts).toHaveLength(1);
    expect(result.issues).toEqual(["invalid-account-read-event"]);
  });
  test.each([
    "https://example.com/servlet/MENSRV0100002B.do",
    `${ORIGIN}/servlet/TRANSFER0000001B.do`,
    `${ORIGIN}/servlet/LOGBNK0000000B.do`,
    `${ORIGIN}:444${ACCOUNT}`,
    `https://owner@web1.ib.mizuhobank.co.jp${ACCOUNT}`,
    `${ORIGIN}${ACCOUNT}?extra=private-secret`,
  ])("rejects redirects before forwarding cookies: %s", async (location) => {
    const q = queued([new Response(null, { status: 302, headers: { location } })]);
    await expect(collectMizuho({ session: session(), fetcher: q.fetcher })).rejects.toThrow(
      "read-redirect-rejected",
    );
    expect(q.calls).toHaveLength(1);
  });
  test("rejects repeated redirects and never retries", async () => {
    const q = queued([redirect(ACCOUNT), redirect(ACCOUNT)]);
    await expect(collectMizuho({ session: session(), fetcher: q.fetcher })).rejects.toThrow(
      "read-redirect-rejected",
    );
    expect(q.calls).toHaveLength(2);
  });
  test("bounds a fetch ignoring abort and does not expose its error", async () => {
    await expect(
      collectMizuho({ session: session(), timeoutMs: 5, fetcher: () => new Promise(() => {}) }),
    ).rejects.toThrow("collection-timeout");
    await expect(
      collectMizuho({
        session: session(),
        fetcher: async () => {
          throw new Error("private-cookie");
        },
      }),
    ).rejects.toThrow("read-network-error");
  });
  test("returns partial evidence on a stalled history response", async () => {
    let count = 0;
    const result = await collectMizuho({
      session: session(),
      timeoutMs: 10,
      fetcher: async () =>
        ++count === 1 ? html(accountHtml()) : await new Promise<Response>(() => {}),
    });
    expect(result.partial).toBe(true);
    expect(result.artifacts).toHaveLength(1);
    expect(result.issues).toContain("collection-timeout");
  });
  test("enforces byte bounds before parsing", async () => {
    await expect(
      collectMizuho({
        session: session(),
        fetcher: async () => html("x", { "content-length": String(1024 * 1024 + 1) }),
      }),
    ).rejects.toThrow("response-too-large");
    await expect(
      collectMizuho({ session: session(), fetcher: async () => html("x".repeat(1024 * 1024 + 1)) }),
    ).rejects.toThrow("response-too-large");
  });
  test("encodes existing non-ASCII form values as Shift_JIS and preserves selected controls", async () => {
    const initial = session();
    initial.form.fields.txbSearchWord = "検索";
    const q = queued([html(accountHtml()), html(historyHtml())]);
    await collectMizuho({ session: initial, fetcher: q.fetcher });
    const encoded = String(q.calls[0]?.init.body).split("txbSearchWord=")[1]!.split("&")[0]!;
    const bytes = Uint8Array.from(
      encoded.match(/%[0-9A-F]{2}/gu)!.map((value) => Number.parseInt(value.slice(1), 16)),
    );
    expect(iconv.decode(bytes, "shift_jis")).toBe("検索");
    expect(encoded).not.toContain("%E6");
    const controls = extractMizuhoForm(
      form(
        "ACCHST_04110B",
        '<select name="lstDateFromMonth"><option value="1">1</option><option selected value="2">2</option></select><input type="radio" name="rdoPopDate" value="a"><input checked type="radio" name="rdoPopDate" value="b">',
      ),
    );
    expect(controls.fields.lstDateFromMonth).toBe("2");
    expect(controls.fields.rdoPopDate).toBe("b");
  });
  test("rejects foreign cookie updates", async () => {
    await expect(
      collectMizuho({
        session: session(),
        fetcher: async () =>
          html(accountHtml(), { "set-cookie": "session=secret; Domain=example.com" }),
      }),
    ).rejects.toThrow("invalid-session-cookie-update");
  });
});

/**
 * A synthetic bank that answers the observed period selection: it lists the
 * first `pageSize` rows of the asked period, states the period's own total and
 * echoes the asked dates. `days` holds one `YYYYMMDD` per row, oldest first.
 */
function periodBank(
  days: readonly string[],
  pageSize: number,
  alter: (page: string, asked: { from: string; to: string }) => string = (page) => page,
) {
  const reads: string[] = [];
  let token = 0;
  const page = (from: string, to: string) => {
    const rows = days.filter((day) => day >= from && day <= to);
    const listed = rows.slice(0, pageSize);
    const part = (text: string, start: number, end: number) =>
      String(Number(text.slice(start, end)));
    const controls = periodControls({
      lstDateFromYear: part(from, 0, 4),
      lstDateFromMonth: part(from, 4, 6),
      lstDateFromDay: part(from, 6, 8),
      lstDateToYear: part(to, 0, 4),
      lstDateToMonth: part(to, 4, 6),
      lstDateToDay: part(to, 6, 8),
    });
    const body = listed.map((day, index) => {
      const id = String(index).padStart(3, "0");
      const position = String(days.indexOf(day) + index);
      return `<div class="box-row-tx-ditails"><div class="t1-1">${span(`txtTransCntnt_${id}`, `row ${position}`)}
        ${span(`txtDate_${id}`, `${part(day, 0, 4)}年${part(day, 4, 6)}月${part(day, 6, 8)}日`)}</div>
        <div class="t1-2"><span class="amount">+ 1<small>円</small></span>${span(`txtEachBal_${id}`, "1")}</div></div>`;
    });
    const range =
      rows.length === 0
        ? ""
        : `${span("txtDispDetails", `1&nbsp;-&nbsp;${String(listed.length)}&nbsp;件`)}${span("txtAllDispDetails", String(rows.length))}`;
    token += 1;
    return alter(
      form(
        "ACCHST_04110B",
        `${controls}${span("txtBrnch", "テスト支店")}${span("txtTransType", "普通")}${span("txtAccNo", "1234567")}${body.join("")}${range}`,
        `token-${String(token)}`,
      ),
      { from, to },
    );
  };
  return {
    reads,
    fetcher: async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      if (path === ACCOUNT) return html(accountHtml());
      if (path === HISTORY) return html(page("20260901", "20261110"));
      if (path !== PERIOD) throw new Error("unexpected synthetic call");
      const body = new URLSearchParams(String(init.body));
      const day = (edge: string) =>
        `${body.get(`lstDate${edge}Year`)}${body.get(`lstDate${edge}Month`)!.padStart(2, "0")}${body.get(`lstDate${edge}Day`)!.padStart(2, "0")}`;
      expect(body.get("_TOKEN")).toBe(`token-${String(token)}`);
      expect([body.get("rdoPopDate"), body.get("rdoPopDaw"), body.get("txbSearchWord")]).toEqual([
        "4",
        "0",
        "",
      ]);
      reads.push(`${day("From")}-${day("To")}`);
      return html(page(day("From"), day("To")));
    },
  };
}

describe("a history longer than one page (issue 1229)", () => {
  const PREFIX = "ordinary:001:1234567";

  test("is read as shorter periods that together hold every row", async () => {
    const days = ["20260901", "20260902", "20260930", "20261001", "20261001", "20261110"];
    const bank = periodBank(days, 2);
    const result = await collectMizuho({ session: session(), fetcher: bank.fetcher });
    expect(result.partial).toBe(false);
    expect(result.issues).toEqual([]);
    const pages = result.artifacts.slice(1);
    // The periods are in date order, next to each other, from the first to the last day.
    const periods = pages.map((page) => /:period:(\d{8}):(\d{8}):page:/u.exec(page.unitKey)!);
    expect(periods[0]![1]).toBe("20260901");
    expect(periods.at(-1)![2]).toBe("20261110");
    const next = (day: string) => {
      const date = new Date(`${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6)}T00:00:00Z`);
      date.setUTCDate(date.getUTCDate() + 1);
      return date.toISOString().slice(0, 10).replaceAll("-", "");
    };
    for (const [index, period] of periods.entries())
      if (index > 0) expect(period[1]).toBe(next(periods[index - 1]![2]!));
    const listed = pages.map((page) => (String(page.body).match(/id="txtDate_/gu) ?? []).length);
    expect(listed.reduce((sum, rows) => sum + rows, 0)).toBe(days.length);
    expect(Math.max(...listed)).toBe(2);
    // The cut first page is not kept beside them, and an empty period is stored as empty.
    expect(result.artifacts.some((a) => a.unitKey.startsWith(`${PREFIX}:page:`))).toBe(false);
    for (const [index, page] of pages.entries()) {
      const [, from, to] = periods[index]!;
      const rows = listed[index]!;
      expect(page.partial).toBe(false);
      expect(page.unitKey.endsWith(rows === 0 ? ":page:empty" : `:page:1:${String(rows)}`)).toBe(
        true,
      );
      expect(page.artifactKey).toBe(
        `ordinary/001-1234567/history/${from!}-${to!}/${rows === 0 ? "empty" : `1-${String(rows)}`}.html`,
      );
    }
    expect(bank.reads.length).toBeLessThan(20);
  });

  test("keeps the cut page and every period when one day alone does not fit", async () => {
    const bank = periodBank(["20260901", "20261001", "20261001", "20261001", "20261110"], 2);
    const result = await collectMizuho({ session: session(), fetcher: bank.fetcher });
    expect(result.issues).toEqual(["history-pagination-unverified"]);
    expect(result.partial).toBe(true);
    const partial = result.artifacts.filter((a) => a.partial).map((a) => a.unitKey);
    expect(partial).toEqual([`${PREFIX}:page:1:2`, `${PREFIX}:period:20261001:20261001:page:1:2`]);
    const complete = result.artifacts.filter((a) => !a.partial && a.unitKey.includes(":period:"));
    expect(complete.filter((a) => a.unitKey.endsWith(":page:1:1"))).toHaveLength(2);
  });

  test("does not call the periods complete when they do not add up to the first total", async () => {
    const bank = periodBank(["20260901", "20261001", "20261110"], 2, (page, asked) =>
      asked.from === "20260901" && asked.to === "20261110"
        ? page.replace('<span id="txtAllDispDetails">3', '<span id="txtAllDispDetails">4')
        : page,
    );
    const result = await collectMizuho({ session: session(), fetcher: bank.fetcher });
    expect(result.issues).toEqual(["history-pagination-unverified"]);
    expect(result.artifacts[1]).toMatchObject({ unitKey: `${PREFIX}:page:1:2`, partial: true });
    expect(result.artifacts.length).toBeGreaterThan(2);
  });

  test.each([
    [
      "echoes other dates",
      (page: string) => page.replace(/(name="lstDateToDay" value=")\d+/u, "$131"),
      "invalid-history-period",
    ],
    [
      "lists a row outside the period",
      (page: string) => page.replace(/2026年\d+月\d+日/u, "2026年8月31日"),
      "invalid-history-period",
    ],
  ] as const)("stops when a shorter period %s", async (_name, alter, code) => {
    const bank = periodBank(["20260901", "20260902", "20260903"], 2, (page, asked) =>
      asked.to === "20261110" ? page : alter(page),
    );
    const result = await collectMizuho({ session: session(), fetcher: bank.fetcher });
    expect(bank.reads).toHaveLength(1);
    expect(result.issues).toEqual([code, "history-pagination-unverified"]);
    expect(result.failedUnits).toEqual([]);
    expect(result.artifacts.map((a) => [a.unitKey, a.partial])).toEqual([
      ["account-list", false],
      [`${PREFIX}:page:1:2`, true],
    ]);
  });

  // A failed account would keep the whole run, balances included, from publishing.
  test.each(["the bank ends the session", "a read hangs until the run's deadline"] as const)(
    "reads every account first, so no account is lost when %s",
    async (ending) => {
      const cards = card("000") + card("001", "002-7654321");
      const calls: string[] = [];
      const answers = [
        accountHtml(cards),
        historyHtml(2),
        accountHtml(cards),
        historyHtml(1, "7654321"),
        accountHtml(cards),
        historyHtml(2),
      ];
      const result = await collectMizuho({
        session: session(),
        timeoutMs: 300,
        fetcher: async (url) => {
          calls.push(new URL(url).pathname);
          const answer = answers.shift();
          if (answer !== undefined) return html(answer);
          if (ending === "the bank ends the session") return html("<html><p>login</p></html>");
          return await new Promise<Response>(() => {});
        },
      });
      expect(calls).toEqual([ACCOUNT, HISTORY, ACCOUNT, HISTORY, ACCOUNT, HISTORY, PERIOD]);
      expect(result.histories.map((history) => history.accountNumber)).toEqual([
        "1234567",
        "7654321",
      ]);
      expect(result.failedUnits).toEqual([]);
      expect(result.issues.at(-1)).toBe("history-pagination-unverified");
      expect(result.issues).toHaveLength(2);
      expect(result.artifacts.map((a) => [a.unitKey, a.partial])).toEqual([
        ["account-list", false],
        ["ordinary:001:1234567:page:1:1", true],
        ["ordinary:002:7654321:page:1:1", false],
      ]);
    },
  );

  test("stops at the read limit", async () => {
    const days = Array.from({ length: 71 }, (_, index) =>
      new Date(Date.UTC(2026, 8, 1 + index)).toISOString().slice(0, 10).replaceAll("-", ""),
    );
    const bank = periodBank(days, 1);
    const result = await collectMizuho({ session: session(), fetcher: bank.fetcher });
    expect(bank.reads).toHaveLength(40);
    expect(result.issues).toEqual(["history-pagination-unverified"]);
  });
});

describe("private session boundary", () => {
  test("strictly validates owner session JSON and normalizes default port", () => {
    expect(parseSession(JSON.stringify({ ...session(), origin: ORIGIN + ":443" })).origin).toBe(
      ORIGIN,
    );
    expect(() =>
      parseSession(JSON.stringify({ ...session(), password: "private-secret" })),
    ).toThrow("invalid-session-json");
    expect(() => parseSession("private-secret")).toThrow("invalid-session-json");
    expect(() =>
      parseSession(JSON.stringify({ ...session(), origin: "https://example.com" })),
    ).toThrow("invalid-session-origin");
    expect(() =>
      parseSession(JSON.stringify({ ...session(), cookies: "a=x\r\nprivate-secret" })),
    ).toThrow("invalid-session-cookies");
    expect(safeMizuhoErrorCode(new Error("private-secret"))).toBe("internal-error");
    expect(safeMizuhoErrorCode(new MizuhoParseError("unrecognized-empty-state"))).toBe(
      "parse-unrecognized-empty-state",
    );
    expect(safeMizuhoErrorCode(new MizuhoParseError("private-secret"))).toBe("internal-error");
  });
  test("lists every code the shared Mizuho HTML parser throws", () => {
    const source = readFileSync(
      new URL("../../../packages/parsers/src/parsers/mizuho-html.ts", import.meta.url),
      "utf8",
    );
    const thrown = new Set(
      [
        ...source.matchAll(/fail\("([a-z-]+)"\)/gu),
        ...source.matchAll(/,\s*"([a-z]+(?:-[a-z]+)+)",?\s*\)/gu),
      ].map((m) => m[1]!),
    );
    expect([...thrown].sort()).toEqual([...MIZUHO_HTML_ERROR_CODES].sort());
  });
  test("stores the observed empty history page as one complete empty page", async () => {
    // Issue 1145: the account header with no transaction block at all.
    const empty = form(
      "ACCHST_04110B",
      `${periodControls()}<div>${span("txtBrnch", "テスト支店")}</div><div>${span("txtTransType", "普通")}${span("txtAccNo", "1234567")}</div>
      <div><span class="amount"><small>円</small></span></div>`,
      "history-token",
    );
    const q = queued([html(accountHtml()), html(empty)]);
    const result = await collectMizuho({ session: session(), fetcher: q.fetcher });
    expect(result.partial).toBe(false);
    expect(result.issues).toEqual([]);
    expect(result.failedUnits).toEqual([]);
    expect(result.histories).toMatchObject([{ state: "empty", transactions: [] }]);
    expect(
      result.artifacts.map((artifact) => [
        artifact.artifactKey,
        artifact.unitKey,
        artifact.partial,
      ]),
    ).toEqual([
      ["account-list.html", "account-list", false],
      ["ordinary/001-1234567/history/empty.html", "ordinary:001:1234567:page:empty", false],
    ]);
    expect(result.artifacts[1]?.body).not.toContain("history-token");
  });
  test("keeps a history page the parser refuses and names the parser's check", async () => {
    // A displayed range with no rows is neither the listed nor the observed empty page.
    const refused = form(
      "ACCHST_04110B",
      `${periodControls()}${span("txtBrnch", "テスト支店")}${span("txtTransType", "普通")}${span("txtAccNo", "1234567")}
      ${span("txtDispDetails", "0&nbsp;-&nbsp;0&nbsp;件")}${span("txtAllDispDetails", "0")}`,
      "history-token",
    );
    const q = queued([html(accountHtml()), html(refused)]);
    const result = await collectMizuho({ session: session(), fetcher: q.fetcher });
    expect(result.partial).toBe(true);
    expect(result.issues).toEqual(["parse-unrecognized-empty-state"]);
    expect(result.failedUnits).toEqual(["ordinary:001:1234567"]);
    expect(result.failedUnitCodes).toEqual({
      "ordinary:001:1234567": "parse-unrecognized-empty-state",
    });
    expect(result.artifacts.map((artifact) => [artifact.unitKey, artifact.partial])).toEqual([
      ["account-list", false],
      ["ordinary:001:1234567:page:unparsed", true],
    ]);
    expect(result.artifacts[1]?.artifactKey).toBe("ordinary/001-1234567/history/unparsed.html");
    expect(result.artifacts[1]?.body).not.toContain("history-token");
  });
  test("rejects credential fields and duplicate state instead of submitting them", () => {
    const invalid = session();
    invalid.form.fields.PASSWD_LoginPwdInput = "private-secret";
    expect(() => parseSession(JSON.stringify(invalid))).toThrow("invalid-form-state");
    expect(() =>
      extractMizuhoForm(form("ACCHST_04110B", '<input name="_TOKEN" value="private-secret">')),
    ).toThrow("duplicate-form-control");
  });
});

describe("statement files (ADR 0136)", () => {
  const CSV = "/servlet/ACCHST0411003B.do";
  const PDF = "/servlet/ACCHST0411004B.do";
  // Synthetic file shaped like the observed empty-window CSV: the preamble
  // labels, a blank line, the column header and the no-rows line.
  const csvText = [
    "支店名,テスト支店",
    "支店番号,001",
    "取引種類,普通",
    "口座番号,1234567",
    "現在残高,0",
    "引出可能残高,0",
    "照会期間開始日付,2026.09.01",
    "照会期間終了日付,2026.11.10",
    "入払区分,全て",
    "明細件数,0",
    "ダウンロード日時,2026.11.10 00:00",
    "",
    "明細通番,日付,お引出金額,お預入金額,残高,お取引内容",
    "ご指定された照会期間のお取引明細はありません。",
    "",
    "※テスト",
    "",
  ].join("\r\n");
  const csvBytes = () => new Uint8Array(iconv.encode(csvText, "shift_jis"));
  const pdfBytes = () => new TextEncoder().encode("%PDF-1.4\nsynthetic\n%%EOF\n");
  const file = (bytes: Uint8Array, name: string, extra: Record<string, string> = {}) =>
    new Response(new Blob([new Uint8Array(bytes)]), {
      headers: {
        "content-type": "application/octet-stream",
        "content-disposition": `attachment; filename="${name}"`,
        ...extra,
      },
    });
  const collect = (responses: Response[], options: { timeoutMs?: number } = {}) => {
    const q = queued(responses);
    return {
      q,
      result: collectWithStatements({ session: session(), fetcher: q.fetcher, ...options }),
    };
  };

  test("downloads the observed CSV and PDF with the history page's state and keeps them byte for byte", async () => {
    const csv = csvBytes();
    const pdf = pdfBytes();
    const { q, result: pending } = collect([
      html(accountHtml()),
      html(historyHtml()),
      file(csv, "statement.csv", { "set-cookie": "JSESSIONID=after-csv; Path=/; Secure" }),
      file(pdf, "statement.pdf"),
    ]);
    const result = await pending;
    expect(result.partial).toBe(false);
    expect(result.statementIssues).toEqual([]);
    expect(q.calls.map((call) => [new URL(call.url).pathname, call.init.method])).toEqual([
      [ACCOUNT, "POST"],
      [HISTORY, "POST"],
      [CSV, "POST"],
      [PDF, "POST"],
    ]);
    for (const call of q.calls.slice(2)) {
      expect(call.init.redirect).toBe("manual");
      expect(Object.fromEntries(new URLSearchParams(String(call.init.body)))).toMatchObject({
        _FORMID: "ACCHST_04110B",
        _TOKEN: "history-token",
        _TARGETID: "frame",
        _SUBINDEX: "",
        rdoPopDate: "4",
        lstDateFromMonth: "9",
        lstDateToDay: "10",
      });
    }
    expect(q.calls[3]?.init.headers).toMatchObject({ cookie: "JSESSIONID=after-csv" });
    expect(result.artifacts.slice(2)).toEqual([
      {
        artifactKey: "ordinary/001-1234567/statement/20260901-20261110.csv",
        unitKey: "ordinary:001:1234567:statement-csv:20260901:20261110",
        dataset: "mizuho-ordinary-statement-csv",
        body: csv,
        mediaType: "text/csv",
        partial: false,
      },
      {
        artifactKey: "ordinary/001-1234567/statement/20260901-20261110.pdf",
        unitKey: "ordinary:001:1234567:statement-pdf:20260901:20261110",
        dataset: "mizuho-ordinary-statement-pdf",
        body: pdf,
        mediaType: "application/pdf",
        partial: false,
      },
    ]);
    // The download does not navigate: the page's form state stays current.
    expect(result.session.form.fields._TOKEN).toBe("history-token");
  });

  test("keeps the next account's reads working after an account's downloads", async () => {
    const { q, result: pending } = collect([
      html(accountHtml(card("000") + card("001", "002-7654321"))),
      html(historyHtml()),
      file(csvBytes(), "a.csv"),
      file(pdfBytes(), "a.pdf"),
      html(accountHtml(card("000") + card("001", "002-7654321"), "second-list-token")),
      html(historyHtml(1, "7654321")),
      file(csvBytes(), "b.csv"),
      file(pdfBytes(), "b.pdf"),
    ]);
    const result = await pending;
    expect(result.partial).toBe(false);
    expect(new URLSearchParams(String(q.calls[4]!.init.body)).get("_TOKEN")).toBe("history-token");
    expect(result.artifacts.map((a) => a.artifactKey)).toEqual([
      "account-list.html",
      "ordinary/001-1234567/history/1-1.html",
      "ordinary/001-1234567/statement/20260901-20261110.csv",
      "ordinary/001-1234567/statement/20260901-20261110.pdf",
      "ordinary/002-7654321/history/1-1.html",
      "ordinary/002-7654321/statement/20260901-20261110.csv",
      "ordinary/002-7654321/statement/20260901-20261110.pdf",
    ]);
  });

  test.each([
    ["an HTML page", () => html("<p>error</p>"), "statement-unexpected-response"],
    [
      "an inline file",
      () => file(pdfBytes(), "x.pdf", { "content-disposition": "inline" }),
      "statement-unexpected-response",
    ],
    ["a CSV file name", () => file(pdfBytes(), "x.csv"), "statement-unexpected-response"],
    ["a redirect", () => redirect(PDF), "statement-http-error"],
    ["a server error", () => new Response("x", { status: 500 }), "statement-http-error"],
    [
      "a non-PDF body",
      () => file(new TextEncoder().encode("<html>"), "x.pdf"),
      "statement-invalid-pdf",
    ],
    [
      "an oversized declared length",
      () => file(pdfBytes(), "x.pdf", { "content-length": String(2 * 1024 * 1024 + 1) }),
      "statement-too-large",
    ],
    [
      "an oversized body",
      () => file(new Uint8Array([...pdfBytes(), ...new Uint8Array(2 * 1024 * 1024)]), "x.pdf"),
      "statement-too-large",
    ],
  ])("refuses %s as a PDF without failing the account", async (_name, response, code) => {
    const { result: pending } = collect([
      html(accountHtml()),
      html(historyHtml()),
      file(csvBytes(), "x.csv"),
      response(),
    ]);
    const result = await pending;
    expect(result.partial).toBe(false);
    expect(result.failedUnits).toEqual([]);
    expect(result.issues).toEqual([]);
    expect(result.statementIssues).toEqual([code]);
    expect(result.histories).toHaveLength(1);
    expect(result.artifacts.map((a) => a.mediaType)).toEqual([
      "text/html",
      "text/html",
      "text/csv",
    ]);
  });

  test.each([
    [
      "no column header",
      csvText.replace("明細通番,日付,お引出金額,お預入金額,残高,お取引内容", "x"),
    ],
    ["another first label", csvText.replace("支店名,", "x,")],
  ])("refuses a CSV with %s", async (_name, text) => {
    const { result: pending } = collect([
      html(accountHtml()),
      html(historyHtml()),
      file(new Uint8Array(iconv.encode(text, "shift_jis")), "x.csv"),
      file(pdfBytes(), "x.pdf"),
    ]);
    const result = await pending;
    expect(result.statementIssues).toEqual(["statement-invalid-csv"]);
    expect(result.artifacts.map((a) => a.mediaType)).toEqual([
      "text/html",
      "text/html",
      "application/pdf",
    ]);
  });

  test("stops every later download after a transport failure", async () => {
    const two = card("000") + card("001", "002-7654321");
    const q = queued([
      html(accountHtml(two)),
      html(historyHtml()),
      html(accountHtml(two, "second-list-token")),
      html(historyHtml(1, "7654321")),
    ]);
    const paths: string[] = [];
    const result = await collectWithStatements({
      session: session(),
      fetcher: async (url, init) => {
        paths.push(new URL(url).pathname);
        if (new URL(url).pathname === CSV) throw new Error("synthetic network failure");
        return q.fetcher(url, init);
      },
    });
    expect(result.partial).toBe(false);
    expect(result.histories).toHaveLength(2);
    expect(result.statementIssues).toEqual([
      "statement-network-error",
      "statement-skipped-budget",
      "statement-skipped-budget",
      "statement-skipped-budget",
    ]);
    expect(paths).toEqual([ACCOUNT, HISTORY, CSV, ACCOUNT, HISTORY]);
  });

  test("keeps the PDF after a CSV with unexpected content", async () => {
    const { q, result: pending } = collect([
      html(accountHtml()),
      html(historyHtml()),
      file(new TextEncoder().encode("x"), "x.csv"),
      file(pdfBytes(), "x.pdf"),
    ]);
    const result = await pending;
    expect(q.calls.map((call) => new URL(call.url).pathname)).toEqual([ACCOUNT, HISTORY, CSV, PDF]);
    expect(result.statementIssues).toEqual(["statement-invalid-csv"]);
    expect(result.artifacts.map((a) => a.mediaType)).toEqual([
      "text/html",
      "text/html",
      "application/pdf",
    ]);
  });

  test("times a hanging download out on its own bound and keeps the next account's reads", async () => {
    const two = card("000") + card("001", "002-7654321");
    const q = queued([
      html(accountHtml(two)),
      html(historyHtml()),
      html(accountHtml(two, "second-list-token")),
      html(historyHtml(1, "7654321")),
    ]);
    const hang = (init: RequestInit) =>
      new Promise<Response>((_, reject) =>
        init.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
      );
    const started = Date.now();
    const result = await collectWithStatements({
      session: session(),
      timeoutMs: 1_000,
      statementLimits: { timeoutMs: 100, reserveMs: 200 },
      fetcher: async (url, init) =>
        new URL(url).pathname === CSV ? hang(init) : q.fetcher(url, init),
    });
    expect(Date.now() - started).toBeLessThan(900);
    expect(result.partial).toBe(false);
    expect(result.failedUnits).toEqual([]);
    expect(result.histories).toHaveLength(2);
    expect(result.statementIssues[0]).toBe("statement-timeout");
  });

  test("times out a body that stops arriving", async () => {
    const stalled = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(pdfBytes());
        },
      }),
      {
        headers: {
          "content-type": "application/octet-stream",
          "content-disposition": 'attachment; filename="x.csv"',
        },
      },
    );
    const result = await collectWithStatements({
      session: session(),
      timeoutMs: 1_000,
      statementLimits: { timeoutMs: 100, reserveMs: 200 },
      fetcher: queued([html(accountHtml()), html(historyHtml()), stalled]).fetcher,
    });
    expect(result.partial).toBe(false);
    expect(result.statementIssues).toEqual(["statement-timeout", "statement-skipped-budget"]);
  });

  test("leaves the later accounts' reserve untouched", async () => {
    // A 500 ms run with 300 ms reserved per account: the first of two accounts
    // would need 600 ms to start a download, the last one only 300 ms.
    const two = card("000") + card("001", "002-7654321");
    const q = queued([
      html(accountHtml(two)),
      html(historyHtml()),
      html(accountHtml(two, "second-list-token")),
      html(historyHtml(1, "7654321")),
      file(csvBytes(), "x.csv"),
      file(pdfBytes(), "x.pdf"),
    ]);
    const result = await collectWithStatements({
      session: session(),
      timeoutMs: 500,
      statementLimits: { timeoutMs: 100, reserveMs: 300 },
      fetcher: q.fetcher,
    });
    expect(result.histories).toHaveLength(2);
    expect(q.calls.map((call) => new URL(call.url).pathname)).toEqual([
      ACCOUNT,
      HISTORY,
      ACCOUNT,
      HISTORY,
      CSV,
      PDF,
    ]);
    expect(result.statementIssues).toEqual([
      "statement-skipped-budget",
      "statement-skipped-budget",
    ]);
    expect(result.artifacts.map((a) => a.artifactKey).slice(-2)).toEqual([
      "ordinary/002-7654321/statement/20260901-20261110.csv",
      "ordinary/002-7654321/statement/20260901-20261110.pdf",
    ]);
  });

  test("downloads with the refreshed state after the period read", async () => {
    const { q, result: pending } = collect([
      html(accountHtml()),
      html(historyHtml(1, "1234567", { rdoPopDate: "0" })),
      html(
        historyHtml().replace(
          'name="_TOKEN" type="hidden" value="history-token"',
          'name="_TOKEN" type="hidden" value="period-token"',
        ),
      ),
      file(csvBytes(), "x.csv"),
      file(pdfBytes(), "x.pdf"),
    ]);
    const result = await pending;
    expect(result.statementIssues).toEqual([]);
    expect(q.calls.map((call) => new URL(call.url).pathname)).toEqual([
      ACCOUNT,
      HISTORY,
      PERIOD,
      CSV,
      PDF,
    ]);
    for (const call of q.calls.slice(3))
      expect(new URLSearchParams(String(call.init.body)).get("_TOKEN")).toBe("period-token");
  });

  test("downloads the files of a cut history while its page still shows the whole period", async () => {
    const { q, result: pending } = collect([
      html(accountHtml()),
      html(historyHtml(2)),
      file(csvBytes(), "x.csv"),
      file(pdfBytes(), "x.pdf"),
    ]);
    const result = await pending;
    expect(result.statementIssues).toEqual([]);
    expect(q.calls.map((call) => new URL(call.url).pathname)).toEqual([
      ACCOUNT,
      HISTORY,
      CSV,
      PDF,
      PERIOD,
    ]);
    for (const call of q.calls.slice(2, 4))
      expect(new URLSearchParams(String(call.init.body)).get("lstDateFromMonth")).toBe("9");
  });

  test("skips the files of a cut history when its shorter reads need the time", async () => {
    const { q, result: pending } = collect([html(accountHtml()), html(historyHtml(2))], {
      timeoutMs: 30_000,
    });
    const result = await pending;
    expect(q.calls.map((call) => new URL(call.url).pathname)).toEqual([ACCOUNT, HISTORY, PERIOD]);
    expect(result.statementIssues).toEqual([
      "statement-skipped-budget",
      "statement-skipped-budget",
    ]);
  });

  test("skips downloads when the run budget is low, so HTML reads keep priority", async () => {
    const { q, result: pending } = collect([html(accountHtml()), html(historyHtml())], {
      timeoutMs: 15_000,
    });
    const result = await pending;
    expect(q.calls).toHaveLength(2);
    expect(result.partial).toBe(false);
    expect(result.statementIssues).toEqual([
      "statement-skipped-budget",
      "statement-skipped-budget",
    ]);
    expect(result.artifacts).toHaveLength(2);
  });

  test("downloads nothing for an account whose history failed", async () => {
    const { q, result: pending } = collect([
      html(accountHtml()),
      html('<form name="LOGBNK_00000B"><input name="txbCustNo"></form>'),
    ]);
    const result = await pending;
    expect(q.calls).toHaveLength(2);
    expect(result.statementIssues).toEqual([]);
  });
});
