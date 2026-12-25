// Pure reward conversion arithmetic and bounded route traversal.
// Contracts remain exported from rewards.ts for existing callers.
import type { ConversionOffer, ConversionPlan, MembershipState, OfferValidity } from "./rewards.ts";
import { civilDateOfInstant } from "./civil-date.ts";
import { validOpenEndedPeriodValue } from "./open-ended-period.ts";
import { CONVERSION_SEARCH_RELEASE, REWARD_POLICY_RELEASE } from "./reward-releases.ts";
import {
  civilFromDays,
  periodBounds,
  periodContainsDate,
  validTemporalValue,
  daysFromCivil,
  formatLocalDate,
  parseLocalDate,
  type CivilDate,
  type TemporalValue,
} from "./time.ts";
import {
  compareDecimals,
  divideDecimals,
  exactQuantity,
  integerDecimal,
  multiplyByRatio,
  multiplyDecimals,
  subtractDecimals,
  type Quantity,
} from "./values.ts";

/** A plan with the code that refused it, which the route search reports. */
interface PlannedConversion {
  plan: ConversionPlan;
  /** The refusal; `null` for a computed plan, feasible or not verified. */
  refusal: string | null;
}

/**
 * An infeasible plan lists the adjustments made on the way (`capped_by_maximum`,
 * `rounded_down_to_increment`, `offer_not_verified`), then the refusal.
 */
function infeasible(
  offer: ConversionOffer,
  eligible: Quantity,
  fees: readonly Quantity[],
  adjustments: readonly string[],
  refusal: string,
): PlannedConversion {
  const zero = exactQuantity(offer.fromUnitRef, integerDecimal(0));
  const plan: ConversionPlan = {
    offerRef: `${offer.offerId}@${offer.version}`,
    offerVersion: offer.version,
    use: zero,
    receive: exactQuantity(offer.toUnitRef, integerDecimal(0)),
    remainder: eligible.value.status === "exact" ? eligible : zero,
    fees: [...fees],
    feasible: false,
    reasonCodes: [...adjustments, refusal],
    basis: "policy-estimated",
    conditionRefs: conditionRefs(offer),
    release: REWARD_POLICY_RELEASE,
  };
  return { plan, refusal };
}

function conditionRefs(offer: ConversionOffer): string[] {
  return [
    offer.eligibilityPolicyRef,
    offer.processingPolicyRef,
    offer.roundingPolicyRef,
    ...(offer.cancellationPolicyRef ? [offer.cancellationPolicyRef] : []),
    ...(offer.variableFeePolicyRef ? [offer.variableFeePolicyRef] : []),
  ];
}

/**
 * One offer applied to an eligible quantity: cap first, then whole increments,
 * then the minimum. The received amount is `use × ratio` under the offer's own
 * rounding, never `eligible × ratio`: SC14's 2,500 at 1:2 yields 1,000 from
 * 2,000 used, not 1,250. The plan is an estimate; the fees and the conditions
 * that still need checking travel with it.
 */
export function simulateConversion(
  offer: ConversionOffer,
  eligibleQuantity: Quantity,
  fees: readonly Quantity[] = offer.fixedFees,
): ConversionPlan {
  return planConversion(offer, eligibleQuantity, fees).plan;
}

function planConversion(
  offer: ConversionOffer,
  eligibleQuantity: Quantity,
  fees: readonly Quantity[],
): PlannedConversion {
  if (eligibleQuantity.unitRef !== offer.fromUnitRef)
    return infeasible(offer, eligibleQuantity, fees, [], "unit_mismatch");
  if (eligibleQuantity.value.status !== "exact")
    return infeasible(offer, eligibleQuantity, fees, [], "quantity_not_exact");
  const reasonCodes: string[] = [];
  if (offer.verification !== "verified") reasonCodes.push("offer_not_verified");
  const balance = eligibleQuantity.value.value;
  let capped = balance;
  if (offer.maximumPerRequest && compareDecimals(capped, offer.maximumPerRequest) > 0) {
    capped = offer.maximumPerRequest;
    reasonCodes.push("capped_by_maximum");
  }
  // Whole increments only: `down` truncates towards zero, so a partial step is
  // never rounded up into a quantity the member does not hold.
  const steps = divideDecimals(capped, offer.increment, { scale: 0, mode: "down" });
  if (!steps.ok) return infeasible(offer, eligibleQuantity, fees, reasonCodes, steps.error.code);
  const use = multiplyDecimals(steps.value, offer.increment);
  if (compareDecimals(use, capped) < 0) reasonCodes.push("rounded_down_to_increment");
  if (compareDecimals(use, offer.minimum) < 0)
    return infeasible(offer, eligibleQuantity, fees, reasonCodes, "below_minimum");
  const received = multiplyByRatio(use, offer.ratio, offer.rounding);
  if (!received.ok) return infeasible(offer, eligibleQuantity, fees, reasonCodes, "invalid_ratio");
  // An application is not a credit: the destination quantity is what the plan
  // predicts, and only a later observation makes it a holding.
  reasonCodes.push("credit_is_not_the_application");
  const plan: ConversionPlan = {
    offerRef: `${offer.offerId}@${offer.version}`,
    offerVersion: offer.version,
    use: exactQuantity(offer.fromUnitRef, use),
    receive: exactQuantity(offer.toUnitRef, received.value),
    remainder: exactQuantity(offer.fromUnitRef, subtractDecimals(balance, use)),
    fees: [...fees],
    feasible: offer.verification === "verified",
    reasonCodes,
    basis: "policy-estimated",
    conditionRefs: conditionRefs(offer),
    release: REWARD_POLICY_RELEASE,
  };
  return { plan, refusal: null };
}

/**
 * The calendar day of a date, or of an instant in its own named zone
 * (`civilDateOfInstant`, ADR 0056), never the date its offset was written in:
 * an instant written in UTC can fall on the next Tokyo day. A zone the runtime
 * does not know establishes no day.
 */
function localDate(value: TemporalValue): CivilDate | null {
  if (value.kind === "local-date") return parseLocalDate(value.value);
  if (value.kind === "instant") {
    const date = civilDateOfInstant(value.value, value.zone);
    return date === null ? null : parseLocalDate(date);
  }
  return null;
}

// ── bounded route search ─────────────────────────────────────────────

export interface SearchBudget {
  /** At most this many hops in one plan; the first implementation compares 1-2. */
  maxDepth: number;
  /** At most this many candidate plans are kept; the search stops when exceeded. */
  maxCandidates: number;
  /** Offers examined; the search stops when this is exhausted. */
  maxExpansions: number;
  /** Deadline every hop must have completed by, if the caller has one. */
  requiredCompletionBy: TemporalValue | null;
}

export interface ConversionHop {
  offerRef: string;
  plan: ConversionPlan;
  /** Calendar day the application is made and the day the credit is expected. */
  appliedOn: string;
  creditExpectedOn: string;
}

export interface ConversionPath {
  hops: ConversionHop[];
  received: Quantity;
  fees: Quantity[];
  /** Deliberately not called "best": the search is bounded, not exhaustive. */
  optimality: "not-determined";
  reasonCodes: string[];
}

/**
 * A budget cap that left part of the bounded search unexamined: an offer not
 * examined (`max_expansions`) or a candidate or state dropped because the
 * candidate list was full (`max_candidates`). The depth cap is the search's
 * definition, not a stop, and is reported through `budget.maxDepth`.
 */
export const SEARCH_STOPS = ["max_expansions", "max_candidates"] as const;
export type SearchStop = (typeof SEARCH_STOPS)[number];

export interface ConversionSearchResult {
  paths: ConversionPath[];
  /** Always `bounded` while depth and candidate caps apply. */
  searchCoverage: "bounded" | "complete";
  rejected: { offerRef: string; reasonCode: string }[];
  /** Offer examinations used, across every hop; at most `budget.maxExpansions`. */
  expansions: number;
  /**
   * The caps that stopped the search early, in `SEARCH_STOPS` order; empty
   * when every offer was examined at every reachable state within the depth.
   * A non-empty list means "no path" or a short list may be the cap, not the
   * offers.
   */
  stoppedBy: SearchStop[];
  budget: SearchBudget;
  release: string;
}

interface SearchState {
  unitRef: string;
  quantity: Quantity;
  day: number;
  hops: ConversionHop[];
  usedOfferIds: string[];
  usedQuotaRefs: string[];
  fees: Quantity[];
}

function dayNumber(value: TemporalValue): number | null {
  const date = localDate(value);
  return date ? daysFromCivil(date) : null;
}

function dayText(day: number): string {
  return formatLocalDate(civilFromDays(day));
}

/**
 * Whole-day evidence only; an instant or unknown value proves no day. A
 * standing offer (`open-ended`) covers its first day and every later day.
 */
export function coversApplicationDay(
  value: OfferValidity,
  day: string,
  zone: string | null,
): boolean | null {
  const date = parseLocalDate(day);
  if (date === null) return null;
  if (value.kind === "open-ended") {
    if (!validOpenEndedPeriodValue(value)) return null;
    if (zone !== null && value.zone !== null && zone !== value.zone) return null;
    return day >= value.start;
  }
  if (!validTemporalValue(value) || value.kind === "unknown" || value.kind === "instant")
    return null;
  if (zone !== null && value.zone !== null && zone !== value.zone) return null;
  if (value.kind === "local-date") return value.value === day;
  return periodContainsDate(value, date);
}

/**
 * Whether applying on `day` (a calendar day in `zone`, the clock's zone) is
 * after the offer's application deadline: `false` with no deadline (`null`, a
 * standing offer), `null` when the stored deadline establishes no answer, so an
 * unestablished deadline stays a review reason and is never read as no deadline
 * (INV05). As in `compareTemporal`, a day is answered only when it lies wholly
 * before or after the deadline: a local date is its own whole day, a period
 * ends with its last day, and an instant falls inside its civil date, so the
 * day holding an instant, or a day inside a period, establishes nothing. A date
 * or period of another zone is not compared (`zone_mismatch`); a `null` zone on
 * either side is compatible, as for validity. An instant is one moment, read on
 * the application day's calendar (`civilDateOfInstant`), or on its own zone's
 * when the clock names none; a zone the runtime does not know is never read as
 * UTC. The caller's `requiredCompletionBy` is judged the same way on the
 * credit day.
 */
export function deadlinePassed(
  deadline: TemporalValue | null,
  day: number,
  zone: string | null,
): boolean | null {
  if (deadline === null) return false;
  if (!validTemporalValue(deadline) || deadline.kind === "unknown") return null;
  if (deadline.kind === "instant") {
    const date = civilDateOfInstant(deadline.value, zone ?? deadline.zone);
    const civil = date === null ? null : parseLocalDate(date);
    if (civil === null) return null;
    const instantDay = daysFromCivil(civil);
    if (day > instantDay) return true;
    return day < instantDay ? false : null;
  }
  if (zone !== null && deadline.zone !== null && zone !== deadline.zone) return null;
  if (deadline.kind === "period") {
    const bounds = periodBounds(deadline);
    if (!bounds) return null;
    if (day >= daysFromCivil(bounds.endExclusive)) return true;
    return day < daysFromCivil(bounds.start) ? false : null;
  }
  const last = dayNumber(deadline);
  return last === null ? null : day > last;
}

/** Membership uncertainty remains a review reason, never an inferred entitlement. */
function offerConditionsAt(
  offer: ConversionOffer,
  membership: readonly MembershipState[],
  day: string,
  zone: string | null,
): "offer_not_valid_at_clock" | "needs_rule_verification" | null {
  const valid = coversApplicationDay(offer.validTime, day, zone);
  if (valid === null) return "needs_rule_verification";
  if (!valid) return "offer_not_valid_at_clock";
  if (offer.eligibleTiers === null) return null;
  const established = membership.some(
    (claim) =>
      claim.programId === offer.sourceProgramRef &&
      offer.eligibleTiers!.includes(claim.tier) &&
      claim.source === "provider" &&
      coversApplicationDay(claim.valid, day, zone) === true,
  );
  return established ? null : "needs_rule_verification";
}

/**
 * Bounded search for 1..maxDepth chains of offers from a start quantity to a
 * goal unit. Remaining balance and time are part of the state, so this is not
 * a shortest-path over rates: a hop is only taken if its minimum, increment,
 * cap, rounding, eligibility and deadline all hold at the day it would be
 * applied, and the next hop cannot be applied before the previous credit is
 * expected. Re-using one offer or two offers behind the same quota inside one
 * plan is rejected, as is returning to a unit already visited, so a positive
 * cycle cannot manufacture value. The result is always `bounded`; no path is
 * called optimal. `expansions` and `stoppedBy` say whether a cap, rather than
 * the offers, ended the search.
 */
export function findConversionPaths(
  offers: readonly ConversionOffer[],
  start: { quantity: Quantity; clock: TemporalValue; membership?: readonly MembershipState[] },
  goalUnitRef: string,
  budget: SearchBudget,
): ConversionSearchResult {
  const rejected: ConversionSearchResult["rejected"] = [];
  const paths: ConversionPath[] = [];
  let expansions = 0;
  const startDay = dayNumber(start.clock);
  if (startDay === null)
    return {
      paths,
      searchCoverage: "bounded",
      rejected: [{ offerRef: "-", reasonCode: "clock_not_a_date" }],
      expansions,
      stoppedBy: [],
      budget,
      release: CONVERSION_SEARCH_RELEASE,
    };

  const stops = new Set<SearchStop>();
  const visit = (state: SearchState, visitedUnits: string[]): void => {
    if (state.hops.length >= budget.maxDepth) return;
    if (paths.length >= budget.maxCandidates) {
      stops.add("max_candidates");
      return;
    }
    for (const offer of offers) {
      if (expansions >= budget.maxExpansions) {
        stops.add("max_expansions");
        return;
      }
      expansions += 1;
      const offerRef = `${offer.offerId}@${offer.version}`;
      if (offer.fromUnitRef !== state.unitRef) continue;
      if (state.usedOfferIds.includes(offer.offerId)) {
        rejected.push({ offerRef, reasonCode: "same_offer_reuse" });
        continue;
      }
      if (offer.sharedQuotaRef && state.usedQuotaRefs.includes(offer.sharedQuotaRef)) {
        rejected.push({ offerRef, reasonCode: "shared_quota_reuse" });
        continue;
      }
      if (visitedUnits.includes(offer.toUnitRef)) {
        rejected.push({ offerRef, reasonCode: "cycle_rejected" });
        continue;
      }
      if (offer.verification !== "verified") {
        // Unknown conditions are a separate candidate, never a proven refusal.
        rejected.push({ offerRef, reasonCode: "needs_rule_verification" });
        continue;
      }
      const appliedOn = state.day;
      const zone = start.clock.kind === "unknown" ? null : start.clock.zone;
      const condition = offerConditionsAt(offer, start.membership ?? [], dayText(appliedOn), zone);
      if (condition !== null) {
        rejected.push({ offerRef, reasonCode: condition });
        continue;
      }
      const passed = deadlinePassed(offer.applicationDeadline, appliedOn, zone);
      if (passed === null) {
        rejected.push({ offerRef, reasonCode: "needs_rule_verification" });
        continue;
      }
      if (passed) {
        // The wait for an earlier hop's credit passed the deadline only when
        // the deadline is established as open on the clock's day; one already
        // passed there, or unestablished there, is the deadline itself. The
        // first hop is applied on the clock's day, so it is never a reuse.
        const openAtClock = deadlinePassed(offer.applicationDeadline, startDay, zone) === false;
        rejected.push({
          offerRef,
          reasonCode: openAtClock ? "reuse_before_credit" : "application_deadline_passed",
        });
        continue;
      }
      const creditOn = appliedOn + offer.processingDays;
      // The caller's completion deadline follows the application deadline's
      // rule on the credit day; one that establishes no answer is a review
      // reason, never read as no deadline (INV05).
      const late = deadlinePassed(budget.requiredCompletionBy, creditOn, zone);
      if (late === null) {
        rejected.push({ offerRef, reasonCode: "needs_rule_verification" });
        continue;
      }
      if (late) {
        rejected.push({ offerRef, reasonCode: "completion_after_required_by" });
        continue;
      }
      const { plan, refusal } = planConversion(offer, state.quantity, offer.fixedFees);
      if (!plan.feasible) {
        // The refusal itself, never an adjustment made on the way to it
        // (`capped_by_maximum`, `rounded_down_to_increment`). Only verified
        // offers reach this point, so a computed plan is feasible.
        rejected.push({ offerRef, reasonCode: refusal ?? "not_feasible" });
        continue;
      }
      const hop: ConversionHop = {
        offerRef,
        plan,
        appliedOn: dayText(appliedOn),
        creditExpectedOn: dayText(creditOn),
      };
      const next: SearchState = {
        unitRef: offer.toUnitRef,
        quantity: plan.receive,
        day: creditOn,
        hops: [...state.hops, hop],
        usedOfferIds: [...state.usedOfferIds, offer.offerId],
        usedQuotaRefs: offer.sharedQuotaRef
          ? [...state.usedQuotaRefs, offer.sharedQuotaRef]
          : state.usedQuotaRefs,
        fees: [...state.fees, ...plan.fees],
      };
      if (offer.toUnitRef === goalUnitRef) {
        if (paths.length < budget.maxCandidates)
          paths.push({
            hops: next.hops,
            received: next.quantity,
            fees: next.fees,
            optimality: "not-determined",
            reasonCodes: next.hops.flatMap((h) => h.plan.reasonCodes),
          });
        else stops.add("max_candidates");
      }
      visit(next, [...visitedUnits, offer.toUnitRef]);
    }
  };

  visit(
    {
      unitRef: start.quantity.unitRef,
      quantity: start.quantity,
      day: startDay,
      hops: [],
      usedOfferIds: [],
      usedQuotaRefs: [],
      fees: [],
    },
    [start.quantity.unitRef],
  );
  return {
    paths,
    searchCoverage: "bounded",
    rejected,
    expansions,
    stoppedBy: SEARCH_STOPS.filter((stop) => stops.has(stop)),
    budget,
    release: CONVERSION_SEARCH_RELEASE,
  };
}
