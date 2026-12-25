// The mails a card issuer sends within minutes of a card use (ADR 0158): which
// ones are read, and what their text says.
//
// The reader is fail-closed: a line that is missing, repeated or in another form
// throws a closed code. The mail stays stored, so a corrected version of the
// parser reads it again.

export const CARD_USE_NOTICE_INPUT_SCHEMA = "card-use-notice-input-v1";

/** The CORE source whose statement lists the same use later. */
export const CARD_USE_NOTICE_ISSUERS = ["vpass", "myjcb"] as const;
export type CardUseNoticeIssuer = (typeof CARD_USE_NOTICE_ISSUERS)[number];

export const CARD_USE_NOTICE_KINDS = ["purchase", "cancellation", "return"] as const;
export type CardUseNoticeKind = (typeof CARD_USE_NOTICE_KINDS)[number];

export interface CardUseNoticeTemplate {
  readonly issuer: CardUseNoticeIssuer;
  readonly from: string;
  readonly subject: string;
  /** The From domain that must be authenticated (DKIM/DMARC). */
  readonly domain: string;
}

export const CARD_USE_NOTICE_TEMPLATES: readonly CardUseNoticeTemplate[] = [
  {
    issuer: "vpass",
    from: "statement@vpass.ne.jp",
    subject: "ご利用のお知らせ【三井住友カード】",
    domain: "vpass.ne.jp",
  },
  {
    issuer: "myjcb",
    from: "mail@qa.jcb.co.jp",
    subject: "JCBカード／ショッピングご利用のお知らせ",
    domain: "qa.jcb.co.jp",
  },
];

export interface CardUseNotice {
  readonly noticeKind: CardUseNoticeKind;
  /** The card as the mail prints it. */
  readonly cardName: string;
  /** The day the mail prints, `YYYY-MM-DD`. For a cancellation, the day of the cancellation. */
  readonly usageDate: string;
  /** The minute the mail prints, read as Asia/Tokyo, as a UTC instant. */
  readonly usedAt: string;
  /** The amount as the mail signs it, without grouping: a cancellation can be positive or negative. */
  readonly amountText: string;
  readonly amountScale: number;
  readonly currency: string;
  /** Null when the mail leaves the line empty. */
  readonly merchant: string | null;
}

/** The template of a notice, or null when the mail is not one of them. */
export function cardUseNoticeTemplate(from: unknown, subject: unknown) {
  if (typeof from !== "string" || typeof subject !== "string") return null;
  const sender = from.trim().toLowerCase();
  return (
    CARD_USE_NOTICE_TEMPLATES.find(
      (template) => template.from === sender && template.subject === subject,
    ) ?? null
  );
}

function fail(code: string): never {
  throw new Error(`card_use_notice_${code}`);
}

const MAX_TEXT = 500;
const JST_OFFSET_MS = 9 * 3_600_000;
const CONTROL = /[\x00-\x1f\x7f]/u;

/** What follows `label` on the one line that starts with it. */
function field(lines: readonly string[], label: RegExp): string {
  const found = lines.flatMap((line) => {
    const match = label.exec(line);
    return match === null ? [] : [line.slice(match[0].length).trim()];
  });
  if (found.length !== 1) fail("layout_unsupported");
  const value = found[0]!;
  if (value.length > MAX_TEXT || CONTROL.test(value)) fail("field_unsupported");
  return value;
}

function minute(value: string): Pick<CardUseNotice, "usageDate" | "usedAt"> {
  const match = /^(\d{4})\/(\d{2})\/(\d{2})\s+(\d{1,2}):(\d{2})$/u.exec(value);
  if (!match) fail("time_unparsed");
  const [year, month, day, hour, minutes] = match.slice(1).map(Number) as [
    number,
    number,
    number,
    number,
    number,
  ];
  const civil = new Date(Date.UTC(year, month - 1, day, hour, minutes));
  if (
    civil.getUTCFullYear() !== year ||
    civil.getUTCMonth() !== month - 1 ||
    civil.getUTCDate() !== day ||
    civil.getUTCHours() !== hour ||
    civil.getUTCMinutes() !== minutes
  )
    fail("time_unparsed");
  return {
    usageDate: civil.toISOString().slice(0, 10),
    usedAt: new Date(civil.getTime() - JST_OFFSET_MS).toISOString(),
  };
}

function amount(value: string): Pick<CardUseNotice, "amountText" | "amountScale" | "currency"> {
  const match =
    /^(-?)(0|[1-9]\d{0,2}(?:,\d{3}){0,4}|[1-9]\d{0,14})(?:\.(\d{1,8}))?\s*(円|[A-Z]{3})$/u.exec(
      value,
    );
  if (!match) fail("amount_unparsed");
  const [, sign, whole, fraction, unit] = match;
  return {
    amountText: `${sign}${whole!.replaceAll(",", "")}${fraction === undefined ? "" : `.${fraction}`}`,
    amountScale: fraction?.length ?? 0,
    currency: unit === "円" ? "JPY" : unit!,
  };
}

const VPASS_KINDS: ReadonlyMap<string, CardUseNoticeKind> = new Map([
  ["買物", "purchase"],
  ["取消", "cancellation"],
  ["返品", "return"],
]);
const LABELS = {
  vpass: {
    card: /^ご利用カード：/u,
    time: /^◇利用日：/u,
    amount: /^◇利用金額：/u,
    merchant: /^◇利用先：/u,
  },
  myjcb: {
    card: /^カード名称\s*：/u,
    time: /^【ご利用日時\(日本時間\)】/u,
    amount: /^【ご利用金額】/u,
    merchant: /^【ご利用先】/u,
  },
} as const;

export function readCardUseNotice(issuer: CardUseNoticeIssuer, text: string): CardUseNotice {
  const lines = text.split(/\r?\n/u).map((line) => line.trim());
  const labels = LABELS[issuer];
  // JCB's mail has no kind line; its subject names a purchase.
  const noticeKind =
    issuer === "vpass" ? VPASS_KINDS.get(field(lines, /^◇利用取引：/u)) : ("purchase" as const);
  if (noticeKind === undefined) fail("kind_unsupported");
  const cardName = field(lines, labels.card);
  if (cardName === "") fail("field_unsupported");
  const stated = amount(field(lines, labels.amount));
  if (noticeKind === "purchase" && stated.amountText.startsWith("-")) fail("amount_unsupported");
  return {
    noticeKind,
    cardName,
    ...minute(field(lines, labels.time)),
    ...stated,
    merchant: field(lines, labels.merchant) || null,
  };
}
