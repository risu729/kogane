// The balance of the JMB mileage detail page (docs/sources/jal.md). The member
// number and the lifetime figures are never read; `jmb-activity.ts` has the rows.
import { hasExactKeys, isRecord } from "./guards.ts";
import { parseLocalDate } from "./time.ts";
import { DECIMAL_DIGIT_LIMIT } from "./values.ts";

function requireShape(condition: unknown): asserts condition {
  if (!condition) throw new Error("jmb_mileage_unsupported");
}

/** What the page says while no mile has an expiry date, in its own half-width
 * katakana. */
const NO_EXPIRY = "積算されたﾏｲﾙの有効期限はございません。";

/** Room for the longest text the limits below accept, in UTF-8. */
export const JMB_MILEAGE_MAX_BYTES = 64 * 1024;

const isTextList = (value: unknown, limit: number): value is string[] =>
  Array.isArray(value) &&
  value.length <= limit &&
  value.every((entry) => typeof entry === "string" && entry.length <= 200);

function localDate(text: string, pattern: RegExp): string | null {
  const date = pattern.exec(text)?.slice(1).join("-");
  return date && !date.startsWith("0000") && parseLocalDate(date) !== null ? date : null;
}

/**
 * The balance needs its label, day and amount. The expiry part is kept as the
 * page shows it: only the one observed state, the sentence with every dated
 * bucket at zero, is read as `none-displayed`. No dated mile was ever seen, so
 * any other text, or none, is `unread`: it never becomes an expiry and never
 * costs the balance.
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
  requireShape(asOf);
  const displayed = balance[2]!;
  const text = /^([1-9]\d*|[1-9]\d{0,2}(?:,\d{3})+)マイル$/u.exec(displayed)?.[1];
  requireShape(text);
  const amount = text.replaceAll(",", "");
  requireShape(amount.length <= DECIMAL_DIGIT_LIMIT);

  requireShape(
    isRecord(expiry) &&
      hasExactKeys(expiry, ["lines", "buckets"]) &&
      isTextList(expiry.lines, 60) &&
      Array.isArray(expiry.buckets) &&
      expiry.buckets.length <= 60 &&
      expiry.buckets.every(
        (bucket) =>
          isTextList(bucket, 2) && bucket.length === 2 && bucket.every((text) => text.length <= 20),
      ),
  );
  const buckets = expiry.buckets as string[][];
  const none =
    expiry.lines.length === 1 &&
    expiry.lines[0] === NO_EXPIRY &&
    buckets.length > 0 &&
    buckets.every(
      ([day, amount]) => amount === "0" && localDate(day!, /^(\d{4})\/(\d{2})\/(\d{2})$/u) !== null,
    );
  return {
    amount,
    displayed,
    asOf,
    expiryDisplay: none ? ("none-displayed" as const) : ("unread" as const),
  };
}
