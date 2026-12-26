import { MYJCB_ORIGIN } from "./policy";
import type { CreditExportKind, DiscoveredCard, DiscoveredPeriod, StatementState } from "./types";
import { MAX_DETAIL_POSITION, PastMonthsRefusalError, StopConditionError } from "./types";
import { parse, serialize, type DefaultTreeAdapterMap } from "parse5";
import {
  CONFIRMED_STATEMENT_HEADING,
  readMyJcbStatementPage,
} from "../../../packages/domain/src/myjcb-statement-page";
import {
  myjcbSchedulePageHeadingKind,
  type MyJcbSchedulePageKind,
} from "../../../packages/domain/src/myjcb-schedule-page-kind";
import { readMyJcbStatementHeading } from "../../../packages/domain/src/myjcb-statement-heading";

export type { MyJcbSchedulePageKind };

type HtmlNode = DefaultTreeAdapterMap["node"];
type HtmlElement = DefaultTreeAdapterMap["element"];

export interface CreditLedgerSnapshot {
  readonly state: "confirmed" | "unconfirmed";
  readonly headers: readonly string[];
  readonly rows: readonly {
    readonly summaryCells: readonly string[];
    readonly expanded: Readonly<Record<string, string>>;
  }[];
}

/** The statement state the collector records for one credit detail page. */
export type CreditStatementState = "confirmed" | "unconfirmed" | "unknown";

/**
 * The heading a closed MyJCB credit statement page carries. The page reading
 * (heading, ledger rows, amount labels) lives in
 * packages/domain/src/myjcb-statement-page.ts, shared with the
 * statement parser so the two cannot drift.
 */
export { CONFIRMED_STATEMENT_HEADING };

/**
 * The ledger header sets of a confirmed and of an unconfirmed page. The fourth
 * label is the one amount the summary row displays: this statement's payment
 * on a confirmed page, the usage amount on an unconfirmed one
 * (docs/sources/myjcb.md; the Layer B contract is `CONFIRMED_HEADERS` and
 * `UNCONFIRMED_HEADERS` in packages/parsers/src/parsers/myjcb.ts).
 */
const CONFIRMED_LEDGER_HEADERS = ["ご利用日", "ご利用先など", "支払区分", "今回のお支払い金額"];
const UNCONFIRMED_LEDGER_HEADERS = ["ご利用日", "ご利用先など", "支払区分", "ご利用金額"];

export interface PastMonthAvailability {
  readonly detailMonth: number;
  readonly available: boolean;
  readonly settlementYM?: string;
}

const ALLOWED_PRODUCT_HINTS = [
  "JCB W",
  "リクルートカード",
  "みずほJCBデビット",
  "京銀JCBデビット",
] as const;

export function parseCardInventory(html: string): DiscoveredCard[] {
  const candidates = [
    ...html.matchAll(
      /<(?:option|a)\b[^>]*(?:data-card-index|value|href)=["']([^"']+)["'][^>]*>([\s\S]*?)<\/(?:option|a)>/giu,
    ),
  ];
  const cards: DiscoveredCard[] = [];
  for (const [index, match] of candidates.entries()) {
    const text = normalizeText(stripTags(match[2] ?? ""));
    if (!/(?:カード|JCB|デビット)/u.test(text)) continue;
    const hint = productHint(text);
    cards.push({
      localId: `card-${String(index + 1).padStart(3, "0")}`,
      ...(hint === undefined ? {} : { productHint: hint }),
      switchCandidate: /(?:切替|おまとめ|card)/iu.test(`${match[1] ?? ""} ${text}`),
    });
  }
  return dedupeCards(cards);
}

export function parseStatementPeriods(html: string): DiscoveredPeriod[] {
  const periods = new Map<string, DiscoveredPeriod>();
  for (const match of html.matchAll(
    /<(?:option|a)\b[^>]*(?:value|href)=["']([^"']+)["'][^>]*>([\s\S]*?)<\/(?:option|a)>/giu,
  )) {
    const target = decodeHtml(match[1] ?? "");
    const label = normalizeText(stripTags(match[2] ?? ""));
    const sequence =
      target.match(/[?&]seq=(\d{1,2})(?:&|$)/u)?.[1] ??
      (/^\d{1,2}$/u.test(target) ? target : undefined);
    if (sequence === undefined && !/(?:\d{4}年\d{1,2}月|未確定|確定)/u.test(label)) continue;
    const numericSequence = sequence === undefined ? undefined : Number(sequence);
    if (numericSequence !== undefined && (numericSequence < 0 || numericSequence > 14)) continue;
    const key = `${numericSequence ?? "label"}:${label}`;
    periods.set(key, {
      ...(numericSequence === undefined ? {} : { sequence: numericSequence }),
      label,
      state: statementState(label),
      exportKinds: exportKindsNear(html, match.index ?? 0),
    });
  }
  return [...periods.values()];
}

export function extractCreditMenuLinkId(html: string): string | undefined {
  for (const match of html.matchAll(/\bhref=["']([^"']+)["']/giu)) {
    const url = new URL(decodeHtml(match[1] ?? ""), "https://my.jcb.co.jp");
    if (url.pathname !== "/iss-pc/member/details_inquiry/detailMenu.html") continue;
    const linkId = url.searchParams.get("link_id");
    if (linkId && /^[A-Za-z0-9_-]{1,128}$/u.test(linkId)) return linkId;
  }
  return undefined;
}

/**
 * The URL the credit menu is served at, which its relative links resolve
 * against.
 */
const CREDIT_MENU_PAGE_URL = `${MYJCB_ORIGIN}/iss-pc/member/details_inquiry/detailMenu.html`;

/**
 * The menu's section headings, compared after whitespace removal, and the
 * group each one names (observed 2026-09-27, round 4; ADR 0005's amendment
 * (c)). Round 9 (2026-10-04, amendment (j)) observed their levels: the two
 * month headings are `h2.hdg-H2`, the schedule heading is `h3.hdg-H3`. The
 * level does not decide the group; the text does. The `#` in the observed
 * 「ボーナス#回払い」 is a digit, so any run of digits is accepted there;
 * every other character must match exactly.
 */
const CREDIT_MENU_GROUP_HEADINGS: readonly {
  readonly pattern: RegExp;
  readonly group: CreditMenuGroup;
}[] = [
  { pattern: /^最新のご利用明細$/u, group: "months" },
  { pattern: /^過去の明細$/u, group: "months" },
  { pattern: /^ボーナス[0-9０-９]+回払い・ショッピングスキップ払い$/u, group: "schedules" },
];

/** What a credit menu position is: a statement month, or a payment schedule page. */
type CreditMenuGroup = "months" | "schedules";

export interface CreditMenuPositions {
  /** Positions under 「最新のご利用明細」 and 「過去の明細」, ascending. */
  readonly months: readonly number[];
  /** Positions under 「ボーナス#回払い・ショッピングスキップ払い」, ascending. */
  readonly schedules: readonly number[];
  /**
   * Detail links naming a position above `MAX_DETAIL_POSITION`, which are not read; present
   * only when there is one. A count only, for the past-month refusal log.
   */
  readonly linksBeyondRange?: number;
}

/**
 * The credit menu's `detail.html?detailMonth=N` links, grouped by the section
 * heading each falls under: the last `h2` or `h3` before the link in document
 * order. The observed menu (round 9, ADR 0005's amendment (j)) puts its nine
 * 「明細を見る」 links in card boxes, in DOM order 0, 1, 7, 8, 2, 3, 4, 5, 6,
 * under three section headings: `h2` 「最新のご利用明細」 (0, 1), `h3`
 * 「ボーナス#回払い・ショッピングスキップ払い」 (7, 8) and `h2` 「過去の明細」
 * (2–6); guidance `h2`s and `h3`s follow every link at the bottom of the
 * page. The link text names no month, so only the heading tells a statement
 * month from a schedule page. Before amendment (j) only `h2` counted, which
 * put 7 and 8 under 「最新のご利用明細」 as months.
 *
 * A link before any `h2` or `h3`, a link under a heading that is not one of
 * the observed three (at either level), or a position listed under both
 * groups stops the collection (`credit-menu-group`): the grouping is never
 * guessed (ADR 0004). The stop log carries counts only, never the heading
 * text.
 */
export function readCreditMenuGroups(html: string): CreditMenuPositions {
  const months = new Set<number>();
  const schedules = new Set<number>();
  let unrecognized = 0;
  let outside = 0;
  let beyond = 0;
  let heading: string | undefined;
  const visit = (node: HtmlNode): void => {
    // A link inside a heading belongs to that heading.
    if (isElement(node) && (node.tagName === "h2" || node.tagName === "h3"))
      heading = compactText(node);
    if (isElement(node) && node.tagName === "a") {
      const position = creditDetailLinkPosition(node);
      if (position !== undefined && position > MAX_DETAIL_POSITION) beyond += 1;
      else if (position !== undefined) {
        if (heading === undefined) outside += 1;
        else {
          const text = heading;
          const group = CREDIT_MENU_GROUP_HEADINGS.find(({ pattern }) => pattern.test(text))?.group;
          if (group === "months") months.add(position);
          else if (group === "schedules") schedules.add(position);
          else unrecognized += 1;
        }
      }
    }
    for (const child of childNodes(node)) visit(child);
  };
  visit(parse(html));
  const both = [...months].filter((position) => schedules.has(position)).length;
  if (unrecognized > 0 || outside > 0 || both > 0) {
    // Counts only: the heading text never reaches the log.
    console.warn(
      JSON.stringify({
        event: "myjcb-credit-menu-groups",
        monthLinks: months.size,
        scheduleLinks: schedules.size,
        unrecognizedHeadingLinks: unrecognized,
        linksOutsideHeading: outside,
        positionsInBothGroups: both,
      }),
    );
    throw new StopConditionError(
      "MyJCB credit menu grouped a link under an unrecognised heading",
      "credit-menu-group",
    );
  }
  const ascending = (values: Set<number>) => [...values].sort((left, right) => left - right);
  return {
    months: ascending(months),
    schedules: ascending(schedules),
    ...(beyond > 0 ? { linksBeyondRange: beyond } : {}),
  };
}

/**
 * The `detailMonth` a menu link opens (one or two digits, so at most 99), or
 * undefined for any other link. The caller reads only positions up to
 * `MAX_DETAIL_POSITION`.
 */
function creditDetailLinkPosition(link: HtmlElement): number | undefined {
  const href = link.attrs.find((attribute) => attribute.name === "href")?.value;
  if (href === undefined) return undefined;
  let url: URL;
  try {
    url = new URL(href, CREDIT_MENU_PAGE_URL);
  } catch {
    return undefined;
  }
  if (url.origin !== MYJCB_ORIGIN) return undefined;
  if (url.pathname !== "/iss-pc/member/details_inquiry/detail.html") return undefined;
  const month = url.searchParams.get("detailMonth");
  if (month === null || !/^\d{1,2}$/u.test(month)) return undefined;
  return Number(month);
}

export function extractGeneralJsonDiscriminator(html: string): string {
  const patterns = [
    /<input\b[^>]*\bname=["']generalJsonShikibetuId["'][^>]*\bvalue=["']([^"']+)["']/iu,
    /<input\b[^>]*\bvalue=["']([^"']+)["'][^>]*\bname=["']generalJsonShikibetuId["']/iu,
  ];
  for (const pattern of patterns) {
    const value = html.match(pattern)?.[1];
    if (value && value.length <= 512) return decodeHtml(value);
  }
  throw new StopConditionError("MyJCB detail page omitted generalJsonShikibetuId");
}

export function parsePastMonthAvailability(json: string): PastMonthAvailability[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new PastMonthsRefusalError(
      "MyJCB past-month response was not valid JSON",
      "json_invalid",
    );
  }
  if (!isRecord(parsed) || !isRecord(parsed.result)) {
    throw new PastMonthsRefusalError("MyJCB past-month response omitted result", "result_missing", {
      topLevelType: jsonType(parsed),
    });
  }
  if (parsed.result.errId !== undefined && !isSuccessErrorId(parsed.result.errId)) {
    throw new PastMonthsRefusalError(
      "MyJCB past-month response reported an error",
      "error_reported",
      { errIdType: jsonType(parsed.result.errId) },
    );
  }
  const items = parsed.result.detailPastJsonInfo;
  if (!Array.isArray(items)) {
    throw new PastMonthsRefusalError(
      "MyJCB past-month response omitted detailPastJsonInfo",
      "info_missing",
      { infoType: jsonType(items) },
    );
  }
  const itemCount = items.length;
  const seen = new Set<number>();
  return items
    .map((item, index) => {
      const position = index + 1;
      if (!isRecord(item)) {
        throw new PastMonthsRefusalError(
          `MyJCB past-month item ${position} was malformed`,
          "item_malformed",
          { itemCount, itemIndex: position, itemType: jsonType(item) },
        );
      }
      const detailMonth = numericMonth(item.detailMonth, itemCount, position);
      if (seen.has(detailMonth)) {
        throw new PastMonthsRefusalError(
          "MyJCB past-month response contained duplicate months",
          "month_duplicate",
          { itemCount, itemIndex: position, detailMonth },
        );
      }
      seen.add(detailMonth);
      const available = availabilityFlag(item.detailAvailableFlag, itemCount, position);
      const settlementYM = item.settlementYM;
      if (settlementYM !== undefined && typeof settlementYM !== "string") {
        throw new PastMonthsRefusalError(
          "MyJCB past-month settlementYM was malformed",
          "settlement_malformed",
          { itemCount, itemIndex: position, settlementType: jsonType(settlementYM) },
        );
      }
      return {
        detailMonth,
        available,
        ...(typeof settlementYM === "string" && safeSettlementLabel(settlementYM)
          ? { settlementYM }
          : {}),
      };
    })
    .sort((left, right) => left.detailMonth - right.detailMonth);
}

/** The JSON type of a value, as a closed name; never the value itself. */
function jsonType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

/**
 * The URL a credit detail page is served at, which its relative links resolve
 * against. Confirmed months link their exports relatively and without a
 * month (`detailDbPdf.html?output=pdf`, `detail.html?output=csv`,
 * `detail.html?output=money`), observed 2026-09-27: resolved against the
 * origin alone they named `/detail.html` and never matched, so no run found an
 * export (ADR 0005's second amendment).
 */
const CREDIT_DETAIL_PAGE_URL = `${MYJCB_ORIGIN}/iss-pc/member/details_inquiry/detail.html`;

/**
 * The exports a credit detail page links to for its own month. A link is
 * resolved against the page's URL, so relative, root-relative and absolute
 * hrefs are read alike; it must stay on the MyJCB origin. The observed links
 * name no `detailMonth`: a link found on this month's page is this month's
 * export. A link that does name a `detailMonth` counts only when it names
 * exactly this one (another month's link, or a malformed month, is not this
 * month's export).
 */
export function discoverCreditExports(
  html: string,
  detailMonth: number,
): readonly CreditExportKind[] {
  const found = new Set<CreditExportKind>();
  for (const match of html.matchAll(/\bhref=["']([^"']+)["']/giu)) {
    let url: URL;
    try {
      url = new URL(decodeHtml(match[1] ?? ""), CREDIT_DETAIL_PAGE_URL);
    } catch {
      continue;
    }
    if (url.origin !== MYJCB_ORIGIN) continue;
    const month = url.searchParams.get("detailMonth");
    if (month !== null && (!/^\d{1,2}$/u.test(month) || Number(month) !== detailMonth)) continue;
    if (
      url.pathname === "/iss-pc/member/details_inquiry/detail.html" &&
      url.searchParams.get("output") === "csv"
    )
      found.add("csv");
    if (
      url.pathname === "/iss-pc/member/details_inquiry/detail.html" &&
      url.searchParams.get("output") === "money"
    )
      found.add("ofx");
    if (
      url.pathname === "/iss-pc/member/details_inquiry/detailDbPdf.html" &&
      url.searchParams.get("output") === "pdf"
    )
      found.add("pdf");
  }
  return [...found];
}

/**
 * The ledger of a credit detail page whose statement state is `state`.
 *
 * A confirmed page shows the confirmed header set (「今回のお支払い金額」), or,
 * when the page itself proves that the usage amounts are this statement's
 * payment (`usageHeader: "proven"`, ADR 0005 amendment d), the unconfirmed set
 * (「ご利用金額」). The stored `headers` are the set the page shows, so the
 * ledger parser reads the amount cell as the usage amount it is labelled as,
 * and nothing records a row's 「今回のお支払い金額」. No stored page has shown
 * that second variant: amendment (d)'s premise was a string-matching artifact,
 * and the acceptance path stays only because removing it would re-release
 * every MyJCB parser (ADR 0005 amendment f).
 */
export function parseCreditLedger(
  html: string,
  state: "confirmed" | "unconfirmed",
): CreditLedgerSnapshot | undefined {
  const document = parse(html);
  const ledger = findElements(document, (element) => hasClass(element, "detail-list-01"))[0];
  if (!ledger) return undefined;
  const header = findElements(ledger, (element) => hasClass(element, "head"))[0];
  const hasEmptyMarker = /(?:ご利用|明細)[^<>]{0,80}(?:ありません|ございません)/u.test(
    nodeText(ledger),
  );
  const usageHeader =
    state === "unconfirmed" || readMyJcbStatementPage(document).usageHeader === "proven";
  const headers = usageHeader ? UNCONFIRMED_LEDGER_HEADERS : CONFIRMED_LEDGER_HEADERS;
  // Labels are matched with all whitespace removed (ADR 0005 amendment f):
  // every stored confirmed page splits its amount label over a line break,
  // 「今回の<br class="pc-none">お支払い金額」, and `nodeText` puts a space on
  // each side of the `br`, so a match on space-collapsed text failed on every
  // confirmed month. Only whitespace is ignored, and that includes the space
  // `nodeText` puts at every element boundary: a label split over elements
  // (even over two head cells) matches too, as in the shared page reading.
  const headerText = header ? compactText(header) : "";
  // A ledger with rows must display the whole header set of its state: the
  // fourth label says which amount the summary cell holds, so `headers` in the
  // stored ledger is a checked fact about the page, not an assumption. An
  // empty ledger only has to be recognisably the same component.
  const requiredHeaders = hasEmptyMarker ? ["ご利用日", "ご利用先など"] : headers;
  if (requiredHeaders.some((label) => !headerText.includes(label))) {
    throw new StopConditionError(`MyJCB ${state} ledger headers changed`, "credit-ledger-headers");
  }
  // A confirmed page's expanded rows (`item-more`) label the usage amount
  // 「ご利用金額」, once per row; its head shows 「今回のお支払い金額」 across a
  // `br` (round-5 survey, 2026-09-28; ADR 0005 amendment f).
  const expandedLabels =
    state === "unconfirmed"
      ? ["今回のお支払い金額", "摘要", "今回回数", "備考", "訂正サイン"]
      : ["ご利用金額", "摘要", "今回回数", "備考", "訂正サイン"];
  const rows = directElementChildren(ledger)
    .filter((element) => hasClass(element, "content"))
    .flatMap((row) => {
      const itemCell = findElements(row, (element) => hasClass(element, "item-cell"))[0];
      if (!itemCell) {
        console.warn(
          JSON.stringify({
            event: "myjcb-credit-ledger-row-shape",
            state,
            rowClasses: safeClassNames(row),
            childClasses: directElementChildren(row).flatMap(safeClassNames),
          }),
        );
        throw new StopConditionError(
          `MyJCB ${state} ledger row omitted item-cell`,
          "credit-ledger-item-cell",
        );
      }
      const summaryCells = directElementChildren(itemCell)
        .filter((element) => hasClass(element, "cell"))
        .map((element) => normalizeText(nodeText(element)));
      if (
        hasEmptyMarker &&
        summaryCells.length === 1 &&
        directElementChildren(itemCell).some((element) => hasClass(element, "w-100per"))
      ) {
        return [];
      }
      if (summaryCells.length !== 4) {
        console.warn(
          JSON.stringify({
            event: "myjcb-credit-ledger-cell-shape",
            state,
            summaryCellCount: summaryCells.length,
            childClasses: directElementChildren(itemCell).flatMap(safeClassNames),
          }),
        );
        throw new StopConditionError(
          `MyJCB ${state} ledger row changed its direct cell count`,
          "credit-ledger-cell-count",
        );
      }
      const itemMore = findElements(row, (element) => hasClass(element, "item-more"))[0];
      const list = itemMore
        ? findElements(itemMore, (element) => hasClass(element, "list"))[0]
        : undefined;
      const expanded: Record<string, string> = {};
      if (list) {
        for (const label of expandedLabels) {
          const value = findLabelValue(list, label);
          if (value !== undefined) expanded[label] = value;
        }
      }
      return [{ summaryCells, expanded }];
    });
  return { state, headers: [...headers], rows };
}

/**
 * The statement state of the credit detail page fetched as `detailMonth=N`,
 * decided from the page itself and never from whether it offers export links.
 *
 * The page states its state twice: a closed statement carries exactly one
 * `CONFIRMED_STATEMENT_HEADING` h1, and every ledger header displays the
 * amount label of one state (`今回のお支払い金額` confirmed, `ご利用金額`
 * unconfirmed). The heading is the only statement that a page is closed:
 *
 * - `detailMonth=0` is the mutable current month and is always `unconfirmed`;
 *   a position-0 page that shows the heading stops the collection;
 * - the heading, with a confirmed (or no) amount header: `confirmed`;
 * - the heading, with the unconfirmed amount header, when the page proves its
 *   usage amounts are this statement's payment (every row in the first
 *   ledger, the one `parseCreditLedger` stores, every row one single payment,
 *   and the rows' exact sum equal to the page's 「お支払い金額合計」;
 *   `readMyJcbStatementPage` `usageHeader: "proven"`, ADR 0005 amendment d):
 *   `confirmed`, and its ledger is stored under the header it shows. No
 *   stored page has shown this variant (amendment f);
 * - no heading and no ledger: `unknown`, as before;
 * - no heading and a ledger without rows: `unknown`. Production captures of
 *   older closed months (positions 7 and 8 of the surveyed connection) are
 *   exactly this; recording them as `unconfirmed` would put an empty capture
 *   in the connection's one unconfirmed snapshot slot after position 0;
 * - no heading and rows under the unconfirmed header: `unconfirmed` at
 *   position 1 (a closed month not yet confirmed), `unknown` at an older
 *   position, which cannot be the mutable month;
 * - no heading and rows under a confirmed or no amount header: the rows claim
 *   a statement the page does not state. Position 1, which every closed
 *   statement passes through and where production always showed the heading,
 *   stops the collection; an older position is `unknown`, so one old page
 *   never halts the daily run.
 *
 * The page reading is `readMyJcbStatementPage`, the one the statement parser
 * uses; the position rules are the collector's own.
 * `unknown` stores the page as evidence and no ledger artifact. A page that
 * contradicts itself stops the collection at every position
 * (`credit-statement-state`): more than one heading, a header with both
 * labels, ledgers that disagree, or the heading over an unconfirmed header
 * the page does not prove; its log names the closed reason (`usageHeader`).
 */
export function creditStatementState(html: string, detailMonth: number): CreditStatementState {
  const page = readMyJcbStatementPage(parse(html));
  // Counts and label codes only: the page's text never reaches the log.
  const shape = (event: string) =>
    JSON.stringify({
      event,
      detailMonth,
      confirmedHeadings: page.headings,
      ledgerCount: page.ledgerCount,
      rowCount: page.rowCount,
      amountHeaders: page.amountHeaders,
      // A closed code or null: why a heading over the usage header was or
      // was not accepted. Never an amount.
      usageHeader: page.usageHeader,
    });
  const stop = (message: string): never => {
    console.warn(shape("myjcb-credit-statement-state"));
    throw new StopConditionError(message, "credit-statement-state");
  };
  const unstated = (): "unknown" => {
    console.warn(shape("myjcb-credit-statement-unstated"));
    return "unknown";
  };
  if (page.reading === "conflict") {
    return stop("MyJCB credit detail heading and ledger headers disagree on the statement state");
  }
  if (detailMonth === 0) {
    if (page.reading === "confirmed")
      return stop("MyJCB detailMonth 0 stated a confirmed statement");
    return "unconfirmed";
  }
  switch (page.reading) {
    case "confirmed":
      return "confirmed";
    case "unknown":
      return page.ledgerCount === 0 ? "unknown" : unstated();
    case "unconfirmed":
      return detailMonth === 1 ? "unconfirmed" : unstated();
    case "unstated-rows":
      if (detailMonth === 1) {
        return stop("MyJCB credit detail ledger rows have no stated statement state");
      }
      return unstated();
  }
}

/**
 * The ledger rows a credit detail page shows, counted by the same page reading
 * as `creditStatementState`. An `unknown` page with rows keeps them only as
 * HTML evidence, which no parser reads, so the connection that captured it did
 * not capture that month whole (ADR 0026).
 */
export function creditPageRowCount(html: string): number {
  return readMyJcbStatementPage(parse(html)).rowCount;
}

/**
 * The third ledger header, observed 2026-09-27 on the ショッピングスキップ払い
 * page (menu position 8 of the surveyed connection, a payment schedule under
 * the menu's 「ボーナス#回払い・ショッピングスキップ払い」 box, not a statement
 * month): the payment date and a future payment amount in place of the payment
 * type and this statement's or the usage amount. The live `div.head` has three
 * cells, 「ご利用日」 / 「ご利用先など」 and 「お支払日」 on two lines of one
 * cell / 「今後のお支払い金額」, so the labels are matched in the head's text
 * with whitespace removed, never by cell. What its rows mean is not
 * confirmed, so they are never read as a statement (ADR 0004).
 */
const SCHEDULED_LEDGER_LABELS = ["ご利用日", "ご利用先など", "お支払日", "今後のお支払い金額"];
/** Labels of the two read header sets; a header carrying one is not the third variant. */
const READ_LEDGER_LABELS = ["支払区分", "今回のお支払い金額", "ご利用金額"];

/**
 * The rows under ledgers that carry the third (scheduled) header, counted by
 * the same row rule as the statement reading (the known empty-ledger row does
 * not count), or `undefined` when no ledger carries that header. A header is
 * the third variant when it displays every one of its labels and none of the
 * labels only the read header sets show.
 */
export function scheduledLedgerRowCount(html: string): number | undefined {
  const scheduled = findElements(parse(html), (element) =>
    hasClass(element, "detail-list-01"),
  ).filter((ledger) => {
    const head = findElements(ledger, (element) => hasClass(element, "head"))[0];
    const label = head ? compactText(head) : "";
    return (
      SCHEDULED_LEDGER_LABELS.every((part) => label.includes(part)) &&
      !READ_LEDGER_LABELS.some((part) => label.includes(part))
    );
  });
  if (scheduled.length === 0) return undefined;
  return scheduled.reduce((count, ledger) => count + readMyJcbStatementPage(ledger).rowCount, 0);
}

/**
 * The kind of a menu schedule page, read from its h1 only: `skip-payment`
 * when exactly one h1 is the observed 「ショッピングスキップ払いご利用明細(未確定分)」
 * (ADR 0005 amendment e); otherwise `bonus` when exactly one h1 is the
 * observed 「ボーナス#回払いご利用代金明細(未確定分)」, # any run of ASCII or
 * full-width digits (amendment j); otherwise `unobserved`. The collector
 * names the stored page by it, so that only the skip-payment page gets a
 * parser dataset at registration, and stores a page of either observed kind
 * as a schedule page at a month position too. Its rows are read by the
 * parser, not here; the bonus page's by nothing (ADR 0004).
 */
export function schedulePageKind(html: string): MyJcbSchedulePageKind {
  return myjcbSchedulePageHeadingKind(parse(html));
}

/**
 * Whether a ボーナス払い page (amendment j) shows scheduled payments: `empty`
 * only for the observed shape, one ledger whose one content block says nothing
 * but 「ご利用明細はございません。」; `rows` when a ledger holds a readable row;
 * otherwise undefined. The page has never been seen with rows, so any other
 * shape is not taken for empty.
 */
export function bonusPaymentPage(html: string): "empty" | "rows" | undefined {
  if (schedulePageKind(html) !== "bonus") return undefined;
  const document = parse(html);
  if (readMyJcbStatementPage(document).rowCount > 0) return "rows";
  const ledgers = findElements(document, (element) => hasClass(element, "detail-list-01"));
  const blocks = ledgers.flatMap((ledger) =>
    findElements(ledger, (element) => element !== ledger && element.parentNode === ledger),
  );
  return ledgers.length === 1 &&
    blocks.length === 2 &&
    hasClass(blocks[0]!, "head") &&
    hasClass(blocks[1]!, "content") &&
    compactText(blocks[1]!) === "ご利用明細はございません。"
    ? "empty"
    : undefined;
}

/**
 * Every payment month (`YYYY-MM`) a page's `h2` headings state: normally none
 * or one. A closed statement page names its payment in an `h2`, undated
 * (「YYYY年M月お支払い分のカードご利用明細」) or dated
 * (「YYYY年M月D日(曜)お支払い分のカードご利用明細」, ADR 0005 amendment g),
 * compared after whitespace removal. `readMyJcbStatementHeading` is the
 * reading `myjcb-credit-statement-total` uses too, so the month the collector
 * records and the month the statement total carries are one reading. The day
 * is not recorded here; the statement parser compares it with the total's
 * payment date.
 */
export function statedPaymentMonths(html: string): string[] {
  return findElements(parse(html), (element) => element.tagName === "h2").flatMap((element) => {
    const heading = readMyJcbStatementHeading(compactText(element));
    return heading ? [heading.month] : [];
  });
}

/**
 * The payment month (`YYYY-MM`) of a past-months API `settlementYM`, in the
 * shapes the past-month parser reads (`YYYYMM`, `YYYY-MM`, `YYYY年M月お支払い分`
 * and their day and 度 variants), or null for any other text.
 */
export function settlementMonth(value: string): string | null {
  const normalized = value.normalize("NFKC").replace(/\s+/gu, "");
  const match =
    /^(\d{4})年(\d{1,2})月(?:\d{1,2}日)?(?:度)?(?:お支払い分)?$/u.exec(normalized) ??
    /^(\d{4})[/.-](\d{1,2})(?:[/.-]\d{1,2})?(?:度)?(?:お支払い分)?$/u.exec(normalized) ??
    /^(\d{4})(\d{2})(?:\d{2})?(?:度)?(?:お支払い分)?$/u.exec(normalized);
  return (match ? yearMonth(match[1]!, match[2]!) : [])[0] ?? null;
}

function yearMonth(year: string, month: string): string[] {
  const number = Number(month);
  return number >= 1 && number <= 12 ? [`${year}-${String(number).padStart(2, "0")}`] : [];
}

/**
 * The period the collector records for one credit month: the statement's own
 * name, so that a statement keeps one period, and each of its ledger rows one
 * external id, while its position in the provider's list moves
 * (docs/sources/myjcb.md, 明細の月). The ledger parser hashes the period into
 * every row's fingerprint; the position stays recorded beside it, in the
 * artifact key and the ledger's `detailMonth`.
 *
 * - A month the past-months API labels keeps its `settlementYM` verbatim, as
 *   before. When the page is a confirmed statement that also states its
 *   payment month, the two must name the same month.
 * - Any other confirmed page records the payment month its heading states,
 *   `YYYY-MM`. Only a page with the `(確定分)` heading is confirmed, and a
 *   closed statement page names its payment month: a confirmed page that
 *   names none, or more than one, stops the collection
 *   (`credit-statement-period`), as the statement parser rejects it.
 * - Every other page (`unconfirmed`, `unknown`) keeps the relative
 *   `detailMonth-N`. It states no month; the label stays evidence and is
 *   resolved afterwards from the capture time (docs/observations.md,
 *   "Relative period labels are resolved from the capture time").
 */
export function creditStatementPeriod(input: {
  readonly html: string;
  readonly detailMonth: number;
  readonly state: CreditStatementState;
  readonly settlementYM: string | undefined;
}): string {
  const { html, detailMonth, state, settlementYM } = input;
  if (state !== "confirmed") return settlementYM ?? `detailMonth-${detailMonth}`;
  const stated = statedPaymentMonths(html);
  const stop = (message: string): never => {
    // Counts and codes only: the page's month never reaches the log.
    console.warn(
      JSON.stringify({
        event: "myjcb-credit-statement-period",
        detailMonth,
        statedMonths: stated.length,
        settlementLabelled: settlementYM !== undefined,
      }),
    );
    throw new StopConditionError(message, "credit-statement-period");
  };
  if (stated.length > 1) return stop("MyJCB confirmed statement page names more than one month");
  if (settlementYM !== undefined) {
    const labelled = settlementMonth(settlementYM);
    if (stated.length === 1 && labelled !== null && labelled !== stated[0])
      return stop("MyJCB confirmed statement month disagrees with its past-months label");
    return settlementYM;
  }
  if (stated.length === 0) return stop("MyJCB confirmed statement page names no payment month");
  return stated[0]!;
}

function safeClassNames(element: HtmlElement): string[] {
  return (element.attrs.find((attribute) => attribute.name === "class")?.value ?? "")
    .split(/\s+/u)
    .filter((value) => /^[a-z0-9_-]{1,64}$/iu.test(value))
    .slice(0, 16);
}

function statementState(value: string): StatementState {
  const normalized = normalizeText(value);
  if (/未確定/u.test(normalized)) return "unconfirmed";
  if (/確定/u.test(normalized)) return "confirmed";
  if (/(?:お振替日|差額発生日|デビット)/u.test(normalized)) return "debit";
  return "unknown";
}

/**
 * The page as it is stored: the sanitizer removes executable and embedding
 * elements, URL, session and credential attributes and full card numbers.
 * Body text is kept as displayed, including the account holder's name in the
 * カード情報 table (ADR 0029, amendment 2).
 */
export function redactedStatementHtml(html: string): string {
  const document = parse(html);
  sanitizeHtmlTree(document);
  return serialize(document);
}

const REMOVED_HTML_ELEMENTS = new Set([
  "script",
  "style",
  "noscript",
  "template",
  "iframe",
  "object",
  "embed",
  "meta",
  "base",
  "link",
  "textarea",
]);

const REMOVED_HTML_ATTRIBUTES = new Set([
  "style",
  "srcdoc",
  "srcset",
  "integrity",
  "nonce",
  "href",
  "xlink:href",
  "src",
  "action",
  "formaction",
  "poster",
  "background",
  "cite",
  "ping",
  "manifest",
]);

function sanitizeHtmlTree(node: HtmlNode): void {
  if ("childNodes" in node) {
    for (let index = node.childNodes.length - 1; index >= 0; index -= 1) {
      const child = node.childNodes[index]!;
      if (
        child.nodeName === "#comment" ||
        (isElement(child) && REMOVED_HTML_ELEMENTS.has(child.tagName))
      ) {
        node.childNodes.splice(index, 1);
      } else {
        sanitizeHtmlTree(child);
      }
    }
  }
  if (isElement(node)) {
    node.attrs = node.attrs.flatMap((attribute) => {
      const name = attribute.name.toLowerCase();
      if (
        name.startsWith("on") ||
        name.startsWith("data-") ||
        name.endsWith(":href") ||
        REMOVED_HTML_ATTRIBUTES.has(name)
      ) {
        return [];
      }
      if (
        name === "value" ||
        /(?:token|csrf|session|auth|credential|secret|password|nonce|userid|user-id|user_id|cookie)/u.test(
          name,
        )
      )
        return [{ ...attribute, value: "[redacted]" }];
      return [attribute];
    });
  } else if (node.nodeName === "#text") {
    node.value = node.value.replace(
      /\b\d{4}[ -]?\d{4}[ -]?\d{4}[ -]?\d{4}\b/gu,
      "[card-number-redacted]",
    );
  }
}

function exportKindsNear(html: string, index: number): readonly ("csv" | "pdf" | "ofx")[] {
  const nearby = html.slice(Math.max(0, index - 600), index + 1200);
  const result: ("csv" | "pdf" | "ofx")[] = [];
  if (/CSV/iu.test(nearby)) result.push("csv");
  if (/PDF/iu.test(nearby)) result.push("pdf");
  if (/OFX/iu.test(nearby)) result.push("ofx");
  return result;
}

function productHint(value: string): string | undefined {
  return ALLOWED_PRODUCT_HINTS.find((name) => value.includes(name));
}

function dedupeCards(cards: readonly DiscoveredCard[]): DiscoveredCard[] {
  const seen = new Set<string>();
  return cards.filter((card) => {
    const key = `${card.productHint ?? "unknown"}:${card.switchCandidate}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function stripTags(value: string): string {
  return decodeHtml(value.replace(/<[^>]+>/gu, " "));
}

function decodeHtml(value: string): string {
  const entities: Readonly<Record<string, string>> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    "#39": "'",
  };
  return value.replace(
    /&(amp|lt|gt|quot|#39);/gu,
    (entity, name: string) => entities[name] ?? entity,
  );
}

function normalizeText(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

function findElements(node: HtmlNode, predicate: (element: HtmlElement) => boolean): HtmlElement[] {
  const result: HtmlElement[] = [];
  if (isElement(node) && predicate(node)) result.push(node);
  for (const child of childNodes(node)) result.push(...findElements(child, predicate));
  return result;
}

function directElementChildren(node: HtmlNode): HtmlElement[] {
  return childNodes(node).filter(isElement);
}

function childNodes(node: HtmlNode): DefaultTreeAdapterMap["childNode"][] {
  return "childNodes" in node ? node.childNodes : [];
}

function isElement(node: HtmlNode): node is HtmlElement {
  return "tagName" in node;
}

function hasClass(element: HtmlElement, className: string): boolean {
  const value = element.attrs.find((attribute) => attribute.name === "class")?.value ?? "";
  return value.split(/\s+/u).includes(className);
}

function nodeText(node: HtmlNode): string {
  if ("value" in node) return node.value;
  return childNodes(node).map(nodeText).join(" ");
}

/**
 * A node's text with all whitespace removed, the form every provider label
 * (headings, ledger header labels) is compared in. `nodeText` joins nodes
 * with a space, so a label the page breaks with a `br` or splits over
 * elements reads as one word only here. Cell values keep `normalizeText`.
 */
function compactText(node: HtmlNode): string {
  return nodeText(node).replace(/\s+/gu, "");
}

function findLabelValue(root: HtmlElement, label: string): string | undefined {
  const candidates = findElements(root, (element) => {
    const text = normalizeText(nodeText(element));
    return text.startsWith(label) && text.length > label.length;
  })
    .map((element) => normalizeText(nodeText(element)))
    .sort((left, right) => left.length - right.length);
  const candidate = candidates[0];
  return candidate === undefined ? undefined : candidate.slice(label.length).trim();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function numericMonth(value: unknown, itemCount: number, itemIndex: number): number {
  const number =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^\d{1,2}$/u.test(value)
        ? Number(value)
        : Number.NaN;
  if (!Number.isInteger(number) || number < 0 || number > MAX_DETAIL_POSITION) {
    throw new PastMonthsRefusalError(
      `MyJCB past-month detailMonth was outside 0..${MAX_DETAIL_POSITION}`,
      "month_out_of_range",
      { itemCount, itemIndex, monthType: jsonType(value), ...monthShape(value) },
    );
  }
  return number;
}

/**
 * The shape of a refused `detailMonth`: a string's length, and the position it
 * names when it is one to three ASCII digits (or an integer 0..999). A
 * position is an index into the statement list, never an amount or a date.
 */
function monthShape(value: unknown): { monthLength?: number; monthPosition?: number } {
  if (typeof value === "number")
    return Number.isInteger(value) && value >= 0 && value <= 999 ? { monthPosition: value } : {};
  if (typeof value !== "string") return {};
  return /^\d{1,3}$/u.test(value)
    ? { monthLength: value.length, monthPosition: Number(value) }
    : { monthLength: value.length };
}

function availabilityFlag(value: unknown, itemCount: number, itemIndex: number): boolean {
  if (value === true || value === 1 || value === "1" || value === "true") return true;
  if (value === false || value === 0 || value === "0" || value === "false") return false;
  throw new PastMonthsRefusalError(
    "MyJCB past-month availability flag was malformed",
    "flag_malformed",
    { itemCount, itemIndex, flagType: jsonType(value) },
  );
}

function isSuccessErrorId(value: unknown): boolean {
  return value === null || value === "" || value === 0 || value === "0";
}

function safeSettlementLabel(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 32 &&
    /^[0-9０-９年月日度お支払い分／/().（）.\-\s]+$/u.test(value)
  );
}
