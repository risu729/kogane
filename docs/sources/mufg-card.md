# MUFG card family / My Digital Connect source research

> Dated source research and implementation notes. Earlier runtime/schedule
> claims may be superseded by later changes. See the
> [research scope](README.md), [current status](../current-status.md) and
> [schedules](../schedules.md) before using these notes as operational
> instructions.

Initial research used public information on 2026-08-26. The member checks
below supersede its unverified sign-in and statement display assumptions.

## 2026-12-29 UTC — the unconfirmed month in use

One requested run at 05:55 UTC opened the unconfirmed month of a login that has
lines there, and logged its structure without values:

- The heading is `ご利用明細の照会(未確定分)`. Everything a confirmed month has
  is there in the same tables: `お支払日`, `当月お支払合計額` and
  `当月ご請求額`, the split by payment method, the usage table with both header
  rows, and the cardholder line on top.
- The lines have a day, a shop, a payment count and an amount. One has a `-` in
  front of its amount. No overseas cell and no note was filled.
- One section is new, `リボ払いのご案内` above the bill, with a table of the
  revolving course.
- The page says that the bill can differ from it, because of changes after its
  date of issue.

The log can't show whether the lines add up to `当月ご請求額`. The reader of the
[amendment of 2026-12-29](../adr/0148-mufg-card.md#amendment-2026-12-29-the-usage-of-the-unconfirmed-month)
requires it, and a second requested run at 07:20 UTC, with that reader live,
stored the month: they do. All six pages of the run were parsed and published,
and Transactions lists each unconfirmed line once. The run was `partial` only
because of the one older bill that is still refused. In the run at 05:55 UTC a
payment count of that bill began with `楽Ｐ`, a revolving payment that has no
reader yet. The month has not been confirmed since, so the change from the
unconfirmed to the confirmed lines is checked by tests only.

## 2026-12-28 UTC — a usage table without a payment count

One requested run at 01:45 UTC opened every month of the third login. The
sign-in was accepted again, two hours and a half after the last one at this
provider. Every month with a bill was refused, for the same structure:

- The usage table has the columns `ご利用者`, `ご利用日`, `ご利用店名`,
  `ご利用金額（円）` and `摘要`, and the second header row of the other cards.
  It has no `支払回数` and no `何回目`. The page says that `ご利用者` shows the
  last digits of the card's number.
- The first line has only a text in the shop's column, like the cardholder line
  of the other cards. The usage has a blank note. The last line has no user and
  no day, but a text, an amount and a note. The log hides the text; the owner's
  own notes on this page name the line `通常払いご利用合計`.

The reader takes this table since the
[amendment of 2026-12-28](../adr/0148-mufg-card.md#amendment-2026-12-28-a-usage-table-without-a-payment-count).

A second requested run at 04:05 UTC, with that reader live, was a `success`: the
sign-in was accepted, and the overview and every bill of this login were stored.
So the last line has the name taken from the owner's notes, and its amount is
the sum of the others. All three usage checks were `unused`.

## 2026-12-26 UTC — first collection

One requested run at 10:48 UTC read the three logins from the vault. Two signed
in from Browser Run, and the third is unconfirmed. No code and no CAPTCHA was
recognised. What it got:

- One login: the overview and the two newest bills were stored. The nine older
  bills opened, but the reader refused their content. Why is not known.
- One login: signed in, but its overview has another layout.
- One login: the digits were accepted, but the form post was answered with a
  page (200) instead of the redirect (302) of the other two, and that page is
  neither the member page nor a stated refusal.

The collector then logged the structure of such pages
([README](../../services/collector-mufg-card/README.md#the-structure-of-a-page-that-was-not-understood)),
and a second requested run at 12:53 UTC showed the causes:

- All three logins signed in. The unknown page did not come back, and what it
  was is not known.
- Two of the overviews have no `交換可能ポイント` table, and the logged
  structure names points nowhere. Their menu is the one of the first card's
  detail page without its link that starts with `ポイント照会`. The rest is as
  on the first card.
- In the nine refused bills only two cells differ. The note is a full-width
  month that is neither `１月分` to `９月分` nor `１０月分` to `１２月分`, so it
  has a leading zero (like `０１月分`). In eight of them the usage day has three
  numbers but not the two-digit form (like `2096/1/4`, not `2096/01/04`), which
  fits a month without a leading zero. The log has no digits, so both spellings
  are inferred. The note and the day need not name the same month.

A third requested run at 14:18 UTC, with a reader changed for these causes,
stored both overviews it reached and every bill of the first card. What was
left:

- The bills of the second card have another kind of line. Its `摘要` is blank,
  and some amounts have a half-width `-` in front. The page gives no reason for
  them. `当月ご請求額` is negative as well when they outweigh the others.
- One older bill of that card has a line whose `支払回数` is no number. The log
  does not say which word stands there, so that bill is still refused.
- The third login met the unknown page of the first run again: after the digits
  were accepted, the form post got a page (200) with the heading `エラー`. Its
  text speaks of something `不正` and of the `通信`; the rest is not in the
  log's list of words. Up to now it came for this login only, in two runs of
  three.

A fourth requested run at 15:40 UTC stored the second card's overview and all
its bills but the older one with the unread `支払回数`. That cell holds none of
the payment words the log knows; the bill's `リボ払い` row has figures. The
third login met the same page again. With more known words the log now shows
what it says: something `不正` was detected (`検知`), the connection was cut
(`通信…遮断しました`), and one is asked to access again (`再度アクセス`). So it
is a protection of the provider, not a page the collector fails to read. What
sets it off is not known. It came in three runs of four, only for this login,
which is also always the last of the three. The run does nothing about it. That
run reported `login-unconfirmed`; since then such a page has its own code,
`access-refused`.

The daily job started on 2026-12-26 UTC with the two other logins. The owner
chose at 21:04 UTC to try the third at another time. Each login now has a job of
its own ([ADR 0165](../adr/0165-one-account-per-run.md)), 45 minutes apart, and
the third login has the first time of the day. The two new jobs were enabled on
2026-12-26 at 23:46 UTC. On 2026-12-27 UTC each of the three daily runs read its
card without an error. The third login was accepted on its first try alone; one
run does not prove what had set off the refusal.

## 2026-12-24 UTC — sign-in form and 16 months

The owner allowed looking at every provider sign-in at 14:05 UTC
(`すべてログインしてみていいよ`, "you may try signing in to all of them"). One
of the three logins was checked in the owner's Chrome, where Pateat signs in;
the public login page was then read again in a fresh browser without signing in.
The other two logins, and any J-WEST or JAL card, are still unchecked.

### Sign-in

- `https://www2.cr.mufg.jp/newsplus/` asks for the service logo first in a
  fresh browser. `https://www2.cr.mufg.jp/newsplus/?cardBrand=0011` (My Digital
  Connect) shows the form at once: `#loginFormNavi`, `POST` to
  `/newsplus/loginaction.html`, with `webId`, `webPassword` and the button
  `#submit1`.
- The button first sends the ID and password to the same address in a
  background request (`webAddAuthVFlg=1`). If the answer has an error, the page
  shows it in `#errMsgText`, clears both fields and opens nothing. Otherwise it
  opens the dialog `追加確認項目の入力` (`#addAuthPU`).
- The dialog asks for one more fact: the birth year and month as six digits
  (`webBirthDay`) or the last four digits of the registered phone number
  (`webPhoneNum`). Its button `#submit` checks that value in a second background
  request (`webAddAuthVFlg=2`), shows an error in `#errorText2`, and otherwise
  posts the dialog's own form `#loginFormNaviPU`, which signs in. Where a value
  that does not match the member is refused was not seen.
- These facts do not change per sign-in, so a stored value can answer them. No
  one-time code and no CAPTCHA appeared. How Pateat filled the dialog was not
  seen. The page also carries a large obfuscated inline script that looks like
  bot detection; its product was not identified.
- The issuer
  [announced changes](https://www.cr.mufg.jp/landing/mufgcard/passkey/index.html)
  for spring 2027, without a day. The birth fact becomes the full date in eight
  digits, and the phone digits stay valid, so a collector uses the phone digits.
  Passkeys are optional on the web, but once one is registered for a login, its
  ID and password stop working, and so would a collector that signs in with
  them. For some members the identity check at sign-in changes; the page does
  not say for whom.

### Inquiry

- `ご請求額・利用明細照会` opens a new tab through
  `/newsplus/seamless_login.html?siteCd=0002` (other codes lead to the point,
  payment method and revolving pages) and ends at
  `https://www2.mufgcard.com/inet/dy/meisaisyokai/index.html`. Opened again in
  the same session, that address loads directly.
- The two hosts have separate sessions. Signing out of NEWS+PLUS leaves the
  inquiry signed in; its own `ログアウト` leads to `/inet/dy/logout.html`.
- The overview has one card table (`カード名称`, `カード番号`), no card
  selector, and a table row each for `未確定分` and `確定分`. A one-row table
  says whether `登録型リボ「楽Ｐａｙ」` is registered (`未登録` here).
- A confirmed month opens from the link in its row, or from the month selector
  `selectdt` (values like `209602`) with the button `照会`, which posts a form
  with a hidden `tag`. A request with a `tag` of our own got the page
  `通信エラーが発生いたしました`, so months have to be opened with the page's
  own controls. Responses are Shift_JIS.

### Confirmed detail

All 16 choices of the month selector were opened. The first is the unconfirmed
month. It and the four oldest showed `YYYY年M月のご請求はございません。` in a
red box, under the heading `請求額・利用明細照会`, without a usage table. The
other eleven had a bill. In those eleven:

- `お支払日` has its own one-row table with the date.
- The usage table had one line each, after a separator row that has only the
  cardholder name. The line's amount was the month's `当月お支払合計額`.
- The payment count is the full-width `１`; `何回目` is blank.
- `摘要` spans the last three columns and held a month in full-width digits on
  every line, such as `１月分`. The page does not say what it dates.
- A second table, `ご請求明細`, splits the bill by payment method. Only its
  first row had a name, `通常払い`, and an amount; the other rows were blank.

No line with a foreign currency, an instalment, a refund or a negative amount
was seen, and no populated unconfirmed detail.

The [collector](../../services/collector-mufg-card/README.md) uses this route
([ADR 0148, amendment](../adr/0148-mufg-card.md#amendment-2026-12-24-collection)).

## 2026-12-21 UTC — My Digital Connect member inquiry

The owner approved ordinary logins and read-only Web implementations for
feasible sources at 14:27 UTC. The
[route check](https://github.com/risu729/kogane/issues/458#issuecomment-7916325955)
ran at 16:49–16:51 UTC on an established Chrome profile.

### Sign-in and scope

The [issuer's guide](https://www.cr.mufg.jp/mufgcard/support/amount/index.html)
led through `ログインする` and the Mastercard / Visa / JCB option to
`https://www2.cr.mufg.jp/newsplus/`. Cloudflare's Pateat timing recorded
a revision 3 password sign-in with no wait for the holder. Its active recipe
fills the username and password by field name and clicks once. The member
page showed `ログアウト` and `ご請求額・利用明細照会`. The latter opened
a separate inquiry tab on `www2.mufgcard.com`. The extension supplied
the sign-in. This check does not establish that a fresh Worker browser
can sign in without the holder. Previous challenges and uncertain submits
are recorded. Stop on either. No CAPTCHA appeared on this visit.

The read-only browser route remains D at cost 4. Do not follow sibling
payment or registration controls. Only the selected card's layout was
checked. Card selection, other brands, additional holders, J-WEST, JAL,
bank authentication and app access remain open. No identifiers, statements,
screenshots or session data were copied as fixtures.

### Summary and detail layouts

At `/inet/dy/meisaisyokai/index.html`, `請求額・利用明細照会` contained
a `請求額一覧` heading, a card label and a partially masked number.
The number exposes internal digits and is unsuitable as a last-four key.
Exclude the entire card table from the projection. The next table had
distinct `未確定分` and `確定分` rows. Each showed `お支払日` in Japanese
year, month and day notation and `お支払合計額` in yen. The mobile labels
repeat within the cells. Read the corresponding `dd` once. A separate
`交換可能ポイント` showed a point count. The view does not identify an
expiry lot or establish that rewards are independent of Global Point Wallet,
another card or a bank display.

The past-month control offered 14 choices. PDF and CSV controls offered
16 each, including current choices. This does not promise 16 closed bills.
The [issuer](https://faq.cr.mufg.jp/mufgcard/detail?id=2212&site=NIX1EXYK)
documents up to 15 months. No file was downloaded.

The `ご利用明細` link in the confirmed row led to
`/inet/dy/meisaisyokai/detail.html`, headed `ご利用明細の照会(確定分)`.
The `ご利用明細` table has two header rows. The first labels usage date,
merchant, payment count, instalment number, yen amount and notes.
The second has overseas merchant or city, original amount, currency and
conversion rate. A cardholder separator contained no date or amount.
A domestic row had a slash date with four-digit year, merchant, payment
count and yen amount. Distinguish this table from the charge breakdown.
The tentative link reached the same detail path with an explicit
`月のご請求はございません。` message and a month selector. No populated
tentative detail was seen.

Start with separate reported totals and exchangeable points. Keep usage
rows distinct from the payment obligation. Do not derive a debit from
a total, count a separator as usage or assign zero to missing data.
Before enabling a collector, verify the card binding, date alignment,
multiple holders, reversals, foreign and split payments, pagination and
the relationship to any aggregator records. No private endpoint replay
or account changes were attempted.

### Projection contract

[ADR 0148](../adr/0148-mufg-card.md) defines two JSON projections. Both carry
an operator-assigned card alias (`card-` and sixteen lowercase letters) and no
number, name or URL. The values below are invented.

`overview/{alias}.json` in unit `overview:{alias}`, dataset `billing-overview`:

```json
{
  "card": "card-syntheticfixture",
  "heading": "請求額・利用明細照会",
  "section": "請求額一覧",
  "headers": ["", "お支払日", "お支払合計額", "ご利用明細", "お支払方法"],
  "bills": [
    ["未確定分", "2096年3月9日", "0円"],
    ["確定分", "2096年2月9日", "2,400円"]
  ],
  "points": ["交換可能ポイント", "13ポイント"]
}
```

`points` is `null` for a card whose page names neither `交換可能ポイント` nor
`ポイント照会`.

`confirmed/{alias}/YYYY-MM.json` in unit `confirmed:{alias}:YYYY-MM`, dataset
`confirmed-usage`, where the month is that of the payment day:

```json
{
  "card": "card-syntheticfixture",
  "heading": "ご利用明細の照会(確定分)",
  "section": "ご利用明細",
  "payment": ["お支払日", "2096年2月9日"],
  "headers": [
    ["ご利用日", "ご利用店名", "支払回数", "何回目", "ご利用金額（円）", "摘要"],
    ["海外ご利用店名/海外都市名", "現地通貨額", "通貨名称", "換算レート"]
  ],
  "rows": [["2096/1/4", "架空ショップ", "１", "", "1,200", "０１月分", "", "", "", ""]]
}
```

Each row holds the ten cells of the two header rows in order. Copy a cell's
trimmed text and use `""` for a cell the row does not show. Never drop text
from the notes or overseas cells: the reader refuses a month with any overseas
text, or with a note that is neither blank nor a month label such as `０１月分`.
An amount can have a `-` in front.
Leave out only the cardholder separator.

`unconfirmed/{alias}/YYYY-MM.json` in unit `unconfirmed:{alias}:YYYY-MM`,
dataset `unconfirmed-usage`, is the same for the month whose bill is not
confirmed yet. Only its heading differs: `ご利用明細の照会(未確定分)`.

A table without the payment count has eight cells for each line. Leave out its
column `ご利用者` and its last line, the sum:

```json
{
  "headers": [
    ["ご利用日", "ご利用店名", "ご利用金額（円）", "摘要"],
    ["海外ご利用店名/海外都市名", "現地通貨額", "通貨名称", "換算レート"]
  ],
  "rows": [["2096/01/04", "架空ショップ", "1,200", "", "", "", "", ""]]
}
```

## 2026-08-26 UTC — public research

## 1. Scope and prohibitions

This record covers cards issued/operated by 三菱UFJニコス (Mitsubishi UFJ NICOS)
whose card face or official guidance establishes `My Digital Connect` (MDC).
Bank account 三菱UFJダイレクト (MUFG Direct), JCB-issued cards' MyJCB,
NICOS-brand Net Branch are separate authentication/data sources.

Inventory candidates follow. Do not identify products unverified in inventory as
user-held cards based only on public information.

| Inventory candidate                     | Candidate authoritative billing/usage statements | Candidate authoritative rewards         | Live checks                                                 |
| --------------------------------------- | ------------------------------------------------ | --------------------------------------- | ----------------------------------------------------------- |
| 三菱UFJカード (MUFG Card)               | MDC                                              | MDC グローバルポイント (Global Points)  | Card brand/MDC mark/per-card login IDs                      |
| JALカード (JAL Card, MUFG-issued)       | MDC                                              | JMB (miles absent from card statements) | Visa / Mastercard / TOKYU POINT ClubQ etc., issuer/MDC mark |
| J-WESTカード (J-WEST Card, MUFG-issued) | MDC                                              | WESTER                                  | Visa/Mastercard; JCB uses MyJCB, out of scope               |

JAL/J-WEST authoritative billing/rewards differ. MDC billing does not fully
replace JMB miles/WESTER points.

Allowed: existing displays/confirmed-pending statements/points
inquiries/existing PDF-CSV retrieval, read-only observation on user-controlled
devices/accounts. No payment method changes, あとdeリボ (later revolving
conversion)/installments, early repayment, cash advances/card loans, limit
changes, points exchanges, card/additional card applications, registered
information changes, WEB statement/3-D Secure registration-removal. Keep
account/card/member numbers, names, birth year-month, phone/email,
cookies/tokens, actual balances/bills out of
artifacts/logs/HARs/screenshots/commits. No security-control bypass.

## 2. Methods and strength of evidence

- Prioritized official Mitsubishi UFJ NICOS/JAL Card/JR West pages/FAQs/app
  store listings.
- Used December 2025 old-service integration pages to distinguish old DC/MUFG
  Card WEB services from MDC.
- Searched public GitHub code by current hosts/app packages/service names.
- Sent HEAD requests to logged-out public URLs on 2026-08-26, observing only
  CDN/WAF response headers; no login/challenge triggering/load tests.
- No authenticated screens/actual CSV-PDF/app traffic/APKs obtained. Screen
  descriptions limited to official guides, transport to next-stage verification
  plans; separate hypotheses from facts.

## 3. Official surfaces and card identification

### 3.1 My Digital Connect and old services

Established facts:

- [MDC eligibility FAQ](https://faq.cr.mufg.jp/mufgcard/detail?id=383) covers
  old MUFG/DC cards with MDC marks, including affiliated cards.
  Company-settlement corporate cards/some ETC-only cards excluded.
- [DC Web integration](https://www.integration.cr.mufg.jp/dccardfc/webservice/):
  old DC Web merged into MDC on 2025-12-09. Old services were customer-based
  around primary members; MDC IDs are per card, including primary/family
  members.
- [Old MUFG Card WEB integration](https://www.integration.cr.mufg.jp/mubank/webservice/):
  bank combined cash-credit cards also moved to MDC; old MUFG Direct SSO ended.
  Separate bank/MDC logins.
- [Service selection](https://www.cr.mufg.jp/member/support/webs/change/index.html):
  old MUFG/DC with MDC marks use MDC; NICOS brand uses separate Net Branch.
- [Per-card ID FAQ](https://faq.cr.mufg.jp/mufgcard/detail?id=396): cannot
  consolidate cards under one MDC ID; each needs its own. Generally IDs survive
  switching/reissuance, some products need re-registration
  ([card additions](https://faq.cr.mufg.jp/mufgcard/detail?id=221),
  [switching/reissuance](https://faq.cr.mufg.jp/mufgcard/detail?id=2421)).
- [Family FAQ](https://faq.cr.mufg.jp/mufgcard/detail?id=395): family members
  may register MDC themselves using primary member registered phone during
  registration. Official app generally personal primary members only, excluding
  family/corporate/some cards
  ([app eligibility](https://faq.cr.mufg.jp/mufgcard/detail?id=3859)).

Do not assume one account card-list retrieval. Safe inventory separately tracks
user-confirmed card display names/issuers/brands/MDC marks/primary-family
status/billing inclusion without numbers. Primary statements may aggregate
family/ETC/additional cards; use `利用者` ("user") fields for attribution only
if available, avoiding double counting separate statements.

### 3.2 Affiliated brand differences

- [J-WEST statements](https://wester.jr-odekake.net/j-west/support/meisai/):
  Visa/Mastercard MDC, JCB MyJCB; primary statements include
  family/ETC/additional usage. WESTER/MDC IDs separate.
- [J-WEST authentication](https://wester.jr-odekake.net/j-west/support/ec_secure/)
  also separates Visa-Mastercard/JCB registration.
- [JAL Card FAQ](https://jalcardfaq.jal.co.jp/--68fb5e92c8b75b4a1de3daef): JAL
  Visa/Mastercard/TOKYU POINT ClubQ statements in NICOS/MDC, family usage
  visible from primary account.
  [JAL/DC integration](https://www.integration.cr.mufg.jp/dcjalcard/) shows old
  DC Web/App → MDC.
- JAL Card
  [shopping miles guidance](https://jalcard.jal.co.jp/sp/merit/shopping.html):
  check accrued miles in MyJALCARD; card statements show no miles/points counts.

MDC Mastercard/Visa/JCB and American Express have separate official login entry
points. NICOS issuance alone does not establish shared URL/DOM/transport across
brands.

## 4. Balances, statements, export scope

MDC handles per-card billing/usage/available credit/points, not deposits.
[MDC screen guide](https://www.cr.mufg.jp/mufgcard/contact/guide/detail_inquiry/index.html)
and FAQs establish:

| Data                   | Granularity/state                   | Established fields                                                                                                     | Constraints                                                                                   |
| ---------------------- | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Confirmed billing      | Monthly bills/usage rows            | Payment date, billed amount, payment account display, user, usage date, merchant, payment classification/count, amount | Do not collect account displays/actual amounts; anonymize card-user identifiers to local keys |
| Pending                | Usage rows after sales data arrival | Usage date, merchant, payment classification, amount, etc.                                                             | Not instant; display gaps may occur between closing and confirmation                          |
| Refund/cancellation    | Negative confirmed rows etc.        | Merchant, adjustments, points adjustments                                                                              | Pending cancellation timing/original transaction machine links unverified                     |
| Installments/revolving | Rows/monthly payment breakdowns     | Current payment, total payment, fees, etc.                                                                             | PC/mobile differences; payment method changes prohibited writes                               |
| Available credit       | Current value                       | Credit limits/availability                                                                                             | Not asset balance; separately decide collection need                                          |
| Global Points          | Primary-member balances/awards      | Accrual/balances, exchange paths on supported cards                                                                    | Does not replace JMB/WESTER; exchanges are writes                                             |

[Statement reflection FAQ](https://faq.cr.mufg.jp/mufgcard/detail?id=236):
display follows merchant sales data, so timing varies. Between monthly closing
on the 15th and billing confirmation around the 21st, entries may temporarily
disappear from pending lists. Old DC `速報` ("preliminary report") corresponds
to MDC `未確定分` ("pending portion")
([post-integration FAQ](https://faq.cr.mufg.jp/mufgcard/detail?id=4537)). Rather
than overwriting pending with posted, reconcile duplicates by retrieval
datetime/state/amount/merchant/use date; do not equate disappearance with
deletion.

[Cancellation/refund FAQ](https://faq.cr.mufg.jp/mufgcard/detail?id=3616):
negative refunds/points deductions in statements.
[Installment FAQ](https://faq.cr.mufg.jp/mufgcard/detail?id=4046) shows current
payment/total/fees, recommends PC for full details. Public material alone does
not establish merchant normalization, cancellation/ original IDs, authorization
times, currency-exchange CSV columns.

### 4.1 Periods, counts, PDF/CSV

- Current
  [statement saving FAQ](https://faq.cr.mufg.jp/mufgcard/detail?id=2212&site=NIX1EXYK)/guide
  allow past 15 months PDF/CSV. Mobile PDF only, PC for CSV. Older periods
  cannot be redownloaded; local retention needed.
- [Old MUFG integration](https://www.integration.cr.mufg.jp/mubank/webservice/)
  and
  [official MDC app](https://apps.apple.com/jp/app/%EF%BD%8D%EF%BD%83%E3%82%A2%E3%83%97%E3%83%AA/id1530905195)
  say maximum 16 months. May be 16 displayed months including current versus
  past 15, but public material alone cannot establish this.
- Three above `www.integration.cr.mufg.jp` links retain content in official
  search results, but 2026-08-26 reachability checks had TLS certificate
  hostname mismatches. Treat as migration-time primary material; prefer current
  MDC FAQs/guides/live display operationally.
- Official public material insufficiently establishes rows per page, maximum
  rows, exact CSV headers/encoding, confirmed-month versus multi-month PDF/CSV
  scope. Live checks required.

Store monthly originals encrypted, indexing only file hashes/card
pseudonyms/billing months/retrieval times/ source URLs-formats. Redact account
number fragments/names etc. before ingestion or isolate originals outside app
processing areas.

## 5. Points

[Global Points terms](https://www.cr.mufg.jp/member/rule/mufgcard/globalpoint.html):
supported cards show accrual/balances on statements/MDC; post-closing changes
appear in later months. Ordinary points expire 24 months from accrual month,
Platinum etc. 36 months, owned by primary members.

Separate authoritative sources by card product:

- MUFG Card Global Points: candidate read-only MDC inquiry.
- JAL Card: MDC billing, JMB authoritative miles; infer no miles history from
  MDC.
- J-WEST Visa/Mastercard: MDC billing, WESTER points. Even when linking WESTER
  IDs, separate credentials/sources.

Points exchange/product applications/e-gift issuance are not reads, excluded
from automation.

## 6. Authentication, MFA, passkeys, and Bitwarden

### 6.1 Established facts

- MDC Web uses per-card ID/password plus birth year/month or last four
  registered-phone digits
  ([login trouble guidance](https://www.cr.mufg.jp/mufgcard/contact/unable_to_login/index.html),
  [extra verification FAQ](https://faq.cr.mufg.jp/mufgcard/detail?id=4069));
  PII/knowledge factors.
- Initial app login uses MDC ID/password/registered birth year-month
  ([initial login FAQ](https://faq.cr.mufg.jp/mufgcard/detail?id=4088));
  afterwards app passcodes/device biometrics
  ([biometrics FAQ](https://faq.cr.mufg.jp/mufgcard/detail?id=4018)).
- EMV 3-D Secure online purchases use email/SMS OTPs, replacing old ID/password
  methods since November 2024
  ([3-D Secure FAQ](https://faq.cr.mufg.jp/mufgcard/detail?id=4146)); card
  payment identity checks, not established as ordinary MDC login MFA.
- No official MDC Web/app passkey/WebAuthn support found. App biometrics
  described as local unlock, not established server passkeys.

### 6.2 Relationship with Bitwarden (separate hypotheses)

Bitwarden generally offers
[browser autofill](https://bitwarden.com/help/auto-fill-browser/),
[custom fields](https://bitwarden.com/help/custom-fields/),
[Android autofill](https://bitwarden.com/help/auto-fill-android/). These suggest
technical feasibility of MDC ID/password help and per-card URI/item separation,
not official MDC integration. Android also cannot handle custom fields.

Birth year-month/last phone digits in custom fields might help Web input, but
store PII and combine extra knowledge factors with passwords in one vault item.
This trades convenience against defensive separation; not required/default for
implementation. Even if DOM names are known, record no values in
HAR/logs/screenshots. No discovered passkeys does not prove Bitwarden
incompatibility.

Session lifetimes/refresh tokens/cookie reuse/concurrent logins/IP-device
binding/ordinary-login OTP triggers unverified.

## 7. CDN, WAF, anti-bot

Logged-out HEAD observations on 2026-08-26:

| Public entry                | Observation                                                        | Conclusions/limits                                                        |
| --------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| `www.cr.mufg.jp/mufgcard/`  | `200`, `Via: ...cloudfront.net`, `X-Cache`, `X-Amz-Cf-*`           | Public pages via Amazon CloudFront; authenticated architecture unverified |
| `faq.cr.mufg.jp/mufgcard/`  | `200`, `Server: Apache`                                            | Public FAQ response, no proof of absent WAF                               |
| `www2.cr.mufg.jp/newsplus/` | `200`, `Server: nginx`, `PHPSESSID`, `X-PUBLIS-Status`, CloudFront | Dynamic sessions/redirects; save no cookie values                         |

No Cloudflare/Akamai-specific headers observed in this scope, but CDN headers
alone do not establish WAF products or bot detection presence/absence.
Post-login origins, JS challenges, fingerprints, rate limits, device/IP
reputation unverified. No intentional challenges/CAPTCHA bypass/rate-limit
probing/header-spoofing bypass.

## 8. Roles of official app, APK, and Web

- [Official MDC app guidance](https://www.cr.mufg.jp/mufgcard/service/other/app/002/index.html)
  lists monthly payments/statements/points/available credit; adjacent payment
  changes/points exchange writes.
- Official Android links identify `jp.mufg.cr.app4`
  ([Google Play](https://play.google.com/store/apps/details?id=jp.mufg.cr.app4));
  iOS via
  [App Store](https://apps.apple.com/jp/app/%EF%BD%8D%EF%BD%83%E3%82%A2%E3%83%97%E3%83%AA/id1530905195).
  No official standalone APK found.
- PC Web provides CSV, suited to confirmed/pending/report checks. App suits
  daily inquiries/notifications/ passcode-biometric unlock but excludes
  family/corporate/some cards; official CSV still requires PC.

APK/app/JS/traffic analysis is not a non-goal. When official documents/read-only
Web observations lack transport/ fields, next stages may statically analyze
legitimate Google Play binaries on user-controlled devices and observe read-only
owner sessions dynamically. No redistributed APKs/modified
apps/pinning-attestation-CAPTCHA bypass/secret extraction-persistence/writes.

## 9. Public third-party implementations and transport/auth

GitHub code searches on 2026-08-26 for `My Digital Connect`, `jp.mufg.cr.app4`,
`www2.cr.mufg.jp/newsplus`, `mufg card scraper`, etc. identified no public
client implementing current personal MDC authentication/statements. Not proof of
nonexistence.

Discovered
[GoodLight999/otoku-checker](https://github.com/GoodLight999/otoku-checker/tree/149fd492139b7e4272ac65695bc20241b502614e)
GETs public MUFG points benefit pages with Python
`requests.Session.get`/browser-like headers and extracts HTML through
BeautifulSoup/trafilatura. Unauthenticated public content only, no personal
statements, no repository license shown. No personal-account transport/code
reuse evidence, but concrete public `www.cr.mufg.jp` HTTP-client response
example.

Established personal transport/auth remains UI/public-header evidence: TLS
Web/app, per-card IDs/passwords, extra knowledge checks, apparent session
cookies. JSON/GraphQL/form POST, endpoints, CSRF, device binding, token renewal
unverified.

### 9.1 Read-only transport discovery when information is insufficient

1. **Official Web static observation:** record logged-out public HTML/JS URLs,
   form actions, CSP, asset manifests, not authenticated URLs/secrets. Public
   source maps may indicate read-only schema names. No private-resource access
   bypass.
2. **Authenticated Web dynamic observation:** in user-controlled browser
   DevTools, only permitted statement list/detail/ PDF/CSV reads. Allowlist
   methods/origins/path templates/content-types/statuses/request-response field
   names. Redact cookies/Authorization/CSRF values/card-member
   numbers/accounts/amounts/merchants/PII before capture/storage. Secret-scan
   and manually review sanitized HARs before sharing.
3. **Official app static analysis:** legitimate APK manifests/packages/min
   SDK/network config/libraries/host-path strings/protobuf-OpenAPI-equivalent
   types. Verify signatures/binary hashes, no repository binaries. Obfuscation
   adds unknowns; removal/control bypass is not the goal.
4. **Official app dynamic observation:** only read screens on user-controlled
   devices/emulators using ordinary OS-permitted network/debug observability.
   Stop at required pinning/root-attestation/anti-tamper bypass, return to UI
   automation. Persist no tokens/PII/actual values.
5. **Reproducibility assessment:** known read endpoints are not public APIs.
   Enumerate read/write endpoints/scopes, consider one isolated read-only
   replay. Reject headless replay if renewal requires writes/OTP/resets/bypass,
   or reads/writes cannot be separated with the same credential.

This is a safe research order for transport missing from official information,
not a ban on analysis.

## 10. Read/write isolation

Minimal allowlist:

- Login/existing session checks (excluding lock/reset/re-registration)
- Per-card confirmed/pending statement lists/details
- Existing monthly PDF/CSV downloads
- Supported card points balances/award histories/available credit, only if
  needed

Denylist:

- Payment classification changes, later revolving/installment conversion, early
  repayment, payment amount changes
- Cash advances/card loans/limit-credit changes
- Points exchange/product-gift applications/campaign entries
- Card/ETC/family-additional card/insurance applications
- Name/address/phone/email/account/PIN/password/notification etc. settings
- WEB statements/3-D Secure registration-removal, ID reset, card
  reissuance/suspension

Internal APIs may allow reads/writes with one session credential. Combine
origin+path+schema allowlists, egress proxies, dry-run, response
content-type/size limits; do not rely on HTTP method. Stop without actions if
destinations show `申込` ("apply"), `変更` ("change"), `確定` ("confirm"),
`交換` ("exchange"), `借入` ("borrow"), etc.

## 11. Runtime suitability

| Runtime                 | Suitability                                                  | Reason                                                                                                                                                                                                           |
| ----------------------- | ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cloudflare Workers      | High for manual export receipt/parsing, low for direct login | [Fetch API](https://developers.cloudflare.com/workers/runtime-apis/fetch/) supports HTTP ingestion; isolates unsuitable for retaining per-card browser sessions/extra checks/download UI                         |
| Cloudflare Browser Run  | Web UI automation candidate                                  | [Browser Run](https://developers.cloudflare.com/browser-run/) offers Playwright/Puppeteer/CDP/session reuse; financial-session/PII cloud placement decisions, per-card logins, extra checks, mixed writes remain |
| Cloudflare Containers   | Headless browser/analysis worker candidate                   | [Containers](https://developers.cloudflare.com/containers/) run full filesystems/arbitrary runtimes/OCI images; need separate secret delivery/profiles/region-IP/sleep-restart/auditing designs                  |
| General OCI container   | Suitable                                                     | Reproducible Playwright/PDF-CSV parsers/sanitizers; exclude credentials/profiles from images, use short-lived secret mounts/encrypted volumes                                                                    |
| Kubernetes              | Suitable for many sources, excessive for initial MUFG alone  | CronJob/NetworkPolicy/read-only FS/Secret CSI/audits; clear per-card jobs/egress allowlists but high operations cost                                                                                             |
| User-controlled devices | Best initial live/app observation                            | Existing legitimate app/browser/manual extra verification without exporting secrets; not fully unattended                                                                                                        |

Initially manually obtain monthly CSV/PDF on user devices, pass to Workers/OCI
read-only parsers. Add user-device or isolated OCI/Browser Run browser jobs only
after Web transport isolation is proven. If only app transport has sufficient
granularity, reassess costs as UI/device automation.

## 12. Automation levels A-E and implementation cost

Use only common PR #5 definitions.

- **A**: documented/export APIs for scheduled headless use
- **B**: stable read-only internal APIs/renewable-reusable sessions
- **C**: promising headless replay after browser/app bootstrap
- **D**: full browser/device automation required
- **E**: manual capture is safe default

| Option                                        | Level       | Cost (1-5) | Assessment                                                                                                             |
| --------------------------------------------- | ----------- | ---------: | ---------------------------------------------------------------------------------------------------------------------- |
| Manual PC monthly CSV/PDF export into parsers | E           |        1-2 | Officially offered, recommended first implementation; per-card logins/file redaction may make 2                        |
| Per-card read-only MDC Web browser automation | D           |          4 | IDs/extra checks/multiple cards/state transitions/mixed writes/session-WAF unknown; CSV likely feasible                |
| Observed read endpoint bootstrap + replay     | C candidate |        4-5 | Endpoints/sessions unknown, not B; needs separated scopes/credential renewal                                           |
| Official app UI/device automation             | D           |          5 | Excludes family/some cards; device biometrics-passcodes/writes/transport-attestation unknown; do not choose before Web |

**Overall: D, cost 4. Safe initial route: E, cost 1-2.** No documented personal
API/stable observed internal read API, so not A/B. Update to C if future
static/dynamic evidence proves transport/read-write isolation.

## 13. Read-only live verification plan and stop conditions

### Phase 0: manual inventory (no secrets/numbers)

1. For each candidate check only display name/issuer/brand/MDC
   mark/primary-family status/rewards authority (MDC/JMB/WESTER).
2. Count per-card ID existence without recording IDs; check
   family/ETC/additional inclusion in primary statements, preventing duplicate
   retrieval.
3. Exclude J-WEST JCB/MyJCB, NICOS/Net Branch, MUFG bank accounts.

### Phase 1: one read-only Web verification

1. Login normally in user-controlled browser; give automation logs no
   IDs/passwords/birth year-month/last phone digits.
2. Check confirmed/pending displayed months/month selector counts/rows per
   page/pagination/users/merchants/refund negatives/installment breakdowns as
   schemas without actual values.
3. Count oldest/latest months to resolve past 15 versus maximum 16.
4. For one existing month, not dummy generation, check PDF/CSV
   controls/single-bulk scope/MIME/ filename patterns/encoding/headers/row
   limits on-device. Share no contents.
5. Before DevTools, enable Section 9.1 redaction; retain only read method/path
   templates/field names, no writes.

### Phase 2: app/transport (if Web insufficient)

1. Obtain signed Google Play `jp.mufg.cr.app4` from user devices; record only
   package/version/ signing certificates/hashes.
2. Check candidate hosts/schemas statically, separately from Phase 1 Web hosts.
3. One session of standard read-screen dynamic observation; stop if
   pinning/attestation/anti-tamper bypass needed.
4. Organize read-write endpoints/scopes/session renewal/rate responses;
   reproduce only safe reads, minimum one attempt. Do not promote to B without
   established tokens/scopes lacking write capability.

### Immediate stop

- OTP/3-D Secure, CAPTCHA, extra identity verification, ID reset, account/card
  locks, re-registration requested
- Navigation to payment/borrowing/exchange/application/change/confirmation
  submission pages, or inseparable read-write endpoints
- Need for security-control/certificate pinning/attestation/anti-tamper bypass
- Unredacted cookies/tokens/card-member-account numbers/PII/amounts/merchants in
  HAR/logs/screenshots/downloads
- 403/429/abnormal redirects-challenges/access denial/explicit terms-robots
  prohibitions/unexpected origins
- Reproduction not established idempotent reads, or method/path/schema outside
  allowlists

On stopping, no retries/other IPs/header spoofing/other-device bypass; return to
manual CSV/PDF.

## 14. Established facts, hypotheses, and unverified items

### Established facts

- MDC IDs per eligible card; family Web registration allowed, narrower app
  eligibility.
- Official confirmed/pending statements/PDF-CSV/merchants-users-payment
  classifications etc.; smartphone PDF only, PC for CSV.
- Refund negatives/installment fees-totals; pending depends on merchant sales
  data arrival.
- Ordinary Web login ID/password plus birth year-month/last phone digits; app
  passcode/biometrics after setup; 3-D Secure OTP is payment authentication.
- Public CloudFront observed; official app `jp.mufg.cr.app4`.
- JAL/J-WEST billing authority separate from miles/points authority.

### Hypotheses (verify live)

- Maximum 16 months/past 15 months may differ by current-month inclusion.
- Bitwarden can assist MDC credentials; storing extra check values weakens
  defensive separation.
- Read replay may work after browser bootstrap, but sessions/write scopes
  unverified; remains a C candidate.

### Unverified

- Owner cards/brands/primary-family-additional relationships (record no values)
- Exact CSV schemas/encoding, PDF-CSV single-month scope, pagination/row
  limits/original refund links
- Foreign currency/conversion/fee columns, merchant IDs, authorization-sales
  timestamps, stable pending IDs
- Web/app endpoints/protocols/CSRF-tokens/session lifetimes-renewal/device-IP
  binding/ordinary-login MFA
- Passkeys/WebAuthn/authenticated WAF-anti-bot/app pinning-attestation
- Current public personal MDC clients/licenses

## 15. Main official links

- [My Digital Connect](https://www.cr.mufg.jp/mufgcard/)
- [MDC eligibility](https://faq.cr.mufg.jp/mufgcard/detail?id=383)
- [Statement inquiry guide](https://www.cr.mufg.jp/mufgcard/contact/guide/detail_inquiry/index.html)
- [Statement PDF/CSV and periods](https://faq.cr.mufg.jp/mufgcard/detail?id=2212&site=NIX1EXYK)
- [Per-card MDC IDs](https://faq.cr.mufg.jp/mufgcard/detail?id=396)
- [Family MDC registration](https://faq.cr.mufg.jp/mufgcard/detail?id=395)
- [Old DC Web integration](https://www.integration.cr.mufg.jp/dccardfc/webservice/)
- [Old MUFG Card WEB integration](https://www.integration.cr.mufg.jp/mubank/webservice/)
- [MDC app](https://www.cr.mufg.jp/mufgcard/service/other/app/002/index.html)
- [J-WEST statement guidance](https://wester.jr-odekake.net/j-west/support/meisai/)
- [JAL Card statement FAQ](https://jalcardfaq.jal.co.jp/--68fb5e92c8b75b4a1de3daef)
