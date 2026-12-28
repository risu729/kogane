<a id="sbi新生銀行-worker-collector-poc"></a>

# `SBI新生銀行` (SBI Shinsei Bank) Worker collector PoC

A PoC independently implementing an SBI Shinsei Bank PowerDirect read-only
collector in Kogane. It does not depend on `mnie`; it adopts only the shared
DATA raw-store / terminal-manifest / Processor-alarm-schedule boundaries used by
existing Kogane collectors.

## Runtime profile

- **Browser: entire collection.** Each run starts one Cloudflare Container
  (`SbiShinseiCollector`, `basic` instance; `wrangler.jsonc`, see
  [The managed container](#the-managed-container)) from the Playwright base
  image in [`Dockerfile`](Dockerfile). Inside it, headed Google Chrome Stable
  (pinned in `container/chrome-manifest.json`) runs under Xvfb and Playwright
  attaches over CDP (`container/browser-launch.mjs`, `container/server.mjs`).
- In the browser: CAFIS generation, the bank page's own form and `login()`,
  login Authorization/CSRF and every read, within one page. Login rebuilt with
  direct `fetch` returned HTTP 403 where the page's own login returned 200
  (see the limitations below). Direct HTTP transport is refused even for
  production routes; there is no handoff to Worker `fetch`.
- Outside the browser: the Worker starts the Container, hands it the
  credential, relays its port-443 CONNECT traffic for five allowlisted hosts
  through an internal WebSocket (`relay.internal`) and the `MESH` VPC network
  binding (TAMIA tunnel), validates the single JSON handoff and
  writes R2 (`src/worker.ts`). The Worker is placed in `aws:ap-northeast-1`.
- Execution: entrypoint `src/schedule-entrypoint.ts`, whose
  `ScheduledCollection.runScheduled` accepts only the `sbi-shinsei` alarm job's
  cron `0 21 * * *` ([`config/alarm-jobs.json`](../../config/alarm-jobs.json));
  `runOperation` runs an accepted operations request the same way. Each run
  holds the `sbi-shinsei` execution lease (`withCollectionLease` in
  `src/worker.ts`, D1 `SCHEDULE_DB`) and writes shared DATA
  (`kogane-raw-evidence`) with the terminal last (`src/shared-collection.ts`).
  All runs use one Container instance, `sbi-shinsei`, which belongs to one run
  at a time
  ([ADR 0085](../../docs/adr/0085-collection-lease-heartbeat.md#amendment-2026-12-24-a-container-belongs-to-one-run)):
  a run destroys what an interrupted run left before it starts its own
  container, ends only its own, and ends it at once when it loses its lease. A
  Container no run ends stops when its Durable Object goes idle, at the latest
  by a 15-minute alarm. There is no Cron Trigger.
- Retries and budgets: credentials are not retried; the Container is stopped
  after success, refusal or an unknown response. `wrangler.jsonc` sets no
  `limits`; the CPU, subrequest and Container budgets in effect are not
  recorded in the repository.

<a id="現在の重要な制限"></a>

## Current important limitations

**The Cloudflare Containers path has successfully completed unattended
collection in a live run explicitly using TAMIA.**

The public login bundle and Kuebiko captures confirmed
MobileFirst/WLClient-style read routes, session/CSRF-token topology and core
response schemas. The local CLI serially performs CAFIS generation, login,
Authorization/CSRF and core reads within the same Kuebiko Chrome target; only 4
validated read JSON responses leave the browser.

- The production Worker starts a Cloudflare Container per 1 run. Chrome inside
  it serially performs CAFIS generation, login, Authorization/CSRF and core
  reads within 1 page. The Worker handles only scheduling, secret handoff,
  strict validation and R2 storage.
- The route catalog uses exact origins, paths and methods. The 2 bootstrap and 4
  core-read routes observed in 2026-08-31 captures, plus the
  report-list/download and yen and foreign-currency holdings routes observed on
  2026-11-09 and the selected-period savings route observed on 2026-11-10, have
  `productionEnabled: true`. Candidates based only on the public bundle are
  unreachable.
- Direct HTTP transport is always refused, even for production routes. A single
  JSON handoff containing the 4 core responses, each savings account's
  selected-period response, transient report-list/download results and the
  two holdings answers (for their usage checks only) leaves the
  scheduled container page for the Worker; credentials, CAFIS `jsc`, cookies,
  Authorization, CSRF and sessionStorage do not leave it.
- The Container/browser is stopped and discarded after success, refusal or
  unknown responses, without credential retries.
- If a later core read fails after a successful top read, successful responses
  and top-derived normalized data remain in a partial manifest; failed and
  unattempted datasets use fixed codes. Failure of top itself still produces a
  failed manifest with no artifacts.
- Unknown content types, oversized bodies, JSON parse failures and unregistered
  schemas stop processing without storage or interpretation.
- Write routes for transfers, remittances, account transfers, FX, time-deposit
  creation/cancellation and memo/settings are absent from the catalog and also
  refused by the path denylist.

The first bounded automated login stopped at HTTP 200 / `CME0001`. The cause was
implementation-guessed `langCode=JPN`; the successful capture's exact value was
`JAP`. Credentials, mode, postub flag, forward and user agent matched. The code
was corrected to `JAP`, without an automatic retry. This is not evidence of
Akamai rejection.

After correction, local same-page execution completed login, bootstrap and all 4
core reads with HTTP 200, saving raw/normalized artifacts to a private local
directory after strict validation. This demonstrates the local Chrome path, not
successful unattended execution on Cloudflare.

Bounded Cloudflare Browser Run validation timed out in navigation before CAFIS
became available through either the official entrypoint or direct login. It
never reached a credential-bearing login POST. The Browser Run path is therefore
excluded from the current runtime.

The initial Cloudflare Container image used `xvfb-run` as its startup wrapper,
leaving the Node server unable to listen and the Worker unable to connect. This
was a container-startup bug rather than bank rejection; Node is now PID 1 and
starts Xvfb inside the server.

Local Docker verification after correction used stable Google Chrome, a native
Linux fingerprint and Japanese egress while connected through NRT/WARP. Login
through page-internal direct fetch returned HTTP 403; the same direct fetch
still returned 403 after delayed CDP attachment to Chrome. The Patchright path
could not use the CAFIS collector because of main-world execution differences.
In contrast, after delayed CDP attachment, sequentially filling the actual form
and invoking the bank page's own `login()` through its submit control returned
HTTP 200. After the page automatically issued `securityConnect`, login
Authorization and initial CSRF were passed within the same page without leaving
the Container; explicit `validateToken` and all 4 core reads succeeded.

This success disproves a mandatory Windows fingerprint. The differing 403/200
results through the same Japanese egress also disprove an explanation of 403
based solely on foreign IPs. It does not prove acceptance through foreign
egress. At least in the current implementation, using the bank page's own
form/login processing, rather than reconstructing login with direct fetch, is
necessary.

## Cloudflare live validation

A direct Container with APAC placement (without TAMIA) still received HTTP 403
at login after the new image started. The path was changed to reuse the existing
GLOBAL PASS PoC approach: a Container-local HTTP CONNECT proxy connects to
authenticated WebSocket `/tcp`, and the Worker's VPC binding specifies TAMIA's
`tunnel_id` directly. This sends only SBI Shinsei collector traffic through
TAMIA without changing hostname routes for the personal PC's WARP.

The relay fixes destination ports to 443 and refuses everything outside this
SBI-specific allowlist.

- `bk.web.sbishinseibank.co.jp`
- `www.sbishinseibank.co.jp`
- `distribute.cafisbrain.com`
- `diproxy.cafisbrain.com`
- `platform-websdk.transmitsecurity.io`

TAMIA-path Cloudflare live run `0e999a32-6994-450e-a495-2daff0e7aeb1` had
`status=success`, failure 0 and 5 artifacts (4 raw + 1 normalized). Every
artifact hash matched, sizes were greater than 0, and the Container instance was
inactive after the run. Verification did not read artifact bodies, balances,
transactions, credentials, cookies, Authorization or CSRF/tokens.

Earlier failure manifests remain as verification history: 2 cold/listen failures
during Container rollout, 1 direct-Container login 403 and 2 failures
encountering the old response shape during TAMIA image rollout.

Detailed evidence and next capture steps are recorded in
[`INVESTIGATION-2026-08-31.md`](./INVESTIGATION-2026-08-31.md).

## Balance-summary schema drift (2026-11-09)

An authenticated, ordinary Top-page navigation on 2026-11-09 returned HTTP 200
with `application/json` for the existing bodyless
`POST /SFC/app/IFTP_TopAdapter/getBalanceSummaryAndStage`. Its
`responseParam.summary.responseParam` included two previously unregistered
string fields: `hyperDepositBalance` and `yenDepositBalance`. The collector's
strict summary validator rejected these keys. A rejected summary is omitted from
the stored artifacts and records `read:balance-summary-and-stage`,
`ResponseSchemaError`, `provider_response_invalid`; the other validated
responses remain evidence, so the run ends `partial`.

The validator now accepts these two optional scalar fields alongside the earlier
summary shape. Synthetic tests cover the full four-response handoff with the new
fields, retention in the summary artifact, the earlier shape without them and
continued rejection of unknown fields or nested values. The fields remain raw
provider evidence; this change adds no balance interpretation or account
mapping. The independent `sbi-shinsei-balance-summary-and-stage` parser also
accepts the fields in version 0.1.2. It still publishes only the existing
amount-free stage category observation; neither new aggregate becomes a balance
observation or repeats a balance the top/yen-deposit datasets already report.

A read-only D1/R2 check on 2026-11-09 inspected two persisted production
manifests, verifying each object's SHA-256 and byte size before reporting only
counts and closed codes. Both were `partial` with exactly one failure:
`read:balance-summary-and-stage`, `ResponseSchemaError`,
`provider_response_invalid`. Both omitted the summary dataset and retained the
top, exchange-rate and yen-deposit captures. This corroborates the deployed
schema-validation failure reported in
[#1215](https://github.com/risu729/kogane/issues/1215). The generic failure code
does not name the rejected field; the separately observed new fields reproduce
that rejection in synthetic inputs. This does not establish the cause of every
earlier partial run. No production collection has been run with this fix.
After deployment, verify a daily or explicitly authorized
requested run reaches `success`, follows through publication and shows deposit
accounts as `same-day` in `kogane_collection-quality_read` (`view: accounts`).
Until then, production recovery remains pending. The `container-snapshot`
current-selection rule and success/partial classification are unchanged.

## Worker surface

| Trigger                           | Behavior                                                                                                                                                                                                       |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /health`                     | Returns only schema version, source and live-read readiness.                                                                                                                                                   |
| Private `ScheduledCollection` RPC | Collects the core snapshot and retained savings activity through the existing fixed action. Public `/trigger` returns 404.                                                                                     |
| Processor alarm `sbi-shinsei`     | The Processor's `ScheduleAlarm` calls `runScheduled` daily at 06:00 JST (`config/alarm-jobs.json`). Total failure saves a failure terminal and returns `failed`; partial capture is saved as partial evidence. |

R2 keys (shared DATA bucket `kogane-raw-evidence`):

```text
objects/<2 hex>/<sha256>                    manifest.json and each verified artifact
runs/sbi-shinsei/<run-id>/terminal.json     run completion record written last (artifact key/object mapping)
```

Unknown responses and authentication-response bodies are not stored in R2. The 4
core responses were verified by authenticated capture and local execution and
are stored only after passing strict schemas. Top-level `header.newToken`, used
to continue reads, is rotated within the same page, removed before leaving the
Container, and the JSON is re-encoded.

The scheduled container supplements the 4 core reads with the selected-period
savings activity described below. Execution timestamps remain distinct from
the requested and declared per-account date ranges. The CSV route remains an
unapproved candidate, refused before session access or communication.

The older `src/local/history-observation.ts` module still provides only an
explicit-period yen request (locally limited to 31 days) and offline inspection
of already captured JSON/CSV under its 2026-10-10 contract. It is not used by
the Worker or Container and retains `coverageStatus: unknown`. Its conservative
historical contract does not define the new scheduled parser. CSV session-token
rotation and byte-exact download/storage remain unverified; `purgeflag` business
semantics are still unverified.

`packages/collection` writes runs directly to shared DATA, retaining the
validated provider responses, request-bound history views and normalized
snapshot in memory until the terminal is written. The Processor registers DATA
terminals in-process ([processor.md](../../docs/processor.md)). Private Service
Binding calls to the central importer, `POST /backfill-raw-evidence`,
`scripts/backfill-raw-evidence.sh` and the dedicated source bucket were retired
on 2026-09-13 ([legacy-retirement.md](../../docs/legacy-retirement.md)).

Core-response field-name topology from Kuebiko captures is reflected in
synthetic fixtures and strict validators. Some known fields are optional because
only 1 sample exists; unknown fields, unknown nested items and unknown schemas
are refused, except in the lists of deposit contracts, which nobody has seen
filled
([usage checks](../../docs/sources/sbi-shinsei-bank.md#daily-usage-checks-2026-12-24)).
A validator implementation alone does not enable a route: an exact request
builder and successful execution in an accepted browser context are also
required.

## Monthly PDF reports

After the four core reads and the savings history below, the scheduled browser
session reads the report list, then downloads every offered month not yet
registered and the newest offered month. It uses the list's exact year/month
strings; the inspected account offered eight periods, so the public 60-month
description is not a promised file count.

The Worker validates strict JSON, success/echo, canonical base64, declared size
and PDF magic. It keeps PDF bytes only, with month/size/hash in existing private
artifact/unit metadata. Provider filenames, mail identifiers and report settings
are transient; no report content is parsed or logged. DATA uses content hashes
and immutable writes, with a month-plus-hash artifact key. Rechecking an
unchanged newest report reuses its existing object; changed bytes become a new
revision. Older registered months are skipped, including their potential later
revisions.

One PDF is limited to one MiB, the list to 120 months and the aggregate handoff,
including the savings history already held, to eight MiB. Failed or
budget-limited reports make the run partial while valid siblings are retained
and independently validated by the metadata-only parser. The existing
registration catalogue is the checkpoint for a later run. Report failures also
keep run-success-only core snapshots on their previous current capture; this
boundary is unchanged. A catalogue entry of `document: collected` names this
implemented capability, not verified production retention. No post-deploy
collection has been requested in this change. See
[ADR 0097](../../docs/adr/0097-sbi-shinsei-monthly-report-evidence.md).

## Login and secret

The login is read from Recludat at the start of each run, matched by the address
of the sign-in page
([ADR 0160](../../docs/adr/0160-collector-logins-from-recludat.md)). The
username is the ten digits of the branch (three) and the account number (seven),
and the password is the PowerDirect password.
[Recludat's entrypoint](https://github.com/risu729/recludat/blob/main/docs/design.md#logins-for-kogane)
has to list the ID of this Worker, and the vault item has to release
`<Worker ID>+username+password` in its text field `kogane`. A temporary failure
is asked again once after 60 seconds, so the read can take up to 3 minutes. When
the login cannot be read, the run ends with its `login-*` code before a
container starts.

The Worker's one secret is `RELAY_TOKEN`, used only for the earlier container's
public relay; its source is GitHub
([Worker secrets](../../docs/ci-cd.md#worker-secrets)). Keep its value out of
the repository, `.dev.vars`, logs and PRs.

The public admin entrypoint and dedicated token-synchronization script are
retired.

The local CLI reads credentials in this order, as
`{ "branchNumber": "...", "accountNumber": "...", "powerDirectPassword": "..." }`.

1. Standard input with `--credential-stdin` (for verification handoff from
   capture without disk).
2. `SBI_SHINSEI_CREDENTIAL_JSON`.
3. `/home/risu/.local/share/kogane/secrets/sbi-shinsei.json` with mode 0600.

FIDO, SMS and telephone-approval values are not collector secrets. Do not pass
credential values as CLI arguments.

## Local verification

```bash
mise run install                                 # from the repository root
mise run //services/collector-sbi-shinsei:test
mise run //services/collector-sbi-shinsei:ci       # typecheck, cf-typecheck, test, container
mise run //services/collector-sbi-shinsei:dry-run
bun src/local/cli.ts --dry-run
bun src/local/check-jsc.ts
```

`dry-run` and `cf-build` only build and validate; neither deploys.

For real capture, place dedicated Kuebiko Chrome on the official login screen
and use this form. Pipe stdin JSON from a producer that displays it in neither
the terminal nor shell history.

```bash
credential_producer |
  bun src/local/cli.ts -- \
    --credential-stdin \
    --output-dir /home/risu/.local/share/kogane/raw/sbi-shinsei
```

Output directories/files use 0700/0600. CLI logs contain only status, artifact
counts, balance/transaction counts and destination, excluding credentials, CAFIS
material, Authorization, CSRF and account values. A failed run prints one
`sbi-shinsei-local-failed` line whose `errorType` is the closed code of
`safeErrorType` (`src/diagnostics.ts`: the collector's own error classes by
constructor, `TypeError`, `SyntaxError`, `Error`, else `UnknownError`), never
the thrown `name` or message (`src/local/failure.ts`; until 2026-11-22 the line
carried the thrown `name` and a redacted message). The hybrid WSL-fetch
implementation remains for diagnostics, outside the main path.

## Enablement checklist

Production enablement of a catalog entry requires all of the following in the
same commit/PR.

1. Confirm exact method/origin/path/body names in an authenticated capture with
   a dedicated Kuebiko/Chrome profile.
2. Confirm the one-to-one mapping between a read-only UI action and request,
   without write side effects.
3. Represent response content type, maximum size, required/optional keys and
   error/login-redirect shapes in sanitized synthetic fixtures.
4. Test `newToken` rotation and stopping on 401/403/challenge/login redirects.
5. Exclude credentials, tokens, cookies, account numbers, customer names and
   real amounts from capture notes, fixtures and logs.
6. Replay only once within the same session and confirm row counts/meaning match
   the UI/export.

Entries not meeting this checklist cannot be reached from daily alarms or
operations requests.

## Cleanup inventory

When retiring this PoC, remove the following together. It currently remains
active to retain live-verification results.

- deployed Worker (its schedule is the Processor's `sbi-shinsei` alarm job; the
  Worker has no Cron Trigger);
- the Cloudflare secret `RELAY_TOKEN` (the admin trigger secret is no longer
  read);
- (the old dedicated source R2 bucket was deleted on 2026-09-13; keep shared
  DATA because other collectors and the Processor also use it);
- both Container applications and their image revisions;
- VPC binding configuration specifying TAMIA's `tunnel_id` directly;
- local Docker test container/image (remove after verification).

### Failure diagnostics

Collection failures emit a structured `*-collection-failure` event before
teardown or the DATA write. Join on `runId`; use `phase` to distinguish
collection from teardown, relay and shared-persist events. The event carries the
safe stage and available HTTP status as `diagnostics` fields. The collector
manifest stored in DATA keeps the three failure fields (`operation`,
`errorType`, `message`), but its `message` is an allowlisted code
(`safeFailureMessage` in `src/shared-collection.ts`) without the stage or HTTP
status, so use the Worker logs for diagnosis.

No exception message, stack, cause, request URL, credential, response body, or
unrecognized provider text is logged. Sony logs only fixed operation
IDs/currencies and the count of provider errors (no provider codes are currently
approved for logging). Shinsei accepts only known browser stages and records
whether authentication was attempted. Relay events include `runId`, a
relay-specific `relayId`, stage, duration, and close reason. A transport error
observed before close remains an error. Socket/stream rejections after peer or
upstream closure are informational `expected-close` cleanup events, rather than
collection failures. Every socket and stream lifecycle promise is observed, and
cleanup releases readers and writers. An unknown stage stays
`unknown-browser-stage`; a failed read is separate from subsequent
`NotAttempted` reads. No retries or collection requests are added.

Worker `sbi-shinsei-stage` and Container `sbi-shinsei-container-stage` events
provide stage start/end durations, including browser login, authenticated reads,
storage (`shared-persist`) and teardown. A validated partial handoff logs
`partial`, and the source terminal outcome remains distinct from storage and
cleanup. The Container image must be rebuilt to include `stage-diagnostics.mjs`;
deploying only the Worker updates relay cleanup but does not update browser-side
stage logging.

The Container CONNECT proxy now sends a normal WebSocket close (code 1000) on
local TCP closure and waits for all active relay handshakes before returning
from shutdown, including relays whose TCP socket has already disappeared. Only
connection failures or a two-second close timeout force termination. Abrupt
termination can otherwise appear as a runtime `Network connection lost`
exception in the Cloudflare response pump even after application cleanup
promises settle. `sbi-shinsei-container-relay-closed` records the bounded close
code and outcome. TCP EOF retains the stream's existing data flush, then sends
explicit close code 1000 through the relay's public WebSocket close method.
Explicit peer close codes pass through unchanged. An unexpected code 1006
remains `abnormal-close` even if the WebSocket did not emit a separate error
event. Chrome-side TCP resets retain `failureStage=local-tcp`, but an already
established Worker WebSocket still completes a normal close handshake. Worker
relay events include only the bounded peer close code and `wasClean` flag, never
close reason text, so platform-level disconnections can be distinguished from
application cleanup without exposing connection details. Every local CONNECT
socket keeps an `error` listener for its whole life, so a Chrome reset ends that
tunnel, never the Container process. A refused CONNECT (a host outside the
allowlist, or a port other than 443) is answered 403 and then drained so its
close is seen. Before 2026-11-08 a reset on such a socket was an unhandled
`read ECONNRESET` (the crash seen in the GLOBAL PASS copy of this relay). On
shutdown the proxy logs one `sbi-shinsei-container-relay-summary` line:
`connects`, `refused`, `refusedWhileClosing`, `established`, `upstreamFailed`
(502), `upstreamTimeout` (504), `abandoned` (Chrome reset it before any answer),
`serverErrors` and `socketErrors` by closed code, with the run id and no host.
The outcome counts add up to `connects`. Run
`node --test container/relay-lifecycle.node-test.mjs container/child-lifecycle.node-test.mjs`
for loopback WebSocket tests of normal closure, delayed handshakes, shutdown,
and timeout fallback; these require only the root dev dependency.

A container that did not start leaves its reason in the `code` of the failed
`container-start` stage, for example `container_not_ready`. Of the container
that collected before: lifecycle hooks retain bounded exit codes and fixed
stop/error reasons, and HTTP 500 diagnostics distinguish the SDK's startup,
disconnected-transport and proxy-error envelopes using a maximum 2 KiB,
one-second read; response text is discarded. Unknown or unreadable responses
stay unclassified. A 500 alone does not prove that the Node process crashed;
source completion and storage remain separate outcomes. These diagnostic changes
do not retry collection.

### Correlate relay activity and unused preconnections

The Container sends one empty binary WebSocket data frame when the relay opens,
before acknowledging CONNECT or forwarding TLS data. `initial-frame-queued`
records this zero-byte frame; it adds one queued frame and no queued bytes, and
does not count as a closing event. The Worker ignores empty payloads for
upstream connection creation, so an unused preconnection still creates no VPC
socket. Initial send failures remain visible and bounded by the connection
deadline. This preserves TLS byte order and addresses the observed zero-message
close case; collection success and runtime-error absence still need live
verification.

Join Container and Worker relay logs using `runId` and `relayId`: each CONNECT
relay generates a UUID that the Worker accepts only after validation. Container
events record fixed target labels, sent/received data-message counts and bytes,
sampled buffer sizes, requested/received close codes, and an ordered close
timeline. `firstCloseEvent` is the first observed closing event, not proof of
which remote component initiated shutdown; later stage events may follow the
terminal record. Worker counters distinguish WebSocket receipt, completed
upstream writes, upstream reads, and queued WebSocket replies, with
pending-write counts, sequence numbers and activity/cleanup timings. Queued
bytes do not prove peer delivery, and completed socket writes do not prove that
the bank processed those bytes.

The HTTPS relay creates its upstream VPC socket only when the first non-empty
client data reaches the write queue. An unused browser preconnection can
therefore close normally with `socketCreated=false` and zero upstream traffic;
no VPC socket was created for that connection. `socketCreated=true`
distinguishes a connection that reached the upstream transport. The destination
allowlist and port443 policy remain unchanged. Use these fields to locate a
failure boundary; they do not by themselves establish the cause of a platform
runtime exception. Payloads, tokens, URLs and arbitrary exception text remain
excluded from diagnostics.

### The managed container

`SbiShinseiCollector` in `src/managed.ts` (application
`kogane-sbi-shinsei-collector`) runs every collection. Its Durable Object starts
the container itself, without the `@cloudflare/containers` SDK
([ADR 0043](../../docs/adr/0043-cf-container-deployment.md#amendment-2026-12-24-move-each-collector-to-a-durable-object-managed-application)).
The container has no Internet access. The internal host `relay.internal` leads
to the `SbiShinseiRelay` entrypoint, which opens the tunnel to TAMIA for the
five hosts of a collection. It needs no token, because only this container is
given it.

`sbi-shinsei-managed-container` lines record each start (time, location codes
and image digest), exit and forced stop. A stored alarm stops a container that
has run for 15 minutes, also when its Durable Object restarted in between.

The container that collected before (`SbiShinseiCollectorContainer`) is still
deployed, so that this release can be reverted. A run first makes it stand aside
and fails without a login if that is not possible. Its removal takes the public
`/tcp` route, `RELAY_PUBLIC_URL` and `RELAY_TOKEN` with it, and
`POST /relay-check` in the container, which only the release before this one
used.

### Verify the Container rollout before a manual smoke run

This section describes the container that collected before; it applies again
only after a revert. The managed container has no rollout: each run starts the
image of the version its Durable Object runs, and its start line names the
digest.

A completed Worker deployment does not mean the Container image rollout has
finished. A newly assigned Durable Object can receive an older prewarmed image
while that rollout is replacing instances. The platform then asks that image to
stop, which can end the browser during an authenticated read and produce a
Container HTTP 500 even when the bank login succeeded. Do not attribute an
unclassified Container HTTP 500 to the bank. A grace period of 300 seconds makes
the rollout wait for a running collection
([ADR 0085](../../docs/adr/0085-collection-lease-heartbeat.md#amendment-2026-12-24-a-rollout-waits-for-a-running-collection)).

Before a smoke run, wait until the latest Container rollout
is `completed`, its target version/image matches the application's current
version/image, and any available prewarmed instances match that image. Do not
deploy another Container revision while the smoke run is in progress. After the
run, verify the actual assigned instance image as well; a successful run on an
older image does not validate the newly deployed code.

These read-only Cloudflare API endpoints expose the required metadata. Paths are
relative to `https://api.cloudflare.com/client/v4`; use the existing
authenticated operator session and substitute the relevant IDs:

| GET endpoint                                                                                 | Verification                                                                                                                                                                                              |
| -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/accounts/<ACCOUNT_ID>/containers/applications/<APP_ID>`                                    | Current application `version` and `configuration.image`.                                                                                                                                                  |
| `/accounts/<ACCOUNT_ID>/containers/applications/<APP_ID>/rollouts`                           | Latest rollout by `created_at`: `status`, `target_version`, and `target_configuration.image`.                                                                                                             |
| `/accounts/<ACCOUNT_ID>/containers/dash/applications/<APP_ID>/instances`                     | Available instances and assigned `durable_objects`; resolve the name `sbi-shinsei-collection` to its Durable Object ID (runs before 2026-12-24 each had their own, `run-<RUN_ID>`).                                                                                       |
| `/accounts/<ACCOUNT_ID>/containers/dash/applications/<APP_ID>/instances/<DURABLE_OBJECT_ID>` | Actual `instance.app_version`, `instance.image`, and historical `placements[].events` / `placements[].status`. This endpoint also retains stopped-instance details omitted from the active instance list. |

For a stopped instance, inspect the `VMStopped` event's `statusChange` fields,
especially `runtime_reason` and `container_exit_code`, and compare its timestamp
with the collection failure and teardown logs. A recorded
`runtime_reason=rollout` identifies replacement by a deployment; a missing exit
code is unknown, not zero. Memory usage near the instance limit alone does not
establish an OOM failure.

Keep inspection output to version/image, event name/time, health, runtime
reason, and exit code. Instance responses can also contain environment variables
and secret configuration: never dump the full response into logs, tickets or
fixtures.

## Selected-period savings activity

The scheduled container run collects every top-overview savings account over
the current Tokyo day back to the first day of the same month two years
earlier. One initial JSON response contains all money rows; the site's
thirty-row page requests only enrich descriptions and memos and are not
replayed. There is no collection-window parameter or continuation state.

Each account retains `raw-period-activity-NNNN.json` and a derived
`savings-activity-NNNN.json` that binds the response to the requested account,
native currency, product code and range. Both belong to one stable account unit
with its own terminal report and ranges. An unsupported response fails that
account with a closed code while later accounts are still read. Each history
read has a 30-second timeout; history and reports share one ten-minute deadline,
and history may hold at most six MiB of the handoff. An account past the
deadline or over that budget fails with `history_budget_exceeded`. Empty
responses are complete only for the observed explicit empty code and exact
shape; their missing account/currency/date echoes are supplied by the retained
request scope. Top-page activity and period history share provider reference
identity and current reads select the newest witness once, preferring history at
the same capture time. Hyper Yokin remains its own account stream; row balance
semantics remain unverified.

See
[the observed contract](../../docs/sources/sbi-shinsei-bank.md#selected-period-savings-history-observed-2026-11-10)
and [ADR 0095](../../docs/adr/0095-sbi-shinsei-selected-period-history.md).
Production collection/publication is a separate verification step.

The account-coverage view currently attributes cells from observation rows only.
A complete-empty savings history has no transaction observation, so this cell
remains in the view's unattributed list. Its exact account/currency/request
range remains in the derived artifact, and its hashed account unit, terminal
report, dated ranges and complete-empty parser claim retain the evidence.
No amount or synthetic statement observation is created to force attribution.

## Container browser build

The image installs a version/size/SHA-256-pinned official Google Chrome Stable
payload over the existing Playwright Noble base, without an APT install step.
[ADR 0112](../../docs/adr/0112-pinned-chrome-collector-builds.md) records the
retained wrapper/channel behavior and skipped package hooks; the
[maintenance procedure](../../docs/pinned-chrome-builds.md) records signed
provenance, generated build inputs and offline image checks. These synthetic
checks do not establish a provider login or production collection.
