# ADR 0050: Re-survey official maintenance pages as proposals an operator accepts

- Status: accepted, and superseded by its
  [2026-12-24 amendment](#amendment-an-agent-re-reads-the-pages-twice-a-month-the-lane-is-removed-2026-12-24):
  the lane, its proposals and its MCP tools are removed. The text before that
  amendment describes code that no longer exists.
- Date: 2026-10-08
- Issue: #561; builds on [ADR 0039](0039-alarm-schedule-management.md) and
  consumes the maintenance writer of #560 (ADR 0046, merged in PR #564)

## Context

ADR 0039 made provider maintenance windows data: versioned
`provider_maintenance_rules` revisions with an official URL, a verification
time and a scope, joined by `afterMaintenance` so a deferred collection runs
once after the window. The research behind them is a reviewed snapshot
(`config/maintenance-research.json`, 2026-10-04). Nothing re-reads the
official pages, so a moved or new window stays unknown until someone checks
by hand, and the schedule page can only say that provenance is older than
thirty days.

Issue #561 asks for a periodic re-survey of the official pages with
freshness and success/failure visible, a comparison with the stored rules,
review for ambiguous or contradictory notices, explicit adoption conditions,
and no duplicate of the collection alarm path. The standing rules decide much
of the shape: heuristics only propose and nothing changes adopted state until
a decision accepts it (INV07); missing, failed or partial readings are
reasons, never zero (INV05); provider semantics nobody has observed stay
unsupported (ADR 0004); logs and operational records carry counts and closed
codes only; fetched page text is data and is never executed.

## Options considered

1. **Let the lane write rules when a page is clear.** Fastest, and wrong
   here: no provider page has been read by this code, so "clear" would be the
   grammar's opinion of a page nobody observed (ADR 0004), and a misread or
   injected page would move real collection times with no human in between
   (INV07).
2. **Let an agent re-research through the #560 MCP tool.** The tool writes
   bounded revisions with a reason, but every write still adopts, and a
   periodic job would need a standing agent session. It stays a separate,
   explicitly granted path; it is not the periodic mechanism.
3. **Read pages with a language model.** Non-deterministic, a direct
   prompt-injection surface for page text, an external cost per reading, and
   no closed output without a second validator. Rejected.
4. **Per-provider page parsers.** The precise option, but it encodes page
   structures nobody has captured yet. Deferred until stored pages exist to
   write them against (the bodies this ADR keeps are that evidence).
5. **A Processor lane that fetches only allowlisted pages, keeps what it
   fetched, reads windows with a closed grammar and records proposals; an
   operator accepts or rejects each through the version-checked maintenance
   writer.** Chosen.

Libraries, per the owner's rule to reuse maintained ones for generic work:

| Need                      | Choice                                                      | Why                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------- | ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| HTML to text              | `parse5` 8.0.1 (already a Processor dependency)             | The repository's HTML parser; scripts, styles, comments and `hidden` elements are not walked                                                                                                                                                                                                                                                                     |
| Date and time expressions | `chrono-node` 2.10.1, strict Japanese configuration (new)   | MIT, no dependencies, ~51 KB minified for the Japanese locale, pure JS that runs in workerd. It reads 年月日, eras (令和), full-width digits, 午前/午後, 時/分, weekdays and zone abbreviations, and reports which components the text stated. 2.10.2 was under two weeks old, so 2.10.1 is pinned                                                               |
| Ranges, recurrence, year  | this repository (`extract.ts`)                              | chrono's own range handling fills in and reorders components the text did not state (measured: `21:00～6:00` became a certain next-day end with a copied weekday), and it has no recurrence (毎週, 第N土曜日の翌日). The text is cut at range separators before chrono sees it; joining, recurrence and year pinning are the closed business grammar of this ADR |
| Time zones                | `wallTimeInstant`/`localCalendarDate` of the schedule model | The same Intl-based code the alarms use, exported rather than duplicated                                                                                                                                                                                                                                                                                         |
| Schema validation         | `zod` 4.6.5 (already adopted in `services/app`)             | Strict objects for the allowlist and the decision body                                                                                                                                                                                                                                                                                                           |
| Hashing, canonical keys   | `sha256Hex` (evidence contract), `canonicalDigest` (domain) | Existing helpers over WebCrypto                                                                                                                                                                                                                                                                                                                                  |
| HTTP with retry           | the platform `fetch`, no retry library                      | A retry is the lane's next attempt after a backoff, not a loop inside one tick: a failing page is never hammered and a tick stays bounded                                                                                                                                                                                                                        |
| Diff                      | none                                                        | The comparison is semantic, over closed patterns and rule revisions; no text diff is involved                                                                                                                                                                                                                                                                    |

## Decision

**Allowlist.** `config/maintenance-survey.json` lists, per source, the page
to read (each is the source's registered reference URL, so the writer's
registered-host check holds), the scope a new window starts with, its time
zone, a cadence in hours, and the provider's terms and cost of automated
reading as `unconfirmed`/`confirmed`. A page is fetched only when its entry is
`fetch: "enabled"`, which the schema allows only once terms and cost are
`confirmed`. Every entry ships `disabled` and `unconfirmed`. The lane as a
whole runs only while `MAINTENANCE_SURVEY_ENABLED` is `"1"` or `"true"`; the
variable is not declared, so it is off.

**Lane.** `maintenance_survey` runs after `report_job` in the five-minute
Processor tick. Each tick claims at most `targetsPerTick` (2) due pages from
`maintenance_survey_cursors` (a claim moves the due time 30 minutes ahead, so
an overlapping tick cannot fetch the same page) and for each: one GET with no
cookie, no redirect following, a 15-second timeout and a 2 MiB cap counted on
the body stream (a body the timeout or a dropped connection ends while it is
read is `timeout`/`network_error`, like one that never started); the body
stored content-addressed in the EVIDENCE bucket under
`maintenance-survey/objects/<2 hex>/<sha256>` (written once, SHA-256 verified
by R2); one append-only `maintenance_survey_fetches` row with the fetch time,
HTTP status, closed media type, byte size, SHA-256, object key, extractor
version, window counts and a closed outcome. A success moves the page's next
due time by its cadence; a failure retries after 1, 2, 4 … hours, never later
than the cadence. The tick's log line and its `processor_lane_ticks` row hold
counts and the closed failure-code map only.

**Failure is never "no maintenance".** A failed, redirected, empty, oversized,
non-text, undecodable page, a page with no recognisable window, or one with
more than 40 is a failure outcome: the fetch row records it, the cursor
shows it, and no proposal (least of all a removal) follows. Only `extracted`
(at least one window read) moves `last_success_at`.

**Extraction.** Lines of visible text are NFKC-normalised and matched against
a closed grammar: a dated window starts at an expression stating month, day
and hour and ends at the next expression after one range separator,
optionally after 翌/翌日 or a weekday; recurring windows are 毎週X曜日
(lists with ・), 毎日, and 毎月第N X曜日 (の翌日/翌々日/N日後) followed directly
by a time range. Anything else is not a window. Ambiguity is a closed reason,
never a silent guess: `year_inferred`, `weekday_mismatch`,
`end_next_day_inferred`, `timezone_mismatch`, `exception_stated`,
`may_change` (including approximate times: 頃, ごろ, 目途, 目安),
`cancellation_stated`, `partial_service`, `long_window`,
`contradictory_windows`. A stated weekday that matches exactly one candidate
year pins it without a reason. Dated windows that ended before the fetch are
counted as past and not proposed.

**Comparison and proposals.** Against the source's current rule revisions: a
window equal to an enabled rule is unchanged; equal only to a disabled one, a
`changed` proposal to re-enable it (`rule_disabled_by_operator`); overlapping
exactly one enabled rule of the same kind, a `changed` proposal against that
rule's current revision, keeping the rule's scope; overlapping several, a
`new` proposal with `ambiguous_rule_match`; otherwise `new` with the page's
scope. An enabled rule recorded from this page's URL that no window matches
is an `absent` proposal to disable it, always `review_pending`, and only when
the page yielded a window of the same family (recurring or dated). Proposals
are append-only, keyed by a digest of (page, kind, rule, base revision, zone,
pattern, enabled, scope): the same reading again proposes nothing, and a
rejected proposal is not proposed again until the rule or the page changes.
A proposal without reasons is `proposed`, with any `review_pending`; both
need the same decision.

**Decision.** Only the configured human operator decides, through
`POST /api/ops/v1/schedules/proposals/:id` (`{"decision":"accept"|"reject"}`,
same-origin JSON with the settings header, like every settings write). A
rejection appends a `maintenance_survey_decisions` row and nothing else. An
acceptance hands the maintenance writer the revision the proposal describes: the
operator as actor, the proposal's rule (or `<source>-survey-<id>` for a new one)
at the revision the proposal was read against, the page URL and fetch time as
reference and verification time, `maintenance-survey:proposal:<id>` as the
decision reference and a closed reason. The writer's own version check refuses a
proposal whose rule moved since (`revision_conflict`); the read side marks such
a proposal not current and offers only rejection. Only after the writer saved
does the acceptance row record the revision it produced. The writer reconciles
the source's alarms, so the next run and the one run after the window come from
the existing alarm code; the survey never touches a schedule, an alarm or a
lease.

**No agent decides** (on this route; delegated decisions over MCP are in the
[2026-11-07 amendment](#amendment-delegated-decisions-over-mcp-2026-11-07)).
Accepting or rejecting a proposal is an operator settings write; agents never
approve or commit a change. The #560 MCP tool writes its own bounded revisions
through the same writer and neither reads nor decides survey proposals; a
revision it writes simply moves the rule, and a proposal read against the older
revision then reads as not current.

**The writer.** The decision code depends on the narrowest slice of #560's
`MaintenanceWrite`/`MaintenanceWriteResult` (`RevisionWrite`,
`RevisionResult`), which `writeMaintenanceRevision(env, write)` satisfies as
it is. Until #560 merges, the route passes an adapter over the operator
route's existing writer (`updateMaintenance`), which makes the same
version-checked revision; it does not store the decision reference, which
CORE 0067 of #560 adds. Merging #560 replaces the adapter by
`writeMaintenanceRevision` in one line.

**Read side.** `GET /api/ops/v1/schedules` gains `survey`: whether the lane
runs; per page its freshness (`disabled`, `never`, `fresh`, or `stale` when
the last success is older than twice the cadence), last attempt, success,
failure with its closed code, consecutive failures, next due time and last
page change; and the undecided proposals with their reasons and provenance.
`attention` counts undecided proposals and is the only thing that raises a
notice on the page; failures and staleness are shown, not alarmed.

**Storage.** CORE 0069 adds the three append-only tables (`core-keep`) and the
cursor (`operational-mutable`). Reasons, outcomes, media types and failure
codes are checked closed sets in the schema itself.

## Consequences

- Nothing is fetched in production until the owner confirms, per page, that
  the URL is the right official notice, that automated reading at the cadence
  is acceptable under the provider's terms and cost, and the cadence itself;
  then sets the entry `enabled`/`confirmed` in a reviewed change and sets
  `MAINTENANCE_SURVEY_ENABLED`. Several registered references are a login
  page or a PDF; a PDF is `unsupported_content_type`, and a page that renders
  its notice with JavaScript or needs a session will read as
  `no_window_recognized`. Those stay manual.
- The grammar has been exercised on synthetic text only. Real notices that
  state windows across table cells or lines, as day ranges (月曜日～金曜日) or
  in other forms are not read; that is a failure or a missed window, never an
  invented one, and every reading is reviewed before it counts.
- `absent` and `changed` are guesses about which rule a window revises. They
  are proposals for that reason, and an operator who disagrees rejects them
  and edits the rule by hand.
- Before #560 merges, an accepted revision does not carry its decision
  reference; the acceptance row links proposal and revision instead. The
  writer call and the acceptance row are not one transaction: if the row
  cannot be written after the writer saved, the revision stands, the API
  answers `decision_record_failed`, and the proposal reads as not current (a
  `new` one too: its rule `<source>-survey-<id>` then exists). Accepting it
  again is the writer's `revision_conflict`, so the revision is never written
  twice; the proposal can still be rejected.
- Page bodies of public notices are kept in the raw-evidence bucket under
  their own prefix, outside the collection catalogue, without retention
  pruning. Each distinct body is stored once.
- CORE 0069 follows the numbering agreed for the open PRs: CORE 0067 is
  #560's and 0068 #544's, so 0069 lands after them whatever the merge order.
  Main's 0070 (#586) merged first; a database that already has it applies
  0069 afterwards, and the two share no table.

## Verification

Synthetic tests only; no provider page was fetched by a test or while
writing this. `services/processor/test/maintenance-survey-extract.test.ts`
covers the allowlist schema and the committed configuration, every transport
failure code (also for a body that fails while it is read), strict decoding
(UTF-8 and Shift_JIS), visible-text extraction, the dated and recurring
grammar, every reason code, rejected and past windows, contradictions, the
comparison with rules, and a page whose instruction-like text only ever meets
the closed grammar.
`maintenance-survey-lane.test.ts` runs the lane on the migrated schema in
Miniflare: provenance and the content-addressed body, proposals without any
rule or schedule change, freshness and backoff, the same reading proposing
nothing new, empty and windowless pages as failures, an injected page whose
text reaches no row, log or tick record, a body cut off after its headers
recorded as `timeout` and backed off, and the flag-off tick.
`maintenance-survey-decisions.test.ts` accepts a proposal through the
operator route and the adapter, then shows with the production
`ScheduleAlarm` that the due time moves to the window's end while the nominal
occurrence stays, and that the alarm runs it once after the window; it also
covers rejection, a moved rule (`revision_conflict`), operator-only access,
the exact write handed to a synthetic #560-shaped writer, and an acceptance
whose decision row fails: the revision is written once, the proposal (new or
changed) reads as not current, and a retry is `revision_conflict`.
`services/app/test/schedules.test.ts` covers the relay, and
`apps/web/test/schedules.browser.test.ts` the page section.

## Amendment: the acceptance is one batch with its revision (ADR 0064)

Status: accepted ([ADR 0064](0064-common-audit-log.md)'s slice S1, merged
2026-10-09 in #619) Date: 2026-10-09

Slice S1 of the
[AI operation path plan](../plans/2026-10-ai-operation-path.md#8-implementation-slices-in-dependency-order)
writes an `applied` audit record as the last statement of each settings writer's
own batch, and requires the survey acceptance to be one write (plan, section
6.3). The Consequences paragraph above that says "the writer call and the
acceptance row are not one transaction" and the last sentence of Verification no
longer hold:

- The writer takes a third argument, `append`, and sends the revision insert,
  the provenance update, the acceptance row and the audit record in one D1
  batch. The acceptance row is a plain `INSERT` guarded on the revision row
  this batch wrote, so a proposal another decision reached first raises on the
  primary key and the whole batch, the revision included, is rolled back
  (`409 proposal_already_decided`); any other batch failure is
  `503 decision_record_failed` with nothing written. The proposal stays
  current, and a retry applies it once.
- `MaintenanceRevisionWriter` is now `(env, write, append)`. #560's
  `writeMaintenanceRevision(env, write)` therefore no longer satisfies it as it
  is: when #560 merges, its writer has to send what `append` returns in its
  own batch, as the operator route's adapter (`surveyRevisionWriter`) does.
- A rejection's decision row and its audit record are one batch too.

Verification: `maintenance-survey-decisions.test.ts` now shows that an
acceptance whose decision row cannot be written leaves neither the revision,
the decision nor an audit record, that the proposal stays current and a retry
applies it once, and that a proposal decided by someone else while the
acceptance was in flight rolls the revision back.

## Amendment: #560's writer replaces the adapter (ADR 0046, 2026-10-09)

Status: accepted ([ADR 0046](0046-agent-maintenance-windows.md), slice S4 of
the [AI operation path plan](../plans/2026-10-ai-operation-path.md), merged
2026-10-10 in #564).

The Decision's "The writer" paragraph and the first Consequences bullet above
describe the time before #560 merged; with it they no longer hold:

- The proposal route passes `writeMaintenanceRevision(env, write, append)`
  itself; the adapter over the operator route (`surveyRevisionWriter`) is
  gone. The writer sends what `append` returns (the acceptance row and its
  audit record) in the revision's own batch, as the amendment above requires,
  so the revision, the decision and the record are still one write.
- CORE 0078 (which #560 carried as 0067, then 0076, before it merged) stores the
  accepted revision's actor kind (`operator`), its closed reason
  (`maintenance-survey-proposal-accepted`, one of `MAINTENANCE_CHANGE_REASONS`)
  and the proposal as its decision reference
  (`maintenance-survey:proposal:<id>`). The writer accepts that reason only with
  exactly such a reference and no other decision reference, and the audit record
  carries the reason as its `reason_code`.
- `RevisionWrite.reason` is that closed code's type, and `SavedRevision`
  also carries the revision's payload digest and reason for what the caller
  appends.

Verification: `maintenance-survey-decisions.test.ts` accepts a proposal
through the operator route and `writeMaintenanceRevision` and checks the
revision's actor kind, reason and decision reference.

## Amendment: delegated decisions over MCP (2026-11-07)

- Status: accepted (merged 2026-11-07 in
  [#1058](https://github.com/risu729/kogane/pull/1058))
- Date: 2026-11-07
- Decided by: the owner, 2026-11-07 06:01 UTC, on which proposals an agent may
  accept (option A below); [ADR 0081](0081-ui-parity-through-mcp.md) (every
  screen operation is an MCP operation) and
  [ADR 0063](0063-delegated-ai-operation-path.md) item 5 (rejection R1,
  acceptance R2, owner-approved 2026-10-10)
- Amends: "No agent decides" and "Only the configured human operator decides"
  above, which now hold for the operator route only

**Context.** Issue #561 asked for explicit adoption conditions, MCP and
operator paths and conflict handling. This ADR answered them for the operator.
ADR 0063 classed the decisions but kept delegated acceptance unavailable
"pending the separate owner decision", and ADR 0081 requires the MCP tool.

**Options considered** for which proposals an agent may accept: (A) every
`proposed` one and every `review_pending` one except five reasons; (B) every
proposal; (C) `proposed` only. The owner chose A.

**Decision.**

1. _Who._ An MCP client, as itself
   ([ADR 0084](0084-mcp-operator-authority-without-delegation.md): every MCP
   client Access verifies resolves with every operation capability over the
   whole store; this amendment was drafted under ADR 0063's delegations and
   ADR 0084 replaced them before it merged). The tool is
   `kogane.schedules.survey.decide`; its private Processor route is
   `/internal/delegated-survey`, which calls the same `decideSurveyProposal`
   as the screen.
2. _Reject (R1)._ One call (`step: "apply"`) with an idempotency key: the
   decision row (`actor = mcp-client:<sub>`) and its audit record in one batch.
   An exact retry answers `replayed: true`; another payload under the same key
   is `idempotency_conflict`. A rejection is final for that reading: the lane
   does not propose it again until the rule or the page changes, so undoing a
   wrong rejection is a maintenance revision.
3. _Accept (R2)._ `prepare`, then `confirm` within ten minutes with the same
   payload, including the proposal's `baseRevision`. Prepare runs the writer's
   validation chain and writes nothing; its preview carries the proposal's
   kind, status, closed reasons, rule, base and current revision, the change,
   the deferral class and the remaining daily count (the tighter of the
   writer's count and the delegation's budget). Confirm writes the
   revision through `writeMaintenanceRevision` with actor kind `delegated`,
   reason `maintenance-survey-proposal-accepted` and decision reference
   `delegated-audit:<prepare audit id>`. The proposal link is the decision row
   (`rule_id`, `rule_revision`) and the audit record
   (`target_ref = maintenance-survey-proposal:<id>`,
   `refs = [maintenance-rule:<id>@<rev>]`). CORE 0078 already allows this
   reason with a delegated actor kind; no migration.
4. _Bounds._ The delegated maintenance bounds: no newly caused joined deferral
   over 31 days (`maintenance_deferral_too_long`), the 30-per-day count of
   delegated revisions (shared with `kogane.schedules.maintenance.update`) and
   the principal's fixed daily budget. The 31-day ceiling limits lengthening
   only.
5. _Kept with the operator (option A)._ An acceptance of a proposal carrying
   `rule_absent_from_page` (it disables a rule), `rule_disabled_by_operator`
   (it re-enables one the operator disabled), `ambiguous_rule_match` (a new
   rule overlapping several), `cancellation_stated` or `contradictory_windows`
   (the page itself is in doubt) is R3: refused `403 operation_not_delegable`
   at prepare and confirm, recorded at R3. A delegated rejection of it is
   allowed. These reasons are `OPERATOR_ONLY_PROPOSAL_REASONS`
   (`packages/collection/src/maintenance-survey-model.ts`). The reasons were
   set against the rules when the page was read, so prepare and confirm also
   judge the change against the source's rules as they stand then
   (`operatorOnlyAcceptance`): a change that disables a rule, re-enables a
   disabled one, or equals or overlaps another enabled rule (one accepted or
   edited since the reading) is refused the same way.
6. _The writer._ One trusted option, `surveyProposal: { id, ruleId }`, which
   only the private survey route passes. With it a delegated actor may give the
   survey's reason, and may create a rule under a named id only when it is
   `<source>-survey-<id>` at expected revision 0; that id held by another
   source's rule is `revision_conflict`. The public maintenance tool cannot pass
   it.
7. _Reading._ `kogane.schedules.survey.read` (`schedules.read`, MCP only,
   optionally one `source`) returns the page's re-survey section for the
   caller's sources: lane state, page freshness and undecided proposals, with
   closed codes and the page URL, fetch time and SHA-256, never page text.
   The sources narrow the query before the page's bound on shown proposals,
   so another source's backlog neither hides these nor shows in `truncated`.
8. _Conflicts._ An operator and an agent deciding one proposal: the first
   write wins on the decision's primary key, and the other gets
   `409 proposal_already_decided` with nothing written. A rule that moved since
   the proposal is `409 revision_conflict`. A proposal of another source than
   the call's `source` answers `404 proposal_not_found`, exactly as a missing
   id does.

**Consequences.** An agent can clear routine proposals. The ones that would
disable, re-enable or duplicate a rule, or that the page itself puts in doubt,
stay on the schedules page. With option A no human sits between a page reading
and an accepted rule, which is what option 1 above was rejected for; the
preview carries no page text, and the URL an agent may fetch is untrusted
data. Nothing changes in production while every page in
`config/maintenance-survey.json` is `"fetch": "disabled"`.

**Verification.** `services/app/test/delegated-survey.test.ts` (real local D1,
the App adapter, the private route and the unchanged writer): rejection and its
replay and key conflict; prepare, confirm and replay of an acceptance with the
revision's actor kind, reason and decision reference; a changed proposal and a
stale base revision; each of the five reasons refused at R3 while rejection
stays allowed; another source's proposal not found; the 31-day ceiling; closed
steps and the capability. `services/app/test/schedule-tools.test.ts` covers the
read's scope, listing and records.
`services/processor/test/schedule-agent-maintenance.test.ts` pins that only the
writer and the private survey route name `surveyProposal`.

## Amendment: an agent re-reads the pages twice a month; the lane is removed (2026-12-24)

- Status: accepted (owner, 2026-12-24 18:06 UTC)
- Date: 2026-12-24
- Decided by: the owner, 2026-12-24 18:06 UTC, on #561: the daily check reads
  the pages twice a month (option A below), and the lane that is not needed any
  more is removed rather than kept switched off
- Supersedes: the Decision above and its three amendments, except the one
  maintenance writer (`writeMaintenanceRevision`, now ADR 0046's alone)

**Context.** The lane never read a page in production: every page stayed
`disabled`, the flag was never set, and its four tables are empty (checked
2026-12-24). Before asking the owner to enable pages, the lane's reader was run
by hand on the official pages of the collected providers, from a development
machine and not from the production Worker. It did not hold up:

- Sony Bank: five windows proposed, one of them relevant to signing in, and the
  Sony Bank WALLET window missed;
- MyJCB and SBI Securities: 31 and 33 windows, most for services the collectors
  do not use;
- SMBC: the page's character set was not decoded (repairable);
- Mizuho, PRESTIA, SBI Shinsei and Mobile Suica: `403`.

Deciding whether a window stops a collector needs knowledge of what that
collector uses, which the closed grammar does not have. An agent with that
knowledge already runs every morning.

**Options considered.** (A) The daily check reads the pages on the 1st and the
15th, and a source's page on a day its collection failed, and records the
windows that matter without a confirmation per change. (B) Enable the lane for
Sony Bank only: it reads daily, but one provider, and proposes wrong changes.
(C) Read a page only when a collection failed: no effort, but every announced
window costs one failed run. A mix, the lane reading and the daily check
deciding, is no better than A because the lane can read so few of the pages. The
owner chose A.

**Decision.**

1. The procedure is
   [schedules](../schedules.md#re-reading-the-official-pages). It writes only
   through `kogane.schedules.maintenance.update`, with that tool's reasons,
   seven-day and 31-day envelopes, daily count and audit record
   ([ADR 0046](0046-agent-maintenance-windows.md),
   [ADR 0084](0084-mcp-operator-authority-without-delegation.md)). No new
   authority is added.
2. A page that could not be read is reported as such, and is never a reason to
   disable or shorten a rule (INV05).
3. Removed: the `maintenance_survey` lane, its flag, allowlist, reader and
   store; the private route `/internal/delegated-survey`; the page's
   公式サイトの再調査 section, its `POST …/proposals/:id` route and the
   snapshot's `survey` part; `kogane.schedules.survey.read` and
   `kogane.schedules.survey.decide`; the `maintenance-survey.proposal` line of
   `kogane.decisions.pending`; the writer's `surveyProposal` option; and the
   `chrono-node` dependency.
4. The tables of CORE 0069 (`maintenance_survey_fetches`, `_proposals`,
   `_decisions`, `_cursors`) are dropped by a later migration (0192), not here:
   migrations are applied before the Workers deploy, so the Processor still
   running would fail on missing tables. The lane's rows in
   `processor_lane_ticks` go with them.
5. Kept as history: CORE 0078's CHECK still admits the reason
   `maintenance-survey-proposal-accepted`, which no revision carries and no code
   writes; audit records of the two removed operations stay readable under their
   names.

**Consequences.** When a page was last read is on #561 and no longer on the
schedules page, whose thirty-day flag counts from the reference's last revision:
an unchanged page read on time is still flagged. Page text now reaches an agent
that can write, which the first options above rejected. What bounds it: the
procedure treats page text as data, a write is one closed revision on the
source's registered host within the tool's envelopes and daily count, it can
only move a collection, and it is audited and reversible. A read is an agent's
judgement, so two runs can differ; the comment on #561 states what was read and
why a window was skipped. No page body is kept. A window announced and over
between two runs is missed until a collection fails and the daily check reads
the page.

**Verification.** Every reference to the lane is removed or named above as kept.
`services/processor/test/schedule-agent-maintenance.test.ts` checks that the
writer refuses the retired reason and its reference from the operator and from a
delegated principal; `services/app/test/schedules.test.ts` and
`services/processor/test/schedule-write-refusal.test.ts` keep the remaining
schedule writes; `packages/application/test/pending-decisions.test.ts` pins the
remaining lines. The procedure itself is not tested by code.
