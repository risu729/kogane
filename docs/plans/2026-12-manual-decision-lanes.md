# Plan: which manual decision lanes a recorded rule could take over

- Status: **proposed** (2026-12-01). A survey, not shipped behavior: it changes
  no code, rule, grant or schema, and adopts nothing. Written for the owner's
  request (2026-12-01, in Japanese: "work on refactors, including removing
  manual works by automating the matches").
- Baseline: `main` at `37dfacd`. Read from the repository only: the
  pending-decisions summary's kinds and SQL, the candidate reads, the ADRs
  named below and the production counts the docs already record. No production
  read was made for this plan.
- Out of scope: card statement ↔ bank debit settlement (`card-settlement.statement`),
  automated in separate work.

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
  checked against every account Kogane knows.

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

**Why no rule can take more.** No deployed parser emits `providerLinkId`
(only `services/processor/src/card-purchase-job.ts` reads it; nothing under
`packages/parsers/src` writes it), so every candidate is a heuristic pair:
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

**Today.** `account-connection-auto-v1` accepts every `connection_contains`
pair whose current confirmed review pins the direct account by its displayed
number, and withdraws its own acceptance when the pin disappears. What stays
manual:

- a direct account pinned by more than one connection
  (`direct-account-in-several-connections` hold): two providers' statements
  disagree on which connection holds it, and choosing one would be a guess;
- a review whose evidence left the views (`evidence-ineligible`): the rule
  must not cite evidence a reader no longer shows;
- the Vpass card connection, `unresolved`: Vpass shows no account number
  that a MoneyForward connection can be compared with
  ([ADR 0032 amendment](../adr/0032-provider-stated-debit-accounts.md#amendment-2026-09-27-the-observed-shapes):
  `accountNo` is fully masked);
- SMBC's foreign-currency account, until an SMBC Direct run stores a capture
  that records which account it selected
  ([#1734](https://github.com/risu729/kogane/pull/1734));
- leaf-level `same_account`, never proposed: MoneyForward's observations are
  connection-scoped, so nothing names one leaf account on both sides.

**What evidence would allow more.** An SMBC foreign-currency capture with its
selected account recorded lets the existing verifier pin it, and the existing
rule then accepts it with no amendment. A leaf `same_account` needs a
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

**Why not.** The MyJCB 「カード情報」 table shows the bank name, branch name,
account type and the **first four** digits with the rest masked; Vpass shows
no debit account. The bank references Kogane holds for the debit adapters carry
no comparable number (SMBC's names the ordinary-yen scope, SBI Shinsei's
`accountNo` layout is unverified), so the rule
`card-debit-account-statement-v2` can at most say `no_comparable_bank_account`
or `names_other_account`
([ADR 0032 amendment](../adr/0032-provider-stated-debit-accounts.md#amendment-2026-09-27-the-observed-shapes)).
Even a unique prefix match is unique only among the accounts Kogane collects:
an account at the same bank that Kogane does not collect can share the four
digits, which is why ADR 0032 keeps acceptance with a person. It is also
evidence for the settlement lane, which is out of scope here.

**What evidence would allow it.** A bank reference that carries the displayed
account number (an SMBC reference change permitted by ADR 0029 class c, or an
observed SBI Shinsei layout), plus an owner statement that the collected
accounts at that bank are all the accounts there, so uniqueness among known
accounts is uniqueness.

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
  baselines;
- pending-to-posted links and own transfers would need amount and date
  closeness, which INV07 forbids adopting;
- the debit-account statement cannot be compared with any adapter bank's
  reference;
- ownership is a policy, not a match, and belongs to the settlement work.

## 4. Owner decisions requested

1. Whether ownership defaults (ADR 0082) should be applied by a rule actor
   for accounts that a waiting settlement candidate names, as part of the
   settlement automation, or stay one plan per account.
2. Whether to ask for an observation of a Vpass or MyJCB field that links a
   pending row to its posted row (an approval or transaction number on both
   displays). Only such a field lets the existing provider-link merge take
   pending-to-posted pairs.
3. Whether to ask for an observation of a bank transfer detail that names the
   destination account, the evidence an own-transfer rule would need.

## 5. What to read in production before acting

`kogane.decisions.pending` (or ホーム) gives the current count per kind; the
counts above are the docs' recorded baselines, not a fresh read. If
`pending-posted.link` is large, `kogane.purchases.explain` shows whether its
candidates are mostly `multiple_candidates` (ambiguous by construction) or
single pairs a person can clear quickly; neither changes what a rule may do.
