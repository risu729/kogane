# Recruit Point

## 2026-12-21 UTC member balance inquiry

[Issue 461](https://github.com/risu729/kogane/issues/461) covers Recruit Point,
including awards restricted to a particular service. The owner requested
read-only investigation and implementation of feasible collectors on 2026-12-21
UTC. The
[route assessment](https://github.com/risu729/kogane/issues/461#issuecomment-7917450241)
records the browser check before implementation. The first supported scope is
the current balance page. This investigation established no unattended login or
production collection. [ADR 0142](../adr/0142-recruit-point-balances.md)
limits parser support to that page, tested with synthetic data.

### Method and scope

At 15:33–15:35 UTC a normal desktop Chrome tab followed the
[official guide](https://point.recruit.co.jp/sp/doc/info/point_details.html)
to the [balance inquiry](https://point.recruit.co.jp/point/balanceRef/).
The rendered member page and its limited-point breakdown dialog supplied
the fields below. Only the breakdown display was opened. No exchange,
redemption, purchase, booking, account link or setting was requested.
No credentials or browser state were copied. There was no raw capture,
collector run or production publication.

[Usage history](https://point.recruit.co.jp/point/usehist/) led to a
separate identity check with a password field. The check stopped there.
A scheduled-additions link was visible on the balance page. Its destination
and fields were not tested. History retention, activity types, paging,
exports, pending awards and cancellation handling remain unknown.

### What the page measures

The desktop summary under `.pc-left > .total-point > .block-shadow` showed
a `ポイント合計` total, then two immediate `ul.list > li` entries.
The following checks held on the observed page.

| Field | Source on the balance page | Interpretation |
| --- | --- | --- |
| Recruit balance | `li.ins-recruit-point` with `リクルートポイント` and its own `.list-right .pt-val-s` | Current Recruit points. The adjacent expiry read `（YYYY/MM/DDまで）`. |
| Limited subtotal | `期間限定ポイント合計` in the other direct list entry | Reconciles to the sum of the five visible site-limited amounts. Use only as a check. |
| Overall total | `.point-total .pt-val-l` | Equals Recruit plus the limited subtotal. Use only as a check. |
| Linked programs | Nested list in `.point-connect` | Exclude Ponta and d POINT. The same ID can show another program's balance. |

The separate `.site-list` header read `サイト名`, `期間限定ポイント`,
`最短の有効期限`, `合計ポイント` and a blank action column. The five
visible `ul.list-body > li.list-item` rows identified the site by its logo's
`alt` text. Each limited amount was an integer in
`.limited-point .pt-val-s`. The expiry field was `.date-shortest`.
An explicit `.no-point` row showed a numeric zero and a blank expiry.
A missing amount, row or date on a positive row is unverified.

A site row shows a month below 10 with one digit (`YYYY/M/DD`, seen in a
signed-in browser on 2027-01-01 UTC). The reader and the parser asked for two
digits, so the run of 2026-12-31 22:50 UTC failed with `inquiry-unsupported`.
Both now accept one or two digits for the month and the day, also in the expiry
of the Recruit balance. A one-digit day, and a one-digit month in that expiry,
are not seen yet.

| Logo label | Site-limited balance |
| --- | --- |
| じゃらんnet | Jalan travel |
| ホットペッパー グルメ | Hot Pepper Gourmet |
| HOT PEPPER Beauty | Hot Pepper Beauty |
| Oisix | Oisix |
| じゃらんゴルフ | Jalan Golf |

The breakdown dialog repeated the site restriction and marked its date
as the earliest expiry. A displayed date is useful even when the number of
points expiring on that date is unknown. Do not assign a whole site balance
to the earliest date. Ignore the separate usable total in `.point`, the
shopping section, any pending award, and MyJCB Recruit Card statements.
The [program terms](https://img.point.recruit.co.jp/doc/terms/pointlist1_1.html)
and the point guide also describe limited campaigns. The observed equality
does not prove that all possible restricted balances are site-specific.
A changed site set or a difference between the limited subtotal and the
listed amounts requires new evidence.

### Authentication, runtime and remaining proof

The member balance appeared without an interactive prompt or visible CAPTCHA on
this visit. Recruit documents
[passkey login](https://point.recruit.co.jp/recruitid/doc/announcement/passkey.html)
and [account protection](https://point.recruit.co.jp/recruitid/doc/security/). A
prior browser passkey sign-in succeeded. A password path previously required a
person and a challenge was also seen. The challenge type, session lifetime,
renewal, network restrictions and behavior in a hosted browser remain unknown.
No direct HTTP replay, native app or third-party client was tested. This
evidence does not establish an API contract or an export path.

A browser reader can restrict itself to the exact balance path and
normalize only the displayed quantities and dates. Reject an unexpected
origin, login or incomplete display. Do not submit an authentication form
or transfer a local session. A fresh hosted browser still needs an approved
way to reach the ordinary member view. Keep the schedule disabled while
that is unverified. The read is bounded to one page, but browser startup
and account access dominate the unmeasured runtime and cost. The next
production check must verify normal access and the stored, published and
displayed count separately. No unattended success follows from this local
Chrome check.

## 2026-12-24 UTC — the login form and the Worker's route

Checked at 14:10–14:25 UTC without signing in: the public login page was opened
with Cloudflare Browser Rendering and with a local Chromium, and nothing was
submitted. The owner had asked that day to move the open issues forward and
allowed sign-ins to look without asking again (14:05 UTC).

- A signed-out request for `/point/balanceRef/` or `/point/pwbBalanceRef/`
  answers 302 to `/member/OIDCLogin/index/` on the same host, with its own
  `client_id` and `prompt=login`. The two pages therefore start separate login
  requests, and a session of one is not known to serve the other.
- The page has one form, `member_OIDCLoginActionForm`, which posts to
  `/member/OIDCLogin/doAuth`: `#mainEmail` (`type=email`), `#passwordText`
  (`type=password`, name `passwd`) and the button `#sbmbtn` labelled `ログイン`.
  The hidden `redirect_uri` is `/member/loginDelegate/done/`. There was no
  CAPTCHA, frame or code field before the submit.
- The page posts a description of the browser to `/member/rfLogOutput/`,
  including `navigator.webdriver`. The provider can thus tell an automated
  browser. The Worker neither hides nor changes that.

Not known: what follows a submit from a fresh hosted browser, any notice page in
between, and the session lifetime. The
[Worker](../../services/collector-recruit/README.md) uses route D with one
submit per run and stops on everything else. It reads the balance page only.
Usage history asked for another identity check on 2026-12-21, so it stays
uncollected with the scheduled additions.

## 2026-12-25 UTC — first sign-in from Browser Run

One requested collection of `recruit-point` at 12:06 UTC read its login and
submitted the form once. `/member/OIDCLogin/doAuth` answered a redirect to
`/member/twoFactorAuth/`, a page that asks for a two-step code. The run ended as
`verification-required` and answered nothing. `ponta` signs in
with the same login, so it was not requested.

Which kind of code the page wants was not recorded. The sign-in page asks for
passkey options (`/member/passkey/assertion/options`) by itself when it loads.
Whether a passkey sign-in skips the code is unknown: the official pages describe
[two-step authentication](https://recruit-help.jp/rid/s/article/000012467) as an
addition to ID and password, and
[passkeys](https://point.recruit.co.jp/recruitid/doc/announcement/passkey.html)
without naming the code.

The Worker therefore signs in with the passkey since then
([ADR 0160](../adr/0160-collector-logins-from-recludat.md#amendment-2026-12-25-utc--the-field-also-says-what-a-worker-gets)).
It answers the request that the page makes by itself, so it presses nothing.
`robots.txt` keeps automated readers off the sign-in pages, so what the page
does with the signature was learned from the runs only.

The first run with the passkey, at 17:32 UTC the same day, got the page's
request and its signature. The page took the signature and, within a quarter of
a second, posted to `/member/passkey/error/result` and stayed where it was. No
request with the signature was seen, so most likely a script of the page failed
with the answer and the provider refused nothing. The run ended as
`login-unconfirmed`. A second run at 18:50 UTC, which logged what the page
reads, ended the same way: the page reported a `TypeError` and had read no field
of the answer. The answer was read-only then. A page that uses the
`browser-ponyfill` of
[`@github/webauthn-json`](https://github.com/github/webauthn-json) assigns
`toJSON` to it first and fails there in the same way. The answer is writable
since then.

With that, the run at 20:10 UTC signed in and was asked for no code. The page
read `toJSON` first, posted the signature once to
`/member/passkey/assertion/result` and then a form to
`/member/OIDCLogin/doPasskey/`, and `/member/loginDelegate/done/` led to the
balance page within two seconds. The run for
[Ponta](ponta.md) at 20:37 UTC went the same way.
