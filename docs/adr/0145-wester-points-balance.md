# ADR 0145 – Keep the WESTER Points split with its displayed total

- Status: accepted (merged 2026-12-23 in
  [#2166](https://github.com/risu729/kogane/pull/2166))
- Date: 2026-12-21 UTC
- Scope: [WESTER Points](https://github.com/risu729/kogane/issues/498).
  The owner approved official read-only checks and implementation of
  feasible routes at 14:27 UTC.

## Context

The [member inquiry](../sources/wester.md#balances-and-through-days) showed an
overall total, basic and limited subtotals, and two remaining basic quantities
by through-day. A repeated portal header gives a total without these
distinctions. No top-up-only section was visible. Monthly history shows unsigned
quantities and can expose a separate breakdown for a prior change. The
provider's [wallet](https://github.com/risu729/kogane/issues/499) has a
different unit and requires independent evidence.

## Options considered

- Store only the portal header. This discards the dated split.
- Treat each dated row as an award. The display establishes the remaining
  quantity for a through-day without identifying a grant or a spend.
- Reconcile the complete inquiry and keep the dated rows with their
  basic subtotal. This preserves both the amount and its scope.

## Decision

Use the third option. CORE 0153 uses the existing `wester` source
under `source-authority-v8`. One complete run of `wester-points-balance`
version `1.0.0` has one `coverage-v1` snapshot. The three amounts share
the member identity `wester:member:points` and are non-additive.

Require the two quantities by distinct day to sum exactly to the basic
subtotal. Accept only the observed explicit zero limited layout, so the
basic subtotal must equal the total. Accept ungrouped positive digits
elsewhere. A zero total, basic subtotal or dated row and a grouped amount
such as `1,200ポイント` were not observed and are refused. Any missing table or
unknown category invalidates the inquiry. Neither a credit event, a
top-up-only quantity nor a wallet link follows from these balances.

## Consequences

The displayed dates stay on the basic observation with their quantities. A
change in the number of dated rows, which the 31 March deadline can cause, a
grouped amount or a positive limited balance requires new evidence. Until then
such an inquiry is refused and the last accepted snapshot stays current with its
older capture time. No expiry calculation, reward promotion, history, collector
or scheduled account access follows from this registration.

## Verification

Synthetic tests cover unknown headings, personal prefixes, absent rows,
mismatched sums above the safe integer range, invalid dates and duplicate
days. A sealed-run test verifies one resolved member, the three published
amounts, stored through-day metadata and retention after an incomplete
inquiry. No transaction or reward claim is promoted.
