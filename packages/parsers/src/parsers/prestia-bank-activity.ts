import { parse } from "parse5";
import type { ArtifactMeta, Parser, TransactionObservation } from "../types.ts";
import { containerClaim } from "./coverage.ts";
import { stableFingerprint } from "./sbi-strict.ts";
import { decimalText, decimalToMinorUnits, minorUnitExponent, unitScopeAdmitted } from "./util.ts";

/**
 * PRESTIA Mobile deposit-account activity (#1235, docs/sources/prestia.md
 * "PRESTIA Mobile deposit-account activity (2026-12-10)").
 *
 * Two halves share one closed contract: the collector reads raw provider
 * pages with `readPrestiaBalanceDetailKeys` / `readPrestiaActivityPage` and
 * stores `renderPrestiaBankActivity` output; the parser accepts only bytes
 * that re-render byte-for-byte from `parsePrestiaBankActivityDocument`.
 */
export class PrestiaActivityError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "PrestiaActivityError";
  }
}
const fail = (code: string): never => {
  throw new PrestiaActivityError(code);
};

interface Node {
  nodeName: string;
  tagName?: string;
  attrs?: { name: string; value: string }[];
  childNodes?: Node[];
  value?: string;
}
const attr = (node: Node, name: string) => node.attrs?.find((a) => a.name === name)?.value;
const hasClass = (node: Node, name: string) =>
  (attr(node, "class") ?? "").split(/\s+/u).includes(name);
function find(node: Node, predicate: (node: Node) => boolean): Node[] {
  return [
    ...(predicate(node) ? [node] : []),
    ...(node.childNodes ?? []).flatMap((n) => find(n, predicate)),
  ];
}
const SKIPPED = new Set(["script", "style", "template", "noscript"]);
function text(node: Node): string {
  if (SKIPPED.has(node.tagName ?? "")) return "";
  return (
    node.nodeName === "#text" ? (node.value ?? "") : (node.childNodes ?? []).map(text).join("")
  )
    .replace(/\s+/gu, " ")
    .trim();
}
const MAX_HTML = 1024 * 1024;
function documentOf(html: string, code: string): Node {
  if (!html || html.length > MAX_HTML) fail(code);
  return parse(html) as unknown as Node;
}
const escape = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

/** The provider caps one query at 250 rows (yen) or 150 (foreign); one cap for every currency. */
export const PRESTIA_ACTIVITY_ROW_CAP = 150;
/** Rows per page on PRESTIA Mobile, observed 2026-12-10. */
export const PRESTIA_ACTIVITY_PAGE_SIZE = 20;
/** Queries one capture may hold; the collector stops splitting at this many. */
export const PRESTIA_ACTIVITY_MAX_QUERIES = 64;
const YEN_KEYS = ["date", "transactionContents", "withdrawalSortKey", "depositSortKey"] as const;
const FOREIGN_KEYS = [...YEN_KEYS, "transactionStandardRateSortKey"] as const;
const headingsFor = (currency: string): readonly string[] =>
  currency === "JPY" ? YEN_KEYS : FOREIGN_KEYS;

// ---------------------------------------------------------------------------
// Raw provider pages (collector side)

export type PrestiaDetailKind = "yen-saving" | "foreign-saving" | "foreign-time-deposit";
export interface PrestiaDetailKey {
  /** The `_SUBINDEX` the page's own link posts, e.g. `yenSaving-0`. */
  key: string;
  kind: PrestiaDetailKind;
  accountNumber: string;
  currency: string;
}
const KEY_KINDS: Record<string, PrestiaDetailKind> = {
  yenSaving: "yen-saving",
  foreignCurrencySaving: "foreign-saving",
  foreignCurrencyTimeDeposit: "foreign-time-deposit",
};
const DETAIL_LINK =
  /^javascript:doTransaction\('\/accountinfo\/ACKZDSPkozashosai','([A-Za-z]{1,40})-(\d{1,3})',false,null,ACKZDSP,null,null\);$/u;
const ORDINARY_HEADINGS = ["口座", "口座番号", "通貨", "利用可能額", ""];
const TERM_HEADINGS = ["口座", "口座番号", "預入番号", "満期日", "通貨", "預入金額", ""];
const cells = (row: Node) =>
  (row.childNodes ?? []).filter((n) => n.tagName === "td" || n.tagName === "th");

/**
 * Account rows and their detail keys from the raw balance page. Only the
 * observed tables and link shape are read; an account row whose link is
 * missing or unknown, or a key prefix outside the three observed ones, is
 * `prestia-activity-key-unknown`.
 */
export function readPrestiaBalanceDetailKeys(html: string): PrestiaDetailKey[] {
  const doc = documentOf(html, "activity-page-unknown");
  const tables = find(
    doc,
    (n) => n.tagName === "table" && hasClass(n, "table-normal") && hasClass(n, "mc_cardTbl_origin"),
  );
  if (!tables.length) fail("activity-key-unknown");
  const keys: PrestiaDetailKey[] = [];
  for (const table of tables) {
    const head = find(table, (n) => n.tagName === "thead");
    const body = find(table, (n) => n.tagName === "tbody");
    if (head.length !== 1 || body.length !== 1) fail("activity-key-unknown");
    const headings = cells(find(head[0]!, (n) => n.tagName === "tr")[0] ?? { nodeName: "tr" }).map(
      text,
    );
    const term = headings.join("|") === TERM_HEADINGS.join("|");
    if (!term && headings.join("|") !== ORDINARY_HEADINGS.join("|")) fail("activity-key-unknown");
    for (const row of find(body[0]!, (n) => n.tagName === "tr")) {
      const fields = cells(row);
      if (fields.length !== headings.length) fail("activity-key-unknown");
      const accountNumber = text(fields[1]!);
      const currency = text(fields[term ? 4 : 2]!);
      if (!/^\d{7,8}$/u.test(accountNumber) || !/^[A-Z]{3}$/u.test(currency))
        fail("activity-key-unknown");
      const links = find(fields.at(-1)!, (n) => n.tagName === "a");
      const match = links.length === 1 ? DETAIL_LINK.exec(attr(links[0]!, "href") ?? "") : null;
      const kind = match ? KEY_KINDS[match[1]!] : undefined;
      if (!match || !kind) fail("activity-key-unknown");
      if ((kind === "foreign-time-deposit") !== term) fail("activity-key-unknown");
      if ((kind === "yen-saving") !== (currency === "JPY")) fail("activity-key-unknown");
      const key = `${match![1]}-${match![2]}`;
      if (keys.some((k) => k.key === key)) fail("activity-key-unknown");
      keys.push({ key, kind: kind!, accountNumber, currency });
    }
  }
  return keys;
}

export interface PrestiaActivityPage {
  /** `table.mc_table-form__1` span: product label, account number and, except on some yen accounts, the currency. */
  accountLabel: string;
  /** `ACKSDSP13` (no activity in the period) or null. */
  notice: "ACKSDSP13" | null;
  totalRow: number;
  totalPage: number;
  pageIndex: number;
  from: string;
  to: string;
  headings: string[];
  rows: string[][];
}
const hiddenNumber = (form: Node, name: string, emptyAs?: number): number => {
  const inputs = find(form, (n) => n.tagName === "input" && attr(n, "name") === name);
  if (inputs.length !== 1) fail("activity-page-unknown");
  const value = attr(inputs[0]!, "value") ?? "";
  // The packaged app reads an empty PAGE_INDEX or TOTAL_PAGE as 1.
  if (value === "" && emptyAs !== undefined) return emptyAs;
  if (!/^(?:0|[1-9]\d{0,5})$/u.test(value)) fail("activity-page-unknown");
  return Number(value);
};
const textValue = (form: Node, name: string): string => {
  const inputs = find(form, (n) => n.tagName === "input" && attr(n, "name") === name);
  if (inputs.length !== 1) fail("activity-page-unknown");
  return attr(inputs[0]!, "value") ?? "";
};

/**
 * One raw account-detail, query or paging response. Any provider message
 * other than `ACKSDSP13` fails: an input error still shows the previous
 * result's rows (observed 2026-12-10), so a page with a message is never read
 * as a result.
 */
export function readPrestiaActivityPage(html: string): PrestiaActivityPage {
  const doc = documentOf(html, "activity-page-unknown");
  const messages = find(
    doc,
    (n) => ["errorMsgArea", "dispErrorMsgArea"].includes(attr(n, "id") ?? "") && text(n) !== "",
  ).map(text);
  let notice: "ACKSDSP13" | null = null;
  if (messages.length) {
    const codes = messages.flatMap((m) =>
      [...m.matchAll(/\(([A-Z_]{1,12}\d{1,6})\)/gu)].map((x) => x[1]),
    );
    if (messages.length !== 1 || codes.length !== 1 || codes[0] !== "ACKSDSP13")
      fail("activity-provider-message");
    notice = "ACKSDSP13";
  }
  const forms = find(doc, (n) => n.tagName === "form" && attr(n, "name") === "ACKSDSP");
  if (forms.length !== 1) fail("activity-page-unknown");
  const form = forms[0]!;
  const labels = find(doc, (n) => n.tagName === "table" && hasClass(n, "mc_table-form__1")).flatMap(
    (t) => find(t, (n) => n.tagName === "span"),
  );
  if (labels.length !== 1) fail("activity-page-unknown");
  const origin = find(doc, (n) => n.tagName === "table" && hasClass(n, "mc_cardTbl_origin"));
  const cards = find(
    doc,
    (n) => n.tagName === "div" && hasClass(n, "mc_cardTbl") && hasClass(n, "mc_cardTbl_history"),
  );
  // An empty period (ACKSDSP13) may render no result tables at all.
  const absent = notice !== null && origin.length === 0 && cards.length === 0;
  if (!absent && (origin.length !== 1 || cards.length !== 1)) fail("activity-page-unknown");
  let headings: string[] = [];
  let rows: string[][] = [];
  if (!absent) {
    const head = find(origin[0]!, (n) => n.tagName === "thead");
    const body = find(origin[0]!, (n) => n.tagName === "tbody");
    if (head.length !== 1 || body.length > 1) fail("activity-page-unknown");
    headings = find(head[0]!, (n) => n.tagName === "th").map(
      (th) => attr(th, "data-sortindex") ?? "",
    );
    if (headings.join("|") !== YEN_KEYS.join("|") && headings.join("|") !== FOREIGN_KEYS.join("|"))
      fail("activity-page-unknown");
    rows = (body.length ? find(body[0]!, (n) => n.tagName === "tr") : []).map((tr) => {
      const fields = cells(tr);
      if (fields.length !== headings.length || fields.some((f) => f.tagName !== "td"))
        fail("activity-page-unknown");
      return fields.map(text);
    });
    // The hidden card rendering of the same rows must agree with the table.
    const cardRows = (cards[0]!.childNodes ?? [])
      .filter((n) => n.tagName === "div" && hasClass(n, "mc_cardTbl_row"))
      .map((row) =>
        find(row, (n) => n.tagName === "div" && hasClass(n, "mc_cardTbl_td")).map(text),
      );
    if (JSON.stringify(cardRows) !== JSON.stringify(rows)) fail("activity-page-unknown");
  }
  const page: PrestiaActivityPage = {
    accountLabel: text(labels[0]!),
    notice,
    totalRow: hiddenNumber(form, "TOTAL_ROW"),
    totalPage: hiddenNumber(form, "TOTAL_PAGE", 1),
    pageIndex: hiddenNumber(form, "PAGE_INDEX", 1),
    from: textValue(form, "tradingHistoryPeriodFrom"),
    to: textValue(form, "tradingHistoryPeriodTo"),
    headings,
    rows,
  };
  if (notice && (page.totalRow !== 0 || rows.length !== 0)) fail("activity-page-unknown");
  return page;
}

/** Whether a detail page's account label names this account (number, and currency when shown). */
export function prestiaAccountLabelMatches(
  label: string,
  account: { accountNumber: string; currency: string },
): boolean {
  const parts = label.split(" ");
  const at = parts.indexOf(account.accountNumber);
  if (at < 1 || parts.indexOf(account.accountNumber, at + 1) !== -1) return false;
  const rest = parts.slice(at + 1);
  if (rest.length === 0) return account.currency === "JPY";
  return rest.length === 1 && rest[0] === account.currency;
}

// ---------------------------------------------------------------------------
// Sanitized capture (stored artifact) and its parser

export interface PrestiaActivityQuery {
  from: string;
  to: string;
  totalRow: number;
  totalPage: number;
  rows: string[][];
}
export interface PrestiaActivityCapture {
  accountNumber: string;
  currency: string;
  queries: PrestiaActivityQuery[];
}
const PROVENANCE = "sanitized_provider_capture";
const DATE = /^(\d{4})\/(\d{2})\/(\d{2})$/u;
function isoDate(input: string): string {
  const match = DATE.exec(input);
  if (!match) fail("invalid-activity-date");
  const iso = `${match![1]}-${match![2]}-${match![3]}`;
  const parsed = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== iso)
    fail("invalid-activity-date");
  return iso;
}
const AMOUNT = /^((?:0|[1-9]\d{0,2}(?:,\d{3})+|[1-9]\d*)(?:\.\d+)?) ([A-Z]{3})$/u;
function unsignedAmount(input: string, currency: string): { text: string; scale: number } {
  const match = AMOUNT.exec(input);
  if (!match || match[2] !== currency || input.length > 80) fail("invalid-activity-amount");
  const value = decimalText(match![1]!);
  if (!value || /^0(?:\.0+)?$/u.test(value.text)) fail("invalid-activity-amount");
  return value!;
}
const RATE =
  /^(\d{1,6}) ([A-Z]{3}) につき ((?:0|[1-9]\d{0,2}(?:,\d{3})+|[1-9]\d*)(?:\.\d+)?) ([A-Z]{3})$/u;
interface ActivityRow {
  date: string;
  description: string;
  direction: "outflow" | "inflow";
  amount: { text: string; scale: number };
  rate: { baseUnits: string; baseCurrency: string; quote: string; quoteCurrency: string } | null;
}
function activityRow(cellsText: string[], currency: string): ActivityRow {
  const [dateText, description, withdrawal, deposit, rateText] = cellsText;
  const date = isoDate(dateText ?? "");
  if (!description || description.length > 500) fail("invalid-activity-description");
  if (Boolean(withdrawal) === Boolean(deposit)) fail("invalid-activity-amount");
  const amount = unsignedAmount((withdrawal || deposit)!, currency);
  let rate: ActivityRow["rate"] = null;
  if (currency !== "JPY" && rateText !== "-") {
    const match = RATE.exec(rateText ?? "");
    if (!match || match[2] !== currency) fail("invalid-activity-rate");
    rate = {
      baseUnits: match![1]!,
      baseCurrency: match![2]!,
      quote: decimalText(match![3]!)!.text,
      quoteCurrency: match![4]!,
    };
  }
  return {
    date,
    description: description!,
    direction: withdrawal ? "outflow" : "inflow",
    amount,
    rate,
  };
}

/** Validates a capture against the observed contract; returns the rows by query. */
function validateCapture(capture: PrestiaActivityCapture): ActivityRow[][] {
  if (!/^\d{7,8}$/u.test(capture.accountNumber) || !/^[A-Z]{3}$/u.test(capture.currency))
    fail("invalid-activity-account");
  if (!capture.queries.length || capture.queries.length > PRESTIA_ACTIVITY_MAX_QUERIES)
    fail("invalid-activity-queries");
  const columns = headingsFor(capture.currency).length;
  let previousTo: string | null = null;
  return capture.queries.map((query) => {
    const from = isoDate(query.from),
      to = isoDate(query.to);
    if (from > to || (previousTo !== null && from <= previousTo)) fail("invalid-activity-queries");
    previousTo = to;
    if (
      query.rows.length !== query.totalRow ||
      query.totalRow >= PRESTIA_ACTIVITY_ROW_CAP ||
      query.totalPage !== Math.max(1, Math.ceil(query.totalRow / PRESTIA_ACTIVITY_PAGE_SIZE))
    )
      fail("invalid-activity-totals");
    return query.rows.map((row) => {
      if (row.length !== columns) fail("invalid-activity-row");
      const parsed = activityRow(row, capture.currency);
      if (parsed.date < from || parsed.date > to) fail("activity-row-outside-query");
      return parsed;
    });
  });
}

export function renderPrestiaBankActivity(capture: PrestiaActivityCapture): string {
  validateCapture(capture);
  const headings = headingsFor(capture.currency)
    .map((key) => `<th data-sortindex="${key}"></th>`)
    .join("");
  const tables = capture.queries
    .map(
      (q) =>
        `<table data-from="${escape(q.from)}" data-to="${escape(q.to)}" data-total-row="${q.totalRow}" data-total-page="${q.totalPage}"><thead><tr>${headings}</tr></thead><tbody>${q.rows
          .map((row) => `<tr>${row.map((cell) => `<td>${escape(cell)}</td>`).join("")}</tr>`)
          .join("")}</tbody></table>`,
    )
    .join("");
  return `<html><head></head><body data-kogane-provenance="${PROVENANCE}"><section data-account-number="${capture.accountNumber}" data-currency="${capture.currency}">${tables}</section></body></html>`;
}

export function parsePrestiaBankActivityDocument(html: string): PrestiaActivityCapture {
  const doc = documentOf(html, "invalid-html-size");
  const bodies = find(doc, (n) => n.tagName === "body");
  if (bodies.length !== 1 || attr(bodies[0]!, "data-kogane-provenance") !== PROVENANCE)
    fail("unsanitized-provider-capture");
  const sections = find(doc, (n) => n.tagName === "section");
  if (sections.length !== 1) fail("unsanitized-provider-capture");
  const section = sections[0]!;
  const capture: PrestiaActivityCapture = {
    accountNumber: attr(section, "data-account-number") ?? "",
    currency: attr(section, "data-currency") ?? "",
    queries: find(section, (n) => n.tagName === "table").map((table) => {
      const count = (name: string) => {
        const value = attr(table, name) ?? "";
        if (!/^(?:0|[1-9]\d{0,5})$/u.test(value)) fail("unsanitized-provider-capture");
        return Number(value);
      };
      const body = find(table, (n) => n.tagName === "tbody");
      return {
        from: attr(table, "data-from") ?? "",
        to: attr(table, "data-to") ?? "",
        totalRow: count("data-total-row"),
        totalPage: count("data-total-page"),
        rows: (body.length === 1 ? find(body[0]!, (n) => n.tagName === "tr") : []).map((tr) =>
          find(tr, (n) => n.tagName === "td").map(text),
        ),
      };
    }),
  };
  if (renderPrestiaBankActivity(capture) !== html) fail("unsanitized-provider-capture");
  return capture;
}

export const PRESTIA_ACTIVITY_DATASET = "prestia-bank-activity-html";
const UNIT = /^deposit-activity:(\d{7,8}):([A-Z]{3})$/u;
export const prestiaActivityUnitKey = (accountNumber: string, currency: string): string =>
  `deposit-activity:${accountNumber}:${currency}`;
export const prestiaActivityArtifactKey = (accountNumber: string, currency: string): string =>
  `activity/${accountNumber}-${currency}.html`;

function signedAmount(row: ActivityRow, currency: string) {
  const text = (row.direction === "outflow" ? "-" : "") + row.amount.text;
  const minor = decimalToMinorUnits(text, currency);
  return {
    amountText: text,
    amountScale: row.amount.scale,
    ...(minorUnitExponent(currency) === undefined || minor === undefined
      ? {}
      : { amountMinor: minor }),
  };
}

/** An account as a statement prints it: a seven-digit number keeps only its last three digits. */
export const prestiaPrintedAccount = (accountNumber: string): string =>
  accountNumber.length === 7 ? `XXXX${accountNumber.slice(4)}` : accountNumber;

/**
 * Names one movement the same way whether the activity page or the monthly
 * statement shows it, so that current transactions list it once (docs/read-model.md).
 * Their descriptions differ, so the name is the printed account, currency,
 * date and signed amount, plus an index among the capture's rows that share
 * them. Both captures hold whole days, so equal rows pair one to one. Make one
 * per capture and call it once per row.
 */
export function prestiaMovementKeys(): (row: {
  accountNumber: string;
  currency: string;
  date: string;
  amountText: string;
}) => string {
  const seen = new Map<string, number>();
  return ({ accountNumber, currency, date, amountText }) => {
    const amount = amountText.replace(/(\.\d*?)0+$/u, "$1").replace(/\.$/u, "");
    const movement = `${prestiaPrintedAccount(accountNumber)}:${currency}:${date}:${amount}`;
    const index = seen.get(movement) ?? 0;
    seen.set(movement, index + 1);
    return `${movement}:${index}`;
  };
}

export const prestiaBankActivity: Parser = {
  name: "prestia-bank-activity",
  version: "1.1.0",
  accepts(artifact: ArtifactMeta): boolean {
    const unit = UNIT.exec(artifact.fetchUnitKey ?? "");
    return (
      artifact.sourceId === "prestia" &&
      artifact.dataset === PRESTIA_ACTIVITY_DATASET &&
      artifact.mime === "text/html" &&
      unit !== null &&
      artifact.artifactKey === prestiaActivityArtifactKey(unit[1]!, unit[2]!)
    );
  },
  parse(bytes, artifact) {
    if (!this.accepts(artifact)) fail("invalid-artifact-metadata");
    if (
      (artifact.runStatus !== "success" || artifact.runFailureCount !== 0) &&
      !unitScopeAdmitted(artifact)
    )
      fail("unsuccessful-fetch-unit");
    if (!bytes.length || bytes.length > MAX_HTML) fail("invalid-html-size");
    let html: string;
    try {
      html = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return fail("invalid-utf8-capture");
    }
    const capture = parsePrestiaBankActivityDocument(html);
    const unit = UNIT.exec(artifact.fetchUnitKey!)!;
    if (capture.accountNumber !== unit[1] || capture.currency !== unit[2])
      fail("artifact-unit-mismatch");
    const sourceAccount = `prestia-bank:account:${capture.accountNumber}:${capture.currency}`;
    const occurrences = new Map<string, number>();
    const movementKey = prestiaMovementKeys();
    const observations: TransactionObservation[] = [];
    validateCapture(capture).forEach((rows, queryIndex) => {
      const query = capture.queries[queryIndex]!;
      rows.forEach((row, rowIndex) => {
        const amount = signedAmount(row, capture.currency);
        // No provider row id exists; identical rows (same day, text, amount
        // and rate) are told apart by their occurrence in this capture, whose
        // queries never overlap.
        const fingerprint = stableFingerprint({
          account: sourceAccount,
          date: row.date,
          description: row.description,
          amountText: amount.amountText,
          currency: capture.currency,
          rate: row.rate,
        });
        const occurrence = occurrences.get(fingerprint) ?? 0;
        occurrences.set(fingerprint, occurrence + 1);
        observations.push({
          kind: "transaction",
          sourceAccount,
          externalId: `prestia-bank:${fingerprint}:${occurrence}`,
          status: "posted",
          ...amount,
          currency: capture.currency,
          description: row.description,
          asOf: `${row.date}T00:00:00+09:00`,
          observedAt: artifact.fetchedAt,
          rawLocator: `html:table=${queryIndex + 1};row=${rowIndex + 1}`,
          extra: {
            accountNumber: capture.accountNumber,
            query: { from: query.from, to: query.to },
            ...(row.rate ? { exchangeRate: row.rate } : {}),
            _kogane: {
              captureProvenance: PROVENANCE,
              direction: row.direction,
              amountSignSource: "debit-credit-column",
              identityOrigin: "provider-fields-and-occurrence",
              duplicateOccurrenceScope: "capture",
              sourceView: "recent",
              movementKey: movementKey({
                accountNumber: capture.accountNumber,
                currency: capture.currency,
                date: row.date,
                amountText: amount.amountText,
              }),
            },
          },
        });
      });
    });
    return {
      observations,
      warnings: [],
      issues: [],
      coverage: [
        containerClaim({
          artifact,
          issues: [],
          observedCount: observations.length,
          expectedCount: capture.queries.reduce((sum, q) => sum + q.totalRow, 0),
          evidenceRefs: ["html:table[data-total-row]", "html:table>tbody>tr"],
        }),
      ],
    };
  },
};
