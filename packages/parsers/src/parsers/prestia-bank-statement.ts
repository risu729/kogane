import { readPdfTextRuns, type PdfTextRun } from "../pdf-text.ts";
import type { ArtifactMeta, Parser, TransactionObservation } from "../types.ts";
import { containerClaim } from "./coverage.ts";
import { prestiaMovementKeys } from "./prestia-bank-activity.ts";
import { stableFingerprint } from "./sbi-strict.ts";
import { decimalText, decimalToMinorUnits, minorUnitExponent, unitScopeAdmitted } from "./util.ts";

/**
 * The movements in a PRESTIA statement PDF (取引明細書), as observed in the
 * stored statements (docs/sources/prestia.md "Statement PDF contents").
 *
 * Only the chapter お取引明細（異動明細） is read: savings rows with their
 * running balance, and time-deposit rows. A table is read by the positions of
 * its own headings, and a drawn text that fits no column fails the statement,
 * so a changed layout is refused instead of losing a row.
 */
export class PrestiaStatementPdfError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "PrestiaStatementPdfError";
  }
}
const fail = (code: string): never => {
  throw new PrestiaStatementPdfError(code);
};

export const PRESTIA_STATEMENT_DATASET = "prestia-bank-statement-pdf";
const UNIT = /^statement:(\d{4}-(?:0[1-9]|1[0-2]))$/u;
/** The collector's own bound per PDF. */
const MAX_PDF_BYTES = 8 * 1024 * 1024;

const TITLE = "取引明細書（Statement）";
const MOVEMENTS = "お取引明細（異動明細）";
/** The notes that close every statement; they repeat the chapter names. */
const NOTES = "取引明細書注意事項";

interface Cell {
  x: number;
  right: number;
  text: string;
}
interface Line {
  page: number;
  y: number;
  size: number;
  cells: Cell[];
}

const near = (a: number, b: number): boolean => Math.abs(a - b) < 1;

/** The page's text lines from top to bottom, blank runs dropped. */
function linesOf(runs: readonly PdfTextRun[], page: number): Line[] {
  const lines: Line[] = [];
  for (const run of [...runs].sort((a, b) => b.y - a.y || a.x - b.x)) {
    const text = run.text.trim();
    if (text === "") continue;
    const last = lines.at(-1);
    // Amounts are padded with leading spaces, so a cell keeps its drawn edges.
    const cell = { x: run.x, right: run.right, text };
    if (last && near(last.y, run.y)) {
      last.cells.push(cell);
      last.size = Math.max(last.size, run.size);
    } else lines.push({ page, y: run.y, size: run.size, cells: [cell] });
  }
  for (const line of lines) line.cells.sort((a, b) => a.x - b.x);
  return lines;
}
const joined = (line: Line): string => line.cells.map((cell) => cell.text).join("");

/** Every page's body, after its title, customer name and `Page n/ N` are checked and removed. */
function bodyLines(pages: readonly PdfTextRun[][]): Line[] {
  return pages.flatMap((runs, index) => {
    const lines = linesOf(runs, index + 1);
    if (!lines.length || joined(lines[0]!) !== TITLE) fail("statement-page-unknown");
    const footer = lines.at(-1)!;
    const numbering = /^SMBC Trust Bank Ltd\.Page\s*(\d+)\/\s*(\d+)$/u.exec(joined(footer));
    if (!numbering || Number(numbering[1]) !== index + 1 || Number(numbering[2]) !== pages.length)
      fail("statement-page-unknown");
    const body = lines.slice(1, -1);
    // From the second page on, the customer's name stands alone under the title.
    if (index > 0) {
      const name = body.shift();
      if (!name || !joined(name).endsWith("様")) fail("statement-page-unknown");
    }
    return body;
  });
}

const DATE = /^(\d{4})\/([ \d]\d)\/([ \d]\d)$/u;
function isoDate(text: string): string {
  const match = DATE.exec(text);
  if (!match) return fail("statement-date-invalid");
  const iso = `${match[1]}-${match[2]!.replace(" ", "0")}-${match[3]!.replace(" ", "0")}`;
  const parsed = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== iso)
    fail("statement-date-invalid");
  return iso;
}

interface SavingsRow {
  date: string;
  description: string;
  direction: "outflow" | "inflow";
  /** Unsigned, as printed without grouping. */
  amount: { text: string; scale: number };
  balance: string;
  page: number;
  y: number;
}
interface SavingsTable {
  accountNumber: string;
  currency: string;
  rows: SavingsRow[];
}

const SAVINGS = "■外貨流動性預金";
/** Known sections whose rows are not published (docs/sources/prestia.md). */
const NOT_PUBLISHED = new Set(["■外貨定期性預金"]);
const SAVINGS_HEADINGS = ["日付", "お支払金額", "お預り金額", "摘要", "差引残高"];

function printedAmount(text: string): { text: string; scale: number } {
  return (
    (/^[\d,]+(?:\.\d+)?$/u.test(text) && decimalText(text)) || fail("statement-amount-invalid")
  );
}
/** An exact unsigned decimal as an integer of `scale` fraction digits. */
function scaled(text: string, scale: number): bigint {
  const [whole, fraction = ""] = text.split(".") as [string, string?];
  return BigInt(whole + fraction.padEnd(scale, "0"));
}

function savingsTables(lines: readonly Line[]): SavingsTable[] {
  const tables: SavingsTable[] = [];
  let at = 0;
  while (at < lines.length) {
    // 口座番号 | <number> | 通貨 | <ISO code>
    const account = lines[at]!.cells.map((cell) => cell.text);
    if (
      account.length !== 4 ||
      account[0] !== "口座番号" ||
      !/^\d{8}$/u.test(account[1]!) ||
      account[2] !== "通貨" ||
      !/^[A-Z]{3}$/u.test(account[3]!)
    )
      return fail("statement-account-unknown");
    const head = lines[at + 1]?.cells ?? [];
    if (head.map((cell) => cell.text).join("|") !== SAVINGS_HEADINGS.join("|"))
      return fail("statement-table-unknown");
    const [date, withdrawal, deposit, description, balance] = head as [
      Cell,
      Cell,
      Cell,
      Cell,
      Cell,
    ];
    const rows: SavingsRow[] = [];
    let previous: bigint | null = null;
    let closed = false;
    for (at += 2; at < lines.length && lines[at]!.cells[0]!.text !== "口座番号"; at += 1) {
      const line = lines[at]!;
      // Each cell belongs to the column whose edge it shares; any other fails.
      const take = (match: (cell: Cell) => boolean): string | undefined => {
        const found = line.cells.filter(match);
        if (found.length > 1) fail("statement-row-unknown");
        return found[0]?.text;
      };
      const cells = {
        date: take((cell) => near(cell.x, date.x)),
        withdrawal: take((cell) => near(cell.right, withdrawal.right)),
        deposit: take((cell) => near(cell.right, deposit.right)),
        description: take((cell) => near(cell.x, description.x)),
        balance: take((cell) => near(cell.right, balance.right)),
      };
      if (Object.values(cells).filter((cell) => cell !== undefined).length !== line.cells.length)
        fail("statement-row-unknown");
      if (closed) fail("statement-row-unknown");
      if (cells.date === undefined) {
        // A further line of the row's description.
        const row = rows.at(-1);
        if (!row || cells.description === undefined || line.cells.length !== 1)
          return fail("statement-row-unknown");
        row.description += ` ${cells.description}`;
        continue;
      }
      const stated = printedAmount(cells.balance ?? "");
      const scale = minorUnitExponent(account[3]!) ?? fail("statement-account-unknown");
      if (stated.scale > scale) fail("statement-amount-invalid");
      const after = scaled(stated.text, scale);
      if (line.cells.length === 2) {
        // The closing line: a date and the balance the last row left.
        isoDate(cells.date);
        if (previous !== after) fail("statement-balance-mismatch");
        closed = true;
        continue;
      }
      if (
        cells.description === undefined ||
        (cells.withdrawal === undefined) === (cells.deposit === undefined)
      )
        return fail("statement-row-unknown");
      const amount = printedAmount((cells.withdrawal ?? cells.deposit)!);
      if (amount.scale > scale) fail("statement-amount-invalid");
      const moved = scaled(amount.text, scale) * (cells.withdrawal === undefined ? 1n : -1n);
      if (moved === 0n) fail("statement-amount-invalid");
      if (previous !== null && previous + moved !== after) fail("statement-balance-mismatch");
      previous = after;
      rows.push({
        date: isoDate(cells.date),
        description: cells.description,
        direction: cells.withdrawal === undefined ? "inflow" : "outflow",
        amount,
        balance: stated.text,
        page: line.page,
        y: line.y,
      });
    }
    if (!rows.length || !closed) fail("statement-table-unknown");
    tables.push({ accountNumber: account[1]!, currency: account[3]!, rows });
  }
  return tables;
}

/** The savings tables of one statement. */
export function readPrestiaStatement(bytes: Uint8Array): SavingsTable[] {
  const lines = bodyLines(readPdfTextRuns(bytes));
  const notes = lines.findIndex((line) => joined(line) === NOTES);
  if (notes < 0) fail("statement-chapter-unknown");
  const chapters = lines.slice(0, notes);
  const start = chapters.findIndex((line) => joined(line) === MOVEMENTS);
  if (start < 0) return [];
  // Chapter headings are the only text set this large.
  const next = chapters.findIndex((line, index) => index > start && line.size > 13);
  const chapter = chapters.slice(start + 1, next < 0 ? undefined : next);
  const tables: SavingsTable[] = [];
  for (let at = 0; at < chapter.length;) {
    const heading = joined(chapter[at]!);
    const end = chapter.findIndex((line, index) => index > at && joined(line).startsWith("■"));
    const section = chapter.slice(at + 1, end < 0 ? undefined : end);
    if (heading === SAVINGS) tables.push(...savingsTables(section));
    else if (!NOT_PUBLISHED.has(heading)) fail("statement-section-unknown");
    at = end < 0 ? chapter.length : end;
  }
  const accounts = tables.map((table) => `${table.accountNumber}:${table.currency}`);
  if (new Set(accounts).size !== accounts.length) fail("statement-account-unknown");
  return tables;
}

export const prestiaBankStatement: Parser = {
  name: "prestia-bank-statement",
  version: "1.0.0",
  accepts(artifact: ArtifactMeta): boolean {
    const unit = UNIT.exec(artifact.fetchUnitKey ?? "");
    return (
      artifact.sourceId === "prestia" &&
      artifact.dataset === PRESTIA_STATEMENT_DATASET &&
      artifact.mime === "application/pdf" &&
      unit !== null &&
      artifact.artifactKey === `statement/${unit[1]!}.pdf`
    );
  },
  parse(bytes, artifact) {
    if (!this.accepts(artifact)) fail("invalid-artifact-metadata");
    if (
      (artifact.runStatus !== "success" || artifact.runFailureCount !== 0) &&
      !unitScopeAdmitted(artifact)
    )
      fail("unsuccessful-fetch-unit");
    if (!bytes.length || bytes.length > MAX_PDF_BYTES) fail("statement-size-invalid");
    const observations: TransactionObservation[] = [];
    const movementKey = prestiaMovementKeys();
    const occurrences = new Map<string, number>();
    for (const { accountNumber, currency, rows } of readPrestiaStatement(bytes)) {
      const sourceAccount = `prestia-bank:account:${accountNumber}:${currency}`;
      for (const row of rows) {
        const amountText = (row.direction === "outflow" ? "-" : "") + row.amount.text;
        const amountMinor = decimalToMinorUnits(amountText, currency);
        const fingerprint = stableFingerprint({
          account: sourceAccount,
          date: row.date,
          description: row.description,
          amountText,
          currency,
        });
        const occurrence = occurrences.get(fingerprint) ?? 0;
        occurrences.set(fingerprint, occurrence + 1);
        observations.push({
          kind: "transaction",
          sourceAccount,
          externalId: `prestia-bank-statement:${fingerprint}:${occurrence}`,
          status: "posted",
          amountText,
          amountScale: row.amount.scale,
          ...(amountMinor === undefined ? {} : { amountMinor }),
          currency,
          description: row.description,
          asOf: `${row.date}T00:00:00+09:00`,
          observedAt: artifact.fetchedAt,
          rawLocator: `pdf:page=${row.page};y=${row.y.toFixed(1)}`,
          extra: {
            accountNumber,
            balanceAfter: row.balance,
            _kogane: {
              direction: row.direction,
              amountSignSource: "debit-credit-column",
              identityOrigin: "provider-fields-and-occurrence",
              duplicateOccurrenceScope: "capture",
              sourceView: "statement-pdf",
              movementKey: movementKey({ accountNumber, currency, date: row.date, amountText }),
            },
          },
        });
      }
    }
    return {
      observations,
      warnings: [],
      issues: [],
      coverage: [
        containerClaim({
          artifact,
          issues: [],
          observedCount: observations.length,
          evidenceRefs: ["pdf:chapter=movements"],
        }),
      ],
    };
  },
};
