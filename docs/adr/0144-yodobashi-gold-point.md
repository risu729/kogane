# ADR 0144 – Preserve the dated Yodobashi Gold Point balance

- Status: accepted (merged 2026-12-23 in
  [#2164](https://github.com/risu729/kogane/pull/2164))
- Date: 2026-12-21 UTC
- Scope: [Yodobashi Gold Point](https://github.com/risu729/kogane/issues/508).
  The owner authorized official read-only checks and implementation of
  feasible routes at 14:27 UTC.

## Context

[The member check](../sources/yodobashi.md) reached the account page and
point history. A total can appear on both pages. Only the account widget
carried a through-day. Linkage to any particular store card is unknown.
The three-month history view was empty. The terms start a two-year term
at the last addition but the short window cannot establish that day.

## Options considered

- Accept any occurrence of the labelled points. A page header or the
  history page could then replace the dated view with a bare total.
- Compute a fresh expiry after a purchase or use. Neither establishes
  the last point addition. Even a correctly dated addition can predate a
  later adjustment.
- Preserve the dated account inquiry as a single observed balance.
  This retains both displayed facts and keeps missing evidence explicit.

## Decision

Use the third option. CORE 0152 registers a direct source under
`source-authority-v7`, a reward program with unverified calculation and a
run-scoped `coverage-v1` policy for `yodobashi-balance` version `1.0.0`.
Only a successful run containing the labelled account widget qualifies.
There is one member reference, `yodobashi:member:points`. Preserve its
reward quantity and displayed validity as one non-additive observation.
The widget is no evidence for another account, card, expiry lot or event.

## Consequences

A missing date, zero, unknown grouping or new layout requires fresh
evidence. A partial run leaves the last complete snapshot intact.
No reward claim, inferred renewal, spending activity, scheduled collector
or access to a provider account follows from this registration.
[Authentication and runtime](../sources/yodobashi.md#authentication-and-runtime)
still need verification in a fresh browser.

## Verification

Synthetic parser tests cover exact labels, malformed and missing fields,
large integer quantities, invalid dates and disabled partial-run admission.
The sealed-run test checks publication, member identity, the saved date and
preservation of the last balance after a later incomplete inquiry. It also
checks that the reader reports no transaction and no reward claim is promoted.
