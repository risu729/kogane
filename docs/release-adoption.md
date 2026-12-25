# Parser releases: transform manifest, input fingerprint and versioned metadata

Which code produced a stored parse result, and from which input. Design-review
findings D02 and D03 (addendum A04), migrations 0027 and 0028.

Which result a reader sees is a separate question, answered by the
[publication gate](publication-gate.md): every successful parse of a deployed
parser is published, and a newer version replaces an older one.

Until 2026-12-25 this page also described how a parse result could be stored
unpublished, compared with the published one and then activated or rolled back.
It was never used for a release and was removed
([ADR 0162](adr/0162-remove-release-candidates.md)). The tables
`parse_run_candidates`, `active_releases`, `release_comparisons` and
`release_activation_events` hold no live state; a later migration drops them.

## Transform manifest and input fingerprint

A release is **not** `parser.version`. It is a `TransformManifest`
(`packages/domain/src/context.ts`): transformer id, semantic version, code
digest, input and output contract versions, metadata extractor release and the
digests of the modules the parser depends on. The release id is
`<parser>-<version>-<first 16 hex of the manifest digest>`. A replay requested
over MCP names it, and the Processor refuses one whose parser version this build
does not deploy
([bounded replay](observation-lanes.md#bounded-operator-replay)).

`packages/parsers/scripts/parser-digests.ts` hashes each parser's own
module plus every local module it transitively imports (shared helpers, the
parser types, the domain coverage contract) and writes
`src/parsers/digests.ts`, which the registry re-exports. The range is
deliberately narrower than a repository commit: a UI change must not invalidate
every historical parse, a change to `src/parsers/util.ts` must. Regenerate with
`mise run //packages/parsers:digests` after a deliberate parser change; the
task runs the generator and then Oxfmt over its output, so an unchanged parser
set rewrites nothing. The generator refuses to record a changed digest for
an unchanged version, and `test/parser-digests.test.ts` fails when the
checked-in file no longer matches the sources or a recorded version disagrees
with the registry.

The recorded source paths are the ones these modules had inside
`poc/observation-pipeline` before design review D07 moved them, because the
digest covers paths as well as contents and a stored `code_digest` must not
change when a file is only relocated. See
[package layout](package-layout.md).

`services/processor/src/releases.ts` turns a deployed parser and the
metadata extractor release into that manifest, its digest and a release id, and
computes

```text
input_fingerprint = H(raw sha256, parser-visible metadata, transform manifest digest)
```

"Parser-visible metadata" is everything in `ArtifactMeta` a parser may read
except the row id and the raw digest (which is a fingerprint input of its own):
source, dataset, artifact and unit keys, fetch time, media type, statement state
and period, the run outcome and window, and `unitScopeEligibility` - the D13
policy that can admit an artifact whose parent run was not a clean success, and
which a parser's own precondition reads.

using the versioned canonical encoding `canonical-json-v1`. Every new parse run,
successful or not, gets one `parse_input_references` row with its projection,
its release and its fingerprint.
The row is a plain `INSERT` keyed by the parse run the attempt has just
inserted, so no earlier row can hold its key; a reference the schema refuses
fails the attempt as `persistence_failed`, and no parse is published without
its reference.

Deployment guard: `parser_releases` has a trigger that refuses the same
`(parser_name, semantic_version)` with a different `code_digest`. Registration
happens during maintenance and before every parse, so a build that changed a
parser without changing its version fails loudly instead of writing results
nobody can identify. A release already registered is skipped by its
`release_id` (`ON CONFLICT(release_id) DO NOTHING`), after the trigger has
compared its code digest. A release row the schema refuses (a CHECK or NOT
NULL failure) raises as well: the parse attempt answers it as
`parser_release_conflict`, the same code as the trigger, and in the sweep's
registration batch it fails the sweep.

**From the first deployment of 0028 onward, changing a parser or a shared
module it imports requires a version bump.** Before that point the rule is only
a CI one, which is why the digests recorded here were regenerated when PR-14
(unit-scoped eligibility) changed eleven parser modules and `util.ts` without
touching a version: no store had registered a release yet, so no history was
contradicted. Once a store has registered them, the same edit would abort every
parse of that parser with `parser_release_conflict` until the version changes -
which is the intended behaviour, not a regression.

A formatter that rewrites a module in a parser's closure changes its bytes and
so its digest, even when no behaviour changes: the update ships with a version
bump of every parser whose closure holds the file. oxfmt 0.82.0 moved the four
MyJCB statement parsers this way
([MyJCB](sources/myjcb.md#oxfmt-0820-digest-only-releases-2026-12-11)).

## Metadata as a versioned transform (D02)

`observation_artifact_metadata` is keyed by artifact alone and is append-only,
so the first extraction of a statement state or period fixed the parser's input
forever. For MyJCB that is not merely misleading: the parser requires its
metadata to agree with the document, so a wrong stored value makes every later
parse of that artifact fail, and no version bump can fix it.

Every parse therefore records its extraction as a projection under an extractor
release (`src/metadata-extractors/`). One release exists,
`legacy-metadata-v1`: a stored MyJCB value wins over the manifest, the MyJCB
shared-manifest lookup serves inputs without one
([ADR 0025](adr/0025-myjcb-shared-manifest-metadata.md)), the Sony Bank
wallet-history media type is verified on every run, and
`observation_artifact_metadata` keeps only its first row per artifact
(`ON CONFLICT(fetch_artifact_id) DO NOTHING`).

To correct a wrong stored value, write a new extractor release that reads the
manifest again and bump the version of the parsers that read it. The projection
of the old release stays, and the new parses publish like those of any other
version bump.

`metadata_projections` (migration 0027) is append-only and keyed by
`(fetch_artifact_id, extractor_release, input_digest)`: reading the same
evidence with a new extractor adds a row and leaves the old one, and the parse
runs that used the old one keep pointing at it through
`parse_input_references.metadata_projection_id`. `status` distinguishes `ok`
(a value was produced), `absent` (the inputs say there is none) and `error`
(the extraction could not complete) - the presence of the row is what separates
"there is no value" from "no extraction was attempted".

Recomputing a projection skips only its key, and recording its inputs skips
only an input's key `(projection_id, input_artifact_id, role)`
(`ON CONFLICT … DO NOTHING`). A projection or an input the schema refuses (a
CHECK or NOT NULL failure, such as an input without its raw digest) raises, and
the parse attempt fails as `metadata_or_raw_read_failed`. The projection and its
inputs are one D1 batch, each input finding its projection by that unique key
inside the batch, so a refused input rolls back a new projection with it: no
projection is written without its inputs. A projection an earlier call wrote is
the key the batch skips, so a refused input adds nothing to it. Limit: a
projection the earlier writer (before the two were one batch) left without its
inputs is not repaired, since projections are append-only. Every later attempt
that reaches it with the same refused input raises again, so no parse records it
as its input; a later call whose inputs the schema accepts adds them to it.

`input_digest` is the literal string `unknown` under this release, and
`output_digest` is too for the rows migration 0027 backfilled: the inputs and
code digest of the historical extraction are not recorded anywhere, SQLite
cannot compute SHA-256, and today's digest is never substituted as evidence of a
past run. A projection the Worker writes later records exactly the two fields
the legacy table holds (`period`, `statementState`), as the backfill did.

## Where it is tested

| Invariant                                                                                   | Test                                             |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| The same parser name and version with a different code digest is refused                    | `processor/test/insert-conflict-targets.test.ts` |
| The recorded digests describe the sources on disk                                           | `parsers/test/parser-digests.test.ts`            |
| 0027 and 0028 apply to a store with existing metadata rows and backfill it, idempotently    | `processor/test/metadata-projections.test.ts`    |

## Open item

One parser version has at most one successful run per artifact
(`idx_parse_runs_success`), so a parse with corrected metadata needs a version
bump. Success uniqueness on `(input_fingerprint, release)` would lift that.
