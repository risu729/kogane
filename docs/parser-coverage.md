# Parser coverage contract (issues, coverage claims, snapshot policies)

## SBI delivered-document evidence

`sbi-delivered-document-metadata` validates original PDF signatures, bounds,
calendar dates, artifact identity/hash and document-unit binding. It emits one
evidence-only coverage claim and no financial observations. Migration 0099
permits independently complete document units on partial parent runs, without
snapshot replacement or complete mailbox membership claims. Registration v11
adds the exact new PDF mapping while earlier mappings remain reproducible.
Unverified legacy/multi-file formats and scheduled production coverage keep the
source catalogue partial ([ADR 0108](adr/0108-sbi-delivered-documents.md)).

## Shared CSV quote diagnostics

The shared reader accepts an optional `CsvWarning[]` and records
`unclosed_quote` or `text_after_quote` with one-based logical row and column.
PayPay and Sony history CSV publish these through `ParseResult.warnings`.
Both remain legacy parsers; this change adds no typed coverage claim.
An unclosed opener is literal and the opening physical line ends the row.
Same-line text after a closing quote is concatenated as before, with a warning.
Well-formed multiline fields keep their CSV meaning, including ambiguous bytes
that could instead have been intended as separate malformed physical rows.
The full recovery boundary, Sony's evidence-only fallback for unreadable
quote-damaged rows, and all 43 patch releases are recorded in the
[observation release note](observations.md#shared-csv-reader-recover-malformed-quotes-without-losing-following-rows).

Design review findings D01 and D13 (root review `02_parser_and_coverage.md`,
PR-07; addendum A03, SC15, AT61/AT62/AT65). Before this change the current
snapshot of the SBI container datasets was chosen by matching the text of
parser warnings in SQL (`LIKE '% has no exact % minor-unit form; kept as
text'`, `instr(..., ': fields not modelled as metrics were kept only in
extra: ')`). Rewording or translating a warning would have changed which
balances and positions are current. This document describes the replacement:
a machine-readable parser contract, its persistence, the per-dataset policy
table that owns snapshot selection, the shadow comparison that gates the
switch, and the rollback.

Nothing changes on deploy. Every dataset is seeded on the legacy policy; the
new tables are written but not yet read for selection. The evidence-browser
parity test proves the served result set is unchanged.

## Contract v2 (`packages/parsers/src/types.ts`)

```ts
export interface ParseResult {
  observations: Observation[];
  warnings: string[]; // for people; no selection rule reads it
  issues?: ParseIssue[]; // typed: code, locator, severity, impact, message
  coverage?: CoverageClaim[]; // one claim per container scope the parse proves
}
```

`ParseIssue` and `CoverageClaim` are the `packages/domain` types
(`src/coverage.ts`): issue codes `container_unreadable`, `row_unreadable`,
`unknown_fields_preserved`, `exact_decimal_without_minor_units`; severity
`info | warning | error`; impact `none | field | membership | whole-artifact`.
A claim carries `scopeKey`, `mode`, `completeness`, `membershipComplete`,
`observedCount`, `expectedCount`, `evidenceRefs`, `policyVersion`
(`coverage-v1`), `failureCause` and `absenceMeaning`, and every claim a parser
emits satisfies `validCoverageClaim` and has no `coverageClaimViolations`.

Severity and impact are separate on purpose: an unmodelled field is `info`
with impact `none`; a decimal kept as text is `info`/`none`; an unreadable
account container is `error` with impact `membership`; a field of unexpected
type that was preserved verbatim is `warning` with impact `field`. Only
impact decides whether a container is still complete.

A parser that omits `issues` and `coverage` is a **legacy parser**. Its parse
runs store nothing beyond `warnings_json`, and its datasets stay on the legacy
policy. Nothing synthesizes a `complete` claim for a legacy parse, an old
parse, or a parse whose parser has since been converted.

### Helpers (`packages/parsers/src/parsers/coverage.ts`)

- `ParseDiagnostics` collects warnings and issues together. `report(issue)`
  records the typed issue and its message as the warning string;
  `note(issue)` records an issue that has no warning because nothing was lost.
  Locators and messages are cut to the domain validators' bounds in the typed
  record only; the warning keeps the full text.
- `containerScopeKey(artifact)` = `source_id/dataset[/unit=fetch_unit_key]`.
  `containerScopeKeySql(alias)` in `snapshot-query.ts` derives the same key
  from the artifact row, so a claim is matched by contract, not by text
  (`snapshot-policies.test.ts` proves the two agree).
- `containerClaim({ artifact, issues, observedCount, expectedCount?,
  evidenceRefs })` builds the `complete-container` claim: complete with
  complete membership when no issue reaches `membership` impact, otherwise
  partial with the first membership-breaking issue code as `failureCause`.

### Converted parsers

The eleven parsers behind `SNAPSHOT_DATASETS` emit contract v2: the two
tolerant SBI parsers (`sbi-foreign-cash-balances`,
`sbi-foreign-cash-positions`), `sbi-domestic-cash-positions`,
`sbi-account-assets-current`, `sbi-vc-position-summary`,
`sbi-vc-cash-balances`, `sbi-vc-account-margin`,
`sbi-shinsei-top-balances-and-activity`, `sbi-shinsei-yen-deposit-account`,
`sony-bank-gross-balance` and `smbc-direct-balance`. The strict parsers
either throw or prove the whole container, so their claim is always complete
(`sbi-shinsei-yen-deposit-account` 0.1.3 proves its savings rows and records a
deposit-contract row, which it does not read, as an issue without impact); the
Sony contract fixes the container at 17 rows (`expectedCount: 17`) and an
empty Sony container is a schema drift, not a complete-empty snapshot.

Parsers written after the conversion emit contract v2 from their first
version and start on `coverage-v1`. `sbi-shinsei-exchange-rate` (1.0.0 from
migration 0053, [ADR 0020](adr/0020-price-promotion-by-rule.md); 1.0.1 from
migration 0056 and 1.0.2 from migration 0059,
[ADR 0028](adr/0028-sbi-shinsei-observed-capture-shapes.md))
reads SBI Shinsei's `exchange-rate` artifact as one complete container: every
quote row, one per `(currency, customerCategory)`, gives three rate cells, so
its claim states `expectedCount = quote rows × 3`; an unreadable rate cell is a
`row_unreadable` issue with impact `membership` and leaves the board partial; a
JPY row is not a quote and is skipped with an `info` `row_unreadable` issue of
impact `none`; a `transactionTime` of the observed 22-character shape (a time
with seconds, a space and two ASCII letters; 1.0.2) is an `info`
`unknown_fields_preserved` issue of impact `field` (any other unrecognised form,
the two-digit suffix 1.0.1 assumed included, still fails); an empty board (or
one with no quote row), an unknown field or a pair listed twice fails the
artifact. Its policy row sets `replaces_previous_on_complete_empty = 0`. Its
frozen expectations live in
`coverage-contract/sbi-shinsei-exchange-rate-expected.json` and, for the
observed shapes of 2026-09-27,
`coverage-contract/sbi-shinsei-observed-shapes-expected.json`, beside the
historical `expected.json`.

`sbi-shinsei-balance-summary-and-stage` (0.1.0,
[ADR 0031](adr/0031-sbi-shinsei-stage-category-fx-tier.md)) emits contract v2
too: one stage-category observation and a complete-container claim with
`expectedCount: 1`, or a throw. It has no snapshot policy row, because nothing
selects its observation as a container snapshot; the price promotion lane
reads it by fetch run.

**Parser versions are unchanged.** The output contract gained fields, but
`tests/fixtures/observation-pipeline/coverage-contract/expected.json` freezes
the observations and warning strings every synthetic case produced before the
change, and `test/coverage-contract.test.ts` asserts the converted parsers
produce them byte for byte (`JSON.stringify` equality) plus the expected issues
and claim. No warning text was changed. `sbi-vc-cashflows` and
`sbi-vc-executions` share the SBI VC helpers and now collect issues internally,
but they are event feeds, not snapshot datasets, and still return the v1 shape.

## What absence means

| Claim                                                                                 | Rows | Replaces the previous snapshot | Reason (`snapshotEligibility`)              |
| ------------------------------------------------------------------------------------- | ---: | ------------------------------ | ------------------------------------------- |
| `complete-container`, complete, membership complete, `absenceMeaning: complete-empty` |    0 | yes                            | `complete_empty_container`                  |
| `complete-container`, complete, membership complete, rows present                     |  n>0 | yes                            | `complete_container`                        |
| partial (a container or row was unreadable), `not-observed` / `unknown`               |  any | no                             | `partial_membership` / `no_new_observation` |
| completeness `unknown`                                                                |  any | no                             | `coverage_unknown`                          |
| complete but `membershipComplete: false` (numerically exact, page short)              |  any | no                             | `partial_membership`                        |
| claim for another scope, or no claim at all (legacy parser)                           |  any | no                             | not a candidate                             |
| `window` complete with 0 events                                                       |    0 | no (window absence only)       | `window_absence_only`                       |
| a decimal kept as text, an unmodelled field preserved                                 |  n>0 | yes (impact `none`)            | `complete_container`                        |

The two SC15 cases that must never be confused are the first and third rows:
a complete container observed to be empty removes the previous holdings; a
fetch that read zero rows because a page or container was unreadable keeps
them (and shows staleness, which is a display concern outside this PR).

### St.George balance freshness

Freshness compares a balance with the newest published attempt in its scope,
whichever parser made it. The history parse of a St.George snapshot is left out
when the snapshot's `st-george-balances` parse is published with a claim: only
that parser can establish balance membership
([ADR 0001, amendment 2026-12-23](adr/0001-domain-axes.md#amendment-2026-12-23-a-stgeorge-history-parse-is-not-a-balance-attempt)).
A later failed balances parse still makes the previous balances stale.

## Persistence (migration `0025_parse_coverage.sql`)

| Table                       | Rows                                                                                                                                                                                  | Mutability                  |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| `parse_issues`              | one per issue: `parse_run_id, code, locator, severity, impact, message`                                                                                                               | append-only (triggers)      |
| `parse_coverage_claims`     | one per claim: the claim fields, `evidence_refs_json`, plus `parent_run_status` and `parent_run_failure_count` recorded from the parent fetch run at parse time                       | append-only (triggers)      |
| `dataset_snapshot_policies` | one per `(parser_name, dataset)`: `source_id, policy_id, policy_version, required_parser_version, replaces_previous_on_complete_empty, unit_scope, snapshot_selection, updated_at_ms` | operational state (mutable) |

The Worker (`services/processor/src/worker.ts`) validates the
contract right after `parse` (`contractRows`): an invalid issue or claim, a
duplicate claim id, more than 10,000 issues or 100 claims is
`parse_contract_invalid`, a terminal job failure like `parser_rejected`, and
nothing is written. Valid rows are inserted in the same pending-parse phase as
observations, before the publish batch, so they become visible exactly when
`parse_runs.status` becomes `ok` and stay attached to an `error` run if
publication fails. The raw payload budgets are unchanged. For a legacy parser
nothing is inserted.

The local PoC store applies 0025 like 0024 and `runParsers` persists the same
rows in its parse transaction.

## Snapshot policies

`dataset_snapshot_policies` is joined on `(parser_name, dataset)`, exactly as
the former `SNAPSHOT_DATASETS` VALUES list was; `source_id` records the
source whose parser accepts the dataset and is not a join key (the parser's
`accepts` already binds the source, and synthetic fixtures use other source
ids). The TypeScript constant `SNAPSHOT_DATASETS` remains the registry of
container datasets; `snapshot-policies.test.ts` fails when the table seed and
the constant disagree, so a new snapshot parser cannot ship without a policy
row, and `coverage-contract.test.ts` fails when a `SNAPSHOT_DATASETS` parser
has no contract cases.

| `policy_id`                | Membership rule (`snapshot-query.ts`)                                                                                                                                                                                                                                                                |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `legacy-warning-compat-v1` | `legacyWarningCompatMembership`: the pre-A03 rule, unchanged and confined to one function. The two tolerant SBI parsers are excluded when any warning is outside the two allow-listed texts; other parsers' warnings are ignored. Seeded for every dataset.                                          |
| `coverage-v1`              | `coverageV1Membership`: the parse has a `complete-container` claim whose `scope_key` equals the artifact's container scope, `completeness = 'complete'`, `membership_complete = 1`, no `failure_cause`; a zero-row claim participates unless the row sets `replaces_previous_on_complete_empty = 0`. |

Both variants require a successful parent run with `failure_count = 0`, or an
explicitly opted-in dataset's complete independent unit. The parse must be named
by the publication projection `published_parse_runs` (migration 0026,
`docs/publication-gate.md`; before that gate the rule was `ok` and not
superseded), every artifact of the run's dataset/unit must have such a parse,
`required_parser_version` applies (foreign positions only,
[below](#when-a-release-pins-its-parser-version)), and the
newest complete run wins by `fetched_at`, then artifact id. Snapshot-selection
membership remains unchanged. The original snapshot policies default to
`unit_scope=run`, except the three SBI VC classic snapshots whose exact shipped
defaults CORE 0095 advances to `unit_scope=unit` and the SMBC yen balance
default advanced by CORE 0096. CORE 0096 also adds an independent AUD balance
snapshot with `unit_scope=unit`. Nondefault operator policy fields are
preserved. CORE 0080's J-POINT policy, CORE 0088's monthly-report metadata
policy and CORE 0095's 201 exact classic SBI VC transaction paths, CORE 0096's
SMBC yen transactions and AUD history, and CORE 0097's two SBI VC document
metadata datasets are eligibility-only rows with `unit_scope=unit`,
`snapshot_selection=0`; they add no container snapshot. `unit` names
`unit-independent-v1`, described below.

### When a release pins its parser version

A capture has one published result per parser, and a newer version replaces it
when it has read the capture. Until then the older result is used: a policy row
leaves `required_parser_version` NULL (decided 2026-12-25 12:03 UTC, CORE 0187).

A pin admits results of exactly that version, so it hides every older result
from the moment of the release. The repair lane reaches a capture within about
two days ([drain rate](observation-lanes.md#repair-budget-and-drain-rate)), and
until then the date's balance and total lack it. The release of
`st-george-balances` 1.1.0 hid 53 captures this way although 1.0.1 had read
them correctly.

Every release of a parser with a row that sets `snapshot_selection = 1` says in
its pull request whether results of the older versions may stay in use:

- **They may**, which is the usual case: the release admits another page shape,
  adds a field no reader needs, or only moves shared code. Leave the pin out.
- **They may not**: the older version read a value wrongly, could take part of a
  container for the whole, or lacks a field a reader needs. Pin the new version
  in a migration, add the parser with its reason to the list in
  `services/processor/test/coverage.test.ts`, and request a
  [replay](observation-lanes.md#bounded-operator-replay) of the source at the
  deployed release. The next release reviews the pin: it drops it when no
  published result of a wrong version is left, and otherwise moves it.

`sbi-foreign-cash-positions` has the only pin. Before 0.3.0 it did not check
whether the list had a further page, and its legacy policy has no claim that
would show an incomplete one.

Two consequences follow. A wrong older result stays in use until its capture is
read again if a release forgets the pin, and a capture the new version refuses
keeps its older result.

### D13 predicates (`packages/read-model/src/concepts.ts`)

| Predicate              | Meaning                                                                                       | Today                                                                                                                                                                                           |
| ---------------------- | --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `evidenceExists`       | a visible artifact whose raw object is reachable                                              | `EXISTS (SELECT 1 FROM observation_raw_objects o WHERE o.sha256 = a.sha256)`                                                                                                                    |
| `unitParseable`        | the artifact may become observations, at the scope its dataset's policy row names             | `run`: `r.status = 'success' AND r.failure_count = 0`; `unit`: that, OR the artifact's own fetch unit succeeded. Used by the Worker's `artifactSql` and by the reader's `activeStateProjection` |
| `snapshotAdoptable`    | the parse is the current complete snapshot of its container under the dataset's active policy | the snapshot CTEs and `CURRENT_SNAPSHOT`                                                                                                                                                        |
| `economicallySummable` | the measure may enter an economic total                                                       | `0` for every row: no aggregation policy is published; nothing sums observations                                                                                                                |

## Switching a dataset to coverage-v1

1. Deploy in order: migrations 0025 and 0026 →
   `services/processor` Worker → `services/app`. The
   reader's SQL names `dataset_snapshot_policies`, `parse_coverage_claims` and
   `published_parse_runs`, so the migrations must exist before the reader; the
   Worker must run before any claim exists. The snapshot CTEs sit on top of the
   publication gate: a parse completes a container only when the projection
   names it, so `docs/publication-gate.md` step 2 applies here unchanged.
2. Let the converted parsers publish claims for the dataset (new sealed runs,
   or a replay plan for the current parser version; a replay creates new parse
   runs and never rewrites old ones).
3. Read `GET /snapshot-policy/compare` on the observation-pipeline Worker
   (internal service-binding route). It evaluates every container dataset
   under both policies and lists, per `(source, parser, dataset)`, the
   snapshot counts and the partitions whose current artifact id differs.
   Identifiers only; never amounts, warnings or raw bodies.
4. Every difference must be an intended correction. The two kinds the
   synthetic test constructs (`snapshot-policies.test.ts`) are: a complete
   container whose warning was reworded (legacy falls back to the older
   snapshot; coverage-v1 adopts the newer one), and an allow-listed warning on
   a parse whose claim is partial (legacy adopts it; coverage-v1 refuses).
   Both are corrections, not regressions. Any other difference is a parser or
   policy bug to fix first.
5. `UPDATE dataset_snapshot_policies SET policy_id = 'coverage-v1',
   updated_at_ms = ? WHERE parser_name = ? AND dataset = ?`. Old parse runs
   without claims stop being candidates for that dataset from that moment,
   which is the intended meaning of "no unfounded complete".

**Rollback**: set `policy_id` back to `legacy-warning-compat-v1` for the
dataset. Claims and issues stay as evidence; no migration is edited and no
row is deleted. Rolling the Worker back to a version that predates this
change also works: it inserts parse runs without claims, which the legacy
policy reads as before.

## Unit-scoped eligibility (`unit-independent-v1`, D13 / PR-14)

Migration `0037_unit_scope_eligibility.sql` introduced this predicate without
switching any policy row; its original served result set was unchanged
(`read-model-parity.test.ts`, `unit-scope-api.test.ts` first case). CORE 0080
adds the independently sealed J-POINT reward unit as an eligibility-only
policy ([ADR 0068](adr/0068-provider-reward-expiry-subsets.md)); CORE 0088 does
the same for SBI Shinsei report metadata. CORE 0095 opts in the three classic
SBI VC snapshot defaults and its 201 exact transaction paths, preserving
snapshot selection and every nondefault policy field. This lets a complete
classic account remain eligible when the new raw cash-flow unit fails
([ADR 0026 amendment](adr/0026-collector-unit-coverage.md#amendment-sbi-vcs-unfiltered-evidence-is-independent-of-its-classic-account-unit-2026-11-10)).
CORE 0096 gives SMBC yen acquisition, the AUD balance and AUD history separate
units: the existing yen balance snapshot default and new AUD balance snapshot
use unit scope, while yen transactions and AUD history have eligibility-only
policies. A complete balance can publish through a sibling failure; unobserved
nonempty AUD history remains partial and cannot establish complete history
([ADR 0044 amendment](adr/0044-smbc-resume-publication.md)).

CORE 0097 additionally opts in only `monthly-report-pdf` and `pnl-data-zip`
for `sbi-vc-document-metadata` 1.0.0, with `coverage-v1`,
`replaces_previous_on_complete_empty=0` and `snapshot_selection=0`. These rows
admit evidence-only metadata from the document's own successful unit in a
partial run. They emit no economic observations and select no container.
`sbi-vc-month-end-valuations` reads the same monthly reports and needs no row of
its own, because eligibility follows the dataset.
Raw artifact listing/retrieval itself needs no parser policy. Existing operator
rows are preserved by `INSERT OR IGNORE`.

Before this change one failed range inside a collector run made the whole run
ineligible: the Worker parsed only artifacts of runs with
`observation_fetch_runs.status = 'success' AND failure_count = 0`, and the
reader showed only those. When a run collects several independent accounts or
cards, one card's failure therefore also froze the freshness of every card that
succeeded. `unit-independent-v1` separates "this run succeeded" from "this
range succeeded", for datasets where the second is provable.

### What the `unit` scope changes, and what it must not

| Question                                            | `run` scope                                                                     | `unit` scope                                                                                                     |
| --------------------------------------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| May this artifact be parsed at all?                 | the whole run succeeded                                                         | that, or its own fetch unit reported terminal success on a sealed run                                            |
| May its parse complete the container of its unit?   | every artifact of the (dataset, unit, run) group has a published complete parse | **unchanged**                                                                                                    |
| May a proven unit replace the whole dataset?        | n/a                                                                             | **no**: `ranked_snapshots` partitions by `fetch_unit_key`, so a rescued unit replaces only its own partition     |
| May a page missing inside one unit still adopt?     | no                                                                              | **no**: the `HAVING COUNT(*) = SUM(...)` group is per unit and counts every artifact of that unit, parsed or not |
| Does the reader present a partial run as a refresh? | n/a                                                                             | **no**: `/api/overview` gains `unitUpdates` with per-run `updated_units` / `stale_units`                         |

The last two rows are the review's constraint that page dependence and unit
independence must not be mixed. Nothing in this change relaxes completeness
inside a unit; the only relaxed predicate is `unitParseable`.

### The predicate

One definition, `unitScopedEligibilitySql` in
`packages/parsers/src/snapshot-query.ts`, composed by:

- the Worker's `artifactSql` (`services/processor/src/worker.ts`),
  which every lane — incremental, repair, replay — uses to create jobs and
  which `parseJob` re-checks before parsing, so a partial run produces jobs
  only for its eligible units;
- the reader's `activeStateProjection` (`packages/read-model/src/concepts.ts`)
  and the local store's `CURRENT`
  (`experiments/observation-pipeline-local/src/queries.ts`), so a
  rescued parse is not written and then hidden;
- `eligible_snapshots` in the snapshot CTEs, so the rescued unit can become the
  current snapshot of _its own_ partition.

The local experiment mirrors snapshot membership policies, not all production
eligibility defaults (scope decision recorded 2026-11-10, 16:53 UTC). It keeps
the version pins of the migrations it applies and does not apply CORE 0187, so a
release without a migration hides that parser's local snapshot until
`src/store.ts` moves the pin. Its AUD
balance subset of CORE 0096 uses `coverage-v1`, exact version `0.2.0` (CORE
0112), `snapshot_selection=1` and no
empty replacement, while retaining `unit_scope=run`. Reopening uses
`INSERT OR IGNORE` and preserves every existing operator field. It does not
import 0096's transaction/history eligibility rows or the production
unit-default changes. Local `runParsers` still refuses every partial parent; its
manual unit-policy test controls do not constitute production partial
publication support. CORE 0080/0088/0095 eligibility opt-ins are likewise not
bootstrapped by this local snapshot mirror.

```sql
f.status = 'success' AND f.failure_count = 0            -- run scope, unchanged
OR (EXISTS (SELECT 1 FROM dataset_snapshot_policies unit_policy
             WHERE unit_policy.source_id = fa.source_id
               AND unit_policy.dataset   = fa.dataset
               AND unit_policy.unit_scope = 'unit')
    AND EXISTS (SELECT 1 FROM observation_fetch_artifact_units artifact_unit
                 WHERE artifact_unit.fetch_artifact_id = fa.id
                   AND artifact_unit.unit_status = 'success'))
```

`observation_fetch_artifact_units` (0037) is the projection of Layer A's unit
evidence onto one artifact: it exists only for an artifact with a
`fetch_unit_id` whose unit has a terminal report on a **sealed** run, and its
`unit_status` is `success` only when that report says `success` with no
`safe_failure_code` **and** no `collector_error` artifact is attributable to
that unit or to the run as a whole. An artifact with no fetch unit has no row
and is never rescued.

The eligibility join is on `(source_id, dataset)`, not on the policy table's
`(parser_name, dataset)` key, because eligibility is decided per artifact
before any parser is chosen. `source_id` is a join key here and only here;
snapshot selection still joins on dataset alone, as before.

Parsers state their own precondition ("the capture succeeded") and therefore
also had to learn the difference: `unitScopeAdmitted` in
`packages/parsers/src/parsers/util.ts` reads
`ArtifactMeta.unitScopeEligibility`, which the **caller** sets (the Worker from
`artifactSql`, the PoC store from `listArtifacts`) after evaluating the policy.
A parser never decides the policy, and the field is null for every artifact
while every dataset is on the `run` scope, so every parser precondition is the
pre-PR-14 rule verbatim and no parser version changed.

### Which dataset is provably unit-independent: MyJCB

The criteria are (a) each unit has its own terminal unit report, (b) artifacts
carry `fetch_unit_id`, and (c) every artifact of a unit is attributed to that
unit, so a missing page inside a unit is detectable.

**MyJCB** (`services/collector-myjcb/src/shared-collection.ts`,
`docs/sources/myjcb.md`) is the only current source with several sibling units
in one run:

- (a) `myJcbRunPlan` writes one terminal unit per connection
  (`unitKind: "connection"`, `unitKey` the connection id) and, when the
  connection states a J-POINT outcome other than `unsupported`, a
  `reward-balance` unit `<connection id>:j-point`; the Processor's derivation
  (`unitRequest` in `packages/application/src/collection/descriptors.ts`)
  catalogues each as a
  `fetch_unit` with `terminalReportRequired: true`. `unitReportRequest` gives
  each unit its own terminal report: `failed` with a `safeFailureCode` when the
  unit names a safe error code, `success` when its coverage is `complete`,
  otherwise `partial` or `unknown`. Cards therefore fail one at a time and say
  so individually.
- (b) Every data artifact names its unit key (`jpoint-balance.json` the
  J-POINT unit's, every other one its connection's), and the derivation
  resolves it to that unit's `fetchUnitId`. Only the run-level
  `manifest.json` (role `collector_manifest`) has no unit, and no parser turns
  it into observations.
- (c) Each unit's terminal report declares `declaredArtifactCount` as the unit's
  `artifactCount` with `artifactCountScope: "direct"`. Layer A's seal trigger
  (migration `0001_initial.sql`, `run_inventory_*`) refuses to seal a run whose
  unit owns a different number of artifacts than its terminal report declared,
  so on a sealed run a unit's artifact set is exactly what the collector said it
  was — and the snapshot CTE's per-unit `HAVING` then requires a published
  complete parse for every one of them.

By contrast Vpass creates exactly one `card` unit per run (the run _is_ the
card) and V Point one `collection` unit, so for them the unit scope and the run
scope coincide and there is nothing to gain. MyJCB also has an independent
`j-point` reward unit when the selected product is supported; its success can
remain eligible beside partial statement history. The new point policy does
not change statement snapshot coverage.

MyJCB's credit datasets are not container-snapshot datasets: their
current-statement selection is the per-source multi-page contract in
`experiments/observation-pipeline-local/src/queries.ts`
(`ranked_myjcb_snapshots`), not `SNAPSHOT_DATASETS`. That is why
`dataset_snapshot_policies` gained `snapshot_selection`: a row with
`snapshot_selection = 0` carries the eligibility policy for a dataset without
enrolling it into container-snapshot selection (`snapshot-policies.test.ts`,
"eligibility-only policy rows").

MyJCB's current-statement selection already partitions by connection: the
`ranked_myjcb_snapshots` CTE partitions on the connection id it takes from the
artifact key prefix, plus statement state and period. Unit-scoped eligibility
therefore lines up with the selection that is already per card.

**Not enabled, and not observed.** No MyJCB row is seeded. The structural
argument above is read off the importer and the Layer A triggers, but
`docs/sources/myjcb.md` records that the checked-in audit of the private R2
never saw a run with more than one connection ("multiple connectionsは未観測"),
so the multi-unit case has never occurred in real evidence. Every test here
uses synthetic datasets and synthetic units; nothing was run against real
MyJCB data. Step 2 of the enabling procedure below is what must be satisfied
on live data before a MyJCB row is written.

### Coverage claims of a rescued parse

`parse_coverage_claims` gains `unit_scope` (`run` | `unit`) and
`unit_report_outcome`. The Worker writes `unit` whenever the parent run was not
a clean success — which, because `artifactSql` already refused every ineligible
artifact, can only mean the artifact was admitted by `unit-independent-v1` —
together with A03's `parent_run_status` (`partial`) and
`parent_run_failure_count`. A claim therefore records both that its parent run
was partial and which unit report allowed it.

### Enabling one dataset (operator step)

1. Deploy in order: migration `0037` (on top of `0025`, `0026`, `0029`, `0035`
   and `0036`) → `services/processor` Worker →
   `services/app`. Both the Worker and the reader name
   `observation_fetch_artifact_units` and
   `dataset_snapshot_policies.snapshot_selection`, so the migration must exist
   before either. Nothing changes at any of the three steps.

2. Verify the dataset against (a)–(c) above in the collector's code, and check
   on the deployed data that every unit of the candidate source has a terminal
   unit report and that its artifacts carry `fetch_unit_id`:

   ```sql
   SELECT u.unit_key, count(a.id) AS artifacts,
          (SELECT r.normalized_outcome FROM fetch_unit_reports r
            WHERE r.fetch_unit_id = u.id AND r.report_kind = 'terminal') AS terminal
     FROM fetch_units u LEFT JOIN fetch_artifacts a ON a.fetch_unit_id = u.id
    WHERE u.fetch_run_id = ? GROUP BY u.id;
   ```

   A unit with no terminal row, or artifacts with a NULL `fetch_unit_id`, means
   the dataset is not ready; the predicate would silently keep it on the run
   scope.

3. Write the row. For a container-snapshot dataset, update the existing row:

   ```sql
   UPDATE dataset_snapshot_policies SET unit_scope = 'unit', updated_at_ms = ?
    WHERE parser_name = ? AND dataset = ?;
   ```

   For a dataset that is not a container snapshot (MyJCB):

   ```sql
   INSERT INTO dataset_snapshot_policies
     (source_id, dataset, parser_name, policy_id, unit_scope, snapshot_selection, updated_at_ms)
   VALUES ('myjcb', 'credit-ledger', 'myjcb-credit-ledger',
           'legacy-warning-compat-v1', 'unit', 0, ?);
   ```

4. Read `/api/overview?detail=full` (the default summary collapses `unitUpdates`
   to the newest run per source and dataset, and lists only the five with the
   newest runs, [ADR 0123](adr/0123-summary-detail-for-large-reads.md)). A
   partial run that rescued units appears in `unitUpdates` with `updated_units`
   and `stale_units`; that key is the reader's statement that the dataset was
   refreshed in part. It is absent while no dataset is on the `unit` scope.
   `GET /snapshot-policy/compare` on the observation-pipeline Worker lists
   `unit_scope` and `snapshot_selection` for every policy row, so the active
   scope of each dataset is inspectable without reading the table directly.

**Rollback**: set `unit_scope` back to `'run'` (or delete an
eligibility-only row). Selection returns to the strict rule immediately and
identically — `current-snapshots.test.ts` flips a store back and asserts the
result set equals the pre-flip set. Parses already produced from partial runs
stay as history: their claims record `unit_scope = 'unit'` and a partial
parent, they are simply no longer eligible for adoption, and nothing is
deleted. Rolling the Worker or the reader back to a build that predates 0037
also works, because both then apply the run scope unconditionally.

### Invariants

- INV: the 15 seeded container snapshot policies have `snapshot_selection=1`.
  Exactly five use `unit_scope=unit`: the three classic SBI VC snapshots and
  the SMBC yen and AUD balance snapshots; the other ten use `unit_scope=run`.
  Exactly 207 additional policies are unit-scoped eligibility-only rows:
  J-POINT, SBI Shinsei monthly-report metadata, 201 classic SBI VC transaction
  paths, SMBC yen transactions, SMBC AUD history and two SBI VC document
  metadata datasets (`read-model.test.ts`,
  `coverage.test.ts`, `unit-scope.test.ts`).
- INV: with every existing container snapshot policy on the `run` scope, the
  Worker creates the same jobs, parses the same artifacts and the reader serves
  the same rows in that existing dataset domain as before unit-scoped
  eligibility (`read-model-parity.test.ts`, `unit-scope.test.ts` "restores the
  strict rule", `unit-scope-api.test.ts`).
- INV: a rescued unit replaces only its own `fetch_unit_key` partition; a
  failed sibling keeps its previous snapshot (`unit-scope.test.ts`,
  `current-snapshots.test.ts`).
- INV: a unit with an artifact that has no published complete parse adopts
  nothing, whatever its unit report said (`unit-scope.test.ts` "one page of a
  two-page unit", `current-snapshots.test.ts` "a page missing inside one card").
- INV: parser versions, warning texts and stored A/B rows are unchanged; the
  contract fixtures still match byte for byte (`coverage-contract.test.ts`).

### Verified locally

Synthetic data only: `mise run ci:root` (which
runs the publication-gate predicate guard; the unit-scope predicate adds no
`superseded_by_parse_run_id IS NULL` and no `status = 'ok'` read, and every
adoption test still goes through `published_parse_runs`),
`experiments/observation-pipeline-local`, `services/processor`,
`services/raw-evidence`, `services/app`, `packages/read-model`;
`hk check --all`. Not verified: production data, a real D1 or R2, real MyJCB
evidence, and the effect of switching any production dataset to the `unit`
scope (no dataset is switched by this change).

## Flags and invariants

- No feature flag: the policy table is the switch and it is seeded off
  (legacy) for every dataset.
- INV: stored A/B rows, parser versions and warning texts are unchanged;
  observations of converted parsers are byte-identical to the frozen
  fixtures.
- INV: a pending, error or unpublished parse run's claim is never read for
  selection (`coverage.test.ts`); claim rows are written in the pending phase
  and become readable only when the publish batch marks the run `ok` and moves
  the publication pointer.
- INV: an empty complete container replaces the previous snapshot under both
  policies; a partial-empty or unknown claim never does.
- INV: the served evidence-browser result set is unchanged under the seeded
  policy (`read-model-parity.test.ts`).

## Verified locally

Synthetic data only: the CI checks (today `mise run //<workspace>:ci`) of
`experiments/observation-pipeline-local`, `services/processor`,
`services/raw-evidence`, `services/app`, `packages/read-model`,
`packages/domain`; the repository-wide guards (`mise run ci:root`);
`hk check --all`. Not verified:
production data, a real D1 or R2, and the effect of switching any production
dataset to `coverage-v1` (no dataset is switched by this change).

## Card payment totals

Vpass finalized Web statement headers and MyJCB confirmed detail HTML now emit
`credit_statement_payment_amount` observations with an explicit provider payment
date. Vpass reads `payTotal`/`shiharaiDate`/`seikyuYm` on the first finalized
page; MyJCB reads the dated `お支払い金額合計` definition and paired amount,
verifying the statement month. Missing totals remain absent; contradictory or
ambiguous fields fail parsing. Customized Vpass amounts, MyJCB unconfirmed pages
and purchase-row sums do not establish a final bill.

These are statement measurements, excluded from net-asset summation. They do
not establish outstanding principal, payment completion or fee decomposition.
MyJCB past-month summary observations remain month-based and are not promoted
to exact payment dates. A statement total's payment date travels as
`_kogane.paymentDate`; the MyJCB total's `as_of` is that date, while the Vpass
total's `as_of` is the first day of its `seikyuYm` month, which only the
generic balance and observation views read
([Vpass statement observations](observations.md#vpass-json-statement-observations)).
New synthetic tests cover ambiguity, invalid dates,
refund/zero totals and mutable pages; archived provider samples were checked
read-only without copying private values into fixtures.

## Card scheduled payments (MyJCB ショッピングスキップ払い)

`myjcb-skip-payment-schedule` (0.1.2,
[ADR 0005 amendments (e)](adr/0005-myjcb-statement-state-from-page.md#amendment-2026-09-27-e-the-skip-payment-schedule-page-is-read-as-scheduled-payments),
[(f)](adr/0005-myjcb-statement-state-from-page.md#amendment-2026-09-28-f-ledger-labels-match-across-line-breaks)
and
[(k)](adr/0005-myjcb-statement-state-from-page.md#amendment-2026-10-08-k-the-skip-payment-empty-row-inside-one-more-div))
reads the MyJCB `credit-schedule` page that the collector stores as
`credit-skip-payment-NN.html`. It is a legacy-shape parser (no issues, no
coverage claim) and has no snapshot policy row: nothing selects its rows as a
container snapshot. It proves nothing about completeness beyond its own rule: a
page is read whole or refused with one closed code
(`SKIP_PAYMENT_SCHEDULE_PARSER_CODES`), and an empty ledger (its one row the
provider's empty row, directly or inside exactly one `div` that carries none of
the reader's classes) is zero rows, not a failure. Its rows are the fifth
observation kind, `scheduled_payment` (`scheduled_payment_observations`,
migration 0061), declared outside `types.ts` so that no other parser's digest
changes. They are future payments, not purchases, statement rows or balances;
only the reported state on a date reads them, listing them and adding nothing
([ADR 0019](adr/0019-dated-reported-state.md#scheduled-payments-amendment--2026-11-21)).
The ボーナス払い schedule page is not read until it is observed with rows.
