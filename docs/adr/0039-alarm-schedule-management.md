# ADR 0039: Alarm scheduling and public maintenance rules

Status: accepted (merged 2026-10-04 in #430)
Date: 2026-10-04

## Context

Twelve daily collectors, SBI VC session maintenance and the Processor tick were
configured as Worker Cron triggers. Changing a time required a deployment,
maintenance windows were not centrally represented, and saved collection
history did not explain which scheduled occurrence produced a run.

## Options considered

Keep Cron plus a database gate; add an external scheduler; or use one SQLite
Durable Object alarm per job in the existing private Processor. A Cron gate
cannot execute immediately after a variable maintenance end without repeated
polling. A new scheduler adds another privileged deployment and identity.

## Decision

Use the Processor's ScheduleAlarm objects, the existing CORE D1 store and
private named collector RPC entrypoints. CORE 0065 seeds the existing times,
fourteen active jobs and two explicitly unsupported sources; migration alone
arms nothing. Cron arrays are empty, and since 2026-12-25 no Worker
under `services/` keeps a
`scheduled()` handler (`scripts/alarm-config.test.ts`). Collector RPC accepts
only the job's historical trigger shape, with the original nominal occurrence
timestamp.

The operator edits strict, versioned schedule settings and public maintenance
rules through the App's existing Access and principal resolver. Agents and
service tokens cannot edit settings. Writes require same-origin JSON and a
custom header. A separately allowlisted deployment token may only reconcile
reservations through a bodyless bootstrap route after App/Processor release
identities match. It cannot request immediate collection or change
configuration.

Maintenance revisions include an official URL, verification timestamp, timezone,
weekly/monthly/date pattern and explicit scope. Partial unrelated feature
outages do not block collection. Unknown windows are marked unknown. Research is
a reviewed snapshot, not automatic scraping; the operator updates it from
official announcements. Overlapping and adjacent windows are joined. A
collection delayed across several days runs once after the union ends, then
resumes its next nominal schedule. Times use the configured timezone; UI
timestamps use Japan time.

Each occurrence is atomically claimed by (job, original nominal timestamp)
before provider contact, and the next alarm is reserved first. Provider
uncertainty does not trigger automatic replay/login. Shared D1 execution leases
also guard manual collection. A process death leaves a lease blocked; only the
operator, after verifying that the previous execution stopped, may release that
exact lease. Abandoned receipts become uncertain without replay. History links
use exact persisted run IDs, never the most recent unrelated collection.

## Consequences

Collectors' named RPC exports must exist before the Processor binds them. CD
uploads collectors, Processor and App in explicit dependency order; the existing
acquisition/terminal format is unchanged and remains compatible with the
previous Processor during the uploads. All health checks precede alarm
bootstrap. First activation waits at least twenty minutes, covering the
documented fifteen-minute Cron propagation interval. This is a deliberate
transition gap. A partial release may leave some sources without scheduling
until recovery; no immediate catch-up bank call is issued by deployment. Later
bootstrap preserves operator settings and nominal identity, and the processor
tick repairs pending reservations.

Saved configuration and actual Durable Object reservation are reported
separately. A failed reservation RPC leaves a visible pending state. A disabled
processor tick cannot repair other pending objects until deployment/bootstrap or
another successful setting write reconciles them. Recovery of crashed collection
leases requires operator inspection; automatic expiry would allow duplicate
provider sessions. Dates not published in the researched official pages remain
unknown.

## Verification

Synthetic model tests cover timezone/DST, overnight and nth-weekday maintenance,
union deferral and nominal occurrence preservation. Runtime tests cover unique
claiming, reservation ordering, uncertain dispatch, configuration changes and
lease overlap. App tests cover grants, service-token bootstrap isolation,
release matching, same-origin writes and body limits. Browser tests cover
desktop/mobile schedule editing and exact history links. Full repository and
hosted CI verify all collectors, schema/resource ledgers and deployment order.
Production release postchecks read back actual reservations without issuing a
manual bank request.

Scheduling/storage failures reserve a one-minute bookkeeping wakeup rather than
exhausting only native alarm retries. Receipts still in `started` after one hour
are reported as uncertain; this neither expires leases nor repeats collection.

The trusted workflow refuses pre-alarm release/rollback targets before checkout
and before any production mutation. Removing the ScheduleAlarm class requires a
separate retirement migration; it is not an ordinary old-commit rollback.

## Amendment: repeated stopped-execution release

Status: accepted (merged 2026-10-09 in #566)
Date: 2026-10-09

A confirmed stopped-execution release can be resent after a lost response or a
second click. Previously its second request conflicted even though the first
request had already emptied the lease. Return the same successful result when
the existing source lease is empty, using one conditional UPDATE that accepts
either the requested reference or NULL. A different current reference, or a
missing lease row, still conflicts. Input confirmation, reference validation and
human-operator authorization are unchanged. No expiry or collection is added.

An alternative read-after-failed-update would separate the empty-state check
from the release statement. The single statement defines the result at the
write's serialization point and cannot clear a lease acquired under another
reference. An empty lease has no historical reference, so this is desired-state
idempotency, not proof that a particular previous request performed the release.

The UI takes a per-source synchronous guard before confirmation, disables the
button during submission and readback, and reads current state after either a
successful or failed response. Cancellation sends no write. A successful release
does not claim the source remains unlocked, since a new execution may acquire it
before readback. The result remains visible when its old lease disappears.

Verification covers concurrent duplicate releases, a later acquisition racing
an old retry, the new reference and start time remaining intact, rejected input,
confirmation cancellation, pending UI, successful and failed response readback,
and existing Access/operator/same-origin boundaries.

## Amendment: settings edits by a delegated principal (2026-10-09, ADR 0063)

Status: accepted (ADR 0063 merged 2026-10-09 in #601). Implemented in #660
(merged 2026-10-10) for `schedules.job.update` and
`schedules.maintenance.update` (`services/app/src/delegated-schedule-tools.ts`,
`services/app/src/delegated-maintenance-tools.ts`); `schedules.survey.decide`
has no delegated adapter. The committed `MCP_DELEGATIONS` is empty, so no
principal holds a delegation and no agent edits a setting.

[ADR 0063](0063-delegated-ai-operation-path.md) replaces "Agents and service
tokens cannot edit settings" with: settings are edited by the operator, or by
the owner's own MCP principal when the owner delegated it the setting's
capability (`schedules.job.update`, `schedules.maintenance.update`,
`schedules.survey.decide`), within its schedule-source scope, under the
operation's confirmation class, with an audit record
([ADR 0064](0064-common-audit-log.md)). Service tokens still edit nothing; the
bootstrap token still only reconciles reservations. Stopped-execution lease
release stays the operator's alone (class R3): only a person who checked the
execution can confirm it stopped. The operator routes keep their Access
operator check, same-origin JSON, settings header and body bound; a delegated
principal reaches the same writers through the MCP tools, never these routes.

## Amendment: a silent lease is freed by the Processor (2026-11-07, ADR 0085)

Status: accepted (merged 2026-11-07 in
[#1037](https://github.com/risu729/kogane/pull/1037), with ADR 0085)

[ADR 0085](0085-collection-lease-heartbeat.md) replaces "a process death leaves
a lease blocked; only the operator … may release that exact lease": a holder
writes a heartbeat on D1's clock while it runs and stops itself within 13
minutes, and the Processor's tick frees a lease whose heartbeat is 10 minutes
old, with an audit record. Uncertain occurrences are still never replayed, and
the operator's release is unchanged.

## Amendment: a durable pre-RPC dispatch marker (2026-11-08)

Status: accepted (merged 2026-11-09 in
[#1191](https://github.com/risu729/kogane/pull/1191)) Date: 2026-11-08

### Context and options considered

A claimed occurrence advances its next nominal before collector RPC. Previously,
any stop after that claim became uncertain after one hour, even when the call
never started. The owner selected option B on 2026-11-08 at 06:59 UTC in
[issue 1144](https://github.com/risu729/kogane/issues/1144): a durable D1
marker. Option A keeps losing a collection day on a pre-call stop. Option C
stores a marker only in the alarm object, which the tick and shared read side
cannot see.

### Decision

CORE migration 0085 adds `dispatch_protocol`, `dispatched_at`, `attempt_ref` and
`retry_claimed_at` to the operational occurrence table and admits the closed
`not_dispatched` status. The status CHECK requires replacing that table inside
the migration; every existing receipt and its outcome is copied unchanged.
No financial evidence or adopted state changes.

Only a new alarm claim explicitly opts into protocol 1. Historical rows and rows
claimed by an older deployed Processor default to protocol 0. An absent marker
on those rows proves nothing: abandonment still makes them `uncertain` with
`dispatch_uncertain`, never eligible for automatic replay. There is no automatic
historical proof backfill, even if old logs suggest a call did not happen.

Before any scheduled RPC the alarm awaits a conditional D1 marker UPDATE and
requires exactly one changed row: status `started`, protocol 1, its own attempt
reference, and no previous marker. Only after that acknowledgement does it call
the same collector entrypoint as before. Thus no marker on a protocol 1 attempt
proves that this attempt made no collector call. A marker can exist without a
call, including a lost D1 answer or a stop between the marker and RPC; this
false positive deliberately remains uncertain.

The one-hour abandonment scan uses the retry's claim time, when present. It
closes an unmarked protocol 1 attempt as `not_dispatched`; the unknown finish
time remains null. The next processor tick's reservation repair arms that job's
alarm for a retry, deferred by current maintenance. An alarm also checks for a
retry before its next normal nominal. Only enabled collection jobs retry.
The retry conditionally replaces the attempt reference and writes the immutable
`retry_claimed_at` in the same UPDATE. That UPDATE also requires the enabled
schedule, revision and next nominal reservation read before the alarm write;
a concurrent settings or reservation change consumes no retry and makes no call.
It consumes the single retry even if it
stops before its own marker. A delayed original cannot mark or dispatch under
the new reference; two retry handlers cannot both acquire ownership. Completion
also checks the attempt reference. A claim conflict leaves another owner's row
alone. Markers and consumed retry timestamps cannot be cleared.

The retry calls the normal collector `runScheduled` RPC with the original
nominal, hence uses the existing `withCollectionLease`, heartbeat and provider
limits. A retry racing the next nominal cannot overlap provider work for that
source. A busy lease or a present marker is never grounds for another replay.
The normal next reservation is set before retry claiming. A retry is the same
occurrence, so its existing once-per-occurrence accepted audit record remains
the claim record; the closed `retry_claimed` log and timestamp name the extra
attempt without adding provider text.

### Read surfaces and operations API

The schedules page displays `not_dispatched` as a pre-call stop and explains the
one-retry limit. Collection quality exposes the same status and a distinct
`occurrence_not_dispatched` reason, through its shared validated UI/MCP
contract. `kogane.schedules.read` already uses the same snapshot as the page; no
new tool, authority or operation is added.

Operations-API requests remain conservative under ADR 0048: their durable
`dispatched` claim already precedes RPC, and ambiguous dispatches become
uncertain without replay. They do not lose a daily schedule slot and have an
explicit request/operation history. This amendment adds no automatic request
retry and changes no operations-API state or permission. Adopting a recoverable
pre-RPC attempt protocol there would require its own request ownership and
once-only policy, rather than reusing schedule receipts.

### Consequences and verification

One safe retry can recover a new-protocol pre-call stop. Stops after a marker,
legacy claims, disabled jobs and a second pre-call stop remain unreplayed.
Migration rollout must precede code rollout; mixed old/new claims retain their
own protocol. Reverting code does not restore the old schema CHECK and cannot
turn an old unmarked claim into proof. The migration still requires the owner's
per-PR approval before merge. This PR neither deploys nor merges itself.

Synthetic D1/runtime tests cover a failed pre-RPC marker write, a call whose
completion is lost, an exhausted retry, a delayed original racing a retry and
the next alarm through the real lease, old-build claims, and an upgrade of an
existing started receipt. Shared-contract tests verify the distinct closed
reason with no fabricated terminal or provider payload.

## Amendment: a maintenance window is never dropped at a clock change (2026-11-22)

Status: accepted (merged 2026-11-22 in
[#1573](https://github.com/risu729/kogane/pull/1573)) Date: 2026-11-22

### Context

Schedule and maintenance times are wall times in a configured zone; Sydney
moves its clocks forward from 02:00 to 03:00 on the first Sunday of October.
The model placed every wall time with one helper that answers nothing for a
time the zone skips. For a daily run that skips that day's run (the model
test "nonexistent Sydney wall time skips one day" pins it). For a weekly or
monthly maintenance window it
dropped the whole window that day whenever its start or end fell in the
skipped hour: a window stated as 02:30–04:00 did not defer collection at 03:30
summer time, the alarm and the operations dispatch ran inside it, and the
joined-deferral bound did not see it.

### Options considered

- Keep dropping the window: collection runs during announced maintenance once
  a year for any Sydney-zone rule with an endpoint in 02:00–02:59.
- Read a skipped time on the clock after the change (+11:00, so 02:30 is the
  instant 01:30 standard time): shortens a skipped end below what the stated
  wall time can mean.
- Read a skipped start as the first minute whose wall time reaches it, and a
  skipped end on the clock before the change (02:30 is 03:30 summer time).

### Decision

The third option, for maintenance windows only (`windowAt` in
`packages/collection/src/schedule-model.ts`, used by `afterMaintenance` and the
joined-deferral measure). On that day a window covers every minute whose
wall time lies within it, and from a start that exists it keeps its stated
length (01:00–02:30 is ninety minutes). A window wholly inside the skipped hour
defers from the change (02:15–02:45 is 03:00–03:45 summer time), unless its end
exists (02:30–03:00 is empty). A daily run's nominal time keeps the existing
rule and has no run that day, and the re-survey keeps refusing a dated time the
zone skips. Times that exist are placed exactly as before, so no Japan-time or
UTC rule changes, and on the day clocks move back a repeated wall time is still
read at its first occurrence: a window ending in the repeated hour ends at its
first pass, and collection may run in the second (a repeated end: superseded
by the amendment of 2026-12-01 below).

### Consequences and verification

A Sydney-zone rule with a start or end in the skipped hour now defers
collection on that day, and its deferral counts toward a delegated revision's
bound. No stored rule, schedule or occurrence changes; the next reservation
repair or the alarm's own re-check when it fires applies it. Model tests cover
a skipped start, a skipped end, a window from the skipped hour to just after
it, one wholly inside it, one from the night before, the week after, the
joined deferral measure, the repeated hour's first occurrence, and that a
dated survey time and a daily run in the skipped hour stay unplaced.
`packages/collection/test/schedule-dst-oracle.test.ts` compares
`afterMaintenance` and the joined deferrals with a minute-by-minute oracle that
takes Sydney's offsets from the written rules (checked against the runtime's
zone data) and places windows by scanning minutes, over random Sydney, Japan
and UTC rule sets around both changes of 2026 and 2027; it fails on the code
before this amendment.

## Amendment: a save keeps a deferred run, the fall-back hour, and the retry period (2026-12-01)

Status: proposed
Date: 2026-12-01

### Context

Review of the 2026-11-22 amendment
([issue 1600](https://github.com/risu729/kogane/issues/1600)) found two gaps
and one loose end:

1. `updateSchedule` in `services/processor/src/schedule-store.ts` set the next
   occurrence from the time of the save, overwriting one that was due but not
   yet claimed. A save at 07:30 on a Monday inside a 00:00–08:00 window lost
   that day's run even when the pattern was unchanged, against the decision
   above that a delayed collection runs once after the window.
2. On the day clocks move back, a window end in the repeated hour was placed
   at its first pass, so collection could start during the second pass of the
   stated window.
3. `retryableOccurrence` had no age limit: a pre-call stop claimed before a
   long disable was retried, with its old nominal, when the job was enabled
   again.

### Options considered

For the save: always restart from the save's time (the loss above); keep the
pending occurrence on every save (a changed time or zone would then run an
occurrence the new settings never had); or keep it only when the pattern and
zone are unchanged. For the repeated end: the first pass (the gap above), or
the second, the same cautious choice the 2026-11-22 amendment made for a
skipped end. For the retry: no limit; a fixed age; or one period of the job's
pattern, measured from the occurrence's nominal time or from its claim.
Measured from the nominal time, a run that maintenance deferred past its next
nominal time would lose its only retry, although that later occurrence was
folded into the deferred run and never claimed on its own.

### Decision

The owner decided the first two on 2026-11-22 in issue 1600; the third is
the issue's optional item, measured from the claim for the reason above.

1. A save that leaves the job enabled with the same pattern and the same zone
   keeps the stored next occurrence when it is already due and not yet claimed,
   and recomputes its maintenance-adjusted due time from the later of that
   occurrence and the save. Any other save (a changed pattern or zone, a
   disable, an enable) computes the next occurrence from the save's time as
   before. Patterns are compared as the audit diff compares them: key order is
   ignored, weekday order is not. Should the alarm claim the occurrence while
   the save is in flight, the save writes back a nominal already claimed, and
   the alarm's next claim of it is a `claim_conflict` on the occurrence key: no
   second run.
2. A weekly or monthly maintenance window's end that the zone shows twice is
   placed at its second (later) instant; its start keeps the first. The
   window then covers both passes of the repeated wall time and the time
   between them (`01:00`–`02:30` in Sydney on 2026-04-05 runs from 01:00
   summer time to 02:30 standard time, two and a half hours). An end at the
   change itself is shown twice too (02:00 is both the change and the start
   of the repeated hour), so `01:00`–`02:00` ends at 02:00 standard time. A
   dated window is unchanged: the re-survey places its times with
   `wallTimeInstant`, which keeps the first pass. A window that lies entirely
   inside the skipped hour on the day clocks move forward still defers only
   when its end is skipped too, as the 2026-11-22 amendment decided. A daily
   run's nominal time keeps the first pass of a repeated wall time.
3. A `not_dispatched` occurrence is retryable only until the next occurrence
   of the job's current pattern and zone after its claim (`started_at`); with
   the settings unchanged since the claim, that is the occurrence the claim
   reserved as the next one. From then that occurrence takes its place and
   the stop is never retried. A settings change after the claim moves the
   limit with it. Only the newest stop not yet retried is considered.

### Consequences and verification

A save made during a deferral no longer drops the deferred run. A Sydney-zone
rule whose end falls in the repeated hour defers collection an hour longer on
that day, and the joined-deferral bound of a delegated revision counts that
hour. A job enabled again after a long disable makes no retry of a stop from
before it; a stop on a running job is retried as before until the next
occurrence after its claim. No stored rule, schedule or occurrence changes.

`services/processor/test/schedule-save-deferral.test.ts` saves the same pattern
at 07:30 on a Monday inside a 00:00–08:00 window and keeps 07:00 with the
window's end as its due time, and shows that a changed time, a changed zone, a
disable and an enable start from the save. The model tests place a repeated end
at its second pass and a repeated start at its first on Sydney's 2026-04-05, and
`packages/collection/test/schedule-dst-oracle.test.ts` places repeated ends the
same way in its minute-by-minute oracle; both fail on the code before this
amendment. `services/processor/test/schedule-dispatch-marker.test.ts` shows a
stop retryable until the next occurrence after its claim and not at it, and an
alarm that claims its due occurrence without replaying an old stop.

## Amendment: a daily job may have further runs (2026-12-24)

Status: accepted (merged 2026-12-25 in
[#2263](https://github.com/risu729/kogane/pull/2263))
Date: 2026-12-24

### Context

SBI Securities states no domestic current price (`--`) in the weekday 06:00
JST collection and states one after the Tokyo close, while its US prices are
present at 06:00 and were absent in the one weekday-evening capture before the
US market opened. Valuing holdings on a weekday
([#552](https://github.com/risu729/kogane/issues/552)) therefore needs both a
morning and an evening collection. The owner approved a weekday-evening SBI
Securities collection on 2026-12-24. A daily job had one time.

### Options considered

1. A second alarm job for the source. Rejected: a job is also the operations
   API's connection, the quality status row and the settings card of its
   source, so each of them, and the collector's own list of triggers, would
   have to learn that two jobs are one collection.
2. Several times sharing one set of weekdays. Rejected: the evening run is for
   weekdays only, the morning one for every day.
3. Further runs on the same job, each with its own time and weekdays. Chosen.

### Decision

A daily pattern may carry `extraRuns`, one to three `{ time, weekdays }` entries
(`packages/collection/src/schedule-model.ts`). It is absent, never empty, when
the job has one time, so every stored pattern keeps its meaning. No two runs
of a job share a time. The next occurrence is the earliest next occurrence of
any run. Everything else applies to that occurrence as before: the claim by job
and nominal time, the deferral by maintenance, the one pre-call retry until the
next occurrence, the lease and the audit record. A run that maintenance defers
past the job's next run is still one occurrence: the later one is claimed only
if it is still ahead when the deferred one starts. The operator page and
`kogane.schedules.job.update` accept the same shape. An interval job has no
extra runs.

### Consequences and verification

No migration and no stored schedule changes with this amendment: SBI
Securities' evening run is a settings revision after the deploy. A Processor
from before this amendment cannot compute the next occurrence of a pattern with
`extraRuns`: after a rollback past it, that job claims none of its runs, the
morning one included, and its alarm retries every minute, and the page of that
release cannot save the job, because it keeps the field. Remove the extra runs
before such a rollback, or after it with `kogane.schedules.job.update` and a
pattern without them.

The model tests cover the order of a morning and a weekday-evening run over a
weekend and every refused shape; `delegated-settings.test.ts` the agent
schema; `schedule-save-deferral.test.ts` a save that reserves the evening run;
`schedules.browser.test.ts` adding, checking, saving and removing a run on the
page.
