import { describe, expect, test } from "bun:test";
import { exchangeCandidate, exchangeCandidates } from "../src/reward-exchange.ts";
import type { BucketKind, ConversionOffer, RewardBucket, RewardHolding } from "../src/rewards.ts";
import type { TemporalValue } from "../src/time.ts";
import { absentQuantity, decimalLiteral, exactQuantity } from "../src/values.ts";

const FROM = "points:synthetic-from";
const TODAY = "2030-06-10";
const ZONE = "Asia/Tokyo";
const day = (value: string): TemporalValue => ({
  kind: "local-date",
  value,
  zone: ZONE,
  basis: "provider",
});

const OFFER: ConversionOffer = {
  offerId: "offer:synthetic",
  version: "v1",
  sourceProgramRef: "program:synthetic",
  destinationProgramRef: "program:synthetic-to",
  fromUnitRef: FROM,
  toUnitRef: "points:synthetic-to",
  ratio: { numerator: "7", denominator: "10" },
  minimum: decimalLiteral("1000"),
  increment: decimalLiteral("1"),
  maximumPerRequest: null,
  sharedQuotaRef: null,
  fixedFees: [],
  variableFeePolicyRef: null,
  eligibilityPolicyRef: "policy:j-point:rakuten:eligibility",
  eligibleBucketKinds: ["regular", "time-limited"],
  eligibleRestrictionRefs: [],
  eligibleTiers: null,
  validTime: { kind: "open-ended", start: "2030-01-01", zone: ZONE },
  applicationDeadline: null,
  processingPolicyRef: "policy:synthetic:arrival",
  processingDays: 21,
  roundingPolicyRef: "policy:synthetic:rounding",
  rounding: { scale: 0, mode: "up" },
  cancellationPolicyRef: null,
  evidenceRefs: ["docs/sources/synthetic.md", "https://example.test/terms"],
  verification: "verified",
};

function bucket(
  id: string,
  kind: BucketKind,
  amount: string | null,
  more: Partial<RewardBucket> = {},
): RewardBucket {
  return {
    bucketRef: id,
    programId: "program:synthetic",
    holdingRef: "holding:synthetic",
    kind,
    restrictionRefs: [],
    quantity:
      amount === null
        ? absentQuantity(FROM, "unparsed", "synthetic_unparsed")
        : exactQuantity(FROM, decimalLiteral(amount)),
    observedExpiry: null,
    observedAt: day(TODAY),
    sourceFactRefs: ["balance:1"],
    ...more,
  };
}
const holding = (...buckets: RewardBucket[]): RewardHolding => ({
  holdingRef: "holding:synthetic",
  programId: "program:synthetic",
  unitRef: FROM,
  buckets,
});
const run = (buckets: RewardBucket[], offer: Partial<ConversionOffer> = {}) =>
  exchangeCandidate(holding(...buckets), { ...OFFER, ...offer }, [], TODAY, ZONE);

describe("exchangeCandidate", () => {
  test("applies the terms to the buckets it accepts and rounds as stated", () => {
    const answer = run([
      bucket("a", "time-limited", "1001", { observedExpiry: day("2030-08-31") }),
      bucket("b", "time-limited", "500", { observedExpiry: day("2030-07-31") }),
    ]);
    expect(answer).toMatchObject({
      state: "conditional",
      ratio: { from: "10", to: "7" },
      use: "1501",
      receive: "1051",
      remainder: "0",
      assumedBucketRefs: [],
      creditExpectedBy: "2030-07-01",
      earliestDisplayedExpiry: { value: "2030-07-31" },
      reasonCodes: [],
      conditions: ["destination_member_number_required", "corporate_card_excluded"],
    });
  });

  test("an unconfirmed kind is counted only as a named assumption", () => {
    const answer = run([bucket("total", "unclassified", "1200")]);
    expect(answer).toMatchObject({
      state: "conditional",
      use: "1200",
      receive: "840",
      assumedBucketRefs: ["total"],
      reasonCodes: ["bucket_kind_assumed_regular", "displayed_expiry_unknown"],
    });
  });

  test("a total beside its parts is not counted a second time", () => {
    const answer = run([
      bucket("total", "unclassified", "3000"),
      bucket("part", "regular", "2000", { observedExpiry: day("2031-01-01") }),
    ]);
    expect(answer).toMatchObject({
      use: "2000",
      assumedBucketRefs: [],
      excluded: [{ bucketRef: "total", reasonCode: "bucket_kind_unclassified" }],
      reasonCodes: ["some_buckets_excluded"],
    });
  });

  test("restricted, pending and qualification amounts never enter the quantity", () => {
    const answer = run([
      bucket("store", "restricted", "9000", { restrictionRefs: ["restriction:store"] }),
      bucket("pending", "pending-award", "9000"),
      bucket("status", "qualification", "9000"),
    ]);
    expect(answer).toMatchObject({ state: "not-possible", use: null });
    expect(answer.reasonCodes).toEqual(["no_eligible_bucket"]);
    expect(answer.excluded).toHaveLength(3);
  });

  test("a holding nobody read is not a refusal below the minimum", () => {
    const other = {
      ...bucket("a", "regular", "5000"),
      quantity: exactQuantity("points:other", decimalLiteral("5000")),
    };
    for (const buckets of [[], [other]]) {
      const answer = run(buckets);
      expect(answer).toMatchObject({ state: "not-computed", use: null });
      expect(answer.reasonCodes).toEqual(["holding_not_read"]);
    }
  });

  test("a tier no provider claim establishes gives no quantity", () => {
    const answer = run([bucket("a", "regular", "5000")], { eligibleTiers: ["gold"] });
    expect(answer).toMatchObject({ state: "not-computed", use: null });
    expect(answer.reasonCodes).toContain("membership_out_of_scope");
  });

  test("a later version replaces the older one from the day it starts", () => {
    const held = holding(bucket("a", "regular", "5000"));
    const version = (name: string, start: string, numerator: string): ConversionOffer => ({
      ...OFFER,
      version: name,
      ratio: { numerator, denominator: "10" },
      validTime: { kind: "open-ended", start, zone: ZONE },
    });
    const first = version("v1", "2030-01-01", "7");
    const next = version("v2", "2030-06-10", "5");
    const later = version("v3", "2030-06-11", "3");
    const answer = (offers: ConversionOffer[]) =>
      exchangeCandidates(held, offers, [], TODAY, ZONE).map((row) => [
        row.version,
        row.state,
        row.receive,
      ]);
    expect(answer([first, next, later])).toEqual([["v2", "conditional", "2500"]]);
    expect(answer([later])).toEqual([["v3", "not-possible", null]]);
    // Two versions from the same day: neither is picked.
    const tie = exchangeCandidates(held, [first, { ...first, version: "v1b" }], [], TODAY, ZONE);
    expect(tie.map((row) => [row.state, row.receive])).toEqual([
      ["not-computed", null],
      ["not-computed", null],
    ]);
    expect(tie[0]!.reasonCodes).toContain("offer_version_not_selected");
  });

  test("below the minimum is refused without a quantity", () => {
    const answer = run([bucket("a", "regular", "999")]);
    expect(answer).toMatchObject({
      state: "not-possible",
      use: null,
      receive: null,
      remainder: null,
      creditExpectedBy: null,
    });
    expect(answer.reasonCodes).toContain("below_minimum");
  });

  test("an unread quantity is not computed and is never a zero", () => {
    const answer = run([bucket("a", "regular", "5000"), bucket("b", "regular", null)]);
    expect(answer).toMatchObject({ state: "not-computed", use: null, receive: null });
    expect(answer.reasonCodes).toContain("quantity_not_exact");
  });

  test("the cap and the unit leave a remainder, and the used quota stays unknown", () => {
    const answer = run([bucket("a", "regular", "2345")], {
      increment: decimalLiteral("500"),
      minimum: decimalLiteral("500"),
      maximumPerRequest: decimalLiteral("1700"),
      sharedQuotaRef: "quota:synthetic",
    });
    expect(answer).toMatchObject({ use: "1500", receive: "1050", remainder: "845" });
    expect(answer.reasonCodes).toEqual(
      expect.arrayContaining([
        "capped_by_maximum",
        "rounded_down_to_increment",
        "quota_use_unknown",
      ]),
    );
  });

  test("a month display warns only after its last day", () => {
    const month = (value: string): TemporalValue => ({
      kind: "period",
      start: value,
      end: value,
      endExclusive: false,
      zone: ZONE,
      granularity: "month",
    });
    const current = run([bucket("a", "regular", "1000", { observedExpiry: month("2030-06") })]);
    expect(current.reasonCodes).not.toContain("deadline_passed");
    expect(current.earliestDisplayedExpiry).toEqual(month("2030-06"));
    const past = run([bucket("a", "regular", "1000", { observedExpiry: month("2030-05") })]);
    expect(past.reasonCodes).toContain("deadline_passed");
  });

  test("a day inside a bounded period and before its deadline is in force", () => {
    const answer = run([bucket("a", "regular", "5000")], {
      validTime: {
        kind: "period",
        start: "2030-06-01",
        end: "2030-06-30",
        endExclusive: false,
        zone: ZONE,
        granularity: "day",
      },
      applicationDeadline: day("2030-06-10"),
    });
    expect(answer).toMatchObject({ state: "conditional", use: "5000", receive: "3500" });
  });

  test("an offer outside its period, of unknown period or unverified gives no quantity", () => {
    const held = [bucket("a", "regular", "5000")];
    expect(
      run(held, { validTime: { kind: "open-ended", start: "2030-06-11", zone: ZONE } }),
    ).toMatchObject({ state: "not-possible", use: null });
    expect(run(held, { applicationDeadline: day("2030-06-09") })).toMatchObject({
      state: "not-possible",
      use: null,
    });
    const unknown = run(held, { validTime: { kind: "unknown", reasonCode: "synthetic" } });
    expect(unknown).toMatchObject({ state: "not-computed", use: null });
    expect(unknown.reasonCodes).toContain("offer_period_unknown");
    const unverified = run(held, { verification: "needs-rule-verification" });
    expect(unverified).toMatchObject({ state: "not-computed", use: null });
    expect(unverified.reasonCodes).toContain("rule_not_verified");
  });

  test("an eligibility policy with no recorded list says so", () => {
    expect(
      run([bucket("a", "regular", "5000")], { eligibilityPolicyRef: "policy:other" }).conditions,
    ).toEqual(["conditions_not_recorded"]);
  });

  test("only the offers of the holding's own programme and unit are candidates", () => {
    const held = holding(bucket("a", "regular", "5000"));
    const offers = [
      OFFER,
      { ...OFFER, offerId: "offer:other-program", sourceProgramRef: "program:other" },
      { ...OFFER, offerId: "offer:other-unit", fromUnitRef: "points:other" },
    ];
    expect(exchangeCandidates(held, offers, [], TODAY, ZONE).map((row) => row.offerId)).toEqual([
      "offer:synthetic",
    ]);
  });
});
