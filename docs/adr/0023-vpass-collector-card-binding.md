# ADR 0023: Do not trust a card binding for collector-vpass runs until the collector writes one

- Status: accepted (merged 2026-09-27 in #260); amended to implement option 3
  (see [Amendment](#amendment-option-3-implemented)), merged 2026-09-27 in #273;
  amended by [ADR 0029](0029-data-classification-and-unkeyed-identity.md) (the
  token is derived without a key; see
  [Amendment: ADR 0029](#amendment-adr-0029-the-token-needs-no-key)); noted on
  2026-09-27 that both stated-total fields are on the live site (see
  [Note](#note-2026-09-27-both-stated-total-fields-are-on-the-live-site)); a
  counts-only statement shape diagnostic added (accepted, merged 2026-10-10 in
  [#676](https://github.com/risu729/kogane/pull/676); see
  [Counts-only shape diagnostic amendment](#counts-only-shape-diagnostic-amendment-2026-10-10));
  the hold released by
  [ADR 0083](0083-release-vpass-collector-statement-pages.md) (2026-11-07, see
  its amendment); option 8 amended to leave a finalized page's `45` and `4C`
  header rows out of the count (accepted, merged 2026-11-20 in
  [#1448](https://github.com/risu729/kogane/pull/1448); owner decision D1; see
  [Amendment (2026-11-19)](#amendment-2026-11-19-a-finalized-pages-45-and-4c-header-rows-are-not-counted))
- Date: 2026-09-26
- Carried by:
  [identity operations](../identity-operations.md#collector-vpass-runs-bind-in-their-own-run),
  [collection: Vpass](../collection.md#vpass-servicescollector-vpass-kogane-vpass-collector-poc),
  [observations: Vpass](../observations.md#vpass-json-statement-observations),
  `services/collector-vpass/test/shared-collection.test.ts`

## Context

A Vpass row is recognised as a card purchase only when its identity run used
the trusted card binding (`VPASS_STABLE_IDENTITY_FAMILY`, identity policy 2,
[identity operations](../identity-operations.md#policy-2-trusted-vpass-sidecar-upgrades)).
The Vpass collector is switching its terminal producer from `vpass-json`,
which never registered, to `collector-vpass` (#259, ADR 0014 on that branch).
Every Vpass run in CORE so far was registered by the retired importer under
`collector-r2-importer`. #259 shows on synthetic data that a collector-vpass
capture of a card-month makes the importer's capture non-current, the purchase
lane retires the importer-era events, and the collector's rows are skipped as
`account_not_resolved`, so nothing replaces them. The question here is whether
collector-vpass runs can bind under the same trust rule.

What the binding requires, read from the code:

- **Where the rule lives.** The view `trusted_vpass_card_bindings`
  (migration 0020, recreated without the window count by 0021) is the only
  place the producer is pinned. `vpassPolicy` in
  `packages/storage-d1/src/core/identity-policies/vpass.ts` reads that view in
  `evidenceSql` and `loadEvidence`; `requiredIdentityPolicySql` takes the
  policy's `evidenceSql`, and the triggers on `identity_vpass_bindings` and
  `identity_run_seals` and the view `eligible_identity_runs` all join the
  same view. No code names a producer.
- **What the view accepts.** A financial run of source `vpass` and producer
  `collector-r2-importer` whose acquisition session has the namespace
  `vpass-worker-card-v1`, a card unit `card-NNN`, and a sibling fetch run in
  the **same session, source and producer** whose run key is
  `card-NNN-vpass-card-binding-v1`, holding exactly one card unit keyed
  `vpass-card-v1-<64 hex>` and exactly one `collector_derived` artifact
  `card-identity-binding.json` (dataset `card-identity-binding`, format
  `vpass-card-identity-binding-json` version `1`), both runs successful and
  the unit's terminal report a success.
- **Where the token came from.** The importer
  (`services/collector-r2-importer/src/vpass-identity.ts`, removed in #203)
  read the raw snapshot the legacy collector kept in its own bucket, took
  `externalId`, `globalid` and `cardCode` from the card-selection response's
  `header.vpSessionBean`, checked them against the discovery response and the
  card inventory, and stored only
  `vpass-card-v1-` + HMAC-SHA-256 of
  `["vpass-card-binding-v1", externalId, globalid, cardCode]` under the
  fingerprint key version `collector-r2-v1`
  ([Vpass card binding](../vpass-card-identity.md)).

What `services/collector-vpass` writes today in its shared-R2 run
(`src/shared-collection.ts`):

- No binding at all: a card run holds the three sanitized envelopes, the
  statement pages and `manifest.json`; there is no `collector_derived`
  artifact and no second run.
- No way to derive one later: the sanitizer replaces every key naming a
  session, so `vpSessionBean` and the tuple inside it are redacted before
  anything is stored, and the Worker has no fingerprint secret
  (`wrangler.jsonc`, `Env` in `src/worker.ts`). The raw responses exist only
  in the Worker's memory during a run.
- A different run shape: the Processor registers a shared-R2 terminal with
  the session namespace `shared-r2` and the run key
  `<runId>:terminal-registration-v1`
  (`packages/application/src/collection/descriptors.ts`), so neither the
  view's namespace condition nor its sibling-run join could match a collector
  run even if a binding run existed.

And what account a collector row resolves to. The source-account reference is
`identityKey("sa", [source, producer, account key])` and the account entity is
derived from that reference (`packages/storage-d1/src/core/identity-store.ts`).
Without a binding, a collector row gets the run-scoped key
`["vpass:card-NNN", "fetch-run", <run id>]`, an `unresolved` account per run.
With a trusted token it would get `["vpass:card", <token>]` under the producer
`collector-vpass`: a different source account and a different account entity
from the importer-era rows even for the same token, so their mappings and
manual decisions would not carry over either.

## Options considered

1. **Admit `collector-vpass` in the view (a new migration).** Rejected: no
   collector run can meet the rest of the rule, so the view would return the
   same rows as today. Making it match would mean dropping the sidecar or the
   session and run-key joins, which is binding on weaker evidence.
2. **Carry the importer's binding to a collector run of the same card
   ordinal.** Rejected: an ordinal is a position in the provider's card list,
   not identity ([Vpass card binding](../vpass-card-identity.md)), and the
   importer's binding proves only that the importer's own session saw that
   card at that position.
3. **Have the collector write an equivalent binding, then admit it.** The
   Worker holds the raw selection and discovery responses before it
   sanitizes them, so it could apply the importer's checks and HMAC in
   memory and store only the token. Deferred, not rejected: it needs the
   owner to provision the fingerprint secret on the collector Worker (the
   token equals the importer's only if the key is the same `collector-r2-v1`
   key, which cannot be checked from this repository), a binding artifact in
   the collector's terminal with a registered dataset, a new branch of the
   view for the shared-R2 run shape (a migration), a check that the current
   client's responses still carry the tuple, and an identity decision on
   whether a token under a new producer maps to the importer-era account
   entity (today it does not, see above). Each of these is a design change
   of its own.
4. **Record the gap and hold the switch.** Chosen for now.
5. **Map each collector account to the importer-era account by an explicit
   identity decision.** The identity operations already let an operator
   revise a source reference's mapping to an existing account
   ([identity operations](../identity-operations.md)), and a row whose
   mapping names a resolved account is not skipped as `account_not_resolved`.
   Rejected: without a binding every collector run gets its own run-scoped
   source reference, so the decisions would be one per card per run, forever
   (the collector runs daily); and the collector stores nothing that could
   support the claim, because the sanitizer replaces the card names and the
   session bean, so each decision would rest on the card's ordinal and the
   operator's memory. That is option 2 made by hand: the decision log would
   record an assertion no stored evidence can audit. An explicit decision
   stays the right tool for the one step option 3 leaves open, mapping a
   collector token's durable source account to the importer-era account once
   per card, where the evidence (the same HMAC token under the same key) is
   stored and checkable.

## Decision

The decision below was the state until the amendment; the
[amendment](#amendment-option-3-implemented) implements option 3 and replaces
its first two points and the hold's release condition.

- Nothing about the trust rule changes: `trusted_vpass_card_bindings` keeps
  accepting only the importer's runs, and no migration is added.
- collector-vpass runs have no trusted binding. Their rows resolve to
  run-scoped `unresolved` accounts under the producer `collector-vpass`, and
  card purchase recognition skips them as `account_not_resolved`.
- Collector-vpass captures must not become parseable in production (#259
  together with the registration dataset change) until option 3 is decided
  and implemented, unless the owner accepts that the importer-era Vpass
  purchases of every re-captured card-month leave the captured and authorized
  totals.
- The hold is enforced, not only ordered: the registration dataset change
  (ADR 0022) withholds the parser dataset from the Vpass collector's
  artifacts, so they register with no dataset and are never parsed, whatever
  order #259 and that change merge in. Only the change that implements
  option 3 releases the Vpass dataset, and it amends this ADR when it does.
  On `main` today the collector's artifacts carry no dataset either, and its
  producer `vpass-json` has no ingest route.
- `services/collector-vpass/test/shared-collection.test.ts` pins the facts
  this decision rests on, so a change to them fails a test and reopens it.

## Consequences

- Once a collector-vpass capture of a card-month is parsed, card usage for
  that card-month switches to the collector's rows (the currentness ranking
  ignores the producer), those rows show an unresolved account, and the
  purchase lane retires the importer-era events of that card-month without
  replacement. The retired revisions stay readable and nothing is counted
  twice. The captured and authorized totals drop by those events, and the
  retired events are counted as unresolved in the summary (#259's test), so
  the drop shows as unresolved rows rather than as less spending with no
  reason.
- Holding the switch leaves Vpass on the importer-era evidence, which no
  longer grows: new Vpass statement months are not observed until option 3
  lands or the owner accepts the loss above.
- Existing bindings, identity runs, mappings and decisions are untouched.
- If option 3 is implemented, the same card-month still churns once (the
  recognition key carries the producer), and account continuity for the
  importer-era mappings needs either the identity decision named in option 3
  or one explicit account-mapping decision per card by an operator.

## Verification

- `services/collector-vpass/test/shared-collection.test.ts` ("ADR 0023"): a
  card run whose selection and discovery headers carry a synthetic session
  bean stores no `card-identity-binding.json` and no `collector_derived`
  artifact, no stored byte holds the external id, global id, card code or a
  `vpass-card-v1-` token.
- Read from the code on main at `bd3f1a5`, not tested here: the view, trigger
  and policy references (migrations 0020/0021, `identity-policies/vpass.ts`,
  `identity-store.ts`, `packages/identity/src/other.ts`) and the registration
  namespace and run key (`createRunRequest` in
  `packages/application/src/collection/descriptors.ts`).
- The retirement without replacement is #259's
  `services/processor/test/card-purchase-producer-switch.test.ts` (Vpass).
  That test records the collector capture under the importer's session
  namespace; registration would record `shared-r2`, which does not change
  its result.
- The enforcement of the hold is ADR 0022's, and is verified by that
  change's tests, not here.
- Not verified: whether the collector's current responses still carry the
  session bean, and whether the owner still holds the `collector-r2-v1` key.

## Amendment: option 3 implemented

- Status: accepted (merged 2026-09-27 in #273)
- Date: 2026-09-26
- Carried by:
  [identity operations](../identity-operations.md#collector-vpass-runs-bind-in-their-own-run),
  [collection: Vpass](../collection.md#vpass-servicescollector-vpass-kogane-vpass-collector-poc),
  [Vpass card binding](../vpass-card-identity.md#the-collectors-binding-adr-0023-adr-0029),
  `services/collector-vpass/src/card-binding.ts`,
  `packages/storage-d1/migrations/core/0055_vpass_collector_card_binding.sql`,
  `packages/storage-d1/src/core/identity-store.ts` (`accountEntityId`),
  `services/processor/test/vpass-collector-binding.test.ts`,
  `services/processor/test/vpass-binding-view.test.ts`

### Context

Option 3 named five open parts: the fingerprint secret on the collector, a
binding artifact with a registered dataset, a view branch for the shared-R2
run shape, whether the current responses still carry the tuple, and whether a
token under a new producer maps to the importer-era account entity. Building
it found a sixth. The collector's card unit declared `coverageStatus:
partial` on every successful run. Registration maps a unit's coverage to its
terminal report (`unitReportRequest` in
`packages/application/src/collection/descriptors.ts`: `complete` is
`success`, `partial` is `partial`), and `observation_fetch_runs` reports a run
`partial` when any unit report is not a success. The trusted view requires a
successful financial run, and `current_identity_observations` and the card
usage identity lookup read only successful runs, so a registered collector
card run would never bind and its rows would never have a current identity,
binding or not. The importer reported its card units as `success`.

### Options considered

For where the binding lives:

1. **A sibling run, as the importer wrote it.** Rejected: a shared-R2 terminal
   is one run, so a sibling would be a second terminal per card, registered on
   its own and possibly on another tick, and the view would have to join two
   registered runs by a registration run key. The card's own run is written
   terminal-last, so the binding and the capture it binds are one atomic,
   sealed record.
2. **A second unit of the card's own run.** Chosen. The token stays a unit key,
   which is where the view and the pin triggers read it.

For the view:

- **0021's select byte for byte, `UNION ALL` the collector's select.** Rejected
  as the shipped text, kept as the specification: `eligible_identity_runs` joins
  the view, SQLite does not flatten a compound view into a join, and the planner
  then materializes every row of the view behind an automatic index on each
  current identity read.
- **One select whose binding-run join finds the sibling run for the importer
  and the financial run itself for the collector.** Chosen, proven equal to
  the union on random stores, with 0021's plans.

For account continuity (the source-account reference includes the producer):

3. **Derive the entity from the token alone, for every producer.** Rejected:
   it changes the entity id of every importer-era token, so continuity would
   need a new mapping revision for every importer-era source account, and the
   entity ids already recorded in decisions and purchase events would name an
   entity no current mapping points at.
4. **Derive a trusted token's entity from the importer's reference for that
   token.** Chosen. The importer-era entity ids are unchanged, and a
   collector's source account for the same token maps to the same entity by
   rule. The token is the evidence in both cases; the producer only says who
   derived it.
5. **An explicit operator decision per card** (the original option 5's
   remaining use). Kept for the cases option 4 cannot cover (below), not as
   the default: the evidence is stored and mechanical.

For the card unit's coverage:

6. **Keep `partial` and change registration.** Rejected here: the mapping
   decides what every registered run of every source means, and changing it
   is a registration contract change (its version, re-registration) with its
   own decision.
7. **Declare the card unit `complete` unconditionally.** Rejected in review:
   the unit did collect every month the provider listed (any failure fails
   the run), but inside a month the walk (`collectMonth` in `src/worker.ts`)
   ends on the first empty page without checking the provider's stated row
   count, so `complete` would guess that each month is whole, which ADR 0026
   and ADR 0004 forbid.
8. **`complete` only when every walked month's captured rows equal the
   provider's stated total.** Chosen. The plan reads the stored pages of each
   month: the rows are the pages' `meisaiList` entries, the stated total is
   `webMeisaiTopK3Vo.allCnt` on a finalized statement page or `total` on a
   customized one (the last value the pages carry, the one the walk stopped
   on). A month is `complete` when the two are equal,
   `stated_total_unverified` when no page states a total or the value is not
   a non-negative integer, and `stated_total_mismatch` when they differ; a
   card with no month is `statement_months_absent`. The card unit is
   `complete` only when every month is, and `partial` otherwise, so the run
   registers `partial` and nothing binds. Nothing is rescaled or inferred from
   the count. The rolling window of months stays on the run's
   `coverageStatus: partial` and on the `statement-months` range.
   (Amended 2026-11-19: on a finalized page the `45` and `4C` header rows are
   not counted, since `allCnt` does not count them; see
   [the amendment](#amendment-2026-11-19-a-finalized-pages-45-and-4c-header-rows-are-not-counted).)

### Decision

- **Collector.** `services/collector-vpass/src/card-binding.ts` derives the
  token in memory before sanitizing, with the importer's tuple, checks, HMAC
  construction and key version `collector-r2-v1`, keyed by the optional Worker
  secret `VPASS_CARD_BINDING_KEY`. It fails closed: no secret, a malformed
  secret, no tuple, a malformed tuple, an ambiguous inventory or a
  selection that disagrees with discovery stores the run without a binding and
  logs one closed code. It never stores or logs a tuple value. With a token,
  the run holds a second `card` unit keyed by the token (`complete`, one
  artifact) and `card-identity-binding.json` (`collector_derived`, one
  `extracted` step `vpass-card-binding` v1 with no input artifact, so its
  lineage registers as `source_bytes_not_available`). The card unit is
  `complete` only under option 8's check, otherwise `partial`; the run's own
  coverage stays `partial`. The per-month counts, stated totals and codes are
  in the run's `manifest.json`, and the card's code is in the persist
  diagnostic (`coverage`).
- **Registration.** `VPASS_CARD_BINDING_DESCRIPTOR` names the dataset
  `card-identity-binding` and format `vpass-card-identity-binding-json`
  version `1` for exactly that source, key, role and media type. It is not a
  parser dataset, so it is kept out of ADR 0022's `ARTIFACT_DATASETS`, whose
  every entry is a dataset a registered parser accepts, and out of the Vpass
  withholding: the binding registers from the first collector run that
  carries one. No terminal registered before carries this artifact, so no
  registered descriptor changes and the contract stays
  `terminal-registration-v2`. `scripts/artifact-datasets.test.ts` pins it.
- **View.** The specification is migration 0021's select, unchanged, `UNION
  ALL` a shared-R2 select with the same requirements: a visible artifact of a
  successful, sealed Vpass run; the
  financial unit `card-NNN` of kind `card`; one binding unit of kind `card`
  keyed `vpass-card-v1-<64 lowercase hex>` with a successful terminal report
  and no other report; the binding artifact with the exact key, role,
  dataset, format and version. Where the importer's branch finds the binding
  in a sibling run by the key `card-NNN-vpass-card-binding-v1` in the same
  session, source and producer and requires that run to be the only one with
  that key and to hold one unit and one binding artifact, the new branch
  requires producer `collector-vpass`, namespace `shared-r2`, a run key naming
  the same ordinal (`*-card-NNN:terminal-registration-v<N>`), no unit in the
  run other than the two, and no second binding artifact in it. Migration
  0055 ships that specification as one select, not as the union: a compound
  view is not flattened into the join inside `eligible_identity_runs`, and
  SQLite then materializes the whole view behind an automatic index on every
  current identity read (the read model's keyed readiness plan test caught
  it). In the one select the collector's "binding run" is the financial run
  itself, reached by its own session, source, producer and run key, which
  `fetch_runs` holds unique; the specification is kept frozen in
  `services/processor/test/vpass-binding-legacy-sql.ts` and the shipped view
  is proven to return exactly its rows. Policy 2's evidence and loader,
  `requiredIdentityPolicySql`, the pin and seal triggers and
  `eligible_identity_runs` read the view by name and are unchanged.
- **Accounts.** `accountEntityId` derives the entity of a trusted Vpass token
  (`["vpass:card", token]` with the store-verified binding) from
  `identityKey("sa", ["vpass", "collector-r2-importer", key])`; every other
  entity is derived from its own reference as before. The resolver gives
  collector bindings the reason `verified-collector-durable-card-binding`.
- **The hold.** This change does not release the Vpass parser dataset: `vpass`
  stays the one entry of ADR 0022's `WITHHELD_ARTIFACT_DATASETS`, and the
  collector's statement pages still register without a dataset. The withheld
  rule is updated deliberately to the role the collector now writes
  (`sanitized_provider_capture`), and its release condition to the one below;
  `scripts/artifact-datasets.test.ts` pins both. The earlier
  decision that "only the change that implements option 3 releases the Vpass
  dataset" is narrowed: releasing it is a later change, made only after this
  change is deployed, the owner has set the secret, the token check in
  [identity operations](../identity-operations.md#collector-vpass-runs-bind-in-their-own-run)
  shows the collector's tokens are the importer's, and the persist
  diagnostics show card units reaching `complete` (option 8).
- **The owner's one action** is to set `VPASS_CARD_BINDING_KEY` on
  `kogane-vpass-collector-poc` to the retired importer's
  `ORIGIN_FINGERPRINT_KEY`
  (`wrangler secret put VPASS_CARD_BINDING_KEY --name kogane-vpass-collector-poc`,
  entering the 64 lowercase hex characters at the prompt), then to run the
  read-only token check after the next collection.

### Consequences

- With the secret and the tuple, a collector card run binds, identity policy 2
  resolves its rows to the token, and they map to the importer-era account
  entity. Once the pages are parsed, each re-captured card-month churns once:
  the importer's purchase event is retired and the collector's is recognised
  on the same account; nothing is counted twice and the retired revisions stay
  readable.
- What carries over is what is keyed by the entity: its label, role and
  status, ownership links on `account:<entity>`, and the `account_id` of
  purchases and settlements. What does not: the importer's source account
  keeps its own mapping revisions and manual decisions, and the collector's
  source account starts at its own rule revision. An operator's re-mapping of
  the importer's source account to another entity is not followed; the
  collector's source account needs the same decision again. Run-scoped manual
  decisions stay on their run. Recognition keys carry the producer, so no
  purchase event is carried over; each is recognised again.
- A secret that is not the importer's key derives other tokens: those cards
  become new entities with nothing carried over (still nothing counted twice).
  The bindings it registered stay (evidence is append-only); the token check
  before the release exists to catch it.
- Without the secret, or if the provider no longer sends the tuple, nothing
  binds and the earlier consequences hold.
- Collector card runs whose every month meets its stated total register as
  `success` from this release on; the others, and terminals written before,
  register `partial` and stay unreadable to identity. None of them has been
  parsed. Whether production finalized statement pages carry `allCnt` is not
  shown by any fixture in this repository: if they do not, every such month
  is `stated_total_unverified`, no card binds, and the diagnostics say so.
- The same unit-coverage mechanism applies to other collectors; ADR 0026
  records what each collector's successful unit declares, Vpass's rule
  included.

### Verification

- `services/collector-vpass/test/shared-collection.test.ts` ("ADR 0023"): the
  token equals the importer's construction written out independently, and a
  known-answer vector computed from the retired importer's own code (from git
  history) and a second HMAC implementation on a synthetic tuple and key; the
  run's units, the artifact's role, unit and step, and its payload; no tuple
  value in any stored byte and the token only in the terminal and the binding
  object; the token is the same across sessions and ordinals and differs by
  key and tuple; each fail-closed code, with no binding stored. ("ADR 0023
  option 8 / ADR 0026"): stated totals met across pages and both statement
  shapes give a `complete` unit; a short, long, missing or unparsable total
  and a card with no month each give a `partial` unit with its code in the
  diagnostic.
- `services/processor/test/vpass-collector-binding.test.ts`: the collector's
  real plan, persisted and registered on every CORE migration plus the
  operator bootstrap, seals as a successful run whose binding has the
  dataset, format and lineage above; the view admits its four financial
  artifacts with that token; a statement page parsed by the deployed parser
  is identified under policy 2 through the pin and seal triggers and appears in
  `current_identity_observations` on `["vpass:card", token]`. Without the
  secret the view is empty and the rows are run-scoped and unresolved. With
  the secret but a month short of its stated total the card unit and the run
  are `partial` and the view reads no binding. In the
  card world: the view's guards (importer producer, namespace, run key, a
  third unit, a second binding, a non-success binding report, a malformed
  token, no binding); the importer-era event of a card-month retired and
  recognised once under the collector's producer on the same account entity,
  both source accounts mapped to it, totals unchanged and every prior row
  kept; without a binding, `account_not_resolved`; under another key, a new
  entity and nothing counted twice.
- `services/processor/test/vpass-binding-view.test.ts`: on 60 random stores
  (both binding shapes, and wrong producers, namespaces, run keys, unit kinds
  and keys, token shapes, reports, artifact fields, extra units, extra
  bindings, failed and hidden runs and artifacts) the shipped view returns
  exactly the specification's rows, and its importer rows are exactly
  migration 0021's; so it does on three scaled stores of 600 sessions each;
  eight mutations of the shipped select are each caught.
- `services/processor/test/binding-query-plan.test.ts`: after 0055 the lookup
  by artifact, the correlated lookup, the policy loader's lookup and the two
  identity views take 0021's plan steps, except that the identity views reach
  the binding run by its unique key instead of its row id; no scan, automatic
  index or co-routine is added, without table statistics. The read-model and
  application plan suites (keyed card settlement readiness) pass on it; they
  failed on the union form.
- `packages/identity/test/identity-other.test.ts`: the collector's token keys
  the same account reference as the importer's.
- Not verified: whether the provider's current responses still carry the
  session bean (no provider was contacted), whether the owner's key is the
  importer's (the token check after deploy answers it), and whether
  production finalized statement pages carry `allCnt` (option 8; the
  diagnostics answer it). The MyJCB statement is
  read from its collector's plan output and the registration code, not from a
  registered MyJCB run.

## Amendment (ADR 0029): the token needs no key

2026-09-27. [ADR 0029](0029-data-classification-and-unkeyed-identity.md)
classifies the Vpass card tuple as a provider-local opaque identifier that
central storage may hold, so the HMAC above, justified only by the old policy
line that provider identifiers were not copied into central storage, is no
longer needed, and the importer's key is lost. The collector now derives
`vpass-card-v2-` + SHA-256 of
`JSON(["vpass-card-binding-v2", externalId, globalid, cardCode])` with the same
checks and closed codes, minus `binding_key_absent` and
`binding_key_invalid`, which can no longer occur. `VPASS_CARD_BINDING_KEY`
and the owner action above are removed. Migration 0057 recreates the trusted
view and rebuilds `identity_vpass_bindings` so both admit `vpass-card-v1-` and
`vpass-card-v2-` tokens and nothing else. A card's v1 and v2 tokens are
different values and so different account entities; joining them is a
separate decision, now the one-time identity-value rewrite of
[ADR 0030's amendment](0030-identity-crosswalk.md#amendment-2026-09-28-a-one-time-identity-value-rewrite-replaces-the-crosswalk)
(2026-09-28), which replaced the crosswalk first decided there. The text
above is left as it was decided.

## Note (2026-09-27): both stated-total fields are on the live site

- Status: accepted (merged 2026-09-28 in #320)
- Date: 2026-09-27
- Carried by: `services/collector-vpass/src/provider-count.ts`,
  `services/collector-vpass/src/statement-walk.ts`,
  `services/collector-vpass/src/shared-collection.ts` (`monthCheck`),
  `services/collector-vpass/test/statement-walk.test.ts`,
  `services/collector-vpass/test/shared-collection.test.ts`,
  [Vpass Android API: statement response fields](../vpass-android-api.md#statement-response-fields-live-2026-09-27),
  [collection: Vpass](../collection.md#vpass-servicescollector-vpass-kogane-vpass-collector-poc)

### Context

The owner's agent opened the statement page of the live site for all seven
cards and reported field names and JSON types only, no values. The page calls
`multicard/dropdownlist_init/v1`, `web_meisai/web_meisai_top/v1`,
`meisai/meisai_ans/v1` and `multicard/operation_card_update/v1`. Five cards
answer with `WebMeisaiCommonDisplayServiceBean` and
`WebMeisaiTopDisplayServiceBean`; the latter's `webMeisaiTopK3Vo` carries
`allCnt` as a **string**, beside `rowCnt`, `limitCnt`, `dispCnt`, `pageNo`,
`lastPage`, `nextPageRow`, `prevPageRow` and `payTotal`. Two cards answer with
`CustomizedMeisaiAnsDisplayServiceBean`, whose `total` is a **number**, beside
`responseCnt`, `pageSize` and `pageFlg`. Option 8's open question ("whether
production finalized statement pages carry `allCnt`") is answered: both
stated totals are present. If a card still logs `stated_total_unverified`,
the cause is how the value is read, which this note checks.

### Options considered

1. **Read `lastPage` and `pageNo` to stop the finalized walk and to require
   "last page reached" for `complete`.** Rejected: only the fields' presence
   was reported, not their types or what their values mean (a page number, a
   flag, a row index), so using them would guess provider semantics
   (ADR 0004).
2. **Stop the finalized walk once the captured rows reach `allCnt`.**
   Rejected: the walk would then stop on the same number the month check
   compares with, and the check could no longer catch a walk that stopped
   early.
3. **Keep the walk's stops and the coverage rule; read every stated count
   through one exact reader and prove it on the observed types.** Chosen.

### Decision

- The month check already read `allCnt` as a digit string or a number (since
  #273), so a string `allCnt` is not a cause of `stated_total_unverified`.
  The check, the Worker's walk and both Node clients now share one reader,
  `providerCount`: a non-negative safe integer number, or a string of ASCII
  digits only whose value is a safe integer; a sign, a space, a separator, a
  decimal point, full-width digits or an unsafe value is no count (the walk
  treats it as absent, the check reports `stated_total_unverified`). Before
  this, the walk and the clients accepted any digit string, however long, and
  any integer number, negative or unsafe. What follows from the stricter read
  on such a value: a finalized `allCnt` or `nextPageRow` no longer triggers
  the stated-total stop, so the walk runs to its first empty page (or fails
  the card on a bad cursor); a customized `total` falls back to the rows
  counted so far; a `pageSize` falls back to 100 rows instead of being
  clamped to 1. The month check's only change is one digit wider: a 16-digit
  string that is a safe integer is now read, where its old reader stopped at
  15 digits.
- The Worker's month walk moves unchanged from `src/worker.ts` to
  `src/statement-walk.ts` so it can be driven by a synthetic provider. What
  it does, stated precisely (option 7 above described only its fallback): a
  finalized month stops after a page whose `allCnt` is less than its
  `nextPageRow`, or on an empty page after the first, and asks for the next
  page with `nextPageRow` as the cursor; a customized month stops once its
  rows reach `total` and `pageFlg` is `1` or `3`, or on an empty answer page.
- The coverage rule is unchanged: a month is `complete` only when its captured
  rows equal the stated total the last page carries. The walk ends only on a
  stated-total stop, on an empty page, or by failing the card, and an empty
  page that ends a short walk leaves the rows below the total, so equality
  already implies the walk passed the month's last row; "the last page was
  reached" adds no independent signal that the observed fields give.

### Consequences

- Nothing a stored terminal says changes, and no run registered before
  changes. A `stated_total_unverified` month now means the stated value is
  absent or not an exact count; with both fields observed present, the next
  collection's persist diagnostic (`coverage`) shows whether any month still
  reports it.
- Limit: the walk still ends on the first empty page when the finalized
  page's `allCnt` or `nextPageRow` is unreadable, and it does not use
  `pageNo`, `lastPage`, `rowCnt`, `limitCnt`, `dispCnt`, `prevPageRow` or
  `responseCnt`. A finalized page where the stated-total stop does not fire
  and whose `nextPageRow` is missing, empty or repeats an earlier cursor, and
  that is not an empty page after the first, fails the card with
  `invalid page cursor`. The meaning of `nextPageRow` (read as the next
  page's first row) and the type of every field except `allCnt` and `total`
  have not been observed.

### Verification

- `services/collector-vpass/test/statement-walk.test.ts`: `providerCount`
  reads numbers and digit strings as the same value and reads signs, spaces,
  separators, decimals, exponents, hex, full-width digits, empty strings and
  unsafe values as no count. The finalized walk, on synthetic pages in the
  observed shape with `allCnt` a string and `nextPageRow` a string or a
  number, sends no request past the last page and the month is `complete`;
  a month short of its total is `stated_total_mismatch`, and one whose
  `allCnt` is not a count ends on its first empty page as
  `stated_total_unverified`. The customized walk, with a numeric `total`,
  stops at the total without another request, and an empty answer page short
  of it is `stated_total_mismatch`. A negative or over-long `allCnt`, which
  the old reader took as a count and stopped on, now walks to the first empty
  page and is `stated_total_unverified` (added in review; it fails against
  the old reader).
- `services/collector-vpass/test/shared-collection.test.ts`: the fixtures'
  `allCnt` is a string; a stated total reads the same as a number or a digit
  string; nine malformed strings are `stated_total_unverified`.
- `services/processor/test/vpass-collector-binding.test.ts` and
  `services/processor/test/collector-plans.test.ts`: the registered plans
  state `allCnt` as a string and still seal, bind and register as before.
- Not verified: no production diagnostic or stored page was read for this
  note; whether any live month logs `stated_total_unverified` or
  `stated_total_mismatch` is answered by the next collection's diagnostics.

## Counts-only shape diagnostic amendment (2026-10-10)

Status: accepted (merged 2026-10-10 in #676).
Amended 2026-11-19: the natural-run aggregates this amendment waited for
were read, and on the owner's decision D1 the month check no longer counts a
finalized page's `45` and `4C` rows
([amendment](#amendment-2026-11-19-a-finalized-pages-45-and-4c-header-rows-are-not-counted)).
The text below is left as it was decided.

### Context and options

`stated_total_mismatch` does not distinguish a short page walk from a
different granularity of display rows and the provider's stated total.
Finalized pages can contain display rows (`45`, `4C`, `4K/002`) and detail
rows (`4K/005`, `4K/007`). Their presence alone does not establish what
`allCnt` counts. Changing coverage to count only detail rows, or changing
pagination without observed semantics, would guess (ADR 0004). Keeping only
the old mismatch code would not help distinguish these possibilities.

### Decision

After a normal card persistence attempt returns, aggregate only its statement
pages already in memory and emit one separate `vpass-statement-count-shapes`
record. Do not make a provider, D1 or R2 request for this diagnostic and do not
change the persistence outcome, artifacts, pagination or coverage rule.

The record groups counts by `finalized`, `customized` or `unknown` family:
months, pages, rows, the five closed row kinds above plus `other`, unreadable
pages and missing row lists. It counts month-level relations (`equal`,
`short`, `excess`, `unverified`) of all rows and recognized detail rows to
the last page's total; total stability (`stable`, `changed`, `unverified`);
and whether that last total is less than the last cursor (`yes`, `no`,
`unverified`). Mixed/unknown families and unknown finalized row shapes do
not become detail-count evidence. No total, cursor, month, card, run id,
amount, provider text or raw value appears in the new record.

The diagnostic is bounded to 24 months, 100 pages per month, 5 million
characters per page, 20 million overall, and 100,000 rows. These are safety
limits, not claims about provider limits. Any bound or unexpected failure
emits only `unavailable` / `count_diagnostic_unavailable`, with no partial
counts. Logging failure is swallowed without another attempt.

### Consequences and verification

Count equality is investigation data, not coverage proof; in particular,
equality with a last total does not establish a stable total across pages.
The existing `stated_total_mismatch` stays partial even when the diagnostic's
recognized detail count equals the total. Missing diagnostics are unknown,
not zero. Production semantics and the mismatch cause remain unverified until
a later authorized read of natural-run aggregate diagnostics.

Synthetic tests cover both families, mixed and unknown shapes, malformed and
changing totals, every bound, and diagnostic/logger exceptions. Integration
tests compare stored bytes, write calls and persistence outcomes against the
same plan persisted without the diagnostic; the card stays partial and a
network trap records no added fetch. No real provider request or production
payload was used to implement or test this amendment.

## Amendment (2026-11-07, ADR 0083): released with condition (a) only

Read in production on 2026-11-07 (counts only), condition (a) of
[the hold](#decision-1) held for 6 of 7 cards and condition (b) did not: two
cards had ever reached `complete` and every card's newest run was `partial`.
The owner chose to release the statement pages anyway, limited to successful
runs ([ADR 0083](0083-release-vpass-collector-statement-pages.md)). Condition
(b) is replaced by the per-run rule the run-scope eligibility already
enforces: a run whose card unit is `partial` is never parsed, so it neither
binds nor displaces the importer-era snapshot of its card-month.

## Amendment (2026-11-19): a finalized page's `45` and `4C` header rows are not counted

- Status: accepted (merged 2026-11-20 in
  [#1448](https://github.com/risu729/kogane/pull/1448); owner decision D1)
- Date: 2026-11-19
- Issue: the cause of [#1415](https://github.com/risu729/kogane/issues/1415)
- Decided by: the owner's decision D1 ("on finalized pages, don't count the
  `45` and `4C` header rows")
- Amends: option 8 above and the
  [counts-only shape diagnostic amendment (2026-10-10)](#counts-only-shape-diagnostic-amendment-2026-10-10)
- Carried by: `services/collector-vpass/src/statement-rows.ts`
  (`finalizedRowKind`, `isFinalizedHeaderRow`),
  `services/collector-vpass/src/shared-collection.ts` (`monthCheck`,
  `manifest.json`),
  `services/collector-vpass/src/statement-count-diagnostic.ts`,
  `services/collector-vpass/test/shared-collection.test.ts`,
  `services/collector-vpass/test/statement-walk.test.ts`,
  [collection: Vpass](../collection.md#vpass-servicescollector-vpass-kogane-vpass-collector-poc),
  [observations](../observations.md#vpass-finalized-header-rows-and-allcnt-2026-11-19),
  [Vpass source notes](../sources/vpass.md#2026-11-19-finalized-header-rows-are-not-in-allcnt)

### Context

Since the release of the collector's statement pages
([ADR 0083](0083-release-vpass-collector-statement-pages.md)) only a successful
card run is parsed. The collector walks every card every day and persists its
pages, but every card unit is `partial` with `stated_total_mismatch`, so none of
its new statement pages is parsed (on 2026-11-19 the newest parsed
`statement-page` capture of one card was 69 days old) and the Vpass statement
answers [#1415](https://github.com/risu729/kogane/issues/1415) asks for are not
published.

The 2026-10-10 amendment added the counts-only diagnostic
(`vpass-statement-count-shapes`) because the mismatch could be a short walk or
a different row granularity, and called counting only some rows a guess under
[ADR 0004](0004-payment-type-shapes-from-evidence.md) until natural-run
aggregates were read. The owner read them (counts only, 2026-11-18 21:00 UTC
run, 7 of 7 cards): the run's `vpass-statement-count-shapes` and
`vpass-shared-collection` lines from Workers Logs, and a bounded projection
over that run's stored pages run inside the Cloudflare API sandbox, which
returned only per-month count differences and row-kind counts. No amount, text,
month, card, run id or other identifier left it. The aggregate:

- Customized (not yet finalized) months already met their `total`.
- Every finalized page (30 months across the 7 cards) carried exactly one `45`
  row and one `4C` row. In all 30 months `allCnt` equalled the number of
  `4K/002`, `4K/005` and `4K/007` rows exactly. 27 months had no `4K/002` row;
  the 3 that had some were short by exactly that count when only `4K/005` and
  `4K/007` were counted.
- `allCnt` was stable across pages in every month, and every month was one
  page.

So option 8, which counted every `meisaiList` entry, gave `rows = allCnt + 2`
on every finalized month (30 of 30).

### Options considered

1. **Keep counting every row.** Every finalized month stays
   `stated_total_mismatch`, so no collector statement page is ever parsed.
   Rejected.
2. **Count only `4K/005` and `4K/007`** (the diagnostic's "detail rows").
   Contradicted by the observation: the 3 months with `4K/002` rows would be
   short. Rejected.
3. **Count only the three `4K` kinds.** Equal to option 4 on every observed
   page, but it would also stop counting any row kind nobody has observed.
   Rejected: the observation is about the two header kinds, so only those
   change.
4. **Leave out the `45` and `4C` header rows on a finalized page, count
   every other entry.** Chosen (D1). Under ADR 0004 this is no longer the
   guess the 2026-10-10 amendment named: the relation between the header
   rows and `allCnt` is observed on 30 of 30 finalized months and the owner
   confirms it (D1). Only that relation is used; what the header rows mean
   stays unobserved, and nothing reads their cells.
5. **Parse `partial` card runs** (a unit-scope policy for `statement-page`).
   Rejected: ADR 0083 keeps that a decision of its own, and it would publish
   a month the walk left short.

### Decision

- `monthCheck` counts a finalized page's (`WebMeisaiTopDisplayServiceBean`)
  `meisaiList` entries except the two header kinds, read by the classifier the
  diagnostic already used, now shared in `src/statement-rows.ts`: `45` (5 data
  cells) and `4C` (4 data cells, empty `data[1]`), each with `rowType` equal to
  `data[0]`. Header rows are left out on every finalized page of a month, not
  only the first. Every other entry is counted: `4K/002`, `4K/005`, `4K/007`,
  and any row of another shape, a header-like row whose shape differs included.
  A customized page (`CustomizedMeisaiAnsDisplayServiceBean`) is unchanged:
  every row is counted against `total`.
- `manifest.json` records per month `countedRows` (the rows compared with the
  stated total) and `excludedHeaderRows` (0 on a customized month) in place of
  `capturedRows`. Nothing else reads the field: no parser or registration
  descriptor reads the collector manifest. Manifests stored before keep
  `capturedRows` (evidence is not rewritten). `producerVersion` stays
  `vpass-worker-card-v1`.
- The persist diagnostic's `coverageCounts` (short and excess months) compare
  `countedRows`. The diagnostic `vpass-statement-count-shapes` is unchanged
  apart from importing the shared classifier.
- What still guards against a hidden gap. The count is one check of three:
  - The statement parser (`packages/parsers/src/parsers/vpass.ts`) refuses
    any finalized row kind other than `45`, `4C`, `4K/002`, `4K/005` and
    `4K/007`. A month whose `allCnt` counts a new kind passes the check, and
    its page then fails the parse instead of publishing without that row.
  - The walk's stop rule (`src/statement-walk.ts`) is unchanged: it counts
    every entry, header rows included, for its empty-page stop, and stops on
    `allCnt < nextPageRow` as before.
  - A walk that stops early still leaves `countedRows` below `allCnt`, so it
    is `stated_total_mismatch`. Header rows can no longer pad a short month
    up to its total, which option 8 allowed.

### Consequences

What follows after deploy, from the first scheduled run (06:00 JST). It is
expected from the code and the observation above, not yet seen in production:

- Cards whose finalized months now meet `allCnt` (all 7 on the observed run)
  get a `complete` card unit and a `success` run, so their pages parse. The
  newest finalized statement publishes `credit_statement_payment_amount` with
  its payment date (`webStatementPayment`), the reported-state read gets Vpass
  payables, and the settlement sweep proposes Vpass candidates again.
- About 16 months of each of the 7 cards switch at once from importer-era
  snapshots to the collector's
  ([ADR 0083](0083-release-vpass-collector-statement-pages.md) option 2). The
  importer-era purchase events retire and are recognized again under the
  collector's keys (recognition keys carry the producer); nothing is counted
  twice and the retired revisions stay readable. Proposed settlement candidates
  on importer-era statements go stale.
- An accepted settlement on an importer-era statement stays `accepted` and
  keeps answering `kogane.card-settlements.debit-accounts`; it gains the
  `statement_changed` blocker, and a candidate on the collector's statement
  for the same period gets `allocation_already_used` until the acceptance is
  withdrawn. Moving it is two R2 plans, withdraw and then accept, made by an
  agent through MCP. Whether the one remaining Vpass acceptance is on an
  importer-era statement is checked before deploy (its producer, counts only),
  not assumed.
  Note (2026-12-11, [ADR 0138](0138-recapture-keeps-settlement-current.md),
  #1715): until then every daily run made any acceptance stale again, so the
  move was pointless. Since ADR 0138 a statement under another key of the same
  card account (the collector's, beside the importer's) counts against the
  acceptance only when it is newer than the newest capture of the acceptance's
  own key and states another total or due date, so the importer-era acceptance
  is current again where the collector states the same facts; the move is then
  optional, and the collector's candidates for the month show
  `allocation_already_used`.
- Limits. Multi-page finalized months were not observed (every observed
  month was one page), so whether later pages repeat the header rows is not
  known; the rule leaves them out on whichever page they appear, and the
  stated-total comparison still decides the month. A `45` or `4C` row of
  another shape is counted, so a change of the header shape makes the month a
  mismatch (and the parser refuses it) rather than passing silently.

### Verification

- `services/collector-vpass/test/shared-collection.test.ts` ("ADR 0023
  2026-11-19 amendment"): one page with one `45`, one `4C` and the rows
  `allCnt` counts is `complete`, with `countedRows` and `excludedHeaderRows`
  in the manifest; a `4K/002` row is counted (counting only `4K/005` and
  `4K/007` would be a mismatch); two-page months with header rows on the first
  page only and on every page are `complete`; two header rows do not pad a
  month two rows short; a row of any other shape (an unknown kind, a
  `rowType` that disagrees with `data[0]`, a 4-cell `45`, a `4C` with a
  non-empty `data[1]`, a row without data) is counted, never excluded; a month
  whose `allCnt` counts an unknown `4K/006` row is `complete` and the stored
  page is still refused by the deployed parser; a customized page counts every
  row, header-shaped or not, also beside a `null` finalized bean. ("statement
  shape diagnostics"): one `45` row
  plus one `4K/005` row with `allCnt` 1, which was `stated_total_mismatch`,
  is now `complete`, with bytes, calls and the diagnostic record unchanged.
- `services/collector-vpass/test/statement-walk.test.ts` ("header rows change
  the count, not the walk"): with header rows on every page the walk sends the
  same requests and the month is `complete`; a walk that ends on an empty page
  short of the total, and a stated-total stop after a page short of it, are
  still `stated_total_mismatch`; a page of header rows only is not an empty
  page, so the walk asks for the next one.
- `packages/parsers/test/vpass-refusals.test.ts` (unchanged): unknown provider
  subtypes and lengths are refused.
- Not verified: production after deploy. The next run's
  `vpass-shared-collection` lines show `coverage: complete` per card, the
  collection-quality read shows current `statement-page` cells, and Vpass
  payables appear in the reported-state read.
