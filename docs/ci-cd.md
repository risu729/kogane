# CI/CD automation

How dependency updates reach `main`, how a merged change reaches Cloudflare,
and what stops it when it should.
[Continuous integration](ci.md) covers the checks themselves; this document
covers the automation around them and the deployment that follows.

Automation implementations live in `mise-tasks/_lib/ci/`; executable mise
entrypoints live in `mise-tasks/automation/`. Workflows call
`mise run --no-deps automation:release-ledger`, `automation:release-manifest`
and `automation:release-sha`, passing their arguments and existing environment
values unchanged. The dependency-free ledger stages select only the pinned Node
tool with `MISE_ENABLE_TOOLS`. `--no-deps` prevents a package install before a
release decision or while a release token is in scope. These
production/account-changing tasks never join `hk check`; that command covers
only the validation graph described in [CI](ci.md). For rollback commits that
predate these tasks, the release workflow selects the legacy
`.github/scripts/release-*.mjs` entrypoint from the same verified commit.
Selection is by file layout, never a fallback after a failed command; no release
or rollback decision is skipped. The adapter remains until every supported
rollback target contains the new tasks. The tasks and their modules lived in
`tasks/` until they moved to `mise-tasks/`, one of mise's default task
directories (risu, 2026-12-18 18:04 UTC); the workflow accepts either directory
in a rollback target, for the release tasks, `alarm-bootstrap.mjs` and
`cf-do-identity.mjs`, and runs the same task names from the target's own
`mise.toml`. The trusted adapters it loads from the workflow's own commit are
always read from `mise-tasks/_lib/ci/`.

## Pull request merging

Renovate registers GitHub's native auto-merge according to the shared preset
and repository overrides. Other pull requests are merged manually, or the
owner explicitly enables native auto-merge for that pull request. Required
GitHub checks and reviews apply in either case.

There is no repository workflow that enables auto-merge, updates pull request
branches, or merges based on the author or a label. A dedicated automation App,
its Client ID/private key, and an approval label are not required. See
[ADR 0071](adr/0071-remove-custom-automerge.md).

## Required GitHub settings

Keep `Checks` and `Processor` and the existing CodeQL requirements enforced.
Preserve squash merging, signed commits, linear history, native auto-merge,
automatic head-branch deletion and branch updates. Remove any obsolete
`Risk Gate` required-check entry.

The `production` environment, Cloudflare token and account id are documented in
[Required GitHub and Cloudflare settings](#required-github-and-cloudflare-settings).

## Continuous deployment

There is no preview deployment and no staging account (unified plan 11 §1).
What replaces them is everything CI already proves on the same commit — local
`workerd` tests on synthetic data, schema application from the migrations
directory, contract tests and a Wrangler dry run of every configuration — plus
a release job that refuses to upload anything it cannot account for. That is
not the same as "proven against the real Cloudflare account", and this page
never claims it is: the first production release and the first rollback are run
under supervision.

Three workflows implement it:

| Workflow                                | Trigger                                                          | What it does                                                                                                                                                                               |
| --------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `.github/workflows/deploy.yml`          | `workflow_run` of `CI` on `main`, or `workflow_dispatch` (`sha`) | Guards the CI result and calls the release job with `github.event.workflow_run.head_sha`. It has no way to narrow the set: a release always covers every Worker the ledger marks `deploy`. |
| `.github/workflows/rollback.yml`        | `workflow_dispatch` (`sha`, `targets`)                           | Calls the same release job in `rollback` mode, for every Worker or for the ones `targets` names.                                                                                           |
| `.github/workflows/_deploy-workers.yml` | `workflow_call`                                                  | The single release job: the guards, the migrations, the uploads, the postcheck and the record.                                                                                             |

`deploy.yml` releases only for a CI run whose `conclusion` is `success`, whose
`event` is `push`, whose `head_branch` is `main` and whose `head_repository`
is this repository. The branch name alone would not do: CI also runs on
`pull_request`, and a pull request from a fork whose branch is called `main`
produces a successful CI run with `head_branch: main` — and its head commit
is fetchable from this repository. A `workflow_dispatch` supplies the sha by
hand and is held to the same test through the compare API, below.

A running CI on `main` is never cancelled (owner decision, 2026-11-07 17:01
UTC). `ci.yml` sets `cancel-in-progress` only for `pull_request`, so a newer
push to a pull request still replaces its running CI, but a push to `main`
waits for the running main CI instead of cancelling it. Before this, every push
to `main` cancelled the running main CI; since a cancelled run releases
nothing, back-to-back merges left production undeployed from 13:40 to 15:12 UTC
on 2026-11-07. GitHub still keeps at most one _pending_ run per group, so the
runs that are waiting replace each other and the newest commit is the one that
runs next. If five merges land while the first one's CI is still running, they
produce two CI runs and two releases (the first commit's and the fifth's), and
the second release carries the three commits in between. Those three show a
cancelled CI run on `main`; it is not a failure and they are in production.

One gap remains. A re-run or a `workflow_dispatch` of CI on `main` shares the
group, so one started while a push run is pending replaces that run, and the
newest commit waits for the next push. A dispatched CI run never releases
(`deploy.yml` accepts only `event: push`); a re-run keeps `event: push`.
Re-run main CI only when no main CI is pending, and if the newest commit's push
run was replaced anyway, re-run that run once the queue is empty. Dispatching
Deploy with its sha instead releases a commit whose own CI never ran: the
dispatch is checked against `main` through the compare API, not against a CI
result.

Waiting releases are joined the same way (owner decision, 2026-12-25 05:51 UTC).
The job in `deploy.yml` that calls the release job is in the concurrency group
`newest-release` with GitHub's single pending slot, so while one release runs, a
newer one replaces the one that waits. The replaced run ends as _cancelled_;
that is not a failure. The newer run releases its commit too, because a release
compares each Worker with its recorded commit and applies every pending
migration in order. Two can wait while a rollback, a dispatch or a re-run holds
`production-deploy`: one inside the group and one outside. On 2026-12-25, with
about 14 minutes per release, 22 commits took 49 minutes on average from green
CI to live, and 67 at most.

- To see whether a commit is live, look for a successful Deploy run of that
  commit or a later one, not for its own run.
- A change that needs an earlier one to be live first, such as dropping a table
  that the old code still reads, is merged only after a release with the earlier
  change has succeeded. Migrations run before the Workers are replaced.
- If the newer release fails, neither commit is fully live until a later release
  succeeds. A replaced run can be run again: a re-run, like a dispatch, has a
  group of its own and is never replaced.
- CI runs that are run again don't share the group either, so an old commit
  can't replace a newer one.

The called release job holds the concurrency group `production-deploy` with
`cancel-in-progress: false` and `queue: max`, so one production change runs at a
time and queued requests wait instead of interrupting a migration or replacing
an earlier pending request (G5-13). The manual rollback caller has a separate
`rollback-<sha>-<targets>-caller` group with the same queue policy; using a
different key avoids deadlocking its called job. GitHub allows up to 100 pending
runs per concurrency group; further requests are canceled at that limit. Queue
order follows when a run starts waiting, not dispatch order, so the existing
release/rollback eligibility guards still run under the inner lock. The group is
held by the called release job for the entire serial attempt, including a
selected-job rerun. This is also why `environment: production` is declared
inside `_deploy-workers.yml`: a job that calls a reusable workflow cannot
declare an environment itself.

Both callers pass `secrets: inherit`, and that is not optional. The Cloudflare
credentials are scoped to the `production` Environment; only the _called_
workflow's job declares that environment, and GitHub resolves a called
workflow's `secrets.*` from what the caller passed — an unpassed secret is the
empty string, not an error. Passing the token by name does not help either: the
name resolves in the caller, where the environment is not in scope. The first
real release (run 34635388395) therefore built everything, opened a deployment
record and then failed inside `wrangler d1 migrations apply` with _"In a
non-interactive environment, it's necessary to set a `CLOUDFLARE_API_TOKEN`
environment variable"_, having applied nothing. `secrets: inherit` is the only
route for an environment secret into a called workflow, so arbitre's
`secrets-inherit` is ignored on exactly these two `uses:` lines;
`credentialWiringViolations` in `mise-tasks/_lib/deploy-order.test.ts` fails if
a caller ever drops it again.

### cf version deployment and compatible rollbacks

[ADR 0040](adr/0040-compatible-cf-version-deployment.md) established prebuilt
deployment for thirteen compatible Workers;
[ADR 0042](adr/0042-prestia-bank-worker.md) adds the PRESTIA bank Worker,
bringing the compatible fleet to fourteen Workers using the `cf` pin in
`package.json` and the pinned `wrangler-deploy-action` v4, which reads cf's
Build Output v1 (no step uses `worker-preview`). The trusted adapters read only
v1 too, so the release workflow refuses, before any production write, a target
that pins a cf beta, which writes v0. The owner chose on 2026-11-18 not to
support rollback to those targets. ADR 0040's 2026-11-13 amendment moves them to
`cf deploy` in three phases, because `cf workers versions create` never applies
declared `observability`. Phases 1 (PRESTIA), 2 (the other Workers on cf's
versions-API path, including Processor and the App) and 3 (V Point and V Point
Pay) all use `production-strategy: deploy`; no cf Worker uses the versions
strategy. Their native `cloudflare.config.ts` and `wrangler.config.ts` retain
the canonical Wrangler settings; parity guards cover bindings, variables,
observability, assets and the two already-declared V Point exports. Existing
Wrangler tests, bundles and dry runs remain, with credential-free cf builds and
prebuilt `cf deploy` dry runs added.

The three Container deployments (GlobalPass, SBI Shinsei, St.George) use the
pinned Action's full-deploy strategy under
[ADR 0043](adr/0043-cf-container-deployment.md), because
`cf workers versions create` does not update Container applications. Since
Action v3.1.0 that strategy identifies the active deployment through the
Cloudflare API, retrying a lagging deployment list within 30 seconds
([risu729/wrangler-deploy-action#326](https://github.com/risu729/wrangler-deploy-action/pull/326)).
Since v3.2.0 it also reads the script settings back, so the declared
`observability`, including Workers Issues, must be live
([risu729/wrangler-deploy-action#327](https://github.com/risu729/wrangler-deploy-action/pull/327)).
These Container Workers, and V Point (whose Durable Object exports also take
the script upload), send `observability` with the script
upload, where a failure fails `cf deploy`; for the other Workers, `cf deploy`
writes it in a separate settings request whose failure is only a warning. They
retain the default scheduling policy, existing app/namespaces and
APAC/basic/max-instance settings. Their image manifest binds the Docker image,
daemon and source measurement; identity, immutable registry digest and complete
control-plane allocation readback are required after publication. An unverified
Container is recorded as failed until its exact published target is verified.
Same-run checkpoint recovery is specified in ADR 0060; a failed guard can be
rerun without publishing that Container again. Existing older source targets use
the trusted, strict SQLite-exports/image-reference rollback adapter; actual
production readback and controlled rollback remain verification gates. While a
collector moves to a Durable Object-managed application
([ADR 0043 amendment](adr/0043-cf-container-deployment.md#amendment-2026-12-24-move-each-collector-to-a-durable-object-managed-application)),
the same gates also cover that second application and the image its Worker
version starts, and a rollback to a source without it is refused. After the
clean-up of a collector only that application is left: its publication is bound
by the Worker version, the release deletes the earlier application after its
postchecks, and a rollback to before the clean-up is refused. Legacy DO
owners (SBI VC Trade, SMBC Direct, Processor) use code-only cf bindings to their
existing self-Worker/class namespaces, with no native exports or migrations.
Canonical migration histories remain unchanged. V Point
(`doLifecycle: "exports"`) has no migration history: it declares its one
bound class as a SQLite export, which `cf deploy` sends with the full script
upload. A build guard checks the actual artifacts of both kinds (no lifecycle
payload for the legacy owners; exactly the bound SQLite exports and no
migrations for the exports owners); before publication the live migration tag
must match the latest canonical tag (empty for the exports owners), and after
publication all active namespace IDs must match the captured baseline. A
rollback is refused before any production write if it selects V Point and its
target predates the exports lifecycle or V Point owner manifest 1.1.0
([ADR 0111](adr/0111-fumi-vpoint-owner-offers.md)), or if it selects the V Point
Pay Worker, which was retired on 2026-12-23. The other Workers can still be
rolled back with a `targets` subset, so that retirement does not raise the
compatibility floor. A refused check prints only its
closed `cf_do_…` code, and an unexpected error prints `cf_do_internal_error`.
Pending DO lifecycle work requires a separate Wrangler rollout. Every
full-deploy step explicitly consents to trigger synchronization, which
`cf deploy` performs itself: Processor keeps its Queue consumer settings and its
declared workersDev:false, the App its declared workersDev:true (it declares no
[hostname](#app-hostname)), and the collectors workers.dev (on by
default without routes or domains) with their checked-in previewUrls:false. All
24 deployed Workers keep ADR 0039's order and the authenticated App/Processor
release and schema postcheck.

The manual **Container account readback** workflow defaults to a read-only
diagnostic for the Container owners that still have an application on the
default scheduling policy. Dispatch it from `main` after the production release
has finished. It checks out that exact workflow SHA and uses the existing
production token only for fixed Cloudflare GET requests; its output contains
aggregate identity, configuration, version-allocation and namespace-match
counts. It reports each policy/resource comparison independently and classifies
a referenced rollout through its validated identifier, so an aggregate mismatch
can be diagnosed without logging provider text. Its separate concurrency group
cannot replace a pending production release. A successful run means the reads
completed, not that every count matched or that a rollout is ready: API shapes
and concurrent state changes can produce lower counts. Interpret them before any
Container migration; the reads are not an atomic rollout proof and make no
deployment or bank request.

Its optional `registry-credential-probe` boolean defaults to false. Explicit
true adds exactly one fixed managed-registry credentials POST after the GET
checks, requesting five minutes of pull permission. This mode creates a
short-lived credential, validates its required response fields and registry
host, then discards it without logging, storing or exporting it. Only the fixed
operation, method, HTTP status and shape-validation result are printed. It does
not deploy, download an image, invoke a collector or contact a bank. The
[credential API](https://developers.cloudflare.com/api/resources/containers/subresources/registries/subresources/credentials/methods/generate/)
shows a 200 example. Explicit probe
[37240919803](https://github.com/risu729/kogane/actions/runs/37240919803)
reproduced HTTP 201 from the fixed credentials POST at 2026-10-04 22:40:56 UTC.
The shared API now accepts only 200/201 for that fixed five-minute, pull-only
POST, requires a successful envelope and nonempty documented
account/username/password fields plus the exact registry host before use, and
reports the actual status. All GET requests still require 200. Other statuses
remain failures, with no retry.

Production run
[37235079565](https://github.com/risu729/kogane/actions/runs/37235079565)
published GlobalPass but failed its after-deploy guard with
`cf_container_api_http`. The original log did not identify the operation or
status; its historical cause remains unknown. Quiet GET-only run
[37237772405](https://github.com/risu729/kogane/actions/runs/37237772405) later
read all current application identities, resource settings, namespaces and
desired 100% allocations successfully. That current snapshot does not prove the
failed run's image verification. Shared release API failures now report only an
allowlisted operation, GET/POST, a bounded HTTP status (or null for transport
failure), and a closed error code. Existing deployment, image, rollout and
ledger gates remain.

`deployBackend` belongs to the target commit's deployment ledger. A target that
has no `cf` marker uses the existing v1 path, including commits predating this
migration. The trusted workflow normalizes a cf step's actual outcome into the
legacy step identifier before the target's release helper reads it, preserving
partial failure and resume accounting. Exactly one backend runs per target.

The release sha is stamped before building, so both deployment artifacts carry
the same identity. The manifest digests the native source and build config and
every file in cf Build Output, including assets and Worker metadata. It is
rechecked before the first upload. Every cf Worker publishes it with
`cf deploy` and explicitly enables trigger synchronization as described above.
No preview lane, route/domain addition or bank-secret synchronization
is introduced.

### Worker secrets

The GitHub `production` environment is the source of the Worker secrets below,
as in the
[handbook](https://github.com/risu729/handbook/blob/main/development/worker-settings.md)
(owner, 2026-12-25 03:16 UTC, for every repository at 06:20 UTC). Each release
overwrites the Worker's value with the one set there.

| Environment secret | Worker | Worker secret |
| --- | --- | --- |
| `GLOBALPASS_RELAY_TOKEN` | `kogane-globalpass-collector-poc` | `RELAY_TOKEN` |
| `SBI_SHINSEI_RELAY_TOKEN` | `kogane-sbi-shinsei-collector-poc` | `RELAY_TOKEN` |
| `ST_GEORGE_RELAY_TOKEN` | `kogane-st-george-collector` | `RELAY_TOKEN` |

- **Unset:** the release sends nothing and the Worker keeps its value. No value
  was copied when this started (owner, 2026-12-25 05:25 UTC).
- **Change:** `gh secret set <name> --repo risu729/kogane --env production`. The
  next merge sends it. Running `Deploy` again for a commit that is already
  recorded deploys nothing, so it sends nothing either. A relay token needs at
  least 32 characters.
- **Remove:** delete it in GitHub, then on the Worker with
  `wrangler secret delete NAME --name WORKER`. Leaving it out of a release never
  deletes it.
- **Other ways to set one,** such as `wrangler secret put`, last only until the
  next release while GitHub has the value. A rollback sends the current value
  too, except through the retained Wrangler steps.

Everything else stays out of GitHub: the logins of banks, cards and other
providers, including passkeys, saved sessions, member numbers and the address
that receives a login code, and the keys that encrypt stored sessions, because
replacing one makes the stored sessions unreadable. `RELEASE_SECRETS` in
`mise-tasks/_lib/deploy-order.ts` is the list, and a test refuses any other
`secrets-json` (G5-17).

A key that nobody needs to know can be made where nobody sees it. `COOKIE_KEY`
of `kogane-sumishin-sbi-bank-collector`, which encrypts
[a browser's cookies](adr/0164-encrypted-browser-cookies.md), came from a manual
workflow that ran once (owner, 2026-12-26 12:10 UTC) and was then removed. It
made 32 random bytes, gave them to that Worker with the release's Cloudflare
token, printed nothing and kept no copy; it changed nothing when the Worker
already had the secret. If the key is lost, pipe `openssl rand -base64 32` into
`wrangler secret put COOKIE_KEY --name kogane-sumishin-sbi-bank-collector`, and
let the owner pass the bank's check once more.

### A Worker last edited in the dashboard

Saving a secret or a variable in the Cloudflare dashboard uploads a new version
and marks the Worker as last deployed from the dashboard. The next `cf deploy`
then compares the live configuration with the committed one, and in CI it stops
with "Aborting the upload operation because of conflicts" when any existing
value differs. `RELEASE_SHA` differs in every release, so it always stops there:
the release fails at that Worker and never reaches the Workers after it, the
Processor and the App included. A rerun or a later release fails the same way,
and a rollback leaves a Worker already at its recorded commit alone. Only
`cf deploy --force` skips the check, and the pinned Action has no input for it.

This happened on 2026-12-24 at 14:36 UTC, after both EPOS secrets were saved in
the dashboard
([run 51603940622](https://github.com/risu729/kogane/actions/runs/51603940622)).
To replace the mark, `deployBackend` and `productionStrategy` were taken out of
the Worker's entry in `infra/deploy-order.json` for one release
([#2206](https://github.com/risu729/kogane/pull/2206)). The Worker then went
through the retained Wrangler step (`wrangler-deploy-action` v1). Its
`wrangler deploy` prints the same warning and continues in CI, and keeps the
secrets the configuration does not name. Wrangler 4.177.0 also refuses to deploy
beside a cf build, which the job makes for every Worker, so the job had to
remove that Worker's `.cloudflare/output` first
([#2219](https://github.com/risu729/kogane/pull/2219)). All of it is undone.

Until the Action can pass `--force`, set a secret that is not one of the three
[Worker secrets](#worker-secrets) with
`wrangler secret put NAME --name WORKER`. Versions it uploads carry the source
`wrangler`, not `dash` (read from the versions API on 2026-12-24). It leaves the
field below at `cf_cli` (read after setting `COOKIE_KEY` on 2026-12-26).

`cf deploy` 1.4.0 decides from the Worker's `last_deployed_from`, not from the
source of its newest version. For `dash` it compares the configurations as
above; for `api` it stops every run in CI (read from its source). Changing a
secret does not always change that field: deleting one through the API on
2026-12-24 and 2026-12-25 made a version with the source `api` on 12 Workers,
and the field stayed `cf_cli`. Nine of them had been released again by
2026-12-25 00:04 UTC, all without a stop.

### What the release job does, in order

1. **Refuses a target that is not a commit.** The sha must be 40 hex
   characters; the mode must be `release` or `rollback`.
2. **Confirms the commit is on the default branch** through the compare API
   (`identical` or `behind`), with the runner's own `gh` and `GITHUB_TOKEN`,
   **before anything from that commit is checked out**. A manual dispatch
   cannot put a pull request, branch or fork commit into production, and no
   file of an unconfirmed commit — not `mise.toml`, not a script — is ever
   read or run. An API error fails the step. The current workflow then checks
   that the target includes the production compatibility floor before checkout:
   it must equal or descend from `eeef1c87ead2ca9f1de8df261353d34427c49a84`
   ([#2335](https://github.com/risu729/kogane/pull/2335)). The comparison must
   return `identical` or `ahead`; any other status or API error fails closed.
   This applies to manual releases as well as every rollback subset.
3. **Checks out that exact commit** (`persist-credentials: false`,
   `fetch-depth: 0`), then asserts `git rev-parse HEAD` is the requested sha. A
   branch tip is never used: the branch moves between the CI run and this one
   (plan 11 §2).
4. **Installs the pinned `node`** through mise, so the ledger steps never run
   on whatever interpreter the runner image happens to ship, then **reads the
   release ledger** and **decides, per Worker** (below), writing the plan every
   later step reads. A run with nothing left to do stops here, successfully,
   having changed nothing; a run that finds the ledger cannot account for some
   Workers deploys exactly those.
5. **Installs the rest of the toolchain**, then `mise run install`, drops
   the [App hostname](#app-hostname) an older commit declares, stamps the
   release sha into the App and Processor configurations, and runs
   `mise run bundle` and `mise run dry-run`. Everything is built and validated
   before any credential exists in the job (G5-09). `mise run dry-run` covers
   every configuration, not only the deployed ones, and `mise run bundle` covers
   every deployed one, collectors included; several of those configurations
   build a container image, so the runner needs Docker — the same requirement
   CI's `Worker` jobs already have. The tool cache is off in every step of this
   job: its cache scope is shared with pull request CI, which runs pull request
   code, and `node` decides the guards.
6. **Confirms the production credentials reached this job.** The first step in
   which `secrets.CLOUDFLARE_API_TOKEN` and `vars.CLOUDFLARE_ACCOUNT_ID` exist;
   it reads neither value and prints neither, it only fails the run when either
   is empty and says what to create. Everything before it is credential-free
   (G5-09, G4-16), and everything after it would otherwise fail later and less
   clearly — an empty secret is not an error in Actions, so without this step a
   missing setting looks like a Wrangler bug halfway through a release.
7. **Computes the release manifest**, uploads it as a run artifact, and derives
   the release record that becomes the deployment payload.
8. **Compares the schema** with the record of the last successful release.
9. **Refuses an incompatible rollback** (below).
10. **Opens a GitHub deployment** in state `in_progress`.
11. **Applies the CORE migrations** — forward only, and only when this commit
    knows a migration the recorded release did not. Then the READ migrations,
    once a READ database exists. Each step brackets the apply with
    `wrangler d1 migrations list --remote`, so the release log names the
    migrations that were pending before it ran and shows none pending after:
    Wrangler reports what it applied per invocation only, and a release record
    is not a substitute for the database's own answer. After the CORE
    migrations, every release also applies the ingest client declaration
    (`infra/bootstrap/ingest-clients.sql`) and logs how many rows changed: 0
    when nothing was declared since. A person applied this file until
    2026-12-24, and a source whose rows were forgotten collected without
    registering
    ([#1270](https://github.com/risu729/kogane/issues/1270)). A rollback does
    not apply it.
12. **Re-verifies the release manifest** against the working tree. This is the
    last step before a credential reaches a Worker upload.
13. **Uploads the Workers** the plan selected, in the ledger's order, one
    `risu729/wrangler-deploy-action` step each, `mode: production`. Re-uploading
    a Worker that is already at this commit is harmless — Wrangler creates a new
    version of the same code — so a resume never has to reason about whether a
    particular upload happened.
14. **Records what it actually did**, from its own step outcomes, and uploads
    that as the `release-progress-<sha>` artifact. This step runs even when
    something failed: that is the run that most needs an account of itself.
15. **Postchecks** the health routes of what it deployed.
16. **Records** the deployment as `success`, or as `failure` and stops, with the
    progress summary in the status description either way. A progress file
    that exists but cannot be read as a record (cut short, say) does not stop
    the `failure` status: its description carries `release_progress_unreadable`
    in place of the summary. `success` is refused for the same file.

### The release ledger, and why a late run is harmless (G5-12)

The ledger is the GitHub Deployments API: the newest deployment of the
`production` environment whose latest status other than `inactive` is
`success`, with the release record in its payload. It needs no commit (a push
would need a signature and would not start a workflow) and it does not expire
the way a cache does.

`inactive` is skipped because it is not an outcome. GitHub adds it by itself to
a successful deployment as soon as another deployment of the environment
reports `success` later, whichever of the two was created first. The
empty-payload deployment of the release job's own `environment: production` is
created before the release record but reports `success` a few seconds after it,
so the release record is `inactive` by the time the next run reads it. GitHub
has done this for production deployments since 2026-11-05 20:31 UTC (before
that, older production deployments kept `success`), and reading `inactive` as
"did not succeed" stopped every release until the read skipped it. Nothing here
posts `inactive`, so a failed or unfinished release still reads as failed or
unfinished. For the same reason a resume treats a deployment with a `success` or
`inactive` status as already completed.

The ledger step runs from the target commit's checkout, so a release or
rollback of a commit older than this rule (before
[#985](https://github.com/risu729/kogane/pull/985)) still reads `inactive` as
not succeeded and fails closed with "none of the newest 100 production
deployments succeeded". Roll back only to a commit that contains it.

A Processor from before 2026-12-24 also stops every run of a schedule job that
has extra runs; remove them first
([ADR 0039 amendment](adr/0039-alarm-schedule-management.md#amendment-a-daily-job-may-have-further-runs-2026-12-24)).

Concurrency alone would not be enough. GitHub states that ordering is not
guaranteed, a manual dispatch or re-run of an older commit can start after a
newer release, and a pending main CI run can be replaced, so a run for an older
commit can still reach the deploy steps after a newer one finished. The decision
is therefore made against the ledger, by `git merge-base --is-ancestor` — and it
is made **per Worker**, because the environment is not one thing that is at one
commit:

| The commit the ledger records for a Worker | What the run does with that Worker           |
| ------------------------------------------ | -------------------------------------------- |
| nothing recorded                           | deploy it                                    |
| an ancestor of this commit                 | deploy it, moving it forward                 |
| this commit                                | leave it alone, and record it as still here  |
| a descendant of this commit                | **leave it alone** — a newer release owns it |

The run itself proceeds when that leaves at least one Worker to deploy, reports
_"nothing to do"_ and succeeds when it does not, and fails when this commit and
the recorded one have diverged (`main` is linear, so that means something is
wrong). An overtaken run is still harmless — every Worker of the newer release
is at a descendant of its commit, so it deploys none of them — but it is no
longer blind: if the newer release never reached some Worker, the older run
finishes that one rather than reporting success over a half-deployed
environment.

That per-Worker rule is what makes a re-run a **resume**. The bug it replaces:
a release that deployed one Worker recorded the whole commit as released, so a
later full release of the same commit answered _"already the recorded release;
nothing to do"_ and the Workers it had never deployed stayed behind for good.

A run that is cancelled or fails leaves its deployment without a `success`
status, so the next run keeps reading the one before it — a failed deployment is
never the environment's state. A new normal release of that commit therefore
deploys every Worker the last _successful_ record does not place at it,
including any the failed run had already uploaded: that re-upload is harmless
(above), whereas believing a failed run's account of itself would not be — a
Worker whose upload succeeded but whose postcheck failed still requires complete
verification. Same-run Container recovery below rechecks the immutable published
target without starting another rollout. The failed deployment is not ignored
either: the next run reads its payload and prints it as
_"it is not the environment's state, and it may have applied…"_, with the
migrations and the Workers that run was working through, because a half-finished
release is exactly the situation where the log has to say what might already be
out there. The ledger is read from the newest page of deployments; if that whole
page failed and the list goes on, the read is an error rather than an empty
ledger, because an empty ledger means "deploy anything".

Only a deployment whose payload is a release record counts. Not every
`production` deployment is one: a job that declares `environment: production`
makes GitHub open a deployment of its own, with an empty payload, and close it
with the job's result — so a release job that correctly decides it has nothing
to do leaves behind a **successful** production deployment that names no Worker
and no migration. The repository's ledger already holds a pile of those from the
failed first attempts. Reading one as the state would be the same mistake as
reading a partial release as a complete one, so the read skips any payload
without a `manifestVersion`. Nothing is rolled back automatically, and CORE is
never restored from a backup by a workflow (G5-16).

The record's migration lists say what the database holds once the deployment is
done, not what the commit knows. For a release the two are the same. For a
rollback the record keeps the deployed list: the rollback applied nothing, so
the database still has every migration the recorded release had, and a later
rollback to a commit in between is judged against the list that is actually
applied.

### What a release record holds, and what a run says it did

The deployment payload is the record. It carries the commit, the manifest
digest, the CORE and READ migration lists the database holds afterwards, the two
database names, and one entry per deployable Worker:

```jsonc
{
  "manifestVersion": "release-manifest-v2",
  "mode": "release",
  "sha": "<40 hex>",
  "manifestSha256": "<64 hex>",
  "coreDatabase": "kogane-raw-evidence",
  "coreMigrations": ["0001_….sql", "…"],
  "readDatabase": "kogane-read",
  "readMigrations": null,
  "workers": [
    {
      "name": "ingest", // the deploy-ledger name
      "worker": "kogane-observation-pipeline", // the Cloudflare script name
      "config": "services/processor/wrangler.jsonc",
      "sha": "<the commit this Worker is at>",
      "outcome": "planned", // or "kept": this run did not touch it
    },
  ],
}
```

A record written by the previous scheme (`release-manifest-v1`, a list of
Worker names) is still read: every Worker it names is taken to be at the
record's own commit.

`outcome` is a plan, not a result, and that is a property of the API rather than
a choice: `POST /deployments` fixes the payload when the deployment is created,
which is before the first upload, and there is no way to amend it afterwards.
What makes `planned` true is the `success` status, which is only posted when
every step of the run succeeded. What a run actually did is recorded twice
over, from the job's own step outcomes: as a one-line summary in the deployment
status description (`3/5 deployed at abc123…, CORE migrations done, failed:
app`) and in full in the `release-progress-<sha>` artifact, which
distinguishes `deployed`, `failed` and `skipped` per Worker (Actions records a
step whose condition was not met as skipped, so a planned upload that never ran
because an earlier step failed shows as `skipped`; `not reached` appears only
when the step id is absent from the job's context altogether) and carries the
deploy Action's `deployment-targets` for the ones that uploaded. The `success`
status is refused by the ledger script itself while any planned Worker is not
`deployed`, and when it reads no progress record of the run at all, on top of
the workflow's own `success()` condition.
Each deploy step is identified as `deploy-<ledger name>` for exactly that
reason, and a test fails if a new one omits it.

Not the Wrangler version id, though: the pinned Action reports the `targets` of
its deploy entry and nothing else, and asking Cloudflare for the id afterwards
would mean another credentialed step per Worker for a value nothing here
decides on. What identifies what was deployed is the commit and the manifest
digest; the version id is one dashboard lookup away when a human needs it.

### The release manifest, and what it can and cannot prove (G5-11)

`mise-tasks/_lib/ci/release-manifest.mjs` records, for one commit: the digest of
the root `bun.lock`, of every Wrangler configuration in the deploy ledger, of
every CORE (and later READ) migration file in order, of the parser build
identity file, and of every emitted bundle — plus the _names_ of the secrets
each deployed Worker needs. No secret value is ever read (G5-17).

The manifest is computed after the build and re-computed immediately before the
first upload; a difference names the field that moved and stops the deployment.
That is what the pipeline can honestly assert: **nothing changed between the
build that was validated and the upload that was performed**.

The cf Workers upload their validated prebuilt artifacts. The manifest also
hashes each native source and build configuration and every cf build-output
file, including Worker metadata, modules, maps and App assets. Missing metadata
or an empty entry module fails before upload. Full-deploy Workers run
`cf deploy` and the pinned Action reads the exact active deployment and the
declared observability settings back.

The Workers API does not expose the uploaded script's content digest, so the
recorded digests prove the validated build identity and unchanged inputs. The
existing `<short>:bundle` tasks retain reproducible Wrangler bundles for all
Workers, and the manifest's deterministic hashes and tamper checks remain
covered offline.

### Deploy order (G5-14, G5-15)

`infra/deploy-order.json` is the ledger: every Wrangler configuration that CI
validates appears exactly once, with a role, a deploy decision, the Worker name
and a health route. `mise-tasks/_lib/deploy-order.test.ts` keeps it in step with
`infra/workers-ci.json` **and** with the deploy steps of
`_deploy-workers.yml` — same configurations, same order — so the workflow
cannot drift into a second, different order.

ADR 0039 changes the upload dependency order to collectors, Processor, App. The
collectors must export the named scheduling RPC entrypoint before the Processor
binds it. The acquisition/terminal protocol is unchanged, so the previous
Processor continues to understand new collector evidence during the upload.
Explicit dependencies in `infra/deploy-order.json` are validated against the
actual workflow order. All health postchecks precede future alarm bootstrap; the
initial twenty-minute floor covers Cron propagation. See
[schedules](schedules.md).

### Same-run Container verification recovery

[ADR 0060](adr/0060-container-publication-checkpoint.md) preserves the serial
Container gates. Immediately after successful publication, the workflow saves
the exact returned Worker UUID, unique new application version/image and
namespace identity in an immutable receipt. Its original deployment audit
binds the receipt artifact ID/digest; the original payload binds prepared
artifact ID/digest, run/original-attempt, target SHA and trusted workflow SHA.

Original Container baselines must be fully stable before preparation can push
legacy images or proceed to migrations. Each unpublished target is checked again
against that same baseline immediately before its Action; unbound targets are
also checked during restore before resumed migrations. Capture retries only an
absent new allocation version, a managed application that is not created yet, or
a 404 on the Containers `application` or `application_versions` read before
registry proof (the application can briefly read 404 right after its rollout is
created; ADR 0060 amendment of 2026-12-12), within one absolute 30-second
budget, including registry proof and final readback. Any wait that outlives that
budget, whether for the allocation version, a Cloudflare API request or the
registry manifest, ends as `release_resume_publication_pending`. Every capture
failure first prints a JSON diagnostic: the phase (`allocation`, `registry` or
`final`), the request that crossed the deadline or failed, the count of
completed reads, and the last read's numbers only (baseline and application
versions, rollout flag, whether the Worker UUID matched the returned one or is
still the baseline one, and up to eight listed allocation versions with their
percentages), plus the count of retried 404 reads and the last such operation. A
retried 404 prints no failure line of its own. Multiple candidates, other
malformed/read failures (including any 404 in the legacy first read or the final
readback) and identity changes are refused immediately. The native returned
UUID, or the frozen first changed legacy UUID, stays exact. The final readback
must retain the same candidate before any receipt is written.

Rerunning the failed release job reacquires its own `production-deploy` lock,
refuses any newer release record (including failed/pending releases), and
verifies artifact metadata and incrementally computed whole-ZIP checksums before
restoring original stamped configs, bundles, cf output and Docker images. It
skips only receipt-bound Container publication; their complete 600-second
postchecks run again against the exact original target. One absolute deadline
begins at postcheck entry and covers every allocation/identity read, registry
credentials and manifest proof, and the final complete live readback. Late
results cannot pass. A final pending state may poll again only within that same
budget; identity drift fails immediately. Each postcheck step has an 11-minute
fail-safe timeout and the release job retains its 60-minute cap. Three full
postcheck budgets consume at most 30 minutes; the separate 30-second capture
budgets and all other release work must fit in the remaining time. No
prewaiting, deadline resets or automatic reruns are added. Ordinary Workers and
idempotent migrations follow the original ordered path, and every
health/lifecycle/schedule postcheck remains required.

A release that failed while applying migrations has no such checkpoint, so
rerunning its job stops with `release_resume_checkpoint_missing`. Start a new
`Deploy` run with the current `main` sha instead: it continues from the first
file that is not applied. D1 can refuse a file with _"D1 DB is overloaded. Too
many resources consumed within a 10 second window"_ (code 7429) right after a
heavy one, because wrangler applies the files back to back. Each new run then
applies at least the next file
([ADR 0055](adr/0055-instrument-candidates.md#sealed-instrument-references-2026-12-23)).

The resume step (`release-resume.mjs discover`) finds its own record among the
production deployments created at the target commit (`?sha=`), a handful per
commit, and only then reads the unfiltered list, newest first, until it reaches
that record: a release record before it is "newer" and refuses the resume.
Reading the whole list stopped every release on 2026-12-11, when the
environment passed 2,000 deployments and the 20-page bound of `paginate`
([run 48749950467](https://github.com/risu729/kogane/actions/runs/48749950467)).
A list out of newest-first order, one that ends or reaches an older entry before
the record, or 20 pages without reaching it fail closed.

Downloads write unverified bytes only into a unique private quarantine. The
helper promotes the closed ZIP only after its bound checksum matches, then
extracts it. ZIP and tar files are removed after successful extraction. The
Docker archive moves within runner temporary storage instead of being copied
again, and is removed after the original image ID/input proof. Unexpected
failures report closed stage codes. Required CI streams more than 2 GiB through
this path with peak RSS below 256 MiB; it does not substitute for live recovery
verification.

No receipt means no safe adoption. Historical runs, publication failure before
checkpoint binding, ordinary-only rollback runs, expired artifacts, ambiguous
version readback or superseding publication require a new explicit normal
release decision. This recovery has not yet been verified in production.

### Postcheck

Three fields of the ledger decide what is checked, per Worker: `healthPath` is
the route, `healthAuth` is how CD authenticates it (`access` or `none`), and
`healthIdentity` is the field of the JSON answer that has to be there. A Worker
with an empty `healthPath` is not requested at all, and the ledger says so
rather than pretending to check something.

**The public half.** Each declared collector public health route is requested
over its `workers.dev` hostname, unauthenticated, and must answer 200 **with**
the identity field the ledger names (`schemaVersion` for most, `service` for
Vpass). SBI VC Trade uses `/healthz`, a static liveness answer; it has no other
public route (its admin routes were retired on 2026-11-08). 200 alone is not a
pass: an edge error page and an empty body are both 200-shaped.

**The authenticated half.** The App authenticates every request through
Cloudflare Access, and the Processor is published on no hostname at all
(`workers_dev: false`, no routes) — which is why both used to have an empty
`healthPath`, and why a broken App or Processor deployed and reported success.
CD now calls

```text
GET https://kogane-evidence-browser.takuanimal.workers.dev/api/ops/v1/health
    CF-Access-Client-Id: <service token id>
    CF-Access-Client-Secret: <service token secret>
```

with the Access **service token** in the `production` Environment, without
following redirects (a redirect to the Access login screen must stay a
redirect, not become a 200 with an HTML body), and asserts all of:

| Assertion                                                            | Why it is the release's business                                     |
| -------------------------------------------------------------------- | -------------------------------------------------------------------- |
| HTTP 200 and `status == "ok"`                                        | the App can serve at all; anything degraded is 503                   |
| `releaseSha == <the released sha>`                                   | the Worker that is running is the commit this run uploaded           |
| `core.migrationsApplied` contains the manifest's last CORE migration | the schema the code needs is applied (plan 11 §6 "schema readiness") |
| `read.required == false` or `read.ok`                                | READ answers whenever this deployment reads it                       |
| `processor.releaseSha == <the released sha>`                         | the other half of the pair is the same release                       |

`status == "ok"` also covers the deployment's grant configuration: the App
reports `grants.usable` (false, with a problem _code_, when
`OPERATOR_SUBJECTS`/`AGENT_GRANTS` are present but unreadable or overlap) and
is `degraded` while it is false, so a release cannot certify a Worker that
grades nobody. Empty lists are usable deny-all configuration; the committed
App config names a human operator and leaves agent grants empty.
The App's answer also carries the capability snapshot, the DATA bucket probe
and the Processor's lane flags, cursor ages and READ pointer
([ops-api.md](ops-api.md#get-apiopsv1health--the-release-postchecks-route),
[processor.md](processor.md#13-internal-health-and-the-release-postcheck)).
Everything it reads is read-only: `SELECT 1`, the applied-migration list, one
R2 `head` of `health/release-marker`, one capability snapshot, one
service-binding call. **No bank login, no collection, no credential rotation
and no backfill are part of a normal smoke check** (plan 11 §6), and nothing
synthetic is written to a financial view.

The check reads the route at most six times, 5 s apart, inside one 205 s limit.
It asks again after a broken connection, after a healthy answer from the
previous release and, since 2027-01-01, after a 503: the route answers 503 while
a store or the Processor does not answer (and for an unusable configuration,
which then fails on the last read), and a busy D1 causes that for a moment
([the run of 09:13 UTC that day](https://github.com/risu729/kogane/actions/runs/53117798957)
had deployed everything and failed on one such answer). A deployment that stays
degraded still fails, with `health_service_unavailable`. Every other status, a
redirect, an unreadable body and a failed assertion fail at once.

**How the sha gets in.** A Worker cannot know its own commit: the value comes
from the variable `RELEASE_SHA`, which is empty in the repository and stamped
into the App's and the Processor's configuration by
`mise-tasks/_lib/ci/release-sha.mjs` in the runner's checkout. The App's native
cf configuration reads that canonical variable when building. The stamp runs
**before** every bundle and the manifest are computed, so the manifest digests
the configuration that is actually uploaded and the re-verification before the
first upload still holds. A configuration that already carries a sha is an
error, not a second rewrite, and a declaration whose value is neither empty nor
a full lowercase sha (uppercase, non-hex, not a string) is refused as
`release_sha_invalid_declaration` rather than skipped as undeclared.

**When the service token is missing** the step fails with a message naming the
two secrets and this page's setup section. That is deliberate: skipping the
authenticated postcheck is exactly the hole that let a broken App pass.

What is still not checked: contract-level behaviour of a deployed Worker beyond
its own health (a synthetic terminal end to end in production is not part of a
release), and the collectors' build identity — their `/health` predates
`RELEASE_SHA` and carries `schemaVersion`, so for them CD proves reachability
and shape, not which commit answered.

### Rollback (plan 11 §7)

`rollback.yml` re-deploys an earlier commit with `sha` and an optional
`targets` list — the one place where a subset is deliberate, and the reason
`deploy.yml` has no such input. It is judged per target, against the commit the
ledger records for _that_ Worker (after one Worker has been rolled back, the
recorded release's own sha is the older commit while the others are still at
the newer one): a target recorded ahead of the commit is rolled back, one
already at it is left alone, and one recorded behind it or never recorded at
all refuses the run, because that would be a roll forward and a roll forward
goes through `deploy.yml`.

A release that comes after a rollback moves the Workers forward again, bad code
included. So before dispatching a rollback, stop merging and cancel the Deploy
run that waits; it does not run first, even when it is older, because it waits
outside `production-deploy`. Merge the fix or the revert, and only then
anything else.

Before any target code is checked out, the current trusted workflow also
requires that the target equal or descend from
`eeef1c87ead2ca9f1de8df261353d34427c49a84`
([#2335](https://github.com/risu729/kogane/pull/2335)). This is the oldest
supported production code, including for a one-Worker rollback:

- [#206](https://github.com/risu729/kogane/pull/206), commit
  `49d5d65e511101923127e874dcb16129237bfd9d`, removed the legacy ingestion
  Workers; migration `0042` removed obsolete CORE projection tables. Earlier
  releases can require resources or tables that no longer exist.
- #207 removed the public demo Worker and shared synthetic rendering;
  migration `0043` removed audited synthetic bootstrap metadata.
- #2335 stopped reading and writing the release-candidate tables
  ([ADR 0162](adr/0162-remove-release-candidates.md)); migration `0191` drops
  them. An older Processor reads tables that no longer exist. The floor
  includes all three retirements.
- [#2272](https://github.com/risu729/kogane/pull/2272) removed the maintenance
  re-survey lane ([ADR 0050](adr/0050-maintenance-survey-proposals.md));
  migration `0192` drops its tables. It is older than #2335, so the floor
  already covers it.

A migration-list prefix alone does not prove compatibility after a destructive
retirement. The existing prefix check remains an additional requirement: the
target may not require migrations absent from the deployed database. Rollback
applies no migration and restores no database. Both the floor and the existing
ledger/manifest checks must pass; release mode and a narrowed `targets` list
cannot bypass the floor.

Dispatch the current `rollback.yml` from `main`, specifying the old commit only
in `sha`. The floor is embedded in the trusted workflow rather than read from
the old checkout, which may not know the retirement exists. Every
commit at or above the floor has the mise automation layout, so the workflow's
branch for the older layout is no longer reached. Historical
workflow reruns do not acquire new workflow protections and are not a supported
rollback procedure. Future retirements must establish an immutable compatible
commit boundary and activate its workflow floor before irreversible production
cleanup. Never lower the floor to make an old release pass. The exception is a
retirement that takes nothing any other Worker needs: a rollback gate that
refuses the retired Worker is then enough, and the others keep their rollback
targets. The V Point Pay Worker
([2026-12-23](legacy-retirement.md#retired-v-point-pay-app-worker--2026-12-23))
is that case.

The floor does not cover the old collector logins deleted on 2026-12-27
([ADR 0160](adr/0160-collector-logins-from-recludat.md#amendment-2026-12-27-utc--the-old-logins-are-deleted)
lists the collectors). It was not raised, because that would also refuse
rollback targets that the App and the Processor can still use. A collector
rolled back to a commit from before its move to Recludat can't sign in. So fix
such a collector forward, and when rolling other Workers back that far, name
them in `targets` and leave these collectors out. Without `targets` such a
rollback would probably stop before the Processor and the App: the older
configurations of four collectors (Mizuho, Mobile Suica, PRESTIA, SBI VC Trade)
still require the deleted secret, and `cf deploy` refuses a Worker that lacks a
required one (read from its source, not tried).

Its record is per target: the Workers it rolled back are recorded at the older
commit and the others keep the commit the previous record gave them. So the next
release sees a mixed environment for what it is and moves each Worker forward
from where it actually is, instead of treating one rolled-back Worker as proof
that the whole commit is live.

| Problem                      | What to do                                                                                                    |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------- |
| App or Processor code defect | `rollback.yml` with the last good, schema-compatible commit and that Worker in `targets`.                     |
| A collector defect           | Roll that source's Worker and flags back, but not past its move to Recludat. Stored runs stay as evidence.    |
| READ projection defect       | Point back at the previous complete snapshot, or make it unavailable and rebuild. CORE is not touched.        |
| READ database lost           | Create an empty one, apply the schema, rebind, rebuild. No CORE restore.                                      |
| CORE data defect             | Audit and repair forward. A whole-database restore is a separate incident, not a rollback (operations.md §4). |
| Credential rotation defect   | Keep the previous generation per source and switch after verifying. Never from CD (docs/credentials.md).      |

What a code rollback does **not** undo: applied migrations, objects already
written to R2, decisions and seals already recorded, and any external state a
collector changed. Before relying on a rollback for a release, check that its
cleanup step has not already removed what the older code reads.

### Required GitHub and Cloudflare settings

The integrator cannot create any of these. The repository owner must, once:

1. **Environment** `production` (Settings → Environments → New environment).
   Deployment branch rules may be left open: the workflow already refuses a
   commit that is not on the default branch. Required reviewers are optional;
   with them, an overtaken run waits for an approval before reporting that it
   has nothing to do.

2. **Environment secret** `CLOUDFLARE_API_TOKEN` — a token with **Editor on
   the 24 individual deployed Workers** named by `infra/deploy-order.json`
   (`deploy: true`), plus these account permissions:
   - `D1: Edit` — apply CORE and READ migrations and the ingest client
     declaration;
   - `Queues: Edit` — update the Processor's existing queue consumer
     configuration;
   - `Containers: Edit` — publish the GlobalPass, SBI Shinsei and St.George
     images and applications;
   - `Connectivity Directory: Admin` — deploy existing direct Tunnel VPC
     bindings.

   Existing R2 and D1 bindings are authorized by the individual Worker Editor
   role; they do not require independent storage permissions merely to bind
   ([binding authorization](https://developers.cloudflare.com/workers/authorization/#bindings)).
   The pinned Wrangler inherits an unchanged existing R2 binding, and retains
   named bindings when bucket-metadata provisioning is unavailable. CD performs
   no direct R2 object operation. `Account Settings: Read` is also unnecessary
   with the explicit `CLOUDFLARE_ACCOUNT_ID`. Both account permissions were
   removed from the production token on 2026-10-05; an actual full release,
   rather than a same-commit ledger skip, verifies those credentials.

   Direct Tunnel bindings require Admin rather than Bind
   ([Cloudflare VPC roles](https://developers.cloudflare.com/workers-vpc/api/#required-roles)).
   The token cannot create a Worker. Deploying a name it has no Editor role on
   answers 403 and stops the release before the Workers that follow, and a
   binding to a Worker that does not exist fails the Processor's deploy. So a
   new Worker enters the release in this order: a request PR in
   [risu729/infra](https://github.com/risu729/infra/blob/main/docs/cloudflare.md#request-one-private-worker)
   creates the empty Worker, with the owner's approval for that name; a second
   PR there gives this token Editor on it; and only then does a PR here set
   `deploy: true`, add its deploy steps and bind it to the Processor. On
   2026-12-23 the EPOS Worker was merged without the first two steps and every
   release stopped at it until it was taken out.
   No Workers Previews, KV, Tail, zone, R2 object or account-settings permission
   is granted by this setup. A Worker's runtime secrets remain out of band,
   except the three in [Worker secrets](#worker-secrets).

3. **Environment (or repository) variable** `CLOUDFLARE_ACCOUNT_ID` — the
   account id, already recorded in `infra/resources.json`.

Both must be reachable from the _called_ workflow, which is why both callers
pass `secrets: inherit` (above). The release job's preflight step fails
immediately, before any migration or upload, if either resolves to an empty
string — which is what a secret that exists only at another scope, or a caller
that stopped inheriting, looks like from inside the job.

4. **Cloudflare Access service token**, for the authenticated postcheck
   (Zero Trust → Access → Service auth → Create service token; name it for what
   it is, e.g. `kogane-release-postcheck`). The Client Secret is shown once.
   - Add a policy to the **`kogane-evidence-browser` Access application** with
     action **Service Auth** and the include rule **Service Token → that
     token**. It sits next to the existing `default` Allow policy; a Service
     Auth policy does not go through the identity or WARP requirements, which
     is why it must name that one token and nothing broader.
   - Environment secrets `CF_ACCESS_CLIENT_ID` (the token's Client ID) and
     `CF_ACCESS_CLIENT_SECRET` (its Client Secret).
   - Deployment variable: add the token's Client ID to `HEALTH_PROBE_TOKENS` in
     `services/app/wrangler.jsonc` as a one-element JSON array, e.g.
     `"HEALTH_PROBE_TOKENS": "[\"<client id>.access\"]"`. The App verifies the
     Access JWT itself, so the token has to be listed there as well as allowed
     by the policy: Access decides who reaches the Worker, the Worker decides
     who may read the health route. Cloudflare puts the Client ID in the JWT's
     `common_name` claim; use exactly the value the claim carries.

   Until all three exist the release fails at the authenticated postcheck,
   after the uploads. That is the intended direction: an unchecked App is the
   failure this postcheck exists to prevent. The token grants the health route
   and nothing else — it is not a subject, so it cannot reach a command, an
   operation or any evidence route.

Bank credentials stay where they are, per source, and are never placed in
GitHub. The deploy Action's `secrets-json` input sends only the three values in
[Worker secrets](#worker-secrets), and a test fails on any other (G5-17). Note
what this does _not_ remove: whoever can deploy a collector can deploy code that
reads that collector's secrets at runtime (plan 12 §5). These changes remain
subject to CI and the existing branch rules.

### Enabling it the first time, under supervision

1. Create the environment, the secret, the variable and the Access service
   token above. Until the Cloudflare secret and variable exist, the release
   fails at the preflight step — after the build, before the deployment record,
   the migrations and every upload; until the service token exists it fails at
   the authenticated postcheck, after the uploads. Create all four before the
   next merge, or expect one red run.
2. Run `Deploy` manually (`workflow_dispatch`) with the current `main` sha. It
   deploys every Worker the ledger marks `deploy` — there is no `only` input,
   because a partial release used to record the whole commit as live and leave
   the rest behind (above). All twenty-four, 22 collectors and two consumers,
   are already dry-run on every commit, and the run stops before its first
   upload if anything about the checkout, the credentials or the manifest is
   wrong. If a smaller first blast radius is wanted anyway, the honest way is a
   reviewed change: set `deploy: false` for the others in
   `infra/deploy-order.json` and remove their deploy steps (the ledger test
   requires the two to agree), release, then revert that change.
3. Check the run summary: the recorded release, what the ledger could and could
   not account for per Worker, the migration listings before and after the
   apply, both postcheck results, and the `N/N deployed` line. Check the
   Deployments tab shows one `production` deployment whose payload names every
   Worker with the commit it is at, and download the `release-progress-<sha>`
   artifact once to see what the run recorded about itself.
4. Re-run the same dispatch. It must report _"every deployable Worker is already
   recorded at …; nothing to do"_ and deploy nothing.
5. Dispatch `Deploy` with the previous `main` sha. It must report _"a newer
   release … covers every deployable Worker"_ and deploy nothing (G5-12).
6. Run `Rollback` with the previous `main` sha and `targets: ingest`, confirm
   the Worker version changed in the Cloudflare dashboard and that the new
   record shows `ingest` at the older commit and the other four at the newer
   one, then run `Deploy` with the current sha again — it must deploy `ingest`
   alone, because that is the only Worker that is behind.
7. Only then let the automatic path run: merge something small and watch
   `CI` → `Deploy` (G5-07).

### What is verified locally, and what is not

Verified in CI on every commit, with synthetic data only:

- the ledger interlock and the rollback prefix rule, against a real git history
  in a temporary repository, including the per-Worker decisions — a covering
  record skips, a partial one resumes with exactly the missing Workers, a
  Worker at a newer commit is left alone, a diverged history fails — the two
  record versions, the per-target rollback record, and what a run records about
  itself from its step outcomes (`scripts/release.test.ts`);
- the manifest: determinism over the same tree, `migrations_dir` read from the
  Wrangler configuration, bundle digests that ignore source maps, secret
  **names** only, and a changed input reported by field name;
- the deploy ledger against `infra/workers-ci.json`, the deploy steps against
  the ledger's order and each one's `deploy-<name>` id, the absence of a subset
  input on the release path, that every caller inherits the environment secrets,
  that the credentials are checked before anything is applied, the absence of a
  preview lane or a second environment, and the absence of any collector secret
  name in an Actions file outside `RELEASE_SECRETS`
  (`mise-tasks/_lib/deploy-order.test.ts`);
- that every collector directory is a CD target with a bundle task that
  exists, that exactly one health route is authenticated and the Access token
  reaches exactly one step (`mise-tasks/_lib/deploy-order.test.ts`);
- the build-identity stamp: one variable, one occurrence, an already-stamped
  configuration refused, and the repository's own configurations committed
  empty (`scripts/release-sha.test.ts`);
- both health routes against the real Worker, the real migrations and a
  synthetic store: refused without an Access assertion, refused for an unlisted
  service token, refused for an agent subject, degraded with 503 when the
  Processor cannot be reached, and refused on the Processor for a caller that
  did not arrive through the service binding
  (`services/app/test/health.test.ts`,
  `services/processor/test/internal-health.test.ts`);
- arbitre (`--profile pedantic`, online under hk's `ci` profile in CI) and
  gh-actions-lock on every workflow.

Not verifiable without a live deployment, and therefore listed as such: that
the Cloudflare token's scopes are sufficient, that `wrangler d1 migrations
apply --remote` succeeds against the production database, that the uploaded
Worker serves traffic, that the `workers.dev` hostname in the ledger is
reachable, and that the `workflow_run` chain actually starts after a merge.

## Acceptance coverage

`scripts/ci-configuration.test.ts` checks complete GitHub API pagination and
Renovate's stable shared-preset pin and local grouping contracts. Deployment
contracts remain in the release and workflow tests.

| Acceptance | Covered by                                                                                                                                                                                                                                                                              |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| G5-07      | Live only: the merge push starts `CI`, whose successful run on `main` starts `Deploy` (push event, this repository, `main`). Proven by the first merge after enabling CD.                                                                                                               |
| G5-08      | Workflow inputs are passed as data; shared GitHub API pagination fails closed on incomplete or invalid collections.                                                                                                                                                                     |
| G5-09      | CI runs the deploy Action in `dry-run` mode with no account or token, and the release job builds and dry-runs before any credential is in scope. Both asserted.                                                                                                                         |
| G5-10      | Tests: no workflow declares an environment other than `production`, uses a preview mode or a preview alias. The deploy ledger carries no preview target.                                                                                                                                |
| G5-11      | Tests: a changed lockfile, configuration, migration or bundle is reported by field name. The workflow re-verifies the manifest immediately before the first upload.                                                                                                                     |
| G5-12      | Tests: a commit every Worker is already recorded at stops without deploying, a partial record resumes with the missing Workers only, a Worker at a newer commit is left alone, and a diverged history fails. Live: the Deployments API is the record it reads.                          |
| G5-13      | `production-deploy` with `cancel-in-progress: false` and `queue: max` on the called job. Tests assert the separate rollback caller queue; only the inner lock permits migrations. Live serialization remains a hosted check.                                                            |
| G5-14      | Tests: explicit RPC dependencies are ordered and the workflow deploy steps follow them (ADR 0039).                                                                                                                                                                                      |
| G5-15      | Tests: every ledger entry still carries the Wrangler `name` its configuration declares, so a directory move cannot create a new resource.                                                                                                                                               |
| G5-16      | Tests: the trusted pre-checkout floor rejects pre-retirement targets and API failures; rollback also refuses a target that is not an ancestor or whose migration list is not a prefix; its record keeps the deployed migration list and is per target. No workflow restores a database. |
| G5-17      | Tests: only the credential preflight, the migration steps, the ingest client step and the deploy steps reference the Cloudflare token, `secrets-json` sends only `RELEASE_SECRETS`, and no other collector secret name appears in an Actions file.                                                                                   |
| G5-18      | Completed: legacy Workers and notification paths were retired after archival and empty-backlog verification; see legacy-retirement.md.                                                                                                                                                  |

## Issue labels

Recorded 2026-12-20 at 17:36 UTC. Use the
[issue rules](../AGENTS.md#issue-labels) to classify the work. Pick areas by the
affected part of Kogane.

- Use `area: collectors` for fetching and parsing provider data.
- Use `area: ledger` for accounts, events, reconciliation and balances.
- Use `area: valuation` for prices, cost basis, gains and portfolio values.
- Use `area: mcp` for client access and the tools clients call.
- Use `area: web` for the browser interface.
- Use `area: infra` for deployed resources and runtime configuration,
  `area: ci` for build and release workflows and `area: dependencies` for
  dependency updates.

## Renovate

`.github/renovate.json5` pins a stable release of the shared
`risu729/renovate-config` preset, which already pins versions, automerges minor
and digest updates, and keeps `compatibility_date` in `wrangler.jsonc` in step
with Miniflare. The shared preset also excludes independent updates to
mise-generated dependency graphs, whose digests belong to `mise.lock`. Kogane
adds only a Cloudflare Workers group (wrangler, Miniflare, `@cloudflare/*`) and
keeps the type packages in the shared `typescript` group. Renovate pull requests
use `Checks` and `Processor` and native auto-merge, subject to the same
configured branch rules.

Recorded 2026-12-20 at 16:58 UTC. The owner reserves labels for issues.
Local Renovate rules no longer add `workers` or `deployed` to pull requests.
The Workers dependency group still updates together.

The trusted workflow refuses pre-alarm release/rollback targets before checkout
and before any production mutation. Removing the ScheduleAlarm class requires a
separate retirement migration; it is not an ordinary old-commit rollback.

## App hostname

infra manages `kogane-mcp.takuk.me`: its DNS and how it reaches the App. No
configuration here declares it
([ADR 0047 amendment](adr/0047-mcp-client-connection.md#amendment-infra-manages-the-app-hostname-2026-12-25)).
A release neither attaches nor detaches it: `cf deploy` leaves domains and
routes alone when none are declared.

- `workersDev: true` stays explicit in both App configurations. cf turns
  workers.dev on for a Worker that declares no hostname, route or setting, so
  the default would be the same today, but the web pages, the release postcheck
  and the schedule alarm bootstrap depend on that address.
- **Older commits.** Commits before 2026-12-25 declare the hostname. A run that
  deploys one, a rollback or not, first deletes that line from both App
  configurations of its checkout, so the App can still go back to them. A
  declaration in another form is refused before any production write.
- The postcheck uses the workers.dev address, so it does not show whether
  `/mcp` answers on its hostname. After a change to the hostname, make the
  [unauthenticated discovery](agent-api.md#connecting-an-mcp-client) request.
