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
codes only. Statements stay uncollected until #1253. The account-connection
review still reads the balance page only from a run that succeeded as a whole
(`ACCOUNT_CONNECTION_REVIEW_SQL.latest` and the migration 0114 evidence
trigger), so a run made partial by an activity unit is not used there; it falls
back to the newest fully successful run among the source's last 20.

Verification: parser, collector and Worker tests on synthetic pages mirroring
the observed shapes (token reuse, paging, cap splits, provider messages, label
mismatch, transport failure), and a Processor test from run plan through
registration to publication of a partial run. Production: the first requested
collection, then the schedule is enabled.
