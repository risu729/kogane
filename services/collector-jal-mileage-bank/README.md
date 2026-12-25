# JAL Mileage Bank mileage detail

[JAL Mileage Bank scope](https://github.com/risu729/kogane/issues/497) ·
[Member observations](../../docs/sources/jal.md#mileage-detail-page-2026-12-24-utc)
·
[ADR 0151](../../docs/adr/0151-jmb-mileage-balance.md#amendment-2026-12-24-utc--detail-page-and-collection)

## Runtime profile

The `kogane-jal-mileage-bank-collector` Worker opens a fresh desktop browser
with the `BROWSER` binding for the whole collection: one passkey sign-in and one
page. There is no Container, Durable Object, saved login or stored
browser state. The owner supplies the JMB passkey as the Worker secret
`JMB_PASSKEY_JSON`; without a valid one a run stops before the browser starts.

The run opens `https://www121.jal.co.jp/JmbWeb/JR/CnfMlg_ja.do`, which redirects
to the member sign-in on `jallogin.jal.co.jp`. It chooses the passkey form,
checks it, enters the JMB number stored with the passkey, records the `jmb-web`
sign-in attempt and presses `ログイン` once. A virtual authenticator holding
that one passkey answers the request. A one-time password, a CAPTCHA, a rejected
sign-in or any other page ends the run. Nothing is retried, and the password
form is never used. A scheduled run presses no control on the detail page. A
requested run chooses `まとめて表示` in the select above the activity once,
which sends the page's own form. The sign-in needs two requests to JAL's login
API. A third one, or a repeated form post such as a page that reloads itself
causes, is stopped before it leaves the browser, and the log then has
`repeat-stopped` among its `loginAnswers`.

The Processor owns the schedule. CORE 0173 seeds a **disabled** daily job at
08:10 JST (`10 23 * * *` in UTC). Requests use the same `ScheduledCollection`
entrypoint and `SCHEDULE_DB` lease. Only `GET /health` is public. Each page wait
is limited to 30 seconds, and after 150 seconds neither the passkey is sent nor
the reading starts. Logs contain closed codes, the provider's sign-in result
codes and a redacted trace; the member number never leaves the page.

## What gets stored

UTF-8 JSON documents with role `sanitized_provider_capture`:

- `miles-activity/YYYY-MM.json` in unit `miles-activity:YYYY-MM`, one per month:
  the rows of the activity table and the valid miles before the first one, which
  `jal-mileage-bank-miles-activity` reads
  ([ADR 0156](../../docs/adr/0156-jmb-mileage-activity.md)). A scheduled run
  stores the current month and the two before it, a requested run all 13 months
  the page offers.
- `miles-balance.json` in unit `miles-balance`: the valid miles with their
  displayed day and the expiry block, in the
  [projection](../../docs/sources/jal.md#jmb-balance-projection) that
  `jal-mileage-bank-miles-balance` reads.

The terminal is written last, under `runs/jal-mileage-bank/`, by producer
`collector-jal-mileage-bank` for CORE source `jal`. The log says how many months
were stored (`activityCount`), never which rows they hold.

The log line `jal-mileage-bank-scheduled-collection` and the observation carry
`expiryDisplay`. `none-displayed` means that the page still says that no mile
expires. `unread` means that it shows something else or no such block: the
balance is stored, and the stored text is what a reader for dated miles needs.
Each run also answers the
[usage check](../../docs/collection.md#usage-checks-adr-0152) `expiring-miles`:
`in_use` when a month has an amount above zero.

## What a failed run says

Each failed unit and its report carry a `safeErrorCode`, and the run carries the
first of them. A run is `partial` when only the balance or some months failed:

| Code                                                    | Meaning                                                                    |
| ------------------------------------------------------- | -------------------------------------------------------------------------- |
| `verification-required`                                 | The provider asked for a one-time password or showed a CAPTCHA             |
| `login-form-unsupported`                                | The passkey form did not open or is not the observed one; nothing was sent |
| `login-rejected`                                        | The sign-in page showed an error after the passkey was sent                |
| `login-unconfirmed`                                     | The passkey may have been sent and the detail page did not open            |
| `detail-unsupported`                                    | The balance is not there once or not in the observed form                  |
| `activity-unsupported`                                  | The activity table or its form is not the observed one, or a row is lost    |
| `activity-unavailable`                                  | The whole period did not open, or the page does not reach back to the month |
| `not-configured`, `browser-unavailable`, `run-deadline` | No valid secret, no Browser Run session, or out of time                    |
| `run-failed`                                            | An unexpected error in the Worker                                          |

## The passkey secret

`scripts/sync-bitwarden-passkey.mjs` reads the JMB passkey from an unlocked
Bitwarden CLI and prints only whether exactly one usable passkey was found. With
`--put` it pipes the passkey to
`wrangler secret put JMB_PASSKEY_JSON --name kogane-jal-mileage-bank-collector`.
The owner runs it. Do not set the secret in the dashboard.

## First production check

1. Check that the release applied the
   [ingest bootstrap](../../infra/bootstrap/ingest-clients.sql) and that the
   owner set the secret. The first deployment declares no required secret,
   because the pinned CLI refuses a new Worker whose required secrets were never
   set. Afterwards declare the name in `secrets.required` in `wrangler.jsonc`
   and as `bindings.secret()` in `cloudflare.config.ts`.
2. Follow the
   [operations preflight](../../docs/ops-api.md#requesting-a-collection-as-an-agent)
   and request one `collect` for `jal`. Whether JAL accepts the passkey from
   Browser Run is unknown until then. If the provider asks for more
   verification, stop and keep the schedule disabled.
3. Check registration, publication, the balance and the 13 months in READ.
   If only the older months are missing and `loginAnswers` has
   `repeat-stopped`, the site came back with a second form post to the page,
   which was not expected ([sign-in limit](#runtime-profile)). Request a second
   run, and check that the owner can still sign in with the same passkey: only
   repeated use shows whether JAL objects to a passkey whose counter stays 0.
4. Then enable the schedule. Report only counts, stages and closed codes.

## Local verification

Run `mise run //services/collector-jal-mileage-bank:ci` and
`mise run //services/collector-jal-mileage-bank:dry-run`. The browser tests use
the repository's locked Playwright Chromium or `CHROMIUM_PATH`, and every
request is answered locally in an offline context from synthetic pages.
`services/processor/test/jmb-pipeline.test.ts` takes a run of this collector
through the ingest bootstrap, registration, parsing and publication.
