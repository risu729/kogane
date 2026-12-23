# ADR 0139: The owner records each card's debit account, with a due-date period, and the record authorizes automatic settlement

- Status: accepted (merged 2026-12-11 in
  [#1939](https://github.com/risu729/kogane/pull/1939)); the design was chosen
  by the owner (2026-12-11 16:39 UTC); the
  [read amendment](#amendment-2026-12-11-the-read-answers-from-the-owners-setting-first)
  is accepted (merged 2026-12-11 in
  [#1940](https://github.com/risu729/kogane/pull/1940)); the
  [form amendment](#amendment-2026-12-11-the-page-plans-a-setting)
  is accepted (merged 2026-12-11 in
  [#1941](https://github.com/risu729/kogane/pull/1941)); the
  [rule amendment](#amendment-2026-12-12-rule-card-settlement-auto-v1-accepts-what-a-setting-covers)
  is accepted (merged 2026-12-12 in
  [#1965](https://github.com/risu729/kogane/pull/1965))
- Date: 2026-12-11
- Decided by: the owner, 2026-12-11 15:19 UTC (asked for it), 16:39 UTC (chose
  the recommended design: a setting authorizes automatic settlement and stands
  in for the per-debit account-number check) and 16:40 UTC (the number of
  accounts is read, not assumed); the storage and command details below were
  decided by an agent on merit
- Carried by:
  `packages/storage-d1/migrations/core/0126_card_debit_account_settings.sql`,
  `packages/domain/src/card-debit-account-setting.ts`,
  `packages/application/src/operations/card-debit-account-target.ts`,
  `services/processor/src/card-debit-account-commands.ts`,
  `packages/storage-d1/src/core/operations.ts` (`card-debit-account:` revision),
  `packages/application/src/delegation/contract.ts` (`DECISION_FAMILIES`),
  [change lifecycle](../change-lifecycle.md#card-debit-account-setting-kinds-migration-0126),
  [card settlements](../card-settlements.md#per-card-debit-account-settings)
- Relates to: [ADR 0034](0034-card-settlement-automation-prerequisites.md) (the
  automatic lane this feeds), [ADR 0032](0032-provider-stated-debit-accounts.md)
  and [ADR 0114](0114-card-debit-account-answer.md) (what providers state and
  the answer read), [ADR 0133](0133-processor-account-connection-reviews.md)
  (the login's account list)

## Context

On 2026-12-11 the owner found too many undecided card settlement candidates
(14:56 UTC:
「未判断の候補多すぎる。そもそも自動でマッチするのがもっと多くなるようにできないのか」,
"too many undecided candidates; can't more of them match automatically?"). ADR
0034's automatic settlement lane exists only as a shadow evaluator
(`assessSettlementAutomation`): it needs an owner-authorized scope per card and
bank account, and per candidate the debit's own account number.

Which bank account pays a card is not something every card company states.
MyJCB's card information page shows the bank, branch, account type and the first
four digits of the number (ADR 0032); Vpass shows nothing. No source gives a
period: a reading says what the provider showed on a capture date. The owner
asked (15:19 UTC): 「これがカード会社の情報からわかるんじゃないのって
わかんないなら多分techoに記録してるので設定できるmcp/画面を追加してそれを元にって感じ？で
期間は指定できるようにね」 ("can't the card company's information tell this? If
not, I probably keep it in my notes, so add an MCP tool and a screen to set it
and work from that, and let me give a period").

Only two bank adapters produce settlement candidates, SMBC and SBI Shinsei
(migration 0052). An SMBC yen debit names its account by number only when
its parse kept the request context; older debits carry none, and ADR 0034
forbids filling a number from another capture. SBI Shinsei's reference is the
provider's account id, whose relation to the displayed number is unverified.

## Options considered

1. **A relation with a period** (`entity_relations`, card to bank, through
   `relation.accept`). No new change kinds. Rejected: a new relation kind
   rebuilds the heavily referenced `entity_relations` CHECK; the current row
   is the newest decision per (kind, from, to), so a card that pays from A,
   then B, then A again cannot keep both A periods; overlap across triples
   still needs its own check.
2. **Take the account from the card company only.** Rejected: Vpass states
   none, MyJCB states four digits, and neither states a period.
3. **An owner-recorded setting per card with a due-date period, written
   through the change lifecycle** (chosen). The card company's statement is a
   pre-fill hint the owner confirms.

## Decision

### The setting

`card_debit_account_settings` (CORE 0126) is append-only, one row per
revision of a setting:

| Column | Meaning |
| --- | --- |
| `setting_id` | `cdas_` and a SHA-256 of the recording operation |
| `revision` | 1 records it; a later one ends or withdraws it |
| `action` | `record`, `end` (sets or moves the last due date) or `withdraw` (it was wrong) |
| `card_account_id` | a resolved Vpass or MyJCB card account (mapping role `card-statement`, or `card-statement-aggregate` for a MyJCB connection root) |
| `bank_account_id` | a resolved deposit account |
| `valid_from`, `valid_to` | the first and last covered **payment due date**, inclusive civil dates in Asia/Tokyo; `valid_to` null is open |
| `decision_revision_id` | the decision (`card-debit-account-setting:<id>`, at the same revision) |

The period is by due date because that is the date every settlement
candidate states: a statement with no valid due date produces no candidate.
A setting's live revision is its newest unless that is a withdrawal
(`current_card_debit_account_settings`). A correction is a withdrawal and a
new record. The triggers refuse what the planner refuses, so no writer can
store it otherwise: a broken revision chain, a decision that is not the
row's, and two live settings of one card whose periods share a due date.

A bank account whose references state a currency must be in the card's
issuing currency (JPY for Vpass and MyJCB; the owner, 15:19 UTC, ADR 0032
amendment 2026-12-11); one that states none (SBI Shinsei) is admitted.

### Writing it

Three change kinds, one new decision family `card-debit-account`:
`card-debit-account.record`, `.end` and `.withdraw`
([change lifecycle](../change-lifecycle.md#card-debit-account-setting-kinds-migration-0126)).
They go through plan, approve and commit like every decision (ADR 0081: the
screen and MCP call the same service). An MCP client's approval of a setting
counts like the operator's (decided on merit under the owner's 2026-11-07 rule
that the MCP client acts as itself with the operator's authority, ADR 0084).
Every plan pins `card-debit-account:<card>`, the number of setting rows that
name the card, so plans for one card are serialized.

### Reading and using it (later slices)

These are decided now and land in their own PRs, each with its amendment:

1. **Read and screen.** `kogane.card-settlements.debit-accounts` gains each
   card's settings and answers from the setting covering the latest due date
   first; the カード照合 page gets a 設定 section with history and a form. When
   MyJCB's readings support one bank account and no setting covers the root,
   the read offers it as a suggested setting; the four digits are unique only
   among collected accounts, so this is a hint the owner approves, never a
   setting by itself.
2. **Shadow counts.** The setting becomes ADR 0034's
   `SettlementAutomationScope` in a shadow adapter that only counts
   `would_accept` and each blocker.
3. **The rule.** The owner chose (16:39 UTC) that a setting **authorizes**
   automatic settlement for its card and period, and
   **stands in for the per-debit account-number check** where the bank source
   does not name one account by number. The owner added (16:40 UTC) that this
   must not assume how many accounts a login holds:
   「つまり、口座が何個あるかも取るべきってことね。1つしかないときは自動でやっていいし、2つ以上あってどっちかわからないならどうしようもない、みたいな」
   ("so the number of accounts must be read too: with exactly one, do it
   automatically; with two or more and no way to tell which, nothing can be
   done"). Each evaluation reads the newest ADR 0133 connection review of the
   debit's login. The substitution holds only while that review is current and
   lists exactly one account the debit's source account can mean (for SMBC: one
   yen ordinary account); otherwise the candidate stays
   `bank_account_number_missing`, manual. A debit that carries its own number is
   still compared by number. Ownership is still checked per candidate. MyJCB's
   stated account that names another account conflicts with the setting and
   blocks. Ending, withdrawing or correcting a setting withdraws the rule's own
   acceptances whose due date no longer falls in a live setting, unless a person
   decided that candidate later (decided on merit; ADR 0034 requires a
   withdrawal path).

The ownership default (ADR 0082) for the card and bank account a setting
names is applied by the record plan in the rule's slice, before any sweep and
never inside an acceptance (the 2026-12-04 decision for ADR 0034's lane). Until
then a setting changes no candidate.

## Consequences

- The owner can record what their notes say today; nothing reads it yet, so
  this slice changes no candidate, balance or answer.
- Adding the kinds rebuilt the four command tables (0071's pattern plus 0106's
  rowid guards). `instrument_temporal_acceptances` (0079) references
  `operation_receipts`; it holds no row in production, and a store that had
  one would fail the migration on the foreign key rather than lose the row.
- The expected-revision check (`REVISION_OF`) names
  `card_debit_account_settings`, so every commit and approval of any kind
  needs 0126 applied. The release applies CORE migrations before it uploads
  the Workers ([CI/CD](../ci-cd.md)), and a test that commits on an older
  schema (`instrument-temporal.test.ts`) applies the later migrations first.
- A card replaced with a new token is a new card account and needs its own
  setting.
- Overlap is refused, not resolved: changing banks is an `end` of the old
  setting and a `record` of the new one.

## Verification

- `packages/storage-d1/test/card-debit-account-settings-migration.test.ts`:
  0126 keeps every row, index, trigger and foreign key of the four command
  tables and every other object, admits exactly the three kinds, and rolls
  back whole when the temporal journal cites a receipt.
- `services/processor/test/card-debit-account-setting.test.ts`: record, end
  and withdraw through plan, approve and commit on a migrated store; the
  planner's refusals; two plans read at one card revision where only the
  revision stops the second; and the table's triggers.
- The decision-family gate tests (`packages/application`, `services/app`,
  `services/processor`) list the fourth family.

## Amendment 2026-12-11: the read answers from the owner's setting first

- Status: accepted (merged 2026-12-11 in
  [#1940](https://github.com/risu729/kogane/pull/1940))
- Decided by: the owner chose the slice (2026-12-11 15:19 UTC: settings the
  owner records through MCP and a screen, which the answer uses); the shapes
  below were decided by an agent on merit
- Carried by: `packages/domain/src/card-debit-account-answer.ts`,
  `packages/application/src/query/card-debit-accounts.ts`,
  `packages/observation-shared/src/card-debit-accounts-contract.ts`,
  `apps/web/src/card-debit-accounts.tsx`,
  [card settlements](../card-settlements.md#debit-account-per-card),
  [agent API](../agent-api.md#each-cards-debit-account)

This is slice 1's read half; the form that plans `record`, `end` and
`withdraw` from the page, and the MyJCB suggestion beside it, are the next PR.

- **Rule `card-debit-account-answer-v2`.** The answer's bases are
  `owner-setting`, `provider-stated`, `accepted-settlement`, in that order. A
  live setting whose period covers the latest statement's due date answers,
  naming its bank account and that account's first CORE source reference (the
  form every other basis names an account in). The owner keeps the setting
  from their own notes, so it outranks what Kogane infers; where the provider's
  last named account, or an accepted settlement debited on or after the
  setting's first due date, is an account the setting's bank account does not
  hold, the answer says so (`setting_differs_from_provider`,
  `setting_differs_from_settled`) and the page shows it as a warning. An
  earlier settlement paid a due date before the setting, so a change of bank
  is not flagged; a provider reading captured before the change is, until the
  provider's page is read again (it states the account as of its capture). A
  card whose latest statement has no readable due date, or a setting whose bank
  account has no current mapping, is answered by the next basis.
- **Upcoming bills line.** An owner-setting answer is placed on its bank
  account entity's line whenever the reported state lists any of that
  entity's references, whichever reference the answer names first.
- **Per card.** Settings name a CORE card account, so they are listed under
  every card entry whose latest statement resolves to that account (a new
  Vpass ordinal resolved to the same card shares them). Each setting's newest
  revision is listed, withdrawn ones too, so the page shows the history the
  owner wrote. Settings of card accounts no listed entry resolves to are
  listed apart (`otherSettings`), so a setting is never invisible.
- **Bound.** At most 500 settings are read (`settingsMax`). Past that the read
  says so (`settingsTruncated`) and lists and uses none: an answer from part of
  the settings could miss the one that covers a card. Settings are written by
  hand, a few per card, so the bound is far away.
- **Upcoming bills.** `owner-setting` is a known answer (`since` is the
  setting's first covered due date), shown like a stated one.
- The schema version is `kogane-card-debit-accounts-v2`; MCP clients take the
  new shape as is (the owner's 2026-11-22 rule: MCP shapes may change without
  compatibility).

Verification: `packages/domain/test/card-debit-account-answer.test.ts` (the
covering setting, inclusive bounds, the next basis outside it, both codes);
`packages/application/test/card-debit-accounts-contract.test.ts` (random
settings, live and withdrawn, through the service and the wire contract);
`packages/observation-shared/test/card-debit-accounts-contract.test.ts`;
`services/processor/test/card-debit-accounts.test.ts` (a setting recorded and
withdrawn through the command lifecycle answers and stops answering);
`packages/application/test/card-upcoming-bills.test.ts`; and the page's
browser test.

## Amendment 2026-12-11: the page plans a setting

- Status: accepted (merged 2026-12-11 in
  [#1941](https://github.com/risu729/kogane/pull/1941))
- Decided by: the owner asked for a screen (2026-12-11 15:19 UTC:
  「設定できるmcp/画面を追加して」, "add an MCP tool and a screen to set it");
  the form below was decided by an agent on merit
- Carried by: `apps/web/src/card-debit-account-forms.tsx`,
  `apps/web/src/card-debit-accounts.tsx`,
  `packages/application/src/query/card-debit-accounts.ts`
  (`CARD_DEBIT_BANK_ACCOUNTS_SQL`),
  [card settlements](../card-settlements.md#per-card-debit-account-settings)

This completes slice 1.

- **Choices.** The debit account read lists `bankAccounts`: every resolved
  deposit entity (`identified` or `provider-local`) with its label and CORE
  source references, at most 500 references (`bankAccountsTruncated` lists
  none past that). The page offers those whose references state no currency
  other than the card's issuing currency, as the planner checks it; the planner
  checks the account again, its mapping roles included. An MCP client reads
  the same list to find a `bankAccountId` for `kogane.command.plan`.
- **Forms.** Under each listed card whose CORE account is known, the page plans
  `card-debit-account.record` (bank account, first and last due date, the last
  optional, and a reason), and under each of its live settings `.end` (a new
  last due date) and `.withdraw`; a setting in `otherSettings` offers no form. A
  plan opens the confirmation screen, as every decision does. The page compares
  the plan's pinned card revision with the setting rows it shows (the sum of
  each setting's newest revision) and refuses one made on another; it reads the
  list again then. No form is offered past the settings bound or without the
  command feature; past the bank bound only the record form is not. The
  upcoming-bills view skips the bank choices it does not use.
- **The MyJCB suggestion.** When the provider's last naming reading names one
  account and no setting answers the card, the record form shows that account
  with a button that selects it. It never records anything by itself: the
  visible digits are unique only among the accounts Kogane collects. The first
  due date starts at the newest statement's due date.
- Limits: the confirmation screen names the change kind, the card it pins and,
  for a record or an end, the bank account's entity id (`account:<id>`), not
  the account's label or the period; the owner confirms those on the form.

Verification: `apps/web/test/card-settlement.browser.test.ts` (record with the
suggestion and the currency filter, end refused on another revision, withdraw,
no form past a bound or without commands, distinct form ids for two cards of one
account); `services/processor/test/card-debit-accounts.test.ts`
(the choices are the deposit accounts only);
`packages/observation-shared/test/card-debit-accounts-contract.test.ts`.

## Amendment 2026-12-11: shadow counts of what the settings would settle

- Status: accepted (merged 2026-12-12 in
  [#1946](https://github.com/risu729/kogane/pull/1946))
- Decided by: slice 2 above (the owner chose the design 2026-12-11 16:39 UTC
  and the account count rule 16:40 UTC); the shapes below were decided by an
  agent on merit
- Carried by: `packages/domain/src/card-setting-automation.ts`,
  `packages/application/src/query/card-setting-automation.ts`,
  `packages/observation-shared/src/card-setting-automation-contract.ts`,
  `services/app/src/read-tools.ts` and `card-debit-accounts-api.ts`
  (`view: "automation"`),
  [card settlements](../card-settlements.md#shadow-counts),
  [agent API](../agent-api.md#what-the-debit-account-settings-would-settle)

This is slice 2. The debit account read gains a view, `automation`
(`?view=automation`), that counts what the rule would do, under policy
`card-setting-automation-shadow-v1`, and accepts nothing.

- **The unit is a card statement**, not a candidate: a card (resolved account,
  else its source reference) and a month, counted once as settled, not covered
  by a live setting, or assessed. Duplicate candidates of one pair (statement,
  bank key) never count twice; a pair stands for its newest current undecided
  candidate.
- **The setting decides which debits compete** (the peer rule of slice 3,
  decided now): a pair whose debit is not in the setting's bank account is not
  the card's debit by the owner's own statement, so it neither competes nor
  blocks. Without any in-scope pair the statement is `bank_account_not_set`.
  A debit still competes across statements: one that also matches another card
  or month's current candidate blocks (`debit_has_multiple_statements`), unless
  a decision rejected or withdrew that pair.
- **The account count is read** from the connection reviews (16:40 UTC): a
  debit reference that names a scope (SMBC's `smbc-bank:ordinary-yen`) means
  one account only while the current, evidence-eligible confirmed reviews that
  pin it pin no other account of its currency or of an unread currency;
  `bank_account_review_missing` without such a review, `bank_account_not_single`
  with more. A reference that names one account (a number, a provider's own
  account id) means one account by itself. ADR 0034's v1 assessment, which
  needed the bank's number in the scope, is not used: a setting names the bank
  account entity.
- **The other checks are ADR 0034's**: current statement and debit
  (`card_settlement_readiness`), recorded ownership in the flags and in the
  candidate's facts, an unallocated debit that no other writer holds
  (`claim_available`, ADR 0054), a debit row whose identity the acceptance
  writer admits (ADR 0054; the cited rows of the pairs in the settings' bank
  accounts, in one read), no rejection or withdrawal of the pair, and no
  MyJCB statement naming another account on any undecided candidate of the
  pair (closed codes in
  [card settlements](../card-settlements.md#shadow-counts)).
- **Completeness is said, not assumed**: `candidateSetComplete` reports whether
  the settlement sweep's last pass ended clean at the current CORE revision
  and the newest card information reading (off the ledger, in the sweep's
  gate policy).
  The rule's lane checks it before writing; the shadow gives its verdicts
  either way, so a moving store does not hide every other blocker.
- **Bounded, on demand**: at most 1,000 candidates (the settings' cards' and
  those sharing a statement key or a bank key) and 500 settings are read;
  past either nothing is assessed. The grant must allow 1,000 rows.

Limits: a review pins the accounts the direct capture shows; MoneyForward rows
matching none of them are not recorded on the review, so an account only
MoneyForward lists does not make a login's count more than one. Recording that
count is left to the rule's slice. Ownership is still missing for most
candidates until the rule's record plan applies the ADR 0082 owner default
(done by the
[amendment of 2026-12-12](#amendment-2026-12-12-a-record-applies-the-owner-default-to-its-card-and-bank-account)
for settings recorded from then on).

Verification: `packages/domain/test/card-setting-automation.test.ts` (the
verdict and its closed order, the peer rule, stale debits not competing);
`packages/application/test/card-setting-automation.test.ts` (the account count,
a held debit); `services/processor/test/card-setting-automation.test.ts` (on the
complete CORE schema: not covered, blocked by ownership, competition and an
unreviewed scope reference, would accept once the competitor is rejected, a
rejected pair, completeness at the newest reading, the grant; the read writes
nothing; every answer passes the wire contract);
`services/app/test/card-debit-accounts-api.test.ts` (route and tool alike,
graded before reading).

## Amendment 2026-12-12: a record applies the owner default to its card and bank account

- Status: accepted (merged 2026-12-12 in
  [#1948](https://github.com/risu729/kogane/pull/1948))
- Date: 2026-12-12
- Decided by: the decision above ("The ownership default (ADR 0082) for the
  card and bank account a setting names is applied by the record plan in the
  rule's slice, before any sweep and never inside an acceptance"); the checks
  and shapes below were decided by an agent on merit
- Carried by: `packages/application/src/operations/card-debit-account-target.ts`
  (`cardSettingOwnerDefaults`, `cardSettingOwnerDefaultGuard`),
  `services/processor/src/card-debit-account-commands.ts`,
  [ADR 0082, amendment 2026-12-12](0082-owner-default-ownership.md#amendment-2026-12-12-a-debit-account-setting-applies-it-too),
  [change lifecycle](../change-lifecycle.md#card-debit-account-setting-kinds-migration-0126)

### Context

A setting changes no candidate while either side lacks an owner: the
settlement's ownership check needs the card account's `liable_party` and the
bank account's `beneficial_owner` to name the same party, and most accounts
had neither. The shadow counts showed `ownership_not_established` on most
covered statements. ADR 0082 applies the owner default one account and role at
a time, through an ownership review tied to one settlement candidate; the
owner records a setting once per card.

### Options considered

1. **One ownership review per account, as today.** Each is a plan, an approval
   and a commit tied to a candidate of that account; a card with no current
   candidate cannot be defaulted at all. Rejected: the decision above put it in
   the record plan.
2. **The record plan applies it where ADR 0082's checks pass (chosen).** The
   owner's one approval of a setting carries the default for the two accounts
   it names, with the same checks ADR 0082 makes.
3. **The rule applies it at acceptance.** Rejected by the decision above (and
   the 2026-12-04 decision for ADR 0034's lane): an ownership judgement is
   never made inside an acceptance.

### Decision

- A `card-debit-account.record` plan judges each side: the card account as
  `liable_party`, the bank account as `beneficial_owner`. A side is applied
  when ADR 0082's checks pass on **every** current mapping of the account (at
  most 100): no ownership claim of either role recorded on the account
  (accepted, rejected or dated), no `contradicts` relation touching the
  account or its references, and a mapping role and status the owner-default
  scope admits (a card statement or a card connection root for the card; an
  individually scoped deposit for the bank account). A side that fails any
  check is left as it is: a recorded judgement always wins, and the plan says
  nothing more about it (the card-ownership read gives its blockers).
- The plan pins `ownership:<role>|<account>` at its revision for each side it
  applies, and lists those targets with `party:owner`. The commit judges the
  sides again and writes nothing when a side it pinned no longer passes (a
  side it did not pin is never applied, even one that passes by then); its
  reservation repeats the checks (the accounts still map exactly the
  references the commit judged, each still passing), so a claim of the other
  role, a contradiction or a remapping recorded after that judgement and
  before the batch also writes nothing. When a pinned side no longer passes,
  the commit answers `stale_context` with the pins in which the plan differs
  from a fresh plan, and marks the plan `stale`.
- Each applied side is a decision revision (`accept`, method `manual`, the
  committing principal and operation) and an accepted relation from
  `account:<id>` to `party:owner`, valid with no dates, citing
  `card-debit-account-setting:<id>` and the owner-default marker
  `ownership-declaration:owner-default-v1:<role>:<date>` with the commit's day
  in Asia/Tokyo. The receipt's result lists them as `ownerDefaults`.
- An applying plan's outbox target is `identity-projection` and it invalidates
  the relations, card settlements and card-ownership reads, as an ownership
  review does; a record that applies nothing keeps `agent-notify`. The
  confirmation page runs the ownership review's own checks only for a
  relation decision, so such a plan is approved as any setting is, on the
  server's pins.
- Ending or withdrawing a setting takes no owner back. A default recorded by
  mistake is corrected as ADR 0082 says: `relation.reject` and an explicit
  claim.

### Consequences

- After the next settlement sweep, candidates of the setting's card and bank
  account carry `ownership: established-same` and the shadow counts stop
  reporting `ownership_not_established` for them.
- Settings recorded before this amendment applied no default; their accounts
  are defaulted through ADR 0082's review, or by recording the next setting.
- The page's form and an MCP client plan the same kind; neither offers a
  choice to skip the default, because the owner decided the setting carries it.

### Verification

`services/processor/test/card-debit-account-setting.test.ts`: a record applies
both sides with their decision, marker and pins, and the next record on the
same bank account only the card; a withdrawal takes no owner back; a claim of
the other role or a contradiction leaves a side as it is; a card connection
root and a provider-local deposit are admitted; a contradiction recorded
between plan and commit writes nothing and answers `stale_context`; a claim
recorded after the writer judged and before its batch is refused by the
reservation; the reservation term turns false when a claim of the other role
appears.
`services/processor/test/card-setting-automation.test.ts`: after the sweep,
the settings' defaults hold and the statement would be accepted once its
competitor is rejected.

## Amendment 2026-12-12: a candidate stands for its statement key's statement

- Status: accepted (merged 2026-12-12 in
  [#1963](https://github.com/risu729/kogane/pull/1963))
- Date: 2026-12-12
- Decided by: an agent on merit (a correction of the shadow counts above,
  policy `card-setting-automation-shadow-v2`, was
  `card-setting-automation-shadow-v1`)
- Carried by: `packages/application/src/query/card-setting-automation.ts`
  (`statementsOfCandidates`, the decided set),
  `packages/domain/src/card-setting-automation.ts` (the policy),
  [card settlements](../card-settlements.md#shadow-counts)

### Context

The settlement sweep fixes a candidate's card account in its facts as it
resolves it when it proposes. A statement proposed before identity resolved
its account, and again after, has candidates naming its source account and
candidates naming its card account. Read from the facts alone ("a card
(resolved account, else its source reference) and a month", above), the
first kind was a second statement of every debit both matched: it can never
be accepted (no owner), yet it stayed current and blocked the card's
statement as `debit_has_multiple_statements`. Production on 2026-12-12: 21
of 28 assessed statements were blocked so.

### Options considered

1. **Leave the view; remove the unresolved candidates from the store.** The
   sweep can propose before identity runs for timing reasons, but also before
   an owner maps an account that identity could not resolve; each such
   mapping would leave another twin. Not enough alone (the sweep's wait and
   the removal of stale twins are separate, later changes).
2. **Count only candidates whose ownership is current as competitors.**
   Rejected: a statement whose owner is simply not recorded yet still
   competes for a debit; only a statement that a later candidate of the same
   key stands for is a duplicate.
3. **Read the statement from the statement key** (chosen): one provider
   account's statement of one month is one statement, whatever card account
   the facts of each of its candidates name.

### Decision

- A candidate stands for the statement of its statement key
  (`card_statement_facts.statement_key`): the one the key's newest candidate
  with a resolved card account names, else the one its newest candidate
  names. Keys the same card account resolves are still one statement; an
  unresolved candidate on another key stays a statement of its own.
- A rejection or withdrawal of a candidate naming a card account retires, as
  a debit's competitor, that statement's candidates on the bank key naming
  that account or naming none; one of a candidate naming none retires only
  those naming none. A decision on a candidate proposed before the account
  was resolved never retires those proposed after, and an unresolved twin
  never keeps a rejected statement competing.
- Readiness is read per (statement, own card account, bank key), so every
  verdict still reads a union of groups and equals reading every candidate's.

### Consequences

The shadow counts no longer block a statement on its own earlier, unresolved
proposal. A statement key whose provider account identity later resolves to
another card account (a remapping) is one statement, assessed under the
newest of its cards that has a setting. The rule slice reuses this
assessment.

### Verification

`packages/application/test/card-setting-automation.test.ts`: an unresolved
candidate on the resolved one's key counts no other statement, on another
key one; a decision on the unresolved candidate of a competing statement
leaves it competing, one on its resolved candidate retires it; on random
stores sharing statement keys, with settings for one or both cards, the
readiness the read takes gives the answer reading every candidate's would.

## Amendment 2026-12-12: rule `card-settlement-auto-v1` accepts what a setting covers

- Status: accepted (merged 2026-12-12 in
  [#1965](https://github.com/risu729/kogane/pull/1965))
- Date: 2026-12-12
- Decided by: slice 3 above (the owner chose that a setting authorizes
  automatic settlement, 2026-12-11 16:39 UTC, and that the account count is
  read, 16:40 UTC; withdrawal of the rule's own acceptances was decided on
  merit there); how the lane reads, writes and withdraws was decided by an
  agent on merit
- Carried by: `services/processor/src/card-settlement-auto.ts` (the
  `card_settlement_auto` lane),
  `services/processor/src/card-settlement-commands.ts` (`cardSettlementWrites`,
  the guarded writer with a `rule` author),
  `packages/application/src/query/card-setting-automation.ts`
  (`assessCardSettingAutomation`, the scoped candidates read),
  `packages/domain/src/card-setting-automation.ts`
  (`CARD_SETTLEMENT_AUTO_POLICY`),
  `packages/storage-d1/migrations/core/0129_card_settlement_auto_cursor.sql`,
  `packages/storage-d1/migrations/core/0130_balance_statement_period_index.sql`
  and `packages/read-model/src/card-settlement-readiness.ts`
  (`ready_statement_captures` by that index),
  [card settlements](../card-settlements.md#automatic-acceptance),
  [ADR 0034, amendment 2026-12-12](0034-card-settlement-automation-prerequisites.md#amendment-2026-12-12-the-acceptance-lane),
  [ADR 0001, amendment 2026-12-12](0001-domain-axes.md#amendment-2026-12-12-card-settlement-auto-v1-accepts-card-settlements)

### Context

The shadow counts (above) said, on 2026-12-12 after
[#1963](https://github.com/risu729/kogane/pull/1963), that 24 of 28 assessed
card statements would be accepted under the owner's ten settings, and each
still waited for a person. Slice 3 decided that a setting authorizes their
acceptance. ADR 0034 left what such a lane must do: record a rule decision
under a versioned policy, reuse the guarded settlement writer, keep manual
decisions, support withdrawal, and never fabricate a human approval.

### Options considered

1. **Plan and commit each acceptance through the change lifecycle under a
   rule principal.** Rejected: an approval stands for a person's or an MCP
   client's consent; a rule would approve its own plan, which is the
   fabricated receipt ADR 0034 forbids.
2. **A Processor lane that assesses the whole store every tick.** Rejected:
   the assessment reads every candidate of the settings' cards, a growing
   table, on a schedule (AGENTS.md: a scheduled statement reads in proportion
   to what changed).
3. **A Processor lane that assesses what changed and writes `rule`
   decisions through the same guarded writer (chosen).**

### Decision

- **What it accepts** is exactly what the shadow counts call
  `would_accept`: a card statement a live setting covers by its due date
  whose one in-scope pair passes every check, by that pair's newest current
  undecided candidate. It writes nothing while the settlement sweep's
  candidate set is not complete (its last pass did not end clean at the
  current CORE revision and the newest card information reading): a
  competitor not proposed yet would be missed.
- **How it writes**: each acceptance is one batch through the settlement
  writer (`cardSettlementWrites`, the writer `card-settlement.accept` uses).
  The batch starts with a `rule` decision under
  `rule:card-settlement-auto-v1`, reason naming the policy and the setting,
  and no operation; every later statement of the batch is guarded by that
  decision row, so the batch writes all or nothing. The commit row has the
  rule as principal, no operation id, and the decision id's digest. The
  decision is written only while, at that moment: the candidate is still
  proposed at the revision read and every readiness flag of the manual
  acceptance holds; the setting that covered it is still live, of the same
  card and bank account, and still covers its due date; and no candidate,
  debit-account evidence or connection review was added since the read
  (high-water marks). A person's decision on a competitor reaches the
  candidate through the readiness flags.
- **Withdrawal**: when a card's setting changes (recorded, ended, withdrawn),
  the rule withdraws each acceptance of its own of that card that no live
  setting of the card and bank account covers any more, at most 10 written a run
  (a refused one does not count); with more left, the cursor stays and the next
  run withdraws the rest. Its guard holds the candidate at the revision read,
  whose latest decision is the rule's acceptance, so any later decision stops
  it. A person's acceptance is never withdrawn, and a withdrawn candidate is
  never accepted again (0044's decision chain): a person decides it. A refused
  withdrawal does not hold the cursor: a run that keeps the cursor for the rest
  tries it again, but once the cursor moves it waits for the card's next
  setting change. With that guard it was refused only because a later
  decision or setting made it no withdrawal of this rule's, or because a trigger
  refused the batch, which a retry would meet again.
- **What a run reads is in proportion to what changed**: the lane keeps the
  highest rowid it has read of candidates, settlement decisions, debit-account
  evidence, settings and both connection review tables
  (`card_settlement_auto_cursor`, migration 0129, operational and outside the
  source revision). With nothing new it reads only those marks. A new candidate,
  a decision on one or new evidence of one touches its statement key, every
  statement key sharing a bank key with it, and every key of the same statement
  source, card account and month (one statement captured under two keys); the
  run assesses only those, and accepts only a statement all of whose candidates
  it read are on those keys, so a competitor reached through a debit is counted
  but never accepted from a partial read. A changed setting or connection review
  (owner and review events) assesses everything the shadow would, within its
  bound of 1,000 candidates, and the withdrawal reads only the rule's own
  acceptances of the cards whose settings changed that no live setting covers,
  in one read. Every read of candidates, decisions and statement totals seeks an
  index (the cursor, the marks and the settings are small or read by rowid): the
  candidate indexes (statement key, bank key, and CORE 0050's source, card
  account and month, which the shadow's whole read now uses too), and for
  readiness's statement totals a new partial index on `balance_observations` by
  statement month (migration 0130), which `ready_statement_captures` names
  instead of walking every balance observation. A run accepts at most 10
  statements and keeps its cursor while more remain. A decision refused because
  an input moved after the read is tried again (the cursor stays); one refused
  with nothing moved waits until something touches its statement. The pair's own
  due date must equal the one the setting was found to cover (the statement's
  newest candidate's).
- **The lane** is `card_settlement_auto`, right after
  `card_settlement_sweep` under the same flag, with its tick counts
  (`assessed`, `wouldAccept`, `accepted`, `withdrawn`, `refused`,
  `truncated`) and a `lane` audit record naming its decisions and commits.

### Consequences

- A covered statement is settled within a tick or two of its candidate
  set's clean pass, and the pending list loses it; nothing else changes for
  statements no setting covers.
- The rule's own decision moves the CORE revision, so the next tick's sweep
  passes again before the rule writes again; the rule's next run reads only
  the statements its own decisions touched.
- A candidate a person rejects or withdraws is never revisited by the rule.
  A correction of a setting withdraws the rule's acceptances it no longer
  covers; the owner decides those again.
- Every readiness read (the review page, a manual acceptance's guard, the
  shadow counts) now finds the statement totals of its candidates' months by
  migration 0130's index; `card_statement_facts`, the sweep's accepted
  whole-history ranking, walks that partial index instead of every balance
  observation.
- Limits: the account count still comes from the direct capture's reviews
  only (above). A truncated assessment (past 1,000 candidates or 500
  settings) accepts nothing, reports `truncated` and moves the cursor. A
  decision refused for a reason the assessment cannot see is not retried
  until its statement is touched again. A change no mark records (an owner
  relation, a claim another writer released) reaches a statement only when
  something touches it, a setting or review changes, or its next capture
  proposes a candidate.

### Verification

`services/processor/test/card-settlement-auto.test.ts` on the complete CORE
schema: nothing before a setting and only the marks read when nothing is new; no
write until the sweep passes clean; acceptance as a `rule` decision with no
operation, a current allocation and the rule's commit rows; a later run assesses
only the touched statements, a person's acceptance stands; a decision refused
because a candidate was proposed between the read and the write is accepted on
the next run; at most 10 a run; withdrawing the setting withdraws the rule's own
acceptances of that card and never a person's, and a withdrawn candidate stays
withdrawn under a new setting; a competitor's rejection reaches the statement
through their shared debit, and a read given only the competitor's key counts
the statement without accepting it; a setting ended between the read and the
write stops the acceptance; a statement captured under two keys with no shared
debit is read whole when only one key is touched (the touched read returns both
keys) and the rule accepts what a full read would; withdrawing a card's 13 rule
acceptances, two of them refused by a trigger, writes 10 in the first run with
the cursor staying and the remaining one in the second, the refused two not
counting toward the cap and staying accepted; the touched, own, scoped, full and
readiness reads seek indexes for candidates, decisions and statement totals.
Removing the bank-key step, the same-statement step, the setting guard, the
marks guard, the completeness check or the withdrawal cap, counting a refused
withdrawal toward the cap, or advancing the cursor always, each fails a case.
`packages/read-model/test/card-settlement-readiness.test.ts` compares the keyed
readiness with the view on the random and scaled stores, and
`card-statement-plan.ts` no longer allows a scan in `ready_statement_captures`.
The `card-settlement`, `economic-card-settlement` and `card-settlement-content`
tests keep the manual writer's behavior; `lane-ticks`, `lane-audit` and `lanes`
tests list the lane.
