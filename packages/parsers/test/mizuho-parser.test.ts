import { describe, expect, test } from "bun:test";
import {
  MizuhoParseError,
  parseAccountPage,
  parseHistoryPage,
  sanitizeMizuhoPage,
} from "../src/parsers/mizuho-html.ts";
import { mizuhoAccountList, mizuhoOrdinaryHistory } from "../src/parsers/mizuho.ts";
import { PARSERS } from "../src/parsers/registry.ts";
import type { ArtifactMeta, Parser } from "../src/types.ts";
import {
  mizuhoAccountCard,
  mizuhoAccountHtml,
  mizuhoEmptyHistoryHtml,
  mizuhoHistoryHtml,
  mizuhoHistoryRow,
} from "./mizuho-fixture.ts";

const account = () => parseAccountPage(mizuhoAccountHtml()).accounts[0]!;
function meta(history = false, from = 1, to = 1): ArtifactMeta {
  return {
    id: 1,
    sourceId: "mizuho-bank",
    runStatus: "success",
    runFailureCount: 0,
    dataset: history ? "mizuho-ordinary-history-html" : "mizuho-account-list-html",
    artifactKey: history ? `ordinary/001-1234567/history/${from}-${to}.html` : "account-list.html",
    fetchUnitKey: history ? `ordinary:001:1234567:page:${from}:${to}` : "account-list",
    url: null,
    mime: "text/html",
    fetchedAt: "2026-09-13T06:11:00.000Z",
    sha256: "0".repeat(64),
  };
}
/** The stored empty page: `ordinary/<branch>-<account>/history/empty.html`, unit `…:page:empty`. */
const emptyMeta = (): ArtifactMeta => ({
  ...meta(true),
  artifactKey: "ordinary/001-1234567/history/empty.html",
  fetchUnitKey: "ordinary:001:1234567:page:empty",
});
const run = (parser: Parser, html: string, artifact = meta()) =>
  parser.parse(new TextEncoder().encode(html), artifact);
function rejects(fn: () => unknown, code: string): void {
  expect(fn).toThrow(MizuhoParseError);
  expect(fn).toThrow(code);
}

describe("Mizuho typed HTML readers", () => {
  test("ordinary account discovery preserves separate branch/account identities", () => {
    const result = parseAccountPage(
      mizuhoAccountHtml(mizuhoAccountCard() + mizuhoAccountCard("001", "002-7654321")),
    );
    expect(result.accounts).toHaveLength(2);
    expect(result.accounts[0]).toMatchObject({
      branchCode: "001",
      accountNumber: "1234567",
      currency: "JPY",
      balanceYen: "1234",
    });
  });
  test.each(["12,34", "1.25", "NaN", "1,234 円", "１,２３４", "", "01"])(
    "rejects malformed yen %s",
    (money) => {
      rejects(
        () => parseAccountPage(mizuhoAccountHtml().replaceAll("1,234", money)),
        "invalid-yen-amount",
      );
    },
  );
  test("reads the ordinary accounts beside a card of another kind and counts it", () => {
    const other = '<button class="btn-account"><span id="txtAccType_001">定期預金</span></button>';
    const page = parseAccountPage(mizuhoAccountHtml(mizuhoAccountCard() + other));
    expect(page.accounts.map((account) => account.sourceIndex)).toEqual(["000"]);
    expect(page.otherAccountCount).toBe(1);
    // Listed outside the observed kind of card.
    const elsewhere = mizuhoAccountCard() + '<div><span id="txtAccType_001">定期預金</span></div>';
    expect(parseAccountPage(mizuhoAccountHtml(elsewhere)).otherAccountCount).toBe(1);
    const parsed = run(mizuhoAccountList, mizuhoAccountHtml(mizuhoAccountCard() + other), meta());
    expect(parsed.observations).toHaveLength(2);
    expect(parsed.warnings).toEqual(["mizuho_other_account_kind_not_read"]);
    // A card that states no kind is still refused.
    for (const card of [other.replace("定期預金", ""), other.replace("txtAccType_001", "x")])
      expect(() => parseAccountPage(mizuhoAccountHtml(mizuhoAccountCard() + card))).toThrow(
        MizuhoParseError,
      );
  });
  test("rejects unsupported kind, missing identity, duplicate rows and auth/error/empty pages", () => {
    rejects(
      () => parseAccountPage(mizuhoAccountHtml().replace("普通預金", "定期預金")),
      "unsupported-account-kind",
    );
    rejects(
      () => parseAccountPage(mizuhoAccountHtml().replace("txtAccNo_000", "txtAccNo_001")),
      "missing-or-duplicate-field",
    );
    rejects(
      () => parseAccountPage(mizuhoAccountHtml(mizuhoAccountCard() + mizuhoAccountCard())),
      "duplicate-row-index",
    );
    rejects(
      () => parseAccountPage('<form name="LOGBNK_00000B"></form>'),
      "authentication-required",
    );
    rejects(() => parseAccountPage("<p>50010</p>"), "unrecognized-page");
    rejects(() => parseAccountPage(mizuhoAccountHtml("")), "unrecognized-empty-state");
  });
  test("selects signed movement, not balance, and deduplicates responsive balance only", () => {
    const result = parseHistoryPage(mizuhoHistoryHtml(), account());
    expect(result.transactions).toEqual([
      {
        sourceIndex: "000",
        date: "2026-09-01",
        description: "テスト入金 & fixture",
        amountYen: "1",
        balanceAfterYen: "1234",
      },
    ]);
    rejects(
      () => parseHistoryPage(mizuhoHistoryHtml().replace("1,234", "1,235"), account()),
      "conflicting-responsive-balances",
    );
  });
  test("checks account, amount sign, date and exact displayed count", () => {
    rejects(
      () => parseHistoryPage(mizuhoHistoryHtml().replace("1234567", "7654321"), account()),
      "account-mismatch",
    );
    rejects(
      () => parseHistoryPage(mizuhoHistoryHtml(mizuhoHistoryRow("000", "1")), account()),
      "invalid-yen-amount",
    );
    rejects(
      () =>
        parseHistoryPage(mizuhoHistoryHtml().replace("2026年9月1日", "2026年2月29日"), account()),
      "invalid-transaction-date",
    );
    rejects(
      () => parseHistoryPage(mizuhoHistoryHtml(mizuhoHistoryRow(), "1 - 2 件", "2"), account()),
      "inconsistent-row-count",
    );
    rejects(
      () => parseHistoryPage(mizuhoHistoryHtml("", "0 - 0 件", "0"), account()),
      "unrecognized-empty-state",
    );
  });
  test("reads the observed empty page as an explicit empty state, not a range", () => {
    expect(parseHistoryPage(mizuhoEmptyHistoryHtml(), account())).toEqual({
      source: "mizuho",
      currency: "JPY",
      accountType: "ordinary-deposit",
      branchCode: "001",
      accountNumber: "1234567",
      state: "empty",
      displayedRange: null,
      hasMore: false,
      transactions: [],
    });
    expect(parseHistoryPage(mizuhoHistoryHtml(), account()).state).toBe("listed");
    // The collector stores the sanitized page; the empty shape survives it unchanged.
    expect(sanitizeMizuhoPage(mizuhoEmptyHistoryHtml())).toBe(mizuhoEmptyHistoryHtml());
  });
  test("refuses an empty page that still carries part of a transaction block", () => {
    const withBlock = (fragment: string) =>
      mizuhoEmptyHistoryHtml().replace("</form>", `${fragment}</form>`);
    for (const fragment of [
      '<span id="txtDispDetails">0 - 0 件</span>',
      '<span id="txtAllDispDetails">0</span>',
      '<div class="t1-2"><span class="amount">+ 1<small>円</small></span></div>',
      '<span id="txtTransCntnt_000">テスト入金</span>',
      '<span id="txtDate_000">2026年9月1日</span>',
      '<span id="txtEachBal_000">1,234</span>',
      // Rows whose markers changed still leave a figure in an amount, or another field.
      '<div><span class="amount">+ 1<small>円</small></span></div>',
      '<span class="amount">1,234</span>',
      '<span id="txtAccType_000">普通預金</span>',
      '<button class="btn-account"><span>x</span></button>',
    ])
      rejects(() => parseHistoryPage(withBlock(fragment), account()), "unrecognized-empty-state");
    // Identity is still checked first, and a page that is neither shape is still refused.
    rejects(
      () => parseHistoryPage(mizuhoEmptyHistoryHtml().replace("1234567", "7654321"), account()),
      "account-mismatch",
    );
    rejects(
      () => parseHistoryPage(mizuhoEmptyHistoryHtml().replace(">普通<", ">貯蓄<"), account()),
      "unsupported-account-kind",
    );
    rejects(
      () =>
        parseHistoryPage(
          mizuhoEmptyHistoryHtml().replace('<span id="txtAccNo">1234567</span>', ""),
          account(),
        ),
      "missing-or-duplicate-field",
    );
  });
});

describe("Mizuho provider-capture sanitization", () => {
  test("drops hidden and unknown text even nested inside preserved amounts", () => {
    const html = mizuhoHistoryHtml().replace(
      "<small>円</small>",
      '<span hidden>private-secret</span><span style="display:none">private-secret</span><small>円</small>',
    );
    const sanitized = sanitizeMizuhoPage(html);
    expect(sanitized).not.toContain("private-secret");
    expect(parseHistoryPage(sanitized, account()).transactions[0]?.amountYen).toBe("1");
  });
  test.each([mizuhoAccountHtml(), mizuhoHistoryHtml()])(
    "removes auth inputs, executable content, URLs and event attributes",
    (original) => {
      const poisoned = original
        .replace("<form ", '<form action="https://secret.example/token" onclick="private-secret" ')
        .replace(
          "</form>",
          '<input type="hidden" name="_TOKEN" value="private-secret"><script>private-secret</script><style>private-secret</style><a href="https://secret.example">private-secret</a></form>',
        );
      const result = sanitizeMizuhoPage(poisoned);
      for (const forbidden of [
        "private-secret",
        "https:",
        "input",
        "script",
        "style",
        "onclick",
        "action=",
        "_TOKEN",
      ])
        expect(result).not.toContain(forbidden);
      expect(result).toContain('charset="utf-8"');
      if (original.includes("BALINQ_03010B"))
        expect(parseAccountPage(result)).toEqual(parseAccountPage(original));
      else
        expect(parseHistoryPage(result, account())).toEqual(parseHistoryPage(original, account()));
      expect(sanitizeMizuhoPage(result)).toBe(result);
    },
  );
});

describe("Mizuho registered observation parsers", () => {
  test("registry routes only matching source, dataset, artifact and successful unit", () => {
    expect(PARSERS.filter((p) => p.accepts(meta())).map((p) => p.name)).toEqual([
      "mizuho-account-list",
    ]);
    expect(PARSERS.filter((p) => p.accepts(meta(true))).map((p) => p.name)).toEqual([
      "mizuho-ordinary-history",
    ]);
    expect(
      PARSERS.filter((p) => p.accepts({ ...meta(), dataset: null })).map((p) => p.name),
    ).toEqual(["mizuho-account-list"]);
    expect(
      PARSERS.filter((p) => p.accepts({ ...meta(true), dataset: null })).map((p) => p.name),
    ).toEqual(["mizuho-ordinary-history"]);
    expect(mizuhoAccountList.accepts({ ...meta(), sourceId: "smbc-bank" })).toBe(false);
    expect(
      mizuhoOrdinaryHistory.accepts({ ...meta(true), fetchUnitKey: "ordinary/001-1234567" }),
    ).toBe(false);
    expect(PARSERS.filter((p) => p.accepts(emptyMeta())).map((p) => p.name)).toEqual([
      "mizuho-ordinary-history",
    ]);
    // The empty unit and its key go together; the kept unparsed page stays unparsed.
    expect(
      mizuhoOrdinaryHistory.accepts({
        ...emptyMeta(),
        artifactKey: "ordinary/001-1234567/history/1-1.html",
      }),
    ).toBe(false);
    expect(
      mizuhoOrdinaryHistory.accepts({
        ...meta(true),
        fetchUnitKey: "ordinary:001:1234567:page:1:1",
      }),
    ).toBe(true);
    expect(
      PARSERS.filter((p) =>
        p.accepts({
          ...meta(true),
          artifactKey: "ordinary/001-1234567/history/unparsed.html",
          fetchUnitKey: "ordinary:001:1234567:page:unparsed",
        }),
      ),
    ).toEqual([]);
    rejects(
      () =>
        run(mizuhoAccountList, mizuhoAccountHtml(), {
          ...meta(),
          runStatus: "partial",
          runFailureCount: 1,
        }),
      "unsuccessful-fetch-unit",
    );
  });
  test("emits current and available balances without floating-point rounding", () => {
    const result = run(
      mizuhoAccountList,
      mizuhoAccountHtml().replaceAll("1,234", "9,007,199,254,740,993"),
    );
    expect(result.observations).toHaveLength(2);
    expect(result.observations[0]).toMatchObject({
      kind: "balance",
      metric: "account_balance",
      sourceAccount: "mizuho-bank:ordinary:001:1234567",
      amountText: "9007199254740993",
      amountScale: 0,
      instrument: "JPY",
    });
    expect(result.observations[0]).not.toHaveProperty("amountMinor");
    expect(result.observations[1]).toMatchObject({ metric: "available_balance" });
  });
  test("preserves duplicate transactions with distinct content-occurrence IDs", () => {
    const result = run(
      mizuhoOrdinaryHistory,
      mizuhoHistoryHtml(mizuhoHistoryRow() + mizuhoHistoryRow("001"), "1 - 2 件", "3"),
      meta(true, 1, 2),
    );
    expect(result.observations).toHaveLength(2);
    const ids = result.observations.map((o) => (o.kind === "transaction" ? o.externalId : ""));
    expect(new Set(ids).size).toBe(2);
    expect(result.coverage?.[0]).toMatchObject({
      scopeKey: "mizuho-bank/mizuho-ordinary-history-html/unit=ordinary:001:1234567:page:1:2",
      observedCount: 2,
      expectedCount: 2,
      membershipComplete: true,
    });
    expect(result.observations[0]?.extra).toMatchObject({
      _kogane: { coverageScope: "observed-page-only", hasMore: true },
    });
  });
  test("an empty page publishes no transaction and a complete empty page claim", () => {
    const result = run(mizuhoOrdinaryHistory, mizuhoEmptyHistoryHtml(), emptyMeta());
    expect(result.observations).toEqual([]);
    expect(result.coverage).toHaveLength(1);
    expect(result.coverage?.[0]).toMatchObject({
      scopeKey: "mizuho-bank/mizuho-ordinary-history-html/unit=ordinary:001:1234567:page:empty",
      mode: "complete-container",
      completeness: "complete",
      membershipComplete: true,
      observedCount: 0,
      expectedCount: null,
      absenceMeaning: "complete-empty",
      failureCause: null,
    });
    // A listed page under the empty unit, or the empty page under a range, is refused.
    rejects(
      () => run(mizuhoOrdinaryHistory, mizuhoHistoryHtml(), emptyMeta()),
      "artifact-page-range-mismatch",
    );
    rejects(
      () => run(mizuhoOrdinaryHistory, mizuhoEmptyHistoryHtml(), meta(true)),
      "artifact-page-range-mismatch",
    );
    rejects(
      () =>
        run(mizuhoOrdinaryHistory, mizuhoEmptyHistoryHtml(), {
          ...emptyMeta(),
          runStatus: "partial",
          runFailureCount: 1,
        }),
      "unsuccessful-fetch-unit",
    );
  });
  test("reads a page of a shorter period only under its own unit, key and days", () => {
    const period = (start: string, end: string, page = "1-1", unit = "1:1"): ArtifactMeta => ({
      ...meta(true),
      artifactKey: `ordinary/001-1234567/history/${start}-${end}/${page}.html`,
      fetchUnitKey: `ordinary:001:1234567:period:${start}:${end}:page:${unit}`,
    });
    const september = period("20260901", "20260915");
    expect(PARSERS.filter((p) => p.accepts(september)).map((p) => p.name)).toEqual([
      "mizuho-ordinary-history",
    ]);
    const shorter = run(mizuhoOrdinaryHistory, mizuhoHistoryHtml(), september);
    const whole = run(mizuhoOrdinaryHistory, mizuhoHistoryHtml(), meta(true));
    const id = (result: typeof whole) => {
      const row = result.observations[0]!;
      return row.kind === "transaction" ? row.externalId : "";
    };
    expect(id(shorter)).toBe(id(whole));
    expect(shorter.observations[0]?.extra).toMatchObject({
      _kogane: { crossPageDuplicateIdentity: "whole-days", hasMore: false },
    });
    // A page cut at a row does not prove that it holds every row of its last day.
    const cut = run(
      mizuhoOrdinaryHistory,
      mizuhoHistoryHtml(mizuhoHistoryRow(), "1 - 1 件", "2"),
      september,
    );
    expect(cut.observations[0]?.extra).toMatchObject({
      _kogane: { crossPageDuplicateIdentity: "unproven", hasMore: true },
    });
    expect(
      run(
        mizuhoOrdinaryHistory,
        mizuhoEmptyHistoryHtml(),
        period("20260901", "20260915", "empty", "empty"),
      ),
    ).toMatchObject({ observations: [], coverage: [{ completeness: "complete" }] });
    // The row's day lies outside the period its unit names, on either side.
    for (const [start, end] of [
      ["20260902", "20260915"],
      ["20260801", "20260831"],
    ] as const)
      rejects(
        () => run(mizuhoOrdinaryHistory, mizuhoHistoryHtml(), period(start, end)),
        "artifact-page-period-mismatch",
      );
    // The key and the unit name the same period, and both name it or neither does.
    const mismatched: ArtifactMeta[] = [
      {
        ...september,
        artifactKey: "ordinary/001-1234567/history/20260901-20260916/1-1.html",
      },
      { ...september, artifactKey: "ordinary/001-1234567/history/1-1.html" },
      { ...september, fetchUnitKey: "ordinary:001:1234567:page:1:1" },
      period("2026901", "20260915"),
    ];
    for (const artifact of mismatched) expect(mizuhoOrdinaryHistory.accepts(artifact)).toBe(false);
  });
  test("identity survives row index, page-range and collection timestamp changes", () => {
    const first = run(mizuhoOrdinaryHistory, mizuhoHistoryHtml(), meta(true));
    const second = run(
      mizuhoOrdinaryHistory,
      mizuhoHistoryHtml(mizuhoHistoryRow("099"), "2 - 2 件", "2"),
      { ...meta(true, 2, 2), fetchedAt: "2026-09-14T06:11:00.000Z" },
    );
    expect(first.observations[0]?.kind === "transaction" && first.observations[0].externalId).toBe(
      second.observations[0]?.kind === "transaction" && second.observations[0].externalId,
    );
    rejects(
      () => run(mizuhoOrdinaryHistory, mizuhoHistoryHtml(), meta(true, 1, 2)),
      "artifact-page-range-mismatch",
    );
  });
});
