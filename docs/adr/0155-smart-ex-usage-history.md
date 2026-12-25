# ADR 0155 – Read the Smart EX usage history as the merchant's own list

- Status: proposed until the PR merges
- Date: 2026-12-24 UTC
- Scope: the usage history of
  [Smart EX](https://github.com/risu729/kogane/issues/460). Receipts, open
  bookings and the matching with card statements are outside it.

## Context

[The usage history](../sources/smart-ex.md#usage-history-2026-12-24-utc) lists
every purchase, cancellation and refund fee of the last 15 months with a
reservation number, a billing day, a ride day and an amount. The card that paid
lists the same money on its statement. The page names no card and gives an item
no id. A cancellation removes the ride day from the earlier purchase, so a
stored item can change later.

## Options considered

- Leave it to the card statement. The statement does not say which reservation a
  charge or refund belongs to, when the ride was, or that an amount is a fee.
- Register the rows as `card-purchase`. That family has an event writer for the
  card issuers' rows. A second list of the same purchases there invites counting
  them twice.
- Register them as a family of its own without a writer. Chosen.
- Show only the newest capture of the whole list, as for a month of points. An
  item older than 15 months would then vanish from Transactions.
- Give each item an id made of what does not change. Chosen.

## Decision

CORE 0175 registers `smart-ex-usage-history` version 1.0.0 for the dataset
`usage-history` of the source `smart-ex`, with unit eligibility and no snapshot
selection. It reads one UTF-8 JSON projection, `usage-history.json`.

- The heading's range must equal the searched range, the displayed count must
  equal the items read, and every day must lie in the range, which ends before
  the day of the capture in Japan. A list that lost an item is refused.
- 購入 and 払戻手数料 are not negative and 取消 is negative. Any other kind
  refuses the capture until its meaning is seen. The collector stores the page
  even then, so a later parser version can read it.
- The amount is stored in JPY with the displayed sign, on
  `smart-ex:member:usage`, a provider-local `merchant-purchases` account apart
  from the point member.
- The external id is a fingerprint of the reservation number, billing day, kind
  and amount with a count of equal items. The ride day is left out. The list
  ends the day before the capture, so a day's items are complete when they are
  first read, and the count stays the same in later captures. Transactions lists
  each id once, from its newest capture, and keeps an item that left the range.

Transaction registry v9 adds the family `merchant-purchase` with no event
writer, and the metric is non-additive. **The card statement alone is the record
of the charge.** Nothing derives spending, a refund or a balance from this list.

## Consequences

Matching an item with a statement row by day and amount can be proposed later,
under the review rules for reconciliation. Two items of one reservation, day,
kind and amount can't be told apart, so their count is all that is known.

The collector reads this page before the points. The menu's link to the travel
site ends the session of the reservation site, and a usage history opened
afterwards asks for a new sign-in. The points now depend on that page. They are
still read when the menu shows the usage history closed, as it does at night, or
when the page has another form with the observed way back. Without that control,
or when the page does not load, the run ends without the points.

These captures are refused rather than read in part:

- A list of more than 600 items. The page then shows no total, so nothing says
  whether an item is missing.
- A ride day in another form, such as two days for a round trip, or a kind not
  seen before.

## Verification

Synthetic tests cover the kinds, signs, range, count, empty list, repeated items
and an item whose ride day disappears. A sealed run through the Processor lists
overlapping captures once, keeps an item that left the range and projects no
balance. Offline Chromium tests check that a run presses only the menu item, the
search, the way back and the travel link. The page functions were also run on
the live page in the owner's browser with every value masked.
