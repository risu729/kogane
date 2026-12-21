import { parse } from "parse5";
import type { ArtifactMeta, BalanceObservation, ParseResult, Parser } from "../types.ts";
import { moneyForwardEvidenceOnly } from "./moneyforward-parser.ts";
import type { MoneyForwardDomNode } from "./moneyforward.ts";
import { containerScopeKey, COVERAGE_POLICY_VERSION } from "./coverage.ts";

type Node = MoneyForwardDomNode;
const children = (node: Node): Node[] => (node.childNodes ?? []).filter((n) => n.tagName);
const attr = (node: Node, name: string): string | undefined =>
  node.attrs?.find((a) => a.name === name)?.value;
const hasClass = (node: Node, name: string): boolean =>
  (attr(node, "class") ?? "").split(/\s+/u).includes(name);
function all(node: Node): Node[] {
  return [node, ...(node.childNodes ?? []).flatMap(all)];
}
function text(node: Node): string {
  return (node.value ?? (node.childNodes ?? []).map(text).join("")).replace(/\s+/gu, " ").trim();
}
function fail(code: string): never {
  throw new Error(`moneyforward_detail_${code}`);
}
function integer(value: string, suffix: string): string {
  const number = value.endsWith(suffix) ? value.slice(0, -suffix.length).trim() : "";
  if (!/^(?:0|[1-9]\d*|[1-9]\d{0,2}(?:,\d{3})+)$/u.test(number) || number.length > 40)
    fail("quantity_unparsed");
  return BigInt(number.replaceAll(",", "")).toString();
}
function rows(table: Node, headers: readonly string[], width = headers.length): Node[][] {
  if (all(table).some((n) => n.tagName && !n.sourceCodeLocation?.endTag)) fail("table_incomplete");
  const sections = children(table);
  if (sections.length !== 2 || sections[0]?.tagName !== "thead" || sections[1]?.tagName !== "tbody")
    fail("table_structure_unsupported");
  const head = children(sections[0]!);
  if (head.length !== 1 || head[0]?.tagName !== "tr") fail("header_unsupported");
  const cells = children(head[0]!);
  if (
    cells.some((c) => c.tagName !== "th") ||
    JSON.stringify(cells.map(text)) !== JSON.stringify(headers)
  )
    fail("header_unsupported");
  const body = children(sections[1]!);
  if (body.length < 1 || body.length > 64) fail("row_count_unsupported");
  return body.map((row) => {
    const values = children(row);
    if (row.tagName !== "tr" || values.length !== width || values.some((c) => c.tagName !== "td"))
      fail("row_shape_unsupported");
    return values;
  });
}
// Scheduled withdrawals belong to a different scope from the reported
// point balance. Recognize only the observed heading and payment columns.
// Neither the schedule nor its dates are balance observations.
function cardPayment(headings: Node[], cardRows: Node[][]): string {
  const payment = headings.at(-1)!;
  const heading = text(payment);
  if (children(payment).length !== 0) fail("card_payment_shape_unobserved");
  const undetermined = heading === "引き落とし予定額：未定";
  if (!undetermined) {
    const prefix = "引き落とし予定額合計： ";
    if (headings.length !== 3 || !heading.startsWith(prefix)) fail("card_payment_shape_unobserved");
    integer(heading.slice(prefix.length), "円");
  }
  let scheduled = false;
  for (const row of cardRows) {
    const amount = row[3]!;
    const trailing = row[4]!;
    if (
      children(amount).length !== 0 ||
      children(trailing).length !== 0 ||
      text(trailing) !== "-" ||
      (!undetermined && !hasClass(amount, "number"))
    )
      fail("card_payment_shape_unobserved");
    const value = text(amount);
    if (value === "-") continue;
    const match = /^-([0-9,]+円) \((\d{4}\/\d{2}\/\d{2})\)$/u.exec(value);
    if (undetermined || !match) fail("card_payment_shape_unobserved");
    integer(match[1]!, "円");
    const day = match[2]!.replaceAll("/", "-");
    const date = new Date(day);
    if (
      day.startsWith("0000") ||
      !Number.isFinite(date.getTime()) ||
      date.toISOString().slice(0, 10) !== day
    )
      fail("card_payment_shape_unobserved");
    scheduled = true;
  }
  if (!undetermined && !scheduled) fail("card_payment_shape_unobserved");
  return undetermined ? "card_payment_undetermined" : "card_payment_schedule_excluded";
}

const BANK = ["名称", "種類", "番号", "残高"];
const CARD = ["名称", "種類", "番号", "引き落とし予定額"];
const POINTS = ["名称", "種類", "ポイント・マイル数", "換算レート", "現在の価値"];
const DEBT = ["名称", "残高", "取得日"];
const header = (table: Node): string =>
  JSON.stringify(
    children(table)
      .filter((n) => n.tagName === "thead")
      .flatMap(children)
      .flatMap(children)
      .map(text),
  );

export const moneyForwardDetailBalances: Parser = {
  name: "moneyforward-detail-balances",
  version: "1.0.3",
  accepts: (a: ArtifactMeta) =>
    a.sourceId === "moneyforward-me" &&
    a.dataset === "account-detail" &&
    (a.mime === "text/html" || a.mime === "text/html; charset=utf-8"),
  parse(bytes, artifact): ParseResult {
    if (!moneyForwardDetailBalances.accepts(artifact)) fail("metadata_unsupported");
    // Reuse the frozen boundary's run, identity, size, UTF-8 and document checks.
    moneyForwardEvidenceOnly.parse(bytes, artifact);
    const document = parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes), {
      sourceCodeLocationInfo: true,
    }) as unknown as Node;
    const elements = all(document);
    for (const tag of ["html", "body"]) {
      const roots = elements.filter((node) => node.tagName === tag);
      if (roots.length !== 1 || !roots[0]!.sourceCodeLocation?.endTag) fail("document_incomplete");
    }
    const sections = elements.filter(
      (n) => n.tagName === "section" && hasClass(n, "accounts-form"),
    );
    if (sections.length !== 1) fail("account_surface_unsupported");
    const section = sections[0]!;
    if (!section.sourceCodeLocation?.endTag) fail("account_section_incomplete");
    const main = children(section).filter(
      (n) => n.tagName === "table" && hasClass(n, "table-bordered"),
    );
    const headings = children(section).filter(
      (n) => n.tagName === "h1" && hasClass(n, "heading-small"),
    );
    if (main.length !== 1 || headings.length < 1) fail("account_surface_unsupported");
    const observations: BalanceObservation[] = [];
    const unavailable: string[] = [];
    const emit = (
      metric: string,
      amount: string,
      instrument: string,
      locator: string,
      cells: string[],
    ) => {
      observations.push({
        kind: "balance",
        sourceAccount: `moneyforward-me:${artifact.fetchUnitKey!}`,
        metric,
        amountText: amount,
        amountScale: 0,
        instrument,
        observedAt: artifact.fetchedAt,
        rawLocator: locator,
        extra: {
          cells,
          _kogane: {
            sourceView: "account-detail",
            amountBasis: "provider-reported",
            providerAsOf: "not-observed",
          },
        },
      });
    };
    const mainHeader = header(main[0]!);
    // A card's provider asset total, checked against the point values below.
    let cardAssetTotal: string | null = null;
    let pointTotal = 0n;
    if (mainHeader === JSON.stringify(BANK)) {
      if (headings.length !== 1) fail("account_surface_unsupported");
      const bankRows = rows(main[0]!, BANK);
      if (bankRows.some((cells) => cells.some((cell) => children(cell).length !== 0)))
        fail("bank_cell_shape_unobserved");
      const amounts = bankRows.map((cells) =>
        text(cells[3]!) === "-" ? null : integer(text(cells[3]!), "円"),
      );
      const heading = text(headings[0]!);
      if (!heading.startsWith("資産総額：")) fail("bank_heading_unsupported");
      const total = integer(heading.slice("資産総額：".length), "円");
      if (
        amounts
          .filter((value) => value !== null)
          .reduce((sum, value) => sum + BigInt(value), 0n) !== BigInt(total)
      )
        fail("bank_total_mismatch");
      // Only the provider's aggregate has a stable scope. The duplicate deposit
      // table and unidentified product rows never become additional balances.
      emit(
        "reported_account_value_jpy",
        total,
        "JPY",
        "html:section.accounts-form>h1.heading-small",
        [heading],
      );
      if (amounts.includes(null)) unavailable.push("product_balance_missing");
    } else if (mainHeader === JSON.stringify(CARD)) {
      const cardRows = rows(main[0]!, CARD, 5);
      if (headings.length === 3) {
        // Observed 2026-11-28: the summary also states the asset total (the
        // point value) and a premium-gated debt total before the payment.
        const [asset, debt] = [headings[0]!, headings[1]!];
        const assetText = text(asset);
        if (!assetText.startsWith("資産総額：") || children(asset).length !== 0)
          fail("card_summary_unobserved");
        cardAssetTotal = integer(assetText.slice("資産総額：".length), "円");
        const gate = children(debt);
        if (
          text(debt) !== "負債総額：プレミアム限定" ||
          gate.length !== 1 ||
          gate[0]!.tagName !== "a" ||
          !hasClass(gate[0]!, "restrict-premium-text") ||
          text(gate[0]!) !== "プレミアム限定"
        )
          fail("card_summary_unobserved");
      } else if (headings.length !== 1) fail("card_summary_unobserved");
      unavailable.push(cardPayment(headings, cardRows));
    } else fail("account_kind_unobserved");
    const portfolios = elements.filter(
      (n) => n.tagName === "section" && attr(n, "id") === "portfolio_det_po",
    );
    const seen = new Set<string>();
    for (const portfolio of portfolios) {
      if (!portfolio.sourceCodeLocation?.endTag) fail("portfolio_section_incomplete");
      const tables = all(portfolio).filter(
        (n) => n.tagName === "table" && hasClass(n, "table-pns"),
      );
      if (tables.length !== 1) fail("portfolio_structure_unsupported");
      const table = tables[0]!;
      const shape = header(table);
      if (seen.has(shape)) fail("portfolio_duplicate");
      seen.add(shape);
      if (shape === JSON.stringify(POINTS)) {
        const pointRows = rows(table, POINTS);
        if (pointRows.length !== 1) fail("point_scope_unobserved");
        const values = pointRows[0]!.map(text);
        const quantity = integer(values[2]!, "ポイント");
        if (
          pointRows[0]!.some((cell) => children(cell).length !== 0) ||
          pointRows[0]!.slice(2).some((cell) => !hasClass(cell, "number")) ||
          !/^(?:0|[1-9]\d*)\.\d{2}$/u.test(values[3]!)
        )
          fail("point_rate_unparsed");
        const value = integer(values[4]!, "円");
        const rate = BigInt(values[3]!.replace(".", ""));
        if (BigInt(quantity) * rate !== BigInt(value) * 100n) fail("point_value_mismatch");
        emit(
          "reported_point_quantity",
          quantity,
          "POINT",
          "html:portfolio:points:row=0:quantity",
          values,
        );
        emit("reported_point_value_jpy", value, "JPY", "html:portfolio:points:row=0:value", values);
        pointTotal += BigInt(value);
      } else if (shape === JSON.stringify(DEBT)) {
        const debtRows = rows(table, DEBT);
        if (
          debtRows.some(
            (cells) =>
              !all(cells[1]!).some((n) => hasClass(n, "restrict-premium-text")) ||
              !text(cells[1]!).includes("プレミアム限定") ||
              !hasClass(cells[2]!, "entry-date") ||
              !/^\d{4}\/\d{2}\/\d{2}$/u.test(text(cells[2]!)),
          )
        )
          fail("card_debt_shape_unobserved");
        unavailable.push("card_debt_premium_gated");
      } else fail("portfolio_kind_unobserved");
    }
    if (cardAssetTotal !== null && pointTotal !== BigInt(cardAssetTotal))
      fail("card_asset_total_mismatch");
    unavailable.push("securities_holdings_unobserved");
    return {
      observations,
      warnings: [],
      issues: unavailable.map((code) => ({
        code: "row_unreadable",
        locator: `html:account-detail:${code}`,
        severity: "warning",
        impact: "field",
        message: `moneyforward_detail_${code}`,
      })),
      coverage: [
        {
          claimId: `container:${containerScopeKey(artifact)}`,
          scopeKey: containerScopeKey(artifact),
          mode: "complete-container",
          completeness: observations.length ? "complete" : "partial",
          membershipComplete: observations.length > 0,
          observedCount: observations.length,
          expectedCount: observations.length || null,
          evidenceRefs: ["html:section.accounts-form"],
          policyVersion: COVERAGE_POLICY_VERSION,
          failureCause: null,
          absenceMeaning: observations.length ? "not-applicable" : "unknown",
        },
      ],
    };
  },
};
