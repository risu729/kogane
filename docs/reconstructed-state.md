# Reconstructed state

What adopted events imply for the balances and holdings of an account, or of
a scope of up to 20 accounts, folded from a start snapshot and compared with
what each provider reported at the end.
This is phase 11's first piece
([roadmap](roadmap.md#layers-8--11--dated-reported-and-reconstructed-state)),
decided in [ADR 0052](adr/0052-reconstructed-state-fold.md). It sits beside
[reported state on a date](reported-state.md) and never replaces it: the
reported figure and the reconstructed figure are two columns, and the
difference between them is shown, never absorbed.

`packages/domain/src/reconstruction.ts` folds; the knowledge selector
([ADR 0058](adr/0058-knowledge-selector-and-reconstruction-adapter.md)) reads
the stored event rows at a cut of the economic commit log, the B adapter turns
its selection into the fold's input, and `queryReconstructedState` composes them
for a scope of one to 20 accounts
([ADR 0116](adr/0116-reconstructed-state-account-scope.md)), one range, on one
basis (balances by posting date, or holdings by trade date), at one cut. Nothing
is added across accounts. One application service, `readReconstructedState`,
serves it as `GET /api/v2/reconstructed-state`, as the agent tool
`kogane_reconstructed-state_read` and through the `残高の再構成` page
(`/reconstruction`); see [below](#http-agent-tool-and-page). It is computed per
request and never stored.

| Piece             | Where                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Knowledge, SQL    | `packages/read-model/src/economic-selector.ts`: `loadSelectorRows`, `resolveSelectorCut`                                                                                                                                                                                                                                                                                                                                                                                                |
| Knowledge, pure   | `packages/domain/src/knowledge-selector.ts`: `selectAdopted(input)`                                                                                                                                                                                                                                                                                                                                                                                                                     |
| B adapter         | `packages/domain/src/reconstruction-adapter.ts`: `adaptSelection`, `explainLateSelections`                                                                                                                                                                                                                                                                                                                                                                                              |
| Fold's own step 1 | `selectKnowledge(set, { coreEpoch, commitSeq })`                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Fold              | `reconstructState({ request, policy, start, end, selection, baseline })`                                                                                                                                                                                                                                                                                                                                                                                                                |
| Late diff         | `explainLate(baseline, now)`                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Manifest          | `canonicalReconstructionManifest(manifest)`, digested by the caller                                                                                                                                                                                                                                                                                                                                                                                                                     |
| By the list       | `packages/domain/src/listed-rows.ts` (`splitByListedRows`), `packages/read-model/src/listed-rows.ts` (banks and SQL), `packages/application/src/query/listed-rows.ts`                                                                                                                                                                                                                                                                                                                   |
| Policy            | `RECONSTRUCTION_FOLD_V2` (`reconstruction-fold-v2`), passed explicitly                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Query             | `packages/application/src/query/reconstructed-state.ts`: `queryReconstructedState(sql, input)`                                                                                                                                                                                                                                                                                                                                                                                          |
| Service           | `packages/application/src/query/reconstructed-state-read.ts`: `readReconstructedState({ grant, sql, body, now })`, `reconstructedStateBodyFromQuery`                                                                                                                                                                                                                                                                                                                                    |
| Route, tool       | `services/app/src/reconstructed-state-api.ts` (`GET /api/v2/reconstructed-state`), `kogane_reconstructed-state_read` (`src/agent-service.ts`, `src/mcp.ts`)                                                                                                                                                                                                                                                                                                                             |
| Wire contract     | `packages/observation-shared/src/reconstructed-state-contract.ts`: `validReconstructedState`                                                                                                                                                                                                                                                                                                                                                                                            |
| Page              | `apps/web/src/pages/ReconstructedState.tsx` (`/reconstruction`)                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Tests             | `packages/domain/test/{reconstruction,knowledge-selector,reconstruction-adapter,listed-rows}.test.ts`, `packages/read-model/test/economic-selector*.test.ts`, `packages/application/test/{reconstructed-state-{query,read,scale},listed-rows}.test.ts`, `services/app/test/reconstructed-state-api.test.ts`, `apps/web/test/reconstructed-state-contract.test.ts`, `apps/web/test/reconstructed-state.browser.test.ts` (synthetic only); `services/app/scripts/reconstructed-state-workerd.ts` (by hand, workerd) |

## Inputs

- **Events**: `ProvisionalAdoptedEventSet`, contract
  `provisional-adopted-events-v1`. It is provisional: an adapter maps the stored
  rows onto it, and the #549/#550 hand-off contract replaces it. Each revision
  carries its `commitRef { coreEpoch, commitSeq }` (the history cursor of the
  common guard, ADR 0054 in preparation; null when none records it),
  `supersededBy`, typed times (`trade`, `settlement`, `posting`, `usage`,
  `value`), typed legs, `(book, key)` claims (`card-usage`, `cash-movement`,
  `security-quantity`), cited evidence ids and adapter flags. The set also
  carries family and history coverage per account and the versions the adapter
  read with. `resolution` says whether it holds full chains or a set the adapter
  already resolved at the cut. `recordedAt` (the stored `created_at`) is
  informational: it never selects or orders anything.
- **Start and end**: one reported side each (`StartSnapshot`, `EndReported`):
  balances with their metric id, measurement kind, sign meaning, decimal-v1
  value or its absence, snapshot ref and capture instant; positions with the
  instrument id (or none), quantity and how many days before a trade's date the
  container may already show it; the requested accounts no reported
  container lists; the reported-state `contextId` (of the dated read without
  the count of statements before the payable window, so not the `/state`
  answer's).
- **Request**: accounts, start and end date, basis `cash`, `trade-date` or
  `settlement-date`, `knowledgeAt` and the cut it was resolved to.

Every validator rejects unknown keys. An input over 5,000 revisions or 20,000
legs is refused with `event_budget_exceeded`, a reported side over 5,000 rows
(balances and positions, counted per side) with `reported_budget_exceeded`,
over 1,000 family or history coverage rows with `coverage_budget_exceeded`;
nothing is cut to fit.

## Reading the stored rows: the knowledge selector and the B adapter

[ADR 0058](adr/0058-knowledge-selector-and-reconstruction-adapter.md) decides
this; the summary:

- **Cut.** `{coreEpoch, commitSeq}`, or `{coreEpoch, instant}` resolved in SQL
  to the largest sequence whose `known_at` is at or before the instant
  (floored to milliseconds; every commit of an equal instant included).
  Sequence 0 is before the first commit. A sequence past the log's end and a
  cut of another core epoch are refused. The query's default is the latest
  commit of the current epoch.
- **Load.** Every event whose legs name the account as `account:<id>` or as
  the bare id, closed under supersession (both ways, across event ids) and
  under claim holders (the same key or alias class), with all their legs,
  claims (legacy purchase keys and accepted settlements through
  `economic_revision_claims`), times, effects, seals and commits; bounded and
  refused past its bounds, every statement by key.
- **Resolution, before any filter.** A revision is known at the cut when its
  seal's commit is at or before it, and superseded at the cut when such a commit
  declares it in `supersedes`, or when its stored pointer names an unlogged
  revision that is so superseded or replaced (a pre-log chain ends at the logged
  correction of its last revision; a pointer to a logged revision that never
  declared it is `chain_inconsistent`, never history). An event is `active` (one
  revision in force), `knowledge_unlogged` (an in-force revision without a
  commit, written before the log or by an older build, or pointing at one), or
  `chain_inconsistent`. Only then is the scope applied, through every leg a
  revision reaches by its supersessions, so a corrected date or account never
  revives the old revision.
- **What it reports.** Holders at the cut from the selected claims, conflicts
  of a key or alias class (never resolved), `identity_changed` (a seal under
  another identity epoch or with a moved or unreadable pin; the holder kept),
  unsupported shapes, unlogged entries, and the log's coverage of the cut
  (`logged`, `partial`, `indeterminate`). Its set version digests every
  selected row in its at-cut form (not how the cut was asked), so a later
  commit leaves an earlier sequence's answer and version unchanged; an instant
  at or after the log's last `known_at` is marked `provisional`.
- **B adapter.** A `resolved-at-cut` input: leg effects from
  `economic_leg_effects` (a legacy fee or unresolved leg is a correspondence of
  its revision's one movement on another basis, otherwise
  `writer_unsupported`), times from `economic_event_times` only (the 0032
  effective time is not read), claim keys digested, the selector's dispositions
  as fold flags or revisions without a commit, and no coverage declared
  (`coverage-producer-none-v1`).

## The query

`queryReconstructedState(sql, { accounts, from, to, basis, cut, now })`: one to
`RECONSTRUCTION_ACCOUNTS_MAX` (20) distinct accounts, sorted in the answer, at
most 366 days ending no later than the caller's date, `cash` or `trade-date`. A
cash answer folds the balances, a trade-date answer the holdings
([ADR 0157](adr/0157-trade-events.md#holdings-by-trade-date)). The scope is read
as one: one cut, one selector load over the closure of every account, one
`queryDatedState` per end date narrowed to the accounts (each account's rows as
its one-account read lists them), one read of every account's mapped sources
(`ACCOUNTS_SOURCES_SQL`) and one fold, whose cells are per (account, unit) and
whose `accounts` list each account's reported containers and cell count. The
status and reasons are the scope's: the union of every account's reasons under
one precedence. It answers `unavailable` without CORE 0070
(`economic_guard_missing`) or when an account of the scope has no reported
container (`no_reported_container`; the others are still folded and shown), then
by precedence `indeterminate` (`log_empty`, `cut_before_log_start`,
`knowledge_unlogged`, `snapshot_boundary_unknown`), `needs_review`
(`identity_changed`, `claim_conflict`, `alias_conflict`,
`revision_chain_inconsistent`, `writer_unsupported`, `revision_left_out`),
`incomplete` (every other cell gap, `nothing_to_reconstruct` when an account has
no cell, `positions_not_folded` when a cash answer leaves holdings out,
`balances_not_folded` when a trade-date answer leaves balances out) or
`complete`, listing every reason. It returns the scope (`accounts`), the cut,
the selector's diagnostics, both reported context ids (of dated reads without
the count of statements before the payable window, so not the `/state` answer's;
[reported state](reported-state.md#the-answer)), the fold's state, the late part
(at the cut of the end capture, when every end balance of the scope comes from
captures of one instant), and an outer manifest (`reconstructed-state-query-v5`)
pinning the scope, the basis, the releases, the cut, the set version, the
identity epoch and pins, alias rule versions, the coverage producer, both
snapshot contexts, each account's mapped sources (`accountSources`: the
`[accountId, sourceId]` pairs `ACCOUNTS_SOURCES_SQL` read, which with the
perimeter the snapshot contexts pin decide which account no reported container
lists), the instrument each trade's stored identifier was restated in
(`instrumentUnits`), the days each container's holdings may run ahead of a trade
date (`tradeDateLeads`), the rule and the list parses each change was split by
(`listedRowsRelease`, `listedRows`;
[below](#the-change-by-the-banks-list)) and the fold manifest's digest, with
its `contextId`. A
mapping that adds or removes a source of a scope account moves the id even when
no capture on either date lists it
([ADR 0116, amendment of 2026-11-21](adr/0116-reconstructed-state-account-scope.md#amendment-the-context-id-pins-each-accounts-mapped-sources-2026-11-21)).

## The change by the bank's list

Beside the fold, a cash answer splits each cell's reported change by the rows
its bank newly listed (`listedRows`;
[ADR 0052, amendment of 2026-12-26](adr/0052-reconstructed-state-fold.md#amendment-a-balances-change-is-also-split-by-the-banks-own-list-2026-12-26)).
The run that read each end's balance also read the account's transaction list. A
row the end run lists and the start run did not is new, and the answer gives,
per account and unit:

- `change`: the reported end balance minus the reported start balance;
- `recorded`: how many new rows an event in force at the cut claims, and their
  total;
- `unrecorded`: how many new rows no event claims (a salary, a cash withdrawal,
  a fee), and their total;
- `remainder`: `change` minus both totals. Zero means that the rows add up;
- `rows`: the new rows with date, amount, description, observation ref and
  claiming events.

No event is created and the fold does not read any of this: its figures, status
and reasons are the same as without it. The counts can differ from the fold's,
because the fold places an event by its posting date between the two captures,
and this places a row by whether the bank had listed it yet.

A row counts once, by the bank's own id. It is recorded when an active event
holds a `cash-movement` claim on its key or on its alias class (the same bank id
read from another list).

| Source             | Balance                                                      | List read by the same run                                                                                                                              |
| ------------------ | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `sbi-shinsei-bank` | `sbi-shinsei-top-balances-and-activity`, `account_balance`   | `savings-activity` (two years). The top page's own list states the same period but only holds the newest ten rows, so it is not used                     |
| `smbc-bank`        | `smbc-direct-balance`, `account_balance`                     | `transactions-normalized` (one page a month). Each row states the balance after it, so the newest row's must equal the reported balance                 |

Where the lists may not show every row between the two runs, the entry has a
`reason` and no figures:

| Reason | Means |
| --- | --- |
| `bank_not_supported` | None of the account's mapped sources is in the table above |
| `start_balance_missing`, `end_balance_missing` | No balance of the table's metric and this unit on that side |
| `balance_unusable` | Two such balances, or one without an exact value |
| `same_capture_as_start` | Both dates show one capture, so nothing was compared |
| `start_list_missing`, `end_list_missing` | The run that read the balance stored no row of the account's list |
| `list_unreadable` | A row without a provider id, date or exact amount, an id twice, a page without its period, or days missing between two pages |
| `list_too_long` | The lists of the scope together pass 20,000 rows (`LISTED_ROWS_BOUND`); the fold is answered as usual |
| `start_balance_beyond_list`, `end_balance_beyond_list` | The newest listed row states another balance: something moved after the list |
| `end_list_too_short` | The end list does not reach back to the start list |
| `row_before_start_list` | A new row is dated before the days the start list covers |
| `row_gone`, `row_changed` | A row of the start list is missing from the end list's days, or its amount changed |
| `row_claim_unplaced` | Only an event whose standing at the cut is unknown (`knowledge_unlogged`, `chain_inconsistent`) claims a new row |

A row whose date alone changed is the same row. All lists of a scope are read by
one statement.
SBI Shinsei comparisons start on 2026-11-12 (JST), when the two-year list was
first collected with every run. An SMBC comparison ends at the last run that
read the list, and an SMBC run needs the owner's approval on the phone. Another
bank is added to the table only after its lists were compared with its balances
in production.

## HTTP, agent tool and page

`GET /api/v2/reconstructed-state?account=…&from=YYYY-MM-DD&to=YYYY-MM-DD`, with
`account` repeated for a scope of up to 20 accounts (the agent tool takes
`account` or an `accounts` list, exactly one of them), and with optional `basis`
(`cash`, the default, or `trade-date`), a cut (`coreEpoch` with exactly one of
`commitSeq`, at least 1, or `instant`, a UTC instant) and `setVersion` (the set
version the answer must still have). GET and HEAD only, under the reader
authority every signed-in subject has over the GET routes, like
`/api/v2/reported-state`; no new authentication. It exists, and `/api/meta`
advertises `reconstructedStateOnDate`, exactly where the reported state's views
exist (`404` elsewhere); without CORE 0070 it answers `200` with `unavailable`
(`economic_guard_missing`) and nothing computed. The answer is
`{ apiVersion: 2, ...queryReconstructedState(...) }`.

Refusals, one closed code each (the same codes the agent tool carries as
`refusal:<code>`, [agent API](agent-api.md#reconstructed-state)):

| Status | Code                                                                                                                                                                                                                                                                                                                                                                        |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400    | `invalid_query` (also both `account` and `accounts`), `scope_unsupported` (an instrument), `invalid_account` (also an empty list or an account twice), `too_many_accounts` (over 20), `invalid_date`, `invalid_range`, `range_too_long` (over 366 days), `range_in_future` (after today in Tokyo), `basis_unsupported`, `invalid_cut`, `cut_in_future`, `cut_after_log_end` |
| 403    | `scope_restricted`, `capability_missing`: agent grants only (the route's reader authority always passes)                                                                                                                                                                                                                                                                    |
| 404    | `unknown_account` (an account with no `accounts` row; the ref names the key, never the id)                                                                                                                                                                                                                                                                                  |
| 409    | `cut_epoch_not_current`, `set_version_changed`                                                                                                                                                                                                                                                                                                                              |
| 413    | `result_limit_exceeded`: a selector, fold or reported-state bound, refused rather than cut                                                                                                                                                                                                                                                                                  |

The page `残高の再構成` (`/reconstruction`, shown while the capability is) asks
for one account, or several separated by spaces or commas (at most 20, none
twice; the accounts reported on the end date are offered), balances or holdings,
a range and a cut (latest, a sequence or an instant). The form validates dates
and UTC instants with the domain calendar parser and refuses commit sequences
above the largest safe integer before sending; the service validates them again.
Per currency it shows the start's and end's reported figures as the fold
compares them (asset-positive; a liability-positive figure is negated and the
provider's figure shown beside it with a sign note), the reconstructed balance
and the difference `reported − reconstructed` with the fold's explanation status
and reason, the applied, pending, same-day and late-recorded components and the
cell's gaps; then the status and every reason, the knowledge used (requested and
resolved cut, `known_at`, `final` or `provisional`, set version, identity epoch,
log coverage, the selector's unlogged, inconsistent, identity, conflict and
unsupported entries), the late part and each leg's disposition. Every code is
shown beside its words. A difference is shown as a difference, never as an
adjustment or a zero; an absent figure is shown with its reason; a refusal is
shown with its code. On a cash answer the panel `銀行の明細で見た残高の変化`
gives each balance's change, its recorded and unrecorded rows (each linked to
its observation) and what they leave, or why the lists cannot be compared
([above](#the-change-by-the-banks-list)). A pin button re-asks the resolved
sequence. With several accounts, the cell and disposition tables gain an account
column, a `口座ごとの状況` panel lists each account's reported containers, cell
count and family coverage, and the page says that the status and reasons are the
scope's; nothing is totalled across accounts. The page writes, adopts and
approves nothing, and shows no valuation.

## Step 1: knowledge selection

This is the fold's own step 1. Stored rows reach it already resolved
(`resolved-at-cut`, above), so for them it only checks that no event has two
committed revisions. With full chains, `selectKnowledge` takes the whole
chains and a cut. It selects the revisions
committed at or before the cut, resolves every event's active revision
(committed by the cut, no successor committed by it; supersession across
events included), and only then does the fold filter by range, account,
instrument, kind and leg. A date, account or instrument correction and a
dateless withdrawal therefore always decide which revision is active.

| Selection status     | When                                                                                                                                                            |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `active`             | Committed by the cut, no successor committed by it                                                                                                              |
| `superseded_at_cut`  | Its successor was committed by the cut                                                                                                                          |
| `recorded_after_cut` | Committed after the cut                                                                                                                                         |
| `chain_inconsistent` | Two active revisions of one event, a cycle, a successor committed earlier, or a pointer the input lacks                                                         |
| `knowledge_unlogged` | No commit, a commit of another epoch, or a successor without one: when it became known is not recorded in this history; every revision of the event is affected |

Claim holders at the cut are the active revisions only; a `(book, key)` two
active events hold is listed in `duplicateClaims`.

## Steps 2–6: the fold

Cells are per (account, unit) and per (account, instrument). Each leg of a
cell gets exactly one disposition, decided in this order (the first rule
that matches):

| #   | Disposition (gap)                                                            | Rule                                                                                                                                                                                                                     |
| --- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | `recorded_after_knowledge_time`, `superseded_at_knowledge_time`              | From the selection                                                                                                                                                                                                       |
| 2   | `other_basis`                                                                | The leg's basis is not the request's (cash → `cash-movement`, and so on); no fallback                                                                                                                                    |
| 3   | `knowledge_unlogged` (`knowledge_unlogged`)                                  | From the selection, whatever the date                                                                                                                                                                                    |
| 4   | `unknown_effect` (`revision_chain_inconsistent`)                             | From the selection, whatever the date                                                                                                                                                                                    |
| 5   | `identity_changed`, `alias_conflict`, `claim_conflict`, `writer_unsupported` | Adapter flags, whatever the date; also reach every requested cell the flagged revision's chain touched (the legs of its predecessors superseded by the cut, a legless withdrawal's included) and mark them `needsReview` |
| 6   | `unknown_effect` (`leg_effect_unknown`)                                      | A leg on the `unknown` basis: not even its time role is known                                                                                                                                                            |
| —   | —                                                                            | The leg is placed by the time of the basis's role (below)                                                                                                                                                                |
| 7   | `correspondence_link`                                                        | A correspondence of a movement: never added                                                                                                                                                                              |
| 8   | `state_no_effect`                                                            | `canceled`, `returned`, `unknown`                                                                                                                                                                                        |
| 9   | `breakdown_attribution`, or `unknown_effect` (`leg_sign_unknown`)            | A breakdown of a movement: never added; a negative one not outside the window is refused                                                                                                                                 |
| 10  | `outside_range`                                                              | Before the start capture or after the end capture                                                                                                                                                                        |
| 11  | `unknown_effect` (`leg_effect_unknown`)                                      | A state the policy does not map                                                                                                                                                                                          |
| 12  | `unknown_effect` (`leg_subject_unrecognized`)                                | A movement no account resolves                                                                                                                                                                                           |
| 13  | `unknown_effect` (`own_transfer_held`)                                       | Movements on two own accounts in one revision, unless it is one whole transfer (below)                                                                                                                                   |
| 14  | `unknown_effect` (`event_time_unknown`)                                      | No time to place it by                                                                                                                                                                                                   |
| 15  | `unknown_effect` (`leg_value_not_exact`)                                     | An inexact value                                                                                                                                                                                                         |
| 16  | `unknown_effect` (`leg_sign_unknown`)                                        | A negative value: the direction is the role, the value a magnitude                                                                                                                                                       |
| 17  | `boundary_same_day`                                                          | On a capture's boundary: a candidate, never adopted                                                                                                                                                                      |
| 18  | `applied`, `pending_shown_apart`                                             | `captured`/`debited`/`credited`/`confirmed`; `authorized`/`requested`/`in-transit`/`proposed`                                                                                                                            |

A movement no account resolves is classified against every requested cell of
its unit (with rule 12 in place of being counted) and recorded once, with its
most severe outcome in closed-code order; when no requested cell has its unit
it is classified against the requested range. In each cell of its unit its
outcome adds to the ignored counts (counts only, never a total), so one such
leg can be counted in several cells. Legs of no cell are recorded
once as `recorded_after_knowledge_time`, `superseded_at_knowledge_time`,
`other_basis` or `other_account`. A revision without legs gets one record:
`recorded_after_knowledge_time`, `superseded_at_knowledge_time`,
`knowledge_unlogged`, `unknown_effect` (an inconsistent chain, or an unmapped
state with `leg_effect_unknown`), its adapter flag, or `state_no_effect`.

Time is placed in Asia/Tokyo: capture instants (and event instants) are
rewritten with `+09:00` before `compareTemporal`, so a capture at `16:00Z`
belongs to the next Tokyo day. An event instant is ordered against a capture
instant exactly: before it is outside or in the start, after it is inside,
and only an equal instant is a boundary candidate. An event date on a
capture's Tokyo day is a boundary candidate; a period overlapping that day, a
date or period in another zone than Asia/Tokyo, an unknown time, no time of
the basis's role or two of them is `event_time_unknown`. The window runs from
the start capture to the end capture (a stale start capture counts the events
between its day and the start date; a stale end capture leaves the later
events outside); without a start it begins after the start date, without an
end it ends with the end date.

The start is one stock balance whose sign meaning is `asset-positive` or
`liability-positive` (negated, so every cell is asset-positive), or one
identified position. Otherwise the cell names why: `no_start_snapshot`,
`start_metric_not_stock`, `start_sign_unknown`, `start_ambiguous_metrics`,
`start_ambiguous_positions`, `start_value_not_exact`,
`instrument_not_identified`.

Several stock balances of one account and unit are one start only when they
restate one figure: the same metric and sign meaning, read at the same capture
instant, with equal exact amounts, each from another provider list. The first
by reference is shown, and the start or end context id covers them all. SBI
Shinsei needs this: one collection run reads each deposit from up to three
lists, all `deposit.balance`. Any difference, and two rows of one list, keep
`start_ambiguous_metrics`: which figure is right is not decided here, and
nothing is added (INV06). The reported end follows the same rule.

Each cell returns the start, the reconstructed figure (start plus applied
movements, exact, or absent with the first blocking reason), applied, pending
and boundary counts with exact totals kept apart, ignored counts by
disposition, unknown references, gap codes, the partition and `needsReview`.
Scope gaps (`family_not_evented`, `history_coverage_unknown`, `history_gap`)
keep the figure but make the partition `partial-verified-scope`; every other
gap makes it `not-computable`. Nothing is totalled across accounts:
`netWorth` is `"not-computed"`.

## Step 7: the explanation

| Status                               | When                                                                                                                                                                       |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `unavailable`                        | `no_reported_container`: a cell of an account no reported container lists                                                                                                  |
| `not_comparable`                     | `reported_end_missing`, `same_capture_as_start` (the end is the start capture read again), `snapshot_basis_unknown`, `reported_end_not_exact`, `reconstruction_incomplete` |
| `reconciled`                         | Complete cell, no boundary candidate, remainder zero                                                                                                                       |
| `consistent_with_boundary_exclusion` | Complete cell with boundary candidates, remainder zero                                                                                                                     |
| `consistent_with_boundary_inclusion` | Complete cell, remainder equal to the boundary candidates' total                                                                                                           |
| `difference_unexplained`             | Otherwise                                                                                                                                                                  |

`snapshot_basis_unknown` covers an end that is not one stock figure with a known
sign, a different metric from the start, an end captured before the start, the
settlement-date basis, and a holding of a container nobody has read the basis
of. SBI Securities' domestic holdings move on the trade date; its foreign ones
were seen to move up to three days before it. A trade dated up to seven days
after a capture, an allowance that also covers ordinary holidays, is a boundary
candidate of that capture
([ADR 0157](adr/0157-trade-events.md#holdings-by-trade-date)). The remainder
`reported − reconstructed` is exact whenever both are, an incomplete cell
included, and is never written or absorbed. The components shown beside it:
late-recorded movements (`explainLate`, a diff of the selection at the end
capture's cut and at the asked cut, when the caller supplies that baseline),
pending movements and boundary candidates. Boundary candidates are tried all in
or all out; a subset is never tried, so start and end candidates that only
partly explain the remainder leave it `difference_unexplained`.

## Step 8: the manifest

Schema `reconstructed-state-v1`, engine release, input contract, resolution,
policy ids, zone, basis, range, accounts, `knowledgeAt`, the cut and the
baseline cut, both reported context ids, event-set version, adapter release,
writers, identity, evidence-alias and coverage releases, the family and history
coverage rows in canonical order (so the id changes when coverage does), FX
reference and policy references. `canonicalReconstructionManifest` gives its
canonical text synchronously; `contextId = canonicalDigest(manifest)` is the
caller's step. Any input order gives the same output and the same id.

The B adapter's posting-date interpretation is `reconstruction-adapter-b-v4`,
pinned in both this manifest and the outer query manifest. Stored revisions
and knowledge cuts are unchanged by the reader upgrade, but manifest/context
identities intentionally change with that interpretation version. An old cut
stays stable as later events arrive under the same reader contract; it is not
an assurance of identical output identities across reader versions.

## Checking historical cash balances

[The cash history test](../packages/domain/test/cash-revisions.properties.test.ts)
compares the fold with a book of signed yen and cents for two accounts.
The book sees only the changes known at each cut. The fold sees the whole
shuffled history, including later corrections and withdrawals. Each cut
checks applied and pending event identities, amounts, the reconstructed
balance, the remainder and the change since the preceding cut. The test
name gives the seed to reproduce a history.

## Limits

- Cost: at the budget a fold takes about 0.45–0.72 s on `bun` locally without
  a baseline and 0.92–1.38 s with one, most of it re-checking each selection;
  not measured on workerd (ADR 0052).
- Knowledge, chain and adapter-flag blocks apply whatever the date: a flagged
  chain dated outside the window still blocks the cell, and a flagged leg no
  account resolves blocks every requested cell of its unit.
- Route cost: one answer for an account with 1,500 settlements (4,500
  revisions) on the statement-scale store took about 1.1–2.0 s on
  `bun:sqlite` and 1.3–1.7 s on workerd over a local D1 (one harness run, each
  figure a median of three requests). On instrumented requests about 1.1–1.3 s
  was waiting on D1 and about 0.2–0.65 s the rest, the Worker's own work and
  local transport: an approximate bound on its CPU time, since Worker work
  overlapping a concurrent statement counts as D1. Against the default 30 s
  of CPU per request on Workers Paid (no `limits.cpu_ms` is set) that rest is
  about 2%, and the whole wall time about 6%. 26 D1 statements per answer
  (ADR 0058, amendment of 2026-10-09), measured before a cash answer also read
  the banks' lists (at most one more). Remote D1 is not measured.
- The page and the route answer a scope of one to 20 accounts and a range, and
  no valuation is shown. A scope shares one cut, one load and one read per date:
  on the CI-scale statement store, the six mapped accounts together took
  about as long as the SMBC account alone (about 0.14 s each on `bun:sqlite`
  locally, not asserted); not measured on workerd or remote D1
  ([ADR 0116](adr/0116-reconstructed-state-account-scope.md)).
- Which accounts no reported container lists is read from today's account
  mappings, not as of either date (as the reported state reads its rows);
  the manifest's `accountSources` names the mapped sources it read.
- A scope's status and reasons are the scope's: a selector reason (an
  unlogged revision, a conflict, an identity change) does not say which
  account it concerns, an account without a reported container makes the
  whole scope `unavailable`, and a scope whose end balances come from captures
  at different instants has no late part (`end_captures_differ`). A smaller
  scope or one account answers those. A scope whose union passes a bound is
  refused as a whole.
- The input is provisional. Of ADR 0052's held questions, 2 and 8 are
  answered, 1 mostly and 5 partly; 4, 7 and 10 are narrowed but still held,
  and 3, 6, 9 and 11 are held as written (ADR 0052, amendment).
- Revisions written before the guard (G1b) have no commit. While one is in
  force at the cut (no logged revision superseded it, directly or through a
  pre-log chain), the account is `indeterminate` (`knowledge_unlogged`); one
  a logged correction replaced is history.
- An instant cut at or after the log's last `known_at` is `provisional`: a
  later commit from a lagging worker clock can still resolve it to a later
  sequence. The resolved sequence reproduces the answer.
- The load is whole-history: a scope whose accounts together touch more than
  2,000 events is refused at every range.
- Newly accepted SBI Shinsei settlements from the admitted
  `sbi-shinsei-top-balances-and-activity` parser carry the provider's civil
  posting date. The cash fold applies a date strictly between snapshots;
  a date on either capture day remains a boundary candidate. Older sealed
  acceptances and SMBC settlements still have no typed `posting` time and
  remain `event_time_unknown`; no timestamp is inferred from their effective
  time. No existing correct match is withdrawn or rewritten to add a time
  ([ADR 0058 amendment](adr/0058-knowledge-selector-and-reconstruction-adapter.md#amendment-2026-11-12-sbi-shinsei-settlement-posting-dates)).
- Card accounts have no reported container and their movements are on the
  purchase-recognition basis, so on the cash basis a card account produces no
  cell at all: the query answers `unavailable` (`no_reported_container`), its
  purchases listed as `other_basis`. Bank accounts' only events are reviewed
  card settlements, so their families are not evented.
- No producer states family or history coverage (`coverage-producer-none-v1`),
  so no real account can be `complete` today.
- A holding first bought inside the range has no start figure
  (`no_start_snapshot`), a share split stays an unexplained difference, and only
  SBI Securities' cash trades are events. How a reported holding changed
  between two dates is the reported state's own comparison
  ([holdings changes between two dates](reported-state.md#holdings-changes-between-two-dates),
  ADR 0075), not a reconstruction.
- Selection cost: one load reads the whole history of every touched event;
  measured once on `bun` locally (not asserted), 1,500 events with 4,500
  revisions loaded in 63–76 ms and selected in 198–257 ms; not measured on
  workerd or D1 (ADR 0058).
- A `transfer` revision with exactly two movements on the basis, a decrease and
  an increase of one exact quantity on two known accounts, applies each side to
  its own account
  ([ADR 0154](adr/0154-own-transfer-auto-rule.md#the-reconstructed-state-applies-it)).
  Any other revision that moves two own accounts is held.

## Validated fold and late composition (2026-11-12)

The domain's `reconstructStateWithLate` returns the validated fold state and
the whole-scope late revision diff together. `queryReconstructedState` calls
it once. The previous query called `reconstructState`, then standalone
`explainLate`, repeating both selections' canonical validation when a
baseline was available. No row is read again or omitted by this composition.

The old public entrypoints retain their result shapes and validation,
including their distinct refusal order. Inputs are revalidated on every
call; no caller-supplied bypass or cross-call cache exists. Without a
baseline, `late` remains null and the query's existing `lateUnavailable`
reason is preserved. The late list remains the whole-scope revision diff,
which can include revisions outside a reconstructed cell's date window.
The SQL, budgets, policy and engine releases, state/route contracts,
manifests and context IDs are unchanged
([ADR 0052 amendment](adr/0052-reconstructed-state-fold.md#amendment-compose-the-validated-fold-and-late-explanation-2026-11-12)).

This establishes less repeated validation, not a measured latency improvement.
The cost figures in [Limits](#limits) remain historical measurements of the
earlier implementation. No new workerd or remote D1 latency is established.
