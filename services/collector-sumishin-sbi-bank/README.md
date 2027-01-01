# Sumishin SBI Net Bank (ドコモSMTBネット銀行)

[Issue 456](https://github.com/risu729/kogane/issues/456) ·
[Route and pages](../../docs/sources/sumishin-sbi-bank.md#route-check-2026-12-25-utc)
· [ADR 0161](../../docs/adr/0161-sumishin-sbi-bank-deposit.md)

## Runtime profile

The `kogane-sumishin-sbi-bank-collector` Worker opens a fresh desktop browser
with the `BROWSER` binding for the whole collection: one passkey sign-in and
three pages. There is no Container, Durable Object or saved login. The cookies
by which [the bank knows the browser](#the-browser-the-bank-knows) are the only
state kept.

The passkey stays in Recludat's vault, and the Worker holds no login. When the
bank's page asks for the passkey, the Worker passes the request on with its
`LOGIN` binding and a token of its own, and gets one signature back
([ADR 0160](../../docs/adr/0160-collector-logins-from-recludat.md)). The vault
finds the passkey by the sign-in page's address in `wrangler.jsonc`. The Worker
asks for nothing else.

**The sign-in can do more than read.** At this bank a passkey session also makes
transactions without a further check. The owner chose it knowing that
([what each sign-in may do](../../docs/sources/sumishin-sbi-bank.md#what-each-sign-in-may-do)).
So the Worker limits itself. From the moment it has the passkey's signature,
`src/reads.ts` decides about every request before it leaves the browser:

- To the bank's data host go the five requests by which the three pages load
  their data, each with its one method, and the browser's question before them
  (`OPTIONS`). Transfers, settings, memos and downloads are other addresses
  there and are stopped, as is every other host of the bank.
- Of the pages only the balance, statement and point pages open, and before them
  the home page.
- The bank's older gateway (`/wpl/` on `www.netbk.co.jp`) gets nothing. The
  pages report their opening and their errors there, and a report that fails is
  reported again, so they get an empty answer (204) made in the browser.
- Files of the bank's site, the script it checks visitors with and requests to
  other sites pass.
- Until the home page is seen or the sign-in has failed, the rest of the sign-in
  passes too: eight addresses on the bank's three sign-in hosts, each with its
  one method. They are the ones
  [every recorded sign-in used](../../docs/sources/sumishin-sbi-bank.md#further-check-after-the-passkey),
  the owner's check by phone included.

This holds for popups, frames and workers too. A request that did not leave is
in the trace with its method, address and status 0; a line with 204 for a
`/wpl/` address is the answer made in the browser. If a page changes and needs
another address, its read fails and those lines show which one; the trace can
mask digits in it. Add an address only after checking that it reads.

Two things are not covered:

- A WebSocket is not seen.
- Neither is a page that Chromium loads ahead because the bank's page asks for
  it (speculation rules). In a test only GET requests left that way.

The run opens the login page and waits for the answer of `doAutoFilLogin`, which
the page calls by itself when it is ready. It then presses `パスキーでログイン`
("sign in with a passkey") and waits for the answer of `doPasskeyLogin`. A press
before the page is ready is lost. The
[shared bridge](../../packages/collection/src/passkey-bridge.ts) puts a script
into the page that takes the place of the browser's own passkey dialog. It hands
the page's request to the Worker and gives the signature back to that request.
The Worker answers only the first request of the tab's main frame, and takes the
origin from the browser. An offer the page makes beside its form
(`mediation: "conditional"`) stays unanswered. The `netbk-web` sign-in attempt
is recorded with the signature in hand, before the page can send it. The user
name and password form is never used.

One request that carries the signature may leave the browser. A second one is
stopped, also when a redirect (307 or 308) asks for it; the run then ends as
`login-unconfirmed`. It may only go to `POST wg/v1/auth/login/fido2/start` on
the bank's API host, where the bank took it on 2026-12-25. The Worker looks for
the signature in every request, in the forms that
[`signatureFinder`](../../packages/collection/src/single-submit.ts) knows, and
stops it at any other address.

A CAPTCHA, a one-time code or any page other than the home page ends the run, a
notice of the bank included. Nothing is retried, and no notice is accepted. One
case differs: [the owner's check](#the-owners-check) of a requested run.

After the sign-in the run opens the balance, statement and point pages. It keeps
the JSON the pages themselves receive and calls no API on its own. On the
statement page it presses `前の月` ("previous month") and `次の月` ("next
month"), one month after another. It opens no transfer, order or settings page.
The page can still open with the month before when a month has just begun. Then
only the current month fails, and the run is `partial`.

The Processor owns the schedule: a daily job at 07:40 JST (`40 22 * * *` in
UTC). CORE 0186 seeds it disabled; it has been on since 2026-12-26 UTC. Requests
use the same `ScheduledCollection` entrypoint and `SCHEDULE_DB` lease. Only
`GET /health` is public. Each page has 30 seconds and the sign-in, signature
included, 90. After 240 seconds no signature is given and no further page is
opened. Logs contain closed codes and a redacted trace without query strings.

### The browser the bank knows

The bank asks a browser it does not know for a phone call. So a run that reached
the home page keeps the browser's cookies for the next one, encrypted in
`collector_browser_cookies` in CORE
([ADR 0164](../../docs/adr/0164-encrypted-browser-cookies.md)). Only cookies of
`netbk.co.jp` that last more than 25 hours are kept. What a page keeps in
`localStorage` is not, and the bank did not need it. The key is the Worker's
only secret, `COOKIE_KEY`
([how it was made](../../docs/ci-cd.md#worker-secrets)).

A scheduled run without usable cookies ends before the browser opens. When the
bank asks although it got the cookies, the run ends as `verification-required`
and the cookies stay stored.

### The owner's check

A **requested** run that meets the call dialog or the code dialog waits up to
six minutes with the browser open. Request one only when the owner is ready. The
owner opens that browser in the Cloudflare dashboard (Browser Run, Live
Sessions), presses the bank's button, takes the call and enters the code there.
The Worker looks only at which page is open. No link to the browser is made,
logged or sent. The limit above holds meanwhile if there is a signature. Only
the check by phone is recorded, so a check by SMS could need an address that is
stopped; the trace then names it. A check with a password field ends the run at
once, as every check does in a scheduled run. The wait does not count toward the
run's 240 seconds.

The log's `cookiesLoaded` is `loaded`, `missing` or `unreadable`, and
`cookiesSaved` says whether the run replaced them.

## What gets stored

UTF-8 JSON documents with role `sanitized_provider_capture`. Each has the
answer's `params` without the customer number. An answer that also has that
number under another name is not stored:

- `balance.json` in unit `balance`, read by `sumishin-sbi-bank-balance`.
- `activity/JPY/YYYY-MM.json` in unit `activity:JPY:YYYY-MM`, one per month of
  the main account's yen deposit, read by `sumishin-sbi-bank-activity`. A
  scheduled run stores the current month and the two before it, a requested run
  all 13 months the page offers.
- `points.json` in unit `points`. No parser reads it: the fields of its expiry
  and history lists have to be recorded first.

The balance and each month are stored only if the parser's own reader accepts
them. The terminal is written last, under `runs/sumishin-sbi-bank/`, by producer
`collector-sumishin-sbi-bank`.

Each run answers six
[usage checks](../../docs/collection.md#usage-checks-adr-0152):

- From the balance page: `term-deposit` for the time and structured deposits,
  and `other-balance` for every other product no parser reads.
- From the points page: `point-balance` (any of its three totals is not zero),
  `point-expiry` and `point-history` (the list has an entry).
- From the yen statement: `debit-card`, when a row of the months read begins
  with `デビット`. A scheduled run looks at three months, a requested one at 13,
  so an older purchase is noticed only by request. The wording is known from
  [the bank's help](../../docs/sources/sumishin-sbi-bank.md#pages-and-their-data)
  only. A purchase paid from a US dollar deposit is not among these rows; that
  deposit makes `other-balance` answer. The debit card page itself stays closed:
  its data comes from the older gateway, which gets no request.

## What a failed run says

Each failed unit and its report carry a `safeErrorCode`, and the run carries the
first of them. A run is `partial` when only some units failed:

| Code | Meaning |
| --- | --- |
| `login-form-unsupported` | The login page did not open or did not become ready, or the bank did not answer the press of its passkey link; no signature was asked for |
| `login-none`, `login-missing`, `login-unsupported`, `login-refused`, `login-disconnected`, `login-unavailable` | The vault gave no signature; nothing was sent. [Recludat's table](https://github.com/risu729/recludat/blob/main/docs/design.md#logins-for-kogane) says what each status means. It is not asked again in the run |
| `passkey-unavailable` | The passkey was not signed with for another reason; nothing was sent |
| `cookies-missing`, `cookies-unreadable` | A scheduled run found no stored cookies that are still valid, or could not open them; it did not sign in. Request a run with the owner ready for the check |
| `verification-required` | The bank asked for a further check, such as a one-time code or a phone call, or showed a CAPTCHA |
| `login-unconfirmed` | The home page did not open; a signature may have been sent |
| `balance-unavailable`, `activity-unavailable`, `points-unavailable` | The page did not open or its answer did not come |
| `balance-unsupported`, `activity-unsupported`, `points-unsupported` | The answer is not in the observed form |
| `browser-unavailable`, `run-deadline` | No Browser Run session, or out of time |
| `run-failed` | An unexpected error in the Worker |

## Starting without cookies

Done on 2026-12-26 UTC. The same steps apply when the cookies are lost or the
bank asks again.

1. Recludat must list this Worker's ID, and the saved login must release its
   passkey to it: `<Worker ID>+passkey` in the item's `kogane` field.
2. Follow the
   [operations preflight](../../docs/ops-api.md#requesting-a-collection-as-an-agent)
   and request one `collect` for `sumishin-sbi-bank`, with the owner ready for
   [the check](#the-owners-check). A run that does not reach the home page after
   the link was pressed records what the page shows, as a count named `check-`
   and the kind (`furtherCheck` in `src/page.ts`; `unseen` when the page did not
   answer).
3. Check registration, publication, the balance and the 13 months in READ, and
   that the log has `cookiesSaved` `true`. Then the schedule can be on. Report
   only counts, stages and closed codes.

## Local verification

Run `mise run //services/collector-sumishin-sbi-bank:ci` and
`mise run //services/collector-sumishin-sbi-bank:dry-run`. The browser tests use
the repository's locked Playwright Chromium or `CHROMIUM_PATH`, and every
request is answered locally in an offline context from synthetic pages.
`services/processor/test/sumishin-sbi-bank-pipeline.test.ts` takes a run of this
collector through the ingest bootstrap, registration, parsing and publication.
