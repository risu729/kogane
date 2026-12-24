import { readPdfTextRuns, type PdfTextRun } from "../pdf-text.ts";
import type { ArtifactMeta, Parser, TransactionObservation } from "../types.ts";
import { containerClaim } from "./coverage.ts";
import { prestiaMovementKeys } from "./prestia-bank-activity.ts";
import { stableFingerprint } from "./sbi-strict.ts";
import { decimalText, decimalToMinorUnits, unitScopeAdmitted } from "./util.ts";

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
    const cell = { x: run.x, right: run.right ?? fail("statement-font-unknown"), text };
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

interface StatementRow {
  date: string;
  description: string;
  direction: "outflow" | "inflow";
  /** Unsigned, as printed without grouping or currency. */
  amount: Amount;
  page: number;
  y: number;
}
interface SavingsRow extends StatementRow {
  balance: string;
}
interface SavingsTable {
  /** As printed: a 7-digit account shows only its last three digits (`XXXX123`). */
  accountNumber: string;
  currency: string;
  rows: SavingsRow[];
}
/** One time-deposit movement; the savings row beside it is its other side. */
interface DepositRow extends StatementRow {
  accountNumber: string;
  currency: string;
  /** Five digits, as the balance page prints it. */
  depositNumber: string;
  depositDate: string;
  maturityDate: string;
  /** Paid out after tax; stated on a maturity row only. */
  netReceived?: string;
}

/** An amount as printed without grouping, exact. */
interface Amount {
  text: string;
  scale: number;
}
/** Fraction digits the balance check keeps; no currency prints more. */
const CHECK_SCALE = 6;
/** An exact unsigned decimal as an integer of `CHECK_SCALE` fraction digits. */
function scaled(amount: Amount): bigint {
  if (amount.scale > CHECK_SCALE) fail("statement-amount-invalid");
  const [whole, fraction = ""] = amount.text.split(".") as [string, string?];
  return BigInt(whole + fraction.padEnd(CHECK_SCALE, "0"));
}
/** An unsigned amount after exactly the prefix its table prints. */
function printedAmount(text: string, prefix: string): Amount {
  const digits = text.startsWith(prefix) ? text.slice(prefix.length) : "";
  return (
    (/^[\d,]+(?:\.\d+)?$/u.test(digits) && decimalText(digits)) || fail("statement-amount-invalid")
  );
}
const labels = (line: Line | undefined): string =>
  (line?.cells ?? []).map((cell) => cell.text).join("|");

/**
 * A line's cells by column. A cell belongs to the column whose heading edge it
 * shares (left for text, right for amounts); any other cell fails the line.
 */
function columns<Name extends string>(
  line: Line,
  edges: Readonly<Record<Name, { x: number } | { right: number }>>,
): Partial<Record<Name, string>> {
  const found: Partial<Record<Name, string>> = {};
  for (const cell of line.cells) {
    const names = (Object.keys(edges) as Name[]).filter((name) => {
      const edge = edges[name];
      return "x" in edge ? near(cell.x, edge.x) : near(cell.right, edge.right);
    });
    if (names.length !== 1 || found[names[0]!] !== undefined) return fail("statement-row-unknown");
    found[names[0]!] = cell.text;
  }
  return found;
}

const YEN_SAVINGS = "■円普通預金";
const FOREIGN_SAVINGS = "■外貨流動性預金";
const FOREIGN_TIME = "■外貨定期性預金";
const SAVINGS_HEADINGS = "日付|お支払金額|お預り金額|摘要|差引残高";
/** The row that opens an account, with no money in it. */
const OPENING = "お預り（おはじめ）";

/**
 * The account a table names. Only the foreign savings table states a currency;
 * a savings account of the provider's 7-digit form is masked to three digits.
 */
function accountLine(line: Line, foreign: boolean): { accountNumber: string; currency: string } {
  const match = (
    foreign ? /^口座番号\|(\d{8})\|通貨\|([A-Z]{3})$/u : /^口座番号\|(\d{8}|XXXX\d{3})$/u
  ).exec(labels(line));
  if (!match) return fail("statement-account-unknown");
  return { accountNumber: match[1]!, currency: match[2] ?? "JPY" };
}

function savingsTables(lines: readonly Line[], foreign: boolean): SavingsTable[] {
  const tables: SavingsTable[] = [];
  let at = 0;
  while (at < lines.length) {
    const account = accountLine(lines[at]!, foreign);
    const head = lines[at + 1];
    if (labels(head) !== SAVINGS_HEADINGS) return fail("statement-table-unknown");
    const [date, withdrawal, deposit, description, balance] = head!.cells as [
      Cell,
      Cell,
      Cell,
      Cell,
      Cell,
    ];
    const edges = {
      date: { x: date.x },
      withdrawal: { right: withdrawal.right },
      deposit: { right: deposit.right },
      description: { x: description.x },
      balance: { right: balance.right },
    };
    const prefix = foreign ? "" : account.currency;
    const rows: SavingsRow[] = [];
    let previous: bigint | null = null;
    let current: SavingsRow | null = null;
    let closed = false;
    // A table that reaches the page's end goes on at the top of the next page,
    // without its headings.
    for (at += 2; at < lines.length && lines[at]!.cells[0]!.text !== "口座番号"; at += 1) {
      const line = lines[at]!;
      const cells = columns(line, edges);
      if (closed) fail("statement-row-unknown");
      if (cells.date === undefined) {
        // A further line of the row's description.
        if (!current || cells.description === undefined || line.cells.length !== 1)
          return fail("statement-row-unknown");
        current.description += ` ${cells.description}`;
        continue;
      }
      const rowDate = isoDate(cells.date);
      const stated = printedAmount(cells.balance ?? "", prefix);
      const after = scaled(stated);
      if (foreign && line.cells.length === 2) {
        // The closing line: a date and the balance the last row left.
        if (previous !== after) fail("statement-balance-mismatch");
        closed = true;
        continue;
      }
      if (
        cells.description === undefined ||
        (cells.withdrawal === undefined) === (cells.deposit === undefined)
      )
        return fail("statement-row-unknown");
      const amount = printedAmount((cells.withdrawal ?? cells.deposit)!, prefix);
      const moved = scaled(amount) * (cells.withdrawal === undefined ? 1n : -1n);
      if (moved === 0n) {
        // Only the row that opens an account moves nothing; it is no movement.
        if (cells.description !== OPENING || after !== 0n || previous !== null)
          fail("statement-amount-invalid");
        previous = after;
        current = null;
        continue;
      }
      if (previous !== null && previous + moved !== after) fail("statement-balance-mismatch");
      previous = after;
      current = {
        date: rowDate,
        description: cells.description,
        direction: cells.withdrawal === undefined ? "inflow" : "outflow",
        amount,
        balance: stated.text,
        page: line.page,
        y: line.y,
      };
      rows.push(current);
    }
    if (previous === null || closed !== foreign) fail("statement-table-unknown");
    tables.push({ ...account, rows });
  }
  return tables;
}

const TIME_HEADINGS = [
  "口座種類|日付|お支払金額|お預り金額|摘要",
  "預入番号|（預入日）|（税引後受取額）|（満期日）",
];
const NEW_DEPOSIT = "新規お預入";
const MATURITY = "満期お支払";

/** Two lines per movement: what moved, then the deposit it belongs to. */
function timeDeposits(lines: readonly Line[]): DepositRow[] {
  const rows: DepositRow[] = [];
  let at = 0;
  while (at < lines.length) {
    const { accountNumber } = accountLine(lines[at]!, false);
    const [upper, lower] = [lines[at + 1], lines[at + 2]];
    if (labels(upper) !== TIME_HEADINGS[0] || labels(lower) !== TIME_HEADINGS[1])
      return fail("statement-table-unknown");
    const [kind, , withdrawal, deposit, description] = upper!.cells as [
      Cell,
      Cell,
      Cell,
      Cell,
      Cell,
    ];
    const first = rows.length;
    for (at += 3; at < lines.length && lines[at]!.cells[0]!.text !== "口座番号"; at += 2) {
      const [line, detail] = [lines[at]!, lines[at + 1]];
      if (!detail) return fail("statement-row-unknown");
      // Dates are set off their heading, so they are the cell that fits no edge.
      const split = (whole: Line): { date: string; rest: Line } => {
        const [head, middle, ...rest] = whole.cells;
        if (!head || !middle) return fail("statement-row-unknown");
        return { date: middle.text, rest: { ...whole, cells: [head, ...rest] } };
      };
      const edges = {
        kind: { x: kind.x },
        withdrawal: { right: withdrawal.right },
        deposit: { right: deposit.right },
        description: { x: description.x },
      };
      const moved = split(line);
      const cells = columns(moved.rest, edges);
      const named = split(detail);
      const details = columns(named.rest, edges);
      const matured = cells.description === MATURITY;
      const money = /^([A-Z]{3})(.+)$/u.exec((matured ? cells.withdrawal : cells.deposit) ?? "");
      const date = isoDate(moved.date);
      const number = /^\d{1,5}$/u.exec(details.kind ?? "")?.[0];
      const bracketed = (text: string | undefined): string =>
        /^\((.+)\)$/u.exec(text ?? "")?.[1] ?? fail("statement-row-unknown");
      if (
        cells.kind !== "外貨定期預金" ||
        !(matured || cells.description === NEW_DEPOSIT) ||
        (matured ? cells.deposit : cells.withdrawal) !== undefined ||
        !money ||
        !number ||
        details.description === undefined ||
        matured !== (details.withdrawal !== undefined)
      )
        return fail("statement-row-unknown");
      const depositDate = isoDate(bracketed(named.date));
      const maturityDate = isoDate(bracketed(details.deposit));
      if ((matured ? maturityDate : depositDate) !== date) fail("statement-row-unknown");
      const currency = money[1]!;
      const amount = printedAmount(money[2]!, "");
      if (scaled(amount) === 0n) fail("statement-amount-invalid");
      rows.push({
        accountNumber,
        currency,
        depositNumber: number.padStart(5, "0"),
        depositDate,
        maturityDate,
        ...(matured
          ? { netReceived: printedAmount(bracketed(details.withdrawal), currency).text }
          : {}),
        date,
        description: `${cells.description} ${details.description}`,
        direction: matured ? "outflow" : "inflow",
        amount,
        page: line.page,
        y: line.y,
      });
    }
    if (rows.length === first) fail("statement-table-unknown");
  }
  return rows;
}

const CHAPTER_SIZE = 13;
/** The first heading line of every movement table. */
const MOVEMENT_TABLES = new Set([SAVINGS_HEADINGS, TIME_HEADINGS[0]!]);

export interface PrestiaStatementRows {
  savings: SavingsTable[];
  deposits: DepositRow[];
}

/** Every movement of one statement, table by table. */
export function readPrestiaStatement(bytes: Uint8Array): PrestiaStatementRows {
  const lines = bodyLines(readPdfTextRuns(bytes));
  const result: PrestiaStatementRows = { savings: [], deposits: [] };
  const notes = lines.findIndex((line) => joined(line) === NOTES);
  if (notes < 0) fail("statement-chapter-unknown");
  const chapters = lines.slice(0, notes);
  const start = chapters.findIndex((line) => joined(line) === MOVEMENTS);
  // Chapter headings are the only text set this large.
  const next = chapters.findIndex((line, index) => index > start && line.size > CHAPTER_SIZE);
  const chapterEnd = next < 0 ? chapters.length : next;
  // A second movement chapter, or a movement table outside the chapter, means
  // the layout changed: its rows must not be left out unnoticed.
  // The notes name the chapter in the same large text, but hold no table.
  if (
    lines.some(
      (line, index) =>
        (start < 0 || index < start || index >= chapterEnd) &&
        (MOVEMENT_TABLES.has(labels(line)) ||
          (index < notes && line.size > CHAPTER_SIZE && joined(line).startsWith("お取引明細"))),
    )
  )
    fail("statement-chapter-unknown");
  if (start < 0) return result;
  const chapter = chapters.slice(start + 1, chapterEnd);
  if (!chapter.length) fail("statement-section-unknown");
  for (let at = 0; at < chapter.length;) {
    const heading = joined(chapter[at]!);
    const end = chapter.findIndex((line, index) => index > at && joined(line).startsWith("■"));
    const section = chapter.slice(at + 1, end < 0 ? undefined : end);
    if (!section.length) fail("statement-section-unknown");
    if (heading === YEN_SAVINGS) result.savings.push(...savingsTables(section, false));
    else if (heading === FOREIGN_SAVINGS) result.savings.push(...savingsTables(section, true));
    else if (heading === FOREIGN_TIME) result.deposits.push(...timeDeposits(section));
    else fail("statement-section-unknown");
    at = end < 0 ? chapter.length : end;
  }
  const accounts = result.savings.map((table) => `${table.accountNumber}:${table.currency}`);
  if (new Set(accounts).size !== accounts.length) fail("statement-account-unknown");
  return result;
}

export const prestiaBankStatement: Parser = {
  name: "prestia-bank-statement",
  // 1.0.1: the shared PDF reader reads two more fonts; a statement in either is refused.
  version: "1.0.1",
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
    const { savings, deposits } = readPrestiaStatement(bytes);
    const observations: TransactionObservation[] = [];
    const movementKey = prestiaMovementKeys();
    const occurrences = new Map<string, number>();
    const publish = (
      row: StatementRow,
      sourceAccount: string,
      currency: string,
      stated: Record<string, unknown>,
      identity: Record<string, unknown> = {},
    ) => {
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
          ...stated,
          _kogane: {
            direction: row.direction,
            amountSignSource: "debit-credit-column",
            identityOrigin: "provider-fields-and-occurrence",
            duplicateOccurrenceScope: "capture",
            sourceView: "statement-pdf",
            ...identity,
          },
        },
      });
    };
    for (const { accountNumber, currency, rows } of savings)
      for (const row of rows)
        publish(
          row,
          `prestia-bank:account:${accountNumber}:${currency}`,
          currency,
          { accountNumber, balanceAfter: row.balance },
          {
            movementKey: movementKey({
              accountNumber,
              currency,
              date: row.date,
              amountText: (row.direction === "outflow" ? "-" : "") + row.amount.text,
            }),
          },
        );
    for (const row of deposits)
      publish(
        row,
        `prestia-bank:account:${row.accountNumber}:${row.currency}:deposit:${row.depositNumber}`,
        row.currency,
        {
          accountNumber: row.accountNumber,
          depositNumber: row.depositNumber,
          depositDate: row.depositDate,
          maturityDate: row.maturityDate,
          ...(row.netReceived === undefined ? {} : { netReceived: row.netReceived }),
        },
      );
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
