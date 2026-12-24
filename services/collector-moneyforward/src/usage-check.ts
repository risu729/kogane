// The run's usage check (ADR 0152): does a linked bank show a product other
// than the ordinary deposits, such as a term deposit, a loan or a fund?
//
// Kogane takes only a bank's total from Money Forward, so a new product there
// changes one number and nothing else. For a bank whose own collector has no
// scheduled run (SMBC) this page is the only daily sight of it.
//
// One answer covers every account of the run, because the run reads them all.
// It says nothing about an account that is no longer linked.
import { parse, type DefaultTreeAdapterMap } from "parse5";
import {
  usageCheckReport,
  type TerminalReport,
  type UsageCheckResult,
} from "../../../packages/collection/src/index";
import type { CollectionManifest, RawArtifact } from "./types";

type Node = DefaultTreeAdapterMap["node"];
type Element = DefaultTreeAdapterMap["element"];

/** The bank table's columns (docs/sources/moneyforward.md, 2026-11-09). */
const BANK_COLUMNS = ["名称", "種類", "番号", "残高"];
/** The card table's columns: card products are the card collectors' to notice. */
const CARD_COLUMNS = ["名称", "種類", "番号", "引き落とし予定額"];
/** The page's deposit table repeats the bank table's rows. */
const DEPOSIT_SECTION = "portfolio_det_depo";
const PRODUCT_SECTION = /^portfolio_det_/u;

/** The `種類` of an ordinary deposit, yen or foreign. */
const ORDINARY = [/普通(?:預金)?$/u, /^外貨$/u];
/** A securities account is collected from the broker itself. */
const SECURITIES = /^証券口座/u;
/** PRESTIA's own names mark its page; its term deposits come from PRESTIA. */
const PRESTIA = /^プレスティア/u;
const PRESTIA_TERM = "外貨定期預金";
const ZERO = /^-?0円$/u;

function elements(node: Node): Element[] {
  const own = "tagName" in node ? [node] : [];
  return "childNodes" in node ? [...own, ...node.childNodes.flatMap(elements)] : own;
}

function text(node: Node): string {
  if ("value" in node) return node.value;
  return "childNodes" in node ? node.childNodes.map(text).join("") : "";
}

function cell(node: Node): string {
  return text(node).replaceAll(/\s+/gu, " ").trim();
}

function attribute(element: Element, name: string): string {
  return element.attrs.find((attr) => attr.name === name)?.value ?? "";
}

function hasClass(element: Element, name: string): boolean {
  return attribute(element, "class").split(/\s+/u).includes(name);
}

/** One account's page. Null when it is a card's, which this check does not watch. */
function pageAnswer(body: string): UsageCheckResult | null {
  const all = elements(parse(body));
  const forms = all.filter(
    (element) => element.tagName === "section" && hasClass(element, "accounts-form"),
  );
  const tables = forms.flatMap((form) =>
    form.childNodes.filter(
      (node): node is Element =>
        "tagName" in node && node.tagName === "table" && hasClass(node, "table-bordered"),
    ),
  );
  if (forms.length !== 1 || tables.length !== 1) return "unreadable";
  const inTable = elements(tables[0]!);
  const columns = JSON.stringify(inTable.filter((e) => e.tagName === "th").map(cell));
  if (columns === JSON.stringify(CARD_COLUMNS)) return null;
  if (columns !== JSON.stringify(BANK_COLUMNS)) return "unreadable";
  const rows = inTable
    .filter((element) => element.tagName === "tr")
    .map((row) => elements(row).filter((element) => element.tagName === "td"))
    .filter((cells) => cells.length > 0)
    .map((cells) => cells.map(cell));
  if (rows.length === 0 || rows.some((cells) => cells.length !== BANK_COLUMNS.length)) {
    return "unreadable";
  }
  const kinds = rows.map((cells) => cells[1]!);
  if (kinds.every((kind) => SECURITIES.test(kind))) return "unused";
  const prestia = kinds.some((kind) => PRESTIA.test(kind));
  const unknown = rows.some(
    ([, kind, , balance]) =>
      !ORDINARY.some((ordinary) => ordinary.test(kind!)) &&
      !(prestia && kind === PRESTIA_TERM) &&
      !ZERO.test(balance!),
  );
  const otherSection = all.some((element) => {
    const id = attribute(element, "id");
    return PRODUCT_SECTION.test(id) && id !== DEPOSIT_SECTION;
  });
  return unknown || otherSection ? "in_use" : "unused";
}

/**
 * The check's report, or none for a run that kept no account page. A run that
 * did not finish may have missed an account, so it never answers `unused`.
 */
export function bankProductReports(
  status: CollectionManifest["status"],
  artifacts: readonly RawArtifact[],
): TerminalReport[] {
  const answers = artifacts
    .filter((artifact) => artifact.dataset === "account-detail")
    .map((artifact) => pageAnswer(artifact.body));
  if (answers.length === 0) return [];
  const result = answers.includes("in_use")
    ? "in_use"
    : status !== "success" || answers.includes("unreadable")
      ? "unreadable"
      : "unused";
  return [usageCheckReport("bank-product", result)];
}
