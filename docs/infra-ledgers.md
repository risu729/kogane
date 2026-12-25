# Infrastructure ledgers

`infra/` holds the ledgers the reorganisation is measured against: what runtime
resources exist, what the CORE schema is, what every package resolves its
dependencies to, and what must never be deleted. Unified plan U01 (gate G0);
chapters 04, 06, 07 §1 and §6, 15 §4–§5.

They exist because the next work items move directories. A move must not change
a Worker name, a Durable Object class or migration tag, an R2 bucket, a Queue, a
cron, an Email route or a D1 id, and it must not quietly change which dependency
version a package resolves to or which tables are considered safe to drop. A
ledger nobody checks drifts, so two of the four are asserted by tests that
regenerate them and compare.

## The files

| file                                                           | what it records                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | kept honest by                                                   |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `infra/resources.json`                                         | Machine ledger of every `wrangler*.jsonc` under `apps/`, `experiments/` and `services/`: Worker name, config path, D1/R2/KV bindings, Queue producers and consumers, Durable Object classes and migration tags, containers, browser and VPC bindings, service bindings, identity tokens (binding and audience), crons, `email()` handlers, asset directories, var and required-secret **names**, plus each directory's plan disposition and its live status, and the plan rows already executed (what a retired or moved directory became, and the commit that last carried it) | `scripts/resource-ledger.test.ts`                                |
| `infra/resources.md`                                           | The same content, readable: summary tables for D1, R2, Queues, DO classes and crons, then a section per directory                                                                                                                                                                                                                                                                                                                                                                                                                       | same test (exact text comparison)                                |
| `infra/schema/core-ledger.json`                                | Machine ledger of the CORE schema produced by applying every migration in `packages/storage-d1/migrations/core` to `bun:sqlite`: tables with columns, primary keys, foreign keys, indexes, triggers, `STRICT` and `WITHOUT ROWID` flags; views; triggers; indexes; per-migration statement counts and the tables each top-level `INSERT` or `REPLACE` writes, including one behind a `WITH`                                                                                                                                             | `scripts/core-schema-ledger.test.ts`                             |
| `infra/schema/core-ledger.md`                                  | The same content, readable: the 04 §2 classification per table with its `*_no_update` / `*_no_delete` guards, and the list of migrations that write rows                                                                                                                                                                                                                                                                                                                                                                                | same test (exact text comparison)                                |
| `infra/schema/read-ledger.json`, `infra/schema/read-ledger.md` | The READ schema ledger, built the same way from `packages/storage-d1/migrations/read`                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `scripts/core-schema-ledger.test.ts`                             |
| `infra/dependency-resolution.md`                               | Declared ranges and resolved versions per workspace from the root `bun.lock` (each npm-managed `container/` image from its own `package-lock.json`), the dependencies that resolve to more than one version, a closure digest per package, and the note on the U03 lockfile merge                                                                                                                                                                                                                                                       | snapshot; regenerate on demand                                   |
| `infra/protection.md`                                          | The retention ledger: what must never be deleted, what may be rebuilt inside READ only, the D1 Time Travel and export runbook, the R2 rules, and the G0 acceptance-test mapping                                                                                                                                                                                                                                                                                                                                                         | prose; the rows it points at are asserted by the two tests above |

## Regenerating

```sh
mise run ledger:resources   # infra/resources.json, infra/resources.md
mise run ledger:schema      # infra/schema/core-ledger.{json,md}, infra/schema/read-ledger.{json,md}
mise run ledger:deps        # infra/dependency-resolution.md
```

The generators own the exact bytes of the seven generated files, so `hk.pkl`
excludes the JSON files from Oxfmt and the Markdown files from rumdl:
regenerating is enough, there is no second formatting step, and the tests can
compare byte for byte instead of structurally. A new generated ledger has to be
added to those ignore lists deliberately.

The generators keep their bodies under `scripts/`; the three tasks above are
their only entry points (decision D4). Their test suites run in
`mise run ci:root`, which the shared hk verification graph invokes: the
`root:test` task runs the `scripts/` and `mise-tasks/_lib/` directories rather
than a list, so a new ledger suite joins CI by existing.

## What the tests actually enforce

`scripts/resource-ledger.test.ts`

- the committed JSON equals a fresh read of every config, and the committed
  markdown equals a fresh render — so editing a wrangler config without
  regenerating fails CI (G0-06);
- every wrangler config tracked by git appears in the ledger, and every
  `apps/*`, `experiments/*` and `services/*` directory carries a disposition — a
  new directory or a new config cannot be invisible. A directory the plan
  retires or moves leaves the disposition map and joins `completedDispositions`,
  which records what it became, the commit that last carried its code and the
  live-resource check that allowed the row to be executed (G0-12);
- no config declares a resource-bearing key the generator does not extract, so
  adding a new binding type (KV, Vectorize, Workflows, `send_email`, …) forces
  the ledger to grow with it;
- every Durable Object class has a migration tag or an explicit sqlite export
  (G0-07);
- the live workers and buckets of the recorded account inventory are all
  accounted for, and a directory is marked live exactly when one of its configs
  names a live Worker or bucket (G0-12);
- the promoted collectors declare exactly the identities they declared before
  their directories moved, and no Worker config was added, dropped or renamed by
  a move (G0-06, G0-07, G5-15).

### The frozen identity lines

The ledger is keyed by directory, so on its own it cannot answer the question
chapter 11 §4 asks of a directory move: did the move rename infrastructure?
`resourceIdentityLines` renders each Wrangler config as one line that contains
no directory at all — Worker name, the config's file name, crons, Queues, R2
buckets, D1 ids, Durable Object bindings, migration tags and storage,
containers, the browser/VPC/service bindings, identity tokens, var and secret
**names**, and the SHA-256 of the config file itself. The digest is what closes
the gap the name-only fields leave: a change to a `vars` value or to any key the
generator does not extract yet still moves the line.

`scripts/resource-ledger.test.ts` holds the twelve collector lines exactly as
they read on `origin/main` at `d096178`, the commit before U04 promoted
`poc/<source>-worker` to `services/collector-<source>`, together with the
Worker-name/config-name pairs of the 23 configs it still lists. Those constants
are a record of the past, not a generated file: they are never regenerated to
make a test pass. A U09-style change that deliberately adds a binding or a var
to a collector updates the affected lines in the same commit that adds it, and
the diff then says which resource identity changed and why.

### What is deliberately not covered

`packages/parsers/src/parsers/*.ts` keeps provenance comments naming the
collectors' old `poc/` paths. A parser's `code_digest` covers its bytes,
migration 0028 refuses the same parser name and version with a different digest,
and re-wording a comment would therefore re-identify a deployed release. The
comments stay until a parser release is bumped for a real reason.

`scripts/core-schema-ledger.test.ts`

- the committed JSON and markdown equal a fresh dump of the migrations, so a new
  migration must update the ledger;
- every table the migrations create has a classification and the classification
  map has no stale names — a new table cannot fall outside the retention
  decision (G0-01);
- the `unclassified-keep` and `read-candidate` sets are asserted by name, so
  nothing slides from "kept" to "may be dropped" without the diff showing it;
- every table is `STRICT`, and the append-only `*_no_update` / `*_no_delete`
  guards of the evidence, observation and publication tables are still there; no
  trigger with a `WHEN` clause is counted as such a guard;
- the statement splitter round-trips: replaying each split statement rebuilds
  the same set of schema objects, which is what makes the seed/backfill
  inventory of 06 §1 trustworthy.

`scripts/dependency-ledger.test.ts`

- the migration note has exactly one home, and the linter rejects a duplicate
  top-level declaration, so a merge that re-adds it cannot land quietly (U15);
- a root `bun.lock` that is missing, unreadable, not JSONC, or lacks its
  `workspaces` or its `packages` map stops `mise run ledger:deps` with a
  non-zero exit and writes nothing. "No lockfile" in the ledger therefore only
  means a directory the root lockfile does not cover and whose own
  `package-lock.json` is absent, unreadable or does not parse.

## Reading the classification

Chapter 04 §2 splits the CORE tables four ways, and
`infra/schema/core-ledger.md` uses the same four labels:

- `core-keep` — history and evidence that stays in CORE. Past parse results are
  not a cache.
- `read-candidate` — named by 04 §2 as moving to READ in U11 (or U16 for the
  second stage). No CORE table carries it today:
  `scripts/core-schema-ledger.test.ts` asserts the set is empty.
- `operational-mutable` — job, replay, work-item and lane state. Rows are
  mutable by design; the tables stay in CORE until checkpoints and intake are
  separated. The bounded bookkeeping tables belong here too: the scan cursors,
  and `processor_lane_ticks` (0049), whose rows are written once and pruned to
  the latest day per lane — so it carries a `*_no_update` guard but no
  `*_no_delete` guard, and is not append-only.
- `unclassified-keep` — not named by 04 §2. The chapter's own rule is that the
  default is to keep them, so they are protected until somebody classifies them
  on purpose.

A separate `appendOnly` flag per table is derived from the triggers rather than
from the label, so the ledger reports the schema's actual mutability instead of
an intention. A `*_no_update` or `*_no_delete` trigger counts as a guard only
when it refuses every update or delete: one with a `WHEN` clause lets some
through, whatever its name says. `decision_revisions` is therefore not
append-only (its `superseded_by` is set once, like the supersede-only tables),
and neither are the READ projection tables, whose guards hold only for some
snapshot states: a building snapshot's rows can change, and a retired one's can
be deleted.

`infra/schema/read-ledger.md` uses two labels of its own, because every table in
that database is rebuildable and the CORE vocabulary does not apply:

- `read-projection` — the projection of one fixed input and the CORE references
  it was built from.
- `read-operational` — the state that drives a build: the published pointer, the
  checkpoints, and the identity of the physical database.

Neither is a retention decision. Losing the whole READ database costs a rebuild
and every open cursor, and nothing else (`docs/read-rebuild-runbook.md`, G0-09).

## Limits

- The live column of the resource ledger is a recorded read of the Cloudflare
  account from 2026-09-11, not a live query: the check stays offline and
  deterministic. Re-read the account and update `LIVE_INVENTORY` in
  `scripts/resource-ledger.ts` when it changes.
- Queues, Durable Object namespaces, cron triggers and Email routes were not
  listable through that API. The ledger proves what the repository declares; it
  does not prove what the account runs.
- `infra/dependency-resolution.md` is a snapshot with no CI guard, last
  regenerated on 2026-12-24. `mise run ledger:deps` reads the root `bun.lock`
  for every workspace member and the `package-lock.json` of each npm-managed
  `container/` image, so a change to either leaves the file stale until someone
  regenerates it. U03, the merge of the per-package lockfiles into the root
  `bun.lock`, is done (#177, 2026-09-11): the ledger's migration note records
  what it changed, and no roadmap entry or plan carries the work item.
- Nothing in `infra/protection.md` has been executed. It is a reviewed runbook,
  not a record of a restore.
