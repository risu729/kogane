# Evidence browser

The current local frontend has Japanese navigation, responsive layouts,
explicit connection/data classification, and an isolated synthetic preview.
See [Frontend foundation](frontend.md) for the adopted stack, commands, and
the production API handoff. A separate D1/R2 reader is implemented in
`services/app` and deployed behind the existing WARP access policy.
Authenticated live verification remains pending. See
[Production evidence browser](production-evidence-browser.md).

A read-only web view over layers A and B — raw evidence and observations,
nothing above them. Its purpose is narrow: let a human check what a parser
produced against the exact bytes it produced them from, and walk the
provenance chain in both directions.

It is implemented in the observation-pipeline proof of concept
(`experiments/observation-pipeline-local`): a read-only JSON API in
`src/api.ts` over the
queries in `src/queries.ts`, and a React client in `apps/web` that renders it,
served together by `bun src/serve.ts`. This document records what it is for,
the rules that keep it small, what the code enforces today, and what is
still open.

## Where it sits in the roadmap

`docs/roadmap.md` carries it under "Operator tooling — Evidence Browser".
It is not a numbered phase, because it is not a data layer: it spans
phases 2 and 3 and would be deleted without data loss. The MVP cut in the
same document was narrowed to admit it — the exclusion that read "any UI"
now reads "the product UI" — and that narrowing is stated there
deliberately rather than quietly.

This document is the other half of that decision: the boundary written as
rules, so that a request to widen it can be refused by reference rather
than by argument.

Admitting the browser costs three things, and the rules exist because of
them:

- It is code that produces no data. Every change to the layer A or layer B
  schema breaks it, and fixing it is work that does not move phase 3
  forward. The reward table below is the first concrete instance.
- It renders real financial data, so it has to be protected as carefully
  as the ingestion API, and for the rest of its life.
- It invites drift. "Just add a chart", "just let me fix that one row",
  "just show me net worth" are each small, and each one turns the operator
  tool into the product UI a phase early.

## Why it earns its place during phases 2 and 3

`docs/design.md` makes a strong claim: A to B is as deterministic as
possible, parsers record `parser_name` / `parser_version` on every
observation, and re-parsing all historical evidence with a newer parser,
superseding prior observations, is a first-class operation from day one.
An operation nobody can inspect is an operation nobody trusts. Without a
way to see the old parse run's rows next to the new one's, "re-parse
everything" is a button no one will press on real data.

The same argument applies to writing the first parser at all. A parser is
a claim that a specific byte range in a specific artifact means a specific
typed value. Verifying that claim requires holding both ends at once: the
observation and the bytes. Reading rows out of `bun src/parse.ts` output and
opening the raw JSON in an editor does this badly, one row at a time, with
the mapping held in the operator's head. Tests pin the cases someone
already thought of; the browser is how the unthought-of cases are found —
a currency the parser silently treated as JPY, a metric that is
provider-reported rather than derived, a date that is `observed_at` and
not `as_of`.

`docs/research/observation-pipeline-poc.md` records eight defects an adversarial
review found in the first implementation, and every one of them failed
silently and in the direction of looking correct. That is the argument in
one line. The cost of getting layer B wrong is not lost data — evidence is
immutable, and a wrong parser can be superseded — it is that the error
stays invisible until a derived figure looks wrong three phases later.
This is the cheapest phase in which to look.

## Rules

The boundary is written as rules, not intentions:

1. It reads layers A and B only. No table above `parse_runs` and the
   observation tables is queried, because when the interpretation and
   derived layers exist they are not this tool's business. That none of
   them exists yet is the weaker reason, and it expires.
2. The request handler writes nothing. No query in `src/queries.ts` is an
   `INSERT`, `UPDATE` or `DELETE`, and any method other than `GET` or
   `HEAD` is refused with 405 before routing. What that does and does not
   cover is stated exactly under "Read-only, precisely" below.
3. It stores nothing. Every "current" or "latest" view is computed by SQL
   on the request that asks for it. No cache, no materialized view, no
   snapshot table.
4. Deleting it loses no data. If `src/api.ts`, `src/queries.ts`, `src/serve.ts`
   and `apps/web` were removed, the pipeline, the store, and every observation
   would be unchanged. The money module the client re-exports is
   `packages/parsers/src/money.ts`, which the parsers own. That is the test of
   whether it has stayed a tool.
5. It records no interpretation. Identity, links, classification, and
   every derived figure remain out of scope exactly as `docs/roadmap.md`
   says. The positions page does pair valuations with positions in order
   to lay the page out; that pairing is named below, is made at display
   time, and is never stored.

## The read model

The pages below are implemented and covered by the 42 tests in
`test/api.test.ts` and the real-browser tests in `test/browser.test.ts`,
beside the rest of the PoC's suite. Against the demo store that
`bun src/demo.ts` builds — 3 sources, 11 artifacts, 11 parse runs, 49
observations — they render the whole dataset.

Every page reads exactly one endpoint and holds nothing that response did
not carry. The endpoints mirror the page URLs under `/api`, with `/`
reading `/api/overview`.

### Metadata — `/api/meta`

The first request of every session. It names the connection (`source.kind`,
`source.classification`) and advertises explicit, versioned `capabilities`
(`contractVersion: "observation-api-v1"`, `measureViews`, `identityReadModes`,
`paginationVersion`, `collectionFilters`, `organizedDisplay`,
`financialProducts`, `evidenceHistory`, plus `readOnly`, `rawEvidence`,
`liveCollectors`). The connection name is a label; the client switches every
behaviour on the capabilities, so the local store, the local synthetic snapshot
adapter, and the production Worker are told apart by what they implement, not by
what they are called. The full table is in
[frontend.md](frontend.md#api-metadata-and-capabilities).

Beside the capabilities the production Worker reports two advisory fields,
neither a capability nor a freshness claim: `parsingHealth` (registered parse
jobs pending, running or failed) and `globalPassEmptyMonths` (GLOBAL PASS months
whose current empty capture supersedes an older capture with rows; identifiers
only, see
[read model](read-model.md#card-snapshot-currentness-and-current-card-usage)).
The web app shows each as a notice; the local store omits both.

The schema for this object and for the query parameters each capability unlocks
lives once, in `packages/observation-shared/src/api-schema.ts`. The local
server's parameter rejection, the production Worker's, the response validator,
and the client's request builder all derive from it. This local server
advertises no list capability, so it answers 400 to any query parameter; that is
the contract, not an omission.
`packages/observation-shared/test-support/api-conformance.ts` holds the checks
every implementation must pass; `test/api-conformance.test.ts` runs them here
and `services/app/test/conformance.test.ts` runs the same module against the
demo and the production Worker under workerd.

`identityReadModes` also unlocks `?identityRead=latest|as-recorded` on the
organized lists and on `/api/identity/*` (production only): `latest` reads
the current mapping revisions, `as-recorded` the revisions the sealed
identity run pinned, and every such response carries an
`interpretationContext` naming the mode and the releases it was computed
under: the releases of the rows the page returns (a position's valuations
included), never of the row a list reads past its 500 to say it is
truncated. `snapshot` is refused as `unsupported_semantics` until that contract
exists. See [decision-log.md](decision-log.md).

Capabilities are not authorization. The production Worker verifies the
Access JWT, returns closed responses on failure, and marks every response
`no-store` before any capability is read or served. Deploy order for a
capability change is schema (this shared module) → server → client, and each
server can be rolled back independently because the client reads what the
running server advertises. Verified locally with synthetic fixtures only.

### Overview — `/`

Row counts for nine of the twelve tables `schema.sql` defines (`COUNTED_TABLES`
in `src/queries.ts`: sources, fetch runs, raw objects, artifacts, parse runs
and the four observation tables; the store also applies four tables from
shared CORE migrations, which are not counted), the source registry
with artifact counts, every fetch run, and every parse run with its parser
and version, status, warning count, and whether it is current or
superseded. Answers: what is in here, where did it come from, and which
parser versions are live. On the central store the route's default is a
summary that collapses the run lists by status, so the page asks for
`/api/overview?detail=full`; the local store takes no parameter and answers
in full ([ADR 0123](adr/0123-summary-detail-for-large-reads.md), amendment
of 2026-11-19).

### Transactions — `/transactions`

Every current transaction observation with its source, account, `as_of`,
formatted amount, currency, description, counterparty, `external_id`, and
the parser that produced it. "Current" is membership in the publication
projection `published_parse_runs` (`docs/publication-gate.md`; before it,
`superseded_by_parse_run_id IS NULL AND status = 'ok'` on the parse run),
which is the rule every current view uses. The page states in place
that `external_id` is what the provider said and not a logical identity: a
pending row and its posted row are related by a link, never by an update
(`docs/design.md`).

The table sorts and filters in the browser, over the rows the endpoint
already returned. Neither is a query, so neither can change which
observations count as current — and neither bounds the response, which is
a separate gap, recorded under the open questions.

### Balances — `/balances`

Two tables. The first is the latest observation per
`(source, source_account, metric, instrument)`, computed by a
`ROW_NUMBER()` window function over current rows on each request. The
second is the full history, rows from superseded parse runs included and
marked.

The ranking rule inside that window function has to be stated, because it
mixes two timestamps `docs/design.md` keeps distinct:

```sql
ROW_NUMBER() OVER (
  PARTITION BY fa.source_id, b.source_account, b.metric, b.instrument
  ORDER BY COALESCE(b.as_of, b.observed_at, '') DESC, b.id DESC
)
```

`as_of` is the point in time a value describes; `observed_at` is when the
source displayed it. A row that has only `observed_at` is ranked against a
row that has `as_of` as though the two were the same kind of time, and
when neither is present the winner is decided by `b.id DESC`, which is
insertion order. "Latest" is therefore a display convenience, not a claim
about which measurement is the most recent one. No parser in the PoC sets
`observed_at` yet (`RESULTS.md`), so the fallback is currently
unexercised, which is exactly when the rule is cheapest to write down.

The history table marks supersession and nothing else: its lineage column
reports whether a row's parse run was superseded, not whether it
succeeded.

A balance is a measurement, so each metric an institution reports is its
own row; nothing is collapsed into one number per account.

On the central store the route's default is a summary of both lists (the
first lines of each, under 8 KB a page), so the page asks for
`/api/balances?detail=full`; the local store takes no `detail` and answers
in full ([ADR 0123](adr/0123-summary-detail-for-large-reads.md), amendment
of 2026-11-20).

### Positions — `/positions`

Each current position with its quantity as a decimal string and an
explicit scale, followed by the provider-reported valuations for the same
(source, account, security), each in the currency the provider stated.
Answers: what does the broker say we hold, and what does the broker say it
is worth. Kogane's own computed valuation is a derived layer and does not
appear.

This page performs the browser's one interpretive act, and it is worth
naming as such rather than presenting the pairing as a fact the data
carries. `positionsWithValuations` in `src/queries.ts` buckets valuation
observations by `(source_id, source_account, subject)` and looks each
position up under `(source_id, source_account, security_code)` — an exact
string match between two observation kinds' provider labels, made on the
request that renders the page. It is defensible: it stays inside one
source, matches on the provider's own identifiers, stores nothing, and
every row it shows stays individually linked to its own observation page.
It is still a decision the data does not carry. The page says so in place,
and when a position has no match it says that too ("No provider-reported
valuation observation matches this position"), which is an assertion about
the match rule, not about the provider.

The client groups the figures it is given by the currency the provider
stated, and says on the page that two currencies are two claims rather
than two views of one number. That is layout arguing for the rule below
that nothing is ever summed; it is not a second interpretive act.

Nothing about the pairing is stored and no link is recorded, so
`docs/roadmap.md`'s summary — that the browser interprets nothing and
stores nothing — holds of the data. It is the page layout that makes the
claim, and it lasts exactly as long as the response.

Phase 6 is where this belongs permanently: `observation_links` with
relation, method, and confidence (`docs/design.md`, `docs/roadmap.md`),
not a match made while a page is being assembled.

### Observation detail — `/observations/<kind>/<id>`

Every stored column, the formatted amount, `extra_json` pretty-printed,
and the provenance walk described below. Answers: what exactly is this
row, and where did it come from.

### Artifacts — `/artifacts` and `/artifacts/<id>`

The index lists one row per retrieved thing with source, dataset, MIME
type, `fetched_at`, short SHA-256, parse-run count, per-kind observation
counts, and a link to the bytes. The detail page shows the artifact's full
layer-A record and then every parse run over those bytes, superseded ones
included, each with its observations normalized to a common display shape.
This is where a re-parse is compared against what it replaced.

### Raw bytes — `/api/raw/<sha256>`

The stored bytes, verbatim, with the digest echoed in an `x-kogane-sha256`
header. The path is validated as a 64-hex digest before anything is read,
and the response is deliberately inert — see "Raw evidence is served
inert" below. Answers the only question that ultimately matters: what did
the source actually send.

It is the one route the client links to rather than reads. Nothing fetches
these bytes into the page, because the protection below only holds for a
document the browser itself navigated to.

### Four of phase 3's five observation tables

`docs/roadmap.md` phase 3 lists five observation tables:
`transaction_observations`, `balance_observations`,
`position_observations`, `valuation_observations`, and
`reward_observations`. The PoC's `schema.sql` defines the first four, and
the browser covers those four: the kind whitelist, the counted tables, the
per-artifact counts, and the parse-run normalizer in `src/queries.ts` each
enumerate them by name, and the client enumerates them again in
`apps/web/src/router.tsx` and in the response types it restates in
`apps/web/src/api.ts`.

Rewards are therefore not one missing page. Adding the table means
touching the whitelist, the count list, the artifact index, the
normalizer, the client's own kind list, and adding a page — the first
concrete instance of the cost stated at the top of this document, that
this is code which produces no data and which every schema change breaks.
Splitting the browser into an API and a client made that list longer, not
shorter. It is a reason to keep the browser small, not a reason to leave
the gap unstated; the exit criteria below are written with it in mind.

## Provenance as the central interaction

The observation detail page renders one chain:

```text
observation (raw_locator)
  -> parse run   (parser_name@parser_version, parsed_at, status,
                  warnings, error, superseded_by)
  -> fetch artifact (source, dataset, url, mime, fetched_at)
  -> raw object  (sha256, size, content_type, link to the bytes)
  -> fetch run   (tool, external_run_id, status, started_at, completed_at)
```

Every link in it is load-bearing. Drop the raw locator and the operator
knows which file but not which part of it. Drop the parser version and a
wrong value cannot be attributed to a parser generation. Drop the artifact
and the same bytes cannot be found under a different fetch. Drop the raw
object and the tool asserts provenance it cannot show. Drop the fetch run
and there is no answer to "was this from the run that half failed". A
chain with a gap in it is not evidence; it is a claim.

The chain is navigable in both directions: from an observation down to the
bytes, and from an artifact up to every observation any parser version
ever derived from it.

## How it is built

The browser is a read-only JSON API and a client that renders it, not a
server that renders HTML. It was the other thing until recently: one
1,164-line module that ran the SQL, formatted the amounts, and
concatenated the markup inside the same functions.

The reason for the change is the section above. The provenance walk and
the artifact page are the two screens that justify this tool existing, and
both are trees of heterogeneous records — an artifact holding every parse
run over it, each holding observations of four different shapes; an
observation holding a chain of four further records that share almost no
columns. As
string concatenation each of those was a function that had to know the
shape of the data and the shape of the markup at once. As components each
shape is named once and reused wherever it appears. The flat tables were
fine either way; the trees were not.

The pieces:

- `src/queries.ts` — every read query. The "current" predicate (`CURRENT`:
  membership in `published_parse_runs` and the dataset's eligibility scope) is a
  single constant applied by each current-state view rather than a phrase
  repeated per route. The SQL was carried over verbatim from the module it
  replaced, including the source-qualified keys described below.
- `packages/parsers/src/money.ts` — the minor-unit table, `formatAmount` and
  `amountSign`. It imports no runtime API, so the same module runs on Bun, on
  Workers, and in the browser. `packages/parsers/src/parsers/util.ts`
  re-exports `minorUnitExponent` from it, and `apps/web/src/money.ts`
  re-exports it beside `formatDecimal`, the client's one display format for
  an exact decimal (kept out of the parser digest closure), which keeps
  "nothing in the client formats an amount outside src/money.ts" enforceable
  by grep.
- `src/api.ts` — a Hono app. Every route it defines is a GET, and any
  method other than GET or HEAD is refused before routing.
- `src/serve.ts` — the Bun entry point: binds loopback only, serves the
  built client, and falls back to `index.html` so that client routes
  deep-link.
- `apps/web` — a React client built by Vite: a hand-written pushState router
  (`apps/web/src/router.tsx`, so there is no routing dependency), a typed fetch
  layer (`apps/web/src/api.ts`), shared presentational components
  (`apps/web/src/ui.tsx`), one page per route under `apps/web/src/pages/`, and
  plain stylesheets whose colours are custom properties in
  `apps/web/src/styles/tokens.css`, which declares a light colour scheme only
  ([frontend](frontend.md#design-tokens-and-stylesheet-layout)).

Hono is the choice because the same app object runs on Bun now and on Cloudflare
Workers later, which is where the rest of Kogane already lives
(`services/collector-sbi-securities`, `services/collector-vpass`). Only the
store binding and the way static files are served differ between the two, which
is what makes the deployment shape below a bounded piece of work rather than a
rewrite.

Dependencies are counted rather than assumed: Hono, React, TanStack Query
for fetching, TanStack Table for the sortable transaction list, with Vite
and Playwright as dev dependencies. There is no component library, no CSS
framework, no icon pack, and no chart library. The last of those is a rule
below, and keeping it out of `package.json` is what makes adding one a
decision someone has to defend rather than an import.

What the split buys: the queries are testable without rendering anything —
`test/api.test.ts` drives them through the app object, with no browser
involved — and one money module means the parser that writes an amount and
the page that displays it cannot drift apart about what a minor unit is.

What it costs: the client restates every response shape in `apps/web/src/api.ts`
rather than importing it, because `src/queries.ts` reaches `bun:sqlite`
through `src/store.ts` and that has no business in a browser bundle. A
column added to an observation table now lands in `src/queries.ts`, in
that file, and in whichever page reads it. That is the cost stated at the
top of this document — code that produces no data, which every schema
change breaks — made slightly larger.

## What the code enforces

The following is implemented in `src/queries.ts`, `src/api.ts` and the
client under `apps/web`, rather than left to care. Most of it is asserted in
`test/api.test.ts` or in `test/browser.test.ts`, which drives a real
Chromium. Two of the rules below carried over into the code but lost their
tests in the rebuild, and each says so in place.

### Read-only, precisely

Two different claims get made under this word, and only the narrower one
is true today.

What holds: the request handler writes nothing. No query in `src/queries.ts` is
an `INSERT`, `UPDATE` or `DELETE`, and the first middleware in `src/api.ts`
refuses any method other than `GET` or `HEAD` with 405 (and `Allow: GET, HEAD`)
before any route runs, so a write could not reach a handler even if one were
added carelessly later. `test/api.test.ts` asserts that, and the `Allow` header,
for POST, PUT, PATCH and DELETE.

What does not: the process is not read-only. The entrypoint calls the same
`openStore()` as the ingesting and parsing tools, and `openStore()`
(`src/store.ts`) creates the state directory, opens the database with
`create: true`, and executes `schema.sql`. Pointed at a directory with no
store in it, `bun src/serve.ts` creates an empty one rather than failing.

So the accurate statement is that the handler cannot write, not that the
process cannot. Opening the connection read-only in `src/serve.ts` would
close the gap locally, and a read-only D1 binding would close it in
the deployed shape. Neither is done; both are in the open questions.

### The one explicit POST boundary (A09)

The deployed Worker (`services/app`) gained exactly one non-GET path set:
`POST /api/command/v1/{plan,simulate,approve,commit,operation}`
([change-lifecycle.md](change-lifecycle.md)). It is not a relaxation of the
boundary above — outside the Worker's POST route families (`/api/command/v1/*`,
`/api/agent/v1/*` and `/mcp`, and `/api/ops/v1/*`), every request that is not
`GET` or `HEAD` is still `405`, with `Allow: GET, HEAD`
([production evidence browser](production-evidence-browser.md#methods)), and
`test/command-api.test.ts` asserts that for `/api/meta` and
`/api/evidence/v1/meta` while the command flag is on.

Three properties hold on that path set:

- It is closed by default. `COMMANDS_ENABLED` must be exactly `"true"`;
  anything else answers `403 commands_disabled`, and `/api/meta` advertises
  `commands: false`.
- The Access JWT is verified first and its `sub` is the actor. No request body
  or client header names the principal. Authentication is not authorization: the
  subject is then graded against two allow-lists. The human operator
  (`OPERATOR_SUBJECTS`) holds every command; an agent (`AGENT_GRANTS`) may plan
  and simulate, and its `approve`/`commit` is `403 approval_required`; a subject
  in **neither** list holds nothing and gets `403 subject_not_granted`. With
  both lists empty nothing can be approved or committed until a deployment names
  its operator; the committed configuration names one in `OPERATOR_SUBJECTS` and
  leaves `AGENT_GRANTS` empty (`services/app/wrangler.jsonc`). While either list
  is present but unreadable every command answers `503 grants_misconfigured`
  rather than falling back to a default role
  ([change-lifecycle.md](change-lifecycle.md), "Grants").
- **This Worker still writes nothing.** It forwards the verified actor to the
  observation pipeline over the `PIPELINE` service binding, which stays the
  single writer of the decision, approval, receipt and outbox tables. With no
  such binding the path answers `503 command_executor_unavailable` rather than
  falling back to its own D1 binding.

### Supersession is visible, not destructive

Current views require the parse run to be the published run of its artifact
and parser (`published_parse_runs`, moved by `publishParseRun` together with
the supersession below; `docs/publication-gate.md`). Before the gate they
required `superseded_by_parse_run_id IS NULL` and
`status = 'ok'` on the parse run. The status test was not redundant: only a
successful run ever supersedes anything (`src/store.ts`), so an error run
is never superseded, and checking supersession alone would leave it
current. In the current pipeline an error parse run is written on its own
with no observations (`src/parse.ts`), so the test excludes no row today.
It is there because the row it would exclude is exactly the kind that must
never appear in a current view.

Superseded rows stay reachable, marked, through the artifact page and the
observation detail page. No observation row is ever hidden by deletion.
`test/browser.test.ts` asserts both halves end to end: it supersedes a
parse run, then checks in a real browser that the retired row is absent
from the transaction list and present, and marked, on the artifact page.

### The source is part of every key

`source_account` is only the provider's own label and carries no
institution identity: two sources can both call an account "main", and
numeric TSE security codes are shared across every Japanese broker. The
balance partition key, the position ordering, and the valuation bucket key
in `src/queries.ts` therefore all include `fetch_artifacts.source_id`, and
the transaction and position views show the source as a column.

`test/api.test.ts` builds exactly that collision — two sources both
calling an account "main" — and asserts that both survive the
latest-balance view. The assertion was briefly lost: it lived in
`test/ui.test.ts`, the SQL survived the rebuild verbatim and the test did
not, and for a while the invariant was in the code and out of the suite.
That gap was found by mutating the partition key and watching the suite
stay green, which is the only reliable way to notice it.

### Raw evidence is served inert

Stored evidence can be attacker-authored HTML — layer A holds HTML by
design (`docs/design.md`, `docs/collection.md`) — and rendered inline in
this origin it could read every other page of the browser, which is the
whole dataset. The bytes still go out verbatim, because they are the
evidence, but the response is not an active document:
`Content-Security-Policy: sandbox` denies it an origin and scripting, and
`X-Content-Type-Options: nosniff` stops the browser inferring a type the
source never declared. The disposition stays `inline`, so an operator can
read a JSON or CSV artifact in place; `sandbox` is what makes that safe.

The stored content type is itself provider-derived and reaches a response
header, so it is validated as printable ASCII first and replaced with
`application/octet-stream` otherwise. A CR or LF in it would otherwise
split the response or throw out of the handler. `test/api.test.ts` stores
a content type containing CRLF and asserts that neither an injected header
nor a 500 results.

`test/api.test.ts` does assert the rest of this rule: that the bytes come
back byte for byte, hashing to the digest in the URL, and that they carry
`sandbox`, `nosniff` and `inline`.

### Provider text reaches the page as text

Descriptions, counterparty names, security names, and `extra_json` were
written by an institution, not by us. React escapes every string it
interpolates, and `dangerouslySetInnerHTML` is used nowhere in `apps/web`
(only a comment in `apps/web/src/ui.tsx` names it) —
that pair is the whole of the argument, which is why it is worth keeping
greppable. `test/browser.test.ts` plants a description containing
`<script>window.__xss = true</script>`, loads the transaction list in a
real Chromium, and asserts both that the global was never set and that the
text is on the page verbatim.

An earlier version of this document made a stronger claim: that the
rendered pages carried no client-side JavaScript, so there was nothing on
them that could act on injected text at all. That claim is no longer true
and the argument that rested on it has to go with it. There is a
JavaScript bundle now, it holds the current view's response in memory, and
an escaping mistake would have a richer environment to act in than it
would have had before. What replaces it is narrower: the bundle is our own
code, built from `apps/web` at build time, and provider bytes reach it only as
JSON data that is only ever rendered as text.

The provider's bytes themselves are covered by the rule above rather than
by this one, and that rule is unaffected by any of this:
`/api/raw/<sha256>` serves captured evidence under
`Content-Security-Policy: sandbox` and `X-Content-Type-Options: nosniff`,
so an HTML artifact cannot execute in this origin however it was authored.
The client links to that route and never fetches it.

### Money is formatted without float arithmetic

`formatAmount` lives in `packages/parsers/src/money.ts` and is imported by the
parsers, the API and the client alike. It widens minor units with `BigInt` and
formats by string manipulation. A value that is not an integer is printed as
stored rather than rounded; an instrument with no known minor-unit exponent is
labelled rather than guessed; a `NULL` `amount_minor` falls back to the stored
decimal string verbatim. `Intl.NumberFormat` is used nowhere, because it takes a
Number: the convenient call is the lossy one.

The limit is upstream of the formatter, and worth stating precisely.
`bun:sqlite` returns an INTEGER column as a JS number, so an `amount_minor`
beyond 2^53 would already be lossy before formatting reached it, and the
JSON response carries whatever that read produced. `formatAmount` also
accepts a string or a `bigint` and is exact for both — `test/api.test.ts`
asserts `9007199254740993` through each — but nothing on the read path
supplies either today. The claim to make is that formatting introduces no
error, not that the read path is exact at any magnitude. No fiat figure
this system will meet is near that bound.

### No monetary total, anywhere

Nothing is summed across rows and nothing is converted between
currencies. A JPY figure and a USD figure sit side by side, each labelled
with the currency the provider stated. Row counts are the only aggregate
the browser computes at all: `COUNT(*)` per table on the overview, and
per-kind observation counts per artifact on the artifact index. Counting
rows is not a claim about money. The client adds nothing to that — it
counts rows it was handed, and no component multiplies, divides or sums an
amount.

### The kind in a URL selects a table through a closed map

The observation kind in `/api/observations/<kind>/<id>` is the only place
a table name is chosen from request input, and it is mapped through
`OBSERVATION_TABLES` in `src/queries.ts`, a closed whitelist of four
literal names; an unknown kind is a 404. Ids are accepted only as digits
and only as safe integers, and `test/api.test.ts` asserts that `1e3`,
`0x10`, `1.5`, `-1`, `%201` and `abc` are each refused rather than
coerced. The request text itself never reaches SQL. The client applies the
same two rules in `apps/web/src/router.tsx` before it asks, but that is a
convenience: the API validates independently of anything the client did.

### The local server is loopback-only

`bun src/serve.ts` binds `hostname: "127.0.0.1"` (port 8787 unless `PORT`
says otherwise). It has no authentication of any kind, and the exit
criteria below ask for real captures to be read through it, so binding all
interfaces would put real financial data on whatever network the machine
is attached to. Loopback is the whole of the local protection: it must
never be run behind a port forward or on a shared interface, and it is not
a substitute for the access control a deployed instance needs.

`mise run //apps/web:dev` is a second surface with the same store behind it:
Vite serves the client on port 5173 and proxies `/api` to the same server. Vite
binds localhost unless it is passed `--host`, so the default is right; passing
`--host` would expose the whole dataset on the network and must not be done.

## Deployment shape

The local Bun server is a stand-in. The deployed shape is a Worker with a
D1 binding and an R2 binding, serving the same routes, with the built
client as static assets. Moving it is real work, and the work is worth
counting rather than describing as a store swap:

- What carries over: the Hono app object itself, which is the reason Hono
  is there; the routing; the SQL; and the whole client, which only ever
  talks to `/api` and does not know what is behind it. The SQL is written
  to stay valid on D1 and has not been run there (`RESULTS.md`).
- What does not: the query layer is synchronous. Every function in
  `src/queries.ts` calls `bun:sqlite` synchronously and returns rows, not
  promises. D1 and R2 are Promise-based, so each of those functions
  becomes `async` and each of its call sites in `src/api.ts` becomes
  awaited. `readRawObject` reads the filesystem synchronously and becomes
  an R2 `get`. `src/serve.ts` does not move at all: static assets are
  configuration on a Worker, not code. Neither does `openStore()` — it
  reads `schema.sql` from disk and executes DDL, and a Worker has no
  filesystem.

The deployed Worker (`services/app`) does not run
`src/queries.ts`. Its reads go through the explicit read repository in
`packages/read-model` (`src/observations.ts` binds it to D1): one named
method per query, typed filter inputs, and SQL that names the sealed
`observation_*` views it reads. Until PR-04 the Worker reused the PoC's SQL
shape through an adapter that rewrote table names with a regular expression
and stripped the trailing `LIMIT`; that adapter is gone, and a parity test
holds the new reader to the old results. See [Read model](read-model.md)
for the named concepts, per-query filter and grouping order, and the rule
that no code rewrites SQL strings.

This surface renders real financial data, and its API hands the same data
as JSON to anything that can reach it. It must never be publicly
reachable. Cloudflare Access in front of the Worker is a better fit than
the ingestion API's bearer token, because a bearer token cannot be typed
into a browser and ends up in a URL or an extension if you try. Whichever
is chosen, the requirement is the same: no unauthenticated path, and no
route excluded from the check.

### A trap worth knowing before the client is deployed

Workers static assets with `not_found_handling: "single-page-application"`
is the natural configuration for this client, and it has one documented
behaviour that would break the most important route here.

With a Worker script, `assets.not_found_handling` configured, and a
compatibility date of 2025-04-01 or later (which selects
`assets_navigation_prefers_asset_serving`), a _navigation request_ — one
carrying the `Sec-Fetch-Mode: navigate` header, which browsers attach when
a URL is typed or followed into the address bar — does not invoke the
Worker at all. It is answered from the asset store, which under
`single-page-application` means `index.html` with a 200. Cloudflare
documents the consequence in as many words: `fetch("/api/date")` from the
client reaches the Worker and returns the API response, while navigating
to `/api/date` in the browser returns the HTML file.

Here that route is `/api/raw/<sha256>`, and pasting one into the address
bar is exactly what an operator does with it. Under the default
configuration they would be served the client shell with a 200 instead of
the evidence — a failure that looks like a working page rather than like
an error, which is the worst shape a failure can take in this particular
tool.

The fix is to route the API paths to the Worker explicitly, which also
opts those paths out of the `Sec-Fetch-Mode` heuristic:

```jsonc
{
  "main": "./src/worker.ts",
  "assets": {
    "directory": "./web/dist/",
    "not_found_handling": "single-page-application",
    "binding": "ASSETS",
    "run_worker_first": ["/api/*"],
  },
}
```

An array of route patterns for `run_worker_first` needs Wrangler 4.20.0 or
later. The App Worker's config (`services/app/wrangler.jsonc`) sets
`run_worker_first: true` instead, so every request, navigations included,
reaches the Worker first; its assets directory is
`../../apps/web/dist-production`.

## The agent API and the shared query service

The Worker also serves a small, default-off agent API and one shared query
route, both of which run the application service in `packages/application`
rather than a second implementation. See [Agent API](agent-api.md) for the
grants, tools, result contract, error codes and prompt-injection rules; the
deployment facts are:

- `POST /api/agent/v1/{capabilities,context.open,financial.query,explain,reconcile.propose}`,
  `POST /api/agent/v1/purchases.explain` while card purchase recognition is
  served, and `POST /mcp` are one of the Worker's non-GET allow-lists (the
  others are the change lifecycle's `/api/command/v1/*` and the `/api/ops/v1/*`
  operations and schedules routes). Each is registered explicitly in
  `src/worker.ts` before the GET-only check, behind the same `auth.ts` gate as
  every read route, with bounded bodies, `no-store` and the same closed 401/403
  answers. Everything outside them is refused with 405 and `Allow: GET, HEAD`; a
  method other than POST on one of their POST routes is 405 with `Allow: POST`,
  except `GET` and `HEAD` on an operations acceptance route, which are its 404
  ([methods](production-evidence-browser.md#methods)).
- The principal on both is the subject `authenticate` returned; no route reads
  an actor from a request body or a header.
- Since [ADR 0084](adr/0084-mcp-operator-authority-without-delegation.md)
  there is no agent grant table: every caller the Access gate proved reads
  the whole store on the agent routes, and the local synthetic snapshot
  adapter never serves them at all. The change lifecycle's `AGENT_GRANTS` and
  `OPERATOR_SUBJECTS` grade only the UI's command and operations routes; both
  are allow-lists, so neither grants anything by being absent.
- The agent API's only write is a relation _proposal_: one
  `decision_revisions` row of kind `propose` and one `entity_relations` row
  with status `proposed` (migration 0029). No reader adopts a proposed
  relation, so the rule below — the browser does not edit, correct or
  annotate anything visible — still holds for every figure it shows.
- `GET /api/v2/query` runs the same service for the human UI under the reader
  authority the browser already has over its GET routes, so the Overview
  page's summary counts and an agent's `coverage` answer are one computation.

## What it deliberately does not do

Each of these belongs to a later phase, and each would be a phase-boundary
violation here:

- No editing, correcting, or annotating anything visible. Layer A and layer B
  rows are append-only; corrections live in layer C, which does not exist
  yet. The agent API's proposals are inert claims that no read adopts, and
  accepting one is a human operator path this service does not have.
- No classification or categorization (phase 16, and always as a recorded
  interpretation).
- No reconciliation, no pending-to-posted matching, no duplicate detection
  (phase 6, via `observation_links`).
- No net worth, no totals, no aggregation across accounts or currencies
  (phases 11 to 13).
- No chart library. The page 損益の推移 is the only one with charts (the owner
  asked for them on 2026-12-25): a small SVG component,
  `apps/web/src/line-chart.tsx`, draws amounts of one unit over dates, and every
  figure it draws is also in a table on the page, where it can be traced.
- No cross-source identity. `source_account` is shown as the provider
  wrote it, under its own source. Canonical accounts are phase 4.

## Exit criteria

The browser has done its job for phases 2 and 3 when:

- Every parser shipped in phase 3 has had its output read against the raw
  bytes for at least one real artifact per dataset, and the discrepancies
  found that way are either fixed or recorded. A reward parser would need
  the reward table and the browser's four-kind enumeration extended first,
  so until then this criterion covers the four kinds that exist.
- A version bump has been performed on a real parser and the old and new
  parse runs compared on the artifact page — that is, "re-parse
  everything" has been exercised, not merely implemented.
- The provenance walk resolves to servable bytes for every observation
  kind the browser covers.
- It is deployed behind access control, or not deployed at all.

It is expected to be rewritten or deleted when layer C arrives. Nothing
should ever depend on it.

## Open questions

- Access control for a deployed instance: Cloudflare Access or the
  ingestion bearer token, and whether the two surfaces should share a
  boundary at all. Undecided.
- Whether a genuinely read-only D1 binding is available, and whether the
  local entrypoint should open its own connection read-only instead of
  calling `openStore()`. Either would make read-only a property of the
  process rather than only of the handler.
- Server-side pagination and filtering. Every endpoint returns everything, and
  no query in `src/queries.ts` carries a `LIMIT`. The demo store is 49
  observations and a real store is not: the live collectors
  (`services/collector-sbi-securities`, `services/collector-vpass` and the
  others) run on their configured collection schedules through Durable Object
  alarms ([schedules](schedules.md)); their own `crons` lists are empty. The
  transaction list sorts and filters in the browser now, which helps a reader
  and bounds nothing: the whole result set is still serialized, sent, and held
  in memory. The bound belongs in SQL, with a source/account/date filter beside
  it. The frontend now has source/account/date filters and renders transactions
  in bounded pages; it still downloads the full API result, so the server-side
  bound remains unimplemented.
- Whether a deployed instance should serve raw bytes through the Worker at
  all, or hand out a short-lived R2 URL instead. Serving through the
  Worker means the Worker streams financial documents; handing out a URL
  moves the inert-response problem to R2's own response headers.
- Whether every answer of the local server should carry the deployed
  Worker's headers. Today `src/serve.ts` gives only the app document a
  `Content-Security-Policy` (`default-src 'self'`, `base-uri 'none'`,
  `form-action 'none'`, `frame-ancestors 'none'`, `object-src 'none'`) with
  `nosniff`, `Referrer-Policy: no-referrer` and `no-store`; `src/api.ts`
  gives every `/api/` answer `no-store` and `nosniff`, and
  `/api/raw/<sha256>` `sandbox`; the bundle and the stylesheet carry none of
  them. The deployed Worker (`services/app`) sets one fixed set on every
  answer
  ([production evidence browser](production-evidence-browser.md#response-headers)).
- Character encoding on the raw route. Bytes are served with the stored
  content type, so a Shift-JIS CSV stored as `text/csv` with no charset
  renders as mojibake. Whether the charset belongs in the stored content
  type is a layer-A schema question, not a browser question; `RESULTS.md`
  raises the same gap from the parser side.
- Comparing two parse runs mechanically, as a real diff, rather than by
  eye. Worth doing only if re-parses become frequent.
- No redaction of any kind. That is acceptable for a single-operator tool
  on loopback or behind access control, and would have to be revisited
  before anyone else ever saw a page.

## Balance read model (v2 routes)

`/api/v2/balances/latest` and `/api/v2/balances/history` serve the latest
balances and their history as two separately budgeted, keyset-paged routes
over one fixed snapshot, with adoption states, reason codes and typed
quantities. They exist when the READ binding is present. `/api/meta`
advertises `balancesV2` only when a sealed snapshot can be served; until then
the v2 paths answer `503 read_model_unavailable`. `/api/balances` stays on the
request-time list until a snapshot is published, and then uses the
compatibility adapter over the same projection. See
[Balance read model](balance-read-model.md) for the contract, the cursor
rules, the budgets and the rollback.

## Collection quality (`/api/collection-quality`)

`GET /api/collection-quality`, `GET /api/collection-quality/<sourceId>` and
`GET /api/collection-quality/<sourceId>/accounts` state, in closed codes, what
each collection stage last did
([ADR 0045](adr/0045-collection-quality-read.md),
[ADR 0088](adr/0088-collection-quality-per-account.md),
[read model](read-model.md#collection-quality)). They are read-only, GET-only,
behind the same Access gate and reader authority as the other evidence routes,
write nothing, and answer 404 where the store has no CORE 0065 scheduling
tables. Every answer is checked by `validApiResponse` against
`packages/observation-shared/src/collection-quality-contract.ts`. All three are
answered by one reader, `readCollectionQuality`
(`services/app/src/collection-quality-api.ts`), which
`kogane.collection-quality.read` also calls
([agent API](agent-api.md#ui-read-pages)). The summary, the status, the cells
and the accounts take `detail`: absent or `summary` answers them as short lines
derived from the answers below, and `detail=full` answers them as described
here, which the collection quality page asks for
([ADR 0123](adr/0123-summary-detail-for-large-reads.md),
[agent API](agent-api.md#ui-read-pages)). Each summary pages its lines by
`offset`: up to 20 a page (50 on the status), fewer when the next would carry
the tool's answer past 8,192 bytes, with `coverage.nextOffset` where the next
page starts; a page whose first line alone passes that (on the summary, with its
jobs under no source) is `413 result_limit_exceeded`, never cut
([ADR 0123, amendment of 2026-11-21](adr/0123-summary-detail-for-large-reads.md#amendment-every-collection-quality-summary-page-is-held-to-8-kb-2026-11-21)).
`offset` with `detail=full` on the summary, the status or the accounts is
`400 invalid_query`.

- **Summary** (`/api/collection-quality?detail=full`, no other parameter): every
  configured job (`collection_schedules`) under the CORE sources its collectors
  register under, and every visible source. Per job: enabled, supported, a held
  execution lease, and the newest receipt with each run it names as CORE has it
  (`registered` with its fetch run, `pending`, `blocked` with its code, or
  `unrecorded`), the run's own outcome and coverage, and for a failed run the
  terminal's own closed failure code (`failureCode`, migration 0086; see
  [collection](collection.md#failed-terminal-codes-at-registration)). Per
  source: its collectors, its newest visible fetch run, its never-registered
  terminals by registration code and failure code, and its reasons
  (`schedule_disabled`, `occurrence_failed`, `user_action_required`,
  `lease_held`, `dataset_withheld`, ...). Jobs whose source registers under no
  CORE source (the Processor tick) are listed apart. More than 200 jobs or
  sources is `413 result_limit_exceeded`, never cut.
- **Status** (`/api/collection-quality?view=status&detail=full`;
  [ADR 0045, amendment of 2026-11-19](adr/0045-collection-quality-read.md#amendment-2026-11-19-a-status-view-one-line-per-configured-job)):
  one line per configured job saying whether it is stuck: `lastRun` (with
  `recovered` when a successful fetch run of its source followed a failed
  receipt before the next one), `lastSuccessAt`, `failuresSinceSuccess` (from
  the newest 100 receipts, else `"100+"`), `failureCode`, a closed `state`
  (`ok`, `degraded`, `failing`, `needs-owner`, `disabled`) and `notPublishing`
  (datasets whose newest capture has no published parse, with the cells'
  reasons), and `uncollectedUse` where the source has
  [usage checks](collection.md#usage-checks-adr-0152). The page shows it as a
  table at its top. Without `detail=full` the
  route answers the summary: the same jobs without empty fields, the urgent ones
  first, in pages of at most 8 KB by `offset`
  ([amendment of 2026-12-25](adr/0045-collection-quality-read.md#amendment-2026-12-25-the-status-view-answers-a-paged-summary-by-default)).
- **Cells** (`/api/collection-quality/<sourceId>?offset=N&detail=full`): per
  dataset, parser, fetch unit and period, the newest capture (run success, unit
  outcome, artifacts, raw objects stored, parse states, failure codes,
  incomplete coverage claims) and the current capture (its fetch run and capture
  time), the state `current`, `older-current` or `no-current`, and the reasons
  (`parse_pending`, `parser_rejected`, `not_parse_eligible`,
  `coverage_incomplete`, `newer_capture_not_current`, `period_unplaced`,
  `query_rule_not_composed`, `not_in_latest_run`, ...). 500 cells a page with
  `coverage.nextOffset`; an unknown or invisible source is 404.
- **Accounts** (`/api/collection-quality/<sourceId>/accounts?detail=full`, no
  other parameter; [ADR 0088](adr/0088-collection-quality-per-account.md); its
  summary, one line per account and per unit of unattributed cells paged by
  `offset` within 8 KB a page, is the default:
  [ADR 0123, amendment of 2026-11-20](adr/0123-summary-detail-for-large-reads.md#amendment-the-collection-quality-account-view-answers-a-paged-summary-by-default-2026-11-20)):
  every cell of the source, unpaged, regrouped by the accounts the observations
  of its newest or current capture name (through the newest sealed identity runs
  and the current account mappings, never through a unit key): per account its
  stored label, mapping statuses and data types (dataset, parser, observation
  kind), each with its periods, the cell's state and reasons, the capture that
  names the account, its observation count, a standing (`current`,
  `older-current`, `newest-not-current`) and its freshness; each data type and
  account also carries the freshness of its newest named capture (see Freshness
  below). Cells no capture's observation attributes to an account are listed as
  `unattributed` with their reasons. More than 2,000 cells or 10,000 account
  periods is `413 result_limit_exceeded`, never cut. A period no capture has is
  not listed, so nothing here claims a gap or a complete run of periods; an
  account two sources name is listed under each.

A missing stage is a reason, never a zero or an empty success: a source with
no capture has no cells and `latestFetchRun: null` with `no_registered_run`.

**Freshness** (`collection-freshness-v1`,
[ADR 0045's amendment of 2026-11-08](adr/0045-collection-quality-read.md#amendment-2026-11-08-freshness-per-source-and-cell)).
The summary, the cells and the account view name `freshnessAsOf` (`policy`,
the instant `at` and its Asia/Tokyo `date`), and each source and cell carries
`freshness: { state, ageDays }`. In the account view
([ADR 0088, amendment of 2026-11-08](adr/0088-collection-quality-per-account.md#amendment-2026-11-08-freshness-per-account-data-type-and-period))
each period ages its own named capture independently of standing. Each data type
and account carries its newest named capture's freshness, selected by instant
across its periods and data types respectively. A stale month beside a fresh one
leaves the group fresh. The age is in Asia/Tokyo civil days from the capture's
date to that date: for a cell its current capture, for a source its newest
visible fetch run whatever its outcome. The state is `same-day` (0), `recent` (1
to 3 days) or `stale` (more), the thresholds of `dated-state-freshness-v1`. Data
that is stale or has no capture is explained by what its source waits on, when
the stored jobs say so: `human-required` when a job collects only by hand
(`kind: "manual"`, SMBC Direct) or its newest attempt (or, for a cell, its unit)
stopped on a "a person must act" code (`human_required*`,
`manual_agreement_required`), else `disabled` when the source has supported
collecting jobs (`collection`, `manual`, `email`) and none is enabled (an
unsupported job, like V Point Pay's app job, never is). Otherwise it is `stale`,
or `no-capture` with no age. A fresh capture is `same-day` or `recent` whatever
the source waits on. A capture dated after the as-of date (a collector clock
ahead) is age 0. The page shows the state and age per source in the source list,
per cell, and in the account view per account, data type and period (当日の取得,
N日前の取得, 古い, 本人操作待ち, 定期実行の停止中, 取得なし).

**Data types the provider offers** (`provider-data-types-v1`,
[ADR 0087](adr/0087-provider-data-type-catalogue.md)).
The account answer is self-contained: API version 3 carries its own
`dataTypesVersion` and source-level `dataTypes`. Each account parser group
also carries `providerTypes`, the reverse membership of its parser in that
source's catalogue, in catalogue order (an unknown parser maps to `[]`).
The account screen uses these fields for Japanese type labels and the same
partial/uncollected statuses and tracking links, even with no named accounts.

The summary names `dataTypesVersion`, and each source with a collector carries
`dataTypes`: the data types its provider offers for the account kinds it
collects (`balance`, `cash_movement`, `card_usage`, `card_statement`,
`position`, `execution`, `settlement_cash`, `asset_transfer`, `income`,
`valuation_history`, `term_deposit`, `document`, `fx_rate`, `reward_balance`,
`reward_activity`, `reward_expiry`), each `collected` (with the parsers that
publish it), `partial` (with its parsers and the issue that tracks the rest) or
`not_collected` (with the issue). A source the catalogue does not describe (one
with no collector, and `kogane-synthetic`) has `dataTypes: null`. The list is
checked in (`packages/application/src/collection/provider-data-types.ts`), built
from the source research and the per-source issues; it describes the provider,
not the owner's holdings, and it is not checked against production. The page
lists them per source under 取得元が提供するデータ種別, and the source list
counts the types not wholly collected.

Open `/collection-quality` and choose a source. It shows source reasons and last
attempts alongside the source/unit/dataset/period cells. Actual Alarm
reservation reads distinguish `observed` (a nullable time) from `unavailable`;
stored enabled settings alone are not an armed reservation. Next nominal and
maintenance-adjusted due times are shown separately from the actual reservation
and the last attempt's actual start. Reservation reads never reconcile settings.
A unit with no original file still appears with `unit_without_artifacts`; the
absence of a stored unit/period is not inferred as complete acquisition. Beside
a chosen source's cells, `取得単位ごと` / `口座ごと` switches to the account
view (`?view=accounts`, `口座 × データ種別 × 期間`): one panel per account
(label, id, mapping status in words and freshness) with its data types and
periods, each with its freshness, and a panel `口座に対応付けられない保存記録`
with the records no account is named in, each with its reasons. The default view
never requests the account route.

Published observation counts distinguish no rows from a missing acquisition.
No rows never prove zero transactions. Missing sealed identity runs and
unresolved current account mappings have separate reasons. Provider retention
caps stay `retention_not_assessed`; page/coverage failures keep their stored
closed causes. Older-current and not-in-latest states identify newer acquisition
gaps; freshness counts the age of the current capture under the versioned
policy above. Continuation and empty page messages
never claim full history. Production scope verification remains separate
([checklist](plans/2026-10-collection-quality-completion.md)).
