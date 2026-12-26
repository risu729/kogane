# Operations: health signals, load budgets, retention and recovery drills

Non-sensitive observability, the D1-oriented load harness, retention classes
and the recovery drills the design review asks for (root review 08 section 2,
architecture addendum 12 sections 5-8). This page says what exists today, what
is a gap, and what is explicitly not decided here.

Nothing on this page carries an amount, an account number, a member id, a token
or a provider URL. Operational monitoring gets ids, routes, safe codes, counts
and durations; the numbers themselves are read through the authorized audit
path. The exception is a collector's `collector-trace` lines
([below](#collector-trace-lines)), which carry redacted provider URLs and
text, never a secret.

Operator _actions_ — request a collection, re-register a run, replay a parse,
rebuild the read model, refresh a session, read what happened — are the
operations API: [ops-api.md](ops-api.md). This page is about the signals, the
budgets, the retention classes and the drills.

## 1. Health signals

Root review 08 section 2 asks for coverage of the same subject range from
Layer A through to the read model, not just "no failed jobs".

| Signal (review 08 section 2)                        | Where it is served today                                                                                                 | Gap                                                         |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------- |
| Latest sealed artifact arrival                      | pipeline `GET /status`: `freshness.latestSealedAtMs`, `freshness.latestSealedArtifactFetchedAtMs`                        | -                                                           |
| Eligible / unsupported / oversized reasons          | evidence-browser metadata API (parse health); pipeline safe failure codes on jobs                                        | Not aggregated into one "why is there no job" counter       |
| Oldest pending age, per-lane backlog                | pipeline `GET /status`: `lanes.<lane>.{pending,running,done,failed}`, `lanes.<lane>.oldestPendingAgeMs`                  | -                                                           |
| Parsed Layer B versus sealed identity               | identity audit (`docs/identity-audit.md`)                                                                                | Not exposed as a single coverage percentage per source      |
| Latest complete snapshot                            | complete-snapshot projection used by every reader                                                                        | Not surfaced as a freshness signal on `/status`             |
| Raw integrity verification result                   | raw-evidence verification tables                                                                                         | Not summarised on `/status`                                 |
| Notification backlog                                | pipeline `GET /status`: `workItems.unprocessed`, `workItems.oldestUnprocessedAgeMs`                                      | -                                                           |
| Unregistered shared-R2 terminals                    | Processor `GET /internal/health`: `registration.unregistered`, `.pending`, `.retryable`, ages and closed retryable codes | Not summarised on `/status`                                 |
| Operations and covered D1 costs per invocation/lane | Processor `invocation_budget` log line per scheduled and queue invocation (§1.1)                                         | Workers Logs only; not persisted                            |
| Lane liveness and replay progress                   | pipeline `GET /status`: `laneState[]`, `replayPlans[]`                                                                   | -                                                           |
| Event-lane ticks and their counts                   | pipeline `GET /status` and `GET /internal/health`: `laneTicks[]`; `processor_lane_ticks` (last day)                      | The latest tick per lane only; older ticks are read from D1 |
| Report generation                                   | `report_job` scheduled stage log line (only while `REPORTS_ENABLED` is on)                                               | Not on `/status`; add when the flag becomes the default     |

Addendum 12 section 5 also asks the operational metrics to separate freshness,
coverage, resolution, publication and safety. Today `/status` covers freshness,
publication and lane backlog; resolution (unresolved identities, missing rules
or prices) and safety (authorization refusals, stale approvals, idempotency
conflicts, refused exports) are counted in their own subsystems and are not yet
one dashboard. Showing an old value and reporting that collection is stale are
two different statements and must both be visible.

### 1.1 Invocation budget probe (issue #87)

Cloudflare documents per-invocation limits the collection path is written
against: 32 Worker invocations per request through Service Bindings, 1,000 D1
queries per Worker invocation and 10,000 subrequests per invocation (Workers
Paid). Registration is bounded below them by an operation budget
([processor.md §3.3](processor.md#33-operation-budget-and-staged-registration-issue-87)),
and the deployed Processor measures what it actually does, so the documented
numbers and the runtime can be compared rather than assumed.

Every scheduled and queue invocation of the Processor runs its bindings through
a meter and ends with one log line, however the invocation ends. The retained
base fields look like this (additional cost and lane fields are described
below):

```json
{
  "event": "invocation_budget",
  "trigger": "scheduled",
  "d1Statements": 412,
  "d1Batches": 9,
  "r2Operations": 31,
  "registration": {
    "budget": 500,
    "operations": 0,
    "d1Statements": 0,
    "r2Operations": 0,
    "started": 0,
    "yielded": 0,
    "deferred": 0
  },
  "limitErrors": 0,
  "documented": {
    "workerInvocationsPerRequest": 32,
    "d1QueriesPerInvocation": 1000,
    "subrequestsPerInvocation": 10000
  },
  "overDocumentedD1Queries": false,
  "overDocumentedSubrequests": false
}
```

(The numbers above are illustrative.) The line carries counts, booleans,
explicit unknown metadata and the documented constants only — never a key, a
statement, an identifier or an exception message. `d1Statements` counts every
statement of a batch, the conservative reading of D1's "queries per Worker
invocation"; `d1Batches` says how many batches there were for the lenient one.
`registration` is the share spent by terminal registration, which never exceeds
its budget. `limitErrors` counts lane or message failures whose error text named
a platform limit ("Too many API requests by single worker invocation", "Too many
subrequests", "Subrequest depth limit"); the failing lane's own line then
carries `"limit": true` and still only its safe code.

How to read it, in Workers Logs for `kogane-observation-pipeline`, filtered on
`event = invocation_budget`:

- `overDocumentedD1Queries: true` says the conservative statement count passed
  the documented numeric query limit. It does not prove the enforced query limit
  was exceeded: the
  [D1 batch-limit contract](https://developers.cloudflare.com/d1/platform/limits/#batch-limits)
  counts one batch as one invocation query, while this metric counts its
  statements separately. The statement metric and registration budget stay
  unchanged.
- `limitErrors > 0` is an invocation the platform refused at a limit. The
  failing lane's own line says where it was hit. Registration's own share
  never exceeds its budget, so a limit reached during registration means the
  invocation's other lanes had already spent the rest.
- A queue line with `registration.deferred > 0` is a batch whose later
  messages were retried because the first ones spent the budget; the
  registrations themselves are in the `collection_notification` lines.

The same line also contains an `operations` total, completion/failure counts,
operation elapsed milliseconds, covered D1 metadata, and a `lanes` map with
one fixed-name entry per wired scheduled stage (including disabled stages) or
one aggregate `collection_notification` entry for the queue batch
([ADR 0036](adr/0036-lane-cost-observability.md)). No extra query or persistent
write collects these costs.

Each lane reports `runs`, `failed`, `skipped`, `limitErrors` and
`durationMs`. A stage returning `enabled: false`, `status: skipped` or queue
`outcome: flag_off` is skipped; a resolved stage with returned job failures
still ran. `resultCounts` keeps only returned
nonnegative integer `failed`, `error`, `retried` and `deferred` fields;
an absent field stays absent. `deferredFlags.yes/no` counts ticks returning
a boolean `deferred` flag, distinct from a number of deferred jobs.
`resultOutcomes` counts only closed returned status/outcome codes, including
`refused`, `blocked`, `retryable` and `pending`; a business refusal is a
resolved result rather than a thrown lane failure. These are stage-reported
outcomes, distinct from binding rejection, a thrown stage failure or provider
retry. Queue `acknowledgements` and
`retries` count successful calls to the respective message action, including
retryable and budget-deferred results; they do not prove eventual redelivery.
The queue entry aggregates every message and never stores a message identifier.

Invocation and lane meters report:

- `d1Statements`, `d1Batches`, `r2Operations`: attempted calls, including
  failures. Every statement in a batch counts once. `d1SettledStatements`
  and `r2SettledOperations` count completed calls; unsettled calls have no
  completion claim. `d1FailedStatements` counts rejected/thrown statements
  and returned `success: false`; rejection of a batch counts every member
  as failed, without claiming which member executed before rollback.
- `d1PlatformLimitCalls` and `r2PlatformLimitCalls`: rejected binding calls
  whose original Error message matched the closed platform invocation-limit
  classifier. One rejected D1 batch is one call even though its N statements
  contribute N to `d1FailedStatements`. These counters include failures a
  parse job or registration recovered internally; the lane can still report
  `runs: 1`, `failed: 0` and `limitErrors: 0`. A later outer catch adds no
  binding call. `limitErrors` retains its existing escaped lane/message-failure
  meaning; never add it to these call counts. Nested invocation, lane and
  registration meters report overlapping scopes of the same calls and must
  not be summed together. Non-limit and unclassifiable exceptions add no
  positive limit classification. Introspection failures cannot replace a
  binding result, Promise or exception, and exception text is never retained.
  Zero does not establish remaining platform capacity or successful collection.
- `d1ElapsedMs` and `r2ElapsedMs`: summed caller elapsed time per call,
  including rejection, with a batch timed once. Overlapping calls can make
  these sums exceed lane elapsed time. They are neither CPU time nor billing.
- `d1RowsRead`, `d1RowsWritten`, `d1SqlDurationMs`, `d1Retries`: each
  has `reported`, `statements` and `missing`. `reported` is the subtotal
  of available valid metadata, or `null` if no statement reported it.
  `statements` is coverage and `missing` is attempted statements without
  that metric, including rejected or unsettled ones. Interpret a subtotal as
  complete only if `missing: 0`. An explicit reported zero remains zero.

D1 `all`, `run` and `batch` expose `rows_read`, `rows_written`,
`duration` and, when present, `total_attempts`; the last contributes
`total_attempts - 1` provider retries. The
[Cloudflare return-object contract](https://developers.cloudflare.com/d1/worker-api/return-object/)
defines those fields. `first` and `raw` return row values rather than
metadata, so their costs and retry counts remain unknown. A row named `meta`
is never mistaken for provider metadata. Methods are never changed, and
queries are never repeated, to improve coverage. Missing/invalid fields are
unknown, including local stand-ins that expose only `changes`; that field
is not used to estimate rows written.

Lane scopes end before tick-record audit writes. Those writes appear only in
invocation totals, so summing lane operations can be below the invocation
total. D1 session `prepare`/`batch` calls are also covered without changing
bookmarks. The meter covers the prepared-statement methods and batch calls
used by these lanes; D1 `exec` and R2 multipart handle calls, R2 body reads,
fetch routes, infrastructure retries without returned metadata, and Workers
CPU are not measured. No cost estimate or dollar amount is inferred.
Metadata and costs remain Workers Logs only; persisted lane ticks retain
their existing counts and retention.

The Processor's `fetch` routes (the App's service-binding calls) are not
metered: registration does not run there. Only the schedule alarms and the
operations lane call other Workers, one collector at a time.
`scripts/service-binding-chain.test.ts` pins the longest chain at four (App →
Processor → collector → Recludat's vault).

The persisted side is on the health route. The Processor's `/internal/health`,
which the App relays at `GET /api/ops/v1/health`
([ops-api.md](ops-api.md#get-apiopsv1health--the-release-postchecks-route)),
carries `registration`: the enforced `operationBudget`, the `documented`
limits, and the backlog read from CORE — `unregistered` terminals,
`pending` staged registrations waiting for their next invocation, and
`oldestPendingAgeMs`. It also reports `retryable`, `retryableAttempts`,
`oldestRetryableAgeMs`, `latestRetryableAt` and a bounded `retryableCodes`
breakdown (code, count, attempts and latest attempt time), with
`retryableCodesTruncated` when more than 32 codes exist. A pending count that
stays up, or an age that keeps growing, is a staged registration that is not
converging; a retryable count identifies a recorded refusal still awaiting a
successful retry.

### Lane tick records

**The diagnosis this replaces.** The Processor's event lanes —
`purchase_recognition`, `reconciliation_sweep`, `card_settlement_sweep` — and
the other lanes that keep no state of their own left only a Workers Logs line
per tick. Working out whether `purchase_recognition` had run at all, whether it
failed, or whether its flag was simply off meant searching Workers Logs for
`"event":"purchase_recognition"` and its `_failed` twin, and "no line" could
mean off, not deployed, or killed. Since migration 0049 every tick of those
lanes is a row in `processor_lane_ticks`, kept for one day per lane
([processor.md §6.1](processor.md#61-tick-records) lists the lanes and the
counts each keeps).

**The latest tick per lane** is `laneTicks` in the pipeline's `GET /status`
and in its `GET /internal/health`, which the App relays as `processor` in
`GET /api/ops/v1/health` ([ops-api.md](ops-api.md)):

```sh
mise run //services/processor:ops status
```

```jsonc
{
  "laneTicks": [
    {
      "lane": "purchase_recognition",
      "outcome": "ran", // or "skipped-by-flag", or "failed"
      "errorCode": null, // a closed code when failed: a pipeline code, a documented lane error class or a built-in error class (processor.md §6.1)
      "startedAt": "2026-09-24T03:05:00.412Z",
      "durationMs": 8412,
      "ageMs": 131000, // since the tick finished
      // abridged here: the lane's whole log line, field for field
      "counts": { "scanned": 500, "recognized": 0, "skipped": { "payment_type_unsupported": 12 } },
    },
  ],
}
```

How to read it:

- `ageMs` well over five minutes means the lane has not ticked since: the alarm
  is not firing, or the Worker is dying before this lane (an earlier lane
  running into a limit leaves no row for the lanes after it).
- `skipped-by-flag` means the Worker holds the flag off; compare `flags` in the
  internal health answer.
- `failed` gives the same code as the `<lane>_failed` log line. The row never
  holds the exception text; the log line does not either.
- `counts` are the lane's own counts, field for field; for
  `purchase_recognition` it is the whole log line. They are counts, flags and
  closed reason codes only — never an amount, key, account label or provider
  text.

**The last day of one lane**, newest first, straight from CORE (read-only):

```sh
cd services/processor
./node_modules/.bin/wrangler d1 execute kogane-raw-evidence --remote --command \
  "SELECT datetime(started_at_ms/1000,'unixepoch') AS started, finished_at_ms-started_at_ms AS ms,
          outcome, error_code, counts_json
     FROM processor_lane_ticks WHERE lane='purchase_recognition' ORDER BY id DESC LIMIT 24"
```

`SELECT lane, outcome, count(*) FROM processor_lane_ticks GROUP BY lane, outcome`
summarises the day. A row that could not be written is itself logged as
`lane_tick_record_failed` with a code, and never changes what the lane did. The
lanes that write decisions or proposals also append a `lane` audit record per
writing tick; one that could not be written is logged as
`lane_audit_record_failed` with a code, likewise
([audit log](audit-log.md#the-processors-own-records-alarm-and-lane)).

### Replaying a parser rejection

A parser that refuses an artifact throws, and the processor stores only the
closed code: the parse run is `error` with `parser_rejected`, the job is
`failed` with the same code, and no `parse_issues` row exists. Which check
refused is therefore not in CORE. Two read-only scripts replay stored
artifacts through the current parser registry in memory and print which
check it was, as a closed category:

- `services/processor/scripts/replay-diagnostics.ts` selects failed parses
  (`sony-bank`, `sbi-shinsei-bank`, `sbi-securities` and `myjcb` only, or GLOBAL
  PASS activity pages with the `globalpass-activity` selection) with one D1
  `SELECT` and reads each raw object from R2 into memory. For each refused
  GLOBAL PASS page it also selects the newest other artifact of the same key
  with a published parse (`globalPassLatestOkSql`) and reads that object,
  verified the same way. All of it goes through `wrangler` with
  `services/processor/wrangler.diagnostic.jsonc`; nothing is written. A MyJCB
  replay hands the parser the statement state and period of the artifact's
  newest completed (`ok` or `absent`) metadata projection under
  `legacy-metadata-v1`, the extractor release the processor reads; without one,
  and for every other source, the artifact row's
  ([ADR 0005's amendment (i)](adr/0005-myjcb-statement-state-from-page.md#amendment-2026-10-02-i-the-first-stored-skip-payment-page-was-refused)).
- `services/processor/scripts/diagnose.ts` replays the oldest failed job of
  each parser through `getPlatformProxy` remote bindings, with the same
  classification. With `--remaining` (the newest failed job per parser) or
  `--remaining-all` (every failed job) it selects only
  `sbi-yen-detail-history` and `global-pass-activity` jobs at the release
  the parser registry of the checkout declares
  (`scripts/diagnose-selection.ts`), so a parser version bump moves the
  selection with it. Every selected artifact is replayed through each parser
  of the checkout that accepts it, so selection and replay are always the
  same release. It takes no other release: a release the processor has not
  run yet has no jobs to select, and the script cannot replay the
  deployed release's failures through a newer parser; for GLOBAL PASS,
  `diagnose-global-pass.ts --parser-version` does that.

`services/processor/scripts/diagnose-global-pass.ts` replays every artifact
with a failed `global-pass-activity` job at one release, the registry's
unless `--parser-version MAJOR.MINOR.PATCH` names another (a malformed value
is refused before any binding opens), and prints counts-only page shapes and
the matched parser check. It always parses with the parser of the checkout.

The owner runs them from the repository root, with wrangler signed in to the
Cloudflare account (`mise exec -- node
services/processor/node_modules/wrangler/bin/wrangler.js login`, or a
`CLOUDFLARE_API_TOKEN` that can read D1 and R2):

```sh
mise exec -- bun services/processor/scripts/replay-diagnostics.ts sbi-shinsei-top-balances-and-activity 50
mise exec -- bun services/processor/scripts/replay-diagnostics.ts sbi-foreign-trade-records 5
mise exec -- bun services/processor/scripts/replay-diagnostics.ts sbi-foreign-cash-balances 5
mise exec -- bun services/processor/scripts/replay-diagnostics.ts myjcb-skip-payment-schedule 1
mise exec -- bun services/processor/scripts/replay-diagnostics.ts globalpass-activity 2
```

The arguments are the parser, the most artifacts to replay (from 1 to 50; one
when omitted) and optionally one internal artifact id among the selected rows.
An exact registered parser name is filtered in SQL before the 50-row limit; any
other text keeps the older substring match, and text other than lower-case
letters, digits and hyphens is refused before any SQL is built. Selection
takes the newest failed parse of each distinct raw object that no parse of the
same parser has published since, and the parent run's status as the processor
reads it (`observation_fetch_runs`), so the replay meets the same precondition
the lane did. The bytes are checked against the stored SHA-256 and size before
parsing.

An exact `sbi-foreign-cash-balances` selection also takes published parses
with membership issues, since a cash parse may publish while its container
is incomplete. A later publication of that artifact supersedes the older
parse; otherwise selection keeps the newest eligible parse per distinct raw
object. A substring or unfiltered selection still takes failed parses only.
The successful replay line includes `issues`, restricted to membership
issues classified from their locators: a fixed `row_unreadable` or
`container_unreadable` reason, an allowlisted schema path with row positions
folded to `[]`, and the metric field when applicable. Issue messages contain
provider values and are never read by the classifier or printed.

The two SBI Securities foreign parsers use fixed rejection text and exact
allowlisted schema paths. A trade `schema drift` category drops all missing and
unknown keys from the message; an inexact-money category drops the currency
code. The cash wrapper refusal drops the artifact hash. Unknown messages or
paths are `unclassified`. Invalid JSON is reported only as the runtime error
class. The diagnostics themselves do not publish observations; correcting a
parser still requires a versioned re-parse and current-coverage verification.
The observed SBI precision and missing-metric shapes are recorded in
[the source notes](sources/sbi-securities.md#2026-11-10-foreign-trade-price-precision-and-empty-cash-metrics).

`globalpass-activity` is a selection, not a parser name. It takes the stored
`globalpass-activity` artifacts of `global-pass` whose latest
`global-pass-activity` parse is `error` with `parser_rejected` (an artifact a
later parse accepted is not taken), one per raw object, newest fetch run
first, and replays them through the parser in the checkout.
`globalpass-activity@1.1.0` reads only the parses of that version: the
artifacts whose latest 1.1.0 parse was rejected. The version is
`MAJOR.MINOR.PATCH` or the argument is refused before any SQL is built.

What it prints is JSON lines, one or two per replayed artifact and a summary
last:

| Line                                                                  | Content                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{artifact, parser, result: "ok", observations}`                      | the current parser accepts it; a count                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `{artifact, shape}` (top-accounts-balance-and-activity only)          | shape classes and counts of every value the parser checks: timestamp and date format classes, amount classes (`plain_integer`, `grouped`, `number_other`, `empty`, …), debit/credit side combinations, repeated account numbers and references as counts, what each wrapper's `errorInfo` says                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `{artifact, shape}` (myjcb-skip-payment-schedule only)                | the page's structure as the reader checks it: h1 counts, as-of heading count, and per `detail-list-01` its children, its head's children, whether the head is the three expected cells, and each `content` row's structure with a count. Tags from a closed list, only the reader's own class names, booleans and counts; no text or attribute value                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `{artifact, shape, latestOkCapture}` (global-pass-activity only)      | what the parser's admission checks read, as booleans and counts: UTF-8, the number of digits of the byte length, doctype; `select`, `option`, selected options, eight-digit option values, month selects and the month select's own options; tables by owned `th` count (12, 4, 10, other); for the first 12-`th` table its rows, body rows by direct cell count (9, 4, 5, other), whether its header row sits outside `thead`, nine-cell rows by date-shaped cells, and how many headers are empty, unique, among the parser's seven required, ending in `Fee`, and among the twelve English and twelve Japanese labels of the 2026-10-04 survey; pager blocks, readable ones in English and Japanese, and whether they name the key's page. No header, cell or option text, value or date. Since [ADR 0026's amendment of 2026-10-08](adr/0026-collector-unit-coverage.md#amendment-2026-10-08-global-pass-replay-compares-records-with-detail-tables) also, as indices, booleans, counts and closed classes: whether the detail tables agree on headers and class tokens (`detailTables`); the detail tables' common parent as child signatures (closed tag, `th` count, wrapped, known) and the pairs in order (`detailContainer`); for each table of another `th` count its counts, position, attribute-name classes, class-token and id-number comparisons with the detail tables, each header's index in the activity, compact and expanded header lists, and each cell's pattern class (empty, digits, the parser's date and amount forms, ASCII, Japanese, length bucket) with the activity cells of exactly its text (`otherTables`); which record each detail table carries (`recordDetailAlignment`); and for each record no compact table carries, its cells' patterns against the carried records' and the other tables' cells with its text (`unmatchedRecords`). `latestOkCapture`: whether a capture of the same key with a published parse exists, its artifact id, integrity, record count, how many records it shares by desktop row and whether the unmatched records are among them (`null` when that cannot be established). Texts are only compared for equality, and only the positions of equal cells print. `colspanMax` is the one value read from an attribute (a column count) |
| `{artifact, parser, result: "rejected", category, sites}`             | `category` is `{reason, label?, field?}`; `sites` are parser source positions                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `{selected, replayed, parsed, rejected: [{parser, category, count}]}` | the counts per category                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

For the four SBI Shinsei parsers (the balance-summary stage parser of
[ADR 0031](adr/0031-sbi-shinsei-stage-category-fx-tier.md) included) every
throw site has its own category:
`reason` is the site's fixed message text (for example `expected exactly one
debit or credit`, `provider timestamp format is not recognized`, `not exactly
representable in the currency`), `label` is the schema path the parser named
with row positions folded to `[]`, and `field` is the schema field for
`unknown field`, `missing field` and `expected a scalar`. A label that is not
a plain schema path is refused whole (`label_unrecognized`), and a message no
site produces is `unclassified`. The key named by `unknown field` is the one
thing the provider chooses, so a key with a digit or one made only of capital
letters (a date, an account number, a hash, a currency code) is not printed
(`unknown field (field name unrecognized)`); a key made only of letters is
printed as it is, because it cannot be told apart from a schema key. Other
parsers keep the coarser reasons the scripts printed before, with the same
rule for the field they name. `sites` are read from the stack frames with
the message cut out. For `global-pass-activity` every throw site has a fixed
code (`doctype_drift`, `month_selector_cardinality`,
`month_selector_selected_cardinality`, `artifact_key_month_mismatch`,
`pager_unreadable`, `pager_page_mismatch`, `table_cardinality`,
`unclassified_table`, `header_schema`, `header_missing`, `row_cardinality`,
`source_view_row_cardinality`, `date_cardinality`, `date_outside_month`,
`date_order`, `amount_format`, `amount_inexact`, …, and `other` for a message
no site writes); `label` is the view the message names (`activity`,
`compact` or `expanded`, its number dropped) and `field` the missing header
when it is one of the parser's constants. The table is keyed by the parser's
own messages (`GLOBAL_PASS_REJECTIONS`), and a test maps every `throw` in the
parser source. The mapping and the proof that no value reaches it are
`services/processor/scripts/parser-rejection.ts` and
`services/processor/test/parser-rejection.test.ts`, which also runs the
selection against the migrated CORE schema.

The output is counts, closed categories, schema field names and internal
artifact ids only (for GLOBAL PASS also indices of equal cells, closed tag and
attribute-name classes and cell pattern classes): never bytes, an amount, a
date, an account number, a reference, a description, a currency code the
payload carried, an attribute value (apart from `colspanMax`, the largest
`colspan` of a GLOBAL PASS table in `otherTables`, a column count) or an
exception message. Limits: at
most 50 artifacts per run, the parser version replayed is the one in the
checkout (not necessarily the one that failed), and one category names only
the first check that refused; the `shape` line is what shows the rest.

### Workers Issues (error grouping)

Adopted 2026-11-09 21:05 UTC (owner decision). Every production Worker under
`services/` turns on Cloudflare
[Workers Issues](https://developers.cloudflare.com/workers/observability/issues/),
which groups recurring failures of one Worker into issues without an SDK:

```jsonc
// wrangler.jsonc
"observability": { "enabled": true, "issues": { "enabled": true } }
```

```ts
// cloudflare.config.ts
observability: { enabled: true, issues: { enabled: true } },
```

How the setting reaches Cloudflare: every cf Worker applies it, because they
publish with `cf deploy`, which applies `cloudflare.config.ts` including
`observability`; the Action then reads the declared values back. A full deploy
or rollback from a commit whose config lacks the key turns Issues off for that
Worker. `mise-tasks/_lib/cf-deploy.test.ts` requires `issues.enabled` in both
files of every cf-deployed Worker.

What becomes an occurrence: an uncaught exception, a failed invocation, a `5xx`
response the Worker returns, and a console line at error level or one carrying
an `Error` object or stack trace. Today that covers:

- the failed-stage and failed-terminal `console.error` lines of
  `packages/collector-diagnostics` (`event: "collector-diagnostic"`, safe error
  fields only), used by GlobalPass, Mobile Suica, MyJCB, SBI Securities, SBI VC
  Trade, SMBC Direct, St.George and Vpass;
- the few direct `console.error` calls in Workers (schedule lease, SBI VC
  Trade, SMBC Direct, one in the Processor's schedule alarm).

`collector-trace` lines ([below](#collector-trace-lines)) are written with
`console.log` and, when failed, `console.warn`, as plain strings with no
`Error` object, so by the rule above they are not occurrences. That a failed
trace line creates none in production is checked once on the first
production runs of the adopting collectors and not asserted here.

It does not cover a collector run that catches its failure and only returns or
`console.log`s a result: Mizuho (`mizuho-collection-result`), PRESTIA, SBI
Shinsei, Sony Bank, Money Forward and V Point. Every collector runs
from the Processor's alarm RPC (`crons: []`), and the Processor logs each result
as the `console.log` line `schedule_dispatch_result`, so those failures are not
issues either.

Limits: occurrence details are kept seven days (issues stay listed after
that); only traffic after the setting is applied is processed; Issues is in
open beta and free during the beta. Issues are read in the dashboard
(Worker > Issues) or through the account API under
`/accounts/{account_id}/workers/observability/issues` (list, `/{issueId}`,
`/{issueId}/occurrences`, `PATCH` for the status). The wrangler OAuth token has
no Workers Observability scope, so it cannot read them.

### Collector trace lines

[ADR 0135](adr/0135-collector-trace-logs.md). A collector that uses
`createTrace` (`packages/collector-diagnostics/src/trace.ts`) writes one
`collector-trace` line per provider request, per named operation or wait
(`started`, then `success` or `failed`), per page it reports and per count,
next to its coarse `collector-diagnostic` stage lines. Today:

- SMBC Direct: the read of the login as `recludat-login` when a sign-in starts,
  every request through its `TAMIA` transport, the
  `login-start`, `login-finish` and `transactions-month` operations, and a
  `transactions` count per month;
- Mizuho: the read of the login as `recludat-login`, then every request, under
  its phase as `stage`, inside the `login` and `collect` operations, and
  `accounts` and `histories` counts;
- Sony Bank: the read of the login as `recludat-login`, then every request,
  under its diagnostic stage (`realised-gains` and `documents` for the
  supplements);
- PRESTIA bank: the read of the login as `recludat-login`, then every request
  inside one `collect` operation;
- Money Forward: every request, under its stage, and the vault's signature
  between them as `recludat-assertion`, inside one `collect` operation, and
  `account-details`, `monthly-fragments`, `asset-histories` and
  `links` counts;
- SBI VC Trade: every gateway request of a collection run, under its
  diagnostic stage (`gateway-cash-balances`, …); all go to one gateway path,
  so the stage names the read. Keepalive is not traced, and of a
  re-authentication only the vault's signature is (`recludat-assertion`, with
  the `runId` of the `sbi_vc_reauth` line);
- SBI Securities: every request (app passkey login, MTS, foreign stock REST and
  GraphQL, main site, mailbox) through one transport (`src/transport.ts`), under
  its diagnostic stage, with `passkey-login` (and in it the vault's signature as
  `recludat-assertion`), `mts-login`, `foreign-login`, `mts-<code>`
  (`mts-f2631`) and `graphql-<operation>`
  (`graphql-get-securities-balance-list`) operations, because MTS and GraphQL
  calls all post to one path, and `assets-current`, `asset-history`,
  `income-history-<kind>`, `cash-history-<kind>`, `domestic-trade-window` (one
  per 90-day window) and `mailbox` operations on the main site. The mailbox runs
  after the core run is stored, so its lines carry the stage `terminal-write`.
  Cookie values, the main-site link parameter, tokens, session ids and the
  account number are registered as secrets as they arrive. A normal run writes
  about 400 lines plus two per mailbox document, so this collector raises its
  cap to 1,500;
- Vpass: the read of the login as `recludat-login` (a failure is also logged as
  `vpass-login-read-failed` with its code), then every request of the Worker
  (`Config`, `Fauth`, member API) through the session's cookie jar, which sends
  with the trace and registers each cookie value as the response arrives; the
  login ID, password, device ID, session time header, login token and card keys
  are registered too. Lines carry the stage `session-open` or `card-collection`
  only (a card's inner stages are not passed on), and the `login`, `card` (one
  per card), `credit-snapshot` and `statement-month` operations tell the reads
  apart; each month adds a `statement-pages` count. Seven cards of about fifteen
  months write about 600 lines, so its cap is 2,000. The local probe and CLI
  (`mobile-auth-probe.ts`, `mobile-vpass-client.ts`) are not traced;
- Mobile Suica: each browser login step (`browser-launch`, `login-page-open`,
  `passkey-form`, `passkey-challenge`, `passkey-assertion`, `login-return`,
  `history-page-open`, …) as a `wait` whose failed line carries the page's host,
  path and title (the title is dropped when the page does not answer within 2
  seconds, as while a dialog is open); every failed browser request except
  `net::ERR_ABORTED` (a load the next navigation cancelled); every main-frame
  navigation; and each history request. The read of the username
  (`recludat-login`) and the vault's signature (`recludat-assertion`) are
  operations too, and what they return is registered at once; the cookies sent
  to Mobile Suica and the form state once the login ends; a cookie a history
  response sets before its line. The existing closed-shape
  `collector-diagnostic` failure line is kept;
- MyJCB: `browser-launch`, then the password login's `login-page`,
  `login-form` and `login-submit` waits or each passkey stage
  (`passkey-browser-setup` … `passkey-session-import`) as a `wait` with its
  page, failed browser requests (except `net::ERR_ABORTED`) and main-frame
  navigations, then every read request under the `login`, `collect-credit`,
  `collect-debit`, `collect-debit-other`, `collect-jpoint` and
  `collect-jpoint-history` operations. The login ID, password, passkey (as
  stored and as sent to the browser) and the stored session's cookies are
  registered before the first line; browser cookies once the login ends;
  every cookie a response sets before its request's line. A run of several
  connections shares one emitter, capped at 1,500 lines;
- SBI Shinsei: in the Worker the read of the login as `recludat-login`; then in
  the container (the `containers` dataset), through its
  bundled copy of the emitter, from when Playwright attaches to the bank page
  (its first load, during the start-up wait, is not seen): every document,
  XHR and fetch response (the in-page authenticated reads included), every
  failed document, XHR or fetch request (a cancelled document load is left
  out; a cancelled read is its timeout), every main-frame navigation, and the
  `final-url`, `cafis-collector` and `authenticated-reads` waits, under the
  container's stage. Only requests to the hosts the relay carries are lines;
  failed assets and other hosts are not (the relay's summary counts the
  refused ones). An early stop writes the page it
  was on, and an unexpected error one failed line with its first line and
  page. The relay token, account number, login ID and password are
  registered before the first line; the login response's authorization value
  (and its token alone) and CSRF token when they arrive. The cap is 1,500
  lines, because a first run reads many monthly reports;
- St.George: in the Worker the read of the login as `recludat-login`; then in
  the container, through its bundled copy, with the run's id that the Worker now
  sends in the request body (`unknown` from an older Worker): the same page
  responses, failures and navigations on the relayed hosts as SBI Shinsei, and
  the `login-navigate`, `login-navigation`, `portfolio-ready`,
  `portfolio-extract`, `account-navigate` and `account-extract` waits with their
  page, under the container's stage. A failure no wait wrote is one failed line
  with its code and page, and a run past its deadline one `deadline-exceeded`
  line. The login ID, security number, password and relay token are registered
  before the first line. `kind: "structure"` lines name the forms, links, tables
  and account cards of the pages it opened, and of the pages it does not collect
  yet, which it opens last
  ([collector README](../services/collector-st-george/README.md));
- PRESTIA GLOBAL PASS: in the container, through its bundled copy, with the
  run's id from the relay URL: each `globalpass-browser-diagnostic` step
  (`relay-start` … `relay-close`, `logout` included) is also an operation
  whose failed line carries the error's first line and the page it ended on
  (reading the page waits at most 2 s more), a failure outside every step one
  failed `collection` line, plus the page responses, failures and navigations
  on the GLOBAL PASS host (not the Turnstile hosts) as for SBI Shinsei, under
  the step's stage. The login ID, password and relay token are registered
  before the first line. The Worker itself logs the read of the login as
  `recludat-login`. A backfill walks many activity pages, so the cap is
  1,500 lines. The Turnstile probe (`/probe`) keeps its own bounded network
  list and is not traced;
- V Point: every request of a collection under its read stage
  (`balance-read` … `vmoney-history-read`) and a failed line for a failed
  collection or re-authentication request and for a terminal that was not
  written; in the session Durable Object,
  every request of the e-mail login inside the `email-challenge-request` and
  `email-auth-complete` operations, under the run's id, whose failed line
  carries the reason the login stopped, and a failed line for an offered V
  Point Pay notice that could not be stored. The
  session cookie (and each cookie value in it), the member number, the
  e-mailed code, the challenge's cookie values and every e-mail address
  involved are registered before the first line. The login screens'
  seven-digit ids are masked like an account number except their last two
  digits (`STKIp**45.do`). A full history walk (at most 200 pages of each
  history) stays under the default cap. In the Durable Object's alarm, a
  queued code that expired before its submission, or a storage failure after
  a successful login, writes no line (the closed `vpoint-owner-job` record
  says `failed`).

A failed transactions request looks like this (synthetic values):

```json
{"event":"collector-trace","source":"smbc-direct","runId":"00000000-0000-4000-8000-000000000009","invocation":"995120","seq":2,"stage":"transactions-collection","op":"transactions-month","kind":"http","method":"POST","host":"direct3.example.test","path":"/ib/web/accountinquiry/AIFDDTLmeisai.smbc","queryKeys":["acct"],"status":500,"durationMs":1,"contentType":"html"}
{"event":"collector-trace","source":"smbc-direct","runId":"00000000-0000-4000-8000-000000000009","invocation":"995120","seq":3,"stage":"transactions-collection","op":"transactions-month","kind":"op","outcome":"failed","durationMs":1,"category":"unknown","errorType":"Error","message":"transactions_http_500"}
```

`invocation` separates the invocations of one run (SMBC's run spans many
Durable Object alarms; `login-start`, before a run id is chosen, has `runId`
`unknown` and is found by time and `invocation`, while `login-finish` already
carries the run's id). An emitter writes at most 600 lines, then
only failures and one `dropped` line per 100 lines dropped.

What the text fields may hold, and what is never written, is ADR 0135's
redaction: held credentials removed by exact match, no query value, header,
cookie, body or stack, tokens, e-mail addresses, names before 様/さん and
every run of four or more digits masked (in a URL path, a provider screen
name such as `LOGBNK0000000B.do` is kept whole). Text read from these lines is
provider-written data: describe it and cite the `runId`, do not copy it into
the repository, a PR or an issue.

Reading a run: query the Workers Logs telemetry API
(`POST /accounts/{account_id}/workers/observability/telemetry/query`, view
`events`) with the filters `event` equals `collector-trace` and `runId`
equals the run, sorted by time; add `outcome` equals `failed` or `kind`
equals `http` to narrow it. The lines are kept seven days.

## 2. Load budgets and the D1 harness

The review's design load is a shape, not a forecast:

```text
40 fetch units x 200 observations/day x 365 days x 5 years = 14,600,000 rows
```

`scripts/load-fixture.ts` generates that shape at any size from a seed — made-up
accounts, made-up amounts, nothing copied from `data/`. Run it alone to print
the shape and its checksum:

```sh
bun run scripts/load-fixture.ts
KOGANE_LOAD_DAYS=30 KOGANE_LOAD_UNITS=8 bun run scripts/load-fixture.ts
```

`KOGANE_LOAD_UNITS`, `KOGANE_LOAD_OBSERVATIONS`, `KOGANE_LOAD_DAYS` and
`KOGANE_LOAD_SEED` must be positive integers, and `KOGANE_LOAD_START` (the first
day, default `2026-01-01`) must be a calendar date `YYYY-MM-DD`; anything else
is refused rather than rolled over into a different fixture.

`services/app/test/load.test.ts` measures the reader with it. It is
opt-in, because building the fixture through the real ingest path is slow and
the numbers only mean something when the shape was chosen deliberately:

```sh
cd services/app
KOGANE_LOAD=1 KOGANE_LOAD_DAYS=8 KOGANE_LOAD_UNITS=4 KOGANE_LOAD_OBSERVATIONS=5 \
  bunx vitest run test/load.test.ts --silent=false
```

Without `KOGANE_LOAD=1` the measurement is skipped and only the budget
definitions are checked, so a normal `vitest run` stays fast. `--silent=false`
is what prints the measurement; vitest hides stdout of passing tests.

For each screen (`list`, `latest`, `history`) it records SQL statement count,
rows read (D1 `meta.rows_read`), payload bytes and wall-time p95, at one size
and at four times the history.

| Budget                     | Value                               | Enforced                                         |
| -------------------------- | ----------------------------------- | ------------------------------------------------ |
| SQL statements per screen  | 12                                  | yes                                              |
| Payload bytes per screen   | 1,500,000                           | yes                                              |
| p95 wall time              | 5,000 ms                            | yes (local Miniflare, not a latency measurement) |
| Rows-read growth factor    | ≤ 1.0 × data growth (1.2 tolerance) | yes                                              |
| Design target growth ratio | ≤ 1.5 regardless of data growth     | **no — recorded only**                           |

The last row is the gap. Addendum 12 section 7's pass criterion is that one
screen's query volume is _not proportional to all history_; the current reader
pages by offset over the whole visible set, so rows read grow roughly linearly.
A local run at 40 → 160 observations measured `list` rows read growing about
3.6x for 4x the data, and the harness reports `designTargetMet: false`. That is
finding AR18, measured rather than asserted away. The published balance
projection (A07, migration 0030) is the change that would let the design target
become an assertion; nothing here concludes that D1 is the wrong database.

## 3. Retention classes

Seeded by migration `0034_reports.sql` into `retention_classes`. "Immutable
evidence" is not a promise of unconditional permanent storage of everything, and
it is not a licence to delete on a whim (finding AR17).

| Class                | What it holds                                          | Normal correction    | Effect of removal on replay                            |
| -------------------- | ------------------------------------------------------ | -------------------- | ------------------------------------------------------ |
| `secret-session`     | Credentials, cookies, session and passkey material     | Never retained       | Collection cannot be replayed from stored bytes        |
| `financial-evidence` | Sanitized provider evidence claims are derived from    | Never deletes        | Downgrades affected runs to `restricted`/`unavailable` |
| `reference-evidence` | Product catalogues, rule packages, conversion terms    | New version          | Old versions must survive for old contexts             |
| `decision`           | Human and adopted judgements, approvals, audit history | Supersede, not erase | Unrecoverable by replay                                |
| `report`             | Fixed report artifacts, their bodies and event history | New report           | `artifact-preserved` even when inputs are gone         |
| `cache`              | Rebuildable projections and derived read models        | Rebuild              | None                                                   |
| `log`                | Non-sensitive operational logs                         | Bounded window       | None                                                   |

**What is not decided here.** Every seeded policy carries
`"legalObligation": "undecided"`. The concrete retention periods, the deletion
obligations and the question of which records must be kept and for how long
depend on the applicable contracts and law, and this repository does not decide
them. What the schema does guarantee is that a deletion, key destruction or use
prohibition is recorded in `evidence_use_restrictions` with its actor, reason
and affected manifests, so the consequences can be audited instead of silently
losing reproducibility.

## 4. Recovery drills

Addendum 12 section 8 asks these to be exercised separately, because they fail
differently. A whole-database point-in-time restore is **not** a normal
application rollback: it discards collection and decisions made since that
point.

| Drill                               | Setup                                                                       | What must hold                                                                                                                                                                                                     |
| ----------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Raw store only                      | R2 objects survive, D1 catalogue lost                                       | Objects are content-addressed, so they can be re-catalogued; but runs, seals, decisions and reports are not rebuildable from bytes.                                                                                |
| D1 only                             | D1 survives, R2 objects unreachable                                         | Catalogue rows stay readable; raw download and re-parse fail loudly (`raw_object_missing`), never silently return an old parse as fresh.                                                                           |
| Outbox unsent                       | Decision accepted, downstream notification not delivered                    | The dispatcher re-sends; the decision itself is not applied twice (idempotency receipt).                                                                                                                           |
| Corrupted publication root          | `published_parse_runs` inconsistent with `parse_runs`                       | `GET /publication/consistency` lists it; `POST /publication/repair` is bounded, idempotent, records its actor.                                                                                                     |
| Stale worker finishing late         | An old lease-holder completes after its lease expired                       | Fencing rejects the late publish; the result is not published.                                                                                                                                                    |
| Restore after evidence restriction  | A restriction is recorded, then an older backup is restored                 | The restriction must be re-applied before serving: `purgeRestrictedExplanations()` re-purges cached explanation nodes and re-downgrades the affected runs. Current authorization outranks a restored past context. |
| Terminal written, notification lost | A run persists into the shared DATA bucket, the Queue message never arrives | The `collection_scan` lane finds the run on a later tick and registers it with no provider call and no write to the bucket (U08, G1-04). The queue is a wake-up, never the record.                                 |
| Notification delivered twice        | The same terminal is delivered again after it was registered                | One fetch run, one seal, one completed `registered` stage. The notification id is never the idempotency key; the run identity and terminal digest are (G1-05, G1-11).                                              |
| Poisonous terminal                  | One run's terminal is corrupt or names an object that is gone               | That run alone is blocked with its reason code and the rest of the page registers; no seal, and no `registered` stage claims completion (G1-13, G1-14). A block is write-once, so it is never quietly relabelled.  |
| Page of refused terminals           | More than five terminals on one scan page are blocked or refused retryable  | Each is judged once; afterwards it is answered from its row without spending a registration, so the page finishes and the cursor moves on (ADR 0024). A retryable run is tried again at most once per 24 hours.    |

The last drill is the one most easily got wrong: restoring a backup taken before
a use prohibition would otherwise resurrect cached explanations of evidence that
may no longer be used.

Two operational rules come with the shared-R2 lanes (plan 15 §2). A budget that
runs out yields with progress recorded rather than failing or looping: a
registration that reaches the invocation's operation budget stays unsealed and
is continued on the next scan tick, and a scan page that spends its registration
budget leaves its cursor put. Reading `collection_scan_state` (or
`collectionScan` on the health route): `pages_completed` and `cycles_completed`
count finished pages and walks, not ticks, and `last_scan_at_ms` says when a
tick last ran. A `last_scan_at_ms` that keeps moving while `pages_completed`
does not is a page the scan keeps listing again. Before ADR 0024 both counters
counted ticks, not pages, and a held tick on the first page (cursor null) also
counted a cycle, so values read before that deploy (the stall of ADR 0024 showed
the two equal, in the thousands) are not comparable with values after it. And a
request the operations API accepted is never completed by having been handed
over — a queued replay, a projection scheduled for the next tick and a collector
call that does not exist yet all stay short of `completed` (`docs/processor.md`
§7, `contracts/stages.json`).

Migration order for anything in this area stays: additive tables and contracts →
dual-read comparison → candidate verification → adoption → old path retired.
A cleanup must not delete the versions that a preserved report or the current
financial view still needs.

## 5. Releases and rollback

Deployment is automated from `main` with no preview or staging lane. The release
order, the interlock that stops a late run from overwriting a newer release, the
schema-compatibility rule a rollback must satisfy, and the per-case rollback
table are in [CI/CD automation](ci-cd.md#continuous-deployment);
`infra/deploy-order.json` is the ledger it works from.

Merging is not enabling. Every feature the change programme added is behind a
flag that is off in the configuration that ships, and
[Rollout](rollout.md) is the single table of those flags: owner Worker, default,
what turning each one on changes, the resources it needs first, the order they
go on in, how each comes back off, and the one-time GitHub and Cloudflare
settings the owner has to create by hand. Retiring what a flag replaced is the
separate, later decision in
[Legacy path retirement](legacy-retirement.md), which is a checklist of evidence
rather than a set of steps to run.

Two things on this page are the ones a rollback cannot undo: an applied
migration and a recovery drill. A code rollback re-deploys a Worker; it never
restores CORE or R2, and a whole-database restore stays the separate incident
described in section 4.
