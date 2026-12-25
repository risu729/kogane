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

The run signs in with the owner's passkey. The login page asks for one by itself
as soon as it opens, and
[Recludat's vault signs that request](../../docs/adr/0160-collector-logins-from-recludat.md#amendment-2026-12-25-utc--the-field-also-says-what-a-worker-gets).
The key never leaves the vault, and the run reads no username or password. The
`LOGIN` binding's `url` property is the sign-in page, and the `IDENTITY` binding
gives an identity token for the call. The password form is not used: a sign-in
with it ended at a second check on
[2026-12-25](../../docs/sources/recruit-point.md).

1. The run opens the member page. The provider sends a signed-out browser to
   its login form with the request that leads back to that page. The shared
   [passkey answer](../../packages/collection/src/offered-passkey.ts) holds the
   page's request.
2. The Worker checks the origin, the form's name and POST destination, where the
   provider returns afterwards, the one enabled button and that both fields are
   empty. Then the vault signs, once and without a second attempt. The Worker
   checks the form again, records the `recruit-id` sign-in and hands the
   signature to the page. The shared `guardSingleSignature` lets one request
   with the signature leave the browser, and none once the run has ended. What
   the page sends is not known, so the guard finds the signature in the usual
   text forms. Of requests to the provider that it cannot read, one may leave
   for each address.
3. It waits up to 30 seconds for the provider to forward itself to the page.
   It clicks nothing. A CAPTCHA, a code request, a notice to accept or any
   other page ends the run. Nothing at the provider is retried, and the run
   never falls back to the password.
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
stops waiting 240 seconds after it began. The leases do not exclude each other:
an operator's request can sign in for one connection while the other runs. If
the provider then ends one session, that run fails and the next one starts
afresh.

## What gets stored

One validated JSON projection per run, with role `sanitized_provider_capture`
and a redaction record, under `runs/<connection>/` in `DATA`. It holds the
labels, amounts and dates that the parser reads and nothing else. The page
returns only recognized cells to the Worker, so no member name, linked program
or unknown label is stored.

Logs contain counts, codes and a redacted trace. It names the fields the login
page reads from the passkey answer (`passkey-read-…`) and what its scripts
report as an error afterwards (`passkey-error-…`): names from a fixed list,
never a value. A failed step adds the page's address without its query and its
title, both redacted
([ADR 0135](../../docs/adr/0135-collector-trace-logs.md)).

A failed run stores one of these codes and no artifact, and the job shows as
failing:

| Code | Meaning |
| --- | --- |
| `login-none`, `login-missing`, `login-unsupported`, `login-refused`, `login-disconnected`, `login-unavailable` | The vault gave no signature ([what each means](https://github.com/risu729/recludat/blob/main/docs/design.md#logins-for-kogane)). Nothing was submitted. |
| `browser-unavailable` | Browser Run did not start. |
| `login-form-unsupported` | The login page is not the checked form, or it did not ask for a passkey. Nothing was submitted. |
| `login-not-submitted` | The login page did not open, or it no longer waited when the signature came. Nothing was submitted. |
| `verification-required` | The provider asks for a CAPTCHA, a code or an identity check. |
| `login-unconfirmed` | The page got the signature, and the member page did not follow. Without a `login-posts` count in the trace no request with it was seen. |
| `inquiry-unsupported` | The page does not show the known cells, or its totals do not agree. The trace counts the known elements. |
| `unlisted-balance` | The Recruit page shows a site or a kind of point outside the known ones: the owner started to hold something Kogane does not read. |
| `run-deadline` | The run took too long. This alone does not say whether the signature was submitted. Without a `login-posts` count in the trace it was not. |

Not collected: history, scheduled additions, how many points expire on a
displayed date, and the other programs both pages show.

## First production check

1. Check that the release applied the
   [ingest bootstrap](../../infra/bootstrap/ingest-clients.sql).
   [Recludat's entrypoint](https://github.com/risu729/recludat/blob/main/docs/design.md#logins-for-kogane)
   has to list the ID of this Worker, and the vault item has to release the
   login to it: `<Worker ID>+passkey` in the field `kogane`. A Worker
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
