# ADR 0154: A rule adopts a transfer between the owner's own accounts when both banks' rows name each other

- Status: accepted (owner, 2026-12-24 14:13 UTC)
- Date: 2026-12-24
- Issue: [#549](https://github.com/risu729/kogane/issues/549) (own-account
  transfers)
- Decided by: the owner, 2026-12-24 14:13 UTC (chose 「案のとおり全部進める」,
  "go ahead with all of it", on the reviewed proposal: adopt SBI Shinsei
  transfers by rule, withdraw by command, apply them in the reconstructed
  state); the details below were decided by an agent on merit
- Amends: [ADR 0054](0054-economic-consumption-guard.md) (production gate),
  [ADR 0057](0057-own-transfer-proposals.md) (policy, planners),
  [ADR 0052](0052-reconstructed-state-fold.md) and
  [ADR 0058](0058-knowledge-selector-and-reconstruction-adapter.md) (own
  transfers are applied),
  [manual decision lanes §2.4 and §4.3](../plans/2026-12-manual-decision-lanes.md#24-own-transfers-migration-0072)
- Relates to: [ADR 0082](0082-owner-default-ownership.md) (ownership),
  [ADR 0139](0139-card-debit-account-settings.md) (the lane this one is modelled
  on)
- Carried by: `packages/domain/src/stated-counterpart.ts`,
  `packages/domain/src/own-transfer-proposals.ts`,
  `packages/storage-d1/migrations/core/0168_own_transfer_auto.sql`,
  `services/processor/src/own-transfer-auto.ts`,
  `services/processor/src/own-transfer-commands.ts`,
  [economic events](../economic-events.md#automatic-own-transfers)

## Context

Money moved between two of the owner's accounts shows as an unexplained debit
in one and an unexplained credit in the other. ADR 0057 built proposals and
planners and left adoption off for two reasons: no bank row was known to name
the other account, so a pair would rest on amount and date (INV07), and ADR
0054's production gate was not met.

The first reason does not hold for SBI Shinsei. Its savings-activity rows of a
transfer between two accounts of one customer carry the other account's
15-digit number in a fixed text, and the bank numbers the credit right after
the debit. Read in production on 2026-12-24, as counts only:

| Fact                                                                         | Count   |
| ---------------------------------------------------------------------------- | ------- |
| Transactions with a transfer code (`RAF` debit, `RCM` credit)                | 54      |
| of those, with the fixed text and a 15-digit number                          | 52      |
| Pairs naming each other, the credit's reference being the debit's plus one   | 26      |
| of those, yen to yen on one date with equal amounts                          | 23      |
| of those, yen to US dollar                                                   | 3       |
| Rows fitting more than one pair                                              | 0       |
| Transactions whose captures disagree on amount, currency, date, text or code | 0 of 54 |

## Decision

### What the rule adopts

Rule `own-transfer-auto-v1` (Processor lane `own_transfer_auto`, actor
`rule:own-transfer-auto-v1`) adopts a debit and a credit as one `transfer`
event when **all** of these hold:

1. both rows come from the collector `collector-sbi-shinsei` and the parser
   `sbi-shinsei-savings-activity`, are published, and every capture of each row
   agrees;
2. the debit names the credit's account and the credit names the debit's
   (`statedCounterpart`: the fixed text followed by exactly 15 digits), and the
   credit's 10-digit reference is the debit's plus one;
3. both accounts have a current accepted `beneficial_owner` relation to the
   same party (the rule compares the two parties; it does not require
   `party:owner`);
4. one posting date, one currency, equal amounts;
5. no cash-movement event ever claimed either row.

An equal amount, a nearby date or a person's name never makes a pair. This is
a fact the bank states on both sides, not a heuristic, so INV07 allows a
recorded rule. The engine stays `proposeOwnTransfers`; its policy gains a
required `link` rule, and release `own-transfer-proposals-v2` refuses a pair
whose rows do not name each other with `counterpart_not_stated`. The rows of
another producer (the old R2 importer) map to other account entities, so they
are not read.

The three yen to US dollar pairs are not adopted: their amounts are two facts
in two currencies, which needs its own policy. They are counted as
`currency_differs`.

### What it writes

One guarded batch per pair, through ADR 0054's claims, seal and commit log: a
`rule` decision (no operation), the stored proposal, event revision 1 (kind
`transfer`, state `credited`), two movement legs (one per account), two claims,
the posting date and the seal. The batch writes nothing when, at that moment,
the identity epoch, an ownership relation, an account mapping, a publication or
a claim differs from what the run read. The next run reads the pair again when
the epoch, an ownership or a mapping moved; when a publication or a claim did,
that row's next capture brings it back. A batch that fails for any other reason
fails the tick after the other pairs were tried, and the cursor stays.

### What a run reads

The cursor `own_transfer_auto_cursor` holds the highest rowids read of
`identity_run_seals`, of `beneficial_owner` relations and of account mappings.
With nothing new a run reads only those marks. New seals make it read the
transfer rows of those parses. A new ownership relation or account mapping makes
it walk the bank's transactions once, one index seek per provider reference, so
its cost grows with transactions and not with their captures. The cursor also
names what the release that wrote it looks for (`OWN_TRANSFER_AUTO_READS`), so a
release that admits more rows walks them once, even when an older Worker ran
after its migration or after a rollback. Each stated pair
is then judged on the newest published capture of its two rows, so a pair the
rule never adopts (the yen to US dollar ones) costs the same however often it is
captured. Only a pair about to be adopted has all its captures compared. A run
adopts at most ten pairs.

### Taking one back

`economic-event.withdraw` gets its planner and writer, for a person in the
browser session and for an MCP client (family `economic-event`). It appends
revision 2 (`unknown`, `conflicting_evidence`) and releases both claims. A
claim row is never deleted, and the rule skips a row any cash-movement event
ever claimed, so it does not adopt a withdrawn transfer again. The other three
kinds (`adopt`, `correct`, `move`) stay unregistered: the rule covers what can
be adopted today. So a withdrawal is final for now: neither the rule nor a
command can adopt that pair again.

The rule itself never withdraws. When an ownership relation is rejected or a
row's published facts change after adoption, the event stays until someone
withdraws it.

### The reconstructed state applies it

A revision of kind `transfer` with exactly two movements on the asked basis, a
decrease and an increase of one exact quantity on two known accounts, is
applied: each side to its own account. Policy `reconstruction-fold-v2`, adapter
`reconstruction-adapter-b-v3`. Every other revision that moves two own accounts
(a fee, a third movement, unequal sides, two units) stays `own_transfer_held`.

### ADR 0054's production gate

The gate asked for three things. Two are met: both card writers write claims,
seals and commit rows, and in production on 2026-12-24 the commit log held
1,570 commits with no unlogged revision after its start. The third, a
conformance run on an isolated synthetic remote database, is dropped: the
guard's batches have run on production D1 since 2026-10, which is stronger
evidence that the triggers and the batch fit its limits than a synthetic run,
and `services/processor/test/own-transfer-auto.test.ts` checks on local D1 that
a refused batch writes nothing.

## Options considered

1. **A person adopts each proposal.** Rejected: the rows already say which
   account each side is, so the decision would add no judgement.
2. **Pair by equal amount and date.** Rejected (INV07).
3. **Pair by the mutual account number without the reference rule.** Rejected:
   two equal transfers between the same accounts on one day would be ambiguous,
   and the reference decides them without a guess.
4. **Withdraw automatically when the inputs change.** Not now: no adopted row
   has changed so far, and an automatic withdrawal would need its own reading
   of every adopted pair.

## Consequences

- An account without an accepted owner keeps its transfers out; the lane counts
  them as `ownership_unresolved`.
- An account mapping that changes after adoption does not move the event.
- A parse whose identity is sealed before it is published (a release candidate
  activated later) is not noticed at its publication. Its rows are read at their
  next capture, or at the next ownership or mapping.
- A pair whose counterpart row is not stored yet is counted
  `counterpart_missing` and read again when either row is captured again.
- The proposal stays listed with its event. The page 振替・売買の記録
  (`/activity`) lists the recorded transfers and offers the form that plans a
  withdrawal; it reads `GET /api/v2/activity` narrowed to the kind `transfer`,
  the answer `kogane.events.read` gives
  ([ADR 0081, amendment of 2026-12-24](0081-ui-parity-through-mcp.md#amendment-one-event-kind-the-trade-date-basis-and-a-page-2026-12-24)).

## Verification

`packages/domain/test/stated-counterpart.test.ts`,
`packages/domain/test/own-transfer-proposals.test.ts`,
`packages/domain/test/reconstruction.test.ts` and
`packages/domain/test/reconstruction-adapter.test.ts` (each side applied,
everything else held), `services/processor/test/own-transfer-auto.test.ts`
(adoption, the skip reasons, a race on ownership, mapping, publication and
another run, a failing batch, the cap, withdrawal and no re-adoption, and the
read cost). Synthetic values only.

## Amendment 2026-12-24: transfers between SMBC and SBI Shinsei

- Status: accepted (owner, 2026-12-24 14:13 UTC)
- Decided by: the owner, 2026-12-24 14:13 UTC, on the same proposal: 「これも
  クレカとかと同様に同じと判断できそうならいいと思う？」 ("like the card
  settlements, this is fine too if the rows can be judged to be the same?"); the
  details were decided by an agent on merit

### What the rows say

A transfer between the owner's SMBC and SBI Shinsei accounts carries no account
number and no shared reference. Each row does print the holder on the other
side, after a fixed text: the debit names the receiver and the credit the
sender. Read in production on 2026-12-24, as counts only:

| Groups of one day, one amount and one identical holder text, both sides present | Count |
| ------------------------------------------------------------------------------- | ----- |
| one SMBC debit and one SBI Shinsei credit                                       | 6     |
| one SBI Shinsei debit and one SMBC credit                                       | 3     |
| one SMBC debit and six SBI Shinsei credits                                      | 1     |
| rows of SMBC only                                                               | 2     |

In all nine unique pairs both texts state the same route (a bank transfer, or
Kotora), and all nine name one and the same holder. The two banks' rows name 16
holders in total.

### Decision

The same rule (`rule:own-transfer-auto-v1`, same lane) also adopts a pair under
the policy `own-transfer-holder-v1` when all of these hold:

1. one row is SMBC's and the other SBI Shinsei's, each from its direct
   collector, published, with every capture agreeing;
2. both print the **identical** holder after a known text of one route
   (`statedHolder`, `HOLDER_TEXTS`);
3. over both banks they are the only debit and the only credit of that day,
   currency, amount, holder and route, counting rows an event already claimed
   and rows no capture has published yet;
4. both banks were read on a later day (Japan time) than the rows were posted,
   so no further row of that day can appear and break point 3. One SBI Shinsei
   run reads every account, so there it takes a run that ended without a failure
   and whose account histories are all published. SMBC's collector reads one yen
   account, so there the row's own capture is enough;
5. the holder is **established as the owner**: pairs that meet points 1 to 4, or
   were recorded and not withdrawn, exist in both directions, from SMBC to SBI
   Shinsei and back;
6. both accounts have one recorded owner, and no event ever claimed either row.

Point 5 is there because the texts do not say whose name it is. The debit names
the receiver and the credit the sender. If the owner pays another person from
one bank and is paid back the same amount into the other on the same day, both
rows name that person. Such a pair exists in one direction only
(`holder_not_established`), unless the same coincidence also happens the other
way round.

This is not the amount-and-date match INV07 forbids: each bank states who is on
the other side. Where a holder moved one amount twice in a day, point 3 leaves
all of those rows alone (`candidate_not_unique`), and no rule chooses among
them.

Rejected:

- **Asking the owner to confirm the name.** It needs a new stored setting with a
  personal name in it, for a doubt the stored rows already settle.
- **Any holder** (this amendment's first draft). An independent review showed
  that it adopts the paid-back case.

### Its date

Both rows give the same day. SBI Shinsei's is a posting date
([ADR 0058](0058-knowledge-selector-and-reconstruction-adapter.md#amendment-2026-11-12-sbi-shinsei-settlement-posting-dates)).
SMBC's row date is the day the balance moved: the stored rows, in date order,
each carry the balance after them, and all 1,141 consecutive pairs of 1,142 rows
add up
([SMBC](../sources/smbc-bank.md#the-row-date-is-the-day-the-balance-moved-2026-12-24)).
So the event carries a posting time and the reconstructed state applies it.

### What a run reads

The same cursor, which also notes that a pair was left waiting for point 4. Of
the newly sealed parses it asks whether one holds a holder
row that no event ever claimed and that was posted in the last 45 days, or that
no earlier published capture of the same collector holds. Only then, or while a
pair waits, it walks the
transactions of both banks once, one index seek per provider reference and never
per capture, because uniqueness and point 5 need all of them.

### Limits

- A transfer that passes through a third bank of the owner's on the same day
  (SMBC to it, from it to SBI Shinsei) is recorded as one from SMBC to SBI
  Shinsei. Both balances are right; the third bank's two rows stay unexplained.
- A pair waits (`day_not_complete`) until SMBC's next collection, which needs
  the owner's approval in the bank's app. If SMBC ever reads a second yen
  account, point 4 needs SBI Shinsei's stricter test there too.
- Withdrawing one pair does not stop the rule for that holder while another pair
  in the same direction remains. If a holder turns out not to be the owner,
  every recorded pair of one direction has to be withdrawn.
- An older row whose identity was sealed before its publication is found at its
  next capture only within the 45 days.
- Yen to US dollar transfers inside SBI Shinsei stay out: the two rows name each
  other, but one event with two amounts needs a kind that is not a plain
  transfer.
