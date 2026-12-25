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
   The book `security-quantity` stays refused until the writer lands.
3. **The writer** (next pull request) is a rule over SBI Securities' domestic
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
- `lot-adapter-c-v1` already names the kind `trade` and the state `executed`
  ([ADR 0059](0059-lot-adapter-from-selected-revisions.md)); it holds a trade
  while its book has no admitted writer. Its state `settled` has no counterpart
  here.
- `reconstruction-fold-v1` applies an `executed` event, as it does `confirmed`.
  No stored result changes, since no event has the state yet.
- The positional event counts of `kogane.changes.since` gain one entry before
  `unknown`. The answer names the kinds in order, and the web page accepts only
  the order it was built with: a tab opened before the deploy refuses the new
  answer until it is reloaded.
- A Worker build from before this change cannot read a `trade` event: its
  `kogane.changes.since` fails on one and its selector reads the revision as
  unreadable. Rolling back past this change is safe only while no `trade` is
  stored, and the migration-prefix check does not refuse it later. The writer's
  pull request states this limit in its rollback section.

## Verification

`packages/storage-d1/test/trade-event-kind-migration.test.ts`: on a store with
rows in the table and in all five tables that reference it, every row, rowid,
schema object and foreign key is the same before and after; a copy that loses a
referenced row cannot commit, for each of the five; the accepted states are the
domain's. The migration was also applied with `wrangler d1 migrations apply
--local` (workerd) to 3,000 synthetic events with legs, and refused there when
one row was left out of the copy.
