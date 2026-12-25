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
   * stored, `in_use` when one gave something else than a file, `unreadable` when
   * not all were read.
   */
  result: UsageCheckResult;
  /** `<account key>/<date>` of each listed statement this run could not get. */
  missing: string[];
  /** By account, the day back to which each listed statement is stored or `missing`. */
  walked: Record<string, string>;
}
/** What earlier runs found, so that a run asks for the rest only. */
export interface StatementArchive {
  /** `<account key>/<date>` of each stored file. */
  stored: string[];
  /** Those listed that no run could get yet. */
  missing: string[];
  walked: Record<string, string>;
}
export const EMPTY_ARCHIVE: StatementArchive = { stored: [], missing: [], walked: {} };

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
    const { files, result, missing, walked, ...rest } = value as Record<string, unknown>;
    if (
      !Array.isArray(files) ||
      !Array.isArray(missing) ||
      !missing.every((key) => {
        const [accountKey = "", date, ...others] = String(key).split("/");
        return accountKeys.includes(accountKey) && isDay(date) && others.length === 0;
      }) ||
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
    return { files: read, result, missing, walked: { ...(walked as Record<string, string>) } };
  } catch {
    return { files: [], result: "unreadable", missing: [], walked: {} };
  }
}

/** The archive once a run's files are stored. */
export function archiveWith(
  archive: StatementArchive,
  report: Pick<StatementReport, "files" | "missing" | "walked">,
): StatementArchive {
  const stored = new Set([...archive.stored, ...report.files.map(statementKey)]);
  return {
    stored: [...stored].sort(),
    missing: [...new Set([...archive.missing, ...report.missing])]
      .filter((key) => !stored.has(key))
      .sort(),
    walked: { ...archive.walked, ...report.walked },
  };
}
