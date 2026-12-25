# ADR 0085: A collection execution lease proves its holder alive; the Processor frees a lease whose holder went silent

- Status: accepted (merged 2026-11-07 in
  [#1037](https://github.com/risu729/kogane/pull/1037))
- Date: 2026-11-07
- Decided by: the owner, 2026-11-07 06:01 UTC (option C of the proposal in the
  "Fix stuck collection leases" thread)
- Carried by: `packages/collection/src/schedule-lease.ts`
  (`withCollectionLease`, `LEASE_TIMING`), CORE migration
  `0082_collection_lease_heartbeat.sql`,
  `services/processor/src/schedule-store.ts` (`expireStaleLeases`, called by
  the `processor-tick` branch of `ScheduleAlarm` in
  `services/processor/src/schedule-alarm.ts`; see the amendment below),
  `packages/application/src/audit/automatic.ts` (`leaseExpiryWrite`),
  `packages/application/src/operation-path/catalogue.ts`
  (`alarm.lease.expire`),
  `services/processor/src/schedule-alarm.ts` and
  `services/processor/src/operations/dispatch.ts` (the uncertain outcome)
- Amends: [ADR 0039](0039-alarm-schedule-management.md) (a stopped execution's
  lease is released only by the operator),
  [ADR 0063](0063-delegated-ai-operation-path.md) ("until the server can verify
  that an execution stopped")
- Related: [ADR 0064](0064-common-audit-log.md) (audit record),
  [ADR 0048](0048-operation-collector-dispatch.md) (operations-API dispatch
  under the same lease), [schedules](../schedules.md)

## Context

Every collector runs a provider attempt inside `withCollectionLease`: one
conditional UPDATE claims `collection_execution_leases` for the source, and the
same invocation clears it in `finally`. ADR 0039 chose that a lease never
expires: "a process death leaves a lease blocked; only the operator, after
verifying that the previous execution stopped, may release that exact lease".
The reason was that a lease which expires on age alone could let a second
provider login start while the first execution is still alive.

In production that rule stopped two sources for weeks. `vpass` was held from
2026-10-12 21:00 UTC: its occurrence ended `uncertain` with no `finished_at`, so
the Processor alarm awaiting the collector stopped and the collector's
`finally` never ran. `sbi-vc-trade` was held from 2026-10-23 18:15 UTC: its
keepalive finished `collection_failed` 0.25 s after the claim. Every later
occurrence failed `collection_busy`, about 1390 for SBI VC, and nobody was
told. Both were cleared on 2026-11-07 with the owner's go-ahead.
[#1022](https://github.com/risu729/kogane/pull/1022) stops a live call from
leaking its lease on a failed D1 statement. It cannot help an execution that
stopped, because the server has no way to know that it stopped.

## Options considered

- **A. Keep the operator-only rule and show held leases on the attention
  list.** Simple, but a person must notice and press 停止した実行を解除 every
  time, for a fact the server can know.
- **B. Expire a lease on `started_at` age.** Age alone does not prove an
  execution stopped; a slow live one would be overtaken.
- **C. The holder proves it is alive, stops itself well inside a bound, and
  the Processor frees a lease that has gone silent** (chosen).

## Decision

1. **Heartbeat.** `collection_execution_leases` gains `heartbeat_at`
   (additive migration 0082). The claim writes it, and the holder rewrites it
   every 60 s while its action runs, with
   `WHERE source=? AND lease_ref=?`. Both times are taken on D1's clock
   (`strftime('%Y-%m-%dT%H:%M:%fZ','now')`), so the holder's isolate clock does
   not decide when its lease turns stale (item 4 compares the heartbeat with the
   isolate-written `started_at` only to tell an older build's claim apart).
   Every release clears it.

2. **The holder stops itself.** The action receives an `AbortSignal`. It is
   aborted:
   - 13 minutes after the claim (`collection_deadline_exceeded`), below the
     15-minute alarm limit, so a live alarm caller still records the outcome;
   - when a heartbeat finds the lease gone, released by the operator or freed
     by the tick (`collection_lease_lost`);
   - when no heartbeat has been written for 3 minutes (`collection_lease_lost`).
     The holder counts from the moment it sent the last heartbeat that was
     written, and checks every minute, so a heartbeat whose answer never comes
     counts as missing. A new heartbeat is sent every minute even while an
     earlier one is unanswered.

   Once the signal is aborted, both a fulfilled and a rejected action report
   that stop code. An action that settles during the grace period cannot turn
   a stopped collection into a successful occurrence.

   If the aborted action has not settled 30 s later, the call fails with that
   code and `forceStop` (given the code) ends the execution: the SBI VC session
   Durable Object resets itself with `ctx.abort(code)`, which fails its
   in-flight calls with the code as their error message, so its Worker still
   reports the code. A plain Worker call needs no hook: its call fails and its
   invocation ends. St George's collection Durable Object passes no hook: its
   call fails after the grace period while its container request runs on.
   **The heartbeat keeps running until the action itself settles**, so a lease
   is freed only once its execution went silent: a call that failed by force
   but whose action is still alive keeps its lease alive too. Once the action
   settled, nothing more is aborted or forced, so a heartbeat answered after the
   release stops nothing.

3. **Uncertain, never replayed.** Both codes mean the provider may already have
   been contacted. The alarm records the occurrence `uncertain` with that code,
   and an operations-API execution ends `uncertain` with it, exactly like a lost
   dispatch answer. Nothing replays it. St George is the exception: its
   coordinator turns every error of a collection into a failed run and keeps the
   stop as that run's reason (`deadline-exceeded`, `collection-interrupted`), so
   its occurrence ends `failed` with `st_george_deadline_exceeded` or
   `st_george_collection_interrupted`. The next scheduled run tries again
   (amended 2026-11-08: such a run no longer blocks the source; only a refused,
   challenged or unrecognised login does, see the
   [St George README](../../services/collector-st-george/README.md#configuration-and-operations)).

4. **The Processor frees a silent lease.** On every `processor-tick` (every
   5 minutes), next to the abandon sweep, `expireStaleLeases` frees each held
   lease whose `heartbeat_at` is older than 10 minutes. A lease claimed by a
   build without heartbeats (before migration 0082, or after a rollback) is
   freed when its `started_at` is older than 60 minutes: it has no heartbeat,
   or one older than its claim, left behind by an older build's release. For a
   claim by a build with heartbeats, a skew between the claiming isolate's clock
   (`started_at`) and D1's can only move its lease to this longer rule. An older
   build's claim under a leftover heartbeat is judged by the shorter rule only
   if its isolate clock lags D1 by more than the time between that heartbeat
   and the claim, which is at least the time until a person released the
   lease. The release names the exact reference it
   read and re-checks staleness in the same statement, so a heartbeat or an
   operator release that lands in between wins.

5. **Each release is recorded.** In the same batch, right after the UPDATE, an
   `applied` audit record: path `alarm`, principal `alarm:processor-tick` (kind
   `automatic`), operation `alarm.lease.expire`, risk class R2 (freeing a lease
   lets the next execution contact the provider), target
   `collection-lease:<source>`, scope the source, diff
   `{"kind":"release","released":true}`. It is written only when the UPDATE
   changed the row (`changes()=1`) and left the source unlocked. Like the
   operator's release it carries no lease reference and no time. The operation
   is a third Processor-only entry of `OPERATION_CATALOGUE`, beside ADR 0064's
   `alarm.occurrence.claim` and `lane.tick`: on the `alarm` path only, never a
   tool, and labelled on the audit page. No other audit vocabulary and no table
   changes.

6. **Collectors still claim only a free lease** (`lease_ref IS NULL`), and the
   operations API's lease check is unchanged: a silent lease blocks for at most
   one tick after it turns stale.

7. **The operator's release stays** as it is (R3, UI only; since the
   [amendment of 2026-12-24](#amendment-2026-12-24-the-operator-cannot-release-a-lease-whose-heartbeat-is-fresh)
   it is refused while the heartbeat is fresh); it now also clears
   `heartbeat_at`, and a live holder whose lease was released aborts within one
   heartbeat. Over MCP it stays refused as R3 (`operation_not_delegable`, ADR
   0084): the lease frees itself, so nothing is added to the MCP path.

The timing leaves margin: a live holder that cannot write stops itself after
3 minutes and its call fails by 3 minutes 30 seconds, at least 6 minutes 30
seconds before its lease can be called stale, and a live holder's call returns
within 13 minutes and 30 seconds while D1 answers its release (an action that
settles inside the grace period still waits for its release, at most three
attempts). Its lease stays held for as long as its action
runs and its heartbeat is written.

## Consequences

- A stopped execution no longer blocks its source until a person notices: the
  source is free again within 10 to 15 minutes, and the release is recorded.
- A collection that legitimately needs more than 13 minutes fails
  `collection_deadline_exceeded` (uncertain). The alarm path could never run
  longer than 15 minutes anyway.
- Only `vpass` checks the signal between provider steps today (once per card)
  and only the SBI VC keepalive passes it to its provider request; other
  collectors rely on the 30-second force stop and on the heartbeat following
  the action's real lifetime. Passing the signal further is follow-up work, not
  a safety gap: their leases stay held while their actions live and their
  heartbeats are written (the next limit is the exception).
- **Open limit: a holder that ignores its stop and cannot write.** When a
  holder's heartbeats fail for 10 minutes while the Processor still reaches D1,
  the lease is freed. The SBI VC object has reset itself by then; a plain Worker
  is assumed to have ended with its call; but an action that ignores the abort
  in an object without `forceStop` (St George) can still be running. Resolved
  for St George and V Point by the
  [second amendment of 2026-12-24](#amendment-2026-12-24-a-container-belongs-to-one-run).
- **Open limit: container collectors** (GlobalPass, SBI Shinsei, St George).
  Whether a container keeps contacting the provider after the Worker that
  drives it died is not verified; if it does, the Worker's heartbeat stops with
  the Worker and the lease is freed while the container may still run. Their
  container servers' own time limits are to be checked in a follow-up.
  Checked and resolved by the same amendment.
- The token-gated HTTP routes of SBI VC and St George get the same deadline,
  since it lives in `withCollectionLease`.
- Deployment: the migration is applied before any Worker uploads, as for every
  CORE migration; an older collector writes no heartbeat, and its lease is
  judged by the 60-minute rule.

## Verification

- `packages/collection/test/schedule-lease.test.ts`: the heartbeat on D1's clock
  while the action runs and its end with the action; the deadline abort and its
  code, including the finite matrix of fulfilled and rejected actions before a
  stop and after either stop code; an action that ignores the abort is stopped
  by force and keeps its lease
  and heartbeat until it settles; a lost lease and a failing heartbeat abort
  with `collection_lease_lost` before the deadline, also when a heartbeat's
  answer never comes; `forceStop` receives the code; a heartbeat answered after
  the release stops nothing; the failed-statement cases of #1022.
- `services/processor/test/lease-expiry.test.ts` (Miniflare D1, every CORE
  migration): a silent lease and a legacy old lease are freed and recorded; a
  live and a young legacy lease are kept; freeing starts and replays nothing; a
  heartbeat that lands between the read and the release wins with no record; an
  operator release in between records nothing although the source is unlocked,
  so `changes()` in the record's statement is the release's own; a claim by an
  older build under a heartbeat left behind is judged by its age; a live
  holder's heartbeat is written and cleared on real D1.
- `services/collector-st-george/test/worker-policy.test.ts`: a stop fails with
  its own reason and does not block the next run.
- That a Durable Object reset by `ctx.abort(code)` fails its in-flight call
  with `code` as the error message, and leaves the lease held with its
  heartbeat stopped, was checked on workerd during review with a throwaway
  test; no test in the repository pins it.
- `services/collector-sbi-vc-trade/worker-test/lease-stop.test.ts`: a keepalive
  stopped at its deadline rejects with `collection_deadline_exceeded`, records
  no failure in the session's health and frees its lease.
- `services/processor/test/schedule-alarm-review.test.ts` and
  `test/collector-dispatch.test.ts`: both codes end `uncertain` and are not
  dispatched again.

## Amendment: only the `processor-tick` alarm frees a lease (2026-11-07)

Status: accepted (merged 2026-11-08 in
[#1083](https://github.com/risu729/kogane/pull/1083)).

As merged, `expireStaleLeases` ran inside `bootstrapSchedules`, which the
release workflow's `POST /internal/schedules/bootstrap` also calls. A deployment
therefore freed stale leases too, and recorded each release with principal
`alarm:processor-tick` on the `alarm` path although no alarm acted: the audit
record named the wrong principal. The sweep now runs only in the
`processor-tick` branch of `ScheduleAlarm`, after the Pipeline tick and before
the reservation repair (as it ran inside that repair before, so a failing
reconcile still cannot keep a silent lease held). The deployment's bootstrap
frees no lease; the next tick, at most 5 minutes later, does. Open limit:
while the `processor-tick` job is disabled, or its Pipeline tick throws before
the sweep, no lease is freed (between the merge of this ADR and this amendment a
deployment's bootstrap still would have); the operator's release remains.
Nothing else in this ADR changes.

Verification: `services/processor/test/schedule-bootstrap-identity.test.ts`
(the deployment's bootstrap leaves a silent lease held and writes no
`alarm.lease.expire` record) and
`services/processor/test/schedule-alarm-audit.test.ts` (the `processor-tick`
alarm frees it and records `alarm:processor-tick`).

## Amendment 2026-12-24: the operator cannot release a lease whose heartbeat is fresh

- Status: accepted (merged 2026-12-24 in
  [#2178](https://github.com/risu729/kogane/pull/2178))
- Decided by: an agent, on the owner's request of 2026-12-24 to verify the
  cases of [#1977](https://github.com/risu729/kogane/issues/1977) and fix what
  is found

**What was wrong.** Item 7 let the operator release any lease after confirming
that its execution stopped, and relied on that person being right. If the
execution still ran, the release freed the source at once, while the execution
only noticed at its next heartbeat, up to a minute later. A run that started in
between logged in to the provider next to it. The search below finds that order
in six steps: run A claims, the operator releases, run B claims.

**Decision.**

1. The release's own `UPDATE` now also requires that the lease's heartbeat is
   at least 5 minutes old (`LEASE_RELEASE_SILENT_MINUTES`), on D1's clock. A
   holder that cannot write its heartbeat stops itself after 3 minutes, notices
   that at most 1 minute later, and its call ends 30 seconds after that.
   Otherwise the answer is `409 lease_active` and nothing changes. A recent
   heartbeat says that the execution may still run, not that it does: one that
   crashed a minute ago is refused too. The operator's release thus only
   shortens the wait for the tick from 10–15 minutes to 5.
2. Any recent heartbeat counts, also one older than `started_at`. That time is
   the holder's own clock; with it 0.5 seconds ahead of D1's, a live claim looks
   like an older build's (item 4) until its next heartbeat. An older build's
   claim under a heartbeat somebody left behind therefore waits until that
   heartbeat is 5 minutes old; without one it stays releasable at once.
3. A claim whose answer takes 3 minutes or longer starts nothing: it clears its
   own reference and fails, as a claim whose answer was lost
   (`collection_failed`; St George's coordinator says
   `st_george_container_failed` for both). Its lease could have been freed and
   claimed by another run before the answer came, by the operator after 5
   minutes or by the tick after 10.

**How it was checked.** `tests/lease-interleavings.test.ts` runs the shipped
`withCollectionLease`, `expireStaleLeases` and `releaseCollectionLease` on
SQLite with the real migrations under a virtual clock, and tries every order of
their D1 answers, timers, crashes, the tick and the operator's release for two
runs of one source. A write can answer, lose its answer, fail and land later or
never, and a claim's answer can come much later. In every order, at most one run
contacts the provider, and neither a run, the tick nor the operator clears a
lease it did not set out to free. The previous release statement, the
`started_at` comparison of point 2, the missing check of point 3 and a holder
that stops later than the tick frees its lease are each reported by the same
search.

This was chosen over a TLA+ or Lean model because a model is a second
description that has to be kept equal to the TypeScript and the SQL by hand,
while the search runs the code that ships and fails when that code breaks a
property. The state space is small enough to visit completely.

**What the search does not cover.**

- An action that outlives its stop. The search takes an aborted action to end
  within its grace period. Two objects without `forceStop` ensure that only
  since the
  [next amendment](#amendment-2026-12-24-a-container-belongs-to-one-run): St
  George's and V Point's collection alarm. The search does not look into the
  containers; that amendment has its own search for them.
- More than two runs, or more than two faults in one order: two for a plain
  Worker, one for the two kinds of Durable Object (two were searched once by
  hand) and one with the operator.
- The shipped heartbeat interval with faults: they are searched with a
  heartbeat every 2 minutes and a deadline of 5. Virtual time stops only at
  timers and at the two silence limits, so an answer never comes at a moment in
  between, and timers due at the same moment run in one order. That a run ends
  4.5 minutes after its last heartbeat rests on the shipped constants, which a
  test adds up, and not on the search. (A search with answers 10 seconds before
  each minute, the shipped interval and one fault was run once by hand and found
  nothing.)
- A failing row insert or a failing read of the tick: neither changes a lease.
- SQLite stands in for D1, which also runs its writes one after another.

## Amendment 2026-12-24: a container belongs to one run

- Status: accepted (merged 2026-12-24 in
  [#2179](https://github.com/risu729/kogane/pull/2179))
- Decided by: an agent, on the same request as the amendment above

**What was wrong.** The lease keeps two Workers apart, but three collectors
contact the provider from a browser in a container. A local container started
through the same library showed that it outlives its caller: when the caller
goes away the container is not told, and Node as PID 1 ignores the `SIGTERM`
that the library sends to an idle container unless the program handles it. From
that and the code:

- GLOBAL PASS runs shared one container by name without saying whose it was. The
  late cleanup of an interrupted run could destroy the next run's container, and
  a run that found a browser still collecting for an earlier one failed.
- SBI Shinsei gave every run its own container, so after a crash the earlier
  run's browser could still be logged in while the next run logged in.
- No collector with a container passed on the lease's stop signal. A stopped
  run's browser went on until it finished; in St George's object the lease was
  then no longer proof of who contacts the bank.
- The GLOBAL PASS and St George servers did not handle `SIGTERM`, so a container
  nobody ended stayed up, and St George has only one instance.
- V Point's collection after an e-mail code runs in its session object's alarm,
  which outlives the lease's call, and its requests ignored the signal.

**Decision.**

1. A source whose containers could overlap names one container and records in
   its Durable Object which run it belongs to (`ContainerRunOwner` in
   `packages/collection/src/container-run.ts`; GLOBAL PASS and SBI Shinsei). A
   run destroys whatever is still running before it starts its own container. It
   ends only its own. A request that names another run gets `409`, and a start
   older than the latest one is refused (`container_run_superseded`), by the
   time each run took after claiming the lease. Starts and destroys run one at a
   time; ending or replacing a run whose container is still starting kills it
   first, and a destroy that takes longer than a minute resets the object.
2. A run whose signal is aborted ends its container at once (`endOnAbort`; all
   three) and sends it no login request after that. V Point aborts its request
   under way and asks for no e-mail code.
3. All three container servers exit on `SIGTERM` once they have answered the
   request under way. The library sends it to an idle container; a rollout of a
   new image and host maintenance send it too, up to 15 minutes before the kill
   ([Cloudflare: rollouts](https://developers.cloudflare.com/containers/configuration/rollouts/)),
   so an image rollout does not cut off a collection. (It did in production: see
   the
   [amendment below](#amendment-2026-12-24-a-rollout-waits-for-a-running-collection).
   The new Worker code of the same deployment still resets a Durable Object that
   runs for minutes after it.) SBI Shinsei's server used to exit at once.
4. St George keeps one container per run. If its object stops, the container
   ends the browser after 230 seconds by itself, before the operator (5 minutes)
   or the tick (10) can free the lease.

**How it was checked.** `tests/container-run-interleavings.test.ts` runs
`ContainerRunOwner` and `endOnAbort` with two runs, where the second starts at
any moment after the first was stopped, died or ended, and tries every order in
which their calls arrive and the container's starts and destroys finish. No run
destroys, uses or is refused because of the other's container, and none is left
running. What the collectors did before breaks all of these in the same search.
An earlier version of the helper that let a start and a destroy overlap also
failed it, which is why they run one at a time. Starts and destroys that hang,
and a restart of the object, are unit tests, not part of the search. The helper
was also run once with the real library and a local container: replacing,
refusing and ending runs, and the idle stop.

**Remaining limits.** After a crash, an SBI Shinsei or GLOBAL PASS browser can
go on until its own limits or the next run, whichever comes first; the next run
ends it before logging in. V Point's request for an e-mail code itself does not
take the signal. Two isolates' clocks decide which of two starts is later; runs
of one source are separated by the lease, so they would have to differ by more
than the time between two runs.

## Amendment 2026-12-24: one source with two containers

- Status: accepted (merged 2026-12-25 in
  [#2355](https://github.com/risu729/kogane/pull/2355))
- Decided by: the owner, 2026-12-24 14:38 UTC, with the design in
  [ADR 0043](0043-cf-container-deployment.md#amendment-2026-12-24-move-each-collector-to-a-durable-object-managed-application)

While a collector moves to a Durable Object-managed container, two containers
can log in to one source. The lease keeps two runs apart, but not a browser that
an interrupted run left in the other container.

1. A run first makes the container it does not use **stand aside**
   (`ContainerRunOwner.standAside`): it destroys what runs there and records its
   own start time, so a delayed start of an older run is refused there too. If
   that fails, the run fails before it starts its own container, so before any
   login. This holds in both directions, so also when a switch is reverted.
2. The managed container (`packages/collection/src/managed-container.ts`) has a
   stored alarm, set before each start, that destroys a container still running
   at its hard limit (15 minutes). The platform's inactivity
   timeout is set as well, but it is lost when the Durable Object restarts.
3. St.George, which gives each run its own container, gets one fixed name and
   `ContainerRunOwner` when it moves, because a run cannot stop a container it
   cannot name.

## Amendment 2026-12-24: a reservation repair cannot stop a running collection

- Status: accepted (merged 2026-12-24 in
  [#2181](https://github.com/risu729/kogane/pull/2181))
- Decided by: an agent, on the same request as the two amendments above

**What was wrong.** The lease decides which run may contact the provider. What
starts the runs is the job's alarm and, for a request made by hand, the
processor tick. Searching those two the same way found:

1. Every five minutes the tick asks each job's `ScheduleAlarm` object to repair
   its reservation (`reconcile`), also while that object awaits a collection.
   The repair ran in `blockConcurrencyWhile`, and when its callback throws or
   takes 30 seconds the platform resets the object
   ([Cloudflare: Durable Object state](https://developers.cloudflare.com/durable-objects/api/state/#blockconcurrencywhile)).
   So one failed D1 read in the repair ended the running alarm. In a local
   workerd the collector's call ended with it. The occurrence then became
   `uncertain` after an hour and that day's collection was not tried again.
2. When the tick closed a manual request as `uncertain` at the moment its result
   was recorded, the execution kept the result and the request was marked
   `failed`. A start is closed after an hour and a tick ends long before that,
   so this is not known to have happened.

No order searched starts an occurrence or a request twice.

**Decision.**

1. `ScheduleAlarm` keeps its own queue (`inTurn`) for the repair and for the
   alarm's planning. An error, or 30 seconds without an end, reaches the caller
   and resets nothing: the tick repairs again five minutes later, and the alarm
   tries again after a minute. A read answered after the 30 seconds sets no
   reservation and starts no claim. A claim already sent can still land; it is
   then treated like any start that stopped before its collector call. The queue
   only keeps a reservation from being set from an old row; at most one start
   per occurrence comes from the compare-and-set statements, which hold without
   it.
2. A request fails only together with its execution, in the same batch.

**How it was checked.** `tests/schedule-alarm-interleavings.test.ts` runs the
shipped `ScheduleAlarm` over two daily occurrences, and from an occurrence that
is due for its one retry, with the tick's repair and abandonment and with an
alarm delivered twice. `tests/operation-dispatch-interleavings.test.ts` runs the
shipped `dispatchOperations` with two overlapping ticks and one request. Both
use the real migrations and try every order in which D1 calls answer, are lost
or land late, a process stops and a collector answers or is lost. In all of them
an occurrence or request calls its collector at most once and only after its
durable marker, a recorded end never changes, a contacted provider is never
recorded as not contacted, and an enabled job keeps an alarm. The old code fails
in both.

The suite allows one fault per order (a stop, a lost, late or slow D1 answer, or
a second delivery), and none for a request that finds the lease held. Two for
the alarm and for a collection request with a free lease, and one with a held
lease, were searched once and found nothing. Of 19 guards removed one at a time,
14 made the search fail. The other five stand behind another guard; two pairs of
them removed together failed too.

**Remaining limits.** Not searched: jobs other than a daily collection, an
operator who saves the job meanwhile, maintenance windows, a D1 answer that
takes longer than two minutes, a collector that answers with a failure, and
following a collected request to publication. The platform is modelled: an
object's reset and a second delivery of its alarm follow Cloudflare's
documentation. A deployment still resets the objects it replaces, and a
collection running then ends as `uncertain`.

## Amendment 2026-12-24: a rollout waits for a running collection

- Status: accepted (merged 2026-12-24 in
  [#2248](https://github.com/risu729/kogane/pull/2248))
- Decided by: an agent, after the failed St George run described here

**What was wrong.** Every release replaces the containers of GLOBAL PASS, SBI
Shinsei and St George, also when their code did not change: it builds the images
anew, and each deployment on 2026-12-24 started a rollout. On 2026-12-24 a
rollout ran from 21:34:04 to 21:35:36 UTC. The St George run that started at
21:35:01 had logged in and was opening an account page when its browser went
away at 21:35:18. The platform recorded `runtime_reason=rollout` with exit code
0 for that container; every other run kept there ended with 137, the collector's
own destroy.

Handling `SIGTERM` in the server (item 3 of the amendment "a container belongs
to one run") did not prevent it. The server answered the request under way and
exited as intended, but Chrome and Xvfb had already ended with code 0. The
documentation says that the signal goes to the main process; what the browser's
processes receive in a rollout was not measured.

**Decision.** The three applications set `rollout.activeGracePeriod` to 300
seconds
([Cloudflare: rollouts](https://developers.cloudflare.com/containers/configuration/rollouts/#rollout-active-grace-period)).
A rollout then leaves a container alone until it has been connected to its
Durable Object for that long. Each run starts its own container and destroys it
at the end, so the time counts from the start of the run. Collections took 25 to
151 seconds in December 2026, and St George's container stops itself after 230
(180 until 2026-12-25). The release's check of a rollout allows 600 seconds in
all, which leaves about 300 for the replacement; the rollout above took 92.

**Options not chosen.** Holding a release while a collection runs needs a lock
between GitHub Actions and the lease, and a release takes long enough to meet a
later run anyway. A longer grace period could use up the release's check.
Containers whose image the Durable Object chooses have no rollouts at all; the
collectors move to them one by one (#1977), and then this setting goes with the
old application. Building the same image again when nothing changed would avoid
most rollouts, but the release's check expects a new version of each
application.

**Remaining limits.** A run that takes longer than 300 seconds can still be cut
off, and its limit is higher than that for a full GLOBAL PASS read (about 6
minutes for 75 pages) and for SBI Shinsei's history and reports (10 minutes). It
is a failed run and the next one tries again, but after a full GLOBAL PASS read
that is a daily one of two months. A rollback to a commit before this change
deploys without the grace period, and no release check reads the live value.
Host maintenance does not read this setting. The new Worker code of a release
still resets a Durable Object that runs for minutes after it.
