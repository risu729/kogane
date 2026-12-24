# ADR 0141 – Separate EPOS Net inquiries from economic events

- Status: proposed until the PR merges
- Date: 2026-12-21 UTC
- Scope: [EPOS](https://github.com/risu729/kogane/issues/480). At 14:27 UTC
  the owner approved read-only web implementation. The owner prioritized
  EPOS at 14:30 UTC.

## Context

The [PC member inquiries](../sources/epos.md) and the
[additional payment history observation](https://github.com/risu729/kogane/issues/480#issuecomment-7915844790)
show five distinct views. A shopping line, a bill, a payment and a bank
debit can describe overlapping parts of one card cycle. A negative line
can cite a cancellation day in a later month. The screens supply neither
an immutable transaction identifier nor a link to the bank's entry.

## Options considered

- Join rows by amount and day. This could silently merge two identical
  purchases, or count a payment as a second purchase.
- Retain whole member pages. This stores unrelated personal details and
  controls alongside the evidence.
- Capture the relevant rendered cells only. Preserve provider distinctions,
  validate the full projection and leave linkage open. Chosen.

## Decision

`epos` is a direct institution witness in `source-authority-v4`. The
identity rules bind only three fixed member references. The card remains
an aggregate because the inquiry does not identify each subcard. The
point total and the prepaid wallet have separate accounts. A direct rank
does not resolve a MoneyForward overlap.

Use UTF-8 JSON projections of the observed cells. The collector and the
five version 1.0.0 parsers share the same guards in
`packages/domain/src/epos.ts`. Each parser verifies the key and the unit
and refuses a non-null URL, invalid UTF-8, an artifact over 1 MiB,
unsupported fields or an unverified shape. A clean independent unit of a
partial run is eligible under CORE 0133. The parser's coverage claim
concerns membership of the captured projection only.

| Dataset | Evidence and interpretation |
| --- | --- |
| `monthly-usage` | `usage:YYYY-MM` binds `usage/YYYY-MM.json` to the displayed usage month. Require both tables. Accept the observed single-payment shopping lines, negative cancellations with a separate date and explicit empty markers. Only the empty shape is known for cash advances. Retain the first payment month separately. |
| `payments` | Preserve current and next inquiry amounts as two non-additive measures. Each carries its own scheduled day, optional bank day and explicit finality. A final bill supplies no evidence of payment. |
| `payment-history` | Record each reported payment day, yen amount and the observed account-debit method on the card side. The rolling view states nothing about a missing month or a particular bank entry. |
| `points` | Record the displayed total once in `points:epos`. Keep six labelled credit and debit pairs as monthly context. They provide neither acquisition lots nor expiry months. |
| `prepaid-balance` | Keep the displayed yen balance and its stated day. No movement is inferred from balance changes or an unobserved history layout. |

For the four non-monthly datasets the dataset name is the unit key and
the file name adds `.json`. Pin the four container readings to version
1.0.0. Usage units select independently per displayed month. A complete
empty table cannot retire old rows. Rolling payment history receives
eligibility only. An older row can move outside the view without being
cancelled. No capture proves all historical activity or pagination.

Within each transaction table, use a fingerprint of the normalized
provider fields plus a duplicate occurrence. This distinguishes two
identical lines and survives reordering of different lines. The
Transactions read uses it to list a payment once when a later capture of
the rolling history repeats it. A row that left the view stays. The
[family registry](../economic-events.md) keeps EPOS purchases and
card-side settlements unsupported by event writers. No netting, matching,
automatic adoption or addition to bank balances follows.

CORE 0133 registers `program:epos` and `program:epos-prepaid`. Their
expiry rules are unsupported pending verified terms. No conversion rate
or deadline is assumed.

## Consequences

An unfamiliar payment class, cash advance, method, date or empty marker
fails its unit. The remaining independently sealed units can be read.
The five parser registrations alone enable no sign-in, schedule, reward
promotion, statement writer or money movement. Unknown provider variants
need separate observations before support.

## Verification

Synthetic parser and coverage cases freeze duplicate lines, a cancellation
after the usage month, an explicit empty view, two bill states, two
different payment months, unsigned point movements and a dated prepaid
balance. Refusal tests cover malformed data and misbound units. Identity,
metric, family and snapshot tests check the account and replacement
boundaries. The Processor migration and reward tests verify the reference
seeds and unverified rules.

## Amendment 2026-12-21 UTC — EPOS Net collection

- Status: proposed
- Scope:
  [card, point and prepaid inquiries](https://github.com/risu729/kogane/issues/480).

The [observed sign-in](../sources/epos.md) supports a fresh browser trial.
An HTTP implementation would assume undocumented form behavior. Copying
a desktop session would move private credentials and would not establish
renewal. Use Browser Run with one ordinary submission, and stop at an
interactive check. No local sign-in state or browser HTML enters evidence.

Seed the Processor schedule disabled in CORE 0134 and use only the
existing private operation and Alarm entrypoint. Bound usage to the last
three months including the current JST month. Project the two bill columns,
card-side payment history, points and prepaid balance separately. Store
only the validated JSON in seven independent units. Registration keeps
its current version because no earlier EPOS terminal exists. The five
parsers and unit policies from CORE 0133 keep their existing semantics.

Promote only the two exact member slots with their verified units.
Their holdings are separate, without expiry or exchange assumptions.
No historical EPOS claim needs remapping. The promotion candidate query's
digest changes, leaving the release of existing programmes unchanged.

Offline Chromium tests exercise the form guards and visible data.
Worker tests check the lease entrypoint and object manifests. Synthetic
registration tests verify publication and separate rewards, including
partial parent runs. Deployment, owner provisioning, the first provider
read and production READ require separate verification.
