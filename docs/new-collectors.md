# Adding a new collector

This page is the checklist for the open new-source issues under
[#440](https://github.com/risu729/kogane/issues/440)
([#455](https://github.com/risu729/kogane/issues/455)–[#510](https://github.com/risu729/kogane/issues/510)).
Each of those issues names its source, its target data and its own acceptance
criteria; this page holds what every one of them has in common: the order of
work, the files a new source touches and the checks that close it. It describes
the repository as it is today. When a step below no longer matches the code, fix
this page in the same PR.

The owner asked on 2026-12-21 UTC to investigate and implement feasible
new sources alongside repairs to existing collectors. Start with EPOS and
providers whose login or usage notices already arrive in Fumi. See the
[dated feasibility checks](new-collector-feasibility.md) and the
[roadmap](roadmap.md#new-sources).

Where the 2026-11-09 handoff comments on those issues differ from this page, for
example that an agent logs in only with the owner present, or that a hand
download waits for an upload route, this page is right.

## 1. Order of work

Every new-source issue goes through these steps in order. Each step ends in a
pull request or an issue comment, so the next session can start from the
repository and the issue alone.

1. **Route check (no code).** Sign in through the official site or app, which
   needs no approval within the limits in
   [production data](../AGENTS.md#production-data), and answer the questions the
   issue asks before any code. Write the answers as a new dated section of
   `docs/sources/<source>.md` (create the
   file in the [research record outline](sources/README.md#record-outline) when
   it does not exist) and land it in a docs-only PR. Record counts, field
   names, page sizes, retention, export formats and authentication steps only:
   no amounts, names, account, card or member numbers, cookies or tokens.
2. **Route decision by the owner.** Post a comment on the issue that proposes
   one of the routes in [section 2](#2-routes), with the reason and what is
   left uncollected. Write no collector code until the owner answers. Record
   the answer with its UTC time in the source's `docs/sources/<source>.md`
   section, and in an ADR when it changes a shared contract.
3. **Parsers first.** Land the parsers with synthetic fixtures before the
   collector ([section 3.2](#32-parsers)). A parser PR can merge on its own; it
   changes nothing in production until a terminal names its dataset.
4. **Collector and wiring.** Land the collector and the wiring files in
   [section 3](#3-files-a-new-source-touches) in one PR, except those marked
   _release PR_, with the schedule seeded disabled. Its
   `infra/deploy-order.json` entry stays `deploy: false`, with no deploy steps
   and no Processor binding, until
   [infra's procedure](ci-cd.md#required-github-and-cloudflare-settings) has
   created the Worker and given the deploy token Editor on it; a second PR,
   the _release PR_, then adds those three.
5. **Production check.** A username and password come from Recludat, not from a
   Worker secret ([ADR 0160](adr/0160-collector-logins-from-recludat.md); copy
   [Yodobashi](../services/collector-yodobashi/README.md#runtime-profile)), once
   Recludat lists the new Worker's ID and the vault item carries it in one text
   field named `kogane`. The owner sets any other secret after the
   first deploy (the pinned CLI refuses a new Worker whose required secrets were
   never set, so that deploy declares none and the Worker reports a missing
   secret itself; a later PR declares them; a secret saved in the dashboard
   [stops the next release](ci-cd.md#a-worker-last-edited-in-the-dashboard)),
   one collection is requested (every connection dispatches,
   [section 3.3](#33-collection-schedule-and-dispatch)), and the result is read
   back over MCP ([section 4](#4-done-when-common-to-every-new-source)). Then
   the schedule is enabled and the issue is closed with a comment that links the
   PRs and states what the read showed (counts and closed codes only).

Stop and ask the owner, instead of going on, when: the only working route
needs a write operation (charge, transfer, exchange, booking, setting change)
or bypasses an authentication or protection mechanism; login needs a device or
code the owner has to supply on every run; the provider's terms forbid
automated access; or the product turns out not to be held.

## 2. Routes

The research files rate each source from A (a documented API) to E (manual
capture is the safe default) ([source research levels](source-research.md)).
Kogane runs these kinds of route today:

| Route                                                        | What exists today                                                                                                                                                           | Examples                                                               |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Worker `fetch` (HTTP replay of the web or app protocol)      | Supported                                                                                                                                                                   | `collector-vpass`, `collector-sony-bank`, `collector-vpoint`           |
| Browser Run binding for login only, then `fetch`             | Supported                                                                                                                                                                   | `collector-myjcb`, `collector-mobile-suica`                            |
| Browser Run binding for the whole collection | Supported | `collector-jal-mileage-bank`, `collector-recruit`, `collector-wester-points` |
| Container Chrome for the whole collection                    | Supported; needs a Docker daemon for local checks ([ADR 0043](adr/0043-cf-container-deployment.md))                                                                         | `collector-globalpass`, `collector-sbi-shinsei`, `collector-st-george` |
| A file the owner downloads by hand (CSV, PDF) or a local run | **Not supported.** No route writes a file from the owner's PC to the shared `DATA` bucket; `kogane.ops.import.request` only registers a run whose terminal is already there | —                                                                      |

A source whose only workable route is the last row stops at step 2. The owner
put whatever needs a file downloaded by hand on hold for now (2026-12-24 14:47
UTC), so build no upload route, shared or inside a single source's PR, until the
owner reopens it. A local run still has no way to write to the shared bucket.
Classify every new collector in
[collector runtime profiles](collector-runtime-profiles.md#required-information-for-a-new-collector)
and give its README the `Runtime profile` section that page asks for.

### Browser Run or a Container

A collector uses no browser when ordinary Worker `fetch` can sign in and read,
and a browser for the sign-in alone when the pages after it answer `fetch`.

When it needs a browser, it uses Browser Run if that is good enough, and a
Container with Chrome only if it is not (owner, 2026-12-26 12:10 UTC:
`browser runでいいならそれで、ダメならって基準を書いておいて`, "If Browser Run
is good enough, use that; write down the criteria for when it is not."). Browser
Run has
no image to build and update, no relay and no container application to release.
It is not good enough when one of these was seen and written down in
`docs/sources/<source>.md`:

| What Browser Run did | Enough to decide | Seen at |
| --- | --- | --- |
| The sign-in page, or a script the sign-in needs, never became ready | Two runs that sent no login | [SBI Shinsei Bank](../services/collector-sbi-shinsei/README.md#現在の重要な制限) |
| The page's bot check gave no result, so the form could not be sent | Two runs that sent no login | [GLOBAL PASS](../services/collector-globalpass/README.md#2026-08-28-browser-run-verification) |
| The provider refused or did not answer a sign-in that works in the owner's own Chrome | One sign-in. Do not send another | [Smart EX](sources/smart-ex.md#first-sign-in-from-browser-run-2026-12-25-utc), probably [EPOS](sources/epos.md#route-check-2026-12-24-utc-browser-run-login-gets-no-answer) |
| The provider asks for a further check at every sign-in, also from a browser that kept the cookies of one that passed it | The end of the trial agreed with the owner | None yet; [Sumishin SBI Net Bank](sources/sumishin-sbi-bank.md#further-check-after-the-passkey) is being tried |

Rule out a fault of our own in runs that send no login, before the first
sign-in: a changed form, a deadline that is too short, the browser's time zone.
(In GLOBAL PASS's Container image the bot check passed only once the browser
said `Asia/Tokyo`
([record](../services/collector-globalpass/docs/browser-run-investigation-2026-08-28.md));
Browser Run was tried there only before that was known.) After a refused or
unanswered sign-in, compare only what is already recorded.

What a Container adds is a Chrome of our own and a way out through the home
connection (TAMIA), whose address does not change with each session. Browser Run
always
[says that it is a bot](https://developers.cloudflare.com/browser-run/faq/) and
cannot use that way out. SBI Shinsei Bank and GLOBAL PASS both failed from a
Container without TAMIA, so a new one uses it from the start. That a Container
works at one provider proves nothing for the next.

Propose Browser Run in step 2 of the [order of work](#1-order-of-work). When its
first runs fail as in the table, go back to step 2 and propose a Container on
the issue. The proposal asks the owner for both:

- the Container, because a hosted experiment needs
  [approval](../AGENTS.md#production-data);
- the sign-in it would send, when the provider refused or did not answer one
  before. A source on hold, or whose record says that no further login is sent,
  stays that way until the owner decides otherwise.

A Container is no way to get past a CAPTCHA or to hide that the browser is
automated. A provider that ignores a browser because of its name, as
[Yodobashi](sources/yodobashi.md#browser-run-visits-2026-12-25-utc) seems to,
does so on purpose, and using another name is the owner's decision. Take the
structure of a new Container from GLOBAL PASS (a
[Durable Object-managed container](adr/0043-cf-container-deployment.md#amendment-2026-12-24-move-each-collector-to-a-durable-object-managed-application)
with the internal relay), but not its launch settings that hide the automation,
unless the owner allows them for that source.

Collectors that already run are not moved for this rule. St.George started in a
Container, with no trial of Browser Run on record, and stays there (owner, same
message: `st. georgeは作り直さなくていいよ`, "St.George need not be rebuilt").

### Signing in

A login form in Browser Run needs `guardSingleSubmit`
(`packages/collection/src/single-submit.ts`) before the login page is opened.
Without it, an answer that calls `location.reload()` makes Chromium send the
login again, many times in one run, and the provider can lock the account. A
page that posts more than once to sign in needs a guard of its own that counts
them, as
[My Digital Connect](../services/collector-mufg-card/README.md#runtime-profile)
has.

A sign-in that works with a passkey gets no second way in: when the passkey
fails, the run fails. A further check that the provider asks for, such as a code
by SMS or mail, is handled (owner, 2026-12-26 09:06 UTC, for every collector
that moves to Recludat too).

## 3. Files a new source touches

The PRESTIA bank collector (`services/collector-prestia-bank`,
[ADR 0042](adr/0042-prestia-bank-worker.md)) is the smallest complete example of
a balance source; its README is short. Its alarm job is seeded disabled, but
operations requests may dispatch it, and its first production collection was
such a request
([operations API](ops-api.md#enabling-collector-execution-adr-0048)). V Point
(`services/collector-vpoint`) is the example of a reward source. Search the
repository for `prestia-bank` and `prestia` (its CORE id), or `vpoint` and
`v-point`, and add the new source next to each hit. The guard tests named below
fail until a step is done.

### 3.1 Identity of the source

- **CORE source id.** More than half of the new-source issues name a source
  that already has a row in `sources`
  ([`0002_registry.sql`](../packages/storage-d1/migrations/core/0002_registry.sql)):
  `airwallet`, `amazon`, `ana`, `au-pay`, `bank-of-kyoto`, `epos`, `j-coin-pay`,
  `jal`, `jp-bank-card`, `mercari-family`, `minna-bank`, `mufg-bank`,
  `mufg-card`, `opal`, `paypay`, `rakuten`, `smart-ex`, `sumishin-sbi-bank`,
  `wester`, `westpac`, `wise`, `yucho-bank`. Use that id. A source without a row
  gets one in a new additive migration (next free number in
  `packages/storage-d1/migrations/core/`, in
  [merge order](../AGENTS.md#toolchain); then `mise run ledger:schema` and the
  migration pin in `services/processor/test/lanes.test.ts`). Several issues
  share one CORE id (for example Mercari, Merpay, Mercoin and Mercard under
  `mercari-family`); each still gets its own collector id below when its login
  or protocol differs.
- **Collector id.** The id the collector writes in its terminal and under
  `runs/<collector id>/`. Map it to the CORE id in `COLLECTOR_SOURCE_IDS`
  (`packages/application/src/collection/descriptors.ts`) and declare the route
  `{ source: <CORE id>, producer: "collector-<collector id>" }` in
  `config/ingest-clients.json`; regenerate `infra/bootstrap/ingest-clients.sql`
  with `mise run bootstrap:ingest-clients`. Guards:
  `scripts/config-bootstrap.test.ts`, `tests/collector-producers.test.ts`
  (add the collector's `src/storage.ts` import and its source and producer
  there).
- **Workspace and Worker.** `services/collector-<collector id>/`, Worker
  `kogane-<collector id>-collector`, copying the PRESTIA bank layout:
  `package.json`, `mise.toml` (tasks `types`, `typecheck`, `test`, `ci`,
  `cf-build`, `cf-typecheck`, `dry-run`, `bundle`), `wrangler.jsonc` (the `DATA`
  R2 binding to `kogane-raw-evidence`, `SCHEDULE_DB`, required secret **names**
  only and only once they are set, an empty `crons` list, and no `scheduled()`
  handler in `src/worker.ts`),
  `cloudflare.config.ts`, `wrangler.config.ts`, `tsconfig*.json`,
  `vitest.config.ts`, `src/`, `test/` (bun), `worker-test/` (vitest), and a
  README (PRESTIA bank has none; follow V Point's). Run `bun install` so the
  root `bun.lock` lists the workspace, then `mise run ledger:deps`.

### 3.2 Parsers

- One parser per dataset in `packages/parsers/src/parsers/<collector id>-*.ts`,
  registered in `packages/parsers/src/parsers/registry.ts`; run
  `mise run //packages/parsers:digests` to update
  `packages/parsers/src/parsers/digests.ts`.
- Synthetic fixtures that mirror the observed shape (never real values) and
  tests in `packages/parsers/test/`; add the source to the coverage contract
  (`packages/parsers/test/coverage-contract-cases.ts`, a new
  `tests/fixtures/observation-pipeline/coverage-contract/<source>-expected.json`
  named in `packages/parsers/test/coverage-contract.test.ts`). Every file added
  under `tests/fixtures/observation-pipeline/` gets its line in
  `tests/fixtures/MANIFEST.sha256` (guard: `tests/fixture-manifest.test.ts`).
- Map each stored artifact to its dataset in `ARTIFACT_DATASETS`
  (`descriptors.ts`, [ADR 0022](adr/0022-registration-artifact-datasets.md)).
  Guard: `scripts/artifact-datasets.test.ts` (add the collector's artifacts to
  its samples). When the parser lands before any collector writes the
  source, record its parser name and CORE source id in `NOT_SHARED_R2` in
  that test. The wiring PR removes those pairs and adds the real samples.
  The guard rejects any listed source as soon as its collector registers.
  State in the PR whether `REGISTRATION_CONTRACT_VERSION`
  changes; the comment above it says when it must.
- A snapshot dataset needs its row in `dataset_snapshot_policies` (a
  migration, as PRESTIA's `0066_prestia_bank_snapshot_schedule.sql` does) and
  its pair in `SNAPSHOT_DATASETS` (`packages/parsers/src/snapshot-query.ts`).
  Leave `required_parser_version` NULL unless
  [older results must not be shown](parser-coverage.md#when-a-release-pins-its-parser-version).
- A parser that emits transaction or position rows needs its entry in the
  transaction-family registry (`packages/domain/src/event-families.ts`,
  [ADR 0053](adr/0053-transaction-family-registry.md); guard:
  `packages/parsers/test/event-families.test.ts`).
- List the source in `PROVIDER_DATA_TYPE_CATALOGUE`
  (`packages/application/src/collection/provider-data-types.ts`,
  [ADR 0087](adr/0087-provider-data-type-catalogue.md); guard:
  `packages/application/test/provider-data-types.test.ts`) with one entry per
  data type the provider offers, `collected`, `partial` or `not_collected`,
  naming the issue for anything not fully collected. While a parser has
  no collector, give its name and reason in the test's `NOT_A_DATA_TYPE`
  instead. Remove that exception in the same PR that registers the collector.
- Balance metrics: add the source's metrics where PRESTIA's are
  (`packages/domain/src/metrics.ts`,
  `packages/observation-shared/src/balance-semantics.ts`), list it in
  `DIRECT_SOURCES` (or `AGGREGATOR_SOURCES`) in
  `packages/read-model/src/authority.ts`, and add its label and account
  reference rules in `packages/identity/src/other.ts`. A metric stays
  `non-additive` until evidence and the owner say otherwise.
- Reward sources (points, miles, prepaid value): a `reward_programs` row in a
  migration (as `0080_jpoint_program.sql` does for J-POINT), `expiry_rules`
  when the terms are recorded, and the promotion mapping in
  `services/processor/src/reward-claims-job.ts`
  ([rewards](rewards.md#6-tables-and-their-properties)). An expiry rule is
  `verified` only when `docs/sources/<source>.md` quotes the provider's terms;
  otherwise it is `needs-rule-verification` with family `unsupported`.
- An end-to-end Processor test from terminal to observations, as
  `services/processor/test/prestia-bank-pipeline.test.ts` is for PRESTIA.

### 3.3 Collection, schedule and dispatch

- The collector writes its run through `packages/collection`
  ([collection contract](collection-contract.md)): content-addressed objects,
  then `runs/<collector id>/<runId>/terminal.json` last. A failed or partial
  run says so with a closed `safeErrorCode`; logs carry counts and closed codes
  only, except the `collector-trace` lines below.
- It traces its provider work with `createTrace`
  ([ADR 0135](adr/0135-collector-trace-logs.md)): its transport wrapped with
  `trace.fetch`, each logical step and wait in `trace.op`, every credential
  and code it holds registered with `trace.secret`, and `createDiagnostics`
  given `onStage: trace.setStage`.
- It checks, on every scheduled run, whether the owner has started to hold or
  use each thing the source offers and the collector does not store, and adds
  `usageCheckReport(check, result)` to its terminal's `reports[]`
  ([usage checks](collection.md#usage-checks-adr-0152),
  [ADR 0152](adr/0152-usage-checks.md)). Read a page the run already opens, or
  one more cheap one; answer `unused` only from an explicit empty state, and
  `unreadable` when unsure. Do not fail the run for it. When each run sees only
  one card or connection, pass its opaque key as `scope`, never a name, number
  or amount. In the same PR name the check in `USAGE_CHECKS`; for what it does
  not watch, give the reason in `WITHOUT_USAGE_CHECK`
  (`packages/application/src/collection/usage-checks.ts`; guard:
  `packages/application/test/usage-checks.test.ts`). Remove a check in the PR
  that starts collecting its data.
- It serves `runOperation` for its own workspace (guard:
  `tests/collector-operation-rpc.test.ts`; add the collector's import and
  terminal source there). Add its connection to
  `packages/collection/src/operation-rpc.ts`.
- _Release PR_: the Processor's service
  binding `SCHEDULE_<NAME>` with entrypoint `ScheduledCollection` in
  `services/processor/wrangler.jsonc` and
  `services/processor/cloudflare.config.ts` (guard:
  `scripts/service-binding-chain.test.ts` counts the bindings).
- The schedule: an entry in `config/alarm-jobs.json` (`enabled: false`) and a
  disabled `collection_schedules` row in a migration. Guard:
  `scripts/alarm-config.test.ts`, which pins the job counts, applies the
  migrations that seed schedules or references, and requires a
  `provider_maintenance_references` row for every scheduled source, so extend it
  to apply the new migration.
- One run signs in to one account
  ([ADR 0165](adr/0165-one-account-per-run.md); owner, 2026-12-26 21:05 UTC). A
  source with several logins gets one job for each in `config/alarm-jobs.json`,
  with its own time and `cron`, and a collection request names the job. The run
  finds its login by a value that is safe in a public repository, never by the
  vault's order. A login that no job reads fails visibly. A login that shows
  several cards stays one job.
- Maintenance windows: record what the route check found about maintenance in
  `docs/sources/<source>.md`, and add the source's
  `provider_maintenance_references` row in the migration that seeds its
  schedule: status, the official notice page and when it was read. Use
  `not-found` with the official news or help page when no regular window is
  published; it means unknown, not "never". A window becomes a rule only through
  a maintenance edit (the schedule settings or
  `kogane.schedules.maintenance.update`,
  [schedules](schedules.md#agent-maintenance-tools)), which accepts a reference
  only on the registered row's host, so a source without a row cannot take any
  window. `config/maintenance-research.json` is only the 2026-10-04 snapshot
  that migration `0065` seeded.
- Request dispatch: the Processor dispatches a requested collection to every
  connection that has a `SCHEDULE_<WORKSPACE>` service binding; there is no
  per-connection list (owner, 2026-12-11). Once the collector is deployed and
  its secrets are set, follow its first request as
  [ops API: enabling collector execution](ops-api.md#enabling-collector-execution-adr-0048)
  describes.

### 3.4 Build, deploy and ledgers

- `infra/workers-ci.json`, `infra/deploy-order.json` (the Worker's entry with
  `deploy: false` and no bundle fields) and
  `mise-tasks/_lib/coverage-suites.json`.
- _Release PR_: `deploy: true` in that entry with its `bundleTask`
  (`//services/<workspace>:bundle`), `bundleDir`, `deployBackend` and
  `productionStrategy`, the Processor's `after` list, and the deploy steps in
  `.github/workflows/_deploy-workers.yml`. Guards that list the Workers:
  `mise-tasks/_lib/deploy-order.test.ts`, `mise-tasks/_lib/cf-deploy.test.ts`.
- Add the workspace to `DISPOSITIONS` in `scripts/resource-ledger.ts`, then
  regenerate `infra/resources.json` and `infra/resources.md` with
  `mise run ledger:resources`.
- Docs in the same PR: the collector's section in [collection](collection.md),
  [collector runtime profiles](collector-runtime-profiles.md),
  [current status](current-status.md), the collector list in the
  [README](../README.md), and the source's `docs/sources/<source>.md`.

### 3.5 What needs the owner

Per action ([production data](../AGENTS.md#production-data)): a hosted
Container experiment; reading or changing a secret, so the owner sets the
Worker's secrets (`wrangler secret put`); creating the Worker and giving the
deploy token Editor on it, before the PR that adds it to the release. A
collector run, and the login it makes, needs no approval, and neither does a
sign-in that only looks at the pages.

Merging the collector PR needs no owner approval
([merging](../AGENTS.md#merging)), although it adds a Worker to
`infra/resources.json` and new secret names. The release PR needs none either,
once the Worker exists and the token covers it. The owner sets the new secrets
in the production check ([step 5](#1-order-of-work)); the merge waits for them
only if the deploy refuses the Worker without them.

Every release applies `infra/bootstrap/ingest-clients.sql` to production
([processor: resources](processor.md#10-resources-to-create-before-the-flag-is-turned-on));
until one has, the source's runs do not register. Never ask the owner for a
password, code or HAR capture.

## 4. Done when, common to every new source

These hold in addition to the issue's own criteria.

- [ ] `docs/sources/<source>.md` has a dated section with the route-check
      answers, and the owner's route decision with its UTC time.
- [ ] `mise run //services/collector-<collector id>:ci`,
      `mise run //packages/parsers:ci`, `mise run ci:root` and the CI of every
      other workspace touched pass locally; CI is green on the PR.
- [ ] Every target-data row of the issue is covered by an entry of
      `PROVIDER_DATA_TYPE_CATALOGUE` (`collected`, `partial` or
      `not_collected`), with this issue's number for anything not collected.
- [ ] One production collection, requested with
      `kogane.ops.collection.request` after reading the source's history as
      [ops API](ops-api.md#requesting-a-collection-as-an-agent) asks, reaches
      `execution.state` `published` with every stage `completed`
      (`kogane.ops.operation.get`).
- [ ] `kogane.collection-quality.read` with the source and `view: accounts`
      lists the source's accounts with a freshness state, and the summary
      (no `source`) lists the issue's data types for the source.
- [ ] Balances read back through `kogane.balances.read` or
      `kogane.reported-state.read`; reward balances and expiry through
      `kogane.rewards.read`. A value the provider does not show is a reason,
      never zero.
- [ ] Nothing is counted twice with another source that shows the same money
      (the issue names the overlaps).
- [ ] No amount, name, account, card or member number, cookie or token is in
      the repository, an issue, a PR or a log.
- [ ] A run signs in to one login, and each login of the source has its own job.
- [ ] The login is recorded with `recordProviderLogin` before it is submitted.
      When the provider mailed a login notice for the requested collection (look
      in Fumi), `services/processor/src/login-notice.ts` matches it
      ([ADR 0140](adr/0140-login-notice-correlation.md)), so that Fumi does not
      report Kogane's own logins.
- [ ] The schedule is enabled only after the check above, and the issue is
      closed with a comment linking the PRs and the read results.
