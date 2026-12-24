import { expect, test } from "bun:test";
import {
  parsePrestiaBankBalancePage,
  prestiaBankBalances,
  sanitizePrestiaBankPage,
} from "../../../packages/parsers/src/parsers/prestia-bank-html.ts";
import { prestiaBankHtml } from "../../../packages/parsers/test/prestia-bank-fixture.ts";
import {
  prestiaSourceAccount,
  readConnectionDetail,
  SMBC_ORDINARY_YEN_REFERENCE,
  verifyPrestiaConnection,
  verifyShinseiConnection,
  verifySmbcConnection,
  SMBC_FOREIGN_ORDINARY_AUD_REFERENCE,
} from "../src/account-connection-proof";
const html = (number = "1234567") =>
  `<html><body><h1>SBI新生銀行</h1><table class="table table-bordered"><tr><th>名称</th><th>種類</th><th>番号</th><th>残高</th></tr><tr><td>架空支店(123)</td><td>円普通預金</td><td>${number}</td><td>0</td></tr><tr><td>架空支店(123)</td><td>SBIハイパー預金</td><td>${number}</td><td>0</td></tr></table></body></html>`;
const section = (responseParam: object, nationalid = "1231234567") => ({
  requestParam: { nationalid },
  responseParam,
  errorInfo: { statusID: "00000", statusMessage: "Success" },
});
const fixtures = () => ({
  top: {
    header: { adapterResultCode: "0" },
    responseParam: {
      overview: section({
        savingsDetails: [{ accountNo: "111111111111111" }, { accountNo: "222222222222222" }],
      }),
      activity: section({ accountNo: "111111111111111" }),
    },
  },
  summary: {
    header: { adapterResultCode: "0" },
    responseParam: {
      branchFetch: section({ branchCode: "0123", branchName: "架空支店" }),
      summary: section({}),
      category: section({}),
    },
  },
});
test("proves only a connection from exact branch+number and preserves distinct leaf accounts", () => {
  const { top, summary } = fixtures();
  expect(verifyShinseiConnection(readConnectionDetail(html()), top, summary)).toEqual({
    directSourceAccounts: ["sbi-shinsei:111111111111111", "sbi-shinsei:222222222222222"],
  });
});
test("same institution and branch names do not suffice when the number differs", () => {
  const { top, summary } = fixtures();
  expect(() =>
    verifyShinseiConnection(readConnectionDetail(html("7654321")), top, summary),
  ).toThrow("connection_number_mismatch");
});
test("rejects inconsistent principal, duplicate leaf accounts, changed product scope and failed provider responses", () => {
  const a = fixtures();
  a.summary.responseParam.category.requestParam.nationalid = "9999999999";
  expect(() => verifyShinseiConnection(readConnectionDetail(html()), a.top, a.summary)).toThrow(
    "connection_principal_conflict",
  );
  const b = fixtures();
  b.top.responseParam.overview.responseParam = {
    savingsDetails: [{ accountNo: "111111111111111" }, { accountNo: "111111111111111" }],
  };
  expect(() => verifyShinseiConnection(readConnectionDetail(html()), b.top, b.summary)).toThrow(
    "connection_leaf_inventory_invalid",
  );
  const c = fixtures();
  expect(() =>
    verifyShinseiConnection(
      readConnectionDetail(html().replace("SBIハイパー預金", "別の商品")),
      c.top,
      c.summary,
    ),
  ).toThrow("connection_product_scope_changed");
  c.top.header.adapterResultCode = "1";
  expect(() => verifyShinseiConnection(readConnectionDetail(html()), c.top, c.summary)).toThrow(
    "connection_direct_response_failed",
  );
});
test("only the EPOS card service name as the sole heading identifies this institution", () => {
  const page = html("").replace("SBI新生銀行", "エポスカード");
  expect(readConnectionDetail(page)).toMatchObject({ relatedSource: "epos" });
  for (const heading of [
    "エポスVisaプリペイドカード",
    "エポスオーナーカード",
    "エポスカード（別サービス）",
    "エポスカード</h1><h1>エポスカード",
    "エポスカード</h1><h1>別サービス",
  ]) {
    expect(() => readConnectionDetail(page.replace("エポスカード", heading))).toThrow(
      "connection_provider_heading_ambiguous",
    );
  }
  expect(() => readConnectionDetail(page.replace("番号", "名義"))).toThrow(
    "connection_summary_shape",
  );
});

test("rejects ambiguous institution or summary evidence", () => {
  expect(() => readConnectionDetail(html().replace("</h1>", "</h1><h1>三井住友銀行</h1>"))).toThrow(
    "connection_provider_heading_ambiguous",
  );
  expect(() => readConnectionDetail(html().replace("番号", "ID"))).toThrow(
    "connection_summary_shape",
  );
});
test("a balance summary with the holder's names as displayed (ADR 0029, amendment 2) proves the connection", () => {
  const { top, summary } = fixtures();
  summary.responseParam.summary = section({
    customerName: "PLACEHOLDER HOLDER",
    customerNameKanji: "見本　名前",
    customerNameKana: "ミホン　ナマエ",
  });
  expect(verifyShinseiConnection(readConnectionDetail(html()), top, summary)).toEqual({
    directSourceAccounts: ["sbi-shinsei:111111111111111", "sbi-shinsei:222222222222222"],
  });
});
test("a balance summary stored while #333's redaction was deployed still proves the connection", () => {
  const { top, summary } = fixtures();
  summary.responseParam.summary = section({
    customerName: "[redacted:name]",
    customerNameKanji: "[redacted:name]",
    customerNameKana: "[redacted:name]",
  });
  expect(verifyShinseiConnection(readConnectionDetail(html()), top, summary)).toEqual({
    directSourceAccounts: ["sbi-shinsei:111111111111111", "sbi-shinsei:222222222222222"],
  });
});

// ADR 0133: SMBC and PRESTIA by account number. Every number is invented.
const detailPage = (heading: string, rows: [string, string, string][]) =>
  `<html><body><h1>${heading}</h1><table class="table table-bordered"><tr><th>名称</th><th>種類</th><th>番号</th><th>残高</th></tr>${rows
    .map(
      ([name, product, number]) =>
        `<tr><td>${name}</td><td>${product}</td><td>${number}</td><td>0</td></tr>`,
    )
    .join("")}</table></body></html>`;
const smbcPage = (yen = "123456") =>
  readConnectionDetail(
    detailPage("三井住友銀行", [
      ["架空 支店", "残高別普通", yen],
      ["架空 支店", "外貨", "765432"],
    ]),
  );
const smbcBalance = (accountNumber = "0123456") => ({
  observedAt: "2099-01-01T00:00:00.000Z",
  account: {
    basis: "authenticated-request-v1",
    accountType: "ordinary",
    branchCode: "123",
    accountNumber,
  },
  currency: "JPY",
  amount: 1,
});
test("SMBC: the MoneyForward number padded to seven digits equals the login-selected account", () => {
  expect(verifySmbcConnection(smbcPage(), smbcBalance())).toEqual({
    directSourceAccounts: [SMBC_ORDINARY_YEN_REFERENCE],
    unmatchedRows: 1,
    foreignCompared: false,
  });
  expect(() => verifySmbcConnection(smbcPage("123457"), smbcBalance())).toThrow(
    "connection_number_mismatch",
  );
  // A capture from before ADR 0034 carries no selection.
  const { account: _, ...legacy } = smbcBalance();
  expect(() => verifySmbcConnection(smbcPage(), legacy)).toThrow(
    "connection_direct_witness_missing",
  );
  expect(() => verifySmbcConnection(smbcPage("12-3456"), smbcBalance())).toThrow(
    "connection_number_format",
  );
  expect(() =>
    verifySmbcConnection({ ...smbcPage(), relatedSource: "prestia" }, smbcBalance()),
  ).toThrow("connection_wrong_provider");
});
const smbcForeignBalance = (accountNumber = "765432") => ({
  currency: "AUD",
  amount: "1.00",
  yenEquivalent: "1",
  referenceRate: "1.00",
  observedAt: "2099-01-01T00:00:00.000Z",
  account: {
    basis: "authenticated-request-v1",
    accountType: "foreign-ordinary",
    branchCode: "4321",
    accountNumber,
  },
});
test("SMBC: a row the yen number misses is compared with the AUD account, without leading zeros", () => {
  expect(verifySmbcConnection(smbcPage(), smbcBalance(), smbcForeignBalance())).toEqual({
    directSourceAccounts: [SMBC_FOREIGN_ORDINARY_AUD_REFERENCE, SMBC_ORDINARY_YEN_REFERENCE],
    unmatchedRows: 0,
    foreignCompared: true,
  });
  expect(verifySmbcConnection(smbcPage(), smbcBalance(), smbcForeignBalance("0765432"))).toEqual({
    directSourceAccounts: [SMBC_FOREIGN_ORDINARY_AUD_REFERENCE, SMBC_ORDINARY_YEN_REFERENCE],
    unmatchedRows: 0,
    foreignCompared: true,
  });
  // A different AUD number pins the yen account alone.
  expect(verifySmbcConnection(smbcPage(), smbcBalance(), smbcForeignBalance("765433"))).toEqual({
    directSourceAccounts: [SMBC_ORDINARY_YEN_REFERENCE],
    unmatchedRows: 1,
    foreignCompared: true,
  });
  // The AUD number never confirms the connection without the yen number.
  expect(() =>
    verifySmbcConnection(smbcPage("123457"), smbcBalance(), smbcForeignBalance()),
  ).toThrow("connection_number_mismatch");
  // An AUD capture without the selection (before the collector recorded it),
  // or of another shape, is not compared and refuses nothing.
  const { account: _, ...legacy } = smbcForeignBalance();
  for (const foreign of [legacy, [], "x", { account: { accountNumber: "765432" } }])
    expect(verifySmbcConnection(smbcPage(), smbcBalance(), foreign)).toEqual({
      directSourceAccounts: [SMBC_ORDINARY_YEN_REFERENCE],
      unmatchedRows: 1,
      foreignCompared: false,
    });
});
const prestiaPage = (yen = "03141592") =>
  readConnectionDetail(
    detailPage("SMBC信託銀行プレスティア(旧シティバンク)", [
      ["架空", "円普通預金", yen],
      ["架空", "プレスティア マルチマネー口座円普通預金", "24682468"],
      ["架空", "プレスティア マルチマネー口座外貨普通預金", "24682468"],
      ["架空", "外貨定期預金", "24682468"],
    ]),
  );
test("PRESTIA: numbers padded to eight digits pin every direct row of a matched number", () => {
  const page = parsePrestiaBankBalancePage(sanitizePrestiaBankPage(prestiaBankHtml()));
  const match = verifyPrestiaConnection(prestiaPage(), page);
  expect(match).toEqual({
    directSourceAccounts: [
      "prestia-bank:account:24682468:EUR",
      "prestia-bank:account:24682468:EUR:deposit:54321",
      "prestia-bank:account:24682468:JPY",
      "prestia-bank:account:3141592:JPY",
    ],
    unmatchedRows: 0,
  });
  expect(verifyPrestiaConnection(prestiaPage("99999999"), page).unmatchedRows).toBe(1);
  expect(() =>
    verifyPrestiaConnection(
      readConnectionDetail(
        detailPage("SMBC信託銀行プレスティア(旧シティバンク)", [
          ["架空", "円普通預金", "11111111"],
        ]),
      ),
      page,
    ),
  ).toThrow("connection_number_mismatch");
  expect(() => verifyPrestiaConnection(prestiaPage("314159"), page)).toThrow(
    "connection_number_format",
  );
});
test("PRESTIA: the pinned references are the ones the balance parser names", () => {
  const html = sanitizePrestiaBankPage(prestiaBankHtml());
  const parsed = prestiaBankBalances.parse(new TextEncoder().encode(html), {
    id: 1,
    sourceId: "prestia",
    runStatus: "success",
    runFailureCount: 0,
    dataset: "prestia-bank-balance-html",
    artifactKey: "balance.html",
    fetchUnitKey: "balance-summary",
    url: null,
    mime: "text/html",
    fetchedAt: "2099-01-01T00:00:00.000Z",
    sha256: "0".repeat(64),
  });
  const named = new Set(parsed.observations.map((observation) => observation.sourceAccount));
  for (const account of parsePrestiaBankBalancePage(html).accounts)
    expect(named.has(prestiaSourceAccount(account))).toBe(true);
});
