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
or scheduled account access follows from this registration. The
[amendment of 2026-12-24](#amendment-2026-12-24-utc--collection) adds the
collector, and the
[amendment of 2026-12-25](#amendment-2026-12-25-utc--through-days-in-the-expiry-list)
the reward promotion.

## Verification

Synthetic tests cover unknown headings, personal prefixes, absent rows,
mismatched sums above the safe integer range, invalid dates and duplicate
days. A sealed-run test verifies one resolved member, the three published
amounts, stored through-day metadata and retention after an incomplete
inquiry. No transaction or reward claim is promoted.

## Amendment 2026-12-24 UTC — collection

- Status: accepted (merged 2026-12-24 in
  [#2203](https://github.com/risu729/kogane/pull/2203))
- Scope: [WESTER Points](https://github.com/risu729/kogane/issues/498), after
  the owner asked at about 14:00 UTC to move the open issues forward.

**Context.** The reader has no collector. The
[sign-in and redirects](../sources/wester.md#14-2026-12-24-utc--sign-in-form-and-redirects)
were observed on 2026-12-24. The owner also asked at 14:02 UTC that what a
collector leaves out because it is not used or was never seen is noticed by a
scheduled run once that changes.

**Options considered.**

- Replay the sign-in over plain HTTP. The pages set a one-time token and move on
  by script, and nothing shows that a session made that way is accepted.
- Sign in at the portal and follow its link. The link asks for a second sign-in
  on another host, so each run would submit the password twice.
- Open the address behind that link directly in Browser Run. It leads through
  one sign-in to the inquiry.

**Decision.** The third option, in `kogane-wester-collector`, with one
submission and no retry. Request interception stops the browser from repeating
it, as it otherwise does when the answer to the sign-in reloads itself. Since
2026-12-25 the submission is a passkey signature instead of the form
([ADR 0160](0160-collector-logins-from-recludat.md#amendment-2026-12-25-utc--the-field-also-says-what-a-worker-gets)).
Collector id `wester-points` registers under CORE source `wester`, because the
[wallet](https://github.com/risu729/kogane/issues/499) shares that source and
gets its own collector. CORE 0169 seeds the daily job disabled. Only the
projection above is stored, after the page and the Worker have both checked it.

An amount above zero in the limited section fails the run with `limited-points`.
Every heading, table and text in the main content has to be a known one;
anything else fails it with `unknown-section`. A new notice or a reworded
sentence therefore also fails the run, which is preferred to a balance that
silently lacks a part. Only text is checked: an amount outside the main content,
or one shown only as an image, a form value or generated content, would go
unnoticed. The two codes stand apart from `inquiry-unsupported`, which means
that the known sections changed, a limited section without an amount and without
the observed zero included. The page is not stored in any of these cases,
because the text of an unknown section may hold personal details.

Each stored run also answers the [usage check](0152-usage-checks.md)
`limited-points`: `unused` from the explicit zero, `in_use` with the failure of
that name, and `unreadable` after any other failure. A usage check alone does
not fail a run; here the run fails because no balance with a limited part can be
stored yet. Top-up-only points and the dates of limited points have no check,
because no page with them was ever seen; their first appearance fails the run.
The history is in use already, and issue 498 is the work; it is read since
[ADR 0163](0163-wester-point-history.md), which also lets the balance come from
a partial run.

**Consequences.** The first campaign point stops the balance from updating until
the reader learns that layout; the last accepted balance stays, with its older
capture time. The same holds, under `inquiry-unsupported`, for the consequences
listed above, such as a different number of dated basic rows after 31 March. No
reward claim is promoted, so the through-days stay on the basic observation; the
[amendment of 2026-12-25](#amendment-2026-12-25-utc--through-days-in-the-expiry-list)
changes that. The sign-in from a new browser remains unproven until the first
production run.

**Verification.** Offline Chromium tests drive the real browser module through
the three hosts, the form guards, a rejected sign-in, a verification request and
the layouts listed in the test as unread. Worker tests check the terminal, its
codes and the log. A Processor test registers and publishes a run of this
collector.

## Amendment 2026-12-25 UTC — through-days in the expiry list

- Status: accepted (merged 2026-12-26 in
  [#2364](https://github.com/risu729/kogane/pull/2364))
- Scope: showing the dated basic rows in the reward expiry list. The history
  stays out.

**Context.** The collector publishes the balance since 2026-12-25. The two
through-days are stored only in the metadata of the basic observation, so the
expiry list and `kogane.rewards.read` do not show them.

**Options considered.**

- One claim for the basic subtotal. It has no single through-day, so the list
  would show no date or a wrong one for a part.
- A balance observation for each dated row. This needs a new parser version, new
  metrics and a new snapshot policy for facts that are already stored.
- One claim for each dated row, taken from the stored metadata.

**Decision.** The third option. The reward promotion writes the two rows as
`regular` buckets of the holding `program:wester:member`, each with its quantity
and its through-day as the observed expiry. The rows are named by their place on
the page, `row-1` and `row-2`, so the next capture replaces both, whatever days
it shows. Both claims of one observation are written in one batch, because an
observation with a claim is not read again. A through-day the job cannot read,
such as one after 2099, keeps its quantity with an unknown expiry. Without two
rows with a quantity nothing is promoted, the lane counts the observation, and
the reward list of every programme waits for it; the parser refuses such an
inquiry first. The total and the
limited subtotal are not promoted. `rule:wester:validity` stays unsupported, so
no deadline is computed. The promotion release is unchanged, because no earlier
WESTER claim exists.

**Consequences.** A place on the page is not an award: the same place can hold
another day in the next capture. A reader that later accepts fewer rows must
write an explicit zero for the place that is gone, or the list keeps its old
amount. While an inquiry is refused, the list keeps the last accepted rows with
their older capture time, like the balance.

**Verification.** A sealed-run test checks the two claims, that a refused
inquiry adds none, and that the next capture replaces both places in the input
of the list, also with a day the job cannot read. A read-model test checks that
the list shows both days and computes none.
