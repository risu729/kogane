import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  SbiVcMonthEndError,
  sbiVcMonthEndValuations as parser,
} from "../src/parsers/sbi-vc-month-end-valuations.ts";
import type { ArtifactMeta } from "../src/types.ts";
import { buildPdf, type DrawnText } from "./pdf-fixture.ts";
import {
  MONTHLY_REPORT,
  monthlyReportPages,
  monthlyReportPdf,
  type MonthEndRow,
} from "./sbi-vc-monthly-report-fixture.ts";

function metaOf(bytes: Uint8Array, change: Partial<ArtifactMeta> = {}): ArtifactMeta {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return {
    id: 1,
    sourceId: "sbi-vc-trade",
    runStatus: "success",
    runFailureCount: 0,
    dataset: "monthly-report-pdf",
    artifactKey: `monthly-report-20260930-${sha256}.pdf`,
    fetchUnitKey: "monthly-report-20260930",
    url: null,
    mime: "application/pdf",
    fetchedAt: "2026-10-10T00:00:00Z",
    sha256,
    ...change,
  };
}
const read = (bytes: Uint8Array, change: Partial<ArtifactMeta> = {}) =>
  parser.parse(bytes, metaOf(bytes, change));
const codeOf = (bytes: Uint8Array, change: Partial<ArtifactMeta> = {}): string => {
  try {
    read(bytes, change);
  } catch (error) {
    if (error instanceof SbiVcMonthEndError) return error.code;
    throw error;
  }
  return "read";
};
/** The report with its drawn texts changed page by page. */
const drawn = (change: (page: DrawnText[], index: number) => DrawnText[]): string =>
  codeOf(buildPdf(monthlyReportPages().map(change)));
const row = (index: number, change: Partial<MonthEndRow>): string =>
  codeOf(
    monthlyReportPdf({
      rows: MONTHLY_REPORT.rows.map((entry, at) =>
        at === index ? { ...entry, ...change } : entry,
      ),
    }),
  );

describe("SBI VC month-end valuations", () => {
  test("publishes the yen value of every currency held and the total", () => {
    const { observations, coverage } = read(monthlyReportPdf());
    expect(
      observations.map((entry) =>
        entry.kind === "valuation"
          ? [entry.subject, entry.metric, entry.amountMinor, entry.currency, entry.asOf]
          : [],
      ),
    ).toEqual([
      ["portfolio:month-end:JPY", "valuation", 1234, "JPY", "2026-09-30"],
      ["portfolio:month-end:AAA", "valuation", 1_000_000, "JPY", "2026-09-30"],
      ["portfolio:month-end:C9", "valuation", 129, "JPY", "2026-09-30"],
      ["portfolio:month-end:ALL", "valuation", 1_001_363, "JPY", "2026-09-30"],
    ]);
    expect(observations[1]!.extra).toMatchObject({ balance: "0.5", rate: "2000001" });
    expect(observations[0]!.extra).toMatchObject({ balance: "1234", rate: null });
    expect(observations[3]!.extra).toEqual({
      _kogane: { role: "aggregate", spotTotal: "1001363", zeroBalances: ["BBB"] },
    });
    expect(observations[2]!.rawLocator).toBe("pdf:page=2;y=740.6");
    expect(coverage).toMatchObject([{ completeness: "complete", observedCount: 4 }]);
  });

  test("reads a table that ends on its first page or only totals on the next", () => {
    expect(codeOf(monthlyReportPdf({ firstPage: 4 }))).toBe("read");
    expect(
      drawn((page, index) => {
        const total = page.findIndex((run) => run.text === "合計");
        // No headings and no rows: the rows are left out of the sum on purpose.
        return index === 1 ? [...page.slice(0, 3), ...page.slice(total)] : page;
      }),
    ).toBe("month-end-total-mismatch");
  });

  test("keeps the report's headline when it is more than the table", () => {
    const { observations, issues, coverage } = read(monthlyReportPdf({ headline: "2,001,363" }));
    expect(observations.at(-1)).toMatchObject({
      amountMinor: 2_001_363,
      extra: { _kogane: { spotTotal: "1001363" } },
    });
    expect(issues).toMatchObject([
      { message: "sbi_vc_month_end_total_beyond_spot", impact: "none", severity: "warning" },
    ]);
    expect(coverage).toMatchObject([{ completeness: "complete" }]);
    expect(codeOf(monthlyReportPdf({ headline: "1,001,362" }))).toBe("month-end-total-mismatch");
  });

  test("refuses rows that do not add up, or that another table would have", () => {
    expect(codeOf(monthlyReportPdf({ total: "1,001,364" }))).toBe("month-end-total-mismatch");
    expect(row(1, { yen: "1,000,001" })).toBe("month-end-total-mismatch");
    expect(row(1, { yen: "1,000,000.5" })).toBe("month-end-amount-invalid");
    expect(row(1, { balance: "1,00" })).toBe("month-end-amount-invalid");
    for (const [index, change] of [
      [0, { balance: "1,235" }],
      [0, { rate: "1" }],
      [1, { rate: "-" }],
      [2, { rate: "10" }],
      [1, { currency: "合成" }],
      [3, { currency: "AAA" }],
      [3, { currency: "ALL" }],
    ] as const)
      expect(row(index, change)).toBe("month-end-row-unknown");
  });

  test("reads a code of one letter or in mixed case", () => {
    for (const currency of ["S", "stETH"]) expect(row(2, { currency })).toBe("read");
  });

  test("refuses a layout it does not know", () => {
    const without = (text: string) => drawn((page) => page.filter((run) => run.text !== text));
    for (const text of ["■口座残高（現物）", "総資産円換算額", "円", "評価レート", "/"])
      expect(without(text)).toBe("month-end-layout-unknown");
    expect(without("合計")).toBe("month-end-row-unknown");
    const moved = (text: string, x: number) =>
      drawn((page) => page.map((run) => (run.text === text ? { ...run, x } : run)));
    expect(moved("2,000,001", 250)).toBe("month-end-row-unknown");
    expect(moved("AAA", 60)).toBe("month-end-row-unknown");
    // The columns of balance and rate change places.
    expect(
      drawn((page) =>
        page.map((run) =>
          run.text === "残高"
            ? { ...run, x: 371 }
            : run.text === "評価レート"
              ? { ...run, x: 237.5 }
              : run,
        ),
      ),
    ).toBe("month-end-layout-unknown");
    expect(
      drawn((page) => page.map((run) => (run.text === "1,001,363" ? { ...run, y: 100 } : run))),
    ).toBe("month-end-layout-unknown");
    // A second table of the same name, or a missing cell.
    expect(drawn((page) => page.flatMap((run) => (run.text === "合計" ? [run, run] : [run])))).toBe(
      "month-end-layout-unknown",
    );
    expect(without("12.345678")).toBe("month-end-row-unknown");
  });

  test("the report must be the month its key names", () => {
    expect(codeOf(monthlyReportPdf({ basis: "2026/10/31" }))).toBe("month-end-date-unknown");
    expect(codeOf(monthlyReportPdf({ from: "2026/10/01" }))).toBe("month-end-date-unknown");
    expect(codeOf(monthlyReportPdf(), { fetchUnitKey: "monthly-report-20261031" })).toBe(
      "month-end-metadata-invalid",
    );
  });

  test("reads only the monthly report, from a complete run or an admitted unit", () => {
    const bytes = monthlyReportPdf();
    const meta = metaOf(bytes);
    for (const change of [
      { sourceId: "sbi-securities" },
      { dataset: "pnl-data-zip" },
      { mime: "application/zip" },
      { artifactKey: null },
    ])
      expect(parser.accepts({ ...meta, ...change })).toBe(false);
    expect(codeOf(bytes, { sha256: "0".repeat(64) })).toBe("month-end-metadata-invalid");
    const partial = { runStatus: "partial", runFailureCount: 1 } as const;
    expect(codeOf(bytes, partial)).toBe("month-end-run-ineligible");
    expect(codeOf(bytes, { ...partial, unitScopeEligibility: "unit-independent-v1" })).toBe("read");
    expect(codeOf(new Uint8Array(4 * 1024 * 1024 + 1))).toBe("month-end-size-invalid");
  });
});
