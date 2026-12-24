# ADR 0147 – Keep pending Moppy points outside member assets

- Status: accepted (merged 2026-12-23 in
  [#2168](https://github.com/risu729/kogane/pull/2168))
- Date: 2026-12-21 UTC
- Scope: [Moppy](https://github.com/risu729/kogane/issues/506).
  The owner approved official read-only checks and implementation of
  feasible routes at 14:27 UTC.

## Context

The [member summary](../sources/moppy.md#two-different-quantities)
pairs an unlabelled primary amount with a separate pending quantity.
The provider's guide identifies the first as held. The second remains
subject to a decision. A separate passbook contains a minute timestamp
and activity previews with yearless dates. The terms distinguish a
login clock from confirmed qualifying earnings.

## Options considered

- Combine both quantities into one available balance. This counts
  unapproved points and could award them twice when an approval appears.
- Keep only the primary amount. This discards a visible quantity with
  a known scope.
- Record two states from the same summary. Classify only the first as
  held and prevent promotion of a pending decision into assets.

## Decision

Use the third option. CORE 0155 registers the
[Ceres service](https://ceres-inc.jp/business/mobile) as a direct source under
`source-authority-v10`. Parser `moppy-balance` version `1.0.0` requires one
successful `coverage-v1` run with exactly the two child entries in their
verified order. Both resolve to `moppy:member` as non-additive observations. The
held amount is a reward stock. The pending value is a reference quantity
awaiting a decision, outside both held rewards and net assets.

## Consequences

A missing or extra child, an altered label or an unknown layout leaves the
previous complete snapshot intact. No zero amount was observed. A zero held
amount is refused. An explicit `0P` beside the pending label is accepted,
because the label still states what is zero. A page that omits the pending entry
when nothing is pending is refused as a whole. No transaction, reward claim,
approval, qualifying date, expiry deadline or Moppy Pay linkage can be derived
here. Fresh login and scheduled collection remain out of scope because another
login may affect the inactivity rule.

## Verification

Synthetic tests cover the two states, classification, grouping, invalid
amounts, exact large counts, missing and reordered entries and exclusion
of the passbook timestamp. A sealed-run test verifies one member, two
published observations, retention of the previous snapshot on an
incomplete read and no automatic claim or transaction.
