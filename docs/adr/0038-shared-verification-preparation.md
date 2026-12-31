# ADR 0038: Isolate complete hosted verification while sharing preparation

- Status: accepted (merged 2026-10-04 in #418)
- Date: 2026-10-04

## Context

[PR #417 CI](https://github.com/risu729/kogane/actions/runs/37178388756) passed
in 632 seconds. Its 606.43-second native graph included 607 processor tests/64
files (606 passed, one existing benchmark skipped) and a separate deployment
post graph that repeated 19 Worker type commands and the production client.
[Recent main](https://github.com/risu729/kogane/actions/runs/37179821065) passed
in 617 seconds;
[direct base](https://github.com/risu729/kogane/actions/runs/37180511042) passed
in 967 seconds with the same 616 processor tests/66 files. Several unchanged
tasks also slowed, so individual hosted runs are not controlled performance
comparisons.

Three combined PR attempts failed existing storage/processor deadlines:
[two file workers](https://github.com/risu729/kogane/actions/runs/37180913140),
[serial](https://github.com/risu729/kogane/actions/runs/37181978822), and
[serial with later Docker builds](https://github.com/risu729/kogane/actions/runs/37183370112).
They took 746, 963 and 1,010 seconds respectively. Shared preparation worked
(19 types/three builds), but the latest storage case exceeded 30 seconds before
Docker began, disproving Docker overlap as a sufficient explanation. Its
processor suite passed all 632 tests plus one existing skip across 68 files in
870.83 seconds; processor execution remains the critical path.

A separate investigation found repeated SQLite compilation in synthetic
storage seeding. Reusing prepared statements preserves the fixture SQL, values,
ordering, migrations and comparison assertions while removing setup overhead.
That targeted repair does not establish a shorter processor critical path.
Local and hosted verification must retain all checks and existing deadlines.

## Options considered

1. Keep the separate post graph and repeated preparation. Rejected duplication.
2. Share preparation on one runner, optionally with two file workers or later
   Docker builds. Executed attempts retained coverage but failed reliability
   and elapsed-time goals; do not accept another blind rerun as an optimization.
3. Isolate two native processor file shards on separate hosted runners, plus a
   complete remainder runner. Adopted with exact coverage and fail-closed gates.
4. Omit slow cases, use changed-path selection, raise existing deadlines or
   accept retries/skips. Rejected: these weaken the requested validation.

## Decision

Local `mise exec -- hk check --all --no-fail-fast` and its complete native graph
remain in force. Hosted `Checks` runs all hk lint steps and native
`ci:remainder`. Two `Processor` matrix jobs run `bun test --shard=1/2` and
`--shard=2/2` through native workspace tasks, retaining their working directory,
preload and serial within-runner behavior. Bun's default discovery sorts paths
and assigns files by index modulo two; no custom/manual file list or test-name
filter is used.

The remainder owns every other executable leaf, including processor/storage
typechecks. Its full storage suite waits for the selected remainder workspace
aggregate, and Docker bodies wait for storage. Preparation runs once within that
graph; standalone dry runs do not select tests. A native leaf-union guard
compares all hosted partitions to local `checks` and rejects missing/extra
leaves, including future workspace or processor/storage check additions. An
executed Bun fixture verifies all default discovery suffixes, exclusions,
preload behavior, sequential tests and disjoint shard union. Since native Bun
can return success for an empty shard, required coverage validation rejects that
state and guards against unaccounted discovery overrides. Newly discovered
processor files join automatically.

The public Ubuntu runner provides four CPUs. Hosted native task concurrency is
bounded at four; each processor shard uses one serial Bun process. The processor
matrix disables fail-fast. Require `Checks` directly and keep the shard count
out of the ruleset with the `Processor` guard. It skips on success and rejects a
failed, cancelled or unexpectedly skipped matrix. Every PR and merged `main`
runs the same complete union. Workflow permissions, other security/signature
checks, release gates and production credential boundaries remain in force.

## Consequences and verification

- Three validation runners add two checkout/tool/dependency setups and repeated
  processor type generation. Each remainder graph still shares preparation.
  Total runner durations may increase while elapsed waiting decreases.
- The latest 68 processor file-header intervals would split into approximately
  402 and 469 seconds by sorted modulo assignment. This estimates capacity;
  it is not a hosted measurement, guaranteed 2x gain or achieved latency goal.
- Focused guards require exact leaf coverage, both native shard commands,
  selected storage/Docker ordering, standalone behavior and fail-closed gates.
  Existing runtime deadlines are unchanged; only new process-plan guards use
  explicit bounded subprocess/test deadlines.
- The complete partitioned PR and merged-result graphs must pass. Record actual
  elapsed and summed job durations against the recorded baselines before
  claiming a waiting-time benefit. Hosted variation remains a confounder.

See [CI measurements and limits](../ci.md#waiting-time-baseline-and-limits),
[native mise tasks](https://mise.jdx.dev/tasks/task-configuration.html#wait_for)
and
[native Bun sharding](https://bun.com/docs/test/parallel#splitting-a-suite-across-ci-machines-with-shard).

## Amendment: native browser preparation guard (2026-11-06)

Status: accepted (merged 2026-11-06 in
[#966](https://github.com/risu729/kogane/pull/966); first proposed 2026-10-15
in #729).

Use mise 2026.10.10 `skip_if` on `//apps/web:browser` to express its existing
condition before the task body starts: skip when `CI` is not exactly `true`, or
when `CHROMIUM_PATH` is nonempty. Otherwise run the same locked Playwright
Chromium install with Linux system dependencies (since
[#2215](https://github.com/risu729/kogane/pull/2215) without them, plus one
pinned Japanese font: [docs/ci.md](../ci.md)). `skip_if` first shipped in
mise 2026.10.10, which is the repository's `min_version`; hosted CI pins a
newer release through `jdx/mise-action`. The web task config uses the same
unversioned schema as the other `mise.toml` files.

Keeping the shell `if` would preserve behavior but report a completed installer
body even when no installation was needed. The native guard makes that decision
visible as a skipped task, while retaining its successful dependency edge.
Tests, typechecks and builds remain in the full graph; this does not cache test
results or change browser provisioning policy. Verification exercises unset,
false and true CI with empty and nonempty browser paths.

## Amendment: parallel files and one runner per heavy suite (2026-12-24)

Status: accepted (merged 2026-12-24 in
[#2190](https://github.com/risu729/kogane/pull/2190)).

risu asked on 2026-12-24 for faster pull request CI, by any means, so that pull
requests get through sooner. The suites had grown from 633 to 1,489 processor
cases since the decision above, and a pull request waited 14 to 19 minutes.

Decision:

- Every heavy Bun suite runs with `bun test --parallel`: one worker process per
  CPU, one file at a time in each. The hosted processor suite uses three shards
  of two workers, because each worker also drives a workerd process and more of
  them left some cases little room inside their deadline. A `wait_for` chain
  keeps two heavy suites from running at once in one graph, so a suite never
  shares its CPUs with another. The suites whose files share a workerd or a
  Chromium add `--no-isolate` (since 2026-12-24, after a hosted case that timed
  out also failed the five cases after it): with a fresh global per file, Bun
  kills those shared processes at the first timeout.
- Test stores start from a copy of a migrated database instead of applying every
  migration again ([ci.md](../ci.md#native-monorepo-tasks)). The template is
  built by the real migrations, through D1 for the processor and through
  `bun:sqlite` elsewhere, and tests compare a copy with a store migrated in
  place. The templates are files that the workers of one machine share, named by
  the digest of what built them; no hosted run hands one to the next.
- The remainder is split over four runners: `Repository`, and `Suite (app)`,
  `Suite (browser)` and `Suite (packages)`. `Checks` becomes a guard over them,
  like `Processor` over its shards, so the ruleset keeps its two names.
- The exact leaf-union guard, the coverage collection of every suite, all test
  deadlines and the absence of retries are unchanged.

The two-worker attempt of 2026-10-04 failed a storage deadline. It ran two
processor workers beside every other task of the graph on one runner; here a
heavy suite overlaps with light tasks at most.

Running only the tests a diff affects was considered and rejected again. Tests
read migrations, fixtures, documents, workflows and Worker configurations by
path, which an import graph (`bun test --changed`) does not see, so a change
could break a test that was not run. The full run now takes four to
five minutes, close to the CodeQL check, so selection would save little.

Consequences: a pull request uses seven runners instead of three, for less total
runner time, because each runner's CPUs are now busy. A case that starts a
runtime takes longer beside three others than alone, so new cases should stay
well inside their deadline. Measurements are in
[ci.md](../ci.md#waiting-time-baseline-and-limits).

## Amendment 2026-12-29: share local Processor CPUs with workerd

Status: proposed.

### Context

The complete local Processor task started four Bun workers on a four-CPU
machine. PRESTIA activity and statement cases sometimes exceeded five seconds,
as did unrelated SBI and ownership tests. The
[longer PRESTIA deadlines](https://github.com/risu729/kogane/pull/2466)
cover three cases. Each file worker still runs test code while also driving
workerd. The three hosted shards already use two workers apiece on four CPUs.

### Decision

For the unsharded Processor task, use half the available CPU count rounded
up. This leaves a single-CPU machine with one worker and follows the hosted
budget on a four-CPU machine. A fixed limit of two would leave more CPUs idle
on larger hosts. Increasing other deadlines would leave the same contention.

### Consequences and verification

This changes local file scheduling only. A run with little workerd activity
may take longer. Hosted tasks, file discovery, isolation, coverage, deadlines
and shard membership stay the same. The partition guard checks the complete
task and the three shard commands, and exercises discovery with two workers.
Check the rendered command with
`mise run --dry-run //services/processor:test`, then run
`mise run //services/processor:ci` on the same machine.
