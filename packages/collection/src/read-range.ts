// How far back one collection reads (ADR 0158): the recent months every day,
// everything on two days a month and on request.

export type ReadRange = "recent" | "all";

/** The days of a Tokyo month on which a scheduled run reads everything. */
const FULL_DAYS = [1, 15];

/** `due` is when the run was scheduled, so a run that starts late keeps its range. */
export function readRange(due: Date, requested: boolean): ReadRange {
  return requested || FULL_DAYS.includes(tokyoDate(due).day) ? "all" : "recent";
}

/** The oldest month, `YYYY-MM`, that `months` months reach back to, this one included. */
export function oldestRecentMonth(now: Date, months: number): string {
  const { year, month } = tokyoDate(now);
  return new Date(Date.UTC(year, month - months, 1)).toISOString().slice(0, 7);
}

function tokyoDate(now: Date): { year: number; month: number; day: number } {
  // Tokyo keeps UTC+9 all year.
  const date = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}
