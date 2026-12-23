// Narrow projections of rendered member fields. Both the collector boundary
// and the parser can check these shapes without retaining surrounding pages.
import { hasExactKeys, isRecord } from "./guards.ts";
import { parseLocalDate } from "./time.ts";
import { DECIMAL_DIGIT_LIMIT } from "./values.ts";

function requireShape(condition: unknown): asserts condition {
  if (!condition) throw new Error("d_point_shape_unsupported");
}

function points(value: unknown): string {
  requireShape(
    typeof value === "string" && /^(?:0|[1-9]\d*|[1-9]\d{0,2}(?:,\d{3})+)$/u.test(value),
  );
  const digits = value.replaceAll(",", "");
  requireShape(digits.length <= DECIMAL_DIGIT_LIMIT);
  return digits;
}

function balanceField(value: unknown, label: string) {
  requireShape(
    isRecord(value) &&
      hasExactKeys(value, ["label", "amount", "unit"]) &&
      value.label === label &&
      value.unit === "P",
  );
  return points(value.amount);
}

function signed(value: unknown, sign: "+" | "-"): string {
  requireShape(typeof value === "string" && value.startsWith(sign));
  const absolute = points(value.slice(1));
  requireShape(absolute !== "0" && (sign === "+" || absolute.length < DECIMAL_DIGIT_LIMIT));
  return sign === "+" ? absolute : "-" + absolute;
}

function date(value: unknown): string {
  requireShape(typeof value === "string" && /^\d{4}\/\d{2}\/\d{2}$/u.test(value));
  const day = value.replaceAll("/", "-");
  requireShape(parseLocalDate(day) !== null);
  return day;
}

function expiryEntry(value: unknown) {
  requireShape(
    isRecord(value) &&
      hasExactKeys(value, ["through", "amount", "unit"]) &&
      typeof value.through === "string" &&
      value.through.endsWith("まで") &&
      value.unit === "P",
  );
  return { through: date(value.through.slice(0, -2)), signedPoints: signed(value.amount, "-") };
}

export function readDPointBalance(value: unknown) {
  requireShape(isRecord(value) && hasExactKeys(value, ["total", "limited", "oneYearExpiry"]));
  const total = balanceField(value.total, "ポイント合計");
  const limited = balanceField(value.limited, "うち期間・用途限定");
  requireShape(BigInt(limited) <= BigInt(total));
  // A missing inquiry never means zero. No empty layout was observed.
  // The documented caps are 48 regular entries and 99 limited entries.
  const preview = value.oneYearExpiry;
  requireShape(
    preview === null || (Array.isArray(preview) && preview.length > 0 && preview.length <= 147),
  );
  return {
    total,
    limited,
    regularRemainder: String(BigInt(total) - BigInt(limited)),
    oneYearExpiry: preview === null ? null : Array.from(preview, expiryEntry),
  };
}

function detail(value: unknown, label: string) {
  if (value === null) return null;
  requireShape(typeof value === "string" && value.startsWith(label));
  return date(value.slice(label.length));
}

function activity(value: unknown, month: string) {
  requireShape(
    isRecord(value) &&
      hasExactKeys(value, [
        "reflectedDate",
        "reflectedLabel",
        "description",
        "amount",
        "unit",
        "action",
        "actionClass",
        "usedDate",
        "expirationDate",
        "icons",
      ]),
  );
  const reflectedDate = date(value.reflectedDate);
  requireShape(
    reflectedDate.slice(0, 7) === month &&
      value.reflectedLabel === "(反映日)" &&
      value.unit === "P" &&
      typeof value.description === "string" &&
      value.description.trim().length > 0 &&
      value.description.length <= 1024 &&
      Array.isArray(value.icons),
  );
  const award = value.actionClass === "point_get" && value.action === "獲得";
  const use = value.actionClass === "point_use" && value.action === "利用";
  requireShape(award || use);
  const limited = value.icons.length === 1 && value.icons[0] === "期間・用途限定";
  requireShape(limited || value.icons.length === 0);
  const usedDate = detail(value.usedDate, "利用日：");
  const expiresOn = detail(value.expirationDate, "有効期限：");
  // The marker and the usage date appear independently of each other, so a
  // row without one is reported as it is. An expiry was seen only on a marked
  // award. No marker is not evidence that points were regular, and an award
  // is no remaining lot.
  requireShape(expiresOn === null || (award && limited));
  return {
    reflectedDate,
    description: value.description,
    signedPoints: signed(value.amount, award ? "+" : "-"),
    status: award ? "reported-award" : "reported-use",
    usedDate,
    expiresOn,
    category: limited ? "limited" : "unclassified",
  };
}

export function readDPointHistory(value: unknown, month: string) {
  requireShape(
    isRecord(value) &&
      hasExactKeys(value, ["monthValue", "monthLabel", "filter", "rows", "emptyMessage"]) &&
      /^\d{4}-\d{2}$/u.test(month) &&
      parseLocalDate(month + "-01") !== null &&
      value.monthValue === month.replace("-", "") &&
      value.monthLabel === month.replace("-", "年") + "月分" &&
      value.filter === "すべて" &&
      Array.isArray(value.rows),
  );
  const rows = value.rows;
  requireShape(
    rows.length === 0
      ? value.emptyMessage === "表示可能な履歴情報がありません。"
      : value.emptyMessage === null,
  );
  return Array.from(rows, (row) => activity(row, month));
}
