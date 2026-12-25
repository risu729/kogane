// Reward read model mappers and reader (A11). Synthetic rows only.
import { describe, expect, test } from "bun:test";
import { estimateExpiry, type ConversionOffer } from "../../domain/src/rewards.ts";
import {
  conversionOffer,
  createRewardReader,
  CURRENT_REWARD_BUCKETS_SQL,
  CURRENT_REWARD_HOLDINGS_PAGE_SQL,
  deadlineCalendar,
  expiryRule,
  membershipState,
  observedAtValue,
  OFFER_TERMS_UNREADABLE,
  QUALIFYING_ACTIVITY_POLICIES,
  rewardBucket,
  REWARD_HOLDINGS_BUCKET_BOUND,
  REWARD_HOLDINGS_PAGE_LIMIT,
  REWARD_PAGE_LIMIT,
  type ConversionOfferSqlRow,
  type ExpiryRuleSqlRow,
  type RewardBucketSqlRow,
  type RewardHoldingsPage,
  type RewardHoldingTooLarge,
  type StoredConversionOffer,
} from "../src/rewards.ts";
import type { SqlExecutor } from "../src/reader.ts";

const offerRow: ConversionOfferSqlRow = {
  offer_id: "offer:synthetic",
  version: "v1",
  source_program_ref: "program:a",
  destination_program_ref: "program:b",
  from_unit_ref: "points:a",
  to_unit_ref: "points:b",
  ratio_numerator: "1",
  ratio_denominator: "2",
  minimum_coefficient: "1000",
  minimum_scale: 0,
  increment_coefficient: "1000",
  increment_scale: 0,
  maximum_per_request_coefficient: null,
  maximum_per_request_scale: null,
  shared_quota_ref: "quota:synthetic",
  fixed_fees_json: "[]",
  variable_fee_policy_ref: null,
  eligibility_policy_ref: "policy:eligibility",
  eligible_bucket_kinds_json: '["regular","invented"]',
  eligible_restriction_refs_json: "[]",
  eligible_tiers_json: null,
  valid_time_json: "{}",
  application_deadline_json:
    '{"kind":"local-date","value":"2027-01-31","zone":null,"basis":"provider"}',
  processing_policy_ref: "policy:processing",
  processing_days: 3,
  rounding_policy_ref: "policy:rounding",
  rounding_scale: 0,
  rounding_mode: "down",
  cancellation_policy_ref: null,
  evidence_refs_json: "[]",
  verification: "verified",
};

/** The offer a readable row maps to; a test failure when the row is withheld. */
function readable(row: ConversionOfferSqlRow): ConversionOffer {
  const read = conversionOffer(row);
  if (!read.readable) throw new Error(`offer withheld: ${read.withheld.reasonCode}`);
  return read.offer;
}

const FEE = {
  unitRef: "JPY",
  value: {
    status: "exact",
    value: { coefficient: "55", scale: 0 },
    normalizationVersion: "decimal-v1",
  },
} as const;

const bucketRow: RewardBucketSqlRow = {
  id: 1,
  program_id: "program:synthetic",
  holding_ref: "program:synthetic:member",
  bucket_ref: "program:synthetic:slot-0",
  bucket_kind: "restricted",
  restriction_refs_json: '["restriction:synthetic:store"]',
  unit_ref: "points:synthetic",
  quantity_coefficient: "300",
  quantity_scale: 0,
  quantity_status: "exact",
  observed_expiry_json: JSON.stringify({
    kind: "local-date",
    value: "2026-11-30",
    zone: "Asia/Tokyo",
    basis: "provider",
  }),
  observed_at: "2026-09-08T00:00:00.000Z",
  parse_run_id: 7,
  source_fact_kind: "balance",
  source_fact_id: 11,
  institution_ref: "institution:synthetic",
  program_ref: "synthetic",
  source_id: "synthetic-source",
  program_unit_ref: "points:synthetic",
  holding_kind: "reward-points",
  terms_evidence_refs_json: '["docs/sources/synthetic.md"]',
  release_id: "reward-model-v1",
};

const ruleRow: ExpiryRuleSqlRow = {
  rule_id: "rule:v-point:regular-inactivity",
  version: "v1",
  family: "inactivity",
  program_id: "program:v-point",
  applicability_json: '{"bucketKinds":["regular"],"tiers":null,"validPeriod":null}',
  qualifying_activity_policy_ref: "policy:v-point:qualifying-activity:v1",
  deadline_calendar_ref: "Asia/Tokyo:end-of-day:assumed",
  priority_policy_ref: null,
  evidence_refs_json: '["docs/sources/v-point.md#4.1"]',
  verification: "verified",
};

describe("reward mappers", () => {
  test("a bucket keeps its unit, its exact decimal and the provider's own expiry", () => {
    const bucket = rewardBucket(bucketRow);
    expect(bucket.kind).toBe("restricted");
    expect(bucket.quantity).toEqual({
      unitRef: "points:synthetic",
      value: {
        status: "exact",
        value: { coefficient: "300", scale: 0 },
        normalizationVersion: "decimal-v1",
      },
    });
    expect(bucket.observedExpiry).toEqual({
      kind: "local-date",
      value: "2026-11-30",
      zone: "Asia/Tokyo",
      basis: "provider",
    });
    expect(bucket.sourceFactRefs).toEqual(["balance:11"]);
  });

  test("a non-exact quantity keeps its status and never becomes zero", () => {
    const bucket = rewardBucket({
      ...bucketRow,
      quantity_status: "unparsed",
      quantity_coefficient: null,
      quantity_scale: null,
    });
    expect(bucket.quantity.value).toEqual({
      status: "unparsed",
      reasonCode: "decimal-v1:unparsed",
    });
  });

  test("a stored expiry that no longer validates becomes unknown, not a guess", () => {
    const bucket = rewardBucket({ ...bucketRow, observed_expiry_json: '{"kind":"nonsense"}' });
    expect(bucket.observedExpiry).toEqual({
      kind: "unknown",
      reasonCode: "stored_expiry_invalid",
    });
    expect(rewardBucket({ ...bucketRow, observed_expiry_json: "not json" }).observedExpiry).toEqual(
      { kind: "unknown", reasonCode: "stored_expiry_invalid" },
    );
  });

  test("observed_at keeps its role: an instant stays an instant and a date never gains a time", () => {
    expect(observedAtValue("2026-09-08T00:00:00.000Z")).toEqual({
      kind: "instant",
      value: "2026-09-08T00:00:00.000Z",
      zone: "UTC",
      basis: "collector",
    });
    expect(observedAtValue("2026-09-08")).toEqual({
      kind: "local-date",
      value: "2026-09-08",
      zone: null,
      basis: "provider",
    });
    expect(observedAtValue("last week")).toEqual({
      kind: "unknown",
      reasonCode: "observed_at_unparsed",
    });
  });

  test("a rule resolves its qualifying-activity policy and keeps the deadline zone separate", () => {
    const rule = expiryRule(ruleRow);
    expect(rule.family).toBe("inactivity");
    expect(rule.deadlineCalendar).toEqual({
      zone: "Asia/Tokyo",
      dayBoundary: "end-of-day",
      zoneBasis: "assumed",
    });
    expect(rule.qualifyingActivity).toEqual(
      QUALIFYING_ACTIVITY_POLICIES["policy:v-point:qualifying-activity:v1"]!,
    );
    // The policy the terms record: store-limited movement does not extend it.
    expect(rule.qualifyingActivity!.excludedKinds).toContain("store-limited-redeem");
    expect(rule.qualifyingActivity!.extensionMonths).toBe(12);
  });

  test("a malformed or unknown deadline calendar reference is refused, never defaulted (ADR 0004)", () => {
    for (const ref of [
      "",
      ":end-of-day:documented",
      ":end-of-day:assumed",
      "Asia/Tokyo",
      "Asia/Tokyo:end-of-day",
      "Asia/Tokyo:end-of-day:assumed:extra",
      "Asia/Tokyo:midnight:assumed",
      "Asia/Tokyo::assumed",
      "Asia/Tokyo:end-of-day:",
      "Asia/Tokyo:end-of-day:guessed",
      "Asia/Tokyo:END-OF-DAY:assumed",
      "Mars/Olympus_Mons:end-of-day:documented",
      "Not a zone:end-of-day:documented",
      "+09:00:end-of-day:documented",
    ]) {
      expect(deadlineCalendar(ref)).toBeNull();
      const rule = expiryRule({ ...ruleRow, deadline_calendar_ref: ref });
      expect(rule.deadlineCalendar).toBeNull();
      // The rule computes nothing and says why; no UTC day is derived, and an
      // assumed zone is not claimed for a zone nobody gave.
      const estimate = estimateExpiry(
        rule,
        {
          holdingRef: bucketRow.holding_ref,
          programId: rule.programId,
          unitRef: bucketRow.unit_ref,
          buckets: [{ ...rewardBucket(bucketRow), kind: "regular", observedExpiry: null }],
        },
        {
          windowRef: "window:synthetic",
          completeness: "complete",
          earliestObserved: null,
          activities: [
            {
              activityRef: "act:earn",
              kind: "earn",
              postedDate: { kind: "local-date", value: "2026-03-01", zone: null, basis: "derived" },
              usedDate: null,
            },
          ],
        },
        [],
        { kind: "local-date", value: "2026-09-12", zone: null, basis: "derived" },
      );
      expect(estimate.state).toBe("needs-rule-verification");
      expect(estimate.uncertaintyCodes).not.toContain("deadline_zone_assumed");
      const [bucket] = estimate.expiringBuckets;
      expect(bucket!.expiryBasis.computed.reasonCode).toBe("deadline_calendar_unreadable");
      expect(bucket!.expiryBasis.computed.value).toBeNull();
      expect(bucket!.expiryBasis.computed.rule.deadlineCalendar).toBeNull();
    }
  });

  test("a well-formed calendar reference is read exactly as stored", () => {
    expect(deadlineCalendar("Asia/Tokyo:end-of-day:assumed")).toEqual({
      zone: "Asia/Tokyo",
      dayBoundary: "end-of-day",
      zoneBasis: "assumed",
    });
    expect(deadlineCalendar("Europe/London:start-of-day:documented")).toEqual({
      zone: "Europe/London",
      dayBoundary: "start-of-day",
      zoneBasis: "documented",
    });
    expect(deadlineCalendar("UTC:end-of-day:documented")).toEqual({
      zone: "UTC",
      dayBoundary: "end-of-day",
      zoneBasis: "documented",
    });
  });

  test("an unresolved policy reference computes nothing rather than falling back", () => {
    const rule = expiryRule({ ...ruleRow, qualifying_activity_policy_ref: "policy:unknown:v1" });
    expect(rule.qualifyingActivity).toBeNull();
  });

  test("a policy reference naming an inherited property is unresolved, never a function", () => {
    for (const ref of ["constructor", "toString", "hasOwnProperty", "__proto__", "valueOf"]) {
      const rule = expiryRule({ ...ruleRow, qualifying_activity_policy_ref: ref });
      expect(rule.qualifyingActivity).toBeNull();
      const estimate = estimateExpiry(
        rule,
        {
          holdingRef: bucketRow.holding_ref,
          programId: bucketRow.program_id,
          unitRef: bucketRow.unit_ref,
          buckets: [{ ...rewardBucket(bucketRow), kind: "regular", observedExpiry: null }],
        },
        {
          windowRef: "window:synthetic",
          completeness: "complete",
          earliestObserved: null,
          activities: [],
        },
        [],
        { kind: "local-date", value: "2026-09-12", zone: null, basis: "derived" },
      );
      expect(estimate.state).toBe("needs-rule-verification");
      expect(estimate.uncertaintyCodes).toContain("rule_family_unsupported");
    }
  });

  test("an unknown family or verification degrades to the safe value", () => {
    const rule = expiryRule({ ...ruleRow, family: "invented", verification: "maybe" });
    expect(rule.family).toBe("unsupported");
    expect(rule.verification).toBe("needs-rule-verification");
  });

  test("an unreadable tier list or period never widens the rule (ADR 0049)", () => {
    const unreadable = expiryRule({
      ...ruleRow,
      applicability_json: '{"bucketKinds":["regular"],"tiers":"gold","validPeriod":"2026"}',
    });
    // Not "every tier", and not "always in force".
    expect(unreadable.applicability.tiers).toEqual([]);
    expect(unreadable.applicability.validPeriod).toEqual({
      kind: "unknown",
      reasonCode: "stored_rule_period_invalid",
    });
    const absent = expiryRule({ ...ruleRow, applicability_json: '{"bucketKinds":["regular"]}' });
    expect(absent.applicability.tiers).toEqual([]);
    expect(absent.applicability.validPeriod?.kind).toBe("unknown");
    // Explicit nulls keep their meaning.
    expect(expiryRule(ruleRow).applicability).toEqual({
      bucketKinds: ["regular"],
      tiers: null,
      validPeriod: null,
    });

    // Verified "no expiry" terms whose stored period cannot be read: the
    // computed side is unavailable, never "no expiry".
    const none = expiryRule({
      ...ruleRow,
      family: "none",
      qualifying_activity_policy_ref: null,
      applicability_json:
        '{"bucketKinds":["regular"],"tiers":null,"validPeriod":{"kind":"period"}}',
    });
    const estimate = estimateExpiry(
      none,
      {
        holdingRef: bucketRow.holding_ref,
        programId: bucketRow.program_id,
        unitRef: bucketRow.unit_ref,
        buckets: [{ ...rewardBucket(bucketRow), kind: "regular", observedExpiry: null }],
      },
      {
        windowRef: "window:synthetic",
        completeness: "complete",
        earliestObserved: null,
        activities: [],
      },
      [],
      { kind: "local-date", value: "2026-09-12", zone: null, basis: "derived" },
    );
    const computed = estimate.expiringBuckets[0]!.expiryBasis.computed;
    expect(computed.status).toBe("unavailable");
    expect(computed.reasonCode).toBe("rule_out_of_force");
    expect(estimate.uncertaintyCodes).not.toContain("no_expiry_under_verified_terms");
  });

  test("membership keeps its source and an invalid period becomes unknown", () => {
    expect(
      membershipState({
        program_id: "program:synthetic",
        holding_ref: "program:synthetic:member",
        tier: "synthetic-tier",
        valid_json: "{}",
        source: "self-reported",
        evidence_refs_json: "[]",
      }).valid,
    ).toEqual({ kind: "unknown", reasonCode: "stored_membership_period_invalid" });
  });

  test("an offer keeps its integer ratio and its policy references", () => {
    const row = offerRow;
    const offer = readable(row);
    expect(offer.ratio).toEqual({ numerator: "1", denominator: "2" });
    expect(offer.maximumPerRequest).toBeNull();
    expect(offer.sharedQuotaRef).toBe("quota:synthetic");
    // An unknown bucket kind is dropped rather than widening eligibility.
    expect(offer.eligibleBucketKinds).toEqual(["regular"]);
    expect(offer.validTime).toEqual({ kind: "unknown", reasonCode: "stored_offer_time_invalid" });
    // A standing offer: no end and no deadline are stored values, not unknowns.
    const standing = readable({
      ...row,
      valid_time_json: '{"kind":"open-ended","start":"2026-04-01","zone":"Asia/Tokyo"}',
      application_deadline_json: "null",
    });
    expect(standing.validTime).toEqual({
      kind: "open-ended",
      start: "2026-04-01",
      zone: "Asia/Tokyo",
    });
    expect(standing.applicationDeadline).toBeNull();
    // Neither shape is guessed from damaged text.
    for (const text of ["", "{}", '{"kind":"open-ended","start":"2026-04-01"}'])
      expect(
        readable({ ...row, valid_time_json: text, application_deadline_json: text }),
      ).toMatchObject({
        validTime: { kind: "unknown", reasonCode: "stored_offer_time_invalid" },
        applicationDeadline: { kind: "unknown", reasonCode: "stored_offer_time_invalid" },
      });
    // A missing value is not the JSON text `null`.
    expect(
      readable({
        ...row,
        valid_time_json: null as never,
        application_deadline_json: null as never,
      }),
    ).toMatchObject({
      validTime: { kind: "unknown", reasonCode: "stored_offer_time_invalid" },
      applicationDeadline: { kind: "unknown", reasonCode: "stored_offer_time_invalid" },
    });
  });

  test("an offer whose quantities cannot be read is withheld with offer_terms_unreadable", () => {
    const withheld: StoredConversionOffer = {
      readable: false,
      withheld: {
        offerRef: "offer:synthetic@v1",
        offerId: "offer:synthetic",
        version: "v1",
        sourceProgramRef: "program:a",
        reasonCode: OFFER_TERMS_UNREADABLE,
      },
    };
    expect(OFFER_TERMS_UNREADABLE).toBe("offer_terms_unreadable");
    // A coefficient BigInt cannot read, one that is not canonical, a negative
    // or oversized scale, and a maximum with only one of its two columns.
    for (const damaged of [
      { minimum_coefficient: "1,000" },
      { minimum_coefficient: "" },
      { increment_coefficient: "1e3" },
      { increment_coefficient: "0.5", increment_scale: 0 },
      { increment_coefficient: "10", increment_scale: 1 },
      { minimum_scale: -1 },
      { minimum_scale: 4097 },
      { maximum_per_request_coefficient: "abc", maximum_per_request_scale: 0 },
      { maximum_per_request_coefficient: "5000", maximum_per_request_scale: null },
      { maximum_per_request_coefficient: null, maximum_per_request_scale: 0 },
      // A rounding scale whose power of ten BigInt cannot hold, an unknown
      // rounding mode, and a processing delay past the domain's bound.
      { rounding_scale: 2_000_000_000 },
      { rounding_scale: 4097 },
      { rounding_mode: "nearest" },
      { processing_days: 3651 },
    ] satisfies Partial<ConversionOfferSqlRow>[])
      expect(conversionOffer({ ...offerRow, ...damaged })).toEqual(withheld);
    // A fee list that is not JSON, not a list, or holds anything but quantities.
    for (const fixed_fees_json of [
      "",
      "not json",
      "{}",
      "null",
      '[{"unitRef":"JPY","value":{"status":"exact","value":{"coefficient":"x","scale":0},"normalizationVersion":"decimal-v1"}}]',
      '[{"unitRef":"JPY"}]',
      JSON.stringify(Array.from({ length: 21 }, () => FEE)),
      null as never,
    ])
      expect(conversionOffer({ ...offerRow, fixed_fees_json })).toEqual(withheld);
    // Readable values still read: a maximum, a fee list, a decimal step and the
    // domain's largest rounding scale and processing delay.
    const offer = readable({
      ...offerRow,
      increment_coefficient: "5",
      increment_scale: 1,
      maximum_per_request_coefficient: "5000",
      maximum_per_request_scale: 0,
      fixed_fees_json: JSON.stringify([FEE]),
      rounding_scale: 4096,
      processing_days: 3650,
    });
    expect(offer.increment).toEqual({ coefficient: "5", scale: 1 });
    expect(offer.maximumPerRequest).toEqual({ coefficient: "5000", scale: 0 });
    expect(offer.fixedFees).toEqual([FEE]);
    expect(offer.rounding).toEqual({ scale: 4096, mode: "down" });
    expect(offer.processingDays).toBe(3650);
  });
});

describe("reward reader", () => {
  const executor = (rows: unknown[]): SqlExecutor => ({
    all: <T>(_sql: string, _args: readonly unknown[]) => Promise.resolve(rows as T[]),
    first: <T>() => Promise.resolve(null as T | null),
  });

  test("a withheld offer does not stop the page: the other offers are still read", async () => {
    const reader = createRewardReader(
      executor([
        { ...offerRow, offer_id: "offer:a" },
        { ...offerRow, offer_id: "offer:b", minimum_coefficient: "one thousand" },
        { ...offerRow, offer_id: "offer:c", fixed_fees_json: "[" },
        { ...offerRow, offer_id: "offer:d" },
      ]),
    );
    const offers = await reader.offers({ offset: 0 });
    expect(offers.rows.map((offer) => offer.offerId)).toEqual(["offer:a", "offer:d"]);
    expect(offers.withheld).toEqual([
      {
        offerRef: "offer:b@v1",
        offerId: "offer:b",
        version: "v1",
        sourceProgramRef: "program:a",
        reasonCode: "offer_terms_unreadable",
      },
      {
        offerRef: "offer:c@v1",
        offerId: "offer:c",
        version: "v1",
        sourceProgramRef: "program:a",
        reasonCode: "offer_terms_unreadable",
      },
    ]);
    expect(offers.coverage).toEqual({
      limit: REWARD_PAGE_LIMIT,
      truncated: false,
      nextOffset: null,
    });
  });

  test("only published claims are visible and only the newest per slot is current", () => {
    expect(CURRENT_REWARD_BUCKETS_SQL).toContain("JOIN published_parse_runs");
    expect(CURRENT_REWARD_BUCKETS_SQL).toContain("row_number() OVER(PARTITION BY");
    expect(CURRENT_REWARD_BUCKETS_SQL).toContain("WHERE r.rank=1");
  });

  /** A page the reader answers, failing the test on a refusal. */
  const listed = (answer: RewardHoldingsPage | RewardHoldingTooLarge): RewardHoldingsPage => {
    if ("refused" in answer) throw new Error(answer.refused);
    return answer;
  };
  /** Bucket `index` of holding number `seq`, as the holdings page query numbers holdings. */
  const bucketOf = (seq: number, index: number) => ({
    ...bucketRow,
    id: seq * 1000 + index,
    holding_ref: `program:synthetic:holding-${String(seq).padStart(3, "0")}`,
    bucket_ref: `program:synthetic:holding-${String(seq).padStart(3, "0")}:slot-${String(index).padStart(3, "0")}`,
    holding_seq: seq,
  });
  /** The rows the page query returns for holdings `seqs`, each with `buckets(seq)` buckets. */
  const pageRows = (seqs: number[], buckets: (seq: number) => number) =>
    seqs
      .flatMap((seq) => Array.from({ length: buckets(seq) }, (_, index) => bucketOf(seq, index)))
      .slice(0, REWARD_HOLDINGS_BUCKET_BOUND + 1);
  const range = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, index) => from + index);

  test("the holdings page query numbers holdings and bounds the page by holdings and bucket rows", () => {
    expect(CURRENT_REWARD_HOLDINGS_PAGE_SQL).toContain(
      "dense_rank() OVER(ORDER BY b.program_id,b.holding_ref) AS holding_seq",
    );
    expect(CURRENT_REWARD_HOLDINGS_PAGE_SQL).toContain(
      `holding_seq > ?3 AND holding_seq <= ?3 + ${REWARD_HOLDINGS_PAGE_LIMIT + 1}`,
    );
    expect(CURRENT_REWARD_HOLDINGS_PAGE_SQL).toContain(`LIMIT ${REWARD_HOLDINGS_BUCKET_BOUND + 1}`);
    // The bucket-row page the Processor's capture reads is unchanged.
    expect(CURRENT_REWARD_BUCKETS_SQL).toContain(`LIMIT ${REWARD_PAGE_LIMIT + 1} OFFSET ?3`);
  });

  test("buckets group into one holding and a qualification bucket stays outside it", async () => {
    const reader = createRewardReader(
      executor([
        { ...bucketRow, holding_seq: 1 },
        {
          ...bucketRow,
          id: 2,
          bucket_ref: "program:synthetic:slot-1",
          bucket_kind: "qualification",
          quantity_coefficient: "100",
          observed_expiry_json: null,
          holding_seq: 1,
        },
      ]),
    );
    const result = listed(await reader.holdings({ offset: 0 }));
    expect(result.rows).toHaveLength(1);
    const view = result.rows[0]!;
    expect(view.holding.buckets.map((bucket) => bucket.bucketRef)).toEqual([
      "program:synthetic:slot-0",
    ]);
    expect(view.qualification).toHaveLength(1);
    expect(view.qualification[0]!.consumable).toBe(false);
    expect(view.observedAt["program:synthetic:slot-0"]).toBe("2026-09-08T00:00:00.000Z");
    expect(result.coverage).toEqual({
      limit: REWARD_HOLDINGS_PAGE_LIMIT,
      truncated: false,
      nextOffset: null,
    });
    expect(result.stoppedBy).toBeNull();
  });

  test("a full page lists whole holdings and continues at the next holding", async () => {
    // One holding past the page tells that holdings follow; it is not listed.
    const rows = pageRows(range(11, 11 + REWARD_HOLDINGS_PAGE_LIMIT), () => 3);
    const result = listed(await createRewardReader(executor(rows)).holdings({ offset: 10 }));
    expect(result.rows).toHaveLength(REWARD_HOLDINGS_PAGE_LIMIT);
    expect(result.rows.every((view) => view.holding.buckets.length === 3)).toBe(true);
    expect(result.rows.at(-1)!.holding.holdingRef).toBe(
      `program:synthetic:holding-${String(10 + REWARD_HOLDINGS_PAGE_LIMIT).padStart(3, "0")}`,
    );
    expect(result.coverage).toEqual({
      limit: REWARD_HOLDINGS_PAGE_LIMIT,
      truncated: true,
      nextOffset: 10 + REWARD_HOLDINGS_PAGE_LIMIT,
    });
    expect(result.stoppedBy).toBe("limit");
  });

  test("the last page lists its holdings whole and continues nowhere", async () => {
    const rows = pageRows(range(1, 3), (seq) => seq * 2);
    const result = listed(await createRewardReader(executor(rows)).holdings({ offset: 0 }));
    expect(result.rows.map((view) => view.holding.buckets.length)).toEqual([2, 4, 6]);
    expect(result.coverage).toEqual({
      limit: REWARD_HOLDINGS_PAGE_LIMIT,
      truncated: false,
      nextOffset: null,
    });
    expect(result.stoppedBy).toBeNull();
  });

  test("a page ends before a holding the bucket bound would cut, never listing part of it", async () => {
    // Holding 2 has 150 buckets and holding 3 has 60: the query's rows stop
    // inside holding 3, so the page ends after holding 2.
    const rows = pageRows([1, 2, 3], (seq) => (seq === 1 ? 1 : seq === 2 ? 150 : 60));
    expect(rows).toHaveLength(REWARD_HOLDINGS_BUCKET_BOUND + 1);
    const result = listed(await createRewardReader(executor(rows)).holdings({ offset: 0 }));
    expect(result.rows.map((view) => view.holding.buckets.length)).toEqual([1, 150]);
    expect(result.coverage).toEqual({
      limit: REWARD_HOLDINGS_PAGE_LIMIT,
      truncated: true,
      nextOffset: 2,
    });
    expect(result.stoppedBy).toBe("walk");
  });

  test("a holding with exactly the bound's buckets is listed whole", async () => {
    const rows = pageRows([1], () => REWARD_HOLDINGS_BUCKET_BOUND);
    const result = listed(await createRewardReader(executor(rows)).holdings({ offset: 0 }));
    expect(result.rows[0]!.holding.buckets).toHaveLength(REWARD_HOLDINGS_BUCKET_BOUND);
    expect(result.coverage.truncated).toBe(false);
  });

  test("a holding whose buckets alone pass the bound is refused, not cut", async () => {
    const rows = pageRows([4], () => REWARD_HOLDINGS_BUCKET_BOUND + 5);
    expect(await createRewardReader(executor(rows)).holdings({ offset: 3 })).toEqual({
      refused: "holding_too_large",
      bucketBound: REWARD_HOLDINGS_BUCKET_BOUND,
    });
  });
});

test("unsupported stored kinds become unclassified while preserving quantity, expiry and source refs", () => {
  for (const kind of ["unclassified", "future-provider-enum", "", "status-like-unknown"]) {
    const mapped = rewardBucket({ ...bucketRow, bucket_kind: kind });
    expect(mapped.kind).toBe("unclassified");
    expect(mapped.quantity).toEqual(rewardBucket(bucketRow).quantity);
    expect(mapped.observedExpiry).toEqual(rewardBucket(bucketRow).observedExpiry);
    expect(mapped.sourceFactRefs).toEqual(["balance:11"]);
  }
});

test("the legacy reader preserves unknown kinds as holding buckets rather than qualification measures", async () => {
  const reader = createRewardReader({
    all: <T>() =>
      Promise.resolve([
        { ...bucketRow, bucket_kind: "future-provider-enum", holding_seq: 1 },
        {
          ...bucketRow,
          id: 2,
          bucket_ref: "program:synthetic:undated",
          bucket_kind: "unclassified",
          observed_expiry_json: null,
          holding_seq: 1,
        },
      ] as T[]),
    first: <T>() => Promise.resolve(null as T | null),
  });
  const result = await reader.holdings({ offset: 0 });
  if ("refused" in result) throw new Error(result.refused);
  expect(result.rows[0]!.holding.buckets).toHaveLength(2);
  expect(result.rows[0]!.holding.buckets.map((bucket) => bucket.kind)).toEqual([
    "unclassified",
    "unclassified",
  ]);
  expect(result.rows[0]!.qualification).toEqual([]);
});
