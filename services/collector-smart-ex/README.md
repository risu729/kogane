# Smart EX

[Scope](https://github.com/risu729/kogane/issues/460) ·
Observed pages:
[points](../../docs/sources/smart-ex.md#ex-point-pages-2026-12-24-utc),
[usage history](../../docs/sources/smart-ex.md#usage-history-2026-12-24-utc) ·
[ADR 0153](../../docs/adr/0153-smart-ex-points.md),
[ADR 0155](../../docs/adr/0155-smart-ex-usage-history.md)

## Runtime profile

The `kogane-smart-ex-collector` Worker opens a fresh desktop browser with the
`BROWSER` binding for the whole collection. There is no Container, Durable
Object, saved login or stored browser state. The owner supplies `SMART_EX_ID`
(the 10-digit member ID) and `SMART_EX_PASSWORD` as Worker secrets; without them
a run stops before the browser starts.

A run opens the
[sign-in page](https://shinkansen2.jr-central.co.jp/RSV_P/smart_index.htm),
checks the form, its two fields, its one `ログイン` button and the absence of a
challenge before each step, records the `smart-ex-web` sign-in attempt and
presses the button once. It then opens the usage history from the menu, selects
the whole range the page offers and presses `再検索` once. Back in the menu, it
presses `EX旅先予約`, which signs in to the travel site in a new tab. The point
pages of that site are opened by address. This order is fixed, because opening
the travel site ends the session of the reservation site. Each control is
pressed only if its action code is the observed one. Receipt, booking, change,
refund, point use and LINE controls are never pressed.

A verification request, a rejected sign-in or any other page ends the run, and
nothing is retried. If the answer to the sign-in reloads itself, the browser
would post the password again on its own, so
[`guardSingleSubmit`](../../packages/collection/src/single-submit.ts) stops
every repeat. The trace counts the posts, the repeats and the dialogs.
A dialog is dismissed, except the one that asks before a page is left. When the
answer to the sign-in is not the menu, the trace keeps its address. It also
keeps the refusal line, redacted, if the form is shown again, and only the
matching word on any other page.

The Processor owns the schedule. CORE 0174 seeds a **disabled** daily job at
08:00 JST (`0 23 * * *` in UTC), outside the nightly closure of the site's usage
history. Requests use the same `ScheduledCollection` entrypoint and
`SCHEDULE_DB` lease. Only `GET /health` is public. Each page wait is limited to
20 seconds, 45 for the answer to the sign-in, and no sign-in or inquiry starts
after 240 seconds. Logs contain counts, closed codes and a redacted trace.

## What gets stored

One UTF-8 JSON projection per unit, with role `sanitized_provider_capture`,
under `runs/smart-ex/` by producer `collector-smart-ex`:

| Unit                     | File                          | Content                                                     |
| ------------------------ | ----------------------------- | ----------------------------------------------------------- |
| `usage-history`          | `usage-history.json`          | Every purchase, cancellation and refund fee of the last 15 months |
| `points-balance`         | `points-balance.json`         | The total and its two parts with the amounts by through-day |
| `points-history:YYYY-MM` | `points-history/YYYY-MM.json` | The rows of one month, or its empty message                 |

A scheduled run reads the current month in Japan and the two before it, because
points can take time to appear. A requested run reads all 12 months the page
offers. Only the labelled cells leave the page: no name, no member number and no
other part of it. What a cell says is stored as displayed, so a kind of row the
parser refuses, such as used points, is not lost. Only the first page of a month
is read. No second one was ever seen, and a month that has one is stored with
`partial` coverage and refused by the parser.

Every run also answers the usage check `unread-points-history`
([ADR 0152](../../docs/adr/0152-usage-checks.md)): whether a month holds a row
other than an earned or expired one, or a second page.

The usage history is read whole in every run. The card statement holds the same
money, so its rows never count as spending of their own.

Not collected: receipts, open bookings, and the coupons and bookings of the
travel site.

## What a failed run says

| Code                                                    | Meaning                                                                             |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `verification-required`                                 | The provider asked for a code or showed a CAPTCHA                                   |
| `login-form-unsupported`                                | The form is not the observed one; nothing was sent |
| `login-unconfirmed`                                     | The button was pressed, and the observed menu did not follow                        |
| `travel-site-unavailable`                               | The menu did not open the travel site, or the usage history had no way back to the menu|
| `session-ended`                                         | The travel site answered a point page with another address |
| `navigation-failed`                                     | A point page, the usage history or its search did not load                         |
| `inquiry-unsupported`                                   | One page is not the observed one. Only its unit fails, and the others are stored    |
| `not-attempted`                                         | An earlier failure ended the run before this unit                                   |
| `not-configured`, `browser-unavailable`, `run-deadline` | A missing or malformed secret, no Browser Run session, or out of time               |

## First production check

1. The Worker enters the release only after it exists and the deploy token has
   Editor on it
   ([required settings](../../docs/ci-cd.md#required-github-and-cloudflare-settings)).
   Check that the operator applied the
   [ingest bootstrap](../../infra/bootstrap/ingest-clients.sql) and that the
   owner set both secrets with `wrangler secret put`. The first deployment
   declares no required secret, because the pinned CLI refuses a new Worker
   whose required secrets were never set. Afterwards declare both names in
   `secrets.required` in `wrangler.jsonc` and as `bindings.secret()` in
   `cloudflare.config.ts`.
2. Follow the
   [operations preflight](../../docs/ops-api.md#requesting-a-collection-as-an-agent)
   and request one `collect` for `smart-ex`. Whether the site accepts a sign-in
   from a new browser without a one-time code is unknown until then. If it asks
   for one, stop and keep the schedule disabled.
3. Check registration, publication and the balance in READ, then enable the
   schedule. Report only counts, stages and closed codes.

## Local verification

Run `mise run //services/collector-smart-ex:ci` and
`mise run //services/collector-smart-ex:dry-run`. The browser tests use the
repository's locked Playwright Chromium or `CHROMIUM_PATH`, and every request is
answered locally from synthetic pages.
`services/processor/test/smart-ex-pipeline.test.ts` takes a run of this
collector through the ingest bootstrap, registration, parsing and publication.
