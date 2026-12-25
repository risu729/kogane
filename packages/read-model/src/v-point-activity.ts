// The V Point activity history as the expiry rule reads it: which listed row
// is which movement of the terms, and what the list cannot show
// (docs/sources/v-point.md, "2026-12-24: what the displayed expiry follows").
import type { ActivityHistory, RewardActivity } from "../../domain/src/rewards.ts";
import type { TemporalValue } from "../../domain/src/time.ts";
import { ELIGIBLE_VPOINT_RUNS } from "./current-captures.ts";
import { visibleEvidence } from "./concepts.ts";
import { MEMO_MEMBERS_CTE, MEMO_VPOINT_RUNS_CTES } from "./snapshot-memo.ts";
import type { SnapshotSource } from "./sql.ts";

export const V_POINT_PROGRAM = "program:v-point";

/** Names this mapping; a changed mapping is a new window, so a new build. */
export const V_POINT_ACTIVITY_WINDOW = "window:v-point:my-page-history:v1";

/** The most history rows one capture reads; a longer list is refused, never cut. */
export const V_POINT_ACTIVITY_BOUND = 5_000;

export interface VPointActivitySqlRow {
  id: number;
  point_div: number | null;
  point_type: number | null;
  /** `YYYY-MM-DD`, or null when the provider gave none. */
  reflected_date: string | null;
  used_date: string | null;
}

/** The history rows of the V Point run whose buckets are current. */
export const currentVPointActivitySql = (source: SnapshotSource = "inline"): string =>
  `WITH ${source === "memo" ? `${MEMO_MEMBERS_CTE}, ${MEMO_VPOINT_RUNS_CTES}` : ELIGIBLE_VPOINT_RUNS}
SELECT t.id,
  json_extract(t.extra_json,'$._kogane.pointDivision') AS point_div,
  json_extract(t.extra_json,'$._kogane.pointType') AS point_type,
  json_extract(t.extra_json,'$._kogane.reflectedDate') AS reflected_date,
  json_extract(t.extra_json,'$._kogane.usedDate') AS used_date
FROM current_vpoint_runs chosen
CROSS JOIN ${visibleEvidence.fetchArtifacts} fa ON fa.fetch_run_id = chosen.fetch_run_id
CROSS JOIN published_parse_runs published ON published.fetch_artifact_id = fa.id
CROSS JOIN transaction_observations t ON t.parse_run_id = published.parse_run_id
WHERE fa.source_id = 'v-point' AND published.parser_name = 'v-point-history-page'
ORDER BY t.id
LIMIT ${V_POINT_ACTIVITY_BOUND + 1}`;

/** `point_type` of My Page's history: 1 is ストア限定, 2 is 期間限定, 0 has no label. */
const EARN: Readonly<Record<number, string>> = {
  0: "earn",
  1: "store-limited-earn",
  2: "fixed-expiry-earn",
};
const REDEEM: Readonly<Record<number, string>> = {
  0: "redeem",
  1: "store-limited-redeem",
  2: "fixed-expiry-redeem",
};

/**
 * The movement a row lists. `point_div` 1 is 貯める and 2 is 使う in the
 * provider's own page. An expiry, a correction, a cancellation or an unknown
 * number keeps its numbers as its kind, which no policy names.
 */
export function vPointActivityKind(division: number | null, type: number | null): string {
  const named = division === 1 ? EARN : division === 2 ? REDEEM : {};
  return (
    (type === null ? undefined : named[type]) ??
    `unclassified:${division ?? "none"}-${type ?? "none"}`
  );
}

const tokyoDate = (value: string | null): TemporalValue =>
  value === null
    ? { kind: "unknown", reasonCode: "provider_date_absent" }
    : { kind: "local-date", value, zone: "Asia/Tokyo", basis: "provider" };

/**
 * The listed history. It is never complete: the provider also extends the
 * expiry on days for which it lists no movement at all, so the newest listed
 * row need not be the newest activity, and no date is computed from it.
 */
export function vPointActivityHistory(rows: readonly VPointActivitySqlRow[]): ActivityHistory {
  const activities: RewardActivity[] = rows.map((row) => ({
    activityRef: `transaction:${row.id}`,
    kind: vPointActivityKind(row.point_div, row.point_type),
    postedDate: tokyoDate(row.reflected_date),
    usedDate: row.used_date === null ? null : tokyoDate(row.used_date),
  }));
  const oldest = rows
    .map((row) => row.reflected_date)
    .filter((date): date is string => date !== null)
    .sort()[0];
  return {
    windowRef: V_POINT_ACTIVITY_WINDOW,
    completeness: "unknown",
    earliestObserved: oldest === undefined ? null : tokyoDate(oldest),
    activities,
  };
}
