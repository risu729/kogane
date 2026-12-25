/** One inquiry of a run: the usage history, the point balance, or one month of
 * the point history. */
export type Target =
  | { dataset: "usage-history" }
  | { dataset: "points-balance" }
  | { dataset: "points-history"; month: string };

/** The history page offers this many months, the current one first. */
const OFFERED_MONTHS = 12;
/** Points can take time to appear, so a scheduled run reads recent months again. */
const RECENT_MONTHS = 3;

/** The month in Japan at `startedAt`, `back` months ago. */
function monthOf(startedAt: string, back: number): string {
  const time = Date.parse(startedAt);
  if (!Number.isFinite(time)) throw new Error("invalid-smart-ex-start");
  const japan = new Date(time + 9 * 60 * 60 * 1000);
  return new Date(Date.UTC(japan.getUTCFullYear(), japan.getUTCMonth() - back, 1))
    .toISOString()
    .slice(0, 7);
}

/** What a run asks for, in reading order. The usage history comes first,
 * because opening the point pages ends the session it needs. */
export function requestedTargets(startedAt: string, everyMonth: boolean): Target[] {
  return [
    { dataset: "usage-history" },
    { dataset: "points-balance" },
    ...Array.from({ length: everyMonth ? OFFERED_MONTHS : RECENT_MONTHS }, (_, back) => ({
      dataset: "points-history" as const,
      month: monthOf(startedAt, back),
    })),
  ];
}

export function unitKey(target: Target): string {
  return target.dataset === "points-history" ? target.dataset + ":" + target.month : target.dataset;
}

export function artifactKey(target: Target): string {
  return (
    (target.dataset === "points-history" ? target.dataset + "/" + target.month : target.dataset) +
    ".json"
  );
}
