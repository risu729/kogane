# ADR 0138: A re-capture that states the same facts keeps a card settlement current and proposes no new candidate

- Status: accepted (merged 2026-12-11 in
  [#1908](https://github.com/risu729/kogane/pull/1908)); the
  [duplicate removal amendment](#amendment-2026-12-11-the-owner-retires-the-duplicates)
  is accepted (merged 2026-12-11 in
  [#1928](https://github.com/risu729/kogane/pull/1928)); the
  [another producer's capture amendment](#amendment-2026-12-11-another-producers-capture-is-a-re-capture)
  is accepted (merged 2026-12-11 in
  [#1934](https://github.com/risu729/kogane/pull/1934); an agent on merit,
  prerequisite of the owner-approved automatic settlement design, 2026-12-11
  16:39 UTC)
- Date: 2026-12-11
- Decided by: an agent on merit, at the owner's request to fix
  [#1715](https://github.com/risu729/kogane/issues/1715) (2026-12-11 05:40
  UTC); the issue named options 1 and 3 below as the smallest
- Issue: [#1715](https://github.com/risu729/kogane/issues/1715)
- Carried by: `packages/read-model/src/card-settlement-readiness.ts`
  (`statement_current`, `bank_current`), migration
  `packages/storage-d1/migrations/core/0122_card_settlement_recapture_currency.sql`
  (the `card_settlement_readiness` view),
  `services/processor/src/card-settlement-job.ts`
  (`CARD_SETTLEMENT_EQUIVALENT_SQL`),
  `packages/application/src/query/card-statements-unmatched.ts`
  (`UNMATCHED_STATEMENTS_SQL`),
  [card settlements](../card-settlements.md#a-statements-capture)
- Amends: [ADR 0023](0023-vpass-collector-card-binding.md) (the 2026-11-19
  amendment's settlement consequence)

## Context

The Vpass collector captures a rolling window of about 16 finalized months on
every daily run, MyJCB re-reads its statements, and SMBC and SBI Shinsei
restate the same provider debit on every capture whose window covers it. Each
capture is a new observation under a new parse run.

`statement_current` held only while the candidate's own statement observation
was the newest capture under its statement key and no newer statement of the
same source, period and resolved card account existed. `bank_current` held
only while the candidate's own debit row was the newest capture of its provider
id. Neither compared what the captures state. So:

- every candidate, accepted ones included, turned `statement_changed` and
  `bank_debit_changed` after the next run, although the total, due date and
  debit were the same;
- the sweep's digest includes the observation refs, so each capture added a
  new candidate for the same pair.

Production on 2026-12-11 (`kogane.card-settlements.statements`, first page,
counts only): one MyJCB statement has 302 candidates, Vpass card statements
have 30 to 82 each, and the only accepted MyJCB settlement on that page carries
`statement_changed`, `bank_debit_changed` and `ownership_changed`. On
2026-11-27 one Vpass card's 2026-09 statement had 14 candidates against one
bank debit, 8 of them from the three days before. The planned move of the
importer-era Vpass acceptance (ADR 0023, 2026-11-19 amendment) was pointless:
any new acceptance went stale on the next run.

## Options considered

1. **Content-equal re-capture keeps currency.** A capture that states the same
   facts does not make a candidate on an earlier capture stale; only a changed
   fact does. Chosen.
2. **Carry the acceptance forward.** The sweep re-points an accepted
   settlement onto the newest equal capture. Not chosen: it writes a decision
   no one made, and option 1 makes it unnecessary.
3. **Dedupe candidates.** The sweep proposes no candidate an earlier current
   one already states. Chosen with 1.
4. **Retire the existing duplicates by migration.** Not chosen: candidates and
   decisions are append-only and a retirement would be a decision nobody made.
   Under option 1 the duplicates of a month become current again and an
   acceptance reserves the month for all of them
   (`allocation_already_used`), so they stay readable history.

## Decision

**Statements.** `statement_current` is 1 when the candidate's own statement
observation is a published statement total (the `card_statement_facts`
parsers, metric and semantics), the newest capture under its statement key
states the same unit, decimal value (status, coefficient, scale) and payment
date, and no statement of the same source and period that resolves to the
candidate's card account (the newest of its own key), newer than that newest
capture, states other facts. A changed total or due date under the candidate's
key, or a newer statement under another key of the same account (a reissued
card ordinal, or the collector's statement beside the importer's) that states
another total or due date, still makes it `statement_changed`. "Newer" counts
from the newest capture of the candidate's key, not from the candidate's own
capture: the 0044 rule counted from the candidate's own capture because that
capture had to be the newest. So a candidate on an equal earlier capture gets
exactly the flag a new candidate on the newest capture would get; counted from
its own capture, a statement of another key captured in between would make it
stale while a new candidate would be current, and the sweep below, which
proposes none for such a re-capture, would leave the month without a current
candidate.

**Bank debits.** `bank_current` is 1 when the candidate's own debit row is a
published row of its adapter (SMBC, or SBI Shinsei of the two admitted parsers),
and the newest capture of its provider id, which the adapter's predicate still
admits as a debit, states the same unit, decimal value, status, `as_of` and
recorded identity origin (`_kogane.identityOrigin`, which an acceptance requires
since ADR 0054 G1b). A changed amount, status, date or origin, or a newest
capture the adapter no longer admits, still makes it `bank_debit_changed`; so an
SBI Shinsei 0.1.2 row, which records no origin, stays stale beside its 0.1.3
twin, as [card settlements](../card-settlements.md#bank-adapters) states. Bank
debits had the same problem as statements, so they follow the same rule.

Both comparisons are one row-value `IS` each: D1 refuses an expression tree
deeper than 100, and a chain of `AND` terms inside the readiness select reached
it.

**Sweep.** Before writing a candidate, the sweep looks for an earlier one with
the same statement key, bank key and policy, the same stored facts except the
two observation refs (amounts, dates, period, accounts, owners and ownership
evidence), a status of `proposed`, `accepted` or `rejected`, and its own
statement and debit rows still published, of the same parser names and versions
as the swept rows, and stating the same facts as they do (the two comparisons
above). The swept statement and debit are the newest captures of their keys
(`card_statement_facts`, `card_bank_debit_facts`), so such a candidate's
`statement_current` and `bank_current` are exactly those a new candidate on the
swept pair would get, and the read finds every row by its key without ranking
any capture. An accepted candidate is taken before a proposed one and a proposed
one before a rejected one, then the newest. The facts hold the owners, accounts
and ownership evidence the new capture resolves, so an owner recorded since (or
a candidate proposed before its account resolved) still adds a candidate; an
unowned pair re-captured unchanged adds none. When one exists it writes nothing
(`unchanged` in its log), and the MyJCB debit-account evidence goes to that
candidate. A changed fact or owner, a new parser release or a withdrawn earlier
candidate still lets a new candidate in. A rejected candidate stands for its
pair too: the owner rejected that statement and debit together, and the same
facts proposed again daily were the noise #1715 reports; a changed fact proposes
the pair again. The parser release is compared so that a re-parse whose rows are
refused for their origin (SBI Shinsei 0.1.2,
[ADR 0018](0018-sbi-shinsei-bank-debit-adapter.md)) still gets a candidate on
the new rows.

**Statements without a candidate.** The list of current statements no candidate
cites (`UNMATCHED_STATEMENTS_SQL`,
`packages/application/src/query/card-statements-unmatched.ts`) leaves out a
statement when a `proposed`, `accepted` or `rejected` candidate of its statement
key states the statement's total and due date on its own capture and is
`bank_current`: that candidate stands for the re-capture, which the sweep writes
no candidate for. A newer statement of another key of the card account does not
bring the statement back, as it does not make the sweep write one. Without this,
every re-captured month would stay listed as
`equal_amount_debit_awaiting_sweep`, a sweep that never comes.

**Existing duplicates** stay as they are: readable, and current again where
their facts are the newest ones. A statement can now have several ready
candidates; the review page leads with the newest ready one as before, and an
acceptance of any of them reserves the month for the rest.

## Consequences

- An accepted settlement stays free of `statement_changed` and
  `bank_debit_changed` across daily runs while the provider states the same
  facts. `decisions.pending` lists no statement for a re-capture alone, since
  the sweep adds no undecided candidate.
- The importer-era Vpass acceptance of ADR 0023 is current again where the
  collector states the same total and due date for the month (the newer
  statement of the same account counts against it only when it is newer than the
  newest capture of the acceptance's own key and states other facts). Moving it
  to the collector's statement (withdraw, then accept) is now meaningful but no
  longer needed for currency; whether to move it is checked in production after
  deploy.
- `card_settlement_readiness` (migration 0122) and the keyed CTEs read every
  capture of the candidates' statement partitions and debit partitions, which
  the ranking already read; the readiness reads themselves add no whole-store
  read.
- The sweep runs one equivalence read per proposed pair; on a daily run that is
  one per statement and matching debit. It reads the candidates of the pair's
  bank key through `card_settlement_candidates_bank` and the candidates' and
  swept rows by primary key, so it grows with the candidates of that key, not
  with the stored history
  ([card settlements: cost](../card-settlements.md#cost)).
- The list of statements without a candidate runs the keyed readiness CTEs
  over the candidates of the statements no candidate cites, one more read of
  the balance observations per page.

## Verification

- `services/processor/test/card-settlement.test.ts` ("a re-capture that states
  the same facts keeps an accepted settlement current and proposes nothing"):
  an accepted Vpass settlement keeps all three flags after an equal re-capture
  of the statement and the debit, the sweep writes no candidate for them and
  counts it `unchanged`, and `decisions.pending`'s statement line does not list
  the month; a re-captured total of another amount makes it `statement_changed`
  and a debit restated a day later `bank_debit_changed`. ("a changed due date
  makes an accepted settlement stale and lets the sweep propose the new pair"):
  the new pair is current and blocked by the acceptance. The two earlier tests
  of a refreshed debit and a refreshed card ordinal now restate a changed fact.
- `packages/read-model/test/card-settlement-readiness.test.ts`: the keyed CTEs
  equal migration 0122's view on 16 random stores whose later captures restate
  a statement, an SMBC row or an SBI Shinsei row half the time
  (`card-settlement-random-store.ts`, states `restated statement`,
  `restated bank row`, `restated SBI Shinsei row`), and the comparison catches
  mutations that drop each compared fact or compare only the newest capture.
  ("a newer statement of another card ordinal counts from the newest capture
  and only when it states other facts"): a newer statement of a reissued
  ordinal with another total makes the candidate stale, a newer equal
  re-capture of its own ordinal makes it current again with no new candidate,
  and a still newer statement of the reissued ordinal with the same facts
  leaves it current, in the view and the keyed CTEs alike; counting from the
  candidate's own capture, or dropping the facts comparison, fails it.
- `services/processor/test/card-statements-unmatched.test.ts` ("a re-capture
  an earlier current candidate stands for stays off the list; a changed total
  returns to it"): an equal re-capture of a paired month is not listed, before
  or after the sweep counts it `unchanged`; a re-capture with another total is
  listed again under its window's code.
- `services/processor/test/card-settlement-scale.test.ts` ("the equivalence
  read finds every stored row by its key"): on the scaled store its plan scans
  no table, only its own CTEs.
- Frozen-text differential tests swap in the new statement and debit CTEs and
  flag expressions (`card-settlement-readiness-recapture.ts`) and keep every
  other byte; the scaled store's review tests make their synthetic newer
  candidates unacceptable by owner instead of by an older capture.

## Amendment 2026-12-11: the owner retires the duplicates

### Context

After this ADR's sweep change was deployed, production still held the
candidates earlier re-captures had proposed: on 2026-12-11 15:00 UTC
(`kogane.card-settlements.statements`, counts only) 53 statement keys waited,
with 2,209 undecided candidates between them, for 33 card-months; one statement
alone held 302 candidates for one pair. Option 4 above (retire them) was
declined because a retirement would be a decision nobody made. The owner made
it (2026-12-11 15:17 UTC, in Japanese: "これは重複が間違いなら消していいよ",
"if the duplicates are wrong, you may delete them").

### Options considered

1. Keep them and hide them in the reads. Not chosen: every read and count of
   the review lane would carry the filter, and the stored history would still
   grow the reads' cost (the statements page ranks every candidate of a key).
2. Mark them withdrawn with a rule decision. Not chosen: a decision on a
   candidate nobody reviewed is the decision nobody made that option 4 refused.
3. Delete the undecided candidates another candidate of the same pair stands
   for, once, by migration. Chosen.

### Decision

Migration `0123_card_settlement_duplicate_candidates.sql` deletes a candidate
when all of these hold:

- Nobody decided it (no `card_settlement_decisions` row).
- Nothing cites it: no decision revision or relation lists
  `card-settlement:<id>` among its evidence refs (as an ownership declaration
  does for the candidate it reviewed), no change plan's payload names it, and
  no audit record targets it.
- Another candidate of the same statement key, bank key and policy release
  stands for it, in one of two ways:
  - A newer undecided candidate states the same facts except the two
    observation refs and what ownership resolved at proposal time (account
    ids, owner refs, `ownership`, ownership evidence, rationale and rejection
    codes), and no accepted or rejected candidate stands for that newer one.
    The newer capture resolved the owners as they stand now. A newer decided
    candidate does not stand for it this way, directly or through such a
    copy: a withdrawn one can never be accepted again, and a rejected one may
    have been rejected for the owner the older one resolved.
  - A candidate decided `accepted` or `rejected` by its newest decision states
    the same facts except the two observation refs, the comparison the sweep
    itself makes before it proposes (`CARD_SETTLEMENT_EQUIVALENT_SQL`). A
    candidate that resolved another owner is not the same candidate here.
- Every debit-account reading it carries evidence for (its newest evidence
  row per reading and policy, with the bank account that row names, or its
  reason when it names none) is also carried by a candidate no other
  candidate stands for, so `kogane.card-settlements.debit-accounts` reads the
  same accounts and reasons for every reading.
- It is not the table's newest row.

Its debit-account evidence rows (migration 0060) go with it. The same
migration reopens the card settlement sweep's pass gate (migration 0109) and
drops a pass under way, as `abandonSweepPass` does: the deletions change what
the sweep reads without moving the CORE revision the gate watches, so the next
tick starts a full pass from the first statement and proposes whatever the
sweep still finds missing.

So every pair keeps its decided candidates and its newest undecided one,
unless an equal accepted or rejected candidate stands for that one, and
an older proposal proposed before an owner was recorded no longer stands beside
the one proposed after. Nothing decided, cited or of another pair (another
total, due date, debit, key or policy release) is touched. Both tables stay
append-only: the migration drops each delete trigger for its one statement and
recreates it as it was.

### Consequences

- The candidates of a pair are one row again (plus its decided ones), so the
  review pages and `decisions.pending` read and rank far fewer rows. The count
  of statements waiting does not change by itself: each pair keeps a candidate.
- A lane audit record of the settlement sweep names a range of
  `card_settlement_candidates` rowids; after the deletion, an earlier range
  names fewer rows ([audit log](../audit-log.md), limits). No rowid is reused:
  the table's newest row stays, and SQLite gives a new row the largest rowid
  plus one. The evidence table's id has no AUTOINCREMENT, so a later evidence
  row may take a deleted row's id; every reader compares those ids only within
  one candidate, and no lane audit range names that table.
- A deleted candidate's history is gone; it had none (undecided, uncited).

### Verification

`packages/read-model/test/card-settlement-duplicates-migration.test.ts` runs
the migration again on random settlement stores after copying candidates the
way the sweep proposed re-captures before this ADR. It checks that:

- an older equal candidate goes and the newest stays;
- an older proposal with no owner goes when a newer one states an owner;
- another due date, and another policy release, stays;
- an accepted or rejected candidate stands for its equal undecided copies, and
  every decided candidate stays;
- a rejected candidate does not stand for a newer one that resolved another
  owner, nor through a newer equal copy for an older one that resolved
  another owner, and a withdrawn one does not stand for an older undecided
  copy;
- a candidate an ownership decision, a relation or a change plan cites stays;
- the table's newest row stays even when an accepted candidate stands for it,
  and both delete triggers stand again;
- a deleted candidate's debit-account evidence goes and the kept one's stays,
  and a candidate whose evidence names an account, or gives a reason, no kept
  candidate does stays;
- the card settlement sweep's pass gate is reopened and its pass under way
  dropped, and no other sweep's.

Dropping any of these conditions from the migration fails one of the tests;
the audit-record citation is checked by no test, since the audit vocabulary
admits no `card-settlement:` reference today.

## Amendment 2026-12-11: another producer's capture is a re-capture

### Context

`card_bank_debit_facts` ranked a provider row's captures per producer and
acquisition namespace (migrations 0044 and 0052). The retired importer
(`collector-r2-importer`) and the SMBC direct collector
(`collector-smbc-direct`) both captured the owner's SMBC yen history: the
importer once, before the producer switch, and the collector again in its
history backfill, with the same provider row ids. Both copies were therefore
current debits, one under each producer's source account, and so under two
account entities (an entity is derived from a source account, which is per
producer; `packages/storage-d1/src/core/identity-store.ts`, `accountEntityId`).
Every statement the importer's copy could pay had a candidate on each copy, and
the consumption guard did not refuse the second acceptance, since an alias class
includes the resolved account (ADR 0054). The automatic settlement lane the
owner approved on 2026-12-11 (ADR 0034) would read both copies as two debits
(`statement_has_multiple_debits`) and the second account as outside the owner's
scope. The transactions read already keys these rows by source, source account,
parser and provider id, without the producer (`packages/read-model/src/sql.ts`,
`TRANSACTIONS_SQL`), so it lists one row.

### Options considered

1. Map the importer's source account to the collector's entity (an identity
   revision). Not chosen alone: the copies keep their own `bank_key`, so the
   statement still has two current debits.
2. Teach the automatic lane to treat equal references as one account and
   collapse the copies. Not chosen: reviewers would still see two candidates
   per statement and could accept the importer's.
3. Rank a provider row's captures whichever producer or namespace captured
   them, newest first, as the transactions read does. Chosen.

### Decision

Migration `0125_card_bank_debit_producer_blind.sql` recreates
`card_bank_debit_facts` with each adapter branch ranked per (source, source
account, provider id), newest `fetched_at` first, then the highest observation
id. The newest capture's own `bank_key` (still the 5-tuple, producer and
namespace included) is the current one. The keyed readiness CTEs
(`debitBranch`, `packages/read-model/src/card-settlement-readiness.ts`) rank
the same way. So:

- a candidate on an older producer's copy is `bank_debit_changed`: its own
  `bank_key` is no longer the newest capture's, as for a changed debit;
- the sweep proposes no candidate on such a copy again;
- the SBI Shinsei branch, whose provider id is the bank's own
  `txnReferenceNo`, ranks the same way;
- nothing is deleted or decided: candidates already proposed on importer
  copies stay listed with that blocker (a later cleanup may retire them as
  migration 0123 did).

### Consequences

- One SMBC yen debit is one current debit whichever producer read it, so the
  sweep proposes a statement's candidates on one copy of each debit.
- A settlement accepted on an older producer's copy reads
  `bank_debit_changed` (and `source_changed` on the ownership review), its
  statement is no longer covered by a current twin in the pending-decisions
  count, and the sweep proposes the statement again on the newest copy, held
  back by `allocation_already_used`. On 2026-12-11 production's two accepted
  settlements cite the direct collector's copies (one checked through
  `kogane.card-settlements.read`, the other debited after the importer's last
  capture), so none reads this way.
- Until the importer's source account is mapped to the collector's entity
  (option 1), the newest copy's alias class differs from an older copy's, so a
  settlement accepted on an older copy does not stop the newest copy paying
  another statement of the same amount. The automatic lane must not rely on
  this ranking alone; the identity mapping comes first.
- The importer's source account stays its own entity; the account list still
  shows two SMBC yen accounts until an identity revision maps them (a
  follow-up, option 1).
- A provider row id that two producers used for different rows would hide the
  older one. Provider ids are claimed unique only per source account (ADR 0054
  lists that as not verified), and SMBC's source account is the per-login scope
  `smbc-bank:ordinary-yen`, so two SMBC logins read by different producers could
  collide; today one login is collected. Within one source account, SMBC's id is
  the provider's own transaction id, which the source already collapses to the
  latest entry on recollection ([SMBC](../sources/smbc-bank.md)), and SBI
  Shinsei's is the bank's reference number (ADR 0018); an adapter added later
  must have the same property.

### Verification

`packages/read-model/test/card-bank-debit-facts.test.ts` checks the SMBC
branch against the frozen 0044 view ranked per provider row, one row per
provider row across producers, and that some random store holds an older
producer's copy that the view drops for the newer capture of another
producer. The random settlement stores now give about one SMBC capture in four
to a second producer in its own namespace, with its own source accounts, and
`packages/read-model/test/card-settlement-readiness.test.ts` compares the keyed
CTEs with the view on them; ranking per producer again is one of its
mutations, and the comparison catches it.
