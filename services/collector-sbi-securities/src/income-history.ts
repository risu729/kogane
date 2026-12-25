import { sha256Hex } from "../../../packages/collection/src/digest";
import {
  INCOME_HISTORY_PAGED_SCHEMA,
  INCOME_HISTORY_PAGE_SIZE,
  INCOME_HISTORY_SCHEMA,
  INCOME_HISTORY_START,
  IncomeHistoryError,
  auditIncomeJson,
  incomeHistoryPageCount,
  readIncomeJson,
  validateIncomeHistory,
  type IncomeHistoryBundle,
  type IncomeHistoryKind,
} from "../../../packages/parsers/src/parsers/sbi-income-history-schema";
import { incomeDataset } from "../../../packages/parsers/src/parsers/sbi-income-history";
import type { Artifact } from "./types";

type IncomeHistoryRole = "rows" | "summary" | "all-summary";

/** `page` counts row pages from 1; the first keeps the key it always had. */
export const incomeSourceKey = (kind: IncomeHistoryKind, role: IncomeHistoryRole, page = 1) =>
  `${incomeDataset(kind)}-${role}${page === 1 ? "" : `-page-${String(page).padStart(4, "0")}`}-source.json`;

const incomeSourceKeys = (kind: IncomeHistoryKind, rowPages: number): string[] => [
  ...(kind === "gains" ? [incomeSourceKey(kind, "all-summary")] : []),
  incomeSourceKey(kind, "summary"),
  ...Array.from({ length: rowPages }, (_, index) => incomeSourceKey(kind, "rows", index + 1)),
];

/**
 * Only observed request values. `offset` is the 1-based number of a page's
 * first row: seen on dividends, assumed for gains, whose one row cannot tell.
 */
export function incomeHistoryUrl(
  baseUrl: string,
  kind: IncomeHistoryKind,
  role: IncomeHistoryRole,
  range: { from: string; to: string },
  page = 1,
): URL {
  const path =
    kind === "income"
      ? `/account/api/assets/dividends${role === "rows" ? "" : "/category/summary"}`
      : `/account/api/assets/profit-loss${role === "rows" ? "" : "/summary"}`;
  const url = new URL(path, baseUrl);
  const slash = (date: string) => date.replaceAll("-", "/");
  const params =
    kind === "income"
      ? {
          category: "",
          accountType: "",
          dispositionDateFrom: slash(range.from),
          dispositionDateTo: slash(range.to),
        }
      : {
          baseDateFrom: slash(range.from),
          baseDateTo: slash(range.to),
          baseDateType: "CONTRACT",
          accountType: "",
          product: role === "all-summary" ? "ALL" : "DOMESTIC_STOCK",
          domesticCategory: role === "all-summary" ? "" : "SPOT",
          countryCode: "",
          bondCategory: "",
          fundCategory: "",
        };
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  if (role === "rows") {
    url.searchParams.set("offset", String((page - 1) * INCOME_HISTORY_PAGE_SIZE + 1));
    url.searchParams.set("limit", String(INCOME_HISTORY_PAGE_SIZE));
  }
  return url;
}

/** The independent summary, then every row page its count asks for. */
export async function collectIncomeHistory(options: {
  kind: IncomeHistoryKind;
  today: string;
  fetch: (
    role: IncomeHistoryRole,
    range: { from: string; to: string },
    page: number,
  ) => Promise<Uint8Array>;
  retain: (artifact: Artifact) => void;
}): Promise<void> {
  const { kind } = options;
  const range = { from: INCOME_HISTORY_START, to: options.today };
  const read = async (role: IncomeHistoryRole, page = 1): Promise<string> => {
    const bytes = await options.fetch(role, range, page);
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new IncomeHistoryError("sbi_income_history_schema");
    }
    auditIncomeJson(readIncomeJson(text), kind, role === "rows" ? "rows" : "summary");
    // Retain closed-schema raw financial evidence before precision, category,
    // count and pagination checks; unknown/login/secret payloads never reach it.
    options.retain({
      artifactKey: incomeSourceKey(kind, role, page),
      dataset: `${incomeDataset(kind)}-${role}-source`,
      role: "provider_response",
      mediaType: "application/json",
      body: null,
      bytes,
    });
    return text;
  };
  const allSummaryText = kind === "gains" ? await read("all-summary") : null;
  const summaryText = await read("summary");
  const rowsText = await read("rows");
  const rowPages = incomeHistoryPageCount(summaryText, kind);
  const nextRowsTexts: string[] = [];
  for (let page = 2; page <= rowPages; page += 1) nextRowsTexts.push(await read("rows", page));
  const body: IncomeHistoryBundle = {
    schemaVersion: rowPages === 1 ? INCOME_HISTORY_SCHEMA : INCOME_HISTORY_PAGED_SCHEMA,
    kind,
    requestedRange: range,
    summaryText,
    rowsText,
    ...(rowPages === 1 ? {} : { nextRowsTexts }),
    allSummaryText,
  };
  validateIncomeHistory(body, kind);
  options.retain({
    dataset: incomeDataset(kind),
    mediaType: "application/json",
    body,
    inputArtifactKeys: incomeSourceKeys(kind, rowPages),
    window: range,
  });
}

/** Registration cannot treat missing or altered original inputs as complete. */
export async function incomeHistoryInventoryComplete(
  artifacts: readonly Artifact[],
): Promise<boolean> {
  try {
    for (const kind of ["income", "gains"] as const) {
      const dataset = incomeDataset(kind);
      const sources = artifacts.filter(
        (a) => a.dataset.startsWith(`${dataset}-`) && a.dataset.endsWith("-source"),
      );
      const derived = artifacts.filter((a) => a.dataset === dataset);
      if (sources.length === 0 && derived.length === 0) continue;
      if (derived.length !== 1) return false;
      const artifact = derived[0]!;
      const { bundle } = validateIncomeHistory(artifact.body, kind);
      const texts = [
        ...(bundle.allSummaryText === null ? [] : [bundle.allSummaryText]),
        bundle.summaryText,
        bundle.rowsText,
        ...(bundle.nextRowsTexts ?? []),
      ];
      const keys = incomeSourceKeys(kind, 1 + (bundle.nextRowsTexts?.length ?? 0));
      if (
        sources.length !== keys.length ||
        JSON.stringify(artifact.inputArtifactKeys) !== JSON.stringify(keys) ||
        JSON.stringify(artifact.window) !== JSON.stringify(bundle.requestedRange) ||
        artifact.bytes !== undefined ||
        artifact.role !== undefined ||
        artifact.mediaType !== "application/json" ||
        (artifact.artifactKey !== undefined && artifact.artifactKey !== `${dataset}.json`)
      )
        return false;
      for (const [index, key] of keys.entries()) {
        const source = sources.filter((a) => a.artifactKey === key);
        if (
          source.length !== 1 ||
          source[0]!.role !== "provider_response" ||
          source[0]!.bytes === undefined ||
          source[0]!.mediaType !== "application/json"
        )
          return false;
        if (
          (await sha256Hex(source[0]!.bytes)) !==
          (await sha256Hex(new TextEncoder().encode(texts[index]!)))
        )
          return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}
