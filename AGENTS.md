# Agent instructions

Standing rules for any agent working in this repository. Each rule points to
the document that carries the detail; when this file and that document
disagree, the document is right and this file is corrected.

## Language

Write everything in this repository in English: code, identifiers and code
comments, documentation (ADRs, research notes under `docs/sources/` and service
READMEs included), commit messages, pull request titles and descriptions, issue
titles and bodies, and issue, pull request and review comments.

Japanese stays only where it is product data whose exact wording matters:

- text a provider shows on its screens or puts in its files, emails or API
  responses (for example the MyJCB cell label `ご利用先など／支払区分`);
- text the web UI shows to users: titles, labels and messages (for example the
  `依頼の経過` page title);
- fixture data in tests (not their comments or test names);
- a short verbatim phrase of the owner, with an English translation beside it.

Such Japanese appears as a term inside an English sentence, never as the
sentence. Existing Japanese prose in documents, issues and comments is
rewritten in English, keeping its meaning, links and acceptance criteria, in
PRs of its own; new text added to a Japanese document is written in English.
Agents talk with the owner in Japanese outside the repository (chat and
threads).

Rules, docs and issues say "an agent" and never name the agent product that
does a piece of work, because the tools in use change (owner, 2026-11-09 20:21
UTC). Naming a product stays where it is the subject, such as the MCP clients
in [ADR 0047](docs/adr/0047-mcp-client-connection.md).

## Continuing the work

- [The roadmap](docs/roadmap.md#work-order) is the work order. A merged PR is
  not a stopping point: continue with the next unit of the current phase until
  its done-when holds, then the next phase.
- When resuming after a pause, start from the current repository, not from
  memory: fetch the latest `main`, list the open PRs and the PRs merged since
  the pause. Drop any planned or in-flight work that someone else has already
  done, and update your own branches for what others changed. When another PR
  already makes the same change as yours, keep the better one: close your own
  with a pointer to it, or theirs under the [closing rule](#merging) if it is
  the weaker one. Raise the pair with the owner if theirs has to stay open.
- Issues track individual items; the roadmap names which issues belong to which
  phase. Update the issue with progress and the roadmap when a phase's scope or
  order changes. Do not keep a second roadmap in an issue.
- A thread that researches something lands its findings in a docs PR, including
  the roadmap lines they change.
- Past decisions, ADRs and earlier owner instructions are not authoritative by
  themselves; judge them on merit against the code and evidence, and propose a
  better design to the owner when one exists.
- While a design is under discussion with the owner, write no ADR, code or PR
  for it until the owner approves. A plan or design proposal gets an independent
  subagent review (facts against the code, security and permission impact)
  before it goes to the owner.

## Issue labels

Label each issue when you open it. When you encounter an issue missing its
type or a relevant area, add the missing labels without asking the owner.
Use the issue description and affected code to decide. Preserve existing
labels and use only labels that already exist. Keep labels off pull requests.

Choose one primary type from `type: bug`, `type: feature`, `type: docs`,
`type: task`, `type: refactor` and `type: security`. For security work, add
`type: security` alongside a more specific type when both apply.

Add the relevant [area labels](docs/ci-cd.md#issue-labels).

## Decisions live in the repository

- A pull request that decides or changes a design records it in the same PR:
  a new ADR in [`docs/adr/`](docs/adr/), in the format of
  [ADR 0001](docs/adr/0001-domain-axes.md) (status, date, context, options
  considered, decision, consequences, verification; `proposed` until the PR
  merges, then `accepted`), or an amendment to the ADR it changes.
  Smaller owner decisions go into the owning `docs/` page with the date and
  time in UTC.
- Before taking an ADR number, check open PRs for the same number.
- Plans live in [`docs/plans/`](docs/plans/) with a status header, like
  [the next-milestone plan](docs/plans/2026-09-next-milestone.md).
- A decision made in a conversation and not yet in the repository is not a
  decision.

## Checks before pushing

- Run `mise run //<workspace>:ci` for every workspace the change touches and
  `mise run ci:root` ([ci](docs/ci.md#local-commands)). The complete local check
  is `mise exec -- hk check --all --no-fail-fast`; run it when a change touches
  more than one workspace's contracts, the task graph or tooling.
- Run `mise run fix` before committing lint or format changes; `hk check` does
  not rewrite files.
- Commit through the pre-commit hook, which `mise install` installs outside CI
  and which runs the hk checks on the staged files before CI does; do not bypass
  it with `git commit --no-verify` or `HK=0`.
- State in the PR body which commands ran and their result, and say what was not
  run.
- Container image checks need a Docker daemon
  ([ADR 0043](docs/adr/0043-cf-container-deployment.md)): the container
  collectors' `cf-build` tasks (which run `cf-container-release.mjs validate`)
  and the Docker-building `dry-run` tasks, so also `mise run dry-run`
  and `hk check --all`. Without a daemon, list those as not run locally and rely
  on hosted CI on the PR's exact head.

## CI

- The ruleset requires `Checks` and `Processor`. Both are guards that skip when
  the jobs they need succeed. Check the results of `Repository`, the three
  `Suite` jobs and the three `Processor` shards, and investigate unexpected
  skips ([ci](docs/ci.md#jobs-and-the-required-merge-guard)). The ruleset also
  blocks a merge on every new CodeQL alert the PR introduces, of any severity or
  level, from [codeql.yml](.github/workflows/codeql.yml).
- CI has no path filters, retries or test selection. Do not add any.
- Never skip, disable, quarantine, retry or loosen a test or a deadline to make
  CI pass. Fix the cause, or open a separate PR for the flaky test that explains
  the cause.

## Every PR gets an independent review

A fresh reviewer that did not write the change (a separate agent) verifies
its claims by reading the code and running the tests, and fixes what it finds
before merge. The PR body states what the review checked. Changes pushed after
the review, including conflict resolutions that change behavior, are reviewed
again.

## Merging

Every merge to `main` releases every Worker the release ledger marks `deploy` to
production through [deploy.yml](.github/workflows/deploy.yml)
([CI/CD](docs/ci-cd.md#continuous-deployment)). One release can carry several
merges: a waiting release is cancelled when a newer one arrives, and the newer
one releases both. Merge a change that needs an earlier one to be live first
only after a release with the earlier change has succeeded.

Agents act through the owner's GitHub account, which has admin rights and can
bypass the ruleset. Never use that bypass. An agent's PR is one whose body
links the agent thread that drove it; every other PR authored by `risu729` is
treated as the owner's.

An agent merges its own PR when all of these hold:

1. One scope: the PR does one independently reviewable thing, with its tests and
   owning docs.
2. The independent review above is done and its findings are fixed or answered
   in the PR.
3. All verification jobs are green on the PR's final head commit, and CodeQL
   reports no blocking alert.
4. CI ran on a commit that contains a recent `main`, and every commit
   that reached `main` since then merges into the branch without a conflict
   (`git merge-tree --write-tree origin/main <head>` exits 0) and the latest
   `main` has green CI (wait while it is pending). If a newer
   `main` commit conflicts or its CI is red, merge `main` into the
   branch and wait for CI again. The ruleset does not require an
   up-to-date branch, so this is the agent's check (owner, 2026-11-08 04:21 UTC;
   before that the branch had to contain the latest `main`).
5. The owning docs and any ADR are updated in the same PR.

Merge with squash (the only allowed method). Do not use admin bypass or merge
before green.

Merging needs no owner approval. An agent merges every PR that meets the
conditions above, whatever it changes: D1 migrations, `wrangler.jsonc`
configuration and bindings, `infra/resources.json`, feature flags, grants,
`OPERATOR_SUBJECTS`, Access audiences and policies, secret names, agent and
MCP operations and capabilities, published tool arguments and results,
`.github/workflows/`, the release ledger and the rollback floor, major
libraries, frameworks and providers, and ADRs. Do not ask the owner before a
merge (owner, 2026-12-05 02:40 UTC:
`一々聞いてくる必要ある？聞くことがルールになってるなら消して`, "Do you really
need to ask me every time? If asking is a rule, delete it."). The one
exception: only the owner merges a release PR. This repository has none: a PR
whose merge deploys to production, as every merge to `main` does, is not a
release PR.

A change that needs an owner-only step first, such as a secret value the
owner has to set ([production data](#production-data)), waits for that step;
the merge itself still needs no approval. Rollback restores no database
([CI/CD: rollback](docs/ci-cd.md#rollback-plan-11-7)), so after merging a
migration, check that the production deploy applied it. After merging a
change to `infra/resources.json`, `.github/workflows/` or the release ledger,
check that the production deploy succeeded.

Renovate PRs: those with native auto-merge on follow the shared preset and
need no agent. An agent merges any other Renovate PR, major updates and
workflow or action updates included, after green CI and a check of the
changelog. A Renovate PR whose `renovate/stability-days` status is still
pending waits until it passes; neither an agent nor auto-merge enabled by an
agent merges it earlier.

Who acts on a dependency update depends on what the dependency does here, not
on its package name, pin file or how many repositories use it
([who acts on a change](https://github.com/risu729/handbook/blob/main/agents/repository-ownership.md#who-acts-on-a-change)).
An update whose purpose is the shared development workflow, such as mise
itself, a linter or formatter that enforces the shared style, hk or a rollout
of shared configuration, belongs to the maintainer of the shared tooling, which
investigates, fixes and merges it across repositories under the rules above;
agents working only on this repository leave those to it. Everything else
belongs to this repository, including anything whose safety depends on how it
runs, resolves dependencies, builds or ships, and Node.js, Bun and any other
runtime: find the cause of a failure, fix it in a separate PR, and merge the
update under the rules above. Renovate keeps control of its own branch: ask it
to rebase through the PR's rebase checkbox instead of pushing to or updating
the branch.

After a merge, delete the branch if GitHub did not, and close PRs the merge
superseded under the rule below. A branch that is the base of an open PR is
still in use.

An agent never pushes to, closes or reopens a PR that is not its own, with two
exceptions: a PR the owner assigned to agents in the roadmap, and closing a PR
that duplicates another one or is already dealt with, whoever opened it (owner,
2026-12-25 03:47 UTC: `重複や対応済みのPRは閉じていい`, "You may close PRs that
are duplicates or already dealt with"). Before closing one, compare it with the
commit or PR that replaces it: everything it set out to do must be done there.
Then close it with a comment that says why and links the replacement. If
something is missing there, or someone still works on the PR, leave it open.
Never close a release PR or a Renovate PR; Renovate closes its own superseded
ones.

## Pull request text

Write every PR, issue, commit, workflow run and URL in PR and issue text as a
Markdown link, never a bare `#123`, SHA or URL. Use short SHAs. Give times in
UTC.

## Invariants that do not bend

- Evidence is never rewritten: raw objects, fetch history and observations
  are append-only, and corrections are new revisions
  ([design: mutation policy](docs/design.md#mutation-policy)). The one
  raw-object exception gives an object with no digest its digest when its
  streamed bytes are proven identical, and leaves the bytes as they are
  ([ADR 0134](docs/adr/0134-digest-for-legacy-copied-objects.md)). Only tables
  classified `operational-mutable` (jobs, cursors, lane state) are mutable by
  design ([infra ledgers](docs/infra-ledgers.md#reading-the-classification)).
- Heuristics only propose; nothing changes adopted state until a decision
  accepts it (INV07, [ADR 0001](docs/adr/0001-domain-axes.md);
  [economic events](docs/economic-events.md#what-is-automatic-and-what-is-proposal-only)).
- Heuristics, rule proposal passes and AI proposals only propose (INV07 above).
  Besides the human operator in the browser, an operation is applied only by an
  MCP client: `mcp-client:<sub>`, verified by Cloudflare Access on the dedicated
  MCP application. No server-side table grants or narrows it (owner,
  2026-11-07): it reads the whole store and acts as itself, never as the
  operator, under the operation's confirmation class (R1 direct, R2
  prepare/confirm; R3 refused), through the common command layer, and with an
  audit record. The MCP Access policy decides who that can be, and the owner
  limits tools in the MCP client. A rule, heuristic or the HTTP agent route only
  reads and proposes, except the recorded rule decisions an ADR names
  (provider-linked reconciliation, purchase recognition,
  `card-purchase-pending-link-v1` in
  [ADR 0002](docs/adr/0002-card-purchase-recognition.md#amendment-2026-12-11-the-lane-links-a-retired-pending-purchase-to-its-one-posted-twin),
  `instrument-auto-v1` in
  [ADR 0055](docs/adr/0055-instrument-candidates.md#amendment-2026-11-08-adopt-sbis-bare-domestic-code-onto-its-listing-by-rule),
  `account-connection-auto-v1` in
  [ADR 0133](docs/adr/0133-processor-account-connection-reviews.md#amendment-2026-11-29-rule-account-connection-auto-v1-accepts-the-pinned-accounts),
  `card-settlement-auto-v1` in
  [ADR 0139](docs/adr/0139-card-debit-account-settings.md#amendment-2026-12-12-rule-card-settlement-auto-v1-accepts-what-a-setting-covers),
  `own-transfer-auto-v1` in
  [ADR 0154](docs/adr/0154-own-transfer-auto-rule.md),
  `securities-trade-auto-v1` in
  [ADR 0157](docs/adr/0157-trade-events.md#the-writer))
  ([change lifecycle](docs/change-lifecycle.md#grants),
  [agent API](docs/agent-api.md#card-purchase-explanation)). Grants, Access, the
  operator list, secrets and deployment (R4) are never operations
  ([ADR 0063](docs/adr/0063-delegated-ai-operation-path.md),
  [ADR 0064](docs/adr/0064-common-audit-log.md),
  [ADR 0084](docs/adr/0084-mcp-operator-authority-without-delegation.md)).
- Every operation and read the web UI offers is also an MCP operation or read,
  and both call the same application service; an MCP tool issues no SQL and
  reads no R2 on its own. A screen operation without its MCP tool is not done.
  Who may use a tool is the bullet above
  ([ADR 0081](docs/adr/0081-ui-parity-through-mcp.md)).
- Amounts are exact decimals added in `packages/domain` (`sumQuantities` and
  friends refuse mixed units and inexact values, INV03), not summed in SQL
  ([domain contracts](docs/domain-contracts.md)).
- Nothing is counted twice (INV06): one live holder per recognition key
  ([ADR 0002](docs/adr/0002-card-purchase-recognition.md)).
- Missing, unconfirmed or partial values are reasons, never zero (INV05).
- Logs and stored operational records carry counts and closed codes only, never
  provider text or amounts ([processor §6.1](docs/processor.md#61-tick-records),
  [observation lanes](docs/observation-lanes.md)). The one exception is a
  collector's `collector-trace` lines: they may carry redacted provider text
  (URL host and path, page title, notice text, an exception's first line, names
  from a page's markup) and never a secret; their text is not copied verbatim
  into the repository, PRs or issues
  ([ADR 0135](docs/adr/0135-collector-trace-logs.md)).
- Provider semantics nobody has observed and the owner has not confirmed stay
  unsupported, never guessed
  ([ADR 0004](docs/adr/0004-payment-type-shapes-from-evidence.md)).
- Docs state what the code does today, never what it is meant to do; open limits
  are written down as limits ([roadmap](docs/roadmap.md#current-position)).
- A statement that runs on a schedule (a Processor lane, sweep or capture)
  reads rows in proportion to what changed or what it returns, never to the
  stored history. A scan of a growing table, a ranking over every row, or a
  per-row correlated subquery over one is allowed only in an on-demand read
  with a stated bound. Until the slices of
  [ADR 0129](docs/adr/0129-d1-rows-read-latest-state.md) land, the
  statements its growth test (`services/processor/test/tick-rows-read.test.ts`)
  names are the known exceptions; a new one is not.

## Production data

Read production only with read-only aggregate queries (counts, shapes,
timestamps). Never copy an amount, merchant, account label or date into code,
tests, docs or PR text. Tests use synthetic inputs that mirror the observed
shapes ([ci](docs/ci.md); examples in
[economic events](docs/economic-events.md#single-payment-per-source) and
[ADR 0003](docs/adr/0003-relative-period-labels.md)).

A hosted Container experiment and reading or changing a secret each need the
owner's approval for that action. Never ask the owner for passwords, codes or
HAR captures.

Signing in to a provider to look at its pages needs no approval (owner,
2026-12-24 14:05 UTC: `すべてログインしてみていいよ。聞かないで`, "You may try
signing in to all of them. Don't ask me."). Only read there: change no setting,
accept no terms or notice, and make no payment, charge, transfer, exchange or
booking. Do not work around a CAPTCHA or another protection mechanism. When a
sign-in needs a one-time code or an approval on the owner's phone, stop and ask
the owner to complete that step on the official screen, never to pass on the
code.

Run a new or changed collector as soon as it is deployed, after the checks
below, and check what it stored; do not wait for its schedule (owner,
2026-12-24 13:33 UTC). This holds for any part that a schedule starts later,
such as a monthly walk: give it a way to run on request.

Running a collector needs no approval, and neither does the login it makes
(owner, 2026-12-24 08:33 UTC). A collector whose login the owner has to
complete, such as the SMBC Direct QR, still waits for them. Prefer
`kogane.ops.collection.request` or the operations API: agents may request
collections without a limit, and the Processor dispatches a request to every
connection (owner, 2026-11-08 03:19 UTC; per-connection list removed 2026-12-11
09:23 UTC). Before each request or run, read the source's past history
(collection quality, schedule and held leases, maintenance windows, earlier
requests) as the tool description and
[ops API: requesting a collection as an agent](docs/ops-api.md#requesting-a-collection-as-an-agent)
list.

The same holds for a provider login that a requested collection or session
refresh makes (owner, 2026-11-08 03:57 UTC,
[ADR 0069](docs/adr/0069-collector-admin-retirement.md)): agents may request it,
within limits the collector applies to every caller. A requested St George
collection lifts a login pause at most once per 24 h, and SBI VC makes at most
one forced passkey login per hour.

## Toolchain

- mise is the task runner ([tooling](docs/tooling.md), [ci](docs/ci.md)):
  `mise run //<workspace>:ci`, `mise run ci:root`, `mise run fix`,
  `mise run ledger:schema`, `mise run //packages/parsers:digests`. Bun is the
  version mise pins.
- Migrations are additive and take the next free number. If another migration
  reaches `main` first, renumber yours above it before the merge, with every
  reference to the file name, so that numbers follow merge order: a rollback
  is refused unless the target's CORE migration list is a prefix of the
  deployed one ([CI/CD](docs/ci-cd.md#rollback-plan-11-7)). Regenerate the
  schema ledger, classify every new table and update the migration pin in
  `services/processor/test/lanes.test.ts`
  ([infra ledgers](docs/infra-ledgers.md)).
- A query rewrite is proven equal to the shipped text: frozen legacy SQL,
  differential tests on scaled and random stores, and plan checks without
  table statistics ([read model: cost](docs/read-model.md#cost),
  [card settlements: cost](docs/card-settlements.md#cost); #239, #251).

## Configuration defaults

- Do not set a configuration option to the value its tool already uses. Leave
  it unset unless the repository needs a different value. This covers every
  tool configuration here, including `.github/renovate.json5`, the `mise.toml`
  files, `hk.pkl`, `bunfig.toml`, the `tsconfig*.json` files, `knip.jsonc` and
  the linter and formatter configurations. Check the default in the tool's
  source at the version in use, not in its documentation.
- Keep a value equal to the default when it overrides a different value from
  an extended preset or an earlier rule, such as a Renovate `packageRules`
  entry that restores a default the
  [shared preset](https://github.com/risu729/renovate-config) changes, and say
  in a comment what it overrides.
- The default must be the same in every tool version the repository allows,
  such as each mise version from `min_version`, and on every platform it
  supports. When it differs, raise the minimum in the same change or keep the
  value with a comment that says why.

## Where to look first

[README](README.md), [roadmap](docs/roadmap.md), [ADRs](docs/adr/),
[plans](docs/plans/), [observations](docs/observations.md),
[economic events](docs/economic-events.md).
