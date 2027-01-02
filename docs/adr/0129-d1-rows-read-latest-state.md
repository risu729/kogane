# ADR 0129: Make the tick's latest-state reads cost what changed, not the history

- Status: accepted 2026-11-23 by the owner (the combined design under
  [Decision](#decision), which replaced this ADR's first draft of
  2026-11-21). `processor-tick` stays disabled until slices 1 and 2 are
  deployed and measured.
- Date: 2026-11-21 (draft), 2026-11-23 (accepted)
- Tracking: [issue 1491](https://github.com/risu729/kogane/issues/1491);
  follow-up of [issue 1464](https://github.com/risu729/kogane/issues/1464) (the
  tick paused for its D1 rows read; the cadence-only fix was dropped, because a
  slower tick only divides a cost that keeps growing)
- Related:
  [read model: rows read by the latest-state reads](../read-model.md#rows-read-by-the-latest-state-reads),
  [projection input](../projection-input.md) (the CORE revision and the fixed
  input), [ADR 0037](0037-reconciliation-purchase-cost.md) (the latched
  retirement proof), [ADR 0023](0023-vpass-collector-card-binding.md) and
  [ADR 0029](0029-data-classification-and-unkeyed-identity.md) (the trusted
  Vpass binding view), [ADR 0072](0072-report-artifact-pages.md) (stored
  reports), [design: mutation policy](../design.md#mutation-policy),
  [infra ledgers](../infra-ledgers.md#reading-the-classification)

## Context

D1 bills rows read. Issue #1491 measured the Processor tick at about 20M rows
per five-minute tick, the whole billing overage of the period, and attributed
it per statement (Cloudflare GraphQL, rows read per day):

| Statement                              | Executions | Rows read | Per execution | Caller                                                 |
| -------------------------------------- | ---------: | --------: | ------------: | ------------------------------------------------------ |
| latest-state reads over `snapshotCtes` |        843 |     3.96B |          4.7M | balance projection capture (3 per capture), report job |
| Vpass binding insert                   |        209 |     1.26B |          6.0M | `identitySweep`, empty-parse batch                     |
| `CURRENT_REWARD_BUCKETS_SQL`           |        286 |     0.74B |          2.6M | reward read projection capture                         |
| `STALE_CARD_PURCHASE_KEYS_SQL`         |        215 |     0.32B |          1.5M | purchase lane, retirement pass                         |
| current card usage page                |        204 |     0.26B |          1.3M | purchase lane, recognition pass                        |
| card settlement debits                 |      5,934 |     0.20B |           34k | settlement sweep                                       |

The six sum to 6.74B a day (the issue gives 5.75B for the whole tick that
day from another query, so only the proportions are used here). Splitting the
first row with the harness's ratio of a positions read to a latest-balances
read (39,791 to 74,943 rows, below) gives 555 latest-balances reads of about
5.6M rows (3.1B) and 288 positions reads of about 3.0M (0.86B), which matches
the issue's report job that "reads about 2.9M rows per tick today only to find
the same report".

Why each costs that much, from the plans without table statistics (as D1
plans them) and from `meta.rows_read` measured on workerd
([read model](../read-model.md#rows-read-by-the-latest-state-reads)):

- **The current-snapshot selections are recomputed from the whole history in
  every read that needs them.** A latest-balances read scans `fetch_artifacts`
  three times (its active chain, `eligible_snapshots`,
  `eligible_artifact_containers`) and walks every terminal fetch-run report
  twice more through an automatic index (MyJCB past months, V Point runs),
  probing each artifact's run, units, parse, publication, claim and warnings.
  A positions read makes three passes, its valuation pairs two, the reward
  bucket read one (V Point runs), the card usage page two, the stale-key read
  two. `tick-query-plan.test.ts` and `docs/read-model.md` said these CTEs read
  each artifact once; they do not, and the plan check, which looks at `SCAN`
  steps only, could not see the rest.
- **The Vpass binding insert is quadratic.** It joins
  `trusted_vpass_card_bindings` by artifact, but its plan starts from every
  binding artifact and searches every Vpass artifact for each; the batch's
  candidates are the innermost loop. It runs whenever the batch holds an empty
  parse of any source.
- **The report job rebuilds its whole input to find the report it already
  stored.** It reads positions, valuations, decimals and prices on every tick
  and only then compares the manifest digest; it has no gate.
- **The revision gates that exist hold on a minority of ticks.** The balance
  and reward projections skip a capture when the CORE revision has not moved
  (the reward one also when the UTC day changed). On 11-19 the balance
  capture ran on about 185 of 288 ticks (its three latest-balances reads are
  555 of the first row's 843 executions), so its gate held on about a third
  of the ticks; the reward bucket read behind the reward gate ran 286 times,
  so that gate held on almost none, for a reason not measured (both counts are
  upper bounds on capturing ticks: a capture that sees the revision move
  retries). The revision moves with every identity run, reward claim, balance
  row and parse, not only with collections; how often it moves per day is not
  measured (open question 5).

What makes an artifact the current snapshot of its container changes only with
the snapshot inputs: parse runs and their status or supersession,
`published_parse_runs`, `publication_events`, coverage claims, snapshot
policies, fetch run seals and annotations, unit outcomes, and code-owned
constants (`ARTIFACT_SNAPSHOT_CONTAINERS`, the parser lists, the policy ids).
These change with collections, a few hundred writes a day, and with deploys.

### Measured baseline

`services/processor/test/tick-rows-read.test.ts` builds two synthetic CORE
stores with the same current state over 30 and 60 capture days (972 and 1,942
artifacts; Vpass with its trusted binding runs, MyJCB, SMBC, St.George, SBI
Shinsei, V Point with reward claims, SBI Securities positions), copies each
into Miniflare D1, and runs each statement through its real caller on a
binding that records `rows_read` per statement:

| Statement                      | Caller               | Rows read per call, 30 days | 60 days | Growth |
| ------------------------------ | -------------------- | --------------------------: | ------: | -----: |
| `listLatestBalances`           | `captureFixedInput`  |                      37,693 |  74,943 |   1.99 |
| `listPositions`                | `runReportJob`       |                      20,041 |  39,791 |   1.99 |
| `POSITION_VALUATIONS_SQL`      | `runReportJob`       |                      12,371 |  24,401 |   1.97 |
| `CURRENT_REWARD_BUCKETS_SQL`   | `captureRewardInput` |                       8,571 |  17,101 |   2.00 |
| `STALE_CARD_PURCHASE_KEYS_SQL` | `cardPurchaseSweep`  |                      17,755 |  32,588 |   1.84 |
| `currentCardUsageSql` page     | `cardPurchaseSweep`  |                      15,010 |  27,702 |   1.85 |
| Vpass binding insert           | `identitySweep`      |                      75,890 | 283,740 |   3.74 |

What each statement returns is the same at both sizes (10 balance candidates,
3 positions, 2 reward buckets), except the card usage page, which returns the
older statement months a longer history still holds as current. Three more
measurements on the same stores, at 60 days:

- the report job's second run over unchanged inputs reads 64,231 rows to find
  its stored report; the CORE revision row it would compare is 1 row;
- the current-snapshot selections alone (container snapshots 24,335, MyJCB past
  months 2,784, V Point runs 18,384) are 45,503 of the 74,943 rows of one
  latest-balances read; the rest is the read's own active chain over every
  artifact;
- the Vpass binding join over all 502 identified Vpass parses reads 2,486,343
  rows in the shipped join order and 19,132 started from the candidate (38 per
  candidate at both sizes), returning the same rows.

## Options considered

### 1. The current snapshot set as data

Every latest-state read composes the selections whole. The options keep the
set somewhere it is computed less often than it is read, and make the readers
start from the set's member artifacts instead of from every artifact.

**1a. A maintained member table, updated as its inputs change.** A CORE table
of (selection, source, parser family, dataset, partition unit, fetch run,
artifact), updated in the same tick as a write to a snapshot input, by
recomputing only the partitions the write touched (a partition's own history,
through `idx_fetch_artifacts_source_dataset_time (source_id=? AND dataset=?)`).

- Correctness: the table must equal `snapshotCtes` at every revision a reader
  sees. A write the updater does not see (a new input table, a code constant, a
  re-parse of an old capture, a restriction) leaves a partition silently
  stale, and nothing in the read shows it.
- Cost: per change, the changed partitions' history; per read, the members and
  their rows.
- Migration: a new table and either triggers on every snapshot input (each
  writer pays the recomputation inside its own transaction) or a change log the
  Processor walks.
- Mutation policy: the rows are replaced as partitions move, so the table is
  mutable by design; it is derived and rebuildable from evidence, never
  evidence, so it fits `operational-mutable` (or a new derived class, open
  question 2), and an append-only guard does not apply.
- Failure modes: drift (above), and an updater that fails half-way.

**1b. A memo keyed by a snapshot-input revision.** A new counter, bumped by
trigger by every write of a snapshot input only (the issue's list above, as a
declared ledger the way `SOURCE_REVISION_LEDGER` is, with a test that the
triggers are exactly the ledger). A memo table holds the member set computed
once per (snapshot revision, `core_epoch`, selection digest), by one
`INSERT ... SELECT` over the existing `snapshotCtes` text. The selection
digest is the SHA-256 of the selection's own SQL text: the code-owned
constants (`ARTIFACT_SNAPSHOT_CONTAINERS`, the parser lists, the policy ids)
are interpolated into that text, so it moves with them. The projections'
build digest cannot stand in for it: `projectionBuildDigest` hashes a list
of release strings (`BALANCE_PROJECTION_RELEASE` and its siblings), none of
which a change of those constants moves. Only the Processor writes the memo,
in its own step of the tick; a reader joins the memo rows of the current key
when they exist and otherwise runs the shipped selection inline, as today.
The app's reads (`services/app/src/observation-api.ts`, the application query
path that MCP tools and the web UI share) run the same readers and so never
write: an MCP read stays a read.

- Correctness: the memo is the shipped selection evaluated at that key, so it
  is the same rows by construction as long as the key covers every input. The
  key is read before and after the read, as the fixed-input capture does, and
  a moved key retries.
- Cost: one selection per key move (45,503 rows at 60 days here; about 3.4M in
  production, 61% of one latest-balances read) instead of one per read (the
  container snapshots alone are computed five times in a tick that runs the
  balance capture and the report job); per read, the members and their rows.
- Migration: the counter row, its triggers, the memo table; old keys pruned.
- Mutation policy: the memo rows are written once per key and pruned when the
  key is superseded, so the table is `operational-mutable` like the scan
  cursors and `processor_lane_ticks`. The counter is a sibling of
  `core_source_revision`. Both go into `REVISION_EXCLUDED_TABLES`
  (`packages/read-model/src/source-revision.ts`): a memo write that moved the
  CORE revision would make every build stale the moment it wrote, the reason
  that list exists. The memo holds ids only (selection code, fetch run,
  artifact), never a dataset label, unit key or other provider text, under
  the rule that stored operational records carry counts and closed codes.
- Visibility: the selection reads `fetch_run_annotations` (a run an operator
  hides) and the run seals. Both must be in the snapshot-input ledger; a memo
  that missed an annotation would keep serving a hidden run as current
  evidence until the next key move, so the trigger ledger test covers the
  visibility inputs by name.
- Failure modes: an input table missing from the ledger (guarded by the
  trigger ledger test and by a test that a write of each input moves the key);
  a write between computing the memo and recording its key (avoided by writing
  the memo rows and their key in one statement, which D1 runs atomically).

**1c. A memo keyed by the existing CORE revision**, as `runReadProjection`
keys its builds (source and visibility revision, `core_epoch`), plus the
selection digest of 1b. No new counter. But that revision moves with identity
runs, reward claims, balance rows and decisions too: the balance capture's
gate held on about a third of the 11-19 ticks. The memo would be recomputed
on about two thirds of the ticks, saving the repeated computations within a
tick (five to one for the container snapshots) but little of the per-tick
cost.

The readers' rewrite is the same for 1a and 1b: start from the member
artifacts, reach parses and observations by key (`idx_parse_runs_artifact`,
the observation `parse_run_id` indexes), and rank only the current rows. Each
rewritten read is proven equal to the shipped text as AGENTS.md requires: the
shipped text frozen as legacy SQL, row-for-row equality on the existing
read-model and processor fixtures, on the scaled stores and on random stores
(the generators of `card-usage-random-store.ts` and
`collection-quality-differential.test.ts`), and plan checks without table
statistics; for 1b, also a test that every write of a ledger table moves the
key and that the memo at a key equals the shipped selection at that key.

### 2. The Vpass binding lookup keyed by artifact

**2a. Rewrite the insert to start from its candidate.** The three joins become
`CROSS JOIN`s, which SQLite never reorders: the candidate list is the only
scan, each candidate reaches its identity run, parse, artifact and binding by
key, and the view is unchanged. The harness measures 38 rows per candidate at
both sizes against 2,486,343 rows for the shipped order; at most 40 candidates
a batch, about 1,500 rows a call. No migration. Proof: the shipped text frozen,
row equality on `vpass-binding-view.test.ts`'s random and scaled stores, and a
plan check that the candidate is the first and only scan.

**2b. A binding table written when the binding run is sealed.** A table keyed
by financial artifact, written at seal. It needs a migration, a write on the
ingest path, a backfill of every existing binding, and a proof that it stays
equal to the view (the view's rules include later facts, such as a second
binding run of the same key, that a seal-time write must also see). It buys
nothing over 2a for this insert.

### 3. The report job skips when its key has not moved

The job stores, in an operational row, the key it last built or reused under,
and on the next tick compares it before reading any position. The key must
cover every input of the report manifest (`INPUT_MANIFEST_VERSION`): the CORE
revision covers parse runs, publication, decimals and (through the visibility
revision) restrictions, but price observations and promoted price claims are
not in `SOURCE_REVISION_LEDGER`, so the key also needs the price inputs (for
example the newest promoted price claim, `price_observation_claims` being
append-only), plus `core_epoch`, the build releases (`reportBuildReleases`),
the caller's options (unit, perimeter, decimal policy release) and the row
bound. The inputs also depend on the clock, which no write moves: the tick
passes its own `now` as the knowledge cutoff, and `SNAPSHOT_PRICE_SQL` admits
a price only when its effective time and its recorded time are at or before
the cutoff, as `recordedAfterCutoff` does for a position's artifact. A price
stored with a later effective time becomes the chosen one when the clock
passes it, with no write. The key therefore also keeps the earliest such
time among the held instruments' stored prices, and the skip holds only while
the clock is before it. The saving depends on how often that key stays put:
with the CORE revision in it, a tick saves only when nothing in the whole
revision ledger moved (on 11-19, about a third of the ticks at the balance
gate; open question 5). With 1b's snapshot revision in place of the CORE
revision for the position inputs, the key moves only with collections, price
promotions and the inputs above. A skipped tick saves the valuation read too
(`POSITION_VALUATIONS_SQL`, 24,401 rows beside the positions read's 39,791
at 60 days), which is not in the issue's table.

### 4. A cost budget in tests

`tick-query-plan.test.ts` checks `SCAN` steps on a one-artifact store, so it
does not reach the Vpass insert and does not see nested searches, automatic
indexes or per-row probes. Options: a production-size fixture (none exists; the
app's opt-in load test builds its own); or the growth ratio between two store
sizes at the same current state, measured with `meta.rows_read` on workerd.

## Decision

Rows read by a scheduled statement are proportional to what changed or to
what it returns, never to the stored history. Concretely:

1. **The current snapshot set is data (option 1b's structure).** A
   _snapshot-input revision_ (a one-row counter beside
   `core_source_revision`) is bumped by triggers on exactly the tables that
   decide currentness: parse runs and their status or supersession,
   `published_parse_runs`, `publication_events`, coverage claims, snapshot
   policies, fetch run seals and annotations, unit outcomes. A declared ledger
   lists them, and tests check that the triggers are exactly the ledger and
   that a write of each table moves the counter. A memo table holds the member
   set (selection code, container key, fetch run, artifact; ids only) for one
   key: (snapshot-input revision, `core_epoch`, selection digest), where the
   digest is the SHA-256 of the selection's own SQL text, so it moves with the
   code-owned constants interpolated into it. Only the Processor writes the
   memo, in its own step of the tick, with the rows and their key in one
   statement. A reader joins the memo rows of the current key when they exist
   and otherwise runs the shipped selection inline, so the app never writes
   and an MCP read stays a read. Both new tables are `operational-mutable` and
   go into `REVISION_EXCLUDED_TABLES`.
2. **The memo is computed by a per-container walk, not by the shipped CTEs.**
   A container registry (source, dataset, unit; append-only, filled by a
   trigger on `fetch_artifacts` insert and backfilled by the migration) lists
   the containers, and for each one a correlated `LIMIT 1` walks its artifacts
   newest first over an index on `fetch_artifacts (source_id, dataset,
   fetched_at_ms DESC, id DESC)`, stopping at the first eligible capture. The
   eligibility checks are the shipped ones, evaluated only for the candidates
   walked. In production one walk over the 37 snapshot containers reads
   thousands of rows; the shipped selection reads about 3.4M (measured
   2026-11-21 through the D1 query API: `current_snapshots` 0.31M,
   `eligible_vpoint_runs` 2.24M, a whole latest-balances read 5.92M). The
   V Point runs and MyJCB past months are walked from their own source's
   artifacts: their parsers accept their own source only (the parser
   registry), which a test pins.
3. **Readers start from the members** and reach parses and observations by
   key, ranking only the current rows. Each rewritten read carries the shipped
   text frozen as legacy SQL and differential tests (the read-model and
   processor fixtures, the scaled stores of `tick-rows-read.test.ts`, random
   stores), as AGENTS.md requires of a rewrite. The memo at a key equals the
   shipped selection at that key on the same stores.
4. **The Vpass binding insert starts from its candidate (option 2a).**
   `CROSS JOIN`s fix the order; the view is unchanged; no migration.
5. **The report job skips when its key has not moved (option 3)**, with the
   full key: the snapshot-input revision for the position inputs, the newest
   promoted price claim, `core_epoch`, the build releases, the caller's options
   and the row bound, and the earliest stored price time after the last cutoff
   among the held instruments (the skip ends when the clock passes it). The
   key is kept in an operational singleton.
6. **The balance capture reads the latest balances once**, not three times:
   the three reads differ only by the measure view, which the job splits in
   code.
7. **History-derived reads are maintained from a high-water mark** (later
   slices): the card purchase and settlement sweeps and the history parsers'
   latest balance per key read what was published since their last run and
   rebuild a container only when something they used was withdrawn. A sweep
   that reaches the end waits for new rows instead of wrapping around.
8. **Guards so it does not come back.**
   - Rule (AGENTS.md, `docs/read-model.md` Cost): a scheduled statement reads
     rows in proportion to what changed or what it returns. History-wide
     scans, rankings over every row, or per-row correlated subqueries over a
     growing table are allowed only in on-demand reads with a stated bound.
   - Growth test: `tick-rows-read.test.ts` (landed in #1510) is the budget.
     Each slice lowers its statements' ceilings to the measured value; the
     target "doubling the history at the same current state adds at most a
     small constant" replaces each `test.todo` as a slice reaches it.
   - Plan lint: the scheduled lanes' statements are recorded on a store that
     reaches every lane, and their plans fail on a `SCAN` of a growing table
     or a correlated subquery that scans one. The `ACCEPTED` list goes away;
     an exception names an issue and an expiry date, and fails after it.
   - Production guard: the Processor sums the lanes' `d1RowsRead` per hour in
     an operational table. Above 300M rows in 24 hours it logs an error
     (Workers Issues reports it) and runs the derived lanes at most once an
     hour until the sum falls back.

Slices, each its own pull request, in this order: (1) guard, report skip, one
capture read, rule text; (2) snapshot-input revision, memo, registry and walk,
readers switched, differential tests, plan lint; then `processor-tick` is
re-enabled and measured for an hour; (3) the Vpass insert and the card sweeps
from the high-water mark; (4) the history parsers' latest balances. Option 1a
(a table updated in place) is not chosen: a missed update is silent and
permanent, where a memo key that misses an input is guarded by the ledger
tests and repaired by the next move of the key. Option 1c (the CORE revision
as key) is not chosen: it moves on about two thirds of the ticks.

## Consequences

- Production paths change slice by slice; the tick is re-enabled after slice
  2 with the guard already deployed.
- New CORE tables: the snapshot-input revision, the memo, the container
  registry, the report key singleton and the hourly cost sums, each
  classified in the schema ledger and pinned in
  `services/processor/test/lanes.test.ts` in its own slice. They are derived
  and rebuildable; none is evidence.
- Every reader rewrite carries frozen legacy SQL and differential tests.
- Limits: the harness's stores are synthetic and small; only growth ratios
  and shares are claimed from it. Production numbers come from the D1 query
  API and Workers Logs, read through the Cloudflare API connector the owner
  set up, aggregate counts only.
- Security and permissions: no slice changes what an MCP client or the
  operator can read, adds an operation, a binding, a secret or an Access
  policy, or changes a confirmation class. The memo is written by the
  Processor only and holds ids only.

## Owner decisions (2026-11-23)

The draft's open questions, as the accepted design answers them:

1. Slice order: as above, with the guard first.
2. The memo is a derived CORE table classified `operational-mutable`.
3. A snapshot-input revision counter beside `core_source_revision`, with its
   own trigger ledger: yes.
4. The report key is the one in decision 5, kept in an operational singleton.
5. Measurement: per-lane `d1RowsRead` from Workers Logs and per-statement rows
   from D1 analytics, read by agents through the owner's Cloudflare API
   connector; the capture-or-skip outcome also becomes a closed count in the
   lane's tick record.
6. No floor: a read made cheaper passes, and its slice lowers the ceiling.
7. The V Point and MyJCB selections start from their own source's artifacts,
   pinned by a parser-registry test.
8. The identity sweep's candidate page stays an accepted open limit, outside
   issue #1491.

## Slice 1 as built (2026-11-23)

- One capture read: `LATEST_BALANCE_CANDIDATES_SQL` returns the summaries
  view's rows flagged `latest_in_group` and `is_summary`;
  `readLatestBalanceCandidates` splits the unfiltered list and both views from
  it with the same 5,000-row bound per set. `tick-rows-read.test.ts` checks on
  both stores that the split equals the reader's three lists.
- Report skip: `report_job_gates` (migration 0107) holds one row per set of
  options and releases rather than a single row, so a caller with other
  options (a test, a later on-demand build) does not evict the tick's gate.
  Until slice 2 adds the snapshot-input revision, the key's revision part is
  the CORE revision row (`source_revision`, `visibility_revision`,
  `core_epoch`); slice 2 swaps it and bumps `REPORT_GATE_VERSION`. Beside
  decision 5's inputs, the gate also requires the cutoff to be at or after the
  stored build's (an earlier cutoff can exclude what the build included), and
  a report cut at its row bound or one whose cutoff dropped a later-recorded
  position is never gated. The gate id also digests the text of every
  statement that decides what the job reads (positions, valuations, the cut
  check, decimals, the cutoff and boundary lookups, the two price queries and
  the gate read), so a deploy that changes one builds again without a
  release bump. A gated run reads 3 rows on either harness store.
- Guard: `processor_read_budget_hours` (migration 0107) sums every metered
  invocation's reported rows read per hour. "At most once an hour" is the
  first scheduled tick of each hour, which also logs the error line once.
  `first()` results carry no metadata, so statements read that way are not in
  the sum (the probe's `missing` count shows how many).
- The report lane's gate outcome is in its log line (`gated`); the lane has no
  tick record (`LANE_TICK_COUNTS` does not list it), so open question 5's
  closed count is left to the slice that gives it one.

## Slice 2 as built (2026-11-23)

- Snapshot-input revision: `core_snapshot_input_revision` (migration 0108)
  with triggers on `SNAPSHOT_INPUT_REVISION_LEDGER`: parse runs,
  `published_parse_runs`, `publication_events`, coverage claims, snapshot
  policies, fetch run seals and annotations. Decision 1's "unit outcomes" are
  not in it: unit reports, like every acquisition table, cannot change after
  their run is sealed (migration 0001), and the selections read sealed runs
  only, so the seal's own bump covers them. Every ledger table is also in the
  CORE ledger, which a test checks.
- Container registry: filled by a trigger on `published_parse_runs`, not on
  `fetch_artifacts` insert, keyed by (source, parser, dataset, unit, MyJCB
  connection). A container with captures but no published parse has no
  current snapshot, and keying by parser keeps a shared dataset name
  (`realised-gains` of SBI and Sony) from being walked for the other parser.
- Walk index: `idx_fetch_artifacts_source_dataset_capture` on (source,
  dataset, the sealed view's capture time, id) is partial on a condition that
  always holds and that only the walks state. Without table statistics a plain
  (source, dataset) index moved the plans of the card usage, card statement
  and reward candidate reads to it; the partial index leaves every other plan
  as it was. The walk orders by the raw time in ms, the shipped selections by
  the view's text of it, which is NULL from year 10000 on; the two orders agree
  only below that, so migration 0108 refuses a capture or terminal report timed
  at or past it (production held none).
- Memo key and reading: the digest is pinned in code
  (`SNAPSHOT_SELECTION_DIGEST`, checked against the walk's text by a test) so
  that the reading statements can name this build's key. A statement that finds
  no key for the current revision fails ("malformed JSON") rather than reading
  an empty set, and the Processor stores the memo again and retries, then falls
  back to the shipped selection inline. A failure to store the memo fails the
  lane instead of falling back, so it is seen. Only the Processor reads the
  memo; the app and MCP keep the inline selection, so they never depend on a
  lane having run.
- Readers: the balance and position reads start from the candidate parses
  (members' parses, the current V Point runs' parses, and every published parse
  of a parser that no snapshot rule governs) and keep the shipped predicates,
  so the candidates are a superset, never the filter. The valuation pairs no
  longer grow with history. The reward bucket read joins the memo's V Point
  run and still ranks every claim (an exception in the plan lint). The history
  parsers' parses are still visited one index probe each, which slice 4
  removes.
- Report gate: stays keyed on the CORE revision, not the snapshot-input one.
  The report also reads exact decimals and is bound by restrictions, which move
  the CORE revision only, so the snapshot revision alone would let a stale
  report pass the gate. With the memo, a build that the gate does not skip
  reads 6,380 and 11,780 rows on the harness stores instead of about 52,500
  and 104,000. `REPORT_GATE_VERSION` is unchanged; the gate id moves anyway,
  since it digests the memo-backed statements' text.
- Plan lint: `tick-query-plan.test.ts` keeps its per-statement entries, now
  either `bounded` (with the reason) or an `exception` naming the issue that
  removes it and an expiry date, after which the test fails. The latest-state
  reads' entry is gone: the tick no longer prepares the inline selection.
- Measured on the harness stores (30 and 60 days, rows read per call):
  balances 6,705 and 12,705 (from 37,703 and 74,953), positions 3,102 and
  5,802 (from 20,041 and 39,791), valuations 79 and 79 (from 12,371 and
  24,401), reward buckets 290 and 530 (from 8,571 and 17,101), the walk 968
  and 1,448 once per revision.

## Slice 3 as built (2026-11-24)

- After slice 2, one hour of ticks (06:35 to 07:35 UTC) read about 2.5M
  rows a tick, 65% of it in the card settlement sweep and the purchase
  recognition pass: both page through their whole input every tick (52
  current statements, about 86k rows of `card_statement_facts`; the current
  card usage rows) because one pass fits in one tick and the cursor wraps.

- Gate, not high-water mark: `processor_sweep_passes` (migration 0109) holds
  one row per sweep. A pass from the first row records the CORE revision
  (source revision, visibility revision, core epoch), the sweep's policy and a
  token; a pass that reaches the end with its work done marks that start
  clean, naming the token, so an overlapping tick's pass is never marked by
  another's end. While the revision and the policy equal the clean ones, a
  tick at cursor 0 reads the gate row and stops. What the sweeps read off the
  CORE dependency ledger is folded in or argued:
  - the policy carries code-owned versions (the matching, debit-account and
    card information reader versions; the recognition writer and the
    matcher's release and options) and a digest of the views each sweep's
    code reads, which `test/sweep-pass.test.ts` checks against the migrated
    schema, so a migration that redefines one of them fails until the pin
    moves;
  - the settlement policy also carries the highest card information reading
    id, since the debit-account lane writes those readings off the ledger;
  - the settlement candidates and debit-account evidence are written only by
    that sweep, the purchase proposals only added (by the sweep, or under
    other digests by the reconciliation sweep) or decided through a decision
    revision, and none is deleted.

  A pass whose own writes moved the revision (purchase events) is followed by
  one more, which writes nothing and closes the gate. A tick reads its cursor
  and the recorded pass in one statement. The purchase cursor leaves a page only
  after its candidates and merges, so a tick cut off before then reads the page
  again. A purchase pass in which a tick left work for later (the candidate
  budget full, more linked events than one merge takes, any failed write, or a
  candidate or merge step that threw, counted as a failure so one failing page
  never holds the cursor) marks nothing clean; a failure that repeats keeps that
  pass reading everything each tick. The settlement sweep's write budget stops
  the cursor on its statement, so a pass that reaches the end has written
  everything. A code change that no version string carries (a statement's text
  written in TypeScript, a domain rule) runs no pass by itself: the pass after
  the next CORE write applies it, or a bump of the sweep's version.

- Decision 7's "proportional to new rows" is not reached: a tick in which the
  revision moved still runs a whole pass. Quiet ticks cost the gate read; the
  first measured hour of production had a moving revision on every tick (the
  parse backlog left by the stop: 1,080 pending parse jobs at 13:05 UTC, about
  150 parses an hour), so the effect shows only once that backlog is done.
  Reading only what changed would need the statement and usage readings keyed
  by what moved, which the sweeps' rankings do not offer; it stays open under
  issue #1491 with slice 4.

- Measured on the harness: a quiet settlement tick prepares two statements (the
  card information mark, then the cursor and the gate together), and a quiet
  purchase tick reads the gate instead of the usage page, checked by
  `services/processor/test/sweep-pass.test.ts`.

- Not changed here: the stale-key read of the retirement pass, which already
  skips while its own revision check holds.

## Decision 4 as built (2026-11-25)

- After slice 3, the Processor's hourly read guard (decision 8) was holding
  the derived lanes to one tick an hour (24-hour sum above 300M since 18:05
  UTC on 2026-11-24), at about 13M rows an hour. About 9.4M of such a tick
  (02:02 UTC on 2026-11-25) was the Vpass binding insert of the identity
  sweep. All rows read were billed, the period's included rows being spent
  (43B since 2026-10-25), so 2026-11-24's 1.0B rows cost about $1.00 and the
  guarded rate about $0.33 a day.
- `VPASS_BINDING_INSERT_SQL` is the shipped text with its three joins as
  `CROSS JOIN`s; the view is unchanged and there is no migration. Its plan's
  only scan is the batch's candidates (checked by `tick-rows-read.test.ts`). On
  the harness, for a batch of every policy-2 identity run (260 and 510), its
  select reads 37 and 38 rows per candidate at 30 and 60 days, against 1,766 and
  3,500 before. The insert adds a constant per candidate on top (the observation
  and pin probes, and per pinned row the provenance and revision triggers), so a
  pinned Vpass candidate costs an estimated twice that (read from the plans, not
  measured), still flat in history. The table's call, which reaches no Vpass
  run, reads 3 rows against 75,890 and 283,740. The frozen text selects the same
  rows on both scaled stores, for every policy-2 identity run whether or not its
  parse is empty or already pinned. Option 2a named
  `vpass-binding-view.test.ts`'s random stores too; they hold only the view's
  own tables, not identity runs or parses, and a `CROSS JOIN` with an `ON`
  clause is an inner join in SQLite, so only the order, not the rows, can
  differ.

## Guard counts the tick first (2026-11-25)

- From 03:00 UTC on 2026-11-25, every 5-minute tick ran the derived lanes and
  read about 9.5M rows, though the guard was over its budget. The identity
  sweep's binding insert left CORE answering every later statement of the
  tick as overloaded, including the guard's own record at the tick's end, so
  the hour never showed a tick and each tick ran as its first.
- A scheduled tick now counts itself in its hour before any lane, even when
  the budget read failed (`claimScheduledTick`,
  `services/processor/src/read-budget.ts`), and the record at the end adds
  only rows. A count that fails is logged at error level
  (`read_budget_claim_failed`); over the budget the tick then runs as
  throttled. The count's answer also keeps two ticks that overlap at the start
  of an hour from both running the derived lanes.
- No migration: the count writes the same `processor_read_budget_hours` row.
  The rows of a tick whose end record fails are still lost from the sum, so
  the guard can release early after such an hour; the hour's throttling does
  not depend on them.
- Once the parse backlog drained (04:25 UTC), the card sweeps still read their
  whole input on every hourly tick (about 1M rows each): the identity sweep,
  throttled to the same tick, wrote 25 and 39 identity runs in the hours from
  04:00 and 05:00 UTC against 4,262 unidentified parse runs, and each moved
  the CORE revision. The gate was right to reopen, since identity decides the
  card accounts (396 of 402 usages were waiting on it). While its latest tick
  record is recent, made progress and took a full page, the identity sweep now
  runs on every tick above the budget, which drains such a backlog in about
  nine hours if every tick takes a page of 40, at about 270k rows a tick; a
  short page, a failure, a page without progress or a lost record ends that.

## One-page sweeps wait for a change too (2026-11-27)

- Once the identity backlog was drained, the Processor read about 6.25M rows
  an hour outside the collection hours, about 520k a 5-minute tick, and
  2026-11-26 read 291M rows on CORE (about $0.29). Of a quiet tick (06:30 to
  07:05 UTC on 2026-11-27), the identity sweep read 197k rows and the reward
  claim promotion 187k with nothing to do: each reads its whole candidate set
  in one statement on every tick (about 110M rows a day between them).
- Both get a row in `processor_sweep_passes` (migration 0110, which rebuilds
  the table to widen its `sweep` CHECK and keeps the card rows) and run as a
  pass of one page: the cursor is always 0, and only a candidate read that
  returned nothing ends the pass clean. A tick that found a candidate leaves
  its pass open, so the next tick reads again, as before the gate. For the
  identity sweep a tick with candidates always processes at least one, so
  `processedRuns === 0` is exactly an empty read; for the promotion it is
  `scanned === 0`.
- What the reads depend on off the CORE ledger is argued in
  `services/processor/src/identity-sweep-lane.ts` and at `rewardClaimsStage`
  (`services/processor/src/reward-claims-job.ts`): fetch reports, units and
  artifacts are written before a run is sealed and only sealed runs are read;
  the trusted Vpass card bindings need both runs sealed. The policies carry a
  digest of each candidate statement's text (and, for the promotion, its bound
  values and release), so the gap slice 3 names for a statement written in
  TypeScript does not apply here, and a digest of the views each module's code
  reads, checked by `test/sweep-pass.test.ts` like the card sweeps' pins.
- Not gated: the private `POST /identity-sweep` route, and
  `rewardPromotionPending`, which reads one candidate for the READ capture.
- Expected: about 110M fewer rows a day, leaving the quiet tick mostly
  `observation_sweep` (about 104k rows) and the collection hours, in which
  new rows move the revision and the card sweeps read everything on every
  tick (about 43M rows an hour from 21:00 to 00:00 UTC on 2026-11-26).

## Verification

- `services/processor/test/tick-rows-read.test.ts` (landed in #1510): each
  slice lowers its statements' ceilings to the measured value.
- Per slice: frozen legacy SQL and differential tests for every rewritten
  read; the ledger tests for the snapshot-input revision; the plan lint.
- After each deploy: the Processor's `invocation_budget.lanes.*.d1RowsRead`
  per tick and the D1 daily rows read, reported in the pull request.

## Coverage for balance candidates (2026-12-21)

### Context

The balance capture read every published coverage claim in financial views in
descending parse order. Once this history passed 5,000 claims every capture
refused. The active READ pointer stopped advancing on December 14 even as new
evidence arrived in CORE. The
[incident measurements](https://github.com/risu729/kogane/issues/1491#issuecomment-7916717210)
show that even all historical balance parses plus the newest attempt per unit
needed fewer claims than the bound.

### Decision

Read every claim of each visible candidate parse, plus every claim of the
newest visible published parse with claims in each candidate's source,
dataset and fetch unit. A failed attempt without a balance can mark an older
candidate stale. The union removes duplicate parse IDs. Preserve descending
parse ID and make the old reverse index walk's tie order explicit, descending
scope key then row ID. This keeps the first claim used for freshness and
the weakest completeness across all of a candidate's claims. Keep the same
5,001-row probe and refuse above 5,000.

A larger budget would only delay another refusal. An index on the claim
scope would lose window claims and other evidence with a different key.
Joining the newest artifacts first would order by capture instead of parse,
which changes the result after replay. CORE 0132 therefore materializes one
entry per visible published artifact and parser with claims. Its covering
index supplies the greatest parse ID by artifact source, dataset and unit,
with absent parts represented by empty strings as before.

### Maintenance and rollback

Apply the additive migration before deploying the Processor. It backfills
from `balance_coverage_scope_inputs`. Transactions that publish or change a
pointer, append a late claim, seal a run or exclude one from financial views
maintain the same set through keyed triggers. Activation and rollback both
change the publication pointer. A replacement without claims removes the
old entry. The lookup is derived and has no input revision of its own.
The underlying evidence and visibility changes still fence capture. No
balance, claim, decision or snapshot is rewritten.

After deployment compare both set differences between the view and
`balance_coverage_scopes`, check that capture no longer refuses for
historical coverage and verify the sealed READ pointer advances. Rolling
back the Worker leaves the lookup current for a subsequent rollout. The
prior reader may refuse again above its global limit and retain the last
sealed snapshot. Corrections to the lookup can be made in a forward
migration by rebuilding it from the view.

### Verification

`balance-coverage.test.ts` compares the rows consumed from the frozen
pre-0132 query on seeded stores and tests backfill, delayed evidence,
publication changes, exclusions, ties and both sides of the budget.
It checks plans for the read and for lookup maintenance without statistics.
`tick-rows-read.test.ts` measures the capture through its real caller with
the same current balances over twice as much history.

## Parser-specific capture lookups (2026-12-21)

### Context

The current card usage page and the stale-key pass share two capture rankings
with Transactions and collection quality. Both rankings used to visit the
whole evidence store. The no-statistics plan either walked all artifacts
or built automatic indexes over the terminal reports. Other named capture
rankings used the same chain. Most of those rows concern a different parser.

### Decision

Start from each requested parser's publication pointers. CORE 0026 checks the
artifact, parser and version when it inserts or advances a pointer. CORE 0017
preserves those fields on the referenced parse. A successful unpublished parse
therefore cannot enter the ranking. CORE 0108's partial covering index already
holds the three columns needed for a parser lookup. The query spells out its
`coalesce` predicate and uses `CROSS JOIN` to look up each artifact and run by
key through the visibility views. Keep the run or independent unit eligibility
test, all partition keys, tie breaks, MyJCB positions and Vpass, GLOBAL PASS
and V Point completeness checks. In particular, a sibling page that never
published still counts toward the expected inventory.

This applies to the two MyJCB rankings, Vpass statements, GLOBAL PASS activity,
SMBC Direct history, MoneyForward monthly transactions and V Point runs. The
generic container rankings still support unknown parsers. The Processor's
memo, revisions, decision rules, digest inputs and schedules stay as before.
A separate table of winners would also require invalidation on evidence
changes, late publications and policy updates. This smaller step uses the
existing index and needs no migration. Reverting the query restores the
earlier read cost.

### Verification and limits

[The 30- and 60-day fixtures](../read-model.md#rows-read-by-the-latest-state-reads)
measure D1 work with Miniflare. At 60 days the stale-key read went from
32,606 to 24,089 rows per call and the current usage page went from 27,702
to 23,137. The ceilings are 26,500 and 25,500, with growth capped at twice
the 30-day store. The same stores returned the same inline balance candidates
as the previous capture query. The selections at 60 days fell from
43,927 to 26,550 rows, and the entire inline read from 73,377 to 55,101.

The no-statistics plan requires two covering searches for each card read
and seven for each collection quality read. The previous whole-artifact
allowance is gone. Compare the inline balance rows with the previous chain
and compare card and quality reads with their independent frozen SQL on
scaled and seeded stores. The number of relevant published captures and
the live recognition key inventory can still grow. This improves one part
of [#1491](https://github.com/risu729/kogane/issues/1491).

## Amendment 2026-12-23: reward claims by slot

- Status: accepted (merged 2026-12-23 in
  [#2157](https://github.com/risu729/kogane/pull/2157))

### Context

The current reward buckets are the newest published claim of each (programme,
holding, bucket) slot, and for V Point the claims of its newest eligible run.
The read walked every claim of every programme to find them, and the Processor
runs it on a schedule. In production on 2026-12-23 UTC there were 8,974 claims
for 6 current buckets. 8,380 of the claims were Mobile Suica's, for one bucket.

### Decision

CORE 0145 adds the index `reward_bucket_claims_v2_slot` on (`program_id`,
`holding_ref`, `bucket_ref`, `promotion_release`, `observed_at`). The read then
collects candidate claims by key, and the unchanged ranking applies every
eligibility rule to them:

- For most programmes it steps from slot to slot on the index and takes the
  newest published claim of each.
- For V Point it starts from the visible artifacts of the chosen run and takes
  the claims of their published parses. Only that run can hold a current bucket.
- For J-POINT it takes every claim, as before. Which one is current depends on
  the newest total and history
  ([ADR 0107](0107-myjcb-point-history-and-document-boundary.md)), and finding
  those walks the J-POINT captures already.

A read filtered to one programme skips the parts of the others. The J-POINT
history columns are NULL for a bucket of another programme without reading the
J-POINT captures. Before, they were read for every bucket, which cost one row
per stored MyJCB artifact.

Options not taken:

- Only the V Point part, without an index. Every other claim is then read twice.
  In a production comparison of the claim reads alone, over all programmes, the
  rows read went from 32,374 to 47,323.
- An index that starts with `promotion_release`. SQLite then answers the
  high-water read of a release (`CLAIMS_HIGH_WATER_SQL`) from it, by reading
  every claim of the release instead of the last row of the table.
- A table of winning claims. Every publication and rollback would have to
  maintain it.

### Consequences

Each new claim writes one more index row. A slot whose newest claims belong to
superseded parses costs one row and one probe per such claim until a published
one is found. J-POINT claims, and the captures its cohort reads walk, still grow
with history, as does the inline choice of the V Point run in on-demand reads
([#1491](https://github.com/risu729/kogane/issues/1491)).

Rolling back the reader needs no migration. The index can stay.

### Verification

`reward-snapshot.test.ts`, `jpoint-history-cohort.test.ts` and
`snapshot-memo.test.ts` compare every column with the frozen previous query on
random, scaled and mixed-programme stores: superseded parses, other releases,
several holdings and buckets, ties, programme filters and offsets. They also
check the plans without statistics. `tick-rows-read.test.ts` measures the
scheduled read in Miniflare D1. On a store whose only claims are V Point's it
costs 60 rows for both 30 and 60 capture days (290 and 530 before). With one
Mobile Suica claim more per day it costs 75 for both, and a read filtered to
Mobile Suica 25. J-POINT claims stay in proportion: one more per day adds 433
rows at 30 days and 853 at 60.

In production on 2026-12-23 UTC, after the deploy, the scheduled form of the
read went from 36,572 rows to 9,403 with the same six buckets. That is a
comparison of the two queries with the newest stored V Point run, not of two
ticks.

## Amendment 2026-12-24: reads that start from the rows that can match

- Status: accepted by the owner on 2026-12-24 at 08:34 UTC. Parts A, B and C are
  built, each in a PR of its own.

### Context

Production on 2026-12-08 to 2026-12-23 UTC read 329M to 644M rows a day on CORE.
That is inside the volume the plan includes, but the 24-hour sum stays near the
guard's 300M, so the derived lanes often run once an hour instead of once a
tick. A tick in the collection hours reads about 4.2M metered rows: the
purchase lane 2.15M, balances 0.79M, reward claims 0.32M, the identity sweep
0.31M, everything else about 0.6M. The gates of slice 3 do not help there,
because parses of unrelated sources arrive all day and move the one CORE
revision.

Most of those rows are visited only to be rejected:

| Read | Rows read in production | What it needs |
| --- | --- | --- |
| Price lane's valuation bound | 225,041 | the rows of pending parse runs |
| Ready query of a parse lane | 35,997 | the lane's pending and running jobs |
| Replaced-job retirement | 61,902 | one copy of the parser list, not one per failed job |
| Reward candidate page | about 312,000 | the balances of the rule parsers |
| Current card usage | about 485,000 | 139 current Vpass card-months out of 5,856 captured ones |
| Latest balances (memo-backed) | about 720,000 | 19 slots of the parsers that restate history, out of 23,899 rows |
| Current positions (memo-backed) | about 190,000 | the parses of the two parsers that write positions, out of about 32,000 |

### Decision

One rule for all of them: the statement starts from the rows that can match, and
the shipped predicate still decides. The new start may only offer too many
rows, never too few.

**A. Four statement texts, no migration.**

- `upperBoundSql` starts from `parse_runs_pending` and probes each pending run's
  rows.
- `READY_JOBS_SQL` names the two statuses its `OR` already requires, so the
  existing index `observation_jobs_lane_ready` answers it.
- `retireReplacedJobsSql` materializes the parser registry. SQLite otherwise
  parsed the bound JSON list again for every failed job.
- `rewardCandidateQuery` starts from the published parses of the parsers its
  rules name. A publication names its parse's own parser (CORE 0026), so the
  list drops only rows no rule can match.

**B. The Vpass statement pages.** A small table lists the (source, card unit,
statement month) slots that have a published statement page, kept by a trigger.
For each slot the read walks the captures from the newest and stops at the first
complete one, keeps every capture tied with it, and hands those to the unchanged
ranking. Current card usage, the stale-key pass, Transactions and collection
quality share this selection. CORE 0160 adds the table, its triggers and a
partial index of the statement pages by month, newest first. How the read uses
them: [Vpass statement slots](../read-model.md#vpass-statement-slots).

**C. Latest balances and positions.** The same for the balance slots of the
parsers that restate history, with a newest-first index, and a table of the
parsers that ever wrote a position. CORE 0161 adds both tables, their triggers
and the index. Only the Processor's memo-backed reads use them; the app and MCP
keep the inline texts. How the reads use them:
[Balance history slots](../read-model.md#balance-history-slots).

Options not taken:

- Raise the guard. The lanes would keep their cadence at an estimated 18 to 21
  billion rows a month, close to the 25 billion the plan includes, and growing.
- One revision per source, so that an unrelated parse does not reopen the card
  gates. A dependency missed once leaves a stale answer. Cheap reads come first.
- Store the current rows and maintain them. Every hidden run, re-parse and
  policy change would have to repair them.

Outside this amendment: the identity sweep's candidate page (a later Vpass
binding can require an old parse again, so a cursor would miss it), the card
settlement facts and the J-POINT cohort. They are measured again after C.

### Consequences

- The reward candidate page still grows with the rule parsers' own history,
  about 15 rows for each published capture with one balance in the D1 test. It
  stays an exception of decision 8. The plan lint no longer sees it, because it
  searches instead of scanning, so `scheduled-read-starts.test.ts` holds its
  expiry date and its row ceiling.
  [Observation lanes](../observation-lanes.md#lanes) records the limit.
- That page sorts all remaining candidates before its `LIMIT`. A new promotion
  release, which makes every published balance of the rule parsers a candidate
  again, pays for that sort on each page until it has caught up.
- The price bound is read with `first()`, which the guard does not count. Its
  rows leave the bill, not the guard's sum.
- An estimate, not a measurement: with A, B and C a tick in the collection hours
  reads about 1.1M to 1.5M rows. A day in which most ticks read everything twice
  could still pass 300M.
- Part A is undone by reverting the texts, and so are parts B and C: their
  tables, triggers and indexes may stay, because nothing else names them.
- After B the card reads still visit every published MyJCB ledger capture, so
  they keep growing with those.
- A published card-month that never gets a complete capture is walked to its end
  on every read, and each page walked costs the pages of its card in its run. In
  production on 2026-12-24 UTC there was none: all 139 published card-months had
  a complete capture. The other 16 of the 155 captured ones have no published
  page, so they are not registered and not walked.
- A balance slot's walk passes every newer row of its account, metric and
  instrument that is another parser's, source's or unit's, or not current. If
  one of two parsers of the same account stopped, its slot would walk
  everything the other one wrote since. A renamed fetch unit does the same,
  because the slot under the old key stays, and several such slots can cost more
  than the read did before C. In production on 2026-12-24 UTC no slot had such a
  row ahead of its newest current one. A slot with no current balance is walked
  to its end.
- Sony's two history parsers rank the balances of one time by capture, so the
  read takes every balance at the newest time of their slots. While a Sony
  account has no new transaction, that is one more row for each capture. The
  [statement replay amendment](0001-domain-axes.md#amendment-2026-12-28-statement-replay-order)
  ranks Vpass and MyJCB bills within the slot's latest payment month. The
  head gives that month and a lower bound on the winning capture time.
  Each bill parser accepts one dataset, so CORE 0108's source and dataset
  index can find captures at or after that bound. Look up their balances
  by published parse. Scanning every balance in the month costs 2,562
  rows on the larger tick fixture, above its 950-row budget. The indexed
  read takes 938 rows on both the 30-day and 60-day fixtures. A late
  replay can move the bound back and add work.
- [Mobile Suica SF](0104-mobile-suica-retained-history.md#amendment-2026-12-29-suica-balance-replay-order)
  uses the slot head's day to seek the newest eligible capture for that day.
  The reward read uses the claim slot's day in the same way. Every other
  history parser's slot offers one row, however many captures repeat it.
- Every insert of a balance or position observation probes its registry once,
  and a balance maintains one more index.

### Verification

`services/processor/test/scheduled-read-starts.test.ts` compares each text of
part A with the frozen text it replaced on 24 random stores: moved publications,
pending and failed parses, hidden runs, claims of two releases, and jobs of
every lane, status, clock, attempt count and plan state. Five deliberately wrong
variants must each be told apart. It checks the plans without statistics and
measures D1 rows read over 30 and 60 days of history that cannot match: every
read stays constant. The reward read is also compared with two older frozen
texts in `reward-claims-query-differential.test.ts`.

`packages/read-model/test/vpass-statement-slots.test.ts` compares part B's
selection, Transactions and collection quality with the frozen text on 24 random
stores: runs hidden after they were registered, captures written out of time
order, pages without a provider time or a unit, two sources with the same units
and months, both key shapes, late and moved publications, and the unit scope.
Ten starts that each lack one predicate must all be told apart. The backfill
must register exactly what the triggers do. `card-usage-differential.test.ts`
and `card-usage-scale.test.ts` make the same comparison for current card usage
and the stale keys. D1 rows read over 60 days fall from 23,137 to 8,626 for a
page of current usage and from 24,089 to 9,578 for the stale keys.

`packages/read-model/test/balance-history-slots.test.ts` compares part C's
latest balances, positions and position cut with the inline texts, which use no
part of it, on 24 random stores: balances without a date or a time, equal times,
two parsers of one account, one parser of two sources, captures with and without
a unit, an artifact container, late and repeated publications, hidden and failed
runs, a history parser that is given a policy, and no policy at all. Eleven
starts that each lack one predicate must all be told apart, and the backfills
must register exactly what the triggers do. D1 rows read over 60 days fall from
12,711 to 861 for the latest balances and from 5,808 to 385 for the positions,
the same as over 30 days, and the first report run falls from 11,780 to 946. An
account whose captures all repeat its newest date reads 318 rows after 30 and
after 60 captures.

In production on 2026-12-24 UTC, before the change, the new valuation bound read
2 rows, the new ready query 3, and the retirement's selection (without its
update) 5,030, each with the answer of the shipped text. A count over the reward
page's new start read 10,209.

### Production after A, B and C (2026-12-24 UTC)

All three parts were live from 12:46 UTC. The busiest hours read 46.3M rows
(12-23 22:00), 50.2M (12-23 23:00) and 50.6M (12-24 00:00) before, and 25.8M
(12-24 22:00) and 25.6M (12-24 23:00) after. An hour in which no collection
runs fell from 2.4M to between 0.8M and 1.1M. Rows per call in the hours from
20:00 to 24:00 UTC, the day before and that day:

| Read | Before | After |
| --- | --- | --- |
| Latest balances | 726,776 | 60,490 |
| Reward candidate page | 314,520 | 13,390 |
| Replaced-job retirement | 64,841 | 5,622 |
| Ready query of a parse lane | 45,331 | 4,002 |
| Stale purchase keys | 1,546,613 | 1,177,590 |

The stale-key read was then the largest one, 41M rows in 35 calls. Its Vpass
part is cheap now (about 31,000 rows). Most of the rest was the row-value
`NOT IN` that compared the 2,251 recognition keys with the revisions holding a
current key: SQLite reads that whole set again for each key without a match. An
equivalent `NOT IN` over the production keys read 758,010 rows, and an anti-join
5,910. The read uses an anti-join since 2026-12-25; the rows it returns are the
same.

The amendment is done when, over 7 days after C, the guard's 24-hour sum stays
below 300M and `d1_read_budget_exceeded` is never logged. Otherwise the next
most expensive lane gets its own proposal.

### The seven days (2026-12-26 to 2027-01-02 UTC)

The condition holds, so the amendment is done. The seven days run from 12-26
05:00 to 01-02 05:00, after the last follow-up was live, because the guard had
logged `d1_read_budget_exceeded` on 12-24 and 12-25 with windows that still held
older reads. In Workers Logs:

- `d1_read_budget_exceeded` was never logged, over 2,305 `invocation_budget`
  lines.
- The largest 24-hour sum of their `d1RowsRead.reported` was 265.4M, for the 24
  hours to 12-27 10:00. By day, from 05:00 to 05:00, the sums were 249.1M,
  188.9M, 116.8M, 121.0M, 129.8M, 133.6M and 107.5M.
- On the last day a tick read about 0.37M rows on average, with the queue
  batches counted in. Before this ADR, on 2026-11-19, it read about 20M.

The guard counts the Processor only. All reads of the CORE database, the App's
and MCP's included, were 128M to 392M rows a UTC day from 12-26 to 01-01.

The five `exception` entries of `tick-query-plan.test.ts` remain: these
statements still read a growing table whole, and the test fails after 2027-03-31
unless each is removed or decided again. On 01-01 D1 analytics counted 36.5M
rows for the identity sweep's candidate page, 9.2M for the stale purchase keys,
3.7M for the statement totals, 2.0M for the operational counts and a few hundred
for the membership claims.

## Amendment 2026-12-29: reward claims after a run exclusion

- Status: proposed.

### Context

An `exclude_from_financial_views` annotation can arrive after the Processor
promotes a balance. It changes the visibility revision while leaving the
publication and the claim intact. In a synthetic example, excluding a
Yodobashi capture of 1,550 points returned Balances to 1,200 points.
The holdings query still chose 1,550. A build could then reuse the old
estimate and advance its watermark to the new visibility revision.

### Options considered

Filtering a slot after choosing its newest published claim loses the
previous visible claim. Scanning all published claims would undo the
[slot lookup](#amendment-2026-12-23-reward-claims-by-slot).

### Decision

Check the run while walking each slot, before `LIMIT 1`. Promotion already
requires a sealed run with a terminal report. Those records are immutable.
The publication identifies the artifact and `financial_fetch_runs` checks
whether its run is still visible. These are key lookups. If no claim
qualifies, the slot contributes no row. For Suica this selects the last
visible day before resolving capture ties. V Point and J-POINT already
select their runs through the visibility views.

### Consequences

Each excluded claim ahead of the winner can require an extra lookup.
Existing evidence, claims, membership and promotion rules stay intact.
`reward-projection-v9` forces the next enabled build to read the claims
again, including on an unchanged CORE revision. Expiry can return 503
until publication, and a cursor for the old release returns 410.

### Verification

`reward-snapshot.test.ts` covers all eight subsets of three excluded or
visible runs over two slots, including a day with only one of the slots.
It checks both bucket queries and the holdings page, and verifies indexed
lookups without statistics. The Processor tests follow Ponta and Yodobashi
from parsing to stored estimates through successive exclusions, and
exercise a Suica slot whose latest day has no visible capture left.

## Amendment 2026-12-29: equal-time reward balances

- Status: proposed.

### Context

Two captures of a balance can have the same timestamp. Suppose one sweep
stages 1,200 points from artifact 801, a second stages 1,550 from artifact
802 and publishes and promotes it, then the first sweep finishes. For
Yodobashi the Balances read chooses snapshot 802 and shows 1,550. The
first sweep's claim has the greater claim ID, so the bucket and its stored
expiry estimate showed 1,200.

### Options considered

Changing the promotion order cannot order concurrent sweeps. Using the
balance ID alone disagrees with snapshot selection when the sweep that
stages its rows last read the lower artifact ID.

### Decision

Keep the newest visible published claim per slot as the starting point.
For a balance, look up other visible published balance claims of the
same programme, holding, bucket, promotion release and instant. Only
smaller claim IDs can qualify. Apply the same order as Balances.

- For a parser and dataset with `snapshot_selection = 1` in
  `dataset_snapshot_policies`, prefer the greater artifact ID. Each of
  the affected parsers for EPOS, Ponta,
  Recruit, WESTER and Yodobashi accepts one fixed artifact key per
  dataset. Its complete container therefore has one artifact.
- Break remaining ties by balance observation ID. V Point Pay notices
  use this order directly when their event times match, even when the
  last observation has the earlier fetch time. A policy that decides
  eligibility alone keeps this event order.

This gives a deterministic result. It cannot establish which amount
the provider actually displayed last.

Pin the lookup to CORE 0145's slot index. Without statistics SQLite
can choose the fact index and visit later balances in unrelated slots.
Suica still uses capture time within a movement day. V Point and J-POINT
keep their separate rules for choosing a run or cohort.

### Consequences

The extra seek visits only ties at the winning instant. The cost grows
with those ties. No claim or evidence is rewritten. The next enabled
build uses `reward-projection-v10` even at an unchanged CORE revision.
Old expiry cursors return 410 and expiry can return 503 until publication.

### Verification

`reward-claim-visibility.test.ts` interleaves two sweeps for Ponta,
Yodobashi and V Point Pay. It varies artifact and observation ID order
independently and covers both an increase and a decrease. It checks the
claim order, the live balance, the filtered and unfiltered buckets and
the stored estimate, then excludes the winner. `reward-snapshot.test.ts`
checks both query plans for the complete slot, instant and row ID bound.

## Amendment 2027-01-01: Transactions starts from its captures

- Status: accepted.

### Context

On 2027-01-01 between 09:20 and 09:30 UTC an MCP client paged through a date
window with `kogane_financial_query`. D1's query metrics show about 3.7M rows
read and 4 s for each run of the page (`transactionsSql`), and the same again
for the count of the rows the window cannot place (`undatedTransactionsSql`),
which runs once per page. At 09:27:50 the App's health route answered 503 and at
09:27:53 a catalogue read failed as `overloaded`; the release that was being
checked was marked failed.

Without table statistics SQLite started from `transaction_observations`: it
walked every stored row, 336,132 of them, superseded parses included, and looked
up each row's parse, artifact and run through the sealed views before a rule
could drop it. Only 189,391 of those rows belong to a published parse.

### Options considered

1. **Count the undated rows once per query, in the cursor.** It halves the cost
   of the later pages and leaves the page itself as it is. The cursor would
   carry a fact about the data that a publication can change.
2. **Push the date window below the ranking.** The witnesses of one identity can
   carry different `as_of` text, so a window could keep a row whose better
   witness lies outside it. The result would change.
3. **Store the current transactions.** ADR 0129's memo does this for the
   scheduled lanes. The app and MCP reads never write, and a memo of this set
   would need its own inputs.
4. **Start from the captures.** Same rows, no migration.

### Decision

Option 4. The rules about a capture move, unchanged, from the row filter into a
materialized list of captures, and a `source` filter moves with them. See
[where Transactions starts](../read-model.md#where-transactions-starts). The
undated count stays a second statement per page over the same set.

### Consequences

Measured once on production D1 with read-only aggregates over the old and the
new join order, with the St.George numbering, the Money Forward rule and the
ranking but without the other families' capture rules: the same 43,517 rows with
the same sum of ids, 4.39M rows read before and 0.95M after. These
compare the two orders and are not what the shipped statements read.

D1's query metrics, which are sampled, after the release of #2512, from a few
calls at 11:22 and 11:29 UTC on 2027-01-01:

| Read | Rows read before | Rows read after | Time before | Time after |
| --- | --- | --- | --- | --- |
| a page over every source | about 3.7M | 0.69M to 0.70M | about 4 s | 1.2 to 1.8 s |
| the count for `sony-bank` | not measured | 0.19M | not measured | 0.25 s |

No sample held the count over every source. It reads the same captures as the
page.

The Transactions page, `kogane_observations_list` and the `activity` intent
share the text, so all of them change together. The cost still grows with the
publications and with the stored rows of the histories whose every capture takes
part in the ranking.

### Verification

`transaction-captures.test.ts` rebuilds the shipped text from the new one and
compares its SHA-256 for the page and the count, runs both on random stores over
every source and several other scopes, and checks the plan without table
statistics. The frozen comparisons of `collection-quality-currentness.test.ts`
and `sony-csv-history.test.ts` run on the rebuilt text.
