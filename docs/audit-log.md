# Common audit log

What the code records today about who did what, through which path
([ADR 0064](adr/0064-common-audit-log.md); slice S1 of the
[AI operation path plan](plans/2026-10-ai-operation-path.md#8-implementation-slices-in-dependency-order)).
The log covers the operations that exist today on three subject paths — the
operator's routes (`ui`), the agent HTTP routes (`agent-http`) and MCP tool
calls (`mcp`) — and the Processor's own two: claimed collection alarm
occurrences (`alarm`) and lane ticks that wrote decisions or proposals (`lane`,
plan S7, [below](#the-processors-own-records-alarm-and-lane)). S3 execution
integration adds delegated calls for installed adapters (commands, operations
requests, job, maintenance and survey settings) and common
preparation/confirmation primitives. There is no delegation configuration: every
MCP client is the delegated principal
([ADR 0084](adr/0084-mcp-operator-authority-without-delegation.md)). Agent HTTP
and MCP can read scoped records under `audit.read`, and the operator reads the
whole log on the web UI's `監査ログ` page (slice S8). The limits are listed at
the end.

## The record

CORE `audit_records` (migration 0075), one row per operation call:

| Column                                                                               | Holds                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `audit_id`, `recorded_at`                                                            | `aud_` + UUID; canonical UTC milliseconds                                                                                                                                                                                                                               |
| `path`                                                                               | `ui`, `agent-http`, `mcp`, and the Processor's `alarm` and `lane`                                                                                                                                                                                                       |
| `subject`, `principal`, `principal_kind`                                             | the verified Access subject (NULL on `alarm` and `lane`); what it was graded as (`alarm:<job id>`, `lane:<lane>` there); `human` (the operator), `agent`, `delegated`, or `automatic` (the Processor's own)                                                             |
| `delegation_ref`                                                                     | the canonical `dlg_` reference for delegated calls, NULL otherwise                                                                                                                                                                                                      |
| `operation`, `risk_class`, `step`                                                    | a name from `OPERATION_CATALOGUE` (`packages/application/src/operation-path/catalogue.ts`), its ADR 0063 risk class, and `call`, `prepare` or `confirm`                                                                                                                 |
| `scope_namespace`, `scope_source`                                                    | the one server-resolved source the target belongs to, or both NULL                                                                                                                                                                                                      |
| `target_ref`                                                                         | the target, as an id the existing logs hold (`plan:<id>`, `op_<id>`, `schedule:<id>`, …); NULL on a refusal                                                                                                                                                             |
| `result`, `result_code`, `reason_code`                                               | `applied` / `accepted` / `prepared` / `read` / `replayed` / `refused` / `failed` / `overflow`; the closed code of a refusal or failure; a closed reason                                                                                                                 |
| `correlation_id`                                                                     | the App's request id (`x-request-id` of the answer), forwarded to the Processor                                                                                                                                                                                         |
| `idempotency_key`, `payload_digest`                                                  | the caller's key (a commit's `operationId`, an operations request's key); the digest of the validated payload, never the payload                                                                                                                                        |
| `confirmation_digest`, `confirm_expires_at`, `confirms_audit_id`, `reverts_audit_id` | preparation digest/expiry and confirmed-preparation link for two-step helpers; revert links remain unused; the table requires `confirms_audit_id` only on an applied or accepted confirm, so a refused confirm with no matching prepare can be recorded                 |
| `refs_json`                                                                          | at most 16 references into the existing logs (`approval:<id>`, `operation:<id>`, `decision:<id>`, `schedule:<id>@<rev>`, `field:<path>`, `occurrence:<id>`, and a lane's ranges `decision-revisions:<a>-<b>`, `commit-seq:<epoch>:<a>-<b>`, `proposals:<kind>:<a>-<b>`) |
| `diff_json`                                                                          | one closed shape per kind: `revision` (from, to, changed field names), `decision` (counts), `request` (status), `read` (row count), `release`, `overflow`, `lane` (the sizes of its ranges), `none`                                                                     |

The table is append-only (no update, delete or replace), `STRICT`,
`core-keep`, never pruned, and listed in `REVISION_EXCLUDED_TABLES`, so an
audit write never moves the CORE source revision. Every column is an enum, a
bounded pattern, a digest, a count or a canonical time; a trigger refuses any
reference outside the reference character set and any text value in the diff
that is not a lower-case code. The builder (`packages/application/src/audit/`)
validates the same shapes first and refuses with the name of the field, never
its value.

The record names what changed by reference and copies nothing: no plan
payload, simulation, decision reason, rule pattern, URL, request or response
body, provider text, amount, account label, credential, token or exception
text. A refused value is never echoed; a validation refusal records the
schema paths of the refused fields (`field:requestedScope.from`).

## Who writes which record

`executeOperation` (`packages/application/src/operation-path/execute.ts`) is
the one entry every adapter calls. It runs the adapter's existing
authorization and service unchanged and records the outcome:

- **An effect** (`applied`, `accepted`) is written by the writer itself, as
  the last statement of its own D1 batch, through `OperationCall.effect`: a
  plain `INSERT … SELECT … WHERE` joined to the row the effect wrote, never
  `OR IGNORE`. A guard that matches no row writes neither the effect nor the
  record; a statement error rolls both back. The statement also refuses a
  second effect record for the same effect (same target and operation, and
  the same revision, approval or operation id), so two raced batches that saw
  one effect leave one record.
- **Everything else** — a read, a replay, a refusal, a failure — is written by
  the App adapter (`services/app/src/audit.ts`), once, after the answer. The
  Processor never writes these for `ui`, `agent-http` or `mcp`: a refusal it
  makes comes back to the App as its closed code and is recorded there. The
  instrument-candidate pin checks (ADR 0055) are such refusals: a candidate
  plan whose anchor or subject mapping moved, or a candidate plan without
  both pins, is `409 stale_context` at plan, simulate, approve or commit
  before any batch, and the App records it once as `refused` under the
  command's operation.

| Path         | Route or tool                                                                                                                                                              | Operation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Effect record written by                                                                               |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `ui`         | `POST /api/command/v1/{plan,simulate,approve,commit,operation}`                                                                                                            | `command.plan`, `command.simulate`, `command.approve`, `command.commit`, `command.operation.get`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | the Processor: `createPlan`, `approve` and `commit` batches                                            |
| `ui`         | `POST /api/ops/v1/{collections,imports,replays,projections}`, `…/sessions/{source}/refresh`, `GET …/operations/{id}`, `GET …/operations`                                   | `ops.collection.request`, `ops.import.request`, `ops.replay.request`, `ops.projection.request`, `ops.session.refresh`, `ops.operation.get`, `ops.operation.list`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | the App: the acceptance batch of `packages/application/src/operations/requests.ts`                     |
| `ui`         | `POST /api/ops/v1/schedules/{job}`, `/maintenance`, `/proposals/{id}`, `/leases/{source}`                                                                                  | `schedules.job.update`, `schedules.maintenance.update`, `schedules.survey.decide`, `schedules.lease.release`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | the Processor: `updateSchedule`, `updateMaintenance`, `decideSurveyProposal`, `releaseCollectionLease` |
| `agent-http` | `POST /api/agent/v1/<tool>`                                                                                                                                                | the tool name without `kogane.` (`capabilities`, `context.open`, `financial.query`, `explain`, `purchases.explain`, `instruments.candidates`, `accounts.candidates`, `card-settlements.unmatched`, `card-settlements.debit-accounts`, `decisions.pending`, `changes.since`, `economic-readiness.read`, `card-settlements.read`, `card-settlements.statements`, `card-settlements.ownership`, `instruments.coverage`, `instruments.history`, `accounts.history`, `reported-state.read`, `reconstructed-state.read`, `identity.read`, `store.read`, `observations.list`, `observations.get`, `balances.read`, `rewards.read`, `reported-holdings-change.read`, `portfolio-valuations.read`, `events.read`, `reports.read`, `collection-quality.read`, `evidence.read`, `evidence.raw.read`, `schedules.read`, `audit.search`, `audit.get`, `reconcile.propose`, `schedules.maintenance.read`) | the App: the proposal batch of `packages/application/src/propose-store.ts`                             |
| `mcp`        | `tools/call` on `/mcp` by an MCP client (`mcp-client:<sub>`, ADR 0047): the agent tools; the operations tools, which the MCP client applies and reads as itself (ADR 0084) | the same names; `schedules.maintenance.update` and `schedules.survey.decide`, delegated operations (below); `schedules.survey.read`; `schedules.lease.release`, whose tool refuses every call (`operation_not_delegable`, R3); a refusal before any tool is named is `mcp.request`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | as above                                                                                               |

The three schedule writers that were not one batch before are one now:
a maintenance revision, its provenance update and its record (all through the
one writer `writeMaintenanceRevision(env, write, append)`, whose `append` adds
the record; slice S4); an accepted
survey proposal's revision, its decision row and its record (a proposal
decided by someone else in between rolls the revision back with them); a lease
release and its record, which is the only durable trace of a release. Alarm
reconciliation after a settings write stays outside the batch, as before.

A record's principal is the subject until the adapter grades it: a subject the
grant lists do not name is recorded as itself, `human` on `ui` and `agent` on
the agent paths. On the agent paths the principal is the caller the boundary
built: the browser session's subject on `/api/agent/v1/*` (`agent-http`), and
`mcp-client:<sub>` on `/mcp` (`mcp`), whose record also names `<sub>` as its
subject. A browser session whose verified subject claims the agent-only
namespace (`403 actor_not_supported`, before any tool) is recorded on
`agent-http` under that subject. A read records its row count
(`financial.query`: the result's rows and whether more exist; `explain`: nodes;
`purchases.explain`: purchases (`view: cards`: cards listed, truncated when
`cardsTruncated`; `view: lines`: lines listed, truncated while a next page
exists or is withheld); `instruments.candidates` and `accounts.candidates`:
items on the page, truncated when the total is larger;
`card-settlements.unmatched`: statements on the page, truncated when a next page
follows; `card-settlements.debit-accounts`: cards listed, truncated when more
cards exist (`cardsTruncated`); `decisions.pending`: one row per line (kind),
truncated when a counted line reached its count bound (`complete: false`);
`changes.since`: the sources the answer covers (listed and unchanged), truncated
when it continues past the byte bound (`next`), a source's count is cut or the
events line is incomplete; `instruments.coverage`: source rows, never truncated;
`economic-readiness.read`: the manifest's rows, never truncated;
`card-settlements.read`: reviews on the page, truncated when another page
follows; `card-settlements.statements`: statements on the grouped page (never
their candidates), truncated when another page follows;
`card-settlements.ownership`: one candidate, never truncated;
`reconstructed-state.read`: one when the answer carries a reconstruction, else
none; `reported-state.read`: the answer's accounts plus payables, never
truncated; `instruments.history` and `accounts.history`: entries;
`audit.search`: records on the page, truncated when a cursor follows;
`audit.get`: one when a record is shown; `identity.read`, `store.read`,
`observations.list`, `balances.read`, `rewards.read`,
`reported-holdings-change.read`, `portfolio-valuations.read`, `events.read`,
`collection-quality.read`, `evidence.read` and `schedules.read` (its jobs): the
page's `items` or `rows`, else its first list (connections, transactions, the
summary's metrics, …; one for `meta`, which has none), truncated when the page
says more follow (`coverage.truncated`, `page.hasMore`, a `nextCursor` or
`paging.hasMore`), except that `collection-quality.read`'s account view counts
the cells it read (its `cells`), never an account, and is truncated only on a
summary page that more lines follow, and its status view counts its job lines
(`sources`), truncated the same way; `reports.read`: the list's items, truncated
when a cursor follows, and one for a report or its explanation;
`observations.get` and `evidence.raw.read`: one, never the bytes; the others
one). Whole-store and multi-source reads carry no scope. A replay names the
earlier effect by the id the service answered with.

**Maintenance windows (plan slice S4).** A maintenance revision's record carries
its closed reason as `reason_code`: `operator-edit` for the operator's edit,
`maintenance-survey-proposal-accepted` for an accepted proposal.
`schedules.maintenance.read` (R0) is one `read` record on whichever agent path
served it. `schedules.maintenance.update` exists on `mcp` as well as on `ui`;
there it is graded by the caller's resolved MCP authority (any MCP client, as
itself, [ADR 0084](adr/0084-mcp-operator-authority-without-delegation.md)), not
its grant. A caller that does not resolve one gets one `refused` record
(`failed` for `503 delegation_misconfigured`) with the delegation's or the
schema's code, `principal_kind` `agent` and no `delegation_ref`, and nothing is
relayed to the Processor. Under a delegation (#660) the call is a `delegated`
record with its `dlg_` reference: R1 for an apply within the seven-day bound, R2
for a prepare and its confirm up to 31 days; its catalogue's R3 is never
executed. A refused argument is not echoed: the record holds the code, never the
reason text, URL or window the caller sent. The maintenance writer requires a
delegated revision's decision reference to be `delegated-audit:<audit_id>`,
naming the audit record that authorizes it, which the delegated execution
reserves before it calls the writer (the prepare record for an R2 confirm, the
apply record for an R1 call)
([schedules](schedules.md#the-writers-contract-for-delegated-execution-plan-slice-s3)).

### The envelope to the Processor

The App forwards `x-kogane-correlation-id` (its request id) and
`x-kogane-audit-path` with every command and settings write, beside the actor
headers. The Processor's command and schedule routes refuse a request without
them, or with an `x-kogane-delegation-ref` outside the closed private
delegated-execution envelope on `mcp` (`parseAuditEnvelope`,
`packages/application/src/audit/call.ts`), exactly as they refuse a missing
actor (`invalid_command`, `operator_required`). When the
Processor's batch wrote the effect record it answers
`x-kogane-audit-recorded: 1`; the App strips it from the answer and records
nothing more. If the Processor's answer is lost (the binding throws or the
body cannot be read), the caller gets the answer it always got and the App
records `failed` with `upstream_unavailable`; if the Processor applied the
operation anyway, its `applied` record under the same correlation id is the
authoritative one.

### The Processor's own records (`alarm` and `lane`)

Plan slice S7
([ADR 0064, amendment of 2026-11-06](adr/0064-common-audit-log.md#amendment-the-alarm-and-lane-writers-slice-s7-2026-11-06)).
These records have no subject; the principal is the Processor's own, kind
`automatic`, and the builder admits only `applied`, `accepted` and `failed` on
these paths, so none of them is capped.

| Path    | Written when                                                                                                                                                                                                               | Operation, class                                                                               | Principal                              | What it names                                                                                                                                                                                                                 |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `alarm` | `ScheduleAlarm` claims an occurrence of a `collection`-kind job (`src/schedule-alarm.ts`)                                                                                                                                  | `alarm.occurrence.claim`, R2, `accepted`                                                       | `alarm:<job id>`                       | target `schedule:<job id>`, scope the job's schedule source, refs `occurrence:<occurrence id>` and `schedule:<job id>@<revision>`, diff `none`; the dispatch outcome stays in the occurrence row                              |
| `alarm` | the `processor-tick` alarm frees a collection lease whose holder went silent (`expireStaleLeases`, ADR 0085)                                                                                                               | `alarm.lease.expire`, R2, `applied`                                                            | `alarm:processor-tick`                 | target `collection-lease:<source>`, scope that source, diff `{"kind":"release","released":true}`; written only when the release changed the row (`changes()=1`) and the source is unlocked                                    |
| `lane`  | a tick of `instrument_auto_adoption`, `account_connection_review`, `reconciliation_sweep`, `card_settlement_sweep`, `card_settlement_auto`, `own_transfer_auto`, `purchase_recognition` or `maintenance_survey` wrote rows | `lane.tick`, R2 with a rule decision or commit, R1 with proposals only; `applied`, or `failed` | `lane:<lane>`, hyphens for underscores | refs `decision-revisions:<a>-<b>`, `commit-seq:<epoch>:<a>-<b>`, `proposals:<kind>:<a>-<b>` per closed kind; diff `{"kind":"lane","decisionRevisions":…,"commits":…,"proposals":[{"kind":…,"count":…}]}`; no target, no scope |

**The alarm record** is the last statement of the claim's own batch, joined
to the occurrence row that batch inserted (id, `started_at`, `started`) and
refused for an occurrence that already has one, so a redelivered alarm that
claims nothing records nothing. A record that cannot be written rolls the
claim back: the occurrence is neither claimed nor dispatched, and the alarm's
bookkeeping retry re-arms it a minute later. The `processor-tick` and
`sbi-vc-keepalive` occurrences (kinds `processor` and `keepalive`) write
none, which keeps the volume at about one record per enabled collection
occurrence.

**A retry claim writes no record.** The single retry of a `not_dispatched`
occurrence
([ADR 0039, amendment of 2026-11-08](adr/0039-alarm-schedule-management.md#amendment-a-durable-pre-rpc-dispatch-marker-2026-11-08);
[schedules](schedules.md)) claims the same occurrence
again with an UPDATE of its row, not a new claim batch, and appends nothing:
the first claim's record stays the occurrence's one claim record. That
record already exists for every retried occurrence, because only a
protocol-1 row can be retried and only the claim batch that carries the
record inserts one. The retry itself is named by the row's `retry_claimed_at`
and the `retry_claimed` log line, not in this log. The record's
`schedule:<job id>@<revision>` and `recorded_at` are the first claim's, even
when a settings edit in between fenced the retry on a later revision. The
`retry_claimed` log line names the revision the retry was fenced on, as
`scheduleRevision` (the field `claim_conflict` uses): the value the retry's
UPDATE compared the schedule's stored revision with, logged only when that
UPDATE claimed the row. No record names it, and the occurrence row has no
revision, so it lasts only as long as Workers Logs keep the line (seven days,
[schedules](schedules.md#alarm-and-lease-log-lines)): a log line is not
durable evidence. The settings edit's own record gives its time and its new
revision, which the line's `scheduleRevision` can be matched against while
the line is kept; after that, nothing settles whether the edit landed before
or after the retry's fence. The retry calls the collector
with the original nominal, so that revision only decided that the job was
still enabled with the same next reservation.

**A lane record** is not in the lane's batches, because a lane writes in
many. `runScheduled` (`src/worker.ts`, `src/lane-audit.ts`) reads a
high-water mark of `decision_revisions`, `economic_commit_log` (in the current
epoch), `reconciliation_proposals`, `card_settlement_candidates` and
`maintenance_survey_proposals` before an audited lane runs — one statement,
each part a seek on the table's key — and, after it, the lane's own rows above
the mark:

| Lane                        | Its own rows                                                                                                                                                                                                                                                       |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `instrument_auto_adoption`  | rule decisions of `rule:instrument-auto-v1` (an SBI bare domestic code adopted onto its listing, [ADR 0055](adr/0055-instrument-candidates.md#amendment-2026-11-08-adopt-sbis-bare-domestic-code-onto-its-listing-by-rule))                                        |
| `account_connection_review` | rule decisions of `rule:account-connection-auto-v1` (a `connection_contains` pair accepted or withdrawn, [ADR 0133](adr/0133-processor-account-connection-reviews.md#amendment-2026-11-29-rule-account-connection-auto-v1-accepts-the-pinned-accounts))            |
| `reconciliation_sweep`      | rule decisions of `rule:reconciliation-v1` (the automatic acceptance of a provider-linked pair); `reconciliation_proposals` of method `rule`                                                                                                                       |
| `card_settlement_sweep`     | `card_settlement_candidates`                                                                                                                                                                                                                                       |
| `card_settlement_auto`      | rule decisions of `rule:card-settlement-auto-v1`, the commit rows of that principal (a card settlement accepted or withdrawn, [ADR 0139](adr/0139-card-debit-account-settings.md#amendment-2026-12-12-rule-card-settlement-auto-v1-accepts-what-a-setting-covers)) |
| `own_transfer_auto`         | rule decisions of `rule:own-transfer-auto-v1`, the commit rows of that principal (an own transfer adopted, [ADR 0154](adr/0154-own-transfer-auto-rule.md))                                                                                                         |
| `purchase_recognition`      | rule decisions of `rule:card-purchase-recognition-v1`, the commit rows of that principal (ADR 0054); `reconciliation_proposals` of method `rule` (pending-to-posted candidates)                                                                                    |
| `maintenance_survey`        | `maintenance_survey_proposals`                                                                                                                                                                                                                                     |

Each reference is an inclusive range of positions — the rowid of the
TEXT-keyed tables, the commit sequence, the survey proposal's integer key —
and names the lane's own rows inside it; an operator's decision or an agent's
proposal written in between is inside a range but not named, and not
counted. `resolveLaneRef` reads a reference back. The diff counts the rows each
reference names and copies none of `processor_lane_ticks`' counts. No lane
writes a schedule or a maintenance rule, so no lane record names a setting.
A tick that wrote nothing — idle, flag off, or failed before writing — records
nothing; one that threw after writing is `failed`, with the tick's code when
it is a lower-case code and `lane_failed` otherwise. The lane records of one
tick share one correlation id. A mark or record that cannot be read or
written is logged as `{"event":"lane_audit_record_failed","lane":…,"code":…}`
and changes nothing the lane did.

## Daily caps

Per principal and UTC day (`AUDIT_DAILY_CAPS`): 2,000 `read` and 500
`refused` records. Past a cap the read is still served and the refusal still
answered, but the event only increments a row of `audit_overflow_counters`
(`operational-mutable`, keyed by day, principal, path and result; it keeps
the subject and principal kind for the aggregate). The cap check and the
increment read the day's count inside one batch, so exactly one of them
writes. `applied` and `accepted` records are never capped. The 200 `prepared`
cap is enforced by the store (`cap_reached`); only delegated two-step
preparations write `prepared` records.

The Processor's `audit_overflow` lane runs last on every tick: for each
counter row of a day that has ended it appends one `overflow` record
(operation `audit.overflow`, the counter's path, subject and principal,
`{"kind":"overflow","of":…,"count":…,"cap":…}`) and deletes the row in the
same batch, guarded on the count it read. At most 100 rows a tick; a tick
with no ended day writes nothing. Its tick row in `processor_lane_ticks`
counts `counters` and `written`.

## Reading

`GET /api/v2/audit` (operator only, `403 operator_required` otherwise) returns
the whole store, newest first, 50 records a page:

```json
{
  "schemaVersion": "kogane-audit-page-v1",
  "records": [ … ],
  "cursor": "…",
  "next": { "arguments": { "cursor": "…" } },
  "paging": { "limit": 50, "returned": 50, "hasMore": true, "stoppedBy": "limit" }
}
```

Query parameters, each at most once: `operation`, `path`, `principalKind`,
`result`, `from` and `to` (Asia/Tokyo calendar days, inclusive) and `cursor`;
anything else is `400 invalid_query`. The records keep their UTC instants;
only the day bounds are Tokyo days, so `from=2026-11-22&to=2026-11-22` reads
the records from `2026-11-21T15:00:00.000Z` up to, not including,
`2026-11-22T15:00:00.000Z` (`auditDayBounds`; owner decision of 2026-11-22,
[ADR 0128 amendment](adr/0128-one-paging-contract.md#amendment-owner-decisions-2026-11-22)).
A cursor issued while the days were UTC days does not continue: it answers
`400 cursor_mismatch`. The filters are in the SQL `WHERE` before the `LIMIT`, no
total is computed, and the cursor binds the filters it was issued under: a
cursor presented with other filters is `400 cursor_mismatch` with `mustMatch`
naming the six filter parameters, and a cursor this read did not issue is
`400 invalid_cursor` ([ADR 0128](adr/0128-one-paging-contract.md)). `next` and
`paging` carry the paging contract; the result's `cursor` is the same value,
deprecated for one release. `kogane.audit.search` takes the same six filters as
top-level arguments, read the same way, and answers the same codes with the same
`mustMatch`. Its schema publishes the closed values, so a value outside them is
`400 invalid_request` naming the argument; a day outside the calendar or a range
that ends before it starts is `400 invalid_query`, as on the route. The former
nested `filters` argument is refused as `400 invalid_request` with
`refs: ["filters"]`. Reading the log is a page load and is not recorded. Agent
routes `POST /api/agent/v1/audit.search` and `/audit.get`, also served as
`kogane.audit.search` and `kogane.audit.get`, require `audit.read` and whole
account scope. Their source predicates precede the page window and cursor, with
financial and schedule source scopes separate. Null-source records require whole
scope on both axes. Other subjects are pseudonymized; details outside scope and
absent details return the same refusal.

### The 監査ログ page (plan slice S8)

`/audit` in the web UI (`apps/web/src/pages/Audit.tsx`) is a read-only view of
`GET /api/v2/audit`, listed in the navigation of the observation client that
`services/app` serves (not the evidence-only build). It shows one server page at
a time, newest first, with each record's stored UTC time, operation, risk class
and step, result with its closed result and reason codes, principal kind,
principal and path, target and scope, a summary of its diff (rows read, revision
from and to with the changed field names, decision counts, request status,
release, overflow count and cap, and a lane tick's decision revisions, commits
and proposals per kind), and a disclosure of its identifiers (audit id, request
id, delegation reference, idempotency key, digests, linked audit ids,
references, among them an alarm record's occurrence and a lane record's ranges).
The `alarm` and `lane` records appear like any other, under the principal kind
自動処理 and their `alarm:<job id>` or `lane:<lane>` principal, and both paths
and both operations are filter values. The operation is named in Japanese next
to its code; the result, path, principal kind, step, scope namespace, changed
field names, decision counts, request status and lane proposal kinds are shown
by their Japanese names; result and reason codes, and any value without a
Japanese name, are shown as the code itself. There is nothing else to show: the
record holds no amount, provider text or body.

- **Filters** are the server's closed values only: operation (the names of
  `OPERATION_CATALOGUE`), result, path, principal kind and an Asia/Tokyo day
  range (labelled 日本時間; the record times stay UTC).
  They are query parameters of the page URL (`/audit?result=refused`), so a
  filtered view deep-links; a URL with any other key, a repeated key, a value
  outside those lists, a day that is not a calendar day or a range that ends
  before it starts is refused on the page and sends no request.
- **Paging** follows the server's cursor: next, previous (the cursors already
  read) and a restart from the newest record. The page shows its page number
  and the records on that page, never a total. A cursor the server refuses
  (`400 cursor_mismatch` or `400 invalid_cursor`) is reported, with the
  restart offered.
- **Validation.** The browser checks every page before rendering it
  (`packages/observation-shared/src/audit-contract.ts`, through
  `validApiResponse`): the schema version, at most 50 records newest first,
  each field in the builder's closed vocabulary, references in its closed
  patterns, one strict shape per diff kind, and the pairings the table's
  CHECK constraints require. On the `alarm` and `lane` paths it also holds
  the builder's own pairings: the principal is `alarm:<job id>` or
  `lane:<lane>` by path, the result is `applied`, `accepted` or `failed`, and
  the step is `call`. A `lane` diff has exactly its four keys, non-negative
  counts, and proposals of closed kinds, each kind at most once with a
  positive count (in any order, as the builder's schema admits; the builder
  stores them sorted). A page outside them is an error, never a partial
  table. The shared package may not import the application layer, so the
  lists are restated there and a test pins them to the builder's.
- **Refusals.** A non-operator (`403 operator_required`) and a caller Access
  did not verify (`401 authentication_required`, answered before any route)
  are told that the log is shown to the operator only, as the 依頼の一覧 and
  依頼の経過 pages tell them, and no record is shown; a deployment without the
  route (`404`) says the log is not provided; a cursor the route no longer
  honours (`409`) says this page's continuation cannot be read
  (このページの続きを読み込めません, the 依頼の一覧 page's words for its own
  stale cursor) and offers to read again from the newest record.

A record whose target is an operations request (`op_<id>`) links to that
request's read-only 依頼の経過 page (`/operations/op_<id>`,
[operations API](ops-api.md#collector-execution-adr-0048)). The requests
themselves are listed on the 依頼の一覧 page (`/operations`, the list route of
[ADR 0086](adr/0086-operator-operations-list.md)); this log is where the
operator sees who made one, which the list does not show.

The page reads no capability from `/api/meta`: like the schedule settings
page it is always listed, and the server's operator check is the only gate.
There is no delegation to show: ADR 0084 removed the delegation table and
its status route.

## Cost

Indexes: by principal, by scope, by operation (each with `recorded_at`), by
target, by correlation id, by time (`recorded_at`, `audit_id`), and the two
unique partial indexes (one `applied`/`accepted` record per confirmed prepare
and per principal, operation and caller key). The page is one range on the
time index — from its first day to the earlier of its cursor and the end of
its last day — so a later page or an older day seeks to its place instead of
walking the index from the newest record, and nothing is sorted; the other
filters are checked on the rows that range reads. The daily cap counts the
principal's own records of the day through the principal index; the
one-record-per-effect check reads the target index; the overflow lane reads
only ended days through the counter table's key.
`packages/application/test/audit.test.ts` asserts these plans without table
statistics, and that the page's range form answers exactly what the page's
first text (every bound behind `IS NULL OR`) answered. Each operator write and
each agent call adds one row; volume is bounded by the operations themselves
and by the caps above. Each claimed collection occurrence adds one row (about
a dozen a day with today's jobs), and each writing tick of an audited lane one
row; an audited lane adds one mark statement before it runs and one range read
per table it writes after it, each on the table's key, so it reads only what
was written since its mark. `services/processor/test/lane-audit-plans.test.ts`
asserts every plan of `src/lane-audit.ts` without table statistics, including
`resolveLaneRef`'s. The `reconciliation_proposals` reads write `+kind`: as
\#925 shipped them (`GROUP BY kind`, and `kind=?3` in the reference read) the
planner walked the whole `reconciliation_proposals_kind_stage` index for the
grouping order on every tick of `reconciliation_sweep` and
`purchase_recognition`, and the reference read sought every proposal of its
kind. The test keeps both shipped texts (with their SHA-256) and proves the
current reads return the same rows in the same order on synthetic stores of up
to 20,000 proposals. On a synthetic store with 25 proposals past the mark,
D1's `rows_read` for the tick's proposal read under Miniflare was the table's
size as shipped (1,000, 10,000, 100,000 and 300,000) and 43 now at every size;
a reference read naming 25 proposals reported every proposal of its kind (one
in seven of the table) as shipped and 25 now. A claim's
one-record-per-occurrence check reads the earlier records of its job's target
(`schedule:<job id>`) through the target index, one more for each claimed
occurrence of that job.

## Not recorded, and other limits

- The `processor` tick and `keepalive` alarm occurrences, an alarm dispatch's
  outcome (it stays in the occurrence row), the retry claim of a
  `not_dispatched` occurrence (its first claim's record stands for it, and no
  record names the schedule revision the retry was fenced on; only the
  `retry_claimed` log line does, for as long as Workers Logs keep it,
  [above](#the-processors-own-records-alarm-and-lane)), lane ticks that wrote no
  decision, commit or proposal, and the lanes that write none of them (parsing,
  identity, projections, prices, rewards, reports, operations dispatch, the
  decision outbox, the overflow aggregate).
- A lane record is written after the lane, not in its batches: a lane's
  decisions or proposals can stand without their record when the mark or the
  record cannot be read or written (`lane_audit_record_failed` in the log), or
  when the Worker is stopped between the lane and its record. Its ranges
  assume one scheduled tick at a time (the one `processor-tick` alarm runs the
  lanes in sequence); two overlapping ticks of one lane, or of
  `reconciliation_sweep` and `purchase_recognition` (both write rule
  `reconciliation_proposals`), would both name the rows either wrote.
- The rowid positions of `decision_revisions`, `reconciliation_proposals` and
  `card_settlement_candidates` hold only while those tables are not rebuilt: a
  `VACUUM`, an export and re-import, or a migration that copies a table
  without its rowid renumbers it, and earlier lane references would name
  other rows or none. A migration that rebuilds one of them copies the rowid.
  Migration 0123 deleted duplicate undecided `card_settlement_candidates`
  ([ADR 0138, amendment 2026-12-11](adr/0138-recapture-keeps-settlement-current.md#amendment-2026-12-11-the-owner-retires-the-duplicates)):
  a settlement sweep range recorded before it names fewer rows. It kept the
  table's newest row, so no rowid is reused.
- Page loads and reads of the operator's GET routes (the schedules page, the
  read pages, `/api/v2/query`, this log), except
  `GET /api/ops/v1/operations/{id}` and the list `GET /api/ops/v1/operations`,
  which are operations reads and are recorded.
- A request refused before authentication (401), the deployment's
  service-token bootstrap (no subject), a path or tool this deployment does
  not serve (`404 not_found`, MCP `unknown_tool`; under `/api/ops/v1` that
  includes a percent-encoded spelling of a route's fixed segments, which is
  never served, so no operations request is accepted unrecorded), and the MCP
  protocol's own messages (`initialize`, `tools/list`, `ping`, an accepted
  notification) —
  including a JSON-RPC error `/mcp` answers inside a `200` (an unknown method,
  `-32601`), and the same `-32601` the 2026-07-28 revision answers under
  `404` for a method the server does not serve (`ping` among them: that
  revision has no `ping`); no other `/mcp` answer is a `404`.
  Everything `/mcp` refuses with an HTTP status before a message
  reaches a tool is recorded once as `mcp.request`: the App's own refusals (a
  method other than POST, a query string, a cross-origin request, no grant)
  and the MCP SDK's (`400 invalid_body` for a body that is not JSON, not a
  JSON-RPC message or carries an unsupported protocol header,
  `406 not_acceptable`, `413 request_too_large`, `415 unsupported_media_type`).
  A tool that throws is recorded `failed` by its own call and not again by the
  transport.
- A subject outside the actor shape (`actor_not_supported` for a subject
  `ACTOR_PATTERN` refuses; an agent-only `mcp-client:` subject fits the shape
  and its refusal is recorded, above): the record could not hold it, so the
  request log carries `audit_write_failed` instead. The
  same holds for any read, replay, refusal or failure record that cannot be
  written: the answer never changes. An effect record is different: it is in
  its writer's batch, so an effect whose record cannot be built or written is
  not applied either, and the caller gets the writer's failure (the
  schedules' `503 scheduling_unavailable`, the survey's
  `503 decision_record_failed`, a command's 5xx, and the proposal tool's
  `500 internal_error`; its `409 idempotency_conflict` is only for a
  proposal whose decision is already recorded,
  [agent API](agent-api.md#proposals-are-not-adoptions)). The command,
  operations and schedule writers act only for a principal whose subject the
  actor shape admitted (`principalFor`); the
  proposal tool acts for any proved caller (ADR 0084: every one holds the
  whole-store grant), so a subject outside the actor shape can read but
  cannot propose.
- `replayed` and `failed` records are not capped (ADR 0064 caps `prepared`,
  `read` and `refused` only).
- With one principal on several paths (the owner's subject on `ui` and on the
  browser-audience agent routes), the overflow aggregate is one record per
  path and capped result per day.
- Delegated execution, bounded preparation/confirmation, exact schedule replay
  and scoped audit reads use the common record. Command/job reversal references
  are checked against their original native effect. Maintenance uses its
  prepared/effect references and does not accept a caller-supplied reversal
  reference. S6 survey acceptance was unavailable then (since 2026-11-07:
  [ADR 0050, 2026-11-07 amendment](adr/0050-maintenance-survey-proposals.md#amendment-delegated-decisions-over-mcp-2026-11-07)).
  Since ADR 0084 every MCP client the MCP Access application admits writes these
  delegated effects as itself.

Tests: `packages/storage-d1/test/audit-records-migration.test.ts` (the table's
guards), `packages/application/test/audit.test.ts` (builder, effect statement,
caps, overflow, chokepoint, page and plans),
`services/processor/test/change-lifecycle.test.ts` and
`services/processor/test/schedule-audit.test.ts` (each Processor writer and its
envelope), `services/app/test/audit.test.ts` (every path end to end, the lost
answer, the caps, the operator's read and a deep scan for provider text, a
token-shaped value and an amount, and that the served page passes the page's
contract), `services/processor/test/schedule-alarm-audit.test.ts` (one record
per claimed collection occurrence, none for the processor tick and keepalive, a
claim rolled back with its record),
`services/processor/test/schedule-dispatch-marker.test.ts` (a retry claim adds
no second record; the first claim's revision stays; the `retry_claimed` line
names the revision the retry was fenced on, and a lost fence logs none),
`services/processor/test/lane-audit.test.ts` (ranges that name exactly the
lane's rows with other writers' rows in between, idle, off and unaudited lanes,
a lane named like a built-in property such as `constructor` taken as unaudited,
a failed tick, a record that cannot be written),
`services/processor/test/lane-audit-plans.test.ts` (every lane audit read is a
key range without table statistics; the proposal reads equal the shipped text),
`services/processor/test/card-purchase-lane-audit.test.ts` (the deployed
purchase recognition lane's decisions, commits and candidates),
`apps/web/test/audit-contract.test.ts` (the page contract against pages
`readAuditPage` produces, its restated lists and patterns, the Japanese labels
and the URL filters) and `apps/web/test/audit.browser.test.ts` (the page on a
desktop and a phone viewport: navigation, title and focus, labels, cursor paging
without a total, filters, the refused URL, the non-operator, a malformed page
and a refused cursor).

## S3 maintenance execution and confirmation (2026-10-10)

Status: accepted (merged 2026-10-10 in #660). The implementation reuses
the reviewed S3/R2/jobs slices and #564's native writer. It was integrated
against main `c0c4088a`; #652's temporal refusal and #643's release guard are
preserved. The [integration plan](plans/2026-10-mcp-maintenance-followups.md)
records the publication and activation boundaries. No grant or deployment is
implied by this implementation.

The closed MCP payload accepts `apply`, `prepare` and `confirm` plus an
idempotency key. R1 apply keeps the seven-day joined-deferral bound. R2
prepare validates with the trusted 31-day bound and records a capped,
expiring preparation; only a matching confirmation may use that bound to
write. A newly caused, moved or extended joined deferral over 31 days is
refused; pre-existing longer operator windows may remain unchanged or shorten.
A caller cannot supply `decisionRef`,
`deferralBound` or a rollback audit reference. The R1 rule references its
reserved effect audit id; the R2 rule references the verified preparation
audit id, and its effect record links the same preparation.

Current delegation capability and source scope are checked before looking
up a replay receipt. Exact retries return the original saved id/revision
without another writer call or alarm reconciliation. Changed payloads do not
reuse a receipt. Fresh writes revalidate at the private Processor adapter.
The common applied/accepted-effect audit count enforces the actual delegation's
`writesPerDay` across operation kinds and delegation-reference changes. It
shares one D1 batch with the native writer's 30-per-principal rolling-day cap,
revision guard, domain write and audit append; failure rolls back the batch.
Preparation reports the lesser remaining budget. It grants no authority by
itself.

The native writer captures the source's append-only revision count before
reading joined windows. Its delegated INSERT checks that count again inside
the batch, so concurrent edits to different rules cannot jointly exceed the
deferral bound. The count uses the existing covering maintenance source
index and scales with that source's history, not constant time. The immediate
provenance update also requires that INSERT to have changed a row, and the
append guard binds the decision reference: a same-millisecond losing retry
cannot replace a winner's official URL or append an effect.

The write result distinguishes `saved` from reconciliation `completed` or
`pending`; a replay returns reconciliation `null`. None asserts that a
reservation is armed. The maintenance read tool supplies the reservation and
next-run state. Audit rows keep digests, closed codes and references, not the
official URL or other provider text.

The tests use synthetic local D1 data and synthetic Access keys. They cover
signed MCP entry, revocation and scope-before-replay, both hard bounds,
prepare/effect linkage, shared daily budget, rollback, exact retries, concurrent
joined windows and losing-provenance writes. Production migration state and
real-client use were not checked. `MCP_DELEGATIONS` stayed empty then, and the
committed MCP financial-reader grant received no schedule authority;
[ADR 0084](adr/0084-mcp-operator-authority-without-delegation.md) (2026-11-07)
removed both, and every MCP client now reads and revises maintenance windows
over every schedule source, as itself. S6 survey acceptance remained unavailable
pending the separate owner decision (delegated survey decisions since
2026-11-07:
[ADR 0050, 2026-11-07 amendment](adr/0050-maintenance-survey-proposals.md#amendment-delegated-decisions-over-mcp-2026-11-07));
no survey grammar, grants, Access, authentication or deployment is changed.
