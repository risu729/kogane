# Balance read model

The latest-balance list is served from a projection that is built once per
input context, not re-grouped on every request (design review D10/D11,
architecture addendum A07). This document is the contract: what the
projection is built from, how a measurement gets its adopted state, what the
API returns, what a cursor means, and how to deploy and roll it back.

Everything below was exercised locally against synthetic fixtures. Nothing
here is a claim about production data or production performance.

## Why

The old `/api/balances` fetched the complete bounded candidate set (up to
5,000 rows), grouped duplicate witnesses, classified every row and only then
cut a 500-row window — on every request, for every page. Two consequences the
review named:

- the work before the limit grows with the store, not with the page;
- new evidence or a mapping correction between two pages changes what an
  offset points at and which rows belong to which group.

The fix is not a bigger limit. It is a projection that can be rebuilt from a
declared input context, plus paging that is fixed to one build of it.

## What is built

READ baseline `0001` holds the following derived tables. They are deletable and
rebuildable; no Layer A or Layer B row is touched, and a wrong projection is
repaired by building a new snapshot, never by deleting an observation.

| Table                        | What it holds                                                                                                                                                                                                                  |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `balance_read_snapshots`     | One build. `snapshot_id` is the digest of its fixed input and build; `status` moves `building` → `complete` → `retired` and never back. Migration 0038 adds its input digest, revision, epoch, read instance and writer fence. |
| `current_balance_projection` | One candidate measurement per row: its scope, quantity, metric, adopted state, reason code, temporal reference, freshness and a dense `row_seq`.                                                                               |
| `scope_relations`            | Typed relations between measurement scopes (`same`/`disjoint`/`subset`/`overlaps`/`unknown`) with the decision that produced each one.                                                                                         |
| `balance_snapshot_pointer`   | Migration 0038: which complete snapshot the read model publishes, and the revision that snapshot was last verified against. It switches in the same batch that seals a build, and never moves to an older revision.            |

The projection lives exclusively in the separate READ database. Migration 0042
removes its former CORE tables. The READ baseline adds snapshot-scoped
relations, writer fencing and captured CORE references; the contract is in
[The READ database](read-model-d1.md). No flag restores the CORE target.

## How a row gets its state

`packages/read-model/src/balance-projection.ts` is pure and does addendum 05
§5 step 1 (which candidates belong to the target). Steps 2–7 are performed by
`selectAdoptedSet` in `packages/domain`, unchanged.

1. **Candidates.** One latest-balance query returns the union of the unfiltered
   list and both measure views, with flags to select each view. With more than
   5,000 candidates the job seals nothing and `/api/balances` keeps answering
   413. Each candidate has a scope key, unique within a snapshot
   (`scopeKeyFor` in `services/processor/src/balance-projection-job.ts`):
   source, dataset, parser family, provider account, provider metric and unit. A
   statement-month total adds its statement month (`statementMonthKey` in
   `packages/read-model/src/balance-projection.ts`). The only such family is
   MyJCB's past-month payment amounts (`STATEMENT_MONTH_TOTAL` in
   `packages/read-model/src/scope.ts`, the family the request-time summaries
   view keeps every row of). Its month is the row's `as_of`, the absolute
   `YYYY-MM` the provider's label gives; a row whose label names no absolute
   month (the relative `detailMonth-N` fallback, which leaves `as_of` empty) is
   keyed by its own observation id. Every such key also ends with the
   observation id, so two items of one capture that name the same month stay two
   rows. Every other key is unchanged. Without the month, every month of a card
   had one key and the build kept the oldest, so the summaries view served from
   the projection showed one month where the request-time list showed all, and
   the unfiltered list showed none
   ([ADR 0001's amendment of 2026-12-01](adr/0001-domain-axes.md#amendment-2026-12-01-each-statement-month-is-its-own-measurement)).

   The Vpass and MyJCB bill adapters keep one latest total. Within the latest
   payment month, the [newest capture](card-settlements.md#a-statements-capture)
   wins even if an earlier capture was published last. The memo uses the row
   with the greatest current date to identify that month, then checks only
   captures at or after that row's capture time. A correction can move the
   payment day earlier. Release `balance-projection-v4` forces a new
   capture on the next enabled tick even when the source revision stays put
   ([ADR 0001](adr/0001-domain-axes.md#amendment-2026-12-28-statement-replay-order)).

   Mobile Suica SF takes the last movement of the newest capture on the
   last posted day. Release `balance-projection-v5` rebuilds this selection
   even on unchanged evidence
   ([ADR 0104](adr/0104-mobile-suica-retained-history.md#amendment-2026-12-29-suica-balance-replay-order)).

2. **Witness bundling.** `projectBalanceRows` from
   `packages/observation-shared/src/balance-semantics.ts`, unchanged. The
   strict rule (identical provider minor units _and_ identical raw text, one
   identified product, one parse) is neither relaxed nor duplicated here.
   Disagreeing evidence stays a conflict and is never collapsed.

3. **Targets.** `(metricId, unit)` from the versioned metric registry. A
   metric the registry does not know is targeted per provider metric: unknown
   meanings are stored and displayed but never pooled with each other. A
   statement-month total's target also holds its statement month (the same
   `statementMonthKey` as its scope key), so each month's total is its own
   fact: the months of one card never contend, and none reads as `conflict`
   because another month exists. Two witnesses of one month share a target
   and contend as before, and so do two cards' totals for the same month
   (identity marks each MyJCB connection root `aggregate`, so under the
   disjointness policy below both stay `unresolved`/`overlap_unknown`).
   The rule came with projection release `balance-projection-v2`, part of the
   build digest and the input manifest, so the first Processor tick after a
   deploy builds and publishes a new snapshot without an operator step.

4. **Relations.** Adopted `entity_relations` become scope relations:
   `same_account` → `same`, `connection_contains` / `account_has_pocket` /
   `statement_covers` → `subset`. A _proposed_ relation contributes nothing,
   which is why SC06 stays an unknown overlap: knowing the connection never
   establishes which terminal account a line belongs to. A relation's
   decisions are append-only rows, so the build reads one row per triple
   (kind, `from_ref`, `to_ref`): its newest decision (`accepted`, `rejected`
   or `released`) by `created_at` and then `id`, newest first, or, for a
   triple with no decision, its newest proposal (`projectionRelationsSql` in
   `packages/read-model/src/balance-projection-sql.ts`;
   [ADR 0001's amendment](adr/0001-domain-axes.md#amendment-2026-11-06-a-relation-triples-status-is-its-newest-decision)).
   A `relation.reject` after a `relation.accept` withdraws the acceptance, a
   later acceptance overrides an earlier rejection, and a later proposal
   changes nothing. The validity window (`valid_from`, `valid_to`) is not
   read.
   Adoption reads `same` as an equivalence: two scopes each accepted as the
   same account as a third are one measurement with it, so at most one of
   the three is adopted whatever order the candidates come in, even when
   the disjointness policy below declares the first two apart (two lines of
   one source); a pair that is both accepted `same` and policy-disjoint
   still reads unknown (scope
   relation release `scope-relations-v3`,
   [ADR 0001's amendment of 2026-11-18](adr/0001-domain-axes.md#amendment-2026-11-18-same-is-an-equivalence-in-adoption)).

5. **Disjointness policy** (`distinct-identified-accounts-v4`). Within one
   source, two distinct non-aggregate scopes are disjoint, because the provider
   listed them as separate accounts, unless identity has not organized one of
   them yet (its subject is `source-local:`): that row may be a second route to
   an organized account, so its overlap stays unknown, and at equal rank it
   holds back that source's other rows of the same metric and unit until
   identity organizes it
   ([ADR 0093's amendment of 2026-12-04](adr/0093-direct-bank-deposit-disjointness.md#amendment-2026-12-04-an-unorganized-subject-is-not-listed-apart)).
   Across sources, identified accounts are disjoint. Also, rank-zero readings
   resolved by the metric registry to `deposit.balance` at different listed
   institutions (SBI Shinsei, SMBC and Mizuho) are disjoint when neither scope
   is aggregate or unresolved. Unknown sources and lower-authority routes do not
   qualify. The list is based on each bank's own deposit readings, not legacy
   balance labels; Sony transaction balances and Prestia term-deposit principals
   are other metrics. No identity mapping is changed
   ([ADR 0093](adr/0093-direct-bank-deposit-disjointness.md)). None of these
   rules applies to two scopes whose current account mappings
   (`account_mappings.account_id`, read by the build as each candidate's
   `accountEntity`) name one account entity: their overlap stays unknown, so
   step 7 leaves the worse-ranked side unresolved, or both sides at equal rank,
   with `account_entity_shared` instead of `overlap_unknown`. Nor do they apply
   to two scopes that accepted decisions and those mappings force to overlap,
   with a mapped scope on the way, so a decision cannot carry a shared entity
   past the policy. The build reads scopes as non-empty sets: an accepted `same`
   makes two equal, a containment makes its part a subset, and two references of
   one entity are read as equal. Two scopes are forced to overlap exactly when
   some scope lies at or below both (two pockets of one account are not), and
   the policy withholds disjointness when a scope mapped to an entity lies on
   the way up from that scope to one of the two. Every accepted decision is
   read, through scopes outside the target too, and a scope's entities come from
   its candidates in every target. A pair a decision relates directly is read
   against its own entities. A forced overlap with no mapped scope on the way
   keeps the v2 answer, and a scope known only from a decision carries no entity
   (the ADR's open limits). The entity is then shown and not counted until a
   decision accepts the two references as `same_account` (one is adopted, the
   other is `duplicate_evidence`) or a mapping revision separates them
   ([ADR 0001's amendment of 2026-11-20](adr/0001-domain-axes.md#amendment-2026-11-20-two-references-of-one-account-entity-are-not-disjoint)).
   Version 2 declared such pairs disjoint and adopted both. The second rule is
   not limited to shared entities: every subject keyed by its reference
   (`source_account:<reference>`) has a current mapping, so in practice it
   withholds disjointness from every pair of such subjects that accepted
   decisions alone force to overlap without relating them directly (a
   sub-account accepted as a part of two accounts, say), shared entity or not.
   v2 declared such a pair disjoint and adopted both, counting the common part
   twice. Its unknown overlap keeps `overlap_unknown` (`account_entity_shared`
   names only a contender that shares the entity, or whose overlap the mapping
   and not decisions alone forces), and the whole amount of each unresolved side
   leaves the subtotal. A decision between the pair itself does not clear it
   while the two keep entities of their own (it contradicts the policy and
   degrades to unknown, as under v2); revising a decision that forces the
   overlap does.

6. **Authority.** `packages/read-model/src/authority.ts`
   (`source-authority-v15`, [ADR 0161](adr/0161-sumishin-sbi-bank-deposit.md),
   v14 in [ADR 0153](adr/0153-smart-ex-points.md), v13 in
   [ADR 0151](adr/0151-jmb-mileage-balance.md), v12 in
   [ADR 0149](adr/0149-mercari-sales-history.md), v11 in
   [ADR 0148](adr/0148-mufg-card.md), v10 in
   [ADR 0147](adr/0147-moppy-balance.md), v9 in
   [ADR 0146](adr/0146-ponta-balance.md), v8 in
   [ADR 0145](adr/0145-wester-points-balance.md), v7 in
   [ADR 0144](adr/0144-yodobashi-gold-point.md), v6 in
   [ADR 0143](adr/0143-d-point-observations.md), v5 in
   [ADR 0142](adr/0142-recruit-point-balances.md), v4 in
   [ADR 0141](adr/0141-epos-inquiry-observations.md), v3 in
   [ADR 0042](adr/0042-prestia-bank-worker.md), v2 in
   [ADR 0015](adr/0015-source-authority-v2.md)) supplies the caller policy
   `selectAdoptedSet` takes. It names sources by CORE `sources.id`:

   | Rank | Class      | Sources                                                                                                                                                                                                                                                                                                             |
   | ---- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | 0    | direct     | `d-point`, `epos`, `global-pass`, `prestia`, `jal`, `mercari-family`, `mizuho-bank`, `mobile-suica`, `moppy`, `mufg-card`, `myjcb`, `ponta`, `recruit-point`, `sbi-securities`, `sbi-shinsei-bank`, `sbi-vc-trade`, `smart-ex`, `smbc-bank`, `sony-bank`, `st-george`, `sumishin-sbi-bank`, `v-point`, `v-point-pay`, `vpass`, `wester`, `yodobashi` |
   | 1    | aggregator | `moneyforward-me`                                                                                                                                                                                                                                                                                                   |
   | 2    | unreviewed | every other source id                                                                                                                                                                                                                                                                                               |

   A rank never establishes that two scopes are the same measurement; it only
   decides which side of an unproven overlap stays adopted, and equal ranks
   leave both sides unresolved. A test refuses a policy id that the CORE
   migrations do not seed and a collector source that ranks `unreviewed`, except
   `card-use-notice`, which reports no holdings. MoneyForward's only balance
   parser, `moneyforward-detail-balances`
   ([ADR 0103](adr/0103-moneyforward-detail-measures.md)), emits non-additive
   `moneyforward.reported-*` metrics that no direct source shares, so its
   candidates never compete with a direct source for one target and never join
   the known-assets subtotal; its rank takes effect only once a MoneyForward
   balance metric shares a target with one
   ([audit](account-connections.md#double-counting-audit-2026-11-08)).

### States and reason codes

| State        | Meaning                                                                                                                                                                                                                                 |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `adopted`    | In the adopted set for its metric and unit.                                                                                                                                                                                             |
| `excluded`   | Another record explains the same scope (`covered_by_breakdown`, `covered_by_total`, `duplicate_evidence`, `metric_mismatch`, `unit_mismatch`, `conflict_resolved_by_rank`).                                                             |
| `unresolved` | Neither adopted nor excluded (`overlap_unknown`, `account_entity_shared`, `overlap_declared`, `total_breakdown_mismatch`, `value_not_exact`, `coverage_partial`, `coverage_unknown`, `ownership_unknown`, `adoption_target_oversized`). |
| `conflict`   | Evidence of one measurement disagrees (`witness_value_conflict`, `conflicting_evidence`).                                                                                                                                               |
| `stale`      | The newest published attempt over the same source, dataset and fetch unit did not re-observe this scope. The row is kept and the failure is reported next to it (SC15, AT61, AT62).                                                     |

Freshness is recorded separately (`current` / `stale` / `unknown`) with the
`snapshotEligibility` reason code of the failing claim, so "we could not
observe" is never rendered as "the balance is gone". The attempt compared is the
newest published coverage claim of the candidate's own fetch unit (the artifacts
with no unit share one group per source and dataset), as the latest-balance
query keys a measurement by its unit: another card or connection of the same
dataset can neither re-observe the scope nor fail to, so its newer attempt
neither marks the row stale nor hides the failure of the row's own unit
([ADR 0001's amendment of 2026-12-01](adr/0001-domain-axes.md#amendment-2026-12-01-each-statement-month-is-its-own-measurement)).

### Build budgets

| Budget                    | Value | Why                                                                                                                                                                  |
| ------------------------- | ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Candidate bound           | 5,000 | The existing read bound; above it the build is refused, not cut. Coverage claims and declared relations (current triples) have the same bound and the same refusal.  |
| `ADOPTION_SUBJECT_BOUND`  | 250   | Adoption compares scopes pairwise. A larger target records every candidate `unresolved`/`adoption_target_oversized` — never silently adopted, never silently summed. |
| `PROJECTION_WRITE_BUDGET` | 1,000 | Rows written per scheduled invocation; the rest resume from the stored build cursor.                                                                                 |

## The API

`GET /api/v2/balances/latest` and `GET /api/v2/balances/history` are separate
routes with separate budgets. With `detail=full` both return the D10
envelope below, 100 rows by default. Without `detail`, or with
`detail=summary`, each row is one short line and the page defaults to 10
rows; the page, cursor, coverage and subtotals are those of the full page
([ADR 0123](adr/0123-summary-detail-for-large-reads.md),
[agent API: UI read pages](agent-api.md#ui-read-pages)). The full envelope:

```jsonc
{
  "schemaVersion": "snapshot-page-v1",
  "items": [/* ... */],
  "page": {
    "limit": 100,
    "hasMore": true,
    "nextCursor": "…",
    "snapshotId": "…",
    "paginationVersion": "keyset-v2",
  },
  "dataCoverage": {
    "completeness": "partial",
    "stale": false,
    "reasons": ["unresolved:overlap_unknown"],
  },
}
```

`page` describes this page. `dataCoverage` describes the data behind it. A
response limit is never evidence about a portfolio, and the two are never
merged into one `truncated` flag.

Every reason is a closed code
([ADR 0123's amendment of 2026-12-01](adr/0123-summary-detail-for-large-reads.md#amendment-the-latest-balance-reasons-and-datacoverage-reasons-are-closed-lists-2026-12-01)).
A latest row's `adoption.reasonCode` is one of its state's
`BALANCE_ADOPTION_REASONS` (none when `adopted`) and its
`freshness.reasonCode` one of `BALANCE_FRESHNESS_REASONS`, only when it is
`stale`. A latest page's `dataCoverage.reasons` are
`LATEST_BALANCE_COVERAGE_REASONS`: `snapshot:behind_published_evidence`,
`<state>:<code>` of each row that is not adopted, and `freshness:stale` or
`freshness:unknown`; the cash page adds `cash:account_reported_twice`, and a
history page has only `history:not_a_membership_claim`. The web's validator
refuses any other code.

Each latest item carries:

- `row` — the v1-shaped evidence row, with `organization`, `normalized` and
  the same `interpretation` record `/api/balances` returns today;
- `quantity` — `ObservedQuantity`: the decimal-v1 `normalized` value (the only
  input a calculation may use), the unit reference, and the legacy provider
  columns under `sourceRepresentation` as evidence. An unknown minor-unit
  exponent stays `null` rather than being guessed. For an exact value,
  `normalized.basis` is the stored decimal-v1 basis of the representative
  observation's value (`agreement`, `minor_units` or `decimal_text`, as
  [normalized decimals](normalized-decimals.md#入力契約) defines them), the
  same basis as `row.normalized`; a value that is not exact carries `none`.
  It says how that one observation's representations normalized, not whether
  witnesses or scopes agree. The projection row does not store it; the route
  reads it with the page's stored decimals, and if that stored value differs
  from the projected one the whole page answers `503 catalogue_read_failed`,
  as any unreadable store does. A history item's `quantity.normalized` is its
  observation's stored normalization as is;
- `metric` —
  `{ metricId, definitionRelease, measurementKind, aggregationRule }`;
- `adoption` — `{ state, reasonCode, memberEvidence[], evidenceCount }`. The
  evidence count is the number of witnesses of one measurement, which is not
  the number of balances shown (addendum 11 §4);
- `temporal` — a `TemporalReference`: a date stays a date, an instant keeps its
  offset, and anything else is `unknown` with a reason. An instant is named
  by its fixed-offset zone (`+09:00` is `Etc/GMT-9`) only for a whole-hour
  offset a zone uses, -12:00 to +14:00; any other offset, `+15:00` say,
  which the domain parses but no zone uses, is `unknown` with
  `offset_zone_unsupported`;
- `freshness` — `{ state, reasonCode }`.

The latest page also carries `subtotals`:

```jsonc
{
  "policyRelease": "known-assets-subtotal-v1",
  "knownAssetsSubtotal": [
    { "unitRef": "JPY", "coefficient": "160000", "scale": 0, "adoptedCount": 2 },
  ],
  "liabilitiesCoverage": "unknown",
  "reasonCode": null,
}
```

**There is no `netWorth` field, and the response validator rejects one.**
Unfetched liabilities mean an asset subtotal is not even a lower bound
(addendum 05 §5). Only `sum-disjoint` currency stocks with an asset-positive
sign and no overlap group are summable; capacities, aggregates, statement
amounts, period totals, reward units and balances restated after a
transaction are excluded by their registry entries. The sum is exact integer
arithmetic outside SQL, over the whole filter scope rather than the page, and
a subject that appears twice in the same unit makes the subtotal unavailable
(`subject_reported_twice`) instead of double counting it. The guard keys on
the subject, which is a provider reference; two references of one account
entity are kept apart upstream, where the projection leaves them unresolved
(`account_entity_shared`, step 5 above), so the subtotal and `holdings`
never receive two adopted amounts of one entity from one adoption target
(metric and unit). Adoption compares scopes only within a target, so two
references of one entity under two different summable metrics of one unit
are still both counted; that is an open limit. A subject that holds
several units (an exchange account's cash per asset, a broker's foreign cash
per currency) counts once in each unit's figure: the subtotal is per unit, so
that is not a second count of anything. Above 5,000 adopted rows the subtotal
is `null` with `scope_exceeds_subtotal_bound`. The subject is the provider
reference, but an account entity reached through two references of one source
that the within-source policy lists apart is not added twice: the projection
leaves both references unresolved (`account_entity_shared`), so neither is
added here and the cash read below counts neither.

The response validator also refuses a subtotal `coefficient` that is not an
integer, or that is zero at a `scale` other than 0 (INV03), and a
`knownAssetsSubtotal` that is `null` without a `reasonCode` or a list beside one
(INV05). On the summary and cash pages an exact `value` must be decimal text
with exactly `scale` fraction digits, as `decimalToString` writes it; other text
is refused, never shown as an amount.

`GET /api/v2/balances/cash` (`kogane_balances_read` `view: cash`)
answers the same snapshot's cash per account: one line per account entity
with its references and amounts, exact subtotals per unit and per source, and
every other latest measurement counted under a closed reason. Its counted
amounts are the known-assets subtotal's, except that two adopted amounts of
one unit on one account entity (the case the projection's per-target closure
leaves open: two summable metrics of one unit) are both left uncounted with
`cash:account_reported_twice`. A counted zero is named by its unit
(`zeroUnits`) rather than listed as an amount or a subtotal. Its lines page
under the cursor below, whole lines up to `limit` measurements and 8 KB a
page; its page and the rules of what is cash are in
[agent API: UI read pages](agent-api.md#ui-read-pages) and
[ADR 0123](adr/0123-summary-detail-for-large-reads.md) (amendments of
2026-11-20 and 2026-12-04).

### Cursor contract

A cursor is base64url of
`{v, s: snapshotId, f: filterDigest, k: sortKey, t: position}`. It is
**opaque but never trusted**:

- `f` is the digest of the route, the resolved scope, the page size and the
  identity read mode. A different route, scope or read mode is a different
  query. The page size is not: the continuation also compares `f` with the
  same query's digest at each offered size, so a cursor read at one `limit`
  continues at another from where its page ended, and the next cursor is
  issued at the size asked now
  ([ADR 0119](adr/0119-cursor-page-size.md)). The position is a keyset
  position in the snapshot's fixed order, which no page size moves.
- `t` is the projection's dense `row_seq`, not a business identifier. A cursor
  therefore contains no account label, no provider metric and no amount.
- Every continuation request goes through the same Access gate and the same
  scope resolution as the first. A cursor is never an authorisation.

| Situation                                          | Answer                                 |
| -------------------------------------------------- | -------------------------------------- |
| Undecodable or wrong shape                         | `400 invalid_cursor`                   |
| Filter digest differs at every page size           | `400 cursor_mismatch` with `mustMatch` |
| Snapshot retired or deleted                        | `410 context_expired`                  |
| Page size outside `10 / 25 / 50 / 100 / 200 / 500` | `400 invalid_limit`                    |
| `detail` other than `summary` or `full`            | `400 invalid_detail`                   |
| `metric` a registry id on `history`                | `400 invalid_metric`                   |

`cursor_mismatch` names the inputs a continuation must repeat as they were,
absent included: `mustMatch: ["view", "source", "account",
"instrument", "metric", "measure", "identityRead"]` (`view` is the route's
path and `measure` its `view` parameter; the names are `kogane_balances_read`'s,
[ADR 0123](adr/0123-summary-detail-for-large-reads.md)). The `detail` of a
page is not bound to its cursor either: a page read as `summary` continues as
`full` and the reverse.

The `metric` filter takes the name a v2 answer shows. On `latest` it matches
a row whose registry metric is the value (`metric_id`, such as
`deposit.balance`, the row's `metric`; `unknown` matches every row the
registry does not know) or any of whose witnesses has it as the provider's
metric name (`account_balance`, the row's `providerMetric`); the coverage and
the subtotals read the same rows. A history row is a parse result that stores
the provider's name alone: its registry metric is resolved from the provider
coordinates after the page is read, so the store cannot select by it. On
`history` the filter matches the provider's name, and a registry id
(`unknown` included) is `400 invalid_metric` rather than an empty list. The
v1 `/api/balances` list keeps the provider's name alone. Before 2026-12-05 the
v2 reads matched the provider's name only, so a filter by the `metric` a page
showed answered nothing.

The reader is never moved silently to a newer list. "Read the newest
snapshot" is an explicit action: drop the cursor. Under `identityRead: latest`
the organization overlay (labels, mapping revision) is re-read on each page,
while membership and order stay pinned: the rows come from the cursor's
snapshot (for history, the record up to its high-water parse run), and only
their organization is read again per page (`organizeRows` in
`services/app/src/balances-v2.ts`).

Order is the recorded effective time descending, then the scope key
ascending, made dense as `row_seq`. A row with no recorded time sorts last and
says so; it never borrows another row's date.

### History

History is not a projection. It is the append-only record of visible parse
results, pinned to the snapshot's `publishedHighWaterParseRunId` so a
publication landing between two pages cannot insert a row into a page already
read. Its `dataCoverage.completeness` is always `unknown`: a history window is
not a membership claim. It is not bounded by the 5,000 candidate limit, so it
routinely holds more rows than the latest list.

The pin is a parse run id, not a moment: `balanceHistoryKeysetSql` keeps the
rows of the parse runs visible now (`recordedParses`) whose id is at most the
high-water mark, and visibility is read again on every page. A parse run with an
id at most the mark that becomes visible after the snapshot was built can
therefore still add rows between two pages (a snapshot that is behind stays
pageable): a publication repair publishes a run an older writer left out, and a
run still `pending` when the snapshot was built that is later marked `error` (an
interrupted parse) is visible with the observations it had already written. A
row that sorts after the cursor then appears on a later page, and one that sorts
before it is not shown on that walk. That is an open limit; dropping the cursor
reads the history again from the first page.

## Capabilities and the v1 route

`/api/meta` advertises `balancesV2` and `balancesV2Pagination` only when a
sealed snapshot can be served. The v2 paths exist whenever the READ binding
is present and answer `503 read_model_unavailable` until that snapshot is
published. With no READ binding those paths answer 404. The v1 routes keep
`paginationVersion: "offset-v1"`.

`/api/balances` keeps its rows. Its default answer on the central store is a
summary of the rows ([ADR 0123](adr/0123-summary-detail-for-large-reads.md),
amendment of 2026-11-20), and `detail=full` gives the list unchanged. When
READ is bound and a snapshot is published
it is served through a compat adapter over the same projection — identical
rows, order, offset window and `interpretation` record, proved by a parity
test on one synthetic fixture. The adapter declines when the snapshot is
missing or behind the published evidence, so the v1 promise of current data
and its 413 for an oversized candidate set stay on the request-time list.

## The `holdings` query intent

`packages/application`'s shared query service answers the `holdings` intent
from this projection, so the human UI, the agent API and the MCP adapter all
read one adopted set rather than three sums. It reads the sealed snapshot's
adopted rows for the granted scope, sums them per unit in exact integer
arithmetic, and reports `liabilitiesCoverage: "unknown"` with no `netWorth`
field. Without the READ binding or a sealed snapshot it answers
`unavailable` / `projection_not_built` instead of computing a figure from the
observation rows behind the projection. It never picks the snapshot itself:
the App hands it the published snapshot through `servableSnapshot`
(`services/app/src/balances-v2.ts`), the same contract, CORE-epoch and
visibility-revision checks the v2 routes apply, so a snapshot those routes
refuse is `unavailable` with their code — `read_model_unavailable` (a READ
database of another contract), `read_model_context_changed` (CORE restored
under a new epoch) or `read_model_restriction_changed` (a use restriction
changed after the snapshot was last verified) — rather than a sum of rows that
no longer describe the context ([READ database](read-model-d1.md#reading)).
See [Agent API](agent-api.md#intents) for the intent's contract.

## Dated reported state

The projection answers "now". What each provider reported on an earlier date
is a separate per-request read, not a projection:
[reported state on a date](reported-state.md) chooses, per container
partition, the latest complete snapshot captured before the end of the date
with the same snapshot rules (`snapshotCtes` with `cutoffParam`), and lists its
rows per provider account with their registry metric and aggregation rule. It
does not apply `selectAdoptedSet` and adds nothing, so it has no subtotal and
no `liabilitiesCoverage` other than `partial`
([ADR 0019](adr/0019-dated-reported-state.md)).

## Decisions and the outbox

A07 registers the real `balance-projection` processor of A09's decision outbox
(`balanceProjectionOutboxProcessor` in
`services/processor/src/balance-projection-job.ts`, handed to
`dispatchDecisionOutbox` through its `processors` argument). Two things make a
published decision reach the read model:

1. The adopted relations are a **declared input**, so the moment a decision
   lands the sealed snapshot is no longer the snapshot the current context
   produces. Every v2 page therefore reports `stale: true` with
   `snapshot:behind_published_evidence`, and the v1 compatibility adapter
   declines and falls back to the live query, which already reflects the
   decision. Nothing serves a projection built before the decision as if it
   were current.
2. The outbox processor makes the rebuild start on the same tick instead of
   waiting for the next Processor alarm. It asks one question — does the
   snapshot the read model publishes cover the revision the decision moved? — so
   a duplicated or out-of-order delivery cannot rebuild twice or undo a finished
   build, and it is bounded like every other invocation. It answers
   `completed(balance_projection_active)` with that snapshot as its evidence, or
   `pending` / `retryable` / `blocked` with a safe code. It never reports
   completion because a rebuild was started, and the CORE side of a decision is
   completed only after the read model is
   ([Fixed projection input](projection-input.md)).

The reader and the builder share one definition of "behind": the active
pointer's `source_revision` against the current `core_source_revision`, so they
cannot disagree.

## Rebuild and invalidation

The scheduled job (`services/processor/src/balance-projection-job.ts`, one call
from `runScheduled`) first continues any unfinished build from the input that
build fixed; one that a deploy left behind under older releases is
[retired, and the next tick starts again](read-model-d1.md#identity-and-the-limit-it-fixes).
Without an unfinished build it captures a new input and, if the resulting
snapshot id is already sealed, does nothing but advance the pointer's watermark.
A build writes at most `PROJECTION_WRITE_BUDGET` rows per invocation, committing
each chunk with its checkpoint in one batch; after the last row the written rows
are verified against the build, and the snapshot is sealed and published in one
further batch, so a reader that selects `status='complete'` never observes a
partial build. Two complete snapshots are retained so a reader with an open
cursor survives one rebuild. An older build is retired and loses its rows in one
batch (`retireOldSnapshots`, `abandonSnapshot` in
`packages/storage-d1/src/read/writer.ts`): a failed batch leaves it as it was
(`complete` or `building`) with its rows for the next pass, never retired with
rows no pass selects again. The published one is never retired: the retirement
restates that in its own statement, so a build the pointer is switched to after
the selection read it stays complete, and abandoning a build another writer has
sealed leaves it as it is.

A capture waits for identity. While a candidate that identity has not
organized (its subject is `source-local:`) comes from a published parse, and
the oldest such publication is less than six hours before the capture, the job
captures nothing and reports
`pending(input_identity_pending)`; the next tick tries again. The identity lane
runs before the projection in each tick, so normally a capture is organized in
the tick that publishes it and nothing waits. While it waits, the latest reads
serve the previous snapshot with `stale: true` and
`snapshot:behind_published_evidence`, and the history read omits the newer
rows until the next snapshot. Six hours after the oldest unorganized
publication the build proceeds, and the unorganized rows stay
`overlap_unknown` beside their source's rows (step 5,
[ADR 0093's amendment of 2026-12-04](adr/0093-direct-bank-deposit-disjointness.md#amendment-2026-12-04-an-unorganized-subject-is-not-listed-apart)).

Rebuild is currently whole-context, not per scope: the snapshot id changes on
any published parse, and the build recomputes every candidate. That is bounded
(5,000 candidates, 1,000 writes per tick) and correct. Incremental rebuild by
affected scope is the next step and needs a per-scope dependency record; it is
not implemented here.

Dropping the projection is safe: retire the snapshots, delete the rows, and
let the job rebuild from the same inputs.

## Forbidden optimisations

Named by the review, and none of them is used here:

- a plain `LIMIT` before grouping, which would push another witness of the
  same measurement off the page;
- resurrecting a instrument that vanished from an older snapshot because "it
  has no current row";
- raising the 5,000 bound and calling that scaling;
- `DELETE` against Layer B to fix a wrong projection.

## Deploy order

The original component migration/activation sequence below is historical.
Current releases follow [rollout controls](rollout.md#4-deployment-order);
rollback targets must satisfy its current schema/resource/alarm floor.
Component-level compatibility with an old schema does not authorize an old
production Worker rollback.

GitHub Actions applies the CORE and READ schemas, then deploys Processor before
App. Processor `BALANCE_PROJECTION_ENABLED=1` builds into READ. The App reads
that snapshot whenever the READ binding is present; it does not have its own
copy of the flag. The full procedure and recovery controls are in
[The READ database](read-model-d1.md).

## Rollback

Set Processor `BALANCE_PROJECTION_ENABLED=0` to stop building. The App keeps
the v2 routes: with no published snapshot they answer
`503 read_model_unavailable`, and `/api/meta` reports `balancesV2: false`.
`/api/balances` uses the sealed snapshot when one is published and otherwise
stays on the request-time list. No observation, parse, publication or identity
row depends on the projection tables.

## Verified locally

| Check                                                                                                                                                                                                                                                              | Where                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| SC01 adopted set, SC06 unknown overlap, SC15 four empty meanings, oversized target bound                                                                                                                                                                           | `packages/read-model/test/balance-projection.test.ts`                       |
| Page envelope, cursor round-trip, mismatch and expiry, `ObservedQuantity`                                                                                                                                                                                          | `packages/domain/test/paging.test.ts`                                       |
| Seal, resume, immutability, retirement, deterministic snapshot id, the identity wait                                                                                                                                                                               | `services/processor/test/balance-projection.test.ts`                        |
| Fixed input capture and resume, budgets, chunk re-send, the writer fence, the active pointer and the four outcomes (G2-02, G2-05 … G2-14)                                                                                                                          | `services/processor/test/projection-input.test.ts`                          |
| The dependency ledger, the trigger set and the 100 → 150 counter-example (G2-01, G2-03, G2-04)                                                                                                                                                                     | `packages/read-model/test/source-revision.test.ts`                          |
| 1,003-row keyset paging on a fixed snapshot while new evidence lands; 5,002-row history paging; cursor mismatch; 410; v1 parity; no `netWorth`; query plan; the stored `quantity.normalized.basis` on both routes                                                  | `services/app/test/balances-v2.test.ts`                                     |
| Capability schema pinned on both sides                                                                                                                                                                                                                             | `apps/web/test/api-schema.test.ts`, `services/app/test/conformance.test.ts` |
| Three MyJCB statement months answer three months from the projection (latest page and v1 window) and from the request-time list, in the summaries view and unfiltered; no month is a conflict because another month exists; one month at two positions is two rows | `services/processor/test/balance-projection-statement-months.test.ts`       |

Not verified: behaviour on production data volumes, real query-plan timings,
and incremental per-scope rebuild (not implemented).
