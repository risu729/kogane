# Vpass JSON client PoC

An intentionally small proof of concept for collecting SMCC Vpass
card statements without Chrome and without reusing an existing browser cookie
jar. It authenticates from a Vpass ID/password, calls Vpass's private JSON API,
and preserves each JSON response as raw evidence.

This is not an official SMCC integration. Endpoint and anti-bot behavior can
change without notice. Do not turn this into a hosted service or send Vpass
credentials, cookies, or card identifiers to a third party.

## Runtime profile

- **Browser: none.** No Cloudflare Browser Run, Container Chrome/Chromium or
  external browser session is used.
- Worker `fetch` directly runs the Vpass Android authentication, card/month
  enumeration and statement-JSON protocol. No existing browser cookie,
  JavaScript execution or TLS impersonation is needed either.
- Historical browser use during research/verification is not a current
  collector-runtime dependency.

Before maintaining a private Vpass client, see the
[aggregator alternatives](../../docs/vpass-aggregators.md). In particular,
freee offers a self-service official JSON API for synchronized credit-card
statements, and Zaim has a cheap validation path whose one remaining question
is whether its public API exposes auto-imported rows.

## Daily credit snapshots

The normal hosted card visit also captures the observed authori/revolving
read routes in the same selected-card session. It stores an independent
daily `<session>-credit-card-NNN` run, so a statement failure cannot discard
a successful card snapshot. The `credit/authori.json` and `credit/revo.json`
artifacts register under v8 and publish through `vpass-credit-snapshot`;
the existing card ordinal plus durable v2 binding shape is reused.

Reader 1.0.2 admits the observed normal Authori module transition
`vp.member.pages.info` only for `credit/authori.json`, alongside its prior
empty transition. Revo stays empty-only; unsuccessful sessions and unknown
transitions still fail closed. Migration 0102 advances only the complete
shipped default snapshot policy and preserves operator alternatives.

Authori integer values represent thousands of JPY, checked against the display
in 万円; they are explicitly reported at 1,000 JPY precision. Separate revolving
`revoZan`/`hensaiAmount` are signed reported yen. Shared
overall/card/component/available figures are non-additive and outside assets or
canonical liabilities. Hidden rows are unavailable, never zero. The new credit
sanitizer retains observed Authori financial fields while removing
session/authentication/card-reference material; statement sanitizer v1 bytes are
unchanged. Exact installment precision remains unsupported and the catalogue
stays partial. No V Point data is collected again. The same run stores
`credit/benefit.json`, the spending counted toward the card's yearly benefit
(特典達成状況), reduced to named fields. If it can't be read, the credit and
statement runs are stored and the card counts as failed. See
[ADR 0105](../../docs/adr/0105-vpass-reported-credit-snapshots.md) and the
[dated observation](../../docs/sources/vpass.md).

## What it does

1. Creates a fresh in-memory cookie jar and reproduces the Vpass Android 5.12.0
   `Config` / `Fauth` protocol with a stable generated device ID.
2. Authenticates directly from the Vpass ID/password; no browser cookie or TLS
   impersonation is required for this path.
3. Calls `dropdownlist_init/v1` to enumerate cards.
4. Calls `operation_card_update/v1` to select each card in the server-side
   session.
5. Calls `web_meisai_top/v1` with an empty content object. The response's
   `seikyuYMList` / `comSeikyuYMList` is the authoritative list of available
   months; the client does not probe a guessed date range.
6. Calls `web_meisai_top/v1` with `{ "p01": "YYYYMM", "p03": "1" }` for each
   returned month and follows either response family:
   - `WebMeisaiTopDisplayServiceBean`: `p03`/`nextPageRow` pagination.
   - `CustomizedMeisaiAnsDisplayServiceBean`: `meisai_ans/v1`
     `{ seikyuYM, start, end }` pagination. The indices are encoded as strings,
     matching `CardUseDetailRequest` in the Android app.
7. Writes the original JSON bytes page by page plus a small `manifest.json`.

The hosted Worker sanitizes each card's responses with `vpass-json-sanitizer`
v1 (`src/sanitize.ts`), which replaces authentication, session, device and
card-reference fields, and writes one run per card into the shared `DATA`
bucket (`kogane-raw-evidence`) through `packages/collection`: the
content-addressed objects first, then the `terminal-v1` manifest. A card that
collected nothing still writes a `failed` terminal with no artifact. The
Processor registers each terminal in process
([processor.md](../../docs/processor.md)); see
[collection.md](../../docs/collection.md#vpass-servicescollector-vpass-kogane-vpass-collector-poc)
for the artifact keys and terminal fields.

The hosted Worker reads the Vpass ID and password from Recludat at the start of
each run, before it contacts Vpass
([ADR 0160](../../docs/adr/0160-collector-logins-from-recludat.md)).
[Recludat's entrypoint](https://github.com/risu729/recludat/blob/main/docs/design.md#logins-for-kogane)
has to list the ID of this Worker, and the vault item has to release
`<Worker ID>+username+password` in its text field `kogane`. A temporary failure
is asked again once after 60 seconds, so the read can take up to 3 minutes. A
login that can't be read ends the run with its `login-*` code. `VPASS_ID` and
`VPASS_PASSWORD` set as Worker secrets earlier are no longer read. The secrets
in use are `VPASS_DEVICE_ID`, `VPASS_AUTH_PUBLIC_KEY_B64` and
`VPASS_CONFIG_PUBLIC_KEY_B64`.

Card binding (ADR 0023, ADR 0029): before sanitizing, the Worker derives each
card's durable binding token from the selection and discovery responses
(`src/card-binding.ts`, the retired importer's checks) as the unkeyed
`vpass-card-v2-` SHA-256 of the card tuple, and stores only the token, as
`card-identity-binding.json` on a second unit of the card's run. No secret is
needed; a `VPASS_CARD_BINDING_KEY` set earlier is no longer read and can be
removed with `wrangler secret delete VPASS_CARD_BINDING_KEY`.

When the responses carry no card tuple, or it fails a check, the run is stored
with no binding, its rows stay unresolved, and the persist log line carries a
closed `binding` code. See
[collection.md](../../docs/collection.md#vpass-servicescollector-vpass-kogane-vpass-collector-poc).

The per-source bucket, the import Queue and its dead-letter queue, the private
importer Service Binding and `scripts/backfill-raw-evidence.sh` were retired on
2026-09-13 ([legacy-retirement.md](../../docs/legacy-retirement.md)). The
Worker has no Cron Trigger (`triggers.crons` is empty in `wrangler.jsonc`):
the Processor's `ScheduleAlarm` calls `ScheduledCollection.runScheduled`
(`src/schedule-entrypoint.ts`) for the `vpass` job in
[`config/alarm-jobs.json`](../../config/alarm-jobs.json)
([schedules.md](../../docs/schedules.md)).

Registration is bounded per invocation by an operation budget, not by the number
of statement pages (issue #87, [processor.md](../../docs/processor.md) §3.3). A
card of about twenty pages registers in one invocation; a longer one yields with
its progress in CORE and is continued on the next Processor tick (the
five-minute `processor-tick` alarm job), so it is sealed within minutes rather
than in one call that could pass a documented per-invocation limit.

The PoC deliberately does not turn the provider JSON into final ledger rows.
That parsing belongs to Kogane's deterministic observation layer; keeping the
responses intact makes it possible to re-parse them later.

The temporary daily Cloudflare deployment is documented in
[`../../docs/vpass-cloudflare-temporary-collector.md`](../../docs/vpass-cloudflare-temporary-collector.md).

## Run

Requires Bun 1.3 or later and the two exact public-key assets recovered from the
APK as described in
[`../../docs/vpass-android-reproduction.md`](../../docs/vpass-android-reproduction.md).

```powershell
mise run install                     # from the repository root
cd services/collector-vpass
bun src/mobile-cli.ts -- --auth-key /private/f2hKiZCtFQdbfuiVGduZ.pem --config-key /private/pubkey_relese.pem
```

The password prompt is masked. Credentials and cookies are neither printed nor
written to disk. To choose an output directory, add `--output`. The older
browser-shaped `impit` experiment remains available as `bun src/cli.ts`.

```powershell
bun src/mobile-cli.ts -- --auth-key /private/auth.pem --config-key /private/config.pem --output "D:\private\kogane-vpass"
```

The default is a timestamped directory below `services/collector-vpass/output/`,
which is gitignored. Output contains full financial data and must be treated as
sensitive.

```text
output/<timestamp>/
├── manifest.json
├── session/card-list.json
└── card-001/
    ├── select-card.json
    ├── web-meisai-top.json
    └── months/202608/
        ├── top-000.json
        └── answer-001.json
```

## Known limitations

- Normal hosted card persistence also emits a bounded, counts-only
  `vpass-statement-count-shapes` diagnostic from pages already captured.
  It adds no provider or storage request and exposes no card, run or month
  identifier. It distinguishes response families and row-shape/count
  relations without changing coverage. `unavailable` means no diagnostic
  evidence, not zero rows. The diagnostic itself never makes a partial card
  complete; see the
  [ADR 0023 amendment](../../docs/adr/0023-vpass-collector-card-binding.md#counts-only-shape-diagnostic-amendment-2026-10-10).
  Its row classifier (`src/statement-rows.ts`) is shared with the month check,
  which leaves a finalized page's `45` and `4C` header rows out of the count it
  compares with `allCnt`
  ([2026-11-19 amendment](../../docs/adr/0023-vpass-collector-card-binding.md#amendment-2026-11-19-a-finalized-pages-45-and-4c-header-rows-are-not-counted)).
- The Android API authentication, all-card selection, available-month discovery,
  finalized statements, and unsettled statements were live validated with a
  fresh session. Account-specific response data and counts are not committed.
  The hosted collector remains an intentionally disposable experiment, not a
  stable provider integration.
- Accounts that require an additional authentication interaction are not
  supported.
- The normal `WebMeisaiTopDisplayServiceBean.meisaiList` uses positional
  `rowType`/`data` arrays. This PoC saves those arrays losslessly instead of
  guessing their meaning.
- On HTTP 401/403 the client stops without retrying. This avoids login loops and
  account lockout when Akamai or Vpass behavior changes.
