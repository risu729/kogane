# SBI VC Trade collector Worker PoC

A temporary PoC that logs into VCTRADE from a Cloudflare Worker with a passkey
signature from Recludat, refreshes the session on a rolling basis and
saves read-only data to R2. It uses no external Bun process, Container or
Chrome.

## Runtime profile

- **Browser: none.** No Cloudflare Browser Run, Container Chrome/Chromium or
  external browser session is used; `wrangler.jsonc` declares no browser or
  container binding.
- Recludat signs the passkey login (`src/passkey.ts`), and Worker `fetch` runs
  the keepalive and the fixed read allowlist (`src/worker.ts`,
  `src/collector.ts`). There is no browser-to-`fetch` handoff.
- Egress: every request to the site goes through the shared `TAMIA` tunnel
  (VPC network binding, `#site` in `src/worker.ts`), because the site refuses
  the Worker's own egress since 2026-12-29
  ([source note §19](../../docs/sources/sbi-vc-trade.md#19-intermittent-keepalive-refusals-and-recovery-2026-11-11)).
- State: one SQLite Durable Object, `SbiVcSessionState` (binding
  `SESSION_STATE`, name `singleton`), holds the encrypted session and its
  health record and serializes keepalive, login and collection
  (`src/worker.ts`).
- Execution: entrypoint `src/schedule-entrypoint.ts`, whose
  `ScheduledCollection.runScheduled` accepts only the `sbi-vc-keepalive`
  (`*/15 * * * *`) and `sbi-vc-trade` (`5 21 * * *`) alarm jobs' crons
  ([`config/alarm-jobs.json`](../../config/alarm-jobs.json)); `runOperation`
  runs an accepted collection or session-refresh request. Keepalive, login and
  collection each hold the `sbi-vc-trade` execution lease
  (`withCollectionLease` in `src/worker.ts`, D1 `SCHEDULE_DB`), whose forced
  stop aborts the Durable Object. Collection writes shared DATA
  (`kogane-raw-evidence`) with the terminal last (`src/shared-collection.ts`).
  There is no Cron Trigger.
- Retries: a login is attempted only on HTTP 401/403, a gateway refusal, a
  missing seed or, while a terms agreement is pending, a redirect, at most
  every 6 hours, or every hour for 72 hours while a terms
  agreement is pending (`src/session-policy.ts`); a requested session refresh
  may skip that spacing once per hour (`FORCED_REAUTH_SPACING_MS`,
  `src/worker.ts`).
- Budgets: `wrangler.jsonc` sets no `limits`; the CPU and subrequest budgets in
  effect are not recorded in the repository.
- Failure codes: stored records (manifest failures and units, the health
  record) and log lines carry only closed codes. `classifyError`
  (`src/error-code.ts`) keeps a thrown message only when it is one of this
  collector's own codes or a bounded `collector_http_<status>` /
  `passkey_http_<status>`; anything else, code-shaped or not, is reduced to
  `json_parse_failed`, a `crypto_*` code, `type_error` or `unexpected_error`
  ([collection.md](../../docs/collection.md#sbi-vc-trade-kogane-sbi-vc-session-poc)).

<a id="secretと永続化"></a>

## Secrets and persistence

- `SESSION_SEED`: JSON containing 8 observed session cookies and `secureKey`,
  supplied only through `wrangler secret put`.
- `SESSION_ENCRYPTION_KEY`: a base64-encoded random 32-byte key; AES-256-GCM
  encrypts the mutable session stored in the Durable Object.
- The Durable Object stores only the encrypted session, status, cookie-update
  count and last-success time.
- `__cf_bm` is not stored. Financial responses go to the shared DATA bucket
  (`kogane-raw-evidence`), with `meta.secureKey` removed before storage.

[Recludat](../../docs/adr/0160-collector-logins-from-recludat.md) signs the
challenge of `initiateLoginWithPasskey` with the passkey that it finds by the
address `https://simple.sbivc.co.jp/login`, and `loginWithPasskey` then gives 8
fresh cookies and `secureKey`. The Worker holds no private key.
[Recludat's entrypoint](https://github.com/risu729/recludat/blob/main/docs/design.md#logins-for-kogane)
has to list the ID of this Worker, and the vault item has to release
`<Worker ID>+passkey` in its text field `kogane`. A signature is asked for once
per login. Without one, no login is sent. The health record then keeps the
`login_*` code in `lastSignatureFailure`, which is also the failure code of the
run, and leaves the login cooldown as it was; an unforced login tries again
after an hour.

Normally only the 15-minute keepalive runs. Reauthentication
occurs only for HTTP 401/403, gateway refusal or a missing seed, with a 6-hour
cooldown. Required terms agreement stops execution without sending
`setAgreement`.

<a id="収集"></a>

## Collection

The Worker has no Cron Trigger (`triggers.crons` is empty in `wrangler.jsonc`).
The Processor's `ScheduleAlarm` calls `ScheduledCollection.runScheduled`
(`src/schedule-entrypoint.ts`) for two jobs in
[`config/alarm-jobs.json`](../../config/alarm-jobs.json), passing each job's
cron shape:

- `sbi-vc-keepalive` (`*/15 * * * *`, every 15 minutes): sends only
  `informationTitle` to maintain the session.
- `sbi-vc-trade` (`5 21 * * *`, daily at 06:05 JST): captures the fixed read
  allowlist.
- Manual operations go through the operations API, which reaches this Worker
  only over the private `ScheduledCollection.runOperation` binding: a
  `collection` request (source `sbi-vc-trade`) runs the daily collection, and a
  `session-refresh` request runs the keepalive and, when it fails, a passkey
  login without the 6-hour cooldown. The former bearer routes `/run`, `/reauth`,
  `/collect`, `/health` and their `ADMIN_TOKEN` were removed on 2026-11-08
  ([ADR 0069 amendment](../../docs/adr/0069-collector-admin-retirement.md#retirement-of-the-last-two-admin-routes-2026-11-08));
  session health is in the keepalive alarm history (`kogane_schedules_read`) and
  the Worker logs (`sbi_vc_keepalive`, `sbi_vc_reauth`, `sbi_vc_refused`). The
  only public route is `GET /healthz` (CD liveness: status and schema version,
  no session or provider call); every other path is 404 (`src/worker.ts`).
- Destination: content-addressed objects in shared DATA
  (`objects/<2 hex>/<sha256>`), with the terminal manifest
  (`runs/sbi-vc-trade/<run-id>/terminal.json`) written last.
- Contents: balances, account details, position summary, recent executions page
  0, every historical execution page, every historical JPY deposit/withdrawal
  page, both unfiltered cash-flow views, monthly PDF/P&L ZIP documents, report
  indices, CSV checks, and manifest.
- Existing pages use size 30. The unfiltered cash-flow views use size 20, empty
  currency/type arrays and empty date bounds, as observed in the trader UI on
  2026-11-10. Each view walks at most 100 pages and checks page numbers, sizes,
  cardinality and stable totals. No generic sender can select write events.
- `cashflows-all-recent-page-NNNN` and `cashflows-all-historical-page-NNNN`
  retain raw sanitized evidence only. No parser accepts them, so the overlapping
  JPY remittances are published only by the existing filtered dataset. Crypto
  transfers and staking/lending rewards remain uncollected as typed observations
  until their response semantics are observed. See the
  [observation and remaining limits](../../docs/sources/sbi-vc-trade.md#17-unfiltered-cash-flow-observation-2026-11-10).
- Classic captures stay in their original `account` unit. The additional lists
  belong to `full-cashflows`; failure there keeps that unit and the run partial
  while a completed classic unit remains eligible for its existing publishers.
  Classic failures still block the original account unit. The exact dataset
  eligibility policies do not enable publication of the raw lists.
- Leverage opening/closing × latest/past-history page-one responses are retained
  in four separate `executions-leverage-*` units. Filters were observed only on
  trader Socket.IO; even a strict numeric empty HTTP envelope remains partial
  `leverage_execution_transport_unverified`, without complete-empty coverage.
  Populated pages remain partial `leverage_execution_rows_unobserved` and do
  not initiate further pagination. No parser publishes these evidence datasets.
  Session/transport failures stop later leverage reads, including refusals from
  earlier stages; local shape refusals preserve sibling independence. Existing
  spot account and valid document units keep their own completion. The source
  execution capability remains partial. See the
  [observed filters and remaining limits](../../docs/sources/sbi-vc-trade.md#20-trader-leverage-execution-filters-2026-11-11).
- The simple-mode report events are `tradeReportList`, `monthlyTradeReport`,
  `yearlyPlReport` and `plCalcData`. The collector walks MONTH and
  TRADE_DATA indices for 2018 through the capture's Tokyo calendar year, and
  captures the unbounded YEAR index once. An empty annual index is explicit
  complete-empty evidence. Each listed annual report is downloaded as its own
  unit `annual-report-YYYYMMDD`; the request comes from the provider's public
  bundle, and no file has been offered yet. It runs after the other files. A
  refused answer stops the leverage reads, like any refused document.
- A scheduled run downloads the monthly and P&L documents of the current and
  the previous basis month, and every listed annual report. The 1st and 15th in
  Tokyo and every requested run download all of them
  ([ADR 0158](../../docs/adr/0158-recent-months-daily.md)).
- PDF/ZIP replies use JSON Buffer envelopes despite their MIME headers. Decode
  and validate native bytes before private content-addressed storage; keys carry
  the complete eight-digit report identity and SHA-256. Monthly PDF retrieval
  marks the provider's report as read as an intrinsic download side effect.
- Every document has its own unit. A failed index, download or separate CSV
  comparison keeps other successful documents and the classic account eligible.
  CORE 0097 admits the two canonical document datasets from a partial run. Their
  metadata is evidence only; the monthly report's month-end yen values are
  published as valuations. CSVs are checked against the existing API captures.
  The
  [cash-flow comparison](../../docs/sources/sbi-vc-trade.md#monthly-cash-flow-comparison-2026-12-21)
  counts every occurrence of a timestamp and currency pair. A mismatch fails
  only the check. Missing API views never mean zero rows. Annual files are
  originals without a parser. Daily reports are not collected, and of the
  monthly report only the month-end values are read; see the protocol evidence
  of
  [2026-11-10](../../docs/sources/sbi-vc-trade.md#18-simple-mode-documents-and-spot-execution-correspondence-2026-11-10)
  and
  [2026-12-24](../../docs/sources/sbi-vc-trade.md#2026-12-24-reports-lending-and-wrap-in-the-simple-mode).
- The trader mode shows balance quantities over Socket.IO and daily reports as
  browser PDFs. The collector uses neither: the simple-mode gateway returns the
  daily file damaged, and the monthly report lists the month's trades. See the
  [balance-history boundary](../../docs/sources/sbi-vc-trade.md#21-trader-balance-history-quantities-2026-11-11)
  and
  [daily-report observation](../../docs/sources/sbi-vc-trade.md#22-trader-daily-report-list-and-browser-pdf-navigation-2026-11-11).
- Every run answers whether the owner started to use coin lending, wrap,
  staking, leverage or any new type of cash flow (`src/usage-checks.ts`). The
  lending and wrap pages are read last; what they answer changes nothing else
  about the run
  ([what each check reads](../../docs/sources/sbi-vc-trade.md#2026-12-24-reports-lending-and-wrap-in-the-simple-mode)).
- After each response, the rotated session is encrypted and saved immediately.
  Artifacts with `meta.secureKey` removed remain in memory until the terminal is
  written; no staging R2 objects are written.
- `packages/collection` writes objects and the final terminal with
  `etagDoesNotMatch: "*"` and R2-native SHA-256. The terminal follows every
  object, so a run without a terminal is not considered completely stored.
- The central importer, its Service Binding and `POST /backfill-raw-evidence`
  were retired on 2026-09-13
  ([legacy-retirement.md](../../docs/legacy-retirement.md)). Even runs with 12
  or more data artifacts write through the terminal immediately, without
  deferral. The Processor registers DATA terminals in-process
  ([processor.md](../../docs/processor.md)).

<a id="検証"></a>

## Verification

```sh
mise run install                                  # from the repository root
mise run //services/collector-sbi-vc-trade:test
mise run //services/collector-sbi-vc-trade:ci
mise run //services/collector-sbi-vc-trade:dry-run
```

Deploy the Processor before the collector
([rollout.md](../../docs/rollout.md#4-deployment-order)). Objects in the old
private R2 bucket were copied to central DATA, verified and deleted; no outbox
remains to resend ([legacy-retirement.md](../../docs/legacy-retirement.md)).

<a id="一時cloudflare-resourceとcleanup"></a>

## Temporary Cloudflare resources and cleanup

- Worker: `kogane-sbi-vc-session-poc`
- Durable Object class: `SbiVcSessionState`
- R2 binding: `DATA` → `kogane-raw-evidence` (shared by all collectors; no
  dedicated bucket for this Worker)
- Schedule: Processor alarm jobs `sbi-vc-keepalive` (`*/15 * * * *`) and
  `sbi-vc-trade` (`5 21 * * *`); no Cron Trigger
- D1 binding: `SCHEDULE_DB` → `kogane-raw-evidence` (the execution lease, and
  the `provider_logins` row written before each passkey login,
  [ADR 0140](../../docs/adr/0140-login-notice-correlation.md))
- Worker Secrets: `SESSION_SEED`, `SESSION_ENCRYPTION_KEY`

After verification, remove the resources together with:

```sh
npx wrangler delete --name kogane-sbi-vc-session-poc
```

This does not delete data in shared DATA. The old dedicated source bucket
`kogane-sbi-vc-trade-poc` was deleted on 2026-09-13
([legacy-retirement.md](../../docs/legacy-retirement.md)).
