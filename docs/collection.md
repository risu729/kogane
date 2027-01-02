# Evidence Collection

Current source timing and overlap/maintenance controls are in
[schedules](schedules.md). The source-by-source implementation notes below
include earlier Cron-based rollout descriptions; those trigger claims are
superseded by ADR 0039. Active Worker Cron arrays are empty. Daily collection
and SBI VC keepalive use Processor-owned alarm jobs.

Collection starts before modeling. The goal of the first working system is:

> Everything visible on a financial site or in an export is saved in a form
> that can be fully re-processed later.

No categorization, no transfer detection, no accounting happens at this
stage. Real data accumulates first; the observation schema is designed after
enough messy reality has been seen (pending → posted changes, amount/date/ID
changes, duplicates, refunds, card settlements, FX and fees, broker
valuations, reward expiry).

## No Infrastructure Yet

The "see real data before freezing a schema" principle applies to the raw
layer itself. Which artifact metadata is worth keeping, how the source
allowlist should be structured, and what the ingestion tables look like are
all modeling decisions — so they are made _after_ real captures have been
inspected, not before.

This is possible because a Kuebiko capture directory is already a complete
raw archive: content-addressed bodies plus append-only NDJSON metadata.
Collection therefore starts with no server, no database, and no custom code
at all. Captures live on local disk (backed up, see below) and lose no value
by waiting — importing them into cloud storage later is a retroactive,
idempotent batch operation.

## Capture with Kuebiko

[Kuebiko](https://github.com/risu729/kuebiko) is a passive Chrome CDP capture
tool: it launches a dedicated browser profile and saves every response body
(content-addressed by SHA-256) plus append-only NDJSON metadata while the
user browses manually.

This maps almost 1:1 onto Kogane's raw layer:

```text
kuebiko run directory      →  fetch_run
metadata.ndjson line       →  fetch_artifact (URL, method, status, timing)
bodies/<sha>.<ext>         →  raw_object (content-addressed blob)
```

The workflow: periodically (e.g. weekly) launch Kuebiko, log into each
financial site in the dedicated profile, browse balances and statements as
usual, close the browser, then run the importer. Ordinary manual account
checking doubles as data collection.

A key side benefit: `metadata.ndjson` records which internal JSON APIs each
site's own frontend calls, with real request/response pairs. When a source is
later automated, the scraper can usually replay those internal APIs instead
of parsing HTML, and the request shapes come from captured reality instead of
guesswork. The observation period is not throwaway work — the captures are
already evidence.

## Backup

Captures contain credentials and full financial pages, and they exist only
on one local disk. Until cloud ingestion exists, the capture root (and the
exports folder) is synced to private Google Drive storage as a whole
directory — a schema-free backup that commits to nothing about the data's
structure. R2 is not needed while nothing on Cloudflare reads the data.

## Importer (later)

Once the raw layer schema has been designed from real captures, a local CLI
imports a finished capture run:

```text
kogane import-kuebiko <run-dir>
```

- Reads `metadata.ndjson`, matches each entry's URL against the source
  registry (per-source domain/path allowlists).
- Uploads matched response bodies and trimmed metadata to the ingestion API.
  SHA-256 dedupe makes re-runs idempotent, so old capture directories can be
  imported (or re-imported) at any time.
- Unmatched hosts are reported for review; genuinely financial ones get
  added to the registry, the rest (ads, analytics, unrelated browsing) are
  dropped.

Batch import after the run is preferred over a real-time Kuebiko plugin: it
works on past captures, keeps network activity out of the capture loop, and
is trivially re-runnable. A plugin can be added later if live forwarding
becomes useful.

### Privacy rules for upload

Captures contain credentials. The importer enforces:

- Request headers are never uploaded (they contain `Cookie` /
  `Authorization`).
- Authentication request bodies are never uploaded or retained as evidence;
  they can contain IDs, passwords, OTPs, and anti-bot tokens. Only a keyed or
  access-controlled diagnostic hash may be recorded when operationally needed.
- Akamai/browser sensor telemetry is excluded from normal evidence ingestion.
  Its payload can fingerprint the browser and is not financial source data.
- Only allowlisted sources are uploaded at all.
- Uploaded metadata per artifact: URL, method, status, MIME type,
  timestamps, response body hash.

The R2 bucket is private; the ingestion API requires a bearer token stored as
a Worker secret.

## Other Ingestion Paths (later)

Not everything flows through the browser capture. Until the ingestion API
exists, exports are simply collected into the backed-up folder; afterwards:

```text
kogane ingest-file <path> --source <source-id>
```

for CSV/OFX/QIF exports, statement PDFs, and other downloads (browser
downloads are not reliably captured via CDP). Email statements and direct
API integrations are later additions; all paths converge on the same
ingestion API and the same raw layer.

Preferred order when adding a source, cheapest first:

1. Official CSV/OFX export
2. API (official or replayed internal API)
3. Email statements
4. Browser automation
5. Manual entry

These are direct-source paths: Kogane prefers the institution's own export,
API, website/app, or statement. An aggregator is optional reconciliation
evidence only, not the default collector and not the sole raw source. See
`docs/source-policy.md`.

For several sources this work is already done by existing tools:
`smcc-meisai-scraper` parses the Vpass card CSV, and `pnsk-lab/mnie` has
`fetch`-based internal-API clients for SBI Securities, SMBC, Mobile Suica,
and PayPay. See `docs/tooling.md` for the full catalog, the raw-evidence
adaptation each needs, and the local-auth / cloud-ingestion split.

## Ingestion API (later)

A sketch, to be finalized together with the raw schema:

```text
POST /ingest/artifact     one raw object + artifact metadata
POST /ingest/run          open/close a fetch run
```

The Worker stores the blob in R2 under its SHA-256 (skipping if present) and
records the fetch run, artifact, and raw object rows in D1. The API does no
parsing — ingestion must stay dumb so any future client (importer, scraper,
email handler, manual upload) can use it unchanged.

## Automation Phases

1. **Now — manual, no code.** Weekly Kuebiko session across all accounts;
   CSV/PDF exports saved into a designated folder; everything backed up to
   Google Drive. Data accumulates with zero maintenance.
2. **Next — analyze captures.** Aggregate the accumulated metadata per
   source to characterize each site (internal JSON APIs vs HTML, noise
   ratio, change frequency), design the raw layer schema and allowlist from
   that evidence, and identify stable endpoints worth replaying.
3. **Later — automate per source, selectively.** Replay internal APIs where
   possible, browser automation only where necessary, on Cron triggers where
   feasible. A source that needs a native impersonating client may run in a
   short-lived Container with only source-scoped credentials; see
   `docs/authenticated-collectors.md` and `docs/credentials.md`. Sources that
   rarely change can stay manual forever.

## Shared DATA bucket per source (U09)

Unified plan U09 (chapters 03, 12, 13; decisions D12/D13). Every collector
holds one R2 binding, `DATA`, to the central bucket `kogane-raw-evidence` and
persists each run through `packages/collection`
([collection-contract.md](collection-contract.md)): content-addressed objects
under `objects/<2 hex>/<sha256>` and, written last, the run's `terminal-v1`
manifest at `runs/<source>/<runId>/terminal.json`. The Processor registers
that terminal in process, from the R2 notification or its bounded `runs/`
scan ([processor.md](processor.md)). The same bytes are never stored twice
(G1-15).

This is the only collection path. The per-source buckets, the importer that
copied a staged run into central storage, and the `COLLECTION_TARGET` switch
that chose between the two paths were retired on 2026-09-13
([legacy-retirement.md](legacy-retirement.md), [rollout.md](rollout.md)). No
collector reads a target variable or holds an importer binding. Where a
section below mentions the legacy path or the importer, it describes what the
shared bytes were checked against, not a path that still runs.

Rules that hold for every collector below:

- A failed provider logout or sign-off after all planned units were collected
  and stored never lowers the run outcome or its run/unit coverage. The
  immutable terminal records an auxiliary run report with `reportRef: logout`,
  `reportKind: logout`, `outcome: failed` and the closed code
  `safeErrorCode: logout_failed`; it does not put that code on the run or its
  units. Collection failures before completion and persistence failures retain
  their existing outcomes. No provider error text is kept. This policy follows
  the owner decision of 2026-11-08 13:26 UTC
  ([ADR 0044 amendment](adr/0044-smbc-resume-publication.md#amendment-2026-11-08-logout-after-complete-collection)).
  SMBC Direct and GLOBAL PASS also log a `logoutFailed` boolean; PRESTIA bank
  retains its `signoffFailed` boolean in its returned/scheduled run record.
  The flag remains readable from `readTerminal` after the run; the Processor
  currently derives only terminal run/unit reports for CORE, so collection
  quality screens do not yet display the auxiliary flag.

- The stored bytes are the collector's own sanitizer output, the same bytes
  the retired importer used to receive. A provider response that carries
  credentials, cookies or session material is never stored as it is.

- `providerOutcome` is the run's own outcome (`success`/`partial`/`failed`)
  and is never widened; a `partial` run keeps its coverage gap (G1-08) and a
  `failed` run persists no artifact, so it cannot read downstream like an
  observation of zero (G1-09).

- A failed put returns `incomplete` with a checkpoint and no terminal: the
  run is not reported as complete, and only codes and counts are logged
  (G1-01, G3-08).

- **The registration contract**
  ([ADR 0021](adr/0021-collector-registration-contract.md)). A terminal states
  what the Processor needs to register and seal it, and nothing more:
  - every `collector_derived` artifact has a transformation whose output it
    is: `extracted` or `reencoded` by the collector (named `collector-<id>`
    or by its own transformer id) at the producer version, whose
    `inputArtifactKeys` name the kept artifacts it was derived from, or are
    empty when the input was never stored — which registers as
    `source_bytes_not_available`, never as an invented parent;
  - bytes a sanitizer produced are a `sanitized_provider_capture` with a
    `redacted` step; a provider role (`provider_*`) carries the provider's
    bytes with no step at all (CORE seals a provider role only with
    `decrypted` or `extracted` steps);
  - the collector's own run manifest is `collector_manifest` and names no
    unit; a unit's `artifactCount` is exactly the number of artifacts whose
    `unitKey` is that unit;
  - a range at `month` precision states `YYYY-MM`.

  `services/processor/test/collector-plans.test.ts` runs every collector's
  real `*RunPlan` function through registration against the whole CORE schema
  and the ingest bootstrap, and fails when any of these is broken.

- The terminal contract has optional `operationId`/`attemptId` fields. An
  operations-API collection reaches a collector through the same private named
  RPC the alarm uses (`ScheduledCollection.runOperation`, which runs the
  connection's own `runScheduled` job under the same lease) and is linked to its
  runs by the run ids the collector reports, stored on the operation
  ([ADR 0048](adr/0048-operation-collector-dispatch.md),
  [ops-api.md](ops-api.md#collector-execution-adr-0048)); no collector writes
  `operationId` into the terminal on that path. Acceptance is not execution: a
  request is started by the Processor's dispatch lane, and it collects the job's
  daily scope, and for some sources the whole history as well
  ([ADR 0158](adr/0158-recent-months-daily.md#what-a-requested-run-reads)),
  not the requested window. See [current status](current-status.md) and
  [schedules](schedules.md).

- **One copy** (plan 00: the original is stored once; no standing
  collector-side → central double copy). A run is written only into `DATA`.
  sbi-shinsei, globalpass and sbi-vc-trade hold every artifact of a run in
  memory until the terminal is written, so nothing structural depends on a
  staging object and nothing is staged; their end-to-end tests assert zero
  staging puts. The one bounded exception is smbc-direct, whose chunks span
  Durable Object alarms and are staged under its run prefix inside `DATA`
  until the terminal is written (see its section).

- Current deployment order: collectors, then Processor, then App; health
  verification precedes future alarm bootstrap
  ([rollout.md §4](rollout.md#4-deployment-order)). There is no collector
  legacy mode to roll back to, and a release that needs the retired Workers
  or buckets is not a valid rollback target. Terminals already written stay
  valid and are picked up by the Processor's bounded `runs/` scan. Moving to
  the shared bucket added no cron or scheduler, so it never doubled provider
  access (11 §4).

### Logout audit (2026-11-08)

This audit covers every deployed collector's `src/` and `container/` paths.
Provider logout is distinct from closing a local browser, relay, HTTP reader or
container; this decision changes provider sign-off only. Session persistence,
refresh, approval, acquisition and publication failure handling stay as before.

| Collector      | Previous post-collection behavior                                                                                                                                  | Current behavior                                                                                                                                                                                                                                                                                      |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SMBC Direct    | Logout failure appended `logout_failed` and made all completed chunks partial and ineligible for parsing.                                                          | Complete acquisition remains successful, retains `logoutSucceeded: false`, and publishes the auxiliary report. Failure cleanup before completion still appends its failure code.                                                                                                                      |
| PRESTIA bank   | Sign-off was caught; success and acquired balance survived, but `signoffFailed` was only in the run result/log.                                                    | The same result plus the durable auxiliary terminal report.                                                                                                                                                                                                                                           |
| GLOBAL PASS    | `signOut` swallowed count, visibility, click and load errors or a missing control. An unexpected escaping error could fail collection.                             | Sign-off detects those failures, emits a closed logout record, and the Worker records the flag without changing acquisition or rolling-window coverage. Its stream still validates month/page completeness, ordering and shape; browser/relay teardown failure remains a separate collection failure. |
| MyJCB          | No provider logout. The logout control is an authenticated-page check. `login.close()` in `collectConnection` closes the browser in `finally` and can still throw. | No provider logout to change; browser closure behavior retained.                                                                                                                                                                                                                                      |
| Vpass          | Shared session retained; per-card collection has no provider logout.                                                                                               | Unchanged.                                                                                                                                                                                                                                                                                            |
| SBI Securities | Domestic/foreign/main-site collection has no provider logout.                                                                                                      | Unchanged.                                                                                                                                                                                                                                                                                            |
| SBI VC Trade   | Encrypted gateway session retained and refreshed; no provider logout. Passkey bootstrap closes its browser before collection.                                      | Unchanged.                                                                                                                                                                                                                                                                                            |
| SBI Shinsei    | No provider logout. Container browser/relay cleanup uses `diagnostic.cleanup`, which logs and catches failures.                                                    | Unchanged.                                                                                                                                                                                                                                                                                            |
| Mizuho         | Per-run login and collection have no provider logout.                                                                                                              | Unchanged.                                                                                                                                                                                                                                                                                            |
| St George      | No provider logout. Browser/relay close failures are caught by the container cleanup.                                                                              | Unchanged.                                                                                                                                                                                                                                                                                            |
| Sony Bank      | Per-run authenticated request client has no provider logout.                                                                                                       | Unchanged.                                                                                                                                                                                                                                                                                            |
| Mobile Suica   | History session retained; no provider logout. Browser bootstrap closes before history collection.                                                                  | Unchanged.                                                                                                                                                                                                                                                                                            |
| Money Forward  | Session-based collection has no provider logout.                                                                                                                   | Unchanged.                                                                                                                                                                                                                                                                                            |
| V Point        | Email-code session retained; no provider logout. Email ingestion has no provider session.                                                                          | Unchanged.                                                                                                                                                                                                                                                                                            |

### Terminal `source` ids and CORE source ids

A terminal names the collector's own source id. The Processor maps it to the
CORE source id through the closed table `COLLECTOR_SOURCE_IDS` in
`packages/application/src/collection/descriptors.ts`
([processor.md §3.1](processor.md#31-collector-ids-core-source-ids-and-producers));
no collector carries the CORE id.

Its `producer` is `collector-<collector id>`, the terminal's own `source`
with the prefix `collector-` (`collector-vpass`, `collector-prestia-globalpass`,
`collector-v-point-pay-email`), because that is the producer of the
Processor's route for the source; a terminal naming any other producer is
refused as `inactive_ingest_route`
([ADR 0014](adr/0014-collector-producer-ids.md)).
`tests/collector-producers.test.ts` checks every collector's terminal
constants against the routes in `config/ingest-clients.json`.

| Collector Worker                   | Terminal `source` (`runs/<source>/…`) | CORE source id     |
| ---------------------------------- | ------------------------------------- | ------------------ |
| `kogane-sbi-shinsei-collector-poc` | `sbi-shinsei`                         | `sbi-shinsei-bank` |
| `kogane-globalpass-collector-poc`  | `prestia-globalpass`                  | `global-pass`      |
| `kogane-sbi-vc-session-poc`        | `sbi-vc-trade`                        | `sbi-vc-trade`     |
| `kogane-smbc-direct-backfill-poc`  | `smbc-direct`                         | `smbc-bank`        |
| `kogane-mizuho-collector`          | `mizuho-bank`                         | `mizuho-bank`      |

### Failed terminal codes at registration

Migration 0086 adds nullable `collection_runs.provider_failure_code`.
Registration copies the validated run-level `safeErrorCode` only for
`providerOutcome: failed`, including both a refusal with `provider_run_failed`
when no provider bytes exist and a failed run whose captured bytes register. The
code must match the manifest vocabulary (`^[a-z0-9][a-z0-9_-]{0,99}$`); absent
or invalid codes stay NULL. Unvalidated terminals, success and partial outcomes
never supply this column. The value is immutable with the sighting; duplicate
delivery cannot replace it. Existing rows stay NULL and no historical R2
terminals are backfilled.

Collection quality exposes the reason as `failureCode` beside the registration
reason, through the existing closed-code normalization: hyphens become
underscores, and codes outside the display grammar become `unclassified`.
This read adds no provider call or automatic retry. See
[collection quality](read-model.md#collection-quality).

### Is anything stuck? (the collection status view)

`GET /api/collection-quality?view=status` and `kogane_collection-quality_read`
with `{ view: "status" }` answer, one line per configured job, whether its
collection works
([ADR 0045, amendment of 2026-11-19](adr/0045-collection-quality-read.md#amendment-2026-11-19-a-status-view-one-line-per-configured-job);
the collection quality page shows it as a table at its top). The default answer
is a summary held to 8 KB a page
([amendment of 2026-12-25](adr/0045-collection-quality-read.md#amendment-2026-12-25-the-status-view-answers-a-paged-summary-by-default)):
`states` counts every job by state, the lines come `needs-owner`, `failing`,
`degraded`, `ok`, `disabled`, a line leaves out empty lists, a zero failure
count and a `source` equal to the job, and `coverage.nextOffset` is where the
next page starts. `detail: "full"` is every line whole, in job order and
unpaged; the fields below are its. The rules, as the code applies them:

- A receipt that `failed`, was `uncertain` or `not_dispatched` is
  **recovered** when a visible successful fetch run (`success` with no
  failure, the predicate the summary's V Point recovery reads) of the job's
  CORE source completed strictly after the receipt finished (its start when
  it has none) and strictly before the job's next receipt started. V Point's
  daily `reauthentication_pending`, which its email follow-up run repairs
  about 20 seconds later, is such a receipt: its code stays under `lastRun`
  and the job reads `ok`, also before that run's parses publish on a later
  Processor tick. A re-authentication request stores nothing and fails, so it
  does not recover it; a failed or partial run does not either. Neither does
  any run when the source has a job for each of several accounts
  ([ADR 0165](adr/0165-one-account-per-run.md)), because a run does not say
  which job it belongs to.
- `failuresSinceSuccess` counts the receipts after the newest one that
  completed or was recovered, from the newest 101 (a running newest receipt
  is skipped, so the edge receipt can still end an exact count), and says
  `"100+"` (at least 100) when none of them is a success and the job holds
  more than 100. `failureCode` is the newest counted receipt's code.
- `state` is the first of `disabled` (not enabled), `needs-owner` (the newest
  counted code is `human_required…`, `manual_agreement_required`, or an
  unrecovered V Point session code; or a dataset's cells say
  `user_action_required`), `failing` (any counted receipt), `degraded` (a
  dataset's newest parsed capture is more than 3 Asia/Tokyo days old while newer
  captures are not published, or a usage check reads `in_use` or `overdue`) and
  `ok`. A maintenance window defers a job's next receipt; it writes no failed
  receipt, so it is none of these.
- `notPublishing` lists, per dataset some parser reads, the cells whose newest
  capture has no published parse, with their stored reasons (`unit_failed`,
  `run_not_successful`, `not_parse_eligible`, `parse_pending`, ...). A
  published parse with no observation (#450) is published and not listed.
- `uncollectedUse`, on a job whose source has
  [usage checks](#usage-checks-adr-0152), lists those that do not read unused,
  for a source with several jobs those of all its accounts on each of them:
  `in_use` (until a run reads it as unused), `unreadable` (the newest run could
  not tell), or `overdue` (none could tell for more than 35 Asia/Tokyo days, or
  ever), with `checkedAt` and the issue to take up. The summary names the checks
  no run could ever tell (`checkedAt` null) in `neverConclusive` instead. A
  disabled job stays `disabled` and leaves out a check that no run ever
  answered.
- `providerLinksCapturedAt`, `providerLinkErrors` and `providerLinkUpdates` on
  an enabled job that collects `moneyforward-me`, read the newest accounts index
  with a published `moneyforward-link-status` parse
  ([ADR 0132](adr/0132-moneyforward-link-status.md)): its capture time (null
  when no index has a published read), and the links MoneyForward itself shows
  as not updating there, by the collector's account ordinal: `state` (`error` or
  `unrecognized`), the closed `reason`, `failedAt`, and `lastFetchedAt` (when
  MoneyForward last fetched from the institution) with its Asia/Tokyo-day age.
  `unit` is the fetch unit the same run's `account-detail-NN.html` names, when
  it is a v2 identity, else null; no other run contributes a unit. The error
  list is empty when all links read `ok` or no index has been read. The updates
  list gives each `ok` link's last fetch time and age, both null if the provider
  omitted its date. The two lists share a bound of 64. A provider `source` is
  shown when all current eligible reviews of that stable unit agree and no
  review lost evidence. This identifies the institution even if the account
  match is unresolved. `directJob` names the row of this same answer that
  collects the institution directly, when all those reviews confirm the
  connection, the unit occurs once in the index, and exactly one job collects
  that source: a supported collection job or a stopped manual job
  ([ADR 0132](adr/0132-moneyforward-link-status.md#direct-collection-beside-a-link-2026-12-23-utc)).
  Compare its `state` and `lastSuccessAt` with the institution's
  `lastFetchedAt`. The job can cover several accounts, so this says nothing
  about one account. Neither list changes the job's `state` (owner decision
  2026-11-29): the job keeps `ok` or `failing` from its own runs. While the
  newest index's parse is pending, the previous read index is shown, with its
  own capture time. Each listed link adds about 310 bytes to the job's line. A
  line too long for a page (about 25 links in error, or 35 that update) is
  `413 result_limit_exceeded` in the summary, with `retryWith` naming
  `detail: "full"`, which serves it.

Limits: a recovery is seen only within the source's newest 100 runs; a
keepalive is reported on its own line; a disabled job's datasets are not read.

### Usage checks (ADR 0152)

A provider offers data Kogane does not collect because the owner holds or uses
none of it, or because no page with content was ever seen. Each scheduled run
checks whether that is still so and adds one report per check to its terminal's
`reports[]`, with `usageCheckReport(check, result, scope?)` from
`packages/collection/src/usage-check.ts`:

| `result`     | Meaning                                                        | Report outcome |
| ------------ | -------------------------------------------------------------- | -------------- |
| `unused`     | The page was read and shows nothing held or used               | `success`      |
| `in_use`     | It shows something Kogane does not collect                     | `partial`      |
| `unreadable` | It could not be read, or its shape is neither of the above two | `failed`       |

For example, `usageCheckReport("term-deposit", "in_use")` is
`{ reportRef: "usage-check.term-deposit", reportKind: "usage-check", scope:
"run", outcome: "partial" }`. A source whose runs each see one card or
connection passes an opaque, stable `scope`, which becomes the end of
`reportRef`. The report changes nothing else about the run: its outcome, units
and data are stored and published as without it.

Registration keeps the newest answer per source, check and scope in
`usage_check_state`, ordered by the run's completion. The checks are listed by
CORE source in `USAGE_CHECKS`
(`packages/application/src/collection/usage-checks.ts`), each with its catalogue
data type and issue; what no check watches gives its reason in
`WITHOUT_USAGE_CHECK`. A scope that stops answering while others go on is
`overdue`, or still `in_use`, until it is 70 days behind; then it counts as
closed.

### Artifact datasets at registration (ADR 0022)

A terminal names no parser dataset, and no collector adds one: the Processor
derives it at registration from what the terminal already states — the
artifact key, its role and its media type — through the closed table
`ARTIFACT_DATASETS` in `packages/application/src/collection/descriptors.ts`
([processor.md §3.4](processor.md#34-artifact-datasets-adr-0022),
[ADR 0022](adr/0022-registration-artifact-datasets.md)). The artifact tables
below are its source: a collector that renames an artifact, changes its role
or declares another media type leaves that artifact without a dataset, and so
unparsed, until the table follows. Vpass statement pages were withheld until
the collector's card binding matched the importer's
([ADR 0023](adr/0023-vpass-collector-card-binding.md)) and carry
`statement-page` since registration contract `terminal-registration-v3`
([ADR 0083](adr/0083-release-vpass-collector-statement-pages.md)); only a
successful card run's pages are parsed. A run registered under an earlier
version whose artifacts gain a dataset registers again under the new version
(its earlier artifacts were never parsed), and every other registration is
carried over unchanged, so no capture is parsed twice.

### Sony Bank (`services/collector-sony-bank`, `kogane-sony-bank-collector-poc`)

| Artifact key                                                                              | Role                         |
| ----------------------------------------------------------------------------------------- | ---------------------------- |
| `gross-balance.json`, `*-history-page-NNNN.json` (month-window pages prefixed `monthly-`) | `provider_response`          |
| `yen-history.csv`, `foreign-history-<ccy>.csv` (month-window CSVs prefixed `monthly-`)    | `provider_export`            |
| `wallet-history-YYYY-MM.html`                                                             | `sanitized_provider_capture` |
| `collection-summary.json`                                                                 | `collector_summary`          |
| `realised-gains-response.json`, `realised-gains-YYYY.json` (realised-gains run)           | `provider_response`          |
| `realised-gains.csv` (realised-gains run)                                                 | `provider_export`            |
| `delivered-documents.json`, `delivered-documents-NNNN.json` (documents run)               | `provider_response`          |
| `delivered-document-NNNN.pdf` (documents run)                                             | `provider_export`            |
| `manifest.json`                                                                           | `collector_manifest`         |

A daily run requests one range per currency, from the first day of the previous
JST month through yesterday, stored under the unprefixed keys, which are the
ones registration maps. A run on the 1st or the 15th in Tokyo, or a requested
one, requests two ([ADR 0158](adr/0158-recent-months-daily.md)): the month
window `defaultWindow` names (stored under the `monthly-` keys) and all retained
history through the same end date, with no start date (stored under the
unprefixed keys; [ADR 0099](adr/0099-sony-retained-history.md)). Every range
must pass the checks below.

For each currency/window, the first JSON history page's `countCnt` is the
expected total, already checked against every walked JSON page. A zero total
skips CSV; a positive total requires a CSV whose logical data-row count,
excluding the header and blank lines, equals that total. The collector uses
the shared CSV reader so quoted multiline cells and quote recovery count as
in parsing. This check runs before the history step returns any artifact, so a
refusal stops the core run with no JSON transaction fallback:
`history_csv_missing_with_transactions` (empty/missing body or failed CSV
HTTP request), `history_csv_count_mismatch` (short or long CSV), or
`history_csv_invalid` (invalid encoding/header). The allowlisted code is
stored at terminal, report and account-unit scope, without provider text or
amounts. Transport failures likewise stop the run. See
[ADR 0092](adr/0092-sony-history-csv-only.md).

The core steps run in order: `login`, `gross-balance`, `monthly-history`,
`retained-history`, `wallet` (`CORE_STEPS`, `src/sony-bank.ts`). Each step is
all-or-nothing across the eleven currencies. When one throws, the run keeps the
artifacts of the steps that finished, under the names a complete run gives them
(beside a full history the month window stays `monthly-*`, and a canonical
history name appears only once the retained step finished; a daily run has no
retained step and its one window has the canonical names), and keeps nothing of
the step that threw. It is then `partial` (`failed` with no artifact when
nothing finished that stores one, which is a stop at `login` or
`gross-balance`). A stopped run writes no `collection-summary.json` and, WALLET
being last, no WALLET page or `wallet-months` range. Its `manifest.json` adds
`coreSteps` (`completed`, `failed`, `notAttempted`), names the stopped step as
the failure's `operation`, and has a null `transactionCount` unless the step
that writes the canonical history finished. The terminal's code is the
allowlisted history reason above when there is one, else
`core_monthly_history_failed`, `core_retained_history_failed` or
`core_wallet_failed`; the account unit's `coverageStatus` is `partial` and it
carries that code (so its registered unit report is `failed`). `sonyBankRunPlan`
refuses a stopped run carrying an artifact no finished step produced, or one
stored under any name other than the one its dataset is stored under
(`core_partial_scope_invalid`); a refused plan writes no terminal, the Worker
logs `sony-bank-shared-persistence-refused` with the closed code, and the
occurrence fails with `collection_failed`. A partial core run is never parsed:
every Sony core dataset has run-scoped eligibility, so it is evidence only, and
the scheduler records it `completed` like any persisted `partial` run
([ADR 0099, amendment 2026-11-18](adr/0099-sony-retained-history.md#amendment-2026-11-18-a-mid-core-failure-keeps-the-finished-steps-as-a-partial-run)).
The realised-gains and documents runs are read only after a complete core.

Sanitizer: the collector's own `sanitizeWalletHtml` (Sony Bank Wallet
statements), the same pass the retired legacy path applied before the importer
forwarded the object verbatim. The collector stores exactly those bytes and
records the step as a `redacted` transformation with no retained input,
because the provider HTML was deliberately not kept. Before a byte is planned
it is re-checked (`assertCentralSafe`) against the invariants the importer
enforced on the way to central storage: a wallet page that still carries a
`;jsessionid=` or a hidden-input value, or a JSON payload with a credential
field (`loginPwd`, `password`, `csrf`, …), throws a stable code and the run
writes no terminal instead of publishing the value (G3-08).

Terminal fields of the core run: `producer: collector-sony-bank`; one unit
`account` (`unitKind: account`) whose `artifactCount` counts every artifact but
`manifest.json`, which belongs to the run and names no unit (ADR 0021; until
then the manifest named the unit and was counted in it); ranges `request-window`
and, when wallet statements were collected, `wallet-months`; one `terminal`
report carrying the outcome. The terminal states the range of the files that are
the parser input (`readWindow`, `src/worker.ts`). For a daily run that is a
closed window: `request-window` and `requestedScope` (`date_range`) start on the
first of the previous JST month and end yesterday. For a run that reads
everything, `request-window` has a null start and yesterday as its end, and
`requestedScope.scopeKind` is `full_snapshot` over the same bounds, so it
recovers a day an earlier missed run did not read, as long as the provider still
retains it and each currency's retained history fits the 1,000-page walk (beyond
it the retained step stops the core run, `partial`, with
`history_page_limit_exceeded`). `coverageStatus` is `complete` for a successful
run, `partial` for a core run that stopped after a step that stores an artifact,
and `unknown` for a failure. The null start names the provider's retention, not
proved account-opening coverage.

The realised-gains and documents runs, read only after the core steps succeed,
share the core run's ID as `acquisitionSessionRef` and as `attemptId`, since
the same attempt writes all three runs. Supplementary runs stored before this
was fixed name their own run ID as `attemptId`, an attempt no other run
carries, and stay as stored. The realised-gains run has no `request-window`
(`full_snapshot` with null bounds); its units are
`realised-evidence` and `realised-year-YYYY` for what it stored. The documents
run requests the `date_range` from 2001-12-24 to yesterday, and each stored PDF
has its own complete `document` unit (`delivered-document-NNNN`) with a unit
`terminal` report. A complete read is a `success` run with `complete` coverage;
a stopped read is `partial` (`failed` when it stored nothing)
(`sonyBankRunPlan`, `src/shared-collection.ts`).

In every run with an artifact, `manifest.json` is the collector manifest with
the central-safe failure messages (`manifestFailure`) and each artifact's
`key` pointing at the content-addressed object that was actually written; the
terminal's `artifacts[]` stays authoritative.

Verified with synthetic fixtures in
`services/collector-sony-bank/test/shared-collection.test.ts` (G1-01, G1-02,
G1-08, G1-09, G1-15, G3-07, G3-08). The importer-side parity suite was removed
with the importer ([legacy-retirement.md](legacy-retirement.md)). No provider
was contacted and no production bucket was read or written.

### Money Forward ME (`services/collector-moneyforward`, `kogane-moneyforward-collector-poc`)

| Artifact key                    | Role                 |
| ------------------------------- | -------------------- |
| `accounts.html`                 | `provider_response`  |
| `account-detail-NN.html`        | `provider_response`  |
| `account-NN-month-YYYY-MM.html` | `provider_response`  |
| `account-NN-asset-history.js`   | `provider_response`  |
| `link-list.json`                | `provider_response`  |
| `manifest.json`                 | `collector_manifest` |

Sanitizer: none is applied to the pages — the retired legacy path stored
exactly these bytes and the importer forwarded them verbatim, because the
collector keeps only the rendered aggregator pages and never the request
headers, cookies or credential exchange that produced them. The one
normalization is to the manifest, whose failure message is replaced by its
failure code; the collector writes that normalized manifest. (The importer
also re-serialized its _parsed_ view of the manifest, adding `filename`,
`kind`, `accountOrdinal` and `month` per artifact — values derived from the
artifact key, not stated by the collector. The collector's manifest is its own
record and does not carry them.)

Terminal fields: `producer: collector-moneyforward-me`; one unit per account
(`unitKind: account`) holding its detail page, its monthly fragments and its
[asset history](sources/moneyforward.md#daily-asset-history-observed-2026-12-24)
(evidence only: no parser, and a run without it is still complete) — the
run-wide `accounts.html` index and the
[list of every link](sources/moneyforward.md#every-link-listed-and-refreshed-on-2026-12-24)
(evidence only, as the asset history) belong to no unit; `declared_coverage`
month ranges cover only consecutive monthly fragments actually captured for each
account. One contiguous interval retains `months-<unit>`; gaps split it into
`months-<unit>-<start-month>` intervals. A missing month inside the outer bounds
is not declared captured. These manifest-based ranges do not prove the
aggregator's underlying provider data is fresh or its full history is retained;
one `terminal` report carries the outcome, and a successful run adds, per bank,
the [usage check](#usage-checks-adr-0152) `bank-product`
([source notes](sources/moneyforward.md#a-banks-new-product-is-noticed-by-its-kind-2026-12-24));
`requestedScope` lists the accounts as `unitKeys`, and its `scopeKind` is
`full_snapshot` (the run asks for whatever the aggregator currently shows) or
`unspecified` for a run that skipped older months. Every account is asked for
the same JST calendar months, computed once from the run's `startedAt`: a
scheduled run asks for the current month and the two before it, and on the 1st
and the 15th in Tokyo, and when it is requested, for 12
([ADR 0158](adr/0158-recent-months-daily.md),
[source notes](sources/moneyforward.md#collection-surfaces-and-run-boundaries)).
`range` (`recent` or `all`) is in the `moneyforward-shared-collection` log line.

The unit key is the account identity the parser requires,
`moneyforward-account-v2-<64 hex>`
([ADR 0027](adr/0027-moneyforward-collector-account-identity.md),
[ADR 0029](adr/0029-data-classification-and-unkeyed-identity.md)): the unkeyed,
domain-separated SHA-256 of
`["moneyforward-account-v2", account[id_hash], service[id]]`, read from each
account-detail page with the retired importer's checks
(`src/account-identity.ts`). A securities account's page has no transaction
ledger and neither input: the run asks for none of its months, and its identity
is the digest of `["moneyforward-account-v2", account id]` with the id from the
index
([ADR 0027, amendment 2026-12-24](adr/0027-moneyforward-collector-account-identity.md#amendment-2026-12-24-an-account-without-a-transaction-ledger)).
No secret is involved. The artifact keys stay
positional. When any account's tuple is absent or fails a check, the whole run
keeps positional units (`account-NN`, from the filename grammar), which the
parsers reject (`parser_rejected`); the persist diagnostic carries
`identity: derived` or one closed code (`identity_tuple_absent`,
`identity_tuple_invalid`, `identity_duplicate`, `identity_index_mismatch`,
`identity_incomplete`). No identifier is logged or written outside the pages
themselves. The parsers also accept the importer's `moneyforward-account-v1-`
identities, which are a different account from the v2 identity of the same
service
([identity operations](identity-operations.md#moneyforward-collector-runs-carry-the-account-identity)).

Run result: `runSharedCollection` returns the run's id, status, artifact and
failure counts, persistence outcome and terminal key. `accountDetailCount` and
`monthlyFragmentCount` are in that result and in the collector's `manifest.json`
only when the collection finished. A run that stopped earlier (no signature from
Recludat, a refused sign-in, an account list without accounts, a refused account
or month page) never learned them, so they are absent, not 0 (INV05); its
failure code is the reason. Such a run is `failed` and keeps no
artifact, so it writes no `manifest.json` at all. A `success` input that carries
no `accountDetailCount` cannot be checked against its identities, so its units
stay positional (`identity_incomplete`;
[ADR 0027, amendment 2026-11-21](adr/0027-moneyforward-collector-account-identity.md#amendment-2026-11-21-a-successful-input-without-its-account-count-fails-closed)).
Until 2026-11-21 a stopped run reported both counts as 0 in its result. Verified
with a synthetic passkey provider behind a mocked `fetch` in
`services/collector-moneyforward/test/diagnostics.test.ts`.

Verified with synthetic fixtures in
`services/collector-moneyforward/test/shared-collection.test.ts` (G1-01, G1-02,
G1-08, G1-09, G1-15, G3-07, G3-08) and
`services/collector-moneyforward/test/account-identity.test.ts` (ADR 0027); end
to end, registration and parsing in
`services/processor/test/moneyforward-shared-r2.test.ts`. The importer-side
parity suite was removed with the importer
([legacy-retirement.md](legacy-retirement.md)). No provider was contacted and no
production bucket was read or written.

### MyJCB (`services/collector-myjcb`, `kogane-myjcb-collector-poc`)

| Artifact key                                                                                                                                                                                   | Role                         | Step (ADR 0021)                            |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- | ------------------------------------------ |
| `<connectionId>/credit-menu.html`, `…/credit-detail-NN.html`, `…/credit-schedule-NN.html`, `…/credit-skip-payment-NN.html`, `…/debit-*.html`, `…/jpoint-inquiry.html`, `…/jpoint-history.html` | `sanitized_provider_capture` | `redacted` by `myjcb-sanitizer`, no input  |
| `<connectionId>/credit-past-months.json`, `…/jpoint-balance.json`                                                                                                                              | `provider_response`          | none                                       |
| `<connectionId>/credit-document-YYYY-MM.{csv,pdf,ofx}`                                                                                                                                         | `provider_export`            | none                                       |
| `<connectionId>/debit-document-NN.{csv,pdf}` (no dataset, read by no parser; ADR 0101's 2026-12-10 amendment)                                                                                  | `provider_export`            | none                                       |
| `<connectionId>/credit-ledger-NN.json`                                                                                                                                                         | `collector_derived`          | `extracted` by `collector-myjcb`, no input |
| `<connectionId>/discovery.json`, `…/jpoint-history.json`                                                                                                                                       | `collector_derived`          | `extracted` by `collector-myjcb`, no input |
| `manifest.json`                                                                                                                                                                                | `collector_manifest`         | none; names no unit                        |

A ledger is parsed from the statement page of the same `detailMonth` before
that page is redacted, and `discovery.json` from the login and mypage
responses; none of those bytes is kept, so both register as
`source_bytes_not_available`. The redacted `credit-detail-NN.html` kept in the
same run is not named as the ledger's input: the ledger was not derived from
it, and the sanitizer rewrites text (card-number-shaped digit runs) as well as
attributes, so the capture need not reproduce the ledger. Before ADR 0021
neither stated a step, and the Processor refused the run
(`artifact_lineage_unstated`).

Sanitizer: the collector's own `redactedStatementHtml` (parse5 tree: scripts,
styles, textareas, embedding elements and every URL-bearing attribute removed,
every `value=` replaced by `[redacted]`, card numbers in text replaced; body
text, the 口座名義 cell included, is kept as displayed). `myjcb-sanitizer` v3 is
the same sanitizing as v1, which is what the retired legacy path stored; v2 runs
also replaced the 口座名義 cell with `[redacted:name]`, which
[ADR 0029's amendment 2](adr/0029-data-classification-and-unkeyed-identity.md#amendment-2-2026-09-27-person-names-are-kept-in-stored-evidence)
withdrew. The collector adds `assertRedactedHtml` (`src/redaction.ts`), the
invariants the importer enforced, checked on the bytes about to leave the
Worker: a redaction regression throws `artifact_html_redaction_invalid` and the
run writes no terminal rather than publishing the page. With the importer's
second sanitizer pass retired, this is the last check before `DATA`. The retired
importer refused unobserved datasets. Current debit HTML and credit original
exports instead use the observed contracts in ADRs 0101 and 0107; invalid
document metadata or envelopes refuse persistence. The collector manifest
rebuilds each connection and each failure from closed fields: a status, counts,
and for a connection that stopped, a stop code from `CONNECTION_STOP_CODES`, the
month position it stopped at and the number of months it kept (failure entries
are `{ connectionId, operation: "collect", code, position }`), plus the months
it kept unread (a position and a code from `UNREAD_MONTH_CODES`) and the export
kinds each month offered (`csv`, `pdf`, `ofx`). A code or kind outside its list
or a position that is not a `detailMonth` refuses the plan, so upstream free
text never reaches the shared bucket either. (As for Money Forward, the
importer's central bytes also carried its parsed `connectionId`, `filename` and
`ordinal` per artifact; the collector's manifest keeps its own artifact shape.)
The Processor's metadata extractor reads that shape. It finds an entry by the
artifact's digest, size and content-addressed key, and takes the
`statementState` and `period` the collector recorded. The connection and
position come from the artifact key, as before
([ADR 0025](adr/0025-myjcb-shared-manifest-metadata.md)).

Terminal fields: `producer: collector-myjcb`; one unit per connection
(`<connectionId>`, `unitKind: connection`), so several cards in one run stay
distinguishable and are never merged into one (G1-16); beside it, when the
connection reports them, `<connectionId>:j-point` (`reward-balance`),
`<connectionId>:j-point-history` (`reward-history`, holding
`jpoint-inquiry.html`, `jpoint-history.html` and `jpoint-history.json`),
`<connectionId>:debit-other` (`debit-other-statements`),
`<connectionId>:card-switch` (`card-switch`, no artifacts, for a connection
whose login switches to other cards; each switched card is its own connection
`<connectionId>--<key>`, [ADR 0137](adr/0137-myjcb-in-run-card-switch.md)), one
`<connectionId>:document:credit:YYYY-MM:<kind>` unit per credit file
(`statement-document`) and `<connectionId>:document-discovery`
(`statement-document-discovery`), each with its own coverage and closed code,
and none of their artifacts counted in the connection unit; no ranges, because
the statement periods are provider labels rather than machine ranges and stay in
the manifest artifact; one `terminal` report carrying the outcome;
`requestedScope.scopeKind = full_snapshot` over the connections. The run's
`coverageStatus` is `partial` even for a successful run — a MyJCB card exposes a
rolling set of statement periods, so a finished run is not a claim about the
card's whole history — and registration only records it. Each unit states its
own coverage ([ADR 0026](adr/0026-collector-unit-coverage.md)): `complete` for a
successful connection, which enumerated its credit months from the menu and the
past-months response and kept every month's page and the ledger of every page
that states its state. Export links a page offers for its own month are recorded
in the manifest (`exportOffers: [{ position, kinds }]`). Exact observed
same-month credit links also authorize original file capture under ADR 0107's
2026-11-12 amendment; each file has an independent unit and closed result. A
menu link belongs to the last `h2` or `h3` before it. The months are the credit
menu's links under the `h2` headings 「最新のご利用明細」 and 「過去の明細」 and
the past-months response's available positions; the links under the `h3`
「ボーナス#回払い・ショッピングスキップ払い」 are payment schedule pages
([ADR 0005's amendment (c)](adr/0005-myjcb-statement-state-from-page.md#amendment-2026-09-27-c-the-menus-schedule-pages-are-not-months);
the heading levels are
[amendment (j)](adr/0005-myjcb-statement-state-from-page.md#amendment-2026-10-04-j-the-menus-schedule-heading-is-an-h3-and-the-bonus-page-is-known-by-its-h1)'s).
A link under any other `h2` or `h3`, or before any, stops the connection before
its first month (`credit_menu_group_unrecognized`). After the last month each
schedule page is fetched and stored whole, redacted (state `unknown`, period
`detailMonth-N`). The page whose one h1 is
「ショッピングスキップ払いご利用明細(未確定分)」 is stored as
`credit-skip-payment-NN.html`, which registration gives the dataset
`credit-schedule` and `myjcb-skip-payment-schedule` reads
([amendment (e)](adr/0005-myjcb-statement-state-from-page.md#amendment-2026-09-27-e-the-skip-payment-schedule-page-is-read-as-scheduled-payments));
every other schedule page, the ボーナス払い page (one h1
「ボーナス#回払いご利用代金明細(未確定分)」) included, is stored as
`credit-schedule-NN.html`, which no registration rule gives a parser dataset, so
it is catalogued and sealed but never parsed. The manifest records each one as
`schedulePages: [{ position, code }]` (`scheduled_payments_page` when stored,
`schedule_page_fetch` when its fetch failed, which is not a stop) and
`schedulePageCount`; schedule pages never count in `periodCount` or
`capturedMonthCount` and never change the unit's coverage. A month position
whose page has the skip-payment h1 (amendment (h)) or the ボーナス払い h1
(amendment (j)) is stored and listed the same way, and is not a month; a
`credit-detail` page read as `unknown` carries no period in the manifest, and
one page's bytes at two positions must state one state and period
([amendment (h)](adr/0005-myjcb-statement-state-from-page.md#amendment-2026-09-29-h-a-stored-page-states-only-what-the-page-states)).
A month can be kept unread: a page kept as `unknown` that shows ledger rows (no
heading, position 2 or later; `rows_unstated`), or a month page whose ledger
shows rows under the observed third header
`ご利用日 / ご利用先など お支払日 / 今後のお支払い金額`, seen so far only on the
ショッピングスキップ払い schedule page (`scheduled_payments_page`). Such a page
gets no ledger, so its rows reach no parser, and the connection goes on to the
next month. The manifest lists these months
(`unreadMonths: [{ position, code }]`), the connection is `partial`, its unit
`partial` with `scheduled_payments_page` when every unread month is under the
third header and `collector_partial` otherwise, and the run `partial` although
no failure was recorded. The credit menu (`detailMenu.html`) is read once,
before any detail page, in the same session. The credit months are read one at a
time in ascending `detailMonth` order, and a month is kept whole or not at all.
When a month's fetch, statement state, period, ledger parse or export fails, the
connection stops at that month
([ADR 0005's amendment](adr/0005-myjcb-statement-state-from-page.md#amendment-2026-09-27-a-stop-ends-the-connection-and-keeps-its-captured-months)):
it keeps the credit menu, the past-months response, the months before it and
`discovery.json`, reads nothing further, and is `partial`. Its unit is `partial`
with the stage's stop code (`month_fetch`, `month_parse`,
`credit_statement_state`, `credit_statement_period`, `credit_page_repeated` (the
same page bytes as an earlier position's page read as another state or period,
[ADR 0005's amendment (h)](adr/0005-myjcb-statement-state-from-page.md#amendment-2026-09-29-h-a-stored-page-states-only-what-the-page-states)),
`ledger_parse`, and `export_fetch` for session-wide export denial), and its
manifest entry records the code, the position and the count of months kept. On
`credit_statement_state`, `credit_statement_period` and `ledger_parse` the page
it stopped on is also kept, redacted, as an `unknown` `credit-detail` with no
ledger, so the stop can be diagnosed; it is not counted as a kept month. A
connection that stops before its first month (`login`, `login-*` when Recludat
gave no signature, `human_required`,
`discovery`, `credit_menu`, `credit_menu_group_unrecognized`,
`credit_first_detail`, `credit_past_months`, `no_route`, or `unclassified` for
an error that names no stage) keeps nothing and has an `unknown` unit with that
code, and so does a failed debit read (`debit`; a debit capture is refused in
shared mode in any case, above). A run in which every connection kept nothing is
`failed` and stores only its terminal, whose units still carry each connection's
code; registration records such a run as blocked (`provider_run_failed`) and
seals nothing, as before. The run's own code is the stop code when every
connection that is not whole stopped at the same stage. A stopped connection's
unit registers as `failed`, so the run is `partial` and `not_eligible`: its
captured months are catalogued and sealed but not parsed. The eligibility rule
is not loosened; what is kept is the evidence and the cause. `complete` assumes
one detail page holds its whole month, which has not been observed or confirmed
(an open limit, [ADR 0026](adr/0026-collector-unit-coverage.md#consequences)). A
`complete` unit registers as the unit outcome `success`, as the importer's did,
so a successful run is `success` in `observation_fetch_runs` and is parsed.
Terminals written before ADR 0026 declared every unit `partial`; they stay
`partial` and `not_eligible`, and the next successful run captures their
confirmed statements again. A connection that needs a human is a
`human-required` state on its own unit with `safeErrorCode: human_required`, and
the run-level code is `human_required` when every blocked connection is waiting
for a person: nothing here retries a login (G3-10, G3-11).

Verified with synthetic fixtures in
`services/collector-myjcb/test/shared-collection.test.ts` (G1-01, G1-02,
G1-08, G1-09, G1-15, G1-16, G3-08, G3-11) and
`services/collector-myjcb/test/shared-parity.test.ts` (the shared plan stores
the collector's redacted pages unchanged and keeps the manifest facts). No
provider was contacted and no production bucket was read or written.

A `:debit-other` unit that is complete with one artifact is a card the site says
cannot use that service. For a separate debit unit with
`debit_other_unobserved`, check the
[menu and detail warnings](sources/myjcb.md#separate-debit-menu-refusals-2026-12-21).
The `myjcb-debit-other-refused` event distinguishes failed reads from
unrecognized menu and detail layouts. Refused menus report counts before
option values are redacted. No option text or value goes to the log.

The 2026-11-12 amendment to
[ADR 0107](adr/0107-myjcb-point-history-and-document-boundary.md) supersedes the
earlier credit export failure boundary above. Production now fetches exact
same-month confirmed CSV/PDF/OFX offers and validates the observed attachment
headers and byte envelopes, with an 8 MiB file limit and a shared 32 MiB run
export budget enforced while streaming. Budget exhaustion is an explicit
incomplete file result and skips later exports while financial pages continue.
Original bytes remain private and content-addressed; stable artifact keys name
connection, page payment month and format. A malformed file has an independent
failed unit and makes the parent partial while preserving healthy financial
pages, sibling files and later months. Session-wide redirect/auth/rate-limit
denial still stops reads. Registration v12 adds only these file datasets; v1–v11
mappings stay frozen. The document parser emits evidence-only claims and no
financial rows, with migration 0101 per-file eligibility and no monetary
snapshot selection. Debit files are kept unparsed with no dataset (ADR 0101's
2026-12-10 amendment). Registered runs now have successful in-run card
switches. The document catalogue entry is `collected`: the run of 2026-12-24
kept every credit file the site offered.

For `jpoint_history_unavailable` or `statement_export_unavailable`, inspect the
[closed Worker diagnostics](sources/myjcb.md#history-and-credit-export-refusals-2026-12-21)
for the same run. `myjcb-jpoint-history-refused` names the stage and the check.
`myjcb-credit-document-skipped` names the file kind and reason for an
unsupported offer or failed fetch or validation. A successful HTTP status alone
does not prove an accepted file or normalized history. These warnings contain no
card, period, filename, response or exception text. The existing unit outcomes
and successful siblings are unchanged.

### EPOS Net (`services/collector-epos`, `kogane-epos-collector`)

The [Worker](../services/collector-epos/README.md) reads the
[PC member inquiries](sources/epos.md) with a fresh Browser Run session.
CORE 0134 seeds a disabled daily job at 07:45 JST. The only login route is
one normal form submission. A challenge or expired session stops the run.

Source `epos` and producer `collector-epos` publish up to seven units.
`usage/YYYY-MM.json` carries the current and two preceding JST months
individually as `monthly-usage`. The remaining keys are `payments.json`,
`payment-history.json`, `points.json` and `prepaid-balance.json`.
All are sanitized projections of the displayed data. The role, transformation
and UTF-8 JSON media type are checked at registration. No browser state is
stored. See [ADR 0141](adr/0141-epos-inquiry-observations.md) for the
independent unit policy and the limits on accounting use.

### JAL Mileage Bank (`services/collector-jal-mileage-bank`, `kogane-jal-mileage-bank-collector`)

The [Worker](../services/collector-jal-mileage-bank/README.md) signs in once
in a fresh Browser Run session, where Recludat signs the page's passkey request
([ADR 0160](adr/0160-collector-logins-from-recludat.md)), and reads the
[mileage detail page](sources/jal.md#mileage-detail-page-2026-12-24-utc). The
daily job runs at 08:10 JST, enabled on 2026-12-25 UTC after two requested runs;
CORE 0173 seeded it disabled. A one-time password request stops the run.

Terminal source `jal-mileage-bank` registers under CORE source `jal`. Producer
`collector-jal-mileage-bank` publishes `miles-balance` (`miles-balance.json`)
and one unit per month of the activity, `miles-activity:YYYY-MM`
(`miles-activity/YYYY-MM.json`, [ADR 0156](adr/0156-jmb-mileage-activity.md)). A
scheduled run reads three months and a requested run the 13 the page offers. The
balance and the activity do not depend on each other. When the page no longer
says that no mile expires, the balance is still stored and the run logs
`expiryDisplay: "unread"`. The [usage check](#usage-checks-adr-0152)
`expiring-miles` reports a month with an amount above zero
([ADR 0151](adr/0151-jmb-mileage-balance.md#amendment-2026-12-24-utc--detail-page-and-collection)).

### Recruit ID (`services/collector-recruit`, `kogane-recruit-collector`)

The [Worker](../services/collector-recruit/README.md) reads two balance pages of
`point.recruit.co.jp` with a fresh Browser Run session each
([ADR 0160](adr/0160-collector-logins-from-recludat.md)). Two daily jobs run,
`recruit-point` at 07:50 and `ponta` at 08:05 JST. CORE 0170 seeded them
disabled, and they were enabled on 2026-12-25 UTC after a requested run of each.
Each run signs in once with a passkey signature from Recludat and stops on any
other page.

| Source and connection | Producer                  | Unit       | Artifact        |
| --------------------- | ------------------------- | ---------- | --------------- |
| `recruit-point`       | `collector-recruit-point` | `balances` | `balances.json` |
| `ponta`               | `collector-ponta`         | `balance`  | `balance.json`  |

Both artifacts are sanitized projections with the UTF-8 JSON media type. A
balance of an unknown site or kind on the Recruit page fails that run with
`unlisted-balance`, so its job shows as failing when the owner starts to hold
one. See [ADR 0142](adr/0142-recruit-point-balances.md) and
[ADR 0146](adr/0146-ponta-balance.md).

### WESTER Points (`services/collector-wester-points`, `kogane-wester-collector`)

The [Worker](../services/collector-wester-points/README.md) signs in once with a
passkey signature from Recludat
([ADR 0160](adr/0160-collector-logins-from-recludat.md)) in a fresh Browser Run
session and reads the
[member inquiry](sources/wester.md#13-2026-12-21-utc--wester-points-member-inquiry).
The daily job runs at 07:50 JST, enabled on 2026-12-25 UTC after a requested
run; CORE 0169 seeded it disabled. A verification request stops the run.

Terminal source `wester-points` registers under CORE source `wester`. Producer
`collector-wester-points` publishes `points-balance` (`points-balance.json`) and
one unit per month of the history, `points-history:YYYY-MM`
(`points-history/YYYY-MM.json`, [ADR 0163](adr/0163-wester-point-history.md)). A
scheduled run searches three months and a requested run the 13 the page offers.
The balance and the months do not depend on each other. When the page shows
something the collector does not know, the balance fails with `limited-points`
or `unknown-section`, and with it the job, so a scheduled run reports it
([ADR 0145](adr/0145-wester-points-balance.md#amendment-2026-12-24-utc--collection)).
Each run also answers the [usage check](adr/0152-usage-checks.md)
`limited-points`.

### Yodobashi Gold Point (`services/collector-yodobashi`, `kogane-yodobashi-collector`)

The [Worker](../services/collector-yodobashi/README.md) reads its login from
Recludat ([ADR 0160](adr/0160-collector-logins-from-recludat.md)), signs in once
with a fresh Browser Run session and reads the
[account page](sources/yodobashi.md#one-online-balance). CORE 0172 seeds a
disabled daily job at 08:05 JST. A challenge, a refused page or an unconfirmed
sign-in stops the run, and the form is never submitted a second time.

Source `yodobashi` and producer `collector-yodobashi` publish one unit and
artifact, `balance` and `balance.json`. The
[usage check](#usage-checks-adr-0152) `point-history` says whether the history
page still shows no activity. Its rows are not collected
([ADR 0144](adr/0144-yodobashi-gold-point.md)).

### Smart EX (`services/collector-smart-ex`, `kogane-smart-ex-collector`)

The [Worker](../services/collector-smart-ex/README.md) reads its login from
Recludat ([ADR 0160](adr/0160-collector-logins-from-recludat.md)), signs in once
with a fresh Browser Run session, reads the
[usage history](sources/smart-ex.md#usage-history-2026-12-24-utc), then opens
the travel site from the member menu and reads the two
[EX point pages](sources/smart-ex.md#ex-point-pages-2026-12-24-utc).
CORE 0174 seeds a disabled daily job at 08:00 JST. A verification request stops
the run, and the form is never submitted a second time.

Source `smart-ex` and producer `collector-smart-ex` publish `usage-history`
(`usage-history.json`, the whole 15 months in every run,
[ADR 0155](adr/0155-smart-ex-usage-history.md)), `points-balance`
(`points-balance.json`) and one unit per month, `points-history:YYYY-MM`
(`points-history/YYYY-MM.json`). A scheduled run reads three months and a
requested run the 12 the page offers. A page in another form fails only its own
unit, except that the points need the usage history's way back to the menu
([ADR 0153](adr/0153-smart-ex-points.md#collection)).

### Sumishin SBI Net Bank (`services/collector-sumishin-sbi-bank`, `kogane-sumishin-sbi-bank-collector`)

The [Worker](../services/collector-sumishin-sbi-bank/README.md) signs in once
in a fresh Browser Run session, where Recludat signs the page's passkey request
([ADR 0160](adr/0160-collector-logins-from-recludat.md)), opens the balance,
statement and point pages and keeps the JSON
[the pages themselves receive](sources/sumishin-sbi-bank.md#pages-and-their-data),
without the customer number. The bank knows the browser by cookies that the
Worker keeps encrypted ([ADR 0164](adr/0164-encrypted-browser-cookies.md)); a
scheduled run without them does not sign in. The daily job at 07:40 JST has been
on since 2026-12-26 UTC.

Source `sumishin-sbi-bank` and producer `collector-sumishin-sbi-bank` publish
`balance` (`balance.json`), one unit per month, `activity:JPY:YYYY-MM`
(`activity/JPY/YYYY-MM.json`,
[ADR 0161](adr/0161-sumishin-sbi-bank-deposit.md)), and `points`
(`points.json`), which no parser reads. A scheduled run reads three months and a
requested run the 13 the page offers. The
[usage checks](#usage-checks-adr-0152) `term-deposit` and `other-balance` watch
the balance page for products no parser reads, `point-balance`, `point-expiry`
and `point-history` the points page, and `debit-card` the statement.

### My Digital Connect (`services/collector-mufg-card`, `kogane-mufg-card-collector`)

The [Worker](../services/collector-mufg-card/README.md) reads its logins from
[Recludat](adr/0160-collector-logins-from-recludat.md), signs in to one of them
with a fresh Browser Run session, and reads the
[member inquiry](sources/mufg-card.md#2026-12-24-utc--sign-in-form-and-16-months).
One login ID is one card and has one daily job
([ADR 0165](adr/0165-one-account-per-run.md)): `mufg-card-3` at 06:45,
`mufg-card-2` at 07:30 and `mufg-card` at 08:15 JST. CORE 0178 and 0195 seeded
them disabled.

Source `mufg-card` and producer `collector-mufg-card` publish, for the alias of
the run's card,
`overview/{alias}.json` (`billing-overview`), one
`confirmed/{alias}/YYYY-MM.json` (`confirmed-usage`) per month with a bill, and
`unconfirmed/{alias}/YYYY-MM.json` (`unconfirmed-usage`) for the month whose
bill is not confirmed yet, once it has lines. A scheduled run reads the two
newest confirmed months, a requested run every month the provider offers. Both
read the unconfirmed month, after the others. A month the page states has no
bill has no unit. When the list of months cannot be read, the unit
`confirmed:{alias}` says why.

The [usage checks](#usage-checks-adr-0152) `other-payment-method`,
`revolving-plan` and `unread-usage` carry the card alias as their scope
([ADR 0148](adr/0148-mufg-card.md#amendment-2026-12-24-collection)).

### Vpass (`services/collector-vpass`, `kogane-vpass-collector-poc`)

Daily reported credit snapshots (ADR 0105) are independent
`<session>-credit-card-NNN` runs. They reuse the existing authenticated card
selection and durable binding. Alongside sanitized card inventory, selection and
statement discovery, they store `credit/authori.json` and `credit/revo.json` in
the existing `card-NNN` unit, plus the existing binding unit when derivable. A
card whose credit snapshot fails persists a `failed` terminal with no artifact
under the same run id; like the success, it names the session run id as
`acquisitionSessionRef` and `attemptId`. Failed credit runs stored before this
was fixed name `<session>-credit` there, a session no other run of the
collection carries, and stay as stored. The new credit sanitizer explicitly
keeps observed Authori financial keys while removing authentication/card
references; statement sanitizer v1 output remains unchanged. Registration v8
maps these two JSON keys to `credit-snapshot`; versions v1-v7 keep
their old meaning.

The `vpass-credit-snapshot` 1.0.2 reader accepts only the observed normal
`vp.member.pages.info` module or an empty transition for Authori; Revo remains
empty-only. Its successful result-code, true-login and financial validation
guards remain mandatory. Migration 0102 advances only the complete shipped
default version pin, preserving operator choices and stored evidence.

The parser publishes visible overall/card/revolving/
installment-twice-bonus reported limit, outstanding and availability at
1,000 JPY precision, cross-checked against the 万円 display, plus exact
reported revolving outstanding/repayment yen. The metric names and
`extra._kogane.reportedPrecisionJPY` state precision. Hidden zero rows are
unavailable. Metrics are non-additive shared-credit reports, outside assets
and canonical liabilities; availability is not recomputed. The selecting
`coverage-v1` policy keeps the newest complete card snapshot, while raw
history and prior publications remain append-only. Statement failures do
not discard a successful card snapshot. Exact installment precision remains
unobserved, so the existing `balance` catalogue entry stays partial under
[#1256](https://github.com/risu729/kogane/issues/1256).
See the [dated source observation](sources/vpass.md).

The credit run also stores `credit/benefit.json`, the card settings answer
reduced to its yearly benefit meter, as dataset `benefit-progress`.
`vpass-benefit-progress` publishes the spending counted so far as a period
total, never a balance
([ADR 0105 amendment](adr/0105-vpass-reported-credit-snapshots.md#amendment-2026-12-24-yearly-benefit-progress-in-the-credit-run)).

The table below describes statement runs.

| Artifact key                             | Role                         | Unit                  |
| ---------------------------------------- | ---------------------------- | --------------------- |
| `card-list.json`                         | `sanitized_provider_capture` | `card-NNN`            |
| `select-card.json`                       | `sanitized_provider_capture` | `card-NNN`            |
| `web-meisai-top.json`                    | `sanitized_provider_capture` | `card-NNN`            |
| `months/<yyyymm>/<top\|answer>-NNN.json` | `sanitized_provider_capture` | `card-NNN`            |
| `manifest.json`                          | `collector_manifest`         | none (the run's)      |
| `card-identity-binding.json`             | `collector_derived`          | `vpass-card-v2-<hex>` |

The binding artifact is written only when the card tuple passes its checks
(below).

The statement pages were `provider_response` until ADR 0021. They are the
sanitizer's output like the other three envelopes and carry the same
`redacted` step, and CORE seals a provider role only with `decrypted` or
`extracted` steps, so a card run with a page could never be sealed
(`run_inventory_incomplete`). `manifest.json` names no unit, so the card's
`artifactCount` counts its envelopes only.

Sanitizer: `vpass-json-sanitizer` v1 (`src/sanitize.ts`). Unlike the other
collectors, the retired legacy Vpass path stored the raw response envelopes in
its own bucket and the importer sanitized them on the way to central storage —
so the collector, which now writes the shared bucket itself, sanitizes first.
`src/sanitize.ts` is that transformation, with the same id, version and rules
the importer applied: every key naming authentication, a session, a device, a
CSRF token or a card identify key is replaced wholesale; the card inventory
keeps ordinal labels (`card-001`) and a placeholder reference instead of names
and keys; the result is canonically encoded (sorted keys, trailing newline) and
then re-checked, so output that still holds a sensitive value fails the run
instead of being stored. The artifact keys are the ones central storage already
uses, so the same run registers the same way.

Terminal fields: `producer: collector-vpass`; one run **per card**,
`runId = <session run id>-card-NNN`, all cards of one session carrying that
session id as `acquisitionSessionRef`, so several cards stay distinguishable
instead of collapsing into one run (G1-16). The alarm's answer lists each
persisted card run once; a session with more than 100 card runs persists every
one and answers `failed` with `run_ids_over_limit` and the first 100
([operations API](ops-api.md#collector-execution-adr-0048)). One unit per card
(`unitKind: card`), plus the binding unit below when there is a binding, a
`statement-months` declared-coverage range over the months that were captured,
one `terminal` report, `requestedScope.scopeKind = full_snapshot`. The run's
`coverageStatus` is `partial` even on success: a card exposes a rolling window
of statement months, so a finished run is not a claim about the card's whole
history. The card unit is `complete` only when every month's counted rows equal
the total the provider states for it (`webMeisaiTopK3Vo.allCnt` on a finalized
statement page, a string on the live site, `total` on a customized one, a
number; both read by `providerCount` as a non-negative safe integer or a string
of ASCII digits only). The counted rows are the pages' `meisaiList` entries,
except that on a finalized page the two header kinds `45` (5 data cells) and
`4C` (4 data cells, empty `data[1]`) are left out, because `allCnt` does not
count them (the owner's counts-only read of 30 finalized months, decision D1;
[ADR 0023's 2026-11-19 amendment](adr/0023-vpass-collector-card-binding.md#amendment-2026-11-19-a-finalized-pages-45-and-4c-header-rows-are-not-counted)).
The classifier is `src/statement-rows.ts`, shared with the counts-only
diagnostic; every other entry is counted, a row of an unknown shape included,
and the statement parser refuses an unknown kind. A customized page's rows are
all counted. Otherwise the unit is
`partial`, which makes registration record the whole fetch run as `partial`,
which neither identity nor the trusted card binding reads
([ADR 0023](adr/0023-vpass-collector-card-binding.md#amendment-option-3-implemented),
[ADR 0026](adr/0026-collector-unit-coverage.md)). `manifest.json` records each
month's `countedRows`, `excludedHeaderRows` (0 for a customized month),
`statedTotal` and closed `coverage` code (`complete`,
`stated_total_unverified`, `stated_total_mismatch`) and the card's code, which
the persist diagnostic also logs (`statement_months_absent` when no month was
walked). Manifests written before this rule name the count `capturedRows`
and counted every entry; nothing but a reader of the stored object reads
either field. The month
walk (`src/statement-walk.ts`) stops a finalized month after a page whose
`allCnt` is below its `nextPageRow` or on an empty page after the first, and a
customized month once its rows reach `total` with `pageFlg` `1` or `3` or on
an empty answer page; it does not read `pageNo` or `lastPage`, whose meaning
is unobserved
([ADR 0023's note](adr/0023-vpass-collector-card-binding.md#note-2026-09-27-both-stated-total-fields-are-on-the-live-site)).
The Worker and both local clients send at most 100 requests per statement
month, including the first page. After checking the two finalized stop rules,
they refuse a missing, malformed or repeated cursor before another request.
Finalized cursors start at `1`. No continuation at `0` is established.
This leaves a customized answer's zero offset and a stated zero total unchanged.
Digit strings and numbers for the same
row count as one cursor, but a new cursor retains the provider's spelling.
`producerVersion` is `vpass-worker-card-v1`, the schema version central
storage recorded for a card-scoped Vpass run, and `manifest.json` holds the
summary central storage held for one plus the per-month counts and codes
above.

A card (or a session that failed before a card was selected, as unit `run`)
that collected nothing persists a `failed` terminal with no artifact at all
(G1-09).

Card binding. Card purchase recognition needs a durable card identity, which
the card ordinal is not ([Vpass card binding](vpass-card-identity.md)). The
retired importer wrote it as a separate run; the collector writes it into the
card's own run (`src/card-binding.ts`). Before the responses are sanitized, the
Worker takes `externalId`, `globalid` and `cardCode` from the selection and
discovery `header.vpSessionBean`, applies the importer's checks (a
successful envelope, a unique card inventory, descriptors of 32, 32 and 13
characters, the same card code and card name in selection and discovery, and
that name at the card's ordinal in the inventory) and computes
`vpass-card-v2-` + SHA-256 of
`["vpass-card-binding-v2", externalId, globalid, cardCode]`, with no key
([ADR 0029](adr/0029-data-classification-and-unkeyed-identity.md)). Only that
token is stored: as the key of a second `card` unit (`coverageStatus:
complete`, one artifact) and inside `card-identity-binding.json` (the token,
the derivation `schemaVersion: vpass-card-binding-v2`, the session, the
ordinal and the checks; never the tuple or a name). The artifact states one
`extracted` step (`vpass-card-binding` v2) with no input artifact, because the
responses it was read from are stored only redacted, so it registers as
`source_bytes_not_available`; registration gives it the dataset
`card-identity-binding` and format `vpass-card-identity-binding-json` version
`1`, which the trusted view requires.

No secret is needed. The retired importer's tokens are `vpass-card-v1-` HMACs
under a key that is lost, so a card's collector token is never equal to its
importer token: the two are different account entities unless the one-time
identity-value rewrite
([identity operations](identity-operations.md#one-time-identity-value-rewrite))
replaced the importer's token (migration 0063). Without the tuple or when a
check fails, the card run is stored exactly as before with no binding, and the
persist diagnostic carries a closed `binding` code (`bound`,
`binding_tuple_absent`, `binding_tuple_invalid`, `binding_selection_mismatch`,
`binding_inventory_invalid`, `binding_envelope_invalid`), never a value. Whether
the current provider responses still carry the session bean has not been
observed; if they do not, every run logs `binding_tuple_absent` and nothing
binds
([identity operations](identity-operations.md#collector-vpass-runs-bind-in-their-own-run)).
`services/collector-vpass/test/shared-collection.test.ts` ("ADR 0023 and ADR
0029") pins the derivation, the fail-closed codes and that no tuple value and no
token outside the binding unit and artifact reaches a stored byte.

Registration of a card run: one unit (two with a binding), one range and one
artifact per page plus the four fixed artifacts (five with a binding),
registered by the Processor in process with no Service Binding call. Each page
costs about 20 operations (D1 statements and R2 calls) against a per-invocation
budget of 500, so a card of about twenty pages registers in one invocation and a
longer card is continued on the next cron tick with its progress in CORE
(issue #87,
[processor.md §3.3](processor.md#33-operation-budget-and-staged-registration-issue-87)).

Every stored object except the binding carries a `redacted` transformation
with no retained input, because the provider envelope that held the session was
deliberately not kept; note that this differs from the legacy central
descriptors, which recorded a statement page as `extracted` from the stored
snapshot — the collector keeps no snapshot to extract from.

Verified with synthetic fixtures in
`services/collector-vpass/test/shared-collection.test.ts` (G1-01, G1-02,
G1-08, G1-09, G1-15, G1-16, G3-07, G3-08). The importer-side parity suite was
removed with the importer ([legacy-retirement.md](legacy-retirement.md)). No
provider was contacted and no production bucket was read or written.

### `v-point` (`services/collector-vpoint`)

| Artifact key                 | Role                | Bytes                                                   |
| ---------------------------- | ------------------- | ------------------------------------------------------- |
| `balance-info.json`          | `collector_derived` | the API response text, transport-decoded and re-encoded |
| `smfg-point.json`            | `collector_derived` | same                                                    |
| `history-page-NNNN.json`     | `collector_derived` | one history page each, in page order                    |
| `vmoney-history-page-*.json` | `collector_derived` | one V Money history page each                           |
| `collection-summary.json`    | `collector_summary` | the collector's own page/total counts                   |

Both history walks stop at the page whose rows reach `results.total`. Before
the total is reached, a page with no rows or with fewer rows than the first
page stops the collection (`premature-end`) instead of ending the walk: an
early end of history has not been observed. Only the first V Money page may
answer with an empty `results`, read as an empty history.

`results.total` is read as a count only when the page states one: a
non-negative safe integer number, or a string of at most 16 ASCII digits whose
value is a safe integer. Anything else (`null`, an empty or blank string, a
boolean, an array, an exponent or hex string, a fraction) stops the collection
as `invalid-total`. Until 2026-11-21 `Number()` read most of these as 0, so a
page of rows under a missing total ended the walk as a complete history of zero
rows (INV05). A page whose rows carry the walk past the stated total stops it as
`rows-exceed-total`: the walk ends only on a page whose rows reach the total
exactly. Both are synthetic cases in
`services/collector-vpoint/test/vpoint.test.ts`; neither shape has been
observed. Like every other stopped walk, these keep no page: `collectVPoint`
returns no artifacts, so the run's terminal is `failed` with no artifact, not
a `partial` run of its finished pages.

Each `collector_derived` artifact states one `reencoded` step by
`collector-v-point` at the producer version with no input (ADR 0021): the
bytes are `Response.text()` encoded again as UTF-8, the same content but not
provably the provider's bytes, and the response is not stored, so it
registers as `source_bytes_not_available`. Before ADR 0021 the terminal stated
no step and the Processor refused the run (`artifact_lineage_unstated`).

Sanitizer: the collector never stores a request, a header or a cookie — it
stores the decoded JSON response text, the same bytes the retired legacy path
wrote to its bucket and the importer forwarded to the central store. The
session cookie lives in the `VPointSession` Durable Object and appears in no
artifact. The collector manifest itself is _not_ stored as an artifact: the
terminal is the run record, so `manifest.json` (role `collector_manifest` for
legacy runs) has no equivalent.

Terminal: `source: v-point`, `producer: collector-v-point`, `producerVersion:
COLLECTOR_SCHEMA_VERSION` (`vpoint-worker-poc-v2`), `runId` the collector's own
run UUID, `attemptId: attempt-<runId>`, `requestedScope: full_snapshot` over
unit `account`, one unit (`account`/`collection`) whose `artifactCount` is the
stored artifact count, `providerOutcome` from the run status, `coverageStatus`
`complete`/`partial`/`unknown` for `success`/`partial`/`failed`, and
`safeErrorCode` from the run's first safe failure code (`collector_failed` when
a failure carried none). `ranges` and `reports` are empty; `transformations`
holds the `reencoded` steps above.

Run outcome and log: `runCollection` returns the run's manifest, and the
`vpoint-collection-persisted` log line carries its status, counts and closed
codes (artifact, failure and object counts, terminal outcome, key and digest,
and `reasonCode` when the terminal was not written). `historyTotal`,
`historyPageCount`, `vMoneyHistoryTotal` and `vMoneyHistoryPageCount` are in
both only when both history walks finished. A run that stopped earlier (no
session, a refused read, a stopped walk) never learned them, so they are
absent, not 0 (INV05); its failure codes are the reason. Until 2026-11-21
such a run reported all four as 0. Verified with mocked `fetch` responses and
a session stub with no session in
`services/collector-vpoint/test/diagnostics.test.ts`.

Not carried over: the V Point Pay email reconciliation report. It was built by
listing the legacy `raw/v-point-pay-email/` prefix, and those notifications
are now content-addressed runs that no prefix enumerates, so the collector no
longer produces it. Cross-source reconciliation belongs to the Processor,
which reads terminals (03 §4).

### `card-use-notice` (`FumiCardUseNotice` of `services/processor`)

One mail in which SMBC Card or JCB reports a card use, handed over by Fumi
([ADR 0159](adr/0159-card-use-notice-mails.md)). It is stored when the sender
and the subject are one of the two notices and Fumi authenticated the issuer's
domain. The text is not read here.

| Artifact key            | Role                | Bytes                                                         |
| ----------------------- | ------------------- | ------------------------------------------------------------- |
| `fumi-offer-input.json` | `collector_derived` | the exact offered input, source identity and manifest version |

Terminal: `source: card-use-notice`, `producer: collector-card-use-notice`,
`runId` Fumi's operation id, `attemptId: request-<digest of the offered body>`,
run window Fumi's receipt time, one unit (the issuer, `vpass` or `myjcb`, of
kind `message`) and one `reencoded` step with no input (ADR 0021), because Fumi
keeps the original mail. There is no schedule: a run exists only when a mail
arrives, so a day without one says nothing. The collection quality summary still
counts the days since the last run and calls the source `stale` after three.

### `v-point-pay-email` (Fumi offer to `services/collector-vpoint`)

A run has `normalized-event.json` and one source artifact, which depends on the
path the notice took.

| Artifact key            | Role                | Bytes                                                                     |
| ----------------------- | ------------------- | ------------------------------------------------------------------------- |
| `fumi-offer-input.json` | `collector_derived` | Fumi offer: the exact offered input, source identity and manifest version |
| `notification.eml`      | `user_capture`      | Email route, until 2026-12-24: the notification message as it arrived     |
| `normalized-event.json` | `collector_derived` | the parsed event with its source provenance                               |

**Fumi offer**
([ADR 0115](adr/0115-v-point-pay-email-sender-and-recipient-checks.md),
amendment 2026-12-23). Fumi offers usage, charge and balance-addition notices to
`FumiOffer`. The collector stores one only when the authenticated From domain is
the provider's, the envelope recipient matches `VPOINT_PAY_EMAIL_RECIPIENT` and
the text states an amount. The original message stays in Fumi's archive. The run
id is Fumi's SHA-256 of it, the run window is Fumi's receipt time, and the
provenance is `vpoint-pay-email-source-provenance-v3`. `fumi-offer-input.json`
is a `reencoded` step with no input (ADR 0021), and `normalized-event.json` is
extracted from it. Each offer logs `vpoint-pay-notice-offer` with the answer, a
closed reason and the terminal key.

**Email route, until 2026-12-24.** The rest of this section describes the runs
stored while the `kogane-vpoint-pay` rule delivered mail to the Worker's
`email()` handler. The rule and the handler are gone
([ADR 0115](adr/0115-v-point-pay-email-sender-and-recipient-checks.md),
amendment 2026-12-25); the runs stay and are read as before.

Sanitizer: the envelope recipient must match `VPOINT_PAY_EMAIL_RECIPIENT` (this
is the only recipient check; the parser records the recipient but does not
compare it,
[ADR 0115](adr/0115-v-point-pay-email-sender-and-recipient-checks.md)), the
stored message's RFC 5322 From must be the V Point Pay sender in both delivery
forms, a directly delivered message must also carry that sender on the SMTP
envelope, and the stored event records `sourceVerification: source_unverified`
because the Email event exposes no trusted SPF/DKIM result. Provenance
`vpoint-pay-email-source-provenance-v2` records the stored message's From as
`messageFrom`. The V Point _login code_ mail is never stored: it is parsed for
the code and dropped.

Terminal: `source: v-point-pay-email`, `producer: collector-v-point-pay-email`
(one Worker, but a producer per source), `runId` the SHA-256 of the stored
message, `attemptId: message-<that digest>`, run window the message's own date,
`providerOutcome: success`, `coverageStatus: complete`, one unit
(`notification`/`message`), and one transformation (`extracted`,
`vpoint-pay-email-parser`) from `notification.eml` to `normalized-event.json`.
The event and provenance retain their v2 schemas. A corrected numeric
extraction that changes a normalized value uses transformer version
`vpoint-pay-email-event-v2.1`. This includes a balance under its own heading
line and refusing a number borrowed from another field. All byte-identical
normalizations keep the original transformation version. See the
[notification scope and gaps](sources/v-point-pay.md#scope-checked-on-2026-12-21).

An identical delivery under the same version produces the same terminal
digest and is answered `already_persisted`. If the correction changes an
existing terminal, redelivery yields `conflict`. The stored evidence is
never silently normalized again. `producerVersion` is part of that
digest: a mail redelivered after a `COLLECTOR_SCHEMA_VERSION` bump is a
`conflict`, and the handler then fails the delivery rather than overwrite the
terminal already written for that message. The same holds for a mail stored
with provenance v1 and redelivered with the same bytes after the provenance-v2
collector deployed: its normalized event differs, so its terminal does too.
`persistRun` compares the terminal before writing anything, so the stored pair,
which holds the same message bytes, stays as it was and no evidence is lost;
the `vpoint-pay-email-persisted` log line records `terminalOutcome: conflict`
and the existing `terminalKey`, and the failed delivery needs no repair.

`acquisitionSessionRef` is `email-<sha256 of the message as it arrived>` on the
notification run. A V Point run that an authentication mail started carries the
same form of that mail (G1-16, 03 §3).

### `mobile-suica` (`services/collector-mobile-suica`)

| Artifact key                | Role                         | Bytes                                                                           |
| --------------------------- | ---------------------------- | ------------------------------------------------------------------------------- |
| `sf-history-page-NNNN.html` | `sanitized_provider_capture` | one CP932 history page per search, `baseVariable` redacted                      |
| `sf-history.json`           | `collector_derived`          | the rows merged from those pages (with each page's rows when there are several) |
| `collection-summary.json`   | `collector_summary`          | the as-of date, page and row counts and the completeness flag                   |

Sanitizer: `src/sanitize.ts` (`sanitizeHistoryHtml`) replaces the hidden
`baseVariable` session field with the redaction sentinel and proves the CP932
round trip before anything is stored — the same bytes the retired importer
verified and forwarded centrally. The session envelope, the cookie header and
the browser bootstrap never become artifacts.

Terminal: `source: mobile-suica`, `producer: collector-mobile-suica`,
`producerVersion: COLLECTOR_SCHEMA_VERSION` (`mobile-suica-worker-poc-v2`),
`requestedScope: full_snapshot` over unit `account` with the requested day as
an `as-of-selector` range (`selector`/`date`/`request`) — the date selects the
first page, it is not the extent of what came back. The transformations are one
`redacted` step per page by `mobile-suica-history-sanitizer` producing the HTML
(with no input artifact, because the unredacted page is deliberately not
retained) and one `extracted` step by `mobile-suica-history-normalizer` from
the HTML pages to
`sf-history.json`. A run that stopped mid-walk keeps its sanitized pages
without `sf-history.json` or `collection-summary.json` and is `partial` with
`history_boundary_unproven`; one that stopped before any page was sanitized
keeps nothing and is `failed` (`collection_failed`)
([ADR 0104](adr/0104-mobile-suica-retained-history.md)).

`coverageStatus` is `complete` only when the run succeeded **and** the
collector proved it reached the end of the history; an unproven boundary is
`partial` with `history_boundary_unproven`, however clean the transport was.
The media type in the terminal is `text/html`: `terminal-v1` media types carry
no parameters, and `text/html` is what the central descriptor already declares
for this artifact, with the CP932 charset a constant of the source.

Run log: the `mobile-suica-collection-persisted` line carries the run's status,
counts and closed codes (artifact and failure counts, terminal outcome, key and
digest, and `reasonCode` when the terminal was not written). `transactionCount`
and `pageCount` are in it, and in the run's returned manifest, only when the
history walk finished; a finished walk over an empty history reports a known 0
transactions on its one page. A run that stopped earlier (no login from
Recludat, a failed browser bootstrap, a refused or invalid history page) never
learned them, so they are absent, not 0 (INV05); its failure code is the reason.
The pages a stopped walk kept are counted in `artifactCount`, not as its
`pageCount`. Until 2026-11-21 a stopped run reported a transaction count of 0
and its kept pages as its page count. Verified with a stubbed browser bootstrap
and a mocked `fetch` in
`services/collector-mobile-suica/test/run-counts.test.ts`.

### `sbi-securities` (`services/collector-sbi-securities`)

Delivered reports additionally use the exact new-mailbox handoff observed on
2026-11-11. After ordinary domestic and foreign work, the collector uses the
remaining shared eleven-minute budget to corroborate the current list and
archive supported single-file PDFs. A list of more than 999 rows (listed,
declared or issued) is refused with `sbi_mailbox_rows_over_bound` on
`mailbox-index`: the mailbox terminal has one unit per row plus the index, and a
terminal holds at most 1,000 units. That terminal then fails with the same code,
the cursor stays where it was, and nothing in the mailbox is archived until it
shrinks below the bound (an open limit). The private inventory and per-document
metadata retain provider fields; no handoff material is persisted. Each original
PDF has its own `provider_document` artifact/unit and kind/date/identity/hash
locator, while identical bytes reuse one content-addressed DATA object. The
financial terminal is stored before this archive starts; a separate
`<financial-run-id>-mailbox` terminal shares its acquisition reference/start but
carries only mailbox artifacts, failures and units. Its failure cannot alter the
existing financial terminal's publication eligibility. Registration v11 maps
`delivered-document-pdf` only, freezing v1–v10 mappings; the metadata parser
emits evidence-only coverage with independent unit eligibility on partial runs.
A bounded round-robin hash cursor commits only after durable terminal
persistence. A scheduled run downloads the documents dated in the current or
previous month; the 1st and the 15th in Tokyo, a requested run and a run that
finds an unfinished walk's cursor download all of them
([ADR 0158](adr/0158-recent-months-daily.md)). The list itself is stored whole
every time, and a document left out has no unit. The 2026-12-02 21:00 UTC
scheduled run was the first to archive the whole current list (75 documents, 75
`delivered-document-pdf` units current under the metadata parser, no failures).
The legacy archive for documents on or before 2022-04-22 (a separate link beside
the mailbox) is out of scope by the owner's decision (2026-12-04 15:26 UTC), so
the catalogue lists `document` as collected. Multi-file, non-PDF, unknown-kind
and multi-group details are still refused per document (that unit stays
partial), and lists over 999 rows are refused
([ADR 0108](adr/0108-sbi-delivered-documents.md)).

| Artifact key                                 | Role                | Unit                    |
| -------------------------------------------- | ------------------- | ----------------------- |
| `domestic-cash-positions.json`               | `collector_derived` | `domestic`              |
| `account-assets-current.json`                | `collector_derived` | `domestic`              |
| `account-assets-history-source.json`         | `provider_response` | `weekly-assets`         |
| `account-assets-history-inventory.json`      | `collector_derived` | `weekly-assets`         |
| `account-assets-history-<year>.json`         | `collector_derived` | `weekly-assets`         |
| `income-payments-summary-source.json`        | `provider_response` | `income-history-income` |
| `income-payments-rows-source.json`           | `provider_response` | `income-history-income` |
| `income-payments-rows-page-NNNN-source.json` | `provider_response` | `income-history-income` |
| `income-payments.json`                       | `collector_derived` | `income-history-income` |
| `realised-gains-all-summary-source.json`     | `provider_response` | `income-history-gains`  |
| `realised-gains-summary-source.json`         | `provider_response` | `income-history-gains`  |
| `realised-gains-rows-source.json`            | `provider_response` | `income-history-gains`  |
| `realised-gains-rows-page-NNNN-source.json`  | `provider_response` | `income-history-gains`  |
| `realised-gains.json`                        | `collector_derived` | `income-history-gains`  |
| `yen-detail-history.json`                    | `collector_derived` | `cash-history-yen`      |
| `yen-detail-history-page-NNNN-source.json`   | `provider_response` | `cash-history-yen`      |
| `foreign-cash-history.json`                  | `collector_derived` | `cash-history-foreign`  |
| `foreign-cash-history-page-NNNN-source.json` | `provider_response` | `cash-history-foreign`  |
| `domestic-trade-records.json`                | `collector_derived` | `domestic`              |
| `foreign-cash-positions.json`                | `collector_derived` | `foreign`               |
| `foreign-cash-balances.json`                 | `collector_derived` | `foreign`               |
| `foreign-trade-records.json`                 | `collector_derived` | `foreign`               |
| `domestic-trade-records-<from>-<to>.json`    | `collector_derived` | `domestic`              |
| `foreign-trade-records-<from>-<to>.json`     | `collector_derived` | `foreign`               |

Weekly asset history comes from the observed no-query/no-body GET
`/account/api/assets/valuations` in the existing main-site session. The
collector audits its closed shape and preserves the exact full response bytes. A
derived inventory records every expected calendar-year shard
(`account-assets-history-<year>.json`), hash and point count, and the source
hash/request/capture time. Yearly shards retain all profiles, native tuples and
residual rows while keeping at most 53 weeks under the unchanged parser output
budget. Their transformation inputs name both the source and inventory. Missing
or changed shards make the `weekly-assets` unit and the run partial
(`sbi_asset_history_shard_inventory`). Registration v5 names only yearly
derivatives as the history dataset; source/inventory are unparsed; v1–v4 stay
frozen. The parser separates available window coverage from unavailable null
profiles and emits no extra points for native ALL tuples. The production
observation reader chooses one latest witnessed revision per point before
filtering/paging; old raw and superseded observations remain archived.
`kogane_portfolio-valuations_read` lists the points. The 2026-12-09 scheduled
run proved the whole returned history in production; `valuation_history` stays
partial only for realised gains
([#1236](https://github.com/risu729/kogane/issues/1236);
[ADR 0098](adr/0098-sbi-weekly-asset-history.md)).

Retained cash statements use the observed two-year yen / five-year foreign
presets through JST today, without an operation window or cursor. The yen
query walks its declared pages at size 10; unobserved foreign continuation
fails closed. Original JSON grammar, duplicate keys, exact numeric tokens and
closed fields are audited before raw page storage. Derived bundles name every
source page, preserve the full requested range and check contiguous metadata,
totals, dates, known codes, exact amounts and unique yen ids. Yen direction
counts and exact sums match their controls; positive transfer controls stay
unsupported until observed. USD duplicates retain occurrence identities, and
the production reader chooses one revision per logical id across overlapping
runs. Both statements use the domestic main-site session; their units are
`cash-history-yen` and `cash-history-foreign`. Registration
v7 adds only the new USD derivative; raw pages stay unmapped and earlier
mappings stay frozen. Both chains are walked page by page (USD since
2026-11-28). Catalogue status remains partial under #446 pending unobserved
semantics (positive yen transfer controls, non-USD statements)
([ADR 0102](adr/0102-sbi-retained-cash-history.md)).

Except for the exact weekly/cash-history source bytes above, the bytes are
`JSON.stringify(artifact.body)` — the collector's re-encoded view
of each response, exactly what the retired legacy path wrote to the per-source
bucket and the importer forwarded centrally. A core dataset is attributed to a
unit by the same rule the importer used (`foreign-` prefix → `foreign`). The
weekly-asset, cash-statement and income/gains datasets and their retained
inputs belong to their own units instead (table above), so the main-site
foreign cash statement is never in `foreign`.

Each normal collection walks the historically exercised execution-history
interval in at most thirteen non-overlapping windows per scope, each at most 90
days, newest first. The newest window retains its original key; older windows
use the dated keys. Domestic history begins January 1 of year minus two,
matching the historical successful requests. Returned date controls must retain
that requested window; a cleared or clamped date is incomplete. Foreign history
uses the historically observed mobile BFF `GetSearchingDuration` query with
`pastYears=2` and begins January 1 of year minus two, through today. This
reproduces the successful historical eleven-window scan and can need thirteen
windows at year end. Web retention is a different surface and is not used as the
mobile boundary. The mobile execution query fields stay unchanged. No progress
cursor or operations window parameter is added
([ADR 0096](adr/0096-sbi-scheduled-execution-history.md)).

Other datasets state one `extracted` step by `collector-sbi-securities` at the
producer version with no input (ADR 0021): each is the collector's own
envelope around what it read from provider responses (the MTS payload with its
result codes, the GraphQL and main-site JSON, the foreign trade history pages
bundled into one object), and none of those responses is stored, so it
registers as `source_bytes_not_available`. Before ADR 0021 the terminal stated
no step and the Processor refused every run (`artifact_lineage_unstated`).

Sanitizer: the vault's signatures, the handshake key and the MTS/GraphQL
session ids stay in the secret and in `src/sbi.ts`; none of them is an
artifact. A failure reaches the terminal only as a machine code
(`provider_http_failed`, `provider_timeout`, `provider_network_failed`,
`credential_configuration_required`, `authentication_required`,
`provider_response_invalid`, `operation_failed`, or a `login-*` code when
Recludat did not sign) derived through
`safeErrorDetails`, never as the redacted provider message the legacy manifest
kept (12 §6).

Terminal: `source: sbi-securities`, `producer: collector-sbi-securities`,
`producerVersion: COLLECTOR_SCHEMA_VERSION` (`sbi-worker-poc-v1`), one unit per
requested scope (`domestic`, `foreign`, kind `scope`) carrying that scope's own
artifact count, coverage and error code — a scope that failed does not make the
other scope's data look incomplete, and a scope that produced nothing is
`unknown` rather than an observation of zero. Each supplementary unit that has
an artifact or a failure in the run is added the same way, also kind `scope`.
`requestedScope` is a `date_range` with a matching `requested-window` range when
an internal caller named a window, and otherwise `full_snapshot`. Every artifact
with a window also states `<artifactKey>:requested`, attributed to its scope.
Registration v4 maps dated execution keys and copies each matching requested
range into that artifact's descriptor; earlier registration versions retain
their prior meaning. Empty windows keep separate captures even when their bytes
share an object. Per-window failures retain other windows but mark their scope
incomplete using fixed `sbi_*_history_*` codes. If foreign retention cannot be
read, the old 90-day request remains partial evidence, with
`sbi_foreign_history_retention_unavailable` rather than a completeness claim.

### `mizuho-bank` (`services/collector-mizuho`, `kogane-mizuho-collector`)

| Artifact key                                            | Role                                  | Unit                                                                      |
| ------------------------------------------------------- | ------------------------------------- | ------------------------------------------------------------------------- |
| `account-list.html`                                     | `sanitized_provider_capture`          | `account-list`                                                            |
| `ordinary/<branch>-<account>/history/<from>-<to>.html`  | `sanitized_provider_capture`          | `ordinary:<branch>:<account>:page:<from>:<to>`                            |
| `ordinary/<branch>-<account>/history/<start>-<end>/<page>.html` | `sanitized_provider_capture` | `ordinary:<branch>:<account>:period:<start>:<end>:page:<page>` |
| `ordinary/<branch>-<account>/history/empty.html`        | `sanitized_provider_capture`          | `ordinary:<branch>:<account>:page:empty`                                  |
| `ordinary/<branch>-<account>/history/unparsed.html`     | `sanitized_provider_capture`          | `ordinary:<branch>:<account>:page:unparsed`                               |
| `ordinary/<branch>-<account>/statement/<from>-<to>.csv` | `provider_export` (`text/csv`)        | `ordinary:<branch>:<account>:statement-csv:<from>:<to>` (kind `document`) |
| `ordinary/<branch>-<account>/statement/<from>-<to>.pdf` | `provider_export` (`application/pdf`) | `ordinary:<branch>:<account>:statement-pdf:<from>:<to>` (kind `document`) |

One daily cron (`25 21 * * *` UTC, 06:25 JST) signs in once with the login from
Recludat and reads the account list, then the history page of each ordinary JPY
account, at most ten accounts, and after each parsed history page that page's
statement CSV and PDF. A history that does not fit on one page is then read as
shorter periods (`<start>` and `<end>` as `YYYYMMDD`, `<page>` as in the rows
beside it), at most 40 such reads a run: a run holds up to 71 artifacts. The two
files are the bank's bytes, unchanged and not parsed
([ADR 0136](adr/0136-mizuho-statement-files-as-originals.md)); `<from>` and
`<to>` are the requested period as `YYYYMMDD`. A download that yields no file
writes no unit and never makes the run partial: its closed code goes to the
result record's `statementIssueCodes`. The client verifies the bank query day's
full current-and-two-prior- month period, both directions and an empty keyword;
a narrower initial page is replaced by the observed period-selection read.
Invalid or clipped echoed controls fail the account as `invalid-history-period`.
The shorter periods replace the first page only when their rows add up to its
total; otherwise it stays `partial` with `history-pagination-unverified`
([docs/sources/mizuho-bank.md](sources/mizuho-bank.md#a-shorter-period-is-answered-as-asked-2026-12-24)).
Accounts past
the limit, and accounts whose read failed, are units with no artifact,
`coverageStatus: unknown` and the closed code that stopped them as
`safeErrorCode` (`account-limit`, a client code such as `read-http-error`, or
the HTML parser's check as `parse-<code>`; anything else stays
`collection-unit-failed`), which make the run `partial`. A history page with no
transaction block at all (the observed empty state,
[docs/sources/mizuho-bank.md](sources/mizuho-bank.md#empty-history-page-2026-11-09))
is one complete page with no rows, stored under the `empty` key above and parsed
into no transaction and a complete empty page claim; it does not make the run
`partial`. A history page the parser refuses is still stored, sanitized and
`partial`, under the `unparsed` key above; no parser accepts that key, so it is
evidence only. `kogane_collection-quality_read` does not list it either: Mizuho
artifacts carry no dataset, and the cell read lists only artifacts with a
dataset or a parse job. Additional authentication stops the run, and scheduled
retries are disabled. Within one login, a 403 on the customer-number step
(before the password is sent) starts again with no cookies from the entry page
of a load-balanced `webN` host that has not refused (each host's own entry page
names that host in its `<base>`), up to four entry visits, one per host; a host
that refused the step is not sent the customer number again. Any host can answer
a login POST with the bank's 403 error page (see the
[collector README](../services/collector-mizuho/README.md)).

The `mizuho-collection-result` record distinguishes six closed login-page checks
under the existing `login-unrecognized-page` code: `form-count`, `field-value`,
`missing-token`, `credential-controls`, `entry-base`, and `post-login-form`. A
refused shape also carries `httpStatusClass` and the expected form's
allow-listed name, never the observed form name or page text. `phaseDurationsMs`
counts elapsed milliseconds in `login`, `account-list`, `history`, `statement`
and `persistence`, accumulating repeated phases; unvisited phases are zero.
Unknown exceptions and unlisted error codes use `internal-error`, including on
failed units, instead of masquerading as `read-parse-error`. Known client and
parser errors keep their closed codes. These diagnostics change no login retry,
publication or evidence-retention rule.

The `mizuho-weekly` maintenance rule defers the Sunday run until 08:15 JST
(Saturday 22:00 to Sunday 08:15). The official window ends at 08:00
(`config/maintenance-research.json`); revision 2 of the rule (2026-11-08,
owner-instructed) adds 15 minutes because the run deferred to 08:00:01 JST that
morning failed at login with `login-unrecognized-page`. An official page
that states 08:00 as the end is no reason to move it back.

Sanitizer: `sanitizeMizuhoPage` (`packages/parsers/src/parsers/mizuho-html.ts`)
reduces each page to its account/history DOM before anything is planned, and
`mizuhoRunPlan` refuses an artifact that is not already its own sanitizer's
output (`unsafe-collection-artifact`). The password, cookies and form tokens
stay in invocation memory; none of them is an artifact.
Each artifact is recorded as a `redacted` transformation by
`collector-mizuho-bank` with no retained input.

Terminal: `source: mizuho-bank`, `producer: collector-mizuho-bank`,
`producerVersion: COLLECTOR_SCHEMA_VERSION` (`mizuho-collector-v1`),
`requestedScope: unspecified` over every unit key and no range; units are
`container`s. `providerOutcome` is `failed` (with no artifact and the
closed code that failed the run, e.g. `login-unrecognized-page`, as
`safeErrorCode`, else `collection-failed`), `partial` when any unit failed
(with `safeErrorCode: collection-unit-failed` on the run and each unit's own
code), else `success`. `coverageStatus` is
`partial` when the collector recorded any issue (for example a first history
page that is not the whole history, which leaves the outcome `success`) and
otherwise `unknown`: no date-range coverage is claimed. The run is written
through `persistRun`, all artifacts held in memory until the terminal is
written, so nothing is staged.

### sbi-shinsei (`kogane-sbi-shinsei-collector-poc`)

Container + Durable Object + `tamia` tunnel; one daily cron (`0 21 * * *`),
unchanged. Terminal source id `sbi-shinsei` (the Processor maps it to the CORE
source `sbi-shinsei-bank`).

| Artifact                                  | Role                         | Bytes                                                             |
| ----------------------------------------- | ---------------------------- | ----------------------------------------------------------------- |
| `raw-<dataset>.json` (four CORE datasets) | `sanitized_provider_capture` | the provider response with `header.newToken` removed              |
| `raw-period-activity-NNNN.json`           | `sanitized_provider_capture` | one savings account's selected-period response, token removed     |
| `savings-activity-NNNN.json`              | `collector_derived`          | that response bound to its requested account, currency and range  |
| `monthly-report-YYYY-MM-<sha256>.pdf`     | `provider_document`          | a monthly report's PDF bytes, decoded from the download response  |
| `normalized.json`                         | `collector_derived`          | the collector's own normalized snapshot                           |
| `manifest.json`                           | `collector_manifest`         | the collector manifest with failures reduced to allowlisted codes |

`manifest.json` was declared `collector_derived` with no step until ADR 0021,
and the Processor refused every run on it (`artifact_lineage_unstated`); it is
the collector's own record, so it is `collector_manifest` now.

- **What the manifest's `artifacts` entries describe.** One entry per stored
  artifact, in collection order, written by `buildSharedRunPlan` from the bytes
  it plans for `DATA`: `sha256` and `bytes` are the digest and size of the
  token-stripped capture (or of `normalized.json` as derived), and `key` is the
  content-addressed object (`objects/<2 hex>/<sha256>`) those bytes are written
  at, the same object the terminal's `storageRef` names. This matches Sony
  Bank's manifest. The terminal's `artifacts[]` stays authoritative. Until
  2026-11-08 the entries were the Worker's admission records
  (`describeArtifact`): the digest and size of each capture _before_ the token
  was stripped, under a staging-prefix key (`raw/sbi-shinsei/<date>/<runId>/…`)
  that shared mode never writes, so for
  `raw-top-accounts-balance-and-activity.json` (the capture that carries
  `header.newToken`) the entry described bytes that were never stored. Manifests
  written before then keep those entries (append-only; corrections are new
  runs). No reader depends on them: the Processor's collector-manifest metadata
  extractors exist only for Sony Bank and MyJCB (Sony Bank matches an entry by
  dataset, digest and size; MyJCB's shared-bucket manifests by digest, size and
  content-addressed key), and neither the App nor the web evidence browser reads
  a collector manifest's entries. `test/shared-collection.test.ts` ("the
  collector manifest describes the bytes DATA holds") checks every entry against
  the object at its digest in a fake `DATA` bucket.
- `requestedScope`: `full_snapshot` with null bounds and no unit keys — the
  core captures are a current snapshot and the trigger accepts no date range.
  The four core captures, `normalized.json` and `manifest.json` name no unit.
- Units, ranges and reports (`buildSharedRunPlan`, `src/shared-collection.ts`;
  until 2026-11-23 this section said there were none, which stopped being true
  when the savings history and the monthly reports were added, ADR 0095 and
  ADR 0097):
  - each savings account read is an `account` unit
    `savings-<first 32 hex digits of the account number's SHA-256>`. A
    supported response gives it its two artifacts (`artifactCount: 2`,
    `complete`), a `requested` (`basis: manifest`) and a `declared_coverage`
    (`basis: source`) `date` range over the requested dates, and a unit
    `terminal` report `success`. An account whose read failed or whose response
    was refused keeps no artifact: the unit is `partial` with the closed code
    `provider_read_failed` (also for `history_budget_exceeded`) or
    `provider_response_invalid`, with only the `requested` range and a
    `partial` unit report carrying the same code;
  - each stored monthly report is a `document` unit `monthly-report-YYYY-MM`
    (`artifactCount: 1`, `complete`) with a `declared_coverage` `month` range
    over that month and a unit `terminal` report `success`;
  - each run that got a core response adds the run reports
    `usage-check.yen-term-deposit` and `usage-check.foreign-term-deposit`
    ([ADR 0152](adr/0152-usage-checks.md),
    [what they read](sources/sbi-shinsei-bank.md#daily-usage-checks-2026-12-24)).
- `transformations`: one `redacted` step per provider capture
  (`sbi-shinsei-token-sanitizer` v3: the rotating CSRF token stripped, the
  balance summary's name fields kept as sent; v2 runs replaced those with
  `[redacted:name]`, which
  [ADR 0029's amendment 2](adr/0029-data-classification-and-unkeyed-identity.md#amendment-2-2026-09-27-person-names-are-kept-in-stored-evidence)
  withdrew), one `extracted` step for `normalized.json`
  (`sbi-shinsei-normalizer`), matching the central descriptors; one `extracted`
  step per `savings-activity-NNNN.json` (`sbi-shinsei-period-scope` v1) naming
  its raw period capture and the top-balances capture as inputs; one `extracted`
  step per report PDF (`sbi-shinsei-report-pdf-extractor` v1) with no retained
  input.
- `acquisitionSessionRef`: none. The container authenticates once per run and no
  session survives it, so there is no generation to reference (12 §4).
- Human-required: a rejected credential or refused login (`credential-shape`,
  `credential-validation`, `login-rejected`, `login-failed`) ends the run
  `failed` with `human_required_credentials`.
- Staging: **none**. The four core responses, the savings history, the report
  PDFs and the normalized snapshot are held in memory until the terminal is
  written; the `r2:<dataset>` failure
  operation means "not admitted to the run" (validation), not a staging put.
  The Worker admits each artifact with `describeArtifact` (dataset, filename and
  media-type checks); `test/storage.test.ts` proves that record equals the one
  the legacy staging put returns. The stored manifest does not copy it (above).
- Sanitization: `test/shared-collection.test.ts` asserts the rotating token
  never reaches a stored artifact and the stored manifest keeps only
  allowlisted failure codes. The importer-side digest comparison was removed
  with the importer ([legacy-retirement.md](legacy-retirement.md)).
- Verified with synthetic fixtures only:
  `test/shared-collection.test.ts` (decisions, sanitization, outcomes, an
  end-to-end DATA-only run with a mocked container, the report document unit),
  `test/savings-activity.test.ts` (the savings account units) and
  `worker-test/shared-data-bucket.test.ts` (a real Miniflare R2 `DATA` bucket).
  No provider was contacted and no production bucket was read or written.

### prestia-globalpass (`kogane-globalpass-collector-poc`)

Container + Durable Object + browser binding + `tamia`/`cf1` tunnels; one daily
cron (`17 18 * * *`), unchanged. Terminal source id `prestia-globalpass` (the
Processor maps it to the CORE source `global-pass`), producer
`collector-prestia-globalpass`.

| Artifact                       | Role                         | Bytes                                                                              |
| ------------------------------ | ---------------------------- | ---------------------------------------------------------------------------------- |
| `activity-<yyyy-mm>.html`      | `sanitized_provider_capture` | page 1 of the month, as `sanitizeGlobalPassActivityHtml` produced it               |
| `activity-<yyyy-mm>-p<n>.html` | `sanitized_provider_capture` | page `n` (2..5) of a walked month, as `sanitizeGlobalPassActivityHtml` produced it |
| `manifest.json`                | `collector_manifest`         | the collector manifest; each `artifacts` entry names its page's stored object      |

- `requestedScope`: `month_range` over the selected months (oldest to newest),
  `unitKeys: ["account"]`. A run whose container never reported its month list
  states `unspecified` rather than inventing a range.
- `units`: one `account` unit of kind `collection`, the same unit the central
  descriptors use, counting the stored pages; `manifest.json` names no unit
  (ADR 0021 — it named the unit without being counted, which CORE refuses at
  the seal with `run_inventory_incomplete`). `ranges`: one `requested` range
  plus one `declared_coverage` month range per month with a stored page.
- **The months.** The newest two offered months, and every offered month, up to
  15 of them, on the scheduled runs of the 1st and 15th (JST) and on a requested
  run
  ([ADR 0026 amendment](adr/0026-collector-unit-coverage.md#amendment-2026-12-24-global-pass-reads-every-offered-month-twice-a-month)).
- **The page walk** (`paginationStatus: pages_walked`). After selecting a month,
  the container waits until the document is parsed to its end (and again after
  each Next), reads the top pager (`div.nablarch_paging`) and, while its Next is
  an enabled `a.nablarch_nextSubmit`, clicks it, waits for the POST to
  `/p/statementInquiry/RW1313010201`, and checks that the new page states the
  next index, the same page count and the same total and shows a statement
  block; a click that produced no POST is retried once, and a failed check
  throws, which ends the run as a container error. It sends one
  `{type: "artifact", month, page, pageCount, html}` line per page, page 1
  first, at most five pages a month (`ACTIVITY_PAGE_CAP`); a month without a
  pager is one page with `pageCount: 1`. The Worker accepts the pages of a month
  only as 1..min(`pageCount`, 5) in order, with one `pageCount`, before the next
  month starts; anything else is `container_contract_invalid`.
- **Coverage.** The `account` unit is `complete` when the run is `success`,
  and the run is `success` only when every selected month is proven whole
  (`monthCoverageCode` in `src/pagination.ts`): either a page with no Found
  line, no pager and no statement block (an empty month), or pages 1..P all
  captured, every page stating the same `N` and `P` and its own index, and
  the statement blocks (two `table.tableStyle4` each) adding up to `N`. A
  month that is not gets one failure `pagination` / `PaginationError` on its
  page-1 key: `activity_pages_unwalked` (pages missing, or the five-page cap),
  `activity_pager_unreadable` (totals, page counts or indexes disagree, or a
  page shows statements or a Found line without a pager) or
  `activity_total_mismatch` (blocks do not add up to `N`). The pager is read
  in English (`Found N Result`, `[p/Ppage]`) and Japanese (「検索結果 N件」,
  「[p/Pページ]」). The run's own coverage stays `partial`: the provider
  exposes a rolling window of statement months. A `success` run registers as
  `success` and its pages are eligible for `global-pass-activity`; any other
  run is `partial` and `not_eligible`
  ([ADR 0026 amendment](adr/0026-collector-unit-coverage.md#amendment-2026-10-04-global-pass-walks-every-page-of-a-month)).
- Logs: before sanitizing, the Worker logs `globalpass-activity-pages` per
  page (the month's position in the run, the walk's `page` and
  `walkPageCount`, and the page's `statedTotal`, `pageIndex`, `pageCount`,
  `statementBlocks`), and `globalpass-activity-coverage` per month
  (`pagesCaptured`, `walkPageCount`, and `errorCode` when not whole); never
  the month or any text. A page the sanitizer refuses still counts in its
  month's decision.
- Failure entries have the keys `operation`, `errorType`, `errorCode`,
  `artifactKey`, and on a sanitizer refusal also `expectationCode`. `errorType`
  is a closed code, never a thrown `name` as such: a name is whatever its
  thrower chose, a page script's included. The Worker keeps a name only when it
  is in the shared set of `closedErrorType` (`packages/collector-diagnostics`)
  or is its own `CollectionContractError`, `PaginationError` or
  `LoginReadFailure`; the container sends `Error`, `TypeError`, `SyntaxError`,
  `TimeoutError` or `AbortError` (`closedErrorType` in
  `container/diagnostics.mjs`), and the Worker checks a received name against
  the same shared set. Any other name, a thrown value that is not an `Error` and
  a `name` getter that throws are `UnknownError` (until 2026-11-22 any
  identifier-shaped name was kept; `test/worker-collection.test.ts`,
  `test/container-collection.test.mjs`). A page the sanitizer refuses is
  `sanitization` / `GlobalPassSanitizerError` with the check's closed code:
  `globalpass_html_contract_invalid`, `globalpass_html_redaction_failed`,
  `globalpass_html_shape_unreviewed` or `globalpass_html_utf8_invalid`, and
  `expectationCode` names which expectation failed (one of
  `GLOBALPASS_SANITIZER_EXPECTATIONS` in `src/sanitize.ts`). The same code is
  the `artifact-write` diagnostic line's `code`, and the first failure's code is
  the terminal's and the unit's `safeErrorCode`. That line also carries a
  `shape` object: the expectation, phase, element and attribute class as closed
  codes, and counts and booleans describing the refused page's markup, never its
  text
  ([ADR 0026 amendment](adr/0026-collector-unit-coverage.md#amendment-2026-09-28-global-pass-sanitizer-refusals-log-a-counts-only-shape)).
- `transformations`: one `redacted` step per page
  (`globalpass-activity-sanitizer`); the unredacted page is never retained, so
  it has no artifact key.
- `acquisitionSessionRef`: none. The container logs in once per run and keeps no
  session across runs (12 §4).
- A login that cannot be read from Recludat is `login-read` with a `login-*`
  code (`packages/collection/src/recludat-login.ts`). No container has started
  then. The Worker logs the code as `globalpass-login-read-failed`.
- Container failures carry a closed code (`container/failure.mjs`; the Worker
  admits only `GLOBALPASS_CONTAINER_FAILURE_CODES` in `src/model.ts`), so a
  failed run's `safeErrorCode` names the step: `globalpass_relay_start_failed`,
  `globalpass_browser_launch_failed`, `globalpass_login_page_failed`,
  `globalpass_challenge_timeout` (no attempt got a Turnstile token),
  `globalpass_challenge_denied` (Access Denied on the login page),
  `globalpass_challenge_failed` (the wait ended other than by a timeout),
  `globalpass_login_submit_failed`, `globalpass_login_denied` (Access Denied
  on the credential POST), `globalpass_login_rejected` (the POST returned to
  the credential form), `globalpass_activity_open_failed`,
  `globalpass_month_discovery_failed`, `globalpass_statement_read_failed`,
  `globalpass_browser_close_failed`, and `browser_collection_failed` for a
  failure in no known step (and from images before `timezone-collector-v8`).
  The failure entry also carries `stage`, `challengeAttempts` and
  `lastHttpStatus` (400-599) when the container sent them; any other value
  is `container_contract_invalid`. Being in the manifest, they outlive the
  seven days Workers Logs keep.
- **The challenge.** The container waits up to 45 s for the Turnstile token and,
  when none comes, loads the login page afresh, at most three attempts
  (`CHALLENGE_ATTEMPTS`). No credential is sent before a token exists, so a
  retried challenge is not a retried login. An edge refusal or a closed page
  ends the wait at once. Each attempt logs `attempt`, `elapsedMs`, a closed
  `code` (`token`, `token-timeout`, `widget-missing`, `edge-denied`,
  `page-unreadable`), the number of Turnstile frames and the last HTTP error
  status of that attempt with its host class (`globalpass`, `turnstile`,
  `turnstile-helper`, `other`). The error record's `challengeAttempts` counts
  every attempt started, and a teardown failure after another failure is logged
  but never replaces that failure's code or stage. Observed 2026-11-05..07: one
  token after 25 s, two waits that ran out at 45 s.
- **Observed after `timezone-collector-v8` (#1121, Deploy #802 2026-11-08
  05:38 UTC), #1134.** The first three scheduled runs (2026-11-08, 11-09 and
  11-10 at 18:17 UTC) all completed with no failure code, against 2 of 4
  runs failing (`collection_failed`) from 11-04 to 11-07. Each needed one
  challenge attempt: `code: token` after 13 993 / 18 347 / 15 209 ms, with
  one Turnstile frame and `lastHttpStatus: 401` (the Turnstile challenge
  fetch, which the token still follows). `globalpass-container-relay-summary`:
  25 / 26 / 26 CONNECT requests, 9 denied each run (browser traffic outside the
  allowlist, the case that crashed the 11-07 run), 16 / 17 / 17 established,
  no upstream failure or timeout; the Worker's `globalpass-relay-closed`
  count matched `established` every run. No `globalpass-container-crash`,
  `/collect` answered 200, and `logout` failed every run (`logoutFailed:
  true`, see the logout audit). Container `console.log` lines are in the
  Workers Observability `containers` dataset of the container application,
  not in the Worker's own dataset; `runtimeRevision` is in the manifest
  only, never in a log line.
- Human-required: **not claimed.** `globalpass_login_rejected` may mean the
  credentials need a person, but it has not been observed, so the terminal
  does not yet say a person must act. The collector still makes exactly one
  credential POST per run; the cron is the only re-attempt. A login answer
  that reloads itself would make Chromium repeat that POST without another
  click (2,251 POSTs in 45 s on a synthetic site), so
  `container/single-submit.mjs` lets the page's first POST navigation to the
  login address through and aborts every later one to the same address. The
  run logs one failed `login-repeat` line, and a repeat within the login step
  fails it with `globalpass_login_submit_failed` unless the answer already
  read as denied or rejected. No production run has shown a repeat.
- The shared persist is reported under the existing `central-import`
  diagnostics stage; the `globalpass-collection-stored` log line carries
  `collectionTarget` (always `shared`), `sharedOutcome`, `terminalKey` and
  `terminalDigest`.
- Staging: **none**. Every sanitized page is held in memory until the terminal
  is written.
- **What the manifest's `artifacts` entries describe.** One entry per stored
  page: `sha256` and `bytes` are the digest and size of the sanitized page,
  and `key` is the content-addressed object (`objects/<2 hex>/<sha256>`) the
  terminal's `storageRef` names for those bytes. Until 2026-11-08 `key` was a
  staging-prefix key (`raw/prestia-globalpass/<date>/<runId>/…`) that shared
  mode never writes; the digest and size were already those of the stored
  bytes. Manifests written before then keep that key (append-only). No reader
  depends on it (the Processor's collector-manifest metadata extractors exist
  only for Sony Bank and MyJCB). `test/shared-worker.test.ts` ("the collector
  manifest names the objects DATA holds") checks every entry against the
  terminal and the object in a fake `DATA` bucket.
- Sanitization: `test/shared-worker.test.ts` asserts nothing in `DATA` carries
  the session state, the password or the relay token. The importer-side
  sanitizer comparison was removed with the importer
  ([legacy-retirement.md](legacy-retirement.md)).
- Verified with synthetic data only: `test/shared-collection.test.ts`
  (decisions, scope/ranges/units, outcomes, redaction),
  `test/shared-worker.test.ts` (an end-to-end DATA-only run with a mocked
  container) and `worker-test/shared-data-bucket.test.ts` (a real Miniflare R2
  `DATA` bucket).

### sbi-vc-trade (`kogane-sbi-vc-session-poc`)

A session Durable Object (`SbiVcSessionState`) with two crons — the 15-minute
keep-alive and the daily collection — both unchanged. Terminal source id
`sbi-vc-trade`, the same id CORE uses.

| Artifact                           | Role                 | Bytes                                                                        |
| ---------------------------------- | -------------------- | ---------------------------------------------------------------------------- |
| `<dataset>.json`                   | `collector_derived`  | the gateway envelope with `meta.secureKey` already stripped                  |
| `manifest.json`                    | `collector_manifest` | the collector manifest; each entry names a stored object                     |
| `<kind>-<basis8>-<sha256>.pdf/zip` | `provider_document`  | validated native PDF / P&L ZIP bytes extracted from the JSON Buffer response |

- `requestedScope`: `full_snapshot`, or `unspecified` for a run that skipped
  older documents. `account` holds the classic datasets,
  and `full-cashflows` holds the additional all-type lists after the classic
  reads finish. Both are kind `collection`; each counts only its own datasets.
  `manifest.json` names no unit (ADR 0021 — it named the unit
  without being counted, so every run failed its seal with
  `run_inventory_incomplete` and was retried each tick until the ADR 0024
  amendment of 2026-09-26 made that refusal a block). No ranges.
- A successful run declares `coverageStatus: complete`, meaning everything it
  set out to read: the collector walks every historical execution and cash-flow
  page to exhaustion and verifies the provider's own pagination totals before
  finishing. It says nothing about a document the run skipped, which has no
  unit.
- The classic execution filter covers retail and exchange spot trades.
  [Executions 0.3.0](observations.md#sbi-vc-trade-spot-venue-and-commission-executions-030)
  checks the spot flags and publishes the venue and stated commission
  alongside direction, quantity and price. The four leverage views stay
  separate evidence units. Empty HTTP replies still leave them partial
  because the observed trader filters used Socket.IO
  ([source check](sources/sbi-vc-trade.md#2026-12-21-spot-execution-fields-and-leverage-coverage)).
- The existing JPY cash-flow dataset remains the sole publishing dataset for
  remittances. Additional `cashflows-all-recent-page-NNNN` and
  `cashflows-all-historical-page-NNNN` capture unfiltered lists with page size
  20 and the same total/cardinality checks; no parser publishes these evidence
  datasets.
  [Scheduled HTTP runs](sources/sbi-vc-trade.md#17-unfiltered-cash-flow-observation-2026-11-10)
  retain both views. Crypto transfer and reward observations remain unsupported.
- A failed full-list request makes its own unit and the overall run partial.
  A completed classic `account` unit stays complete and is admitted by the
  explicit classic-dataset `unit-independent-v1` policies. A classic failure
  still excludes that whole account unit. Neither another run's successful
  unit nor the raw lists can rescue it
  ([ADR 0026 amendment](adr/0026-collector-unit-coverage.md#amendment-sbi-vcs-unfiltered-evidence-is-independent-of-its-classic-account-unit-2026-11-10)).
- Failure codes: a thrown error becomes a code through `classifyError`
  (`src/error-code.ts`) for the manifest's failure of the session load and
  list reads and its `account` and `full-cashflows` units, and for the
  `reports` failure and `report-year-range` unit when the report step throws
  as a whole (so the terminal's `safeErrorCode`); for the session health
  record's
  `lastErrorCode` (prefixed with the keepalive stage) and
  `lastReauthErrorCode`; and for the `sbi_vc_keepalive` and `sbi_vc_reauth`
  log lines. The per-report and leverage units keep their own closed sets,
  else `report_collection_failed` / `leverage_execution_collection_failed`.
  `classifyError` keeps a message only when it is one of the collector's own
  codes (`SBI_VC_ERROR_CODES`, hyphens folded to underscores) or
  `collector_http_<status>` / `passkey_http_<status>` with a three-digit
  status from 100 to 599; any other message, however code-shaped, gives
  `json_parse_failed`, a `crypto_*` code, `type_error` or `unexpected_error`
  by the error's class. It never throws: a `message` or `name` getter or a
  prototype read that throws only takes that step away.
  `test/error-code.test.ts` checks that every error the collector's sources
  construct takes a whole literal in the set, one of the reviewed message
  templates the set covers, or the classified crypto code. Until 2026-11-22
  any lowercase code-shaped message was kept as it was; records written
  before then are not rewritten.
- `transformations`: one `redacted` step per JSON dataset
  (`sbi-vc-trade-worker`); the unredacted envelope carried the session key and
  is not retained. Each PDF/ZIP document states an `extracted` step instead.
- **Which documents a run downloads**
  ([ADR 0158](adr/0158-recent-months-daily.md)): a scheduled run takes the
  report PDFs and P&L ZIPs of the current and the previous basis month. On the
  1st and the 15th in Tokyo, and when it is requested, it takes every offered
  one. The indices are read whole and every listed annual report is downloaded
  each time. A skipped document has no unit. `range` (`recent` or `all`) is in
  the manifest and the `sbi_vc_collection` log line.
- Report evidence adds independent year-index, annual-index, per-document and
  CSV-check units. Monthly and P&L indices cover 2018 through the capture's
  Tokyo year; annual zero is explicit complete-empty index evidence. Each listed
  annual report is stored in its own unit under the key
  `annual-report-YYYYMMDD-<sha256>.pdf`, registered without a dataset or parser.
  Daily reports remain uncollected. The month-end values in the monthly PDFs are
  the only valuation history read; the P&L CSV's prices are not.
  `report-month-list-YYYY-page-NNNN`, `report-pnl-list-YYYY`,
  `report-annual-list-page-0001` and the P&L comparison JSON stay raw evidence.
  The document datasets are `monthly-report-pdf` and `pnl-data-zip`, with
  eight-digit period and hash keys. Native bytes are an `extracted`
  transformation, never a JSON object mislabeled as PDF/ZIP. Shared CAS objects
  have MIME-neutral physical storage; terminal and CORE references retain the
  document MIME. Reacquiring identical period/hash bytes adds no physical
  object.
- The
  [monthly P&L check](sources/sbi-vc-trade.md#monthly-cash-flow-comparison-2026-12-21)
  compares execution IDs and timestamps and counts every occurrence of each
  cash-flow timestamp and currency pair. A mismatch leaves the ZIP intact and
  the check partial. Only counts and status are kept in the check JSON.
- Raw artifact listing/retrieval works without parsing policy. CORE 0097's two
  exact `unit_scope=unit`, `snapshot_selection=0` policies additionally admit
  successful document metadata in partial runs. They add evidence-only coverage,
  no economic observations and no container snapshot. A failed document or
  comparison cannot borrow another acquisition session's successful unit, and
  neither invalidates a completed classic account. See
  [the observed protocol and limits](sources/sbi-vc-trade.md#18-simple-mode-documents-and-spot-execution-correspondence-2026-11-10).
- `acquisitionSessionRef`: **yes.** The Durable Object now keeps a session
  generation id under the storage key `sessionRef`, minted when a session is
  seeded and rotated when re-authentication replaces it, in the same storage
  batch as the session itself — so a failed re-authentication cannot lose the
  previous generation (12 §4, G3-09). Cookie rotation inside a live session
  keeps the generation. Only the opaque id reaches the terminal; the cookies,
  the encryption key and the passkey credential never do.
- Human-required: a collection that cannot start because re-authentication
  failed, or because the session was refused (401/403) and has never
  re-authenticated, is recorded as a **`failed` run with its own terminal**
  carrying `human_required_reauth` (`manual_agreement_required` while the
  provider's terms wait for the owner), and `waitingForHuman` is reported in
  the summary and the keepalive alarm history (the `/health` and `/collect`
  routes were removed on 2026-11-08, ADR 0069). A recoverable
  session error uses `session_unhealthy` instead, and a login that got no
  signature from Recludat its `login_*` code. The blocked collection
  retries no login; the keepalive's re-authentication keeps its cooldown,
  6 hours, or 1 hour for up to 72 hours while a terms agreement is pending
  ([source note §16](sources/sbi-vc-trade.md#16-resuming-after-a-terms-agreement-2026-11-07);
  G3-10, G3-11).
- No deferral: no importer is called, so a run with more than
  eleven artifacts finishes in place. The retired importer path deferred such
  a run to a backfill route, which no longer exists.
- Staging: **none**. Every sanitized envelope is held in memory until the
  terminal is written; the create-only terminal put in `DATA` is the duplicate
  guard the staging `onlyIf` put used to be.
- **What the manifest's `artifacts` entries describe.** One entry per stored
  dataset: `sha256` and `bytes` are the digest and size of the sanitized
  envelope, and `key` is the content-addressed object
  (`objects/<2 hex>/<sha256>`) the terminal's `storageRef` names for those
  bytes. The Worker takes the entry from `describeArtifact` and replaces its
  run-prefix key, which nothing writes: the staging put (`storeArtifact`) that
  wrote it is called by no Worker path and is kept only for the parity tests.
  Until 2026-11-08 `key` was that run-prefix key
  (`raw/sbi-vc-trade/<date>/<runId>/<dataset>.json`), which shared mode never
  writes; the digest and size were already those of the stored bytes.
  Manifests written before then keep that key (append-only). No reader
  depends on it (the Processor's collector-manifest metadata extractors exist
  only for Sony Bank and MyJCB). `test/worker-manifest.test.ts` runs the
  Durable Object's collection against a synthetic gateway and checks every
  entry against the terminal and the object in a fake `DATA` bucket.
- Parity: `test/shared-collection.test.ts` asserts the `DATA` bytes are the
  staged encoding of the same sanitized body (the encoding the retired
  importer forwarded verbatim after checking `meta.secureKey` was absent), and
  that an envelope still carrying `meta.secureKey` is refused with
  `shared_secure_key_present` rather than planned.
- Duplicate dispatch is still one run: the Durable Object's existing
  single-flight `runCollection` returns the in-flight summary (G3-14).
- Verified with synthetic data only: `test/shared-collection.test.ts` and
  `worker-test/shared-data-bucket.test.ts`, which drives the real Durable
  Object and a real Miniflare R2 `DATA` bucket. The Worker does not read a
  collection-target var, and neither the Miniflare config nor the deployed
  config declares one.

### smbc-direct (`kogane-smbc-direct-backfill-poc`)

Fresh approved runs also acquire the observed AUD foreign ordinary balance
and explicit-empty retained history in the same session. These sanitized JSON
artifacts use `foreign-ordinary-aud/balance.json` and
`foreign-ordinary-aud/history/YYYYMMDD-YYYYMMDD.json`, role
`sanitized_provider_capture`, a `redacted` transformation with no retained HTML
input, and separate `foreign-ordinary-aud-balance` and
`foreign-ordinary-aud-history` units. The history's requested range starts on
the first day three months before the run's JST month and ends on the last
finished JST day. Monthly queries cover that range once. The run's requested
range is the envelope of its units' ranges; unit-scoped requested and coverage
ranges distinguish AUD retention from the longer yen history.

Only the observed empty code/message, exact requested dates, selected account,
AUD current-balance heading and absence of tables prove an empty AUD month.
Unknown or nonempty responses leave the run partial with a closed code;
earlier views remain unchanged. No transaction row or applied rate is invented.
The displayed current FX reference quote and yen equivalent stay metadata of
the single AUD balance. Nonempty history remains unsupported and
[issue 1245](https://github.com/risu729/kogane/issues/1245) stays open.
Legacy stopped runs keep their existing scope across a resume; only a fresh
run adds AUD. AUD captures are retained unchanged across a yen backfill resume.
The final cumulative success includes earlier partial AUD evidence, under the
same immutable-terminal rules below. Standard dataset snapshot membership
selects one latest complete AUD balance container; an explicit-empty history
parse publishes no movements. Migration 0096 opts all four named SMBC datasets
into existing `unit-independent-v1` eligibility. Only balance datasets form
snapshots; histories carry eligibility-only policy rows. When
every closed yen chunk and its balance are present and the only failure
belongs to AUD, the yen unit reports complete and publishes new yen evidence
despite the partial run. A failed or missing yen chunk still blocks that
unit. Conversely, a complete new AUD balance publishes through a yen failure
or unreviewed nonempty AUD history. AUD is captured first, before the yen
balance request. Its balance and history units report their own outcomes:
neither an incomplete history nor a failed balance can declare itself complete.
Existing operator policy overrides are preserved. The AUD balance parser
requires its named dataset, coverage-v1 claim and exact 0.2.0 release
(migration 0112). The AUD balance capture also keeps the foreign account its
detail request selected, as `account` (`accountType=foreign-ordinary`, branch
and account selectors as sent); the parser keeps it as
`extra._kogane.bankAccount`.

The only human-triggered source: a person signs in behind Cloudflare Access,
approves a QR challenge, and the backfill then runs across many Durable Object
alarms, one month chunk at a time. **No cron**, before or after this change.
Terminal source id `smbc-direct` (the Processor maps it to the CORE source
`smbc-bank`).

| Artifact                                                    | Role                 | Bytes                                       |
| ----------------------------------------------------------- | -------------------- | ------------------------------------------- |
| `balance.raw.json.sjis`, `transactions/*.raw.json.sjis`     | `provider_response`  | the provider's own response bytes, verbatim |
| `balance.normalized.json`, `transactions/*.normalized.json` | `collector_derived`  | the collector's normalized counterparts     |
| `manifest.json`                                             | `collector_manifest` | the exact manifest bytes written to staging |

The `account` unit counts the yen responses and their normalized
counterparts; AUD artifacts belong to the separate unit above, and
`manifest.json` names no unit (ADR 0021). Until then it named
the unit without being counted, so a finished backfill would have failed its
seal with `run_inventory_incomplete`; the run-plan registration test found it.

**Bounded exception to one-copy.** This is the only source that still stages a
run before its terminal, and the reason is structural, not convenience: the
chunks are collected across many Durable Object alarms and the Durable Object
keeps only their manifest entries, so the bytes of a finished run exist nowhere
else until the terminal is written. Each chunk is staged in `DATA` under the
run prefix `raw/smbc-direct/<yyyy>/<mm>/<dd>/<runId>/`, the key layout the
retired per-source bucket used, and the run is re-read from there at the end.
The retirement preserved the staged objects at those keys so that existing
Durable Object progress resumes through `DATA`
([legacy-retirement.md](legacy-retirement.md)). What bounds the exception:

- the staging keys are the ones the per-source bucket used (no new keys);
- the terminal is written by `persistRun`, last, after every content-addressed
  object in `DATA` has been put and verified, exactly like the other sources;
- every re-read byte is verified against the manifest (size and digest) before
  it is planned, and a run larger than `MAX_SHARED_RUN_BYTES` is refused.

**Removal path** (not done; U15 retired the per-source bucket but kept this
staging step): write each chunk's bytes content-addressed into `DATA` from the
alarm that collected it (`persistRun` verifies and reuses an object that is
already there), keep only the manifest entries in Durable Object state as
today, and delete `readStagedArtifacts` and the staging round trip. No terminal
format change is needed for that step.

- **Immutable terminals per published segment**
  ([ADR 0044](adr/0044-smbc-resume-publication.md)). The initial stopped session
  keeps the backfill ID. Resumed sessions publish additional partial evidence or
  a full success snapshot in digest-addressed continuation terminals. Partial
  SMBC account units are not parseable, so final success includes their earlier
  chunks; only artifacts from clean successful complete terminals are excluded.
  Previously catalogued normalized bytes must remain unchanged. Each
  continuation attaches its segment manifest plus the exact cumulative staging
  manifest as a non-unit collector artifact. A changed failure with no new
  provider bytes publishes only manifests and reports failed; an exact snapshot
  retry is a no-op.
- The run's bytes are re-read from the staging prefix at that point (the
  bounded exception above) and **verified against the manifest** (size and
  digest) before anything is planned; a byte that changed or vanished stops the
  run with no terminal. A run larger than `MAX_SHARED_RUN_BYTES` (48 MiB) is
  refused for the same reason rather than read into memory.
- Parity: `test/shared-collection.test.ts` stores a Shift_JIS provider body
  through the staging re-read and asserts `DATA` holds the identical bytes
  (the retired importer forwarded this source's provider bytes verbatim after
  a Shift_JIS round-trip check), and that the `manifest.json` object equals the
  bytes `storeManifest` stages.
- `requestedScope`: `date_range` over the envelope of the yen and AUD scopes.
  The yen `account` unit requests `DEFAULT_BACKFILL_FROM` through the last
  finished JST day at approval (inclusive); fresh runs also name the AUD unit
  described above. Legacy runs name only `account`. `ranges` records each
  unit's requested range and a separate `declared_coverage` range per captured
  month (the raw and normalized yen artifacts of a month share it).
- **Closed days and resumable windows** (owner decision, 2026-11-08 13:26 UTC;
  [issue 1178](https://github.com/risu729/kogane/issues/1178)). Fresh runs
  exclude the current JST day entirely. A stopped run retains its stored `from`,
  `to`, run identity, completed chunks and artifacts across later approvals,
  including a changed `DEFAULT_BACKFILL_FROM`; it finishes that frozen window.
  The next fresh backfill advances the end to the last finished JST day at its
  approval. Legacy runs whose stored end was their approval day also resume. An
  alarm defers an unfinished last chunk to the next JST midnight while its end
  day is still open, rather than replacing the run or shrinking its recorded
  range. The session can expire while waiting; recovery still needs a fresh
  approval. Transaction artifacts record their request-start `collectedAt`.
  Publication declares complete coverage only when every artifact's end day had
  already finished at acquisition and the requested end had finished at
  completion. Legacy artifacts without that timestamp use the run start as a
  conservative lower bound. An old saved success that captured an open day keeps
  its bytes and provider outcome but publishes `coverageStatus: partial` with
  `coverage_day_not_finished` on its account unit (the run itself carries no
  code: the terminal contract refuses one on a `success`; registration records
  that unit `failed`), even if publication is retried after midnight; stored
  progress and `/api/status` retain this coverage reason and report
  `waitingForHuman: true`. The UI explains that a fresh QR approval and backfill
  are needed, and that retrying shared publication cannot repair coverage. A new
  run clears this recovery reason. Existing immutable terminals are never
  rewritten. See [ADR 0044](adr/0044-smbc-resume-publication.md).
- Media types lose their `charset` parameter in the terminal
  (`application/json`); the Shift_JIS bytes themselves are stored unchanged.
- `transformations`: one `extracted` step per normalized artifact
  (`smbc-direct-normalizer`) naming its raw parent when that parent is in the
  run.
- `acquisitionSessionRef`: **yes.** The Durable Object keeps `sessionRef` (the
  live generation, rotated on every approved sign-in) and `runSessionRef` (the
  generation that opened the current run, kept across a resume). The terminal
  carries `runSessionRef` for the initial publication and the current
  `sessionRef` for partial continuation segments. The full successful snapshot
  retains `runSessionRef` and its prior-terminal lineage because it spans
  approved sessions. The credential, the encrypted session envelope, the
  challenge state and the page cookies stay in Durable Object state (12 §4).
- Human-required: this source has **no unattended re-authentication at all**,
  and none was added. Any run that does not reach `success` needs a person to
  approve a new challenge before it can continue, so its terminal reports
  `waitingForHuman`, and a run that lost its session carries
  `human_required_approval` (G3-10, G3-11). `/api/status` reports
  `waitingForHuman` while the person still has to act.
- Verified with synthetic data only: `test/shared-collection.test.ts` and
  `worker-test/shared-data-bucket.test.ts` and
  `worker-test/continuation.test.ts`, which stage initial and resumed runs into
  a real Miniflare R2 `DATA` bucket, re-reads it and writes the objects and the
  terminal into the same bucket.
- A bare `bun test` also discovers `worker-test/shared-data-bucket.test.ts`,
  whose `cloudflare:test` import resolves only under Vitest. The test task runs
  `vitest run` and `bun test ./test` separately, and both pass under bun 1.4.0.

### Sony realised results and delivered documents

The scheduled Sony session also captures the provider-stated
current/previous-year annual FX gains and after-tax interest, with the complete
detail CSV retained privately. These are bounded annual valuation observations,
never recomputed gains or additional cash income. Year-scoped snapshot units
preserve older collected years and replace repeated annual revisions. Core
history, realised evidence and foreign-document evidence have separate terminal
runs with one acquisition-session reference; every persisted run ID is returned.

The foreign-deposit document query asks from 2001-12-24, before the account's
first foreign-deposit entry, reads all pages of ten and archives the offered
PDFs by content hash in private DATA. A list whose pages do not add up to the
stated total, or one of more than 100 documents, stops before the first PDF.
Fund document access is unavailable for the observed account, and that is not
treated as an empty list. See [Sony source evidence](sources/sony-bank.md) and
[ADR 0100](adr/0100-sony-realised-gains-documents.md).

### SBI supplementary publication boundaries

SBI financial collection keeps `domestic` and `foreign` as dependent core units.
Retained yen cash, retained foreign cash, income, realised gains and weekly
assets have independent units containing all of their retained inputs and
outputs. A refused supplement keeps the overall run partial while complete
siblings remain eligible. A partial core still blocks its own dependent
datasets. The document mailbox remains a separate terminal. Migration 0100
preserves operator policies and snapshot membership; the exact legacy income/
gains `domestic` partition aliases its successor only during snapshot ranking.
See [ADR 0109](adr/0109-sbi-supplemental-unit-eligibility.md).
