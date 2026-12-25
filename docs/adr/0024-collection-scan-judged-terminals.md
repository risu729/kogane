# ADR 0024: The collection scan does not spend registrations on terminals already judged

- Status: accepted (#267); the
  [amendment of 2026-09-26](#amendment-2026-09-26-a-seal-core-refuses-is-a-verdict)
  is accepted (merged 2026-09-27 in #271), and the
  [amendment of 2026-11-06](#amendment-2026-11-06-a-registration-that-throws-spends-none-of-the-five)
  is accepted (owner approved 2026-11-07 13:39 UTC); the
  [amendment of 2026-11-08](#amendment-2026-11-08-a-pending-run-whose-terminal-is-missing-spends-no-continuation)
  is accepted (#1155); the
  [visibility amendment of 2026-11-12](#amendment-2026-11-12-the-backlog-reports-retryable-registrations)
  is accepted (merged 2026-11-12 in
  [#1314](https://github.com/risu729/kogane/pull/1314)); the
  [amendment of 2026-11-19](#amendment-2026-11-19-a-continuation-answered-from-its-row-spends-no-continuation)
  is accepted (merged 2026-11-20 in
  [#1443](https://github.com/risu729/kogane/pull/1443)); the
  [amendment of 2026-12-24](#amendment-2026-12-24-an-oversized-terminal-is-hashed-once-per-object-and-only-up-to-64-mib)
  is accepted (merged 2026-12-24 in
  [#2221](https://github.com/risu729/kogane/pull/2221))
- Date: 2026-09-26
- Amends: [ADR 0010](0010-terminal-registration-budget.md) (how the scan's
  per-tick registration count is spent; the operation budget is unchanged)
- Carried by:
  [processor §2](../processor.md#2-two-ways-in-one-use-case),
  [observation lanes](../observation-lanes.md),
  `services/processor/src/collection/index.ts`,
  `packages/application/src/collection/register-terminal.ts`,
  `packages/storage-d1/src/core/collection-runs.ts`,
  `packages/application/src/collection/seal-refusal.ts` (amendment),
  `services/processor/test/collection-scan-convergence.test.ts`

## Context

The Processor's `collection_scan` lane runs every five minutes. It lists one
R2 page of 25 terminals from its stored cursor and makes at most five
registration attempts per tick. Before this ADR, a `blocked` or `retryable`
answer counted against those five exactly like a registration, and the cursor
advanced only when the whole page had been dealt with.

Since the collectors changed their producer ids, most sources' terminals are
refused: a terminal whose producer has no route is `retryable`
`inactive_ingest_route` ([ADR 0014](0014-collector-producer-ids.md) records
why), and others are blocked (`artifact_lineage_unstated`,
`provider_run_failed`). A block is write-once, and a retryable run is refused
again on every attempt. With more than five such terminals on one page, every
tick spent its five attempts on them and listed the same page again next time.
Production aggregates on the date of this ADR showed `pages_completed` =
`cycles_completed` (4,371), cursor null, `last_seen` 25: the scan had never left
its first page, and only the R2 notification path registered new terminals. The
two counters were equal because every tick counted a page, and a held tick on
the first page, whose cursor is null, also counted a cycle.

The same stall reproduces on synthetic data with the code before this ADR:
30 terminals, the first three blocked and the next three retryable, 40 ticks
leave the cursor null, `pages_completed` and `cycles_completed` both at 40,
and none of the 24 routable runs sealed.

## Options considered

1. **Raise the attempt budget** (say, to 25, the page size). Rejected. It
   only moves the threshold: a page with more refused terminals than the
   budget stalls again, and with the page size as the budget every tick
   re-attempts every refused terminal, which for a retryable run means
   verifying its objects and calling the route check again, every five
   minutes, for nothing. Each such attempt costs operations of the shared
   invocation budget of 500 (ADR 0010), so enough refused terminals on one
   page would exhaust that budget instead and hold the page just the same.
   It also spends the budget `operation_dispatch` shares.
2. **Remember a position inside the page** (an R2 `startAfter` key instead of
   the list cursor). Rejected. It changes the cursor's meaning and the state
   table, and it does not stop the scan re-attempting the refused terminals
   on the next cycle; it only stops it re-attempting them on the same tick.
3. **Skip terminals that already have a row, whatever their state.** Rejected.
   A retryable refusal is about the deployment, not the evidence; a
   configuration fix must be able to take effect, which is why it is not a
   block in the first place.
4. **Answer a terminal CORE has already judged from its row, spend nothing
   on it, and retry a retryable one on a fixed interval.** Chosen.

## Decision

- **What counts as judged.** A listed terminal whose `collection_runs` row
  under the current `registration_contract_version` and the same terminal
  digest is
  - registered (unchanged: `already_registered`),
  - blocked (`blocked_code` set, or an unreadable terminal already recorded
    under the digest of the same bytes), or
  - `retryable`, with its newest `registered` stage recorded less than
    `RETRYABLE_RETRY_INTERVAL_MS` (24 hours) ago,

  is answered from CORE: `registerTerminal` returns the recorded verdict with
  `recorded: true`, attempts nothing and appends nothing. The scan counts it in
  `alreadyJudged` (a subset of its `blocked` and `retryable` counts) and it
  spends none of the tick's five registrations. Answering it costs the terminal
  read, the conditional insert, the row read and one or two stage reads (none
  for a blocked run): 81 operations for a page of 25 judged terminals in the
  test.

- **A terminal with no row is never skipped.** It is attempted, and its first
  verdict spends one of the five.

- **Retry schedule.** A retryable run is attempted again when the walk reaches
  it and its last attempt is 24 hours old or more. An attempt refused again
  appends one `registered` `retryable` row (before this ADR only a change of
  state or code appended one), so the newest row's `recorded_at` is the last
  attempt and the interval is measured from it. A retry spends one of the
  five, like any real attempt. So the scan attempts a retryable run at most once
  a day and at most once per walk, and appends at most one stage row a day
  for it.

- **Blocked runs are never attempted again** under the same registration
  contract version. The block is write-once; a new contract version is a new
  identity, so a new row, and the terminal is judged again then.

- **The queue consumer is unchanged.** It passes no interval, so every
  delivery is a real attempt; the queue's `max_retries` bounds it.

- **The cursor advances past a page that is wholly judged**, even when nothing
  on it registered, because nothing on it spent the budget.

- **Counters count what they say.** `advanceCollectionScan` takes
  `pageFinished`: a tick held by its budget leaves the cursor,
  `pages_completed` and `cycles_completed` as they were, and records only
  `last_scan_at_ms` and its `last_*` counts. A cycle is counted only when a
  finished page ends the walk. No column changes, so no migration:
  `collection_scan_state` stays `operational-mutable`.

- **Bounds kept.** 25 keys per list, at most five continuations and five
  attempts per tick, the invocation's 500 operations (ADR 0010). The log line
  gains one count, `alreadyJudged`; `collection_scan` keeps no
  `processor_lane_ticks` row (ADR 0009), and that is unchanged.

## Consequences

- **Right after deploy.** The first page is the one the scan has been
  listing since the stall began. Its registered terminals (the R2
  notification path registered them) and its blocked ones already have rows
  and are answered from them on the first tick, spending nothing. Its
  retryable terminals (the producer-mismatch runs) have one `registered`
  `retryable` row each, written at their first refusal, because before this
  ADR a repeat refusal appended nothing; every one of them first refused 24
  hours or more before the deploy is due, and is attempted once more, five
  per tick, and refused again, each attempt appending one row that starts its
  interval. With R such due terminals on the page, the page is finished on
  tick ⌊R/5⌋ + 1 at the latest: six ticks (half an hour) for a page of 25.
  One refused within the last day before the deploy is answered from its row
  and waits for a later walk. The scan then moves on to the rest of the
  prefix and attempts the terminals with no row that it finds there, five per
  tick.
- **The R2 notification path is unchanged.** The queue consumer still
  attempts every delivery with no interval, so a new terminal still registers
  as soon as its notification arrives; the scan remains the path that finds a
  terminal whose notification was lost.
- **The producer-mismatch terminals never register.** A terminal is immutable
  and keeps the producer it was written with (ADR 0014), so those runs stay
  `retryable` `inactive_ingest_route` and are attempted about once a day each,
  appending one stage row per attempt. That growth is bounded by the number
  of such terminals per day; stopping it would need the operator to route
  that producer, a contract version change, or a decision to block them,
  none of which this ADR makes.
- **A configuration fix takes up to a day** (plus one walk) to reach a
  retryable run through the scan; a fresh delivery through the queue is still
  attempted at once.
- A page with more than five terminals that have no row still takes more than
  one tick, and the new ones are still registered in listing order; nothing
  about that is changed.
- `pages_completed` and `cycles_completed` read before this deploy counted
  ticks; from this deploy on they count finished pages and walks.
  `last_scan_at_ms` moving while `pages_completed` does not is a page the scan
  keeps listing again ([operations](../operations.md)).

## Verification

`services/processor/test/collection-scan-convergence.test.ts`, on synthetic
terminals (a failed run with no provider bytes for `provider_run_failed`, a
producer without a route for `inactive_ingest_route`):

- a page of 25 with the six refused terminals first finishes in five ticks,
  the cursor advances, the next page registers, and a second walk over the
  judged page appends nothing and moves on in one tick; held ticks count no
  page and no cycle;
- a judged terminal costs three operations (registered or blocked) or five
  (retryable within its interval) and writes nothing; a judged page of 25
  costs 81 inside the registration budget, 85 with the scan's own list and
  state reads and write, measured with the invocation probe's meter;
- a terminal re-persisted with other bytes (a new digest) is attempted, not
  answered from the earlier row;
- rows under another registration contract version do not count as judged:
  every terminal is attempted again, including a retryable one minutes after
  its last refusal;
- new terminals on a judged page register five per tick until done;
- a blocked run is never attempted again; a retryable run is not attempted
  within 24 hours however often it is listed, is attempted once after, and a
  route added by the operator registers it at that attempt;
- the queue path still attempts every delivery and answers a blocked run with
  `recorded: true`.

The existing collection and registration-budget suites pass unchanged.

## Amendment 2026-09-26: a seal CORE refuses is a verdict

- Status: accepted (merged 2026-09-27 in #271)
- Date: 2026-09-26

### Context

`registerTerminal` turns what it knows to be a verdict about a terminal into a
`blocked` or `retryable` row: a `TerminalRegistrationError`, a `ContractError`,
an `IngestError`. A refusal by CORE's own seal trigger was not one of them. When
`fetch_run_seal_requires_complete_inventory` refused the seal
(`RAISE(ABORT, 'run_inventory_incomplete')`, which workerd's D1 in Miniflare
reports as
`D1_ERROR: run_inventory_incomplete: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_TRIGGER)`),
the error was rethrown. The run's structure, catalogue and reports were in CORE,
unsealed; no `registered` stage and no `blocked_code` were written; the scan
counted the terminal in `failed`; and, because its row was neither registered
nor blocked, the next walk attempted it again. The decision above ("a terminal
CORE has already judged is answered from its row") could not apply: nothing was
judged.

The terminal is immutable and the derivation is fixed for a contract
version, so every later attempt is refused in the same way. Production on
2026-09-26 (aggregates only): 14 sbi-vc-trade terminals whose unit declares a
different artifact count than the run holds, and the collector-vpass
terminals the [roadmap](../roadmap.md) lists, hit this on every walk.

### Options considered

1. **Keep rethrowing.** Rejected: each such terminal spends one of the tick's
   five registrations and its operations on every walk, forever, and is
   reported as an infrastructure failure when it is a verdict about the
   evidence.
2. **Record it as `retryable`.** Rejected: `retryable` is for refusals about
   the deployment that a configuration fix can change. Nothing an operator
   does changes this answer for this terminal and this contract version.
3. **Classify every error the seal statement raises.** Rejected. The seal
   batch's other triggers are not verdicts about the terminal:
   `inactive_ingest_route` is configuration (registration already meets it
   earlier, as `retryable`), and `immutable_duplicate_insert` is a race the
   seal's own reconciliation reads back. A D1 or platform error is not a
   verdict at all.
4. **A new `seal_refused` code with the trigger mapped to a sub-code.**
   Rejected: the trigger's RAISE text is already a closed machine code that
   fits `blocked_code`'s CHECK (`[a-z0-9_]{1,64}`), and a second name for it
   would only need its own mapping table.
5. **Link the unsealed fetch run from `collection_runs.fetch_run_id`.** Not
   possible without a migration: the 0039 CHECK ties `fetch_run_id` to
   `registered_at`, and a blocked run is not registered.
6. **Block with the trigger's code, only for a closed list of trigger codes,
   and name the unsealed fetch run on the blocked stage.** Chosen.

### Decision

- **What is classified.** Only an error from the seal call itself
  (`seal` or `sealStagedInventory`), only when it is a trigger refusal
  (`SQLITE_CONSTRAINT_TRIGGER`: exactly the D1 message above, with or
  without its `D1_ERROR: ` prefix, or SQLite's own error with that extended
  code), and only when its code is in
  `SEAL_REFUSAL_CODES`, which today holds `run_inventory_incomplete` alone
  (`packages/application/src/collection/seal-refusal.ts`). Everything else the
  seal raises is rethrown exactly as before.
- **What is recorded.** The run is blocked with the trigger's code as
  `blocked_code`, and one `registered` `blocked` stage is appended with
  `failure_code` = the same code and `evidence_ref` = the id of the fetch
  run the attempt left behind. The block is write-once as every block is, so
  the scan answers the terminal from its row from then on (`alreadyJudged`)
  and never attempts it again under this contract version.
- **What stays in CORE.** The fetch run, its units, ranges, catalogued
  artifacts, reports and (for a staged run) its inventory stay as they are:
  evidence is append-only, and an unsealed run is invisible to every normal
  reader. The blocked stage is the record that names it.
- **A later contract version.** A new version is a new identity (ADR 0022),
  so the terminal gets one fresh attempt under it. That attempt makes its own
  fetch run, because the version is part of the run key
  (`<runId>:<version>`) and derivations of two versions are never mixed; the
  seal is refused again and the new row is blocked naming that run. So each
  contract version leaves at most one unsealed fetch run per run id, and each
  is named by its version's blocked stage. The earlier row is not carried
  over (only a registered row is) and it counts in the cross-version digest
  conflict check like any earlier record: a different manifest under the
  same run id is blocked `terminal_digest_conflict` before any fetch run is
  made for it.
- **Cost.** The path that seals is unchanged: the classification is a
  `try` around the seal and adds no operation (a two-artifact registration
  spends 74 statements, 3 batches and 5 R2 operations before and after).

### Consequences

- **Right after deploy.** Each of these terminals is attempted once more by
  the walk that reaches it. Under the current version its fetch run already
  exists (the run key is idempotent), so the attempt re-verifies its objects
  unless a `pending` stage names that run, skips what CORE holds, is refused
  at the seal and blocks. From then on it
  costs the three operations of a judged terminal per walk.
- **Rows of an earlier version stay as they are.** A version CORE no longer
  registers under is never worked again (ADR 0022), so a `v1` row whose seal
  was refused before this amendment keeps no `registered` verdict, and its
  unsealed `v1` fetch run is named only if a `pending` stage names it.
- **These terminals still never register.** Registering them needs a
  terminal whose counts agree (a new capture) or a contract version whose
  derivation seals them; this amendment decides neither.
- The seal's other trigger codes stay unclassified; one that turns out to be
  a verdict is added to `SEAL_REFUSAL_CODES` by a later amendment.
- **The message shape is Miniflare's.** The D1 message is matched as
  Miniflare's workerd produces it (inside the Worker and through its Node
  proxy alike); production D1's message for a trigger refusal has not been
  observed. A production message of another shape is not classified: the
  seal error is rethrown and the run is attempted on every walk as before
  this amendment, which is a limit, not a guess.

### Verification

- `packages/application/test/seal-refusal.test.ts`: the D1 message (with and
  without the `D1_ERROR:` prefix) and a real SQLite trigger error classify as
  `run_inventory_incomplete`; another trigger code, a CHECK constraint, a
  schema error, a platform limit and a message shape nobody observed (a
  shortened or re-prefixed form) do not.
- `services/processor/test/collection-scan-convergence.test.ts`, on a
  synthetic run whose unit declares two artifacts and holds one: the first
  tick blocks it with the code and one `registered` `blocked` stage naming
  its unsealed fetch run, while the other terminals on the page register;
  later ticks (to two days on) answer it `alreadyJudged` with no new stage
  and no second fetch run; a staged run (51 artifacts) refused by
  `sealStagedInventory` blocks the same way; blocked under `v1`, it gets one
  fresh attempt under `v2` with its own fetch run and blocks again, and a
  different manifest under the same run id is then a digest conflict with no
  new fetch run; a non-trigger D1 error and an unlisted trigger code still
  throw, are counted `failed` and record nothing; a normal registration's
  operation counts are the ones measured before the change.
- `services/processor/test/registration-datasets.test.ts`: through
  Miniflare's D1 (workerd), a collector-vpass-shaped run with the same
  mismatch blocks `run_inventory_incomplete` from the real `D1_ERROR`
  message and is answered `recorded: true` on the next call.

## Amendment 2026-11-06: a registration that throws spends none of the five

- Status: accepted (merged 2026-11-07 in
  [#981](https://github.com/risu729/kogane/pull/981))
- Date: 2026-11-06

### Context

The decision above leaves a registration that throws where it was: the scan
(`collectionScan`) and
[processor §2](../processor.md#2-two-ways-in-one-use-case) counted "a failure"
among the new work that spends one of the tick's five registrations. A
registration that throws records nothing, so it is attempted again on every tick
that lists its page. A page holding five or more terminals that throw on every
attempt, with any terminal listed after the fifth, therefore spent all five on
them on every tick: the budget was exhausted, the cursor stayed, and the next
tick listed the same page again. That is the stall this ADR was written to end,
reached through throws instead of verdicts, and it contradicted
[processor §2](../processor.md#2-two-ways-in-one-use-case) ("one failing run
never stops the page and never pins the cursor", G1-13), which held for one
failing run only. The amendment of 2026-09-26 leaves exactly such terminals
behind as an open limit: a seal refusal in a message shape nobody has observed
is rethrown on every walk, and the production rows that motivated it were more
than five terminals.

On synthetic data with the code before this amendment: 30 two-artifact
terminals, the first five or six refused at the seal by an unlisted trigger
code, register nothing on any tick, and after 20 to 30 ticks the cursor is
still on the first page; with four such terminals the walk completes.

### Options considered

1. **State the stall as a limit and keep the behaviour.** Rejected: one
   unclassified seal refusal per page beyond the fourth would stop the scan,
   the path that finds terminals whose notification was lost, for good.
2. **Record a closed per-terminal failure state** (a stage row or an
   operational table) and answer the terminal from it for an interval, like
   a `retryable` refusal. Rejected for now: a throw is not a verdict about
   the terminal (CORE or R2 may simply have been unavailable), the stage
   history is append-only evidence, and a new table needs a migration and a
   retry policy that nobody has decided. It would also delay the next attempt
   of a transient failure from the next walk to the interval.
3. **Remember a position inside the page.** Rejected for the reasons above
   (option 2 of the decision).
4. **A registration that threw spends none of the five.** Chosen.

### Decision

- In the listing, a registration that threw (counted in `failed`) does not
  count against the tick's `maxRegistrations`, exactly like a terminal
  answered from its row. Nothing else about it changes: nothing is recorded
  but the `failed` count in the lane's log line and tick record, the error
  class is logged once per throw as `collection_scan_registration_failed`
  (the deployed stage's `onFailure`, #1008), and the next walk attempts it again
  (G1-13). Every terminal on the page is still attempted in listing order.
- The continuations before the listing are unchanged (their own bound of
  five). A registration that yields at the operation budget (`pending`,
  `deferred`) still holds the page, as before.
- **What still bounds a tick** is the invocation's 500 operations (ADR 0010)
  and the page size: at most 25 attempts that throw per tick.

### Consequences

- A page with any number of terminals that throw cheaply (an R2 or CORE
  failure on the first statements) is finished in as many ticks as its other
  new work needs, and the cursor moves on.
- A throw late in a registration still costs what the attempt spent: a seal
  refused by an unclassified trigger re-verifies the run each time, and one
  that yielded at the operation budget first stays `pending`, so it is also
  continued (and throws) before the listing on every tick. In the test, six
  such two-artifact runs leave room for two or three registrations per tick,
  and the page of 25 finishes on the ninth tick. **Open limit:** a page whose
  throwing terminals together spend the whole operation budget on every tick
  still holds the cursor. Measured on the same synthetic page, eight
  two-artifact runs refused at the seal finish it (in 22 ticks) and nine hold
  it (nothing registers in 30 ticks); larger runs reach the limit with fewer.
  Only classifying the refusal (a later amendment adding its code to
  `SEAL_REFUSAL_CODES`) or a per-terminal failure state would end that.
- During a CORE or R2 outage a tick may attempt all 25 listed terminals
  instead of five before it ends, each failing; when the outage outlasts the
  page, the cursor moves past those terminals and the next walk, or their
  notifications, register them. That was already the documented behaviour
  for a single failing run.
- No migration, no new column, no new state: `collection_scan_state` stays
  `operational-mutable` and nothing is written for a throw.

### Verification

`services/processor/test/collection-scan-convergence.test.ts` ("a page holding
five or more terminals that always throw still finishes"): 30 synthetic
terminals, the first six refused at the seal by an unlisted trigger code. Before
the change the walk does not complete in 20 ticks (the test fails); after it,
the walk completes, the 24 others seal, the six have no verdict and are
attempted again by the next walk (`failed: 6`) without holding the page, and
once the trigger is dropped they register. The existing collection scan suites
pass unchanged.

## Amendment 2026-11-08: a pending run whose terminal is missing spends no continuation

- Status: accepted (merged 2026-11-08 in
  [#1155](https://github.com/risu729/kogane/pull/1155))
- Date: 2026-11-08

### Context

Before it lists anything, the scan continues up to five staged registrations
(`pending` runs), oldest first by `collection_runs.id`
([processor §3.3](../processor.md#33-operation-budget-and-staged-registration-issue-87)).
A continuation calls `registerTerminal(source, runId)`, which reads the
terminal first. When no object is at the terminal key it answers `missing`
and records nothing. That is right for a key nobody has seen, but a pending
run's terminal was read once already: its digest is on the row. If it is no
longer found, the run stays `pending`, stays the oldest, and is selected
again on the next tick, for good.

Evidence is append-only and a collector writes the terminal last with a
conditional put, so this is not normal operation. It could still happen with
a wrongly keyed terminal, or with a run registered from a listing whose
terminal write then failed. On synthetic data with the code before this
amendment: five pending runs whose terminals were then removed, and a sixth
pending run with its terminal in place, give `continued: 5, missing: 5,
registered: 0` on every tick; the sixth is never continued and waits for the
walk to list its terminal. With fewer than five such runs the others are
still continued, in the slots left. The only signals were the `missing` and
`continued` counts on the lane's log line, the same every tick, and the
health route's `registration.pending` and oldest pending age, which do not
say why.

### Options considered

1. **Keep the behaviour and state it as a limit.** Rejected: five such runs
   would end staged continuation for every other run, which then waits a
   whole walk per step.
2. **Record the disappearance** (a `registered` `retryable` stage with a
   closed code such as `terminal_missing`), so the run leaves the pending
   set. Rejected: CORE judged nothing about the terminal, the stage history
   is append-only evidence, and a `retryable` row would be answered from CORE
   for 24 hours, so a terminal found again would wait for that interval and
   for the walk instead of being continued on the next tick. It is the
   option the amendment of 2026-11-06 rejected for throws, for the same
   reasons.
3. **Rotate the continuation order between ticks.** Rejected: rotating needs
   a position kept between ticks, and `collection_scan_state` has no column
   for one, so it needs a migration; a position derived from the clock
   aliases with the `processor-tick` cadence, which the operator can change;
   and once more than five runs are pending it gives up oldest first, so a
   large healthy run no longer finishes over consecutive ticks.
4. **A continuation whose terminal is missing spends none of the five, with
   a bound on the pending runs read.** Chosen. It is the rule the amendment
   of 2026-11-06 applied to a throw in the listing.

### Decision

- The scan reads up to `DEFAULT_SCAN_CONTINUATION_READS` (25) pending runs,
  oldest first, and continues them in that order until five continuations
  found their terminal, the runs read are exhausted, or the invocation's
  budget is spent. The query is unchanged except for its `LIMIT`.
- A continuation answered `missing` records nothing, as before, and spends
  none of the five. It costs one R2 read of the invocation's 500 operations.
  The run stays `pending` and is tried again on every tick, so it is
  continued from the progress CORE holds on the first tick after its
  terminal is found again; the queue and the walk register it too, as
  before.
- The tick's summary, and so its `collection_scan` log line, gains one count,
  `continuedMissing`: of `continued`, the runs whose terminal was not found.
  It is a subset of `missing`. Nothing else changes: the listing, what spends
  one of the listing's five, the queue consumer, and a continuation that
  throws or yields (it still spends one).
- No migration, no new column, no new state; nothing is written for a
  missing terminal.

### Consequences

- Up to 20 pending runs without a terminal cost 20 R2 reads per tick and
  leave the five continuations to the others.
- **Open limit:** when more than 20 of the 25 oldest pending runs have no
  terminal, fewer than five continuations find one, and a pending run after
  those 25 is not continued at all; the walk still continues it when it
  lists its terminal. `continuedMissing` on every tick is the operator's
  signal; nothing pages.
- **Open limit:** a pending run whose terminal key now holds other bytes (a
  new digest) is not covered. Its continuation inserts a row for the new
  digest, which is blocked `terminal_digest_conflict` and answered from that
  row on later ticks, while the pending row stays pending and spends one of
  the five on every tick (the first tick counts the conflict in `blocked`,
  later ones in `alreadyJudged`). A terminal is written with a conditional
  put and never overwritten, so this needs an object replaced outside the
  collectors. (Since the
  [amendment of 2026-11-19](#amendment-2026-11-19-a-continuation-answered-from-its-row-spends-no-continuation)
  it spends one only on its first tick.)
- **Open limit:** a pending run whose continuation throws on every tick
  (nothing recorded, so it stays the oldest) still spends one of the five,
  as before this amendment, so five such runs still keep staged
  continuation from the others, which wait for the walk; each throw is
  counted in `failed` and logged as `collection_scan_registration_failed`.
  A missing terminal costs exactly one R2 read, which is what makes 20 of
  them a fixed bound; a throw can come after any number of operations, so
  it is left bounded by the five.
- A pending run whose terminal never comes back stays `pending` and is
  counted in the health route's `registration.pending` and oldest pending
  age for as long as it lasts; closing it needs a decision this amendment
  does not make.

### Verification

`services/processor/test/collection-scan-convergence.test.ts`:

- "pending runs whose terminal is missing do not hold the continuations from
  the others": five pending runs whose terminals are removed, then a sixth
  pending run, with the walk past it. Before the change the tick answers
  `continued: 5, missing: 5, registered: 0` (the test fails); after it,
  `continued: 6, continuedMissing: 5, registered: 1`, the only stage rows
  written are the sixth run's, the next tick tries the five again at one R2
  read each (`r2Operations: 5`, no D1 statement), and once the terminals are
  put back the next tick registers all five on their existing fetch runs.
- "pending runs without a terminal beyond the continuations read leave the
  rest to the walk": with three runs read and one continuation, three runs
  without a terminal leave the fourth to the walk, which registers it on the
  next cycle.
- "a pending run whose terminal now holds other bytes still spends a
  continuation" and "a pending run whose continuation throws still spends a
  continuation" pin the two open limits above: with one continuation, the
  conflicting or throwing run takes it on every tick and the run after it is
  not continued; the throwing one registers once its cause is gone. (The
  amendment of 2026-11-19 replaced the first test with the two named there.)

The existing collection scan suites pass unchanged.

## Amendment 2026-11-12: The backlog reports retryable registrations

Status: accepted (merged 2026-11-12 in
[#1314](https://github.com/risu729/kogane/pull/1314)).

### Context

The `unregistered` count included runs whose latest `registered` stage was
`retryable`, while the only reported breakdown was `pending`. The first
PRESTIA run therefore appeared as one unregistered run with no pending work,
despite its recorded `inactive_ingest_route` refusal (#1270).

### Decision

The registration backlog separately counts current-contract runs whose
latest `registered` stage is `retryable`, their stored registration attempts,
the oldest first-seen age, the latest attempt time and a bounded closed-code
breakdown. It continues to count only open, unblocked rows of the current
contract version. The `pending` count and the scan's continuation query still
select only latest-stage `pending` runs; retryable runs retain the full-walk
and retry-interval behavior already specified here.

### Verification

`packages/storage-d1/test/registration-backlog.test.ts` checks pending,
retryable, unstaged, blocked and older-contract rows, latest-stage selection,
codes, attempts and timestamps. The test is synthetic and runs on the real
CORE migrations.

## Amendment 2026-11-19: a continuation answered from its row spends no continuation

- Status: accepted (merged 2026-11-20 in
  [#1443](https://github.com/risu729/kogane/pull/1443))
- Date: 2026-11-19

### Context

The amendment of 2026-11-08 left two pending-run shapes that spend one of the
five continuations on every tick. One is a pending run whose terminal key now
holds other bytes. Its continuation reads a new digest and inserts a row for
it, which is blocked `terminal_digest_conflict`; the pending row of the old
digest stays pending and stays the oldest, so the run is continued first on
every tick. From the second tick on, that continuation is answered from the
blocked row (`alreadyJudged`): the terminal read, the conditional insert and
the row read, nothing written. The listing has spent none of its five on such
an answer since this ADR's decision, but the continuation loop counted every
continuation that found its terminal, so five such runs kept staged
continuation from every other pending run for good, which then waited a whole
walk per step. That is the stall the amendment of 2026-11-08 ended for five
missing terminals, reached through a judged row instead.

On synthetic data with the code before this amendment: five pending runs whose
terminal keys then hold another manifest, and a sixth pending run with the
walk past it, give `continued: 5, registered: 0` on every tick; the sixth is
never continued.

### Options considered

1. **Keep the behaviour, stated as a limit.** Rejected: the limit has the same
   effect as the one the amendment of 2026-11-08 fixed, and its cost does not
   justify it.
2. **Close the old pending row** (a `registered` stage that ends it, such as a
   blocked or retryable state naming the conflict). Rejected here: CORE judged
   the new digest's row, not the old one; the stage history is append-only
   evidence; and closing a pending run is the decision the amendment of
   2026-11-08 left open for a terminal that never comes back. It is not needed
   to stop the stall.
3. **A continuation answered from CORE's row spends none of the five.** Chosen.
   It is the rule the listing already applies to the same answer, with the
   same fixed cost, so the bound the 25 pending runs read sets is unchanged.

### Decision

- In the continuations before the listing, a continuation whose answer was
  read from CORE's row, counted in `alreadyRegistered` or `alreadyJudged`,
  spends none of the five, as a missing terminal does. It is still counted in
  `continued`. A first verdict (`blocked` or `retryable` written by this
  call), a registration, a `pending` yield and a throw still spend one.
- `already_registered` is covered by the same rule: it is what a continuation
  answers for a run the queue registered between the pending read and the
  continuation.
- Nothing else changes: the 25 pending runs read, the listing, the queue
  consumer, the counts on the lane's log line and tick record (no new count;
  `alreadyJudged` already says it), and no migration or new state.

### Consequences

- Five or more pending runs whose terminal keys hold other bytes spend the
  five continuations on their first tick and none after it; the other pending
  runs are continued from the next tick on.
- Each such run costs three operations of the invocation's 500 on every
  tick, and shares the 25 pending runs read with the runs whose terminal is
  missing. Any answer from a row costs at most five, as it does in the
  listing (four for an unreadable terminal already recorded, five for a
  retryable refusal within its interval), so the continuations answered from
  rows cost at most 125 of the 500 per tick, the same bound as a listed page
  of 25 judged terminals; 25 digest conflicts measure 75 (50 D1 statements and
  25 R2 reads). Every registration still starts only while its reserve fits
  the invocation's budget (ADR 0010), so the registrations of the five
  continuations that spend one and of the listing stay within the 500.
  **Open limit:** when more than 20 of the 25 oldest pending runs are
  missing or answered from a row, fewer than five continuations do new work,
  as the amendment of 2026-11-08 states for missing terminals alone.
- **Open limit:** the old pending row is never closed. It stays in the health
  route's `registration.pending` and oldest pending age and is read on every
  tick, as before.
- A pending run whose continuation throws on every tick still spends one, as
  the amendment of 2026-11-08 decided.

### Verification

`services/processor/test/collection-scan-convergence.test.ts`:

- "pending runs whose terminal now holds other bytes spend a continuation on
  their first tick only": five pending runs whose terminal keys then hold
  another manifest, then a sixth pending run, with the walk past it. The first
  tick records the five conflicts (`blocked: 5`) and continues no more; the
  second answers them from their rows (`alreadyJudged: 5`), continues the
  sixth and seals it (`continued: 6, registered: 1`). Before the change the
  second tick answers `continued: 5, registered: 0` (the test fails). A third
  tick costs 10 D1 statements and 5 R2 operations for the five and writes no
  stage row.
- "a continuation answered from its row spends none of a single
  continuation": with one continuation, the run after a conflict is continued
  and seals on the second tick (it failed before the change).
- "a continuation answered already_registered spends none of a single
  continuation": the queue registers a pending run between the pending read
  and its continuation (simulated at the continuation's terminal read); with
  one continuation, the run after it is continued and seals on the same tick
  (`continued: 2, alreadyRegistered: 1, registered: 1`; it failed before the
  change).
- "25 pending runs answered from their rows cost three operations each, and a
  26th is not read": the worst case at the deployed bounds. Five ticks record
  five conflicts each; the sixth answers all 25 from their rows
  (`continued: 25, alreadyJudged: 25`) for 50 D1 statements and 25 R2
  operations, writes no stage row, and does not read the 26th pending run
  (it failed before the change).

The existing collection scan suites pass unchanged.

## Amendment 2026-12-24: an oversized terminal is hashed once per object, and only up to 64 MiB

- Status: accepted (merged 2026-12-24 in
  [#2221](https://github.com/risu729/kogane/pull/2221))
- Decided in: [#1629](https://github.com/risu729/kogane/issues/1629) (the order
  of the steps); the cap and the forms below by an agent

### Context

A terminal over 8 MiB is refused unread, and its block was recorded under the
SHA-256 of its bytes. Computing that read the whole object, on every walk, also
when the block was already recorded, and with no limit: R2 stores objects up to
5 TiB, and the Processor's CPU limit is 300 seconds. One such object could end
the invocation at `collection_scan` on every tick. No collector writes a
terminal that large, and on 2026-12-24 CORE held no block of an unvalidated
terminal at all, so this closes a hole and repairs no data.

### Decision

For a terminal refused as `terminal_too_large`, in this order:

1. **Recorded before.** When the run has a blocked row, under the current
   contract version, whose `persisted` stage names this object by size and etag,
   that row answers. It costs the terminal read and one statement.
2. **R2 has the digest.** When R2 returns `checksums.sha256`, that is recorded.
   R2 checked it against the bytes on upload.
3. **Up to 64 MiB** (`MAX_HASHED_TERMINAL_BYTES`) the body is hashed as it
   streams.
4. **Over 64 MiB** the digest is the SHA-256 of the text
   `r2-metadata-v1:<size>:<etag>`.

The `persisted` `blocked` stage's `evidence_ref` states what the digest is:
`r2-object-v1:<size>:<etag>` for a SHA-256 of the content (2 and 3) and
`r2-metadata-v1:<size>:<etag>` for 4.

**A metadata digest never proves content.** It identifies one stored object, so
that a walk finds its row again. Two objects with the same bytes can have two
metadata digests. The stage tells the two kinds apart, not the 64 hexadecimal
digits in `terminal_digest`. The check for two manifests under one run id does
compare them, and rightly finds them different: an object over the cap is never
the same bytes as a valid terminal.

**The cap.** A tick attempts at most 55 terminals: 25 pending runs, one page of
25 and five import requests. The five registrations of a tick do not bound the
hashing, because an object that finds its row again and a body that fails midway
spend none. So a tick hashes at most 3.5 GiB. Hashing took about 0.8 seconds of
CPU per GiB locally, so that is about 3 of the 300 seconds, with room for a much
slower rate in production, which is not measured. A valid terminal is at most 8
MiB, so nothing is lost by a low cap.

A terminal under 8 MiB that is refused for what it says is now recorded under
the SHA-256 the reader computed, without reading the object a second time.

### Options considered

- **A column for the kind of digest, or a prefix in `terminal_digest`.** The
  prefix breaks the column's CHECK, which only a rebuild of the table can
  change. A column needs a migration and its own immutability trigger for a case
  that has never occurred; the append-only stage already carries the evidence of
  a verdict.
- **The SHA-256 of the first bytes plus the size.** Two objects that differ
  later would share one identity.
- **Looking the etag up before the reader reads a small terminal.** Refused
  terminals under 8 MiB are still read on every walk. A lookup would cost every
  valid terminal a statement to save a bounded read of a rare one.

### Consequences

- The same bytes stored again under another etag are read once more. Up to the
  cap they find their row, which gets a second stage naming the new object; over
  it they are a new row.
- An object replaced between the refusal and the hash is not recorded: the call
  throws and the next attempt judges the object that is there.
- Two deliveries of one object at the same moment can both hash it, and leave
  one row with two equal stages.
- No migration. A later change of the cap does not judge an object again,
  because step 1 accepts either form.

### Verification

`services/processor/test/collection-oversized-terminal.test.ts` counts every
byte pulled from generated bodies: a second walk pulls none; a checksum from R2
is recorded with none, below and above the cap; an object one byte over the cap
is recorded under the metadata digest with none, and one at the cap is hashed;
another etag and an object replaced midway behave as stated.
`packages/collection/worker-test/r2-terminal.test.ts` checks on workerd's R2
that a declared SHA-256 comes back with the object and an undeclared one does
not.
