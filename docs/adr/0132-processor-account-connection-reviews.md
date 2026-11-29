# ADR 0132: The Processor reviews every MoneyForward connection against the direct captures by account number

- Status: proposed (part of #545; the owner chose this proposal with rule
  acceptance on 2026-11-29)
- Date: 2026-11-29
- Issue: part of #545
- Carried by: `packages/storage-d1/migrations/core/0111_account_connection_reviews_v2.sql`,
  `services/processor/src/account-connection-review.ts` (the
  `account_connection_review` lane), `services/processor/src/account-connection-proof.ts`
  (`verifySmbcConnection`, `verifyPrestiaConnection`, `prestiaSourceAccount`),
  `packages/application/src/query/account-connections.ts`
  (`connectionAccountLabel`), `packages/application/src/operations/pair-references.ts`
- Related: [ADR 0027](0027-moneyforward-collector-account-identity.md),
  [ADR 0029](0029-data-classification-and-unkeyed-identity.md) (account numbers
  are class (c)), [ADR 0034](0034-card-settlement-automation-prerequisites.md) (the SMBC
  login-selected account), [ADR 0077](0077-account-connection-candidates.md)
  (the candidates these reviews feed), [ADR 0129](0129-d1-rows-read-latest-state.md)
  (scheduled reads cost what changed), [account connections](../account-connections.md)

## Context

A MoneyForward (MF) connection is one provider login registered at MF; its
account-detail page shows a provider heading, a branch and a displayed account
number per product row. A connection review (CORE 0023) says whether that
connection is the same provider connection as a direct collector's, and pins
the direct source accounts it covers. ADR 0077 proposes one
`connection_contains` relation per pinned reference of a confirmed review.

Until this change:

- Reviews were written once, on 2026-09-08, by a private device script
  (`services/processor/scripts/review-account-connections.ts`). Nothing
  reviewed a connection again when MF or the direct captures changed.
- Only SBI Shinsei could be `confirmed`: CORE 0023's CHECK and its evidence
  trigger name Shinsei's two datasets.
- The SMBC and PRESTIA reviews said no direct account number existed. Both
  facts went stale: the SMBC collector records the login-selected account
  (branch and number, ADR 0034) in its normalized balance capture since
  2026-10, and the PRESTIA deposit collector (2026-11) captures the balance
  page, whose rows carry the account number and currency.

The owner asked for MF accounts to be tied to the direct ones wherever the
login data allows, for every collector, not only SMBC.

## Options considered

1. **Run the device script again with more verifiers.** Rejected: a one-off
   run goes stale the same way, and it needs a device and a private config.
2. **Record a witness table of normalized account numbers per source, then
   join.** Rejected: it stores a second copy of account numbers for no read
   that needs one; the verifier can compare in memory, as the Shinsei one does.
3. **A Processor lane that re-reads the newest captures and appends a review
   revision when the claim changes.** Chosen.

For storage, rebuilding CORE 0023's table to widen its CHECK was rejected:
SQLite cannot change a CHECK in place, and a rebuild would have to keep the row
ids that the 0029 backfilled relations name
(`rel_legacy_connection_<review row id>_<index>`).

## Decision

1. **A side table continues the chains.** `account_connection_reviews_v2`
   (CORE 0111) holds new review revisions. A v2 row continues the chain of its
   `(producer_id, connection_key)`: its revision is the chain's highest in
   either table plus one (trigger). It carries a closed `reason_code`
   (`branch-and-number-match`, `number-match`, `numbers-differ`,
   `direct-evidence-missing`, `no-direct-number`, `no-direct-source`,
   `mf-number-format-unknown`, `direct-evidence-unusable`) and
   `verifier_version = 'mf-connection-proof-v2'`. `confirmed` is allowed for
   `sbi-shinsei-bank`, `smbc-bank` and `prestia`, with a match code, the direct
   producer and artifact, a branch artifact exactly for Shinsei and at least
   one pinned reference. The evidence trigger checks the detail artifact (an MF
   `account-detail` of the same connection key from a successful run of any MF
   producer), the direct artifact's dataset per source, and that each pinned
   reference is a source account of the related source and direct producer.
   The table is append-only. No code writes the 0023 table any more.
2. **One view over both tables.** `account_connection_review_rows` is the
   UNION ALL of both tables in 0023's columns (a v2 id offered negated);
   `current_account_connection_reviews` is redefined over it with the same
   columns and `evidence_eligible` rule, so readers and a Worker built before
   the migration read it unchanged. The pair-pin read (`pair-references.ts`)
   reads the union; the legacy relation mapping still reads the 0023 table.
3. **The `account_connection_review` lane.** After instrument auto-adoption,
   each tick reads the `accounts-index` artifact of the newest successful,
   sealed MF run among the source's twenty newest runs, and compares
   `mf-connection-proof-v2.1:<artifact id>` with
   `account_connection_review_state` (one row). The same key ends the tick, so
   a review is evaluated once per MF run, and a run still being registered is
   not seen until it is complete. Otherwise the lane records the key, then
   reads that MF run's `account-detail` pages (at most 64) and, per related
   provider, the newest artifact of the dataset in the newest successful run
   among that source's twenty newest, from R2 with a SHA-256 and size check
   (8 MiB per object, 32 MiB per evaluation). More pages, bytes, more than 8
   chains of one key or a 65th chain is `ConnectionReviewBoundExceeded`, never
   cut. A D1 or R2 failure fails the lane and writes no review; only a
   verifier's closed code is an outcome. A failed evaluation is retried at the
   next MF run.
4. **Verifiers by account number.**
   - SBI Shinsei: the 2026-09-08 verifier, unchanged (branch and number equal
     the direct `nationalid`; branch summary agrees). Its reason text is the
     old one, so the current chain gets no new revision for wording.
   - SMBC: the MF number, zero-padded to 7 digits, equals the login-selected
     `accountNumber` of the newest `balance-normalized` capture. MF shows only
     a branch name, so the branch is not compared. Pins the ordinary yen
     account reference.
   - PRESTIA: both numbers zero-padded to 8 digits; pins every direct row of
     the matched number (each currency and term deposit).
   - Vpass has no direct number (`no-direct-number`); any other provider has
     no direct source (`no-direct-source`).
     A number that differs gives `numbers-differ` and turns a confirmed review
     unresolved. Evidence that is missing, unreadable or of an unknown shape
     (an MF name or number of a format no verifier knows, a direct capture
     whose sections disagree) never does: the confirmed review is kept.
5. **Revision only on a changed claim.** The claim is the label, status,
   related source, direct producer, reason and pinned references; artifact ids
   are left out, so a newer capture of the same fact appends nothing. A current
   review whose pinned evidence is no longer eligible is restated on the new
   evidence. Every current chain of the key is reviewed (the importer-era and
   the collector's); a key with none starts a chain under the MF run's
   producer. A key with only an importer-era chain gets no collector chain, so
   the connection status the account reads show
   (`readAccountConnections`, matched by producer) reaches the importer's
   source account only; the entity label reaches both through it.
6. **Display.** A confirmed connection's account label reads
   「<label>（直接取得と同じ接続先・個別口座未確定）」; an unresolved one keeps
   「<label>（個別口座未確定）」. A confirmed review still proves the provider
   connection, never which leaf account an MF row belongs to.
7. **Rule acceptance follows.** The owner also chose that `connection_contains`
   candidates of confirmed reviews be accepted by rule; that is a second slice,
   recorded as an amendment here when it lands. Until then candidates wait for
   a person, as in ADR 0077.

## Consequences

- SMBC and PRESTIA connections become `confirmed` once the lane runs after
  the deploy, and ADR 0077 proposes their pairs. Their relations stay inert in
  the balance projection.
- A review now follows the captures: a changed number unconfirms it at the
  next MF run, which ADR 0077's guard then reads.
- The scheduled cost per tick is the twenty newest MF runs by
  `idx_fetch_runs_source`, each run's status and artifacts by key, and one
  state row; once per MF run, the same read per direct source and each chain
  by `idx_account_connection_reviews_v2_key`. No read follows the history of
  a dataset. `account_connection_review_state` is
  operational state outside the source revision ledger.
- Raw account numbers stay in R2 and in the verifier's memory; review rows
  hold labels, closed codes, artifact ids and source account ids. Logs carry
  counts only.
- The device script is deleted.

## Explicitly not decided

- Leaf-account equivalence (`same_account`) between an MF row and a direct
  account: still needs a leaf witness MF does not show.
- SMBC foreign-currency rows: the direct capture records only the yen
  login-selected account, so they are not pinned.

## Verification

- `services/processor/test/account-connection-proof.test.ts`: SMBC and
  PRESTIA verifiers on synthetic pages, including padding, a differing number,
  an unknown format and the PRESTIA reference naming the parser's.
- `services/processor/test/account-connection-review.test.ts`: the lane on a
  migrated store: no MF run, SMBC and PRESTIA confirmed and Vpass unresolved,
  one evaluation per MF run, a differing number unconfirming while an
  unparsable page keeps the review, an importer chain continued, a review
  whose pinned run is excluded restated on newer evidence, and the
  store refusing a bad confirmation, update and delete.
- In production after the deploy: `kogane.identity.read` (`connections`) and
  `kogane.accounts.candidates` show the new reviews and pairs.
