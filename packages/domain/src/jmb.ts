// The JMB mileage detail page (docs/sources/jal.md). The member number, the
// activity rows and the lifetime figures beside the balance are never read.
import { hasExactKeys, isRecord } from "./guards.ts";
import { parseLocalDate } from "./time.ts";
import { DECIMAL_DIGIT_LIMIT } from "./values.ts";

function requireShape(condition: unknown): asserts condition {
  if (!condition) throw new Error("jmb_mileage_unsupported");
}

/** What the page says while no mile has an expiry date, in its own half-width
 * katakana. */
const NO_EXPIRY = "積算されたﾏｲﾙの有効期限はございません。";

const isTextList = (value: unknown, limit: number): value is string[] =>
  Array.isArray(value) &&
  value.length <= limit &&
  value.every((entry) => typeof entry === "string" && entry.length <= 200);

function localDate(text: string, separator: RegExp): string {
  const parts = separator.exec(text)?.slice(1);
  requireShape(parts);
  const date = parts.join("-");
  requireShape(!date.startsWith("0000") && parseLocalDate(date) !== null);
  return date;
}

/**
 * The balance needs its label, day and amount. The expiry part is kept as the
 * page shows it: only the one observed state, the sentence with every bucket
 * at zero, is read as `none-displayed`. No dated mile was ever seen, so any
 * other content is `unread` and never becomes an expiry.
 */
export function readJmbMileageBalance(value: unknown) {
  requireShape(
    isRecord(value) &&
      hasExactKeys(value, ["page", "title", "balance", "expiry"]) &&
      value.page === "https://www121.jal.co.jp/JmbWeb/JR/CnfMlg_ja.do" &&
      value.title === "JALマイレージバンク - マイル詳細",
  );
  const { balance, expiry } = value;
  requireShape(
    isTextList(balance, 3) && balance.length === 3 && balance[0] === "現在の有効マイル残高",
  );
  const asOf = localDate(balance[1]!, /^（(\d{4})年(\d{2})月(\d{2})日現在）$/u);
  const displayed = balance[2]!;
  const text = /^([1-9]\d*|[1-9]\d{0,2}(?:,\d{3})+)マイル$/u.exec(displayed)?.[1];
  requireShape(text);
  const amount = text.replaceAll(",", "");
  requireShape(amount.length <= DECIMAL_DIGIT_LIMIT);

  requireShape(
    isRecord(expiry) &&
      hasExactKeys(expiry, ["lines", "buckets"]) &&
      isTextList(expiry.lines, 100) &&
      Array.isArray(expiry.buckets) &&
      expiry.buckets.length <= 100,
  );
  let zeros = 0;
  for (const bucket of expiry.buckets as unknown[]) {
    requireShape(isTextList(bucket, 2) && bucket.length === 2);
    localDate(bucket[0]!, /^(\d{4})\/(\d{2})\/(\d{2})$/u);
    if (bucket[1] === "0") zeros += 1;
  }
  const none =
    expiry.lines.length === 1 &&
    expiry.lines[0] === NO_EXPIRY &&
    expiry.buckets.length > 0 &&
    zeros === expiry.buckets.length;
  return {
    amount,
    displayed,
    asOf,
    expiryDisplay: none ? ("none-displayed" as const) : ("unread" as const),
  };
}
