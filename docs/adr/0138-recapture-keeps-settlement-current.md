# ADR 0138: A re-capture that states the same facts keeps a card settlement current and proposes no new candidate

- Status: proposed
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
