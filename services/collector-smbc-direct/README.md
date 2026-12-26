# SMBC Direct backfill Worker PoC

A Cloudflare Worker PoC in which a person approves SMBC Direct QR
authentication, then the authenticated session backfills yen ordinary-deposit
details month by month from 2019. Cloudflare Zero Trust Access protects the
screen/API; official raw responses and normalized results are stored in private
R2.

The same approved session also captures the AUD foreign ordinary balance and
queries its retained history month by month, from the first day three months
before the approval's JST month through the last finished JST day. Only the
observed explicit-empty history response is supported. Any nonempty history or
unknown layout makes the run partial; movement IDs, directions and applied rates
are not guessed. This is partial progress on
[issue 1245](https://github.com/risu729/kogane/issues/1245), not its completion.
See the
[dated observation](../../docs/sources/smbc-bank.md#authenticated-aud-observations-2026-11-10).

## Runtime profile

- **Browser: none.** No Cloudflare Browser Run, Container Chrome/Chromium or
  external browser session is used; `wrangler.jsonc` declares no browser or
  container binding. A person approves the QR in the SMBC app.
- Worker `fetch` through the `TAMIA` VPC network binding runs the QR login and
  every read (`src/smbc.ts`, `src/session.ts`). There is no browser-to-`fetch`
  handoff.
- State and scheduling: one SQLite Durable Object, `SmbcBackfillSession`
  (binding `BACKFILL_SESSION`), per hashed Cloudflare Access identity holds the
  encrypted session and progress. Its own Durable Object alarms process three
  monthly chunks each, and wait for the next JST midnight before a chunk whose
  last day has not ended (`src/session.ts`).
- Execution: entrypoint `src/worker.ts`; every route requires a Cloudflare
  Access identity. There is no `ScheduledCollection` entrypoint, no Cron
  Trigger, no D1 binding and no `withCollectionLease`; the `smbc-direct` entry
  in [`config/alarm-jobs.json`](../../config/alarm-jobs.json) is `manual`,
  disabled and unsupported. Writes go to shared DATA (`kogane-raw-evidence`),
  staged per chunk and finished with the terminal last
  (`src/shared-collection.ts`).
- Retries: a failed chunk is retried by the Durable Object alarm up to three
  times in a row, after 2^n × 2 seconds, before the run fails (`MAX_RETRIES`,
  `src/session.ts`).
- Budgets: `wrangler.jsonc` sets no `limits`; the CPU and subrequest budgets in
  effect are not recorded in the repository.

<a id="操作"></a>

## Operation

1. Open the Worker URL and authenticate through Cloudflare Access.
2. Press `QRを生成` ("generate QR"). No period selection is accepted: yen
   history starts at the Web bankbook's earliest available date, 2019-01-01, and
   AUD history starts at the first day three months before the current JST
   month. Both end on the last finished JST day.
3. Scan the QR in the SMBC app and approve Safety Pass.
4. Press `承認済み・backfill開始` ("approved; start backfill").
5. The screen refreshes progress every 3 seconds. Work continues through Durable
   Object alarms, so the screen may be closed.

Confirming the QR too early yields `approval_not_completed_generate_new_qr`.
Generate a new QR, finish app-side approval, then start backfill. If the SMBC
session expires mid-period, generating/approving a new QR resumes the same Run
from its uncaptured month. `QRを生成` returns the same QR while valid, so
generate after expiry.

If the first yen balance request failed before storing either artifact, the
next holder-approved continuation reads the missing balance before scheduling
monthly queries. It uses the request time for `observedAt` and keeps the
original history window, completed months and AUD results. An existing raw and
normalized balance pair is reused without another request. A mismatched or
incomplete pair stops the continuation with `balance_inventory_incomplete` to
protect prior evidence. An explicit rejection from the balance inquiry
(`success: false`) fails with `balance_rejected`, even if the response includes
a number. A failed balance acquisition leaves the run incomplete and does not
start another login.

Foreign HTML is parsed structurally with the existing parse5 8.1.1 library; only
reviewed fields become JSON. Entities are decoded once and never reparsed as
markup. Financial context requires the unique visible main/account heading;
hidden/template/script lookalikes cannot establish it. The explicit-empty
getData marker is checked with Acorn 8.19.0 syntax nodes, without execution.
Hidden classic scripts still participate in contradiction checks; duplicate or
rewritten protected bindings, unknown modules and malformed evidence are
refused. See the
[source contract](../../docs/sources/smbc-bank.md#authenticated-aud-observations-2026-11-10).

Shared storage retains existing partial terminals. Additional captures go to
continuation terminals; final success is another completion terminal containing
every captured artifact. Yen history, the AUD balance and AUD history are
independent units. A complete yen unit publishes new evidence even if AUD
history fails. The AUD balance is captured first and publishes even if a later
yen request or the unreviewed AUD history fails. Migration 0096 explicitly
enables those four datasets through the existing independent-unit policy,
preserving operator overrides. An incomplete unit remains ineligible. A
continuation includes that unit's earlier partial data when it completes and
omits independently completed units already published earlier.

The screen shows `取得完了` ("capture complete") and `共有保存` ("shared
storage") separately. If shared storage failed or is unconfirmed,
`保存済み明細の取り込みを再試行` ("retry importing saved details") republishes
from staging without logging into the bank or capturing again. After shared
storage completes, central registration/parsing completion is checked
separately.

The operator screen explains a provider refusal outside statement service
hours separately from a generally unavailable login page. If the monthly
walk has stopped with months remaining after the normal retry budget, the
service-hours message calls for a fresh holder approval when service resumes.
A running retry receives no such prompt. A failed sign-off remains visible
independently of the collection result. It cannot replace the reason that a
partial or failed acquisition stopped. The manifest keeps both failure codes.

<a id="保存内容"></a>

## Stored contents

- Current yen ordinary-deposit balance: official raw Shift_JIS JSON and
  normalized JSON.
- AUD ordinary balance: sanitized JSON with exact decimal text, the bank's
  displayed yen equivalent and current reference FX quote. The quote stays
  metadata and is never a transaction rate or another additive balance.
- Retained AUD history: sanitized JSON containing the requested month and the
  exact observed explicit-empty code, only after account/currency, date range,
  message and absent-table checks pass. Raw HTML and its session fields are
  discarded; they are never staged or returned to the UI.
- Monthly deposit/withdrawal details: official raw Shift_JIS JSON and normalized
  JSON.
- Normalized details: bank detail ID, date, deposit/withdrawal amount,
  description, post-transaction balance and direction.
- Manifest per run: period, chunk progress, counts, artifact size, SHA-256,
  failure code and logout result.

Monthly chunks are staged under `raw/smbc-direct/YYYY/MM/DD/<run-id>/...` in
shared DATA (`kogane-raw-evidence`). On run completion they are checked against
the manifest, written to `objects/<2 hex>/<sha256>`, then followed by terminal
`runs/smbc-direct/<run-id>/terminal.json` last. Neither keys nor manifests
contain account numbers or user names.

<a id="セッション設計"></a>

## Session design

- The QR challenge and authenticated cookie/top page are encrypted with
  AES-256-GCM in Durable Object storage.
- The SMBC password is not stored. Pressing `QRを生成` reads the login from
  Recludat; the branch and account numbers that every later read asks for are
  kept inside the encrypted challenge and session.
- 1 Durable Object is used per 1 Access identity, with the identity hashed using
  SHA-256 for its name.
- Each 1 alarm processes 3 monthly chunks, persisting the session/manifest after
  each chunk.
- Completion performs official logout and deletes the encrypted session.
- Raw details are not returned to UI/API. The screen shows only run ID, period
  progress, counts, error code and manifest key.

## Login and secret

The login is read from Recludat once per sign-in, when `QRを生成` starts one,
matched by the address of the sign-in page
([ADR 0160](../../docs/adr/0160-collector-logins-from-recludat.md)). Finishing
the approval, the alarms and the republication read nothing.
[Recludat's entrypoint](https://github.com/risu729/recludat/blob/main/docs/design.md#logins-for-kogane)
has to list the ID of this Worker, and the vault item has to release
`<Worker ID>+username+password+店番号` in its text field `kogane`. The username
is the seven-digit account number, and the item's field `店番号` holds the
three-digit branch number; any other shape stops before the bank is asked. When
the login cannot be read, the screen says so and no QR is made. It is not asked
again by itself, because a person is waiting and can press the button again.

The Worker's one secret is `SESSION_ENCRYPTION_KEY`, 32 random bytes in base64.
It encrypts the challenge and the session in the Durable Object, so a new key
costs an unfinished run a new QR approval.

<a id="中央raw-evidenceへの保存"></a>

## Central raw-evidence storage

`packages/collection` writes runs directly to shared DATA, and the Processor
registers DATA terminals in-process ([processor.md](../../docs/processor.md)).
See
[collection.md](../../docs/collection.md#smbc-direct-kogane-smbc-direct-backfill-poc)
for staging rereads and their bounds. `RAW_EVIDENCE_IMPORTER` Service Binding,
`POST /backfill-raw-evidence`, `scripts/backfill-raw-evidence.sh` and the
dedicated source bucket were retired on 2026-09-13. Old staging objects are
already in central DATA under the same keys, and Durable Object progress can
resume from DATA ([legacy-retirement.md](../../docs/legacy-retirement.md)). No
GitHub Actions cron, Queue or extra scheduled trigger is used.

## Cloudflare resources

- Worker: `kogane-smbc-direct-backfill-poc`
- Durable Object: `SmbcBackfillSession`
- R2 binding: `DATA` → `kogane-raw-evidence` (shared by all collectors; the old
  dedicated source bucket was deleted on 2026-09-13)
- Worker secret: `SESSION_ENCRYPTION_KEY`
- Worker-level Cloudflare Access: protects production and preview (preview
  itself is disabled)

The Worker also returns 403 to requests without Access authentication. POST
requires the same origin and a custom action header.

<a id="実証状態"></a>

## Verified state

- Local SMBC Direct: after Safety Pass approval, yen balance, 14 details for the
  current month, deposit/withdrawal totals and logout succeeded.
- Worker QR challenge: ordinary Workers egress returned SMBC `ERRINFO`; the
  existing TAMIA VPC binding successfully generated it.
- Worker login/backfill to SMBC Direct: Safety Pass QR approval through TAMIA,
  93 months from 2019-01-01 through 2026-09-01, 1,069 detail rows, 188
  artifacts, failure 0 and successful logout were also confirmed in the private
  R2 manifest.
- The 1st authenticated session lost `TPALTOP` at 48/93 months and became
  partial after 3 retries. Approving a new QR resumed the same Run ID from month
  49 while retaining 98 existing artifacts, eventually reaching success.
- Zero Trust Access: configured with the existing `default` policy requiring
  WARP/Gateway and an allowed email domain.

Ordinary Workers egress and TAMIA were A/B tested with identical
code/credentials. The former returned an HTTP 200 SMBC `ERRINFO` form, the
latter a `BCATBCA` Safety Pass form. This PoC therefore sends only the 2 SMBC
hosts through `TAMIA.fetch()`. Configuration is fixed to an exact-origin
allowlist; arbitrary client-specified destinations are refused.

<a id="埋められるmoney-forward-gap"></a>

## Money Forward gaps this can fill

- Post-transaction balance for each detail row.
- SMBC internal JSON `meisaiId`.
- Original bank descriptions and raw responses.
- Backfill independent of MF free-tier display period, connection count and
  refresh frequency.
- Success/failure and capture time per chunk.

SMBC Direct cannot fill card-usage status, billing months/payment dates,
installments/revolving payments, merchant details, refund links or `Vポイント`
(V Point).

## Cleanup

Remove these together after verification:

- Worker `kogane-smbc-direct-backfill-poc`.
- Durable Object instances/storage.
- Worker secrets and Access application.
- `/home/risu/.local/state/kogane/smbc-direct-bitwarden-item-id`.
- `/home/risu/.local/state/kogane/smbc-direct-session-encryption-key`.

Shared TAMIA Tunnel `6b0ccf30-68b2-494e-baa8-f4f9f3e46b33`, personal WARP
configuration and the existing `default` Access policy serve other uses and are
excluded from cleanup. This PoC created no D1, Queue, Cron trigger, Container or
Container image. See [`RESOURCE_INVENTORY.md`](RESOURCE_INVENTORY.md).
