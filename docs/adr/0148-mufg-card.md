# ADR 0148 – Keep My Digital Connect payment states and item rows apart

- Status: accepted (merged 2026-12-23 in
  [#2169](https://github.com/risu729/kogane/pull/2169))
- Date: 2026-12-21 UTC
- Amended: 2026-12-24 UTC,
  [the observed usage lines](#amendment-2026-12-24-the-observed-usage-lines)
- Scope: [MUFG Card](https://github.com/risu729/kogane/issues/458).
  The owner approved official read-only checks and implementation at
  14:27 UTC.

## Context

The [member check](../sources/mufg-card.md) established a separate
browser tab for the inquiry. A bill amount, a purchase and a bank debit
can all refer to one obligation. The card label and partially masked
number on this page do not give a safe durable key. Several brands and
reward programs share the service. The confirmed table also has two
header rows and a cardholder separator inside its body.

## Options considered

- Download each file and use its monthly totals. The two exports were
  offered but their encoding, revisions and row coverage are unverified.
- Keep the full page for later parsing. It includes holder, bank and
  card-related text unrelated to the inquiry.
- Read just the labelled cells within a stable card scope. This admits
  the payment states and known domestic layout without making the
  current member's default selection a durable identity.

## Decision

Use the third option. CORE 0156 adds two version 1.0.0 parsers to
`mufg-card`. Require a private, immutable, source-local account alias
of the form `card-` followed by sixteen lowercase ASCII letters. An
operator must establish its binding to one card before any collection.
Do not derive the alias from the number, holder, list order or current
default. Carry it in the projection, unit key and artifact path and
require exact agreement. No capture URL is admitted.

- `billing-overview` binds `overview:{alias}` to `overview/{alias}.json`. Keep
  the provisional and confirmed payment amounts with their explicit dates and a
  separate exchangeable point amount. The provisional payment day must be later
  than the confirmed one, otherwise the two rows may be swapped. All three are
  non-additive. Each capture is indivisible.
- `confirmed-usage` binds `confirmed:{alias}:YYYY-MM` to
  `confirmed/{alias}/YYYY-MM.json`. The payment day states the month. A line
  carries its own usage day. Project the ten cells of both header rows, with
  `""` for a cell the line does not show. Admit only a populated single-payment
  line with a date, place, payment count, blank instalment number and unsigned
  yen magnitude. Any overseas cell with text, or a note other than the month
  label of the [amendment](#amendment-2026-12-24-the-observed-usage-lines),
  refuses the whole month, because it can mark a refund, a foreign purchase or a
  changed payment. Omit holder separators. A detail with no bill does not imply
  zero purchases.

Three details of `confirmed-usage` were assumptions, not observations: the
detail page states its payment day under `お支払日`, a single payment
shows the count `1`, and its instalment cell is blank. The first and the
last hold; the count does not
([amendment](#amendment-2026-12-24-the-observed-usage-lines)). A page that
differs is refused. One instalment line therefore refuses its whole month
until that layout is checked.

Use unit-scoped complete, nonempty snapshot membership for each container.
Partial runs require a clean independent unit. Coverage describes only the
projected cells. A fingerprint and occurrence inside a capture distinguish
duplicates without promoting a card purchase in transaction registry v7. The
fingerprint is not a provider id: a corrected row gets another one. The
Transactions read therefore shows only the newest published capture of each card
and month (`UNIT_CAPTURE_PARSERS`, [docs/read-model.md](../read-model.md)). A
capture without a line is refused, so it never replaces one that has lines.
Authority v11 ranks the direct statement above a mirror only after separate
evidence establishes a match. No registration contract, producer grant,
scheduled job or live connection changes here.

## Consequences

The card and its displayed exchangeable quantity stay separate.
The point program has an unsupported expiry rule and no promotion.
The layouts do not establish the card issuer's complete history,
cross-card membership, foreign usage, refunds, payment-method changes
or JAL and J-WEST compatibility. Unconfirmed usage, exports and
additional layouts remain on the issue. A new hosted sign-in must stop
on challenges or uncertain submission. The Chrome check used Pateat.

## Verification

Synthetic tests bind card, period and labels, refuse other layouts and
unknown notes or filled overseas cells, and retain equal purchases. A migrated
store tests publication, identity, a month captured again, prior snapshot
retention and the lack of reward promotion.
Review card binding and collection access separately before deployment.

## Amendment 2026-12-24: the observed usage lines

The
[second member check](../sources/mufg-card.md#2026-12-24-utc--sign-in-form-and-16-confirmed-months)
read every confirmed month one login offers. Version 1.0.0 would have refused
each month that has a line:

- The payment count is the full-width `１`, not `1`.
- Every line has a month in `摘要`, such as `１月分`.

Version 1.0.1 of both parsers accepts exactly that count and one month label
from `１月分` to `１２月分` in `摘要`. The label is kept as shown in
`extra._kogane.note`; the page does not say what the month dates, so nothing is
derived from it. Any other note still refuses the month, because it can mark a
refund or a changed payment, and so does a blank one, which was never seen. The
overseas cells must still be blank.

CORE 0162 moves the snapshot policy to 1.0.1. No capture was stored under
1.0.0, so nothing is parsed again.
