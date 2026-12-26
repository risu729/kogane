# ADR 0100: Sony annual realised gains and delivered PDF evidence

- Status: accepted (merged 2026-11-13 in
  [#1275](https://github.com/risu729/kogane/pull/1275))
- Date: 2026-11-10

## Context

Issue #1250 needs the bank's two years of realised FX results and delivered
documents. Read-only owner-machine observation proves annual currency summaries
and a complete 15-column detail CSV, a five-year foreign-document query with one
page, and PDF bytes. Fund access is unavailable for the observed account.
Nonempty valuation-portfolio and document pagination schemas have not been
observed.

## Options considered

1. Recompute gains from ordinary history or publish detail rows as cash income.
   This would invent semantics and duplicate movements.
2. Parse an unbounded full-history detail CSV into observations. This could
   exceed the fixed two-MiB parser output cap.
3. Publish the bounded provider-stated annual summaries, retain detail CSV/PDF
   evidence privately, and isolate independent collection results.

## Decision

Choose option 3. Each year has a stable `realised-year-YYYY` fetch unit and an
artifact referencing unchanged provider response bytes. The parser scopes its
complete-container claim to that year/unit and emits at most 26 valuation
observations. The existing production snapshot selector partitions by fetch-unit
key: repeated runs replace only the same year, and rollover retains older
collected years. FX gains and after-tax interest use distinct annual metrics,
never cash movement or adopted income. No amounts are recomputed.

The collector validates the complete detail CSV count/header but publishes no
detail movements. PDFs use the shared private DATA content-addressed writer; the
raw document list preserves identity/date evidence, ordinal artifact references
avoid provider labels in metadata, identical bytes are stored once, and changed
bytes are append-only revisions. The observed document page must match its total
and unique IDs. A larger total fails closed because the next-page contract is
unobserved. Full retention is unproved; the document run remains partial even
after a successful five-year query. Each validated PDF has an independent
successful document unit and an eligibility-only policy so the metadata parser
can record evidence-only coverage without interpreting PDF finances. Fund
documents stay unsupported.

Persist the core, realised and document results as separate terminal runs
sharing one acquisition session. Return all persisted run IDs, including
partial/failed supplemental terminals, rather than hiding any result. Each run
records its own scope: annual query bounds are null because the provider states
year labels; document bounds name the observed five-year query.

## Consequences

The existing parser output cap stays unchanged and long detail history cannot
enlarge annual output. Annual summaries remain revisioned evidence without
inventing a transaction ID or cash income. Optional document limitations cannot
block independent core publication. Generic standalone valuation-history API
exposure is a separate integration boundary; these observations are published
and inspectable through artifact evidence.

The local SQLite evidence experiment installs the same annual-container and PDF
eligibility policies from migration 0089 only when their rows are absent;
reopening preserves explicit operator choices. Its current-valuation queries
verify year-scoped replacement, rollover retention, rejected revisions and
independently empty years.

## Verification

Synthetic fixtures check exact annual values, year/unit identity, schema/count
refusal, bounded parse output, scheduled multi-run results, PDF magic and
document completeness limits. Shared DATA persistence and publication tests
exercise production code and the actual snapshot selector, including repeated
runs and rollover. No production collection, login, deployment or private-data
query is part of this change.

## Amendment 2026-12-18: unproved retention lowers coverage, not the outcome

- Status: accepted (merged 2026-12-18 in
  [#2010](https://github.com/risu729/kogane/pull/2010))
- Date: 2026-12-18
- Carried by: `collectSonyBank` (`coverageLimit` on the documents supplement)
  in `services/collector-sony-bank/src/sony-bank.ts`, `coverage` and
  `manifestBytes` in `services/collector-sony-bank/src/shared-collection.ts`,
  [Sony source evidence](../sources/sony-bank.md),
  [collection](../collection.md)

### Context

The Decision made every document run `partial` with
`document_retention_unconfirmed`, even after it stored every PDF the observed
five-year query offered: the collector threw that code after a complete read.
That mixed two questions. Whether the read succeeded is the run's
`providerOutcome`; how much provider history it covers is its
`coverageStatus`. Reporting unproved retention as a failed read made every
Sony day show `acquisition_partial` and, when the document run was the newest
one, `latest_run_not_successful` in collection quality, so a day where a run
really stopped looked the same as a normal day.

### Options considered

1. Keep the run `partial` and teach readers to ignore this code. Every reader
   of `providerOutcome` and of the fetch-run status (collection quality, the
   collector's daily result, the daily failure check) would need the
   exception.
2. Make the run `success` and state unproved retention as coverage (chosen by
   the owner at 16:36 UTC on 2026-12-18). The terminal contract already
   separates `providerOutcome` from `coverageStatus`.

### Decision

A document read that stored every offered PDF is a `success` run. Its run
coverage is `partial`, because retention beyond the observed five-year query is
still unproved, and the collector manifest names the reason as
`coverageLimit: "document_retention_unconfirmed"`. Every unit of that run, the
list unit included, is `complete`: each read all it asked for. A unit that is
not `complete` gets a `partial` unit report, and the fetch run (the
`observation_fetch_runs` view) then reads `partial`, which is exactly what this
amendment removes. The
terminal carries no `safeErrorCode` on this run: the shared contract allows a
code only on a run that did not succeed. Each stored PDF keeps its own
`complete` document unit. The real document failures
(`document_list_incomplete`, `document_list_invalid`, `document_pdf_invalid`)
still make the run `partial` or `failed` with that code. The result
`runSharedCollection` returns is `success` on a day when every run
succeeded; the alarm records the occurrence `completed` either way.

### Consequences

Collection quality shows `coverage_partial` for Sony every day and
`acquisition_partial` or `latest_run_not_successful` only when a run of the
day really stopped. Runs stored before this amendment keep their `partial`
outcome and code; raw evidence is append-only. Parsers read the same
artifacts: each PDF was already admitted through its own successful unit, and
now its run passes the run scope as well, which publishes nothing new because
the metadata parser records evidence-only coverage.

### Verification

`services/collector-sony-bank/test/collection.test.ts` runs the scheduled
session with every supplement outcome: a complete document read persists a
`success` terminal with `partial` coverage and no code, the result
`runSharedCollection` returns is `success` when no supplement failed, and a long
list or an invalid PDF still ends `partial` with its code.
`services/processor/test/sony-realised-gains-pipeline.test.ts` registers the
production shape (list and PDF, `coverageLimit`) and reads the fetch run as
`success` with no failure, and a stopped read as `partial`. The first production
check is the next 21:00 UTC run: the document run's fetch run is `succeeded` and
collection quality drops `latest_run_not_successful` for `sony-bank`.

## Amendment 2026-12-24: the whole document list, page by page

- Status: accepted
- Date: 2026-12-24
- Carried by: `deliveredDocuments` in
  `services/collector-sony-bank/src/sony-bank.ts`,
  [Sony source evidence](../sources/sony-bank.md#document-pages-and-query-range-2026-12-24),
  [collection](../collection.md#sony-realised-results-and-delivered-documents)

The Decision refused a list longer than one page, because the next-page request
was unobserved, and the 2026-12-18 amendment kept the run's coverage `partial`,
because retention beyond five years was unproved. The page's own script shows
the next-page request. The bank accepts a query from 2001 and answers with the
same total as the five-year one, and the account has no foreign-deposit entry
older than that window, so no older contract document exists to be missing.

The collector now asks from 2001-12-24 and reads every page of ten. It stops at
more than 100 documents, because it holds the PDFs in memory until they are
stored. Every page must state the same total and
hold exactly the rows it should; anything else is `document_list_incomplete`,
and a repeated or unsupported entry is `document_list_invalid`. Both stop before
the first PDF. A complete read is a `success` run with `complete` coverage.
`coverageLimit` and `document_retention_unconfirmed` are removed. Manifests
stored before this amendment keep them; nothing reads the field.

The next-page request comes from the script, not from a pressed button. If the
bank answers it differently, the checks above end the run `partial` and keep the
page as evidence.
