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
2. A run-level `reports[]` entry in the terminal. The Processor does not store
   those, and `fetch_run_reports` allows no third kind, so it needs a migration
   and a new registration contract version.
3. A unit in the terminal. The Processor already stores each unit and its
   outcome, and a unit without artifacts affects the admission of none.

## Decision

Option 3.

- A collector adds one unit of kind `usage-check` per check, made by
  `usageCheckUnit(check, result)`: `unused` is `complete`, `in_use` is
  `partial`, `unreadable` is `unknown`. It has no artifact and no
  `safeErrorCode`, so it is never recorded as `failed`, and it changes neither
  the run's outcome nor the admission of the run's other data.
- `unused` needs an explicit empty state. A page that failed to load, asked for
  another login or has an unknown shape is `unreadable`.
- `USAGE_CHECKS` names every check with its catalogue data type and the issue to
  take up. Each `partial` or `not_collected` catalogue entry has a check or a
  reason in `WITHOUT_USAGE_CHECK` (`to_build`, `in_use`, `no_page`); a test
  holds the two tables together. All entries start as `to_build`.
- The status view ([ADR 0045](0045-collection-quality-read.md)) lists the checks
  that do not read unused as `uncollectedUse`. `in_use` makes the job
  `degraded`, below `failing` and `needs-owner`. The daily review reads this
  view, so a new holding is seen the next morning. `unreadable` and
  `not_checked` are listed without changing the state.
- An unused answer older than 35 Tokyo days is `not_checked`, so a check that
  stops running does not read as "still unused". `in_use` does not age out.
- The view reads only checks named in the table. The PR that starts collecting
  the data removes the check and with it the signal.

## Consequences

- A check covers what the collector's own login shows. A new institution, or a
  service with no collector, is not seen by any of them.
- The newest answer counts: an `unreadable` run after an `in_use` one shows
  `unreadable`, and the job is no longer `degraded` for it.
- The read costs one query over the newest 200 runs of each source that has
  checks.
- Usage checks are left out of the cell view, whose artifact-less units mean a
  capture that failed.

## Verification

Synthetic tests cover the unit in the terminal contract, the four readings and
their effect on the state, ageing, precedence below `failing`, the absence from
the cells and the two tables' agreement with the catalogue.
