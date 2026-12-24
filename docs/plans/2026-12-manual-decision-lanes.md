# Plan: which manual decision lanes a recorded rule could take over

- Status: **decided** (2026-12-04; proposed 2026-12-01); §4.2 reversed by the
  owner on 2026-12-11 (see there). A survey, not shipped
  behavior: it changes no code, rule, grant or schema, and adopts nothing. The
  three questions of §4 were decided on 2026-12-04 under the owner's delegation
  (12:25 UTC: "approve if appropriate"); the outcomes are in §4. Written for the
  owner's request (2026-12-01, in Japanese: "work on refactors, including
  removing manual works by automating the matches").
- Baseline: `main` at `37dfacd`. Read from the repository only: the
  pending-decisions summary's kinds and SQL, the candidate reads, the ADRs
  named below and the production counts the docs already record. No production
  read was made for this plan; §4 (2026-12-04) also read stored Vpass
  captures and SMBC and SBI Shinsei statement rows.
- Out of scope: card statement ↔ bank debit settlement
  (`card-settlement.statement`), automated in separate work.

## 1. The test a lane has to pass

A recorded rule decision is allowed only where an ADR names it (AGENTS.md,
INV07): provider-linked reconciliation, purchase recognition,
`instrument-auto-v1`
([ADR 0055](../adr/0055-instrument-candidates.md#amendment-2026-11-08-adopt-sbis-bare-domestic-code-onto-its-listing-by-rule))
and `account-connection-auto-v1`
([ADR 0133](../adr/0133-processor-account-connection-reviews.md#amendment-2026-11-29-rule-account-connection-auto-v1-accepts-the-pinned-accounts)).
Each of them rests on something the provider stated, not on closeness:

- an identifier the provider issued for the pair (`providerLinkId`);
- an identifier that names one thing by definition (a Japanese securities code
  inside one broker);
- an account number the provider displays on both sides, with uniqueness
  checked among the connections one MoneyForward run lists.

A new rule has to meet the same bar: the match rests on such evidence, every
other case is a closed refusal, the decision row is `method = 'rule'` under a
`rule:` actor, and a person's decision always wins. Amount and date closeness,
an equal merchant text or a "the only candidate in the window" uniqueness are
heuristics and stay proposals (INV07, SC03).

## 2. The lanes

The pending-decisions summary (`PENDING_DECISION_KINDS` in
`packages/domain/src/pending-decisions.ts`, read by
`packages/application/src/query/pending-decisions.ts`) counts every kind of
open proposal a person or an agent decides today, and names the ones nobody
can decide yet (`PENDING_DECISIONS_NOT_COVERED`). Every lane below is one of
those, except the provider-stated debit account, which is evidence beside the
settlement candidates rather than a kind of its own.

The other kinds are not match lanes and are left out:
`maintenance-survey.proposal` (schedule notices read from official pages) and
`change-plan.open` (plans awaiting approval) match nothing;
`card-purchase.review` (exclude, refund, installment) has no planner and no
provider link between a refund and its purchase; `relation.agent-proposal` has
no list; `identity.unresolved-mapping` has nothing that proposes a mapping.

| Lane (summary kind)                                         | Who decides today                                                     | Recorded size                                                                                                                                                  | Automatable by a rule today |
| ----------------------------------------------------------- | --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| Pending-to-posted purchase links (`pending-posted.link`)    | A person or an MCP client, `relation.accept` on `/purchases`          | Not recorded in the docs                                                                                                                                       | No (§2.1)                   |
| Account connection candidates (`account-candidate.*`)       | `account-connection-auto-v1` for pinned accounts; a person otherwise  | 0 open on 2026-11-29 ([#545](https://github.com/risu729/kogane/issues/545)); one Vpass connection `unresolved`                                                 | Already done (§2.2)         |
| Instrument candidates (`instrument-candidate.*`)            | `instrument-auto-v1` for SBI's bare domestic code; a person otherwise | 0 waiting on 2026-11-09 ([roadmap](../roadmap.md#phase-3-outcome)): 32 `resolved-by-rule`, 54 `no-candidate`                                                   | Already done (§2.3)         |
| Own transfers (`economic-event.proposal`, not counted)      | Nobody: no planner is registered                                      | No proposal exists: no policy is supplied                                                                                                                      | No (§2.4)                   |
| Provider-stated debit account (ADR 0032, evidence)          | Nobody: evidence cited beside settlement candidates                   | —                                                                                                                                                              | No (§2.5)                   |
| Card and debit account ownership (`card-ownership.account`) | A person or an MCP client, owner default (ADR 0082) per account       | 10 accounts recorded by an MCP client on 2026-11-07 ([roadmap](../roadmap.md#phase-2--card-usage--statement--bank-debit)); new accounts wait for the same step | Policy, not a match (§2.6)  |

### 2.1 Pending-to-posted purchase links

**What it is.** The purchase lane's candidate pass pairs a recognised pending
(`authorized`) event with a `captured` event of the same card account, kind
and group when the posted usage day is 0–5 days after the pending one
([economic events: pending-to-posted links](../economic-events.md#pending-to-posted-links)).
A pair whose rows carry the same `_kogane.providerLinkId` is already merged by
the lane under `rule:card-purchase-recognition-v1`.

(Since 2026-12-11 the lane also links a retired pending purchase to its one
posted twin on equal facts; §4.2.)

**Why no rule can take more.** No deployed parser emits `providerLinkId`
(only Processor lanes read it, `card-purchase-job.ts` and
`reconciliation-job.ts`; nothing under `packages/parsers/src` or the
collectors writes it), so every candidate is a heuristic pair:
same card, a day window and, as a rationale only, an equal amount
([which sources supply a provider link id](../economic-events.md#which-sources-supply-a-provider-link-id)).
Vpass and MyJCB external ids are row fingerprints. A posted amount can
legitimately differ from its authorisation (a foreign-currency charge, a fuel
or hotel hold), and two purchases of one amount on one day at one merchant are
two purchases (SC03), so neither "equal amount" nor "the only candidate in the
window" says the provider linked them. A wrong merge hides a real purchase,
and the split restores it only after someone notices.

**What evidence would allow it.**

- A provider field that names the same transaction on both displays: an
  approval number (承認番号) or transaction id present on both the Vpass
  `customized` (unconfirmed) and `web` (posted) rows, or on both MyJCB
  ledgers. None is recorded today: neither the Vpass source note
  ([vpass](../sources/vpass.md)) nor the Vpass statement parser names such a
  field, and the MyJCB credit ledger parser reads none.
  MyJCB's debit-card ledger does show 承認番号
  ([ADR 0101](../adr/0101-myjcb-debit-statements.md)), but debit rows have no
  purchase writer and the approval number is shared by an ordinary row and its
  difference row, so it is not a pending-to-posted link there either.
- With such a field observed (ADR 0004), the parser records it as
  `_kogane.providerLinkId` and the existing `autoAcceptable` path merges the
  pair with no new rule; only the parser release and its fixtures are new.

### 2.2 Account connection candidates

**Today.** `account-connection-auto-v1` accepts a `connection_contains`
pair whose current confirmed review pins the direct account by its displayed
number, when no hold applies and nobody has decided about the account, and
withdraws its own acceptance when the pin disappears. What stays manual:

- an account anyone has a `connection_contains` decision on, or one the rule
  withdrew: the rule never decides it again, so a person does;
- a direct account pinned by the eligible confirmed reviews of more than one
  MoneyForward connection (`direct-account-in-several-connections` hold):
  choosing one connection would be a guess;
- a review whose evidence left the views (`evidence-ineligible`): the rule
  must not cite evidence a reader no longer shows;
- the Vpass card connection, `unresolved`: Vpass shows no account number
  that a MoneyForward connection can be compared with
  ([ADR 0032 amendment](../adr/0032-provider-stated-debit-accounts.md#amendment-2026-09-27-the-observed-shapes):
  `accountNo` is fully masked);
- SMBC's foreign-currency account: `verifySmbcConnection`
  (`services/processor/src/account-connection-proof.ts`) reads only the yen
  account context and pins only `smbc-bank:ordinary-yen`;
  [#1734](https://github.com/risu729/kogane/pull/1734) records which account
  the foreign-currency capture selected, but no SMBC Direct run has stored
  such a capture yet;
- leaf-level `same_account`, never proposed: MoneyForward's observations are
  connection-scoped, so nothing names one leaf account on both sides.

**What evidence would allow more.** One stored SMBC foreign-currency capture
with its selected account recorded, then a foreign-currency verifier written
against that real capture (ADR 0034's 2026-11-29 amendment asks for a rule
written against a real capture). This is the one concrete follow-up in this
survey: once the verifier pins the account, `account-connection-auto-v1`
accepts it with no rule amendment. A leaf `same_account` needs a
MoneyForward observation scoped to one account with its number shown. The
held cases are ambiguity by construction and stay with a person.

### 2.3 Instrument candidates

**Today.** `instrument-auto-v1` adopts SBI's bare domestic code onto SBI's own
listing of the same code. On the recorded baseline nothing waits: SBI
Securities has 32 identifiers `resolved-by-rule` and 8 `no-candidate`, SBI VC
Trade 46 `no-candidate`. What a person still decides when it appears:

- a bare code with two candidates (a code held on 東証 and on 名証): which
  listing the PTS trade belongs to is not stated by the code;
- a cross-source pair: no second source's identity rule records identifiers
  comparable with SBI's (no ISIN, share class or product class is recorded by
  any rule), so none is proposed;
- an equal RIC or ISIN pair: no rule records an ISIN today; RICs are
  SBI-foreign only and pair with nothing.

**What evidence would allow more.** A second broker whose parser records the
ISIN or the exchange code with its MIC; then an ISIN-and-MIC-equal rule on the
ADR 0055 pattern would rest on provider identifiers. Nothing to automate until
such a source exists.

### 2.4 Own transfers (migration 0072)

**Corrected on 2026-12-24.** SBI Shinsei's activity rows do name the other
account by number, on both sides, for transfers between two accounts of the same
customer. A rule adopts those
([ADR 0152](../adr/0152-own-transfer-auto-rule.md)). What follows still holds
for every other bank.

**Why not.** `proposeOwnTransfers` refuses without a policy and nothing
supplies one; the planners exist but `ECONOMIC_EVENT_PLANNERS` is empty, so no
command can adopt one, for a person or a rule
([ADR 0057](../adr/0057-own-transfer-proposals.md)). The matching itself is
the problem a rule cannot fix: every bank parser's rows are
`counterpart_not_stated`, so no provider field says that a debit at one bank is
the credit at another, and a pair would rest on equal opposite amounts on
nearby days, which is the heuristic INV07 forbids adopting. ADR 0054's
production gate (remote D1 conformance, the unlogged-revision check) is also
unmet.

**What evidence would allow it.** A provider-stated counterpart on at least
one side: a transfer row that names the destination account by number (bank,
branch and account number as the provider displays it), comparable with the
other side's source account reference the way ADR 0133 compares MoneyForward
connections. With that, a rule could pair a debit naming account X with
account X's credit of the same amount on the stated date, refusing on any
ambiguity. That needs an observation of a bank's transfer detail first
(ADR 0004), then the owner's policy values (ADR 0057) and the production gate.

### 2.5 Provider-stated debit account (ADR 0032)

**What it can say.** The MyJCB 「カード情報」 table shows the bank name, branch
name, account type and the **first four** digits with the rest masked; Vpass
shows no debit account
([ADR 0032 amendment](../adr/0032-provider-stated-debit-accounts.md#amendment-2026-09-27-the-observed-shapes)).
Under policy `card-debit-account-statement-v3` (before 2026-12-11) an SMBC debit
parsed by a release that keeps the request's account context
(`SMBC_DEBIT_CONTEXT_PARSER_VERSIONS` in
`services/processor/src/card-debit-account-job.ts`) is comparable
([card settlements](../card-settlements.md#provider-stated-debit-accounts)).
Still, the rule says `supports` only when every known account at the bank is
comparable, and the SMBC foreign-currency source account
(`smbc-bank:ordinary-foreign-aud`) is `reference_unrecognised` in
`bankAccountReference` (`packages/domain/src/card-debit-account.ts`). While
that account is known, a unique yen match is `uncomparable_account_at_bank`,
so nothing `supports` a candidate yet. Reaching `supports` needs a code
change: make the foreign-currency reference comparable from the context
[#1734](https://github.com/risu729/kogane/pull/1734) records (its type would
then not match a 普通 statement), or leave accounts of another type out of the
comparison. Historical SMBC debits stay uncomparable, and SBI Shinsei's
`accountNo` layout is unverified.

**Update 2026-12-11.** The owner decided that a card is debited only from an
account in its issuing country's currency. Policy
`card-debit-account-statement-v4` leaves accounts of another currency out of
the comparison
([ADR 0032 amendment](../adr/0032-provider-stated-debit-accounts.md#amendment-2026-12-11-only-accounts-in-the-cards-issuing-currency)),
so the AUD account no longer blocks a unique yen match.

**Why not.** Even a unique prefix match is unique only among the accounts
Kogane collects: an account at the same bank that Kogane does not collect can
share the four leading digits, which is why ADR 0032 keeps acceptance with a
person. It is also evidence for the settlement lane, which is out of scope
here; since policy v4 (update above) `supports` is reachable for SMBC.

**What evidence would allow it.** An owner statement that the collected
accounts at the stated bank are all the owner's accounts there, so uniqueness
among known accounts is uniqueness; for SBI Shinsei, also an observed
`accountNo` layout.

### 2.6 Card and debit account ownership (ADR 0082)

**What it is.** A settlement candidate is accepted only when the card's
`liable_party` and the bank account's `beneficial_owner` are the same party.
The owner decided (2026-11-07 03:59 UTC) that an account with no recorded
owner may be assumed to be theirs; ADR 0082 records that per account as an
owner-default `relation.accept`, planned and approved by a person or an MCP
client.

**Why this is not a match rule.** No evidence is compared: the default is the
owner's policy, and the per-account decision exists so that each application
is visible and withdrawable. A rule could apply it (a `rule:` actor recording
the same `owner-default-v1` marker for each account a waiting candidate names
and `ownerDefaultBlockers` admits), and nothing in INV07 is at stake because
nothing is matched. It is still a change to what the owner decided in
ADR 0082 option 2 (one plan per account, by a person or an agent), and it
gates only the settlement lane, which is being automated separately. It
belongs with that work, not here.

## 3. Conclusion

No lane outside settlement has a narrow rule that rests on provider-stated
evidence and is not already automated:

- the two identifier lanes (accounts, instruments) are already automated for
  the shapes the evidence supports, and nothing waits on them in the recorded
  baselines; SMBC's foreign-currency account needs a verifier after one real
  capture, not a new rule; its reference no longer blocks the debit-account
  evidence from saying `supports` (§2.5, policy v4);
- pending-to-posted links and own transfers would need amount and date
  closeness, which INV07 forbids adopting;
- the debit-account statement is unique only among collected accounts, and
  it is settlement evidence;
- ownership is a policy, not a match, and belongs to the settlement work.

## 4. Owner decisions (2026-12-04)

The owner delegated these three on 2026-12-04 12:25 UTC ("approve if
appropriate"); each was decided on its merits and checked against stored
production evidence where it asks about evidence.

1. **Ownership defaults: no rule actor now.** A settlement is accepted today
   only by a person or an MCP client, who plans the per-account default (ADR
   0082) in the same session, so a rule would remove no manual step. Nor can a
   settlement rule apply it inside its acceptance: a candidate's ownership is
   fixed when it is proposed, so an account defaulted later only helps the
   candidate the next sweep proposes. When ADR 0034's auto-acceptance lane is
   designed, the owner default is applied for the card and debit account of each
   authorized scope when the owner configures that scope, before the sweep, and
   never inside the acceptance write. The ADR for that lane records it
   ([card settlements: automation prerequisites](../card-settlements.md#automation-prerequisites-adr-0034)).
   Own transfers (ADR 0057) need bank-account ownership too, including accounts
   no card debits; that is decided with Phase 4's own-transfer policy, not here.

2. **No observation request for a pending-to-posted link field: the collected
   displays have none.** Checked on 2026-12-04: the stored Vpass captures, and
   the MyJCB credit ledger columns its source note records. A Vpass unconfirmed
   (`customized`) row carries `kmName`, `riyouDate`, `riyouKin`, `shiharaiDate`,
   `bunkatsuPay`, `bunkatsuYaku`, `uketsukeKbn`, `uriageKbn`, `zokugara` and
   amount, fee and currency-conversion fields; a posted (`web`) row's `data`
   array carries the row type, a sequence, a marker, the usage date, the
   merchant, and payment-count and amount cells. Neither has an approval or
   transaction number, and the MyJCB credit ledgers' columns have none
   ([MyJCB](../sources/myjcb.md)). Pending-to-posted links stay decisions of a
   person or an MCP client. Revisit only if a provider starts showing such a
   number
   ([which sources supply a provider link id](../economic-events.md#which-sources-supply-a-provider-link-id)).

   **Reversed by the owner on 2026-12-11 15:17 UTC** (option
   "自動確定する(R1)+件数整理", "decide automatically (R1) and tidy the
   counts"): the finding that no display carries a link field stands, but the
   purchase lane now links a retired pending purchase to the one captured
   purchase of its card with the same usage date, exact amount and folded
   merchant, unique on both sides that day, after a complete recognition pass
   (rule `card-purchase-pending-link-v1`;
   [ADR 0002, amendment 2026-12-11](../adr/0002-card-purchase-recognition.md#amendment-2026-12-11-the-lane-links-a-retired-pending-purchase-to-its-one-posted-twin),
   [ADR 0001, amendment 2026-12-11](../adr/0001-domain-axes.md#amendment-2026-12-11-a-recorded-rule-may-link-a-pending-purchase-on-equal-facts)).
   Every other pending-to-posted pair stays a decision of a person or an MCP
   client.

3. **No observation request for a transfer's destination account now.**
   (2026-12-24: not needed for transfers between SBI Shinsei accounts, whose
   rows already state it; [ADR 0152](../adr/0152-own-transfer-auto-rule.md).)
   The SMBC source note's safety boundary keeps the collector off transfer
   screens ([SMBC](../sources/smbc-bank.md)), and SBI Shinsei's transfer-status
   view is a transfer surface that lists only the latest 30 transfers within 45
   days ([SBI Shinsei](../sources/sbi-shinsei-bank.md)). The statement rows
   already collected name the counterpart's account holder (an SMBC
   `パソコン振込 <holder>` debit and an SBI Shinsei `振込・振替:<holder>` credit
   of the same day), which is enough for a person or an MCP client to decide an
   own-transfer proposal once ADR 0057's prerequisites (§2.4: the owner's policy
   values, ownership of both accounts, registered planners and ADR 0054's
   production gate) are met in Phase 4. It is not enough for a rule: the holder
   is not the account, so a rule would still pair on amount and date (INV07).
   Revisit if deciding own transfers one by one becomes the bottleneck
   ([own-transfer proposals](../economic-events.md#own-transfer-proposals-migration-0072)).

## 5. What to read in production before acting

`kogane.decisions.pending` (or ホーム) gives the current count per kind; the
counts above are the docs' recorded baselines, not a fresh read. If
`pending-posted.link` is large, `kogane.purchases.explain` shows whether its
candidates are mostly `multiple_candidates` (ambiguous by construction) or
single pairs a person can clear quickly; neither changes what a rule may do.
