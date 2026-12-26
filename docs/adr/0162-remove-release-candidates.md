# ADR 0162 – Remove the unpublished parse results kept for comparison

- Status: accepted (owner, 2026-12-25 13:01 UTC)
- Date: 2026-12-25 UTC
- Scope: the release-candidate mechanism of migration 0028: a parse result that
  is stored but not published, its comparison with the published one, and its
  activation and rollback. The record of which code produced a result
  ([parser releases](../release-adoption.md)) stays.

## Context

A parser release was meant to be tried on stored captures first. Its results
would be stored unpublished, compared, and then activated for a whole dataset.
The routes and the flag have been in production, but on 2026-12-25 CORE held no
active release, no comparison and no activation. Every parser release so far was
published directly, checked before the merge by tests and, where needed, by
replaying stored captures read-only.

The mechanism did harm once. A replay requested over MCP named a parser release,
which made its results candidates. The ordinary lanes skip a capture that has a
successful run at the version, so 48 PRESTIA activity pages stayed at the older
version ([ADR 0042](0042-prestia-bank-worker.md)).

## Options considered

1. Keep it and publish only a requested replay of the deployed parser. This was
   accepted at 12:03 UTC the same day
   ([ADR 0063](0063-delegated-ai-operation-path.md#amendment-a-requested-replay-publishes-2026-12-25))
   and is superseded by this decision before it was released.
2. Keep the code and turn its flag off. The unused code, its tables and the
   exceptions it needs in every writer stay.
3. Remove it. Chosen by the owner
   ([proposal, in Japanese](https://claude.ai/artifact/27QTFrXDkcBj5w2EHkunur)).

## Decision

1. Migration 0188 settles the candidates that exist by the rule of the ordinary
   writer: of the current results of one capture and parser the highest version
   is published, and it supersedes the others.
2. The Processor loses the candidate writer, the `/release/*`,
   `/metadata/reextract` and `/metadata/differences` routes, the `targetRelease`
   field of `/replay/plan`, the unused metadata extractor `manifest-metadata-v2`
   and the variable `RELEASE_CANDIDATES_ENABLED`. A successful parse is
   published unless a newer version already is.
3. Once that is live and checked, a separate migration settles, by the same
   rule, whatever an older Worker stored unpublished in between, and then drops
   `parse_run_candidates`, `active_releases`, `release_comparisons` and
   `release_activation_events`, and with it the
   [rollback floor](../ci-cd.md) rises. The `target_release` columns of plans
   and jobs stay unused, because removing a column rebuilds the table.

## Consequences

- A wrong parser release is corrected by a further version, as before. There is
  no way to point a dataset back at the older results. Those stay stored, as
  superseded runs.
- A parser release can no longer be tried in production before readers see it.
  Read-only replays of stored captures and tests before the merge take that
  place ([parser coverage](../parser-coverage.md)).
- A MyJCB statement state or period that was stored wrongly needs a new
  metadata extractor release in code. None is known.
- CORE migrations run before the Workers are deployed, so an older Worker runs
  for some minutes against a store where every candidate is settled. A replay
  requested in that time would again be stored unpublished, and the ordinary
  lanes would skip the capture, until the migration of point 3.
- After that migration no Worker can be rolled back to a commit before
  [#2335](https://github.com/risu729/kogane/pull/2335).

## Verification

Synthetic tests:
`packages/storage-d1/test/publish-candidate-parses-migration.test.ts` (the
highest version wins whatever was stored first, a second run changes nothing),
`packages/storage-d1/test/drop-release-candidates-migration.test.ts` (a leftover
is settled by the same rule before the tables go),
`services/processor/test/replay-promotion.test.ts` (an MCP replay publishes) and
`services/processor/test/operation-dispatch.test.ts` (a release that is not
deployed is refused). The production figures above are counts read on
2026-12-25.
