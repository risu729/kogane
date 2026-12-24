# ADR 0094: Keep observed SBI foreign unit-price precision as an exact decimal

- Status: accepted (merged 2026-11-09 in
  [#1259](https://github.com/risu729/kogane/pull/1259))
- Date: 2026-11-10
- Issue: [#1220](https://github.com/risu729/kogane/issues/1220)
- Amended: 2026-12-01,
  [the external id is built from the trade's own fields](#amendment-2026-12-01-the-external-id-is-built-from-the-trades-own-fields);
  2026-12-24,
  [blank cash metrics are field gaps](#amendment-2026-12-24-blank-cash-metrics-are-field-gaps)

## Context

Read-only replay of one distinct rejected SBI foreign-trade object, with
SHA-256 and size verified, failed at the `price` minor-unit conversion. A unit
price with finer precision does not mean the settled amount is inexact. The
closed categories and the separate cash-metric limitation are recorded in
[the source notes](../sources/sbi-securities.md#2026-11-10-foreign-trade-price-precision-and-empty-cash-metrics).

## Options considered

1. Round the unit price to currency minor units. Rejected: this changes
   provider evidence and the canonical row fingerprint.
2. Keep refusing the whole trade. Rejected: the observed unit price is an
   exact decimal, and settlement amounts still have exact minor-unit checks.
3. Validate the unit price as an exact decimal and preserve its spelling.
   Chosen.

## Decision

Parser `sbi-foreign-trade-records` `1.0.2` uses `exactDecimal` for `price`.
The settlement `amount` remains `exactMoney`; no other admission check or
posted status changes. The provider row and occurrence-based `externalId`
calculation are unchanged. Empty cash metrics remain membership issues until
their semantics are observed and confirmed.

The read-only replay includes SBI Securities failures, with allowlisted paths
and fixed reasons only. The exact cash parser selection also takes published
membership issues, superseded by a later publication of that artifact. Cash
issue messages are never classification input because they contain values.

## Consequences

Sub-minor-unit exact unit prices can be retained without rounding or losing
otherwise valid trades. Stored evidence is unchanged. A versioned re-parse
and the next scheduled run must still establish publication and current
coverage; diagnostics alone do neither.

## Verification

Synthetic fixtures cover fractional prices, settlement precision refusal,
malformed price refusal and the frozen external identity of a trade accepted
by `1.0.1`. Processor tests cover closed labels and value exclusion, plus the
cash selection against the migrated CORE schema. Production diagnosis returns
only closed categories, schema keys and counts.

## Amendment 2026-12-01: the external id is built from the trade's own fields

- Status: accepted
- Date: 2026-12-01
- Issue: [#1603](https://github.com/risu729/kogane/issues/1603) (owner
  decision of 2026-11-22 on the issue)
- Carried by: `packages/parsers/src/parsers/sbi-foreign-trade-records.ts`,
  [observations](../observations.md#sbi-securities-a-foreign-trade-keeps-its-external-id-when-its-security-is-renamed-or-delisted-trade-records-110)

### Context

The decision above kept the occurrence-based `externalId` over the whole
provider row, so the security's name, short name, RIC and listing status were
inputs of every trade's id. A rename, a RIC change or a delisting would give
every past trade in that security a new id, and the Transactions read, which
keeps one row per external id across overlapping captures, would list the same
trade twice (INV06).

### Options considered

1. **Keep the whole-row fingerprint.** Rejected: an id that moves with a
   description is not an identity.
2. **Fingerprint the row without the descriptive fields.** Rejected: any field
   SBI adds later would join the id by default, and the order and margin codes
   would stay in it.
3. **Fingerprint only the fields that identify the trade.** Chosen.

### Decision

Parser `sbi-foreign-trade-records` `1.1.0` builds the id as
`sbi-foreign-trade:v2:<fingerprint>:<occurrence>` from the trade and
settlement dates, `tradeRecordTypeCode`, the quantity, the exact unit price
and its trade currency, the settled amount and its settlement currency,
`specificAccountCode`, `securitiesCode` and `countryCode`; decimals are
compared after grouping is removed. The occurrence still counts equal keys
across the capture, so two identical trades stay two ids.
`_kogane.identityOrigin` is `trade-fields+occurrence`. Admission checks and
every other observation field are unchanged; the descriptive fields stay in
`extra`.

Existing ids are not mapped by a crosswalk or rewritten: observations are
append-only, and [ADR 0030](0030-identity-crosswalk.md) allows no further
rewrite of evidence without a new ADR; none is needed here. Each stored
trade's id changes once, when its capture's 1.1.0 re-parse supersedes the
1.0.x run; the `v2` segment keeps the two forms disjoint, and the same raw
locator in the same artifact pairs the old and new observation of one row.

### Consequences

- Stored evidence is unchanged. The 1.0.x observations stay as superseded
  history.
- Until every artifact holding a trade publishes 1.1.0, the Transactions read
  can list that trade once per id form; nothing sums these rows. The bounded
  replay in the release note shortens that window.
- The id still moves when `securitiesCode` itself changes (a re-coded
  security, for example after a ticker change). Whether SBI re-codes past rows
  has not been observed; this stays an open limit.
- Two trades equal in every identifying field but different in a descriptive
  one (name, RIC, listing status, order kind, margin code) in one capture are
  told apart by the occurrence only.

### Verification

`packages/parsers/test/sbi-additional-parsers.test.ts` freezes the `v2` id of
the fixture trade, keeps it when the name, short name, RIC, listing status,
order kind or margin code changes, and gives a different id for a different
trade or settlement date, side, quantity, price, trade currency, amount,
settlement currency, account or security code.

## Amendment 2026-12-24: blank cash metrics are field gaps

- Status: accepted
- Date: 2026-12-24
- Issue: [#446](https://github.com/risu729/kogane/issues/446)
- Carried by: `packages/parsers/src/parsers/sbi-foreign-cash-balances.ts`

### Context

The decision above kept an empty `transferPossibleAmount` or `amountPayValue`
as a membership issue until its meaning is observed. SBI sends those blanks in
every capture seen from 2026-11-10 to 2026-12-23, so no capture ever became a
complete snapshot. The USD cash balance, stated exactly on the same rows, was
therefore missing from every current read.

### Options considered

1. **Keep the membership issue.** Rejected: membership asks whether an account,
   currency or row may be missing. Here all are present, and the rule hides a
   known balance because of two capacity and settlement cells.
2. **Read the blank as zero.** Rejected: nothing establishes that (INV05).
3. **Record the blank as a field-level gap.** Chosen, as
   `sbi-income-payments` and `sbi-account-assets-history` already do for a null
   metric.

### Decision

Parser `sbi-foreign-cash-balances` `0.2.3` emits no observation for an empty
string in exactly those two fields and notes a `row_unreadable` issue of impact
`field`. An empty string in `keepCash`, `buyPossibleAmount` or
`remainingBuyPossibleAmount`, and any other text that is not a decimal, stays a
membership issue.

### Consequences

- USD cash enters the current balances and the dated reads once a 0.2.3 parse
  is published.
- The latest-balance list ranks by `as_of`
  ([read model](../read-model.md#latest-witness-ranking)), so of the schedule
  rows it shows the last one, the balance after every settlement SBI has
  scheduled, under that row's own date. This ranking is unchanged here.
- What the two blanks mean stays unknown, and no completeness of the two
  metrics is claimed.

### Verification

`packages/parsers/test/sbi-refusals.test.ts` covers the observed shape, the
fields that stay refused and the absence of warnings;
`packages/parsers/test/coverage-contract.test.ts` covers the claim.
