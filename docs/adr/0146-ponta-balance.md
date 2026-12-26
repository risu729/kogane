# ADR 0146 – Reconcile the two PontaWeb displays as one balance

- Status: accepted (merged 2026-12-23 in
  [#2167](https://github.com/risu729/kogane/pull/2167))
- Date: 2026-12-21 UTC
- Scope: [Ponta](https://github.com/risu729/kogane/issues/501).
  The owner approved official read-only checks and implementation of
  feasible routes at 14:27 UTC.

## Context

The [PontaWeb passbook](../sources/ponta.md#balance-and-scope) is hosted
on the same site as Recruit Point. A summary and a detail block repeat
one labelled amount and a through-day. The page also shows Recruit and
site-limited balances. Membership registration and linkage can affect
expiry. No observed field establishes the applicable renewal rule or a
remaining quantity by grant.

## Options considered

- Read the first point count anywhere in the page. This can select a
  different program and leaves inconsistent copies undetected.
- Reuse the Recruit inquiry and pool both services. Their distinct
  routes, program units and possible links give no basis for pooling.
- Use only the Ponta route and require both labelled amounts and civil
  dates to agree. This supports an independent member observation.

## Decision

Use the third option. CORE 0154 registers the Ponta program identified by
[Loyalty Marketing](https://www.loyalty.co.jp/business) with a separate
direct source under `source-authority-v9`. The parser `ponta-balance`
version `1.0.0` applies `coverage-v1` to one complete run. Keep the
canonical Ponta route in a closed projection. Both witnesses must have
the exact label, unit and date presentation for their own block.

Emit one non-additive balance on `ponta:member:points`. Keep both
displayed expiry strings and their common civil day. Registration,
linkage to au, inferred expiry quantities and automatic extensions
remain unknown. Neither block creates an activity row.

## Consequences

An unverified zero layout, a grouped amount such as `1,200ポイント`, a
missing date, conflicting copies or another passbook leave the last
snapshot in place. Collector registration and
automated sign-in require additional evidence. No claim promotion occurs; the
[amendment of 2026-12-25](#amendment-2026-12-25-utc--through-day-in-the-expiry-list)
changes that.

## Verification

Synthetic parser tests cover both routes, rejection of each other's
projection, duplicate displays, large amounts, malformed dates and
different month padding. The sealed-run test verifies one published
balance, one member identity, the stored civil day and retention of the
last complete inquiry following an inconsistent detail block.

## Amendment 2026-12-24 UTC — collection

- Status: accepted (merged 2026-12-24 in
  [#2210](https://github.com/risu729/kogane/pull/2210))

The passbook is collected as the connection `ponta` of the Recruit ID Worker
([ADR 0142, amendment 2026-12-24](0142-recruit-point-balances.md#amendment-2026-12-24-utc--one-worker-for-both-recruit-id-pages)).
The page reader joins each count to its unit by removing white space inside a
block, and the closed projection above stays the only stored form.

## Amendment 2026-12-25 UTC — through-day in the expiry list

- Status: accepted (merged 2026-12-26 in
  [#2372](https://github.com/risu729/kogane/pull/2372))

**Context.** The through-day is stored only in the metadata of the balance
observation, so the reward holdings and the expiry list do not show Ponta.

**Options considered.**

- A provider display section without a quantity, as for the site-limited
  [Recruit balances](0142-recruit-point-balances.md#amendment-2026-12-25-utc--earliest-days-in-the-expiry-list).
  The passbook shows the day for its one amount, so nothing is missing.
- One reward claim for the balance with that day as its observed expiry, as for
  [Yodobashi](0144-yodobashi-gold-point.md).

**Decision.** The second option. The amount becomes one `unclassified` bucket of
the holding `program:ponta:member`, because the passbook does not name regular
or limited points. The day is the civil date on which both blocks agree.
`rule:ponta:validity` stays unsupported, so no renewal or deadline is computed.
The promotion release is unchanged, because no earlier Ponta claim exists.

**Consequences.** An activity or a changed linkage can move the day; the list
follows the next capture. While an inquiry is refused, the list keeps the last
accepted balance with its older capture time.

**Verification.** The sealed-run test checks the claim, its day and that an
inconsistent later inquiry adds none.
