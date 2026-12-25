# ADR 0156 – Read the JMB mileage activity by month

- Status: accepted (merged 2026-12-25 in
  [#2258](https://github.com/risu729/kogane/pull/2258))
- Date: 2026-12-25 UTC
- Scope: the activity table of
  [JAL Mileage Bank](https://github.com/risu729/kogane/issues/497). Dated miles,
  FLY ON status and JAL Pay are outside it.

## Context

The [mileage detail page](../sources/jal.md#mileage-activity-2026-12-25-utc),
which the collector already opens for the balance, lists every change of the
miles with its day, text and amounts. It opens with four months and shows 13 at
once on request. The page gives a row no id and no kind. Every row carries the
valid miles after it, so the table can be checked from its opening row to the
displayed balance. JAL can
[revise the row of a redemption after a refund](../sources/jal.md#expiry-and-history),
so a stored row can later be wrong.

## Options considered

- One artifact for the whole table, whose rows get an id made of their day, text
  and amounts, as for the
  [Smart EX usage history](0155-smart-ex-usage-history.md). A revised row gets
  another id, and Transactions would then list both.
- Show only the newest capture of the whole table. Rows older than 13 months
  would vanish from Transactions.
- One unit for each month, of which Transactions shows the newest capture.
  Chosen: a revision replaces the month, and a month that left the page stays.

## Decision

CORE 0179 registers `jal-mileage-bank-miles-activity` version 1.0.0 for the
dataset `miles-activity` of the source `jal`, with unit eligibility and no
snapshot selection. It reads `miles-activity/YYYY-MM.json` from the unit
`miles-activity:YYYY-MM`: the month's rows as displayed and the valid miles
before the first of them.

- The collector refuses the whole table unless its headings are the observed
  ones, it starts with a month and its last running balance is the balance the
  page shows. It then stores each month asked for. The parser checks each month
  again: in every row the miles and bonus miles must add up to the total and the
  total must lead from the balance before to the one after. The days must lie in
  the month, in order.
- The amount is the total of miles and bonus miles in `JMB_MILE` with the
  displayed sign, on the same member account as the balance. The status only
  repeats the sign (`reported-increase`, `reported-decrease`,
  `reported-unchanged`). Whether a decrease is a use, an expiry or a correction
  stands in the text alone, and no reader guesses it.
- The text is stored as the page shows it. For a flight that is the flight
  number, route and class, because nothing else tells two flights of a day
  apart. FLY ON points and flight counts stay beside the amount in `_kogane`.
  The member number and name are never read, and no row text enters a log.
- The parser joins `UNIT_CAPTURE_PARSERS`
  ([docs/read-model.md](../read-model.md)). A month without rows never hides
  rows shown before.
- The family is `reward-exchange`, which has no event writer. The metric is
  non-additive: the balance is read on its own, and nothing is calculated from
  the rows.

A scheduled run reads the current month and the two before it from the page as
it opens, without a further request. A requested run also chooses
`まとめて表示` once and stores all 13 months.

The balance and the activity fail separately. The balance policy therefore moves
to unit eligibility, with version 2.1.0 of its parser, which accepts a complete
balance from a partial run.

## Consequences

A row revised more than two months back is noticed only by a requested run. If
every row of a month disappears, Transactions keeps the older ones. A row in
another form refuses the whole table, because a row that can't be read breaks
the chain to the balance. The run is then partial with `activity-unsupported`,
and the balance is still stored.

An expiry would appear as a decrease, but the days on which miles will expire
are not part of this table. `rule:jal-mileage-bank:validity` stays unsupported.

## Verification

Synthetic tests cover the chain, signs, repeated rows, an empty month and
refusals of lost, reordered and shifted rows. A sealed run through the Processor
shows a revised month once, and a partial run publishes the balance beside the
month it could read. Offline Chromium tests drive the choice of the whole
period, a form that would be sent twice, a verification request and pages
without that choice. The page functions and the reader were also run on the live
page in the owner's browser, with four and with 13 months, and only counts and
yes or no answers left the page.
