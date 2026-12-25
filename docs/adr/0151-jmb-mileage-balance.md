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
activity parser or production verification in this change. The
[amendment of 2026-12-24](#amendment-2026-12-24-utc--detail-page-and-collection)
adds the collector and moves the reader to another page.

## Verification

Synthetic tests cover signed-in and signed-out states, a unique
summary, exact large counts, rejection of malformed grouping,
foreign route and label checks and distinct identity. The sealed-run
test reads one balance, rejects a later signed-out display, keeps the
last balance and confirms no reward promotion or transaction.

## Amendment 2026-12-24 UTC — detail page and collection

- Status: accepted (merged 2026-12-24 in
  [#2216](https://github.com/risu729/kogane/pull/2216))
- Scope: [JAL Mileage Bank](https://github.com/risu729/kogane/issues/497), after
  the owner asked at about 14:00 UTC to move the open issues forward.

**Context.** The reader took the mileage home on `www.jal.co.jp`, which answers
Cloudflare's browsers with `Access Denied`. The hosts of the sign-in and of the
[detail page](../sources/jal.md#mileage-detail-page-2026-12-24-utc) load
normally there. The detail page also shows the day of the balance and the miles
by expiry. No run ever stored the older projection.

**Options considered.**

- Make the refused page load by hiding that the browser is automated. The
  refusal is the site's decision, so it stands.
- Sign in with the password. The sign-in script has a one-time password step
  that a risk check can require after a password.
- Sign in with the owner's passkey on the sign-in host and read the detail page,
  as the
  [Mobile Suica collector](../../services/collector-mobile-suica/README.md) does
  with its provider.

**Decision.** The third option, in `kogane-jal-mileage-bank-collector`, with one
submission, no retry and no password. Collector id `jal-mileage-bank` registers
under CORE source `jal`, because JAL Pay belongs to the same source and would
get its own collector. CORE 0173 seeds the daily job disabled and pins version
`2.0.0` of the reader, which takes the detail page in place of the mileage home.
The balance now has the displayed day as its as-of day.

The page's expiry block is stored with the balance. Only the one observed
display, the sentence that no mile expires over all-zero amounts by month, is
read as `expiryDisplay: "none-displayed"`. Anything else, also a missing
block, is `unread` and does not fail the run: the balance does not depend on it,
and the stored text is the evidence a reader for dated miles needs. The lifetime
figures and the member number are not stored.
[ADR 0156](0156-jmb-mileage-activity.md) reads the activity.

**Consequences.** No expiry claim is made. When dated miles appear, the balance
keeps updating and `unread` appears in the log and the observation. Each run
also answers the [usage check](0152-usage-checks.md) `expiring-miles`: `unused`
for the observed display, `in_use` when a month has an amount above zero, and
`unreadable` otherwise. A zero balance is still refused, because its display was
never seen. If JAL refuses the passkey from Cloudflare or asks for another
verification, the job stays disabled. The passkey answers with counter 0 on
every run, as the owner's password manager does, so that a run never makes the
owner's own copy look like a clone.

**Verification.** Offline Chromium tests drive the real browser module through
the two hosts, a passkey request with a synthetic answer, a rejected sign-in, a
one-time password request and changed forms. Worker tests check the terminal,
its codes and the log. A Processor test registers and publishes a run of this
collector.
