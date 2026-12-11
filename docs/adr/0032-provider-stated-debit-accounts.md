# ADR 0032: The card provider's stated debit account is settlement evidence, proposed and never accepted by rule

- Status: accepted (merged 2026-09-28 in #330)
- Date: 2026-09-27
- Carried by:
  `packages/domain/src/card-debit-account.ts`,
  `packages/domain/test/card-debit-account.test.ts`,
  [card settlements: provider-stated debit accounts](../card-settlements.md#provider-stated-debit-accounts)
- Related: [ADR 0018](0018-sbi-shinsei-bank-debit-adapter.md) (bank debit
  adapters), [ADR 0029](0029-data-classification-and-unkeyed-identity.md)
  (data classes b and c), [ADR 0004](0004-payment-type-shapes-from-evidence.md)
  (unobserved provider semantics stay unsupported),
  [ADR 0001](0001-domain-axes.md) (INV07: heuristics only propose)
- Amended: [2026-09-27](#amendment-2026-09-27-the-observed-shapes), with the
  round-4 observation this decision waited for: MyJCB shows a bank name, a
  branch name and the leading digits; Vpass shows no debit account.
  [2026-11-07](#amendment-2026-11-07-the-review-shows-the-evidence-under-the-current-reader),
  accepted (#1057): the review shows the evidence only under the current reader
  version, and a refused page as its refusal code.
  [2026-12-11](#amendment-2026-12-11-only-accounts-in-the-cards-issuing-currency),
  proposed until its PR merges (owner): only accounts in the card's issuing
  currency are compared (policy `card-debit-account-statement-v4`).

## Context

[Card settlement review](../card-settlements.md) pairs a Vpass or MyJCB
statement payment total with a bank debit from an adapter (SMBC, SBI Shinsei)
when the amounts are equal and the debit date is within three days of the due
date. The code does not know which bank account a card debits, and no setting
names one. A candidate becomes a decision only when an operator accepts it and
the card account's `liable_party` and the bank account's `beneficial_owner`
are the same recorded party. No candidate has been accepted in production.

Amount and date are weak evidence. Two cards with the same total due on the
same day, or a bank debit of the same amount for another purpose, produce the
same candidate, and the operator has nothing on the review page that says
which account the card provider actually debits. The owner asked on
2026-09-27: the card side shows the debit account, why not use it.

What is known about the card side:

- **MyJCB.** That the MyJCB statement page (カードご利用代金明細照会) shows
  a transfer-account (お振替口座) block next to the payment date and total is
  reported by the owner and by a reading of JCB's public help; it is not
  verified in this repository, and the round-4 observation is pending. No
  fixture contains such a block (`services/collector-myjcb/test/fixtures/`
  and `tests/fixtures/observation-pipeline/myjcb/` hold the heading, the
  export links and the ledger; `debit-detail.html` is the JCB debit card's
  お振替日 ledger, a different page). The collector's `redactedStatementHtml`
  drops scripts, styles, frames, comments and similar elements, strips link,
  form-target, event and `data-` attributes, redacts `value` and token-like
  attributes and 16-digit card numbers in text, and keeps other text, so if
  the block exists the stored `credit-detail-NN.html` pages would likely
  contain it. Whether it exists, its labels, whether it shows bank and branch
  names or codes, and how the account number is masked are all unobserved.
- **Vpass.** The key allowlists in the statement parser
  (`packages/parsers/src/parsers/vpass.ts`) name no payment-account field.
  They do not prove its absence: nested objects such as the statement summary
  (`webMeisaiTopK3Vo`), `paramMap` and `linkHanteiVo` are read by name and are
  not key-allowlisted, and the meaning of the top-level
  `TkAccountExplanation` is unobserved. Whether any Vpass statement API
  carries a payment-account field is unknown until round 4.

What is known about the bank side, from the CORE source-account references
the identity rules accept (`packages/identity/src/other.ts`):

| Bank        | Reference                             | Account number in the reference                                                                     |
| ----------- | ------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Mizuho      | `mizuho-bank:ordinary:<3>:<7 digits>` | Yes: the branch code and account number as the provider displays them. Not a debit adapter.         |
| SMBC        | `smbc-bank:ordinary-yen`              | No: the reference names the audited ordinary-yen scope, not an account.                             |
| SBI Shinsei | `sbi-shinsei:<accountNo>`             | The provider's `accountNo`; how it relates to the number a card page would display is not observed. |

## Options considered

1. **Keep amount and date only.** Nothing new to build or store. The operator
   keeps accepting on amount, date and a separately recorded ownership, with no
   evidence of which account the card debits. Rejected: the owner reports that
   the card side states the account, and if round 4 confirms it the evidence is
   on a page Kogane already stores.
2. **An owner-typed card → bank mapping.** The owner records which account
   each card debits. It works for every bank, including SMBC, but it is a
   human assertion with no source, it goes stale silently when the owner
   changes the debit account at the card issuer, and it adds a setting that
   nothing checks.
3. **The provider-stated link (chosen).** The card provider's own statement
   of the debit account is stored as an observation and matched against the
   bank side's account reference. The evidence is dated (it comes with each
   statement), it follows a change of debit account at the issuer, and it is
   provider content, not Kogane's guess.

## Decision

**Observation.** A card provider's description of the debit account, as the
statement page displays it (bank name, branch name or code, account type,
masked account number), becomes a new observation kind,
`card_debit_account_statement`, cited as a `typed-claim` source fact (the
closest existing kind; `SOURCE_FACT_KINDS` already has it and nothing uses
it). Every field is stored verbatim as displayed and is `null` when the page
does not show it. The masked account number is provider content under
ADR 0029: a masked or partial bank account number as the provider renders it
is allowed (classes b and c); a full card PAN never is. The reader also
records two resolved fields: the bank's CORE source id, through a table of
renderings actually observed (never guessed from a name), and the trailing
digits the provider shows unmasked. Each is `null` when the reader cannot
resolve it. Logs carry counts and closed codes only.

**Matching rule** (`proposeCardDebitAccount`, policy
`card-debit-account-statement-v1`). From one statement and the known bank
account references, the rule proposes a `card → bank account` relation when
exactly one comparable account at the stated bank has an account number that
ends in the visible digits, and, when both sides show a branch code, the codes
are equal. The proposal carries the statement as evidence and closed rationale
codes (`provider_stated_debit_account`, `bank_agrees`, `branch_code_agrees` or
`branch_not_compared`, `trailing_digits_agree`,
`unique_among_known_accounts`). Every other case is a closed reason and no
proposal: `statement_invalid` (the cited fact is not a valid `typed-claim`
reference), `bank_not_resolved`, `account_digits_not_shown`,
`no_comparable_bank_account`, `no_matching_account`, `ambiguous_accounts`, and
`uncomparable_account_at_bank` (another account at that bank whose number
Kogane cannot compare could be the real one). A reference is comparable only
when it carries the provider's displayed account number
(`bankAccountReference`): Mizuho's does; SMBC's carries none; SBI Shinsei's
layout is unverified and stays unsupported (ADR 0004).

**Use in settlement review.** A proposal that names both sides of a settlement
candidate (`debitAccountSupportsCandidate`) becomes that candidate's primary
evidence and is shown on the ownership review as "both providers state the
same account". Amount and date remain a consistency check. What does not
change: the proposal sets no `ownerRef` and adds no ownership evidence
reference, so it cannot make a candidate eligible. Ownership is still
recorded by the operator on the ownership review, and the settlement is still
accepted through the existing `card-settlement.accept` lifecycle (INV07). No
candidate is accepted automatically. Whether an accepted relation needs its
own command, or stays evidence cited by the settlement decision, is decided
when the reader lands.

**Scope of this change.** No fixture shows the MyJCB block or a Vpass field,
so nothing that reads a page lands: the domain types, the bank-reference
reading, the rule and its tests with synthetic inputs. The reader, the
observation table (the next free migration number when it lands), the sweep
wiring and the review-page display wait for the round-4 shapes.

## Consequences

- **Sources.** MyJCB can supply the statement only if round 4 confirms the
  owner-reported block. Vpass is unknown until round 4; if no Vpass API carries
  a payment-account field, Vpass candidates keep amount and date only.
- **Banks.** Of the two debit adapters, neither can be matched today: SMBC's
  reference has no account number, and SBI Shinsei's `accountNo` layout is
  unverified. Mizuho references are comparable but Mizuho is not an adapter
  (its row ids are fingerprints), so a Mizuho proposal supports no candidate
  until Mizuho becomes one. The rule is useful for adapter banks only after
  SMBC's reference carries the provider's account number (a separate identity
  change, which ADR 0029 class c permits) or SBI Shinsei's layout is observed.
- **Short masks.** Uniqueness is judged against the accounts Kogane knows at
  the stated bank. A mask that shows few digits can match more than one of
  them (`ambiguous_accounts`, no proposal), and the proposal records how many
  digits were compared (`visibleDigitCount`) so the reviewer sees how strong
  it is. No minimum digit count is set before the mask pattern is observed.
- **False matches.** An account at the same bank that Kogane does not collect
  can share the visible digits with one it does. The rule cannot see it, so a
  unique match among known accounts is still only a proposal, and the
  operator, who knows which accounts exist, accepts or rejects it. This is the
  reason acceptance stays with the operator even when both providers agree.
- **Change of debit account.** Each statement carries its own statement of
  the account, so a change at the card issuer produces a proposal for the new
  account from the next statement on; earlier statements keep their own.
- **Storage.** The new observation adds provider page text (bank and branch
  names, a masked number) to CORE. It is class b/c content and follows the
  raw-evidence rules; nothing is written to logs but counts and codes.

## Verification

- `packages/domain/test/card-debit-account.test.ts` (synthetic inputs only):
  bank-reference reading for the Mizuho, SMBC and SBI Shinsei shapes and for
  unrecognised references; a unique match is proposed with the listed
  rationale codes; a branch code shown on both sides must agree; the same
  mask without the branch code is `ambiguous_accounts`; missing bank, missing
  or non-ASCII digits and a mask longer than the account are closed reasons;
  SMBC and SBI Shinsei references yield `no_comparable_bank_account`; an
  uncomparable account at the same bank blocks uniqueness; a proposal
  supports a matching settlement candidate and the candidate stays
  ineligible.
- `mise run //packages/domain:ci`.
- Not verified: whether the MyJCB block exists at all (owner-reported and
  read from JCB's public help, not observed in any fixture), its labels,
  bank/branch rendering and mask; any
  Vpass payment-account field; the relation between SBI Shinsei `accountNo`
  and a displayed account number. These wait for the round-4 observations.

## Amendment 2026-09-27: the observed shapes

- Status: accepted (merged 2026-09-28 in #335)
- Date: 2026-09-27
- Carried by:
  `packages/domain/src/myjcb-card-information.ts` (`readMyJcbCardInformation`),
  `packages/domain/src/card-debit-account.ts` (policy
  `card-debit-account-statement-v2`),
  `services/processor/src/card-debit-account-job.ts` (the
  `card_debit_account_sweep` lane),
  `services/processor/src/card-settlement-job.ts` (evidence on candidates),
  migration `0060_card_debit_account_statements.sql`,
  [card settlements: provider-stated debit accounts](../card-settlements.md#provider-stated-debit-accounts),
  [MyJCB source note](../sources/myjcb.md)
- Related: [ADR 0029](0029-data-classification-and-unkeyed-identity.md)
  (class d, amendment 2: the holder name is kept as displayed)

### Context

The round-4 observation this ADR waited for was made on 2026-09-27
(structure and counts only, no value recorded):

- **MyJCB.** The statement page (`detail.html?detailMonth=N`, confirmed month)
  has no 「カード・お振替情報」 or お振替口座 block. The debit account is under
  an `h3.hdg-H3` heading 「カード情報」 after the ledger grid, in
  `div.detail-lyt-02.border-01 > div.col-01 > table.table-data`, a table of
  vertical th/td rows: カード名称 (product name), カード発行会社 (issuer),
  金融機関名 (bank name, text), 支店名 (branch **name**, text; no branch code),
  科目・口座番号 (「普通 ####\*\*\*」 in shape: 普通 or 当座, a space, the
  **first** four digits, the last three masked with `*`), and 口座名義 (the
  holder's name, partly masked). The same table is on the
  ショッピングスキップ払い page (menu position 8).
- **Stored evidence.** The same table, with the same value shapes, is in the
  stored redacted HTML (`credit-detail-01.html`; three captures of it have
  identical digests). The redaction keeps body text, so the bank name,
  branch name, masked number and partly masked holder name are already in
  stored evidence.
- **Vpass.** None of the statement APIs (`web_meisai_top/v1`,
  `dropdownlist_init/v1`, `meisai_ans/v1`, `xt_seikyu/v1`) carries a bank,
  branch or debit-account field, for any of the seven cards (two bean
  families). The only account-looking keys, `webMeisaiTopK3Vo.accountNo`
  (fully masked) and `webMeisaiTopK3Vo.accountOvly` (one letter and three
  digits), are card-side identifiers.

Two assumptions of the decision above are wrong for MyJCB: the visible
digits are the leading ones, not the trailing ones, and the branch is a name,
not a code. The bank side was checked for branch names: no bank reference
(`mizuho-bank:ordinary:<code>:<account>`, `smbc-bank:ordinary-yen`,
`sbi-shinsei:<accountNo>`) carries one. The Mizuho account-list parser keeps
the provider's branch name in its observation `extra`, but only a synthetic
fixture shows its rendering, so whether it can equal MyJCB's rendering is
unobserved.

### Options considered

1. **Keep ADR 0032's rule and map MyJCB onto it.** Treat the four digits as
   trailing digits. Rejected: it would propose the wrong account whenever an
   account ends in the digits another begins with.
2. **Compare branch names with Mizuho's `extra.branchName`.** It would
   separate two accounts with the same leading digits. Rejected for now: the
   renderings have never been compared (ADR 0004), and Mizuho is not a debit
   adapter, so it would change no candidate.
3. **Prefix rule, bank by name through an explicit table, account type
   compared, branch carried but not compared (chosen).**

### Decision

- **Reader.** `readMyJcbCardInformation` finds the 「カード情報」 table by text,
  not by the observed class names, which are layout: the one heading element
  (h1-h6) whose text is 「カード情報」, then the first table after it, read by
  its th labels: the bank name, the branch name, the 科目 (普通 or 当座),
  exactly four ASCII leading digits and the number of `*` after them. It checks
  the labels of カード名称, カード発行会社 and 口座名義 and never reads their
  values: nothing uses them. The stored page keeps the holder name as displayed
  ([ADR 0029 amendment 2](0029-data-classification-and-unkeyed-identity.md#amendment-2-2026-09-27-person-names-are-kept-in-stored-evidence)).
  Any other shape is a closed refusal code, never a partial reading (INV05). The
  reader lives in `packages/domain` beside `readMyJcbStatementPage` and takes a
  parse5 tree, so the processor can use it; the collector does not need it,
  because the redacted page already stores the table.
- **Observation.** A new processor lane, `card_debit_account_sweep`, under
  `RECONCILIATION_ENABLED` and right before `card_settlement_sweep`, reads
  pages whose `myjcb-credit-statement-total` parse is published and writes
  one append-only `card_debit_account_statement` row per card, raw object and
  reader version (migration 0060): `read` with the displayed values, or
  `refused` with the code and no value. It is a table of its own rather than
  a new observation kind, so no parser, parser digest or observation union
  changes. The fact reference is `typed-claim`
  `card_debit_account_statement:<id>` at revision
  `reader:<reader version>`.
- **Rule** (policy `card-debit-account-statement-v2`). The displayed bank name
  resolves to a source id only through a table in code of the banks Kogane
  models (みずほ銀行, 三井住友銀行, SBI新生銀行, ソニー銀行, compared after NFKC
  and whitespace removal); anything else is `bank_not_resolved`. 普通 is
  `ordinary`, 当座 is `current`, anything else `account_type_not_resolved`.
  A relation is proposed when exactly one known account at the bank has the
  same account type and an account number that **starts with** the leading
  digits, and every known account at the bank is comparable. The rationale
  codes are `provider_stated_debit_account`, `bank_agrees`,
  `account_type_agrees`, `branch_not_compared`, `leading_digits_agree`,
  `unique_among_known_accounts`; `branch_code_agrees` and
  `trailing_digits_agree` are retired with the v1 policy. The display type
  names the mask direction (`leadingDigits`, `maskedDigitCount`) and drops
  `branchCode` and `maskedAccountNumber`, which MyJCB does not show.
- **Settlement sweep.** For each MyJCB candidate the sweep reads the reading
  of the page its statement total was parsed from and appends what the rule
  says about the candidate to `card_settlement_debit_account_evidence`:
  `supports`, `names_other_account` or `not_proposed` with the reason, only
  when that differs from the candidate's latest row. The candidate's facts
  and digest do not include it, so no candidate is duplicated or changed and
  eligibility is exactly as before (INV07). This settles the question left
  open above: the relation stays evidence cited beside the candidate, with no
  command of its own.
- **Vpass** is recorded as observed absent: no reader and no statement.

### Consequences

- MyJCB candidates carry evidence rows. With the bank references Kogane has
  today, a page naming an adapter bank is `no_comparable_bank_account`, and a
  page naming Mizuho can at most be `names_other_account`: nothing
  `supports` a candidate until an adapter bank's reference carries the
  displayed account number.
- The evidence is not shown on the review page: that needs a field in the
  published review contract and the web page, a later change.
- Branch names are stored and never compared, so two known accounts at one
  bank with the same four leading digits are `ambiguous_accounts`.
- The stored table adds the bank name, branch name, 科目 and four digits to
  CORE (ADR 0029 classes b/c); the holder name is not read, so it is not
  copied into CORE (the stored page keeps it as displayed, ADR 0029
  amendment 2). Logs and tick
  records carry counts only.

### Verification

- `packages/domain/test/card-debit-account.test.ts`: the bank-name table and
  account types; a unique prefix match is proposed with the listed codes; an
  account ending in the digits is not; two accounts sharing the prefix are
  ambiguous whatever their branch; the account type must agree; missing parts
  are closed reasons; the evidence outcomes and an unchanged candidate.
- `services/processor/test/card-debit-account.test.ts`: the reader on synthetic
  tables (values, every refusal, holder and card names never read); the table
  found by heading text and labels without class names; bank names with
  collapsed whitespace resolved after NFKC; the lane (one row per card and raw
  object, none for an unpublished page or on a re-run, refusals without values,
  bytes failing their digest refused as `raw_object_unreadable`, a key the table
  cannot hold never selected, append-only guards and the value check); the
  evidence trigger refusing a reading of another card; the sweep (a
  `names_other_account` row, no row appended for the same outcome, a new row for
  a changed one, the candidate's facts and eligibility unchanged,
  `no_comparable_bank_account` for a bank without comparable references).
- Not verified: the reader against a stored production page (the synthetic
  table mirrors the reported shape); whether Mizuho's branch-name rendering
  equals MyJCB's; the relation between the mask length and a bank's account
  number length.

## Amendment 2026-11-07: the review shows the evidence under the current reader

- Status: accepted (merged 2026-11-07 in
  [#1057](https://github.com/risu729/kogane/pull/1057))
- Date: 2026-11-07
- Carried by:
  `packages/application/src/query/card-settlements.ts`
  (`CARD_SETTLEMENT_DEBIT_ACCOUNT_SQL`),
  `packages/domain/src/card-settlement-review.ts`
  (`CardSettlementDebitAccountReview`,
  `CARD_SETTLEMENT_DEBIT_ACCOUNT_ABSENCES`),
  `packages/domain/src/myjcb-card-information.ts`
  (`CARD_INFORMATION_READER_VERSION`),
  `packages/observation-shared/src/card-settlement-contract.ts`,
  `apps/web/src/reconciliation-display.tsx`,
  [card settlements: provider-stated debit accounts](../card-settlements.md#provider-stated-debit-accounts)
- Related: [ADR 0081](0081-ui-parity-through-mcp.md) (every read the web UI
  offers is also an MCP read)

### Context

The 2026-09-27 amendment left the evidence off the review page. #1019
(merged 2026-11-07) put it there: each review of the `カード照合` list and
its API carries `debitAccount`, the candidate's newest
`card_settlement_debit_account_evidence` row under the current policy, or
`absent` with a closed reason (`source_has_no_debit_account_statement` for
Vpass, `evidence_not_recorded` otherwise), with the cited reading as
`statementRef`. It is evidence only: no blocker, owner or eligibility
changes (INV07). Two gaps remained in that read:

- **Reader version.** It joined the cited `card_debit_account_statement`
  reading only to print its `reader_version` in `statementRef`, and never
  required the current one. A reader-version bump writes new readings and
  leaves the old ones (append-only), and the evidence index is keyed by
  candidate, statement, policy and id, so a row built on an earlier reader's
  reading stayed the newest row under the policy and still showed as
  `supports` or `names_other_account`, even when the current reader refused
  the same page. The settlement sweep only ever cites readings under the
  current version (`STATEMENT_FOR_PARSE_SQL`), so the review disagreed with
  what the sweep would write today. The version constant lived in the
  processor, where the application layer cannot import it.
- **Refused pages.** The evidence trigger lets a row cite only a `read`
  reading, so a page whose table the lane refused never has a row, and the
  review said `evidence_not_recorded`, which hides the closed code the lane
  stored and reads as "not yet".

### Options considered

1. **Filter the reader version after choosing the newest row.** Rejected: a
   stale later row would hide a valid earlier row citing a current reading,
   and the review would say `evidence_not_recorded` while current evidence
   exists.
2. **A new `statement_refused` outcome.** Rejected: it changes the wire
   shape #1019 shipped (its outcomes and the `absent` invariant) for what is
   one more closed reason.
3. **Require the current reader version inside the newest-row choice, and
   surface a refused page as `absent` with the lane's own refusal code
   (chosen).**

### Decision

- `CARD_INFORMATION_READER_VERSION` moves to
  `packages/domain/src/myjcb-card-information.ts`, beside the reader; the
  `card_debit_account_sweep` lane, the settlement sweep and the review read
  the one constant.
- `CARD_SETTLEMENT_DEBIT_ACCOUNT_SQL` chooses, for each candidate a read
  returns, the newest row under the current policy whose cited reading has
  the current reader version: the version is a condition of the choice, so a
  later stale row neither wins nor hides an earlier current one. In the same
  read it takes the refusal code of the current reader's reading of the
  candidate's own statement page (the raw object its statement parse run
  read, for its card). Every step is a keyed lookup: the evidence index, the
  reading's primary key, the parse run's and artifact's keys and the unique
  `(raw_sha256, card_source_account, reader_version)` index.
- With no such row and a refused page, `debitAccount` is `absent` with the
  lane's code as `reason` (the closed set of migration 0060's `refusal_code`
  CHECK: the six `card_information_*` codes, `page_not_utf8`,
  `raw_object_unreadable`). The `absent` shape is #1019's: no statement
  reference, bank account or time. `evidence_not_recorded` now means no
  current row and no current refusal. An unknown code fails the read, as a
  malformed row does.
- The shared contract accepts exactly these `absent` reasons, and the page
  names each refusal in Japanese after 記録なし.

### Consequences

- After a reader-version bump the review shows `evidence_not_recorded` (or
  the refusal) until the lane rereads the page and the sweep appends a row
  citing the new reading; rows citing the earlier reading stay in the table.
- The plan and acceptance still never read the evidence; no blocker,
  eligibility or owner changes.
- No migration and no new outcome: clients that branch on `outcome` keep
  working, and a client that lists `absent` reasons must accept eight more.
- ADR 0081: the `カード照合` read has no MCP read yet. This amendment
  adds none; an MCP read of the review list wraps the same
  `queryCardSettlements`, so it carries this field as the page does.

### Verification

- `packages/application/test/card-settlement-query.test.ts`: a later row
  citing an earlier reader's reading neither wins nor hides an earlier current
  row, and on its own is `evidence_not_recorded` (fails on #1019's read); a
  page refused under the current reader is `absent` with its code; a refusal
  under an earlier reader, of another page or of another card's reading is
  not; an unknown refusal code fails the read; no blocker changes.
- `packages/application/test/card-settlement-review-scale.test.ts`: on the
  scaled store without statistics, the read's plan has no whole-store step
  and searches `card_settlement_debit_account_evidence_candidate` and
  `card_debit_account_statement_object`.
- `apps/web/test/card-settlement-contract.test.ts` and
  `card-settlement.browser.test.ts`: the contract accepts the refusal codes
  as `absent` reasons and refuses them as rule reasons or invented codes; the
  page shows a refusal's text.
- This changes what the read returns on purpose, but only for rows citing an
  earlier reader's reading and for candidates without a row. Wherever every
  cited reading is current it must return #1019's rows:
  `services/processor/test/card-settlement-scale.test.ts` runs the sweep and
  appends rows of both policies over random stores (one card's pages refused
  on some seeds) and the scaled store, and compares the read with #1019's
  text, frozen in
  `packages/application/test/card-settlement-debit-account-legacy-sql.ts`,
  for every candidate.
- `services/processor/test/card-debit-account.test.ts`: the refusal codes the
  review accepts are exactly the set migration 0060's `refusal_code` CHECK
  admits. `card-settlement-query.test.ts` also shows a current row winning
  over a refusal of the candidate's own page.

## Amendment 2026-12-11: only accounts in the card's issuing currency

### Context

The rule proposes a debit account only when every known account at the stated
bank is comparable. SMBC holds the owner's yen deposit and a foreign-currency
deposit (`smbc-bank:ordinary-foreign-aud`, ADR 0118). The AUD reference carries
no account number, so it is `reference_unrecognised`, and a unique yen match at
SMBC was `uncomparable_account_at_bank` while the AUD account was known
([manual decision lanes §2.5](../plans/2026-12-manual-decision-lanes.md)).
Every MyJCB card that names SMBC got no `supports` evidence for that reason
alone.

The owner decided (2026-12-11 15:19 UTC, in Japanese:
"外貨口座から引き落とされるわけないだろ 特殊なglobal
passとか除いて発行国の通貨としてしまっていいと思う", "a card is never debited
from a foreign-currency account; except special cards such as GLOBAL PASS, treat
it as the issuing country's currency").

### Decision

- Each card source with a debit-account statement has an issuing currency
  (`CARD_ISSUING_CURRENCY`: MyJCB, `JPY`). A card that pays from
  foreign-currency accounts, as GLOBAL PASS does, has no statement here; it
  would get its own entry, not this default.
- A bank reference carries the currency its reference states
  (`BankAccountReference.currency`): SMBC's `smbc-bank:ordinary-yen` is `JPY`
  and `smbc-bank:ordinary-foreign-<code>` that currency; Mizuho's ordinary
  reference is `JPY`; Sony Bank's `sony-bank:deposit:<CCY>` is that currency.
  Any other reference (SBI Shinsei's provider account id, an unrecognised one)
  states none: `null`, never read as a currency.
- The rule compares only the accounts at the stated bank whose currency is the
  card's issuing currency or unknown. An account in another currency neither
  matches nor makes a match uncomparable. An account of unknown currency still
  counts, so an unrecognised reference still blocks uniqueness.
- The policy is `card-debit-account-statement-v4`. The bump changes the
  settlement sweep's gate policy, so the next pass records v4 evidence for
  each candidate it derives again: the one that stands for each current pair
  of statement and debit (ADR 0138). v3 rows stay as history and the reads
  show only the current policy's rows, so a candidate the pass does not derive
  again (its statement or debit changed since, a withdrawn one, a stale copy)
  shows `evidence_not_recorded` from then on, as after a reader-version bump.
  Until the pass completes, every candidate shows it.

### Consequences

- A MyJCB card that names SMBC, paid by a debit whose parse kept the request's
  account context, can now get `supports`: the yen deposit is the only
  account compared. Historical SMBC debits without that context stay
  uncomparable.
- Uniqueness is still among the accounts Kogane knows; acceptance stays with
  a person (INV07).

### Verification

- `packages/domain/test/card-debit-account.test.ts`: the references' currencies;
  an SMBC yen match beside the AUD account is proposed; a comparable account in
  another currency with the shown digits is not a match; an account of unknown
  currency still makes the match `uncomparable_account_at_bank`.
- `services/processor/test/card-debit-account.test.ts`: with the AUD source
  account known, the sweep's pass keeps SMBC `supports` and appends no
  `uncomparable_account_at_bank` row.
