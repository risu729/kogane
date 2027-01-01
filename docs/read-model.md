# Read model

`packages/read-model` (`@kogane/read-model`) is the explicit read repository
of the production evidence browser (`services/app`). It replaces
the adapter that rewrote table names in SQL text with a regular expression and
stripped a trailing `LIMIT 501` before re-wrapping the query (design review
finding D04, PR-04). Nothing else changed: the API surface, response shapes,
limits and the snapshot policy are the ones the browser served before, and a
parity test proves it.

The package is pure TypeScript: no Cloudflare types, no database driver, no
HTTP. It exports an `ObservationReader` interface, the named SQL concepts every
query is built from, typed query inputs, explicit row → API contract mappers,
and `createD1ObservationReader(db)`. The evidence browser binds it to its D1
database in `src/observations.ts`; the local PoC keeps its own synchronous
SQLite queries in `experiments/observation-pipeline-local/src/queries.ts` and
shares only the snapshot CTE builder.

## The rule

**New reads go through the reader. No SQL string rewriting.** A route never
composes SQL and never names a table; it calls a reader method with a typed
input. A new query is a new method whose SQL names the sealed view it reads
and is added next to the others in `src/sql.ts`. If a query needs a relation
or predicate that does not exist yet, it gets a name in `src/concepts.ts`
first. Replacing identifiers inside a finished SQL string, in any form, is not
an acceptable way to change what a query reads.

The frozen copy of the old adapter in
`services/app/test/legacy-read-path.ts` exists only for the
parity test. Production code must not import it, and it must not be extended.

## Named concepts (`src/concepts.ts`)

The review asked for the several meanings of "current" and "visible" to be
named separately rather than pushed into one view. These are the names; each
is a complete SQL fragment that states the view it reads.

| Concept                      | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                        | SQL                                                                                                                                                                                                      |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `visibleEvidence`            | What an authenticated reader may see at all: sealed runs of financial sources (not `kogane-synthetic`, not annotated `exclude_from_financial_views`), their artifacts, sources, raw objects.                                                                                                                                                                                                                                                   | `observation_fetch_runs`, `observation_fetch_artifacts`, `observation_sources` (migration 0017 over `financial_fetch_runs`, 0004); raw objects only through a visible artifact.                          |
| `visibleEvidence.parseRuns`  | Recorded parse results over visible artifacts: `ok` or `error`. A `pending` run is not a result and is never visible anywhere.                                                                                                                                                                                                                                                                                                                 | `parse_runs` joined to `observation_fetch_artifacts`, `status <> 'pending'`.                                                                                                                             |
| `successfulParses`           | The parser ran to completion.                                                                                                                                                                                                                                                                                                                                                                                                                  | `p.status = 'ok'`                                                                                                                                                                                        |
| `publishedParses`            | Adopted for normal display: the run named by the publication projection of its (artifact, parser), maintained by the pipeline writer in the transaction that marks a run `ok` (PR-05, `docs/publication-gate.md`). A successful run outside the projection is not current.                                                                                                                                                                     | `EXISTS (SELECT 1 FROM published_parse_runs published WHERE published.parse_run_id = p.id)` (migration 0026)                                                                                             |
| `legacyPublishedParses`      | The rule readers used before the gate. Exported only so the consistency check and tests can compare against it; no query composes it (`mise-tasks/_lib/publication-gate-predicates.test.ts`).                                                                                                                                                                                                                                                  | `p.superseded_by_parse_run_id IS NULL AND p.status = 'ok'`                                                                                                                                               |
| `recordedParses`             | A result a reader may see at all, current or historical: published, replaced by a later publication (superseded), or failed. An unadopted successful run (a future candidate) is not visible anywhere, ids included. `visibleEvidence.parseRuns/observations` apply it.                                                                                                                                                                        | `p.status <> 'pending' AND (p.status = 'error' OR p.superseded_by_parse_run_id IS NOT NULL OR publishedParses)`                                                                                          |
| `successfulFetchRuns`        | The collector reported complete success with no failure evidence.                                                                                                                                                                                                                                                                                                                                                                              | `f.status = 'success' AND f.failure_count = 0`                                                                                                                                                           |
| `completeSnapshotCandidates` | Container datasets whose latest complete capture defines the current snapshot; an empty successful capture is a complete snapshot that means "nothing". A capture is complete only through published parses. Which parses are complete is decided per dataset by its `dataset_snapshot_policies` row (migration 0025): `coverage-v1` reads the stored claim, `legacy-warning-compat-v1` (seeded everywhere) the confined warning-text adapter. | `snapshotCtes({observation_fetch_artifacts, observation_fetch_runs, parse_runs, published_parse_runs})` from `packages/parsers/src/snapshot-query.ts`, plus the `CURRENT_SNAPSHOT` membership predicate. |
| `evidenceExists`             | D13 stage 1: a visible artifact whose raw object is reachable.                                                                                                                                                                                                                                                                                                                                                                                 | `EXISTS (SELECT 1 FROM observation_raw_objects o WHERE o.sha256 = a.sha256)`                                                                                                                             |
| `unitParseable`              | D13 stage 2: the artifact may become observations. Scope `run` (the whole parent run succeeded) until `unit-independent-v1` names a `unit` scope; the Worker's `artifactSql` uses it.                                                                                                                                                                                                                                                          | `successfulFetchRuns`                                                                                                                                                                                    |
| `snapshotAdoptable`          | D13 stage 3: the parse is the current complete snapshot of its container under the dataset's active policy.                                                                                                                                                                                                                                                                                                                                    | `completeSnapshotCandidates`                                                                                                                                                                             |
| `economicallySummable`       | D13 stage 4: the measure may enter an economic total. No aggregation policy is published, so it is false for every row.                                                                                                                                                                                                                                                                                                                        | `0`                                                                                                                                                                                                      |
| `snapshotPolicyComparison`   | A03 shadow comparison: every container dataset under both policies, listing partitions whose current artifact differs. Identifiers only. Served by the observation-pipeline Worker.                                                                                                                                                                                                                                                            | `snapshotPolicyComparisonSql(SNAPSHOT_RELATIONS)`                                                                                                                                                        |
| `activeStateProjection`      | The rows a "current" list shows: a published parse of a successful visible fetch run, plus snapshot membership for snapshot datasets, plus per-source multi-page contracts stated per query.                                                                                                                                                                                                                                                   | `publishedParses AND successfulFetchRuns`; the chain `parse_runs p → observation_fetch_artifacts fa → observation_fetch_runs f`.                                                                         |
| parsing health (`/api/meta`) | A job-level notion, not a visibility rule: a failed job counts until a newer published parse of the same parser repairs it; retired versions are ignored.                                                                                                                                                                                                                                                                                      | `PARSING_HEALTH_SQL` over `observation_parse_jobs`, `published_parse_runs` and `parse_runs`.                                                                                                             |
| Identity eligibility         | `packages/application/src/query/identity-pages.ts` reads `current_identity_observations` (projection-driven since migration 0026, `unitParseable` since 0118) joined to the publication projection; the organization read is in `packages/read-model/src/organization.ts`. Identity reads what `unitParseable` admits ([identity operations](identity-operations.md#which-captures-identity-reads)).                                           | The identity catalogue queries stay in the browser over `published_parse_runs` (PR-05); the organization query is `organizationSql(mode)`.                                                               |
| Identity read mode           | `src/identity.ts`: `latest` joins the current mapping revisions; `as-recorded` joins the mapping rows the sealed identity run pinned. `interpretationContext` names the releases a response was computed under. See [decision-log.md](decision-log.md).                                                                                                                                                                                        | `MAPPING_RELATIONS[mode]`; the run's policy release comes from `identity_run_contexts` (migration 0029).                                                                                                 |

The snapshot CTE builder takes its relations as explicit parameters
(`SnapshotRelations`: artifacts, fetch runs, parse runs and the publication
projection, plus optional coverage-claim and policy tables). The PoC passes the
base tables and exports the same constant text as before (`SNAPSHOT_CTES`); the
read model passes the views (`SNAPSHOT_RELATIONS`).
That is construction with named inputs, not substitution on finished text.

## Queries (`src/sql.ts`)

Every method of `ObservationReader` and what it does. "Filter" is the typed
scope (`source`, `account`, `instrument`, `metric`, `from`/`to`, `q`,
`measureView`); each query declares which keys it accepts and refuses others.

| Method                  | Reads                                                                               | Current means                                                                 | Filter vs grouping                                                                                                                                                                                                                                                                                            | Order                                               | Limit                               |
| ----------------------- | ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- | ----------------------------------- |
| `overview`              | every `visibleEvidence` relation, counted under the contract table names            | recorded (parse runs list includes failed and superseded)                     | none                                                                                                                                                                                                                                                                                                          | fetch runs / parse runs by id desc                  | 501 each                            |
| `contextRecords`        | `overview`'s source ids and parse runs, none of its counts                          | as `overview`                                                                 | none                                                                                                                                                                                                                                                                                                          | sources by id; parse runs by id desc                | 501 parse runs                      |
| `countedSources`        | `overview`'s sources, each with its number of visible fetch artifacts               | visible                                                                       | none                                                                                                                                                                                                                                                                                                          | source id                                           | one row per source                  |
| `fetchRunCounts`        | `observation_fetch_runs` of the listed sources only (`SOURCE_FETCH_RUN_COUNTS_SQL`) | visible                                                                       | **Filter first, then group.** The listed sources are one bound JSON array applied before counting; one row per listed source with a run.                                                                                                                                                                      | source id                                           | one row per listed source           |
| `parsingHealth`         | `observation_parse_jobs`, `parse_runs`; probes `observation_fetch_artifacts`        | job repaired by a newer published parse                                       | none                                                                                                                                                                                                                                                                                                          | —                                                   | —                                   |
| `globalPassEmptyMonths` | the GLOBAL PASS snapshot CTEs, probing `transaction_observations` by run and month  | the month's current snapshot is empty and an older eligible snapshot had rows | none; a notice, not a visibility rule                                                                                                                                                                                                                                                                         | source, month desc                                  | 100 months, plus one for truncation |
| `listTransactions`      | `transaction_observations` via `activeStateProjection`                              | published + successful run + per-source current page/container                | **Source first, then group, then filter.** A `source` filter picks the captures. Duplicates within (source, account, parser family, external id; for St.George the row's facts, `ST_GEORGE_ROW`) are ranked over every row of those captures and rank 1 kept; the other filters apply to that derived result. | `COALESCE(as_of,'') DESC, id DESC`                  | 501                                 |
| `undatedTransactions`   | the same derived set as `listTransactions`                                          | as `listTransactions`                                                         | **Source first, then group, then filter**, as `listTransactions`, with `source`, `account` and `q` only, then the rows whose `as_of` starts with no calendar date, counted per source account.                                                                                                                | `source_id, source_account`                         | 5,000 bound                         |
| `listLatestBalances`    | `balance_observations` via `activeStateProjection` + `completeSnapshotCandidates`   | as above, plus current complete snapshot, MyJCB and V Point windows           | **Group first, then filter.** Latest witness per (source, parser family, unit, account, metric, instrument) is ranked over the whole active set; the filter applies after.                                                                                                                                    | `source_id, source_account, metric, instrument, id` | 501, or 5001 for the candidate set  |
| `listBalanceHistory`    | `balance_observations` via `visibleEvidence.parseRuns`                              | recorded: failed, superseded and partial-run rows included, marked            | No grouping; filter, order, page.                                                                                                                                                                                                                                                                             | `COALESCE(as_of, observed_at,'') DESC, id DESC`     | 501                                 |
| `listPositions`         | `position_observations` via `activeStateProjection` + snapshot membership           | published + successful run + current complete snapshot                        | No grouping; filter, order, page, then valuations are matched for the first 500 positions of the page.                                                                                                                                                                                                        | `source_id, source_account, security_code, id`      | 501 positions; pairs bounded        |
| `listArtifacts`         | `observation_fetch_artifacts`; counts via `visibleEvidence.parseRuns`               | recorded (counts include failed and superseded parses)                        | Cursor and source inside the query.                                                                                                                                                                                                                                                                           | `a.id DESC`                                         | 501                                 |
| `filterOptions`         | per kind; balances read recorded results so superseded rows stay filterable         | transactions/positions: active; balances: recorded, by measure view           | Distinct values; no paging.                                                                                                                                                                                                                                                                                   | by source, account                                  | 5,000 bound                         |
| `getArtifact`           | `observation_fetch_artifacts` + reachable raw object + `observation_fetch_runs`     | recorded: every non-pending parse run of the artifact                         | —                                                                                                                                                                                                                                                                                                             | parse runs by id                                    | 5,000 bound per list                |
| `getObservation`        | the observation table via `visibleEvidence.observations`                            | recorded: failed and superseded results are shown with provenance             | —                                                                                                                                                                                                                                                                                                             | —                                                   | —                                   |
| `getRawDownload`        | `raw_objects` joined to `observation_fetch_artifacts`                               | reachable through a visible artifact                                          | —                                                                                                                                                                                                                                                                                                             | lowest artifact id                                  | 1                                   |
| collection quality      | `src/collection-quality.ts`; see [Collection quality](#collection-quality)          | per cell, by the composed snapshot rules                                      | Cells per (dataset, parser, unit, period) of one source, ranked whole, then paged.                                                                                                                                                                                                                            | dataset, unit, period desc, parser                  | 501 cells; 200 jobs and sources     |

### Limits

- Page queries fetch one row past the page (`LIMIT 501 OFFSET ?`) so the API
  can report truncation and the next offset without a count query.
- Grouping callers (`/api/balances`) ask for the complete candidate set
  (`LIMIT 5001`). Every list read is wrapped in `SELECT * FROM (...) LIMIT 5001`
  and refused when it returns more than 5,000 rows: the reader throws
  `ResultLimitExceededError`, which the evidence browser maps to
  `413 result_limit_exceeded`. A result is never silently cut to look complete.
- `/api/artifacts` walks an immutable descending id cursor; derived lists use
  deterministic total orderings (each ends in `id`) with an offset.
- Each offset page is its own read of what is current then, so pages read
  while a parse is published can repeat or skip a row, and a republished
  snapshot brings its holdings back under new ids, so one holding can appear
  on two pages under two ids. `POSITION_CUT_SQL` lets a caller that reads the
  unscoped positions page by page check afterwards that the ids it read are
  one cut: over the same text `positionsSql` pages, it counts the current
  rows, the read ids still current, and the current rows that sort at or
  before the greatest row read. The report job uses it and reads again or
  refuses
  ([ADR 0072, amendment of 2026-11-21](adr/0072-report-artifact-pages.md#amendment-the-report-job-reads-its-positions-from-one-cut-2026-11-21));
  the evidence browser's pages do not. `test/position-cut.test.ts` checks it
  against an oracle on seeded random stores and checks its plan without
  table statistics: the same whole-store snapshot passes as one page, the
  bound row searched by key, the id lists read once.

### Order of `as_of` across shapes

`listTransactions` orders by the text of `as_of` (`COALESCE(as_of, '') DESC,
id DESC`), and `listBalanceHistory` by the text of `as_of` or `observed_at`.
The text is not one shape. Transaction parsers write a calendar date
(`2026-03-04`: MyJCB, Sony Bank, SBI Securities and most others), an instant
with the `+09:00` offset (PayPay CSV; Mizuho ordinary history at
`T00:00:00+09:00`; SBI VC Trade's slash-form timestamps), an instant in UTC
with milliseconds (`2026-03-03T23:00:00.000Z`: V Point Pay notification
events), or SBI VC Trade's ISO timestamps verbatim with the offset the
provider wrote. So the order is newest text first, not newest time first:

- Two instants written in different offsets order by their text, not by
  absolute time: an instant at 05:00 `+09:00` lists above one at 10:00
  `+09:00` written as `01:00:00.000Z`. Between the `Z` and `+09:00` shapes
  the error is at most nine hours.
- A date lists below every instant whose text starts with that date and
  above every instant whose text starts with an earlier one; an instant in
  UTC starts with its UTC date. A missing `as_of` lists last.
- The `from` and `to` filters read the date an `as_of` starts with, so an
  instant in UTC falls on its UTC date: a V Point Pay event at 08:00
  `+09:00` on 2026-03-04 is in `to=2026-03-03`. The Transactions page's
  column sort and date filter in the browser read the same text the same
  way.

Balance history mixes more shapes than these: a year-month (`2026-03`:
MyJCB statement payment amounts), which lists below every date and instant
of its month; a local date-time with no zone (Sony Bank gross balance); an
instant in UTC with milliseconds (Vpass credit availability); and a row
without `as_of` sorts by its `observed_at`. It takes no `from` or `to`.

None of this skips or repeats a row: the order is total and ends in `id`,
so offset pages over a fixed store return every row once. No read picks a
"latest" transaction from this order. The `activity` intent of
`kogane_financial_query` merges its per-scope reads with a comparator of
the same text and id (`compareActivity` in
`packages/application/src/query/execute.ts`), so its merge takes exactly the
rows each scope's read put first. `test/transaction-order.test.ts` pins the
three points above and the paging over mixed shapes.

Ordering by absolute time is an owner decision, not made: instants alone
could be ordered by their UTC instant, but every total order must also
place a date among instants, and the domain leaves that open.
`compareTemporal` (`packages/domain/src/time.ts`) orders an instant against
a date only when the instant's own calendar date lies wholly outside the
date (`within_day` otherwise), and `temporalOrderingKey`, the domain's total
key for paging, sorts every instant before every date rather than among
them ([domain contracts](domain-contracts.md#timets--role-typed-time)).
Normalizing the instants alone would also move each date against the
`+09:00` instants of its own day, which is the same undecided question.

### Coverage run counts

`fetchRunCounts` is the `coverage` intent's `collectionRunCount`: each listed
source's exact number of visible fetch runs over its whole history. The
sources are applied before anything is counted, so a run of an unlisted
source is never read and cannot move a listed source's count. It replaced, for
that intent only, counting inside `overview`'s fetch-run list, which is the
newest 501 runs across every source and is unchanged for the operator
overview ([ADR 0047](adr/0047-mcp-client-connection.md)).

Cost, without table statistics (`test/source-run-counts.test.ts`, on
complete-CORE stores never analyzed): the plan searches
`idx_fetch_runs_source (source_id=?)` once per listed source and reaches each
run's seal, terminal report, session and exclusion by key; it scans no table,
builds no automatic index and sorts nothing. Rows read grow with the listed
sources' own run history; a whole-store scope reads every visible run once,
which `overview`'s own `COUNT(*)` of `fetch_runs` also does.
The same file is the differential: on 8 random stores inside the window it
returns the window's count for every scope, and on 8 random stores and a
fixed one past it the exact count, unmoved by an unlisted source's runs.

### The records a context is opened from

`kogane_financial_query` (and `GET /api/v2/query`), `kogane_context_open`,
`kogane_explain` and `kogane_reconcile_propose` open a query context on each
call. A context needs the source ids and the newest parse runs, which
`contextRecords` reads: about 3,500 D1 rows in production on 2026-12-25. Until
then these calls read the whole `overview` and dropped the rest of it: nine
whole-relation counts of about 6 million rows together, and each source's
artifact count, another 180,500. Both grow with the history, and on 2026-12-25 a
few minutes of such calls overloaded CORE.

The answers are the same. The `coverage` intent alone reports artifact counts,
so it alone reads `countedSources`, which still scans every visible artifact.
`packages/read-model/test/read-model.test.ts` holds `contextRecords` to its two
statements, and `services/app/test/context-records.test.ts` holds each call to
no count it does not report. The operator's overview page and
`kogane_store_read` with `view: "overview"` show the counts and still read them.

### Latest witness ranking

`listLatestBalances` ranks the witnesses of one group (source, parser family,
unit, account, metric, instrument) by the text of
`COALESCE(as_of, observed_at, '')`, greatest first, then by `id`. MyJCB
past-month balances rank by `detailMonth`. Sony Bank history breaks time ties by
capture and then by the CSV. Vpass and MyJCB bill totals rank by payment
month and then use the
[statement capture order](card-settlements.md#a-statements-capture) before `id`.
A correction can move the payment day earlier within a month. The selected
row keeps its exact date. A later fetch of a past month cannot displace it.
Mobile Suica SF ranks by movement day, then capture time and then balance
observation id. The parser writes the last movement of one capture last
([ADR 0104](adr/0104-mobile-suica-retained-history.md#amendment-2026-12-29-suica-balance-replay-order)).

Text order is time order only while every key of a group has one
shape. Which shapes reach one group, from every parser that writes
`balance_observations` (read from the parsers on 2026-11-21; production was
not read):

- A parser with a snapshot policy (`SNAPSHOT_DATASETS` and
  `ARTIFACT_SNAPSHOT_CONTAINERS` in `packages/parsers/src/snapshot-query.ts`)
  contributes only its current complete capture: `CURRENT_SNAPSHOT` admits
  one fetch run per source, parser, dataset and unit, each such parser has
  one dataset, and a group's key holds the parser and the unit, so every key
  of a group comes from one capture. The keys are the fetch instant, which the
  `observation_fetch_artifacts` view always writes in UTC with milliseconds
  (Mizuho, Prestia, SBI Shinsei, Money Forward, MyJCB J-POINT history); one
  provider time for the whole response (SBI VC Trade `statusDate`, else
  `meta.timestamp`; Sony Bank `updateDttm`; the SMBC and St.George recorded
  instant; Vpass `shokaiDate`, while the Vpass revolving rows carry neither
  `as_of` nor `observed_at`); or SBI foreign cash balances' per-row
  `businessDate`.
- Every other group spans captures, and its parser writes one shape: a
  calendar date (Mobile Suica, the MyJCB statement total, Vpass statement
  months as `YYYY-MM-01`, Sony Bank history in JSON and CSV), the fetch
  instant as `observed_at` (MyJCB J-POINT balance; V Point, read from its
  newest complete run only), a canonical UTC instant (V Point Pay events), or
  SBI VC Trade's `eventDatetime` (cashflow balances), which the audited
  captures carry only in the slash form, read as `+09:00`.

So no group of today's parsers mixes a calendar date with an instant, or two
offsets, and the ranking picks the greatest key in time. Limits, in shapes
the code accepts and nobody has observed:

- SBI VC Trade's `providerTimestamp` keeps an ISO date-time verbatim with the
  offset the provider wrote. Cashflow balances span captures, so an
  `eventDatetime` sent in UTC would put `Z` and `+09:00` text in one group,
  and the ranking could then be up to nine hours wrong.
- SBI foreign cash balances give one row per currency and metric, the current
  business day's (parser 0.2.3), so a group holds one witness of the capture.

Where a parser leaves `as_of` empty, `observed_at` (when the source displayed
a value) stands in for `as_of` (the time the value describes), and the two
are ranked as one kind of time.

### Rows a date window cannot place

The `from` and `to` filters keep a transaction only when its `as_of` starts
with a real calendar date (`CALENDAR_DATED_AS_OF` in `src/scope.ts`), and
then compare that date. A row whose `as_of` is null, a year-month
(`2026-03`), an impossible day (`2026-02-30`) or any other text is in no
window: a windowed `listTransactions` leaves it out, neither inside nor
outside the range. An instant, with or without a zone, starts with a date
and is placed by it.

`undatedTransactions` counts those rows. It reads the same derived set as
`listTransactions` (both wrap `currentTransactionsSql`),
applies the same `source`, `account` and `q` predicates, and keeps the rows
for which `(CALENDAR_DATED_AS_OF) IS NOT 1`, the exact complement of the
window's date check, grouped per source account. The windowed SQL is the
shipped text (the predicate moved into the constant unchanged; a test pins
the frozen text). `test/undated-transactions.test.ts` checks that the
count's derived set is the list's text byte for byte for every
scope, and, on five seeded random stores (about a quarter of their parses
never published) and eleven scopes each, that the unwindowed rows of a scope
are the rows the widest window places plus the counted ones, and that the
count per source account equals an independent calendar oracle over the
published rows. Its plan, on every CORE migration with no table statistics,
makes exactly the scans and searches of the windowed `listTransactions`
plan, as many times: only the final temporary B-tree differs (`GROUP BY` in
place of `ORDER BY`).

The `activity` intent of `kogane_financial_query` calls it once per scope
pair when a request has `from` or `to`, and names each source with such a
row as the gap `undated_rows_excluded`
([agent API](agent-api.md#rows-a-date-window-cannot-place)). Its cost is a
second evaluation of the derived transaction set per scope pair, the same
work as one `listTransactions` page, and only on windowed requests. The v1
`/api/transactions` route and `kogane_observations_list` read the same
windowed SQL and have no field to carry a reason, so they still leave these
rows out without saying so: a limit, not a guarantee that the window is
everything in scope.

### Raw download

`getRawDownload` re-checks, for the one requested hash and after the Access
authentication gate, that the raw object is reachable through a visible
artifact. It is independent of any list limit; the R2 read and the integrity
checks in `src/read.ts` are unchanged.

### Plans of the keyed reads

`test/statement-plans.test.ts` explains the reader's keyed reads on every
CORE migration with no table statistics, as D1 plans them: `listArtifacts`
(walks artifact ids down from the cursor, no sort), `getArtifact` (the artifact,
its parse runs by artifact, each run's observations by parse run),
`getObservation` and its provenance, `getRawDownload` (by hash) and
`parsingHealth` (unfinished jobs by status). It does the same for the events
reader (`src/events.ts`): `activity` and `obligations` walk the live-revision
partial indexes in key order with no sort, so a page stops at its `LIMIT`;
legs, allocations, settlements, raw locators and reported balances are reached
from the ids or account refs given. None reads a growing table from end to
end. `reconciliationSignals`' leg read is not in that list: without statistics
it starts from `economic_legs_basis (basis, role)`, every live cash-movement
increase or decrease leg, and filters the requested subjects afterwards,
although `economic_legs_subject` exists. The whole-set reads of the evidence
reader (`overview`'s counts and lists, `filterOptions`, and the grouped
`listTransactions`, `listLatestBalances`, `listPositions`) group or count first
by design (the table above) and are not keyed.

### Card snapshot currentness and current card usage

Which Vpass and MyJCB capture is current is defined once in `src/sql.ts`:
`MYJCB_LEDGER_SNAPSHOT_CTES` (`current_myjcb_snapshots`: the newest published
credit-ledger capture per connection, statement state and statement, the
payment month `myjcbStatementSlot` reads, where a pending capture is current
only while it is also the newest capture of its position,
[ADR 0016](adr/0016-myjcb-pending-statement-slots.md)) and
`VPASS_STATEMENT_SNAPSHOT_CTES` (`current_vpass_snapshots`: per card unit and
statement month, the newest fetch run whose statement pages all have an active
parse, whatever the family; [where it starts](#vpass-statement-slots)), with the
membership predicates
`MYJCB_LEDGER_MEMBER` and `VPASS_SNAPSHOT_MEMBER`. `listTransactions` composes
them unchanged.

`UNIT_CAPTURE_CTES` (`current_unit_captures`, `src/current-captures.ts`)
covers the parsers in `UNIT_CAPTURE_PARSERS`. Each of their artifacts restates
one whole fetch unit, such as one month, and the provider gives its rows no id
that stays the same between captures. `listTransactions` shows only the rows of
the unit's newest published capture that has rows. A pending, failed or empty
capture does not replace an older one. The rule ranks every published capture of
the listed parsers, one per unit and run, and only when Transactions is read. A
new parser of this kind joins the list, otherwise every capture adds its rows
again ([ADR 0143](adr/0143-d-point-observations.md)).

My Digital Connect reads the same month of a card under two units:
`unconfirmed:{alias}:YYYY-MM` until its bill is confirmed, then
`confirmed:{alias}:YYYY-MM`. The rule treats both as one unit. A confirmed
capture with rows ends the unconfirmed one for good, whichever was captured
last. Until then the newest unconfirmed capture with rows stays, also when the
page has become empty
([ADR 0148](adr/0148-mufg-card.md#amendment-2026-12-29-the-usage-of-the-unconfirmed-month)).

The
[Processor replay tests](../services/processor/test/unit-recapture-histories.test.ts)
take every listed parser through corrections, delayed and tied captures, an
empty month, malformed input and a repeated payload. After each publication
attempt they compare the visible rows and their originating artifact with the
expected month, and the newest and current runs with each quality cell. A
separate history checks that a later unconfirmed capture updates its cell while
Transactions keeps the confirmed rows.

St.George's first view and history search can space the same description
differently. `ST_GEORGE_OCCURRENCES` numbers the rows of each published
capture in stored order, grouping on the account, date, signed amount,
balance after the movement, description without spaces and category.
`ST_GEORGE_ROW` matches the first occurrence across captures, the second
across captures, and so on. This keeps two same-day debits separated by a
refund even if the bank spaces their descriptions differently. The original
observations and their external ids stay unchanged.

GLOBAL PASS activity pages follow the Vpass rule:
`GLOBAL_PASS_ACTIVITY_SNAPSHOT_CTES` (`current_global_pass_snapshots`) takes,
per source and month (the month in `activity-YYYY-MM.html` or
`activity-YYYY-MM-pN.html`), the newest fetch run whose activity pages of that
month all have an active parse, and every page of that run. A walked month is
one snapshot, so a page a newer run no longer shows is not current beside the
newer page 1 that shows its rows again. A run in which any page of the month has
no active parse (pending, or failed) is passed over for that month as a whole:
the month shows the newest earlier run whose pages all parsed, and nothing at
all while no run qualifies; the failed parse shows only in the parsing health
count and the artifact's parse history. With one page per month and run, which
every run stored before 2026-10-04 has, it selects exactly what the earlier
per-artifact-key ranking selected. `test/global-pass-snapshots.test.ts` compares
a frozen copy of that ranking on hand-built and random stores and on a scaled
store with the complete CORE schema and no table statistics, checks walked
months against an independently written model there, and checks the Transactions
plan: one pass over the artifacts for the eligible snapshots, as the per-key
ranking made, and the expected-page count and the current pages reached by
`idx_fetch_artifacts_run_role` (`fetch_run_id=?`), never by a scan per month
([ADR 0026's amendment of 2026-10-04](adr/0026-collector-unit-coverage.md#amendment-2026-10-04-global-pass-walks-every-page-of-a-month)).
The rule does not look at row counts: since `global-pass-activity@1.2.0` an
empty month is an `ok` parse with no row, so a newer run's empty page is its
month's current snapshot and an older run's rows for that month stop being
current. That limit is pinned by a test of the same file
([ADR 0026's empty-month amendment](adr/0026-collector-unit-coverage.md#amendment-2026-10-04-global-pass-empty-months-are-read-as-no-rows)).
What changed on 2026-10-08 is that the case is no longer silent:
`GLOBAL_PASS_EMPTY_MONTH_NOTICE_SQL` (`globalPassEmptyMonths`, served on
`/api/meta` as `globalPassEmptyMonths` and shown as a notice by the web app)
composes the same CTEs verbatim and names every month whose current snapshot
carries no row while an older eligible snapshot of the same month had rows: the
current run, the newest older run with rows and how many older runs had rows.
It reads nothing into the lists and moves nothing: the newer empty page stays
current, the older rows stay out, and a person checks the provider. A month
that was only ever empty, a newer run that is not current (failed, or a page
unparsed) and an older capture that was never a whole snapshot are not
reported; rows are those of the published parse, so an older capture re-parsed
to no row does not count. Every current snapshot is probed once for a row (an
`EXISTS` that stops at the first) and only a month whose current snapshot has
none probes its older snapshots, each by run and month through
`idx_fetch_artifacts_run_role`; the plan makes the snapshot CTEs' one pass over
the artifacts and no other whole scan
(`test/global-pass-snapshots.test.ts`: hand-built cases, an independent model
on a scaled store with empty captures, and the plan check;
[ADR 0026's notice amendment](adr/0026-collector-unit-coverage.md#amendment-2026-10-08-global-pass-empty-months-that-supersede-rows-are-reported)).

`currentCardUsageSql({ afterId, limit })` (`src/card-usage.ts`) composes the
same CTEs for purchase recognition: every current Vpass and MyJCB usage row with
its recognition key (the `bank_key` shape of migration 0044), resolved account,
identity policy family, provider state and decimal-v1 amount. On top of the
snapshot it keeps the newest fetch run per (resolved account, source, slot),
where the slot is the Vpass statement month or the MyJCB state and statement (a
pending MyJCB row must also come from the account's newest run of its position),
and then the latest observation per key. Ranking runs over the whole current set
before the `observation_id > afterId` cursor and the `limit` (1 to 1,000) apply.
Two identical Vpass rows on different pages of one capture are two keys and two
rows: the parser numbers identical rows per page, and since
`vpass-statement-page@1.2.0` every page after the first names itself in the
external id ([observations](observations.md#vpass-json-statement-observations)).
A later page whose published parse is still 1.1.0 keeps its old id, and so can
still share a key with the first page, until the re-parse that follows the
release reaches it.

A row's `statement_period` is the provider label verbatim (Vpass
`statementMonth`; MyJCB `_kogane.period`, which may be the collector's
relative `detailMonth-N`), and `snapshot_fetched_at` is the capture time: for
MyJCB the ledger artifact's own `fetched_at`, since a MyJCB snapshot is one
artifact. The read model never resolves a relative label. The domain does,
from exactly these two columns (`cardStatementPeriod`, rule
`relative-statement-period-v1`,
[observations](observations.md#relative-period-labels-are-resolved-from-the-capture-time)),
so every reader interprets a label the same way and the stored evidence stays
as the provider showed it.

#### Cost

The processor now reuses an empty stale-key result through migration 0064's
latched retirement proof ([ADR 0037](adr/0037-reconciliation-purchase-cost.md)).
A clean unchanged tick reads one operational singleton instead of invoking
`staleCardPurchaseKeysSql`; changed or unfinished retirement work still runs
this exact query, and recognition still reads its own current-usage page.
The proof listens to the existing CORE source/visibility revision and every
remaining current-usage/live-key dependency, including low-id changes. Its
contract version and conditional clean write protect deployments and races.
`purchase-retirement-cost.test.ts` derives the full-schema dependency closure
from SQLite bytecode, exercises overlapping checks and retries, and measures
the clean primary-key path without table statistics. The historical query
measurements below concern the query when it is invoked, not the clean skip.

D1 never runs `ANALYZE`, so its planner has no table statistics. Measured on
that basis: every CORE migration from 0001, no `sqlite_stat*` table, on
`bun:sqlite` and on workerd's SQLite through Miniflare, over the synthetic store
of `test/card-usage-scale-fixture.ts` at `FULL_SCALE` (three Vpass cards and a
MyJCB connection, 24 statement months, 180 daily captures after 18 monthly
ones, 2–3 pages of 30–60 rows per card-month): 268,575 transaction
observations, 8,829 artifacts, 10,869 current rows, 6,517 live recognised
events. Median wall time of the shipped plan and of the current one on
`bun:sqlite`, and of the current one on workerd (— not measured):

| Read                                           | Shipped   | Now    | Now, workerd |
| ---------------------------------------------- | --------- | ------ | ------------ |
| `currentCardUsageSql`, first page of 500       | 584 ms    | 411 ms | 520 ms       |
| `currentCardUsageSql`, mid-cursor page of 500  | 559 ms    | 397 ms | —            |
| `staleCardPurchaseKeysSql(100)`                | 10,786 ms | 503 ms | 589 ms       |
| `unrecognizedCardUsageCountSql()`              | 597 ms    | 467 ms | 501 ms       |
| `queryCardPurchases`, first unfiltered page    | 723 ms    | 536 ms | 927 ms       |
| `queryCardPurchases`, first page of one period | 643 ms    | 463 ms | 546 ms       |

About 300 ms of the unfiltered page on workerd is its whole-filter selection
of all 6,517 live events crossing the D1 binding, not a card usage read.

Doubling the history (360 daily captures, 522,943 observations, the same current
rows) took the shipped first page from 584 to 791 ms and the current one from
411 to 462 ms. The shipped plan started `current_rows` from every fetch run's
terminal report and walked every artifact, parse and observation of every source
before the snapshot filter; it now starts from `card_artifacts`, the members of
the current snapshots, and reaches the rest by key: through `CROSS JOIN`s, the
primary keys behind `observation_fetch_artifacts` and `observation_fetch_runs`,
`idx_parse_runs_artifact` and `idx_txn_obs_parse_run`; through the unchanged
left joins, the decimal-v1 primary key and, after `current_rows`,
`sqlite_autoindex_identity_observations_2`. The stale-key read probed each live
revision's keys once per current key (quadratic in the live and current sets);
it now names the revisions holding a current key once, through
`card_purchase_recognition_keys_key`. No index was added: a partial index on the
two card datasets saved about 10 ms. The shared capture rankings now start from
the publication pointers for the requested parsers. CORE 0108's covering index
`idx_published_parse_runs_parser` gives the MyJCB ledger captures, and that
ranking still visits their whole published history. The Vpass ranking starts
from [each card-month's newest captures](#vpass-statement-slots). The artifact
and run lookups use their primary keys through the visibility views. The
stale-key read and the unrecognised count use the same two selections.
The stale-key read still checks every live recognition key, by an anti-join on
the revisions that hold a current key. Until 2026-12-25 it used a row-value
`NOT IN`, for which SQLite reads the whole held set again for each key without a
match: every key of a revision whose deciding rows are gone, superseded and
retired revisions included. `tick-rows-read.test.ts` adds 550 keys of superseded
revisions, 100 of them without a match, to a store with 55 keys: the read grows
by about 4 rows a key, the `NOT IN` text by about 100. See
[ADR 0129](adr/0129-d1-rows-read-latest-state.md#parser-specific-capture-lookups-2026-12-21).
`card-usage-scale.test.ts` compares every read with the shipped text
(`card-usage-legacy-sql.ts`) on a smaller store and fails on a plan that scans
observations, parses, runs, reports or identity rows whole;
`KOGANE_CARD_USAGE_SCALE=full` builds this store and prints the timings.
`card-usage-differential.test.ts` makes the same comparison on small random
stores that draw every state the shipped reads handle, and every scenario of
`card-usage.test.ts` and `card-purchase-keys.test.ts` runs both texts. The MyJCB
currentness rules changed on purpose after the text was frozen
([ADR 0007](adr/0007-myjcb-statement-identity.md),
[ADR 0016](adr/0016-myjcb-pending-statement-slots.md)), so the row comparisons
run the shipped text with those rules substituted and its plan untouched
(`STATEMENT_SLOT_CURRENT_CARD_USAGE_SQL`, the rules restated as NOT EXISTS and
GROUP BY rather than window functions), and the random stores draw pending and
confirmed captures at positions 0 and 1 so that the substituted rules decide
rows; the plan checks run the unmodified shipped text. This proves the plan
rewrite and the rule change separately: the rewrite returns what the shipped
plan returns under the intended rules, not the shipped rows byte for byte.

### Vpass statement slots

`VPASS_STATEMENT_SNAPSHOT_CTES`, migration 0160,
[ADR 0129, amendment 2026-12-24](adr/0129-d1-rows-read-latest-state.md#amendment-2026-12-24-reads-that-start-from-the-rows-that-can-match).

- `vpass_statement_slots` holds each (source, card unit, statement month) that
  ever had a published statement page. Triggers on `published_parse_runs` fill
  it and the migration backfilled it. A row says where to look, never what is
  current, and is never removed. A migration that rewrites
  `fetch_units.unit_key`, as 0063 did, must run that backfill again.
- `vpass_slot_heads` walks a slot's pages newest first
  (`idx_fetch_artifacts_statement_month`) to the first one whose run is visible
  and has an active parse of every page of the card-month. Each page walked
  costs the pages of its unit in its run. A slot without a complete capture is
  walked to its end.
- `vpass_candidate_pages` offers every statement page of the runs with a page
  of the slot at that time, ties included. `eligible_vpass_snapshots` and the
  ranking after it are unchanged and decide which capture is current.

Current card usage, the stale-key read, Transactions and collection quality all
compose these CTEs. `vpass-statement-slots.test.ts` compares the ranking,
Transactions and collection quality with the text that reads every published
page, on random stores (`KOGANE_RANDOM_SEEDS`, 24 by default), and requires the
stores to tell apart a start that lacks any one of its predicates.

### Where Transactions starts

`currentTransactionsSql` (`src/sql.ts`, both `listTransactions` and
`undatedTransactions`) decides which captures it shows before it reads any of
their rows
([ADR 0129, amendment of 2027-01-01](adr/0129-d1-rows-read-latest-state.md#amendment-2027-01-01-transactions-starts-from-its-captures)):

- `transaction_parses` is every published parse that wrote a transaction: one
  covering-index step and one `idx_txn_obs_parse_run` probe per publication of
  the store.
- `transaction_captures` keeps the visible, eligible ones and applies every rule
  about a capture: the current-capture memberships above, the excluded
  `sony-bank-history-json`, and the `source` filter when there is one. An
  identity names its source or is the row's own id, so that filter cannot change
  a rank. An account, a date or a text is not in every identity, so those
  filters still come after the ranking.
- The captures' rows are then read by `idx_txn_obs_parse_run`, ranked and
  filtered.

The cost therefore follows the publications and the rows of the shown captures.
Superseded parses and the captures a rule leaves out cost no row. It still grows
with the publications and, for the parsers whose every capture takes part in the
ranking (most histories with an external id), with their stored rows.
`test/transaction-captures.test.ts` rebuilds the text that shipped before, pins
it by SHA-256, compares both on random stores that draw every kind of rule, and
checks that no step reads observations except by parse.

### Rows read by the latest-state reads

The shipped latest-state reads (`listLatestBalances`, `listPositions`, the
valuation pairs, the reward buckets) compute which capture of each container is
current inside every statement, from the whole stored history (issue
[#1491](https://github.com/risu729/kogane/issues/1491)). The app and MCP still
read them that way, on request. The Processor's scheduled lanes read the
[snapshot memo](#snapshot-memo) instead (ADR 0129, slice 2). The inline plans
without table statistics, as D1 plans them (`EXPLAIN QUERY PLAN` on every CORE
migration):

- `listLatestBalances` (`LATEST_BALANCE_CANDIDATES_SQL` in the app's form) scans
  `fetch_artifacts` three times through
  `idx_fetch_artifacts_source_dataset_time`: its own active chain,
  `eligible_snapshots` and `eligible_artifact_containers`. MyJCB past months and
  V Point runs start from the named parsers in `idx_published_parse_runs_parser`
  and look up each eligible capture's artifact and run by key. Each scanned
  artifact runs correlated probes: the visible-run checks (annotation, seal,
  terminal report), its unit reports, the expected-artifact count, the unit
  policy and unit success, its parse, publication and coverage claim, and
  `json_each` over the parse's warnings. The window functions then rank the
  whole set.
- `listPositions` walks every terminal report for its active chain and makes
  the two snapshot scans; its valuation pairs (`POSITION_VALUATIONS_SQL`)
  reach the positions by id and make the two snapshot scans again.
- `CURRENT_REWARD_BUCKETS_SQL` steps through the claim slots of most programmes
  on `reward_bucket_claims_v2_slot`, one newest published claim each. For V
  Point it takes the claims of the chosen run, which the scheduled read has from
  the memo and an on-demand read evaluates from the three V Point parsers
  (`ELIGIBLE_VPOINT_RUNS`). It still reads every J-POINT claim and the captures
  that decide which one is current.
- The card usage page and the stale-key read make the passes in
  [Cost](#cost) above.
- The Vpass binding insert of `identitySweep`'s empty-parse batch
  (`VPASS_BINDING_INSERT_SQL`, `packages/storage-d1/src/core/identity-store.ts`)
  joins `trusted_vpass_card_bindings` (migration 0057) by artifact. Until ADR
  0129's decision 4 (2026-11-25) its plan started from every binding artifact
  and, for each, searched every Vpass artifact, with the batch's candidates
  the innermost loop: binding artifacts times Vpass artifacts whatever the
  batch held, whenever it held an empty parse of any source (about 9.4M rows in
  the run of 02:02 UTC on 2026-11-25). Its joins are now `CROSS JOIN`s, which
  SQLite never reorders, so the candidates are the outer loop and the only
  scan, and each reaches its run, parse and bindings by key. The frozen text
  (`services/processor/test/vpass-binding-insert-legacy-sql.ts`) selects the
  same rows on both scaled stores (`tick-rows-read.test.ts`), and over every
  policy-2 identity run of those stores (260 and 510) its select reads 37 and
  38 rows per candidate, against 1,766 and 3,500 before; the insert's probes
  and triggers add a constant per candidate.

`services/processor/test/tick-rows-read.test.ts` measures workerd's own
`meta.rows_read` per call through each statement's real caller, on two
synthetic stores with the same current balances, positions, reward buckets and
stale keys over 30 and 60 capture days
(972 and 1,942 artifacts: the card store of `card-usage-scale-fixture.ts` at
`STATEMENT_CI_SCALE`, plus a V Point run, an SBI Securities positions run and
their reward claims per day), copied into Miniflare D1:

| Statement                            | Caller               |        30 days |        60 days | Growth | Rows returned |
| ------------------------------------ | -------------------- | -------------: | -------------: | -----: | ------------- |
| `latestBalanceCandidatesSql("memo")` | `captureFixedInput`  |   861 (37,703) |   861 (74,953) |   1.00 | 20 / 20       |
| `listPositions` on the memo          | `runReportJob`       |   385 (20,041) |   385 (39,791) |   1.00 | 3 / 3         |
| `positionValuationsSql("memo")`      | `runReportJob`       |    79 (12,371) |    79 (24,401) |   1.00 | 3 / 3         |
| `currentRewardBucketsSql("memo")`    | `captureRewardInput` |     60 (8,571) |    60 (17,101) |   1.00 | 2 / 2         |
| the memo walk (`insertMembers`)      | `ensureSnapshotMemo` |            968 |          1,448 |   1.50 | (insert)      |
| `STALE_CARD_PURCHASE_KEYS_SQL`       | `cardPurchaseSweep`  | 6,279 (13,516) | 9,248 (24,089) |   1.47 | 5 / 5         |
| `currentCardUsageSql` page           | `cardPurchaseSweep`  | 5,755 (12,725) | 8,626 (23,137) |   1.50 | 68 / 85       |
| `BALANCE_COVERAGE_SQL`               | `captureFixedInput`  |            224 |            224 |   1.00 | 2 / 2         |
| Vpass binding insert                 | `identitySweep`      |     3 (75,890) |    3 (283,740) |   1.00 | (insert)      |

Rows read are per call; in brackets, the shipped inline read the lane made
before ADR 0129's second slice, and for the two card reads the text before
migration 0160. The memo-backed reads start from the memo's
members. On these stores doubling the history costs no extra rows for the
latest balances, the positions, their valuations or the current reward buckets.
Before the
[slot lookup](adr/0129-d1-rows-read-latest-state.md#amendment-2026-12-23-reward-claims-by-slot)
the memo-backed bucket read cost 290 and 530 rows. The walk that stores the memo
runs once per snapshot-input revision. Until migration 0161 the balance and
position reads also visited every published parse of the history parsers (MyJCB
statement totals and ledgers, Vpass statement pages, SMBC transactions: every
published row of a parser that no snapshot rule governs is current) and cost
6,711 / 12,711 and 3,108 / 5,808 rows; they now start from the
[balance slots](#balance-history-slots) and from the parsers that write
positions. The card reads grow with the MyJCB ledger captures and
with the statement months; the Vpass binding
insert reads a constant per candidate (the table's call reaches no Vpass run; in
brackets, the joins' order before decision 4). The report job's second run over
unchanged inputs reads 3 rows at either size (its skip gate,
[calculation and reports](calculation-and-reports.md)); before ADR 0129's first
slice it read as much as its first, about 52,500 and 104,000 rows, only to find
the report it stored, and its first run now reads 946 rows at either size. The
current-snapshot selections (container snapshots, MyJCB past months and V Point
runs) took 13,432 rows at 30 days and 26,562 of 55,113 at 60 days. The 60-day
memo-backed read takes 861 rows. This comparison runs the previous capture
chain on the same stores as well. At 60 days the old selections cost 43,939 rows
and the whole old inline read cost 73,389.

The balance coverage measurement adds two V Point coverage claims per capture
day after the other measurements, preserving the original reward fixture. A new
capture reads two claims at both history sizes. The test bounds this statement
at 250 rows and five more rows at twice the history. See
[ADR 0129](adr/0129-d1-rows-read-latest-state.md#coverage-for-balance-candidates-2026-12-21).

The test fails when a statement's growth exceeds its ceiling (1.1 for the
memo-backed reads and the Vpass binding insert, 1.8 for the walk, 1.7 for the
card reads) or when a memo-backed or card read at 60 days reads more than its
measurement plus about a tenth, so a read that falls back to the inline
selection, or starts to grow faster with history, fails it; a read made cheaper
passes, and its PR restates the numbers above and lowers the ceiling. That these
reads do not grow with history, issue #1491's acceptance, is a test for the
memo-backed reads and the Vpass binding insert and a `test.todo` for the others.
`tick-query-plan.test.ts` checks the `SCAN` steps of every statement a tick
prepares: a whole read of a growing table is either bounded (with the reason) or
an exception that names the issue removing it and an expiry date after which the
test fails (ADR 0129, decision 8). Nested searches, automatic indexes and
per-row probes pass it; its one-capture store does not reach the Vpass binding
insert, whose plan `tick-rows-read.test.ts` checks instead.

### Snapshot memo

`packages/read-model/src/snapshot-memo.ts`, migration 0108, ADR 0129 slice 2.

- **Snapshot-input revision.** `core_snapshot_input_revision` is a one-row
  counter that triggers move on every write of the tables that decide which
  capture is current (`SNAPSHOT_INPUT_REVISION_LEDGER` in
  `src/source-revision.ts`: parse runs, publications and their events,
  coverage claims, snapshot policies, fetch run seals and annotations). Each
  of them is also in the CORE ledger. The acquisition tables are not: a run's
  rows are fixed once it is sealed, and the selections read sealed runs only.
  `test/source-revision.test.ts` checks that the triggers are exactly the
  ledger and that a write of each table moves the counter.
- **Container registry.** `snapshot_selection_containers` holds each (source,
  parser, dataset, unit, MyJCB connection) that has a published parse, filled
  by a trigger on `published_parse_runs` and backfilled by the migration. A
  shared dataset name (`realised-gains` of SBI and Sony) is walked only with
  the parser that publishes it.
- **The walk.** `SNAPSHOT_MEMBERS_SQL` starts at each registered container's
  newest capture (`idx_fetch_artifacts_source_dataset_capture`, partial so that
  no other plan moves to it) and stops at the first one the shipped rules call
  eligible; tied captures are ranked by group id as `snapshotCtes` ranks them.
  The V Point runs walk terminal reports newest first
  (`idx_fetch_run_reports_terminal_completion`), and the MyJCB past months
  walk each connection. Its members are ids: every sealed artifact of each
  current group, with the parser (and the version the policy requires), and
  the current V Point run. `test/snapshot-memo.test.ts` checks the members
  against the shipped selection on random stores (`KOGANE_RANDOM_SEEDS`,
  24 by default) and the scaled card store.
- **Storing.** `ensureSnapshotMemo` (Processor,
  `services/processor/src/snapshot-memo-step.ts`) reads whether this build's
  key exists for the current revision and core epoch; if not, one batch drops
  the keys of other revisions with their members, adds the key and inserts the
  walk's members (`STORE_SNAPSHOT_MEMO_SQL`). The key's digest is the SHA-256
  of the walk's text, pinned as `SNAPSHOT_SELECTION_DIGEST` (a test fails when
  the walk changes and the pin does not), so two builds during a rollout keep
  their own keys.
- **Reading.** A memo-backed statement names this build's current key in its
  own text. When there is none (a write moved the revision since the memo was
  stored), it fails with SQLite's "malformed JSON" error as soon as it needs a
  member, instead of reading an empty set; `withSnapshotSelection` then stores
  the memo again and repeats the read, and after two attempts reads the
  shipped selection inline. The balance and position reads start from
  `memo_member_parses`, the published parses of member artifacts and of the
  current V Point runs, and from the
  [history parsers' own starts](#balance-history-slots). Both are supersets; the
  shipped predicates still decide each row. `test/snapshot-memo.test.ts` checks
  every memo-backed read against its inline text on the random stores and the
  scaled card store.
- **What it does not change.** The app and MCP never read or write the memo.
  The report job's skip gate stays keyed on the CORE revision: its inputs
  include exact decimals (`observation_decimal_values`) and restrictions,
  which move the CORE revision and not the snapshot-input one.

### Balance history slots

`memoBalanceChain` and `memoPositionChain` in
`packages/read-model/src/snapshot-memo.ts`, migration 0161,
[ADR 0129, amendment 2026-12-24](adr/0129-d1-rows-read-latest-state.md#amendment-2026-12-24-reads-that-start-from-the-rows-that-can-match).
Only the memo-backed reads use them.

- `balance_history_slots` holds each (parser, source, fetch unit, account,
  metric, instrument) that ever had a balance observation, published or not. A
  trigger on `balance_observations` fills it and the migration backfilled it. A
  row says where to look, never what is current, and is never removed. A
  migration that rewrites `fetch_units.unit_key`, as 0063 did, must run that
  backfill again.
- `balance_slot_heads` walks the balances of a slot's account, metric and
  instrument newest first (`idx_balance_observations_newest`) to the first
  current one of that parser, source and unit. Slots of a parser with a snapshot
  policy are left out, as are those of the parsers the read admits only through
  the memo.
- `memo_candidate_balances` offers every balance of the member parses and
  usually the head of each history slot. For Mobile Suica SF the head gives the
  last movement day. Seek the newest eligible capture containing that day in the
  slot, breaking capture-time ties by id. Sony history needs every capture at
  its own slot head's time. For a Vpass or MyJCB bill the walk's row gives the
  latest payment month and a lower bound on capture time. The
  `idx_fetch_artifacts_source_dataset_capture` index supplies captures at or
  after that time in the parser's dataset (`statement-page` or `credit-detail`).
  Keep their totals in the same month, even when a correction moves the payment
  day earlier.
- `position_parsers` holds each parser that ever wrote a position, filled the
  same way. The position read visits the published parses of those among them
  that no snapshot policy governs. Every row of such a parser is current, so the
  read would grow with its history; no parser is in that state today.

`balance-history-slots.test.ts` compares the latest balances, the positions and
the position cut with their inline texts on random stores
(`KOGANE_RANDOM_SEEDS`, 24 by default), and requires the stores to tell apart a
start that lacks any one of its predicates. `tick-rows-read.test.ts` also checks
an account without new transactions, whose captures all repeat its newest date:
318 rows after 30 and after 60 captures.

## Parity proof

`services/app/test/read-model-parity.test.ts` seeds one
synthetic D1 fixture through the ingest Worker with: an unsealed run, a
pending parse, a failed parse, a superseded parse, a `kogane-synthetic` run,
an excluded run whose raw object is therefore unreachable, one raw object
referenced by two runs, a partial (non-success) sealed run, an empty successful
snapshot after a complete one (balances and positions), and source text that
contains `parse_runs` and `fetch_artifacts`. It runs the frozen legacy adapter
and the new reader for every list and detail read with every accepted filter,
asserts identical result sets and order, and asserts each result against an
independently written expected set. A second case seeds 5,001 balances and
positions and checks that both paths refuse the candidate set with 413 and
page positions identically.

`packages/read-model/test/read-model.test.ts` applies the production
migrations to an in-memory SQLite, runs every read through a plain SQLite
executor (proving the reader is not tied to D1), and checks that every SQL
text names a sealed `observation_*` view, contains no bare Layer A table,
excludes pending parses wherever recorded results are shown, applies the
filter after ranking and before paging (for Transactions every filter but the
source), and treats source data that looks like
SQL as a bound argument.

## Deploy order and rollback

PR-04 had no migration and no writer change. Since PR-05 the reader depends
on migration 0026 (`published_parse_runs`) and on the observation-pipeline
writer that maintains it, and since A03 on migration 0025
(`dataset_snapshot_policies`, `parse_coverage_claims`; see
`docs/parser-coverage.md`); the order is schema → writer → reader and the
rollback rules are in `docs/publication-gate.md`. `packages/read-model` is
vendored by relative import, so there is no separate artifact to publish.

Verified locally with synthetic data: the CI checks (today
`mise run //<workspace>:ci`) of `packages/read-model`, `services/app`,
`experiments/observation-pipeline-local`, and the repository-wide guards
(`mise run ci:root`). Not verified: production data.

## Balance projection reader

`src/balance-projection.ts`, `src/balance-projection-sql.ts`,
`src/balance-projection-reader.ts` and `src/authority.ts` add the latest-balance
read model of design review D10/D11. The pure builder produces the rows of one
snapshot; `BalanceProjectionReader` is the named reader over them, with the
same rule as the rest of this package — a route calls a method with a typed
input and never sees a table name or composes SQL.

The reader's queries are one keyed range scan of
`current_balance_projection_order` per page, plus a coverage roll-up and an
exact-arithmetic subtotal over the filter scope. `legacyLatestPage` serves the
v1 `/api/balances` window from the same rows in the same order, which is what
the compatibility adapter uses. See
[Balance read model](balance-read-model.md) for the contract.

## Collection quality

`src/collection-quality.ts` ([ADR 0045](adr/0045-collection-quality-read.md))
holds the SQL behind `GET /api/collection-quality`,
`GET /api/collection-quality/<sourceId>` and
`GET /api/collection-quality/<sourceId>/accounts`
([ADR 0088](adr/0088-collection-quality-per-account.md)), and the bounded
reads of the status view `GET /api/collection-quality?view=status`
([ADR 0045, amendment of 2026-11-19](adr/0045-collection-quality-read.md#amendment-2026-11-19-a-status-view-one-line-per-configured-job)):
`STATUS_OCCURRENCES_SQL` (the newest 101 receipts per job, by
`UNIQUE(schedule_id, nominal_at)`) and `STATUS_RUNS_SQL` (the newest 100 visible
fetch runs per source, by `idx_fetch_runs_source`, with whether each succeeded),
whose plans `test/collection-quality-status.test.ts` checks without statistics.
`packages/application/src/query/collection-quality-status.ts` composes them with
`SCHEDULE_QUALITY_SQL`, `STATUS_WAITING_CELLS_SQL`, `STATUS_CELL_FACTS_SQL` and
`STATUS_CURRENT_CAPTURES_SQL`.
`packages/application/src/query/collection-quality.ts` maps its rows to the
contract and the closed reason codes. It is not an `ObservationReader` method:
like the dated reads it is composed by an application query over an executor.

| Text                          | Reads                                                                                                                                                                          | Bound                                                                   |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------- |
| `SCHEDULE_QUALITY_SQL`        | every `collection_schedules` row, its newest receipt by `nominal_at` (the unique index) and its held lease                                                                     | 201 rows; more is refused                                               |
| `SOURCE_JOBS_SQL`             | the `collection_schedules` rows of the given job sources (one CORE source's jobs) and the failure code of each one's newest receipt                                            | scans the configured jobs by primary key; one row per job of the source |
| `TERMINAL_QUALITY_SQL`        | the `collection_runs` rows of exactly the (collector, run id) pairs a receipt names, with the newest `registered` stage and the visible fetch run                              | the pairs given                                                         |
| `UNREGISTERED_QUALITY_SQL`    | never-registered terminals of the given collectors, once per run by its newest row, grouped by code                                                                            | every row of those sources, by index; grows with history                |
| `SOURCE_QUALITY_SQL`          | every visible source and its newest visible fetch run, read by id                                                                                                              | 201 rows; more is refused                                               |
| `CELL_QUALITY_SQL`            | one source's visible artifacts named by a dataset, a job or a recorded parse; their jobs, parses, publications, claims and unit outcomes; current membership                   | 501 cells from an offset                                                |
| `ACCOUNT_COVERAGE_SQL`        | the cell read's CTEs unchanged, plus the accounts the newest and current captures' sealed identity observations map to                                                         | 2,001 cells, unpaged; more is refused                                   |
| `STATUS_WAITING_CELLS_SQL`    | for every given source in one statement, the cells with a dataset whose newest capture has no publication, each with the newest published capture of the dataset's other cells | 2,000 cells per source, unpaged; a source with more is refused          |
| `STATUS_CELL_FACTS_SQL`       | what the view says about the newest capture of each given cell: parse states, failure codes, unit outcome and whether its source's newest run has it                           | the cells given, and the runs of the given sources                      |
| `STATUS_CURRENT_CAPTURES_SQL` | the current capture of each given cell, for the unpublished cells that were once published                                                                                     | the cells given                                                         |

The summary and cell contract is version 5. Latest receipt terminals and
unregistered-run groups expose nullable `failureCode` from the validated failed
terminal code in `collection_runs.provider_failure_code` (migration 0086). It is
separate from `blockedCode`, which explains registration. `safeCode` maps
hyphens to underscores; a code outside the display grammar
`^[a-z][a-z0-9_]{0,63}$` becomes `unclassified`. Legacy rows remain NULL.
Unregistered groups distinguish both stored codes, so different provider
failures are not collapsed into one registration refusal. HTTP, MCP and the
quality page use the same application result and show the code beside the failed
attempt. The per-account contract version is independent.

`collection-quality-terminals-legacy-sql.ts` freezes the shipped terminal reads.
Differential tests on a seeded 180-run store show that aggregating the new
groups back by collector and registration code preserves counts and newest
timestamps, and terminal projections differ only by the new field. Plans without
statistics retain indexed source/run reads.

A cell is (dataset, parser, fetch unit, period, MyJCB statement state,
currentness rule). Its newest capture is its newest fetch run by capture time;
its current capture is the newest fetch run with a member of the current set,
decided by `current_global_pass_snapshots`, `current_vpass_snapshots`
(`VPASS_SNAPSHOT_MEMBER`), `current_myjcb_snapshots` (`MYJCB_LEDGER_MEMBER`), or
the shipped SMBC request-key, MoneyForward account-month, V Point complete-run
and MyJCB past-month connection CTEs of `src/current-captures.ts`, or
`activeStateProjection` with `completeSnapshotCandidates.currentMember`. The
unit-capture rule has no CTE here. Its unit is part of the cell key, so the
cell's own rule names the same capture, with three exceptions. An
`mufg-card-unconfirmed-usage` cell keeps naming its newest capture after the
bill was confirmed, while Transactions lists the confirmed cell's rows. A
`d-point-history`, `jal-mileage-bank-miles-activity`, `smart-ex-points-history`
or `wester-points-history` cell whose newest capture is empty names that capture
(`published_without_observations`), while Transactions still lists the older
rows. A parser whose container policy names a version (foreign positions only,
[why](parser-coverage.md#when-a-release-pins-its-parser-version)) is current in
its cell only at that version. CTEs and
partition expressions are shared unchanged with Transactions and Balances.
Request keys and connection prefixes are opaque stored identifiers, not new
date/account inference; the existing authenticated reader boundary is unchanged.
A V Point cell needs its own published eligible parse as well as complete run
membership. A published parse without a stored coverage claim carries
`coverage_not_recorded`; stored incomplete/unknown claims still carry
`coverage_incomplete`. Neither current membership nor publishing proves full
provider-history completeness. `UNCOMPOSED_QUERY_RULE_PARSERS` is empty today,
but pinned against the lists' parser guards to detect a future withheld rule. A
capture no job or parse names is its own cell, shown only while it is newer than
every parsed capture of its slot. The read counts the rows of the newest
capture's published parses; an empty current capture stays `current` with
`published_without_observations`, which never proves an empty provider history.
The GLOBAL PASS months where an empty capture supersedes an older one with rows
are also named by `globalPassEmptyMonths` (the Queries table). A
`container-snapshot` cell is current in the sense of the Balances and Positions
reads: outside `UNIT_CAPTURE_PARSERS` the Transactions read applies no snapshot
selection, so the transactions a snapshot parser also emits
(`sbi-shinsei-top-balances-and-activity`) stay listed from a capture this read
calls not current.

**Freshness** (`collection-freshness-v1`,
`packages/domain/src/collection-freshness.ts`) is computed by the application
query, not in SQL: every summary, cells and account answer counts ages to one
instant, `freshnessAsOf` (the route's request time), in Asia/Tokyo civil days. A
cell's age is its current capture's; a source's is its newest visible fetch
run's, whatever that run's outcome. The cells and the account view read the
source's own jobs (`SOURCE_JOBS_SQL`) to tell what the source waits on;
`ACCOUNT_COVERAGE_SQL` itself is unchanged. In the account view every period
ages its own named capture independently of standing; a data type and account
carry their newest named capture's freshness
([ADR 0088, amendment of 2026-11-08](adr/0088-collection-quality-per-account.md#amendment-2026-11-08-freshness-per-account-data-type-and-period)).

### Cost

For the status view, `STATUS_WAITING_CELLS_SQL` reads every enabled source in
one statement, after the view's small reads. D1 compiles a statement on every
call: one statement per source paid that for each of them, and on 2027-01-01 D1
refused the view as overloaded
([ADR 0045, amendment of 2027-01-01](adr/0045-collection-quality-read.md#amendment-2027-01-01-the-status-view-reads-every-source-in-one-statement)).
It answers the unpublished cells only and starts from them: it looks for the
artifacts that lack a publication, and groups the captures of their slots
(dataset, unit and period) and no others. Of the published cells the view needs
one time per dataset, the newest, which comes on the rows of that dataset's
unpublished cells. Looking for the missing publications still passes every
stored artifact, parse job and recorded parse once, so the read grows with the
history, but slower. It runs no snapshot rule. `STATUS_CELL_FACTS_SQL` is given
the cells it found and reads their states by key. The two are separate because
SQLite expands a CTE's whole text at every reference: in one statement the facts
cost more to compile than to run. `STATUS_CURRENT_CAPTURES_SQL` then asks the
rules about the unpublished cells with an older published capture, because no
other can be current; most days there are none or a few. A cell waiting for
publication needs the same current-capture rule as the detail page. The status
read skips the identity, observation and claim summaries, and units with no
file.
[ADR 0045](adr/0045-collection-quality-read.md#status-cell-reads-2026-12-21)
records the equivalence and D1 measurements.

D1 has no table statistics. `test/collection-quality.test.ts` checks every plan
on a complete-CORE store with none: the summary reads are keyed by job, run and
source. `UNREGISTERED_QUALITY_SQL` reads every `collection_runs` row of each
visible collector source on each call through `collection_runs_run (source)`, so
it grows with the terminal history (measured once in review on a loaded machine
with every row never registered, the worst case: about 20 ms at 4,000 rows, 200
ms at 16,000; not asserted). The cell read reaches the source's artifacts by
`idx_fetch_artifacts_source_dataset_time (source_id=?)`, its runs by
`idx_fetch_runs_source` and their units by `idx_fetch_units_run`, and every job,
parse, publication, claim and unit report by key. Observation tables are counted
by published parse id; eligible sealed identity runs and current mapping
revisions are read by key. Unit-only attempts join the newest declared units by
run id. Its only whole-store passes are inside the composed snapshot CTEs, the
passes the Transactions, Balances and Positions reads already make, and each is
evaluated once (an `IN` list materialized once, or an automatic index built
once), never per row. A per-source CTE is reached only from a cell of its
dataset: measured once on `bun:sqlite`, a Sony Bank page took the same time with
0 or 2,000 GLOBAL PASS pages in the store (not asserted). On the test's original
scaled store (90 daily captures of four sources) one source's cells took roughly
10 to 50 ms on `bun:sqlite`. The amendment's fixture also exercises SMBC,
MoneyForward, V Point and MyJCB past-month captures and checks the same indexed
plan boundaries; timings are indicative, not asserted. Not measured on remote
D1; no production scope/completeness proof is claimed.

`ACCOUNT_COVERAGE_SQL` ([ADR 0088](adr/0088-collection-quality-per-account.md))
selects from the cell read's CTEs (`CELL_RESULT_CTES`, everything up to
`cq_result`); `CELL_QUALITY_SQL` is that text with its page `SELECT`, byte
for byte the text that shipped before the split, which
`test/collection-quality-cells-legacy-sql.ts` freezes with its SHA-256. The
current page and the account read's cells equal the frozen page row for row
on the scaled store for every source and offset
(`test/collection-quality.test.ts`) and on 24 seeded random stores with
identity rows (`test/collection-quality-differential.test.ts`). The account
read adds, per capture artifact, the published parse, the newest sealed
eligible identity run, its identity observations, their current account
mappings and accounts, each by key; it reads no observation table. The
current capture's members and the per-cell account lists are joined through
automatic indexes over its own CTEs, built once; the plan check asserts all
of this without table statistics. On the scaled store it took roughly 2 to
110 ms per source on `bun:sqlite`, about what the cell page took (printed,
not asserted); that store has no identity rows, so the added cost grows with
the identity observations of the captures it reads, which is not measured.

## Knowledge selector

`src/economic-selector.ts`
([ADR 0058](adr/0058-knowledge-selector-and-reconstruction-adapter.md)) is the
SQL half of the knowledge selector: it loads, for a scope of accounts, every
event the scope touches and everything that decides its revision in force at a
cut, and `selectAdopted` (`packages/domain/src/knowledge-selector.ts`) resolves
and filters. Like the dated reads it is composed by an application query over an
executor (`queryReconstructedState`), not an `ObservationReader` method;
`GET /api/v2/reconstructed-state` and the agent tool
`kogane_reconstructed-state_read` reach it through `readReconstructedState`
([reconstructed state](reconstructed-state.md#http-agent-tool-and-page)).

| Text                                                 | Reads                                                                                                                                 |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `SELECTOR_EPOCHS_SQL`, `LOG_EXTENT_SQL`              | the current core epoch, the current identity epoch, the epoch's first and last commit                                                 |
| `INSTANT_CUT_SQL`, `COMMIT_AT_SQL`                   | the commit an instant resolves to (largest sequence with `known_at` at or before it), the `known_at` of a sequence                    |
| `SEED_EVENTS_SQL`                                    | events whose legs name an account as `account:<id>` or as the bare id                                                                 |
| `REVISIONS_SQL`, `POINTED_BY_SQL`                    | every revision of the given events; the events whose revisions point at given revisions                                               |
| `CLAIMS_SQL`                                         | every claim of the given events through `economic_revision_claims` (legacy purchase keys and accepted settlements included)           |
| `KEY_HOLDERS_SQL`, `ALIAS_HOLDERS_SQL`               | every event holding a given (book, key) in any of the view's three sources, or a given (book, alias class)                            |
| `LEGS_SQL`, `TIMES_SQL`, `EFFECTS_SQL`, `SEALS_SQL`  | the children of the given events                                                                                                      |
| `COMMITS_SQL`, `SUBJECTS_SQL`, `PINS_SQL`            | the commits seals name; the account each leg subject names; the current revision of `account_mapping:` and `instrument_mapping:` pins |
| `ACCOUNTS_SOURCES_SQL`                               | the sources each listed account's current mappings come from, for the query's reported-container check                                |
| `LOT_INSTRUMENT_IDENTIFIERS_SQL` (application, lots) | every identifier any of whose mapping revisions names a given instrument, with whether its current one does (ADR 0059)                |

The closure (supersession both ways, claim holders) repeats until it adds
nothing; one load answers any cut of the epoch. Every read stops one row past
its bound (`SELECTOR_BOUNDS`) and the load is refused, never cut.

### Cost

`test/economic-selector.test.ts` checks every statement's plan on the complete
CORE schema without table statistics: each reads by primary key or by
`economic_legs_subject`, `economic_event_revisions_superseded_by`,
`economic_claims_key`, `economic_claims_alias`,
`card_purchase_recognition_keys_key`, `card_settlement_candidates_bank` and
`card_settlement_decisions_event`; the view's arms are each searched by event
id. The whole reads left are the JSON argument, the schema catalogue, the
identity epochs read newest first (one row) and, in `ACCOUNTS_SOURCES_SQL`, the
operator-curated mapping table, once for the whole scope (no index by account;
ADR 0116). Two reads grow with history: the seed reads every leg ever written on
the account, and `INSTANT_CUT_SQL` walks the commits made after the instant
along the primary key (no index orders `known_at`). Measured once on
`bun:sqlite`, not asserted: 1,500 touched events with 4,500 revisions among
64,500 commits loaded in 63–76 ms, and an instant near the log's start resolved
in 17–20 ms. The selector's load alone is not measured on workerd or D1. The
route's whole answer, the dated reads and the fold included, is measured by
`packages/application/test/reconstructed-state-scale.test.ts`, which also checks
the plan of every statement the route runs, and on workerd over a local D1 by
`services/app/scripts/reconstructed-state-workerd.ts` (ADR 0058, amendment of
2026-10-09).

`LISTED_ROWS_SQL` (`src/listed-rows.ts`,
[the change by the bank's list](reconstructed-state.md#the-change-by-the-banks-list))
reads, for each asked balance, the published list pages of its fetch run and the
account's rows on them: every step by key, with a list of asks bound as JSON,
and past 20,000 rows no change is split. The same scale test checks its plan.

`LOT_INSTRUMENT_IDENTIFIERS_SQL`
(`packages/application/src/query/lots-on-selection.ts`, ADR 0059) is, like
`ACCOUNTS_SOURCES_SQL`, one pass over a mapping table: no index orders
`instrument_mappings` by instrument, and adding one would be a migration. Its
currency check searches the `(identifier_id, revision)` key, and its plan
without statistics is tested (one scan of the table, nothing else whole).
Measured by the reviewer on `bun:sqlite`, not D1, not asserted, for the
statement before it also returned remapped identifiers: about 0.3 ms at 1,000
mapping rows, 2.3 ms at 10,000 and 11.5 ms at 100,000, linear. The same script
on the current statement gave 0.2, 2.1–2.2 and 5.5–6.0 ms. D1 reads every
mapping row on every query.

### Sony Bank history transactions

Since 2026-11-08, `transactionsSql` excludes every release of
`sony-bank-history-json` before identity ranking. Only the official CSV supplies
current deposit history transactions; missing CSV produces no JSON fallback.
HTTP, MCP and reported financial queries share this reader. The local
experiment's separate reader applies the same exclusion. JSON balances and
recorded evidence remain unchanged
([ADR 0092](adr/0092-sony-history-csv-only.md)). `test/sony-csv-history.test.ts`
compares literal frozen shipped SQL on scaled/random full CORE stores, including
paging and source/account/date/text scopes; only JSON transactions differ.
Without table statistics, the query retains the same access paths and their
multiplicity; SQLite may reorder indexed seeks.
