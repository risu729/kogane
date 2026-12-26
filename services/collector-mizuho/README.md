# Mizuho direct collector

This collector reads ordinary JPY deposit balances and the first displayed
transaction page directly from Mizuho Direct, and keeps that page's statement
CSV and PDF unchanged. It authenticates with the customer
number and login password that it reads from Recludat on each daily run.
It uses the shared
DATA bucket, terminal-last persistence, registered Mizuho parsers, and the
existing balance/transaction projections. No statement upload is involved.

The Worker has no Cron Trigger (`triggers.crons` is empty in `wrangler.jsonc`).
The Processor's `ScheduleAlarm` calls `ScheduledCollection.runScheduled`
(`src/schedule-entrypoint.ts`) for the `mizuho-bank` job in
[`config/alarm-jobs.json`](../../config/alarm-jobs.json): daily at 06:25 JST
(`25 21 * * *` UTC), staggered after the other daily bank collectors. Each
invocation signs in once, collects and persists sanitized evidence, and discards
its session. Additional authentication or an unrecognized login page stops the
run; the Worker neither answers challenges nor retries password submissions. The
alarm records the occurrence's outcome and does not retry it
(`services/processor/src/schedule-alarm.ts`). `infra/deploy-order.json` includes
the Worker in the normal production release, with a public health postcheck.
Local WSL session-based reads have been verified, and the daily scheduled runs
(password login and authenticated cloud collection) have registered in
production since 2026-09-24. Health success alone does not establish successful
bank access.

## Runtime profile

- **Browser: none.** No Cloudflare Browser Run, Container Chrome/Chromium or
  external browser session is used; `wrangler.jsonc` declares no browser,
  container or Durable Object binding.
- Worker `fetch` submits the customer number and login password
  (`src/login.ts`), then reads the account list and history pages over
  ordinary HTTP and parses their HTML as responses, and downloads each history
  page's observed statement CSV and PDF without parsing them (`src/client.ts`).
  There is no browser-to-`fetch` handoff.
- Execution: entrypoint `src/schedule-entrypoint.ts`, whose
  `ScheduledCollection.runScheduled` accepts only the `mizuho-bank` alarm job's
  cron `25 21 * * *` ([`config/alarm-jobs.json`](../../config/alarm-jobs.json));
  `runOperation` runs an accepted operations request the same way. Each run
  holds the `mizuho-bank` execution lease (`withCollectionLease` in
  `src/worker.ts`, D1 `SCHEDULE_DB`) and writes shared DATA
  (`kogane-raw-evidence`) with the terminal last (`src/storage.ts`).
- Retries: the collector never resubmits the password. It has no Cron
  Trigger, so no platform retry applies (`triggers.crons` is empty).
- Budgets: `wrangler.jsonc` sets no `limits`; the CPU and subrequest budgets in
  effect are not recorded in the repository.

## Operations

- `GET /health` returns source and schema version, without account information.
- Public `POST /trigger` is retired (404), including supplied-session injection.
  Normal collection uses the fixed-action private Service Binding
  (`ScheduledCollection`); no replacement HTTP credential transport is added.
- Login: read from Recludat at the start of each run, matched by the address of
  the sign-in page
  ([ADR 0160](../../docs/adr/0160-collector-logins-from-recludat.md)). The
  username is the customer number.
  [Recludat's entrypoint](https://github.com/risu729/recludat/blob/main/docs/design.md#logins-for-kogane)
  has to list the ID of this Worker, and the vault item has to release
  `<Worker ID>+username+password` in its text field `kogane`. The Worker needs
  no secret. A temporary failure is asked again once after 60 seconds, so the
  read can take up to 3 minutes. When the login cannot be read, the run ends
  with its `login-*` code before anything contacts the bank.
- A login challenge remains human-required; this slice does not invent a new
  authentication recovery path or bypass it.
- Every entrypoint (including the production service-binding alarm) logs closed
  configuration/login/collection/persistence phases and one result. The result
  distinguishes provider outcome, run coverage and persistence, with
  account/history/failed-unit counts and deduplicated allowlisted issue codes.
  Unknown issue text becomes `unclassified-collection-issue`; neither exception
  text nor private identifiers are logged. Logging is best effort: a failed log
  sink cannot prevent collection, retry a storage write, or turn an
  already-persisted run into a failure. A login or storage failure returns a
  `failed` scheduled result after recording safe acquisition failure evidence
  where storage is available.
- The terminal names the same closed code: each failed unit carries the code
  that stopped it (for example `read-http-error` for a history page, or
  `account-limit`), and a failed run carries the code that failed it (for
  example `authentication-required`). A code outside the collector's closed
  list stays `collection-unit-failed` / `collection-failed`. The
  collection-quality page and `kogane.collection-quality.read` show a
  registered unit's code with hyphens read as `_` (`read_http_error`), so a
  partial run's cause is readable without the Worker logs.
- A page the shared HTML parser refuses is named by the parser's own check,
  `parse-<code>` (for example `parse-unrecognized-empty-state`), in the log and
  on the failed unit, instead of one `read-parse-error`. A refused history page
  is still stored, sanitized, as
  `ordinary/<branch>-<account>/history/unparsed.html` (unit `…:page:unparsed`,
  partial). No parser accepts that key, so nothing is published from it; it is
  kept for inspection and as a fixture for a parser fix. A page that does not
  sanitize to itself again is not kept. From 2026-11-01 to 11-06 every daily
  run's history page was refused this way (`read-parse-error` in the Worker
  log).
- The entry page's `<base>` names one of the load-balanced `webN` hosts that the
  rest of the login goes to. A 403 on the customer-number step (its POST or the
  redirect after it) starts the login again with no cookies, up to four entry
  visits in all, one per host (three were not enough on 2026-12-19, when `web1`
  and `web2` refused and the third visit, `web3`, signed in). The restart opens
  the entry page of the first of `web1` to `web4` that has not refused, on that
  host itself, whose `<base>` names that host: on 2026-12-18 the public entry
  page named the refused `web1` three times in a row, so going back to it sent
  nothing and the run failed. A host that refused is not sent the customer
  number again in that login: an entry visit that names it sends nothing and
  counts as one of the four, and a 403 from a host's own entry page counts as
  that host refusing. The fourth 403, or a fourth visit naming a refused host,
  fails the run as `login-http-error`. Nothing else is retried: a refused public
  entry page, any other status, and every step from the password POST on stop
  the run as before, so a retry never re-sends the password. The 403 is not tied
  to one host: it came from `web1` at the customer-number step on 2026-12-11,
  from `web1` at the password step on 12-14 (not retried), and from `web4` at
  the customer-number step on 12-17, where the restart drew `web3` and the run
  succeeded. Each time it was about 3.6 KB of HTML; the 12-14 and 12-17 pages
  were the bank's own error page in UTF-8, not an edge refusal (12-11 predates
  the page trace). Each non-2xx login page is logged as a redacted
  `collector-trace` `page` line
  ([ADR 0135](../../docs/adr/0135-collector-trace-logs.md)) with its host and
  path and, for an HTML page, its `<title>` and first `h1`–`h3` text from the
  first 64 KiB, read in the charset the content type names, else as UTF-8 when
  the bytes are valid UTF-8, else as Shift_JIS; the page itself is not stored.
- A refused login page keeps `login-unrecognized-page` and adds closed
  `loginCheck` (`form-count`, `field-value`, `missing-token`,
  `credential-controls`, `entry-base`, or `post-login-form`), `httpStatusClass`
  and the expected form's allow-listed name to `mizuho-collection-result`.
  These are structural checks, never provider text, URLs, tokens or form values.
  The result also carries `phaseDurationsMs` for `login`, `account-list`,
  `history`, `statement` and `persistence`; repeated phases accumulate, and
  unvisited phases are zero. Account-list, history and statement starts have
  their own phase records. `statementFileCount` counts the statement files
  kept; `statementIssueCount` and the closed `statementIssueCodes` count and
  name the downloads that yielded none, which are never failed units
  ([ADR 0136](../../docs/adr/0136-mizuho-statement-files-as-originals.md)).
  Unknown exceptions, including programming errors and unlisted error codes,
  become `internal-error` on the failed unit/run and in the safe log. Known
  client and parser refusals retain their existing closed codes.

The configured Processor route is `mizuho-bank` / `collector-mizuho-bank` in
`config/ingest-clients.json`, which every release applies to CORE. No database
migration is needed: Mizuho already exists in the source catalog.

## History period selection

Each scheduled account read verifies the full observed calendar-month window:
the first day of the month two months before the bank's `txtThisDay` through
that query day, both deposits and withdrawals, with no keyword filter. If the
initial page does not already echo those controls, the client posts the observed
`/servlet/ACCHST0411009B.do` read with fresh form state. It refuses invalid or
clipped periods as `invalid-history-period` and does not publish the refused
history. A selected disabled option, including one in a disabled option
group, and an unselected multi-row list have no submitted value. A disabled
fieldset also excludes controls outside its first legend.
The collector refuses these controls as `unexpected-form-control` before
keeping the history or downloading its statement files. A dropdown without
an explicit selection defaults to its first enabled option. The account-list
evidence is retained in the partial run.

The owner-session check for
[#1229](https://github.com/risu729/kogane/issues/1229) was empty even for the
whole available window, so the next-page request is unobserved and is never
guessed. A history whose page counts more rows than it lists is read as shorter
periods with the same control, halved until each fits on one page. These
reads come after every account's first page and statement files, so they never
cost another account its history.
When the periods add up to the first page's total they replace that page; if
they don't, or a read fails, or the run's 40 such reads are used up, the page
stays `partial` with `history-pagination-unverified`, next to the periods that
were read. See the
[dated source observation](../../docs/sources/mizuho-bank.md#a-shorter-period-is-answered-as-asked-2026-12-24).

## Retained evidence and coverage

The login, active cookies and form tokens remain in invocation memory. Login
response bodies are not evidence artifacts. Account and history pages are
retained only as minimized UTF-8 HTML, using `sanitized_provider_capture` and
explicit redaction provenance. The history page's statement CSV and PDF are
retained byte for byte as `provider_export`, with no step and no parser
([ADR 0136](../../docs/adr/0136-mizuho-statement-files-as-originals.md)). Form
tokens, input values, scripts, event handlers, URLs, cookies and authentication
headers are excluded. The storage boundary verifies that every HTML artifact is
already sanitized before writing; the client validates each statement file's
type, size and observed header before keeping it. Private source identifiers and
financial fields remain in the evidence bucket.

The client refreshes form state after each response, recognizes explicit
HTTPS port 443 as the same origin, follows at most one checked read redirect,
and enforces byte, account and total-time limits. A failed requested account
keeps the acquired evidence but marks acquisition partial, so the existing
Processor gate conservatively withholds publication for that run.

Successful first-page acquisition with additional history available has
`providerOutcome: success` and `coverageStatus: partial`. This permits the
observed facts to publish without asserting complete history. No date-range
coverage is inferred. Unobserved empty-state layouts, other account
types and refresh challenges fail explicitly. Account numbers are validated
against discovery; repeated responsive balances are deduplicated within rows.
Page-local indices are not transaction identities. Repeated identical rows
remain separate, numbered within their day, so a row keeps its identity in the
next run and in a shorter period, and the transaction list shows it once. The
latest published complete account list replaces current balance membership;
accounts absent from that list retain their transaction history without
retaining their old balances as current.

A successful first-page read with no visible further page still has run coverage
`unknown` (`first-page-scope-unverified` in the operational log): the page unit
is complete, but the run has not established an all-history or date range
boundary. This is not an acquisition failure. `history-pagination-unverified`
means visible additional history was not traversed. `collection-incomplete`
instead means at least one requested account failed; the allowlisted issue codes
identify the failure class. None of these diagnostics changes stored coverage,
retries a login, or widens the observed read protocol.

## Verification

```sh
mise run //services/collector-mizuho:ci
mise run //services/collector-mizuho:dry-run
mise run //packages/parsers:ci
mise exec -- hk check --all --no-fail-fast
```

Tests use synthetic HTML and mocked bank requests. Worker tests run against
Miniflare R2, and Processor tests cover terminal registration through READ
projection, idempotency, route authorization and failed acquisition handling.
The compatibility date matches the newest date accepted by the repository's
pinned test runtime. These tests never contact the bank or deploy resources.
