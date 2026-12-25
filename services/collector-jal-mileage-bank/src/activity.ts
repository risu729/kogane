import {
  JMB_ACTIVITY_MAX_BYTES,
  jmbMileCount,
  readJmbActivityMonth,
} from "../../../packages/domain/src/jmb-activity";
import { parseLocalDate } from "../../../packages/domain/src/time";

/** The page opens with the current month and the three before it, and shows the
 * 12 before the current one on request. */
const OFFERED_MONTHS = 13;
/** Miles can be credited late, so a scheduled run reads recent months again. */
const RECENT_MONTHS = 3;

/** The months in Japan a run asks for, the current one first. */
export function requestedMonths(startedAt: string, everyMonth: boolean): string[] {
  const time = Date.parse(startedAt);
  if (!Number.isFinite(time)) throw new Error("invalid-jmb-start");
  const japan = new Date(time + 9 * 60 * 60 * 1000);
  return Array.from({ length: everyMonth ? OFFERED_MONTHS : RECENT_MONTHS }, (_, back) =>
    new Date(Date.UTC(japan.getUTCFullYear(), japan.getUTCMonth() - back, 1))
      .toISOString()
      .slice(0, 7),
  );
}

export const activityUnit = (month: string) => "miles-activity:" + month;
export const activityArtifact = (month: string) => "miles-activity/" + month + ".json";

function assertActivity(condition: unknown): asserts condition {
  if (!condition) throw new Error("activity-unsupported");
}

const HEADINGS = "日付,内容,マイル,ボーナスマイル,合計マイル＋,有効マイル,FLYON,ポイント,回数";

/** Serializes one month in a fixed key order, or throws. */
export function captureMonth(value: unknown): string {
  readJmbActivityMonth(value);
  const { page, title, month, opening, rows } = value as Record<string, unknown>;
  const body = JSON.stringify({ page, title, month, opening, rows });
  assertActivity(new TextEncoder().encode(body).length <= JMB_ACTIVITY_MAX_BYTES);
  return body;
}

/**
 * Splits the whole table into the months it covers completely. The table is
 * refused unless it runs without a gap from its opening row to the balance the
 * page shows, because a lost row would look like a month without it.
 */
export function splitActivity(value: unknown): Map<string, string> {
  const { page, title, headings, balance, rows } = (value ?? {}) as {
    page: string;
    title: string;
    headings: string[];
    balance: string[];
    rows: string[][];
  };
  assertActivity(
    [headings, balance, rows].every(Array.isArray) &&
      headings.join() === HEADINGS &&
      rows.every(Array.isArray),
  );
  const [first, ...entries] = rows;
  const before = /^～(\d{4})年(\d{2})月(\d{2})日まで$/u.exec(first?.[1] ?? "")?.slice(1);
  const today = /^（(\d{4})年(\d{2})月\d{2}日現在）$/u.exec(balance[0] ?? "")?.slice(1);
  assertActivity(first?.length === 8 && !first[0] && before && today);
  assertActivity(parseLocalDate(before.join("-")) !== null);
  const [year, month, day] = before.map(Number) as [number, number, number];
  const start = new Date(Date.UTC(year, month - 1, day + 1));
  // Observed: the table starts with a month. A cut month would lose its first rows.
  assertActivity(start.getUTCDate() === 1);
  const months = new Map<string, string>();
  let opening = first[5]!;
  let read = 0;
  for (;;) {
    const name = start.toISOString().slice(0, 7);
    if (name > today.join("-")) break;
    const prefix = name.slice(2).replace("-", "/") + "/";
    const own = entries.filter(([date]) => date?.startsWith(prefix));
    months.set(name, captureMonth({ page, title, month: name, opening, rows: own }));
    read += own.length;
    opening = own.at(-1)?.at(-3) ?? opening;
    start.setUTCMonth(start.getUTCMonth() + 1);
  }
  assertActivity(
    read === entries.length &&
      jmbMileCount(opening) === jmbMileCount(balance[1]?.replace(/マイル$/u, "")),
  );
  return months;
}
