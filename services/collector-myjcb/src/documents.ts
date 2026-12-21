import type { MyJcbExportKind } from "../../../packages/domain/src/myjcb-statement-export";
import {
  MYJCB_CREDIT_CSV_HEADERS,
  validateMyJcbCreditCsvText,
  validateMyJcbCreditExport,
} from "../../../packages/domain/src/myjcb-statement-export";
import { parse, type DefaultTreeAdapterMap } from "parse5";
import type { CreditReadClient } from "./credit";
import { assertAllowedRequest, MYJCB_ORIGIN } from "./policy";
import type { RawArtifact } from "./types";

export interface StatementDocumentResult {
  readonly period: string;
  readonly kind: MyJcbExportKind;
  readonly code: "collected" | "unavailable" | "budget_exhausted";
}
/** One request-scoped budget is shared across every connection in a Worker run. */
export interface DocumentBudget {
  remainingBytes: number;
}
export const MAX_DOCUMENT_RUN_BYTES = 32 * 1024 * 1024;
export const documentBudget = (): DocumentBudget => ({ remainingBytes: MAX_DOCUMENT_RUN_BYTES });

export function documentFilename(period: string, kind: MyJcbExportKind): string {
  if (!/^\d{4}-(?:0[1-9]|1[0-2])$/u.test(period)) throw new Error("myjcb_document_period_invalid");
  return `credit-document-${period}.${kind}`;
}
export function documentUnitKey(connection: string, period: string, kind: MyJcbExportKind): string {
  documentFilename(period, kind);
  return `${connection}:document:credit:${period}:${kind}`;
}

/** Only exact observed hrefs authorize requests; unrelated PDF labels do not. */
export function creditDocumentOffers(
  html: string,
  position: number,
): {
  readonly kinds: readonly MyJcbExportKind[];
  readonly unavailableKinds: readonly MyJcbExportKind[];
} {
  const found = new Set<MyJcbExportKind>();
  const unavailable = new Set<MyJcbExportKind>();
  const visit = (node: DefaultTreeAdapterMap["node"]): void => {
    if ("tagName" in node && node.tagName === "a") {
      const href = node.attrs.find((attr) => attr.name === "href")?.value;
      if (href !== undefined) {
        let url: URL;
        try {
          url = new URL(href, `${MYJCB_ORIGIN}/iss-pc/member/details_inquiry/detail.html`);
        } catch {
          return;
        }
        const kind =
          url.pathname === "/iss-pc/member/details_inquiry/detailDbPdf.html"
            ? "pdf"
            : url.pathname === "/iss-pc/member/details_inquiry/detail.html" &&
                url.searchParams.get("output") === "csv"
              ? "csv"
              : url.pathname === "/iss-pc/member/details_inquiry/detail.html" &&
                  url.searchParams.get("output") === "money"
                ? "ofx"
                : undefined;
        if (kind !== undefined) {
          const operation =
            kind === "csv" ? "credit-csv" : kind === "pdf" ? "credit-pdf" : "credit-ofx";
          try {
            if (
              url.hash ||
              url.username ||
              url.password ||
              url.searchParams.get("detailMonth") !== String(position)
            )
              throw new Error("myjcb_document_offer_unsupported");
            assertAllowedRequest(operation, "GET", url);
            found.add(kind);
          } catch {
            unavailable.add(kind);
          }
        }
      }
    }
    if ("childNodes" in node) for (const child of node.childNodes) visit(child);
  };
  visit(parse(html));
  return {
    kinds: [...found].filter((kind) => !unavailable.has(kind)),
    unavailableKinds: [...unavailable],
  };
}

// Only inspect bytes the shared validator already refused. No diagnostic
// can accept a file or alter the pinned document parser's validation.
function rejectedCsvReason(bytes: Uint8Array) {
  if (!bytes.length || bytes.length > 8 * 1024 * 1024) return "unsupported";
  let csv: string;
  try {
    csv = new TextDecoder("shift_jis", { fatal: true }).decode(bytes);
  } catch {
    return "csv_encoding";
  }
  if (csv.includes("\0") || csv.charCodeAt(0) === 0xfeff) return "csv_control";
  if (/(?<!\r)\n|\r(?!\n)/u.test(csv)) return "csv_line_ending";
  const lines = csv.split("\r\n");
  let header: number | undefined;
  for (const [index, line] of lines.entries()) {
    if (!line.includes(MYJCB_CREDIT_CSV_HEADERS[0])) continue;
    try {
      // A fixed preamble isolates one candidate header and reuses the
      // validator's exact label and quoting checks.
      validateMyJcbCreditCsvText("preamble\r\n" + line);
    } catch {
      continue;
    }
    if (header !== undefined) return "csv_header_repeated";
    header = index;
  }
  if (header === undefined) return "csv_header_missing";
  return lines.slice(0, header).some((line) => line.trim() !== "")
    ? "unsupported"
    : "csv_preamble_missing";
}

const EXPORT_REASONS = [
  "budget_exhausted",
  "too_large",
  "headers_unsupported",
  "unsupported",
  "csv_encoding",
  "csv_control",
  "csv_line_ending",
  "csv_header_missing",
  "csv_header_repeated",
  "csv_preamble_missing",
] as const;

export function creditDocumentRefusal(error: unknown): string {
  try {
    const message = error instanceof Error ? error.message : "";
    return (
      EXPORT_REASONS.find((code) => message === `myjcb_statement_export_${code}`) ?? "unclassified"
    );
  } catch {
    // An unreadable exception must not stop the remaining files.
    return "unclassified";
  }
}

export async function fetchCreditDocument(
  client: CreditReadClient,
  position: number,
  period: string,
  kind: MyJcbExportKind,
  remainingBytes: number,
): Promise<RawArtifact> {
  const filename = documentFilename(period, kind);
  const operation = kind === "csv" ? "credit-csv" : kind === "pdf" ? "credit-pdf" : "credit-ofx";
  const output = kind === "csv" ? "csv" : kind === "pdf" ? "pdf" : "money";
  const response = await client.get(
    operation,
    new URLSearchParams({ detailMonth: String(position), output }),
    { maxResponseBytes: Math.min(8 * 1024 * 1024, remainingBytes) },
  );
  if (response.body.byteLength > remainingBytes)
    throw new Error("myjcb_statement_export_budget_exhausted");
  const bytes = new Uint8Array(response.body);
  try {
    validateMyJcbCreditExport(kind, bytes);
  } catch (error) {
    if (kind === "csv")
      throw new Error(`myjcb_statement_export_${rejectedCsvReason(bytes)}`, { cause: error });
    throw error;
  }
  return {
    dataset: `credit-${kind}`,
    filename,
    body: response.body,
    mediaType:
      kind === "csv"
        ? "text/csv; charset=windows-31j"
        : kind === "pdf"
          ? "application/pdf"
          : "application/x-ofx; charset=utf-8",
    statementState: "confirmed",
    period,
  };
}
