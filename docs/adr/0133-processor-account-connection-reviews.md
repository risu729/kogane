# ADR 0133: The Processor reviews every MoneyForward connection against the direct captures by account number

- Status: accepted (merged 2026-11-29 in
  [#1736](https://github.com/risu729/kogane/pull/1736); part of #545, the owner
  chose this proposal with rule acceptance on 2026-11-29); the
  [amendment of 2026-11-29](#amendment-2026-11-29-rule-account-connection-auto-v1-accepts-the-pinned-accounts)
  is accepted (merged in [#1740](https://github.com/risu729/kogane/pull/1740));
  the [amendment of 2026-12-07](#amendment-2026-12-07-smbcs-aud-account) is
  accepted (merged in [#1822](https://github.com/risu729/kogane/pull/1822))
- Date: 2026-11-29
- Issue: part of #545
- Carried by:
  `packages/storage-d1/migrations/core/0114_account_connection_reviews_v2.sql`,
  `services/processor/src/account-connection-review.ts` (the
  `account_connection_review` lane),
  `services/processor/src/account-connection-proof.ts` (`verifySmbcConnection`,
  `verifyPrestiaConnection`, `prestiaSourceAccount`),
  `packages/application/src/query/account-connections.ts`
  (`connectionAccountLabel`),
  `packages/application/src/operations/pair-references.ts`
- Related: [ADR 0027](0027-moneyforward-collector-account-identity.md),
  [ADR 0029](0029-data-classification-and-unkeyed-identity.md) (account numbers
  are class (c)), [ADR 0034](0034-card-settlement-automation-prerequisites.md)
  (the SMBC login-selected account),
  [ADR 0077](0077-account-connection-candidates.md) (the candidates these
  reviews feed), [ADR 0129](0129-d1-rows-read-latest-state.md) (scheduled reads
  cost what changed), [account connections](../account-connections.md)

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
   (CORE 0114) holds new review revisions. A v2 row continues the chain of its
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
   - Vpass and EPOS have no comparable direct number (`no-direct-number`). Any
     other provider has no direct source (`no-direct-source`). A number that
     differs gives `numbers-differ` and turns a confirmed review unresolved.
     Evidence that is missing, unreadable or of an unknown shape (an MF name or
     number of a format no verifier knows, a direct capture whose sections
     disagree) never does: the confirmed review is kept.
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
   `「<label>（直接取得と同じ接続先・個別口座未確定）」`; an unresolved one
   keeps `「<label>（個別口座未確定）」`. A confirmed review still proves the
   provider connection, never which leaf account an MF row belongs to.
7. **Rule acceptance.** The owner also chose that `connection_contains`
   candidates of confirmed reviews be accepted by rule: the
   [amendment of 2026-11-29](#amendment-2026-11-29-rule-account-connection-auto-v1-accepts-the-pinned-accounts).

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
  login-selected account, so they are not pinned. (Decided by the
  [amendment of 2026-12-07](#amendment-2026-12-07-smbcs-aud-account) once the
  AUD capture recorded its account.)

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

## Amendment 2026-11-29: rule `account-connection-auto-v1` accepts the pinned accounts

- Status: accepted (merged 2026-11-29 in
  [#1740](https://github.com/risu729/kogane/pull/1740))
- Date: 2026-11-29
- Carried by: `packages/domain/src/account-connection-auto.ts`
  (`planConnectionDecisions`), `decideCandidates` in
  `services/processor/src/account-connection-review.ts`, the
  `account_connection_review` entry of `services/processor/src/lane-audit.ts`
- Related: [ADR 0077](0077-account-connection-candidates.md) (the candidates),
  [ADR 0055's amendment of 2026-11-08](0055-instrument-candidates.md#amendment-2026-11-08-adopt-sbis-bare-domestic-code-onto-its-listing-by-rule)
  (the instrument analogue), [ADR 0064](0064-common-audit-log.md) (lane
  records), AGENTS.md (INV07's list of recorded rule decisions)

### Context

ADR 0077 offers one `connection_contains` candidate per direct source account
a current confirmed review pins, for a person to accept. The owner chose
(2026-11-29 16:29 UTC) that the Processor accept the pairs the account-number
verifiers confirm, as `instrument-auto-v1` adopts SBI listings. A relation of
this kind is inert in the balance projection (ADR 0077), so an acceptance
changes what the account reads show as a connection's members, not a total.

### Options considered

1. **Keep every candidate for a person.** Rejected by the owner's choice.
2. **Accept by rule and never withdraw.** Rejected: a later review that finds
   a different number would leave a stale accepted pair that nothing reads
   again.
3. **Accept only accounts nobody decided about, and withdraw only the rule's
   own acceptance when its review stops pinning the account.** Chosen.

### Decision

1. **What it reads.** After each evaluation, by key only: the current
   review of each chain of each connection the MoneyForward run listed (at
   most 64 keys of 8 chains), the direct references stored
   `connection_contains` rows name under each review's reference
   (`entity_relations_from`), and every `connection_contains` decision
   (proposals left out) on each of those and of the pinned direct
   references, with its actor (`entity_relations_to`, at most 100 a
   reference); before each write, the triple's row count, proposals
   included, which is the relation's revision. Rows read follow the
   run's connections and the decisions about their accounts, never the
   relation history (AGENTS.md); a bound past its limit fails the lane with
   `ConnectionReviewBoundExceeded`. A connection the run did not list is not
   read.
2. **What is accepted.** A pair (connection, direct source account) whose
   current review is confirmed with eligible evidence and pins the account,
   when no other identity value's eligible confirmed review of the run pins
   it (ADR 0077's `direct-account-in-several-connections` hold) and no
   `connection_contains` decision under any connection names the account. A
   proposal is not a decision and neither blocks nor counts as one. Of two
   producers' reviews of one identity value, the first reference (sorted) is
   accepted, and the other then reads it as recorded.
3. **What is withdrawn.** When the newest `connection_contains` decision on a
   direct account is the rule's own acceptance, the current review of that
   connection has eligible evidence, and no current confirmed review of the
   identity value (any producer's) pins the account any more, the rule
   records a `reject` of the same triple. A review whose evidence left the
   views, or a connection the run did not list, keeps the acceptance. A
   decision by anyone after the rule's ends the rule's part: a withdrawn or
   person-decided account is never accepted by rule again, and a person
   decides it from the candidates page.
4. **How it is written.** Each decision is one batch: a `decision_revisions` row
   (`subject_kind` `relation`, method `rule`, actor
   `rule:account-connection-auto-v1`, no operation, the review and its artifacts
   as evidence, revision the triple's row count plus one) and the
   `entity_relations` row it names, with deterministic ids from the policy, the
   triple and its row count. The batch's guard re-checks, against the store at
   write time and by key: for an acceptance, that the triple has the rows the
   read saw, no decision names the direct account and that the connection's
   current review is still confirmed, eligible and pins it; for a withdrawal,
   that the triple has the rows the read saw, no decision about the account came
   since, the review's evidence is eligible and no confirmed review of the
   identity value pins it. The review's revision is not re-checked: a newer
   revision that says the same passes, and the decision cites the revision the
   read saw. Otherwise nothing is written and it is counted `refused`. At most
   100 decisions an evaluation; more wait for the next MoneyForward run.
5. **When.** Only on a tick that evaluated (once per complete MoneyForward
   run). The gate's policy key becomes
   `mf-connection-proof-v2.2+account-connection-auto-v1`, so the first tick
   after the deploy evaluates once and decides the reviews already stored.
6. **Records.** The lane joins the audited lanes: a tick that wrote decisions
   appends one `lane` audit record naming them by range. Its tick counts gain
   `accepted`, `withdrawn` and `refused`.

### Consequences

- SMBC's and PRESTIA's pinned accounts become accepted members of their
  MoneyForward connections without a person, and the candidates page shows
  them `accepted`; a person can still withdraw one with `relation.reject`.
- A connection whose number later differs loses the rule's acceptance at the
  next MoneyForward run.
- The rule's reads run once per MoneyForward run and are keyed: per listed
  connection its review chains and the references stored under it, per
  direct account its rows, and per decision one guard of keyed probes.
- A withdrawal is permanent for the rule: when one capture drops a direct
  account from a confirmed review's pinned set, the rule withdraws its
  acceptance and a person has to accept the account again.
- A confirmed review of a connection MoneyForward no longer lists is not read,
  so it neither holds nor withdraws anything; the candidates page still shows
  its hold.

### Verification

- `packages/domain/test/account-connection-auto.test.ts`: accepted once per
  identity value; never after anyone's decision about the account, while a
  proposal is ignored; held pairs skipped; only the rule's own acceptance
  withdrawn, and not when the evidence left the views, the run did not list
  the connection, another producer's review of the value still pins it, or
  someone decided later.
- `services/processor/test/account-connection-review.test.ts`: SMBC's and
  PRESTIA's accounts accepted on the first evaluation, one beside an agent's
  proposal; SMBC's withdrawn when
  its number differs and not accepted again when it matches later; the
  rule's reads and guards on the full CORE schema reach relations by key.

## Amendment 2026-12-07: SMBC's AUD account

- Status: accepted (merged 2026-12-07 in
  [#1822](https://github.com/risu729/kogane/pull/1822))
- Carried by:
  `packages/storage-d1/migrations/core/0120_account_connection_foreign_evidence.sql`,
  `services/processor/src/account-connection-review.ts`,
  `services/processor/src/account-connection-proof.ts`

### Context

Since the 2026-11-29 amendment of
[ADR 0034](0034-card-settlement-automation-prerequisites.md) the SMBC
collector records, in each AUD balance capture (`foreign-ordinary-aud-balance`),
the branch and account selectors the login's one foreign ordinary account was
requested with (`packages/domain/src/smbc-foreign-account-context.ts`). The
first production capture that carries it (2026-12-07) shows the AUD number
equal to the MoneyForward SMBC connection's foreign-currency row once both drop
leading zeros, and its branch differs from the yen account's. The owner asked
that every account MoneyForward shows be merged with its direct account
(#545). Two facts shape the design: the AUD history unit still fails
(#1779), so every run that carries an AUD capture is `partial`, and the
dataset is `unit`-scoped, so the parse gate and identity (CORE 0118) admit it
while 0114's whole-run evidence rule would not; and 0114's CHECK keeps
`branch_artifact_id` for SBI Shinsei.

### Options considered

1. Pin the AUD account from the capture read in memory and record no
   artifact for it. Rejected: the review and the rule's decision would cite
   only the yen capture for an account it does not show.
2. Rebuild `account_connection_reviews_v2` to relax its CHECK and reuse
   `branch_artifact_id`. Rejected: a table rebuild to give one column two
   meanings.
3. A nullable `foreign_artifact_id` column, its own evidence trigger and the
   views extended to it (chosen).

### Decision

1. **Store.** CORE 0120 adds `foreign_artifact_id` to
   `account_connection_reviews_v2`. A trigger admits it only on a confirmed
   SMBC review, naming a `foreign-ordinary-aud-balance` artifact of the direct
   producer that the parse gate's own predicate admits (whole-run success, or
   the dataset's `unit` scope and the artifact's unit succeeded). Both views
   carry the column last (the 0023 rows have none), and
   `evidence_eligible` also rechecks it with that predicate.
2. **Read.** The SMBC verifier also reads the newest AUD balance artifact
   among the source's twenty newest runs under that predicate (`latestUnit`),
   and compares it only when its producer is the yen capture's. The yen
   capture and the MoneyForward detail keep the whole-run rule.
3. **Rule.** The yen number must match as before. A MoneyForward row it does
   not match is compared with the AUD `accountNumber`, both without leading
   zeros; a match also pins `smbc-bank:ordinary-foreign-aud` (a provider-local
   deposit since [ADR 0118](0118-smbc-aud-deposit-identity.md)), and the
   review records the AUD artifact and its own reason text. A different AUD
   number pins the yen account alone, so a pinned AUD account is dropped and
   rule `account-connection-auto-v1` withdraws it.
4. **Missing evidence never drops an account.** An AUD capture that is
   missing, unreadable or without the account selection is not compared, and a
   matched reference with no source account yet is not pinned; such a claim
   never replaces a confirmed review that pins an account it leaves out (the
   lane counts it `kept`), so the rule withdraws nothing on it.
5. **Gate.** The policy key becomes
   `mf-connection-proof-v2.3+account-connection-auto-v1`, so the first tick
   after the deploy evaluates once and pins the AUD account if identity has
   created its source account by then; otherwise the next MoneyForward run
   does.

### Consequences

- The SMBC connection pins the yen and AUD accounts, and the rule accepts the
  AUD account as a member of the MoneyForward connection without a person.
- A confirmed SMBC review whose AUD capture later leaves the views reads
  `evidence_eligible = 0` until a newer capture restates it.
- One more read per evaluation: the AUD artifact among the twenty newest SMBC
  runs, each candidate's unit outcome and the dataset's policy row by key.

### Verification

- `services/processor/test/account-connection-proof.test.ts`: the AUD
  number with and without leading zeros, a different AUD number, the yen
  number still required, and AUD captures without a selection or of another
  shape not compared.
- `services/processor/test/account-connection-review.test.ts`: the AUD
  account pinned and accepted from a partial run's AUD unit, its artifact
  recorded and eligible; a newer capture without a selection kept; a different
  AUD number withdraws it; the store refusing a foreign artifact that is not
  an AUD balance; `latestUnit` follows the newest runs by key.

## Amendment 2026-12-21: displaying one review across MoneyForward producers

### Context and alternatives

The
[production inventory check](https://github.com/risu729/kogane/issues/545#issuecomment-7915950252)
found four v2 identities with one importer reference, one collector reference
and one shared account each. Their four reviews were all on importer chains.
Decision 5 kept the collector's per-reference review empty even when the review
lane had evaluated its evidence. An inventory limited to currently visible
collector observations could also omit the connection status.

Starting another chain would duplicate review history and add a second
candidate reference. Matching only the v2 key would ignore a later mapping
correction. The reader can instead check the current mirror on both sides.

### Decision

A latest-mode row with no own review may show one eligible review of exactly
the same v2 MoneyForward connection. Require one current chain for that key,
a single-element canonical reference tuple on each side and rule mappings
to the same current provider-local account with role `aggregator-mirror`.
The caller's current target must match. An existing producer-specific chain
wins even if its evidence has become ineligible. Keep `as-recorded` reads and
direct-source matching unchanged.

### Consequences and verification

The identity pages and organized observations show the existing evidence,
status and revision. An unresolved claim stays unresolved. The review date
has no effect on capture or provider freshness. Review creation, manual
corrections, acceptance and withdrawal rules, totals and leaf identity are
unchanged.

One bounded batch per read with candidates checks both source references
and current mappings by index. It scans only the supplied JSON list.
`packages/application/test/account-connection-mirrors.test.ts` checks the
query plan without statistics, manual and changed mappings, ambiguous
chains, excluded evidence, legacy tuples and direct producer mismatches.
The integration test publishes a synthetic observation from each producer,
excludes the importer observation and verifies the latest and recorded
reads, capture timestamp, unchanged observation count and decision history.

## Amendment 2026-12-21 · Recognize only the EPOS card provider

[The notice request](https://github.com/risu729/kogane/issues/2006) needs
institution attribution without a direct account. Gate release `.4` accepts
the exact `エポスカード` service name in
[MoneyForward's directory](https://moneyforward.com/active_services)
only as the sole H1 of a detail with the existing summary structure.
Its review is unresolved, has no direct references and cannot adopt any
card, prepaid amount or containment relation. A product row, similar name,
prepaid heading or business-card heading cannot establish this provider.

The public directory establishes the name. An EPOS detail in an actual
MoneyForward Web capture remains unverified. The synthetic case exercises
the accepted shape and the refusal paths. Login notices no longer use this
review
([ADR 0140](0140-login-notice-correlation.md#amendment-2026-12-26--moneyforwards-planned-update-explains-an-epos-notice)).
