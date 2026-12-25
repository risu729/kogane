import { readPdfTextRuns, type PdfTextRun } from "../pdf-text.ts";
import type { ArtifactMeta, Parser, ValuationObservation } from "../types.ts";
import { containerClaim, ParseDiagnostics } from "./coverage.ts";
import { SBI_VC_SOURCE_ACCOUNT, SBI_VC_SOURCE_ID } from "./sbi-vc-common.ts";
import { decimalText, unitScopeAdmitted } from "./util.ts";

/**
 * The provider's own month-end yen values, read from the table
 * 口座残高（現物） of a monthly report PDF
 * (docs/sources/sbi-vc-trade.md, 2026-12-24: month-end values).
 *
 * The table is read in drawing order, four cells a row, and every cell must
 * stand in its column. The rows must add up to the table's own total, so a
 * changed layout is refused instead of losing a currency.
 */
export class SbiVcMonthEndError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "SbiVcMonthEndError";
  }
}
const fail = (code: string): never => {
  throw new SbiVcMonthEndError(code);
};

const DATASET = "monthly-report-pdf";
const KEY = /^monthly-report-(\d{4})(\d{2})(\d{2})-([a-f0-9]{64})\.pdf$/u;
/** The collector's own bound per document. */
const MAX_PDF_BYTES = 4 * 1024 * 1024;

const TABLE = "■口座残高（現物）";
/** The headings as drawn, which is not their order from left to right, and where. */
const HEADINGS = [
  ["評価レート", 371],
  ["残高", 237.5],
  ["日本円換算額（円）", 476.5],
] as const;
const TABLE_TOTAL = "合計";
const TOTAL = "総資産円換算額";

interface Run extends PdfTextRun {
  /** From 1. */
  page: number;
}
interface Row {
  currency: string;
  balance: string;
  /** Null where the report prints `-`: yen, and a currency without a balance. */
  rate: string | null;
  yen: bigint;
  at: Run;
}

/** Left edges a cell of the column may have; the numbers are aligned to the right. */
const COLUMNS = {
  currency: [34, 36],
  balance: [100, 320],
  rate: [320, 460],
  yen: [460, 575],
} as const;
/** The name of the report's total among the subjects; no currency may have it. */
const ALL = "ALL";
/** Texts of one line; the two right-hand cells are drawn one point higher. */
const onLine = (run: Run, first: Run): boolean =>
  run.page === first.page && Math.abs(run.y - first.y) <= 2;
const inColumn = (run: Run, column: keyof typeof COLUMNS): boolean =>
  run.x >= COLUMNS[column][0] && run.x < COLUMNS[column][1];

function amount(run: Run | undefined): string {
  const text = run?.text ?? "";
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/u.test(text)) fail("month-end-amount-invalid");
  return decimalText(text)!.text;
}
function yenAmount(run: Run | undefined): bigint {
  const text = amount(run);
  if (text.includes(".")) fail("month-end-amount-invalid");
  return BigInt(text);
}
const isZero = (text: string): boolean => /^[0.]+$/u.test(text);

function rowOf(cells: readonly Run[]): Row {
  const [currency, balance, rate, yen] = cells;
  if (!currency || !balance || !rate || !yen) return fail("month-end-row-unknown");
  if (
    !/^[A-Za-z0-9]{1,20}$/u.test(currency.text) ||
    currency.text === ALL ||
    !inColumn(currency, "currency") ||
    !inColumn(balance, "balance") ||
    !inColumn(rate, "rate") ||
    !inColumn(yen, "yen") ||
    cells.some((cell) => !onLine(cell, currency))
  )
    fail("month-end-row-unknown");
  const row: Row = {
    currency: currency.text,
    balance: amount(balance),
    rate: rate.text === "-" ? null : amount(rate),
    yen: yenAmount(yen),
    at: yen,
  };
  // What the observed rows have in common; anything else is another table.
  const consistent =
    row.currency === "JPY"
      ? row.rate === null && row.balance === String(row.yen)
      : isZero(row.balance)
        ? row.rate === null && row.yen === 0n
        : row.rate !== null;
  return consistent ? row : fail("month-end-row-unknown");
}

/** The only run with exactly this text. */
function only(runs: readonly Run[], text: string): number {
  const at = runs.findIndex((run) => run.text === text);
  if (at < 0 || runs.findIndex((run, index) => index > at && run.text === text) >= 0)
    fail("month-end-layout-unknown");
  return at;
}

function tableOf(runs: readonly Run[], pages: number): Row[] {
  let at = only(runs, TABLE) + 1;
  const rows: Row[] = [];
  const headings = (): void => {
    HEADINGS.forEach(([text, x], index) => {
      const run = runs[at + index];
      if (run?.text !== text || Math.abs(run.x - x) > 1) fail("month-end-layout-unknown");
    });
    at += HEADINGS.length;
  };
  let page = runs[at - 1]!.page;
  headings();
  for (;;) {
    const run = runs[at];
    if (!run) return fail("month-end-layout-unknown");
    if (run.page !== page) {
      // A page starts with its number, `n / N`, and repeats the headings.
      page += 1;
      const frame = runs.slice(at, at + 3);
      if (frame.map((part) => part.text).join("") !== `${page}/${pages}`)
        fail("month-end-layout-unknown");
      at += 3;
      if (runs[at]?.text !== TABLE_TOTAL) headings();
      continue;
    }
    if (run.text === TABLE_TOTAL) break;
    rows.push(rowOf(runs.slice(at, at + 4)));
    at += 4;
  }
  const total = runs[at + 1];
  if (!total || !inColumn(total, "yen") || !onLine(total, runs[at]!))
    return fail("month-end-layout-unknown");
  if (rows.length === 0 || new Set(rows.map((row) => row.currency)).size !== rows.length)
    fail("month-end-row-unknown");
  if (rows.reduce((sum, row) => sum + row.yen, 0n) !== yenAmount(total))
    fail("month-end-total-mismatch");
  return rows;
}

/** The dates of a run such as `作成基準日：YYYY/MM/DD`. */
function datesOf(runs: readonly Run[], label: string): string[] {
  const found = runs.filter((run) => run.text.startsWith(`${label}：`));
  if (found.length !== 1) fail("month-end-date-unknown");
  return [...found[0]!.text.matchAll(/(\d{4})\/(\d{2})\/(\d{2})/gu)].map((match) =>
    match.slice(1).join("-"),
  );
}

export const sbiVcMonthEndValuations: Parser = {
  name: "sbi-vc-month-end-valuations",
  version: "1.0.0",
  accepts(artifact: ArtifactMeta): boolean {
    const key = KEY.exec(artifact.artifactKey ?? "");
    return (
      artifact.sourceId === SBI_VC_SOURCE_ID &&
      artifact.dataset === DATASET &&
      artifact.mime === "application/pdf" &&
      key !== null &&
      artifact.fetchUnitKey === `monthly-report-${key[1]!}${key[2]!}${key[3]!}`
    );
  },
  parse(bytes, artifact) {
    const key = KEY.exec(artifact.artifactKey ?? "");
    if (!key || !this.accepts(artifact) || key[4] !== artifact.sha256)
      return fail("month-end-metadata-invalid");
    if (
      (artifact.runStatus !== "success" || artifact.runFailureCount !== 0) &&
      !unitScopeAdmitted(artifact)
    )
      fail("month-end-run-ineligible");
    if (!bytes.length || bytes.length > MAX_PDF_BYTES) fail("month-end-size-invalid");
    const pages = readPdfTextRuns(bytes);
    const runs = pages.flatMap((drawn, index) => drawn.map((run) => ({ ...run, page: index + 1 })));
    const asOf = key.slice(1, 4).join("-");
    const period = datesOf(runs, "対象期間");
    if (
      datesOf(runs, "作成基準日").join() !== asOf ||
      period.length !== 2 ||
      period[1] !== asOf ||
      period[0]! > asOf
    )
      fail("month-end-date-unknown");
    const rows = tableOf(runs, pages.length);
    const spotTotal = rows.reduce((sum, row) => sum + row.yen, 0n);
    const headline = only(runs, TOTAL) + 1;
    if (runs[headline + 1]?.text !== "円") fail("month-end-layout-unknown");
    const total = yenAmount(runs[headline]);
    // The two were equal in every report seen. What a leverage account adds to
    // or takes from the headline was never seen: a smaller one is refused.
    if (total < spotTotal) fail("month-end-total-mismatch");
    const diagnostics = new ParseDiagnostics();
    if (total > spotTotal)
      diagnostics.note({
        code: "unknown_fields_preserved",
        locator: `pdf:page=${runs[headline]!.page}`,
        severity: "warning",
        impact: "none",
        message: "sbi_vc_month_end_total_beyond_spot",
      });
    const valuation = (
      name: string,
      yen: bigint,
      at: Run,
      extra: Record<string, unknown>,
    ): ValuationObservation => {
      const amountMinor = Number(yen);
      if (!Number.isSafeInteger(amountMinor)) fail("month-end-amount-invalid");
      return {
        kind: "valuation",
        sourceAccount: SBI_VC_SOURCE_ACCOUNT,
        subject: `portfolio:month-end:${name}`,
        metric: "valuation",
        amountMinor,
        amountText: String(yen),
        amountScale: 0,
        currency: "JPY",
        asOf,
        rawLocator: `pdf:page=${at.page};y=${at.y.toFixed(1)}`,
        extra,
      };
    };
    const held = rows.filter((row) => !isZero(row.balance));
    const observations = [
      ...held.map((row) =>
        valuation(row.currency, row.yen, row.at, {
          currency: row.currency,
          // As printed; only the yen value is checked against the total.
          balance: row.balance,
          rate: row.rate,
          _kogane: { role: "included-currency" },
        }),
      ),
      valuation(ALL, total, runs[headline]!, {
        _kogane: {
          role: "aggregate",
          spotTotal: String(spotTotal),
          zeroBalances: rows.filter((row) => isZero(row.balance)).map((row) => row.currency),
        },
      }),
    ];
    return {
      observations,
      warnings: [],
      issues: diagnostics.issues,
      coverage: [
        containerClaim({
          artifact,
          issues: diagnostics.issues,
          observedCount: observations.length,
          evidenceRefs: ["pdf:table=spot-balances"],
        }),
      ],
    };
  },
};
