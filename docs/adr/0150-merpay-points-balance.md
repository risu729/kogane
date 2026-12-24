# ADR 0150 – Keep dated Merpay points separate from sales and wallet cash

- Status: accepted (merged 2026-12-23 in
  [#2171](https://github.com/risu729/kogane/pull/2171))
- Date: 2026-12-21 UTC
- Scope: [Merpay](https://github.com/risu729/kogane/issues/486).
  The owner approved official read-only checks and implementation of
  feasible routes at 14:27 UTC.

## Context

The [web points inquiry](../sources/mercari-family.md#points-and-expiry) shows
one balance and a list of dated quantities. The sum matched the summary on
recheck. The site presents d POINT separately and directs members to the app for
the balance ledger. The [sales table](0149-mercari-sales-history.md) uses the
same host and can show proceeds. None of those figures can replace the points
summary.

## Options considered

- Store the total and each dated quantity as separate holdings. This
  would count the same balance twice.
- Derive point grants and deadlines from the dates. The website showed
  no grant identifiers, categories, expiry times or renewal terms.
- Store one non-additive balance with its reconciled dated rows. Keep
  the original day labels, normalized civil days and visible order.

## Decision

Use the third option. CORE 0158 registers `merpay-points-balance`
version `1.0.0` under `mercari-family`. The existing
`source-authority-v12` covers this direct source. One successful run
can publish a complete snapshot of the points inquiry only. The
`coverage-v1` policy has no empty replacement. Require a positive
balance, a nonempty list of distinct dates and an exact sum. Fail
the entire read on an extra product, unsupported amount or conflicting
view.

A total and its expiry rows come from two pages, so this policy requires a
whole successful run. Sales history on the same source needs only its own
successful unit ([ADR 0149](0149-mercari-sales-history.md)). A run that fails
at sales therefore updates neither the points snapshot nor its capture time.

Use a dedicated `merpay:member:points` member reference and
`MERPAY_POINT` instrument. The unsupported validity rule under
`program:merpay-points` keeps the dates as observations. No credit,
renewal date, expiration instant or exchange value is inferred.

## Consequences

Sales activity and points can coexist without sharing a holding.
No cash, history, financial event, reward claim or linked d POINT
balance is produced. A new layout, zero state, duplicate day or
incomplete list requires verification. No grouped amount such as `P1,200`
was observed, so one is refused. No producer, credential or
schedule is added. Before registering a collector, confirm fresh
authentication and whether one read-only route can cover the two
inquiries while retaining separate coverage policies.

## Verification

Synthetic tests cover exact arithmetic above the safe integer range,
date validation, missing rows, duplicate displays and cross-product
rejection. A sealed-run test checks both parser registrations, two
separate account scopes, retention of the previous balance, undisturbed
sale activity and no reward promotion.
