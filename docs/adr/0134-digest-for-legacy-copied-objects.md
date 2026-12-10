# ADR 0134: A collector gives a copied object with no digest its digest when its bytes are proven

- Status: proposed (the owner chose this option on 2026-12-09 15:56 UTC)
- Date: 2026-12-09
- Carried by: `packages/collection/src/writer.ts` (`putArtifact`,
  `addDigestToProvenObject`)

## Context

The SBI Securities scheduled collection failed on 2026-12-07 and 2026-12-08
at 21:01 UTC. The last success was 2026-12-06 21:02 UTC. Its log line
`sbi-collection-persisted` read `status: failed`,
`failureCode: sbi_core_persistence_failed`, `terminalOutcome: incomplete`,
`reasonCode: object_digest_unverifiable`, with 45 artifacts collected and 15
objects stored. Because no terminal was written, nothing reached the
Processor.

The cause is in `persistRun`. It HEADs the content key
`objects/<xx>/<sha256>` before it writes. When an object is already there, it
reuses it only if `verifyStoredObject` proves the digest from metadata, either
from R2's native `checksums.sha256` or from the `sha256` custom metadata. The
object at one of the 45 keys had neither, so the run stopped with
`object_digest_unverifiable`.

Every current writer records a digest. The collection writer's single-part
puts send the `sha256` option and the metadata, and its multipart puts send
the metadata. The ingest `putObject` sends both. No other code writes under
`objects/`. The 2026-09-13 [legacy retirement](../legacy-retirement.md),
however, copied all 2,989 objects of the twelve old per-source buckets to
`objects/<xx>/<sha256>`. Since 2026-12-07, one SBI page has returned bytes
identical to one of those copies, so every daily run reaches it. Other sources
can reach other copies the same way.

The Processor would refuse such an object too. Production registration runs
`verifyReferencedObjects` without `streamHash`, and `adoptStoredObject` requires
the native checksum, the metadata and `application/octet-stream`.

## Options considered

1. **The collector gives the object its digest when it reaches one (chosen).**
   The collector hashes the stored bytes. When they are this run's bytes, it
   puts the same bytes again with the digest, conditional on the etag. The
   object changes once, and from then on every reader proves it from metadata.
2. **Prove the object by hashing it every time.** Nothing is rewritten. The
   writer, Processor registration and `adoptStoredObject` all accept a streamed
   proof. This would weaken the adoption gate for every source and read the
   object again on every run, in two places.
3. **One-time backfill of the copied objects.** A migration gives all 2,989
   copies their digest at once and leaves the writers strictly write-once. It
   rewrites thousands of objects to fix a problem seen on one, needs a place to
   run with write access, and SBI Securities would keep failing until then.

The owner chose option 1 on 2026-12-09 (15:56 UTC).

## Decision

When `putArtifact` finds an object at the content key and the only problem is
`object_digest_unverifiable`:

1. It GETs the object and hashes the body as it streams (`digestOfStream`).
   It checks the size and then the digest.
2. Other bytes are never repaired. The run stops with `object_size_mismatch`
   or `object_hash_mismatch` and the object stays as it is, so a corrupt
   object remains visible.
3. When the bytes are exactly this run's bytes, it puts the same bytes again
   with:
   - `onlyIf: { etagMatches }` set to the etag of the GET that was hashed;
   - the `sha256` option, so R2 itself rejects any other body;
   - content type `application/octet-stream`;
   - custom metadata: the existing keys, plus `sha256` and `byteSize`.
4. It verifies what R2 returns. If the etag changed, R2 returns `null`, and the
   writer verifies the object that won instead. A winner that still cannot be
   proven stops the run with `object_digest_unverifiable`. The writer does not
   try again. A put that R2 refuses stops the run with
   `object_checksum_rejected` or `object_put_failed`, and nothing is written.

This is the one case in which an object already in R2 is written again. It is
an exception to the mutation policy: the [design](../design.md#mutation-policy)
lists it next to the migrations, and the AGENTS.md invariant names it.

`sbi-collection-persisted` also logs `failedArtifactKey` when a persist stops.
This is the collector's own artifact key (a dataset and window name), so the
next stop names the artifact it stopped at.

## Consequences

- The bytes do not change. They are hashed before the put, and the put's
  `sha256` option makes R2 reject any other body.

- The object does change:
  - the etag and the upload time are new, and the copies' ETags recorded in the
    retirement inventory no longer match for repaired objects;
  - the content type becomes `application/octet-stream`;
  - the digest metadata is added.

  Nothing in CORE uses these fields: `raw_objects` keeps the sha256, size and
  key. R2 event notifications cover only `runs/…/terminal.json`.

- R2 has no versioning, so a wrong re-put could not be undone. The conditions
  above and the tests below are the safeguard.

- Repair is lazy: only the copies a collector actually reaches are repaired.
  Copies nothing reaches stay as they are, and a Processor that reads them
  directly still refuses them.

- Only an object with neither digest is repaired. A copy that kept the
  `sha256` metadata without R2's native checksum is still reused as before,
  and the Processor's `adoptStoredObject` refuses it (`r2_object_conflict`).
  This is an open limit; the copy SBI Securities reached had neither.

- Collectors already have write access to the whole bucket, so no permission
  changes. This is the first conditional overwrite in collector code. Its
  reach is limited to metadata of bytes that have been proven identical.

## Verification

- `packages/collection/test/persist-run.test.ts`:
  - a copy with no digest and the same bytes is given its digest, keeps its
    other metadata, gets the content type, and is reused;
  - other bytes, by size and by digest, are refused and left untouched;
  - an etag race is settled by verifying the winner, whether or not the winner
    has a digest.
- `packages/collection/worker-test/r2-terminal.test.ts` runs against
  workerd's R2. A put with a stale `etagMatches` returns `null`, and a run that
  reaches a copy with no digest leaves it with R2's native sha256 and the
  metadata. Its terminal then verifies without `streamHash`.
- In production, the next SBI Securities run at 21:00 UTC logs
  `sbi-collection-persisted` with `status: success`, and the run is
  registered.
