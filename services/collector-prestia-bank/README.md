# PRESTIA bank collector

This Worker reads the SMBC Trust Bank PRESTIA account-summary page and stores
it, sanitized, as one `balance.html` artifact in shared DATA. In the same login
it reads each yen and foreign savings account's last 180 days of activity and
stores one `activity/<account>-<CCY>.html` artifact per account (unit
`deposit-activity:<account>:<CCY>`). It then keeps the bank's statement PDFs
unchanged as `statement/<YYYY-MM>.pdf` (unit `statement:<YYYY-MM>`): every
statement on the first JST day of a month and on a requested run, otherwise the
current and previous issue months. The parser `prestia-bank-statement` reads
their movements. The decision and its limits are in
[ADR 0042](../../docs/adr/0042-prestia-bank-worker.md) and its 2026-12-10 and
2026-12-24 amendments; the source notes are in
[PRESTIA](../../docs/sources/prestia.md).

## Runtime profile

- **Browser: none.** No Cloudflare Browser Run, Container Chrome/Chromium or
  external browser session is used; `wrangler.jsonc` declares no browser,
  container or Durable Object binding.
- Login: read from Recludat at the start of each run, matched by the address of
  the sign-in page
  ([ADR 0160](../../docs/adr/0160-collector-logins-from-recludat.md)).
  [Recludat's entrypoint](https://github.com/risu729/recludat/blob/main/docs/design.md#logins-for-kogane)
  has to list the ID of this Worker, and the vault item has to release
  `<Worker ID>+username+password` in its text field `kogane`. The Worker needs
  no secret. A temporary failure is asked again once after 60 seconds, so the
  read can take up to 3 minutes. When the login cannot be read, the run ends
  with its `login-*` code before anything contacts the bank.
- Worker `fetch` posts the mobile login form with the user ID and password,
  reads the balance page, walks each savings account's detail, query and
  result pages (fresh single-use form token per request), reads the statement
  menu (and on a full walk each year's list) and downloads the wanted PDFs
  (`src/statements.ts`), and signs off
  (`src/client.ts`), sending the fixed
  Android WebView User-Agent in `PRESTIA_BANK_USER_AGENT`. That header is not
  a runtime browser. There is no browser-to-`fetch` handoff.
- Execution: entrypoint `src/schedule-entrypoint.ts`, whose
  `ScheduledCollection.runScheduled` accepts only the `prestia-bank` alarm job's
  cron `30 21 * * *`. That job is seeded `enabled: false` in
  [`config/alarm-jobs.json`](../../config/alarm-jobs.json), and the
  [operations API notes](../../docs/ops-api.md) record enabling it as a
  separate, later step. `runOperation` runs an accepted operations request the
  same way, except that it reads every statement whatever the day. Each run
  holds the `prestia-bank` execution lease (`withCollectionLease` in
  `src/worker.ts`, D1 `SCHEDULE_DB`; the same database takes the
  `provider_logins` row written just before the sign-on POST, ADR 0140) and
  writes shared DATA (`kogane-raw-evidence`) with the terminal last
  (`src/storage.ts`). There is no Cron Trigger.
- Retries: the collector never resubmits the password.
- Logs: every run, whichever entrypoint started it, logs one
  `prestia-bank-scheduled-collection` line (`src/worker.ts`): the run id, status
  (`partial` when an account's activity or the statement walk failed),
  persistence outcome and artifact count, the page's counts,
  `activityAccountCount`, `activityRowCount`, `activitySkippedCount` (time
  deposits), `activityErrors` (one closed code of `PRESTIA_ACTIVITY_ERROR_CODES`
  per failed account, no account number), `statementCount`,
  `statementListedCount` (menu rows on a daily run, every year's rows on a full
  walk), `statementFullWalk`, `statementError` (one of
  `PRESTIA_STATEMENT_ERROR_CODES` in `src/statements.ts`, when a list or a PDF
  could not be read), `statementMessageCodes` (one entry per year whose list was
  refused: the codes in brackets in the bank's message, or `none`; an accepted
  empty year adds none, so `ACESLST01` here is a refused year) and
  `signoffFailed` after a successful read, and the closed `error` code when the
  run failed (one of `PRESTIA_ERROR_CODES` in `src/client.ts`, a `login-*` code
  of `packages/collection/src/recludat-login.ts`, or `persistence-failed`, which
  replaces the read's code when the save threw). No provider text is logged. The
  alarm's result carries only `collection_failed`. The terminal keeps a
  `login-*` code, and `collection-failed` for the bank's codes, so this line is
  the only place those are recorded.
- Budgets: `wrangler.jsonc` sets no `limits`; the CPU and subrequest budgets in
  effect are not recorded in the repository. A daily run makes about four
  requests per account plus three or four for statements; a full walk adds
  about 20 page requests and 72 PDFs (held in memory, at most 64 MiB). No
  statement request starts after 240 s; the run's deadline is 300 s. Both
  count from the end of the login read.

The Worker serves only `GET /health` (source, schema version and release SHA);
every other path is 404 (`src/worker.ts`).
