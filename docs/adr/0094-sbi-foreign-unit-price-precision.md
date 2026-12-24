# ADR 0094: Keep observed SBI foreign unit-price precision as an exact decimal

- Status: accepted (merged 2026-11-09 in
  [#1259](https://github.com/risu729/kogane/pull/1259))
- Date: 2026-11-10
- Issue: [#1220](https://github.com/risu729/kogane/issues/1220)
- Amended: 2026-12-01,
  [the external id is built from the trade's own fields](#amendment-2026-12-01-the-external-id-is-built-from-the-trades-own-fields);
  2026-12-24,
  [the USD cash balance is the current day's row](#amendment-2026-12-24-the-usd-cash-balance-is-the-current-days-row)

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

## Amendment 2026-12-24: the USD cash balance is the current day's row

- Status: accepted
- Date: 2026-12-24
- Issue: [#446](https://github.com/risu729/kogane/issues/446)
- Carried by: `packages/parsers/src/parsers/sbi-foreign-cash-balances.ts`

### Context

The decision above kept an empty `transferPossibleAmount` or `amountPayValue`
as a membership issue until its meaning is observed. SBI sent those blanks in
the captures checked on 2026-11-10 and 2026-12-23, and no capture is current in
production. The USD cash balance, stated exactly on the same rows, is therefore
missing from every current read.

Each capture also holds five rows, one per SBI business day: `daysLater` 0 is
the current one (on a day off, the next one), 1 to 4 are later days. All five
gave the same metrics, told apart only by `as_of`. Once a capture is current,
the latest-balance list, which ranks by `as_of`, would show the last future day
as the balance, the dated reads would list five additive balances, and the
reconstruction would refuse the account as ambiguous.

### Options considered

For the blanks:

1. **Keep the membership issue.** Rejected: membership asks whether an account,
   currency or row may be missing. Here all are present, and the rule hides a
   known balance because of two capacity and settlement cells.
2. **Read the blank as zero.** Rejected: nothing establishes that (INV05).
3. **Record the blank as a field-level gap.** Chosen, as
   `sbi-income-payments` and `sbi-account-assets-history` already do for a null
   metric.

For the later days:

1. **Rank the current day first in each read.** Rejected: three reads and every
   later one would need to know this parser's rows.
2. **Publish them as separate `scheduled_` metrics.** Rejected: no reader uses
   them, and an account would list about twenty more undated figures.
3. **Publish the current day only and keep the later rows in the evidence.**
   Chosen.

### Decision

Parser `sbi-foreign-cash-balances` `0.2.3`:

- emits observations for the row with `daysLater` 0 only, and carries the later
  rows as given in `extra.laterDays`;
- reports a membership issue for a row whose `daysLater` is not a count of
  days, for a schedule with rows but not exactly one current day, and for a
  current day whose `keepCash` is null or absent, because a complete capture
  without it would replace the last known cash with nothing;
- emits no observation for an empty string in exactly
  `transferPossibleAmount` and `amountPayValue`, and notes a `row_unreadable`
  issue of impact `field`. An empty string in another metric, and any other
  text that is not a decimal, stays a membership issue.

### Consequences

- One `keep_cash` per currency enters the current balances and the dated reads
  once a 0.2.3 parse is published.
- On a day off the balance carries the next business day as its `as_of`,
  because that is the date SBI gives the row.
- An unreadable value or an unknown field in a later row is not reported; it
  stays in `extra.laterDays` and in the raw capture.
- What the two blanks mean stays unknown, and no completeness of the two
  metrics is claimed.
- `buy_possible_amount` and `remaining_buy_possible_amount` share the metric
  `broker.buying-power`, so a capture in which they differ shows them as a
  conflict. That is unchanged here and tracked in #446 (settled in the next
  amendment).

### Verification

`packages/parsers/test/sbi-refusals.test.ts` covers the observed shape, the
refused schedules, the fields that stay refused and the absence of warnings.
`services/processor/test/sbi-documents-publication.test.ts` publishes a capture
of that shape and reads the current day's balance back.

## Amendment 2026-12-24: each capacity of the USD cash schedule is its own metric

`sbi-foreign-cash-balances` publishes `buy_possible_amount`,
`remaining_buy_possible_amount` and `transfer_possible_amount`. The registry
gave all three the metric `broker.buying-power`. The balance projection compares
the values of one metric, account and unit, so a capture in which SBI's first
two figures differ was stored as a conflict and neither figure was adopted
([#446](https://github.com/risu729/kogane/issues/446)).

| Provider metric                 | Metric                            |
| ------------------------------- | --------------------------------- |
| `buy_possible_amount`           | `broker.buying-power` (as before) |
| `remaining_buy_possible_amount` | `broker.remaining-buying-power`   |
| `transfer_possible_amount`      | `broker.transferable-amount`      |

All three stay capacities: non-additive, in the overlap group
`sbi-securities:foreign-cash-vs-capacity`, and never part of a total. What
separates the first two is not stated by SBI's page and stays unverified; the
names follow the provider's fields and claim nothing more.
`transfer_possible_amount` has been blank in every capture checked, so it gives
no row yet. It is separated now because it would conflict the same way.

The metric is part of a stored projection row, so `METRIC_REGISTRY_RELEASE`, and
`MEASURE_POLICY_RELEASE` with it, become `metric-registry-v3`. The next
projection then builds a new snapshot from the same observations. No parser,
migration or observation changes.

Verification: `packages/read-model/test/balance-projection.test.ts` projects
three different figures of one capture; each is adopted under its own metric.
With the old registry entry the same test gives a conflict.
