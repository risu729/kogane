# Economic events, allocations, obligations and reconciliation

## Current row readiness (S0)

The internal `queryEconomicRowReadiness` query diagnoses 1–64 explicit
transaction/parse pairs for bank movements or securities executions. It reads
publication, current restrictions, mapping/ownership evidence and same-book live
key/alias holders in one SQL snapshot, returning closed reasons and digested
pins only. It writes nothing. Agents read it through
`kogane_economic-readiness_read` (`/mcp`) or
`POST /api/agent/v1/economic-readiness.read` (`services/app/src/read-tools.ts`,
[agent API](agent-api.md#tools)). Transaction detail also offers an on-demand
explanation for a registry-supported bank movement or securities execution,
through `GET /api/v2/economic-readiness?family=…&observationId=…&parseRunId=…`.
It diagnoses the exact displayed observation and parse, including an old parse;
it never substitutes the current parse. The browser and tools call the same
grant-checked service. A failed diagnostic leaves the observation and original
evidence readable. See the
[browser amendment](adr/0067-economic-row-readiness.md#amendment-2026-11-12-transaction-detail-read-parity).
Provider-ID identity may be admitted; overall readiness remains blocked by the
unresolved principal-to-owner contract. Proposal/writer flags stay false and
history coverage stays unknown. See
[ADR 0067](adr/0067-economic-row-readiness.md) for exact input, restriction
refs, fail-closed behavior and verification limits.

## Existing event model

Architecture addendum A10 (findings AR07 and AR08; addendum 07; root review 09
§2–§4). This change adds the first Layer C vertical slice: a rule that proposes
matches between observations, a decision that adopts one, and an event model
with typed legs, allocations, obligations and settlements that the read side can
explain down to the raw bytes.

Nothing here rewrites Layer A or Layer B. No observation is updated or deleted,
no parser version changes, and the existing visible result set is unchanged
while `RECONCILIATION_ENABLED` is off.

## Product delivery scope

The implemented Vpass and MyJCB pending/posted slices below are the starting
point for phases 6–7, not completion of reconciliation or event generation. The
[next product milestone](roadmap.md#layers-67--reconciliation-and-economic-event-generation)
builds on them with card statements and bank debits, review/correction and an
explanation from purchase through settlement to source evidence. Event, leg,
allocation and settlement tables still need continuous population from the
supported transaction families. Matching two observations alone does not
produce the complete economic event or its balance effect.

## What is automatic and what is proposal-only

| Step                                                          | Who does it                                                                                                                     |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Producing stage A candidates from published observations      | The rule job, whenever `RECONCILIATION_ENABLED` is on                                                                           |
| Accepting a candidate                                         | A decision in the decision log, through a guarded command                                                                       |
| Accepting a candidate the provider itself linked              | The rule, **still** as a recorded `accept` decision                                                                             |
| Recognising an adopted card usage row as a purchase           | The rule job, **still** as a recorded `rule` decision                                                                           |
| Pairing a recognised pending event with posted events         | The purchase lane's candidate pass: proposals only                                                                              |
| Merging a pending and a posted event into one purchase        | A reviewed `relation.accept` (change lifecycle)                                                                                 |
| Merging a pair the provider itself linked                     | The purchase lane, **still** as recorded `rule` decisions                                                                       |
| Merging a retired pending event into its one posted twin      | The purchase lane's rule `card-purchase-pending-link-v1`, as recorded `rule` decisions                                          |
| Anything from amount + date closeness, a heuristic, or AI     | Proposal only. Never accepted without a decision (INV07)                                                                        |
| Pairing two bank rows that name each other (own transfer)     | The rule `own-transfer-auto-v1`, as recorded `rule` decisions ([below](#automatic-own-transfers))                               |
| Recording a listed SBI Securities execution as a trade        | The rule `securities-trade-auto-v1`, as recorded `rule` decisions ([below](#automatic-securities-trades))                       |
| Any other own transfer                                        | Not proposed or adopted today ([below](#own-transfer-proposals-migration-0072))                                                 |
| Allocating several bank debits to one card statement          | A pure planner ([ADR 0074](adr/0074-card-statement-allocation-planner.md)); one review reads it                                 |
| Accepting a card statement settlement an owner setting covers | The rule `card-settlement-auto-v1`, as recorded `rule` decisions ([card settlements](card-settlements.md#automatic-acceptance)) |

[Card purchase recognition](#card-purchase-recognition) runs only while
`PURCHASE_RECOGNITION_ENABLED` is on, and only for single-payment rows with an
exact amount and a stable card identity.

A confidence number is not produced anywhere. A candidate carries rationale
codes and rejection conditions, which is what a reviewer needs; a score is at
most an ordering aid and never evidence or authority (addendum 07 §3).

## Scheduled card payments are observations, not obligations

The MyJCB ショッピングスキップ払い page lists payments the provider says are
still due on a later date
([ADR 0005 amendment (e)](adr/0005-myjcb-statement-state-from-page.md#amendment-2026-09-27-e-the-skip-payment-schedule-page-is-read-as-scheduled-payments)).
`myjcb-skip-payment-schedule` stores each row as a `scheduled_payment`
observation in `scheduled_payment_observations` (Layer B): usage date,
payment date, exact decimal amount, merchant text and the page's as-of date.
No event kind, obligation revision, allocation or settlement is written from
it, and no rule proposes one:

- the rows are not purchases (the purchases are the usage rows of the
  statement months) and are never recognised, so no recognition key is held
  twice (INV06);
- they are not confirmed statement rows or statement totals, and settlement
  matching does not read them;
- turning a row into an `obligation_revisions` schedule would be adopted
  state, which needs a decision (INV07) and a confirmed meaning of the
  amount (one deferred payment or the rest of it), which is not confirmed
  (ADR 0004).

The one read path is the
[reported state on a date](reported-state.md#scheduled-payments), which lists
the rows of the newest published page before the date beside the card
statements, with their due dates, never added, matched or counted as a liability
([ADR 0019, scheduled payments amendment](adr/0019-dated-reported-state.md#scheduled-payments-amendment--2026-11-21)).
Upcoming obligations as adopted state remain a limit, not a design.

## Non-card families: unsupported today

No code writes an economic event for any transaction family other than card
purchases and card settlement. The only event writers are the
[purchase recognition lane](#card-purchase-recognition) (Vpass, MyJCB) and the
card settlement review acceptance ([card settlements](card-settlements.md), bank
debits from the SMBC and SBI Shinsei adapters). Bank movements, stored-value
movements, FX, remittances, securities and crypto trades, reward exchanges and
stored-value funding and seller reports are observed and shown. No event, leg,
allocation or settlement is written from them.

`packages/domain/src/event-families.ts`
([ADR 0053](adr/0053-transaction-family-registry.md)) states this as closed
codes. `TRANSACTION_FAMILY_REGISTRY` has one entry per parser whose rows are
transactions or positions. Each entry states the families its rows belong to,
the observation kinds, what the row's external id is and under which `_kogane`
key the parser records its origin (and how stage A reads it: `provider`,
`fingerprint` or `unknown`), the status vocabulary, the provider-stated link
fields (`execution_sub_number`, `value_date`, `settlement_amount`,
`commission_stated`, `exchange_rate_stated`, or `none`), and per family whether
a writer exists, with closed reasons when none does.
`transactionFamilyEntry(sourceId, parserName)`,
`transactionFamilyEntries(family)` and `familyUnsupportedReasons(family)` are
the lookups. The registry is a statement about the code, not adoption: nothing
reads it to write an event, and `supported` means a writer exists for those
rows, not that an event was written.
`packages/parsers/test/event-families.test.ts` proves every entry against the
parser registry and the synthetic fixtures;
`packages/domain/test/event-families.test.ts` checks the codes and that each
family maps onto the display kinds `classifyActivity` knows.

In the table, "Writer" is the family-level status (`FAMILY_SUPPORT`); "(writer)"
marks the parsers whose rows a writer reads. For a supported family the reasons
column lists why the sources its writer does not read have no event. SBI
Shinsei's writer admits a row only when that row records its origin (parser
0.1.3); rows stored by 0.1.2 runs are refused per row
(`identity_origin_unrecorded`).

| Family                       | Writer      | Parsers whose rows belong to it                                                                                                                                                                                                                  | Why no event is written (`familyUnsupportedReasons`)                                                                                                                               |
| ---------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bank-movement`              | unsupported | `mizuho-ordinary-history`, `moneyforward-monthly-transactions`, `prestia-bank-activity`, `prestia-bank-statement`, `sbi-shinsei-savings-activity`, `sbi-shinsei-top-balances-and-activity`, `smbc-direct-transactions`, `sony-bank-history-csv`, `sony-bank-history-json`, `st-george-transactions`, `sumishin-sbi-bank-activity` | `no_event_writer`, `identity_fingerprint_only`, `counterpart_not_stated`, `semantics_unobserved`, `writer_guard_pending`                                                           |
| `stored-value-movement`      | unsupported | `mobile-suica-sf-history`, `paypay-csv`, `v-point-pay-notification-event`                                                                                                                                                                        | `no_event_writer`, `identity_fingerprint_only`, `identity_evidence_digest`, `identity_origin_unrecorded`, `semantics_unobserved`, `writer_guard_pending`                           |
| `fx-exchange`                | unsupported | `global-pass-activity`, `paypay-csv`, `prestia-bank-activity`, `prestia-bank-statement`, `sbi-shinsei-savings-activity`, `sbi-shinsei-top-balances-and-activity`, `sony-bank-history-csv`, `sony-bank-history-json`, `sony-bank-wallet-history`, `vpass-statement-page`                             | `no_event_writer`, `identity_fingerprint_only`, `identity_origin_unrecorded`, `counterpart_not_stated`, `semantics_unobserved`, `writer_guard_pending`                             |
| `overseas-remittance`        | unsupported | none                                                                                                                                                                                                                                             | `no_event_writer`, `semantics_unobserved`, `writer_guard_pending`                                                                                                                  |
| `securities-order`           | unsupported | none                                                                                                                                                                                                                                             | `no_event_writer`, `not_collected`                                                                                                                                                 |
| `securities-execution`       | supported   | `sbi-domestic-cash-positions`, `sbi-domestic-trade-records` (writer), `sbi-foreign-cash-positions`, `sbi-foreign-trade-records` (writer)                                                                                                                                                            | `no_event_writer`, `snapshot_only`                                                                                                                                                 |
| `securities-settlement-cash` | unsupported | `sbi-foreign-cash-history`, `sbi-yen-detail-history`                                                                                                                                                                                             | `no_event_writer`, `identity_fingerprint_only`, `identity_origin_unrecorded`, `counterpart_not_stated`, `writer_guard_pending`                                                     |
| `crypto-execution`           | unsupported | `sbi-vc-executions`, `sbi-vc-position-summary`                                                                                                                                                                                                   | `no_event_writer`, `identity_origin_unrecorded`, `cash_amount_not_stated`, `snapshot_only`, `writer_guard_pending`                                                                 |
| `crypto-fiat-remittance`     | unsupported | `sbi-vc-cashflows`                                                                                                                                                                                                                               | `no_event_writer`, `identity_origin_unrecorded`, `counterpart_not_stated`, `writer_guard_pending`                                                                                  |
| `reward-exchange`            | unsupported | `d-point-history`, `jal-mileage-bank-miles-activity`, `smart-ex-points-history`, `v-point-history-page`, `wester-points-history`                                                                                                                                                                                                                           | `no_event_writer`, `identity_absent`, `not_collected`, `semantics_unobserved`                                                                                                      |
| `prepaid-funding`            | unsupported | `mobile-suica-sf-history`, `paypay-csv`, `v-point-pay-notification-event`                                                                                                                                                                        | `no_event_writer`, `identity_fingerprint_only`, `identity_evidence_digest`, `identity_origin_unrecorded`, `counterpart_not_stated`, `semantics_unobserved`, `writer_guard_pending` |
| `prepaid-notification`       | unsupported | `v-point-pay-notification-event`                                                                                                                                                                                                                 | `no_event_writer`, `identity_evidence_digest`, `semantics_unobserved`                                                                                                              |
| `marketplace-sale` | unsupported | `mercari-sales-history` | `no_event_writer`, `identity_fingerprint_only`, `writer_guard_pending` |
| `merchant-purchase` | unsupported | `smart-ex-usage-history` | `no_event_writer`, `identity_fingerprint_only`, `counterpart_not_stated`, `writer_guard_pending` |
| `card-purchase`              | supported   | `epos-monthly-usage`, `global-pass-activity`, `mufg-card-confirmed-usage`, `mufg-card-unconfirmed-usage`, `myjcb-credit-ledger` (writer), `myjcb-debit-ledger`, `sony-bank-wallet-history`, `vpass-statement-page` (writer) | `no_event_writer`, `identity_fingerprint_only`, `counterpart_not_stated`, `semantics_unobserved`                                                                                   |
| `card-settlement`            | supported   | `epos-payment-history`, `sbi-shinsei-savings-activity` (writer), `sbi-shinsei-top-balances-and-activity` (writer), `smbc-direct-transactions` (writer) | `no_event_writer`, `identity_fingerprint_only`, `counterpart_not_stated` |

The reasons, all closed:

- `no_event_writer` — no code writes events of this family from these rows.
- `identity_fingerprint_only` — the row id is a fingerprint of the row's content
  and position; a re-observed row whose page moved can carry another id.
- `identity_evidence_digest` — the row id is the SHA-256 of the stored
  notification message (V Point Pay), not an id the provider issued: a direct
  delivery's id is the outer message hash and a forwarded copy's is not, so two
  deliveries of one notice can carry two ids. The parser records it as
  `normalized-event-id`, which stage A currently reads as provider-issued; that
  is a limit until a parser release records the origin as a digest. It has no
  effect today: V Point Pay is in no reconciliation slice (only Vpass and MyJCB
  are).
- `identity_origin_unrecorded` — the parser records no `_kogane.identityOrigin`
  (none at all, or an origin under another key), so stage A reads the origin as
  unknown whatever the id is
  ([which sources supply a provider link id](#which-sources-supply-a-provider-link-id)).
- `identity_absent` — the row has no external id (d POINT, EX point and V Point
  history).
- `direction_code_unmapped` — the trade direction is a provider code or raw text
  nobody has mapped (SBI Securities `tradeRecordTypeCode`, domestic
  `tradeType`); it is never guessed
  ([ADR 0004](adr/0004-payment-type-shapes-from-evidence.md)).
- `cash_amount_not_stated` — an SBI VC execution states quantity and price but
  no cash amount; quantity × price is never used in its place.
- `counterpart_not_stated` — no provider id links the row to the other side: the
  other own account, the other currency, the funding card, the bank side of an
  SBI VC Trade fiat remittance, or (MoneyForward) the directly collected row it
  mirrors.
- `not_collected` — no collector captures securities orders, or the request and
  destination credit of a point exchange.
- `semantics_unobserved` — what the rows mean for the family has not been
  observed or confirmed: which SBI Shinsei, Sony Bank, GLOBAL PASS, Vpass or
  PayPay rows are exchanges, which PayPay rows move the PayPay balance, which
  MoneyForward rows are deposit movements, whether a GLOBAL PASS pending row
  keeps its id when confirmed, what a V Point Pay notification settles, what V
  Point's point division and type codes mean, and which rows anywhere are
  overseas remittances.
- `snapshot_only` — position rows are holdings at a point in time, never a
  movement; they belong to the execution families only as evidence to check
  against.
- `writer_guard_pending` — a writer needs the writer/guard contract shared with
  the reconstruction (#550) and cost-basis (#556) work, which is under design
  review; a separate ADR will decide it.

Limits, as the code stands:

- MoneyForward rows are filed under `bank-movement`, but a linked MoneyForward
  account can be a bank or a card and the parser records no account type, so
  which of its rows are deposit movements is unknown (`semantics_unobserved`);
  they also mirror rows other sources collect directly (#545).
- `bank-movement` is deposit accounts only and is the family own-transfer
  pairing would read; stored-value balances (Mobile Suica SF, PayPay, the V
  Point Pay prepaid balance) are `stored-value-movement`, where a fare or a
  payment is spending from the balance and a charge is funding it (and also
  `prepaid-funding`). A parser's families are the families of its rows as a
  set; which row is which (a Suica charge versus a fare, a PayPay balance
  payment versus a card payment) is not classified per row.
- Broker and exchange cash transfers (the SBI Securities yen detail rows the
  parser types `transfer` from their detail text, SBI VC Trade fiat
  remittances) are in their own families, not `bank-movement`; whether
  own-transfer pairing reads them is for the writer/guard contract.
- Card statement totals are balance rows (`credit_statement_payment_amount`),
  so they are outside the registry: `myjcb-credit-statement-total` has no entry,
  and the `vpass-statement-page` entry describes its usage rows only. The
  card-settlement entries are the bank-debit side.
- The 0032 schema can already hold transfers (`transfer` with states requested →
  credited/returned), fees, settlement-date and trade-date legs, missing or
  unresolved legs with reasons, and fill/transfer allocations, but the
  event-kind list has `trade` (migration 0180,
  [ADR 0157](adr/0157-trade-events.md)) but no exchange, income or redemption
  kind, the
  one-live-holder sidecar of 0047 is card-only, and the `allocations` live
  unique index is per (source, target, role), so one bank row can be allocated
  to two targets: card settlement readiness (`allocation_available`, 0044)
  refuses a debit that any current allocation already cites, but nothing refuses
  the reverse order, and only the domain `checkSourceAllocations` checks a
  source across targets. These are why the families above wait on
  `writer_guard_pending`.

## Tables (migration `0032_economic_events.sql`)

Additive only. Every table has the `*_no_delete` / `*_no_replace` triggers of
0018 and 0029, and no column that carries a fact is ever updated. Exactly two
one-shot pointers may be written after insert, each guarded by a trigger:

- `superseded_by` on `economic_event_revisions`, `obligation_revisions`,
  `allocations` and `settlement_relations`;
- `(status, decision_revision_id)` on `reconciliation_proposals`, which records
  which decision resolved a candidate.

| Table                      | Role                                                                                                                                                                                                                                            |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reconciliation_proposals` | One candidate: `kind`, `stage` (A/B/C), typed `target_refs_json` (`SourceFactRef`s), `method` (`rule`/`manual`/`ai`), `policy_release`, `rationale_codes_json`, `rejection_conditions_json`, `evidence_refs_json`, `status`, `proposal_digest`. |
| `economic_event_revisions` | One adopted event revision: `kind`, `state` (checked against its own kind family), `unknown_reason`, `effective_time_json` (a `TemporalValue`), `basis`, `evidence_support_json`, `decision_revision_id`, `superseded_by`.                      |
| `economic_legs`            | The legs of one event revision: `subject_ref`, `unit_ref`, decimal-v1 `value_status`/`coefficient`/`scale`, `role` (`increase`/`decrease`/`fee`/`unresolved`), `basis`.                                                                         |
| `allocations`              | How much of one source component is attributed to one effect: `source_component_ref`, `target_effect_ref`, `role`, `unit_ref`, `coefficient`, `scale`.                                                                                          |
| `obligation_revisions`     | Principal, `fee_components_json`, `schedule_json`, `state` with `state_evidence_refs_json`, creditor and debtor.                                                                                                                                |
| `settlement_relations`     | N-to-M settlement: allocated amount, `occurred_json`, and the `unresolved_*` difference kept beside it.                                                                                                                                         |

Views `current_economic_events`, `current_obligations`, `current_allocations`
and `current_settlement_relations` are the live revisions (`superseded_by IS
NULL`). A superseded revision is retained, so a report that cited
`event:<id>@<revision>` keeps resolving to the same numbers.

`allocations` has a partial unique index on
`(source_component_ref, target_effect_ref, role) WHERE superseded_by IS NULL`.
Citing an observation twice as supporting evidence stays possible; allocating
its amount twice into the same live set does not (INV06).

### Card purchase recognition (migration `0047_card_purchase_recognition.sql`)

The writer is the `purchase_recognition` lane
([below](#card-purchase-recognition)), on in production since 2026-09-24.
A recognised card purchase is an ordinary `purchase` or `refund` event
revision on the `purchase-recognition` basis with a `rule` decision; 0047 adds
the sidecar that says which policy wrote each revision and from which provider
rows. The contract is `packages/domain/src/card-purchase.ts`, and the guarded
batch that writes one revision is
`packages/storage-d1/src/atomic/card-purchase-recognition.ts`.

| Object                               | Role                                                                                                                                                                                                                                                                        |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `card_purchase_recognitions`         | One row per event revision: `policy_release`, `action` (`recognize`/`revise`/`reanchor`/`retire`/`merge`/`split`), `content_digest`, `account_id`, `source_id`, `statement_period`, and `facts_json` restricted to codes, amounts and dates (no merchant or provider text). |
| `card_purchase_recognition_keys`     | The revision's recognition keys, `json_array(source_id, producer_id, external_id_namespace, source_account, external_id)`, with `role` (`posted`/`pending`) and the pinned `observation_id`/`parse_run_id`.                                                                 |
| `current_card_purchase_recognitions` | Sidecar rows of live revisions, with their `kind`, `state` and `unknown_reason`.                                                                                                                                                                                            |
| `current_card_purchase_keys`         | Keys of live revisions.                                                                                                                                                                                                                                                     |
| `card_purchase_scan_cursor`          | Operational singleton `(1, last_observation_id)`; outside the source-revision ledger.                                                                                                                                                                                       |

A reviewed or provider-linked [pending-to-posted link](#pending-to-posted-links)
writes the `merge` and `split` actions through the same guards; 0047 needed no
change for them.

Both sidecar tables are append-only. Their insert guards require the event's
only live revision, a `purchase`/`refund` on the `purchase-recognition` basis
(so a batch writes revision → legs → supersede → sidecar → keys); a `retire`
row is exactly the `unknown` state with no leg, and every other row has exactly
one exact, positive `purchase-recognition` leg on `account:<account_id>`, equal
to the magnitude of the displayed row's amount, and no cash-movement leg. Legs
are sealed once the sidecar exists; that trigger on `economic_legs` fires only
for a revision with a sidecar, so card settlements and every other existing
writer are unaffected. `facts_json` is checked value by value (closed code
sets, a calendar date, an exact decimal), not only by key. A key must be the
cited row's own key and match its parse run and provider status, and **at most
one live revision may hold a key**: the one-live-holder trigger is the
no-double-count invariant. A superseded revision holds nothing, so a
supersession releases its keys to the revision that replaced it.

What the contract reads from the parsers: the payment type where production
rows carry it ([single payment, per source](#single-payment-per-source));
MyJCB's usage and payment texts (`1,200円`, `-500円`) are
read with the MyJCB ledger parser's own amount grammar and must agree; the
statement period is stored as `YYYY-MM`, the key `card_statement_facts.period`
uses, from Vpass `statementMonth` and from MyJCB's `YYYY年M月お支払い分` label,
or, for the collector's relative `detailMonth-N` fallback, from the label and
the capture time of the ledger artifact that carries it
(`cardStatementPeriod`, rule `relative-statement-period-v1`,
[docs/observations.md](observations.md#relative-period-labels-are-resolved-from-the-capture-time)):
`detailMonth-0` is the payment month of the cycle the capture day's usage is
billed to, `detailMonth-1` the month before it, both payment months as the
statement parser derives them from the payment date. Any other label
(`detailMonth-2` and beyond, which the evidence does not place) is stored as
`NULL`, never guessed, and the stored label is never rewritten. The period is
not content: a sidecar period derived differently from the same row (a
recognition stored with `NULL` before the rule existed) is recorded as a
`revise` of its own, and the earlier revision keeps its period
(`nextCardPurchaseAction`). The reconciliation job's MyJCB installment guard,
`comparableCardPayment`, reads the same texts through the same rule
(`myjcbAgreedAmount`): a confirmed row takes part in pending-to-posted
matching only when its usage and payment agree and are positive, so an
installment slice is never compared with a purchase. The job also admits a
confirmed row only under a payment month read or resolved the same way, so a
row recognition stores as `NULL` never pairs rows there either.

### Common consumption guard (migration 0070)

[ADR 0054](adr/0054-economic-consumption-guard.md). 0070 is additive (nothing
rewritten, no backfill), and every new trigger on an existing table fires only
once a seal or an `economic_claims` row exists. Two writers write the guard's
rows (G1b,
[ADR 0054 amendment](adr/0054-economic-consumption-guard.md#amendment-g1b-as-implemented-2026-10-08)):

- the [card purchase lane](#card-purchase-recognition) ends every batch
  (recognize, revise, reanchor, retire, merge, split, rule or reviewed) with a
  revision seal per member revision and one commit row. Its keys are its claims
  in book `card-usage`, read through `economic_revision_claims`; it writes no
  `economic_claims` row and releases nothing (a revision restates its prior's
  keys, a merge holds both events' keys, a split divides them between its two
  members, all checked by statement 1; a draft that dropped a key would be
  refused with `economic_commit_released_mismatch`). Its entry is its decision,
  whose digest names the writer release (`CARD_PURCHASE_WRITER_RELEASE`), so a
  batch of this release never reuses a pre-guard decision id. Its seals pin no
  identity revision, only the identity epoch the tick read;
- the [card settlement commands](#statement-settlement-review): an acceptance
  writes an `economic_claims` row for its bank debit (book `cash-movement`,
  the `bank_key` 5-tuple, the alias class below), its accepted decision, a
  seal and a commit row; a withdrawal seals its `unknown` revision and logs a
  commit row releasing that claim, and still writes
  `card_settlement_allocation_withdrawals`. Both are entered on the receipt
  for the operation's payload and plan. The plan pins the event head
  (`economic-event:<id>`: 0 for an acceptance, the accepted revision for a
  withdrawal).

A human-adopted writer (today the settlement acceptance) consumes a row only
through `humanAdoptedRowIdentity` (`packages/domain/src/row-identity.ts`):
`admitIdentity` decides from the registry and the row's recorded origin, and an
admitted row's alias class is
`[source, components, resolved account id, rule version]` from the registry's
provider identity function (`PROVIDER_IDENTITY_FUNCTIONS`): SMBC's provider id
(`smbc-meisai-id-v1`) and SBI Shinsei's `txnReferenceNo`
(`sbi-shinsei-txn-reference-no-v1`), each unique within one resolved account.
The admission reads the origin off each stored row. SBI Shinsei's parser
records it from release 0.1.3 (2026-10-09,
[ADR 0018](adr/0018-sbi-shinsei-bank-debit-adapter.md#2026-10-09-release-013-records-the-provider-id-origin));
a row a 0.1.2 run stored records none and is refused
(`identity_origin_unrecorded`), and stays refused; once the repair lane has
re-parsed a capture under 0.1.3, its 0.1.3 rows are admissible instead.

| Object                          | Role                                                                                                                                                                                                                                                                             |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `economic_claims`               | One (book, key) a revision consumes: `book` (`card-usage`, `cash-movement`, `security-quantity`, the last only on a `trade`, CORE 0185), the 5-tuple `consumption_key` re-derived from the pinned `observation_id`/`parse_run_id`, the nullable `alias_class`, `identity_epoch`. |
| `economic_revision_seals`       | A revision's children are complete: leg, claim, time and effect counts (checked against the stored rows), writer release, content digest, identity pins, identity epoch, and the `(core_epoch, commit_seq)` that finalizes it.                                                   |
| `economic_commit_log`           | The finalization row, last in an economic batch: dense `commit_seq` per `core_epoch`, `known_at` never decreasing, the decision, operation, principal, payload digest, kind, `members_json`, `claims_json`, `released_json`.                                                     |
| `economic_event_times`          | Role-typed times of a revision (`trade`, `settlement`, `posting`, `usage`, `value`); no fallback between roles.                                                                                                                                                                  |
| `economic_leg_effects`          | Whether a leg is a `movement`, a `breakdown` of another leg (same unit) or a `correspondence`. A leg without a row keeps the legacy reading.                                                                                                                                     |
| `economic_identity_epochs`      | Append-only declared identity epochs, seeded with `identity-epoch-1`; a declared identity rewrite appends the next.                                                                                                                                                              |
| `economic_revision_claims`      | View: every claim of every revision, from `economic_claims`, the card purchase keys (as `card-usage`) and accepted settlements' `bank_key` (as `cash-movement`). Legacy holders have no alias class.                                                                             |
| `live_consumption_claims`       | View: those whose revision is live (`superseded_by IS NULL`).                                                                                                                                                                                                                    |
| `consumption_claim_conflicts`   | View: a (book, key) or (book, alias class) with more than one live holder.                                                                                                                                                                                                       |
| `economic_event_live_conflicts` | View: an event with more than one live revision.                                                                                                                                                                                                                                 |
| `unlogged_economic_revisions`   | View: revisions no commit row finalizes (everything before the log started); `after_log_start` compares writer clocks and is diagnostic only.                                                                                                                                    |

What the triggers enforce, once a writer uses them: one live holder per
(book, key) across `economic_claims`, the card purchase keys and accepted
settlements, in either order (`economic_claim_held`); one live holder per
(book, alias class) among claims that record one (`alias_conflict`); no child
row, purchase sidecar or key, or accepted settlement decision for a sealed
revision (`economic_revision_sealed`); and at the commit row, after every
mutation of the batch: the sequence, every member live and sealed for this
commit under the current identity epoch, every superseded prior pointing at
its member (a supersede that matched 0 rows raises) and every revision that
points at a member declared by it, no second live revision,
claims equal to the declared set, released claims exactly the dropped ones and
none still held elsewhere, and the decisions under one operation and
principal. Any of these raises, and D1 rolls the whole batch back. The closed
codes are `ECONOMIC_GUARD_CODES` in `packages/domain/src/economic-contract.ts`.

A refused batch is rolled back whole; the change lifecycle's commit answers
with the code as the second ref (`stale_context` for `economic_claim_held`,
`alias_conflict`, `identity_epoch_changed`,
`economic_commit_prior_not_superseded`, `economic_event_live_conflict` and
`economic_revision_sealed`, `commit_failed` for the others), and the purchase
lane counts it as `failed`.

The change lifecycle names four economic-event command kinds
(`economic-event.adopt`, `correct`, `withdraw`, `move`; migration 0071,
[ADR 0054's G2 amendment](adr/0054-economic-consumption-guard.md#amendment-g2-as-implemented-2026-10-09)).
They are vocabulary only: no planner or writer exists, every command of them is
refused with `unsupported_semantics` for every principal, and no writer above
uses them
([change lifecycle](change-lifecycle.md#economic-event-kinds-migration-0071)).
The reserved `economic-event.resolve-identity` stays refused by 0070; whether it
joins the vocabulary is an open owner question.

Limits:

- Settlements accepted before G1b carry no alias class, so the same bank debit
  collected under two producers or namespaces is two keys for them (0052
  partitions by producer, 0044 compares the whole key); a settlement accepted
  since G1b records its class. The class carries the resolved account, so the
  two collection paths conflict only when their source accounts resolve to one
  account (an identity assignment), not while they are two accounts. Whether
  production holds such a debit is not verified.
- Pre-guard revisions stay unlogged (`unlogged_economic_revisions`): a guard-era
  revision that supersedes one is logged, its prior is not, and nothing is
  backdated. A pre-guard decision id replayed after its revision was
  superseded is refused (`economic_seal_invalid`), never written.
- 0070 refuses a new seal under a stale identity epoch, but does not refuse
  superseding a holder sealed under an older epoch: routing such holders to
  needs-review is the planners' job (G3); the knowledge selector reports them as
  `identity_changed`, holder kept
  ([ADR 0058](adr/0058-knowledge-selector-and-reconstruction-adapter.md)).
- Settlement leg subjects stay bare account ids (read through 0044's
  tolerance). The v2 settlement writer records the admitted SBI Shinsei
  top-activity parser's posting date on future acceptances; older seals and
  other adapters have no inferred time. Neither writer writes leg effects
  ([ADR 0058 amendment](adr/0058-knowledge-selector-and-reconstruction-adapter.md#amendment-2026-11-12-sbi-shinsei-settlement-posting-dates)).
- Trigger behaviour and cost on remote D1 are not verified.

Verified locally (synthetic data only):
`packages/storage-d1/test/economic-commit-guard.test.ts` (the triggers and
builders, ADR 0054),
`packages/storage-d1/test/economic-card-purchase-lane.test.ts` (every lane batch
sealed and logged with its keys as claims and nothing released, a replay writing
nothing, a dropped key refused, guard-era decision ids apart from pre-guard ones
and the pre-guard revision left unlogged, a pre-guard id replayed after
supersession refused, merge and split commits listing every member, a failure at
any statement of a split writing nothing, sealed merged revisions taking no
sidecar or leg, a stale epoch refused, the `economic-event:` head),
`packages/domain/test/row-identity.test.ts` (the provider identity functions and
every refusal), `packages/read-model/test/card-settlement-readiness.test.ts`
(`claim_available`), `services/processor/test/economic-card-settlement.test.ts`
(what an acceptance and a withdrawal write, a resend, W1 in both orders with a
synthetic own-transfer-shaped writer, T1 across two producers, W2, W3, W4, W6,
W7, W8 and W9 with every table compared) and the last test of
`services/processor/test/card-purchase.test.ts` (the lane's seals under the
epoch its tick read).

### Own-transfer proposals (migration 0072)

[ADR 0057](adr/0057-own-transfer-proposals.md), stage G3-a of ADR 0054.
`proposeOwnTransfers` (`packages/domain/src/own-transfer-proposals.ts`) pairs
a debit and a credit of two of the person's own deposit accounts
(`bank-movement` rows) into a proposal, under an explicit, versioned policy
(date window, `same-currency`, and `exact` or a per-currency `fee-within`
difference, and whether the two rows must name each other). The module has no
default policy: without one it refuses (`policy_missing`,
`policy_unsupported`). The one policy in use is the rule's
([below](#automatic-own-transfers)). Ownership is
an input; an unresolved account is refused. Rows pass the identity rules of
ADR 0054 through `humanAdoptedRowIdentity` (an SMBC row with a recorded
`provider-id` origin is admitted; an SBI Shinsei row is refused
`identity_origin_unrecorded` until a parser release records its origin), rows
that may be one fact are `duplicate_unresolved`, and a row a live claim
already holds is `alias_conflict` or `economic_claim_held`. Cross-currency and
same-account pairs are refused; a row in more than one candidate makes each of
them `needs_review`, never chosen. Amounts are compared as exact decimals and
never stored or logged; a proposal names its rows and pins the policy
version, engine release and identity epoch, and its run manifest the policy
digest and the alias rule, registry, ownership, arithmetic and contract
versions.

| Object                              | Role                                                                                                                                                                                                                                                                      |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `own_transfer_proposals`            | One proposal: `status` (`proposed`, `needs_review`), closed `codes_json`, per side the observation, parse run, 5-tuple key, alias class and account, `policy_version`, `engine_release`, `identity_epoch`, `manifest_json`. Append-only; the current identity epoch only. |
| `own_transfer_proposal_retirements` | A proposal no longer in force, once: `engine_superseded`, `evidence_changed` or `identity_epoch_changed`. Append-only.                                                                                                                                                    |

The rule writes `own_transfer_proposals`, one row per transfer it adopts;
nothing writes a retirement. The four economic-event planners
(`packages/application/src/operations/own-transfer-plan.ts`) read them and the
guard's tables and refuse with closed codes (a proposal not in force, a stale
identity epoch, an alias conflict or held key, a released key another holder
keeps, a re-adoption of a withdrawn event, a move that restates other claims).
Only `economic-event.withdraw` is registered in `ECONOMIC_EVENT_PLANNERS` and
has a writer ([ADR 0154](adr/0154-own-transfer-auto-rule.md#taking-one-back));
the other three are refused `unsupported_semantics`.

Limits: other policies, families beyond `bank-movement`, and cost carried by a
transfer into lots are open (ADR 0057); the planners do not re-read the
account mapping (only the alias class they recompute) or whether a cited row
is still published.

### Automatic own transfers

Rule `own-transfer-auto-v1` ([ADR 0154](adr/0154-own-transfer-auto-rule.md),
`services/processor/src/own-transfer-auto.ts`) adopts a transfer between two of
the owner's SBI Shinsei accounts in the `own_transfer_auto` lane, right after
`card_settlement_auto` under `RECONCILIATION_ENABLED`. It needs both rows to
name each other's account number and to carry consecutive references, one owner
on both accounts, and one date, currency and amount
([what the bank's rows say](sources/sbi-shinsei-bank.md#transfers-between-own-accounts-observed-2026-12-24)).

- **Between SMBC and SBI Shinsei** the rows name the holder on the other side,
  not the account. The rule adopts a pair that is the only debit and the only
  credit of its day, amount, holder and route, once every account was captured
  on a later day, and only for a holder seen in both directions
  ([amendment](adr/0154-own-transfer-auto-rule.md#amendment-2026-12-24-transfers-between-smbc-and-sbi-shinsei)).
- **What it writes**: one `transfer` event with a decrease on one account and
  an increase on the other, as a `rule` decision with no operation. The
  [reconstructed state](reconstructed-state.md) applies each side.
- **What it leaves alone**, counted in the lane's tick by reason:
  `counterpart_missing`, `counterpart_not_stated`, `duplicate_unresolved`,
  `economic_claim_held`, `ownership_unresolved`, `owner_not_self`,
  `same_account`, `currency_differs`, `date_outside_window`,
  `amount_outside_policy`, `candidate_not_unique`, `day_not_complete`,
  `holder_not_established`, `other`.
- **What a run reads**: `own_transfer_auto_cursor` (one row) holds the last
  identity seal, ownership relation and account mapping read, and what that
  release looked for (another value: every row is read once). With nothing new
  it reads only the marks; at most ten adoptions a run.
- **Taking one back**: plan, approve and commit `economic-event.withdraw` with
  the event id, revision 1, its decision id and a reason (`kogane_command_*`),
  or use 記録を取り消す on the page 振替・売買の記録 (`/activity`), which lists
  every recorded transfer and, apart, every recorded securities trade. The rule
  never adopts that pair again.
- **To record an account's owner**: accept its `beneficial_owner` default
  (`relation.accept`, ADR 0082); the next run reads every transfer again.

Decided on 2026-12-04
([manual decision lanes, §4](plans/2026-12-manual-decision-lanes.md#4-owner-decisions-2026-12-04)):
no collector reads a transfer's destination account for now. The bank rows
already name the counterpart's account holder, which a person or an MCP client
can weigh when deciding a proposal; a rule needs the account itself, which only
SBI Shinsei's own-account transfer rows state.

### Automatic securities trades

Rule `securities-trade-auto-v1`
([ADR 0157](adr/0157-trade-events.md#the-writer),
`services/processor/src/securities-trade-auto.ts`) keeps one `trade` event per
execution SBI Securities lists, in the `securities_trade_auto` lane right after
`own_transfer_auto` under `RECONCILIATION_ENABLED`.

- **What it writes**: one leg, the quantity on the account the holdings of that
  custody are listed under, on the trade date, with the trade and settlement
  dates, as a `rule` decision with no operation. It writes no amount.
- **Which listing decides**: for each trade date, the newest run whose requested
  period covers that date, the day before and the day after. An execution of
  today is therefore recorded once a run covers tomorrow. A date no run covers,
  or whose newest listing cannot be read yet, keeps its events and gets none.
- **Withdrawing**: SBI gives an execution no number, and a changed row has
  another id. An event whose row is gone becomes a new revision in state
  `unknown` that holds no claim, before the new row is recorded, but only when
  its date lists at least as many new rows as it misses. Otherwise it stays, is
  counted as `unlisted`, and the date takes no new event. If the row comes back,
  the same event goes on.
- **Written again** when the account or the security it is recorded under gets a
  new mapping revision, or an identity epoch begins, while a deciding run lists
  the row.
- **What it leaves alone**, counted in the lane's tick by reason:
  `trade_type_unmapped` (it reads 株式現物買, 株式現物売 and the foreign
  `TRADE_BUY`), `custody_unmapped`, `quantity_unreadable`,
  `settlement_date_unreadable`, `instrument_unresolved`, `account_unresolved`.
- **What a run reads**: `securities_trade_cursor` (one row) holds what the last
  run judged by. With no new listing, publication, mapping or identity epoch it
  reads only the marks; otherwise the newest 300 listings per market, the rows
  of the ones that decide a date, and its own events. At most ten revisions a
  run.
- **Taking one back by hand** has no command: the listing decides, as for card
  purchases.

### Where the decisions live

Judgements are recorded in `decision_revisions` (migration 0029). Its
`subject_kind` CHECK admits only `account_mapping`, `instrument_mapping` and
`relation`, and 0029 cannot be edited, so every A10 judgement uses
`subject_kind='relation'` with a prefixed `subject_ref`: `proposal:`, `event:`,
`obligation:`, `allocation:` or `settlement:`. The prefixes keep those subject
namespaces disjoint from the `entity_relations` ids, which use the bare form. A
proposal is resolved only together with a `proposal:<id>` decision: the 0032
update trigger refuses a `(status, decision_revision_id)` whose decision is
about another subject. The [pending-to-posted review](#pending-to-posted-links)
therefore appends that decision and resolves the proposal in the same batch.

`RELATION_STATUSES` in `packages/domain` diverged from the stored
`entity_relations.status` CHECK (`proposed|accepted|rejected|released`). The
domain type is now the union of both wordings and `RELATION_STATUS_STORAGE` maps
a domain value to the stored one (`adopted → accepted`, `superseded →
released`). The DB CHECK is unchanged.

## Domain contracts (`packages/domain`)

- `src/events.ts` — `SourceFactRef`, `EconomicEventRevision`, `EconomicLeg`,
  `ObligationRevision`, `SettlementRelation`, the per-kind state families and
  `eventTransition`, plus the pure checks:
  - `conservationCheck` — `source decrease = destination increase + explicit fee
    - unresolved
      difference`, **per unit**. Legs in more than one unit are returned side by side with `cross_unit_requires_fx_model`;
      signed amounts in different units are never added and never forced to zero
      (SC05: 1,005 AUD against 95,000 JPY). A single-unit event must balance,
      and any gap is reported rather than absorbed into a fee.
  - `splitFillCheck` — `sum(fills) ≤ executed quantity`.
  - `settlementCheck` — `sum(allocations) ≤ eligible outstanding`, and the
    resulting obligation state comes from what was actually allocated.
  - `refundAllocation` — refunds with an unknown counterpart stay unallocated
    and visible; an over-refund is reported as an `over_refund` exception with
    the excess, never absorbed into the purchase (SC03, UC17).
  - `effectiveRate` and `referenceQuoteDifference` — the second returns
    `kind: "estimate"`, deliberately not a fee (UC21).
  - `legTotal` — a total for one basis and unit; two bases are never summed.
- `src/card-settlement-allocation.ts` — `planCardStatementAllocations`
  ([ADR 0074](adr/0074-card-statement-allocation-planner.md)): under an
  explicit policy, the set of whole debits whose exact sum is a statement
  total, `needs_review` when not unique, and `unsupported` with
  `in_window_debits_below_total` / `debit_above_total` when no set sums
  exactly. It computes no remainder; its only caller is the read-only review of
  statements without a candidate
  (`packages/application/src/query/card-statements-unmatched.ts`).
- `src/reconcile.ts` — the stage A/B/C candidate matcher. It returns proposals
  with rationale codes only, always `status: "proposed"`, and
  `autoAcceptable: true` only when the provider itself linked the pair inside
  one verified namespace (source + credential epoch + account namespace).

## Matching stages

- **Stage A — the same provider row observed twice.** Provider-identifier
  equality inside one identifier namespace, and
  **only for identifiers the provider issued** (`identifierOrigin: "provider"`
  on both sides, which the job reads from the parser's
  `_kogane.identityOrigin`); such a pair is auto-acceptable. A collector
  fingerprint, or an origin nobody recorded, pairs nothing: SBI Shinsei's
  `txnReferenceNo`, the SBI Securities yen detail history's `did`, SBI VC
  Trade's `cashflowID` and execution id tuple, and PayPay's `transactionNumber`
  are provider row ids, but their parsers record no origin and none of these
  sources is in a slice, so they pair nothing yet either
  ([which sources supply a provider link id](#which-sources-supply-a-provider-link-id)).
  Vpass and MyJCB derive every external id from the row's content and
  occurrence, so each daily capture of a displayed row carries the same
  fingerprint: stage A over them was one more `provider_same` candidate per pair
  of captures, never auto-acceptable, and nothing for a reviewer to decide (no
  surface lists or reviews one), because which capture a reader sees is already
  decided by snapshot currentness ([publication gate](publication-gate.md)), not
  by a relation. The `provider_same` rows written before this rule (about 26,000
  in production, all `proposed`, carrying `collector_fingerprint_identifier`)
  stay as they are: proposals are append-only and nothing resolves or deletes
  them. The candidate reads select stage B proposals by the `(kind, stage)`
  index of CORE `0048`, so those rows are never read by them.

- **Stage B — a revision or a second display inside one provider.** Pending
  against posted. Amount and date closeness alone yields a candidate, never an
  acceptance: two purchases of the same amount on the same day must not be
  collapsed (UC13, UC23, SC03). Without a provider link id a pair is a candidate
  only **inside the matching window**: the posted row's day is the pending row's
  day or at most `DEFAULT_MATCH_OPTIONS.dayWindow` (5) days after it
  (`postedInWindow`). A posted charge always follows its authorisation, and both
  Vpass displays and both MyJCB ledgers date a row by the provider's usage day,
  not by the day it posted, so the posting lag of up to about 60 days does not
  show between the two days; a later merchant sales day can, by a few days. A
  posted row dated before its pending row or past the window, or a row without a
  provider day, is not proposed at all, and a shared statement period alone
  never pairs two rows: before this rule every pending row of a month was paired
  with every posted row of it (40 pending × 60 posted rows made 2,400
  candidates, nearly all ambiguous). Inside the window the amounts need not
  agree, because a posted amount can differ from its authorisation (a
  foreign-currency charge converted at posting, a fuel or hotel hold):
  `amount_equal` stays a rationale and `amount_differs` a rejection condition
  for the reviewer, and equal-amount pairs come first. More than one heuristic
  candidate for one pending row, or for one posted row (two same-amount
  purchases on one day, one of them posted so far), marks all of them
  `multiple_candidates`, among the pairs one pass proposes (a pair stored before
  a second candidate appeared keeps its codes; see
  [pending-to-posted links](#pending-to-posted-links)). Once a pending row has a
  candidate with an equal amount and an equal merchant (`counterpartiesEqual`:
  NFKC, whitespace runs folded to one space), its candidates that share neither
  are not proposed; one that shares either stays (since 2026-12-11,
  [ADR 0002](adr/0002-card-purchase-recognition.md#amendment-2026-12-11-the-lane-links-a-retired-pending-purchase-to-its-one-posted-twin)).
  `counterparty_equal` compares the folded merchants. Every heuristic pair,
  marked or not, carries `candidate_not_unique` as a rejection condition for the
  reviewer; a provider-linked pair carries neither. A pair the provider itself
  linked is proposed whatever its days. The window only removes pairs:
  `proposalIdentity` (kind, stage, method, policy release, targets) is
  unchanged, so every pair still proposed keeps its stored digest and a decided
  pair is never proposed again (pinned in `test/reconcile.test.ts`).

  **Where stage B runs.** For Vpass and MyJCB, stage B is the purchase lane's
  [candidate pass](#pending-to-posted-links): it pairs one recognised pending
  event with one posted event per purchase, a pending event retired to `unknown`
  after its row left the display included. The reconciliation lane ran stage B
  over the same sources' rows until 2026-09-26 and now runs stage A only for
  them (`RECONCILIATION_SLICES[].stages`). It read every published capture, so
  it proposed each purchase once per pair of captures, and a month captured
  daily outgrew its 200-row group bound and was skipped. Reading only current
  rows would not have fixed it: a Vpass card-month is one snapshot whatever its
  family, and a MyJCB pending capture ends when its position is captured again,
  the statement confirmed included
  ([ADR 0016](adr/0016-myjcb-pending-statement-slots.md)), so a pending row and
  the posted row it became are never current together.
  `services/processor/test/reconciliation-coverage.test.ts` builds the scaled
  card store capture by capture, runs both lanes after each capture day, and
  sorts the 119 stage B proposals the lane made on it (with the 2026-12-11
  filter that drops a pending row's pairs sharing neither amount nor merchant
  once it has an equal candidate; 292 before it): 8 are the candidate pass's own
  proposals (same digest; the pass wrote 10), 52 are the same purchase pairs in
  another capture (the candidate pass proposes them once, for the rows the
  events cite), and 59 involve a row the purchase lane does not recognise
  (`payment_type_unsupported` in that store), which therefore no longer gets a
  candidate. Before the filter, 21 more paired a pending refund with a posted
  purchase or the reverse, which the candidate pass never pairs because they are
  never one event. The unrecognised rows are the coverage gap: a row the
  purchase lane skips (an unsupported payment type, an amount that is not exact,
  an unresolved account) is never paired, and a MyJCB pending and confirmed row
  whose usage days straddle a month end are in two candidate groups. The
  proposals the lane stored before stay as history, open or decided: nothing
  deletes them, and a proposal with the same digest is never sent again by
  either lane.

- **Stage C — a correspondence across sources.** Equal opposite amounts on
  nearby days never establish ownership; without an established owner on both
  sides the candidate carries `owner_not_established`, and cross-source
  correspondences are reviewed at this stage whatever else agrees.

`RECONCILIATION_KINDS` is a strict subset of the `entity_relations` kinds of
0029, so an accepted proposal can always be written as a relation without
widening that closed list. Settlement is not one of them: it is a first-class
`settlement_relations` row with its own allocated amount, not a bare edge.

## The vertical slice that runs

`services/processor/src/reconciliation-job.ts` runs the stages each entry of
`RECONCILIATION_SLICES` names (`stages`, a closed set of `A` and `B`). Both
entries run **stage A only** since 2026-09-26; their pending-to-posted pairs
are the purchase lane's [candidate pass](#pending-to-posted-links) (see
[where stage B runs](#matching-stages)). The slices remain the two
**pending-against-posted displays inside one provider**, and a slice that
names stage B (the tests' synthetic sources, or a future source whose rows
carry a provider link id) pairs them as follows:

- **The Vpass statement page.** That parser emits two provider displays of the
  same card and statement month — the `customized` family with provider status
  `unconfirmed` (a pending authorisation) and the `web` family with `posted` —
  under one `vpass:<card>` source account.
- **The MyJCB credit ledger.** The `unconfirmed` and `confirmed` ledgers of one
  connection and payment month, under one `myjcb:<connection>:root` source
  account. A confirmed row's amount can be one installment slice, so it takes
  part only when its usage and payment texts (`1,200円`) agree and are positive
  (`comparableCardPayment`, read with the rule card purchase recognition uses);
  an installment slice is never compared with a purchase. Rows are grouped
  by payment month: an absolute label (`2026年10月お支払い分`), or the
  collector's relative fallback `detailMonth-N` resolved from the capture time
  of the row's own artifact (`statementPeriodOf`, the rule recognition uses).
  The raw label is never a group: it is a position in the provider's list on
  the capture day and names a different payment month as months pass, so rows
  grouped under it would claim `same_statement_period` falsely. A pending
  `detailMonth-0` row therefore pairs with the `detailMonth-1` confirmed row
  the next cycle moves it to when both resolve to one month (and the posted
  day is inside the [matching window](#matching-stages)), and the same label
  captured in another cycle groups apart. The collector now records a
  confirmed page by the month the page names
  ([observations](observations.md#myjcb-statements-keep-their-identity-when-their-position-moves-collector-no-parser-release)),
  which groups with the pending rows its month resolves. A confirmed row whose
  month neither the label nor the rule places (`detailMonth-2` and beyond,
  only in captures stored before that fix) stays out of this job, and it is
  not current either
  ([release note](observations.md#myjcb-statements-keep-their-identity-when-their-position-moves-collector-no-parser-release)),
  so the purchase lane does not recognise or pair it. A capture of the same
  statement under the month its page names is current, and the candidate pass
  pairs its rows.

Both deployed parsers' external ids are collector fingerprints, so stage A
proposes nothing from their rows. Stage-A-only pages start in migration 0064's
partial index of actual provider-origin ids: a globally fingerprint-only set
reads no observation page or group. An empty source page can still inspect
provider-origin index entries from other sources or unsupported statuses; its
`scanned` count is the returned page size, not D1 rows read. Historical, custom
and future provider-issued ids still run automatically. Stage B keeps its
ordinary page. A touched group's count includes every published member as
before, so mixed-origin groups still obey the same bound
([ADR 0037](adr/0037-reconciliation-purchase-cost.md)).

These are the only pairs in the deployed parser set where both sides of a
pending/posted revision exist in one identifier namespace, so no cross-source
ownership has to be established first.

Stage C is not run yet: it needs an established owner on both sides and a second
source in the slice.

### Which sources supply a provider link id

Auto-acceptance needs an identifier the provider issued **for the pair**,
surfaced by a parser as `extra_json.$._kogane.providerLinkId`. What each
deployed parser records as a row's identity, read off the parser source and
pinned per parser by the
[transaction-family registry](#non-card-families-unsupported-today)
(`packages/parsers/test/event-families.test.ts` checks it on the synthetic
fixtures):

| Source                                                                                                                                                                                                                                       | What it exposes                                                                                                                                                     | Effect                                                                                                                                                                                                                                                                                                                       |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SMBC Direct (`id`); SBI Shinsei (`txnReferenceNo`) from parser 0.1.3                                                                                                                                                                         | A provider row id, recorded as `_kogane.identityOrigin: "provider-id"`                                                                                              | Identifies one row (stage A; SBI Shinsei is in no reconciliation slice). Does not link pending to posted. Rows a 0.1.2 run stored record no origin (next row) and stay refused; once the repair lane has re-parsed a capture under 0.1.3, its 0.1.3 rows are admissible instead.                                             |
| SBI Shinsei (`txnReferenceNo`) as parser 0.1.2 stored it, SBI Securities yen detail history (the provider `did`), SBI VC Trade cash flows (`cashflowID`) and executions (`CExecutionId` + `CExecutionIdSubNo`), PayPay (`transactionNumber`) | A provider row id; the parser records no `_kogane.identityOrigin`                                                                                                   | Stage A reads the origin as unknown and pairs nothing. Does not link pending to posted.                                                                                                                                                                                                                                      |
| V Point Pay                                                                                                                                                                                                                                  | The SHA-256 of the stored notification message, recorded as `_kogane.identityOrigin: "normalized-event-id"`                                                         | One notification, not an id the provider issued; stage A currently reads that text as provider-issued, a limit until a parser release records its origin (no effect today: V Point Pay is in no reconciliation slice). No pending/posted link. A human-adopted writer refuses it (`identity_digest_not_provider`, ADR 0054). |
| MyJCB                                                                                                                                                                                                                                        | A third-party column survey mentions an approval number on the debit sections                                                                                       | Not read by the deployed ledger parser.                                                                                                                                                                                                                                                                                      |
| EPOS, Vpass, MyJCB, Sony Bank (deposit JSON and CSV histories, WALLET), Mizuho, MoneyForward, Mobile Suica, GLOBAL PASS, St.George, SBI Securities foreign trade records                                                                     | External ids derived from a fingerprint of the row's fields plus an occurrence, recorded in `_kogane.identityOrigin`                                                | Not a provider identifier at all.                                                                                                                                                                                                                                                                                            |
| SBI Securities domestic trade records                                                                                                                                                                                                        | The collector's fingerprint of the table cells plus an occurrence, recorded under `_kogane.externalIdOrigin: "collector-fingerprint"`, not `_kogane.identityOrigin` | Not a provider identifier; stage A, which reads only `identityOrigin`, sees no origin.                                                                                                                                                                                                                                       |
| d POINT, EX point and V Point histories                                                                                                                                                                                                      | No external id (`_kogane.providerStableId: "unavailable"`)                                                                                                          | Nothing to pair.                                                                                                                                                                                                                                                                                                             |

So **no source currently supplies a pending-to-posted link id**, and every
proposal this job writes stays `proposed` until a decision accepts it (a
person's, an MCP client's, or the purchase lane's
[pending-link rule](#pending-to-posted-links) for a retired pending purchase
and its one posted twin). The stored Vpass captures and the
MyJCB credit ledger columns were checked for one on 2026-12-04: neither
collected display carries an approval or transaction number on the pending and
the posted row, so none is requested
([manual decision lanes, §4](plans/2026-12-manual-decision-lanes.md#4-owner-decisions-2026-12-04)).
The automatic path exists, is guarded, and is covered by a test with a synthetic
source that does report one.

### Acceptance

`services/processor/src/reconciliation-commands.ts` exposes `decideProposal` /
`acceptProposal`, guarded exactly like `identity-commands.ts`: a caller-chosen
`operationId` makes a resend idempotent, the actor is the principal the server
verified, and `expectedStatus` is the state the caller saw. All writes of one
command are one D1 batch guarded on the ledger row, so a failed guard writes
nothing. Every statement after the ledger insert needs the ledger row of that
same command (key, payload digest and actor), so a conflicting command that took
the key first carries none of its decisions, relation or resolution, and the
command answers `idempotency_conflict`. An acceptance appends two decision
revisions (one for the proposal, one for the relation it creates), inserts the
`entity_relations` row, and resolves the proposal. The relation's ends are the
targets' own `SourceFactRef` ids, `transaction:<id>`, which already carry their
kind, never prefixed a second time; a proposal cites its rows the same way in
`evidence_refs_json`. There is no public write route to this command: the
reviewed path is the change lifecycle's `relation.accept` with a proposal marker
([pending-to-posted links](#pending-to-posted-links)). A non-rule resolution of
a `pending_to_posted` proposal through it is still recorded as a reviewed pair
of rows (`pending_posted_reviewed_rows`, CORE 0124), although a rejection writes
no triple, so no rule merges that pair afterwards.

Undoing an acceptance is never a DELETE: a later decision appends a new revision
and the old one stays readable.

## Card purchase recognition

`services/processor/src/card-purchase-job.ts` is the `purchase_recognition`
lane. It turns adopted Vpass and MyJCB usage rows into `purchase` and `refund`
events on the `purchase-recognition` basis, through the contract, the guarded
batch and the schema of
[migration 0047](#card-purchase-recognition-migration-0047_card_purchase_recognitionsql).
It is on in production since 2026-09-24: `PURCHASE_RECOGNITION_ENABLED` is
`"true"` in the committed configuration
([rollout record](rollout.md#production-enablement--2026-09-24-card-purchase-recognition)).

### What is automatic, and why

Recognising one posted usage row as a purchase asserts no correspondence
between two claims (INV07). The provider itself states that the charge was
posted to that card, inside one verified namespace (source + producer +
external id namespace + source account). A row is **adopted** when its parse
run is published and it belongs to the latest complete snapshot, the one
definition of "current" in `packages/read-model/src/card-usage.ts`
(`currentCardUsageSql`). Each revision is still a recorded decision: one
`decision_revisions` row with `subject_kind='relation'`,
`subject_ref='event:<id>'`, `method='rule'`,
`actor_id='rule:card-purchase-recognition-v1'`, no operation, `accept` for the
first revision and `supersede` for every later one, and the reason
`card-purchase-recognition-v1:<action>`. No provider text is stored in the
decision, the event or the sidecar.

The scope is deliberately narrow. Only a single-payment row
([per source](#single-payment-per-source)) with an exact, non-zero JPY amount,
a usage date and a stable card identity is recognised. Every other row is
skipped with a code from a closed set and never guessed (INV05):
`account_not_resolved`,
`card_identity_unstable`, `amount_not_exact`, `amount_zero`,
`unit_unsupported`, `payment_type_unsupported`, `installment_amount_differs`,
`payment_split_unknown`, `refund_shape_unverified`, `status_unsupported` and
`date_absent`. Installment, revolving and bonus rows are never recognised, and
a MyJCB row needs its usage and payment amounts to agree. A Vpass row needs the
trusted importer card binding (identity family `vpass-card-binding`): a card
ordinal is not an identity. A mapping whose status is `unresolved` names a
placeholder, not a card, and counts as no account.

These stay reviewed decisions and are never automatic: linking a pending row to
its posted row as one purchase (until then they are separate events; see
[pending-to-posted links](#pending-to-posted-links), where only a pair the
provider itself linked and a retired pending purchase with its one posted twin
are merged by rule), allocating a refund to a
purchase, declaring an old row and a renamed row the same purchase after an
external id change, a card statement against a bank debit
([card settlements](card-settlements.md)), and "this row is not a purchase".

### Single payment, per source

The rule (`classifyCardUsage` in `packages/domain/src/card-purchase.ts`,
`myjcbSinglePayment` in `packages/domain/src/myjcb-amounts.ts`) reads the
payment type (支払区分) where production rows carry it, the read model's
`payment_type` (`packages/read-model/src/card-usage.ts`), and a shape it does
not know is `payment_type_unsupported`, never guessed:

| Source and family                 | Where the payment type is                                                           | Single payment                                                                                                                                                                               |
| --------------------------------- | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Vpass web (`posted`)              | `data[6]`: a one-digit code, full width (`１`); an empty text on some rows          | exactly `1` after NFKC                                                                                                                                                                       |
| Vpass customized (`unconfirmed`)  | `bunkatsuYaku`: `0` on every row observed; the provider does not document the field | exactly `0` after NFKC, on the owner's confirmation                                                                                                                                          |
| MyJCB (`confirmed`/`unconfirmed`) | `summaryCells[1]`, the combined `ご利用先など／支払区分` cell: merchant and `1回払` | after NFKC, at least one count `N回払` (`1回払`, `1回払い`, `一回払い`) and every count 1; after whitespace removal, none of `分割`, `リボ`, `ボーナス`, `キャッシング` anywhere in the cell |

The shapes are from read-only aggregate counts over every
`transaction_observations` row the deployed parsers have written to CORE
(all parse runs, 2026-09-24; counts only, no row values):

| Parser and family                 | Payment-type field | Value         | Rows  |
| --------------------------------- | ------------------ | ------------- | ----- |
| `vpass-statement-page` web        | `data[6]`          | `１`          | 6,053 |
| `vpass-statement-page` web        | `data[6]`          | empty text    | 230   |
| `vpass-statement-page` customized | `bunkatsuYaku`     | `0`           | 2,395 |
| `myjcb-credit-ledger` confirmed   | `summaryCells[1]`  | holds `1回払` | 48    |
| `myjcb-credit-ledger` unconfirmed | `summaryCells[1]`  | holds `1回払` | 514   |

No MyJCB row holds another `N回払` or any of `分割`, `リボ`, `ボーナス`,
`キャッシング`.

Vpass: neither the provider nor this repository documents what the codes
mean. `docs/vpass-android-api.md` records the routes and models, not the code
values; the parser keeps each field verbatim (`description`) and names the
web row only by the app's item mapping (`InstallmentWithComment`,
`InstallmentWithCurrency`). On the web family every row with a code carries
`１`, so exactly the code `1` is a single payment. **Every other web code
(`2`, `5`, ...) is unverified** and stays `payment_type_unsupported` until a
real installment, revolving or bonus row is observed and its code recorded
here; so do a blank, a padded code and any wording, including the `1回払い` the
synthetic fixtures used to invent. The customized family's `bunkatsuYaku` is a
different field from the web code, and the provider does not document it
either: it is `0` on every row ever collected (2,395), never `1`. The owner
confirmed on 2026-09-25 that `0` is a single payment (1回払い), so exactly `0`
after NFKC is accepted and a pending Vpass row becomes an `authorized` event.
**Every other `bunkatsuYaku` value (`1`, `2`, ...) is unconfirmed** and stays
`payment_type_unsupported` until it is observed and confirmed; so do a blank,
a padded value and any wording. Skipping a real purchase is safe; guessing one
is not.

MyJCB: the cell the ledger parser takes for the payment type
(`_kogane.paymentTypeCellIndex`, copied to `description`) holds a
two-character on-screen label in production, not the payment type; the wording
(`1回払`) is inside the combined cell on every row (the counts above).
The evidence already holds it, so the read model reads the combined cell and
no parser release is needed. That cell also holds the merchant: the rule only
reads it, and nothing stores or logs it (the sidecar stores the code
`single-payment`). A merchant name that contains one of the excluded words is
excluded too, and a merchant name ending in a digit written with no space
before `1回払` reads as a larger count (`21回払`) and is excluded: a skipped
purchase is safe, a guessed one is not. A row whose payment type sits in a cell
of its own (the older synthetic fixture shape) states nothing in the combined
cell and is not recognised. The amount rules still follow the payment type: a
MyJCB row also needs its usage and payment texts to agree
(`installment_amount_differs`, `payment_split_unknown`).

Rows skipped before this rule are not stored anywhere, so no backfill is
needed: once it is deployed the lane recognises the rows it accepts on its
next pass, which are the current Vpass web (posted) rows with the code `１` and
an exact amount (`captured`), the current Vpass customized (pending) rows with
`bunkatsuYaku` `0` and an exact amount (`authorized`), and the current MyJCB
rows whose combined cell reads single and whose usage and payment texts agree
(`captured` or `authorized`). The purchase lane's pending-to-posted candidates
then apply to Vpass as well as MyJCB. The
current set is below `SCAN_LIMIT`, so every tick that skipped them reached the
last page and wrapped the cursor to 0; the next tick starts from the first row
and holds the cursor wherever the write budget (`WRITE_LIMIT`, 200) stops it,
and the tick after continues from there.

### Mapping

| Provider row                                                     | Event                                                 |
| ---------------------------------------------------------------- | ----------------------------------------------------- |
| Vpass `posted` (web family), MyJCB `confirmed`                   | state `captured`                                      |
| Vpass `unconfirmed` (customized family), MyJCB `unconfirmed`     | state `authorized`                                    |
| Amount below zero (an outflow)                                   | kind `purchase`, one `decrease` leg                   |
| Amount above zero (Vpass sale code 6, a positive web row, MyJCB) | kind `refund`, one `increase` leg, no allocation      |
| Row no longer current                                            | state `unknown`, `provider_status_absent`, **no leg** |

- **Event id**: `purchase_` or `refund_` and the sha256 of the policy and the
  recognition key that first recognised it. A key a live event holds keeps that
  event.
- **Effective time**: the provider usage date as an `Asia/Tokyo` local date,
  never the statement or payment date.
- **Evidence**: `SourceFactRef` objects,
  `{kind:"transaction",id:"transaction:<obs>",revision:"parse_run:<n>"}`.
- **Legs**: exactly one `purchase-recognition` leg on
  `account:<resolved card account>` with the exact magnitude. No cash-movement
  leg (the bank debit is the settlement's), no obligation-change leg and no
  allocation. Only `captured` counts as captured; `authorized` is shown apart
  and never added to it; `unknown` has no leg.
- `reconciliationSignals` derives a balance from `cash-movement` legs only, so
  a recognised purchase on `account:<card>` does not move a derived card
  balance.

### Revisions, retirement and idempotency

The content digest covers kind, state, effective time, basis, legs and keys,
and excludes observation ids, parse-run ids and the policy release, so a
re-fetch that shows the same row is not a revision. Per key the lane writes:

| Action      | When                                                                                                                                |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `recognize` | No live event holds the key                                                                                                         |
| `revise`    | The content changed: the account mapping, the amount or the date, or a retired row reappeared (`unknown → captured`, same event)    |
| `reanchor`  | Same content, but a parse run the live evidence cites is no longer published (a published replay): the key moves to the current row |
| `retire`    | A live `authorized` or `captured` event none of whose deciding keys is current any more (`staleCardPurchaseKeysSql`)                |
| `merge`     | A pending-to-posted link accepted by review, or linked by the provider ([below](#pending-to-posted-links))                          |
| `split`     | An accepted link withdrawn: the posted event's restored revision ([below](#pending-to-posted-links))                                |

A different kind for a held key is never a revision; it is counted as a conflict
and left for review. Every revision is one guarded `db.batch`
(`cardPurchaseRecognitionWrites`), and its decision id is a digest of event,
revision, content digest, action and writer release
(`card-purchase-recognition-v1:economic-guard-v1`). A replay, a stale plan or a
concurrent duplicate writes nothing in any table, and the 0047 trigger lets at
most one live revision hold a key. Each batch ends with a revision seal per
member and one commit row of the
[common consumption guard](#common-consumption-guard-migration-0070) (kind
`card-purchase.<action>`, principal the rule's actor or the reviewer, the
decision digest as payload digest, the keys as `card-usage` claims, nothing
released), sealed under the identity epoch the tick read; a batch the commit row
refuses (a key an economic claim holds, an epoch declared during the tick) is
rolled back and counted as `failed`.

A retired event keeps its keys, so no other event can take the row. Typical
retirements: a pending row the next capture no longer shows (a Vpass month's
customized capture replaced by its web capture, whose posted rows become
separate captured events; a MyJCB unconfirmed row that moved to a confirmed
ledger); a card ordinal change under one resolved account (old events retired,
new ones captured, the captured total unchanged); a parser change of external
ids (retire and recreate: churn, never a double count). The retire pass runs
before recognition in every tick, and when it fills its page and retires every
event on it, recognition waits a tick (bounded: see [Bounds](#bounds)), so the
old events of a changed key are retired before their replacements are recognised
and the captured total never counts one purchase twice. An event's deciding keys
are its posted keys when it holds one, else all its keys, and an event that
still holds one current deciding key is not stale. A merged event (one posted
key and its pending key) follows its posted row: it is revised from that row
when its content changes, keeping its pending key; its pending row adds nothing
to it; and it is retired, keeping both keys, once its posted row is not current,
even while its pending row still is
([ADR 0002, amendment 2026-11-21](adr/0002-card-purchase-recognition.md#amendment-2026-11-21-a-merged-event-is-retired-by-its-posted-row)).
A MyJCB pending capture stays current beside the confirmed one until its
position is captured again, so a reviewed merge can hold a current pending
key; kept captured after its posted row is replaced under another key, it
would count the purchase a second time beside the replacement's event. Its
pending row stays held by the retired event, so it is not recognised again:
when the posted row leaves with no replacement the writer recognises, the
purchase is in neither the captured nor the authorized total, only an
unresolved `unknown` event, until the posted row returns or a review withdraws
the link (the pending row's own event is then authorized again). A
row that stays current but can no longer be recognised (its binding lost, say)
keeps its last revision: the provider still shows it.

Accepting a [card settlement](card-settlements.md) adds a cash-movement leg and
an unresolved obligation-change leg and never a `purchase-recognition` leg, so
a card charge is counted once as a purchase and its payment once as cash. No
purchase is allocated to a statement.

### Pending-to-posted links

A pending authorisation and the posted charge it became are recognised as two
events, each holding its own key: an `authorized` event (retired to `unknown`
once the provider no longer shows its pending row) and a `captured` event. Only
a recorded decision makes them one purchase: amount and date closeness never
does (INV07), and two posted rows of one amount on one day are two candidates,
never a merge (SC03). The decision is a person's or an MCP client's review, or
one of two recorded rules: the provider link, and the pending-link rule
([below](#the-pending-link-rule)).

**Candidates.** After the recognition pass, the lane pairs the recognised events
of every group its page touched with `stageBProposals`. A Vpass group is the
resolved account, the source and the statement period, or, when the sidecar has
no recognised period, the usage month. A MyJCB group is always the resolved
account, the source and the usage month: a pending row's relative label resolves
to a payment month from its capture time, but the confirmed row of the same
purchase can sit at a later position the rule does not place (`detailMonth-2`
and beyond), so grouping by period would keep the two apart. The usage date is
the one key both displays of a purchase share. Stage B then admits a pair only
when the posted usage day falls inside the [matching window](#matching-stages)
after the pending one, whatever the periods (`same_statement_period` is a
rationale, claimed only when both sides have the same one); the amount is a
rationale code, never a filter. A pending and posted row whose usage days
straddle a month end are in two MyJCB groups and are not paired by this pass.
Within a group it pairs each single-key pending-origin event (`authorized`, or
`unknown` after it left the display) against each single-key `captured` posted
event of the same card account namespace and kind, never a purchase against a
refund. Each candidate is a `reconciliation_proposals` row keyed by the
matcher's own `proposalIdentity` digest, so a pair is proposed once whichever
lane saw it first: kind `pending_to_posted`, stage `B`, method `rule`, policy
release `reconciliation-rules-v1`, targets `[pending, posted]` as
`transaction:<id>` pinned to `parse_run:<id>`, inserted only `WHERE NOT EXISTS`
a row with that digest (the 0032 no-replace trigger would abort a second insert
of an id). A pair already stored, proposed or decided, is never written again
and never takes the write budget. Its ambiguity mark (the rationale
`multiple_candidates`) is that of the tick that proposed it: ambiguity is judged
among the events one tick pairs, and a stored pair is never rewritten. An open
limit: a pair proposed while it was alone in its window stays without
`multiple_candidates` once a second candidate for either row is recognised in a
later tick (it still carries the rejection condition `candidate_not_unique`, as
every heuristic pair does), and only the later pair is marked
(`card-purchase-merge.test.ts`, "a stored candidate keeps the ambiguity codes of
the tick that proposed it"). The codes are a rationale for the reviewer; neither
kind of pair is ever merged without a decision. The recognition cursor cycles
through every current row, so a pair is reached however many rows a source has.
This pass is the only producer of Vpass and MyJCB pending-to-posted candidates:
the reconciliation lane runs stage A only for them
([where stage B runs](#matching-stages)). The amount and counterparty are read
from the rows to compare and never stored.

**Merge.** A reviewed `relation.accept` of the candidate
([change lifecycle](change-lifecycle.md#pending-to-posted-link-review)), or,
for a pair whose rows carry the same provider link id (`autoAcceptable`) or a
pair the [pending-link rule](#the-pending-link-rule) takes, the lane itself as
`rule` decisions under `rule:card-purchase-recognition-v1`, writes one guarded
batch:

- the survivor is the **pending-origin event**: its revision n+1 (action
  `merge`) is `captured`, with the posted row's content, facts, usage date and
  single `purchase-recognition` leg, and holds the posted key and the pending
  key. Its evidence cites the posted row first, then the pending one. Its
  history reads `authorized → captured` (or `authorized → unknown → captured`),
  each step checked with `eventTransition`;
- the posted event's live revision m gets `superseded_by = '<survivor>@n+1'`,
  a cross-id supersession 0032 allows, so the posted key is free when the
  survivor claims it; the survivor's revision n is superseded as usual;
- the batch order is survivor n+1 → leg → supersede n and m → sidecar → keys.
  Statement 1 (the survivor's decision) carries every guard: both events still
  at the planned live revisions, holding exactly the keys being merged, which
  no other live event holds. Every later statement is `WHERE EXISTS(decision)
  AND NOT EXISTS(own row)`, so a replay or a stale batch writes nothing.

The captured total is unchanged: the posted leg moves, it is not added, and
the authorisation is no longer held apart. The merged event's statement is the
posted row's (its sidecar is the posted row's), so it links to its statement
and settlement unchanged.

The rules never override a reviewer: they leave a pair to review once any
decision other than a rule's is recorded about either event (a reviewed merge,
or the split of a withdrawal), or about an earlier `pending_to_posted` link of
the same two events (a rejection, or the withdrawal of a link no merge followed,
which a review records on the proposal and, in the same batch, as a `rejected`
row of its triple with its own `manual` decision, and never on an event). An
earlier link is found through every observation either event's keys have cited
in any revision: `REVIEWED_PAIR_SQL` reads the pending event's keys by their
event, each cited row's triples by `entity_relations_from` and each triple's
decision by its key, so it is bounded by the two events' own history, never by
how many proposals were ever reviewed. A triple's `proposed` row is not a
decision and does not count. Both checks run before the merge and again inside
its batch. Otherwise a rejected or withdrawn link would be merged as soon as
either row is re-anchored, because the re-anchored pair is a new proposal that
the provider link makes `autoAcceptable` (`card-purchase-merge.test.ts`, "the
rule never merges a provider-linked pair a reviewer rejected, even after a
re-anchor", and "a rejection the merge's first read missed still holds the merge
batch back"). The walk alone has two limits: a rejection recorded only on
`proposal:`, which `decideProposal` writes without a triple, is not seen; and a
link the reconciliation lane's stage B once proposed over a row no event's key
ever cited is not found. `test/card-purchase-reviewed-pair.test.ts` compares the
walk with its first text, which read every `proposal:` decision, on random
stores and a scaled one: they agree on every pair of events except where the
only review of the pair is such a `decideProposal` rejection; the second limit
holds for both texts. Since 2026-12-11 both are closed by a third read,
`REVIEWED_ROWS_SQL`, over `pending_posted_reviewed_rows` (CORE 0124): triggers
record every non-rule decision on a `pending_to_posted` triple and every
non-rule resolution of a `pending_to_posted` proposal (and the migration
recorded the earlier ones), keyed by each end's `[source_account, external_id]`,
the last two elements of its recognition key. The read goes from the pending
event's keys, in any revision, by the index on the pair, so it finds a review of
any capture of the same two rows and is bounded by those rows' reviews. Matching
on two of the key's five elements can only find more reviews, never fewer. Both
rules (the provider link and the pending-link rule) run all three reads before
the merge and again in its batch (`test/card-purchase-pending-link.test.ts`,
"the rule never links a pair a reviewer rejected through another capture of its
rows" and "a rejection decideProposal records only on the proposal is a reviewed
row too"). The reconciliation lane's own provider-link acceptance
(`acceptProposal`) does not read this guard, so it would accept a re-anchored
pair a reviewer rejected (and the purchase lane would then leave it unmerged);
it is not reached today, since the lane runs stage A only for Vpass and MyJCB
and no source supplies a pending-to-posted link id.

**Split.** Withdrawing an accepted link (`relation.reject` of an accepted
triple) retires the merged event first, holding its pending key alone, in
state `unknown` with `conflicting_evidence` and the pending row's own facts
and date: the reviewer said the authorisation is not this charge, and nothing
says what it became. Then the posted event gets revision m+1 (action `split`)
holding its posted key again, with the merged revision's posted content and
leg. It is restored rather than recognised anew: its id already has
revisions, so a first recognition could never be written for it, and the lane
would find its key held by nobody forever. A merged event already retired
splits into two retired events. The captured total is unchanged again, and
every earlier revision stays readable.

A withdrawn link is closed for good, a known limit: 0032 resolves a proposal
once, so the proposal row stays `accepted` (the withdrawal supersedes the
decision that accepted it), the triple's newest decision is `rejected`, and
the candidate offers no action again. The same two rows can only be linked
again through a new proposal, which the candidate pass writes when either
row's event is re-anchored or revised onto a new observation.

#### The pending-link rule

Since 2026-12-11 the lane also accepts and merges, as `rule` decisions, a
stored open candidate that rule `card-purchase-pending-link-v1` takes
(`pendingLinkVerdict`,
[ADR 0002, amendment 2026-12-11](adr/0002-card-purchase-recognition.md#amendment-2026-12-11-the-lane-links-a-retired-pending-purchase-to-its-one-posted-twin);
INV07 as amended the same day). The owner reversed the 2026-12-04 decision
that kept every such link a review
([manual decision lanes, §4.2](plans/2026-12-manual-decision-lanes.md#4-owner-decisions-2026-12-04)).
The rule takes a pair only when:

- the pending-origin event is `unknown` with `provider_status_absent`, holding
  its one pending key (its row left the display);
- the posted event is `captured`, holding its one posted key;
- both state the same kind, usage date and exact amount, and merchants that
  fold to the same text (`foldCounterparty`: NFKC, whitespace runs to one
  space; neither missing). Vpass shows one merchant with two half-width
  spaces when pending and one full-width space when posted;
- among every live event of the card account on that usage date (read by
  `SAME_DAY_EVENTS_SQL` through the index
  `card_purchase_recognitions_usage_day`, at most 200 key rows, else the pair is
  refused), exactly these two state that kind, amount and merchant, whatever
  their state or number of keys (SC03);
- a recognition pass that started after the pending event's retirement has
  completed: the tick that starts a pass at the first row records its clock in
  `card_purchase_scan_cursor.cycle_started_at`, a tick whose recognition
  batch failed clears it, and the tick that ends the pass copies it to
  `completed_cycle_started_at` in the same conditional update that moves the
  cursor (only while the cursor and the start are the ones it read, so an
  overlapping tick cannot end another's pass). A later tick compares it with
  the retired revision's `created_at`; a recognition batch that keeps failing
  keeps the rule waiting. A pending row still shown under a new key has then
  been recognised as its own event, and the pair is not unique;
- no review of either event or of a link of the two rows (the three reads
  above).

The batch is the provider-link merge's, with the rule's reason
`card-purchase-pending-link-v1:equal-usage-amount-merchant` on its `proposal:`
and relation decisions; its first statement also needs the proposal still open,
the three review reads still empty, and the live events of the card account
that day exactly the ones the verdict read. Only pairs whose proposal is still
open are read: at most `PENDING_LINK_CHECK_LIMIT` (100) of them a tick, in
proposal id order, and at most `PENDING_LINK_LIMIT` (20) merged, so neither
closed nor refused pairs use up the merges. A pair waiting for a complete pass,
a pair past the merge limit, or open pairs past the check limit on a tick that
linked one abandon the pass so its gate does not close before they are taken.
Open pairs past the check limit behind 100 refused ones on one page are counted
(`linkUnchecked`) and wait while those stay refused. The tick counts `linked`,
`linkRefused` and `linkUnchecked`.

What stays proposal-only: every other candidate. That is an `authorized`
pending event, a pair with a twin on either side that day, differing amounts
(a converted foreign-currency charge, a hold), merchants that differ after
folding, differing usage days, and every pair a person or an MCP client has
decided about. No source supplies a pending-to-posted link id
([above](#which-sources-supply-a-provider-link-id)).

### Review commands for purchases (migration 0051)

Three later reviews of a recognised purchase have their own change kinds:
excluding a row that is not a purchase (`card-purchase.exclude` /
`card-purchase.restore`), allocating a refund to its purchase
(`card-refund.allocate` / `card-refund.withdraw`), and linking later
installment portions to their obligation (`card-installment.link` /
`card-installment.unlink`). Migration 0051 admits them in the command tables
and the payload contract validates them
([ADR 0017](adr/0017-card-purchase-review-commands.md),
[change lifecycle](change-lifecycle.md#card-purchase-review-kinds-migration-0051)).
None of them does anything yet: no planner is registered, so planning one is
refused with `unsupported_semantics` and writes no row, and no screen offers
them. Nothing here changes a purchase, a refund or a figure today.

### Bounds

One tick (every five minutes) retires at most 100 events (`RETIRE_LIMIT`),
reads at most 500 current usage rows after the scan cursor (`SCAN_LIMIT`) and
writes at most 200 events (`WRITE_LIMIT`), each as its own batch. The
operational cursor `card_purchase_scan_cursor` stops at the last row handled
when the write budget runs out, and wraps to 0 after the last page (an exactly
full last page wraps on the next tick, whose page is empty) because a row below
it can become current again. The cursor moves only from the value the tick
read, so a tick that overlapped it never pulls it back. The current-usage query
runs twice per tick (stale keys, then the page): about 0.5 s and 0.4 s on the
scaled store of [the read model's cost measurement](read-model.md#cost), since
both start from the current captures rather than the whole store and the stale
read looks up the revisions holding a current key once, not per live key.
A pass that reaches the last row does not start again until something may
have changed (ADR 0129, slice 3; migration `0109_processor_sweep_passes.sql`;
`services/processor/src/sweep-pass.ts`). A pass from the first row records
the CORE revision (source revision, visibility revision, core epoch) and
`CARD_PURCHASE_SWEEP_POLICY` it starts at; a pass that reaches the end marks
that start clean. While both still equal the clean ones, a tick at cursor 0
reads one gate row instead of the page (beside the identity epoch and the
retirement check it reads first), and its candidate pass has no group to
read. The captures, their publications and the recognitions' decision
revisions are on the CORE dependency ledger. The proposals the candidate pass
looks up are only ever added (by this pass, or under other digests by the
reconciliation sweep) or moved to a decision, which writes a decision
revision. The policy carries the recognition writer release, the matcher's
release and options, a digest of the views the code reads (pinned against
the migrated schema by `test/sweep-pass.test.ts`) and the pass's own
version. A tick that writes events moves the revision itself, so the next
pass runs once more and writes nothing. A pass in which a tick left work for
later marks nothing clean, since a later page would not come back to that
work: the candidate write budget full, more linked events than one merge
takes, or any failure in the tick (a failed write, a retirement's included,
or a candidate or merge step that threw, each counted in `failed`). The next
pass then runs from the first row. So a failure that repeats on every tick
keeps the pass from ever closing, and the lane reads every row each tick as it
did before the gate. The cursor leaves a page only once its candidates and
merges are done, so a tick cut off before then reads the page again
(recognition writes nothing twice). A tick reads its cursor and the recorded
pass in one statement and a pass's end names the token its start recorded, so
a pass started by an overlapping tick is never marked clean by another's end.
A change to the code that a version string does not carry (a statement's text,
a domain rule) runs no pass by itself; the pass after the next CORE write
applies it, or a bump of the pass's version.

The candidate pass then reads the recognised events of the groups the page
touched, at most 2,000 in all (`CANDIDATE_READ_LIMIT`; a
larger read skips every group that tick) and at most 200 per group
(`CANDIDATE_GROUP_LIMIT`; a larger group is skipped and counted), writes at
most 100 new proposals in one batch (`CANDIDATE_WRITE_LIMIT`; a pair already
stored never takes that budget), and merges at most 20 provider-linked pairs
(`LINK_MERGE_LIMIT`), each its own batch. Stage B pairs a pending event only
with the posted events inside its matching window, but a group whose 200 events
all fall inside one window is still up to 10,000 pairs: the stored ones are
looked up 1,000 digests at a time
(`CANDIDATE_LOOKUP_CHUNK`, about 67 KB of bound JSON, far below D1's 2 MB value
limit) and only until the write budget is full. A tick therefore issues at most
about 320 guarded batches, and a deferred tick pairs nothing: the candidate
pass follows the page.

Before the retire pass materializes current usage, it reads the operational
clean proof from migration 0064. An unchanged revision under the same read
contract (`card-purchase-retirement-v2` since
[ADR 0002's 2026-11-21 amendment](adr/0002-card-purchase-recognition.md#amendment-2026-11-21-a-merged-event-is-retired-by-its-posted-row)
changed the selection; a proof of another release is read again) skips only
retirement; recognition and candidates continue. Only an
empty stale-key read can establish that proof, and its write checks that no
input mutation overlapped the read. Publication, identity, decimal, decisions,
restrictions, CORE epoch and live-recognition changes invalidate it. Failed,
conflicting and deferred retirement pages never become clean. The invalidation
latch reuses the existing CORE revision ledger and covers the remaining read
dependencies directly ([ADR 0037](adr/0037-reconciliation-purchase-cost.md)).

Recognition waits for the retire pass only while that pass fills its page and
retires every event on it. The wait is bounded: each such tick takes 100 keys
out of the live `authorized` and `captured` set, and nothing refills that set
while recognition, its only writer, waits. So after a key change touching K
recognised rows, recognition runs again within ⌈K / 100⌉ ticks: a
2,000-row parser re-key waits at most 20 ticks (100 minutes), and 10,000 rows
all changing key at once at most 100 ticks (about 8 hours 20 minutes). A page
with any conflict or failed batch never defers, so keys the pass cannot
retire, however many, never hold recognition back. The log line carries
counts only:

```json
{
  "event": "purchase_recognition",
  "scanned": 500,
  "recognized": 0,
  "revised": 0,
  "reanchored": 0,
  "retired": 0,
  "skipped": { "payment_type_unsupported": 12 },
  "conflicts": 0,
  "failed": 0,
  "deferred": false,
  "proposed": 3,
  "merged": 0,
  "linked": 0,
  "linkRefused": {},
  "linkUnchecked": 0,
  "groupsSkipped": 0
}
```

`conflicts` counts plans the stored state refused (a stale or replayed batch, a
held key, a refused transition such as a different kind for a held key),
`failed` counts batches D1 rejected with an error (nothing of them is written),
`deferred` marks a tick whose recognition waited because the retire pass
retired a whole full page, `proposed` counts new pending-to-posted candidates,
`merged` provider-linked pairs merged as rule decisions, `linked` the pairs the
pending-link rule merged, `linkRefused` the pairs it left to review per closed
reason (`pending_not_retired`, `posted_not_captured`, `facts_differ`,
`not_unique`, `recognition_pass_pending`, `reviewed`), `linkUnchecked` the
open equal-facts pairs past its check limit that it did not read, and
`groupsSkipped` the candidate groups too large to pair that tick.

The same counts, field for field, are recorded for every tick in
`processor_lane_ticks` (migration 0049) with the tick's start and end and its
outcome — `ran`, `skipped-by-flag` while the flag is off, or `failed` with a
safe code — for one day. `laneTicks` in the Processor's `/status` and
`/internal/health` shows the latest one, so whether the lane ran no longer has
to be read from Workers Logs ([operations.md](operations.md#lane-tick-records)).

### Flag, deploy and rollback

| Flag                           | Where                     | Default | Effect when on                                                                             |
| ------------------------------ | ------------------------- | ------- | ------------------------------------------------------------------------------------------ |
| `PURCHASE_RECOGNITION_ENABLED` | `services/processor` vars | `"0"`   | The `purchase_recognition` lane runs right after `card_settlement_auto` and writes events. |

`"1"` or `"true"` turns it on; any other value leaves the lane unrun and silent
in the log; its only write is then the `skipped-by-flag` tick record above.

1. The release applies CORE `0047` before the Workers.
2. Deploy `services/processor` with the flag `"0"`: the lane is skipped and
   logs nothing.
3. Set it to `"true"` (done on 2026-09-24): the backfill proceeds within the
   [bounds](#bounds), at most 100 events retired and at most 200 recognition
   writes per tick, so at most 300 event mutations.

Rollback: set the flag back to `"0"`. The lane stops and every row it wrote
stays. A wrong recognition is corrected by shipping a fixed policy whose sweep
appends revisions, never by a DELETE. Builds from before this change never
touch the 0047 tables.

Resolving relative labels (`relative-statement-period-v1`) needs no migration
and no re-parse. A live MyJCB recognition stored with a `NULL` period while its
current row carries `detailMonth-0` or `detailMonth-1` gets one `revise`
revision with the resolved period the next time the recognition pass reaches
its row (the cursor cycles through every current row, within the write
bound); its content digest is unchanged, and revision 1 keeps its `NULL`. An
event already retired keeps the period it had.

### Verified locally (synthetic data only)

- `services/processor`: `test/card-purchase.test.ts`, over the deployed Vpass
  and MyJCB parsers, the publication gate and the identity store on Miniflare
  D1. The flag off runs nothing. A posted Vpass single payment is one captured
  purchase with its rule decision, and a second sweep writes nothing. A re-fetch
  is no revision. A customized month (`bunkatsuYaku` `0`) becomes authorized
  events; its web capture retires them (no legs) and captures the posted rows
  only. MyJCB pending rows become authorized events, retired with no legs once
  the next unconfirmed ledger no longer shows them. MyJCB usage equal to payment
  is captured and the installment slice is skipped. Rows in the payment-type
  shapes production carries (the Vpass web code `１`, the customized `0`,
  MyJCB's `1回払` in the combined cell) are recognised, while another Vpass web
  code, a customized `1`, a blank, the old `1回払い` wording and a MyJCB
  installment are skipped with their reasons
  (`test/card-purchase-parser-shapes.test.ts` runs the same shapes through the
  deployed parsers, and `packages/domain/test/card-purchase.test.ts` the whole
  code table). An unpublished parse, an unidentified parse and a Vpass identity
  without the binding recognise nothing. A refund is its own event with no
  allocation. An account mapping change supersedes revision 1, which stays
  readable. A published replay re-anchors. The trigger refuses a second live
  holder and a duplicate batch writes nothing. A card ordinal change keeps the
  captured total. An accepted card settlement adds no purchase leg, and
  purchases have no cash leg. The write budget, the cursor wrap and the retire
  deferral hold; an exactly full last page wraps on the next tick, a row that
  becomes current below the cursor is reached after the wrap, and an overlapping
  tick's cursor move is kept. Keys the retire pass cannot retire never defer
  recognition. External ids and namespaces with slashes, plus signs, full-width,
  escaped and control characters give the same key in SQLite and in the writer,
  so every holder is found again. The log line carries counts only.
  `test/lanes.test.ts` pins the lane order.
- `services/processor`: `test/card-purchase-merge.test.ts`, on the same world
  (`test/card-purchase-world.ts`). The candidate pass writes each stage-B pair
  of recognised events once, cites rows canonically and stays within its
  budget, with stored pairs never taking it; two posted rows of one amount are
  two candidates and never merge; MyJCB pending and confirmed rows labelled
  only `detailMonth-N` meet by usage month, giving exactly one proposal for the
  matching pair and two `multiple_candidates` proposals for twins; a pair with
  a provider link id is accepted
  and merged as rule decisions (`authorized → unknown → captured`, the posted
  event superseded across ids, the captured total unchanged); a merged event
  is revised on an account correction, retired holding both keys when its
  posted row is gone and captured again when it reappears; a reviewed accept
  through the lifecycle on D1 merges, the lane then leaves the merged event
  alone, and a withdrawal splits it without a new proposal. The reconciliation
  lane and the purchase lane propose one Vpass pair and one MyJCB pair (an
  absolute payment month) once, under the same `rp_<digest>`, whichever runs
  first; a provider-linked pair the reconciliation lane accepted is merged
  once, with no second acceptance; the rule does not merge again a pair a
  reviewer split, nor merge a pair a reviewer rejected, even after a
  re-anchor makes it a new provider-linked proposal; and the stored pairs are
  looked up a bounded chunk at a time. `test/card-purchase-link-current.test.ts`
  checks that the reviewed-pair guard is keyed by the two events without
  table statistics, and `test/card-purchase-reviewed-pair.test.ts` that it
  reaches the verdict of its first text (frozen in
  `test/reviewed-pair-guard-legacy-sql.ts`) wherever a review wrote its triple.
  `test/reconciliation.test.ts` checks the canonical relation ends and
  proposal evidence. `test/card-purchase-merged-posted-gone.test.ts`: a MyJCB
  purchase on both ledgers, merged through a reviewed accept, whose confirmed
  row is then captured under another key while the pending capture stays
  current, is retired holding both keys and the replacement is the one
  captured event (the captured total counted the purchase twice before ADR
  0002's 2026-11-21 amendment); with no replacement it is in neither total
  until the link is withdrawn.
- `packages/storage-d1`: `test/card-purchase-links.test.ts` (merge and split
  batches on the full CORE: order, cross-id supersession, replay and stale
  batches writing nothing, a key held elsewhere, the one-live-holder trigger
  refusing a merge without its pointer, a split restoring both holders and a
  merge again after it, a merged event already retired splitting into two
  retired events, and the `proposal:` and `card-purchase:` revision
  subjects).
- `packages/domain`: `test/pending-posted-review.test.ts` (merge and split
  drafts, transitions, `conflicting_evidence`, the linked revision, what a
  review may do, the marker and canonical ends) and `test/reconcile.test.ts`
  (the stored digest of a known pair pinned, unchanged by the evidence no
  longer double-prefixing its refs).
- `packages/application`: `test/pending-posted-plan.test.ts` (plan, simulate,
  approve and commit of an accept, a reject and a withdrawal; pins; stale
  event revisions and proposals decided elsewhere writing nothing; agents
  refused; resends replaying the receipt; concurrent commit batches of one
  plan writing the review once, a resend of the operation and another
  operation both writing nothing; a bare `pending_to_posted` plan stored
  before the review existed refused at commit; every event of a page listing
  its own candidates next to a busy one) and
  `packages/observation-shared/test/card-purchase-candidates.test.ts` (the
  `candidates` wire shape, and the agent's shape without `actions` and
  `relation`).
- The agent read of the same page: `packages/application`
  `test/purchases-explain.test.ts` (the query's page with exactly the review
  affordances removed, the grant, scope and bound refusals reading nothing, no
  path writing) and `services/app` `test/purchases-explain.test.ts` (the same
  page over HTTP and MCP, the authorization order, absent while the capability
  is, every table and the source revision unchanged).
- `packages/read-model`: `test/card-purchase-keys.test.ts` (stale keys and the
  unrecognised count against current usage; a revision still holding one current
  deciding key is not stale; a merged revision whose posted row is gone is stale
  while its pending row is current) and `test/events.test.ts` (a
  purchase-recognition leg does not move the derived balance).

## Read side

`packages/read-model/src/events.ts` provides `createEventsReader(sql)`:

- `activity({ basis, offset })` — current event revisions with at least one leg
  on the requested basis, their legs, their live allocations, one total per
  (basis, unit), and `explanationRefs` running event → legs → allocations →
  source facts → raw locators. A (basis, unit) with a leg that is not exact
  keeps its total, unknown with that leg's status and reason (the first such
  leg by index), so an accepted card settlement lists its exact
  `cash-movement` total beside an `obligation-change` total that is `missing`
  with `statement_principal_and_fees_unknown`; it is never zero and never
  left out (INV05).
- `obligations({ offset })` — principal, live settlements, `settled`,
  `outstanding` (`principal − settled`, exact arithmetic), confirmed and
  projected fee totals kept apart, and the unresolved differences the
  settlements declared. When either side is not exact, `outstanding` is `null`
  with an `outstandingReasonCode`; it is never zero-filled (INV05). A fee
  total is `null` only when there is no such fee: a fee that is not exact, or
  in another unit than the principal, leaves it unknown with a reason (the
  fee's own status and reason, or a `conflict` with `unit_mismatch`).
- `reconciliationSignals({ subjectRefs })` — the latest published
  provider-reported balance beside the amount the adopted events'
  `cash-movement` legs imply, and their `difference` with reason codes
  (`snapshot_boundary_unknown`, `events_incomplete`, `timing_difference`,
  `fees_not_modelled`). It is a `difference` observation, never an adjustment
  entry, and nothing is written to make the two agree (root review 09 §4). Only
  `cash-movement` legs are read: until card purchase recognition, legs of every
  basis were summed together, which would have added a recognised purchase's
  `purchase-recognition` leg on `account:<card>` to that account's cash legs
  (two bases are never summed).

All arithmetic is done in `@kogane/domain` with exact decimals. No sum is
computed by casting a coefficient to a SQLite INTEGER.

### Knowledge selector

`packages/read-model/src/economic-selector.ts` (SQL) and
`packages/domain/src/knowledge-selector.ts` (pure) read what was adopted as
known at a cut of the commit log
([ADR 0058](adr/0058-knowledge-selector-and-reconstruction-adapter.md)). The
loader seeds on legs naming an account in either stored subject form
(`account:<id>` from the card purchase lane, the bare id from the settlement
writer, tolerated as 0044 tolerates it), closes over supersession and claim
holders (legacy purchase keys and accepted settlements through
`economic_revision_claims`), and reads seals, commits, times, effects and pinned
identity meanings by key. The selector decides supersession from the commit
log's `supersedes`, never from `superseded_by` or `created_at` alone; revisions
written before G1b, or by an older build without a commit, are
`knowledge_unlogged`, reported and never applied, until a logged revision
supersedes them (directly or at the end of a pre-log chain). Its only consumer
is the reconstructed-state query
(`packages/application/src/query/reconstructed-state.ts`), which
`GET /api/v2/reconstructed-state` and the agent tool
`kogane_reconstructed-state_read` reach through `readReconstructedState`
([reconstructed state](reconstructed-state.md#http-agent-tool-and-page)).
`reconciliationSignals` above is unchanged.

### HTTP

`services/app/src/events-api.ts` serves, behind the existing Access
gate and the GET-only boundary:

- `GET /api/v2/activity?basis=cash-movement|purchase-recognition|trade-date&offset=N`
- `GET /api/v2/activity?basis=…[&since=…][&before=…][&account=…][&source=…][&kind=…][&cursor=…]`
- `GET /api/v2/obligations?offset=N`

Both return the `Page<T>` envelope (`items`, `nextCursor`, `dataCoverage`) plus
`apiVersion: 2`, and activity also echoes the `basis` it was read on. Values are
`Quantity`-shaped (`unitRef` plus a decimal-v1 value state).

Activity takes filters
([ADR 0081, amendment of 2026-11-20](adr/0081-ui-parity-through-mcp.md#amendment-activity-filters-on-koganeeventsread-2026-11-20);
the inputs and refusals are in the [agent API](agent-api.md#ui-read-pages)):
when the revision was recorded (`since` inclusive, `before` exclusive), an
account a leg names (`account:<id>` or the bare id), the source of a capture a
parse run of its evidence was read from, and one event kind. Without one the
list is the shipped `activityEventsSql`, unchanged, paged by `offset`. With one,
`filteredActivityEventsSql` lists the same revisions in the same order,
narrowed, and pages by a keyset `cursor` bound to the basis and the filters.
Cost: a call walks at most 5,000 live revisions (`ACTIVITY_FILTER_WALK`) from
its key through `economic_event_revisions_current`, reading each walked
revision's legs, parse runs and captures by primary key, so it reads a fixed
number of rows whatever the store holds (15,003 to 35,005 rows by filter on
workerd's D1 with one evidence reference a revision; `source` reads a parse run
and a capture per reference it tests); a page may be short or empty and still
continue. The pages are not a snapshot: each call walks the revisions live when
it runs, after its key. The proof that it equals the shipped text narrowed in
memory (frozen text, random and scaled stores, plans without table statistics)
is listed in the amendment's verification.

The routes are served only when the `eventsV2` capability is true, which is
true when `economic_event_revisions` is present (`present === 1`) in the store
the Worker reads. Otherwise the paths 404 like any unknown route and
`/api/meta` reports `eventsV2: false`. `eventsV2` was added to
`ApiCapabilities`; both stored capability constants default it to `false` and
the server replaces it with what the store has. `EVENTS_V2_ENABLED` is not read.

An agent reads both routes through `kogane_events_read`
([agent API](agent-api.md#ui-read-pages)), which calls the routes' own
`readEventsRoute` and exists exactly where they do.

`services/app/src/card-purchases-api.ts` serves one more read, to an operator
only:

- `GET /api/v2/card-purchases?offset=N&period=YYYY-MM`, or
  `?eventId=<purchase_…|refund_…>` alone for one event;
- `GET /api/v2/card-purchases?view=cards&period=YYYY-MM` or
  `?view=cards&usageMonth=YYYY-MM`: the same whole-filter figures grouped by
  card, with each card's statements and settlement status and no per-event
  explanation (`queryCardPurchaseCards`,
  [ADR 0125](adr/0125-card-purchases-per-card-view.md),
  [agent API](agent-api.md#per-card-view-adr-0125)). `view=events` is the
  default; `usageMonth` outside `view=cards` and `view=lines`, an `offset` or
  `eventId` inside it, or not exactly one month is `400 invalid_query`, and a
  malformed month `400 invalid_period`;
- `GET /api/v2/card-purchases?view=lines&period=YYYY-MM` or
  `?view=lines&usageMonth=YYYY-MM`, optionally with `account`,
  `sort=date|amount` and the previous page's `cursor`: the same month's events
  as compact lines (date, amount, kind, state, counterparty, event id), at
  most 25 a page and within 7,168 bytes, sorted by date or by exact amount in
  the domain and paged by keyset (`queryCardPurchaseLines`,
  [ADR 0125, amendment](adr/0125-card-purchases-per-card-view.md#amendment-compact-purchase-lines-view-lines-2026-11-19),
  [agent API](agent-api.md#purchase-lines-adr-0125-amendment)). `account`,
  `sort` or `cursor` outside `view=lines`, an `offset` or `eventId` inside it,
  not exactly one month, a malformed value or another request's cursor is
  `400 invalid_query`.

It explains recognised card purchases
(`packages/application/src/query/card-purchases.ts`): per event, its state and
amount (an `unknown` event has none, and shows its last known amount beside
it), the provider rows behind it and whether the provider still displays them,
the statement it was posted to, the settlement review of that statement with
the bank debit it cites, the newest 20 revisions and `explanationRefs`. A
statement that cannot be shown is a reason, never a zero: `not_posted`,
`statement_not_collected` or `period_unrecognized`. The link from purchase to
statement is derived at read time from (resolved account, source, statement
period); no allocation is read or written for it
([card settlement review](card-settlements.md#purchase-explanation-chain)).

Each event also lists its `candidates` (at most 10, newest first): the
[pending-to-posted](#pending-to-posted-links) proposals that name one of its
provider rows, matched through the rows' recognition keys, with `proposal:<id>`
added to its `explanationRefs`. Proposals are selected per key (10 each), so a
busy month's pairs never crowd another event of the page out; among proposals
written in the same tick (a whole group's pairs usually are), the pair with a
provider link id, then with a date within the window, an equal amount and an
equal counterparty comes first, so the likely pair is not hidden behind
similar rows. A candidate carries the proposal's status and
decision count, the relation triple's latest status and row count, the rows'
own amounts and dates with the live event each is held by (and its revision),
the rationale and rejection codes, the review `actions` it allows now
(`accept`, `reject`, `withdraw`) with the `blockers` that prevent the others,
and the exact `relation` payload a review plans
(`packages/domain/src/pending-posted-review.ts` `pendingPostedReview` is the one
definition the page and the plan share).

`summary` covers every live event the filter selects, not only the page:
captured, authorized, captured refunds and authorized refunds per unit, with no
combined field, and a count of unresolved events. A filter of more than 10,000
live events is refused with `413 result_limit_exceeded`, the reader's answer for
a set too large to return complete ([read model](read-model.md)), rather than
partly summed; a statement period narrows it. The provider statement totals are
listed beside the figures and are never subtracted from or compared with them,
and `settlementAddsPurchaseExpense` is `false`. `coverage` says the list is not
a complete transaction history, says no refund is allocated to a purchase
(`refundsAllocated: false`: nothing plans or writes `card-refund.allocate`,
[above](#review-commands-for-purchases-migration-0051), so a refund is summed
apart and never subtracted from a purchase, as the page says beside each
refund), names the excluded shapes, and counts the current provider rows no live
event holds, across every statement month whatever the filter.
`unrecognizedReasons` splits that count per source and closed reason: each such
row is classified when the page is read by `classifyCardUsage`, the writer's own
rule, through the same row-to-fact mapping
(`packages/application/src/card-usage-fact.ts`), so the page reports the reason
the writer skips it. A reason is one of `CARD_USAGE_EXCLUSIONS`, or
`recognition_pending` for a row the rule accepts that no live revision holds yet
(the writer has not reached it in its cursor cycle, or its write conflicted).
Only reasons some row has are listed, Vpass before MyJCB, each in the closed
order of `CARD_USAGE_UNRECOGNIZED_REASONS`
(`packages/domain/src/card-purchase.ts`). No reason is stored: there is no
per-row skip table and no migration, and a reason is always the current rule's.
At most 1,000 rows (`CARD_PURCHASE_UNRECOGNIZED_LIMIT`, lowest observation id
first) are classified per request; beyond that the total stays exact, `complete`
is `false` and the counts add up to less than it (INV05: a partial count says
so, never scaled or zero). The response carries counts and codes only.
Installments, revolving and bonus payments stay `payment_type_unsupported`
([ADR 0004](adr/0004-payment-type-shapes-from-evidence.md)); the breakdown
changes no recognition ([#547](https://github.com/risu729/kogane/issues/547),
2026-11-07). All figures are exact decimals added in `@kogane/domain`.

Cost per request: one selection of the filter's live events that carries only
what the figures, the order and the statement links read (a few hundred bytes
per event; evidence, facts and history are read for the page's 50 events only),
one statement query and one settlement query over the (account, source, period)
keys of those events, and one pass of the shared current card usage query
(`packages/read-model/src/card-usage.ts`) for the `current` flags and the
unrecognised rows, which come back whole (up to the bound) for their reasons.
That pass reads every current Vpass/MyJCB capture and dominates the cost.
Returning the unrecognised rows whole instead of only counting them added about
45 ms on the full-scale store of [read model: cost](read-model.md#cost) (10,869
current rows, 4,268 unrecognised: 344 → 389 ms median for the pass on
`bun:sqlite`); production had 298 current rows, 6 of them unrecognised
(read-only count, 2026-11-07 04:10 UTC). Earlier measurement: on a synthetic
store of about 34,000 usage observations (180 days of daily captures) and 8,200
live events, the unfiltered first page took about 0.4 s in `bun:sqlite`, of
which the usage pass was about 0.3 s and the selection about 0.04 s. The pass is
proven equal to the one shipped before #1020 (frozen in
`packages/application/test/card-purchase-current-legacy-sql.ts`) for the page's
current keys and the unrecognised count: on the random stores of
`packages/read-model/test/card-usage-random-store.ts`
(`card-purchase-current.test.ts`, which also checks the returned unrecognised
rows are exactly the first ones by observation id up to each bound) and on the
scaled store without table statistics (`card-purchase-scale.test.ts`, with the
plan check). The candidates add two queries: one pass over the stage-B
`pending_to_posted` proposals, re-deriving each target's recognition key by
primary-key lookups
(`packages/application/src/query/card-purchase-candidates.ts`), and one lookup
of the page's relation triples. The first page of the whole list also reads the
[notices](#uses-only-a-mail-reports) of 90 days and, when there is one, the
names of the Vpass cards.

The route needs a human principal with `interpretation.accept` (the card
settlement review's guard), is GET-only, and answers 404 unless the 0047 table
and views and the 0182 table exist (`present === 4`). `/api/meta` advertises the
same fact as `cardPurchaseRecognition`, which both stored capability constants
default to `false`. It writes nothing.

An agent reads the same page through the agent API instead:
`POST /api/agent/v1/purchases.explain`, or the MCP tool
`kogane_purchases_explain`, with `{period?, eventId?, offset?}`
([agent API](agent-api.md#card-purchase-explanation); `view: cards` and
`view: lines` are the per-card and line answers above). It is served exactly
while `cardPurchaseRecognition` is, calls the same `queryCardPurchases`, and
returns its page as `data`, figures, coverage, chain and `explanationRefs`
unchanged, with each candidate's `actions` and `relation` removed: an agent
sees which links are proposed and why, and every review stays with the
operator. It needs `records.read` over `"*"` sources and accounts, which
every proved caller holds since ADR 0084 (the page cannot yet be recomputed
inside a narrower scope, so a narrower grant would be refused), the
10,000-event bound is `413 budget_exceeded` there, and it writes nothing
either.

#### Uses only a mail reports

`notices` holds the uses that SMBC Card or JCB mailed and no statement row shows
yet ([ADR 0159](adr/0159-card-use-notice-mails.md)). Only the first page of the
whole list has it; with a `period`, an `eventId` or an `offset` it is `null`. It
is never part of `summary`, `coverage` or an event.

- `items`: at most 50, newest first. Each has the stored mail (`artifactId`),
  the card's account or `null`, the card name and shop as printed, the day and
  minute, the authorized amount, and `outsideSubtotal`: `null`, `card_unknown`,
  `other_currency` or `not_listed_in_14_days`.
- `count` and `subtotal`: every such use of the last 90 days (`since`), and the
  yen amount of those with `outsideSubtotal: null`.
- `hidden`: how many notices of those days are not listed because the statement
  shows the use (`onStatement`), a cancellation removed it (`cancelled`), or it
  is in another currency and 14 days have passed (`otherCurrency`); and the
  cancellations and returns that removed nothing (`unpairedReversals`).

`cardUseNoticeList` (`packages/domain/src/card-use-notice-view.ts`) decides all
of it when the page is read, from the published notices
(`CARD_USE_NOTICES_SQL`), the collected cards (`readVpassCardNames`,
`readMyJcbCards`) and their current rows, which the usage pass above returns as
well when there is a notice. More than 1,000 notices in the window are refused
like too many events.

## Flags

| Flag                     | Where                     | Default | Effect when on                                                                                                                                                             |
| ------------------------ | ------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RECONCILIATION_ENABLED` | `services/processor` vars | `"0"`   | The scheduled reconciliation, card-debit-account and card-settlement lanes run (the settlement acceptance rule included), and the own-transfer and securities trade rules. |

With `RECONCILIATION_ENABLED` off, `reconciliation_sweep`,
`card_debit_account_sweep`, `card_settlement_sweep`, `card_settlement_auto`,
`own_transfer_auto` and `securities_trade_auto` are not run. Each records
a `skipped-by-flag` tick (`processor_lane_ticks`, one day kept;
[processor.md §6.1](processor.md#61-tick-records)). The browser still serves the
event routes when `economic_event_revisions` is present (`present === 1`), the
card-purchase route when the CORE 0047 table and views and the CORE 0182 table
are present (`present === 4`), and the card-settlement routes when the two
settlement views are present (`present === 2`). `EVENTS_V2_ENABLED` is not read.

## Deploy order and rollback

The original component migration/activation sequence below is historical.
Current releases follow [rollout controls](rollout.md#4-deployment-order);
rollback targets must satisfy its current schema/resource/alarm floor.
Component-level compatibility with an old schema does not authorize an old
production Worker rollback.

1. Apply migration `0032_economic_events.sql` (schema; additive, writes no rows)
   and `0048_reconciliation_scan_cursor.sql` (the sweep's scan cursor and the
   `(kind, stage)` proposal index; additive, writes no rows).
2. Deploy `services/processor` with `RECONCILIATION_ENABLED="0"`;
   turn it on when the candidates should start being produced.
3. Deploy `services/app` with `EVENTS_V2_ENABLED="0"`; turn it on
   to expose the read routes. That is what this activation did. The App
   does not read `EVENTS_V2_ENABLED` now.

Current rollback: set Processor `RECONCILIATION_ENABLED` to `"0"`. The
`reconciliation_sweep`, `card_debit_account_sweep`, `card_settlement_sweep`,
`card_settlement_auto`, `own_transfer_auto` and `securities_trade_auto` lanes
stop. The read routes stay
while the tables exist. The tables stay. A build that predates this change never
reads or writes the new tables, so it rolls back cleanly with the schema in
place. Rows are never deleted to undo a decision — a new revision is appended
instead.

## Bounds

The sweep pages through each slice with a scan cursor, one row per slice in
`reconciliation_scan_cursor` (CORE `0048`, operational progress and not
evidence), so every published row is visited however large a slice grows.
Before the cursor it re-read the same first 1,000 rows of each slice (by source
account, then observation id) every tick, and rows past them were never paired.
Per slice, one tick:

1. reads at most 1,000 published rows after the cursor, by observation id
   (`SCAN_LIMIT`); stage-A-only pages admit provider-origin ids through the
   partial index before paging, while stage B uses the original page;
2. counts the published rows of every group (source account, statement period;
   for MyJCB the payment month its label resolves to) those rows belong to, when
   a row is one the slice's stages can pair (`pairable`: any comparable row
   under stage B, only a row with a provider-issued id under stage A alone, so
   none for the deployed Vpass and MyJCB slices), in one pass that also names
   the rows of each group of at most 200 rows; skips a larger group
   (`GROUP_LIMIT`, counted in `groupsSkipped`), and reads the others whole by
   row id, at most 2,000 rows in all (`GROUP_READ_LIMIT`; the page's first group
   to pair is always read, so a deferred group never keeps the cursor where it
   is), so a pair is found whichever pages its two rows fall on. A group that
   does not fit waits for the next tick (`groupsDeferred`) and the cursor stops
   before its first row;
3. runs the slice's stages over each group read, looks the candidates'
   digests up 1,000 at a time (`LOOKUP_CHUNK`, about 67 KB of bound JSON) and
   writes only the proposals not stored yet, in batches of 100
   (`WRITE_BATCH`), at most 500 new proposals per tick over every slice
   (`WRITE_LIMIT`). A stored proposal, open or decided, is never sent again and
   takes no write budget; before, every sweep re-sent an insert for every
   candidate it computed;
4. moves the cursor past the page, and back to 0 after the last page (an
   exactly full last page wraps on the next tick, whose page is empty). While
   new proposals of the page are left for the write budget the cursor stays on
   the page, and the next tick writes the rest. The update is conditional on
   the value this tick read, so an overlapping tick never pulls it back.

A batch D1 rejects writes nothing and is counted in `failed`. While the page is
held, the next tick sends its pairs again; a tick in which D1 rejected every
batch it sent does not hold the page, so a rejection that repeats cannot keep
the slice on one page, and those pairs are retried on the next cycle, as are the
rejected pairs of a page the cursor has left. The log line carries counts only,
no amount, account label, provider text or row id:

```json
{
  "event": "reconciliation_sweep",
  "slices": 2,
  "scanned": 1000,
  "groups": 4,
  "groupsSkipped": 0,
  "groupsDeferred": 0,
  "proposed": 12,
  "known": 11,
  "written": 1,
  "failed": 0,
  "autoAccepted": 0
}
```

`proposed` counts the candidates the matcher produced for the groups read,
`known` those already stored. One API page is 200 rows.

Cost, measured by `services/processor/test/reconciliation-coverage.test.ts` on
the scaled store of [the read model's measurement](read-model.md#cost)
(`KOGANE_RECONCILIATION_SCALE=full`: 268,573 observations, 220,309 published
Vpass rows after 180 daily captures; `bun:sqlite`, no table statistics). The
fixture builds 268,573 observations today (`scaledStore(FULL_SCALE).counts`,
checked 2026-09-26); the read model's page quotes 268,575 from its own earlier
run, which was not repeated here. With stage B (the slices until 2026-09-26),
ten ticks read 2,000 rows each and took 2.6 s per tick; they paired 34 groups
and skipped 146 with more than 200 published rows, because every capture of a
month counts, and proposed 1,380 candidates (one per pair of captures of a
purchase). With the stage-A-only slices as deployed on 2026-09-26, before
migration 0064, the same ten ticks read the same pages, 2,000 rows each, in 0.43
s per tick, and read no group, look up no digest and write nothing: no Vpass or
MyJCB row carries a provider-issued id. These figures are what the test prints
in that mode; it asserts none of them. On the CI store (2,070 published Vpass
rows after 21 daily captures, near production's 3,300) a one-off local run of
the same measurement, which the test neither prints nor asserts, gave one cycle
of three ticks either way (4,521 rows read): 74 ms per tick with stage B (33
groups paired, 17 skipped, 228 candidates) and 50 ms without (no group, no
candidate). Built capture by capture with both lanes after each day, as
production runs them, that store gave the lane's stage B 292 proposals over its
history against the candidate pass's 26, one per purchase pair (119 against 10
since the 2026-12-11 stage B filter)
([where stage B runs](#matching-stages)). Those historical measurements predate
the indexed stage-A page: migration 0064 removes the fingerprint-only page walk.
`reconciliation-cost.test.ts` measures the new path on a scaled complete schema
and compares full-cycle proposals with frozen shipped SQL on random stores;
[ADR 0037](adr/0037-reconciliation-purchase-cost.md) records its local
measurements and their limits.

## Verified locally (synthetic data only)

Every fixture publishes its successful parse runs through the projection the way
the writer does, because an unadopted `ok` run is current for no reader since
migration 0026.

- `packages/domain`: `test/events.test.ts` (SC02 net 97,000 and purchase cost
  3,000 with five observations; SC03 1,234 captured, 834 net, unknown-parent
  refund unallocated, over-refund exception, vanished pending inferring nothing;
  SC04 8,000 remaining with fee 100 confirmed against 200 planned; SC05
  cross-unit legs never zero-forced, effective rate 95, explicit fee 5 AUD,
  2,000 JPY reference difference as an estimate, unconfirmed arrival not a
  credited transfer; SC10 10,000 / 300 / 9,700 with payout and bank credit as
  two evidences of one settlement; conservation, fills and state machines) and
  `test/reconcile.test.ts` (stage A/B/C, UC23 candidate-only, ambiguity,
  namespace scoping, the auto-acceptance invariant, collector fingerprints
  pairing nothing, the stage B window with UC13/SC03/UC23 cases, and the
  proposal identity pinned for the pairs still proposed).
- `packages/read-model`: `test/events.test.ts` (both bases, explanation chain to
  the raw locator, outstanding 8,000 from settlements, non-exact principal left
  unknown, provider-against-derived difference with reasons, a wrong merge
  undone by a new revision with the old revision retained, double allocation
  rejected, append-only triggers).
- `services/processor`: `test/reconciliation.test.ts` (the deployed Vpass
  and MyJCB slices running stage A only: a pending/posted pair reads no group
  and writes nothing while a proposal stored by the earlier stage B stays as
  it was, and a Vpass row with a provider-issued id still pairs under stage A;
  the stage B machinery below runs through the same slices with stage B named:
  the Vpass slice, idempotent re-runs, unpublished parses producing nothing, two
  same-amount candidates never merged, acceptance and rejection through the
  decision log with resend and conflicts, the provider-link auto-acceptance path
  on a synthetic source, the scheduled lane off by default, and migration 0032
  on 0017–0035 with seeded rows including its closed enums and append-only
  triggers; MyJCB ledgers seeded through the deployed parser: a `1,200円` pair,
  an installment slice never compared, same-amount twins, re-runs and a decided
  proposal writing nothing, a `detailMonth-0` row pairing with the
  `detailMonth-1` row its months resolve to, the same label in another cycle
  and an unplaced `detailMonth-2` row pairing nothing, and a re-captured
  confirmed row kept out of stage A; two captures of the synthetic Vpass
  fixture parsed by the deployed 1.2.0 parser writing no stage A proposal and
  a synthetic provider row id still paired; a slice of several pages visited
  in full and wrapped, an overlapping tick never pulling the cursor back, a
  deferred group, the write budget holding the cursor on its page and a tick
  whose every batch D1 rejected not holding it, the digest lookup's chunk
  boundary, a stored proposal sending no statement and a decided one never
  proposed again, and only the in-window posted row proposed),
  `test/reconciliation-coverage.test.ts` (on the scaled card store built
  capture by capture with both lanes after each day, every stage B proposal
  the lane made is the candidate pass's own, another capture of one of its
  pairs, a refund against a purchase, or a row the purchase lane does not
  recognise, in the counts [above](#matching-stages); the deployed lane then
  reads its pages and nothing else),
  `test/card-purchase-relative-period.test.ts` (a `detailMonth-1` row's stored
  period is its statement's from the same capture and the explanation links
  them; `detailMonth-0` stores its resolved month and a confirmed
  `detailMonth-2` capture is not current, while the same page recorded by its
  month is; a recognition stored without a period is revised with the resolved
  one, append-only; a pending row pairs with its posted row by usage month and
  claims one statement only when both resolve to it),
  `test/myjcb-statement-identity.test.ts` (a statement moving from position 1
  to 3 keeps its events with no retire or recognition, a pending row becomes
  authorized and then captured once, and a statement captured under
  `detailMonth-1` moves to its named key once, never counted twice) and
  `test/card-purchase-parser-shapes.test.ts` (recognition and the matching
  guard never disagree on a parsed MyJCB row).
- `services/app`: `test/events-api.test.ts` (capability gate, Access
  gate, GET-only, both routes, query validation) plus the pre-existing suites.

Not verified: production data, and the behaviour of concurrent acceptances from
several Workers (the operation ledger and the proposal-resolution trigger are
the arbiter; see the tests).

## Statement settlement review

[Card statement settlement review](card-settlements.md) implements
operator-approved Vpass/MyJCB-to-bank payment correspondence, with two bank
adapters: SMBC and, since migration 0052, SBI Shinsei
([bank adapters](card-settlements.md#bank-adapters),
[ADR 0018](adr/0018-sbi-shinsei-bank-debit-adapter.md)). Each admits only
rows with a provider row id and the provider's own debit direction, and one
provider id is one payment however often it is re-observed; Mizuho and Sony
Bank, whose ids are fingerprints, are not adapters. Its append-only
candidate decisions pin published source revisions, ownership evidence and
exclusive payment allocation, with an approved withdrawal path. Acceptance
records the observed cash effect and keeps principal/fee decomposition unknown;
a statement total is not turned into an invented obligation principal.
A card provider's own statement of the debit account is recorded beside each
MyJCB candidate as evidence only, proposal-only: the `card_debit_account_sweep`
lane reads it from the stored MyJCB pages and the settlement sweep attaches
what it says to the candidate, which the review shows
([provider-stated debit accounts](card-settlements.md#provider-stated-debit-accounts),
[ADR 0032](adr/0032-provider-stated-debit-accounts.md)). Vpass has no reader.

The confirmation flow uses `card-settlement.accept`, `card-settlement.reject`
and `card-settlement.withdraw`. The last withdraws a judgement, not funds. All
effects, receipt reservation and approval consumption share one guarded batch.
Original source observations and historical decisions are preserved. Since G1b
an acceptance and a withdrawal are writers of the
[common consumption guard](#common-consumption-guard-migration-0070): an
acceptance claims its bank debit in book `cash-movement` under the debit's alias
class, after admitting the debit's identity (SMBC debits are admitted; an SBI
Shinsei debit is admitted when a 0.1.3 run stored it and refused with
`identity_origin_unrecorded` when a 0.1.2 run did, and stays refused; once the
repair lane has re-parsed a capture under 0.1.3, its 0.1.3 rows are admissible
instead), and is refused while another writer holds the debit's key or alias
class (`claim_available`); a withdrawal releases the claim. The event revision
cites its statement and bank rows as `SourceFactRef` objects.

A statement is paired with one debit of equal amount only. A statement two
debits pay together, or one debit pays in part, gets no candidate and no
reason from the sweep. The pure planner of
[ADR 0074](adr/0074-card-statement-allocation-planner.md)
([card settlements](card-settlements.md#multiple-debits-and-partial-payments-adr-0074))
states those cases in closed codes. Only the read-only review of statements
without a candidate shows its answer; no lane, table or writer uses it, so a
multi-debit statement still cannot be accepted, and partial payments and
refunds against a statement have no model.

## My Digital Connect purchase evidence

[ADR 0148](adr/0148-mufg-card.md) adds confirmed usage, and since
2026-12-29 the usage of the unconfirmed month, to the
unsupported card purchases in registry v7. Both state the same purchase, and
Transactions lists only one of them
([read model](read-model.md)). A line counts one payment, or says no
count (`paymentCount` is `null`). Two equal rows at the same
shop on the same day remain distinct inside one capture. The occurrence
counter proves no cross-source identity. Neither the item nor the payment
date authorizes a settlement or a second purchase through Money Forward.
