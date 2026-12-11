// A JCB debit period's original files (ADR 0101's 2026-12-10 amendment). Kept
// apart from `myjcb-statement-export.ts`, which a versioned parser imports, so
// that the credit parser's code digest does not change with the debit envelope.
/** The JCB debit card statement CSV's first section and its header (docs/sources/myjcb.md, 2026-12-09). */
export const MYJCB_DEBIT_CSV_SECTION = "◆ご利用明細内訳（お振替済分）";
export const MYJCB_DEBIT_CSV_HEADERS = [
  "ご利用者",
  "お振替日",
  "ご利用先など",
  "お振替金額（￥）",
  "摘要",
  "承認番号",
] as const;
export type MyJcbDebitExportKind = "csv" | "pdf";

/**
 * A debit period's original file, checked against the one observed envelope
 * before it is kept byte for byte (ADR 0101's 2026-12-10 amendment). Its rows
 * are never parsed: the period's HTML page already publishes them.
 */
export function validateMyJcbDebitExport(kind: MyJcbDebitExportKind, bytes: Uint8Array): void {
  if (bytes.length === 0 || bytes.length > 8 * 1024 * 1024) fail();
  if (kind === "pdf") {
    validatePdf(bytes);
    return;
  }
  const csv = new TextDecoder("shift_jis", { fatal: true }).decode(bytes);
  if (csv.includes("\0") || csv.charCodeAt(0) === 0xfeff || /(?<!\r)\n|\r(?!\n)/u.test(csv)) fail();
  const lines = csv.split("\r\n");
  const sections = lines.flatMap((line, index) =>
    columns(line)?.join("\0") === MYJCB_DEBIT_CSV_SECTION ? [index] : [],
  );
  const headers = lines.flatMap((line, index) =>
    columns(line)?.join("\0") === MYJCB_DEBIT_CSV_HEADERS.join("\0") ? [index] : [],
  );
  if (
    sections.length !== 1 ||
    headers.length !== 1 ||
    headers[0] !== sections[0]! + 1 ||
    !lines.slice(0, sections[0]).some((line) => line.trim() !== "")
  )
    fail();
}
function validatePdf(bytes: Uint8Array): void {
  if (
    new TextDecoder("ascii").decode(bytes.subarray(0, 8)) !== "%PDF-1.4" ||
    !/%%EOF[\t\r\n ]*$/u.test(new TextDecoder("ascii").decode(bytes.subarray(-1024)))
  )
    fail();
}
function columns(line: string): string[] | null {
  const result: string[] = [];
  let value = "";
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === '"') {
      if (quoted && line[index + 1] === '"') {
        value += '"';
        index += 1;
      } else quoted = !quoted;
    } else if (char === "," && !quoted) {
      result.push(value);
      value = "";
    } else value += char;
  }
  if (quoted) return null;
  return [...result, value];
}
function fail(): never {
  throw new Error("myjcb_statement_export_unsupported");
}
