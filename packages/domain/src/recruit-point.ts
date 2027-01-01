// The closed projection of the desktop Recruit Point balance inquiry. Apply
// this check both before storing rendered cells and when parsing the artifact.
import { hasExactKeys, isRecord } from "./guards.ts";
import { parseLocalDate } from "./time.ts";
import { DECIMAL_DIGIT_LIMIT } from "./values.ts";

export const RECRUIT_LIMITED_SITES = [
  { label: "じゃらんnet", key: "jalan" },
  { label: "ホットペッパー グルメ", key: "hot-pepper-gourmet" },
  { label: "HOT PEPPER Beauty", key: "hot-pepper-beauty" },
  { label: "Oisix", key: "oisix" },
  { label: "じゃらんゴルフ", key: "jalan-golf" },
] as const;

const headers = ["サイト名", "期間限定ポイント", "最短の有効期限", "合計ポイント", ""];

function requireShape(condition: unknown): asserts condition {
  if (!condition) throw new Error("recruit_point_balance_unsupported");
}

function quantity(value: unknown): string {
  requireShape(
    typeof value === "string" &&
      value.length <= DECIMAL_DIGIT_LIMIT * 2 &&
      /^(?:0|[1-9]\d*|[1-9]\d{0,2}(?:,\d{3})+)$/u.test(value),
  );
  const digits = value.replaceAll(",", "");
  requireShape(digits.length <= DECIMAL_DIGIT_LIMIT);
  return digits;
}

// A site row shows a month below 10 with one digit.
function expiry(value: unknown): string {
  const parts = typeof value === "string" && /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/u.exec(value);
  requireShape(parts);
  const date = [parts[1], parts[2]!.padStart(2, "0"), parts[3]!.padStart(2, "0")].join("-");
  requireShape(parseLocalDate(date) !== null);
  return date;
}

function subtotal(value: unknown, label: string): bigint {
  requireShape(
    isRecord(value) && hasExactKeys(value, ["label", "points"]) && value.label === label,
  );
  return BigInt(quantity(value.points));
}

export function readRecruitPointBalances(value: unknown) {
  requireShape(
    isRecord(value) &&
      hasExactKeys(value, ["total", "common", "limited", "headers", "sites"]) &&
      Array.isArray(value.headers) &&
      value.headers.length === headers.length &&
      Array.isArray(value.sites) &&
      value.sites.length === RECRUIT_LIMITED_SITES.length,
  );
  const columns = value.headers;
  requireShape(headers.every((label, index) => columns[index] === label));
  const common = value.common;
  requireShape(
    isRecord(common) &&
      hasExactKeys(common, ["label", "points", "expiry"]) &&
      common.label === "リクルートポイント" &&
      typeof common.expiry === "string",
  );
  const points = quantity(common.points);
  const displayedExpiry = expiry(/^（(\d{4}\/\d{1,2}\/\d{1,2})まで）$/u.exec(common.expiry)?.[1]);
  const total = subtotal(value.total, "ポイント合計");
  const limited = subtotal(value.limited, "期間限定ポイント合計");
  requireShape(total === BigInt(points) + limited);

  const seen = new Set<string>();
  let sum = 0n;
  const sites = Array.from(value.sites, (row: unknown) => {
    requireShape(
      isRecord(row) && hasExactKeys(row, ["site", "points", "earliestExpiry", "noPoint"]),
    );
    const site = RECRUIT_LIMITED_SITES.find((item) => item.label === row.site);
    requireShape(site && !seen.has(site.key));
    seen.add(site.key);
    const amount = quantity(row.points);
    const zero = amount === "0";
    requireShape(row.noPoint === zero && (!zero || row.earliestExpiry === ""));
    sum += BigInt(amount);
    return {
      site: site.key,
      points: amount,
      earliestExpiry: zero ? null : expiry(row.earliestExpiry),
    };
  });
  // An extra campaign or a changed interpretation of a total needs evidence.
  // Do not invent an anonymous bucket to make the arithmetic balance.
  requireShape(sum === limited);
  return { common: { points, displayedExpiry }, sites };
}
