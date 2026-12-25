# ADR 0049: Keep the displayed and the computed reward expiry apart, each with its basis

- Status: accepted
- Date: 2026-10-08
- Issue: part of #554 (roadmap Phase 10)

## Context

The rewards model already kept the provider's displayed expiry
(`reward_bucket_claims.observed_expiry_json`) apart from the rule-based
estimate, and `estimateExpiry` returned both dates per bucket. What it did not
return was the basis of the computed side, and in several places it filled a
gap instead of reporting it:

1. A computed date did not say which rule version produced it, which period
   that version is in force for, which repository record confirms its terms,
   which activity it was counted from or which membership claims it relied on.
   The READ row kept the rule id and version and the bucket's source claims,
   nothing more.
2. When no date was computed, the reason lived only in the estimate-wide
   uncertainty codes. The V Point regular bucket, for example, had an unknown
   deadline and an empty per-bucket reason list.
3. Gaps were filled. A tier-gated rule computed a date for a member without the
   tier, or whose tier began after the anchor activity. A qualifying activity
   whose date could not be read was skipped and a date computed from the
   others, although the skipped one might have been the newest. A history of
   unknown completeness still produced a date. A rule or tier period that could
   not be read counted as covering any day. An unreadable provider display was
   called a conflict and replaced the computed date in the list. A rule version
   with an applicable period produced deadlines after that period ended.

What the repository confirms today (and therefore all a computation may use):

- migration `0033_reward_buckets.sql` seeds four rules. Only the two V Point
  rules are `verified`, both citing `docs/sources/v-point.md#4.1`:
  `rule:v-point:regular-inactivity@v1` (inactivity, one year from the last
  regular-point movement, open-ended, deadline zone assumed) and
  `rule:v-point:fixed-expiry-lot@v1` (each fixed-expiry or store-limited lot
  carries its own date). V Point Pay and Mobile Suica SF are
  `needs-rule-verification` / `unsupported`;
- the V Point history parser stores `point_div` and `point_type` as numbers with
  the meaning `unmapped-provider-enum`. No value has been mapped to "a regular
  point movement" with an observed label or an owner confirmation, so the
  projection's activity history is `UNCLASSIFIED_REWARD_HISTORY` (completeness
  `unknown`, no activities);
- no job writes `membership_state_claims`, and no seeded rule is tier-gated.

## Options considered

1. **Add reason codes to the existing rows only.** Rejected: a reader still
   could not see the rule version, activity or membership a date rests on, and
   the gap-filling above would remain.
2. **Pick one "best" deadline per bucket from display and computation.**
   Rejected: it decides silently between an observation and a derivation, which
   the existing `conflict` state exists to prevent.
3. **A per-bucket basis with both sides, one closed reason when the computed
   side is unavailable, and their agreement; tighten the derivation so it never
   fills a gap; store the basis in READ as one validated JSON object.**
   Selected.
4. **Select one rule version per bucket at programme level and emit one row per
   bucket.** Deferred. READ rows are keyed by rule version (`rule_id` and
   `rule_version` are `NOT NULL`, and a trigger requires the rule in the
   snapshot's input refs), so a bucket that no stored rule covers cannot become
   a row without rebuilding the table. Per-version rows already express a
   version boundary through `rule_out_of_force` and
   `rule_transition_unconfirmed`.
5. **Typed READ columns for every basis field.** Rejected for now: the rule,
   activity and membership facts are nested and would multiply the migration
   surface. One JSON object, validated with exact keys by the domain, is the
   same shape the API returns.

No dependency was added. The derivation reuses the repository's own role-typed
time module (`packages/domain/src/time.ts`: `addMonths`, `periodContainsDate`,
`compareTemporal`) and the validator combinators of
`packages/domain/src/guards.ts`. A second date library would duplicate the one
date implementation the domain already enforces (a date is never promoted to an
instant, INV05), and a schema library would duplicate the exact-key guards every
domain validator uses.

## Decision

### Two answers per bucket

Every `ExpiringBucket` carries `expiryBasis: { displayed, computed, agreement }`
(`BucketExpiryBasis`, validated by `validBucketExpiryBasis`).

- `displayed` is the claim's observation: the promoted value exactly (including
  `unknown` with `provider_expiry_unparsed`), the claim's `observedAt`, and its
  source fact refs. `null` when the provider displayed nothing.
- `computed` is the derivation under one rule version, stamped
  `EXPIRY_DERIVATION_RELEASE = "reward-expiry-v1"`:
  - `status`: `date` (a calendar day in the rule's deadline calendar),
    `no-expiry` (only from verified, open-ended terms of family `none`, and for
    a tier-gated version only with a required tier on the evaluation day), or
    `unavailable` with exactly one `reasonCode`;
  - `rule`: rule ref, id, version, family, verification, the version's
    `validPeriod`, the evidence refs that confirm its terms, the
    qualifying-activity policy ref and the deadline calendar;
  - `activity`: for an inactivity rule, the window ref, its completeness, its
    earliest observed day and the anchor activity (ref and day), else `null`;
  - `membership`: for a tier-gated rule, the required tiers and this holding's
    claims for them, else `null`;
  - `uncertaintyCodes`: conditions about the consumed inputs that do not
    prevent the answer (an assumed deadline zone, an older end of history not
    observed, a self-reported tier), less the reason code itself.
- `agreement` is `agree`, `disagree` or `not-comparable`. Only two calendar
  answers compare. An unreadable display, an unavailable computation or a zone
  mismatch is `not-comparable`; verified "no expiry" beside a displayed date is
  `disagree`. Any `disagree` makes the estimate `conflict`, and both dates are
  returned.

### When a date is computed

Only when every input the rule needs is present:

1. the rule is `verified`, of a family with a calculation, and in force on the
   evaluation day (an open-ended version always is; a period that cannot be read
   covers nothing);
2. the bucket's kind is in the rule's applicability;
3. for an inactivity rule: no qualifying activity has an unreadable date (under
   a `member-used` basis, a missing usage date is unreadable, not the posting
   date); at least one qualifying activity is observed (excluded kinds never
   anchor); the history's completeness is not `unknown` (a `partial` window,
   whose older end is unobserved, still contains the newest activity and only
   adds `history_incomplete`); same-day anchors are chosen by activity ref, so
   input order does not matter;
4. for a tier-gated rule: a claim of a required tier exists for this programme
   and holding and covers the anchor day (for family `none`, whose answer is
   "no expiry", the evaluation day);
5. the anchor and the computed deadline both lie inside the version's own
   period. How a later version treats a deadline that crosses the boundary is
   not recorded, so it is not guessed.

Otherwise the computed side is `unavailable` with one closed reason
(`COMPUTED_EXPIRY_REASONS`). The issue's vocabulary maps onto names the
repository already used, plus two new ones:

| Issue term            | Reason codes                                                                                                                                                                       |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rule_unknown`        | `rule_not_verified`, `rule_family_unsupported`, `rule_out_of_force`, `rule_bucket_kind_not_covered`, `qualifying_activity_policy_missing`, **`rule_transition_unconfirmed`** (new) |
| `activity_unobserved` | `no_qualifying_activity_observed`, `history_completeness_unknown`, `activity_date_unknown`                                                                                         |
| `membership_unknown`  | `membership_out_of_scope`, `membership_not_retroactive`                                                                                                                            |
| (lot deadlines)       | **`fixed_deadline_not_derivable`** (new): the rule fixes each lot's own date and only the provider's display states it                                                             |

The per-bucket `reasonCodes` now always include the computed reason. Activity
and membership are reported as consumed only for buckets the rule computes for;
a rule-level failure, an uncovered kind and a fixed-lot rule consume neither.

### The list's deadline

`deadline`/`basis` (READ `expires_on`/`deadline_basis`) stay the ordering
choice: the provider's readable display, else the computed date, else unknown.
An unreadable display is no longer a date and no longer hides a computed one.
`deadline_passed` is attached only to a day a display or a computation
established.

### Estimate state

`needs-rule-verification` for a rule-level failure; `conflict` for any
disagreement; `partial` when a covered bucket's deadline is not established
(other than verified "no expiry") or a consumed input is incomplete; otherwise
`computed`. A fixed-lot bucket whose display cannot be read is now `partial`
(before: `computed`).

### READ, API and screen

- `REWARD_PROJECTION_RELEASE` becomes `reward-projection-v2`, and the build
  digest includes `EXPIRY_DERIVATION_RELEASE`, so the next tick builds a new
  snapshot instead of reusing the published one (ADR 0035).
- READ migration `0003_reward_expiry_basis.sql` adds the nullable
  `reward_expiry_estimates.expiry_basis_json` (a JSON object). The row digest
  covers it; sealed snapshots stay immutable under the existing guards.
- `GET /api/v2/rewards/expiry` returns `expiryBasis` per row: the stored basis
  when it validates, else `null`: not recorded (a row built before v2) or a
  stored value that fails the check, never "no computed expiry". Nothing is
  reconstructed from other columns. The validator also refuses a date or "no
  expiry" under a version that cannot give one, and an agreement claimed for an
  unreadable display.
- `RewardReadExpiryRow` carries `expiryBasis?: RewardExpiryBasis | null`, and
  the shared response check
  (`packages/observation-shared/src/api-validation.ts`) validates it with
  `optional(nullable(validRewardExpiryBasis))`: a malformed basis fails the
  response; `null`, and a row without the key (a response from an App before the
  field), pass. The screen checks the basis again before rendering it.
- `/rewards` shows, per READ row, "取得元が表示した期限（観測）" and
  "規約からの算定（導出）" with the rule version, its period and evidence, the
  activity window and anchor, the membership claims, the reason in words and
  the agreement.

### What the stored buckets get today

| Programme, bucket kind                | Rule (seeded)                        | Computed side                                        | List deadline                     |
| ------------------------------------- | ------------------------------------ | ---------------------------------------------------- | --------------------------------- |
| V Point regular                       | `regular-inactivity@v1` (verified)   | `unavailable` / `no_qualifying_activity_observed`    | unknown                           |
| V Point time-limited, restricted      | `fixed-expiry-lot@v1` (verified)     | `unavailable` / `fixed_deadline_not_derivable`       | the provider's display, when read |
| V Point, under the other V Point rule | the rule that does not name the kind | `unavailable` / `rule_bucket_kind_not_covered`       | display or unknown                |
| V Point Pay, Mobile Suica SF          | `*-validity@v1` (needs verification) | `unavailable` / `rule_not_verified`                  | unknown                           |
| V Point qualification measure         | —                                    | not an expiring balance; reported beside the holding | —                                 |

No stored holding receives a computed date. That is the expected result of
this decision, not a defect: the inputs that would allow one are not confirmed.

## Consequences

- A reader can tell, for every bucket, what the provider displayed, what the
  rules computed, what the computation used, why it has no date, and whether
  the two agree. No bucket is shown with a zero quantity or as expired without
  a basis.
- Synthetic edge cases change output: tier-gated rules without a covering tier,
  unreadable-dated qualifying activities, unknown-completeness histories with an
  anchor and deadlines crossing a version boundary now yield no date; an
  unreadable display beside a computed date is no longer `conflict`; a display
  beside verified "no expiry" is `conflict`; a fixed-lot bucket with an
  unreadable display is `partial`; a tier-gated "no expiry" rule whose tier
  does not cover the evaluation day yields `membership_not_retroactive`, and the
  estimate carries `no_expiry_under_verified_terms` only when a bucket's answer
  is "no expiry"; under a `member-used` policy a qualifying activity without a
  usage date is `activity_date_unknown`, not dated by its posting. A stored rule
  whose tier list or period cannot be read is mapped to "a tier no claim names"
  and "a period covering no day", never to "every tier" or "always in force".
- A programme with no stored rule at all still produces no expiry row (the
  holdings route lists its buckets with their displays). Every seeded programme
  has at least one rule; a migration that adds a programme must add at least an
  `unsupported` rule for its buckets to appear in the expiry list.
- The evaluation day remains the UTC day of the snapshot while each rule's
  deadline calendar is its own (`Asia/Tokyo`, assumed); this limit is unchanged.
- Rollback: an older Processor writes `NULL` into the new column and the App
  reports "not recorded"; the migration is additive and stays.
- Blocked on the owner, not implemented here: a classification of V Point
  `point_div`/`point_type` values into the rule's qualifying kinds with observed
  labels, the history window's completeness, provider membership observations,
  the V Point Pay and Mobile Suica validity terms, and the deadline zone of the
  V Point terms. Until each is confirmed in the repository, the corresponding
  reason code stays.

## Verification

- `packages/domain/test/reward-expiry-basis.test.ts`: agreeing and disagreeing
  display and computation with the full rule and activity basis; an unreadable
  display; a fixed-lot display; verified `none` (open-ended, displayed,
  bounded); membership basis and another programme's claim; same-day anchor
  order; every one of the twelve reasons, each with no date, no
  `deadline_passed` and the observed quantity, and a check that the cases cover
  the closed list exactly; two rule versions across a period boundary, including
  the last day of v1 and the first day of v2, an anchor before v2 and a deadline
  after v1; an unreadable period; a combination sweep (6 rules × 2 histories × 4
  kinds × 3 quantities × 4 displays) asserting every bucket is listed,
  quantities are unchanged, and `deadline_passed` appears only on a displayed or
  computed day; a tier-gated `none` rule with a current and an ended tier;
  validator refusals (contradictory status and reason, a date or "no expiry"
  from a version that cannot give one, agreement with an unreadable display).
- `packages/domain/test/rewards.test.ts`: the existing SC11–SC14 / AT43–AT54
  cases pass unchanged; the `member-used` case also checks that a missing usage
  date yields `activity_date_unknown`.
- `packages/read-model/test/reward-projection.test.ts`: the seeded rules read
  from the migrated CORE schema, applied to synthetic V Point, V Point Pay and
  Mobile Suica buckets; every row's basis validates; the reasons per rule and
  bucket kind are those in the table above; unparsed and missing quantities stay
  non-exact; unverified rules never yield "no expiry"; a programme with no
  stored rule gets no expiry row and no date.
- `packages/read-model/test/rewards.test.ts`: a stored rule's unreadable tier
  list or period is never read as "every tier" or "always in force", and
  verified `none` terms with an unreadable period yield no "no expiry".
- `apps/web/test/rewards-contract.test.tsx`: the response with `expiryBasis`
  passes the shared validator, a malformed basis fails it while `null` and a
  row without the key pass, the screen renders both sides, and a missing or
  malformed basis is shown as "not recorded".
- `packages/storage-d1` and `scripts/core-schema-ledger.test.ts`: the READ
  migration list and the regenerated `infra/schema/read-ledger.*`.

## Amendment: current V Point snapshot and unclassified buckets

- Status: accepted (merged 2026-10-10 in #632)
- Date: 2026-10-09
- Issue: #554; current capture selection consumes #542's shared contract

### Context and options

The old promotion inferred `time-limited` from an expiry display and `regular`
from its absence. The official My Page FAQ also displays a regular-point
expiry, so this inference cannot classify a source bucket. The numeric type is
unconfirmed for this promotion. The old reader separately ranked every array
slot across all published claims: a new array with one slot could retain two
slots from an older capture. An array position is not a durable lot identity.

Dropping unknown buckets would lose a displayed expiry and amount. Calling
them regular, time-limited or qualification would invent a meaning. Editing
the old migration or claims would destroy their recorded interpretation.
Serving old snapshots through a compatibility union would retain that wrong
classification. We instead add one closed kind and replace the current claim
and estimate stores additively. There is one current API and promotion path.

### Decision

1. `unclassified` means the bucket kind is not confirmed. It retains quantity,
   restriction refs, displayed expiry, observation time and source-fact refs.
   It remains in holdings and expiry rows. The consumable summary is `missing`
   with `bucket_kind_unclassified` when such a bucket might change the total;
   its exact original quantity stays in the per-kind summary. Conversion
   excludes it, and expiry computation refuses it with that same closed code,
   even if a synthetic rule attempts to cover the kind. Displayed expiry is
   still an observation and never becomes a computed expiry.
2. CORE `0077_reward_bucket_claims_v2.sql` adds `reward_bucket_claims_v2` with
   the expanded kind CHECK, append-only and published-parse guards, the same
   source-fact references and revision triggers. `reward-promotion-v2` writes
   there. V Point common buckets are unclassified regardless of the expiry
   field; structural store restrictions and qualification measures keep their
   supported meanings. The original balance row preserves the numeric enum,
   raw locator and provider fields. Old v1 claims remain historical and are
   neither copied as confirmed v2 claims nor rewritten.
3. V Point current claims are confined, before slot ranking, to
   `ELIGIBLE_VPOINT_RUNS` / `VPOINT_MEMBER` in `current-captures.ts`. This is
   the existing Transactions/Balances published-capture contract extracted
   by #542, not a second selection implementation. A pending, failed or
   unpublished page retains the previous eligible capture. An eligible new
   capture removes slots absent from its array, including an empty array.
   Reordering does not resolve lot identities. The shared predicate proves its
   shipped capture eligibility only, not lifetime activity coverage, enum
   semantics, or new guarantees about malformed parser/artifact associations.
4. READ `0004_reward_unclassified_buckets.sql` adds
   `reward_expiry_estimates_v2`. Its kind CHECK admits unclassified;
   fixed-input, chunk-conflict, rule-ref and sealed-row guards remain. Old
   estimate rows and snapshots are preserved. New readers/writers use the new
   table. The App refuses a snapshot or cursor from the old promotion/projection
   release instead of reporting an empty successful page or old kinds as
   current.
5. `reward-projection-input-v2`, `reward-projection-v3`, `reward-model-v2` and
   `reward-expiry-v2` make the changed interpretation a new input/build
   identity. The existing input content fixes the v2 claim rows, their source
   refs, quantities/displays, promotion release, rules and evaluation calendar.
   Their digest and input-ref digest change with their content. An incompatible
   unfinished build is retired, then a later tick captures afresh; a current
   compatible build still resumes from its original input. A bounded promotion
   backlog yields `pending / reward_promotion_incomplete`, so it is never sealed
   as an empty or partial current holding.

### Deployment and limits

Normal migrations precede the new code. With the existing promotion and READ
flags enabled, bounded sweeps re-promote already-published observations into
v2, then rebuild READ. No provider login or raw download is required for this
repair. Until a current compatible snapshot is published the expiry route is
unavailable. Historical v1 source claims and sealed READ rows are retained;
no domain financial adoption, audit/command/MCP/auth change is part of this PR.

This amendment does not complete #554. Activity history remains the recorded
unclassified/unknown window, and the old open-ended rule seed is untouched.
No real holding receives a computed date. The public UI evidence recorded in
`docs/sources/v-point.md` establishes several display labels, but does not
establish `point_type=0` as regular, the Article 3 date field, cancellation
relations or historical terms transitions. Those gaps are not filled from a
sign, display text or the latest transaction.

The next actual-activity input must fix, per holding and same capture, enum
classification release and evidence, page/filter/sort/window completeness,
posted/used dates, terms effective period and transition confirmation. Its
unknown result must be explicit: an unknown enum must not silently become an
excluded activity, an unconfirmed posted basis must not borrow `asOf`, and an
unconfirmed terms transition must not retroactively use today's policy. This
broader adapter is deferred until those meanings are confirmed; this PR does
not add an empty wrapper and claim it completes the issue.

### Verification

The SQL change deliberately differs from the frozen shipped query on shrinking
and empty captures; it is a semantic correction, not an equal-output cost
rewrite. A same-snapshot fixture preserves the shipped selection. Synthetic
array reordering, shrinking, zero-row history, missing publication, failed
fetches, tied capture times, replacement/rollback and seeded random snapshot
sets follow the new set oracle. Tests apply the full schema with foreign keys
and without ANALYZE. Plan checks cover keyed claim-to-parse lookups; the reused
capture CTE retains its existing scans, automatic indexes and temporary sorts.
Domain/API/web tests keep dated and undated unknown buckets, quantities and
source refs, refuse computed/converted quantities, and render 種類未確認.
Migration/promotion tests preserve v1 rows, re-promote with the new release,
enforce append-only/current-publication guards and bump the source revision.

## Amendment: bounded offer set for offer simulation

- Status: accepted (merged 2026-11-06 in #937)
- Date: 2026-11-06

No ADR recorded the offer read of `GET /api/v2/rewards/offers/simulate`.
This ADR's rule, that a gap is reported rather than filled, is the one the
route broke, so the decision is recorded here.

### Context

The route read the offer set through the reward reader's `offers` page:
`CONVERSION_OFFERS_SQL` in `offer_id, version` order with
`LIMIT REWARD_PAGE_LIMIT + 1` (201). It used `rows` (at most 200) and ignored
`coverage.truncated`. With 201 or more stored offers a goal search ran over
the first 200 only: an offer outside that page could not appear, so a path
that needed it came back as `paths: []`, indistinguishable from "no path among
the stored offers", and the candidate and `rejected` lists could be narrower
than the stored set without saying so. `searchCoverage: "bounded"` described
the depth and candidate caps, not this. The READ capture already reads the
same query and refuses a larger set with `offer_set_too_large` (OFFER_BOUND
200 in `services/processor/src/reward-read-projection.ts`).

### Options considered

1. Keep the single page and answer from it with a `truncated` flag beside
   the paths. Every existing field would still look complete to a caller that
   ignores the flag; rejected.
2. Page through every offer deterministically. This is unbounded D1 work on a
   GET, while the search itself stops after `maxExpansions` (500) offer
   examinations across all hops, so it would still not see every offer of a
   large set; and it would diverge from the READ capture's bound; rejected.
3. Read once up to the existing bound, report the bound on every answer, and
   refuse with a closed code when it is exceeded, as the READ capture does.

### Decision

Option 3. Every `/offers/simulate` answer carries
`offerCoverage: {limit, truncated}` from the reader page (`limit` is
`REWARD_PAGE_LIMIT`, 200). When `truncated` is true nothing is computed: the
answer is `simulation: null`, `searchCoverage: "bounded"`, the
`offerCoverage`, `reasonCodes: ["offer_set_too_large"]` and the search
release, with no `paths` and no `rejected` list. The check precedes the
`no_stored_offer` answer and applies to both forms of the request: a goal
search reads every stored offer, a named offer reads that offer's versions.
No query, bound, page size, search budget or evaluation calendar changes;
the reader already reported the truncation. The addenda below add the
`version` parameter, the search's `stoppedBy` and the goal search's
`source_unit_not_selected` refusal.

### Consequences

An answer computed from offers always read every matching stored offer
(`truncated: false`). Beyond 200 stored offers goal search is unavailable
until the bound is revisited together with the READ capture's `OFFER_BOUND`
and the search's expansion budget. Whether a budget cap stopped the search
is reported by the second addendum below. No client
in the repository reads this route's body (the web app, MCP tools and the
shared response validators do not; the API conformance harness checks only
its status and `cache-control`, which the refusal keeps at `200` and
`no-store`), so the additive field and the refusal change no consumer.

### Verification

`services/app/test/rewards-api.test.ts`: every answer (named offer, goal
search, no stored offer) carries `offerCoverage {limit: 200, truncated:
false}`. With 200 synthetic offers stored whose ids sort before the only
offer that reaches the goal, the search answer before this change was
`paths: []`; it is now `offer_set_too_large` with `truncated: true` and no
`paths` or `rejected`, while a named-offer simulation of that offer still
computes.

### Addendum: a named offer's version is chosen by the caller

The named-offer form simulated `offers.rows[0]`: the first stored version in
`version` text order, whatever other versions were stored. Versions are
append-only reference claims (`PRIMARY KEY(offer_id, version)`; the triggers
say "publish a new version"), each with its own validity period. Nothing in
the schema, the domain or `docs/rewards.md` marks one version current: there
is no adoption pointer, and version text has no defined order (`v10` sorts
before `v2`). Choosing the newest by text or by `recorded_at`, or the one in
force today, would guess a meaning nobody recorded.

Options: keep the first row (answers for a version nobody chose; rejected);
pick the newest or the one in force (a guessed rule for overlapping or
corrected versions; rejected); refuse the ambiguity and let the caller name
the version (chosen).

Decision: `GET /api/v2/rewards/offers/simulate` accepts `version`, only
together with `offer` (otherwise `400 invalid_query`); `REWARD_REQUEST_SCHEMA`
lists it. A single simulation of an offer with more than one stored version
and no `version` answers `simulation: null`, `offerVersions` (every stored
`offerId@version`) and `reasonCodes: ["offer_version_not_selected"]`. A
`version` that is not stored answers `no_stored_offer`. A goal search is
unchanged: every stored version is its own candidate, named by its
`offerRef`. The bound check of this amendment runs first.

Verification: `services/app/test/rewards-api.test.ts` stores two versions of
one synthetic offer with rates 1/2 and 1/4. Before this change the unnamed
request silently simulated `v1`; now it is `offer_version_not_selected` with
both refs, `version=v1` and `version=v2` receive 1,000 and 500 from 2,000, an
unstored version is `no_stored_offer`, and `version` without `offer` is 400.
`apps/web/test/api-schema.test.ts` pins the parameter list.

### Addendum: the search reports the caps that stopped it

Within the offer bound a search could still end early: `findConversionPaths`
stops examining offers at `maxExpansions` (500 examinations, counted across
every hop) and stops adding or expanding at `maxCandidates` (8). The answer
carried `budget` only, so `paths: []` after an exhausted budget read the same
as "no stored offer reaches the goal".

Options: report only `expansions` (a caller compares it with the budget, but
`expansions === maxExpansions` cannot tell a search that stopped from one that
finished on its last allowed examination; rejected alone); a single boolean
(loses which cap; rejected); the count plus a closed list of the caps that
actually stopped it (chosen).

Decision: `ConversionSearchResult` gains `stoppedBy: SearchStop[]`, closed
codes `max_expansions` (an offer was left unexamined) and `max_candidates` (a
goal path was dropped, or a state below the depth left unexpanded, because the
list was full), in `SEARCH_STOPS` order. The goal-search answer of the route
carries `expansions` and `stoppedBy` beside `budget`. The depth cap is the
search's definition and is not a stop. The search order, budget values,
`searchCoverage` (still `bounded`) and the paths found are unchanged, and no
stored or projected value includes the result.

Verification: `packages/domain/test/rewards.test.ts` runs one offer list three
times. Examining all three offers finds the path with `stoppedBy: []`, and a
two-examination budget gives `paths: []` with `expansions: 2` and
`stoppedBy: ["max_expansions"]`. A one-candidate list with two goal offers
reports `max_candidates`, at depth 1 and at depth 2. An unverified-only search
reports `stoppedBy: []`. A seeded property test over 1,500 random small
offer graphs compares each capped search with the same search uncapped: the
capped paths are always the first paths of the uncapped search, an empty
`stoppedBy` always means the same paths, `rejected` list and `expansions`,
and a reported stop always dropped a path or left an examination undone.
`services/app/test/rewards-api.test.ts` checks the route reports
`expansions: 2` and `stoppedBy: []` for the fixture search.

### Addendum: a goal search's starting unit is chosen by the caller

- Date: 2026-11-06

Context: a goal search without `unit` started from
`matching[0].fromUnitRef`, the source unit of the first offer in the
reader's `offer_id, version` order. With offers from more than one source
unit stored, that is an arbitrary pick, the same guess the first addendum
removed for versions: the stored offers do not say which unit the caller
holds. The answer depended on which offer id sorts first, and a start from a
unit that reaches nothing returned `paths: []`, read as "no path to the goal"
while another stored source unit reached it.

Options: keep the first row's unit (answers for a holding nobody named;
rejected); search from every source unit and merge the paths (changes the
answer's meaning, multiplies the expansion budget per start, and still says
nothing about which unit the caller holds; rejected); pick a unit by a rule
such as the one with the most paths or the caller's holdings (a guessed rule,
and holdings are another route's read; rejected); refuse the ambiguity and
let the caller name `unit` (chosen).

Decision: when a goal search has no `unit`, the route collects the distinct
`fromUnitRef` values of the matching offers (every stored offer, or the named
offer's versions). With exactly one, the search starts from it, as before.
With more than one, nothing is computed: the answer is `simulation: null`,
`searchCoverage: "bounded"`, the `offerCoverage`, `sourceUnits` (every
distinct source unit ref, in code-unit order, so the list does not depend on
reader order) and `reasonCodes: ["source_unit_not_selected"]`, with no
`paths` or `rejected` list. The list is not filtered by reachability, by an
offer's verification or deadline, or by the goal unit: whether a unit reaches
the goal is the search's answer, and the search has not run. A search from
the goal unit itself never finds a path (`findConversionPaths` counts the
start unit as visited, so a return to it is `cycle_rejected`), but the goal
unit stays in the list: `quantity` is read in the start unit, and dropping
the goal unit would read a caller's goal-unit quantity as another unit's. A
given `unit` is used as before and is not checked
against the list. The bound check and `no_stored_offer` run first, so the
refusal never applies to an empty or truncated offer set. The single
simulation form is unchanged: after the version check it has one offer, and
`unit` still defaults to that offer's source unit. No query, schema
parameter, search budget or domain function changes.

Consequences: a goal search without `unit` succeeds only over a store whose
matching offers leave one unit; otherwise the caller adds `unit`. The API
conformance harness requests `goal=points:b&quantity=1000` without `unit`;
the one target that advertises `rewardsV2` (the worker fixture in
`services/app/test/conformance.test.ts`) stores no offers, so it receives
`no_stored_offer` before this check, and the harness still checks only
status and `cache-control`. No client in the
repository reads this route's body.

Verification: `services/app/test/rewards-api.test.ts` stores two synthetic
offers to one goal from two source units, with offer ids sorted opposite to
the units. Naming either unit returns a different single path. Before this
change the unnamed request started from the fixture offer's unit, the first
stored row, and answered `paths: []`; it now answers
`source_unit_not_selected` with `sourceUnits` equal to the distinct
`from_unit_ref` values stored, sorted, and no `paths` or `rejected`. A goal
search naming one of the two offers, which has one source unit, still finds
its path without `unit`.

## Amendment: a goal search's clock is today's Asia/Tokyo day

- Status: accepted (merged 2026-11-19 in
  [#1418](https://github.com/risu729/kogane/pull/1418))
- Date: 2026-11-18

### Context

`GET /api/v2/rewards/offers/simulate` with `goal` starts `findConversionPaths`
from a clock the route builds. It was
`{kind: "local-date", value: new Date().toISOString().slice(0, 10), zone: null}`:
the UTC date, with no zone. `docs/rewards.md` listed this as a limit of the
route's clock. Two things were wrong with it:

- From 00:00 to 09:00 JST the UTC date is the previous Tokyo day. An
  `Asia/Tokyo` offer whose validity starts on the Tokyo day was
  `offer_not_valid_at_clock` until 09:00, an offer whose application deadline
  was the previous Tokyo day was still offered as a path, and every hop's
  `appliedOn` and `creditExpectedOn` were a day early.
- A `null` zone is compatible with any zone (`compareTemporal`, and the
  search's `coversApplicationDay` and `deadlinePassed`), so an offer whose days
  are another zone's (`Europe/London`, say) was judged against the UTC date as
  if the calendars agreed.

The other Tokyo-dated reads of this app (reported state, reported holdings
change, reconstructed state, collection freshness) already take today as the
Asia/Tokyo civil date, and the search's domain functions already honour a
clock's named zone.

### Options considered

1. Keep the UTC date with zone `null` and leave the limit written down. The
   search would keep answering a day off for nine hours of every Tokyo day;
   rejected.
2. The Asia/Tokyo date with zone `null`. The boundary error goes for
   `Asia/Tokyo` offers, but an offer of another zone would still be judged
   against a Tokyo date as if the zones agreed: the same error, moved; rejected.
3. The Asia/Tokyo date with zone `Asia/Tokyo`. The day is right for `Asia/Tokyo`
   and zoneless offers, and an offer of another named zone is not compared, so
   its validity or deadline is a review reason (INV05) rather than a guess.
4. Search each offer on its own zone's today. The search takes one clock and
   carries one day per state through every hop's processing delay; one day per
   offer zone would be a new traversal (a `CONVERSION_SEARCH_RELEASE` bump) for
   offers of another zone, of which no stored or seeded offer is known
   (`docs/rewards.md`: no `conversion_offers` rows are seeded); rejected.

### Decision

Option 3. The route's clock is `searchClock(Date.now())` in
`services/app/src/rewards-api.ts`:
`{kind: "local-date", value: <the Asia/Tokyo civil date>, zone: "Asia/Tokyo", basis: "derived"}`,
computed as the UTC date of `now + 9 h` (Asia/Tokyo has no daylight saving
time), as the reported-state reads compute it. Nothing in `packages/domain`
changes, so `CONVERSION_SEARCH_RELEASE` stays `conversion-search-v5`: the
traversal is the same and only its input day changes. Because the release names
the traversal and not its input, a computed goal-search answer carries the clock
it started from as `clock`, so two answers of the same release that differ name
the day and zone each was judged on. A bump would also change the reward READ
projection's build digest, which includes the release, and rebuild a snapshot
whose rows do not change.

### Consequences

- The first hop's `appliedOn` is the Tokyo day at every hour, and validity,
  application deadlines and later hops are judged from it.
- An offer whose validity (a date, period or `open-ended` value) or whose date
  or period application deadline names a zone other than `Asia/Tokyo` is
  rejected as `needs_rule_verification` at every hour, unless a reason earlier
  in the rejection order rejects it first (an `Asia/Tokyo` validity that does
  not cover the Tokyo day is `offer_not_valid_at_clock` before another zone's
  deadline is read). Before, it was compared
  with the UTC date. An instant deadline is read on the Tokyo calendar
  (`civilDateOfInstant`), not on its own zone's. An offer with a `null` zone
  is compatible and judged on the Tokyo day.
- A named-offer simulation without `goal` takes no clock and is unchanged.
  `availableForOffer` is still called without a clock on that path
  (`docs/rewards.md`, a limit).
- The reward READ projection's expiry clock (`evaluationClock` in
  `packages/read-model/src/reward-projection.ts`, the UTC day of the
  evaluation instant) is part of the projection's build digest and is not
  changed here.
- No client in the repository reads this route's body (first amendment
  above), and no agent tool runs this route. A computed goal-search answer
  gains one field, `clock`; the refusals (`offer_set_too_large`,
  `no_stored_offer`, `source_unit_not_selected`) and the named-offer answer are
  unchanged.

### Verification

`services/app/test/rewards-api.test.ts` ("starts a goal search on today's
Asia/Tokyo day, ...") stores three synthetic offers and fakes the clock, and
checks every answer's `clock`. At
16:00 UTC on a day (01:00 JST the next day), an `Asia/Tokyo` offer valid from
the Tokyo day is a path whose hop is applied on the Tokyo day and credited
three days later, and one whose deadline is the previous Tokyo day is
`application_deadline_passed`; one second before Tokyo midnight both answers
are the other way round. A `Europe/London` offer is `needs_rule_verification`
at both instants. Before this change the 16:00 UTC search answered the first
offer with `offer_not_valid_at_clock` (the test fails on the old route).

## Amendment: a deadline window and a summary on the expiry read

- Status: accepted (merged 2026-11-20 in
  [#1460](https://github.com/risu729/kogane/pull/1460)). Owner approval was
  required before merge: it changes the published input schema of
  `kogane.rewards.read` (three new optional arguments) and the query parameters
  of `GET /api/v2/rewards/expiry`.
- Date: 2026-11-19
- Tracking: [issue 1414](https://github.com/risu729/kogane/issues/1414)
  (everyday questions in one or two MCP calls, each answer under 8 KB;
  question Q8, "Which reward points expire soon?", gap G5 of the
  everyday-questions audit plan)
- Builds on: [ADR 0081](0081-ui-parity-through-mcp.md) (a route and its MCP
  read are two adapters over one reader), [ADR 0119](0119-cursor-page-size.md)
  (a cursor continues at another offered page size), the amendment of
  2026-11-18 above (today's Asia/Tokyo day),
  [ADR 0068](0068-provider-reward-expiry-subsets.md) (provider-displayed
  portions)

### Context

`kogane.rewards.read` with `collection: "expiry"` answers the published
snapshot's estimate rows in pages of 25 to 200 (default 50), each row with its
full `expiryBasis`, beside the snapshot's complete provider display sections.
It has no date filter and no compact form. An MCP client shows the first 8 KB
of a result, so to answer Q8 a client had to page through every row and filter
and add by date itself. Two traps sit in that client arithmetic: the READ build
writes a row for every rule of a bucket's programme (V Point has two), so
adding rows counts a V Point bucket twice (INV06); and a J-POINT expiring
portion is a part of a displayed total, never a bucket (ADR 0068), so adding
it to anything double counts.

Measured on the synthetic store of
`services/app/test/reward-expiry-window.test.ts` (23 buckets of V Point, V Point
Pay and J-POINT; 45 rows), as the bytes of the MCP result's structured content:

| `kogane.rewards.read` arguments                             |  Bytes |
| ----------------------------------------------------------- | -----: |
| `{collection: expiry}` (50-row page; unchanged)             | 70,995 |
| `{collection: expiry, before}` (10 rows in the window)      | 12,447 |
| `{collection: expiry, detail: summary, before}` (4 buckets) |  1,882 |
| the same, a wider window (6 buckets, one display)           |  2,663 |
| `{collection: expiry, detail: summary}` (no window)         |  5,293 |

`packages/application/test/reward-expiry-window.test.ts` builds a summary at
its line limits with promotion-shaped references (60 V Point buckets under two
rules, two more programmes, eight J-POINT sections): 6,875 bytes.

### Options considered

1. **A window on the full page only.** Smaller pages, but the client still adds
   rows itself, with both double-counting traps; rejected.
2. **A window filter in the page's SQL.** The index
   `reward_expiry_estimates_v2_deadline` would serve it, but a summary needs
   every row of a bucket to count it once and to see a bucket whose rules
   disagree, and the left-out counts need the rows outside the window; a second
   SQL text would need the rewrite proof (frozen legacy SQL, differential and
   plan tests) for no saving at this size; not chosen.
3. **Read the snapshot's rows whole, bounded, and window and summarize them in
   pure functions the route and the tool share (chosen).** The shipped page
   query is reused unchanged with a larger `LIMIT`; the build caps a snapshot
   at 200 buckets, so the read is bounded.
4. **`summary` the default, as
   [ADR 0123](0123-summary-detail-for-large-reads.md) makes it for the balance,
   schedule and collection quality reads.** ADR 0123 left the reward reads'
   defaults unchanged, and the web page reads the full page. Here `detail`
   defaults to `full`, so no published answer changes; a later change can make
   the expiry read's default `summary` as ADR 0123 did for its reads.

### Decision

Option 3, in `packages/application/src/query/reward-expiry-window.ts`, called
by `rewardExpiryFromRead` (`services/app/src/rewards-read.ts`), which both
`GET /api/v2/rewards/expiry` and `kogane.rewards.read` run.

1. **Window.** `from` and `before` are calendar dates (`YYYY-MM-DD`, a real
   day), compared as text with each row's `expiresOn`: `from` inclusive,
   `before` exclusive. Without `from` the window starts on today's Asia/Tokyo
   date, `tokyoToday(now)`, the function the goal search's clock now calls
   too; without `before` it has no end. A malformed value is
   `400 invalid_date`; `from` on or after `before` is `400 invalid_date_range`.
   The answer states the window it used, with `fromBasis` (`request` or
   `today`), `today` and `calendar: "Asia/Tokyo"`. `expiresOn` is a date in
   the rule's or the provider's calendar, which this ADR already records as
   assumed `Asia/Tokyo`.
2. **`detail`.** `full` (the default) or `summary`; another value is
   `400 invalid_query` on the route and `400 invalid_request` on the tool's
   closed schema. Without a window, `full` is the page exactly as before.
3. **Windowed page** (`full` with a window): the rows inside the window, in
   snapshot order, paged by `limit` and `cursor`, plus `window.rows`: how many
   rows of the read were inside, before and after, and left out with no date
   (`deadline_unknown`). The cursor's query binds `from` and `before` as
   resolved: a cursor of one window is `400 cursor_mismatch` under another,
   with no window, or the reverse. An unwindowed read keeps the scope
   `{ program }` it had, so its cursors are unchanged, and ADR 0119's
   page-size continuation holds within a window. `providerDisplaySections`
   stays the snapshot's complete set.
4. **Summary** (`detail: summary`; unpaged, so `limit` or `cursor` is
   `400 invalid_query`): `{ detail, window, programs, providerDisplays,
   counts, lineLimit, snapshot }`.
   - A bucket is the rows of one programme, holding and bucket. Its deadline
     is the one date all its rows carry; rows with no date make it
     `deadline_unknown`, rows that disagree (two dates, or a date beside none)
     `deadline_differs_by_rule`. Neither is in or out of a window: each is
     counted under its reason.
   - `programs`: per programme and unit, the buckets inside the window, their
     `total` and the earliest lines (`holdingRef`, `bucketRef`, `kind`,
     `expiresOn`, `basis`, `amount`), at most 20 across programmes, ordered by
     date. The total is `sumQuantities` over each bucket's amount once, so two
     units are never added; when any amount is not exact it is
     `{ status: "not-exact", value: null, reasonCodes }` with the operands'
     statuses, never a partial sum or a zero (INV05). A stored "exact" amount
     that is not a decimal-v1 decimal is `unparsed` (`decimal-v1:invalid`).
   - `providerDisplays`: the provider-displayed portions inside the window, at
     most 3, each with its parent bucket and display references; never added
     to a total or to another portion.
   - `counts.buckets` and `counts.providerDisplays`: inside, before, after,
     and `leftOut` by the closed `REWARD_EXPIRY_LEFT_OUT_REASONS`
     (`deadline_unknown`, `deadline_differs_by_rule`, `display_date_unknown`,
     `provider_expiry_not_displayed`, `provider_expiry_unavailable`).
   - Without a window every dated bucket and display counts as inside.
5. **Bound.** Both forms read every estimate row of the snapshot (narrowed to
   `program`) through the shipped `REWARD_ESTIMATE_PAGE_SQL` with
   `LIMIT 1001`; more than 1,000 rows is `413 result_limit_exceeded`, never
   cut. The query text does not change, so no rewrite proof or index is
   needed and no migration is added.
6. **Tool.** `kogane.rewards.read` takes `from`, `before` and `detail`; its
   description names the window, the summary, its line limits and every
   closed code above (about 1,640 characters of the 2,048 allowed), and
   `test/ui-mcp-parity.test.ts` fails if one is missing. The shared request
   schema (`REWARD_REQUEST_SCHEMA`) and response check (`api-validation.ts`)
   accept the new parameters, the windowed page and the summary.

### Consequences

- Q8 is one call: `{collection: "expiry", detail: "summary", before: <date>}`.
- No answer changes for a request without the new parameters; the web page is
  unchanged.
- A windowed or summary read costs one read of the whole snapshot's rows (at
  most 400 rows with today's seeded rules) instead of one page.
- The grant is unchanged: the reward page read needs `records.read` over the
  whole store, and a source- or account-scoped grant is refused
  `403 evidence_restricted`, never served a filtered summary. A grant has no
  programme scope; every MCP client holds the whole-store grant (ADR 0084).
- The audit record counts a summary's `programs` as its rows (the page rule of
  `toolRows` takes the first list of the answer).

Limits:

- `from` defaulted to today is resolved per request: a windowed walk without
  an explicit `from` that crosses Tokyo midnight is `cursor_mismatch` on its
  next page.
- A summary lists at most 20 bucket lines and 3 displays; its totals and
  counts cover the rest, and a narrower window lists them.
- `deadline_differs_by_rule` needs a rule that computes a date; no stored
  holding receives one today (the table above).
- A windowed full page counts rows (one per bucket and rule), a summary
  buckets.
- ADR 0123 merged first: this route's `cursor_mismatch` names `mustMatch:
  ["collection", "program", "from", "before"]`, absent included. Its
  `detail` stays opt-in here (absent is `full`), unlike the reads ADR 0123
  defaults to `summary`.

### Verification

- `packages/application/test/reward-expiry-window.test.ts`: today at
  14:59:59.999 and 15:00:00.000 UTC; the window's inclusive and exclusive
  ends; malformed dates and windows with no day; a full page's rows and
  counts; a bucket under two rules counted once with an exact decimal total;
  undated and disagreeing buckets left out by reason; unparsed, missing and
  malformed amounts making a total not exact; two units of one programme as
  two totals; the line limit with every bucket in the total; displays listed
  apart and every section reason counted; a summary at its line limits under
  8 KB; the summaries passing the shared response check.
- `services/app/test/reward-expiry-window.test.ts`, over a snapshot the
  Processor's lane builds from synthetic claims: the summary is the same
  `data` on the route, `/api/agent/v1/rewards.read` and `/mcp`, under 8 KB;
  a not-exact total and a provider portion apart; the default `from` before
  and after Tokyo midnight; a windowed walk at 25 and 50 rows, its cursor
  refused under another window, without one and from an unwindowed walk;
  a cursor of a defaulted `from` kept under the same day named explicitly
  and refused past Tokyo midnight, while one of an explicit `from` is kept;
  the unwindowed page without `window` and equal with `detail=full`; the
  refusals on every path; a source- or account-scoped grant refused; a
  snapshot over 1,000 rows `413` on both forms.
- `services/app/test/ui-mcp-parity.test.ts`: the tool description names every
  closed code, says that without `from` or `before` nothing is windowed, and
  stays within 2,048 characters.

## Amendment: an unreadable deadline calendar computes nothing

- Status: accepted (merged 2026-11-22 in
  [#1520](https://github.com/risu729/kogane/pull/1520))
- Date: 2026-11-21

### Context

`expiryRule` in `packages/read-model/src/rewards.ts` split the stored
`deadline_calendar_ref` (`zone:dayBoundary:zoneBasis`) and filled every gap:
an empty or missing zone became `UTC`, any day boundary other than
`start-of-day` became `end-of-day`, and any basis other than `documented`
became `assumed`. The zone was not checked against time-zone data. So `""`
read as `UTC:end-of-day:assumed`, and `:end-of-day:documented` as a
_documented_ `UTC` zone, which also dropped `deadline_zone_assumed` for a zone
nobody gave. A rule with such a reference computed dates stamped with a zone
its terms never named. The seeded references (`Asia/Tokyo:end-of-day:assumed`,
CORE migration 0033) are well formed, so no stored rule is affected today; the
gap is in what the reader accepts.

### Options considered

1. Keep the defaults. A missing calendar keeps turning into UTC, a guess ADR
   0004 forbids and INV05 calls a missing value read as a value; rejected.
2. Treat a malformed reference as `family: "unsupported"` or
   `needs-rule-verification`. The family and verification are stored facts of
   their own and would be misreported in the computed basis; rejected.
3. Read the reference strictly and leave the calendar `null` when it cannot be
   read; the domain then refuses the rule with a closed reason, as it does for
   an unresolved qualifying-activity policy.

### Decision

Option 3.

- `deadlineCalendar(ref)` accepts exactly three parts: a zone the runtime's
  time-zone data knows (`canonicalZone`, keeping the stored spelling), a day
  boundary of `end-of-day` or `start-of-day`, and a basis of `documented` or
  `assumed`. Anything else is `null`.
- `ExpiryRule.deadlineCalendar` and `ExpiryRuleBasis.deadlineCalendar` are
  `DeadlineCalendar | null`; `validExpiryRule` and `validBucketExpiryBasis`
  accept `null` and still refuse a malformed calendar object.
- `estimateExpiry` makes a `null` calendar a rule-level failure after the
  existing ones: every bucket's computed side is `unavailable` with the new
  closed reason `deadline_calendar_unreadable`, for every family (a date is
  not derived, and verified terms of family `none` do not yield "no expiry"
  either). No existing reason fits: `rule_family_unsupported` would say the
  terms are not reduced to a family when the family is known, and
  `deadline_zone_assumed` qualifies an answer rather than refusing one. The
  estimate is `needs-rule-verification` and carries `rule_family_unsupported`,
  the mapping already used for `qualifying_activity_policy_missing`, so
  `REWARD_UNCERTAINTY_CODES` is unchanged. `deadline_zone_assumed` is raised
  only for a calendar that was read and says `assumed`.
- `EXPIRY_DERIVATION_RELEASE` is `reward-expiry-v3`: the same stored rule can
  now produce a different reason. The reward READ build digest includes it, so
  the Processor builds a new snapshot; `REWARD_PROJECTION_RELEASE` is
  unchanged, and the App keeps serving the current snapshot until then.

### Consequences

- A rule whose calendar reference is malformed shows its buckets with an
  unknown deadline and `deadline_calendar_unreadable` (labelled on the
  Rewards page); a provider display is still returned as an observation.
- The seeded rules read and compute exactly as before; only the stamped
  derivation release changes.
- The day boundary is checked but not yet consumed by any computation: a
  computed deadline is a civil date in the rule's zone, not an instant.
- Whether an alias zone (`Japan`) is known depends on the runtime's
  time-zone data, as for every other `canonicalZone` reader.

### Verification

- `packages/read-model/test/rewards.test.ts`: `""`, `:end-of-day:documented`,
  missing and extra parts, an unknown or wrongly cased day boundary, an empty
  or unknown basis, an unknown zone and an offset each give a `null` calendar
  and an estimate that is `needs-rule-verification`, computes no date, carries
  `deadline_calendar_unreadable` and not `deadline_zone_assumed`; the seeded
  reference and other well-formed ones are read exactly as stored. These
  fail on the previous reader.
- `packages/domain/test/reward-expiry-basis.test.ts`: the closed-reason table
  reaches `deadline_calendar_unreadable`; inactivity, fixed-lot and `none`
  rules with a `null` calendar compute nothing; a provider display stays an
  observation beside the refusal; the validators accept only `null` as the
  unreadable calendar.

## Amendment: an instant counts on the rule's deadline calendar

- Status: accepted (merged 2026-11-24 in
  [#1654](https://github.com/risu729/kogane/pull/1654))
- Date: 2026-11-23

### Context

`estimateExpiry` turned a `TemporalValue` into a calendar day with a private
`localDate` that read an `instant` by the first ten characters of its text:
the date its offset was written in, not its date in any zone.
`2026-09-30T20:00:00Z` is 2026-10-01 in Asia/Tokyo, but it anchored an
inactivity deadline on 2026-09-30, and an instant clock one second after Tokyo
midnight on the last day of a rule version kept that version in force. Two
inputs reach it: the evaluation clock (which rule versions and tier claims
cover the evaluation day, and whether a deadline has passed) and each
qualifying activity's date (the anchor).
ADR 0056 makes `civilDateOfInstant` the domain's reader of an instant's civil
date in a named zone, and `reward-conversion.ts` already reads instants with
it.

No current input reaches the slice. The only caller outside tests is
`buildRewardProjection` (`packages/read-model/src/reward-projection.ts`): its
clock is `evaluationClock`, always a `local-date` (the UTC day of the
evaluation instant), and its history is `UNCLASSIFIED_REWARD_HISTORY`, with no
activities.

### Options considered

1. Keep the slice and write it down as a limit. The first instant-dated
   activity a collector classifies would anchor a deadline a day early for
   nine hours of every Tokyo day; rejected.
2. Read an instant in its own zone, as `reward-conversion.ts` reads a clock or
   an offer date. The day would be right when the instant's zone is the rule's,
   but the anchor and deadline are stamped with the rule's deadline zone, so
   an instant of another zone would yield a day of one calendar labelled with
   another; rejected.
3. Read an instant on the rule's deadline calendar (`civilDateOfInstant` in
   `deadlineCalendar.zone`), the calendar the anchor and deadline are stated
   in, as the goal search reads an instant deadline on its clock's calendar
   (amendment of 2026-11-18 above). When the rule has no readable calendar,
   read the clock in its own zone; such a rule computes no date either way,
   and the clock's day decides only what it decided before #1520's refusal:
   whether the version is in force (`rule_out_of_force` precedes
   `deadline_calendar_unreadable` in the refusal order) and whether a
   provider display has passed (`deadline_passed`).

### Decision

Option 3. `localDate` in `packages/domain/src/rewards.ts` takes the calendar
zone: a `local-date` is read as before; an `instant` is
`civilDateOfInstant(value, calendarZone ?? value.zone)`; anything else is no
day. A zone the runtime does not know gives no day, so an activity is
`activity_date_unknown` and a clock establishes no evaluation day, as an
unreadable date already did: a version with a validity period is
`rule_out_of_force` and no deadline is `deadline_passed`. No closed code is
added.

`EXPIRY_DERIVATION_RELEASE` stays `reward-expiry-v3`. A release names a
derivation that changed for an input it can be given (the rule of #1520).
Every input the projection gives today is a `local-date` clock and an empty
history, whose derivation is unchanged, so every stored and future snapshot
row is the one v3 already produced. The release is bumped when a change in
derivation would reach a current input.

### Consequences

- An instant clock or activity date counts on the rule's calendar day: an
  activity at `2026-09-30T20:00:00Z` anchors an `Asia/Tokyo` rule on
  2026-10-01, whatever zone the instant is stamped with.
- A plain date is read exactly as before, and its zone is still not compared
  with the rule's (a limit, unchanged).
- The projection's output, build digest and snapshots are unchanged.
- An instant display is still compared with the computed date by
  `compareTemporal` (`agreementOf`), which takes the instant's day as its
  offset wrote it; such a display never agrees, and it can disagree by that
  day (a limit this amendment does not change).

### Verification

`packages/domain/test/reward-expiry-basis.test.ts` ("an instant counts on the
rule's deadline calendar, ..."), with synthetic instants around one Tokyo
midnight: a `Z` instant after Tokyo midnight anchors on the Tokyo day; the same
moment at `+09:00` and the plain date anchor on the same day; one second before
Tokyo midnight anchors on the previous day; an instant stamped `UTC` still
counts on the `Asia/Tokyo` calendar; a calendar zone the runtime does not know
makes an instant `activity_date_unknown` while a plain date still anchors;
an instant clock at Tokyo midnight is on the next version's first day; and,
for a rule without a readable calendar, an instant clock is read in its own
zone (in force or not, a display passed or not), an unknown clock zone passes
nothing, and no date is computed. The `Z`, `UTC`, unknown-zone and clock cases
fail on the slicing reader.

## Amendment: the READ projection evaluates on the rule's calendar day

- Status: accepted (in [#1763](https://github.com/risu729/kogane/pull/1763))
- Date: 2026-12-01
- Issue: [#1676](https://github.com/risu729/kogane/issues/1676) (owner decision
  of 2026-11-24 on [#1649](https://github.com/risu729/kogane/pull/1649), item 1)

### Context

The READ projection gave `estimateExpiry` the clock
`evaluationClock(evaluatedAt)`, a `local-date` cut from the text of the
evaluation instant, and the Processor pinned that instant to the start of the
UTC day containing the capture (`UTC:start-of-day:assumed`). The seeded rules'
deadlines are Asia/Tokyo dates. From 00:00 to 09:00 JST the UTC date is the
previous Tokyo day, so a bucket whose deadline was the previous Tokyo day was
not `deadline_passed` until 09:00 JST, a version whose validity ended on the
previous Tokyo day was still in force, and a tier claim was judged on the
wrong day. `docs/rewards.md` recorded the UTC boundary as how the capture
works.

The amendment of 2026-11-23 already makes `estimateExpiry` read an instant
clock on the rule's deadline calendar (`civilDateOfInstant`, ADR 0056); no
caller gave it one.

### Options considered

1. Keep the UTC day and the documented limit. `deadline_passed` stays up to
   nine hours late on every Tokyo day; rejected by the owner (2026-11-24).
2. Keep a `local-date` clock and cut it from the Tokyo date of the instant.
   Right for `Asia/Tokyo` rules, but a rule of another zone would be judged on
   a Tokyo date as if the calendars agreed; rejected.
3. Give `estimateExpiry` the instant and let each rule read it on its own
   deadline calendar, and pin the capture to the start of the Tokyo day so
   that two ticks of one Tokyo day stay one input.

### Decision

Option 3.

- `evaluationClock(evaluatedAt)` is
  `{kind: "instant", value: evaluatedAt, zone: "UTC", basis: "derived"}`.
  The evaluation day of a rule is `civilDateOfInstant(evaluatedAt, rule
  zone)`; a rule without a readable calendar reads it in UTC, as the amendment
  of 2026-11-23 states.
- The capture's instant is `rewardEvaluationInstant(now)`: the start of the
  Asia/Tokyo day containing `now`, written as a fixed-length UTC instant
  (`YYYY-MM-DDT15:00:00.000Z` of the previous UTC date; Asia/Tokyo has no
  daylight saving time). `REWARD_EVALUATION_CALENDAR` is
  `Asia/Tokyo:start-of-day:assumed`.
- `EXPIRY_DERIVATION_RELEASE` is `reward-expiry-v4`: the same stored rules,
  claims and capture time now produce a different reason between 00:00 and
  09:00 JST (the release rule of the amendment of 2026-11-21). The build
  digest also changes with the evaluation calendar, so the Processor builds a
  new snapshot; `REWARD_PROJECTION_RELEASE` is unchanged.

### Consequences

- For an `Asia/Tokyo` rule the evaluation day is the Tokyo day at every hour:
  a deadline on a Tokyo date is `deadline_passed` from 00:00 JST the next day.
- A new snapshot is built per Tokyo day instead of per UTC day.
- A rule in another zone is evaluated on that zone's date at the start of the
  Tokyo day for the whole Tokyo day: a `UTC` rule's evaluation day moves at
  00:00 JST, up to 15 hours after UTC midnight, and a zone east of Tokyo
  (`Pacific/Auckland`) moves a few hours late as well (a limit; every stored
  rule is `Asia/Tokyo`).
- Deployment: the first new capture is pinned to the start of the Tokyo day,
  which before 15:00 UTC is earlier than the published pointer's UTC-day
  instant. The pointer is forward-only per source revision, so on a quiet
  CORE it keeps serving the old snapshot until the source revision moves or
  the next Tokyo day starts (at most 15 hours); no row is lost. In that
  window the new snapshot is sealed but not published, so the quiet-day
  shortcut does not match and every tick captures CORE again and answers
  `unchanged` with `active: false`. Rolling back between 15:00 and 24:00 UTC
  stalls the same way, for up to 9 hours.
- Snapshots built before this amendment keep their `UTC:start-of-day:assumed`
  calendar and `reward-expiry-v3` rows.

### Verification

- `packages/read-model/test/reward-projection.test.ts` ("between 00:00 and
  09:00 JST the day after a Tokyo deadline, the bucket is deadline_passed"):
  a bucket displayed with an `Asia/Tokyo` deadline is `deadline_passed` at
  00:00, 01:00 and 08:59:59 JST the next day, both with the raw instant and
  with the pinned one, and not one second before Tokyo midnight. It fails on
  the `local-date` clock. The same file pins `rewardEvaluationInstant` at both
  sides of Tokyo midnight.
- `services/processor/test/reward-read-projection.test.ts`: two ticks of one
  Tokyo day (01:00 JST, on the previous UTC date, and 23:30 JST) are one input,
  00:30 JST the next day is a new snapshot on the same UTC date, and a tick
  crossing Tokyo midnight falls through to the new day's capture.

### Addendum: an offer whose terms cannot be read is withheld

Owner decision of 2026-11-24 on
[#1649](https://github.com/risu729/kogane/pull/1649), item 2.

The `conversionOffer` mapper copied the minimum, increment and maximum
coefficients and scales as stored and read `fixed_fees_json` as `[]` when it
was not a JSON list. CORE has no CHECK on these columns, and a malformed
coefficient made the domain's arithmetic throw a `BigInt` error: a 500 on
`/api/v2/rewards/offers/simulate`, or a READ build that failed on every tick.
A fee list that did not parse was read as no fees. No offer is stored today.

The mapper now validates them, in code and without a CORE CHECK migration (the
owner's choice): a minimum, increment or maximum that is not an exact decimal
(`validExactDecimal`, so also a non-canonical one such as `10` at scale 1), a
maximum with one of its two columns null, a `fixed_fees_json` that is not a JSON
list of at most 20 quantities (`validQuantity`), a rounding outside
`validRounding` (a scale above 4096 makes `10n ** scale` throw or run away), or
processing days above 3650 (`validConversionOffer`'s bounds) withholds the offer
with the new closed reason `offer_terms_unreadable`. `conversionOffer` returns
`{readable: true, offer}` or `{readable: false, withheld}`, and the reader's
offer page carries the withheld offers apart from `rows`, with `coverage` still
counting them. A withheld offer is never computed from, and every other offer is
answered:

- `/offers/simulate` names the matching withheld offers in `withheldOffers`
  (absent when none is). A goal search runs over the readable offers; a named
  offer or version that is withheld answers `simulation: null` with
  `reasonCodes: ["offer_terms_unreadable"]`; a named offer with several
  versions still lists a withheld one in `offerVersions` and chooses none.
- The READ projection replays a saved simulation of a withheld offer as
  `not_reproducible` with `offer_terms_unreadable`, and builds the rest.

Verified by `packages/read-model/test/rewards.test.ts` (each malformed
coefficient, scale, maximum pair, fee list, rounding and processing delay is
withheld; the reader page
keeps the readable offers around two withheld ones),
`packages/read-model/test/reward-projection.test.ts` (a replay of each
withheld offer beside a reproduced one) and
`services/app/test/rewards-api.test.ts` (a goal search, named offers and a
versioned offer beside withheld ones).

### Addendum: the membership capture is bounded

Owner decision of 2026-11-24 on
[#1650](https://github.com/risu729/kogane/pull/1650).

`captureRewardInput` bounded the rules, bucket claims and offers at 200 and
refused a larger set (`rule_set_too_large`, `claim_set_too_large`,
`offer_set_too_large`), but read every membership row `MEMBERSHIP_SQL`
returned; `docs/rewards.md` recorded that as a limit. The capture now reads
`MEMBERSHIP_SQL` with `LIMIT 201`, as the claim and offer reads take one row
past their bound, and refuses more than 200 current claims (newest per
programme, holding and tier) with the new closed code
`membership_set_too_large`. No code writes membership claims today.
`services/processor/test/reward-membership-bound.test.ts` captures 200 tiers
(and a second claim of a stored tier, which is not a new current row) and
refuses 201.

## Amendment: the V Point bucket is regular and its listed history is the basis

- Status: accepted (merged 2026-12-25 in
  [#2257](https://github.com/risu729/kogane/pull/2257))
- Date: 2026-12-24
- Issue: #554

### Context

The amendment of 2026-10-09 left the V Point common bucket `unclassified` and
its history unread, because one display settles neither. By now 108 stored runs
can be compared
([V Point](../sources/v-point.md#2026-12-24-what-the-displayed-expiry-follows)).
The displayed expiry moves with activity, which a fixed expiry never does. It is
the day before the anniversary of the newest listed movement in 89 runs, and
later in 19, where the provider counted an activity its history does not list.

### Options considered

1. Leave everything unclassified. The evidence is there, and the unclassified
   kind withholds the usable quantity and the reason for the expiry; rejected.
2. Compute a date from the listed history as `partial`. It would have been too
   early in 19 of 108 runs, and `estimateExpiry` would have called each a
   conflict with the provider; rejected.
3. Compute an "at the earliest" date as a new kind of answer. It adds a second
   date beside a displayed one that is better in every observed run; rejected.
4. Classify the bucket, name the newest listed movement as the basis and keep
   the computed side unavailable with its reason; chosen.

### Decision

1. `reward-promotion-v3` maps the common bucket with `point_type` 0 to
   `regular`. Another number stays `unclassified`. The old claims stay.
2. The READ capture (`reward-projection-input-v4`) holds the history rows of the
   run its V Point buckets came from, at most 5,000 (`activity_set_too_large`).
   `vPointActivityKind` names earning and use by `point_div` 1 and 2 and
   `point_type` 0, 1 and 2. Any other row keeps its numbers and is no movement
   of the terms.
3. The history's completeness is always `unknown`, so the computed side answers
   `history_completeness_unknown` with the newest listed movement as its anchor.
   No date is shown from the list, because unlisted activity would make it too
   early and the effect of a cancellation has not been seen.
4. A qualifying-activity policy states its last usable day. For V Point it is
   `day-before-anniversary` (`reward-expiry-v5`); before, a computed date would
   have been one day late. An anniversary clamped from 29 February stays.
5. Promotion takes the newest capture first, and its rows in stored order.
   A new release re-promotes the whole store over many ticks; before, a slot
   could show an older amount as current until its newest row was reached.

The amendment replaces decision 2 of 2026-10-09 for `point_type` 0.
