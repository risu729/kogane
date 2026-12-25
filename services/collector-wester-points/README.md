# WESTER Points inquiry

[WESTER Points scope](https://github.com/risu729/kogane/issues/498) ·
[Member observations](../../docs/sources/wester.md) ·
[ADR 0145](../../docs/adr/0145-wester-points-balance.md) ·
[ADR 0160](../../docs/adr/0160-collector-logins-from-recludat.md)

## Runtime profile

The `kogane-wester-collector` Worker opens a fresh desktop browser with the
`BROWSER` binding for the whole collection: one sign-in and one read-only page.
There is no Container, Durable Object, saved login or stored browser state.

The run signs in with the owner's passkey. The sign-in form asks for one by
itself as soon as it opens, and
[Recludat's vault signs that request](../../docs/adr/0160-collector-logins-from-recludat.md#amendment-2026-12-25-utc--the-field-also-says-what-a-worker-gets).
The key never leaves the vault, and the run reads no WESTER ID or password. The
`LOGIN` binding's `url` property is the sign-in form's address, and the
`IDENTITY` binding gives an identity token for the call. The form is not
submitted: a sign-in with it was
[asked for a one-time password](../../docs/sources/wester.md#15-2026-12-25-utc--first-sign-in-from-browser-run).

The run opens the address behind the `ポイント履歴` link of
[My Page](https://wester.jr-odekake.net/mypage). Its redirects end at the
sign-in form on `auth.westjr.co.jp`, and after the sign-in at the points page
`https://icoca.jr-odekake.net/pc/pointref.do`. The shared
[passkey answer](../../packages/collection/src/offered-passkey.ts) holds the
page's request until the Worker has checked the form, its two empty fields and
the absence of a challenge. Then the vault signs, once and without a second
attempt. The Worker checks the form again, records the `wester-web` sign-in
attempt and hands the signature to the page. It waits up to 30 seconds for the
points page. A verification request, a rejected sign-in or any other page ends
the run. Nothing at the provider is retried, the run never falls back to the
password, and no control on any page is pressed.

One request with the signature may leave the browser, and none once the run has
ended. Every later one is stopped
([guard](../../packages/collection/src/single-submit.ts)). The guard finds the
signature in the usual text forms, and of requests to the sign-in host that it
cannot read, one may leave for each address. It covers this tab only.

The Processor owns the schedule. CORE 0169 seeds a **disabled** daily job at
07:50 JST (`50 22 * * *` in UTC). Requests use the same `ScheduledCollection`
entrypoint and `SCHEDULE_DB` lease. Only `GET /health` is public. Each page wait
is limited to 20 seconds. Later than 240 seconds after the run began, neither
the sign-in nor the reading starts. Logs contain closed codes and a redacted
trace; the member's name never leaves the page.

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
| `login-form-unsupported`                                | The form did not open, is not the observed one or did not ask for a passkey; nothing was sent                                                                                                                                 |
| `login-unconfirmed`                                     | The page got the signature and the browser is still on the sign-in host                                                                                                                        |
| `login-not-submitted` | The page no longer waited when the signature came; nothing was sent |
| `login-none`, `login-missing`, `login-unsupported`, `login-refused`, `login-disconnected`, `login-unavailable` | The vault gave no signature ([what each means](https://github.com/risu729/recludat/blob/main/docs/design.md#logins-for-kogane)); nothing was sent |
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
   login to it: `<Worker ID>+passkey` in the field `kogane`. A Worker
   that is deleted and created again has a new ID and needs both again.
2. Follow the
   [operations preflight](../../docs/ops-api.md#requesting-a-collection-as-an-agent)
   and request one `collect` for `wester`. The first one, on 2026-12-25, was
   [asked for a one-time password](../../docs/sources/wester.md#15-2026-12-25-utc--first-sign-in-from-browser-run),
   after the password. Request one with the passkey. If it is asked for a code
   as well, stop and keep the schedule disabled.
3. Check registration, publication and the balance in READ, then enable the
   schedule. Report only counts, stages and closed codes.

## Local verification

Run `mise run //services/collector-wester-points:ci` and
`mise run //services/collector-wester-points:dry-run`. The browser tests use the
repository's locked Playwright Chromium or `CHROMIUM_PATH`, and every request is
answered locally in an offline context from synthetic pages.
`services/processor/test/wester-pipeline.test.ts` takes a run of this collector
through the ingest bootstrap, registration, parsing and publication.
