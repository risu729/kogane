# ADR 0126: One compact list of what waits for the owner's decision, as `kogane.decisions.pending` and on ホーム

- Status: accepted (merged 2026-11-20 in
  [#1457](https://github.com/risu729/kogane/pull/1457)). A new published MCP
  tool (`kogane.decisions.pending`) and a new operator route: the owner's
  approval was required before merge, as for every published tool change. The
  owner allowed new tools where needed for issue #1414 (2026-11-19, "you may add
  new tools if needed"); that allows the proposal, not this tool.
- Date: 2026-11-19
- Tracking: [issue 1414](https://github.com/risu729/kogane/issues/1414), gap G9
  of the MCP everyday-questions audit
  ([its plan](../plans/2026-11-mcp-everyday-questions.md), merged in
  [#1449](https://github.com/risu729/kogane/pull/1449); question Q20, "what is
  waiting for my decision?")
- Related: [ADR 0081](0081-ui-parity-through-mcp.md) (UI/MCP parity, one
  service), [ADR 0084](0084-mcp-operator-authority-without-delegation.md) (MCP
  clients hold the operator's authority), [ADR 0001](0001-domain-axes.md)
  (INV05, INV07), [change lifecycle](../change-lifecycle.md)

## Context

The owner asked for MCP improvements so that everyday questions take one or
two calls, each answer under 8 KB (#1414). "What is waiting for my decision?"
took about five calls and 150–400 KB on main (`c9cd0c9`): the grouped card
settlement list, the account and instrument candidate reviews, the purchase
explanation pages (pending-to-posted candidates) and the re-survey read, each
shaped for its page, and the client had to find the open items in each and
count them. No page gathered them either: the 確認 page (`/confirm/:planId`)
shows one plan, and ホーム shows the evidence store's counts.

What waits for a decision today, by the change lifecycle and the review pages
(main `3ec7454`):

- card settlement candidates no decision names, per statement (カード照合,
  `card-settlement.accept` / `.reject`);
- accounts those candidates need an ownership decision for (the ownership
  review, `relation.accept` of `liable_party` / `beneficial_owner`, ADR 0082);
- proposed account connection candidates, `open` and `held` (ADR 0077);
- proposed instrument candidates, `open` and `held` (ADR 0055);
- stage-B `pending_to_posted` proposals (the pending-to-posted link review);
- re-survey proposals no decision names (ADR 0050; the line
  `maintenance-survey.proposal` was removed with that lane on 2026-12-24,
  [ADR 0050, 2026-12-24 amendment](0050-maintenance-survey-proposals.md#amendment-an-agent-re-reads-the-pages-twice-a-month-the-lane-is-removed-2026-12-24));
- change plans planned or approved and not yet expired (the 確認 page).

Not decidable or not listed today: own-transfer and economic-event proposals
(no planner registered, `ECONOMIC_EVENT_PLANNERS` is empty); the card
purchase review kinds (refused until a planner exists); relations an agent
recorded with `kogane.reconcile.propose` (no page or tool lists them, and
`entity_relations` has no index on status); unresolved account mappings
(nothing proposes a mapping).

## Options considered

1. **A view on an existing tool.** `kogane.store.read` (`overview`) is the
   evidence browser's store overview, served by the observation API rather
   than `packages/application`, and its page is about observations; the
   command tools read or decide one plan; `kogane.capabilities` reports the
   grant. Each candidate review is shaped around one queue. None fits without
   giving a tool a second subject.
2. **A new read tool with its own route and one shared service (chosen).**
   `kogane.decisions.pending`, `GET /api/v2/decisions/pending` and the ホーム
   page's `判断待ち` panel all call `readPendingDecisions`.
3. **Count in the client from the existing tools.** The current state; five
   calls and up to 400 KB.

## Decision

1. **One service.** `readPendingDecisions`
   (`packages/application/src/query/pending-decisions.ts`) answers
   `kogane-pending-decisions-v1`: one line per kind, in the closed order of
   `PENDING_DECISION_KINDS` (`packages/domain/src/pending-decisions.ts`):
   `card-settlement.statement`, `card-ownership.account`,
   `account-candidate.open`, `account-candidate.held`,
   `instrument-candidate.open`, `instrument-candidate.held`,
   `pending-posted.link`, `maintenance-survey.proposal`, `change-plan.open`.
   The route (operator-only, the operator reading with the authority of
   ADR 0084), the agent HTTP route and the MCP tool are adapters over it, and
   the panel reads the route (ADR 0081 point 2). `/api/meta` advertises the
   route as the `pendingDecisions` capability, and the panel reads it only
   where it is advertised, so a store without it (the local evidence
   browser) is never probed. The answer carries no total;
   the panel's header sums the counted lines and says `以上` when a line is
   cut at its bound or is `unavailable` for any reason but `not_served`, so
   it never reads as complete when it is not (INV05). A read that fails
   after an earlier answer shows the failure and no total, never the
   earlier answer's total beside it.
2. **A line.** `count`, `complete` (false when the count reached `countBound`,
   1,000: at least that many), the first `ids` (at most 5 and 640 bytes),
   `oldestAt` with `timeBasis` (`created`, or `not_recorded` for the derived
   account and instrument candidates, which carry no proposal time), and the
   `handler`: the existing page and read tool, the argument an id goes in, fixed
   arguments, and the path that decides it (`kogane.command.plan`,
   `kogane.command.approve` or `kogane.schedules.survey.decide`). A line the
   deployment does not serve, the grant cannot read or whose own read refuses
   past its bounds is `unavailable` with `not_served`, `unauthorized` or
   `budget_exceeded`; the other lines still answer. Closed codes only; no
   amount, label or provider text. A line needs the capability the catalogue
   gives its handler's read tool (`PENDING_DECISION_CAPABILITIES`):
   `records.read` for the card settlement, ownership, candidate and
   pending-to-posted lines, `schedules.read` for the survey line
   (`kogane.schedules.survey.read`) and `interpretation.propose` for the plans
   line (`kogane.command.simulate`). Without it the line is `unauthorized` and
   its table is not read, so the summary shows no id the grant could not read
   through the line's own tool: the HTTP agent route's reader grant (a browser
   subject in neither `OPERATOR_SUBJECTS` nor `AGENT_GRANTS`) sees no plan id,
   as the command routes refuse it.
3. **Each line counts its own list.** The account and instrument lines run
   their reviews' own bounded reads and view filters
   (`accountCandidateView`, `instrumentCandidateView`, exported for this). The
   survey line counts what the survey read's `attention` counts, for the
   grant's `scheduleSources`. The card settlement line counts statements with
   an undecided candidate and no live acceptance; it does not judge readiness
   (the statements page judges it ten statements at a time, through the keyed
   readiness CTEs, which over every undecided candidate would cost seconds).
   The ownership line counts each (role, account) such a candidate resolved
   with no current accepted claim, and lists the candidate whose ownership
   review shows it. The pending-to-posted line counts undecided stage-B
   proposals; the plans line plans planned or approved whose `expires_at` is
   after now.
4. **Bounded reads.** The card settlement lines read the candidates once (as
   the statements page's `GROUP BY` does) with each decision, each statement's
   candidates and each ownership claim by key; the pending-to-posted and plan
   lines read one index range each (`reconciliation_proposals_status`,
   `change_plans_status` from 24 hours back, the longest a plan lives), capped
   at `countBound` + 1 rows; the survey line reads the proposals with each
   decision by key, as the survey read does, capped the same way.
5. **Not counted, and said so.** `notCovered` names the queues left out with a
   closed reason: `economic-event.proposal` and `card-purchase.review`
   (`no_decision_path`), `relation.agent-proposal` (`no_list`),
   `identity.unresolved-mapping` (`no_proposal`). A kind is added to the
   summary with its read, or listed there.
6. **Reads only (INV07).** The service decides, proposes and writes nothing;
   each served agent call records one R0 audit read (catalogue entry
   `decisions.pending`, `records.read`).

## Consequences

- Q20 is one call, under 8 KB: nine lines of about 300 bytes plus at most
  640 bytes of ids each (the size test fills every line with the longest ids
  its kind can have).
- The answer does not say whether a settlement statement's lead is ready to
  accept; an agent reads the statement through the handler for that. A count
  of statements whose every candidate is blocked (for example by a changed
  statement) still counts them: they still wait for a decision (reject, or
  the ownership review), not for nothing.
- The pending-to-posted ids cannot be passed to `kogane.purchases.explain`,
  which takes a purchase or a period, not a proposal; the candidate shows
  under its purchase.
- The account and instrument lines cost what their reviews cost (the instrument
  review reads the sealed references of eligible identifiers since
  [ADR 0055's section of 2026-12-23](0055-instrument-candidates.md#sealed-instrument-references-2026-12-23),
  and is refused past 500,000 current identity observations); the summary is a
  read for a person or an agent asking, not a lane.
- New published tool, route and panel: one more adapter each, mapped in the
  UI/MCP parity guard.

## Verification

- `packages/application/test/pending-decisions.test.ts`: an empty store (every
  line zero, no id, no time); the card settlement and ownership lines against
  the カード照合 list's own SQL (statement pages, then each statement's
  candidates) on four random synthetic stores, with an ownership reference
  written in TypeScript, drawing waiting and decided statements and owned and
  unowned accounts; the account and instrument lines against
  `reviewAccountCandidates` and `reviewInstrumentCandidates` (`total` and
  first ids, `open` and `held`); a store past the instrument read's bound
  (those lines `budget_exceeded`, the others counted); pending-to-posted
  proposals (decided, other kind and other stage left out) against the
  purchase page's candidate reader; survey proposals for every source and a
  grant's sources; plans planned, approved, committed, stale and expired, and
  a plan expiring between two reads; the count bound; grant refusals before
  any read; `not_served` and `unauthorized` lines, each line's capability
  equal to its handler tool's catalogue capability, and a reader grant's
  plans and survey lines refused without reading their tables; the id bounds
  and the
  8 KB worst case; every answer against the wire contract; plans without
  table statistics; and that no read changes the store.
- `services/processor/test/pending-decisions.test.ts`: on workerd's SQLite
  with every CORE migration, the survey line equals `maintenanceSurveyView`'s
  `attention` and list for every source and three source scopes, the plans
  reach decisions, relations and plans by key, and the read writes nothing.
- `services/app/test/pending-decisions-api.test.ts`: the route, the agent
  HTTP route and MCP give the same answer (but `asOf`), valid against the
  contract and under 8 KB; operator-only, GET-only, no parameter; the grant
  refusals; the audit read; no write. The UI/MCP parity guard maps the route
  to the tool.
- `apps/web/test/pending-decisions.browser.test.ts`: the panel lists every
  kind, links to the deciding page, says why a line is unavailable, passes the
  accessibility audit, and is absent for a caller the route refuses; its total
  is exact with every line complete or `not_served`, and says `以上` for a cut
  line, a `budget_exceeded` line and an `unauthorized` line, each on its own;
  a read that fails after an answer leaves the header without a total until
  a read succeeds again; the wire contract refuses lines the summary cannot
  produce.

## Amendment 2026-12-11: count questions, not rows

- Status: accepted (owner, merged 2026-12-11 in
  [#1930](https://github.com/risu729/kogane/pull/1930)).

### Context

On 2026-12-11 the owner found far too many decisions waiting (in Japanese:
"未判断の候補多すぎる", "far too many undecided candidates"). The summary
counted rows, not questions. The pending-to-posted line counted 985 stage-B
proposals: stage B proposes one candidate per posted row of the card within the
date window, so 121 purchases waited on those rows. The card settlement line
counted 53 statement keys for 33 card months: one month has two keys when it is
read through two producers or namespaces (an importer-era and a collector-era
capture). A month accepted under one key still showed its other key as waiting,
although the acceptance guard refuses every candidate of it
(`allocation_already_used`, [card settlements](../card-settlements.md)). The
owner approved counting per question (2026-12-11 15:17 UTC, the count cleanup of
the auto-match proposal).

### Decision

1. **`pending-posted.link` counts purchases.** A purchase is its pending
   row's recognition key (source, producer, namespace, card account and
   provider row id, as the purchase page's candidate reader keys it), else the
   pending ref; a re-capture of the same pending row is the same purchase. Each
   purchase's id is its oldest waiting proposal, oldest first. The rows are read
   as before, through `reconciliation_proposals_status`, up to `countBound` + 1;
   the purchases are counted among the first `countBound` rows, and
   `complete` is false when more rows wait. A cut count is then a lower bound
   below or at the bound, so the wire contract admits any cut count from 1 to
   `countBound` (it admitted only the bound), and the panel still says `以上`.
2. **`card-settlement.statement` counts card months.** A waiting statement
   whose lead states its source, resolved account and period (`month`) is
   counted with the other waiting statements of that month; one that does not
   is its own. Each month's id is its newest lead.
3. **An accepted twin that is still current covers a statement.** A waiting
   statement is left out of the settlement and ownership lines when another
   statement key of the lead's month has an accepted candidate (its newest
   decision) with the lead's statement total, due date and bank debit (by its
   provider identity: the bank key's source, account and provider row id, so
   another producer's capture of the same debit counts), and that
   candidate's own review shows its statement, debit and owners current (no
   `statement_changed`, `bank_debit_changed` or `ownership_changed`). A twin
   that changed after acceptance keeps the statement counted: the acceptance
   may need a withdrawal. The twin is found by
   `card_settlement_candidates_statement_period`, and only the twins are
   judged for readiness (`CARD_SETTLEMENT_REVIEWS_OF_SQL`): the candidate
   page's own readiness read, run only when a twin exists. Total and due date
   are compared as stored JSON text, so a value written otherwise, or a
   missing one, is no twin and the statement stays counted.

### Consequences

- The counts answer how many questions wait. The ids still name one candidate
  per question, so the handlers are unchanged.
- The settlement line now judges readiness for the accepted twins only. The
  statements page still lists every statement key, so its rows can exceed the
  count.
- Two purchases read as one only when their pending rows share a recognition
  key. A provider that re-keys a pending row (a new provider row id) still
  shows it twice until recognition merges the rows.

### Verification

`packages/application/test/pending-decisions.test.ts`:

- a purchase waiting on several posted rows, in two captures of its pending
  row, is one question; another purchase is another; a decided row is left
  out; a ref with no canonical row is its own purchase; past the bound, many
  rows of two purchases count two, cut, and the answer passes the wire
  contract;
- on random stores the settlement line counts per card month what the
  カード照合 list shows, with its leads and oldest time;
- on eight random stores with two statement keys of one month, a statement
  whose accepted twin is current is left out and one whose twin changed is
  counted; statements of the month with another total, due date or bank debit
  are never covered, and one citing another producer's capture of the twin's
  debit is;
- every table is still reached by key or by one index range.

## Amendment 2026-12-12: an overloaded store costs one line, and the heavy read runs last

- Status: accepted (merged 2026-12-12 in
  [#1951](https://github.com/risu729/kogane/pull/1951)).

### Context

On 2026-12-11 `kogane.decisions.pending` answered
`{"error":"catalogue_read_failed"}` five times between 14:57 and 14:58 UTC,
and once at 14:48 UTC. Workers Logs show each failure as
`{"event":"catalogue_read_failed","errorKind":"overloaded","attempts":3}`
after 7 to 15 seconds: D1 refused a read as overloaded, and the catalogue
wrapper's two repeats (after about 0.5 and 2 seconds, ADR 0081 amendment
2026-12-05) were refused too.

The instrument lines' read, `INSTRUMENT_FACTS_SQL` (the instrument candidate
review's facts), walked every current identity observation until
[ADR 0055's section of 2026-12-23](0055-instrument-candidates.md#sealed-instrument-references-2026-12-23):
on 2026-12-12 that
was 252,911 observations, and the read took 4.5 seconds and read 2,352,011 rows
when run alone. D1's query analytics for 14:45 to 15:00 UTC show it ran six
times in 36.8 seconds (2.4 to 8 seconds each) and read 14.2 million rows; at
14:57 the identity-observation count that precedes it ran 14 times and the read
itself completed only twice. D1 rate-limits a database that "consumed excessive
CPU and memory resources over a ten-second period" ("D1 DB is overloaded. Too
many resources consumed within a 10 second window",
[Debug D1](https://developers.cloudflare.com/d1/observability/debug-d1/)). So
one call could refuse its own later reads (the pending-to-posted, survey and
plans lines ran after the instrument lines), a repeat 0.5 to 2 seconds later
fell inside the same window and ran the heavy read again, and calls made close
together refused each other. Point 2's per-line `unavailable` covered only a
read refused past its bounds, so one refused read failed the whole answer.

### Options considered

1. **Leave the answer whole-or-nothing and repeat later.** A repeat must wait
   out the ten-second window and then runs the heavy read again; the call
   would take over 15 seconds and can still fail.
2. **Make the facts read cheaper.** Reaching the uses from the 88 eligible
   identifiers (the identifier index) reads about 94,000 uses but still needs
   the set of current identity runs (0.7 seconds, 1.26 million rows), so it
   roughly halves the cost and grows with the store. A lasting fix (a
   projection of the facts, or a cheaper currentness check) changes the
   identity read model and is tracked in
   [issue 1952](https://github.com/risu729/kogane/issues/1952).
3. **Contain the failure per line and run the heavy read last (chosen).**

### Decision

1. **`store_overloaded`.** A line group whose read D1 refuses as overloaded
   (`errorKind` class `overloaded`) is `unavailable` with the new reason
   `store_overloaded`; the other lines still answer. The groups are the card
   settlement and ownership lines (read together: the statements, their accepted
   twins' reviews, then the owners), the two account lines, the two instrument
   lines, and each of the pending-to-posted, survey and plans lines. The read is
   not repeated inside the summary: a repeat inside D1's window would be refused
   too. Any other store failure still fails the whole read
   (`503 catalogue_read_failed`). `PENDING_DECISION_UNAVAILABLE` lists the
   reason, the wire contract admits it, and the ホーム panel shows it as
   `データベースが混み合っているため数えられません（時間をおいて再読込してください）`
   and says `以上` beside its total, as for any reason but `not_served`. Because
   the answer then succeeds, `catalogue` logs nothing for it; the Worker logs
   one closed line instead,
   `{"event":"pending_decisions_store_overloaded","errorKind":"overloaded","kinds":[…]}`,
   naming the kinds only (`services/app/src/pending-decisions-api.ts`).
2. **The instrument read runs last.** The lines are read in this order: card
   settlement and ownership, account, pending-to-posted, survey, plans, then
   instrument; the answer keeps the closed kind order of point 1. The light
   reads then never run inside the window the heavy read may open.

### Consequences

- A burst of calls, or a processor tick's heavy queries, now costs the
  instrument lines (or another line) for that call, named in the answer,
  instead of the whole answer.
- The instrument read is as heavy as before, and so is
  `kogane.instruments.candidates`, which runs the same read; making it cheaper
  is [issue 1952](https://github.com/risu729/kogane/issues/1952).
- A light line refused as overloaded is no longer repeated by the catalogue
  wrapper; the caller reads again.

### Verification

`packages/application/test/pending-decisions.test.ts`: an instrument facts
read refused as overloaded leaves exactly the two instrument lines
`store_overloaded` and every other line equal to the whole answer's; each
light line's read refused as overloaded leaves only its own group
`store_overloaded`; an account read refused leaves the account lines
`store_overloaded` and the instrument and plans lines counted; any other
store failure still rejects the read; and the instrument read (the count, then
the facts) runs after every other line's read. Every answer passes the wire
contract. `services/app/test/pending-decisions-api.test.ts`: over the real
Worker store with the plans read refused as overloaded, the answer still
succeeds with that line `store_overloaded` and logs exactly the one closed
line.
