// MoneyForward ME link status (ADR 0132): the accounts index's 更新状態 and
// 最終取得日 per linked institution, as closed codes and instants.
//
// Page structure is checked fail-closed: the table, its seven headers, one
// detail link per row equal to the row id, no detail link outside the table,
// and the two-line 登録日（最終取得日） cell with its registration date. Any of
// those refuses the whole page with a closed code. A status cell of an
// unobserved shape does not: its row is `unrecognized` with a `row_unreadable`
// issue, so a new MoneyForward state shows up as "not OK" instead of hiding
// every other row. A last-fetch line that does not read as a minute is the
// same: that row keeps its status, has no last fetch, and carries the issue.
//
// Provider text (institution names, numbers, amounts, the error sentence)
// never leaves the page; only closed codes and instants are emitted.
import { parse } from "parse5";
import {
  moneyForwardIndexAccountIds,
  moneyForwardShowId,
} from "../../../../packages/domain/src/moneyforward-account-index.ts";
import {
  linkStatusesAsObservations,
  type AggregatorLinkReason,
  type AggregatorLinkStatusObservation,
} from "../aggregator-link-status.ts";
import type { ArtifactMeta, ParseIssue, ParseResult, Parser } from "../types.ts";
import { moneyForwardEvidenceOnly } from "./moneyforward-parser.ts";
import type { MoneyForwardDomNode } from "./moneyforward.ts";

type Node = MoneyForwardDomNode;
const children = (node: Node): Node[] => (node.childNodes ?? []).filter((n) => n.tagName);
const attr = (node: Node, name: string): string | undefined =>
  node.attrs?.find((a) => a.name === name)?.value;
const classes = (node: Node): string[] => (attr(node, "class") ?? "").split(/\s+/u).filter(Boolean);
function all(node: Node): Node[] {
  return [node, ...(node.childNodes ?? []).flatMap(all)];
}
function text(node: Node): string {
  return (node.value ?? (node.childNodes ?? []).map(text).join("")).replace(/\s+/gu, " ").trim();
}
function fail(code: string): never {
  throw new Error(`moneyforward_link_status_${code}`);
}

const HEADERS = ["金融機関", "資産", "登録日（最終取得日）", "更新状態", "更新", "編集", "削除"];
const VOID = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "source",
  "track",
  "wbr",
]);
const OK_SENTENCE = "正常";
const SETTING_ERROR = "設定エラー";
const ACCESS_EXPIRED = "アクセス許可が失効したため連携を再設定していただく必要があります。";
const FAILED_AT = /失敗日時：(\d{2})\/(\d{2}) (\d{2}):(\d{2})$/u;
const REGISTERED = /^(\d{4})\/(\d{2})\/(\d{2})$/u;
const LAST_FETCHED = /^\((\d{2})\/(\d{2}) (\d{2}):(\d{2})\)$/u;
/** Asia/Tokyo has had no daylight saving time since 1951. */
const JST_OFFSET_MS = 9 * 3_600_000;
/** How far after the capture a printed minute may fall (clock skew). */
const SKEW_MS = 10 * 60_000;

/** The UTC instant of a JST civil minute, or null when it does not exist. */
function jstInstant(year: number, month: number, day: number, hour: number, minute: number) {
  const civil = new Date(Date.UTC(year, month - 1, day, hour, minute));
  if (
    civil.getUTCFullYear() !== year ||
    civil.getUTCMonth() !== month - 1 ||
    civil.getUTCDate() !== day ||
    civil.getUTCHours() !== hour ||
    civil.getUTCMinutes() !== minute
  )
    return null;
  return civil.getTime() - JST_OFFSET_MS;
}

/** `year * 10000 + month * 100 + day`, for comparing civil dates. */
const dateKey = (year: number, month: number, day: number) => year * 10_000 + month * 100 + day;

/**
 * A `MM/DD HH:MM` JST minute printed without a year: the latest year whose
 * instant is not after `boundMs` and whose date is not before the link's
 * registration date. A date that does not exist in a year (02/29) skips that
 * year. A minute more than a year before its bound reads one year late; the
 * page gives nothing to tell them apart.
 */
function yearless(match: RegExpExecArray, boundMs: number, registered: number): string | null {
  const [month, day, hour, minute] = match.slice(1, 5).map(Number) as [
    number,
    number,
    number,
    number,
  ];
  const latest = new Date(boundMs + JST_OFFSET_MS).getUTCFullYear();
  for (let year = latest; year >= Math.floor(registered / 10_000); year -= 1) {
    if (dateKey(year, month, day) < registered) break;
    const instant = jstInstant(year, month, day, hour, minute);
    if (instant === null || instant > boundMs) continue;
    return new Date(instant).toISOString();
  }
  return null;
}

type Status = Pick<
  AggregatorLinkStatusObservation,
  "linkState" | "reason" | "providerFailedAt"
> | null;

/**
 * The status cell, or null for a shape no capture has shown. A failure time
 * takes its year from the capture: it is the latest event the page prints.
 */
function status(cell: Node, capturedMs: number, registered: number): Status {
  const cellClasses = classes(cell);
  if (cellClasses.includes("account-status")) {
    // MoneyForward's script swaps in a hidden 更新中 span while updating; only
    // the visible sentence counts. The outer visible span wraps an inner one
    // with the same id.
    const sentences = all(cell).filter((node) => {
      const id = attr(node, "id") ?? "";
      return node.tagName === "span" && id.startsWith("js-status-sentence-span-");
    });
    const outer = sentences.filter(
      (node) => !sentences.some((other) => other !== node && all(other).includes(node)),
    );
    if (outer.length !== 1 || /display:\s*none/u.test(attr(outer[0]!, "style") ?? "")) return null;
    if (cellClasses.includes("normal") && text(outer[0]!) === OK_SENTENCE)
      return { linkState: "ok", reason: null, providerFailedAt: null };
    return null;
  }
  if (cellClasses.length > 0) return null;
  const popovers = all(cell).filter(
    (node) =>
      attr(node, "data-popover-title") !== undefined ||
      attr(node, "data-popover-content") !== undefined,
  );
  if (popovers.length !== 1 || popovers[0]!.tagName !== "div") return null;
  const title = attr(popovers[0]!, "data-popover-title");
  const content = (attr(popovers[0]!, "data-popover-content") ?? "").trim();
  if (!title || !content || text(popovers[0]!) !== title) return null;
  let providerFailedAt: string | null = null;
  if (content.includes("失敗日時")) {
    const failed = FAILED_AT.exec(content);
    if (!failed) return null;
    providerFailedAt = yearless(failed, capturedMs + SKEW_MS, registered);
    if (providerFailedAt === null) return null;
  }
  const reason: AggregatorLinkReason =
    title !== SETTING_ERROR
      ? "error_other"
      : content.startsWith(ACCESS_EXPIRED)
        ? "setting_error_access_expired"
        : "setting_error_other";
  return { linkState: "error", reason, providerFailedAt };
}

export const moneyForwardLinkStatus: Parser = {
  name: "moneyforward-link-status",
  version: "1.0.0",
  accepts: (a: ArtifactMeta) =>
    a.sourceId === "moneyforward-me" &&
    a.dataset === "accounts-index" &&
    (a.mime === "text/html" || a.mime === "text/html; charset=utf-8"),
  parse(bytes, artifact): ParseResult {
    if (!moneyForwardLinkStatus.accepts(artifact)) fail("metadata_unsupported");
    // The frozen boundary's run, metadata, UTF-8, document and table checks.
    moneyForwardEvidenceOnly.parse(bytes, artifact);
    const capturedMs = Date.parse(artifact.fetchedAt);
    if (!Number.isFinite(capturedMs)) fail("metadata_unsupported");
    const document = parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes), {
      sourceCodeLocationInfo: true,
    }) as unknown as Node;
    const elements = all(document);
    for (const tag of ["html", "body"]) {
      const roots = elements.filter((node) => node.tagName === tag);
      if (roots.length !== 1 || !roots[0]!.sourceCodeLocation?.endTag) fail("document_incomplete");
    }
    const tables = elements.filter(
      (node) => node.tagName === "table" && attr(node, "id") === "account-table",
    );
    if (tables.length !== 1) fail("table_unsupported");
    const table = tables[0]!;
    // A truncated capture must not read as a shorter table. Void elements have
    // no end tag, and the page writes rows straight into the table, so the
    // parser's implied <tbody> has no source location at all.
    if (
      all(table).some(
        (n) =>
          n.tagName &&
          !VOID.has(n.tagName) &&
          !(n.tagName === "tbody" && !n.sourceCodeLocation) &&
          !n.sourceCodeLocation?.endTag,
      )
    )
      fail("table_incomplete");
    const sections = children(table);
    if (sections.length !== 1 || sections[0]!.tagName !== "tbody") fail("table_unsupported");
    const [head, ...rows] = children(sections[0]!);
    const headers = head ? children(head) : [];
    if (
      head?.tagName !== "tr" ||
      headers.some((cell) => cell.tagName !== "th") ||
      JSON.stringify(headers.map((cell) => text(cell).replace(/\s/gu, ""))) !==
        JSON.stringify(HEADERS)
    )
      fail("header_unsupported");
    if (rows.length > 64) fail("row_count_unsupported");
    // The ordinal is the collector's: the page's sorted distinct detail ids.
    const ordered = moneyForwardIndexAccountIds(document);
    const seen = new Set<string>();
    const observations: AggregatorLinkStatusObservation[] = [];
    const issues: ParseIssue[] = [];
    for (const row of rows) {
      const cells = children(row);
      if (
        row.tagName !== "tr" ||
        cells.length !== HEADERS.length ||
        cells.some((c) => c.tagName !== "td")
      )
        fail("row_shape_unsupported");
      const links = all(cells[0]!)
        .filter((node) => node.tagName === "a")
        .map((node) => moneyForwardShowId(attr(node, "href")))
        .filter((id) => id !== undefined);
      const id = attr(row, "id");
      if (
        id === undefined ||
        !classes(cells[0]!).includes("service") ||
        links.length !== 1 ||
        links[0] !== id ||
        seen.has(id)
      )
        fail("row_identity_unsupported");
      seen.add(id);
      const created = children(cells[2]!);
      const registered = REGISTERED.exec(created[0] ? text(created[0]) : "");
      if (
        !classes(cells[2]!).includes("created") ||
        created.length !== 2 ||
        created.some((node) => node.tagName !== "p") ||
        !registered
      )
        fail("created_unsupported");
      const [year, month, day] = registered.slice(1, 4).map(Number) as [number, number, number];
      if (jstInstant(year, month, day, 0, 0) === null) fail("time_unparsed");
      const registeredKey = dateKey(year, month, day);
      const ordinal = ordered.indexOf(id) + 1;
      const rawLocator = `html:accounts-index:row-${ordinal}`;
      const unreadable = (message: string) =>
        issues.push({
          code: "row_unreadable",
          locator: rawLocator,
          severity: "warning",
          impact: "field",
          message,
        });
      const read = status(cells[3]!, capturedMs, registeredKey);
      if (read === null) unreadable("moneyforward_link_status_unrecognized");
      // A link fetches before it fails, so a failure time bounds the last
      // fetch's year; otherwise the capture does.
      const fetched = LAST_FETCHED.exec(text(created[1]!));
      const fetchBound = read?.providerFailedAt
        ? Date.parse(read.providerFailedAt)
        : capturedMs + SKEW_MS;
      const providerLastFetchedAt = fetched ? yearless(fetched, fetchBound, registeredKey) : null;
      if (providerLastFetchedAt === null)
        unreadable("moneyforward_link_status_last_fetch_unrecognized");
      observations.push({
        kind: "aggregator_link_status",
        ordinal,
        ...(read ?? { linkState: "unrecognized", reason: null, providerFailedAt: null }),
        providerLastFetchedAt,
        observedAt: artifact.fetchedAt,
        rawLocator,
      });
    }
    // Every detail link is a table row, so the ordinals are the collector's.
    if (seen.size !== ordered.length) fail("row_identity_unsupported");
    observations.sort((a, b) => a.ordinal - b.ordinal);
    return { observations: linkStatusesAsObservations(observations), warnings: [], issues };
  },
};
