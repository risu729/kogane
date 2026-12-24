# ADR 0055: Propose cross-identifier instrument candidates from stored identifier facts; adopt only through a person's mapping

- Status: accepted (merged 2026-10-08 in #578); the
  [2026-10-09 amendment](#amendment-2026-10-09-route-and-page-as-implemented)
  (route, page, agent read tool and cost) is accepted (#608)
- The
  [server anchor and history amendment](#amendment-2026-10-09-server-anchor-and-history)
  below is accepted (#629).
- The
  [pure temporal selector amendment](#amendment-2026-10-09-pure-temporal-selector)
  is accepted (#637), and the two 2026-10-10 amendments,
  [local temporal journal storage primitives](#amendment-2026-10-10-local-temporal-journal-storage-primitives)
  and
  [refuse temporal-to-current command fallback](#amendment-2026-10-10-refuse-temporal-to-current-command-fallback),
  are accepted (#652).
- The
  [2026-11-08 amendment](#amendment-2026-11-08-adopt-sbis-bare-domestic-code-onto-its-listing-by-rule)
  (rule `instrument-auto-v1`: SBI's bare domestic code adopted onto its listing
  by a recorded rule decision) is accepted (#1123), and the
  [second 2026-11-08 amendment](#amendment-2026-11-08-adoption-and-keeping-apart-pin-the-whole-pair)
  (adoption and keeping apart pin the whole pair) is accepted (#1128).
- The
  [2026-11-19 amendment](#amendment-2026-11-19-the-adoption-re-checks-listed_as-when-it-writes)
  (the rule's write re-checks `listed_as`) is accepted (merged 2026-11-20 in
  [#1430](https://github.com/risu729/kogane/pull/1430)).
- Date: 2026-10-08
- Issue: part of #546

## Context

The identity layer gives every provider reference for an instrument an
identifier (`instrument_identifiers`: namespace, scope, value and the detail
keys the rule recorded) and, by rule, an instrument of its own
(`instrument_<digest of the identifier>`). Identifiers in a listing namespace
(`mic-symbol` with a MIC scope, `ric`) are shared by every source that states
the same value. Everything else stays provider-local
([identity](../identity.md), [SBI identity](../identity-sbi.md)).

Today only SBI Securities and SBI VC Trade store security, crypto or product
identifiers. No second broker stores securities, so no cross-broker pair
exists in production yet. One security already appears under two identifiers
inside SBI, though:

- a domestic trade on a venue label the SBI rule does not map gets
  `sbi-security-code/JP/<code>`, while the position of the same code on a mapped
  venue gets `mic-symbol/<MIC>/<code>`;
- a foreign trade without a RIC gets `sbi-security-code/<country>/<code>`, while
  the position gets `ric//<RIC>`.

Correction already exists: `identity.assign` appends a manual mapping
revision with its decision through the change lifecycle, which grants approval
and commit to humans only ([change lifecycle](../change-lifecycle.md)).
[2026-10-09: that is today's grant lists, not a principle: only
`OPERATOR_SUBJECTS` may approve or commit under them; see the
[amendment](#amendment-2026-10-09-route-and-page-as-implemented).]
`listed_as` is a typed relation kind (ADR 0001, UC31), and `relation.accept` /
`relation.reject` can already name `instrument:` and `identifier:` references.
What was missing is the statement of which identifiers may denote the same
instrument, on what evidence, which pairs are known to differ, where each
identifier stands and how it got there. Issue #546 asks for this without ever
applying a price, a quantity or a cost to a different product (share class,
hedged and unhedged funds, another listing, a product instead of its coin).

## Options considered

1. **Merge by rule on an equal code or ISIN** (one rule-created instrument for
   both). Rejected: a rule would change adopted state (INV07); a security code
   is a ticker in some markets; one ISIN has several listings and prices.
2. **Match display names with a similarity score.** Rejected: names are
   display claims ([preferred names](../instrument-display-names.md)), equal
   names cover different products, and a score is not evidence (the same rule
   as `reconcile.ts`).
3. **Store candidates and add a command kind (`instrument.link`) with a
   migration.** Rejected for this step: candidates are derivable from stored
   facts at read time, so a stored copy could drift from them, and
   `identity.assign` already writes exactly the append-only manual revision
   and decision an adoption needs.
4. **A pure candidate function over stored identifier facts, closed evidence,
   conflict and gap codes, adoption by `identity.assign` and keeping apart by
   `relation.reject` of `listed_as`.** Chosen.

For the "keep apart" record, a new relation kind (`different_instrument`) needs
the `entity_relations` kind CHECK rebuilt by a migration; `contradicts` is a
claim about evidence, not about what an identifier denotes; recording nothing
leaves a rejected pair open forever. A rejected `listed_as` from the anchor's
instrument to the other identifier says "this identifier is not a listing of
that instrument", which is the judgement.

## Decision

`packages/domain/src/instrument-candidates.ts` (policy
`instrument-candidates-v1`), `packages/read-model/src/instrument-resolution.ts`
and `packages/application/src/query/instrument-resolution.ts`:

1. **Scope.** Identifiers whose current mapping targets a `security`, `crypto`
   or `product` instrument and that a currently published, sealed identity
   observation uses. Money and reward units are not paired.
2. **Evidence** (a pair must share one): an equal ISIN, an equal RIC, or an
   equal (country, security code), each as an identity rule recorded it. Only
   the listing namespaces (`mic-symbol` scope as MIC, `ric` value as RIC,
   `isin` value as ISIN) and the detail keys `securityCode`, `countryCode`,
   `ric`, `isin`, `shareClass` and `productClass` are read. No rule records an
   ISIN today; the rule that first records one validates its format.
3. **Conflicts** keep a pair apart, listed as `separated`, never a candidate:
   instrument kind, ISIN, RIC (two RICs are two listings), country, MIC,
   currency, share class and product class, each when both sides state it and
   they differ. Currencies conflict when the two stated sets are disjoint.
   A pair on two instruments is compared as those two instruments: every
   identifier that maps to one side's instrument now is compared with every
   identifier that maps to the other's, and any conflict among them separates
   the pair. `via` names the identifiers other than the two whose facts
   produced a conflict. So once a person maps a bare code onto one listing, a
   second listing of the same code on another market is separated from that
   code (`market-differs` via the first listing) instead of being offered as a
   place to move it. Two identifiers already on one instrument are a decision:
   only their own facts are reported against it (`sharedInstrument`).
4. **Gaps** name what at least one side does not state, one side or both
   (ISIN, market, currency, share class, product class). Since no identity
   rule records an ISIN, share class or product class today, every candidate
   names those three gaps. A candidate with gaps is still only a proposal.
5. **Market** is compared through MIC or RIC only. The provider's own market
   wording is shown to the reviewer and never compared: SBI's codes and labels
   already differ between its own datasets.
6. **Currency** of an identifier: each observation that uses it as a
   security is denominated by the `trade-unit` of the same identity
   observation; by its `unit` only when there is no `trade-unit` or the
   `trade-unit` is a crypto asset code (`provider-asset-code`, the base of an
   SBI VC Trade product). A denominating unit that is a resolved currency
   (`iso4217`, `currency-variant`) is stated; any other (a trade currency
   outside the explicit catalogue, stored as `unresolved-currency`), or no
   unit at all (a position row with no currency, which the SBI rule records
   only as `missing-monetary-unit`), makes the identifier's currency
   unconfirmed, so its pairs report
   `currency-unconfirmed`: such a use is neither dropped nor replaced by the
   settlement unit. The identifier's set is the distinct stated values. A use
   in another role states none. Valuation observations count like any other
   use: SBI's foreign position valuations are stated in yen as well as in the
   trading currency, so a foreign RIC identifier traded in USD reads as
   {JPY, USD}, and a pair with it is `currency-unconfirmed` rather than
   agreeing.
7. **Names** are never evidence. Two identifiers whose names are equal after
   NFKC, whitespace and case normalisation, and that share no evidence, are a
   `hint` with the conflicts already known; a hint has no status and no
   command. Two identifiers already on one instrument are not hinted, and a
   label that is only the identifier's own value or security code (the SBI
   rule falls back to the code when the provider gives no name) is not a name
   and hints nothing.
8. **Status from stored records only.** `adopted` when both identifiers map to
   one instrument now; `rejected` when the newest `listed_as` relation from
   either identifier's current instrument to the other identifier is rejected;
   otherwise `proposed`. An accepted `listed_as` relation alone is not
   adoption.
9. **Identifier states.** `unresolved-candidates` (a proposed candidate
   waits), `resolved-by-decision` (it shares its instrument and a manual
   mapping made that so), `shared-without-decision` (shares it with no manual
   mapping; no rule produces this, and it is not read as resolved),
   `kept-separate` (every candidate rejected), `no-candidate`.
10. **Commands** a proposed candidate names, for a person to plan with a
    reason: adopt is `identity.assign` of the subject identifier to the
    anchor's instrument; keep apart is `relation.reject` of `listed_as` from
    `instrument:<anchor's instrument>` to `identifier:<subject>`. An identifier
    that is settled (its current mapping is manual, or its instrument is
    shared with another identifier) is always the anchor over one that is
    not, so an adoption never moves a decided identifier. Between two settled
    or two unsettled identifiers the anchor is ranked by ISIN first, then a
    listing identifier (RIC or MIC), then a provider code; a tie goes to the
    lower id. When both are settled the candidate stays `proposed` with a
    closed `hold` code: `subject-decided-elsewhere` (the subject's mapping is
    manual) or `subject-shares-instrument` (re-mapping it would split a
    shared instrument). The hold withholds only the adopt command; moving a
    settled subject is a person's correction of the earlier decision, not an
    adoption. The keep-apart command is still named, because a rejected
    `listed_as` moves no mapping: without it a held candidate could never be
    closed and its identifiers would stay `unresolved-candidates`.
11. **History** of an identifier: every mapping revision, every decision on
    the mapping and every `listed_as` relation naming it, oldest first.
12. **Bounds.** 5,000 pairs, 1,000 hints, 10,000 fact rows and 10,000
    relations; a larger read is refused, never cut. A history read names at
    most 100 identifiers and is refused beyond that; the cap is on
    identifiers, not rows, so every entry of each named identifier is
    returned. The group comparison of §3 (`instrumentConflicts`) has no
    separate budget: it runs once per pair of instruments that share an
    evidence pair, comparing every identifier of one with every identifier
    of the other, so its work is bounded by those instrument pairs times
    their group sizes, all within the 10,000-row facts bound.

No migration, route or page is part of this decision.

**Libraries.** No dependency is added. The comparison, the codes and the
states are this application's business rules. Name normalisation is the
platform's `String.prototype.normalize("NFKC")`, as the parsers already use it;
stored detail JSON is read with the identity rules' own `record` and `string`
helpers; the read uses the existing `SqlExecutor` port and the decisions use
the existing change lifecycle and identity writer. No ISIN validator is
written here: the rule that first records an ISIN owns its validation and
should evaluate a maintained implementation (the `validator` package's
`isISIN`, for example) against the Bun and workerd setup at that point. The
tests reuse `packages/storage-d1/test/sqlite.ts`,
`packages/read-model/test/schema-template.ts` and the production
`identifyParse` writer rather than a second fixture writer.

## Consequences

- Nothing changes adopted state. The report job and price promotion still key
  holdings and prices by the provider-local
  `instrument:<source>:<market>:<code>` reference, and no reader uses the
  candidate set, so no price, quantity or cost crosses identifiers because of
  it.
- An adoption re-maps one identifier. It does not resolve a third identifier
  transitively: a candidate between the decided instrument and another
  identifier stays open until it is decided, with the decided identifier as
  its anchor, unless a fact stated by any identifier now on that instrument
  conflicts, in which case it is separated.
- A pair whose providers state amounts in different currencies (a foreign
  holding valued in yen at one broker, say) is separated, not proposed. A
  person can still assign it with `identity.assign`; the separated list names
  the conflict.
- A rejection names the instrument one identifier mapped to when it was made.
  If that identifier is re-mapped later, the rejection no longer names its
  current instrument and the pair is proposed again.
- Cross-broker candidates appear only when a second source's identity rule
  records a code and country, an ISIN or a RIC for securities. None does today.
- The facts read walks every current identity observation once, as the
  identity catalogue's instrument list does, and reaches each use's trade
  unit and unit by primary key. No index on
  `identity_instrument_uses(identifier_id)` is needed for that plan, and none
  is added. Its D1 cost is not measured and must be measured before a route
  serves the read. [Amended 2026-10-09: this precondition is replaced by a
  plan check without statistics plus `bun:sqlite` and workerd measurements,
  and a fail-closed bound on the observations the read walks; remote D1
  remains unmeasured. See the
  [amendment's Cost](#cost).]

Limits of this decision, stated so nobody reads more into an answer than it
says:

- **Country and code have no period.** Two identifiers with an equal
  (country, security code) are proposed whenever they were seen, even if the
  code was reassigned to another security after a delisting in between. No
  period is compared and no gap code names it; the only safeguard is that a
  candidate is a proposal a person decides.
- **A `listed_as` validity window is ignored.** The status read takes the
  newest `listed_as` relation per (instrument, identifier) whatever its
  `valid_from` and `valid_to`, so a rejection limited to a period reads as a
  permanent rejection. The keep-apart command this read names writes no
  window.
- **A rejection names an instrument, not an identifier.** A rejected
  `listed_as` from `instrument:<id>` to an identifier keeps that identifier
  apart from every identifier currently mapped to that instrument, not only
  from the anchor it was decided against.

## Explicitly not decided

- Mappings valid for a period (`identity.assign` has no validity); provider
  identifier changes over time (`replaces_identifier`).
- The HTTP route, page and MCP tool that serve this read.
- Which providers state ISIN, share class or product class: no identity rule
  records them, and no observation of them exists.
- Crypto identity across exchanges (network and contract): no observation.

## Verification

Synthetic data only, no production access. What the tests check, and
nothing more:

- `packages/domain/test/instrument-candidates.test.ts`:
  - evidence: an equal country-scoped code on one MIC is proposed with its
    agreements and gaps; a code without a MIC names `market-unconfirmed`;
    equal ISINs and equal RICs are evidence, an equal RIC states the market;
  - conflicts separate a pair: two MICs, two RICs, disjoint currencies, two
    share classes, two product classes, two countries, three instrument kinds;
    a conflict on two identifiers already on one instrument is reported with
    `sharedInstrument` and the decision stays;
  - gaps: an ISIN or share class on one side only, overlapping multi-currency
    sets, an unconfirmed currency (never agreeing or differing), and ISIN,
    share class and product class when both sides lack them;
  - names: equal normalised names without evidence are a hint with no status;
    same-name products with different ISINs and share classes stay apart;
    renaming either side changes nothing; no hint for two identifiers on one
    instrument or for a label that is only the code, while equal real names
    in two countries still hint with `country-differs`; normalisation is
    width, case and whitespace only;
  - status: an accepted `listed_as` alone does not adopt; a shared instrument
    is `adopted`; a rejection in either orientation rejects and a released one
    reopens; identifier states, including `shared-without-decision`;
  - instrument groups and orientation: S1 (a code a person mapped onto one
    listing is separated from a listing on another market, `via` the first),
    S2 (a decided identifier anchors a new one whichever id sorts first),
    both `hold` codes, and a held candidate closed by a rejection;
  - input-order independence; money and reward identifiers are not paired;
    more than 5,000 pairs, more than 1,000 hints and a duplicate identifier are
    refused.
- `packages/application/test/instrument-resolution.test.ts`, over CORE
  migrations with identifiers written by the production identity writer from
  synthetic SBI rows through the deployed SBI rules, synthetic SBI VC Trade
  rows through the deployed rule, and a synthetic second-broker test policy:
  - the read writes nothing; proposed, separated (two markets, two
    currencies) and hinted pairs; the provider's market wording is shown;
    every named command is a valid change payload once a reason is added;
  - an agent can plan an adoption but not approve it; a person's
    `identity.assign` adopts as a new manual revision with the rule revision
    kept, and the decided identifier then anchors the candidate still open with
    a third identifier; a person's `relation.reject` keeps a pair apart; the
    history lists both; a history read of more than 100 identifiers is refused;
  - S1 and S2 through the change lifecycle, with the anchor, the adopt and
    keep-apart payloads, and `subject-decided-elsewhere` with no adopt
    command once a person maps the subject elsewhere; a person's
    `relation.reject` from that keep-apart command closes both held
    candidates as `rejected` and leaves nothing unresolved;
  - currencies: an unresolved trade currency is unconfirmed rather than the
    settlement unit; a position with no currency makes the identifier
    unconfirmed; an SBI VC Trade product states its quote unit;
  - an unpublished capture and a superseded parse contribute no identifier;
  - each read asks for one row past its bound, and a stub returning 10,001
    fact rows or 10,001 relations is refused;
  - query plans: no observation table is named, identifier uses (and each
    use's trade unit and unit) are reached by primary key, and mappings,
    decisions and relations by index.
- `mise run //packages/domain:ci`, `mise run //packages/read-model:ci`,
  `mise run //packages/application:ci`, `mise run ci:root`.

D1 cost of the facts read is not measured (see Consequences). [Amended
2026-10-09: measured on `bun:sqlite` and on workerd through Miniflare, not on
remote D1; see the [amendment's Cost](#cost).]

## Amendment 2026-10-09: route and page as implemented

- Status: accepted (merged 2026-10-09 in #608)
- Date: 2026-10-09
- Issue: part of #546; the owner approved this slice on 2026-10-09
  ("候補confirm/reject UI・既存service接続", "the UI to confirm or reject
  candidates, connected to the existing service")
- Carried by: `reviewInstrumentCandidates` and
  `parseInstrumentCandidatesRequest` in
  `packages/application/src/query/instrument-candidates-review.ts`;
  `services/app/src/instrument-candidates-api.ts` (the route), the
  `kogane.instruments.candidates` case of `services/app/src/agent-service.ts`
  and its schema in `services/app/src/mcp.ts`;
  `packages/observation-shared/src/instrument-candidates-contract.ts` (the
  wire check); `apps/web/src/pages/InstrumentCandidates.tsx`,
  `apps/web/src/instrument-candidates-api.ts` and
  `apps/web/src/instrument-candidate-display.tsx` (the page)

### Context

The decision above left the HTTP route, the page and the MCP tool undecided
and required the facts read's D1 cost to be measured before a route served it
(Consequences, last item). The owner approved connecting the read to the
existing services and a page. The owner's direction for this slice:
everything a person can do through the UI, an AI holding explicit
owner-delegated grants should be able to do through the same application
layer, so the route and page add no new human-only constraint and keep the
existing grant checks exactly as they are; the agent read is the main path;
the delegated AI operation path and the shared audit log for human and AI
operations are designed in [ADR 0063](0063-delegated-ai-operation-path.md)
and [ADR 0064](0064-common-audit-log.md), not here.

### Options considered

1. **An operator-only route, like the card settlement review.** Rejected: it
   adds a human-only check to a read, which the owner's direction excludes,
   and an agent would need a second, stripped read.
2. **Separate reads for the page and for an agent.** Rejected: two answers
   to one question that neither can show to be wrong (AT72).
3. **A new command kind (`instrument.link`, `different_instrument`) for the
   two decisions.** Not needed: the decision above already names
   `identity.assign` to adopt and `relation.reject` of `listed_as` to keep
   apart, and both are change kinds the lifecycle plans today. No migration.
4. **One application service graded by a grant, called by the route with the
   browser's reader grant and by an agent tool with the agent's grant;
   decisions planned through the existing command API.** Chosen.
5. **For the cost precondition:** measure on remote D1 (not possible here:
   no production or remote store is read for this work), or replace it with
   the plan check without statistics, `bun:sqlite` and workerd measurements
   and a fail-closed bound on what the read walks. The second is chosen; see
   Cost.

### Decision

1. **Service.** `reviewInstrumentCandidates({ grant, sql, request })` returns
   one page of `queryInstrumentResolution`, or a `financial-error-v1`
   refusal. It requires `records.read` (`unauthorized`,
   `capability:records.read`) and a whole-store perimeter, sources and
   accounts `"*"` (`evidence_restricted`, `scope:source` / `scope:account`):
   candidates pair identifiers across sources, so a listed grant would be
   shown identifiers or counts outside it. Both refusals, and the paging
   budget, are decided before anything is read.

2. **Request**, a closed object: `view` (`open`: proposed with no hold;
   `held`: proposed with a hold; `decided`: adopted or rejected;
   `separated`; `hints`; default `open`), `offset` (0 to 5,000, the pair
   bound) and `identifierId` (only the items naming that identifier;
   `^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$`). An unknown key is
   `unsupported_semantics`, a malformed value `invalid_query` naming the key,
   an identifier the read does not hold `evidence_restricted`
   (`identifierId`).

3. **Answer** (`kogane-instrument-candidates-v1`): the resolved query; a
   manifest (policy, the read's bounds, the page size, the observation
   bound, every closed code list and the two command kinds); the summary
   counts of the whole read with `held` beside them;
   `decisions: "change-lifecycle"`; `total` of the view; at most 50 `items`,
   each with `evidenceRefs` (`identifier:<id>` of both sides and of every
   `via`); `nextOffset`, null past the last page and wherever the next page
   would exceed the grant's `maxRows`; and the `identifiers` the page's items
   name, with their facts, mapping method and revision, sources, currencies,
   provider market wording and state. A proposed candidate keeps the
   `commands` of the decision above.

4. **Bounds.** Before the walk, the number of current identity observations
   is read from the identity run seals (`IDENTITY_OBSERVATION_COUNT_SQL`, one
   row per published parse, no observation read; exact when every sealed
   run is eligible, an upper bound otherwise). Above
   `CURRENT_IDENTITY_OBSERVATION_BOUND` (500,000) the answer is
   `budget_exceeded` (`budget:identityObservations=500000`) and the walk
   does not start. The read keeps its own bounds (5,000 pairs, 1,000 hints,
   10,000 fact rows, 10,000 relations; past one the answer is
   `budget_exceeded`, `budget:instrumentResolution`, never cut). A page is 50
   items, and `offset + 50` above the grant's `maxRows` is `budget_exceeded`
   (`budget:maxRows=<n>`).

5. **Route.**
   `GET /api/identity/instrument-candidates?view=&offset=&identifierId=`,
   registered in its own module ahead of the identity catalogue (GET and HEAD
   only, as `worker.ts` answers 405 to any other method before a read route),
   behind the Access gate like every identity route, under the reader grant a
   signed-in browser already has over every GET route (`readerGrant`:
   `summary.read`, `records.read`, `evidence.read`, whole store, `maxRows`
   1,000). A repeated, unknown, empty or over-long parameter is
   `400 invalid_query`; a non-numeric offset `400 invalid_offset`; a malformed
   value `400 invalid_query` with the key as ref. The service's refusals travel
   as `financial-error-v1` with their status (403, 413). No new capability flag:
   the page follows the existing `identities` capability.

6. **Agent read tool.** `kogane.instruments.candidates`
   (`POST /api/agent/v1/instruments.candidates` and MCP `tools/call`),
   read-only, always listed with the other agent tools, graded by the
   caller's `AGENT_API_GRANTS` entry through the same service, so it answers
   byte for byte what the route answers to the same request under an
   equivalent grant. It carries the same `commands`: an agent that wants a
   decision plans that payload through the change lifecycle, where the
   existing command grant lists (`OPERATOR_SUBJECTS`, `AGENT_GRANTS`) grade
   it.

7. **Page.** `/identities/instrument-candidates` (`銘柄の同一性の候補`), linked
   from `/identities`: the summary counts, one tab per view, one card per
   item with both identifiers (label, namespace/scope/value, kind, sources,
   currencies or `確認できない記録あり`, mapping method and revision, state),
   the evidence, agreement, gap and conflict codes in words beside the code,
   a held candidate's hold in words, and for a proposed candidate a reason
   field and the two buttons (`同じ銘柄として採用する内容を確認`, never
   shown while held; `別の銘柄として扱う内容を確認`). A button first reads the
   candidate again (its view, filtered to the subject) and plans nothing
   unless the same candidate is still there with the same anchor, subject
   and commands and neither identifier's mapping revision moved; then it
   plans the candidate's own command payload with the reason and
   `baseContextId = candidateId` through `POST /api/command/v1/plan`, and
   opens `/confirm/:planId`, where approval and commit stay exactly as the
   change lifecycle grades them today. An adoption plan whose pinned
   `instrument_mapping:<subject>` revision differs from the revision on the
   card (a change between the two requests) is not offered either. Either
   refusal says `候補が更新されています`. The buttons follow the `commands`
   capability. The page does not render `providerMarket`; the answer
   carries it.

   **Staleness is checked by the page, not by the server, for the anchor.**
   The `identity.assign` planner pins the subject's mapping revision only:
   its payload names the subject and the target instrument, not the anchor
   identifier, so pinning the anchor would need a new payload field or a
   change to what `identity.assign` pins for every caller, and the commit's
   guards check the pinned subject only. Neither is done here. So an agent
   or a direct API plan of an adopt payload gets only the server's subject
   pin; the anchor is not pinned, and such a plan can adopt the subject into
   an instrument the anchor has since left (a person re-mapped the anchor
   after the candidate was read). The page's re-read closes that window up
   to the plan request. `baseContextId = candidateId` is recorded with the
   plan and pins nothing.

8. **Principal and ids.** The route passes the Access subject as the grant's
   principal; a plan carries the subject the command API verifies as its
   actor, `baseContextId` the candidate id, and the existing approval and
   operation ids. Nothing here adds a context type.

### Cost

**Decision on the precondition.** The remote D1 measurement required by
Consequences (its last item) is replaced by the plan check without
statistics plus `bun:sqlite` and workerd measurements, and by the
fail-closed observation bound of Decision 4; remote D1 remains unmeasured.

Measured as [read model: cost](../read-model.md#cost) requires, on the
complete CORE schema without table statistics: on `bun:sqlite` (bun 1.4.2,
foreign keys on, `packages/application/test/instrument-resolution-scale.test.ts`
with `KOGANE_INSTRUMENT_RESOLUTION_SCALE=full` and
`KOGANE_INSTRUMENT_RESOLUTION_DAYS`) and on workerd's SQLite through
Miniflare (the services/app workers pool with every CORE migration,
`services/app/test/instrument-resolution-workerd.test.ts` with
`KOGANE_LOAD_INSTRUMENT_DAYS`, Layer A through the ingest path). One run each
in the development container, which other work shared at the time, so the
figures are indicative. The synthetic store in both: SBI Securities
captured daily, 150 domestic codes held on XTKS, 10 trades a day on an
unmapped venue, 30 foreign codes with a RIC; a synthetic second broker
holding 100 of the codes daily; every capture current; identifiers written
by the production identity writer. 430 identifiers, 430 fact rows, 350
candidates, no `listed_as` relation. Median of five:

| Current identity observations | Facts read, `bun:sqlite` | Facts read, workerd | One page, `bun:sqlite` | One page, workerd | Count, `bun:sqlite` | Count, workerd |
| ----------------------------- | ------------------------ | ------------------- | ---------------------- | ----------------- | ------------------- | -------------- |
| 105,850 (365 days)            | 652 ms                   | 868 ms              | 659 ms                 | 884 ms            | 0.5 ms              | 2 ms           |
| 211,700 (730 days)            | 1,484 ms                 | 1,965 ms            | 1,473 ms               | 2,007 ms          | 1.2 ms              | 2 ms           |

"One page" is the service with the count, the walk and the page; "Count" is
`IDENTITY_OBSERVATION_COUNT_SQL` alone.

The plan, without statistics: `current_identity_observations` scans the
published parse runs (`SCAN pub USING COVERING INDEX
published_parse_runs_run`), reaches each sealed identity run and its
observations by index, and the facts read reaches each observation's uses,
trade unit and unit by the use table's primary key and each identifier by
key; `eligible` scans the current instrument mappings (the mapping catalogue,
not observation history); no observation table is named. The `listed_as`
read is a range on `entity_relations_from`. The count scans the identity runs
and reaches each seal by key; it names no observation or use table. The
CI-scale run asserts those plan shapes and that the count equals the current
identity observations; the timings print only with the full scale.

**The bound.** Every request walks every current identity observation once,
roughly linear in captured history: 868 ms for 105,850 and 1,965 ms for
211,700 on workerd here, about 0.8 to 0.95 s per 100,000. The
count costs milliseconds (one row per published parse), so the bound is
cheap to enforce and is enforced. 500,000 observations extrapolate to about
5 s on workerd, against the 30-second CPU limit a Worker request has by
default (`services/app` sets no `limits.cpu_ms`) and the D1 query time limit
the identity catalogue once hit in production (33.7 s,
[identity query performance](../identity-query-performance.md)), leaving
room for remote D1 being slower than local workerd, which is unmeasured. At
the synthetic shape above that is about 4.7 years of daily captures. A store
past it is refused, never answered slowly or in part; raising the bound
needs a remote D1 measurement first.

What this does not bound: how often the read runs. The walk is linear in
history and is acceptable today for a single owner reading the page behind
Access; routine agent polling of `kogane.instruments.candidates` needs a
written bound (a rate, or a cached or projected candidate set) before it is
configured. Not measured: remote D1, a store with `listed_as` relations, or
history beyond 730 days.

### Consequences and limits

- Nothing adopts on a click or on the server: a click plans, and a plan
  changes nothing until it is approved and committed through the change
  lifecycle. Under today's grant lists (`AGENT_API_GRANTS` for the read,
  `OPERATOR_SUBJECTS` and `AGENT_GRANTS` for commands) an agent can read and
  plan, and cannot approve or commit; this slice neither widens nor narrows
  that.
- A signed-in reader can page to offset 950 of a view (`maxRows` 1,000; no
  `nextOffset` is offered past it); `identifierId` narrows a larger view. An
  agent pages within its own `maxRows`.
- The anchor of an adoption is checked by the page only (Decision 7).
- The confirmation screen shows an `identity.assign` or `relation.reject`
  plan generically (targets, revisions, staleness); it does not read the
  candidate back. The server's pinned subject revision makes an approval of
  a moved subject mapping stale.
- `queryInstrumentHistory` is still served by no route.
- `/api/identity/*` requests, this one included, are logged with the route
  class `unknown_api`: `classify` in `services/app/src/worker.ts` names no
  identity route. Left unchanged to keep this slice's `worker.ts` edit to
  the registration (five lines: the import and the registration call).

### Open items for the owner

- **Audit binding.** The existing types carry the principal (`Grant.principal`,
  the plan's `createdBy`, the approval's `approverActor`), the plan id, the
  approval id and the commit's `operationId` (the commit's idempotency key).
  None carries a channel (ui, mcp, api) or a correlation id, a read has no
  per-request id (its errors carry the constant `instruments.candidates`),
  and a plan request has no idempotency key of its own. ADR 0064 supplies
  them (`path`, `correlation_id`, `idempotency_key` on an `audit_records`
  row, written through ADR 0063's `executeOperation`); this slice implements
  neither. Against those ADRs: the read tool already follows ADR 0063 §10 (it
  calls the route's own service and refuses a listed source or account grant
  before any read), and it writes no ADR 0064 `read` record, which every
  agent and MCP tool call will need once `audit_records` and
  `executeOperation` exist. Its `commands` reach every `records.read`
  caller; ADR 0063 §10 strips decision payloads only from ADR 0013's card
  purchase candidates, and an agent's plan of them is still graded by the
  change lifecycle.
- **A server-side anchor pin** for adoption plans (Decision 7): a payload
  field naming the anchor, or a planner that pins the target instrument's
  identifiers. Either changes `identity.assign` for every caller.
- **A rate bound for agent polling**, or a cached or projected candidate
  set, before routine polling is configured; and a remote D1 measurement
  before the observation bound is raised.
- **A candidate panel on the confirmation screen**, like the settlement and
  purchase-link panels.
- Everything the decision above lists as not decided stays so: mappings for
  a period, provider identifier changes, which providers state ISIN, share
  class or product class, crypto identity across exchanges. Financial rules,
  price source selection and adoption semantics are not decided here.

### Verification

Synthetic data only, no production access:

- `packages/application/test/instrument-candidates-review.test.ts`: the open
  view (evidence refs, commands, named identifiers; nothing written), the
  separated and hints views, a separated pair's `via` in its evidence refs,
  the identifier filter and its refusal, a decision through the lifecycle
  moving a candidate to `decided` (an agent's plan stops at approval under
  today's grants), a held candidate offering keep-apart only, paging past
  50, a view of exactly 50, no `nextOffset` past `maxRows`, offset 950
  served and 951 refused, the four grant refusals (capability, both axes,
  accounts alone, `maxRows`) before any read, the observation bound refused
  after the count and before the walk, the count equal to the current
  identity observations, the read bound, and the closed request.
- `packages/application/test/instrument-resolution-scale.test.ts`: the plans
  and the answer on the CI scale; the `bun:sqlite` timings with the full
  scale.
- `services/app/test/instrument-resolution-workerd.test.ts`: on workerd, the
  read, the page and the count against the store at two days; the workerd
  timings with `KOGANE_LOAD_INSTRUMENT_DAYS` (`--reporter=verbose` prints
  them).
- `services/app/test/instrument-candidates-api.test.ts`: the route over the
  real Worker and CORE migrations with identifiers from the production
  writer (page, views, filter, parameter refusals, Access, GET-only, the
  `maxRows` and unknown-identifier refusals, nothing written), and the agent
  tool (listed, equal to the route over HTTP and MCP, the grant refusals);
  `agent-api.test.ts` and `ops-api.test.ts` pin the new tool list.
- `apps/web/test/instrument-candidates-contract.test.ts` (every view the
  service produces, a held one included, passes the wire check; unknown
  codes, a status in the wrong view, foreign command kinds and a held
  candidate naming an adoption do not; the route) and
  `apps/web/test/instrument-candidates.browser.test.ts` (Chromium against the
  production build: codes in words, an adoption and a keep-apart plan the
  server's payload with the reason and open the confirmation screen, a
  candidate whose anchor moved after the page was shown is read again and
  nothing is planned, a pinned subject revision that moved between the
  re-read and the plan is refused, a held candidate shows its reason and
  only the keep-apart button, decided, separated and hint views, disabled
  actions without `commands`, no horizontal scroll at 390 px).

## Amendment 2026-10-09: server anchor and history

- Status: accepted (merged 2026-10-09 in #629)
- Date: 2026-10-09
- Issue: part of #546

### Context

The preceding amendment checked an anchor only in the page. An anchor
mapping could move after that read while the subject stayed unchanged, so
an API or agent plan could adopt into the anchor's former instrument. The
existing history query also had no route or page access. This slice uses the
existing lifecycle and history query; it adds no financial adoption rule.

### Options considered

1. Pin every identifier mapped to the target instrument on every assignment:
   this would change the scope of direct manual corrections and cannot tie a
   plan to the particular candidate whose evidence was reviewed.
2. Add optional anchor fields without distinguishing candidate provenance:
   omission would let a candidate context claim the old subject-only guard.
3. A candidate provenance bundle verified against the current open candidate,
   while explicit direct assignments remain distinguishable. Chosen.

### Decision

Candidate adoption payloads of `identity.assign` carry `candidate` with
`candidateId`, `anchorIdentifierId`, `anchorMappingRevision` and
`subjectMappingRevision`. The server verifies that the current resolution
still offers adoption for that exact candidate, with the same orientation,
subject, target and revisions. It refuses held, decided, missing or changed
candidates. The same 500,000 observation bound is checked before this read.
This applies to the shared `createPlan` service for every caller.

The bundle must match `baseContextId`; an assignment whose context starts
`instrument-candidate:` must carry it. A direct manual assignment omits it
and cannot claim candidate provenance. The plan payload and digest retain
the evidence bundle. The planner checks that the anchor still maps to the
target, pins both mappings in `expectedRevisions`, and leaves the simulation
target as the subject actually being changed. Existing simulation, approval
and commit guards apply to both pins, including the atomic receipt reservation
before any mutation, outbox write or approval consumption. A same-target
anchor revision also invalidates the plan. The page verifies both returned
pins before opening confirmation.
Stored candidate plans made under the earlier subject-only contract are
refused with `stale_context` at simulation, approval and commit and must be
re-planned. Direct manual plans remain valid under their existing contract.

`readInstrumentHistoryForGrant` serves the shipped `queryInstrumentHistory`
for one identifier. It requires `records.read` and whole-store source/account
scope before a read, validates the id, and counts every history branch by its
indexed key before loading entries. More than the grant's `maxRows` is refused
whole; a concurrent append is checked again against the returned row count.
The route is `GET /api/identity/instrument-history?identifierId=` behind the
existing Access gate; HEAD has the existing body suppression. The page loads
history on request, validates the wire contract, and displays every mapping,
decision and relation entry in stored order. No SQL history rewrite, schema
migration or new library is needed.

### Consequences and limits

Candidate adoption now has server anchor protection. Explicit manual
corrections keep their existing contract without claiming candidate evidence.
A candidate's entire evidence graph is not pinned: unrelated identifier facts
or `listed_as` decisions changed after planning are outside the two mapping
pins. The confirmation screen still renders the assignment generically.

The history adapter for agents/MCP remains pending integration with the shared
audit service in #619; the grant-graded application service is ready for that
connection. The route makes no audit implementation of its own. Remote D1 and
production are unmeasured. No second broker's securities, ISIN/share-class
observations, or price/quantity/cost connection are introduced. #546 remains
incomplete.

### Deferred effective-date model

Two separate meanings need a repository decision before implementation:
recorded-time history (which mapping was known at a cutoff) and effective-time
mapping (which product a code denoted on a business date). Reading append-only
revisions by `created_at` would provide only the first and cannot establish
the second. An additive effective-interval mapping model could preserve old
decisions and add new revisions, but requires chosen interval boundaries,
overlap and correction rules, the treatment of undated observations, and
explicit handling of provider identifier reuse/replacement.

Migrating every current mapping to an unbounded interval would make an
unobserved historical assertion; backfilling from first/last observation also
does not prove validity. No such migration is made. A future implementation
must move this work to an explicit next step, not treat deferral as completion.
The recommended next design is owner-stated intervals with cited evidence:
unset intervals are unknown, undated observations remain unresolved, a
correction appends a version, and conflicting intervals refuse rather than
choosing a winner. Retained earlier results stay immutable; a new valuation
pins the interval decision version it uses. This is a proposal for the next
ADR decision, not behavior this amendment implements.

Choices that can change financial results are the interval boundary convention,
which dated field determines a trade/position/price's applicability, whether
non-overlapping intervals can resolve reused provider codes, and whether a
new calculation restates past holdings or costs. None is assigned a default
here. The owner must authorize a concrete contract before code/schema changes.
A future implementation
must define how historical prices, quantities, costs and retained reports use
the new intervals and whether correction restates earlier derived results.
`listed_as.valid_from/valid_to` still have the documented ignored-window
limitation; choosing the reference date and interaction with superseding
relations is part of that decision, not inferred here.

### Verification

Synthetic stores only: candidate provenance omission/tampering/context mismatch,
held candidate refusal, plan payload/digest and both mapping pins; anchor
changes between reading and planning, between planning and simulation/approval,
after approval, and after the commit's preparatory reads immediately before
the batch, with no subject mutation, receipt, outbox or approval consumption.
The history service matches the shipped query after correction and rejection,
keeps every revision, checks grant refusals before reads, refuses above budget
before loading text, and uses indexed count plans without table statistics.
Worker tests cover Access, method/query validation, HEAD and the wire contract.

## Design proposal 2026-10-09: evidence-backed effective identity

- Status: proposed; design only, not an implemented or authorized policy.
- Date: 2026-10-09.
- Issue: remaining effective-time part of #546, after #629.
- Baseline: `ba775d914b3d3a54c489719a93823ab743db19f4`.
- Companion:
  [remaining implementation and verification plan](../plans/2026-10-instrument-resolution-remaining.md).

### Context

A provider code can denote different products in different periods. Current
mapping revisions state the latest accepted assignment, not when that
assignment was true. Their recorded time is not a listing, trade, position or
price effective time. A dated `listed_as` rejection is currently applied
without its validity window. Neither first nor last observation establishes
a period's endpoints. Existing retained reports and adopted event seals must
not be rewritten to manufacture this evidence.

The current lot adapter also reads current mappings and marks an identifier
remapped away `needs_review` (ADR 0059); the market-data selector reads
provider-local price bases and its knowledge mode does not bound positions
or identity (ADR 0056). Changing these consumers is a separately reviewed
integration step, not a consequence of creating a candidate.

### Options considered

1. Treat each current mapping as true for all time. Rejected: a migration
   would assert historical and future validity nobody observed.
2. Use recorded time, or the first/last observation, as effective time.
   Rejected: discovery time and observed coverage do not prove validity.
3. Resolve a historical observation by the latest accepted mapping.
   Rejected: a correction or reused code could move a price or quantity to
   another product; reproducible earlier results would silently change.
4. Owner-stated, evidence-cited intervals in append-only decision-set
   versions, with a pure two-time selector and pinned results. Recommended.
   Missing intervals and incomparable dates remain unresolved. This option
   needs the policy choices below decided before schema or consumer changes.

### Proposed decision contract

**Two axes and one acceptance order.** Effective intervals state when a
provider identifier denotes a target; knowledge states when the server
accepted that assertion. Every mapping and relation decision-set version
belongs to one atomic acceptance with its complete member list and explicit
supersession references. All their series share one dense acceptance sequence
per `coreEpoch`, not a separate clock or counter per identifier or pair.
At atomic acceptance the server allocates `max(sequence) + 1` and canonical
UTC-millisecond `known_at = max(server now, previous global known_at)` in the
same guarded database batch. Neither a payload clock, prepare time nor a
per-series predecessor's clock determines it. A mapping and relation accepted
together have one sequence, one time and all-or-nothing membership. Idempotent
resend returns that original acceptance and receipt; it adds no member or
sequence. A restored CORE changes epoch. A regression, gap, missing member,
ambiguous successor or successor accepted before its predecessor refuses.
An acceptance contains at most one complete version per series. Two versions
in one millisecond can be successive only in distinct, ordered acceptances;
there is no unstated intra-batch ordering by member position or id.

This adopts ADR 0054's acceptance-order pattern and ADR 0058's cut semantics,
not a claim that 0070's economic-event-only log currently stores identities.
The storage implementation must choose a compatible identity journal, with
one order across mapping and relation series, without copying #619's general
audit service. The common audit is not itself proof of an atomic identity
acceptance or of the complete member set.

The request explicitly chooses `current` or `known-at` and an effective
reference time; there is no implicit knowledge mode. A historical cut is
`{coreEpoch, commitSeq}` or `{coreEpoch, instant}`. Resolve an instant to the
largest sequence whose `known_at` is at or before its canonical bound, including
every acceptance with that same instant across every series. Reuse ADR 0058's
`canonicalCutInstant`: floor finer precision to milliseconds, never round up;
retain both the requested cut and resolved sequence/time. This does not change
ADR 0056's separately defined price-input validator. Sequence 0 means before
the first acceptance; beyond-head sequences and another epoch refuse. No
`created_at` or highest row id resolves the cut.

A sequence cut is `final`. An instant strictly before the journal's last
`known_at` is `final`; an instant at or after it is `provisional`, because a
later acceptance from a lagging server clock can share the same instant and
resolve that request to a later sequence. Return `cutStanding` explicitly.
Retain the resolved sequence and selected version set to reproduce either
answer. Standing is outside `setVersion`, so provisional becoming final alone
does not change a pinned set's digest; requesting the same instant again may
select a new sequence/context. No empty/pre-log cut proves historical coverage.

For `current`, capture the latest acceptance sequence once and read every
mapping and relation series at that sequence. Immutable member/version rows
permit subsequent reads constrained to the captured cut; an implementation
that also depends on mutable pointers must revalidate the shared revision or
use a database snapshot and refuse/retry the whole read on a race. It cannot
mix one mapping's newer version with a relation's older version. Echo the
captured sequence, pinned set and coverage. Do not label an unlogged legacy
row as accepted knowledge because it is present in a current table.

**Intervals.** Recommend half-open `[from, to)` rather than closed intervals:
two periods meeting at a boundary do not both apply there. The initial
contract should admit market business dates with an explicit canonical
zone; an instant or another temporal basis must be explicitly converted by
a named, versioned conversion contract, not string-compared or inferred.
Whether an instant-level interval is needed remains a review question.
An absent validity is `unknown`, not an unbounded interval. An explicitly
open-ended interval is a distinct owner assertion, with a finite start,
evidence and a reason; a nullable end alone cannot distinguish the two.
The owner may instead choose bounded intervals only. That alternative
would refuse observations after the last proved endpoint rather than
treating them as still covered, so it changes financial coverage.

**Reference role.** Recommend using the provider-confirmed trade role for
a trade's product identity, the position's own as-of for a holding, and the
price's own effective basis for a quote. A settlement date never silently
stands in for a trade date; a fetched instant never silently stands in for
a position date. A date with an unconfirmed role or zone, an undated fact,
or a date incomparable with an interval is unresolved. The lot engine's
explicit trade/settlement time-basis policy remains independent of this
identity reference role: selecting settlement for allocation must not
remap a traded product by its settlement day's reused code.

**Correction and conflict.** Each version supplies the complete interval
set for one identifier, with explicit evidence references and a reason.
It supersedes a prior complete set, not selected rows mutated in place.
There is at most one accepted successor of a version; two commands racing
to supersede the same version must be guarded by the common revision and
atomic commit checks. Within a set, overlapping intervals are refused,
including overlaps with the same target; a person may submit an explicit
merged interval with its combined evidence instead. Non-overlapping
intervals may name different targets when evidence demonstrates provider
code reuse. No equality of code, display name or currency adopts a set.

**Relation version before effective time.** A temporal relation series is
the exact directed tuple `(kind, fromRef, toRef)`; for `listed_as` the stored
instrument and identifier references retain their original meaning, not
today's remapped display names. A new operation-specific relation id is an
entry id, not a series key. Load all touched series and resolve each one's
single in-force, complete decision-set version at the same knowledge cut as
the mappings, before filtering its dates, disposition or target. An accepted
successor's membership declares the version it supersedes. Same-millisecond
decisions are ordered by the common sequence and that proved chain, never
`created_at DESC, id DESC`. Two in-force versions, an undeclared/missing
predecessor or a competing accepted successor refuse as chain conflicts.
Existing `LISTED_AS_SQL` top-1 and today's `relationMutation` rows are a
current-review implementation, not this temporal history contract.

A relation version restates its complete non-overlapping period set with
`accepted` or `rejected` assertions and evidence. An accept, reject or
correction supersedes the prior whole set, retaining any earlier periods
only when explicitly restated with their evidence. A release is an explicit
new version with an empty assertion set that supersedes the old version;
it withdraws the series, does not resurrect an earlier rejection and does
not assert that the pair is identical. Partial withdrawal is a complete
replacement set retaining the other periods, with withdrawn gaps unknown.
These are proposed temporal dispositions, not a claim that a relation-release
command exists today. All use the same guarded atomic lifecycle, expected
series revision and acceptance membership as mappings.

Only after version resolution apply the requested effective time. An active
rejection separates that pair in its covered period; an acceptance records
a relation but never independently adopts a mapping. A gap, a released set,
or missing relation evidence is no affirmative equivalence proof. A mapped
pair contradicting an applicable rejection refuses with both pinned versions;
there is no latest-write-wins precedence between mapping and relation.

Legacy relevant rows without acceptance membership are `knowledge_unlogged`;
undated, zone-less dated, or ambiguous-endpoint rows also carry
`relation_validity_unknown`. Do not invent their zone, endpoint convention,
open end or knowledge time from `created_at` or ids. A new logged version may
explicitly supersede named legacy rows with newly cited evidence, at its
honest acceptance cut only, never backdating their old assertions. Until
such evidence resolves the relevant pair, it is **unresolved**, not a usable
identity with a warning: price, quantity and cost adapters must not consume
it. This restriction applies to the requested identity closure, not unrelated
pairs. Legacy rows remain in recorded history; the old non-temporal candidate
review view is unchanged until a reviewed temporal mode replaces it.

**Retained results and new evaluations.** Stored reports, selected-event
seals and earlier manifests remain immutable. A new retrospective
evaluation under corrected knowledge is a new context, not an overwrite.
The manifest records selector release, interval-contract version, explicit
knowledge mode/cut, effective reference role/time/zone, decision-set ids
and versions, acceptance membership and common resolved sequence/time,
target ids, resolved relation sets/dispositions and evidence refs.
It also records every unresolved outcome, rather than omitting it or
turning it into zero. The canonical selection body and `setVersion` include
the resolved cut and every selected mapping/relation version in its at-cut
form, not mutable current pointers, requested mode or cut standing. The outer
manifest retains the original requested mode/cut. A current read pins one
captured sequence; a known-at read pins the historical chain and its cut.
A retained manifest's pinned version is not reinterpreted through
today's mapping. A later accepted correction yields a different context.

**Migration.** Additive only. No current mapping or old relation receives
an automatic interval, whether unbounded or inferred from observations.
Existing current-assignment commands remain explicitly non-temporal.
A future temporal command requires an evidence-backed interval set and
uses the shared prepare/simulate/approve/commit path; it must not let an
omitted interval bundle fall back to that manual command while claiming
temporal provenance. No migration number, table or command name is fixed
by this design proposal.

### Consequences and owner choices

The following choices can change which product receives a historical
price, quantity or cost, or whether a value is available at all:

- Half-open versus closed endpoints: recommend half-open, with the
  boundary belonging only to the successor period.
- Business-date plus named zone versus instant intervals: recommend the
  former initial contract, refusing incomparable inputs; broaden only
  with observed need and a reviewed conversion rule.
- Explicit open-ended validity versus bounded-only: recommend permitting
  an evidence-cited, deliberate open-ended assertion, never deriving it
  from missing metadata. Bounded-only gives narrower future coverage.
- Trade-role versus settlement-role identity: recommend trade-role,
  independently of lot allocation policy; missing trade-role evidence
  remains unknown rather than using settlement as a fallback.
- Corrected current knowledge versus historical known-at: require callers
  to choose; neither may replace an existing retained result. The UI may
  offer both named modes but must not silently choose on the caller's
  behalf.

These are recommendations awaiting owner/design review, not defaults
implemented by this amendment. They do not choose price source priority,
currency conversion, lot pooling, tax, fee inclusion or acquisition-cost
semantics. Those stay under ADRs 0051, 0056 and 0059. The first adapter must
still distinguish product identity from listing, unit and price basis;
one ISIN can cover multiple listings with different prices.

### Proposed verification

No executable implementation is added in this proposal. The companion
plan specifies synthetic contract cases, migration assertions and query
cost gates. Before implementation, a fresh independent design reviewer
must check the two-time semantics, unknown/open-ended distinction,
relation interaction and retained-manifest behavior against existing
adopted-event and market-data contracts. After implementation, the
reviewer must run the contract cases and atomic-race tests on the exact
head and review ordinary latest-main integration.
A read retains the existing caller grant and whole-store boundary. Explicit
limits on identifiers, decision versions and returned entries are required;
overflow refuses the whole request. Operational output contains counts and
closed codes only, never an interval's free-text reason or provider facts.

## Amendment 2026-10-09: pure temporal selector

- Status: accepted (merged 2026-10-10 in #637).
- Date: 2026-10-09.
- Issue: part of #546; the issue remains incomplete.

### Context and options considered

The reviewed effective-identity proposal can be tested without choosing a
database journal or changing a financial consumer. Implementing a writer
first would mix its atomicity proof with temporal selection. This slice
instead adds the pure domain contract and synthetic selector, retaining the
existing current review queries and all their documented limitations.

### Decision

`selectInstrumentTemporal` takes a complete acceptance journal, all its
mapping and directed `listed_as` version members, explicit legacy records,
and a requested identifier closure. It verifies the common dense sequence,
canonical nondecreasing global acceptance time, epoch, exact membership and
single complete-version successor chain before selecting the cut. It then
resolves each series before applying effective dates or dispositions.

The caller must supply a versioned interval contract: half-open business
dates, a canonical named zone, whether deliberate open ends are allowed or
refused, and a reference role (`trade`, `position` or `price`). No field has a
default. This release supports provider-confirmed local dates only. Instants,
collector dates, mismatched roles or zones and missing dates remain
unresolved; no conversion is implemented. Unknown intervals are distinct
from explicit open ends. Relevant unlogged legacy records block use until a
logged version explicitly supersedes their exact series. Either an initial
logged version or a valid logged successor may name still-unsuperseded legacy
rows; each legacy row has one proved superseder at its honest acceptance cut.
All consumed arrays require an own element at every index before canonical
copying; a hole cannot denote missing evidence or an empty relation release.
Relations never
adopt a mapping; an applicable rejection of the mapped target conflicts.

The canonical selection pins its common resolved sequence/time, interval
contract, effective reference, complete membership of the selected versions'
acceptances, selected complete versions, relevant unlogged legacy records,
relation dispositions, evidence and all outcomes. `setVersion` digests this
body. The outer manifest also retains the requested mode/cut and standing.
Same-time instant cuts can advance provisionally; a retained sequence pin
reproduces its set, and becoming final alone leaves `setVersion` unchanged.

### Consequences, limits and verification

No schema, SQL, loader, temporal mutation, migration or financial consumer
uses this module yet. Complete supplied membership is not proof of database
atomicity or loader completeness. Synthetic B14/B15/B16/B20 checks cover only
malformed-snapshot refusal and input preservation, not writer races,
migration execution or guarded command provenance. The later writer must
prove those separately. Price/quantity/unit/currency/cost conversion and real
second-provider evidence remain pending. Domain CI and synthetic selector
tests verify the implemented cut, interval, relation, legacy and manifest
semantics; production was not accessed.

## Amendment 2026-10-10: local temporal journal storage primitives

- Status: accepted (merged 2026-10-10 in #652); no temporal command or route is
  enabled.
- Issue: partial B15/B16/B17/B20 evidence for #546, not product completion.

### Context, options and decision

A supplied-array selector cannot establish database atomicity. Reusing the
current mapping tables would assert historical periods that existing rows
never proved. CORE 0079 instead adds an append-only acceptance journal and
normalized version members. No old table, view or row is rewritten.

Members precede their seal in one existing command batch. Deferred foreign
keys prohibit committed unsealed rows; the seal checks exact member count,
global dense sequence, nondecreasing canonical time, current epoch and an
existing receipt/decision belonging to the same operation. The builder binds
the receipt and decision to the same principal. No new trigger reads command
tables, preserving their existing rebuild protocol; receipt existence is a
foreign key, and the seal-write principal guard plus deferred membership FK
make a mismatched decision roll back the complete batch.
One version per series per acceptance and exact latest predecessor checks
refuse forks. A sealed acceptance admits no later member. Update, delete and
replacement are forbidden. The builder validates the whole candidate snapshot
with the reviewed selector, copies input before asynchronous reads, and emits
only typed SQL statements plus a trusted expected-head/source-revision
precondition for the existing `receiptReservationWrite` mechanism. It does
not execute a batch, authenticate a caller, approve or create a decision.
The server clock argument is trusted internal context, not payload authority.

The bounded loader captures epoch/sequence/source revision, constrains all
journal/member reads to that cut, checks completeness and rechecks revision.
A concurrent legacy or decision change refuses the entire read. A later
journal-only append can leave the captured immutable cut unchanged. Legacy
mappings and listed-as rows retain explicit unlogged references, without
invented dates or targets. Budgets refuse, never truncate. D1 session ordering
is not treated as a transaction snapshot; no session API is added.

### Verification and remaining boundary

Synthetic SQLite and native D1 tests compose the real common receipt,
approval-consumption, plan-state and outbox writes with this primitive.
Competing reservations, missing members/seals/decisions, lagging clocks,
historical pins, bounded/concurrent reads and preservation of old schema and
legacy rows are tested. These are local synthetic proofs, not production.
The fixture's synthetic decision is not a registered temporal command.
A reviewed closed temporal payload/planner, immutable command provenance,
authorization/audit integration and shared HTTP/MCP/UI service remain required.
No prefix exception, grant, transport registration, financial consumer,
price/quantity/cost adapter or second-provider observation is introduced.

## Amendment 2026-10-10: refuse temporal-to-current command fallback

- Status: accepted (merged 2026-10-10 in #652).
- Issue: bounded refusal part of B14 / #546, not a temporal writer.

### Context and options considered

The pure selector's `contextId` is an unlabelled digest. Current identity and
relation commands do not accept or validate an interval bundle. Treating a
selector result as a current manual assignment would give it semantics the
server did not validate. Opening a temporal writer together with this guard
would conflate journal atomicity, authorization and interval policy proofs.
The selected option is to reserve explicit temporal provenance now, without
enabling a new kind or adopting a temporal decision.

### Decision

A selected result adds `contextRef = instrument-temporal:<contextId>`; the
existing digest, selection body and manifest remain unchanged. Callers naming
this result at a command boundary use `contextRef`, not the bare digest.
The shared plan, simulate and approve paths refuse that namespace with
`unsupported_semantics`, including empty and malformed suffixes. Commit
refuses a new effect before loading an approval or invoking a writer, but
returns a matching completed receipt first; an idempotency mismatch still
refuses. This applies to every currently supported command kind, not just
assignment, so changing the kind cannot turn temporal provenance into a
current mutation. Ordinary current/manual/candidate contexts keep their
existing authorization, revision, approval and audit requirements.

At the Processor plan boundary only an omitted `baseContextId` receives the
legacy current default. Explicit null, non-string, empty or overlong values
refuse instead of being relabelled as current. No Access, grant, delegation,
schema, stored evidence or financial policy changes.

### Limits and verification

This is a namespace refusal, not validation of an accepted temporal bundle.
A bare digest or an entirely omitted provenance field is not distinguishable
from an ordinary manual request. No temporal consumer may use that ambiguity
as an adoption path. The future temporal command must require a closed,
server-verified bundle and cannot be enabled by removing this guard alone.
Synthetic tests cover current assignment/release/relation plan refusals,
stored-plan simulate/approve/commit refusals, unchanged approval uses and
store snapshots, completed receipt replay, and the real Processor HTTP plan
boundary. B14's positive temporal provenance and B15/B16/B17/B20 database
integration proofs remain pending in the companion plan. The local storage
primitive amendment above supplies partial database proofs without enabling
a temporal command; #546 remains open.

## Amendment 2026-11-08: adopt SBI's bare domestic code onto its listing by rule

- Status: accepted (merged 2026-11-08 in
  [#1123](https://github.com/risu729/kogane/pull/1123))
- Date: 2026-11-08
- Issue: part of #546; Phase 3 unit 3g
  ([plan](../plans/2026-11-phase3-coverage-identity.md))
- Owner direction, 2026-11-08 03:16 UTC: matches that are almost certainly right
  (SBI's, for example) may be adopted automatically; the rest may be decided by
  an agent over MCP when judgement is needed
  (「SBIの照合とか、ほぼ確実に正しくできるものは自動でいいんですけど。LLM必要ならMCPでもいいが」).
- Carried by: `packages/domain/src/instrument-auto-adoption.ts` (the rule),
  `queryInstrumentAutoAdoptions` in
  `packages/application/src/query/instrument-resolution.ts`,
  `services/processor/src/instrument-auto-adoption.ts` (the lane), the
  `rule` recording of `executeIdentityCommand` in
  `packages/storage-d1/src/core/identity-commands.ts`, and the identity
  writer's guard in `packages/storage-d1/src/core/identity-store.ts`

### Context

The decision above lets nothing but a person's `identity.assign` adopt a
candidate. In production every candidate is one shape: on 2026-11-08 the
read answered 16 proposed candidates, all inside SBI Securities, each
between `mic-symbol/XTKS/<code>` (a held position on 東証) and
`sbi-security-code/JP/<code>` (the same code on a venue the SBI rule does not
map: `PTS（X）`, `東証（外）`, or no market), both stated in JPY, with
evidence `security-code-equal`, agreements kind, country and currency, and
gaps ISIN, market, share class and product class. A Japanese securities code
names one issue on every Japanese venue (a PTS trade is a trade in the listed
share), so a person reviewing these 16 learns nothing the stored facts do
not already say. Leaving them open keeps the instrument layer unresolved for
no benefit.

### Options considered

1. **Keep every adoption manual.** Rejected by the owner's direction: certain
   matches should not wait on a person.
2. **Adopt every candidate without a conflict.** Rejected: a code is a ticker
   in some markets and can be reused, a cross-broker pair depends on the
   other broker's rule, and an ISIN covers several listings. Those still need
   judgement.
3. **Write the adoption as a `manual` mapping under a system actor.**
   Rejected: it would claim a person decided, and a manual mapping is
   protected from automatic policy, so the record would misstate both who
   decided and what may override it.
4. **One closed, versioned rule for the one certain shape, written as a
   `rule` mapping revision with a `rule` assign decision and a lane audit
   record; everything else stays a candidate for a person or an agent.**
   Chosen.

### Decision

1. **Rule `instrument-auto-v1`** (`instrumentAutoAdoptions`) adopts a
   candidate only when all of these hold:
   - it is `proposed` with no hold; its only evidence is
     `security-code-equal`; it agrees on kind, country and currency;
   - the anchor is `mic-symbol` on XTKS, XNGO, XFKA or XSAP (the MICs the SBI
     rule maps) and the subject is `sbi-security-code` scoped `JP` with no
     RIC; both are of kind `security`, country `JP`, with the same code, and
     the code is a Japanese securities code (four characters, the first and
     third digits, the second and fourth digits or capital letters, so JPX's
     alphanumeric codes such as `130A` count and an eight-digit fund code
     does not); neither states an ISIN, a share class or a product class;
   - both identifiers are used by `sbi-securities` only, and every use states
     JPY (no unconfirmed currency);
   - no decision is recorded about either, as far as the candidate read
     sees: both current mappings are the identity rule's own, every
     identifier on the anchor's instrument is mapped by rule, the subject
     shares its instrument with nobody, and no `listed_as` relation in any
     status names either identifier or either instrument. The read covers
     identifiers that have a current observation, as the candidate page does;
     a manual mapping of an identifier no current observation names is not
     seen, and stops nothing (the subject's own mapping is read at its
     current revision, and the write's expected revision refuses a later
     change);
   - the subject is unambiguous: this is its only candidate and it is in no
     separated pair (a code held on 東証 and 名証 gives the bare code two
     candidates and is left to a person).
2. **The write.** An `assign` identity command for the subject onto the
   anchor's current instrument, with actor `rule:instrument-auto-v1`,
   verification `server`, operation id
   `instrument-auto-v1:<subject identifier>:r<subject revision>` (a resend
   replays), the subject's revision as the expected revision, and a guard
   that the anchor's current mapping is still the rule revision the read saw
   on the same instrument. It appends a `rule` mapping revision and a `rule`
   `assign` decision whose evidence is the new mapping and both identifiers,
   with a reason naming the rule, the code and the listing. CORE 0029 already
   allows a `rule` decision on a `rule` mapping; no migration. `rule` is
   accepted only for `assign` by a `rule:` actor; no HTTP, MCP or UI path
   passes it.
3. **The lane** `instrument_auto_adoption`, right after `identity_sweep`, no
   flag. Each tick a gate counts the pairs of the shape on two instruments,
   both mapped by rule, from `instrument_identifiers` and the current
   mappings only (key seeks; no observation table). Zero ends the tick. Else
   the full candidate read decides, at most once an hour (judged by the
   lane's own `processor_lane_ticks` row with `evaluated: true`), under the
   page's bound of 500,000 current identity observations (past it the tick
   fails with `IdentityObservationBoundExceeded`), and at most 50 adoptions a
   tick are written. Its tick counts are `pairs`, `evaluated`, `eligible`,
   `adopted`, `conflicts` and `refused`; each tick that wrote is one `lane`
   audit record naming the decision rows (ADR 0064, principal
   `lane:instrument-auto-adoption`).
4. **Not reverted by a policy version.** The identity writer no longer
   appends a new rule revision over a current `rule` mapping onto another
   instrument than the identifier's own. Only an adoption produces one; before
   this amendment the writer only ever mapped an identifier onto its own
   instrument, so nothing else changes.
5. **New identifier state `resolved-by-rule`** in
   `IDENTIFIER_RESOLUTION_STATES`: an identifier shares its instrument, no
   manual mapping among the sharers explains it, and a `rule` assign decision
   at a sharer's current revision does. `resolved-by-decision` still wins
   when a manual mapping is among the sharers, and `shared-without-decision`
   stays for a share no recorded decision explains. The facts read marks the
   current mapping with that decision (`ruleAdopted`, a seek on
   `decision_revisions_subject`). The coverage answer (ADR 0073) gains the key
   with its schema version unchanged: every reader in the repository checks
   the keys against the shared list. The page shows it as
   `自動規則により同じ銘柄`.
6. **Corrections.** A person or an agent undoes an adoption with
   `identity.assign` of the subject back onto its own instrument (a manual,
   protected mapping the rule never touches; the pair is then proposed again
   and can be closed with `relation.reject`). A later `release-override` of
   that manual mapping hands the subject back to automatic policy, which may
   adopt it again. An anchor a person re-maps between the read and the write
   stops the write (the guard), and an adopted pair is never re-adopted.

Everything outside the shape stays a candidate with its `identity.assign` and
`relation.reject` commands, decided by a person on the page or by an agent
over MCP (`kogane.instruments.candidates`, then the change lifecycle).

### Consequences and limits

- This narrows "nothing adopts on the server" above, and INV07's "rule
  proposals only propose", by one recorded rule decision, as the
  provider-link acceptance of `rule:reconciliation-v1` does for reconciliation.
- Expected in production after the first evaluation: the 16 sbi-securities
  pairs `adopted`, their 32 identifiers `resolved-by-rule`, the other 8 SBI
  Securities identifiers `no-candidate`.
- What an adoption moves: the subject's current mapping. Readers keyed by the
  current instrument now see one instrument for the listing and the bare
  code: the reported-state rows name the listing's instrument for a bare-code
  row. The holdings change (ADR 0075) keys rows by the provider's market text
  and code, so it pairs a bare-code row with a listing row only where that
  text alone did not decide the identifier; such a pair no longer reports
  `instrument_differs`. Valuation and the report job still key
  prices by the provider-local `instrument:<source>:<market>:<code>`, and the
  lot adapter (ADR 0059) is served by no route; a lot query over the bare
  code's old instrument would name it remapped (`needs_review`).
- A Japanese code reused after a delisting is the risk this rule accepts:
  the candidate read compares no period (Consequences above), and the rule
  adopts on the code. Inside one source, with both identifiers in current
  published observations, that means SBI shows one code for two issues at
  once, which a person corrects as in Decision 6.
- Cost: the gate walks the listing identifiers on the four MICs by their
  `(namespace, scope)` key range, with a key seek for the bare code and for each
  current mapping (the plan without table statistics); the full read is the walk
  of the Cost section above (about 0.8 to 0.95 s per 100,000 observations on
  workerd), at most 24 times a day and only while a pair of the shape waits.
  Remote D1 is still unmeasured.
- Cross-broker codes, foreign codes, ISIN and RIC pairs, and a code listed on
  two Japanese exchanges stay for a person or an agent. A later version of the
  rule widens the shape only with production evidence.

### Verification

- `packages/domain/test/instrument-auto-adoption.test.ts`: the shape adopted on
  each Japanese MIC and for an alphanumeric code; a fund-length code, another
  country, MIC, namespace, source or kind, an ISIN, RIC, share class or product
  class, a non-JPY, several, missing or unconfirmed currency, a manual mapping
  on either side or on the anchor's instrument, a `listed_as` relation in any
  status naming either side, and two listings of one code are all left proposed;
  an adopted pair is not adopted again and reads `resolved-by-rule`, and a
  manual sharer still reads `resolved-by-decision`.
- `services/processor/test/instrument-auto-adoption.test.ts`, over CORE
  migrations with identifiers written by the production identity writer from
  synthetic SBI rows: the lane adopts as revision 2 (`rule`) with a `rule`
  decision of `rule:instrument-auto-v1` naming both identifiers, protects
  nothing, shows in the history as automatic, and the next tick's gate finds
  nothing; a re-identification under a later policy version keeps the
  adoption; declined shapes stay proposed while the gate still counts them;
  the full read runs at most once an hour; a person's undo is not re-adopted;
  a moved anchor stops the write; `rule` is refused for a non-rule actor and
  for a release; the gate's plan names no observation table.
- The lane tick, invocation probe, lane audit and lane order tests in
  `services/processor/test/`, the coverage contract and API tests, and the
  page's coverage table test, each with the new lane or state.
- After deploy: `kogane.instruments.coverage` and
  `kogane.instruments.candidates` (`view: "decided"`) in production.

## Amendment 2026-11-08: adoption and keeping apart pin the whole pair

- Status: accepted (merged 2026-11-08 in
  [#1128](https://github.com/risu729/kogane/pull/1128))
- Date: 2026-11-08
- Carried by: `packages/application/src/operations/pair-references.ts` and its
  calls in `packages/application/src/operations/targets.ts`,
  `packages/application/src/command/approve.ts` and
  `packages/application/src/command/commit.ts`;
  [change lifecycle](../change-lifecycle.md#pair-pins)
- Related:
  [ADR 0077's amendment of the same day](0077-account-connection-candidates.md#amendment-2026-11-08-a-pair-plan-pins-every-reference-of-the-pair),
  which states the mechanism for both families

### Context

A candidate's status reads both identifiers' mappings and `listed_as` in both
orientations (from each identifier's current instrument to the other
identifier), but the adoption plan pinned only the two mappings and the
keep-apart plan only its own `listed_as` triple. A rejection recorded in the
other orientation between plan and commit left an adoption fresh, and an
adoption recorded in between left a keep-apart fresh.

### Options considered

The options are ADR 0077's amendment's (a new pair subject kind in the shared
revision guard, a candidate-read recheck at approval and commit, or pinning
every reference with the existing subject kinds); the third is chosen here for
the same reasons.

### Decision

A candidate adoption (`identity.assign` with candidate provenance) and a
`listed_as` decision whose evidence names exactly the subject and one other
identifier (the candidate's keep-apart payload) each pin both mappings and
both orientations: `listed_as` from the target instrument (the adoption's
target, which the planner requires to be the anchor's current instrument, or
the keep-apart's own `fromRef`) to the subject and from the subject's current
instrument to the anchor. Every one of them is a function of the two pinned
mappings, so the set cannot change while the plan is fresh. A decision under
any of them between plan and commit makes the plan stale (`stale_context`). No
migration and no new subject kind.

A `listed_as` decision whose evidence does not name exactly the subject and
one other identifier (none, one, two without the subject, or three or more)
names no pair and pins only its own triple, and that is all it needs. Its
triple names one instrument and one identifier. The candidate read applies it
to the pair of that identifier and each identifier mapped to the instrument
when the read runs, so the pairs it keeps apart are a set that follows
mappings recorded after the commit, not a pair the plan could pin. The plan
shows only the triple, and only a decision under that triple changes it.
Pinning every identifier mapped to the instrument, with each one's reverse
orientation, was considered and rejected: it would refuse the plan over pairs
it never showed, and could not bound a decision whose reach is read afresh on
every candidate read. Evidence of three or more identifiers names no single
other identifier, so it names no pair either.

A hand-built `listed_as` payload whose evidence names the pair but whose
`fromRef` is not the anchor's current instrument is pinned as above: its own
triple, both mappings and the reverse orientation, not `listed_as` from the
anchor's current instrument. Its triple is then no reference of the pair, and
the pinned anchor mapping keeps it so until the commit, so the commit cannot
change the pair's candidate; the candidate read applies it as it applies a
decision that names no pair. The extra mapping pin can only refuse the plan.

### Consequences

- An adoption or keep-apart plan made before this amendment pins fewer
  references than its planner now records, so it is stale at simulation and
  refused (and marked stale) at approval and commit; it is planned again.
- A keep-apart plan now also goes stale when either identifier's mapping gets
  a new revision, as an adoption plan already did.

### Verification

`packages/application/test/pair-pins.test.ts` (both plans pin the same four
references; a reverse-orientation rejection makes the adoption stale; an
adoption makes the keep-apart stale, and neither commit writes; a `listed_as`
plan whose evidence names none, only the subject, two without the subject or
three identifiers pins its own triple only and commits after a rejection in
the reverse orientation; a plan naming the pair from another instrument does
not pin the pair's forward orientation, commits after a decision under it and
leaves the pair's candidate status unchanged) and
`packages/application/test/instrument-candidate-anchor.test.ts` (the adoption
plan's pins).

## Amendment 2026-11-19: the adoption re-checks `listed_as` when it writes

- Status: accepted (merged 2026-11-20 in
  [#1430](https://github.com/risu729/kogane/pull/1430))
- Date: 2026-11-19
- Carried by: `INSTRUMENT_AUTO_ADOPTION_SQL.adoptionGuard` and
  `adoptInstrument` in `services/processor/src/instrument-auto-adoption.ts`;
  [identity](../identity.md#automatic-adoption-rule-instrument-auto-v1),
  [processor](../processor.md#6-lanes)
- Amends:
  [the 2026-11-08 amendment](#amendment-2026-11-08-adopt-sbis-bare-domestic-code-onto-its-listing-by-rule),
  Decision 2 (the write's guard)

### Context

Rule `instrument-auto-v1` adopts a pair only when no `listed_as` relation, in
any status, names either identifier or either instrument (Decision 1). That
was checked only by the candidate read. The write's guard checked the
subject's revision and the anchor's mapping, and a `listed_as` decision does
not move either: a person's keep-apart (`relation.reject` of `listed_as`, the
candidate's own command) or an agent's `listed_as` proposal committed after
the lane's read and before its write did not stop the adoption. The rule then
re-mapped the subject onto the anchor's instrument over a recorded rejection,
an automatic change of adopted state against a decision (INV07). The window
is the lane's read (about a second per 100,000 identity observations) plus
the writes before it in the tick. The purchase lane's provider-link merge
already re-checks a reviewer's decision inside its batch
([economic events](../economic-events.md#pending-to-posted-links)); this
write did not.

### Options considered

1. **Re-run the candidate read inside the write.** Rejected: the read walks
   every current identity observation and cannot be one batch condition.
2. **Pin the pair's `listed_as` triples by row count, as a plan does.**
   Rejected: the rule's condition is any relation naming either identifier
   or either instrument, in any orientation, not the pair's two triples.
3. **Re-check the rule's own condition as a keyed `NOT EXISTS` in the guard
   (chosen).** It is the same set the read checks, read by
   `entity_relations_to` and `entity_relations_from`.

### Decision

The write's guard (`adoptionGuard`) holds only when, in the same batch as the
mapping revision and the decision:

- the anchor's current mapping is still the `rule` revision the read saw, on
  the target instrument (unchanged);
- no `listed_as` row, of any status, has `to_ref` `identifier:<anchor>` or
  `identifier:<subject>`;
- no `listed_as` row, of any status, has `from_ref` `instrument:<target>` or
  the subject's current instrument (the instrument of the revision the
  command expects).

Otherwise the command writes nothing and answers `target_missing`, which the
lane counts as `refused`. The next evaluation reads the relation and leaves
the pair to a person. No migration, and nothing else about what the rule
adopts changes.

### Consequences

- A keep-apart or a `listed_as` proposal recorded while the lane runs is
  never overridden by the rule.
- Limit, unchanged by this amendment: a manual mapping of a third identifier
  onto the anchor's or the subject's instrument recorded between the read and
  the write is not re-checked (Decision 1's "every identifier on the anchor's
  instrument is mapped by rule" and "the subject shares its instrument with
  nobody"). `instrument_mappings` has no index by instrument, so the check
  would scan the table; a person who wants the pair apart records the
  keep-apart, which this guard does see.
- Cost: four key seeks of `entity_relations` and one of the subject's
  mapping per adoption, at most 50 a tick.

### Verification

`services/processor/test/instrument-auto-adoption.test.ts`, synthetic SBI rows
only: the lane, run over a database that records a person's keep-apart (through
the change lifecycle) after the lane's read and before its first write, writes
no mapping revision, decision or ledger row and leaves the candidate `rejected`
and the subject `kept-separate`; the same with an agent's `listed_as` proposal
in the other orientation; both fail on the guard this amendment replaces (the
rule adopted the pair). A `listed_as` row from the target instrument, from the
subject's instrument, to the anchor or to the subject, each with an unrelated
other end, refuses the write on its own; one naming none of them, or another
relation kind naming the pair, does not. The guard's plan without table
statistics is key searches only, of `entity_relations_to`,
`entity_relations_from` and the mappings' `(identifier_id, revision)` key. The
anchor-moved test now runs through `adoptInstrument`.

## Sealed instrument references (2026-12-23)

- Status: accepted (merged 2026-12-23 in
  [#2161](https://github.com/risu729/kogane/pull/2161))
- Date: 2026-12-23
- Amends the facts read and cost model of 2026-10-09
- Related: [issue 1952](https://github.com/risu729/kogane/issues/1952)

### Context

In December the first part of the facts read alone took 4.5 seconds and
read 2,352,011 rows on CORE. Candidate review, coverage and pending decisions
can request these facts together, exhausting D1's shared budget. Keeping the
review's observation limit does little to reduce work below that limit.

### Options

1. Start from eligible identifiers in the original uses table. The join to
   observations alone took 1.7 seconds on CORE before checking publication,
   policy and currency.
2. Index the references carried by each sealed identity run. The identity
   seal is already atomic and immutable. The lookup can avoid unrelated uses
   while retaining every input to the existing rules. Chosen.
3. Maintain current facts in READ. This needs freshness and invalidation
   across publication, visibility, eligibility, policy, mappings and relations.
   An outdated fact could affect a candidate immediately after a decision.

### Decision

CORE 0147 stores each distinct tuple of run, identifier, security role flag and
the security's two companion identifiers (`trade-unit`, `unit`). Each new seal
inserts the same tuples for that run in the sealing transaction. Unsealed work
stays out of the lookup. A failed insert rolls back the seal, so resuming the
writer can complete it. The existing source revision for the seal covers the
change. This derived table carries no independent decision or evidence.

Each tuple retains the least observation id witnessing it. A guard checks
that exact observation, its roles and its seal by key. It checks membership
in the witness's at most four non-null identifiers. Putting the identifier
equality inside the lookup let a planner without statistics choose every
historical use of a currency for each seal. Another observation with the same
tuple cannot add a duplicate. Every valid tuple is present
once the seal transaction commits, so a later insert either lacks a valid
witness or duplicates a tuple. Guards also reject updates, deletes and
replacement. The table has no rowid that could replace a different entry.
The ledger protects these references as append-only identity inputs.

CORE 0147 creates the table and the seal trigger. CORE 0148 to 0151 then add the
references of older seals, a quarter of the run id range each, and 0151 adds the
guard. D1 allows 30 seconds for one migration file, not for one statement. A
seal made between two files adds its own references, and the later file skips
them. If a file fails, nothing of it is kept and no Worker is deployed. The next
deploy continues from that file. If the same file keeps failing, split its range
in a new commit: no reader uses the table until all of them have run.

The reader looks up current security, crypto and product identifiers.
The primary key supplies the run ids first and then their references.
An automatic index on the smaller set of current runs helps avoid a large
temporary index over every matching reference. Collapse duplicate reference
tuples per source before resolving unit namespaces.
Only runs containing them need publication and visibility checks. For each
parse, a newer eligible seal supersedes the older run even when that newer
run has no uses. Apply the visibility, successful-unit and run policy of
CORE 0118 at read time. The source comes from the artifact as guaranteed
by CORE 0018's observation provenance guard. Resolve the trade-unit namespace,
currency fallback and mapping decisions on each request. Retain the same
ordered distinct facts, overflow refusal and 500,000-observation guard.

### Consequences

The reader still visits historical references to eligible identifiers.
Many versions or distinct references in one portfolio can increase cost.
An unrelated identifier adds no seek to the facts query, though published
parse counts still affect the separate observation guard. Each seal pays for
the identifier references it adds. Rolling back the reader can leave the
table and triggers in place. If a backfill needs repair, switch the reader
back first, build a replacement from the immutable uses joined to seals in
a forward migration and verify both set differences before restoring the
reader.
No owner decisions or publications need replay.

### Verification

- `instrument-facts-current.test.ts` compares the frozen read on six seeded
  histories, partial runs, late seals, superseding policies with no uses,
  publication changes, exclusion and successful versus failed units.
  It also checks forged, duplicate, unsealed and replacement writes and
  direct update and delete attempts.
  `instrument-resolution-scale.test.ts` checks ordered equality and key
  searches for eligible references, publication, newer policies and the
  per-run seal and provenance checks without table statistics. It explains
  the actual trigger predicate against a proposed row. The App scale test
  keeps the original bulk writes and checks that two uses of one currency for
  each identity observation collapse to 8,692 sealed references across the
  two policies. No unsealed policy contributes a reference.
- On the two-broker 12-day fixture with 720 observations, Miniflare D1 read
  7,039 rows for the frozen query and 4,431 for the replacement. Adding
  24 runs of 250 currency-only transactions each raised the former to
  31,543. The latter stayed at 4,431. Both returned the same 86 facts.
  Three simultaneous replacement reads finished in 41 and 57 ms overall.
  Re-identifying one 40-observation portfolio and one 250-observation
  transaction run preserved the result. The seal statements, including
  existing guards, read 713 and 1,524 rows and each took 7 ms.
- A separate Miniflare load check substituted an identically keyed synthetic
  table with 40 eligible identifiers on each of 2,339 current runs. This
  exercises 93,560 references independently of seal validation. One call
  read 412,669 rows in 173 ms. Three concurrent calls completed in 540 ms
  overall. Excluding alternate runs reduced the read to 316,759 rows
  in 137 ms.
- A separate local Miniflare migration used hash-shaped synthetic keys and
  the three input tables at the December 21 counts of 76,318 seals, 560,774
  observations and 616,634 uses. Two currency identifiers plus 55,860 security
  uses produced 132,178 references in this synthetic distribution.
  The backfill read 2,542,853 rows in 4.97 s. The whole migration took
  5.05 s and added 34.4 MiB on this fixture, all in one file. Remote D1 allows
  [30 seconds for one request](https://developers.cloudflare.com/d1/platform/limits/),
  which is one migration file.
- In production on 2026-12-23 UTC the backfill's read in one part took 11.3 s,
  read 2,531,701 rows and gave 72,453 references, without writing them. One
  sixteenth of the run ids took 0.95 s and read 157,111 rows, so a quarter is
  about 4 s.
- Deployed on 2026-12-23 UTC. Splitting the backfill was right for the 30-second
  limit but not enough: D1 also refuses work past a limit on resources in ten
  seconds (code 7429), and wrangler applies the files back to back. The first
  part took under 7 s and the second was refused at once. Three deploys applied
  the four parts, and a fourth released the Workers. The previous Workers kept
  serving meanwhile.
- Measured in production afterwards (aggregate reads). No reference of any
  sealed run is missing, checked by set difference over all run ids. The facts
  read up to its distinct references reads 113,333 rows in 0.09 to 0.42 s; the
  same part of the previous query read 2,352,011 rows in 4.5 s on 2026-12-12.
  Three concurrent reads were all answered, and so were three concurrent calls
  of `kogane.decisions.pending`, instrument lines included.
