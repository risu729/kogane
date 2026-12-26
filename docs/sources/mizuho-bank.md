# みずほ銀行 (Mizuho Bank): みずほダイレクト (Mizuho Direct) / みずほダイレクトアプリ (Mizuho Direct app)

> Dated source research and implementation notes. Earlier runtime/schedule
> claims may be superseded by later changes. See the
> [research scope](README.md), [current status](../current-status.md) and
> [schedules](../schedules.md) before using these notes as operational
> instructions.

Research date: 2026-08-26

## Registered deposit products checked on 2026-11-09 UTC

For [issue 1241](https://github.com/risu729/kogane/issues/1241), ordinary
read-only navigation in the owner's authenticated Chrome session inspected
the time/installment, foreign-currency and Global Account balance entries.
The bank offers these products, but each balance entry returned the registered
account list containing only the same ordinary-deposit account. No time,
installment, foreign-currency or Global Account card or placement was displayed.
This is a dated observation of the accounts registered in this web session;
it does not establish whether an unregistered account exists elsewhere.

| Visible navigation                                    | Observed servlet path        | Result                                                    |
| ----------------------------------------------------- | ---------------------------- | --------------------------------------------------------- |
| `積立・定期預金` (installment/time deposits)          | `/servlet/MENSRV0100101B.do` | Product menu with a time/installment balance-inquiry link |
| `残高照会` (balance inquiry) from that menu           | `/servlet/MENSRV0120001B.do` | Registered account list, ordinary deposit only            |
| `外貨預金` (foreign-currency deposits)                | `/servlet/MENSRV0100201B.do` | Product menu with an account-list/balance-inquiry link    |
| `口座一覧（残高照会）` (account list/balance inquiry) | `/servlet/MENSRV0130001B.do` | Registered account list, ordinary deposit only            |
| `グローバル口座` (Global Account)                     | `/servlet/MENSRV0100301B.do` | Product menu with a balance-inquiry link                  |
| `残高照会` (balance inquiry) from that menu           | `/servlet/DDEMEN3000001B.do` | Registered account list, ordinary deposit only            |

The observed navigation handlers use `doTransaction` with the corresponding
servlet name, a null subindex and the current form. Network observation of the
foreign balance, Global menu and Global balance reads confirmed a form POST
followed by a GET to the same path. Those POSTs carry only `_FRAMEID`,
`_TARGETID`, `_LUID`, `_TOKEN`, `_FORMID`, `_SUBINDEX` and `POSTKEY`.
Session-specific values are deliberately omitted. The responses are HTML;
there is no observed JSON contract schema for these products. The returned
account list had one ordinary-history read control, with the existing
`/BALINQ0301002B` handler. The product balance entries did not show a dedicated
"no contracts" message: absence here means no product card in the registered
account list, not a numeric zero balance or a parsed empty contract array.

The issue's stop-if-none-held branch therefore applies to the inspected
registered accounts. The catalogue keeps `term_deposit` as `not_collected`,
linked to the specific issue, with this dated scope limitation. No collector,
parser, endpoint allowlist or publication policy is added. The catalogue
version stays unchanged because neither its types nor statuses change. If a
product appears in the registered account list, first observe its nonempty
placement fields and pagination before adding collection. No placement,
enrollment or account-registration action was performed, and no personal
account identifiers, balances, tokens or captured HTML are retained here.

## 2026-09-13 direct-collector feasibility check

This follow-up tests a direct bank collector, not a user-export/import workflow.
Authenticated browser account and ordinary-deposit history reads succeeded.
The historical research below predates this follow-up.

- The official login page opened successfully in an agent's in-app browser at
  approximately 14:47 JST. It displayed the customer-number field `txbCustNo`
  and the disabled Next button before any identifying input.
- An unauthenticated WSL HTTP client received HTTP 200 with the explicit
  unsupported-browser text and `SERVICE Unavailable:50020`. A separate web
  retrieval returned maintenance code `50010`. These are observations of
  different request environments, not evidence of a general bank outage.
- The public bootstrap still supplies a bank-selected `webX.ib.mizuhobank.co.jp`
  base and the public form/JavaScript framework described below. The public
  scripts inspected in this follow-up did not establish WebAuthn support. The
  current
  [official login FAQ](https://www.faq.mizuhobank.co.jp/faq/show/10035?site_domain=default)
  describes customer number, password and a conditional first PIN.
- `experiments/mizuho-direct` contains a bounded, unauthenticated entry probe.
  Its output is diagnostic metadata only. It cannot authenticate, collect
  balances or transactions, or establish that a Worker runtime is supported.
  The observed ordinary-deposit parsers are promoted to `packages/parsers`;
  their fixtures are synthetic.
- Its one live Bun invocation returned HTTP 200, 5,817 response bytes and
  `unsupported-environment-50020`, with no redirects or recognized login form.
  No identifying input, authenticated request or credential retry was made.
- Authenticated reads were observed with Kuebiko 1.3.0 and its dedicated Chrome
  Beta profile. Login completed through the official bank page; the collector
  reused the resulting session without implementing password submission.
- Unchecked notices were passed without changing notification preferences.
  Account enumeration returned an ordinary-deposit account, and its account card
  opened the `入出金明細` ("deposit/withdrawal statements") page. Kuebiko saved
  the corresponding HTML and requests. These observed reads use authenticated
  HTML form POSTs; no JSON API is needed for these two surfaces.
- Account-list navigation uses `/servlet/MENSRV0100002B.do`, returning form
  `BALINQ_03010B`. The ordinary-deposit card uses
  `/servlet/BALINQ0301002B.do` with the account `_SUBINDEX`, returning history
  form `ACCHST_04110B`. Shared navigation fields are `_FRAMEID`, `_TARGETID`,
  `_LUID`, `_TOKEN`, `_FORMID`, `_SUBINDEX` and `POSTKEY`. Tokens and session
  cookies must come from the current session, not checked-in examples.
- Account fields have indexed IDs `txtAccType_`, `txtBrnch_`, `txtAccNo_`,
  `txtCrntBalBrrwBal_` and `txtCrntBalBrrwBalCrenCode_`. History rows use
  `.box-row-tx-ditails`, `txtDate_`, `txtTransCntnt_`, a signed amount and
  `txtEachBal_`. The balance element is repeated for desktop/mobile rendering
  and must be deduplicated within each row. `txtDispDetails` and
  `txtAllDispDetails` expose displayed/total counts.
- Both offline parsers passed against the private captured pages. Discovery
  contains a branch-code/account-number pair; history shows only the account
  number and branch name. Signed history amounts include a space after the
  sign. Synthetic regression fixtures cover those observed differences.
- Raw captures stay local and private; credentials, cookies, account
  identifiers, personal amounts and captured bodies must not enter this
  repository.
- A one-off Python HTTP client in WSL reused the fresh browser session and
  history form to request the observed account-list route. It followed one
  same-origin, same-path POST/redirect/GET sequence and received HTTP 200,
  20,092 response bytes and one account card. No password was resubmitted.
  The first attempt stopped at the redirect because its origin comparison
  incorrectly distinguished explicit HTTPS `:443` from the default port. The
  observed redirect established equivalence; after a fresh browser read, the
  corrected check succeeded. Other origins, paths and ports remain rejected.
  This verifies local session portability for this account-list read only.
- After integration, the production TypeScript client was exercised once from
  WSL with a newly authenticated browser session. Both account-list and
  ordinary-history POST/redirect/GET reads succeeded (four requests: 302, 200,
  302, 200), returning two sanitized evidence artifacts without partial results.
  The client did not submit a password, write to the bank or persist live data
  to Kogane during this validation. Shared ingestion/projection is tested with
  synthetic data, including real local Workers/R2 semantics.

`services/collector-mizuho` integrates password login, the direct read client,
sanitized evidence persistence, shared parsers, and existing projections. It
runs daily at 06:25 JST: the Worker has no Cron trigger, and the Processor's
alarm job `mizuho-bank` (`25 21 * * *` UTC in `config/alarm-jobs.json`) calls
its private `ScheduledCollection` entrypoint. Its `runOperation` method runs the
same path under the same lease for an operations-API request
([current status](../current-status.md)). Public HTTP offers only `GET /health`:
`POST /trigger` and the explicit browser-session request were retired with the
collector admin routes and answer 404
([ADR 0069](../adr/0069-collector-admin-retirement.md)). Customer number and
login password are read from
[Recludat](../adr/0160-collector-logins-from-recludat.md) at the start of each
run; neither enters CI/CD, evidence or response logs. Each invocation attempts
login once and stops on additional authentication; scheduled retries are
disabled. The normal production release includes the Worker and health
postcheck. A successful health check alone does not establish authenticated bank
access; that is established by the daily scheduled runs, which have registered
in production since 2026-09-24. Pagination still requires its own
observed-transition validation.

The bank app was renamed to みずほ銀行アプリ (Mizuho Bank app) on 2026-09-03;
historical app names below describe the original research. The
[current service page](https://www.mizuhobank.co.jp/direct/about/service/balance.html)
and
[login guidance](https://www.mizuhobank.co.jp/retail/products/direct/goriyo/loginout/n00000.html)
are the current starting references.

## Empty history page (2026-11-09)

Every daily run from 2026-11-01 failed the ordinary-account history unit
([issue 1145](https://github.com/risu729/kogane/issues/1145)); the first run
after [PR 1115](https://github.com/risu729/kogane/pull/1115) (fetch run 1481,
2026-11-08 21:25 UTC) named the check `parse-unrecognized-empty-state` and kept
the sanitized page. That page is the history form `ACCHST_04110B` with only the
account header (`txtBrnch`, `txtTransType`, `txtAccNo` and a `span.amount`
holding only the currency mark, the same header a populated page has) and no
transaction block at all: no `.box-row-tx-ditails` row, no `.t1-2` amount
column, no `txtTransCntnt_`, `txtDate_` or `txtEachBal_` field, and neither
`txtDispDetails` nor `txtAllDispDetails`. The last populated capture (fetch
run 1258, 2026-10-30) held one older row, so a display window that no longer
reaches it gives this page. The provider's empty-state wording is not in
the sanitized capture (the sanitizer keeps only the listed fields), so it is
not part of the rule: a provider notice that kept the header and dropped the
block for another reason would read the same. Telling those apart needs a
structure-only outline of the raw page, which the collector does not keep.

`parseHistoryPage` returns this page as `state: "empty"`,
`displayedRange: null`, `transactions: []` (a listed page is
`state: "listed"`). Without rows, the form may carry no field the sanitizer
keeps other than `txtBrnch`, `txtTransType` and `txtAccNo`, and no kept class
other than an `amount` that reads only `円`. Any part of the transaction block
(a displayed range such as `0 - 0 件`, an amount column or a row field), any
other kept field or class, or an amount holding a figure (rows whose markers
changed) is still refused as `unrecognized-empty-state`. The collector stores
the page as `ordinary/<branch>-<account>/history/empty.html`, unit
`ordinary:<branch>:<account>:page:empty`, not `partial`; the
`mizuho-ordinary-history` parser (1.1.0) accepts that unit only for the empty
state and emits no transaction and one complete-container claim with
`observedCount: 0`, `expectedCount: null` (`complete-empty`). A listed page
under the empty unit, or the empty page under a range unit, is refused as
`artifact-page-range-mismatch`. `mizuho-account-list` moves to 1.0.2 only
because the shared module's code digest changed; its output is unchanged.

## Retained-period selection checked on 2026-11-09 UTC

For [issue 1229](https://github.com/risu729/kogane/issues/1229), the owner's
authenticated Chrome session opened the ordinary-account history through
`/servlet/BALINQ0301002B.do`. Its date selectors offered the current month and
the preceding two months. The initial selection was already `期間指定`,
2026-09-01 through 2026-11-10, with both deposits and withdrawals. These are
query bounds, not transaction dates. The page showed
`表示可能な明細がありません。`, with no transaction table or next-page control.

Using `表示条件設定`, selecting that entire available period and clicking
`この条件で表示` sent POST `/servlet/ACCHST0411009B.do`, followed by GET to the
same path. The successful controls were the existing private form fields
`_FRAMEID`, `_TARGETID`, `_LUID`, `_TOKEN`, `_FORMID`, `_SUBINDEX`, `POSTKEY`,
and `txtThisDay`, `txtLast7Days`, `txtStartOfThisMonth`, `txtStartOfLastMonth`,
`txtEndOfLastMonth`, `rdoPopDate`, `lstDateFromYear`, `lstDateFromMonth`,
`lstDateFromDay`, `lstDateToYear`, `lstDateToMonth`, `lstDateToDay`,
`rdoPopDaw`, `txbSearchWord`. The query values were `rdoPopDate=4`, from
`2026/9/1`, to `2026/11/10`, `rdoPopDaw=0`, empty search word and empty
`_SUBINDEX`. The five `txt*` query-date controls used `YYYYMMDD`. Authentication
values are omitted. The response retained those selectors and the same explicit
empty state.

The collector derives the start of the preceding second calendar month and
the end day from the bank's strict `txtThisDay` query control. It reuses an
initial page only if its echoed dates, period mode, both-directions selection
and empty keyword already match. Otherwise it posts the observed period read
with fresh session/form state and checks the response again. Missing/invalid
query-day values, clipping, a remaining keyword/direction filter, or a changed
query day refuse that account with `invalid-history-period`. There is no new
collection-request window, cursor, login retry or guessed pagination action.

A history longer than one page is read through this same control
([below](#a-shorter-period-is-answered-as-asked-2026-12-24)).

## A shorter period is answered as asked (2026-12-24)

Checked in the owner's signed-in Chrome, read routes only, for
[issue 1229](https://github.com/risu729/kogane/issues/1229). The ordinary
account's window still has no rows, so a next-page control can't be seen, and
neither the page's markup nor its scripts name a paging function.

`表示条件設定` was set to the first 15 days of the preceding month and sent with
`この条件で表示` (POST `/servlet/ACCHST0411009B.do`, as above). The page came
back with those exact dates in all six `lstDate*` selectors and `rdoPopDate` 4,
and kept offering the whole three-month range in them.

So the collector never needs the next page. When the whole period's page counts
more rows than it lists, the collector asks for shorter periods and halves each
one until its page lists everything (`readByPeriod`,
`services/collector-mizuho/src/client.ts`). This comes after every account's
first page, because one failed account keeps the whole run from publishing. A
period always starts and ends on a day, so no day is cut, and rows that are
equal in every field share a day and keep their occurrence numbers. Each read is
checked: the echoed controls must be the asked ones, and every row's date must
lie in the period (`invalid-history-period`). The periods are complete only if
their rows add up to the total the first page stated. Then they replace that
page. Otherwise the page stays as `partial` with `history-pagination-unverified`
beside the periods that were read: after a failed read, after the 40 reads one
run may make over all accounts, or when a single day has more rows than a page.
The statement CSV covers the whole period in each case.

The page size and a real page with more rows than it lists are still unseen.

## Statement file downloads observed on 2026-12-10 UTC

For [issue 441](https://github.com/risu729/kogane/issues/441), the owner decided
on 2026-12-09 22:01 UTC:
「情報が増えないなら解析はいいけど、原本としては取るべき」 ("if they add no
information, no parsing is needed, but they should be kept as originals"). The
recent-statement PDF and CSV repeat the period and rows of the HTML history page
the collector already reads, so they are to be collected and kept unchanged as
private evidence, without parsing. Mizuho Direct Passbook stays out of scope: it
covers only time after enrollment, and enrolling is a settings change.

With the owner's approval, the owner's authenticated Chrome session opened the
ordinary-account history through `/servlet/BALINQ0301002B.do` and the agent
observed both download controls. The retained window had no transactions
(`表示可能な明細がありません。`); both controls were still offered.

| Control           | Handler                            | Request                           |
| ----------------- | ---------------------------------- | --------------------------------- |
| `CSVダウンロード` | `doTransaction('/ACCHST0411003B')` | POST `/servlet/ACCHST0411003B.do` |
| `PDFダウンロード` | `doTransaction('/ACCHST0411004B')` | POST `/servlet/ACCHST0411004B.do` |

- Both submit the history form `ACCHST_04110B` itself
  (`application/x-www-form-urlencoded`, target `root`) with exactly the fields
  of the retained-period read above: `_FRAMEID`, `_TARGETID`, `_LUID`, `_TOKEN`,
  `_FORMID`, `_SUBINDEX`, `POSTKEY`, `txtThisDay`, `txtLast7Days`,
  `txtStartOfThisMonth`, `txtStartOfLastMonth`, `txtEndOfLastMonth`,
  `rdoPopDate`, `lstDateFromYear`, `lstDateFromMonth`, `lstDateFromDay`,
  `lstDateToYear`, `lstDateToMonth`, `lstDateToDay`, `rdoPopDaw`,
  `txbSearchWord`. The period is the one the page shows (here `rdoPopDate=4`,
  the full window from the first day of the second preceding month to today,
  both directions, empty keyword); there are no download-specific fields.
- Each answers HTTP 200 directly at the same path, with no redirect, as
  `Content-Type: application/octet-stream` and
  `Content-Disposition: attachment` with a `.pdf` or `.csv` filename. The page
  does not navigate.
- The download does not consume the form state: the same `_TOKEN` and `POSTKEY`
  served two PDF and two CSV downloads, and the page's own `前画面へ` navigation
  to the account list (`/servlet/ACCHST0411002B.do`) still worked afterwards.
- PDF: starts `%PDF-1.4`, one page for the empty window, about 3.8 KB, ends
  `%%EOF`, and carries `/Encrypt`, `/ID` and `/CreationDate`. Two downloads of
  the same window differed in bytes (and by one byte in size).
- CSV: Shift_JIS, CRLF line ends, no quoting, 417 bytes for the empty window.
  Eleven `label,value` preamble lines (`支店名`, `支店番号`, `取引種類`,
  `口座番号`, `現在残高`, `引出可能残高`, `照会期間開始日付`,
  `照会期間終了日付`, `入払区分`, `明細件数`, `ダウンロード日時`), a blank line,
  the column header `明細通番,日付,お引出金額,お預入金額,残高,お取引内容`, then,
  for the empty window, the single line
  `ご指定された照会期間のお取引明細はありません。`, a blank line and a one-line
  note. Two downloads a few seconds apart were byte-identical, so
  `ダウンロード日時` is coarser than seconds or the same within the session;
  this was not tested further.

Only names, shapes and sizes are recorded here: no downloaded file, preamble
value, token or cookie was kept. A populated window's row format and any row
limit remain unobserved; they are not needed to keep the files unchanged.

## Conclusion

- **Recommended authoritative source: official Web Mizuho Direct**. Account
  enumeration/balances use authenticated HTML; ordinary/savings/foreign-currency
  ordinary statements combine recent three-month HTML/PDF/CSV with up to 10
  years of `みずほダイレクト通帳` (Mizuho Direct Passbook) PDF/CSV if already
  enrolled.
- みずほグローバル口座 (Mizuho Global Account), ordinary yen/foreign-currency
  time deposits, installment time deposits are not ordinary-deposit transaction
  tables. Retrieve currencies, placement details, maturities, rates, etc. as
  **deposit lots** from official balance screens; cancellation/renewal history
  for the past year, receipt results separately.
- Continued app use accumulates statements older than three months locally and
  shows per-transaction balances. Device-local storage, migration handoff,
  biometrics, root/modified-device restrictions apply. Use for **official Web
  authentication/display verification and the Mizuho Point Mall entry**, not
  primary cloud collection.
- みずほポイント (Mizuho Points) is current. The app `P` mark leads to the
  bank's `みずほマイレージクラブ専用ページ` ("Mizuho Mileage Club exclusive
  page") for balances, accrual/use history, expiry.
  Retention/pagination/machine-readable fields are not established by public
  material alone.
- Public login remains Shift_JIS HTML forms using `JSESSIONID`, POST tokens,
  cookies/JavaScript, client environment values. Akamai edge/device fingerprint
  scripts established. Public JS shows dynamic `webX` host form POST,
  screen-event action switching, Dojo XHR with `POSTKEY`; no balance/statement
  JSON APIs on unauthenticated screens. No current working third-party client
  found; 2011–2021 implementations depend on old HTML forms/OFX, design
  references only.
- Owner reports using a Bitwarden-stored passkey, but public bank
  specifications/login on 2026-08-26 describe customer number/login password and
  conditional first PIN. Whether this passkey is for Mizuho Direct or means
  ordinary Bitwarden credentials is unverified. Do not assume Mizuho Direct
  WebAuthn/passkeys before live verification.

Overall: **ordinary/savings MVP 3/5; full version including time/foreign
currency/Global Accounts/points 4/5; fully unattended login feasibility 2/5;
scheduled collection using existing official browser sessions 4/5**.

## Scope and non-goals

Only read-only direct routes from official bank Web/app for owner-held Mizuho
accounts.

- Scope: Mizuho Direct, Mizuho Direct app, Mizuho Direct Passbook, Mizuho Global
  Account screens, official bank みずほポイントモール (Mizuho Point Mall)
- Candidates: account lists/current balances, ordinary/savings/foreign-currency
  ordinary statements, yen/foreign-currency time/installment/Global Account
  placements and readable history, Mizuho Points
- Non-goals: J-Coin Pay, みずほWallet (Mizuho Wallet), Smart Debit,
  みずほJCBデビット (Mizuho JCB Debit), MyJCB, card company points, other banks,
  securities, マネーフォワード (Money Forward) and other aggregators
- Safety: no transfers/account transfers/foreign exchange/time
  placements-cancellations/points exchanges/account additions-deletions,
  みずほe-口座 (Mizuho e-account)/Direct Passbook applications, authentication
  settings changes

This research did not log in to authenticated accounts; checked only public
pages/login/code. Did not open Bitwarden vaults or store secrets, personal
identifiers, actual balances, authentication cookies.

## Research method

1. Researched current official service pages, FAQs, terms, guides, Google Play
   listings.
2. On 2026-08-26, retrieved only public entry points unauthenticated; checked
   DNS, HTTP headers, login forms, cookie attributes, delivered scripts in
   ordinary browser too. Statically examined JS form transport/client
   environment handling. No authentication requests/fictitious customer number
   inputs.
3. Searched GitHub Code Search for current/old clients, reading Ruby/Go/Perl by
   commit to distinguish browser, CSV/OFX, internal HTTP form use.
4. Kept unestablished official facts as future live checks, without
   extrapolating current specifications from third-party code.

## Official entry points and available data

| Official route         | Entry                                                                                                                                                          | Readable data                                                                                                                                                                      | Automation role                                                                                                                   |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Mizuho Direct Web      | [Official guidance](https://www.mizuhobank.co.jp/direct/index.html), [legitimate login URL guidance](https://www.mizuhobank.co.jp/crime/info110520.html)       | Registered accounts/current balances, ordinary-savings-foreign ordinary-card loan statements, time/installment/foreign time/Global balances-placement details, transaction results | Primary route, desktop CSV/PDF                                                                                                    |
| Mizuho Direct Passbook | [Official service](https://www.mizuhobank.co.jp/direct/about/service/directpassbook/index.html)                                                                | Older ordinary/savings/foreign ordinary statements saved after enrollment, up to 10 years                                                                                          | Primary structured backfill; check existing use only, do not enroll                                                               |
| Mizuho Direct app      | [Official features](https://www.mizuhobank.co.jp/direct/app/index.html), [Google Play](https://play.google.com/store/apps/details?id=jp.co.mizuhobank.banking) | Current balances/statements/per-transaction balances/local history/income-expense reports/points entry                                                                             | Manual checks/auth help; device storage/biometrics unsuitable for cloud workers                                                   |
| Global Account screens | [Official product](https://www.mizuhobank.co.jp/direct/about/service/global/index.html)                                                                        | Yen time/six-currency foreign time deposits, placements/reference yen equivalents/results                                                                                          | Collect dedicated screens separately from ordinary account lists                                                                  |
| Mizuho Point Mall      | [Official guidance](https://www.mizuhobank.co.jp/mmc/mizuhopointmall/index.html), [guide](https://www.mizuhobank.co.jp/mmc/mizuhopointmall/ebook/)             | Mizuho Points balance/accrual-use/expiry, みずほギフト (Mizuho Gift) balance/history                                                                                               | Bank-owned separate Web surface via app `P`; second stage                                                                         |
| Personal bank API      | [Bank API policy](https://www.mizuhobank.co.jp/company/activity/api/policy/index.html)                                                                         | REST/JSON/OAuth 2.0 balance/statement APIs established                                                                                                                             | Contracted electronic payment service providers; no public own-account developer token found, rejected under aggregator avoidance |

Legitimate public login URL:
`https://web.ib.mizuhobank.co.jp/servlet/LOGBNK0000000B.do`. Official guidance
says post-login host changes to `webX.ib.mizuhobank.co.jp` according to load.
Respect bank-returned origins/ cookie domains instead of pinning one host.

## Account enumeration and balance granularity

Official
[balance/statements](https://www.mizuhobank.co.jp/direct/about/service/balance.html)
and
[account registration FAQ](https://www.faq.mizuhobank.co.jp/faq/show/246?site_domain=default)
give:

| Account type                                                             | Enumeration/balance units                                                            | Statement treatment                                                                                                                      |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Ordinary deposits (including comprehensive-account ordinary)             | Current balance by branch/account; primary/additional registered accounts            | Statements, recent downloads, Direct Passbook                                                                                            |
| Savings deposits                                                         | Current balance by branch/account                                                    | Same statements/Direct Passbook as ordinary                                                                                              |
| Time deposits (including comprehensive-account time)                     | Account totals/placement details                                                     | Current lots plus past-year cancellations/renewals; lots, not transaction ledger                                                         |
| Installment time deposits (including comprehensive-account installments) | Contracts/accounts/placements                                                        | Balances/placements/results; cannot enumerate through ordinary CSV alone                                                                 |
| Foreign-currency ordinary                                                | Account/currency; USD/EUR/GBP/CHF/AUD/NZD on Web                                     | Statements/Direct Passbook                                                                                                               |
| Foreign-currency time                                                    | Account/currency/placements; USD/EUR/GBP/CHF Web details                             | AUD/NZD time details unsupported on Web; verify eligible currencies for current/past-year cancelled-renewed lots live                    |
| Mizuho Global Account                                                    | Yen time/six-currency foreign time within one multicurrency account, by currency/lot | Dedicated balances/results; separate from ordinary foreign-currency accounts                                                             |
| Current accounts                                                         | Registrable                                                                          | Personal Web only describes as transfer/account-transfer withdrawal accounts, excluded from balance enumeration; read support unverified |
| Card loans                                                               | Contract/account                                                                     | Balances/statements; may exclude from MVP                                                                                                |

Global Accounts automatically become registered accounts on opening, not
ordinary add-account screen targets. Users with multiple customer numbers can
add/switch them in official app. Do not assume one list is all accounts; check
the number of customer numbers used live.

Global Accounts hold yen time and six-currency foreign time deposits; screens
show reference yen equivalents using bank-published mid-rates. Store native
amounts/currencies separately; do not treat reference equivalents as book values
or execution rates.

## Statements, downloads, retention

### Ordinary, savings, foreign-currency ordinary

- Ordinary Direct statements: first day two months before inquiry through today
  (current/previous/second preceding months). Paper passbook accounts may show
  older unrecorded entries too.
- If already enrolled in Direct Passbook with e-account, retain from first day
  two months before enrollment month through end of month three months before
  inquiry, up to 10 years. No retroactive older pre-enrollment coverage.
- Recent three months/Direct Passbook downloadable as Web PDF; PC browsers also
  CSV. Opens Web screens, not standalone app CSV.
- Older Direct Passbook statements lack per-transaction balances. App/recent
  statements show them, but older periods not retrieved in app show
  `残高表示期間外` ("outside balance display period").
- App fetches first day of second preceding month through now on startup, saving
  locally. Monthly use retains four-plus months; gaps possible when unused
  three-plus months. Uninstall/device change without handoff loses local
  history.
- Official FAQs do not publish display/download row limits. High-frequency
  pagination, PDF/CSV period limits, encoding/headers/column counts require live
  fixtures.

Public HTML/official description examples suggest at least dates,
outflow/inflow, descriptions, recent post-transaction balances.
Prior-day-accounting transactions etc. may reorder same-day rows; do not use
screen order alone as stable IDs. Current CSV columns unestablished publicly; do
not import third-party actual data samples into Git.

### Time, installments, foreign currency, Global Accounts

- Read current accounts/placements through `残高照会` ("balance inquiry") for
  time/installment/foreign time.
- Cancelled/renewed time/foreign-time details generally past year, but internet
  branch/e-account/leaf-type cancellation rates/interest etc. may be about three
  months.
- Ordinary `各種取引の履歴・明細` ("transaction history/details") offers latest
  18 months/five entries for yen time, installment, foreign ordinary; latest
  five for foreign time. Receipt results, not deposit/withdrawal ledger.
- Global Accounts: opening/placement results latest 18 months/10 entries; other
  transaction types five each.
- Night/holiday foreign ordinary/time transactions may remain `受付済`
  ("accepted") until next business morning. Foreign-time openings/placements
  after 15:00 weekdays may affect balances/statements next business day or
  later.

Keep deposit ledgers with `posted_at` separate from operational statuses such as
`受付済`/`取引成立` ("transaction concluded"). Public ordinary statements have
no pending authorization column; treat as posted ledgers. Pending is relevant
for results of user-initiated Direct time/foreign/Global transactions; read-only
Kogane observes existing transactions only.

### Official artifact comparison

| Artifact                         | Period/scope                                          | Granularity                                                 | Recommended use                                            |
| -------------------------------- | ----------------------------------------------------- | ----------------------------------------------------------- | ---------------------------------------------------------- |
| Recent statement HTML            | About three months, ordinary/savings/foreign ordinary | Dates/descriptions/inflows-outflows/post-balances           | Incremental collection/latest balances                     |
| Recent statement PDF             | About three months                                    | Encrypted PDF, new bytes per download (observed 2026-12-10) | Kept unchanged as evidence, not parsed (owner, 2026-12-09) |
| Recent statement CSV (PC)        | About three months                                    | Shift_JIS, preamble + six columns (observed 2026-12-10)     | Kept unchanged as evidence, not parsed (owner, 2026-12-09) |
| Direct Passbook PDF/CSV          | Older post-enrollment, up to 10 years                 | No per-transaction balances                                 | Backfill/long-term audit                                   |
| Time/foreign/Global balance HTML | Current placements                                    | Currency/principal/maturity lots; exact fields unverified   | Current positions                                          |
| Time/foreign/Global result HTML  | 3–18 months or 5/10 entries                           | Operational history including acceptance                    | Supplement lot lifecycle                                   |
| App local history                | Adds about three months each startup                  | Post-balances/income-expense categories etc.                | Gap detection/manual fallback; no raw DB extraction MVP    |

## Mizuho Points

Mizuho Point Mall is a bank-operated points service accessed through the bank
app. The
[official service page](https://www.mizuhobank.co.jp/mmc/mizuhopointmall/index.html),
checked on 2026-11-09 UTC, announces phased access without Mileage Club
membership from 2026-10-29. A Direct internet-banking contract is the stated
prerequisite; initial Direct registration is required for access. The documented
entry is the bank app's `P` mark. This supersedes the membership prerequisite
recorded by the original August research; it does not establish a browser-only
entry.

- App home `P` mark leads to Point Mall.
- The points page shows balances/accrual/use (Gift top-up timing/counts) and
  Gift balances.
- Guide describes points accrual/use/expiry breakdowns and Gift
  accrual/use/expiry history.
- Points expire at 23:59 month-end 24 months after award month: 25 months
  including award month under terms, carried over when topped up to Gift.
- No public description of access solely from browser Direct home. Separate
  module from bank balance/statements as app-started bank-owned Web surface.
- Retention, row fields, pagination, CSV/PDF exports, scheduled expiry bucket
  granularity unverified. Only balance is an MVP candidate until live DOM/JSON
  observation.

Public evidence establishes only app home `P` → bank points page. Native
API/WebView/external browser and bank app session handoff by cookies/one-time
codes unverified. In legitimate split static analysis enumerate points deep
links/hosts/WebView routes; owner-operated read-only observations retain only
before/after origins, methods/path templates/statuses. No
queries/cookies/authorization/SSO codes/actual points; call no exchange/top-up
endpoints.

Do not navigate to J-Coin, MyJCB, or card company points in this scope.

### Authenticated browser access checked on 2026-11-09 UTC

For [issue 1252](https://github.com/risu729/kogane/issues/1252), ordinary
read-only navigation in the owner's authenticated Direct Chrome session found no
points or Point Mall entry in the home/navigation. The `確認する` / `特典内容`
path opened `/servlet/MENSRV0100009B.do`; selecting the registered ordinary
account opened `/servlet/INQMBR2700001B.do`. Its HTML headings were
`特典内容照会結果確認`, `口座情報`, `会員制サービス` and
`現在ご利用いただける主な特典`. This membership benefits page had no points
balance or Point Mall link. Account identifiers, session parameters and provider
values are not retained here.

The official app-entry guidance above and the inspected browser navigation
provide no usable browser route for the existing collector. This is a scoped
access blocker, not proof that an unseen app handoff could never work. No app
protocol, request values or response schema were inferred. The issue's stop
branch applies: `reward_balance`, `reward_activity` and `reward_expiry` remain
`not_collected`, linked to issue 1252. The catalogue version stays unchanged
because its types and statuses do not change. No collector or parser is added.

Resume only after an owner-authorized read-only observation establishes an
accessible route and its balance, expiry, activity and completeness contracts.
No enrollment, points exchange, authentication change or app session operation
was performed.

## Authentication and sessions

### Web

Official ordinary browser login:

1. Eight- or ten-digit customer number.
2. 6–32 half-width alphanumeric login password.
3. Four-digit first PIN if bank requires extra checks, such as unusual
   environments.

Second PINs, dedicated OTPs, five-digit SMS, email OTPs are mainly initial
registration, app-version usage-card setup, transactions such as transfers. FAQs
do not say they are always required for ordinary balance/statement login. Kogane
does not enter writes; give collectors no second PINs/OTPs.

Unauthenticated observations on 2026-08-26:

- Shift_JIS HTML forms POST customer numbers to another `webX` host.
- `JSESSIONID`: domain `.ib.mizuhobank.co.jp`, `Secure`, `HttpOnly`.
- Forms contain POST tokens/form IDs/client environment fields; cookies required
  for screen handoff.
- Bank specifies automatic timeouts but does not publish idle/absolute minutes,
  concurrent sessions, cookie reuse, all-session invalidation on logout.

### Public Web JS and login transport

Opening
[legitimate login](https://web.ib.mizuhobank.co.jp/servlet/LOGBNK0000000B.do) in
ordinary browser issues `JSESSIONID` on initial GET; HTML `base`/form actions
point to load-balanced `webX.ib.mizuhobank.co.jp`. Form `LOGBNK_00000B`, method
POST, next `/servlet/LOGBNK0000001B.do`. Public field names excluding input
values:

- Session/page handoff candidates: `_FRAMEID`, `_TARGETID`, `_LUID`, `_TOKEN`,
  `_FORMID`, `_SUBINDEX`
- Request/client candidates: `POSTKEY`, `CLIENT_ENV`
- First owner input: `txbCustNo` (customer number)

Statically examined common `EmfJScript.js`, `MizuhoJScript.js`, `common.js`,
inline scripts. `doTransaction` builds `/servlet/<ID>.do` from event IDs,
updates frame/target/subindex, POSTs same form. `getClientEnv` sets browser
language etc. in `CLIENT_ENV`. `EmfJScript.js` also has Dojo `xhrPost` with
`POSTKEY`, but established public uses are invalid input/script checks etc., not
balance/statement JSON transport. Login `rsa.js` is a stub with
`post_deviceprint()` returning true; its filename alone does not imply RSA
encryption.

Separate-origin `directinfo.ib.mizuhobank.co.jp/fp/tags.js` loads with temporary
per-page session/page parameters. Together with official explanations, candidate
device/browser risk signals; vendor, collected fields, scores, shared app device
binding unverified. Session identifiers themselves not recorded.

Current classification:
**unauthenticated login uses cookie-based Shift_JIS form POST**, some helpers
Dojo XHR. Post-password pages, whether authenticated reads use only forms or
also JSON/XHR, sessions beyond JSESSIONID, and fingerprint binding need
owner-operated read-only runtime metadata observation.

During live checks, enter owner-reported Bitwarden credentials through
extension/user operation; emit no values to Kogane, logs, captures, Git, PRs,
container environment variables. No passkey/WebAuthn options found on public
login; first bounded check only whether Bitwarden fills passwords or presents
WebAuthn prompts.

### App

- Initial registration uses primary account branch/account number/first PIN,
  personal information, SMS, login settings, six-digit app password or
  biometrics.
- Startup uses app password/biometrics; Android FAQ specifies fingerprints, not
  face.
- `ご利用カード（アプリ版）` (usage card, app version) shows transaction-varying
  second PINs after biometrics/app password; extra SMS may occur, not requested
  for read collection.
- Separate `キャッシュカード認証（残高照会のみ）` ("cash card authentication
  (balance inquiry only)") mode covers ordinary/savings, excludes time balances,
  requires re-registration after non-use. Unsuitable for complete enumeration.

## CDN, WAF, anti-automation

### Established facts

- `www.mizuhobank.co.jp`, `web.ib.mizuhobank.co.jp`, `web1.ib.mizuhobank.co.jp`
  resolve to Akamai; login CNAME `edgekey.net`, response `Akamai-GRN`.
- Generic command-line requests received `Server: AkamaiGHost` 403 on official
  `www`, but 200 on legitimate login; edge policies differ per host/path.
- Login loads `directinfo.ib.mizuhobank.co.jp/fp/tags.js` with session/page IDs,
  sends `CLIENT_ENV`. Official guidance describes login environment
  analysis/first-PIN step-up in unusual environments.
- Login/application responses no-cache, requiring HTML forms/cookies/JavaScript.

### Hypotheses/unverified

- Akamai Bot Manager/equivalent bot scores likely affect authenticated screens,
  but products/rules/headless detection/datacenter IP checks unverified.
- `fp/tags.js` likely device/browser fingerprinting; fields/vendor/scoring
  unverified.
- Correct tokens/cookies/fields in HTTP clients may suffice or actual browser JS
  may be required; unverified. Old HTTP-only scrapers do not establish current
  success.

Start with ordinary Chrome/bank-issued sessions and narrow read
endpoints/artifacts incrementally rather than immediately recreating login with
bare Workers `fetch`.

## Android app, legitimate split acquisition, static/dynamic analysis

[Official app page](https://www.mizuhobank.co.jp/direct/app/index.html)'s
[Android distribution link](https://www.mizuhobank.co.jp/special/directapp/dl_android.html)
redirects to Play
[`jp.co.mizuhobank.banking`](https://play.google.com/store/apps/details?id=jp.co.mizuhobank.banking&hl=ja&gl=JP).
Public Play on 2026-08-26: developer `MIZUHO BANK, LTD.`, version `5.30.0`,
updated 2026-07-22, 1 million+ downloads. Provenance: bank link, Play developer,
package. No direct official APK was found; do not use third-party APK mirrors
because their provenance cannot be guaranteed.

Play listing/official FAQs establish:

- App balances/statements/income-expense reports/transactions;
  JavaScript/cookies required.
- Illegally modified devices may not start normally.
- Android app prohibits statement screenshots.
- Official support as of 2026-01-31: Android 15/16; unsupported devices/tablets
  not guaranteed.

Reverse engineering/deobfuscation/static analysis/owner runtime tracing are
**current parallel research**. Research environment lacked ADB, Android SDK
tools, jadx/apktool, connected owner Android; no legitimate Play-authenticated
artifacts obtained. Reproducible procedure:

1. On compatible owner non-root Android, install via official Play route.
   Existing registered apps: no reinstall/data clearing to avoid changing server
   device registration.
2. With owner consent, use USB debugging and
   `adb shell dumpsys package jp.co.mizuhobank.banking` to record
   versionName/versionCode, installer, splits; `adb shell pm path ...` for
   base/split paths.
3. Only if shell-readable, `adb pull` base/all configuration-feature splits
   privately; record SHA-256/`apksigner verify --print-certs` signers, no Git
   binaries.
4. Stop on pull denial/app termination/device re-registration. No root,
   third-party mirrors, re-signing, bypass.

After acquisition, statically distinguish facts/candidates:

- Manifest: permissions/exported components/App Links/custom schemes/min-target
  SDK/backup-debuggable-profileable/ native libraries/Network Security
  Config/cleartext policy.
- Transport/schema: hosts/paths/WebView/OkHttp-Retrofit/JSON-protobuf/API-model
  classes/downloads.
- Local long history: Room/SQLite/SQLCipher, SharedPreferences/DataStore, DB
  files/schemas/migrations/indexes, customer/account namespaces, last-sync
  cursors, transaction balances/categories, encryption/key candidates. Schemas
  only, no owner records/actual DB extraction-retention.
- Points: `P` deep links/hosts/WebView-external-browser/SSO-session handoff
  candidates.
- Auth/device: Android Keystore/BiometricPrompt/app passwords/device
  registration identifiers/session issuance-renewal/ FIDO-WebAuthn candidates.
  Separate from owner Web Bitwarden/passkey claims.
- Integrity: Play Integrity/SafetyNet/root-debug-emulator detection/certificate
  pinning candidates. Strings/library presence alone does not establish active
  use; compare normal observations.

Owner-operated read-only traces open balances/accounts/recent statements/older
local statements/time-foreign-Global/ `P` once each. Record only
methods/origins/path templates/status/content types/call order/schema field
**names**/ local DB-file **names**; discard bodies/cookies-tokens/device
identifiers/account numbers/values at capture. First try Network Inspector if
profileable, normal proxy/PCAP metadata, filtered logcat. Frida/Objection hooks
may observe network/WebView/DB-open metadata only while official app works
normally unmodified on owner devices. Stop at root/debug/integrity/pinning
termination; no root hiding/attestation spoofing/pinning disablement/
certificate replacement/repack/re-sign or other bypass.

### App/Web read coverage differences

| Read surface                         | Web                                                    | App                                                         | Automation conclusion                                              |
| ------------------------------------ | ------------------------------------------------------ | ----------------------------------------------------------- | ------------------------------------------------------------------ |
| Ordinary/savings/foreign ordinary    | Balances/recent ~3-month HTML/PDF/CSV                  | Balances/statements/post-balances/local history             | Web artifacts authoritative; local app gap detection candidate     |
| Long-term statements                 | Enrolled Direct Passbook PDF/CSV up to 10 years        | Accumulates >3 months with use; non-use gaps/migration loss | Local DB valuable, not complete backfill                           |
| Time/installment/foreign time/Global | Dedicated balances/lots/results officially established | Native or Web navigation unverified                         | Resolve routes statically/dynamically                              |
| Exports                              | PC Web PDF/CSV                                         | Standalone app CSV unestablished                            | Web advantage for ingestion                                        |
| Mizuho Points                        | Desktop home entry unverified                          | `P` to official points page                                 | Important app read route; separate bank statement sessions/sources |

App long-history schemas/points routes merit research; official
exports/reproducible long-term backfill favor Web. Keep Web primary, using app
research now for coverage/transport discovery.

## Third-party clients

No bank-only client established as supporting current official screens found.

| Implementation                                                                                  | Last functional update                                                | Method                                                                                                     | Current treatment                                                                    |
| ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| [`kimoto/mizuho_bank`](https://github.com/kimoto/mizuho_bank)                                   | 2012, MIT                                                             | Ruby Mechanize old forms/customer number/password/secret phrase; parses balance/history HTML               | Old endpoints/UI; design only                                                        |
| [`binzume/gobanking/mizuho`](https://github.com/binzume/gobanking/blob/master/mizuho/mizuho.go) | Login/history effectively 2018–2021, repo dependency update 2024, MIT | Go `net/http`, cookies, Shift_JIS, POSTKEY/form IDs; HTML balances/dates/descriptions/deposits-withdrawals | Similar form architecture reference, no current working evidence; never reuse writes |
| [`Finance::Bank::JP::Mizuho`](https://github.com/gitpan/Finance-Bank-JP-Mizuho)                 | 2011                                                                  | Perl LWP/cookies, old account lists/bank OFX download                                                      | Current official guidance only PDF/CSV; regard OFX retired, do not expect live       |

All directly send HTML forms/cookies instead of browser automation. This shows
theoretical HTTP collection, but includes old phrases/page IDs/OFX. Newly
observe current forms, reimplement from read allowlists.

## Runtime suitability

| Platform                                     | Suitability                                    | Reason                                                                                                                                             |
| -------------------------------------------- | ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Kuebiko/ordinary Chrome + persistent profile | **Best**                                       | Official browser handles Bitwarden/user input/step-up/first PIN/downloads/Akamai-fingerprints; easier post-auth read automation                    |
| Cloudflare Workers                           | Login collector **low**, orchestrator **high** | Cookie HTTP/schedules possible, no ordinary Chrome/extensions/desktop downloads/biometrics; Akamai/datacenter compatibility unverified             |
| Cloudflare Containers / Browser Rendering    | **Medium**                                     | Playwright/persistent storage possible, headless-datacenter fingerprints/session persistence/encrypted downloads challenging; not first MVP choice |
| OCI VM/Containers                            | **Medium-high**                                | Easier ordinary Chrome/Playwright/fixed disks/secret brokers; domestic-Japan bank use assumption requires region/egress/use conditions checks      |
| OCI Kubernetes                               | **Medium**                                     | Scheduling/isolation easy, need stable browser profiles/no concurrent login; excessive for one-account MVP                                         |

Bank
[supported environment](https://www.mizuhobank.co.jp/direct/goriyo/notice/index.html)
explicitly assumes use in Japan. Overseas/unfixed-region/changing-IP unattended
login is not recommended for extra authentication/ suspension risks as well as
success rates. Prefer Cloudflare/OCI for local/controlled Chrome scheduling,
encrypted storage, notifications, normalized APIs, not session issuance.

## Recommended architecture

1. Open legitimate login in user-controlled ordinary Chrome profile. Bitwarden
   stays user/extension-operated, no credentials to automation.
2. Reuse valid sessions, ask human reauthentication only on expiry. Encrypt
   cookies in OS-backed vaults, exclude from logs/D1-KV/Git.
3. Initial read allowlists only home/accounts, ordinary/savings/foreign ordinary
   balances/statements, CSV/PDF downloads.
4. CSV primary, HTML balances/discovery, PDF audit. Without stable IDs,
   provisional deduplication key from source/account
   pseudonym/date/amount/description/same-day ordinal, retaining raw artifact
   hashes.
5. Separate position collectors for time/installment/foreign time/Global lots;
   call no write controls/forms/actions.
6. Mizuho Points separate sessions/surfaces; observe legitimate `P` transition
   before balance/history collectors.
7. Cloudflare/OCI only schedules/locks/encrypted artifact
   receipt/normalization/monitoring; prohibit concurrent use of one profile.

## Next bounded verification

All owner-held accounts/read-only; redact values, retain only field
names/shapes.

1. Check existing Chrome tabs/profiles, determine unauthenticated/authenticated
   status from legitimate URLs.
2. Resolve terminology: check only whether Bitwarden offers password
   filling/passkey prompts on Mizuho; no secret values.
3. After user login, measure idle/absolute lifetimes, restart cookie reuse,
   different-IP risk step-up, first-PIN conditions once each. No repeated login
   on failure.
4. Record home account types/currencies/masked identifiers/balances/available
   amounts/multiple-customer-number presence as sanitized schemas.
5. For ordinary/savings/foreign ordinary, download one HTML/PDF/CSV each over
   the same short period; compare encoding/headers/columns/order/count
   limits/pagination/post-balances/pending fields.
6. **If already using** Direct Passbook, compare one month PDF/CSV. Otherwise
   enrollment is a settings change; leave unverified without applying.
7. Open only held time/installment/foreign ordinary-time/Global types; record
   current lot fields/history-result field names/retention. No
   placement/cancellation buttons.
8. Follow app `P` to official points page; record origins/session
   boundaries/balances/accrual-use-expiry row fields/pagination. No
   top-ups/exchanges.
9. Compare only established public login field names/`LOGBNK...do` transitions
   in DevTools. Passively observe authenticated read methods/origins/path
   templates/status/content types/field names, classifying forms/JSON-XHR. Save
   no bodies/tokens/cookies/fingerprint values.
10. Obtain legitimate base/splits/signers/hashes from owner compatible non-root
    devices as above; statically analyze manifests/hosts/transports-models/local
    history/points/session-device-integrity-pinning candidates if obtained.
11. Owner operates existing registered app; observe read-screen network/local
    metadata once. No writes/app re-registration/request replay/secrets-PII
    retention; no bypass on pinning/integrity/anti-debug stops.
12. Compare Web/app same short period: counts/post-balances/categories/older
    local entries/gaps. Export no local records themselves, retain field
    names/aggregate differences only.
13. For seven days, once daily on same browser profile, retrieve only
    accounts/short statements, assessing Akamai blocks/session
    expiry/duplicates/gaps/rate limits to decide MVP method.

Success: after manual login, reproduce stable pseudonymous IDs/current
balances/incremental statements/official artifact hashes for all targets without
entering writes. Stop for authentication setting changes, constant read
OTP/second-PIN requirements, root/pinning bypass, repeated locks, signs of bank
suspension, or need for non-owner information.

## Established facts, hypotheses, unverified items

### Established

- Web balance types: ordinary/savings/time/installment/foreign
  ordinary-time/Global/card loans; statements: ordinary/savings/foreign
  ordinary/card loans.
- Recent statements from first day of second preceding month; enrolled Direct
  Passbook up to 10 years. PDF/PC CSV available.
- Time/foreign-time cancellation-renewal history generally one year; Global
  results 18 months/10 or five entries.
- App stores locally, displaying >3 months with continued use, with gaps/device
  migration loss.
- Mizuho Points current, bank page offers balances/accrual-use/expiry.
- Browser login customer number/password, risk-based first PIN; Akamai
  edge/cookies/JS/ client environment/fingerprint scripts.
- Official Android route redirects to Play `jp.co.mizuhobank.banking`,
  research-time version `5.30.0`.
- Unauthenticated Web issues `JSESSIONID` first, uses Shift_JIS POST to `webX`,
  page/session fields, `POSTKEY`, `CLIENT_ENV`, fingerprint tags; no
  balance/statement JSON API on public login.
- 2026-12-12: six GETs of the public entry page drew `<base>` hosts `web1`,
  `web1`, `web4`, `web3`, `web3` and `web2` (written with `:443`). Each
  response sets `JSESSIONID` twice (domain `.ib.mizuhobank.co.jp`, path
  `/servlet`), whose suffix after `:` is one fixed id per host, so the session
  is bound to the host the `<base>` named. GETs of the entry page on `web1` to
  `web4` directly all answered 200 from a non-Cloudflare address.
- 2026-12-11 21:25 UTC: the Worker's customer-number POST to `web1` got 403
  with 3,613 bytes of HTML; on 2026-12-10 the same step on `web4` got 302.
  Daily runs failed with `login-http-error` on 2026-12-05, 06, 07 and 11; only
  the 12-11 run had request logs, so whether every failure was `web1` is not
  known.
- 2026-12-14 21:25 UTC: the customer-number POST on `web1` got 302, then the
  password POST got the same kind of 403 page. 2026-12-17 21:25 UTC: the
  customer-number POST on `web4` got 403; the restart from the entry page drew
  `web3` and the login succeeded. So the 403 is not one host's refusal: any
  host can answer a login POST with it, about one run in three from 12-11 to
  12-17. The page is the bank's own generic processing-error page (title and
  heading, no Akamai reference), served as UTF-8 without a charset in its
  content type, unlike the Shift_JIS login pages.
- 2026-12-18 21:25 UTC: the customer-number POST on `web1` got that 403, and the
  next two GETs of the public entry page (within half a second) both named
  `web1` again, so the restart sent nothing. A GET of the entry page on a `webN`
  host itself (2026-12-18 ~23:52 UTC, `web1` to `web4`, twice each) answers 200
  with a `<base>` naming that same host and a `JSESSIONID` with that host's
  fixed suffix.
- 2026-12-19 23:15 UTC (the first run opening a host's own entry page): the
  customer-number POST on `web1` got 403; the restart on `web2` got 302 and
  then 403 on the redirect GET; the next restart on `web3` signed in. Two
  hosts refused within two seconds.

### Hypotheses

- Once actual browser sessions obtained, balances/CSV/PDF likely automatable
  stably.
- App likely mixes native storage/Web screens; time/foreign/points likely
  WebView/external browser.
- Datacenter/headless traffic likely gets extra checks/blocks from Akamai/bank
  risk analysis.

### Unverified

- Whether owner-reported passkey is for Direct, current WebAuthn support.
- Idle/absolute lifetimes, portability, concurrent login, logout invalidation.
- Post-password/authenticated endpoints HTML-only or JSON/XHR too; current read
  forms/page IDs.
- Current CSV/PDF columns/encoding/per-operation
  periods-counts/pagination/stable transaction IDs.
- Stable identifiers/available balances/exact foreign-time lot fields for all
  types.
- Ordinary deposit pending statements; public specifications establish posted
  ledger only.
- Points history retention/row fields/exports/expiry buckets/session boundaries.
- Legitimate Android split
  versionCodes/signers/manifests/hosts/native-WebView/API-model schemas.
- Local DB schemas/migrations/encryption-keys, points origins/session handoff,
  device binding/session issuance.
- Bot Manager products, certificate pinning, Play Integrity/root/debug
  implementations.

## Main evidence URLs

- [Mizuho Direct](https://www.mizuhobank.co.jp/direct/index.html)
- [Balance/statements](https://www.mizuhobank.co.jp/direct/about/service/balance.html)
- [Statement inquiry periods](https://www.faq.mizuhobank.co.jp/faq/show/276?site_domain=default)
- [Mizuho e-account/Direct Passbook](https://www.mizuhobank.co.jp/direct/about/service/directpassbook/index.html)
- [Direct Passbook PDF/CSV downloads](https://www.faq.mizuhobank.co.jp/faq/show/10039?site_domain=default)
- [App local statement storage](https://www.faq.mizuhobank.co.jp/faq/show/7271?site_domain=default)
- [History after device changes](https://www.faq.mizuhobank.co.jp/faq/show/12914?site_domain=default)
- [Cancelled time deposit details](https://www.faq.mizuhobank.co.jp/faq/show/11523?site_domain=default)
- [Transaction result periods/counts](https://www.faq.mizuhobank.co.jp/faq/show/10064?site_domain=default)
- [Foreign-currency deposits](https://www.mizuhobank.co.jp/direct/about/service/gaika.html)
- [Web currencies for foreign ordinary/time](https://www.faq.mizuhobank.co.jp/faq/show/5888?site_domain=default)
- [Mizuho Global Accounts](https://www.mizuhobank.co.jp/direct/about/service/global/index.html)
- [Registrable accounts](https://www.faq.mizuhobank.co.jp/faq/show/246?site_domain=default)
- [Browser login authentication](https://www.faq.mizuhobank.co.jp/faq/show/10035?site_domain=default)
- [PIN types](https://www.faq.mizuhobank.co.jp/faq/show/10085?site_domain=default)
- [Supported environment, cookies, JavaScript](https://www.mizuhobank.co.jp/direct/goriyo/notice/index.html)
- [Legitimate login URL](https://www.mizuhobank.co.jp/crime/info110520.html)
- [Mizuho Direct app](https://www.mizuhobank.co.jp/direct/app/index.html)
- [Official Google Play listing](https://play.google.com/store/apps/details?id=jp.co.mizuhobank.banking)
- [Mizuho Point Mall](https://www.mizuhobank.co.jp/mmc/mizuhopointmall/index.html)
- [Mizuho Points terms](https://www.mizuhobank.co.jp/mmc/regulation/index.html)
- [Point Mall guide](https://www.mizuhobank.co.jp/mmc/mizuhopointmall/ebook/)
- [Personal bank API scope](https://www.mizuhobank.co.jp/company/activity/api/policy/index.html)
- [Contracted electronic payment service providers](https://www.mizuhobank.co.jp/company/activity/api/index.html)

## An account of another kind (2026-12-24)

The account list is the page every product's balance entry leads to
([above](#registered-deposit-products-checked-on-2026-11-09-utc)), so a time,
foreign-currency or Global Account deposit would show there as a further card.
Until now such a card failed the whole run with `unsupported-account-kind`. The
collector and `mizuho-account-list` 1.1.0 now read the ordinary accounts and
count what else states a kind (`txtAccType_NNN` other than an ordinary card's
`普通預金`). The count is the usage check `other-accounts`
([ADR 0152](../adr/0152-usage-checks.md)). Such an entry has not been observed.
A card that states no kind, an ordinary deposit in a currency other than yen and
a list without an ordinary account are still refused, which fails the run.
