# ドコモSMTBネット銀行 (DOCOMO SMTB Net Bank, formerly 住信SBIネット銀行) primary research

> Dated source research and implementation notes. Earlier runtime/schedule
> claims may be superseded by later changes. See the
> [research scope](README.md), [current status](../current-status.md) and
> [schedules](../schedules.md) before using these notes as operational
> instructions.

Research date: 2026-08-26. The
[route check of 2026-12-25](#route-check-2026-12-25-utc) saw the member pages
and replaces what this page guesses about sign-in and page data.

## Conclusion

Kogane uses the bank's own website and official Android app as data sources
without an aggregator. The most realistic first implementation is **operating
the official website with Playwright to retrieve balance pages and official
CSVs**. Among public third-party implementations,
[`hirano00o/acctf`](https://github.com/hirano00o/acctf/tree/b79008d1b4ceed8eece5a24f61481a2e72216998/acctf/bank/sbi)
is closest to current screens and retrieves primary-account,
purpose-specific-account, and SBIハイブリッド預金 (SBI Hybrid Deposit) balances
and history through Playwright. However, it deletes official CSVs after
retrieval, so Kogane must not adopt it unchanged. Kogane retains CSVs and
responses as raw evidence.

Initial assessment:

| Target                                                        | Cost (1-5) | Automation feasibility | Main reason                                                                                  |
| ------------------------------------------------------------- | ---------: | ---------------------- | -------------------------------------------------------------------------------------------- |
| Current primary/purpose-specific/hybrid/yen-foreign balances  |          2 | High after login       | Existing single-page DOM implementation                                                      |
| Ordinary/SBI Hybrid deposit statements                        |          3 | High after login       | Official CSV since January 1 seven years ago, 999 per retrieval; repeat per account/currency |
| Yen/foreign time/structured deposits contract/history         |          4 | Medium                 | Product-specific screens/retention; yen-foreign time history 15 months                       |
| スマプロポイント (Smart Program Points) / dポイント (d POINT) |          4 | Medium                 | Split bank/d POINT CLUB information/retention/granularity                                    |
| Recurring runs with human input                               |          3 | Medium-high            | Easier stability with manual スマート認証NEO (Smart Authentication NEO) approval             |
| Fully unattended cloud                                        |          5 | Low-medium             | Binding/FIDO/approval/lifetimes/Akamai unverified                                            |

Implementation looks feasible, but
**safe session reuse is the main risk, rather than balance/history retrieval**.
Do not target direct internal APIs/fully unattended cloud first.

## Research scope and safety boundaries

- Only personal account listed in existing inventory as 住信SBIネット銀行
  (Sumishin SBI Net Bank, DOCOMO SMTB Net Bank).
- Primary/purpose-specific/SBI Hybrid/yen-foreign/structured deposits/points.
- Exclude SBI証券 (SBI Securities), SBI新生銀行 (SBI Shinsei Bank), NEOBANK
  partner branches, corporate services.
- Official Web/app sources, no Money Forward/other aggregators.
- No login/transfers/account transfers/points linking/settings changes during
  research.
- No secrets/account numbers/usernames/personal names/balances retrieved/stored.

The products considered here are the main account, purpose-specific accounts,
SBI Hybrid deposits, yen time and structured deposits, foreign currency deposits
and points.

## Current name

On August 3, 2026, the company name changed to
**株式会社ドコモSMTBネット銀行 (DOCOMO SMTB Net Bank, Inc.)**. The
personal-service brand is **ドコモの銀行 (DOCOMO's bank)**. Sumishin SBI Net
Bank is the former company name; old screen and app labels may remain during the
transition.

Evidence:

- [DOCOMO SMTB renaming](https://www.netbk.co.jp/contents/lp/ci/)
- [Company profile](https://tneobank.netbk.co.jp/contents/company/about/organization/)
- [New service brand announcement](https://www.netbk.co.jp/contents/company/press/2026/0709_006011.html)

Use the new company name as the canonical name in implementations, screens, and
schemas, retaining the old name as an alias. The filename `sumishin-sbi-bank.md`
follows the existing research task's specification.

## Official entry points

| Entry                                                                                                     | Purpose                                          | Automation role                                 |
| --------------------------------------------------------------------------------------------------------- | ------------------------------------------------ | ----------------------------------------------- |
| [Official Web](https://www.netbk.co.jp/contents/)                                                         | Balances/statements/products/points              | First candidate; long history/CSV-PDF           |
| [Official Android (Play, `jp.co.netbk`)](https://play.google.com/store/apps/details?id=jp.co.netbk&hl=ja) | Balances/statements/biometrics-FIDO/PC approvals | Authenticator/research; defer direct automation |
| [Official app guidance](https://www.netbk.co.jp/contents/lineup/sp-app/netbk/)                            | Features/distribution                            | Bank officially directs to Play/App Store       |
| Official partner API                                                                                      | Balances/statements etc.                         | Not public personal APIs, reject                |

Since 2016, the bank has offered balance and deposit/withdrawal statement read
APIs to **partners**, such as electronic payment service providers. However, no
public documentation, self-service client registration, or tokens individuals
can issue for their own accounts were found. This is not a route for the present
implementation, which avoids aggregators.

- [Electronic payment service provider cooperation](https://www.netbk.co.jp/contents/company/sitepolicy/api-policy/)
- [API launch/official Money Forward linking](https://www.netbk.co.jp/contents/company/press/2016/corp_news_20160325.html)

## Available data

### Balances/account structure

The official website's balance inquiry shows balances for each primary and
purpose-specific account. Official app guidance also explicitly lists balances
and statements for ordinary yen deposits, purpose-specific accounts, ordinary
foreign-currency deposits, and SBI Hybrid Deposit as major features.

Purpose-specific accounts are deposit-only categories separate from the primary
account, with up to 10 in simultaneous use. They can hold ordinary yen deposits,
yen time deposits, ordinary foreign-currency deposits, and foreign-currency time
deposits. They have no account number for external transfers and cannot be used
for direct ATM or bank-transfer deposits/withdrawals. Account names may be
personal information, so encrypt them in raw evidence and exclude them from
logs.

SBI Hybrid Deposit is a yen deposit reflected in SBI Securities buying power,
but its balances and deposit/withdrawal statements are available from the bank's
official website. This research does not use SBI Securities screens or APIs.

Evidence:

- [Ordinary yen balances/statements](https://www.netbk.co.jp/contents/lineup/yen/futsu/)
- [Purpose-specific accounts](https://www.netbk.co.jp/wpl/NBGate/i900500CT/PD/shouhin_moku_01)
- [Maximum 10](https://help.netbk.co.jp/faq_detail.html?id=839)
- [Official app](https://www.netbk.co.jp/contents/lineup/sp-app/netbk/)

### Ordinary/SBI Hybrid deposit statements

| Item                        | Official specification                                                           |
| --------------------------- | -------------------------------------------------------------------------------- |
| Scope                       | Primary/purpose-specific yen-foreign ordinary, SBI Hybrid                        |
| Web retention               | Since January 1 seven years ago                                                  |
| Formats                     | Screens/CSV/PDF                                                                  |
| CSV/PDF per-operation limit | 999; narrow periods if exceeded                                                  |
| Main fields                 | Date/contents/outflow/inflow/post-balance/memo from official screen-CSV examples |
| Lost cases                  | Closed purpose-specific/suspended Hybrid not displayed                           |

Older periods require paid statement applications. Initially retrieve all
available history by account/currency/ period, then incremental; automatically
shorten windows beyond 999. Expected Shift_JIS from examples/implementations, so
save raw bytes before derived UTF-8.

Evidence:

- [Statement periods](https://help.netbk.co.jp/faq_detail.html?id=831)
- [CSV/PDF maximum 999](https://help.netbk.co.jp/faq_detail.html?id=834)
- [Statement improvements](https://www.netbk.co.jp/contents/company/info/2021/mg_notice_211210_info.html)
- [Statement redesign](https://www.netbk.co.jp/contents/company/info/2024/0612_002662.html)
- [Closed purpose-specific history unavailable](https://help.netbk.co.jp/faq_detail.html?category=87&id=848&page=1)

### Yen/foreign time/structured deposits

Ordinary-deposit statements alone cannot reconstruct contract-level information.
Treat each product's balances and transaction history as a separate collector.

| Target               | Granularity                                                                                  | Period/count                                       | Assessment                                     |
| -------------------- | -------------------------------------------------------------------------------------------- | -------------------------------------------------- | ---------------------------------------------- |
| Yen time             | Account names/dates/contents/amounts etc.                                                    | History 15 months                                  | Early monthly retention needed                 |
| Foreign time history | Dates/contracts/currencies-periods/new-renewed-matured-cancelled/principal etc.              | 15 months                                          | Per contract; maturity handling changes absent |
| Foreign time orders  | Acceptance numbers-datetimes/currencies-periods/order methods-amounts-rates/execution/status | Since January 1 seven years ago, 200 per operation | Longer, different semantics                    |
| Structured deposits  | Separate balances/history screens                                                            | Public periods/counts unknown                      | Live checks                                    |

Evidence:

- [Yen time](https://www.netbk.co.jp/contents/lineup/yen/teiki/)
- [Yen time history 15 months](https://help.netbk.co.jp/faq_detail.html?id=5792)
- [Foreign time history](https://help.netbk.co.jp/faq_detail.html?id=5467)
- [Foreign time orders](https://help.netbk.co.jp/faq_detail.html?id=5465)
- [Structured balances](https://www.netbk.co.jp/contents/pages/wpl050302/i050302CT/DI05030200?CallerScreen=2)

## Multiple points routes/tradeoffs

dアカウント (d ACCOUNT) linking launched on August 20, 2026. Linking is
optional; after linking, Smart Program rewards and similar benefits are awarded
as d POINT. Existing Smart Program Points exchanged for d POINT cannot be
converted back. However,
**d ACCOUNT linking itself can be revoked and linked again**. The existing
sheet's phrase `連携は不可逆` ("linking is irreversible") is more accurately
read as "exchanging Smart Program Points for d POINT is irreversible". Never
change linking status for Kogane research or collection.

| Route                          | Available                                          | History/expiry                                                                                                                                 | Automation tradeoff                                                       |
| ------------------------------ | -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Bank home/points history       | Held points/ordinary-limited labels/nearest expiry | Retention unpublished; unlinked ordinary expires March-end second fiscal year after award month, limited per award; nearest expiry up to three | Simplest bank-session-only; live periods/fields needed                    |
| d-linked bank screen           | d balances/bank-derived points                     | Bank retention unknown                                                                                                                         | Snapshots, may omit other origins                                         |
| dポイントクラブ (d POINT CLUB) | All d accrual/use                                  | Up to 13 months including current; reflection/use dates/per-transaction expiry                                                                 | Most granular, separate login/mixed origins; description-ID deduplication |

When d ACCOUNT is linked, save bank-screen evidence of bank-origin point status
separately from d POINT CLUB's final ledger for the shared points account. Do
not sum the same award twice. Candidate reconciliation keys are `provider`,
`source_description`, `use_date`, `reflected_at`, `expires_at`, `amount`,
`limited`. Check on the actual screen whether an official unique ID is provided.

Evidence:

- [d linking launch](https://www.netbk.co.jp/contents/company/press/2026/0820_006233.html)
- [Unlink/relink, irreversible exchange](https://www.netbk.co.jp/contents/lineup/daccount/)
- [Bank points/expiry](https://www.netbk.co.jp/contents/lineup/smartprogram/point/)
- [d history up to 13 months](https://dpoint.docomo.ne.jp/static/guide/faq/PointHyouji/PointHyouji01/)
- [d history fields](https://dpoint.docomo.ne.jp/guide/faq/PointHyouji/PointHyouji03.html)

## Authentication

### Established

- Same username/Web login password for Web/app.
- Smart Authentication NEO registers one smartphone, FIDO-compliant.
- Registration requires the phone number registered with the bank to match the
  device's phone number, and SMS or phone-call verification.
- Biometrics/six-digit PIN for app login/approval.
- Enabling PC/browser login approval requires registered-phone approval.
- Final approval for PC transfers and similar transactions moves from the
  authentication-number table to app approval, except after a
  [passkey sign-in](#what-each-sign-in-may-do). Read collectors do not navigate
  to transaction screens.
- Public login JS SPA has same-site `api.`/`authn.` bases,
  `/auth/v1/request/authentication` etc., JSON headers; internal APIs
  established, private/unguaranteed.

Evidence:

- [Smart Authentication NEO](https://www.netbk.co.jp/contents/lineup/smartauth-neo/)
- [Registration](https://www.netbk.co.jp/contents/lineup/smartauth-neo/register/)
- [PC use](https://www.netbk.co.jp/contents/lineup/smartauth-neo/pc/)
- [QR login](https://www.netbk.co.jp/contents/lineup/smartauth-neo/qrcode-login/)
- [Official app](https://www.netbk.co.jp/contents/lineup/sp-app/netbk/)

### Unverified

- Server authenticated JSESSIONID lifetimes/idle timeout/reuse conditions.
- Whether the login state survives a browser profile restart.
- Whether every collector start needs an approval on the held account with login
  approval turned on.
- Extra authentication for bank points when d-linked.

Anonymous `AWSALB`/`AWSALBCORS` (seven days), `JSESSIONID` (no persistent
expiry) do not establish authenticated lifetime; cookie expiry alone does not
prove validity.

## Akamai / anti-bot

### Established facts

- `www.netbk.co.jp`/`help.netbk.co.jp` DNS to `*.akamaiedge.net`.
- Anonymous HEAD/GET on 2026-08-26: `AKAMAI: <edge IP>`.
- `Server: Apache`, load-balancer `AWSALB`/`AWSALBCORS`.
- Ordinary and `HeadlessChrome` UAs both anonymous login GET 200, no
  CAPTCHA/Access Denied.
- No anonymous `_abck`, `bm_sz`, `ak_bmsc` observed.

**Use of Akamai edge/CDN is established**. However, Akamai Bot Manager, Account
Protector, and additional login-POST-only rules are unconfirmed. Successful
public GETs do not prove authentication automation works. Login testing belongs
in a separate PR, at low frequency with human assistance and explicit success
criteria.

## Android APK and static analysis

The official Android app is listed on Google Play as `jp.co.netbk`, updated
2026-07-24, with over 1 million downloads. The officially supported OS is
Android 8.0 or later. The bank directs users to Google Play; no standalone APK
download was found on the official site.

- [Google Play](https://play.google.com/store/apps/details?id=jp.co.netbk&hl=ja)
- [Official installation](https://www.netbk.co.jp/contents/lineup/sp-app/netbk/install.html)
- [Supported OS](https://www.netbk.co.jp/contents/lineup/sp-app/os-version.html)

Static analysis useful for:

- API hosts/paths/JSON-Protocol Buffer/app User-Agent.
- FIDO/Smart Authentication NEO/device keys/pinning/Play Integrity-modification
  detection.
- Shared Web APIs versus app-specific balances/statements.
- App-only points/foreign screens/endpoints/retention.

The public Web bundle already establishes internal APIs, and balance/CSV
implementation references exist. APK analysis is therefore phase 2. Obtain split
APKs from the user's device or legitimate Play distribution and record signing
certificates and hashes. Do not use third-party APK mirrors as trusted sources.
Do not clone device bindings or bypass authentication.

## Route check, 2026-12-25 UTC

Between 06:37 and 07:00 UTC an agent opened the member pages in the owner's own
Chrome, after the owner had read and ticked the notice that stopped the
[check of 2026-12-24](../new-collector-feasibility.md#member-sign-ins-2026-12-24-utc).
Only field names and shapes were recorded. No setting was changed, nothing was
ordered, and no file was downloaded.

### Sign-in

The login page (`/contents/pages/wpl010101E/i010101CT/DI01010240`) asks for the
user name and offers `パスキーでログイン` ("sign in with a passkey"), which
needs no user name. In the owner's Chrome the owner's password manager answered
the passkey, twice, without a one-time code, a CAPTCHA or an approval on the
phone. No notice came between the sign-in and the home page any more. The page
also calls `doAutoFilLogin` by itself when it opens, which suggests that a
browser can offer the passkey without a press. The user name and password form
was not used.

From Cloudflare's Browser Rendering API, without signing in, the site's own page
and script loaded. The API host answered the balance and statement addresses
with the same JSON refusal (403, code `10002`) that a call without the page's
own headers got in the signed-in Chrome, not with an Akamai block page. A cloud
session got 403 for every file it tried. What happened with the passkey is
[below](#further-check-after-the-passkey).

### Pages and their data

The pages are an Angular application. Each page below except the debit card page
loads its data as JSON from `https://api.www.netbk.co.jp/web/`, with nearly all
values as text. Every answer seen has the customer number in
`params.customerNumber` and the time of the answer in `params.transactionDate`.

| Page (`/contents/pages/…`) | Request | Content |
| --- | --- | --- |
| Balances `wpl020101A/i020101CT/DI02010105` | GET `wpl020101A/v1/doInit` | One list for each kind of product, see below |
| Statement `wpl020201/i020201CT/DI02020100` | GET `wpl020201/v1/doMonthlyShow` | One month of one account and currency |
| Statement search `wpl020201C/i020201CT/DI02020150` | GET `wpl020201/v2/doShow` | A chosen period, in months |
| Points `wpl021103/i021103CT/DI02110300?CallerScreen=2` | POST `wpl021103/v1/doShow` | Point balances and history |
| Debit card `wpl020810/i020810CT/DI02081000?CallerScreen=2` | On the older `/wpl/NBGate/` address | Debit card use by month; its data was not looked at |

- **Balances.** `mainAccountData` has one row per product and currency of the
  main account, with `pdName`, `bal`, `payableBal`, `crncyCode`, `exRate`,
  `excgToYen`, `unsettledAmt`, `acctType`, `busCode`, `pdType` and
  `finalTransDate`. Each other product has a list of its own: `prpsAccountData`
  (purpose-specific accounts), `etradeSettleAcctBalData` (SBI Hybrid deposit),
  `yenOrdinaryBalData`, `yenTermDepositBalData`, `yenStructureDepositBalData`,
  `otherOrdinaryBalData` and `otherTermDepositBalData` (foreign currency) and
  `loanData`. `yenOrdinaryBalData` repeats the yen of the accounts by product,
  so the two lists must not be added. The securities lists (`etrade…`,
  `kabushiki…`, `toushi…`) belong to SBI Securities.
- **Statement.** The page opens with the current month; `前の月` ("previous
  month") goes back twelve more, 13 months in all. Each row of `sbji020201Tr01`
  has a 24-digit `irideDetailNo`, `dpstWthdrwlDate` (`YYYYMMDD`), `sumry` (the
  text), `depositAmount`, `withdrawalAmount`, `balance` after the row,
  `sumryCode`, `ediData`, `memoOutput`, `invoiceFlg`, `accountBalance` and
  `billTypeAbbreviated`. Beside the rows the answer has `accountBalance`,
  `nefssErrFlag` and `neoBankCode`. The request names the month and the account:
  `dspYearMonth=YYYYMM`, `crncyCode` (`01` is yen), `acctBusPdCode` (`0101001`
  is the main account's yen ordinary deposit), `scStartKey` and `procMethod=2`.
  The month shown when the page opens comes from `wpl020201/v2/doInit` instead;
  going back and forward once asks for it with `doMonthlyShow`.
  Early in January 2027 the page probably still opened with December. In the
  run of 2027-01-01 07:40 JST the wait for December after the first `前の月`
  ended without an answer, and no month was read. The run of the next day read
  none either, with a browser in Japan time, so the browser's clock does not
  explain that one. The Worker now takes the month of the request after the
  first `前の月` to tell which month the page opened with. It reads the months
  up to that one, and only the newer ones fail. The trace count
  `opened-months-late` says how many. How long the page stays on an old month,
  and whether other months begin like this, is not known.
  `ttlNumOfTransDtl` is the number of rows and `scStartKey` looks like the key
  of a further page; paging is unverified. Two months asked for at the same
  moment made the page report a client error, so months have to be read one
  after another. On 2026-12-25 the number was noted as 20 digits. On 2026-12-26
  every row had 24, and the numbers stayed the same after a new sign-in. The
  reader takes only 24: a number of another length would list a known row a
  second time, so compare the numbers before accepting one.
- **Debit card.** A purchase is also a statement row, `デビット` and six digits
  by the title of the bank's
  [help entry 6929](https://help.netbk.co.jp/faq_detail.html?id=6929&page=1)
  (seen in a search result on 2026-12-26; the site answered 403 to this
  environment). The usage check `debit-card` looks for such rows.
- **Statement search.** Periods are the last 100 rows, this or last month, this
  or last year, or two dates. The rows have the same fields, grouped by month
  in `sbji020201Tr02ByMon`. The same page offers CSV and PDF. The seven years
  the bank [promises](#ordinarysbi-hybrid-deposit-statements) were not walked.
- **Currencies.** The statement page lists yen and foreign currencies for the
  main account; an entry there is not evidence of a holding.
- **Points.** `totalPoint`, `usuallyPointBalance`, `limitPointBalance`, a list
  `expirationBalanceInfo` for the expiries and `pointDetailInfo` for the
  history, with paging. The page shows three years. The field names inside the
  two lists are still to be recorded. `docomoPointStatus` says whether a d
  ACCOUNT is linked.

The reads used GET or, for the points, a POST that only carries the period.
Transfers and orders have pages of their own.

What else the pages do, seen on 2026-12-25 after a sign-in and in their scripts:

- The statement page also loads `GET wpl020201/v1/doShowMonthlyChart` when it
  opens. Its script can also write and download: `POST
  wpl020201/v2/doDecideMemoEdit` (a memo), `POST wpl020201/v1/doSetDebit`,
  `doCSVDownload`, `doPDFDownload` and `doInvoice`.
- The point address can lead to `wpl021103B/i021103CT/DI02110310`.
- The pages report their opening and their errors to the older gateway,
  `/wpl/NBGate/p900517CT` and `/wpl/NBGate`, and ask it for the time
  (`i900302CT`). A failed report is an error that is reported again.
- The login page calls `POST web/login/v1/doAutoFilLogin` by itself when it is
  ready and then offers the passkey beside its form. A press of
  `パスキーでログイン` calls `POST web/login/v1/doPasskeyLogin`, and its answer
  is followed by the passkey request (`rpId` `netbk.co.jp`, an empty list of
  passkeys). Seen on 2026-12-25 from Browser Rendering without signing in. A
  press before the first call is lost, and the page reports an error to its
  server; the first production run ended that way. The signature goes to
  `POST https://api.www.netbk.co.jp/wg/v1/auth/login/fido2/start`.

### Proposed route

One browser session in Browser Run signs in with the passkey, opens the balance,
statement and point pages and keeps the JSON the pages themselves receive. It
calls no API on its own. The official CSV is not planned: the JSON has the
statement rows and a row number. The two were not compared.

This replaces the CSV-first, local-browser-first order recommended elsewhere on
this page. On 2026-12-25 at 06:59 UTC (15:59 JST) the owner chose an own
collector Worker that signs in with the passkey. What a passkey session may do
beyond reading was found later the same day; the owner then chose the passkey
again, see below. The
[Worker](../../services/collector-sumishin-sbi-bank/README.md) asks Recludat
for the signature. Its first production run, on 2026-12-25 at 18:29 UTC, ended
before that, and the second one at 20:17 UTC ended at
[a further check](#further-check-after-the-passkey).

### Further check after the passkey

On 2026-12-25 at 20:17 UTC the bank took the signature from Browser Run. The
page then started a further check, and the home page did not open within 90
seconds. Nothing was read.

- The trace: `fido2/start` answered 299, then an authorization round over
  `authz.netbk.co.jp` and `authn.www.netbk.co.jp` ended at
  `wg/v1/auth/login/authcode/callback` with 200. The page then called
  `POST web/login/v1/doTelCertification`, which answered 299, and a second round
  stopped after `auth/v2/notify/authenticationResult`.
- The login page's script calls `doTelCertification` only when the answer to the
  signature has `telAuthKbn` `1`. The run did not record whether a dialog opened
  or which one.
- Read in that script on 2026-12-26, without a sign-in: the bank's answer names
  the check by a number (`flg`). For `3` the page asks for the check at once and
  opens `認証コードの入力`, which takes six characters and has the button
  `送信`. After an SMS this dialog says `…にメッセージを送信しました。`; after a
  call it does not. For `4` the page opens `電話着信認証` first: the member
  picks a registered number (`この番号で着信する`), and the code dialog follows.
  Other numbers open a dialog that wants the transaction password, the card's
  PIN or the number table before the SMS (`SMS認証`) or the call.
- The bank [says](https://www.netbk.co.jp/contents/security/measures/mail.html)
  that it judges by cookies and IP address whether a sign-in comes from an
  unusual environment. A browser without its earlier cookies counts as one, and
  so does an IP address that changes. Every Browser Run session starts without
  cookies. That this judgement causes the further check is likely and not
  proven.
- On 2026-12-26 at 10:15 UTC a third run met the check again and recorded its
  kind: `call`, the dialog `電話着信認証`. It pressed nothing, so the bank made
  no call, and no SMS came.
- A browser that has the cookies of one that passed the check did not meet it
  again, seconds later and eight hours later (the results below).

The Worker does not answer the check. The owner decided on 2026-12-26 at 08:52
UTC to try the daily run: the check is answered once, the browser's cookies are
kept encrypted for the next runs, and the attempt ends if the bank asks every
time. A code that comes by SMS is to be read automatically, an exception the
owner made here to the rule that the owner enters such codes. The bank asks for
a call, so that exception has no use here.

The trial came before any storage: in one requested run
[the owner passed the check by hand](../../services/collector-sumishin-sbi-bank/README.md#the-owners-check),
and the same run then signed in from a second browser with the first one's
cookies. Browser Run gave each of four sessions, 12 seconds apart, another IP
address on 2026-12-26, so the second browser comes from another address, as the
next day's would. If the bank asks again, the attempt ends and nothing is
stored. If it does not, the cookies get an encrypted store, which needs a key
and one more check by the owner. Only the daily runs after that can show whether
the bank also trusts the browser the next day.

**Result, 2026-12-26 12:00 UTC: the bank did not ask again.** The owner passed
the call dialog in the first browser. The run read the three pages and closed it
with cookies that last more than 25 hours. The second browser signed in with
them nine seconds later and reached the home page without a check
(`again: home`). So the cookies are now kept encrypted between the runs
([ADR 0164](../adr/0164-encrypted-browser-cookies.md)), and the second sign-in
is gone.

**First daily run, 2026-12-26 22:40 UTC: no check.** The owner passed the call
once more at 14:50 UTC, and that run stored its cookies. The daily run eight
hours later signed in with them, went from `authcode/callback` straight to the
home page and read the three pages. How long the bank keeps trusting the browser
is still open. A run that meets the check ends as `verification-required`.

The six sign-ins recorded on 2026-12-25 and 26 used the same addresses after the
signature. Four of them reached the home page, and two ended at the check:

| Address | Method |
| --- | --- |
| `api.www.netbk.co.jp/wg/v1/auth/login/fido2/start` | POST |
| `authz.netbk.co.jp/api/connect/v1/authz` | GET |
| `authn.www.netbk.co.jp/auth/v1/request/authentication` | GET |
| `authn.www.netbk.co.jp/auth/v2/notify/authenticationResult` | POST |
| `authz.netbk.co.jp/api/cn10_web/v1/callback` | GET |
| `api.www.netbk.co.jp/wg/v1/auth/login/authcode/callback` | GET |
| Only with the check: `api.www.netbk.co.jp/web/login/v1/doTelCertification` | POST |
| Only with the check: `api.www.netbk.co.jp/web/auth/callback` | GET |

With the check, the round over `authz` and `authn` runs a second time after
`doTelCertification`, and ends at `web/auth/callback`.

### What each sign-in may do

Read on the bank's public pages on 2026-12-25, without signing in.

| Browser sign-in | At the sign-in | At a transaction |
| --- | --- | --- |
| Passkey | The passkey only | [No transaction password and no further check](https://www.netbk.co.jp/contents/lineup/smartauth-neo/passkey/) |
| User name and login password, which [stay usable after a passkey is registered](https://help.netbk.co.jp/faq_detail.html?id=7958) | An approval in the bank's app when [login approval](https://www.netbk.co.jp/contents/lineup/smartauth-neo/approval-setup/) is on. Whether another check can follow is not stated | [An approval in the bank's app](https://www.netbk.co.jp/contents/lineup/smartauth-neo/deal-approval/), or [the number table](https://www.netbk.co.jp/contents/lineup/smartauth-neo/pc/) when the app is not registered; the [transaction password](https://help.netbk.co.jp/faq_detail.html?id=1079) is a second password |

- **A passkey session is more than a right to read.** By the bank's own words,
  whoever holds it can also move money. No transaction was tried. The pages read
  name no passkey or session that can only read.
- **The password sign-in is the weaker right**, because transactions keep their
  own approval. With login approval on, somebody has to approve every sign-in,
  so it cannot run on a schedule. With it off, the pages read name no other
  step, but none was tried, and turning it off makes the account weaker against
  everyone. That the password opens the same balance, statement and point pages
  is expected and was not tried.
- The QR sign-in listed under [Authentication](#authentication) needs the phone
  each time.

**Decision (owner, 2026-12-25 13:00 UTC, 22:00 JST): collect daily with the
passkey**, knowing that the same sign-in can also make transfers without a
further check. The other two options were reading only when somebody approves
the sign-in, and no direct collection. The Worker therefore has to limit itself
to reading; the bank does not.

[ADR 0161](../adr/0161-sumishin-sbi-bank-deposit.md) defines the readers of the
main account's yen deposit and its statement.

## Third-party client code review

| Implementation                                                                                                                                   | Updates/method                            | Bank support                                                                                              | Kogane assessment                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------- | --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| [`hirano00o/acctf`](https://github.com/hirano00o/acctf/tree/b79008d1b4ceed8eece5a24f61481a2e72216998)                                            | 2026-05, Python/Playwright                | Official login/DOM balances, primary-Hybrid-purpose history official CSV, since January 1 seven years ago | Strongest reference; `os.remove` CSV/temp dirs after reading, cannot adopt unchanged for raw evidence |
| [`t-bucchi/accagg`](https://github.com/t-bucchi/accagg/blob/3bb5786a84387795ffaa1bdd4f0ab7d22bb72708/accagg/bank/sbinetbank.py)                  | Last 2020, Selenium Firefox/BeautifulSoup | Ordinary including purpose/time DOM pagination                                                            | Models/navigation reference; old-name title/old APIs-selectors, not executable reuse                  |
| [`shinichy/get_statement`](https://github.com/shinichy/get_statement/blob/6f9730162d72eb9d14fa950767fdbcc8836676c1/get_statement.py)             | Last 2018, Selenium Chrome                | `get_sbi_history` old NBGate/fixed CSV                                                                    | Historical endpoints-selectors, no parsing/raw retention/reuse                                        |
| [`azuki774/myscrapers`](https://github.com/azuki774/myscrapers/tree/e58339122eef9273fb2566f0a867057d3219b2f6)                                    | 2026-08                                   | `sbi` is securities, Money Forward aggregator                                                             | Reject for bank, do not confuse names                                                                 |
| [`kuroro-31/stock-ai-api`](https://github.com/kuroro-31/stock-ai-api/blob/661c60d4669f253e855e150c46ab3d2659f8b30c/components/sbi/bank/login.py) | 2023, Selenium                            | Login helper only, no balances/history                                                                    | Little added value                                                                                    |

Within the GitHub code search of Python implementations referencing
`www.netbk.co.jp`, no other current HTTP-only bank client was found. `acctf`
operates official screens in a browser and downloads CSVs without directly
calling internal APIs. This fits the policy of using official sites directly as
data sources.

## Recommended implementation

### Phase 1: official Web + CSV

1. Local visible Playwright persistent profile login.
2. User handles NEO approval if required; Kogane does not automate approval.
3. Save authenticated balances, normalize primary/purpose/Hybrid/yen-foreign.
4. Switch accounts/currencies, split earliest available through today into CSV
   periods.
5. Save raw bytes/retrieval times/screens/account types/currencies/start-end
   dates/hashes.
6. Normalize official CSV events, do not delete CSV.
7. Gradually add yen-foreign time/structured/points as separate endpoint-screen
   collectors.

Allowlist all provider operations to read screens and prohibit navigation to
transfers, account transfers, cancellations, settings, or d ACCOUNT linking.
Record and reject URLs/control IDs and HTTP methods as well as button names.

### Phase 2: restricted internal API use

Trace normal Playwright read operations to identify same-site APIs used for
balance and statement display. Promote a display API to a collector only if
same-origin `fetch` in the session reproduces the results and raw responses have
at least CSV granularity. Do not reimplement login/authentication APIs, bypass
FIDO, or use mutation APIs.

### Failure rules

- Stop 401/403/login return/Akamai challenges/awaiting approval.
- No automated password retry.
- Do not discard sessions/already collected raw evidence.
- No automatic workarounds beyond shortening retrieval periods.

## Runtime suitability

| Platform                            | Suitability         | Assessment                                                                                           |
| ----------------------------------- | ------------------- | ---------------------------------------------------------------------------------------------------- |
| Local Windows/macOS visible browser | Best initial        | Easy real-device NEO/manual intervention; establish reproducibility                                  |
| OCI / Kubernetes CronJob            | Good phase 2 onward | Full Chromium/persistent volumes/fixed NAT/encrypted profiles/CSV; approval/cloud Akamai need checks |
| Cloudflare Containers               | Conditional         | Full Linux/browser better than Workers, still need Akamai/profiles/phone approval/download checks    |
| Cloudflare Browser Run              | PoC                 | CDP/Playwright/manual possible, short sessions unsuitable long-lived issuer                          |
| Ordinary Workers `fetch()`          | Unsuitable          | Initial login/SPA/FIDO-approval/download difficult; restricted consumer only after replay proof      |

Cloudflare Browser Run supports CDP/Playwright with a session keep-alive of
60–600 seconds. This can cover one collection but is insufficient for long-term
storage of an authenticated browser profile.

- [Browser Run CDP](https://developers.cloudflare.com/browser-run/cdp/)
- [Playwright](https://developers.cloudflare.com/browser-run/cdp/playwright/)
- [Wrangler sessions](https://developers.cloudflare.com/browser-run/reference/wrangler-commands/)
- [Containers](https://developers.cloudflare.com/containers/)

The recommended order is local visible browser → OCI/k8s short-lived consumer →
Cloudflare Container/Browser Run comparison. As in Kogane's existing
authenticated-collector design, session issuers and read-only consumers could be
separated, but adoption is not decided until session replay is confirmed for
this bank.

## Next verification steps

In the next PR, perform only the following in a user-attended read-only session:

1. Ordinary official login, record approval presence/operations.
2. Immediately capture storage state/network HAR excluding secrets.
3. Check only held account/product types in balances.
4. Check primary/purpose/Hybrid/foreign selectors/retention/999 splitting.
5. One-month CSV: hashes/encoding/headers/row schemas, retain raw.
6. Restart/reuse once, no login retries on failure.
7. Bank points columns/earliest month/pagination/nearest expiry.
8. Only then compare same-origin reads/OCI-Cloudflare session imports.

Success requires agreement between raw evidence and normalized results,
idempotent retrieval, and never navigating to write screens/APIs; successful
login alone is insufficient.

## Unverified items

- Actual purpose/Hybrid/time-foreign-structured holdings.
- Purpose-specific time/foreign hierarchy in current balance screens.
- Structured history periods/limits/CSV.
- Bank points periods/limits/unique IDs/CSV-PDF.
- Authenticated lifetimes/profile reuse/IP-UA binding.
- Extra Akamai Bot Manager login-POST decisions.
- APK obfuscation/pinning/Play Integrity/schemas.
- Login/replay from OCI-k8s/Container/Browser Run egress.

Leave these as next-PR verification items rather than filling research gaps with
guesses.
