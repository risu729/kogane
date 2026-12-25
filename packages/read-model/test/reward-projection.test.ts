// The reward projection connects the stored buckets to the expiry derivation
// only where the stored rules allow it (ADR 0049). The rules and programmes
// are read from the CORE migrations exactly as seeded; every bucket, quantity,
// date and reference below is synthetic.
import { beforeAll, describe, expect, test } from "bun:test";
import { COMPUTED_EXPIRY_REASONS, validBucketExpiryBasis } from "../../domain/src/rewards.ts";
import type { TemporalValue } from "../../domain/src/time.ts";
import {
  buildRewardProjection,
  evaluationClock,
  REWARD_EVALUATION_CALENDAR,
  REWARD_PROJECTION_RELEASE,
  rewardEvaluationInstant,
  savedSimulationRequest,
  type RewardExpiryProjectionRow,
  type RewardProjectionInputContent,
} from "../src/reward-projection.ts";
import {
  EXPIRY_RULES_SQL,
  type ConversionOfferSqlRow,
  type ExpiryRuleSqlRow,
  type RewardBucketSqlRow,
} from "../src/rewards.ts";
import { V_POINT_ACTIVITY_WINDOW } from "../src/v-point-activity.ts";
import { migratedDatabase } from "./schema-template";

interface ProgramRow {
  program_id: string;
  institution_ref: string;
  program_ref: string;
  source_id: string;
  unit_ref: string;
  holding_kind: string;
  terms_evidence_refs_json: string;
  release_id: string;
}

let rules: ExpiryRuleSqlRow[] = [];
let programs = new Map<string, ProgramRow>();

beforeAll(() => {
  const db = migratedDatabase();
  rules = db.query(EXPIRY_RULES_SQL).all(null) as ExpiryRuleSqlRow[];
  programs = new Map(
    (db.query("SELECT * FROM reward_programs").all() as ProgramRow[]).map((row) => [
      row.program_id,
      row,
    ]),
  );
  db.close();
}, 60_000);

let nextId = 0;
function bucketRow(
  programId: string,
  holdingRef: string,
  slot: string,
  kind: string,
  quantity: { coefficient: string; scale: number } | "unparsed" | "missing",
  observedExpiry: unknown,
): RewardBucketSqlRow {
  const program = programs.get(programId)!;
  nextId += 1;
  return {
    id: nextId,
    program_id: programId,
    holding_ref: holdingRef,
    bucket_ref: `${programId}:${slot}`,
    bucket_kind: kind,
    restriction_refs_json: "[]",
    unit_ref: program.unit_ref,
    quantity_coefficient: typeof quantity === "string" ? null : quantity.coefficient,
    quantity_scale: typeof quantity === "string" ? null : quantity.scale,
    quantity_status: typeof quantity === "string" ? quantity : "exact",
    observed_expiry_json: observedExpiry === null ? null : JSON.stringify(observedExpiry),
    observed_at: "2026-09-01T00:00:00.000Z",
    parse_run_id: 1,
    source_fact_kind: "balance",
    source_fact_id: 100 + nextId,
    institution_ref: program.institution_ref,
    program_ref: program.program_ref,
    source_id: program.source_id,
    program_unit_ref: program.unit_ref,
    holding_kind: program.holding_kind,
    terms_evidence_refs_json: program.terms_evidence_refs_json,
    release_id: program.release_id,
  };
}

const DISPLAYED: TemporalValue = {
  kind: "local-date",
  value: "2026-12-31",
  zone: "Asia/Tokyo",
  basis: "provider",
};
const UNREADABLE: TemporalValue = { kind: "unknown", reasonCode: "provider_expiry_unparsed" };

function projection(
  ruleRows: ExpiryRuleSqlRow[] = rules,
  evaluatedAt = "2026-09-12T00:00:00.000Z",
  additional: RewardBucketSqlRow[] = [],
): RewardExpiryProjectionRow[] {
  const buckets = [
    ...additional,
    bucketRow(
      "program:v-point",
      "program:v-point:member",
      "regular",
      "regular",
      { coefficient: "1200", scale: 0 },
      null,
    ),
    bucketRow(
      "program:v-point",
      "program:v-point:member",
      "dated",
      "time-limited",
      { coefficient: "300", scale: 0 },
      DISPLAYED,
    ),
    bucketRow(
      "program:v-point",
      "program:v-point:member",
      "store",
      "restricted",
      "unparsed",
      UNREADABLE,
    ),
    bucketRow(
      "program:v-point-pay",
      "program:v-point-pay:prepaid-yen",
      "prepaid",
      "regular",
      { coefficient: "500", scale: 0 },
      null,
    ),
    bucketRow(
      "program:mobile-suica-sf",
      "program:mobile-suica-sf:sf",
      "sf",
      "regular",
      "missing",
      null,
    ),
  ];
  const content: RewardProjectionInputContent = {
    manifest: {
      evaluatedAt,
      evaluationCalendar: REWARD_EVALUATION_CALENDAR,
      promotionRelease: "reward-promotion-v1",
      policyRelease: REWARD_PROJECTION_RELEASE,
      claimsHighWater: nextId,
      ruleCount: ruleRows.length,
      bucketCount: buckets.length,
      membershipCount: 0,
      offerCount: 0,
      simulationCount: 0,
    },
    rules: ruleRows,
    buckets,
    vPointActivity: [],
    membership: [],
    offers: [],
    simulations: [],
  };
  return buildRewardProjection(content).estimates;
}

const row = (rows: RewardExpiryProjectionRow[], ruleId: string, slot: string) =>
  rows.find((entry) => entry.ruleId === ruleId && entry.bucketRef.endsWith(`:${slot}`))!;

describe("the stored buckets against the seeded rules", () => {
  test("the seeded rules match the repository and only the V Point pair is verified", () => {
    expect(
      rules.map((rule) => [rule.rule_id, rule.version, rule.family, rule.verification]),
    ).toEqual([
      ["rule:d-point:validity", "v1", "unsupported", "needs-rule-verification"],
      ["rule:epos:validity", "v1", "unsupported", "needs-rule-verification"],
      ["rule:epos-prepaid:validity", "v1", "unsupported", "needs-rule-verification"],
      ["rule:ex-point:validity", "v1", "unsupported", "needs-rule-verification"],
      ["rule:jal-mileage-bank:validity", "v1", "unsupported", "needs-rule-verification"],
      ["rule:merpay-points:validity", "v1", "unsupported", "needs-rule-verification"],
      ["rule:mobile-suica-sf:validity", "v1", "unsupported", "needs-rule-verification"],
      ["rule:moppy:validity", "v1", "unsupported", "needs-rule-verification"],
      ["rule:mufg-card-exchangeable:validity", "v1", "unsupported", "needs-rule-verification"],
      ["rule:ponta:validity", "v1", "unsupported", "needs-rule-verification"],
      ["rule:recruit-point:validity", "v1", "unsupported", "needs-rule-verification"],
      ["rule:v-point:fixed-expiry-lot", "v1", "fixed-lot", "verified"],
      ["rule:v-point:regular-inactivity", "v1", "inactivity", "verified"],
      ["rule:v-point-pay:prepaid-validity", "v1", "unsupported", "needs-rule-verification"],
      ["rule:wester:validity", "v1", "unsupported", "needs-rule-verification"],
      ["rule:yodobashi:validity", "v1", "unsupported", "needs-rule-verification"],
    ]);
  });

  test("Yodobashi computes no renewal for an unclassified holding", () => {
    const rows = projection(rules, "2096-01-01T00:00:00.000Z", [
      bucketRow(
        "program:yodobashi",
        "yodobashi:member",
        "points",
        "unclassified",
        { coefficient: "1200", scale: 0 },
        null,
      ),
    ]).filter((entry) => entry.programId === "program:yodobashi");
    expect(rows).toMatchObject([
      {
        ruleId: "rule:yodobashi:validity",
        expiresOn: null,
        state: "needs-rule-verification",
        expiryBasis: {
          computed: {
            reasonCode: "bucket_kind_unclassified",
            rule: { family: "unsupported", verification: "needs-rule-verification" },
          },
        },
      },
    ]);
  });

  test("WESTER calculates no deadline from the dated display", () => {
    const rows = projection(rules, "2096-01-01T00:00:00.000Z", [
      bucketRow(
        "program:wester",
        "wester:member:points",
        "basic",
        "regular",
        { coefficient: "1200", scale: 0 },
        null,
      ),
    ]).filter((entry) => entry.programId === "program:wester");
    expect(rows).toMatchObject([
      {
        ruleId: "rule:wester:validity",
        expiresOn: null,
        expiryBasis: { computed: { reasonCode: "rule_not_verified" } },
      },
    ]);
  });

  test("WESTER lists each dated part of the basic points under its own day, or as unknown", () => {
    const dated = [
      ["row-1", "480", "2096-03-31"],
      ["row-2", "720", null],
    ] as const;
    const rows = projection(
      rules,
      "2096-01-01T00:00:00.000Z",
      dated.map(([row, coefficient, value]) =>
        bucketRow(
          "program:wester",
          "program:wester:member",
          `wester:member:points:basic:${row}`,
          "regular",
          { coefficient, scale: 0 },
          value === null
            ? { kind: "unknown", reasonCode: "provider_expiry_unparsed" }
            : { kind: "local-date", value, zone: "Asia/Tokyo", basis: "provider" },
        ),
      ),
    ).filter((entry) => entry.programId === "program:wester");
    expect(rows.map((row) => [row.bucketRef, row.expiresOn])).toEqual(
      dated.map(([row, , value]) => [`program:wester:wester:member:points:basic:${row}`, value]),
    );
    for (const row of rows)
      expect(row).toMatchObject({
        ruleId: "rule:wester:validity",
        expiryBasis: { computed: { reasonCode: "rule_not_verified" } },
      });
  });

  test("Ponta infers no renewal from an aggregate display or assumed membership linkage", () => {
    const rows = projection(rules, "2096-01-01T00:00:00.000Z", [
      bucketRow(
        "program:ponta",
        "ponta:member",
        "points",
        "unclassified",
        { coefficient: "1200", scale: 0 },
        null,
      ),
    ]).filter((entry) => entry.programId === "program:ponta");
    expect(rows).toMatchObject([
      {
        ruleId: "rule:ponta:validity",
        expiresOn: null,
        state: "needs-rule-verification",
        expiryBasis: {
          computed: {
            reasonCode: "bucket_kind_unclassified",
            rule: { family: "unsupported", verification: "needs-rule-verification" },
          },
        },
      },
    ]);
  });

  test("My Digital Connect exchangeability does not verify an expiry", () => {
    const rows = projection(rules, "2096-01-01T00:00:00.000Z", [
      bucketRow(
        "program:mufg-card-exchangeable",
        "mufg-card:card-syntheticfixture:exchangeable",
        "points",
        "unclassified",
        { coefficient: "10", scale: 0 },
        null,
      ),
    ]).filter((e) => e.programId === "program:mufg-card-exchangeable");
    expect(rows).toMatchObject([
      {
        ruleId: "rule:mufg-card-exchangeable:validity",
        expiresOn: null,
        state: "needs-rule-verification",
      },
    ]);
  });
  test("Moppy infers no inactivity deadline from a held amount or pending earnings", () => {
    const rows = projection(rules, "2096-01-01T00:00:00.000Z", [
      bucketRow(
        "program:moppy",
        "moppy:member",
        "points",
        "unclassified",
        { coefficient: "1200", scale: 0 },
        null,
      ),
    ]).filter((entry) => entry.programId === "program:moppy");
    expect(rows).toMatchObject([
      {
        ruleId: "rule:moppy:validity",
        expiresOn: null,
        state: "needs-rule-verification",
        expiryBasis: {
          computed: {
            reasonCode: "bucket_kind_unclassified",
            rule: { family: "unsupported", verification: "needs-rule-verification" },
          },
        },
      },
    ]);
  });

  test("Merpay displayed through-days confer no renewal policy on an unclassified bucket", () => {
    const rows = projection(rules, "2096-01-01T00:00:00.000Z", [
      bucketRow(
        "program:merpay-points",
        "merpay:member:points",
        "points",
        "unclassified",
        { coefficient: "1200", scale: 0 },
        null,
      ),
    ]).filter((entry) => entry.programId === "program:merpay-points");
    expect(rows).toMatchObject([
      {
        ruleId: "rule:merpay-points:validity",
        expiresOn: null,
        state: "needs-rule-verification",
        expiryBasis: {
          computed: {
            reasonCode: "bucket_kind_unclassified",
            rule: { family: "unsupported", verification: "needs-rule-verification" },
          },
        },
      },
    ]);
  });

  test("JMB home supplies no accrual days or member benefits for automatic expiry", () => {
    const rows = projection(rules, "2096-01-01T00:00:00.000Z", [
      bucketRow(
        "program:jal-mileage-bank",
        "jal-mileage-bank:member:miles",
        "miles",
        "unclassified",
        { coefficient: "1200", scale: 0 },
        null,
      ),
    ]).filter((entry) => entry.programId === "program:jal-mileage-bank");
    expect(rows).toMatchObject([
      {
        ruleId: "rule:jal-mileage-bank:validity",
        expiresOn: null,
        state: "needs-rule-verification",
        expiryBasis: {
          computed: {
            reasonCode: "bucket_kind_unclassified",
            rule: { family: "unsupported", verification: "needs-rule-verification" },
          },
        },
      },
    ]);
  });

  test("d POINT never projects expiry from an unverified activity window", () => {
    const rows = projection(rules, "2096-07-01T00:00:00.000Z", [
      bucketRow(
        "program:d-point",
        "d-point:member",
        "regular",
        "regular",
        { coefficient: "34", scale: 0 },
        null,
      ),
      bucketRow(
        "program:d-point",
        "d-point:member",
        "limited",
        "restricted",
        { coefficient: "16", scale: 0 },
        null,
      ),
    ]).filter((entry) => entry.programId === "program:d-point");
    expect(rows).toHaveLength(2);
    for (const entry of rows) {
      expect(entry.ruleId).toBe("rule:d-point:validity");
      expect(entry.expiresOn).toBeNull();
      expect(entry.expiryBasis.computed.reasonCode).toBe("rule_not_verified");
    }
  });

  test("the EPOS point and prepaid observations each remain without a verified deadline", () => {
    const rows = projection(rules, "2096-07-01T00:00:00.000Z", [
      bucketRow(
        "program:epos",
        "epos:member:points:total",
        "total",
        "unclassified",
        { coefficient: "50", scale: 0 },
        null,
      ),
      bucketRow(
        "program:epos-prepaid",
        "epos:member:prepaid",
        "wallet",
        "regular",
        { coefficient: "130", scale: 0 },
        null,
      ),
    ]).filter((entry) => entry.programId.startsWith("program:epos"));
    expect(
      rows.map((item) => [
        item.programId,
        item.ruleId,
        item.bucketKind,
        item.expiresOn,
        item.expiryBasis.computed.reasonCode,
      ]),
    ).toEqual([
      ["program:epos", "rule:epos:validity", "unclassified", null, "bucket_kind_unclassified"],
      ["program:epos-prepaid", "rule:epos-prepaid:validity", "regular", null, "rule_not_verified"],
    ]);
  });

  test("every bucket is listed under every rule of its programme, each with a valid basis", () => {
    const rows = projection();
    // V Point: three buckets under two rules; V Point Pay and Suica: one each.
    expect(rows).toHaveLength(8);
    for (const entry of rows) expect(validBucketExpiryBasis(entry.expiryBasis)).toBe(true);
  });

  test("no stored rule yields a computed date today: each computed side names its reason", () => {
    const rows = projection();
    const computed = rows.map((entry) => [
      entry.ruleId,
      entry.bucketRef.split(":").at(-1),
      entry.expiryBasis.computed.status,
      entry.expiryBasis.computed.reasonCode,
    ]);
    expect(computed).toEqual([
      ["rule:mobile-suica-sf:validity", "sf", "unavailable", "rule_not_verified"],
      ["rule:v-point-pay:prepaid-validity", "prepaid", "unavailable", "rule_not_verified"],
      ["rule:v-point:fixed-expiry-lot", "dated", "unavailable", "fixed_deadline_not_derivable"],
      ["rule:v-point:fixed-expiry-lot", "regular", "unavailable", "rule_bucket_kind_not_covered"],
      ["rule:v-point:fixed-expiry-lot", "store", "unavailable", "fixed_deadline_not_derivable"],
      ["rule:v-point:regular-inactivity", "dated", "unavailable", "rule_bucket_kind_not_covered"],
      [
        "rule:v-point:regular-inactivity",
        "regular",
        "unavailable",
        "no_qualifying_activity_observed",
      ],
      ["rule:v-point:regular-inactivity", "store", "unavailable", "rule_bucket_kind_not_covered"],
    ]);
    for (const entry of rows) {
      expect(COMPUTED_EXPIRY_REASONS).toContain(entry.expiryBasis.computed.reasonCode!);
      expect(entry.policyEstimated).toBeNull();
    }
  });

  test("the V Point regular bucket records the verified rule and an empty history", () => {
    const regular = row(projection(), "rule:v-point:regular-inactivity", "regular");
    const computed = regular.expiryBasis.computed;
    expect(computed.rule).toEqual({
      ruleRef: "rule:v-point:regular-inactivity@v1",
      ruleId: "rule:v-point:regular-inactivity",
      version: "v1",
      family: "inactivity",
      verification: "verified",
      validPeriod: null,
      evidenceRefs: ["docs/sources/v-point.md#4.1"],
      qualifyingActivityPolicyRef: "policy:v-point:qualifying-activity:v1",
      deadlineCalendar: { zone: "Asia/Tokyo", dayBoundary: "end-of-day", zoneBasis: "assumed" },
    });
    expect(computed.activity).toEqual({
      windowRef: V_POINT_ACTIVITY_WINDOW,
      completeness: "unknown",
      earliestObserved: null,
      anchorActivityRef: null,
      anchorDate: null,
    });
    expect(computed.uncertaintyCodes).toEqual([
      "deadline_zone_assumed",
      "history_completeness_unknown",
    ]);
    expect(regular.expiresOn).toBeNull();
    expect(regular.deadlineBasis).toBe("unknown");
    expect(regular.state).toBe("partial");
  });

  test("a dated V Point bucket keeps the provider's display as the deadline and computes nothing beside it", () => {
    const dated = row(projection(), "rule:v-point:fixed-expiry-lot", "dated");
    expect(dated.expiryBasis.displayed).toEqual({
      value: DISPLAYED,
      observedAt: {
        kind: "instant",
        value: "2026-09-01T00:00:00.000Z",
        zone: "UTC",
        basis: "collector",
      },
      sourceFactRefs: dated.basisRefs,
    });
    expect(dated.expiryBasis.agreement).toBe("not-comparable");
    expect(dated.expiresOn).toBe("2026-12-31");
    expect(dated.deadlineBasis).toBe("provider-observed");
  });

  test("an unparsed quantity and an unreadable display stay unparsed and unknown, never zero or expired", () => {
    const rows = projection().filter(
      (entry) => entry.bucketRef.endsWith(":store") || entry.bucketRef.endsWith(":sf"),
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const entry of rows) {
      expect(entry.amountStatus).not.toBe("exact");
      expect(entry.amountCoefficient).toBeNull();
      expect(entry.expiresOn).toBeNull();
      expect(entry.reasonCodes).not.toContain("deadline_passed");
    }
    const store = row(projection(), "rule:v-point:fixed-expiry-lot", "store");
    expect(store.expiryBasis.displayed?.value).toEqual(UNREADABLE);
    expect(store.state).toBe("partial");
  });

  test("a programme with no stored rule computes nothing: no expiry row, never a date", () => {
    // Without a rule there is nothing to derive from; the holdings route still
    // lists the buckets with their displays (ADR 0049, consequences).
    const rows = projection(rules.filter((rule) => rule.program_id !== "program:v-point"));
    expect(rows.some((entry) => entry.programId === "program:v-point")).toBe(false);
    expect(rows.map((entry) => entry.programId).sort()).toEqual([
      "program:mobile-suica-sf",
      "program:v-point-pay",
    ]);
    for (const entry of rows) {
      expect(entry.expiryBasis.computed.status).toBe("unavailable");
      expect(entry.expiresOn).toBeNull();
    }
  });

  test("an unverified rule is never 'no expiry' and leaves the prepaid balances undated", () => {
    for (const ruleId of ["rule:v-point-pay:prepaid-validity", "rule:mobile-suica-sf:validity"]) {
      const entry = projection().find((candidate) => candidate.ruleId === ruleId)!;
      expect(entry.state).toBe("needs-rule-verification");
      expect(entry.expiryBasis.computed.status).toBe("unavailable");
      expect(entry.expiryBasis.computed.activity).toBeNull();
      expect(entry.reasonCodes).not.toContain("no_expiry_under_verified_terms");
      expect(entry.expiresOn).toBeNull();
    }
  });
});

describe("a saved simulation is replayed only from a whole retained request", () => {
  const request = {
    offerId: "offer:synthetic",
    offerVersion: "1",
    quantity: { coefficient: "1500", scale: 0, unitRef: "points:program-a" },
  };
  const plan = (value: unknown) => JSON.stringify({ request: value });

  test("a complete request is read back exactly, at the bounds of its fields", () => {
    expect(savedSimulationRequest(plan(request))).toEqual(request);
    for (const quantity of [
      { ...request.quantity, coefficient: "0" },
      { ...request.quantity, coefficient: "9".repeat(30) },
      { ...request.quantity, coefficient: "15", scale: 4096 },
    ])
      expect(savedSimulationRequest(plan({ ...request, quantity }))).toEqual({
        ...request,
        quantity,
      });
  });

  test("a digest-only, unreadable or half-readable request is no input, never a guess", () => {
    const quantity = (change: Record<string, unknown>) =>
      plan({ ...request, quantity: { ...request.quantity, ...change } });
    for (const planJson of [
      "",
      "{",
      "null",
      "[]",
      JSON.stringify({ requestDigest: "a".repeat(64) }),
      plan(null),
      plan({ ...request, quantity: null }),
      plan({ ...request, offerId: 1 }),
      plan({ offerId: request.offerId, quantity: request.quantity }),
      quantity({ coefficient: 1500 }),
      quantity({ coefficient: "-1500" }),
      quantity({ coefficient: "01500" }),
      quantity({ coefficient: "1.5" }),
      quantity({ coefficient: "9".repeat(31) }),
      quantity({ scale: -1 }),
      quantity({ scale: 4097 }),
      quantity({ scale: 1.5 }),
      quantity({ scale: "0" }),
      quantity({ unitRef: "" }),
      quantity({ unitRef: null }),
    ])
      expect(savedSimulationRequest(planJson)).toBeNull();
  });
});

describe("the evaluation day is the rule's calendar day of the evaluation instant", () => {
  test("a capture is pinned to the start of its Asia/Tokyo day, whatever the UTC date", () => {
    expect(REWARD_EVALUATION_CALENDAR).toBe("Asia/Tokyo:start-of-day:assumed");
    // 01:00 and 08:59 JST on 2027-01-01 are still 2026-12-31 in UTC.
    expect(rewardEvaluationInstant("2026-12-31T16:00:00.000Z")).toBe("2026-12-31T15:00:00.000Z");
    expect(rewardEvaluationInstant("2026-12-31T23:59:00.000Z")).toBe("2026-12-31T15:00:00.000Z");
    expect(rewardEvaluationInstant("2027-01-01T09:00:00+09:00")).toBe("2026-12-31T15:00:00.000Z");
    // Tokyo midnight is the boundary, not UTC midnight.
    expect(rewardEvaluationInstant("2026-12-31T14:59:59.999Z")).toBe("2026-12-30T15:00:00.000Z");
    expect(rewardEvaluationInstant("2026-12-31T15:00:00.000Z")).toBe("2026-12-31T15:00:00.000Z");
    expect(() => rewardEvaluationInstant("2026-12-31")).toThrow(RangeError);
    // The rules are given the instant, never a date cut from its text.
    expect(evaluationClock("2026-12-31T15:00:00.000Z")).toEqual({
      kind: "instant",
      value: "2026-12-31T15:00:00.000Z",
      zone: "UTC",
      basis: "derived",
    });
  });

  test("between 00:00 and 09:00 JST the day after a Tokyo deadline, the bucket is deadline_passed", () => {
    // DISPLAYED is 2026-12-31 on the Asia/Tokyo calendar of the seeded V Point
    // rules. 01:00 JST on 2027-01-01 is 16:00 UTC on 2026-12-31: the UTC day
    // was the deadline day, so the old clock raised nothing until 09:00 JST.
    const dated = (evaluatedAt: string) =>
      row(projection(rules, evaluatedAt), "rule:v-point:fixed-expiry-lot", "dated");
    for (const now of [
      "2026-12-31T15:00:00.000Z",
      "2026-12-31T16:00:00.000Z",
      "2026-12-31T23:59:59.000Z",
    ]) {
      for (const evaluatedAt of [now, rewardEvaluationInstant(now)])
        expect(dated(evaluatedAt).reasonCodes).toContain("deadline_passed");
    }
    // One second before Tokyo midnight the deadline day is not over.
    const before = "2026-12-31T14:59:59.000Z";
    for (const evaluatedAt of [before, rewardEvaluationInstant(before)])
      expect(dated(evaluatedAt).reasonCodes).not.toContain("deadline_passed");
  });
});

/** A synthetic stored offer, readable as written. */
const offerRow: ConversionOfferSqlRow = {
  offer_id: "offer:synthetic",
  version: "v1",
  source_program_ref: "program:v-point",
  destination_program_ref: "program:synthetic-cash",
  from_unit_ref: "points:v-point",
  to_unit_ref: "JPY",
  ratio_numerator: "1",
  ratio_denominator: "2",
  minimum_coefficient: "100",
  minimum_scale: 0,
  increment_coefficient: "100",
  increment_scale: 0,
  maximum_per_request_coefficient: null,
  maximum_per_request_scale: null,
  shared_quota_ref: null,
  fixed_fees_json: "[]",
  variable_fee_policy_ref: null,
  eligibility_policy_ref: "policy:synthetic:eligibility",
  eligible_bucket_kinds_json: '["regular"]',
  eligible_restriction_refs_json: "[]",
  eligible_tiers_json: null,
  valid_time_json: '{"kind":"unknown","reasonCode":"synthetic"}',
  application_deadline_json: "null",
  processing_policy_ref: "policy:synthetic:processing",
  processing_days: 3,
  rounding_policy_ref: "policy:synthetic:rounding",
  rounding_scale: 0,
  rounding_mode: "down",
  cancellation_policy_ref: null,
  evidence_refs_json: "[]",
  verification: "verified",
};

describe("a stored offer whose terms cannot be read", () => {
  test("is withheld from a replay with its reason; the build and the other offers go on", () => {
    const saved = (offerId: string) => ({
      input_digest: `digest:${offerId}`,
      plan_json: JSON.stringify({
        request: {
          offerId,
          offerVersion: "v1",
          quantity: { coefficient: "1500", scale: 0, unitRef: "points:v-point" },
        },
      }),
      search_coverage: "complete",
      policy_release: "reward-model-v2",
      computed_at: "2026-09-08T00:00:00.000Z",
    });
    const offers: ConversionOfferSqlRow[] = [
      { ...offerRow, offer_id: "offer:a" },
      { ...offerRow, offer_id: "offer:b", increment_coefficient: "1,000" },
      { ...offerRow, offer_id: "offer:c", fixed_fees_json: '[{"unitRef":"JPY"}]' },
    ];
    const built = buildRewardProjection({
      manifest: {
        evaluatedAt: "2026-09-11T15:00:00.000Z",
        evaluationCalendar: REWARD_EVALUATION_CALENDAR,
        promotionRelease: "reward-promotion-v3",
        policyRelease: REWARD_PROJECTION_RELEASE,
        claimsHighWater: 0,
        ruleCount: 0,
        bucketCount: 0,
        membershipCount: 0,
        offerCount: offers.length,
        simulationCount: 3,
      },
      rules: [],
      buckets: [],
      vPointActivity: [],
      membership: [],
      offers,
      simulations: [saved("offer:a"), saved("offer:b"), saved("offer:c")],
    });
    expect(
      built.simulations.map((entry) => [
        entry.requestDigest,
        entry.reproducibility,
        entry.reasonCode,
      ]),
    ).toEqual([
      ["digest:offer:a", "reproduced", null],
      ["digest:offer:b", "not_reproducible", "offer_terms_unreadable"],
      ["digest:offer:c", "not_reproducible", "offer_terms_unreadable"],
    ]);
    expect(built.offerRefs).toEqual(["offer:a@v1"]);
  });
});
