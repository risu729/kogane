# ADR 0151 – Preserve the JMB valid-mile summary without projecting expiry

- Status: accepted (merged 2026-12-23 in
  [#2172](https://github.com/risu729/kogane/pull/2172))
- Date: 2026-12-21 UTC
- Scope: [JAL Mileage Bank](https://github.com/risu729/kogane/issues/497).
  The owner approved official read-only checks and implementation of
  feasible routes at 14:27 UTC.

## Context

The [mileage home](../sources/jal.md#mileage-home) displayed a signed-in
member summary with one labelled `有効マイル` amount. Its link required
another sign-in. The ordinary expiry rule depends on earning dates.
Card benefits and status can change the rule. The home page summary
does not establish the relevant dates or benefits. My JAL Pay has a
different entry and no demonstrated shared balance.

## Options considered

- Read the first number near any mention of miles. Promotional figures
  and qualification scores can use adjacent displays.
- Apply the ordinary month-end rule to the total. This would invent an
  accrual day and ignore exceptions.
- Require the unique signed-in summary, keep its exact displayed count
  in miles and publish no expiry or activity.

## Decision

Use the third option. CORE 0159 registers one run-scoped snapshot for
`jal-mileage-bank-miles-balance` version `1.0.0` under `jal` with
`coverage-v1`. The JAL source enters `source-authority-v13` as a
direct reporter. The one non-additive amount belongs to
`jal-mileage-bank:member:miles` in `JMB_MILE`.

Register `program:jal-mileage-bank` as a loyalty holding with its own
`miles:jal-mileage-bank` unit. Keep `rule:jal-mileage-bank:validity`
unsupported. The summary cannot separate ordinary, campaign, family
or status-specific portions. It supports no conversion to wallet
funds and no reward claim promotion.

## Consequences

The parser rejects ambiguous summaries, other products, links and
member details. A zero balance was never observed, so its layout is
unknown and `0マイル` is refused. No empty state clears an older
capture. There is no collector, login automation, schedule,
activity parser or production verification in this change.

## Verification

Synthetic tests cover signed-in and signed-out states, a unique
summary, exact large counts, rejection of malformed grouping,
foreign route and label checks and distinct identity. The sealed-run
test reads one balance, rejects a later signed-out display, keeps the
last balance and confirms no reward promotion or transaction.
