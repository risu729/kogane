// One month of the WESTER point history (docs/sources/wester.md). The page gives
// a row no id and the month no count or closing balance.
import { hasExactKeys, isRecord } from "./guards.ts";
import { parseLocalDate } from "./time.ts";
import { DECIMAL_DIGIT_LIMIT } from "./values.ts";

/** Room for the 100 rows one page shows at most, in UTF-8. */
export const WESTER_HISTORY_MAX_BYTES = 256 * 1024;
const MAX_ROWS = 100;

function requireShape(condition: unknown): asserts condition {
  if (!condition) throw new Error("wester_history_unsupported");
}

/** `300 P` is an increase and `-300 P` a decrease. A zero was never seen. */
function signedPoints(text: string): string {
  const [, sign, digits] = /^(-?)([1-9]\d*|[1-9]\d{0,2}(?:,\d{3})+) P$/u.exec(text) ?? [];
  const plain = digits?.replaceAll(",", "");
  requireShape(plain && plain.length <= DECIMAL_DIGIT_LIMIT);
  return sign + plain;
}

function historyRow(cells: unknown, month: string) {
  requireShape(
    Array.isArray(cells) &&
      cells.length === 5 &&
      cells.every((cell): cell is string => typeof cell === "string" && cell.length <= 200),
  );
  const [day, place, content, points, note] = cells as [string, string, string, string, string];
  requireShape(/^\d{4}\/\d{2}\/\d{2}$/u.test(day) && place && content);
  const date = day.replaceAll("/", "-");
  requireShape(date.startsWith(month + "-") && parseLocalDate(date) !== null);
  return { date, place, content, points: signedPoints(points), note };
}

/** The rows of one month in the page's order, the newest first. */
export function readWesterHistoryMonth(value: unknown) {
  requireShape(
    isRecord(value) &&
      hasExactKeys(value, ["heading", "month", "rows"]) &&
      value.heading === "WESTERポイント履歴" &&
      typeof value.month === "string" &&
      /^20\d{2}-(?:0[1-9]|1[0-2])$/u.test(value.month) &&
      Array.isArray(value.rows) &&
      value.rows.length <= MAX_ROWS,
  );
  const { month } = value;
  const rows = Array.from(value.rows, (cells) => historyRow(cells, month));
  requireShape(rows.every((row, index) => index === 0 || row.date <= rows[index - 1]!.date));
  return { month, rows };
}
