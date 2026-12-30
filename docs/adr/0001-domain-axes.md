# ADR 0001: Keep A/B/C/D as provenance, add independent domain axes

- Status: accepted (implementation step A01); the
  [2026-11-06 amendment](#amendment-2026-11-06-a-relation-triples-status-is-its-newest-decision)
  is accepted (owner approved 2026-11-07 13:39 UTC); the
  [2026-11-18 amendment](#amendment-2026-11-18-same-is-an-equivalence-in-adoption)
  is accepted (merged 2026-11-20 in #1420); the
  [2026-11-20 amendment](#amendment-2026-11-20-two-references-of-one-account-entity-are-not-disjoint)
  is accepted (owner's delegation, 2026-12-04); the
  [2026-12-01 statement-month amendment](#amendment-2026-12-01-each-statement-month-is-its-own-measurement)
  and the
  [2026-12-01 release amendment](#amendment-2026-12-01-a-release-removes-the-manual-decision-the-next-identity-run-applies-the-rule)
  are accepted; the
  [2026-12-12 amendment](#amendment-2026-12-12-card-settlement-auto-v1-accepts-card-settlements)
  is accepted (merged 2026-12-12 in
  [#1965](https://github.com/risu729/kogane/pull/1965)); the
  [2026-12-23 amendment](#amendment-2026-12-23-a-stgeorge-history-parse-is-not-a-balance-attempt)
  is accepted (merged 2026-12-23 in
  [#2154](https://github.com/risu729/kogane/pull/2154))
- Date: 2026-09-09; amended 2026-11-06, 2026-11-18, 2026-11-20, 2026-12-01,
  2026-12-11, 2026-12-12 and 2026-12-23
- Review basis: whole-architecture addendum 00, 04 (AR01–AR18), 05, 06, 13 §1–§3
  of the design review of commit `130912af`

## Context

`docs/design.md` classifies every piece of information as A (evidence),
B (observation), C (interpretation) or D (derived). That classification is
correct and stays. The review found that the classification alone does not
decide four things a personal finance system with UI and agent clients needs:

1. Whether two correct numbers may be added (a linked deposit shown by the bank
   and as broker buying power; a total and its breakdown; a statement amount
   and the outstanding debt; regular and restricted points). This is a
   question of metric, scope, rights and adoption, not of layer (AR05, AR06).
2. Which parts of C can be regenerated. Human account mappings, cost-basis
   choices and approvals cannot be re-derived from provider evidence and an
   agent will not reliably propose the same thing again (AR02).
3. Which parts of D must be kept. A submitted report is not a cache (AR03).
4. How the UI and an agent see the same result under the same conditions,
   and how a proposal becomes an adopted judgement without the agent granting
   itself authority (AR13, AR14).

## Decision

Keep A/B/C/D as the classification of where information comes from, and add
independent axes rather than more numbered layers:

| Axis                  | What it decides                                                                                                                       | Where it lives after A01                                                                                                   |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Provenance (A/B/C/D)  | What was fetched, what the provider said, what we decided, what we computed                                                           | unchanged: `docs/design.md`, existing tables                                                                               |
| Business meaning      | Party, institution, source, connection epoch, account, product, pocket, instrument, holding, obligation; typed relations between them | `packages/domain` types (`metrics`, `scope`, `decisions`); persistence in later PRs                                        |
| Processing dependency | A versioned dependency graph: which parser build, metadata build, decision manifest, reference data, price and policy a result used   | `FinancialContext`, `TransformManifest`, `InterpretationContext` in `packages/domain/src/context.ts`                       |
| Update and retention  | Append-only A/B; DecisionLog as the source of truth for C judgements; rebuildable projections versus retained report artifacts in D   | `DecisionRevision`, `Actor`, `OperationReceipt` in `decisions.ts`; `Replayability` in `context.ts`; storage in A06/A09/A12 |
| Control               | Authorisation, adoption pointers, approvals, jobs, retention                                                                          | shared error codes and result contract in `result.ts`; services in A05/A09                                                 |
| Shared Query/Command  | One application service that UI, HTTP and MCP adapt; no client-side or LLM re-aggregation                                             | `QuerySpec`, `FinancialResult`, `Page` in `result.ts`; application package in A08                                          |

The following are explicitly rejected (addendum 04 §3, 13 §6): a physical
four-way split into services or databases, a linear A→B→C→D pipeline as the
whole architecture, a graph database, event sourcing for every write, a
general rules DSL, an optimiser over arbitrary measurement sets, automatic
transactions at institutions, arbitrary SQL through MCP, and a large
financial ontology.

Cloudflare Workers, D1 and R2 stay. Existing evidence integrity, pending
non-publication, leases and seals, manual-revision protection and the
`decimal-v1` normalisation are reused; none of them is replaced.

## Invariants adopted

| ID    | Invariant                                                                                           | Enforced in A01 by                                                                                                                                        |
| ----- | --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| INV01 | Normal corrections to A/B are appended; the original claim is never overwritten                     | unchanged append-only tables; `DecisionRevision.supersedesRevisionRef` models supersession without deletion                                               |
| INV02 | Source ids, economic event ids, operation ids and evidence hashes are different identities          | separate `ref` fields on candidates, allocations, relations, receipts; no shared id type                                                                  |
| INV03 | Different units are never added directly; numeric exactness and semantic certainty are separate     | `addQuantities` / `sumQuantities` return `unit_mismatch`; `MetricDefinition.aggregationRule` and `additivityVerdict`                                      |
| INV04 | The same query in the same context returns the same adopted set, values and explanation             | `selectAdoptedSet` is deterministic and order-independent (tested); `canonicalDigest` for contexts and scopes                                             |
| INV05 | Unconfirmed, missing, unevaluated or partial is never converted to zero or to a complete set        | `ValueState` statuses, `value_not_exact`; `snapshotEligibility`; `adoptedTotal: null`; `compareTemporal` never invents a time-of-day                      |
| INV06 | Within one perimeter the same economic effect is never allocated twice                              | `selectAdoptedSet` step 7 (unknown overlap is unresolved, never disjoint); `checkSourceAllocations`, `checkObligationAllocations`, `checkFillAllocations` |
| INV07 | Automatic proposals do not change adopted economic state until accepted                             | `DecisionRevision.kind` proposal vs acceptance; `TypedRelation.status`; acceptance requires a `planDigest`                                                |
| INV08 | Earlier human judgements are retained as the source of truth needed for rebuilds                    | `DecisionRevision` with server-verified or `legacy-unknown` actor; release-override references the revision it overrides                                  |
| INV09 | A change of price, rule, decision or input creates a new context                                    | `changedContextInputs`, `contextInputsDigest`                                                                                                             |
| INV10 | Partial results before publication are not shown as one completed calculation                       | `FinancialResult.completeness`, `AdoptionResult.completeness`, `OperationReceipt.status` accepted vs published                                            |
| INV11 | A past context cannot bypass current view permissions or evidence exclusions                        | `Replayability.restricted`, `evidence_restricted` error code; enforcement is a service concern (A05/A09)                                                  |
| INV12 | UI and agents use the same business service and never treat their own totals as the source of truth | shared `QuerySpec` / `FinancialResult` contract; adapters in A08                                                                                          |

## Use cases mapped to types

"Represented" means the distinction the use case requires can be expressed
with the A01 types and, where a function exists, is exercised by a test or
fixture. "Deferred" means the type is missing or only a placeholder exists;
the column names the planned PR. Nothing below is a production feature yet.

| UC                                          | Type / module                                                                                     | Status                                                                 |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| UC01 direct vs MoneyForward                 | `connection_contains` vs `same_account` relations; scope relations (SC06 fixture)                 | represented                                                            |
| UC02 credential replacement                 | `ConnectionEpoch` entity                                                                          | deferred (A06)                                                         |
| UC03 family card user vs debtor             | `liable_party`, `beneficial_owner` relation kinds                                                 | represented (relations); per-party aggregation deferred (A07)          |
| UC04 rename, merge, split                   | `replaces_identifier` with `validity`; supersession revisions                                     | represented (relations); migration of existing mappings deferred (A06) |
| UC05 account exists, product unconfirmed    | `CoverageClaim.absenceMeaning`, `ValueState` missing                                              | represented                                                            |
| UC06 self / joint / household               | `ScopeDefinition.perimeterRef`, `Ownership` share or unknown                                      | represented                                                            |
| UC07 linked deposit in bank and broker      | `measurementKind` stock vs capacity, `selectAdoptedSet` (SC01)                                    | represented                                                            |
| UC08 boxes and jars                         | `subset` relations, total-vs-breakdown step                                                       | represented                                                            |
| UC09 current vs available                   | stock vs capacity metrics                                                                         | represented                                                            |
| UC10 multi-currency latest balances         | per-unit `Quantity`, `QualityDimension.freshness`                                                 | represented (units); FX valuation deferred (A12)                       |
| UC11 term deposit maturity                  | obligation and projection types                                                                   | deferred (A10)                                                         |
| UC12 loans and offset                       | `liability-positive` sign, non-additive rule                                                      | deferred (A10)                                                         |
| UC13 pending to posted                      | `pending_to_posted` relation, refund allocation (SC03)                                            | represented                                                            |
| UC14 pending disappeared                    | `snapshotEligibility` on a complete container                                                     | represented                                                            |
| UC15 statement vs debit                     | `card.statement-*` metrics sharing `myjcb:statement` overlap group; settlement allocations (SC02) | represented                                                            |
| UC16 instalments and fees                   | `checkObligationAllocations` (SC04)                                                               | represented                                                            |
| UC17 partial refunds                        | `Allocation.role = refund`, `checkSourceAllocations`                                              | represented                                                            |
| UC18 one card, several modes                | payment-instrument mode history                                                                   | deferred (A06)                                                         |
| UC19 same-currency self transfer            | `checkTransferConservation`; candidate matching                                                   | represented (conservation); matching deferred (A10)                    |
| UC20 remittance with explicit fee           | cross-unit `unit_mismatch`; fee legs (SC05)                                                       | represented                                                            |
| UC21 reference-rate difference              | `PriceObservation.priceKind = reference`; estimate kept apart from fee                            | represented                                                            |
| UC22 in-transit, returned                   | remittance state machine                                                                          | deferred (A10)                                                         |
| UC23 reimbursement vs transfer              | manual `DecisionRevision`, `beneficial_owner`                                                     | represented (records); matching deferred (A10)                         |
| UC24 missing FX, direction, rounding        | `valueAtPrice`, explicit `Rounding`, `inexact_result`                                             | represented                                                            |
| UC25 order, execution, settlement           | `TemporalRole` trade/settlement, `QuerySpec.basisRefs`                                            | represented (types); state machine deferred (A12)                      |
| UC26 split fills                            | `checkFillAllocations` (SC07)                                                                     | represented                                                            |
| UC27 dividends and withholding              | gross/net legs                                                                                    | deferred (A12)                                                         |
| UC28 splits and mergers                     | exact `multiplyByRatio` (SC08); cost-basis policy                                                 | represented (arithmetic); policy deferred (A12)                        |
| UC29 broker transfers                       | transfer relations with cost carry-over                                                           | deferred (A12)                                                         |
| UC30 provider vs own P&L                    | `sourceAuthority`; decomposition test SYN23                                                       | represented (attributes); calculation deferred (A12)                   |
| UC31 same ticker, different asset           | opaque `unitRef`, `same_underlying`, `listed_as`                                                  | represented                                                            |
| UC32 exchange to wallet                     | `checkTransferConservation` (SC09)                                                                | represented                                                            |
| UC33 multi-output chain transaction         | per-output allocations                                                                            | deferred (A10)                                                         |
| UC34 staking, locks                         | pocket and capacity metrics                                                                       | deferred (A11)                                                         |
| UC35 derivatives and margin                 | `unsupported_semantics` error code                                                                | deferred                                                               |
| UC36 price corrections                      | `PriceObservation.sourceClaimRef`, `referenceManifestRef`, `changedContextInputs`                 | represented                                                            |
| UC37 cash-like vs non-withdrawable          | wallet capacity vs nominal (SC11)                                                                 | represented                                                            |
| UC38 card, wallet, shop                     | funding / purchase / settlement events (SC02)                                                     | represented                                                            |
| UC39 points plus cash tender                | multi-tender allocations                                                                          | deferred (A10)                                                         |
| UC40 Suica history vs live balance          | `prepaid.sf-balance-after-transaction` event-reported select-one; window coverage                 | represented                                                            |
| UC41 point transfer request                 | request / debit / credit stages (SC13)                                                            | represented (fixture); state machine deferred (A11)                    |
| UC42 gift cards and regional limits         | issuer and refundability constraints                                                              | deferred (A11)                                                         |
| UC43 regular and limited buckets            | `reward.bucket-balance` with `pocketRef` (SC11)                                                   | represented                                                            |
| UC44 lot-level expiry                       | lot model                                                                                         | deferred (A11)                                                         |
| UC45 inactivity expiry                      | qualifying activity plus `addMonths` (SC12)                                                       | represented (fixture); versioned rule storage deferred (A11)           |
| UC46 tier-dependent terms                   | relation `validity` periods                                                                       | deferred (A11)                                                         |
| UC47 miles vs status points                 | `measurementKind = qualification` (SC11)                                                          | represented                                                            |
| UC48 earned, pending, held                  | `reward.previous-month-earned` period-total                                                       | represented                                                            |
| UC49 minimum, increment, cap                | explicit `Rounding` down on increments (SC14)                                                     | represented (test); offer type deferred (A11)                          |
| UC50 campaign rates                         | offer validity and membership                                                                     | deferred (A11)                                                         |
| UC51 lead time vs expiry                    | `daysBetween`                                                                                     | deferred (A11)                                                         |
| UC52 award value                            | `priceKind = provider-value`; valuation policy                                                    | deferred (A12)                                                         |
| UC53 conversion routes                      | hop-by-hop check (SC14); no optimiser                                                             | deferred (A11)                                                         |
| UC54 award cancellation                     | return claims                                                                                     | deferred (A11)                                                         |
| UC55 platform sales, fees, payout           | net arithmetic (SC10)                                                                             | represented (arithmetic); allocation model deferred (A10)              |
| UC56 reserves and disputes                  | availability states                                                                               | deferred (A10)                                                         |
| UC57 accrued vs paid interest               | accrual model                                                                                     | deferred (A12)                                                         |
| UC58 recurring due amounts                  | projection type                                                                                   | deferred (A12)                                                         |
| UC59 JP / AU rule sets                      | `needs_rule_verification`, `calculationPolicyRef`                                                 | deferred (A12)                                                         |
| UC60 submitted reports                      | `Replayability`, `InterpretationContext.snapshot`                                                 | represented (context); `ReportArtifact` deferred (A12)                 |
| UC61 30-day history                         | `CoverageClaim.mode = window`                                                                     | represented                                                            |
| UC62 empty, failed, partial                 | `snapshotEligibility` (SC15)                                                                      | represented                                                            |
| UC63 later corrections                      | `knowledgeCutoff`, `effectiveTime`, interpretation modes                                          | represented (types); read paths deferred (A04/A06)                     |
| UC64 date-only and time zones               | `TemporalValue`, `compareTemporal`                                                                | represented                                                            |
| UC65 parser updates and rollback            | `TransformManifest`; adoption pointer                                                             | represented (manifest); adoption deferred (A04)                        |
| UC66 evidence exclusion                     | `Replayability.restricted`, `evidence_restricted`                                                 | deferred (A05/A09 enforcement)                                         |
| UC67 agent reads all accounts               | `FinancialResult` coverage and quality, `QueryIntent`                                             | represented (contract); service deferred (A08)                         |
| UC68 agent proposes                         | proposal revisions with agent actor                                                               | represented                                                            |
| UC69 human approves                         | acceptance bound to `planDigest`                                                                  | represented (record); approval flow deferred (A09)                     |
| UC70 concurrency and retries                | `OperationReceipt`, `stale_context`, `idempotency_conflict`                                       | represented (types); enforcement deferred (A09)                        |
| UC71 hostile text in statements             | untrusted-content labelling                                                                       | deferred (A08/A09)                                                     |
| UC72 humans and agents see the same numbers | shared `QuerySpec` / `FinancialResult`                                                            | represented (contract); adapters deferred (A08)                        |

## Explicitly not decided yet

From addendum 13 §1 (right column) and §6:

- A general rules DSL for all reward programs: start with a few versioned
  functions; generalise only after counter-examples exist.
- Canonical identity for every institution: provider-local and unresolved
  identities remain first-class.
- All analytics and tax computations: only ranges with a verified policy
  package are published; no jurisdiction rules are asserted here.
- Database product: D1/R2 stay until load measurements say otherwise.
- The concrete persistence of DecisionLog, adoption pointers, coverage claims
  and read models: A03–A07 decide the tables; this ADR fixes only the
  contracts.
- Automatic transactions at institutions, unlimited point-conversion
  optimisation, arbitrary SQL through MCP, whole-system event sourcing and a
  graph database are out of scope.

## Consequences

- New pure code lives under `packages/<name>/` and is imported by relative
  path; services keep their own lockfiles. `packages/domain` has no runtime
  dependencies and no I/O.
- Every "not additive" outcome is a typed result (`unit_mismatch`,
  `value_not_exact`, `overlap_unknown`, ...), never a thrown string, so
  adapters can return machine-usable errors.
- The metric registry is seeded from the existing `classifyBalance` and
  `classifyActivity` rules and compared against them in tests; the PoC rules
  are unchanged and remain the display path until A07.
- Later PRs must add a metric definition when they add a metric, a coverage
  claim when they add a parser, and a decision revision when they write a
  judgement; the validators reject unknown keys so contract growth is
  reviewed.

## Verification

Locally with synthetic data only: `mise run //packages/domain:typecheck` and
`bun test` in `packages/domain` (SYN01–SYN24 and per-module unit tests),
`mise run //packages/domain:ci`, `mise run ci:root`, and repository lint via
`hk`. No production data, D1 or Workers were involved.

## Amendment 2026-11-06: a relation triple's status is its newest decision

- Status: accepted (merged 2026-11-06 in #957)
- Date: 2026-11-06
- Carried by: `projectionRelationsSql` in
  `packages/read-model/src/balance-projection-sql.ts`, `RELATION_SQL` in
  `services/processor/src/balance-projection-job.ts`,
  `SCOPE_RELATION_RELEASE` (`scope-relations-v2`) in
  `packages/read-model/src/balance-projection.ts`,
  [balance read model](../balance-read-model.md#how-a-row-gets-its-state),
  [decision log](../decision-log.md), [projection input](../projection-input.md)

### Context

`TypedRelation.status` (INV07 above) is stored as `entity_relations.status`, and
the table is append-only (migration 0029). Every judgement appends a row with
its own decision, whose `subject_ref` is that row's id: `relation.accept` and
`relation.reject` (`packages/application/src/operations/relation-writes.ts`)
write `accepted` or `rejected` rows; accepting a reconciliation proposal
(`services/processor/src/reconciliation-commands.ts`, whose kinds include
`statement_covers`) and the card purchase provider link
(`services/processor/src/card-purchase-job.ts`, `pending_to_posted`) write
`accepted` rows; and an agent's `reconcile.propose`
(`packages/application/src/propose-store.ts`) writes a `proposed` row for any
relation kind. No relation write sets `superseded_by` on an earlier relation
decision, and the 0029 trigger could not let it: a decision is superseded only
by a later decision on the same `subject_ref`, and each row is its own subject.
So the history of one relation is every row of its triple (kind, `from_ref`,
`to_ref`), and which row is in force is a reader's rule.

The balance projection read every row of `same_account`,
`connection_contains`, `account_has_pocket` and `statement_covers` and turned
each `accepted` one into a scope relation. A `relation.reject` after a
`relation.accept` of the same triple therefore left the acceptance in force:
two scopes the reviewer had separated stayed one measurement (`same`), or a
containment stayed a `subset`, until the end of time. The CORE schema has no
view that names a triple's current row.

### Options considered

1. **Keep reading every row.** Rejected: a rejection could never withdraw an
   acceptance, which is the defect.
2. **The newest row of any status**, as the change lifecycle's plan reads a
   triple's `current_status` (`created_at DESC, id DESC` in
   `packages/application/src/operations/targets.ts`) and as
   `LISTED_AS_SQL` reads `listed_as`. Rejected for adoption: an agent's
   proposal appended after an acceptance would then withdraw it, so a
   proposal would change an adopted set, against INV07 and the agent API's
   guarantee that a proposal changes no balance
   ([agent API](../agent-api.md#proposals-are-not-adoptions)).
3. **The newest decision; a proposal never supersedes a decision.** Chosen.
4. **A CORE view of current relations that every reader joins.** Not now:
   it is a migration, the readers below order a triple's rows in three
   slightly different ways, and moving each onto one view needs its own
   equality proof. This amendment states the rule a view would implement.

### Decision

- A relation triple's current row is its newest **decision** (`accepted`,
  `rejected` or `released`), ordered by `created_at` and then `id`, newest
  first, the change lifecycle's order. A triple with no decision reads its
  newest proposal, which adopts nothing. A later `proposed` row never
  replaces a decision. The validity window (`valid_from`, `valid_to`) is not
  part of the triple and does not order it. `released` is the stored form of
  the domain's `superseded` (`RELATION_STATUS_STORAGE`,
  `packages/domain/src/decisions.ts`): a judgement that the relation no
  longer holds, so it withdraws an earlier acceptance as a rejection does. No
  command writes it today. Relation ids are digests, not a sequence, so the
  `id` tie-break only makes the order total: each decision's plan pins the
  triple's row count, so of two commits planned against the same count the
  second writes nothing, and a tie needs a later plan committed within the
  same millisecond as the first.

- The balance projection reads exactly that row per triple
  (`projectionRelationsSql`) and, as before, adopts only `accepted` rows. Rows
  stay in `id` order, so a store with one row per triple captures the same
  input it captured before. The declared-relation budget (5,000) now counts
  current triples, still with one row read past it so a larger set is
  refused, never cut.

- The rule changes what the projection makes of an input, so the scope
  relation release moves to `scope-relations-v2`. The release is part of the
  build digest and of the stored input manifest, as for
  [ADR 0015](0015-source-authority-v2.md).

- Readers of `entity_relations`, and the rule each applies today:

  | Reader                                                                                                 | Kinds                                 | What it reads                                                                                                                                                                                                                                                                                         |
  | ------------------------------------------------------------------------------------------------------ | ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | Balance projection (`projectionRelationsSql`)                                                          | the four scope kinds                  | this rule                                                                                                                                                                                                                                                                                             |
  | Change lifecycle plan (`RELATION_SQL`, `targets.ts`)                                                   | any                                   | row count (the plan pin) and this rule, shown as the target's current status ([ADR 0017's amendment](0017-card-purchase-review-commands.md#amendment-2026-11-06-a-later-proposal-never-replaces-a-relation-decision))                                                                                 |
  | Instrument candidates (`LISTED_AS_SQL`, `instrument-resolution.ts`)                                    | `listed_as`                           | this rule (ADR 0017's amendment)                                                                                                                                                                                                                                                                      |
  | Account candidates (`ACCOUNT_RELATIONS_SQL`, `account-candidates.ts`)                                  | `connection_contains`, `same_account` | this rule ([ADR 0077's amendment of 2026-11-08](0077-account-connection-candidates.md#amendment-2026-11-08-a-later-proposal-never-replaces-a-pairs-decision)); the rows migration 0029 backfilled under a since-rewritten key (`LEGACY_CONNECTION_RELATIONS_SQL`) by id, only to map each to its pair |
  | Pending-to-posted candidates and merge guard (`card-purchase-candidates.ts`, `card-purchase-job.ts`)   | `pending_to_posted`                   | row count and this rule, by `created_at` and then insertion order (`rowid`) (ADR 0017's amendment)                                                                                                                                                                                                    |
  | Card settlement ownership (`card-settlement-ownership.ts`), card ownership read (`card-ownership.ts`)  | `liable_party`, `beneficial_owner`    | this rule per owner reference by insertion order (`rowid`) over both account aliases, adopted only when `accepted` with an unsuperseded decision (ADR 0017's amendment); the 0044 view `card_settlement_fact_ownership`, which no reader queries, keeps the newest row of any status                  |
  | Ownership declaration context, ownership review pin, operation revision pins, instrument history count | ownership kinds, `contradicts`, any   | row counts: any recorded claim blocks a self-declaration, and a pin moves on every new row                                                                                                                                                                                                            |
  | Instrument history, instrument temporal legacy blockers, economic row readiness pins                   | `listed_as`, `beneficial_owner`       | every row, deliberately: a history, a list of unlogged legacy rows, and an evidence pin (the readiness outcome is always `ownership_unresolved`)                                                                                                                                                      |
  | Projection input manifest (`PROJECTION_INPUTS_SQL`)                                                    | any                                   | count of `accepted` rows: a change detector next to the decision count, not a status; a rejection moves the decision count and the CORE source revision                                                                                                                                               |
  | Delegated reversal (`delegation/reversal.ts`)                                                          | any                                   | the one row a receipt names, by id                                                                                                                                                                                                                                                                    |

  The order differs only where two rows of one triple share a `created_at` (an
  `id` tie-break against insertion order) or where `created_at` order and
  insertion order disagree. When this amendment merged, the plan, instrument
  candidate, pending-to-posted and ownership readers still took the newest row
  of any status, so a later proposal could hide a decision;
  [ADR 0017's amendment of 2026-11-06](0017-card-purchase-review-commands.md#amendment-2026-11-06-a-later-proposal-never-replaces-a-relation-decision)
  moved each onto this rule in its own order, with its own equality proof.

### Consequences

- No migration and no operator step. After deploy the build digest differs,
  so the first projection tick (flag on) finds no complete snapshot under it,
  captures afresh and builds and publishes a new snapshot, as for ADR 0015.
  A build already in progress at deploy finishes from the input it fixed
  (which holds every row, [projection input](../projection-input.md)) and may
  still carry a withdrawn acceptance; the next tick replaces it. An operator
  can confirm the change with an aggregate read of the READ database: the
  active snapshot's `input_manifest_json` names `scope-relations-v2`.
- A triple whose acceptance a later rejection or release withdrew stops
  contributing `same` or `subset`; its scopes go back to whatever the
  disjointness policy and authority say, usually an unknown overlap. Nothing
  else changes: a triple with one row, or whose newest decision is the
  acceptance, reads as before.
- A store whose relation rows exceed 5,000 but whose current triples do not
  is now built instead of refused. The read still visits each row of the four
  kinds once, by the same keyed range of `entity_relations_to` or `_from` on
  the kind that the shipped text used, and ranks them with one sort
  (`row_number()` over the triple, as `LISTED_AS_SQL` ranks `listed_as`), so
  its cost grows with the stored rows as before. A correlated newer-row check
  was rejected for cost: no index covers the whole triple, so each check reads
  every row sharing (kind, one reference), which is quadratic in a long
  history of one triple (an agent re-proposing it, say) or in many triples
  onto one reference.
- The rule is per exact triple. Two references to one thing are two triples:
  a `connection_contains` that migration 0029 recorded under a connection key
  the one-time identity-value rewrite (migration 0063) later replaced is not
  withdrawn by a rejection recorded under the current key. No balance
  candidate has a `connection:` scope today (a candidate's scope is
  `source_account:` or `source-local:`), so no balance row depends on it.

### Verification

Synthetic data only. `services/processor/test/balance-projection.test.ts`
captures a fixed input after accept-then-reject, reject-then-accept, a
same-instant pair, a proposal after an acceptance and a reversed triple; it
fails on the shipped read (the withdrawn acceptances stay `same` and
`subset`). `packages/read-model/test/balance-projection-relations.test.ts`
compares against the shipped text, frozen with its digest in
`balance-projection-relations-legacy-sql.ts`: identical rows on a scaled
store of 4,800 single-row triples and 1,200 rows of other kinds; on 300
random stores (one to four rows per triple, ties, ids against time) the
shipped rows minus exactly those a later row of their triple supersedes,
equal to a model written without SQL, and scope relations that differ only
by acceptances a later decision withdrew; the bound counted in triples;
without table statistics, one keyed search of `entity_relations_to` or `_from`
as the only step that touches the table (no correlated lookup, no table
scan); and a store of 6,000 proposals on one accepted triple plus 4,000
decided triples onto one reference, read in linear time and equal to the
model. The suite fails when the ranking drops the decision precedence, the
`id` tie-break, the `to_ref` or `kind` partition, the `id` order or the bound
(mutations run by hand in review).

## Amendment 2026-11-18: `same` is an equivalence in adoption

- Status: accepted (merged 2026-11-20 in
  [#1420](https://github.com/risu729/kogane/pull/1420))
- Date: 2026-11-18
- Carried by: `selectAdoptedSet` (step 4) in `packages/domain/src/scope.ts`,
  `SCOPE_RELATION_RELEASE` (`scope-relations-v3`) in
  `packages/read-model/src/balance-projection.ts`,
  [domain contracts](../domain-contracts.md#scopets--what-set-a-number-covers-and-adoption),
  [balance read model](../balance-read-model.md#how-a-row-gets-its-state)

### Context

Step 4 of `selectAdoptedSet` bundles the candidates of one measurement: those
whose scopes a `same` claim joins. It walked the candidates in ref order and put
each one into the first existing group holding a member that was `same` as it,
or into a new group. That rule depends on the order. With `a ≡ c` and `b ≡ c`
and no claim between `a` and `b`, read in the order `a, b, c`, `a` opened a
group, `b` opened a second one (it is not `same` as `a`), and `c` joined the
first. Each group then had a representative: `c` (the better rank) for `{a, c}`
and `b` for `{b}`. Step 7 skips `same` pairs, on the premise that step 4 settled
them, so `b` and `c` were both adopted: one balance twice in the adopted set,
the known-assets subtotal and `holdings`, with `completeness: "complete"`
(INV06). The input order does not matter (the candidates are sorted by ref
first); which ref the shared scope has does. Had `c` sorted first or between,
the same claims made one group. With equal ranks the walk above kept `a` and `b`
as representatives, which no claim joins, so step 7 left both unresolved
(`overlap_unknown`): agreeing evidence of one measurement adopted nothing.

In the balance projection the claims are accepted `same_account` relations,
which a person or an MCP client decides through the change lifecycle
(`relation.accept`); no rule proposes one. Two such acceptances that share a
scope (two second routes, each accepted as the same account as one direct
account) are enough. Whether production holds such a pair was not checked.

### Options considered

1. **Keep first-match grouping.** Rejected: the answer depends on candidate
   order and can count one measurement twice.
2. **Leave a scope that is `same` as members of two groups unresolved.**
   Rejected: `same` means one measurement, so its closure is already what
   the claims say; refusing it would turn agreeing evidence into an unknown
   for no reason.
3. **A group is a connected component of `same` claims.** Chosen. It is
   order-independent, and it is what the first-match rule already did in the
   orders where it worked.

### Decision

- Step 4 groups the live candidates (the target's metric and unit, exact,
  complete coverage) into the connected components of their `same` claims.
  A component whose members agree keeps its best-ranked member and excludes
  the rest as `duplicate_evidence`; a component whose members disagree is
  `conflicting_evidence` as a whole, or resolved by rank under
  `prefer-lowest-rank`, as before. Every other step is unchanged.
- A component may hold two members that another claim calls `disjoint`,
  `subset` or `overlaps` (contradictory claims); they are still one
  measurement, as the first-match rule already made them in some orders.
  In the balance projection this is the usual shape, not an edge: two lines
  of one source are declared disjoint by the within-source policy
  (`distinct-identified-accounts-v2`), so two of its lines each accepted as
  the same account as one direct account form such a component. Accepted
  `same` decisions therefore outweigh a policy `disjoint` claim between two
  other members of their component. A single pair claimed both `same` and
  `disjoint` still reads unknown (`relation_conflict`) and joins no
  component, as before.
- The rule changes what the projection makes of an input, so the scope
  relation release moves to `scope-relations-v3`, which is part of the build
  digest and the stored input manifest.

### Consequences

- No migration and no operator step. After deploy the build digest differs,
  so the first projection tick builds and publishes a new snapshot, as for
  the 2026-11-06 amendment. An operator can confirm it with an aggregate read
  of the READ database: the active snapshot's `input_manifest_json` names
  `scope-relations-v3`.
- An input whose `same` claims form no chain of three or more scopes adopts
  exactly what it adopted before (in a component of two scopes every pair of
  members is `same`, so first-match grouped it whole). A chain now adopts one
  member, or none when its members disagree (the projection's default
  `conflictRule`); where it left two representatives unresolved as unknown
  overlaps of each other before, it now adopts one.
- `selectAdoptedSet` still compares candidates pairwise, within the 250-scope
  build bound (`ADOPTION_SUBJECT_BOUND`).

### Verification

Synthetic data only. `packages/domain/test/scope.test.ts` ("same is an
equivalence") adopts one of three scopes joined by two `same` claims, in all six
input orders and both claim orders, and leaves the whole chain a conflict when
one member disagrees; it fails on the first-match rule (200 adopted for a
balance of 100). "whatever ref each scope of the chain has" puts the shared
scope at each ref position, with and without a rank difference, plus a path of
four scopes, and fails on the first-match rule (two adopted, or both
unresolved). "a component holds members another claim calls disjoint" pins the
contradictory-claims bullet above, and that a pair claimed both `same` and
`disjoint` joins nothing. `packages/read-model/test/balance-projection.test.ts`
("two routes each accepted as the same account as a third") builds the
projection from two accepted `same_account` rows of two lines of one source
(which the policy declares disjoint) and fails on the first-match rule, which
adopted one route next to the direct account.

## Amendment 2026-11-20: two references of one account entity are not disjoint

- Status: accepted 2026-12-04 under the owner's delegation (12:25 UTC:
  "approve if appropriate"). It changes published answers (the latest balance
  page, its known-assets subtotal and `holdings`); it merged with its
  implementation on 2026-11-22 in
  [#1497](https://github.com/risu729/kogane/pull/1497) and has served
  production since. On 2026-12-04 the published snapshot named no
  `account_entity_shared` row. It is accepted because a published subtotal
  must not count one account twice as `complete` (INV06): a pair the owner
  has to decide is shown as `partial` with its reason (INV05) instead. The
  acceptance includes the consequence below for pairs that accepted
  decisions force to overlap through a mapped scope: both whole amounts
  leave the subtotal, as `overlap_unknown`, until a forcing decision is
  revised. Counting a common part twice as `complete` would be the worse
  answer.
- Date: 2026-11-20
- Carried by: `policyDisjointness`, `scopeOrder`, `entitySharing`,
  `entityTakesPart` and `adoptionOutcomes` in
  `packages/read-model/src/balance-projection.ts`, `DISJOINT_ACCOUNTS_POLICY`
  (`distinct-identified-accounts-v3`) in the same file,
  `ProjectionCandidate.accountEntity` and its writer `collectCandidates` in
  `services/processor/src/balance-projection-job.ts`,
  [balance read model](../balance-read-model.md#how-a-row-gets-its-state)

### Context

The balance projection's adoption subject is the provider reference:
`subjectScopeFor` gives `source_account:<reference id>`, so a decision recorded
against a reference lines up with it. The disjointness policy
(`distinct-identified-accounts-v2`,
[ADR 0093](0093-direct-bank-deposit-disjointness.md)) declares two subjects
disjoint when they share a source and neither is an aggregate (the provider
listed them apart), when both are `identified`, or when both are direct
`deposit.balance` readings at two listed institutions. None of the three reads
the account entity the identity mapping gives each reference
(`account_mappings.account_id`). Two references the current mapping sends to one
entity were therefore declared disjoint, both were adopted, and every reader of
the adopted set added both amounts: the known-assets subtotal
(`knownAssetSubtotals` in `services/app/src/balances-v2.ts`) and `holdings`
(`packages/application/src/query/execute.ts`) count once per `subtotalCountKey`
(subject and unit), and the two subjects differ. One account was counted twice
with `completeness: "complete"` (INV06).

A reviewer reproduced it on `main` with a synthetic store: an SMBC capture of
eight exact yen deposits plus a ninth reference whose mapping names the
entity of one of them gave a JPY `adoptedCount` of 9 on
`/api/v2/balances/latest?source=smbc-bank` and in `holdings`. The identity
store gives one entity per reference except where a rule shares one on
purpose (a trusted Vpass card token across producers, a MoneyForward account
reference across the importer and collector producers), and a manual mapping
may send any reference to any entity. Whether production holds such a pair
in one adoption target was not checked.

### Options considered

1. **Key the subtotal and `holdings` on the account entity.** Rejected as
   the fix: it repairs two readers and leaves the adopted set itself
   claiming two adopted measurements of one account, which the latest page
   rows, their coverage reasons and any later reader of adopted state would
   still report. It would also need the entity on every READ row (a schema
   and query change) and a rule for which of two adopted amounts to count,
   which is an adoption decision made in a reader.
2. **Let the policy not declare two references of one entity disjoint.**
   Chosen. Adoption is the one place every reader takes its adopted set
   from, so fixing the input to adoption fixes all of them at once, and the
   overlap of the two references becomes what it is: unknown until a
   decision says otherwise.
3. **Read a shared entity as `same`.** Rejected: a mapping may come from a
   rule, and a rule only proposes (INV07); bundling two references into one
   measurement is what an accepted `same_account` relation does.

### Decision

- `policyDisjointness` declares no relation between two subjects that share
  an account entity, whichever of its three rules would otherwise apply, nor
  between two subjects that accepted decisions and the mapping force to
  overlap with a mapped scope on the way (`scopeOrder` and `entitySharing`).
  The rule reads scopes as non-empty sets: an accepted `same` makes two
  scopes equal, a containment makes its part a subset of its whole, and two
  references of one entity may be one measurement, so they are read as equal
  too. Under those constraints two scopes are forced to overlap exactly when
  some scope lies at or below both (a common lower bound): the assignment
  that makes every scope the set of scopes at or below it satisfies every
  constraint and keeps every other pair apart, and an accepted `disjoint`
  would force nothing more. Two scopes that only lie inside one scope (two
  pockets of one account) are not forced to overlap. The policy withholds
  disjointness from a forced pair when a scope the mapping maps to an entity
  lies on the way up from a common lower bound to one of the two; a forced
  pair with no mapped scope on any way keeps v2's answer (an open limit
  below). A scope's entities are those of every candidate of it in the
  build, in any target, because the mapping belongs to the reference and
  not to a metric: a scope whose witnesses disagree shares an entity with
  each, and a scope measured only under another metric or unit carries its
  entity into the target. Decisions are read from every accepted one,
  through scopes with no candidate included. The build joins scopes into
  equality classes (`same` and shared entities), finds the strongly
  connected sets of the decided parts below a target's subjects, and
  compares, as bit sets, the classes below each subject of a pair with the
  classes below a mapped class below the other. Each earlier closure of this
  amendment let a decision carry a shared entity past the policy, and the
  rule covers every such shape: with `a ≡ c` accepted and `c` sharing `b`'s
  entity, `a ⊥ b` adopted both; with `a ⊂ w` accepted and `a` sharing `b`'s
  entity, `w ⊥ b` made `a ⊥ b` through step 7's one-step derivation, and
  both were adopted; with `p ⊂ w` accepted and `w` sharing `b`'s entity,
  `p ⊥ b` adopted `p` and `b` once `p` covered `w`; with `q ⊂ w` accepted,
  `p` sharing `q`'s entity and `w` sharing `b`'s, `p ⊥ b` adopted both
  though no decision touches either; with `z ⊂ q` and `z ⊂ b` accepted, `p`
  sharing `q`'s entity and no entity on `z`, `p ⊥ b` adopted both; and a
  scope measured only in another unit carried no entity into the target. A
  pair a decision relates directly is read against its own entities: the
  decision already keeps the pair from being adopted twice, and a policy
  claim that contradicts it still degrades the pair to unknown as before.
- The overlap of such a pair is unknown, so step 7 of `selectAdoptedSet`
  decides it as it decides every unknown overlap: the worse-ranked side is
  unresolved and the better-ranked side is adopted; at equal ranks both are
  unresolved. Nothing is adopted or merged by the rule.
- The projection names the cause: an `overlap_unknown` candidate that has
  such a contender (another subject, not excluded, of no worse rank, with no
  declared relation to it, that shares its entity, or that the rule above
  keeps it from being declared disjoint from and that accepted decisions
  alone would not force to overlap with it) is recorded as
  `unresolved` / `account_entity_shared` instead. Every other unknown
  overlap keeps `overlap_unknown`, including a pair accepted decisions alone
  force to overlap that the rule withholds only because a mapped scope lies
  on the way: no entity is shared there, so the reason does not say one is.
  The entity is shown with that closed reason, its subtotal is `partial`,
  and nothing becomes zero (INV05).
- The way out is a decision: accepting `same_account` between the two
  references makes them one measurement (one adopted, the other
  `duplicate_evidence`; under v2 the same acceptance read as a
  `relation_conflict` against the policy's `disjoint`), and a mapping
  revision that separates them restores the disjointness.
- The build reads the entity from the organization read it already makes
  (`account_target`, the current mapping) into
  `ProjectionCandidate.accountEntity`. A candidate without it (an input captured
  before the field existed) has no entity and builds as v2 did.
- The rule changes what the projection makes of an input, so the policy
  release moves to `distinct-identified-accounts-v3`. It is part of the build
  digest and is written on every policy relation the snapshot stores.

### Consequences

- No migration, no SQL change and no operator step. After deploy the build
  digest differs, so the first projection tick captures a new input (whose
  candidates carry the entity) and builds a new snapshot; no stored snapshot,
  input or relation row is rewritten. An unfinished build that started before
  the deploy continues from its own input, which has no entities, and so
  builds as v2 did; the next capture corrects it.
- A store where no two scopes share an entity and no accepted decision
  touches a mapped scope adopts exactly what it adopted before. A store with
  a shared entity in one target loses the doubled amount from the latest
  subtotal and from `holdings`, which turn `partial` with
  `unresolved:account_entity_shared`, until the owner decides the pair.
- v3 also changes answers where no entity is shared, and in an organized store
  it does so almost always where decisions force an overlap. Every subject the
  build keys by its reference (`source_account:<reference>`) has a current
  mapping (`account_mappings.account_id` is not null), and a subject lies on its
  own way up. So v3 withholds disjointness from every pair of such subjects that
  accepted decisions alone force to overlap without relating the pair directly,
  whether or not the two share an entity: a sub-account accepted as a part of
  two accounts, or a chain `a ⊂ w ⊂ b` or `a ≡ w ≡ b` through a scope outside
  the target. v2 declared such a pair disjoint when a policy rule applied and
  adopted both, counting the common part twice. v3 leaves the pair to step 7:
  the worse-ranked side, or both at equal rank, is `unresolved` /
  `overlap_unknown`, and its whole amount, not only the common part, leaves the
  latest subtotal and `holdings`, which turn `partial`. Neither `same_account`
  nor a mapping revision clears it while the two keep entities of their own: a
  decision between the pair itself contradicts the policy, which reads such a
  pair against its own entities, and degrades the pair to unknown as under v2.
  The pair is counted again once a decision that forces the overlap is revised.
  This is part of what the owner approves.
- Open limit: adoption compares scopes only within one target (metric and
  unit). Two references of one entity under two different summable metrics
  of one unit are both adopted and both counted, as before.
- Open limit: two references of one entity that are genuinely two
  measurements (for example two pockets mapped to one account) stay
  unresolved until a mapping revision separates them; no decision kind
  declares two scopes disjoint.
- Open limit: a forced overlap with no mapped scope on the way is left to
  the policy as under v2. Two scopes that accepted decisions alone nest,
  make one or give a common part, with no decision between the pair itself
  and no scope the mapping maps to an entity on any way up from a common
  lower bound to either, can still be declared disjoint and both adopted
  (for example `z ⊂ a` and `z ⊂ b` accepted, `z` outside the target, and no
  entity on `z`, `a` or `b`). Since every reference-keyed subject is mapped,
  this is left only where neither subject of the pair has a mapping
  (`source-local:` subjects) and no scope on any way has one. Since
  `distinct-identified-accounts-v4`
  ([ADR 0093's amendment of 2026-12-04](0093-direct-bank-deposit-disjointness.md#amendment-2026-12-04-an-unorganized-subject-is-not-listed-apart))
  a `source-local:` subject gains no policy disjointness, so this case no
  longer arises.
- Open limit: an entity is read only from the build's candidates. A scope
  that appears only in a decision, with no candidate in the captured input
  under any metric or unit, carries no entity, because its mapping is not
  part of that input.
- Step 7's one-step derivation looked up a scope's containers by scanning
  every relation pair for each unknown pair, so a target with many unknown
  overlaps cost the pair count cubed; `RelationIndex` now indexes them once.

### Verification

Synthetic data only. `packages/read-model/test/balance-projection.test.ts` ("two
references identity maps to one account entity") builds eight provider-local
references of one source plus a ninth sharing the first's entity, in both input
orders: seven are adopted, the entity's two references are
`account_entity_shared`, no policy relation joins them and every policy relation
names `distinct-identified-accounts-v3`; it fails on v2, which adopted nine. The
same block shows that eight references of eight entities adopt eight, that an
input without the field builds as v2, that an accepted `same_account` between
the two references adopts one (it fails on v2 as a `relation_conflict`), that a
cross-source identified pair at two listed banks sharing an entity adopts
neither while a lower-ranked route of the entity leaves the direct reading
adopted, that SC01's aggregate beside its members gives the same states and
reasons with and without entities, and that an unknown overlap with no shared
entity keeps `overlap_unknown`. Two more cases there fail on the rule without a
decided closure: a route line accepted as a part of one bank account and sharing
a second account's entity leaves the second adopted and the line
`account_entity_shared` (both the line and the second were adopted), and a bank
account accepted as the same as a route line that shares a second account's
entity leaves both bank accounts `account_entity_shared` (both were adopted),
while a third account of its own entity stays declared disjoint. Three more fail
on the one-level closure that rule first had: a bank pocket accepted as a part
of a route line that shares the bank account's entity (the pocket and the
account were both adopted; two pockets of the line stay declared disjoint), a
part two decisions deep under a bank account and sharing a second account's
entity (both accounts were adopted), and a `same` chain through two scopes with
no candidate in the target (both accounts were adopted). One more fails on a
closure that follows decisions but not a shared entity: a route's pocket line
sharing the bank pocket's entity, accepted as a part of the route's account line
that shares the bank account's entity, leaves the bank pocket and the bank
account `account_entity_shared` (both were adopted). Two more fail on the
closure that read entities only on a common part or between the pair, and only
from the target's own candidates: a sub-account with no candidate and no entity,
accepted as a part of the route's line for the bank pocket (which shares the
pocket's entity) and of the bank account, leaves the pocket, the account and the
line `account_entity_shared` (the pocket and the account were both adopted; with
the line mapped to an entity of its own, the pocket and the account do not
overlap and both stay adopted), and a route line seen only in dollars, sharing
the second account's entity and accepted as the same as the first, leaves both
yen accounts `account_entity_shared` (both were adopted). A further case builds
two targets of 250 subjects with entities shared in pairs and 5,000 accepted
decisions over 4,000 more scopes, under one second (about 0.3 s locally, where
the previous closure took about 0.4 s).
`packages/read-model/test/balance-projection-entity-closure.test.ts` first
checks the model: on 600 random graphs of two to four scopes with `same`,
containment, proper containment and `disjoint`, a pair is kept apart by some
non-empty set assignment exactly when it has no common lower bound. It then
builds 3,000 random graphs of two to nine subjects in a yen target (some with a
second witness mapped elsewhere or a dollar candidate), up to two scopes
measured only in dollars, up to two scopes with no candidate, accepted `same`
and containment decisions and shared or distinct entities at two sources and two
ranks. An oracle that walks scopes edge by edge, carrying whether the walk
passed a mapped scope, gives the pairs to withhold; against the policy pairs of
a frozen copy of v2's adoption (`balance-projection-policy-v2-legacy.ts`, from
commit `cb6edd41`), the build withholds exactly those: no miss and no false
positive. No two adopted candidates are forced to overlap unless no mapped scope
lies on the way and v2 adopted both. With every entity removed, or the field
absent, every row's state and reason and every policy pair equal v2's, and so do
they where entities sit only on scopes no decision touches and no other
reference shares. A further property names the reason: over the same graphs a
row is `account_entity_shared` exactly when it has a contender that shares its
entity or whose overlap with it decisions alone (the same graph with every
entity removed) do not force, and `overlap_unknown` otherwise; it fails on the
rule that named every withheld pair.
`packages/read-model/test/balance-projection.test.ts` ("a common part decisions
alone give is withheld but not named a shared entity") shows two accounts of
their own entities with an accepted common sub-account: neither is declared
disjoint from the other, both are `overlap_unknown` (v2 adopted both), and with
the entity shared both are `account_entity_shared`; an accepted `same` or
containment between the two accounts leaves both `overlap_unknown`, and dropping
one of the two containments adopts both. The exact and adoption properties fail
on the previous closure and on a rule that reads a mapped scope only as a common
lower bound or between the pair. `services/app/test/entity-double-count.test.ts`
builds the snapshot through the Processor's own job and reads it as the readers
do: the latest page with its subtotal over the route and `kogane.balances.read`,
and `holdings` over `/api/v2/query` and `kogane.financial.query`. The reviewer's
SMBC case gives `adoptedCount` 7 (9 on v2) with both references
`account_entity_shared`, a `partial` coverage and the reason in the `holdings`
gaps; an identified SBI Shinsei and Mizuho pair sharing an entity counts neither
(2 on v2).

## Amendment 2026-12-01: a release removes the manual decision; the next identity run applies the rule

- Status: accepted
- Date: 2026-12-01
- Decided by: the owner, 2026-11-22 (#1599, option a of #1572)
- Carried by: `identityPlan` in `packages/application/src/operations/targets.ts`
  (`RELEASE_RULE_PENDING_INVALIDATION`), `COMMAND_KIND_LABELS`,
  `INVALIDATION_LABELS`, `RELEASE_PLAN_NOTE` and `RELEASE_PUBLISHED_NOTE` in
  `apps/web/src/command-api.ts`, `RELEASE_OVERRIDE_NOTE` in
  `services/app/src/delegated-command-tools.ts`,
  [decision log](../decision-log.md#automatic-protection),
  [identity operations](../identity-operations.md)

### Context

INV08 keeps a release-override as a decision that references the revision it
overrides. What a release does to the mapping was not stated here, and the
words around it said more than the code does. A release appends a
`release-override` decision and supersedes the overrides it cites; it writes
no mapping row. The identity sweep identifies only parses with no sealed run
at their required policy, and the `identity-projection` outbox processor is a
bounded sweep that completes with `identity_swept`, so nothing re-identifies
the released subject. The released manual mapping stays current until a parse
whose plan names the reference is identified: a later capture, a reparse of
an artifact that carries it, or a re-identification at a raised policy
version. A run-scoped key (one that carries `fetch-run`) is planned again only
by a reparse or re-identification of its own fetch run's artifact (#1572).

Three texts read as if the commit applied the rule: the plan label
手動確定の解除（自動方針に戻す） ("release the manual confirmation, back to the
automatic policy"), the `policy:reapplied` invalidation the confirmation page
lists under 無効化される読み取りモデル, and a published receipt, whose
`identity_swept` outcome is often `identity-runs:0` after a release.

### Options considered

1. **(a) Keep the behaviour and say what it is.** Chosen by the owner.
2. **(b) Re-apply the rule from the sweep or the outbox.** Rejected by the
   owner: the rule's key can differ from the subject's own key (a trusted
   Vpass token, a run-scoped key), so "the rule's mapping of this subject" is
   not defined without a parse that plans it.
3. **(c) Refuse a release of a run-scoped subject.** Rejected by the owner: it
   removes an operation that works, only because the rule comes late.

### Decision

- A release removes the manual decision only. It writes no mapping; the next
  identity run that covers the subject applies the rule, as the rule applies
  to any subject nothing protects.
- No UI or MCP text says or implies that a release re-applies the rule:
  - the plan label is 手動確定の解除（自動方針は次の識別で適用） ("release the
    manual confirmation; the automatic policy applies at the next
    identification");
  - the planner lists `policy:rule-at-next-identity-run` in place of
    `policy:reapplied`, and the confirmation page names either code in words
    (自動方針はこの確定では適用されず、次の識別で適用, "the automatic policy is
    not applied by this commit; it applies at the next identification") and
    adds a note to a release plan's diff that the commit changes no mapping;
  - a release's published receipt says that the decision was saved and
    published and that the rule is not applied yet;
  - the MCP descriptions of `kogane.command.plan`, `.simulate`,
    `.operation.get`, `.approve` and `.commit` say the same.

### Consequences

- Plans stored before this change keep `policy:reapplied` in their
  simulation; the confirmation page names it with the same words as its
  successor, and the code itself is not shown. A plan's eligibility is
  re-checked by its planner at approval and commit, and the invalidation list
  is not compared, so such a plan still approves and commits.
- After a release the 識別 page and the identity read keep showing the
  released mapping, with method `manual`, until the rule's revision arrives;
  the account history shows the release decision.

### Verification

- `packages/application/test/identity-release-target.test.ts`: a release
  plan lists `policy:rule-at-next-identity-run`, never `policy:reapplied`,
  and proposes no target.
- `apps/web/test/confirm.browser.test.ts`: a release plan shows the label,
  the invalidation in words and the note, and its published receipt says the
  rule is not applied yet; the page contains neither 自動方針に戻す nor
  `policy:reapplied`, also for a plan stored with `policy:reapplied`.
- `services/app/test/ui-mcp-parity.test.ts`: the five command and decision
  tools carry the note within the 2,048-character limit and none says the
  rule is re-applied.
- `services/processor/test/identity-decisions.test.ts` (#1572) already pins
  that a sweep alone appends nothing after a release.

## Amendment 2026-12-01: each statement month is its own measurement

- Status: accepted. The owner chose option
  (a) of [#1598](https://github.com/risu729/kogane/issues/1598) on
  2026-11-22, option 3 below.
- Date: 2026-12-01
- Carried by: `STATEMENT_MONTH_TOTAL` and `statementMonthTotalSql` in
  `packages/read-model/src/scope.ts` (also read by `latestBalancesInner` in
  `packages/read-model/src/sql.ts`), `statementMonthKey` and
  `adoptionTargetKey` in `packages/read-model/src/balance-projection.ts`,
  `BALANCE_PROJECTION_RELEASE` (`balance-projection-v2`) in the same file,
  `scopeKeyFor` and the per-unit coverage lookup in
  `services/processor/src/balance-projection-job.ts`,
  [balance read model](../balance-read-model.md#how-a-row-gets-its-state)

### Context

A capture of MyJCB's past-month payment amounts reports several statement
months of one card side by side (`credit_statement_payment_amount` of
`myjcb-credit-past-month-balances`, registry metric
`card.statement-payment-amount`, time basis `statement-month`). Each
month's total is its own fact. The request-time summaries view keeps every
month of the current capture, not only its group's ranked latest.

The balance projection keyed a candidate by source, dataset, parser family,
provider account, provider metric and unit. Every month of a card had the same
key, and the job kept the first candidate of a key (the lowest observation id)
and dropped the rest as repeats. The summaries view served from the projection
(the v2 latest page, and the v1 `/api/balances` window the compatibility adapter
serves from it) showed one month where the request-time list showed all of them.
The parser stores a capture's months oldest first, so the month kept was the
oldest, not the group's ranked latest, and the projection's unfiltered list
(each group's ranked latest) had no row for such a card, where the request-time
list had its newest month. Adding the month to the key alone would not have been
enough: the months would then share one adoption target
(`card.statement-payment-amount`, JPY) and one subject, and `selectAdoptedSet`
would read their different values as one measurement that disagrees
(`conflicting_evidence`, state `conflict`). This was found while fixing
[#1575](https://github.com/risu729/kogane/pull/1575).

[#1575](https://github.com/risu729/kogane/pull/1575) also changed the
freshness rule: a candidate is now compared with the newest published
attempt of its own (source, dataset, fetch unit), not of its (source,
dataset). The code comment already said so, but no ADR recorded it.

### Options considered

1. **Keep earlier months as rows with a new closed reason that keeps them
   out of adoption.** Rejected: the reason would only hide a modelling gap.
   Each month is a fact and has nothing to be kept out of.
2. **Refuse the build when two candidates share a scope key.** Rejected: one
   collision would stop the projection for every source.
3. **Put the statement month in both the scope key and the adoption target
   of a statement-month total.** Chosen.

### Decision

- A statement-month total is a candidate of the family the request-time
  summaries view keeps every row of (`STATEMENT_MONTH_TOTAL`: source
  `myjcb`, parser `myjcb-credit-past-month-balances`, metric
  `credit_statement_payment_amount`). Both paths read the family from that
  one definition.
- Its statement month (`statementMonthKey`) is its `as_of`, the absolute
  `YYYY-MM` the provider's label gives. A row whose label names no absolute
  month (the parser's relative `detailMonth-N` fallback, which leaves
  `as_of` empty) is keyed by its own observation id. Its month is not known,
  so it is neither folded into nor contended with any other month.
- The month is appended to the candidate's scope key and to its adoption
  target. The scope key also takes the observation id, so two items of one
  capture that name the same month are two rows, as the request-time list
  shows them, and contend in the month's target instead of one being
  dropped as a repeat. Each month of a card is then its own row and its own
  measurement.
  Two witnesses of one month still share a target and contend, and so do
  two cards' totals for the same month, under the same policy as two cards'
  totals before. Every other candidate keeps its key and its target.
- Freshness is compared per fetch unit: a candidate is `stale` only when the
  newest published attempt of its own (source, dataset, fetch unit) did not
  re-observe it. The artifacts with no unit share one group per (source,
  dataset). This records the
  rule [#1575](https://github.com/risu729/kogane/pull/1575) implemented.
- The adoption rule changes what the projection makes of an input, so the
  projection release moves to `balance-projection-v2`. It is part of the
  build digest and the stored input manifest.

### Consequences

- No migration and no operator step. A rebuild is triggered by the deploy
  itself: the build digest and the input manifest name
  `balance-projection-v2`, and the captured candidates now carry the
  months, so the first projection tick after the Processor deploy captures
  a new input and builds and publishes a new snapshot, as for the
  2026-11-18 amendment. Until it is sealed (one tick per 1,000 rows), the
  previous snapshot stays published with one month per card. An operator
  can confirm the switch with an aggregate read of the READ database: the
  active snapshot's `input_manifest_json` names `balance-projection-v2`.
- The summaries view from the projection holds every month of the current
  capture, as the request-time list does. No month is a `conflict` because
  another month of its card exists; a month is `adopted` unless its own
  evidence or another connection's total for the same month (next bullets)
  keeps it out.
- The projection reads that take each group's ranked latest (the
  unfiltered list, and through it the cash read's left-out rows and the
  `holdings` coverage) now hold each card's newest month, which v1 dropped,
  as the request-time unfiltered list always did. The family is
  `non-additive`, so no subtotal and no `holdings` figure changes; the cash
  read counts the row as left out (`not_a_stock`), and a scope whose only
  measure is this family is no longer reported as having none.
- Two cards' totals for one month share that month's target. Identity
  marks a MyJCB connection root (`myjcb:<connection>:root`) `aggregate`,
  and the disjointness policy declares no aggregate disjoint, so with two
  or more connections both totals of a month the connections share are
  `unresolved`/`overlap_unknown`, as the one month v1 kept of each
  connection was. Each connection's newest month now reaches the ranked
  latest reads, so `holdings` then reports that gap and `partial`
  coverage. Whether two connection roots of one source may be declared
  disjoint is a policy question this amendment leaves open.
- Other sources' rows, keys and states are unchanged. Only their snapshot
  id changes, with the release.
- The history API reports the snapshot's projection release as each row's
  `definitionRelease`, so that value reads `balance-projection-v2` after
  the rebuild.

### Verification

Synthetic data only.
`services/processor/test/balance-projection-statement-months.test.ts` builds the
snapshot through the Processor's own job from an older and a current capture of
one card (three months), a second card's capture, and a third card's capture
that names one month at two positions and leaves a third without an absolute
month. It then reads it as the readers do. The latest page and the v1 window
answer the same rows as the request-time list, in the summaries view (every item
of the current captures and none of the older one) and unfiltered (each card's
ranked latest). The first card's card's 2026-09 and 2026-08 months are
`adopted`. The test organizes the captures first, as the identity lane does, so
each connection root is an `aggregate` subject that no policy declares disjoint
from another root: the 2026-10 month both cards report is `overlap_unknown` on
both, not a `conflict`, because neither card's month is a witness of the other's
(before `distinct-identified-accounts-v4` the test ran no identity and expected
all four `adopted`). The third card's two items of one month are a `conflict`
with each other and its unplaced item is `adopted`, and an SMBC row in the same
build keeps its key. On the previous code the projection had one month of each
card and no unfiltered row for the first.
`packages/read-model/test/balance-projection.test.ts` ("each MyJCB statement
month is its own measurement") adopts three months of one subject, adopts a
fourth month with no absolute month, and keeps two disagreeing witnesses of one
month a `conflict`. It fails on the v1 target, which made the three months a
`conflict`. "two MyJCB connection roots reporting one month stay an unknown
overlap" pins the aggregate consequence above: with both roots `aggregate`, the
month they share is `unresolved`/`overlap_unknown` on both sides and a month
only one reports is `adopted`. "only the statement-month total family is keyed
by its month" pins `statementMonthKey`. The existing projection tests pass
without fixture edits. The per-fetch-unit freshness rule is pinned by the case
[#1575](https://github.com/risu729/kogane/pull/1575) added to
`services/processor/test/balance-projection.test.ts`.

## Amendment 2026-12-11: a recorded rule may link a pending purchase on equal facts

- Status: accepted (owner, merged 2026-12-11 in
  [#1929](https://github.com/risu729/kogane/pull/1929))
- Date: 2026-12-11
- Decided by: the owner, 2026-12-11 15:17 UTC (option
  "自動確定する(R1)+件数整理", "decide automatically (R1) and tidy the counts")
- Carried by:
  [ADR 0002, amendment 2026-12-11](0002-card-purchase-recognition.md#amendment-2026-12-11-the-lane-links-a-retired-pending-purchase-to-its-one-posted-twin),
  `packages/domain/src/card-purchase-pending-link.ts`,
  [economic events](../economic-events.md#pending-to-posted-links)

### Context

INV07 says automatic proposals do not change adopted state until accepted.
The repository read it, for pending-to-posted purchase links, as "only a
provider link id or a person accepts": amount and date closeness never
merges anything ([ADR 0002](0002-card-purchase-recognition.md)), and the
2026-12-04 survey kept every such link a person's or an MCP client's decision
because no collected display carries a link id
([manual decision lanes, §4.2](../plans/2026-12-manual-decision-lanes.md#4-owner-decisions-2026-12-04)).
With no link id anywhere, that left 121 retired pending purchases waiting on
2026-12-11, most of them the only pending and the only posted purchase of
their card that day at that shop for that amount. The owner asked for more of
them to be matched automatically.

### Options considered

1. **Keep INV07's reading.** Rejected by the owner: the backlog grows with
   every month of card use.
2. **Let any heuristic accept.** Rejected: two purchases of one amount on one
   day (SC03) and converted or held amounts would be merged wrongly.
3. **A recorded rule an ADR names may accept a pair whose facts are equal and
   unique on both sides (chosen).** Its acceptance is a `rule` decision under
   the lane's actor, with the rule named in its reason, re-checked inside the
   write, never taken against a decision of a person or an MCP client, and
   withdrawable like any reviewed link.

### Decision

INV07 holds as: automatic proposals do not change adopted state until a
decision accepts them; that decision is a person's, an MCP client's, or a
recorded rule an ADR names, whose conditions are stated there and re-checked
in its write. For pending-to-posted purchase links the rules are the
provider-link rule and `card-purchase-pending-link-v1`
([ADR 0002, amendment 2026-12-11](0002-card-purchase-recognition.md#amendment-2026-12-11-the-lane-links-a-retired-pending-purchase-to-its-one-posted-twin)):
a retired pending purchase and the one captured purchase of the same card
with the same usage date, exact amount and folded merchant, unique among
every live event of the card account that day, after a complete recognition
pass. Closeness alone (an amount within a window, a day within a window)
still never accepts anything, and SC03 holds unchanged.

### Consequences

- The table above keeps INV07's words; this amendment says which deciders it
  admits. A rule that accepts something must be named by an ADR with its
  conditions, as `instrument-auto-v1`
  ([ADR 0055](0055-instrument-candidates.md)) and
  `account-connection-auto-v1`
  ([ADR 0133](0133-processor-account-connection-reviews.md)) already are.
- Every stored proposal stays readable; a rule's acceptance supersedes
  nothing a person decided.

### Verification

See
[ADR 0002, amendment 2026-12-11](0002-card-purchase-recognition.md#verification-2).

## Amendment 2026-12-12: `card-settlement-auto-v1` accepts card settlements

- Status: accepted (merged 2026-12-12 in
  [#1965](https://github.com/risu729/kogane/pull/1965))
- Date: 2026-12-12
- Decided by: the owner, 2026-12-11 16:39 UTC (a per-card debit-account
  setting authorizes automatic settlement,
  [ADR 0139](0139-card-debit-account-settings.md)) and 16:40 UTC (only while
  the login's account count is read as one)
- Carried by:
  [ADR 0139, amendment 2026-12-12](0139-card-debit-account-settings.md#amendment-2026-12-12-rule-card-settlement-auto-v1-accepts-what-a-setting-covers),
  [ADR 0034, amendment 2026-12-12](0034-card-settlement-automation-prerequisites.md#amendment-2026-12-12-the-acceptance-lane)

INV07, as amended on 2026-12-11, admits a recorded rule an ADR names, with
its conditions stated there and re-checked in its write. A card statement
settlement candidate is now accepted by such a rule too:
`card-settlement-auto-v1` accepts the one in-scope pair of a card statement
that a live owner setting covers by its due date, after a complete sweep
pass, when every check of the manual acceptance and the setting's own
(one account the debit can mean, recorded owners, no competitor, no prior
decision) holds, and withdraws its own acceptances no live setting covers
any more. Closeness alone still accepts nothing: the pair's total and date
equality is the sweep's, and the setting is the owner's statement of which
account pays the card. A person's decision is never superseded.

Verification: see
[ADR 0139, amendment 2026-12-12](0139-card-debit-account-settings.md#verification-3).

## Amendment 2026-12-23: a St.George history parse is not a balance attempt

- Status: accepted (merged 2026-12-23 in
  [#2154](https://github.com/risu729/kogane/pull/2154))

### Context

Freshness compares a balance with the newest published attempt in its (source,
dataset, fetch unit), whichever parser made it, so that a failed newer attempt
shows. One St.George snapshot has two parsers. `st-george-balances` proves the
portfolio complete; `st-george-transactions` can only claim partial history. The
history parse normally runs second, so it was the newest attempt and the
balances read `stale` with `partial_membership`. On 2026-12-23 UTC this was so
for all 4 published St.George balances. No other scope has two parsers that
publish coverage claims.

### Decision

A history parse of a snapshot whose balances parse is published with a claim is
not a balance attempt: the balances parse of the same artifact already states
the outcome.
[CORE 0046](../../packages/storage-d1/migrations/core/0046_st_george_balance_snapshot.sql)
gives only `st-george-balances` authority over balance membership. What the
history parse says, a failure included, stays in its own coverage. A history
parse with no such sibling still counts, because it is the only sign of a newer
snapshot whose balances were not read.

Options not taken:

- Ignore every `st-george-transactions` parse. It hides a newer snapshot whose
  balances parse has no result.
- Skip the history parse of the displayed balances' own snapshot only. A new
  history parser release parses old snapshots again, and the parse of an older
  one would then be the newest attempt and make the balances stale until the
  next collection.
- Take the newest attempt per parser for every source. No other scope has two
  parsers that publish claims, so nothing shows that this is right for one.

### Consequences

`balance-projection-v3` rebuilds the stored rows without a CORE change. The
previous snapshot stays active until the new one is sealed. There is no
migration, and transaction coverage does not change.

The read skips each history parse newer than the newest attempt that counts,
normally one, and each skip adds one primary-key probe. The two parsers share a
version, so a release parses both again. If the history parser were ever
released alone, the read would skip one row per stored snapshot until the next
collection.

The `definitionRelease` a balance read returns becomes `balance-projection-v3`.

### Verification

[The replay](../../services/processor/test/st-george-balance-freshness.test.ts)
parses one synthetic snapshot with both parsers and checks the published rows.
[The coverage tests](../../services/processor/test/balance-coverage.test.ts)
cover a failed history parse, a later failed balances parse, history parsed
again, and a snapshot whose balances parse is missing or has no claim.

## Amendment 2026-12-28: statement replay order

- Status: proposed

### Context

The latest balance and the stored balance projection selected the highest
observation id at one effective date. A Vpass or MyJCB bill corrected from
100 to 200 and published in reverse order appeared as 100. The
[settlement read](../card-settlements.md#a-statements-capture) selected 200.
When a MyJCB bill's payment date moved from the 10th to the 9th, the
balance read also kept the earlier capture because it named a later day.
The statement key uses the month, and the MyJCB parser verifies that the
payment date belongs to the heading's month. Both examples are synthetic.

### Decision

For `credit_statement_payment_amount` from `vpass-statement-page` or
`myjcb-credit-statement-total`, keep the latest payment month within a
balance group. Within the month prefer the latest artifact capture, then a
payment date when present, then the highest observation id. Preserve the
winning row's exact date. In the memo-backed read, the row with the
greatest current date identifies the month. Only captures at least as
recent as that row can win, including corrections to an earlier day.

Ordering by capture alone would let a later fetch of an earlier month
displace the current one. Selecting the greatest amount would discard
downward corrections. MyJCB past-month summaries retain their own rules.

### Consequences

`balance-projection-v4` changes the build digest so the next enabled tick
captures the inputs again even when CORE has not changed. The previous
snapshot remains active until a new one is sealed. This changes no recorded
evidence, parser version or database schema.

### Verification

[The order tests](../../packages/read-model/test/statement-replay-order.test.ts)
check each publication prefix for all six permutations of three captures
through both adapters, plus equal capture times, a corrected payment day and
an older month.
[The Processor test](../../services/processor/test/statement-balance-projection.test.ts)
checks the stored amount, its source artifact and reuse of a completed snapshot.
