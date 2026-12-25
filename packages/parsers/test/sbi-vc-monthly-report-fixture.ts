import { buildPdf, type DrawnText } from "./pdf-fixture.ts";

export interface MonthEndRow {
  currency: string;
  balance: string;
  rate: string;
  yen: string;
}
export interface MonthlyReport {
  /** `YYYY/MM/DD`. */
  basis: string;
  from: string;
  rows: readonly MonthEndRow[];
  total: string;
  headline: string;
  /** Rows on the first page; the rest goes on the second. */
  firstPage: number;
}

export const MONTHLY_REPORT: MonthlyReport = {
  basis: "2026/09/30",
  from: "2026/09/01",
  rows: [
    { currency: "JPY", balance: "1,234", rate: "-", yen: "1,234" },
    { currency: "AAA", balance: "0.5", rate: "2,000,001", yen: "1,000,000" },
    { currency: "BBB", balance: "0.00", rate: "-", yen: "0" },
    { currency: "C9", balance: "12.345678", rate: "10.5", yen: "129" },
  ],
  total: "1,001,363",
  headline: "1,001,363",
  firstPage: 2,
};

/**
 * A synthetic monthly report with the runs of the observed ones around and
 * inside 口座残高（現物）, in their drawing order and at their positions. The
 * customer's block is replaced by a placeholder.
 */
export function monthlyReportPages(change: Partial<MonthlyReport> = {}): DrawnText[][] {
  const report = { ...MONTHLY_REPORT, ...change };
  const text = (x: number, y: number, value: string, size = 8): DrawnText => ({
    x,
    y,
    size,
    text: value,
    font: "ucs2",
  });
  const frame = (page: number): DrawnText[] =>
    [
      [542.6, String(page)],
      [551.9, "/"],
      [566.6, "3"],
    ].map(([x, value]) => ({
      x: x as number,
      y: 820.6,
      size: 8,
      text: value as string,
      font: "ascii",
    }));
  const headings = (y: number): DrawnText[] => [
    text(371, y, "評価レート"),
    text(237.5, y, "残高"),
    text(476.5, y + 0.5, "日本円換算額（円）"),
  ];
  // Right-aligned like the report's numbers, at half a size per character.
  const aligned = (right: number, y: number, value: string) =>
    text(right - value.length * 4, y, value);
  const rows = (list: readonly MonthEndRow[], top: number): DrawnText[] =>
    list.flatMap((row, index) => {
      const y = top - index * 22;
      return [
        text(35, y, row.currency),
        aligned(314, y, row.balance),
        aligned(455, y + 1, row.rate),
        aligned(571, y + 1, row.yen),
      ];
    });
  const second = report.rows.slice(report.firstPage);
  const totalAt = 761.6 - second.length * 22;
  return [
    [
      ...frame(1),
      text(34, 672.3, "取引報告書 兼 取引残高報告書 兼 証拠金受領通知書（月次）", 18),
      { x: 39, y: 719, size: 8, text: "合成 太郎" },
      text(59, 500.4, "総資産円換算額", 10),
      text(360.1, 501.5, report.headline, 15),
      text(446, 500.4, "円", 10),
      text(483, 567.6, `作成基準日：${report.basis}`),
      text(438.5, 548.6, `対象期間：${report.from} ～ ${report.basis}`),
      text(19, 400.6, "口座状況", 11),
      text(19, 380.4, "■口座残高（現物）", 10),
      ...headings(360.7),
      ...rows(report.rows.slice(0, report.firstPage), 340.6),
    ],
    [
      ...frame(2),
      ...headings(781.7),
      ...rows(second, 761.6),
      text(35, totalAt, "合計"),
      aligned(571, totalAt + 1, report.total),
    ],
    [
      ...frame(3),
      text(20, 749.2, "預託証拠金残高…①"),
      text(318.6, 743.9, "￥0"),
      text(19, 770.4, "■口座残高（レバレッジ）", 10),
    ],
  ];
}

export const monthlyReportPdf = (change: Partial<MonthlyReport> = {}): Uint8Array =>
  buildPdf(monthlyReportPages(change));
