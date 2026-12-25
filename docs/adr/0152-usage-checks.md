# ADR 0152 – Scheduled runs report when the owner starts to use something Kogane does not collect

- Status: accepted (owner, 2026-12-24 14:02 UTC)
- Date: 2026-12-24 UTC

## Context

Kogane leaves out data that a provider offers but the owner does not hold, such
as term deposits, and data whose page has never shown any content. The owner
accepted that on 2026-12-24 (14:02 UTC), with one condition: every scheduled
collection must check whether the owner has started to hold or use such a thing,
and make it noticeable, by an error or in any other way.

`PROVIDER_DATA_TYPE_CATALOGUE`
([ADR 0087](0087-provider-data-type-catalogue.md)) lists what is not collected,
but nothing looks at the provider again: the issue of a type that was not held
was closed on the day somebody looked. A strict collector that refuses an
unexpected contract list does notice, but loses the rest of the run.

## Options considered

1. Fail the run when something new appears. It is noticed, but the data that is
   collected today stops too.
2. One more unit in the terminal. The Processor already stores units, but a unit
   is part of what decides the run: one whose outcome is not `success` makes the
   run `partial` in `observation_fetch_runs`, which keeps run-scoped datasets
   from being parsed, and any extra unit takes a Vpass run its card binding.
3. A run-level `reports[]` entry in the terminal, kept in a table of its own.
   Nothing else reads such an entry, so what it says cannot change what becomes
   of the run. It needs a migration.

## Decision

Option 3.

- A collector adds one report of kind `usage-check` per check, made by
  `usageCheckReport(check, result, scope?)`: `unused` is `success`, `in_use` is
  `partial`, `unreadable` is `failed`. `scope` keeps apart runs that each see
  one card or connection. It is opaque and the same on every run.
- `unused` needs an explicit empty state. A page that failed to load, asked for
  another login or has an unknown shape is `unreadable`.
- When the Processor registers a terminal it writes the answers to
  `usage_check_state` (CORE 0164), one row per source, check and scope: the
  newest answer, and the newest one that was not `unreadable`. The run's own
  completion orders them, so a late or repeated registration changes nothing.
  The answers of a failed run without provider bytes count too. The terminals
  keep every answer.
- `USAGE_CHECKS` names every check with its catalogue data type and the issue to
  take up. Each `partial` or `not_collected` catalogue entry has a check, a
  reason in `WITHOUT_USAGE_CHECK` (`to_build`, `in_use`, `no_page`), or both
  when only a part of it is watched. A test holds this. All entries start as
  `to_build`.
- The status view ([ADR 0045](0045-collection-quality-read.md)) lists the checks
  that do not read unused as `uncollectedUse`:
  - `in_use`: a run saw it in use, and none has read that scope as unused since.
    An unreadable run does not end it, and it does not age out.
  - `unreadable`: the newest run could not tell, and an earlier one within 35
    Tokyo days read it as unused.
  - `overdue`: no run could tell for more than 35 Tokyo days, or none ever did.
    A check that stopped running, broke or was misnamed ends here.
- `in_use` and `overdue` make an enabled job `degraded`, below `failing` and
  `needs-owner`. The daily review reads this view, so a new holding is seen the
  next morning. A disabled or manual job lists its checks and stays `disabled`
  ([amended](#amendment-2026-12-24-utc--a-disabled-job-leaves-out-checks-that-never-ran)).
- A scope that stops answering while others go on is `overdue`, or still
  `in_use`, until it is 70 days behind the check's newest answer. By then it is
  a closed card or connection and is left out.
- The view reads only checks named in the table, and a test compares the table
  with the names each collector reports. The PR that starts collecting
  the data removes the check and with it the signal.

## Consequences

- A check covers what the collector's own login shows. A provider without a
  collector is seen by none of them, so the daily review looks for account
  opening and enrolment mail and compares it with the sources and issues.
- A check named in the table before its collector reports it makes the job
  `degraded` until the next run, so both belong in one PR.
- A check that runs less often than every 35 days cannot keep up.
- One statement more per registration call of a terminal that has checks, none
  for others. If it fails, the registration is retried like after any other
  database failure.

## Verification

Synthetic tests cover the report in the terminal contract; registration with
artifacts for each answer, leaving the run, its units and its reports as without
the check; an undeclared source; two scopes; runs registered out of order and
twice; a failed run without artifacts; the states, their ageing and their effect
on the job; a disabled job; and the two tables' agreement with the catalogue.

## Amendment 2026-12-24 UTC — a disabled job leaves out checks that never ran

New collectors start with a disabled schedule, so each of their checks read
`overdue` in the status view before a first run could answer it. Nothing runs a
disabled job on a schedule, so it is not late, and with 25 jobs those entries
took the view past the 8 KB an MCP client shows. A disabled job now leaves out a
check that no run ever answered. Once a requested run answers, also when it
could not tell, the check is listed as before. The state of a job is unchanged.

Since 2026-12-25 the view's summary names the checks that no run could ever tell
(`checkedAt` null) in one list, `neverConclusive`, and is held to 8 KB a page
([ADR 0045](0045-collection-quality-read.md#amendment-2026-12-25-the-status-view-answers-a-paged-summary-by-default)).
