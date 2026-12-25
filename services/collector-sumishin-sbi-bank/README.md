# Sumishin SBI Net Bank (ドコモSMTBネット銀行)

[Issue 456](https://github.com/risu729/kogane/issues/456) ·
[Route and pages](../../docs/sources/sumishin-sbi-bank.md#route-check-2026-12-25-utc)
· [ADR 0161](../../docs/adr/0161-sumishin-sbi-bank-deposit.md)

## Runtime profile

The `kogane-sumishin-sbi-bank-collector` Worker opens a fresh desktop browser
with the `BROWSER` binding for the whole collection: one passkey sign-in and
three pages. There is no Container, Durable Object, saved login or stored
browser state.

**The way to sign in is not decided.** A passkey session at this bank can also
make transactions without a further check
([what each sign-in may do](../../docs/sources/sumishin-sbi-bank.md#what-each-sign-in-may-do)),
which is more than a reader needs. The owner decides. Until then the Worker
stays out of the release and nothing supplies a passkey signature: a run ends as
`not-configured` before a browser starts. The rest of this page describes the
passkey sign-in as it is written. `sign` in `src/worker.ts` is the place that
would connect it.

The run opens the login page and presses `パスキーでログイン` ("sign in with a
passkey"). `src/passkey.ts` puts a script into the page that takes the place of
the browser's own passkey dialog. It hands the page's request to the Worker and
gives the signature back to that request. The Worker answers only the first
request of the tab's main frame, and takes the origin from the browser. An offer
the page makes beside its form (`mediation: "conditional"`) stays unanswered.
The `netbk-web` sign-in attempt is recorded with the signature in hand, before
the page can send it. The user name and password form is never used.

One request of the tab that carries the signature may leave the browser. A
second one is stopped, also when a redirect (307 or 308) asks for it; the run
then ends as `login-unconfirmed`. The address the bank takes it at is not
recorded, so the Worker looks for the signature in every request, as base64 or
base64url. It does not see the requests of another site's frame or of a popup.
Record the address at the first production check and then limit the requests to
it.

A CAPTCHA, a one-time code or any page other than the home page ends the run, a
notice of the bank included. Nothing is retried, and no notice is accepted.

After the sign-in the run opens the balance, statement and point pages. It keeps
the JSON the pages themselves receive and calls no API on its own. On the
statement page it presses `前の月` ("previous month") and `次の月` ("next
month"), one month after another. It opens no transfer, order or settings page.

The Processor owns the schedule. CORE 0186 seeds a **disabled** daily job at
07:40 JST (`40 22 * * *` in UTC). Requests use the same `ScheduledCollection`
entrypoint and `SCHEDULE_DB` lease. Only `GET /health` is public. Each page has
30 seconds and the sign-in, signature included, 60. After 240 seconds no
signature is given and no further page is opened. Logs contain closed codes and
a redacted trace without query strings.

## What gets stored

UTF-8 JSON documents with role `sanitized_provider_capture`. Each has the
answer's `params` without the customer number. An answer that also has that
number under another name is not stored:

- `balance.json` in unit `balance`, read by `sumishin-sbi-bank-balance`.
- `activity/JPY/YYYY-MM.json` in unit `activity:JPY:YYYY-MM`, one per month of
  the main account's yen deposit, read by `sumishin-sbi-bank-activity`. A
  scheduled run stores the current month and the two before it, a requested run
  all 13 months the page offers.
- `points.json` in unit `points`. No parser reads it yet: the fields of its
  expiry and history lists have to be recorded first.

The balance and each month are stored only if the parser's own reader accepts
them. The terminal is written last, under `runs/sumishin-sbi-bank/`, by producer
`collector-sumishin-sbi-bank`.

Each run answers two
[usage checks](../../docs/collection.md#usage-checks-adr-0152) from the balance
page: `term-deposit` for the time and structured deposits, and `other-balance`
for every other product no parser reads.

## What a failed run says

Each failed unit and its report carry a `safeErrorCode`, and the run carries the
first of them. A run is `partial` when only some units failed:

| Code | Meaning |
| --- | --- |
| `not-configured` | Nothing supplies the passkey |
| `login-form-unsupported` | The login page or its passkey link did not open; no signature was asked for |
| `passkey-unavailable` | The passkey was not signed with; nothing was sent |
| `verification-required` | The bank asked for a one-time code or showed a CAPTCHA |
| `login-unconfirmed` | The home page did not open; a signature may have been sent |
| `balance-unavailable`, `activity-unavailable`, `points-unavailable` | The page did not open or its answer did not come |
| `balance-unsupported`, `activity-unsupported`, `points-unsupported` | The answer is not in the observed form |
| `browser-unavailable`, `run-deadline` | No Browser Run session, or out of time |
| `run-failed` | An unexpected error in the Worker |

## First production check

1. Only after the owner has decided on
   [the sign-in](../../docs/sources/sumishin-sbi-bank.md#what-each-sign-in-may-do):
   connect it, put the Worker into the release (`infra/deploy-order.json`) and
   bind it in the Processor.
2. Follow the
   [operations preflight](../../docs/ops-api.md#requesting-a-collection-as-an-agent)
   and request one `collect` for `sumishin-sbi-bank`. Whether the bank accepts
   the passkey from Browser Run is unknown until then. So is whether the page
   shows its passkey link in a browser without a passkey device; without the
   link the run ends as `login-form-unsupported`. If the bank asks for more
   verification, stop and keep the schedule disabled.
3. Check registration, publication, the balance and the 13 months in READ. Then
   enable the schedule. Report only counts, stages and closed codes.

## Local verification

Run `mise run //services/collector-sumishin-sbi-bank:ci` and
`mise run //services/collector-sumishin-sbi-bank:dry-run`. The browser tests use
the repository's locked Playwright Chromium or `CHROMIUM_PATH`, and every
request is answered locally in an offline context from synthetic pages.
`services/processor/test/sumishin-sbi-bank-pipeline.test.ts` takes a run of this
collector through the ingest bootstrap, registration, parsing and publication.
