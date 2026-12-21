# MoneyForward connection correspondence

This layer records evidence about a provider connection separately from Layer C
leaf-account identity. It never changes `account_mappings`, deduplicates
transactions, adds balances, or converts debit-card activity into a deposit.
An MF connection can contain multiple cards, currencies, products, or points.
Even a confirmed connection does not establish which leaf account produced a
monthly-calendar transaction.

## Saved-evidence audit, 2026-09-08

The audit read the latest complete MF inventory and its four account-detail
artifacts, plus retained direct-collector responses. R2 bytes were checked
against the central SHA-256 and byte-size descriptors. Original account numbers,
request identifiers, amounts and bodies were not copied into this report or
review rows.

| Connection  | Evidence and result                                                                                                                                                                                                                                                                                                                 | Remaining boundary                                                                                                                                                                              |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SBI Shinsei | MF detail artifact 6071 supplies a three-digit branch and seven-digit displayed account number. Their exact concatenation equals the direct `nationalid` in all five checked request sections of artifacts 6259 and 6262. Branch code and branch name also agree. The direct overview supplies 16 distinct leaf account references. | Confirmed **same provider connection**, not 16 leaf-account equivalences. MF ordinary and hyper-deposit rows use the same displayed number; direct internal leaf IDs use a different namespace. |
| SMBC        | MF detail 6058 lists ordinary and foreign-currency items. Audited direct balance/transaction JSON contains no branch/account number witness.                                                                                                                                                                                        | Unresolved then. Since 2026-10 the direct normalized capture carries the login-selected account (ADR 0034), which the Processor compares (ADR 0133).                                            |
| Vpass       | MF detail 6084 contains points, card totals and member subrows; number cells are empty. Direct card identities come from independently verified provider descriptors.                                                                                                                                                               | Unresolved. Card product names do not bind the MF connection or rows to individual direct cards.                                                                                                |
| PRESTIA     | MF detail 6097 lists four deposit/product scopes. No PRESTIA deposit collector exists in the audited scope.                                                                                                                                                                                                                         | MF only then. A PRESTIA deposit collector exists since 2026-11; the Processor compares its account numbers (ADR 0133). GLOBAL PASS debit activity stays a different scope.                      |

The original MF summary rows contain classes but no opaque leaf-reference
attributes. Saved detail-transaction forms have empty `sub_account_id_hash`
values; the generic input form's default is not a transaction identity. The
canonical monthly tooltip exposes two plain cells: description and amount.
Its observations therefore remain connection-scoped. It is not valid to copy a
single account number onto all those observations.

## Persistence and replay

Migration `0023_account_connections.sql` adds append-only versioned review rows.
Each record pins the MF detail artifact and, for confirmed Shinsei connections,
the direct overview and branch-summary artifacts from the same successful run.
The stored direct-reference set consists of exact existing Layer C reference IDs
whose provider accounts occur in that overview, scoped to its producer. It is
not a wildcard that automatically includes future credentials or accounts.

`account-connection-proof.ts` verifies provider success, the exact branch/number
relationship, agreement among request sections, the audited MF product scope,
unique direct leaf references, and the activity-account membership. It returns
no account-equivalence claim. Original identifiers stay only in verifier memory
and their existing evidence/observation stores.

The database rejects wrong source/producer/dataset/run evidence, unknown direct
references, revision gaps, replacement, update and deletion. Effective reads
recheck financial-evidence eligibility, including later run exclusions. Excluded
proof remains visible as historical `evidence-ineligible` with its original
artifact links, and is not presented as currently confirmed. Multiple connection
claims on one direct reference are explicitly unresolved.

## Processor reviews (ADR 0133)

Since migration 0114 the reviews are written by the Processor's
`account_connection_review` lane
([ADR 0133](adr/0133-processor-account-connection-reviews.md)), not by a device
script. Once per complete MoneyForward run (the gate is the `accounts-index`
artifact of the newest successful, sealed run and the verifier policy, kept in
`account_connection_review_state`)
it reads that run's `account-detail` pages and the newest successful direct
capture of each related provider, checks each object's SHA-256 and size, and
compares account numbers in memory:

| Connection  | Direct evidence                                                   | Rule                                                                                                  |
| ----------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| SBI Shinsei | `top-accounts-balance-and-activity` + `balance-summary-and-stage` | Branch and number equal the direct `nationalid`; branch summary agrees (the 2026-09-08 verifier).     |
| SMBC        | `balance-normalized`, the login-selected `account` (ADR 0034)     | MF number padded to 7 digits equals `accountNumber`; MF shows only a branch name, so no branch check. |
| SMBC (AUD)  | `foreign-ordinary-aud-balance`, its foreign ordinary `account`    | With the yen match, a row the yen number misses equal to the AUD number (no leading zeros) pins AUD.  |
| PRESTIA     | `prestia-bank-balance-html`                                       | Both numbers padded to 8 digits; every direct row of that number is pinned.                           |
| Vpass       | None with a number                                                | Unresolved (`no-direct-number`).                                                                      |

New revisions go into `account_connection_reviews_v2`, continuing each
`(producer, connection key)` chain of the 0023 table; the current view reads the
newest revision across both. A revision is appended only when the claim (label,
status, related source, direct producer, reason, pinned references) changes, or
when the current review's evidence is no longer eligible. A number that differs
unconfirms a review; evidence that is missing or of an unknown shape keeps it.
The SMBC AUD capture is read under the parse gate's unit-scoped eligibility (its
run is partial whenever the AUD history unit fails), recorded as
`foreign_artifact_id` (migration 0120) when it pins the AUD account, and an AUD
capture that is missing or carries no account selection never drops an AUD
account a review already pins
([ADR 0133 amendment of 2026-12-07](adr/0133-processor-account-connection-reviews.md#amendment-2026-12-07-smbcs-aud-account)).
The read helpers must only run after the browser's existing Access gate.
`listAccountConnections` also includes connections with no parsed observations,
so absence of transactions does not hide their evidence.

Reviews appended after migration 0029 write no relation. The account
candidate read ([identity](identity.md#aggregator-to-direct-account-candidates),
ADR 0077) proposes one `connection_contains` relation per current confirmed
review and pinned direct reference, for a person to accept or reject through
the change lifecycle; it never proposes leaf-account equivalence. Rule
`account-connection-auto-v1` accepts those candidates whose direct account
nobody has decided about, and withdraws its own acceptance when the review
stops pinning the account (ADR 0133 amendment); a person's decision is never
overridden.

## Double-counting audit, 2026-11-08

Phase 3 unit 3f
([plan](plans/2026-11-phase3-coverage-identity.md#3f-account-identity-audit-then-code-where-evidence-allows))
read every place that sums or lists across sources, in code and in production
over MCP, to find MoneyForward lines counted next to the direct account they
mirror. None is:

| Read                                                             | MoneyForward rows                                                                                                                                                                                                                                                                                |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Balance projection, known-assets subtotal, `holdings`            | None summed: the detail measures of [ADR 0103](adr/0103-moneyforward-detail-measures.md) carry their own non-additive metric ids, so they share no target with a direct balance and no known-assets subtotal ([balance read model](balance-read-model.md#how-a-row-gets-its-state)).             |
| Dated reported state, reports, card settlements, economic events | None: MoneyForward is excluded from reported state, and card settlements read only card statements and bank debits. Its transactions sit in family `bank-movement` with no writer, and every human-adopted writer (own-transfer proposals included) refuses them as `identity_fingerprint_only`. |
| `/transactions`, `kogane.financial.query` intent `activity`      | Listed next to direct rows with their own source and provenance, never totalled. The page labels an MF account with its mirror label or its connection label and the 取得経路の対応 disclosure; `activity` rows carry only `sourceRef`, `accountRef` and `parser`, with no aggregator marker.    |
| Accepted `connection_contains` relations                         | Inert in the balance projection: the superset is a `connection:` scope no candidate has, so the subset claim moves no row ([identity](identity.md#aggregator-to-direct-account-candidates)).                                                                                                     |

Two findings outside MoneyForward:

- The subtotal guard keyed one subject once across all units, so an exchange
  account reporting cash per asset refused the whole-store subtotal as
  `subject_reported_twice`. It now counts a subject once per unit
  ([#1120](https://github.com/risu729/kogane/pull/1120)).
- Cross-source disjointness previously required both scopes `identified`,
  which no account identity rule assigns. The owner-approved allow-list in
  [ADR 0093](adr/0093-direct-bank-deposit-disjointness.md) now makes direct
  `deposit.balance` readings at different listed banks disjoint, excluding
  aggregate and unresolved scopes. MoneyForward and other unlisted routes
  retain the existing overlap behavior. The policy changes no identity mapping
  ([#1150](https://github.com/risu729/kogane/issues/1150)).

## Display preference and completion boundary

For a verified individual account and the same period, item, currency and
measurement, the direct provider view is the preferred presentation. MF-only
periods or items may supplement it only when leaf attribution and the coverage
boundary are independently established. A connection-level match by itself
does not authorize replacing, suppressing, merging or summing either route.
Current observations continue to show both routes and their original provenance.
Missing attribution remains visible; this change does not implement a combined
ledger or a combined balance.

Collection filters use the same reviewed MF connection labels as lists and the
account catalogue. Their values remain the original source/account pair.
Multiple organized targets or conflicting labels in one raw filter scope remain
explicitly ambiguous, even if a provider connection name is the same. Manual
names win, and excluded proof cannot supply a current display name. The display
lookup is bounded to 5,000 distinct mapping-reference rows as well as 5,000 raw
filter options; the reference cap can be stricter when many references share one
raw scope. An excess fails explicitly instead of naming a partial subset. This
does not alter the underlying observation query or persist renamed accounts.

The connection label names an account entity across its current source
references. Conflicting labels and entities shared with a direct source keep
their own labels ([ADR 0120](adr/0120-readable-account-labels.md)).

In the latest identity and observation views a MoneyForward reference can
also show the existing review of another producer. The two references must
have the same single v2 identity value and current rule mappings to the same
provider-local aggregator mirror. The reader rechecks the target supplied by
the page. The reference's own review takes precedence. If it has none, only
one current chain with eligible evidence may supply the review. Manual
mappings, previous targets, multiple chains, excluded evidence and legacy or
multi-part references cannot supply a fallback. The `as-recorded` view keeps
its existing producer-scoped review lookup.

The review keeps its evidence, revision and status, including `unresolved`.
Its revision dates the claim and can predate many successful collections.
It gives no provider refresh time, leaf match or permission to add a balance.
Direct rows continue to require the exact source, producer and pinned
reference. See [ADR 0133](adr/0133-processor-account-connection-reviews.md).

The first production dry-run found four reviewed connections, one confirmed
connection correspondence covering 16 exact direct references, three unresolved
connections, and zero proven leaf-account equivalences. Publication and
protected UI acceptance are tracked separately by the parent rollout.
