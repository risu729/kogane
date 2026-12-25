# ADR 0157: A securities trade is an event of its own kind, `trade`

- Status: accepted (the owner approved the design on 2026-12-24)
- Date: 2026-12-24
- Related: [ADR 0054](0054-economic-consumption-guard.md),
  [ADR 0052](0052-reconstructed-state-fold.md),
  [#550](https://github.com/risu729/kogane/issues/550)

## Context

The reconstruction folds events, and no event moves a security quantity: the
kind list of `economic_event_revisions` (CORE 0032) has no kind for a purchase
or a sale of a holding, and CORE 0070 refuses a claim of the book
`security-quantity`. Production's SBI Securities rows are enough to write them.
Adding the trades between the holdings of 2026-08-26 and 2026-12-23 to the first
gives the second for 10 of the 12 traded holdings and for all 14 holdings
without a trade. One miss is a holding that grew by a whole multiple without a
trade (most likely a share split), the other one foreign trade stored under two
row ids after the provider changed the row's content a day later.

## Options considered

1. **Reuse `transfer` or `unknown`.** Rejected: a trade is no transfer between
   the owner's accounts, and an `unknown` event may only be in the state
   `unknown`.
2. **A separate table for trades.** Rejected: claims, legs, times, seals and the
   commit log all reference `economic_event_revisions`, and the guard against
   counting a row twice works across every event in it.
3. **A new kind in the existing table.** Chosen. A `CHECK` cannot be changed in
   place, so the table is rebuilt.

For the rebuild:

1. **Copy the table and its five child tables, then rename (0051, 0071).**
   Rejected: a rename re-checks every trigger and view, so 0070's objects would
   have to be dropped and created again as well
   ([ADR 0054](0054-economic-consumption-guard.md#rebuilding-a-table-0070-reads)).
2. **Drop the table and create it under its own name with the foreign keys
   deferred.** Chosen. Cloudflare documents `PRAGMA defer_foreign_keys` for
   [migrations](https://developers.cloudflare.com/d1/sql-api/foreign-keys/#defer-foreign-key-constraints).
   Nothing is renamed, no other table is touched, and the transaction cannot
   commit while a child row lacks its parent.

## Decision

1. **Kind.** `trade`, with the states `executed` and `unknown`. No collected row
   states a cancelled or a settled execution, so neither is a state. The name
   does not say "security": an SBI VC execution is the same kind of event once
   its yen amount is known.
2. **Migration 0180** adds the kind and the state, and nothing else. It writes
   no event and keeps every row, rowid, index, trigger, view and foreign key.
   The book `security-quantity` stays refused until the writer lands (0183).
3. **[The writer](#the-writer)** is a rule over SBI Securities' domestic
   cash buys and sells and foreign buys. It writes the quantity, the trade date
   and the settlement date. It writes no cost basis: whether the settlement
   amount includes the fees is not confirmed. A row's id is made from its
   content, so an event is withdrawn only when a newer complete capture that
   covers its trade date no longer lists the row, before a replacement is
   recognised; a row that only left the collected period keeps its event.
4. **A split is not a trade.** The difference it leaves stays
   `difference_unexplained`; no adjusting event is written.

## Consequences

- A later kind or state needs another rebuild of the table, which this migration
  shows how to do without touching its children.
- The lot adapter names the kind `trade` and the state `executed`
  ([ADR 0059](0059-lot-adapter-from-selected-revisions.md)); its state `settled`
  has no counterpart here.
- `reconstruction-fold-v1` applies an `executed` event, as it does `confirmed`.
  No stored result changed with 0180: no event had the state then.
- The positional event counts of `kogane.changes.since` gain one entry before
  `unknown`. The answer names the kinds in order, and the web page accepts only
  the order it was built with: a tab opened before the deploy refuses the new
  answer until it is reloaded.
- A Worker build from before this change cannot read a `trade` event: its
  `kogane.changes.since` fails on one and its selector reads the revision as
  unreadable. Rolling back past this change is safe only while no `trade` is
  stored, and the migration-prefix check does not refuse it later. The writer's
  pull request states this limit in its rollback section.

## The writer

Rule `securities-trade-auto-v1` (Processor lane `securities_trade_auto`, actor
`rule:securities-trade-auto-v1`), migration 0183. What a row says and which run
decides is `packages/domain/src/securities-trade.ts`, the lane
`services/processor/src/securities-trade-auto.ts`, one revision's batch
`packages/storage-d1/src/atomic/securities-trade.ts`.

**What it reads.** The rows of `sbi-domestic-trade-records` and
`sbi-foreign-trade-records` that `collector-sbi-securities` stored. The retired
importer's rows are the same executions under other keys, so they are not read.
Side: 株式現物買 and `TRADE_BUY` increase, 株式現物売 decreases; no foreign sale
has been collected, so its code is not mapped, and a row of any other type is
counted and left alone.

**The account.** The trade table prints the custody as a label (特定, NISA(成))
and the holdings page as a code. The event uses the account of the holdings, so
that a trade and the holding it changes are on one account: 特定 is code `0`,
NISA(成) is code `H`. In production on 2026-12-24 every traded security was held
under exactly the code this table gives. Another label is counted
(`custody_unmapped`), not guessed.

**The listing that decides.** For each trade date, the newest run whose
requested windows cover that date, the day before and the day after. A row of
that run is an execution. Nothing is added or withdrawn for a date no run covers
that way, or when one of those windows of the newest run cannot be read (not
published, a parse warning, not identified yet). An older run does not decide in
its place: it may list the row that the newest one replaced.

The day on either side is there because it is not stated whether the foreign
list selects a period by the trade date it prints; it also keeps today, which is
not over, from being decided.

**The days are Japan's, in both lists.** In production on 2026-12-24 each of the
31 distinct foreign rows settles on the second Japanese business day after its
trade day, and none of those days is a weekend or a Japanese holiday. An
execution in New York is therefore listed under a later day here, and the
holdings show it before that day.

**A row that is gone.** An event whose row the deciding run does not list is
withdrawn when the same date lists at least as many new rows as it misses. A
missing row alone proves little: the collector skips a table row whose shape it
does not know, and a provider can keep less than it was asked for. Then the
event stays, is counted (`unlisted`), and its date takes no new event, since a
new row there may be the same execution. An execution the provider really takes
back therefore stays until someone looks at the count.

Rejected: **withdraw whatever the deciding run does not list** (one changed
table layout would withdraw every domestic trade), and
**match a changed row to its old event by date, security and quantity** (two
equal executions of one day are ordinary, and nothing says which one changed).

**One event per row.** The event id is a digest of the row's key. A row that
disappears and comes back continues the same event. Withdrawals are written
before anything else, and nothing is recognised in a run that could not write
one, so a changed row never stands beside its old event. That is why a claim
carries no alias class.

**When it writes.** The wanted content (side, quantity, days, account, security,
mapping revisions, identity epoch) is compared with the digest the live revision
is sealed under; an equal one needs no write, however often the row is captured.
At most ten revisions a run. A batch whose inputs moved after the read writes
nothing, and the next run reads again. A new publication of a listing is
noticed as well as a new identity, so activating or rolling back a parser
release is read at once.

**Migration 0183** lets the book `security-quantity` hold a claim of a `trade`
event and of no other kind, and adds the lane's one-row cursor.

**Readers.** `knowledge-selector-v2` reads the book,
`reconstruction-adapter-b-v4` and `lot-adapter-c-v2` read the trades. The lot
adapter holds a real trade: no instrument class is recorded, and no amount is
stated. For an account without a trade it answers an empty book, `limited` by
`no_trade_recorded`. The reconstruction page does not fold holdings yet.

**Limits.** A listing older than the newest 300 of its market is not read, so
its dates are then not decided. The event of a row no deciding run lists is not
written again when its account, its security or the identity epoch gets a new
revision; the selector then reports it `identity_changed`. A changed row that
also moves to another trade date would leave both events; none is known. An
execution the provider lists under two ids in one run would be two events; none
is known. There is no command to withdraw a trade by hand.

## Verification

The writer: `packages/domain/test/securities-trade.test.ts` (rows, deciding run,
digest) and `services/processor/test/securities-trade-auto.test.ts` (the lane on
the complete CORE schema and the real identity policy, races and query plans).

`packages/storage-d1/test/trade-event-kind-migration.test.ts`: on a store with
rows in the table and in all five tables that reference it, every row, rowid,
schema object and foreign key is the same before and after; a copy that loses a
referenced row cannot commit, for each of the five; the accepted states are the
domain's. The migration was also applied with `wrangler d1 migrations apply
--local` (workerd) to 3,000 synthetic events with legs, and refused there when
one row was left out of the copy.
