# ADR 0154: A rule adopts a transfer between the owner's own SBI Shinsei accounts when both rows name each other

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
- The proposal stays listed with its event; no screen lists own transfers yet.
  The list and its undo form are the next PR of #549.

## Verification

`packages/domain/test/stated-counterpart.test.ts`,
`packages/domain/test/own-transfer-proposals.test.ts`,
`packages/domain/test/reconstruction.test.ts` and
`packages/domain/test/reconstruction-adapter.test.ts` (each side applied,
everything else held), `services/processor/test/own-transfer-auto.test.ts`
(adoption, the skip reasons, a race on ownership, mapping, publication and
another run, a failing batch, the cap, withdrawal and no re-adoption, and the
read cost). Synthetic values only.
