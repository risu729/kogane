<a id="ポイントマイル前払式残高a11"></a>

# Points, miles and prepaid balances (A11)

The current configuration enables claim promotion, READ projection and
presentation. The initial activation steps and synthetic-data tests below
describe the checks made at that time; they do not mean that
prediction/conversion simulation using real data is complete. Current status and
missing inputs are in [implementation status](current-status.md).

The scope is design-review addendum 08, "Dedicated design for points, miles and
prepaid balances", scenarios SC11–SC14 and acceptance tests
AT37/AT39/AT41/AT43–AT54. The migration is `0033_reward_buckets.sql`.

**This feature performs no actual exchange.** No command submits an application,
exchange or top-up externally, and no route can be added for one. It returns
only a breakdown of holdings, observed expiry, estimates derived from terms,
conditional simulations and conditions requiring verification.

<a id="1-何を分けているか"></a>

## 1. What stays separate

| Concept              | Stored in                                                       | Why it stays separate                                                       |
| -------------------- | --------------------------------------------------------------- | --------------------------------------------------------------------------- |
| ProgramUnit          | `reward_programs.unit_ref`                                      | The same "points" label does not make units identical across programs       |
| RewardHolding        | `reward_bucket_claims_v2.holding_ref`                           | A member account, separate from a provider display slot                     |
| EligibilityBucket    | `reward_bucket_claims_v2.bucket_kind` / `restriction_refs_json` | Buckets with different uses/expiry are not mixed into an available quantity |
| ExpiryObservation    | `reward_bucket_claims_v2.observed_expiry_json`                  | Provider-displayed expiry, in a separate column from predictions            |
| MembershipState      | `membership_state_claims`                                       | Self-reported and verified states are distinct, with applicable periods     |
| QualificationMeasure | `bucket_kind='qualification'`                                   | A non-consumable qualification measure, excluded from holdings              |
| ExpiryRule           | `expiry_rules`                                                  | Calculation family, evidence, verification state and applicability          |
| ConversionOffer      | `conversion_offers`                                             | Integer ratios; campaigns/member-specific terms are separate offers         |

Calculations use pure functions in `packages/domain/src/rewards.ts` and
`reward-conversion.ts`, which separates conversion and route search. They depend
on no database, clock or HTTP.

- `summarizeHolding(holding, qualifications)` — Totals only consumable buckets
  in the program's own unit, excluding `pending-award` and `qualification` with
  reason codes. Different units or unparsed values make the total `conflict`,
  never a smaller number (INV05).
- `availableForOffer(buckets, offer, membership, clock)` — SC13. Regular 5,000
  is eligible; restricted-use 3,000 is excluded with `bucket_kind_not_eligible`.
  When `clock` is given, it also checks the offer's validity and application
  deadline against it (`/offers/simulate` gives none). It checks the membership
  condition by tier only: some given claim names a tier in `eligibleTiers`
  (otherwise `membership_out_of_scope`; a self-reported one is
  `membership_self_reported`). The claim's programme, holding and validity
  period are not checked.
- `simulateConversion(offer, eligible, fees)` — SC14. Applies the maximum,
  rounds down to an increment, then applies the minimum, in that order. Receipt
  is "quantity used × ratio" under the offer's rounding policy. It does not
  return `2,500 × 0.5 = 1,250`.
- `estimateExpiry(rule, holding, activity, membership, clock)` — SC12.
  `max(transaction_date)` is not the starting date. Only the rule's qualifying
  activities are considered; excluded family transfers and similar activity are
  ignored. Each bucket returns the provider's displayed expiry (observed) and
  the expiry derived from terms (derived) separately in `expiryBasis` (§2.1,
  [ADR 0049](adr/0049-reward-expiry-basis.md)).
- `redemptionPositions(held, events, destinationUnit)` — Tracks application,
  deduction, credit, cancellation and return as separate stages. An application
  alone moves nothing; a return creates a new bucket claim rather than reviving
  the original lot. An inexact deduction makes holdings and in-flight quantities
  unknown with reasons; an inexact credit does so for cumulative credits, and an
  inexact return for holdings. They are not treated as quantities that did not
  move (0) (INV05). Credits and returns reset the in-flight quantity to 0
  regardless of quantity.
- `findConversionPaths(offers, start, goal, budget)` — Search with explicit
  depth and candidate bounds.

### Standing offers: no end date and no deadline

Owner decision (2026-11-07 12:51 UTC): an offer whose end date is not announced
is common, and it is a standing offer, not an offer of unknown period. Kogane
stores "no end" and "no deadline" as values, so the offer stays usable instead
of falling into `needs-rule-verification`.

| Field                                               | Standing offer                                                   | Bounded offer (unchanged)             |
| --------------------------------------------------- | ---------------------------------------------------------------- | ------------------------------------- |
| `validTime` / `valid_time_json`                     | `{"kind":"open-ended","start":"2026-04-01","zone":"Asia/Tokyo"}` | a `local-date`, `period` or `instant` |
| `applicationDeadline` / `application_deadline_json` | `null` (the JSON text `null`; the column stays `NOT NULL`)       | a `local-date`, `period` or `instant` |

- `start` is the first day the offer is known to apply. When the provider states
  no start, it is the date of the evidence that shows the offer. A day before
  `start` is `offer_not_valid_at_clock`; `start` and every later day are inside.
  An instant counts by its own calendar date. The zone follows the same
  compatibility rule as `compareTemporal` (`null` is compatible with any zone; a
  different zone is not comparable).
- `open-ended` is accepted only where a field says so (an offer's `validTime`);
  it is not a `TemporalValue`, so no other time field accepts it.
- `{"kind":"unknown"}` keeps its meaning: the period was not established
  (including stored text that does not parse). It is never read as a standing
  offer, and the reader never turns damaged text into `open-ended` or `null`.
- `availableForOffer` checks neither an `unknown` deadline nor an `unknown`
  validity and adds no code for them, nor for a clock inside a `period`
  deadline, on the day of an instant deadline or in another zone, and it reads
  an instant by the date its offset was written in (`compareTemporal`) (a limit;
  `/offers/simulate` calls it without a clock, so it checks neither field
  there). Route search rejects an `unknown` validity or deadline as
  `needs_rule_verification` (see "Search eligibility at each hop"), which is why
  a standing offer stores `open-ended` and `null` instead of `unknown`.
- No schema change: both columns already hold JSON text. The seeded offers use
  them (§3).

<a id="2-期限の状態"></a>

## 2. Expiry states

`ExpiryEstimate.state` has 4 states.

| state                     | Meaning                                                                   |
| ------------------------- | ------------------------------------------------------------------------- |
| `computed`                | The rule's inputs are present and calculation succeeded                   |
| `partial`                 | History, acquisition date or membership is incomplete                     |
| `conflict`                | Provider-displayed expiry and the calculation disagree; both are returned |
| `needs-rule-verification` | Terms are unverified or cannot yet be expressed as a calculation family   |

`family='none'` means that the terms have been verified to impose no expiry; it
is distinct from unknown expiry. An unverified rule never returns "no expiry".
Buckets without an established expiry stay in the deadline-sorted list as
`deadline.kind='unknown'` rows.

| state                     | Condition (ADR 0049)                                                                                                                                                                |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `needs-rule-verification` | The rule version itself is unusable: unverified, no calculation family, evaluation day outside validity, unresolved qualifying-activity definition, or unreadable deadline calendar |
| `conflict`                | A bucket's displayed and computed expiry disagree                                                                                                                                   |
| `partial`                 | Expiry is unestablished for a covered bucket kind (excluding verified no-expiry), or a consumed input is incomplete                                                                 |
| `computed`                | None of the above                                                                                                                                                                   |

<a id="21-表示期限と算定期限"></a>

### 2.1 Displayed and computed expiry

J-POINT also supplies acquisition lots outside the computed expiry rules.
When a complete history is current, the full expiry read and its summary
return the provider's remaining quantities and expiry months as
`providerObservedLots.rows` with basis `provider_observed_lot`. A lot is
listed independently even when another lot has the same month. The
holdings total, derived amounts and provider display sections stay
separate. See [ADR 0068](adr/0068-provider-reward-expiry-subsets.md).

Each bucket's `expiryBasis` has the following 3 parts. `validBucketExpiryBasis`
validates exact keys.

- `displayed` — The expiry the provider displayed (observed). It retains the
  promoted claim value unchanged; unreadable text remains `unknown` (such as
  `provider_expiry_unparsed`). It includes the claim's `observedAt` and
  source-fact references. With no display it is `null`.
- `computed` — A derivation under 1 rule version, carrying
  `EXPIRY_DERIVATION_RELEASE` (`reward-expiry-v4`).
  - `status`: `date` (a civil date on the rule's deadline calendar), `no-expiry`
    (only for verified, unbounded `family='none'`; for a tier-dependent rule,
    only with a required-tier claim covering the evaluation day), or
    `unavailable` (exactly 1 reason code).
  - `rule`: rule reference, version, family, verification state, version
    validity `validPeriod`, terms evidence (`evidenceRefs`, records in
    `docs/sources`), qualifying-activity policy reference and deadline calendar
    (`null` when the stored calendar reference could not be read; see §3).
  - `activity`: the history window, completeness, oldest observed day and
    starting activity (reference/date) consumed by an inactivity rule.
  - `membership`: the required tier and this holding's applicable claims
    consumed by a tier-dependent rule. Claims are ordered by tier code points
    (the same order as `MEMBERSHIP_SQL`'s `ORDER BY tier`), then by canonical
    claim JSON within a tier, independent of input order.
  - `uncertaintyCodes`: qualifications that limit rather than prevent
    derivation: assumed time zone, missing older history or a self-reported
    tier.
- `agreement` — `agree` / `disagree` / `not-comparable`. Only civil dates are
  comparable. Unreadable displays, unavailable derivations and zone mismatches
  are `not-comparable`. Verified no-expiry alongside a displayed deadline is
  `disagree`. Any `disagree` makes the estimate `conflict` and returns both.

A computed expiry is a date only when the rule is verified, has a supported
calculation family and a readable deadline calendar (§3), and applies on the
evaluation day; the bucket kind is covered; an inactivity rule has no qualifying
activity with an unknown date, at least 1 observed qualifying activity and
history completeness other than `unknown` (`partial` lacks only older history,
so derivation proceeds with `history_incomplete`); a tier-dependent rule has a
tier claim covering the starting day; and both the starting day and derived
deadline lie within that version's validity. No treatment across rule versions
is inferred where the terms do not record it. Otherwise the result is
`unavailable` with exactly 1 reason from the closed `COMPUTED_EXPIRY_REASONS`
list.

The evaluation day and each activity's date are calendar days on the rule's
deadline calendar. A plain date is its own day (its zone is not compared with
the rule's, a limit). An instant counts on the deadline zone's day
(`civilDateOfInstant`, [ADR 0056](adr/0056-as-of-price-fx-selection.md)), never
by the date its offset was written in: `2026-09-30T20:00:00Z` anchors an
`Asia/Tokyo` rule on 2026-10-01, whatever zone the instant is stamped with. A
zone the runtime does not know gives no day, so such an activity is
`activity_date_unknown`. A clock in a zone the runtime does not know establishes
no evaluation day: a version with a validity period is `rule_out_of_force` and
no deadline is `deadline_passed`. A rule without a readable calendar computes no
date; it reads an instant clock in the clock's own zone, which still decides
`rule_out_of_force` (checked before `deadline_calendar_unreadable`) and
`deadline_passed` on a provider display. The READ projection's clock is the
capture's evaluation instant itself (`evaluationClock` in
`packages/read-model/src/reward-projection.ts`), so its evaluation day is the
rule's calendar day of that instant: for an `Asia/Tokyo` rule, the Tokyo day at
every hour, and a deadline on a Tokyo date is `deadline_passed` from 00:00 JST
the next day
([ADR 0049 amendment of 2026-12-01](adr/0049-reward-expiry-basis.md#amendment-the-read-projection-evaluates-on-the-rules-calendar-day)).
For V Point it gives the history rows of the same run as the buckets
(`vPointActivityHistory`), always with completeness `unknown`, because the
provider also counts activity it does not list
([V Point](sources/v-point.md#2026-12-24-what-the-displayed-expiry-follows)).
The basis names the newest listed movement and no date is computed. Every other
programme gets no activities (`UNCLASSIFIED_REWARD_HISTORY`)
([ADR 0049 amendment of 2026-11-23](adr/0049-reward-expiry-basis.md#amendment-an-instant-counts-on-the-rules-deadline-calendar)).

| reasonCode                           | Meaning                                                                                                                   |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `rule_not_verified`                  | Terms have not been verified in the repository                                                                            |
| `rule_family_unsupported`            | Terms cannot yet be expressed as a calculation family                                                                     |
| `rule_out_of_force`                  | The evaluation day is outside this version's validity; an unreadable period is not treated as always valid                |
| `rule_transition_unconfirmed`        | The starting day or deadline is outside this version's validity, and transition handling is unrecorded                    |
| `rule_bucket_kind_not_covered`       | This version does not cover this kind                                                                                     |
| `bucket_kind_unclassified`           | The provider quantity is retained, but its bucket kind is unconfirmed                                                     |
| `fixed_deadline_not_derivable`       | Each lot has its own deadline, with no evidence beyond the provider display                                               |
| `qualifying_activity_policy_missing` | The inactivity rule's qualifying-activity definition cannot be resolved                                                   |
| `deadline_calendar_unreadable`       | The rule's stored deadline calendar reference cannot be read (§3); no family's answer, a date or "no expiry", is derived  |
| `membership_out_of_scope`            | This holding lacks the tier claim required by a tier-dependent rule                                                       |
| `membership_not_retroactive`         | The required-tier claim does not cover the starting day (the evaluation day for `family='none'`)                          |
| `activity_date_unknown`              | A qualifying activity has an unreadable date (including a missing usage date under `member-used`) and could be the newest |
| `no_qualifying_activity_observed`    | Observed history contains no qualifying activity                                                                          |
| `history_completeness_unknown`       | History gaps are unknown, so a newer qualifying activity may have been missed                                             |

The list's deadline (`deadline` / READ `expires_on` and `deadline_basis`) is a
sorting choice: a readable display, otherwise a computed expiry, otherwise
unknown. An unreadable display is not a deadline and does not hide a computed
expiry. `deadline_passed` applies only to a civil date established by a display
or derivation. Quantities remain as observed; unparsed/missing values never
become 0.

<a id="3-規約の確認状態重要"></a>

## 3. Verification of terms (important)

`verification='verified'` is used **only when `docs/sources/*.md` contains a
record quoting the provider's terms themselves**. Otherwise
`verification='needs-rule-verification'` and `family='unsupported'`; a migration
CHECK enforces this pairing. Unverified rules derive no expiry.

[CORE 0159](adr/0151-jmb-mileage-balance.md) registers
`program:jal-mileage-bank` in `miles:jal-mileage-bank`.
[Programme terms and status exceptions](sources/jal.md#expiry-and-history)
make the applicable rule depend on earning and membership information
absent from the summary. Keep `rule:jal-mileage-bank:validity`
unsupported with `needs-rule-verification`. No automatic claims are made.

[CORE 0158](adr/0150-merpay-points-balance.md) registers
`program:merpay-points` in `points:merpay`. The
[displayed dates](sources/mercari-family.md#points-and-expiry) have
quantities but no verified deadline clock, category or grant.
Keep `rule:merpay-points:validity` unsupported with
`needs-rule-verification`. No claim promotion is enabled.

[CORE 0155](adr/0147-moppy-balance.md) registers `program:moppy` in
`points:moppy`. The
[two inactivity tests](sources/moppy.md#authentication-and-expiry) require
evidence of login or qualifying approved credits. The member summary gives
neither. Keep `rule:moppy:validity` unsupported with `needs-rule-verification`
and keep pending points outside holdings. No claim promotion is enabled.

[CORE 0163](adr/0153-smart-ex-points.md) registers `program:ex-point` in
`points:ex-point`. The
[balance page](sources/smart-ex.md#ex-point-pages-2026-12-24-utc) dates the
remaining points, but the terms behind those days were not checked. Keep
`rule:ex-point:validity` unsupported with `needs-rule-verification`. No
claim promotion is enabled.

[CORE 0154](adr/0146-ponta-balance.md) registers `program:ponta` in
`points:ponta`. [Membership and linkage](sources/ponta.md#expiry-and-history)
can change which activity renews a balance. The displayed day alone
establishes no terms or qualifying history. Keep `rule:ponta:validity`
unsupported with `needs-rule-verification`. No claim promotion is enabled.

[CORE 0153](adr/0145-wester-points-balance.md) registers
`program:wester` in `points:wester`. The
[observed breakdown](sources/wester.md#balances-and-through-days)
shows remaining basic amounts by through-day. It cannot establish
individual grants, activity order or a top-up-only balance. Keep
`rule:wester:validity` unsupported with `needs-rule-verification`.
No promotion of these observations is enabled.

[CORE 0152](adr/0144-yodobashi-gold-point.md) registers
`program:yodobashi` in `points:yodobashi`.
[The membership terms](sources/yodobashi.md#expiry-terms) refer to the
last addition. The member view supplies a date without establishing that
event or any future renewal. Keep `rule:yodobashi:validity` unsupported
with `needs-rule-verification`. The exact member slot
`yodobashi:member:points` in `YODOBASHI_GOLD_POINT` becomes one
`unclassified` holding. Its displayed through-day is the observed expiry of the
whole total. No deadline is computed from it.

[CORE 0146](adr/0143-d-point-observations.md) registers `program:d-point`
in `points:d-point`. [The d POINT guide](sources/d-point.md)
distinguishes regular activity-based validity from fixed limited
deadlines. No verified eligibility policy or complete activity window
is available. Keep `rule:d-point:validity` unsupported with
`needs-rule-verification`. A dated award and an unclassified future
loss cannot establish remaining lots. No promotion is enabled.

[CORE 0133](adr/0141-epos-inquiry-observations.md) records EPOS points in
`points:epos` and its separate prepaid balance in `JPY`. Both
`rule:epos:validity` and `rule:epos-prepaid:validity` are `unsupported`
with `needs-rule-verification`. The [observed inquiries](sources/epos.md)
establish units and balances only. Monthly credits and debits give no
expiry date or lot. The EPOS projection promotes only the exact member
slots `epos:member:points:total` and `epos:member:prepaid`. Only `EPOS_POINT`
is eligible for the former and only `JPY` for the latter. The displayed
point total stays `unclassified`. Prepaid is a separate `regular` holding.
Eligibility includes a successfully published independent unit even if a
different inquiry failed. Neither scheduled card payments nor monthly
point movements supply a reward bucket.

Migration 0033 seeds these rules:

| rule                                | family        | verification            | Evidence                                                                                                                                                                                                                                                               |
| ----------------------------------- | ------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rule:v-point:regular-inactivity`   | `inactivity`  | **verified**            | `docs/sources/v-point.md` §4.1 quotes [`Vポイントサービス利用規約`][Vポイントサービス利用規約] ("V Point service terms"), recording that regular points expire 1 year after the last point movement and earning/using store-limited points does not extend that expiry |
| `rule:v-point:fixed-expiry-lot`     | `fixed-lot`   | **verified**            | The same §4.1: fixed-expiry points have individual deadlines that earning/using them does not extend                                                                                                                                                                   |
| `rule:v-point-pay:prepaid-validity` | `unsupported` | needs-rule-verification | `docs/sources/v-point.md` §5.1 quotes the expiry FAQ but explicitly requires rechecking the current FAQ and app display at implementation because conditions may differ from the older explanation; no calculation family is assigned before that recheck              |
| `rule:mobile-suica-sf:validity`     | `unsupported` | needs-rule-verification | `docs/sources/mobile-suica.md` records balance/history capture paths but quotes no expiry terms                                                                                                                                                                        |

**The time zone is separate.** The quoted terms do not state the deadline's
reference time zone, so `deadline_calendar_ref` is
`Asia/Tokyo:end-of-day:assumed`, and every derivation carries
`deadline_zone_assumed`. The UI display zone is separate from the program's
deadline zone (addendum 06 §2).

`deadline_calendar_ref` is read strictly as `zone:dayBoundary:zoneBasis`
(`deadlineCalendar` in `packages/read-model/src/rewards.ts`): exactly 3 parts, a
zone the runtime's time-zone data knows (`canonicalZone`; the stored spelling is
kept), a day boundary of `end-of-day` or `start-of-day`, and a zone basis of
`documented` or `assumed`. Any other reference (empty, a missing zone, an
unknown zone, day boundary or basis, or extra parts) gives the rule a `null`
calendar, never a UTC, `end-of-day` or `assumed` default (ADR 0004). Such a rule
computes nothing for any bucket: the computed side is `unavailable` /
`deadline_calendar_unreadable`, the estimate is `needs-rule-verification` with
`rule_family_unsupported` (as for an unresolved qualifying-activity definition),
and `deadline_zone_assumed` is not raised for a zone that was never given. A
provider display is still returned as an observation. The day boundary is
recorded and checked but not yet consumed: a computed deadline is a civil date,
not an instant (a limit). Every seeded reference reads as before.

### Seeded exchange offers

CORE 0176 stores 12 offers whose rate, minimum, unit and arrival `docs/sources`
quotes from the provider's own pages: ten from J-POINT
([MyJCB](sources/myjcb.md#j-point-exchange-offers)) and two from V Point
([V Point](sources/v-point.md#exchange-offers)). All are `verified` standing
offers that start on the day the page was read. `version` is that day. When a
page changes, add a version; never edit a row.

- `processing_days` is the late end of the arrival the page states, without the
  delays it only warns of. A monthly schedule counts from the day after its
  earliest usual cutoff.
- `eligible_bucket_kinds_json` is `regular`, and for J-POINT also
  `time-limited`, the kind of its acquisition lots. No restricted bucket is
  accepted.
- `evidence_refs_json` names the `docs/sources` section, then the page itself.

An offer without a quoted minimum and arrival is not stored: the columns have no
"unknown", and a guessed minimum would be computed from. One unit is read from
the form instead of a sentence: V Point to PayPay takes any number of points
from 100, so its unit is 1. The candidate named by the review (a JRE
POINT-to-Suica top-up) still has search-excerpt evidence only [W13]. Offers that
start from ANA, JAL or `楽天` (Rakuten) points are likewise not created until
`docs/sources` records a terms quotation [W09] [W10] [W11] [W12] [W14].

### What each holding would become

`/api/v2/rewards/holdings` and `kogane.rewards.read` (`collection: "holdings"`)
answer `exchange` on every holding, and the rewards page shows it as a table.
`packages/domain/src/reward-exchange.ts` applies each stored offer of the
holding's programme to the current buckets of the same row, applied on today's
Asia/Tokyo date. Their `observedAt` says how old the balance is.

- `state` is `conditional` (a quantity is given), `not-possible` (the stored
  terms refuse the quantity or the day) or `not-computed` (an input is missing,
  so `use`, `receive` and `remainder` are `null`, never zero). There is no
  "confirmed" state, because an application's own conditions are not observed.
- One version of an offer answers. A changed page is a new version that starts
  later, and the older row stays open-ended, so the latest start among the
  versions in force replaces the others. Two with the same start are both
  `not-computed`, with `offer_version_not_selected`. `/offers/simulate` still
  asks the caller to name a version.
- A holding with no readable bucket is `not-computed` (`holding_not_read`).
  `no_eligible_bucket` is used only when the offer's own terms refuse every
  bucket. A membership no provider claim establishes is `not-computed` too.
- `conditions` are those: closed codes per eligibility policy, such as
  `destination_member_number_required`. A policy without a list answers
  `conditions_not_recorded`.
- An `unclassified` bucket is counted as ordinary points, with
  `bucket_kind_assumed_regular` and its reference in `assumedBucketRefs`, only
  when the offer accepts no bucket of a confirmed kind. A programme can report a
  total beside its parts, and counting both would count points twice.
  `/offers/simulate` and `availableForOffer` still never count one.
- `earliestDisplayedExpiry` is the earliest expiry displayed on a counted
  bucket. `displayed_expiry_unknown` says that some counted bucket shows none.
- `quota_use_unknown` says that the offer has a cap per period and Kogane does
  not know how much of it is used.
- Candidates are alternatives over one balance. They are not ranked, because
  their units differ, and never added up. Two-step routes stay in the goal
  search of `/offers/simulate`.
- `exchange.reasonCode` is `no_stored_offer`, `offer_set_too_large` (nothing is
  computed, as in §4), `offer_terms_unreadable` (an offer of this programme is
  left out) or `null`.

The V Point history parser also retains numeric `point_div` (earning, use,
expiry, correction, cancellation, etc.) and `point_type` as
`unmapped-provider-enum`. Some public-UI labels are recorded, but which values
are a regular-point movement under the terms, and which date starts the period,
remain unconfirmed. Observed detail rows therefore cannot be classified as
expiry-extending qualifying activity. For current real data, common buckets
under `rule:v-point:regular-inactivity` remain in the list with unclassified
kind, with computed expiry `unavailable` / `bucket_kind_unclassified`. Even
synthetic verified regular buckets have unknown history input, so no date is
derived. Store-limited buckets under `rule:v-point:fixed-expiry-lot` have
`fixed_deadline_not_derivable`; their deadlines depend only on the provider
display. V Point Pay and Mobile Suica SF have `rule_not_verified`. This is the
intended consequence of not inventing expiry from the last transaction date.

<a id="4-simulationの限界"></a>

## 4. Simulation limits

- Search has `searchCoverage='bounded'`: depth (default 2) and candidate bounds
  mean not every path is examined. No path is called optimal; it returns
  `optimality: "not-determined"`.
- Reusing an offer, double-using a shared quota, cycling to a visited unit and
  reusing before credit (an offer that can only be applied for before the
  earlier hop's expected credit day) are rejected with reason codes.
- A path whose expected completion exceeds `requiredCompletionBy` is rejected
  rather than claimed to meet it.
- Unverified conditions are returned as separate `needs_rule_verification`
  candidates, not as impossibility.
- Fees accumulate each hop's `fixedFees` unchanged. Variable fees retain only
  `variableFeePolicyRef`; no amount is calculated.
- The offer set is read once and bounded by one reader page:
  `CONVERSION_OFFERS_SQL` reads `REWARD_PAGE_LIMIT + 1` (201) rows in
  `offer_id, version` order, the same read and bound (200) as the READ capture.
  Every `/offers/simulate` answer carries
  `offerCoverage: {limit: 200, truncated}`. When more than 200 offers match (all
  stored offers for a goal search, or the named offer's versions), nothing is
  computed: the answer is `simulation: null`, `searchCoverage: "bounded"`,
  `offerCoverage.truncated: true` and `reasonCodes: ["offer_set_too_large"]`,
  with no `paths` or `rejected` list, so an unread offer never reads as "no
  path" or as a shorter candidate list (INV05). The route does not page past the
  bound. An answer with `truncated: false` read every matching stored offer; the
  depth, candidate and expansion caps still make it `bounded`. A goal search
  answer also carries `expansions` (offer examinations used across every hop,
  against `budget.maxExpansions` = 500) and `stoppedBy`, the closed list of caps
  that ended the search early (`max_expansions`: an offer was left unexamined;
  `max_candidates`: a goal path was dropped or a state left unexpanded because
  the 8-candidate list was full). An empty `stoppedBy` means every offer was
  examined at every reachable state within the depth, so an empty `paths` is the
  offers' answer; a non-empty one means it may be the cap
  ([ADR 0049 amendment 2026-11-06](adr/0049-reward-expiry-basis.md#amendment-bounded-offer-set-for-offer-simulation)).
- Offer versions are append-only reference claims
  (`PRIMARY KEY(offer_id, version)`, a correction is a new version). No adoption
  pointer marks one version current, and the version text has no defined order,
  so the route never picks one. `version` (only with `offer`; without it the
  request is `400 invalid_query`) selects one stored version. A single
  simulation for an offer with more than one stored version and no `version` is
  `simulation: null`, `offerVersions` (every stored `offerId@version`, in reader
  order) and `reasonCodes: ["offer_version_not_selected"]`; a `version` that is
  not stored is `no_stored_offer`. A goal search treats each stored version as
  its own candidate, named by its `offerRef`.
- A goal search starts from one unit: `unit`, or, without it, the single
  distinct `fromUnitRef` of the matching offers (all stored offers, or the named
  offer's versions). The stored offers do not say which unit the caller holds,
  so the route never picks one. A goal search without `unit` over offers with
  more than one source unit answers `simulation: null`,
  `searchCoverage: "bounded"`, the `offerCoverage`, `sourceUnits` (every
  distinct source unit ref, in code-unit order) and
  `reasonCodes: ["source_unit_not_selected"]`, with no `paths` or `rejected`
  list. The list counts every source unit, including the goal unit when an offer
  leaves it, and whether or not a path from it reaches the goal. `unit` is taken
  as given and is not checked against the list. The bound check runs first, then
  `no_stored_offer`
  ([ADR 0049 amendment 2026-11-06](adr/0049-reward-expiry-basis.md#addendum-a-goal-searchs-starting-unit-is-chosen-by-the-caller)).
- A stored offer whose minimum, increment or maximum is not an exact decimal
  (`validExactDecimal`), whose `fixed_fees_json` is not a JSON list of at most
  20 quantities (`validQuantity`), or whose rounding (`validRounding`, scale at
  most 4096) or processing days (at most 3650) are out of the domain's bounds,
  is withheld with `offer_terms_unreadable` by the mapper (`conversionOffer` in
  `packages/read-model/src/rewards.ts`); CORE has no CHECK on these columns, or
  no upper bound. A withheld offer is never computed from, and the other offers
  are still answered. An answer names the matching withheld offers in
  `withheldOffers: [{offerRef, reasonCode}]` (absent when none is withheld): a
  goal search runs over the readable offers only (`sourceUnits` lists their
  units), a named offer or version that is withheld answers `simulation: null`
  with `reasonCodes: ["offer_terms_unreadable"]`, and `offerVersions` still
  lists a withheld version. `offerCoverage` counts withheld offers, so the bound
  is unchanged
  ([ADR 0049 addendum of 2026-12-01](adr/0049-reward-expiry-basis.md#addendum-an-offer-whose-terms-cannot-be-read-is-withheld)).

<a id="5-価値の扱い"></a>

## 5. Treatment of value

As addendum 08 §7 states,
**points are not converted to yen and added to asset totals**.

- Provider-displayed value is retained as a Layer B claim, separate from an
  independently assigned price.
- A `cash-like redemption estimate` is generated only for a named offer and
  always carries that offer's eligibility/processing/rounding/cancellation
  policy references.
- `RewardValueClaim.netAssetEligible` is fixed as `false` by its type and cannot
  be assigned to an asset subtotal.
- `/api/v2/rewards/holdings` returns
  `valueModel.cashLikeRedemptionEstimate: null` with
  `reasonCode: "no_offer_named"`. No redemption amount exists without a named
  offer.

<a id="6-表とその性質"></a>

## 6. Tables and their properties

| Table                     | Property               | Notes                                                                                    |
| ------------------------- | ---------------------- | ---------------------------------------------------------------------------------------- |
| `reward_programs`         | Append-only            | Seeds only programs whose unit is recorded in `docs/sources`                             |
| `expiry_rules`            | Append-only            | Corrections use a new version; CHECK forbids calculation families for unverified rules   |
| `conversion_offers`       | Append-only            | Integer ratios; multiple offers may cover the same interval                              |
| `reward_bucket_claims_v2` | Append-only (trigger)  | UNIQUE `claim_digest`; only published parse runs (trigger)                               |
| `membership_state_claims` | Append-only (trigger)  | A `provider` claim requires a parse run                                                  |
| `expiry_estimates`        | Rebuildable projection | Recomputing after complete deletion gives identical contents; moved to READ in U16 (§12) |
| `conversion_simulations`  | Rebuildable projection | Per input digest; no write from the simulation route; U16 stores reruns in READ (§12)    |

<a id="7-昇格ジョブ"></a>

## 7. Promotion job

`services/processor/src/reward-claims-job.ts`, controlled by
`REWARD_CLAIMS_ENABLED` (default `"false"`). Like A10's reconciliation lane,
`runScheduled` executes `reward_claims_sweep` only for `"1"` or `"true"`. When
off, the lane itself is skipped, leaving existing `observation_sweep` /
`identity_sweep` output unchanged.

- **Existing parsers are unchanged.** It only reads published
  `balance_observations` (past the publication gate) and promotes them to typed
  claims.
- Promotion requires a source with a documented unit and an explicit mapping.
  - Recruit Point [balance inquiry](adr/0142-recruit-point-balances.md)
    recognizes only the six exact account and measure pairs in
    `RECRUIT_POINT`. Each has a separate holding. The common row is
    `unclassified` and retains its displayed expiry. Each site row is
    `restricted` and names its site. The earliest date is available on the
    original balance observation, with no quantity or deadline inferred for
    any expiring lot. The seeded rule is unsupported pending verification.
  - V Point `available_point_bucket`: prefix `v-point:store-limited:` is
    `restricted`; common buckets are `unclassified`. Regular points also display
    expiry, so kind is not inferred from its presence. Public-UI labels for some
    enums are recorded but are not an established kind mapping for this
    promotion.
  - V Point `displayed_point_balance` (points earned last month):
    `qualification`, because it is not a holding.
  - V Point Pay `prepaid_balance_after_event` and Mobile Suica
    `sf_balance_after_transaction`: each is `regular` in its separate program.
    Both use JPY; `holding_kind` records their prepaid nature.
- **Observed expiry is retained unchanged.** Unreadable text is not discarded:
  it remains `{"kind":"unknown","reasonCode":"provider_expiry_unparsed"}`. No
  prediction is written.
- Idempotency uses UNIQUE
  `claim_digest = sha256(source fact reference + promotion release)` with
  `INSERT … ON CONFLICT(claim_digest) DO NOTHING`. Running a sweep twice adds
  nothing. Bumping the release promotes every row again under the new mapping.
  Only a `claim_digest` conflict is skipped: the table has no other unique key
  the job can hit (`id` is never supplied), and a claim that fails a CHECK, NOT
  NULL, foreign key or trigger raises.
- No extra cursor table is added; it reads `MAX(source_fact_id)` per release.
- The log line and tick record count each candidate once: `promoted` is the
  claims the inserts wrote (their own `changes`, not the attempts), `known` the
  claims another sweep wrote between this sweep's read and its write, `skipped`
  the rows no rule maps or whose instrument disagrees with the rule's unit, and
  `quantity_incomplete` the rows whose decimal row says `exact` without a
  coefficient and scale.
- The candidate read applies each rule's own source, parser, measure, account
  and unit filters before its `LIMIT`, because a row it selects that no rule
  maps is never claimed and would head every later page and hold READ capture at
  `reward_promotion_incomplete`. For J-POINT the SQL account filter checks what
  the rule checks: a connection of 1 to 64 characters from `a-z`, `0-9` and `-`
  that does not start with `-`, followed by `:j-point:total` or by
  `:j-point:acquired:` and a date of ASCII digits in the `YYYY-MM-DD` shape
  (digits only, not a calendar check), and nothing else: SQLite's `length`,
  `substr` and GLOB stop at a NUL character, so both filters also require the
  account's byte length to equal its character length. The parsers write only
  such accounts, so this guards against a row written some other way.
- A candidate the claim's quantity CHECK would refuse is decided before the
  write and counted as `quantity_incomplete`; the rest of the page is promoted.
  This follows the lanes that count a refused input by a closed reason and pass
  on (`price_promotion`, `purchase_recognition`) rather than fail the tick,
  because a failing batch would roll back every other candidate in it and the
  same candidate would head every later page. Limit: nothing durable records the
  refusal, so the candidate stays one (the anti-join re-reads it), it is counted
  on every sweep, and READ capture stays at `reward_promotion_incomplete` until
  it is claimed. CORE's decimal CHECK forbids such a decimal row, so a migrated
  store does not produce one.
- Any other refusal at the write (a published parse run unpublished between the
  read and the write, a missing programme) rolls back its batch of up to 50
  claims and fails the tick with the closed code `RewardClaimWriteRefused`; the
  SQLite text is never logged. Batches written before it stay written, and the
  next sweep reads the remaining candidates again. Limit: a refusal that
  persists (a missing programme) fails every sweep at the same batch, so no
  candidate after it is promoted and READ capture stays at
  `reward_promotion_incomplete` until the cause is fixed; each such tick is
  recorded as `failed` with that code and no counts.
- The scheduled lane waits for a change (ADR 0129, migration 0110): a tick whose
  candidate read returns no row marks the CORE revision it started at clean in
  `processor_sweep_passes`, and later ticks read only that gate row until the
  revision or the gate's policy moves. The policy carries the release, a digest
  of the candidate statement's text and bound values (which carry the rules) and
  a digest of the views the job's code reads, so a deploy that changes any of
  them reads again. A read that returns a candidate, even one the rules skip,
  closes nothing, so such a tick reads everything again on the next tick as
  before. A gated tick reports `scanned: 0` and does not read the cursor
  (`cursor: 0` in its log line).

<a id="8-読み取りapi"></a>

## 8. Read API

`/api/v2/rewards/*` is served, and `/api/meta` advertises `rewardsV2` as true.
`rewardsV2ReadModel` is `read-d1` only when a published, readable READ snapshot
exists; otherwise it stays `none`, and expiry/simulations return 503. Holdings
and offer simulation read CORE. `centralStoreCapabilities(env)` in
`services/app/src/capabilities.ts` decides both advertisement and responses in
one place. The same function overlays A10 `eventsV2` based only on whether
`economic_event_revisions` exists. `/api/meta` never advertises a route the
Worker refuses. An unknown reward path is 404; an unknown parameter on a known
path is 400.

| route                                 | Contents                                                                                                 |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `GET /api/v2/rewards/holdings`        | Holdings per program: buckets, observed expiry, qualification measures, membership, exclusion reasons and `exchange` |
| `GET /api/v2/rewards/expiry`          | Expiry judgment per rule: state, reason codes, both provider display and derivation                      |
| `GET /api/v2/rewards/offers/simulate` | Pure query: a single simulation for a named offer, or depth-bounded route search for a goal              |

All are GET routes, with no writes or external communications. `Page<T>` =
`{rows, coverage:{limit,truncated,nextOffset}}`; the holdings page also carries
`next` and `paging` ([ADR 0128](adr/0128-one-paging-contract.md)).
`/offers/simulate` is not paged: it reads at most 200 offers and reports the
bound in `offerCoverage`, refusing with `offer_set_too_large` beyond it (§4).
`offset` counts holdings. Reads see only claims linked to published parse runs,
so rolling back a publication pointer also removes them from reward
presentation. A holding's `membership` lists the newest claim per tier of its
own programme and holding reference (`MEMBERSHIP_SQL`), the key `estimateExpiry`
also matches claims by; another programme's claim that names the same holding
reference is not listed. `MEMBERSHIP_SQL` does not check publication: the
published-parse-run filter above covers bucket claims, and rolling back a
publication pointer does not remove a membership claim. A holdings page lists
whole holdings, never a part of one (ADR 0128, amendment of 2026-11-22;
implemented 2026-12-01), so a holding's `consumable` and `byKind` are always
over all its current buckets (`CURRENT_REWARD_HOLDINGS_PAGE_SQL` and `holdings`
in `packages/read-model/src/rewards.ts`). The query numbers holdings in
programme and holding order and reads the buckets of the holdings after
`offset`. A page lists at most 50 holdings (`REWARD_HOLDINGS_PAGE_LIMIT`) and at
most 200 bucket rows (`REWARD_HOLDINGS_BUCKET_BOUND`, the bound the bucket-row
page had, so no answer is larger than before). When the next holding's buckets
would pass 200, the page ends before it with fewer than 50 holdings and
`paging.stoppedBy: "walk"`; a full page says `limit`. A holding that alone has
more than 200 current buckets is refused `413 result_limit_exceeded`, never
listed in part. `paging.limit` and `paging.returned` count holdings;
`next.arguments` is `{offset}`, the offset after the page's last holding, the
same as the deprecated `coverage.nextOffset`. Until 2026-12-01 the offset walked
bucket rows, a holding whose buckets the page cut was listed again on the next
page, and its totals were `missing` with `holding_cut_by_page`; the server no
longer answers that code. An expiry page (not `detail: summary`) carries
`next: {arguments: {cursor}}` with the same cursor as the deprecated
`page.nextCursor`, and `paging` with the page's `limit` and the rows it lists.
The holdings and expiry pages are also the MCP page read `kogane.rewards.read`,
answered by the routes' own reader `readRewardRoute`
([agent API](agent-api.md#ui-read-pages)); no agent tool runs
`/offers/simulate`.

## 9. UI

`/rewards` appears in navigation only with `rewardsV2`. For each program:

- Quantities always show the program's own unit. No yen-conversion field or
  cross-program total is shown.
- Buckets, observed expiry, qualification measures, membership and exclusions
  from totals have separate sections.
- Rows with unestablished expiry remain in the list as `期限未確認` ("expiry
  unconfirmed"); no row is dropped.
- Confidence is conveyed by words and reason codes, not color alone. Each row
  also shows `provider-observed` / `policy-estimated` / `期限未確認`.
- On a connection whose `/api/meta` does not advertise `rewardsV2`, the page
  says the connection does not offer rewards and sends no reward request.
- The page reads only the first page of each route (`offset=0`). When the
  server's page bound cuts a list, that block states the page's bound
  (`coverage.limit`, for holdings 50 holdings, though a page the bucket bound
  ended lists fewer) and that it did not read the rest; it offers no link to a
  next page. A holding total that is `missing` shows as `未確定` with the reason
  in words (the code is the badge's title), never the sum of the buckets shown;
  the page keeps the words for `holding_cut_by_page`, which the server answered
  before 2026-12-01. Every missing quantity's reason is shown through the same
  labels as the other reason codes, and a code without a label is shown
  verbatim.
- Each expiry panel is named by what tells it apart: a published-snapshot row by
  its programme, bucket kind, bucket reference and rule (the snapshot holds one
  row per bucket for every rule version of the programme); a provider display
  section by its programme and parent bucket; a legacy row by its rule and
  holding. The holding is left out of a snapshot row's name because a promoted
  bucket reference already names the provider account it came from.
  `apps/web/test/rewards.browser.test.ts` checks these three points.

<a id="10-デプロイ順とロールバック"></a>

## 10. Deployment order and rollback

The numbered sequence is the original first activation, not a current control.
Current releases follow [rollout controls](rollout.md#4-deployment-order), and
rollback targets must satisfy its current schema/resource/alarm floor. An old
component-level compatibility test does not authorize a pre-alarm production
rollback.

1. Apply `0033_reward_buckets.sql` (additive only; no existing table, trigger or
   index is touched).
2. Deploy `services/processor`. At that time, `REWARD_CLAIMS_ENABLED` stayed
   `"false"` until checks passed, then was set to `"1"` (or `"true"`) to begin
   promotion.
3. Deploy `services/app`. At that time, `REWARDS_V2_ENABLED` stayed `"false"`
   until claims accumulated, then was enabled. That App switch no longer exists.
4. The UI is served as assets of the same Worker.

Current rollback:

- No App flag hides reward routes. `/api/v2/rewards/*` is served and `/api/meta`
  advertises `rewardsV2` as true.
- Expiry and simulations without a snapshot still return 503.
- Stop promotion with processor `REWARD_CLAIMS_ENABLED="false"`. The entire lane
  is skipped, including its log line.
- Stop the writer with processor `REWARD_READ_PROJECTION_ENABLED=false`.
- Do not roll back the migration. `reward_bucket_claims_v2` is append-only and
  only references other tables.
- `expiry_estimates` and `conversion_simulations` are rebuildable projections
  and may be deleted entirely.

<a id="11-ローカルで確認したことしていないこと"></a>

## 11. What was and was not verified locally

Verification used synthetic data only. No real account or actual exchange was
used.

- `packages/domain/test/rewards.test.ts` — Loads SC11–SC14 from
  `packages/domain/fixtures/v3` and runs the minimum AT43–AT54 input variations:
  lots/expiry-only buckets/unknown acquisition date, excluded transfers and
  missing history, tier changes without retroactive evidence, multiple
  campaign/member-only offers, completion across a deadline, cancellations with
  different return buckets/expiry, and rejection of cycles/shared quotas/depth
  bounds/reuse before credit; also month ends, leap days, date-only inputs and
  assumed time zones.
- `services/processor/test/reward-claims-query-differential.test.ts` — The
  candidate read against frozen copies of earlier shipped texts on full CORE
  stores without table statistics: the J-POINT additions against the read before
  J-POINT, and the J-POINT history and total account filters against the read
  e8f455ed9 shipped (`reward-claims-account-legacy-query.ts`, pinned by its
  SHA-256), on scaled and random stores. The narrowed read returns the same
  rows, order and pages for every account the rule admits and drops only
  accounts the rule refuses (for the total, one with text after a NUL); its
  query plan is the shipped one; a refused history account built by hand is no
  candidate, so promotion leaves nothing pending.
- `services/processor/test/reward-claims.test.ts` — Migration 0033 with existing
  rows, seed contents, append-only constraints, promotion idempotency,
  unpublished parse-run invisibility, unreadable expiry, and no lane execution
  or writes when the flag is off. The claim insert skips a `claim_digest` retry
  and raises on a CHECK or NOT NULL failure; a candidate with an `exact` status
  and no coefficient (injected at the candidate read, since CORE cannot store
  one) is counted as `quantity_incomplete` while the rest of its page is
  promoted; `promoted` and `known` follow the inserts' `changes` when another
  sweep wrote the same claims first; a refusal at the write fails the tick as
  `RewardClaimWriteRefused`.
- `services/app/test/rewards-api.test.ts` — The retired App flag does not make
  routes 404; authentication, write refusal, holdings/expiry/simulation
  contents, 503 for expiry without a snapshot, and no simulation writes.
- `services/app/test/conformance.test.ts` — Capability/route correspondence.

Not verified: behavior on production D1/Workers, the current contents of real
program terms, actual variation in provider expiry text, or real V Point
`point_type` / `point_div` values.

<a id="read-second-stage"></a>

<a id="12-read-second-stageu16"></a>

## 12. READ second stage (U16)

Plan 04 §2 names `expiry_estimates` and `conversion_simulations` as stage-2 READ
candidates under 1 condition:
**the evaluation time, original request and rule can be fixed**. An unfixed
expiry gives a different answer each time and is not a projection. U16
implements that condition. Processor-only `REWARD_READ_PROJECTION_ENABLED`
(default `"false"`) controls the writer. It is enabled in production. App
expiry/simulation projections always use READ; 0042 deletes the old CORE
projections.

CORE `reward_programs` / `expiry_rules` / `conversion_offers` (versioned
reference claims) and `reward_bucket_claims_v2` / `membership_state_claims`
(provider/self-reported claims) **do not move**. As 04 §2 requires, they stay in
CORE. Even if READ is lost entirely, not 1 claim or rule row is lost.

<a id="固定する入力"></a>

### Fixed inputs

The processor's `reward_read_projection` lane (after `reward_claims_sweep`,
before `report_job`, then `decision_outbox`, with `audit_overflow` last)
performs the optimistic capture from 05 §3.

```text
read revision r0
  → read rules, current bucket claims, membership, offers and stored simulations
read revision r1
r0 == r1 means fixed input; otherwise discard and retry (at most 3 times)
```

Fixed input `content` includes
**evaluation time `evaluatedAt` and the evaluation calendar**. Its digest is the
`content` digest, so **a changed evaluation time creates a different snapshot**;
no existing snapshot is rewritten (G2-19). An interrupted build resumed on the
next tick retains its own input time. Rereading the clock on resume would mix 2
"nows" within 1 snapshot.

Evaluation time is
**the start of the Asia/Tokyo day containing the capture time**, written as a
UTC instant (`YYYY-MM-DDT15:00:00.000Z` of the previous UTC date;
`rewardEvaluationInstant`), not the capture instant itself. The evaluation
calendar is `Asia/Tokyo:start-of-day:assumed` (`REWARD_EVALUATION_CALENDAR`),
returned unchanged in snapshot `calendar_rule_id` and `/api/meta`
`evaluationCalendar`. Rules consume civil dates rather than instants, so 2 ticks
on the same Tokyo day have the same input (`unchanged`); the next Tokyo day
creates another snapshot. Raw instants would create identical-content snapshots
every 5 minutes. Each rule reads the instant on its own `deadline_calendar_ref`
(for example `Asia/Tokyo:end-of-day:assumed`), which is fixed with the rule
version and determines **which day the deadline falls on** and which day the
rule is evaluated on (§2.1). For a rule in another zone the evaluation day is
that zone's date at the start of the Tokyo day (a limit; every stored rule is
`Asia/Tokyo`). `evaluated_at` is written only in this fixed-length form, so
lexical comparison establishes that a pointer's evaluation time never moves
backward within the same revision. Snapshots built before this amendment was
deployed were pinned to the start of the UTC day (`UTC:start-of-day:assumed`)
and evaluated rules on its UTC date
([ADR 0049 amendment of 2026-12-01](adr/0049-reward-expiry-basis.md#amendment-the-read-projection-evaluates-on-the-rules-calendar-day)).

Canonical fixed-input bytes use the same `projection-inputs/<digest>/input.json`
(DATA R2) as balances, referenced by CORE `projection_input_records`. No table,
prefix or recording mechanism is added.

The rules, the bucket claims, the membership claims and the offers are each
bounded and **refused rather than truncated** beyond their bound of 200
(`rule_set_too_large`, `claim_set_too_large`, `membership_set_too_large`,
`offer_set_too_large`). The membership read is `MEMBERSHIP_SQL` (the newest
claim per programme, holding and tier) with `LIMIT 201`, as the claim and offer
reads take one row past their bound. The provider display sections follow the
bucket claims they belong to, so the claim bound also bounds them. Fresh
captures read no saved simulations (`captureRewardInput` in
`services/processor/src/reward-read-projection.ts` captures an empty set), so
there is no simulation bound. No code writes membership claims today.

CORE migration `0041_reward_revision_triggers.sql` adds the original 5 tables to
the 0038 dependency ledger; `0077_reward_bucket_claims_v2.sql` adds the current
claim table and revision trigger. Without these, r0/r1 capture cannot detect
rule/claim changes. Projection outputs `expiry_estimates` /
`conversion_simulations` remain **excluded** from the ledger, so outputs do not
invalidate themselves. As a side effect, reward-claim promotion also marks
balance-projection input as potentially changed. This over-detects rather than
misses a change; balances recapture and settle on the same content digest.

<a id="readの表migration-0002_reward_readsql現在の期限行は-0004_reward_unclassified_bucketssql"></a>

### READ tables (migration `0002_reward_read.sql`; current expiry rows use `0004_reward_unclassified_buckets.sql`)

| Table                           | Contents                                                                                                                                                                                                                                    |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reward_expiry_snapshots`       | 1 build: content key + attempt, fixed `evaluated_at`, evaluation calendar, rule-set digest, claim window, status, output digest, writer fence                                                                                               |
| `reward_expiry_estimates_v2`    | Expiry per bucket × rule version; date-only `expires_on`, quantities in the program's own unit, `row_digest`; READ migration `0004_reward_unclassified_buckets.sql` stores displayed/computed expiry evidence (§2.1) in `expiry_basis_json` |
| `reward_conversion_simulations` | Stored simulation reruns and whether they were reproducible                                                                                                                                                                                 |
| `reward_snapshot_input_refs`    | References/digests for rules, offers, claim sets, evaluation time and calendar (04 §3; no FK to CORE)                                                                                                                                       |
| `reward_snapshot_pointer`       | Published snapshot: revision never moves backward within the same epoch, nor evaluation time within the same revision                                                                                                                       |
| `reward_build_checkpoints`      | Resume position per stage (estimates / simulations), written in the same batch as its chunk                                                                                                                                                 |

All are STRICT, without FKs to CORE. `building` rows are invisible to readers
through the pointer.

Writing rows: the writer inserts estimates, simulations, provider display
sections (READ 0005) and input refs with
`INSERT … ON CONFLICT(<primary key>) DO NOTHING`
(`packages/storage-d1/src/read/rewards.ts`, `reward-provider-expiry.ts`). Only a
row whose primary key is already written is skipped, which is the resent chunk
of a retried batch; the table's `BEFORE INSERT` chunk-conflict trigger runs
first, so a resent row with a different `row_digest` still raises
`reward estimate chunk conflict` / `reward simulation chunk conflict` /
`provider display chunk conflict`. A row that fails a CHECK or NOT NULL
constraint, or a new key at a `row_seq` already written, raises its constraint:
the chunk and its checkpoint roll back together, the `reward_read_projection`
tick is recorded as failed, and the build stays `building` and unpublished. An
input ref that fails a constraint fails the batch that starts the build, so no
build starts. Input refs have no digest-conflict trigger: a `(kind, id)` the
plan lists twice keeps its first row. The projection builds no row the schema
refuses today.

<a id="保存済みsimulationの扱いg2-20"></a>

### Stored simulations (G2-20)

A stored `conversion_simulations` row is rerun
**only when its original request remains**.

| Situation                                              | Record                                                       |
| ------------------------------------------------------ | ------------------------------------------------------------ |
| `plan_json` retains `request`                          | `reproduced`: stores the result recomputed with fixed offers |
| Only a digest remains                                  | `not_reproducible` / `simulation_input_not_retained`         |
| The requested offer version is absent from fixed input | `not_reproducible` / `offer_not_in_fixed_input`              |
| The requested offer version's terms cannot be read     | `not_reproducible` / `offer_terms_unreadable`                |

A digest is not input. A different calculation using today's offers is not
called the same simulation.

There are currently no such rows. CORE `conversion_simulations` was deleted in
0042, and no writer wrote it before that either. Processor capture fixes stored
simulations as an empty set
(`services/processor/src/reward-read-projection.ts`). Consequently,
`GET /api/v2/rewards/simulations` for a published snapshot returns empty `rows`,
and the web screen does not call it (the points/prepaid-balance page has no
stored-simulation section). A screen is added when a saving writer is built.

<a id="読み取り"></a>

### Reads

| route                                 | No published snapshot               | Published snapshot                                                                         |
| ------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------ |
| `GET /api/v2/rewards/expiry`          | `503 reward_read_model_unavailable` | Snapshot rows, with `evaluatedAt`, evaluation calendar and each row's `expiryBasis` (§2.1) |
| `GET /api/v2/rewards/simulations`     | `503 reward_read_model_unavailable` | Stored simulations and reproducibility                                                     |
| `GET /api/v2/rewards/holdings`        | CORE claims; independent of READ    | Same as left                                                                               |
| `GET /api/v2/rewards/offers/simulate` | Pure query, no writes               | Same as left                                                                               |

Each row's `quantity` is the amount at risk: `exact` with its decimal-v1 value,
or `missing` / `unparsed` / `conflict` with the reason `decimal-v1:<status>`.
READ migrations 0002 and 0004 CHECK that the status is one of these four and
that a row is `exact` exactly when both decimal-v1 columns are set. A pairing
that CHECK refuses (`exact` without both columns, a status that is not exact
with both, or another status) is a store the schema never admits; the read
refuses it (`reward_estimate_amount_invalid`, like a provider display section
that fails validation) rather than serving a value nobody stored or an `exact`
status with a reason. The route and `kogane.rewards.read` both run the read
inside `catalogue`, so both answer `503 catalogue_read_failed` (a tool result
with `isError: true` on `/mcp`). The CHECK admits a status that is not exact
with one of the two columns set, which the writer never stores; such a row keeps
its status and reason, and the stray column is not shown.

`expiryBasis` is returned only when stored evidence satisfies
`validRewardExpiryBasis`; otherwise it is `null`. `null` means either that
evidence was not recorded by a build before `reward-projection-v2` or that the
stored value fails validation, not that no computed expiry exists. Evidence is
not reconstructed from other columns. Validation also rejects `date` /
`no-expiry` for unverified rule versions, `no-expiry` for bounded rules or
families other than `none`, and `agree`/`disagree` with an unreadable displayed
expiry. If CORE rule `applicability_json` has unreadable `tiers` /
`validPeriod`, they are treated as a tier no claim meets and a period containing
no day, not all tiers or always valid. The shared response validator
(`api-validation.ts`) checks `RewardReadExpiryRow.expiryBasis` with
`optional(nullable(validRewardExpiryBasis))`. Responses containing damaged
evidence are rejected; `null` and an absent field (an App predating it) are
accepted. The screen performs the same validation before rendering.

No published snapshot, a different epoch or a changed restriction returns 503
(`reward_read_model_unavailable` / `reward_read_model_context_changed` /
`reward_read_model_restriction_changed`), not an empty success. Cursors use the
same `{snapshotId, readInstanceId, filterDigest, position}` as U11. A cursor for
another query (another route, `program` or window) is 400 `cursor_mismatch`,
with `mustMatch` naming the inputs that must repeat
(`["collection", "program", "from", "before"]` on expiry, absent included,
`["collection"]` on simulations;
[ADR 0123](adr/0123-summary-detail-for-large-reads.md)); another instance or a
retired snapshot is 410 `context_expired`. A different cursor is never
reinterpreted as an offset. The page size is not part of the query: a cursor
read at one offered `limit` (25, 50, 100, 200) continues at another from where
its page ended, and the next cursor is issued at the size asked now
([ADR 0119](adr/0119-cursor-page-size.md)).

#### Deadline window and summary

[ADR 0049, amendment of 2026-11-19](adr/0049-reward-expiry-basis.md#amendment-a-deadline-window-and-a-summary-on-the-expiry-read).
`GET /api/v2/rewards/expiry` takes `from` and `before` (calendar dates,
`YYYY-MM-DD`), compared with each row's `expiresOn` as text: `from` is
inclusive, `before` exclusive. Without `from` it is today's Asia/Tokyo date
(`tokyoToday` in `packages/application/src/query/reward-expiry-window.ts`, the
goal search's day); without `before` the window has no end. A malformed date is
`400 invalid_date`; a window with no day (`from` on or after `before`) is
`400 invalid_date_range`. With neither parameter the page is exactly the page
above.

- **Windowed page** (`detail` absent or `full`): the rows whose `expiresOn` lies
  inside the window, in snapshot order, paged by `limit` and `cursor` as above,
  plus `window` (the window, `fromBasis` `request` or `today`, `today`,
  `calendar`) with `rows`: how many rows of the read lay inside, before and
  after it, and how many were left out with no date (`deadline_unknown`). Rows
  are counted as the page lists them, one per bucket and rule. The window is
  part of the cursor's query: a cursor read under one window is
  `400 cursor_mismatch` under another, without one, or the other way round.
  `providerDisplaySections` stays the snapshot's complete set. Each
  page includes the matching observed lots from that snapshot, independently
  of estimate paging. Partial months count when at least one day overlaps
  the requested window. The read never estimates the exact day.
- **Summary** (`detail=summary`, unpaged: `limit` or `cursor` is
  `400 invalid_query`): per programme and unit, the buckets inside the window,
  their total and the earliest lines (20 across programmes); the
  provider-displayed portions inside it (3); and `counts` of buckets and
  displays inside, before and after the window and left out, by closed reason. A
  bucket is one bucket, not one row per rule: its rows are grouped by programme,
  holding and bucket, and one whose rows carry different deadlines (or a date
  beside none) is left out as `deadline_differs_by_rule`, never given one of
  them. Totals are `sumQuantities` per programme and unit, so two units are
  never added; a total over an amount that is not exact is `not-exact` with the
  statuses that prevented it, never a partial sum or a zero, and a stored
  "exact" value that is not a decimal-v1 decimal is read as `unparsed`
  (`decimal-v1:invalid`). A provider-displayed portion (ADR 0068) is listed,
  never added to a total. A display with no readable date is
  `display_date_unknown`; a section that displayed nothing is
  `provider_expiry_not_displayed` or `provider_expiry_unavailable`. Without a
  window every dated bucket counts as inside.
- **Observed lots** in both responses have separate counts for the
  window and for undated lots (`lot_expiry_not_displayed` or
  `lot_expiry_unreadable`). The summary includes up to 20 earliest lots
  while the answer fits below 8,192 UTF-8 bytes. If
  `providerObservedLots.truncated` is true, request the full page with
  the same window. A summary whose other data already exceeds the budget
  is refused with `413 result_limit_exceeded`.

`detail` here is opt-in: absent is `full`, the page as it was, unlike the
balance, schedule and collection quality reads whose absent `detail` is
`summary` ([ADR 0123](adr/0123-summary-detail-for-large-reads.md)). Another
value is `400 invalid_query`, as on the schedule and collection quality routes
(`invalid_request` on the tool's closed schema). A page's `detail` is not bound
to its cursor; the summary takes none.

Both read every estimate row of the snapshot (narrowed to `program`) through the
shipped page query with a bound of 1,000 rows, and filter in the App; the query
text is unchanged. A larger snapshot is `413 result_limit_exceeded`, never cut.
Today's build writes at most 400 rows (200 buckets, at most two seeded rules a
programme). Limits: `from` defaulted to today is resolved per request, so a
windowed walk that crosses Tokyo midnight without an explicit `from` is
`cursor_mismatch` on its next page; a summary lists at most 20 bucket lines and
3 displays, and its totals and counts cover the rest; `deadline_differs_by_rule`
needs a rule that computes a date, which no stored holding receives today
(§2.1).

Retained snapshots: a cursor that still names an older, retained snapshot is
refused with the same 503 code as the published one when the CORE epoch or
visibility revision that snapshot was captured under has moved since (a use
restriction invalidates the rows computed before it); it is never continued. A
rebuild that moves neither keeps such a cursor readable. The check uses the
snapshot's own capture, so a snapshot that a later build only re-verified at the
new revision (status `unchanged`) is still refused once a newer snapshot
replaces it; a request without the cursor reads the published one.
`/api/v2/balances/*` cursors behave the same way.

`/api/meta` advertises capability `rewardsV2ReadModel` (`none` / `read-d1`),
without `core-d1`. CORE never published a reward snapshot; an answer calculated
per request is not a snapshot.

<a id="デプロイ順と復旧"></a>

### Deployment order and recovery

GitHub Actions applies CORE/READ migrations, then deploys processor and app in
that order. Processor `REWARD_CLAIMS_ENABLED` and
`REWARD_READ_PROJECTION_ENABLED` are enabled in production. The App reads
published READ snapshots. The App's READ switch and fallback to CORE projections
are retired.

To stop the writer, deploy processor `REWARD_READ_PROJECTION_ENABLED=false`. No
App flag hides reward routes; expiry/simulations without a snapshot remain 503.
Do not switch back to old CORE projections. Recover damaged READ using the
[rebuild procedure](read-rebuild-runbook.md), retaining CORE
claims/rules/offers, stored inputs and original evidence.

<a id="合成データで確認したことu16"></a>

### Synthetic verification (U16)

- `packages/storage-d1/test/reward-read-writer.test.ts` — Identical input
  rebuilds exactly; changing evaluation time produces a different snapshot; an
  existing snapshot's evaluation time/calendar are immutable (G2-19). A stored
  simulation retaining only its digest becomes `not_reproducible` (G2-20).
  Triggers reject rows naming unfixed rules/offers. Chunk resends, lease loss (a
  displaced writer's chunk writes no estimate or simulation row) and
  forward-only pointers are covered. An estimate, simulation or input ref that
  fails a CHECK, and a new estimate or replay key at a written `row_seq`, fail
  their batch and leave the checkpoint where it was;
  `reward-provider-expiry.test.ts` shows the same for a provider display
  section.
- `services/processor/test/reward-read-projection.test.ts` — The lane on actual
  D1: flag-off prevents execution; lane ordering; builds lacking budget stay
  unpublished and resume with their own time; unstable capture becomes
  `pending`; dropping all READ reward tables does not change even 1 CORE
  claim/rule/offer/stored-input row and expires old cursors (G0-09).
- `services/app/test/rewards-v2-read.test.ts` — Route
  503/cursors/reproducibility, `/api/meta` advertisement and 503 without READ.
- `services/app/test/rewards-read-amount.test.ts` — An expiry row's `quantity`
  is exact with its value or non-exact with `decimal-v1:<status>`, also when a
  non-exact row keeps one stray column; every pairing the READ CHECK refuses (an
  `exact` status without both columns, a non-exact one with both, an unknown
  status) fails the read instead of being served; over all 20 pairings of five
  statuses and the two columns set or null, the read serves exactly what the
  CHECK admits. `services/app/test/page-read-rewards.test.ts` shows the route,
  `/api/agent/v1/rewards.read` and `/mcp` answer such a row with the same
  `503 catalogue_read_failed`.
  `packages/storage-d1/test/reward-read-writer.test.ts` shows the table never
  stores such a row: a plain insert fails the CHECK, and so does the writer's
  own chunk, which stores nothing and leaves the checkpoint where it was (see
  the writing rows paragraph above).

<a id="合成データで確認したことadr-0049"></a>

### Synthetic verification (ADR 0049)

- `packages/domain/test/reward-expiry-basis.test.ts` — Agreement/disagreement
  between displayed and computed expiry, unreadable displays, fixed-expiry lots,
  verified no-expiry, tier-claim records, deterministic same-day starting
  activity, each of the 13 reason codes (no date, 0 or "expired" is returned;
  cases match the closed list), 2 rule versions across validity boundaries (v1's
  last day/v2's first day, a starting day before v2, a deadline after v1,
  unreadable periods), every rule × history × kind × quantity × display
  combination retaining all buckets and unchanged quantities, `deadline_passed`
  only on evidenced civil dates, instant clocks and activity dates read on the
  rule's deadline calendar (an unknown zone dates nothing), and validator
  refusals.
- `packages/read-model/test/reward-projection.test.ts` — Reads migration-seeded
  rules unchanged and applies them to synthetic V Point/V Point Pay/Mobile Suica
  buckets with the §3 results. A program without even 1 rule gets no expiry rows
  or dates.
- `apps/web/test/rewards-contract.test.tsx` — Responses with `expiryBasis` pass
  the shared validator; damaged evidence is rejected; `null` and an absent field
  pass. The screen separates observation from derivation and labels
  missing/damaged evidence `記録がありません` ("no record").

Not verified: production D1/Workers, the current contents of actual provider
terms, production-scale pagination performance, or real stored-simulation data
(no saving writer exists and capture fixes an empty set).

[Vポイントサービス利用規約]: sources/v-point.md

[W09]: Design-review addendum 99 W09 (ANA mileage account groups)
[W10]: Same addendum W10 (ANA mileage expiry)
[W11]: Same addendum W11 (Qantas Frequent Flyer terms)
[W12]: Same addendum W12 (`楽天ポイント` (Rakuten Points) rules)
[W13]: Same addendum W13 (JRE POINT-to-Suica top-up; search excerpts only)
[W14]: Same addendum W14 (JAL Life Status program)

<a id="2026-10-09-現在の集合と種類未確認"></a>

### 2026-10-09: Current set and unclassified kinds

Current claims use `reward_bucket_claims_v2` / `reward-promotion-v3`. Since v3
the V Point common bucket with `point_type` 0 is `regular`; any other number
stays `unclassified` (ADR 0049, amendment of 2026-12-24). V Point
ranks slots only within the same capture selected by shared
`ELIGIBLE_VPOINT_RUNS`, without filling slots absent from an older array. Even
an empty array can be an eligible run when history-page-0001 is published as a
successful parse with 0 rows. This does not prove activity-window completeness.

The read finds these claims by key: the claims of the chosen V Point run, and
for most other programmes the newest published claim of each slot
([ADR 0129, amendment 2026-12-23](adr/0129-d1-rows-read-latest-state.md#amendment-2026-12-23-reward-claims-by-slot)).

`unclassified` retains quantity, displayed expiry and source refs. Consumable
quantity is `missing / bucket_kind_unclassified`, conversion excludes it, and
computed expiry is unavailable for the same reason. READ uses
`reward_expiry_estimates_v2`. Old tables/claims stay as history;
snapshots/continuations from an older release are not returned as newly
established values. A new promotion release re-promotes the stored rows and
rebuilds READ, with expiry returning 503 meanwhile. Incomplete promotion does
not seal input and returns `reward_promotion_incomplete`.
See the ADR0049 amendment (accepted when #632 merged).

<a id="v2への通常復旧の適用条件"></a>

### Conditions for normal recovery to v2

Apply CORE `0077` and READ `0004` to their respective databases, then distribute
the same release's Processor/App through the normal release path. Processor
`REWARD_CLAIMS_ENABLED=true`, `REWARD_READ_PROJECTION_ENABLED=true`,
DB/READ/DATA bindings and normal ticks must be active. A sweep processes at most
500 candidates; READ stays pending until every candidate's promotion completes.
New claims can be made from published observations, so this repair alone needs
no new capture.

With a finite healthy candidate set, stable CORE revision/visibility and writer
lease, and input sets within their bounds, the next tick retires incomplete old
builds; later ticks capture current input, write chunks, seal and publish the
pointer. Old active snapshots are refused with 503 meanwhile. After
current-snapshot publication, a new request without a cursor recovers to 200. A
cursor naming an older release stays 410, so pagination restarts from the
beginning. No old-row rewrite, CORE deletion or fallback to old READ tables is
needed.

Stopped flags, unapplied migrations, candidates the promoter keeps skipping,
incomplete parse/publication, bound overflow, repeated revision/visibility
changes or competing writer leases invalidate these recovery assumptions.
Investigate using each closed code and promotion/pointer state. Continuing
pending/503 is not success. This change has synthetic verification; production
database migration, re-promotion, READ publication and HTTP recovery are
unverified.

## Provider expiry subsets (ADR 0068)

J-POINT's observed total is one unclassified holding in points:j-point. Its
provider-expiring portion is a non-additive display section attached to the
exact total source fact, carried inside the same fixed READ snapshot. A section
belongs only to a selected total: `captureProviderExpirySections`
(`packages/read-model/src/reward-provider-expiry.ts`) attaches one to a J-POINT
balance claim whose own fact is a `displayed_jpoint_total`, or whose fact cannot
be read (its coverage is then `unknown`). When the reader selects a connection's
complete acquisition history instead of its total
([ADR 0107](adr/0107-myjcb-point-history-and-document-boundary.md)), the lots
carry their own observed expiry months and get no section, so no lot is listed
as an unconfirmed provider expiry or counted as `provider_expiry_unavailable` by
the summary; the total they replace is not selected, so that capture has no
J-POINT section for the connection. The same observed months appear in
the holdings read on each bucket and as independent rows in the expiry
read and summary (§2.1). J-POINT has no expiry rule. The portion is not
another bucket and does not enter by-kind/consumable totals, conversion or a
computed expiry rule. The total's expiry stays unattached; no remainder is
computed.

Not-displayed and unknown sections are stored even with zero display rows, and
the UI calls the expiry unconfirmed. They never become zero or no expiry. READ
0005 adds provider display sections/checkpoints and immutable snapshot section
counts. projection-input-v3 / projection-v4 fixed inputs and output digests
include the bounded provider stream; publication waits for verification of every
stream. Existing rule-derived estimates retain their rule-reference guards and
pagination. Provider sections in the expiry response are a complete bounded
companion set from the same resolved sealed snapshot.

## Conversion module boundary

`packages/domain/src/reward-conversion.ts` owns pure conversion amount
simulation and bounded route traversal. `rewards.ts` re-exports its existing
public API; reward contracts, bucket eligibility, expiry and redemption remain
in that file. The extraction preserves derivation releases and returned values.
The finite-domain tests cover conversion amounts and all directed offer graphs
on three units.

## Search eligibility at each hop

The route search checks an offer's validity and membership at its applied
calendar day, including after an earlier hop's processing delay.
`conversion-search-v2` requires a local date or containing civil period in a
compatible zone. An instant, unknown time or zone mismatch cannot establish a
whole application day and yields `needs_rule_verification`; a known day outside
the offer's period yields `offer_not_valid_at_clock`. A standing offer
(`open-ended` validity, §1) covers its first day and every later day, so it
stays a route instead of becoming `needs_rule_verification`; a `null` deadline
is never passed.

The application deadline is checked at the same day (`conversion-search-v3`). A
local-date deadline is its own calendar day (an instant: see v4 below), and a
later day is `application_deadline_passed` (`reuse_before_credit` after an
earlier hop when the wait for its credit passed it: see v5 below). A period
deadline is passed only after the period ends; a day inside the period
establishes nothing and yields `needs_rule_verification`. An `unknown` or
malformed deadline also yields `needs_rule_verification`: only `null` means no
deadline (INV05). Before v3 an unknown, malformed or period deadline was never
checked, so such an offer was a route on any day.

Since `conversion-search-v4` the deadline is judged on the application day's
calendar (the clock's zone), never an assumed one. A local-date or period
deadline of another zone is not compared and yields `needs_rule_verification`,
as a validity of another zone does (`zone_mismatch` in `compareTemporal`); a
`null` zone on either side is compatible. An instant deadline is one moment,
read as its civil date on the application day's calendar, or in its own zone
when the clock names none (`civilDateOfInstant`,
[ADR 0056](adr/0056-as-of-price-fx-selection.md)): an earlier day is a route, a
later day is passed, and the day holding the instant is
`needs_rule_verification`, because a whole day cannot be before or after a
moment inside it. A zone the runtime does not know yields
`needs_rule_verification`, never UTC. An instant clock starts on its civil date
in its own zone, and one whose zone the runtime does not know is
`clock_not_a_date`. In v3 a deadline's zone was ignored and an instant was read
by the date its offset was written in, so `2026-04-15T15:30:00Z` (00:30 on the
16th in Tokyo) refused the whole Tokyo 16th, and a day holding an instant
deadline was always a route.

Since `conversion-search-v5` a deadline passed at a later hop's application day
is `reuse_before_credit` only when the same rule establishes it as not passed on
the clock's day, the first hop's application day: then the wait for the earlier
hops' credits passed it, and only applying before a credit arrives would meet it
(§4). A deadline already passed on the clock's day, or one the clock's day does
not establish (a day inside a period deadline, the day holding an instant
deadline), is `application_deadline_passed` at any hop: the passed deadline is
established, the credit wait as its cause is not. Before v5 every deadline
passed after an earlier hop was `reuse_before_credit`, even one closed before
the clock's day or after a hop with no processing days.

An offer that cannot be taken at a state gets one `rejected` row, the first
reason in this order (an offer of another source unit is skipped with no row):
`same_offer_reuse`, `shared_quota_reuse`, `cycle_rejected`,
`needs_rule_verification` for an offer whose terms are not verified, then its
validity on the application day (`needs_rule_verification` or
`offer_not_valid_at_clock`), membership (`needs_rule_verification`), the
application deadline (`needs_rule_verification`, `application_deadline_passed`
or `reuse_before_credit`), the caller's `requiredCompletionBy` on the credit day
(`needs_rule_verification` or `completion_after_required_by`), and last the
amount. The amount's row names the refusal of `simulateConversion`
(`quantity_not_exact`, `below_minimum`, `invalid_ratio`, or the increment
division's error code), never an adjustment made on the way to it (v5): before
v5 a balance rounded down to an increment below the minimum was
`rounded_down_to_increment`, and one capped below the minimum was
`capped_by_maximum`. Because the first reason wins, a review reason earlier in
the order hides a refusal later in it: an offer whose membership is
unestablished and whose deadline has passed is `needs_rule_verification` (a
limit). The validity code says `at_clock` but is judged on the hop's application
day, so a validity that ends while an earlier hop's credit is awaited is
`offer_not_valid_at_clock`, not `reuse_before_credit` (a limit).

The `/offers/simulate` goal search starts from today's Asia/Tokyo civil date as
a `local-date` with zone `Asia/Tokyo` and basis `derived` (`searchClock` in
`services/app/src/rewards-api.ts`), so the first hop's `appliedOn` is the Tokyo
day at every hour, and an `Asia/Tokyo` offer's first and last day and its
application deadline are judged on that day. An offer whose validity, or whose
date or period deadline, names another zone is not compared with the Tokyo date
(`needs_rule_verification`); one with a `null` zone is compatible and is judged
on it. A computed goal-search answer carries that clock as `clock`, beside
`budget`: the search release names the traversal, not the day it started on, so
two answers of the same release that differ name the day each was judged from.
Before the
[ADR 0049 amendment of 2026-11-18](adr/0049-reward-expiry-basis.md#amendment-a-goal-searchs-clock-is-todays-asiatokyo-day)
the clock was the UTC date with zone `null`: between 00:00 and 09:00 JST that
was the previous Tokyo day, and an offer of any zone was judged against it.

For a tier-limited offer, a provider membership claim must name the source
program, an admitted tier and a validity date/period covering that same day.
Missing, self-reported, another program's or out-of-period claims remain
`needs_rule_verification`, rather than proving entitlement. These rejection rows
describe an unestablished condition, not proof that a future application is
impossible. No provider terms, quota, fee or acceptance policy is inferred. The
`/offers/simulate` route passes no membership claims, so every tier-limited
offer is `needs_rule_verification` there until membership is supplied.

`CONVERSION_SEARCH_RELEASE` is part of the reward projection's build digest
(`packages/read-model/src/reward-projection.ts`), so each bump
(`conversion-search-v2`, `-v3`, `-v4`, then `-v5`) builds a new projection
snapshot once; stored snapshots are not rewritten and no migration is needed.

The exhaustive eligibility test covers all 960 combinations of ten validity
shapes (including three standing-offer shapes), eight membership scenarios,
restricted/unrestricted tiers, three application days and direct/two-hop routes.
A malformed stored validity establishes no day and stays
`needs_rule_verification`. `packages/domain/test/reward-conversion.test.ts` also
pins unknown, malformed and period deadlines, and synthetic day-boundary cases:
a Tokyo or Los Angeles day against a deadline of the other zone, an instant
written in UTC that falls just after midnight in Tokyo, a last-second instant
read on both calendars, a zoneless clock, a zone the runtime does not know, an
instant clock, and the completion date below. It also pins a second hop's
deadline open on the clock's day, closed before it, and unestablished on it (a
period, an instant), and an amount refused below the minimum after rounding down
or a cap.

A caller's `requiredCompletionBy` follows the same rule on each hop's expected
credit day (v4): a later day is `completion_after_required_by`; a date or period
of another zone, a day inside a period, the day holding an instant, an `unknown`
or malformed value, and an instant read in a zone the runtime does not know (the
clock's, or its own when the clock names none) are `needs_rule_verification`. In
v3 it was compared as a bare day, ignoring its zone and reading an instant by
the date its offset was written in, and an `unknown`, malformed or period value
was not checked at all. No caller passes one today (`/offers/simulate` passes
`null`).

An instant clock is reduced to its civil day: on the day holding an instant
deadline the result is `needs_rule_verification` even when the clock's moment is
before the deadline's. This is a limit; no caller passes an instant clock today.

## My Digital Connect exchangeable amount

The exchangeable point cell has a display scope in
[ADR 0148](adr/0148-mufg-card.md). Its program reference records the
issuer's unit. Neither the card's underlying program nor an independent
balance relative to a bank or wallet is established. Do not promote a
holding, combine the amount with another source or infer an expiry.
