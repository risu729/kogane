import { parse, type DefaultTreeAdapterMap } from "parse5";
import { validSmbcAccountContext } from "../../../packages/domain/src/smbc-account-context.ts";
import { validSmbcForeignAccountContext } from "../../../packages/domain/src/smbc-foreign-account-context.ts";
import type { PrestiaBankBalancePage } from "../../../packages/parsers/src/parsers/prestia-bank-html.ts";
type Node = DefaultTreeAdapterMap["node"];
const nodes = (node: Node): Node[] => [
  node,
  ...("childNodes" in node ? node.childNodes.flatMap(nodes) : []),
];
const content = (node: Node): string =>
  node.nodeName === "#text"
    ? (node as DefaultTreeAdapterMap["textNode"]).value
    : "childNodes" in node
      ? node.childNodes.map(content).join("")
      : "";
const attr = (node: Node, name: string): string =>
  "attrs" in node ? (node.attrs.find((a) => a.name === name)?.value ?? "") : "";
const tag = (node: Node, name: string): boolean => "tagName" in node && node.tagName === name;
const normalize = (value: string) => value.replace(/\s+/gu, " ").trim();
const providers = [
  {
    heading: "三井住友銀行",
    label: "三井住友銀行（MoneyForward連携）",
    source: "smbc-bank",
    reason:
      "照合できる直接取得の口座番号がありません。連携には円預金と外貨の複数項目が含まれます。",
  },
  {
    heading: "SBI新生銀行",
    label: "SBI新生銀行（MoneyForward連携）",
    source: "sbi-shinsei-bank",
    reason: "支店・口座番号と直接取得の接続識別子を照合する根拠が不足しています。",
  },
  {
    heading: "SMBC信託銀行プレスティア(旧シティバンク)",
    label: "SMBC信託銀行 PRESTIA（MoneyForward連携）",
    source: "prestia",
    reason:
      "照合できるPRESTIA預金の直接取得の口座番号がありません。GLOBAL PASSのデビット利用は預金口座とは別の対象です。",
  },
  {
    heading: "エポスカード",
    label: "エポスカード（MoneyForward連携）",
    source: "epos",
    reason: "連携先の名称だけでは、直接取得したカードやプリペイド残高との対応を確認できません。",
  },
  {
    heading: "三井住友カード (VpassID)",
    label: "三井住友カード（MoneyForward連携）",
    source: "vpass",
    reason:
      "連携には複数カードとポイントが含まれ、保存原本のカード番号欄は空です。カード名だけでは直接取得の各カードと対応付けられません。",
  },
] as const;
export interface ConnectionDetail {
  label: string;
  relatedSource: string | null;
  reason: string;
  rows: { name: string; product: string; number: string }[];
}
/** Private verifier: original identifiers remain in memory and never enter the review record. */
export function readConnectionDetail(html: string): ConnectionDetail {
  if (new TextEncoder().encode(html).byteLength > 8 * 1024 * 1024)
    throw new Error("connection_detail_size");
  const all = nodes(parse(html));
  const headings = all.filter((n) => tag(n, "h1")).map((n) => normalize(content(n)));
  const provider = providers.filter((p) => headings.includes(p.heading));
  // The public EPOS service name is distinct from prepaid and business
  // cards. Allow it only as the sole heading, never as an alias or substring.
  if (provider.length !== 1 || (provider[0]?.source === "epos" && headings.length !== 1))
    throw new Error("connection_provider_heading_ambiguous");
  const tables = all.filter((n) => tag(n, "table") && attr(n, "class") === "table table-bordered");
  if (tables.length !== 1) throw new Error("connection_summary_ambiguous");
  const rows = nodes(tables[0]!)
    .filter((n) => tag(n, "tr"))
    .map((row) =>
      ("childNodes" in row ? row.childNodes : [])
        .filter((n) => tag(n, "td") || tag(n, "th"))
        .map((n) => normalize(content(n))),
    );
  if (
    rows.length < 2 ||
    rows.length > 100 ||
    rows[0]?.slice(0, 3).join("|") !== "名称|種類|番号" ||
    rows.some((r) => r.length < 4)
  )
    throw new Error("connection_summary_shape");
  const p = provider[0]!;
  return {
    label: p.label,
    relatedSource: p.source,
    reason: p.reason,
    rows: rows.slice(1).map((r) => ({ name: r[0]!, product: r[1]!, number: r[2]! })),
  };
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("connection_direct_shape");
  return value as Record<string, unknown>;
}
function section(value: unknown): {
  request: Record<string, unknown>;
  response: Record<string, unknown>;
} {
  const v = object(value);
  const error = object(v.errorInfo);
  if (
    error.statusID !== "00000" ||
    typeof error.statusMessage !== "string" ||
    error.statusMessage.toLowerCase() !== "success"
  )
    throw new Error("connection_direct_response_failed");
  return { request: object(v.requestParam), response: object(v.responseParam) };
}
/** Branch+display number identifies the shared provider connection, never a 15-digit leaf account. */
export function verifyShinseiConnection(
  detail: ConnectionDetail,
  top: unknown,
  summary: unknown,
): { directSourceAccounts: string[] } {
  if (detail.relatedSource !== "sbi-shinsei-bank") throw new Error("connection_wrong_provider");
  if (
    object(object(top).header).adapterResultCode !== "0" ||
    object(object(summary).header).adapterResultCode !== "0"
  )
    throw new Error("connection_direct_response_failed");
  const topResponse = object(object(top).responseParam);
  const summaryResponse = object(object(summary).responseParam);
  const overview = section(topResponse.overview);
  const activity = section(topResponse.activity);
  const branch = section(summaryResponse.branchFetch);
  const overviewSummary = section(summaryResponse.summary);
  const category = section(summaryResponse.category);
  const principal = overview.request.nationalid;
  if (
    typeof principal !== "string" ||
    !/^\d{10}$/u.test(principal) ||
    [activity, branch, overviewSummary, category].some((s) => s.request.nationalid !== principal)
  )
    throw new Error("connection_principal_conflict");
  if (
    typeof branch.response.branchCode !== "string" ||
    !/^\d{3,4}$/u.test(branch.response.branchCode) ||
    typeof branch.response.branchName !== "string"
  )
    throw new Error("connection_branch_shape");
  if (
    detail.rows.length !== 2 ||
    detail.rows
      .map((r) => r.product)
      .sort()
      .join("|") !== ["円普通預金", "SBIハイパー預金"].sort().join("|")
  )
    throw new Error("connection_product_scope_changed");
  for (const row of detail.rows) {
    const match = /^(.*?)\((\d{3})\)$/u.exec(row.name);
    // A name or number of an unknown shape is not compared.
    if (!match || !/^\d{7}$/u.test(row.number)) throw new Error("connection_number_format");
    if (
      normalize(match[1]!) !== normalize(branch.response.branchName) ||
      Number(match[2]) !== Number(branch.response.branchCode) ||
      match[2]! + row.number !== principal
    )
      throw new Error("connection_number_mismatch");
  }
  const savings = overview.response.savingsDetails;
  if (!Array.isArray(savings) || savings.length < 1 || savings.length > 100)
    throw new Error("connection_leaf_inventory_invalid");
  const accounts = savings.map((v) => object(v).accountNo);
  if (
    accounts.some((a) => typeof a !== "string" || !/^\d{15}$/u.test(a)) ||
    new Set(accounts).size !== accounts.length ||
    !accounts.includes(activity.response.accountNo)
  )
    throw new Error("connection_leaf_inventory_invalid");
  return { directSourceAccounts: (accounts as string[]).map((a) => `sbi-shinsei:${a}`) };
}

/**
 * What a number verifier found: the direct source account references (the
 * first element of `source_accounts.reference_json`) whose number one or more
 * MoneyForward rows show, and how many MoneyForward rows showed no number the
 * direct capture has (a product the direct collector does not read, such as
 * SMBC's foreign ordinary deposit before its number is recorded).
 */
export interface NumberMatch {
  directSourceAccounts: string[];
  unmatchedRows: number;
}

/** The yen ordinary deposit the SMBC normalizers name (`smbc-direct.ts`). */
export const SMBC_ORDINARY_YEN_REFERENCE = "smbc-bank:ordinary-yen";
/** The AUD foreign ordinary deposit the SMBC balance parser names (`smbc-foreign-ordinary.ts`). */
export const SMBC_FOREIGN_ORDINARY_AUD_REFERENCE = "smbc-bank:ordinary-foreign-aud";

/** What the SMBC verifier found, and whether the AUD capture could be compared. */
export interface SmbcNumberMatch extends NumberMatch {
  /**
   * False when no AUD capture was given or it carries no foreign account
   * context (captures before the collector recorded it): rows that match no
   * yen number were then not compared with the AUD account.
   */
  foreignCompared: boolean;
}

/** Digits without leading zeros: MoneyForward drops them and the AUD selector is kept as sent. */
const significant = (digits: string) => digits.replace(/^0+(?=\d)/u, "");

/**
 * SMBC (ADR 0133). MoneyForward shows the branch by name (`<name> 支店`) and
 * the account number without its leading zeros; the direct normalized balance
 * carries the branch code and the seven-digit account number the login
 * selected (ADR 0034). The branch cannot be compared, so the evidence is the
 * account number alone: a row matches when its digits, padded to seven, equal
 * the selected number. Throws `connection_direct_witness_missing` when the
 * capture has no selection (captures before ADR 0034),
 * `connection_number_format` on a number of another shape, and
 * `connection_number_mismatch` when no row matches.
 *
 * With the newest AUD balance capture (`foreign-ordinary-aud-balance`) that
 * carries the foreign ordinary account the login selected (ADR 0133's
 * amendment of 2026-12-07), a row the yen number does not match is compared
 * with that account number, both without leading zeros, and a match also
 * pins the AUD reference. The yen match stays required: the AUD account alone
 * never confirms the connection. An AUD capture without that context is not
 * compared (`foreignCompared` false), never refused.
 */
export function verifySmbcConnection(
  detail: ConnectionDetail,
  normalized: unknown,
  foreignBalance: unknown = null,
): SmbcNumberMatch {
  if (detail.relatedSource !== "smbc-bank") throw new Error("connection_wrong_provider");
  const account = object(normalized).account;
  if (!validSmbcAccountContext(account)) throw new Error("connection_direct_witness_missing");
  if (detail.rows.some((row) => !/^\d{1,7}$/u.test(row.number)))
    throw new Error("connection_number_format");
  const rest = detail.rows.filter((row) => row.number.padStart(7, "0") !== account.accountNumber);
  if (rest.length === detail.rows.length) throw new Error("connection_number_mismatch");
  const foreign =
    foreignBalance && typeof foreignBalance === "object" && !Array.isArray(foreignBalance)
      ? (foreignBalance as Record<string, unknown>).account
      : null;
  if (!validSmbcForeignAccountContext(foreign))
    return {
      directSourceAccounts: [SMBC_ORDINARY_YEN_REFERENCE],
      unmatchedRows: rest.length,
      foreignCompared: false,
    };
  const unmatched = rest.filter(
    (row) => significant(row.number) !== significant(foreign.accountNumber),
  ).length;
  return {
    directSourceAccounts:
      unmatched < rest.length
        ? [SMBC_FOREIGN_ORDINARY_AUD_REFERENCE, SMBC_ORDINARY_YEN_REFERENCE]
        : [SMBC_ORDINARY_YEN_REFERENCE],
    unmatchedRows: unmatched,
    foreignCompared: true,
  };
}

/** The source account the PRESTIA balance parser names for one account row (`prestia-bank-html.ts`). */
export function prestiaSourceAccount(account: {
  accountNumber: string;
  currency: string;
  depositNumber?: string;
}): string {
  return `prestia-bank:account:${account.accountNumber}:${account.currency}${account.depositNumber ? `:deposit:${account.depositNumber}` : ""}`;
}

/**
 * PRESTIA (ADR 0133). Both sides show account numbers of seven or eight
 * digits; MoneyForward pads the seven-digit yen account to eight, so both are
 * compared padded to eight. Every direct row of a matched number is pinned:
 * a MultiMoney number is shared by its currencies and its term deposits, and
 * MoneyForward tells them apart only by product name. Throws
 * `connection_number_format` on a number of another shape and
 * `connection_number_mismatch` when no row matches.
 */
export function verifyPrestiaConnection(
  detail: ConnectionDetail,
  page: PrestiaBankBalancePage,
): NumberMatch {
  if (detail.relatedSource !== "prestia") throw new Error("connection_wrong_provider");
  if (detail.rows.some((row) => !/^\d{7,8}$/u.test(row.number)))
    throw new Error("connection_number_format");
  const canonical = (number: string) => number.padStart(8, "0");
  const direct = new Set(page.accounts.map((account) => canonical(account.accountNumber)));
  const matched = new Set(
    detail.rows.map((row) => canonical(row.number)).filter((number) => direct.has(number)),
  );
  if (matched.size === 0) throw new Error("connection_number_mismatch");
  return {
    directSourceAccounts: [
      ...new Set(
        page.accounts
          .filter((account) => matched.has(canonical(account.accountNumber)))
          .map(prestiaSourceAccount),
      ),
    ].sort(),
    unmatchedRows: detail.rows.filter((row) => !direct.has(canonical(row.number))).length,
  };
}
