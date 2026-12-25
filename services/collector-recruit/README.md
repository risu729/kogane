# Recruit ID point pages

[Recruit Point](https://github.com/risu729/kogane/issues/461) ·
[Ponta](https://github.com/risu729/kogane/issues/501) ·
[Recruit observations](../../docs/sources/recruit-point.md) ·
[Ponta observations](../../docs/sources/ponta.md) ·
[ADR 0142](../../docs/adr/0142-recruit-point-balances.md) ·
[ADR 0146](../../docs/adr/0146-ponta-balance.md) ·
[ADR 0160](../../docs/adr/0160-collector-logins-from-recludat.md)

One Worker, `kogane-recruit-collector`, reads two member pages of
`point.recruit.co.jp` with one Recruit ID. Each page is its own connection.

| Connection | Page | Unit and key | Daily job (JST) |
| --- | --- | --- | --- |
| `recruit-point` | `/point/balanceRef/` | `balances`, `balances.json` | 07:50 |
| `ponta` | `/point/pwbBalanceRef/` | `balance`, `balance.json` | 08:05 |

They are separate connections because each page starts its own login request,
and each parser reads a run only when the whole run succeeded. One run for both
would let a failure of one page hide the other. The daily cost is two sign-ins.

## Runtime profile

Each run opens a fresh desktop browser with the `BROWSER` binding. Browser Run
handles both the normal sign-in and the page. There is no Container, Durable
Object, saved login, local session transfer or credential in R2.

The run first reads the Recruit ID and password from Recludat's vault with the
[shared reader](../../packages/collection/src/recludat-login.ts). The `LOGIN`
binding's `url` property is the sign-in page, and the `IDENTITY` binding gives a
new identity token for each read. A temporary failure of the vault is asked
again once, after 60 seconds. Without exactly one login, or with an ID that is
not an email address or a control character in the password, the run stops
before a browser starts, and nothing is sent to the provider.

1. The run opens the member page. The provider sends a signed-out browser to
   its login form with the request that leads back to that page.
2. The Worker checks the origin, the form's name and POST destination, where the
   provider returns afterwards, and the one enabled button before it fills each
   field and again before one submit. It records the `recruit-id` sign-in just
   before the submit. The shared `guardSingleSubmit` lets one login POST leave
   the browser: a page that reloads itself after the submit would otherwise make
   Chromium send the password again without end. It also
   stops one the page sends by itself before the submit, or one that would leave
   after the run has ended.
3. It waits up to four seconds for the provider to forward itself to the page.
   It clicks nothing else. A CAPTCHA, a code request, a notice to accept or any
   other page ends the run. Nothing at the provider is retried.
4. It reads the known cells and closes the browser. It opens no link. The
   history pages ask for another identity check and are never opened.

The browser runs as Browser Run starts it. The login page sends its own
description of the browser to the provider, including that it is automated, and
the Worker changes none of it. Whether the provider lets such a browser sign in
is unknown until the first production run.

The Processor owns the schedule. CORE 0170 seeds both jobs **disabled**. Manual
requests use the same `ScheduledCollection` entrypoint, which takes the
connection from the job's trigger, and a lease per connection. Only
`GET /health` is public. Each navigation has a 20-second timeout, and the run
stops waiting for the page 150 seconds after the login was read. The leases do
not exclude each other: an operator's request can sign in for one connection
while the other runs. If the provider then ends one session, that run fails and
the next one starts afresh.

## What gets stored

One validated JSON projection per run, with role `sanitized_provider_capture`
and a redaction record, under `runs/<connection>/` in `DATA`. It holds the
labels, amounts and dates that the parser reads and nothing else. The page
returns only recognized cells to the Worker, so no member name, linked program
or unknown label is stored.

Logs contain counts, codes and a redacted trace. A failed step adds the page's
address without its query and its title, both redacted
([ADR 0135](../../docs/adr/0135-collector-trace-logs.md)).

A failed run stores one of these codes and no artifact, and the job shows as
failing:

| Code | Meaning |
| --- | --- |
| `login-none`, `login-several`, `login-missing`, `login-unsupported`, `login-refused`, `login-disconnected`, `login-unavailable` | The vault gave no usable login ([what each means](../collector-yodobashi/README.md#runtime-profile)). No browser was started. |
| `browser-unavailable` | Browser Run did not start. |
| `login-form-unsupported` | The login page is not the checked form. Nothing was submitted. |
| `login-not-submitted` | The login page did not open or could not be filled. Nothing was submitted. |
| `verification-required` | The provider asks for a CAPTCHA, a code or an identity check. |
| `login-unconfirmed` | The submit did not lead to the member page. |
| `inquiry-unsupported` | The page does not show the known cells, or its totals do not agree. The trace counts the known elements. |
| `unlisted-balance` | The Recruit page shows a site or a kind of point outside the known ones: the owner started to hold something Kogane does not read. |
| `run-deadline` | The run took too long. This alone does not say whether the login was submitted; a `login-posts` count in the trace does. |

Not collected: history, scheduled additions, how many points expire on a
displayed date, and the other programs both pages show.

## First production check

1. Check that the release applied the
   [ingest bootstrap](../../infra/bootstrap/ingest-clients.sql).
   [Recludat's entrypoint](https://github.com/risu729/recludat/blob/main/docs/design.md#logins-for-kogane)
   has to list the ID of this Worker, and the vault item has to release the
   login to it: `<Worker ID>+username+password` in the field `kogane`. A Worker
   that is deleted and created again has a new ID and needs both again.
2. Follow the
   [operations preflight](../../docs/ops-api.md#requesting-a-collection-as-an-agent)
   and request one `collect` for `recruit-point`, then one for `ponta`. The
   first one, on 2026-12-25, was
   [asked for a two-step code](../../docs/sources/recruit-point.md#2026-12-25-utc--first-sign-in-from-browser-run),
   which this collector does not answer. Request no other and keep both jobs
   disabled until it does.
3. Check each run's registration, its published parser and its balances in
   READ. Report only counts, stages and closed codes. Then enable the job of
   each connection that passed.

## Local verification

Run `mise run //services/collector-recruit:ci` and
`mise run //services/collector-recruit:dry-run`. The browser tests use the
repository's locked Playwright Chromium or `CHROMIUM_PATH`. Every request is
answered locally in an offline context with synthetic pages.
`services/processor/test/recruit-collector-pipeline.test.ts` takes both
connections' terminals through registration, parsing and READ.
