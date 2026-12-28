# ADR 0065: Collect native coverage by runtime, without a fabricated repository total

- Status: accepted (merged 2026-10-09 in #603)
- Date: 2026-10-09
- Review basis: fixed-version Pro design consultation; Bun 1.4.2 microfixture
  and Workers pool trials.

## Context

The repository intentionally uses Bun-host tests, Workers-pool Vitest, separate
Node tests and Chromium checks. Processor CI has two native file shards while
local verification keeps the full serial entry. Test success does not establish
which runtime or source denominator a coverage rate describes.

## Options considered

1. Migrate every test to Vitest or update the Cloudflare plugin for V8 coverage:
   unnecessary runner/plugin changes, with different isolation and discovery.
2. Merge Bun shard LCOV and advertise one total: Bun 1.4.2 omits function
   identities and branch data, so this cannot preserve function identity or a
   complete source denominator.
3. Reuse native providers, preserving individual runtime/workspace reports and
   collecting a separate full serial Processor baseline.

## Decision

Choose option 3. Bun 1.4.2 supplies text plus LCOV. The existing 13 Workers
suites use Vitest and coverage-istanbul 4.1.11 with the unchanged Cloudflare
plugin. Workers instrument their own src tree, including unloaded sources. A
thin invocation wrapper only appends provider flags and records
lifecycle/identity; it never instruments, merges counters or computes a global
rate.

CI publishes distinct native artifacts and a summary for each validation runner.
Expected suites, actual checkout SHA, requested head/base, run/attempt,
versions, runtime, shard, exit status, duration and absent owned sources remain
visible. Failure/cancellation/missing or stale output cannot become a successful
collection. The existing partition union/discovery and required CI gate stay.

The formal Processor baseline is the existing full serial Bun entry with native
coverage, exposed as a separate mise task and manual workflow. No thresholds,
forced imports, external coverage service or production behavior changes.

## Consequences

Bun excludes unloaded source from its denominator. Branch/statement data are
N/A; its text All files is an unweighted file mean. Cross-workspace imports and
test helpers can appear in native reports and are identified outside owned
scope. Two shard reports are diagnostics, never a formal merged baseline.
Workers scopes overlap conceptually with Bun but must not be added together.
Other processes and browsers remain unmeasured. Absence is not a zero line
count.

Native reports can add runtime, memory and artifact cost. The first rollout
records observations rather than promising stable overhead or enforcing a
numerical floor. Collection validity is required independently of test success.

## Verification

The microfixture fixes Bun's LCOV-only threshold exit, absent function identity/
branch data and unloaded-file behavior. Collection tests cover manifest drift,
failure, interruption, missing, stale and truncated reports. Workers trials
check original TypeScript paths/maps, unloaded owned sources and native report
scope; full serial Processor trials record fixed-checkout timing separately.
See docs/coverage.md for commands, scopes and evidence limitations.

## Amendment 2026-12-27 — Vitest on Node

A Vitest process can run tests directly in Node or through the Cloudflare
plugin in workerd. The runner name alone cannot tell which code ran where.
Inferring the pool from installed dependencies would also mislabel a
workspace with both suites.

Keep the original `vitest` suite for workerd. A task can now select
`vitest-node` for Node, with a matching entry in the suite manifest. Both
invoke the local Vitest binary and use Istanbul. The Node report has its own
directory, records the Node version and requires a null Workers plugin
version. The workerd report still requires the pinned plugin version.

The collection fixture exercises each runtime with matching reports and
rejects a swapped runtime, wrong plugin, stale provider, stale runner or
disagreement between the Istanbul and LCOV counters. A suite migration
can change the set of instrumented files. Compare the source inventories
before comparing coverage.

## Amendment 2026-12-27 — parser suite

The parser suite needs a Node Vitest entry point for tests that use
Vitest's tooling. Running a second suite alongside the same tests in Bun
would duplicate discovery and make each new test choose a runner. Use the
existing workspace task and default Vitest discovery for the whole suite.
The native `vitest-node` report stays in the `checks` partition.

Keep SQL assertions in the parser suite using Node's in-memory SQLite
driver. The original SQL, frozen projections and parser release digests
remain the conformance checks. Only the test host changes. Bun still runs
the workspace's maintenance scripts and the read model's own SQLite tests.

On the migration checkout, Bun and Vitest passed the same 1,025 tests
in 71 files. The Istanbul report lists 95 source files and omits the
type-only `src/types.ts`. Bun also reported loaded test helpers and
imports from other workspaces. Comparing their headline percentages
would conflate the two scopes.
