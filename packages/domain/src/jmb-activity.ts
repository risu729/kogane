// One month of the activity table on the JMB mileage detail page
// (docs/sources/jal.md). The member number is not part of it.
import { hasExactKeys, isRecord } from "./guards.ts";
import { parseLocalDate } from "./time.ts";
import { DECIMAL_DIGIT_LIMIT } from "./values.ts";

/** Room for a month of rows, in UTF-8. */
export const JMB_ACTIVITY_MAX_BYTES = 256 * 1024;

function requireShape(condition: unknown): asserts condition {
  if (!condition) throw new Error("jmb_activity_unsupported");
}

/** A count as the table shows it, such as `1,200` or `-300`. */
export function jmbMileCount(text: string | undefined): bigint {
  requireShape(text !== undefined && /^(?:0|-?[1-9]\d{0,2}(?:,\d{3})*)$/u.test(text));
  const digits = text.replaceAll(",", "");
  requireShape(digits.length <= DECIMAL_DIGIT_LIMIT);
  return BigInt(digits);
}

/** A flight row shows the flight, route, a mark and the class where any other
 * row has one text. */
const WIDTHS = { other: 8, flight: 11 };

function activityRow(cells: unknown, month: string, before: bigint) {
  requireShape(
    Array.isArray(cells) &&
      (cells.length === WIDTHS.other || cells.length === WIDTHS.flight) &&
      cells.every((cell): cell is string => typeof cell === "string" && cell.length <= 200),
  );
  const day = /^(\d{2})\/(\d{2})\/(\d{2})$/u.exec(cells[0]!)?.slice(1);
  requireShape(day);
  const date = "20" + day.join("-");
  requireShape(date.startsWith(month + "-") && parseLocalDate(date) !== null);
  const [miles, bonus, total, balance, flyOnPoints, flights] = cells
    .slice(-6)
    .map((cell) => jmbMileCount(cell)) as [bigint, bigint, bigint, bigint, bigint, bigint];
  // A row that was lost or read from another column breaks one of these.
  requireShape(miles + bonus === total && before + total === balance);
  const text = cells.slice(1, -6);
  const description = text.length === 1 ? text[0]! : text[0] + " " + text[1];
  requireShape(description.trim() !== "" && !text.slice(0, 2).includes(""));
  return {
    date,
    description,
    flight:
      text.length === 1
        ? null
        : { number: text[0]!, route: text[1]!, mark: text[2]!, cabin: text[3]! },
    miles: String(miles),
    bonus: String(bonus),
    total: String(total),
    balance: String(balance),
    flyOnPoints: String(flyOnPoints),
    flights: String(flights),
  };
}

/** The rows of one month in the page's order, from the valid miles before its
 * first row to those after its last. */
export function readJmbActivityMonth(value: unknown) {
  requireShape(
    isRecord(value) &&
      hasExactKeys(value, ["page", "title", "month", "opening", "rows"]) &&
      value.page === "https://www121.jal.co.jp/JmbWeb/JR/CnfMlg_ja.do" &&
      value.title === "JALマイレージバンク - マイル詳細" &&
      typeof value.month === "string" &&
      /^20\d{2}-(?:0[1-9]|1[0-2])$/u.test(value.month) &&
      typeof value.opening === "string" &&
      Array.isArray(value.rows),
  );
  const { month } = value;
  const opening = jmbMileCount(value.opening);
  requireShape(opening >= 0n);
  let running = opening;
  let last = "";
  const rows = Array.from(value.rows, (cells) => {
    const row = activityRow(cells, month, running);
    requireShape(row.date >= last);
    last = row.date;
    running = BigInt(row.balance);
    return row;
  });
  return { month, opening: String(opening), closing: String(running), rows };
}
