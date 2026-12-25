# ADR 0081: Every operation the web UI offers is also an MCP operation, served by the same application service

- Status: accepted (merged 2026-11-07 in #1017)
- Date: 2026-11-07
- Decided by: the owner, 2026-11-07 03:59:50 UTC and 04:00:14 UTC
- Builds on: [ADR 0063](0063-delegated-ai-operation-path.md) (the delegated
  operation path), [ADR 0064](0064-common-audit-log.md) (the audit record),
  [ADR 0001](0001-domain-axes.md) (one shared query/command service)

## Context

On 2026-11-07 the owner decided:

- 「画面からできることはすべてagentができるべきです。mcp経由で。」 (everything
  that can be done from the screens should be doable by an agent, through MCP),
  03:59:50 UTC.
- 「mcpはraw dbを触るべきではなく、mcp, 画面共通のapiを利用するべき」 (MCP
  should not touch the raw database; MCP and the screens should use one common
  API), 04:00:14 UTC.

This restates the 2026-10-09 requirement quoted in ADR 0063 (「基本的に人間が
できることはすべてAIができてほしい」) as a rule that every new screen operation
must follow, instead of a direction.

What the code does today (main `02a915a`):

- [`catalogue.ts`](../../packages/application/src/operation-path/catalogue.ts)
  lists each recorded operation with the paths it exists on. Two operations are
  on `ui` only: `schedules.survey.decide` and `schedules.lease.release`. The six
  `ops.*` entries list `ui` and `mcp`. On `/mcp` their tools are published to
  and run for a delegated caller only (since #660, ADR 0063 slice S3:
  `delegatedOpsTools` and `callDelegatedOpsTool` in `ops-tools.ts`, over the
  same `opsServices` as the HTTP routes). Without a delegation a call is
  refused with `delegation_not_configured` and recorded. (Corrected
  2026-11-07: this ADR first said they were never served and were refused
  with `actor_not_supported`.) The catalogue
  lists recorded operations only, not read pages. Read pages
  such as card purchases, card settlements and the evidence browser have HTTP
  routes for the UI; some have an MCP read tool and some do not
  ([agent API](../agent-api.md)).
- MCP tools in `services/app/src/read-tools.ts`, `delegated-*-tools.ts` and
  `ops-tools.ts` mostly call the shared application services in
  `packages/application`, passing them the D1 executor or command store. Three
  run SQL of their own through that store: the 24-hour audit count in
  `delegated-maintenance-tools.ts` and `delegated-schedule-tools.ts`
  (`SELECT count(*) n FROM audit_records WHERE principal=? …`), and the
  request lookup in `ops-tools.ts`
  (`SELECT source_id FROM ops_requests WHERE operation_id=? AND principal=?`).
- Writes over MCP execute only under a delegation the owner names in
  `MCP_DELEGATIONS`, within its capabilities, scope and expiry, through the
  common command layer and with an audit record (ADR 0063). The committed
  `MCP_DELEGATIONS` is empty.

## Options considered

1. **Parity as a rule, one service per operation (chosen).** Every operation a
   screen offers has an MCP tool. Both call the same application service. A
   screen operation without its MCP tool is incomplete.
2. **Parity as a direction.** Add MCP tools when someone asks. This is the
   current state, and it leaves screen-only operations such as the two above.
3. **MCP over the HTTP routes.** The MCP server would call the App's HTTP
   routes. This keeps one entry point, but couples MCP to UI response shapes and
   to the browser's Access session, and adds a network hop inside one Worker.

## Decision

1. **Parity.** Every operation the web UI offers, read or write, is also an MCP
   operation. A PR that adds or changes a screen operation adds or changes its
   MCP tool in the same PR, or the operation is not done. This includes
   approving, rejecting, withdrawing and settings changes, except the R4
   settings in point 3.
2. **One service.** The screen's HTTP route and the MCP tool are thin adapters
   over the same function in `packages/application` (or the domain/read-model
   function it wraps). An MCP tool never issues SQL, opens a D1 binding for its
   own queries, or reads R2 directly. It passes the store it was given to the
   shared service, as most existing tools already do. Results, refusals and
   error codes are the service's, so the UI and MCP give the same answer for the
   same input.
3. **Authority is unchanged.** Parity is about what exists, not who may use it.
   A write over MCP is applied by the MCP client's own principal under ADR
   0063's confirmation classes and audit record; since
   [ADR 0084](0084-mcp-operator-authority-without-delegation.md) (2026-11-07)
   any MCP client Access verifies holds that authority over the whole store,
   with no `MCP_DELEGATIONS` declaration and no `AGENT_API_GRANTS` table. Where
   ADR 0063 makes an R3 operation not delegable now, its MCP tool exists and
   refuses every call with a recorded refusal until that changes:
   `schedules.lease.release`, until the server can verify that an execution
   stopped. R4 is outside this rule: ADR 0063 gives it no tool and no route on
   any agent path, so the settings it lists (feature flags, session-refresh
   policy, survey page enablement, schedule bootstrap) stay with the operator
   even when a screen offers them. Grants, Access, delegations, secrets and
   deployment are R4 too.
4. **The inventory.** For recorded operations, each catalogue entry whose paths
   include `ui` also includes `mcp`, and its tool is published in the MCP tool
   list, refusing only as point 3 allows, unless it is R4. A repository test
   enforces both. Read pages
   are not catalogue entries: a second test compares the App's UI read routes
   with the MCP read tools through an explicit route-to-tool map, and fails on
   a route with no tool.

## Consequences

- Before the guard tests pass: `schedules.survey.decide` and
  `schedules.lease.release` need MCP tools (the second refusing as point 3
  says); read pages such as card settlements and the evidence browser need MCP
  reads. (The three tools that ran their own SQL now call
  `packages/application`.) An inventory of screen operations and read pages
  against MCP tools is the first slice. It goes on the roadmap's parallel track
  A.
- Phase 2's card settlement accept and withdraw, and the ownership review, are
  done only when they also work over MCP under a delegation. (2026-11-07,
  plan unit 2g.2: they do, through the catalogue's existing `command.*`
  operations and their tools `kogane.command.plan`, `.simulate`, `.approve`
  and `.commit`, which an MCP client uses as itself since ADR 0084. No
  settlement-specific catalogue entry was added. Reject works the same way.
  `services/app/test/card-settlement-decisions-parity.test.ts` runs each
  decision on the page's path and over MCP and compares the receipts and
  refusals. A third guard in `ui-mcp-parity.test.ts` fails when a change kind
  becomes plannable that the MCP decision tools do not decide
  ([agent API](../agent-api.md#change-lifecycle-decisions)). It calls the
  App's, the Processor's and the writer's family gates, which all derive
  from one list, `DECISION_FAMILIES`.)
- New screens cost one more adapter each. Because both adapters call one
  service, the service's tests cover both paths. Each adapter tests only its own
  translation and authorization.
- MCP read tools return the service's result shape, not the UI's display shape.
  Display formatting stays in the web app.

## Verification

- Today: the three tools that ran their own SQL (above) call
  `delegatedWritesRemaining` and `operationSource` (named `ownOperationSource`
  until ADR 0086 made the read whole-store) in `packages/application`.
  The helpers they shared with the screens moved too:
  the agent service's scoped parse-run window is the read model's
  `sourceParseRuns`, the proposal store is `commandProposalStore` in
  `packages/application/src/propose-store.ts`, and the `sqlite_master` checks
  behind `kogane.capabilities` and the optional routes are `storeHasFeature`
  in `packages/application/src/query/store-schema.ts`. The identity pages
  that `kogane.identity.read` shares with `GET /api/identity/*` are
  `readIdentityPage` and `readIdentityConnections` in
  `packages/application/src/query/identity-pages.ts`, with the account
  connection reviews and preferred instrument names beside them; the route
  keeps only its query-parameter checks. The observation pages' helpers
  (organization, filter-option labels, normalized decimals, activity facts)
  are in `packages/application/src/query/` too, since the page reads call
  them, and so are the report catalogue's reads (`report-artifacts.ts`), the
  evidence browser's run and artifact reads (`evidence-catalogue.ts`) and
  the collection-quality page's table check (`storeHasFeature`).
  `tests/mcp-tools-no-sql.test.ts` follows the relative imports from
  `services/app/src/mcp.ts` and fails when a module it reaches calls a store
  or the D1 binding directly or holds a SQL statement. It can exempt, by name
  and with the reason, a module whose remaining SQL only screen routes call;
  since the evidence browser's reads moved, no module is exempt. No SQL an
  MCP tool runs is left in `services/app`. An exemption fails once its module
  holds no SQL.
- The six `ops.*` tools: `services/app/test/delegated-ops-parity.test.ts`
  checks that a delegation holding every `operations.*` capability is shown
  all six and a narrower one only those it holds, and that each request gives
  the same receipt and stores the same request over MCP as over its HTTP
  route (collection and session refresh after prepare and confirm), and that
  following it with `kogane.ops.operation.get` reads the same receipt.
- 2026-11-07 (first slice): the catalogue and read-route guards are in
  [`ui-mcp-parity.test.ts`](../../services/app/test/ui-mcp-parity.test.ts),
  with allow-lists of the gaps they found, among them 35 UI read routes with
  no MCP read
  ([agent API: parity guards](../agent-api.md#ui-and-mcp-parity-guards-adr-0081-2026-11-07)).
- After the first slice: the catalogue test fails when a `ui` entry lacks a
  published `mcp` tool, and the read-route test fails when a UI read route has
  no MCP read. A test per new tool compares its result with the HTTP route's
  result for the same synthetic input.
- 2026-11-07: `kogane.schedules.lease.release` is listed on `/mcp` while
  `SCHEDULES_ENABLED` is on and refuses every call with
  `403 operation_not_delegable`, recorded at R3 under `schedules.lease.release`
  on `mcp`, whose catalogue paths are now `ui` and `mcp`
  (`services/app/test/schedule-tools.test.ts`;
  [agent access](../agent-api.md#maintenance-windows)).
- 2026-11-07: `GET /api/v2/reconciliation/card-settlements` and its `/ownership`
  read call `readCardSettlementsForGrant` and `readCardOwnershipForGrant`, the
  functions `kogane.card-settlements.read` and
  `kogane.card-settlements.ownership` call, under the browser's reader grant
  ([amendment below](#amendment-one-request-rule-and-one-budget-for-the-card-settlement-reads-2026-11-07)).
- 2026-11-07: its `/statements` read (the list grouped by statement) calls
  `readCardSettlementStatementsForGrant`, the function the new
  `kogane.card-settlements.statements` calls, so the route leaves the read
  guard's gaps
  ([amendment below](#amendment-the-grouped-card-settlement-list-over-mcp-2026-11-07)).
- 2026-11-07: `schedules.survey.decide` is on `ui` and `mcp`
  (`kogane.schedules.survey.decide`, which an MCP client applies as itself under
  ADR 0084; five review reasons, and any disable, re-enable or overlap, kept
  with the operator), and the page's re-survey section is read by
  `kogane.schedules.survey.read`
  ([ADR 0050 amendment](0050-maintenance-survey-proposals.md#amendment-delegated-decisions-over-mcp-2026-11-07);
  `services/app/test/delegated-survey.test.ts`). Both tools, the section and
  its route were removed on 2026-12-24
  ([ADR 0050, 2026-12-24 amendment](0050-maintenance-survey-proposals.md#amendment-an-agent-re-reads-the-pages-twice-a-month-the-lane-is-removed-2026-12-24)).

## Amendment 2026-11-07: raw evidence bytes over MCP

- Status: accepted (risu's choice on 2026-11-07, 05:59 UTC (14:59 JST), in
  the thread that added the UI read pages)

### Context

Point 1 requires an MCP read for every UI read page. The raw downloads
(`GET /api/raw/{sha256}` and
`/api/evidence/v1/runs/{run}/artifacts/{artifact}/raw`) stream an object's
bytes, which an MCP result can carry only as text; the other page reads
return an artifact's detail, never its bytes. The same question was asked of
the delegation status list (`GET /api/v2/delegations`).

### Options considered

1. Both over MCP: the delegation list under `audit.read`, the raw bytes under
   `evidence.read`, base64 inside `data` up to 1 MiB.
2. The delegation list only; the raw bytes stay screen-only, recorded as an
   exception to point 1.
3. Neither, both recorded as exceptions.

### Decision

risu chose option 1.

- `kogane.evidence.raw.read` returns one object named as either route names
  it (`sha256`, or `runId` and `artifactId`), resolved by the route's own
  reader, so it reaches exactly the objects the downloads do. It needs
  `evidence.read` over `"*"` sources and accounts. The answer is the object's
  artifact key, declared media type, size, SHA-256 and its bytes as standard
  base64, all under `data`: the bytes are provider content. The object passes
  the download's integrity checks, and the bytes read are hashed again and
  compared with the catalogue. An object over 1 MiB is refused before it is
  read (`413 raw_too_large`); the browser still downloads it.
- The delegation list read is not built. At 06:00 UTC (15:00 JST) the same
  day risu decided to remove the `MCP_DELEGATIONS` allow-list itself;
  [ADR 0084](0084-mcp-operator-authority-without-delegation.md) removed it
  together with `GET /api/v2/delegations` and the table it showed, so there
  is no list to read.

### Consequences

An agent with `evidence.read` can read any raw object the operator can
download, up to 1 MiB, with the same refusals. Every MCP client holds the
whole-store grant, `evidence.read` included (ADR 0084), so every client the
MCP Access application admits can read them. Each call
is an R0 read of one object in the audit log, which records the object's
count, never its bytes. `services/app/test/page-read-raw.test.ts` compares
the decoded bytes with both downloads and checks the refusals, the size
bound and tampered bytes.

## Amendment: one request rule and one budget for the card settlement reads (2026-11-07)

- Status: accepted (merged 2026-11-08 in
  [#1085](https://github.com/risu729/kogane/pull/1085))
- Date: 2026-11-07

### Context

The `カード照合` page route `GET /api/v2/reconciliation/card-settlements` (and
`/ownership`) parsed its own query string and called the queries directly,
while `kogane.card-settlements.read` and `.ownership` called
`readCardSettlementsForGrant` and `readCardOwnershipForGrant`, which wrap the
same queries. The two answered one request differently, against point 2: an
`offset` of `-1` was `400 invalid_offset` on the route and
`400 invalid_query` over MCP, and the route read any offset up to 1,000,000
while a tool refused `offset + 50` above the grant's `maxRows` (1000) with
`413 budget_exceeded`.

### Options considered

1. **The route's rules for both.** The service would answer
   `invalid_offset` (a new code in the closed `financial-error-v1` list that
   `kogane.capabilities` publishes) and take no row budget from the page's
   grant, or a grant past `GRANT_LIMITS.maxRows`, which `validGrant` refuses.
   This widens a published agent contract and makes the operator page an
   exception to the per-call bound ADR 0084 keeps for every caller.
2. **Keep two rule sets, deep paging only for the operator.** The divergence
   this amendment removes.
3. **The service's rules for both (chosen).** The route is an adapter: it
   turns its query into the tool's arguments and reads under the reader grant
   a signed-in browser holds over every GET route (`readerGrant`), as the
   unmatched statements and account candidate pages already do. The budget is
   the grant's: the reader grant and every MCP client's full grant hold
   `maxRows` 1000, so both page to offset 950.

### Decision

Option 3. On the route, a malformed list or ownership request is the
service's `400 invalid_query` as `financial-error-v1` (was `invalid_offset` or
`invalid_query` as `{error, requestId}`), and a list read with `offset + 50`
above 1000 is `413 budget_exceeded` (was a page). The `/statements` grouping,
which has no MCP read yet, keeps its own rules until it gets one.

### Consequences

- The page, the agent HTTP route and MCP give one status and one body for the
  same request.
- The page does not read the flat list; a statement's candidates and a review's
  competitors are paged 50 at a time, 36 per statement on average on the scaled
  store. A statement or competitor list of more than 1,000 candidates is
  readable only to offset 950. Until the 2026-11-08 amendment below, the page's
  next-page link past it was offered and then refused; it is now withheld and
  said (`nextPage: "budget_exceeded"`). Raising the depth is a change to
  `GRANT_LIMITS` or to the read's paging, for both paths at once.
- Other routes keep `invalid_offset` until their own adapters are reviewed.

### Verification

`services/app/test/card-settlements-read-tools.test.ts` sends offsets -1, 0,
950, 951, 1,000,000, 1,000,001, 10^20, 1.5, non-numeric and empty to the
route, the agent HTTP route and MCP and gets one status and body on all three.
`services/app/test/card-settlements-api-differential.test.ts` runs the frozen
route handler (`card-settlements-api-frozen.ts`) beside the adapter on a
store of 1,101 candidates and finds every answer byte-identical except these
two changes; the existing route tests are unchanged.

## Amendment: the grouped card settlement list over MCP (2026-11-07)

- Status: accepted (merged 2026-11-08 in
  [#1088](https://github.com/risu729/kogane/pull/1088))
- Date: 2026-11-07

### Context

`GET /api/v2/reconciliation/card-settlements/statements` (#1021) is what the
`カード照合` page reads first: ten statements a page, each with its candidate
count and its newest five candidates plus any accepted one, the one to look at
first leading. It had no MCP read, so it was a listed gap of the read-route
guard, and the amendment above left it on its own request rules until it got
one. `kogane.card-settlements.read` returns the same candidates, but
ungrouped, without the counts and without the lead the page chooses.

### Options considered

1. **A `view: "statements"` argument on `kogane.card-settlements.read`.**
   One tool for the page's route family. But the grouped answer has another
   shape (`statements`, not `items`), takes `offset` only, and pages ten
   statements instead of 50 reviews, so the tool's published input schema
   would have to allow combinations the service then refuses, its result would
   be one of two shapes, and its audit row count would mean two things.
   Elsewhere `view` selects rows within one answer shape
   (`kogane.accounts.candidates`, and the measure view of the UI read pages on
   main), not another page.
2. **A sibling tool, `kogane.card-settlements.statements` (chosen).** As
   #1031 did for `/ownership` and #1029 for the unmatched statements: in the
   card settlement family each route has its own tool, input schema, catalogue
   operation and audit row count, and `CARD_SETTLEMENT_TOOL_NAMES` serves them
   on one condition. The existing tool's published schema is unchanged.
3. **Keep the gap.** Against point 1.

### Decision

Option 2. `readCardSettlementStatementsForGrant` in
`packages/application/src/query/card-settlements-read.ts` takes the request
and the grant, grades `records.read` on a whole-store scope as the other two
reads do, refuses any key but `offset` and any `offset` that is not an integer
from 0 to 1,000,000 with `400 invalid_query`, and an `offset + 10` above the
grant's `maxRows` with `413 budget_exceeded`, before it reads; it then calls
the unchanged `queryCardSettlementStatements`. The route and the tool are
adapters over it, as the amendment above decides for the other card settlement
reads. The new catalogue operation `card-settlements.statements` is R0,
`records.read`, on the agent paths, and its audit record counts the
statements on the page.

### Consequences

- A malformed grouped request is `400 invalid_query` as `financial-error-v1`
  where the route answered `invalid_offset` or `invalid_query` as
  `{error, requestId}`, and a grouped page past offset 990 is
  `413 budget_exceeded` where the route read on. Every page below that depth
  is unchanged byte for byte.
- No SQL moved or changed: the service calls the query the route called.
- The new tool is a catalogue and MCP addition, which the owner approves
  before it merges.

### Verification

`services/app/test/card-settlements-api-differential.test.ts` compares the route
with the frozen handler (`card-settlements-api-frozen.ts`) on the existing
requests, and `card-settlement-statements-differential.test.ts` on every tenth
grouped offset from 0 to 1,000 over 1,002 statements, and finds every page below
offset 990 byte-identical and every deeper one, which the frozen handler served,
refused. `services/app/test/card-settlements-read-tools.test.ts` sends the
grouped list's offsets 0, 990, 991, 1,000,000, malformed offsets and every other
key to the route, the agent HTTP route and MCP and gets one status and body on
all three, and checks the listing, the absence while the route is not served,
and the R0 audit records. `services/app/test/ui-mcp-parity.test.ts` maps the
route to the tool. `packages/application/test/card-settlements-read.test.ts`
covers the service's refusals before any read.

## Amendment: one pre-check for the MCP approve and commit tools (2026-11-08)

- Status: accepted (merged 2026-11-08 in
  [#1171](https://github.com/risu729/kogane/pull/1171))
- Date: 2026-11-08

### Context

`kogane.command.approve` and `kogane.command.commit` are R2: a `prepare` returns
a `cfm_` digest and a `confirm` with it forwards to the Processor's command
route, which runs `approve` or `commit`, as the page's `/api/command/v1/approve`
and `/commit` do. Before the Processor was called, the tools ran a check of
their own in `services/app/src/delegated-decision-tools.ts`, at `prepare` and
again at `confirm`: plan expiry, plan status, digest, `simulate` (refusing a
failed or stale report), then the caller's own approval. Against point 2 it
answered differently from `approve` and `commit`:

- with the code alone, never the `refs` the lifecycle gives (`plan_expired`
  without the plan id, `target_missing` without the subject);
- in another order: an ended override release with an expired approval was
  `target_missing` over MCP and `approval_expired` on the page's path, and a
  wrong digest on an expired plan `plan_expired` against `stale_context`;
- with other codes: an approval another principal holds was
  `approval_not_found` (the tool read only the caller's own) against
  `approval_required`, and an operation id the caller already completed was
  `plan_not_open` against the completed receipt as a replay;
- with other writes: a refused `confirm` never reached `approve` or `commit`,
  so a plan whose pins moved was not marked `stale` as the page's path marks it.

### Options considered

1. **Keep the tool's check and add refs.** Two lists of the same checks to
   keep in step by hand; the order and the codes would drift again.
2. **No pre-check: forward every `prepare` and `confirm`.** A `prepare` has
   no Processor call to make (it issues a digest and writes nothing to the
   change lifecycle), so it could only refuse what it checks itself.
3. **One pre-check in packages/application (chosen).** `approve` and `commit`
   are split into the caller's authority, a pure-read pre-check of the loaded
   plan and approval (`approvalPrecheck`, `commitPrecheck`, and
   `reversalCheck` for a delegated reversal), and the write. The tools call
   `previewApproval` / `previewCommit`, which run those same functions and
   then the simulation step.

### Decision

Option 3. Both paths run one function for every check of the plan and the
approval, so a refusal is one code, one set of refs and one order for every
input, at `prepare` and at `confirm`. A `confirm` checks its confirmation,
then the pre-check, and leaves every refusal the lifecycle gives to the
Processor, so its answer and what it records (a moved plan marked `stale`)
are `approve`'s or `commit`'s own. A `prepare` that finds a completed
operation answers with its receipt as a replay, as `commit` does. The
caller's authority stays each path's own (the operator's grant on the page's
path, the MCP client's capability and confirmation over MCP), as point 3
keeps it.

The R2 step keeps two differences, both written down in
[agent API](../agent-api.md#change-lifecycle-decisions):

- **The simulation step.** The confirmation page offers 承認 and 確定 only on
  a `simulate` report that loaded and is not stale (`Confirm.tsx`); the
  routes do not re-check it. A `prepare` returns that report as its preview,
  so the tools refuse, after every lifecycle check, a plan whose simulation
  fails (with the simulation's code and refs) or whose re-derived plan differs
  while no pinned revision moved (`stale_context` with the plan id), at
  `prepare` and at `confirm`. It adds a refusal only where the routes accept.
- **`prepare` writes nothing to the change lifecycle.** A plan whose pins
  moved is refused with the same `stale_context` and refs, but `approve`
  (and `commit` at its batch) also marks it `stale`; a `prepare` does not,
  as the page's own `simulate` does not. The App is not that table's writer.

### Consequences

- The two limits [agent API](../agent-api.md#change-lifecycle-decisions)
  recorded (a tool refusal without `refs`, and another order for an input
  with several refusals) are gone.
- Answers that change over MCP (the page's path is unchanged): every
  lifecycle refusal gains its refs; `approve`'s order is pinned, temporal,
  digest, expiry, status, eligibility, moved pins (was expiry, status,
  digest, simulation); `commit`'s is pinned, completed receipt, temporal,
  expiry, status, approval (found, same plan, same principal, expiry, uses,
  scope), eligibility, reversal (was reversal, expiry, status, simulation,
  approval); another principal's approval is `approval_required`; an
  invalid reversal is `stale_context` with the plan id and `revert_invalid`,
  as `commit` answers it (was `revert_invalid`); `approval_scope_mismatch` is
  `409`, the lifecycle's status (was `403`); a `confirm` checks its
  confirmation before the pre-check, since the Processor's delegated route
  runs `approve` or `commit` only for a verified confirmation, so an invalid,
  used or expired confirmation is answered with its own code even where the
  lifecycle would refuse the plan too (was the lifecycle's code first).
- A `prepare` that answers a completed operation's receipt issues no
  confirmation and is recorded `replayed` (step `call`, refs
  `operation:<id>`), which no write budget or audit cap counts.
- A new lifecycle check is one edit in `approve.ts` or `commit.ts`, and both
  paths have it.

### Verification

`services/app/test/command-precheck-parity.test.ts` runs, over the real App
Worker and the Processor's command route, the page's `approve` or `commit`,
the tool's `prepare` and the tool's `confirm` of a digest prepared while the
plan could still be decided, on inputs with several refusals: an ended
release with an expired plan, an expired approval or a spent approval; a
moved plan with an expired plan or an expired approval; a wrong digest on an
expired plan; another plan's approval on an ended release; another
principal's approval; and a completed operation. Every answer has the same
code and refs, with each path's own plan and approval ids named. Before the
change all 14 cases failed. A fifteenth case pins the `confirm` order: an
expired confirmation on an expired plan is `confirmation_expired`.

## Amendment: no card settlement page offers a next page its budget refuses (2026-11-08)

- Status: accepted (merged 2026-11-10 in
  [#1274](https://github.com/risu729/kogane/pull/1274))
- Date: 2026-11-08

### Context

The first 2026-11-07 amendment gave the `カード照合` page route and the card
settlement tools one row budget: a page read with `offset + 50` (`+ 10` on
the grouped list) above the grant's `maxRows` is `413 budget_exceeded`. The
answers' `nextOffset` did not look at that budget. Under the published
`maxRows` of 1000 the page at offset 950 of a list of more than 1,000 rows
named offset 1000, and the grouped page at 990 named 1000; the next request,
from the page's pager or from an agent following `nextOffset`, was refused.
`kogane.card-settlements.unmatched` (`reviewUnmatchedCardStatements`) did the
same with its own `offset + 50` check. The "950-offset bound" earlier PRs
mention is this one bound: offset 950 is the last page the budget serves, and
the gap was that its answer offered one more. A null `nextOffset` also meant
only "the last page", so withholding it silently would show a cut list as
complete (INV05).

### Options considered

1. **Keep offering it and let the request fail.** An answer advertises a
   request its own service refuses, and the page shows a working next
   button (`次の請求`, `次の候補`) that leads to an error.
2. **Null the offset silently**, as `reviewInstrumentCandidates` and
   `reviewAccountCandidates` do. The page and an agent cannot tell the end of
   the list from the grant's bound, against INV05.
3. **Null the offset and say why in a closed code (chosen).** Each answer
   gains `nextPage`: `offered`, `none` or `budget_exceeded`. These are the
   codes and the rule proposed for `kogane.purchases.explain`'s `nextPage`
   in PR [#1173](https://github.com/risu729/kogane/pull/1173), open when this
   amendment was written. With both merged, `PURCHASES_NEXT_PAGE` is this
   list and `kogane.purchases.explain` decides its refusal and its offer with
   the same `pageBeyondBudget`.

### Decision

Option 3, for `readCardSettlementsForGrant` (a page, one statement's
candidates, a review's competitors, and `nextPage: "none"` for one review by
`proposalId`), `readCardSettlementStatementsForGrant` and
`reviewUnmatchedCardStatements`. One function decides both the refusal and
the offer (`pageBeyondBudget` and `withinBudget` in
`packages/application/src/query/page-budget.ts`): a next page whose
`nextOffset` plus the page size exceeds `maxRows` is withheld
(`nextOffset: null`) and said (`nextPage: "budget_exceeded"`). The codes are
`CARD_SETTLEMENT_NEXT_PAGE` in `packages/domain/src/card-settlement-review.ts`.
The route and the tools answer the field alike, since they are adapters over
these functions. The contract validators (`validNextPage` in
`packages/observation-shared/src/card-settlement-contract.ts`, used by the
review, grouped and unmatched validators) require a closed `nextPage` and a
`nextOffset` exactly when it is `offered`. The `カード照合` pages disable the
next button as before and, for `budget_exceeded`, say under the pager that
rows follow which the page cannot read, never that the list ends.

### Consequences

- `nextPage` is a field added to three published answers (the route bodies
  and the tools' results). It is an addition to the wire the owner approves
  before this merges. An older browser client that does not know it still
  pages by `nextOffset`; the current client refuses an answer without it.
- With the published budget the last page offered starts at offset 950 (990
  grouped). Every answer below that depth is unchanged but for the added
  field; the pages at 950 (989 and 990 grouped) no longer name a page the
  route refuses.
- Reading deeper is still a change to `GRANT_LIMITS` or to the reads'
  paging, for both paths at once.

### Verification

`packages/application/test/card-settlement-paging.test.ts` walks each of the
five reads from offset 0 along the next page it offers, under `maxRows` from one
page to 1000 and on stores of 0 to 1,101 rows: every offered page is served, the
walk reads exactly as deep as the budget allows, and it ends with `none` after
the last row or with `budget_exceeded`, whose next page is the one refused.
Before the fix the same test failed on every read: the page offered at the bound
was refused. `services/app/test/card-settlements-api-differential.test.ts` and
`card-settlement-statements-differential.test.ts` compare the route with the
frozen handler and find exactly three pages (offset 950 alone, of one statement
and of one review's competitors) and two grouped pages (989, 990) whose next
page is now withheld, every other answer byte-identical.
`services/app/test/card-settlements-read-tools.test.ts` checks the tools under a
narrower grant and the route, the agent HTTP route and MCP answering one body.
`apps/web/test/card-settlement.browser.test.ts` checks the note under the
grouped and unmatched pagers, the disabled button and the accessibility audit,
and `apps/web/test/card-settlement-contract.test.ts` and
`packages/observation-shared/test/card-statements-unmatched-contract.test.ts`
the validators.

## Amendment: a read tool's store failure is its route's answer (2026-11-18)

- Status: accepted (merged 2026-11-20 in
  [#1402](https://github.com/risu729/kogane/pull/1402))
- Date: 2026-11-18

### Context

The Worker runs every UI read route in `catalogue` (`services/app/src/read.ts`),
so a store failure inside a route's read is `503 catalogue_read_failed`. The
MCP page reads (`page-read-tools.ts`) run their route's reader the same way
and answer that code as the tool's result. Since 2026-11-08 the checks that a
read's tables exist answer it too, on the route and on both agent paths. The
other read tools did not: once their check passed, a store failure inside the
read was an exception. On `/api/agent/v1/*` it was `500 internal_error`; on
`/mcp` the SDK's answer was replaced by the Worker's `500 internal_error`
for the whole request. The UI route over the same service answered `503
catalogue_read_failed`. [Agent API](../agent-api.md) recorded this as a
limit. It covered every read tool with a UI route outside the page reads:
the card settlement reads, the purchase explanation, the reported and
reconstructed state, the identity and audit reads, economic readiness and the
shared query.

Point 2 asks the route and the tool to answer alike, since both are adapters
over one service. Here they did not. An MCP client got a failed request where
the page got a closed, retryable code.

### Options considered

1. **Keep the limit.** The exception is logged with a closed code and nothing
   leaks, but the two paths disagree. A client cannot tell a transient store
   failure from a bug, and on `/mcp` it gets no tool result.
2. **Answer the whole request `503 catalogue_read_failed`**, as a failing
   table check does. The paths would share the code, but on `/mcp` a store
   failure inside a read would still not be a tool result. A page read already
   answers the same failure as a tool result, so two read tools would differ
   in shape.
3. **Run each read tool's read in `catalogue` and answer the code as the
   tool's result (chosen)**, as the page reads do.

### Decision

Option 3. `catalogueTool` in `services/app/src/read.ts` runs a read tool's
read in `catalogue`, the function the Worker wraps each route in. Any
`HttpError` the read ends in becomes the tool's result: `{ status, body:
{ error } }`. A store failure is `503 catalogue_read_failed`, an `isError:
true` result on `/mcp` and that status and body on `/api/agent/v1/*`. The
failure's text is dropped, and the call is recorded once as `failed` with
that code. `callReadTool` (`read-tools.ts`) runs every tool of its file
through it. `callTool` (`agent-service.ts`) runs `kogane.capabilities`,
`.context.open`, `.financial.query`, `.explain`, `.instruments.candidates`,
`.purchases.explain` and `.reconstructed-state.read` through it.
`kogane.reconcile.propose` is left out: it writes a proposal, so a failure
there is not a read's. It stays an exception, `500 internal_error`.

A refusal a read raises as an `HttpError` is answered the same way, with its
status and code alone. An example is the observation reader's `413
result_limit_exceeded` past 5,000 rows, which the shared query, the context
and the explanation can raise. Before, on `/mcp` such a refusal was the
whole request's answer with that status. `callReadTool` and the page reads
already answered theirs as results. Like `callReadTool` before it, the
wrapper drops the error's `refs` (`invalid_request` names the fields it
refuses on the route and on a page read, not on these tools): an existing
difference this amendment keeps, since closing it adds a wire field.

A read whose service answers its own store failure keeps that answer:
`kogane.economic-readiness.read` is `503` with `readiness_store_unavailable`
on its route and its tool alike, as before. The schedule reads and the
operations tools are out of scope too. Their routes (`/api/ops/v1/*`) are not
run in `catalogue`, so route and tool already agree.

### Consequences

- A client reads a store failure inside any read tool as a tool result with
  a closed code it can retry, the same code the page shows. Before, it got a
  failed request.
- The request log line of such a call carries the transport's status (`200`
  on `/mcp`, `503` on the HTTP path) and no `errorCode`, as for a page read;
  the audit record carries `catalogue_read_failed`. Before, the line carried
  `500 internal_error`.
- As on the routes, `catalogue` does not tell a store failure from a bug
  inside the read: an unexpected exception there is also `503
  catalogue_read_failed`. Nothing of it reaches the answer, log or record.
- An exception outside a read tool's read is still the Worker's `500
  internal_error`. That covers a proposal, an operations or decision tool,
  and the dispatcher or SDK itself (ADR 0047). So does a failure of the
  delegation figures `kogane.capabilities` adds for an MCP client after its
  read.
- No wire field is added. The change is the status and code of an answer that
  was a failed request; the owner approves it before this merges.

### Verification

`services/app/test/agent-read-store-failure.test.ts` covers every read tool
outside the page reads; a guard fails when a tool is added without being
covered, whether to a tool list of `agent-service.ts` or `read-tools.ts` or as
any other tool `/mcp` publishes and `callTool` runs. Its store fails every
statement except the audit record's writes and the table checks; for
`kogane.capabilities`, whose only reads are those checks, the checks fail too.
Each tool must then answer `503 catalogue_read_failed` on `/api/agent/v1/*` and
as an `isError: true` result on `/mcp`, and its UI route, where one exists,
answers the same code. The economic readiness tool must answer its route's own
`503` body. Each call must be recorded once, `failed` with that code, and the
failure's text must reach no answer, log line or record. A proposal under the
same store must stay `500 internal_error`. `catalogueTool` must answer a raised
`413 result_limit_exceeded` with that status and code alone. Before the fix, the
test of every tool but economic readiness failed (19 of 20); the coverage guard
and the proposal passed. `test/mcp-client.test.ts` (G3-08) now throws through a
proposal in both eras and on the HTTP path, and checks a read's tool result in
both eras. `test/audit.test.ts` records the proposal's exception once and the
read's `catalogue_read_failed` once.

## Amendment: activity filters on `kogane.events.read` (2026-11-20)

- Status: accepted (merged 2026-11-21 in
  [#1493](https://github.com/risu729/kogane/pull/1493)). The tool's input
  schema, its description and the activity route's answer gain fields: published
  changes, so the owner's approval was required before merge, as for every
  published tool change.
- Date: 2026-11-20
- Tracking: [issue 1414](https://github.com/risu729/kogane/issues/1414), gap
  G3 of the MCP everyday-questions audit; the next slice
  [ADR 0127](0127-changes-since-digest.md) names
- Related: [ADR 0119](0119-cursor-page-size.md) and
  [ADR 0123](0123-summary-detail-for-large-reads.md) (cursor binding,
  `mustMatch`), [read model: cost](../read-model.md#cost) (a query rewrite
  is proven equal to the shipped text)

### Context

`kogane.events.read` (plan D19) answers `GET /api/v2/activity` and
`/api/v2/obligations` through the routes' own `readEventsRoute`. The activity
list pages every current event revision with a leg on one basis, 200 a page by
`offset`, with no filter. [ADR 0127](0127-changes-since-digest.md) counts the
event revisions recorded since an instant, and names `kogane.events.read` as
the read that lists them, but an agent could not ask that read for only those
revisions, nor for one account's or one source's: it paged the whole list and
filtered it itself.

What the projection holds for a filter (CORE 0032):

- `created_at`, when a writer recorded the revision. No index has it; the
  changes digest compares it in `strftime('%Y-%m-%dT%H:%M:%fZ', …)` form.
- The legs, by `(event_id, revision)`: each names a subject. An account is
  `account:<id>` (card purchases, every new writer) or the bare id (card
  settlements, the 0044 tolerance); the knowledge selector reads both forms.
- `evidence_support_json`: the SourceFactRefs, a transaction or balance fact
  with `revision: parse_run:<id>`, or a typed claim (`reader:<version>`). A
  parse run's capture (`fetch_artifacts`) names its source.
- `effective_time_json`: a role-typed time (an instant with its offset, a
  local date, a period, or unknown with a reason), not a date column.

The shipped activity text walks `economic_event_revisions_current` (live
revisions, in `(event_id, revision)` order) and checks each revision's basis
leg by key until `LIMIT` and `OFFSET` are met.

### Options considered

1. **Add the filters to the shipped text and keep `offset`.** A sparse filter
   would walk every live revision to fill a page or reach a deep offset: the
   cost grows with the store, and an offset counts rows of a list the filter
   changes.
2. **An index on `created_at` and an additive migration.** Only the time
   filter would use it, its order differs from the list's, and the walk below
   needs none.
3. **A bounded keyset walk in the shipped order (chosen).** The filtered list
   walks the same partial index from a key, a fixed number of live revisions a
   call, and continues after the last one it walked.
4. **A window on the event's own date.** A rule per time kind (which civil day
   an instant falls on, whether a period straddling the edge is inside, what an
   unknown time does) is a decision no observed need asks for yet, and the
   digest's handler needs the recording window. Left for its own amendment.

### Decision

1. **Filters.** `activity` takes, each optional: `since` (inclusive) and
   `before` (exclusive), ISO 8601 instants with a zone, on `created_at`
   compared as the digest compares it; `account`, an account id or
   `account:<id>`, which a leg of the revision names in either form; `source`,
   a source id, the source of a capture a parse run the evidence cites
   (`parse_run:<id>`) was read from. A typed claim or a parse run that does not
   exist names no source. `obligations` takes none (`400 invalid_query`, as
   before).
2. **Closed refusals.** A malformed value is `400 invalid_query` with a ref per
   refused filter: `since:format`, `before:format` (no zone, no time, no
   real calendar time, or one whose UTC form leaves the years 0000 to 9999
   that `created_at` is compared in), `account:format`, `source:format` (the
   evidence browser's source charset); `since` at or after `before` is
   `window:empty`.
   An `offset` beside a filter or a cursor is `400 invalid_query` with
   `refs: ["offset"]`.
3. **The unfiltered list is the shipped one.** Without a filter or a cursor,
   `activityEventsSql` is unchanged byte for byte, paged by `offset`, with the
   next offset as `nextCursor` and the same fields, so a cursor issued before
   this change still continues.
4. **The filtered list** (`filteredActivityEventsSql`,
   `packages/read-model/src/events.ts`) walks at most 5,000 live revisions
   (`ACTIVITY_FILTER_WALK`) after a key through
   `economic_event_revisions_current` (one index range), tests the recording
   window on the row it holds, then the basis leg and the account leg by the
   legs' primary key, then each evidence reference's parse run and capture by
   primary key; it lists the first 200 that pass, in the shipped order. Its
   cursor continues after the last revision listed when more matched than the
   page holds, else after the last one walked when the walk reached its bound,
   so a page may be short or empty and still continue. The answer adds
   `filters` (each in its compared form, null when absent) and `walk`
   (`bound`, `walked`), and speaks the paging surface ADR 0128 proposes
   (branch `claude/adoring-faraday-co4por-mcp-consistency`, not merged):
   `next` is `{ arguments: { cursor } }` while something follows, else null,
   and `paging` is `{ limit: 200, returned, hasMore, stoppedBy }`, with
   `stoppedBy` `limit` for a full page, `walk` for a page the walk bound
   ended before it filled, null at the end. `nextCursor` carries the same
   cursor, as the unfiltered list's `nextCursor` carries its offset. ADR
   0128's closed list of stops (`limit`, `bytes`, `budget`) has no stop for
   a scan bound; `walk` is proposed for it, and its validator must admit it
   (with `returned` below `limit`) before the two branches merge.
5. **The cursor binds the filters.** It is the keyset cursor of
   `packages/domain/src/paging.ts` (scope `economic-events:activity`, the
   last key, and the digest of the route, the basis and the four filters in
   their compared form). Read with another basis or filter, or with no
   filter, it is `400 cursor_mismatch` with `mustMatch` naming `collection`,
   `basis`, `since`, `before`, `account` and `source` (ADR 0123); a cursor it
   did not issue is `400 invalid_cursor`.
6. **One reader, one grant.** The route and both agent paths call
   `readEventsRoute`, as before; the tool's grant (`records.read` over the
   whole store) is graded before its arguments are read.
7. **The digest's handler.** ADR 0127's events handler names
   `sinceArgument: since`
   ([its amendment](0127-changes-since-digest.md#amendment-the-events-handler-names-since-2026-11-20)).

### Consequences

- "Which events were recorded since yesterday", "this account's events" and
  "this source's events" each take one filtered walk instead of the whole list.
- A call reads a fixed number of rows whatever the store holds: on workerd's
  D1, the first page reads 15,005 to 35,005 rows (by filter) over a history
  5,100 or 15,300 revisions long (`events-filters-cost.test.ts`), each
  revision citing one evidence reference. `source` reads a parse run and a
  capture for each reference it tests, so its rows grow with the references a
  revision cites (two for a card settlement, one for each card usage a card
  purchase recognises), not with the store.
  Listing a sparse filter over a store of N live revisions takes about
  N / 5,000 calls, most of them short or empty.
- The list is in event-id order, not recording order: the revisions recorded
  since are spread over the walk.
- The pages read the live projection, not a snapshot: each call walks the
  revisions live at that moment after its key. A revision recorded between
  calls is listed only if its key sorts after the cursor, and a revision that
  replaces one already listed, under the same event id, is listed again in its
  new revision when it sorts after the cursor (the shipped list's offset pages
  shift the same way).
- Where one event has two live revisions (an inconsistency
  `economic_event_live_conflicts` lists, which no writer leaves), the item
  view gathers legs and evidence by event id, as the shipped list does, so
  such an item shows what its page holds of both; the filters decide on each
  revision's own legs and evidence.
- No migration and no index: the walk uses `economic_event_revisions_current`
  and primary keys only.
- No filter on the event's own date (`effectiveTime`), and none on
  obligations.

### Verification

- `packages/read-model/test/events-activity-legacy-sql.ts` freezes the shipped
  text; `events-filters.test.ts` asserts `activityEventsSql` equals it, and
  compares every filtered read, paged to its end at page sizes 1 to 200 and
  walk bounds 2 to 5,000, with the frozen text's rows narrowed in memory by a
  restatement of each filter over the base tables: on 40 random stores (both
  account forms, superseded revisions, a merge across event ids, live
  conflicts, evidence with no parse run, a missing or malformed parse run,
  non-object references, recording times with and without milliseconds, at
  +09:00, as a bare date and unreadable), the listed revisions in order on
  every store and every item whole on stores without live conflicts; with no
  filter it returns the shipped list; on a scaled store of 11,234 live
  revisions every page walks at most the bound. A boundary, an account form,
  each source case and a walk that stops at its bound are checked by name.
  Changing `>=` to `>` on `since`, dropping the bare account form, accepting a
  malformed parse run reference, or ending a walk that stopped at its bound
  instead of continuing it makes it fail.
- `packages/read-model/test/statement-plans.test.ts`, without table
  statistics: one range of `economic_event_revisions_current` from the key, the
  legs by primary key, the parse run and capture by primary key, no other
  table scanned.
- `services/processor/test/events-filters-cost.test.ts`, on workerd's D1 with
  every CORE migration and no `sqlite_stat` table: the same plan steps; each
  filter's first page reads the same rows and answers the same over a history
  three times larger; D1 answers what bun:sqlite answers.
- `services/app/test/page-read-events-filters.test.ts`: the route, the agent
  HTTP route and MCP answer the same for each filter, both account forms and
  an offset-written `since`; the pages of a filtered list join with nothing
  repeated or skipped, each page's `next` naming its `cursor` and its
  `paging` saying how it ended (`walk` for a short page with a cursor);
  another filter, basis or no filter is
  `cursor_mismatch` with `mustMatch`; each malformed filter, a foreign cursor
  and an `offset` beside a filter are refused with their codes; the grant is
  graded before a filter is read; the unfiltered answer keeps its fields and
  its offset cursor; every argument a changes-digest handler names is in its
  tool's schema, and the events handler's `since` lists the revisions
  recorded since.

## Amendment: explain reads the detail route's organization (2026-11-21)

- Status: accepted (merged 2026-11-22 in
  [#1505](https://github.com/risu729/kogane/pull/1505))
- Date: 2026-11-21

### Context

`kogane.explain` (`packages/application/src/explain.ts`) builds a graph of
ids for a result ref. For an observation it writes `account_mapping:`,
`instrument_mapping:` (`adopted-claim`, depth 2) and `identity-decision:`
(depth 3) nodes from the organization on the observation detail its reader
returns. The Worker passed the evidence reader, whose `getObservation`
returns no organization (`packages/read-model/src/observation-reader.ts`), so
a served graph never had those levels; only a stub test reader produced them.
The observation detail route adds the organization beside the same reader,
with `observationOrganizations`, the function point 2 moved into
`packages/application` so every route and tool organizes rows through one
read. `explain` was the one answer that names organization levels without
reading them that way.

The answer's `contextId` pins `identity:latest:current-mappings-v1` and a
whole-second clock, never a mapping revision. Reading the organization raises
the question whether `explain` must now pin the revisions it reads (INV09).

### Options considered

1. **Keep the limit and document it.** The graph shape the code and the
   published node kinds promise is never served, and the reader the code is
   written against does not exist outside a test.
2. **Teach the evidence reader to return the organization.** A second read of
   the organization, inside `packages/read-model`, beside the one the routes
   use; the detail route would then have two.
3. **Give `explain` an organization read that is the detail route's function
   (chosen),** called only after the grant has allowed the row, under the
   context's identity mode.

On INV09:

a. **Pin the revisions read in the `contextId`.** The shared query's context,
the balance pages and the observation routes pin the identity mode and
release and re-read the current revisions (a dated reported-state
`contextId`, whose rows name no revision, pins each row's mapped account and
instrument instead); an
`explain` context with extra pins would no longer equal the
`kogane.context.open` context for the same inputs, which is what a caller
hands from one answer to the next. It would also need the revisions before
the context is opened, a read of a row that has not been authorized yet.
b. **Pin nothing more, and let the graph name what it read (chosen).** Each
mapping ref carries the revision it was built from, so two graphs under one
`contextId` that differ say how. `explain` issues no cursor and no
`resultRef`, so nothing resumes or is handed off on a revision it did not
read.

### Decision

Option 3 with b. `ExplainReader` gains `getOrganization(ref, mode)`.
`organizedExplainReader(reader, sql)` serves it with
`observationOrganizations(sql, [ref], mode)`, and `explain` calls it after
`grantAllowsRow` with the opened context's identity mode, which is always
`latest` on the served paths (`identityRead` stays refused). The Worker's
`kogane.explain` passes `organizedExplainReader(evidenceReader, d1Executor)`
on `/api/agent/v1/explain` and `/mcp` alike. The grant, scope and budget
checks are unchanged, and so is the graph's schema
(`explanation-graph-v1`) and its node kinds. The organization contributes
ids and revisions only: a mapping's label and reason, the account entity or
instrument it maps to (which another source's account may share) and an
identifier's namespace, scope and value stay out of the graph.

### Consequences

- A served graph of a mapped observation has its `adopted-claim` and
  `identity-decision` nodes. Its shape changes for every existing ref that
  is organized; the owner approves the changed answer before this merges.
- Under `latest`, a mapping corrected between two calls in the same second
  changes the graph's refs and not its `contextId`, as it changes a `latest`
  query's rows and not that query's `contextId`
  ([agent API](../agent-api.md#explain-and-the-identity-read)).
- The levels are shown under `summary.read`, like the parse run beside them;
  no level checks `records.read`. Every served caller holds the whole-store
  grant (ADR 0084), so this changes nothing served today; a narrower grant
  would see its own row's mapping ids.
- A row outside the grant is refused before its organization is read, so its
  refusal and cost are an absent ref's.
- An `explain` call runs the organization read's statements for one row
  (the organization, the preferred instrument names, the account connection
  and the entity labels), of which it keeps only ids and revisions: the
  statements the detail route runs to organize the same row. That is one
  statement for a row no sealed run organizes and five for a mapped row with
  an instrument (the organization, the preferred names, the connection
  reviews, the entity's references and the connection reviews again), six
  when the entity holds a Vpass reference; each is keyed by the one row or
  its entity, and the connection reviews are capped at 64. They run at
  `depth: 1` too, where no organization node fits.

### Verification

- `services/app/test/explain-organization.test.ts`, over the served Worker on
  a synthetic store: agent HTTP and MCP answer the same graph for a mapped
  observation, its levels sit at depths 2 and 3, and its mapping refs equal
  the detail route's `organization` for the same row; `depth: 2` keeps the
  claims and cuts the decision; a correction moves the account ref to
  `@2` and `manual` while the `contextId` stays; no label, reason, entity or
  identifier value appears; a grant scoped to one source account sees that
  account's mapping, nothing of a second source account mapped onto the same
  entity, and that account's row answers exactly as an absent ref. With a
  second, hand-corrected source account on the shared entity, the scoped
  graph has the kinds, depths and organization refs of a graph whose entity
  has one account, and runs the same organization statements; the
  out-of-scope row runs none of them at depths 1, 2 and the default, like an
  absent ref. With the served reader's organization removed, the three
  served-shape tests fail.
- `packages/application/test/explain-propose.test.ts`: the levels' refs and
  depths, the mode they are read under, that labels, reasons, entities and
  identifier values stay out, and that a row outside the grant is refused
  before any organization read.

## Amendment: an overloaded store is asked again, and a failed read is logged by class (2026-12-05)

- Status: proposed
- Date: 2026-12-05
- Superseded in part by the
  [2026-12-25 amendment](#amendment-an-overloaded-read-is-repeated-once-2026-12-25):
  one repeat instead of two.

### Context

On 2026-12-05 around 05:30 UTC an agent's `kogane.balances.read` calls
answered `503 catalogue_read_failed` several times in a row. Earlier calls of
`kogane.observations.get` and `kogane.decisions.pending` had failed the same
way, and a few minutes later the same calls answered. The amendment of
2026-11-18 keeps the failure's text out of the answer and the log, so nothing
in the logs said why. CORE D1's query analytics and the processor's own log
did: in that window the processor tick failed with `errorKind: "overloaded"`,
and three of the reads had each spent about 2.4 s and 1.16 million rows on the
preferred-name query. D1 runs one database's queries one at a time and
refuses with "D1 DB is overloaded" when they queue too long or use too much
within 10 seconds. Its documentation asks a client to retry those errors
(code 7429) with exponential backoff and jitter. D1 retries a read-only query
by itself up to twice only for errors it calls retryable, such as a lost
connection, and does not list an overload among them. The preferred-name
query is made cheap in [#1807](https://github.com/risu729/kogane/pull/1807); a
busy tick can still overload CORE.

### Options considered

1. **Keep failing at once and keep the log silent.** The client retries by
   itself, but the next failure is as unexplained as this one.
2. **Retry every store failure.** A failure that is not load, such as a
   missing table or a bug, fails the same way again, only later.
3. **Retry only `overloaded`, and log one closed line per failed read
   (chosen).**

### Decision

Option 3. `catalogue` (`services/app/src/read.ts`), which runs every UI read
route, every read tool's read and every table check, repeats an operation that
fails with an error of class `overloaded`. It waits 500 ms and then 2,000 ms,
each plus up to half again at random, so at most 3.75 s in all. A refusal the
read raises (`HttpError`) is never repeated, and neither is any other failure.
Every caller of `catalogue` reads; the routes run after the Worker's GET/HEAD
guard and `kogane.reconcile.propose` is outside it. So repeating the whole
operation writes nothing twice. A `catalogue` nested in another (a table check
the request remembers, an evidence read inside a page read) repeats on its
own; once it fails, its `HttpError` passes through the outer `catalogue`
unrepeated, and a remembered check's failure is answered again, not asked
again.

A read that still fails answers `503 catalogue_read_failed` as before. It
also writes one `console.error` line:
`{"event":"catalogue_read_failed","errorName":…,"errorKind":…,"attempts":…}`.
`errorName` is the closed name of `packages/collection/src/error-name.ts`.
`errorKind` is the closed class of `packages/collection/src/error-kind.ts`:
`overloaded`, `network_lost`, `object_reset`, `timeout`, `limit_exceeded`, `d1`
or `other`. The class is moved there from the processor's alarm, which logs
the same classes. The error's message, which may carry SQL or provider text,
still reaches neither the answer, the log nor the audit record.

### Consequences

- A read that meets a short overload, such as a processor tick's burst,
  answers after a delay instead of failing. A longer overload fails after
  about 2.5 to 3.75 s more than before.
- A repeated read adds load to a store that is already busy, at most twice
  per read and only after a refusal.
- A `catalogue_read_failed` answer now has a log line that tells load
  (`overloaded`), a store or schema error (`d1`) and a bug (`other`) apart.
  The amendment of 2026-11-18 said `catalogue` cannot tell a store failure
  from a bug; the answer still does not, but the log does.

### Verification

`services/app/test/catalogue-retry.test.ts` checks four cases. An overloaded
read is repeated after waits within the backoff and then answers. An overload
that persists answers `503 catalogue_read_failed` after three attempts, with
exactly one closed log line that carries no part of the message. Another store
failure and a bug are not repeated, and each is logged with its class. A
raised refusal is answered at once without a log line.
`packages/collection/test/error-kind.test.ts` maps D1's documented error
messages to their classes. `services/app/test/agent-read-store-failure.test.ts`
still finds no failure text in any answer, log line or record.

## Amendment: one event kind, the trade-date basis, and a page (2026-12-24)

- Status: accepted (decided by an agent on merit, within the design of
  [ADR 0154](0154-own-transfer-auto-rule.md) and
  [ADR 0157](0157-trade-events.md) the owner approved on 2026-12-24)
- Date: 2026-12-24
- Tracking: [issue 549](https://github.com/risu729/kogane/issues/549)

### Context

Two rules now record events nobody confirmed one by one: transfers between the
owner's accounts and securities trades. The owner has to be able to see them
and take a wrong transfer back. `GET /api/v2/activity` and
`kogane.events.read` already answer recorded events with their legs, evidence
and decision, but a list of the transfers also held every card settlement, and
a trade was not listed at all: its leg is on the basis `trade-date`.

### Options considered

1. **A new route and tool for own transfers.** A second answer for rows the
   activity list already holds, and a third one for trades.
2. **The page reads the whole activity list and hides the other kinds.** Its
   pages would hold a varying number of transfers, and its counts would be
   wrong.
3. **One more filter and one more basis on the existing list (chosen).**

### Decision

1. `basis` also takes `trade-date`. The bases are still never mixed.
2. `kind` narrows the filtered list to one event kind (`ECONOMIC_EVENT_KINDS`).
   It is tested first, on the row the walk already holds, so a revision of
   another kind reads no leg. A kind that does not exist is
   `400 invalid_query` with `kind:format`; the tool's schema refuses it before.
   Cursors are bound to it. A filtered cursor issued before this change is
   refused with `cursor_mismatch`; it only has to be read from the start.
3. The page 振替・売買の記録 (`/activity`, `apps/web/src/pages/Activity.tsx`)
   lists one kind at a time: transfers with their two accounts and the amount,
   trades with the quantity bought or sold, each with links to the provider's
   own rows. It sorts within one page, says so when there are several, and adds
   nothing up. A transfer has a form that plans `economic-event.withdraw`; the
   confirmation page approves and commits it. A trade has none, because its rule
   follows the provider's list (ADR 0157).
4. Names of accounts and securities come from the first page of the identity
   lists. A row without a name there shows its id.

### Verification

`packages/read-model/test/events-filters.test.ts` (the filter against the
shipped list narrowed in memory),
`services/processor/test/events-filters-cost.test.ts` (the plan and the rows
read), `services/app/test/page-read-events-filters.test.ts` (route and tool
alike, the page's own check of the answer) and
`apps/web/test/activity.browser.test.ts`.

## Amendment: an overloaded read is repeated once (2026-12-25)

- Status: accepted (owner, 2026-12-25 12:05 UTC)
- Date: 2026-12-25

### Context

On 2026-12-25 between 06:53 and 06:56 UTC a run of MCP calls read about 290
million rows of CORE in four minutes. 51 UI and MCP reads of that day failed as
`overloaded`, most of them in these minutes, and lanes of the 06:50 Processor
tick failed too. Each of those calls counted whole relations first, which
[#2302](https://github.com/risu729/kogane/pull/2302) removed. The repeats made
it worse: `catalogue` runs the whole operation again, the statements that had
already answered included, so one call could read its rows three times, and most
when the store was busiest. On the five days before, 0 to 6 reads a day failed
this way.

### Options considered

1. Keep two repeats, after 0.5 and 2 s.
2. **One repeat, after 2 to 3 s (chosen).** D1 judges its load over 10 seconds,
   so the later repeat has the better chance; neither is sure to pass.
3. Repeat only the statement that was refused. It would touch about 70 read
   paths, for little gain once the opening counts are gone.
4. Refuse expensive MCP reads by a limit. It would refuse the owner's own
   questions.

### Decision

Option 2: `OVERLOADED_READ_RETRY_DELAYS_MS` is one wait of 2,000 ms plus up to
half again at random. What is repeated, the answer and the log line are
unchanged; `attempts` is now at most 2. The owner's daily check of production, a
scheduled agent task outside this repository, reports a day in which CORE read
more than 700 million rows or more than 10 reads failed as overloaded.

### Consequences

- A read adds at most one more run of itself to a busy store.
- An overload that only the second repeat would have outlasted now fails.
- A read that fails does so 2 to 3 s and one run after the first refusal, not
  2.5 to 3.75 s and two runs.

### Verification

`services/app/test/catalogue-retry.test.ts`: an overloaded read answers on its
second run after a wait within the bounds, and a lasting overload answers `503`
after two runs with one closed log line.
