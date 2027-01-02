# Processor: shared-R2 terminals, registration, lanes and operations dispatch

Unified plan U08 (chapters 02 §1-3 and §5, 03 §4-§7, 05 §6, 15 §2). What the
Processor (`services/processor`, Worker `kogane-observation-pipeline`)
does with a collection run that a collector persisted into the shared DATA
bucket, how it stays exactly-once, what it records per stage, and what it took
over from the retired importer.

Production enables the current lanes. Collection is shared-only and projections
use READ exclusively; see [rollout.md](rollout.md).

## 1. What the terminal is, and is not

A collector writes its objects first and its terminal manifest last
(`packages/collection`, [collection-contract.md](collection-contract.md)). The
terminal is the record that the run **finished persisting the bytes it decided
to keep**. It is not a claim that the provider returned everything, not a
claim that the parse worked, and not a claim that a reader ever saw the result
(plan 03 §5). A `partial` acquisition stays partial the whole way through; no
step below widens it.

The Processor therefore records per run and per stage, not one
`last_success_at`: a newer run succeeding says nothing about an older run that
is still unregistered.

## 2. Two ways in, one use case

| Path                         | Trigger                                                              | Boundedness                                                                                                                                                                                 |
| ---------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Queue consumer               | R2 event notification on the DATA bucket, `runs/` + `/terminal.json` | one batch of at most 10 messages, all sharing one registration budget of 500 operations (§3.3)                                                                                              |
| `collection_scan` alarm lane | every 5 minutes                                                      | up to 5 staged registrations continued first (of up to 25 pending runs read; one whose terminal is missing spends none), then one R2 list page (25 keys) and at most 5 registrations (§3.3) |

Both call `registerTerminal(source, runId)`
(`packages/application/src/collection/register-terminal.ts`). The queue only
wakes the Processor sooner; the terminal in R2 is the record, so:

- a **lost notification** costs time, not evidence — the scan finds the run
  and no provider is contacted (G1-04);
- a **duplicate notification** costs one query — the run already has a
  completed `registered` stage (G1-05, G1-11);
- a message the consumer cannot vouch for (another account, another bucket,
  a malformed body) is acknowledged and dropped rather than retried forever,
  because the scan covers it anyway.

What the consumer does with each outcome, exactly:

| Outcome of `handleTerminalNotification`                        | Message   | Why                                                                                        |
| -------------------------------------------------------------- | --------- | ------------------------------------------------------------------------------------------ |
| `flag_off`                                                     | **acked** | the flag is off; the message is logged and dropped, never retried into the DLQ             |
| `invalid` (account, bucket, shape), `ignored` (not a terminal) | acked     | not a fact about a terminal in the DATA bucket                                             |
| `registered`, `already_registered`, `blocked`, `missing`       | acked     | done, or nothing further a retry could change                                              |
| `pending` (operation budget spent, progress recorded)          | acked     | the run is unsealed and the next scan tick continues it; retrying would push it to the DLQ |
| `deferred` (the batch's budget was spent before it started)    | retried   | nothing was registered; a later delivery starts it, or the scan if it lands in the DLQ     |
| `retryable` (ingest client or route absent)                    | retried   | a configuration fix will make it succeed; after `max_retries` it lands in the DLQ          |
| the handler threw                                              | retried   | a CORE or R2 failure; the log carries a safe code only                                     |

With the flag off the queue therefore drains harmlessly: every message is
acknowledged with a `flag_off` log line, and the terminals stay in R2 for the
scan to find once the flag is on.

The scan is a **full bounded walk of the whole `runs/` prefix** with an R2
list cursor in `collection_scan_state`. It is deliberately not a recent-time
window and not a lexicographic watermark: a run whose terminal is confirmed
late sorts wherever its run id puts it, and "everything after the newest key I
saw" steps straight over it (03 §6, G1-12). When the walk finishes, the cursor
is cleared and the next tick starts at the beginning of the prefix again.

A tick that spends its registration budget leaves the cursor where it was, so
the next tick lists the same page; the runs it already registered answer in
one query each and the rest make progress. That cannot skip a run, which a
remembered position inside a page could.

**What spends one of the five**
([ADR 0024](adr/0024-collection-scan-judged-terminals.md)). Only new work does:
a registration, a pending run the listing reaches, a first verdict, a retry that
is due, a missing terminal. A registration that threw spends none (amendment of
2026-11-06, below). The continuations that run before the listing have their own
bound of five and spend none of these; a continuation whose terminal is not
found spends none of that five either (§3.3, amendment of 2026-11-08), nor does
one answered from its `collection_runs` row (§3.3, amendment of 2026-11-19). A
terminal CORE has already judged under the current registration contract and the
same terminal digest is answered from its `collection_runs` row and spends
nothing:

| Listed terminal                                                  | Attempted?                                   | Spends one of the five | Holds the page                |
| ---------------------------------------------------------------- | -------------------------------------------- | ---------------------- | ----------------------------- |
| no `collection_runs` row yet                                     | always                                       | yes                    | if over budget                |
| registered                                                       | no (`already_registered`)                    | no                     | no                            |
| blocked                                                          | never again under this contract version      | no                     | no                            |
| newest `registered` stage `retryable`, recorded under 24 h ago   | no; its recorded code is counted             | no                     | no                            |
| newest `registered` stage `retryable`, recorded 24 h ago or more | yes, once; a repeat refusal appends a row    | yes                    | if over budget                |
| `pending`                                                        | yes (continued first, and again when listed) | yes, when listed       | if over budget                |
| its registration throws (nothing recorded)                       | yes, on every walk                           | no                     | if the 500 operations run out |

Such an answer costs three operations of the invocation's budget (the terminal
read, the conditional insert and the row read) for a registered or blocked run,
two for an oversized terminal already recorded (the lookup finds its row), and
five for a retryable run within its interval (two stage reads more); it writes
nothing. The same oversized bytes stored again under another etag are the one
exception: they are hashed once more, for six operations, and gain a stage row.
A page of 25 judged terminals costs at most 125 of the 500, plus the
scan's own four (the list, the pending read, the state read and the state
write), so a page of 25 judged terminals finishes in one tick and the cursor
moves on even when nothing registered. The retry interval is
`RETRYABLE_RETRY_INTERVAL_MS` (24 hours); each attempt that is refused again
appends one `registered` `retryable` row, whose `recorded_at` is what the
interval is measured from, so a retryable run is attempted at most once per day
and only when the walk reaches it. A blocked run is never attempted again: the
block is write-once, and only a new registration contract version, which is a
new identity and so a new row, judges it again. The queue consumer passes no
interval: every delivery is a real attempt, and the queue's own `max_retries`
bounds it.

`pages_completed` and `cycles_completed` in `collection_scan_state` count
finished pages and finished walks only. A tick held by its budget records when
it ran and what it saw (`last_scan_at_ms`, `last_seen`, `last_registered`,
`last_blocked`) and leaves both counters and the cursor as they were. Before
ADR 0024 every tick counted a page, and a held tick on the first page, whose
cursor is null, also counted a cycle.

A registration that **throws** — R2 or CORE unavailable, or a refusal CORE
made that the derivation did not foresee — is counted in the lane's `failed`
and logged by its error class only, one
`{"event":"collection_scan_registration_failed","code":…}` line per throw
(`collectionScanStage` in `src/worker.ts`; the code is one of the finite
built-in class labels of §7, never the error's writable name or message).
Nothing is recorded for that run, the page still advances and the next walk
tries it again. It spends none of the
five, so failing runs never stop the page by themselves (G1-13; ADR 0024,
amendment of 2026-11-06). Before that amendment each throw spent one, and a
page with five or more terminals that throw on every attempt held the cursor
for good. **Open limit:** a throw still costs the operations it spent, and
the invocation's 500 (ADR 0010) still bound the tick. A throw late in a
registration is expensive — a seal refusal re-verifies the run on every
attempt, and one that yields at the budget first stays `pending` and is
continued, and throws, on every tick — so a page whose throwing terminals
spend the whole operation budget on every tick still holds the cursor:
measured on the test's synthetic page, eight two-artifact runs refused at the
seal finish their page and nine hold it. A seal CORE's completeness
trigger refuses (`run_inventory_incomplete`) is not in this class: it is a
verdict about the terminal and blocks the run (§3; ADR 0024, amendment of
2026-09-26).

## 3. Idempotency and what blocks

The identity is the tuple of plan 03 §4:

```text
(source, runId, terminalDigest, registrationContractVersion)
```

`registrationContractVersion` is `terminal-registration-v3` (since
[ADR 0083](adr/0083-release-vpass-collector-statement-pages.md); `v2` from
ADR 0022, `v1` before it), the version of the `terminal-v1` → ingest-contract
derivation in `packages/application/src/collection/descriptors.ts`. When that
derivation changes what a terminal _means_ in CORE, the same run registers
again as a new revision and the old registration is kept. A terminal an
earlier version registered whose descriptors the new version does not change
is **carried over** instead: the new version's row is linked to the fetch run
the terminal already is, so one capture is never parsed twice (§3.4).

| Situation                                                                                                                       | Outcome                                            | Recorded                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| First sighting of a valid terminal                                                                                              | registered                                         | `persisted` completed, `registered` completed, run linked to `fetch_runs`                         |
| Same terminal again                                                                                                             | no-op                                              | nothing new                                                                                       |
| Different manifest, same run id (under any contract version)                                                                    | blocked `terminal_digest_conflict`                 | the _new_ sighting is blocked; the earlier rows are untouched (G1-06)                             |
| Source not in the collector mapping (§3.1)                                                                                      | blocked `unknown_source`, **no port call**         | `persisted` completed, `registered` blocked                                                       |
| Source maps to an id CORE has no active row for                                                                                 | blocked `source_undeclared`, no port call          | as above                                                                                          |
| `providerOutcome: failed` with no provider artifact                                                                             | blocked `provider_run_failed`, **no seal**         | `persisted` completed, `registered` blocked; the run and its outcome stay on record (§3.2)        |
| Manifest CORE would refuse at the seal (a sanitized capture with no `redacted` step, a derived artifact with no lineage)        | blocked with the derivation's safe code, no seal   | `registered` blocked; the derivation checks CORE's rules before any port call                     |
| Referenced object missing or resized                                                                                            | blocked with the object's reason code, **no seal** | `registered` blocked (G1-14)                                                                      |
| Seal refused by CORE's completeness trigger (a unit or the run declares another artifact count than it holds)                   | blocked `run_inventory_incomplete`, **unsealed**   | `registered` blocked naming the fetch run left unsealed (ADR 0024, amendment of 2026-09-26)       |
| Terminal too large, not JSON, not a valid manifest, of another identity, not canonical, or not the digest its metadata declares | blocked with the reader's reason code              | a run row under one digest per stored object (below), `persisted` blocked; the scan continues (G1-13) |
| Terminal whose bytes R2 failed to return (`terminal_unreadable` from the reader)                                                | not judged: the call throws, like an R2 failure    | nothing; the scan counts it in `failed` and the next attempt reads it again (§2)                  |
| Processor's ingest client or route absent                                                                                       | **retryable**, not blocked                         | `registered` retryable, one row per change of state or per attempt 24 h after the last (ADR 0024) |
| Operation budget spent (§3.3)                                                                                                   | pending, **unsealed**                              | `registered` pending naming the fetch run; the next call does only what is missing (G1-10)        |
| Registered under an earlier contract version, descriptors unchanged (§3.4)                                                      | already registered, **carried over**               | this version's row linked to the existing fetch run, `registered` completed naming it             |

The derivation does not re-check every seal rule. A manifest whose units'
`artifactCount` disagrees with the artifacts that name them, or that puts a
step other than `decrypted`/`extracted` on a provider role, is refused by
CORE's seal trigger (`run_inventory_incomplete`), which is not a derivation
refusal: it reaches `register-terminal.ts` as a D1 trigger error at the seal.
Since the ADR 0024 amendment of 2026-09-26 it is a verdict: the run is blocked
`run_inventory_incomplete`, once, and the scan answers it from its row
afterwards. Of the errors the seal itself raises, only a trigger refusal whose
code is in the closed list `SEAL_REFUSAL_CODES`
(`packages/application/src/collection/seal-refusal.ts`; today
`run_inventory_incomplete` alone) is classified this way. The fetch run the
attempt made stays in CORE, catalogued and unsealed, so invisible to normal
readers, and the blocked stage's `evidence_ref` names it
(`collection_runs.fetch_run_id` stays null: a blocked run is not registered).
A later contract version attempts the terminal once under its own run key and
blocks again, so each version leaves at most one such fetch run per run id.
Any other trigger code, constraint or D1 error from the seal still throws. The
collectors are what keeps a seal refusal from happening at all
([ADR 0021](adr/0021-collector-registration-contract.md),
[collection: the registration contract](collection.md#shared-data-bucket-per-source-u09)):
`services/processor/test/collector-plans.test.ts` registers every collector's
real `*RunPlan` output against the whole CORE schema and the ingest
bootstrap (`infra/bootstrap/ingest-clients.sql`), and fails on any block, any
retryable stage or any unsealed run.

A resumed registration reads what the run already has — its units, ranges,
catalogued artifacts, staged inventory items and unit reports, one statement
each — and skips it, so the budget is spent on new work and a run of any size
the manifest schema allows converges over as many invocations as it needs.
Every port operation is idempotent on its own key, so a call that re-runs one
anyway is a no-op rather than a conflict.

A terminal the reader refuses after reading it is recorded under the SHA-256 of
the bytes it read. One it refuses as `terminal_too_large` (over 8 MiB) is not
read at all: the reader cancels its body and hands back the object's size, etag
and the SHA-256 R2 keeps, if any. Such an object can be any size R2 stores, so
registration reads its bytes last
([ADR 0024](adr/0024-collection-scan-judged-terminals.md#amendment-2026-12-24-an-oversized-terminal-is-hashed-once-per-object-and-only-up-to-64-mib)):

1. A block already recorded for this run and this object (same size and etag)
   answers, and no byte is read.
2. The SHA-256 R2 keeps, because the writer declared it on the put, is recorded.
3. Up to 64 MiB (`MAX_HASHED_TERMINAL_BYTES`), the body is hashed as it streams
   (`sha256HexOfStream` in `packages/collection/src/stream-digest.ts`:
   Cloudflare's `crypto.DigestStream` in Workers, `Bun.CryptoHasher` under Bun),
   one chunk in memory at a time.
4. Over that, the digest is the SHA-256 of the text
   `r2-metadata-v1:<size>:<etag>`.

The run's `persisted` `blocked` stage says in `evidence_ref` which it is:
`r2-object-v1:<size>:<etag>` for a SHA-256 of the content (2 and 3), and the
hashed text itself for 4. **A row whose stage names `r2-metadata-v1` proves
nothing about the object's content**, although its `terminal_digest` looks like
any other. An object replaced between the refusal and the hash is not recorded:
the call throws `terminal_changed` and the next attempt judges the new object
(`services/processor/test/collection-oversized-terminal.test.ts`, and the
Workers path against real R2 in
`packages/collection/worker-test/r2-terminal.test.ts`).

### 3.1 Collector ids, CORE source ids and producers

A collector names itself in its terminal and in its `runs/<source>/` prefix by
its **own** id. For most collectors that is the CORE source id; for four it is
not (`sbi-shinsei` → `sbi-shinsei-bank`, `prestia-globalpass` → `global-pass`,
`prestia-bank` → `prestia`, `smbc-direct` → `smbc-bank`), and
`v-point-pay-email` shares the `v-point-pay` source with the V Point Pay
collector. The mapping is the closed table `COLLECTOR_SOURCE_IDS` in
`packages/application/src/collection/descriptors.ts`:

- `collection_runs.source` keeps the collector's id — it is the R2 identity
  the terminal key is derived from;
- `fetch_runs.source_id` is the CORE id, so nothing downstream has to know a
  collector's name;
- a terminal whose source is not a key of the table is recorded and blocked
  as `unknown_source` before any registration; extending the table is a code
  change with a test, not a runtime guess.

The terminal's `producer` is registered as the CORE producer, and a shared-R2
collector names itself `collector-<collector id>` (U09). Those producers do
not exist before U09, so the Processor's ingest routes are declared together
with them in `config/ingest-clients.json` and applied as one idempotent SQL
file (§10). `scripts/config-bootstrap.test.ts` checks that the declared
routes are exactly the mapping table's entries and that every CORE id the
table points at is a declared source; `tests/collector-producers.test.ts`
checks the collectors' side, that every terminal a collector writes names
`collector-<its source>` and that the pair is one of those routes
([ADR 0014](adr/0014-collector-producer-ids.md)). A terminal already written
with another producer keeps it: it stays `retryable` with
`inactive_ingest_route` and never registers.

### 3.2 Failed runs

A terminal exists for a run that failed at the provider: the collector
persisted whatever it decided to keep — often only its own `manifest.json`,
sometimes an error capture — and wrote the terminal with
`providerOutcome: failed` (plan 03 §2). Registration distinguishes two cases
by the artifact roles, never by the outcome alone:

- **no provider bytes** (nothing, or only `collector_manifest`,
  `collector_error`, `collector_summary`, `collector_derived`): the run is
  recorded with its outcome and blocked as `provider_run_failed`. No fetch
  run is created and nothing is sealed, so an empty sealed run can never read
  as a successful acquisition with no observations;
- **a provider artifact is present** (`provider_*`,
  `sanitized_provider_capture`, `user_capture`): the run registers and seals
  like any other, and its terminal report says `failed`. Nothing is widened.

A run's own `coverageStatus` is recorded on the run row and nothing derives
an outcome from it. A unit's coverage is what the collector says it captured
of what the run set out to collect
([ADR 0026](adr/0026-collector-unit-coverage.md)): `complete` becomes the
unit report `success`, `partial` becomes `partial`, and a unit with a safe
error code is `failed`. A run is `success` in `observation_fetch_runs` only
when every unit report is `success`, so a `success` run with a `partial` unit
(GLOBAL PASS, whose collector has not shown a month is whole, and a Vpass
card with a month short of or without its stated total) is `partial` there
and gets no parse job.

The collector's normalized `manifest.json` is one artifact among the others;
registration never reads it. The terminal's own `artifacts[]` is the
authoritative list, and its `storageRef.key` values are the content-addressed
`objects/<2 hex>/<sha256>` keys, checked against each artifact's digest by
the manifest validator.

A block is write-once, which is why a missing ingest route is retryable
instead: the block would outlive the operator's fix. A retryable stage row is
appended when the state or the code changes, and otherwise at most once per
retry interval (`RETRYABLE_RETRY_INTERVAL_MS`, 24 hours, measured from the
newest row), so an append-only table does not fill with one row per tick or per
queue redelivery.

### 3.3 Operation budget and staged registration (issue #87)

Issue #87 was filed against the retired Vpass importer, whose initial path
catalogued every page group and five artifacts through Service Binding calls
in one invocation, against Cloudflare's limit of 32 Worker invocations per
request. That importer, its signed continuations and its queue are gone
(§8, [legacy-retirement.md](legacy-retirement.md)). Registration now runs in
process here and makes no such call at all. The Processor's bindings only start
collectors. `scripts/service-binding-chain.test.ts` checks both and
[counts the longest chain](operations.md#11-invocation-budget-probe-issue-87).

The question the issue asked still applied to the successor: registration was
bounded by artifact count (500 per call) and nothing else. Every call added
every unit and every range of the manifest, re-verified every referenced
object and re-staged every inventory item before cataloguing anything, and the
manifest schema allows 1,000 units, 1,000 ranges and 10,000 artifacts. Each of
those is several CORE statements or an R2 call, against a documented
[D1 limit](https://developers.cloudflare.com/d1/platform/limits/) of 1,000
queries per Worker invocation and a
[Workers limit](https://developers.cloudflare.com/workers/platform/limits/#subrequests)
of 10,000 subrequests per invocation (Workers Paid). Measured before this
change, one 34-artifact Vpass card cost 669 D1 statements and 69 R2 calls in a
single call, and a queue batch holds up to ten such terminals. Staging an
inventory was also broken: its chunk of 50 items was above the contract's 30,
so a run of more than 50 artifacts failed `invalid_items` on every attempt and
never sealed.

**The budget.** Every registration of one Worker invocation — the queue
consumer's whole batch, or the scheduled tick's `collection_scan` and
`operation_dispatch` lanes together — spends from one `RegistrationBudget` of
**500 operations**, where an operation is one D1 statement (each statement of a
batch counts) or one R2 call (`packages/application/src/collection/budget.ts`).
The count is measured, not estimated: registration wraps the bindings it is
handed in a meter and builds its port over them. 500 is half the documented D1
limit — the queue consumer spends nothing else, and a scheduled invocation
shares the rest with its other lanes — and a twentieth of the subrequest limit.
No lower provider limit is assumed.

**The steps.** Registration is a sequence of steps, each idempotent on its own
key, and a step only starts while its reserve and the audit reserve still fit.
Each reserve is what the step measured against the real CORE schema plus a
margin, and `services/processor/test/registration-budget.test.ts` fails when a
step outgrows its reserve:

| Step                                                               | Measured                              | Reserve              |
| ------------------------------------------------------------------ | ------------------------------------- | -------------------- |
| Preamble: terminal read, run row, conflict and refusal checks      | 8                                     | 16                   |
| The run, a unit, a range, the inventory declaration, a unit report | 4-6                                   | 16                   |
| An artifact: its R2 head, adoption and catalogue row               | 17, +1 per transform, +2 per relation | 32, +1 each, +2 each |
| An inventory chunk (at most 30 items, the contract's maximum)      | 6 + 3 per item (96 full)              | 16 + 4 per item      |
| Final: run report, seal (direct of ≤ 50, or staged), link          | 30 direct, 14 staged                  | 64                   |
| Audit: a `pending` row for a yield, or a stage row and the block   | 1-2                                   | 4, always kept back  |

So no invocation spends more than 500 operations on registration, and a
failure at the edge of the budget still records its audit. A Vpass card of
about twenty statement pages registers in one invocation; a 34-artifact card
takes two (a synthetic 34-artifact run of one unit measures 469 and 186
operations); the schema's largest structure converges
over as many as it needs. No step can be too large for every invocation: the
descriptor contract accepts at most 100 transformation steps and 100 relations
per artifact, and that artifact's reserve (332) still fits what a fresh
invocation has left after its preamble and the run. A manifest whose derived
descriptor the contract refuses — a transformation with more inputs than 100
relations, which the manifest schema allows — is blocked with the contract's
code (`invalid_relations`, say) instead of failing on every tick.

Within one registration call the fetch run is read once. `registerTerminal`
builds its port over an env made by `rememberingRunLookups`
(`packages/application/src/ingest/access.ts`), and every later operation on that
run answers its id, producer and source from the call's memory instead of
reading `fetch_runs` again: one statement fewer per port operation, two per
artifact. Those columns never change, because CORE refuses every update and
delete of `fetch_runs`. Nothing is remembered across calls, so the next
invocation reads the run again. The client and route checks are not remembered:
they still run before every port operation, so a revocation takes effect at the
next one. `services/processor/test/registration-round-trips.test.ts` pins the
statement count of a synthetic registration and registers the same captures with
and without the memory: every CORE table ends identical and every verdict is the
same, including a route or client revoked half-way through.

**The continuation.** A registration that reaches the budget yields `pending`:
the `registered` stage says `pending` and names the fetch run, and everything
written so far stays in CORE, unsealed and invisible to normal readers. The next
call reads what exists and does only what is missing. The `collection_scan` lane
continues up to five pending runs, oldest first, before it lists anything (one
whose terminal is not found, or that is answered from its row, spends none of
the five; see below), so a large run finishes over consecutive ticks instead of
waiting for the walk to come round to it. A registration that could not start
because the invocation's budget was already spent is `deferred`: nothing was
registered, the queue retries the message, the scan leaves its cursor, and an
`import` operation waits with `registration_deferred`. A message deferred on
every delivery reaches the DLQ after `max_retries` like any retried message, and
the scan walk registers its run anyway (G1-04).

**A pending run whose terminal is not found**
([ADR 0024, amendment of 2026-11-08](adr/0024-collection-scan-judged-terminals.md#amendment-2026-11-08-a-pending-run-whose-terminal-is-missing-spends-no-continuation)).
Evidence is append-only, so a terminal that was read once should still be at
its key; a wrongly keyed terminal, or a run registered from a listing whose
terminal write then failed, would break that. Its continuation answers
`missing`, which records nothing, so the run stays the oldest pending one.
Such a continuation spends none of the five: the lane reads up to 25 pending
runs (`DEFAULT_SCAN_CONTINUATION_READS`), oldest first, and stops once five
continuations found their terminal and were not answered from a row (below).
A missing terminal costs one R2 read of
the 500 operations and is tried again on every tick, so the run registers
from the progress CORE holds as soon as its terminal is found again (or when
the queue delivers its notification, or the walk lists it). Each tick's
`collection_scan` log line counts them in `continuedMissing` (a subset of
`continued` and `missing`), and the health route's `registration.pending`
and oldest pending age (§13) keep counting them. **Open limit:** when more
than 20 of the 25 oldest pending runs have no terminal, fewer than five
continuations find one on a tick and a pending run after those 25 is not
continued at all; the walk still continues it when it lists its terminal, as
before this amendment.

**A pending run whose terminal key now holds other bytes**
([ADR 0024, amendment of 2026-11-19](adr/0024-collection-scan-judged-terminals.md#amendment-2026-11-19-a-continuation-answered-from-its-row-spends-no-continuation)).
Its continuation reads a new digest, so it inserts a row for that digest,
which is blocked `terminal_digest_conflict`; the pending row stays pending and
the oldest, so the run is continued on every tick. The first verdict is new
work and spends one of the five. Every later tick answers it from the blocked
row (`alreadyJudged`), as the listing answers a judged terminal: three
operations (the terminal read, the conditional insert and the row read),
nothing written, and none of the five spent, so the runs after it are
continued in its place. The same holds for any continuation CORE answers from
its row (`already_registered`, for a run the queue registered between the
pending read and the continuation). Such runs share the 25 pending runs read
with the missing ones above. An answer from a row costs at most five
operations (§2: four for a corrupt terminal already recorded, five
for a retryable refusal within its interval), so the continuations answered
from rows cost at most 125 of the 500 per tick, as a listed page of 25 judged
terminals does; 25 digest conflicts measure 75 (50 D1 statements, 25 R2
reads). Every registration still starts only while its reserve fits the
budget, so the registrations of the five continuations that spend one and of
the listing stay within the 500. **Open limit:** the pending row of such a run
is never closed; it stays in `registration.pending` and is read on every tick.
A pending run whose continuation throws on every tick records nothing either,
and still spends one (the amendment of 2026-11-08 keeps it bounded by the
five, because a throw can come after any number of operations).

The final step is never split by a yield, but an invocation can still end inside
it. The next call then re-enters it: the run report is found under its report
key, the seal under its attempt id (`<runId>:<registration contract version>`),
and the link is made once, so each is recorded once. The same test file kills an
invocation after the run report and after the seal, for a direct and a staged
seal.

Objects are verified before anything is recorded for them. On the first call
that happens before the fetch run exists, for as many artifacts as the
invocation can go on to catalogue — every artifact of a run that fits one
invocation — so a missing or resized object still blocks with no fetch run at
all (G1-14). Beyond that window each object is verified in its own step just
before it is catalogued; a problem there blocks the run before its seal.

**Versioning.** Staging (#250) kept the registration contract version.
Staging changes how many calls a registration takes, not what a terminal means
in CORE: the descriptors, the inventory digest and the seal's attempt id are
byte-identical, so a bump would only register every run a second time as a new
revision. No signed continuation exists any more to be versioned: the
importer's `vpass-transfer-v2.` state travelled on the deleted Vpass import
Queue, whose backlog was verified empty before deletion, and its ingest
clients are deactivated. A body of that shape arriving on the terminal queue
is not an R2 notification; it is refused as `invalid` and acknowledged.

**Deploy consequence.** In-flight state of the previous release completes
under this one without an operator: a run it left `pending` is continued on
the next tick, reusing its fetch run, units, ranges, inventory declaration and
catalogued artifacts; a run above 50 artifacts it could never seal has no
`pending` row, so it is picked up when the scan walk next reaches it (or at
once by an `import` operation) and completes on its existing inventory. Both
cases are tested. Queue messages are R2 notifications before and after, so
none in flight changes meaning. The health route's `registration` counts
(§13) show how many terminals are still short of registration.

### 3.4 Artifact datasets (ADR 0022)

`terminal-v1` has no dataset field, and every parser except Mizuho's selects
its artifacts by dataset, so the derivation supplies one. `artifactRequest`
looks the artifact up in the closed table `ARTIFACT_DATASETS` (in
`descriptors.ts`), keyed by the terminal's `source`: a rule names an exact
artifact key or a whole-key pattern, the role and the media types the
collector declares, and the dataset. An artifact that matches no rule — or
matches a key with another role or media type — is registered with no
dataset, which no parser but Mizuho's reads. Nothing is guessed.

What the table maps (from each collector's persist path and each parser's
`accepts`; [ADR 0022](adr/0022-registration-artifact-datasets.md) has the
full list):

- Mobile Suica `sf-history.json` → `sf-history`; Money Forward's index, detail
  and monthly pages; MyJCB's J-POINT balance, discovery, past-months, detail,
  ledger and skip-payment schedule artifacts; GlobalPass activity pages; the SBI
  Securities, SBI Shinsei and SBI VC Trade datasets; SMBC's normalized balance
  and transactions; Sony Bank's balance, history pages, history CSVs and wallet
  pages; St George's account snapshot; V Point's balance, SMFG point and history
  pages; the V Point Pay notification event; PRESTIA Bank's sanitized
  `balance.html`; since `terminal-registration-v3`, the Vpass collector's
  statement pages (`months/<yyyymm>/<top|answer>-NNN.json`,
  `sanitized_provider_capture`) → `statement-page`.
- Not mapped: evidence no parser reads (manifests, summaries, raw pages beside
  their normalized form); Mizuho, whose parsers read artifacts without a
  dataset; MyJCB `credit-menu.html`, whose parser requires a media type
  parameter a terminal cannot carry.
- **Vpass, released by
  [ADR 0083](adr/0083-release-vpass-collector-statement-pages.md).** ADR 0022
  withheld the statement-page rule (`WITHHELD_ARTIFACT_DATASETS`, now empty)
  until the collector's card binding matched the importer's
  ([ADR 0023](adr/0023-vpass-collector-card-binding.md)). Only a successful card
  run's pages are parsed: `statement-page` has run-scope eligibility, and a card
  run whose card unit is `partial` (a month short of its stated total) is a
  `partial` run, so its pages get no parse job and are never a current snapshot.

`scripts/artifact-datasets.test.ts` checks the table against both sides:
every mapped or withheld dataset is accepted by a registered parser, every
dataset a parser requires from a shared-R2 source is mapped, withheld or named
unreachable, and the withheld list (empty since ADR 0083) is pinned.

**Contract version and carry-over.** The table is `terminal-registration-v3`;
`v1`'s derivation (St George's dataset only) and `v2`'s (the table without
Vpass) are kept beside it (`DATASETS_BY_VERSION`). The v2 → v3 bump works as
the v1 → v2 bump below: v3 changes a descriptor only for collector-vpass
statement pages, so those card runs register again as second fetch runs and
every other registered terminal is carried over
([ADR 0083](adr/0083-release-vpass-collector-statement-pages.md)). The v1 → v2
bump (ADR 0022): The version is part of the `collection_runs` key and
of the fetch run's `sourceRunKey`, so the scan gives every persisted terminal
a v2 row. Then, for a terminal v1 already registered:

- **its descriptors change** (an artifact gains a dataset — Mobile Suica, and
  V Point Pay email runs sealed with none): it registers again, a second fetch
  run in the same session over the same objects whose artifacts carry the
  dataset, and is parsed. Its v1 artifacts had no dataset, which no parser but
  Mizuho's reads (Mizuho is not in the table), so the capture is parsed once;
- **its descriptors do not change** (Mizuho, St George, Vpass, every source the
  table does not name): it is carried over — the v2 row is linked to the
  existing fetch run with a completed `registered` stage naming it, and the call
  answers `already_registered`. Registering it again would parse the capture
  twice, and its balances would show twice in the balance history. Unchanged
  means every artifact is catalogued in that run with the same sha256 and the
  descriptor digest v2 derives for it there, and nothing else is;
- **it was blocked, retryable or unfinished under v1**: it is attempted afresh
  under v2. A refusal about the terminal's own bytes blocks again;
- **its terminal was overwritten after v1 registered it** (a different
  digest): blocked `terminal_digest_conflict`, because the conflict check
  compares the rows of every version, not only v2's.

This amends the design point migration 0039's comment states (a new version
"registers the run again as a new revision instead of silently reusing the
old one"): a migration comment cannot change, so this section is where the
rule now lives. Only a terminal whose meaning changed registers again; one
whose meaning did not is reused explicitly, by a linked row and a stage.

A re-registered capture is parsed once, but its two fetch runs and their
artifacts are both recorded evidence, so the agent `coverage` intent's
per-source `collectionRunCount` and `artifactCount`, which count those rows,
count it twice. No financial read does.

`services/processor/test/registration-datasets.test.ts` shows each case on
synthetic terminals, and the health route's `unregistered` count is per
version, so v1 rows that will never be worked again do not stay in it.

MyJCB artifacts are mapped. The shared collector's manifest has no
`connectionId` or `filename` per entry, so the metadata extractor finds an
entry by the object it names: the artifact's digest and size, and its
content-addressed key
([ADR 0025](adr/0025-myjcb-shared-manifest-metadata.md)). It takes the
collector's `statementState` and `period` from that entry. The importer-era
lookup is unchanged. A MyJCB terminal written before
[ADR 0026](adr/0026-collector-unit-coverage.md) is still not parsed:
`myJcbRunPlan` then reported every unit's coverage as `partial`,
`unitReportRequest` maps that to the unit outcome `partial`, and
`observation_fetch_runs` counts such a run as `partial`. Neither the run scope
nor `unit-independent-v1` admits it, so the work item ends `not_eligible`.
Since ADR 0026 a successful connection's unit is `complete`, and the run
parses end to end (`services/processor/test/myjcb-shared-r2.test.ts` shows
both).

## 4. No byte is copied

The shared DATA bucket **is** the existing central bucket
(`kogane-raw-evidence`), and `packages/collection` stores objects at exactly
the key the ingest registration uses (`objects/<2 hex>/<sha256>`), with the
same digest, size and content type. Registration therefore _adopts_ the
objects: `adoptStoredObject`
(`packages/application/src/ingest/objects.ts`) heads the key, verifies size,
digest and metadata, and writes the `raw_objects` row. It has no write path at
all — an object that is absent, the wrong size or the wrong digest is refused
(G1-15). The collection contract's bucket interface has no copy operation, so
there is none to call.

`services/processor/test/collection.test.ts` asserts this by
comparing the bucket's put log before and after registration.

## 5. Stage records

`collection_runs` and `collection_run_stages` (migration
`0039_collection_runs.sql`) hold the per-run record, in the vocabulary of
`contracts/stages.json`: `persisted → registered → parsed → adopted →
projected`, each with a state of `pending | completed | retryable | blocked`.

- `collection_runs` is append-only by trigger. Its identity columns never
  change; `blocked_code`, the `fetch_runs` / `acquisition_sessions` links and
  `registered_at` are write-once. A registered run is never re-pointed.
- `collection_run_stages` is append-only in the strict sense: one row per
  attempt, never updated, so a failed attempt is never rewritten into a
  success and what was tried survives. The current state of a stage is its
  newest row.
- An unvalidated terminal has **no** `provider_outcome` and no
  `coverage_status`. Its corruption is not evidence about what the provider
  returned.
- `collection_scan_state` is operational: resetting it re-walks the prefix
  rather than losing anything. Its `pages_completed` and `cycles_completed`
  count finished pages and walks, not ticks (ADR 0024).

`completed` is refused for the four reasons that are never completion
(`queued`, `building`, `flag_off`, `no_processor`) by the shared stage
contract in `packages/collection/src/stages.ts`, before this table is reached.

## 6. Lanes

`runScheduled` in `src/worker.ts`, in order:

```text
observation_sweep → collection_scan → identity_sweep → instrument_auto_adoption
  → account_connection_review → balance_projection → reconciliation_sweep → card_debit_account_sweep → card_settlement_sweep
  → card_settlement_auto → own_transfer_auto → securities_trade_auto → purchase_recognition
  → reward_claims_sweep → reward_read_projection → price_promotion
  → report_job → operation_dispatch → decision_outbox
  → audit_overflow
```

`instrument_auto_adoption` has no flag. It adopts SBI Securities' bare domestic
code onto SBI's Japanese listing of the same code by rule `instrument-auto-v1`
([identity](identity.md#automatic-adoption-rule-instrument-auto-v1),
[ADR 0055 amendment 2026-11-08](adr/0055-instrument-candidates.md#amendment-2026-11-08-adopt-sbis-bare-domestic-code-onto-its-listing-by-rule)).
A gate over `instrument_identifiers` and the current mappings ends the tick
when no pair of the shape is on two instruments; otherwise the full candidate
read runs at most once an hour (its own tick row with `evaluated: true`
decides), refuses past 500,000 current identity observations, and at most 50
adoptions are written a tick. Each write re-checks, in its own batch, that the
anchor's mapping is still the one read and that no `listed_as` relation about
either identifier or either instrument was recorded since; otherwise it is
counted `refused` and writes nothing.

`account_connection_review` has no flag. It reviews each MoneyForward connection
against the newest direct capture of its provider by account number (SBI
Shinsei, SMBC with its AUD account, PRESTIA) and appends a revision to
`account_connection_reviews_v2` when the claim changes
([account connections](account-connections.md#processor-reviews-adr-0133),
[ADR 0133](adr/0133-processor-account-connection-reviews.md)). Its gate reads
the `accounts-index` artifact of the newest successful, sealed MoneyForward
run among the source's twenty newest runs (by `idx_fetch_runs_source`) and the
one-row `account_connection_review_state`; an unchanged key ends the tick, so
the evaluation runs once per complete MoneyForward run. An evaluation reads at
most 64 detail pages and 32 MiB of raw objects; past that it fails as
`ConnectionReviewBoundExceeded`, and a D1 or R2 failure fails it with its
class; either is retried at the next MoneyForward run. After the reviews, the
same evaluation applies rule `account-connection-auto-v1`: it accepts the
`connection_contains` candidates whose direct account nobody has decided
about and withdraws its own acceptances the reviews no longer pin, at most
100 guarded decisions an evaluation
([ADR 0133 amendment](adr/0133-processor-account-connection-reviews.md#amendment-2026-11-29-rule-account-connection-auto-v1-accepts-the-pinned-accounts)).

`audit_overflow` has no flag. It turns each `audit_overflow_counters` row of a
UTC day that has ended into one `overflow` audit record and deletes the row in
the same batch ([audit log](audit-log.md#daily-caps)); with no ended day it
writes nothing.

`price_promotion` has no flag. It promotes provider prices already stored as
observations to `price_observations` by the closed rule list of
`packages/domain/src/price-sources.ts`, each with its claim in
`price_observation_claims` (migration 0053): at most 500 claims a tick,
valuation claims before position claims, one cursor per claim kind in
`price_promotion_cursor`, every write `INSERT … WHERE NOT EXISTS` in one batch
with the cursor. The cursor never passes a row of a parse that is still
`pending`, so a parse being written while the lane runs is read on a later tick;
a parse left `pending` for good would hold that claim kind's cursor until the
run is closed, which shows as `scanned: 0` tick after tick. It runs right before
`report_job`, which values a holding only with a price claimed from the
holding's own parse run; its log line is counts only (§6.1,
[calculation-and-reports.md](calculation-and-reports.md#1-a-price-is-an-observation-with-a-basis),
[ADR 0020](adr/0020-price-promotion-by-rule.md)).

`card_settlement_sweep` shares `RECONCILIATION_ENABLED` with
`reconciliation_sweep` and used to run inside it, its counts nested in that
lane's log line as `cardSettlements`. It is its own lane now, with its own
`card_settlement_sweep` log line, `card_settlement_sweep_failed` event and tick
record ([card-settlements.md](card-settlements.md)), so a failure of either
sweep no longer hides the other's counts. It
[shares bank debit reads](card-settlements.md#sharing-bank-reads-for-repeated-due-dates)
for up to 32 due dates in the same statement page while the CORE revision
is stable. Each due date keeps its own ordered 1,000-row limit.

`card_debit_account_sweep` shares the same flag and runs right before
`card_settlement_sweep`, which reads what it writes. It reads the
「カード情報」 table of stored MyJCB credit detail pages whose
`myjcb-credit-statement-total` parse is published, at most 20 pages a tick,
into `card_debit_account_statement` (migration 0060, one row per card, raw
object and reader version, found by an anti-join on that key, so it keeps no
cursor). The settlement sweep then appends what that statement says about
each MyJCB candidate to `card_settlement_debit_account_evidence`, as evidence
only ([card-settlements.md](card-settlements.md#provider-stated-debit-accounts),
[ADR 0032](adr/0032-provider-stated-debit-accounts.md)).

`card_settlement_auto` shares the same flag and runs right after
`card_settlement_sweep`: rule `card-settlement-auto-v1` accepts what an
owner's debit-account setting covers and withdraws its own acceptances no
setting covers any more, only while the sweep's last pass ended clean, and
reads only what changed since its cursor (`card_settlement_auto_cursor`,
migration 0129;
[card-settlements.md](card-settlements.md#automatic-acceptance),
[ADR 0139](adr/0139-card-debit-account-settings.md#amendment-2026-12-12-rule-card-settlement-auto-v1-accepts-what-a-setting-covers)).

`own_transfer_auto` shares the same flag and runs next: rule
`own-transfer-auto-v1` adopts a transfer between two of the owner's SBI Shinsei
accounts whose rows name each other, reading only what changed since its cursor
(`own_transfer_auto_cursor`, migration 0168;
[economic events](economic-events.md#automatic-own-transfers),
[ADR 0154](adr/0154-own-transfer-auto-rule.md)).

`securities_trade_auto` shares the same flag and runs next: rule
`securities-trade-auto-v1` keeps one `trade` event per execution SBI Securities
lists and withdraws the event of a row another one replaced. It reads the
listings only when one is new, or an account, instrument or identity epoch was
added (`securities_trade_cursor`, migration 0185;
[economic events](economic-events.md#automatic-securities-trades),
[ADR 0157](adr/0157-trade-events.md#the-writer)).

`purchase_recognition` runs only while `PURCHASE_RECOGNITION_ENABLED` is `"1"`
or `"true"` (`"true"` in production since 2026-09-24); it turns adopted
Vpass/MyJCB usage rows into purchase and refund events with rule decisions,
then writes the pending-to-posted candidates of the groups it read and merges
only the pairs a provider itself linked, bounded per tick
([economic-events.md](economic-events.md#card-purchase-recognition)). A
reviewed merge or split is the change lifecycle's commit, not this lane's.

The current card usage page and the stale-key check both start the two card
snapshot rankings from the named parsers' published captures. The retirement
proof, scan cursor and recognition decisions are unchanged. See
[row budgets and remaining history costs](read-model.md#rows-read-by-the-latest-state-reads).

`observation_sweep` executes at most 12 incremental, 28 repair and 8 replay jobs
a tick, and `identity_sweep` takes up to 40 parse runs, the incremental and
repair budgets together, so a re-parse is identified on the tick that published
it unless the sweep's 200-observation cap or an older backlog defers it to the
next ticks; the repair budget sets how fast a parser version bump drains
([observation-lanes.md](observation-lanes.md#repair-budget-and-drain-rate)).

The scheduled `identity_sweep` and `reward_claims_sweep` each read their whole
candidate set in one statement, so they wait for a change like the card sweeps
(`services/processor/src/sweep-pass.ts`, migration 0110): a tick whose candidate
read found nothing marks the CORE revision it started at clean, and later ticks
read only their gate row in `processor_sweep_passes` until the revision or the
sweep's policy moves (the policy carries a digest of the candidate statement
and of the views the code reads). A tick that found candidates closes nothing,
so the next tick reads again. The private `POST /identity-sweep` route calls
the sweep directly and is not gated.

`collection_scan` sits after the parse sweep and before identity so a run found
this tick can reach identity and parsing on the same tick. `operation_dispatch`
sits before `decision_outbox`, which stays after every lane that changes what a
projection reads; only `audit_overflow`, which touches the audit tables alone,
runs after it. Each lane is isolated: a failure is logged as its own event and
stops nothing else. Both new lanes are always wired, like `balance_projection`:
while their flags are off each logs one line per tick —
`{"event":"collection_scan","enabled":false,"status":"skipped",…}`,
`{"event":"operation_dispatch","enabled":false,"status":"skipped",…}` — and
touches neither R2 nor any table it owns, so an operator can see from the log
that the lane exists and is off ([observation-lanes.md](observation-lanes.md));
the one row `operation_dispatch` writes then is its `skipped-by-flag` tick
(§6.1).

Every wired scheduled stage also contributes one bounded aggregate to the
invocation's `invocation_budget.lanes` log map: attempted/failed D1 and R2
operations, elapsed milliseconds, and available D1 rows read/written,
SQL duration and provider retries with explicit coverage. Stage-reported
failure/retry/deferred counts are copied only from a fixed numeric field list.
Tick audit writes sit outside the lane scope and remain in invocation totals.
No new tick fields, migration, cost query or per-query write is added.
Unknown `first`/`raw` metadata stays unknown; interpretation and limits are
in [operations.md §1.1](operations.md#11-invocation-budget-probe-issue-87)
and [ADR 0036](adr/0036-lane-cost-observability.md).

### 6.0 Daily read budget (ADR 0129)

Every metered invocation, scheduled tick or queue batch, adds the D1 rows it
read (the `invocation_budget` line's `d1RowsRead.reported`) to its starting
hour's row in `processor_read_budget_hours` (migration 0107), in one batch that
also drops rows older than 48 hours (`src/read-budget.ts`). Before its lanes,
the scheduled tick sums the current hour and the 23 before it, then counts
itself in its hour (`claimScheduledTick`); a queue batch is counted with its
rows. Above
`D1_ROWS_READ_DAILY_BUDGET` (300 million rows, about a third of the 25 billion
the plan includes per month):

- the first scheduled tick that counts itself in each hour runs every lane
  and logs one
  `{"event":"d1_read_budget_exceeded","rowsRead24h":…,"budget":…}` line at error
  level, which Workers Issues reports;
- the later ticks of that hour skip the lanes that recompute from stored state
  (`identity_sweep`, `instrument_auto_adoption`, `account_connection_review`,
  `balance_projection`, `reconciliation_sweep`, `card_debit_account_sweep`,
  `card_settlement_sweep`, `card_settlement_auto`, `own_transfer_auto`,
  `securities_trade_auto`, `purchase_recognition`, `reward_claims_sweep`,
  `reward_read_projection`, `price_promotion`, `report_job`, `decision_outbox`),
  each with a `{"event":<lane>,"skipped":"read_budget"}` line and no tick
  record. Collection, parsing, operation dispatch and the audit overflow keep
  their cadence;
- the identity sweep is the exception while it drains a backlog: when its
  latest tick record is from the last 15 minutes, ran, made progress (sealed a
  run or identified an observation) and took a full page
  (`IDENTITY_RUNS_PER_TICK` parse runs, or `IDENTITY_SWEEP_OBSERVATIONS`), it
  runs on every tick (`identityBacklogDraining`). Each identity run moves the
  CORE revision, and the card sweeps read their whole input again on the next
  hourly tick after any move; at one page an hour, the 4,262 parse runs left
  unidentified after the parse backlog of 2026-11-24 would have taken about
  six days, each hour rereading about 2M card rows. A short page, a failed
  sweep, a page without progress (runs selected again but never sealed at
  their required policy) and a lost record (within about two ticks the latest
  is too old) each end the exemption, so a sweep that keeps failing goes back
  to once an hour.

The sum is what D1 reports: a statement read with `first()` returns no
metadata and is not counted (`d1RowsRead.missing`). A failed budget read
throttles nothing. A tick is counted before its lanes, not when it ends: on
2026-11-25 the identity sweep left D1 answering every later statement of the
tick as overloaded, the end-of-tick record failed, and every tick of the hour
ran as its first (about 9.5M rows each). The tick counts itself even when the
budget read failed. A count that fails logs
`{"event":"read_budget_claim_failed","over":…}` at error level, which Workers
Issues reports; over the budget the tick then runs as throttled, and under it
(or when the budget could not be read) it runs every lane. A count that was
stored but whose answer was lost therefore leaves the hour with no derived
run. The count answers how many ticks the hour has, so of two ticks that
overlap at the start of an hour only the first counted runs the derived lanes.
A failed rows-read record at the end loses that invocation's rows and logs
`read_budget_record_failed`. While throttled, an accepted
decision's projection rebuild (`decision_outbox`) waits up to an hour, and the
throttled lanes leave gaps of up to an hour in `processor_lane_ticks`.

### 6.0.1 Snapshot memo (ADR 0129)

The balance capture (`captureFixedInput`), the reward capture
(`captureRewardInput`) and the report job's position cut take the current
snapshot set from the memo, not from the shipped selection
(`src/snapshot-memo-step.ts`, [read model](read-model.md#snapshot-memo)).
`withSnapshotSelection` first runs `ensureSnapshotMemo`: one read of a few rows
when this build's memo exists for the current snapshot-input revision, and
otherwise one batch that replaces it (about 1,000 rows read on the harness's
stores, once per revision). A memo-backed statement that finds the revision
moved since fails instead of reading an empty set; the lane stores the memo
again and repeats the read, and after two attempts reads the shipped selection
inline. The lanes' revision checks and outcomes are unchanged.

The reward capture finds its claims by slot and, for V Point, by the memo's
chosen run, so its rows read do not grow with claim history. The exceptions are
J-POINT's claims and a slot whose newest claims were all superseded
([ADR 0129, amendment 2026-12-23](adr/0129-d1-rows-read-latest-state.md#amendment-2026-12-23-reward-claims-by-slot)).

### 6.1 Tick records

Most lanes keep no state of their own, so until migration 0049 the only trace
of a tick was its log line, and "did `purchase_recognition` run?" could only be
answered from Workers Logs. `runScheduled` now also writes one row per tick of
each such lane to `processor_lane_ticks` (`src/lane-ticks.ts`,
`packages/storage-d1/src/core/lane-ticks.ts`):

| Lane                        | Counts recorded                                                                                                                                                                                                                     |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `identity_sweep`            | `processedRuns`, `identifiedRuns`, `identifiedObservations`                                                                                                                                                                         |
| `instrument_auto_adoption`  | `pairs`, `evaluated`, `eligible`, `adopted`, `conflicts`, `refused`                                                                                                                                                                 |
| `account_connection_review` | `evaluated`, `connections`, `confirmed`, `unresolved`, `unrecognized`, `written`, `kept`, `accepted`, `withdrawn`, `refused`                                                                                                        |
| `reconciliation_sweep`      | `slices`, `scanned`, `groups`, `groupsSkipped`, `groupsDeferred`, `proposed`, `known`, `written`, `failed`, `autoAccepted`                                                                                                          |
| `card_debit_account_sweep`  | `scanned`, `read`, `refused`, `written`                                                                                                                                                                                             |
| `card_settlement_sweep`     | `scanned`, `proposed`, `written`, `debitAccountEvidence`, `unmatched` (statements with no candidate, per closed code; [card-settlements.md](card-settlements.md#unmatched-statements))                                              |
| `card_settlement_auto`      | `assessed`, `wouldAccept`, `accepted`, `withdrawn`, `refused`, `truncated` ([card-settlements.md](card-settlements.md#automatic-acceptance))                                                                                        |
| `own_transfer_auto`         | `read` (unclaimed transfer rows), `pairs`, `adopted`, `refused`, `skipped` by reason ([economic-events.md](economic-events.md#automatic-own-transfers))                                                              |
| `securities_trade_auto` | `listed` (rows of the listings that decide their date), `recognized`, `revised`, `withdrawn`, `unlisted` (events kept although their row is gone), `refused`, `skipped` by reason ([economic-events.md](economic-events.md#automatic-securities-trades)) |
| `purchase_recognition`      | the whole log line: `scanned`, `recognized`, `revised`, `reanchored`, `retired`, `skipped` (per closed exclusion code), `conflicts`, `failed`, `deferred`, `proposed`, `merged`, `groupsSkipped`                                    |
| `reward_claims_sweep`       | `scanned`, `promoted` (claims written), `known`, `skipped`, `quantity_incomplete` ([rewards.md](rewards.md#7-promotion-job); not the cursor or the release name)                                                                    |
| `price_promotion`           | `scanned`, `promoted`, `basis_unverified`, `unsupported_currency`, `tier_unmatched`, `stage_unstated`, `stage_pending`, `written` (ADR 0020, ADR 0031); its scan position is `price_promotion_cursor`, which the tick does not copy |
| `operation_dispatch`        | `claimed`, `dispatched`, `retried`, `failed` (including imports whose registration threw, §7), `awaiting`, `started`, `declined`, `tracked`, `published`, `unpublished`, `abandoned`                                                |
| `decision_outbox`           | `claimed`, `processed`, `failed`, `waiting`, `blocked`, `published` (not the open-ended `outcomes` map)                                                                                                                             |
| `audit_overflow`            | `counters`, `written`                                                                                                                                                                                                               |

Not recorded, because they already keep their own record: `observation_sweep`
(`observation_lane_state`), `collection_scan` (`collection_scan_state`),
`balance_projection` and `reward_read_projection` (their build records and
READ pointers), and `report_job` (its runs and report events).

Each row carries the lane, `started_at_ms` and `finished_at_ms`, an `outcome`,
an `error_code` and `counts_json`:

- `ran` — the stage returned; `counts_json` holds the fields above, by name.
- `skipped-by-flag` — the lane's flag is off, so the stage was not called
  (or, for the always-wired `operation_dispatch`, it reported
  `enabled: false`); the log still gets no line, and `counts_json` is `{}`.
- `failed` — the stage threw; `error_code` is the same closed code the
  `<lane>_failed` log line carries, and `counts_json` is `{}`. The code is one
  of the pipeline's own codes (`raw_object_missing`, `parse_contract_invalid`,
  …), one of the two Processor lane errors whose class is their documented
  code (`RewardClaimWriteRefused`, [rewards.md](rewards.md#7-promotion-job);
  `IdentityObservationBoundExceeded`,
  [ADR 0055](adr/0055-instrument-candidates.md)), matched by identity rather
  than by name, or else the error's built-in class as `safeFailureCode`
  classifies it (§7: `TypeError`, `RangeError`, …, `Error` for any other
  Error, a custom class included) and `unknown` for a throw that is not an
  Error or cannot be inspected. A class name or message the thrower chose is
  never copied. The `collection_notification_failed` line of the queue
  consumer carries a code from the same set.

A lane whose stage is not wired at all records nothing. Only counts, flags and
the closed code maps above (`purchase_recognition`'s exclusion codes,
`card_settlement_sweep`'s unmatched codes) are copied, by field name; the 0049
trigger refuses any text value, so no amount, key, account label or provider
wording can be stored. A tick killed mid-lane (a Worker limit) leaves no row for
that lane, and the gap is the signal.

The table is bounded: each insert deletes that lane's rows beyond the latest 288
(one day of the five-minute alarm) in the same batch. Rows are never updated. It
is `operational-mutable` in the CORE ledger and outside the source-revision
ledger, so recording a tick never makes a projection stale. A row that cannot be
written is logged as `{"event":"lane_tick_record_failed","lane":…,"code":…}`,
the code being the error's built-in class or `unknown` (`safeFailureCode`, §7),
and changes nothing the lane did. `GET /status`
(`mise run //services/processor:ops status`) and `GET /internal/health` (§13)
report the latest tick of each lane as `laneTicks`; reading them is in
[operations.md](operations.md#lane-tick-records).

### 6.2 Lane audit records

Eight lanes write rule decisions, economic commits or proposals:
`instrument_auto_adoption`, `account_connection_review`, `reconciliation_sweep`,
`card_settlement_sweep`, `card_settlement_auto`, `own_transfer_auto`,
`securities_trade_auto` and `purchase_recognition`. Each tick of one of them
that wrote any also appends one `lane` record to the common audit log
(`src/lane-audit.ts`,
[audit log](audit-log.md#the-processors-own-records-alarm-and-lane),
[ADR 0064](adr/0064-common-audit-log.md#amendment-the-alarm-and-lane-writers-slice-s7-2026-11-06)):
principal `lane:<lane>` (hyphens for underscores), operation `lane.tick`,
`applied`, or `failed` when the stage threw after writing. Before such a lane
runs, `runScheduled` reads one high-water mark of the tables it may write;
after it, the lane's own rows above the mark, by its decision actor, commit
principal or proposal method, each read a range on the table's key without
table statistics ([audit log: cost](audit-log.md#cost)). The record's
references are inclusive ranges of those rows (`decision-revisions:<a>-<b>`,
`commit-seq:<epoch>:<a>-<b>`, `proposals:<kind>:<a>-<b>`) and its diff the
number of the lane's own rows in each; it copies none of the tick row's
counts. An idle tick, a lane whose flag is off and every other lane write no
record. The mark and the record are read and written outside the lane's
metered scope, and a failure to read or write them is logged as
`{"event":"lane_audit_record_failed","lane":…,"code":…}` and changes nothing
the lane did. The code is the audit builder's own `audit_record_invalid` or
`audit_diff_invalid`, else the error's built-in class or `unknown`
(`safeFailureCode`, §7); any other `code` an error carries is not copied.

## 7. Operations dispatch

The App accepts an operations-API request, stores it and answers 202;
notifying the executor is a separate step that may be lost, so the request
stays `dispatch_pending` until someone takes it (02 §5,
[ops-api.md](ops-api.md)). `operation_dispatch` is that someone. An import's
run id is checked at acceptance against the bucket key's run grammar, so the
App stores no import whose terminal key cannot be formed
([ops-api.md](ops-api.md#routes)).

| Kind                                       | What the Processor does                                                                                               | What it completes                                                                         |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `import`                                   | `registerTerminal` in process                                                                                         | `registered`, and only with the CORE evidence                                             |
| `replay`                                   | starts the `planned` replay plan the acceptance created                                                               | nothing                                                                                   |
| `projection`                               | records the handover; the projection lane rebuilds                                                                    | nothing                                                                                   |
| `collection`, unattended `session-refresh` | calls the connection's collector once over its `SCHEDULE_<WORKSPACE>` binding (`runOperation`), after the gates below | `persisted` from the collector's answer; `registered`, `parsed`, `adopted` from CORE rows |

**Enqueuing is never completing.** A queued replay, a projection that will run
next tick and a collector that was called all leave the operation short of
`completed` (`contracts/stages.json` `neverCompleteOn`).

The collector branch ([ADR 0048](adr/0048-operation-collector-dispatch.md),
[ops-api.md](ops-api.md#collector-execution-adr-0048)) resolves the one
connection (alarm job) that serves the request's CORE source and action, and
before any call declines a request no connection serves (`unsupported`) or one
older than 24 hours (`expired`), and waits — contacting nobody — while a
maintenance window is open, the source's execution lease is held (read only;
never taken, released or replaced here) or this invocation already started one
collector. The start is one guarded batch (one per operation); the collector's
answer is recorded as `collected`/`refreshed`, `failed` or `uncertain` and never
retried. Each tick then marks starts older than an hour `uncertain` and reads
the trail of up to five collected executions until they are `published` or
`unpublished` with a closed reason; the `published` batch also stores the CORE
revision the `projected` stage needs. The collector call is awaited inside the
tick, as the alarm awaits its own.

A failed dispatch never deletes the request. How each kind ends:

| Kind                                       | Closed ends                                                                                                                    | Looked at again                                                                                                                                                                                            |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `import`                                   | `dispatched` once CORE holds the registration; `blocked` with `operation_payload_invalid` or the registration's own block code | every 5 min, **with no expiry**: `terminal_not_found`, a `pending` (staged) registration, a `retryable` refusal, `registration_deferred` (budget spent), or `registration_failed` (the registration threw) |
| `replay`                                   | `dispatched` (`plan:<id>`) on the first look, or `blocked` with `replay_plan_missing` or `replay_release_not_deployed`         | never                                                                                                                                                                                                      |
| `projection`                               | `dispatched` on the first look                                                                                                 | never                                                                                                                                                                                                      |
| `collection`, unattended `session-refresh` | the closed execution states of [ADR 0048](adr/0048-operation-collector-dispatch.md), including `expired` 24 h after acceptance | per the gates above, never past the expiry                                                                                                                                                                 |

An import whose terminal is not in the bucket is retried, not failed: the
collector may still be running, and a terminal that lands late registers at the
next look. That is also an open limit: **nothing expires an import**. One whose
terminal never appears, or whose registration stays `retryable`, stays
`accepted` / `dispatch_pending` with its `failure_code` and is looked at every
five minutes for as long as the lane runs; each look adds one to
`dispatch_attempts` (about 288 a day), spends one of the tick's five dispatches
when it is due and a few operations of the invocation's shared registration
budget; a `terminal_not_found` look updates only the request row, and a repeated
`retryable` refusal appends at most one CORE stage row a day (ADR 0024). There
is no cancel route, and a request under a new idempotency key is a separate
operation that does not close the old one. The ADR 0048 expiry applies to
collector starts only; an import expiry would be a new decision.
`services/processor/test/operation-dispatch.test.ts` ("an import has no expiry")
pins this.

An import whose stored payload names no source or run, or a source or run id the
bucket key grammar refuses (the App refuses such a run id at acceptance, so this
catches a payload stored before it did), fails at once with
`operation_payload_invalid` and writes no stage row; it is not looked at again.

An import whose registration **throws** — R2 or CORE unavailable, or a refusal
CORE made that the derivation did not foresee — is treated as the collection
scan treats one (§2): it is not a verdict about the terminal, so no stage row is
written for it. It is counted in the tick's `failed` and logged as
`{"event":"operation_dispatch_registration_failed","code":…}` with the error's
class only, never its message. Collection and dispatch diagnostic callbacks
share `safeFailureCode`, which uses built-in type checks and never reads the
exception's writable name, constructor or message. Its finite labels are
`AggregateError`, `EvalError`, `RangeError`, `ReferenceError`, `SyntaxError`,
`TypeError`, `URIError` and `Error`; a custom Error is generic `Error`, and
unclassifiable or non-error throws become `unknown`. The request stays
`dispatch_pending` and `accepted`: its `dispatch_attempts` goes up by one, its
`failure_code` is `registration_failed` and its `available_at_ms` moves five
minutes ahead. The queue is ordered by `available_at_ms`, so the request moves
behind every request already due; the requests after it in the same tick are
still dispatched, the collector executions are still tracked, and the lane tick
is `ran`. It is registered on a later look once the cause is gone; the
`registration_failed` code stays on the request after that, as every retry code
does, because a dispatch that names no code keeps the last one. **Open limit:**
there is no cap. A throw that never goes away (a refusal no code classifies) is
retried every five minutes for as long as the lane runs, one more
`dispatch_attempts` and one more `failed` each time, and nothing closes the
request. If recording the attempt also fails (CORE itself unavailable), that
error fails the lane tick as any other D1 error in the lane does.

## 8. Retired legacy import

The importer and ingest Workers, old Queues and per-source buckets have been
removed. The Processor registers shared terminals directly through the
application layer. Original evidence and repair outcomes are preserved in
[the retirement record](legacy-retirement.md); there is no legacy adapter tree
or old-bucket binding in the Processor.

## 9. Flags

| Flag                       | Default   | What it gates                                         |
| -------------------------- | --------- | ----------------------------------------------------- |
| `SHARED_R2_INGEST_ENABLED` | `"false"` | the Queue consumer **and** the `collection_scan` lane |
| `OPS_DISPATCH_ENABLED`     | `"false"` | the `operation_dispatch` lane                         |

Only `"1"` and `"true"` enable. An absent, empty or misspelled value leaves
the Processor doing what it does today. A flag that is off is not a completed
scan: nothing is recorded and the scan cursor does not move.

Supporting vars: `COLLECTION_DATA_BUCKET` (`kogane-raw-evidence`),
`COLLECTION_ACCOUNT_ID` — a notification for another bucket or account is
refused — and `COLLECTION_INGEST_CLIENT` (`processor-shared-r2`), the ingest
client the Processor registers as.

## 10. Resources to create before the flag is turned on

`services/processor/wrangler.jsonc` declares the Queue consumer and its DLQ
(its comment records them provisioned on 2026-09-12 with the notification
rule), and `infra/resources.md` lists the queue as declared. What a fresh
account needs:

1. `kogane-collection-terminals` and `kogane-collection-terminals-dlq`;

2. an R2 event-notification rule on `kogane-raw-evidence` for object creation,
   prefix `runs/`, suffix `/terminal.json`, delivering to
   `kogane-collection-terminals`;

3. CORE rows for the ingest client `processor-shared-r2`, the shared-R2
   producers `collector-<collector id>` and one route per source. They are
   declared in `config/ingest-clients.json` and rendered by
   `mise run bootstrap:ingest-clients` to `infra/bootstrap/ingest-clients.sql`
   (committed; a test fails when it is stale). The file is idempotent —
   insert-if-absent for every row, `active` converged — and every release
   applies it right after the CORE migrations
   ([CI and CD](ci-cd.md#what-the-release-job-does-in-order)), so merging a
   change to the declaration is all it takes. It is not a migration: it creates
   no schema. No token is generated — the client registers in process through
   `directRegistrationPort` and cannot authenticate to the retired HTTP ingest
   Worker. To retire a route, set its `active` to `false`, re-render, name the
   exception in `scripts/config-bootstrap.test.ts`, which expects every
   collector's route to be active, and release; the Processor then answers
   `retryable` with `inactive_ingest_route` for that source. A flag changed
   directly in D1 lasts only until the next release.

Until (1) exists, the consumer has nothing to consume; until (3) exists,
registration answers `retryable` with `inactive_ingest_client` and records it
as a stage rather than blocking the run.

## 11. Deploy order and rollback

GitHub Actions applies CORE then READ migrations. ADR 0039 deploys named
collector RPC entrypoints before the Processor and App, replacing the former
order of consumers before collectors. `services/processor/wrangler.jsonc`
declares the collection Queue consumer and its DLQ; no config file declares the
R2 notification rule (only a comment in that file records it; §10 lists it), and
`config/ingest-clients.json` declares 16 registration routes. Deploying a Worker
does not invoke a collector.

Turning a lane flag off pauses its work; terminals and recorded progress remain.
Projections use READ only. Select only code compatible with the current schema
and retained resources for rollback. See [rollout.md](rollout.md) and
[legacy-retirement.md](legacy-retirement.md).

## 12. Verified locally / not verified

Verified with synthetic data only
(`services/processor/test/collection.test.ts`,
`registration-budget.test.ts`, `invocation-probe.test.ts`,
`operation-dispatch.test.ts`, `lanes.test.ts`;
`packages/storage-d1/test/migrations.test.ts`;
`scripts/config-bootstrap.test.ts`, `scripts/service-binding-chain.test.ts`):
the acceptance rows of §3 and §4, the budget-bounded resume and every
invocation's operation count at, below and above the one-invocation edge,
the failure audits at the budget edge, the previous release's unfinished
runs, failed and mapped-source terminals, per-unit runs sharing one
acquisition session, the lane order with flags off and on, the metered
bindings against Miniflare and (in `services/collector-st-george`'s
worker test) real workerd D1 and R2, the append-only triggers, the
bootstrap SQL applied twice to a fresh CORE, an import dispatch whose
registration throws (R2 failing on its first read: the lane completes, the
request behind it is dispatched in the same tick, and the one that threw is
registered on a later look), and `wrangler deploy --dry-run`.

Production deployment, resource identity and migration verification are recorded
in [legacy-retirement.md](legacy-retirement.md). These checks do not establish
every source's next scheduled run or the cost of every future scan.

## 13. Internal health and the release postcheck

This Worker is published on **no hostname at all**: `workers_dev: false`, no
routes, no custom domain. That is deliberate (every route it has is an internal
service-binding route), and it meant CD could not check it — a broken Processor
uploaded and the release reported success, because the postcheck only read the
ingest Worker's public `/health` (plan 11 §6).

`GET /internal/health` closes that (`src/internal-health.ts`). It is reachable
the same way everything else here is: the App authenticates the caller through
Cloudflare Access and asks over the `PIPELINE` service binding
([ops-api.md](ops-api.md#get-apiopsv1health--the-release-postchecks-route)).
A caller that did not arrive that way is **refused, not answered**: the route
requires the `x-kogane-internal-caller` header the calling Worker sets and
refuses any request carrying `CF-Connecting-IP`, which Cloudflare's edge
attaches to every request that entered from the internet.

What the answer carries — counts, identifiers, file names, flags and ages, and
never a value:

| Field              | What it is                                                                                                                                               |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ok`               | true with HTTP 200; false with HTTP 503                                                                                                                  |
| `releaseSha`       | the commit the deploy stamped into `RELEASE_SHA`, or `""` outside a release                                                                              |
| `core`, `read`     | `SELECT 1` and the applied migration file names of each database                                                                                         |
| `data`, `evidence` | one R2 `head` of the fixed key `health/release-marker` through each binding                                                                              |
| `bindings`         | which of `DB`, `READ`, `EVIDENCE`, `DATA` this deployment actually has                                                                                   |
| `flags`            | the declared value of every lane flag of §9                                                                                                              |
| `lanes`            | `observation_lane_state`: how long ago each lane last swept                                                                                              |
| `laneTicks`        | the latest `processor_lane_ticks` row of each lane (§6.1): outcome, code, age, counts                                                                    |
| `collectionScan`   | the bounded scan's cursor: how stale it is, whether it is mid-cycle, pages and cycles                                                                    |
| `registration`     | the operation budget and the documented limits (§3.3); terminals still unregistered, how many of them are staged (`pending`), and the oldest pending age |
| `readPointer`      | the READ active pointer: present or not, and how long ago it was switched                                                                                |

The queue _consumer_ cannot be introspected from inside the isolate — it is a
property of the configuration, not of the runtime — so what is asserted is the
binding set instead; a deploy that lost a binding is a broken deploy. Nothing
in this route writes, runs a lane, moves a cursor or contacts a provider.
`laneTicks` is diagnosis, not health: a lane whose latest tick `failed` does
not turn the answer into a 503, and before migration 0049 the list is empty.

## 14. Seams for later work items

- **U09** (collectors to shared R2): the producer ids in
  `config/ingest-clients.json` must be what each collector writes as `producer`;
  new collector ids go into `COLLECTOR_SOURCE_IDS` with a route, and a new alarm
  job also needs its `OPERATION_CONNECTIONS` entry
  (`packages/collection/test/operation-rpc.test.ts` compares the two) and its
  collector's `runOperation` (`tests/collector-operation-rpc.test.ts`), ADR
  0048.
- **U11** (READ projection): the `projected` stage of `collection_runs` is
  unwritten. For an operation, the collector tracker stores `projected` as
  `pending` with the CORE revision READ has to reach when it records an
  execution `published`, and the operation record derives its completion from
  the READ pointer when it is read
  ([ops-api.md](ops-api.md#projected-read)); nothing writes it `completed`.
- **U15** completed the legacy resource and source retirement; historical
  originals remain recoverable through the central archive mapping.

Scheduling is managed by [alarm schedules](schedules.md), with the private
`ScheduledPipeline` loopback preserving the existing tick implementation.

## 15. Login notice owner (ADR 0140)

The Worker also exports `FumiLoginNotice`, Fumi's exclusive owner
`kogane-login-notice` for provider login notices
([ADR 0140](adr/0140-login-notice-correlation.md)). Only Fumi's service binding
reaches it; no HTTP route delegates to it. `manifest()` returns the manifest
built in `src/login-notice.ts`, `offer()` decides one notice and `receipt()`
reads the stored answer. An offer reads `login_notice_offers` by operation ID.
It looks up a collector login in one indexed range by source and time. For an
authenticated SBI Securities report explicitly naming MoneyForward, it instead
inserts one already claimed `moneyforward-reported` row per provider minute by
primary key.

An EPOS Net login notice first looks for a recorded `epos-net` attempt in the
stated minute through receipt. Without one, `src/moneyforward-plan.ts` reads the
newest list of MoneyForward's links stored before that time (`link-list.json`,
one R2 read of about 16 KB), and an update that the list had planned for the
stated minute or the two before it explains the notice
([ADR 0140](adr/0140-login-notice-correlation.md#amendment-2026-12-26--moneyforwards-planned-update-explains-an-epos-notice)).
It inserts one already claimed `moneyforward-planned` row per planned update. No
external service runs during an offer. The channel on the claimed row tells this
case from an explicit service report. Neither case requires a direct collector
to be running.

Manifest `1.3.0` adds the notices of WESTER, リクルートID (the notice names the
service, which tells `recruit-point` from `ponta`) and ドコモSMTBネット銀行
([ADR 0140](adr/0140-login-notice-correlation.md#amendment-2026-12-26--wester-リクルートid-and-ドコモsmtbネット銀行)).

A decision writes one row (a decline) or one batch (the claim and
its receipt). It writes one `login-notice-offer` log line with the provider, the
result and a closed reason code (`unknown_notice`, `domain_unverified`,
`body_unsupported`, `no_recorded_login`, `claimed_elsewhere`,
`report_outside_window`, `attempt_expired`, `store_unavailable`,
`manifest_mismatch`), never the mail text.

An offer may leave out `requestSha256`, `manifestSha256` and `attempt`, which
Fumi is dropping
([ADR 0111](adr/0111-fumi-vpoint-owner-offers.md#amendment-2027-01-02-accept-offers-without-digests-an-attempt-or-a-manifest-pin)).
Each one that is sent is checked, so `attempt_expired` and `manifest_mismatch`
for a digest arise only then. Without a request digest, a stored operation is
answered by its ID alone. The receiver below takes the same form, and checks no
attempt.

## 16. Card-use notice receiver (ADR 0159)

The Worker also exports `FumiCardUseNotice`, to which Fumi hands a copy of each
card-use notice of SMBC Card and JCB
([ADR 0159](adr/0159-card-use-notice-mails.md)). Only Fumi's service binding
reaches it. `src/card-use-notice.ts` builds the manifest, `offer()` writes one
[`card-use-notice` run](collection.md#card-use-notice-fumicardusenotice-of-servicesprocessor)
to the shared bucket, and `receipt()` answers from that run's terminal:
`handled` when it is stored, `not_found` when it is not, `rejected` when the
request names a digest and the operation was stored with another one. Section 2
registers the run like any other.

A storage failure is `retryable_error`, because every write can be repeated.
Each valid offer writes one `card-use-notice-offer` log line with the issuer,
the result and a closed reason code (`unknown_notice`, `domain_unverified`,
`operation_conflict`, `store_unavailable`, `manifest_mismatch`), never the mail
text. `operation_conflict` is `rejected` when the offer names a request digest,
and `handled` when it does not: its ID then says that it is the stored one.

An offer that is not a valid `fumi-offer-v1` request throws.

Fumi has handed over mail since 2026-12-25. The purchases page shows the rows
([uses only a mail reports](economic-events.md#uses-only-a-mail-reports)).
