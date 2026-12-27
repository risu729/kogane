import { describe, expect, test } from "bun:test";
import {
  prestiaBankActivity,
  renderPrestiaBankActivity,
} from "../src/parsers/prestia-bank-activity.ts";
import {
  PRESTIA_STATEMENT_DATASET,
  prestiaBankStatement,
} from "../src/parsers/prestia-bank-statement.ts";
import { PARSERS } from "../src/parsers/registry.ts";
import type { ArtifactMeta, TransactionObservation } from "../src/types.ts";
import type { DrawnText } from "./pdf-fixture.ts";
import {
  at,
  chapter,
  savingsStatement,
  savingsTable,
  section,
  statementPdf,
  timeDepositTable,
  yenTable,
  type FixtureDeposit,
  type FixtureRow,
} from "./prestia-bank-statement-fixture.ts";

const meta = (overrides: Partial<ArtifactMeta> = {}): ArtifactMeta => ({
  id: 1,
  sourceId: "prestia",
  runStatus: "success",
  runFailureCount: 0,
  dataset: PRESTIA_STATEMENT_DATASET,
  artifactKey: "statement/2040-01.pdf",
  fetchUnitKey: "statement:2040-01",
  url: null,
  mime: "application/pdf",
  fetchedAt: "2040-02-05T06:00:00.000Z",
  sha256: "0".repeat(64),
  ...overrides,
});
const EUR = { number: "24682468", currency: "EUR" };
const ROWS: FixtureRow[] = [
  ["2040/01/10", "0.75", "", ["合成手数料"], "99.25"],
  ["2040/01/10", "0.75", "", ["合成手数料"], "98.50"],
  ["2040/ 1/20", "", "1,234.50", ["合成入金", "SYNTHETIC LINE", "THIRD"], "1,333.00"],
];
const CLOSING: [string, string] = ["2040/01/31", "1,333.00"];
const parse = (bytes: Uint8Array, artifact = meta()) => prestiaBankStatement.parse(bytes, artifact);
const transactions = (bytes: Uint8Array) => parse(bytes).observations as TransactionObservation[];
const code = (bytes: Uint8Array): string => {
  try {
    parse(bytes);
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
  return "parsed";
};

describe("PRESTIA statement PDF", () => {
  test("publishes each savings row with its account, sign, description and balance", () => {
    const result = parse(savingsStatement(EUR, ROWS, CLOSING));
    const rows = result.observations as TransactionObservation[];
    expect(
      rows.map((row) => [row.sourceAccount, row.asOf, row.amountText, row.amountScale]),
    ).toEqual([
      ["prestia-bank:account:24682468:EUR", "2040-01-10T00:00:00+09:00", "-0.75", 2],
      ["prestia-bank:account:24682468:EUR", "2040-01-10T00:00:00+09:00", "-0.75", 2],
      ["prestia-bank:account:24682468:EUR", "2040-01-20T00:00:00+09:00", "1234.50", 2],
    ]);
    expect(rows[2]!.description).toBe("合成入金 SYNTHETIC LINE THIRD");
    expect(rows[2]!.extra).toMatchObject({ balanceAfter: "1333.00" });
    // Equal rows of one statement stay two movements.
    expect(new Set(rows.map((row) => row.externalId)).size).toBe(3);
    expect(result.coverage).toMatchObject([{ completeness: "complete", observedCount: 3 }]);
    expect(PARSERS).toContain(prestiaBankStatement);
  });

  test("states the same movement key as the activity page for the same movement", () => {
    const activity = prestiaBankActivity.parse(
      new TextEncoder().encode(
        renderPrestiaBankActivity({
          accountNumber: "24682468",
          currency: "EUR",
          queries: [
            {
              from: "2039/07/28",
              to: "2040/01/23",
              totalRow: 3,
              totalPage: 1,
              rows: [
                ["2040/01/20", "合成入金 / OTHER WORDS", "", "1,234.50 EUR", "-"],
                ["2040/01/10", "合成手数料 / FEE", "0.75 EUR", "", "-"],
                ["2040/01/10", "合成手数料 / FEE", "0.75 EUR", "", "-"],
              ],
            },
          ],
        }),
      ),
      meta({
        dataset: "prestia-bank-activity-html",
        artifactKey: "activity/24682468-EUR.html",
        fetchUnitKey: "deposit-activity:24682468:EUR",
        mime: "text/html",
      }),
    ).observations as TransactionObservation[];
    const keys = (rows: TransactionObservation[]) =>
      rows
        .map((row) => (row.extra as { _kogane: { movementKey: string } })._kogane.movementKey)
        .sort();
    const statement = keys(transactions(savingsStatement(EUR, ROWS, CLOSING)));
    expect(new Set(statement).size).toBe(3);
    expect(keys(activity)).toEqual(statement);
  });

  test("reads several accounts, and a statement without movements is complete and empty", () => {
    const first = savingsTable(650.3, EUR, ROWS, CLOSING);
    const second = savingsTable(
      first.next,
      { number: "24682468", currency: "CHF" },
      [["2040/01/05", "", "3.00", ["合成入金"], "3.00"]],
      ["2040/01/31", "3.00"],
    );
    const body = [
      ...chapter(694.5, "お取引明細（異動明細）"),
      ...section(674.3, "■外貨流動性預金"),
      ...first.texts,
      ...second.texts,
    ];
    expect(transactions(statementPdf([body])).map((row) => row.currency)).toEqual([
      "EUR",
      "EUR",
      "EUR",
      "CHF",
    ]);
    const empty = parse(statementPdf([chapter(694.5, "資産／お借入明細")]));
    expect(empty.observations).toEqual([]);
    expect(empty.coverage).toMatchObject([{ completeness: "complete", observedCount: 0 }]);
  });

  test("a row whose balance does not follow, or a cell outside every column, refuses the statement", () => {
    const wrong = ROWS.map((row, index) =>
      index === 1 ? ([...row.slice(0, 4), "98.40"] as FixtureRow) : row,
    );
    expect(code(savingsStatement(EUR, wrong, CLOSING))).toBe("statement-balance-mismatch");
    expect(code(savingsStatement(EUR, ROWS, ["2040/01/31", "1.00"]))).toBe(
      "statement-balance-mismatch",
    );
    const table = savingsTable(650.3, EUR, ROWS, CLOSING);
    const body = [
      ...chapter(694.5, "お取引明細（異動明細）"),
      ...section(674.3, "■外貨流動性預金"),
      ...table.texts,
    ];
    expect(code(statementPdf([[...body, ...at(626.3, ["9.99", { x: 400 }])]]))).toBe(
      "statement-row-unknown",
    );
    const open = savingsTable(650.3, EUR, ROWS, null);
    expect(code(statementPdf([[...body.slice(0, 2), ...open.texts]]))).toBe(
      "statement-table-unknown",
    );
  });

  const YEN_ROWS: FixtureRow[] = [
    ["2040/ 1/ 9", "", "0", ["お預り（おはじめ）"], "0"],
    ["2040/ 1/15", "", "50,000", ["合成振込", "SYNTHETIC SENDER"], "50,000"],
    ["2040/ 1/31", "1,200", "", ["合成送金", "REF NO.1"], "48,800"],
  ];
  const yenPages = (rows: readonly FixtureRow[], breakAfter?: number) => {
    const masked = yenTable(650.3, "XXXX357", rows, breakAfter);
    const start = [
      ...chapter(694.5, "お取引明細（異動明細）"),
      ...section(674.3, "■円普通預金"),
      ...masked.texts,
    ];
    return masked.rest.length ? [start, masked.rest] : [start];
  };

  test("reads yen tables: the masked account, the opening row, a table over two pages", () => {
    for (const breakAfter of [undefined, 2]) {
      const rows = transactions(statementPdf(yenPages(YEN_ROWS, breakAfter)));
      expect(
        rows.map((row) => [row.sourceAccount, row.amountText, row.currency, row.description]),
      ).toEqual([
        ["prestia-bank:account:XXXX357:JPY", "50000", "JPY", "合成振込 SYNTHETIC SENDER"],
        ["prestia-bank:account:XXXX357:JPY", "-1200", "JPY", "合成送金 REF NO.1"],
      ]);
      expect(rows.at(-1)!.rawLocator.startsWith(breakAfter ? "pdf:page=3;" : "pdf:page=2;")).toBe(
        true,
      );
    }
    // The activity page prints the same account in full and states the same key.
    const activity = prestiaBankActivity.parse(
      new TextEncoder().encode(
        renderPrestiaBankActivity({
          accountNumber: "2468357",
          currency: "JPY",
          queries: [
            {
              from: "2039/07/28",
              to: "2040/01/31",
              totalRow: 1,
              totalPage: 1,
              rows: [["2040/01/15", "合成振込 / FEE", "", "50,000 JPY"]],
            },
          ],
        }),
      ),
      meta({
        dataset: "prestia-bank-activity-html",
        artifactKey: "activity/2468357-JPY.html",
        fetchUnitKey: "deposit-activity:2468357:JPY",
        mime: "text/html",
      }),
    ).observations as TransactionObservation[];
    const key = (row: TransactionObservation) =>
      (row.extra as { _kogane: { movementKey?: string } })._kogane.movementKey;
    expect(key(activity[0]!)).toBe(key(transactions(statementPdf(yenPages(YEN_ROWS)))[0]!));
  });

  test("a zero amount that opens no account, or a missing currency, refuses the statement", () => {
    const later = [...YEN_ROWS.slice(1), ["2040/ 1/31", "", "0", ["合成"], "48,800"] as FixtureRow];
    expect(code(statementPdf(yenPages(later)))).toBe("statement-amount-invalid");
    const bare = yenPages(YEN_ROWS).map((page) =>
      page.map((drawn) => ({ ...drawn, text: drawn.text.replace("JPY1,200", "   1,200") })),
    );
    expect(code(statementPdf(bare))).toBe("statement-amount-invalid");
  });

  test("a movement table outside the one movement chapter refuses the statement", () => {
    const [first, second] = yenPages(YEN_ROWS, 2) as [DrawnText[], DrawnText[]];
    for (const heading of ["お取引明細（異動明細）", "お取引明細（異動明細）（続き）"])
      expect(code(statementPdf([first, [...chapter(730, heading), ...second]]))).toBe(
        "statement-chapter-unknown",
      );
    const renamed = first.map((drawn) =>
      drawn.size === 14 ? { ...drawn, text: "合成明細" } : drawn,
    );
    expect(code(statementPdf([renamed]))).toBe("statement-chapter-unknown");
  });

  const DEPOSITS: FixtureDeposit[] = [
    {
      number: "2",
      date: "2040/ 1/30",
      amount: "EUR1,000.00",
      kind: "満期お支払",
      depositDate: "2039/10/30",
      maturityDate: "2040/ 1/30",
      net: "EUR1,004.00",
      other: "TO EUR SAVINGS",
    },
    {
      number: "3",
      date: "2040/ 1/30",
      amount: "EUR1,004.00",
      kind: "新規お預入",
      depositDate: "2040/ 1/30",
      maturityDate: "2040/ 4/30",
      other: "FROM EUR SAVINGS",
    },
  ];
  const depositPdf = (rows: readonly FixtureDeposit[]) =>
    statementPdf([
      [
        ...chapter(694.5, "お取引明細（異動明細）"),
        ...section(674.3, "■外貨定期性預金"),
        ...timeDepositTable(650.3, "24682468", rows),
      ],
    ]);

  test("reads time deposits as movements of the deposit the balance page names", () => {
    const rows = transactions(depositPdf(DEPOSITS));
    expect(rows.map((row) => [row.sourceAccount, row.amountText, row.description])).toEqual([
      ["prestia-bank:account:24682468:EUR:deposit:00002", "-1000.00", "満期お支払 TO EUR SAVINGS"],
      ["prestia-bank:account:24682468:EUR:deposit:00003", "1004.00", "新規お預入 FROM EUR SAVINGS"],
    ]);
    expect(rows[0]!.extra).toMatchObject({
      depositNumber: "00002",
      depositDate: "2039-10-30",
      maturityDate: "2040-01-30",
      netReceived: "1004.00",
    });
    // No other page states these movements, so there is nothing to match.
    expect((rows[0]!.extra as { _kogane: object })._kogane).not.toHaveProperty("movementKey");
  });

  test("a time-deposit row that contradicts itself refuses the statement", () => {
    const [matured, opened] = DEPOSITS as [FixtureDeposit, FixtureDeposit];
    const { net: _, ...withoutNet } = matured;
    for (const row of [
      withoutNet,
      { ...opened, net: "EUR1.00" },
      { ...opened, depositDate: "2040/ 1/29" },
      { ...matured, maturityDate: "2040/ 1/29" },
      { ...opened, kind: "合成" as FixtureDeposit["kind"] },
      { ...opened, amount: "1,004.00" },
    ])
      expect(code(depositPdf([row]))).toBe("statement-row-unknown");
  });

  test("an unknown section, heading, page frame or file is refused with a closed code", () => {
    const body = (heading: string) => [
      ...chapter(694.5, "お取引明細（異動明細）"),
      ...section(674.3, heading),
      ...savingsTable(650.3, EUR, ROWS, CLOSING).texts,
    ];
    expect(code(statementPdf([body("■合成預金")]))).toBe("statement-section-unknown");
    expect(code(statementPdf([body("■外貨流動性預金")], { notes: [] }))).toBe(
      "statement-chapter-unknown",
    );
    expect(
      code(statementPdf([body("■外貨流動性預金")], { footer: (page) => `Page  ${page}/  9` })),
    ).toBe("statement-page-unknown");
    expect(code(new TextEncoder().encode("%PDF-1.4\n%%EOF\n"))).toBe("pdf-structure-invalid");
  });

  test("accepts only a statement unit's own PDF", () => {
    expect(prestiaBankStatement.accepts(meta())).toBe(true);
    for (const other of [
      { fetchUnitKey: "statement:2040-02" },
      { fetchUnitKey: "statement:2040-13", artifactKey: "statement/2040-13.pdf" },
      { mime: "text/html" },
      { dataset: null },
      { sourceId: "smbc-bank" },
    ])
      expect(prestiaBankStatement.accepts(meta(other))).toBe(false);
  });
});
