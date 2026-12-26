# JAL Pay / JAL Mileage Bank source assessment

> Dated source research and implementation notes. Earlier runtime/schedule
> claims may be superseded by later changes. See the
> [research scope](README.md), [current status](../current-status.md) and
> [schedules](../schedules.md) before using these notes as operational
> instructions.

Research date: 2026-08-26

## 1. Scope and boundaries

Separate the following read-only ledgers under the same JMB membership.

- **JAL Pay**: top-up balance, JAL Payポイント (JAL Pay points), payments,
  top-ups, cancellations/refunds, usage statements
- **JAL Mileage Bank (JMB)**: mileage balance, accrual/redemption records, lot
  expiry, Life Status displays
- **JALファミリークラブ (JAL Family Club) / JALカード家族プログラム (JAL Card
  Family Program)**: relationship between family mileage pooling schemes and
  personal accounts
- **Reservations/flight tickets/JALカード (JAL Card) billing/JAL Global WALLET
  foreign currency/ATM**: separate sources/ledgers

Do not make payments, top-ups, miles → JAL Pay points conversions, award
redemptions, reservations/cancellations, family registrations, or
profile/authentication settings changes. Do not store JMB numbers,
wallet/card/device IDs, names, reservations, tokens, cookies, OTPs, passkey
material, or actual balances/amounts; do not bypass security controls.

## 2. Research method and official URLs

- Checked official JAL Web/FAQ, JAL Pay/JMB app listings, and family schemes as
  primary sources.
- Observed unauthenticated public pages/headers; no account login, app launch,
  or actual data retrieval.
- Searched GitHub by package ID, Global WALLET host, and JAL Pay/JMB terms for
  public consumer transport implementations.
- Specified APK/JS decompilation and runtime observation during owner operation
  as next experiments.

Main official URLs:

- [JAL Pay](https://www.jal.co.jp/jp/ja/jmb/jalpay/)
- [Balance inquiry](https://www.jal.co.jp/jp/ja/jmb/jalpay/pay/usage/balance-inquiry/)
- [Top-ups](https://www.jal.co.jp/jp/ja/jmb/jalpay/pay/usage/charge/)
- [Usage history FAQ](https://faq-jp.jal.co.jp/ja/s/article/jdsp000000R0000000030482jmb)
- [Top-up balance expiry FAQ](https://faq-jp.jal.co.jp/ja/s/article/jdsp000000R0000000030211jmb)
- [JAL Pay points expiry FAQ](https://faq-jp.jal.co.jp/ja/s/article/jdsp000000R0000000030245jmb)
- [JMB usage guide](https://www.jal.co.jp/jp/ja/jmb/index08.html)
- [JMB passkey](https://www.jal.co.jp/jp/ja/jmb/jmb-login/passkey/)
- [JMB one-time password](https://www.jal.co.jp/jp/ja/jmb/jmb-login/otp/)
- [JAL Family Club](https://www.jal.co.jp/jp/ja/jalmile/jfc/)
- [JAL Card Family Program](https://www.jal.co.jp/jp/ja/jalcard/function/jfp.html)
- [JMB/JAL Pay Android app](https://play.google.com/store/apps/details?id=com.jalglobalwallet.jgw&hl=ja)
- [JAL reservation app](https://play.google.com/store/apps/details?id=jp.co.jal.dom&hl=ja)

## 3. Official routes and data scope

| Route                                   | Read scope                                                             | Granularity/state                                                           | Period/count/export                                                        | Tradeoff                                                               |
| --------------------------------------- | ---------------------------------------------------------------------- | --------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| JMB app / JAL Pay card surface          | Top-up balance, JAL Pay points, usage statements, accrued miles        | Wallet events; distinguish payments/top-ups/refunds/points                  | Official fixed periods/counts not established publicly; CSV/PDF unverified | Primary JAL Pay route, device-bound                                    |
| JAL Pay `利用明細` ("usage statements") | Payment/top-up and other details                                       | Displayed from JMB app card surface; pending/settled terminology unverified | In-app; pagination/filters/exports unverified                              | Authoritative, but adjacent writes                                     |
| JMB Web                                 | Mileage total, accrual/redemption records, expiry buckets, Life Status | Lots/events                                                                 | Filters/row limits/CSV/PDF not verified live                               | Browser bootstrap/replay candidate                                     |
| JMB app                                 | Mileage total/expiry, membership card, JAL Pay                         | Mobile summary/detail                                                       | Export unverified                                                          | Wallet/mileage in same app, separate ledgers                           |
| Family Club / Card Family Program       | Family pool usable for awards                                          | Relationship retaining personal account ownership/expiry                    | Not a full family history export                                           | Do not conflate domestic/overseas residence/card conditions            |
| Global WALLET member Web                | Legacy/related wallet management screens                               | Current relationship to JAL Pay unverified                                  | Login page exists                                                          | Do not make primary; verify boundary live                              |
| JAL reservation app/Web                 | Reservations, boarding, tickets                                        | Booking ledger                                                              | Separate source                                                            | May support mileage accrual evidence, not authoritative JMB statements |
| JAL Card member site                    | Pending/confirmed card statements/billing                              | Issuer ledger                                                               | Issuer source                                                              | Keep separate from JAL Pay/JMB                                         |

### JAL Pay

Official FAQ directs history checks through `利用明細` on the JAL Pay card
surface at JMB app home. Public information does not establish history
retention, maximum rows, pagination, or CSV/PDF/printing; verify as schemas in
the current app.

JAL Pay has ordinary top-up balances and JAL Pay points added through mileage
exchange/campaigns etc., with different expiry. Top-up balances expire five
years from the last increase/decrease. Mileage-top-up-derived points expire at
the end of the month 13 months later, counting the starting month; campaigns
etc. use expiry under each award's conditions. Separate buckets, change dates,
expiry, and sources in addition to totals.

Official state names/timestamps for payment authorization, sales confirmation,
cancellation, refund, and top-up success/failure are unverified. Do not infer
pending/settled from usage statements and balance changes alone. Top-ups from
JAL Pay to external wallets etc. are payment/transfer-equivalent writes; do not
execute them for verification.

### JMB / family

Ordinary JMB miles generally expire at month-end 36 months after boarding/use;
exceptions include 60 months for accrual during JMB elite/elite plus periods. Do
not calculate uniform expiry from member attributes; use lot expiry displayed on
Web/app as authoritative. Required schemas: accrual date, use date,
service/type, change, balance, expiry, status.

JAL Family Club and JAL Card Family Program differ in eligibility/residence/card
conditions. Neither permanently transfers family members' flight miles into one
personal account; they pool personal accounts at eligible award use. Retain each
member's history/expiry/ownership; model pool membership and redemption
allocation as separate relationships.

## 4. Authentication, MFA, passkeys, and Bitwarden

JMB officially offers passkeys and one-time passwords alongside password login.
OTP destinations depend on email/SMS settings; JAL Pay initial setup also has
SMS authentication. Exact RP IDs, WebAuthn extensions, allowed credentials, OTP
triggers, trusted devices, app biometrics/PINs, and session/token lifetimes are
not verified live.

Bitwarden may store WebAuthn passkeys, but whether this JMB credential exists
there, matches JAL's live RP ID, or works for app/device login is unverified.
Keep vaults/passwords/passkey private keys/OTPs/device IDs out of cloud.
Bootstrap in the owner's browser/device; encrypt only source-scoped read
sessions for replay. Stop automation on passkeys/OTP/recovery/account locks. Do
not change authentication settings or register new passkeys.

## 5. WAF / JS / APK / deobfuscation

WSL observations on 2026-08-26: public JAL Pay/passkey pages on `www.jal.co.jp`
returned HTTP 403, `Server: AkamaiGHost`. JAL FAQ is a public Salesforce
Experience/Lightning app; Global WALLET member Web set F5 BIG-IP cookies and
redirected to login. These are edge facts for each public path, not proof of JAL
Pay app API vendor/policy.

Unauthenticated JS was established only as JAL public bundles and Salesforce
Aura/Lightning. Even during static analysis of
routes/config/XHR/fetch/GraphQL/source maps, do not imitate/bypass Bot
cookies/fingerprints/challenges. Do not mistake FAQ Aura actions for private
consumer APIs.

JMB/JAL Pay Android package: `com.jalglobalwallet.jgw`; reservation app:
`jp.co.jal.dom`. Obtain base/split APKs from owned devices/legitimate Play;
verify signatures/versions/hashes, then use aapt2/apkanalyzer, JADX/apktool,
native strings/readelf to examine manifests, hosts/paths, JSON/protobuf, token
storage, WebView, pinning/attestation. Correlate R8 obfuscation through
resources, Retrofit/OkHttp annotations, call graphs, and runtime metadata
without fabricated mappings.

Observe hosts/paths/methods/statuses, header names, and redacted schemas once
while the owner opens existing balances/history. Classify payment/top-up/point
conversion/award/booking/family/profile endpoints as denied by name only. If
pinning/attestation hides them, do not remove it or hook around it; record the
observation barrier.

## 6. Third-party transport/auth

GitHub searches by package ID, JAL Pay/API, and Global WALLET member host found
no public consumer balance/history client, SDK wrapper, or session/login
implementation. Package ID results were app inventories etc., not transport
evidence. This is negative evidence at search time, not proof of nonexistence.

JAL flight/award search, travel reservations, corporate/partner APIs, and card
statement clients are separate data families; do not repurpose them as personal
JMB/JAL Pay consumer APIs. Establish concrete transport/auth through official
APK static analysis and redacted owner-operated observations. Without public
implementations, do not probe guessed hosts/paths.

## 7. Read/write isolation

- Allowlist only observed balance, history list/detail, mileage
  balance/accrual/redemption reads.
- Deny JAL Pay pay/top-up/withdraw/point conversion, payment sources,
  card/Google Pay registration.
- Deny JMB award exchange, booking, cancellation, family enrollment,
  profile/passkey/OTP settings.
- Login bootstrap POST is a separate owner-operated boundary. Give collectors no
  generic POST/arbitrary URLs/write-scope tokens.
- Fix hosts/paths/queries/content-types/schemas. Stop on unknown redirects/deep
  links/intents.
- Do not emit raw responses/tokens/JMB numbers/merchants/bookings/actual amounts
  to logs, traces, crash dumps, or CI.
- Stop on 401/403/409/429, Akamai challenges, OTP, schema/version drift,
  device/integrity requirements.

## 8. Runtime suitability

| Runtime                 | Suitability                    | Assessment                                                                         |
| ----------------------- | ------------------------------ | ---------------------------------------------------------------------------------- |
| Owner browser/device    | Best                           | Passkey/OTP/SMS bootstrap, official displays, redacted observation                 |
| Local WSL               | Suitable                       | APK/JS/DOM parsers, sanitized artifact processing                                  |
| Cloudflare Workers      | Low to conditional             | Possible for proven GET/token replay; Akamai/passkey/device binding challenges     |
| Cloudflare Containers   | Conditional                    | Can isolate full browser/parser, no mobile trust                                   |
| OCI container           | Conditional                    | Replay tests with digest pinning, secret store, read-only FS, egress allowlist     |
| Kubernetes              | Excessive                      | CronJob/Secret/NetworkPolicy possible, but excessive cost for one member           |
| Physical Android device | Essential for JAL Pay research | Legitimate app/device state; routine UI automation fragile due to updates/write UI |

## 9. PR #5 common A-E / cost

- A: direct documented/export API suitable for scheduled headless use
- B: stable read-only internal API with renewable/reusable session
- C: browser/app bootstrap + headless replay plausible
- D: full browser/device automation probably required
- E: manual capture remains safe default
- Cost: 1 = small wrapper, 5 = device-bound/adversarial

| Route                                       |       Level | Cost | Assessment                                                      |
| ------------------------------------------- | ----------: | ---: | --------------------------------------------------------------- |
| Manual JMB Web/app checks/sanitized capture |           E |  1-2 | Safe; official export/periods unverified                        |
| JAL Pay app manual capture                  |           E |    2 | Can read balance buckets/history; outside-app export unverified |
| JMB browser bootstrap + read replay         | C candidate |    4 | Passkeys/OTP/Akamai/sessions unverified                         |
| JAL Pay app bootstrap + API replay          | C candidate |    5 | Transport/token/device binding unverified                       |
| Full app UI automation                      |           D |    5 | Devices/SMS/biometrics, updates, write UI                       |
| Documented consumer API                     |  No A route |    5 | No public official API                                          |

Overall **D/cost 5**; safe default **E/cost 1-2**. Update JAL Pay to C if read
APIs and renewable scoped sessions are demonstrated; to a B candidate if
stability is also established.

## 10. Read-only live verification / stop conditions

1. Check only official domains/packages/versions/signers and
   login/passkey/OTP/SMS triggers. Owner enters secrets.
2. In JAL Pay, check top-up balance/point buckets/expiry, history
   types/statuses, earliest date, counts, pagination, details, exports.
3. If existing cancellations/refunds/failures exist, record only status names.
   Do not create payments/top-ups/exchanges.
4. On JMB Web, check totals, expiry lots, accrual/redemption columns, period
   filters, pagination, row limits, CSV/PDF controls.
5. For Family Club/Card Family Program, check only member counts, pool displays,
   relationship to personal accounts. Do not enter registration/awards.
6. Statically analyze legitimate split APKs/public JS, separately tabulating
   read/write hosts/paths/tokens.
7. Observe redacted network metadata once while the owner opens existing
   history. Stop on unknown/write candidates.
8. Try replay candidates once each: same device → local host → OCI. If
   device/integrity-bound, abandon cloud use and return to manual routes.

Stop: payment/top-up/point conversion/award/booking/cancellation/family/profile
operations, OTP/recovery, PIN/biometrics, Bot challenges, pinning/attestation,
unknown hosts/paths, POST/PUT/PATCH/DELETE (except owner login),
401/403/409/429, account locks, PII redaction failure, schema drift. Do not
disable security controls.

## 11. Facts, hypotheses, and unverified items

**Established facts:** JAL Pay usage statements within JMB app; five-year top-up
balance expiry; mileage-derived points expire at month-end 13 months later;
ordinary JMB 36 months and elite etc. 60-month exceptions; family pooling
schemes; JMB passkeys/OTP/JAL Pay SMS; public Akamai/Salesforce/F5 routes; no
public client found.

**Hypotheses:** Internal app balance/history read transport and pagination
exist, but hosts/paths/schemas/tokens are unverified. Model family pools as
relationships without double counting individual member events.

**Unverified:** JAL Pay history periods/counts/exports, all pending/settled
states, API/token renewal/device binding/ pinning/attestation, JMB statement
periods/counts/official exports, Bitwarden credential compatibility, family
redemption allocation, Global WALLET member Web/current JAL Pay scope, Web/app
schema consistency.

## 2026-12-21 UTC — one JMB summary and a separate JAL Pay entry

The owner approved read-only checks and implementation of feasible
routes at 14:27 UTC. A dedicated desktop Chrome tab reached a signed-in
mileage summary from 17:35 to 17:36 UTC. An independent tab checked
the public wallet entry at 17:36 UTC. No sign-in form was submitted.

### Mileage home

The
[member check](https://github.com/risu729/kogane/issues/497#issuecomment-7921039735)
followed `JALマイレージバンク` from the
[statement guide](https://www.jal.co.jp/jp/ja/121/jr/mile_results/)
through the [JMB entry](https://www.jal.co.jp/jmb/) to the
[Japanese mileage home](https://www.jal.co.jp/ja-jp/mileage.html).
The browser displayed one `ログアウト` link and one visible
`有効マイル` (valid miles) label in the main content.

The label was a div and its next sibling was an anchor. Together they
were the two visible children of a div. The anchor rendered an integer
followed by `マイル`. It included two spans, one with a numeric value.
The unit was visible in the whole anchor text. Read the rendered text
once. Require a unique label, adjacent value and unit. Discard the
anchor destination, member number, customer name and surrounding
qualification displays. The summary provides no verified provider
timestamp. Keep the observation time distinct from any accrual date.

Following that anchor opened a new authentication requirement on
`jallogin.jal.co.jp` with passkey and password options. The check
stopped there. Earlier browser-assisted logins include successful
attempts without a holder prompt and a challenge that required one.
The current summary establishes neither independent fresh access nor
a reliable session lifetime. CAPTCHA, OTP, isolated HTTP requests and
cloud access remain unverified. Stop on any request for additional
verification. Do not interact with login, booking or redemption
controls during a balance read.

### Expiry and history

[JMB's terms](https://www.jal.co.jp/jalmile/kiyaku/kiyaku_content.html)
state `36カ月後の月末（日本時間基準）`, the end of the month 36 months
after the applicable flight or use in Japan time. The
[ordinary validity guide](https://www.jal.co.jp/jp/ja/jmb/validity/)
describes this default.
[FLY ON status](https://www.jal.co.jp/jp/ja/jalmile/flyon/status-service/miles/)
can suspend expiry.
[Card-specific benefits](https://jalcardfaq.jal.co.jp/--68fb5e94ca3b28c0addaa003)
can change it too. A single balance carries neither the earning dates nor the
applicability of those rules. Leave expiry unknown.

The statement guide describes a one-year view and a refund that can
revise the original redemption. This check did not reach those rows.
Pagination, retention beyond the selected period, export, cancellation
and accrual labels remain unverified. A qualifying
[monthly email](https://www.jal.co.jp/jp/ja/jmb/mail/jcf/) is a
separate possible source. No delivery or email format was checked.

### Wallet boundary and next step

The
[wallet check](https://github.com/risu729/kogane/issues/496#issuecomment-7915542007)
followed the [JAL Pay menu](https://www.jal.co.jp/jp/ja/jmb/jalpay/) to
[My JAL Pay](https://www.member.jal-globalwallet.com/). It displayed an
independent JMB customer-number input. No balances, movement rows or point
breakdown were established there. The
[wallet notice](https://www.jal.co.jp/jp/ja/jmb/jalpay/pay/notice/240628/)
describes additional verification. Keep wallet funds, points, card
bills, bookings and mileage separate.

The JMB summary alone is a
[route D candidate at cost 4](../new-collectors.md#2-routes). A narrowly scoped
offline reader can retain the displayed valid miles at observation time. Do not
register a Worker or schedule until a separate read-only check verifies
reproducible access. Do not turn a login prompt, missing value or unverified
wallet into a zero amount.

### JMB balance projection

[ADR 0151](../adr/0151-jmb-mileage-balance.md) first accepted a projection of
the mileage home above. No run stored it. Since the
[amendment of 2026-12-24](../adr/0151-jmb-mileage-balance.md#amendment-2026-12-24-utc--detail-page-and-collection)
the reader takes the [detail page](#mileage-detail-page-2026-12-24-utc) instead:
one UTF-8 `application/json` document up to 64 KiB from a successful run, with a
null artifact URL, dataset and unit `miles-balance` and artifact key
`miles-balance.json`. The following values are synthetic.

```json
{
  "page": "https://www121.jal.co.jp/JmbWeb/JR/CnfMlg_ja.do",
  "title": "JALマイレージバンク - マイル詳細",
  "balance": ["現在の有効マイル残高", "（2096年03月01日現在）", "1,200マイル"],
  "expiry": {
    "lines": ["積算されたﾏｲﾙの有効期限はございません。"],
    "buckets": [
      ["2096/03/31", "0"],
      ["2096/04/30", "0"]
    ]
  }
}
```

`expiry.lines` holds the text of each row of `table.termmile`, and
`expiry.buckets` the hidden month-end amounts. Any other page, label, unit or
grouping of the balance and any extra field invalidates the projection. A zero
balance was not observed, so `0マイル` is refused too. An expiry block that
differs from the observed one, or is missing, is marked `unread` and does not
invalidate the balance. Its text is cut to 60 rows of 200 characters and 60
pairs of 20.

## Mileage detail page, 2026-12-24 UTC

An agent signed in once in the owner's Chrome at about 14:17 UTC. No award,
transfer or setting control was used, and no value was recorded.

**Login.** The balance link on the mileage home leads to `jallogin.jal.co.jp`,
which offers a passkey first and a password as the alternative. The passkey
signed in without a one-time code. This settles only that the sign-in behind the
balance link works in that browser. Session lifetime, plain HTTP reads and
unattended access stay open. The login form also loaded from Cloudflare's
Browser Rendering API.

**Page.** `https://www121.jal.co.jp/JmbWeb/JR/CnfMlg_ja.do` (マイル詳細) shows,
in this order:

- the valid balance with its date;
- `table.termmile`, the miles by expiry. The page can say
  `積算されたﾏｲﾙの有効期限はございません。` instead of rows, and when it does so
  was not established;
- lifetime figures, which are not a balance;
- `table.mileTable`, the activity. Its columns are 日付 (`YY/MM/DD`), 内容,
  マイル, ボーナスマイル, 合計マイル, 有効マイル, FLY ON ポイント and 回数. The
  first row is the opening balance (`～YYYY年MM月DD日まで`). Amounts can be
  negative, and the number of cells differs between row types.

The select `strAcuSrchTrm` has five choices: the current period, three earlier
ones and all of them together. More detail on expiry and lifetime figures is
behind script links that were not opened.

The [reader](#jmb-balance-projection) takes the balance and the expiry block of
this page, and the [activity](#mileage-activity-2026-12-25-utc) has its own. Not
checked: a cancelled award, the layout of an expiry row, and
whether the passkey works from Cloudflare.

### Structure read at about 14:40 UTC

A second visit read the page's structure with every value masked.

- The page is Shift_JIS. The balance is the `dl.balancemile` whose `dt em` is
  `現在の有効マイル残高`, followed by `（YYYY年MM月DD日現在）`; its `dd` is the
  amount. The lifetime figure uses the same class with another label.
- The hidden form `mlgDetails` has 37 pairs of `expMlgDate` (month ends,
  `YYYY/MM/DD`) and `expMlg`. All 37 were `0` under the sentence that no mile
  expires.
- Activity rows are in ascending order. A flight row has 11 cells, with the
  flight, route and class; any other row has 8, one of them spanning four
  columns. In every row マイル and ボーナスマイル add up to 合計マイル, and
  有効マイル is the running balance, which ends at the displayed balance.
- The choice `まとめて表示` returned about 13 months from the start of a month
  on one page, without pagination. Choosing it submits the form, which passes
  through the sign-in host again.

### Sign-in and access from Cloudflare, 2026-12-24 UTC

Seen in Cloudflare's Browser Rendering, without signing in:

- Signed out, the detail page redirects to `/contents/login` on
  `jallogin.jal.co.jp`, with the heading `会員ログイン`. Beside the password
  form a second panel (`.formPanel__inner`) is titled `パスキーでログインする`.
- Its `ログイン` button only opens another form in the same page, headed
  `パスキーで会員ログイン`, with one field for the JMB number (7 or 9 digits).
- `www.jal.co.jp` answers `Access Denied` there, so nothing is read from that
  host.

Read from the public script of the sign-in page, not observed in a run:

- The passkey form posts the JMB number to `/account/login`, gets a challenge
  and posts the passkey's answer to the same address. Each answer has a result
  code such as `CO-SC0002`.
- Errors are written into `#JS_error` or lead to `/contents/error` and
  `/contents/deny_error`.
- A risk check can ask for a one-time password by email or SMS under the heading
  `ワンタイムパスワード入力`. The other headings that the collector takes for a
  verification request, such as `本人確認`, are guesses.

The passkey works from Cloudflare with a signature made outside the browser, and
its counter of 0 is accepted repeatedly
([first sign-ins](#first-sign-ins-from-browser-run-2026-12-25-utc)).

No regular maintenance window was found. JAL's
[maintenance page](https://www.jal.co.jp/ch/ja/system-maintenance/index.html)
(regional page, read on 2026-12-24) listed one past stop of the member login, on
2026-12-01 from 17:00 to 19:00 UTC, and says that such times can change.

**Owner's decision.** On 2026-12-24 the owner asked at 14:01 UTC to move the
open sources forward, allowed signing in to all of them at 14:05 UTC and decided
at 14:25 UTC to create an empty Worker for this collector
([record](../new-collector-feasibility.md)).

JAL's [website policy](https://www.jal.co.jp/nl/ja/footer/websitepolicy.html)
(regional page, read on 2026-12-24) names no rule on automated reading. It
forbids hindering other users' access and commercial use of the information. The
page for Japan refused the request and was not read.
[JMB's terms](https://www.jal.co.jp/jalmile/kiyaku/kiyaku_content.html) require
the member to keep the password from others. The collector uses no password.

### First sign-ins from Browser Run, 2026-12-25 UTC

One requested collection ran at 16:31 UTC. The passkey form opened, the number
was sent once, JAL asked for the passkey and Recludat signed the request. The
signature never left the browser: the page had sent the login API one request by
itself when it opened, before anything was typed, and the collector's limit of
two requests then stopped the third. The run ended as `login-unconfirmed`. JAL
answered `CO-SC0001` both times, refused nothing and asked for no code. What the
page's own request holds was not recorded.

The limit now counts the request with the signature apart from the others. With
it, the runs at 18:05 and 18:22 UTC signed in, were asked for no code and stored
the balance and 13 months each. The page made its three requests to the login
API, and the detail page followed the signature within three seconds. At 18:31
UTC the same passkey still signed in from the owner's own browser.

## Mileage activity, 2026-12-25 UTC

Two visits between 00:50 and 01:05 UTC (09:50 and 10:05 JST) read the structure
of the activity table with every value masked. The second also ran the
collector's page functions and reader on it, first on the page as it opens and
then on the whole period. Neither visit was asked for a code.

**Period.** The form `CnfMlgActionForm_ja` posts to the page's own address. Its
select `strAcuSrchTrm` sends it on every change. The page opens with the current
month and the three before it, from the first of a month to today. The three
earlier choices have a value `YYYYMMDD-YYYYMMDD` and a text that ends in
`を表示`. `まとめて表示` has such a value too, from the first of the month 12
months back to today. The answer came back through the sign-in host to the same
address with a one-time code in the query, still signed in.

**Table.** There is one `table.mileTable` with one body. Its headings are 日付,
内容, マイル, ボーナス マイル, 合計 マイル ＋, 有効マイル and FLY ON, and
under the last ポイント and 回数.

- The first row is the opening balance: no day, `～YYYY年MM月DD日まで` with the
  day before the period, and an amount only under 有効マイル.
- A flight row has 11 cells: the day, the flight, the route, a mark, the class
  and six amounts. In any other row one cell with the text spans four columns,
  so it has 8.
- Amounts have thousands commas and a leading `-`. All six are filled in every
  row but the first.
- The sums, the running balance, its end at the displayed balance and the order
  of the days held in both views. A month without rows has no row of its own.

Never seen: a period without any row, a row whose total is zero, and an expiry
or a cancellation.

[ADR 0156](../adr/0156-jmb-mileage-activity.md) defines how the months are read.
