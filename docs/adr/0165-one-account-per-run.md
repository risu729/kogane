# ADR 0165 – One run signs in to one account

- Status: accepted (merged 2026-12-26 in
  [#2418](https://github.com/risu729/kogane/pull/2418)). The owner chose it on
  2026-12-26: a login that was refused as the third in a row is tried at another
  time (21:04 UTC), the account is given when the collector starts (21:04 UTC),
  and the same for every source with several accounts, also in future (21:05
  UTC).
- Date: 2026-12-26 UTC
- Scope: every collector. Today only
  [My Digital Connect](../../services/collector-mufg-card/README.md) signs in to
  more than one login, so only it changes.
- Related: [ADR 0048](0048-operation-collector-dispatch.md) (requests),
  [ADR 0148](0148-mufg-card.md) (the cards)

## Context

The My Digital Connect collector signed in to three logins within about a
minute. The provider cut the connection of the last one in three runs of four.
One run for all accounts also has one result: a card that fails is a `partial`
run of a job that completed, and a single card can't be collected alone.

No other collector signs in to several logins. MyJCB signs in once and switches
between the cards of that login ([ADR 0137](0137-myjcb-in-run-card-switch.md)).
Recruit and Ponta are two jobs already.

## Options considered

- **One job, the account chosen by the day or in turn.** Each card would be read
  every third day only.
- **One job that waits between its sign-ins.** The run holds its lease and a
  Worker for that time, and still has one result.
- **The runs of all accounts at the same time.** Several sign-ins at once from
  the same service look more alike than ever, and the shared lease of the source
  exists to prevent it.
- **One source for each account.** Every parser, policy and identity rule would
  be repeated, and a new card would need a new source.
- **One job for each account, under the same source.** Chosen.

## Decision

- A source with several logins has one job for each in
  `config/alarm-jobs.json`, each with its own time and trigger value (`cron`).
  The jobs share the source, and with it the execution lease, so two never run
  at once.
- The trigger tells the collector which job runs, as for Recruit and Ponta. The
  collector finds the login by a value that is safe in a public repository, not
  by its place in the vault's answer. For My Digital Connect that is the SHA-256
  of the card's random alias (`CARDS` in
  `services/collector-mufg-card/src/connections.ts`).
- A login that no job reads fails every job of the source before any sign-in,
  as an unusable login does. A login that is gone fails its own job only.
- A collection request may name a `job`. With several jobs for the source it
  must: otherwise it is refused as `target_ambiguous`, and a job that is not the
  source's as `target_missing`, both before anything is stored. The Schedules
  page always sends the job of the card it stands on.
- In the job status, a run of the source no longer recovers a failed job when
  the source has several, because the run does not say which account it read.
- A login that shows several cards stays one job.
- The short answer of `kogane.schedules.read` leaves out a job's source when it
  is the job's id, as the job status does. With 28 jobs it would otherwise be
  larger than the 8 KB of [ADR 0123](0123-summary-detail-for-large-reads.md).

My Digital Connect runs at 06:45, 07:30 and 08:15 JST. The login that was cut
off has the first time, so that nothing signs in before it. This replaces its
[hold](0148-mufg-card.md#amendment-2026-12-26-a-cut-connection-ends-the-run-and-a-card-on-hold).
CORE 0195 adds the two new jobs, disabled. The enabled job read two cards before
the release and reads one after it, so right after the release both new jobs are
enabled.

## Consequences

- A failed account is a failed job with its own line, history and request.
- The source's unpublished data and usage checks stand on the line of each of
  its enabled jobs, because a stored unit does not name a job. So a card whose
  checks no run could read for 35 days, or ever, makes the jobs of the other
  cards `degraded` as well. Its own job is `failing` when its run fails;
  otherwise no line says which card it is.
- Two jobs of a source that come due at the same instant, because a maintenance
  window ends or their times were set alike, meet at the lease. One runs, the
  other fails as `collection_busy` and waits for its next time or a request. It
  is not started right after the first, which is what this decision avoids.
- A request stored without a job before the release, for a source that then has
  several, ends as `collection_unsupported`. Nothing is contacted.
- A Processor older than this change ignores the job of a request and would
  start `mufg-card` for every card. It does not know the new jobs either, so
  their alarms fail. Before such a rollback, disable the new jobs, and roll the
  App back with the Processor or before it.
- A failed job stays `failing` until its next scheduled run succeeds. A
  requested run in between does not clear it.
- Another login needs a PR (a job, a trigger and the hash) before the vault
  releases it. Until then no login of the source is read.
- The login that was cut off was accepted when it ran alone for the first time
  ([2026-12-27](../sources/mufg-card.md#2026-12-26-utc--first-collection)). One
  run does not prove that the time was the cause. If it is cut off again when it
  is the only one, its job is disabled and the owner decides.
