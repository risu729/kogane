# ADR 0002: Recognise card purchases per provider row, one live holder per key

- Status: accepted (on in production since 2026-09-24)
- Date: 2026-09-24
- Implemented by: #232, #233, #234, #235, #236, #237, #238, #239, #240, #241
- Carried by:
  [economic events](../economic-events.md#card-purchase-recognition),
  `packages/domain/src/card-purchase.ts`,
  `packages/storage-d1/migrations/core/0047_card_purchase_recognition.sql`,
  `packages/storage-d1/src/atomic/card-purchase-recognition.ts`,
  `services/processor/src/card-purchase-job.ts`

## Context

The card milestone is "card usage → statement → bank debit without counting an
expense twice" ([roadmap](../roadmap.md#delivery-order-and-the-next-milestone)).
Vpass and MyJCB show a purchase twice over its life, a pending (unconfirmed)
row and later a posted row, under different external ids, and each row is
captured again on every run. Nothing turned an adopted row into an economic
event, so the statement and debit review of
[card settlements](../card-settlements.md) had no purchases to explain.

## Options considered

1. Derive purchases at read time from the current rows. Rejected: nothing
   would record which rows were recognised, a re-keyed row would silently
   change the totals, and there would be no decision to review (INV07).
2. Merge pending and posted rows automatically by amount and date. Rejected:
   two purchases of one amount on one day are two purchases (SC03), and a
   posted amount can differ from its authorisation.
3. One event per provider row, identified by the row's own recognition key and
   written as an ordinary event revision with a `rule` decision; heuristics
   only propose. Chosen.

## Decision

- **Recognition key**:
  `json_array(source_id, producer_id, external_id_namespace, source_account, external_id)`,
  the row's own key in one verified namespace.
  `card_purchase_recognition_keys_guard` (0047) refuses any other value and pins
  the observation and its parse run.
- **Event id**: `purchase_<sha256>` or `refund_<sha256>` over the policy and
  the key that first recognised it. A key a live event holds keeps that event.
- **Decisions**: every revision is a `decision_revisions` row with
  `method='rule'` and `actor_id='rule:card-purchase-recognition-v1'`, `accept`
  for the first revision and `supersede` for every later one.
- **One live holder per key**: the trigger
  `card_purchase_recognition_keys_one_live_holder` (0047) refuses a second
  live holder. This is the no-double-count invariant. A superseded revision
  holds nothing, so a supersession releases a key to the revision that
  replaced it.
- **The `purchase_recognition` lane**, every five minutes: the retire pass
  runs first (at most 100 events none of whose keys is current), then
  recognition reads from the scan cursor `card_purchase_scan_cursor`, which
  stops where the write budget stops and wraps to 0 after the last page.
  Recognition waits for the retire pass only while that pass fills and retires
  a whole page, so after a key change touching K rows it runs again within
  ⌈K / 100⌉ ticks; a page with a conflict or a failed batch never defers.
- **Pending and posted stay two events** (`authorized` and `captured`). Only
  `captured` counts as captured; `authorized` is shown apart and never added
  to it. They become one purchase only through a reviewed `relation.accept` of
  a stored candidate, whose marker is `reconciliation-proposal:<id>`
  (`packages/domain/src/pending-posted-review.ts`); `relation.reject` of an
  accepted link splits them again. The lane merges by rule only a pair the
  provider itself linked, which no deployed parser supplies today.
- **Heuristics are proposal-only (INV07)**: the lane's candidate pass writes
  `reconciliation_proposals` rows; amount and date closeness never merge
  anything.
- Only single-payment rows with an exact, non-zero JPY amount, a usage date
  and a stable card identity are recognised; every other row is skipped with a
  closed code (INV05). [ADR 0004](0004-payment-type-shapes-from-evidence.md)
  records which payment types count as single.

## Consequences

- A merge moves the posted leg to the surviving pending-origin event and
  supersedes the posted event across ids, so the captured total is unchanged
  by a merge and by a split.
- A retired event keeps its keys, so no other event can take its row. A
  changed external id retires and recreates events: churn, never a double
  count. [ADR 0007](0007-myjcb-statement-identity.md) removes the monthly
  MyJCB churn this caused.
- Refund allocation, "this row is not a purchase", installments and more bank
  adapters remain reviewed work for the
  [next milestone](../plans/2026-09-next-milestone.md).

## Verification

Synthetic data only, as listed under
[economic events](../economic-events.md#verified-locally-synthetic-data-only)
for the lane, the guards and the merge and split writes. The production
enablement is recorded in
[rollout](../rollout.md#production-enablement--2026-09-24-card-purchase-recognition).

## Amendment 2026-11-21: a merged event is retired by its posted row

- Status: accepted (merged 2026-11-22 in
  [#1559](https://github.com/risu729/kogane/pull/1559))
- Date: 2026-11-21
- Owner approval: required before merge, as a changed rule of this accepted
  record. No route, tool or wire shape changes; the captured totals of the
  purchase pages and `kogane.purchases.explain` stop counting twice the
  purchase this case counted twice.

### Context

The retire pass retired a live event only when none of its keys was current
(`staleCardPurchaseKeysSql`): "an event that still holds one current key is
not stale". The writer, though, treats a merged event (one posted key and its
pending key, the shape a reviewed or provider-linked pending-to-posted merge
leaves) as following its posted row: it is revised from that row, and its
pending row adds nothing. The two rules disagree when the pending row is still
current and the posted row is not. A MyJCB pending capture stays current
beside the confirmed one until its position (`credit-ledger-NN`) is captured
again ([ADR 0016](0016-myjcb-pending-statement-slots.md)), so a reviewed merge
can hold a current pending key. If the confirmed row is then captured under
another key (its cells read differently, or a parser release changes the
external ids and the confirmed ledger is re-parsed first), the new row is
recognised as a new captured event while the merged event, kept alive by its
pending key, stays captured with the old leg: the captured total counts one
purchase twice (INV06). Unmerged, the same change retires the posted event
and recognises its replacement: churn, never a double count. A synthetic
reproduction on the deployed parsers showed a captured total of twice the
purchase; nothing in production was read.

### Options considered

1. **Keep "one current key".** The double count stays until the pending
   position is captured again. Rejected.
2. **Decide a revision by its posted keys when it holds one, else by all its
   keys (chosen).** The retire rule then matches the writer's: a merged event
   follows its posted row for revision, re-anchoring and retirement. A
   revision with no posted key is decided as before.
3. **Retire only the merged event's leg, keeping it captured without one.**
   A captured event without a leg is a shape no reader handles; rejected.

### Decision

`staleCardPurchaseKeysSql` reports the keys of a live `authorized` or
`captured` revision none of whose deciding keys is current: its posted keys
when it holds one, else all its keys. `held_current` keeps a revision found
through a current key only when that key is posted or the revision holds no
posted key (probed by the primary key). The retire pass is unchanged: it
retires the merged event holding both keys, before recognition, so the
replacement is never counted beside it.

### Consequences

- A merged event whose posted row is gone is retired even while its pending
  row is current. That pending row stays held by the retired event, so it is
  neither recognised again nor shown apart as an authorisation; the
  replacement row is its own captured event, which a reviewer can link to a
  new pending row as before. If the posted row reappears, the merged event is
  captured again, as before.
- Open limit: when the posted row leaves the display with no replacement the
  writer recognises (the confirmed row withdrawn, or captured again in a shape
  the writer skips) while the pending row is still current, the purchase is in
  neither the captured nor the authorized total; it shows only as the merged
  event, `unknown` (`provider_status_absent`), counted as unresolved. Before
  this amendment it stayed captured on its pending key alone. Withdrawing the
  link (`relation.reject` of the accepted link) splits it, and the pending
  row's own event is authorized again on the next pass.
- Every other revision is reported exactly as before: the read returns the
  shipped text's rows plus exactly the keys of revisions holding a posted key,
  none of them current, and a current pending key.
- Cost: one primary-key probe per current key that a revision holds; no new
  scan. The retirement proof's triggers (migration 0064) are unchanged: the
  read depends on the same tables. Its contract release is
  `card-purchase-retirement-v2` (it was `-v1`), as
  [ADR 0037](0037-reconciliation-purchase-cost.md) requires when the
  selection changes: the earlier release certified empty reads while a merged
  event whose posted row had left was still held by its current pending key,
  so a deployment reusing that proof would keep the double count until an
  unrelated input mutation dirtied it.

### Verification

- `services/processor/test/card-purchase-merged-posted-gone.test.ts`: on the
  deployed MyJCB parser and the change lifecycle on Miniflare D1, a purchase
  on both ledgers merged by a reviewed accept, then its confirmed row captured
  under another key while the pending capture stays current: the merged event
  is retired holding both keys, the replacement is the one captured event, the
  captured total is the purchase once, and a second pass writes nothing. It
  failed before the change (captured total twice the purchase). A second case
  pins the open limit: the confirmed row gone with no replacement leaves the
  purchase in neither total, one unresolved event, until a `relation.reject`
  of the link authorizes the pending row's own event again.
- The same test file: a proof certified clean under
  `card-purchase-retirement-v1` after the confirmed row was re-keyed (before and
  after its replacement was recognised; at both points the frozen shipped text,
  `card-usage-legacy-sql.ts`, reads nothing stale) is not reused; the merged
  event is retired and the captured total is the purchase once. It failed while
  the release was still `-v1` (captured total twice the purchase).
- `packages/read-model/test/card-purchase-keys.test.ts`: the same shape on the
  card store fixture, reported stale with both keys.
- `packages/read-model/test/card-purchase-stale-reference.ts`, used by
  `card-purchase-keys.test.ts`, `card-usage-differential.test.ts` and
  `card-usage-scale.test.ts`: every read equals the frozen shipped text
  (`card-usage-legacy-sql.ts`) plus exactly the revisions the amendment adds,
  computed in TypeScript from the live keys and the current rows, at every
  page size; the random seeds draw such a revision (a new drawn state), the
  scaled store holds none and its plan checks still pass without table
  statistics.

## Amendment 2026-12-11: the lane links a retired pending purchase to its one posted twin

- Status: accepted (owner, merged 2026-12-11 in
  [#1929](https://github.com/risu729/kogane/pull/1929); CORE 0124 applied in
  production the same day)
- Date: 2026-12-11
- Decided by: the owner, 2026-12-11 15:17 UTC, choosing
  "自動確定する(R1)+件数整理" ("decide automatically (R1) and tidy the counts")
  on the proposal that followed their request of 14:56 UTC
  (`未判断の候補多すぎる。そもそも自動でマッチするのがもっと多くなるようにできないのか`,
  "there are too many undecided candidates; can't more of them be matched
  automatically in the first place?"). It reverses the 2026-12-04 decision that
  pending-to-posted links stay decisions of a person or an MCP client
  ([manual decision lanes, §4.2](../plans/2026-12-manual-decision-lanes.md#4-owner-decisions-2026-12-04)),
  and amends INV07
  ([ADR 0001, amendment 2026-12-11](0001-domain-axes.md#amendment-2026-12-11-a-recorded-rule-may-link-a-pending-purchase-on-equal-facts)).
- Carried by: `packages/domain/src/card-purchase-pending-link.ts`,
  `stageBProposals` in `packages/domain/src/reconcile.ts`,
  `services/processor/src/card-purchase-job.ts`,
  `packages/storage-d1/migrations/core/0124_card_purchase_pending_link.sql`,
  [economic events](../economic-events.md#pending-to-posted-links)

### Context

On 2026-12-11 production held 121 retired pending purchases (`unknown`,
`provider_status_absent`) waiting for a pending-to-posted review, behind 985
stored proposals. No collected display carries a provider link id
(§4.2 above), so the `autoAcceptable` path never fires, and every link was a
person's or an MCP client's decision. Read from production the same day:
for most of the 121, exactly one pending and one posted event of the card
state the same usage date, the same exact amount and the same merchant once
the merchant's width and spacing are folded (Vpass shows a merchant with two
half-width spaces on its pending display and one full-width space on its
posted one). Stage B also proposed every posted event of the card inside the
5-day window, whatever the amount and merchant (640 of the 914 readable rows
matched in neither).

### Options considered

1. **Keep every link a review.** The backlog grows with every month of card
   use. Rejected by the owner.
2. **Link on equal amount and day alone.** Two purchases of one amount on
   one day at two shops would be merged into the wrong pairs. Rejected.
3. **Link a retired pending purchase to the one posted purchase with the
   same usage date, exact amount and folded merchant, unique on both sides
   among every live event of the card account that day (chosen).** The
   pending row has left the display, so the provider no longer shows it as
   an authorisation; the posted row is the only purchase that day that could
   be it, and the pending row the only one that could have become it.

### Decision

- **Rule `card-purchase-pending-link-v1`** (`pendingLinkVerdict`) takes a
  stored, open stage-B pair only when all of these hold:
  - the pending-origin event is retired: `unknown` with
    `provider_status_absent`, holding its one pending key. An `authorized`
    event may still post with another amount, and `conflicting_evidence` is a
    reviewer's split;
  - the posted event is `captured`, holding its one posted key;
  - same kind, same usage date, exactly equal amounts, and merchants equal
    after NFKC and whitespace folding (`foldCounterparty`), neither missing;
  - two-sided unique: of every live event of the card account on that usage
    date, of any state and any number of keys (an earlier merged purchase, a
    posted purchase whose row left), exactly these two state that kind,
    amount and merchant. Two real purchases of one amount at one shop on one
    day (SC03) leave at least one side with two events, so the rule takes
    neither; a day of more than 200 key rows is not read whole and is left to
    review;
  - a complete recognition pass started after the pending event was retired
    (CORE 0124, `card_purchase_scan_cursor.completed_cycle_started_at`). A
    pass is complete only when the tick that ends it finds the cursor and the
    pass's start where it read them (one conditional update, so an
    overlapping tick cannot end another's pass), and a recognition batch that
    fails clears the start. A recognition batch that keeps failing therefore
    keeps the rule waiting; the lane's `failed` count shows it. A
    pending row the provider still shows under a new key (a MyJCB row that
    moved position, a Vpass row across a page boundary) is then already its
    own event, and the pair is not unique;
  - nobody other than a rule decided about either event or about a link of
    the same two provider rows, through any capture of them. The second check
    reads `pending_posted_reviewed_rows` (CORE 0124), which triggers fill from
    every non-rule decision on a `pending_to_posted` triple and every
    non-rule resolution of a `pending_to_posted` proposal, keyed by each end's
    source account and external id. It closes the two limits the observation
    walk (`REVIEWED_PAIR_SQL`) had: a review of a capture no event's key ever
    cited, and a rejection `decideProposal` records only on `proposal:`. Both
    the rule and the provider-link merge read it, before the merge and again
    in its batch.
- **The write** is the provider-link merge's batch: the merge as a revision of
  the purchase lane under `rule:card-purchase-recognition-v1` (so the lane's
  audit record counts it), then the `proposal:` and relation `rule` decisions
  with reason `card-purchase-pending-link-v1:equal-usage-amount-merchant`, the
  accepted triple row and the proposal's resolution. The batch's first statement
  also requires that the proposal is still open, that the review checks above
  still find nothing, and that the live events of the card account that day are
  exactly the ones the verdict read.
- **Bounds**: only pairs whose proposal is still open are read, at most 100
  a tick (`PENDING_LINK_CHECK_LIMIT`, by proposal id), and at most 20 merged
  (`PENDING_LINK_LIMIT`); a closed or refused pair never takes a merge's
  place. A pair waiting for a complete pass, a pair past the merge limit, or
  open pairs past the check limit on a tick that linked one keep the
  recognition pass from ending clean, so the gate does not close before they
  are taken. Open pairs behind 100 refused ones on one page are counted
  (`linkUnchecked`) and wait while those stay refused. Every
  read is bounded by one card account's day (index
  `card_purchase_recognitions_usage_day`) or by the reviews of the pair's rows
  (index `pending_posted_reviewed_rows_pair`).
- **Fewer implausible candidates (stage B)**: once a pending event has a
  candidate with an equal amount and an equal folded merchant, stage B no
  longer proposes its pairs that share neither; a pair that shares one of the
  two (a converted foreign-currency amount, a hold) stays. `counterparty_equal`
  compares folded merchants. Proposals already stored stay as they are.
- What stays a review: an `authorized` pending event, a pending or posted
  event with a twin that day, different amounts (foreign currency, holds),
  merchants that differ after folding, a pair whose usage days differ, and
  every pair a person or an MCP client has decided about. A wrong link is
  withdrawn as before (`relation.reject` of the accepted link splits it).

### Consequences

- A link moves the posted leg onto the pending-origin event, as a reviewed
  merge does: the captured total is unchanged, and the retired pending event
  leaves the unresolved count. A wrong link cannot count money twice or drop
  it; at worst one purchase's history names the wrong authorisation until a
  person withdraws it.
- The tick record of `purchase_recognition` gains `linked`, `linkRefused`
  (per closed reason: `pending_not_retired`, `posted_not_captured`,
  `facts_differ`, `not_unique`, `recognition_pass_pending`, `reviewed`) and
  `linkUnchecked`.
- Every tick's clock (`at.now`) stamps both a retirement and a pass's start,
  so the order the rule compares assumes no tick's retire pass runs across
  another tick's whole recognition pass. Only overlapping ticks could break
  it, and the pass a pending row needs reads every current row, so this is an
  accepted limit, not a guarded one.
- The sweep's gate policy names `stage-b-v2` and the rule, so the first tick
  after deployment reads every current row again. A pair is taken on the
  second complete pass after deployment at the earliest: the columns that
  record a pass's start are new, so the first pass only records one.
- Expected on 2026-12-11's production data: about 88 of the 121 retired
  pending events linked (100 counting twins never proposed, which the rule
  does not reach because it takes only stored pairs). Groups the rule refuses:
  n identical pending against n identical posted (10 events), and two
  captures of one pending row for one posted row (19).
- Observed after deployment (2026-12-11, audit `lane.tick` of
  `lane:purchase-recognition`): the first links at 19:03 UTC, the second
  complete pass after deployment as expected, at 20 pairs (`PENDING_LINK_LIMIT`)
  per recognition cycle of about an hour, so the rest follow over the next
  cycles.

### Verification

- `packages/domain/test/card-purchase-pending-link.test.ts`: the verdict for
  the linked shape and for each refusal (authorized or reviewer-split
  pending, a non-captured or merged posted side, every differing fact, twins
  of every state on either side, an unread day, a pass that started before or
  at the retirement).
- `packages/domain/test/reconcile.test.ts`: stage B drops a pending row's
  candidates that share neither amount nor merchant once it has an exact one,
  keeps the rest, and judges ambiguity among the pairs it proposes; merchant
  folding.
- `services/processor/test/card-purchase-pending-link.test.ts`, on the
  deployed Vpass parser and Miniflare D1: a retired pending purchase whose
  merchant differs from its posted twin only in spacing and width is linked on
  the second complete pass after its retirement, as rule decisions with the
  rule's reason and no reviewed row; two identical posted purchases, and two
  identical pending purchases, are never linked (`not_unique`); a differing
  amount or merchant never reaches the rule; a reviewer's rejection recorded
  through another capture of the pending row (which `REVIEWED_PAIR_SQL` does
  not see) and a `decideProposal` rejection keep the pair a review; the day
  and review reads use their indexes.
- `services/processor/test/card-purchase-merge.test.ts`: the provider-link
  merge's batch still refuses a rejection its first reads missed, now through
  both review reads.
