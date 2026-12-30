# SMBC Trust Bank PRESTIA / GLOBAL PASS

> Dated source research and implementation notes. Earlier runtime/schedule
> claims may be superseded by later changes. See the
> [research scope](README.md), [current status](../current-status.md) and
> [schedules](../schedules.md) before using these notes as operational
> instructions.

Research date: 2026-08-27

## PRESTIA bank Worker integration (2026-10-05)

This update supersedes the earlier recommendation to begin a bank mobile-HTML
prototype; the historical observations below are retained as dated evidence.
An owner-authorized local portable HTTP run accepted authentication and read a
structurally recognized account-summary page. This is not proof that Cloudflare
Worker egress, deployment or unattended production collection works.

The separate [bank Worker](../../services/collector-prestia-bank/) now writes
sanitized `balance.html` evidence as terminal source `prestia-bank`, mapped to
CORE source `prestia`. Registration/publication admits the
`prestia-bank-balances@1.0.0` parser only for complete, failure-free snapshot
evidence. Synthetic end-to-end tests use the
production run-plan helper through registration, publication and evidence-detail
readback. GLOBAL PASS remains a separate collector/session and its dated
acceptance claims are unchanged.

Confirmed bank labels distinguish native available amounts, term principal,
section-level bank yen equivalents and three monthly-average qualification
measures. All are non-additive. Yen equivalents are not allocated to account
rows; monthly averages are neither current stock nor income, and an unstated
calendar period is not inferred. Provider totals, calculation notes and period
metadata remain valuation evidence accessible through artifact parse-run
references and observation details, separate from the native balance screen.
Since 2026-12-10 the same Worker also stores each savings account's last 180
days of activity
([below](#prestia-mobile-deposit-account-activity-and-statements-2026-12-10)),
parsed by `prestia-bank-activity`; no empty-account completeness is claimed
beyond each account's stated `TOTAL_ROW`.

The [decision](../adr/0042-prestia-bank-worker.md) is accepted (merged
2026-10-05 in [#437](https://github.com/risu729/kogane/pull/437)) and the
[delivery plan](../plans/2026-10-prestia-bank-worker.md) remains pending
production verification. The Processor-managed 06:30 JST alarm (`prestia-bank`
in `config/alarm-jobs.json`) is seeded disabled; Worker Cron triggers are empty.
Exact deployment, first production registration/parse/publication and separate
schedule activation remain gates. No provider values or identifying captures are
recorded here.

## Scope and decision

This note evaluates SMBC Trust Bank PRESTIA and its GLOBAL PASS debit-card
member site as direct, official data sources for Kogane. It does not cover
SMBC Bank, Vpass credit cards, other banks, or personal-finance aggregators.
The source is read-only: no transfer, foreign-exchange order, card control,
limit change, or profile change is part of collection.

**Decision after live validation:** split the implementation paths.

- For PRESTIA bank balances and account activity, prototype the app's mobile
  HTML transport before returning to desktop browser tuning. A single desktop
  credential POST was denied by the Akamai edge, while static Android analysis
  now shows an explicit Cordova scraper over the mobile sign-on, balance and
  history pages. It does not expose a separate native JSON banking API.
- For GLOBAL PASS, keep the member website as the first collector. The same
  capture session completed direct login without visible interaction and read
  the month-by-month activity pages. The member website remains preferable to
  bank-account debits because it exposes merchant, authorization, fee,
  pending/confirmed, and family-card fields for 15 months.
- A pure Cloudflare Worker HTTP client is an experiment, not the baseline.
  GLOBAL PASS login includes a freshly generated Cloudflare Turnstile token
  and Nablarch hidden state. Full Chrome is the only verified token-generation
  path so far. A Cloudflare Container can now carry Chromium's opaque TCP/TLS
  stream through `cf1:network`, an account hostname route and TAMIA without an
  SSH proxy, but GLOBAL PASS itself has not yet been tested on that path. Do
  not use the bank's contracted aggregator API.

The revised estimated implementation cost is **4/5 for PRESTIA bank balances
and account activity because mobile form/fraud bootstrap remains unvalidated**,
and **3/5 for detailed GLOBAL PASS activity with a browser runtime**.
Browserless GLOBAL PASS collection is not yet rated as feasible.

## Research method and safety

- Read the bank's current product, help, FAQ, terms, Google Play, and API
  partnership pages.
- Performed one bounded PRESTIA credential POST and one bounded GLOBAL PASS
  login in the dedicated Kuebiko capture profile. Secrets, cookies, account
  identifiers, values, raw bodies, and screenshots remain outside Git.
- Searched public GitHub code for current and older PRESTIA clients and
  inspected their data paths rather than assuming they used an API.
- Used a prior read-only local observation only to establish that an existing
  browser session had once been reusable and later expired. No value or
  identifier from that observation is recorded here.

This is a feasibility assessment with a live authenticated transport check.
Session lifetimes, PRESTIA app transport, PRESTIA authenticated response
formats, GLOBAL PASS pagination/transition identity, and portable unattended
runtime behavior remain provisional.

## Official entry points

| Surface                            | Official entry                                                                                                                                                                                                                                                                                | Read-only data                                                                                                               | Important constraint                                                                                                                                                                                                                                       |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PRESTIA Online (desktop)           | [`login.smbctb.co.jp`](https://login.smbctb.co.jp/ib/portal/POSNIN1prestiatop.prst?LOCALE=ja_JP)                                                                                                                                                                                              | Balance summary, account details/activity, PDF statements, domestic-transfer acceptance history, overseas-remittance history | Only official channel that downloads account activity as CSV.                                                                                                                                                                                              |
| PRESTIA Mobile (mobile web)        | [`mlogin.smbctb.co.jp`](https://mlogin.smbctb.co.jp/ib/portal/POSNIN1prestiatop.prst?LOCALE=ja_JP)                                                                                                                                                                                            | Balances, activity and statements broadly matching Online                                                                    | No account-activity download.                                                                                                                                                                                                                              |
| SMBC Trust Bank app                | [Official feature page](https://www.smbctb.co.jp/service/app/banking/), [Google Play](https://play.google.com/store/apps/details?id=jp.co.smbctb.prestia_app)                                                                                                                                 | Bank-account balance, details/activity, statements and mobile banking menus                                                  | First sign-on needs Online ID/password; later biometric sign-on is device-oriented; no account-activity download. Official materials do not list full GLOBAL PASS Visa-card activity as an app function.                                                   |
| GLOBAL PASS member website         | Current official short entry [`http://vpass.jp/globalpass/`](http://vpass.jp/globalpass/) via the bank's [official guide](https://www.smbctb.co.jp/product/globalpass/guide.html); observed login host [`www.debit.vpass.ne.jp`](https://www.debit.vpass.ne.jp/p/login/RW1312010001?cc=01006) | Visa debit shopping/overseas-ATM detail, pending status, limits and card controls                                            | Separate member credentials; login includes Turnstile and Nablarch form state. Collection must never visit write controls.                                                                                                                                 |
| Contracted account-information API | [Bank API policy](https://www.smbctb.co.jp/eaea/)                                                                                                                                                                                                                                             | Account list, yen/FX/structured-deposit/fund balances, account activity, FX rates                                            | Available to contracted electronic-payment intermediary operators, not published as a personal developer API. Current partners are listed on the bank's [contract page](https://www.smbctb.co.jp/dendai/detail.html). This path is intentionally excluded. |

The bank documents that desktop, mobile web, and the app share most online
banking menus, but explicitly excludes activity downloads from mobile web and
the app. Desktop PRESTIA Online is therefore the canonical bank source.

`vpass.jp/globalpass/` is not a deprecated or "old" entrance. As of the
research date the bank's current guide still links to that HTTP vanity URL.
In the live browser it opened the actual HTTPS login endpoint on
`www.debit.vpass.ne.jp`. Treat the first URL as the official discovery entry
and allowlist the resolved service host explicitly; do not assume that the
vanity host itself serves the application.

## Live transport validation: 2026-08-27

The checks used the dedicated Kogane Capture profile on Windows Chrome Beta 153.
The network exited through Cloudflare WARP/Gateway in Sydney, Australia. At the
time of this authenticated check, the user's Zero Trust hostname routes had no
rule matching either service, so this traffic did not use the home/TAMIA tunnel.
A later pre-login routing probe used an already-existing Abema route; it did not
add a GLOBAL PASS or PRESTIA route. Exact addresses, credentials, tokens,
cookies, hidden values, and account data are intentionally omitted.

| Check                      | Result                                                                                                                                                       | Consequence                                                                                                          |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| PRESTIA login page         | Initial GET returned 200                                                                                                                                     | Public browser access alone does not establish accepted authentication.                                              |
| PRESTIA credential POST    | The first and only POST returned Akamai/Edgesuite 403. The form was ordinary URL-encoded ID/password input; a Caulis fraud-detection script was also loaded. | Stop repeated web-password tests. Analyze the official app transport before investing in browser fingerprint tuning. |
| GLOBAL PASS official entry | The bank's current `vpass.jp/globalpass/` link opened `www.debit.vpass.ne.jp`                                                                                | Document both the stable official entry and the concrete service host.                                               |
| GLOBAL PASS direct login   | GET and POST returned 200; no visible challenge or user gesture was required                                                                                 | Automated browser login is a viable PoC path on the Sydney WARP egress.                                              |
| GLOBAL PASS login state    | The POST included `cf-turnstile-response`, `nablarch_hidden`, and standard Nablarch form fields                                                              | A plain HTTP rewrite must reproduce more than headers, cookies and TLS appearance.                                   |
| GLOBAL PASS activity       | Authenticated read and month-selection POSTs returned 200; the selector exposed 15 months, from the current month through 14 prior months                    | Implement month-by-month server-rendered HTML ingestion; no JSON API or CSV export was observed.                     |

The live activity page exposed transaction date/detail, transaction and funded
currency amounts, transaction/ATM/FX fees, status, authorization number,
remarks, local amount/fee, and applicable rate. It confirmed the documented
retention window, but did not yet establish a stable pending-to-posted key or
a reliable family-card identifier from sanitized transport metadata alone.

Layer B now parses only terminal-success, failure-free sanitized activity
artifacts. It treats the desktop and responsive tables as duplicate views of
one provider record, accepts the Layer-A contract of one through fifteen
contiguous month options (the live page exposed all fifteen), binds the selected
month to the artifact key, validates table/row cardinality, permits only one
unselected non-month default option, and preserves conditional fields in
provenance `extra`. The live
aggregate-only canary found only unsigned transaction amounts, so normalized
signed amounts remain unset rather than assuming every card row is a debit.
Approval/status values remain source evidence, not a claimed cross-state or
family-card identity.

## Account enumeration and balance grain

The official
[Balance Summary help](https://www.smbctb.co.jp/ib_help/ai/balance_summary.html)
lists these balance groups:

- yen savings, yen time deposits;
- foreign-currency savings, foreign-currency time deposits;
- Premium Deposit (structured deposit), mutual funds, and commingled money
  trusts;
- PRESTIA MultiMoney Credit borrowing, yen current accounts, and monthly
  average total relationship balance.

For the user's core deposit accounts, the expected identifiers and grain are:

| Account family                              | Enumeration grain                                                                                     | Evidence and qualification                                                                                                                                                                                                                                                          |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 7-digit yen savings / settlement account    | One row with account type, 7-digit account number, JPY and balance/available amount                   | This is the representative account shown on Home and the Japanese settlement account used by GLOBAL PASS. See the bank's [account structure](https://www.smbctb.co.jp/service/welcome/account_structure.html) and [Home help](https://www.smbctb.co.jp/ib_help/myhome/myhome.html). |
| 8-digit PRESTIA MultiMoney yen savings      | Separate JPY row under the investment MultiMoney account                                              | It cannot be the GLOBAL PASS yen settlement account. The distinction is explicit in [FAQ 960](https://faq.smbctb.co.jp/faq/show/960?site_domain=smbctbjp).                                                                                                                          |
| PRESTIA MultiMoney foreign-currency savings | One row per held/displayed currency; every currency shares the same 8-digit MultiMoney account number | [FAQ 1364](https://faq.smbctb.co.jp/faq/show/1364?site_domain=smbctbjp) says unused currencies may be absent and the bank supports 17 currencies after foreign-currency activation.                                                                                                 |
| Yen/foreign-currency time deposits          | Summary group plus detail per deposit                                                                 | A current HTML parser demonstrates separate foreign time-deposit rows with account number, five-digit sequence, date, currency and amount. Exact current labels and whether every yen deposit has the same keys require a live capture.                                             |

Two independent browser clients corroborate the HTML grain. The current
[`bank_scrapers` PRESTIA driver](https://github.com/eebette/bank_scrapers/blob/master/bank_scrapers/scrapers/smbc_prestia/driver.py)
reads visible Balance Summary tables and normalizes account number, currency and
available amount.
[`yokwe-root`](https://github.com/yokwe/yokwe-root/blob/main/yokwe-finance/src/main/java/yokwe/finance/account/prestia/BalancePage.java)
parses the 7-digit yen row, the 8-digit MultiMoney JPY row, currency-specific
MultiMoney rows, USD savings, and per-contract foreign time deposits. These are
third-party observations, not a schema guarantee.

Do not commit raw HTML, screenshots, account numbers, or balances. The live
validation should retain raw evidence only in the private Kuebiko capture
store and record sanitized field names in this document later.

## History, exports, and retention

### Deposit-account activity

The official
[Account Details and Activities help](https://www.smbctb.co.jp/ib_help/ai/account_details_and_activities.html)
allows Today, last 30 days, last 180 days, or a custom period within 180 days.
For yen deposits it displays at most 250 rows per query; for foreign-currency
deposits it displays at most 150. The bank says a narrower date range is needed
to reach newer rows when a broad query exceeds the cap.

Desktop Online has an official
[CSV download](https://www.smbctb.co.jp/ib_help/ai/download_account_activities.html)
with the same 180-day window and per-download limits: 250 for yen savings,
MultiMoney JPY savings and yen current accounts; 150 for USD savings and
MultiMoney foreign-currency savings. Oldest rows in the selected range are
returned first. CSV is the only documented download format.

A recent third-party CSV parser,
[`ofxstatement-japan`](https://github.com/elrandar/ofxstatement-japan), shows a
four-column CP932/Shift-JIS format: date, bilingual description, signed amount
with ISO currency, and account number. That parser converts a user-downloaded
file to OFX; it does not log in or download anything. The live fixture must
confirm headers, quoting, encoding, decimal scale, and whether the bank has
added fields.

For older data, the bank's
[statement help](https://www.smbctb.co.jp/ib_help/ai/statement.html) provides up
to six years of transaction statements/balance reports as PDF for viewing,
saving, and printing. These PDFs are the historical backfill and audit source,
not the first choice for structured ingestion. Publication can be annual rather
than monthly when account activity does not require more frequent issuance.

Practical schedule: collect every active account at least monthly, subdividing
high-volume ranges before export. This stays well inside 180 days and reduces
the risk of silently losing rows to 250/150 caps. Fetch newly published PDFs
by issue month and content hash, then keep the six-year catalog as a backfill
queue.

### Transfers and foreign currency

- Normal incoming/outgoing transfers and same-currency transfers appear as
  credits/debits in the relevant account activity. The official structured
  CSV fields are not documented beyond the download mechanics; payee/payer
  descriptions, rate fields and stable identifiers must be captured live.
- The dedicated
  [domestic transfer acceptance history](https://www.smbctb.co.jp/ib_help/transfer/domestic_transfer_history.html)
  covers up to 180 days and 300 transfers made through Online/Mobile/app, with
  ten rows per page. As of the cited help, it starts from 2025-11-13.
- The dedicated
  [overseas remittance history](https://www.smbctb.co.jp/ib_help/transfer/overseas_remittance_history.html)
  covers roughly six years or the most recent 300 executed remittances and
  exposes a printable detail view. It is updated the next business-day morning.
  The remittance input screen separately shows only one month / ten recent
  submissions and does not prove execution.
- FX purchase/sale and cross-currency exchange should create a debit and a
  credit in their respective currency accounts. Whether the 180-day activity
  or CSV includes the applied rate and fees is **not confirmed**. The PDF
  statement may be richer; Kuebiko should compare the same transaction across
  both outputs without recording the real values in Git.

### GLOBAL PASS activity

The bank's current
[GLOBAL PASS guide](https://www.smbctb.co.jp/product/globalpass/pdf/gpguide.pdf)
states that the member website provides the most recent **15 months** of Visa
debit shopping and overseas-ATM activity. Documented fields include:

- transaction date and merchant/transaction description;
- transaction-currency amount and funded-currency amount;
- ATM owner fee in transaction and funded currencies;
- authorization number, notes/card attribution, and confirmed/pending state.

For a family card, the primary account holder can see both primary and family
activity, while the family member sees only their own. An official
[screen example](https://www.smbctb.co.jp/globalcompass/tips/globalpass-familycards/)
also shows exchange rate, exchange fee, an explicit pending marker, and a
family-card/user label such as `02`. The public example does not establish
whether this label is an interactive filter, a selected-card heading, or only
a display annotation. Card-by-card filtering must therefore be verified live.

The corresponding debit also reaches the 7-digit yen account or the selected
MultiMoney currency account, and eventually the bank statement. That ledger
path is valuable for balance reconciliation and six-year retention, but it is
not an adequate substitute for the member site: it does not document pending
authorization state, authorization number, family-card attribution, or all
card/ATM fee fields. No official CSV export for GLOBAL PASS activity was found.

PRESTIA Alert e-mail is a near-real-time notification route, not a historical
source. It may help detect new activity, including family-card use, but the
member site remains the canonical detailed record and the deposit ledger the
canonical posted cash movement.

The official banking app does **not** replace the GLOBAL PASS member website
for this dataset. The bank describes the app as providing bank-account
balances, account details/activity, statements, and online-banking functions.
Its current FAQ separately assigns card-shopping and overseas-ATM detail
(date/time, merchant and amount) to the GLOBAL PASS member website and assigns
bank-account balances/activity to internet banking. Therefore the app can
show the posted settlement-account debit as ordinary account activity, but no
official source found in this pass says it shows the full card authorization
record, pending state, authorization number, family-card attribution, or the
15-month card-detail view. The app package may still reveal a useful PRESTIA
banking transport; it should not be assumed to contain a second GLOBAL PASS
activity API.

### GLOBAL PASS family cards: attribution and privacy

The current
[GLOBAL PASS terms](https://www.smbctb.co.jp/gp/terms/pdf/prestia_ja.pdf) make
the ownership model explicit. A family member uses the separately issued family
card as the primary member's agent, every purchase debt created by the family
card belongs to the primary member, and the bank may disclose family usage to
the primary member. The official family-card article also says that a family
purchase immediately debits the primary member's account: JPY from the primary
member's yen settlement account, or a supported held currency from the primary
member's MultiMoney foreign-currency savings. Principal and family cards share
the principal card's aggregate usage limit.

Kogane should consequently model the deposit asset and funded card payment as
belonging to the **primary account owner**. A family member/card is an
`economic_actor` or `actor_card_id`, not a second asset owner or a separate
card debtor. This rule covers the bank-account debit, foreign-currency funding,
fees and the Visa purchase obligation. It does not establish the beneficial
owner of every non-cash reward.

The available routes have different family-card fidelity:

| Route                                        | Confirmed family-card visibility                                                                                                               | Remaining uncertainty                                                                                                                                                     |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GLOBAL PASS member website as primary member | Primary and family activity are visible together; the official example shows a card/user label, pending/confirmed state and card-detail fields | Whether the service can filter/export by card or user; stable opaque card identifiers; pagination and transition behavior                                                 |
| GLOBAL PASS member website as family member  | The family member sees only their own activity                                                                                                 | Do not automate a separate family login; collection should use only the user's authorized primary-member view                                                             |
| PRESTIA Online/app account ledger            | The resulting cash movement appears in the primary member's yen or MultiMoney foreign-currency account                                         | No public source proves the ledger carries family-card identity, authorization state, or a card-level filter                                                              |
| PRESTIA Online CSV                           | The posted principal-account debit is within the account export route                                                                          | The bank does not publish a family-card field list; the current third-party parser has only four generic columns. Confirm rather than assume that card identity is absent |
| PDF statement                                | Principal-account posted activity is retained through the statement route                                                                      | No public example confirms whether a cardholder/card label is printed; verify one sanitized family-card transaction live                                                  |

For rewards, the bank's
[benefit page](https://www.smbctb.co.jp/product/globalpass/benefits/) says
cashback is paid in JPY into the account and miles are posted later. The
cashback receipt is therefore a principal-account asset. ANA family cards can be
linked to a family member's separate ANA Mileage Club customer number, but the
public
[application material](https://www.smbctb.co.jp/ib_help/globalpass_apply_for_globalpass.html)
does not unambiguously say which mileage account receives miles earned by each
family-card transaction. An
[introductory campaign](https://www.smbctb.co.jp/gpstart2/) combines principal
and family use for qualification; that campaign-specific rule must not be
generalized to every benefit. Preserve source-card attribution where available,
but do not value or assign family miles until the live statement/terms path
confirms it.

Family-card collection has a stricter privacy boundary than ordinary account
activity:

- Keep raw HTML/JSON/PDF/screenshots containing a family name, full or partial
  card number, e-mail address, device data, or ANA customer number only in the
  restricted raw-evidence store with separate access and lifecycle controls.
- Normalize to `owner_role=primary`, `actor_role=primary|family`, and a stable
  pseudonymous `actor_card_id`. Derive the identifier with a source-scoped
  keyed hash from a bank-provided stable opaque ID when available; do not use a
  family name or last four digits as the primary key.
- Never emit plaintext family names, PANs, member numbers, authentication
  material, or real values to logs, Git, PR descriptions, screenshots, D1/KV
  metadata, metrics, or error messages. Redact before diagnostic persistence.
- Keep raw evidence and normalized financial records in separate stores. The
  normalized record may retain a family/primary role and pseudonymous actor
  only when that distinction is needed for reconciliation or household views.
- Use only the authorized primary-member view. Do not request, store, or replay
  a family member's independent login credentials.

## Route trade-offs

| Route                          | Retention and detail                                                                             | Automation trade-off                                                                                                                                                 | Use                                                 |
| ------------------------------ | ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| PRESTIA Online CSV             | 180 days; date, description, signed currency amount and account identifier; 250/150 caps         | Best structured official artifact, but desktop browser and download handling are required                                                                            | Primary account-activity source                     |
| PRESTIA Online HTML            | Current balances and 180-day activity, plus specialized transfer histories                       | Existing browser implementations prove selectors are tractable; HTML is more brittle than export                                                                     | Primary balances; discovery and gap checks          |
| PRESTIA PDF statements         | Up to six years; balances and ledger detail                                                      | Stable audit artifact but parsing/OCR and issue-date dedupe add cost                                                                                                 | Historical backfill and audit                       |
| PRESTIA Mobile / official app  | Same core balances, activity and PDF access                                                      | Convenient manual biometric access; no CSV, and app/device state is harder to operate in cloud                                                                       | Fallback/manual validation, not the first collector |
| GLOBAL PASS member website     | 15 months, merchant/card/fee/authorization/pending detail; primary view includes family activity | Separate service and credentials, no found third-party client/export; card/user filtering is unconfirmed; SSO from PRESTIA Online may reduce repeated login friction | Primary card-detail and family-attribution source   |
| Deposit ledger for GLOBAL PASS | 180-day CSV and six-year PDFs, posted cash movement                                              | Already collected with bank accounts but has less card detail                                                                                                        | Reconciliation and long-term history                |
| Contracted bank API            | Account list/balances/activity and FX rates                                                      | Requires a contracted regulated intermediary; this is the aggregator route the project is avoiding                                                                   | Exclude                                             |

## Authentication and session behavior

### PRESTIA Online

- Normal sign-on is user ID plus password. The current official
  [sign-on help](https://www.smbctb.co.jp/ib_help/signon.html) says an optional
  account setting can require a physical-token OTP after credentials.
- A token OTP is mandatory for selected write operations, and a transaction
  signing code is additionally required for unregistered-payee transfers.
  These write paths are outside Kogane's scope.
- The app's first sign-on uses the same Online ID/password. Later biometric
  sign-on is tied to the device's biometric capability and must be re-enrolled
  after some credential/app/device changes.
- The bank automatically signs off an inactive session, but the public help
  does not state the timeout. One prior bounded local observation found an
  existing authenticated browser session reusable and later received
  `ERROR_401` after expiry. Cookie/session portability, idle lifetime,
  absolute lifetime, concurrent use and logout invalidation are unmeasured.

### GLOBAL PASS

The [registration guide](https://www.smbctb.co.jp/service/security/gp/) says
the member website has a separate user ID/password. Initial enrollment uses
registered phone SMS or phone-call authentication (e-mail for an overseas
address), card information, and a confirmation e-mail. Primary and family
cards enroll separately.

The current
[member-site terms](https://www.smbctb.co.jp/gp/terms/pdf/prestia_ja.pdf) also
describe an SSO route: after the member credentials are linked once from
signed-in PRESTIA Online, later visits can enter the member service through the
Online session while those credentials remain unchanged. Direct member login is
now the verified collector bootstrap; SSO is optional future work and must not
couple the PRESTIA and GLOBAL PASS credential/session scopes.

No public documentation found in this pass specifies member-site session
lifetime or recurring-login OTP. The current official short entry and direct
service login both worked in the live browser validation.

## WAF and anti-bot assessment

### Confirmed on 2026-08-27

- `www`, `login`, `online`, `mlogin`, and `mobile.smbctb.co.jp` resolved via
  `*.edgekey.net` to `*.akamaiedge.net`, and the public `www` response included
  `Akamai-GRN`.
- Plain command-line GETs to the online-banking entry hosts returned HTTP 403
  `Access Denied` pages referencing `errors.edgesuite.net`.
- More importantly, a normal Windows Chrome 153 load returned 200 for the
  PRESTIA login page but the first credential POST returned the same class of
  Akamai/Edgesuite 403. The page also loaded a Caulis fraud-detection script.

This confirms an Akamai delivery/protection edge in front of PRESTIA Online
and shows that browser presence alone was insufficient in the tested session.
It does **not** prove which Akamai product/rule made the decision, that every
cloud IP is rejected, that Bot Manager is enabled, or that the denial was
caused by IP, browser state, telemetry, credentials, or a combination. No
rapid retry was performed.

The GLOBAL PASS service behaved differently. Its current official short URL
opened `www.debit.vpass.ne.jp`; direct login and activity requests succeeded.
The captured origin traffic did not exhibit an Akamai denial. The login page
loaded Cloudflare Turnstile from `challenges.cloudflare.com`, but the
application origin was not observed behind Cloudflare's reverse proxy. This
is consistent with Cloudflare's documented design: Turnstile can protect a
site regardless of whether that site is proxied through Cloudflare.

### Turnstile and a browserless Worker

The successful GLOBAL PASS POST contained a fresh `cf-turnstile-response`.
Cloudflare documents that the client-side widget runs in the visitor context,
produces a token, and the protected service validates it with Siteverify.
Production tokens expire after five minutes and are single-use. They cannot be
stored for the daily job, replayed from a successful Chrome login, or replaced
with Cloudflare's test token on a production site.

No official Cloudflare documentation found here says that merely originating
the request from a Worker or another Cloudflare-network address improves a
visitor's trust score. Turnstile explicitly works for sites outside the
Cloudflare proxy, and its analytics/risk model considers browser, operating
system, user agent, IP, ASN, country, and client-side signals. A Worker egress
therefore is not a documented substitute for executing the widget. It might
produce a different risk decision in an empirical test, but any claim that it
is inherently trusted would be speculation.

A plain Worker remains worth a **bounded compatibility experiment** only if
the login can legitimately obtain a fresh accepted token without a browser.
The experiment must stop before credential submission if it cannot. Header,
User-Agent, or TLS impersonation alone does not address Turnstile token
generation or the Nablarch hidden state. The currently verified design is a
real browser; Browser Rendering or a Container can host it, whereas an isolate
`fetch()` implementation cannot execute the page widget by itself.

### Cloudflare Container, TAMIA egress and raw-TCP follow-up (2026-08-27)

A bounded Cloudflare Container experiment tested whether Playwright Chromium
could keep its own TLS handshake while only the network path moved through the
existing TAMIA Cloudflare Tunnel. No PRESTIA or GLOBAL PASS credential request
was sent in this phase, so every result below is **before Turnstile and before
the member-site login**.

The desired property is different from an HTTP reverse proxy. Calling
`TAMIA.fetch()` makes Cloudflare originate the upstream HTTPS request. It can
select TAMIA's path, but the destination then observes Cloudflare's HTTP/TLS
client rather than Chromium's original TLS fingerprint. To preserve the
browser handshake, the experiment instead used an opaque byte path:

`Chromium -> local SOCKS5 -> WebSocket -> egress Worker ->
TAMIA.connect() -> destination`

The measured results were:

| Probe                                                                 | Result                                                                  | Interpretation                                                                                                                                   |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `TAMIA.fetch()` to an AWS IP reflector                                | HTTP 200 and TAMIA public IPv4                                          | HTTP-level VPC routing through the existing Tunnel works.                                                                                        |
| Container Chromium -> local SOCKS5 -> egress Worker                   | SOCKS negotiation and WebSocket upgrade succeeded                       | The Container, Chromium proxy configuration and Worker relay were not the first failure.                                                         |
| `TAMIA.connect()` to Cloudflare-hosted `icanhazip.com:443`            | Socket became readable EOF with zero response bytes; Chromium timed out | Initially suggested the documented Workers restriction on outbound TCP to Cloudflare IP ranges, but this was only a hypothesis.                  |
| `TAMIA.connect()` to AWS-hosted `checkip.amazonaws.com` on 80 and 443 | Same zero-byte EOF                                                      | Falsifies "Cloudflare-owned destination alone caused the EOF." Public raw-TCP egress through this direct `tunnel_id` binding is not established. |
| Direct read-only TCP/TLS from TAMIA to both reflectors                | Successful                                                              | The public destinations and TAMIA's ordinary IPv4 Internet access were healthy.                                                                  |
| `TAMIA.connect("100.64.1.254:22")`                                    | Zero-byte EOF                                                           | TAMIA's LAN-side address was not reachable as an announced route through this binding.                                                           |
| `TAMIA.connect("127.0.0.1:22")`                                       | Returned the TAMIA OpenSSH banner                                       | Raw TCP over the VPC binding works for a service local to the `cloudflared` host.                                                                |

Here, EOF means the Worker's `ReadableStream` completed with `done: true`
before returning any application bytes. It is not an HTTP status and does not
show that Akamai, Turnstile or GLOBAL PASS rejected the browser. The contrast
between public destinations and `127.0.0.1:22` is consistent with the documented
scope of VPC `connect()`: private services reachable through a Tunnel, Mesh or
WAN on-ramp. Cloudflare documents public-Internet egress for the account-wide
`network_id: "cf1:network"` / Gateway path; this experiment bound one Tunnel
directly by `tunnel_id`. Workers VPC and its raw-TCP API are also still beta, so
the exact EOF rather than a thrown routing error may be implementation behavior
rather than a stable contract.

Cloudflare separately documents that the ordinary Workers outbound TCP Socket
API blocks Cloudflare-owned IP ranges. That warning explains why a
Cloudflare-hosted reflector was a poor first test target, but it does **not**
explain the AWS EOF and must not be generalized into "every Cloudflare VPC TCP
connection to Cloudflare is impossible." The VPC binding's successful
localhost SSH connection is a distinct private-network path.

At this stage, before testing the account-wide Mesh binding, the remaining
no-MITM design appeared to be SSH dynamic forwarding. OpenSSH `ssh -D`
creates a local SOCKS4/5 listener; for each hostname and port requested by
Chromium, the authenticated SSH server opens the destination connection from
the remote machine. Applied here, the path would be:

`Chromium -> Container-local SOCKS5 -> SSH stream over WebSocket ->
egress Worker -> TAMIA.connect("127.0.0.1:22") -> TAMIA sshd -> destination`

The destination would therefore see TAMIA's home IP while Chromium still
performs the end-to-end TLS handshake. This is not TLS interception and does
not require an HTTP proxy on TAMIA. The control connection does require a
separate read-only SSH credential. The normal localhost sshd rejected the
existing WSL identity and the user's `authorized_keys` file was empty. WSL's
working `tamia` alias used a different no-key authentication path; reusing that
would depend on Tailscale and is intentionally outside this design. No key,
package, route or service was added to TAMIA during the probe.

[`nyanshiba/warp-router`](https://github.com/nyanshiba/warp-router) is useful
context but not a drop-in fix for this direct-Tunnel experiment. It configures
a dual-stack Linux WARP Connector as a gateway to AS13335 and changes nftables,
IP forwarding and optionally FRR. TAMIA had ordinary IPv4 but no global IPv6
route in the read-only inspection, and changing its routing stack was outside
the experiment. A later `cf1:network` / Cloudflare Mesh design should evaluate
it separately from the narrower SSH-forward approach. The follow-up below
superseded SSH as the preferred design without invalidating these direct-
Tunnel measurements.

### `cf1:network` and existing hostname-route validation (2026-08-27)

A second bounded experiment changed only the Worker binding: it used the
account-wide Cloudflare Mesh VPC network `network_id: "cf1:network"`. It did
not create, edit or delete any route. The selected target was `abema.tv`
because an existing Zero Trust hostname route already mapped that public
hostname to TAMIA and the unauthenticated main page was a low-risk control.
No PRESTIA or GLOBAL PASS request was sent.

Cloudflare documents that a `cf1:network` binding can reach account hostname
routes and public Internet destinations through Gateway, while a direct
`tunnel_id` binding represents one Tunnel. The measured follow-up was:

| Probe                                                             | Measured result                                                                         | What it establishes                                                                                                                                                        |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MESH.fetch("https://abema.tv/")`                                 | HTTP 200                                                                                | Worker HTTP routing through `cf1:network` and the existing route worked. It does not preserve Chromium's TLS fingerprint because the Worker originates this HTTPS request. |
| `MESH.connect("abema.tv:80")`                                     | `HTTP/1.1 301 Moved Permanently`, 434 response bytes                                    | Public raw TCP returned application bytes over the hostname-route path; the earlier direct-Tunnel zero-byte EOF is not a general public-TCP limitation of `cf1:network`.   |
| Read-only observation on TAMIA during the probes                  | Outbound TCP connections from TAMIA to the resolved Abema addresses on ports 80 and 443 | The existing hostname route selected TAMIA rather than ordinary Worker egress.                                                                                             |
| Container Playwright Chromium 128 through the WebSocket/TCP relay | Main document HTTP 200 with the expected ABEMA title                                    | Container Chromium, the local SOCKS layer, Worker relay, `MESH.connect()`, hostname route and TAMIA formed a complete browser path.                                        |

The browser path is:

`Container Chromium -> local SOCKS5 -> WebSocket relay Worker ->
cf1:network -> existing hostname route -> TAMIA -> public destination`

The relay transports opaque TCP bytes. Chromium performs TLS with the target;
neither the Worker nor TAMIA terminates and recreates HTTPS. Cloudflare's note
that VPC `connect()` supports plaintext TCP means the binding does not provide
its own TLS mode; it does not prevent Chromium from sending its TLS records
inside that TCP stream. This is the needed property for a later browser-
fingerprint experiment.

The first Chromium runs timed out because the probe treated WebSocket `Blob`
messages as if they were `ArrayBuffer` values and consequently wrote zero bytes
upstream. Normalizing `Blob`, `ArrayBuffer`, and typed-array messages fixed the
relay. That zero-byte behavior was a probe implementation bug, not Cloudflare
VPC EOF and not a decision by Abema, Akamai, Turnstile or GLOBAL PASS.

These results establish only the network and browser transport. They do not
show that Container Chromium can obtain an accepted production Turnstile token
or log in to GLOBAL PASS. The next target experiment must first enumerate the
minimal GLOBAL PASS hostname set from a successful capture, create only those
account hostname routes, and enforce the same finite set again in the scraper's
relay. The Worker binding itself is account-wide and is not an isolation
boundary, so the application allowlist is mandatory.

#### Separating the scraper route from personal WARP use

A hostname route is configured in the account's Zero Trust route table, not
inside one Worker, so it cannot itself be scoped to "requests from this
scraper." An enrolled personal WARP client may also be eligible for that route.
Use a dedicated personal-device profile to keep this effect off the user's
ordinary browsing. There are two distinct goals:

1. **Avoid TAMIA while retaining ordinary WARP/Gateway transport.** Add the
   scraper hostnames to that profile's Local Domain Fallback list so the device
   receives the public resolver's real destination IP instead of Gateway's
   initial resolved/token IP. Cloudflare documents that hostname routing is
   selected by Gateway returning a token IP and mapping the following network
   connection to its hostname and next hop. It also documents that Local Domain
   Fallback bypasses Gateway DNS. These two facts make Local Domain Fallback a
   strong candidate for avoiding the hostname route while leaving later WARP
   traffic intact, but Cloudflare does not explicitly promise this combination.
   Treat it as the first personal-PC A/B and verify both the DNS answer and the
   observed egress before relying on it.
2. **Bypass WARP itself for the target.** If the requirement is to guarantee
   that matching destination traffic leaves through the PC's ordinary local
   route, add the same exact domain set to that profile's Split Tunnel Exclude
   list. Cloudflare explicitly says Local Domain Fallback changes DNS
   resolution, not destination traffic flow, while Split Tunnel Exclude causes
   the matching traffic to bypass the Cloudflare One Client.

This separation is per device profile. It leaves the Worker's
`cf1:network`/Gateway path and account hostname routes available to the
scraper. The trade-off is that excluded personal-device traffic loses Gateway
inspection and logging. Configure exact service hostnames where possible and
validate the effective profile on the PC before adding GLOBAL PASS routes.
Do not add broad CDN suffixes or resolved CDN IP ranges merely for convenience.

## Official Android app and APK value

Google Play publishes the official package as
`jp.co.smbctb.prestia_app` by SMBC Trust Bank Ltd. The Play listing reports
50K+ installs, was updated on 2026-07-31, and describes the same
balance/activity features as mobile banking, explicitly excluding activity
downloads. The bank does not publish a standalone APK on its website.

### Bounded static-analysis artifact

`apkeep`'s APKPure backend returned a third-party redistributed XAPK while no
authenticated Google Play token or owned-device extraction was available. It
was never installed or executed. The artifact is useful static evidence, but
it is **not yet proven byte-identical to the package currently delivered to
this account/device by Google Play**.

| Field             | Observed value                                                                                                                                                                                 |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Package / version | `jp.co.smbctb.prestia_app`, `1.4.0` (`1040010`)                                                                                                                                                |
| SDK               | minimum 26, target 35                                                                                                                                                                          |
| XAPK              | base plus `config.armeabi_v7a`, `config.en`, `config.mdpi`, and `config.zh`; 71,102,422 bytes; SHA-256 `2227d396b074d3b7dd141c33ba72231c8ba964be2a2de9d5d3f193319cc34cdc`                      |
| Base APK          | 69,969,786 bytes; SHA-256 `3a52b82f336b9ccf2d014693f04d0050c612f1a2a3cd50bdf3ce29b8ad7ec129`                                                                                                   |
| Signer            | every split verified with APK Signature Schemes v2/v3 and the same certificate; SHA-256 `0130f6487f9bf21ee0b2b888707c851057136e7dae1b97b893ae71f2136af086`; subject names SMBC Trust Bank Ltd. |
| Source stamp      | the APK set carries Google source-stamp signer metadata, but `apksigner` did not report a verified SourceStamp                                                                                 |
| Decompilers       | JADX 1.5.6 and apktool 3.0.3, on WSL-native storage                                                                                                                                            |

The signer subject and source-stamp metadata make the third-party copy a
plausible Play-origin candidate. They do not replace comparison with an
owned-device/current-Play signer, so Kogane must not use this copy as a runtime
or claim official provenance. The binary and decompiler output are kept only
in the private Android artifact archive; this public repository contains
hashes, commands, and sanitized findings.

The private archive uses app/version boundaries: existing Vpass material is
under `android/vpass/`, while this snapshot is under
`android/prestia/1.4.0/` with separate `artifact`, `metadata`, `jadx`, and
`apktool` subtrees. The public hashes above are the join keys; do not copy APK,
DEX, decompiled source, certificates, tokens, or account data into Kogane.

The reproducible offline procedure was:

```bash
work_dir="$(mktemp -d /tmp/prestia-android.XXXXXX)"
chmod 700 "$work_dir"
mkdir -p "$work_dir/download" "$work_dir/unpacked" \
  "$work_dir/jadx" "$work_dir/apktool"

apkeep -a jp.co.smbctb.prestia_app -d apk-pure "$work_dir/download"
sha256sum "$work_dir/download/jp.co.smbctb.prestia_app.xapk"
unzip -q "$work_dir/download/jp.co.smbctb.prestia_app.xapk" \
  -d "$work_dir/unpacked"

for apk in "$work_dir"/unpacked/*.apk; do
  sha256sum "$apk"
  aapt dump badging "$apk" | sed -n '1,4p'
  apksigner verify --verbose --print-certs "$apk"
done

jadx --show-bad-code --deobf \
  -d "$work_dir/jadx/1.4.0" "$work_dir"/unpacked/*.apk
java -jar apktool_3.0.3.jar d --force \
  -o "$work_dir/apktool/1.4.0" \
  "$work_dir/unpacked/jp.co.smbctb.prestia_app.apk"
```

For a provenance upgrade, replace the `apkeep -d apk-pure` step with the
complete Play-delivered split set from an owned device, then compare package,
version, every split signer and hashes before reusing any conclusion.

### Confirmed application architecture and read paths

The app is a Cordova/Vue hybrid, not a native JSON banking client. The base
contains one ordinary `classes.dex` (17,628,428 bytes), local
`assets/www/js/*.js`, and Cordova plugins. No encrypted payload, secondary DEX
loader, or protected-DEX recovery step like the Vpass app was found. JADX
generated 7,247 source files and the usable resource tree, but reported 4,128
individual decompilation errors in heavily obfuscated classes. That count does
not mean the APK or all DEX failed to decode; endpoint configuration, Web
assets, manifest, and several plugins remain directly inspectable.

Packaged JavaScript defines requests as URL/method plus XPath extraction
schemas. `plugin.kamiressapi.KamiressApi` executes them with
`HttpsURLConnection`, retains response headers/cookies, and converts returned
HTML into structured values for the local Vue UI. Important read paths are:

| Purpose                               | Packaged route and response handling                                                                                                                                                               |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bootstrap                             | `GET https://mlogin.smbctb.co.jp/ib/portal/POSNIN1prestiatop.prst`; extracts the sign-on form's hidden inputs                                                                                      |
| Sign-on transition                    | `POST https://mobile.smbctb.co.jp/ib/portal/POSNIN1next.prst`; extracts `hashedCIF` and hidden parameters for the home, authentication and related forms                                           |
| Optional OTP                          | `POST https://mobile.smbctb.co.jp/ib/authentication/AUOTIN1next1.prst`                                                                                                                             |
| Home                                  | `GET https://mobile.smbctb.co.jp/ib/portal/POSNIN1prestiatop.prst`; parses user/account summary and carried hidden state                                                                           |
| Balance/account enumeration           | `POST https://mobile.smbctb.co.jp/ib/top/TOMETOPaccountinfokozazandaka.prst`; parses deposit, foreign-currency, structured-deposit, investment and commingled-trust totals plus account rows/links |
| Account detail and first history page | `POST https://mobile.smbctb.co.jp/ib/accountinfo/ACKZDSPkozashosai.prst`                                                                                                                           |
| History paging/query                  | `POST https://mobile.smbctb.co.jp/ib/accountinfo/ACKSDSPpages.prst` and `ACKSDSPnext2.prst`; parses account metadata and repeated history cells                                                    |
| Mutual-fund bridge/list               | mobile `TOMETOPbpdirect.prst` / `ACKZDSPbpdirect.prst`, then `POST https://bp-direct-mb.smbctb.co.jp/Login/0/login/ipan_web/exec`; parses HTML totals and account rows                             |
| Sign-off                              | `POST https://mobile.smbctb.co.jp/ib/top/TOMETOPportalsignoff.prst`                                                                                                                                |

This materially changes the implementation decision: the Android app does not
reveal a separate stable balance/history JSON API. It packages an explicit
HTML scraper for PRESTIA Mobile and may still be a valuable protocol oracle,
but a browserless collector must reproduce form state, cookies, OTP behavior,
the mobile HTML contract, and the app's fraud signal. It should reuse the
publicly documented 180-day limits and still use desktop CSV/PDF for durable
backfill after a valid session is available.

The app includes Caulis `FraudAlertSDK` 1.7.10. Its packaged production
configuration posts to `https://stp.fraud-alert.net` and enables carrier,
keyboard list, language, screen size, jailbreak/root-style state, and battery
signals while disabling several other sensors and raw identifiers. The login
SDK constructs a session and a user-derived hash. Static analysis did not show
the raw internet-banking password being sent to the fraud endpoint, but a
runtime capture is required before making a stronger privacy claim. This SDK
is a credible reason that merely replaying the visible form from a generic
Worker may differ from the official app.

No manifest Network Security Config, hard-coded `CertificatePinner`, Play
Integrity, SafetyNet, or common root-tool strings were found. The custom HTTP
plugin uses the platform trust manager and `checkServerTrusted`; this is
evidence for ordinary system certificate validation, not proof that no pinning
or integrity check can be supplied dynamically. The manifest permits
cleartext traffic, although every banking route found here is HTTPS.

The biometric plugin has an explicit `UserData` model containing ID/password
and invokes Android biometric APIs. Because the storage/key-handling classes
are heavily obfuscated and no runtime was used, the exact Android Keystore
binding, ciphertext location, migration behavior, and exportability remain
unconfirmed. Kogane should use the user's normal ID/password bootstrap rather
than attempt to copy biometric state.

The only GLOBAL PASS activity route found in the packaged Web assets is the
separate member-site login URL on `www.debit.vpass.ne.jp`. No GLOBAL PASS card
activity model or 15-month API was found. The banking app remains useful for
the posted settlement-account debit, but it does not replace the separate
GLOBAL PASS collector for merchant, pending, authorization, fee, or family-card
detail.

## Third-party clients and implementation evidence

Public GitHub code search found three relevant implementations as of the
research date:

1. [`eebette/bank_scrapers`](https://github.com/eebette/bank_scrapers/tree/master/bank_scrapers/scrapers/smbc_prestia)
   has a PRESTIA driver last changed for Patchright in August 2025 in a repo
   pushed in July 2026. It launches a persistent visible Chrome context under
   a virtual display, types ID/password sequentially, navigates the English
   HTML UI, and parses Balance Summary tables. It collects balances only; it
   does not use CSV or a discovered internal API.
2. [`yokwe/yokwe-root`](https://github.com/yokwe/yokwe-root/tree/main/yokwe-finance/src/main/java/yokwe/finance/account/prestia)
   uses Selenium (currently configured for Safari in the PRESTIA updater),
   saves authenticated HTML, parses deposit/time-deposit/fund pages, and signs
   off. The PRESTIA path was updated in May 2025. It is another browser/HTML
   implementation, not an API client.
3. [`elrandar/ofxstatement-japan`](https://github.com/elrandar/ofxstatement-japan)
   is an October 2025 CP932 CSV-to-OFX parser. It validates the official export
   as a low-cost integration artifact but provides no downloader.

No public PRESTIA internal-API client or GLOBAL PASS downloader was found in
the searches for the official login hosts, PRESTIA, and SMBC Trust Bank.
Absence from code search is not proof none exists. The important positive
evidence is that recent clients still choose a full browser and HTML/CSV,
rather than a stable public consumer API.

## Runtime assessment

| Runtime                                                  | Fit                                                                                                         | Reason                                                                                                                                                                                                                                                                           |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Local Windows Kuebiko / persistent Chrome                | **Verified for GLOBAL PASS discovery; rejected once for PRESTIA login**                                     | GLOBAL PASS direct login and 15-month activity navigation succeeded. PRESTIA's first credential POST received Akamai 403.                                                                                                                                                        |
| OCI VM or Kubernetes pod with persistent browser profile | **Best first unattended GLOBAL PASS PoC; medium-high confidence**                                           | Full Chrome/Xvfb/Patchright and durable profile are straightforward; the remaining question is whether a fresh Linux/cloud browser earns an accepted Turnstile token.                                                                                                            |
| Cloudflare Container                                     | **End-to-end browser transport through TAMIA verified; GLOBAL PASS login untested; medium-high confidence** | Playwright Chromium 128 loaded Abema with HTTP 200 through a WebSocket relay, `cf1:network`, an existing hostname route and TAMIA. The relay preserves Chromium-originated TLS bytes. GLOBAL PASS still needs its own minimal hostname inventory, routes and bounded login test. |
| Cloudflare Browser Rendering                             | **Plausible without TAMIA; not validated for this relay**                                                   | It can execute browser code, but the verified SOCKS/WebSocket/hostname-route path is the Container design. Use only after independently proving compatible proxy and profile behavior.                                                                                           |
| Cloudflare Worker isolate                                | **Unproven for GLOBAL PASS login; unsuitable for PRESTIA login**                                            | `fetch()` cannot itself execute the Turnstile browser widget, and PRESTIA rejected the tested browser credential POST. Use only for orchestration/storage or after a compliant browserless token and authenticated read flow are demonstrated.                                   |
| Official Android app-derived mobile transport            | **Best next PRESTIA PoC; medium confidence**                                                                | Static analysis identifies ordinary mobile HTML routes and XPath schemas rather than a native JSON API. A guarded local replay must still validate form state, Caulis fraud signaling, OTP, cookies, and accepted egress.                                                        |

Keep `prestia-bank` and `prestia-globalpass` as separate collector identities,
credential scopes, session generations, host allowlists and health checks.
They can run in one scheduled workflow only after both gates pass. A failure
or login redirect on one must not cause password retries or writes on the
other.

## Cost and automation rating

| Capability                                   |         Cost (1-5) | Automation outlook                               | Main risk                                                                   |
| -------------------------------------------- | -----------------: | ------------------------------------------------ | --------------------------------------------------------------------------- |
| Monthly balances via PRESTIA Online HTML     |                  4 | Low until an accepted bootstrap exists           | Akamai denied the first tested credential POST                              |
| 180-day PRESTIA account CSV collection       |                  3 | High only after an accepted bank session exists  | Bootstrap, per-account/currency selection, range row caps and downloads     |
| Six-year PRESTIA PDF statement backfill      |                  3 | High only after an accepted bank session exists  | Bootstrap, issue cadence/catalog and PDF parsing                            |
| Domestic/overseas PRESTIA transfer histories |                  4 | Medium after bootstrap                           | Login, pagination and overlapping representations                           |
| GLOBAL PASS detailed activity in Chrome      |                  3 | Medium-high; login and month navigation verified | Turnstile/browser runtime, HTML drift and pending-row identity              |
| Browserless GLOBAL PASS Worker               |       4 / unproven | Unknown                                          | Fresh accepted Turnstile token and Nablarch state                           |
| App-derived PRESTIA Mobile HTML extraction   |                  4 | Medium after one accepted bootstrap              | Hidden form state, Caulis fraud signal, optional OTP, HTML drift and no CSV |
| Contracted API                               | 5 / not applicable | Technically high, operationally unavailable      | Regulated intermediary contract and aggregator dependency                   |

## Next bounded validation

All steps are read-only. Do not enter a transfer, FX trade, time deposit,
limit, card-control, registration, or settings screen except to leave it.

1. Upgrade provenance by extracting the current Play-delivered split set from
   an owned device and compare package/version/signers before treating the
   1.4.0 static snapshot as current official evidence.
2. Implement the app-observed mobile GET/bootstrap and one balance-summary
   request locally, using a fresh in-memory cookie jar and the packaged Caulis
   login flow. Print only status/schema summaries. Stop on OTP, rejection or
   any write page; do not repeat credential submissions without a materially
   different, evidence-based configuration. Keep PRESTIA Online browser
   automation as the fallback and desktop CSV/PDF as the durable export path.
3. Implement a local GLOBAL PASS HTML parser around the verified direct login
   and 15 month selector. Capture no write forms. Derive a stable normalized
   key from documented fields and retain enough raw restricted evidence to
   reconcile pending-to-posted transitions.
4. From the successful Kuebiko capture, enumerate the exact GLOBAL PASS origin,
   Turnstile and redirect hostnames required before and during login. Add only
   the target-origin hostnames that must exit via TAMIA as account hostname
   routes, mirror the finite set in the relay allowlist, and use the verified
   Container -> `cf1:network` path for one bounded login. Do not route
   `challenges.cloudflare.com` through TAMIA unless a separate A/B establishes
   that it is required. No SSH key, Tailscale path or proxy installation on
   TAMIA is needed for this first test.
5. Separately test the public GLOBAL PASS page with a Worker `fetch()` client
   and inspect form/state shape without sending credentials. Continue to a
   credential POST only if there is a legitimate, freshly accepted Turnstile
   token path; do not fabricate, replay, or bypass the token.
6. Compare one posted GLOBAL PASS transaction against the PRESTIA app/account
   ledger when that route works. Verify family attribution, pending-to-posted
   identity, and whether the app shows only the cash debit or any complete
   card-detail record.

## Open questions

- Does this account require optional OTP at every sign-on, and can an existing
  accepted session be replayed after a browser restart or across runtimes?
- What are the precise idle and absolute session lifetimes for PRESTIA Online
  and GLOBAL PASS, and does explicit sign-off revoke every copy?
- Are balance/activity pages server-rendered HTML, internal JSON, or a mixture?
- What are the exact current CSV headers, encoding, stable identifiers, row
  ordering, and FX-rate/fee fields?
- Does the six-year statement catalog have a stable machine-readable index and
  stable PDF URLs/bytes?
- Does PRESTIA Online SSO currently open GLOBAL PASS without another member
  password, and is the resulting session scoped to `www.debit.vpass.ne.jp`?
- Does GLOBAL PASS offer any undocumented print/download artifact, or only
  month-by-month HTML?
- Can the primary GLOBAL PASS view filter by family card or user, and does it
  expose a stable opaque card identifier without a name or PAN?
- Do PRESTIA Online activity, its CSV, or PDF statements retain any family-card
  label, and can one member-site authorization be reconciled to one posted
  account debit without using a real amount in durable logs?
- Does a family-card transaction's ANA mileage credit go to the primary or the
  family member's Mileage Club number, and is cashback attributable by card or
  only as a combined JPY deposit to the primary account?
- Can a fresh OCI or Cloudflare-hosted Chrome session obtain an accepted
  GLOBAL PASS Turnstile token without importing the Kuebiko profile?
- Is there any supported way to obtain a production GLOBAL PASS Turnstile
  token in a Worker isolate, or must the scheduled collector always include a
  browser runtime?
- Does GLOBAL PASS accept Container Chromium over the now-verified
  `cf1:network`/hostname-route/TAMIA transport, and should
  `challenges.cloudflare.com` use normal Cloudflare egress or TAMIA? Keep this
  as a separate A/B; the Abema result proves transport only.
- Does Local Domain Fallback alone prevent a matching account hostname route
  from selecting TAMIA for the user's current WARP client version, or is a
  matching Split Tunnel Exclude also required? Verify on the personal-device
  profile before creating production routes; the official guarantee is only
  that Local Domain Fallback changes DNS and Split Tunnel Exclude changes the
  traffic path.
- Does a current owned-device Play copy have the same signer and protocol as
  the third-party 1.4.0 snapshot, and does its Caulis-assisted mobile sign-on
  accept a guarded pure HTTP implementation? Static analysis found system
  certificate validation and no common integrity/pinning references, but this
  still needs runtime confirmation.

## Regular maintenance of PRESTIA Online (2026-12-24)

The bank's [regular maintenance page](https://www.smbctb.co.jp/maintenance.html)
lists twelve dated windows for 2027, each from Sunday 21:00 to Monday 07:00 JST:
17 January, 21 February, 7 March, 18 April, 9 May, 13 June, 11 July, 15 August,
19 September, 17 October, 14 November and 12 December. PRESTIA Online, PRESTIA
Mobile and the app stop. The bank says that other maintenance can happen too.

The dates are not one weekday of the month, so each is a dated window, not a
monthly rule. The 06:30 JST collection falls inside each of them on the Monday.
The page is the source's registered maintenance reference (migration `0189`);
the windows themselves become rules only through a maintenance edit
([schedules](../schedules.md#agent-maintenance-tools)). It answered HTTP 403 to
a plain client from a cloud host.

## Primary references

- [PRESTIA Online/Mobile](https://www.smbctb.co.jp/service/online/)
- [Official banking channel comparison](https://www.smbctb.co.jp/service/welcome/channel.html)
- [Official app feature page](https://www.smbctb.co.jp/service/app/banking/)
- [GLOBAL PASS member website versus internet banking FAQ](https://faq.smbctb.co.jp/faq/show/1842?category_id=42&site_domain=smbctbjp)
- [Balance Summary help](https://www.smbctb.co.jp/ib_help/ai/balance_summary.html)
- [Account Details and Activities help](https://www.smbctb.co.jp/ib_help/ai/account_details_and_activities.html)
- [CSV download help](https://www.smbctb.co.jp/ib_help/ai/download_account_activities.html)
- [Statement and balance-report help](https://www.smbctb.co.jp/ib_help/ai/statement.html)
- [Domestic transfer acceptance history](https://www.smbctb.co.jp/ib_help/transfer/domestic_transfer_history.html)
- [Overseas remittance history](https://www.smbctb.co.jp/ib_help/transfer/overseas_remittance_history.html)
- [SMBC Trust Bank app](https://www.smbctb.co.jp/service/app/banking/)
- [Official Google Play listing](https://play.google.com/store/apps/details?id=jp.co.smbctb.prestia_app)
- [GLOBAL PASS guide](https://www.smbctb.co.jp/product/globalpass/pdf/gpguide.pdf)
- [GLOBAL PASS family-card article and member-site example](https://www.smbctb.co.jp/globalcompass/tips/globalpass-familycards/)
- [GLOBAL PASS benefits](https://www.smbctb.co.jp/product/globalpass/benefits/)
- [GLOBAL PASS application help](https://www.smbctb.co.jp/ib_help/globalpass_apply_for_globalpass.html)
- [GLOBAL PASS introductory campaign](https://www.smbctb.co.jp/gpstart2/)
- [GLOBAL PASS security and enrollment](https://www.smbctb.co.jp/service/security/gp/)
- [GLOBAL PASS member-site terms](https://www.smbctb.co.jp/gp/terms/pdf/prestia_ja.pdf)
- [Cloudflare Turnstile overview](https://developers.cloudflare.com/turnstile/get-started/)
- [Cloudflare Turnstile server-side validation](https://developers.cloudflare.com/turnstile/get-started/server-side-validation/)
- [Cloudflare Workers VPC binding API](https://developers.cloudflare.com/workers-vpc/api/)
- [Cloudflare VPC Networks](https://developers.cloudflare.com/workers-vpc/configuration/vpc-networks/)
- [Cloudflare Zero Trust routes](https://developers.cloudflare.com/cloudflare-one/networks/routes/add-routes/)
- [Cloudflare initial resolved/token IPs](https://developers.cloudflare.com/cloudflare-one/networks/routes/configure-initial-resolved-ips/)
- [Cloudflare Local Domain Fallback](https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/configure/route-traffic/local-domains/)
- [Cloudflare One Client route traffic](https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/configure/route-traffic/)
- [Cloudflare Workers TCP socket considerations](https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/)
- [OpenSSH dynamic forwarding (`ssh -D`)](https://man.openbsd.org/ssh#D)
- [Bank API policy](https://www.smbctb.co.jp/eaea/)
- [Contracted API operators](https://www.smbctb.co.jp/dendai/detail.html)

## Shared DATA bucket (U09, 2026-09-11)

The GLOBAL PASS collector does not read `COLLECTION_TARGET`. Persistence is the
`DATA` binding to `kogane-raw-evidence` only. The switch and the importer were
retired on 2026-09-13 (`docs/collection.md`). The Worker persists the run itself
with `packages/collection` — the already-sanitized monthly activity pages and
the collector manifest, then the `terminal-v1` manifest last. The daily
`17 18 * * *` schedule was unchanged by this switch; since
[#430](https://github.com/risu729/kogane/pull/430) (2026-10-05) it is the
Processor's alarm job `prestia-globalpass` (03:17 JST in
`config/alarm-jobs.json`), not a Cron trigger. The Container image, relay,
browser binding and tunnels are untouched: the Worker writes the run, not the
container. The run is stored once, in `DATA` (plan 00).

A successful run still declares `coverageStatus: partial`, because the provider
exposes a rolling window of statement months. Since the page walk of 2026-10-04
(below) the account unit of a successful run is `complete`: every selected
month was captured whole (`sharedOutcome`,
`services/collector-globalpass/src/shared-collection.ts`). Until then the
collector stored only the first page of a month.

Artifact roles and terminal fields are in
[`docs/collection.md`](../collection.md#prestia-globalpass-kogane-globalpass-collector-poc).

## GLOBAL PASS activity pages and refusals (2026-09-27)

Observed on the live Account Activities screen by the owner's agent
(structure and counts only, no values):

- The month select (`W131301.referenceDate`, a placeholder option plus 15
  months) submits by POST on change.
- A month with more than ten statements shows `Found N Result [p/Ppage] Back
  Next`. Back and Next are Nablarch POST links; there are no page-number
  links and no page-size setting. A page holds at most ten statement blocks
  (each block two `table.tableStyle4`). Of 15 months, five had two pages;
  the largest stated total was 20. (This survey also said a month of ten or
  fewer shows no pager. That was wrong: on 2026-10-04 such a month showed
  `Found N Result [1/1page] Back Next` with both links disabled; only a month
  with no statement shows no pager. See
  [the pager section](#global-pass-pager-and-page-walk-2026-10-04).)
  Whether a month ever had a second page before is not known to the owner.
- Stored captures had shown a month stating 16 results with 16 rows and no pager
  link. That is not reconciled with the above: the collector in this repository
  then kept `page.content()` once per month and followed no Next link, and
  nothing here shows what rendered that capture.

Production runs, the seven nights before 2026-09-27: every night both selected
months were refused by the activity sanitizer, so no page was stored. Which of
its checks refused them was not recorded then. The Worker now records it as a
closed code (`globalpass_html_contract_invalid`, `_redaction_failed`,
`_shape_unreviewed`, `_utf8_invalid`), and logs each month's stated total and
page numbers as counts. The collector then stored page 1 only, and marked a
month whose page states more pages `activity_pages_unwalked`
([ADR 0026 amendment](../adr/0026-collector-unit-coverage.md#amendment-2026-09-27-global-pass-pagination-observed-sanitizer-refusals-get-closed-codes));
since 2026-10-04 it walks every page
([below](#global-pass-pager-and-page-walk-2026-10-04)).

Open then: which check refuses production pages (answered 2026-09-28/29); the
pager's markup (answered 2026-10-04 from the live DOM); whether `Found N
Result` appears for a month of ten or fewer (it does).

## GLOBAL PASS refusal shape diagnostic (2026-09-28)

Since 2026-09-27 the production runs log the refusal code
`globalpass_html_contract_invalid` for every month, which seventeen checks of
the sanitizer share. From this change on, the `artifact-write` diagnostic
line of a refused page also carries a `shape` object: which expectation
failed (a closed code such as `forbidden_token`, `activity_heading_missing`,
`credential_field` or `hidden_name_unallowed`), on which element and
attribute class, and counts of the page's markup (tables, rows, cells, forms,
scripts, links, the reviewed hidden inputs), landmark booleans (doctype,
activity heading, title, login field, password field, month select) and
forbidden-token occurrences, with the byte and text lengths reduced to their
number of digits. It carries no text, attribute value, URL or number read
from the page. The manifest's failure entry carries the same expectation as
`expectationCode`
([ADR 0026 amendment](../adr/0026-collector-unit-coverage.md#amendment-2026-09-28-global-pass-sanitizer-refusals-log-a-counts-only-shape)).

No error-banner landmark is recorded: no error-banner markup has been
observed on GLOBAL PASS.

## GLOBAL PASS activity pages in English (2026-09-29)

The night of 2026-09-28 logged the shape of both refused months: expectation
`activity_heading_missing` on a logged-in page (title present, month select
present, no login or password field, no forbidden token), one with no table
(a month without transactions) and one with 21 tables. A live survey of the
same pages the next day found why. GLOBAL PASS serves the statement pages in
the language of the session, and the collector's session is English
(`engUseFlg` 1): the pages are titled `Account Activities`, the month page
(`/p/statementInquiry/RW1313010101`) is headed `Viewing Monthly Account
Activities`, the selected month (`RW1313010201`) is headed with the month,
and the table headings are English (`Transaction Date`, `Transaction Detail`,
`Transaction Currency and Amount`, … — the ones the activity parser already
reads). 「ご利用明細」 and 「利用明細」 appear nowhere on them. A language link
(`Change language to Japanese`) is offered; the collector does not use it.

The sanitizer now takes the activity page in either language: its heading
landmark is 「ご利用明細」, 「利用明細」 or `Account Activities`. Read against
the reviewed contract, the live English month page differed in two more places,
which are admitted exactly and nothing else:

- the download form's action is written relative,
  `/p/statementInquiry/RW1313010301`, instead of the absolute URL of the same
  path on the same host; it still counts as the one static-action form of
  variant A;
- the `Manage Services` menu link carries one handler outside the reviewed call
  grammar,
  `if (window.innerWidth < 640) { $(this.parentNode).toggleClass('closed'); } else { $('#chgAccountSettingMenu')[0].click(); } return false;`,
  admitted with its `<` literal or as `&lt;` (a DOM serializer may write
  either). Like every handler it is stored as `return false;`.

The survey found nothing else outside the contract on that page: every link,
script and image path, hidden input name and count, and form count matched.

A page named 「ご利用明細」 or 「利用明細」 is accepted as before, and the
absolute download action and the reviewed handler grammar stay accepted; every
other check is unchanged
([ADR 0026 amendment](../adr/0026-collector-unit-coverage.md#amendment-2026-09-29-global-pass-activity-pages-in-english)).

Open: whether the pages the Container captures (`page.content()`) match the
live DOM in every other respect, which the next night's run shows.

## GLOBAL PASS pager and page walk (2026-10-04)

Production, fetch_run 903 (2026-09-29): the first run after the English
pages were admitted stored both selected months' pages (no `artifact-write`
error, `activity_heading_missing` not seen again), and the account unit
ended `failed` with `activity_pages_unwalked`: one month had a second page
the collector never read. Every run so far ended `partial`, so
`globalpass-activity` has never been parsed from a shared run.

Observed on the live site by the owner (round 8 and its addendum; structure,
counts and fixed labels only), in English and, with the owner's approval and
switched back afterwards, in Japanese:

- **Path.** A selected month is `/p/statementInquiry/RW1313010201`. Month
  selection, Next and Back are all POSTs to that same path, full page loads
  (not XHR), answered 200.
- **Form.** The whole list, both pagers and every statement block sit inside
  `form name="nablarch_form5"`, method `post`, no `action`. Its hidden inputs
  are only `nablarch_hidden` (a value of three characters) and
  `nablarch_submit` (empty before submit). Each statement block also has a
  `button[type=button]` (no name) and an `a.jsToggleHook`.
- **Pager.** Two identical pagers per page, above and below the list, each a
  `div.nablarch_paging` with four children: `div.resultCountHeader`
  (`Found N Result`; Japanese 「検索結果 N件」),
  `div.nablarch_currentPageNumber` (`[p/Ppage]`; 「[p/Pページ]」),
  `div.nablarch_prevSubmit` (`Back`; 「前へ」) and `div.nablarch_nextSubmit`
  (`Next`; 「次へ」). Markup, classes, names and behaviour are the same in both
  languages; only these texts differ.
- **Links.** An enabled Next is `a.nablarch_nextSubmit` inside its div, with
  exactly the attributes `class`, `name`, `href`, `onclick`, `tabindex`:
  `name` is `nextSubmit` on the top pager and `nablarch_form5_2` (Nablarch's
  automatic numbering) on the bottom one, `href` is the same path with
  no query or fragment, `onclick` is `return
  window.nablarch_submit(event, this);`. Back is the same with `prevSubmit`.
  A disabled link is its label as plain text in the div, no `a`, still shown.
- **Two pages.** Page 1 of a two-page month showed `[1/2page]` and ten
  statement blocks (`table.tableStyle4` ×20, two per block), Back disabled.
  Next loaded `[2/2page]` with the same N on both pagers, the same title,
  headings (an empty h1, the month in an h3: `YYYY/MM` in English,
  「YYYY年M月」 in Japanese, no h2) and the same set of table header labels,
  six blocks (×12), Next disabled and Back enabled; 10 + 6 equalled N. Back
  returned to page 1 by the same POST.
- **Table labels.** English: Transaction Date, Transaction Detail, Transaction
  Currency and Amount, Transaction Fee, ATM Fee, FX commissions, Status,
  Approval Number, Remarks, Local Currency and Amount, Local Fee, Applicable
  Rate; written in two notations that differ only in line breaks. Japanese:
  お取引日, お取引内容, お取引通貨 金額, お取引手数料, ATM手数料, 為替手数料,
  確定状態, 承認番号, 備考, ご利用通貨 金額, ご利用手数料, 換算レート. The
  Japanese month page is titled 「利用明細照会」.
- **Small and empty months.** A month of ten or fewer still shows `Found N
  Result [1/1page] Back Next` with both links disabled (the 2026-09-27 note
  above said otherwise). A month with no statement shows no Found line, no
  pager and no table.
- **Month switch.** Selecting another month resets the pager to page 1; a
  month's page 2 is not remembered.
- **First click.** With the extension's coordinate click, the first click on
  Next after a page load did not navigate once; with click events sent in the
  page, Next and Back navigated on the first click every time. It is not
  site behaviour.
- **Language.** 「Change language to Japanese」 sits in `form
  nablarch_form2` (post; hidden `cc`, `engUseFlg`,
  `nablarch_needs_hidden_encryption`, `nablarch_hidden`, `nablarch_submit`).
  Its `onclick` is `set_language()` with no argument, a function that reads
  and writes a cookie and neither touches `engUseFlg` nor submits; its `href`
  is `/p/statementInquiry/RW1313010101`, which the default navigation GETs.
  The hidden `engUseFlg` was `1` in both languages, so the language follows
  the cookie, not that input. The first switch reloaded the page still in
  English and the second switched it; why is not known.

What the collector does with this
([ADR 0026 amendment](../adr/0026-collector-unit-coverage.md#amendment-2026-10-04-global-pass-walks-every-page-of-a-month)):
after selecting a month the container clicks the top pager's enabled Next,
waits for the POST to the same path, checks that the new page states the next
index, the same page count and the same total, and sends every page; page 1
is stored as `activity-YYYY-MM.html` and page N as `activity-YYYY-MM-pN.html`.
The Worker calls a month whole only when it is empty (no Found line, no
pager, no block) or when every page states the same N and P, pages 1..P are
captured, and the blocks add up to N. The pager is read in both languages.

Limits:

- No run has walked a page yet. Whether `page.content()` after a Next POST
  matches the surveyed DOM, and whether page 2 passes the sanitizer (its form
  and hidden-input counts were not reported), is shown by the first run.
- Whether page 2 keeps the month selected in its month select was not
  reported; the activity parser requires it and fails the page otherwise.
- Whether the server stores the language choice is not verified. The
  collector logs in with a fresh browser each run and sets no language
  cookie, so the owner's browser does not change what it receives; nightly
  runs have been English.
- The Japanese pages were observed live only; no run has stored one. The
  sanitizer accepts the Japanese title and labels (synthetic test), and the
  activity parser reads only the English table labels, so a Japanese page
  would be stored and fail its parse.
- The walk stops at five pages a month (fifty statements; the largest month
  seen stated 20). A longer month is stored as its first five pages and
  marked `activity_pages_unwalked`.
- What the pages of a month look like when a statement is added or removed
  between two runs (which page a row moves to) has not been observed.

## GLOBAL PASS first shared-run parse (2026-10-04)

The first nightly run after the page walk (fetch_run 989, 2026-10-04 18:18Z)
registered `success` with one page for each of the two selected months, so
its pages were the first shared-run GLOBAL PASS pages admitted to parsing.
`global-pass-activity@1.1.0` refused both (`parser_rejected`). The same
parser reads the 48 importer-era pages 1.0.0 read and refuses the 22 that
1.0.0 refused, so the refusal is of the collector's captures. Production
stores only the closed code, not which check refused.

On synthetic pages the sanitizer leaves everything the parser reads (doctype,
the month select's `value` and `selected`, the pager text, the tables'
`th`/`td`), and the collector's page with the parser's synthetic statement
parses after sanitizing
(`packages/parsers/test/global-pass-sanitized-contract.test.ts`). An empty month
as the collector sees it (no Found line, no pager, no table) was refused by
1.1.0's table-cardinality check; 1.2.0 reads it as no rows (below).

Empty months in the parser (2026-10-04, after the above):
`global-pass-activity@1.2.0` reads page 1 of a month with its month select and
no Found line, no pager and no table as an `ok` parse with no observation (no
warning, no zero amount); 1.1.0 refused it. A zero-table page with any part of
the pager, or a later page, stays refused
([ADR 0026 amendment](../adr/0026-collector-unit-coverage.md#amendment-2026-10-04-global-pass-empty-months-are-read-as-no-rows),
[observations](../observations.md#global-pass-empty-months-are-read-as-no-rows-activity-parser-120)).
The empty month was observed in English only.

Production result (2026-10-05, read-only counts): after #474 was deployed,
1.2.0 read both pages of fetch_run 989 `ok` with no observation, so the two
stored shared-run pages were empty months and the cause of their 1.1.0
refusal is known. Of the 70 importer-era pages, 48 parse `ok` with the same
rows as 1.1.0, 20 (the zero-table pages) parse `ok` with no row, and 2 stay
refused. Shared runs have no transaction observation yet.

Limit: which check refused the 2 remaining importer-era pages is not stored.
The owner's counts-only replay names it
([operations](../operations.md#replaying-a-parser-rejection)):

```sh
mise exec -- bun services/processor/scripts/replay-diagnostics.ts globalpass-activity 2
```

Its output is a closed code per refused page (for example
`table_cardinality`, `month_selector_selected_cardinality`,
`header_missing`) and a shape of counts and booleans (doctype, selects and
options, tables by `th` count, the activity table's rows by cell count and
how many of the parser's required and the surveyed English and Japanese
labels it has, the pager), with no text, value or date.

One of the two (artifact 679), replayed by the owner, is `unclassified_table`:
10 records in the activity table but 9 compact/expanded pairs, in one parent
`div` outside the activity table, followed in that `div` by a table with two
headers and one cell
([observations](../observations.md#global-pass-a-refused-page-has-ten-records-and-nine-detail-pairs-replay-diagnostics-no-parser-release)).
What that table means and whether it belongs to the tenth record is
unobserved, and no parser change follows from the counts alone. The replay's
shape now also prints which record each pair carries, the record without a
pair, and how the two-header table's headers and cell compare with the
activity and detail tables, as positions, booleans and pattern classes, and
compares the page with the newest capture of the same key that has a
published parse
([ADR 0026's amendment of 2026-10-08](../adr/0026-collector-unit-coverage.md#amendment-2026-10-08-global-pass-replay-compares-records-with-detail-tables)).

## PRESTIA Online deposit-account activity, desktop (2026-11-20)

Read-only observation for
[#1235](https://github.com/risu729/kogane/issues/1235), in the owner's own
browser session on the desktop site (`online.smbctb.co.jp`), with no
download, no write route and nothing kept but the shapes below. The scheduled
collector reads the mobile site (`mobile.smbctb.co.jp`, Android WebView
profile) instead, whose HTML differs from the desktop one: the mobile balance
page uses `mc_cardTbl*` card markup, and the desktop activity page uses none.
The desktop shapes are therefore evidence for the request flow and the limits,
not a parser contract for the mobile pages.

**Flow.** Menu 口座詳細・取引履歴 posts the header form to
`/ib/top/TOMETOPaccountinfokozashosai.prst`. The page holds form `ACKSDSP`
with the usual Nablarch hidden fields (`_FRAMEID`, `_TARGETID`, `_LUID`,
`_TOKEN`, `_FORMID`, `_SUBINDEX`, `LOCALE`) plus `JUMP_PAGE`, `TOTAL_PAGE`,
`TOTAL_ROW`, `PAGE_INDEX`, `SORT_INDEX`, `SORT_ORDER`, `EVENTID_PREFIX`,
`selectAccountIndex`, the radio `inquiryPeriodDesignate` (`0` today, `1` last
30 days, `2` last 180 days, `3` custom) and the texts
`tradingHistoryPeriodFrom` / `tradingHistoryPeriodTo` (`YYYY/MM/DD`,
maxlength 10). An account picker lists every deposit account with the columns
口座, 口座番号, 預入番号, 満期日, 通貨, 金額; picking one posts
`/ib/accountinfo/ACKSDSPnext1.prst` (account detail and its history for the
period currently selected). 照会する posts `/ib/accountinfo/ACKSDSPnext2.prst`.
Paging posts `ACKSDSPpages` (page number), `ACKSDSPpreviouspage` and
`ACKSDSPnextpage`. The CSV link posts `ACKSDSPtorihikidownload` (not
exercised). The picker has one row per deposit account, and a foreign
MultiMoney account has one row per currency.

**Limits stated on the page.** At most 180 days; at most 250 rows for yen
ordinary, MultiMoney yen ordinary and yen current accounts, and 150 for USD
ordinary and MultiMoney foreign ordinary accounts. Older activity is in the
statements (取引明細書).

**Result table.** `table.table-normal.wacs-sortable`, 20 rows per page, newest
date first, every header sortable. Yen accounts: 日付 | 取引内容 | 出金 | 入金.
Foreign accounts add 為替レート (`-` on every observed row). 日付 is
`YYYY/MM/DD`; 取引内容 is bilingual `<Japanese> / <English>` and may carry a
counter-account reference; exactly one of 出金 / 入金 holds an amount, written
`9,999 JPY` or `9,999.99 USD` (thousands separators, the ISO code after the
number, the currency's minor digits). There is no running-balance column and no
row identifier. `TOTAL_ROW` and `TOTAL_PAGE` carry the query's row and page
counts (`TOTAL_PAGE` is `TOTAL_ROW` / 20 rounded up), and the page also prints
`N件`. An empty period shows message code `ACKSDSP13`
(指定された照会期間の取引履歴が存在しません) with zero rows. How a query over
the cap reports the cut was not reached: no observed query came near 250 or 150.

**Consequences for #1235.** The packaged Android app names the same query and
paging routes on the mobile host (`ACKSDSPnext2`, `ACKSDSPpages`) with its own
entry `ACKZDSPkozashosai` (see
[Confirmed application architecture](#confirmed-application-architecture-and-read-paths)),
so the flow above is the likely mobile flow, but the mobile markup of the
picker, the period form and the result rows is unobserved. A parser needs that
markup first, from the app's packaged extraction schema or one mobile capture.
Because rows carry no identifier and two identical rows on one day are
possible, publication needs an identity of date, description, signed amount
and the occurrence index among identical rows of the same query.

## PRESTIA Online statement list, desktop (2026-11-20)

Read-only observation for
[#1253](https://github.com/risu729/kogane/issues/1253) in the same session; no
statement was opened or downloaded. Menu 取引明細書 posts the header form to
`/ib/top/TOMETOPaccountinfoestatement.prst`, which holds form `ACESLST` with
the Nablarch hidden fields plus selects `selectOutputYear` (an empty choice
and seven years, the current year and six before it) and `selectOutputMonth`
(an empty choice, 1–12 and すべて), and a 検索する button. Without a search the
page lists the 12 most recent issue months in `table.table-normal` with the
columns 発行年月 (`YYYY/MM`) | 取引明細書・取引残高報告書, one 閲覧する link per
row. Each link posts `ACESLST` to `/ib/accountinfo/ACESLSTnext<n>.prst` with
the row index (`0`–`11`) as the second `doTransaction` argument and target
`_blank`; the link carries no file name or hash. The page states that a
statement appears from the 5th business day of the following month (March's
may take longer), that the transaction statement is monthly and, without
activity, once a year as of the end of March, that the balance report follows
the same rule on mutual-fund holdings, and that six years are kept. Because the
link carries no stable file name, the content hash stays the statement's
identity. Whether the search returns every month of a year on one page and
what the 閲覧する response is (PDF bytes or a viewer page)
are unobserved, as is the mobile equivalent. (Correction 2026-12-10: the app's
packaged WebView route table does list `ACESLST`; the mobile statement route is
recorded in
[PRESTIA Mobile deposit-account activity](#prestia-mobile-deposit-account-activity-and-statements-2026-12-10).)

## PRESTIA Mobile deposit-account activity and statements (2026-12-10)

Owner-approved read-only observation for
[#1235](https://github.com/risu729/kogane/issues/1235) and
[#1253](https://github.com/risu729/kogane/issues/1253), in two sessions of the
owner's own browser on the mobile site (`mobile.smbctb.co.jp`) around
04:58 and 05:40 UTC (13:58 and 14:40 JST), each ended with sign-off. Requests
were replayed from the page with `fetch`, so the shapes below are the raw
server HTML a collector receives, without the page's own scripts. Only shapes
are recorded; one statement PDF was read in memory for its type and digest and
nothing was kept.

**Flow.** The app's flow works as is: `GET /ib/portal/POSNIN1prestiatop.prst`
(home, fresh form `POMHTOP`) → `POST /ib/top/TOMETOPaccountinfokozazandaka.prst`
(balance) → `POST /ib/accountinfo/ACKZDSPkozashosai.prst` with the account's
key as `_SUBINDEX` (detail and a default result) →
`POST /ib/accountinfo/ACKSDSPnext2.prst` (query) →
`POST /ib/accountinfo/ACKSDSPpages.prst` with `JUMP_PAGE=<n>` (page n).

- The balance page's account links are only in the last cell of each
  `table.table-normal.mc_cardTbl_origin` row, written
  `javascript:doTransaction('/accountinfo/ACKZDSPkozashosai','<key>',false,null,ACKZDSP,null,null);`
  with keys `yenSaving-<n>`, `foreignCurrencySaving-<n>` and
  `foreignCurrencyTimeDeposit-<n>`. Ordinary tables have the headings 口座 |
  口座番号 | 通貨 | 利用可能額 | (empty); term tables 口座 | 口座番号 |
  預入番号 | 満期日 | 通貨 | 預入金額 | (empty).
- The detail page names the account in the one `span` of
  `table.mc_table-form__1`: `<product> <account number> <currency>`; one yen
  account omits the currency.
- Every `_TOKEN` is single-use. Posting a spent token returns an error page
  (forms `PRESTIAHEADERFORM` and `PRESTIABLANKFORM`, heading
  エラーが発生しました) and the session stays usable: the home `GET` issues a
  fresh `POMHTOP`. Each next request uses the form of the latest response.

**Period.** The text fields `tradingHistoryPeriodFrom` /
`tradingHistoryPeriodTo` (`YYYY/MM/DD`) decide the period; the radio
`inquiryPeriodDesignate` does not. The earliest accepted start is today minus
179 days in JST; minus 180 gives `ACKSDSP07`. Other codes: empty fields
`_EHSY0000`, a malformed date `ACKSDSP05`, a future date `ACKSDSP08`, a start
after the end `ACKSDSP09`, and no activity `ACKSDSP13` (`TOTAL_ROW=0`,
`TOTAL_PAGE=1`, no rows), each in `#errorMsgArea`.
**A page with an input error still shows the previous query's rows and totals**,
so only a page without a message, or with `ACKSDSP13` alone, is a result.

**Result.** The raw HTML carries the rows twice with identical content:
`table.mc_cardTbl_origin` (`thead th[data-sortindex]`, `tbody tr td`) and the
hidden cards `div.mc_cardTbl.mc_cardTbl_history > div.mc_cardTbl_row`, each
cell a `div.mc_cardTbl_td` under its `div.mc_cardTbl_th[data-sortindex]`.
The `data-sortindex` keys are `date`, `transactionContents`,
`withdrawalSortKey`, `depositSortKey` and, on foreign accounts only,
`transactionStandardRateSortKey`. Yen rows have four cells. Dates are
`YYYY/MM/DD`; amounts `9,999.99 AUD` or `999,999 JPY` with the other side
empty; the rate is `-` or `1 AUD につき 999.99 JPY`. Rows are 20 per page,
newest first; `TOTAL_ROW` and `TOTAL_PAGE` stay the same on every page of a
query, and paging with the period fields works. Identical rows (same day,
description, amount and rate) are common: one account showed 72 rows with 48
distinct. Real volumes were tens of rows per account in 180 days, far below the
desktop page's caps (250 yen, 150 foreign); how the mobile site reports a cap
is unobserved.

**Statements.** Menu 取引明細書 (`TOMETOPaccountinfoestatement`) holds form
`ACESLST`. `POST /ib/accountinfo/ACESLSTnext1.prst` with
`selectOutputYear=<YYYY>` and `selectOutputMonth=13` (すべて) lists one year
(about 12 rows). The menu page holds `selectOutputYear` (an empty choice and
seven years), `selectOutputMonth` (an empty choice, 1–12 and すべて) and, before
any search, the 12 most recent issue months in `table.mc_table-normal__1`, one
row of `<td>YYYY/MM</td><td>閲覧する</td>` each; the link calls
`doTransaction('/accountinfo/ACESLSTnext2','<row 0-11>',…,ACESLST,'_blank',…)`.
A year before the account's first statement prints a message with code
`ACESLST01`, and the page still links statements (2026-12-26, a requested run
refused each such year for that). By its size it is the menu page with its 12
recent months plus the message: every such year returned 33,465 bytes, the menu
33,207 and a list with one row fewer 32,891. The rows of such a page were not
read. Not observed: whether the mobile `ACESLST` form carries `hashedCIF` like
the home form, and whether a list's token still works for a list search after
its PDF downloads (the collector starts every list from a fresh home form
instead). `POST /ib/accountinfo/ACESLSTnext2.prst` with the `ACESLST` fields and
`_SUBINDEX=<row>` returns `200 application/pdf` as an attachment; it does not
spend the form's token, and two downloads of one statement had identical bytes.

**What the collector does (2026-12-10,
[ADR 0042 amendment](../adr/0042-prestia-bank-worker.md#amendment-2026-12-10-deposit-account-activity)).**
After the balance read, for every `yenSaving` and `foreignCurrencySaving` link
(time deposits are counted and skipped), it walks home → balance → detail →
query from today−179 to today (JST) → pages, checks the detail label and every
page's period, page index and totals, and stores the rows as
`activity/<account>-<CCY>.html` (dataset `prestia-bank-activity-html`, unit
`deposit-activity:<account>:<CCY>`). A query at 150 rows or more is replaced by
two whole-day halves, recursively; one day at the cap, or a split past 64
queries, fails the account (`activity-cap-reached`). Any message other than
`ACKSDSP13` fails the account (`activity-provider-message`); an unknown cap
notice therefore fails closed rather than splitting. An empty paging field is
read as 1, as the app does. Statements (2026-12-10,
[ADR 0042 amendment](../adr/0042-prestia-bank-worker.md#amendment-2026-12-10-statement-pdfs)):
on the first JST day of a month, and on a requested run
([amendment of 2026-12-24](../adr/0042-prestia-bank-worker.md#amendment-2026-12-24-a-requested-run-reads-every-statement)),
the run searches every offered year up to the
newest listed one and keeps every statement; other runs keep the menu's
current and previous issue months only. Each PDF is stored unchanged as
`statement/<YYYY-MM>.pdf` (unit `statement:<YYYY-MM>`). A year whose list can't
be read is recorded (`statementError`, `statementMessageCodes`) and the walk
goes on with the next year; `ACESLST01` alone means a year without statements
and is no error, unless the page or the newest list shows a statement of that
year, or the page links statements in a list the collector can't read.

## Statement PDF contents (2026-12-24)

Read from the 22 PDFs the first full walk kept. They are all this contract has:
the first holds the rows that open the accounts, and a month without movements
has no PDF. Shapes only; the parser is
`packages/parsers/src/parsers/prestia-bank-statement.ts`
([ADR 0042 amendment](../adr/0042-prestia-bank-worker.md#amendment-2026-12-24-reading-the-statement-pdfs)).

- **File.** PDF with a classic cross-reference table, Flate streams, form
  XObjects and one Type0 `Identity-H` font with a `ToUnicode` map, so text and
  positions are exact and no OCR is needed. Not encrypted.
- **Page frame.** Title `取引明細書（Statement）`, from page 2 the customer's
  name ending in 様, and a footer `SMBC Trust Bank Ltd.` with `Page n/ N`.
  Chapter headings are the only text above 13 pt. The last chapter is
  `取引明細書注意事項`, whose notes repeat the other chapters' names.
- **Movements.** Only chapter `お取引明細（異動明細）` holds movements. It is
  absent when a statement has none. Its sections, each optional:

| Section              | Table line                                                   | Amounts          | Notes                                                                                                                  |
| -------------------- | ------------------------------------------------------------ | ---------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `■円普通預金`        | `口座番号` and the number; a 7-digit account is `XXXX` + 3 digits | prefix `JPY`     | An account's first row is `お預り（おはじめ）`, amount and balance zero. No closing line.                              |
| `■外貨流動性預金`    | `口座番号`, the 8-digit number, `通貨`, the ISO code         | no prefix        | One table per currency; the last line is a date and the closing balance.                                               |
| `■外貨定期性預金`    | `口座番号` and the 8-digit number                            | prefix ISO code  | Two lines per movement: 日付, お支払 or お預り amount, 新規お預入 or 満期お支払; then 預入番号, 預入日, 税引後受取額 (maturity only), 満期日 and `FROM`/`TO <CCY> SAVINGS`. |

- **Savings columns.** 日付, お支払金額, お預り金額, 摘要, 差引残高. Dates pad
  with a blank (`2040/ 1/ 9`). A description takes one or more lines. Every row
  states the balance after it. A table that reaches the end of a page goes on at
  the top of the next one without headings.
- **Other chapters** (資産／お借入明細, 実現損益の明細 with
  `■インカムゲイン（利息）`, オーダーウォッチ, ご案内) state positions, tax
  detail and notices, not movements. They are not read. The interest there also
  appears as savings rows.
- **Checks on the stored files.** All 22 parse. Each account's balance runs on
  from one statement to the next without a gap. On the days both cover, the
  activity page and the statements hold the same movements one to one (94 rows),
  equal rows of one day included. The descriptions differ: the activity page
  adds an English part after ` / `.
- **Not observed:** a yen time deposit, a time deposit cancelled before
  maturity, a loan or investment-trust movement, and a statement from another
  contract.

## Balance page without a foreign-currency term deposit (2026-12-30)

Seen on the signed-in mobile balance page
(`/ib/top/TOMETOPaccountinfokozazandaka.prst`) at 2026-12-29 23:49 UTC, in a
browser, while no foreign-currency term deposit existed:

- The group `外貨普通預金・外貨定期預金` keeps its heading, its `総額` and the
  savings table `mc_table-normal__2`. The term table `mc_table-normal__3` and
  its responsive copy `div.mc_cardTbl` are absent. There is no empty table and
  no message in their place.
- The other seven groups, the notes and the savings tables are unchanged.
- The page does not say why the table is missing. The parser takes a page
  without it as a page without a term deposit. Every group, the notes and the
  savings tables are still required, and responsive copies, when present, must
  match the tables one for one.

Not observed: a page without a yen or foreign-currency savings account. The
parser still refuses it.
