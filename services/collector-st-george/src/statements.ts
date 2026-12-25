import type { UsageCheckResult } from "../../../packages/collection/src/index";

/** One eStatement of an account as the bank sent it (#1254). */
export interface StatementFile {
  accountKey: string;
  /** The date the bank lists it under, `YYYY-MM-DD`. */
  date: string;
  bytes: Uint8Array;
}
export interface StatementReport {
  /** The files this run read; those of earlier runs are not read again. */
  files: StatementFile[];
  /**
   * The usage check's answer (ADR 0152): `unused` when every listed statement is
   * stored, `in_use` when one gives no file, `unreadable` when not all were read.
   */
  result: UsageCheckResult;
  /** By account, the day back to which every listed statement is stored. */
  walked: Record<string, string>;
}
/** What earlier runs stored, so that a run asks for the rest only. */
export interface StatementArchive {
  /** `<account key>/<date>` of each stored file. */
  stored: string[];
  walked: Record<string, string>;
}
export const EMPTY_ARCHIVE: StatementArchive = { stored: [], walked: {} };

const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_STATEMENT_BYTES = 6 * 1024 * 1024;
const PDF_PREFIX = new TextEncoder().encode("%PDF-");

export const statementKey = ({ accountKey, date }: Pick<StatementFile, "accountKey" | "date">) =>
  `${accountKey}/${date}`;

function isDay(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const day = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === value;
}

/** Refuses anything but distinct PDFs of the run's own accounts. */
export function checkStatementFiles(
  files: readonly StatementFile[],
  accountKeys: readonly string[],
): void {
  const seen = new Set<string>();
  let total = 0;
  for (const file of files) {
    const key = statementKey(file);
    total += file.bytes.byteLength;
    if (
      !accountKeys.includes(file.accountKey) ||
      !isDay(file.date) ||
      seen.has(key) ||
      file.bytes.byteLength > MAX_FILE_BYTES ||
      total > MAX_STATEMENT_BYTES ||
      !PDF_PREFIX.every((byte, index) => file.bytes[index] === byte)
    )
      throw new Error("invalid-statement-file");
    seen.add(key);
  }
}

/**
 * The container's answer. Anything unexpected in it leaves every file of the run
 * out, and never costs the run its accounts.
 */
export function parseStatementReport(
  value: unknown,
  accountKeys: readonly string[],
): StatementReport {
  try {
    const { files, result, walked, ...rest } = value as Record<string, unknown>;
    if (
      !Array.isArray(files) ||
      typeof walked !== "object" ||
      walked === null ||
      !Object.entries(walked).every(([key, day]) => accountKeys.includes(key) && isDay(day)) ||
      !(result === "unused" || result === "in_use" || result === "unreadable") ||
      Object.keys(rest).length > 0
    )
      throw new Error("invalid-statement-report");
    const read = files.map((entry: { accountKey: string; date: string; pdf: string }) => ({
      accountKey: entry.accountKey,
      date: entry.date,
      bytes: Uint8Array.from(atob(entry.pdf), (character) => character.charCodeAt(0)),
    }));
    checkStatementFiles(read, accountKeys);
    return { files: read, result, walked: { ...(walked as Record<string, string>) } };
  } catch {
    return { files: [], result: "unreadable", walked: {} };
  }
}

/** The archive once a run's files are stored. */
export function archiveWith(
  archive: StatementArchive,
  report: Pick<StatementReport, "files" | "walked">,
): StatementArchive {
  return {
    stored: [...new Set([...archive.stored, ...report.files.map(statementKey)])].sort(),
    walked: { ...archive.walked, ...report.walked },
  };
}
