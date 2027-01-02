# ADR 0159 – Show a card use from the issuer's mail before the statement lists it

- Status: accepted (design approved by the owner 2026-12-25 03:26 UTC)
- Date: 2026-12-25 UTC
- Scope: the card-use notices of SMBC Card and JCB
  ([#1979](https://github.com/risu729/kogane/issues/1979))

## Context

Kogane reads each card's site once a day, so a new use shows when the site lists
it. For SMBC Card that takes days: over five weeks, the 28 uses that had both a
notice and a statement row appeared in Kogane 51 to 136 hours after the notice.
The wait is the issuer's, so collecting more often would not shorten it.

Both issuers mail the owner within minutes of a use. The mail names the card,
the minute, the shop and the amount, passes DKIM and DMARC, and already arrives
at Fumi, the owner's mail service. It reports an authorization: SMBC Card says
that it does not settle the use or the bill. All 28 pairs agreed in card and
exact amount, with dates at most one day apart. SMBC Card also mails
cancellations and returns. JCB has not been seen to mail a cancellation.

Not every use is mailed. SMBC Card leaves out recurring payments and some
electronic money, and three of its statement rows had no notice.

## Options considered

1. **Let the mail start a collection.** Rejected: the site does not list the use
   yet, so the run would find nothing and add logins.
2. **Store each notice as a transaction of the card.** Rejected: the statement
   lists the same use later under its own id, so it would be counted twice.
3. **Make Kogane the exclusive owner of these mails in Fumi**, as for login
   notices ([ADR 0140](0140-login-notice-correlation.md)). Rejected: the owner's
   other agents work from these mails, and an owner takes a mail away from them.
4. **Receive a copy, keep it apart from transactions, and show it only while the
   statement does not list the use.** Chosen.

## Decision

### Receiving and storing

- Fumi hands each matching mail to the Processor's private entrypoint
  `FumiCardUseNotice` (plugin `kogane-card-use-notice`, manifest mode
  `observer`). Fumi's rules still decide what happens to the mail. No history is
  handed over, only new mail.
- The entrypoint stores a mail only when its sender and subject are one of the
  two notices and Fumi authenticated the issuer's domain. It stores the offered
  fields exactly as given and does not read the text. Any other mail is
  `not_applicable` and leaves nothing.
- One mail is one run of the source `card-use-notice`, named by Fumi's operation
  id, with one artifact, `fumi-offer-input.json`. The run's terminal is also the
  receipt Fumi can ask for, so no table keeps one.
- The source is separate from `vpass` and `myjcb`. A notice therefore changes
  neither their run state nor their freshness.
- The parser `card-use-notice` reads the text and refuses any form it does not
  know. The mail stays stored, and a later parser version can read it. Until
  then its issuer's unit on the collection quality page shows the failed parse,
  up to that issuer's next readable mail. The status view shows nothing, because
  it lists jobs and this source has none.
- A row goes to its own append-only table, `card_use_notice_observations`
  (migration 0182). It is not a transaction, so no balance, purchase, bill,
  transfer or identity reader can count it (INV06).
- The mail starts no login and no collection.

### Showing

- The uses of the last 90 days that only a notice reports stand in a list
  「通知のみの利用」 beside the purchases, with a subtotal of their own: on the
  first page of the whole list, and as `notices` in the same answer of
  `kogane.purchases.explain`. A statement month, one event or a later page has
  no such list, because a notice belongs to no statement yet. The confirmed and
  unconfirmed totals do not change.
- The mail's card name decides the card. It is folded with the names of the
  collected cards (width, spaces, parentheses, `VISA` and `V`, a suffix after
  `／`), and has to fit exactly one.
- It is hidden while a statement row of the same card has the equal amount and a
  date at most one day away. One statement row hides one notice, the earliest
  first. The shop is not compared, because the two texts differ.
- A cancellation notice first removes the latest earlier notice of the same
  card, amount and shop. A use made again after it is then the one that the
  statement row hides. A 返品 removes nothing: the statement keeps the purchase
  and lists the refund.
- When the card's statement was read 14 days or more after the use, an unmatched
  notice leaves the subtotal and says that no statement row was found. A late
  row still hides it. The time of that read is known from the card's rows, so a
  card without any row in any month keeps its uses in the subtotal.
- An amount in another currency is shown in that currency and is not part of the
  yen subtotal. The statement lists that use in yen, so the two cannot be
  compared, and the notice leaves the list after the same 14 days.
- A card name that fits no collected card, or more than one, shows as unknown.
  It is not part of the subtotal either, because no statement row can hide it.
- The answer counts what it does not list: uses on the statement, cancelled
  uses, uses in another currency that left, and cancellations or returns that
  removed nothing.
- All of this is computed when the page is read. Nothing is written, adopted or
  removed.

[ADR 0001](0001-domain-axes.md) says that closeness of amount and date never
accepts anything. This pairing is a named exception for display only: it links
no record and changes no total. If it is wrong, one notice is hidden or shown
too long, and the statement row is counted either way.

SMBC Card comes first. JCB is stored from the start and shown once its notices
are seen to match its statement rows. That was seen on 2026-12-28, and the
amendment below shows them.

### Owner decisions

- 2026-12-25 03:26 UTC: show the mail's content as 「通知のみ」 rows, SMBC Card
  first, and ask Fumi for a way to hand over a copy.
- 2026-12-25 03:27 UTC: only for cards that Kogane collects. A source on hold,
  such as Rakuten, gets no mail reading either.

## Consequences

- A use can show minutes after the mail instead of days later. The figure is
  what the issuer authorized, and the statement can differ.
- The offered text is stored in R2 like other evidence. It holds the owner's
  name and address. The log line has the issuer, the result and a closed reason
  only.
- A new sender or subject is not matched until the manifest names it. A changed
  text fails its parse, and nobody is told.
- The same notice delivered to two of the owner's addresses is two mails. The
  row keeps the address, so that the display can count them as one.
- Fumi has to accept the `observer` mode first. Until then the entrypoint
  receives nothing.

## Amendment, 2026-12-28 UTC: JCB is shown

Both notices JCB had sent at a use now have a MyJCB row with the same card, date
and amount, first read 66 and 68 hours after the mail. The condition above is
met, so `SHOWN_NOTICE_ISSUERS` holds both issuers.

- **The card.** MyJCB gives Kogane no card name to compare. Its accounts are
  named by the connection, and the collector already tells the cards apart by
  one product name in the site's label
  ([ADR 0137](0137-myjcb-in-run-card-switch.md)). The mail prints such a label,
  so the same rule names the card (`packages/domain/src/myjcb-cards.ts`, now
  shared by both). The card a login shows first is written there too. A test
  compares it with the collector's `MYJCB_CARD_SWITCH`, and a run stops when the
  site shows another card.
- **Credit cards only.** The debit cards' statement rows are not among the card
  usage rows, so no row could hide their notices. Their label counts as an
  unknown card, outside the subtotal. No such mail has been seen.
- **Installments.** A closed MyJCB row states the whole use beside the part this
  statement asks for. The notice is compared with the whole use.
- **No cancellation mail.** A JCB use that is cancelled before it reaches the
  statement stays in the subtotal until the statement has been read 14 days
  after it.
- **The later mail is left out.** JCB also mails uses it did not notify, when
  the sale arrives (`売上到着分`, [MyJCB](../sources/myjcb.md)). The statement
  row is read before that mail, so it would show nothing sooner. The manifest
  still names only the notice at the use, and most JCB uses therefore never
  appear in this list.

## Amendment, 2027-01-02 UTC: offers without digests or an attempt

Fumi is dropping `requestSha256`, `manifestSha256` and `attempt`. The entrypoint
accepts offers and receipts with or without each of them (owner, 2027-01-02
04:57 UTC), as
[ADR 0111](0111-fumi-vpoint-owner-offers.md#amendment-2027-01-02-accept-offers-without-digests-an-attempt-or-a-manifest-pin)
describes. The run's attempt is still named by the digest of the body, now
computed here. A stored operation that is offered again without a request digest
is `handled` even if its body differs, as long as it is still one of the two
authenticated notices.
