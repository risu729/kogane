import { parse, type DefaultTreeAdapterMap } from "parse5";
import { safeErrorDetails } from "../../../packages/collector-diagnostics/src/index";
import {
  validateMyJcbDebitExport,
  type MyJcbDebitExportKind,
} from "../../../packages/domain/src/myjcb-debit-export";
import {
  readMyJcbDebitPage,
  readMyJcbDebitMenu,
  myJcbDebitOtherIsEmpty,
  myJcbDebitSelectedSequence,
} from "../../../packages/domain/src/myjcb-debit-page";
import { decodeMyJcbHtml, type MyJcbReadClient } from "./client";
import { documentBudget, type DocumentBudget } from "./documents";
import { redactedStatementHtml } from "./parsers";
import { assertAllowedRequest, MYJCB_ORIGIN } from "./policy";
import {
  StopConditionError,
  type DebitOtherCode,
  type RawArtifact,
  type UnreadMonth,
} from "./types";

const DEBIT_DETAIL_URL = `${MYJCB_ORIGIN}/iss-pc/member/debit/details/debitDetail.html`;
const DEBIT_EXPORT_PATHS: Readonly<Record<MyJcbDebitExportKind, string>> = {
  csv: "/iss-pc/member/debit/details/debitDetailCsv.html",
  pdf: "/iss-pc/member/debit/details/debitDetailPdf.html",
};

/** The closed codes a skipped file is logged with; any other failure is `unavailable`. */
const SKIP_CODES = [
  "myjcb_statement_export_budget_exhausted",
  "myjcb_statement_export_too_large",
  "myjcb_statement_export_headers_unsupported",
  "myjcb_statement_export_unsupported",
] as const;

export function debitDocumentFilename(sequence: number, kind: MyJcbDebitExportKind): string {
  if (!Number.isInteger(sequence) || sequence < 0 || sequence > 14)
    throw new Error("myjcb_debit_document_sequence_invalid");
  return `debit-document-${String(sequence).padStart(2, "0")}.${kind}`;
}

/**
 * The original files one debit period's page offers: only an anchor whose
 * href is exactly the observed path with `seq` equal to the page's own
 * sequence and no other parameter. Empty periods offer none
 * (docs/sources/myjcb.md 2026-12-09).
 */
export function debitDocumentOffers(
  html: string,
  sequence: number,
): readonly MyJcbDebitExportKind[] {
  const found = new Set<MyJcbDebitExportKind>();
  const visit = (node: DefaultTreeAdapterMap["node"]): void => {
    if ("tagName" in node && node.tagName === "a") {
      const href = node.attrs.find((attr) => attr.name === "href")?.value;
      if (href !== undefined) {
        let url: URL | undefined;
        try {
          url = new URL(href, DEBIT_DETAIL_URL);
        } catch {
          url = undefined;
        }
        const kind = (Object.keys(DEBIT_EXPORT_PATHS) as MyJcbDebitExportKind[]).find(
          (candidate) => url?.pathname === DEBIT_EXPORT_PATHS[candidate],
        );
        if (
          url !== undefined &&
          kind !== undefined &&
          url.origin === MYJCB_ORIGIN &&
          !url.hash &&
          !url.username &&
          !url.password &&
          [...url.searchParams.keys()].join("&") === "seq" &&
          url.searchParams.get("seq") === String(sequence)
        ) {
          try {
            assertAllowedRequest(kind === "csv" ? "debit-csv" : "debit-pdf", "GET", url);
            found.add(kind);
          } catch {
            // Not an offer the allow-list admits: never requested.
          }
        }
      }
    }
    if ("childNodes" in node) for (const child of node.childNodes) visit(child);
  };
  visit(parse(html));
  return (["csv", "pdf"] as const).filter((kind) => found.has(kind));
}

/**
 * Keeps one period's offered files byte for byte, CSV then PDF. A file that
 * cannot be kept is a logged closed code and never fails the period: its rows
 * are already in the page (ADR 0101's 2026-12-10 amendment). A file request
 * answered with a redirect, 401, 403 or 429 says the session is no longer
 * usable (README stop conditions), so `stopped` is set and nothing further is
 * requested, as for credit files.
 */
async function collectDebitDocuments(
  client: Pick<MyJcbReadClient, "get">,
  html: string,
  sequence: number,
  budget: DocumentBudget,
): Promise<{ readonly kept: RawArtifact[]; readonly stopped: boolean }> {
  const kept: RawArtifact[] = [];
  let stopped = false;
  for (const kind of debitDocumentOffers(html, sequence)) {
    let code: string;
    if (budget.remainingBytes === 0) {
      code = "myjcb_statement_export_budget_exhausted";
    } else {
      try {
        const response = await client.get(
          kind === "csv" ? "debit-csv" : "debit-pdf",
          new URLSearchParams({ seq: String(sequence) }),
          { maxResponseBytes: Math.min(8 * 1024 * 1024, budget.remainingBytes) },
        );
        if (response.body.byteLength > budget.remainingBytes)
          throw new StopConditionError("myjcb_statement_export_budget_exhausted");
        validateMyJcbDebitExport(kind, new Uint8Array(response.body));
        budget.remainingBytes -= response.body.byteLength;
        kept.push({
          dataset: `debit-${kind}`,
          filename: debitDocumentFilename(sequence, kind),
          body: response.body,
          mediaType: kind === "csv" ? "text/csv; charset=windows-31j" : "application/pdf",
          statementState: "debit",
        });
        continue;
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        code =
          SKIP_CODES.find((known) => known === message) ?? "myjcb_statement_export_unavailable";
        const status = safeErrorDetails(error).httpStatus;
        stopped =
          status === 401 ||
          status === 403 ||
          status === 429 ||
          (status !== undefined && status >= 300 && status < 400);
      }
    }
    console.warn(JSON.stringify({ event: "myjcb-debit-document-skipped", sequence, kind, code }));
    if (stopped) break;
  }
  return { kept, stopped };
}

export async function collectDebit(
  client: Pick<MyJcbReadClient, "get">,
  budget: DocumentBudget = documentBudget(),
): Promise<{
  readonly periodCount: number;
  readonly artifacts: RawArtifact[];
  readonly unreadMonths: readonly UnreadMonth[];
  readonly stop?: {
    readonly code: "debit";
    readonly position: number;
    readonly capturedMonthCount: number;
  };
}> {
  const menu = await client.get(
    "debit-menu",
    new URLSearchParams({ link_id: "myj_main_debitDetailMenu" }),
  );
  const menuHtml = decodeMyJcbHtml(menu.body, menu.contentType);
  const sequences = readMyJcbDebitMenu(parse(menuHtml), "ordinary");
  const artifacts: RawArtifact[] = [
    {
      dataset: "debit-menu",
      filename: "debit-menu.html",
      body: redactedStatementHtml(menuHtml),
      mediaType: "text/html; charset=utf-8",
      statementState: "debit",
    },
  ];
  const unreadMonths: UnreadMonth[] = [];
  // Kept apart so the captured period count stays the count of pages.
  const documents: RawArtifact[] = [];
  for (const sequence of sequences) {
    let detailHtml: string;
    try {
      const detail = await client.get(
        "debit-detail",
        new URLSearchParams({ seq: String(sequence) }),
      );
      detailHtml = decodeMyJcbHtml(detail.body, detail.contentType);
    } catch {
      const captured = artifacts.length - 1;
      return {
        artifacts: [...artifacts, ...documents],
        unreadMonths,
        periodCount: captured,
        stop: { code: "debit", position: sequence, capturedMonthCount: captured },
      };
    }
    let selected = false;
    try {
      const page = parse(detailHtml);
      selected = myJcbDebitSelectedSequence(page) === sequence;
      if (!selected) throw new Error("myjcb_debit_selected_sequence_mismatch");
      readMyJcbDebitPage(page);
    } catch {
      unreadMonths.push({ position: sequence, code: "rows_unstated" });
    }
    artifacts.push({
      dataset: "debit-detail",
      filename: `debit-detail-${String(sequence).padStart(2, "0")}.html`,
      body: redactedStatementHtml(detailHtml),
      mediaType: "text/html; charset=utf-8",
      statementState: "debit",
    });
    // The originals are kept even when the page's rows could not be read,
    // but only from a page that is the period it was asked for.
    if (selected) {
      const files = await collectDebitDocuments(client, detailHtml, sequence, budget);
      documents.push(...files.kept);
      // Session denial on a file stops the debit reads here; this period's
      // page and every earlier one stay kept and counted.
      if (files.stopped) {
        const captured = artifacts.length - 1;
        return {
          artifacts: [...artifacts, ...documents],
          unreadMonths,
          periodCount: captured,
          stop: { code: "debit", position: sequence, capturedMonthCount: captured },
        };
      }
    }
  }
  return { periodCount: sequences.length, artifacts: [...artifacts, ...documents], unreadMonths };
}

// Menu values are redacted in the retained HTML. Count only the shapes of
// refused options, while the original is still available. This cannot supply
// any sequence to the reader.
function refusedMenuShape(document: DefaultTreeAdapterMap["document"]) {
  const shape = { selects: 0, options: 0, placeholders: 0, latest: 0, duplicates: 0, unknown: 0 };
  const visit = (node: DefaultTreeAdapterMap["node"], seen?: Set<string>): void => {
    if ("tagName" in node && node.tagName === "select") {
      if (!node.attrs.some((attr) => attr.name === "name" && attr.value === "seq")) return;
      shape.selects++;
      seen = new Set();
    }
    if (seen && "tagName" in node && node.tagName === "option") {
      shape.options++;
      const value = node.attrs.find((attr) => attr.name === "value")?.value;
      if (value === "") shape.placeholders++;
      else if (value === "0") shape.latest++;
      else if (!value || !/^(?:[1-9]|1[0-4])$/u.test(value)) shape.unknown++;
      else if (seen.has(value)) shape.duplicates++;
      else seen.add(value);
    }
    if ("childNodes" in node) for (const child of node.childNodes) visit(child, seen);
  };
  visit(document);
  return shape;
}

/**
 * The menu's answer for a card without the service (2026-12-24): the site's
 * error page, whose heading and only lead text say so. Every other error page
 * stays a refusal. The menu is asked for again on every run, so a card that
 * gains the service is read from then on.
 */
function saysOtherStatementsAreNotOffered(document: DefaultTreeAdapterMap["document"]): boolean {
  const headings: string[] = [];
  const leads: string[] = [];
  let selects = 0;
  const text = (node: DefaultTreeAdapterMap["node"]): string =>
    "value" in node ? node.value : "childNodes" in node ? node.childNodes.map(text).join("") : "";
  const visit = (node: DefaultTreeAdapterMap["node"]): void => {
    if ("tagName" in node) {
      const classes = (node.attrs.find((attr) => attr.name === "class")?.value ?? "").split(/\s+/u);
      if (node.tagName === "h1" && classes.includes("heading01-01"))
        headings.push(text(node).replace(/\s+/gu, ""));
      if (node.tagName === "p" && classes.includes("lead-text"))
        leads.push(text(node).replace(/\s+/gu, ""));
      if (node.tagName === "select") selects++;
    }
    if ("childNodes" in node) for (const child of node.childNodes) visit(child);
  };
  visit(document);
  return (
    selects === 0 &&
    headings.length === 1 &&
    headings[0] === "エラーが発生しました" &&
    leads.length === 1 &&
    leads[0] === "申し訳ございませんがお客様のカードではこのサービスを利用できません。"
  );
}

/** The separately offered other-statement periods never replace ordinary differences. */
export async function collectDebitOther(client: Pick<MyJcbReadClient, "get">): Promise<{
  readonly artifacts: RawArtifact[];
  readonly code: DebitOtherCode;
}> {
  const artifacts: RawArtifact[] = [];
  let code: DebitOtherCode = "complete";
  const event = "myjcb-debit-other-refused";
  let menuPage: DefaultTreeAdapterMap["document"] | undefined;
  try {
    const menu = await client.get("debit-other-menu");
    const html = decodeMyJcbHtml(menu.body, menu.contentType);
    artifacts.push({
      dataset: "debit-other-menu",
      filename: "debit-other-menu.html",
      body: redactedStatementHtml(html),
      mediaType: "text/html; charset=utf-8",
    });
    menuPage = parse(html);
    if (saysOtherStatementsAreNotOffered(menuPage)) {
      console.info(JSON.stringify({ event: "myjcb-debit-other-not-offered" }));
      return { artifacts, code: "not_offered" };
    }
    const sequences = readMyJcbDebitMenu(menuPage, "other");
    for (const sequence of sequences) {
      try {
        const response = await client.get(
          "debit-other-detail",
          new URLSearchParams({ seq: String(sequence), inquiry: "照会" }),
        );
        const page = decodeMyJcbHtml(response.body, response.contentType);
        artifacts.push({
          dataset: "debit-other-detail",
          filename: `debit-other-detail-${String(sequence).padStart(2, "0")}.html`,
          body: redactedStatementHtml(page),
          mediaType: "text/html; charset=utf-8",
        });
        if (!myJcbDebitOtherIsEmpty(parse(page)) && code === "complete") {
          console.warn(JSON.stringify({ event, reason: "detail_shape_unsupported" }));
          code = "partial";
        }
      } catch {
        console.warn(JSON.stringify({ event, reason: "detail_read_failed" }));
        return { artifacts, code: "partial" };
      }
    }
  } catch {
    console.warn(
      JSON.stringify(
        menuPage === undefined
          ? { event, reason: "menu_read_failed" }
          : { event, reason: "menu_shape_unsupported", ...refusedMenuShape(menuPage) },
      ),
    );
    code = "partial";
  }
  return { artifacts, code };
}
