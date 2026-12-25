export const VPOINT_PAY_SENDER = "info@prepaid.smbc-card.com";
export const EVENT_SCHEMA_V2 = "vpoint-pay-email-event-v2";
export const NUMERIC_REVISION = "vpoint-pay-email-event-v2.1";

/** The subject text of each notice Kogane asks Fumi for; declined uses are not asked for. */
export const OFFERED_NOTICE_SUBJECTS = {
  usage: "ご利用のお知らせ",
  charge: "チャージ受付のお知らせ",
  "balance-addition": "プリペイド残高加算のお知らせ",
} as const;
export type OfferedNoticeType = keyof typeof OFFERED_NOTICE_SUBJECTS;

export function offeredNoticeType(subject: string): OfferedNoticeType | null {
  const types = Object.keys(OFFERED_NOTICE_SUBJECTS) as OfferedNoticeType[];
  return types.find((type) => subject.includes(OFFERED_NOTICE_SUBJECTS[type])) ?? null;
}

export interface VPointPayNoticeFields {
  merchant: string | null;
  detail: string | null;
  amountYen: number | null;
  usedPoints: number | null;
  balanceYen: number | null;
}

const LABELS: Record<
  OfferedNoticeType,
  { detail: string; amount: string; balance: string; balanceHeading?: string }
> = {
  // Usage and charge notices state the balance under a heading of its own, with a
  // blank line before the value; a balance addition uses a labelled field instead.
  usage: {
    detail: "取引内容",
    amount: "利用金額",
    balance: "利用後の残高",
    balanceHeading: "＜ご利用後の残高＞",
  },
  charge: {
    detail: "取引内容",
    amount: "チャージ金額",
    balance: "チャージ後の残高",
    balanceHeading: "＜チャージ後の残高＞",
  },
  "balance-addition": {
    detail: "加算方法",
    amount: "加算額",
    balance: "加算後のプリペイド残高",
  },
};

/** What the decoded text of one notice states. */
export function readNotice(
  eventType: OfferedNoticeType,
  decodedText: string,
): VPointPayNoticeFields {
  const text = normalizeText(decodedText);
  const labels = LABELS[eventType];
  const lines = text.split("\n").map((line) => line.trim());
  return {
    merchant: field(text, "利用先"),
    detail: field(text, labels.detail),
    amountYen: numericField(lines, labels.amount, "yen"),
    usedPoints: numericField(lines, "内、利用Vポイント数", "points"),
    balanceYen: numericField(lines, labels.balance, "yen", labels.balanceHeading),
  };
}

export function canonicalMailbox(value: string): string | null {
  const canonical = value.trim().toLowerCase();
  return canonical.length > 0 && canonical.length <= 320 && /^[^\s@]+@[^\s@]+$/u.test(canonical)
    ? canonical
    : null;
}

function normalizeText(value: string): string {
  return value
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n")
    .replaceAll("：", ":")
    .replaceAll("Ｖ", "V")
    .replaceAll("　", " ");
}

function field(text: string, label: string): string | null {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const match = text.match(new RegExp(`(?:◇\\s*)?${escaped}\\s*:\\s*([^\\n]+)`, "u"));
  const value = match?.[1]?.trim();
  return value && value.length > 0 ? value : null;
}

// A field has one value. Count a duplicate even when one of its values is
// blank. A substring match can otherwise borrow the next labelled amount,
// or turn a decimal, bad grouping or a second number into a different value.
function numericField(
  lines: readonly string[],
  label: string,
  kind: "yen" | "points",
  heading?: string,
): number | null {
  let value: string | undefined;
  for (const [index, line] of lines.entries()) {
    if (line === heading) {
      if (value !== undefined) return null;
      value = lines.slice(index + 1).find((next) => next !== "") ?? "";
      continue;
    }
    const separator = line.indexOf(":");
    if (separator < 0) continue;
    const key = line.slice(0, separator).trim().replace(/^◇\s*/u, "");
    const fieldValue = line.slice(separator + 1).trim();
    if (kind === "points" && (key === `（${label}` || key === `(${label}`)) {
      if (value !== undefined) return null;
      const end = key.startsWith("（") ? "）" : ")";
      value = fieldValue.endsWith(end) ? fieldValue.slice(0, -1).trim() : "";
    } else if (key === label || key === `ご${label}`) {
      if (value !== undefined) return null;
      value = fieldValue;
    }
  }
  const match = value?.match(/^(-?(?:[0-9]+|[0-9]{1,3}(?:,[0-9]{3})+))\s*(円|ポイント)$/u);
  if (!match?.[1] || match[2] !== (kind === "points" ? "ポイント" : "円")) return null;
  const amount = Number(match[1].replaceAll(",", ""));
  return Number.isSafeInteger(amount) ? amount : null;
}
