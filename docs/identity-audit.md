# Production identity audit

Run
`node --experimental-strip-types services/processor/scripts/audit-identity-store.ts`
from the repository root with the existing authenticated Wrangler diagnostic
environment. This uses the existing remote D1 binding and performs only SELECT
queries in one batch; it does not trigger collection, interpretation,
deployment, or revision.

The current script requires migrations `0021_vpass_binding_lookup_plan.sql` and
`0022_identity_current_run_plan.sql` for bounded correlated lookups and many-run
current-view selection. It imports the projection's required-policy expression:
trusted Vpass bindings, every Mizuho parse
([ADR 0012](adr/0012-mizuho-identity-policy-v2.md)), every SBI Shinsei parse
([ADR 0076](adr/0076-sbi-shinsei-non-account-identity.md)) and MyJCB J-POINT
captures ([ADR 0089](adr/0089-myjcb-jpoint-identity.md)) and SMBC AUD foreign
ordinary balance captures ([ADR 0118](adr/0118-smbc-aud-deposit-identity.md))
require policy 2, SBI Securities foreign trade, positions and cash balances
captures ([ADR 0113](adr/0113-sbi-scopeless-security-identity.md),
[ADR 0117](adr/0117-sbi-foreign-account-discriminator-identity.md)) require
policy 3, while unbound or ambiguous Vpass records, other parses of those
sources and other sources retain baseline policy 1. Pending counts use eligible
identity runs, so revoked pins cannot hide outstanding work. They do not request
a replay of sources whose required policy did not change. After the SBI Shinsei
policy-2 deployment, its sealed policy-1 parses count as pending until the sweep
re-identifies them, and the board and stage observations move from
`provider-local` to `aggregate` in `account_status`. After the SBI Securities
policy-3 deployment, its sealed policy-1 foreign trade and cash balances parses
and its policy-1 or policy-2 foreign positions parses count as pending until the
sweep re-identifies them; `issues` counts `missing-security-scope` for any
observation whose security states no RIC, MIC or country, and
`missing-specificAccountCode` or `missing-accountKind` for any foreign row that
states no account discriminator, the foreign cash history's rows included (they
state none by schema). After the SMBC policy-2 deployment, its sealed policy-1
AUD balance parses count as pending until the sweep re-identifies them, and the
AUD observations move from `unresolved` to `provider-local` in `account_status`.
Do not run the full-scale audit against the pre-0022 database.

Output contains aggregate counts grouped by source and observation form, current
account and instrument status, allowlisted issue categories, integrity checks,
and current/historical pending parse counts. Unknown issue text becomes `other`
inside SQL. No account identifiers, instrument identifiers, names, monetary
values, or raw payloads are selected for output. Errors use fixed safe codes.
The report remains in the terminal; the script does not save it to the
repository.

Coverage counts eligible, successful, unsuperseded Layer B observations and
completed current Layer C interpretations. The four forms are transactions,
balances, positions, and valuations. Instrument status counts represent
instrument uses, not distinct securities. Status claims come from current
mappings, including manual revisions. Pending parse counts include successful
historical parses separately, including empty parses.

While backfill is running, pending counts and incomplete coverage are progress
indicators. Re-run after the operator confirms catch-up completion before
deciding whether work is outstanding. Integrity counters should be zero; a
nonzero counter requires investigation. The report does not establish asset
completeness, deduplication, global instrument equivalence, or portfolio totals.

The Vpass sections distinguish trusted eligible artifacts, current/historical
trusted parses, valid sealed pinned parses, current observations using those
pins, and distinct currently used card tokens. Counts never expose tokens.
`revoked_pins` counts retained historical decisions whose original evidence is
no longer trusted; this is informational, not corruption.
`invalid_current_pin_exposures` and `unpinned_durable_account_exposures` must
both be zero. Trusted eligible parse counts must equal sealed pinned parse
counts in each lineage; trusted current observation counts must equal pinned
current observation counts. An artifact can have more than one parse, and a
valid empty parse contributes no observations or currently used token, so those
different denominators must not be equated.

Current and eligible observations are explicitly materialized for aggregate
queries. Instrument uses are aggregated by source and identifier before joining
current mapping claims, avoiding repeated artifact expansion per instrument. The
full-schema local query-plan regression checks these materialization boundaries.
This is plan evidence, not a production latency guarantee.

## Classifier audit

`services/processor/scripts/audit-identities.ts` answers a different question
from the store audit above: what the identity rules plan for every published
observation of a sealed, successful financial fetch, whatever the projection has
sealed so far. It uses the same remote diagnostic binding
(`services/processor/wrangler.diagnostic.jsonc`) and only reads.

It resolves each parse the way the projection does (`identifyParse`), through
the same helpers in `packages/storage-d1/src/core/identity-store.ts`
(`parseIdentityPolicy`, `identityObservationInput`, `planObservationIdentity`;
the loop is `services/processor/src/identity-classifier-audit.ts`). Each parse
gets the standard request the sweep makes, so it is resolved under the version
its source's policy module selects (the required versions listed above, and the
base version when a module falls back). A Vpass card row of a parse with exactly
one trusted binding carries that binding, so it plans the token-bound account
rather than the run-scoped ordinal; a still-effective manual decision on the
run-scoped reference is kept with `manual-run-scoped-account-mapping-preserved`,
as the projection keeps it. Policies and bindings are read from today's
evidence, so a parse is reported as a standard request would identify it now,
not as an older sealed run recorded it. Statuses are the plan's, not the current
mapping's: a manual revision of a mapping does not show here (the store audit
above reports current mappings). The script has no newest-policy mode: it
reports what the projection plans, and the output line that carries the
inventory says so (`"policy":"per-parse-required"`).

Output is one progress line per form, the scope and inventory line, then one
line per source with: `observations`, `forms` (form and dataset),
`policyReleases` (parses with at least one published observation, per release,
e.g. `vpass-card-binding-v2`, `identity-default-v1`), `policyFallbacks` (those
of them whose source family did not apply, as `family:reason`, e.g.
`vpass-card-binding:binding-missing`), `accountStatus`, `accountRoles`,
`issues`, `instrumentStatus`, `instrumentKinds`, `unknownUnitCodes` (allowlisted
unit codes only, else `unprintable-unit-code`), `noInstrument`,
`duplicateRoles`, `resolverErrors` (rows whose stored extra is not an object or
that the resolver refused), and the sizes of the distinct source-account and
planned account-key sets. References, tokens, labels, amounts and payloads stay
in memory; errors print `identity-audit-failed-safe`.

`--binding-evidence` instead counts Vpass card-list entries (redacted references
and ordinal names) and V Point bucket type and expiry tuples; it does not
classify.

Releases and fallback reasons are code literals of the policy modules, never
stored text. `services/processor/test/identity-classifier-audit.test.ts` checks
on a synthetic store that the audit's per-source status, issue and release
counts equal what `identifyParse` stored, for a trusted and an unbound Vpass
capture, an SBI Securities parse at base policy 1, and a source with no policy
module; that each row was resolved at its run's stored version and with the
binding exactly when the run pinned one (no observed shape of a base-policy
parse plans differently under the newest rules, so the counts alone would not
show a dropped version); and that a manual mapping on the bound card's
run-scoped reference is reported as
`manual-run-scoped-account-mapping-preserved`.

## Recorded SBI checkpoint

The live read-only D1 snapshot at `2026-09-08T01:09:45.787Z`, after the SBI
catch-up command reached `processedRuns=0`, showed 12,027 eligible SBI
observations and 12,027 current interpretations: 1,102 balances, 1,226
positions, 1,377 transactions, and 8,322 valuations. All 382 eligible current
parses and 22 eligible historical parses were complete. The seven integrity
counters in that snapshot were zero; the later eighth check additionally
compares seal counts with Layer B evidence counts. Other sources were still
being processed, so this checkpoint does not claim completion across all
sources. The snapshot is historical evidence and must not substitute for the
final live audit.
