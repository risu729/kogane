# Yodobashi Gold Point

[Scope](https://github.com/risu729/kogane/issues/508) ·
[Member observations](../../docs/sources/yodobashi.md) ·
[ADR 0144](../../docs/adr/0144-yodobashi-gold-point.md)

## Runtime profile

The `kogane-yodobashi-collector` Worker opens a fresh desktop browser with the
`BROWSER` binding for the whole collection. There is no Container, Durable
Object, saved login or credential in R2. The owner supplies
`YODOBASHI_MEMBER_ID` and `YODOBASHI_PASSWORD` as Worker secrets. Without them,
or with a line break or another control character in one, a run ends as
`not-configured` before a browser starts.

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
It stops at a refused page (403 or 429), a CAPTCHA or code request, another form
or an unconfirmed sign-in. It answers none of them and never retries.

The Processor owns the schedule. CORE 0171 seeds a **disabled** daily job at
08:05 JST (`5 23 * * *` in UTC). Requests use the same `ScheduledCollection`
entrypoint and `SCHEDULE_DB` lease. Only `GET /health` is public. A navigation
has 30 seconds. No sign-in or history visit starts 120 seconds after the start
of the run.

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

1. Add the Worker to the release once
   [infra's procedure](../../docs/ci-cd.md#required-github-and-cloudflare-settings)
   has created it and given the deploy token Editor on it: `deploy: true` with
   the bundle fields in `infra/deploy-order.json`, the deploy steps, the
   Processor's `after` entry and its `SCHEDULE_YODOBASHI` binding.
2. An operator applies the
   [ingest bootstrap](../../infra/bootstrap/ingest-clients.sql), and the owner
   sets both secrets. The first deploy declares none, because the pinned CLI
   refuses a new Worker whose required secrets were never set.
3. Follow the
   [operations preflight](../../docs/ops-api.md#requesting-a-collection-as-an-agent)
   and request one collection. Whether a fresh browser can sign in unattended is
   unverified until then. On `verification-required`, `access-refused` or
   `login-unconfirmed`, read the `collector-trace` lines of the run before any
   second attempt.
4. Check the published balance and its reward holding. Then declare the secrets
   in `wrangler.jsonc` and `cloudflare.config.ts` and enable the schedule. If
   the history asked for the password again, replace the check with the reason
   `no_page` in `WITHOUT_USAGE_CHECK`, or it reads overdue after 35 days.

## Local verification

Run `mise run //services/collector-yodobashi:ci` and
`mise run //services/collector-yodobashi:dry-run`. The browser tests drive the
real module and the real Puppeteer client in the repository's Playwright
Chromium (or `CHROMIUM_PATH`). Every host name resolves to a local server with
synthetic pages, whose certificate `openssl` makes for the test.
`services/processor/test/yodobashi-pipeline.test.ts` covers registration,
parsing, publication and the reward claim.
