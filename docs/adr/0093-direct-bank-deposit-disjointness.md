# ADR 0093: Treat listed direct deposit readings at different banks as disjoint

- Status: accepted (merged 2026-11-08 in [#1195](https://github.com/risu729/kogane/pull/1195))
- Date: 2026-11-08
- Decision basis: the owner's allow-list variant of option 2, recorded at
  2026-11-08 06:59 UTC in [issue 1150](https://github.com/risu729/kogane/issues/1150).
- Amended by: [ADR 0001's amendment of 2026-11-20](0001-domain-axes.md#amendment-2026-11-20-two-references-of-one-account-entity-are-not-disjoint)
  (accepted 2026-12-04): `distinct-identified-accounts-v3` declares no pair of scopes
  whose mappings name one account entity disjoint, under any of the rules
  below. [Amendment of 2026-12-04](#amendment-2026-12-04-an-unorganized-subject-is-not-listed-apart)
  (proposed): `distinct-identified-accounts-v4` lists no subject identity has
  not organized apart from another scope of its source.

## Context

The cross-source balance policy previously required two identified accounts.
Account identity rules do not currently assign that status, so direct deposits
at different banks remained an unknown overlap. An overall known-assets
subtotal could not include these deposits even though each bank reports its
own account. An identity re-run could change mapping references cited by
ownership evidence, and is unnecessary for this limited disjointness rule.

## Options considered

1. Identify accounts from provider identifiers: broader work with privacy and
   mapping-reference consequences.
2. Declare direct deposits at different institutions disjoint, initially with
   exclusions: rejected in favor of an explicit allow-list that fails closed
   for a new source.
3. Adopt a manual relation for each pair: safe but requires repeated owner work.

## Decision

Use `distinct-identified-accounts-v2`. Preserve the existing within-source and
identified-account rules. Add cross-institution disjointness only when every
witness of both scopes has direct authority rank zero, neither scope is
aggregate or unresolved, and the metric registry resolves it to `deposit.balance`.
The source-to-institution allow-list contains SBI Shinsei, SMBC and Mizuho.
Unknown sources do not qualify even if a later registry entry describes them.

The registry currently names SBI Shinsei's yen-deposit account and top-page
account balance, SMBC Direct balance and Mizuho account-list balance. The list
uses this registry definition, never the legacy balance classification. Its
condition is that each listed screen reports that institution's own deposits.
SBI Securities buying power, Sony's balance after a transaction and Prestia's
term-deposit principal are different metrics and gain no disjointness here.

MoneyForward, lower-authority restatements, unknown metrics and unresolved or
aggregate scopes gain no new relation. Existing `connection_contains` handling
is unchanged. Multiple witnesses of one scope must all qualify at the same
institution, independently of input order.

## Consequences

The projection feeds both the latest-balances read and financial-query
holdings, so both use the same adopted set. Amounts still use exact domain
arithmetic, and different units are never added. Identity mappings, evidence,
grants and storage schemas are unchanged. The policy release participates in
the projection build digest: a later Processor tick builds a new snapshot
instead of rewriting an old one.

Production verification remains pending merge, deployment and a completed
projection tick. A read-only check must confirm a whole-store JPY subtotal
with `reasonCode: null`; no production amount or account label is recorded here.

## Verification

Synthetic projection tests cover all current listed readings, both excluded
scope statuses, lower-authority and unknown routes, unknown parsers and metrics,
and mixed witnesses in both input orders. Existing SC01 and SC06 fixtures still
retain possible duplicates. Workspace and root checks are recorded in the PR.

## Amendment 2026-12-04: an unorganized subject is not listed apart

- Status: proposed
- Decision basis: the owner chose "A+B" at 2026-12-04 15:25 UTC after the
  2026-12-04 JPY-deposit incident. Part A is this amendment; part B (the balance
  projection waits for identity before it builds) is a separate change.

### Context

On 2026-12-04 every JPY deposit in the published snapshot was
`overlap_unknown`. Identity had not organized one SMBC capture (fixed in
[#1799](https://github.com/risu729/kogane/pull/1799)), so its subject was
`unresolved`, gained no institution under this ADR, and its unknown overlap left
every bank's deposit unresolved. The review of that incident found a latent
double count the spread had hidden. SBI Shinsei reads one account through two
parsers (`sbi-shinsei-top-balances-and-activity` / `account_balance` and
`sbi-shinsei-yen-deposit-account` / `yen_deposit_account_balance`), both
`deposit.balance`. When identity has organized one capture and not the other,
the two are different subjects (`source_account:<reference>` and
`source-local:<source>:<source account>`), and the within-source rule declared
them listed apart, so both could be adopted: one account counted twice (INV06).

### Options considered

1. Keep listing every non-aggregate scope of a source apart: the double count
   stays possible whenever no other bank's unknown overlap holds the row back.
2. Require different provider source accounts for "listed apart": also closes
   the case, but reads a provider string the rule did not read before.
3. Never list a subject identity has not organized apart from another scope of
   its source: its key is not an identity reference, so whether it is another
   route to an organized account is unknown.

### Decision

Option 3, as `distinct-identified-accounts-v4`. A subject whose key starts with
`source-local:` (`UNORGANIZED_SUBJECT_PREFIX`, written by the capture through
`unorganizedSubjectScopeKey` when no sealed eligible identity run names the
observation) gains no within-source disjointness. Cross-institution
disjointness is unchanged: it already excludes `unresolved` subjects, and the
owner's 2026-11-08 rule that `aggregate` and `unresolved` scopes are never
declared disjoint by it stands.

### Consequences

While identity lags, an unorganized row of a source stays `overlap_unknown`
beside that source's other rows instead of being adopted beside them. An
unknown overlap at equal rank leaves both sides unresolved (domain step 7), so
one unorganized row also holds back the organized rows of its source in the
same metric and unit: for example every card statement month, point balance
or MoneyForward line of that source, not only deposits. Cross-bank deposits
were already held back under v3 (the 2026-12-04 incident). This is fail-closed
and consistent with INV06. Identity normally organizes a capture in the tick
that publishes it, because the identity lane runs before the projection, so
the window is short. It is longer when identity lags: a repair drain past the
sweep's per-tick bound (40 parses, 200 observations), or an identity run that
keeps failing for one capture. Part B of the same decision, the projection
waiting for identity before it builds, closes that window. Once identity
organizes the row, the rules are v3's. The release is part of the build
digest, so the first tick after deploy builds a new snapshot; nothing is
rewritten. No reason code, schema or identity mapping changes.

### Verification

`packages/read-model/test/balance-projection.test.ts` builds an organized and
an unorganized SBI Shinsei route to one account in both input orders: no
relation names the unorganized subject and both stay `overlap_unknown` (v3
adopted both). Two organized accounts of one source are still listed apart.
The processor tests that build a snapshot from distinct accounts of one source
organize them first, as the identity lane does before a build. This also closes
ADR 0001's 2026-11-20 open limit for `source-local:` subjects: they gain no
policy disjointness at all.
