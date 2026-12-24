# Recruit ID point pages

[Recruit Point](https://github.com/risu729/kogane/issues/461) ·
[Ponta](https://github.com/risu729/kogane/issues/501) ·
[Recruit observations](../../docs/sources/recruit-point.md) ·
[Ponta observations](../../docs/sources/ponta.md) ·
[ADR 0142](../../docs/adr/0142-recruit-point-balances.md) ·
[ADR 0146](../../docs/adr/0146-ponta-balance.md)

One Worker, `kogane-recruit-collector`, reads two member pages of
`point.recruit.co.jp` with one Recruit ID. Each page is its own connection.

| Connection      | Page                    | Unit and key                | Daily job (JST) |
| --------------- | ----------------------- | --------------------------- | --------------- |
| `recruit-point` | `/point/balanceRef/`    | `balances`, `balances.json` | 07:50           |
| `ponta`         | `/point/pwbBalanceRef/` | `balance`, `balance.json`   | 08:05           |

They are separate connections because each page starts its own login request,
and each parser reads a run only when the whole run succeeded. One run for both
would let a failure of one page hide the other. The daily cost is two sign-ins.

## Runtime profile

Each run opens a fresh desktop browser with the `BROWSER` binding. Browser Run
handles both the normal sign-in and the page. There is no Container, Durable
Object, saved login, local session transfer or credential in R2. The owner
supplies `RECRUIT_EMAIL` and `RECRUIT_PASSWORD` as Worker secrets. A missing one
stops the run before launch.

1. The run opens the member page. The provider sends a signed-out browser to
   its login form with the request that leads back to that page.
2. The Worker checks the origin, the form's name and POST destination, where the
   provider returns afterwards, and the one enabled button before it fills each
   field and again before one submit. It records the `recruit-id` sign-in just
   before the submit. The shared `guardSingleSubmit` lets one login POST leave
   the browser: a page that reloads itself after the submit would otherwise make
   Chromium send the password again without end. A stopped repeat ends the run.
3. It waits up to four seconds for the provider to forward itself to the page.
   It clicks nothing else. A CAPTCHA, a code request, a notice to accept or any
   other page ends the run. Nothing is retried.
4. It reads the known cells and closes the browser. It opens no link. The
   history pages ask for another identity check and are never opened.

The browser runs as Browser Run starts it. The login page sends its own
description of the browser to the provider, including that it is automated, and
the Worker changes none of it. Whether the provider lets such a browser sign in
is unknown until the first production run.

The Processor owns the schedule. CORE 0164 seeds both jobs **disabled**. Manual
requests use the same `ScheduledCollection` entrypoint, which takes the
connection from the job's trigger, and a lease per connection. Only
`GET /health` is public. Each navigation has a 20-second timeout, and the run
stops waiting for the page after 150 seconds. The leases do not exclude each
other: an operator's request can sign in for one connection while the other
runs. If the provider then ends one session, that run fails and the next one
starts afresh.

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

| Code                     | Meaning                                                                                                                            |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `not-configured`         | A secret is missing. No browser was started.                                                                                       |
| `browser-unavailable`    | Browser Run did not start.                                                                                                         |
| `login-form-unsupported` | The login page is not the checked form. Nothing was submitted.                                                                     |
| `verification-required`  | The provider asks for a CAPTCHA, a code or an identity check.                                                                      |
| `login-unconfirmed`      | The submit did not lead to the member page.                                                                                        |
| `inquiry-unsupported`    | The page does not show the known cells, or its totals do not agree. The trace counts the known elements.                           |
| `unlisted-balance`       | The Recruit page shows a site or a kind of point outside the known ones: the owner started to hold something Kogane does not read. |
| `run-deadline`           | The run took too long.                                                                                                             |

Not collected: history, scheduled additions, how many points expire on a
displayed date, and the other programs both pages show.

## First production check

0. Add the Worker to the release. An infra PR creates `kogane-recruit-collector`
   and another gives the deploy token Editor on it
   ([required settings](../../docs/ci-cd.md#required-github-and-cloudflare-settings)).
   A PR here then sets `deploy: true` with the bundle fields in
   `infra/deploy-order.json`, adds the deploy steps and the Processor's `after`
   entry, and binds `SCHEDULE_RECRUIT` in the Processor.
1. Check that the operator applied the
   [ingest bootstrap](../../infra/bootstrap/ingest-clients.sql) and that the
   owner set both secrets with `wrangler secret put NAME --name
   kogane-recruit-collector`, not in the dashboard: a secret saved there stops
   the next release at this Worker. Never paste values into an issue. The first
   deployment declares no required secret, because the pinned CLI refuses a new
   Worker whose required secrets were never set. Afterwards declare both names
   in `secrets.required` in `wrangler.jsonc` and as `bindings.secret()` in
   `cloudflare.config.ts`, and regenerate the resource ledger.
2. Follow the
   [operations preflight](../../docs/ops-api.md#requesting-a-collection-as-an-agent)
   and request one `collect` for `recruit-point`, then one for `ponta`. If the
   provider asks for verification, stop and keep both jobs disabled.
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
