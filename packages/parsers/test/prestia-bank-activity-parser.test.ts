import { describe, expect, test } from "bun:test";
import {
  PRESTIA_ACTIVITY_DATASET,
  parsePrestiaBankActivityDocument,
  prestiaAccountLabelMatches,
  prestiaActivityArtifactKey,
  prestiaActivityUnitKey,
  prestiaBankActivity,
  readPrestiaActivityPage,
  readPrestiaBalanceDetailKeys,
  renderPrestiaBankActivity,
  type PrestiaActivityCapture,
} from "../src/parsers/prestia-bank-activity.ts";
import { PARSERS } from "../src/parsers/registry.ts";
import type { ArtifactMeta, TransactionObservation } from "../src/types.ts";
import { prestiaBankHtml } from "./prestia-bank-fixture.ts";
import {
  activityRows,
  prestiaActivityPage,
  prestiaBalanceWithLinks,
} from "./prestia-bank-activity-fixture.ts";

const meta = (account = "24682468", currency = "EUR"): ArtifactMeta => ({
  id: 1,
  sourceId: "prestia",
  runStatus: "success",
  runFailureCount: 0,
  dataset: PRESTIA_ACTIVITY_DATASET,
  artifactKey: prestiaActivityArtifactKey(account, currency),
  fetchUnitKey: prestiaActivityUnitKey(account, currency),
  url: null,
  mime: "text/html",
  fetchedAt: "2040-01-23T06:00:00.000Z",
  sha256: "0".repeat(64),
});
const capture = (overrides: Partial<PrestiaActivityCapture> = {}): PrestiaActivityCapture => ({
  accountNumber: "24682468",
  currency: "EUR",
  queries: [
    {
      from: "2039/07/28",
      to: "2040/01/23",
      totalRow: 3,
      totalPage: 1,
      rows: [
        ["2040/01/20", "合成入金 / SYNTHETIC", "", "1,234.50 EUR", "1 EUR につき 160.12 JPY"],
        ["2040/01/10", "合成手数料 / SYNTHETIC", "0.75 EUR", "", "-"],
        ["2040/01/10", "合成手数料 / SYNTHETIC", "0.75 EUR", "", "-"],
      ],
    },
  ],
  ...overrides,
});
const encode = (html: string) => new TextEncoder().encode(html);
const transactions = (html: string, artifact = meta()) =>
  prestiaBankActivity.parse(encode(html), artifact).observations as TransactionObservation[];

describe("PRESTIA balance page detail keys", () => {
  test("reads each row's observed detail link, number and currency", () => {
    expect(readPrestiaBalanceDetailKeys(prestiaBalanceWithLinks())).toEqual([
      { key: "yenSaving-0", kind: "yen-saving", accountNumber: "3141592", currency: "JPY" },
      { key: "yenSaving-1", kind: "yen-saving", accountNumber: "24682468", currency: "JPY" },
      {
        key: "foreignCurrencySaving-0",
        kind: "foreign-saving",
        accountNumber: "24682468",
        currency: "EUR",
      },
      {
        key: "foreignCurrencySaving-1",
        kind: "foreign-saving",
        accountNumber: "13571357",
        currency: "CHF",
      },
      {
        key: "foreignCurrencySaving-2",
        kind: "foreign-saving",
        accountNumber: "86428642",
        currency: "KWD",
      },
      {
        key: "foreignCurrencyTimeDeposit-0",
        kind: "foreign-time-deposit",
        accountNumber: "24682468",
        currency: "EUR",
      },
    ]);
  });
  test("a missing, unknown, duplicated or mismatched key fails closed", () => {
    const keys = [
      "yenSaving-0",
      "yenSaving-1",
      "foreignCurrencySaving-0",
      "foreignCurrencySaving-1",
      "foreignCurrencySaving-2",
      "foreignCurrencyTimeDeposit-0",
    ];
    const variants = [
      prestiaBankHtml(),
      prestiaBalanceWithLinks(keys.slice(0, 5)),
      prestiaBalanceWithLinks(["structuredDeposit-0", ...keys.slice(1)]),
      prestiaBalanceWithLinks(["yenSaving-0", "yenSaving-0", ...keys.slice(2)]),
      prestiaBalanceWithLinks(["foreignCurrencySaving-9", ...keys.slice(1)]),
      prestiaBalanceWithLinks([...keys.slice(0, 5), "foreignCurrencySaving-3"]),
    ];
    for (const html of variants)
      expect(() => readPrestiaBalanceDetailKeys(html)).toThrow("activity-key-unknown");
  });
});

describe("PRESTIA raw activity pages", () => {
  const page = {
    label: "合成外貨普通預金 24682468 EUR",
    from: "2039/07/28",
    to: "2040/01/23",
    currency: "EUR",
  };
  test("reads the table rows, totals and period, checked against the card rows", () => {
    const rows = activityRows("EUR", 3, "2040/01/20");
    expect(readPrestiaActivityPage(prestiaActivityPage({ ...page, rows }))).toEqual({
      accountLabel: "合成外貨普通預金 24682468 EUR",
      notice: null,
      totalRow: 3,
      totalPage: 1,
      pageIndex: 1,
      from: "2039/07/28",
      to: "2040/01/23",
      headings: [
        "date",
        "transactionContents",
        "withdrawalSortKey",
        "depositSortKey",
        "transactionStandardRateSortKey",
      ],
      rows,
    });
    const yen = readPrestiaActivityPage(
      prestiaActivityPage({ ...page, currency: "JPY", rows: activityRows("JPY", 2, "2040/01/20") }),
    );
    expect(yen.headings).toHaveLength(4);
    // The app reads empty paging fields as 1.
    expect(
      readPrestiaActivityPage(prestiaActivityPage({ ...page, rows, pageIndex: "", totalPage: "" })),
    ).toMatchObject({ pageIndex: 1, totalPage: 1 });
  });
  test("ACKSDSP13 is the only accepted notice and means no rows", () => {
    const message = "照会期間内に該当するお取引はありません。(ACKSDSP13)";
    for (const noTables of [false, true])
      expect(
        readPrestiaActivityPage(prestiaActivityPage({ ...page, message, totalRow: 0, noTables })),
      ).toMatchObject({ notice: "ACKSDSP13", totalRow: 0, rows: [] });
    // An input error keeps showing the previous result's rows.
    for (const other of ["入力内容に誤りがあります。(ACKSDSP07)", "(ACKSDSP13)(ACKSDSP05)"])
      expect(() =>
        readPrestiaActivityPage(
          prestiaActivityPage({
            ...page,
            message: other,
            rows: activityRows("EUR", 2, "2040/01/20"),
          }),
        ),
      ).toThrow("activity-provider-message");
    expect(() =>
      readPrestiaActivityPage(
        prestiaActivityPage({ ...page, message, rows: activityRows("EUR", 1, "2040/01/20") }),
      ),
    ).toThrow("activity-page-unknown");
  });
  test("unknown shapes fail closed", () => {
    const rows = activityRows("EUR", 2, "2040/01/20");
    const html = prestiaActivityPage({ ...page, rows });
    for (const variant of [
      prestiaActivityPage({ ...page, rows, cardRows: rows.slice(1) }),
      prestiaActivityPage({ ...page, rows, noTables: true }),
      html.replace('data-sortindex="depositSortKey"', 'data-sortindex="balanceSortKey"'),
      html.replace('name="TOTAL_ROW" value="2"', 'name="TOTAL_ROW" value="two"'),
      html.replace('<form name="ACKSDSP"', '<form name="ACKSDSP0"'),
      html.replace("<span>", "<span>x</span><span>"),
    ])
      expect(() => readPrestiaActivityPage(variant)).toThrow("activity-page-unknown");
  });
  test("account labels must name the account number and its currency", () => {
    const eur = { accountNumber: "24682468", currency: "EUR" };
    const yen = { accountNumber: "3141592", currency: "JPY" };
    expect(prestiaAccountLabelMatches("合成外貨普通預金 24682468 EUR", eur)).toBe(true);
    expect(prestiaAccountLabelMatches("合成円普通預金 3141592 JPY", yen)).toBe(true);
    expect(prestiaAccountLabelMatches("合成円普通預金 3141592", yen)).toBe(true);
    expect(prestiaAccountLabelMatches("合成外貨普通預金 24682468", eur)).toBe(false);
    expect(prestiaAccountLabelMatches("合成外貨普通預金 24682468 USD", eur)).toBe(false);
    expect(prestiaAccountLabelMatches("24682468 EUR", eur)).toBe(false);
    expect(prestiaAccountLabelMatches("合成外貨普通預金 13571357 EUR", eur)).toBe(false);
  });
});

describe("PRESTIA sanitized activity capture", () => {
  test("renders only the closed shape and re-reads it byte for byte", () => {
    const html = renderPrestiaBankActivity(capture());
    expect(html).not.toContain("secret");
    expect(html).not.toContain("token");
    expect(parsePrestiaBankActivityDocument(html)).toEqual(capture());
    for (const tampered of [
      html.replace("</section>", "<p>extra</p></section>"),
      html.replace('data-total-row="3"', 'data-total-row="4"'),
      html.replace("sanitized_provider_capture", "raw"),
      html.replace("<td>-</td>", "<td>-</td><td>x</td>"),
    ])
      expect(() => parsePrestiaBankActivityDocument(tampered)).toThrow();
  });
  test("validates periods, totals, amounts, rates and dates", () => {
    const base = capture();
    const query = base.queries[0]!;
    const cases: [PrestiaActivityCapture, string][] = [
      [capture({ queries: [{ ...query, totalRow: 2 }] }), "invalid-activity-totals"],
      [capture({ queries: [{ ...query, totalPage: 2 }] }), "invalid-activity-totals"],
      [
        capture({
          queries: [
            { ...query, rows: activityRows("EUR", 150, "2040/01/23"), totalRow: 150, totalPage: 8 },
          ],
        }),
        "invalid-activity-totals",
      ],
      [
        capture({ queries: [query, { ...query, from: "2040/01/23", to: "2040/01/23" }] }),
        "invalid-activity-queries",
      ],
      [capture({ queries: [{ ...query, from: "2040/01/24" }] }), "invalid-activity-queries"],
      [capture({ queries: [] }), "invalid-activity-queries"],
      [capture({ currency: "eur" }), "invalid-activity-account"],
      [capture({ accountNumber: "123" }), "invalid-activity-account"],
    ];
    const row = (cells: string[]) =>
      capture({ queries: [{ ...query, rows: [cells, ...query.rows.slice(1)] }] });
    cases.push(
      [row(["2040/01/20", "合成", "1.00 EUR", "1.00 EUR", "-"]), "invalid-activity-amount"],
      [row(["2040/01/20", "合成", "", "", "-"]), "invalid-activity-amount"],
      [row(["2040/01/20", "合成", "1.00 USD", "", "-"]), "invalid-activity-amount"],
      [row(["2040/01/20", "合成", "0.00 EUR", "", "-"]), "invalid-activity-amount"],
      [row(["2040/01/20", "合成", "1,23.00 EUR", "", "-"]), "invalid-activity-amount"],
      [
        row(["2040/01/20", "合成", "1.00 EUR", "", "1 USD につき 150 JPY"]),
        "invalid-activity-rate",
      ],
      [row(["2040/01/20", "合成", "1.00 EUR", "", "160.12"]), "invalid-activity-rate"],
      [row(["2040/02/30", "合成", "1.00 EUR", "", "-"]), "invalid-activity-date"],
      [row(["2039/07/27", "合成", "1.00 EUR", "", "-"]), "activity-row-outside-query"],
      [row(["2040/01/20", "", "1.00 EUR", "", "-"]), "invalid-activity-description"],
      [row(["2040/01/20", "合成", "1.00 EUR", ""]), "invalid-activity-row"],
    );
    for (const [input, code] of cases) expect(() => renderPrestiaBankActivity(input)).toThrow(code);
    // Yen rows carry no rate column.
    expect(() =>
      renderPrestiaBankActivity({
        accountNumber: "3141592",
        currency: "JPY",
        queries: [{ ...query, totalRow: 1, rows: [["2040/01/20", "合成", "1,000 JPY", ""]] }],
      }),
    ).not.toThrow();
  });
});

describe("prestia-bank-activity parser", () => {
  test("is registered and accepts only its own artifact shape", () => {
    expect(PARSERS).toContain(prestiaBankActivity);
    expect(prestiaBankActivity.accepts(meta())).toBe(true);
    for (const changed of [
      { sourceId: "prestia-bank" },
      { dataset: "prestia-bank-balance-html" },
      { mime: "application/json" },
      { artifactKey: "activity/24682468-USD.html" },
      { fetchUnitKey: "deposit-activity:accounts" },
      { artifactKey: "balance.html", fetchUnitKey: "balance-summary" },
    ])
      expect(prestiaBankActivity.accepts({ ...meta(), ...changed })).toBe(false);
  });
  test("one posted transaction per row with signed exact amounts and occurrence identity", () => {
    const rows = transactions(renderPrestiaBankActivity(capture()));
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({
      kind: "transaction",
      sourceAccount: "prestia-bank:account:24682468:EUR",
      status: "posted",
      amountText: "1234.50",
      amountScale: 2,
      currency: "EUR",
      description: "合成入金 / SYNTHETIC",
      asOf: "2040-01-20T00:00:00+09:00",
      observedAt: "2040-01-23T06:00:00.000Z",
      rawLocator: "html:table=1;row=1",
      extra: {
        accountNumber: "24682468",
        query: { from: "2039/07/28", to: "2040/01/23" },
        exchangeRate: {
          baseUnits: "1",
          baseCurrency: "EUR",
          quote: "160.12",
          quoteCurrency: "JPY",
        },
        _kogane: {
          captureProvenance: "sanitized_provider_capture",
          direction: "inflow",
          amountSignSource: "debit-credit-column",
          identityOrigin: "provider-fields-and-occurrence",
          duplicateOccurrenceScope: "capture",
        },
      },
    });
    // No minor-unit exponent is pinned for EUR; the exact decimal is kept.
    expect(rows[0]).not.toHaveProperty("amountMinor");
    expect(rows[1]).toMatchObject({ amountText: "-0.75", amountScale: 2 });
    expect(rows[1]!.extra).not.toHaveProperty("exchangeRate");
    // Identical rows differ only by their occurrence.
    const [, second, third] = rows.map((row) => row.externalId!);
    expect(second).toMatch(/^prestia-bank:[0-9a-f]+:0$/u);
    expect(third).toBe(second!.replace(/:0$/u, ":1"));
    // The identity does not depend on the run's window or row position.
    const shifted = transactions(
      renderPrestiaBankActivity(
        capture({
          queries: [
            {
              ...capture().queries[0]!,
              from: "2039/07/29",
              to: "2040/01/24",
              rows: capture().queries[0]!.rows,
            },
          ],
        }),
      ),
    );
    expect(shifted.map((row) => row.externalId)).toEqual(rows.map((row) => row.externalId));
  });
  test("yen amounts have no fraction and split queries keep one identity space", () => {
    const yen = {
      accountNumber: "3141592",
      currency: "JPY",
      queries: [
        {
          from: "2039/07/28",
          to: "2039/10/25",
          totalRow: 1,
          totalPage: 1,
          rows: [["2039/09/01", "合成", "", "12,000 JPY"]],
        },
        {
          from: "2039/10/26",
          to: "2040/01/23",
          totalRow: 1,
          totalPage: 1,
          rows: [["2039/12/01", "合成", "500 JPY", ""]],
        },
      ],
    };
    const rows = transactions(renderPrestiaBankActivity(yen), meta("3141592", "JPY"));
    expect(rows.map((row) => [row.amountText, row.amountMinor, row.rawLocator])).toEqual([
      ["12000", 12000, "html:table=1;row=1"],
      ["-500", -500, "html:table=2;row=1"],
    ]);
    const coverage = prestiaBankActivity.parse(
      encode(renderPrestiaBankActivity(yen)),
      meta("3141592", "JPY"),
    ).coverage;
    expect(coverage).toHaveLength(1);
    expect(coverage?.[0]).toMatchObject({ observedCount: 2, expectedCount: 2 });
  });
  test("an empty period is a complete capture with no rows", () => {
    const empty = capture({
      queries: [{ from: "2039/07/28", to: "2040/01/23", totalRow: 0, totalPage: 1, rows: [] }],
    });
    const result = prestiaBankActivity.parse(encode(renderPrestiaBankActivity(empty)), meta());
    expect(result.observations).toEqual([]);
    expect(result.coverage?.[0]).toMatchObject({ observedCount: 0, expectedCount: 0 });
  });
  test("refuses other units, unsuccessful runs without unit admission and invalid bytes", () => {
    const html = renderPrestiaBankActivity(capture());
    expect(() => transactions(html, meta("13571357", "CHF"))).toThrow("artifact-unit-mismatch");
    for (const changed of [
      { runStatus: "partial" as const },
      { runFailureCount: 1 },
      { runStatus: "failed" as const, unitScopeEligibility: null },
    ])
      expect(() => transactions(html, { ...meta(), ...changed })).toThrow(
        "unsuccessful-fetch-unit",
      );
    expect(
      transactions(html, {
        ...meta(),
        runStatus: "partial",
        runFailureCount: 1,
        unitScopeEligibility: "unit-independent-v1",
      }),
    ).toHaveLength(3);
    expect(() => prestiaBankActivity.parse(new Uint8Array([0xff]), meta())).toThrow(
      "invalid-utf8-capture",
    );
    expect(() => prestiaBankActivity.parse(new Uint8Array(), meta())).toThrow("invalid-html-size");
  });
});
