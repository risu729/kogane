import { buildPdf, textWidth, type DrawnText, type PdfOptions } from "./pdf-fixture.ts";

// Synthetic statements with the positions of the stored PDFs
// (docs/sources/prestia.md "Statement PDF contents") and no provider value.

/** A cell: its text and either its left edge or its right edge. */
export type FixtureCell = [text: string, edge: { x: number } | { right: number }];
/** One row: printed date, withdrawal, deposit, description lines, balance. */
export type FixtureRow = [
  date: string,
  withdrawal: string,
  deposit: string,
  description: string[],
  balance: string,
];

const TITLE = "取引明細書（Statement）";
const FOOTER_Y = 50.3;

export const at = (y: number, ...cells: FixtureCell[]): DrawnText[] =>
  cells.map(([text, edge]) => ({
    text,
    y,
    x: "x" in edge ? edge.x : edge.right - textWidth(text),
  }));

/** One savings table, drawn from `top` downwards; also returns the next free line. */
export function savingsTable(
  top: number,
  account: { number: string; currency: string },
  rows: readonly FixtureRow[],
  closing: [date: string, balance: string] | null,
): { texts: DrawnText[]; next: number } {
  const texts = [
    ...at(
      top,
      ["口座番号", { x: 32.4 }],
      [account.number, { x: 104.4 }],
      ["通貨", { x: 158.4 }],
      [account.currency, { x: 185.4 }],
    ),
    ...at(
      top - 12,
      ["日付", { x: 32.4 }],
      ["お支払金額", { right: 167.4 }],
      ["お預り金額", { right: 266.4 }],
      ["摘要", { x: 275.4 }],
      ["差引残高", { right: 563.4 }],
    ),
  ];
  let y = top - 24;
  for (const [date, withdrawal, deposit, description, balance] of rows) {
    texts.push(
      ...at(
        y,
        [date, { x: 32.4 }],
        // An empty amount is one blank, and an amount is padded with blanks.
        [withdrawal === "" ? " " : withdrawal.padStart(17), { right: 167.4 }],
        [deposit === "" ? " " : deposit.padStart(17), { right: 266.4 }],
        [description[0] ?? "", { x: 275.4 }],
        [balance.padStart(20), { right: 563.4 }],
      ),
    );
    y -= 12;
    for (const line of description.slice(1)) {
      texts.push(...at(y, [line, { x: 275.4 }]));
      y -= 12;
    }
  }
  if (closing) {
    texts.push(...at(y, [closing[0], { x: 32.4 }], [closing[1].padStart(20), { right: 563.4 }]));
    y -= 12;
  }
  return { texts, next: y - 24 };
}

/**
 * One yen savings table: amounts carry `JPY`, no closing line. Rows after
 * `breakAfter` go to `rest`, at the top of the next page without headings.
 */
export function yenTable(
  top: number,
  number: string,
  rows: readonly FixtureRow[],
  breakAfter = rows.length,
): { texts: DrawnText[]; rest: DrawnText[]; next: number } {
  const texts = [
    ...at(top, ["口座番号", { x: 32.4 }], [` ${number}`, { x: 104.4 }]),
    ...at(
      top - 12,
      ["日付", { x: 32.4 }],
      ["お支払金額", { right: 158.4 }],
      ["お預り金額", { right: 239.4 }],
      ["摘要", { x: 248.4 }],
      ["差引残高", { right: 563.4 }],
    ),
  ];
  const rest: DrawnText[] = [];
  let y = top - 24;
  const yen = (text: string): string => (text === "" ? " " : `JPY${text}`.padStart(17));
  rows.forEach(([date, withdrawal, deposit, description, balance], index) => {
    if (index === breakAfter) y = 698.3;
    const page = index < breakAfter ? texts : rest;
    page.push(
      ...at(
        y,
        [date, { x: 32.4 }],
        [yen(withdrawal), { right: 158.4 }],
        [yen(deposit), { right: 239.4 }],
        [description[0] ?? "", { x: 248.4 }],
        [yen(balance), { right: 563.4 }],
      ),
    );
    y -= 12;
    for (const line of description.slice(1)) {
      page.push(...at(y, [line, { x: 248.4 }]));
      y -= 12;
    }
  });
  return { texts, rest, next: y - 24 };
}

/** One time-deposit movement; `net` (after tax) is printed for a maturity only. */
export interface FixtureDeposit {
  number: string;
  date: string;
  amount: string;
  kind: "新規お預入" | "満期お支払";
  depositDate: string;
  maturityDate: string;
  net?: string;
  other: string;
}
export function timeDepositTable(
  top: number,
  account: string,
  rows: readonly FixtureDeposit[],
): DrawnText[] {
  const texts = [
    ...at(top, ["口座番号", { x: 32.4 }], [account, { x: 77.4 }]),
    ...at(
      top - 12,
      ["口座種類", { x: 32.4 }],
      ["日付", { x: 131.4 }],
      ["お支払金額", { right: 302.4 }],
      ["お預り金額", { right: 410.4 }],
      ["摘要", { x: 419.4 }],
    ),
    ...at(
      top - 24,
      ["預入番号", { x: 32.4 }],
      ["（預入日）", { x: 131.4 }],
      ["（税引後受取額）", { right: 302.4 }],
      ["（満期日）", { right: 410.4 }],
    ),
  ];
  let y = top - 36;
  for (const row of rows) {
    const matured = row.kind === "満期お支払";
    texts.push(
      ...at(
        y,
        ["外貨定期預金", { x: 32.4 }],
        [row.date, { x: 135.9 }],
        [matured ? row.amount.padStart(23) : " ", { right: 302.4 }],
        [matured ? " " : row.amount.padStart(23), { right: 410.4 }],
        [row.kind, { x: 419.4 }],
      ),
      ...at(
        y - 12,
        [row.number.padStart(5), { x: 32.4 }],
        [`(${row.depositDate})`, { x: 131.4 }],
        [row.net === undefined ? " " : `(${row.net})`.padStart(25), { right: 302.4 }],
        [`(${row.maturityDate})`, { right: 410.4 }],
        [row.other, { x: 419.4 }],
      ),
    );
    y -= 24;
  }
  return texts;
}

export const chapter = (y: number, text: string): DrawnText[] => [{ x: 32.4, y, size: 14, text }];
export const section = (y: number, text: string): DrawnText[] => at(y, [text, { x: 32.4 }]);

/** Adds each page's title, customer line and numbering, a cover page and the closing notes. */
export function statementPdf(
  bodies: readonly DrawnText[][],
  options: PdfOptions & { notes?: DrawnText[]; footer?: (page: number, of: number) => string } = {},
): Uint8Array {
  const pages = [
    at(446.3, ["【お預り資産の状況】", { x: 37.4 }]),
    ...bodies,
    options.notes ?? [
      ...chapter(676.7, "取引明細書注意事項"),
      { x: 26.9, y: 640, size: 14, text: "お取引明細（異動明細）" },
    ],
  ];
  const footer = options.footer ?? ((page: number, of: number) => `Page  ${page}/  ${of}`);
  return buildPdf(
    pages.map((body, index) => [
      { x: 237.2, y: 769.6, size: 12, text: TITLE },
      ...(index === 0 ? [] : at(745, ["合成　顧客　様", { x: 32.4 }])),
      ...body,
      ...at(
        FOOTER_Y,
        ["SMBC Trust Bank Ltd.", { x: 32.4 }],
        [footer(index + 1, pages.length), { x: 279.9 }],
      ),
    ]),
    options,
  );
}

/** A statement whose only movements are one foreign savings table. */
export function savingsStatement(
  account: { number: string; currency: string },
  rows: readonly FixtureRow[],
  closing: [date: string, balance: string],
): Uint8Array {
  return statementPdf([
    [
      ...chapter(694.5, "お取引明細（異動明細）"),
      ...section(674.3, "■外貨流動性預金"),
      ...savingsTable(650.3, account, rows, closing).texts,
      ...chapter(120, "実現損益の明細"),
    ],
  ]);
}
