# SBI新生銀行 source assessment

> Dated source research and implementation notes. Earlier runtime/schedule
> claims may be superseded by later changes. See the
> [research scope](README.md), [current status](../current-status.md) and
> [schedules](../schedules.md) before using these notes as operational
> instructions.

Research date: 2026-08-31 (official material, public code and the
unauthenticated edge probe checked again)

## Scope and safety boundary

This assessment covers **SBI新生銀行 (retail PowerFlex / PowerDirect) only**.
It does not use SBI証券, 住信SBIネット銀行, SBI VC Trade, another bank, or a
financial aggregator as a data source. User-controlled authenticated captures
were used to validate transport topology, but no authenticated value or body is
included in this public repository.

The proposed collector is read-only. It must not initiate a domestic transfer,
an account-to-account transfer, an FX conversion, a time-deposit transaction, a
memo edit, or a settings change. It must not retain credentials, one-time codes,
account identifiers, names, or real balances in logs, fixtures, screenshots, or
repository history.

## Executive decision

**Recommendation: use the official desktop PowerDirect web surface as the next
collector target.** The official security and operation guides now give strong
evidence that an ordinary read-only web login requires only the 10-digit
branch/account identifier and PowerDirect password. The registered-phone FIDO
approval is documented for important transactions, not as a mandatory approval
for every browser login. This is materially different from SMBC Safety Pass.

Visible, user-controlled live runs have now succeeded in both ordinary Chrome
and the dedicated Kuebiko profile. The Kuebiko capture confirms the login and
major read-adapter request/response bodies and HTTP 200 results, but no live
value is reproduced in this repository. An unauthenticated direct HTTP probe
from the current Windows and WSL network paths received no response bytes before
timeout, so a Workers-compatible endpoint has not yet been proved. The current
PoC keeps CAFIS generation, login and authenticated reads in one Chrome context;
a plain Worker isolate cannot yet replace that browser boundary.

This route has the best evidence-to-maintenance ratio:

- the top page and balance/product screens cover yen savings, SBI Hyper Yokin,
  yen time deposits (including 2-week maturity), foreign-currency savings and
  foreign-currency time deposits;
- desktop PowerDirect officially exports yen- and foreign-currency savings
  account activity as CSV;
- monthly transaction reports fill the older-history and time-deposit evidence
  gap as PDF for up to 60 months;
- a login to the browser PowerDirect site uses branch/account number plus the
  PowerDirect password, while FIDO/SMS/telephone approval is documented for
  protected transactions and procedures. A read-only collector must never enter
  those flows.

An official PowerDirect API also exists, but the published route is an
external-service-provider integration. Becoming such a provider is a separate
business/compliance project, not a shortcut for a personal collector. The mobile
app is valuable for discovery and as an operator interface, but its FIDO-bound
device model makes it a poor first automation target. The public Web surface is
the preferred implementation route; app analysis is a parallel
inventory/fallback track, not a prerequisite for the first collector.

Overall implementation cost is **2/5** for a reliable, user-assisted
PowerDirect CSV/PDF collector and **3/5** for an unattended persistent-browser
collector. A browserless HTTP collector remains **3/5 but conditional** on a
local direct client reproducing the captured risk/login/token/read sequence and
receiving the same Akamai decision outside Chrome.
The automation outlook is **high for balances and ordinary-account activity
after a session is established**, **medium for deposits represented only by
product/statement screens**, and **unproven for cloud-side login**.

### Current blocker matrix

| Question                                                            | Evidence as of 2026-08-31                                                                                                                                                             | Decision impact                                                                                                                                                                        |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Is Akamai in front of PowerDirect?                                  | Yes. The login hostname CNAMEs through `edgekey.net` to `akamaiedge.net`.                                                                                                             | Expect edge policy and possible fingerprint/IP sensitivity.                                                                                                                            |
| Is Akamai browser telemetry proved?                                 | Yes. The public login loads an Akamai sensor path under `/akam/13/...`. The exact Akamai product/rule and cookie behavior are not yet identified.                                     | Browser telemetry exists, but do not equate it with a proved rejection decision.                                                                                                       |
| Is Turnstile present?                                               | Not observed. Successful normal-Chrome and Kuebiko logins showed no Turnstile step, asset or challenge.                                                                               | Do not carry the GLOBAL PASS Turnstile architecture into this collector unless another environment actually receives a challenge.                                                      |
| Is registered-device approval required for read-only browser login? | No in two successful runs: ordinary Chrome and the dedicated Kuebiko profile both reached read adapters with branch/account number plus PowerDirect password and without OTP or FIDO. | Unlike SMBC Safety Pass, registered-device approval is not a blocker to the observed read-only Web login. Risk-triggered behavior on other networks/headless clients remains untested. |
| Can a Worker perform the login today?                               | Not proved. Accepted Chrome topology is captured, but plain Windows/WSL HTTP timed out and CAFIS needs browser surfaces.                                                              | Validate the one-context Chrome client, then move that boundary to Browser Run or a Container before attempting to remove the browser.                                                 |
| Is the app an easier path?                                          | No. Current app login is biometric/FIDO, one registered phone per account, and device replacement/reinstall repeats identity verification.                                            | Keep app static analysis separate; prefer Web for collection.                                                                                                                          |

## Official surfaces and data coverage

### PowerDirect web

The official entry point is
[PowerDirect](https://www.sbishinseibank.co.jp/service/newpd/), whose login link
currently resolves to
`https://bk.web.sbishinseibank.co.jp/SFC/apps/services/www/SFC/desktopbrowser/default/`.
The bank describes PowerDirect as its PC/smartphone internet banking surface for
balances, account activity and transfers.

The bank's
[service matrix](https://www.sbishinseibank.co.jp/service/newpd/service.html)
and
[operation-guide index](https://www.sbishinseibank.co.jp/service/newpd/guide/)
establish the following read coverage:

| Data family                                                               | Official read surface                                | Initial collection interpretation                                                                  |
| ------------------------------------------------------------------------- | ---------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| 円普通預金                                                                | Top-page/account balance; account activity           | Current balance plus latest 10 or a selected period; desktop CSV exists.                           |
| SBIハイパー預金                                                           | Dedicated top-page balance and account-activity link | Treat as a separate balance and history stream. Do not merge it into 円普通預金.                   |
| 2週間満期預金                                                             | 円預金保有商品照会 / deposit menu                    | Enumerate holdings from product detail; no official per-product CSV was found.                     |
| パワーフレックス円定期 / パワーダイレクト円定期 / other held yen deposits | 円預金保有商品照会                                   | Enumerate each holding and retain product-detail evidence; monthly report is the durable fallback. |
| 外貨普通預金                                                              | Account balance/list and per-currency activity       | Preserve native currency and the bank's displayed yen equivalent separately; desktop CSV exists.   |
| 2週間満期外貨預金 / 外貨定期 / other held foreign deposits                | 外貨預金保有商品照会                                 | Enumerate holdings from product list/detail; no official per-product CSV was found.                |
| Legacy/structured deposits still held                                     | 仕組預金保有商品照会                                 | Read held products only; do not assume a currently sold product catalog is the account inventory.  |

The
[account-information guide](https://www.sbishinseibank.co.jp/service/newpd/guide/koza.html)
says the top page shows balances and the balance list leads to native-currency
foreign-currency balances. The
[yen holding guide](https://www.sbishinseibank.co.jp/service/newpd/guide/yenyokin_hoyuu.html)
and
[foreign-currency holding guide](https://www.sbishinseibank.co.jp/service/newpd/guide/gaikayokin_hoyu.html)
show separate held-product lists, with filtering/sorting when multiple time
deposits exist. Therefore, a single total or top-page yen-equivalent figure is
not sufficient raw evidence.

The bank's Hyper Yokin FAQ documents both the dedicated app route and the
PowerDirect top-page route for
[balance](https://faq.sbishinseibank.co.jp/faq_detail.html?category=1195&id=3494320&page=1)
and
[account activity](https://faq.sbishinseibank.co.jp/faq_detail.html?category=1196&id=3494321&page=1).
A second official FAQ warns that after approximately 18:30 a next-business-day
automatic settlement can already be included in the displayed Hyper Yokin
balance. A collector must retain the transaction date and ordering rather than
silently treating the top-page number as a settled end-of-day balance. The
[bank's worked instructions](https://faq.sbishinseibank.co.jp/faq_detail.html?id=3494287&page=1)
say to use the latest row within the requested month for a month-end check, even
when the list also contains a next-month settlement row.

### SBI新生銀行 app

The official Android listing is
[Google Play package `com.shinseibank.powerdirect`](https://play.google.com/store/apps/details?id=com.shinseibank.powerdirect&hl=ja&gl=JP).
At the time of the 2026-08-31 refresh the public listing showed 500,000+
installs, an Android update date of 2026-08-24, balance/account-activity and
time-deposit functions, smartphone ATM, and smartphone authentication. The
bank's current guide applies to app version 3.9.0 or later. The official Apple
listing reported version 3.11.0 on 2026-08-31; the public Google Play page did
not expose a trustworthy Android version number, so do not assume parity from
the update date alone.

The app gives a compact asset/bank-account view and dedicated Hyper Yokin and
account-activity screens. Its
[held-deposit guide](https://www.sbishinseibank.co.jp/service/newpd/app_pd/guide/yokin_shokai.html)
shows product-detail navigation and filtering/sorting when multiple products
are held. Its data breadth is useful for operator checks, but it lacks the
desktop-only CSV control and is bound to the bank's FIDO device-registration
model.

No bank-hosted standalone Android APK was found. The official distribution
surface is Google Play; Kogane should obtain any analysis artifact only through
the user's authorized Play delivery/device, not a third-party APK mirror. A
Play App Bundle may produce split APKs, so analysis must preserve the full split
set and signing-certificate metadata.

APK/split APK bytes, decompiler output, signing metadata and any generated
intermediate files belong only in the designated private Android-analysis
repository. This public repository should contain the reproducible acquisition
and decompilation procedure plus sanitized package/version, architecture and
endpoint conclusions, but not full hashes, bank application binaries or
decompiled code.

#### Sanitized historical Android findings

An authorized **historical version 3.6.0 / version code 71** artifact was
archived with its private static-analysis output in signed private commit
`63a7b1f2`. These findings must not be described as the current 3.11.0 app:

- the hybrid WebView identifies itself with `SHINSEI/SNBSDK_2.0` in its user
  agent;
- app preferences are copied into WebView `sessionStorage` to bootstrap
  `token` and `SFC_CONTROL_INFO` state;
- a `JavaInterface` bridge exposes the names `refreshCsrfToken`, `openURL`,
  `callNative`, `downloadDynamicPDF` and `clearSDKData`;
- ThreatMetrix and Transmit Security components are present alongside Android
  Keystore/biometric handling;
- Kony/VoltMX message-integrity support code is present.

This historical structure is consistent with a native security/bootstrap shell
around Web content, but it does not prove that current app requests or session
state can be reproduced by a Worker. Static searches in this artifact found no
literal `/SFC/app/` route, Akamai cookie name or Play Integrity reference. Those
negative results are narrowly scoped: indirect construction, another split,
the current build, edge policy and runtime-delivered code were not covered and
therefore are not disproved.

The private workflow has only a hash/signature metadata checkpoint for the
**current version 3.11.0 / version code 115**. Its binary is not archived
because the Play acquisition attempt returned HTTP 429. The next authorized
acquisition path is an owner-device handoff: enumerate the installed base/split
paths with `adb shell pm path com.shinseibank.powerdirect`, then pull that exact
split set and verify it privately. Do not substitute the historical archive for
that current-device capture.

Static analysis is useful **later** to inventory official hostnames, deep links,
network libraries, certificate-pinning or device-integrity controls, local
storage and the split between embedded web screens and native calls. It cannot
show which endpoints the current account is authorized to use, prove runtime
request fields, bypass FIDO, or establish that an endpoint is safe to replay.
Dynamic read-only capture on the user's registered physical device is still
required before adopting an app endpoint.

### Official PowerDirect API

The bank publishes a
[PowerDirect API service agreement](https://www.sbishinseibank.co.jp/powerflex/pdf/kiyaku.pdf).
It describes a bank-hosted authorization screen reached from an external
service, account-number/password registration, user consent, periodic
reauthorization, and access only to the accounts/periods the bank makes
available. The agreement explicitly says the linked information is not
guaranteed to be current.

The bank also publishes its
[open-API policy and contact](https://corp.sbishinseibank.co.jp/ja/api/apipolicy.html),
[connection criteria](https://corp.sbishinseibank.co.jp/ja/api/apiguideline.html),
and
[contracted electronic-payment-service providers](https://corp.sbishinseibank.co.jp/ja/api/apikeiyaku.html).
This confirms a supported API program, but not a public self-service developer
API for Kogane. The published criteria imply contracting, security and
regulatory review.

Even if access were obtained, API parity with PowerDirect must not be assumed.
The bank's
[2026 account-activity redesign notice](https://www.sbishinseibank.co.jp/info/news2601_accountactivity02.html)
says the richer transaction descriptions and user-entered memos in the web/app
screens are not applied to external-app PowerDirect API data. Another official
[FAQ](https://faq.sbishinseibank.co.jp/faq_detail.html?id=1000028&page=1)
gives a concrete example where the PowerDirect screen identifies the
cashless-payment business but an external data-link service does not.

For this project, direct access to the bank's own API would still count as an
official source. However, using a contracted aggregator's copy of the data does
not meet this assessment's source policy.

## Activity, transfers and statement granularity

### Savings-account activity and CSV

The bank's
[account-activity guide](https://www.sbishinseibank.co.jp/service/newpd/guide/nyuusyutsukin_meisai.html)
documents filter selection, the result list, and desktop-only CSV download. It
also exposes an editable 15-character memo control; the collector must not use
that control because even a memo is an external write.

The official service matrix gives the latest 10 entries by default plus a
specified-period query for both yen savings and foreign-currency savings. The
[history FAQ](https://faq.sbishinseibank.co.jp/faq_detail.html?category=687&id=105&page=1)
sets the interactive window at the current date through the same month two years
earlier and confirms CSV only on desktop PowerDirect. The exact CSV delimiter,
encoding, column names, maximum rows per export, pagination interaction and
whether the current CSV includes the new richer descriptions were not confirmed
without an authenticated download.

Likely minimum fields, supported by a current maintained third-party parser of
the official export, are transaction date, description, debit, credit and
balance. This is implementation evidence, not a bank-published schema, and must
be verified against a fresh export before a parser is frozen.

### Monthly PDF transaction reports

The official
[electronic-report guide](https://www.sbishinseibank.co.jp/service/newpd/guide/estatement_kakunin.html)
offers the latest three months directly or a selected month from the latest
report back through 60 months, as PDF. The current month becomes available on
the seventh bank business day of the following month according to the
[reissue FAQ](https://faq.sbishinseibank.co.jp/faq_detail.html?id=112550).
Older reports can be ordered by post up to ten years, but that is outside an
automated collector.

The bank's
[report-content FAQ](https://faq.sbishinseibank.co.jp/faq_detail.html?category=687%3Fpage%3D1&id=647&page=1)
lists customer/account header data, prior-month savings balances, one month of
savings-account transactions and balances of held time deposits and other bank
products. Raw PDF storage must therefore use access-controlled paths and
redacted fixtures; reports contain PII even when no transaction parser is run.

### Transfer and pending/posted state

Do not use the ordinary account-activity list as proof that every future-dated
transfer has completed. PowerDirect has a distinct `振込状況の照会・取消`
surface. The bank's
[transfer-status guide](https://www.sbishinseibank.co.jp/service/newpd/guide/furikomi_jyoukyo.html)
distinguishes cancellable accepted transfers from bank-processed transfers,
and the
[print/history FAQ](https://faq.sbishinseibank.co.jp/faq_detail.html?category=687%3Fpage%3D1&id=1000000&page=1)
limits this status view to the latest 30 transfers within 45 days.

Kogane should model this as a separate read-only evidence stream:

- accepted/cancellable or reserved is pending-like evidence;
- `当行処理済` is the bank's processed status;
- an ordinary account-activity row is posted account evidence;
- an error/return can occur after initial acceptance and must not be inferred
  away.

The collector does not need transfer-status data for a first balance/history
milestone. If it is added, it must only open the status list and never click
cancel, print-related transaction controls that mutate state, or any new
transfer action.

For internal transfers, FX and time-deposit transactions, the public material
confirms the official menus and resulting held-product/activity views but does
not publish a separate comprehensive, machine-readable event feed. The initial
collector should retain the savings-side posted entries plus product snapshots
and monthly reports, not manufacture a unified event ledger prematurely.

## Authentication and session behavior

### Confirmed facts

- Browser PowerDirect login is documented as branch number + account number +
  PowerDirect password. The bank's dedicated
  [login-authentication page](https://www.sbishinseibank.co.jp/security/pd/005.html)
  explicitly calls those the two login factors, and the
  [account-information guide](https://www.sbishinseibank.co.jp/service/newpd/guide/koza.html)
  shows the same login before read-only balance access.
- Manual logins in the user's ordinary Chrome profile and dedicated Kuebiko
  profile succeeded on 2026-08-31 without OTP, FIDO or Turnstile. The Kuebiko
  run reached the core read adapters with HTTP 200; no credential, token,
  identifier or account value is transcribed here.
- The bank states that browser PowerDirect remains available regardless of the
  authentication method, while use of the current app requires smartphone
  authentication (FIDO).
- The app's
  [registration/login guide](https://www.sbishinseibank.co.jp/service/newpd/app_pd/guide/login.html)
  requires supported biometrics and NFC, initial account/password login,
  online identity verification and registration of one smartphone per account.
  Reinstall/device change repeats initial registration and invalidates the old
  app login. Subsequent app login uses device biometrics.
- For protected web transactions, FIDO approval displays a number in
  PowerDirect, sends a push to the app, and requires choosing the matching
  number. SMS or telephone code is the fallback flow. See the
  [authentication guide](https://www.sbishinseibank.co.jp/service/newpd/guide/authentication.html).
  The bank's
  [push-notification guide](https://www.sbishinseibank.co.jp/service/newpd/app_pd/guide/push.html)
  says approval must complete within 120 seconds.
- The former VIP Access smartphone-authentication method ended on 2026-06-27.
- No official source found a browser passkey login for PowerDirect. The bank's
  current use of the word FIDO refers to the one-phone SBI新生銀行 app
  registration and transaction approval flow, not a syncable credential that
  can be fetched from Bitwarden and supplied to a Worker.
- The bank documents automatic browser logout after an unspecified period of
  inactivity in its
  [security guidance](https://www.sbishinseibank.co.jp/security/pd/010.html).

### Not yet confirmed

- exact idle and absolute session lifetimes;
- whether a PowerDirect session survives browser restart or can be replayed in
  another browser/container while retaining the same cookie jar;
- whether another IP/network or unattended/headless login triggers additional
  SMS/telephone/FIDO checks despite the successful visible-Chrome runs;
- whether concurrent sessions are allowed or one login invalidates another;
- which cookies or browser storage values are necessary after login;
- whether download navigation uses the same session or a short-lived token.

Do not assume passkey-style FIDO credentials can be exported to a server. The
current documented FIDO path is tied to the registered physical smartphone and
biometric approval. Credentials may be delivered to an interactive bootstrap
from an approved secret manager, but Kogane must never extract or log them and
must not automate a transaction approval.

## WAF and anti-bot observations

### Confirmed

On 2026-08-31, a repeated live DNS lookup showed:

```text
bk.web.sbishinseibank.co.jp
  -> bk.web.sbishinseibank.co.jp.edgekey.net
  -> e227354.b.akamaiedge.net
```

This confirms that the authenticated PowerDirect hostname is delivered through
an Akamai edge. HTTP/1.1 probes from both the current Windows and WSL paths each
timed out after 20 seconds with zero response bytes, while a normal Chrome
session and indexed fetch infrastructure could load the login surface. The TLS
handshake itself succeeded and presented the bank's current certificate. This
separates TCP/TLS reachability from HTTP acceptance, but it does not identify a
particular Akamai blocking rule or prove that cloud traffic is always rejected.

### Public login assets and authenticated transport observations

Inspection of the current public login page and JavaScript, followed by the
authenticated Kuebiko read-only capture, materially narrows the architecture:

- the visible entry is
  `https://bk.web.sbishinseibank.co.jp/SFC/apps/services/www/SFC/desktopbrowser/default/login?mode=1`;
- page assets include an Akamai sensor path under `/akam/13/...`, a CAFIS Brain
  risk collector, `fp-clientlib-v5`, Transmit Security `platform-websdk`, and
  `WLClient.js`;
- the login form exposes `nationalId`, `password` and hidden `dtokeninfo`
  fields;
- `LG0001_login.js` invokes ThreatMetrix, a Transmit Security DRS
  `triggerActionEvent` with a claimed user identifier, and
  `CAFISBrainRiskCollector.getDeviceTokenInfoV3`, whose result is placed in
  `dtokeninfo` and submitted as `jsc`; Transmit DRS also sends device
  configuration/events to `collect.riskid.security`;
- the application login payload includes `fldUserID`, `password`, `langCode`,
  `mode`, `postubFlag`, `jsc`, `forward`, and `userAgentInfo`;
- the credential submission route is
  `POST /SFC/app/ShinseiAuthenticatorRealm/login_auth_request_url`;
- a successful login returns an authorization response header and a separate
  response token, both kept in browser session state;
- post-login adapter traffic uses `POST /SFC/app/{adapter}/{procedure}` with a
  session token in `Authorization`, a JSON request body, and a response-header
  token that rotates for subsequent calls;
- CSV export is a separate authenticated POST to
  `/SFC/adapters/IFAI_CsvDownloadAdapter/csvDownload/getCsv`, carrying the
  session token plus account/date selection.

One successful sample established the token transition: the login JSON token is
the initial `X-CSRF-Token`; `securityConnect` and `validateToken` reuse the
login authorization; `validateToken.header.newToken` becomes the CSRF token for
the next serialized request. Any later known response may carry another
`newToken`, so the implementation replaces it atomically before continuing. No
token value is stored in this repository.

The same capture confirms that `securityConnect`, `validateToken`, both top
reads and `getExchangeRate` have no request body. `getYenDepositAccount` uses
only `{requestParam:{screenGroupID}}`; the observed read-only screen value is
encoded as a fixed request builder rather than exposed through a generic caller.

Initial navigation and Akamai sensor execution established the browser cookie
jar before credential submission. Successful login added the application load
balancer/session cookies, while the observed client created `_sb.pcd` after
`securityConnect`. The official client also emits `sendActivityLog`; Kogane does
not allowlist that telemetry/write-like procedure. If the client-side cookie is
proved mandatory for validation, automation should reuse the official bootstrap
inside the same page rather than invent its value.

This proves more than a generic Akamai edge. The login is coupled to multiple
device/risk signals, and the JSON adapters depend on a rotating authenticated
token. It still does **not** prove that those risk libraries reject automation,
that every signal is mandatory, or that a direct HTTP client cannot reproduce
the accepted read-only flow. It does show why a bare username/password POST is
not a sufficient first implementation. It also changes the preferred collector
classification: current post-login reads should target the official JSON adapter
transport, with CSV/PDF retained as raw evidence, rather than scrape rendered
HTML tables.

The authenticated Kuebiko run observed HTTP 200 for the following read families:

| Adapter family | Observed procedures                                                                    |
| -------------- | -------------------------------------------------------------------------------------- |
| `IFCM`         | `securityConnect`, `validateToken`, `getExchangeRate`, `getApplicationInformationList` |
| `AIAI`         | `getInboxList`                                                                         |
| `AICM`         | `getUiuxFlag`                                                                          |
| `IFTP`         | `getAccountsBalanceAndActivity`, `getBalanceSummaryAndStage`                           |
| `IFEM`         | `getEmailAddress`                                                                      |
| `AIYD`         | `getYenDepositAccount`                                                                 |

Public JavaScript names additional read-looking procedures. They remain
allowlist candidates until authenticated validation. `getYenProductDetails` was
validated on 2026-11-09
([deposit-contract holdings](#deposit-contract-holdings-observation-2026-11-09-2047-utc)):

| Adapter                         | Observed read-looking procedures                                             |
| ------------------------------- | ---------------------------------------------------------------------------- |
| `IFCM_CommonAdapter`            | `getAccountInformationListDisplay`, `getProductDescription`                  |
| `IFAI_AccountAdapter`           | `getAccountInformationOthersDisplay`, `getCasaAccountActivitySpecificPeriod` |
| `AIAI_AccountInfomationAdapter` | `getAccountList`                                                             |
| `AIYD_YenDepositAdapter`        | `getYenProductDetails`                                                       |

Only sanitized field topology crossed into fixtures. The top read contains
`savingsDetails` and `activityDetails`; the yen-deposit read returns separate
arrays for savings/deposit/product/module families; the exchange-rate read
contains per-currency buy/sell/mid values. Unknown fields and unknown nested
item shapes fail before storage, except deposit-contract rows
([daily usage checks](#daily-usage-checks-2026-12-24)).

The current account screen distinguishes at least product code `601` for yen
ordinary savings and `603` for SBI Hyper Yokin. Foreign savings, yen time
deposits, foreign time deposits, structured deposits and loans are represented
as distinct arrays. These are client-side observations, not yet authenticated
response-schema guarantees.

The current activity controller receives `activityDetails` and performs local
pagination at 30 rows per page. Query fields include `accountNo`, `type`,
`fromDate`, `toDate`, `eventType` and optionally `accountActivityDetails`. The
CSV controller creates a UTF-8-BOM Blob from the authenticated response. A
collector must compare full returned row counts rather than mistake the 30-row
UI page size for a server/export limit.

Procedure naming is not an authorization or safety guarantee. The collector
must use an explicit allowlist of captured read procedures; everything else,
especially transfers, FX, deposit creation/changes, memo updates, settings and
registration procedures, is denied by default.

Minimum explicit write-deny examples from the current client include:

- `AIAI_AccountInfomationAdapter/editCasaAccountActivityMemo`;
- password, email, address, transfer-limit and My Number update procedures;
- transfer registration, confirmation, cancellation and beneficiary deletion;
- FX registration procedures;
- smartphone-authentication device registration/deletion;
- account opening and investment profiling.

Production code must not expose a generic `{adapter}/{procedure}` caller to a
scheduled job. Because `header.newToken` replaces the current token after a
response, calls must be serialized per session and the latest token persisted
atomically before the next request.

### CAFIS Brain `jsc` bootstrap: sanitized implementation contract

The successful Kuebiko sample makes the CAFIS part concrete without retaining
its output. The public application loads
`https://distribute.cafisbrain.com/cafisbrainriskcollector.js` from the login
index before the bank's
`/SFC/apps/services/www/SFC/desktopbrowser/default/js/controller/LG0001_login.js`.
The login view contains a hidden `input#dtokeninfo`, explicitly labelled in the
bank HTML as JavaScript-collected CAFIS Brain device information. The exact
public assets observed in this sample had SHA-256
`1fe49a16ff5a02d7bc9a82340c8bafb021c8b4b7814642186a3e377eb2cc4f3d` (vendor
collector) and
`8416c7d16d84c96f34b15aa3c6a0846b9c07e254cecf3292167a2181c957f426` (bank login
controller), so later drift can be distinguished from analysis error without
archiving authenticated traffic in this repository.

The bank controller performs this sequence during controller initialization:

1. `CAFISBrainRiskCollector.init({clientChannel: "CBRU"})`;
2. `CAFISBrainRiskCollector.getDeviceTokenInfoV3({submitEvent, inputEL})`, where
   `inputEL` is `#dtokeninfo`;
3. on login click, read the hidden value into the `jsc` request field;
4. if the hidden field is still empty, use the literal client fallback `aaaa`;
5. submit `jsc` with the other login fields to
   `login_auth_request_url`.

The successful captured login had a present, non-empty `jsc` and did **not** use
the literal fallback. No value or length is recorded here. The fallback proves
only that the public client tolerates collector failure long enough to send a
login request; it does not prove that the server accepts that request. Do not
turn it into an authentication retry strategy.

Deobfuscating only the public SDK's exported wrapper gives the following API
contract:

- exports are `init`, `getDeviceTokenInfoV3` and `getSDKVer`;
- `init(options, callback)` accepts `clientChannel` as a string and maps it into
  the SDK client/channel configuration; the bank uses `CBRU`;
- `getDeviceTokenInfoV3(callback, option)` accepts a callback overload. The
  second argument defaults to `true`; its semantic name is not exposed by the
  wrapper, so an implementation should omit it instead of guessing `false`;
- the successful callback model contains at least
  `{deviceTokenInfo: string}`. The object overload is just a DOM adapter: it
  calls `submitEvent.preventDefault()`, invokes the same version-3 collector,
  assigns `result.deviceTokenInfo` to `inputEL.value`, and calls
  `submitEvent.target.submit()`;
- a synchronous module-start failure is converted through the SDK's
  `buildDetectInfoM` error model. Code must treat a missing/non-string
  `deviceTokenInfo` as failure and must never log the result.

The callback overload is the stable integration point for automation; it avoids
depending on the bank controller's unbound global `event`. In a real page, the
minimum safe bridge is conceptually:

```js
await page.evaluate(
  () =>
    new Promise((resolve, reject) => {
      CAFISBrainRiskCollector.getDeviceTokenInfoV3((result) => {
        const value = result?.deviceTokenInfo;
        if (typeof value !== "string" || value.length === 0) {
          reject(new Error("CAFIS device token was not generated"));
          return;
        }
        document.querySelector("#dtokeninfo").value = value;
        resolve(true); // never return the value across the browser boundary
      });
    }),
);
```

Production automation should first wait briefly for the bank controller to
populate the hidden field and call the callback overload only if it remains
empty, so one login does not create needless duplicate risk requests.

In the same successful sample, the SDK made CORS preflights and JSON POSTs from
the bank origin to these public CAFIS endpoints, in this observed order:

1. `https://diproxy.cafisbrain.com/data/1938/forward`;
2. `https://diproxy.cafisbrain.com/data/1941/forward`.

Both returned HTTP 200 before credential submission. Their request envelopes
have the shape
`{req:{content,channel,token,version,type,timestamp}}`; `content` is an opaque
string produced by the vendor SDK. The first response includes risk-result and
client-info fields, while the second includes control/signing fields. No request
or response value is transcribed. The captured diproxy requests had no HTTP
`Cookie` header, and no CAFIS/diproxy-named local- or session-storage entry was
found in this sample. That is evidence about one execution, not a promise that
all SDK branches are stateless. The bank page's origin, DOM and browser state
still feed the collector.

Decoded string references in the public vendor bundle show probes or support
for all of the following browser surfaces: `navigator` user agent and UA data,
language/platform, screen geometry/orientation/pixel ratio, timezone, touch and
motion, hardware concurrency, device memory, plugins/MIME types, cookies,
local/session storage and IndexedDB, canvas, WebGL renderer/vendor/parameters,
audio, fonts, media-device enumeration, permissions, performance, WebDriver
markers, `Worker` and `SharedWorker`. This inventory does not prove that every
probe is used in the `CBRU` version-3 path, but it explains why the opaque
`content` is not equivalent to a small documented JSON payload.

#### Runtime fit for generating `jsc`

| Runtime                            | Can run the public SDK faithfully?                                                                                                                           | Implementation decision                                                                                                                                     |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Plain Cloudflare Worker isolate    | No. It has `fetch`, but not a page DOM, Chrome canvas/WebGL/audio/font/plugin surfaces or the browser worker/storage environment expected by this collector. | Do not port the minified collector or synthesize its opaque encrypted `content`. A direct POST to diproxy is not an equivalent client.                      |
| Bare Node.js or DOM shim           | No for production. A shim can expose the three wrapper methods but produces synthetic/missing fingerprint inputs.                                            | Use only for static wrapper inspection, never for authentication.                                                                                           |
| Cloudflare Browser Run             | Yes at the API level: it supplies a managed Chromium controlled from a Worker through Puppeteer/Playwright.                                                  | Bounded trials timed out before CAFIS became ready and before any credential POST, so it is no longer the active PoC runtime.                               |
| Cloudflare Container + Chrome      | Yes, with a full browser and more control over profile, flags and proxy/egress.                                                                              | Current deployed PoC runtime. Direct APAC egress returned login 403; the same image completed a full live run through the allowlisted TAMIA/VPC relay path. |
| OCI/Kubernetes + Chrome/Playwright | Yes, with the most control over the browser build, persistent volume and egress.                                                                             | Operational fallback, not needed until both direct fetch and Browser Run have a bounded result.                                                             |

Cloudflare officially exposes Browser Run as a Chromium browser binding with
[Puppeteer](https://developers.cloudflare.com/browser-run/puppeteer/) or
[Playwright](https://developers.cloudflare.com/browser-run/playwright/) and
supports
[reconnectable sessions](https://developers.cloudflare.com/browser-run/features/reuse-sessions/).
Its Puppeteer documentation also states that changing the user agent does not
bypass bot protection and Browser Run requests remain bot-identified.
[Cloudflare Containers](https://developers.cloudflare.com/containers/) run
arbitrary Linux images alongside a Worker and are available on the Workers Paid
plan. These runtime facts support the matrix; they do not predict the bank's
risk decision.

The implemented validation path is now:

1. scheduled Worker starts one isolated Container and opens the official login
   page in its browser;
2. wait for the public CAFIS object and a non-empty hidden field; if necessary,
   invoke the callback overload once and assign the result only inside the page;
3. fill and submit the official login form in that same browser context, with
   request/console logging redacted before credentials are introduced;
4. stop on any challenge, non-success auth state, 401, 403 or 429; never fall
   back to repeated `aaaa` submissions;
5. issue only the explicit read allowlist from the authenticated page context,
   so its cookies and browser risk state remain coupled to the session;
6. return only the bounded validated-read envelope to the Worker, then destroy
   the Container; retain scheduling, validation and R2 storage in the Worker.

An optimized hybrid that extracts `jsc` from Browser Run and performs login in a
plain Worker is not the first implementation: `jsc` is only one of Akamai,
ThreatMetrix, Transmit and browser-session signals, and moving it across
contexts breaks the exact accepted topology. Optimize the browser away only
after one bounded local direct-client test proves which inputs are actually
optional.

The PoC's preferred local path now keeps CAFIS generation, credential
submission, Authorization/CSRF state and all serialized reads inside the same
Chrome target. Only the four validated read JSON bodies cross the CDP boundary.
A separate hybrid implementation exists only as a diagnostic; it is not the
production path because moving `jsc` to another HTTP/TLS context may break risk
binding.

An initial bounded automated login stopped with `authStatus=failed` because the
client used the guessed language code `JPN`. Sanitized comparison with the
successful browser request isolated the correct adapter value as `JAP`; all
credential fields, mode, post-login flag, forward value and user agent matched.
The client was corrected and did not retry automatically. This was an
implementation-contract error, not evidence that Akamai rejected automation.

The corrected Kuebiko same-context run then completed login, `securityConnect`,
`validateToken` and all four core reads with HTTP 200. This is the positive
control for the implemented orchestration; it proves neither Browser Run nor a
Linux Container is accepted.

Subsequent cloud-runtime comparisons established a narrower boundary. Browser
Run timed out before CAFIS was ready on both the official-entry and direct-login
routes, and made no credential-bearing login POST. The first Container image
had a local startup defect (`xvfb-run` prevented the Node service from
listening); running Node as PID 1 and starting Xvfb internally fixed that
defect. With the service reachable, local stable-Chrome Container trials
received HTTP 403 at login for plain Linux, Windows-matched UA/platform/client
hints, and those hints plus hidden `navigator.webdriver`/disabled
`AutomationControlled` when login was reconstructed with direct fetch.

The final local comparison used Docker, stable Google Chrome, its native Linux
fingerprint and a Japanese egress while NRT/WARP was connected. Direct-fetch
login returned HTTP 403 both before and after a late CDP attachment. Patchright
did not reach login because its main-world execution left the CAFIS collector
unavailable. With the same late-CDP Chrome, continuously filling the real form
and activating its submit control invoked the bank page's own `login()` path and
returned HTTP 200. The page automatically issued `securityConnect`; the
Container retained login Authorization and initial CSRF in that same page, then
explicitly ran `validateToken` and the four allowlisted core reads. All four
reads succeeded. A subsequent Cloudflare deployment reproduced the complete run
through the scoped TAMIA/VPC relay path described below.

The deployed route is Container-local HTTP CONNECT to an internal Worker
WebSocket (`relay.internal`), then a Worker VPC binding configured with TAMIA's
explicit `tunnel_id`. It is independent of the user's personal WARP hostname
routes. The relay accepts only TCP 443 for `bk.web.sbishinseibank.co.jp`,
`www.sbishinseibank.co.jp`, `distribute.cafisbrain.com`,
`diproxy.cafisbrain.com` and `platform-websdk.transmitsecurity.io`. The APAC
Container using direct egress and no TAMIA path returned login HTTP 403 after
the new image was active.

Live run `0e999a32-6994-450e-a495-2daff0e7aeb1` completed successfully with
zero failures and five artifacts (four raw plus one normalized). Metadata-only
verification found all hashes valid, all byte counts positive and the Container
instance inactive after the run. No artifact body, balance, transaction,
credential, cookie, Authorization or CSRF/token value was read during this
verification. Earlier failure manifests are retained for two rollout
cold/listen failures, one direct-Container login 403 and two old-response-shape
failures while the TAMIA image revision was rolling out.

### Unconfirmed inference

It is plausible that Akamai WAF/bot controls, TLS/client fingerprinting,
JavaScript telemetry, CAFIS/ThreatMetrix/Transmit risk decisions, IP reputation
or rate limits affect non-browser/cloud clients. The Akamai sensor asset is
stronger evidence than DNS alone, but it still does not identify the exact
product/rule or show which signal caused the command-line timeout.
The corrected Kuebiko same-context run and the native-Linux real-form local
Container run are accepted, while direct-fetch login remained 403 before and
after late CDP. Windows fingerprinting is therefore not required in the
accepted local topology, and network location alone cannot explain the 403/200
split because both local paths shared the same Japanese egress. This does not
prove that an overseas egress would be accepted. Late CDP alone is also
insufficient; the successful implementation passed through the bank page's own
form/login processing. The exact internal difference from direct fetch remains
unisolated. The collector must stop on
401, 403, 429, login redirect, challenge or non-success auth state and must not
automatically retry.

## Existing third-party implementations

Repository/code search refreshed on 2026-08-31 found no current unofficial
client for the 2026 Web adapter or app/FIDO stack. A GitHub code search for the
current `sbishinseibank.co.jp/SFC` host found only this assessment. The useful
public historical/CSV evidence is:

| Project                                                                                                                                                        | Last activity observed | Implementation confirmed in code                                                                                                                                                                                                                             | Reuse value                                                                                                |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| [`rlan/beancount-multitool`](https://github.com/rlan/beancount-multitool/blob/d135cdb2775421d587656b4024e3a5f33841dbd7/src/beancount_multitool/ShinseiBank.py) | 2025-10                | Reads a user-supplied official CSV with Japanese or English headers and parses date, description, debit, credit and balance. It does not log in.                                                                                                             | High as a CSV-shape hint; copy no schema assumption until a 2026 export is checked.                        |
| [`t-bucchi/accagg`](https://github.com/t-bucchi/accagg/blob/3bb5786a84387795ffaa1bdd4f0ab7d22bb72708/accagg/bank/shinseibank.py)                               | 2021-03                | Selenium/Firefox browser automation, DOM table parsing and pagination against the pre-brand URL; requests a two-year period.                                                                                                                                 | Architectural precedent only. Selectors, URL and authentication are stale.                                 |
| [`knshiro/shinseibank-ruby`](https://github.com/knshiro/shinseibank-ruby/blob/45099a9262a78aa56df87795e116756e86015c99/lib/shinseibank.rb)                     | 2017-07                | Direct form POSTs to the old `MfcISAPICommand` application, parses JavaScript variables, keeps a server session ID, requests accounts, downloads a tab-separated statement and reads transfer statuses. Login requires the retired security-code card model. | Strong evidence that an old internal API existed; not a present client. Do not revive transaction methods. |
| [`apparition47` userscript](https://gist.github.com/apparition47/e8671954c614385b78ed9e8b2cde98e6)                                                             | 2018-06                | Browser userscript that fills the old login/security-card form.                                                                                                                                                                                              | Obsolete and unsafe for current credential handling.                                                       |

The old Ruby client is especially important for classification: it is neither
an official Open API client nor simple HTML scraping. It called the legacy
internet-banking application's internal form protocol and parsed response-side
JavaScript. That protocol, URL and authentication scheme predate the current
PowerDirect site. Its write methods are outside Kogane's scope and must never be
used for validation.

## Automation and runtime fit

| Route/runtime                                                    | Fit                  | Cost (1 low - 5 high) | Decision                                                                                                                                                                                               |
| ---------------------------------------------------------------- | -------------------- | --------------------: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Visible local/physical Chrome + official CSV/PDF                 | High                 |                     2 | Best initial evidence path. User logs in; collector performs only verified read/download navigation.                                                                                                   |
| Persistent local browser automation                              | Medium-high          |                     3 | Promising if read-only login and downloads repeat after restart; requires safe secret delivery and session tests.                                                                                      |
| Official PowerDirect API as a contracted provider                | Potentially high     |                     5 | Most supportable long-term route, but availability/fields/contract are unknown and onboarding is disproportionate for the first personal prototype.                                                    |
| Cloudflare Workers isolate                                       | Low for login        |                     3 | The JSON reads fit Workers after bootstrap, but direct-fetch login returned 403. Keep the accepted login/browser state in Chrome; use the Worker for scheduling, relay policy, validation and storage. |
| Cloudflare Containers with Chrome + scoped TAMIA/VPC relay       | High for current PoC |                     4 | Deployed Worker/Container/R2/Cron completed one live run with four raw and one normalized artifact. Direct APAC Container egress still returned login 403.                                             |
| OCI VM or Kubernetes with Chromium + encrypted persistent volume | Medium-high          |                     4 | Best cloud control over browser, storage and egress, but operationally heavier. A stable IP does not guarantee Akamai acceptance.                                                                      |
| Reverse-engineered Android app API                               | Low                  |                     5 | FIDO/device binding, app attestation/pinning risk and rapid drift. Static inventory only; not the recommended collector.                                                                               |

The accepted unattended architecture keeps the official form/login path and
session bootstrap inside Container Chrome, sends only the five exact HTTPS host
families through the authenticated TAMIA/VPC relay, and leaves scheduling,
relay policy, strict validation and R2 storage in the Worker. A plain Worker
login and direct Container egress are not current fallbacks because their login
attempts were rejected. OCI/Kubernetes remains only an operational alternative
if repeat Cloudflare runs become unreliable.

## Proposed validation plan

All steps below are read-only and use the customer's account only with redacted
capture/logging rules.

Current checkpoint: visible Chrome and Kuebiko logins plus sanitized core schema
capture are complete, and the corrected same-context client has completed all
four core reads. Browser Run stopped before CAFIS without an authentication
POST. The initial Container listen defect is fixed. Native Linux stable Chrome
then completed login and four reads locally when the actual form invoked the
bank page's own login path; direct fetch remained 403 before and after late CDP,
and Patchright left CAFIS unavailable in the main world. The deployed TAMIA/VPC
relay path then completed one metadata-verified live run. Repeat reliability,
CSV/PDF validation and session lifetime remain open.

1. Completed: dedicated visible Chrome/Kuebiko login. Record sanitized
   host/path, adapter/procedure, field names,
   status/content type and token-rotation topology; exclude authentication
   values, cookies/tokens, account identifiers, customer name and amounts.
2. Enumerate the labels and stable product identifiers, if any, for 円普通預金,
   SBIハイパー預金, every held yen time-deposit family, each foreign-currency
   savings account and every held foreign-currency time deposit. Store a
   synthetic/redacted fixture only.
3. Export a small period and the maximum allowed period for yen savings, Hyper
   Yokin if a CSV control is present, and one foreign-currency savings account.
   Determine encoding, delimiter, headers, row order, pagination, duplicate
   behavior, maximum rows and whether every visible row appears in the file.
4. Open the latest electronic transaction report and one older month. Verify the
   PDF's month, product-balance sections and ordinary-account fields, then store
   only checksums/schema notes for the investigation. Do not commit the PDF.
5. Compare the same Hyper Yokin date range in app and web, including any
   next-business-day settlement row, without recording values. Define explicit
   `as_of` and effective-date handling before parsing.
6. Build an explicit read allowlist from the observed top/common/account/yen
   adapters. Capture the login risk-bootstrap ordering, session token issuance,
   response-header token rotation, balance list, product list, period query,
   CSV download and PDF navigation. Preserve no live values.
7. Replay one allowlisted balance or activity call in the same authenticated
   browser context and compare it with the UI. Then implement the same call in a
   local direct HTTP client. Stop rather than guessing if the risk bootstrap or
   token transition is incomplete.
8. Measure idle timeout, browser-restart survival and one same-host session
   replay. Then run one bounded WSL/OCI/Cloudflare Container validation with an
   already established read-only session. Stop at the first login redirect,
   401, 403 or challenge; do not submit credentials repeatedly.
9. Separately acquire the current Play-delivered split APK set from the user's
   registered/authorized device and perform static endpoint/library inventory.
   Archive binaries/decompiler output only in the private analysis repository;
   publish the reproducible procedure and sanitized findings here. Do not hook
   biometrics, bypass device checks or exercise transaction APIs.
10. If a supported direct API is still desirable, contact the bank's published
    retail API channel for documentation, sandbox/onboarding conditions, exact
    balance/product/history coverage, consent lifetime and read-only scope. Keep
    this track independent of aggregator ingestion.

## Open questions

- Does the 2026 desktop CSV include SBI Hyper Yokin directly, or only yen and
  foreign-currency ordinary savings activity? The public matrix confirms the
  Hyper history screen but not a Hyper-specific CSV button.
- What are the exact 2026 CSV headers, encoding, maximum export size and row
  ordering after the account-activity redesign?
- Which product identifiers, maturity dates, rates, principal values and status
  fields appear in yen/foreign time-deposit holding details?
- Are there pending/reserved markers outside the dedicated transfer-status
  view, especially for internal transfers and scheduled maturity actions?
- What are the exact session idle/absolute lifetimes and same-account concurrent
  session rules?
- Does an authenticated session survive transfer between local Chrome and a
  Linux browser/container, and does the Akamai edge permit a cloud replay?
- Which endpoints are native-app-only, web-backed, pinned or device-attested in
  the current Play build?
- Can Kogane qualify for the official API program, and does that API expose SBI
  Hyper Yokin and detailed time-deposit holdings rather than only ordinary
  account balances/activity?

Until these are answered, implementation remains an official Web collector with
the browser security boundary intact. The mobile app API is not the first
collector path.

## Implementation status (2026-08-31)

[`services/collector-sbi-shinsei`](../../services/collector-sbi-shinsei/) now
contains an isolated local Chrome collector and a Container/R2/Cron collector.
It does not depend on Mnie. The local CLI accepts credentials through stdin or a
private mode-0600 file. Both paths keep CAFIS/session material inside one
browser page and hand off only four validated read JSON bodies. The corrected
local run completed login, bootstrap and all four core reads. The cloud
resources have been provisioned for bounded validation, but Browser Run did not
reach an authentication POST. The real-form Container topology now succeeds in
local Docker with native Linux Chrome. The deployed APAC Container failed with
direct egress but completed a live run through the exact-host TAMIA/VPC relay.
Captured core routes have strict synthetic fixtures and response validators;
bundle-only and direct-HTTP routes remain unreachable. See the PoC's
[`INVESTIGATION-2026-08-31.md`](../../services/collector-sbi-shinsei/INVESTIGATION-2026-08-31.md)
for the evidence boundary and enablement checklist.

The schedule is the Processor's alarm job `sbi-shinsei` (06:00 JST,
`0 21 * * *` in `config/alarm-jobs.json`), which calls the Worker's private
`ScheduledCollection` entrypoint; the Worker has no Cron trigger since
[#430](https://github.com/risu729/kogane/pull/430) (2026-10-05). Teardown
inventory is the active Worker, the relay secret (the
public admin trigger is retired), the Container application and image
revisions, and the explicit-tunnel VPC binding configuration. The collector's
own R2 bucket was emptied and deleted on 2026-09-13 after its objects were
copied to `DATA` ([legacy retirement](../legacy-retirement.md)); runs are in
the shared `DATA` bucket, which is not part of this teardown. The local
Docker test Container/image should be removed after validation; the cloud
resources remain active for scheduled collection.

## Shared DATA bucket (U09, 2026-09-11)

The collector does not read `COLLECTION_TARGET`. Persistence is the `DATA`
binding to `kogane-raw-evidence` only. The switch and the importer were
retired on 2026-09-13 (`docs/collection.md`). The Worker persists the run
itself with `packages/collection` — sanitized provider captures, the
normalized snapshot and the sanitized collector manifest, then the
`terminal-v1` manifest last. The daily `0 21 * * *` schedule was unchanged by
this switch (it is a Processor alarm job since
[#430](https://github.com/risu729/kogane/pull/430), above), and the Container
image, relay and tunnel are untouched: the Worker writes the
run, not the container. The run is stored once, in `DATA` (plan 00).

The artifact/role table and what the terminal states are in
[`docs/collection.md`](../collection.md#sbi-shinsei-kogane-sbi-shinsei-collector-poc).

## Person names in stored captures (2026-09-27)

`getBalanceSummaryAndStage` answers with the account holder's name in
`responseParam.summary.responseParam.customerName`, `customerNameKanji` and
`customerNameKana`. The collector stores that response as the provider sent
it, names included
([ADR 0029's amendment 2](../adr/0029-data-classification-and-unkeyed-identity.md#amendment-2-2026-09-27-person-names-are-kept-in-stored-evidence)):
the Chrome handoff and the local diagnostic collector write each provider
capture as the provider's text byte for byte, and on the shared path the
token sanitizer (`sbi-shinsei-token-sanitizer` v3) only removes the rotating
CSRF token, serializing the capture again as it always has. No parser reads
the three fields.

History: from [#333](https://github.com/risu729/kogane/pull/333)'s merge
until amendment 2, the collector replaced each of the three values with
`[redacted:name]` before the artifact existed, recorded
`redactedFieldCount` on each capture's manifest entry, and named the step
`sbi-shinsei-token-sanitizer` v2. Captures written in that window keep the
marker (append-only; the names were never retained); the response schema
accepts it as it accepts a name, since both are scalars. Captures stored
before #333 keep the names.

The live page also keeps a user object with name and national-id fields in
`sessionStorage` (`SFC_USER_INFO`). The collector never reads
`sessionStorage`; its tokens come from the login response, so that object is
not stored.

## Exchange-rate board (parser `sbi-shinsei-exchange-rate`, 2026-09-26)

The collector reads `IFCM_CommonAdapter/getExchangeRate` on every run and stores
the body as the `exchange-rate` artifact (schema `sbi-shinsei-exchange-rate-v1`:
an optional `transactionTime` and `exchangeRates[]` of `currency`, optional
`customerCategory`, `buyRate`, `sellRate`, `midRate`). Until this parser nothing
read it; the earlier no-parser decision (a quote needs numerator/denominator
semantics the money observation kinds lack) is superseded by
`price_observations`, which stores the base quantity beside the amount
([ADR 0020](../adr/0020-price-promotion-by-rule.md)).

**Survey of the stored artifacts (read-only aggregates, 2026-09-26).** In CORE,
source `sbi-shinsei-bank` has 29 `exchange-rate` artifacts, all with
`artifact_key` `raw-exchange-rate.json`, role `sanitized_provider_capture`,
declared media type `application/json` and a fetch unit, over 17 distinct
payloads of nearly constant size (a 5-byte spread). The same 29 runs carry the
yen-deposit artifact that `sbi-shinsei-yen-deposit-account` 0.1.1 parses
successfully, so the runs are successful and failure-free. **Not surveyed
from CORE:** the currency list, the `customerCategory` values and whether
`transactionTime` is present. Those live only in the payload bytes, which are
in R2, and D1 holds none of them. The shape was observed on 2026-09-27 by
replaying stored captures instead (below).

**Parser 1.0.0** (`packages/parsers/src/parsers/sbi-shinsei-exchange-rate.ts`,
`coverage-v1` from migration 0053):

- The accepted shape is exactly the collector's validator; an unknown field
  at any level fails the artifact. The root header may carry a rotated
  `newToken`, as the collector allows. The wrapper's `errorInfo` must not name
  an error, as in the other SBI Shinsei parsers.
- Each row gives three valuation observations of `sbi-shinsei:fx-board`,
  subject the currency, metrics `bank_buy_rate`, `bank_sell_rate` and
  `bank_mid_rate`, in JPY, as exact decimal text without a minor-unit amount.
  `asOf` is `transactionTime` read as Japan time when present; otherwise the
  observation has no provider time.
- `extra` keeps the row verbatim (the `customerCategory` included) and
  `_kogane.quoteBasis: "not-stated"`: the payload never says whether a rate is
  per 1 or per 100 units, and the parser does not infer it.
- A rate that is not a plain positive decimal string is a `row_unreadable`
  issue and the board is partial; an empty board, a duplicate currency and a
  JPY row fail the artifact.

**Observed shape (2026-09-27).** The owner's local agent replayed stored
boards through 1.0.0 and reported structure and counts only
([ADR 0028](../adr/0028-sbi-shinsei-observed-capture-shapes.md)): 67 rows of
`{currency, customerCategory, buyRate, sellRate, midRate}`, 13 currencies in
5 `customerCategory` tiers each, CHF in one row and one JPY row; and a
22-character `transactionTime`, `NNNN/NN/NN NN:NN:NN NN` (a timestamp, a
space and two characters whose meaning nobody has observed). 1.0.0 rejected
every such board: the time form was not recognised, a currency appeared once
per tier, and a JPY row was present.

**Parser 1.0.1** (migration 0056 moves the `coverage-v1` policy row, whose
`required_parser_version` is an exact match, from 1.0.0 to 1.0.1):

- A `transactionTime` of the observed 22-character shape
  (`NNNN/NN/NN NN:NN:NN NN`, digits only in the `N` places; no stored board
  has it, and 1.0.2 below matches two letters instead) no longer fails
  the board; any other unrecognised form still does. For that shape the
  observations carry no provider time, so readers use the fetch instant
  marked as the collector's; each records `_kogane.providerTimeBasis:
  "unrecognized"`, the text stays verbatim in its provider context, and one
  `info` `unknown_fields_preserved` issue names the field without its value.
  The trailing characters are never read.
- A row's identity is `(currency, customerCategory)`: every tier gives its own
  three observations, the category verbatim in `extra`; a pair listed twice
  fails the artifact. The claim expects rows × 3 over all tiers (198 for the
  observed shape).
- A JPY row is skipped with an `info` `row_unreadable` issue of impact `none`
  and is not counted, so the board stays complete. A board with no quote row
  left is refused like an empty one.

**Parser 1.0.2 (2026-09-27; migration 0059 moves the policy row from 1.0.1
to 1.0.2).** A `replay-diagnostics` run after 1.0.1 was deployed selected 17
stored boards and refused all 17 with "provider timestamp format is not
recognized" (33 `error` and 0 `ok` parse runs of the parser; all 17 are
importer-era captures): the stored `transactionTime` is
`dddd/dd/dd dd:dd:dd aa`, 22 characters ending in a space and **two
letters**, and 1.0.1 had assumed two digits, which no board carries
([ADR 0028 amendment](../adr/0028-sbi-shinsei-observed-capture-shapes.md#amendment-2026-09-27-the-two-trailing-characters-are-letters-parser-102)).
1.0.2 matches exactly that shape, two ASCII letters in either case, and
refuses the two-digit form again; everything else is as 1.0.1 (no provider
time, `providerTimeBasis: "unrecognized"`, one `info` issue without the value,
the text verbatim in the provider context). After deploy the repair lane's
cyclic scan creates a 1.0.2 job for every stored board without an operator
step; a failed 1.0.1 job does not block it, because jobs are keyed by parser
version.

**Screens and public pages (2026-09-27, structure only).** The logged-in top
shows 5 currencies with a mid rate only, each row labelled by a number and
the currency's name, and a minute-precision update time. The logged-in FX
savings page shows 13 currencies (USD, EUR, CAD, AUD, GBP, NZD, SGD, HKD,
ZAR, NOK, CNY, TRY, BRL) with buy, mid and sell, notes that the rates are
periodic reference values, states its fee per base currency unit, and shows a
minute-precision time. The public rate page
(<https://www.sbishinseibank.co.jp/retail/gaika/exchange_rate_fx.html>) shows
the same 13 with TTS, TTB and mid, in yen, with its fee per 1 base currency
unit; the beginners' page
(<https://www.sbishinseibank.co.jp/retail/gaika/feature/beginner/>) works a
fee example per 1 USD. No screen shows seconds or the two letters, none shows
CHF or JPY, and none shows a per-100 currency. The basis this gives is
recorded as the provider's public documentation in the
[ADR 0020 amendment](../adr/0020-price-promotion-by-rule.md#amendment-2026-09-27-the-quote-basis-from-the-providers-public-pages):
the 13 listed currencies are quoted per 1 unit; CHF is on no page.

**Limits.** The board is a customer rate tiered by `customerCategory`, not a
market reference. The parser picks no tier; the price rule reads the tier the
same run's balance summary states as the owner's stage (ADR 0031, next
section).
The board's own time is not known (the two trailing letters' meaning is not,
and no screen shows them), so the fetch instant stands in. The provider's
public pages quote the 13 listed currencies per 1 unit, but that is general
documentation, not the owner's confirmation per currency, and CHF is on no
page; the price promotion lane admits them only in the stage the same run
states (ADR 0031), and the manual table `SBI_SHINSEI_FX_QUOTE_BASIS`
(`packages/domain/src/price-sources.ts`) stays empty. The FX
policy that will value with this board is named `fx-sbi-shinsei-mid-v1` so
the caveat travels with every result that uses it.

**What admits a currency.** Since ADR 0031, the provider states both sides:
see the next section. The manual table `SBI_SHINSEI_FX_QUOTE_BASIS` stays as
an override, empty; an entry there names a currency, its tier, its basis and
its `evidence`, in a change that amends ADR 0020.

## Stage category and the board tier (ADR 0031, 2026-09-27)

Every run also stores `IFTP_TopAdapter/getBalanceSummaryAndStage` as the
`balance-summary-and-stage` artifact (`raw-balance-summary-and-stage.json`,
schema `sbi-shinsei-balance-summary-v1`). Its
`category.responseParam.customerCategory` is the customer's Step-Up stage
(the top page is a different response and has no category block). The owner
confirmed on 2026-09-27 that the board's 5 `customerCategory` values are the 5
stages.

**Observed 2026-09-27** (the owner's agent; structure and match results only):
on a stored run of 2026-09-10, on the live API in one session and on the
logged-in FX savings page, the stage is a one-character string in the board's
own scheme and is strictly equal to exactly one of the board's 5 codes; of the
session's 5 USD rows, the one with that code is the one whose buy and sell
rates the FX page shows (the mid rate is the same in all 5). The page labels
the stage 「今月のステージ」, so it can change monthly. The board has 67 rows:
13 currencies with 5 rows each and CHF and JPY with one row each; CHF, BRL and
JPY are not on the FX page. The same artifact also stores the customer's
names under `summary.responseParam` in R2, kept as the provider shows them
(ADR 0029, amendment 2); this parser does not read them.

**Parser `sbi-shinsei-balance-summary-and-stage` 0.1.0**
(`packages/parsers/src/parsers/sbi-shinsei-balance-summary-and-stage.ts`):

- Validates the response exactly as the collector does; an unknown field
  fails the artifact.
- Emits one observation: valuation kind, account `sbi-shinsei:customer`, subject
  `customerCategory`, metric `provider_customer_category`, currency `XXX` (no
  currency), no amount, the category verbatim (string or number) in
  `extra.customerCategory`, and nothing else from the page (the category block's
  allowance and fee fields are validated only). An absent, null, empty, boolean
  or structured category fails the artifact.
- Emits nothing else: the customer's names, the summary balances and the
  branch are validated only (nothing uses the names; the top page already
  reports the balances).
- No snapshot policy row: no current or dated state selects the observation.
- Identity: from policy 2 neither `sbi-shinsei:customer` nor
  `sbi-shinsei:fx-board` is an account; they map as `aggregate` statements,
  not deposits ([ADR 0076](../adr/0076-sbi-shinsei-non-account-identity.md),
  [identity sources](../identity-sources.md)).

**Price rule.** A board row of one of the 13 per-1-unit currencies is
promoted when its `customerCategory` is strictly equal (same JSON type and
value) to the stage category the same fetch run's published balance summary
states; exactly one distinct stage must be stated. A row of another code
counts `tier_unmatched` (a currency listed once in another code has no owner's
rate on that board, and nothing stands in for it); a row whose run states no
stage, or more than one, counts `stage_unstated`; CHF and JPY stay
`unsupported_currency`. See
[calculation and reports §1](../calculation-and-reports.md#price-sources-provider-claims-promoted-by-rule).

**Limits.** If the two notations ever diverged, no row would be promoted (every
per-1-unit row `tier_unmatched`), and a mapping between two notations would be a
new decision. The owner can check an admitted tier: its buy and sell rates
should equal the rates the logged-in FX savings page shows at the same time. A
board parsed before its run's balance summary is not judged while that page's
stage job can still run: the lane stops before it (`stage_pending`) and judges
it once the job publishes or fails. A board judged when its run had no stage (no
page, a refused page, a failed job) is `stage_unstated` and is not re-examined
without a cursor reset. A v2 registration made before ADR 0031 deploys keeps its
balance summary without a dataset, so that run's board finds no stage.

## Parse status in production (2026-09-26)

Read-only aggregate counts of the production CORE store, taken while adding
the SBI Shinsei bank debit adapter to card settlement review
([bank adapters](../card-settlements.md#bank-adapters),
[ADR 0018](../adr/0018-sbi-shinsei-bank-debit-adapter.md)):

- `top-accounts-balance-and-activity`: 29 stored captures. Parser
  `sbi-shinsei-top-balances-and-activity` 0.1.1 rejected all 29 (parse run
  status `error`, job code `parser_rejected`); 25 of them had also been parsed
  by 0.1.0, and all 25 of those runs ended in `error` too.
- `yen-deposit-account`: 29 stored captures, all 29 parsed by
  `sbi-shinsei-yen-deposit-account` 0.1.1 (`ok`); the 25 earlier 0.1.0 runs
  ended in `error`.

So no published SBI Shinsei transaction observation existed, and the card
settlement adapter admitted nothing.

**Cause and release (2026-09-27).** The owner's local agent replayed two
stored captures (one from the importer era, one recent) and reported
structure and counts only
([ADR 0028](../adr/0028-sbi-shinsei-observed-capture-shapes.md)): the key sets
match 0.1.1's exactly, `activity.responseParam.fromDate` is present as
`YYYY/MM/DD`, `toDate` is an empty string, and `activityDetails` has 10 rows
in both. 0.1.1 demanded both window ends or neither, so the replay throws
`incomplete activity window`; that is the whole cause of the 29 rejections.
CORE itself still keeps only `parser_rejected` for a throw, never the reason.

`sbi-shinsei-top-balances-and-activity` 0.1.2 reads a stated `fromDate` with
`toDate` as an empty string as a window whose end the provider did not state:
the start still bounds every posting date, no end is checked or invented, and
every observation of the activity block records `_kogane.activityWindowEnd:
"not-stated"`. An absent or null `toDate` beside a stated start was not
observed and is still refused. Every other rule is unchanged. After deploy the
repair lane's cyclic scan creates a 0.1.2 job for each stored capture and a
1.0.1 job for each stored board with the `exchange-rate` dataset, so both are
re-parsed without an operator step (or at once through a replay plan per
dataset). 1.0.1 matched no stored board (the time ends in letters, not
digits); 1.0.2 and migration 0059 replace it, and the repair lane creates
1.0.2 jobs the same way.

**Limits.** The activity window's end is not known; only its start is
enforced. The replay reported the first failing check only, so whether every
stored capture passes the later checks is known only once the new version's
jobs run; a remaining refusal shows as `parser_rejected` on them, and CORE
stores no reason for it. Its cause is found the same way this one was: by
replaying the stored captures with `replay-diagnostics.ts` ([operations:
replaying a parser rejection](../operations.md#replaying-a-parser-rejection)),
which prints a closed category and a shape summary per capture and no values.
Until that is run for a remaining refusal, its cause stays unknown and the
parser's rules stay as they are
([ADR 0004](../adr/0004-payment-type-shapes-from-evidence.md)). Production was
not read for this release.

## Activity parser 0.1.3: the provider-id origin (2026-10-09)

`sbi-shinsei-top-balances-and-activity` 0.1.3 records
`_kogane.identityOrigin: "provider-id"` on every activity row; the external id
stays the provider's `txnReferenceNo` exactly as received, and nothing else
changes
([ADR 0018 note](../adr/0018-sbi-shinsei-bank-debit-adapter.md#2026-10-09-release-013-records-the-provider-id-origin),
[observations](../observations.md#sbi-shinsei-activity-rows-record-the-provider-id-origin-activity-parser-013)).
It lets ADR 0054's rule 2 admit an SBI Shinsei debit that a 0.1.3 run stored,
so a person can accept it in card settlement review; debits a 0.1.2 run stored
are still refused (`identity_origin_unrecorded`).

The owner confirmed on 2026-10-09, from read-only aggregate queries of the
stored captures, that in the captured range every reference was re-observed
across many captures with none missing, the stored external id always equal
to the reference, no reference twice in one capture and no reference with
different provider fields in different captures. Nothing shows the provider
never reuses a reference later; a reused reference would collide with the
earlier one's holder rather than count twice (ADR 0018 note).

**Deploying is the re-parse.** The release is deployed by the CD release of the
commit that merges it or of a later one
([joined releases](../ci-cd.md#continuous-deployment)); the
repair lane then re-parses the stored captures, as it did for 0.1.2 above, and
rows of 0.1.2 runs stay refused; once the repair lane has re-parsed a capture
under 0.1.3, its 0.1.3 rows are admissible instead. Production was not read for
this release.

## Balance-summary parser 0.1.2 (2026-11-09)

Authenticated ordinary Top-page navigation observed the optional string fields
`hyperDepositBalance` and `yenDepositBalance` in
`responseParam.summary.responseParam` of the existing
`getBalanceSummaryAndStage` response. The collector's validator and the parser's
independent summary validator both rejected these previously unknown fields
([issue 1215](https://github.com/risu729/kogane/issues/1215)). The collector
README records the read-only production-manifest corroboration and its limits.

Parser `sbi-shinsei-balance-summary-and-stage` 0.1.2 now validates the two
fields alongside the earlier summary shape. The sole published observation
remains the amount-free customer stage category. Neither aggregate is
interpreted or emitted as an additional balance, and unknown fields or
structured summary values still fail closed. Synthetic regression tests compare
the entire parser output with and without the new fields and follow a collector
handoff through shared DATA, registration and publication. Production recovery
remains unverified until a post-deploy collection and its publication/freshness
checks succeed.

## Deposit-contract holdings observation (2026-11-09 20:47 UTC)

An authenticated ordinary Chrome session inspected the current account's yen and
foreign-currency deposit holdings through the site's visible navigation. This is
a dated account observation for
[issue 1242](https://github.com/risu729/kogane/issues/1242), not a statement
that these products are unavailable or that other accounts hold none. Only
request shapes, response keys/types and counts are recorded below.

### Yen deposit holdings

From Yen Deposit TOP, the visible `保有商品の手続き・明細` control opened
`円預金保有商品照会`. The page issued:

```text
POST /SFC/app/AIYD_YenDepositAdapter/getYenProductDetails
requestParam: {
  moduleCode: "ALL", inquiryType: "F", uniqueRefNo: "",
  pageNo: "1", sortOrderType: "DDA"
}
```

The JSON response had this shape:

- `responseParam.sdBalance`, `fcyCASABalance`: strings.
- `responseParam.savingsDetails`: 16 objects with string fields `accountNo`,
  `balance`, `yenEqui`, `currency`, `productCode`.
- `responseParam.tdDetails`, `sdDetails`, `debuntureDetails`, `loanDetails`:
  empty arrays; no nonempty item schema was observed.
- `responseParam.moduleDetails`: two objects with string fields `moduleCode`,
  `moduleDesc`, `moduleBalance`.
- `responseParam.systemResponseTime`, `PSU2AvailableTimeFlag`, `recordCount`:
  strings.
- `header.adapterResultCode`: the success code `"0"`;
  `adapterErrorMessageId`, `lastCalledApi`, `lastCalledApiMessage`: strings.

No time-deposit or structured-deposit contract was listed in the inspected
holdings view. The savings rows are ordinary account information, not evidence
of a term contract. `recordCount` was present despite empty contract arrays;
its relationship to contracts and pagination was not established, so it is not
used as a contract count or proof of completeness.

### Foreign-currency deposit holdings

From Foreign Deposit TOP, the holdings view opened
`外貨預金保有商品照会`. The page issued:

```text
POST /SFC/app/AIFD_ForeignCurrencyDepositsAdapter/getForeignCurrencyProductDetails
requestParam: {
  moduleCode: "ALL", currencyType: "ALL", inquiryType: "F",
  pageNo: "1", sortOrderType: "DDA", uniqueRefNo: ""
}
```

The JSON response had this shape:

- `responseParam.accountsNewOverview.sdBalance`, `fcyCASABalance`: strings.
- `responseParam.accountsNewOverview.savingsDetails`: 16 objects with the same
  five string fields as the yen response's savings rows.
- `responseParam.accountsNewOverview.tdDetails`, `sdDetails`,
  `debuntureDetails`, `loanDetails`, `moduleDetails`: empty arrays; no nonempty
  item schema was observed.
- `responseParam.recordCount`, `freeTransferCount`, `customerCategory`,
  `systemResponseTime`, `atmFee`: strings.
- `header.adapterResultCode`: the success code `"0"`;
  `adapterErrorMessageId`, `lastCalledApi`, `lastCalledApiMessage`: strings.

The holdings view showed `表示可能な明細はございません。 ( FD0071E )` and listed
no time-deposit or structured-deposit contract. Neither this empty state nor
the first-page response establishes a nonempty contract schema, pagination
semantics or a general collection-completeness rule.

### Outcome and implementation boundary

The inspected account held no time-deposit or structured-deposit contracts in
either holdings view. Under issue 1242's instruction to stop when none are held,
this slice records the observation and leaves collection unsupported. The
provider offers the products, so the provider data-type catalogue continues to
list `term_deposit` as `not_collected`, now linked to issue 1242. The catalogue
records provider capabilities rather than live holdings; it gains no new status
and does not mark these products collected because this account held none.

Neither route becomes production-enabled, and no read allowlist, collector,
parser, publication policy or collection schedule changes. If holdings change,
resume issue 1242 with observation of the held contracts: establish their item
schemas, currency/principal/rate/start/maturity fields, totals and pagination
before enabling daily capture and publication. This observation does not supply
those semantics and does not prove a successful production collection.

### Daily usage checks (2026-12-24)

This replaces "neither route becomes production-enabled" above. After its other
reads, a scheduled run now sends the two requests observed above once each, to
answer two [usage checks](../collection.md#usage-checks-adr-0152)
([ADR 0152](../adr/0152-usage-checks.md)). Neither response is stored.

| Check                  | Read                               | Lists                                                      |
| ---------------------- | ---------------------------------- | ---------------------------------------------------------- |
| `yen-term-deposit`     | `getYenProductDetails`             | `responseParam.tdDetails`, `sdDetails`                     |
| `foreign-term-deposit` | `getForeignCurrencyProductDetails` | `responseParam.accountsNewOverview.tdDetails`, `sdDetails` |

A row in either list of a successful answer is `in_use`, whatever else it holds;
two empty lists are `unused`; anything else, such as a failed read or a missing
list, is `unreadable`. A read that fails, takes over 30 seconds or answers over
256 KiB leaves its check unreadable and never affects the run. The lists are not
read, so the checks are `unreadable`, when a core read failed or the run's
ten-minute deadline passed. A run that got no core response reports no check.

The core `getYenDepositAccount` response has `tdDetails` and `sdDetails` too. A
row there also makes the yen check `in_use`; empty lists there prove nothing,
because whether that response lists a contract at all has not been observed.

Known limit: only the first page is read, as the site does when the page opens.
How the bank pages these lists has not been observed, so a contract listed only
on a later page would read as `unused`.

No contract has been observed, so `term_deposit` stays `not_collected` and issue
1242 stays open. Until 2026-12-24 a contract row in the core response failed its
schema, left the run partial and kept all of its balances unpublished. Now the
response is stored as sent, and `sbi-shinsei-yen-deposit-account` 0.1.3 reads
the savings rows as before and records that the contract is not read, so the
savings balances stay current. Where else the bank would show the contract's
money, for example in `debitAccountDetails`, is unobserved. Any other unknown
field still fails the schema.

## Online monthly PDF report observation (2026-11-09)

Ordinary authenticated Chrome navigation from TOP to `お取引レポート` issued
`POST /SFC/app/AIAI_AccountInfomationAdapter/getStatementReport` with JSON
`{requestParam:{}}`. The response had exactly `responseParam` and `header`.
The response parameters were string fields `postingDate`, `mailID`,
`eStatementStatus`, `mfReportStatus`, `slPostingDate` and `periodDetails`, an
array of `{month:string, year:string}`. All eight unique offered periods used
four ASCII digits for the year and two zero-padded digits for the month. The
UI initially displayed three PDF links; the response list, rather than that
visible default or the public 60-month maximum, is the collection inventory.

Clicking a visible PDF issued
`POST /SFC/app/AIAI_AccountInfomationAdapter/downloadStatement` with JSON
`{requestParam:{year:string,month:string}}`, selected from that list. The
response parameters were string fields `postingDate`, `month`, `year`,
`fileName`, `fileSize`, `fileStream`. Both routes used a string
`header.adapterResultCode`; the successful download's code was `"0"`.
The returned year/month exactly matched the request. In-memory base64 decoding
of `fileStream` produced a `%PDF-` prefix, and its byte length equalled the
numeric `fileSize`. No filename, personal period, PDF contents, account value,
registration-setting value, cookie or token is reproduced here.

The scheduled collector now reads the offered inventory in its existing browser
session, captures missing reports and rechecks the newest offered month. It
validates the observed shapes and stores private PDF bytes with month/size/hash
metadata; report content is not parsed. The metadata parser emits only
`evidence-only` coverage and no financial observations. Existing registered
months act as the checkpoint, so no new state store or request window is added.
The limits, revision policy, independent-month eligibility and remaining
production acceptance are recorded in
[ADR 0097](../adr/0097-sbi-shinsei-monthly-report-evidence.md).

## Selected-period savings history observed 2026-11-10

The owner-authorized same-page browser observation covered yen savings, SBI
Hyper Yokin and foreign savings, including a foreign account whose selected
period was explicitly empty. No provider account identifiers or values are
recorded here.

- Read:
  `POST /SFC/app/IFAI_AccountAdapter/getCasaAccountActivitySpecificPeriod`.
- Request:
  `{requestParam:{accountNo:string,type:"1",fromDate:string,toDate:string,eventType:"3"}}`.
  Dates use `YYYYMMDD`; the selected range was the first day of the same month
  two years earlier through the current Tokyo day. The visible form accepted
  that first day and rejected the previous day, explaining that activity is
  available from today back to the same month two years earlier.
- Account selection uses the selected savings account's `accountNo`.
  Yen/Hyper and foreign-account selection produced the same request shape.
  Ordinary yen, Hyper and USD results matched the screen's row counts.
- Root response: `requestParam.accountActivityDetails:[]`,
  `responseParam:{activity,memoInquiry,summaryColumnTransformation,sysTimeForCsvDownload:string}`,
  and `header.adapterResultCode:"0"`.
- Each populated wrapper has `requestParam:{nationalid:string}`,
  `responseParam:object`, `header:{referenceNo,systemCode,langCode}` (strings),
  and `errorInfo:{statusID:"00000",statusMessage:string}`.
- `activity.responseParam` has strings
  `type,fromDate,toDate,purgeflag,currentBalance,accountNo,currency` and
  `activityDetails:array`. The populated selected-period response has
  `type:"1"`, slash-separated date echoes and `purgeflag:"Y"`; the flag's
  business meaning was not established.
- Every money row has strings
  `txnReferenceNo,description,credit,debit,postingDate,balance,tradeTypeCode`.
  The inactive debit/credit column is an empty string. Native currency is
  retained; no yen conversion is substituted for foreign activity.
- The initial response includes every money row for the selected range. The UI
  presents thirty at a time. Initial
  `memoInquiry.responseParam.memoInquiryDetails` has up to thirty
  `{txnReferenceNo,memo}` string records; initial
  `summaryColumnTransformation.responseParam.descriptionTransformDetails` has up
  to thirty `{txnReferenceNo,descriptionTransform}` string records.
- Selecting a subsequent screen page posts to the same route with
  `type:"0",eventType:"1"`, the same selected dates, and
  `accountActivityDetails` containing up to thirty string records
  `{txnReferenceNo,description,tradeTypeCode}`. Its `activity` wrapper's
  four children are empty objects. The memo and transformation wrappers
  enrich the selected rows; this does not supply additional money rows.
- The observed empty response has `activity.errorInfo.statusID:"30024"`,
  all seven activity strings empty, `activityDetails:[]`, and only
  `activity` plus `sysTimeForCsvDownload` in `responseParam`.
  Memo and transformation wrappers are absent. The UI explicitly reports
  an empty result. Account, currency and dates must come from the validated
  request scope; an empty echo is not a zero balance.

The scheduled container path now uses one selected-period read per savings
account in the existing top overview inventory. It retains a sanitized raw
response and a request-bound derived artifact per account, with unit reports
and date ranges. CSV and enrichment-page reads are unnecessary for the monetary
history and remain unused. Unknown shapes or codes make that account partial.
See [ADR 0095](../adr/0095-sbi-shinsei-selected-period-history.md). This is
implementation and browser-shape evidence; a production scheduled run and
published counts have not been verified.

A refused account's `sbi-shinsei-collection-failure` log line names why, in
closed values only (2026-12-20,
[issue 2027](https://github.com/risu729/kogane/issues/2027)):
`diagnostics.stage` is `history-handoff`, `history-json`, `history-contract` or
`history-artifacts`; for `history-contract`, `diagnostics.contractCheck` is the
first check that refuses the answer, from the closed list
`SAVINGS_PERIOD_CHECKS` in
`services/collector-sbi-shinsei/src/period-diagnosis.ts` (for example
`activity-status`, `scope-to-date`, `row-posting-date-after-to`,
`memo-count`). `providerStatus` adds the activity `statusID` when it is a
5-digit code, and `dayOffset` adds, for a date check, the whole days from the
requested (or echoed) bound to the refused date. The diagnosis repeats the
contract's checks in a separate module so that a change to the diagnosis does
not change the `sbi-shinsei-savings-activity` parser's code digest;
`services/collector-sbi-shinsei/test/period-diagnosis.test.ts` checks that both
refuse the same answers. Neither the raw answer nor any amount, account number
or description is logged, and the stored manifest still carries only
`provider_response_invalid`.

A row can be dated after the period's end. This is inferred, not seen: on a
weekend the bank seems to list some movements of a yen account under the next
business day's date already
([issue 2027](https://github.com/risu729/kogane/issues/2027)). The refused
answers were not kept, and they are older than the closed check names above.
The stored answers read on 2026-12-25 show:

- One account has five rows of one kind whose `txnReferenceNo` is lower than
  that of a row with an earlier date, so each was issued before its own posting
  date. No other account has one.
- Two of the five are from the time this history is collected. Each of the
  three refused runs, all on a weekend in Japan, falls between such a row's
  issue and its date. The one other scheduled run in those spans failed as a
  whole for another reason, and a weekend without such a row had no refusal.
- In one of the refused runs the account's balance in the top overview did not
  hold the row yet.

The contract therefore accepts a row dated up to 14 days after the end
(`isNotYetPosted`; the longest run of bank holidays was ten days). The raw
answer keeps the row, and the parser leaves it out with a `row_unreadable`
issue of impact `none`. A run whose period reaches the date lists it again, and
it is read then. An answer that holds only such rows is complete and empty:
nothing is posted in its period.

The top page's latest ten rows state no end date, so
`sbi-shinsei-top-balances-and-activity` can still read such a row early, under
its coming date. It covers one account, whose history has no such row.

The account-coverage view currently attributes cells from observation rows only.
A complete-empty savings history has no transaction observation, so this cell
remains in the view's unattributed list. Its exact account/currency/request
range remains in the derived artifact, and its hashed account unit, terminal
report, dated ranges and complete-empty parser claim retain the evidence.
No amount or synthetic statement observation is created to force attribution.

## Importer-era snapshots superseded (2026-11-19)

The last captures the retired R2 importer stored (fetch run 716,
2026-09-10 21:01 UTC) carry the unit `primary`; native runs carry no unit.
Until this fix the importer's capture stayed a current snapshot beside the
native one, so dated reported state showed each deposit account's 2026-09-10
balance next to its current one, and collection quality showed the
importer's `primary` cells as current. Snapshot ranking now treats the two as
one partition for the three container datasets
([ADR 0109 amendment](../adr/0109-sbi-supplemental-unit-eligibility.md#amendment-2026-11-19-sbi-shinseis-importer-partition-joins-the-native-one)).
Collection quality still keys cells by the stored unit: the `primary` cells
remain, now `no-current` (`no_current_capture`), and the account view lists
their periods as `newest-not-current`, aged from the importer's capture.
Daily runs have ended `success` again since the balance-summary fix of
2026-11-09 ([#1257](https://github.com/risu729/kogane/pull/1257)); run 1911
(2026-11-18 21:00 UTC) is current for every dataset.

## Transfers between own accounts (observed 2026-12-24)

Read from the stored `sbi-shinsei-savings-activity` rows in production, as
counts and shapes only. A transfer between two accounts of the same customer is
two rows, one per account:

| Field            | Debit                                                                  | Credit                                                           |
| ---------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `tradeTypeCode`  | `RAF`                                                                  | `RCM`                                                            |
| `description`    | `ＮＥＴ 資金振替-` and the 15-digit number of the **credited** account | the same text and the 15-digit number of the **debited** account |
| `txnReferenceNo` | 10 digits                                                              | the debit's reference plus one                                   |

The text has an ASCII space and an ASCII hyphen; the letters are full width.
The 15 digits are the same number the collector stores in `source_account`
(`sbi-shinsei:<15 digits>`).

- 54 transactions carry one of the two codes. 52 carry the text; the other 2 are
  US dollar debits with no counterpart text.
- The 52 form 26 pairs that name each other with consecutive references. No row
  fits two pairs. 23 are yen to yen on one date with equal amounts; 3 are yen to
  US dollar.
- No capture of one transaction disagrees with another on its amount, currency,
  date, text or code.

`statedCounterpart` (`packages/domain/src/stated-counterpart.ts`) reads exactly
this shape and answers nothing for any other. The rule that uses it is
[ADR 0154](../adr/0154-own-transfer-auto-rule.md).

A transfer to or from **another bank** prints the holder on the other side, in
halfwidth kana, and no account number:

| `tradeTypeCode` | Side   | Text before the holder | Transactions |
| --------------- | ------ | ---------------------- | ------------ |
| `REB`           | credit | `振込・振替:`          | 18           |
| `RCE`           | credit | `ことら` and one space | 4            |
| `RAH`           | debit  | `ことら` and one space | 3            |

## Regular maintenance (2026-12-26)

The bank's maintenance page
([Japanese](https://www.sbishinseibank.co.jp/news/news22.html),
[English](https://www.sbishinseibank.co.jp/news/news48.html)) lists a stop of
every PowerDirect service, and so of the sign-in, on the second and the last
Sunday of each month from 00:30 to 06:00 JST. The Japanese page says that start
and end can move by up to about an hour. The English one adds "the next day" to
the times; the early morning of the Sunday itself is meant, as a run showed. The
other regular windows end by 05:00 or stop only transfers or ATMs, so they do
not reach the daily run at 06:00 JST.

Only stored copies of the two pages could be read, the English one from
2026-10-23, because the site answers a direct request from a cloud host with
HTTP 403. The live page still has to confirm the times. A run requested inside
the window of the last Sunday of December could not open the login page, which
agrees with them. Most daily runs at 06:00 JST on such a Sunday succeeded, but
not all.

Three maintenance rules follow from this, each from 00:30 to 07:00 JST: second,
fourth and fifth Sunday. The hour after 06:00 is the shift that the bank
allows for. A rule cannot say "last Sunday", so the fourth Sunday also waits in
a month that has five. On these days the daily run starts at 07:00 instead of
06:00 JST. A page that states 06:00 as the end is no reason to take the extra
hour away; if the bank moves its window, the rules move with it.
