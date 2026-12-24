// Reward programme reads and a pure conversion simulation (A11).
//
// Everything under /api/v2/rewards is GET-only. Holdings and offer simulation
// read CORE. Expiry and stored simulations read the published READ snapshot
// and refuse a missing or stale one. The simulation route is a query: it
// takes an offer, a quantity and a goal and returns a plan. It writes
// nothing, contacts no provider and performs no exchange. There is no
// command route here and no route that would create one.
//
// Every quantity is reported in the programme's own unit. No reward quantity
// is converted into an asset subtotal, and a value estimate only appears when
// the caller named an offer (addendum 08 §7).
import {
  availableForOffer,
  cashLikeRedemptionEstimate,
  CONVERSION_SEARCH_RELEASE,
  findConversionPaths,
  REWARD_POLICY_RELEASE,
  simulateConversion,
  summarizeHolding,
  type ConversionOffer,
  type MembershipState,
  type Quantity,
  type RewardBucket,
} from "../../../packages/domain/src/index.ts";
import {
  CENTRAL_STORE_CAPABILITIES,
  isRewardPath,
  rewardQueryParameters,
} from "../../../packages/observation-shared/src/api-schema";
import { tokyoToday } from "../../../packages/application/src/index";
import { d1Executor } from "../../../packages/read-model/src/d1";
import {
  createRewardReader,
  OFFER_TERMS_UNREADABLE,
  type OfferPage,
  type Page,
  type RewardHoldingView,
} from "../../../packages/read-model/src/index";
import { exchangeCandidates } from "../../../packages/domain/src/reward-exchange";
import type { RewardExchange } from "../../../packages/observation-shared/src/reward-contract";
import { pagedFields } from "../../../packages/observation-shared/src/paging-contract";
import { assertMethod, HttpError, json, READ_METHODS } from "./http";
import { rewardExpiryFromRead, rewardReadContext, rewardSimulationsFromRead } from "./rewards-read";

const REWARDS_PREFIX = "/api/v2/rewards";

/**
 * The goal search's clock at `now` (epoch milliseconds): that day's civil
 * date in Asia/Tokyo (UTC+9, no daylight saving time), named with its zone
 * (ADR 0049, amendment of 2026-11-18). A UTC date is the previous Tokyo day
 * from 00:00 to 09:00 JST, and a `null` zone would let an offer of another
 * zone be judged against this date; with the zone named, such an offer's
 * validity or deadline stays a review reason (`needs_rule_verification`).
 */
function searchClock(now: number) {
  return {
    kind: "local-date",
    // The expiry window's default `from` is the same day (`tokyoToday`).
    value: tokyoToday(now),
    zone: "Asia/Tokyo",
    basis: "derived",
  } as const;
}

interface BucketDto {
  bucketRef: string;
  kind: string;
  restrictionRefs: string[];
  unitRef: string;
  quantity: Quantity;
  /** Exactly what the provider displayed, or null when it displayed nothing. */
  observedExpiry: unknown;
  observedAt: unknown;
  sourceFactRefs: string[];
}

function bucketDto(bucket: RewardBucket): BucketDto {
  return {
    bucketRef: bucket.bucketRef,
    kind: bucket.kind,
    restrictionRefs: bucket.restrictionRefs,
    unitRef: bucket.quantity.unitRef,
    quantity: bucket.quantity,
    observedExpiry: bucket.observedExpiry,
    observedAt: bucket.observedAt,
    sourceFactRefs: bucket.sourceFactRefs,
  };
}

/**
 * What the holding would become under each stored offer that starts from its
 * programme, applied today. Nothing is computed from a set of offers that was
 * not read whole, as in `/offers/simulate`.
 */
function exchangeDto(
  view: RewardHoldingView,
  membership: readonly MembershipState[],
  offers: OfferPage,
  now: number,
): RewardExchange {
  const { value: appliedOn, zone } = searchClock(now);
  if (offers.coverage.truncated)
    return { appliedOn, zone, candidates: [], reasonCode: "offer_set_too_large" };
  const candidates = exchangeCandidates(view.holding, offers.rows, membership, appliedOn, zone);
  const withheld = offers.withheld.some(
    (offer) => offer.sourceProgramRef === view.holding.programId,
  );
  return {
    appliedOn,
    zone,
    candidates,
    reasonCode: withheld
      ? OFFER_TERMS_UNREADABLE
      : candidates.length === 0
        ? "no_stored_offer"
        : null,
  };
}

function holdingDto(
  view: RewardHoldingView,
  membership: readonly MembershipState[],
  offers: OfferPage,
  now: number,
) {
  // A page lists whole holdings (ADR 0128, amendment of 2026-11-22), so the
  // totals are over every current bucket of the holding.
  const summary = summarizeHolding(view.holding, view.qualification);
  return {
    programId: view.program.programId,
    programRef: view.program.programRef,
    institutionRef: view.program.institutionRef,
    sourceId: view.sourceId,
    holdingRef: view.holding.holdingRef,
    holdingKind: view.holdingKind,
    ...(view.pointHistoryCoverage ? { pointHistoryCoverage: view.pointHistoryCoverage } : {}),
    unitRef: view.holding.unitRef,
    termsEvidenceRefs: view.program.termsEvidenceRefs,
    // The consumable quantity is in the programme's own unit and is never a
    // yen figure, even for a prepaid balance whose unit happens to be JPY.
    consumable: summary.consumable,
    byKind: summary.byKind,
    excluded: summary.excluded,
    buckets: view.holding.buckets.map(bucketDto),
    qualificationMeasures: view.qualification.map((measure) => ({
      measureRef: measure.measureRef,
      metricRef: measure.metricRef,
      quantity: measure.quantity,
      period: measure.period,
      consumable: measure.consumable,
    })),
    // Membership is keyed by programme and holding, as MEMBERSHIP_SQL ranks it
    // and `estimateExpiry` reads it: another programme's claim that names the
    // same holding reference is not this holding's.
    membership: membership
      .filter(
        (state) =>
          state.programId === view.holding.programId &&
          state.holdingRef === view.holding.holdingRef,
      )
      .map((state) => ({
        tier: state.tier,
        valid: state.valid,
        source: state.source,
        evidenceRefs: state.evidenceRefs,
      })),
    valueModel: {
      // No reward quantity joins an asset subtotal; a cash-like estimate needs
      // a named offer, which this route deliberately does not choose.
      netAssetEligible: false,
      cashLikeRedemptionEstimate: null,
      reasonCode: "no_offer_named",
    },
    exchange: exchangeDto(view, membership, offers, now),
    release: REWARD_POLICY_RELEASE,
  };
}

/** The largest `offset` the holdings route takes; above it is `invalid_offset`. */
export const REWARD_HOLDINGS_MAX_OFFSET = 1_000_000;

function offsetOf(url: Pick<URL, "searchParams">): number {
  const text = url.searchParams.get("offset") ?? "0";
  const offset = Number(text);
  if (
    !/^(0|[1-9]\d*)$/u.test(text) ||
    !Number.isSafeInteger(offset) ||
    offset > REWARD_HOLDINGS_MAX_OFFSET
  )
    throw new HttpError(400, "invalid_offset");
  return offset;
}

const QUANTITY = /^(0|[1-9]\d{0,17})(\.\d{1,6})?$/u;
const REFERENCE = /^[A-Za-z0-9][A-Za-z0-9._:@/+-]{0,127}$/u;

function reference(url: Pick<URL, "searchParams">, name: string): string | undefined {
  const value = url.searchParams.get(name);
  if (value === null) return undefined;
  if (!REFERENCE.test(value)) throw new HttpError(400, "invalid_query");
  return value;
}

function pageEnvelope<T, U>(source: Page<T>, map: (row: T) => U): Page<U> {
  return { rows: source.rows.map(map), coverage: source.coverage };
}

/**
 * Call only after the Access gate and the read-only method check. Returns null
 * when the path is not a reward route, so the caller falls through.
 */
export async function rewardsApi(request: Request, env: Env, url: URL): Promise<Response | null> {
  const path = url.pathname;
  if (path !== REWARDS_PREFIX && !path.startsWith(`${REWARDS_PREFIX}/`)) return null;
  assertMethod(request, READ_METHODS);
  return json(await readRewardRoute(env, url));
}

/**
 * One reward route's answer for this path and query: the reader both
 * `GET /api/v2/rewards/*` and `kogane.rewards.read` call (ADR 0081), with the
 * route's refusals as `HttpError`s.
 */
export async function readRewardRoute(
  env: Env,
  url: { pathname: string; searchParams: URLSearchParams },
): Promise<unknown> {
  const path = url.pathname;
  const capabilities = { ...CENTRAL_STORE_CAPABILITIES, rewardsV2: true };
  if (!isRewardPath(path)) throw new HttpError(404, "not_found");
  const allowed = rewardQueryParameters(path, capabilities);
  for (const key of url.searchParams.keys()) {
    const value = url.searchParams.get(key)!;
    if (
      !allowed.includes(key) ||
      url.searchParams.getAll(key).length !== 1 ||
      !value ||
      // A cursor is an opaque encoding of the snapshot, the instance and the
      // position (U16), so it is longer than a reference; everything else
      // keeps the reference-sized bound.
      value.length > (key === "cursor" ? 512 : 128) ||
      /[\u0000-\u001f]/u.test(value)
    )
      throw new HttpError(400, "invalid_query");
  }
  const reader = createRewardReader(d1Executor(env.DB));
  const program = reference(url, "program");

  if (path === `${REWARDS_PREFIX}/holdings`) {
    const membership = await reader.membership(program);
    const offset = offsetOf(url);
    const holdings = await reader.holdings({
      ...(program === undefined ? {} : { programId: program }),
      offset,
    });
    // A holding is never listed in part: one whose buckets alone pass a
    // page's bucket bound is refused, not cut.
    if ("refused" in holdings) throw new HttpError(413, "result_limit_exceeded");
    const { nextOffset } = holdings.coverage;
    const offers = await reader.offers({ offset: 0 });
    const now = Date.now();
    return {
      ...pageEnvelope(holdings, (view) => holdingDto(view, membership, offers, now)),
      // ADR 0128: the page counts holdings; `coverage.nextOffset` is the same
      // position, deprecated.
      ...pagedFields({
        limit: holdings.coverage.limit,
        returned: holdings.rows.length,
        next: nextOffset === null ? null : { offset: nextOffset },
        ...(holdings.stoppedBy === null ? {} : { stoppedBy: holdings.stoppedBy }),
      }),
      interpretation: {
        release: REWARD_POLICY_RELEASE,
        basis: "provider-observed",
        note: "quantities are reported in each programme's own unit",
      },
    };
  }

  if (path === `${REWARDS_PREFIX}/expiry` || path === `${REWARDS_PREFIX}/simulations`) {
    const context = await rewardReadContext(env);
    if ("unavailable" in context) throw new HttpError(503, context.unavailable);
    return path === `${REWARDS_PREFIX}/expiry`
      ? await rewardExpiryFromRead(context, url, program)
      : await rewardSimulationsFromRead(context, url);
  }

  // /offers/simulate — a pure query. No exchange is performed anywhere in this
  // service; the response is a plan plus the conditions that still need
  // checking (addendum 08 §6).
  const offerId = reference(url, "offer");
  const quantityText = url.searchParams.get("quantity");
  const unitRef = reference(url, "unit");
  const goal = reference(url, "goal");
  // A version names one stored version of the named offer, never a search.
  const version = reference(url, "version");
  const depthText = url.searchParams.get("depth");
  if ((!offerId && !goal) || (version !== undefined && !offerId))
    throw new HttpError(400, "invalid_query");
  if (quantityText === null || !QUANTITY.test(quantityText))
    throw new HttpError(400, "invalid_quantity");
  // 1 or 2 as written: `Number` alone would also read "0x2" or "1.0".
  if (depthText !== null && !/^[12]$/u.test(depthText)) throw new HttpError(400, "invalid_query");
  const depth = depthText === null ? 2 : Number(depthText);
  const offers = await reader.offers({ ...(offerId ? { offerId } : {}), offset: 0 });
  // The offer set is read once, bounded by one reader page (one row past the
  // limit reports more). Every answer carries that bound; `truncated` is never
  // true on an answer computed from offers (ADR 0049, amendment 2026-11-06).
  const offerCoverage = { limit: offers.coverage.limit, truncated: offers.coverage.truncated };
  if (offers.coverage.truncated)
    return {
      simulation: null,
      searchCoverage: "bounded",
      offerCoverage,
      // More offers are stored than one read admits. A search over the first
      // page would turn the unread offers into "no path" or a narrower list of
      // paths, so nothing is computed: refused, as the READ capture refuses
      // the same set, rather than answered from part of it (INV05).
      reasonCodes: ["offer_set_too_large"],
      release: CONVERSION_SEARCH_RELEASE,
    };
  const matching =
    version === undefined ? offers.rows : offers.rows.filter((row) => row.version === version);
  // A stored offer whose terms cannot be read is named, never computed from
  // and never dropped as if it were not stored (`offer_terms_unreadable`).
  const withheld = (
    version === undefined
      ? offers.withheld
      : offers.withheld.filter((offer) => offer.version === version)
  ).map((offer) => ({ offerRef: offer.offerRef, reasonCode: offer.reasonCode }));
  const withheldOffers = withheld.length === 0 ? {} : { withheldOffers: withheld };
  if (matching.length === 0 && withheld.length === 0)
    return {
      simulation: null,
      searchCoverage: "bounded",
      offerCoverage,
      // Nothing to simulate is not "impossible": no verified offer is stored.
      reasonCodes: ["no_stored_offer"],
      release: CONVERSION_SEARCH_RELEASE,
    };
  if (matching.length === 0)
    return {
      simulation: null,
      searchCoverage: "bounded",
      offerCoverage,
      ...withheldOffers,
      reasonCodes: [OFFER_TERMS_UNREADABLE],
      release: CONVERSION_SEARCH_RELEASE,
    };
  if (goal) {
    // The search starts from one unit: the caller's `unit`, or the single
    // source unit of the matching offers. With several, the stored offers do
    // not say which one the caller holds, and starting from the first row's
    // unit would answer for a holding nobody named (an empty `paths` that
    // reads as "no path"). Listed in code-unit order, not reader order.
    const sourceUnits = [...new Set(matching.map((row) => row.fromUnitRef))].sort();
    if (unitRef === undefined && sourceUnits.length !== 1)
      return {
        simulation: null,
        searchCoverage: "bounded",
        offerCoverage,
        sourceUnits,
        ...withheldOffers,
        reasonCodes: ["source_unit_not_selected"],
        release: CONVERSION_SEARCH_RELEASE,
      };
    const quantity = decimalQuantity(unitRef ?? sourceUnits[0]!, quantityText);
    const clock = searchClock(Date.now());
    // Every stored version is its own candidate here, named by its offerRef.
    const result = findConversionPaths(matching, { quantity, clock }, goal, {
      maxDepth: depth,
      maxCandidates: 8,
      maxExpansions: 500,
      requiredCompletionBy: null,
    });
    return {
      paths: result.paths,
      // The search is bounded by depth and candidate caps, so no path is
      // described as optimal and an unknown condition stays a candidate.
      searchCoverage: result.searchCoverage,
      offerCoverage,
      rejected: result.rejected,
      // The matching offers the search could not read, apart from `rejected`:
      // they were never examined.
      ...withheldOffers,
      // Offer examinations used against `budget.maxExpansions`, and the caps
      // that ended the search early: with a non-empty `stoppedBy`, an empty or
      // short `paths` may be the cap rather than the offers.
      expansions: result.expansions,
      stoppedBy: result.stoppedBy,
      budget: result.budget,
      // The day and zone the search was judged from: the release names the
      // traversal, not its input, so an answer names the clock it started on.
      clock,
      basis: "policy-estimated",
      release: result.release,
    };
  }
  if (matching.length + withheld.length > 1)
    return {
      simulation: null,
      offerCoverage,
      // Versions are append-only reference claims with no adoption pointer, and
      // version text has no defined order, so none of them is "the" offer: the
      // caller names one with `version` (docs/rewards.md §4). Simulating the
      // first row would answer for a version nobody chose. A version whose
      // terms cannot be read is still a stored version and is listed too.
      // `version` is absent here: with it at most one row matches.
      offerVersions: offers.offerRefs,
      ...withheldOffers,
      reasonCodes: ["offer_version_not_selected"],
      release: CONVERSION_SEARCH_RELEASE,
    };
  const offer = matching[0]!;
  return {
    simulation: simulationDto(offer, decimalQuantity(unitRef ?? offer.fromUnitRef, quantityText)),
    offerCoverage,
    release: CONVERSION_SEARCH_RELEASE,
  };
}

function simulationDto(offer: ConversionOffer, quantity: Quantity) {
  const eligibility = availableForOffer(
    [
      {
        bucketRef: "bucket:requested",
        programId: offer.sourceProgramRef,
        holdingRef: "holding:requested",
        kind: "regular",
        restrictionRefs: [],
        quantity,
        observedExpiry: null,
        observedAt: { kind: "unknown", reasonCode: "caller_supplied" },
        sourceFactRefs: [],
      },
    ],
    offer,
  );
  const plan = simulateConversion(offer, quantity);
  const estimate = cashLikeRedemptionEstimate(offer, plan);
  return {
    offerRef: plan.offerRef,
    eligibilityState: eligibility.state,
    eligibilityCodes: eligibility.uncertaintyCodes,
    use: plan.use,
    receive: plan.receive,
    remainder: plan.remainder,
    fees: plan.fees,
    feasible: plan.feasible,
    reasonCodes: plan.reasonCodes,
    basis: plan.basis,
    conditionRefs: plan.conditionRefs,
    // A value estimate exists only because the caller named this offer, and it
    // carries that offer's conditions with it.
    cashLikeRedemptionEstimate: estimate,
    performsExchange: false,
  };
}

function decimalQuantity(unitRef: string, text: string): Quantity {
  const [whole, fraction = ""] = text.split(".");
  const digits = `${whole ?? "0"}${fraction}`.replace(/^0+(?=\d)/u, "");
  const trimmed = fraction.replace(/0+$/u, "");
  const scale = trimmed.length;
  const coefficient = `${whole ?? "0"}${trimmed}`.replace(/^0+(?=\d)/u, "");
  return {
    unitRef,
    value:
      digits === ""
        ? { status: "unparsed", reasonCode: "quantity_unparsed" }
        : {
            status: "exact",
            value: coefficient === "0" ? { coefficient: "0", scale: 0 } : { coefficient, scale },
            normalizationVersion: "decimal-v1",
          },
  };
}
