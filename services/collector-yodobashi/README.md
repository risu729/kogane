# Yodobashi Gold Point

[Scope](https://github.com/risu729/kogane/issues/508) ·
[Member observations](../../docs/sources/yodobashi.md) ·
[ADR 0144](../../docs/adr/0144-yodobashi-gold-point.md) ·
[ADR 0160](../../docs/adr/0160-collector-logins-from-recludat.md)

## Runtime profile

The `kogane-yodobashi-collector` Worker opens a fresh desktop browser with the
`BROWSER` binding for the whole collection. There is no Container, Durable
Object, saved login or credential in R2.

The run first reads the member login from Recludat's vault through the `LOGIN`
binding, whose `url` property is the provider's sign-in page. The `IDENTITY`
binding gives a new identity token for each read. The
[shared reader](../../packages/collection/src/recludat-login.ts) asks again
once, after 60 seconds, and only when the vault is temporarily unavailable.
Without a login the run ends as failed before a browser starts and nothing is
sent to the provider:

| Code | Meaning |
| --- | --- |
| `login-none` | No active vault item matches the sign-in page and carries this Worker's ID in its `kogane` field |
| `login-several` | More than one item does. This collector is written for one account, so it does not take the first of several |
| `login-missing` | The item has no username or password, or does not release both to this Worker |
| `login-unsupported` | The vault can't evaluate the item, the `kogane` field of a matching item is hidden, occurs twice or [has another form](https://github.com/risu729/recludat/blob/main/docs/design.md#logins-for-kogane), a value has a line break or another control character, or the answer has an unknown form |
| `login-refused` | The vault does not accept this Worker or its binding |
| `login-disconnected` | Recludat has no usable connection to Bitwarden |
| `login-unavailable` | Both attempts failed: no identity token, no answer within 60 seconds, a failed call or a temporary failure that the vault reported |

The browser names itself `Chrome` instead of `HeadlessChrome` in its user agent,
because the provider does not answer the second name. The owner decided this
([ADR 0144](../../docs/adr/0144-yodobashi-gold-point.md#amendment-2026-12-25-utc--the-browsers-name)).
With a name set this way the browser also stops sending its `sec-ch-ua` client
hints and `navigator.userAgentData` is empty. `navigator.webdriver` stays
`true`.

1. Open the account page. The provider redirects a signed-out visitor to its
   sign-in page and is expected to return there afterwards.
2. Check the address, the form, its POST address, the exact values of the two
   inputs, the selected member choice and the button before each input is filled
   and again before the click. Record the `yodobashi-com` attempt, then click
   once.
3. Open the account page unless the sign-in already ended there, and read the
   one dated total.
4. Open the point history and note only whether it still says that there is no
   history.

An earlier sign-in reached the provider's retry limit, so a run submits the form
**at most once**, also when the history asks for the password again. A page that
reloads itself would make the browser post the form again, so
[the shared guard](../../packages/collection/src/single-submit.ts) stops every
later POST to that address before it leaves; the trace counts them as
`login-repeats-blocked`. Only a 307 or 308 answer that names another address is
followed there once with the same form.
The guard also stops a form that the page submits by itself before the run
clicks, counts it under the same name, and the run ends as
`login-form-unsupported`.
It stops at a refused page (403 or 429), a CAPTCHA or code request, another form
or an unconfirmed sign-in. It answers none of them and never retries.
`login-not-sent` means that a step before the click failed, such as an account
page that did not answer, so nothing was submitted. `login-unconfirmed` means
that the provider may have received the login.

The Processor owns the schedule. CORE 0172 seeds a **disabled** daily job at
08:05 JST (`5 23 * * *` in UTC). Requests use the same `ScheduledCollection`
entrypoint and `SCHEDULE_DB` lease. Only `GET /health` is public. A navigation
has 30 seconds. No sign-in or history visit starts 120 seconds after the login
was read.

## What gets stored

One UTF-8 JSON projection, `balance.json` in unit `balance`, with role
`sanitized_provider_capture` and a redaction record. It holds the five strings
of
[the account inquiry](../../docs/sources/yodobashi.md#account-inquiry-projection).
HTML, form values and member identity are never stored. The terminal is written
last under `runs/yodobashi/` in `DATA`, by producer `collector-yodobashi`.

A second total, another unit, extra text in the table of the total, another
amount next to `ポイント` or `pt` in the widget, a zero
balance or a missing date fails
the run as `balance-unsupported`. A new kind of point in the widget therefore
shows up as a failed collection. One written
differently or shown elsewhere on the page is not noticed.

## Activity that is not collected

No populated history row has been observed, so there is no reader for one
([ADR 0144](../../docs/adr/0144-yodobashi-gold-point.md)). Each successful run
answers the [usage check](../../docs/collection.md#usage-checks-adr-0152)
`point-history` from the history page and writes the state it saw as `history`
in the `yodobashi-scheduled-collection` log line. The answer does not change the
outcome of the balance.

| State | Answer | Meaning |
| --- | --- | --- |
| `empty` | `unused` | The page says that there is no history in its three-month window, so an earlier `in_use` ends when its rows leave that window |
| `activity` | `in_use` | The page shows a row with a date: points were added or used |
| `sign-in-required` | `unreadable` | The page asked for the password again |
| `unknown` | `unreadable` | Neither or both of the first two within three seconds, another page or an error |
| `not-attempted` | `unreadable` | The run failed first or reached its deadline |

## First production check

The collector is on hold since 2026-12-25
([ADR 0144](../../docs/adr/0144-yodobashi-gold-point.md#amendment-2026-12-25-utc--the-browsers-name)).
Request nothing before the owner reopens it.

1. [Recludat's entrypoint](https://github.com/risu729/recludat/blob/main/docs/design.md#logins-for-kogane)
   has to list the ID of this Worker, and the vault item has to release the
   login to it: `<Worker ID>+username+password` in the field `kogane`. A Worker
   that is deleted and created again has a new ID and needs both again. Kogane's
   release applies the
   [ingest bootstrap](../../infra/bootstrap/ingest-clients.sql).
2. Follow the
   [operations preflight](../../docs/ops-api.md#requesting-a-collection-as-an-agent)
   and request one collection, but only after a new decision of the owner. Three
   on 2026-12-25 read the login, and
   [the provider did not answer the browser](../../docs/sources/yodobashi.md#browser-run-visits-2026-12-25-utc):
   two got no page, and the third, with the changed browser name, sent the form
   once and got no response. A `login-` code
   from the table above is about the vault; the provider was not contacted. On
   `verification-required`, `access-refused` or `login-unconfirmed`, read the
   `collector-trace` lines of the run before any second attempt.
3. Check the published balance and its reward holding. Then enable the
   schedule. If the history
   asked for the password again, replace the check with the reason
   `no_page` in `WITHOUT_USAGE_CHECK`, or it reads overdue after 35 days.

## Local verification

Run `mise run //services/collector-yodobashi:ci` and
`mise run //services/collector-yodobashi:dry-run`. The browser tests drive the
real module and the real Puppeteer client in the repository's Playwright
Chromium (or `CHROMIUM_PATH`). Every host name resolves to a local server with
synthetic pages, whose certificate `openssl` makes for the test.
`services/processor/test/yodobashi-pipeline.test.ts` covers registration,
parsing, publication and the reward claim.
