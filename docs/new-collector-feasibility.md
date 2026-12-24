# New collector feasibility, 2026-12-21 UTC

The [backlog](https://github.com/risu729/kogane/issues/440) had 52 open
new-source issues in the range #455–#510 at this check. Each entry below
links to its assessment, including the provider references and a next check.
This is a dated research record. Track subsequent work on each issue.

The owner requested these checks alongside repairs to existing collectors.
At 14:27 UTC the owner authorized ordinary sign-in and read-only web
implementation. At 14:30 UTC the owner prioritized EPOS and services that
already send login or usage notices to Fumi. Such notices help prioritize
the work. They establish neither statement coverage nor a transaction to
add to an existing ledger.

## Interpreting the evidence

- A public guide establishes what a provider offers. Unless an assessment
  explicitly records an authenticated check, the member screen and response
  format still need verification. A login outcome on an identity provider
  does not verify access to the destination service.
- A previous sign-in on a familiar device can depend on browser state.
  A challenge with no observed cause is still unidentified. Stop at
  additional verification, unclear submission results or account changes.
- The
  [EPOS check](https://github.com/risu729/kogane/issues/480#issuecomment-7915844790)
  reached the member screens via Pateat. A separate production run must
  establish access in the collector runtime. See
  [adding a collector](new-collectors.md) for the parser, wiring and acceptance
  checks.
- Keep a MoneyForward link while it supplies unique history, product coverage
  or fresher data. Match scopes and reconcile overlap before considering
  removal. Read-only status checks never request a refresh or remove a link.

### EPOS payment history follow-up at 15:05 UTC

In the same authenticated browser, the inquiry link from current payments opened
`/memberservice/pc/paymenthistoryreference/paymenthistoryreference_preload.do`.
The heading `過去12ヵ月のお支払履歴照会` covers a rolling view. A single
`table.table01` had a TH row for `お支払日`, `お支払額`, `お支払方法` and an
empty heading. Its TD rows showed `YYYY/M/DD` or `YYYY/MM/DD`, an integer amount
in yen, `口座引落` and a blank cell. There was no visible next link. The number
of rows does not establish one per month. No other payment method or explicit
empty history was observed.

These are reported card payments, separate from scheduled bills, usage and
the bank's debit. An implementation must keep them non-additive. An absent
month does not imply a zero payment.

## Payments, accounts and member portals

| Source                                                                                             | Assessment                                                                                                                                                      |
| -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [PayPay #455](https://github.com/risu729/kogane/issues/455#issuecomment-7916316669)                | The consumer app offers a monthly CSV with exclusions. Expiring points and available balances need separate observations.                                       |
| [SBI Sumishin Net Bank #456](https://github.com/risu729/kogane/issues/456#issuecomment-7916319984) | Check account selection and CSV coverage. Passkey sign-in has worked in a browser. Approval depends on device and settings.                                     |
| [MUFG Bank #457](https://github.com/risu729/kogane/issues/457#issuecomment-7916322920)             | Per-account CSV is documented. Browser login can require a registered phone. Check passbook coverage and holdings separately.                                   |
| [My Digital Connect #458](https://github.com/risu729/kogane/issues/458#issuecomment-7916325955)    | Check the card selector, billing state and CSV. Up to 15 months are documented. Some sign-ins required additional verification.                                 |
| [Mercari #459](https://github.com/risu729/kogane/issues/459#issuecomment-7916328580)               | Check completed sales in the browser. Web usage history omits sales deposits. Merpay balance history requires the app.                                          |
| [Smart EX #460](https://github.com/risu729/kogane/issues/460#issuecomment-7916342664)              | Check purchase history and point expiry separately. An unfamiliar browser can trigger a one-time password.                                                      |
| [Recruit ID #461](https://github.com/risu729/kogane/issues/461#issuecomment-7916345419)            | Check the web points breakdown after passkey sign-in. Separate limited awards from shared loyalty balances.                                                     |
| [APA Hotel #462](https://github.com/risu729/kogane/issues/462#issuecomment-7916348408)             | My Page has a point history with expiry. Past password sign-ins involved a person. Verify remaining lots separately.                                            |
| [d POINT CLUB #463](https://github.com/risu729/kogane/issues/463#issuecomment-7916350752)          | Check the two types of points independently. History spans up to 13 months. The one-year expiry view caps the number of entries.                                |
| [Q-move #466](https://github.com/risu729/kogane/issues/466#issuecomment-7916353460)                | The Chrome sign-in form showed a CAPTCHA frame. Whether solving it is required on every visit remains unknown. The adjustable ride history defaults to 30 days. |

## Banks, cards and wallets

Except for EPOS, this section summarizes public documentation. The issue
links give the evidence and the next test. A documented download still
needs a supported way into Kogane.

| Source                                                                                        | Assessment                                                                                                                                                                                                                                        |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Japan Post Bank #475](https://github.com/risu729/kogane/issues/475#issuecomment-7915503720)  | Try official browser CSV. The ordinal in the [sample](https://www.jp-bank.japanpost.jp/direct/pc/guide/dr_pc_gd_meisai.html) resets per export. Verify empty results and coverage per account type. Email verification can require the holder.    |
| [Minna Bank #476](https://github.com/risu729/kogane/issues/476#issuecomment-7915536618)       | [Registered phone authentication](https://cs-faq.minna-no-ginko.com/faq/show/638?category_id=60&site_domain=default) limits direct access. Check a one-year PDF for separate Saving and Box rows before using any savings total.                  |
| [Bank of Kyoto #477](https://github.com/risu729/kogane/issues/477#issuecomment-7915542655)    | Use Smart Passbook CSV/PDF with the holder. The [bank](https://www.kyotobank.co.jp/kojin/directb/security/) advises against storing passwords in the cloud. Web history varies by deposit type.                                                   |
| [Westpac #478](https://github.com/risu729/kogane/issues/478#issuecomment-7915547381)          | Check pending and posted rows in an [Online Banking export](https://www.westpac.com.au/faq/business-how-export-detailed-transaction-history/). A sign-in code may be required. Open Banking needs an accredited recipient.                        |
| [Wise #479](https://github.com/risu729/kogane/issues/479#issuecomment-7915555497)             | [Personal API tokens](https://docs.wise.com/guides/developer/auth-and-security/personal-api-token) cover business profiles. Assisted statements require password confirmation. Check the transfer list separately for externally funded payments. |
| [EPOS #480](https://github.com/risu729/kogane/issues/480#issuecomment-7915844790)             | Observed PC monthly shopping and explicit empty rows, current and next bills, prior payments, points and a dated prepaid balance. Nonempty prepaid movements and unattended authentication remain open.                                           |
| [JP BANK Card WEB #481](https://github.com/risu729/kogane/issues/481#issuecomment-7915568035) | Check one downloaded cycle against the [statement fields](https://wwws.jp-bank.japanpost.jp/credit2/member/meisai_guide.html) after excluding Vpass overlap. A confirmed bill can change. The earlier HTTP 403 did not prove CAPTCHA.             |
| [Rakuten Card #482](https://github.com/risu729/kogane/issues/482#issuecomment-7915594604)     | Compare combined and per-card [e-NAVI downloads](https://www.rakuten-card.co.jp/service/bill/) for the same month. Desktop CSV is limited to confirmed cycles and can split a purchase across lines.                                              |
| [Rakuten Points #483](https://github.com/risu729/kogane/issues/483#issuecomment-7915599682)   | [PointClub](https://point.rakuten.co.jp/guidance/historycheck/) shows one year of mixed activity. Separate pending awards and campaign deadlines. Resolve [extraction permissions](https://corp.rakuten.co.jp/copyright/) before scheduling.      |
| [Rakuten Cash #484](https://github.com/risu729/kogane/issues/484#issuecomment-7915605738)     | Verify a permitted breakdown of [Basic, Premium and salary](https://cash.rakuten.co.jp/howto/type/) balances. A history status may represent either a pending or a completed event.                                                               |
| [Amazon Japan #485](https://github.com/risu729/kogane/issues/485#issuecomment-7915613752)     | [Conditions of use](https://digprjsurvey.amazon.co.jp/csad/help/node/GLSBYFE9MGKKQXXM) exclude automated extraction tools from the standard license. Check for a permitted export of gift card and point activity separately from Vpass.          |
| [Merpay #486](https://github.com/risu729/kogane/issues/486#issuecomment-7915619780)           | A web points check is plausible. [Balance history](https://help.jp.mercari.com/guide/articles/746/) requires the app. Monthly purchases omit charges, refunds, transfers and credit repayments.                                                   |
| [Mercoin #487](https://github.com/risu729/kogane/issues/487#issuecomment-7915626161)          | Check the app's [monthly report](https://help.jp.mercari.com/guide/articles/1369/) for issuer and units. Reports can cover linked Coincheck accounts and months with no trades. Mail indicates availability.                                      |
| [Mercard #488](https://github.com/risu729/kogane/issues/488#issuecomment-7915633088)          | [Credit details](https://help.jp.mercari.com/guide/articles/586/) require the app. Compare processing entries, bills and refunds to the wallet before attempting to identify a reversal.                                                          |

## Wallets, transport, passes and loyalty programmes

The linked assessments record the public evidence checked on 2026-12-21 UTC.
The Yu-yu Point and au PAY rows link member checks instead.
A visible sign-in form gives no assurance that later challenges can be
completed unattended. Existing email and download options describe what the
provider offers. An end-to-end import still needs verification.

| Issue                                                                        | Service               | Route to check                      | Evidence and limits                                                                                                                                                 |
| ---------------------------------------------------------------------------- | --------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [#467](https://github.com/risu729/kogane/issues/467#issuecomment-7915878832) | Washington Net        | Member points page                  | Email and password form. Verification after submission is open. Stays can take 72 hours to credit.                                                                  |
| [#468](https://github.com/risu729/kogane/issues/468#issuecomment-7921522656) | Yu-yu Point           | My Page with two-step login         | The balance split was checked ([record](sources/yuyu-point.md)). Expiry changed on 13 November. Keep migrated points, regular grants and family transfers distinct. |
| [#469](https://github.com/risu729/kogane/issues/469#issuecomment-7915885062) | AirAsia rewards       | Web profile or MOVE app             | A security question may apply. Confirm whether the web profile offers the expiry breakdown shown in the app.                                                        |
| [#470](https://github.com/risu729/kogane/issues/470#issuecomment-7915887582) | LINE Points           | Point Club in LINE                  | No independent desktop statement confirmed. Earning restarts the regular 180-day term, leaving campaign deadlines unchanged.                                        |
| [#471](https://github.com/risu729/kogane/issues/471#issuecomment-7915890129) | Google Store          | Store account settings              | Check the existing region and reauthentication. In Japan, trade-in credit lasts six months and promotional credit generally two years.                              |
| [#472](https://github.com/risu729/kogane/issues/472#issuecomment-7915893229) | SHARE LOUNGE          | App tickets and My Page             | Check remaining uses in the app. Counter payments fall outside app receipt issuance. Booking emails cannot prove current holdings.                                  |
| [#489](https://github.com/risu729/kogane/issues/489#issuecomment-7921517871) | au PAY                | Web history and PC download         | The web pages opened for the checked account ([record](sources/au-pay.md)). Two-step verification and CAPTCHA frequency remain open.                                |
| [#490](https://github.com/risu729/kogane/issues/490#issuecomment-7915482348) | J-Coin Pay            | Phone only so far                   | Payment details are in the app. Mizuho excludes printed statements. Bank entries cover only part of the wallet.                                                     |
| [#491](https://github.com/risu729/kogane/issues/491#issuecomment-7915485626) | AirWallet             | Registered phone                    | Compatible apps share a COIN+ balance. Another phone requires SMS. No personal web statement was confirmed.                                                         |
| [#492](https://github.com/risu729/kogane/issues/492#issuecomment-7915431192) | Global Point Wallet   | Wallet app                          | Its own ID and PIN are separate from My Digital Connect. Check for an export on the configured phone.                                                               |
| [#493](https://github.com/risu729/kogane/issues/493#issuecomment-7915425785) | JRE POINT             | Web balance first                   | Total includes limited points. One year of history requires a second password. Some limited awards omit expiry.                                                     |
| [#494](https://github.com/risu729/kogane/issues/494#issuecomment-7915489669) | ANA Pay               | Wallet app                          | History spans 12 months, with a 999-row iOS cap. ANA excludes external viewing and printing.                                                                        |
| [#495](https://github.com/risu729/kogane/issues/495#issuecomment-7915539427) | ANA Mileage Club      | Web balance and details             | Refresh the balance. Some member functions prompt again after about an hour. Check expiry by mileage group.                                                         |
| [#496](https://github.com/risu729/kogane/issues/496#issuecomment-7915542007) | JAL Pay               | My JAL Pay web statements           | App members can use the site with JMB authentication. Test statement access separately. The app total includes points.                                              |
| [#497](https://github.com/risu729/kogane/issues/497#issuecomment-7915544360) | JAL Mileage Bank      | Web history or monthly email        | The email covers balance and near expiry. The one-year web view can revise the original redemption row after a refund.                                              |
| [#498](https://github.com/risu729/kogane/issues/498#issuecomment-7915564166) | WESTER Points         | Web member portal                   | Check repeat authentication and separate basic, campaign and top-up-only points. Only the last type has no expiry.                                                  |
| [#499](https://github.com/risu729/kogane/issues/499#issuecomment-7915566599) | Wesmo!                | Existing phone only                 | A login on another device can remove registered payment details. Personal statements use the app.                                                                   |
| [#500](https://github.com/risu729/kogane/issues/500#issuecomment-7915437056) | Opal                  | Registered card download            | Up to 18 months per card, with up to 48 hours of lag. TfNSW advises against third-party website access.                                                             |
| [#501](https://github.com/risu729/kogane/issues/501#issuecomment-7915568844) | Ponta                 | PontaWeb passbook                   | One year of history. Check existing Recruit and au links before treating balances or expiry rules as shared.                                                        |
| [#502](https://github.com/risu729/kogane/issues/502#issuecomment-7915609076) | Qantas Frequent Flyer | Web Activity Statement              | Check two-factor authentication. Expiry warnings cover the last 60 days. Some transfers do not renew activity.                                                      |
| [#503](https://github.com/risu729/kogane/issues/503#issuecomment-7915611260) | United MileagePlus    | My United web account               | Award miles have no scheduled expiry. The public sign-in page leaves verification and history coverage open.                                                        |
| [#504](https://github.com/risu729/kogane/issues/504#issuecomment-7915613455) | KrisFlyer             | Existing e-statement or web profile | Delivery depends on activity or expiry. Check profile verification and distinguish contest miles and PPS Club status.                                               |
| [#505](https://github.com/risu729/kogane/issues/505#issuecomment-7915617357) | My AIRDO              | Web mileage statement               | The September migration requires a first-login password reset by the holder. Remembered login covers only some functions.                                           |
| [#506](https://github.com/risu729/kogane/issues/506#issuecomment-7915740533) | Moppy                 | Existing browser session            | A new device can require face verification. Login and qualifying earnings have separate 180-day clocks.                                                             |
| [#507](https://github.com/risu729/kogane/issues/507#issuecomment-7915745865) | Point Income          | Domestic access only                | Login changes the 180-day expiry. Same-day activity is in the monthly view. Exclude exchange history containing gift codes.                                         |
| [#508](https://github.com/risu729/kogane/issues/508#issuecomment-7915748344) | Yodobashi Gold Point  | Web account                         | The initial form showed no visible CAPTCHA. Unlinked store points are absent. Confirm history coverage after login.                                                 |
| [#509](https://github.com/risu729/kogane/issues/509#issuecomment-7915751443) | Ikyu.com              | My Ikyu points history              | A new environment can trigger SMS. Check expiry per grant and keep other loyalty programmes separate.                                                               |
| [#510](https://github.com/risu729/kogane/issues/510#issuecomment-7915440182) | Kuroneko Members      | Web member card menu                | The service is still offered. The menu depends on card issuance and shows the latest 20 entries. Check for gaps.                                                    |

## Entry pages from cloud networks, 2026-12-24 UTC

Between 14:00 and 14:27 UTC an agent opened entry pages without signing in: with
headless Chromium in a cloud session, and through Cloudflare's Browser Rendering
API. No form was submitted. A form that loads proves neither a fresh sign-in nor
a later challenge-free visit, and one refusal does not prove a permanent block.
The Browser Run binding a collector uses was not tested itself.

| Source                                                                                                                        | Cloud session                                          | Browser Rendering API                                      |
| ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ | ---------------------------------------------------------- |
| My Digital Connect [#458](https://github.com/risu729/kogane/issues/458)                                                       | Member news page loaded; the login form was not opened | Brand selection page loaded; the login form was not opened |
| WESTER Points [#498](https://github.com/risu729/kogane/issues/498)                                                            | ID and password form                                   | ID and password form                                       |
| Recruit [#461](https://github.com/risu729/kogane/issues/461)                                                                  | Email and password form                                | Email and password form                                    |
| Ponta [#501](https://github.com/risu729/kogane/issues/501)                                                                    | Same form as Recruit                                   | Not opened                                                 |
| Yodobashi [#508](https://github.com/risu729/kogane/issues/508)                                                                | Timed out                                              | Member and password form                                   |
| Smart EX [#460](https://github.com/risu729/kogane/issues/460)                                                                 | Member and password form                               | Member and password form                                   |
| JAL Mileage Bank [#497](https://github.com/risu729/kogane/issues/497)                                                         | 403, later 502                                         | Member login form, reached from the mileage detail page    |
| JP BANK Card [#481](https://github.com/risu729/kogane/issues/481)                                                             | 403 from `www.jp-bank-card.jp`, also with impit        | Card site home loaded; the login form was not opened       |
| ANA Mileage Club [#495](https://github.com/risu729/kogane/issues/495)                                                         | Public pages only                                      | Member login form, reached from the statement page         |
| JAL Pay [#496](https://github.com/risu729/kogane/issues/496)                                                                  | JMB number form                                        | JMB number form                                            |
| SBI Sumishin [#456](https://github.com/risu729/kogane/issues/456)                                                             | 403 on an old login address                            | Login form                                                 |
| Japan Post Bank [#475](https://github.com/risu729/kogane/issues/475)                                                          | Not opened                                             | First login page loaded                                    |
| MUFG Bank [#457](https://github.com/risu729/kogane/issues/457)                                                                | Not opened                                             | Login form                                                 |
| JRE POINT [#493](https://github.com/risu729/kogane/issues/493)                                                                | 403                                                    | 403                                                        |
| Point Income [#507](https://github.com/risu729/kogane/issues/507)                                                             | Not opened                                             | Sent to a notice that the site is for Japan only           |
| Moppy [#506](https://github.com/risu729/kogane/issues/506)                                                                    | Not opened at the member address                       | Login form with reCAPTCHA code                             |
| Mercari and Merpay [#459](https://github.com/risu729/kogane/issues/459), [#486](https://github.com/risu729/kogane/issues/486) | Login page with reCAPTCHA code                         | Login page with reCAPTCHA code                             |
| au PAY [#489](https://github.com/risu729/kogane/issues/489)                                                                   | Login form with CAPTCHA code                           | Login form with CAPTCHA code                               |
| d POINT [#463](https://github.com/risu729/kogane/issues/463)                                                                  | 405 and a human check                                  | HTTP 422 from the API, no page                             |
| Q-move [#466](https://github.com/risu729/kogane/issues/466)                                                                   | 403                                                    | 403                                                        |
| APA Hotel [#462](https://github.com/risu729/kogane/issues/462)                                                                | 403 on the home page                                   | Not opened                                                 |

The cloud session also tried Yu-yu Point
([#468](https://github.com/risu729/kogane/issues/468)) without reaching a login
form.

After EPOS, work started on 2026-12-24 on My Digital Connect, WESTER, Recruit
with Ponta, and Yodobashi, under the owner's 2026-12-21 14:27 UTC request for
read-only web implementation. Each has a merged reader and a member check.
WESTER, Recruit and Yodobashi showed their login form from Cloudflare without a
refusal or CAPTCHA code. My Digital Connect showed only its brand selection
page, and Ponta uses the form of Recruit. The owner also gave My Digital Connect
[high priority](https://github.com/risu729/kogane/issues/458#issuecomment-7947343894).
Recruit and Ponta share one host and login form, so an agent proposed one
collector for both, with a separate run for each source. Earlier sign-ins at
these sources met challenges, uncertain submits or a retry limit, so a fresh
unattended sign-in is unverified for all of them, and no schedule is enabled
until one works.

## Member sign-ins, 2026-12-24 UTC

Between 14:08 and 14:30 UTC an agent opened member pages in the owner's own
Chrome, where the owner's password manager signs in. The owner allowed signing
in to all of these sites to look (14:05 UTC). No setting was changed and no
notice was acknowledged. A sign-in there does not prove that a collector can
sign in from Cloudflare.

| Source                                                                | Result in the owner's Chrome                                                                                                           | Next step                                                                                                                   |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Smart EX [#460](https://github.com/risu729/kogane/issues/460)         | Signed in with ID and password, no code ([record](sources/smart-ex.md#member-check-2026-12-24-utc))                                    | The [collector](../services/collector-smart-ex/README.md) for EX points is written. The sign-in from Cloudflare is untested |
| JAL Mileage Bank [#497](https://github.com/risu729/kogane/issues/497) | Signed in with a passkey, no code ([record](sources/jal.md#mileage-detail-page-2026-12-24-utc))                                        | Collector, after a sign-in test from Cloudflare                                                                             |
| JP BANK Card [#481](https://github.com/risu729/kogane/issues/481)     | Signed in, no challenge seen ([record](sources/jp-bank-card.md#member-check-2026-12-24-utc))                                           | Collector that may reuse the Vpass statement reads. The sign-in needs its own route and a test from Cloudflare              |
| ANA Mileage Club [#495](https://github.com/risu729/kogane/issues/495) | A session was already open ([record](sources/ana.md#mileage-statement-page-2026-12-24-utc))                                            | Check a fresh sign-in; the statement page asks for the login again from another browser                                     |
| JRE POINT [#493](https://github.com/risu729/kogane/issues/493)        | Signed in through JRE ID. My Page shows the total, limited-time points and the nearest expiry. The history asks for a second password. | Blocked: the site refused both cloud networks                                                                               |
| Moppy [#506](https://github.com/risu729/kogane/issues/506)            | A session was already open and the page has the shape the reader accepts                                                               | A fresh sign-in, which may meet reCAPTCHA or face verification                                                              |
| Point Income [#507](https://github.com/risu729/kogane/issues/507)     | Signed in. The home page shows held points, points to be awarded and points awaiting approval, and links to a point passbook.          | Blocked: Cloudflare gets the Japan-only notice                                                                              |
| SBI Sumishin [#456](https://github.com/risu729/kogane/issues/456)     | Signed in, then a notice asks for a tick before the next page. It was left alone.                                                      | The owner's decision on the notice                                                                                          |
| Japan Post Bank [#475](https://github.com/risu729/kogane/issues/475)  | Risk check: choose the registered address, then type an emailed code                                                                   | A route that reads the code, as for V Point                                                                                 |
| MUFG Bank [#457](https://github.com/risu729/kogane/issues/457)        | After ID and password, a QR code has to be approved in the bank's app                                                                  | Blocked: needs the owner's phone at the sign-in                                                                             |
| Q-move [#466](https://github.com/risu729/kogane/issues/466)           | A reCAPTCHA checkbox at the login                                                                                                      | Blocked by the CAPTCHA                                                                                                      |
| JAL Pay [#496](https://github.com/risu729/kogane/issues/496)          | The JMB number was not filled, so no member page was seen                                                                              | A sign-in                                                                                                                   |

On 2026-12-24 the owner also decided:

- 14:06 UTC: a sign-in that extends the expiry of Moppy or Point Income points
  is fine, so that is no reason to hold them.
- 14:25 and 14:27 UTC: create an empty Worker for each of seven collectors (My
  Digital Connect, WESTER, Recruit with Ponta, Yodobashi, JP BANK Card, JAL
  Mileage Bank and Smart EX) through
  [the infra procedure](ci-cd.md#required-github-and-cloudflare-settings), and
  let the deploy token edit them.
- 14:26 UTC: nothing is collected from Amazon
  [#485](https://github.com/risu729/kogane/issues/485), because it blocks
  automated access. Rakuten
  [#482](https://github.com/risu729/kogane/issues/482),
  [#483](https://github.com/risu729/kogane/issues/483),
  [#484](https://github.com/risu729/kogane/issues/484) and Opal
  [#500](https://github.com/risu729/kogane/issues/500), which restrict it in
  their terms or guidance, wait for a closer look.
- 14:27 UTC: LINE Points [#470](https://github.com/risu729/kogane/issues/470),
  KrisFlyer [#504](https://github.com/risu729/kogane/issues/504), AirAsia
  rewards [#469](https://github.com/risu729/kogane/issues/469) and Kuroneko
  Members [#510](https://github.com/risu729/kogane/issues/510) are not needed
  for now. Their issues stay open and nobody works on them.
- 14:47 UTC: whatever needs a file downloaded by hand is on hold for now
  ([routes](new-collectors.md#2-routes)).

The hold covers the CSV export of PayPay
[#455](https://github.com/risu729/kogane/issues/455). An agent also read its
[terms](https://about.paypay.ne.jp/terms/consumer/rule/guideline/general-rules/)
on 2026-12-24: part 1, chapter 1, article 6 (1) (サ) forbids using the service
by a method PayPay has not approved, including emulators, modified devices and
other improper programs or tools. Automating the app's CSV request is therefore
not planned either.

Washington Net [#467](https://github.com/risu729/kogane/issues/467) and Ikyu.com
[#509](https://github.com/risu729/kogane/issues/509) are closed as not planned;
the issues say why.
