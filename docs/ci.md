# Continuous integration

`hk check --all` is the complete local verification entrypoint. It runs lint
and formatting checks, repository guards, Knip, every workspace's typechecks,
tests and builds, and every Worker dry run. GitHub Actions runs the same full
coverage as a guarded native partition union across seven validation runners.
The required statuses are `Checks` and `Processor`.

The optional `Audit mise tools` job runs on PRs that change mise TOML
files, `mise.lock` or the audit workflow, on every push to `main`, daily
and on manual dispatch. It checks supported project tools against
OSV across the monorepo. Review warnings and code scanning alerts when
adding or updating tools. Findings do not block merging. An incomplete
audit fails the job.

**mise is the only task runner.** No `package.json` carries a `scripts` field.
Tools are pinned in `mise.toml` and `mise.lock`; native mise monorepo tasks own
commands and their dependencies. hk decides which checks and fixes to run.
GitHub Actions provides the runner, permissions, triggers and result reporting.

## Local commands

```sh
mise trust
mise install                         # pinned tools and, outside CI, the hk pre-commit hook
mise run install                     # frozen workspace dependencies
mise exec -- hk check --all --no-fail-fast
mise run check                       # the same complete check
mise run verify                      # compatibility alias for check
mise run //services/app:ci            # one workspace
mise run fix                         # apply available lint/format fixes
```

`check` is read-only with respect to source formatting. It does generate Worker
types and local build/test outputs, and may download pinned dependencies or the
locked Playwright browser when absent. It does not run collectors, bank logins,
credential synchronization, backfills or deployments, and needs no production
credentials. `fix` intentionally changes source files. The pre-commit hook runs
only the shared lint/format steps on staged files, with unstaged work stashed;
it does not run the full test/build graph on every commit.

Plain `hk check` runs the repository verification graph even with no selected
files; hk's usual file selection still applies to file-based linters. Use
`--all` for the complete lint scan. `--no-fail-fast` collects remaining hk
failures, and the repository step uses `mise run --continue-on-error checks`
so independent workspace failures are collected too. A failed prerequisite
still prevents its dependent task from running.

The full suite runs on Linux in CI. Shell tests require GNU tools and Bash.
Frontend tests require the built client and Chromium: `CHROMIUM_PATH` selects
an installed executable locally, and the workspace browser task supplies the
locked Playwright Chromium in CI. Wrangler telemetry is disabled in CI.

The [2027-01-01 testing record](research/testing-2027-01-01/README.md)
links the regression tests to the failures they reproduced and records
the bounds and results of the separate local experiments.

### Money display and mutation testing

The [money oracle](../packages/parsers/test/money.oracle.test.ts) runs in the
normal parser suite. It checks exact minor units against BigInt division and
remainder with independent digit grouping, and enumerates literal fallbacks.
One calibration deliberately rounds an integer through a JavaScript number.
The check must reject the lost cent.

Run a separate local mutation check with the pinned TanStack Oracles CLI.

```sh
mise run //packages/parsers:money-gaps -- --seed 729
```

This runs the oracle against modified copies of
[`src/money.ts`](../packages/parsers/src/money.ts). Read the printed
`summary.md` even on exit zero. A completed run can have gaps. Compare the
changed behavior with the contract before adding a case. For example, taking
an empty fraction at the end of a yen amount still prints exactly the same
digits. The report is local and has no CI threshold.

## One Bun workspace

The root `package.json` defines `apps/*`, `services/*`, `packages/*`,
`experiments/*`, with one root `bun.lock`. `bunfig.toml` selects the isolated
linker. Each workspace declares its direct imports and retains its own pinned
TypeScript, Wrangler and other dependencies. Workspace tasks invoke
`./node_modules/.bin/<binary>` from that workspace; root tooling comes from root
`node_modules/.bin` on mise's PATH. No task uses an `npx` or `bunx` fallback.

The root `bun` deps provider uses `bun install --frozen-lockfile`. Its automatic
freshness check runs before mise tasks and `mise exec` when a source manifest,
lockfile or install configuration changed, or the declared output is missing.
`mise deps --explain bun` explains that decision; `mise deps --force bun`
repairs an installation. This is dependency preparation, not a second task
runner. [The dependency ledger](../infra/dependency-resolution.md) records
resolution.

The collector containers have their own frozen npm installs and workspace-local
build contexts.

## Native monorepo tasks

The root declares `monorepo_root = true` and `[monorepo].config_roots` globs.
Each workspace owns a `mise.toml` with local task names such as `ci`, `test`,
`typecheck`, `build`, `types`, `bundle` and `dry-run`. Its directory is the
working directory automatically; root-qualified references make cross-workspace
dependencies explicit.

```sh
mise tasks ls --all                   # discover every workspace task
mise run //apps/web:test
mise run //services/processor:ci
mise run //packages/domain:typecheck
mise run dry-run                      # every validated Worker configuration
```

Local `checks` composes `ci:workspaces` and `dry-run` in one native graph.
`ci:workspaces` includes `ci:root` and every workspace `ci` task. The complete
processor suite runs every file with half the available CPUs as Bun workers,
rounded up. Shared type/client preparation runs once. Docker-building dry-run
bodies wait for selected workspace checks. Standalone deployment validation
does not select CI tests. Native `wait_for` only orders tasks already selected.

The heavy suites are `services/app`, `apps/web`,
`experiments/observation-pipeline-local`, `packages/application`,
`packages/read-model`, `packages/storage-d1` and the processor. Each can occupy
every CPU, so `wait_for` runs them one after another in that order when a graph
selects several. A failed suite does not stop the next one.

Hosted CI uses seven validation runners:

- `Repository` runs every hk lint step and native `ci:remainder`: the repository
  guards, the light workspaces, every typecheck of the packages and the
  processor, and the Worker dry runs.
- `Suite (app)`, `Suite (browser)` and `Suite (packages)` run native
  `ci:suite:app`, `ci:suite:browser` and `ci:suite:packages`: the full `test`
  tasks of the heavy workspaces.
- `Processor (1/3)` to `Processor (3/3)` run native Bun `--shard=1/3` to
  `--shard=3/3`. Bun discovers all default test files, sorts paths, and
  distributes them by index modulo three.

There are no changed-path filters, test-name selectors, retries or new test
exclusions. [ADR 0038](adr/0038-shared-verification-preparation.md) records why
a pull request does not run only the tests its diff affects.

On four CPUs, `bun test --parallel` starts four file workers with the
workspace's preload. Each Processor worker also drives a workerd process. With
four workers on four CPUs one hosted case took 4.9 s of its default 5 s
deadline, and local SBI and ownership cases exceeded it. Hosted Processor shards
run two workers. The complete local Processor task uses `ceil(num_cpus() / 2)`,
so on four CPUs it also uses two workers. The cases of one file still run one
after another. Bun collects one coverage report over all workers.

`--parallel` implies `--isolate`: every file gets a fresh global and module
registry, so a file cannot depend on another file having run before it, and a
value memoized in a module is computed again by each file. The suites whose
files share a workerd or a Chromium across cases (the processor, `apps/web` and
`experiments/observation-pipeline-local`) pass `--no-isolate`: the files one
worker runs share its global, as all files did when one process ran the suite.
With `--isolate`, Bun 1.4.4 also kills at a timeout the processes a file started
while it loaded, so one slow case failed every later case of its file (below).
The cost of the shared global: when a case times out before it restores a fake
clock or a spy, later files of that worker can still see it. A green run is
not affected.

`ci:remainder:workspaces` lists the workspaces of the `Repository` job, and the
Docker dry-run bodies wait for them. A new workspace or executable CI leaf must
also be accounted for in the hosted partition; a root guard compares the exact
executable leaf union with local `checks` and fails on omitted or extra leaves.
It also fails when two runners would execute the same `test` task, or when a
suite's `partition` in `mise-tasks/_lib/coverage-suites.json` is not the runner
that executes it. It treats the three native processor shards as the complete
processor test leaf and tests Bun's discovery/disjoint union on an executed
fixture, including every default suffix and ignored paths.

The local command remains `mise exec -- hk check --all --no-fail-fast`. Hosted
`Repository` replaces hk's repository step with the guarded native remainder and
adds `--profile ci`, so arbitre looks up actions online, and
`--github-annotations`, so hk's findings show on the PR and in the job summary;
the ruleset requires one guard for that job and the suites, and another for the
shards. Matrix fail-fast is disabled so one failing job does not cancel the
others.
Unexpected skipped/cancelled results fail the required gate. The workflow caps
native mise concurrency at four on the documented four-CPU public Ubuntu runner,
where a heavy suite of the other jobs also starts four test workers.

The processor tests read Miniflare's synchronous Node-side proxy through
`services/processor/test/miniflare-sync-proxy.ts`, preloaded by
`services/processor/bunfig.toml`: under that load Miniflare's blocked caller
could read its port before the helper thread's reply was on it, and that one
early read failed every later call of the file. The same preload also restores
Miniflare's locked npm Undici implementation through
`services/processor/test/miniflare-http-proxy.ts`. Bun's built-in Undici fetch
ignores its dispatcher, bypassing Miniflare's per-runtime connection ownership,
original-URL routing and `reset = true` connection closure. Regression tests
verify routing, closure and R2 usability after a separate runtime is disposed.
This restores Miniflare's transport contract without retries or changed test
deadlines. The change affects the test process only.

The helper thread of the synchronous proxy still sends with Bun's own `fetch`,
which keeps the connection for its next call. The runtime closes a connection
after 15 idle seconds (5 in the Miniflare of 2026-11), and a call sent in the
millisecond of that close failed with `ECONNRESET`
([#1337](https://github.com/risu729/kogane/issues/1337)).
`miniflare-sync-proxy.ts` therefore makes each such call ask for a connection of
its own. No call is sent twice.

D1 bindings obtained through `getD1Database` also pass through
`services/processor/test/miniflare-d1-lifetime.ts`. The wrapper retains the
native receiver, method and argument references until each call settles,
including rejection, then releases them. Its reference snapshot also keeps
ordinary array elements alive if a caller mutates the array after the call.
It neither invokes array accessors nor traverses arbitrary argument objects;
stubs produced only by accessors are outside this temporary guard's scope.
Synchronous `prepare`, `bind` and `withSession` results keep the same guard;
native metadata, async results, SQL and error values are forwarded unchanged.
R2 and bindings read through arbitrary `getBindings` calls are not wrapped.
`experiments/d1-conformance` runs D1 batches on Miniflare too and preloads the
same guards from its own `bunfig.toml`.

This addresses the missing-heap-address failure tracked by
[issue 1049](https://github.com/risu729/kogane/issues/1049) and upstream
[workers-sdk issue 16230](https://github.com/cloudflare/workers-sdk/issues/16230).
The native regression pins the proxy protocol to Miniflare
`5.20260831.0-alpha`: a per-instance transport gate delays only a serialized
async batch CALL while allowing finalizer FREE requests through. Forced GC
must make the unguarded control fail in Native revival before the guarded
call can pass the same window; failure to induce the control fails the test.
Success, rejection, synchronous outcomes, detached calls, mutable arrays and
cleanup are also checked independently. No operation is retried and existing
test deadlines are unchanged.

When a case times out, Bun's test runner sends SIGTERM to every child process a
hook or a case of the file spawned (it prints `killed 1 dangling process`) and
leaves the ones spawned while the module loaded, unless the run isolates its
files (`--isolate`, or `--parallel` without `--no-isolate`): then it kills those
too. `services/processor/test/bun-timeout-kill.test.ts` pins all of this on a
fixture, and `mise-tasks/_lib/ci-partitions.test.ts` requires `--no-isolate` of
every parallel suite that uses a `settledTest()`. A
Miniflare started in `beforeAll` is such a process, so one timeout kills its
workerd: the timed-out case's request fails with `ECONNRESET` and every later
case of the file with `ECONNREFUSED`. The timed-out case's body also keeps
running against the shared store while later cases read it. Every processor test
file that shares one Miniflare across its cases, but the one named below,
therefore starts it while the module loads (a top-level `await`; `startPipeline`
also bundles the Worker and applies the schema there), keeps its seeding and any
schema setup of its own in `beforeAll`, disposes it in `afterAll`, and declares
its cases with `settledTest()` from `services/processor/test/support/settle.ts`.
That `test` keeps each case's body, and its `afterEach` waits for the body to
settle before the next case begins, so a timeout fails that case alone. The hook
prints a rejection that arrives after the timeout, which Bun 1.5 no longer
reports by itself. The wait is bounded by
`afterEach`'s default 5 s deadline: a body that has not settled by then fails
its case at the hook and goes on running while the next case reads the store.
`settledTest()` refuses `test.concurrent`, since it keeps one body at a time;
`services/processor/test/settled-test.test.ts` pins its behaviour on a fixture.
A nested `describe` runs its own `afterEach` before the file's hooks. If it
closes a store, register a local `const test = settledTest()` inside the
group before that cleanup, as the EPOS group in `login-notice.test.ts` does.
A worker loads, runs and finishes one test file before it loads the next, so a
runtime started at load is disposed before that worker's next file starts its
own. Files
that start a runtime per case, in `beforeEach` or in the case itself
(`unit-scope.test.ts`, `sbi-supplemental-snapshot-compatibility.test.ts`, the
card purchase worlds), lose only that case's runtime at a timeout.
`miniflare-d1-lifetime.test.ts` still starts its two runtimes in `beforeAll`;
only its last case reads them.

A Chromium launched in `beforeAll` is such a process too: one timeout killed
it, and every later case of the file failed to open a page (`Target page,
context or browser has been closed`). The browser tests of `apps/web` and
`experiments/observation-pipeline-local`, and
`experiments/st-george-automation/test/probe.test.ts`, therefore launch their
one Chromium while the module loads (a top-level `await`). Where `describe.if`
guards the suite, the launch runs only when the suite will: a suite skipped for
a missing build or Chromium launches nothing. The probe has no such guard and
always launches; it keeps a failed launch and rethrows it in its browser
suite's `beforeAll`, so a missing Chromium fails that suite alone, as it did
before, and the probe's route cases still run. Their local server and seeding
stay in `beforeAll`, the browser is closed in `afterAll`, and their cases are
declared with `settledTest()` from `apps/web/test/settle.ts`. That `test`
keeps each case's body, and its `afterEach` waits for the body to settle before
the next case begins, so a timeout fails that case alone. The hook prints a
rejection that arrives after the timeout, which Bun 1.5 no longer reports by
itself. The wait is bounded by `afterEach`'s
default 5 s deadline: a body that has not settled by then fails its case at the
hook and goes on driving the browser while the next case runs.
`activity-semantics.browser.test.ts` and `synthetic-display.browser.test.ts`
launch Chromium inside their only case, which a timeout fails alone.
A worker of `bun test --parallel` loads and runs one file at a time, and each
file closes its browser before the worker's next one loads, so a run holds at
most one Chromium per worker. The `apps/web` and
`experiments/observation-pipeline-local` suites wait for each other; the
St.George probe is one more, so at most five are alive at once on a four-CPU
runner.

hk's `repository` check invokes this graph, never `check` or `verify`, avoiding
recursion. Selected root aliases for old operational `<short>:<verb>` names keep
the deployment ledger and existing operational instructions working. Workspace
checks use native names; `ci:<short>` aliases are not retained. New code and
docs should use `//<workspace>:<task>`.

Test schema setup batches the statements of each migration file through D1 using
`services/processor/test/migration-setup.ts`, preserving order and file
boundaries. Sending the growing CORE schema statement by statement took about
26–28 seconds before worker bundling and fixture work, breaching existing
30-second hooks; per-file batches reduced the measured setup to about 7–9
seconds. Native differential tests compare complete schema and seeded data,
foreign keys, append-only trigger refusal and a failed file's rollback. Explicit
upgrade tests still choose the migration subset and apply later files at their
own boundary. Production migrations, statement text and existing hook deadlines
are not changed.

Most processor files need the same schema, so they start their Miniflare with
`startMigratedMiniflare()` from `services/processor/test/migrated-miniflare.ts`.
The first caller of a list of migration files applies it through D1 as above and
keeps the resulting SQLite files under
`services/processor/node_modules/.cache/migrated-miniflare/`; every later store
with the same list starts from a copy (about 0.2 instead of 3 seconds). The
cache key is the text of the statements and the Miniflare version, so a changed
migration builds a new template. A template holds the schema and what the
migrations insert, never a test's rows, and each store has its own copy.
`migration-setup.test.ts` compares a copied store with one migrated in place:
schema, rows, enforced constraints, and that writing to one store leaves the
next one empty. A database that is not named in the second argument starts
empty.

The `bun:sqlite` suites do the same with
`packages/storage-d1/test/migrated-sqlite.ts`, whose images live in
`packages/storage-d1/node_modules/.cache/migrated-sqlite/`. `fullCoreDatabase()`
and `coreDatabase()` in `packages/storage-d1/test/sqlite.ts`, and
`migratedDatabase()` in `packages/read-model/test/schema-template.ts`, return a
copy. The two whole schemas are read while the module loads, so their one build
on a new machine never runs inside a case's deadline; `coreDatabase()` with
another range builds on its first call.

Both caches are safe to delete. Hosted runners start without them.

The Vpass credit-snapshot pipeline fixture fixes the clock separately for each
collection and restores it afterward. Its captured timestamps must precede the
fixed dated-state query cutoff, independent of the day CI runs.

`ci:root` owns manifest/task coverage, repository tests, import-boundary checks
and Knip, including hosted partition coverage. Root `bundle` and `dry-run`
compose workspace tasks. Deployable Workers' bundle locations stay aligned with
`infra/deploy-order.json`.

Automation tasks under `mise-tasks/automation/` call tested implementation
modules in `mise-tasks/_lib/ci/`. Release workflows use these mise tasks;
GitHub-specific triggers, permissions, credential scopes and upload actions
remain in workflow YAML. See [CI/CD automation](ci-cd.md) for their safeguards.
Operational tasks are not dependencies of the check graph.

## Adding a workspace

1. Add its `package.json` without `scripts` under a root Bun workspace glob,
   declaring every direct dependency, and update the root lockfile.
2. Add a workspace `mise.toml` under the matching monorepo config-root glob.
   Declare a `ci` aggregate with its typechecks, tests and required builds.
3. Use `//<workspace>:<task>` for dependencies, including cross-workspace ones.
4. Add the workspace to `ci:remainder:workspaces`. If its tests are heavy, list
   its other `ci` tasks there instead and add its `test` task to a
   `ci:suite:<name>` task, a value of the `suites` matrix in `ci.yml`. The exact
   union guard rejects omissions.
5. For a Worker, list each deployable configuration in `infra/workers-ci.json`
   and provide a `dry-run` task for those same configurations. Record any
   build preparation dependency in the task graph. Configurations that cannot
   be dry-run must be explicitly excluded in the ledger with a reason.

The manifest guard checks task discovery, workspace coverage, runnable `ci`
tasks, deployment dry-run coverage, tracked Wrangler configurations, untracked
Wrangler types output and the ban on package scripts. A workspace is not
silently omitted because someone forgot to add another Actions matrix row or
root task-file include.

The guard also checks that a test task which lists its files or a shell glob
(`bun test test/a.test.ts …`, `bun test ./test/*.test.ts`, `node --test …`)
leaves no test file in the directory they name, or below it, that no `bun test`
or `node --test` command of the local `checks` graph runs. A test file is a name
Bun runs by default (`*.test.ts`, `*_spec.mjs` and the like) or a Node runner
file (`*.node.mjs`, `*.node-test.mjs`); helpers and fixtures with other names
are not checked. Vitest `include` patterns are not read, so a file that only
Vitest runs is reported if a list or glob names its directory; today the Vitest
suites live in directories no list names (`worker-test/`, and
`services/app/test/` and `packages/parsers/test/` through Vitest's default
include).

## Checks and coverage

- Oxlint, Oxfmt, Tombi and ryl check source and configuration.
  Use Oxfmt's default trailing commas for Wrangler JSONC too (owner,
  2026-12-20 14:52 UTC). The resource identity tests hash the raw files.
  When formatting changes, verify the parsed values and review the byte
  differences before updating only the affected expected digests.
- rumdl checks and formats Markdown. It rewraps prose at its default 80
  columns (owner, 2026-12-09 21:49 UTC); code blocks, headings and code spans
  may run longer. `mise fmt` formats the root `mise.toml`, `hk validate` and
  `pkl format` check `hk.pkl`, and `mise task validate` checks the task graph.
- arbitre (`--profile pedantic`, with ShellCheck for `run:` scripts) checks
  workflow syntax, permissions, shell code and unsafe workflow patterns. It
  looks up upstream actions online (`--online`) only in CI, where the hk check
  runs with `--profile ci` and the job token; locally and in the pre-commit hook
  it runs offline. gh-actions-lock checks that
  `.github/workflows/actions.lock` records the commit of every action tag the
  workflows use.
- ShellCheck and shfmt check and format the shell scripts: `*.sh` files and
  extensionless bash scripts such as `mise-tasks/automation/*`. Hadolint checks
  the Dockerfiles.
- Ruff checks Python without executing probes; the whole repo-checks
  `hygiene` group covers whitespace, line endings, byte-order marks,
  smart quotes, merge markers, case conflicts, symlinks, submodules and
  shebangs matching executable bits in both directions. One synthetic bank
  page in the St.George experiment test keeps its curly apostrophes and is
  excluded from the smart-quote check.
- Repository guards cover manifests, task coverage, infrastructure ledgers,
  Renovate configuration, shared GitHub API pagination, release decisions,
  publication gates and import boundaries. `tests/log-hygiene.test.ts`
  keeps exception text out of log calls: across the deployed sources of every
  service (`src/` and `container/`) and every package under `packages/`, no
  log call reads an exception's `.message` or `.stack`, stringifies an error
  or passes the error itself (except to a local wrapper the guard lists,
  which reduces it to a closed field); no source reads `.stack`; and every
  `.message` read is listed in the guard with the reason it is safe. The scan
  is textual, so it proves the call sites, not every value a sanitized field
  can hold. It does not cover an exception that escapes a Worker handler,
  which the runtime records with its message.
- Knip checks unlisted dependencies and unresolved imports as build failures.
  Its broader unused-code report remains advisory because static analysis
  cannot prove every runtime entrypoint. The report and policy are documented
  in [unused-code analysis](unused-report.md).
- Every workspace `ci` task runs its declared type generation, typechecks,
  tests and builds. The `types` task writes Wrangler's
  `worker-configuration.d.ts`, which git ignores in every Worker workspace; the
  manifest guard fails when any copy is tracked, because a committed one drifts
  with the next Wrangler or workerd update and every check run would rewrite
  it. Container checks use frozen installs; syntax-only probes remain
  syntax-only rather than executing live infrastructure experiments.
- Worker `dry-run` tasks use each workspace's pinned Wrangler, never upload
  code and require no Cloudflare account id or API token.

Evidence under `data/`, parser fixtures, stored patches and generated Worker
declarations are excluded from hk formatting. Their exact bytes remain intact.
Tests use synthetic inputs and local emulators. Dependency and browser/tool
installation still needs network access.

## Jobs and the required merge guard

| job                         | responsibility                                                                   |
| --------------------------- | -------------------------------------------------------------------------------- |
| `Repository`                | Every hk linter and the native remainder with the Worker dry runs                |
| `Suite (app)`               | The `services/app` Workers suite                                                 |
| `Suite (browser)`           | The `apps/web`, local observation pipeline and St.George automation suites       |
| `Suite (packages)`          | The `application`, `read-model` and `storage-d1` package suites                  |
| `Checks`                    | Fail if `Repository` or a suite fails, times out or unexpectedly skips           |
| `Processor (1/3)` to `(3/3)` | One native processor file shard each |
| `Processor`                 | Fail if the processor matrix fails, times out or unexpectedly skips              |
| `Generate Actions Timeline` | Publish the run timeline                                                         |

The workflow runs for every pull request and every push to `main`, including
documentation-only changes, and supports manual/reusable invocation. It has no
path filters: skipping the entire workflow would leave a required check pending.
Each test task runs on one runner; only preparation (checkout, tools,
dependencies, generated types and the built web client) repeats. The same
complete partition union runs on `main` and pull requests. More runners shorten
the wait and add runner time, so compare summed job durations as well as elapsed
time before claiming a benefit.

The `Checks` and `Processor` guards skip on success. Inspect `Repository`, the
suites and the shards when reviewing a run. A cancelled workflow can cancel the
guard itself. Successful CI on a push to this repository's `main` can start the
separate release workflow; a pull request check never gains production
credentials.

The model follows the official [hk CI guide](https://hk.jdx.dev/ci.html) and
[mise monorepo tasks](https://mise.jdx.dev/tasks/monorepo.html).

## Waiting-time baseline and limits

The measurements in this table are from 2026-10-04. Processor durations are Bun
suite elapsed times; summed job durations include the required gate and
timeline.

| Run                                                                              | Result | Checks seconds | Processor seconds | Processor tests/files | Sum job seconds |
| -------------------------------------------------------------------------------- | ------ | -------------: | ----------------: | --------------------- | --------------: |
| [PR #417](https://github.com/risu729/kogane/actions/runs/37178388756)            | Passed |            632 |            510.00 | 607/64                |             641 |
| [Recent main](https://github.com/risu729/kogane/actions/runs/37179821065)        | Passed |            617 |            492.52 | 616/66                |             623 |
| [Direct base](https://github.com/risu729/kogane/actions/runs/37180511042)        | Passed |            967 |            809.90 | 616/66                |             976 |
| [Two file workers](https://github.com/risu729/kogane/actions/runs/37180913140)   | Failed |            746 |            651.36 | 633/68                |             752 |
| [Serial](https://github.com/risu729/kogane/actions/runs/37181978822)             | Failed |            963 |            877.45 | 633/68                |             971 |
| [Later Docker phase](https://github.com/risu729/kogane/actions/runs/37183370112) | Failed |          1,010 |            870.83 | 633/68                |           1,017 |

The existing opt-in benchmark contributes one skip in every run. The latest
processor suite passed all other 632 cases. Its sole graph failure was the
existing storage identity comparison's 2,000-row case (30.45 seconds against
its unchanged 30-second deadline), before Docker began. A separate fixture
investigation identified repeated SQLite compilation in seeding: statement
reuse preserves all SQL/values/order/migrations/assertions and removes that
setup cost. Existing deadlines remain unchanged.

Shared preparation reduced launches from 38 Worker type commands/four client
builds to 19/three. That structural improvement did not establish shorter
waiting or reliable validation on one runner. Count the original execution
output; hk repeats failed-step output in its final diagnostics. Direct base's
unchanged suite was itself much slower than recent main, demonstrating timing
variation.

The first partitioned design (2026-10-04) ran the complete remainder on one
runner and two serial processor shards on two others.

By 2026-12-24 the suites had grown to 1,489 processor cases in 178 files. Two
causes stood out: the runners had four CPUs but each suite ran one file at a
time, and every processor file spent about three seconds applying the same
migrations. [#2190](https://github.com/risu729/kogane/pull/2190) runs the files
in parallel, copies migrated stores and gives the heavy suites their own
runners. The first row is the range of the 12 latest successful runs before it,
the second that of three successful runs of the change; elapsed is from the
first job's start to the last one's end, without the timeline job.

| Runs                                                                                                                                                                                                                            | Elapsed seconds | Sum job seconds |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------: | --------------: |
| Before (12 runs)                                                                                                                                                                                                                |       820-1,121 |     2,199-2,616 |
| #2190: [four workers per shard](https://github.com/risu729/kogane/actions/runs/51588699259), [three](https://github.com/risu729/kogane/actions/runs/51593541358), [three shards of two](https://github.com/risu729/kogane/actions/runs/51595602212) |         244-318 |     1,371-1,884 |

With the elapsed time near that of the CodeQL check, splitting further would
mostly add setup time.

These times are for a run whose jobs start at once. When many pull requests push
together, jobs wait for a free runner instead. On 2026-12-24 from 14:36 to 14:56
UTC, samples of the jobs API every four minutes showed 16 to 25 of this
repository's jobs running and 29 to 38 created but not started. GitHub limits
[concurrent jobs by plan](https://docs.github.com/en/actions/reference/limits).
Then the sum of job seconds decides how many pull requests get through, so a
split that adds more setup time than it saves makes the queue longer.

The browser suites install Chromium and one Japanese font, and nothing through
apt. The hosted runner image already has the libraries Chromium needs;
`playwright install --with-deps` only added fonts and upgraded Pango. In the
first main run after #2190 the Ubuntu mirror sent those 22 MB at 19 kB/s, so
`Suite (browser)` took 24 minutes instead of four to five, and main CI and the
release waited for it. The image has no Japanese font. Without one,
Japanese text draws as missing-glyph boxes, which can be narrower than the real
characters, and the overflow assertions then catch less. So
`//apps/web:browser` downloads Noto Sans JP from a tag, checks its SHA-256 and
fails when Fontconfig does not choose it for Japanese. It asks GitHub's raw host
first and jsDelivr's copy of the same tag second: on 2026-12-25 the raw host
answered 503 for longer than the retries lasted and failed a pull request's CI.

[Standard public Ubuntu runners](https://docs.github.com/en/actions/reference/runners/github-hosted-runners)
provide four CPUs and 16 GB RAM; this repository is public. Mise defaults to
[eight concurrent tasks](https://mise.jdx.dev/configuration/settings.html#jobs),
so CI explicitly uses four. Hosted durations vary between runs of the same
commit, so compare several. CodeQL, signature verification, release gates and
merged-result validation remain in force.

## Native test coverage

Hosted validation collects native Bun text/LCOV and Vitest/Istanbul reports.
Vitest suites on Node and in workerd have separate runtime identities.
The native shard union and required checks stay the same. Each report records
the suite, runtime, shard, checkout SHA and attempt. Failed or missing
collections stay failures. No numerical threshold
or merged repository rate is enforced. See [Test coverage](coverage.md) for
scopes, limitations, artifacts and the separate full Processor baseline, which
still runs one file at a time.
