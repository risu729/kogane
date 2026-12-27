# Change lifecycle: plan, simulate, approve, commit

Architecture addendum A09 (SC17, UC69/UC70, AT69/AT70; addendum 10 §5–§6 and
§9, addendum 11 §5, addendum 12 §2–§4). This change turns a correction from a
one-way write into a four-step, resumable, idempotent operation: a plan fixes
what would change and at which revisions, a simulation measures it on the
server, an approval binds a human to that exact plan, and a commit applies it
in one guarded transaction and hands back a stable receipt.

There is **no external money action** here and none can be added by
configuration. The command kinds are a closed list in code (`CHANGE_KINDS`,
`packages/application/src/command/contract.ts`), and the `change_plans.kind` and
`operation_receipts.operation_kind` CHECK constraints admit exactly the same
list:

| Kinds                                                                                | Since | Plannable                                                                                                 |
| ------------------------------------------------------------------------------------ | ----- | --------------------------------------------------------------------------------------------------------- |
| `identity.assign`, `identity.release-override`                                       | 0031  | yes                                                                                                       |
| `relation.accept`, `relation.reject`                                                 | 0031  | yes                                                                                                       |
| `card-settlement.accept`, `card-settlement.reject`, `card-settlement.withdraw`       | 0045  | yes ([card settlements](card-settlements.md))                                                             |
| `card-purchase.exclude`, `card-purchase.restore`                                     | 0051  | no: [refused](#card-purchase-review-kinds-migration-0051) until a planner exists                          |
| `card-refund.allocate`, `card-refund.withdraw`                                       | 0051  | no: refused until a planner exists                                                                        |
| `card-installment.link`, `card-installment.unlink`                                   | 0051  | no: refused until a planner exists                                                                        |
| `identity.crosswalk.accept`                                                          | 0058  | no: retired (ADR 0030's amendment); the CORE CHECK still admits it, the vocabulary refuses it             |
| `economic-event.adopt`, `economic-event.correct`, `economic-event.move`              | 0071  | no: [vocabulary only](#economic-event-kinds-migration-0071), refused at every step until a planner exists |
| `economic-event.withdraw`                                                            | 0071  | yes, for an own transfer ([ADR 0154](adr/0154-own-transfer-auto-rule.md#taking-one-back))                 |
| `card-debit-account.record`, `card-debit-account.end`, `card-debit-account.withdraw` | 0126  | yes ([per-card debit account settings](#card-debit-account-setting-kinds-migration-0126))                 |

## Card debit account setting kinds (migration 0126)

[ADR 0139](adr/0139-card-debit-account-settings.md): the owner's record of
which bank account pays a card's bills, for a period of due dates. The
payloads are exact-key objects (`validCardDebitAccountSettingPayload`,
`packages/domain/src/card-debit-account-setting.ts`):

| Kind                          | Payload                                                                      | Writes                                                                                                    |
| ----------------------------- | ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `card-debit-account.record`   | `cardAccountId`, `bankAccountId`, `validFrom`, `validTo` (or null), `reason` | revision 1 of a new setting (`cdas_…`), and the owner default for each side that passes ADR 0082's checks |
| `card-debit-account.end`      | `settingId`, `validTo`, `reason`                                             | the next revision with that last due date                                                                 |
| `card-debit-account.withdraw` | `settingId`, `reason`                                                        | the next revision, which ends the setting                                                                 |

The planner (`cardDebitAccountSettingPlan`,
`packages/application/src/operations/card-debit-account-target.ts`) refuses
with `needs_scope_resolution` and a closed reason: `card_account_not_card`
(the card is not a resolved Vpass, MyJCB or My Digital Connect card account),
`bank_account_not_deposit` (not a resolved deposit account),
`bank_account_currency_differs` (a reference of the bank account states a
currency other than the card's issuing currency, JPY for every source) and
`setting_overlaps` (with the other setting's
`card-debit-account-setting:<id>`). An `end` that changes nothing or ends
before the first due date is `invalid_command`; an `end` or `withdraw` of a
withdrawn setting is `stale_context`, of an unknown one `target_missing`. The
plan pins `card-debit-account:<card>`, so another record, end or withdrawal of
the same card between plan and commit writes nothing (`stale_context`). The
writer (`services/processor/src/card-debit-account-commands.ts`) re-judges the
accounts of a record, then appends the decision
(`card-debit-account-setting:<id>`, `accept` / `supersede` / `reject`) and the
setting row; the table's triggers refuse a broken revision chain, a decision
that is not the row's and an overlap again. The outbox target is
`agent-notify`, because no projection reads a setting.

A record also applies the owner default
([ADR 0082](adr/0082-owner-default-ownership.md)) to the card account
(`liable_party`) and the bank account (`beneficial_owner`) where ADR 0082's
checks pass on every current mapping of that account
([ADR 0139, amendment 2026-12-12](adr/0139-card-debit-account-settings.md#amendment-2026-12-12-a-record-applies-the-owner-default-to-its-card-and-bank-account)).
Such a plan also pins `ownership:<role>|<account>` for each side it applies;
the writer judges the sides again, appends a decision and an accepted relation
to `party:owner` per side (citing the setting and the owner-default marker),
and its reservation repeats the checks. A pinned side that no longer passes at
commit writes nothing, answers `stale_context` with the pins in which the plan
differs from a fresh plan, and marks the plan `stale`. Its outbox target is
`identity-projection`, as an ownership review's; the receipt lists the sides
as `ownerDefaults`. A side that fails a check is left as it is.

## The four steps

| Step       | What it does                                                                                                                                                   | What it changes          |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| `plan`     | Validates the payload, resolves its targets, records the revisions they are at now, simulates, and stores the plan under its digest.                           | `change_plans` only      |
| `simulate` | Re-runs the same engine against the current store and reports the impact plus whether the plan has gone stale.                                                 | nothing                  |
| `approve`  | Binds one human principal to one plan digest, with a scope, an expiry and a use count. Re-checks the revisions first and marks the plan `stale` if they moved. | `approvals`, plan status |
| `commit`   | One D1 batch: reserve the receipt, verify every expected revision, write the decision, write the receipt and the outbox rows.                                  | everything, atomically   |

`operation` (a fifth route) returns the receipt of a completed operation.

A `relation.accept` or `relation.reject` payload's `validFrom` and `validTo`
are each `null` or a calendar day (`YYYY-MM-DD`; `2026-02-30` is not one),
and `validFrom` is not after `validTo` (they may be the same day); anything
else is `invalid_command` at `plan` (`validPayload`). The check runs when a
plan is created; `approve` and `commit` do not re-check a relation plan that
is already stored.

### Plan digest

```text
planId = planDigest = canonicalDigest({ kind, payload, expectedRevisions, baseContextId })
```

`canonicalDigest` is `packages/domain`'s `canonical-json-v1` SHA-256. The plan
row's primary key **is** that digest, so there is no second stored copy that
could disagree with it. Any change of kind, payload, expected revision or base
context produces a different plan id, and an approval bound to the old digest
can never apply to the new one (SC17, INV09).

Planning the same change again returns the same plan while it is open and
unexpired (`created: false`). Once a plan has expired while still `planned`
or `approved`, planning the same change over unchanged data is a **renewal**
([ADR 0080](adr/0080-renew-expired-change-plans.md)):

```text
planId = canonicalDigest({ kind, payload, expectedRevisions, baseContextId,
                           renewal: { ttlSeconds, window } })
window = floor(createdAt in epoch ms / (ttlSeconds * 1000))
```

`createPlan` answers a renewal of the previous window that has not expired, and
otherwise creates the current window's; a plan created in window w lives until
at least window w + 1 begins, so three key lookups decide it. The expired plan
is kept unchanged and stays unapprovable. A committed, stale or rejected plan is
never renewed. Two callers whose clocks straddle a window boundary can each
create a renewal; both pin the same revisions, so at most one commits and the
other is refused `stale_context`. `simulate` re-derives a renewal's id from its
own `created_at` and `expires_at`, so a renewal is fresh until a pin moves;
`resimulatedPlanId` is then the plain digest of the current data.

### Approval id

```text
approvalId = commandKey("ap", [planId, approver, now, sortedScope, uses])
```

The approval's lifetime is not part of its id. An `approve` that finds its
approval row already written (the same approver, plan, instant, scope and use
count) inserts no second approval and answers with that row: its stored
`expires_at` and `uses_remaining`, not the lifetime the repeated request asked
for, so the receipt always equals what `readOwnApproval` and `commit` read.
The processor route always asks for the default ten-minute lifetime.

The approval insert carries the conditions `approve` checked before it: the
plan is open and unexpired and every expected revision still holds. When the
plan's status or a pin moved between those reads and the batch, the insert
writes nothing, and `approve` runs its pre-check again over the stored plan
to name it, with the code and refs a request arriving after the move gets:
`stale_context` with the moved refs (and the plan marked `stale`) for a moved
pin, `plan_not_open` for a plan committed or marked stale meanwhile (its
status is checked before its pins, so a committed plan is never marked
stale). A miss the pre-check does not see still answers `plan_not_open`,
never success. The expiry does not move between the two: both compare the
plan's fixed `expires_at` with the request's one `now`. Before 2026-11-21
every such miss answered `plan_not_open`,
so a plan whose pin had moved stayed `planned` and the confirmation screen
said it was already committed or invalid instead of offering the
re-simulated plan.

### Expected revisions

Every impact query joins `published_parse_runs`. Since migration 0026 "current"
is membership in that projection, not `superseded_by_parse_run_id IS NULL` and
not `status = 'ok'` ([publication-gate.md](publication-gate.md)): a successful
but unadopted run is a future candidate, and it must not appear in the
difference a human approves. `change-lifecycle.test.ts` seeds an unadopted
second run over the same reference and asserts the count does not move until
the run is published.

`expectedRevisions` is `{ subjectRef: revision }`:

| Subject prefix                  | Meaning                        | "Current revision" is                                                                                                                                                            |
| ------------------------------- | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `account_mapping:`              | a `source_accounts.id`         | `max(account_mappings.revision)` for that reference                                                                                                                              |
| `instrument_mapping:`           | an `instrument_identifiers.id` | `max(instrument_mappings.revision)` for that identifier                                                                                                                          |
| `relation:<kind>\|<from>\|<to>` | one typed relation triple      | the number of `entity_relations` rows for the triple                                                                                                                             |
| `proposal:`                     | a reconciliation proposal      | the highest revision of its `proposal:<id>` decisions                                                                                                                            |
| `card-purchase:`                | a recognised card purchase     | the event's live revision, 0 when it has none                                                                                                                                    |
| `economic-event:`               | an economic event's head       | its highest revision while live, its negation once superseded without a newer revision of its own (merged away), 0 when it has none (ADR 0054; the card settlement plans pin it) |
| `card-debit-account:`           | a card's `accounts.id`         | the number of `card_debit_account_settings` rows that name the card (ADR 0139)                                                                                                   |

A subject with no history answers `0`. The check is **not** a preceding
`SELECT`: `expectedRevisionsSql()` is a condition of the receipt-reservation
statement inside the commit batch (addendum 10 §5). A revision that moved
between plan and commit therefore writes nothing at all — not the receipt, not
the decision, not the outbox row. `change-lifecycle.test.ts` asserts the row
counts of all four new tables plus `decision_revisions`, `decision_operations`
and `account_mappings` before and after a failing guard.

### Pair pins

A candidate read decides an identity pair from records under several
references, while a command acts on one triple or one mapping. The planner
(`packages/application/src/operations/pair-references.ts`, called from
`targets.ts`) therefore pins every reference of the pair a command decides,
with the subject kinds above, so a decision recorded under any of them between
plan and commit moves a pin and the plan is stale
([ADR 0077, amendment 2026-11-08](adr/0077-account-connection-candidates.md#amendment-2026-11-08-a-pair-plan-pins-every-reference-of-the-pair)):

| Command                                                                                                                                                                                     | Pair                                    | Pinned besides its own subject                                                                                                                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `relation.accept` / `relation.reject` of `connection_contains`, `connection:` → `source_account:`                                                                                           | (identity value, direct source account) | the triple under every producer's review reference of the identity value, and under each reference migration 0029 backfilled under a key 0063 rewrote (mapped through the review row its id names, as the candidate read maps it) |
| `identity.assign` of an instrument with candidate provenance                                                                                                                                | (anchor identifier, subject identifier) | the anchor's mapping (as before), `listed_as` from the target instrument to the subject and from the subject's current instrument to the anchor                                                                                   |
| `relation.accept` / `relation.reject` of `listed_as`, `instrument:` → `identifier:`, whose evidence names exactly the subject and one other identifier (the candidate's keep-apart payload) | (that identifier, the subject)          | both identifiers' mappings and `listed_as` from the subject's current instrument to the other identifier                                                                                                                          |

Any other command names no pair and pins only its own subject. The pins are
not `simulation.targets[]` entries: the confirmation screen's table lists the
command's own subject, and a moved pair pin answers `stale_context` with the
moved reference among its refs. Approval and commit also re-read the pair's
references: one the plan does not pin (another producer's first review of the
identity value recorded after planning, or a plan made before pair pins) makes
the plan stale before the batch, and an account pair's commit batch carries
the same check as a condition of the receipt reservation, so a review recorded
between the commit's reads and its batch writes nothing. An instrument pair's
references are functions of its two pinned mappings, so its set cannot change
while the plan is fresh. A `connection_contains` triple no review names pins
only its own triple. So do two kinds that decide no pair, so there is nothing
else to pin:

- A `same_account` decision. Every reader takes its status from its own
  triple's rows only: the balance projection reads each orientation as a
  triple of its own (`projectionRelationsSql`), and the account candidate read
  reports each stored orientation with its own status and derives no status
  of the pair from them. The plan shows that one triple. A decision under any
  other triple, the reverse orientation included, therefore changes neither
  what the plan showed nor what its commit writes. A rejection withdraws only
  its own orientation: an acceptance stored in the other orientation stays in
  force in the projection.
- A `listed_as` decision whose evidence does not name exactly the subject and
  one other identifier. Its triple names one instrument and one identifier.
  The instrument candidate read applies it to the pair of that identifier and
  each identifier mapped to the instrument when the read runs, not when the
  decision is committed. Those pairs are a set that follows later mappings,
  not one pair, and the plan shows none of them. So no pair is named: the plan
  pins the triple, which is all it showed.

A `listed_as` payload whose evidence names the pair but whose instrument
(`fromRef`) is not the other identifier's current one (a hand-built payload;
the candidate's keep-apart payload names that instrument) is pinned as the
table says: its own triple, both mappings and the reverse orientation. It
does not pin `listed_as` from the other identifier's current instrument,
because its triple is no reference of the pair: the candidate read applies it
as it applies a decision that names no pair, and the pinned mapping keeps it
so until the commit. The mapping pin can only refuse such a plan, never let
its commit act on a state it did not show.

MCP clients reach the same layer
(`kogane_command_approve` / `kogane_command_commit` re-simulate before
forwarding), so they receive the same `stale_context`; like every refusal
that re-simulation finds, it is answered before forwarding, so the plan row is
not marked stale.

## Pending-to-posted link review

Reviewing a
[pending-to-posted card usage link](economic-events.md#pending-to-posted-links)
rides on `relation.accept` / `relation.reject`, the way the card ownership
review does, so the closed kind list and the `change_plans` /
`operation_receipts` kind CHECK constraints stay as they are. The payload is the
candidate's `relation` from `GET /api/v2/card-purchases`, plus a reason:

```json
{
  "relationKind": "pending_to_posted",
  "fromRef": "transaction:<pending observation id>",
  "toRef": "transaction:<posted observation id>",
  "validFrom": null,
  "validTo": null,
  "evidenceRefs": [
    "reconciliation-proposal:<proposal id>",
    "transaction:<pending observation id>@parse_run:<n>",
    "transaction:<posted observation id>@parse_run:<m>"
  ],
  "reason": "…"
}
```

The **marker** `reconciliation-proposal:<id>` names the proposal; the ends and
the evidence must be exactly the proposal's own targets, canonical
`transaction:<id>` refs, in that order (anything else is `invalid_command` or
`incomplete_evidence`). A `pending_to_posted` relation without the marker is
refused, because accepting one merges two purchase events and a bare relation
would claim the link without moving them; the commit re-checks it, so a plan
stored before the review existed cannot write one either (`invalid_command`).
What the command does is decided from the stored proposal, never from the caller
(`packages/application/src/operations/pending-posted-review.ts`):

| Kind              | Proposal / relation           | Effect                                                                      |
| ----------------- | ----------------------------- | --------------------------------------------------------------------------- |
| `relation.accept` | `proposed`, not linked        | merge: the pending-origin event survives, captured, holding both rows' keys |
| `relation.reject` | `proposed`, not linked        | reject: nothing moves in any event                                          |
| `relation.reject` | `accepted`, relation accepted | withdraw: the merged event is split back into two                           |

The plan pins `proposal:<id>` (its decision count), the relation triple and,
for every side whose row a live event holds, `card-purchase:<event id>` (its
live revision; 0 for an event with no live revision, such as the posted event
a merge absorbed). Every pin is also a `simulation.targets[]` entry, and the
simulation carries the invalidation `review:card-purchase-link`, which is how a
screen recognises this review. A rejection pins the holders too: the reviewer
decided about the events the screen showed. A candidate that cannot be
accepted answers with the code of its first blocker: `incomplete_evidence`
(a row no event holds), `needs_scope_resolution` (two card accounts),
`unsupported_semantics` (a purchase and a refund), `stale_context` (a side
already linked, a posted event no longer captured, a closed proposal).

The commit batch writes, after the receipt reservation (whose condition also
re-checks the proposal's status and the merge or split guard): the
`decision_operations` row, the relation decision and `entity_relations` row as
for any relation; a `proposal:<id>` decision (`accept`, `reject`, or `supersede`
for a withdrawal, revision = pinned + 1); the proposal's resolution — the 0032
trigger only lets a proposal be resolved by a `proposal:` decision — or, for a
withdrawal, the accepting decision's `superseded_by`, since a proposal row is
resolved once; and the merge or split batch of
`packages/storage-d1/src/atomic/card-purchase-recognition.ts` with `manual`
event decisions keyed by the operation. All of it is guarded on the receipt, so
a moved pin writes nothing anywhere, and a resend replays the receipt. Every id
the batch writes is keyed by the operation (the event decisions' digest includes
it), so a resend whose batch was built before the first commit landed finds its
own rows and writes nothing more, and another operation of the same plan finds
the plan committed and writes nothing. As for every other change, an agent on
the browser's command routes cannot approve or commit it; an MCP client can, as
itself, through `kogane_command_approve` and `kogane_command_commit`
([ADR 0084](adr/0084-mcp-operator-authority-without-delegation.md),
[agent API](agent-api.md#change-lifecycle-decisions)). The receipt's `result`
adds `proposalId`, `proposalDecisionRevisionId`, `review` (`accept`, `reject` or
`withdraw`) and `eventRevisions`.

A withdrawn link cannot be accepted again, a known limit: the proposal row stays
`accepted` (0032 resolves a proposal once) and the triple's newest decision is
`rejected`, so the candidate is closed. A link's status is its triple's newest
decision (by creation time, then insertion order), never a proposal recorded
after it, in the candidates read and in the purchase lane's merge guard alike
([ADR 0017's amendment](adr/0017-card-purchase-review-commands.md#amendment-2026-11-06-a-later-proposal-never-replaces-a-relation-decision)).
The two rows can be linked again only through a new proposal, which the purchase
lane writes when either row's event moves to a new observation
([economic-events.md](economic-events.md#pending-to-posted-links)).

## Card purchase review kinds (migration 0051)

[ADR 0017](adr/0017-card-purchase-review-commands.md) adds six kinds for the
reviews of a recognised card purchase that no relation kind can state honestly:
"this row is not a purchase", "this refund belongs to that purchase" and "these
rows are later portions of that installment plan". Migration
`0051_card_purchase_review_commands.sql` rebuilds `change_plans`, `approvals`,
`operation_receipts` and `decision_outbox` the way 0045 did, statement by
statement, so the two kind CHECK constraints admit them; every row, index and
trigger is carried over unchanged.

The payload contract (`validPayload`) takes exact keys only, with the id
shapes the lanes name, and the reason must be non-blank text of at most 1000
characters:

| Kind                      | Payload                                      | Checked                                                                                                                                                                                   |
| ------------------------- | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `card-purchase.exclude`   | `{ eventId, reasonCode, reason }`            | `purchase_<sha256>` or `refund_<sha256>`; `reasonCode` one of `card_fee`, `cash_advance`, `own_account_transfer`, `provider_adjustment`, `other`                                          |
| `card-purchase.restore`   | `{ eventId, reason }`                        | as above                                                                                                                                                                                  |
| `card-refund.allocate`    | `{ refundEventId, purchaseEventId, reason }` | a `refund_` id and a `purchase_` id                                                                                                                                                       |
| `card-refund.withdraw`    | `{ allocationId, reason }`                   | `ra_<sha256>`                                                                                                                                                                             |
| `card-installment.link`   | `{ obligationId, portionRefs, reason }`      | `obl_cp_<sha256>`; 1–36 distinct `transaction:<id>@parse_run:<id>` rows                                                                                                                   |
| `card-installment.unlink` | `{ obligationId, portionKeys, reason }`      | `obl_cp_<sha256>`; 1–36 distinct recognition keys, each the compact JSON text of `[source, producer, namespace or null, account, external id]`, at most 2048 characters as 0047 stores it |

**Limit.** The command API takes a request body of at most 16 KiB
(`services/app/src/command-api.ts`); the Processor's private
`/command/v1/*` routes bound it again at 16 KiB in bytes while reading it,
stop reading past the limit and answer `400 invalid_command`
(`services/processor/src/bounded-body.ts`). So a link or unlink whose 36
entries are long keys can exceed it and would need more than one plan; the
change that adds installment links decides how it splits them.

The reason codes, the subject prefixes (`card-usage-exclusion:`,
`card-refund:`, `card-refund-target:`, `card-installment:`) and the
invalidations (`review:card-purchase-exclusion`,
`review:card-refund-allocation`, `review:card-installment-link`) are named in
`packages/domain/src/card-purchase-review.ts`; nothing reads the prefixes or
invalidations yet.

**What happens today.** Nothing is executable. `resolveAndSimulate` looks a
review kind up in `REVIEW_PLANNERS`
(`packages/application/src/operations/targets.ts`), which is empty, so `plan`
answers `400 unsupported_semantics` with the kind as its ref, before the plan is
stored: no `change_plans` row is written. The processor registers
`cardReviewMutation` for all six kinds, and it returns null; a commit of a plan
row of these kinds that reached the table any other way re-simulates in
`failureReason`, answers `unsupported_semantics` and writes nothing. The
confirmation screen has labels for the six kinds, and no screen offers them. A
later change registers one kind's planner and writer; none adds a kind or
rebuilds these tables again.

## Economic-event kinds (migration 0071)

[ADR 0054](adr/0054-economic-consumption-guard.md#amendment-g2-as-implemented-2026-10-09)
(G2) adds four kinds for the common consumption guard's human-adopted writers:
adopt a proposal, correct an adopted revision, withdraw it, and move one
consumed row from one event to another in one commit. Migration
`0071_economic_event_command_kinds.sql` rebuilds the four command tables as
0058 and 0051 did, so the two kind CHECK constraints admit them; every row,
index and trigger is carried over unchanged, and no object of the guard's
migration 0070 is dropped or recreated.

The payload contract is `validEconomicEventCommandPayload`
(`packages/domain/src/economic-event-commands.ts`), which `validPayload`
calls: exact keys, a `family` from the transaction-family registry, a
non-blank reason of at most 1000 characters, and no amount (a restated leg
cites its transaction row):

| Kind                      | Payload                                                                |
| ------------------------- | ---------------------------------------------------------------------- |
| `economic-event.adopt`    | `{ family, proposalId, reason }`                                       |
| `economic-event.correct`  | `{ family, eventId, priorRevision, revision, releasedClaims, reason }` |
| `economic-event.withdraw` | `{ family, eventId, revision, decisionRevisionId, reason }`            |
| `economic-event.move`     | `{ family, claim, from, to, reason }`                                  |

`revision` (and each move member's) restates the whole revision: kind, state,
unknown reason, every leg (`account:` subject, role, basis, cited transaction
row) and every claim. The ADR's amendment lists what each shape checks.

**What happens today.** `economic-event.withdraw` takes back an own transfer:
it appends revision 2 (`unknown`, `conflicting_evidence`) and releases both
claims (`services/processor/src/own-transfer-commands.ts`,
[ADR 0154](adr/0154-own-transfer-auto-rule.md#taking-one-back)). The other three
kinds are not executable, for any principal. `ECONOMIC_EVENT_PLANNERS`
(`packages/application/src/operations/targets.ts`) has no planner for them, so
`plan` and `simulate` answer `400 unsupported_semantics` with the
kind as ref and write nothing; `approve` re-checks an economic-event plan's
eligibility, so a plan row of these kinds that reached the table any other
way is refused the same way for a human and with `approval_required` for an
agent; and `commit` re-checks the same eligibility before it calls any
writer, so it answers `unsupported_semantics` and writes nothing even for a
writer slot that would write (the processor's `economicEventMutation`
returns null). The
reserved `economic-event.resolve-identity` is not a kind here: CORE 0070
refuses it outright, and whether it joins the vocabulary is an open owner
question in the ADR. The page 振替・売買の記録 (`/activity`) offers
`economic-event.withdraw` for a transfer, and the confirmation shows the
transfer it takes back; no screen offers the other three. Their planners
exist (`own-transfer-plan.ts`,
[ADR 0057](adr/0057-own-transfer-proposals.md)) but are not registered: the rule
`own-transfer-auto-v1` adopts what can be adopted today.

## Tables (migration `0031_operations.sql`)

Additive only. No existing table, view, trigger or row is altered, and a Worker
build that predates the migration never reads or writes these tables. 0031 sits
between 0029 (which it needs for `decision_revisions` and `entity_relations`)
and 0035/0036/0037, and applies in any of those orders.

| Table                | Role                                                                                                                                                                                                                                                                                                                                                                  |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `change_plans`       | `plan_id` (PK, = the digest), `kind`, `payload_json`, `base_context_id`, `expected_revisions_json`, `simulation_json`, `created_by`, `created_at`, `expires_at`, `status` (`planned`/`approved`/`committed`/`stale`/`rejected`).                                                                                                                                      |
| `approvals`          | `approval_id` (PK), `plan_id`, `plan_digest`, `approver_actor`, `approver_verification` (always `server`), `scope_json`, `expires_at`, `uses_remaining`, `created_at`.                                                                                                                                                                                                |
| `operation_receipts` | `operation_id` (PK), `principal`, `operation_kind`, `payload_digest`, `plan_id`, `status` (`accepted`/`published`/`failed`), `result_json`, `created_at`, `published_at`; `UNIQUE(principal, operation_id)`.                                                                                                                                                          |
| `decision_outbox`    | `id`, `decision_revision_id`, `principal`, `operation_id`, `target`, `enqueued_at`, `processed_at`, `attempts`, `last_error_code`, `outcome`, plus the lease/backoff columns; `UNIQUE(decision_revision_id, target)`. Migration 0038 adds `progress_code`, `pending_polls`, `blocked_code`, `required_source_revision`, `evidence_ref` and `applied_source_revision`. |

Migrations 0045, 0051, 0058 and 0071 rebuilt these four tables only to widen
the kind CHECK constraints of `change_plans` and `operation_receipts`; columns,
keys, indexes and triggers are those of 0031 and 0038, and every row was
copied with explicit column lists.

Triggers, following 0018/0029:

- Nothing may be deleted anywhere; nothing may be inserted twice.
- `change_plans`: only `status` moves, and only away from `planned`/`approved`.
- `approvals`: the single permitted update is
  `uses_remaining = uses_remaining - 1`. An approval's `plan_digest` must equal
  its `plan_id`; the insert is refused otherwise.
- `operation_receipts`: only `status` (`accepted` → `published`/`failed`) and
  `published_at` move; a receipt is always inserted as `accepted`.
- `decision_outbox`: only `processed_at`, `attempts`, `outcome`,
  `last_error_code`, the lease columns and the 0038 completion columns move,
  `attempts` and `pending_polls` never decrease, `required_source_revision`
  never changes once stamped, a row is never marked processed without its
  completion evidence, and a processed row is never reopened — which is what
  makes a duplicate delivery a no-op rather than a rewrite.

`operation_id` is the primary key **and** `(principal, operation_id)` is
unique. Idempotency lookups happen in the principal's namespace; a second
principal reusing an operation id is refused with `idempotency_conflict`
rather than being allowed to collide.

## Idempotency and receipts

`commit` looks the receipt up in the `(principal, operationId)` namespace
before it looks at the approval:

- same key, same payload → the stored receipt, no second mutation;
- same key, different payload → `idempotency_conflict`;
- **an expired approval on an already committed operation still returns the
  existing receipt.** A reconnecting client is never told to redo an accepted
  judgement (addendum 10 §5). A new side effect still needs a valid approval.

The commit payload digest is computed server-side over
`{ planId, approvalId, kind, payload }`. A caller may send
`idempotencyPayloadDigest`; a mismatch is `idempotency_conflict`.

The key must also be free in the decision ledger (`decision_operations`). A
commit that writes a ledger row writes it in the same batch as its receipt, so
a ledger row under a key with no receipt comes from a route that keeps no
receipt: the direct identity command (`/identity-revise`, the legacy CLI path)
or the reconciliation job's rule acceptance of a proposal (`acceptProposal` in
`services/processor/src/reconciliation-commands.ts`). Those derive their
decision ids from the operation id with the same key function the commit
writers use (`dr` over `["command", id]` for identity commands and relations,
`["proposal", id]` for proposal decisions), so before 2026-11-07 a commit
reusing such a key found the other route's ledger row and decision as if they
were its own: an identity commit answered an accepted receipt and wrote
nothing, and a relation commit tried to link the identity decision, which the
0029 `entity_relations_provenance` trigger refused with an unexplained SQL
error; a relation commit under a key the rule acceptance used skipped its own
ledger row and wrote its decision and relation against the rule's. The rule
acceptance's keys are `reconciliation-<digest>`, while a review commits under
the key its caller chose (the web client's is `op-` and part of the approval
id), so a reviewer judging a proposal the rule accepted commits as before. The
receipt reservation now also requires that no ledger row holds the
key, so such a commit writes nothing and answers `idempotency_conflict` with
its plan open and its approval unspent; the caller commits again under a fresh
operation id. Stored ids are unchanged (nothing is re-derived). The other
direction already held: the direct route reads the ledger first and answers
`idempotency_conflict` for a row with another payload digest or actor
(`decision-log.md`).

The lookup is a read, so a second command can take the key between it and
the commit batch. The batch therefore decides again: its first statement
reserves the key only while no receipt holds it, and every later statement
(the planner's mutation, the approval consumption, the plan's `committed`
status and the outbox rows) is joined to **this command's own receipt** —
the same operation id, principal and payload digest
(`receiptExistsGuard` in `packages/storage-d1/src/atomic/decision-commit.ts`;
the audit record also requires its `created_at`). The identity planner's
mapping, decision and supersession statements, which the identity command
joins to a ledger row under the operation id (a row a command of another kind
under the same key writes too), each carry the receipt guard as well
(`identityMutation` in `services/processor/src/change-commands.ts`); a
reviewed pending-to-posted merge or split carries it on its first decision,
and its later statements require that decision, whose id is derived from the
operation id and the merged rows. A command of the same
principal with another payload that took the key first leaves a receipt none
of those statements accepts, so the loser writes nothing (its plan stays
open, its approval unspent, no decision, relation or outbox row) and answers
`idempotency_conflict`. An identical command that took it first leaves this
command's own receipt; the statements' own `NOT EXISTS` and status
conditions keep the loser from writing anything twice — the approval is
consumed only while its plan is still open, which the batch closes after
consuming it, so a raced replay spends no second use of a multi-use
approval — and it answers `replayed: true` with the stored receipt. A
writer whose statements are not idempotent on their own rows (the card
settlement writer's ledger row and economic statements) makes that loser's
batch fail on a trigger instead; D1 rolls it back whole, and `commit`, which
finds this command's own receipt after any failed batch, answers with that
receipt rather than the error. Before
2026-11-06 the join named only the operation id and principal, so such a
loser could still close its own plan, spend its approval and, where its
planner derived ids the winner had not written (a relation losing to a card
settlement, say), write its own decision and relation (an identity assignment
losing to a relation wrote its manual mapping with no decision), or fail
with an SQL error instead of the conflict (on the shared `decision_operations`
row, or, for an override release losing to a relation, on the decision log's
append-only trigger).
`decision-commit-receipt-guard.test.ts` (storage-d1) holds the earlier
statement text frozen and proves the guarded statements equal to it on random
and scaled stores wherever no other payload holds the key, silent where one
does, and searching the receipt by key without table statistics; the
processor tests race a commit against another payload of the same kind and
of another kind (a relation against a card settlement, both ways, and an
identity assignment and an override release against a relation), and
against an identical commit (a relation, a settlement rejection and a
settlement acceptance), through a D1 wrapper that commits the winner between
the loser's reads and its batch.

The reservation also carries the planner's own condition on the stored subject
(`precondition` of the planner's writes). The identity planner's is the identity
command's ledger condition (`precondition` of `prepareIdentityCommand` in
`packages/storage-d1/src/core/identity-commands.ts`): the mapping is still at
the expected revision, and an assignment's target exists or a release still has
a protection to release. A release keeps the mapping revision, so a second
release planned while the override stood still matches its expected revision
once the first has ended it. Before 2026-11-08 its commit reserved an accepted
receipt, spent its approval and closed its plan while the identity statements
wrote nothing, and the receipt named a decision that does not exist. Since
2026-11-08 the identity planner refuses a release whose subject has no
protection, with `target_missing` and the subject reference (`identityPlan` in
`packages/application/src/operations/targets.ts`, reading the same
`protected_mapping_subjects` view the ledger condition reads), and `approve` and
`commit` re-run the planner for `identity.release-override` before anything else
is written, as they do for the economic-event kinds. A release whose override
has ended is refused at whichever step comes next: nothing is written, its plan
stays open, its approval unspent, and a new plan of that subject is refused the
same way, so no caller is handed a plan that cannot commit. Before then planning
did not check protection, so a release of a subject no override ever protected
(a rule mapping) planned, approved and committed the same empty receipt. The MCP
decision tools run `approve`'s and `commit`'s own pre-check (`approvalPrecheck`,
`commitPrecheck`) at prepare and at confirm (`previewApproval`, `previewCommit`
in `packages/application/src/command/decision-preview.ts`), so
`kogane_command_approve` and `kogane_command_commit` give the same
`target_missing` with the subject reference, and the same answer whichever of an
input's refusals comes first, as the HTTP command routes
([agent API](agent-api.md#change-lifecycle-decisions)). A release whose override
another release ends between the commit's reads and its batch is refused by the
reservation's condition instead: it writes nothing and answers `stale_context`
with the plan id, its plan open and its approval unspent. A batch that wrote
nothing for none of the earlier reasons answers `stale_context` when the
planner's condition no longer holds, and `commit_failed` otherwise.

`accepted` ≠ `published`. `accepted` means the judgement is durable;
`published` means every outbox row of that operation has been processed. The
confirmation screen shows them as different states, and neither the UI nor an
agent may report an accepted change as "all screens updated" (addendum 10 §5,
addendum 11 §5).

## Decision outbox

This is **not** the collector R2 import outbox (addendum 12 §3). That one
carries fetched evidence towards the central store; this one carries accepted
internal judgements towards the read models.

`packages/storage-d1/src/core/decision-outbox.ts` (the Processor keeps the
historical import path) runs one bounded pass
per `runScheduled` tick, after the projections a decision may have
invalidated and the operation dispatch lane; only the audit log's
`audit_overflow` lane runs after it (`runScheduled` in
`services/processor/src/worker.ts`; `docs/observation-lanes.md`): it claims
up to 20 due rows under a 60 s lease, runs each target's processor, and turns
the operation's receipt `published` once no row of that operation is
unprocessed.

The publication is the second statement of the batch that completes a row,
so the completion that closes an operation's last row publishes its receipt
in the same transaction. Before 2026-11-21 the pass published at its end, for
the operations whose rows it had completed; an invocation that ended between
those (a D1 call refused at a platform limit by a later row's bookkeeping, or
the Worker evicted mid-pass) left every such receipt `accepted` with every
row processed, and no later pass looked at it again, because the publication
only followed a completion. Receipts stranded that way before the change stay
`accepted`: nothing publishes them retroactively.

### The four processor results

A processor no longer returns "some outcome" the dispatcher treats as done
(unified plan 05 §6, 01 §5). It returns one of four results, and **only one of
them closes the row**:

| Result                | What it means                                                                        | What the dispatcher does                                                                                         |
| --------------------- | ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| `pending(progress)`   | The work is running: a build that has not finished, a flag that is off.              | Records `progress_code`, counts a `pending_polls` (not an attempt), re-schedules. The row stays open.            |
| `completed(evidence)` | The downstream effect landed, with the reference that proves it.                     | Sets `processed_at`, `outcome`, `evidence_ref` and `applied_source_revision`. Only this can publish the receipt. |
| `retryable(code)`     | A transient failure (a lost writer fence, an unreadable stored input, an exception). | Records a safe code, backs the row off exponentially, counts an attempt; five attempts stop it.                  |
| `blocked(code)`       | Nothing will change without an operator: no processor registered, a budget exceeded. | Records `blocked_code`; the row is not claimed again until an operator clears it.                                |

`building`, an unregistered processor, a flag that is off and "the job was
enqueued" are therefore **never** completed, and the receipt of an operation
with such a row stays `accepted` (`contracts/stages.json`, acceptance G2-13).
A pending poll deliberately does not burn the failure budget, so a build that
needs many ticks cannot exhaust the retries a real failure needs.

`required_source_revision` is stamped on the row at its first claim: the
decision's own write already moved the CORE revision of migration 0038, so a
read model that covers that revision covers the decision. That is what lets a
lost response converge — the next delivery sees the published snapshot already
carrying the revision and completes the row without redoing the work, and
without re-consuming the approval (acceptance G2-11, G2-12).

| Target                | Processor today                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `identity-projection` | Runs a bounded `identitySweep`. The sweep only creates identity runs that are missing and seals them once, so a duplicate delivery changes nothing. `completed(identity_swept)`, with the number of sealed runs as its evidence.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `balance-projection`  | A07's `balanceProjectionOutboxProcessor` (`balance-projection-job.ts`), over the tables of migration 0030 (`docs/balance-read-model.md`). The Worker hands it in through `dispatchDecisionOutbox`'s `processors` argument; the target has no default, so a caller that omits it leaves the row `blocked(no_processor)` rather than closing it with a placeholder claiming a rebuild that never ran. The published snapshot it asks about is the READ database's pointer under the current CORE epoch (`docs/read-model-d1.md`). `READ_PROJECTION_ENABLED` is not read. Migration 0042 dropped the CORE projection tables, so there is no CORE fallback. Processor `BALANCE_PROJECTION_ENABLED` other than `"1"` leaves `pending(projection_flag_off)`. The four outcomes are the same. `completed(balance_projection_active)` with the published snapshot as evidence; `pending(projection_flag_off / projection_building / projection_behind_decision / input_capture_unstable / input_identity_pending)`; `blocked(<budget>_exceeded)`; `retryable(writer_lease_lost …)`. |
| `agent-notify`        | No transport exists and none is configured to exist, so there is no downstream state that could still become current: `completed(no_agent_transport)`. That is not the same as an unregistered processor, which is blocked. The commit does not enqueue this target.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

Delivery is assumed duplicated, out of order and interrupted. Nothing claims
exactly-once from a queue id; the guarantees come from the durable row, the
lease, the `processed_at` condition and the processors' own idempotence.

## Who writes what

Addendum 12 §2 asks for one write owner per area. The **observation pipeline**
is that owner for the decision, approval, receipt and outbox tables. The
evidence browser has a D1 binding, but a binding is not a business write
permission: it authenticates the human with the Access JWT, decides the grant,
and forwards to the pipeline's private `POST /command/v1/*` routes over a
`PIPELINE` service binding (the same pattern the importer uses for
`kogane-ingest`). Without that binding the browser answers
`503 command_executor_unavailable`; there is no fallback write path from the
reader. The browser answers with the pipeline's status and body bytes under
its own `Content-Type: application/json`; no header of the pipeline's crosses
back, so a pipeline answer never chooses how the browser's origin serves it.

Both sides check the grant. The browser refuses an agent's `approve`/`commit`
before forwarding; the pipeline refuses it again from the
`x-kogane-actor-kind` header, at the same private trust level as `/sweep` and
`/identity-revise`.

The identity mutation is not re-implemented. `prepareIdentityCommand` in
`identity-commands.ts` hands `executeIdentityCommand`'s own statements to the
commit, which puts them in its own batch under its own receipt guard. There is
one definition of what an identity command writes.

Every command is also recorded in the common audit log
([audit log](audit-log.md), ADR 0064): the browser forwards its request id and
path (`x-kogane-correlation-id`, `x-kogane-audit-path`) beside the actor
headers, and the pipeline refuses a command without them as it refuses one
without an actor. The plan, approval and commit batches each end with their
`applied` audit record, joined to the row the batch wrote, so a guard that
fails writes neither; a replay, a read (`simulate`, `operation`) and every
refusal are recorded by the browser after the answer.

## Rule decisions outside the lifecycle

A recorded rule an ADR names (INV07, [ADR 0001](adr/0001-domain-axes.md))
decides in a Processor lane without a plan, an approval or a receipt: no
person or MCP client consented, so none is written for it. Its decision is a
`decision_revisions` row with `method = 'rule'`, the rule's actor
(`rule:<policy>`), the policy named in its reason and no `operation_id`; the
economic writes of its batch are guarded by that row (`decisionEntry`)
instead of a receipt, and its commit row carries the rule as principal and
the decision id's digest. The lane's `lane` audit record names those rows
([audit log](audit-log.md)). Card settlements are accepted and withdrawn so
by `card-settlement-auto-v1`
([card settlements](card-settlements.md#automatic-acceptance),
[ADR 0139](adr/0139-card-debit-account-settings.md#amendment-2026-12-12-rule-card-settlement-auto-v1-accepts-what-a-setting-covers)),
through the writer `card-settlement.accept` and `card-settlement.withdraw`
commit with; own transfers are adopted by `own-transfer-auto-v1`
([ADR 0154](adr/0154-own-transfer-auto-rule.md)); SBI Securities' trades by
`securities-trade-auto-v1` ([ADR 0157](adr/0157-trade-events.md#the-writer));
card purchases by the purchase
recognition rules ([economic events](economic-events.md)).

## HTTP contract

```text
POST /api/command/v1/plan       { kind, payload, baseContextId? }  -> { plan, created }
POST /api/command/v1/simulate   { planId }                          -> { report }
POST /api/command/v1/approve    { planId, planDigest, scope? }      -> { approval, plan }
POST /api/command/v1/commit     { operationId, planId, approvalId,
                                  idempotencyPayloadDigest? }       -> { receipt, replayed }
POST /api/command/v1/operation  { operationId }                     -> { receipt }
```

- Access JWT required on every route; the actor is the verified `sub`, never a
  body field or a header the client controls.
- POST only, on exactly these five paths: any other method on them is
  `405` with `Allow: POST`. Everything else in the evidence browser stays
  GET-only: outside the Worker's POST route families (`/api/command/v1/*`,
  `/api/agent/v1/*` and `/mcp`, and `/api/ops/v1/*`), any request that is
  neither `GET` nor `HEAD` is still `405`, with `Allow: GET, HEAD`
  ([methods](production-evidence-browser.md#methods)).
- No query string, body bounded to 16 KiB, `no-store` on every answer.
- An `Origin` that is present and not the Worker's own is
  `403 origin_not_allowed` before the flag, the grant or the body is read
  ([ADR 0078](adr/0078-own-origin-state-changing-routes.md)), so a page on
  another site cannot drive the operator's browser session into an approval
  or a commit. A client that sends no `Origin` is unaffected.
- Only the upstream status and JSON body cross back to the client: no upstream
  headers, no exception text, no provider content.

### Grants

Two variables, both **JSON arrays of verified Access subjects** and both
allow-lists. The committed configuration names the human operator in
`OPERATOR_SUBJECTS` and leaves `AGENT_GRANTS` empty:

| Variable            | Names              | Capabilities                                      |
| ------------------- | ------------------ | ------------------------------------------------- |
| `OPERATOR_SUBJECTS` | the human operator | `interpretation.propose`, `interpretation.accept` |
| `AGENT_GRANTS`      | agents             | `interpretation.propose`                          |

One resolver reads them — `resolvePrincipal` in
`packages/application/src/command/grants.ts`, through the Worker's adapter
`services/app/src/grants.ts` — and it is the only grading on any command
surface: the five command routes and the seven `/api/ops/v1` routes call it.
The seven operations MCP tools would too, but `/mcp` refuses them from its
agent-only caller before they get that far
([ADR 0047](adr/0047-mcp-client-connection.md)); the delegated command,
decision and operations tools (`services/app/src/delegated-command-tools.ts`,
`delegated-decision-tools.ts`, `ops-tools.ts`) are graded instead by the
authority ADR 0084 gives every MCP client the MCP Access application admits
([ADR 0063](adr/0063-delegated-ai-operation-path.md),
[ADR 0084](adr/0084-mcp-operator-authority-without-delegation.md)).

- A subject in `OPERATOR_SUBJECTS` is the human operator.
- A subject in `AGENT_GRANTS` is an agent. Its `approve`/`commit` is
  `403 approval_required`; an agent sending `approved: true` is not an
  approval (addendum 10 §5).
- **A subject in neither list holds nothing**: `403 subject_not_granted`, on
  every command route, every operations route and every operations MCP tool.
  It never becomes a `Principal`, so no capability-less principal reaches the
  forwarded actor headers or a decision row.
- **An MCP client is in neither role, whatever the lists say.** An identity
  that reached `/mcp` through the MCP Access application is the agent-only
  principal `mcp-client:<sub>` ([ADR 0047](adr/0047-mcp-client-connection.md)),
  and the resolver's adapter answers it `403 actor_not_supported` before
  either list is read — even when the bare `<sub>` is the operator. Listing it
  in `AGENT_GRANTS` is neither needed nor effective.

**Empty means nobody, and that is intended.** With both variables empty — the
shipped default — no authenticated subject can plan, simulate, approve or
commit, and nothing can be requested through `/api/ops/v1`. A deployment gains
an operator by naming one in `OPERATOR_SUBJECTS`, not by authenticating
someone. Until then `COMMANDS_ENABLED=true` opens the paths and every one of
them answers `subject_not_granted`.

#### A configuration this Worker cannot read grants nobody anything

Absent, empty or whitespace is the readable empty list. Anything _present_ but
unreadable makes the whole deployment **misconfigured**, and then every
command and operations request — from the named operator, from a named agent
and from a stranger alike — answers `503 grants_misconfigured`:

- either variable is not a string (a JSON var declared as an array or object
  rather than the string that carries one), is not JSON, or is not a JSON
  array (an object, a bare string, a number);
- an entry is not a non-empty string of at most 256 characters;
- a list carries more than 64 entries;
- the same subject appears in both lists, so its role is undefined. This is a
  refusal rather than a precedence rule: picking one would be a guess.

The refusal is logged as `{"event":"grants_misconfigured","problem":<code>}`
with `problem` one of `operator_subjects_invalid`, `agent_grants_invalid`,
`subject_in_both_lists`. The configured value never reaches the log or the
response: a grant list can carry an identity.

`503` rather than `403` on purpose: a misconfiguration is the deployment's
fault, not the caller's, which is the same distinction
`command_executor_unavailable` already makes. `subject_not_granted` stays a
`403`, because that request was answered correctly.

This direction is the correction of a real defect. The earlier loader graded
every unlisted subject as the human operator and parsed `AGENT_GRANTS`
leniently, so an absent, malformed or mis-shaped list (the A08 grant _object_
in this variable, for instance) silently gave every agent — and everyone else
Access let through — `interpretation.accept`.

### Error codes

The nine machine-useful codes of addendum 10 §9 —
`needs_scope_resolution`, `incomplete_evidence`, `unsupported_semantics`,
`needs_rule_verification`, `stale_context`, `approval_required`,
`idempotency_conflict`, `budget_exceeded`, `evidence_restricted` — plus the
lifecycle codes `invalid_command`, `commands_disabled`, `subject_not_granted`,
`grants_misconfigured`, `plan_not_found`, `plan_expired`, `plan_not_open`,
`approval_not_found`, `approval_expired`, `approval_exhausted`,
`approval_scope_mismatch`, `receipt_not_found`, `target_missing`,
`target_ambiguous`, `commit_failed`.

Statuses: 400 invalid input, 403 refusal (`approval_required`,
`commands_disabled`, `subject_not_granted`, `actor_not_supported`,
`evidence_restricted`, `origin_not_allowed`), 404 not found, 409 conflict
(`stale_context`, `idempotency_conflict`, approval/plan state), 429
`budget_exceeded`, 500 `commit_failed`, 503 this deployment cannot serve the
request at all (`grants_misconfigured`, `command_executor_unavailable`). No
error text carries provider content, an amount, a token or an exception string;
`refs` holds safe identifiers only, and neither authorization code carries a
subject or a configured value. A refusal by the common consumption guard (ADR
0054, CORE 0070) or by identity admission puts its closed code after the subject
or plan id: `stale_context` with `economic_claim_held`, `alias_conflict`,
`identity_epoch_changed`, `economic_commit_prior_not_superseded`,
`economic_event_live_conflict` or `economic_revision_sealed` when a fresh plan
would see the change; `commit_failed` with any other guard code; and
`unsupported_semantics` with `identity_fingerprint_only`,
`identity_origin_unrecorded`, `identity_digest_not_provider`,
`identity_resolver_missing` or `identity_absent` when a card settlement's bank
debit cannot be consumed by a human-adopted writer; and `needs_scope_resolution`
with `economic_claim_conflict_unresolved` when a card settlement withdrawal
would release a key another live holder also holds. A batch the guard refuses is
rolled back whole; the commit answers with the code instead of an error.

## UI

`/confirm/:planId` (`apps/web/src/pages/Confirm.tsx`) shows the plan's targets,
the server-computed diff (counts and identifiers only — no amounts), the
staleness of the plan and the re-simulated plan id when it went stale, and
Approve / Commit buttons. The buttons act only when the API advertises
`commands: true`; without it the screen is read-only and says so. After a commit
the receipt panel distinguishes `受理` (accepted) from `反映済み` (published)
and offers a re-check rather than claiming completion (addendum 11 §5); one
re-check runs at a time, so an earlier answer never replaces a later one. A
committed plan is not simulated again: its own commit moves the revisions it
pinned, so the server would answer it `stale` with another re-simulated plan id,
or refuse it (`stale_context`: a card settlement no longer proposed, a
pending-to-posted review already decided; `target_missing`: an identity
protection already released). The re-read stops when the commit is sent, and one
already in flight is cancelled. A commit the server refuses (a client error
other than a timeout, or `commit_failed`) wrote nothing, and the plan is read
again, so a stale plan shows its re-simulated plan id. A commit without such an
answer (no response, a timeout, a server fault) may have landed: the plan stays
as read, and the same confirmation sent again, with the same operation id,
answers with its receipt. Until the server refuses it the reviewed item's checks
neither warn nor block that resend: the item, read again (a refocused window, a
reconnect), may show the decision the commit wrote, and a resend that did not
land is checked against every pinned revision by the server again. In their
place the commit's alert says that no answer came back, so whether the decision
was saved is unknown, and that 確定する sends the same operation id, which never
saves twice and shows the receipt if it was saved. Once a receipt is on screen
the screen says that the plan it shows was read before the commit, and drops the
warnings that guard approval and commit: the stale plan, the re-simulated plan
id, and a pin that moved or an action no longer offered. Every receipt is
written in the batch that writes its decision, so this holds for any status; an
`accepted` or `published` receipt reads as committed (`確定済み`), and any other
(`failed`) says the decision was saved but the operation is recorded as failed,
and points to the receipt. No writer sets `failed` today: the outbox dispatcher
moves a receipt only to `published`, so the screen's `failed` wording has not
been seen on a real receipt. The commit reads the reviewed item (the settlement
candidate, the ownership review, the purchases) again, so its panel shows it
after the decision, at a revision newer than the plan pinned and without a
warning. A refusal from any step (simulate, approve, commit or the re-check) is
shown by a fixed message for its closed code, and every code in
`COMMAND_ERROR_CODES` has its own (`apps/web/src/command-api.ts`); the server's
text is never shown. Of the codes outside that list only the App's
`command_executor_unavailable` has its own message; any other (such as the App's
`invalid_request` or `internal_error`) falls back to a message chosen by HTTP
status, which asks to retry later only for a server fault, a timeout or a rate
limit and otherwise says a retry gets the same answer. A simulate refusal the
same request would meet again (a 4xx other than 401, 408 or 429, or
`budget_exceeded`) offers no 再試行 button.

A plan that reviews something shown elsewhere adds a panel that reads the
reviewed item back from the server. The panel compares the plan's pins with that
item, and approval waits until every pin matches. The panel is chosen by the
plan's kind or invalidation:

| Plan                                                                             | Panel                                                            |
| -------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `card-settlement.*`                                                              | the settlement candidate                                         |
| `relation.accept` or `relation.reject` with invalidation `review:card-ownership` | the account mapping and ownership claims                         |
| invalidation `review:card-purchase-link`                                         | the pending-to-posted candidate, read from the purchases it pins |

A `card-debit-account.record` plan that applies the owner default also lists
`review:card-ownership` but names no candidate, so it gets no panel; the
commit judges its `ownership:<role>|<account>` pins
([ADR 0139](adr/0139-card-debit-account-settings.md)).

The candidate is taken from whichever purchase lists it among those that
`card-purchase:<event id>` pins at a live revision name; the action is the one
the simulation's `proposal:<id>` target states (see
[card-settlements.md](card-settlements.md#reviewing-a-pending-to-posted-link)).
A missing item, a changed pin, or an action that is unstated or no longer
offered disables Approve and Commit.

One operation id is derived per approval, so a resend of the same confirmation
is the same operation and a lost response never commits twice.

### What waits for a decision

The ホーム page's `判断待ち` panel and `kogane_decisions_pending` list, in one
answer, every queue this lifecycle and the review pages decide
([ADR 0126](adr/0126-pending-decisions-summary.md),
[agent API](agent-api.md#what-waits-for-a-decision)): card months with a
settlement statement that has an undecided candidate, no live acceptance and no
current accepted twin of the same month; the accounts those candidates need an
ownership decision for; account and instrument candidates (`open` and `held`);
purchases with an undecided stage-B pending-to-posted proposal; and plans
`planned` or `approved` whose `expires_at` is after now, which wait for
`approve` or `commit` here. A plan row stays `planned` or `approved` after it
expires (only `status` moves, and nothing reopens it), so the list reads the 24
hours before now through `change_plans_status` and keeps the unexpired ones.
Each line gives a count, the first ids, the oldest creation time and the page
and tool that handle it; it decides nothing. The plans line needs
`interpretation.propose`, as `simulate` does, so a reader without a command
grant sees no plan id. The panel's total says `以上` when a line is cut at its
bound or could not be counted; a kind the deployment does not serve leaves it
exact. Not listed, with a closed reason in the answer's `notCovered`: the
economic-event and card purchase review kinds above (`no_decision_path`: refused
at `plan` until a planner exists), relations an agent proposed with
`kogane_reconcile_propose` (`no_list`) and unresolved account mappings
(`no_proposal`).

## Capability

`commands` is a new field of `ApiCapabilities`
(`packages/observation-shared/src/api-schema.ts`). It is `false` in both shared
constants; the evidence browser overrides it on `/api/meta` from the running
deployment's `COMMANDS_ENABLED` flag, next to A10's `eventsV2`. It is a display
capability, not an authorization decision.

## Flags, deploy order and rollback

`COMMANDS_ENABLED` (wrangler var on the evidence browser) is off unless it is
exactly `"true"`. While off, every command path answers
`403 commands_disabled` and `/api/meta` advertises `commands: false`.

1. Apply `0031_operations.sql`. Additive, and independent of
   0026/0032/0035/0036/0037;
   0029 must already be applied (it owns `decision_revisions` and
   `entity_relations`, which 0031 references).
2. Deploy `services/processor` — the writer: the command routes and
   the outbox dispatcher. The dispatcher is a no-op until rows exist.
3. Deploy `services/app` with `COMMANDS_ENABLED` unset. The
   command paths are closed; nothing else changed for readers.
4. Enable by setting `COMMANDS_ENABLED=true`.

**Rollback: unset the flag.** The command paths close immediately and the
reader is exactly what it was. The previous pipeline build ignores the new
tables. Receipts and outbox rows are additive and are never deleted; a decision
already recorded is never undone by a DELETE — an undo is a new revision
(addendum 07 §7). A plan or approval that is no longer wanted is left as
`stale`/spent, not removed.

## Verified locally (synthetic data only)

- `services/processor/test/change-lifecycle.test.ts` (40 tests):
  plan contents and server-computed impact; SC17/AT69 (approval refused with
  `stale_context` after a concurrent change, plan marked stale, re-simulation
  yields a new digest); a stale plan refused at commit with **no rows written
  anywhere**; same principal + operation id + payload → the same receipt with
  no second mutation; a different payload under the same key →
  `idempotency_conflict`; an expired approval on a committed operation still
  returning the receipt, and a receipt invisible outside its principal's
  namespace; two parallel commits of one approved plan → exactly one succeeds;
  a resent identical commit racing itself → one receipt, one mutation; a
  commit that loses its key to another payload between its reads and its
  batch → `idempotency_conflict` with its plan open, its approval unspent and
  nothing written (an identity assignment losing to a relation writes no
  mapping, an override release no decision), and one that loses it to an
  identical commit → the stored receipt without spending a second approval
  use; an override release that another release already ended →
  `target_missing` at commit and at approve with nothing written and its
  approval unspent, and a new release plan of that subject, or of one no
  override protects, refused the same way; one whose override another
  release ends between its reads and its batch → `stale_context` with
  nothing written and its approval unspent; typed
  relations with their own decision and no derived `same_account` (SC06); an
  agent refused approval and commit; approval digest/expiry/scope binding; an
  approval whose pin moves between its reads and its batch refused
  `stale_context` with its plan marked `stale`, and one whose plan is
  committed there refused `plan_not_open` with the plan left `committed`; the
  outbox publishing once and a duplicate delivery changing nothing; an
  invocation that ends right after an operation's last row completes still
  leaving its receipt `published`; an
  unregistered target leaving the row blocked and the receipt `accepted` until
  an operator clears it; a throwing
  target retried with backoff, never marked processed, with the receipt staying
  `accepted`; the private routes' actor requirements; append-only enforcement
  on all four tables; migration 0031 applied on a seeded 0017–0035 schema with
  no existing row touched; and an unadopted successful run kept out of the
  simulated difference until the publication gate adopts it.
- `services/app/test/command-api.test.ts` (23 tests): 401 without
  a JWT, 403 with the flag off or set to anything but `"true"`, POST-only and
  404 for unknown command paths, the rest of the Worker still GET-only, an
  agent refused approve/commit before forwarding, `503` when the writer binding
  is absent, body and query-string bounds, `no-store` and no credentials in the
  answer, the pipeline's status and bytes relayed under the browser's own
  `application/json` with none of the pipeline's headers, and the capability
  advertised from the flag.
- `packages/application/test/pending-posted-plan.test.ts`: the pending-to-posted
  review on every CORE migration — the candidate and its payload, an accept
  that merges one purchase `authorized → captured` with the captured total
  unchanged, a withdrawal that splits it with its history kept, a rejection
  that pins the holders and moves no event, a stale event revision or a
  proposal decided elsewhere writing nothing, an agent refused approval and
  commit, payloads the proposal does not give refused, a resend replaying
  the receipt, concurrent commit batches of one plan writing the review once,
  and a bare `pending_to_posted` plan stored before the review existed refused
  at commit. `services/processor/test/card-purchase-merge.test.ts` runs an
  accept and a withdrawal through the processor's planners on D1.
- `packages/application/test/command.test.ts`: the closed kind list,
  payloads that reject a caller-supplied impact/approval/revisions, the review
  kinds' exact keys, id shapes, closed reason codes and 1–36 portion lists,
  digest sensitivity to every input, grants, and the error table.
- `packages/application/test/identity-release-target.test.ts`: the release
  planner's protection read and the identity command's ledger condition
  agree on a rule mapping, a person's assignment, its release, a manual
  mapping no decision describes and that one's release; without table
  statistics the read reaches every table of `protected_mapping_subjects` by
  a keyed index search.
- `services/app/test/identity-release-parity.test.ts`: over the real App
  Worker and the Processor's command route, a release whose override has
  ended is refused `target_missing` on the page's path and over MCP at
  approve, at commit (a confirmation prepared while the override stood
  included) and at planning, with no approval, receipt or decision written
  and each plan and approval as it was; one whose override another release
  ends between the commit's reads and its batch answers `stale_context` with
  the plan id on both paths, with the same refs on both.
- `services/app/test/command-precheck-parity.test.ts`: over the real App
  Worker and the Processor's command route, the page's `approve` or
  `commit`, the MCP tool's `prepare` and its `confirm` give the same code and
  refs for inputs with several refusals (an ended release with an expired
  plan, an expired or a spent approval; a moved plan with an expired plan or
  approval; a wrong digest on an expired plan; another plan's or another
  principal's approval) and the same replay for a completed operation; a
  moved plan is marked `stale` by `approve`, by `commit` and by a `confirm`,
  and left as it was by a `prepare`.
- `packages/application/test/plan-renewal.test.ts`: a change planned again
  after its plan expired gets a new open plan that approves and commits, the
  expired row unchanged; one plan per lifetime across a window boundary;
  renewal at the exact expiry and window instants; two renewals from clocks
  either side of a boundary commit once, the other `stale_context`; a
  renewal fresh in `simulate` until a pin moves; a first plan's digest
  unchanged; a row whose id is no derivation of its content stale.
- `packages/application/test/card-review-plan.test.ts`: planning each review
  kind, as a human or an agent, is refused with `unsupported_semantics` and
  writes no row in any command table; a malformed payload is still
  `invalid_command`; a plan row of a review kind inserted directly and
  approved commits nothing, with the plan still `approved` and the approval
  unspent. `services/processor/test/change-lifecycle.test.ts` checks the same
  refusal through the processor route and that every kind has a writer slot.
- `packages/application/test/economic-event-plan.test.ts`: per economic-event
  kind, planning is refused with `unsupported_semantics` for a human, an agent
  and an agent carrying the accepting capability, with no row written; a plan
  row inserted directly is refused at simulate, at approve
  (`unsupported_semantics` for the human, `approval_required` for agents) and,
  with an approval inserted beside it, at commit (also when a writer slot
  would write), every table of the store compared row for row after each
  refused step. `services/processor/test/change-lifecycle.test.ts` checks the
  same through the processor's four routes and each kind's writer slot.
  `packages/domain/test/economic-event-commands.test.ts` checks the payload
  shapes.
- `packages/storage-d1/test/economic-command-kinds-migration.test.ts`: 0071
  on a store migrated through 0070, as the 0051 test below, plus every 0070
  index, trigger and view unchanged in `sqlite_master` and a fresh store
  carrying the same 0070 objects.
- `packages/storage-d1/test/command-vocabulary-migration.test.ts`: 0051 on a
  store migrated through 0050 with history of every earlier kind and status —
  every row preserved, `PRAGMA foreign_key_check` empty after each statement,
  index and trigger SQL byte-identical, table SQL identical apart from the
  widened CHECK, the six kinds accepted and unknown ones refused,
  append-only and forward-only triggers still firing, and an interrupted
  migration rolled back whole.
- `apps/web/test/confirm.browser.test.ts` (9 tests, one an accessibility audit):
  read-only without the capability, no action on a stale plan, accepted vs
  published shown distinctly, and a pending-to-posted review shown against the
  candidate it pins. That review can be approved and committed only while every
  pin, the offered action and the candidate itself are unchanged, and while the
  simulation states an action that matches the plan's kind.
- `packages/application/test/pair-pins.test.ts` and
  `services/app/test/pair-pins-mcp.test.ts` ([pair pins](#pair-pins)): an
  account or instrument pair's plan pins every reference of the pair; a
  decision under another of them between plan and commit, or a reference that
  appears (before the batch or inside it), refuses approval or commit with
  `stale_context` and writes nothing, over the lifecycle and over MCP; the
  pair read reaches relations by primary key only without table statistics; a
  `same_account` plan, and a `listed_as` plan whose evidence does not name the
  subject and one other identifier, pin their own triple only and commit after
  a decision in the reverse orientation, and the account candidate read
  reports the two `same_account` orientations apart; a `listed_as` plan naming
  the pair from another instrument does not pin the pair's forward
  orientation, commits after a decision under it, and leaves the pair's
  candidate status unchanged.
- `services/processor/test/balance-projection.test.ts` "the
  dispatcher routes the balance-projection target to that processor": a
  `balance-projection` row reaches A07's real processor and rebuilds the
  projection, and the same target with no processor handed in is blocked with
  `no_processor` because it has no default.
- `packages/storage-d1/test/decision-outbox-target.test.ts`: the dispatcher
  looks a processor up by the row's own `target` key only, so a synthetic row
  whose target names an `Object.prototype` member (`constructor`,
  `__proto__`, `toString`, `hasOwnProperty`; inserted with the CHECK switched
  off, since the CHECK refuses them) is blocked with `no_processor` like any
  unregistered target, and no processor runs.
- `services/processor/test/projection-input.test.ts` (G2-11 .. G2-13):
  a flag that is off and a build that has not finished both leave the row open
  and the receipt `accepted`; the completion after the read model finished
  converges without a second build and records the snapshot as its evidence; a
  redelivery claims nothing; an unregistered processor blocks the row; a build
  step that throws, or finds the build leased by another writer, is retryable
  and the row is claimed again after its backoff. Each delivery is asserted by
  its `outcomes` first, so a failure names its cause.

Not verified: production data; behaviour under more than two concurrent Workers
(the receipt reservation and the in-batch revision guard are the arbiters, and
the tests exercise two).
