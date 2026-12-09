# ADR 0012: Map Mizuho ordinary deposits under identity policy version 2

- Status: accepted
- Date: 2026-09-26
- Implemented by: #254
- Carried by:
  [identity operations](../identity-operations.md#policy-2-mizuho-rule-re-identification),
  `packages/identity/src/other.ts`,
  `packages/storage-d1/src/core/identity-policies/mizuho.ts`

## Context

The shared identity resolver had no `mizuho-bank` rule when the Mizuho
collector started (#216, #221), so every sealed policy-1 run mapped Mizuho
accounts as `unresolved` / `unrecognized-source-account`. A new identity run
for one parse needs a new numeric version: 0018 keeps
`UNIQUE(parse_run_id, policy_version)`, and older runs are never replaced.

## Options considered

1. Raise the default policy version for every source. Rejected: every other
   source's rules are unchanged, and it would re-identify the whole store.
2. Rewrite the policy-1 mappings. Rejected: identity runs and mappings are
   append-only, and older workers must not be able to replace a newer sealed
   decision.
3. A per-source policy module that requires version 2 for Mizuho parses only.
   Chosen.

## Decision

- Per-source policy modules (`identity-policies/`, beside `vpass.ts`) set the
  version each source requires. The `mizuho-bank` module requires version 2
  for every Mizuho parse; it needs no evidence, so the family stays
  `identity-default`, the release is `identity-default-v2` and the dependency
  set is empty.
- The rule maps exactly the parser's reference
  `mizuho-bank:ordinary:{3-digit branch}:{7-digit account}` as a
  provider-local `deposit` (`provider-branch-and-account`); every other Mizuho
  shape stays unresolved.
- Re-identification is append-only: the bounded sweep appends a policy-2 run
  and a mapping revision per source account, and the current views select the
  newer sealed run. Policy-1 runs, their rows and the evidence stay as
  recorded, and a manual decision on a Mizuho reference is not replaced.

## Consequences

- The source account and account entity references are unchanged, so
  balances and transactions are not counted twice.
- An account entity first written under policy 1 keeps its `source-account`
  role; the `deposit` label and `provider-local` status live on the policy-2
  mapping revision, which projections read.
- Mizuho still cannot supply canonical bank debits: its history ids are
  fingerprints ([next milestone plan](../plans/2026-09-next-milestone.md)).

## Verification

Synthetic data only: identity, processor and balance-projection tests,
including that the move from unresolved to provider-local leaves adoption and
overlap outcomes unchanged.

## Amendment 2026-12-01: a rule revision records its role, and the ownership declaration reads the current mapping

- Status: accepted
- Date: 2026-12-01
- Decided by: the owner, 2026-11-22 (#1599, from #1572): the
  ownership-declaration check reads the role and status of the subject's
  current mapping, not the first identity run's values kept on the `accounts`
  row.
- Carried by: migration 0117 (`account_mapping_roles`),
  `accountMapping` in `packages/storage-d1/src/core/identity-store.ts`,
  `OWNERSHIP_DECLARATION_CONTEXT_SQL` in
  `packages/read-model/src/ownership-declaration.ts`,
  [card settlements](../card-settlements.md),
  [identity operations](../identity-operations.md#policy-2-smbc-aud-foreign-ordinary-deposit)

### Context

The consequence above (an entity keeps the role and status of the run that
first wrote it) reached the ownership declaration. Its single-account check
(ADR 0082, `single_account_scope`) required the entity's role and status, as
well as the current mapping's status, to be in the declaration's closed
lists. A reference a later policy reclassified therefore stayed refused: the
SMBC AUD deposit ([ADR 0118](0118-smbc-aud-deposit-identity.md)) has a
policy-2 revision `provider-local` with the rule role `deposit`, on an entity
written under policy 1 as `source-account` / `unresolved`, so a
beneficial-owner declaration on it was refused with
`single_account_scope_unconfirmed`. Mizuho deposits first identified under
policy 1 are in the same position. The check only ever refused too much.

The owner decided that the check reads the role and status of the current
mapping. The status is on the mapping revision (`account_mappings.status`),
but no mapping revision stores a role: the rule's plan computes one
(`IdentityPlan.account.role`) and only the entity row keeps it, once.

### Options considered

1. **Read only the mapping's status, keep the entity's role.** Rejected: the
   AUD account's entity role is `source-account`, so the acceptance case
   stays refused.
2. **Derive the role from the mapping's reason code at read time.** Rejected:
   nothing makes a reason name one role (the rules set the two separately,
   and a later rule may pair a reason with another role), so the read would
   keep a second copy of the rules that drifts from them, and a manual
   revision's reason is free text.
3. **Add a `role` column to `account_mappings`.** Rejected: every
   positional insert of the table, in code and in tests, changes, and the
   revisions already written would still have no role.
4. **An append-only side table of the role each rule revision's plan gave
   (`account_mapping_roles`), written by the identity store.** Chosen.

### Decision

- Migration 0117 adds `account_mapping_roles(account_mapping_id, role)`:
  one row per rule mapping revision, append-only (no update, delete or
  replace), refused for a revision that is not a `rule` revision.
- `accountMapping` writes the plan's role in the batch that may append the
  rule revision, for the current revision when it is a `rule` revision at
  this run's policy version with this plan's entity, reason, label and
  status, and has no role yet. That is the revision the batch just appended,
  or an equal one written before the table existed, which therefore gets its
  role the next time a run of its version plans the reference. A manual
  revision, another version's revision or one onto another entity gets none.
- The ownership-declaration check reads the current mapping's status only,
  and its role as follows:
  - a rule revision: its recorded role;
  - a manual revision: the newest role recorded for a rule revision of the
    same source account onto the same entity. A manual assign takes its
    label and status from that reference's current claims
    (`targetMetadata`), so confirming a reclassified account by hand keeps
    its classification;
  - otherwise (a rule revision not yet seen by a run of its version, or a
    manual revision onto an entity no rule revision of the reference
    reached): the role of the entity the revision maps onto.
- Entities stay as written; reads other than the ownership check (the
  identity read's role, 区分 on the 識別 page, and collection quality's
  per-account label) keep reading the entity. Moving them is not part of
  this decision.

### Consequences

- A declaration on an account whose current mapping is individually scoped
  and whose current revision records an admitted role is accepted, whatever
  the first run wrote on the entity.
- The production AUD account and Mizuho deposits first written under
  policy 1 are admitted only after a run at their current revision's policy
  version plans the reference again (the next capture of it), because their
  revisions were written before the table. Until then they are refused as
  before. The migration writes no role of its own: a role is a rule's
  output, and replaying the rule outside an identity run would be a second
  writer of identity.
- Open limit: a manual revision onto an entity that no rule revision of its
  own reference reached takes its status from that entity's current claims
  but its role from the entity row, which may still hold a first run's
  placeholder role; a declaration on it stays refused, as before this
  amendment.
- A rule revision written while an entity's status was individual and the
  revision's is not is now refused on the revision's status alone, as before;
  the entity's status no longer adds a refusal of its own. The SBI Shinsei board
  and stage references ([ADR 0076](0076-sbi-shinsei-non-account-identity.md))
  stay refused: their current revisions are `aggregate`.
- `account_mapping_roles` is outside the source-revision ledger: no
  projection reads it.
- Each identity run writes one more statement per account plan in its
  mapping batch: a keyed read of the source account's current revision and a
  primary-key check.

### Verification

Synthetic data only:

- `services/processor/test/identity-store.test.ts`: the SMBC AUD policy-2
  revision records `deposit` while the entity keeps `source-account` /
  `unresolved`; a rule revision written without a role gains it from a run of
  its version that plans exactly it, not from an older version's run, and a
  revision with another reason gains none; the table refuses an update and a
  row for a revision that is not a rule revision.
- `packages/storage-d1/test/no-replace-rowid-migration.test.ts`: the table
  has the rowid replacement guard of migration 0106.
- `services/processor/test/ownership-review.test.ts`: a beneficial-owner
  self-declaration on an account first written as `source-account` /
  `unresolved` and reclassified by a rule revision, then confirmed by a
  manual assign onto the same entity, is planned and committed; it fails on
  the former check, and without the manual revision's fallback.
- `packages/read-model/test/ownership-declaration.test.ts` and
  `packages/application/test/card-ownership-query.test.ts`: the recorded role
  decides over the entity's, the mapping's status decides alone, a later rule
  revision without a role does not take an earlier one's, a manual revision
  onto the same entity keeps the reference's newest recorded role, and one
  onto another entity takes that entity's role.
