# ADR 0034: Account evidence before automatic card settlement

- Status: accepted (merged 2026-10-04 in #414); the
  [read-cost amendment](#read-cost-amendment-repeated-due-dates) is accepted
  (merged 2026-10-04 in #416); the
  [self-declared ownership amendment](#self-declared-ownership-amendment-2026-10-10)
  is accepted (merged 2026-10-10 in #677); the
  [foreign ordinary amendment](#amendment-2026-11-29-the-aud-capture-keeps-its-selected-account)
  is accepted (merged 2026-11-29 in
  [#1734](https://github.com/risu729/kogane/pull/1734)); the
  [AUD history heading amendment](#amendment-2026-12-09-the-aud-history-heading-matches-the-unpadded-selector)
  is accepted (merged 2026-12-09 in
  [#1861](https://github.com/risu729/kogane/pull/1861)); the
  [acceptance lane amendment](#amendment-2026-12-12-the-acceptance-lane)
  is accepted (merged 2026-12-12 in
  [#1965](https://github.com/risu729/kogane/pull/1965)); the
  [shared bank windows amendment](#amendment-2026-12-21-shared-bank-windows)
  is accepted (merged 2026-12-22 in
  [#2111](https://github.com/risu729/kogane/pull/2111))
- Date: 2026-10-04
- Related: ADR 0032, ADR 0001 INV07, card-settlements.md

## Context

The owner requests automatic adoption of ordinary card settlements, with
Workers AI considered only where deterministic logic cannot resolve a case.
Account identification must precede automation.

SMBC Direct explicitly selects a branch, ordinary-deposit item code 2206 and
account number in its authenticated balance and account-detail requests.
The normalizer discarded that selection. A bounded read-only shape check of
one stored balance response and one stored transaction response found no
branch/account-number field in either response. Existing normalized artifacts
therefore cannot recover the selection. Request context is not a
provider-displayed account statement or ownership evidence.

## Options considered

1. Infer an account from equal amounts or from the only collected account.
   Rejected: that would invent identity.
2. Rename every legacy source account to include newly obtained digits.
   Rejected: it would relabel evidence that never recorded those digits.
3. Retain the selected account alongside each new normalized artifact and
   compare it only for the debit whose parse records that context. Chosen.

## Decision

- New SMBC normalized balance/transaction artifacts may carry an exact
  `account` object: `basis=authenticated-request-v1`, `accountType=ordinary`,
  a three-digit branch code and a seven-digit account number. These values
  come from the request that successfully returned that artifact. A four-digit
  branch beginning in zero is the request's padded three-digit code; other
  layouts supply no context. Credentials, cookies and tokens are never copied.
- Both SMBC parsers advance to 1.1.0. Old artifacts retain their exact old
  meaning and source account. New context is validated and retained as
  `extra._kogane.bankAccount`. Invalid supplied context fails closed.
- The debit-account policy advances to v3. An SMBC comparison is permitted
  only using that candidate debit's own published parser context; its
  transaction/parse reference is included in the proposal's evidence.
  No newer balance, another run or current credential fills a historical gap.
  The existing source-account identifier is unchanged. This is an additional
  property of the selected observation, not an identity migration.
- A prefix agreement remains a proposal. It establishes neither ownership
  nor the historical effective period of a card's displayed debit account.
  SBI Shinsei's unverified identifier layout remains uncomparable.
- No automatic acceptance, ownership inference, AI call, money action or
  source-evidence rewrite is introduced by the account-evidence path.

## Automation rollout

This PR provides a pure, separately tested assessment function with strict
policy checks and closed blocker codes. No production adapter calls it yet.
The CLI performs a bounded read-only aggregate prerequisite query only, not
candidate verdicts. Its uniqueness counts concern the sampled graph and its
context count measures presence, not validity; neither authorizes adoption.
Both paths have no approval/commit permission. Scope must explicitly bind a
resolved card account, a resolved bank account, an effective interval and
ownership evidence. Candidate completeness, two-sided uniqueness, current
facts, no contrary evidence, no prior rejection/withdrawal, and allocation
availability are required. A model's confidence cannot substitute for them.

A later acceptance lane must record a rule decision under a versioned,
owner-authorized policy and reuse the guarded atomic settlement writer.
It must preserve manual decisions and support withdrawal. Human approval
receipts are not fabricated. INV07 and the change-lifecycle documents must
be amended with that executable lane, not described as already changed.

Workers AI is deferred until deterministic gaps are measured. Its role would
be evidence extraction/classification for unresolved cases, not unrestricted
commit access.

## Consequences

Existing SMBC history remains uncomparable until a capture records its
selection; this change does not backfill missing evidence. SMBC acquisition
still needs its existing human Safety Pass approval. Synthetic validation is
not proof that a new authenticated production capture has succeeded.
The legacy single ordinary-account scope is not generalized to multiple bank
accounts by this change. Changing the configured account requires separate
identity/continuity review, not reuse of its history.

## Verification

Synthetic tests cover request-context normalization, invalid shapes, legacy
parser compatibility, retained account evidence, candidate-specific comparison
and a refusal to enrich old evidence from another capture. Automation checks
cover competition, incomplete inputs and manual decisions. No provider values
are used as fixtures.

## Read-cost amendment: repeated due dates

The settlement sweep shares bank results only within one invocation and one
CORE source/visibility revision and epoch. It reads that tuple before every
use, brackets a cache miss with another tuple read, and never stores a result
if the tuple changed during the query. Any changed or unavailable tuple clears
the cache. The existing bank SQL, ordering, 1,000-row limit and logical scanned
count remain unchanged. The cache retains at most 32 dates and 2,000 rows,
evicts least recently used entries, and never truncates query results.

All bank query inputs are covered by the existing revision contract: transaction
inserts create decimal rows whose triggers advance the source revision;
publication, identity, mappings and owner decisions advance it directly.
Evidence becomes visible at sealing, and later exclusion advances the visibility
revision. Sealed source records are immutable. No new revision counter,
migration, cross-tick cache or ownership inference is introduced.

A write after the revision read may occur before a proposal is recorded, just as
it could after the original bank query. Proposals retain their fact revisions,
and the existing guarded acceptance path remains authoritative. This cache does
not authorize acceptance.

Frozen query text, existing scaled/random-store differential and plan tests, and
new production-schema cache invalidation tests cover preservation. At the
committed CI-scale fixture an existing-candidate replay makes 10 bank queries
instead of 15 with identical results. Fresh-proposal sweeps on random stores
also compare the complete proposed facts and debit-account evidence. This
synthetic query-count reduction is not a production billing forecast.

## Self-declared ownership amendment (2026-10-10)

### Context and options

This is a single-user application. The owner explicitly permits treating their
bank accounts as their own when an authenticated page does not show the name.
Login alone still proves neither beneficial ownership nor card liability.
Requiring provider-name evidence in every case unnecessarily prevents the
owner from recording that personal assertion. Silently labelling the assertion
as provider-verified would be false. A separate, explicit provenance is chosen.

### Decision

The existing card-ownership review offers an optional **sole-personal
self-declaration**, separate from a reviewed-evidence judgement. The operator
selects their stable party identifier, confirms the current source/account
mapping, selects the assertion date and explicitly confirms the role. Bank
`beneficial_owner` and card `liable_party` remain different assertions: a bank
ownership statement does not establish card liability. Joint, third-party,
family-card liability and corporate relationships are not eligible for this
fallback. No owner is derived from the login, display-name match or amount.

The closed evidence reference
`ownership-declaration:sole-personal-v1:<role>:YYYY-MM-DD` is included alongside
the existing candidate, fact, parse and account-mapping evidence. It is covered
by the existing immutable command payload/digest and accepted decision. The
simulation and claim history label it `self-declared`, with provider-name
verification false. The declaration date records the assertion, not the start
of account ownership or proof of a historical ownership period. Existing
evidence-review decisions are not retroactively labelled provider-verified.

Self-declaration first requires a non-aggregate, non-unresolved account and
mapping with the exact `card-statement` or `deposit` role. Connection roots,
including MyJCB's `card-statement-aggregate`, do not identify individual cards:
one root can also be recorded under both legacy and current producers. Counts
of these identities are not physical card counts, and no declaration may turn
them into individual-card evidence. Existing explicit evidence review remains
available; resolving or merging identities is a separate decision.

Self-declaration is also refused if _any_ ownership-role history exists for the
resolved account (including another role, rejection or dated claim), or a
recorded `contradicts` relation touches that account, source-account reference
or the four review evidence references. This conservative fallback does not
traverse `same_account` or parent/child links, interpret raw provider text, or
claim to detect unrecorded corporate/joint ownership. Those cases require
explicit evidence review. The same predicates run again inside the existing
atomic receipt guard, in addition to all publication, mapping and revision
guards. A competing judgement cannot slip between planning and commit.

### Consequences and verification

No schema migration, production adoption, automatic acceptance, new grant,
agent approval right or provider-name collection is introduced. Rejection and
correction use the existing explicit review path and append a revision; they
never delete the original declaration. Recording both roles still leaves all
settlement candidates proposed. A fresh sweep and separate human settlement
approval remain necessary; stale candidates are never revived.

Synthetic domain/read-model tests cover closed markers, role/date validation,
aggregate/unresolved/wrong-role account refusal,
historical claims and direct contrary evidence. Lifecycle tests cover human
approval, agent refusal, immutable readback, replay, append-only correction and
an opposite-role judgement arriving at batch time. Browser tests cover the
role-specific assertion, provenance warning and blocked fallback. These are
local/synthetic checks, not evidence of production adoption or provider KYC.

## Amendment 2026-11-29: the AUD capture keeps its selected account

- Status: accepted (merged 2026-11-29 in
  [#1734](https://github.com/risu729/kogane/pull/1734))
- Date: 2026-11-29
- Carried by: `packages/domain/src/smbc-foreign-account-context.ts`,
  `DirectProfile.getForeignBalance` in
  `services/collector-smbc-direct/src/smbc.ts`,
  `smbc-foreign-ordinary-balance` 0.2.0 in
  `packages/parsers/src/parsers/smbc-foreign-ordinary.ts`, CORE migration 0112
- Related: [ADR 0118](0118-smbc-aud-deposit-identity.md) (the AUD reference),
  [issue 545](https://github.com/risu729/kogane/issues/545) (cross-source
  account identity)

The owner asked for the account numbers a login reveals to be recorded for
every collector (2026-11-29 16:07 UTC). The AUD foreign ordinary capture
dropped them: the detail POST sends the top-page link's `accountBranchCode`
and `accountNo`, but `foreign-ordinary-aud/balance.json` kept only the money
fields.

- New AUD balance captures carry an `account` object with the same keys and
  basis as the yen context: `basis=authenticated-request-v1`,
  `accountType=foreign-ordinary`, `branchCode`, `accountNumber`. The values
  are the selectors that request sent, exactly as the link supplied them: the
  digit runs its pattern admits (1–8 and 1–16 digits), never padded, trimmed
  or recut. No real selector value has been recorded, so the yen rule (three
  and seven digits, a four-digit branch is a padded three-digit code) is not
  assumed for it. A comparison with another source normalizes on its own
  side, under a rule written against a real capture.
- `accountType=foreign-ordinary` keeps it from ever validating as the yen
  context, so the debit-account policy above, which reads only
  `smbc-direct-transactions`, cannot take it as a yen debit account.
- `smbc-foreign-ordinary-balance` 0.2.0 keeps it as
  `extra._kogane.bankAccount` on the unchanged `smbc-bank:ordinary-foreign-aud`
  observation. Captures without it parse as before; a supplied malformed one
  fails closed (`smbc_foreign_account_context_invalid`). Migration 0112 moves
  the AUD snapshot policy's exact `required_parser_version` from 0.1.2 to
  0.2.0, only on the shipped default row. The history parser, which shares the
  module, advances to 0.1.3 with no change to its output.
- Like the yen context it is request provenance, not an ownership claim, and
  no identity mapping, relation or source-account name changes. It lands on
  the next SMBC Direct run, which only the owner starts.
- The run manifest describes a balance capture that carries it as
  `smbc-foreign-ordinary-sanitizer` 0.2.0 with two steps: the `redacted` step
  every sanitized capture needs (registration refuses one without it,
  `sanitized_capture_without_redaction`), then a `generated` step for the
  request context, as for the yen normalizer. A capture without it stays
  0.1.0 `redacted` only. (Correction 2026-12-01: the first 0.2.0 manifests
  named only the `generated` step, and registration blocked them.)

Options considered: reusing the yen context shape (rejected: it would recut
unobserved selector digits to three and seven, or drop them), and a separate
table or digest (rejected: ADR 0029 class (c) already keeps raw numbers in
the sanitized capture).

Verification: synthetic tests of the validator
(`packages/domain/test/smbc-foreign-account-context.test.ts`), the collector's
selected account and stored capture (`foreign-ordinary.test.ts`,
`window.test.ts`), the parser's kept, legacy and malformed contexts
(`packages/parsers/test/smbc-foreign-ordinary.test.ts`) and 0112's default-only
advancement
(`packages/storage-d1/test/smbc-foreign-ordinary-account-policy.test.ts`).

## Amendment 2026-12-09: the AUD history heading matches the unpadded selector

- Status: accepted (merged 2026-12-09 in
  [#1861](https://github.com/risu729/kogane/pull/1861))
- Date: 2026-12-09
- Carried by: `assertForeignHistoryContext` in
  `services/collector-smbc-direct/src/foreign-ordinary.ts`
- Related: [issue 1779](https://github.com/risu729/kogane/issues/1779)

Every production AUD history attempt, from the first on 2026-12-01 to the
2026-12-09 run, was refused with one code, `foreign_history_account_mismatch`,
so no history was ever stored. The 2026-12-07 balance capture shows why the
account comparison cannot hold as written: its stored `accountNumber` selector
has six digits, while SMBC account numbers, and the yen context above, have
seven. The history heading shows the full account number after `外貨`, so it
carries a leading zero that the selector does not.

- The heading digits and the selector name the same account when they are
  equal once leading zeros are removed from both and neither is all zeros.
  Full-width digits (U+FF10 to U+FF19) in the heading are read as their ASCII
  digits; no other character is (not NFKC, which would also read superscript,
  circled and mathematical digits). No other difference is accepted; the check
  stays fail-closed.
- The stored selector stays exactly as sent; the rule above is only the
  comparison, as the 11-29 amendment requires ("A comparison with another
  source normalizes on its own side").
- Each refusal now names the page and the check:
  `foreign_history_<page>_<check>`, where `<page>` is `entry`
  (`AIFDDTLmeisai`) or `result` (`AIFDDT1meisai`) and `<check>` is one of
  `heading_count`, `title_count`, `title_not_first`, `title_shape`,
  `account_digits` and `currency_mismatch`. They replace
  `foreign_history_account_mismatch` and `foreign_history_currency_mismatch`.
  The codes are closed; no page text or digits are logged.

Options considered: padding the selector to seven digits (rejected: no real
selector length rule is recorded, and stripping both sides needs none) and
reading the account from the heading instead of the selector (rejected: the
selector is what the request sent; the heading only confirms it).

Verification: `foreign-ordinary.test.ts` covers the padded, unpadded and
full-width headings, refused superscript and circled digits, and every
sub-code on both pages, with invented digits. The next owner-approved SMBC
Direct run either stores the AUD history or names the failing check.

Correction 2026-12-10: the zero-padding guess was not the cause. The first run
with the sub-codes (2026-12-10 04:58 UTC) refused with
`foreign_history_entry_title_count`, and an owner-approved read-only look at
both pages the same day showed why: the account `dl.item` holds its own
`dt.title` (the account heading) and a `dd.detail` that nests the
`通貨・現在残高` list, which carries a second `dt.title`. The check counted
every descendant `dt.title`, so it saw two. It now counts only the item's own
child `dt.title`, and still refuses a visible nested `dt.title` that contains
`外貨` as a duplicate account heading; the other checks are unchanged. Both
pages show the account number with the same six digits as the selector, so the
zero-padding rule above is kept only as a tolerance, not as the observed shape.

## Amendment 2026-12-12: the acceptance lane

- Status: accepted (merged 2026-12-12 in
  [#1965](https://github.com/risu729/kogane/pull/1965))
- Date: 2026-12-12
- Decided by: the owner chose that a per-card debit-account setting
  authorizes automatic settlement (2026-12-11 16:39 UTC,
  [ADR 0139](0139-card-debit-account-settings.md)); the lane below was
  decided by an agent on merit
- Carried by:
  [ADR 0139, amendment 2026-12-12](0139-card-debit-account-settings.md#amendment-2026-12-12-rule-card-settlement-auto-v1-accepts-what-a-setting-covers),
  `services/processor/src/card-settlement-auto.ts`

"Automation rollout" above said a later acceptance lane must record a rule
decision under a versioned, owner-authorized policy, reuse the guarded atomic
settlement writer, preserve manual decisions, support withdrawal, and never
fabricate a human approval receipt. That lane exists now:
`card_settlement_auto`, rule `card-settlement-auto-v1`.

- The owner's authorization is a live per-card debit-account setting
  (ADR 0139), not a model's confidence. The scope it binds is the card
  account, the bank account and the due-date period; ownership, completeness,
  two-sided uniqueness, current facts, no contrary evidence, no prior
  rejection or withdrawal and allocation availability are checked as the
  shadow counts check them.
- Each acceptance is a `rule` decision with no operation, written through the
  same writer as `card-settlement.accept` and re-checked inside its batch;
  no approval or receipt row is written for it.
- A person's decision is never superseded: the rule accepts only proposed
  candidates and withdraws only acceptances that are still its own latest
  decision.
- INV07 is amended with it
  ([ADR 0001, amendment 2026-12-12](0001-domain-axes.md#amendment-2026-12-12-card-settlement-auto-v1-accepts-card-settlements)),
  and so is the change lifecycle
  ([rule decisions](../change-lifecycle.md#rule-decisions-outside-the-lifecycle)).

The account-number scope of the v1 assessment above is not used by the lane:
a setting names the bank account entity, and the debit's login's connection
review supplies the account count (ADR 0139, slice 3).

## Amendment 2026-12-21 shared bank windows

Accepted (merged 2026-12-22 in
[#2111](https://github.com/risu729/kogane/pull/2111)).
[Issue 1491](https://github.com/risu729/kogane/issues/1491) tracks the cost of
reads that repeat work over the same history.

### Context and alternatives

The [repeated due date amendment](#read-cost-amendment-repeated-due-dates)
avoids a second query for the same date. Each distinct date still makes the
bank adapters rank all captures. D1 query analytics for CORE on 2026-12-20 UTC
recorded 865 executions of the debit-window query, 77,392,953 rows read and
93.6 seconds in aggregate. These figures include any use of that query outside
the sweep. Reading all debits into the Worker would lose the existing memory
bound. Restricting observations by date before ranking would allow an old debit
to reappear when a newer capture moves it out of the window.

### Decision

On a cache miss with a valid CORE revision, query the requested due date and
up to 31 other distinct uncached dates from this statement page. The two
existing bank adapters still choose the newest provider row first. Compare
its civil date with each inclusive seven-day interval in SQLite. Rank matches
by debit id **within each date**, keep the same first 1,000 and resolve
ownership once per retained observation id. Overlapping windows each contain
their own copy. A single date or an unavailable revision uses the existing
single-date SQL.

Fetch at most 2,001 matches, in requested-date order and then id order. If a
2,001st row exists, discard its whole date and every later one. Obtain them
again if demanded. The first date always fits. Keep the existing limit of 32
dates and 2,000 rows, and recheck the CORE revision before every reuse and on
both sides of a miss. A change during the read leaves only the demanded
window usable for its current statement.

### Consequences and verification

The sweep still counts each statement's logical rows. It keeps the existing
proposal, debit-account evidence and guarded decision paths. No schedule,
schema, revision trigger, view, ownership or adoption policy changes. To
revert, remove the grouped reader and keep the single-date cache.

The
[cost measurements](../card-settlements.md#sharing-bank-reads-for-repeated-due-dates)
compare both paths on the same synthetic rows. The tests compare all columns,
ordering, overlapping and clipped windows, an empty date, the no-statistics
plan, visibility and source changes and the resulting proposal evidence.
Production cost after deployment remains to be measured.
