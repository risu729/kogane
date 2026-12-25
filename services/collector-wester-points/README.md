# WESTER Points inquiry

[WESTER Points scope](https://github.com/risu729/kogane/issues/498) ·
[Member observations](../../docs/sources/wester.md) ·
[ADR 0145](../../docs/adr/0145-wester-points-balance.md) ·
[ADR 0160](../../docs/adr/0160-collector-logins-from-recludat.md)

## Runtime profile

The `kogane-wester-collector` Worker opens a fresh desktop browser with the
`BROWSER` binding for the whole collection: one sign-in and one read-only page.
There is no Container, Durable Object, saved login or stored browser state.

The run first reads the WESTER ID and password from Recludat's vault with the
[shared reader](../../packages/collection/src/recludat-login.ts). The `LOGIN`
binding's `url` property is the sign-in form's address, and the `IDENTITY`
binding gives a new identity token for each read. A temporary failure of the
vault is asked again once, after 60 seconds. Without exactly one login, or with
an ID that is not 12 digits or a control character in the password, the run ends
with one of the
[`login-` codes of the read](../collector-yodobashi/README.md#runtime-profile)
before the browser starts, and nothing is sent to the provider.

The run opens the address behind the `ポイント履歴` link of
[My Page](https://wester.jr-odekake.net/mypage). Its redirects end at the
sign-in form on `auth.westjr.co.jp`, and after the sign-in at the points page
`https://icoca.jr-odekake.net/pc/pointref.do`. The Worker checks the form, its
fields, its one `ログイン` button and the absence of a challenge before each
step, records the `wester-web` sign-in attempt and presses the button once. A
verification request, a rejected sign-in or any other page ends the run. Nothing
at the provider is retried, and no control on the points page is pressed.

A page that answers the sign-in with `location.reload()` would make the browser
send it again. Every later POST to that address is stopped before it leaves
([guard](../../packages/collection/src/single-submit.ts)), and the run ends with
`login-unconfirmed`. A 307 or 308 answer still carries the sign-in on to its
next address, once. The guard covers this tab and this address only.

The Processor owns the schedule. CORE 0169 seeds a **disabled** daily job at
07:50 JST (`50 22 * * *` in UTC). Requests use the same `ScheduledCollection`
entrypoint and `SCHEDULE_DB` lease. Only `GET /health` is public. Each page wait
is limited to 20 seconds. Later than 120 seconds after the login was read,
neither the sign-in nor the reading starts. Logs contain
closed codes and a redacted trace; the member's name never leaves the page.

## What gets stored

One UTF-8 JSON document, `points-balance.json`, in unit `points-balance` with
role `sanitized_provider_capture`: the total, the basic subtotal with its two
rows by through-day, and the zero limited subtotal, in the
[projection](../../docs/sources/wester.md#member-inquiry-projection) that
`wester-points-balance` reads. The terminal is written last, under
`runs/wester-points/`, by producer `collector-wester-points` for CORE source
`wester`. The 13 months of point history are not collected.

## What a failed run says

The run, its unit and its report carry the same `safeErrorCode`. The first two
mean that the page shows something this collector does not know, such as a kind
of point that was never used before, so a scheduled run reports the change
instead of storing a partial balance:

| Code                                                    | Meaning                                                                                                                                                                                            |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `limited-points`                                        | `期間・用途限定ポイント` shows an amount above zero                                                                                                                                                |
| `unknown-section`                                       | The main content has a heading, a table or a text other than the known ones, for example `チャージ専用`, `30P` or a new notice                                                                     |
| `inquiry-unsupported`                                   | The known sections changed: for example a limited section that is not the one zero row, one or three dated basic rows, or a grouped amount such as `1,200ポイント`; none of these was observed yet |
| `verification-required`                                 | The provider asked for a code or showed a CAPTCHA                                                                                                                                                  |
| `login-form-unsupported`                                | The form did not open or is not the observed one; nothing was sent                                                                                                                                 |
| `login-unconfirmed`                                     | The sign-in may have been sent and the browser is still on the sign-in host                                                                                                                        |
| `navigation-failed`                                     | The sign-in host was left, but the points page did not open                                                                                                                                        |
| `browser-unavailable`, `run-deadline` | No Browser Run session, or out of time                                                                                                                                                 |

Every stored run also reports the usage check `limited-points`
([ADR 0152](../../docs/adr/0152-usage-checks.md)): `unused` for the explicit
zero, `in_use` with the failure of that name, `unreadable` after any other
failure.

## First production check

1. Check that the release applied the
   [ingest bootstrap](../../infra/bootstrap/ingest-clients.sql).
   [Recludat's entrypoint](https://github.com/risu729/recludat/blob/main/docs/design.md#logins-for-kogane)
   has to list the ID of this Worker, and the vault item has to release the
   login to it: `<Worker ID>+username+password` in the field `kogane`. A Worker
   that is deleted and created again has a new ID and needs both again.
2. Follow the
   [operations preflight](../../docs/ops-api.md#requesting-a-collection-as-an-agent)
   and request one `collect` for `wester`. The first one, on 2026-12-25, was
   [asked for a one-time password](../../docs/sources/wester.md#15-2026-12-25-utc--first-sign-in-from-browser-run),
   which this collector does not answer. Request no other and keep the schedule
   disabled until it does.
3. Check registration, publication and the balance in READ, then enable the
   schedule. Report only counts, stages and closed codes.

## Local verification

Run `mise run //services/collector-wester-points:ci` and
`mise run //services/collector-wester-points:dry-run`. The browser tests use the
repository's locked Playwright Chromium or `CHROMIUM_PATH`, and every request is
answered locally in an offline context from synthetic pages.
`services/processor/test/wester-pipeline.test.ts` takes a run of this collector
through the ingest bootstrap, registration, parsing and publication.
