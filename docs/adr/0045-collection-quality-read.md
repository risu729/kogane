# ADR 0045: Collection quality is a per-request read of stored stage states, in closed codes

Status: accepted
Date: 2026-10-08
Issue: [#542](https://github.com/risu729/kogane/issues/542) (first part)

## Context

A collector existing, a schedule being enabled or a run reporting success
does not show that a given account, card, data type and period was captured,
stored, parsed, adopted as current and how old the current capture is. Each
of those stages is already recorded, in different places:

- the attempt: `collection_schedules`, `collection_schedule_occurrences` and
  `collection_execution_leases` (CORE 0065);
- the acquisition and its registration: `collection_runs` and
  `collection_run_stages` (CORE 0039), linked to the run ids a receipt names;
- the stored evidence: the sealed fetch runs, their units and artifacts and
  the raw objects behind them (`visibleEvidence`, `evidenceExists`);
- parsing: `observation_parse_jobs`, the recorded parse runs and the
  publication projection (`published_parse_runs`), with coverage claims;
- currentness: the dataset snapshot policies (`completeSnapshotCandidates`),
  the GLOBAL PASS, Vpass and MyJCB snapshot CTEs of
  `packages/read-model/src/sql.ts`, and per-query rules of the Transactions and
  Balances reads.

No read put them side by side. `/api/meta` counts parse jobs, the schedule
page lists receipts, and an empty list on any page cannot be told apart from
"nothing was collected", "nothing parsed yet" or "the newest capture was
refused".

## Options considered

1. **A stored projection maintained by the Processor.** A new table, a writer
   and a migration, and a second copy of the currentness rules that can fall
   behind the reads it describes. Not needed for a bounded per-source read.
2. **A new query that restates each dataset's currentness.** Cheaper to write,
   and certain to drift from the Transactions, Balances and Positions reads it
   is meant to explain.
3. **A per-request read that composes the existing rules unchanged** and
   reports what each stored stage says, in closed codes (chosen).

For the wire contract: the other contracts of `packages/observation-shared`
hand-write their guards. This one uses **zod**, the schema library the
repository already pins (4.6.5, used by `services/app`'s operations API), in
its tree-shakable `zod/mini` build, so the web client that validates every
response does not take the full library. Strict objects refuse unnamed fields,
cross-field rules are `refine` checks, and the TypeScript types are inferred
from the schemas, so the shape is stated once. zod is MIT-licensed, has no
dependencies, runs on Bun and workerd (the operations API already runs it
there) and type-checks under TypeScript 7. It validates shape only: it does no
arithmetic and no date handling (instants are checked with the domain's own
`validInstantText`).

## Decision

**Two read-only routes** under the reader authority every signed-in subject has
over the evidence routes, served only where CORE 0065's tables exist:

- `GET /api/collection-quality`: every configured job and every visible CORE
  source. A job is a row of `collection_schedules`, read, never counted in the
  code. A source's collectors are the `COLLECTOR_SOURCE_IDS` entries that
  register under it; a job belongs to the sources its collectors register
  under. Per job: enabled, supported, the held lease, and the newest receipt
  with each run it names as `collection_runs` has it (`registered`, `pending`,
  `blocked`, `unrecorded`), outcome, coverage and code. Per source: its newest
  visible fetch run, its never-registered terminals by code, and reasons.
- `GET /api/collection-quality/<sourceId>?offset=N`: the source's **cells**,
  500 a page.

**A cell** is (dataset, parser, fetch unit, period, MyJCB statement state,
currentness rule) over the source's visible artifacts that a parser dataset,
a parse job or a recorded parse names. The period is the one the dataset's
snapshot CTE partitions on (GLOBAL PASS activity month, Vpass statement month,
MyJCB payment-month slot), otherwise `latest`. For each cell the read states
its newest capture (the newest fetch run by capture time: run success, unit
outcome and code, artifacts, raw objects reachable, parse states of that
parser, failure codes, incomplete coverage claims and their causes) and its
current capture (the newest fetch run with a member of the current set). A
capture that no parse job or parse names is its own cell, counted as not
queued or not eligible, and shown only while it is newer than every parsed
capture of its slot.

**Currentness is composed, never restated.** Membership is decided by
`current_global_pass_snapshots`, `current_vpass_snapshots` with
`VPASS_SNAPSHOT_MEMBER`, `current_myjcb_snapshots` with `MYJCB_LEDGER_MEMBER`,
and otherwise `activeStateProjection` with `completeSnapshotCandidates`'
membership. The newer per-query rules of the Transactions and Balances reads
(SMBC Direct ranges, MoneyForward months, V Point runs, MyJCB past months) are
not composed: their cells carry `query_rule_not_composed`, and a test pins the
list to the reads that apply them.

**Every gap is a reason, never a zero.** The reason lists are closed
(`SOURCE_REASONS`, `CELL_REASONS`); each is read from one stored state. The
stored stage codes (receipt failure, terminal block, unit failure, parse
failure and coverage cause codes) are passed on as stored when they have the
safe-code shape, with no list of their own applied here; any other stored
text reads `unclassified`. Freshness is the capture time of the current
capture as stored; the read computes no age and judges nothing stale
(superseded by the amendment of 2026-11-08 below: ages are counted under
`collection-freshness-v1`).

**Unit keys are shown.** The cells route is a new API aggregation entry that
returns each cell's raw fetch unit key. Unit keys are provider-local opaque
identifiers (class c of
[ADR 0029](0029-data-classification-and-unkeyed-identity.md)): for example
Vpass card tokens and Money Forward account digests (the `-v2-` values
unkeyed digests, the retired importer's `-v1-` values keyed HMACs), MyJCB
connection ids, and Mizuho's branch and account number with a page range. The
route returns them for units whose captures were never parsed or were not
parse-eligible too, so it is not merely a re-return of the `source_account`
values the evidence lists already show. It inherits the authenticated reader
boundary of the evidence routes: every signed-in Access subject holds the
reader grant (`readerGrant`), not only `OPERATOR_SUBJECTS`. It adds no MCP
tool or grant, no external recipient and no stored record or log sink; logs
carry only the route class and status, as before. The owner's separate
security review of this exposure read neither real data nor the current Access
policy. The per-unit view is the point of the read.

**One alias table.** Two jobs' sources differ from the source their
collector writes in its terminal: `vpoint` writes `v-point`, and `vpoint-pay`
is the app collector `v-point-pay`. `SCHEDULE_COLLECTOR_SOURCES` states those
two; a test reads each collector's declared source and checks every configured
job against the registration map.

No migration, writer, table or flag is added.

## Consequences

- Open limits, stated in the read rather than hidden:
  - the per-query rules above are not evaluated, and MoneyForward months and
    SMBC Direct ranges show as one `latest` cell per dataset and unit;
  - a `container-snapshot` cell is current in the sense of the Balances and
    Positions reads; the Transactions read applies no snapshot selection, so
    the transactions a snapshot parser also emits
    (`sbi-shinsei-top-balances-and-activity`) stay listed from a capture this
    read calls not current;
  - an empty current capture (the GLOBAL PASS empty month,
    [ADR 0026's amendment](0026-collector-unit-coverage.md#amendment-2026-10-04-global-pass-empty-months-are-read-as-no-rows))
    is `current` like any other; the read counts no observation. The months
    where such a capture supersedes an older one with rows are named by
    `/api/meta`'s `globalPassEmptyMonths`
    ([ADR 0026's amendment of 2026-10-08](0026-collector-unit-coverage.md#amendment-2026-10-08-global-pass-empty-months-that-supersede-rows-are-reported)),
    not by this read;
  - a provider's retention cap (Mobile Suica's 100 rows) has no stored code of
    its own; it shows as the parser's refusal;
  - unresolved account identity beyond the withheld Vpass collector dataset
    (`dataset_withheld`) is not shown;
  - raw objects are checked in CORE only (a foreign key makes every registered
    artifact's row exist); whether the R2 object is still there is checked by
    the raw download route, not here;
  - only the newest receipt of each job is linked to its runs;
  - there is no page yet; the API is the first part of #542.
- Cost: the summary reads are keyed by job, run id and source.
  `UNREGISTERED_QUALITY_SQL` reads every `collection_runs` row of each visible
  collector source on each call, through the `(source, run_id)` index, so it
  grows with the terminal history (measured once in review on a loaded machine
  with every row never registered, the worst case: about 20 ms at 4,000 rows and
  200 ms at 16,000; not asserted). The cell read reaches the source's artifacts
  through `idx_fetch_artifacts_source_dataset_time` and everything else by key;
  its only whole-store passes are the composed snapshot CTEs', which the
  Transactions, Balances and Positions reads already make. A per-source CTE is
  reached only from a cell of its dataset; measured once on `bun:sqlite`, a Sony
  Bank page took the same time with 0 or 2,000 GLOBAL PASS pages in the store
  (not asserted by a test).
- `zod/mini` joins the web bundle through the shared validator: the production
  client's main chunk grows by about 24.7 kB (8.7 kB gzip), this contract
  included (Vite production build, measured locally: 624.53 kB, 180.38 kB
  gzip, to 649.28 kB, 189.11 kB gzip, on `3a1a2a9`; 626.31 kB, 180.94 kB
  gzip, to 651.00 kB, 189.67 kB gzip, on `870bd25`). No `Function`
  constructor or `eval` is in the built chunk, so the `script-src 'self'`
  policy holds.

## Verification

Synthetic only. `packages/read-model/test/collection-quality.test.ts` builds
complete-CORE stores for each distinguished state (current, older-current behind
a pending or refused page, an incomplete coverage claim, unpublished, not
queued, not eligible, a failed unit with its code, an unplaced MyJCB slot, the
Mizuho artifact container, paging), enumerates the jobs from the table, and
checks the plans of every read on a scaled store with no table statistics,
including a negative control.
`packages/application/test/collection-quality-query.test.ts` checks the jobs and
aliases against `config/alarm-jobs.json`, every reason and the contract.
`services/app/test/collection-quality-api.test.ts` checks Access, GET-only,
absence without CORE 0065, refusals and that nothing is written. Production
read-only verification of #542 is a separate, later step and is not claimed
here.

## Amendment 2026-10-09: compose the remaining shipped capture selections

- Status: accepted (merged 2026-10-09 in #630)
- Issue: part of #542

### Context and options

The first part explicitly withheld six per-query rules. Leaving them withheld
would keep a published but superseded capture labelled current. Copying the
rules into quality would drift from Transactions/Balances. Composing their
unchanged texts is the chosen option. No provider meaning, new acquisition,
financial adoption, writer, migration, grant or MCP tool is introduced.

### Decision

`packages/read-model/src/current-captures.ts` supplies the existing CTEs to
`sql.ts` and quality. The complete rendered Transactions and Balances texts
remain byte-identical to the base; MyJCB past-month CTE names alone gain `cq_`
in the quality composition to avoid colliding with credit-ledger names.

| Parser                                                               | Existing selection                                                                                                           | Quality rule / partition                                    |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `smbc-direct-transactions`                                           | newest eligible published artifact per source and artifact key; capture time then artifact id                                | `smbc-request-key` / `request-key`                          |
| `moneyforward-monthly-transactions`                                  | newest eligible published artifact per source, v1/v2 account unit and existing key month substring; time then id             | `moneyforward-account-month` / `account-month`              |
| `v-point-history-page`, `v-point-balance-info`, `v-point-smfg-point` | latest eligible run with all three parsers and every expected balance/history artifact published; completed time then run id | `v-point-complete-run` / existing dataset/unit/latest cells |
| `myjcb-credit-past-month-balances`                                   | newest eligible published artifact per source and existing connection prefix; time then id                                   | `myjcb-connection` / `connection`                           |

The V Point cell also requires its own published eligible parse: complete run
membership does not turn a different pending parser into published evidence.
MyJCB past-month and V Point balance cells additionally compose Balances'
existing dataset snapshot membership; V Point history follows Transactions
and is not given an extra balance-only policy.
The existing final observation deduplication and balance row ranking are not
capture selection and are not reimplemented in quality.

`request-key` is the full stored artifact key, an opaque request partition,
not a newly parsed date range. `connection` is the existing artifact-key
prefix, not a resolved account or a payment month. These may contain
provider-local identifiers and are returned only through the existing
authenticated reader route; no MCP tool, grant, recipient or log sink is
added. MoneyForward uses the shipped substring expression unchanged, not a
new month inference. The quality contract adds these closed rule/partition
codes without widening the reader authority. Raw evidence is not rewritten.

A published parse with no coverage claim adds `coverage_not_recorded`.
Incomplete/unknown stored claims still add `coverage_incomplete` with their
stored causes. Publication and membership alone never prove full provider
history, missing pages, retention completeness or resolved account identity.
`UNCOMPOSED_QUERY_RULE_PARSERS` is empty today but remains pinned against every
parser-specific guard of the shipped lists, so a new rule must be composed or
explicitly withheld. No age, stale threshold or retention cap is invented
(ages: superseded by the amendment of 2026-11-08).

### Consequences and verification

Synthetic boundary and randomized stores compare capture membership with the
shipped selections, covering missing pages, pending/refused/superseded parses,
account-month and connection separation, equal-time tie-breaking, malformed
parser association, and missing versus complete/incomplete coverage claims.
Frozen base rendered-SQL digests protect the unchanged financial list texts.
The full-CORE scaled fixture adds all four new rule families; query plans are
checked without statistics, with automatic indexes confined to the composed
CTEs, and timings printed rather than asserted. Independent review, hosted CI
and latest-main integration remain merge gates. Production read-only scope
verification of #542 remains separate and is not claimed by these tests.

## Amendment 2026-10-09: a page, actual reservations and missing-unit states

- Status: accepted (merged 2026-11-06)
- Issue: #542 (implementation; production acceptance remains open)

### Context and options

The read exists but has no page. Starting every cell from an artifact loses a
newly declared unit whose attempt produced no file. Enabled settings alone do
not prove an Alarm reservation; a failed reservation read must not mean none.
Published parses can contain no observations or unresolved identities.

Extending the artifact-backed read with declared attempts, the current
published parse's stored row counts and eligible sealed identity runs avoids
new projections or writers. Inferring an account from an opaque unit key, a
provider retention failure from a generic parser refusal, or a stale threshold
from elapsed time is rejected: none has the necessary stored evidence.

### Decision

`/collection-quality` consumes the shared strict contract in the observation
and evidence clients. It reads the summary first and reads cells only for a
chosen source, 500 per page, with continuation explicit. Source selection and
paging use the URL. Query errors, no captures and no observations have distinct
messages. Refresh only re-reads stored state. UTC instants are displayed as
stored, including actual attempt start separately from its nominal schedule.

The expanded strict wire shape has `apiVersion: 2` (3 since the amendment of
2026-11-08); version-1 replies are not rendered by this page. The quality
version is separate from metadata's version.

The summary adds stored future nominal/due times and `alarm` with `observed`
or `unavailable` plus a nullable actual time. The App reads a bounded internal
Processor route through the existing service binding, after the reader's
capability and all-source/all-account scope check. The Processor enumerates
the current `collection_schedules`, then calls only each named DO's read-only
`alarmTime`. It does not reconcile, release a lease or execute collection.
A failed RPC is unavailable; a successful null is observed absence. A relay
failure, timeout, invalid response or changed schedule configuration leaves
that schedule unavailable. This exposes reservation counts/times under the
same authenticated evidence reader boundary as schedule status, with no grant,
MCP tool, authentication change or settings mutation.

The newest declared unit of each producer/unit that has no visible artifact
is an attempt cell: null dataset/parser/period, zero stored artifacts and
observations, no current capture, `unit_without_artifacts`, its stored outcome
and safe failure code. These are counts of missing records, never financial
zeros or complete-empty acquisition claims. A successful artifact capture
suppresses the unit-only row after recovery. Existing artifact cells can still
show an older current capture and `not_in_latest_run` alongside the failed
attempt. The per-source union is ordered and paged as a whole.

The newest capture reports observation-row counts of its published parses and
unresolved account observation counts from each parse's newest eligible sealed
identity policy, using current mapping revisions. No provider amount, label,
account identifier or body is read for these counts. A missing identity run is
`identity_not_recorded`; unresolved mappings are `identity_unresolved`; a
published parse with no rows is `published_without_observations`. None asserts
provider-history completeness. Every cell carries `retention_not_assessed`:
stored parser refusals do not identify whether a provider retention cap was
reached. Unit outcome absence/unknown is explicitly `unit_outcome_unknown`.

### Consequences and verification

The page now distinguishes stopped, unsupported, authentication-waiting,
missing-file, pending/refused/unpublished parse, empty publication, unresolved
identity, unavailable Alarm read and older-current states. No stale or retention
threshold is invented (a stale threshold: superseded by the amendment of
2026-11-08). The indexed full-CORE plan guard includes new bounded
per-source CTEs while retaining base-table negative controls and frozen
financial-query digests. Synthetic tests cover missing units, recovery, empty
publication, identity policy revisions, restricted authority before enumeration,
Alarm failures/configuration races, read-only browser refresh and existing
currentness. Production acceptance still follows the scoped read-only checklist
in [the completion plan](../plans/2026-10-collection-quality-completion.md).

## Amendment 2026-11-07: an agent read of the same page

- Status: accepted (risu's decision of 2026-11-07, recorded as
  [ADR 0081](0081-ui-parity-through-mcp.md))

This ADR added no MCP tool. ADR 0081 requires one for every UI read, so
`kogane.collection-quality.read` answers `GET /api/collection-quality` and
`/api/collection-quality/{source}` through the route's own reader. Because the
cells carry the provider fetch-unit keys described above, it requires
`evidence.read` on `"*"` sources and accounts, the capability of the evidence
routes (not the `summary.read` that row D17 of the
[AI operation path plan](../plans/2026-10-ai-operation-path.md#53-reads-searches-and-details)
named), and is published only while the five scheduling and run tables exist.
Every MCP client holds the whole-store grant, `evidence.read` included
([ADR 0084](0084-mcp-operator-authority-without-delegation.md)), so it is listed
to every client the MCP Access application admits. The answer travels under
`data`, as untrusted provider content, and each call is an R0 read in the audit
log.

[ADR 0088](0088-collection-quality-per-account.md) adds the per-account view
of one source's cells to this tool as `view: "accounts"`, over the same
reader, capability and store feature.

## Amendment 2026-11-08: freshness per source and cell

- Status: accepted (merged in #1127). The owner accepted these states,
  provisionally, on 2026-11-08 at 03:19 UTC, answering the Phase 3 plan's
  question "Freshness states: `same-day` / `recent` (1–3 days) / `stale`, plus
  `human_required`, `disabled` and `no_capture`?" in
  [the Phase 3 plan](../plans/2026-11-phase3-coverage-identity.md) (3d, recorded
  under its decisions; spelled with hyphens here, like
  `dated-state-freshness-v1`'s states)
- Issue: #542 (Phase 3, layers 0–5: "coverage is visible per account and data
  type")

### Context and options

The read stated each capture time and judged no age, so a source whose
newest capture is a month old (SMBC Direct is collected only by hand) read
the same as one collected this morning, and a person had to do the date
arithmetic for every cell. The reported state already classifies a snapshot's
age under `dated-state-freshness-v1` (`same-day`, `recent` up to 3 days,
`stale`), for the daily collectors these sources are.

1. **Keep showing times only.** Leaves the judgement to every reader, and an
   agent reading over MCP has to restate a threshold of its own.
2. **A threshold per source from its schedule.** Every collector with a
   schedule is daily today, so it would give the same answer as one
   threshold, with a second configuration to keep in step.
3. **One versioned policy, computed per request in the application query
   (chosen).** It reuses the reported state's thresholds, adds the states
   that explain why data is not fresh from what is already stored. It leaves
   the existing SQL texts unchanged and adds one small read of a source's own
   jobs for the cells route.

### Decision

`collection-freshness-v1` (`packages/domain/src/collection-freshness.ts`).
Each answer names `freshnessAsOf: { policy, at, date }`: the one instant every
age is counted to (the route's request time; tests pass a fixed one) and its
Asia/Tokyo civil date. Each source and each cell carries
`freshness: { state, ageDays }`:

- The age is in Asia/Tokyo civil days from the capture's date to that date. A
  cell's is its current capture's (none with no current capture); a source's
  is its newest visible fetch run's (`latestFetchRun.completedAt`), whatever
  that run's outcome: the cells say per data type whether a current capture is
  that new. A capture dated after the as-of date (a collector clock ahead of
  the reader's) is age 0, never negative.
- `same-day` (0), `recent` (1–3) and `stale` (more) are
  `dated-state-freshness-v1`'s thresholds.
- What the source waits on explains data that is `stale` or has no capture,
  and replaces that state: `human-required` when one of its jobs collects only
  by hand (`kind: "manual"`) or a job's newest attempt stopped on a "a person
  must act" code (`human_required*`, `manual_agreement_required`, the codes
  that already give `user_action_required`), or, for a cell, its unit's own
  failure code is one; otherwise `disabled` when the source has supported
  collecting jobs (`collection`, `manual`, `email`; not a keepalive) and none
  is enabled. An unsupported job can never be enabled (CORE 0065's CHECK), so
  it does not say collection was switched off: V Point Pay's only job is the
  unsupported app job while its e-mail path, which has no job, still
  delivers, so V Point Pay reads `stale` or `no-capture`, not `disabled`.
  A fresh capture stays `same-day` or `recent` whatever the source waits on.
- Otherwise data with no capture is `no-capture`, with no age.

The contract checks each pair against the policy (`consistentFreshness`), each
age against the capture it is of and the answer's as-of date, and the as-of
date against its instant.
`apiVersion` is 3. The cells route reads the source's own jobs and their newest
receipts (`SOURCE_JOBS_SQL`, keyed by the job sources of the source's
collectors and their aliases), so one source's cells are still served when the
store has more jobs than the summary's bound. `kogane.collection-quality.read`
answers the same and its description names the policy.

With production as read through `kogane.collection-quality.read` on
2026-11-08 at about 03:25 UTC, SMBC Direct
reads `human-required` with its age, a source with only a disabled job and no
capture (PRESTIA bank) `disabled` with no age, St.George `stale` (its blocked
coordinator has no stored "a person must act" code; its fix is #450), and
V Point's `reauthentication_pending` attempt is not a wait (its e-mail
triggered run completes).

### Consequences and verification

- A source's age is that of its newest fetch run, successful or not, so a
  failing source whose last partial run was yesterday reads `recent`; its
  reasons (`latest_run_not_successful`, `acquisition_failed`) and its cells say
  what that capture holds.
- A blocked coordinator or a lapsed session without a stored code is not
  `human-required`; adding such a code to a collector moves it there with no
  change here.
- No migration, table, writer, grant or tool is added; the policy is code and
  a new version is a new name.
- The per-account view ([ADR 0088](0088-collection-quality-per-account.md),
  its own `apiVersion` 1) is unchanged: its periods state their capture
  times and carry no freshness. ADR 0088's
  [amendment of 2026-11-08](0088-collection-quality-per-account.md#amendment-2026-11-08-freshness-per-account-data-type-and-period)
  later applies this policy to that view (`apiVersion` 3), using each period's
  named capture independently of standing and carrying the provider catalogue.
- Synthetic tests: `packages/domain/test/collection-freshness.test.ts`
  (Tokyo dates across midnight and offsets, every threshold, waits, refusals,
  and that the contract's check accepts exactly the policy's answers);
  `packages/application/test/collection-quality-query.test.ts` (cell ages at
  and across a Tokyo midnight, a clock ahead, a person's wait before a stopped
  job, source ages and waits for manual, disabled, terms-agreement, never
  captured and collector-less sources, a configured job's source map, and
  contract refusals); a unit's own code in
  `collection-quality-empty-units.test.ts`; the plan of `SOURCE_JOBS_SQL` in
  `packages/read-model/test/collection-quality.test.ts`; route and tool parity
  under one clock in `services/app/test/page-read-reports.test.ts`; the page's
  labels in `apps/web/test/collection-quality.browser.test.ts`.

## Amendment 2026-11-08: retain failed terminal reasons

Status: accepted (merged 2026-11-09 in
[#1201](https://github.com/risu729/kogane/pull/1201), with migration 0086).

A registration refusal such as `provider_run_failed` explains why CORE did not
seal a run, but loses the validated terminal's reason for the provider failure.
Reading R2 on every quality query would couple a bounded D1 read to raw-object
access. Keeping only the registration code leaves the reason unavailable after
short-lived operational logs expire.

Store the failed terminal's optional closed run-level code in the immutable
`collection_runs.provider_failure_code` column at first sighting. Keep the
manifest grammar and leave old or unvalidated rows NULL; no backfill or evidence
rewrite is performed. Expose a separate normalized `failureCode` on latest
receipt terminals and unregistered groups, grouping by both registration and
provider codes. The existing `safeCode` display grammar remains unchanged.
The shared summary/cell contract advances to version 5; HTTP, MCP and UI use
one application result. No capability, grant or provider operation is added.

Migration and storage tests cover exact grammar boundaries and immutability;
registration tests cover refused and registered failed terminals, absent and
invalid codes, and redelivery. Query tests check normalization and distinct
buckets, frozen SQL differential tests preserve old counts and selection, and
the browser renders both views with the existing accessibility checks.

## Amendment: V Point recovery is current state, while failed receipts remain history (2026-11-11)

Status: accepted (merged 2026-11-13 in
[#1312](https://github.com/risu729/kogane/pull/1312)). Related:
[#1301](https://github.com/risu729/kogane/issues/1301).

Context. Both observed daily expired-session reads completed automatic email
login and a separate successful post-auth collection. The original scheduled
receipt intentionally remained failed. Treating it as permanently requiring a
person would misstate recovery; omitting any session-refresh reason would leave
an unresolved expiry as a generic failure.

Options considered: rewrite the original receipt as successful; treat every
pending receipt as a permanent owner action; leave expiry generic; or derive
current waiting state from the existing failed receipt and newest registered
fetch. The last option is selected. Receipts and raw evidence remain immutable.

Decision. Only V Point's `reauthentication_pending` and
`human_required_session_refresh` receipt codes are a current session-refresh
action while unresolved. A registered successful newest fetch clears that
current action only when its completion is strictly later than the actual
failed occurrence's finish time, falling back to its start. Nominal time does
not establish recovery. Equal, invalid or absent times and partial/failed later
fetches leave recovery unresolved. The scheduled receipt, its failure code and
failed acquisition reasons remain in the read after recovery. V Point Pay and
unrelated authentication codes retain their existing interpretation.

The cell and account readers reuse the existing bounded schedule-quality SQL
for V Point so they have the same actual failure anchor as the summary. They
refuse more than 200 configured jobs rather than silently truncating that read.
Other sources keep their source-keyed waiting-state query. SQL text, authority,
credential flow and provider behavior are unchanged.

Consequences. The UI/MCP wire contract's existing `user_action_required` reason
exposes the owner's existing session-refresh option during unresolved recovery.
The automatic email flow remains the first path, and this reason does not prove
a person must intervene immediately. A later registered success clears current
waiting state without hiding the failed attempt. A successful but unregistered
terminal alone cannot establish recovery in this read.

Verification. Synthetic SQLite tests exercise actual-time versus nominal-time
ordering, equal and missing/invalid anchors, failed/partial later runs, a newer
failure after yesterday's success, source isolation, summary/cell/account
agreement and the shared job bound. Native collector tests exercise expired
read, challenge, email and successful separate persistence while retaining the
original failed terminal. The
[dated source note](../sources/v-point.md#2026-11-11-scheduled-session-refusal-and-automatic-email-recovery)
records production evidence and the unproven scheduled-success acceptance.

## Amendment 2026-11-19: a status view, one line per configured job

- Status: accepted (merged 2026-11-20 in
  [#1451](https://github.com/risu729/kogane/pull/1451))
- Date: 2026-11-19
- Issue: [#1414](https://github.com/risu729/kogane/issues/1414) ("which sources
  are failing, and is anything stuck?" in one or two calls, each under 8 KB),
  with the owner's recovered rule from #1301 in its comment of 2026-11-19, and
  the owner's reviewed design "proposal v2", Unit B.
- Builds on: [ADR 0081](0081-ui-parity-through-mcp.md) (one reader for the
  page and its MCP read), [ADR 0088](0088-collection-quality-per-account.md)
  (`view` on this tool), and this ADR's
  [V Point amendment](#amendment-v-point-recovery-is-current-state-while-failed-receipts-remain-history-2026-11-11).
- Owner approval: required before merge. It changes the published input
  schema and description of `kogane.collection-quality.read` (a new `view`
  value) and adds a query to its route: decision D3 of proposal v2. No
  catalogue operation, capability, grant, table or migration is added.

### Context

To tell whether collection is stuck, a client read `kogane.schedules.read`
(about 95 KB) for each job's newest receipt and combined it with that job's
occurrences and runs by hand. The collection quality summary carries only the
newest receipt, and the cells, which say which datasets stopped publishing,
are over 200 KB for Vpass. Vpass's finalized statements stopped publishing
for more than two months while every receipt read `completed`, and V Point's
daily `reauthentication_pending` receipt, which its email follow-up run
recovers about 20 seconds later, read as a failure.

### Options considered

1. **A new tool and catalogue operation (`kogane.collection.status`).** First
   drafted for this issue, then rejected in proposal v2's review: a second
   catalogue entry, audit label and listing for an answer composed from this
   tool's own reads.
2. **Relay the Processor's schedule store**, as `kogane.schedules.read` does.
   Rejected: the Processor's snapshot is the large answer this replaces, and
   the receipts and runs are in CORE already.
3. **A `status` view of this tool and its summary route (chosen).**

### Decision

1. **Route and tool.** `GET /api/collection-quality?view=status` (that query
   exactly; any other query on the summary path stays `400 invalid_query`) and
   `kogane.collection-quality.read` with `{ view: "status" }` (no `source`, no
   `offset`; either is `400 invalid_request` with its ref) call
   `readCollectionQuality`, which calls `queryCollectionQualityStatus`
   (`packages/application/src/query/collection-quality-status.ts`). Same
   Access gate, reader grant, `evidence.read` over the whole store, store
   feature and audit label as the summary; the audit record counts the job
   lines.

2. **Reads**, all in CORE, never the Processor:
   - every configured job through the unchanged `SCHEDULE_QUALITY_SQL`;
   - `STATUS_OCCURRENCES_SQL`: the newest 101 receipts of each job
     (`STATUS_OCCURRENCE_WINDOW` 100, plus one that only says more exist),
     through `UNIQUE(schedule_id, nominal_at)`: an `OFFSET 100` on that index
     finds the window's edge and the window is a range of it;
   - `STATUS_RUNS_SQL`: the newest 100 visible fetch runs of each CORE source
     a collecting job names (`STATUS_RUN_WINDOW`), through
     `idx_fetch_runs_source`, with whether each succeeded
     (`successfulFetchRuns`, the predicate the summary's V Point recovery
     reads);
   - the unchanged `CELL_QUALITY_SQL` of each CORE source an enabled
     collecting job names, page by page and mapped by the cell page's own
     `cell()`, so its reasons are the cell page's; more than 2,000 cells (the
     account view's bound) is `413 result_limit_exceeded`, never cut.

   Row bound: at most 200 configured jobs (`COLLECTION_QUALITY_ROW_BOUND`,
   refused past it), so at most 101 receipts per job, 100 runs per source and
   2,000 cells per source are read. Query bound: three queries plus one cell
   page (500 cells) per 500 cells of each source read, at most five pages a
   source before the refusal; the sources are those of
   `COLLECTOR_SOURCE_IDS` (16 CORE sources), so the read runs at most 83
   queries, under D1's 1,000 queries per Worker invocation. Each cell page is
   the query the cell page itself runs for that source and offset.

3. **Answer** (`COLLECTION_STATUS_API_VERSION` 1, wire check
   `validCollectionStatus`): `{ apiVersion, view: "status", asOf, sources }`,
   one line per configured job in id order:
   - `job`, `source` (the job's source in the alarm-job vocabulary; null for
     the Processor tick), `enabled`. Proposal v2 named the line by `source`
     alone; `job` is added because two configured jobs share a source
     (`sbi-vc-trade`) and the Processor tick has none;
   - `lastRun`: the newest receipt's `at` (its actual start), `status`,
     `failureCode` when it has one, and `recovered: { at, by: "fetch_run" }`
     when the rule below recovered it; null when the job has no receipt;
   - `lastSuccessAt`: the newer of the newest completed receipt in the window
     (its finish, else its start) and the newest successful fetch run of the
     job's source in the run window; null when the read holds neither;
   - `failuresSinceSuccess`: the failed receipts (`failed`, `uncertain`,
     `not_dispatched`; a `started` one is skipped) newer than the newest
     receipt that completed or was recovered, read from the newest 101 (the
     edge receipt included, so a running newest receipt does not turn an
     exact count of 100 or fewer into `"100+"`); when none of those is a
     success and the job holds more than 100, `"100+"` (at least 100);
   - `failureCode`: the newest counted failure's code (`unclassified` when it
     stored none), null when nothing is counted;
   - `state`, closed, the first that holds: `disabled` (the job is not
     enabled); `needs-owner` (the newest counted failure's code is one of the
     `user_action_required` codes, an unrecovered V Point
     `reauthentication_pending` or `human_required_session_refresh` reading as
     `human_required_session_refresh` as the summary reads it, or a
     not-publishing dataset carries the cell reason `user_action_required`);
     `failing` (any counted failure); `degraded` (a not-publishing dataset's
     `ageDays` is more than 3); `ok`;
   - `notPublishing`: for an enabled collecting job, each dataset of its
     source that some parser names (a cell of it has a parse job or a
     recorded parse) and that has cells whose newest capture has no published
     parse: `dataset`, `units` (distinct unit keys among those cells),
     `newestParsedCapture` (the newest current capture, or newest capture with
     a published parse, among the dataset's cells; null when none),
     `ageDays` (Asia/Tokyo civil days from it, or, when it is null, from the
     oldest of those unpublished captures, to `asOf`) and `reasons` (those
     cells' stored reasons, without `retention_not_assessed` and the identity
     reasons). No new reason code. A disabled job, a keepalive and the
     Processor tick list none, because nothing of theirs is read; the page
     says so for a disabled job.

4. **Recovered rule** (the owner's, #1414): a failed receipt is recovered when
   a visible successful fetch run (`successfulFetchRuns`: `success` with no
   failure) of the job's CORE source completed strictly after the receipt
   finished (its start when it has no finish) and strictly before the next
   receipt of the job started (or at any later time, for the newest receipt).
   The earliest such run is `recovered.at`. A recovered receipt keeps its code
   in `lastRun`, is not counted, and ends the count as a success does. A
   failed or partial run, or one at or before the failure's finish, recovers
   nothing. Nominal times decide nothing. Only collecting jobs (`collection`,
   `manual`, `email`) are recovered by runs; a keepalive or the Processor tick
   only by its own completed receipt.

   The owner's words are "a successful collection of the same source", and
   the summary's V Point recovery (this ADR's V Point amendment,
   `currentSessionFailure`) already reads exactly `successfulFetchRuns`, so
   the view reads the same predicate and both answers of the tool agree.
   Requiring a published parse as well (the first draft of this amendment)
   was rejected in review: V Point's follow-up run (`runCollection` after the
   email code, `services/collector-vpoint/src/worker.ts`) stores
   `balance-info`, `smfg-point` and `history-page-NNNN`, which register
   within seconds through the queue, but their parses publish on a later
   Processor tick (`observation_sweep` runs before `collection_scan`, every
   5 minutes, `docs/processor.md` §2 and §6), so every day the view
   would read `needs-owner` for V Point until that tick, while the summary
   read nothing waiting: the false alarm the owner asked to remove. Whether
   the run's data publishes is reported apart, as `notPublishing`, and turns
   the job `degraded` past 3 days. Proposal v2's "a run that only
   re-authenticates and publishes nothing does not count" holds without a
   publication check: V Point's re-authentication request
   (`ensureEmailChallenge`, then `VPointReauthenticationPendingError`) stores
   nothing and ends `failed`, and the email handler's own run is a V Point
   Pay run (`v-point-pay`), not a `v-point` one.

5. **Page.** The collection quality page shows the view as a table at its
   top (`収集の状況（実行予定ごと）`), from the same route.

### Consequences

- An assistant answers "which sources are failing, is anything stuck?" with
  one call. The synthetic store with all 17 configured jobs, three weeks of
  receipts each and several not-publishing datasets answers in about 4.6 KB
  including the page-read envelope.
- V Point's daily failure followed by its email follow-up reads `ok` with the
  code under `lastRun`; a run of failures reads `failing` with its count; a
  Vpass-style stop of one dataset under completed receipts reads `degraded`
  once its newest parsed capture is more than 3 days old.
- Open limits:
  - a recovery is seen only within the newest 100 runs of the source; an older
    failure that the run window does not reach is counted as unrecovered;
  - run ids follow registration order, so a run registered far out of its
    completion order may fall outside the run window;
  - `lastSuccessAt` is null when neither window holds a success, which says
    nothing about older history;
  - a successful run recovers a failure whether or not its parses have
    published yet; a parse that never publishes shows only under
    `notPublishing` (and `degraded` after 3 days), not as a failure;
  - a dataset no parser names (no parse job, no recorded parse) is never
    listed; a dataset whose newest capture is published with no observation
    (`published_without_observations`, #450) is published, so it is not listed
    either;
  - a keepalive's failure is on its own line, not on the collecting job's.
- Each request runs one cell read per enabled collecting source (12 in
  `config/alarm-jobs.json`), one page per 500 cells, so the view costs about
  as much as reading each of those sources' cell pages once.

### Verification

Synthetic stores only, no production access:

- `packages/application/test/collection-quality-status.test.ts`: every
  configured job listed in order; `ok`, `failing`, `needs-owner` (MyJCB's
  `human_required`, SBI VC's `manual_agreement_required`, an unrecovered V
  Point session, a unit waiting on the owner), `degraded` and `disabled`;
  failed, uncertain and not-dispatched receipts counted and a running one
  skipped; 100, 101 and 140 failures (`100`, `"100+"`), a success inside
  the window bounding the count, a running newest receipt over 99 or
  100 failures (`99`, `"100+"`), and a completed or recovered edge receipt
  under 100 failures (`100`); the recovered rule (recovered and `ok`; daily
  recoveries; no run; a succeeded run whose parse is still pending, or that
  stored nothing, recovers as the summary's V Point recovery reads it; a
  failed run, a partial run, a run at or before the failure's finish do not;
  a success after the next receipt started; an uncertain receipt anchored at
  its start; the earliest qualifying run);
  `lastSuccessAt` as the newer of the two; datasets listed, aged and reasoned,
  a dataset never published aged from its capture, a disabled job's none;
  every answer passes `validCollectionStatus` and the route's path check; all
  17 configured jobs with history stay under 8 KB including the envelope; the
  store is unchanged.
- `packages/read-model/test/collection-quality-status.test.ts`: the windows'
  rows (101 receipts per job, 100 runs per source with their success flag,
  a short history whole) and their plans on a store with a year of receipts
  and runs and no statistics: receipts by `UNIQUE(schedule_id, nominal_at)`
  for the window and its edge, runs by `idx_fetch_runs_source` and each run's
  visibility by key, no full scan but the request's JSON array, no parse or
  observation table.
- `services/app/test/collection-quality-api.test.ts`: the route at
  `?view=status` (every configured job, the wire check, nothing written) and
  its refusals (`?view=cells`, a repeated or extra parameter, Access, POST, a
  store without the scheduling tables).
- `services/app/test/page-read-reports.test.ts`: the route, `/api/agent/v1/*`
  and `/mcp` give one body for `{ view: "status" }`; `source` or `offset` with
  it is `400 invalid_request`; the audit record counts the job lines.
- `apps/web/test/collection-quality.browser.test.ts`: Chromium at 375 px on the
  production build: the table at the top, its failing, ok and disabled lines,
  a dataset waiting for its parse, one status request, no page-wide
  horizontal scroll, and the accessibility audit.

## Status cell reads (2026-12-21)

### Context

Two status requests returned `catalogue_read_failed` on December 21.
The App's terminal catalogue failures from 14:20 to 15:16 UTC were all
classified as `overloaded`. Each enabled source had to reconstruct the
detailed cell page, including observations, identity mappings and coverage
claims. A second page repeated the same work. The telemetry does not
attribute an individual overload to a specific statement.

### Decision

Read a source's status inputs in one statement, `STATUS_CELLS_SQL`. Keep
the same newest capture ranking and null-safe cell key, the suppression
of older unparsed slots, the unit-only rows, the order and the limit of
2,000 cells. Read one extra to detect overflow. A source above the limit
still refuses with `413 result_limit_exceeded`.

For a cell whose newest capture has a publication, no current capture can
be more recent. The newest capture already contributes its time to
`newestParsedCapture`. Only a cell without a publication needs the current
capture lookup or contributes reasons. Restrict that lookup to those
cells with a dataset, joining their history by the full cell key. Both
container snapshot rankings partition by source, so they can start from
the source's own visible artifacts. All artifacts in that source are
eligible for the ranking, including files without a published parse.

For these unpublished cells the detailed publication and claim joins
have no rows. Their observations, unresolved identities and missing
identity counts are zero, and the claim aggregates are absent. Pass those
same values to `cell` to keep the reasons identical. The status query
does not need to walk those joins. Rows without a dataset still count
towards the limit and have no effect on `notPublishing`. The detailed
cell page and account coverage SQL stay unchanged. The read uses the
existing request-time evidence and makes no writes.

### Verification

The frozen page is the oracle for the inputs consumed by the status view
on the 90-day store and 24 seeded random stores. Plan checks without
statistics cover source lookup, membership through the full cell key and
the absence of product and identity walks. The application checks that
the extra row refuses the source.

On Miniflare D1 with the eight sources of the 90-day store in
`packages/read-model/test/collection-quality.test.ts`, the cell reads
totalled 169,460 rows for the detail pages and 74,365 for the status
inputs. Adding a failed MoneyForward monthly parse and a failed St.George
account snapshot raised the status read to 80,938 rows versus 169,651
for the detail pages. Individual sources can cost more when a capture
is waiting. These are synthetic measurements. After rollout, verify
the status endpoint and the App's aggregate overload count.

## Amendment 2026-12-24: usage checks in the status view

[ADR 0152](0152-usage-checks.md) adds `uncollectedUse` to a job's line: the
usage checks of its sources that do not read unused, on disabled jobs too,
[except those no run ever answered](0152-usage-checks.md#amendment-2026-12-24-utc--a-disabled-job-leaves-out-checks-that-never-ran).
A check that reads `in_use` or `overdue` also makes an enabled job `degraded`,
at the same place in the order: below `failing`, above `ok`.

## Amendment 2026-12-25: the status view answers a paged summary by default

Status: accepted (merged 2026-12-25 in
[#2266](https://github.com/risu729/kogane/pull/2266))

### Context

The status view had one detail, its whole answer, because it was "one short
line per job" of about 4.6 KB. With 24 configured jobs, the MoneyForward link
lines and the usage checks of ADR 0152 it answers about 8,050 bytes in
production, and an MCP client shows 8,192 ([ADR
0123](0123-summary-detail-for-large-reads.md)). The next collector's ten usage
checks alone add about 1 KB while no run could tell, and more
collectors get checks. Past the limit the client cuts the answer, and the jobs
at its end are lost without a word.

### Options considered

1. **Shorten the lines only.** It fits today and fails again with the next
   collectors: nothing holds the size.
2. **Page the present lines.** Two calls for what one call told, and most of
   the bytes repeat that nothing is wrong.
3. **The pair every other collection quality read has: a paged summary by
   default, today's answer as `full` (chosen).** The lines leave out what is at
   its default, so one page still holds every job, and paging keeps the limit
   whatever is added.

### Decision

1. **`detail`.** `summary` (the default) or `full`, on
   `GET /api/collection-quality?view=status` and on
   `kogane.collection-quality.read` with `{ view: "status" }`. `full` is the
   answer of the 2026-11-19 amendment, unchanged and unpaged; the collection
   quality page asks for it. `offset` is the summary's only: with `full` it is
   `400 invalid_request` on the tool and `400 invalid_query` on the route, as on
   the other unpaged full answers. A `source` stays refused.
2. **Summary** (`collectionStatusSummary`, wire check
   `validCollectionStatusSummary`):
   `{ apiVersion, view, detail, asOf, states, sources, coverage }`, derived from
   the full answer alone.
   - `states` counts every configured job by state, on every page, so any page
     answers whether anything is stuck.
   - `sources` holds one line per job in the order `needs-owner`, `failing`,
     `degraded`, `ok`, `disabled`, and by id within a state.
   - A line always has `job`, `state`, `lastRun` and `lastSuccessAt`. The other
     keys of the full line are there only when they hold something: `source`
     when it is not the job's id (null for the Processor tick),
     `failuresSinceSuccess` and `failureCode` when a failure is counted, and
     `notPublishing`, `uncollectedUse`, `providerLinkErrors` and
     `providerLinkUpdates` when not empty; `providerLinksCapturedAt` is kept as
     in `full`, null included. `enabled` is left out: it is every state but
     `disabled`.
   - A usage check whose `checkedAt` is null (`overdue`: no run could ever tell,
     most because none has run) says nothing but its name, so the line names
     those together in `neverConclusive`; `full` has each one's data type and
     issue. The job is `degraded` as before.
   - Only `full` tells a job whose usage checks all read unused from one without
     checks. Neither detail lists a disabled job's datasets, which are not read.
   - `coverage` is `{ lines, limit, offset, truncated, nextOffset }`.
3. **Pages.** Up to 50 lines (`COLLECTION_STATUS_LINE_PAGE`), fewer when the
   next would carry the tool's answer past 8,192 bytes
   (`COLLECTION_QUALITY_SUMMARY_BYTES`), by the same function as the other
   summaries. A line no page can hold is `413 result_limit_exceeded` with
   `retryWith: { detail: "full" }`, never cut.
4. **Paging fields.** `coverage.nextOffset` alone, like the tool's other
   summaries. `next` and `paging` of [ADR 0128](0128-one-paging-contract.md)
   come to all of them together, in its slice S4.
5. **Audit.** The record counts the page's job lines and is truncated while more
   follow.

### Consequences

- A caller that read every job from one answer must follow
  `coverage.nextOffset`, or ask for `full`. The jobs that need somebody come
  first, and `states` says how many there are when they run onto the next page.
- About 25 MoneyForward links in error, or 35 that update, make that job's line
  too long for a page. A page that starts at it is `413`; the lines before and
  after it, and `full`, are still served.
- Each page reads the whole view again, at its own instant. A job that changes
  state between two pages can move across them; `states` and `asOf` of the
  pages then differ.
- A client that read `enabled`, a zero `failuresSinceSuccess` or an empty list
  from the default answer finds no key.

### Verification

- `packages/application/test/collection-quality-status.test.ts`: every page is
  valid and within the bytes; the pages together list everything `full` lists,
  with failures, unpublished datasets and links in error; every usage check of
  the repository unanswered at once stays on one page, under three quarters of
  the limit; a longer answer continues on the next page, urgent jobs first; a
  line too long for a page is refused; the wire check refuses a page that
  contradicts itself.
- `services/app/test/collection-quality-api.test.ts`,
  `page-read-reports.test.ts` and `mcp-answer-size.test.ts`: both details on the
  route, the agent route and `/mcp`, their refusals, the audit record and the
  size.
- `apps/web/test/collection-quality.browser.test.ts`: the page asks for `full`.

## Amendment 2027-01-01: the status view reads every source in one statement

Status: accepted (merged 2027-01-01 in
[#2507](https://github.com/risu729/kogane/pull/2507))

### Context

From 07:02 to 07:43 UTC on 2027-01-01 every status request failed with
`catalogue_read_failed`, class `overloaded`, on both of its attempts. The
request ran `STATUS_CELLS_SQL` once per source, 19 times in a row. Run one at a
time with a pause between them, through the D1 query API, the statements of the
12 largest sources all succeeded: 0.2 to 1.2 s each, 5.9 s in total. D1's own
metrics hold about nine successful statements per failed attempt. So no single
statement fails; the sum does. This fits D1's refusal "Too many resources
consumed within a 10 second window"
([D1 errors](https://developers.cloudflare.com/d1/observability/debug-d1/)).
The refusal's own text is not in the logs, so that is an inference.

A source with 4 cells took 0.2 s, as did every other small one: D1 compiles the
60 KB text on every call, which is over 3 s of the total for 19 sources. The
rest grows with the stored captures. The
[2026-12-21 decision](#status-cell-reads-2026-12-21) made each statement
cheaper and kept one per source.

### Options considered

1. **Retry more, or wait between the sources.** The load stays, and the answer
   takes longer than a client waits.
2. **Keep the answer in a table the Processor maintains.** A read then costs
   nothing, but a scheduled lane has to keep every cell state right. That is
   the way to go if this read grows too heavy again.
3. **One statement for every source (chosen).** It compiles once and returns
   the same cells.

### Decision

- `STATUS_CELLS_SQL` takes a JSON array of source ids and a row limit. Every
  cell key, producer and unit-only row is keyed by its source as well, because
  one producer can serve several sources. The cell page and the account read
  keep their text.
- The text is cheaper with the same result. The policy test of a cell's rule
  looks up two sets built once instead of walking the policy list for each
  capture. An unpublished cell no parser names skips the current lookup, which
  could only answer none. The content hash is read for the newest captures
  only, and the list of cells to look up is no longer materialized.
- The bound stays 2,000 cells per source. The row limit is 2,000 times the
  number of sources plus one, so an answer cut at the limit always holds a
  source above its bound, which is refused.
- The view's small reads (provider links, usage checks) run before this one, so
  they are not refused because of it.

### Consequences

On a synthetic store of 60,000 captures in 12 sources (`bun:sqlite`), the
statements took 1.2 s one per source and 0.7 s as one, with equal rows. On
Miniflare's D1, with 15,840 captures in 12 sources, rows read fell from 3.48
million to 1.02 million and the time from 1.7 s to 0.7 s. The statement still
reads the whole history of its sources, so it grows with the store.

In production the view answered again, but each statement took 4.7 s and read
4.3 million rows, so two at once still met D1's refusal. The next section is
what that led to.

### Verification

The frozen cell page stays the oracle: on the 90-day store and on the 24 random
stores, the statement over every source at once returns the cells of each
source's frozen pages. Two pairs of sources in the random stores share their
datasets, parsers and units, and one test gives two sources the same unit with
no file, so a key that loses its source fails them. The plan check runs it with
two sources. The application test checks that the view issues it once, accepts a
source at its bound and refuses one cell more.

### Snapshot rules for published captures only (2027-01-01)

Status: accepted (merged 2027-01-01 in
[#2511](https://github.com/risu729/kogane/pull/2511)); its SQL is replaced by
the next section, the rule stays

More than half of that cost was one step: for a cell whose newest capture has
no publication, the read looks for an older capture that is still current. It
ran the cell's snapshot rule for every such cell. Cells that were never
published, such as the months of a closed card, are always among them, and
their rule walked the whole stored history to find nothing. The synthetic store
above had no such cell, which is why it did not show this.

Every snapshot rule counts published captures only. So the read first keeps the
captures of those cells that are published (`cq_gap_captures`), and only then
asks the rules about them:

- a cell that was never published reaches no rule;
- the Vpass rule ranks only the card-months that are left. Its text takes the
  card-months as an argument; every other read still passes all of them.

The cells are the same. Two variants of the synthetic store show the effect in
`bun:sqlite`, compiling included. Where some units were never published, the
statement went from 2.0 s to 0.8 s. Where the newest Vpass, MyJCB, MoneyForward
and SBI Securities captures failed after earlier ones were published, it went
from 2.1 s to 1.2 s. Where every newest capture is published it is a little
slower, because the longer text takes 50 ms to compile instead of 30 ms.

Ranking only the sources that are left in the container rules as well was tried
and dropped. SQLite expands a CTE's whole text at every reference, so it took
140 ms to compile and was slower in every variant.

What remains is the walk over every stored capture to find each cell's newest
one and, when a cell with an older publication is left, one ranking of the
published captures of that cell's rule.

In production the gain was small: 4.3 s and 3.4 million rows per statement. One
of three reads at once was still refused.

### Two statements: the newest captures, then the unpublished cells (2027-01-01)

Status: accepted (merged 2027-01-01 in
[#2514](https://github.com/risu729/kogane/pull/2514)); the next section replaces
what the first statement walks and which cells the second is asked about

#### Context

The estimates above came from a synthetic store whose time and rows did not
follow production's. So the stages were timed on production itself, with
aggregate counts only. Finding the newest captures took 1.9 s of the 4.3 s:

| Stage, cumulative                     | Before | After  |
| ------------------------------------- | ------ | ------ |
| the sources' visible artifacts        | 0.42 s | 0.16 s |
| with the parsers that name each       | 0.82 s | 0.34 s |
| grouped by cell and run               | 1.74 s | 0.70 s |
| the newest run of each of 1,124 cells | 1.90 s | 0.86 s |

These probes leave out the current rule and shorten the period expressions, so
the real statement takes somewhat longer. The rest of the 4.3 s was not timed by
stage: it is the facts of the newest captures and the snapshot rules.

#### Options considered

1. **A table of cells kept by triggers or the Processor.** A read would no
   longer grow with the history. It needs a migration, a backfill and a writer
   that is right about visibility, parsers and rules. Still the way to go when
   this read grows too heavy again.
2. **Narrow every rule to the unpublished cells inside the one statement.**
   Tried for #2511: SQLite expands a CTE's whole text at every reference, so it
   cost more to compile than it saved.
3. **Two statements (chosen).** What the first one finds is an argument of the
   second, so nothing is expanded.

#### Decision

- `STATUS_CELLS_SQL` names each cell's newest capture and runs no snapshot rule.
  It reads the artifacts of each visible run, so visibility is decided per run
  and not per artifact; it groups them by cell and run instead of ranking every
  one in a window; and its policy test no longer makes SQLite tell NULL from
  false, which walked the whole policy list for each artifact.
- `STATUS_CURRENT_CAPTURES_SQL` takes the unpublished cells by key and answers
  the current capture of each. It composes the same rules. The container rules
  get only the asked datasets, and the captures of their sources that state no
  dataset, because a container can be one. It is not run when no cell is
  unpublished.
- The detail page and the account read keep their text.

The two statements are not one snapshot. A parse published between them can
give a cell a current capture newer than the one the first statement named; the
view's other reads are separate statements too, and the next request agrees.

#### Consequences

The cells are equal on every store compared. Rows read and time on Miniflare's
D1, 60,000 captures in the first three stores and 20,700 in the last:

| Newest captures                              | One statement  | First          | Second         |
| -------------------------------------------- | -------------- | -------------- | -------------- |
| all published                                | 2.69 M, 0.78 s | 0.79 M, 0.36 s | not run        |
| 19 cells failed, 1 with an older parse       | 2.75 M, 0.87 s | 0.79 M, 0.35 s | 0.15 M, 0.05 s |
| 18 cells failed, 6 with an older parse       | 3.87 M, 1.25 s | 0.79 M, 0.36 s | 0.97 M, 0.31 s |
| every MyJCB ledger and Vpass page for 3 days | 1.21 M, 0.89 s | 0.30 M, 0.28 s | 1.01 M, 0.99 s |

In the last one the two together cost more than the one did: when whole parsers
fail, the rules rank nearly all the history they ranked before. The first
statement still walks every stored capture once, so it grows with the store.

In production a lone read took 6.0 s, and three at once were all refused. The
first statement took 2.2 s to reach the newest captures: the current rule and
the full period expressions, which the probes above left out, cost more than the
rest of the walk.

#### Verification

`collection-quality-status-random.test.ts` compares the two statements with the
detail page on random stores of the shapes the differential test has not:
several files in a cell, several parsers and versions, excluded runs, files with
their own time, unadopted parses, and the rules that read metadata, containers
or unit aliases. Ties, a partly published run and a container stored without its
dataset have their own cases. The application test checks that an older
publication reaches `newestParsedCapture`. The order of a cell's failure codes
can differ from the detail page's; the view only tests which are there.

### Start from the unpublished captures (2027-01-01)

Status: accepted (merged 2027-01-01 in
[#2516](https://github.com/risu729/kogane/pull/2516)); the next section splits
the first statement

#### Context

The view lists the datasets that do not publish. Of a published cell it uses one
fact: when its newest capture was taken, and of those only the newest in each
dataset. Yet the read grouped all 64,219 stored artifacts into 1,846 newest ones
to answer about some 200 unpublished cells. It then asked the snapshot rules
about every one of those with a parser, though only one had ever been published.

#### Options considered

1. **A table of cells kept by triggers or the Processor.** Still possible, and
   still the only form that does not grow. The writer has to be right about
   visibility, parsers and rules, and this read no longer needs it.
2. **Keep the answer for a minute, and share it between requests.** It hides
   simultaneous reads, but a lone one stays as slow and keeps growing.
3. **Start from the artifacts without a publication (chosen).** There are 7,709
   with a dataset, and finding them took 0.25 s.

#### Decision

- `STATUS_CELLS_SQL` returns only cells with a dataset whose newest capture has
  no publication. It finds the artifacts no parser published, or that lack a
  publication by a parser a job or a recorded parse names. Only their slots
  (dataset, unit, period and state) can hold such a cell, so only the captures
  of those slots are grouped.
- Every artifact of the other slots is published by each parser that names it.
  The newest of them, and of the published cells in the grouped slots, is the
  dataset's newest published time. It is returned with each of the dataset's
  cells as `dataset_published_at`.
- `STATUS_CURRENT_CAPTURES_SQL` is asked only about cells with an older
  published capture (`ever_published`). The rules count nothing else.
- Cells without a dataset and units with no file are no longer returned. The
  view only counted them, towards the limit of 2,000 cells for a source, which
  now counts unpublished cells.

The answer of the view does not change, except that a source with more than
2,000 published cells is no longer refused.

#### Consequences

Timed on production with aggregate counts only, before the change was merged:

| Stage, cumulative                   | Before      | After  |
| ----------------------------------- | ----------- | ------ |
| the artifacts to group              | 0.35 s      | 0.51 s |
| grouped by cell and run             | 1.99 s      | 0.96 s |
| the newest artifacts of the cells   | 2.19 s      | 1.38 s |
| cells given to the second statement | not counted | 1      |

The last step of the first statement built an index over every grouped artifact.
It now gets only the runs it needs, which was not timed. A failure
opens the slots of its files, so the gain shrinks with the number of failures.
In `bun:sqlite` with 44,400 artifacts, both statements together took:

| Newest captures                        | Before | After  |
| -------------------------------------- | ------ | ------ |
| all published                          | 0.36 s | 0.10 s |
| one parser failing for three days      | 0.65 s | 0.61 s |
| every source failing on its newest day | 1.14 s | 1.32 s |

The read still grows with the store, because every artifact is checked for
a publication.

After the release a lone read took 5.8 s, and of three at once one answered and
two were refused. D1's own metrics for those: the first statement 2.16 s and
1.13 million rows, the second 0.26 s and 2,900 rows.

#### Verification

The frozen cell page stays the oracle. On every store of the differential and
the random tests, the rows equal the detail page's cells that have a dataset and
no publication, and `dataset_published_at` equals the newest capture of the
dataset's published cells. The application tests check that a unit no parser
named is listed once another unit of its dataset was published, and that a cell
never published is not looked up.

### Ask for the facts of the unpublished cells separately (2027-01-01)

Status: accepted (merged 2027-01-01 in
[#2521](https://github.com/risu729/kogane/pull/2521))

#### Context

The first statement took 2.16 s on production, while a probe of the same walk,
without the facts of the cells it finds, took 1.4 s. The second one reads 2,900
rows in 0.26 s, so nearly all of that is compiling its 65,000 characters. D1
compiles a statement on every call, and SQLite expands a CTE's whole text at
every reference. On an empty store in `bun:sqlite` the first statement took 48
ms and the second 18 ms, and the facts were 29 ms of the 48: they name the cells
several times, and each time the whole walk was compiled again.

#### Options considered

1. **Share one answer between simultaneous requests.** Worker isolates do not
   share memory, so it needs a stored answer with an age, and a lone read stays
   as slow.
2. **Give the cells to a statement of their own (chosen).** It is what the
   current captures already do.

#### Decision

- `STATUS_WAITING_CELLS_SQL` replaces `STATUS_CELLS_SQL`. It returns the
  unpublished cells with the ids of their newest capture's artifacts.
- `STATUS_CELL_FACTS_SQL` takes those cells and answers their parse states,
  failure codes and unit outcome, by the same text as the detail page. It is not
  run when no cell is unpublished.
- The first statement numbers the slots and groups by the number, instead of by
  the six columns of a slot.

The statements are not one snapshot, so a write between the first two can show
in one answer, until the next request:

- A cell published meanwhile is left out, and its capture counts as its
  dataset's newest published one, as in the next answer.
- A cell whose run is excluded meanwhile is left out, although the next answer
  may list its older capture. Excluding a run is a rare operator action.
- A cell whose source has a newer run meanwhile can say `not_in_latest_run`.

The cells are one bound value, which D1 limits to 2 MB: about 10,000 unpublished
cells in all. Production has some 200.

#### Consequences

One more call to D1, which is about as long as the trip to the database. On an
empty store the first statement takes 19 ms and the facts 1 ms. The facts of
2,000 failed cells took 31 ms in `bun:sqlite`.

After the release, D1's metrics gave the first statement 0.90 s on average, from
2.16 s, with the same 1.1 million rows. The facts took 0.07 s and the current
captures 0.17 s. Two lone reads took 5.4 s and 4.1 s, most of it outside these
statements. Three rounds of three reads at once all answered; one of the nine
was refused first and answered on the route's own repeat. So more reads at once
can still be refused, and the time still grows with the store. A maintained
table of cells remains the next step if that returns.

#### Verification

The same oracle as above, on 400 random stores. An application test publishes a
cell between the statements. A plan test checks that the facts are read by key.
