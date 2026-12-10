# ADR 0067: Current economic-row evidence readiness before event writers

- Status: accepted (merged 2026-10-10 in #653)
- Date: 2026-10-10
- Issues: #549, #550, #556
- Scope: S0 current query and the S0b grant-checked diagnostic transport;
  no adoption, policy or writer activation

## Context

The economic-events/cost plan starts with evidence admission, not another lot
engine. A published transaction is not necessarily reusable, mapped, owned by
the operator, provider-identifiable or free of another live holder. Existing
own-transfer planners do not yet revalidate that complete chain. Securities
execution fingerprints do not become provider-issued identities when a person
confirms them. No principal-to-beneficial-owner-party contract is established.

## Options considered

1. Enable the own-transfer or securities writer first. Rejected: it would
   precede the missing evidence and ownership contracts.
2. Read each dependency separately and compare the source revision. Rejected:
   that revision does not cover every economic claim/revision change.
3. An internal bounded current diagnostic, with one coherent SQL statement and
   no writes. Chosen. Shared identity/ownership/alias semantics are reused.

## Decision

`queryEconomicRowReadiness` accepts exact keys `schema`, `family`, `rows`,
`knowledge`: schema `economic-row-readiness-v1`, family `bank-movement` or
`securities-execution`, current knowledge only, 1–64 distinct observation IDs
each with a positive safe-integer parse ID. Duplicate observations, even with
different parse IDs, are refused. No caller-supplied account, policy, origin,
owner, instrument, wrapper, FX or old context is accepted.

One SQL statement loads requested transaction/parse pairs, publication,
visibility, eligible sealed identity, current mappings, ownership, the
5-tuple consumption key and registry-derived alias, live key/alias holders,
and metadata. Missing rows remain explicit. Mapping count must be one and
status `identified`; ambiguous, aggregate, provider-local or unresolved
mapping is not a resolved ownership assertion. The existing keyed
`cardSettlementOwnershipCtes("transaction")` defines relation semantics.
Mapping explanation IDs and revision-key source-account IDs are kept distinct
inside the digest, never reinterpreted as command guards.

### Restrictions and data boundary

This query defines the following CORE0034 evidence-ref convention, in addition
to CORE's existing financial visibility views:

| Evidence    | Exact restriction ref          |
| ----------- | ------------------------------ |
| Transaction | `transaction:<observation-id>` |
| Parse       | `parse_run:<parse-run-id>`     |
| Artifact    | `artifact:<fetch-artifact-id>` |
| Capture     | `fetch_run:<fetch-run-id>`     |
| Raw object  | `raw:<sha256>`                 |

Any recorded `no-reuse`, `deleted` or `key-destroyed` restriction at any of
these refs blocks the row. `since` is recorded metadata, not permission to
reuse until a future clock. Restricted rows enter no payload-bearing safe CTE:
source account, external ID, extras, mapping/owner and holder derivation are
absent. Metadata necessary to find the restriction and pin visibility is
still read. No raw object is fetched. This is a local convention for this
query; it does not claim to retrofit unrelated read paths or restriction
writers. Future restriction writers and transport must use the convention.

Internal alias/provider components and relation refs are only diagnostic
inputs; output contains row refs, closed codes, counts and digests. No amount,
description, account label, raw key, party ref or provider text is returned or
logged. No diagnostic is a replayable report, writer receipt or SQL guard.

### Readiness and closed reasons

The existing `humanAdoptedRowIdentity` is the identity admission authority;
`providerAliasClassSql` is exported from the existing settlement read and
reused, not duplicated. Key validity uses `parseConsumptionKey`. Cash holder
checks include both economic claims and legacy accepted card settlements,
with each source reached by its key index; the UNION live view is not
materialized. Other books do not block the requested book.

Row readiness is `admitted | blocked | unavailable`, separately from identity
admission. **S0 currently returns no overall admitted rows**: even a unique
accepted beneficial-owner relation does not identify the operator's principal.
Such rows carry `ownership_unresolved` until S1 establishes that contract.
Provider-ID identity itself can be admitted; fingerprints cannot. This is an
intentional fail-closed refinement of the plan's positive bank example, not
an invented self-ownership rule.

Additional row reasons are `observation_missing`, `evidence_not_current`,
`evidence_restricted`, `evidence_unavailable`, `family_mismatch`,
`account_mapping_unresolved`, `account_mapping_ambiguous`,
`ownership_unresolved`, `economic_claim_held`, `alias_conflict`, and
`identity_key_invalid`, plus the existing identity admission refusal codes.
Missing rows or invisible evidence are unavailable; restrictions are blocked
before identity evaluation. Invalid input is a whole-query `invalid_request`.
Missing CORE dependencies/guard objects or a failed read is a whole-query
`readiness_store_unavailable`, with no exception text or partial results.

`proposalEnabled` and `writerEnabled` are always false. Securities separately
report unsupported book, selector and event vocabulary plus unknown class and
wrapper; the query does not infer direction, fees, cost or provider semantics.
History coverage remains unknown, including zero admitted rows.

### Coherent pins and context

The single SQL snapshot includes CORE epoch/source/visibility revisions,
current identity epoch and economic commit sequence, publication tuple,
current mapping rows/revisions, ownership relations and decision revisions,
restriction rows/codes and live holders. The application hashes private pins,
keys and aliases and then hashes the ordered safe manifest with evaluator
and registry versions. Input order is irrelevant. Publication rollback,
mapping/ownership revisions, restriction changes, claim acquisition/release
and identity epochs alter context. The global source and commit counters may
conservatively invalidate unrelated rows; they are not used as a substitute
for snapshot coherence. No clock invents an economic ordering or historical
knowledge cut.

The original S0 slice adds no schema migration, transport/catalogue entry,
report retention, operation receipt, decision, proposal, claim or event writer.
The S0b amendment below supplies the required authorization before reading.
S1/S2 must independently
revalidate current restrictions, publication, mapping, ownership and holders
inside guarded command entry; this manifest cannot authorize a commit.

## Consequences

This makes missing evidence diagnosable without choosing a financial policy
or weakening existing admission. It deliberately does not complete #549,
\#550 or #556 and does not depend on the unmerged #546 temporal journal.
Current store dependencies and restrictions are fail-closed. The caller must
not interpret `ok` as admission: it means the diagnostic itself completed.

## Verification

Synthetic domain tests cover exact input, security fingerprints, missing
identity/origin, mapping ambiguity and closed refusal codes. Application
tests use every CORE migration, confirm one read statement and whole-table
before/after equality, input-order determinism, missing pairs, stale and
rollback publication, mapping/owner changes, restrictions at all five levels,
claim acquisition/release and cross-producer aliases. Read-model tests compare
key/alias holders with `live_consumption_claims`, including actual legacy
settlement rows in random stores, and compare owner/alias semantics to the
existing helpers. A 4,000-unrelated-row fixture and statistics-free plans
check keyed reads without transaction/holder-history scans.

Not verified: remote D1 behavior/performance, production evidence, principal
ownership mapping, transport authorization or any financial writer activation.

## Amendment: S0b grant-checked read transport — 2026-11-04 (merged 2026-11-06 in #995)

### Context and options

The internal S0 query already merged in
[#653](https://github.com/risu729/kogane/pull/653). Rebuilding it from the
earlier unmerged economic-events plan would duplicate its coherent SQL,
restriction and digest contracts. Exposing it directly to an arbitrary
row-scoped caller would leak cross-account ownership and live holder metadata
through reason codes and digests. A separate filtered SQL implementation would
change those semantics and require a new equivalence proof. This amendment
instead adds a whole-store read boundary over the existing query, using the
existing HTTP agent/MCP read-tool and audit paths.

### Decision

`readEconomicRowReadinessForGrant` checks `records.read` and requires both
`scopes.sources` and `scopes.accounts` to be `"*"` before validation or any
database access, including schema/existence probes. A narrowed grant is
refused whole, even when it covers the requested row. The exact S0 request
contract remains unchanged. Each batch is all-or-refused, bounded by both
64 distinct observation references and the grant's `maxRows`; there is no
truncation or implicit pagination. No new capability or grant is introduced.

`POST /api/agent/v1/economic-readiness.read` and
`kogane.economic-readiness.read` call that one service. The MCP tool is listed
only to a `records.read` grant with both whole-store axes. A caller that names
it without authority receives the same closed refusal over either transport.
The existing bounded-body and verified Access boundaries remain in force.
An additional browser GET route was not needed for this slice.

Successful results are byte-for-byte the existing S0 diagnostic, including
its manifest, context/digests, row refs, closed reasons and counts. `ok` means
the diagnostic completed; it is not economic admission. `ownership_unresolved`
remains fail-closed; `writerEnabled` and `proposalEnabled` stay false and
history coverage stays unknown. No SQL, key/alias derivation, digest, financial
policy, schema migration or writer changes are made.

Capability/scope/budget/request refusals use the existing fixed financial
error vocabulary. Missing guard dependencies or failed/malformed store reads
answer HTTP 503 (MCP `isError: true`) with only
`status: unavailable` and `reason: readiness_store_unavailable`. No exception
text or partial row result is returned. The existing audit wrapper records
`economic-readiness.read` as R0, read row count/truncation or closed
refusal/failure code. It stores no request row refs, financial values or
provider text from this diagnostic. Financial state remains unchanged; the
normal append-only read audit is the only effect.

### Verification and remaining limits

Synthetic service tests check capability and both scope axes before every
read, authority before malformed input, exact current request validation,
duplicate refs, safe integers, the 64-row bound and grant budgets. The native
S0 fixture checks parity of the entire safe manifest/digests and unchanged
financial tables. Worker tests use signed synthetic Access assertions and
native D1 migrations to check HTTP/MCP/service parity, dynamic listing,
missing-row reasons, closed store-unavailable results, schema absence hidden
from unauthorized callers, audit counts and no provider/amount values.

This amendment does not complete #549, #550 or #556. Production deployment,
real-client tool discovery/read acceptance and production coverage are not
asserted. It creates no authentication resource, configured grant, delegation,
proposal, command or financial writer; S1/S2 still require their own guarded
ownership and writer contracts.

## Amendment 2026-11-12: transaction-detail read parity

### Context and options

The safe S0 diagnostic was available over agent HTTP and MCP, while a person
viewing a transaction could only read its raw facts. Options were to keep that
transport gap, create a separate browser evaluator, or adapt the same service.
The shared-service adapter avoids divergent authority and financial meanings.

### Decision

`GET /api/v2/economic-readiness` accepts exactly one `family`, `observationId`
and `parseRunId` parameter. Only positive safe integer references and the
existing bank-movement/securities-execution family vocabulary are admitted.
The authenticated browser subject receives its existing `readerGrant`; the
route calls `readEconomicRowReadinessForGrant`, which still checks capability
and both whole-store scope axes before any store read. There is no new grant,
capability, Access configuration or financial command. The response is the
unchanged S0 result, or its existing fixed refusal/unavailable result.

`economic-readiness.read` now includes `ui` in the existing R0 catalogue entry.
The browser route records only row count and truncation on success, or a closed
refusal/failure code, through the common audit path. It never records request
row references, financial values, provider text or exception messages.

The transaction-detail panel intersects the source/parser registry's families
with the diagnostic's two supported families and reads only after the reader
asks. It uses the displayed observation's exact ID and provenance parse ID,
including a superseded parse, and preserves every current-evidence reason.
State and request cache are keyed by family, observation and parse. Navigation
unmounts the previous panel and cancels its read. A strict shared wire guard
rejects unknown fields/codes, malformed references, inconsistent counts and
enabled writer/proposal flags; response correlation also rejects a valid
answer for a different family, observation or parse.

The Japanese panel explains identity status, row-specific blockers and the
remaining generation gates without presenting digests or internal flags as
actions. An admitted identity is explicitly not an admitted economic event.
The disabled writer flag concerns generating a new economic event through
this diagnostic, not whether an existing event already uses the observation.
Live claim holders, including accepted legacy card settlements, remain
reported by `economic_claim_held`; the panel can show that existing use beside
the unavailability of new generation without denying the existing use.
Proposal and writer enablement stay false; history coverage and the
principal-to-owner contract remain unknown/unresolved. Loading or failure is
local to the panel; the existing observation, old-parse warning and original
evidence links remain usable. No SQL, writer, proposal, adoption, financial
policy, evidence or raw object changes.

### Consequences and verification

This closes one read-parity gap under
[issue 549](https://github.com/risu729/kogane/issues/549). It does not complete
non-card event generation or dated-state reconstruction. Rollback removes the
browser adapter and panel; stored financial evidence is unaffected.

Synthetic contract tests cover malformed/unknown wire shapes and exact
response correlation. Worker tests compare browser, agent HTTP and MCP with
the common S0 query, exercise a non-operator browser reader, strict query
refusals, authentication, unavailable schema, fixed failure audit and
unchanged financial state. Existing application tests retain the no-read
capability/scope refusal checks. Production-bundle browser tests cover the
on-demand old-parse explanation, original evidence links, navigation while a
read is pending, locally contained refusal/unavailable/malformed/mismatched
answers, and excluded card/non-transaction details. These are synthetic test
contracts, not production acceptance or evidence of writer enablement.

## Amendment 2026-11-21: the panel's loading and failure through the shared boundary

- Status: accepted (merged 2026-11-22 in
  [#1521](https://github.com/risu729/kogane/pull/1521))
- Date: 2026-11-21

### Context

The transaction-detail panel drew its own loading line and failure notice: the
failure had no retry, no `role="alert"` and its own words
(新規作成の条件を取得できませんでした), and a failed refresh hid the earlier
answer, so that it was never displayed as current. Every other read on the web
client goes through `QueryBoundary`
([frontend](../frontend.md#shared-primitives)), which keeps an earlier answer
under an alert after a failed refresh.

Keeping an earlier answer is safe here only because the answer gates nothing:
the panel offers no action, no button is enabled from it, and the wire guard
above rejects any answer whose writer or proposal flag is enabled, so even an
outdated 識別条件を満たしています cannot start an economic event. Should a
writer or a create action ever be offered from this panel, it must re-read the
diagnostic (and the server re-check it) instead of trusting a shown answer.

### Options considered

1. Keep the panel's own states. Rejected: no retry and no alert.
2. Add a retry to the panel's own states. Rejected: a second copy of the
   shared boundary's wording and rules.
3. Move the panel onto `QueryBoundary`. Chosen.

### Decision

The panel reads through `QueryBoundary` labelled 新規作成の条件. A first read
that fails shows the shared error state (an alert naming the read, the fixed
message for its status or the correlation refusal, and 再試行). A refresh that
fails keeps the earlier answer under the shared alert
更新できませんでした。前回読み込んだ新規作成の条件を表示しています。 with its
retry, so the earlier answer is labelled and never shown as current; while a
refresh is in flight the earlier answer stays under 新規作成の条件を更新中…. A
`401` or `403` hides it. Failure stays local to the panel, the read stays on
demand and keyed as above, and nothing else in this ADR changes.

### Consequences

The owner keeps the earlier explanation in view through a transient failure
instead of losing it, and retries in place. The earlier answer is visibly
labelled as earlier; it was hidden before.

### Verification

`apps/web/test/economic-readiness.browser.test.ts` covers each failure as an
alert with its retry, a retry that reads the diagnostic again, and a failed
refresh that labels the earlier answer and clears the alert on retry.
