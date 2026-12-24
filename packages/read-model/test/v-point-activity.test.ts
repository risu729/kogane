import { describe, expect, test } from "bun:test";
import {
  estimateExpiry,
  type ActivityHistory,
  type ExpiryRule,
  type RewardHolding,
} from "../../domain/src/rewards.ts";
import { QUALIFYING_ACTIVITY_POLICIES } from "../src/rewards.ts";
import {
  vPointActivityHistory,
  vPointActivityKind,
  type VPointActivitySqlRow,
} from "../src/v-point-activity.ts";

const listed = (
  id: number,
  division: number | null,
  type: number | null,
  reflected: string | null,
  used = reflected,
): VPointActivitySqlRow => ({
  id,
  point_div: division,
  point_type: type,
  reflected_date: reflected,
  used_date: used,
});
const POLICY = QUALIFYING_ACTIVITY_POLICIES["policy:v-point:qualifying-activity:v1"]!;
const RULE: ExpiryRule = {
  ruleId: "rule:v-point:regular-inactivity",
  version: "v1",
  family: "inactivity",
  programId: "program:v-point",
  applicability: { bucketKinds: ["regular"], tiers: null, validPeriod: null },
  qualifyingActivity: POLICY,
  deadlineCalendar: { zone: "Asia/Tokyo", dayBoundary: "end-of-day", zoneBasis: "assumed" },
  priorityPolicyRef: null,
  evidenceRefs: ["docs/sources/v-point.md#4.1"],
  verification: "verified",
};
const holding: RewardHolding = {
  programId: "program:v-point",
  holdingRef: "program:v-point:member",
  unitRef: "points:v-point",
  buckets: [
    {
      bucketRef: "program:v-point:common",
      programId: "program:v-point",
      holdingRef: "program:v-point:member",
      kind: "regular",
      restrictionRefs: [],
      quantity: {
        unitRef: "points:v-point",
        value: {
          status: "exact",
          value: { coefficient: "12", scale: 0 },
          normalizationVersion: "decimal-v1",
        },
      },
      observedExpiry: null,
      observedAt: {
        kind: "instant",
        value: "2026-09-01T00:00:00Z",
        zone: "UTC",
        basis: "collector",
      },
      sourceFactRefs: ["balance:1"],
    },
  ],
};
const computed = (history: ActivityHistory) =>
  estimateExpiry(
    RULE,
    holding,
    history,
    [],
    { kind: "local-date", value: "2026-09-01", zone: "Asia/Tokyo", basis: "derived" },
    "context:synthetic",
  ).expiringBuckets[0]!.expiryBasis.computed;

describe("the V Point history as the expiry rule reads it", () => {
  test("names the movements the terms name and leaves every other number unnamed", () => {
    const kinds = (type: number) => [1, 2].map((division) => vPointActivityKind(division, type));
    expect(kinds(0)).toEqual(["earn", "redeem"]);
    expect(kinds(1)).toEqual(["store-limited-earn", "store-limited-redeem"]);
    expect(kinds(2)).toEqual(["fixed-expiry-earn", "fixed-expiry-redeem"]);
    for (const [division, type] of [
      [3, 0],
      [4, 0],
      [5, 0],
      [6, 0],
      [0, 0],
      [1, 3],
      [null, 0],
      [1, null],
    ] as const) {
      const kind = vPointActivityKind(division, type);
      expect(kind).toStartWith("unclassified:");
      expect(POLICY.kinds).not.toContain(kind);
    }
  });

  test("anchors on the newest movement of the terms and computes no date from an incomplete list", () => {
    const answer = computed(
      vPointActivityHistory([
        listed(1, 1, 0, "2026-07-01"),
        listed(2, 2, 0, "2026-08-10"),
        listed(3, 1, 1, "2026-08-20"),
        listed(4, 5, 0, "2026-08-21"),
        listed(5, 3, 1, "2026-08-22"),
      ]),
    );
    expect(answer).toMatchObject({
      status: "unavailable",
      value: null,
      reasonCode: "history_completeness_unknown",
      activity: {
        completeness: "unknown",
        earliestObserved: { value: "2026-07-01" },
        anchorActivityRef: "transaction:2",
        anchorDate: { value: "2026-08-10" },
      },
    });
  });

  test("a movement without a posting date is reported, never dated by its use", () => {
    const answer = computed(vPointActivityHistory([listed(1, 2, 0, null, "2026-08-10")]));
    expect(answer).toMatchObject({ status: "unavailable", reasonCode: "activity_date_unknown" });
  });

  test("were the list complete, the last day would be the day before the anniversary", () => {
    const last = (date: string) =>
      computed({ ...vPointActivityHistory([listed(1, 1, 0, date)]), completeness: "complete" })
        .value?.value;
    expect(last("2026-08-10")).toBe("2027-08-09");
    expect(last("2026-03-01")).toBe("2027-02-28");
    expect(last("2026-01-01")).toBe("2026-12-31");
    expect(last("2028-02-28")).toBe("2029-02-27");
    expect(last("2028-02-29")).toBe("2029-02-28");
  });
});
