# ADR 0060: Resume verification of an exact published Container

- Status: accepted (merged 2026-10-09 in #602)
- Date: 2026-10-09

## Context

Default-scheduling Container convergence can outlast the original 180-second
postcheck. Republishing the same Worker and image on a failed-job rerun starts
another rollout. A control-plane snapshot observed later does not establish that
it belongs to the original publication, even when the image content is
identical.

The serial GlobalPass, SBI Shinsei and St.George guards must continue to stop
later publication when a Container has not been verified. The normal release
still selects all seventeen Workers. Schema compatibility, exact source
checkout, trusted-workflow compatibility adapters and explicit rollback subsets
remain part of the release contract.

## Options considered

1. Increase or weaken the rollout deadline: changes the verification contract.
2. Publish everything before a separate verification job: moves later Workers
   ahead of existing Container guards.
3. Split every serial boundary into jobs: requires transfer of prepared build
   output and Docker images at each boundary, plus a lock and stale checks for
   every continuation.
4. Preserve the serial job and restore an immutable publication checkpoint on
   a rerun of that same run: separates publication from verification at each
   existing boundary without reordering downstream work.

## Decision

Adopt option 4. The called release job directly holds the non-cancellable
`production-deploy` concurrency group on every attempt. Forward and rollback
callers do not also hold the group, avoiding self-deadlock and ensuring selected
inner-job reruns acquire the same production interlock.

Before opening the deployment, save the original stamped configurations,
bundles, cf output, release manifest, plan, previous schema record, Container/DO
baselines and Docker image archives. The immutable deployment payload binds the
prepared artifact's exact ID and SHA-256 digest, run ID, original attempt,
target source SHA and trusted workflow SHA. The Container manifest and baseline
hashes are also bound. The archive contains no deployment record, avoiding a
circular artifact/record digest.

Immediately after each successful Container publication, capture a receipt:

- The native Action's returned Worker version UUID must equal the live single
  100% version. The admitted legacy Action has no version output; its explicit
  legacy path requires a single live version different from the original
  baseline under the same production lock.
- Read application versions and require exactly one new version beyond the
  original baseline. Its image must belong to the controlled namespace and app
  repository and its immutable registry manifest must resolve to the original
  Docker image-config digest. Missing or ambiguous targets are refused.
- Bind the exact application version/image and unchanged namespace identities
  to the receipt, together with original deployment ID, canonical payload hash,
  run/attempt identities and publication step outcomes.

The Action does not return a Container application version. Selection of the
unique new matching version therefore establishes provenance within the managed
release workflow and its production lock, rather than an atomic cross-resource
Cloudflare response. A privileged manual Container-only mutation between Action
completion and receipt capture could retain the same expected image and Worker
UUID while replacing that unique version; this timing race cannot be excluded.
The lock serializes managed releases, not privileged manual API actors. Prefer
an intended application version returned by the publication API if it becomes
available; never infer a target by adding one to the baseline version. Once
captured, the receipt rejects later Worker/application/image drift.

Upload the immutable receipt before waiting for convergence. Append a dedicated
`in_progress` deployment status containing its exact artifact ID/digest. A
checkpoint is an audit association with the original immutable payload, not a
successful release and not a new release-record type. Discovery reads only
those closed checkpoint descriptions on `in_progress` statuses, newest status
ID first. It refuses a completed release and any newer genuine release record,
including a newer failed or pending publication.

On a same-run rerun, download artifacts by exact ID. Metadata must match the
same run, unexpired state and bound digest. Recompute the downloaded ZIP's
digest and fail on mismatch before extraction; a warning is insufficient. The
trusted helper is fetched at the original workflow SHA before target checkout,
including its complete local import graph. Archive paths and descriptor-based
regular-file packing prevent uncontrolled extraction paths, symlink inputs and
source path swaps. Artifact and deployment IDs are positive safe numeric values
at the network boundary. Capture and postchecks re-read the authenticated
registry namespace and require equality to the original baseline before registry
access.

Restore the original prepared bytes without rebuilding, pushing or redeploying
receipt-bound Containers. Loading saved Docker images onto a new runner first
requires matching original image IDs and input hashes. Record the restored
daemon identity only after those checks; the existing prepublication guard
then re-inspects image tags, inputs, cf output and that daemon. The ordinary
release manifest is recomputed against restored bytes before downstream upload.

Only receipt-bound Containers may skip publication. Ordinary Workers still
publish from the original prepared output in the original order, and schema
comparison/idempotent migration steps follow their original path. Saved ordinary
step successes do not prove current live version identity. Reporting merges
prior Container publication successes only; a current failed Container guard
always records that Container as failed.

Before any resumed migration or publication, re-read all originally selected
Container baselines. Bound ones must retain their receipt target;
still-unpublished ones must retain their original Worker/app version, immutable
image and namespaces. Verify the packed original DO identity/lifecycle snapshot
too. Never recapture a changed baseline as acceptable.

Every Container postcheck remains mandatory on resume. Every poll checks the
exact Worker UUID and rejects a newer application version or desired image
replacement. Success additionally requires the bound application version/image
to be the desired target, exactly 100% allocation, every other version at 0%,
no active rollout, unchanged app/namespace/default/APAC/basic/max-instance
settings and the original registry image-config digest. At initial adoption the
polling deadline was 180 seconds; the total postcheck amendment below changes it
explicitly. Health postchecks, DO lifecycle checks and schedule alarm
reconciliation still follow the final publication.

## Consequences

The operation remains nontransactional. A publication that fails before an
immutable checkpoint is bound cannot be adopted by guessing; a same-run rerun
refuses it. Runs created before this feature also have no checkpoint. Expired
artifacts, unknown API shapes, unchanged/no new application versions, ambiguous
versions and superseded releases require a new explicit normal release decision.
The feature does not manufacture a receipt for historical failed releases.

Prepared archives add CI storage and download/load time. Artifact retention is
the repository's normal retention policy. Reusing an artifact is a verified
transfer of the earlier credential-free build/validation result; production
credentials are never stored in artifacts. No collector is invoked to verify a
release. Hosted/live recovery remains separate from offline synthetic checks.

## Verification

Synthetic tests cover immutable binding/checksum failures, run/source/attempt
substitution, expired artifacts, all newer ledger states, exact Worker and
application supersession, ambiguity, old-version false success, the original
180-second window, serial guard ordering, Container-only publication skips and
failure-safe progress merging. The ordinary release, rollback schema, registry,
DO and deployment-order guard suites remain applicable. Hosted CI exercises real
Docker builds; a controlled same-run recovery is required before claiming live
recovery verified.

## Amendment: bounded archive restoration (2026-10-09)

- Status: accepted (merged 2026-10-09 in #614)

Node's hash backend rejects a single update larger than INT_MAX. Whole-buffer
ZIP hashing therefore cannot verify a prepared archive above 2 GiB, independent
of available memory. Keeping the ZIP, extracted tar and two copies of the Docker
archive also unnecessarily multiplies runner disk usage.

Download into a uniquely created private directory, with a mode-0600 quarantine
file and at most 64 KiB per hash/write operation. Backpressure limits retained
bytes; an unexpected incoming chunk above 64 MiB is refused. Recompute the same
whole-ZIP SHA-256, then promote the closed file exclusively to `artifact.zip`.
No extraction or prepared-byte use is permitted before that comparison. Digest
failure or stream interruption removes this invocation's quarantine. A process
kill can leave private partial bytes, but cannot promote an incomplete ZIP.
Existing files and symlinks cannot be overwritten by promotion.

After successful ZIP extraction, delete the ZIP. After validated tar listing and
successful extraction, delete the tar. Move the extracted Docker archive within
RUNNER_TEMP before copying the remaining small prepared files, with no fallback
copy across filesystems. Delete that archive only after Docker load and the
original exact image ID and input-digest checks succeed. This leaves at most two
large archive representations during either extraction boundary.
At that amendment's adoption, identity, ledger, immutable-artifact, baseline and
180-second convergence checks retained their original contract.

Unexpected restore errors report only closed stage codes; signed URLs, tokens,
raw filesystem errors and command stderr are not printed. CI adds a mandatory
native Node check that writes and hashes 2 GiB plus 64 KiB through the same
streaming path, checks an independently calculated SHA-256 and file size, and
requires peak RSS below 256 MiB. It has its own two-minute timeout and runs
before resource-heavy repository checks; existing test deadlines are unchanged.
Small synthetic tests cover quarantine lifecycle, interruption, tamper,
exclusive promotion, staging reuse, oversized chunks, native/legacy restoration
and the unchanged image proof. This does not establish live recovery success.

## Amendment: bounded publication target readback (2026-10-09)

- Status: accepted (merged 2026-10-09 in #624)

The earlier single read of application allocations conflated no new version with
multiple new versions. Allocation visibility can lag successful publication;
the failed capture logs do not record the candidate count, so they cannot prove
which condition occurred. A saved desired-version snapshot alone also does not
prove the original application had completed its rollout.

Require a stable original baseline for every selected Container before any
legacy image push or migrations: exact desired version/image at 100%, all other
versions at 0%, and no active rollout. Before each unpublished Container Action,
recheck the original Worker UUID, application version/image, namespaces and
resource policy plus full stability. Do not refresh the stored baseline. Restore
preflight applies the same stability rule to still-unpublished targets before
resumed migrations; receipt-bound targets may remain pending for their existing
full verification guard.

Capture uses one absolute 30-second budget covering allocation reads, registry
proof and a final readback before writing the receipt. Only zero candidates may
retry; multiple candidates, malformed responses, read failures and identity
drift fail immediately. Every request uses the remaining budget, and late
responses cannot bind a target. Existing registry callers retain their previous
request limits. The native Action UUID stays exact throughout; legacy mode
freezes its first changed UUID and rejects any later change. Candidate selection
still requires exactly one new version and the original immutable image-config
proof, never a latest or baseline-plus-one guess. Recheck the same candidate
version/image, Worker UUID, namespace and application identity after registry
verification. No receipt is written if that proof has changed or expired.

At that amendment's adoption the separate mandatory 180-second rollout guard,
serial downstream gates, immutable artifact trust, supersession refusal and no
historical receipt adoption remained unchanged. Synthetic clock and real Node
CLI tests cover delayed visibility,
expiry and late responses, ambiguous versions, identity/image drift, legacy UUID
replacement and unstable original baselines.

Live recovery was verified by
[Deploy run 37897282487, attempt 2](https://github.com/risu729/kogane/actions/runs/37897282487/attempts/2)
on 2026-10-09, for release source
`b3e03fb69116225e731cef60cc1059db048c4a1d`. The same run restored the
original prepared release without
rebuilding; the bound GlobalPass and SBI Shinsei publication steps were skipped,
and all three mandatory Container guards passed before downstream completion.
The original DO identity/lifecycle, public health and App/Processor postchecks
also passed. Deployment 6955120054 recorded success status 19505918237 at
07:33:06 UTC with 17/17 Workers deployed; the
[release job](https://github.com/risu729/kogane/actions/runs/37897282487/job/113716322787)
completed successfully at 07:33:09 UTC. This same-run proof does not establish
the unobserved candidate count in the earlier failed captures or remove the
privileged manual mutation timing limitation described above.

## Amendment: 600-second total Container postcheck (2026-10-09)

- Status: accepted (merged 2026-10-09 in
  [#631](https://github.com/risu729/kogane/pull/631), commit
  `5d46e1bd60e0d1b7ad65fcf3b018fa83146b4453`)

The owner explicitly authorizes changing the original 180-second polling
contract to a 600-second total postcheck budget. This is a deadline extension,
not a hidden delay before the old guard or repeated fresh polling windows.
Observed completion of one rollout occurred more than four minutes after its
guard started and by just over eight minutes; the exact completion time was not
observed. That supports a finite longer candidate budget, not a guarantee that
all future rollouts complete within ten minutes.

Create one absolute deadline at the `post` command's entry, before prepared
metadata is read. Every Worker/application/allocation and authenticated registry
namespace read, registry pull-credential request, immutable registry manifest
body, and final complete live readback uses its remaining budget. Individual
requests still have at most 30 seconds. Reject results at or beyond the
deadline, including a response that completes late. After registry proof,
re-read the exact Worker UUID, application version/image, DO and registry
namespaces, resource policy and allocations. The final bound target must be at
100%, all others at 0%, with no active rollout. A final pending state may poll
again only under the same entry deadline. Unknown responses, identity drift and
supersession fail immediately; never refresh the accepted original baseline.

The serial three Container boundaries, all seventeen normal Workers, explicit
rollback subsets, immutable artifact/source/trusted-workflow bindings and
supersession refusal retain their acceptance rules. The separate 30-second
publication-capture deadline is unchanged. There is no new dispatch, automatic
rerun controller, permission, token, collector invocation or scale change.
Existing runs retain their original trusted workflow and deadline; this change
does not patch or transplant their checkpoints.

Each Container postcheck step has an 11-minute fail-safe timeout around the
helper's ten-minute budget. The release job remains capped at 60 minutes. Three
complete postcheck budgets consume at most 30 minutes, and three capture budgets
at most another 90 seconds, excluding artifact upload time. One observed
[original job](https://github.com/risu729/kogane/actions/runs/37903737597/job/113732081758)
completed its prepared archive three minutes 51 seconds after job start,
including checkout/toolchain work; the archive-packing step itself took 61
seconds. The
[resumed job](https://github.com/risu729/kogane/actions/runs/37903737597/job/113737270531)
restored its original release in six minutes 31 seconds. These observations are
not worst-case bounds:
setup, upload/download, migrations, ordinary publication, health/DO checks and
schedule reconciliation must also fit within the job cap. A job timeout remains
a failed release; it cannot report unchecked targets as successful. A killed
process might not write a final failure status, so its existing pending ledger
must not be interpreted as success. No automatic rollback is added.

Reverting this deadline policy affects future trusted runs, while original
same-run recovery and explicit rollback remain available under their existing
proofs. Synthetic clock and native Node tests verify delayed success beyond the
old limit, exact 600-second expiry, near-boundary success, shared
CF/registry/body budgets, final identity drift, resumed final pending state
without clock reset, legacy image proof, serial ordering and unchanged
capture/artifact trust. The successful same-run proof recorded above exercised
the earlier 180-second guard; it does not establish live success for this new
deadline policy.

## Amendment: type Docker image identities before publication (2026-10-10)

- Status: accepted (merged 2026-10-10 in #658)

The registry guard assumed Docker inspect `.Id` was always a config digest.
The containerd image store instead returns its target descriptor digest
([Docker implementation](https://github.com/moby/moby/blob/master/daemon/containerd/image_inspect.go)),
which can identify a manifest or index. In
[Deploy 38021451233](https://github.com/risu729/kogane/actions/runs/38021451233),
the captured image ID and published immutable image matched the build's exported
manifest digest, while the build's exported config digest was different.
Publication succeeded and receipt capture refused the mismatched identity types.
No authenticated registry config read is claimed by this diagnosis.

Do not accept either digest opportunistically, change registry/image identity
guards, or reinterpret old receipts using the current registry response. Capture
a typed identity from Docker before publication: an omitted or null descriptor
denotes the classic config ID; a descriptor must match the returned ID and use
an admitted OCI/Docker manifest or index media type. Refuse malformed, unknown,
contradictory descriptors and non-linux/amd64 local images.

Use Docker's standard raw JSON inspect output and require exactly one image
object. Go template field names differ from JSON names, and a missing optional
Descriptor can make the CLI's raw-template fallback fail before classic identity
handling. Parse the omitted field explicitly, never infer its type by consulting
the registry, and never print unrelated image metadata. Native CLI fixtures
check the exact invocation and raw omitted-Descriptor response shape.

Bind `imageIdKind` alongside `imageId` in the existing immutable Container
manifest. Every tag recheck, prepared-image restore and legacy preparation
checks both fields. Registry verification hashes the exact immutable manifest
bytes. Config identities require the selected manifest's config digest; manifest
identities require the selected manifest digest; index identities require the
root index digest. Index traversal still requires exactly one linux/amd64 entry
without a variant and independently verifies that child's bytes. Typed
manifest/index records also require the corresponding schema/media types and a
valid selected config digest. These are disjoint proofs selected by the original
record, never an OR of matching digest values.

An omitted kind retains only the earlier config interpretation; explicit unknown
kinds are refused. Restoration cannot turn an untyped manifest ID into a typed
one. No old artifact, trusted workflow, receipt or failed run is patched or
adopted. An image-store change that changes the digest or kind refuses resume
and needs a separate release decision. Existing publication UUID, app version,
registry namespace, deadlines, final rereads, serial gates and ledger rules
remain unchanged. No new remote mutation or collector call is introduced.

Synthetic tests exercise classic, manifest and index identities, wrong-kind and
wrong-digest refusals, unknown metadata, platform ambiguity, child tampering,
capture/bind/precheck, prepared restore, capture-publication and postcheck
paths. Local tests do not establish a successful hosted release or recovery.

## Amendment: retain pending manual rollback requests (2026-10-15)

- Status: accepted (merged 2026-10-15 in #722)

The manual rollback caller now declares its own non-cancellable concurrency
group keyed by SHA and targets. It never acquires `production-deploy` itself,
so it cannot deadlock the called job. Both this outer group and the shared inner
production group use `queue: max`: otherwise GitHub's default single pending
slot would cancel an earlier pending request at either layer.

[GitHub's concurrency queue](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency)
retains up to 100 pending runs per group, then cancels additional requests.
Ordering is by when a run starts waiting on each group, not dispatch time. The
existing eligibility and supersession guards still run under the inner lock;
queueing does not promise that an obsolete release or rollback will deploy.

The workflow contract test asserts both queue policies, separate caller keys,
and the unchanged shared inner lock for releases, rollback and selected-job
reruns. No live rollback is invoked for this configuration change.

## Amendment: retry a Containers application 404 inside the capture budget (2026-12-12)

- Status: accepted (merged 2026-12-12 in
  [#1959](https://github.com/risu729/kogane/pull/1959))

On 2026-12-12 the GlobalPass `cf deploy` modified application version 1022 to
1023 (rollout created 05:13:58 UTC). About two seconds later the capture's first
`GET containers/applications/{id}` answered HTTP 404, after the Worker
`deployments` and `versions` reads had answered 200 in the same read
(`{"code":"cf_container_api_http","elapsedMs":618,"phase":"allocation","reads":0,"inFlight":"application"}`,
[Deploy run 48934266835](https://github.com/risu729/kogane/actions/runs/48934266835)).
The same GET answered 200 seconds earlier in the publication baseline check and
afterwards. A failed capture cannot be resumed by a rerun, so production waited
for the next Deploy run
([48936065678](https://github.com/risu729/kogane/actions/runs/48936065678),
17/17 with no code change).

Options considered: keep refusing every read failure (production waits for the
next Deploy run each time); retry every capture read failure (would also hide
permission and schema errors); retry only a 404 on the two Containers
application reads. The third is adopted.

In the allocation phase only, a 404 on the `application` or
`application_versions` GET counts as "not visible yet" and is retried like an
absent candidate, inside the same absolute 30-second budget. The retried 404 is
not printed as a failure line; the capture diagnostic counts it in
`notVisibleReads` and names the operation in `lastNotVisible`. A 404 that lasts
until the deadline ends as `release_resume_publication_pending`, not
`cf_container_api_http`. Everything else is unchanged: other statuses, 404s on
the Worker reads, every identity, schema and candidate check, the legacy first
read that freezes the published Worker UUID, the registry phase, the final
readback (where a 404 still fails at once and prints its failure line) and the
30-second budget.

The capture diagnostic also records `workerVersionIsBaseline`, so a later
`published_worker_mismatch` (seen on 2026-12-11 in
[48827438243](https://github.com/risu729/kogane/actions/runs/48827438243) and
[48834131331](https://github.com/risu729/kogane/actions/runs/48834131331))
shows whether the live Worker was still the pre-publication version or a third
one. That case is not retried until a diagnostic shows which.

Verification: synthetic clock tests cover a not-visible read followed by a
candidate and one lasting to the deadline. Real Node CLI tests cover a one-time
404 on each admitted read (receipt written, empty stderr), a permanent
application 404 (`publication_pending` with six not-visible reads), and a 404
in the final readback, on the Worker version read or on the legacy first read
(immediate `cf_container_api_http` with its failure line printed).
