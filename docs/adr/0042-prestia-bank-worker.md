# ADR 0042: PRESTIA bank snapshots and non-additive provider measures

- Status: accepted (merged 2026-10-05 in #437)
- Date: 2026-10-05

## Context

GLOBAL PASS is a debit-card activity source, not the PRESTIA deposit surface. A
locally authenticated portable HTTP client has reached a structurally recognized
bank account-summary page. That is local evidence, not proof of a deployed
Worker. Observed bank labels distinguish native available amounts, term
principal, bank yen-equivalent group totals and three monthly-average
qualification measures. Production values are not copied into fixtures or
documentation.

## Options considered

1. Reuse GLOBAL PASS identity or derive row-level FX values: rejected because
   neither identity equivalence nor per-row conversion was observed.
2. Treat every provider amount as current stock: rejected because availability,
   overlapping totals and monthly qualification have different meanings.
3. Register a separate bank collector and retain those distinctions: selected.

## Decision

- Terminal source `prestia-bank`, producer `collector-prestia-bank`, maps to
  existing CORE source `prestia`. The sanitized `balance.html` artifact has
  dataset `prestia-bank-balance-html`, unit `balance-summary`, parser
  `prestia-bank-balances@1.0.0`. No transaction-history completeness is
  asserted.
- Migration 0066 pins `coverage-v1` at run scope. Empty results cannot replace a
  previous snapshot. Partial or failure terminals are not upgraded by
  registration.
- Native account references retain account/currency and, for terms, deposit
  reference. Product labels are not durable identity. Group and relationship
  references remain aggregate identities; no GLOBAL PASS alias is adopted.
- `metric-registry-v2` adds available capacity, term principal stock, provider
  group valuations and monthly-average qualification metrics. All seven measures
  are non-additive and not automatically net-asset eligible. Bank TTB yen
  equivalents are section aggregates, not row-level FX. Qualification averages
  are neither income nor current stock; the provider period stays unspecified
  unless stated, rather than guessing a calendar month.
- Provider yen totals and monthly averages remain valuation observations, not
  synthetic positions or current/native stocks. The existing artifact parse-run
  references and `/api/observations/valuation/:id` detail reader expose exact
  amounts, notes and period metadata. They do not appear as extra native rows
  in the current balance screen.
- `source-authority-v3` reviews `prestia` as the institution's direct witness.
  Rank alone does not establish overlap or authorize adoption.
- Deploy `kogane-prestia-bank-collector` before its Processor RPC consumer
  through the prebuilt cf backend established by
  [ADR 0040](0040-compatible-cf-version-deployment.md). Native configuration
  mirrors canonical Wrangler bindings, required-secret names and variables;
  `RELEASE_SHA` comes from the stamped canonical config. Both credential-free cf
  build/version-upload dry runs and canonical Wrangler checks remain. No native
  routes, Worker Crons or trigger synchronization are added. Processor-managed
  scheduling uses `SCHEDULE_PRESTIA_BANK` and the shared execution lease. The
  daily 06:30 Asia/Tokyo job is seeded disabled; Worker Cron triggers stay
  empty. First production collection and downstream parse verification precede
  any separate schedule activation.

## Consequences and limits

Evidence and observations remain append-only, decimals exact, and operational
output limited to counts and closed codes. No bank values, credentials or
provider text belong in operational logs. OTP/challenges remain human-required.
A local accepted login is not production verification; PR merge, deployment,
first collection, parsing/publication and schedule activation are separate
states. No maintenance rule or empty-account meaning is guessed. Per-row yen
conversion, income inference and transaction history remain unsupported.

## Verification

Synthetic parser fixtures mirror only observed structures. Focused tests cover
closed artifact mappings, metric/legacy-classifier parity, non-additivity,
durable/aggregate identity, source authority, disabled migration seed and
deployment order. The owner records independent review, full checks and the
separate production readback before changing the pending production state.

## Amendment 2026-12-10: deposit-account activity

- Status: accepted (merged 2026-12-10 in
  [#1883](https://github.com/risu729/kogane/pull/1883))
- Date: 2026-12-10
- Carried by: `collectPrestiaBank` in
  `services/collector-prestia-bank/src/client.ts`, `prestiaBankRunPlan` in
  `services/collector-prestia-bank/src/storage.ts`, parser
  `prestia-bank-activity` in
  `packages/parsers/src/parsers/prestia-bank-activity.ts`, migration 0121
- Related: [issue 1235](https://github.com/risu729/kogane/issues/1235),
  observations in
  [PRESTIA Mobile deposit-account activity](../sources/prestia.md#prestia-mobile-deposit-account-activity-and-statements-2026-12-10)

The owner approved this design on 2026-12-10 at 05:21 UTC
(`両方この設計で進める`, "go ahead with this design for both"); the statement
PDFs ([issue 1253](https://github.com/risu729/kogane/issues/1253)) follow in a
separate change.

- **Scope.** Every savings account the balance page links (`yenSaving-<n>`,
  `foreignCurrencySaving-<n>`) is read for today−179 to today in JST, the
  longest period the provider accepts. Foreign time deposits
  (`foreignCurrencyTimeDeposit-<n>`) are counted and not opened. Any other key,
  or a row without its link, fails the whole activity part with
  `activity-key-unknown`; the balance is unaffected.
- **Flow.** The app's own routes, in the same login: home `GET` for a fresh
  form, balance, detail with the key, query, pages. Every form token is
  single-use, so each request uses the latest response's form, and sign-off uses
  a fresh home form after the walk. The detail label must name the account
  number and currency; each page must repeat the queried period, its page index
  and the first page's totals.
- **Fail closed on any message.** An input error page still shows the previous
  result, so only a page with no message, or with `ACKSDSP13` (no activity)
  alone, is read. A query with 150 rows or more (the lower of the desktop caps,
  for every currency) is replaced by two whole-day halves, recursively; one day
  at the cap fails the account. How the mobile site reports a cap is unobserved,
  so a cap notice also fails the account instead of starting a split.
- **Units and admission.** Each account is unit
  `deposit-activity:<account>:<CCY>` with artifact
  `activity/<account>-<CCY>.html`; a failed account makes the run `partial` with
  `activity-incomplete` and carries its closed code. Migration 0121 moves the
  shipped balance policy to unit scope with reader `prestia-bank-balances@1.0.2`
  (which admits a complete unit of a partial run) and adds the activity policy
  (`coverage-v1`, unit scope, no snapshot replacement). This replaces the
  run-scope rule of the decision above for these two datasets only.
- **Stored shape.** The artifact holds only the account number, currency, each
  query's period and totals, and the row cells in provider order; the parser
  accepts only bytes that re-render identically.
- **Rows.** One posted transaction per row, signed by the debit or credit
  column, dated at JST midnight. With no provider row id, the id is a
  fingerprint of account, date, description, signed amount, currency and stated
  rate, plus the occurrence index among identical rows of the capture. A rolling
  window drops a whole day at a time, so the index of a remaining row does not
  change between runs. The stated JPY rate is kept as `exchangeRate`; no
  conversion, counterpart or event family is inferred (`bank-movement` and
  `fx-exchange` stay unsupported).

Options considered: the desktop site (rejected: a second login surface and
different markup from the mobile one the collector already uses), the CSV
download (rejected: it exists only on the desktop site), and per-currency caps
of 250 and 150 (rejected: the mobile product of an account is not stated on the
page, so one lower cap is safe for all).

Consequences: the run makes four requests per account (home, balance, detail,
query), one more per further page and two more (one per half) per split, inside
the run's 300 s deadline; splitting stops with `activity-cap-reached` once a
capture would hold more than 64 queries, and a capture over 1 MiB fails its
account with `activity-capture-invalid`. A transport error or timeout stops the
remaining accounts (`activity-not-attempted`). Logs carry counts and closed
codes only. Statements follow in the next amendment. The account-connection
review still reads the balance page only from a run that succeeded as a whole
(`ACCOUNT_CONNECTION_REVIEW_SQL.latest` and the migration 0114 evidence
trigger), so a run made partial by an activity unit is not used there; it falls
back to the newest fully successful run among the source's last 20.

Verification: parser, collector and Worker tests on synthetic pages mirroring
the observed shapes (token reuse, paging, cap splits, provider messages, label
mismatch, transport failure), and a Processor test from run plan through
registration to publication of a partial run. Production: the first requested
collection, then the schedule is enabled.

## Amendment 2026-12-10: statement PDFs

- Status: accepted (in production since the merge)
- Date: 2026-12-10
- Carried by: `statementWalk` in
  `services/collector-prestia-bank/src/client.ts`, `readStatementRows` and
  `statementPlan` in `services/collector-prestia-bank/src/statements.ts`,
  `prestiaBankRunPlan` in `services/collector-prestia-bank/src/storage.ts`
- Related: [issue 1253](https://github.com/risu729/kogane/issues/1253),
  observations in
  [PRESTIA Mobile deposit-account activity and statements](../sources/prestia.md#prestia-mobile-deposit-account-activity-and-statements-2026-12-10)

The owner approved collecting the statements with the activity design on
2026-12-10 at 05:21 UTC, and ruled on 2026-12-09 that a provider file is kept
as the original even when nothing parses it. On 2026-12-10 at 08:57 UTC the
owner chose the download plan below ("the last two months daily, the whole
retention once a month") over downloading every statement daily and over
recording the stored months.

- **Flow.** After the activity walk, in the same login: home `GET` for a fresh
  form, then the statement menu (`TOMETOPaccountinfoestatement`), which offers
  the year choices and lists the most recent issue months. A year search
  (`ACESLSTnext1`, month すべて) lists one year. A statement is
  `ACESLSTnext2` with the list's `ACESLST` form and the row index as
  `_SUBINDEX`; it answers `200 application/pdf` and does not spend the form's
  token, so every statement of one list uses that list's form. A list search
  does spend it, so each year's search starts again from home and the menu.
- **Which statements, with no stored state.** On the first day of a JST month
  the run searches every offered year up to the newest year the menu lists
  (per year: home, menu and the list, then that year's PDFs; about 20 page
  requests and 72 PDFs in all). On other
  days it downloads only the menu's rows for the current and previous issue
  months (no search; one or two PDFs). A new statement is therefore kept within
  a day of appearing, and the whole retention is read again once a month. There
  is no "already stored" read: the collector has no access to earlier runs, and
  keeping a stored-months list would be new state.
- **Stored shape.** Each PDF is artifact `statement/<YYYY-MM>.pdf`, role
  `provider_export`, `application/pdf`, kept byte for byte with no step, in its
  own unit `statement:<YYYY-MM>` (kind `document`). No parser read it at first;
  since the last 2026-12-24 amendment one does. Two downloads of one statement
  had identical bytes, so a month read again stores the same content object.
- **Fail closed.** The list must be exactly one `table.mc_table-normal__1` whose
  rows each hold `YYYY/MM` (of the searched year) and one 閲覧する link whose
  `doTransaction` index equals the row position, with distinct months and one to
  13 rows; any provider message, or a list with no row, fails the list. A
  statement must be `200`, `application/pdf`, start with `%PDF-`, and stay
  within 8 MiB (64 MiB per run). A failure stops the statement walk only: the
  statements already read are kept, unit `statements` carries the closed code,
  and the run is `partial` with `statement-incomplete`; the balance and activity
  stay publishable (unit scope, migration 0121). After an activity transport
  error the walk is not attempted (`statement-not-attempted`). No statement
  request starts after 240 s of the run (`statement-time-budget`), and the
  sign-off has its own 30 s deadline, so a slow walk does not leave the session
  open.

Options considered: downloading every statement every day (rejected: about 80
more requests and 72 more artifacts per run for content that rarely changes),
and recording the stored months (rejected: new state the issue asks to avoid
while a stateless walk fits in one run).

Consequences: a statement reissued under an existing issue month is picked up
at the next monthly walk, not the next day. What the year search returns for a
year with no statement was not observed, so an empty list fails the walk with
`statement-list-unknown` until its shape is recorded. Years newer than the
newest listed month are not searched for that reason, but the oldest offered
year (seven are offered against six years kept) or years before the account
opened can still be empty: the monthly walk then ends there and its run is
`partial`, which the account-connection review skips. Whether opening a
statement marks it as viewed on the bank side was not checked. The catalogue
type `document` stays `not_collected`: the last amendment reads the PDFs as
movements, not as documents.

Verification: collector tests on a synthetic provider (daily and monthly
walks, per-list forms, wrong type, size caps, list messages, HTTP errors, a
stopped activity walk), Worker tests of the stored units, and a Processor test
from run plan through registration.

## Amendment 2026-12-24: a requested run reads every statement

- Status: accepted (merged 2026-12-24 in
  [PR 2195](https://github.com/risu729/kogane/pull/2195))
- Date: 2026-12-24
- Carried by: `ScheduledCollection.runOperation` in
  `services/collector-prestia-bank/src/schedule-entrypoint.ts` and
  `statementPlan` in `services/collector-prestia-bank/src/statements.ts`

The owner asked on 2026-12-24 at 13:33 UTC for the full statement walk to run
at once instead of on the next first day of a month. The day of the month was
the only thing that started it.

- An accepted collection request (`runOperation`, ADR 0048) now walks every
  offered year, whatever the day. The scheduled run is unchanged: the current
  and previous issue months daily, every year on the first day of a JST month.
- A requested run therefore makes about 90 more requests than before. The
  limits of the monthly walk apply to it unchanged (240 s for statements, 300 s
  for the run, 8 MiB per statement, 64 MiB per run, and the execution lease).

Options considered: a walk when older statements are missing (rejected: the
collector would read earlier runs, the state the previous amendment avoids),
and a separate flag or action on the request (rejected: requests are rare, and
an operator who asks for one wants what the source has; the request record
would need a new field through the App, CORE and every collector).

Consequences: requests to the
bank run one after another, newest year first, and nothing is resumed: a run
that reaches the 240 s limit keeps the newest statements, and a second request
starts from the newest again. If that happens, raise the limit (the lease
allows 13 minutes). A requested run can now end `partial` for the reasons the
monthly walk can, such as an empty oldest year, and the account-connection
review skips such a run. The operation reads `completed` for a `partial` run,
so the run's log line (`statementCount`, `statementListedCount`,
`statementError`) says whether the walk finished.

Verification: collector tests of a requested walk on an ordinary day, a Worker
test that only the caller's request asks for it, and the operation RPC test of
the entrypoint.

Result (requested run of 2026-12-24 14:45 UTC): 22 statements listed and kept,
well inside the time limit. The first holds the
rows that opened the accounts, so this is the whole history. The next older
year's list was refused (`statement-list-unknown`), so the run was `partial`.

## Amendment 2026-12-24: reading the statement PDFs

- Status: accepted
- Date: 2026-12-24
- Carried by: `packages/parsers/src/pdf-text.ts`,
  `packages/parsers/src/parsers/prestia-bank-statement.ts`,
  `prestiaMovementKeys` in
  `packages/parsers/src/parsers/prestia-bank-activity.ts`, `TRANSACTIONS_SQL` in
  `packages/read-model/src/sql.ts`, migration 0166, `terminal-registration-v13`
- Related:
  [Statement PDF contents](../sources/prestia.md#statement-pdf-contents-2026-12-24)

The owner asked on 2026-12-24 at 13:33 UTC to also process the transactions
inside the statement PDFs. They reach back to the account's opening; the
activity page covers 180 days.

- **Text.** `readPdfTextRuns` returns each drawn text with its page position. It
  reads only the PDF features the statements use and refuses any other with a
  closed code. It knows nothing of PRESTIA, so another provider's PDF can use
  it.
- **Rows.** Savings and foreign time-deposit movements of chapter
  お取引明細（異動明細）. A cell must share the edge of one column heading,
  every savings balance must follow from the one before it, a time-deposit date
  must equal its deposit or maturity date, and every page must be present.
  Anything else fails that PDF with a closed code, and publishes none of its
  rows.
- **One movement, two sources.** Both parsers state
  `extra._kogane.movementKey`: account as the statement prints it, currency,
  date, signed amount and the index among equal rows. The current-transaction
  read keeps one row per key and prefers the activity row, which exists first
  and holds the exchange rate and the English description. A
  movement no stored activity page holds is shown from its statement. The
  description is not in the key because the two texts differ.
- **Time deposits.** A new deposit is an inflow and a maturity an outflow of the
  account `prestia-bank:account:<account>:<CCY>:deposit:<number>`, the name the
  balance parser uses. The other side is the savings row. They have no movement
  key: no other page states them.
- **Masked account.** The statements print a 7-digit yen account as `XXXX` and
  three digits. Its rows keep that form, `prestia-bank:account:XXXX<nnn>:JPY`.
  The full number is not guessed; the two names are joined as one account by an
  account mapping.
- **Registration.** v13 gives the PDFs the dataset `prestia-bank-statement-pdf`
  and registers stored runs again, so PDFs kept earlier are read without a new
  login. Unit scope (migration 0166) lets the PDFs of a `partial` run publish.
- **Older years.** A year whose list is refused no longer ends the walk. The run
  records the code and reads the next year, and logs the message codes the page
  prints, never its text. A year whose only message is `ACESLST01` has no
  statement: a requested run of 2026-12-24 got it for every year before the
  first statement, and such a year counts as read. The page keeps the menu's
  list of recent months under the message (seen on 2026-12-26, when refusing
  every page that links a statement left a requested run `partial`), so its rows
  are not the year's. The message is refused when that list can't be read or
  holds a month of the year, and for a year the newest list shows one in.

Options considered: a PDF library (rejected: megabytes in the Processor bundle
for one font and one layout), OCR (rejected: the text is exact in the file),
dropping statement rows newer than the activity window's start (rejected: a
failed activity unit would then hide movements), matching on the description
(rejected: it differs), and preferring the statement row (rejected: a movement
would change its description and lose its rate when its statement appears).

Consequences: activity parser 1.1.0 states the key, and stored activity pages
are published at 1.0.0, without it. The public replay operation was requested
for them on 2026-12-24, when its results still became release candidates
([observation lanes](../observation-lanes.md#bounded-operator-replay)), and the
normal lanes skip an artifact that has a result at the version, so those 48
pages stayed at 1.0.0 until migration 0188 published those results
([ADR 0162](0162-remove-release-candidates.md)). Nothing was missing: on
2026-12-25 both versions held the same rows, with the same amounts, dates and
descriptions and the same derived key. The current-transaction read therefore
derives the key of a 1.0.0 row from its account, currency, date, amount and its
index among the capture's equal rows, which is what 1.1.0 writes, and ranks it
as an activity row. That branch stays while a page is published at 1.0.0. Two
7-digit accounts with the same last three digits would share keys, because the
statements do not tell them apart; one statement holding both is refused, and
the contract has one such account. Two equal movements on one day have no order
both pages share, so the pairing of descriptions within such a pair is not
certain; the count and the sum are. Money Forward stays a separate source, as
for the other banks. Statement rows are bank movements; no event is written from
them.

Verification: parser tests on synthetic PDFs with the observed positions, a
read-model test of the preference, and a Processor test from run plan to one
shown row. Read locally without recording any value, the 22 stored PDFs parse,
their balances run on without a gap, and the 94 rows of the activity page match
theirs one to one.
