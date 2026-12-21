# ADR 0103: MoneyForward detail-page reported measures

- Status: accepted (merged 2026-11-11 in
  [#1278](https://github.com/risu729/kogane/pull/1278))
- Date: 2026-11-10

## Context

Issue #1240 asks for balances and holdings from already stored MoneyForward
detail HTML. A read-only observation of every accessible linked detail found
bank aggregate yen values, unavailable card amounts and one point quantity/value
table. Securities holdings were unavailable to observe. The source notes record
only structural evidence. No new collection request is necessary.

Bank product rows have no observed stable identity. Some rows are missing, and
foreign product labels accompany explicit yen amounts. A second deposit table
duplicates the main table. An input named `user_asset_act[updated_at]` belongs
to manual transaction entry; it is not the provider's retrieval timestamp.

## Options considered

1. Publish product rows under positional identities or infer native currencies.
   This would invent account continuity and currency semantics.
2. Publish only the observed, explicitly reported aggregate and point measures,
   retaining their MoneyForward account identity and excluding them from sums.
3. Leave every detail page evidence-only until securities are observable.

## Decision

Choose option 2. Add `moneyforward-detail-balances@1.0.1` alongside the frozen
evidence boundary. The existing `account-detail` descriptor already routes the
same stored bytes; neither registration contracts nor collection routes change.

- Validate the existing run/account/document boundary first. Match exact
  observed headers, direct table structure and bounded row shapes; reject
  unknown structures with closed errors. Require explicit closing tags for
  HTML, body and every selected account/portfolio section; a repaired DOM
  cannot prove complete membership after a truncated capture.
- Emit one `reported_account_value_jpy` balance for the bank's root aggregate.
  Verify it equals the exact sum of the available numeric main-table rows.
  Missing rows remain unavailable; this check does not assign them zero.
  Neither product rows nor the duplicate deposit table are published.
- Match the complete points/debt headers, because both sections share an ID.
  The observed single point row emits `reported_point_quantity` in `POINT`
  and `reported_point_value_jpy` in JPY. `POINT` is a provider-local reported
  unit, without a cross-provider reward-program identity. The conversion rate
  is retained with the source cells. Its observed exact product must agree
  with the displayed JPY value; no alternative value is calculated.
- An undetermined card payment, premium-gated debt, missing product amount and
  unobserved securities holdings remain closed diagnostics. No debt zero or
  securities position is invented, and no premium gate is bypassed.
- Keep all observations on the existing digest/HMAC MoneyForward source account.
  All three metrics are explicitly non-additive and retain the unknown legacy
  fallback. They are visible financial evidence without becoming direct bank
  deposits or known-assets subtotal members. ADR 0093's direct-source allow list
  and containment/overlap rules are unchanged.
- Store capture time only as `observedAt`; omit `asOf`. The underlying
  provider's freshness remains unknown. Manual-entry and debt acquisition dates
  never become a balance timestamp.
- Migration 0091 registers the observed-measure snapshot contract under
  `coverage-v1`. Complete membership describes only the explicitly supported
  aggregate/point measures, not every product or holding the provider offers.
  A parse with no available measure is partial and cannot erase an older
  snapshot. A valid newer observed-measure container replaces the older one.
  The local observation store mirrors this policy idempotently and preserves
  an existing operator policy choice.

## Consequences

The data-type catalogue marks balances, positions and reward balances partial,
with #1240 tracking native product identity/currency, gated card balances,
securities schema and other unobserved account kinds. The position entry names
the parser that records the unavailable holdings diagnostic; it emits no
positions today. Stored historical HTML with another shape is rejected.

Raw provider cells remain financial observation evidence. Operational
diagnostics contain closed codes and locators only. No provider labels,
identifiers or amounts belong in logs, repository fixtures or review text;
fixtures are synthetic.

## Verification

Synthetic parser tests exercise observed bank/card/point shapes, duplicate
deposit suppression, missing values, unknown headers/currencies, mismatched
totals and truncated tables. Contract fixtures pin the new output separately
from historical parser expectations.

A synthetic collector-plan-to-reader test uses actual registration, publication,
identity resolution, observation reader and READ projection/subtotal reader.
It verifies the MoneyForward account, reported JPY unit, absent provider as-of
and exclusion from known-assets subtotals. Snapshot tests verify replacement
and retention across unavailable captures.

Production replay, production publication and a live financial-reader check are
not performed by this change. Those remain rollout validation, not evidence
that code or CI alone can provide.

## Amendment 2026-11-29: card summary headings

The 2026-11-28 capture of the one card detail showed three root
`h1.heading-small` lines instead of one: `資産総額：<integer>円`, `負債総額：`
with a single `a.restrict-premium-text` premium link, then
`引き落とし予定額：未定`. 1.0.1 required exactly one heading and rejected the
page (`account_surface_unsupported`), so its point balance was not published.
`moneyforward-detail-balances@1.0.2` accepts that sequence and the earlier
single payment heading with no child element, and nothing else. The asset total
is not published: it must equal the sum of the published point values
(`card_asset_total_mismatch` otherwise), so it adds no measure of its own. A
determined payment amount is still unobserved and still rejected. Bank pages
keep exactly one heading. Migration 0111 advances the snapshot policy's exact
reader pin from 1.0.1 to 1.0.2 where it is still the shipped default. Until a
container's newest capture has a 1.0.2 parse it has no current snapshot, bank
aggregates included: the next daily run is parsed under 1.0.2 by the incremental
lane, and the repair lane re-parses the stored captures; old parse runs and
observations stay append-only. A Worker rollback to 1.0.1 also needs the policy
row set back to 1.0.1.

## Amendment 2026-12-21 — scheduled card payments

Seven consecutive stored card pages from 2026-12-15 through 2026-12-21 UTC
failed in the detail parser. A structural check within Cloudflare matched
the new [scheduled payment heading and rows](../sources/moneyforward.md)
on all seven. The preceding asset and gated debt headings still apply.

`moneyforward-detail-balances@1.0.3` recognizes the new third heading only
with at least one dated payment row and the same five-cell layout. The
existing point checks still decide whether to publish the point quantity
and reported value. Scheduled withdrawals are outside the balance contract.
The parser validates their format and reports `card_payment_schedule_excluded`.
It neither reconciles those amounts nor uses their dates as a balance
timestamp. No payment or debt observation is added.

Migration 0131 advances only the shipped 0111 reader pin to 1.0.3. The local
store applies the same guard. Existing observations remain append-only.
Each detail container, including a bank, needs a parse of its newest capture
under the new pin before its current snapshot is available. The incremental
and repair lanes supply these parses. Rolling the Worker back to 1.0.2 also
requires restoring the shipped pin to 1.0.2.

Synthetic tests compare the scheduled and undetermined variants for equal
point observations and coverage, reject malformed or contradictory payment
displays, and verify that operator-selected policies survive both migrations.
