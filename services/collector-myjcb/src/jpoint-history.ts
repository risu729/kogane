import { parse } from "parse5";
import { readMyJcbJPointResponse } from "../../../packages/domain/src/myjcb-jpoint-response";
import { normalizeJPointHistoryHtml } from "../../../packages/parsers/src/parsers/myjcb-jpoint-history-html";
import { decodeMyJcbHtml, type MyJcbReadClient, type ReadResponse } from "./client";
import { isObservedJPointProduct } from "./jpoint";
import { redactedStatementHtml } from "./parsers";
import { allowedUrl } from "./policy";
import type { JPointCollectionCode, RawArtifact } from "./types";

// The collector may also catch errors from the network and the decoder.
// Only these fixed parser checks can be named in a Worker log.
const HISTORY_CHECKS = [
  "acquisition_date_unparsed",
  "acquisition_duplicate",
  "cell_shape_unsupported",
  "date_cell_unsupported",
  "detail_label_unsupported",
  "detail_shape_unsupported",
  "detail_total_mismatch",
  "document_incomplete",
  "earned_components_mismatch",
  "expiry_month_unparsed",
  "expiry_remaining_mismatch",
  "header_unsupported",
  "html_size_invalid",
  "numeric_cell_unsupported",
  "overview_total_mismatch",
  "panel_incomplete",
  "payment_month_unparsed",
  "positive_expiry_missing",
  "positive_status_unobserved",
  "quantity_unparsed",
  "raw_table_wrapper_unsupported",
  "row_count_unsupported",
  "row_shape_unsupported",
  "row_unsupported",
  "schema_unsupported",
  "status_unobserved",
  "tab_acquisition_mismatch",
  "tab_count_unsupported",
  "tab_membership_mismatch",
  "tab_nesting_unsupported",
  "table_incomplete",
  "table_shape_unsupported",
  "html_mime_unsupported",
] as const;

function html(response: ReadResponse): string {
  if (!/^text\/html(?:;|$)/iu.test(response.contentType))
    throw new Error("myjcb_jpoint_history_html_mime_unsupported");
  return decodeMyJcbHtml(response.body, response.contentType);
}
function offersHistory(input: string): boolean {
  const document = parse(input);
  const target = allowedUrl("jpoint-history").href;
  const base = allowedUrl(
    "jpoint-inquiry",
    new URLSearchParams({ link_id: "myj_main_pointInquiry" }),
  );
  let found = 0;
  const visit = (node: (typeof document)["childNodes"][number]): void => {
    if ("tagName" in node && node.tagName === "a") {
      const href = node.attrs.find((a) => a.name === "href")?.value;
      if (href) {
        try {
          if (new URL(href, base).href === target) found++;
        } catch {
          /* Not an offered read route. */
        }
      }
    }
    if ("childNodes" in node) for (const child of node.childNodes) visit(child);
  };
  for (const child of document.childNodes) visit(child);
  return found > 0;
}
/** Reuse this run's already fetched total; no second JSON request or card switch. */
export async function collectJPointHistory(
  client: Pick<MyJcbReadClient, "get">,
  mypageHtml: string,
  pointArtifacts: readonly RawArtifact[],
): Promise<{ code: JPointCollectionCode; artifacts: RawArtifact[] }> {
  if (!isObservedJPointProduct(mypageHtml)) return { code: "unsupported", artifacts: [] };
  const artifacts: RawArtifact[] = [];
  let stage: "balance" | "inquiry" | "history" | "original" | "sanitized" = "balance";
  function refuse(
    reason:
      | (typeof HISTORY_CHECKS)[number]
      | "balance_missing"
      | "total_unavailable"
      | "history_link_missing"
      | "evidence_mismatch"
      | "unclassified",
  ) {
    console.warn(JSON.stringify({ event: "myjcb-jpoint-history-refused", stage, reason }));
    return { code: "unavailable" as const, artifacts };
  }
  try {
    const balance = pointArtifacts.find((a) => a.dataset === "jpoint-balance");
    if (!balance) return refuse("balance_missing");
    const value = JSON.parse(
      typeof balance.body === "string"
        ? balance.body
        : new TextDecoder("utf-8", { fatal: true }).decode(balance.body),
    );
    const total = readMyJcbJPointResponse(value).result.pointJsonInfo.totalPointInfo;
    if (!total.pointDispFlag || !/^(?:[0-9]+|[0-9]{1,3}(?:,[0-9]{3})+)$/u.test(total.point))
      return refuse("total_unavailable");
    stage = "inquiry";
    const inquiry = html(
      await client.get("jpoint-inquiry", new URLSearchParams({ link_id: "myj_main_pointInquiry" })),
    );
    artifacts.push({
      dataset: "jpoint-inquiry",
      filename: "jpoint-inquiry.html",
      mediaType: "text/html; charset=utf-8",
      body: redactedStatementHtml(inquiry),
    });
    if (!offersHistory(inquiry)) return refuse("history_link_missing");
    stage = "history";
    const raw = html(await client.get("jpoint-history"));
    const sanitized = redactedStatementHtml(raw);
    artifacts.push({
      dataset: "jpoint-history-html",
      filename: "jpoint-history.html",
      mediaType: "text/html; charset=utf-8",
      body: sanitized,
    });
    // Validate original closures before the sanitizer serializes a repaired
    // DOM. The retained, sanitized bytes must describe the identical measures.
    stage = "original";
    const normalized = normalizeJPointHistoryHtml(
      raw,
      BigInt(total.point.replaceAll(",", "")).toString(),
    );
    stage = "sanitized";
    if (
      JSON.stringify(normalizeJPointHistoryHtml(sanitized, normalized.reportedTotal)) !==
      JSON.stringify(normalized)
    )
      return refuse("evidence_mismatch");
    artifacts.push({
      dataset: "jpoint-history",
      filename: "jpoint-history.json",
      mediaType: "application/json",
      body: JSON.stringify(normalized),
    });
    return { code: "collected", artifacts };
  } catch (error) {
    return refuse(historyRefusal(error));
  }
}

function historyRefusal(error: unknown): (typeof HISTORY_CHECKS)[number] | "unclassified" {
  try {
    const message = error instanceof Error ? error.message : "";
    return (
      HISTORY_CHECKS.find((check) => message === `myjcb_jpoint_history_${check}`) ?? "unclassified"
    );
  } catch {
    // Keep any pages already captured even for an unreadable exception.
    return "unclassified";
  }
}
