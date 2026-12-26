import { oldestRecentMonth } from "../../../packages/collection/src/read-range";
import {
  readWesterHistoryMonth,
  WESTER_HISTORY_MAX_BYTES,
} from "../../../packages/domain/src/wester-history";

/** The page offers the current month and the 12 before it. */
const OFFERED_MONTHS = 13;
/** A row can appear late, so a scheduled run reads recent months again. */
const RECENT_MONTHS = 3;

/** The months in Japan a run asks for, as `YYYY-MM`, the current one first. */
export function requestedMonths(startedAt: string, everyMonth: boolean): string[] {
  const now = new Date(startedAt);
  return Array.from({ length: everyMonth ? OFFERED_MONTHS : RECENT_MONTHS }, (_, back) =>
    oldestRecentMonth(now, back + 1),
  );
}

export const historyUnit = (month: string) => "points-history:" + month;
export const historyArtifact = (month: string) => "points-history/" + month + ".json";

/** Serializes one month in a fixed key order, or throws. */
export function captureMonth(month: string, rows: unknown): string {
  const value = { heading: "WESTERポイント履歴", month, rows };
  readWesterHistoryMonth(value);
  const body = JSON.stringify(value);
  if (new TextEncoder().encode(body).length > WESTER_HISTORY_MAX_BYTES)
    throw new Error("wester_history_unsupported");
  return body;
}
