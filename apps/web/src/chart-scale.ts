// The geometry of a line chart: where a date and an amount are drawn. A Number
// is used for a position on the screen only. The amounts a reader sees, the
// axis included, are exact decimal text (money.ts).
import { normalizeDecimal, type ExactDecimal } from "../../../packages/domain/src/values.ts";

export interface ChartPoint {
  /** `YYYY-MM-DD`. */
  date: string;
  /** Exact decimal text. */
  value: string;
}

const DAY_MS = 86_400_000;
export const dayOf = (date: string): number => Date.parse(`${date}T00:00:00Z`) / DAY_MS;

/**
 * About `count` round amounts from at or below `low` to at or above `high`,
 * zero always among them, so a gain is told from a loss.
 */
export function amountTicks(low: number, high: number, count = 4): ExactDecimal[] {
  const from = Math.min(low, 0);
  const to = Math.max(high, 0);
  const span = to - from || 1;
  let exponent = Math.floor(Math.log10(span / count));
  let digit = 1;
  for (const next of [1, 2, 5, 10]) {
    digit = next;
    if (next * 10 ** exponent * count >= span) break;
  }
  if (digit === 10) {
    digit = 1;
    exponent += 1;
  }
  const step = digit * 10 ** exponent;
  const ticks: ExactDecimal[] = [];
  // A ratio within rounding error of a whole step is that step.
  for (let n = Math.floor(from / step + 1e-9); n <= Math.ceil(to / step - 1e-9); n += 1)
    ticks.push(
      exponent >= 0
        ? normalizeDecimal(BigInt(n * digit) * 10n ** BigInt(exponent), 0)
        : normalizeDecimal(BigInt(n * digit), -exponent),
    );
  return ticks;
}

/** The first days of months inside the range, thinned to at most `most`. */
export function monthTicks(first: string, last: string, most: number): string[] {
  const months: string[] = [];
  let year = Number(first.slice(0, 4));
  let month = Number(first.slice(5, 7));
  for (;;) {
    const day = `${year}-${String(month).padStart(2, "0")}-01`;
    if (day > last) break;
    if (day >= first) months.push(day);
    month += 1;
    if (month === 13) {
      month = 1;
      year += 1;
    }
  }
  const every =
    [1, 2, 3, 6, 12, 24, 60, 120].find((step) => months.length / step <= Math.max(most, 1)) ?? 240;
  // Counted from January, so a thinned axis keeps the same months as it grows.
  return months.filter(
    (day) => (Number(day.slice(0, 4)) * 12 + Number(day.slice(5, 7)) - 1) % every === 0,
  );
}

/** The index of the date nearest to `day` among ascending `days`. */
export function nearest(days: readonly number[], day: number): number {
  let best = 0;
  for (const [index, at] of days.entries())
    if (Math.abs(at - day) < Math.abs(days[best]! - day)) best = index;
  return best;
}
