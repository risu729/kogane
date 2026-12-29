// Which card-use notices are shown beside the statement's purchases, and which
// of them count in the notice-only subtotal (ADR 0159). Everything here is
// computed when the page is read: nothing is linked, adopted or removed, and no
// figure of a statement row changes.
import { CARD_USE_NOTICE_ISSUERS, type CardUseNoticeKind } from "./card-use-notice.ts";
import { myJcbCardKeyForLabel } from "./myjcb-cards.ts";
import { addDays, formatLocalDate, parseLocalDate, daysBetween } from "./time.ts";
import {
  compareDecimals,
  exactQuantity,
  integerDecimal,
  negateDecimal,
  sumDecimals,
  type ExactDecimal,
  type Quantity,
} from "./values.ts";

/** The issuers whose notices are shown: every stored one, since both were seen to match (ADR 0159). */
export const SHOWN_NOTICE_ISSUERS = CARD_USE_NOTICE_ISSUERS;
export type ShownNoticeIssuer = (typeof SHOWN_NOTICE_ISSUERS)[number];
/** Notices of the last this many days are read. */
export const CARD_USE_NOTICE_DAYS = 90;
/** Notices one answer lists, newest first; the count and the subtotal cover all of them. */
export const CARD_USE_NOTICE_LIST_MAX = 50;
/** A statement read this many days after the use should have listed it. */
export const STATEMENT_LISTS_WITHIN_DAYS = 14;
/** How far the statement's usage date may be from the notice's. */
const DATE_TOLERANCE_DAYS = 1;
const DAY_MS = 86_400_000;

/** Why a listed notice is not in the subtotal. */
export const NOTICE_OUTSIDE_SUBTOTAL_REASONS = [
  /** The mail's card name fits no collected card, or more than one. */
  "card_unknown",
  /** The statement lists the use in yen, so the amounts cannot be compared. */
  "other_currency",
  /** The statement was read 14 days or more after the use and has no such row. */
  "not_listed_in_14_days",
] as const;
export type NoticeOutsideSubtotalReason = (typeof NOTICE_OUTSIDE_SUBTOTAL_REASONS)[number];

/** One use that the issuer mailed and no statement row shows yet. */
export interface CardUseNoticeView {
  /** `card_use_notice:<observation id>`. */
  noticeId: string;
  /** The stored mail (`fetch_artifacts.id`). */
  artifactId: number;
  sourceId: ShownNoticeIssuer;
  /** The resolved account of the card, or null when the name does not decide it. */
  accountId: string | null;
  /** The card as the mail prints it. */
  cardName: string;
  usageDate: string;
  /** The minute the mail prints, as a UTC instant. */
  usedAt: string;
  counterparty: string | null;
  /** The authorized amount, positive; the statement can differ. */
  amount: Quantity;
  /** When the mail arrived. */
  receivedAt: string;
  outsideSubtotal: NoticeOutsideSubtotalReason | null;
}

export interface CardUseNoticeList {
  issuers: ShownNoticeIssuer[];
  /** The first usage date read. */
  since: string;
  /** Newest first, at most `CARD_USE_NOTICE_LIST_MAX`. */
  items: CardUseNoticeView[];
  /** Every notice the list stands for, listed or not. */
  count: number;
  /** Yen uses no statement row shows yet. Never part of a purchase figure. */
  subtotal: { count: number; amount: Quantity };
  /** Notices of the same days that are not listed, by reason. */
  hidden: {
    /** A statement row shows the use. */
    onStatement: number;
    /** A later cancellation notice names it. */
    cancelled: number;
    /** In another currency, and the statement was read 14 days or more after the use. */
    otherCurrency: number;
    /** Cancellation and return notices that remove no notice. */
    unpairedReversals: number;
  };
}

/** One stored notice. */
export interface StoredCardUseNotice {
  observationId: number;
  artifactId: number;
  mailRef: string;
  sourceId: ShownNoticeIssuer;
  noticeKind: CardUseNoticeKind;
  cardName: string;
  usageDate: string;
  usedAt: string;
  amount: ExactDecimal;
  currency: string;
  merchant: string | null;
  deliveredTo: string;
  receivedAt: string;
}

/** A current statement row of a card, as the statement signs it: a purchase is negative. */
export interface NoticeStatementRow {
  accountId: string;
  usageDate: string;
  amount: ExactDecimal;
}

/**
 * One form for the two spellings of a card's name: the mail and the site differ
 * in width, spaces and parentheses, in `VISA` against `V`, and in a suffix after
 * a slash such as `／クレジット`.
 */
export function foldCardName(name: string): string {
  return name
    .normalize("NFKC")
    .split("/")[0]!
    .toUpperCase()
    .replace(/[\s()]/gu, "")
    .replace(/VISA/gu, "V")
    .replace(/MASTERCARD|マスターカード|マスター/gu, "M");
}

/**
 * What a card's printed name is compared by: SMBC Card's name in its folded
 * form, and the one MyJCB card key a JCB label names. Null when a JCB label
 * names no collected credit card, or more than one. A debit card's statement
 * rows are not card usage rows, so nothing could ever hide its notice.
 */
export function noticeCardIdentity(issuer: ShownNoticeIssuer, name: string): string | null {
  if (issuer === "vpass") return foldCardName(name);
  const key = myJcbCardKeyForLabel(name);
  return key === "jcb-card-w" || key === "recruit-card" ? key : null;
}

/** A collected card: `card` is what `noticeCardIdentity` gives for its name. */
export interface NoticeCard {
  sourceId: ShownNoticeIssuer;
  accountId: string;
  card: string;
}

/** The first usage date the list covers, for a read at `now`. */
export function noticesSince(now: Date): string {
  const today = new Date(now.getTime() + 9 * 3_600_000).toISOString().slice(0, 10);
  return formatLocalDate(addDays(parseLocalDate(today)!, -CARD_USE_NOTICE_DAYS));
}

/** The first statement date that can match a notice of `since`. */
export function statementRowsSince(since: string): string {
  return formatLocalDate(addDays(parseLocalDate(since)!, -DATE_TOLERANCE_DAYS));
}

const absolute = (value: ExactDecimal): ExactDecimal =>
  compareDecimals(value, integerDecimal(0)) < 0 ? negateDecimal(value) : value;

/**
 * One entry per notice: a mail stored twice is one, and so is a notice that
 * went to two of the owner's addresses. Two equal notices to one address are
 * two uses.
 */
function distinctNotices(stored: readonly StoredCardUseNotice[]): StoredCardUseNotice[] {
  const mails = new Map<string, StoredCardUseNotice>();
  for (const notice of stored) if (!mails.has(notice.mailRef)) mails.set(notice.mailRef, notice);
  const groups = new Map<string, Map<string, StoredCardUseNotice[]>>();
  for (const notice of mails.values()) {
    const key = JSON.stringify([
      notice.sourceId,
      notice.noticeKind,
      notice.cardName,
      notice.usedAt,
      notice.amount.coefficient,
      notice.amount.scale,
      notice.currency,
      notice.merchant,
    ]);
    const addresses = groups.get(key) ?? new Map<string, StoredCardUseNotice[]>();
    groups.set(key, addresses);
    const list = addresses.get(notice.deliveredTo);
    if (list === undefined) addresses.set(notice.deliveredTo, [notice]);
    else list.push(notice);
  }
  return [...groups.values()].flatMap((addresses) =>
    [...addresses.values()].reduce((most, list) => (list.length > most.length ? list : most)),
  );
}

/**
 * What is shown of the notices stored since `since`.
 *
 * - `cards`: the collected cards; one with several names has several entries.
 * - `rows`: the cards' current statement rows from `statementRowsSince(since)`.
 * - `readAt`: when each card's statement was last read.
 */
export function cardUseNoticeList(input: {
  since: string;
  notices: readonly StoredCardUseNotice[];
  cards: readonly NoticeCard[];
  rows: readonly NoticeStatementRow[];
  readAt: ReadonlyMap<string, string>;
}): CardUseNoticeList {
  const accountsOf = new Map<string, Set<string>>();
  const cardKey = (sourceId: ShownNoticeIssuer, card: string) => JSON.stringify([sourceId, card]);
  for (const { sourceId, accountId, card } of input.cards) {
    const key = cardKey(sourceId, card);
    accountsOf.set(key, (accountsOf.get(key) ?? new Set()).add(accountId));
  }
  const accountOf = (notice: StoredCardUseNotice): string | null => {
    const card = noticeCardIdentity(notice.sourceId, notice.cardName);
    if (card === null) return null;
    const accounts = accountsOf.get(cardKey(notice.sourceId, card));
    return accounts?.size === 1 ? [...accounts][0]! : null;
  };
  const hidden = { onStatement: 0, cancelled: 0, otherCurrency: 0, unpairedReversals: 0 };
  // Earliest first, so that the earliest of equal uses takes the statement row.
  const notices = distinctNotices(input.notices).sort((a, b) =>
    a.usedAt === b.usedAt ? a.observationId - b.observationId : a.usedAt < b.usedAt ? -1 : 1,
  );

  // A cancellation takes back the latest earlier use of its card, amount and shop.
  const open = notices.filter((notice) => notice.noticeKind === "purchase");
  for (const reversal of notices) {
    if (reversal.noticeKind === "purchase") continue;
    const index =
      reversal.noticeKind === "cancellation"
        ? open.reduce(
            (latest, use, position) =>
              use.usedAt <= reversal.usedAt &&
              use.sourceId === reversal.sourceId &&
              foldCardName(use.cardName) === foldCardName(reversal.cardName) &&
              use.currency === reversal.currency &&
              use.merchant === reversal.merchant &&
              compareDecimals(use.amount, absolute(reversal.amount)) === 0
                ? position
                : latest,
            -1,
          )
        : -1;
    if (index === -1) hidden.unpairedReversals += 1;
    else {
      open.splice(index, 1);
      hidden.cancelled += 1;
    }
  }

  const rows = input.rows
    .map((row) => ({ ...row, day: parseLocalDate(row.usageDate) }))
    .sort((a, b) => (a.usageDate < b.usageDate ? -1 : a.usageDate > b.usageDate ? 1 : 0));
  const items: CardUseNoticeView[] = [];
  const counted: ExactDecimal[] = [];
  for (const use of open) {
    const accountId = accountOf(use);
    const yen = use.currency === "JPY";
    if (accountId !== null && yen) {
      const day = parseLocalDate(use.usageDate)!;
      const row = rows.findIndex(
        (candidate) =>
          candidate.accountId === accountId &&
          candidate.day !== null &&
          Math.abs(daysBetween(candidate.day, day)) <= DATE_TOLERANCE_DAYS &&
          compareDecimals(negateDecimal(candidate.amount), use.amount) === 0,
      );
      if (row !== -1) {
        rows.splice(row, 1);
        hidden.onStatement += 1;
        continue;
      }
    }
    const readAt = accountId === null ? undefined : input.readAt.get(accountId);
    const overdue =
      readAt !== undefined &&
      Date.parse(readAt) >= Date.parse(use.usedAt) + STATEMENT_LISTS_WITHIN_DAYS * DAY_MS;
    if (!yen && overdue) {
      hidden.otherCurrency += 1;
      continue;
    }
    const outsideSubtotal: NoticeOutsideSubtotalReason | null =
      accountId === null
        ? "card_unknown"
        : !yen
          ? "other_currency"
          : overdue
            ? "not_listed_in_14_days"
            : null;
    if (outsideSubtotal === null) counted.push(use.amount);
    items.push({
      noticeId: `card_use_notice:${String(use.observationId)}`,
      artifactId: use.artifactId,
      sourceId: use.sourceId,
      accountId,
      cardName: use.cardName,
      usageDate: use.usageDate,
      usedAt: use.usedAt,
      counterparty: use.merchant,
      amount: exactQuantity(use.currency, use.amount, "decimal-v1"),
      receivedAt: use.receivedAt,
      outsideSubtotal,
    });
  }
  return {
    issuers: [...SHOWN_NOTICE_ISSUERS],
    since: input.since,
    items: items.reverse().slice(0, CARD_USE_NOTICE_LIST_MAX),
    count: items.length,
    subtotal: {
      count: counted.length,
      amount: exactQuantity("JPY", sumDecimals(counted), "decimal-v1"),
    },
    hidden,
  };
}
