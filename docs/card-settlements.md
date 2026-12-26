# Card statement settlement review

This slice connects an authoritative Vpass or MyJCB statement payment total to
an observed bank debit from one of the [bank adapters](#bank-adapters) (SMBC,
SBI Shinsei). It records a reviewable correspondence and its
correction history. It does not reconstruct all purchases, infer loan principal
from a statement, or calculate net assets.

## Source evidence

- Vpass uses the finalized Web statement header's `payTotal`, `shiharaiDate` and
  `seikyuYm`, on page zero only. A statement still being created is excluded.
  Customized/unconfirmed `shiharaiKin1/2/3` fields are not finalized bill
  totals.
- MyJCB uses the confirmed HTML heading and the exact dated
  `お支払い金額合計` definition/value pair. The page month must agree with the
  due date. Archived HTML lacking manifest statement metadata can establish
  these facts from the explicit page markers; contradictory metadata fails.
- Both emit `credit_statement_payment_amount` with an explicit `paymentDate`.
  These observations are statements, excluded from net-asset summation.
  Monthly MyJCB summaries without an exact due date remain useful evidence but
  cannot supply a guessed payment date to this matcher.
- Bank debits come from `card_bank_debit_facts`, a union of per-bank adapters
  (migration 0052, [ADR 0018](adr/0018-sbi-shinsei-bank-debit-adapter.md)). Each
  admits only rows with a provider row id and a debit direction the provider
  itself states, ranks each provider id's captures, whichever producer or
  namespace made them, so the newest one is the only payment (migration 0125,
  [ADR 0138 amendment](adr/0138-recapture-keeps-settlement-current.md#amendment-2026-12-11-another-producers-capture-is-a-re-capture)),
  and states the provider's civil date as `debit_date`. Other banks and
  aggregator copies are not implicitly interchangeable with these adapters; see
  [Bank adapters](#bank-adapters).

### A statement's capture

`card_statement_facts` (migration 0044) keeps one capture per statement key
(source, producer, external-id namespace, source account and period). Of the
published `credit_statement_payment_amount` totals of `vpass-statement-page`
(Vpass) and `myjcb-credit-statement-total` (MyJCB) under one key, it keeps the
newest capture (`fetched_at`); among captures with the same `fetched_at`, one
with a `_kogane.paymentDate` before one without; then the highest observation
id. The dated state's statement facts (`DATED_STATEMENT_FACTS_CTE`,
`packages/read-model/src/dated-state.ts`) and the readiness check's
`ready_statement_captures`
(`packages/read-model/src/card-settlement-readiness.ts`) rank the same way.

A candidate need not cite that newest capture to stay current
([ADR 0138](adr/0138-recapture-keeps-settlement-current.md), #1715):
`statement_current` holds while the newest capture under the candidate's
statement key states the same unit, decimal value and payment date as the
candidate's own capture, and no statement of the same source and period that
resolves to the candidate's card account, newer than that newest capture,
states other facts (so the candidate gets the flag a candidate on the newest
capture would get). Likewise
`bank_current` holds while the newest capture of the debit's provider id, still
admitted by its adapter, states the same unit, decimal value, status, `as_of`
and recorded identity origin (`_kogane.identityOrigin`). Daily re-captures that
restate a month therefore leave its candidates, accepted ones included, without
`statement_changed` or `bank_debit_changed`; a changed total, due date or debit
still blocks them.

Limit: the second key asks only whether a date is present, not whether it
names a calendar day. If two captures of one statement had the same
`fetched_at` and one carried a date that names no day, such as 2026-09-31, it
could win on id over one with a real date. The statement's due date would then
be unreadable: the [reported state](reported-state.md) gives it
`payment_date_unknown`, the [debit account answer](#debit-account-per-card)
gives `paymentDateReason: payment_date_invalid`, and the settlement sweep
counts it unmatched and proposes nothing for it. An unknown is disclosed, and
no wrong due date is read.

No store can hold such a date today. Only these two parsers feed the
rankings, and every release of both since they first emitted the statement
total (#213) refuses a payment date that is not a calendar day: Vpass in
`statementPaymentDate` (`vpass.ts`), MyJCB through `normalizedDate`
(`sbi-strict.ts`). The parse fails and publishes nothing.
`packages/read-model/test/statement-payment-date-guard.test.ts` pins this: it
reads the parsers out of the three ranking texts, requires them to be exactly
these two, and parses synthetic pages with 2026-02-30, 2026-09-31 and
2026-13-01 through each release in the parser registry, failing if one
publishes any of them as a date (a release may refuse or leave the date out).
A parser release that starts to publish such dates, or a ranking that reads
another parser, fails that test, and the tie-break above would then need a
calendar check.

### Bank adapters

| Adapter                                | Rows admitted                                                                                                                                                                                                                       | Provider key          | `debit_date`                                                         |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- | -------------------------------------------------------------------- |
| SMBC (`smbc-bank`, since 0044)         | any `smbc-bank` parse; non-empty provider id; newest capture `status='posted'`, `_kogane.direction='outflow'`, `_kogane.amountSignSource='direction'`, negative amount                                                              | the row's provider id | `as_of` of the form `YYYY-MM-DDT00:00:00+09:00`, its date; else none |
| SBI Shinsei (`sbi-shinsei-bank`, 0052) | parser `sbi-shinsei-top-balances-and-activity`; non-empty `txnReferenceNo`; newest capture with no status, `JPY`, `_kogane.amountSignSource='debit'` (the provider's debit column), negative amount (a zero debit is stored as `0`) | `txnReferenceNo`      | the posting date, `YYYY-MM-DD`                                       |

Both adapters propose candidates. Since ADR 0054 G1b a debit can be accepted
only when its row records the id's origin. SMBC rows do. SBI Shinsei rows do
from parser 0.1.3 (2026-10-09,
[ADR 0018](adr/0018-sbi-shinsei-bank-debit-adapter.md#2026-10-09-release-013-records-the-provider-id-origin)),
which records `_kogane.identityOrigin: provider-id` beside the unchanged
`txnReferenceNo`; a row a 0.1.2 run stored has no recorded origin, so its
acceptance is refused (`identity_origin_unrecorded`,
[lifecycle](#candidate-and-decision-lifecycle)). Rows of 0.1.2 runs stay
refused; once the repair lane has re-parsed a capture under 0.1.3, its 0.1.3
rows are admissible instead, and the candidates the sweep then proposes cite the
0.1.3 rows while the earlier candidates stay listed with the blocker
`bank_debit_changed` (the 0.1.3 row records an origin the 0.1.2 row does not, so
ADR 0138's equal-facts rule does not make them current). The rule-exception
route, treating ADR 0018's reviewed adapter evidence as the declared origin, was
not taken.

The currency, status, direction and sign are judged on the newest capture of a
provider id, so a newer capture that fails them withdraws the row instead of
letting an older capture stand. Credits, zero debits, foreign-currency rows,
rows without a provider id and rows of other parsers are never debits.

The sweep reads the debits whose `debit_date` is within three days of a due
date (at most 1,000 per due date). Before 0052 it read SMBC rows by the first
ten characters of `as_of` and skipped, after reading them, those not of the
midnight-JST form; such rows no longer take a place in that limit or count in
the sweep's `scanned`, and the SMBC pairs it proposes are otherwise the same.

Mizuho and Sony Bank are not adapters. Their history ids are fingerprints of
the row's fields and its position (`mizuho:<fingerprint>:<occurrence>`,
`sony-bank-history:<date+signed amount+after-balance+currency>:<n>`), so one
payment re-observed after the page changed could carry another id and count
twice. They need a stable row identity first.

Which card pays from which bank: no setting names a card's debit account. A
card and a bank are paired only as a candidate (equal amount, due date ±3
days) and only an accepted review with shared ownership makes the pairing a
decision. [Debit account per card](#debit-account-per-card) answers it per
card: the account the provider's statement names, else the account of the
newest accepted settlement, else `unknown`; a candidate nobody decided never
answers ([ADR 0114](adr/0114-card-debit-account-answer.md)). In production at
the time of writing (2026-09-26), every proposed review pairs a Vpass or MyJCB
statement with an SMBC debit, none is accepted, and there is no published SBI
Shinsei transaction: every stored capture of the SBI Shinsei activity page was
rejected by its parser (closed code `parser_rejected`), so the SBI Shinsei
adapter admits nothing until the parser accepts them. A card provider's own
statement of the debit account is recorded beside each MyJCB candidate as
evidence for this pairing, never as a decision
([Provider-stated debit accounts](#provider-stated-debit-accounts)).

A debit posted more than three days from the due date, for example after a
long run of bank holidays, produces no candidate. That is a limit of the
matcher, not evidence that the bill was unpaid.

The parsers preserve zero and refund totals as source values. The positive-debit
matcher excludes them; a refund or a partial/multiple settlement requires its
own supported model. No payment total is manufactured by summing purchase rows.

### Multiple debits and partial payments (ADR 0074)

The sweep pairs one statement with one debit of the same amount. A statement
that two debits pay together, or that one debit pays in part, gets no
candidate and no reason: each half fails the equal-amount test, so it looks
the same as a statement with no debit at all.

`planCardStatementAllocations`
(`packages/domain/src/card-settlement-allocation.ts`,
[ADR 0074](adr/0074-card-statement-allocation-planner.md)) is a pure planner
that states these cases. Given at most 16 statements, at most 32 debits (each
with its `bank_key` and the alias class of its admitted identity), the keys,
alias classes and statement keys already held, and an explicit, versioned policy
(the window around the due date and the most debits one allocation may combine,
1 to 3; no defaults), it answers per statement:

- `proposed`: exactly one set of whole debits whose exact sum is the total
  (`single-debit` or `multiple-debits`), none of them in another statement's
  candidate or in another statement's sum a refused debit completes, and no
  refused debit competing;
- `needs_review` (`candidate_not_unique`, with
  `debit_in_other_statement_allocation` when a debit could pay two
  statements, and `excluded_debit_competes` when a debit refused as an
  unresolved duplicate or for a missing date could complete an exact sum of
  this statement):
  every candidate counted (`allocationCount`), the first 50 listed (fewest
  debits first, then by member ref ids) with `allocationsTruncated: true`
  when more exist, none chosen;
- `unsupported`: `no_debit_in_window`, or `no_exact_allocation`, joined by
  `in_window_debits_below_total` when the window's debits sum below the total (a
  shortfall) and `debit_above_total` when one debit exceeds it (an excess); with
  neither, the debits reach the total but no combination equals it. No remainder
  is computed and no debit is called a partial payment: how a provider
  represents a partial payment, an overpayment or a debit paying several
  statements has not been observed;
- `refused` for a statement that is malformed, repeated, not exact, not
  positive, without a due date or already reserved.

Contests between statements and competing refused debits are judged within
one run only, so a caller that splits overlapping windows across runs would
lose them.

A refused debit competes across statements too
([ADR 0074, amendment 2026-12-01](adr/0074-card-statement-allocation-planner.md#amendment-2026-12-01-a-refused-debit-competes-across-statements)):
when it could complete another statement's exact sum together with a debit
of this statement's candidate, that debit counts as in the other statement's
allocation, so this statement is `needs_review` with
`debit_in_other_statement_allocation`, as it would be had the refused debit
been admitted. The refusal never picks which statement the shared debit
pays. The other statement keeps its own outcome: with no candidate of its
own it stays `unsupported`.

A debit given twice, two debits sharing a key or alias class, a debit whose
key or alias class is held, and a debit without an admitted identity take no
part; currencies are never combined. Ownership is a rejection condition as in
the sweep.

Since 2026-11-07 the review read of statements without a candidate calls it
read-only, under the owner's display policy (below, [Statements without a
candidate](#statements-without-a-candidate)). Limits: no lane runs it, no
table stores its output, and the acceptance writer still claims exactly one
debit, so a multi-debit statement still cannot be accepted. Refunds against a
statement are not handled.

### Provider-stated debit accounts

Design: [ADR 0032](adr/0032-provider-stated-debit-accounts.md), its
2026-09-27 amendment and its
[2026-11-07 amendment](adr/0032-provider-stated-debit-accounts.md#amendment-2026-11-07-the-review-shows-the-evidence-under-the-current-reader)
(accepted). What the code does today:

**The page.** Every MyJCB credit detail page observed in round 4 (the confirmed
statement and the ショッピングスキップ払い page, live and in the stored redacted
HTML) has an `h3.hdg-H3` heading 「カード情報」 after the ledger, followed by a
`table.table-data` of th/td rows: カード名称, カード発行会社, 金融機関名 (bank
name), 支店名 (branch name, no branch code), 科目・口座番号 (「普通 ####\*\*\*」
in shape: the account type, a space, the FIRST four digits, the rest masked with
`*`) and 口座名義 (the holder's name, partly masked). `readMyJcbCardInformation`
(`packages/domain/src/myjcb-card-information.ts`) finds the table by text, not
by class names: the one heading element (h1-h6) whose text is 「カード情報」,
then the first table after it, whose every row must be one th with a known label
and one td. It reads the bank name, branch name, account type, the four leading
digits and the mask length, checks the other rows' labels, and never reads the
card name or the holder name: nothing uses them. The stored page keeps the
holder name as displayed
([ADR 0029 amendment 2](adr/0029-data-classification-and-unkeyed-identity.md#amendment-2-2026-09-27-person-names-are-kept-in-stored-evidence)).
Any other shape is a closed refusal code: `card_information_absent`,
`card_information_ambiguous`, `card_information_table_missing`,
`card_information_table_invalid`, `card_information_name_invalid`,
`card_information_account_invalid`.

**The observation.** The `card_debit_account_sweep` lane
(`services/processor/src/card-debit-account-job.ts`) reads pages whose
`myjcb-credit-statement-total` parse is published, re-reading the bytes from R2
and checking their digest, at most 20 a tick. Each becomes one
`card_debit_account_statement` row (migration 0060) per card
(`myjcb:<connection>:root`), raw object and reader version: `read` with the
displayed values, or `refused` with a closed code (also `page_not_utf8`,
`raw_object_unreadable`, for bytes that are missing, of another size or fail
their digest) and no value, so a page is not read again under the same reader
version. The same bytes stored by several runs are one row. Only artifact keys
whose connection segment is `[a-z0-9][a-z0-9-]{0,63}` are selected, the shape
the table accepts; any other key is never read. The table is append-only; a
corrected reader is a new version and new rows. The lane runs under
`RECONCILIATION_ENABLED`, right before `card_settlement_sweep`, and logs
`scanned`, `read`, `refused`, `written`.

**The rule** (`proposeCardDebitAccount`, policy
`card-debit-account-statement-v4`). The displayed bank name resolves to a CORE
source id only through a table of the banks Kogane models (みずほ銀行,
三井住友銀行, SBI新生銀行, ソニー銀行, compared after NFKC and whitespace
removal); any other name is `bank_not_resolved`. 普通 is `ordinary` and 当座 is
`current`. A card → bank account relation is proposed when exactly one known
account at that bank has the same account type and an account number that starts
with the four leading digits, and every compared account at that bank is
comparable. Only accounts in the card's issuing currency (`JPY` for MyJCB) or of
unknown currency are compared: a reference that states another currency (SMBC's
`smbc-bank:ordinary-foreign-aud`) is left out, since a card is never debited
from a foreign-currency account
([ADR 0032, amendment 2026-12-11](adr/0032-provider-stated-debit-accounts.md#amendment-2026-12-11-only-accounts-in-the-cards-issuing-currency)).
The branch name is carried as displayed and never compared: no bank reference
carries one (Mizuho's parser records a branch name in its observation `extra`,
but its rendering next to MyJCB's is unobserved). Other outcomes are closed
reasons: `statement_invalid`, `bank_not_resolved`, `account_type_not_resolved`,
`account_digits_not_shown`, `no_comparable_bank_account`, `no_matching_account`,
`ambiguous_accounts`, `uncomparable_account_at_bank`. Known accounts are the
distinct source accounts the identity rules recorded for that bank
(`source_accounts`, at most 100; beyond that nothing is recorded).

**In the settlement sweep.** For each MyJCB candidate, the sweep reads the
debit-account row of the page the candidate's statement total was parsed from
(same raw object, same card, current reader version) and appends to
`card_settlement_debit_account_evidence` what it says: `supports` (the
proposal names the candidate's card and bank account), `names_other_account`,
or `not_proposed` with the reason. A row is appended only when the outcome
differs from the candidate's latest row for that statement and policy. The
candidate's facts, digest and eligibility are unchanged: the evidence sets no
owner and no ownership evidence, and ownership and acceptance stay operator
decisions (INV07). The sweep's log line adds `debitAccountEvidence`, the
number of evidence rows appended.

**On the review page.** Each review in the `カード照合` list and its API
(`/api/v2/reconciliation/card-settlements`, its `statementKey` list and the
grouped `/statements` list) carries `debitAccount`, read with the decision
history for every review a read returns
(`packages/application/src/query/card-settlements.ts`,
`CARD_SETTLEMENT_DEBIT_ACCOUNT_SQL`): the candidate's latest
`card_settlement_debit_account_evidence` row under the current policy whose
cited `card_debit_account_statement` reading was made under the current reader
version (`CARD_INFORMATION_READER_VERSION`,
`packages/domain/src/myjcb-card-information.ts`, the constant the lane and the
settlement sweep also use). The version is part of choosing the newest row, so
after a reader-version bump a later row citing the earlier reader's reading
neither shows nor hides an earlier row citing a current reading. The read
also takes the refusal code of the current reader's reading of the
candidate's own statement page (the raw object its statement parse run read,
for its card). Both are found by key for the page's candidates only (the
grouped list's judged candidates, in one read): the evidence through
`card_settlement_debit_account_evidence_candidate` and the cited reading's
primary key, the page's reading through the parse run's and artifact's keys
and `card_debit_account_statement_object`. For example:

```json
{
  "outcome": "supports",
  "reason": null,
  "policy": "card-debit-account-statement-v4",
  "statementRef": {
    "kind": "typed-claim",
    "id": "card_debit_account_statement:7",
    "revision": "reader:myjcb-card-information-1.0.0"
  },
  "bankSourceId": "smbc-bank",
  "bankSourceAccount": "smbc-bank:ordinary-yen",
  "visibleDigitCount": 4,
  "recordedAt": "2026-09-11T00:00:00Z"
}
```

`not_proposed` carries the rule's closed reason and no bank account. A
candidate without such a row is `absent` with a closed reason, never blank,
and no statement reference, bank account or time:

- `source_has_no_debit_account_statement`: Vpass, which has no reader;
- the lane's refusal code, when the current reader's reading of the
  candidate's own page is `refused` (`card_information_absent`,
  `card_information_ambiguous`, `card_information_table_missing`,
  `card_information_table_invalid`, `card_information_name_invalid`,
  `card_information_account_invalid`, `page_not_utf8`,
  `raw_object_unreadable`; the sweep cites only `read` readings, so such a
  page never has a row). A refusal under an earlier reader version, of
  another page or of another card's reading of the page does not count;
- `evidence_not_recorded`: a MyJCB candidate the sweep has recorded nothing for
  under the current policy and reader version, with no refusal of its page:
  the page has no reading under the current reader version yet, its bank has
  more known accounts than the rule is given, or the sweep has not revisited
  it since the policy or reader version changed.

A malformed row or a refusal code outside that set fails the read
(`card_settlement_debit_account_evidence_invalid`).
The page shows it as `カード会社が示す引落口座`. It is evidence for the
reviewer only: it adds no acceptance blocker, removes none, and the plan and
acceptance never read it.

Limits:

- **Only the latest row under the current policy and reader version is
  shown.** The review page shows no earlier outcomes, no row of a superseded
  policy and no row citing an earlier reader's reading; they stay in the
  table.
- **The review page does not show the displayed bank name, branch or
  digits** of the reading, only the outcome, the bank account the proposal
  names and how many leading digits were compared.
- **Agents read it through `kogane.card-settlements.read`**
  ([agent reads](#agent-reads)): each candidate carries `debitAccount` with its
  outcome, reason, bank source account and compared digit count.
- **Historical SMBC and SBI Shinsei references remain uncomparable.**
  SMBC's legacy reference carries no account digits. New captures retain the
  successful request's branch, ordinary account type and number in normalized
  artifacts; parser releases 1.1.0 and 1.1.1 preserve this context, and both
  qualify for account matching and readiness diagnostics
  (`SMBC_DEBIT_CONTEXT_PARSER_VERSIONS` in
  `services/processor/src/card-debit-account-job.ts`, read by both). A debit
  parsed by any other release is uncomparable, so
  `card-debit-account.test.ts` fails while the deployed
  `smbc-direct-transactions` release is not listed: a parser bump adds it
  there once it is known to keep the context. Policy v3 compares only the
  candidate debit's own published transaction/parse context and cites that
  observation. A later balance or another capture never supplies missing
  historical digits (ADR 0034). Unenriched account lists are cached once per
  bank per sweep; enrichment creates candidate-local copies.
  SBI Shinsei's accountNo layout next to a displayed account number remains
  unverified. Mizuho is comparable but has no bank debit adapter.
- **Branch names are not compared** (above), so two known accounts at one bank
  with the same four leading digits are `ambiguous_accounts`.
- **Vpass**: none of the statement APIs (`web_meisai_top/v1`,
  `dropdownlist_init/v1`, `meisai_ans/v1`, `xt_seikyu/v1`) carries a bank,
  branch or debit-account field, for any of the seven cards observed in
  round 4; the only account-looking keys (`webMeisaiTopK3Vo.accountNo`, fully
  masked, and `accountOvly`) are card-side identifiers. Vpass has no reader.
- A unique match among the accounts Kogane knows can still be wrong (an
  uncollected account at the same bank with the same leading digits), which
  is why acceptance stays with the operator.
- The mask length is recorded but not compared with the bank account's length.

### Debit account per card

Design: [ADR 0114](adr/0114-card-debit-account-answer.md).
`reviewCardDebitAccounts`
(`packages/application/src/query/card-debit-accounts.ts`) answers which bank
account each card is debited from, under rule `card-debit-account-answer-v2`
(`packages/domain/src/card-debit-account-answer.ts`; v2 added the owner's
settings,
[ADR 0139, amendment 2026-12-11](adr/0139-card-debit-account-settings.md#amendment-2026-12-11-the-read-answers-from-the-owners-setting-first)).
A card is a statement's source and source account (`myjcb:<connection>:root`,
`vpass:card-00N`, `mufg-card:<alias>`); every card with a current statement
total, a stated reading with evidence or a settlement candidate is listed, by
source and source account, at most 100 (`cardsTruncated` says when more exist).
Per card:

- `latestStatement`: its newest current statement total: of its
  `CARD_BILL_FACTS_SQL` rows (`card_statement_facts`, and the confirmed amount
  of a My Digital Connect card, below), the latest period (compared as its
  `YYYY-MM` text), then the latest due date (compared as the stored
  `_kogane.paymentDate` text, not as a calendar date), then the highest
  observation id, a row without a period or due date after one with it
  (`CARD_DEBIT_ACCOUNT_CARDS_SQL`). It carries the provider's total and due
  date, so a card whose last statement is zero still shows how old its answer
  is. The total is always a quantity: one that is not exact keeps its decimal-v1
  status with the reason `stored:<status>` (`missing`, `unparsed`, `conflict`),
  or `missing` with `decimal_not_projected` when no decimal-v1 value was
  recorded, the reasons the card purchase read gives the same view's
  `providerTotal`; it is never null or zero (INV05), and the page shows it as
  unknown with that reason. An `exact` status without both decimal-v1 columns,
  which CORE 0024's CHECK never stores, fails the read
  (`card_debit_accounts_row_invalid`). The due date (`paymentDate`) is a
  `local-date` when the stored `_kogane.paymentDate` (`_kogane.scheduledOn` for
  My Digital Connect) is a civil `YYYY-MM-DD` date, else null with
  `paymentDateReason`
  ([ADR 0114, amendment 2026-11-21](adr/0114-card-debit-account-answer.md#amendment-2026-11-21-a-null-due-or-debit-date-carries-its-reason)):
  `payment_date_absent` when nothing is recorded there, `payment_date_invalid`
  when a value that is not a civil date is. The reason is there exactly when the
  date is null;
- `stated`: the readings the settlement sweep compared with a candidate (the
  `card_debit_account_statement` rows under `CARD_INFORMATION_READER_VERSION`
  that `card_settlement_debit_account_evidence` cites under
  `CARD_DEBIT_ACCOUNT_POLICY`). The newest one (by the page's capture time,
  then id) gives the status from its current rows, one per candidate (the
  sweep appends a row each time a candidate's outcome changes, so only the
  newest row per candidate, reading and policy counts): `named` when they
  name exactly one account (`supports` and `names_other_account` both name
  the account the provider states), `conflicting` when different candidates
  were given different accounts, `not_named` with the rule's reasons when
  they name none. `lastNamed` is the newest reading
  naming exactly one account, even when older. With no such reading the
  status is `absent`: `source_has_no_debit_account_statement` for Vpass
  and My Digital Connect, `evidence_not_recorded` for a MyJCB card;
- `settled`: per bank account, the candidates whose latest decision is
  `accepted`, with the number of distinct statements and the one with the
  latest debit date (`latest.debitDate`; null with `debitDateReason`
  `debit_date_invalid` when the candidate's stored `bankDebit.occurred` is
  not a `local-date` with a civil value, which the only candidate writer
  never stores). A withdrawn or rejected candidate is not counted;
- `proposed`: the same for candidates still `proposed`, of statements no
  accepted candidate covers. They are listed for the reviewer and never
  answer (INV07). A statement is covered as the acceptance guard reserves it
  (`card_settlement_readiness.allocation_available`, migration 0044): an
  accepted candidate with the same `statement_key`, or with the same
  `statement.sourceId`, `statement.accountId` and `statement.period` in its
  facts (each compared with `=`, so a fact that is absent on either side
  covers nothing beyond the key). One card month can have two statement
  keys, when it is read through two producers or namespaces or under a new
  card ordinal (`vpass:card-00N`) that resolves to the same account; once a
  candidate of one is accepted, the guard refuses every candidate of the
  other, and they are not listed. Under a new ordinal they belong to another
  card entry, which reads `no_debit_account_evidence` rather than
  `only_unreviewed_candidates` when it has no other evidence. A
  candidate whose bank debit another statement's accepted candidate holds is
  still listed: the guard refuses it too (`allocation_already_used` on the
  review), but its statement is not settled;
- `settings`: the owner's settings
  ([below](#per-card-debit-account-settings)) of the card's resolved account
  (`card.accountId`, so every card entry that resolves to one account lists
  the same settings; none when it is null), each setting's newest revision,
  `live` or `withdrawn`, with its bank account, that account's CORE source
  references through its current mappings (none when no mapping is left), the
  period of covered due dates (`validFrom`, `validTo`, inclusive, null open),
  its decision revision and when it was recorded and last changed;
- `answer`: `owner-setting` from the live setting whose period covers
  `latestStatement`'s due date (the setting's first reference, its bank
  account, id and period), when there is one and it names a reference; else
  `provider-stated` from `lastNamed` (the account, the reading and
  its capture time); else `accepted-settlement` from the newest accepted
  settlement (the account, the candidate and its debit date, with its
  `debitDateReason` when null), which is an
  amount match a person accepted and so weaker than a stated account; else
  `unknown` with `stated_reading_conflicting`, `only_unreviewed_candidates`
  or `no_debit_account_evidence`. Closed `codes` say what disagrees:
  `settled_account_differs` (a stated answer, and the newest accepted
  settlement was debited elsewhere), `newer_reading_unresolved` (a stated
  answer from an older reading, and a newer one names none or two),
  `settled_accounts_differ` and `stated_reading_conflicting` (on a settled
  answer), `setting_differs_from_provider` (a setting answer, and `lastNamed`
  names an account the setting's bank account does not hold) and
  `setting_differs_from_settled` (a setting answer, and an accepted settlement
  debited on or after the setting's first due date was debited from such an
  account; an earlier debit paid a due date before the setting, so a change of
  bank is not flagged).

Beside the items, `otherSettings` lists the settings of card accounts no
listed item resolves to (each with its `cardAccountId`), and
`settingsTruncated` says more than `settingsMax` (500) settings exist; then
no setting is listed or used by any answer, rather than some of them.

The page shows it as `カードの引落口座` above `照合候補のない請求`, from
`GET /api/v2/reconciliation/card-debit-accounts` (operator-only, no parameter
but `view=upcoming`, [below](#upcoming-bills): any other is
`400 invalid_query`); agents read the same answer through
`kogane.card-settlements.debit-accounts`
([agent API](agent-api.md#each-cards-debit-account)). A malformed evidence,
candidate, statement-total, setting or bank-reference row fails the read
(`card_debit_accounts_row_invalid`), never an answer.

Limits:

- Only MyJCB's stated debit account is read; Vpass cards are answered only by
  the owner's setting or an accepted settlement, and cards Kogane does not
  collect are not listed.
- A My Digital Connect card is answered only by the owner's setting
  ([amendment](adr/0114-card-debit-account-answer.md#amendment-2026-12-26-my-digital-connect-cards-have-a-next-bill)).
  Its bill is the row `確定分` of `請求額一覧` in the newest published overview,
  under the month of the payment day, because the page names no statement month.
  Were a payment day moved to an earlier month, the later month's bill would
  stand. The bill's own page also shows the debit account; the collector does
  not keep it. The settlement sweep does not read the bill, so it has no
  candidate, and its setting settles nothing.
- A card is named by the account list's label
  ([ADR 0120](adr/0120-readable-account-labels.md)): the owner's manual label,
  else a Vpass card's name from its newest credit capture
  (`<card name>（card-00N）`), else its mapping's label. `card.label` is null
  exactly when the card has no resolved account, which is always so for a card
  without a current statement. The source account is always shown beside it.
- A stated answer is the ADR 0032 rule's proposal over the bank accounts
  Kogane knows; an uncollected account at the same bank cannot be named.
- A stated answer from an older reading (`newer_reading_unresolved`) is the
  last account the provider was seen to state, not the account it states now:
  the newer reading may show an account Kogane cannot name (a bank it does not
  model, `bank_not_resolved`, or digits no known account starts with,
  `no_matching_account`), so the debit account may have changed. The page
  shows a stated answer with any code as a warning, with the note and the
  newer reading's reasons beside it; the answer's `codes` are what an agent
  reads to tell the same.
- A `refused` reading is not considered: only readings the sweep cited carry
  evidence, so a newer page whose 「カード情報」 table was refused leaves the
  answer on the older reading.
- Only the statement read is bounded by the card count. The reading and
  candidate reads return the rows of every card the store holds, and the
  cards past the bound are dropped after reading: per card, the evidence rows
  of at most two readings (one per candidate of the statements parsed with
  the reading, and one more each time a candidate's outcome changed),
  and one candidate row per bank account and decision state. Nothing else
  bounds them: the grant's `maxRows` bounds the cards listed, not the rows
  read, and the store's card count is what Kogane collects (one MyJCB card
  per connection, Vpass's `card-00N`).
- Nothing is stored: the answer is read from the evidence, decisions and
  candidates each time.
- A null date's reason says only what is stored: `payment_date_absent` and
  `payment_date_invalid` do not say why the provider page or the parser left the
  due date so, and a stored debit date that is an `unknown` time with its own
  `reasonCode` would read `debit_date_invalid` too (the candidates read takes
  the date only from a `local-date`). The parsers read today
  (`vpass-statement-page`, `myjcb-credit-statement-total`,
  `mufg-card-billing-overview`) always record a civil
  due date, and the only candidate writer always a civil debit date, so the
  reasons are for rows they did not write. The page shows a null date as
  不明（reason）; the 次回の引落 view keeps its own `payment_date_not_published`
  for a card whose due date is null, whichever reason it has.

### Upcoming bills

Design:
[ADR 0114's 2026-11-19 amendment](adr/0114-card-debit-account-answer.md#amendment-2026-11-19-the-upcoming-view-answers-each-cards-next-bill-and-whether-its-account-covers-it).
`reviewUpcomingCardBills`
(`packages/application/src/query/card-upcoming-bills.ts`, rule
`card-upcoming-bills-v1` in `packages/domain/src/card-upcoming-bills.ts`)
answers, for today in Asia/Tokyo, each card's next bill, the account it is
debited from and whether that account's reported balance covers it. It reads the
per-card answer above and the [reported state](reported-state.md) for the date,
and nothing else but the account entities' labels. It uses only the state's
accounts and pins no reported-state context id, so it reads the state with
`includeStatementsBeforeWindow: false`: neither the count of the statements
before the payable window nor the scheduled payments is read.

- A bill is a card's newest current statement whose provider due date is on
  or after the date and whose total is not an exact zero or below. Any other
  card is listed with a closed reason and its last statement: `no_statement`,
  `payment_date_not_published` (a statement with no readable due date, such
  as an importer-era Vpass row), `no_statement_due`, `statement_settled` (an
  accepted settlement of the card covers that month), or
  `statement_total_refund_or_zero` (an exact total of zero or below, the
  [unmatched statements](#unmatched-statements) code: nothing is debited for
  it, so it is never summed into a line, where a refund would offset the
  bills of other cards debited from the same account). A total that is not
  exact has no known sign: it stays a bill with its status and reason, and
  makes its lines `unknown` (`bill_not_exact`).
- The debit account is the per-card answer's, with its basis and codes; its
  `since` is the setting's first covered due date for `owner-setting`, the
  stated page's capture date for `provider-stated` and the accepted debit date
  for `accepted-settlement`. The bank source account is mapped to the account
  entity the reported state maps it to, when it maps it to exactly one.
- One line per debit account and debit date counts every bill to the account due
  by then, summed with `sumQuantities`. The balance is the `deposit.balance` of
  the entity's references from the newest capture, never a sum of references, in
  the line's unit (its first bill's): the service reads the account's balance
  once per unit a statement of a card debited from it is in, so a card in
  another unit does not make a line `balance_not_exact`. `covers` is `yes` or
  `no` only on exact figures with no reason; otherwise `unknown` with
  `debit_account_unknown`, `unit_mismatch` (the bills the line counts are in
  more than one unit, so `sumQuantities` does not add them and `cardBills` is
  `missing` with that code), `bill_not_exact`, `balance_not_exact` (the balance
  is not exact or not reported, or its capture time is absent or has no capture
  date, so it cannot be placed against the previous debit),
  `balance_before_previous_debit` (the balance was captured on or before the
  latest card debit from the account due by the date, so it may not show it; or
  on the due date of a bill the line counts, so it may already show it, and
  comparing it with that bill would count the debit twice),
  `cards_with_unknown_account` (a bill with no known account is due by the
  line's date) or `cards_with_unknown_due_date` (a card of this account, or of
  an unknown one, has a newest statement with no readable due date that no
  accepted settlement pays, so its total may be debited by then: it is never
  left out as if it were zero).
- The latest card debit from an account is the latest of: the debit date of
  each card's newest accepted settlement per bank account; the due date of
  each card's newest statement when it is due before the date; and, for each
  card whose debit account is answered, the latest due date on or before the
  date among its current statements of other months than its newest
  (`EARLIER_STATEMENT_DUE_SQL`), settled or not. So a card whose newest
  statement is a bill still has its earlier statement's debit counted: a
  balance captured on or before that statement's due date reads `unknown`,
  never compared with the bill as if it showed that debit.
- An account entity's balance comes from the newest capture among its
  references; two references captured together that disagree are
  `conflict` / `balances_disagree`, and references are never added.
- Where only the balance keeps a line `unknown` (`balance_not_exact` or
  `balance_before_previous_debit`, and no other reason) and its bills are an
  exact yen sum, the line carries `institutionTotal` when there is one: the
  total MoneyForward shows for the whole bank
  ([`reported_account_value_jpy`](adr/0103-moneyforward-detail-measures.md)),
  when MoneyForward last fetched it, and `atLeastBills`
  ([2026-12-24 amendment](adr/0114-card-debit-account-answer.md#amendment-2026-12-24-beside-a-balance-too-old-to-compare-the-line-shows-the-banks-total-from-moneyforward)).
  `false` means the account could not cover the bills at that fetch; `true` only
  that it may, since the total includes the bank's other accounts; `null` that a
  product had no amount, so they are not compared. It never changes `covers` or
  `reasons`. The connection is the one whose current reviews all confirm it and
  pin the account by number, read from the newest accounts index and that run's
  own page; its link must be `ok`, and its fetch passes the balance's time test
  (after the previous card debit's date, not on a counted bill's due date, not
  after the date asked). Otherwise the field is absent.

The page shows it as `次回の引落` above `カードの引落口座`, from
`GET /api/v2/reconciliation/card-debit-accounts?view=upcoming` (operator-only;
`view=upcoming` is the route's one parameter, and any other parameter or
value is `400 invalid_query`); agents read the same answer through
`kogane.card-settlements.debit-accounts` with `view: "upcoming"`
([agent API](agent-api.md#next-card-bills)).

Limits:

- `covers` compares known card bills with the provider's latest balance only:
  other debits, deposits before the debit date and unbilled card usage are
  not modelled (`other_debits_not_modelled` on every line).
- No closing date is answered: no card source stores one, only the
  due date and, for Vpass and MyJCB, the statement month.
- Whether a refund statement's credit reaches the bank account, or is carried
  into the card's next statement, is not observed: a refund is never netted
  against a bill or added to a balance, so a line can read `no` where the
  bank would have paid.
- A card whose debit account is unknown (every Vpass card without an accepted
  settlement, every My Digital Connect card without a setting) makes the account
  lines due on or after its bill `unknown`.
- A card whose newest statement has no readable due date and no accepted
  settlement paying it makes every line of its account, or every line when
  its account is unknown, `unknown` (`cards_with_unknown_due_date`), with no
  age bound: it lasts until the card has a newer statement with a due date or
  that settlement is accepted, so a closed card's last such statement keeps
  it until then. Until the Vpass collector's finalized statements are parsed
  (proposal v2, Unit A), an importer-era Vpass row with no due date as a
  card's newest statement does this.
- A card and a bank account are named as the account list names them
  (`readAccountLabels`,
  [ADR 0120](adr/0120-readable-account-labels.md#amendment-2026-12-24-the-card-answers-name-accounts-by-the-same-rule)):
  a Vpass card by its card name, `<card name>（card-00N）`. A Vpass card whose
  newest credit capture gives no single name keeps `Vpassカード明細`, and the
  source account (`vpass:card-00N`) tells it apart.
- The reported state reads every account to find the debit accounts. Past its
  row bound every balance is `missing` / `reported_state_limit_exceeded`.
- A bank source account is joined to its account entity only through the
  reported state's entries. A source account the answer names that has no
  balance or position in the reported state for the date keeps a line of its
  own (`balance_not_reported`), even if an identity mapping puts it under an
  entity another line names; that entity's line then does not count its bills.
- A statement already due before the date is taken as debited on its due
  date (`no_statement_due`). A bank that debits it later, for example on the
  next business day, is not modelled; `balance_before_previous_debit` only
  covers a balance captured on or before the due date itself.
- `institutionTotal` is an upper bound for the account, never its balance, and
  can include accounts Kogane does not know. The accounts index is captured just
  before the pages of its run, so the total can be slightly newer than
  `providerFetchedAt`, and a fetch more than a year old reads one year late
  ([ADR 0132](adr/0132-moneyforward-link-status.md)). `atLeastBills: false`
  assumes the account is still on MoneyForward's page: the review that pinned it
  stands until newer evidence contradicts it. A bank with no confirmed
  connection (only SBI Shinsei Bank, SMBC and PRESTIA can have one) never has
  it.
- A card's earlier statements are taken as debited from the account its
  answer names now. One the bank took from another account before the card
  moved counts for that account only through the debit date of the card's
  newest accepted settlement from it, when there is one. An earlier
  statement with no readable due date (absent, or not a civil date) is not
  taken as debited.
- A card whose debit account is unknown has no statement's due date taken as
  any account's previous debit (only its accepted settlements' debit dates
  count), so a balance captured before such a card's statement already due is
  still compared; only its bill (`cards_with_unknown_account`) or an undated
  newest statement (`cards_with_unknown_due_date`) makes lines `unknown`.
  This is a design choice, kept by the owner
  ([#1648](https://github.com/risu729/kogane/issues/1648), 2026-11-23 06:35
  UTC). Which account such a statement was debited from is not known, and
  taking its due date as every account's previous debit would make the lines
  of every account whose balance was captured before it `unknown` whenever
  any card's debit account is unknown (every Vpass card without an accepted
  settlement). The cost is that a balance captured before that due date may
  still hold the debit and is compared with the bill.

## Candidate and decision lifecycle

A bounded Processor sweep reads published observations, retaining provider
identity and acquisition namespace. Exact same-unit amounts and nearby dates
produce candidates only. The sweep never accepts one; only rule
`card-settlement-auto-v1` does, for a statement an owner's debit-account
setting covers ([automatic acceptance](#automatic-acceptance)).

The sweep is the `card_settlement_sweep` lane, right after
`reconciliation_sweep` and under the same `RECONCILIATION_ENABLED` flag. It logs
`{"event":"card_settlement_sweep","scanned":…,"proposed":…,"written":…,"unchanged":…,"debitAccountEvidence":…,"unmatched":{…}}`
(or `card_settlement_sweep_failed` with a safe code) and records each tick,
including a `skipped-by-flag` one, in `processor_lane_ticks`
([processor.md §6.1](processor.md#61-tick-records)).

### Unmatched statements

A statement that yields no candidate is counted, not recorded: `unmatched` maps
four closed codes to the number of statements the tick examined that yielded
none
([ADR 0009, 2026-11-06 amendment](adr/0009-lane-tick-records.md#amendment-2026-11-06-the-settlement-sweep-counts-its-unmatched-statements),
[2026-11-07 amendment](adr/0009-lane-tick-records.md#amendment-2026-11-07-refund-and-zero-totals-get-their-own-code)),
checked in this order (`unmatchedStatementCode`,
`packages/domain/src/card-settlement-unmatched.ts`):

| Code                             | The statement                                                                                        |
| -------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `statement_total_refund_or_zero` | has an exact total of zero or below (a refund, or nothing to pay); refund allocation is not modelled |
| `statement_not_comparable`       | has no exact total with a valid unit, no valid due date or no period; nothing is compared            |
| `no_debit_in_window`             | the bank read within three days of its due date returned no row                                      |
| `no_equal_amount_debit`          | the bank read returned rows, and none has an exact amount equal to the statement total               |

Every code is present, zero included. The sweep decides the code from the
rows it has already read and compared, so no query is added and the
candidates, digests and other counts are what they were. The map reaches the
log line, the tick row and `laneTicks` in `/status` and `/internal/health`;
only these four codes and their integer counts are kept, never an amount,
date, key or provider text.

Limits:

- **The shape is not named.** A statement settled by two debits and a
  partially paid one are both `no_equal_amount_debit`; a statement paid
  outside the three days, or from a bank without an adapter, is
  `no_debit_in_window` when no other debit falls in its window and
  `no_equal_amount_debit` when one does. Telling them apart would mean
  summing the window's debits, which the sweep does not do.
- **Per tick, not per store.** A pass that reaches the last statement
  starts again from the first only once something it reads moves (see
  [Cost](#cost)), so a statement is counted again on every such pass, and a
  tick the pass gate skips counts nothing; a tick that stops at 500 written
  candidates leaves the rest of its page uncounted until the next tick.
- **The bank read stops at 1,000 rows.** A statement whose window holds more
  counts as `no_equal_amount_debit` when none of those rows matches.
- A statement with a candidate is not counted here, even when its window holds
  several equal debits (each is its own candidate).

### Statements without a candidate

The `カード照合` page lists, under the candidates, every current statement
total that no candidate cites (`照合候補のない請求`), each with its closed
reason; an agent reads the same page with `kogane.card-settlements.unmatched`
([agent API](agent-api.md#card-statements-without-a-candidate)). Both call
`reviewUnmatchedCardStatements`
(`packages/application/src/query/card-statements-unmatched.ts`) and nothing
else. The route is `GET /api/v2/reconciliation/card-statements-unmatched`
(operator-only, like the candidate list; `offset` only); the agent tool needs
`records.read` over the whole store. Both read only, and both exist only where
the settlement views do (otherwise `404`, and `unknown_tool` over MCP).

A statement is listed when no candidate cites its observation and parse run
(found through the candidates' `statement_key` index) and no `proposed`,
`accepted` or `rejected` candidate of its statement key states its total and
due date on its own capture and is current on its debit
([ADR 0138](adr/0138-recapture-keeps-settlement-current.md)): such a candidate
already stands for the re-capture, and the sweep writes none for it, even after
a newer statement of another key of the card account. Its `code` is the one
the sweep counts it under (table above), decided the same way from the
sweep's own window read (`CARD_SETTLEMENT_BANK_DEBITS_SQL`, at most 1,000
rows, each due date read once per page), or
`equal_amount_debit_awaiting_sweep` when the window holds a debit the sweep's
matcher pairs with it, so its candidate appears on the sweep's next pass.
`debitsInWindow` is the number of rows the read returned (null when none was
made). Amounts and dates are the provider's. The total is always a quantity
([ADR 0074, amendment 2026-11-19](adr/0074-card-statement-allocation-planner.md#amendment-2026-11-19-a-statement-total-that-is-not-exact-keeps-its-reason)):
one that is not exact keeps its decimal-v1 status with the reason
`stored:<status>` (`missing`, `unparsed`, `conflict`), or `missing` with
`decimal_not_projected` when no decimal-v1 value was recorded, the reasons the
card purchase read and each card's debit account give the same view's total (one
helper, `statementTotal` in
`packages/application/src/query/card-statement-total.ts`); it is never null or
zero (INV05), and the page shows it as unknown with that reason. Such a
statement is still `statement_not_comparable`. An `exact` status without both
decimal-v1 columns, or a status outside decimal-v1, which CORE 0024's CHECK
never stores, fails the read (`card_statements_unmatched_row_invalid`). A due
date (`paymentDate`) that is null carries `paymentDateReason`, the same as each
card's debit account gives it: `payment_date_absent` or `payment_date_invalid`
([ADR 0114, amendment 2026-11-21](adr/0114-card-debit-account-answer.md#amendment-2026-11-21-a-null-due-or-debit-date-carries-its-reason)).
Such a statement is `statement_not_comparable`, with no window read.

For `no_equal_amount_debit` only, `planner` is the ADR 0074 planner's answer
([amendment 2026-11-07](adr/0074-card-statement-allocation-planner.md#amendment-2026-11-07-a-read-only-caller-on-the-review-page))
under the owner's display policy `card-statement-unmatched-display-v1` (the
window of three days either side of the due date, at most three debits;
owner, 2026-11-07 03:58 UTC):

- `proposed` with one `multiple-debits` allocation: whole debits whose exact
  sum is the total (shown as `複数の出金の合計が一致`);
- `needs_review` (`candidate_not_unique`, and
  `debit_in_other_statement_allocation` or `excluded_debit_competes`): every
  combination counted, at most the first 50 listed, none chosen. Each answer
  carries `allocationCount` and `allocationsTruncated`; above a truncated list
  the page says
  `一致する組み合わせ N件のうち、出金の件数が少ない順に先頭の50件を表示しています。`
  ([amendment 2026-11-07, a bounded list](adr/0074-card-statement-allocation-planner.md#amendment-2026-11-07-a-bounded-list-of-allocations));
- `unsupported` (`no_exact_allocation`, joined by
  `in_window_debits_below_total` and/or `debit_above_total` when they apply):
  no remainder is computed, and the page says it does not judge whether that
  is a partial payment or an overpayment;
- `refused` with the planner's statement code, or `run_refused` with
  `input_bound_exceeded` for a group past 16 statements or 32 debits, or whose
  window read reached its bound.

Statements of one page whose windows share a day are planned in one run, so
a debit two of them could use is contested. Every item is
`acceptable: false` and the page offers no action: the acceptance writer
claims one debit (`manifest.acceptance` is `single-debit-candidates-only`).

Limits:

- A run sees only the page's statements without a candidate. A statement that
  has a candidate, or sits on another page, does not contest a debit here.
- `equal_amount_debit_awaiting_sweep` repeats the sweep's matcher; the
  statement stays listed with that code until the sweep's cursor reaches it
  (normally within one pass of five-minute ticks).
- The page is by statement id, 50 per page, and the grant's `maxRows` bounds how
  deep a caller pages (`budget_exceeded`). A page never offers a next page past
  it: `nextPage` is `offered`, `none` (no statement follows) or
  `budget_exceeded` (statements follow, but `nextOffset + 50` would exceed
  `maxRows`, so `nextOffset` is null), and the page says so under its pager
  rather than showing the end of the list. With the reader grant's `maxRows` of
  1000 the last page read starts at offset 950. `offset` counts the statements
  without a candidate when each page is read: a statement that gains a candidate
  leaves the list and the later ones move back one place, so paging on can pass
  over one of them until the list is read again from the start. A later page
  read again after statements left the list can be empty: the page then says
  that this page lists no statement and keeps its pager, and says
  `照合候補のない請求はありません。` only for an empty first page.
- A debit without a resolved account has no alias class, so the planner
  excludes it (`identity_not_admitted`).
- A window row the sweep never compares (no exact amount, or a debit date
  that is not a civil date) still goes to the planner, which excludes it under
  its own code; a dateless one competes, so a statement it could pay is not
  `proposed` beside it.

The `カード照合` page shows the source facts, evidence links, candidate
rationale, current readiness blockers and decision history. An authenticated
human operator can plan an acceptance or rejection; the confirmation page then
simulates, approves and commits the pinned plan. An MCP client does the same
through the `kogane.command.*` tools with the page's authority
([ADR 0084](adr/0084-mcp-operator-authority-without-delegation.md)).

The page lists statements, not candidates
(`GET /api/v2/reconciliation/card-settlements/statements`, through
`readCardSettlementStatementsForGrant` over `queryCardSettlementStatements`;
agents read the same page with `kogane.card-settlements.statements`,
[agent reads](#agent-reads)). The sweep proposes a new candidate whenever a fact
in its digest changes (a recapture of the statement or the debit, a re-parse, an
ownership record), except where an earlier candidate already stands for the pair
(ADR 0138): the same statement and bank keys and policy, the same facts but for
the two observation refs, `proposed`, `accepted` or `rejected`, and its own
statement and debit rows still published, of the same parser releases as the
swept rows and stating the same facts. The swept rows are the newest captures of
their keys, so that candidate is exactly as current as a new one on them would
be. The sweep then writes nothing and logs the pair as `unchanged`; an accepted
candidate stands before a proposed one, and a proposed one before a rejected
one. Statements captured before ADR 0138 kept one candidate per capture; those
whose facts equal the newest ones are current again, so a statement can have
several ready candidates, and accepting one reserves the month for the rest.
Migration 0123 deleted the undecided ones another candidate of the same pair
stands for (a newer undecided one, or an equal accepted or rejected one),
keeping every decided or cited candidate and every debit-account reading its
evidence named
([ADR 0138, amendment 2026-12-11](adr/0138-recapture-keeps-settlement-current.md#amendment-2026-12-11-the-owner-retires-the-duplicates)),
so most pairs have one candidate again. A
statement is a candidate's stored `statement_key` (source, producer, acquisition
namespace, card account and period, as `card_statement_facts` keys it), so the
importer-era and collector-era captures of one month are separate statements.
Statements are ordered by their newest candidate, ten to a page. Each judges its
five newest candidates and any accepted one, however old, and leads with:

1. its accepted candidate, if any (an acceptance reserves the statement);
2. otherwise the newest proposed candidate with no acceptance blocker, among
   its five newest and the older ones the search below judges;
3. otherwise the newest candidate.

When none of the five newest is accepted or ready and the statement has older
candidates, the list searches those for rule 2
([ADR 0090](adr/0090-ready-lead-beyond-newest-candidates.md)): newest first,
50 a pass, it judges the older ones no decision names whose facts claim the
same established owner and both accounts (`cardSettlementEligible` requires
each of those, so a candidate without them is never ready), and stops at the
first ready one, once a pass is short, or after 200 of them (four passes). A
ready one found leads, ahead of the five newest; none found leaves the newest
leading, as rule 3 says.

Each group says how far the lead was looked for (`leadSearch`):
`not_searched`, `found`, `none_ready` (every older candidate that could be
ready was judged) or `truncated` (the search stopped after 200, so a ready
candidate older than those is not ruled out; a statement with exactly 200 is
`truncated` too, since the last full pass does not read whether more follow).
The coverage carries the limit (`olderCandidatesSearched: 200`). For
`truncated` the page says, under the lead, that it checked up to 200 of the
older candidates that could be ready, that older ones were not checked so a
ready one is not ruled out, and that opening `この請求のほかの候補` and
`この請求の候補をすべて表示` shows every one; it never reads as "nothing to
decide". The passes are separate reads that page by key, not one snapshot:
the first continues after the oldest of the statement's five newest, and each
later one after the last candidate the previous pass judged, in the list's
`created_at DESC, id DESC` order. A decision recorded between two passes on a
candidate an earlier pass judged therefore moves no later candidate past the
next pass, and a new candidate with the newest creation time sorts before
every cursor and is not judged in that load. A decision recorded between two
passes on a candidate not yet judged takes it out of the search, as it would
have been on a later load.

The other judged candidates follow, newest first, collapsed under the lead
(`この請求のほかの候補（N 件）`, N the statement's other candidates).
`candidateCount` counts every candidate of the statement; when it exceeds the
judged ones, `この請求の候補をすべて表示` reads the statement's whole list, 50 a
page, newest first
(`GET /api/v2/reconciliation/card-settlements?statementKey=…`). Several
statements' lists can be open at once, so each list's pager, its spoken count
and its loading state name the statement by its place in the statement list and
its card, account and month (`請求 N 件目（カード · 口座 · 請求月）`): the place
tells apart two statements that share card, account and month. The place is the
one the statement list's own count uses (`請求 N–M 件目`), so it follows the
list's order by newest candidate and can change when the list is read again.
Nothing is deleted or hidden for good: candidates and decisions stay append-only
and every candidate keeps its own history and actions. Every candidate's head
shows its billing month and when it was created (`候補の作成`), and its region
is named by the heading, the month and that time, so the candidates of one
statement are told apart by ear as well as by eye. The flat list (`?offset=`)
and one review (`?proposalId=`) are unchanged.

A limit: the pages are offsets into that order, taken when each page is
read. A new candidate moves its statement to the head of the list and the
statements that were before it down one place, so a reader paging on can see
the last statement of the previous page again, and does not meet the moved
one later (it is now on the first page). The flat list only gains rows at its
head, so paging on repeats a row and never passes over one.

Acceptance also requires explicit ownership evidence: the card account's
`liable_party` and bank account's `beneficial_owner` must identify the same
party through current accepted decisions. A login, matching account labels,
amounts or dates do not establish ownership.

A claim is current while no later decision (`accepted`, `rejected` or
`released`, in insertion order) names the same owner through either alias of
the account (`<account>` or `account:<account>`). A proposal recorded after it
changes nothing: it neither retires an accepted owner nor lifts the veto of a
dated claim
([ADR 0017's amendment](adr/0017-card-purchase-review-commands.md#amendment-2026-11-06-a-later-proposal-never-replaces-a-relation-decision)).
Every reader applies this through the keyed ownership CTEs
(`packages/read-model/src/card-settlement-ownership.ts`). The migration 0044
view `card_settlement_fact_ownership` (and `card_settlement_readiness` over it)
keeps the older rule, under which any later row retires a claim; no reader
queries either view, and they agree with the CTEs on every store where no
proposal follows a decision of the same owner.

From a proposed candidate, `口座の保有者と根拠を確認` opens an operator-only
review of both current account mappings and recorded ownership claims. Each
side starts without a selected owner. The operator supplies a stable identifier
(or explicitly selects a previously recorded one), confirms the source evidence
and account mapping, and explains the decision. The same identifier names the
same party; the identifier alone is not proof, and no party is derived from the
login. The UI adds the internal `party:` prefix; there is no new party registry.

For a sole personal account, the operator may instead select **本人申告
（名義未確認）** and explicitly declare the selected role. A bank declaration
states personal beneficial ownership; a card declaration separately states
personal payment liability. Neither follows from the other or from login.
Joint, third-party, corporate and family-card liability are excluded. This
assertion is not provider-name verification or KYC. The assertion date is not
the beginning of ownership and does not prove a historical ownership period.
The command adds a closed, versioned `ownership-declaration:sole-personal-v1`
evidence reference; simulation and immutable claim history retain and display
that provenance. Ordinary reviewed-evidence decisions remain available and
are not automatically labelled provider-verified.

The self-declared fallback requires a current mapping that is individually
scoped (`identified` or `provider-local`) with the role `card-statement` or
`deposit`. Both are read from the source account's current mapping revision,
not from the account entity, which keeps the role and status of the first
identity run that wrote it: the role is the one the revision's rule plan
recorded (`account_mapping_roles`, migration 0117); for a manual revision it
is the newest role recorded for a rule revision of the same reference onto
the same entity; otherwise (a rule revision written before that table and
not yet seen by a run of its version, or a manual revision onto an entity no
rule revision of the reference reached) it is the role of the entity it maps
onto
([ADR 0012 amendment 2026-12-01](adr/0012-mizuho-identity-policy-v2.md#amendment-2026-12-01-a-rule-revision-records-its-role-and-the-ownership-declaration-reads-the-current-mapping)).
So an account a later policy reclassified, such as the SMBC AUD deposit
([ADR 0118](adr/0118-smbc-aud-deposit-identity.md)), is admitted once its
current revision has its role. A MyJCB
connection root is a `card-statement-aggregate`, not an individual card. The
same root can have separate identities under legacy and current producers;
those counts are not physical card counts. Self-declaration cannot resolve or
merge these identities, and the operator must identify the account scope first.

**所有者の既定** (owner default,
[ADR 0082](adr/0082-owner-default-ownership.md); the owner's decision of
2026-11-07, 03:59 UTC, that an account with no recorded owner is theirs) is the
same review with the closed marker
`ownership-declaration:owner-default-v1:<role>:<date>` and the fixed party
`party:owner`, so a card account and its debit account defaulted separately name
the same owner. It has the same refusals as the self-declaration below, except
that a `liable_party` default also admits a MyJCB connection root
(`card-statement-aggregate`, status `aggregate`); an unresolved placeholder is
never admitted. The ownership review answers `ownerDefaultBlockers` per side. It
is a recorded decision per account, planned and committed like any other claim,
by the operator or by an MCP client
([ADR 0084](adr/0084-mcp-operator-authority-without-delegation.md)); nothing is
defaulted at read time. The confirmation page shows its provenance and approves
it. The card-ownership page plans it as the basis 所有者の既定 (ADR 0082,
amendment of 2026-11-18): no name is typed, the plan names `party:owner` with
the marker dated on the day it is planned (Asia/Tokyo), it needs the side's
confirmation checkbox and a reason, and it is disabled while
`ownerDefaultBlockers` is non-empty, listing each blocker's reason; the command
refuses the same plan (`needs_scope_resolution`). It is only ever accepted
there; a default is withdrawn by an explicit review. The page posts the same
`relation.accept` payload an MCP client sends to `kogane.command.plan`. The
command checks the marker's date only as a calendar date, not against the plan
or commit day: a plan committed on a later day keeps the plan's date, and an MCP
client's date is not checked.

The self-declared fallback also refuses any recorded ownership-role history for
the same resolved account, including rejected or dated claims and the other
role. It also refuses recorded `contradicts` relations touching the account,
source-account reference or review evidence. The read response exposes these as
separate `selfDeclarationBlockers`, together with the side's own blockers (a
decided candidate, a changed source, an unresolved account, an unresolved or
changed mapping); explicit evidence review is still available. The
card-ownership page disables 本人申告 while `selfDeclarationBlockers` is
non-empty and lists each code once with its reason in Japanese, so an
unconfirmed scope does not hide a recorded claim; the scope reason names the
individual card statement or deposit account the self-declaration needs, not the
owner default's wider scope. The command refuses a self-declaration blocked by
an unadmitted scope (such as a MyJCB connection root), a recorded claim or a
contradiction with `needs_scope_resolution`, the same answer on the page's path
and over MCP, and writes no plan. These checks do not infer relationships
through account aliases or provider text, nor detect an unrecorded conflict.
Commit repeats the exact checks atomically. Corrections append through explicit
review rather than overwriting the declaration.

The existing `relation.accept` / `relation.reject` lifecycle then plans,
simulates, obtains verified human approval and commits the decision. The
candidate marker, observation, parse revision and current account mapping are
mandatory evidence. The plan pins the candidate revision, mapping revision and
the count of all ownership claims for that account and role, so a competing
party claim also invalidates the plan. Commit checks these and both source facts
atomically. Missing, ambiguous or changed mappings require a fresh candidate;
the review does not silently repair them.

This review only records timeless ownership relations. Period-specific or
joint ownership is not inferred. A correction appends a rejection or a new
explicit claim and retains prior evidence. Saving ownership does **not** accept
a settlement: the next scheduled reconciliation pass (normally every five
minutes) creates a fresh immutable candidate with the new evidence. Refreshing
the page only reads that state. The resulting settlement candidate is approved
separately, by the operator on the confirmation page or by an MCP client.
A rule, a heuristic or the HTTP agent route never approves it.

Over MCP the same decisions go through the change lifecycle's own tools
(Phase 2 unit 2g.2, [ADR 0081](adr/0081-ui-parity-through-mcp.md)). There is no
settlement-specific tool or catalogue entry: `card-settlement.accept`,
`card-settlement.withdraw` and `card-settlement.reject`, and the ownership
review's `relation.accept` and `relation.reject`, are planned with
`kogane.command.plan` and read back with `kogane.command.simulate`. They are
decided with `kogane.command.approve` and `kogane.command.commit`, each R2:
prepared, then confirmed with the prepared digest within ten minutes
([agent API](agent-api.md#change-lifecycle-decisions)). The page posts the same
operations to `/api/command/v1/*`. Both adapters forward to the Processor's one
command route, which runs the `packages/application` plan, simulate, approve
and commit services and the same writers, so the receipts and the refusal
codes agree. A preparation writes no approval and no decision. The receipt
names the MCP client (`mcp-client:<sub>`), never the operator, and the audit
record is on path `mcp` (ADR 0084). Reading the ownership review
first is `kogane.card-settlements.ownership` ([agent reads](#agent-reads)).

The commit rechecks the source publication/currentness, ownership, allocation
availability, claim availability and expected candidate revision in the same
database batch that reserves the receipt. Resolved card account and statement
month also guard against duplicates and older statements when a provider
changes card ordinals. If any condition fails, it consumes no approval and
writes no partial receipt or decision. A resend returns the existing receipt.

Since ADR 0054 G1b the acceptance and the withdrawal write the rows of the
[common consumption guard](economic-events.md#common-consumption-guard-migration-0070)
(migration 0070) in the same batch:

- **Identity first.** An acceptance is planned only for a debit whose identity a
  human-adopted writer may consume (`humanAdoptedRowIdentity`): the bank row
  must carry an id the parser records as provider-issued
  (`_kogane.identityOrigin: provider-id`) under a provider identity function the
  transaction-family registry declares. SMBC debits qualify (`id`, from the
  provider's `meisaiId`); SBI Shinsei debits qualify when parser 0.1.3 or later
  stored them (`txnReferenceNo`, alias class
  `["sbi-shinsei-bank",[<txnReferenceNo>],<resolved account>,"sbi-shinsei-txn-reference-no-v1"]`).
  An SBI Shinsei debit a 0.1.2 run stored records no origin, so its acceptance
  is refused with `unsupported_semantics` and the closed code
  `identity_origin_unrecorded`, and stays refused; once the repair lane has
  re-parsed a capture under 0.1.3, its 0.1.3 rows are admissible instead.
  Fingerprint, digest and unrecorded ids are refused the same way, with their
  own codes. Nothing is adopted automatically.
- **The claim.** The acceptance writes, after its legs and allocation, an
  `economic_claims` row in book `cash-movement` for the debit: the candidate's
  `bank_key` (the 5-tuple, re-derived by the 0070 trigger from the cited
  observation and parse run) and its alias class
  `["smbc-bank",[<provider id>],<resolved account>,"smbc-meisai-id-v1"]`; then
  the accepted decision row, the event revision's seal (two legs, one claim,
  the current identity epoch, no identity pin) and the commit row
  (`card-settlement.accept`, the operation, the principal and the receipt's
  payload digest). The claim is held while the event revision is live; another
  writer's claim on the same key (`economic_claim_held`) or alias class
  (`alias_conflict`) refuses the batch, in either order.
- **The withdrawal** seals its `unknown` revision (no legs, no claims) and logs
  a commit row that supersedes the accepted revision and releases its claim,
  and still writes `card_settlement_allocation_withdrawals` as before. A
  release whose key another live holder also holds is refused
  (`economic_claim_conflict_unresolved`): a double holder is never washed. The
  withdrawal plan already refuses it (`needs_scope_resolution` with that code),
  reading the key half of `claim_available` by the candidate's id; a plan made
  before the second holder appeared is refused by the commit row
  (`commit_failed` with that code).
- The plan pins the event's head, `economic-event:<event id>` (0 before an
  acceptance, the accepted revision before a withdrawal), beside
  `card-settlement:<id>`.
- A refusal is answered with the closed code as the second ref: at plan time
  `stale_context` with `economic_claim_held` or `alias_conflict` when
  `claim_available` is 0, and at commit time the trigger's code when a batch
  is refused (`stale_context` for the conflicts, `commit_failed` otherwise).

The event revision's evidence is the statement and bank rows as `SourceFactRef`
objects (`{kind, id, revision}`); the decisions keep citing their ids. The cash
leg's subject stays the bare account id the 0044 readers tolerate.

Writer `card-statement-settlement-v2:economic-guard-v1` also records one typed
`posting` time for future SBI Shinsei acceptances whose cited, admitted
`sbi-shinsei-top-balances-and-activity` row establishes that provider date. The
time keeps `local-date`, `Asia/Tokyo` and `provider`, is included in the seal
content digest and child count, and is written before the seal in the same
guarded batch. SMBC gains no inferred time; withdrawal revisions have zero
times. Since reconstruction adapter `reconstruction-adapter-b-v2` the reader
accepts both v1 and v2 seals and pins its changed interpretation in the result
identity. Old sealed correct matches stay unchanged; the existing correction
flow cannot restate the same match just to add a posting time
([ADR 0058 amendment](adr/0058-knowledge-selector-and-reconstruction-adapter.md#amendment-2026-11-12-sbi-shinsei-settlement-posting-dates)).

An accepted decision can be withdrawn through a new approved plan. Withdrawal
retracts the interpretation, never the bank movement or original evidence.
Rejected and withdrawn candidates remain in history; a different correspondence
is reviewed as a different candidate. Historical citations keep resolving.

### Agent reads

An agent holding `records.read` on a whole-store grant reads the same three
answers as the pages, over MCP or the agent HTTP route
([agent API](agent-api.md)): `kogane.card-settlements.read` (`{}` or
`{"offset": n}` for a page, `{"statementKey": key}` with an optional `offset`
for one statement's candidates, `{"proposalId": id}` alone for one review,
`{"relatedTo": id}` with an optional `offset` for the candidates a review
competes with, [correcting a match](#correcting-a-match)) is
`GET /api/v2/reconciliation/card-settlements` with the same parameters,
`kogane.card-settlements.statements` (`{}` or `{"offset": n}`) is its
`/statements` read, the list grouped by statement, and
`kogane.card-settlements.ownership` (`{"proposalId": id}`) is its `/ownership`
read. The route and the three tools are adapters over the same three functions,
`readCardSettlementsForGrant`, `readCardSettlementStatementsForGrant` and
`readCardOwnershipForGrant`
(`packages/application/src/query/card-settlements-read.ts`), so the request
rules, the refusals and their codes are the service's on every path
([ADR 0081](adr/0081-ui-parity-through-mcp.md) point 2). The route turns its
query string into the tool's arguments (a plain decimal `offset` becomes a
number, any other `offset` text stays text, a repeated key becomes a list) and
reads under the browser's reader grant; a tool reads under the caller's grant.
The tools answer exactly the route's body and write only the R0 audit record of
the call. They exist exactly while the route does: where its views are absent
they are not listed, the HTTP path is `404` and the MCP name `unknown_tool`.
They are refused `unauthorized` without `records.read` and `evidence_restricted`
on a narrowed source or account scope, before the request is validated: a review
joins a card account to a bank account, so a narrowed grant could see an account
outside it. A list read deeper than the grant's `maxRows` (`offset + 50` above
it, for a page, a statement's or a review's competitors; `offset + 10` above it
for the grouped list, whose `offset` counts statements, ten to a page) is
`413 budget_exceeded` (`budget:maxRows=<n>`), before the anchor of a `relatedTo`
read is looked up. The page's reader grant and every MCP client's grant
([ADR 0084](adr/0084-mcp-operator-authority-without-delegation.md)) hold the
same `maxRows`, 1000 (`GRANT_LIMITS.maxRows`), so the route and the tools page
equally deep: offset 950 is the last page either reads, and 990 the last grouped
page (statements 991 to 1,000). By the same rule, an answer never offers a page
its grant is refused: each page carries `nextPage`, `offered` (`nextOffset`
names the next page), `none` (nothing follows, or one review was read by
`proposalId`) or `budget_exceeded` (rows follow, but `nextOffset + 50`, `+ 10`
on the grouped list, would exceed `maxRows`, so `nextOffset` is null rather than
a page the caller cannot read). Under the published budget the page at offset
950 (990 grouped) is the last one offered and ends with `budget_exceeded` when
rows follow it. The rule is one function (`withinBudget` and `pageBeyondBudget`
in `packages/application/src/query/page-budget.ts`) for the refusal and the
offer, and the codes are a closed list (`CARD_SETTLEMENT_NEXT_PAGE` in
`packages/domain/src/card-settlement-review.ts`). Until 2026-11-08 `nextOffset`
did not look at the budget, so the page after offset 950 (990 grouped) was named
and then refused. A malformed request (an `offset` that is not an integer from 0
to 1,000,000, a key outside the four, or on the grouped list any key but
`offset`, an empty or repeated value), or more than one of `proposalId`,
`statementKey` and `relatedTo`, is `400 invalid_query` (`financial-error-v1`,
`refs: ["request"]`, or `["proposalId"]` on `/ownership`); a `proposalId` or
`relatedTo` that names no candidate is `404 not_found`, and a `statementKey`
with no candidate is an empty page. None of these refusals reads a store row;
the only statement before them is the `sqlite_master` check every path runs.

Until 2026-11-07 the route parsed its own query and called the queries directly.
It answered a malformed `offset` with `400 invalid_offset` and its other
malformed requests with `400 invalid_query` as `{error, requestId}`, and it read
any `offset` up to 1,000,000, so it served pages past offset 950 that the tools
refused. Now both are the service's answers above. The page itself does not read
the flat list: it reads statements (below), and pages a statement's candidates
and a review's competitors 50 at a time (36 candidates per statement on average
on the scaled store of [Cost](#cost)). A statement or a competitor list of more
than 1,000 candidates would be readable only to offset 950; its pager then stops
there and says, under the pager, that candidates follow which the page cannot
read (`nextPage: "budget_exceeded"`), never that the list ends. The grouped list
(`/statements`) kept these rules of its own (`offset` only, `400 invalid_offset`
for a malformed one and `400 invalid_query` as `{error, requestId}` for any
other key, any `offset` up to 1,000,000 read) until it got its MCP read, also on
2026-11-07; it now gives the service's answers above, so more than 1,000
statements would be readable only to offset 990, with the same note under its
pager. Deciding a review or recording ownership stays a plan through the change
lifecycle, graded there; on MCP any client the MCP Access application admits
plans and decides as itself
([ADR 0063](adr/0063-delegated-ai-operation-path.md),
[ADR 0084](adr/0084-mcp-operator-authority-without-delegation.md)). This is the
read half of the owner's UI-parity decision of 2026-11-07
([ADR 0081](adr/0081-ui-parity-through-mcp.md)).

### Correcting a match

Each candidate has its own page, `/reconciliation/<proposalId>`: its review
(open, with the actions its status allows and its decision history) and, under
`同じ請求・出金の他の候補`, the candidates it competes with. Those are the other
candidates that share its `statement_key`, its `bank_key`, or its statement's
(source, resolved account, period) in the facts: the three terms by which an
accepted review makes every other one `allocation_already_used`. Every status
is listed, newest first, 50 to a page, each with its statement and debit
facts, its status, the blockers of a proposed one, and a link to its own page.
The list decides nothing and offers no action.

A wrong acceptance is corrected in two approved plans through the lifecycle
above: the accepted candidate's withdrawal on its page, then the right
candidate's acceptance on its own page, which its competitor list links. Each
is a new decision; the withdrawn acceptance, its receipt and the evidence stay
in history. Until the withdrawal commits, the right candidate shows
`allocation_already_used` and its acceptance cannot be planned.

The pages read
`GET /api/v2/reconciliation/card-settlements?relatedTo=<proposalId>`
(operator-only like the list, with an optional `offset` within the reader
grant's budget; not combined with `proposalId` or `statementKey`, nor on the
`/ownership` or `/statements` routes; `404` when the candidate does not exist),
which returns the list's DTO, debit-account evidence and history included
(`queryRelatedCardSettlements`). Agents read the same answer through
`kogane.card-settlements.read` with `{"relatedTo": id}`
([agent reads](#agent-reads)); the HTTP route and the tool call the same
service. The `カード照合` list links each candidate to its page; the purchase
chain's 引落 step links to the statement's settlement review, the confirmation
screen and the ownership review back to the candidate's page.

Limits:

- A candidate that shares only the debit's alias class (the same provider row
  under another producer or namespace, so another `bank_key`) is not listed;
  the commit's claim guard still refuses its acceptance. Since migration 0125
  only the newest capture of a provider row is current, so such a candidate is
  also `bank_debit_changed` unless its copy is the newest.
- The list shows no `claim_available`, as on the `カード照合` list, so a
  competitor shown without a blocker can still be refused at plan time.

## Financial meaning and limits

Acceptance allocates the observed payment to a statement. It adds no new cash
movement and no new purchase expense: the bank debit is already in the source
evidence. Statement payment totals do not prove principal, fees or the unpaid
balance, so an obligation principal or exact liability reduction is not
invented. The screen keeps fee breakdown and net-asset impact unknown.

Card purchases now exist separately, recognised from the usage rows themselves
by the [card purchase recognition](economic-events.md#card-purchase-recognition)
lane (`PURCHASE_RECOGNITION_ENABLED`, on in production since 2026-09-24): each
is a `purchase` or `refund` event with one `purchase-recognition` leg and no
cash leg. Settlement still adds none. Its event carries the cash movement and
an unresolved obligation change, never a `purchase-recognition` leg, so a card
charge is counted once as a purchase and its payment once as cash. No purchase
is allocated to a statement: statement totals are not decomposed into
purchases.

A successful source collector, parser or candidate scan is not proof of complete
card history. Missing ownership, unavailable exact dates, unsupported bank
adapters and stale evidence remain visible limitations. This milestone does not
complete the broader [economic-event roadmap](roadmap.md).

## Purchase explanation chain

The operator-only `カード利用` page (`/purchases`, capability
`cardPurchaseRecognition`, `GET /api/v2/card-purchases`) reads the chain from a
recognised card purchase: 利用 → 請求 → 引落. An agent with a whole-store
`records.read` grant reads the same chain through `kogane.purchases.explain`
([agent API](agent-api.md#card-purchase-explanation)).

- A posted purchase joins the provider statement of the same resolved account,
  source and statement period (`YYYY-MM`): `card_statement_facts` whose
  `card_settlement_fact_ownership(kind='balance')` account is the purchase's
  account, the newest capture first. Both sides mean the payment month: the
  statement's period comes from its payment date, and a MyJCB purchase's from
  its ledger label: the payment month a confirmed page names, which the
  collector records as the period
  ([observations](observations.md#myjcb-statements-keep-their-identity-when-their-position-moves-collector-no-parser-release)),
  or, for captures stored before that, a relative `detailMonth-0` or
  `detailMonth-1` resolved from the capture time of the ledger artifact (rule
  `relative-statement-period-v1`,
  [observations](observations.md#relative-period-labels-are-resolved-from-the-capture-time)),
  so a MyJCB purchase joins the statement the same capture's page names. A card
  ordinal that changed under one account still joins; a statement whose account
  is not resolved joins nothing. A pending authorisation
  [linked to its posted row](economic-events.md#pending-to-posted-links) is one
  event carrying the posted row's facts, so it joins the posted row's statement
  exactly as the posted event did; a withdrawn link restores the posted event,
  which joins it again.
- The statement's settlement review is found by the (source, account, period)
  key an acceptance reserves: an accepted review first, then one still
  proposed, then a withdrawn and a rejected one, newest first within each, so
  a settlement withdrawn and later accepted again under a new candidate shows
  the new acceptance. While it is accepted, the page shows its
  `card_settlement` event, its `settlement` allocation and the bank debit its
  facts cite; a proposed, rejected or withdrawn review is named without a debit.
  The step links to that review's own page
  ([correcting a match](#correcting-a-match)); with no review, to the
  `カード照合` list.
- A statement that cannot be shown is a reason, never a zero: `not_posted` for a
  pending row, `statement_not_collected`, or `period_unrecognized` when the
  provider period is in no recognised shape. A MyJCB confirmed capture stored
  under `detailMonth-2` or later, which the rule does not place, is not current
  at all, so it is never recognised.

No allocation links a purchase to a statement, and none is written: a statement
total is not decomposable into purchases. The provider total is shown beside the
purchase figures, which keep captured, authorized, refunds and unresolved events
apart, and no difference between them is computed. Accepting a settlement
changes none of the purchase figures (引落は購入費用に加算しません). An empty
list does not prove there were no purchases: installment, revolving and bonus
rows and rows the recognition writer has not reached are counted as
unrecognised instead.

### Reviewing a pending-to-posted link

A pending row and the posted row that replaced it stay two recognised events
until an operator decides otherwise. Amount and date closeness never merge
anything by itself. When a stage-B reconciliation proposal names one of a
purchase's rows, the explanation lists the proposal after the 利用 → 請求 → 引落
chain. At most ten are listed for each row of the purchase, newest first; among
proposals written together, the pair with most in common comes first. The list
page shows each open candidate on the page once, between the coverage note and
利用の一覧.

Each candidate shows:

- both rows as the provider displayed them: usage date, the row's own signed
  amount, the state and revision of the event that holds the row, and a link to
  the record and its original;
- whether the provider itself linked the two rows;
- the rationale codes, the conditions that would make the rows two different
  purchases, and any blocker.

Only the actions the server offers appear. Each needs a written reason, and
each appears only where `commands` is advertised:

| Button               | Command           | Offered on                                                        |
| -------------------- | ----------------- | ----------------------------------------------------------------- |
| 同一の利用として統合 | `relation.accept` | an open candidate with no blocker                                 |
| 別の利用として扱う   | `relation.reject` | an open candidate                                                 |
| 統合を取り消す       | `relation.reject` | an accepted link; withdrawing it splits the merged purchase again |

The payload is the candidate's own `relation` plus the reason. The page builds
no relation end and no evidence ref. The confirmation screen opens only when the
plan does the chosen action (the proposal target's next status in the plan:
`accepted`, `rejected` or `withdrawn`) and pins these at exactly the revisions
shown:

- `proposal:<id>`;
- the `pending_to_posted` relation triple;
- `card-purchase:<event id>` for each side a live event holds, whatever the
  action (a merged link is one event, so one pin).

A withdrawal of a merged link also pins the posted event the merge absorbed at
revision 0. The page leaves that pin to the server and never reads the absorbed
event.

The confirmation screen reads back every purchase the plan pins at a live
revision and takes the candidate from the one that lists it: each side lists at
most ten candidates per row, so a busy month may list it on one side only. It
shows each pin beside the candidate's value. The action it
names is the one the server's simulation states, never inferred from the
candidate. It names the `review:card-purchase-link` invalidation and describes
the effect in words:

- A merge keeps the pending-origin event and absorbs the posted one, which
  takes that event from `authorized` (or `unknown`, once its row left the
  provider's display) to `captured`. An authorized pending row's amount leaves
  the authorized figure, since that purchase is now captured.
- A split of a merged link restores the posted event as captured and returns
  the pending-origin event to its pending row as `unknown`
  (`conflicting_evidence`), outside every figure. A withdrawal of a link that
  was never merged touches no event.
- A reject leaves both records as they are.

None of these adds or removes an amount, and the captured figure stays the same.
Approval is refused while any of these is missing or changed: a pin, the offered
action, or the candidate itself. The route is operator-only. An agent reads the
same candidates through the agent API's `kogane.purchases.explain`
([agent API](agent-api.md#card-purchase-explanation)) with every fact and
blocker but without `actions` or `relation`, so it can report a candidate but
not review it through that read; the review is this page's.

## Cost

D1 never runs `ANALYZE`, so its planner has no table statistics. Measured on
that basis (every CORE migration, no `sqlite_stat*` table) on `bun:sqlite`
and on workerd's SQLite through Miniflare, over the synthetic store of
`packages/read-model/test/card-usage-scale-fixture.ts` at `STATEMENT_SCALE`:
three Vpass cards, a MyJCB connection, SMBC and St.George captured daily for
730 days through the deployed parsers, each capture restating the bills of the
two posted months, the SMBC debit of every bill on its due date, and the
settlement reviews the sweep proposes after each capture (one per recapture
of a bill once its debit is in), most months accepted. That is 628,173
transaction and 16,790 balance observations (5,840 of them statement totals),
16,056 published parses, 104 current statements, 3,763 candidates (77
accepted, 9 rejected) and 5,337 live purchase events. Median wall time of the
shipped reads and of the current ones:

| Read                                           | Shipped  | Now    | Shipped, workerd | Now, workerd |
| ---------------------------------------------- | -------- | ------ | ---------------- | ------------ |
| `queryCardPurchases`, first unfiltered page    | 2,436 ms | 665 ms | 3,356 ms         | 1,037 ms     |
| `queryCardPurchases`, first page of one period | 1,284 ms | 560 ms | 1,368 ms         | 803 ms       |
| `queryCardPurchases`, one event                | 1,128 ms | 540 ms | 1,237 ms         | 741 ms       |
| its statement read (104 statements)            | 590 ms   | 83 ms  | —                | 121 ms       |
| its settlement read (104 statements)           | 1,346 ms | 21 ms  | —                | 38 ms        |
| sweep: a page of 100 statements with owners    | 562 ms   | 97 ms  | 623 ms           | 112 ms       |
| sweep: debits around one due date, with owners | 3,465 ms | 53 ms  | 3,612 ms         | 67 ms        |

These figures were measured before migration 0052. Since then the fixture
debits each MyJCB bill from SBI Shinsei instead of SMBC, through the deployed
SBI Shinsei parser, and captures SBI Shinsei's activity page daily over a
three-day window (so every row is re-observed twice), which adds rows and one
branch to the bank debit view; the timings have not been measured again.

The shipped reads resolved owners through `card_settlement_fact_ownership`,
whose `current_identity_observations` source materializes the candidate identity
runs of every published parse (`SCAN pub`) and which groups every identity of
the kind before any key applies: once per request for the statements, and for
the sweep once per tick for the statements plus once per statement for the
debits, over every transaction identity of the store (up to 100 bank reads a
tick: about six minutes of reading at this size). The reads now name their
statements or debits first and resolve owners through
`packages/read-model/src/card-settlement-ownership.ts`, the view's text applied
to the parses of those observations only, except that a proposal recorded after
a decision retires no claim (see
[candidate and decision lifecycle](#candidate-and-decision-lifecycle)); the view
is unchanged. They reach identities through
`identity_observation_lookup (kind, observation_id)` and the identity runs'
keys, and the rest through the primary keys and `published_parse_runs_run`. The
settlement read matched each statement's reviews by three `json_extract` terms
over every candidate, for every statement asked for; migration
`0050_statement_fact_indexes.sql` indexes exactly those expressions
(`card_settlement_candidates_statement_period`), so its text is unchanged and
each statement's reviews are found by key.

Migration `0128_transaction_provider_row_index.sql` (2026-12-12) indexes
`transaction_observations (source_account, external_id)`, and the debit
partitions' join names that index (`INDEXED BY`; it was `+t.external_id`, to
keep an unanalyzed planner off an automatic index, which it would otherwise
build over every bank row's `external_id`): the readiness CTEs'
allocation check and debit partitions both seek a candidate's debit captures
by those two columns. Before it each candidate's allocation check, and each
debit partition, walked every row of its bank account through
`(source_account, as_of)`, about 5,000 rows a candidate in production. On this
store readiness for 1,000 candidates went from about 0.8-1 s to about 0.26 s
(the allocation check from about 450 ms to 20 ms, `bank_current` from about
110-340 ms to 9 ms); the rows are the same.

What still grows with history: `card_statement_facts` ranks every captured
statement total once per request and once per sweep page (74 ms here; the scan
of every balance observation was 4 ms of it, and neither a partial index on the
statement metric nor an index on `metric` changed the time; since CORE 0130 the
walk is of that migration's statement-total index), and
`card_bank_debit_facts` in that measurement ranked each adapter's history once
per statement (51 ms per ranking). The sweep now
[shares that ranking across due dates](#sharing-bank-reads-for-repeated-due-dates).
Candidates accrue one per recapture of a paid bill, reached by the index. The
rest of the purchases page is the current card usage pass
([read model](read-model.md#cost)).

The sweep reads its pages only while something may have changed (ADR 0129, slice
3; migration `0109_processor_sweep_passes.sql`;
`services/processor/src/sweep-pass.ts`). A pass that starts from the first
statement records the CORE revision (source revision, visibility revision, core
epoch) and the sweep's policy it starts at, and a pass that reaches the last
statement marks that start clean. While both still equal the clean ones, a tick
reads the card information mark, then its cursor and the gate in one statement,
and stops. The statements, debits, owners and decisions it pages through are on
the CORE dependency ledger. The rest is in the policy:
`CARD_SETTLEMENT_SWEEP_POLICY` (the matching, debit-account and card information
reader versions, a digest of the views the sweep's code reads, pinned against
the migrated schema by `test/sweep-pass.test.ts`, and the sweep's own version)
and the highest card information reading id (`CARD_DEBIT_READING_MARK_SQL`),
since the debit-account lane writes those readings in its own time and off the
ledger. The candidates and debit-account evidence it checks for are written only
by the sweep and never deleted. So the pass that started there saw what a new
one would see. The sweep's own writes are off the ledger and move nothing; a
deploy that changes the policy runs a pass again; a change to the code that no
version carries (a statement's text) is applied by the pass after the next CORE
write, or by a bump of `sweep-v1`. A pass's end names the token its start
recorded, so a pass started by an overlapping tick is never marked clean by
another's end. A tick that stops at the write budget leaves the cursor on its
statement, so a pass that reaches the end has written everything.
`services/processor/test/sweep-pass.test.ts` checks that a quiet tick prepares
those two statements only. In production on 2026-11-24 a pass over 52 current
statements read about 86,000 rows of `card_statement_facts` on every 5-minute
tick before the gate.

Each pair a pass proposes adds one read for an earlier candidate that already
stands for it (`CARD_SETTLEMENT_EQUIVALENT_SQL`, ADR 0138): the candidates of
its statement and bank keys through `card_settlement_candidates_bank`, and the
own and swept statement and debit rows of those with the same facts by primary
key. It ranks no capture: the swept rows are already the newest of their keys,
so it grows with the candidates of one pair, not with the stored history.

The list of statements without a candidate costs one ranking of
`card_statement_facts` (as the sweep's page does, the candidate check keyed
on `card_settlement_candidates_statement`), the keyed readiness CTEs over the
`proposed`, `accepted` and `rejected` candidates of the statements no
candidate cites (their statement and debit currency only: the statement totals
of those statements' months, found by the statement-total index of CORE 0130,
and the debits of those
candidates' provider ids; ADR 0138), one `card_bank_debit_facts`
window read per distinct due date of the page's statements that reach a
window, and, per planner run, four lookups keyed on the run's ids, keys and
alias classes (`economic_claims_key`, `economic_claims_alias`,
`card_settlement_candidates_bank`, `card_settlement_candidates_statement`;
checked without statistics in
`services/processor/test/card-statements-unmatched.test.ts`). In production
on 2026-11-07, 8 of 35 current statements had no candidate (5 of them refund
or zero totals), and no window held more than 10 debits.

The owner's settings cost one read of `card_debit_account_settings` (each
setting's newest revision through its primary key, at most 501 rows) and,
only when a setting exists, one read of the current account mappings for the
named bank accounts; `account_mappings` has no index on its account, so that
read scans the mappings once, on demand. Settings are written by hand, a few
per card.

Each card's debit account costs one ranking of `card_statement_facts` and one of
the My Digital Connect overviews, found by their source (the first is the same
as the sweep's page, with each card's resolved account through the ownership
CTEs for its newest statement only), one scan of
`card_settlement_debit_account_evidence` under the current policy with each
cited reading found by its primary key, and one scan of the candidates with each
latest decision found by `card_settlement_decisions`' key
(`(proposal_id, revision)`); the evidence returned is that of at most two
readings per card, and the candidates one row per card, bank account and
decision state. The answer without a view also reads the bank choices (at most
`CARD_DEBIT_BANK_REFERENCES_MAX`, 500, references and one more) and the account
labels of its cards and those banks (`readAccountLabels`, below); the upcoming
view skips both here (`answersOnly`). The settled statement keys and card months
(`settled`, `settled_month`) are each built once from the scanned candidates,
and each proposed candidate probes the months through an automatic index on
`(source, account, period)`.
`services/processor/test/card-debit-accounts.test.ts` checks without table
statistics on D1 that readings, decisions and settled months are reached by key,
and `card-settlement-review-scale.test.ts` that on the scaled store the
candidates are the only base table read whole. The candidate read returns the
rows #1387's text did
(`packages/application/test/card-debit-account-candidates-legacy-sql.ts`) less
the proposals an accepted candidate reserves by card month alone:
`card-debit-account-candidates-differential.test.ts` compares the two on random
stores, where some seeds draw such proposals and the guard refuses each one
(`allocation_available` is 0), and the scale test on the scaled store, which
draws none, so the two texts agree there. Not timed on the scale store or on D1.

Upcoming bills cost that read without the bank choices and labels, the reported
state for the date without the count and the scheduled payments (four reads:
positions, balances and statements, each bounded by `DATED_STATE_ROW_BOUND`, the
snapshots, one row per perimeter container and chosen snapshot and not bounded,
and its settlement read), and the account labels (`readAccountLabels`:
`ACCOUNT_LABELS_SQL`, one primary-key lookup per account entity named, one pass
over the current account mappings, the connection reviews and, with a Vpass
card, its credit captures), and `EARLIER_STATEMENT_DUE_SQL` once per card with a
statement whose debit account is answered (at most
`CARD_DEBIT_ACCOUNTS_CARDS_MAX`, 100, issued together): the card's source and
source account are partition columns of both rankings of `CARD_BILL_FACTS_SQL`,
so SQLite pushes them into each and ranks only that card's statement totals,
found through `idx_bal_obs_account (source_account, metric)`, with every other
table by key; it returns one row. When the balance alone keeps a line `unknown`,
one more read follows, `INSTITUTION_TOTALS_SQL`
(`packages/read-model/src/institution-totals.ts`): the newest accounts index
through `idx_fetch_artifacts_source_dataset_time` (one row per stored accounts
index, sorted), its links (at most 64), each link's page by run and key, and the
connection reviews, whose two small tables it reads whole for the links and
again for the pinned accounts.
`packages/application/test/card-upcoming-bills.test.ts` checks that the view
issues only those reads, never `DATED_STATEMENTS_BEFORE_WINDOW_SQL` or
`DATED_SCHEDULED_PAYMENTS_SQL`; that its answer is byte-identical to the one
over the full state, on a synthetic store where both skipped reads find rows and
on random stores; that scheduled payments past the row bound, which refused the
full state and left every balance `missing`, no longer do; and, without table
statistics, that labels are reached by `accounts`' key and, on the complete CORE
schema, that a card's earlier statements are reached as above with no scan but
of that card's own ranked rows and no automatic index.
`services/processor/test/card-debit-accounts.test.ts` checks on D1's SQLite that
the source account is pushed into the ranking there too. Not measured on the
scale store or on D1.

### Readiness

Every read of `card_settlement_readiness` used to join the whole view: the
`カード照合` list and one review (`queryCardSettlements`), the ownership
review's candidate (`queryCardOwnership`), the settlement plan
(`cardSettlementPlan`), the ownership review's plan read and commit guard
(`prepareOwnershipReview`) and the settlement commit guard
(`services/processor/src/card-settlement-commands.ts`). The view ranks every
statement total and bank debit row and owns them through
`card_settlement_fact_ownership`. Each read now chooses its candidates first
(the page, or the one proposal) and judges only those through
`packages/read-model/src/card-settlement-readiness.ts`. That file holds the
view's own select over the facts of those candidates only: the statement totals
of each candidate statement's source and period, the bank debit rows (both
adapter branches) sharing each candidate debit's source account and provider id
(whole ranking partitions, so the newest capture is the same), and their owners
through the keyed ownership CTEs. The allocation check keeps the view's text and
reaches the debit's rows by the provider row index (CORE 0128). The view is
unchanged, and so is each guard's place: the commit guards still run inside the
statement that reserves the receipt, so a statement, debit, owner or allocation
that changed after the plan still writes nothing. Median wall time on the store
above (bun:sqlite; the container was shared with other jobs, so treat these as
orders of magnitude):

| Read                                       | Shipped   | Now    |
| ------------------------------------------ | --------- | ------ |
| `カード照合` list, first page (50 reviews) | 37,072 ms | 143 ms |
| one review (`proposalId`)                  | 6,581 ms  | 63 ms  |
| grouped list, first page (10 statements)   | —         | 130 ms |
| one statement's list, first page           | —         | 44 ms  |
| settlement plan read                       | 6,257 ms  | 38 ms  |
| settlement acceptance commit guard         | 120 ms    | 31 ms  |
| ownership review guard, candidate term     | 113 ms    | 33 ms  |

The competitor read of [correcting a match](#correcting-a-match)
(`CARD_SETTLEMENT_RELATED_SQL`) chooses its candidates the same way: a union of
three branches, each finding the asked candidate by its key and its competitors
through one index (`card_settlement_candidates_statement`,
`card_settlement_candidates_bank`,
`card_settlement_candidates_statement_period`), then judges only that page. It
has no shipped text to equal. At `STATEMENT_SCALE` on `bun:sqlite` only
(`competitors` in the full-scale timings, one sampled candidate, a shared
container) its first page took 62 ms; it has not been measured on workerd. A
statement's competitors grow with its recaptures (one candidate per recapture
once its debit is in), so the list pages.

The shipped guards were cheaper than the plan reads because SQLite evaluated the
view's flags for the one row the guard names. The reads by id joined the view
and evaluated them for every candidate. A rejection or withdrawal guard reads no
flag.

`claim_available` (ADR 0054 G1b) is a fifth column the view does not have:
1 when no live holder other than the candidate's own accepted event holds the
candidate's `bank_key` in book `cash-movement` (an `economic_claims` row of a
live revision, or an accepted settlement decision of a live revision), nor the
alias class the registry's provider identity function computes for the
candidate's debit row and the facts' bank account
(`providerAliasClassSql`). Each holder source is looked up through its own
index (`economic_claims_key`, `card_settlement_candidates_bank`,
`economic_claims_alias`). The plan read and the acceptance guard require it;
the `カード照合` list does not show it (its review contract has no field for
it), so a review the list shows as ready can still be refused at plan time.
The four other columns kept their text: it is frozen before the change
(`packages/read-model/test/card-settlement-readiness-ctes-legacy-sql.ts`,
digest-pinned) and compared column for column on the random stores and the
scaled store.

Each judged set of candidates ranks the statement totals of its periods, found
by the statement-total index of CORE 0130 (before it, after reading every
balance observation once; the plan checks now allow no scan in
`ready_statement_captures`). What still grows with history: the list orders
every candidate to choose its page (4 ms for 3,763 candidates here; no index).
The grouped list likewise groups every candidate by `statement_key` to choose
its ten statements (`statement_page`), then reaches each statement's candidates
through `card_settlement_candidates_statement` and judges at most its five
newest and its accepted ones (the two grouped rows of the table above, measured
2026-11-07 before the debit-account evidence read was added to every list; the
flat list's first page measured 104 ms in the same run). A statement whose five
newest hold no acceptance and none ready, and which has older candidates, adds
the search for an older ready one (ADR 0090): one read a pass
(`CARD_SETTLEMENT_STATEMENT_OLDER_SQL`) for every statement still searching,
which reaches those statements' candidates by the same index, keeps those older
than the statement's cursor (the last candidate judged), reads by key whether
any decision names each kept one and its facts, ranks the rest and judges at
most 50 of them per statement. No index holds `(statement_key, created_at, id)`:
`card_settlement_candidates_statement` holds `statement_key` alone, so the
cursor filters the rows the key finds rather than starting an index range, and
the pass sorts what it keeps (`USE TEMP B-TREE FOR ORDER BY`); the plan check
pins both. A pass is one read for all the statements of the page still
searching, not one per statement. The search stops after four passes (200 judged
per statement) and says `truncated`. A page of ten statements therefore makes at
most eight reads (the statement page, the window, four passes, the decision
history and the debit-account evidence) and the search judges at most 10 × 200 =
2,000 older candidates, beside the window's five newest and accepted ones per
statement, however long the histories grow. What still grows with the history is
the read behind each pass: it reaches every candidate of the statements it
searches through the key and keeps and ranks those older than the cursor, so a
page whose statements all search reads their candidates up to five times (the
window read and four passes), and ranks their older ones, fewer each pass. An
index on `(statement_key, created_at, id)` would let the cursor start a range in
order; adding one needs a migration and is not done. The search does not run for
a statement its newest candidates decide, which on the scaled store is every
statement, so the two grouped rows above are unchanged there (not measured
again). `card-settlement-review-scale.test.ts` checks its plan without
statistics (the key by `card_settlement_candidates_statement`, the pass's sort,
no whole read, and no index on the cursor's columns); the frozen text of the
grouped read before it (`card-settlement-statement-group-legacy-sql.ts`,
digest-pinned) returns the same rows as the current read on the random and
scaled stores; the frozen positional search as #1132 first shipped it
(`card-settlement-statement-older-legacy-sql.ts`, digest-pinned) returns, pass
for pass, the rows the keyed passes return on both stores when no decision lands
between passes, and a rejection recorded between the first and second pass on a
candidate the first judged no longer skips the ready candidate the second pass
starts with; every page of the grouped list equals the shipped one where no
statement's lead changes, and with synthetic newer stale candidates added, only
the one statement's lead changes, to the newest ready candidate its full list
holds, found on the first or the second pass; with the ready one past the limit
the search stops after four reads and only the statement's `leadSearch` differs
(`truncated`). `card-settlement-statements.test.ts` compares the search's choice
with a reference on random stores with synthetic history, checks that the keyed
passes, joined, are each statement's candidates as they were before a rejection
recorded after every pass, and on a scripted store checks the loop's bound and
codes (199, 200 and 201 older candidates), the worst page (ten truncated
statements: eight reads, 200 judged each) and, on drawn histories, each
statement's lead and code against a reference written from the counts. Not
changed here, and not measured: the ownership review's account mapping reads
(`queryCardOwnership`'s mappings, `prepareOwnershipReview`'s mapping read and
the two mapping terms of its commit guard) still read
`current_identity_observations`, so the guard's row above times only its
candidate term. `card-settlement-readiness.test.ts` compares the CTEs with the
view on random stores whose reviews draw every flag both ways. It also shows
that ten inexactness mutations (a cut partition, a reversed order, a dropped
owner, evidence or reservation condition) each fail that comparison. Since G1b
it also compares the four flags with the frozen pre-G1b text, and
`claim_available` with its definition over `live_consumption_claims` and the
registry's alias classes on stores that draw cash-movement holders (live,
released and refused economic claims, with and without an alias class, a
review's own claim, and legacy settlement events), where six mutations (a
released or withdrawn holder kept, the candidate's own event counted, legacy
holders or alias classes ignored, the account left out of the class) each fail
it, and checks that its plan searches the holder indexes without table
statistics; `packages/application/test/card-settlement-review-scale.test.ts`
compares the same on the scaled store.
`card-settlement-review-differential.test.ts`,
`card-settlement-review-scale.test.ts` and the processor's
`card-settlement-scale.test.ts` compare every reader and guard with the shipped
text (`card-settlement-readiness-legacy-sql.ts`,
`card-settlement-legacy-sql.ts`) and fail on a plan that reads the store's
owners, scans a base table or builds an automatic index on one.

`packages/application/test/card-statement-scale.test.ts` and
`services/processor/test/card-settlement-scale.test.ts` compare the purchases
pages and the sweep's reads with the shipped text on a smaller store of the
same shape, fail on a plan that reads the owners of the whole store or scans
the candidates, and check that the sweep itself, run over that store, proposes
nothing the fixture has not written; `KOGANE_CARD_STATEMENT_SCALE=full` builds
the store above and prints the timings. The same comparisons run on small
random stores that draw every identity, mapping and ownership-claim state the
views distinguish (`card-settlement-ownership.test.ts`,
`card-statement-differential.test.ts`).

## Verification

Synthetic tests cover authoritative totals, missing/ambiguous dates and totals,
refunds, unconfirmed pages, ownership blockers, stale plans, idempotent
decisions, allocation conflicts and withdrawal history. Browser tests exercise
the explicit review/approval flow and refuse a detail revision that changed
after planning. They also open a candidate's own page from the list, read its
competitors (`relatedTo`), plan the withdrawal of a wrong acceptance there and
link to the competing candidate; the confirmation links back to the candidate's
page. The competitor read is compared on the random stores
(`card-settlement-review-differential.test.ts`) with the reservation's three
terms over every candidate, each review as the shipped review read shows it;
dropping any one term fails that comparison. On the scaled store
(`card-settlement-review-scale.test.ts`) its pages equal each competitor's own
review read, its debit-account evidence is read once for the page, and its plan
scans no candidate table. The App route
(`services/app/test/card-settlements-api.test.ts`) lists competitors by each
term, never the candidate itself or an unrelated one, pages them, answers `404`
for a missing candidate and refuses mixed or repeated filters and non-operators.
Over MCP and the agent HTTP route
(`services/app/test/card-settlements-read-tools.test.ts`),
`kogane.card-settlements.read` with `relatedTo` or `statementKey` answers the
route's body, `not_found` for a missing anchor, and refuses mixed filters and
pages past `maxRows`; the service's own refusals precede every read
(`packages/application/test/card-settlements-read.test.ts`).
`card-settlements-read-tools.test.ts` also sends offsets -1, 0, 950, 951,
1,000,000, 1,000,001, 10^20, 1.5, non-numeric and empty to the route, the agent
HTTP route and MCP, each under its own grant, and gets one status and one body
on all three. The route's adapter is compared with the handler it replaced
(`services/app/test/card-settlements-api-frozen.ts`) on a store of 1,101
candidates, over every offset alone and beside each filter plus a fixed sample
of 600 combinations of offsets, filters, unknown and repeated keys, on the list,
`/ownership` and `/statements`, and on every tenth grouped offset from 0 to
1,000 over 1,002 statements: every answer is byte-identical except the three
changes recorded under [Agent reads](#agent-reads) (the `400 invalid_query`, the
`413 budget_exceeded` past the budget, and the next page withheld where the
frozen handler named one the route refuses: among the compared offsets, 950 and
989 to 990 grouped; in general any page from offset 941, or 981 grouped), and
methods and non-operators answer as before
(`services/app/test/card-settlements-api-differential.test.ts`,
`card-settlement-statements-differential.test.ts`). Every card settlement read
and the statements without a candidate are walked from offset 0 along the next
page they offer, under grants of several `maxRows` and on stores of 0 to 1,101
rows: every page offered is served, the walk reads as deep as the budget allows,
and it ends with `none` after the last row or `budget_exceeded`, whose next page
is the one refused (`packages/application/test/card-settlement-paging.test.ts`);
the tools and the page route answer alike under a narrower grant
(`card-settlements-read-tools.test.ts`), and the `カード照合` page says the
bound under each pager (`apps/web/test/card-settlement.browser.test.ts`). The
grouped list's offsets 0, 990, 991, 1,000,000 and malformed ones give one status
and one body on the route, the agent HTTP route and MCP, and its tool returns
the page's grouped answer and writes one R0 audit record counting the statements
on the page (`card-settlements-read-tools.test.ts`). The pending-to-posted
review is tested the same way. Its plans carry the candidate's own relation, and
its confirmation refuses a pin, action or candidate that changed after planning.
The SBI Shinsei adapter is tested through the processor's parse lane and the
deployed parser on the synthetic parser-boundary fixture and variants of it
(`services/processor/test/card-settlement-sbi-shinsei.test.ts`): an equal-amount
statement yields a candidate; credit, zero and foreign-currency rows do not; a
re-observed `txnReferenceNo` is one payment; unknown ownership blocks
acceptance; an owned SBI Shinsei candidate's debit, parsed by 0.1.3, is admitted
under its declared alias class, and an accepted SMBC debit reserves the
statement against it until it is withdrawn.
`services/processor/test/card-settlement-sbi-shinsei-origin.test.ts` walks a
capture a 0.1.2 run stored: its candidate's acceptance is refused with
`identity_origin_unrecorded` and writes nothing; the repair lane re-parses the
capture under 0.1.3 beside the 0.1.2 run (rows unchanged, pointer moved by an
appended publication event, nothing adopted); the sweep proposes the 0.1.3 row
under the same `bank_key`, which an acceptance made before G1b still reserves;
after its withdrawal a human acceptance claims the debit under its alias class;
and a later capture reusing the reference is refused against that holder.
`services/processor/test/economic-card-settlement.test.ts` covers what an
acceptance and a withdrawal write to the consumption guard, and its refusals
([economic events](economic-events.md#common-consumption-guard-migration-0070)).
`packages/read-model/test/card-bank-debit-facts.test.ts` shows the SMBC branch
returns exactly the 0044 view's rows.
`packages/domain/test/card-settlement-allocation.test.ts` covers the allocation
planner on synthetic inputs: today's matcher on a two-debit and a partial case,
every refusal, exclusion and outcome code, refused debits competing, and 300
seeded random runs compared with a brute-force subset oracle (exact sums, whole
and distinct members, no held or dateless debit, each status and code, the count
and truncation marker, no debit proposed for two statements, order
independence); the bounded list (a window of 32 equal debits, a run at both
bounds, exactly 50 and 51) and 200 seeded runs of up to 32 debits compared with
the planner as shipped before the bound
(`packages/domain/test/card-settlement-allocation-legacy.ts`).
`packages/domain/test/card-debit-account.test.ts` covers the provider-stated
debit-account rule on synthetic inputs: bank names resolve only through the
table, a unique account starting with the leading digits is proposed, an account
ending in them is not, the account type must agree, every other case is a closed
reason, and a proposal never makes a candidate eligible.
`services/processor/test/card-debit-account.test.ts` covers the MyJCB reader on
synthetic 「カード情報」 tables (the read values, every refusal shape, the
holder and card names never read), the lane (one row per card and raw object, no
second row on a re-run or for the same bytes of another run, refusals stored
without values, append-only guards), and the settlement sweep (evidence
attached, a changed outcome appended, the candidate's facts and eligibility
unchanged). `packages/application/test/card-settlement-query.test.ts` covers the
review's `debitAccount` on synthetic rows: the latest row under the current
policy, a later row citing an earlier reader's reading neither shown nor hiding
an earlier current one, a page refused under the current reader shown as
`absent` with its code while a refusal under another reader, of another page or
of another card is not, a current row winning over a refusal, and a malformed
row or unknown refusal code failing the read.
`card-settlement-review-scale.test.ts` checks that its plan reaches the
evidence, the cited reading and the page's reading by key on the scaled store
without statistics. Wherever every cited reading is current the read returns the
rows #1019's text did
(`packages/application/test/card-settlement-debit-account-legacy-sql.ts`):
`services/processor/test/card-settlement-scale.test.ts` compares the two after
the sweep, on random stores and the scaled store, and
`card-debit-account.test.ts` pins the accepted refusal codes to migration 0060's
CHECK. `services/processor/test/card-settlement-unmatched.test.ts` runs the
sweep on synthetic rows for each [unmatched code](#unmatched-statements): two
debits summing to the total and a partial debit, an equal debit four days late
and no debit, a missing total, a missing due date, a zero total and a total with
no valid unit, and an exact match whose candidate and digest are pinned to what
the sweep wrote before the codes existed; its tick row holds the closed codes
and integers only. `services/app/test/card-settlement-decisions-parity.test.ts`
drives the decisions through the real App Worker, the Processor's command route,
the identity projection and the sweep on one synthetic store. It records one
ownership side on the page's path and the other over MCP. It then accepts and
withdraws on each path, and rejects on each path. For each pair it checks that
the receipts agree apart from the caller, the ids and the time. It also checks
that a competing acceptance and the re-acceptance of a withdrawn candidate get
the same refusal on both paths and write nothing, and that each commit is
audited under its own path and principal. Archived production samples were
inspected read-only to verify provider field shapes; private values are not test
fixtures and no live financial decision is accepted by those checks.

### First production decisions (2026-11-07)

The first live ownership and card-settlement decisions, the verification of the
[Phase 2 plan](plans/2026-11-phase2-card-flow.md#2g-settlement-decisions-by-an-agent-and-verification-code--adrs)'s
unit 2g. An MCP client made them through the Cloudflare MCP Portal with the
`kogane.command.*` tools, under the owner's approval of 2026-11-07, 16:47 UTC.
Counts, closed codes and decision kinds only: account labels, statement periods,
candidate, event and principal ids, decision times and amounts are not copied
here ([production data](../AGENTS.md#production-data)). Every decision below is
in the audit log under the one MCP client principal that made them.

1. **Before.** 426 candidates, all `proposed`, every one blocked by
   `owner_not_established`. Ten resolved accounts had no ownership claim and
   empty `ownerDefaultBlockers`: seven card accounts (the MyJCB connection root
   under two identities and five Vpass cards) and three debit accounts (one
   SMBC account under two identities, one SBI Shinsei account).
2. **Owner default.** Ten `relation.accept` decisions with the marker
   `ownership-declaration:owner-default-v1:<role>:<date>` and party
   `party:owner`: `liable_party` on the seven card accounts,
   `beneficial_owner` on the three debit accounts. Each plan cited, as its
   review marker, a candidate whose only blocker was `owner_not_established`.
3. **Sweep.** A sweep that ran while the ten were being recorded proposed 7
   MyJCB candidates that still carry `owner_not_established` (they cite only
   the ownership recorded by then). The next sweep, after all ten, proposed 55
   candidates with `ownership: established-same` and no acceptance blocker (14
   MyJCB, 41 Vpass). Earlier candidates keep their blockers; the sweep
   appends, it does not rewrite them.
4. **Decisions.** Accepted one MyJCB candidate (a `collector-myjcb` statement
   paid by an SMBC debit, debit-account statement `supports`) and one Vpass
   candidate (an importer-era statement of one Vpass card, paid by an SMBC
   debit). Then withdrew the Vpass acceptance; it keeps its history
   (`accepted` then `withdrawn`), and that statement's lead became the next
   proposed candidate, which is left undecided. Then accepted a Vpass
   candidate for the same card's next statement (paid by an SMBC debit,
   proposed by the second sweep), so one Vpass and one MyJCB settlement stay
   accepted. Both accepted statements belong to the same statement period;
   the withdrawn one belongs to the period before it.
5. **Purchases.** `kogane.purchases.explain` for both periods returned the
   same captured, authorized and refund totals, event counts and zero
   unresolved before, after acceptance and after withdrawal;
   `settlementAddsPurchaseExpense` stayed `false` and each decided candidate's
   `impact.addedPurchaseExpense` and `addedCashMovement` are zero. Of the 80
   events of the later period, the 11 MyJCB ones and the 68 of the Vpass card
   name their accepted settlement and its bank debit (利用 → 請求 → 引落); the
   22 events of the earlier period, whose acceptance was withdrawn, name the
   next proposed candidate and no bank debit.
6. **Cash movement.** `kogane.economic-readiness.read` (`bank-movement`) on the
   three debits returns `economic_claim_held` for the two accepted ones and
   not for the withdrawn one, so the withdrawal released its claim.
   The cash-movement view itself was read the next day through the Portal
   with `kogane.events.read` (`collection: activity`,
   `basis: cash-movement`, added by #1094). It lists exactly two
   `card_settlement` events in state `debited`, one per accepted candidate.
   Each has one exact cash-movement `decrease` leg on the paying bank
   account, the unvalued obligation-change leg
   (`statement_principal_and_fees_unknown`) and one settlement allocation
   from its bank debit. The withdrawn candidate's event is not listed, and
   `nextCursor` is null. So the cash-movement view counts each accepted case
   once and the withdrawn one not at all.

## Automation prerequisites (ADR 0034)

The pure assessSettlementAutomation function is a separately tested rule
evaluator. It checks explicit account/period authorization, current ownership
and facts, candidate-local bank evidence, complete acquisition and candidate
sets, two-sided uniqueness, allocation availability, and previous decisions.
Its would_accept result is a simulation verdict only; no production writer
or policy loader calls it yet.

The processor's settlement:shadow task (with --remote) performs one read-only
D1 query and emits aggregate prerequisite counts. It inspects at most 1,001
newest candidate rows and marks truncation above 1,000. These counts describe
the sampled current candidate graph; they are not auto-acceptance counts and
do not establish full acquisition coverage or authorization.
The debit_context_present count measures presence only, not validity.
The command does not run the domain evaluator, configure policy, call AI,
or accept anything.

The acceptance lane this section waited for is `card_settlement_auto`
([automatic acceptance](#automatic-acceptance)): its authorized scope is a
per-card setting (below), not this function's v1 account-number scope.
Workers AI is deferred until unresolved deterministic cases are measured.

Initial ownership (decided 2026-12-04,
[manual decision lanes, §4](plans/2026-12-manual-decision-lanes.md#4-owner-decisions-2026-12-04)):
when the owner configures an authorized scope, the owner default
([ADR 0082](adr/0082-owner-default-ownership.md)) is applied for its card and
debit account where `ownerDefaultBlockers` is empty, before the sweep proposes
the candidates the lane evaluates. The lane never writes ownership inside its
acceptance: a candidate's ownership is fixed when it is proposed. A setting's
record applies it (below); otherwise a person or an MCP client plans the
default per account.

### Per-card debit account settings

[ADR 0139](adr/0139-card-debit-account-settings.md) (CORE 0126): the owner
records which bank account pays a card's bills, for a period of payment due
dates, through `card-debit-account.record`, `.end` and `.withdraw`
([change lifecycle](change-lifecycle.md#card-debit-account-setting-kinds-migration-0126)).
That record is the authorized scope the paragraphs above wait for: the owner
decided (2026-12-11 16:39 UTC) that a setting authorizes automatic settlement
for its card and period and stands in for the per-debit account-number check,
only while the newest connection review of the debit's login lists exactly one
account the debit can mean (16:40 UTC). The debit account read lists each
card's settings and answers from the live one covering the newest due date
first ([above](#debit-account-per-card)), and the page shows them. A record
also applies the owner default (ADR 0082) to the card and bank account it
names where nothing recorded stands against it, so the next sweep's candidates
of that pair carry `ownership: established-same`
([ADR 0139, amendment 2026-12-12](adr/0139-card-debit-account-settings.md#amendment-2026-12-12-a-record-applies-the-owner-default-to-its-card-and-bank-account)).

The read also lists `bankAccounts`, the choices of a setting's bank account:
every resolved deposit entity (`identified` or `provider-local`) with its label
and source references, at most 500 references (`bankAccountsTruncated` lists
none past that). Under each listed card whose account is known, the page plans
a record (bank account, first and last due date, reason; only accounts whose
references state no currency other than the card's issuing currency are
offered), and under each of that card's live settings an end or a withdrawal
(a setting in `otherSettings` offers none); each plan opens the confirmation
screen
([ADR 0139, amendment](adr/0139-card-debit-account-settings.md#amendment-2026-12-11-the-page-plans-a-setting)).
A plan pinned at another card revision than the settings the page shows is
refused there and the list is read again. When MyJCB's last naming reading names
one account and no setting answers, the form shows it with a button that selects
it; it is never recorded by itself. Rule `card-settlement-auto-v1` accepts what
a live setting covers ([automatic acceptance](#automatic-acceptance)).

#### Shadow counts

The same read with `?view=automation` (the tool's `view: "automation"`,
service `reviewCardSettingAutomation`,
[ADR 0139, shadow amendment](adr/0139-card-debit-account-settings.md#amendment-2026-12-11-shadow-counts-of-what-the-settings-would-settle))
counts what automatic settlement would do under the settings, policy
`card-setting-automation-shadow-v2` (v1 until 2026-12-12 counted a
statement proposed before its card account was resolved twice). The view
accepts nothing; the acceptance rule's lane runs the same assessment
([automatic acceptance](#automatic-acceptance)).

For each card with a setting, every card statement (source, resolved card
account and month) that has a settlement candidate is counted once. A
candidate stands for the statement of its statement key (one provider
account's statement of one month) as the key's newest candidate with a
resolved card account names it: a statement proposed before its account was
resolved and again after is one statement, not a second one competing for the
same debit. Each statement is
`settled` (one of its candidates is accepted), `notCovered` (no live setting
of the card covers its due date) or `assessed`. An assessed statement's pairs
are its candidates grouped by bank key, each standing for its newest current
undecided candidate (duplicates never make a second pair). Pairs whose debit
is not in the setting's bank account are not the card's debit by the owner's
own statement: they neither compete nor block. The statement would be
accepted (`wouldAccept`, with the candidate in `wouldAcceptProposalIds`) when
exactly one in-scope pair passes every check; otherwise it is `blocked`, each
of its pairs' codes counted once:

| Code                                      | When                                                                                                                                                                                                            |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bank_account_not_set`                    | no candidate debits the setting's bank account                                                                                                                                                                  |
| `statement_changed`, `bank_debit_changed` | the candidate's statement total or debit is no longer the newest capture's                                                                                                                                      |
| `ownership_not_established`               | the card and bank account are not recorded as one owner's (a setting recorded since 2026-12-12 applies the ADR 0082 owner default where nothing stands against it)                                              |
| `allocation_unavailable`                  | the debit is already allocated, or another writer holds it (`claim_available`, ADR 0054)                                                                                                                        |
| `debit_identity_not_admitted`             | the debit row's identity is not one the acceptance writer admits (ADR 0054); read for the pairs in the setting's bank account only                                                                              |
| `bank_account_review_missing`             | the debit's reference names a scope (SMBC's `smbc-bank:ordinary-yen`) and no current confirmed connection review pins it                                                                                        |
| `bank_account_not_single`                 | those reviews pin more than one account of the debit's currency, or one whose currency is not read                                                                                                              |
| `statement_has_multiple_debits`           | more than one current in-scope debit matches                                                                                                                                                                    |
| `debit_has_multiple_statements`           | the debit also matches another statement's current candidate, unless that pair was rejected or withdrawn (a decision on a candidate proposed before the card account was resolved retires only such candidates) |
| `prior_decision`                          | a candidate of the pair was rejected or withdrawn                                                                                                                                                               |
| `provider_account_conflict`               | MyJCB's statement names another account than the debit's, on any undecided candidate of the pair                                                                                                                |

A reference that names one account (a number, or a provider's own account id
such as SBI Shinsei's) means one account without a review. A review pins the
accounts the direct capture shows; MoneyForward rows that match none of them
are not recorded on the review, so an account only MoneyForward shows is not
counted (a limit of this slice). `candidateSetComplete` is true only while the
settlement sweep's last pass ended clean at the current CORE revision and the
newest card information reading; the verdicts are given either way. On
demand and bounded: the settings' cards' candidates are found by the (source,
card account, month) index of CORE 0050, and with those that share a statement
key or a bank key, at most 1,000 are read; past that,
or past 500 settings, nothing is assessed (`candidatesTruncated`,
`settingsTruncated`). The candidates of one pair are captures of the same two
facts, often hundreds of them, so readiness (a few thousand rows a candidate)
is read first for each pair's newest proposed candidate (else its newest one)
and its accepted ones. A pair's other proposed candidates are read only when
none of those is current, and not those citing a capture already read as
stale: `statement_current` depends only on the statement capture and the card
account, `bank_current` only on the debit capture. At most 100 candidates are
read at a time. The answer is the one reading every candidate's readiness
would give; one read of all 1,000 used up D1's resources for the rest of the
request (2026-12-12). The grant must allow 1,000 rows (`budget_exceeded`
otherwise), before any read.

#### Automatic acceptance

Rule `card-settlement-auto-v1`
([ADR 0139, rule amendment](adr/0139-card-debit-account-settings.md#amendment-2026-12-12-rule-card-settlement-auto-v1-accepts-what-a-setting-covers),
`services/processor/src/card-settlement-auto.ts`) accepts what the shadow
counts call `wouldAccept`, by the candidate in `wouldAcceptProposalIds`. It is
the `card_settlement_auto` lane, right after `card_settlement_sweep` under the
same `RECONCILIATION_ENABLED` flag. It writes nothing while
`candidateSetComplete` is false: the sweep's pass after any CORE change, the
rule's own decisions included, comes first.

- **Each acceptance** is one batch through the writer
  `card-settlement.accept` commits with (`cardSettlementWrites`): a `rule`
  decision under `rule:card-settlement-auto-v1` with no operation, the reason
  naming the policy and the setting, then the economic event, the allocation
  and the commit row (principal the rule, no operation id), each guarded by
  that decision row. The decision is written only while the candidate is
  still proposed at the revision read with every readiness flag holding
  (`cardSettlementCommitGuardSql`), the setting is still live for that card,
  bank account and due date, and no candidate, debit-account evidence or
  connection review was added since the read.
- **Withdrawal**: after a setting is recorded, ended or withdrawn, each accepted
  candidate of that card whose latest decision is the rule's, and that no live
  setting of its card and bank account covers by its due date, is withdrawn by a
  `rule` decision, at most 10 written a run (a refused one does not count; the
  cursor stays while more may remain, and once it moves a refused one waits for
  the card's next setting change). Its guard holds the candidate at the
  revision read, the rule's acceptance, so a person's later decision stops it. A
  person's decision is never withdrawn; a withdrawn candidate is never accepted
  again ([correcting a match](#correcting-a-match)).
- **What a run reads**: `card_settlement_auto_cursor` (CORE 0129, one row,
  operational) keeps the highest rowid read of candidates, settlement
  decisions, debit-account evidence, settings and both connection review
  tables. With none moved a run reads only the six marks. New candidates,
  decisions or evidence touch their statement keys, every key sharing a bank
  key with one of them, and every key of the same statement source, card
  account and month as one of those (one statement captured under two keys);
  the run assesses only those, and accepts only a statement all of whose read
  candidates are on those keys (a competitor reached through a debit is
  counted, not accepted). A moved setting or review mark assesses every
  statement of the settings' cards (the shadow's bound of 1,000 candidates),
  and the withdrawal reads, in one read, only the rule's own acceptances of
  the cards whose settings moved that no live setting covers. Every read of
  candidates, decisions and statement totals seeks an index
  (`card_settlement_candidates_statement`, `_bank`, `_statement_period`;
  readiness's statement totals by CORE 0130's
  `balance_observations_statement_period`), as the lane's plan test asserts
  for the touched, own, scoped, full and readiness reads; the cursor, the marks
  and the settings are one row, `max(rowid)` reads or the owner's few rows.
  At most 10 acceptances a run; while more remain the cursor stays, as it does
  when a decision was refused because an input moved after the read.
- **Tick counts** (`processor_lane_ticks`): `assessed` (statements in the
  run's scope), `wouldAccept`, `accepted`, `withdrawn`, `refused` (decisions
  whose guard or trigger wrote nothing) and `truncated` (1 when the read
  passed its bound and nothing was assessed). Its decisions and commit rows
  get a `lane` audit record ([audit log](audit-log.md)).

Limits: a change no mark records (an owner relation, a claim another writer
released, a new statement capture that proposes no new candidate) reaches a
statement only when something else touches it, a setting or review changes, or
its next capture proposes a candidate. A decision refused with no input moved
(a trigger refused the batch, or the pair's own due date differs from the one
the setting was found to cover) is not retried until its statement is touched
again; a truncated read moves the cursor too. Each shows in the tick counts
(`refused`, `truncated`).

### Sharing bank reads for repeated due dates

Within a sweep invocation, bank rows for the same due date are reused only
while CORE's source revision, visibility revision and epoch match. A miss is
cached only if the tuple is stable across its query. Source, publication,
identity, mapping, ownership or visibility changes therefore cause a fresh
bank read. No cache survives a tick. Retention is bounded to 32 dates and
2,000 rows with least recently used entries evicted first. The scanned
counter counts logical candidate rows including reused rows. The
`unmatched` codes are decided from those rows and read nothing more.

On a miss, the
[grouped query](../services/processor/src/card-settlement-bank-windows.ts)
shares one ranking of each bank's captures across up to 32 distinct due dates in
the current statement page. For each date, keep the existing seven-day interval
and the first 1,000 matching debit ids in order. A debit can belong to several
windows. The first 2,000 matches plus one probe row identify which windows fit
in full. Discard the entire window containing the probe and all windows after
it. Each can be read afresh when requested. A missing revision or a single
remaining date uses the original query. See the
[ADR 0034 amendment](adr/0034-card-settlement-automation-prerequisites.md#amendment-2026-12-21-shared-bank-windows).

On 2026-12-21 a local Miniflare D1 comparison copied the migrated synthetic
stores through `services/processor/test/support/d1-copy.ts`. It compared all
returned fields in order with one single-date query per distinct due date.
The times below sum D1 statement durations. These are local measurements.

| Synthetic store                 | Dates | Matches | Single-date reads | Grouped reads | Single-date time | Grouped time |
| ------------------------------- | ----: | ------: | ----------------: | ------------: | ---------------: | -----------: |
| Random settlement store, seed 1 |    12 |      21 |             4,763 |         1,018 |           239 ms |        33 ms |
| `STATEMENT_CI_SCALE`            |    10 |     141 |            91,014 |        18,438 |           289 ms |        43 ms |

On the same scaled fixture the sweep replay makes one bank query, down from
ten with the same-date cache and fifteen without reuse. The existing-candidate
replay writes no new candidate. Fresh proposals, debit-account evidence and
unmatched codes remain identical on the seeded stores.
