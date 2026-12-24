// What one holding would become under each stored exchange offer.
//
// A candidate is a what-if over the quantity the provider reports now, never
// an exchange and never a confirmed entitlement: the application, the
// destination account and the provider's own exceptions are not observed here,
// so no state says "confirmed".
import { coversApplicationDay, deadlinePassed, simulateConversion } from "./reward-conversion.ts";
import {
  availableForOffer,
  type ConversionOffer,
  type MembershipState,
  type RewardBucket,
  type RewardHolding,
} from "./rewards.ts";
import {
  addDays,
  daysFromCivil,
  formatLocalDate,
  parseLocalDate,
  periodBounds,
  type TemporalValue,
} from "./time.ts";
import { decimalToString } from "./values.ts";

export const EXCHANGE_CANDIDATE_STATES = [
  /** The quantity is computed; every code in `reasonCodes` is still to be checked. */
  "conditional",
  /** The stored terms refuse this quantity or this day. */
  "not-possible",
  /** An input is missing or unconfirmed, so no quantity is given. */
  "not-computed",
] as const;
export type ExchangeCandidateState = (typeof EXCHANGE_CANDIDATE_STATES)[number];

/** What the provider asks for that Kogane does not observe, as closed codes. */
export const EXCHANGE_CONDITIONS = [
  "destination_member_number_required",
  "au_mobile_contract_required",
  "corporate_card_excluded",
  "airline_card_points_excluded",
  "receipt_step_required",
  "account_link_required",
  "once_a_day",
  "smbc_ana_card_uses_another_route",
  "ana_jcb_card_uses_another_route",
  "waon_6900_card_only",
  "docomo_business_members_excluded",
  "cannot_be_cancelled",
  /** The offer names an eligibility policy this list does not describe. */
  "conditions_not_recorded",
] as const;
export type ExchangeCondition = (typeof EXCHANGE_CONDITIONS)[number];

const J_POINT_CONDITIONS: readonly ExchangeCondition[] = [
  "destination_member_number_required",
  "corporate_card_excluded",
];

/** The conditions of each eligibility policy, as docs/sources quotes them. */
const CONDITIONS_BY_POLICY = new Map<string, readonly ExchangeCondition[]>([
  [
    "policy:j-point:ana-mileage-club:eligibility",
    [
      ...J_POINT_CONDITIONS,
      "airline_card_points_excluded",
      "ana_jcb_card_uses_another_route",
      "cannot_be_cancelled",
    ],
  ],
  ["policy:j-point:bic-camera:eligibility", J_POINT_CONDITIONS],
  [
    "policy:j-point:d-point:eligibility",
    [...J_POINT_CONDITIONS, "docomo_business_members_excluded"],
  ],
  [
    "policy:j-point:delta-skymiles:eligibility",
    [...J_POINT_CONDITIONS, "airline_card_points_excluded"],
  ],
  [
    "policy:j-point:jal-mileage-bank:eligibility",
    [...J_POINT_CONDITIONS, "airline_card_points_excluded"],
  ],
  ["policy:j-point:joshin:eligibility", J_POINT_CONDITIONS],
  [
    "policy:j-point:nanaco:eligibility",
    [...J_POINT_CONDITIONS, "receipt_step_required", "cannot_be_cancelled"],
  ],
  ["policy:j-point:ponta:eligibility", ["au_mobile_contract_required", "corporate_card_excluded"]],
  ["policy:j-point:rakuten:eligibility", J_POINT_CONDITIONS],
  [
    "policy:j-point:waon-point:eligibility",
    [...J_POINT_CONDITIONS, "waon_6900_card_only", "receipt_step_required", "cannot_be_cancelled"],
  ],
  [
    "policy:v-point:ana-mileage-club:eligibility",
    [
      "destination_member_number_required",
      "smbc_ana_card_uses_another_route",
      "cannot_be_cancelled",
    ],
  ],
  [
    "policy:v-point:paypay-points:eligibility",
    ["account_link_required", "once_a_day", "cannot_be_cancelled"],
  ],
]);

export interface ExchangeCandidate {
  offerId: string;
  version: string;
  destinationProgramRef: string;
  fromUnitRef: string;
  toUnitRef: string;
  /** Units received for each `from` units used, as the provider states them. */
  ratio: { from: string; to: string };
  minimum: string;
  increment: string;
  maximumPerRequest: string | null;
  state: ExchangeCandidateState;
  /** Exact decimal text in `fromUnitRef`, `toUnitRef`, `fromUnitRef`; null unless `conditional`. */
  use: string | null;
  receive: string | null;
  remainder: string | null;
  /** Counted buckets of unconfirmed kind, taken as ordinary points. */
  assumedBucketRefs: string[];
  /** The holding's buckets the quantity leaves out; every other one is counted. */
  excluded: { bucketRef: string; reasonCode: string }[];
  /**
   * The earliest expiry the provider displays on a counted bucket, to compare
   * with the application day.
   */
  earliestDisplayedExpiry: TemporalValue | null;
  /** The application day plus the late end of the arrival the provider states; an estimate. */
  creditExpectedBy: string | null;
  /** What limits or qualifies this quantity. */
  reasonCodes: string[];
  /** What the provider requires and Kogane cannot check. */
  conditions: ExchangeCondition[];
  evidenceRefs: string[];
}

/** The exclusions an offer's own terms decide, whatever the bucket holds. */
const EXCLUDED_BY_TERMS = new Set([
  "bucket_kind_not_eligible",
  "restriction_not_eligible",
  "not_consumable",
]);

/** A membership the offer asks for and no provider claim establishes. */
const MEMBERSHIP_UNCONFIRMED = ["membership_out_of_scope", "membership_self_reported"];

const NOT_POSSIBLE = new Set([
  "no_eligible_bucket",
  "below_minimum",
  "offer_not_valid_at_clock",
  "application_deadline_passed",
]);

/** The first and last day a displayed expiry can mean: a month display is any of its days. */
function expiryDays(value: TemporalValue | null): { first: number; last: number } | null {
  if (value?.kind === "period") {
    const bounds = periodBounds(value);
    return bounds === null
      ? null
      : { first: daysFromCivil(bounds.start), last: daysFromCivil(bounds.endExclusive) - 1 };
  }
  if (value?.kind !== "local-date") return null;
  const date = parseLocalDate(value.value);
  if (date === null) return null;
  const day = daysFromCivil(date);
  return { first: day, last: day };
}

/**
 * The buckets an offer may draw on. A bucket of unconfirmed kind is counted as
 * an ordinary one only when no bucket of a confirmed kind is accepted: a
 * programme can report a total beside its parts, and counting both would count
 * the same points twice.
 */
function countedBuckets(
  buckets: readonly RewardBucket[],
  offer: ConversionOffer,
  membership: readonly MembershipState[],
) {
  const confirmed = availableForOffer(buckets, offer, membership);
  if (confirmed.excluded.length < buckets.length) return { eligibility: confirmed, assumed: [] };
  const assumed = availableForOffer(
    buckets.map((bucket) =>
      bucket.kind === "unclassified" ? { ...bucket, kind: "regular" as const } : bucket,
    ),
    offer,
    membership,
  );
  const left = new Set(assumed.excluded.map((row) => row.bucketRef));
  return {
    eligibility: assumed,
    assumed: buckets
      .filter((bucket) => bucket.kind === "unclassified" && !left.has(bucket.bucketRef))
      .map((bucket) => bucket.bucketRef),
  };
}

/** One offer applied to one holding on `appliedOn`, a civil date in `zone`. */
export function exchangeCandidate(
  holding: RewardHolding,
  offer: ConversionOffer,
  membership: readonly MembershipState[],
  appliedOn: string,
  zone: string,
): ExchangeCandidate {
  const { eligibility, assumed } = countedBuckets(holding.buckets, offer, membership);
  const left = new Set(eligibility.excluded.map((row) => row.bucketRef));
  const counted = holding.buckets.filter((bucket) => !left.has(bucket.bucketRef));
  const refusedByTerms =
    eligibility.excluded.length > 0 &&
    eligibility.excluded.every((row) => EXCLUDED_BY_TERMS.has(row.reasonCode));
  const plan = simulateConversion(offer, eligibility.eligible);
  const reasons = new Set<string>([
    ...(assumed.length > 0 ? ["bucket_kind_assumed_regular"] : []),
    ...(counted.length > 0 ? [] : [refusedByTerms ? "no_eligible_bucket" : "holding_not_read"]),
    ...(counted.length > 0 && left.size > 0 ? ["some_buckets_excluded"] : []),
    // An unconfirmed kind is said by the codes above, for the buckets it left out.
    ...eligibility.uncertaintyCodes.filter((code) => code !== "bucket_kind_unclassified"),
    ...plan.reasonCodes.filter(
      // Said by the eligibility check, or true of every candidate.
      // An empty selection sums to zero, which is not a balance below the minimum.
      (code) =>
        code !== "offer_not_verified" &&
        code !== "credit_is_not_the_application" &&
        (counted.length > 0 || code !== "below_minimum"),
    ),
  ]);
  // The route search's own judgement of a day: a validity or deadline that
  // establishes no answer is a reason, never "in force".
  const applied = parseLocalDate(appliedOn);
  const valid = coversApplicationDay(offer.validTime, appliedOn, zone);
  const passed =
    applied === null
      ? null
      : deadlinePassed(offer.applicationDeadline, daysFromCivil(applied), zone);
  if (valid === false) reasons.add("offer_not_valid_at_clock");
  if (passed === true) reasons.add("application_deadline_passed");
  if (valid === null || passed === null) reasons.add("offer_period_unknown");
  if (offer.sharedQuotaRef !== null) reasons.add("quota_use_unknown");
  if (offer.fixedFees.length > 0 || offer.variableFeePolicyRef !== null) reasons.add("fee_applies");

  let earliestDisplayedExpiry: TemporalValue | null = null;
  let earliestDay = Number.POSITIVE_INFINITY;
  for (const { observedExpiry } of counted) {
    const days = expiryDays(observedExpiry);
    if (days === null) {
      reasons.add("displayed_expiry_unknown");
      continue;
    }
    if (applied !== null && days.last < daysFromCivil(applied)) reasons.add("deadline_passed");
    if (days.first < earliestDay) {
      earliestDay = days.first;
      earliestDisplayedExpiry = observedExpiry;
    }
  }

  const codes = [...reasons];
  const state: ExchangeCandidateState = codes.some((code) => NOT_POSSIBLE.has(code))
    ? "not-possible"
    : plan.feasible &&
        counted.length > 0 &&
        !reasons.has("offer_period_unknown") &&
        !MEMBERSHIP_UNCONFIRMED.some((code) => reasons.has(code))
      ? "conditional"
      : "not-computed";
  const amount = (value: (typeof plan)["use"]): string | null =>
    state === "conditional" && value.value.status === "exact"
      ? decimalToString(value.value.value)
      : null;
  return {
    offerId: offer.offerId,
    version: offer.version,
    destinationProgramRef: offer.destinationProgramRef,
    fromUnitRef: offer.fromUnitRef,
    toUnitRef: offer.toUnitRef,
    ratio: { from: offer.ratio.denominator, to: offer.ratio.numerator },
    minimum: decimalToString(offer.minimum),
    increment: decimalToString(offer.increment),
    maximumPerRequest:
      offer.maximumPerRequest === null ? null : decimalToString(offer.maximumPerRequest),
    state,
    use: amount(plan.use),
    receive: amount(plan.receive),
    remainder: amount(plan.remainder),
    assumedBucketRefs: assumed,
    excluded: eligibility.excluded,
    earliestDisplayedExpiry,
    creditExpectedBy:
      state === "conditional" && applied !== null
        ? formatLocalDate(addDays(applied, offer.processingDays))
        : null,
    reasonCodes: codes,
    conditions: [
      ...(CONDITIONS_BY_POLICY.get(offer.eligibilityPolicyRef) ?? ["conditions_not_recorded"]),
    ],
    evidenceRefs: offer.evidenceRefs,
  };
}

/** The first day a stored validity names; null when it names none. */
function startDay(offer: ConversionOffer): string | null {
  const { validTime } = offer;
  if (validTime.kind === "open-ended") return validTime.start;
  if (validTime.kind === "local-date") return validTime.value;
  if (validTime.kind !== "period") return null;
  const bounds = periodBounds(validTime);
  return bounds === null ? null : formatLocalDate(bounds.start);
}

/**
 * The stored versions of one offer that can speak for `day`. A changed page is
 * a new version that starts later, and nothing ends the older row, so among
 * the versions in force the latest start replaces the others. With none in
 * force the latest start is kept to say so. Two versions with the same latest
 * start, or a start that cannot be read, leave no single answer: all are kept
 * and `exchangeCandidates` computes none of them.
 */
function versionsOn(versions: readonly ConversionOffer[], day: string, zone: string) {
  const inForce = versions.filter(
    (offer) => coversApplicationDay(offer.validTime, day, zone) !== false,
  );
  const pool = inForce.length > 0 ? inForce : versions;
  const starts = pool.map(startDay);
  if (starts.some((start) => start === null)) return pool;
  const latest = starts.reduce((a, b) => (a! > b! ? a : b));
  return pool.filter((_, index) => starts[index] === latest);
}

/** Every offer that starts from the holding's own unit, each on its own. */
export function exchangeCandidates(
  holding: RewardHolding,
  offers: readonly ConversionOffer[],
  membership: readonly MembershipState[],
  appliedOn: string,
  zone: string,
): ExchangeCandidate[] {
  const own = membership.filter(
    (state) => state.programId === holding.programId && state.holdingRef === holding.holdingRef,
  );
  const byOffer = new Map<string, ConversionOffer[]>();
  for (const offer of offers) {
    if (offer.sourceProgramRef !== holding.programId || offer.fromUnitRef !== holding.unitRef)
      continue;
    byOffer.set(offer.offerId, [...(byOffer.get(offer.offerId) ?? []), offer]);
  }
  return [...byOffer.values()].flatMap((versions) => {
    const current = versionsOn(versions, appliedOn, zone);
    return current.map((offer) => {
      const candidate = exchangeCandidate(holding, offer, own, appliedOn, zone);
      return current.length === 1
        ? candidate
        : {
            ...candidate,
            state: "not-computed" as const,
            use: null,
            receive: null,
            remainder: null,
            creditExpectedBy: null,
            reasonCodes: [...candidate.reasonCodes, "offer_version_not_selected"],
          };
    });
  });
}
