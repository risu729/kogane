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
      ...at(640, ["お取引明細（異動明細）", { x: 26.9 }]),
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
