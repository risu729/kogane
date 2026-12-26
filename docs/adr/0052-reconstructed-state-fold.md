# ADR 0052: Reconstructed state is a pure fold over a provisional adopted-event input, compared with reported snapshots

- Status: accepted (merged 2026-10-08 in #579); amended by
  [ADR 0154](0154-own-transfer-auto-rule.md#the-reconstructed-state-applies-it)
  (a whole transfer between two own accounts is applied, not held) and by the
  amendments below
- Date: 2026-10-08
- Issue: #550 (state at a date: reconstruct balances and
  holdings from adopted events), first PR (engine only)
- Carried by: [reconstructed state](../reconstructed-state.md),
  `packages/domain/src/reconstruction.ts`,
  `packages/domain/test/reconstruction.test.ts`

## Context

Phase 11 asks what adopted events imply from a starting snapshot, beside what
the provider reported
([roadmap](../roadmap.md#layers-8--11--dated-reported-and-reconstructed-state)).
The reported side exists: [reported state on a date](../reported-state.md)
([ADR 0019](0019-dated-reported-state.md)) lists, per account, the latest
complete capture before the end of a date, with each balance's registry metric
(measurement kind, sign meaning) and its decimal-v1 value or its absence.

The event side is thin and not uniform:

- Only two writers put rows into `economic_event_revisions`
  ([economic events](../economic-events.md)): card purchase recognition (0047;
  `purchase`/`refund` on the `purchase-recognition` basis, one leg on the card
  account) and the card settlement review (`card_settlement`, state
  `debited`, a `cash-movement` decrease on the bank account and an
  `unresolved` `obligation-change` leg without a value on the card account;
  a withdrawal is a later revision in state `unknown` without legs).
- They name the leg subject differently: card purchases write
  `account:<accounts.id>` (`packages/domain/src/card-purchase.ts`, the 0047
  insert guard), card settlements write the bare account id
  (`services/processor/src/card-settlement-commands.ts`). Settlement evidence
  is a JSON array of id strings, not `SourceFactRef` objects.
- Revisions carry one `effective_time_json` and a writer-set `created_at`;
  there is no history cursor, so when a revision became adopted knowledge is
  not recorded.
- No parser emits a transaction-history coverage claim (`window` or
  `event-feed`): every family's history coverage is `unknown` today.

So no real account can produce a complete reconstruction yet. Bank accounts
have start snapshots but their only events are reviewed card settlements;
card accounts have purchase events but no reported container (Vpass and
MyJCB are not snapshot containers). This ADR says so instead of waiting for
it to change.

The hand-off contract between the writers and the readers of adopted events
(#549 and the common guard, ADR 0054 in preparation) will fix which revisions
are adopted at a knowledge cut, the claim keys and the subject form. External
design advice relayed by the owner on 2026-10-08 (advice, not a decision;
reviewed against the code and recorded below) and the common-contract design
review shaped the provisional input this PR uses.

## Options considered

1. **Wait for the hand-off contract.** Rejected: the fold, the start/end
   rules, the Tokyo boundary, the closed codes and the manifest do not depend
   on it, and without them the contract has no consumer to be checked against.
2. **Fold straight over the 0032/0047 tables.** Rejected: it would bake today's
   two subject forms, `created_at` as knowledge time and the settlement
   evidence form into the fold, and every correction of the contract would be
   a fold change. The read side's `reconciliationSignals`
   (`packages/read-model/src/events.ts`) shows the cost: it binds one subject
   string to both `economic_legs.subject_ref` and
   `balance_observations.source_account`, a provider-local label, and takes
   the newest balance by id without a start or a completeness rule.
3. **A pure fold over an explicitly provisional input** that an adapter fills
   from the stored rows. Chosen. The input is tagged
   `provisional-adopted-events-v1`, every field the fold reads is declared,
   and the hand-off contract replaces it.

## Decision

1. **Inputs.** `ProvisionalAdoptedEventSet` (revisions with `commitRef`,
   typed legs, typed times, `(book, key)` claims, adapter flags, family and
   history coverage, pins), a start and an end reported side (`StartSnapshot`,
   `EndReported`, each pinned by its reported-state `contextId`), a
   `ReconstructionRequest` (accounts, start and end date, basis
   `cash | trade-date | settlement-date`, `knowledgeAt` and the
   `knowledgeCut { coreEpoch, commitSeq }` the adapter resolved it to) and the
   `FoldPolicy` `reconstruction-fold-v1`, passed explicitly; no parameter has a
   default, and any other content under that id is refused.
2. **Knowledge.** `{ coreEpoch, commitSeq }` is a history cursor the common
   guard supplies (ADR 0054, in preparation). It is not a D1 bookmark, and
   `created_at` is never evidence of adoption: `recordedAt` is carried for
   information only. `selectKnowledge(set, cut)` first selects the revisions
   committed at or before the cut, then resolves every event's active revision
   over the whole chains (cross-event supersession included): active means
   committed by the cut with no successor committed by it. Only then does the
   fold filter by range, account, instrument, kind or leg, so a correction of a
   date, an account or an instrument and a dateless withdrawal always take part.
   Holders of a claim at the cut come only from those active revisions. A
   successor committed before its predecessor, a pointer to a revision the input
   lacks, a cycle, or two active revisions of one event make the chain
   `revision_chain_inconsistent`; a revision without a commit, or with a commit
   of another epoch (a restored backup starts a new history), is
   `knowledge_unlogged`, and so is every revision of its event. The exported
   provisional names (`ProvisionalCommitRef`, `ProvisionalKnowledgeCut`,
   `PROVISIONAL_CLAIM_BOOKS`, `PROVISIONAL_LEG_EFFECTS`, …) are prefixed so that
   the common contract's own names can be exported beside them. That no name
   collides was verified by a merged typecheck against the guard's
   `economic-contract.ts` on 549-g1 at `61e4e8b`; it must be repeated whenever
   either branch moves. An input the adapter already resolved
   (`resolved-at-cut`) is only checked for one revision per event.
3. **Leg effects.** A `movement` (`increase` or `decrease`) is what moved and
   is applied once; a `breakdown` (principal 100 and fee 1 of a 101 debit)
   and a `correspondence` (the obligation a payment reduces, the settlement of
   a trade) refer to a movement by `ofLegIndex` and are never added. Basis
   selects one leg basis and one time role with no fallback: cash →
   `cash-movement`/`posting`, trade-date → `trade-date`/`trade`,
   settlement-date → `settlement-date`/`settlement`. Kind/state → effect:
   `captured`/`debited`/`credited`/`confirmed` applied;
   `authorized`/`requested`/`in-transit`/`proposed` shown apart;
   `canceled`/`returned`/`unknown` no effect; anything else unknown.
4. **Placement.** Capture instants are projected to Asia/Tokyo before
   `compareTemporal`. The window runs from the start capture to the end
   capture of the cell (a stale capture moves the window, it does not drop
   events); without a start it starts after the start date, without an end it
   ends with the end date. An event instant is ordered against a capture
   instant exactly (only an equal instant is a boundary candidate); a date on
   a capture's Tokyo day is a boundary candidate, counted apart and never
   adopted. An unknown time, a missing time of the basis's role, two of them,
   a period overlapping a capture's day, or a date or period in another zone
   than Asia/Tokyo is `event_time_unknown`. A leg is placed before any hold
   that depends on it: an unmapped state, an unresolved account, an own
   transfer, an inexact or negative value hold a leg only inside the window,
   on its boundary or without a time; knowledge, chain and adapter-flag
   blocks do not depend on the date.
5. **Fold and output.** Per (account, unit) and (account, instrument): the start
   (one stock balance with `asset-positive` or `liability-positive` sign,
   negated when liability-positive; or one identified position), the
   reconstructed figure in exact decimals, applied / pending / boundary counts
   and totals kept apart, ignored counts by disposition, unknown references,
   closed gap codes, the partition (`complete`, `partial-verified-scope`,
   `not-computable`) and `needsReview`. The figure is absent with a reason
   whenever the start, a movement's value, its effect, its time, the chain, the
   knowledge, an adapter flag, a duplicate claim or an own transfer blocks it;
   it is never zero by default. Two active events holding one `(book, key)` are
   both marked and never resolved. An active revision's adapter flag reaches
   every requested cell its chain touched (its own legs and those of every
   revision it superseded), so a flagged withdrawal without legs still blocks
   the cell of the movement it withdrew. A revision with movements on two own
   accounts is held (`own_transfer_held`). Nothing is totalled across accounts;
   `netWorth` is `"not-computed"`.
6. **Explanation.** Against the end figure in the same orientation: the
   remainder `reported − reconstructed` (exact whenever both are, never
   absorbed or written), late-recorded movements as `explainLate(baseline,
   now)`, a pure diff of two selections of one scope (the baseline is the cut
   the adapter resolves for the end capture), pending shown apart and
   same-day boundary candidates. Statuses: `reconciled` only for a zero
   remainder with no gap and no boundary candidate;
   `consistent_with_boundary_exclusion` / `_inclusion` as candidates;
   `difference_unexplained`; `not_comparable` (`reported_end_missing`,
   `same_capture_as_start`,
   `reported_end_not_exact`, `reconstruction_incomplete`,
   `snapshot_basis_unknown`, the last also for every basis but cash, since no
   container says which basis its figure reflects, ADR 0004);
   `unavailable` (`no_reported_container`, a cell of an account no reported
   container lists; a card account produces no cell at all on the cash basis,
   since its movements are on the purchase-recognition basis and are listed
   as `other_basis`). Coverage that is not complete is never reconciled, even
   at a zero remainder. Boundary candidates are tried all in or all out:
   start and end candidates whose subset alone would explain the remainder
   leave it `difference_unexplained`.
7. **Reproducibility and bounds.** The manifest pins schema, engine release,
   input contract, resolution, policies, zone, basis, range, accounts,
   `knowledgeAt`, the cut and the baseline cut, both reported context ids, the
   event-set version and adapter release, the writers and the adapter's
   identity, evidence-alias and coverage releases, the coverage rows in
   canonical order, FX reference and policy
   references. `canonicalReconstructionManifest` returns its canonical text
   synchronously; the caller digests it with `canonicalDigest`. An input over
   5,000 revisions or 20,000 legs is refused (`event_budget_exceeded`), a
   reported side over 5,000 rows (`reported_budget_exceeded`) and over 1,000
   coverage rows of a kind (`coverage_budget_exceeded`) likewise; nothing is
   cut.
8. **What the engine can and cannot verify.** The engine never verifies
   `setVersion` against the content it is handed: the version is the
   adapter's word, pinned as given. Re-running the selector on a selection
   catches edits of derived fields (statuses, supersession, holders) but not
   an edited input row, which re-selects consistently. A full-chains baseline
   must carry the same `setVersion` as the selection (one set read at two
   cuts); sets resolved by the adapter at each cut may carry their own.

## Consequences

- Cost, a limit to fix before a Worker calls this: legs are indexed by
  (account, unit) once and each selection is checked once, but checking a
  selection re-runs the selector and compares canonical text. At the budget
  (5,000 revisions, 20,000 legs) on `bun` locally, a selection takes about
  60–90 ms and the fold 0.45–0.72 s without a baseline and 0.92–1.38 s with
  one, over 100 to 20,000 cells (most of it the selection checks).
  Branding the selector's output (a module-private `WeakSet`) instead of
  re-checking it is left to the PR that moves the selector; nothing was
  measured on workerd.
- No migration, no read path, no route, no UI: the adapter over the stored
  rows, `GET /api/v2/reconstructed-state` and the panel beside `/state` are
  later PRs. Nothing in production computes a reconstructed state yet.
  (2026-10-09: the adapter and query landed with ADR 0058, and the route,
  an agent read and a page of its own, `/reconstruction`, with its amendment
  of that date.)
- The subject tolerance (`account:<id>` from card purchases, the bare id from
  card settlements) is an adapter rule, not a decision about the canonical
  form; the fold sees only a resolved `accountId` or null.
- The reported side reads identity as it is today (ADR 0019); identity as of
  the date and identity-meaning changes are adapter flags
  (`identity_changed`) that the fold maps to needs-review, never applied.
- Own transfers stay held although the advice names same-owner, same-currency
  cash transfers as the common guard's first family: whether the fold may
  apply them once that guard adopts them is held below.
- `economic-events.md` and `packages/read-model/src/events.ts`
  (`reconciliationSignals`) are unchanged.

### External advice: adopted / changed / deferred

| Advice                                                                              | Here                                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Select decisions at the knowledge cut, resolve active revisions, then filter        | Adopted: `selectKnowledge` is a separate pure step whose output is the fold's input                                                                                                                                                                                                                                                                                                                          |
| Separate the movement, its fee breakdown, trade/settlement correspondence, boundary | Adopted: leg `effect` `movement`/`breakdown`/`correspondence` with `ofLegIndex`; boundary candidates are their own component, never adopted                                                                                                                                                                                                                                                                  |
| Past holders from the cut's selected claims, not from a current-live guard          | Adopted: active-at-cut from `commitSeq`; duplicate `(book, key)` holders from active revisions only                                                                                                                                                                                                                                                                                                          |
| Never infer adoption from creation time; a history cursor distinct from bookmarks   | Adopted: `commitRef { coreEpoch, commitSeq }` from the common guard (ADR 0054, in preparation); `recordedAt` informational; a late part is a diff of two selections                                                                                                                                                                                                                                          |
| Manifest pins identity, evidence alias, coverage, snapshot, FX, policy, engine      | Adopted, exactly: the engine release, the fold policy id, both reported-state context ids (which pin the snapshots), the adapter's identity, evidence-alias and coverage release names (names only: their content is the adapter's word), the family and history coverage rows themselves in canonical order, and the FX reference and policy references as fields the adapter fills (no FX is applied here) |
| Exclusivity by book × consumption key for every writer                              | Changed for the fold: claims are `(book, key)` and duplicates are detected on them, not on evidence ids; the common guard itself is deferred to the #549 contract PR                                                                                                                                                                                                                                         |
| An adapter over the real writers, joining the common guard                          | Deferred to the #549 contract PR and #550's adapter PR                                                                                                                                                                                                                                                                                                                                                       |
| Identity-meaning change → needs-review / indeterminate                              | Noted as adapter responsibility: the adapter sets `identity_changed` (and `alias_conflict`, `claim_conflict`, `writer_unsupported`); the fold never applies through                                                                                                                                                                                                                                          |
| Residual zero with incomplete coverage is never promoted; unknown stays unknown     | Adopted: `reconciled` requires complete coverage; absent stays absent                                                                                                                                                                                                                                                                                                                                        |

### Held for the hand-off contract

1. What is handed over: active revisions at a cut (derivable) or an explicit
   published event-set version; who mints the version id, a digest or a
   stored row (a migration of #549, not of #550); whether the lot engine
   (#556) reads the same version.
2. Where trade, settlement, posting and usage dates live (0032 stores one
   `effective_time_json` per revision) and how the adapter maps today's
   `effective` per writer (purchases → `usage`, settlements → `posting` is
   this PR's assumption); no fallback between roles.
3. The state → effect table for transfer and payout families, especially
   `in-transit`, `requested`, `returned` and a retired `unknown` (no effect or
   effect unknown); v1's table is provisional.
4. The canonical subject form (`account:<id>` or bare); whether existing
   settlement legs are tolerated or re-revised; how a unit or subject names an
   instrument holding.
5. How legacy `fee` and `unresolved` legs map: a breakdown or correspondence
   of which movement, and whether a fee can ever be an additional movement of
   its subject. The sign convention: the fold reads a movement's direction
   from its role and its value as a non-negative magnitude, and refuses a
   negative movement or breakdown as `leg_sign_unknown` rather than negating
   it twice; 0032 allows signed coefficients, so the contract must say
   whether a stored negative value can occur and what it means.
6. Own transfers: adoption, withdrawal and re-allocation, in-transit across a
   snapshot boundary, and one live holder per `(book, key)` across every
   writer, so a bank debit row is never both a settlement movement and a
   transfer or expense movement; and whether the fold may then apply them.
7. Who produces family and history coverage per account, family and window,
   and whether it is part of the set version.
8. The commit sequence: assigned by the common guard (ADR 0054), its scope,
   same-cut ordering and how an instant cut is resolved to a sequence; how the
   existing rows without one are back-filled or stay `knowledge_unlogged`.
9. Evidence form: settlement `evidence_support_json` strings against
   `SourceFactRef`; normalisation; matching one evidence id across
   re-captures.
10. Identity pinning: legs fix the account at write time while the start
    snapshot uses today's mappings.
11. Which basis each provider container's balance or position reflects
    (posted cash, trade, settlement) needs the owner's confirmation before a
    trade or settlement comparison is supported (ADR 0004).

## Verification

`packages/domain/test/reconstruction.test.ts`, synthetic inputs only
(invented ids such as `account:test:a` and `instrument:test:alpha`, round
amounts, invented dates and commit sequences): exact fractional and
eight-place folds, units never mixed, missing start absent with the flow
listed, inexact movement, empty set with unknown and with complete coverage,
history recomputed when filled, correction before and after the cut with the
late part, account and date corrections that never revive the old revision,
dateless withdrawal, settlement accept then withdraw at revisions 2 and 3,
cross-event merge and split, retirement, authorised and canceled purchases,
two live revisions and a cycle, commit order over `recordedAt`, unlogged
knowledge, adapter flags, duplicate `(book, key)` and the non-duplicates,
the Tokyo boundary of a `16:00Z` capture, unknown and other-role times, the
101 = 100 + 1 movement and breakdown, the same between two own accounts held,
trade and settlement never both applied, liability-positive start, refused
starts, boundary statuses, unavailable and not-comparable ends, permutation
giving the same output and context id, the budget refusal, and refusals of
unknown keys, another policy and a tampered selection.
`mise run //packages/domain:ci` and `mise run ci:root` locally. No production
data, D1 or Workers were involved.

## Amendment: stored rows reach the fold through the knowledge selector (2026-10-09, ADR 0058)

Status: accepted (merged 2026-10-09 in #592).

- **Resolution.** For stored rows, which revision is in force at a cut is now
  decided by the knowledge selector (`packages/domain/src/knowledge-selector.ts`
  over `packages/read-model/src/economic-selector.ts`), from the 0070 commit
  log: a revision's commit is the one its seal names, and supersession at a cut
  is what a commit at or before it declares in `supersedes`, not the stored
  pointer. The B adapter hands the fold a `resolved-at-cut` set, so the fold's
  own chain resolution becomes input validation (two committed revisions of one
  event are `revision_chain_inconsistent`). `recordedAt` was never used to
  resolve and stays informational; the fold's full-chains path is unchanged
  for its tests. `explainLate` is fed two selector selections.
- **Held items** after ADR 0058. Answered: 2, times are read from
  `economic_event_times` only, and this ADR's assumption that a settlement's
  0032 effective time is its `posting` time is withdrawn (0070 forbids it), so
  a settlement without a posting time row is `event_time_unknown`; 8, the
  commit sequence is 0070's, an instant resolves to a sequence in SQL, and
  revisions before the log stay `knowledge_unlogged` until a logged revision
  supersedes them. Mostly answered: 1, what is handed over is the selection at
  a cut and its set version the selector's digest, minted per request and not
  stored; whether the lot engine (#556) reads the same version is not decided.
  Partly answered: 5, a legacy fee or unresolved leg is a correspondence of its
  revision's one movement on another basis, otherwise undeclared
  (`writer_unsupported`); whether a stored negative value can occur, and what
  it means, is not. Narrowed but still held: 4, the subject tolerance is the
  selector loader's (`account:<id>` or the bare id of an existing account),
  still not a canonical-form decision, and how a unit or subject names an
  instrument holding is untouched; 7, no coverage producer exists and the
  adapter declares none (`coverage-producer-none-v1`), which does not say who
  produces coverage; 10, seals are compared with the current identity epoch
  and pins (`identity_changed`), but the start snapshot still uses today's
  mappings. Still held as written: 3, 6, 9 and 11.

## Amendment: compose the validated fold and late explanation (2026-11-12)

- Status: accepted (merged 2026-11-13 in
  [#1329](https://github.com/risu729/kogane/pull/1329))

### Context

The stored-state query called `reconstructState` and then `explainLate` on
the same selections. The fold had already validated both selections and
computed the whole-scope late revision diff to check baseline compatibility.
The second public call validated both selections and calculated that diff
again. It performed no additional SQL, but repeated the selector's complete
canonical equality check.

### Decision

`reconstructStateWithLate` accepts the same untrusted reconstruction input
and returns the fold result and its whole-scope `LateExplanation` together.
Each selection is validated once during that call. The stored-state query
uses this composition instead of calling the two public functions in turn.
The existing `reconstructState` projects exactly its original `{ ok, state }`
or refusal shape from the same validating composition. Standalone
`explainLate` retains its validation and refusal order.

Reconstruction still checks the request, policy, start, end, current
selection, request cut, baseline validity and pair compatibility in that
order. Standalone late explanation still checks baseline before current.
An invalid baseline is mapped to `baseline_mismatch` only in reconstruction.
The returned late diff names active revisions across the whole scope,
including records outside a cell's date window; it is not derived from
per-cell totals. Without a baseline it is null.

No unchecked entrypoint, validation token, boolean bypass or mutable-object
cache is introduced. A later public call validates again even if the same
object was previously accepted. SQL, input bounds, policies, fold engine
release, state/route DTOs, manifests and context digests do not change.

### Consequences and verification

The query avoids one repeated validation of each selection when a baseline
exists. Baseline-free reads retain one validation and have no duplicate work
to remove. Full-result comparisons against the frozen pre-change public
entrypoints cover valid and malformed selections, late corrections,
withdrawals, history cuts, duplicate claims, reordered inputs and mismatched
baselines. The shared read service is compared over synthetic SQLite stores,
including refusals, complete canonical answers and digests. Unit regressions
also preserve the public result shape, refusal precedence and revalidation
after input mutation.

The reduction in repeated validation is visible in the call path; this
amendment claims no newly measured latency improvement. Historical cost
figures and their runtime limits remain in
[reconstructed state](../reconstructed-state.md#limits).
Timings are observations, not test thresholds. No provider, remote D1,
deployed Worker or production financial state is validated by this change.

## Amendment: balances that restate one figure are one start (2026-12-24)

- Status: accepted with the PR that ships it

### Context

Step 5 takes one stock balance as a cell's start. One SBI Shinsei collection
run reads each deposit from two or three lists (`account_balance`,
`yen_deposit_savings_balance` and, for the payment account,
`yen_deposit_account_balance`), and the metric registry maps all of them to
`deposit.balance`. Every SBI Shinsei cell therefore had no start
(`start_ambiguous_metrics`), although its adopted transfers were applied. A
read-only production count of the 14 runs since 2026-12-04 found every
account's lists equal in every run.

### Options considered

1. Name one list per source in a table: a list the provider changes or drops
   silently moves the start, and a disagreement between lists is hidden.
2. Take the sum: counts one deposit twice (INV06).
3. Take one figure only when the rows prove to restate it, and keep the gap
   otherwise.

### Decision

Option 3. Several stock balances of one account and unit are one start when
their metric, sign meaning, capture instant and exact amount are all equal and
each comes from another provider list (snapshot and provider metric). The first
by reference stands for them. Any difference, an amount that is not exact, or
two rows of one list keeps `start_ambiguous_metrics`: a list names each thing
once, so two equal rows of it are two things. The reported end follows the same
rule, so both ends are judged alike, and an end captured at the start's instant
is `same_capture_as_start` whichever list stands for it. The engine release
becomes `reconstruction-engine-v3`; the fold policy and the DTO do not change.

Known limit: two separate deposits that one account reference covers, shown on
different lists with the same metric and the same amount, would read as one.
Different accounts do not meet this: each has its own cell.

## Amendment: a holding can be compared by trade date (2026-12-24)

- Status: accepted
- Decided in: [ADR 0157](0157-trade-events.md#holdings-by-trade-date)

Engine `reconstruction-engine-v4`. Each reported position says how many days
before a trade's date its container may already show it (`tradeDateLeadDays`),
or null when nobody has read which day it follows. On the `trade-date` basis a
position with a known lead is compared with its reported end like a balance, and
a trade dated within the lead after a capture is a boundary candidate of it.
This answers question 11 for SBI Securities' holdings. Every other basis and
container stays `snapshot_basis_unknown`. A cash answer's figures do not change.

## Amendment: a balance's change is also split by the bank's own list (2026-12-26)

- Status: accepted (approved by the owner on 2026-12-26)
- Issue: [#550](https://github.com/risu729/kogane/issues/550)

### Context

A bank account's events are its card settlements and own transfers. Its salary,
cash withdrawals and fees are rows no event records, so every bank cell ends
with a difference that says nothing about its cause. The bank's transaction list
does: the runs that read the balance also store the list. Read-only production
counts on 2026-12-26 compared, for every pair of runs, the change of the balance
with the sum of the rows the later run's list has and the earlier one's had not:

- SBI Shinsei, its two-year list (`savings-activity`), both yen accounts: every
  pair adds up exactly (666 of 666 each), and no row disappeared or changed its
  amount. The top page's list does not work: it holds only the newest ten rows
  whatever period it states.
- SMBC, its monthly lists: 6 of 10 pairs add up. The other four all involve one
  run whose balance is not the balance its newest row states.

### Options considered

1. Create an event for every row of the list, so that the fold explains the
   balance. An event's kind and counterpart would be invented from a row
   (INV07), and it is a much larger decision: which rows are income or spending.
2. Create one adjustment for the difference. Forbidden by this ADR.
3. Sum the rows by their dates between the two captures. A row on a capture day
   may be on either side, and a bank can list a row late under an earlier date.
4. Split the reported change by the rows newly listed, beside the fold.

### Decision

Option 4. `queryReconstructedState` gives, per cell of a cash answer, the
reported change, the count and total of the new rows an event in force claims,
the count and total of those none claims, and the remainder. The rules are:

- The balance and the list of one end come from the same collection run.
- A row is new when the end list has its bank id and the start list has not. It
  counts once, on the recorded side when an active event claims its key or its
  alias class.
- A remainder is shown as it is. No event and no adjustment is created, and
  nothing of the fold (figures, status, reasons, `difference_unexplained`)
  changes.
- Where the lists may not show every row between the two runs, a closed reason
  replaces the figures. SMBC's balance must equal the one its newest row states;
  the end list must reach back to the start list; no new row may be older than
  the start list's days; no row may have disappeared from the end list's days or
  changed its amount; no page may be missing between two others; the two
  balances must come from two captures; and a new row that only an event of
  unknown standing at the cut claims is not called unrecorded.
- A bank is supported only after the same comparison in production.

The answer's schema becomes `reconstructed-state-query-v5`, whose manifest pins
the rule (`listed-rows-v1`) and the list parses, so every context id changes
once.

### Consequences

- The fold's figure and this split stand side by side and can count different
  rows: one goes by posting dates, the other by what the bank had listed. The
  page says so.
- A cell stays `not_comparable` or `difference_unexplained` even where every row
  is listed. Recording salary or withdrawals as events is not decided here.
- SBI Shinsei comparisons start at the first run with the two-year list
  (2026-11-12 JST). SMBC ones end at the last run the owner approved.
- A row that SBI Shinsei dates after its list's period is stored by a later run
  only ([SBI Shinsei](../sources/sbi-shinsei-bank.md)); if the balance already
  includes it, it is a remainder until then.
- One more statement per cash answer, by key. Past 20,000 rows the split gives a
  reason and the fold is answered as before.

### Verification

`packages/domain/test/listed-rows.test.ts` covers the split and every reason;
`packages/application/test/listed-rows.test.ts` both banks' stored shapes,
claims by key and by alias, an earlier cut, the pins and the bound;
`reconstructed-state-scale.test.ts` the query plan. The wire contract recomputes
every figure from the rows, and the browser test reads the panel. All synthetic.
