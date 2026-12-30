# Observation layer

Phase 3 of `docs/roadmap.md` turns raw evidence into typed observations.
This document is the implementable version of that phase: what a parser
owes the system, how versioning and supersession work, which tables the
observations land in, and how a re-parse is run and verified.

The reference implementation is `experiments/observation-pipeline-local` (the
local store, its read API and the CLI entry points) together with
`packages/parsers`, `packages/identity` and `apps/web`. It contains ingestion of
already-collected evidence (layer A), parsers (A -> B), the schema for both
layers, and a read-only browse layer. It deliberately contains no collector:
collection is phases 0 and 2, and already runs in `services/collector-vpass` and
`services/collector-sbi-securities`. Every statement below about the PoC
describes code on disk. Where the PoC is deliberately minimal, or where its
behaviour diverges from what the schema comments claim, this document says so
rather than describing an intention as a fact.

## PRESTIA bank: a balance page without a term deposit (balances 1.0.3)

2026-12-30
([source note](sources/prestia.md#balance-page-without-a-foreign-currency-term-deposit-2026-12-30)).
The balance page has no term deposit table while no foreign-currency term
deposit exists. `prestia-bank-balances` 1.0.2 required that table and the
collector checks a page with the same code, so the whole run failed with
`balance-parse-error` and stored nothing. 1.0.3 reads the table when it is
there. The two savings tables stay required, and the page's responsive copies,
when present, must still match the tables one for one.

A page without the table is a complete snapshot, so a term deposit of an
earlier capture stops being current. Pages 1.0.2 accepted give the same rows.
No migration.

| Parser                | Previous | Release |
| --------------------- | -------- | ------- |
| prestia-bank-balances | 1.0.2    | 1.0.3   |

## SBI VC Trade: month-end values from the monthly reports (month-end valuations 1.0.0)

2026-12-24
([what the report holds](sources/sbi-vc-trade.md#2026-12-24-month-end-values-in-the-monthly-report)).
`sbi-vc-month-end-valuations@1.0.0` reads the table `口座残高（現物）` of each
stored monthly report PDF. It publishes one `valuation` per currency with a
balance, subject `portfolio:month-end:<currency>`, and one for the report's
total, subject `portfolio:month-end:ALL`. All are yen, `asOf` the last day of
the month. The balance and the rate stay in `extra`: they are not published as
balances, because an old month must not compete with the daily balance, and
their digits are kept as printed, not checked against the yen value.

Every run downloads every report again, so each month's values are stored once
per run and all stay eligible. A reader must take a month from its latest
report with a published parse only, as `portfolioMonthEndHistorySql` in
`packages/read-model/src/portfolio-valuation-history.ts` does for
`GET /api/v2/portfolio-valuations?source=sbi-vc-trade` and
`kogane_portfolio-valuations_read`.

The parser refuses the whole report when a heading or a cell is outside its
column, when the rows do not add up to the table's own total, when the headline
total is below it, or when the dates are not the ones of the report's key. A
headline above the table is published with the issue
`sbi_vc_month_end_total_beyond_spot`. It reads the same files as
`sbi-vc-document-metadata`, which still publishes when this parser refuses. The
dataset's existing unit policy (CORE 0097) admits both, so no migration is
needed, and the repair lane reads the reports already stored.

The shared PDF reader (`packages/parsers/src/pdf-text.ts`) now also reads two
kinds of font that have no `ToUnicode` map. This changes the digest of the
PRESTIA statement parser, not what it reads.

| Parser                      | Previous | Release |
| --------------------------- | -------- | ------- |
| sbi-vc-month-end-valuations |          | 1.0.0   |
| prestia-bank-statement      | 1.0.0    | 1.0.1   |

## SBI Securities: dividends and realised gains over 30 rows (0.1.4)

2026-12-24
([ADR 0106](adr/0106-sbi-reported-income-and-gains.md#amendment-2026-12-24-a-history-over-30-rows-is-read-page-by-page)).
A history of more than 30 rows is collected as several pages, in the bundle
`sbi-provider-income-history-v2` with `nextRowsTexts`. 0.1.4 reads both bundles.
A row of a later page has the locator `json:$.nextRowsTexts[n]...`. A history of
one page gives the same observations as 0.1.3, but a full page of 30 rows must
also add up to the category totals.

| Parser              | Previous | Release |
| ------------------- | -------- | ------- |
| sbi-income-payments | 0.1.3    | 0.1.4   |
| sbi-realised-gains  | 0.1.3    | 0.1.4   |

Migration 0167 moves the two snapshot-policy pins to 0.1.4. The stored captures
are re-parsed by the repair lane.

## SBI Securities: USD cash is the current day's row and enters current reads (cash balances 0.2.3)

2026-12-24
([ADR 0094](adr/0094-sbi-foreign-unit-price-precision.md#amendment-2026-12-24-the-usd-cash-balance-is-the-current-days-row)).
In the captures checked on 2026-11-10 and 2026-12-23, SBI sent an empty string
for `transferPossibleAmount` on every schedule row and for `amountPayValue` on
the first. Up to 0.2.2 each was a `row_unreadable` issue of impact
`membership`, so no capture was complete and the USD cash balance was in no
current read. In 0.2.3:

- An empty string in exactly these two fields gives no observation and one
  `row_unreadable` issue of severity `info`, impact `field` and message
  `sbi_foreign_cash_metric_blank`, without a warning, because the dataset's
  snapshot policy (`legacy-warning-compat-v1`) reads warning text. An empty
  string in another metric and any other text that is not a decimal read as
  before.
- Only the row of SBI's current business day (`daysLater` 0) gives
  observations. The later days' rows are carried in `extra.laterDays`.
- A `daysLater` that is not a count of days, a schedule with rows but not
  exactly one current day, and a current day whose `keepCash` is null or absent
  are membership issues.

| Parser                    | Previous | Release |
| ------------------------- | -------- | ------- |
| sbi-foreign-cash-balances | 0.2.2    | 0.2.3   |

Only this parser's digest changes. No migration: the policy row pins no parser
version. Stored 0.2.2 runs stay; the repair lane re-parses stored captures, and
a capture becomes current once its 0.2.3 parse is published.

## V Point Pay: notices offered by Fumi (notification-event 1.2.0)

2026-12-23
([ADR 0115](adr/0115-v-point-pay-email-sender-and-recipient-checks.md),
amendment 2026-12-23). `v-point-pay-notification-event@1.2.0` also reads events
with provenance `vpoint-pay-email-source-provenance-v3`: a notice that Fumi
offered to the collector. It requires the authenticated From domain
`prepaid.smbc-card.com`, the official sender as `messageFrom`, the message
digest as the event id and Fumi's receipt as the stated time basis. Such an
event's `asOf` is the time Fumi received the mail, not the message's `Date`.

| Parser                         | Previous | Release |
| ------------------------------ | -------- | ------- |
| v-point-pay-notification-event | 1.1.0    | 1.2.0   |

Only this parser's digest changes. Events with provenance v1 or v2, and v1
events without provenance, read exactly as under 1.1.0; the frozen 1.0.1 and
1.0.2 results still compare unchanged. No migration.

## Recruit Point balance inquiry

[ADR 0142](adr/0142-recruit-point-balances.md) covers one current member
view. The JSON projection for `recruit-point-balances` 1.0.0 keeps the
three labeled summary cells, site header and five limited balances with
their displayed dates and explicit zero markers. Only the
`balances.json` artifact of the `balances` unit in a successful run is
supported.
Both totals must reconcile. Its six observations exclude the linked
program, overlapping usable totals and the additional shopping section.
The site dates identify the earliest expiries, with quantity unknown.

The [Recruit ID collector](../services/collector-recruit/README.md) makes this
projection and Ponta's from the member pages. Its page reader returns only the
known cells, and its tests run in an offline Chromium with synthetic pages.
[Issue 461](https://github.com/risu729/kogane/issues/461) tracks the remaining
evidence.

## SBI VC Trade: spot venue and commission (executions 0.3.0)

2026-12-21, [issue 1228](https://github.com/risu729/kogane/issues/1228). The
[stored execution and report check](sources/sbi-vc-trade.md#2026-12-21-spot-execution-fields-and-leverage-coverage)
confirms how the spot filter distinguishes venues and states commission.
`sbi-vc-executions` now adds `executionKind: "spot"`, `venue` (`retail` or
`exchange`) and the provider's `commission` (`text`, `scale`, `currency`) to
`extra._kogane`. Each trade retains the same composite identity and original
fields. The parser preserves the commission's sign and scale, without deriving a
settlement, a second transaction or a total.

An unknown kind, a non-boolean venue marker, an inexact commission or a
commission outside the quote currency refuses the page. Leverage pages
remain evidence only. Only this parser's digest changes. The repair lane
re-parses stored captures without rewriting them. A refused page retains
its earlier successful parse. No migration is required.

The synthetic spot fixtures now use the observed filter codes on both
views, including an exchange trade. The SBI VC parser and refusal suites
cover both venues, exact signed commissions, unchanged identities and
invalid fields. The transaction-family test checks the normalized
commission under the existing `commission_stated` link.

## SBI VC Trade: check both direction fields (executions 0.2.4)

2026-12-21, [issue 1601](https://github.com/risu729/kogane/issues/1601).
[Stored execution pages](sources/sbi-vc-trade.md#2026-12-21-execution-direction-and-archived-parser-inputs)
pair code `"3"` with `"buy"` and `"1"` with `"sell"`. Version 0.2.3 warned
on both labels and would also have published a reversed pair using the
code alone. Version 0.2.4 accepts these exact pairs and the existing
matching Japanese labels (`買` and `売`) without a direction warning. A
missing, malformed, unknown or contradictory label refuses the whole page
in either view. The parser still preserves the original `buySellType` in
each accepted observation.

Only the `sbi-vc-executions` digest changes. The repair lane re-parses
stored pages without rewriting evidence. A refusal keeps the earlier
successful parse published. No migration is required. Tests in
`packages/parsers/test/sbi-vc-refusals.test.ts` cover both directions,
malformed labels and a disagreement after a valid historical row.

## ドコモSMTBネット銀行 yen deposit

[ADR 0161](adr/0161-sumishin-sbi-bank-deposit.md) reads the JSON of the
[balance and statement pages](sources/sumishin-sbi-bank.md#route-check-2026-12-25-utc).
`sumishin-sbi-bank-balance` emits one `account_balance` in JPY for the main
account's ordinary deposit. `sumishin-sbi-bank-activity` reads one month of its
statement from the unit `activity:JPY:YYYY-MM`, with the bank's `irideDetailNo`
as the external id and the sign taken from the deposit or withdrawal column.
Other products are not read; the balance parse names their place in an
informational issue.

## JMB valid miles and activity

[ADR 0151](adr/0151-jmb-mileage-balance.md) takes one
[mileage detail projection](sources/jal.md#jmb-balance-projection) from
`miles-balance`. It yields one `displayed_jmb_valid_miles` in
`JMB_MILE` as of the displayed day and preserves the rendered count in
`extra._kogane.displayed`. `extra._kogane.expiryDisplay` is `none-displayed`
while the page says that no mile expires and `unread` for any other display.
Keep JAL Pay, status, bookings and credit balances separate.

[ADR 0156](adr/0156-jmb-mileage-activity.md) reads one month of the
[activity table](sources/jal.md#mileage-activity-2026-12-25-utc) from
`miles-activity:YYYY-MM`. `jal-mileage-bank-miles-activity` emits each row's
total of miles and bonus miles in `JMB_MILE` on the same account, by displayed
day. The status repeats the sign, and only the text says whether miles were
earned, used, expired or corrected. `_kogane` keeps the two parts, the valid
miles after the row, the flight and the FLY ON points.

## Merpay points

[ADR 0150](adr/0150-merpay-points-balance.md) limits the
[web points inquiry](sources/mercari-family.md#merpay-points-projection)
to a single `displayed_merpay_points` in `MERPAY_POINT`. Preserve the
displayed day, normalized day, quantity and row locator in
`extra._kogane.validThroughRows`. These rows explain the balance.
They confer no extra holding, wallet credit or reward grant. The sales
table on this source has a different dataset, parser and account.

## Mercari sales history

[ADR 0149](adr/0149-mercari-sales-history.md) admits one bounded
[sales table](sources/mercari-family.md#sales-history-projection) from
a successful `sales-history` unit. A row is a `reported-sale` on
`mercari:member:sales`. Keep the displayed profit in JPY and the
purchase completion day. Store the price, fee, shipping, other costs,
tax rate, donation and selected year in `extra._kogane`. The two
placeholders remain literal. An all-period selection has a null year.
No balance, cash flow, event or settlement follows from this window.

## Moppy member summary

[ADR 0147](adr/0147-moppy-balance.md) limits `moppy-balance` to the
[two summary quantities](sources/moppy.md#two-different-quantities).
One `balance.json` from unit and dataset `balance` yields
`displayed_moppy_held` and `displayed_moppy_pending`, both in
`MOPPY_POINT`. Preserve the original grouping in `_kogane.displayed`.
Only the held observation represents reward stock. The pending figure
is classified as other and cannot increase any held balance. The
passbook time, approvals and yearless dates have no role in this snapshot.

## PontaWeb passbook

[ADR 0146](adr/0146-ponta-balance.md) limits `ponta-balance` to the
[matching Ponta blocks](sources/ponta.md#balance-and-scope). A single
`balance.json` from unit and dataset `balance` yields one
`displayed_ponta_points` in `PONTA_POINT`. The two displays corroborate
the same member amount. Keep the original strings in
`_kogane.displayedExpiry` and `_kogane.detailExpiry`, and the civil day in
`_kogane.validThrough`. No amount is attributed to an expiry lot. The
balance remains separate from Recruit, site-limited balances and au PAY.

## WESTER Points member balance and history

[ADR 0145](adr/0145-wester-points-balance.md) covers the complete
[three-section inquiry](sources/wester.md#balances-and-through-days).
`wester-points-balance` reads one `points-balance.json` from unit and
dataset `points-balance`. It emits `displayed_wester_total`,
`displayed_wester_basic` and `displayed_wester_limited` in `WESTER_POINT`.
All resolve to one member and stay outside net assets. The basic amount
includes the quantities valid through each displayed day. Keep their
original labels and civil dates in `_kogane.validThroughRows`. They carry
no separate award, transaction time or account identity. Each becomes one
[reward claim](rewards.md) with its through-day, or with an unknown expiry if
that day cannot be read.

[ADR 0163](adr/0163-wester-point-history.md) reads one month of the
[history search](sources/wester.md#16-2026-12-26-utc--history-search) from
`points-history:YYYY-MM`. `wester-points-history` emits each row's signed
quantity in `WESTER_POINT` on `wester:member:points`, by displayed day. The
status repeats the sign, and only the text says whether a decrease was a use, an
expiry or a correction. `_kogane` keeps the place, content and remark.

## EX point balance and history

[ADR 0153](adr/0153-smart-ex-points.md) defines the two
[EX point pages](sources/smart-ex.md#ex-point-pages-2026-12-24-utc).
`smart-ex-points-balance` emits `displayed_ex_point_total`,
`displayed_ex_point_basic` and `displayed_ex_point_limited` in `EX_POINT`.
The parts are inside the total, and the quantities valid through each day
stay in `_kogane.validThroughRows` of their part. `smart-ex-points-history`
reads one month of earned and expired points by reflection day, with the
ride day and reservation number kept apart in `_kogane`. Neither enters net
assets.

## Smart EX usage history

[ADR 0155](adr/0155-smart-ex-usage-history.md) reads the whole range of the
[usage history](sources/smart-ex.md#usage-history-2026-12-24-utc) from one
`usage-history.json`. `smart-ex-usage-history` emits `reported-purchase`,
`reported-cancellation` and `reported-refund-fee` on `smart-ex:member:usage` in
JPY with the displayed sign, by billing day. `_kogane` keeps the reservation
number, the ride day (null once cancelled) and the range. The card statement
holds the same money, so these rows are never spending of their own.

## Yodobashi Gold Point member balance

[ADR 0144](adr/0144-yodobashi-gold-point.md) limits this inquiry to the
[account widget](sources/yodobashi.md#one-online-balance).
`yodobashi-balance` reads one `balance.json` from unit and dataset
`balance`. It emits `displayed_yodobashi_gold_points` once in
`YODOBASHI_GOLD_POINT`, preserving the displayed through-day in
`_kogane.displayedExpiry` and the civil date in `_kogane.validThrough`.
Neither the fetch time nor the displayed day establishes a renewal.
The balance stays outside net assets and activity. It becomes one
[reward holding](rewards.md) with the displayed day as its observed expiry.

## d POINT CLUB member observations

[ADR 0143](adr/0143-d-point-observations.md) defines the point details
snapshot and monthly activity window. Two displayed quantities and one
derived remainder describe the same membership. The one-year expiry
preview stays with the total. A future loss never enters transaction
history as a posted debit. Empty months require an explicit response,
the month selector and the all filter, with completeness left unknown.

## EPOS Net inquiry projections

[ADR 0141](adr/0141-epos-inquiry-observations.md) documents five parsers,
the monthly scope, the two account balances and the limits on payment
evidence. The captured shopping lines and rolling payment history stay
distinct from scheduled bills. They do not create economic events.

## Unobserved provider shapes no longer publish as facts (Sony gross balance 1.1.0, SBI VC position summary 0.3.0, cashflows 0.2.3, executions 0.2.3)

2026-12-01. Owner decisions of 2026-11-22 in
[issue 1601](https://github.com/risu729/kogane/issues/1601): each parser below
published a value whose meaning nobody had observed. INV05 says an unknown is
a reason, not a zero ([ADR 0001](adr/0001-domain-axes.md)), and unobserved
provider semantics stay unsupported
([ADR 0004](adr/0004-payment-type-shapes-from-evidence.md)).

- **Sony Bank gross balance 1.1.0.** An asset row whose `assetAcqRsltFlg` is
  `"0"` was published with its `assetBalance` (`"0"` in the observed shape) as
  a real zero `gross_asset_balance`. Whether the flag means "not held" or
  "acquisition failed" was never observed. 1.1.0 publishes such a row with no
  `amountMinor`, `amountText` or `amountScale`, whatever its balance, and adds
  the closed reason `sony_gross_asset_acquisition_flag_unconfirmed` as
  `extra._kogane.amountUnknownReason`; the provider fields stay in `extra`
  unchanged. A row with flag `"1"`, the four loan rows and both totals
  (`assetTtl`, `loanTtl`) read as before, and the container is still the
  complete 17-row claim, because the row is present and only its amount is
  unknown. `sony-bank-history-json` 1.1.1, `sony-bank-history-csv` 1.0.9 and
  `sony-bank-wallet-history` 1.0.10 are patch releases for the shared module
  (`sony-bank.ts`); their output is unchanged.
- **SBI VC position summary 0.3.0.** 0.2.x read every group as a positive
  `totalAmount` position, so a leveraged short would have read as a holding,
  and a long and a short in one `productId` refused the artifact as a
  duplicate. The repository records only empty summaries
  ([sources](sources/sbi-vc-trade.md#2026-12-01-unobserved-shapes-are-refused-or-kept-out)),
  so 0.3.0 refuses any body with a group (`a non-empty position summary is
  unobserved`). The observed empty body is still the complete-empty book that
  replaces the previous positions.
- **SBI VC cashflows 0.2.3.** Only `PROCESSED` was observed for
  `processStatusType`. A row with any other status publishes neither its
  transaction nor its `cash_balance_after_cashflow` balance; it is warned
  (`processStatusType: not the observed PROCESSED status; row not published`,
  without the status text) and still counts for the page's identity check.
  Its amounts and `eventDatetime` are not read, so they cannot refuse the
  page; its identity, currency, type and a non-empty status are still
  checked as before.
- **SBI VC executions 0.2.3.** Direction came from `buySellType.value` alone
  (`"3"` buy, `"1"` sell). A row whose `attribute` label is the other
  direction's label (`売` with `"3"`, `買` with `"1"`) is now refused
  (`attribute label disagrees with the value code`). The repository's
  production evidence records `isExOrder` and `isCloseOrder` attributes as
  codes (`EX`, `new`), not as the Japanese labels the synthetic fixtures
  carry, and records no `buySellType` attribute at all; so an attribute
  outside `買`/`売` is not taken as a disagreement: it is warned
  (`label not recognized; direction read from value`) and the code decides,
  as in 0.2.2.

The synthetic SBI VC run fixture now carries the observed shapes: an empty
position summary and `PROCESSED` cash flows (it had a synthetic position and
`COMPLETED`). The coverage-contract cases frozen with a position are kept and
must now throw (`RELEASE_REFUSALS` in
`packages/parsers/test/coverage-contract.test.ts`); the Sony case keeps its
frozen bytes with a declared release delta. In the transaction-family registry
check, `sbi-vc-position-summary` is a rowless entry: no fixture can produce a
row, so the test requires its row-bearing case to be refused instead.

**Deploying rewrites nothing**: stored runs and rows stay (evidence is
append-only), the processor registers the seven releases and the repair lane
re-parses stored captures under them. A Sony gross capture's 1.1.0 run
supersedes its 1.0.8 run, so current reads show the flag-`"0"` rows with no
amount. A stored capture that the new release refuses (a non-empty position
summary, an execution page with a contradicting label) becomes an `error` run
while its 0.2.2 run stays published. No migration and no operator step: no
snapshot policy row or reader pins these parsers by version. Limits:
production was not read for this release, so whether a stored capture has a
non-empty position summary, a status other than `PROCESSED` or a
`buySellType` attribute other than `買`/`売` is not established. Tests:
`packages/parsers/test/sony-bank-refusals.test.ts`,
`packages/parsers/test/sbi-vc-refusals.test.ts`,
`packages/parsers/test/sbi-vc-parsers.test.ts`,
`packages/parsers/test/coverage-contract.test.ts`,
`packages/parsers/test/event-families.test.ts`,
`packages/read-model/test/dated-state.test.ts` (the position summary stays a
position container: a refused capture is holdings a date cannot include).

## SBI Securities: a foreign trade keeps its external id when its security is renamed or delisted (trade records 1.1.0)

2026-12-01, [#1603](https://github.com/risu729/kogane/issues/1603).
`sbi-foreign-trade-records` 1.0.2 built a trade's external id,
`sbi-foreign-trade:<fingerprint>:<occurrence>`, from a fingerprint of the
whole provider row, the security's `securitiesName`, `securitiesShortName`,
`ric` and the row's `listedSecuritiesStatus` included. A rename, a RIC change
or a delisting would therefore give every past trade in that security a new
id in the next capture, and the Transactions read, which keeps one row per
`(source, source account, parser, external id)` across the overlapping
execution windows, would list each such trade twice (INV06). Nothing in
production was read for this release, so whether any stored trade was
affected is not established.

1.1.0 builds the id only from the fields that identify the trade (owner
decision of 2026-11-22 on the issue): the trade and settlement dates
(`tradeDate`, `valueDate`, as calendar dates), the side
(`tradeRecordTypeCode`), the quantity, the unit price and its trade currency,
the settled amount and its settlement currency (exact decimals with grouping
removed), the account (`specificAccountCode`), and the security's
`securitiesCode` and `countryCode`. The name, short name, RIC, listing status,
`orderPriceKindCode` and `marginCloseLimitType` stay in `extra` and no longer
move the id; the description is still the name. Limit: the id still moves
when `securitiesCode` itself changes, for example if SBI re-codes a security
after a ticker change; whether SBI does that to past rows has not been
observed. The id is
`sbi-foreign-trade:v2:<fingerprint>:<occurrence>`, the occurrence counting
equal trade keys across every page of the capture as before, and
`_kogane.identityOrigin` reads `trade-fields+occurrence` instead of
`canonical-provider-row+occurrence`. No other field of an observation changes,
and no other parser's digest changed.

| Parser                    | Previous | Release |
| ------------------------- | -------- | ------- |
| sbi-foreign-trade-records | 1.0.2    | 1.1.0   |

**How existing stored ids map: a documented id change, no crosswalk.** Every
trade's id changes once, from the 1.0.x form to the `v2` form; the `v2`
segment keeps the two forms apart, so no 1.1.0 id can equal a 1.0.x id. No
stored id is rewritten and no crosswalk table is kept: observations and their
external ids are evidence and append-only
([design: mutation policy](design.md#mutation-policy)); the only rewrite of
evidence ever allowed was the one-time identity-value rewrite of account
identities, which also keeps every external id as stored
([ADR 0030](adr/0030-identity-crosswalk.md#consequences-1)), and its crosswalk
table was retired with it. The 1.0.2 observations stay readable as superseded
history. The mapping between the two forms is reproducible from the evidence
alone: both versions read the same stored raw object, and the same row's
1.0.2 and 1.1.0 observations share the artifact and the raw locator
(`json:$.pages[P].listTradeRecords.tradeRecords[R]`). What keys on these ids:

| Consumer                                       | Keys on                                               | Effect of 1.1.0                                                                                                                                                                               |
| ---------------------------------------------- | ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Transactions page (`listTransactions`)         | `(source, source account, parser, external id)`       | After the drain, one row per trade as before, under its `v2` id; a later rename, RIC change or delisting no longer adds a row. During the drain, see below.                                   |
| Economic events, reconciliation, card purchase | Not read: the parser's families are `unsupported`     | None. `securities-execution` stays unsupported (`identity_fingerprint_only`, `direction_code_unmapped`), and no reconciliation slice reads SBI Securities.                                    |
| Identity sweep                                 | Source account (`sbi-securities:foreign`), not the id | None.                                                                                                                                                                                         |

**Deploying rewrites nothing**, and needs no migration and no adoption decision:
the dataset's only snapshot policy row (migration 0100) has
`snapshot_selection = 0` and no `required_parser_version`. Maintenance registers
1.1.0, the incremental lane parses new captures under it, and the repair lane
re-parses every stored `foreign-trade-records` artifact
([observation lanes](observation-lanes.md#repair-budget-and-drain-rate)); each
successful 1.1.0 run supersedes the artifact's 1.0.2 run.

**During the drain one trade can be listed twice.** The execution windows
overlap across captures, so one trade is in many artifacts. While some of them
still publish 1.0.2 and others already publish 1.1.0, the Transactions read
sees the trade under both its 1.0.x id and its `v2` id and lists it once per
id; this ends when every artifact that holds it has published 1.1.0. Nothing
sums these rows into an event or a total (`trade.execution-amount` is
`non-additive`). To shorten the window, run a bounded replay
([observation lanes](observation-lanes.md#bounded-operator-replay)), as for
[Vpass 1.2.0](#vpass-page-qualified-external-ids-statement-parser-120):

```sh
mise run //services/processor:ops replay plan '{"source":"sbi-securities","dataset":"foreign-trade-records","parser":"sbi-foreign-trade-records","version":"1.1.0","reason":"SBI foreign trade ids from trade fields"}'
mise run //services/processor:ops replay start '{"planId":<id>}'
mise run //services/processor:ops sweep replay 20
```

After catch-up, verify with counts only: `replay inspect` on the plan shows no
pending or running 1.1.0 job of the scope, and a new plan for the same scope
(cancelled without starting) reports in `already_parsed` how many of its
`estimated_artifacts` publish 1.1.0. A failed 1.1.0 job supersedes nothing:
its artifact keeps publishing 1.0.2 ids, and its trades stay listed twice
until it is fixed, so every `failed` count needs a look. Tests:
`packages/parsers/test/sbi-additional-parsers.test.ts` (the frozen `v2` id;
the same trade with another name, short name, RIC, listing status, order kind
or margin code keeps its id; a different date, side, quantity, price, trade
currency, amount, settlement currency, account or security code gives another
id).

## Card-use notice mails (card-use-notice parser 1.0.0)

2026-12-25. `card-use-notice@1.0.0` reads the mail SMBC Card or JCB sends within
minutes of a card use ([ADR 0159](adr/0159-card-use-notice-mails.md)) into
`card_use_notice_observations` (migration 0182), one row per mail:

- `issuer_source_id`: `vpass` or `myjcb`, the source whose statement lists the
  same use later
- `notice_kind`: `purchase`, `cancellation` or `return`
- `card_name` and `merchant` as printed
- `usage_date` and `used_at`: the printed day, and the printed minute read as
  Asia/Tokyo
- `amount_text`, `amount_scale` and `currency`: the exact amount with the sign
  the mail prints. A cancellation has been seen with either sign.
- `mail_ref`: the SHA-256 of the original mail, which Fumi keeps
- `delivered_to`: the address it arrived at
- `observed_at`: when Fumi received it

A missing, repeated or differently formed line, another kind, or a mail whose
domain is not authenticated fails the parse with a `card_use_notice_*` code. The
rows are not transactions. Only the list of uses that no statement row shows yet
reads them ([economic events](economic-events.md#uses-only-a-mail-reports)). A
published notice counts
no economic row, so its cell carries `published_without_observations`. Like
`aggregator_link_status`, the kind is declared outside `types.ts`.

## MoneyForward: the accounts index's link status is read (link-status parser 1.0.0)

2026-11-29. The owner asked to see MoneyForward's own update errors and when it
last updated each linked institution
([ADR 0132](adr/0132-moneyforward-link-status.md)). The stored `accounts.html`
already shows both; only the frozen boundary read it, with no output.
`moneyforward-link-status@1.0.0` reads `accounts-index` after that boundary's
checks and emits one `aggregator_link_status` row per linked institution into
`aggregator_link_status_observations` (migration 0113): `ordinal`, `link_state`
(`ok`, `error`, `unrecognized`), `reason` (`setting_error_access_expired`,
`setting_error_other`, `error_other`, only for `error`), `provider_failed_at`
(the error's 失敗日時, its year inferred from the capture and the registration
date) and `provider_last_fetched_at` (the `(MM/DD HH:MM)` JST minute, its year
bounded by the failure time when there is one, else by the capture). No provider
text, name, number or amount is copied.

The page's structure is fail-closed with `moneyforward_link_status_*` codes; a
status cell of an unobserved shape is one `unrecognized` row with a
`row_unreadable` issue, and a last-fetch line that does not read leaves that
row's status, a NULL `provider_last_fetched_at` and the same issue. `ordinal` is
the collector's numbering of `account-detail-NN.html`
(`packages/domain/src/moneyforward-account-index.ts`, shared with the
collector), so a row names its account only through the same fetch run's detail
artifact. Like `scheduled_payment`, the kind is declared outside `types.ts`. The
collection status view reads it (`providerLinkErrors` and `providerLinkUpdates`
on the `moneyforward-me` line, docs/collection.md). Elsewhere, the frozen cell
page does not count its rows, so a published read's cell says
`published_without_observations`. The shared fixture
`tests/fixtures/observation-pipeline/moneyforward/accounts.html` now has the
observed structure (headers without `thead`, the two-line date cell and the
status cell). Tests: `packages/parsers/test/moneyforward-link-status.test.ts`,
`packages/storage-d1/test/aggregator-link-status-migration.test.ts`,
`services/processor/test/link-status-rows.test.ts`,
`services/processor/test/moneyforward-shared-r2.test.ts`.

## Sony Bank: a first history page records its currency's account entry (history JSON 1.1.0)

2026-11-29. Owner request (2026-11-29 16:07 UTC): record the login-derived
account number for every collector, not only SMBC Direct. The first JSON
history page (`yen-history-page-0001`, `foreign-history-<ccy>-page-0001`) lists
the customer's ordinary accounts in `ordinaryDepAcInfo`, which parser 1.0.6
validated and discarded. 1.1.0 copies the entry whose `currencyCd` is the
page's currency onto every transaction and `available_after_transaction`
balance of that page, as `extra._kogane.bankAccount` (synthetic values):

```json
{
  "basis": "provider-account-list-v1",
  "branchCode": "001",
  "accountNumber": "0000001",
  "providerAccountType": "01",
  "currency": "JPY",
  "locator": "json:$.ordinaryDepAcInfo[0]"
}
```

Values are the provider strings as validated (digits only; branch at most 8
digits, account number at most 16), never padded. `providerAccountType` is the
provider `accountTyp` code copied as is, not a normalized word like SMBC's
`accountType: "ordinary"`; `basis` names where the entry came from. Later pages
carry no account list, so their rows record none, and a currency with no entry
records none (see
[the observed list](sources/sony-bank.md#2026-11-29-first-page-account-entry-recorded)).
A list that names any currency twice is refused
(`ordinaryDepAcInfo currencyCd duplicated`) rather than picking one. The
source account (`sony-bank:deposit:<ccy>`), row identities, amounts and every
other field are unchanged, so the re-parse of retained history changes only
this field. Gross balance 1.0.8, history CSV 1.0.8 and WALLET 1.0.9 are patch
releases for the shared module; their output is unchanged.

ADR 0029 class (c) permits keeping provider account numbers in CORE; the
precedent for this place, the observation's `extra._kogane.bankAccount`, is
SMBC Direct's (ADR 0034). Nothing reads the Sony entry yet; it is the recorded
witness for a later MoneyForward-connection review.

## Sony Bank WALLET: a currency outside the minor-unit table keeps its exact decimal (WALLET 1.0.8)

2026-11-22. `sony-bank-wallet-history` 1.0.7 read the transaction amount
(`お取引通貨 金額`) and any of the four fee cells that names a currency through
one helper that required an exact minor-unit integer (a bare-decimal fee was
already only checked as an exact decimal). The minor-unit table
(`packages/parsers/src/money.ts`) names only JPY, USD and AUD, so a row whose
currency was any other code the parser accepts (BRL, CAD, CHF, CNH, EUR, GBP,
HKD, NZD, SEK, ZAR) refused the whole month as
`WALLET transaction amount is not exact`, even when the amount was unsigned
and would not have been published at all. The history parsers refused the same
way until
[1.0.5 and 1.0.6](sources/sony-bank.md#2026-11-19-currencies-outside-the-minor-unit-table).

1.0.8 applies the history rule to WALLET: for a currency the table does not
name, the amount and fees must still be exact decimals with valid digit
grouping, and an explicitly signed amount is published as `amountText` and
`amountScale` with no `amountMinor`; its direction comes from the sign of the
decimal (`-0.00` is not an outflow, as `-0` JPY was not), the provider-sign rule
WALLET already applies to JPY, USD and AUD; nothing about the currency is
inferred. An unsigned amount is still omitted with the same warning. Fees are
validated and not published, as before. JPY, USD and AUD keep their minor-unit
check, so `USD 12.345` and a `JPY 1.5` fee are still refused, and every row in
those currencies reads as before, identity included. A currency code outside
Sony's list is still refused.

`sony-bank.ts` holds all four Sony parsers, so `sony-bank-gross-balance` 1.0.6
to 1.0.7, `sony-bank-history-json` 1.0.5 to 1.0.6 and `sony-bank-history-csv`
1.0.6 to 1.0.7 are released with only their digests moved, because a parser name
and version may not carry a second code digest
(`packages/parsers/test/parser-digests.test.ts`, migration 0028); they read
every artifact as before. **Deploying rewrites nothing**: stored runs and rows
stay (evidence is append-only), the processor registers the releases and the
repair lane re-parses stored Sony captures under them. No migration and no
operator step: no snapshot policy row or reader pins these parsers by version.
Limits: production was not read, so whether a stored WALLET month carries such a
currency is not established, and a non-JPY WALLET amount such as `EUR 12.34` is
the shape the parser's cell pattern and currency list already admitted (1.0.7
then refused it for a currency outside the table), not an observed capture.
Downstream, such a row takes the path non-table history rows take since 1.0.5:
`amount_minor` is null and the exact text is kept; the WALLET `card-purchase`
and `fx-exchange` families stay unsupported, so no event writer reads it. Tests:
`packages/parsers/test/sony-bank-refusals.test.ts`,
`packages/parsers/test/parser-digests.test.ts`.

## SBI Securities: a foreign cash schedule date that is not a date is no as_of (cash balances 0.2.2)

2026-11-22. `sbi-foreign-cash-balances` 0.2.1 copied a schedule row's
`businessDate` into `as_of` whenever it was a string, so `2026-02-30`, an
empty string, `20260820` or `2026/08/20` became an `as_of` with no issue and
the container still claimed complete. The latest balance ranks by
`COALESCE(as_of, observed_at, '')` as text, so such a value could outrank the
real schedule dates of the same metric and currency; a stated non-string
(`null`, a number) gave no `as_of`, also without an issue, leaving the row's
day (T+0, T+2, ...) unstated. 0.2.2 reads only a calendar `YYYY-MM-DD` date,
the form the repository's fixtures state and the only form the read model
orders correctly. Any other stated value leaves
`as_of` empty on that row's balances and records one `row_unreadable` issue
of severity `error` and impact `membership` at
`<row>.businessDate`, so the container is partial; its message names the
locator only, never the value, which stays in `extra.row`. A row that states
no `businessDate` at all is read as in 0.2.1. The replay diagnostics
(`services/processor/scripts/parser-rejection.ts`) name the new issue by its
field, `businessDate`. Every valid date reads exactly as in 0.2.1, and no
other parser's digest changed.

| Parser                    | Previous | Release |
| ------------------------- | -------- | ------- |
| sbi-foreign-cash-balances | 0.2.1    | 0.2.2   |

**Deploying rewrites nothing**: stored 0.2.1 runs stay as they are; the
processor registers 0.2.2 itself and the repair lane re-parses stored
captures under it. No migration: the dataset's snapshot policy row
(`legacy-warning-compat-v1`) pins no parser version, and the new issue's
warning text is not one of the two that policy treats as harmless, so a
capture with an unreadable date is not a complete snapshot under either
policy. Limits: production was not read for this release, so whether any
stored capture states another form is not established. Tests:
`packages/parsers/test/sbi-refusals.test.ts`,
`services/processor/test/parser-rejection.test.ts`.

## SBI Securities: a domestic trade date that is not a date is no as_of (trade records 0.2.2)

2026-11-22. `sbi-domestic-trade-records` 0.2.1 copied a record's `tradeDate`
into `as_of` whenever it was a string. The collector writes that field as
`20YY-MM-DD` from the execution page's `YY/MM/DD` cell without a calendar check
(`shortDate` in `services/collector-sbi-securities/src/main-site.ts`), so a
cell such as `26/02/30` became the `as_of` `2026-02-30`, and any other string
in a stored record passed through verbatim, with no warning. Transactions
order by `as_of` as text, so such a value sorts among real dates. 0.2.2 reads
only a calendar `YYYY-MM-DD` date. Any other stated value, or a stated
non-string, leaves `as_of` empty and records
`records[N]: tradeDate is not a calendar YYYY-MM-DD date; recorded without
as_of`, which names the row and never the value; the value stays in `extra`.
A record without `tradeDate` reads as in 0.2.1. Every valid date reads exactly
as in 0.2.1, and no other parser's digest changed.

| Parser                     | Previous | Release |
| -------------------------- | -------- | ------- |
| sbi-domestic-trade-records | 0.2.1    | 0.2.2   |

**Deploying rewrites nothing**: stored 0.2.1 runs stay as they are; the
processor registers 0.2.2 itself and the repair lane re-parses stored
captures under it. No migration and no operator step: the only snapshot
policy row naming this parser (migration 0100) is an eligibility row with
`snapshot_selection = 0` and no `required_parser_version`, so it enrols the
dataset in no snapshot and pins no version, and no snapshot rule reads this
parser's warnings. Limits: production was not read for this release, so
whether any stored record states an impossible date is not established; the
collector still writes the unchecked form (the verbatim cell stays in
`rawCells[0]`), and the parser is where it is caught. Tests:
`packages/parsers/test/sbi-refusals.test.ts`.

## Vpass credit snapshots keep the card name (credit-snapshot 1.1.0)

2026-11-20. Owner approval of the readable-label proposal, 2026-11-19 03:29
UTC ([ADR 0120](adr/0120-readable-account-labels.md)).

`vpass-credit-snapshot@1.1.0` keeps the provider's card product name
(`cardName` of `authoriShokaiVo` in `credit/authori.json`, of the revolving
bean in `credit/revo.json`) as `extra._kogane.cardName` on each observation of
that file, for the read-time account label `<card name>（card-00N）`. A name
that is empty, over 64 characters, has a control character or a run of four or
more digits is left out, never thrown. `userName` is never copied. Every
metric, amount, `asOf` and locator is unchanged.

| Parser                | Previous | Release |
| --------------------- | -------- | ------- |
| vpass-credit-snapshot | 1.0.2    | 1.1.0   |

Migration `0104_vpass_credit_card_name_policy.sql` advances the shipped
credit-snapshot policy's exact `required_parser_version` to `1.1.0`, as 0102
did, retaining every operator choice (CORE 0187 later removed the pin). Until a
card's newest capture has a 1.1.0 parse the card has no current credit snapshot:
the next daily run is
parsed under 1.1.0 by the incremental lane, and the repair lane re-parses the
stored captures; old parse runs and observations stay append-only. Production
was not read for this release beyond the counts in the ADR. Tests:
`packages/parsers/test/vpass-credit.test.ts`,
`packages/storage-d1/test/vpass-credit-card-name-policy.test.ts`.

## V Point Pay: the parser checks the sender, not the recipient (notification-event 1.1.0)

2026-11-18. Owner decisions, 2026-11-18 04:42 UTC (the recipient check moves
out of the parser; the collector checks at receipt) and 04:47 UTC (what is
checked is the sender)
([ADR 0115](adr/0115-v-point-pay-email-sender-and-recipient-checks.md)).

`v-point-pay-notification-event@1.1.0` no longer compares a v2 event's
`sourceProvenance.envelopeTo` with a routing address held in its source; it
still requires the recipient to be present and a bounded mailbox. The
collector compares the recipient with its configured
`VPOINT_PAY_EMAIL_RECIPIENT` before storing anything, and is now the only
recipient check. The sender is the parser's provenance check: direct delivery
still needs the official sender as `envelopeFrom`, and the new provenance
schema `vpoint-pay-email-source-provenance-v2`, which the collector now
writes, adds `messageFrom`, the stored message's RFC 5322 From, which must be
the official sender in both delivery forms. Before this release a forwarded
event carried no sender the parser could check. A forwarded event stored with
provenance v1 still carries none and is accepted as before, on the
collector's check at receipt. Every other refusal is unchanged.

| Parser                         | Previous | Release |
| ------------------------------ | -------- | ------- |
| v-point-pay-notification-event | 1.0.2    | 1.1.0   |

Only this parser's digest changes. Observations do not depend on the
provenance. Complete 1.0.2 outputs of the four anonymous fixtures, as v1
events and as v2 events in both delivery forms, were frozen in
`v-point-pay-parser-boundaries/expected-1.0.2.json` (generated with 1.0.2,
which accepted those v2 events only for the deployed recipient; the file
carries no address), and 1.1.0 reproduces them for any recipient and for
provenance v2. The frozen 1.0.1 results still compare unchanged; existing
fixture bytes are untouched. **A re-parse under 1.1.0 changes nothing for mail
that passed the collector's recipient check**: such an event reads as it did.
A v2 event 1.0.2 refused only because its recorded recipient differed from
the constant would now be read; that can happen only if the configured
recipient itself changed after storage. Production was not read for this
release. No migration: the processor registers the release and the repair
lane re-parses stored evidence; old raw objects, parse runs and observations
remain append-only. Parser 1.0.2 refuses a provenance-v2 event as schema
drift. The release uploads the collectors before the Processor (ADR 0039), so
an event stored between the two uploads, or while a Processor-only rollback
runs a commit before 1.1.0, gets a 1.0.2 `error` parse run and no observation
yet; parse jobs are keyed by parser version, so the repair lane's cyclic scan
gives it a 1.1.0 job like every other stored artifact and it is read then,
with no operator step. Tests:
`packages/parsers/test/v-point-pay-refusals.test.ts`,
`packages/parsers/test/parser-digests.test.ts`,
`experiments/observation-pipeline-local/test/v-point-pay-parser.test.ts`. The
collector's side of the check is in
`services/collector-vpoint/worker-test/vpoint-pay-offer.test.ts`.

## Sony Bank: only CSV history transactions are current

2026-11-08. Owner decision, 2026-11-08 13:29 UTC, with the completeness addition
on 2026-11-08 ([issue 1182](https://github.com/risu729/kogane/issues/1182),
[ADR 0092](adr/0092-sony-history-csv-only.md)). Current transaction reads
exclude every release of `sony-bank-history-json`, even without a CSV. The CSV's
whole-window occurrence count keeps identical rows on separate JSON pages
distinct. No parser release or repair is needed; raw JSON and its recorded
observations stay available as evidence, and JSON after-transaction balances
keep their existing semantics.

For each nonempty currency/window, the collector requires the CSV's logical
data-row count to equal JSON `countCnt`; missing or unequal CSV is a failed run,
never filled from JSON. The terminal carries a closed reason documented in
[collection.md](collection.md#sony-bank-servicescollector-sony-bank-kogane-sony-bank-collector-poc).
A zero-count currency still succeeds without CSV. JSON exchange counter-currency
codes remain stored; CSV's reference-information column remains separate
evidence. Synthetic read-model tests freeze shipped SQL and verify the intended
delta on scaled/random CORE stores and plans; collector tests verify the actual
failed and successful terminal paths.

## Mizuho: read pages of shorter periods (ordinary-history 1.2.0)

2026-12-24. When a history does not fit on one page the collector reads it as
shorter periods. `mizuho-ordinary-history@1.2.0` reads such a page from the unit
`ordinary:<branch>:<account>:period:<start>:<end>:page:<page>` and refuses a row
whose day lies outside it (`artifact-page-period-mismatch`). Rows, amounts and
external ids are unchanged. The transaction list now shows a Mizuho row once
over all captures
([ADR 0022, amendment 2026-12-24](adr/0022-registration-artifact-datasets.md#amendment-2026-12-24-mizuho-history-rows-have-an-identity-in-the-list)).
`mizuho-account-list@1.0.3` changes only its code digest (the shared module).

## Mizuho: read the empty ordinary history page (ordinary-history 1.1.0)

2026-11-09. The history page Mizuho has returned since 2026-11-01 lists no
transaction: the account header only, with no row, amount column, row field or
displayed range ([issue 1145](https://github.com/risu729/kogane/issues/1145)).
`mizuho-ordinary-history@1.1.0` reads it from the new unit
`ordinary:<branch>:<account>:page:empty` as no transaction and one complete
empty page claim; a page without rows that keeps any part of the transaction
block, any other preserved field, or an amount holding a figure is still
refused. `mizuho-account-list@1.0.2` changes only its code digest (the
shared module). Observed structure and rule:
[docs/sources/mizuho-bank.md](sources/mizuho-bank.md#empty-history-page-2026-11-09).
Tests: `packages/parsers/test/mizuho-parser.test.ts` and
`services/collector-mizuho/test/client.test.ts`.

## V Point Pay: refuse negative notification amounts (notification-event 1.0.2)

2026-11-08. Owner decision, 2026-11-08 13:29 UTC: a notification amount
whose meaning is unknown fails the artifact
([issue 1181](https://github.com/risu729/kogane/issues/1181),
[ADR 0004](adr/0004-payment-type-shapes-from-evidence.md)).

The Layer A extractor keeps a leading `-` in `amountYen`.
`v-point-pay-notification-event@1.0.2` refuses a negative amount for `usage`,
`charge` or `balance-addition` with the closed reason
`v_point_pay_negative_notification_amount_unsupported`, before emitting any
transaction or balance. Both supported normalized-event schemas use the same
rule. No negative notification amount has been observed, and no document
establishes whether one would be a reversal, a correction or a display
variant. The parser does not infer any of those meanings.

`declined` remains an attempt without posted cashflow amount fields. Its
optional attempted amount remains only in `extra.amountYen`, including a
negative value; it does not establish a cashflow. Zero and positive amounts
on the other event types keep their earlier reading.

This is a new release from 1.0.1; only this parser's digest changes. Complete
outputs of all four existing synthetic fixtures were frozen from 1.0.1 in
`v-point-pay-parser-boundaries/expected-1.0.1.json` and compare unchanged.
Existing fixture bytes and earlier frozen expectations are untouched. No
migration or production read was needed. The processor registers the release
and its existing repair lane handles new parses; old evidence and observations
remain append-only. Tests: `packages/parsers/test/v-point-pay-refusals.test.ts`,
`packages/parsers/test/parser-digests.test.ts` and
`experiments/observation-pipeline-local/test/v-point-pay-parser.test.ts`.

## Shared CSV reader: recover malformed quotes without losing following rows

2026-11-08. Owner decision, 2026-11-08 13:26 UTC: tolerate malformed
quotes in the shared reader rather than adding provider-specific readers
([issue 1176](https://github.com/risu729/kogane/issues/1176)).

An opening quote without a matching undoubled closing quote is read literally;
its physical line still ends the row and following rows remain separate.
A closing quote must be followed by a comma, a line end or EOF. When the first
undoubled closing quote has trailing text on a later physical line, the reader
recovers at the opening line instead. Same-line trailing text (`"ab"c`)
retains the historical value `abc`. Each case records a closed warning naming
the one-based logical row and column; empty lines are excluded from that row
number, as in existing `csv:row` locators. Warnings contain no cell text.

Valid quoted multiline fields, escaped quotes and every well-formed file keep
their earlier reading. There is an unavoidable ambiguity: `"a\nb",c` is valid
multiline CSV and could also be an intended unclosed line followed by another
line. When the bytes form valid multiline CSV, the reader keeps that CSV
meaning; it does not infer intended physical rows from dates, widths or values.

PayPay keeps the recovered row and its verbatim cells, applying its usual
field warnings. Sony history CSV keeps normal strict validation on undamaged
rows. A quote-damaged row whose values cannot pass that validation is kept as
one transaction observation with verbatim named cells and the account/currency
from the dataset. Its economics, date, status and external identity are absent,
with an additional closed warning; no balance observation is invented. If its
values remain readable, its usual transaction and balance are retained.
Header and row cardinality drift still refuse Sony CSV.

The shared helper is in every parser's digest closure, so all 43 releases
receive a patch version, even though only PayPay and Sony history CSV call
`parseCsv`. Other parser outputs remain unchanged. Migration 0084 advances the
four exact-version snapshot policies: foreign positions to 0.3.1, the SBI
Shinsei exchange-rate board to 1.0.3, PRESTIA balances to 1.0.1, and St.George
balances to 1.0.1. It changes only rows still pinned to their previous releases,
preserving an operator's alternative choice. The local experiment applies the
same conditional policy updates when its store opens. The new pins select the
new published parses; the repair lane re-parses stored evidence, and earlier raw
objects, observations and publication history remain recorded. Until a new
successful parse publishes, an earlier version cannot satisfy the new exact pin.
No production read was needed. The processor registers releases and the existing
repair lane handles new parses; old raw objects and observations remain
append-only. SMBC debit-account matching and settlement readiness diagnostics
accept both transaction releases 1.1.0 and 1.1.1, whose account context is
identical. Frozen coverage expectations were not regenerated. The existing SBI
Shinsei identity-origin delta now names its new release and keeps the same
delta. Synthetic tests in `packages/parsers/test/csv-recovery.test.ts` cover
first, middle and last columns, final rows with or without a line ending,
following quoted rows, trailing text, multiline fields and logical row
numbering.

| Parser                                   | Previous | Release |
| ---------------------------------------- | -------- | ------- |
| global-pass-activity                     | 1.2.0    | 1.2.1   |
| mizuho-account-list                      | 1.0.0    | 1.0.1   |
| mizuho-ordinary-history                  | 1.0.0    | 1.0.1   |
| mobile-suica-sf-history                  | 1.0.0    | 1.0.1   |
| moneyforward-canonical-evidence-boundary | 1.0.2    | 1.0.3   |
| moneyforward-monthly-transactions        | 2.0.3    | 2.0.4   |
| myjcb-canonical-evidence-boundary        | 1.1.6    | 1.1.7   |
| myjcb-credit-ledger                      | 1.2.3    | 1.2.4   |
| myjcb-credit-past-month-balances         | 1.1.6    | 1.1.7   |
| myjcb-credit-statement-total             | 1.4.1    | 1.4.2   |
| myjcb-jpoint-balance                     | 1.0.0    | 1.0.1   |
| myjcb-skip-payment-schedule              | 0.1.2    | 0.1.3   |
| paypay-csv                               | 0.2.2    | 0.2.3   |
| prestia-bank-balances                    | 1.0.0    | 1.0.1   |
| sbi-account-assets-current               | 1.0.0    | 1.0.1   |
| sbi-domestic-cash-positions              | 1.0.1    | 1.0.2   |
| sbi-domestic-trade-records               | 0.2.0    | 0.2.1   |
| sbi-foreign-cash-balances                | 0.2.0    | 0.2.1   |
| sbi-foreign-cash-positions               | 0.3.0    | 0.3.1   |
| sbi-foreign-trade-records                | 1.0.0    | 1.0.1   |
| sbi-shinsei-balance-summary-and-stage    | 0.1.0    | 0.1.1   |
| sbi-shinsei-exchange-rate                | 1.0.2    | 1.0.3   |
| sbi-shinsei-top-balances-and-activity    | 0.1.3    | 0.1.4   |
| sbi-shinsei-yen-deposit-account          | 0.1.1    | 0.1.2   |
| sbi-vc-account-margin                    | 0.2.1    | 0.2.2   |
| sbi-vc-cash-balances                     | 0.2.1    | 0.2.2   |
| sbi-vc-cashflows                         | 0.2.1    | 0.2.2   |
| sbi-vc-executions                        | 0.2.1    | 0.2.2   |
| sbi-vc-position-summary                  | 0.2.1    | 0.2.2   |
| sbi-yen-detail-history                   | 1.0.2    | 1.0.3   |
| smbc-direct-balance                      | 1.1.0    | 1.1.1   |
| smbc-direct-transactions                 | 1.1.0    | 1.1.1   |
| sony-bank-gross-balance                  | 1.0.2    | 1.0.3   |
| sony-bank-history-csv                    | 1.0.2    | 1.0.3   |
| sony-bank-history-json                   | 1.0.1    | 1.0.2   |
| sony-bank-wallet-history                 | 1.0.3    | 1.0.4   |
| st-george-balances                       | 1.0.0    | 1.0.1   |
| st-george-transactions                   | 1.0.0    | 1.0.1   |
| v-point-balance-info                     | 1.0.0    | 1.0.1   |
| v-point-history-page                     | 1.0.0    | 1.0.1   |
| v-point-pay-notification-event           | 1.0.0    | 1.0.1   |
| v-point-smfg-point                       | 1.0.0    | 1.0.1   |
| vpass-statement-page                     | 1.2.0    | 1.2.1   |

## PayPay CSV: columns read by expected label first, separator-only rows skipped (parser 0.2.4)

2026-11-21. 0.2.4 fixes two independent reading errors of `paypay-csv`
0.2.3.

**Column labels.** 0.2.3 placed each field on the first free header column
whose label contained the field's substring, in documented field order.
`出金` is part of both `出金金額（円）` and `海外出金金額`, so a header that
listed the overseas amount before the yen outflow gave the outgoing JPY field
the overseas column: a 12 USD purchase became a yen outflow of 12, the row's
yen amount was dropped as an undocumented column, and a domestic row
(overseas amount blank) got no amount at all. The only signs were the header
warnings, and a header whose overseas column sat at the outgoing column's
documented position gave no position warning either.

0.2.4 places every column whose trimmed label is exactly the label the parser
expects first, then matches the remaining fields by substring, and only then
falls back to the documented position, so neither a substring nor a position can
take a column an expected label names. The expected labels are the ones the
synthetic fixtures use;
[the source notes](sources/paypay.md#csv-granularity-and-omissions) list the 13
columns by meaning, and the current export's exact labels are unverified.
Neither JPY amount field matches a label containing `海外` (the overseas amount
is a foreign-currency figure, not yen); the position fallback does not read
labels, so a JPY field no label matches still takes its documented column if no
other field took it, whatever its label, with the fallback warning. A header
with all 13 expected labels in the documented order is read exactly as in 0.2.3,
with the same warnings. A header that reads differently is one whose overseas
column precedes the yen outflow, whose labels differ from the expected ones, or
that lacks a column: 0.2.3 let a field with no label take its documented
position before later fields looked for their labels, so without
`入金金額（円）` the incoming JPY field took the overseas amount in column 3,
every later field took the column after its own (the transaction number was
lost), and a yen outflow row was left without an amount as stating both. In
0.2.4 the yen amounts are the yen columns' and each labelled column keeps its
field.

**Rows of separators only.** The shared CSV reader drops an empty line, but a
line of separators only (`,,,,,,,,,,,,`, as a spreadsheet saves a trailing
blank row of the export) is a row of empty cells. 0.2.3 turned each such row
into a transaction observation with no date, amount, external id,
description or counterparty, and the warning `row N: neither an outgoing nor
an incoming amount was stated`, so the transaction list showed an empty
transaction for a line that states nothing.

0.2.4 skips a row whose every cell is blank after trimming and records the
closed warning `row N: blank row skipped`, which names no value. Row numbers
and raw locators of every other row are unchanged, and every row with any
non-blank cell reads exactly as in 0.2.3, including a row that states neither
amount but does state something else.

**Deploying rewrites nothing**: the processor registers 0.2.4 itself and the
repair lane re-parses any stored PayPay CSV artifact under it. No migration
and no operator step; earlier runs and their observations, including any
empty observation a separators-only row produced, stay as recorded in those
superseded runs. Limits: PayPay CSV has no production input (see
[identity rollout](identity-rollout.md)), so no stored export is known to be
affected by either change, and the parser still reads a header whose labels
match none of the expected ones by position, with a warning. Tests:
`packages/parsers/test/paypay-csv-refusals.test.ts`,
`packages/parsers/test/parser-digests.test.ts`.

## PayPay CSV: a signed amount in either amount column is left empty (parser 0.2.2)

2026-11-06. The export states a row's direction by its column: outgoing
(出金金額) or incoming (入金金額). `paypay-csv` 0.2.1 read each cell with
`amountToMinorUnits`, which honours a leading `-`/`+`, `△`/`▲` and
parentheses, and then negated an outgoing value: `-100` in the outgoing column
became an inflow of 100 and `△5` in the incoming column an outflow of 5, with
no warning. No document or observation records that the export ever writes a
sign in either column, or what one would mean (a reversal, a correction, a
display variant), so the meaning stays unsupported rather than guessed (the
rule of [ADR 0004](adr/0004-payment-type-shapes-from-evidence.md)). 0.2.2
leaves such a row without `amountMinor`, `amountText` or `amountScale`, keeps
the row and its verbatim cells in `extra`, and records the closed warning
`row N: outgoing amount carries a sign; provider-signed amounts are
unsupported, amount left empty` (or `incoming`), which names no value. This
is how the parser already treats a row stating both amounts. Every unsigned
amount reads as in 0.2.1; no other parser's digest changed.

**Deploying rewrites nothing**: stored runs stay as they are; the processor
registers 0.2.2 itself and the repair lane re-parses any stored PayPay CSV
artifact under it. No migration and no operator step. A row that 0.2.0 or
0.2.1 stored with a sign-derived amount keeps it in that superseded run; the
0.2.2 run that replaces it carries no amount for the row. Limits: production
was not read for this release, so whether any stored export carries a signed
amount is not established; if one does, its meaning needs the owner's
confirmation before any release reads it. Tests:
`packages/parsers/test/parsers.test.ts`,
`packages/parsers/test/paypay-csv-refusals.test.ts`,
`packages/parsers/test/parser-digests.test.ts`.

## PayPay CSV: a transaction date that does not exist gives no asOf (parser 0.2.1)

2026-11-06. `paypay-csv` 0.2.0 read the transaction date column by its shape
alone, so `2026/02/30 25:61:61` became `2026-02-30T25:61:61+09:00` and
`2026/13/45 00:00` an equally impossible `asOf`, with no warning. 0.2.1 checks
the calendar date and clock time and, when either does not exist, leaves
`asOf` empty and records the existing `row N: datetime ... not recognized`
warning, as `util.ts`'s refuse-rather-than-guess rule asks; the verbatim
cell stays in `extra.datetimeVerbatim`. Every date and time that exists reads
as in 0.2.0, and no other parser's digest changed. **Deploying rewrites
nothing**: stored 0.2.0 runs stay as they are; the processor registers 0.2.1
itself and the repair lane re-parses any stored PayPay CSV artifact under it. No
migration and no operator step: no snapshot policy row names this parser and
every reader pins it by name. Limits: production was not read for this
release. Tests: `packages/parsers/test/parsers.test.ts`,
`packages/parsers/test/parser-digests.test.ts`.

## SBI VC Trade: an ISO timestamp that does not exist is refused (five parsers 0.2.1)

2026-11-06. `providerTimestamp` in `sbi-vc-common.ts` read an ISO 8601
date-time (`2026-01-03T04:05:06+09:00`) by its shape alone, so a value
such as `2026-02-30T25:61:61Z` or `2026-13-01T00:00:00+09:00` passed through
verbatim into `asOf` (execution and cashflow rows, account-margin
`statusDate`) and `observedAt` (gateway `meta.timestamp`). The slash form
already refused a date or time that does not exist. The ISO form now gets
the same calendar and clock check, and its offset must be at most `23:59`;
a value that exists is still kept verbatim. A refused `executionDatetime`
or `eventDatetime` fails the page (`timestamp format is not recognized`, as
for any unrecognised shape); a refused `meta.timestamp` or `statusDate`
leaves `observedAt` or `asOf` empty, as before for any unrecognised shape
([details](#sbi-vc-trade-source-separated-parsing) below).

The helper is in the digest closure of all five SBI VC parsers, so each is
released: `sbi-vc-account-margin`, `sbi-vc-cash-balances`,
`sbi-vc-cashflows`, `sbi-vc-executions` and `sbi-vc-position-summary` move
from 0.2.0 to 0.2.1. Every timestamp that exists reads exactly as in 0.2.0,
and the audited captures and synthetic fixtures use the slash form; no other
parser's digest changed. **Deploying rewrites nothing**: stored 0.2.0 runs
and their rows stay as they are (evidence is append-only), the processor
registers the 0.2.1 releases itself and the repair lane re-parses stored
captures under them, superseding each 0.2.0 run with its 0.2.1 run. No
migration and no operator step: the three snapshot policy rows of these
datasets pin no parser version, and nothing reads them by version. A stored
capture that carries an impossible ISO execution or event time, if any,
would become an `error` run under 0.2.1 while its 0.2.0 run stays published.
Limits: production was not read for this release, so whether any stored
capture carries an ISO timestamp at all is not established. Tests:
`packages/parsers/test/sbi-vc-parsers.test.ts`,

## Sony Bank: a gross-balance update time that does not exist is refused (gross balance 1.0.2)

2026-11-07. `sony-bank-gross-balance` reads `updateDttm` in two forms: an ISO
date-time with milliseconds and `+09:00`, kept verbatim, and a zone-less
`YYYY/MM/DD hh:mm:ss` (or `-` and `T`) form, kept as a zone-less local
date-time (`2026-09-01T12:34:56`). 1.0.1 checked the calendar date of both
forms but the clock time of the ISO form only, so `2026/09/01 24:61:99` became
the `asOf` `2026-09-01T24:61:99` of every gross balance row, with no warning.
1.0.2 checks the clock of the zone-less form the same way (hour at most 23,
minute and second at most 59) and refuses the artifact (`updateDttm is
invalid`), as it already did for an ISO value with such a clock or for a
calendar date that does not exist. Every time that exists reads as in 1.0.1;
the zone-less form still gets no zone, because no document states the one the
provider means.

`sony-bank.ts` holds all four Sony parsers, so each is released:
`sony-bank-gross-balance` 1.0.1 to 1.0.2, and, with only their digests
moved, `sony-bank-history-json` 1.0.0 to 1.0.1, `sony-bank-history-csv` 1.0.1
to 1.0.2 and `sony-bank-wallet-history` 1.0.2 to 1.0.3, which read every
artifact exactly as before. No other parser's digest changed. **Deploying
rewrites nothing**: stored runs and their rows stay as they are (evidence is
append-only); the processor registers the new releases itself and the repair
lane re-parses stored Sony captures under them, each new `ok` run superseding
the older one, which stays stored. No migration and no operator step: the
gross-balance snapshot policy row pins no parser version, and no reader pins
these parsers by version. A stored gross-balance capture whose `updateDttm`
names a clock time that does not exist, if any, becomes an `error` run under
1.0.2 while its 1.0.1 run stays published. Limits: production was not read for
this release, so whether any stored capture carries such a value is not
established. Tests: `packages/parsers/test/sony-bank-refusals.test.ts`,
`packages/parsers/test/parser-digests.test.ts`.

## SBI Shinsei yen deposits: a deposit contract is left unread (yen deposit parser 0.1.3)

2026-12-24, issue [#1242](https://github.com/risu729/kogane/issues/1242).
`sbi-shinsei-yen-deposit-account` 0.1.2 refused a `yen-deposit-account` response
with a row in `tdDetails` or `sdDetails`. No such row has been observed. The
last snapshot from before the contract would then have stayed current, and once
the savings balance changed, that old amount and the top page's new one would
both have been in conflict, leaving the account with no adopted balance. 0.1.3
reads the savings rows as before and records one `row_unreadable` issue of
impact `none` for each list that has rows, so the snapshot stays complete. The
rows are not copied into `extra`; the stored response keeps them.

| Parser                          | Previous | Release |
| ------------------------------- | -------- | ------- |
| sbi-shinsei-yen-deposit-account | 0.1.2    | 0.1.3   |

A response without such a row reads exactly as in 0.1.2, and no other parser's
digest changed. No migration and no operator step: the repair lane re-parses
stored captures under 0.1.3, and no policy row pins this parser's version.
Tests: `packages/parsers/test/sbi-shinsei-parsers.test.ts` and
`services/processor/test/sbi-shinsei-term-deposit.test.ts`.

## SBI Shinsei activity rows record the provider-id origin (activity parser 0.1.3)

2026-10-09,
[ADR 0018](adr/0018-sbi-shinsei-bank-debit-adapter.md#2026-10-09-release-013-records-the-provider-id-origin).
`sbi-shinsei-top-balances-and-activity` 0.1.3 records
`_kogane.identityOrigin: "provider-id"` on every activity row, right after
`amountSignSource`, as `smbc-direct-transactions` does: the row's external id is
the provider's `txnReferenceNo` exactly as received. Nothing else changed: the
external id, the source account, the sign, the accepted shapes and every other
field are 0.1.2's, and the other SBI Shinsei parsers keep their versions and
digests (`sbi-shinsei-common.ts` is untouched). The coverage-contract files keep
the frozen 0.1.2 outputs; `coverage-contract.test.ts` applies the declared 0.1.3
change (the origin key on transaction rows) before its byte comparison. The
transaction-family registry (v3) records the origin for this parser, and ADR
0054's rule 2 then admits a row a 0.1.3 run stored under the already-declared
function `sbi-shinsei-txn-reference-no-v1`; a row a 0.1.2 run stored records
none and stays refused (`identity_origin_unrecorded`).

**Deploying is the re-parse.** The release is deployed by the CD release of the
commit that merges it or of a later one
([joined releases](ci-cd.md#continuous-deployment)), so the
owner's merge is the deploy decision. Rows of 0.1.2 runs stay refused; once the
repair lane has re-parsed a capture under 0.1.3, its 0.1.3 rows are admissible
instead. The repair lane's cyclic scan creates a 0.1.3 job for every stored
activity capture, as for 0.1.2
[below](#sbi-shinsei-stored-capture-shapes-activity-parser-012-board-parser-101);
each `ok` 0.1.3 run is published in place of the 0.1.2 run, which is marked
superseded while its rows stay stored. No migration: the dataset's snapshot
policy row pins no parser version, and every reader pins this parser by name.
What that changes for card settlement review (new candidates citing the 0.1.3
rows under the same `bank_key`, pre-G1b acceptances still reserving them, no
adoption by itself, and how a reused reference collides) is in the ADR note.
Limits: the owner's read-only confirmation covers the captured range only;
nothing shows the provider never reuses a reference later. Production was not
read for this release. Tests:
`packages/parsers/test/sbi-shinsei-parsers.test.ts`,
`services/processor/test/card-settlement-sbi-shinsei-origin.test.ts`.

## MyJCB: the skip-payment empty row inside one more div (schedule parser 0.1.2)

2026-10-08. The owner read one stored skip-payment capture from the nightly
run of 2026-10-06 (artifact 11644), which `myjcb-skip-payment-schedule@0.1.1`
had refused with `schedule_row_shape_unobserved`, and reported its structure,
counts and booleans only, no text or value
([ADR 0005's amendment (k)](adr/0005-myjcb-statement-state-from-page.md#amendment-2026-10-08-k-the-skip-payment-empty-row-inside-one-more-div)):

- **The page is the known empty page but for one level.** One exact skip h1,
  one `detail-list-01` whose children are its head and then `content` rows
  only, and the observed three-cell head. Its one `content` row is
  `div.content > div > div.item-cell > div.cell.w-100per`: the `div` carries
  none of the reader's classes, every level has exactly one element child,
  the cell has none, and every level shows exactly the empty label
  「ご利用明細はございません。」 after whitespace removal. It is amendment (f)'s
  empty row one level down; 0.1.1 required the `item-cell` as the row's own
  child, so the row was a row and the page was refused.
- **`myjcb-skip-payment-schedule@0.1.2`** reads that row as the empty row,
  under the same rule as amendment (f)'s: zero rows only as its ledger's one
  `content` row; beside any other row, or twice, it is refused
  (`schedule_row_shape_unobserved`). Two wrapper levels, a wrapper with a
  reader class, another element child or text, another label, and a wrapped
  data row are refused, and so is any level that is not a `div`, text beside
  the label at any level, or an element inside the cell, in either shape
  (0.1.1 took any element as the unwrapped row and its `item-cell`, text
  beside the cell in them, and elements inside the cell; both observed
  shapes are `div`s showing only the label). Every observation is as in
  0.1.1; no refusal code is added.
- **Four statement releases, digest only.** The reader's module is in the
  digest closure of the four MyJCB statement parsers (their h1 reading,
  amendment (j)), so `myjcb-credit-ledger@1.2.3`,
  `myjcb-credit-past-month-balances@1.1.6`,
  `myjcb-credit-statement-total@1.4.1` and
  `myjcb-canonical-evidence-boundary@1.1.6` are released; each reads every
  page as its previous release did. No migration: the processor registers
  releases itself.
- **The collector is unchanged.** Its shared statement reading finds the
  `item-cell` at any depth under the row, so it already counted this row as
  zero and stored the page by its h1.

Deploying rewrites nothing. The repair lane re-parses stored artifacts under
the five new releases: a stored skip page of this shape can then be read
`ok` with no observation, and each re-parsed statement artifact gets an `ok`
run with the same observations, superseding its previous one. Limits: one
capture was read, and whether the other stored skip pages have this shape is
not established; production replay and deployment are not verified by this
change. Tests: `packages/parsers/test/myjcb-skip-payment-schedule.test.ts`,
`packages/parsers/test/parser-digests.test.ts`,
`packages/read-model/test/card-usage.test.ts`,
`services/processor/test/myjcb-shared-r2.test.ts`.

## GLOBAL PASS: a refused page has ten records and nine detail pairs (replay diagnostics, no parser release)

2026-10-08. The owner replayed one of the two importer-era pages
`global-pass-activity@1.2.0` still refuses (artifact 679; its bytes matched
the stored SHA-256 and size) and reported closed counts only:

- **Category** `unclassified_table`.
- **Tables.** 20 in all: one with twelve `th` (the activity table), nine with
  four, nine with ten, and one other.
- **Activity table.** 20 body rows: a nine-cell row and a four-cell row for
  each of 10 records; no table inside any row.
- **Detail tables.** Each four-`th` table has three body rows of 1, 1 and 2
  cells; each ten-`th` table has ten rows of one cell. They lie outside the
  activity table, in one parent `div` (ancestors `div`, `form`, `div`, `div`,
  `body`, `html`) whose element children are a four-`th` table and a `div`
  wrapping a ten-`th` table, nine times, then a 19th child: the other table,
  with 2 `th`, 1 `td`, one body row of one cell and no nested table.

So the page has 10 records but 9 detail pairs, plus a two-header table where
a tenth pair would be. The parser refuses it at the unclassified-table check;
leaving the two-header table out would not admit it either, because the
activity table's 20 rows are not twice 9. The
[2026-09-08 investigation](#remaining-globalpass-shape-investigation-2026-09-08)
found that table's header list includes `Transaction Detail`. (Explained on
2026-12-24: the page
[was cut off](#global-pass-the-refused-page-was-read-before-it-had-arrived).)
What the table means, and whether it belongs to the tenth record, nobody had
observed then; no accept rule is guessed
([ADR 0004](adr/0004-payment-type-shapes-from-evidence.md)).

No parser changed. The replay's GLOBAL PASS `shape` now also prints, as
indices, booleans, counts and closed classes
([ADR 0026's amendment of 2026-10-08](adr/0026-collector-unit-coverage.md#amendment-2026-10-08-global-pass-replay-compares-records-with-detail-tables),
[operations](operations.md#replaying-a-parser-rejection)): the detail
tables' parent as a list of child signatures and how many pairs run in order;
for every table of another `th` count its structure, attribute-name classes,
where its id's number ranks among the detail tables', where each of its
headers stands in the activity, compact and expanded header lists, and per
cell a pattern class and the activity cells with exactly its text; which
record each detail table carries and which records none does; for such a
record, each cell's pattern against the carried records' and the other
tables' cells with its text; and whether the newest capture of the same key
with a published parse has the same desktop rows. No text, attribute value or
number read from the page is printed, apart from the largest `colspan` of
such a table (a column count). The owner runs

```sh
mise exec -- bun services/processor/scripts/replay-diagnostics.ts globalpass-activity 2
```

and shares the `shape` and `latestOkCapture` of each refused page; a parser
change, if any, follows from what they show. The owner's private read-only
replay ran the structural comparisons on this stored page. Limits: they match
texts exactly as the parser normalises them, so a value the provider reformats
between views is not matched. For this page `latestOkCapture` found no other
capture with the same key and a published parse (an unpublished successful parse
was not checked), so its row comparison (`recordsAlsoPresent`,
`unmatchedRecordPresent`) has not run on real data. Tests:
`services/processor/test/global-pass-rejection.test.ts`,
`services/processor/test/parser-rejection.test.ts` (the lookup).

## GLOBAL PASS: the refused page was read before it had arrived

2026-12-24, from the stored sanitized pages, structure and counts only. The page
described
[above](#global-pass-a-refused-page-has-ten-records-and-nine-detail-pairs-replay-diagnostics-no-parser-release)
is not a second statement shape. It states 17 results on two pages and stops in
the middle of the tenth record's compact detail table, inside the text of its
`Transaction Detail` cell. After that point it has only the closing tags a
browser adds when it writes out an unfinished document. A complete page has two
pagers, six forms, the footer and three scripts after the tables; this one has
one pager, five forms and neither footer nor scripts. So the collector of
2026-08-29 read a document that had not arrived whole: it was still arriving, or
the connection had stopped.

The parser is right to refuse it, and there is no two-header table to support.
Page 2 of that month was never read. Every zero-table page stored at that time
has the footer and the same length, so those are complete pages of empty months,
not cut ones. The container now waits for the end of the document before it
reads a page
([ADR 0026 amendment](adr/0026-collector-unit-coverage.md#amendment-2026-12-24-global-pass-reads-every-offered-month-twice-a-month)).

## GLOBAL PASS empty months are read as no rows (activity parser 1.2.0)

2026-10-04. The owner observed live (round 8, English display) that a month
with no statement shows its month select and no `Found N Result` line, no
pager and no table. Since #408 the collector calls such a month whole, so a
run including one registers `success`, but `global-pass-activity@1.1.0`
refused the page (`table cardinality drift`: it needs one activity table).
`global-pass-activity@1.2.0`
([ADR 0026 amendment](adr/0026-collector-unit-coverage.md#amendment-2026-10-04-global-pass-empty-months-are-read-as-no-rows)):

- **Rule.** Page 1 of the key's month (`activity-YYYY-MM.html`) with the doctype
  and one month select with one selected month (as before), and no `table`, no
  element of any tag with a pager class (`nablarch_paging`, `resultCountHeader`,
  `nablarch_currentPageNumber`, `nablarch_prevSubmit`, `nablarch_nextSubmit`),
  and no Found or pager text in either language (script, style and template text
  are not page text).
- **Result.** No observation and no warning: the carrier 1.1.0 already uses for
  a month table with no row and the legacy-shape parsers use for a stated empty
  set
  ([the skip-payment schedule's empty ledger](#myjcb-the-skip-payment-schedule-page-is-read-as-scheduled-payments-schedule-parser-010),
  Vpass). No zero amount is written. The parser emits no coverage claim on any
  page; `globalpass-activity`'s currentness is the read model's per-month rule
  over `ok` parse runs, under which the empty reading becomes the month's
  snapshot when it is the newest whole capture.
- **Unchanged.** Any other page without a table (a pager, a Found line or a
  pager class present, a later page, an unreadable pager or select) is
  refused with the 1.1.0 message; every page with a table gives byte-identical
  output to 1.1.0 (the fixture and 24 variants compared against `origin/main`).

Deploying rewrites nothing. The processor registers 1.2.0 at runtime (no
migration) and the repair lane adds a 1.2.0 job for every eligible artifact, so
the stored pages, including the two pages of fetch_run 989 that 1.1.0 refused
for a reason not stored, are re-read; an `ok` 1.2.0 run supersedes the 1.1.0
one. Importer-era zero-table pages that show no pager now parse `ok` with no
row; the 22 importer-era artifacts 1.1.0 refuses fall in 7 months none of which
has an `ok` capture with rows (read-only count, 2026-10-04), so no stored row is
hidden. Limits: the empty month was seen in English only; a page whose list
failed to load would look the same as the empty month, which the parser cannot
tell apart (a later capture with rows supersedes it); the read model's per-month
rule does not look at row counts, so a newer empty reading also hides an older
run's rows for the same month (pinned in
`packages/read-model/test/global-pass-snapshots.test.ts`); since 2026-10-08
`/api/meta` names such months (`globalPassEmptyMonths`) and the web app shows
them as a notice, without changing what is current
([ADR 0026 amendment](adr/0026-collector-unit-coverage.md#amendment-2026-10-08-global-pass-empty-months-that-supersede-rows-are-reported)).
Tests: `packages/parsers/test/global-pass-empty-month.test.ts`.

**Production result.** #474 merged on 2026-10-04 and was deployed the same
day (Deploy run 269, after the deploy-pipeline fixes #511 and #512); 1.2.0 is
registered in `parser_releases` at runtime. The repair lane queued a 1.2.0
job for each of the 72 eligible `globalpass-activity` artifacts (70
importer-era, 2 from fetch_run 989), and all 72 were terminal by 2026-10-05
05:00Z. Read-only aggregate queries:

- **48 importer-era pages with a table**: `ok` with warnings, 372
  transaction observations, the same pages and the same row count as 1.1.0.
  Each 1.1.0 `ok` run is superseded by its 1.2.0 run.
- **20 importer-era pages**: `ok` with no warning and no observation. They
  are the 20 zero-table pages of the
  [2026-09-08 investigation](#remaining-globalpass-shape-investigation-2026-09-08),
  so 20 of the 22 importer-era refusals were the observed empty month.
- **2 importer-era pages**: still `parser_rejected`, as under 1.0.0 and
  1.1.0. Which check refused them is not stored; the counts-only replay
  (`replay-diagnostics.ts globalpass-activity 2`,
  [operations](operations.md#replaying-a-parser-rejection)), which selects
  pages whose latest parse was refused, names it. By elimination they are the
  two captures the 2026-09-08 investigation found failing 1.0.0's
  unclassified-table guard; production does not show which 1.2.0 check
  refused them.
- **fetch_run 989** (English display, one page per selected month, both refused
  by 1.1.0): both pages are `ok` with no warning and no observation, so both
  were empty months. This is the first empty month a shared run has stored and
  the first production markup the 1.2.0 rule has met, and the cause of the 1.1.0
  refusal
  [below](#global-pass-the-first-shared-run-pages-were-refused-no-parser-release)
  is known without the replay.

In all, `global-pass-activity@1.2.0` has 70 `ok` runs (48 with rows, 22 empty
pages) and 2 `parser_rejected`. The 22 empty pages (20 importer-era, 2 from
run 989) fall in 7 months, which are now current empty snapshots in the read
model; none of those 7 months has an `ok` capture with rows (re-counted
2026-10-05, covering run 989's months as well as the 2026-10-04 count above),
so no stored row is hidden. Shared runs still have no transaction
observation: the only admitted run captured two empty months.

## GLOBAL PASS: the first shared-run pages were refused (no parser release)

2026-10-04. The first nightly GLOBAL PASS run after the page walk was
deployed (fetch_run 989, 2026-10-04 18:18Z) registered `success` with two
activity artifacts, one page per selected month (`activity-YYYY-MM.html`, no
`-pN` page), so for the first time a shared-run GLOBAL PASS page was admitted
to parsing. `global-pass-activity@1.1.0` refused both: two `error` parse runs
with `parser_rejected`, one attempt each in the incremental lane. Aggregate
queries only:

- **The parser reads the importer-era captures as before.** The repair lane
  re-read the 48 importer-era pages 1.0.0 had parsed, and 1.1.0 parses them
  `ok`; the 22 that 1.0.0 refused, 1.1.0 refuses too. So what 1.1.0 refuses
  is the collector's capture (`page.content()` through
  `sanitizeGlobalPassActivityHtml`), not a regression of 1.1.0. (1.2.0 then
  read 20 of the 22 as empty months;
  [above](#global-pass-empty-months-are-read-as-no-rows-activity-parser-120).)
- **Which check refused them is not stored.** `parse_runs.error` holds only
  the closed code `parser_rejected`.
- **The sanitizer keeps what the parser reads, on synthetic evidence.** The
  collector's synthetic page of either reviewed variant, carrying the
  parser's synthetic statement and the pager in its surveyed markup, parses
  after sanitizing exactly as the statement alone (a one-page month, a walked
  page 2, the pager in Japanese). One synthetic mismatch was known and was
  1.1.0's documented limit, not a sanitizer defect: a month the collector
  calls empty (no Found line, no pager, no table) was refused with the
  activity-table cardinality check, because zero-table pages stayed
  unsupported until the provider's explicit empty state was established
  ([below](#remaining-globalpass-shape-investigation-2026-09-08); 20 of the 22
  importer-era refusals were such pages). 1.2.0 reads it as no rows
  ([above](#global-pass-empty-months-are-read-as-no-rows-activity-parser-120));
  the contract test now expects that.

So either both stored pages are months the collector proved empty (the
1.1.0 limit above, which 1.2.0 lifts; a one-page month is also what an empty
month looks like)
or they differ from the synthetic contract in something only their R2 bytes
show, which this change did not read. The replay tells the two apart: an
empty month is `table_cardinality` with no table and no pager block in its
shape. That change changed no parser, collector or
sanitizer. The counts-only replay now covers GLOBAL PASS: each
rejection prints a closed code per throw site of `global-pass-activity` and
a `shape` line with booleans and counts of everything its admission checks
read ([operations](operations.md#replaying-a-parser-rejection)). The owner
runs

```sh
mise exec -- bun services/processor/scripts/replay-diagnostics.ts globalpass-activity 2
```

and shares the `category` and `shape` lines; the next change follows what
they report. Until then no shared-run GLOBAL PASS page has observations, and
the read model shows only the importer-era months. Tests:
`services/processor/test/global-pass-rejection.test.ts`,
`services/processor/test/parser-rejection.test.ts` (the selection),
`packages/parsers/test/global-pass-sanitized-contract.test.ts`.

Outcome (2026-10-05): `global-pass-activity@1.2.0` read both pages `ok` with
no warning and no observation, so both were empty months (the first case
above), and the replay was not needed for them. The run's two months are now
current empty snapshots; shared runs still have no transaction observation
([above](#global-pass-empty-months-are-read-as-no-rows-activity-parser-120)).

## GLOBAL PASS walked months and page-qualified external ids (activity parser 1.1.0)

2026-10-04. Production (fetch_run 903, 2026-09-29) stored both selected months'
pages and ended its account unit `failed` with `activity_pages_unwalked`: the
collector kept only page 1, so no GLOBAL PASS run has been parsed. The owner
then observed the pager live in English and Japanese
([source note](sources/prestia.md#global-pass-pager-and-page-walk-2026-10-04)),
and the collector now walks it
([ADR 0026 amendment](adr/0026-collector-unit-coverage.md#amendment-2026-10-04-global-pass-walks-every-page-of-a-month)):
page 1 of a month keeps `activity-YYYY-MM.html`, page N is
`activity-YYYY-MM-pN.html` (N 2..5 from the collector; the parser and the
registration descriptor accept 2..9), and a run is `success`, its unit
`complete` and its pages parse-eligible only when every selected month is
proven whole against the pager's stated total.

`global-pass-activity@1.1.0`:

- **Keys.** Accepts both key forms; the key's month must be the selected
  month (as before) and a page's pager (`div.nablarch_currentPageNumber`,
  `[p/Ppage]` or 「[p/Pページ]」) must name the key's page. A later page with no
  pager, a pager naming another page, or an unreadable pager fails the parse.
  `-p1` and two-digit pages are refused.
- **Identity.** Page 1 keeps every 1.0.0 output. A row on page N ≥ 2 names
  its page before the occurrence counter, as
  [Vpass 1.2.0](#vpass-page-qualified-external-ids-statement-parser-120) does:
  `global-pass:<fingerprint>:pN:<occurrence>`, raw locator
  `html:activity-page=N;activity-record=M`, `_kogane.identityOrigin`
  `all-provider-fields+page+occurrence`. Two identical rows on different
  pages are two ids; nothing else changes. The same cost as Vpass: a row that
  moves across a page boundary between captures changes its id.
- **Currentness.** The Transactions read ranked each activity key on its own,
  which would have kept a page a newer run no longer shows (a month that shrank
  to one page) current beside the new page 1 that shows its rows again.
  `GLOBAL_PASS_ACTIVITY_SNAPSHOT_CTES` (`packages/read-model/src/sql.ts`) now
  takes per (source, month) the newest run whose every page of the month has an
  active parse, and all its pages; with one page per month and run, which is
  every stored run, it selects exactly what the per-key ranking did
  (`packages/read-model/test/global-pass-snapshots.test.ts` compares a frozen
  copy on hand-built and random stores).
  `experiments/observation-pipeline-local` keeps the per-key ranking; it reads
  no walked month.

Deploying rewrites nothing. Maintenance registers the 1.1.0 release and job
creation adds 1.1.0 jobs for every eligible artifact the parser accepts: the
importer-era artifacts 1.0.0 already read are re-read with the same output (all
page-1 keys; a page whose pager names another page than 1 would now fail), and
no shared GLOBAL PASS run is eligible until the first `success` run after
deploy. No migration is needed.
Limits: no walked page has been stored or parsed; the parser reads only the
English table labels (the Japanese labels are recorded in the source note), so a
Japanese page would fail its parse; and whether the parser's table model fits
the production month page is shown only by the first parse (the 2026-09-08
investigation below found stored pages it refused). 1.1.0 refused the observed
empty month (no table); 1.2.0
[reads it as no rows](#global-pass-empty-months-are-read-as-no-rows-activity-parser-120).
Tests: `packages/parsers/test/global-pass-parser.test.ts`.

## MyJCB: the menu's schedule heading is an h3, and the bonus page is not a statement (statement parser 1.4.0)

2026-10-04. The owner's live survey of the MyJCB pages (round 9; shapes,
counts, fixed labels and booleans only) settles how positions 7 and 8 became
months
([ADR 0005's amendment (j)](adr/0005-myjcb-statement-state-from-page.md#amendment-2026-10-04-j-the-menus-schedule-heading-is-an-h3-and-the-bonus-page-is-known-by-its-h1)):

- **The menu's schedule heading is an `h3`.** The credit menu's headings are
  `h2` 「最新のご利用明細」, `h3` 「ボーナス#回払い・ショッピングスキップ払い」,
  `h2` 「過去の明細」, then guidance `h2`/`h3` after every link. The collector
  grouped links by the last `h2`, so 7 and 8 were months. It now groups by
  the last `h2` or `h3`; an unrecognised heading at either level before a
  link still stops the connection (`credit_menu_group_unrecognized`).
- **The bonus page is known by its h1.** Its h1 is
  「ボーナス#回払いご利用代金明細(未確定分)」 (# a digit), and one of its `h2`s
  has exactly the dated statement heading's form. The collector stores it as
  `credit-schedule-NN.html` (read by nothing) at a schedule position and at a
  month position alike, as it stores the skip page since amendment (h).
- **`myjcb-credit-statement-total@1.4.0`** parses a page whose h1 is the
  bonus or the skip-payment schedule heading `ok` with no observation and the
  closed warning `schedule_page_not_statement`, whatever its `h2`s say. Every
  other page reads as in 1.3.0. `myjcb-credit-ledger@1.2.2`,
  `myjcb-credit-past-month-balances@1.1.5` and
  `myjcb-canonical-evidence-boundary@1.1.5` change digest only (shared
  module); `myjcb-skip-payment-schedule@0.1.1` keeps its digest. No migration:
  the processor registers releases itself.
- **The empty-month page.** Positions 3–6 are one byte-identical page with
  h1 「カードご利用代金明細」, no `h2`, no ledger and the phrase
  「当該月の請求はございません」. It is read `unknown`, and the statement parser
  records `statement_total_not_confirmed` with no observation, under 1.3.0 and
  1.4.0 alike: a reason, never a zero total (INV05).

Production exposure, a limit: every stored `credit-detail-07.html` (the
bonus page, from the 12 runs 215–719 to the last run before this deploy) and
every `credit-detail-08.html` stored before amendment (h) was registered as a
month and parsed `ok` with no observation and `statement_total_not_confirmed`.
No total came from them (neither page has the `(確定分)` h1). Deploying
rewrites nothing; the repair lane re-parses the stored pages under 1.4.0, and
its `ok` run supersedes the 1.3.0 run of each and takes the publication
pointer (an `error` run would not have). The count of affected artifacts was
not taken. Tests: `services/collector-myjcb/test/parsers.test.ts`,
`services/collector-myjcb/test/credit-statement-state.test.ts`,
`packages/parsers/test/myjcb-statement.test.ts`.

## MyJCB: the first stored skip-payment page was refused (no parser release)

2026-10-02. The nightly MyJCB run of 2026-10-02 21:00Z (collection run 612,
fetch run 956), the first after amendment (h), succeeded with 19 artifacts,
and `myjcb-credit-statement-total@1.3.0` parsed all 10 statement pages
`ok`. It also registered the first `credit-schedule` artifact,
`credit-skip-payment-08.html` (the ショッピングスキップ払い page at a month
position), and `myjcb-skip-payment-schedule@0.1.1` refused it: one `error`
parse run with `parser_rejected`, one `failed` job, no `parse_issues` rows
([ADR 0005's amendment (i)](adr/0005-myjcb-statement-state-from-page.md#amendment-2026-10-02-i-the-first-stored-skip-payment-page-was-refused)).
Aggregate queries only:

- **The metadata is what the parser requires.** Key shape, state `unknown`
  and period equal to the key's `detailMonth-N`, in both the metadata
  projection and the artifact row; media type accepted; run `success` with
  no failure. The month-position and menu paths write the same entry.
- **The boundary passed before.** The parser's HTML boundary is the
  statement parser's, check for check, and the statement parser passed it on
  all 15 earlier position-8 pages (the same provider page, stored as a month
  before amendment (h)).
- **It is the empty page.** Its size is within 2 bytes of each of those 15
  pages, which the round-5 survey recorded as empty.

So one of the reader's structural checks refused the stored empty page, and
which one is in the R2 bytes, which this change did not read. No parser,
collector or extractor changed. The counts-only replay now covers MyJCB,
hands the parser the metadata projection the processor reads, and prints the
skip page's structure (counts, booleans, closed names); the owner runs it
([operations](operations.md#replaying-a-parser-rejection)), and the next
amendment changes the reader for the shape it reports. Until then no
`scheduled_payment` observation exists; the months are unaffected. Tests:
`services/processor/test/parser-rejection.test.ts`.

## MyJCB: one page at four positions, and the skip-payment page read as a month (collector, no parser release)

2026-09-29. The nightly MyJCB run of 2026-09-29 21:03Z (fetch run 908), the
first after the dated-heading fix below, read every month and parsed its
five ledgers, but `myjcb-credit-statement-total@1.3.0` failed on 4 of its
11 statement pages with `manifest_artifact_ambiguous` (12 `error` parse
runs, 7 pages `ok`)
([ADR 0005's amendment (h)](adr/0005-myjcb-statement-state-from-page.md#amendment-2026-09-29-h-a-stored-page-states-only-what-the-page-states)):

- **One page, four positions.** The 11 pages had 8 distinct digests:
  positions 3–6 are one object. The provider shows one page, with no
  heading, rows or month, at past positions without a bill: positions 2–6
  were one object in each of the 12 earlier runs that stored them, and
  position 2 left the group when a closed statement moved into it, while
  positions read later in the same run returned their own pages. The
  collector gave each copy its position's label as the period, so the
  shared manifest's entries for one object disagreed and the extractor
  refused, as ADR 0025 decided.
- **The collector now records what the page states.** An `unknown` page's
  manifest entry has no period (its position stays in the artifact key), so
  the copies state the same thing and parse. The same bytes read as two
  different states or periods (not observed) stop the connection with
  `credit_page_repeated` instead of being stored twice.
- **The skip-payment page was stored as a month.** No MyJCB
  `credit-schedule` or `credit-skip-payment` artifact has ever been
  registered: run 908 stored positions 7 and 8 as `credit-detail` months
  (read `unknown`, no rows), so `myjcb-skip-payment-schedule` had nothing
  to read. Why the menu reading gave them to the months is not known (the
  menu shape and the past-months flags were not read). A month position
  whose page carries the ショッピングスキップ払い h1 is now stored as
  `credit-skip-payment-NN.html` and listed as a schedule page, not a month.

No parser file changed. Stored runs are not rewritten; run 908's error
rows stay. The observation that settles the two open questions (whether the
repeated page is the no-bill page or the 「通信エラーが発生しました」 page, and
how the menu listed positions 7 and 8) is in the
[source note](sources/myjcb.md#同じ-page-を示す複数の-position-と月として読まれたスキップ払い-page2026-09-29adr-0005-の-amendment-h).
Tests: `services/collector-myjcb/test/credit-statement-state.test.ts`,
`services/processor/test/myjcb-shared-r2.test.ts`.

## GLOBAL PASS activity pages are English; the sanitizer accepts both languages (collector, no parser release)

2026-09-29. The refusal shape logged on the night of 2026-09-28 named the
expectation: every month was refused with `activity_heading_missing` on a
logged-in page with the month select and no login field. The owner's live
survey (labels only) found the pages in English, because the collector's
session is English: titled `Account Activities`, headed `Viewing Monthly
Account Activities` before a month is selected, with English table headers
and no 「ご利用明細」 or 「利用明細」. The sanitizer now takes either language's
name as the heading landmark, and admits exactly the two other differences the
survey found on the English month page: a relative download action and one
menu-toggle onclick, stored as `return false;`
([ADR 0026 amendment](adr/0026-collector-unit-coverage.md#amendment-2026-09-29-global-pass-activity-pages-in-english),
[source note](sources/prestia.md#global-pass-activity-pages-in-english-2026-09-29)).
Whether the stored capture matches the surveyed DOM elsewhere is shown only by
the next night's run. No parser changed: `global-pass-activity` already reads
the English headers.

## MyJCB: confirmed months stopped on a dated statement heading (statement parser 1.3.0)

2026-09-28. The nightly MyJCB run of 2026-09-28 21:01Z, the first after the
line-break fix below, stopped at credit position 1 with
`credit_statement_period`
([ADR 0005's amendment (g)](adr/0005-myjcb-statement-state-from-page.md#amendment-2026-09-28-g-the-statement-heading-may-carry-its-payment-day)):

- **The heading carries the payment day.** The owner's round-5 structure survey
  shows the confirmed page's `h2` as
  「YYYY年MM月DD日(曜)お支払い分のカードご利用明細」, and the bonus schedule
  page's `h2` in the same dated form. The collector and the statement parser
  read only 「YYYY年M月お支払い分のカードご利用明細」, so the page named no
  month, and position 1 has no past-months label to fall back on. Earlier pages
  show the undated form: the 24 `ok` parses of
  `myjcb-credit-statement-total@1.2.0` all passed that match.
- **Both forms are read** by one shared reading, `readMyJcbStatementHeading`
  (`packages/domain/src/myjcb-statement-heading.ts`): the undated form, and the
  dated form with one of 月火水木金土日 in ASCII parentheses, as the page's
  total label writes it. The day must exist in that month. Any other shape,
  full-width parentheses included, names no month, and a confirmed page stops as
  before. The collector records the month.
- **`myjcb-credit-statement-total@1.3.0`** also requires a dated heading's
  day to equal the total's payment date, and fails the parse otherwise. A
  page with the undated heading is recorded exactly as in 1.2.0.
- **`myjcb-credit-ledger@1.2.1`, `myjcb-credit-past-month-balances@1.1.4`
  and `myjcb-canonical-evidence-boundary@1.1.4`** change digest only: the
  four parsers share `packages/parsers/src/parsers/myjcb.ts`.

Deploying rewrites nothing. The next night's run records position 1 under
its payment month and goes on to the later months. The repair lane
re-parses the stored MyJCB artifacts under the new releases; ledgers,
past-month summaries and pages with the undated heading publish identical
observations, and a stored confirmed page with the dated heading, in a run
eligible for parsing, publishes its total when the heading's day is the
total's payment date (how many exist was not counted). Amendment (d)'s
unobserved path is still in the code. Tests:
`services/collector-myjcb/test/credit-statement-state.test.ts`,
`packages/parsers/test/myjcb-statement.test.ts`.

## Identity values: the one-time rewrite (migration 0063, no parser release)

2026-09-29. Migration 0063 applies the staged pairs of 0062: in the
importer's rows it replaces each staged `v1` value by its `v2` value in the
fetch unit keys, Vpass pins, source-account references, MoneyForward
`transaction_observations.source_account` and connection review keys,
appends a `rule` mapping revision pointing each collector source account of
a staged value at the importer-era entity, recreates the append-only guards
with their exact text and drops the staging table
([ADR 0030's amendment](adr/0030-identity-crosswalk.md#0063-as-implemented-2026-09-29)).
No parser, parse run, external id, amount or raw object changes. After it, a
MoneyForward month both producers captured is read once (the newer capture),
and the identity store resolves a source account by its natural key, so
re-identifying an importer parse reuses the importer's source account. The
owner's production counts before it: MoneyForward 4 pairs, Vpass 6, held 0.
Tests: `packages/storage-d1/test/identity-value-rewrite-migration.test.ts`,
`services/processor/test/moneyforward-producer-switch.test.ts`.

## Identity values: the crosswalk is retired and the one-time rewrite is staged (migration 0062, no parser release)

2026-09-28. The owner decided that the retired importer's `v1` identity
values (Vpass `vpass-card-v1-`, MoneyForward `moneyforward-account-v1-`) are
replaced once by the collectors' `v2` values in the stored rows, instead of
being joined by a crosswalk record
([ADR 0030's amendment](adr/0030-identity-crosswalk.md#amendment-2026-09-28-a-one-time-identity-value-rewrite-replaces-the-crosswalk)).
Migration 0062 adds the staging table `identity_value_rewrites`, stages the
MoneyForward pairs whose current transaction rows overlap one-to-one
(compared by the selected month, date, description, amount and occurrence,
since the external id carries the identity), validates every staged pair by
trigger, and drops the unused crosswalk table. No observation, parse run or
parser changes: the rewrite of the five identity columns, including
`transaction_observations.source_account` of the MoneyForward importer
parses, is migration 0063 (above). Until it applies a value read under
both identities is still two source accounts and two entities.
Tests: `packages/storage-d1/test/identity-value-rewrite-migration.test.ts`,
`services/processor/test/moneyforward-producer-switch.test.ts`.

## MyJCB: confirmed months stopped on a line break in the ledger header (schedule parser 0.1.1)

2026-09-28. Observed by the owner's agent in the stored MyJCB pages (round
5, structure and counts only, no values) and the collector's stop logs
([ADR 0005's amendment (f)](adr/0005-myjcb-statement-state-from-page.md#amendment-2026-09-28-f-ledger-labels-match-across-line-breaks)):

- **The nightly stop at position 1** (`ledger_parse`, sub-code
  `credit-ledger-headers`, three nights in a row) was the collector's own
  header match. Every stored confirmed page (8 distinct pages) shows its
  third head cell as `今回の<br class="pc-none">お支払い金額`; the collector's
  text joins nodes with a space, so the header read 「今回の お支払い金額」
  and never contained 「今回のお支払い金額」. The collector now compares
  labels with all whitespace removed, as the shared page reading already
  did. Cell values are read as before.
- **Correction of the entry below on the usage header.** No stored `(確定分)`
  page has a 「ご利用金額」 head. The 11 「ご利用金額」 counted on that page are
  the labels of its rows' expanded `item-more` lists, and the 0
  「今回のお支払い金額」 is the `br` splitting the head label. The pages really
  show: h1 「カードご利用代金明細(確定分)」, a three-cell head 「ご利用日」 /
  「ご利用先など」+「支払区分」 (two `span.row`) / `今回の<br>お支払い金額`,
  rows of four cells (date, the two-line middle cell, amount, a toggle button),
  each with an `item-more`. The variant the 1.2.0 releases accept is unobserved;
  their code is kept (removing it would re-release all four MyJCB parsers for no
  observation change) and nothing in production took it.
- **Empty schedule pages.** The stored skip-payment page (position 8) and
  ボーナス払い page (position 7) show one `detail-list-01`, a three-cell head
  and one `content` row: one `item-cell` with one `div.cell.w-100per`
  「ご利用明細はございません。」, no `item-more`. The bonus page's h1 is
  「ボーナス#回払いご利用代金明細(未確定分)」 (# one digit) and its head
  「ご利用日」 / 「ご利用先など」+「支払区分」 / 「ご利用金額」; it stays unread
  (`credit-schedule-07.html`, never observed with rows).
  `myjcb-skip-payment-schedule@0.1.1` reads a ledger as empty only when that
  row is its one `content` row, with exactly that shape and label; beside
  real rows it is refused (`schedule_row_shape_unobserved`). Every
  observation is as in 0.1.0. 0.1.0 is registered in `parser_releases`
  with no parse run, so the change is a new version (migration 0028).

Deploying rewrites nothing. The next night's run stores the confirmed months
and the schedule pages it stopped before. Tests:
`services/collector-myjcb/test/credit-statement-state.test.ts`,
`packages/parsers/test/myjcb-statement.test.ts`,
`packages/parsers/test/myjcb-skip-payment-schedule.test.ts`.

## No stored object carries the `[redacted:name]` marker

2026-09-28, read-only counts by the owner's agent. No artifact was stored
between #333's merge (2026-09-27 18:21Z) and #340's (20:06Z): no artifact was
fetched from 17:00Z to 21:00Z that day. The 13 SBI Shinsei and SBI Securities
objects stored after 21:00Z carry no `[redacted:…]` marker, and the SBI Shinsei
balance summary keeps its three customer-name keys as #340 intends. The recorded
transform steps agree: `myjcb-sanitizer` and `sbi-shinsei-token-sanitizer` have
`redacted` steps at v1 and v3 only, none at v2 (the #333 step). So no stored
object carries the marker, and ADR 0029 amendment 2's rule for objects written
under v2 applies to none
([ADR 0029](adr/0029-data-classification-and-unkeyed-identity.md#amendment-2-2026-09-27-person-names-are-kept-in-stored-evidence)).

## MyJCB: the skip-payment schedule page is read as scheduled payments (schedule parser 0.1.0)

2026-09-27. The owner chose to read the ショッピングスキップ払い schedule
page as a dataset of its own, and only that page, because it is the only
schedule page observed with rows
([ADR 0005's amendment (e)](adr/0005-myjcb-statement-state-from-page.md#amendment-2026-09-27-e-the-skip-payment-schedule-page-is-read-as-scheduled-payments)).
The collector stores a schedule page whose one h1 is
「ショッピングスキップ払いご利用明細(未確定分)」 as
`credit-skip-payment-NN.html`; registration gives only that name the dataset
`credit-schedule`; every other schedule page, the ボーナス払い page included,
is still `credit-schedule-NN.html`, with no dataset and read by nothing.

`myjcb-skip-payment-schedule@0.1.0` reads the shape the round-4 survey
recorded: the page's as-of heading, and one `detail-list-01` ledger whose head
is exactly the three cells 「ご利用日」 / 「ご利用先など」+「お支払日」 on two
lines / 「今後のお支払い金額」. The survey did not record the body cells, so a
row is read only when it mirrors the head (three cells, the middle one two
lines: merchant text, then payment date). Each row becomes a
`scheduled_payment` observation in `scheduled_payment_observations`
(migration 0061): usage date, payment date (`due_date`), the future payment
amount as exact decimal text, the merchant text, the page's as-of date and,
in `extra_json`, the first payment month the page names. Every other shape
refuses the page with one closed code from
`SKIP_PAYMENT_SCHEDULE_PARSER_CODES`; an empty ledger is zero rows.

The kind is not a transaction or a balance: no purchase recognition,
settlement matching or transaction or balance read sees a scheduled payment,
so nothing is counted twice (the reported state on a date only lists the
rows, adding nothing). It is declared outside the parser
contract's `types.ts` so that no deployed parser's digest changes. Limits:
the rows' meaning beyond "a payment still due" is not confirmed; the only
read that shows them is the reported state on a date, which lists them
unmatched and unadded
([ADR 0019](adr/0019-dated-reported-state.md#scheduled-payments-amendment--2026-11-21));
skip pages stored before this change keep the old name and
stay unread; release adoption does not compare this table. Tests:
`packages/parsers/test/myjcb-skip-payment-schedule.test.ts`,
`services/collector-myjcb/test/parsers.test.ts`,
`credit-statement-state.test.ts`, `scripts/artifact-datasets.test.ts`,
`services/processor/test/myjcb-shared-r2.test.ts`,
`parser-rejection.test.ts`.

## MyJCB 「カード情報」 and Vpass debit accounts (no parser release)

Observed on 2026-09-27 (round 4) by the owner's agent, structure and counts only
([ADR 0032 amendment](adr/0032-provider-stated-debit-accounts.md#amendment-2026-09-27-the-observed-shapes)):

- **MyJCB.** The statement page has no 「カード・お振替情報」 heading. The debit
  account is under `h3.hdg-H3` 「カード情報」, after the ledger, in a
  `table.table-data` of th/td rows: カード名称, カード発行会社, 金融機関名 (a
  bank name), 支店名 (a branch name; no branch code), 科目・口座番号 (the
  account type, a space, the **first** four digits and three `*`), 口座名義 (a
  partly masked holder name). The same table is on the ショッピングスキップ払い
  page, and in the stored redacted `credit-detail-NN.html` pages with the same
  value shapes (three stored captures of one page have identical digests).
- **Vpass.** None of `web_meisai_top/v1`, `dropdownlist_init/v1`,
  `meisai_ans/v1` or `xt_seikyu/v1` carries a bank, branch or debit-account
  field, for any of seven cards across both bean families. The only
  account-looking keys, `webMeisaiTopK3Vo.accountNo` (fully masked) and
  `webMeisaiTopK3Vo.accountOvly`, are card-side identifiers.

What changes: no parser. A processor lane reads the MyJCB table from the
stored pages into `card_debit_account_statement` (migration 0060) and the
settlement sweep attaches what it says to MyJCB candidates as evidence
([card settlements](card-settlements.md#provider-stated-debit-accounts)). The
holder name and card name are never read. **Kept as limits:** Vpass has no
reader; branch names are not compared; the relation between the mask length
and a bank's account-number length is not checked.

## MyJCB menu groups: schedule pages are not months (collector, no parser release)

2026-09-27. The second structure-only survey of the day (round 4, counts and
shapes only) read the credit menu: nine 「明細を見る」 links, all
`detail.html?detailMonth=N`, in DOM order 0, 1, 7, 8, 2, 3, 4, 5, 6, each in
a card box under an `h2`. Positions 0 and 1 are under 「最新のご利用明細」,
2 to 6 under 「過去の明細」, and 7 and 8 under
「ボーナス#回払い・ショッピングスキップ払い」 (`#` a digit the survey did not
record). Position 8 is the ショッピングスキップ払い schedule (h1
「ショッピングスキップ払いご利用明細(未確定分)」, the third ledger header over
two rows); position 7, the bonus schedule, has not been seen with rows.

With the previous collector a skip page with rows was stored unread and kept
the unit `partial`, so the run registered `partial`, was `not_eligible`, and
no MyJCB month was parsed while a skip payment was outstanding. The collector
now reads the menu's headings
([ADR 0005's amendment (c)](adr/0005-myjcb-statement-state-from-page.md#amendment-2026-09-27-c-the-menus-schedule-pages-are-not-months),
[source note](sources/myjcb.md)): the months are the positions under the two
month headings (and the past-months response's), and the schedule positions
are stored as `credit-schedule-NN.html` evidence, recorded in the manifest
(`schedulePages`, `schedulePageCount`), outside the unit's coverage and read
by no parser. A menu heading that is not one of the three observed ones stops
the connection before its first month (`credit_menu_group_unrecognized`).

No parser changes and nothing stored is rewritten. What the schedule rows mean
is not confirmed; reading the ショッピングスキップ払い page as its own dataset
is left for a later change, for pages observed with rows. Tests:
`services/collector-myjcb/test/parsers.test.ts`,
`credit-statement-state.test.ts`, `shared-collection.test.ts`, and
`services/processor/test/myjcb-shared-r2.test.ts`.

## MyJCB: a confirmed page under the usage header (ledger and statement parsers 1.2.0)

Corrected on 2026-09-28
([above](#myjcb-confirmed-months-stopped-on-a-line-break-in-the-ledger-header-schedule-parser-011)):
the observation below was a string-matching artifact. No stored confirmed page
has the usage header; the code described here is kept, unobserved.

2026-09-27. A position-1 page an earlier run stored carries the `(確定分)`
heading over the unconfirmed ledger header (「ご利用日 / ご利用先など / 支払区分
/ ご利用金額」; 「今回のお支払い金額」 0 times), while the live page of the same
position showed the confirmed header the same day. Until now such a page was a
`conflict`: the collector stopped the connection at that month and the statement
parser failed it. The owner chose to accept it only when the page proves it
([ADR 0005 amendment (d)](adr/0005-myjcb-statement-state-from-page.md#amendment-2026-09-27-d-a-confirmed-page-under-the-usage-header-proven-by-the-page)).
The proof has two parts. Every row's combined 「ご利用先など／支払区分」 cell
must be one single payment by recognition's own grammar (`myjcbSinglePayment`).
The exact sum of the row amounts (`sumQuantities`) must equal the page's
「…お支払い金額合計」. All rows must be in the first `detail-list-01`, the one
ledger the collector stores. Otherwise the page stays a conflict. The log names
one closed reason: `usage_header_rows_outside_first_ledger`,
`usage_header_payment_type_unproven`, `usage_header_total_missing` or
`usage_header_total_mismatch`.

- **Collector.** A proven page is `confirmed`. Its ledger stores the header
  the page shows and a confirmed page's expanded labels.
- **`myjcb-credit-ledger@1.2.0`.** A `confirmed` ledger under the usage
  header records its amount as the usage amount (`amountBasis`
  `confirmed-usage`, `usageAmountText`) and no `paymentAmountText`.
  Recognition therefore excludes such rows (`payment_split_unknown`), and
  matching never compares them. Every other ledger parses as in 1.1.2.
- **`myjcb-credit-statement-total@1.2.0`.** A proven page publishes its
  total with `statementStateBasis: "page-heading-usage-total-proof"` and
  `ledgerAmountLabel: "ご利用金額"`. Every other page is recorded exactly as
  in 1.1.0.
- **`myjcb-credit-past-month-balances@1.1.3` and
  `myjcb-canonical-evidence-boundary@1.1.3`.** These change digest only. The
  MyJCB cell grammars moved to `packages/domain/src/myjcb-amounts.ts`, which
  the shared module now imports.

Deploying rewrites nothing. The repair lane re-parses the stored MyJCB artifacts
under the new releases. Ledgers and pages under the confirmed header publish
identical observations. A stored closed page under the usage header, in a run
eligible for parsing, publishes its total when it proves it. How many do was not
surveyed. The cause of the 2026-09-25/26 stops is likely this page shape, not
confirmed. Why the label changes between nights is unknown. Tests:
`services/collector-myjcb/test/credit-statement-state.test.ts`,
`packages/parsers/test/myjcb-statement.test.ts`,
`services/processor/test/card-purchase-parser-shapes.test.ts`.

## Person names kept in stored captures (collectors, no parser release)

Decided on 2026-09-27 by the owner
([ADR 0029's amendment 2](adr/0029-data-classification-and-unkeyed-identity.md#amendment-2-2026-09-27-person-names-are-kept-in-stored-evidence)),
the same day as the entry below: person names may be stored as the provider
shows them. The collectors no longer replace them; each capture's manifest
entry no longer carries `redactedFieldCount`, and the sanitizing steps are
`sbi-shinsei-token-sanitizer` v3 and `myjcb-sanitizer` v3. No parser reads
either field, so no parser releases and no observation changes. **Kept as a
fact, not rewritten:** captures written between the two changes carry
`[redacted:name]` (append-only; the names were never retained).

## Person names removed from stored captures (collectors, withdrawn the same day)

Observed on 2026-09-27 by the owner's agent in stored objects, reporting key
names, types and match results only
([ADR 0029's amendment](adr/0029-data-classification-and-unkeyed-identity.md#amendment-2026-09-27-names-are-removed-from-stored-evidence)):

- SBI Shinsei `balance-summary-and-stage` captures carry the account holder's
  name in three fields of `responseParam.summary.responseParam`.
- MyJCB confirmed statement pages carry a partially masked account holder
  name in the 口座名義 row of the 「カード情報」 table.

What changed then ([#333](https://github.com/risu729/kogane/pull/333)): the
collectors replaced those values with `[redacted:name]` before anything was
written, and each capture's manifest entry counted the replacements
(`redactedFieldCount`). Withdrawn by the entry above.

## SBI Shinsei board time ends in letters (board parser 1.0.2)

Observed on 2026-09-27 by the owner's agent (structure and counts only,
[ADR 0028 amendment](adr/0028-sbi-shinsei-observed-capture-shapes.md#amendment-2026-09-27-the-two-trailing-characters-are-letters-parser-102)):

- **Replay diagnostics after 1.0.1.** `sbi-shinsei-exchange-rate`: 17 boards
  selected, 17 refused, all with "provider timestamp format is not
  recognized"; 33 `error` and 0 `ok` parse runs of the parser; all 17 are
  importer-era captures. `sbi-shinsei-top-balances-and-activity`: 0 selected
  (54 `error`, 29 `ok` and 29 published parse runs; no artifact still failing),
  so 0.1.2 resolved the activity refusals.
- **The stored `transactionTime`** is `dddd/dd/dd dd:dd:dd aa`: 22 characters,
  a time with seconds, a space and two letters. The entry below wrote it as
  `NNNN/NN/NN NN:NN:NN NN`, and 1.0.1 read each `N` as a digit; it matched no
  stored board.
- **Screens.** The logged-in top shows 5 currencies (mid rate only); the FX
  savings page and the public rate page show 13 (USD, EUR, CAD, AUD, GBP, NZD,
  SGD, HKD, ZAR, NOK, CNY, TRY, BRL). Their times are minute precision with no
  trailing letters. CHF and JPY are on no screen; no per-100 unit is shown, and
  the public pages state fees and rates per 1 base currency unit, in yen.

1.0.2 matches the letter shape exactly (either case) and refuses the digit
form again; migration 0059 moves the board's policy row to 1.0.2, and the
repair lane re-parses the stored boards after deploy. The letters' meaning,
the owner's tier and the board's own time stay unknown; no FX price is
admitted.

## GLOBAL PASS refusals log a counts-only shape (collector, no parser release)

2026-09-28. The GLOBAL PASS collector has stored no page for seven nights:
since 2026-09-27 every month is refused with
`globalpass_html_contract_invalid`, a code seventeen sanitizer checks share.
With the owner's approval, a refusal now logs which expectation failed and a
counts-only shape of the refused page in the `artifact-write` diagnostic line
(closed codes, booleans and counts; no text), and the manifest's failure entry
carries the expectation as `expectationCode`
([ADR 0026 amendment](adr/0026-collector-unit-coverage.md#amendment-2026-09-28-global-pass-sanitizer-refusals-log-a-counts-only-shape),
[source note](sources/prestia.md#global-pass-refusal-shape-diagnostic-2026-09-28)).
No check changed, so the pages are refused as before; which expectation
refuses them has not been observed yet. No parser changed.

## GLOBAL PASS activity pages paginate; the collector keeps page 1 (collector, no parser release)

Observed on 2026-09-27 by the owner's agent on the live Account Activities
screen, structure and counts only
([ADR 0026 amendment](adr/0026-collector-unit-coverage.md#amendment-2026-09-27-global-pass-pagination-observed-sanitizer-refusals-get-closed-codes),
[source note](sources/prestia.md#global-pass-activity-pages-and-refusals-2026-09-27)):
a month with more than ten statements shows `Found N Result [p/Ppage] Back Next`
with ten statement blocks per page; five of 15 months had two pages. The
collector sends one `page.content()` per month and follows no Next link, so for
such a month it can store page 1 only. It now marks that month
`activity_pages_unwalked` and the run `partial`. No parser changed:
`global-pass-activity` reads no pager and would take page 1 as the month, but it
sees no shared GLOBAL PASS run, whose unit stays `partial`. Separately, in each
of the seven nightly runs before 2026-09-27 both months were refused by the
sanitizer; the refusal is now recorded as one of four closed codes, and which
one it is has not been observed yet. A stored capture stating 16 results with 16
rows and no pager is not reconciled with the live behaviour. (Superseded on
2026-10-04: the collector walks every page;
[above](#global-pass-walked-months-and-page-qualified-external-ids-activity-parser-110).)

## Vpass stated-total fields on the live site (collector, no parser release)

Observed on 2026-09-27 by the owner's agent on the live web statement page
for all seven cards, reporting field names and JSON types only
([ADR 0023's note](adr/0023-vpass-collector-card-binding.md#note-2026-09-27-both-stated-total-fields-are-on-the-live-site),
[field table](vpass-android-api.md#statement-response-fields-live-2026-09-27)):

- Five cards answer with `WebMeisaiCommonDisplayServiceBean` and
  `WebMeisaiTopDisplayServiceBean`; `webMeisaiTopK3Vo.allCnt` is present and
  a JSON string.
- Two cards answer with `CustomizedMeisaiAnsDisplayServiceBean`; `total` is
  present and a JSON number.

What changes: nothing in any parser. The collector's month check already read
a digit-string `allCnt`; it, the Worker's walk and both Node clients now share
one exact reader, and the synthetic fixtures state `allCnt` as a string and
`total` as a number. **Unknown, kept as limits:** the meaning and type of
`pageNo`, `lastPage`, `rowCnt`, `limitCnt`, `dispCnt`, `prevPageRow` and
`responseCnt`, which the walk therefore does not read; the type and meaning
of `nextPageRow`, which the walk compares with `allCnt` and sends back as the
next page's cursor, as it did before; and whether any live month logs
`stated_total_unverified` or `stated_total_mismatch`, which the next
collection's persist diagnostic shows.

## Vpass finalized header rows and `allCnt` (2026-11-19)

The owner's counts-only read of one natural collector run (2026-11-18 21:00
UTC, 7 of 7 cards): its `vpass-statement-count-shapes` and
`vpass-shared-collection` lines, and a bounded projection over its stored
pages inside the Cloudflare API sandbox that returned only per-month count
differences and row-kind counts (no amount, text, month or identifier):

- Customized months already met their `total`.
- Every finalized page (30 months across the 7 cards) carried exactly one `45`
  and one `4C` row, and in all 30 months `allCnt` equalled the number of
  `4K/002`, `4K/005` and `4K/007` rows. 3 months had `4K/002` rows.
- `allCnt` was stable across pages, and every month was one page.

What changes, on the owner's decision D1 (pending until the PR merges): the
collector's month check leaves a finalized page's `45` and `4C` rows out of
the count it compares with `allCnt`, and nothing in any parser
([ADR 0023's 2026-11-19 amendment](adr/0023-vpass-collector-card-binding.md#amendment-2026-11-19-a-finalized-pages-45-and-4c-header-rows-are-not-counted)).
Before it, every finalized month was `stated_total_mismatch` and every card
run `partial`, so no new statement page was parsed. **Unknown, kept as
limits:** what the header rows mean beyond not being counted by `allCnt`,
and whether a multi-page finalized month repeats them on later pages (no
observed month had a second page).

## SBI Shinsei stored-capture shapes (activity parser 0.1.2, board parser 1.0.1)

Observed on 2026-09-27 by the owner's local agent replaying stored captures
through the deployed parsers, reporting structure and counts only
([ADR 0028](adr/0028-sbi-shinsei-observed-capture-shapes.md)):

- `top-accounts-balance-and-activity` (two captures, one from the importer
  era, one recent): the key sets match `sbi-shinsei-top-balances-and-activity`
  0.1.1's exactly; `activity.responseParam.fromDate` is present as
  `YYYY/MM/DD` and `toDate` is an empty string; `activityDetails` has 10 rows
  in both. 0.1.1 throws `incomplete activity window`, which is the whole cause
  of its 29 `parser_rejected` runs.
- `exchange-rate`: 67 rows under
  `responseParam.exchangeRateInformation.responseParam.exchangeRates`, each
  `{currency, customerCategory, buyRate, sellRate, midRate}`: 13 currencies ×
  5 `customerCategory` tiers, CHF in one row, JPY in one row.
  `transactionTime` is 22 characters, `NNNN/NN/NN NN:NN:NN NN`. 1.0.0 rejects
  the board: the time form is not recognised, a currency repeats (the tiers),
  and a JPY row is present.

What the releases do, and what they leave unknown:

- **0.1.2** reads an empty `toDate` beside a stated `fromDate` as an end the
  provider did not state. The start still bounds every posting date; no end
  is checked or invented; every observation of the activity block carries
  `_kogane.activityWindowEnd: "not-stated"`. Slash dates were already read.
- **1.0.1** keeps each tier as its own observations (identity
  `(currency, customerCategory)`, the claim expecting rows × 3 over all
  tiers), skips a JPY row with an `info` `row_unreadable` issue of impact
  `none`, and for a `transactionTime` of the observed 22-character shape
  (digits and separators only, which no stored board has: see 1.0.2 above;
  any other unrecognised form still fails)
  writes no provider time,
  marks `_kogane.providerTimeBasis: "unrecognized"` and records one `info`
  `unknown_fields_preserved` issue without the value. Readers use the fetch
  instant, marked as the collector's.
- **Unknown, kept as reasons:** the window's end, the meaning of the two
  trailing characters (so the board's own time), which tier applies to the
  owner, and each currency's quote basis. The price rule promoted no board row
  until an admission named the currency, its tier and its basis (ADR 0020
  amendment); since ADR 0031 the tier is the stage category the same run's
  balance summary states, for the 13 currencies the provider's pages quote
  per 1 unit, and the stage is kept as a valuation-kind observation with no
  amount (account `sbi-shinsei:customer`, metric
  `provider_customer_category`, currency `XXX`).

Deploying the parsers is enough to re-parse: the repair lane's cyclic scan
creates a job per stored artifact for the new (parser, version) pair and drains
them at its budget, and a replay plan per dataset does the same at once. The
board's policy row pinned its parser version exactly until CORE 0187, so
migration 0056 moves it to 1.0.1; the activity dataset's row pins none. The
earlier frozen coverage-contract outputs are unchanged, and new cases freeze the
observed shapes on synthetic fixtures
(`sbi-shinsei-parser-boundaries/top-accounts-balance-and-activity-window-end-not-stated.json`,
`sbi-shinsei-parser-boundaries/exchange-rate-observed-board.json`). Whether
every stored capture passes the checks after the first one is known only once
the new version's jobs have run.

## MoneyForward v2 account identity (monthly parser 2.0.3, boundary parser 1.0.2)

Both MoneyForward parsers take the account from the artifact's unit key. They
accepted only the retired importer's `moneyforward-account-v1-<64 hex>`; they
now also accept the collector's `moneyforward-account-v2-<64 hex>`, the
unkeyed digest of the same account/service tuple
([ADR 0029](adr/0029-data-classification-and-unkeyed-identity.md)). Nothing
else changed, so every stored v1 artifact parses as before, positional
`account-NN` units stay `parser_rejected`, and the new versions' jobs only
repeat the old ones' outcome for stored artifacts. A v1 and a v2 identity are
different source accounts: a month captured under both is listed under both
([identity operations](identity-operations.md#moneyforward-collector-runs-carry-the-account-identity)).

## MoneyForward description-template repair (monthly parser 2.0.2)

Read-only, size/SHA-256-verified inspection of an affected monthly artifact
found plain text tooltip cells containing the provider's quoted-string
concatenation template, not script child elements. Earlier parsers recognized
that template for signed amounts but copied description cells literally. An
in-memory replay of the affected artifact with 2.0.2 emitted 69 observations,
normalized all 69 descriptions, and recovered the user-reported merchant label
without printing financial bodies.

Version 2.0.2 recognizes only the exact quote/plus envelope and at most 16
quoted string literals, with explicitly supported escapes and a 5,000-character
field bound. It never evaluates JavaScript; calls, variables, interpolation,
malformed escapes, and dynamic expressions are rejected. Ordinary merchant `+`
characters remain unchanged. `extra.cells[0]` retains the captured description
text, and `extra._kogane.descriptionEncoding` records whether static
concatenation was decoded. Raw evidence is not changed.

Deploying the parser alone does not repair stored observations. After
deployment, run bounded private observation sweeps through a complete discovery
cycle and drain the new `moneyforward-monthly-transactions@2.0.2` jobs.
Successful reparses supersede the previous version through the existing
publication mechanism; historical parses and their raw provenance remain
accessible. Unsupported legacy account metadata still fails closed and must not
be treated as repaired merely because the new version was deployed. Verify
current descriptions and the new version's job outcomes after catch-up, without
logging provider values.

## Vpass page-qualified external ids (statement parser 1.2.0)

`vpass-statement-page@1.1.0` built a transaction's external id from the
sanitized row's fingerprint (with card, statement month and family) and an
occurrence counter that restarted on every page artifact. One card-month
snapshot spans several artifacts (`top-000`, `answer-001`, ... for the
customized family; `top-000`, `top-001`, ... for the web family), so two
byte-identical provider rows on different pages, such as two equal transit
fares on one day, both had occurrence 0 and one external id. The Transactions
page does not group Vpass rows by id and listed both, but every consumer keyed
on the id saw one row: current card usage kept only the later observation, so
one purchase could never be recognised, and reconciliation stage A proposed
the two purchases as one provider row observed twice.

Version 1.2.0 inserts the artifact-key page name before the counter on every
page after the first: `vpass:<card>:<month>:<family>:<fingerprint>:answer-001:0`
instead of `...:<fingerprint>:0`. The first page keeps the 1.1.0 id, and its
observations are unchanged in every field, so every single-page month and every
first-page row keeps its id. A later-page row keeps its fingerprint and changes
only `externalId` and `_kogane.identityOrigin`, which reads
`sanitized-row+card+month+family+page+occurrence` instead of
`sanitized-row+card+month+family+occurrence`. No other field changes.

Two alternatives were rejected. Counting occurrences over the whole card-month
snapshot would make ids independent of pagination, but a parser sees exactly
one artifact (see [the parser contract](#the-parser-contract)) and cannot count
rows on other pages. Qualifying every page, the first included, is no more
unique than this rule and would change every Vpass id (every id of a multi-page
month, even if single-page months were exempted).

The rule has one cost, and it is the same for any per-page rule. An id that
names its page moves with the page: when rows are added or removed before a
row between two captures and the provider moves it across a page boundary, the
newer capture gives it a different id, where 1.1.0 kept the id of a row with no
identical twin. A key-based consumer then sees one key end and another begin;
no row is lost or merged. A row that stays on the first page is unaffected.

Effect on what keys on the id:

| Consumer                                                                           | Keys on                                                                                                   | Effect of 1.2.0                                                                                                                                                                                                                                                                                                                     |
| ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Transactions page (`listTransactions`)                                             | Observation id; Vpass rows are never grouped by external id                                               | Same rows. A later-page row shows its new external id.                                                                                                                                                                                                                                                                              |
| Current card usage (`currentCardUsageSql`)                                         | Recognition key, `json_array(source_id, producer_id, external_id_namespace, source_account, external_id)` | Identical rows on different pages of one capture are two keys and two current rows ([read model](read-model.md#card-snapshot-currentness-and-current-card-usage)).                                                                                                                                                                  |
| Card purchase recognition (migration 0047, `packages/domain/src/card-purchase.ts`) | Event id and key holder, from the recognition key                                                         | The lane has been on in production since 2026-09-24. An event recognised from a later-page row of a 1.1.0 parse loses its row when the re-parse publishes, is retired like any row no longer displayed, and the 1.2.0 key is recognised as a new event; that purchase is not counted twice. First-page keys stay with their events. |
| Reconciliation stage A (`services/processor/src/reconciliation-job.ts`, live)      | Equal external id inside one source account and statement period                                          | Identical rows on different pages of one capture are no longer proposed as `provider_same`. The same row in two captures is still proposed when it is on the first page in both, or on the same later page in both.                                                                                                                 |
| Reconciliation stage B                                                             | Status, account, statement period, date and amount; not the external id                                   | No change in what is proposed.                                                                                                                                                                                                                                                                                                      |

Existing proposals are untouched. A `reconciliation_proposals` row names the
observations and the parse runs they were read in
(`transaction:<id>@parse_run:<n>`), never an external id, and its digest covers
those references. The 1.1.0 observations it names stay readable as superseded
history, and so does any decision on it. As with any version bump, the re-parse
gives every Vpass row a new observation under a new parse run, and the next
sweeps write new proposals for those; that follows from the version bump and
would happen with unchanged ids too.

Deploying the parser rewrites nothing already stored, and no adoption decision
is needed. On the next sweeps, maintenance registers the
`vpass-statement-page@1.2.0` release, and because `(artifact, parser, version)`
is new, job creation adds 1.2.0 jobs by itself: the incremental lane for runs
sealed after the deploy, and the repair lane's cyclic scan for every eligible
historical artifact the parser accepts. The repair lane scans 100 artifact ids
and executes at most 28 jobs per five-minute tick, shared by every source: 336
artifacts an hour, so the 3,133 artifacts still at 1.1.0 on 2026-09-24 drain in
roughly 9 to 10 hours with no operator action, where the 4 jobs a tick this
release shipped with would have needed about 65 hours
([observation lanes](observation-lanes.md#repair-budget-and-drain-rate)). The
identity sweep takes a re-parse on the tick that publishes it unless its
200-observation cap or an older backlog defers it a tick. A 1.2.0 job
is a normal run: its successful parse supersedes the artifact's 1.1.0 run and
moves the publication pointer in the same transaction
([publication gate](publication-gate.md)). To drain sooner, run a bounded replay
([observation lanes](observation-lanes.md#bounded-operator-replay)); its
re-parses are identified from the identity slots the incremental lane leaves
unused, so they can reach the account views a few ticks after they publish:

```sh
mise run //services/processor:ops replay plan '{"source":"vpass","dataset":"statement-page","parser":"vpass-statement-page","version":"1.2.0","reason":"Vpass page-qualified external ids"}'
mise run //services/processor:ops replay start '{"planId":<id>}'
mise run //services/processor:ops sweep replay 20
```

The public `POST /api/ops/v1/replays` with the deployed parser's release does
the same.

During the drain a snapshot may mix versions, because currentness needs an
active parse of every page of any version: a later page still at 1.1.0 keeps its
old id, and can still share a key with the first page, until its own re-parse
publishes. A mix adds no collision 1.1.0 did not already have, because a 1.1.0
id never carries a page segment and a 1.2.0 later-page id always does. After
catch-up, verify with counts only (no provider values): `replay inspect` on the
plan shows no pending or running 1.2.0 job of the scope in any lane
(`scopeJobs`), and a new plan for the same scope (cancelled without starting)
reports in `already_parsed` how many of its `estimated_artifacts` publish 1.2.0.
A failed 1.2.0 job supersedes nothing: its artifact keeps publishing the run it
had, with 1.1.0 ids, so every `failed` count there needs a look.
`packages/parsers/test/vpass-page-identity.test.ts` pins the unchanged
first-page ids and the new later-page ids for both families.

## MyJCB export links and the third ledger header (collector, no parser release)

2026-09-27. A structure-only survey of one connection's live credit pages
(counts, header labels and link shapes, no values) found three things the
collector read wrongly or not at all
([ADR 0005's amendment (b)](adr/0005-myjcb-statement-state-from-page.md#amendment-2026-09-27-b-export-links-the-third-ledger-header-and-the-stop-page),
[source note](sources/myjcb.md)).

- Confirmed months link their PDF, CSV and OFX exports with relative hrefs.
  The collector resolved them against the origin alone and never matched one,
  so every stored run recorded no export; "the surveyed connection offers no
  export links" in the entry below was that bug. The collector now resolves
  links against the detail page's URL and records the offered kinds in the
  manifest. It does not fetch them: the shared bucket refuses the export
  datasets.
- Position 8 shows a third ledger header,
  `ご利用日 / ご利用先など お支払日 / 今後のお支払い金額` (three cells), over
  an empty ledger. A second look the same day found that positions 7 and 8
  are not months: the menu groups them under
  「ボーナス#回払い・ショッピングスキップ払い」, and position 8 is the
  ショッピングスキップ払い payment schedule. With rows at position 0 or 1, or
  under the confirmed heading, the header stopped the connection. A position
  whose ledger has rows under it is now kept unread
  (`scheduled_payments_page`): its page is stored as `unknown` evidence, no
  ledger is derived, and the next position is read. Its run is `partial` and
  not parsed; the collector still counted positions, not months (until the
  menu groups entry above).
- A detail page fetched without the credit menu first is a different page;
  the collector already reads the menu first. A 「通信エラーが発生しました」
  page followed many consecutive fetches; the collector does not recognise
  it (a limit).

No parser changes and nothing stored is rewritten. The position-1 stops of
2026-09-25 and 09-26 (`credit-ledger-headers`, no artifact kept) are not
confirmed: a position-1 page an earlier run stored carries the `(確定分)`
heading without `今回のお支払い金額` (label counts only), a shape the current
rule stops on, so it is the likely cause. A later stop on a page's own shape
stores the page. Tests:
`services/collector-myjcb/test/parsers.test.ts`,
`credit-statement-state.test.ts`, `shared-collection.test.ts`, and
`services/processor/test/myjcb-shared-r2.test.ts`.

## MyJCB statements keep their identity when their position moves (collector, no parser release)

The MyJCB collector recorded every credit month the past-months API does not
label under its position, `detailMonth-N`. That period is the artifact's
metadata, the snapshot slot the read model partitioned confirmed captures by,
and an input of `myjcb-credit-ledger`'s row fingerprint, so of each row's
external id and card purchase recognition key. When the next statement closes,
the provider moves the newest closed one from position 1 to position 2. Its
rows then got new keys: the purchase lane retired every event of the statement
(`provider_status_absent`) and recognised the same purchases again, a monthly
churn with no new information. Worse, one slot per position could keep a
statement current twice: its position-1 capture stayed the newest of slot
`detailMonth-1` until a newer run replaced it, beside its position-2 capture,
and a position whose newest page later had no ledger artifact kept its last
capture current for good.

Three designs were compared.

- **(a) A stable statement key in the read model only**, recognition keys
  without the position. Recognition keys cannot leave the external id:
  migration 0047's `card_purchase_recognition_keys_guard` requires each key to
  equal the row's own
  `json_array(source, producer, namespace, source_account, external_id)`, a
  five-element array (`CHECK`). A new key shape needs a schema migration and
  gives every existing MyJCB event a new key: every one of them retired and
  recognised once. Keeping the keys and carrying an event over to its row's new
  key instead needs a revision per row per month, a stale-key read that joins
  every stale key to its successor, and, for positions 2 and later, the month
  from a different artifact (the page's statement total), which publishes on its
  own schedule: until it does, the moved capture has no statement and is either
  hidden or current twice.
- **(b) A parser release deriving the external id from a stable statement
  key.** A parser sees one artifact, and `credit-ledger-NN.json` names no month:
  it could resolve positions 0 and 1 from `fetched_at`
  (`relative-statement-period-v1`), which fixes a versioned interpretation into
  an identity, but not position 2, where the churn is. It would also give every
  existing MyJCB event a new key.
- **(c) The collector records the month a confirmed page names** (chosen). A
  closed statement page carries the `(確定分)` heading and names its payment
  month in `<h2>YYYY年M月お支払い分のカードご利用明細</h2>`, the heading
  `myjcb-credit-statement-total` already reads. The collector now records that
  month, `YYYY-MM`, as the period of the page, its ledger and its exports
  (`creditStatementPeriod` in `services/collector-myjcb/src/parsers.ts`). The
  ledger parser is unchanged, and a statement's rows hash to the same external
  ids at every position, so from the first run after the deploy the lane writes
  nothing when a statement moves. The position stays recorded beside it (the
  artifact key and the ledger's `detailMonth`). This is not a relative label
  resolved at collection time: the page states the month, as the past-months
  API does for the months it labels (their `settlementYM` is kept verbatim and
  must name the same month when the page names one). Unconfirmed and `unknown`
  pages name no month and keep `detailMonth-N`. A confirmed page naming no
  month, or more than one, stops the collection with `credit-statement-period`;
  the statement parser rejects such a page as well.

The read model completes (c) for captures stored before it. A confirmed
capture's snapshot slot is now its statement, the payment month
(`myjcbStatementMonth` in `packages/read-model/src/sql.ts`): an absolute period
(`YYYY-MM`, `YYYYMM`, `YYYY年M月お支払い分`), or `detailMonth-0` and
`detailMonth-1` resolved from the capture's `fetched_at` by
`relative-statement-period-v1` (the SQL text is tested against
`resolveRelativePeriod`). Every capture of one statement is one slot, whatever
its position and label, so only its newest capture is current and no statement
is counted twice. A confirmed `detailMonth-N` with N ≥ 2 names a position, not a
statement, and is never current: no rule places it, and letting it be current
beside the named capture of the same statement is exactly the double count
above. Only captures from before this collector carry such a label, and in the
production captures
[the relative-label rule](#relative-period-labels-are-resolved-from-the-capture-time)
was drawn from, menu months 2–8 carried no row. The unconfirmed slot was left
unchanged here; it is now keyed the same way
([pending statements](#myjcb-pending-statements-are-one-slot-each)). The stored
labels are never rewritten.

On deploy nothing is re-parsed and nothing stored changes. The read model's
slot change moves no key. A statement recorded as confirmed under
`detailMonth-1` (only captures since the fix in
[the statement-state note below](#myjcb-statement-state-from-the-page-statement-parser-110))
is superseded by its first capture under the month its page names: each of its
recognised rows is retired once and recognised once under its new key, and the
captured total counts it once throughout. That is one statement per connection
(two if a month boundary passes between the deploys), not every MyJCB event:
pending events, the months the past-months API labels and every later month
keep their keys. A `detailMonth-N` (N ≥ 2) confirmed capture with rows that
was current stops being current and its events retire; where the same
statement is also current from its position-1 capture, that removes a double
count. Deploy the read model (processor) with or before the collector: the
collector alone would put a statement's named capture in a slot beside its
`detailMonth-1` capture. Rollback of the collector restores the relative labels
and the churn; the read model's slots hold either way.
`services/collector-myjcb/test/credit-statement-state.test.ts` pins the period
the collector records, `packages/read-model/test/card-usage.test.ts` and
`card-purchase-keys.test.ts` the slot, and
`services/processor/test/myjcb-statement-identity.test.ts` a statement moving
from position 1 to 3 with no retire and no recognition, a pending row becoming
authorized and then captured once, and the one-time move of a relative
capture.

## MyJCB statement state from the page (statement parser 1.1.0)

`services/collector-myjcb` decided a credit month's statement state from its
export links: `detailMonth` 0, and 1 without export links, was `unconfirmed`,
and every other month with a ledger or export links was `confirmed`. The
connection surveyed in
[`docs/sources/myjcb.md`](sources/myjcb.md) offers no export links in any
month, so position 1, the newest closed statement, was always recorded as
`unconfirmed`. Its page says otherwise: in aggregate production evidence (read
only, no values recorded) every `credit-detail-01.html` capture carries exactly
one `<h1>カードご利用代金明細(確定分)</h1>`. Two things followed from the
manifest's `unconfirmed`. `myjcb-credit-statement-total@1.0.1` threw
`myjcb statement confirmation conflicts` on every position-1 page, so each one
is recorded as `parser_rejected`. And `myjcb-credit-ledger` read its rows with
status `unconfirmed`, which card purchase recognition treats as `authorized`,
although they are posted charges of a closed statement.

The collector now reads the state from the page (`creditStatementState` in
`services/collector-myjcb/src/parsers.ts`). The page states it twice: a closed
statement has exactly one `(確定分)` heading, and each ledger header shows the
amount label of one state, `今回のお支払い金額` for confirmed and `ご利用金額`
for unconfirmed (the fourth labels of `CONFIRMED_HEADERS` and
`UNCONFIRMED_HEADERS`). Only the heading states that a page is closed.
`detailMonth` 0 is always `unconfirmed`, and stops the collection if it shows
the heading. Elsewhere, the heading with a confirmed or absent amount label is
`confirmed`. Without the heading, a page with no ledger, or with a ledger that
has no rows, is `unknown` and gets no ledger artifact. Rows under the
unconfirmed label are `unconfirmed` at position 1 and `unknown` at an older
position, which cannot be the mutable month. Rows under a confirmed or absent
label stop the collection at position 1 and are `unknown` at an older
position. A page that contradicts itself stops the collection with
`credit-statement-state` at any position: two headings, both labels in one
header, ledgers that disagree, or the heading over an unconfirmed header. So do
export links on a page that is not a confirmed statement. (Since
[ADR 0005's amendment](adr/0005-myjcb-statement-state-from-page.md#amendment-2026-09-27-a-stop-ends-the-connection-and-keeps-its-captured-months),
such a stop ends that connection at that month: the months before it are kept
as a `partial` unit with the stop code `credit_statement_state`, and the run is
`partial` and not parsed.)

Older positions do not stop the run because of production evidence (counts only,
read only). Every run captured positions 7 and 8 with a ledger of zero rows and
no heading; their manifests say `confirmed`, and
`myjcb-credit-statement-total@1.0.1` answered `statement_total_not_confirmed`
for all 12 captures of each. Stopping on them would stop every daily run.
Recording them as `unconfirmed` would be worse: they are recorded after position
0 in the same run, so an empty capture would have become the newest in the
connection's one unconfirmed snapshot slot (the read model before
[the pending statement slots](#myjcb-pending-statements-are-one-slot-each)) and
position 0's pending rows would have stopped being current. Every closed
statement passes through position 1, where all 12 production captures show the
heading, so position 1 keeps the stop for rows that claim a statement the page
does not state. The stop log (`myjcb-credit-statement-state`) and the `unknown`
log (`myjcb-credit-statement-unstated`) carry the detail month, the heading,
ledger and row counts and label codes only. A ledger with rows must also display
every label of its state's header set, so the `headers` a ledger artifact stores
are now checked against the page. From the first run after the deploy, position
1 is stored as `confirmed`, and its ledger keeps the `ご利用金額` that the
unconfirmed labels never read.

Version 1.1.0 of the statement parser applies the same reading to stored pages.
Both read the page through one function, `readMyJcbStatementPage` in
`packages/domain/src/myjcb-statement-page.ts`, so they count headings, ledger
rows and amount labels the same way; only the collector adds position rules. A
page without the heading whose ledger has no rows is `unknown` to both, whatever
its header label. The collector manifest's state, which reaches the parser as
artifact metadata, is no longer an input. It is a cross-check: the total records
it as `_kogane.manifestStatementState` next to `_kogane.statementState` and
`_kogane.statementStateBasis: "page-heading"`, and a disagreement on whether the
page is confirmed adds the warning `statement_state_differs_from_manifest`
(`unconfirmed` against `unknown` is not one: the collector records an older page
without the heading as `unknown` whatever its ledger label). The parse fails
only when the page contradicts itself: more than one heading, a header with both
amount labels, ledgers that disagree, or the heading over an unconfirmed header.
A position-0 page still never yields a total. A confirmed header without the
heading yields no total, as in 1.0.1, so no page gains a total without the
heading. A page that 1.0.1 read a total from is read the same way, unless its
own ledger header contradicts its heading. The values are unchanged, and
`_kogane` gains the two new keys. `myjcb.ts` holds all four MyJCB parsers, so
the module digest changed for each of them. The ledger, past-month and
evidence-boundary parsers are bumped to 1.1.2 without any change in behaviour.

The ledger parser does not re-state the stored position-1 rows, and it cannot.
There are three reasons:

1. A parser sees one artifact (see [the parser contract](#the-parser-contract)),
   and `credit-ledger-NN.json` holds no page evidence. Its `state` is the
   collector's decision. Its `headers` were written from that decision, not read
   from the page. On a closed page read as unconfirmed, the collector looked up
   the unconfirmed expanded labels, so the page's `ご利用金額` was never copied.
   Nothing in those bytes tells a closed statement from a mutable one.
   Inferring `confirmed` from a label that is missing would be a guess.
2. A row the parser re-stated would still sit in the wrong snapshot. The read
   model partitions MyJCB ledger snapshots by
   `observation_fetch_artifacts.statement_state`, which comes from the
   append-only `observation_artifact_metadata` that the manifest filled. No
   parser release or metadata release rewrites it.
3. The statement state is part of a row's fingerprint and external id
   (`myjcb-credit-ledger:<state>:...`). A re-stated row would therefore have a
   new recognition key, not a new revision of the same event.

The stored rows therefore remain `unconfirmed` observations, the record of what
the collector said at the time. They stop being current on the first successful
run of the fixed collector. At this release every unconfirmed ledger capture of
a connection shared one snapshot slot, `(connection, unconfirmed)`, and from
then on its newest capture was position 0, unless position 1 showed unconfirmed
rows without the heading, which no production capture has. The same statement is
captured again at position 1 as `confirmed`, in its own slot. Until then,
position 0 and position 1 of one run competed for the unconfirmed slot, so only
one of them was current. After the fix, position 0's pending rows are current
beside the posted ones. (Pending captures now have a slot per statement and end
when a newer capture of their position exists:
[pending statements](#myjcb-pending-statements-are-one-slot-each).) On the next
ticks the purchase lane's retire pass moves each `authorized` event whose row
left the current view to `unknown` (`provider_status_absent`), a revision with
no leg. The recognition pass then recognises the confirmed rows, under their
`confirmed` external ids, as `captured` purchases. These are new events, for the
reason in point 3, and the captured total counts each purchase once: the retired
event has no leg, and `authorized` and `captured` are never added together. The
candidate pass may propose linking a retired pending event to its captured event
for review, as for any pending row that left the view. A collector run that
stops on `credit-statement-state` stores nothing for the connection, so the old
captures stay current until a run succeeds.

Deploying the parsers rewrites nothing already stored, and no adoption decision
is needed. On the next sweeps, maintenance registers
`myjcb-credit-statement-total@1.1.0` and the three 1.1.2 releases. Job creation
then adds their jobs through the incremental lane and the repair lane's cyclic
scan, as for
[Vpass 1.2.0](#vpass-page-qualified-external-ids-statement-parser-120). Where
1.0.1 left a position-1 page with only an `error` run (job error code
`parser_rejected`), a successful 1.1.0 parse publishes its total at the exact
payment date. `card_statement_facts` and card settlement matching read that
total by the page's own period. The 1.0.1 error runs stay as history. The 1.1.2
re-parses publish identical observations, and the purchase lane only re-anchors
its events to the new parse runs because their content digests do not change.
The backlog is small: at the time of writing production held 132 credit-detail
pages, 72 ledgers, 12 past-month responses and 24 menu and discovery artifacts
for MyJCB, about 240 jobs, which the repair lane (at most 4 jobs per sweep,
shared by every source) drains over some 60 sweeps. To drain the statement pages
sooner, run a bounded replay:

```sh
mise run //services/processor:ops replay plan '{"source":"myjcb","dataset":"credit-detail","parser":"myjcb-credit-statement-total","version":"1.1.0","reason":"MyJCB statement state from the page"}'
mise run //services/processor:ops replay start '{"planId":<id>}'
mise run //services/processor:ops sweep replay 20
```

After catch-up, verify with counts only, as for Vpass 1.2.0: `replay inspect`
shows no pending or running 1.1.0 job of the scope, and a new plan for the same
scope reports in `already_parsed` how many pages publish 1.1.0. A failed 1.1.0
job now means that a page contradicts itself, or that it is a position-0 page
stating that it is closed. Each one needs a look, because it is a new shape and
not the old manifest conflict. `packages/parsers/test/myjcb-statement.test.ts`
pins the reading and the cross-check.
`services/processor/test/myjcb-statement-replay.test.ts` replays a
misrecorded position-1 page end to end, and
`services/collector-myjcb/test/credit-statement-state.test.ts` pins the
collector's decision.

## What an observation is

An observation is one statement of the form _source X said Y_. It is
produced by reading bytes we already hold, and nothing else.

It is not:

- normalized meaning — no canonical categories, no sign convention
  invented from a transaction type, no unit conversion beyond exact
  transcription;
- cross-source identity — no claim that this account, security, or
  merchant is the same as one seen elsewhere;
- a merged view — no deduplication, no "latest wins", no reconciliation;
- a computed value — a provider's reported valuation is an observation,
  our own valuation of the same holding is layer D and never mixes with
  it (`docs/design.md`).

The boundary case that matters most is pending versus posted. Suppose the
card site shows a pending purchase of 10,000 JPY on the 15th, and on the
20th the same purchase appears as posted for 9,800 JPY with a different
merchant string and possibly a different external id. That is two
artifacts, two parse runs, and two transaction observations. Layer B
stores both verbatim and asserts no relationship between them. The claim
that they are one purchase is an interpretation with a relation, a method,
and a confidence, and it is made in phase 6 (`observation_links`). A
parser that merged them would destroy the evidence that the amount
changed — and that change is exactly the signal the design exists to
preserve.

The line between transcription and interpretation is narrower than it
looks. Reading `△100,000` as -100000 is transcription: the provider wrote
the minus sign, in its own notation. Deciding that a row labelled "sell"
implies a negative amount is interpretation, and
`sbi-domestic-trade-records` does not do it — it records the amount as
displayed and leaves the trade type in `extra`.

One parser does cross the line by a small, deliberate step.
`paypay-csv` turns the display string `2026/08/15 12:34:56` into
`2026-08-15T12:34:56+09:00`. The offset is supplied by the parser, on the
grounds that PayPay displays JST; the CSV states no zone. The verbatim
string is kept in `extra` as `datetimeVerbatim`, so the addition is
visible and reversible. Every such step should be this small, this
documented, and this recoverable. The step never repairs a value: a date or
clock time that does not exist (`2026/02/30 25:61:61`, `2026/13/45 00:00`)
gives no `asOf` and the row's `datetime ... not recognized` warning
(0.2.1; 0.2.0 wrote such a value through as an impossible instant).

## The parser contract

A parser is a deterministic, versioned, side-effect-free function from raw
bytes plus artifact metadata to typed observations. Its obligations:

1. Deterministic. The same bytes and the same artifact metadata always
   yield the same observations, in the same order, on any machine. The
   PoC asserts this directly: `test/parsers.test.ts` parses each fixture
   twice and compares the serialized results.
2. Side-effect free. No writes, no network, no filesystem, no clock, no
   randomness, no environment lookups. The only time-like value a parser
   may use is `artifact.fetchedAt`, which is handed to it as data; none of
   the current parsers use even that.
3. Named and versioned. `name` and `version` are fields of the parser
   object, and both are recorded on the parse run that carries its output.
4. Selects from metadata alone. `accepts(artifact)` sees the artifact row id,
   source id, owning fetch-run status, dataset, URL, MIME type, fetched-at, and
   the content hash — never the bytes. Selection is therefore a database query
   in production, and a parser cannot sniff its way into a payload it was not
   registered for. In the PoC `accepts` is exact equality on `sourceId` plus
   `dataset` for the SBI, SBI VC Trade, MyJCB, V Point, and V Point Pay parsers,
   exact source/dataset/MIME for Mobile Suica, and `sourceId` plus `mime` for
   `paypay-csv`, whose artifact arrives through the file-export path with no
   dataset at all.
5. Records a raw locator on every observation. `rawLocator` is mandatory
   in the type and `NOT NULL` in the schema.
6. Never drops an unrecognized provider field. Everything the source said
   that the typed columns do not model goes into `extra`.
7. Warns rather than discards at field granularity for the original tolerant
   parsers. A source-specific strict parser may instead reject an entire
   artifact when a required field, enum, cardinality, page chain, or envelope
   drifts; its versioned retryable error run is safer than an incomplete
   portfolio that looks valid.
8. Throws on a wrong-shape artifact or a strict source-contract violation. If
   the payload is not what this parser is for, `parse` throws; `runParsers`
   catches it and records a parse run with `status='error'` and the message. A
   bad artifact never crashes a batch and never leaves a half-written parse run.
9. Holds no cross-artifact state. One artifact in, observations out. A
   truncated window (`hasMore: true`) is reported as a warning, not
   resolved by fetching the next page — fetching is layer A's job.
10. Never promotes failed evidence. `runParsers` only invokes an accepting
    parser when the artifact's owning fetch run has status `success`.
    Partial and failed artifacts stay queryable as layer-A evidence and have
    no parse run or observations.

The contract in `packages/parsers/src/types.ts`:

```ts
export interface Parser {
  name: string;
  version: string;
  /** Decide from artifact metadata only — parsers are selected, then applied. */
  accepts(artifact: ArtifactMeta): boolean;
  /** Deterministic: same bytes + same metadata -> same observations. */
  parse(bytes: Uint8Array, artifact: ArtifactMeta): ParseResult;
}

export interface ParseResult {
  observations: Observation[];
  warnings: string[];
  issues?: ParseIssue[];
  coverage?: CoverageClaim[];
}
```

`Observation` is the union of the four shapes below, each of which
requires `rawLocator` and `extra`.

### Warnings are for people; issues and coverage are the contract

`warnings` is the human-readable record of what a parser could not read. It
is stored verbatim (`parse_runs.warnings_json`) and shown beside the
observations, and its text may change freely: no selection rule reads it.
Contract v2 adds the machine-readable form (design review D01): `issues`
typed by code, locator, severity and impact, and `coverage`, one claim per
container scope stating whether the parse proved the whole container. The
snapshot policy `coverage-v1` reads the claim; the pre-existing rule that
matched warning text in SQL survives only as the `legacy-warning-compat-v1`
adapter, which every dataset still uses until its shadow comparison is
clean. A parser that emits neither is a legacy parser and nothing invents a
claim for it. The eleven snapshot-dataset parsers emit both; their
observations and warning strings are unchanged and frozen in
`tests/fixtures/observation-pipeline/coverage-contract/expected.json`. See
[Parser coverage contract](parser-coverage.md).

### Fields survive; containers do not always

Obligation 7 needs stating precisely, because the honest rule is not "the
row always survives".

An unreadable **field** warns, leaves its typed column empty, keeps the
verbatim value in `extra`, and the row is still written. Two worked
examples: `sbi-domestic-trade-records` writes a transaction whose
`amount_minor` is `NULL` and whose `extra.amount` still holds the string
it could not parse; `sbi-foreign-cash-positions` writes the position with
`quantity_text = ''` and `quantity_scale = 0` rather than dropping a
holding because one field was unreadable.

An unreadable **container** warns and is skipped, because there is no row
shape left to write. `sbi-foreign-cash-balances` walks accounts ->
currency entries -> schedule rows, and each level returns early with a
warning naming its locator when the level is not the expected shape: a
non-object account, a `currencyCashBalances` that is not an array ("the
whole account was skipped"), a currency entry with no `currencyCode`, a
`foreignScheduleCashBalances` that is not an array, a non-object schedule
row. A single metric whose value is not an exact decimal is likewise
skipped for that metric alone. `test/parsers.test.ts` pins this: a body
whose account has a malformed `currencyCashBalances` and a `null` sibling
produces zero observations and exactly two warnings.

The two SBI parsers that iterate a flat array take the other option and
emit a placeholder row carrying `_kogane.unparsedElement`, because at that
level a row shape does exist. The rule for a fifth parser is therefore:
emit a row wherever a row can be identified, and warn-and-skip only where
the thing that failed is the thing that would have told you how many rows
there are.

### What goes in `extra`, and how it is namespaced

The SBI parsers and `paypay-csv` use source-appropriate `extra`
conventions, and those differences are deliberate.

Spread the element. `sbi-domestic-trade-records` and
`sbi-foreign-cash-positions` put `{ ...record }` into `extra`, so nothing
the collector saw is dropped. `sbi-foreign-cash-positions` repeats the
same spread on every valuation it derives from an element, so a valuation
row is self-contained evidence of what the source said around it.

Namespace anything the parser adds. Where a provider record is spread into
`extra`, parser-added fields go under a single `_kogane` key so they can
never overwrite a provider field of the same name. The PoC uses
`_kogane.externalIdOrigin` and `_kogane.unparsedElement`. A parser that
builds `extra` entirely out of keys it chose itself has nothing to shadow
and needs no namespace — `paypay-csv` stores `header`, `cells`,
`overseas`, `method`, `installmentType`, `user`, and
`datetimeVerbatim` — but a fifth parser that spreads a provider object must
follow the convention.

Build a context object when walking. `sbi-foreign-cash-balances` cannot
spread the element, because the element it reaches is a schedule row whose
enclosing account and currency entry carry fields the schema does not
model. It instead builds a three-part context:

```ts
const context = {
  account: withoutChild(account, "currencyCashBalances"),
  currencyEntry: withoutChild(currencyEntry, "foreignScheduleCashBalances"),
  row: { ...row },
  ...(laterDays.length > 0 ? { laterDays } : {}),
};
```

`withoutChild` copies an object without the child collection the walk
descends into. Without it, every observation would carry every sibling row
of its own currency entry, and every currency entry of its own account —
the payload duplicated once per metric. With it, an unmodelled sibling
field is still preserved: the parser also lists the row keys it does not
map to a metric and warns about them by name, so `totalBalance` appearing
in a future payload shows up as a warning rather than as silence.

`laterDays` is the deliberate exception (0.2.3): the few rows of later business
days yield no observation of their own, so each observation of the current day
carries them, and what they hold is not reported.

### SBI VC Trade source-separated parsing

The SBI VC Trade collector writes six independently hashed artifacts and
Layer B keeps those boundaries. Five parsers cover them: cash balances,
account margin, position summary, execution pages, and cashflow pages.
Recent and historical execution pages intentionally share one parser because
their provider record schema and composite identity are the same. This avoids
two interpretations of the same dataset family. Layer B preserves both source
views for provenance, while the current-transactions query collapses an
overlapping composite identity to the complete historical view. A recent-only
identity remains current.

The gateway envelope is exactly `{ meta, body }`, with only the sanitized
`sessUpdTime`, `status`, and `timestamp` metadata. Page artifacts additionally
require page size 30, a page number matching the four-digit dataset suffix,
`totalNumOfPages === ceil(totalSize / 30)`, exact list cardinality, and the
collector's 100-page ceiling. The recent execution view is a single-page
window and fails closed if `totalSize` exceeds 30. Cross-page contiguity and a
stable `totalSize` are checked by the collector and importer, because a
side-effect-free one-artifact parser cannot validate adjacent artifacts.

Provider meaning is transcribed without hidden sign or unit guesses:

- execution identity is the collision-free JSON tuple
  `[CExecutionId, CExecutionIdSubNo]`; buy/sell is retained as direction in
  `_kogane`, never applied as a transaction amount sign;
- `currencyPair` supplies the base unit for exact quantity text and the quote
  unit for exact price text; neither is flattened into `amountMinor`;
- cashflow direction comes only from the signed `cashflowAmount`; a disagreeing
  type label is preserved and warned about, and `cashbalance` becomes a
  separate after-cashflow balance observation;
- crypto balances use exact decimal text and scale. Minor units are emitted
  only for currencies whose exponent is defined centrally; base-currency
  fields without an explicit currency remain provider context rather than
  being guessed as JPY;
- position `totalAmount` becomes quantity. `evaluationPl` stays in `extra`
  because the payload does not explicitly denominate it;
- provider timestamps (`meta.timestamp`, `statusDate`, `executionDatetime`,
  `eventDatetime`) are read in two shapes: the audited slash form
  `YYYY/MM/DD hh:mm:ss`, which states no zone and is read as JST, and an ISO
  8601 date-time with seconds and an explicit offset, kept verbatim. Either is
  refused when its calendar date, clock time or offset does not exist
  (`2026-02-30T25:61:61Z`, `2026-13-01T00:00:00+09:00`, an offset of
  `+24:00`); before 0.2.1 the ISO form was checked only for its shape and an
  impossible value passed through. A refused `executionDatetime` or
  `eventDatetime` fails the page with `timestamp format is not recognized`; a
  refused `meta.timestamp` leaves `observedAt` empty and a refused
  `statusDate` leaves `asOf` empty, the raw value staying in `extra`.

All SBI VC Trade rows use `sbi-vc-trade:main` as source identity. Provider
account identifiers remain in `extra`, never in the join key. Every row has a
JSON locator and retains sanitized gateway/page context without copying the
whole sibling list. The synthetic fixtures mirror the audited shape; a
checked-in, localhost-only production R2 canary confirmed nine of nine
successful manifests had one parser per artifact and zero parse failures
without emitting object keys, hashes, bodies, financial values, account
identifiers, or secrets. Those runs had empty position and recent-execution
views and one historical page per dataset, so production evidence does not yet
prove non-empty position/recent shapes, multi-page chains, or cross-view
identity overlap; anonymous tests cover those contracts without relabelling
them as observations.

Cash-balance and account-margin child rows are atomic contract records. A
non-object row, missing denomination, or unreadable exact decimal rejects the
whole artifact; the parser never publishes the valid-looking prefix of a
partially malformed financial response.

Layer B also carries the parent fetch-run status and failure count on every
artifact. Parsers run only for a successful parent with zero failure evidence,
and all current-state queries repeat that predicate. A partial pagination run
therefore remains inspectable raw evidence but cannot publish financial
observations or supersede a prior successful state. Collector manifests must
explicitly contain a recognized `status` and a `failures` array; absence is not
interpreted as success. Legacy database compatibility is handled by the schema
migration instead of weakening this import boundary.

### MyJCB source-separated parsing

MyJCB has three Layer B routes. `myjcb-credit-ledger` is the only route that
emits transactions. `myjcb-credit-past-month-balances` emits the provider's
displayed monthly statement-payment amount as a balance-like metric, not as an
account cash balance. `myjcb-canonical-evidence-boundary` strictly validates
sanitized credit menu/detail HTML and discovery JSON but emits nothing. This
makes normalized ledger the canonical transaction source and prevents a
second interpretation of the same provider HTML. A fourth route,
`myjcb-credit-statement-total`, reads only the statement total and its exact
payment date from credit detail HTML. Since 1.1.0 it takes the statement state
from the page itself, not from the manifest
([release note](#myjcb-statement-state-from-the-page-statement-parser-110)).
Since 1.4.0 a page whose h1 is a menu schedule page's (ボーナス払い or
ショッピングスキップ払い) is never read as a statement
([release note](#myjcb-the-menus-schedule-heading-is-an-h3-and-the-bonus-page-is-not-a-statement-statement-parser-140)).

Every artifact is bound to its manifest-relative
`<connection-id>/<filename>`, statement state, and period before bytes are
parsed. The connection id scopes `myjcb:<connection-id>:root`; card numbers,
MyJCB IDs, names, and product labels are never join keys. The normalized ledger
currently contains no stable subcard identity, so its rows explicitly remain
root-statement aggregates rather than pretending to identify family, ETC, or
QUICPay cards.

Production rows demonstrated two details that synthetic assumptions could not
safely settle: a date may contain internal Unicode whitespace, and the payment
type and exact JPY display may occupy either summary cells 2 and 3. Layer B
removes whitespace only for strict `YYYY/MM/DD` calendar parsing and requires
exactly one of those two cells to parse as a bounded integral JPY display. It
records both selected cell indexes in `extra`. Provider statement amounts use
credit-liability-positive/refund-negative notation, so transaction observations
invert the sign to outflow-negative/inflow-positive and preserve the original
row beside the declared sign convention.

Stable transaction identity hashes the normalized row together with period and
statement state, then adds a deterministic same-artifact occurrence counter.
The period of a confirmed page is the month the page names, so a row keeps its
identity while its statement moves down the provider's list
([release note](#myjcb-statements-keep-their-identity-when-their-position-moves-collector-no-parser-release)).
The row locator remains its exact JSON index. Current transactions select the
newest successful artifact for each confirmed statement (its payment month,
whatever position it was captured at) and, for each pending statement, the
newest successful unconfirmed artifact while its position still shows it
([pending statements](#myjcb-pending-statements-are-one-slot-each)). This both
collapses repeated collection runs and removes a pending row that disappears
from a later complete snapshot, while the append-only observations remain
available as evidence.

Available/displayed past-month entries require unique `detailMonth` values and
retain the JSON-RPC item and period in provenance; unavailable or hidden values
do not become invented zeroes. Their provider settlement label is normalized to
year-month precision in `asOf`, so the latest-balance view selects the newest
statement rather than whichever array entry happened to be inserted last. A
Layer-A-compatible relative fallback such as `detailMonth-N` remains an
observation with a warning and no invented calendar value. The current view
first selects the latest complete artifact and then its lowest provider
`detailMonth`, so absolute and relative labels cannot mis-rank one another.

The read-only aggregate canary observed 184 objects and 24 strict-valid
manifests: 8 success and 16 failed. All success artifacts routed exactly once
and produced 181 transaction observations and 16 statement metrics, without
exposing keys, hashes, bodies, identifiers, or financial values. Non-empty
ledger and displayed past-month shapes are therefore observed. Multiple
connections, CSV/PDF/OFX, and debit were not observed, so they are not claimed
as production-validated Layer B routes.

### Relative period labels are resolved from the capture time

Some providers name a period only by its position on the day it is shown.
MyJCB's credit menu links `detailMonth=0..8`, and its past-months API labels
only months 9–17 with an absolute `settlementYM`, so the collector stores
`detailMonth-N` as the period of every other month that does not name its own
(`creditStatementPeriod` in `services/collector-myjcb/src/parsers.ts`). A
confirmed page names its payment month in its heading, and since
[the statement identity fix](#myjcb-statements-keep-their-identity-when-their-position-moves-collector-no-parser-release)
the collector records that month instead; that is the page's own statement,
not a resolution of its position. On the connection surveyed in
[the MyJCB notes](sources/myjcb.md) the relative label therefore remains on
every pending row, and on the confirmed months captured before that fix.

**A relative label is never resolved at collection time.** The collector keeps
storing exactly what the provider showed, and the label stays raw evidence
that is never rewritten. Its calendar month is an interpretation, and evidence
comes before schema: an interpretation must stay reproducible from the evidence
it was derived from. Readers and processors therefore resolve the label
afterwards, from the **capture time**: the `fetched_at` of the artifact that
carries the label, plus the relative index. The derivation is a versioned rule
like any other (`relative-statement-period-v1` in
`packages/domain/src/relative-period.ts`). The policy applies to any source
whose labels are relative (v1 places MyJCB's only, below); a derivation never
changes a stored label, a parser version or an observation digest, and a
corrected rule is a new version re-derived from the same captures.

`relative-statement-period-v1` resolves MyJCB's `detailMonth-N` to the payment
month `YYYY-MM`, the key `card_statement_facts.period` uses for the same
provider. Let `d` be the capture's civil date in Asia/Tokyo. JCB closes a
cycle on the 15th and collects it in the following month, so the statement
that usage on `d` is billed to is paid in `P0` = the month of `d` plus 1 when
`d` falls on the 1st–15th, plus 2 from the 16th. Then:

- `detailMonth-0` is `P0`, the statement still accumulating (unconfirmed);
- `detailMonth-1` is `P0 − 1`, the newest closed statement;
- `detailMonth-N` for N ≥ 2 is not resolved (null, never a guess).

The evidence is the surveyed connection's production captures, read as
aggregates only (no date, amount or merchant is recorded): one capture after
the month's confirmation date and eleven on JST days 1–11 of the next month.
On both sides of that month boundary every `detailMonth-0` row's usage date
falls in the cycle paid in `P0` and every `detailMonth-1` row's in `P0 − 1`,
so the index follows the provider's billing cycle, not the calendar: "N months
before the capture month" is off by one or two months, and month 0 is the
current usage month's statement, not the current payment month's. The months
the past-months API labels absolutely, N = 10 and N = 13, are `P0 − 8` and
`P0 − 11` (the statement parser read the same months from those pages'
headings), not `P0 − N`: the provider's numbering is not one uniform month
offset across the menu and the past-month range, and menu months 2–8 carried
no row in any capture, so nothing places them. They stay unresolved until a
capture does, and the months that matter beyond them arrive labelled. The
switch from `+1` to `+2` on the 16th is **not verified**: it is placed there
by JCB's published schedule (the 15th closing, the amount confirmed around the
24th of the month before payment, and one or two unconfirmed months listed at
a time), and no capture yet falls on days 12–30 to show on which day the
provider's position 0 moves to the next cycle. A capture on those days that
contradicts it is corrected by a new rule version, never by editing v1.

The read model applies the same rule to a confirmed capture's snapshot slot
(`myjcbStatementMonth` in `packages/read-model/src/sql.ts`, tested against
`resolveRelativePeriod`), so a statement captured under `detailMonth-1` and
later under the month its page names is one slot. A confirmed `detailMonth-N`
with N ≥ 2 names no statement and is never current
([release note](#myjcb-statements-keep-their-identity-when-their-position-moves-collector-no-parser-release)).
Before the collector read the statement state from the page, it recorded
`detailMonth=1` as `unconfirmed`
([statement parser 1.1.0](#myjcb-statement-state-from-the-page-statement-parser-110));
those stored rows stay pending rows, current only until a newer capture of
position 1 exists (below).

#### MyJCB pending statements are one slot each

From the 16th until the closed cycle is confirmed (around the 24th), the
provider lists two unconfirmed statements: the cycle still accumulating at
position 0 and the closed cycle at position 1, recorded as `unconfirmed` under
`detailMonth-0` and `detailMonth-1`. Every unconfirmed ledger capture of a
connection used to share one snapshot slot, so only the newer of the two was
current: the other statement's pending rows were neither listed nor
recognised, and when the order of the two captures' publication changed, the
purchase lane retired one statement's events and recognised the other's again.

The read model now keys a pending capture like a confirmed one
([ADR 0016](adr/0016-myjcb-pending-statement-slots.md)). Its slot is the
payment month it shows (`myjcbStatementSlot` in
`packages/read-model/src/sql.ts`: `detailMonth-0` is `P0` and `detailMonth-1`
is `P0 − 1` under this rule), in the partition of its state, so a statement's
pending capture and its confirmed capture are one month in two partitions. A
pending capture is current only while its position still shows it: it must be
the newest pending capture of its month and also the newest published ledger
capture of its position (the artifact key `<connection>/credit-ledger-NN.json`),
whatever that capture's state. So:

- two pending statements of one capture day are both current, and a later
  capture of either replaces only that one;
- a statement's confirmed capture at position 1 ends its pending capture in
  the same read, so the two are never current together; their rows are two
  keys (the state is in the external id), so the lane retires each pending
  event once and recognises the posted row once as `captured`;
- two captures of one position are never current together, whatever months
  the rule gives them, so an error in the unverified switch on the 16th cannot
  keep one statement current twice from its captures of the 15th and 16th at
  one position. Across the two positions the month is the only link: if the
  switch day is wrong and, on the day the statement moves to position 1,
  position 1 is published before position 0, the last capture of position 0
  and the new capture of position 1 are two months and the statement is
  current twice until position 0 is published again (the mirror case hides a
  statement for the same lag). Pending captures between the two switch days
  are also keyed by the wrong month;
- across connections that one account resolves, a pending row must also come
  from the account's newest capture of its position (card usage step 3), so a
  replaced connection's pending capture is not current beside the new one's;
- a pending relative label no rule places is never current; the
  collector records none.

Recognition keys do not change: the key is the row's external id. A pending
statement that moves from position 0 to position 1 on the 16th still gets new
keys, because the label is in its rows' fingerprint, so its events retire and
are recognised again once per cycle; that is a known limit, not changed here.
Nothing stored is rewritten and no migration is needed. On deploy, where the
newest captures hold a pending position 1 beside position 0, position 0's rows
become current and are recognised. `packages/read-model/test/card-usage.test.ts`
("two pending MyJCB statements are two slots") and
`services/processor/test/myjcb-statement-identity.test.ts` pin the rules.

Other relative labels surveyed (`services/collector-*`,
`packages/parsers/src/parsers/*`, `docs/sources/*.md`):

- MyJCB `credit-past-months` may carry the same `detailMonth-N` fallback as
  its `settlementYM`. It is a statement payment metric, not card usage; every
  observed capture labelled it absolutely, and its current view already ranks
  a fallback by `detailMonth` inside the latest artifact. Out of scope.
- MyJCB debit menus number months with `seq=N`; no debit artifact is parsed.
  Out of scope until a debit parser exists.
- V Point's `get_month` is a numeric provider enum kept unmapped in `extra`;
  it names no period anything is joined on. Out of scope.
- Vpass statement months (`months/YYYYMM`, `_kogane.statementMonth`),
  MoneyForward months (the collector requests absolute `YYYY-MM` months) and
  every bank's dated rows are absolute already.

### SMBC Direct normalized parsing

SMBC Direct stores a Shift-JIS provider response and a UTF-8 normalized partner
for both balance and monthly transactions. The retired importer proved each pair
semantically equal before sealing; the shared collector (`buildSharedRunPlan` in
`services/collector-smbc-direct/src/shared-collection.ts`) records each
normalized artifact as `collector_derived` with a transformation from its raw
parent, and registration maps only the normalized keys to a dataset
(`ARTIFACT_DATASETS` in `packages/application/src/collection/descriptors.ts`).
Layer B therefore selects only `balance-normalized` and
`transactions-normalized`. Registering the raw partner would duplicate every
financial fact.

The balance route emits one exact JPY `account_balance`. The monthly route emits
posted JPY transactions under `smbc-bank:ordinary-yen`, using the provider ID
as `externalId` and the explicit credit/debit field as the sole sign source.
The provider's unsigned amount, post-transaction balance, range, two totals and
row fields remain in `extra`; every observation points to its JSON array index.
The manifest-relative filename is required to match the payload's exact range.

Parsing fails closed on a non-success or failure-bearing run, media/schema
drift, invalid calendar dates, dates outside the artifact range, changed
provider order, duplicate/empty IDs, unsafe integers, or totals that do not
equal the exact row sums. For each canonical monthly range, the current query
selects the latest successful artifact by provider fetch time, including an
empty artifact, then collapses any cross-range overlap by
`(source, sourceAccount, externalId)`. Stored observations are not removed, so
earlier evidence remains available through provenance.

The local canary, removed with the importer on 2026-09-13, first called the
importer's Layer-A `validateSmbcDirectRun`, then required exactly one parser for
every normalized artifact and none for raw artifacts. A 2026-09-07 production
read-only run scanned 189 objects and one successful manifest; 94 normalized
artifacts produced 1,069 transactions and one balance, and 94 raw partners were
ignored. Only aggregate counts were returned, with no R2 write/delete or
sensitive value.

### How a parser becomes live

`src/parsers/registry.ts` exports one flat array:

```ts
export const PARSERS: readonly Parser[] = [
  mobileSuicaSfHistory,
  sbiDomesticCashPositions,
  sbiAccountAssetsCurrent,
  sbiYenDetailHistory,
  sbiDomesticTradeRecords,
  sbiForeignTradeRecords,
  sbiForeignCashPositions,
  sbiForeignCashBalances,
  sbiVcCashBalances,
  sbiVcAccountMargin,
  sbiVcPositionSummary,
  sbiVcExecutions,
  sbiVcCashflows,
  myJcbCreditLedger,
  myJcbPastMonthBalances,
  myJcbEvidenceOnly,
  smbcDirectBalance,
  smbcDirectTransactions,
  paypayCsv,
];
```

`runParsers(store, parsers = PARSERS, now = ...)` takes the list as a
defaulted parameter rather than importing it directly, which is how every
pipeline test drives the pipeline with fake parsers, and how a production
re-parse would run one parser over a selected slice of artifacts. Adding a
parser is therefore: write the module, add it to `PARSERS`, run the suite.

The runnable entry points are `package.json` scripts:

```text
bun src/demo.ts        ingest the fixtures, parse them, print row counts
bun src/ingest.ts      ingestion only
bun src/parse.ts       every registered parser over every artifact
mise run //apps/web:build       build the evidence browser's client
bun src/serve.ts       the read-only browser on 127.0.0.1:8787
bun test            the suite
mise run //apps/web:typecheck   tsc --noEmit
```

## Versioning and supersession

A **successful** parse run is identified by `(fetch_artifact_id,
parser_name, parser_version)`. The constraint is a partial unique index,
not a table constraint, and the restriction is the point:

```sql
-- One SUCCESSFUL parse run per (artifact, parser, version). Failed attempts
-- are deliberately not covered by this index: a parse that failed on a
-- transient condition must remain retryable at the same version, and a failed
-- attempt is itself evidence worth keeping.
CREATE UNIQUE INDEX IF NOT EXISTS idx_parse_runs_success
  ON parse_runs (fetch_artifact_id, parser_name, parser_version)
  WHERE status = 'ok';
```

A plain `UNIQUE (fetch_artifact_id, parser_name, parser_version)` would
make a failed parse permanently unretryable at the same version, forcing
an operator to invent a version number to get past a transient failure.
Worse, `runParsers` inserts the error run from inside its own `catch`, so
a uniqueness violation there would escape the handler and abort the sweep.
`findParseRun` matches the same way — it looks only for `status = 'ok'` —
so a prior failure does not count the artifact as already parsed.

Four consequences follow.

**Re-running the same version after success is a no-op.** `runParsers`
looks the tuple up first; if a successful run exists, the artifact is
counted as skipped and nothing is read, parsed, or written. Running the
pipeline twice over the same evidence costs one index lookup per artifact
per accepting parser.

**A failed parse is retried at the same version.** Fix the parser, run
again, and the same version string produces a new run that succeeds. Both
the failure and the success stay in `parse_runs`. `test/pipeline.test.ts`
covers exactly this sequence, including that the earlier good run stayed
current while the failure was outstanding.

**Bumping the version re-parses.** A new version string is a new tuple, so
the artifact is read and parsed again, a new parse run is inserted, and
new observation rows are written alongside the old ones. The run and all
of its observations commit in one transaction, so a partially written
observation set can never sit under a run marked `ok` — which would be
indistinguishable from a source that really said less. Until a capture is read
again its older result stays in use, unless the release
[pins its version](parser-coverage.md#when-a-release-pins-its-parser-version).

**Supersession is decided by comparing versions, not by insertion order.**
`compareVersions` in `src/store.ts` compares dotted version strings
numerically, segment by segment, treating a missing segment as `0` and
falling back to equality or lexicographic order if a segment is not a
number. `supersedeOlderParseRuns` then reconciles lineage after a
successful parse. It selects the live runs and issues one `UPDATE` per
row it decides about:

```sql
-- the live runs to reconcile against
SELECT id, parser_version FROM parse_runs
WHERE fetch_artifact_id = ?1 AND parser_name = ?2 AND status = 'ok'
  AND id <> ?3 AND superseded_by_parse_run_id IS NULL;

-- issued once per row, after the caller compares versions
UPDATE parse_runs SET superseded_by_parse_run_id = ?1 WHERE id = ?2;
```

The `status = 'ok'` filter in the SELECT matters: an error run is never
superseded and never supersedes, so leaving it out would mark failures as
retired by a later success and quietly change what "current" means for
`parse_runs` itself.

The comparison has two directions, and the reverse one is the reason the
function exists:

- If no live run is newer, every live run at a strictly older version is
  marked superseded by the new run, one `UPDATE` each. The count returned
  is the number of runs marked, which is what the `superseded` figure in
  the run summary reports.
- If a live run at a **newer** version already exists, the new run is
  marked superseded by that run instead, and zero older runs are marked.
  Its observations are written and permanently queryable, but they are
  born superseded. Running an old parser — a rollback, a stale worker, a
  reverted registry entry — therefore cannot quietly make stale readings
  current again. `test/pipeline.test.ts` runs `0.2.0` and then `0.1.0`
  against the same artifact and asserts that both parse runs and both
  observation sets exist while only the `0.2.0` output is current.

**No observation row is ever updated or deleted.** "Current" is therefore
not a column, not a flag, and not a state — it is a query. Since the
publication gate (`docs/publication-gate.md`) that query is membership in
`published_parse_runs`, the pointer `publishParseRun` moves in the same
transaction as the supersession above; the historical form, which the gate's
backfill and consistency check still compare against, had two conditions:

```sql
SELECT t.*
FROM transaction_observations AS t
JOIN parse_runs AS p ON p.id = t.parse_run_id
WHERE p.superseded_by_parse_run_id IS NULL AND p.status = 'ok';
```

`p.status = 'ok'` is not optional. Error runs are never superseded, so
they satisfy the first condition forever. They happen to carry no
observation rows today, which makes the omission harmless when joining an
observation table and wrong for any query over `parse_runs` itself; a
future error path that recorded partial output would make it wrong
everywhere. Every current view in `src/queries.ts` uses both conditions:
transactions, the latest-balance window function, positions, and
valuations. The balances page also renders a full history with no
predicate at all, marking the superseded rows, which is how a re-parse can
be compared against what it replaced.

`superseded_by_parse_run_id` is the one deliberate `UPDATE` in an
otherwise append-only design, and the schema comment says so. It is
defensible because it is data about parse lineage, not about the world: it
records which of our programs is the current reading of a blob. The blob
is untouched, the artifact row is untouched, and every observation either
version produced is untouched. Whether the same fact would be better
modelled append-only, as a `parse_run_supersessions` table, has not been
evaluated in this repository; the schema records the exception, not a
rejected alternative.

Practical rules that fall out of this:

- Bump the version whenever the output could change for any byte sequence
  the parser accepts, including bug fixes, added fields, renamed metrics,
  and changed locator formats. Editing a parser without bumping records
  two different programs under one identity, and no query can separate
  them afterwards.
- To roll back to older behaviour, publish a _higher_ version that
  restores it (`0.3.0` restoring `0.1.0` logic). Re-running the literal
  string `0.1.0` would either be skipped as already parsed, or, if that
  run had failed, insert a run that is immediately marked superseded by
  the live `0.2.0`.
- Supersession is keyed on `parser_name`. Renaming a parser leaves its old
  parse runs current forever, so a rename is a data decision, not a
  cosmetic one. If a parser is genuinely replaced by a differently-named
  one, the old runs must be superseded explicitly, or both readings stay
  current side by side.

## The observation tables

One physically separate table per shape, not a generic
entity-attribute-value table. The reason is that the shapes differ in what
must be non-null and what must be indexed: a position has a quantity and
no currency amount, a balance has a metric and an instrument, a
transaction has a counterparty and a provider status. An EAV table would
make all of those nullable strings, make every query a self-join, and make
it impossible to state a constraint like "a position always has a
quantity".

Six columns recur across all four shapes:

| column           | meaning                                        |
| ---------------- | ---------------------------------------------- |
| `parse_run_id`   | the only provenance link an observation has    |
| `source_account` | which account the parser attributes the row to |
| `as_of`          | the point in time the value describes          |
| `observed_at`    | when the source displayed or reported it       |
| `raw_locator`    | where inside the raw object this came from     |
| `extra_json`     | everything else the source said                |

`parse_run_id` carries the parser name and version, and transitively the
artifact, the raw object hash, the R2 key, and the fetch run. Nothing is
denormalized onto the observation row, so there is exactly one place a
provenance answer can come from. `fetched_at` is deliberately not repeated
here: it belongs to the artifact and is reachable through the join, which
keeps the three timestamps from being confused for each other.

### `source_account` is a placeholder, not a provider label

`schema.sql` comments the column as "the provider's own account label".
That comment is misleading and the code does not implement it. In all four
parsers `source_account` is a hardcoded constant that no provider ever
emitted:

```text
sbi-domestic-trade-records    sbi-securities:domestic
sbi-foreign-cash-positions    sbi-securities:foreign
sbi-foreign-cash-balances     sbi-securities:foreign
paypay-csv                    paypay
```

The provider's own account identifiers are carried in `extra` instead —
`sbi-foreign-cash-balances` puts the enclosing account object under
`extra.account`, whatever it contains — in the collector's current payload
that is only `accountKind`, since the GraphQL selection asks for nothing
else — so nothing is lost, but nothing is resolved either. The
column currently distinguishes datasets within a source, not accounts
within an institution. Reading a real account identity out of each payload
(several SBI account kinds; one Vpass card per collected card directory)
is phase 4, and some payloads may not carry it at all. The schema comment
should be corrected when that work lands.

Every current-state view partitions by source, even when two providers use
the same account label. Complete balance/position/valuation containers first
select the latest completely parsed snapshot by source, parser, dataset and
fetch unit; empty snapshots participate in this selection. Latest balances then
rank the rows within their source, parser family, unit, account, metric and
instrument. Historical post-transaction balance measurements retain their
separate event semantics. Valuations attach to positions only within the same
parse snapshot and provider record, including market-specific records with equal
security codes. `test/current-snapshots.test.ts` covers replacement, empty and
incomplete captures, source/unit isolation, and valuation membership;
`test/api.test.ts` also covers colliding account labels across institutions.

### `observed_at` is deliberately empty everywhere

All four parsers leave `observed_at` unset, and the reason is written into
the code:

> `observed_at` is deliberately left unset: this payload carries no
> timestamp stating when the source displayed the value. When the value
> was retrieved is `fetch_artifacts.fetched_at`, reachable through the
> observation's parse run, and copying it into `observed_at` would
> collapse two of the three distinct timestamps `docs/design.md`
> separates.

So the column exists, is documented, and is `NULL` in every row the PoC
writes. That is the correct state: the alternative is to alias it to
`fetched_at`, which would silently make the three-timestamp distinction
two timestamps wide. It stays empty until a payload is found that states
when the source displayed a value. `sbi-foreign-cash-positions` extends
the same reasoning to `as_of`, because the positions payload states no
time for the values it reports either.

### Shape-specific columns

- **transaction** — `external_id` (evidence, never a logical identity),
  `status` in the provider's own vocabulary, `currency`, `description`,
  `counterparty`, and the amount as `amount_minor` plus
  `amount_text`/`amount_scale`.
- **balance** — `metric` and `instrument`, with the same three amount
  columns.
- **position** — `security_code`, `security_name`, `market`,
  `quantity_text` plus `quantity_scale` (both `NOT NULL`), and the trading
  `currency`. A quantity is not money: it has no minor-unit column.
- **valuation** — `subject` (what is valued), `metric`, a `NOT NULL`
  `currency`, and the same three amount columns. Provider-reported only.

The dual amount representation on all three amount-bearing shapes is
deliberate redundancy: the text is the lossless transcription of what the
provider wrote, and the integer is the convenience form, present only when
the conversion is exact.

Balances name the unit column `instrument` while transactions, positions
and valuations name theirs `currency`. `docs/design.md` makes `instrument`
the central quantity-bearing concept and a currency merely one type of it,
so the split is a tension worth naming rather than letting a reader
discover. The defence is that at layer B the provider stated a currency
code, not an instrument identity; resolving codes to instruments is
phase 5. Whichever way it is unified later, it is a schema change plus a
re-parse, not a data loss.

### The schema

```sql
CREATE TABLE IF NOT EXISTS parse_runs (
  id                          INTEGER PRIMARY KEY,
  fetch_artifact_id           INTEGER NOT NULL REFERENCES fetch_artifacts(id),
  parser_name                 TEXT NOT NULL,
  parser_version              TEXT NOT NULL,
  parsed_at                   TEXT NOT NULL,
  status                      TEXT NOT NULL,  -- 'ok' | 'error'
  error                       TEXT,
  warnings_json               TEXT,           -- JSON array of warning strings
  superseded_by_parse_run_id  INTEGER REFERENCES parse_runs(id)
) STRICT;

-- One SUCCESSFUL parse run per (artifact, parser, version). Failed attempts
-- are deliberately not covered by this index: a parse that failed on a
-- transient condition must remain retryable at the same version, and a failed
-- attempt is itself evidence worth keeping.
CREATE UNIQUE INDEX IF NOT EXISTS idx_parse_runs_success
  ON parse_runs (fetch_artifact_id, parser_name, parser_version)
  WHERE status = 'ok';

CREATE INDEX IF NOT EXISTS idx_parse_runs_artifact
  ON parse_runs (fetch_artifact_id, parser_name);

-- "The source says: this transaction happened / is pending."
CREATE TABLE IF NOT EXISTS transaction_observations (
  id             INTEGER PRIMARY KEY,
  parse_run_id   INTEGER NOT NULL REFERENCES parse_runs(id),
  source_account TEXT NOT NULL,          -- the provider's own account label
  external_id    TEXT,                   -- provider id; NOT a logical identity
  status         TEXT,                   -- provider-shown status, verbatim domain
  amount_minor   INTEGER,                -- signed minor units; NULL if unparseable
  amount_text    TEXT,                   -- verbatim/high-precision amount, never lost
  amount_scale   INTEGER,
  currency       TEXT,                   -- ISO 4217 as the provider stated it
  description    TEXT,
  counterparty   TEXT,
  as_of          TEXT,                   -- the date the value describes
  observed_at    TEXT,                   -- when the source displayed/reported it
  raw_locator    TEXT NOT NULL,          -- locator inside the raw object
  extra_json     TEXT NOT NULL           -- everything else the source said
) STRICT;

CREATE INDEX IF NOT EXISTS idx_txn_obs_account
  ON transaction_observations (source_account, as_of);

-- "The source says: metric M of account A was N at time T."
CREATE TABLE IF NOT EXISTS balance_observations (
  id             INTEGER PRIMARY KEY,
  parse_run_id   INTEGER NOT NULL REFERENCES parse_runs(id),
  source_account TEXT NOT NULL,
  metric         TEXT NOT NULL,          -- 'buy_possible' | 'keep_cash' | ...
  amount_minor   INTEGER,                -- fiat path
  amount_text    TEXT,                   -- high-precision path (crypto etc.)
  amount_scale   INTEGER,
  instrument     TEXT NOT NULL,          -- currency / unit code as provider stated
  as_of          TEXT,
  observed_at    TEXT,
  raw_locator    TEXT NOT NULL,
  extra_json     TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_bal_obs_account
  ON balance_observations (source_account, metric, instrument, as_of);

-- "The source says: account A holds quantity Q of security S."
CREATE TABLE IF NOT EXISTS position_observations (
  id              INTEGER PRIMARY KEY,
  parse_run_id    INTEGER NOT NULL REFERENCES parse_runs(id),
  source_account  TEXT NOT NULL,
  security_code   TEXT NOT NULL,         -- provider's code, verbatim
  security_name   TEXT,
  market          TEXT,
  quantity_text   TEXT NOT NULL,         -- decimal string, never REAL
  quantity_scale  INTEGER NOT NULL,
  currency        TEXT,                  -- trading currency as provider stated
  as_of           TEXT,
  observed_at     TEXT,
  raw_locator     TEXT NOT NULL,
  extra_json      TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_pos_obs_account
  ON position_observations (source_account, security_code, as_of);

-- "The source says: this holding is worth V / has P&L L" — provider-reported
-- valuations only; our own computed valuations are a derived layer, not this.
CREATE TABLE IF NOT EXISTS valuation_observations (
  id             INTEGER PRIMARY KEY,
  parse_run_id   INTEGER NOT NULL REFERENCES parse_runs(id),
  source_account TEXT NOT NULL,
  subject        TEXT NOT NULL,          -- what is valued (security code, ...)
  metric         TEXT NOT NULL,          -- 'evaluation_amount' | 'evaluation_profit_loss' | ...
  amount_minor   INTEGER,
  amount_text    TEXT,
  amount_scale   INTEGER,
  currency       TEXT NOT NULL,
  as_of          TEXT,
  observed_at    TEXT,
  raw_locator    TEXT NOT NULL,
  extra_json     TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_val_obs_subject
  ON valuation_observations (source_account, subject, metric, as_of);

-- parse_run_id is the join column for every "which observations are current"
-- query, so each observation table is indexed on it.
CREATE INDEX IF NOT EXISTS idx_txn_obs_parse_run
  ON transaction_observations (parse_run_id);
CREATE INDEX IF NOT EXISTS idx_bal_obs_parse_run
  ON balance_observations (parse_run_id);
CREATE INDEX IF NOT EXISTS idx_pos_obs_parse_run
  ON position_observations (parse_run_id);
CREATE INDEX IF NOT EXISTS idx_val_obs_parse_run
  ON valuation_observations (parse_run_id);
```

Two notes for anyone applying this DDL, and one about what it lacks: the
production CORE schema has a fifth observation table,
`scheduled_payment_observations` (migration 0061), for payments a provider
says are still due (the MyJCB ショッピングスキップ払い page,
[ADR 0005 amendment (e)](adr/0005-myjcb-statement-state-from-page.md#amendment-2026-09-27-e-the-skip-payment-schedule-page-is-read-as-scheduled-payments)).
It is append-only like the four above; only the reported state on a date
reads it, listing its rows and adding nothing
([ADR 0019, scheduled payments amendment](adr/0019-dated-reported-state.md#scheduled-payments-amendment--2026-11-21)).

In CORE, each of the five observation tables, `observation_decimal_values`,
`parse_issues`, `parse_coverage_claims`, `parse_input_references`,
`price_observations` and `price_observation_claims` refuses an `UPDATE` and a
`DELETE` by trigger. Since migration 0105 each also refuses an insert that
collides with a stored key (`*_no_replace`), because SQLite's
`INSERT OR REPLACE` deletes the colliding row without firing `DELETE` triggers
while `recursive_triggers` is off (as Miniflare's D1 reports it), which rewrote
a stored observation and its amount past both guards. The keys checked are the
primary key, each unique key and, for `observation_decimal_values`,
`price_observations` and `price_observation_claims`, whose primary key is not an
integer, the hidden `rowid`. That check relies on `NEW.rowid` being -1 in a
`BEFORE INSERT` trigger when the insert names no rowid: SQLite documents the
value there as undefined, bun:sqlite and Miniflare's D1 both give -1, a test
pins it on bun:sqlite, and no writer names a rowid, so no stored row has -1.
Acquisition history, identity and the decision log already had the same guard on
their declared keys. Most acquisition-history tables are keyed by an INTEGER
PRIMARY KEY, which is the rowid, and their guards name it; `raw_objects`,
identity and the decision log keep a hidden rowid their guards did not check,
and since migration 0106 each of those tables, like every other table whose
guard left the rowid unchecked, has a second trigger that refuses a stored rowid
([design: mutation policy](design.md#mutation-policy)). No writer depends on a
collision: the Processor inserts observations, issues and coverage claims
without an id, and prices behind `WHERE NOT EXISTS`
(`packages/storage-d1/test/observation-no-replace-migration.test.ts`).

The `source_account` comment is reproduced from `schema.sql` as it stands
and is, as described above, not what the parsers do. The
`balance_observations.metric` comment is also stale: it names
`'buy_possible'`, while `sbi-foreign-cash-balances` emits
`buy_possible_amount`. Both comments should be corrected in `schema.sql`;
they are left here unedited so that this document and the file it quotes
can be diffed.

`schema.sql` contains no `PRAGMA` statements, deliberately, because D1
enables foreign keys by default and rejects the pragma. `src/store.ts`
issues `PRAGMA foreign_keys = ON;` on the connection instead. An
implementer running this file against a bare SQLite database must do the
same, or references are recorded and never enforced.

The PoC has no migrations. `src/store.ts` keeps a `SCHEMA_VERSION`
constant, checks it against `PRAGMA user_version`, and on a mismatch tells
the operator to delete the state directory and re-ingest. That is an
acceptable answer only because everything above the raw layer is
re-derivable, which is the same property the whole design rests on.

### `reward_observations` is unwritten, and the PoC is currently wrong about points

`reward_observations`, listed in `docs/roadmap.md` phase 3, remains
designed and unimplemented. The reason usually given — that no reward
evidence has been collected — is not true, and the deferral should not
lean on it.

The PoC's own PayPay fixture contains a limited-time point grant:

```text
2026/08/18 03:00:00,,120,,,,,PayPayポイント付与,PayPay,PayPayポイント,,本人,lp-0011223344
```

`docs/sources/paypay.md` records that limited-time points are labelled
`PayPayポイント`, the same as ordinary points, and that a transaction
number beginning with `lp-` identifies a limited-time point grant.
`paypay-csv` sets `currency: "JPY"` unconditionally, so this row is
recorded as a transaction observation of `amount_minor = 120, currency =
'JPY'` — 120 points stored as 120 yen. `docs/design.md` is explicit that
reward points and miles are not currencies, and that a provider-displayed
estimated value is that provider's valuation observation, never merged
into a balance. This is a live divergence between the reference
implementation and the design, and it is the concrete reason
`reward_observations` is needed.

What still justifies not writing the table yet is narrower: the columns
depend on payloads nobody has read. `docs/design.md` separates reward
units into four concerns — quantity, lots and expiry, conversion rules,
valuations — and the evidence that would settle their shape (PayPay's
limited-time point tab, the expired-points list, the expected-grant
calendar) is not collected by any path in this repository. The likely
shape is a quantity observation plus a separate expiry observation, with
provider "estimated value" reusing `valuation_observations`; that is a
hypothesis, not a decision. Until then the yen mislabelling is a known
defect with a bounded fix — a `paypay-csv` version bump and a re-parse —
and it belongs in the exit criteria, not in a footnote.

## Value handling

Fiat amounts are `INTEGER` minor units. `REAL` never appears. The PoC's
exponent table covers only the currencies its sources actually report:

```text
JPY 0    USD 2    AUD 2
```

An unknown currency has no exponent, and `amountToMinorUnits` returns
`undefined` rather than assuming 2. The helper refuses to guess in every
direction — measured behaviour, from `test/parsers.test.ts`:

| input        | currency | result                                  |
| ------------ | -------- | --------------------------------------- |
| `1,802`      | JPY      | `1802`                                  |
| `△100,000`   | JPY      | `-100000`                               |
| `(1,000)`    | JPY      | `-1000`                                 |
| `+300`       | JPY      | `300`                                   |
| `1,024.53`   | USD      | `102453`                                |
| `180,200.00` | JPY      | `180200`                                |
| `1.230`      | USD      | `123`                                   |
| `1.5`        | JPY      | `undefined` (precision would be lost)   |
| `1.231`      | USD      | `undefined`                             |
| `1024,53`    | JPY      | `undefined` (comma grouping is invalid) |
| `△-100`      | JPY      | `undefined` (two negative markers)      |
| `N/A`        | JPY      | `undefined`                             |
| `100`        | XYZ      | `undefined` (unknown exponent)          |

Thousands separators, a leading `+` or `-`, the `△`/`▲` negative marker
used by Japanese financial sites, and parenthesized negatives are all
handled, because they are display notation rather than meaning. Grouping
is validated before it is stripped: a source that writes `1024,53` means
1024.53, and removing the comma would inflate the value a hundredfold.
Trailing zeros inside the currency's scale are exact rather than precision
loss, so an export writing `180,200.00` for a JPY figure is not thrown
away. Negative zero is never produced.

`undefined` is not a failure path that discards data. The parser emits a
warning naming the field and the verbatim string, writes the row with the
amount column `NULL`, and keeps the original value in `extra_json` — and,
where the string is a well-formed decimal, in `amount_text`/`amount_scale`
as well. A later parser version can extract it without re-fetching
anything.

High-precision quantities are decimal strings plus a scale. `decimalText`
normalizes a JSON number-or-string into `{ text, scale }` and refuses any
JSON number that is not a safe integer: by the time a fraction reaches
JavaScript as a `number`, the decimal the provider wrote is already gone,
and a value beyond `Number.MAX_SAFE_INTEGER` has already been rounded by
`JSON.parse`. `decimalToMinorUnits` converts an exact decimal string into
minor units, or returns `undefined` if the currency is unknown, precision
would be lost, or the result leaves the safe-integer range; it validates
its own input rather than trusting it, so an empty string can never become
zero yen. Position quantities keep only the text form.

The same rule holds on the way out. `formatAmount` in `src/money.ts` renders
minor units through `BigInt` and string manipulation only, so an amount
never passes through floating point even on its way to a screen, and an
instrument with no known exponent is labelled `(minor units)` rather than
given a guessed scale.

Decoding is strict: `decodeUtf8` uses `TextDecoder("utf-8", { fatal: true
})`, so a mis-encoded artifact throws and becomes an error parse run
instead of silently producing replacement characters. There is no
Shift-JIS decoder yet, and there cannot usefully be one until the raw
layer carries a declared charset on the artifact: nothing today tells a
parser which decoder to select. The Vpass CSV path will need this, and the
decoding belongs in the parser rather than in the collector, since the
collector must store the original bytes (`docs/tooling.md`).

## Raw locators

Every observation records where inside the raw object it came from. The
five formats the PoC emits:

```text
json:$.records[0]
json:$.listSecuritiesBalances.securitiesBalances[0]
json:$.listSecuritiesBalances.securitiesBalances[0].evaluationProfitLoss
json:$.listForeignScheduleCashBalances.foreignCashBalances[0]
  .currencyCashBalances[0].foreignScheduleCashBalances[1].keepCash
csv:row=2
```

The prefix names the byte format and the remainder is a path within it.
CSV rows are 1-based counting the header as row 1, so the locator matches
what a spreadsheet shows.

A locator has one job: re-find the value inside _these_ bytes. It does not
have to survive a new fetch, because it never refers to one. Raw objects
are content-addressed and immutable, so a positional index into
`records[0]` cannot drift — the same sha256 always has the same element
there. Positional locators into a live page would be worthless; into a
fixed blob they are exact.

The granularity rule is to point at the smallest node that contains
everything the observation asserts. A transaction built from several
fields of one record points at the record; a balance measurement built
from one field points at the field.

The valuation locator is the exception, and it is worth naming rather than
hiding. `sbi-foreign-cash-positions` derives up to four valuations —
`evaluation_amount`, `evaluation_profit_loss`, `frn_evaluation_amount`,
`frn_evaluation_profit_loss` — from one `evaluationProfitLoss` object, and
gives all four the locator of that object rather than of the individual
field each one read. Four observations therefore share one locator. It is
still exact in the sense that matters (the value is inside that node) but
it is coarser than the rule asks for, and telling the four apart requires
the `metric` column. Tightening it to
`...evaluationProfitLoss.frnEvaluationAmount` is a locator-format change
and therefore needs a version bump, which is the machinery working as
intended.

Deliberately minimal: the strings are JSONPath-like but the PoC ships no
resolver. The browse UI prints the locator next to the raw object rather
than evaluating it and highlighting the bytes. A resolver is a small,
well-scoped addition and would make provenance visibly verifiable rather
than merely recorded.

## The first parsers

Four exist in `packages/parsers/src/parsers/`, all at version
`0.2.0`.

**`sbi-domestic-trade-records`** consumes the `domestic-trade-records`
dataset written by `services/collector-sbi-securities`, whose body is
`{ records, hasMore }` with each record keeping the source table row in
`rawCells`. Every record becomes one transaction observation in JPY, with
`as_of` from `tradeDate` when it is a calendar `YYYY-MM-DD` date (any other
stated value is a warning and no `as_of`, 0.2.2), `description` from
`rawCells[1]` (falling back to `issueName`), and the whole record spread
into `extra`. The amount is
accepted as a display string or as a JSON number, and the verbatim form is
kept in `amount_text` even when it does not resolve to minor units. It
does not decide the sign from the trade type, and it does not treat the
record `id` as a provider identity: the collector computes that id as a
row fingerprint plus an occurrence counter
(`services/collector-sbi-securities/src/main-site.ts`), so the parser tags it
`_kogane.externalIdOrigin: "collector-fingerprint"`. A record that is not
an object still produces a row carrying `_kogane.unparsedElement`.
`hasMore: true` is a warning, never an invitation to fetch the next page.

**`sbi-foreign-cash-positions`** consumes the `foreign-cash-positions`
dataset, the GraphQL `data` object of `GetSecuritiesBalanceList`. Each
balance element yields one position observation and up to four valuation
observations.

The currency attribution of those valuations is an unconfirmed working
assumption, recorded as such at the top of the parser:

> Working assumption, to be confirmed against real R2 payloads on first
> re-parse: `evaluationAmount` / `evaluationProfitLoss` are JPY figures
> and the `frn*` variants are denominated in `currencyCode`. If this turns
> out to be wrong, bumping the parser version and re-parsing corrects
> every observation; that operation is exactly what the pipeline exists to
> prove.

It is inferred from field naming, not observed — no document in
`docs/sources/` states it — and it should be read as this document's
worked example of why versioned re-parse exists rather than as settled
fact. It is a cheap assumption precisely because it is cheap to withdraw:
one version bump and one sweep correct every historical observation, and
the superseded readings stay queryable for comparison.

The rest of the parser refuses to guess in the same style. A quantity that
is not an exact decimal — a JSON float, for instance — does **not** cost
the holding: the position is emitted with `quantity_text = ''` and
`quantity_scale = 0`, a warning names the field, and the unreadable value
and all its siblings survive in `extra`, because a holding must never
disappear because one field was unreadable. A missing `securitiesCode`
warns and leaves the code empty. A missing `currencyCode` means the `frn*`
valuations cannot be denominated, so they are not emitted at all and a
warning says so; their values remain reachable on the position's `extra`.
It does not decide whether the provider's valuation is right — that
comparison is the whole point of keeping provider-reported and derived
valuations apart.

**`sbi-foreign-cash-balances`** consumes the `foreign-cash-balances` dataset,
the `data` object of `GetForeignCashBalance`. It walks accounts -> currency
entries -> schedule rows and emits one balance observation per provider metric
of the current business day's row (`daysLater` 0; the later days' rows are
carried in `extra.laterDays`, 0.2.3) — `buy_possible_amount`, `keep_cash`,
`transfer_possible_amount`, `remaining_buy_possible_amount`, `amount_pay_value`
— with `instrument` from `currencyCode`, `as_of` from `businessDate` when it is
a calendar `YYYY-MM-DD` date (any other stated value is a membership issue and
no `as_of`, 0.2.2). An empty `transfer_possible_amount` or `amount_pay_value` is
a field gap (0.2.3). Each observation carries the
`{ account, currencyEntry, row }` context in `extra`. It does not decide which
of the five is "the" balance. All five coexist, which is what `docs/design.md`
means by balances being measurements rather than columns. It is also the parser
whose container handling is described above: malformed containers are warned
about and skipped, not turned into placeholder rows.

**`paypay-csv`** consumes the official consumer CSV documented in
`docs/sources/paypay.md`, ingested through the `ingest-file` path. Each
data row becomes one transaction observation (a row of separators only is
skipped with a warning, 0.2.4): outgoing amounts negative,
incoming positive, and the overseas amount, currency, conversion rate, and
country left decomposed in `extra`, never folded into the JPY figure — the
same rule `smcc-meisai-scraper` already follows for foreign card use.

Its column mapping is load-bearing and is not positional. Columns are located in
three passes (0.2.4): first every column whose trimmed label is exactly the one
the parser expects (`取引日`, `出金金額（円）`, `入金金額（円）`,
`海外出金金額`, `通貨`, `変換レート（円）`, `利用国`, `取引内容`, `取引先`,
`取引方法`, `支払い区分`, `利用者`, `取引番号`); then, for a field still
unplaced, the first free column whose label contains its distinguishing
substring (`取引日`, `出金`, `入金`, `海外`, `通貨`, `レート`, `利用国`,
`取引内容`, `取引先`, `取引方法`, `支払い区分`/`支払区分`, `利用者`,
`取引番号`), where neither JPY amount column matches a label containing `海外`;
and last the documented position. The expected labels are the ones the synthetic
fixtures use; `docs/sources/paypay.md` lists the columns by meaning, not by
exact label. Position is used only as a fallback, and every fallback is warned
about, as is a column found at a position other than the documented one and any
header column the documentation does not list. The parser throws outright if the
header does not mention `取引日`. The reason is in `docs/sources/paypay.md`,
which lists the 13 documented columns and then leaves it as an open acceptance
gate whether the current export still matches them: a purely positional mapping
would silently invert an amount if PayPay ever reordered the outgoing and
incoming columns. The suite pins this with a header whose two amount columns are
swapped, and asserts the payment is still recorded as negative.

It does not decide what a row with both an outgoing and an incoming amount means
(warning, amount left empty), does not decide what a row stating neither means
(warning), does not decide what an amount that carries its own sign means in
either column (`-`, `+`, `△`, `▲` or parentheses; since 0.2.2 a closed warning
naming the column and no value, amount left empty; 0.2.0 and 0.2.1 negated a
signed outgoing value, so `-100` read as an inflow, and transcribed a signed
incoming one), and does not decide that two rows sharing a transaction number
are one event; the fixture deliberately contains a refund reusing the original
payment's number, and both rows survive intact. It also, today, records point
grants as yen — see the `reward_observations` discussion above.

**`mobile-suica-sf-history`** consumes only the Mobile Suica collector's UTF-8
normalized `sf-history` JSON. The Shift-JIS `sf-history-html` remains the
sanitized provider capture and `collection-summary` remains collection
metadata; registering neither avoids producing the same financial row twice.
The normalized row's signed `amount` becomes a JPY transaction without
re-inference from `kind`, and its `balance` becomes a separate
`sf_balance_after_transaction` observation. A carryover row with no amount
therefore contributes its reported balance but does not invent a transaction.

The root envelope, one-page cardinality, 100-row boundary, row enum, date order,
display-text/normalized-integer agreement, and previous-day boundary are exact.
Current payloads require `complete: true`; legacy payloads without that field
are warned and accepted only below 100 rows. Empty history is valid. Each full
row survives in `extra`, `json:$.rows[index]` locates both observations, and
`_kogane.derivedFromDataset` records lineage back to `sf-history-html`.
Provider rows are newest first, but observations are emitted oldest first so
the highest append-only id identifies the latest balance when dates tie.

The public source says 26 weeks, while a read-only production aggregate found
a successfully imported normalized row outside that window. The parser warns
and preserves it pending source investigation; hard rejection or silent
truncation would both discard valid captured evidence.

### Vpass JSON statement observations

`vpass-statement-page` is the sole financial Layer B route for the
collector's sanitized `statement-page` JSON. CSV is not an intermediate:
the Android member API response models expose the named unsettled fields, and
the app's item mapping identifies the positional settled rows directly.

For `WebMeisaiTopDisplayServiceBean`, provider row families `45`, `4C`, and
`4K/002` are validated as heading/total/comment presentation rows and emit no
transaction. `4K/005` maps date, merchant, JPY amount, and payment type from
`data[3..6]`; `4K/007` adds the retained foreign-currency positions. For
`CustomizedMeisaiAnsDisplayServiceBean`, the parser reads the named
`riyouDate`, `kmName`, `riyouKin`, `uriageKbn`, payment, conversion, and
foreign-use fields. Unknown row subtypes and unknown object-key shapes fail
the entire artifact instead of being silently dropped.

Layer B also rechecks the successful provider result code rather than trusting
the fetch-run label alone. For every positional row, `rowType`, `columnsSize`,
`columnsSizeS`, and `maxIndex` must agree with `data`. Production aggregates
establish exact lengths of five for `45` and four for both `4C` and `4K/002`,
including their required label/comment slots; a superficially familiar prefix
with a different layout is therefore not discarded as presentation. The
customized family is bound to `top-000` followed by positive-index `answer`
pages. Its observed `pageFlg`, integer field types, and statement month must
match the artifact. No unobserved meaning is inferred between its count fields
and row cardinality.

The provider expresses card liability as positive for a purchase and negative
for a refund. Layer B applies exactly one inversion so Kogane transactions use
outflow-negative/inflow-positive. The positional `4K/005` shape has been
observed with an empty provider amount; that row remains an amountless
transaction with a parse warning rather than being assigned a guessed zero.
Both families retain the complete provider row and explicit sign/mapping
provenance in `extra`.

The payment-type fields (`data[6]` on the web family, `bunkatsuYaku` on the
customized one, each also copied to `description`) are one-digit provider
codes in production, not wording, and they are two different fields. Every web
row carries a full-width `１` (6,053 rows) or an empty text (230); every
customized row carries `0` (2,395), never `1` (read-only aggregate counts over
every row this parser wrote to CORE, 2026-09-24). The parser keeps both
verbatim. The provider documents neither field's code table: card purchase
recognition accepts the web code `1` and, on the owner's confirmation
(2026-09-25) that it is a single payment, the `bunkatsuYaku` `0`; every other
value stays unsupported until it is observed and confirmed
([single payment, per source](economic-events.md#single-payment-per-source)).

The finalized web family's header (`webMeisaiTopK3Vo`) also yields one
`credit_statement_payment_amount` balance per card-month, on page zero only
and not while `saiseiStatus` is `1` (still being created): the amount from
`payTotal`, `_kogane.period` from `seikyuYm` (which must equal the artifact's
month) and `_kogane.paymentDate` from `shiharaiDate` (a `YYYY年M月D日` calendar
date). The customized family's `shiharaiKin1/2/3` yield no total. The total's
`as_of` is the first day of the `seikyuYm` month (`YYYY-MM-01`), not
`shiharaiDate`. The MyJCB statement total differs: its `as_of` is the dated
`お支払い金額合計` due date and its period is that date's month. The Vpass
parser does not require `shiharaiDate` to fall in the `seikyuYm` month; a
synthetic test (`vpass-statement-total.test.ts`) keeps a `2026-09-01` payment
date under a `2026-08` period.

No statement consumer reads this `as_of`. The view `card_statement_facts`
(migration 0044) and the dated statement facts take `_kogane.period` and
`_kogane.paymentDate`, and so do the settlement sweep's three-day debit window
and readiness ([card settlements](card-settlements.md)), reported-state
payables and the card purchase statement links. The due date and both sides of
the debit window are civil dates in `Asia/Tokyo`, so no instant conversion or
month boundary is involved. Only the generic balance and observation views
read `as_of`: the latest-balance query ranks a card's statement totals by it
(its fetch unit is the card), so the newest statement month is the one listed,
the balance projection types `YYYY-MM-01` as a provider local date, and the
balance history and observation detail pages print the stored value. Those
pages therefore show the statement month's first day as the 基準日 (on the
latest-balance page with local-date precision), which is a day the provider
did not state; the due date is not shown there. This is a limit of the parser
today. Moving `as_of` to `shiharaiDate` would be a parser release: like
[1.2.0](#vpass-page-qualified-external-ids-statement-parser-120), its re-parse
would give every Vpass statement row a new observation under a new parse run
and rewrite nothing stored.

The provider issues no row id. A transaction's external id is
`vpass:<card>:<month>:<family>:<fingerprint>:<occurrence>` on the first page
(`top-000`) and
`vpass:<card>:<month>:<family>:<fingerprint>:<page>:<occurrence>` on every later
page (`top-001`, `answer-001`, ...), where the fingerprint hashes the sanitized
row with the card, month and family, and the occurrence counts byte-identical
rows within that one page artifact. The page segment exists since 1.2.0 and
keeps identical rows on different pages apart; `_kogane.identityOrigin` states
which form a row carries. The id is a collector fingerprint, not a provider
identifier, and a row the provider moves across a page boundary between captures
gets a new one. See
[the 1.2.0 release note](#vpass-page-qualified-external-ids-statement-parser-120).

The card label comes from Layer A's `fetch_units.unit_key`, not from redacted
card data. The PoC mirrors it as `fetch_artifacts.fetch_unit_key`; schema v6
migrates existing v2-v5 stores by adding the nullable column. Its run-directory
manifest contract accepts bounded nested artifact paths and carries each
declared `fetchUnitKey` into the artifact, so this identity is reproducible by
normal PoC ingestion rather than injected only by parser tests. Current Vpass
transactions select all pages from the latest successful card-month snapshot.
A newer empty snapshot therefore clears older current rows without deleting
the append-only evidence or observations. Pending customized and posted web
rows remain separate; matching them belongs to the reconciler, not Layer B.

The latest snapshot is chosen per card and statement month regardless of the
producer, so a parsed capture of the Vpass collector (`collector-vpass`) would
replace the importer's capture of the same card-month. Its rows carry the same
`vpass:card-NNN` source account. When the collector held the binding key and
the responses carried the card tuple, its run holds a trusted card binding of
its own (migration 0055), identity policy 2 maps the rows to the card token's
account entity, which is the importer-era entity for the same token, and card
purchase recognition retires the importer-era events of that card-month and
recognises the collector's once on the same account. Without a binding the
rows map to run-scoped unresolved accounts and recognition skips them as
`account_not_resolved`. The collector's statement pages are registered without
a parser dataset, so none is parsed today
([ADR 0023](adr/0023-vpass-collector-card-binding.md#amendment-option-3-implemented)).

The checked-in remote read-only canary validates the source R2 manifest and
pagination contract first, then invokes the same parser with the Layer A card
unit. It emits only aggregate counts and structural key/code shapes; object
keys, hashes, credentials, bodies, merchants, dates, and financial values never
leave the audit worker, and the source bucket is never written or deleted.
The 2026-09-07 production run scanned 379 objects and all 95 strict run records
(92 successful and three failed) without a structural or parser failure. The
successful records contained 2,527 statement artifacts and produced 3,302
transactions; 90 observed amountless `4K/005` rows were retained with warnings.
The three failed records contained 129 statement artifacts and produced zero
observations. Presentation-only rows explain the remaining difference between
the 4,098 validated provider rows and emitted transactions.

## Testing

`bun test` is 63 pass, 0 fail across three files, and `bunx tsc --noEmit`
is clean. `bun src/demo.ts` ingests 4 artifacts from 2 sources and produces
28 observations across 4 parse runs: 8 transaction, 10 balance, 2
position, 8 valuation.

The fixtures live under `tests/fixtures/observation-pipeline/`:

```text
fixtures/sbi-securities/2026-08-20/run-20260820-210000-poc01/
    manifest.json
    domestic-trade-records.json
    foreign-cash-balances.json
    foreign-cash-positions.json
    yen-detail-history.json
fixtures/paypay/paypay-transactions-202608.csv
```

The SBI fixture is shaped like the collector's output but is not a copy of its
R2 layout, and the difference is worth stating so nobody writes an importer
against the fixture. `services/collector-sbi-securities` writes to
`raw/sbi-securities/YYYY/MM/DD/<runId>/` — three date segments and a UUID run id
— where the fixture uses one date segment and a readable run name. The
ingestible demo fixture holds four of the seven datasets the collector emits:
`yen-detail-history`, `domestic-trade-records`, `foreign-cash-positions`, and
`foreign-cash-balances`. The other collector datasets are
`account-assets-current`, `domestic-cash-positions`, and
`foreign-trade-records`. What _is_ faithful is the manifest: it carries the
collector's own `schemaVersion` `sbi-worker-poc-v1`, one entry per artifact with
`dataset`, `key`, `sha256`, `bytes` and an optional `window`, and its `key`
values spell out the real R2 layout. `ingestRunDirectory` reads `<dataset>.json`
beside the manifest and verifies every hash before writing anything. The PayPay
fixture is a single CSV, ingested through `ingestFile`.

The remaining three dataset shapes have separate anonymous parser-boundary
fixtures under `fixtures/sbi-parser-boundaries/`. They deliberately have no
manifest, object key, or evidence digest. Their contracts were checked with a
read-only aggregate audit of the live R2 source: only keys, JSON types,
container shapes, and the fixed-width format were inspected; payload bodies
and financial values were neither printed nor committed.

`sbi-domestic-cash-positions` decodes the collector's header-stripped F2631
payload by Shift-JIS byte widths and rejects count/length, market, account-type,
and display-trend drift. The record-relative `+118`, `+141`, and `+390` bytes
are the provider's strict `U` / `D` / `F` display trends; they never supply an
amount sign. Acquisition unit price (`+119..129`), current price (`+130..140`),
and the later provider `kaitsukePrice` (`+299..314`) remain separate valuation
metrics. The observed two-hyphen unit-price placeholder is retained as provider
context and emits no zero-valued valuation. The deposit-type code is part of
`sourceAccount`, so the same security held in specific, general, and NISA
accounts cannot collide when positions are joined to valuations.
`sbi-account-assets-current` keeps each provider summary view/category distinct
rather than merging similar totals. `sbi-yen-detail-history` uses the provider
`did` as its transaction identity and refuses truncated or count-inconsistent
pages. `sbi-foreign-trade-records` validates the complete GraphQL page chain and
assigns a deterministic fingerprint of the trade's own fields plus an occurrence
ordinal because the provider supplies no transaction id; identical legitimate
trades remain distinct, while rerunning the same parser version is still
idempotent at parse-run level. Since 1.1.0 the fingerprint leaves out the
security's name, RIC and listing status
([release note](#sbi-securities-a-foreign-trade-keeps-its-external-id-when-its-security-is-renamed-or-delisted-trade-records-110)).

SBI domestic parser `1.0.1` and yen-history parser `1.0.2` also handle the
verified production response forms. The domestic collector requests MTS offset
zero and limit 999 in `services/collector-sbi-securities/src/sbi.ts`; its
response index can be the end cursor, equal to the total record count, rather
than zero. The parser accepts either endpoint only when the emitted record count
equals the total and the exact record/trailer byte layout passes. Interior
cursors and suffix-only pages still fail. Legacy yen-history direct responses
are accepted only as a provably complete single page: page 1 of 1 (or the
documented empty 0/0 form), row count equal to total count, and explicit
provider-limit flags false. The exact older direct-page schema with only
`isExceededMaxCount` is also accepted when that flag is explicitly false;
missing all limit evidence still fails. Its provenance records
`providerLimitFlag: isExceededMaxCount`. Canonical bundles continue to require
both agreeing flags. All existing bounds, schema, decimal, identity, and date
checks still run. These observations point to `json:$.depositRecordList[...]` in
the original bytes; bundled captures retain their
`json:$.pages[...].depositRecordList[...]` provenance. A failed legacy parse
alone is not evidence that collection was incomplete; inspect the latest source
pagination and byte-layout metadata before making that conclusion.

The fixtures are synthetic. The repository is public and every real
payload is personal financial data, so committing captures is not an
option (`docs/account-inventory.md`). What the fixtures reproduce is the
structure — field names, nesting depth, Japanese display strings, the `△`
marker, a limited-time point grant, a refund reusing a transaction number
— with invented values. The honest consequence: a green fixture proves the
parser handles the shape we believe the source has. It cannot prove the
shape is right. Only running the parser against the real R2 evidence can
do that, which is why it is an exit criterion below and not a test.

A parser test asserts four things:

1. Selection. `accepts` is true for its own dataset and false for a
   sibling dataset from the same source.
2. An exact golden parse. The observation count, and the exact values of
   the fields that matter: amounts in minor units, `as_of`, the
   `raw_locator` string, and at least one `extra` key proving the
   never-drop rule.
3. Warning behaviour on malformed input. The typed field is empty, the
   verbatim value is in `extra`, a warning names the field, and the row
   survives — or, for a malformed container, the warning names the
   locator and the observation count is asserted to be zero.
4. An error, not a crash, on a wrong-shape artifact. `parse` throws; at
   pipeline level that becomes a parse run with `status='error'`, the
   message stored, and zero observations written.

`test/pipeline.test.ts` covers the layer boundaries rather than the
parsers: run-directory idempotence, one blob for identical bytes ingested
under two names, a re-fetch of unchanged bytes recorded as a second
confirmation, and three rejection paths that must leave nothing behind (a
manifest hash mismatch, a missing file, a dataset listed twice) because a
run row written ahead of a failure would make every later attempt a silent
no-op. On the parse side it covers the no-op re-parse, supersession on a
version bump with both observation sets still present, the error parse
run, an error run neither superseding a good one nor blocking a retry at
the same version, an older version failing to make stale output current, a
failed observation insert leaving no partially-parsed `ok` run, and a
missing blob failing only its own artifact rather than the sweep.

`test/api.test.ts` covers the browse layer: exact amount formatting
including values that only an exact implementation gets right, the
derived-not-stored latest-balance view, provider text escaped rather than
emitted as markup, a superseded run hidden from current views while
remaining reachable through its artifact, raw bytes served verbatim but
inert (`content-security-policy: sandbox`, `nosniff`, and a stored content
type containing CRLF neutralized), routing and method rejection, and the
two-institution label collision described earlier.

## Re-parsing as an operation

Re-parsing all historical evidence with a newer parser is a routine
operation, not a migration.

**What an operator runs.** In the PoC: edit the parser, bump its `version`
constant, run `bun src/parse.ts`. In production the same loop lives in a
Worker or queue consumer reading blobs from R2 and writing to D1, over a
selected set of artifacts — by source, dataset, or date range. That
selection does not exist yet: `src/parse.ts` loops over every artifact and
every registered parser with no filter, no batching, no concurrency, and
no resume. That is fine for four artifacts and wrong for a full backfill.

**What it costs.** One blob read and one parse per accepted artifact —
linear in artifacts, not in observations. Storage grows by one full copy
of that parser's observations, permanently, because nothing is deleted.
The number of artifacts a real sweep would touch is not recorded in this
repository; both collectors deployed when this was written ran on a daily
Cron (`0 21 * * *`; collection now runs on Processor alarm schedules,
[ADR 0039](adr/0039-alarm-schedule-management.md)), and
`services/collector-sbi-securities`'s README recorded a backfill invocation
as `scripts/backfill.sh 2024-08-28 2026-05-29`, a script it now lists as
retired. At
that horizon a retention policy for superseded observations becomes a real
question, and it is one this document leaves open rather than answering by
assertion.

**What it changes.** One new `parse_runs` row per artifact, the new
observation rows, and one `UPDATE` per previously-current parse run. No
existing observation row is touched.

**How to verify it worked.** For a forward version bump, the summary line
should show `parsed` equal to the number of accepted artifacts, `skipped`
zero, `errors` zero, and `superseded` equal to the number of
previously-current runs. `superseded` is zero rather than equal when a
newer version is already live — that is the out-of-order case, not a
failure, but it means the figure only reads as an invariant when the bump
really is forward. Then:

```sql
-- must return no rows: at most one current successful run per (artifact, parser)
SELECT fetch_artifact_id, parser_name, COUNT(*) AS current_runs
FROM parse_runs
WHERE superseded_by_parse_run_id IS NULL AND status = 'ok'
GROUP BY fetch_artifact_id, parser_name
HAVING current_runs > 1;

-- must return no rows: every current observation has a locator
SELECT o.id FROM transaction_observations AS o
JOIN parse_runs AS p ON p.id = o.parse_run_id
WHERE p.superseded_by_parse_run_id IS NULL AND p.status = 'ok'
  AND (o.raw_locator IS NULL OR o.raw_locator = '');

-- not an invariant, but the only place failures are visible: error runs are
-- never superseded and never appear in a current view
SELECT id, fetch_artifact_id, parser_name, parser_version, error
FROM parse_runs WHERE status = 'error' ORDER BY id;
```

Finally, compare current observation counts per shape against the previous
version's counts. A difference is expected when the parser changed, and
its direction should match the change that was made; an unexplained
difference is the signal that the bump did something other than intended.
`bun src/serve.ts` shows the same thing by hand: the new parse run current, the
old one marked superseded, both readings still reachable from the
artifact, and each run's warnings listed beside its observations.

## Exit criteria

Phase 3 is done when:

- Every dataset the deployed collectors emit either has a parser or an explicit
  recorded decision not to parse it yet. All seven SBI securities datasets and
  Vpass statement pages now have parser routes. The current registry and the
  source-specific evidence-only decisions are listed in
  `docs/research/observation-pipeline-poc.md`; MoneyForward remains pending
  separately.
- Parsers have been run against the real R2 evidence, not only fixtures,
  and the results have been eyeballed against the provider's own screens
  for at least one period per source.
- The SBI valuation currency attribution has been confirmed against a real
  payload, or corrected by a version bump and a re-parse.
- The PayPay export's current column set has been checked against
  `docs/sources/paypay.md`, and any header-fallback warning the real file
  produces has been resolved rather than tolerated.
- Reward evidence is no longer recorded as fiat: either
  `reward_observations` exists, or `paypay-csv` stops labelling point
  grants `JPY`.
- Artifacts carry a declared encoding, or there is a recorded decision
  that strict UTF-8 with an error parse run is acceptable for every source
  in scope.
- A version bump plus full re-parse has been executed end to end and
  verified with the queries above.
- Every observation carries a `parse_run_id` and a non-empty
  `raw_locator`, checked by query rather than by assumption.
- Golden fixture tests and the type check run in CI.
- No interpretation has leaked into layer B: no cross-source identity, no
  pending/posted merging, no computed valuations, no canonical categories.

## Open questions

- **SBI evaluation currency.** `sbi-foreign-cash-positions.ts` documents
  the working assumption that `evaluationAmount` and
  `evaluationProfitLoss` are JPY figures while the `frn*` variants are
  denominated in `currencyCode`. Nothing in `docs/sources/` confirms it
  and no real payload has been checked. If it is wrong, every affected
  observation is corrected by a version bump and a re-parse, which is
  precisely the operation the pipeline exists to make routine.
- **PayPay CSV column set.** `docs/sources/paypay.md` carries this as an
  open acceptance gate: whether the current export still has exactly the
  13 documented columns is unverified. `paypay-csv` is built to survive
  being wrong about it — header-label matching, warned positional
  fallback, undocumented columns reported — but one real export settles
  it.
- **Reward units.** Point grants are recorded today as JPY transactions,
  contradicting `docs/design.md`. The fix direction is clear; the shape of
  `reward_observations` is not, because the payloads that would settle it
  (limited-time point tab, expired-points list, expected-grant calendar)
  are not collected by any path in this repository.
- **`observed_at` has no source yet.** All four parsers leave it unset,
  deliberately. Whether any collected payload states when the source
  displayed a value is unknown; until one does, the column stays empty
  rather than being aliased to `fetched_at`.
- **`source_account` identification.** It is a per-parser constant in the
  PoC and `schema.sql`'s comment on the column does not match that.
  Reading real account identity out of each payload is phase 4, some
  payloads may not carry it, and the schema comment should be corrected
  when the answer is known.
- **Artifact encoding.** The raw layer records no charset, so a
  Shift-JIS artifact can only fail loudly. Adding a declared encoding to
  the artifact is a layer-A change (`docs/raw-store.md`) that phase 3
  depends on for the Vpass CSV path.
- **Metric vocabularies.** Metric names are the provider's own fields
  transliterated to snake_case tokens, with no mapping to a shared
  vocabulary, because mapping is interpretation. The boundary is worth
  restating when a second broker reports something that looks like
  `keep_cash` but is not.
- **`instrument` versus `currency`.** `docs/design.md` makes `instrument`
  the central concept; layer B currently records a currency code on three
  of four shapes because that is what the provider stated. Whether the
  column names converge before phase 5 is undecided.
- **Selection and batching for a large re-parse.** `src/parse.ts` has no
  filter, batching, concurrency, or resume. What the production loop
  selects on, and how it resumes after a partial sweep, is unspecified.
- **Retention of superseded observations.** Nothing deletes them, by
  design. Whether that stays true at several years of daily evidence, and
  what a defensible archival rule would look like, is undecided — as is
  whether supersession should eventually be modelled append-only instead
  of as one nullable column, an alternative the repository records no
  evaluation of.

### Remaining GlobalPass shape investigation (2026-09-08)

A read-only replay of all 22 then-rejected `global-pass-activity@1.0.0`
artifacts verified each object's checksum and byte count before parsing. Twenty
have no tables and were rejected by the activity-table cardinality check. All 22
have one month selector, no password inputs, and no identified Turnstile or
error markup. The zero-table representative has the six-form statement-shell
template and an empty `informationMsg` element; an explicit, audited
empty-result marker was not established. It is an unsupported selector-only
statement shape, not proof of an empty month or a failed collection.

The other two captures contain the normal outer activity table plus nine compact
and nine expanded transaction views, and an additional two-header, one-data-cell
table including a `Transaction Detail` header. They fail the unclassified-table
guard. That additional template may contain financial information and must not
be ignored just to admit the other rows. A follow-up should map its enclosing
row, date/status and relationships to the other views using existing stored
evidence, then add a synthetic fixture and exact parser contract. For zero-table
pages, establish the provider's explicit empty-state evidence or collection
readiness signal before adding empty-snapshot support. The parser remains
unchanged and these captures remain visible as parse failures with raw evidence.
No live financial-institution requests were used for this diagnosis.

Update 2026-10-04: the owner's live round-8 observation established the
explicit empty state (no Found line, no pager, no table), and
`global-pass-activity@1.2.0` reads such a page as no rows
([above](#global-pass-empty-months-are-read-as-no-rows-activity-parser-120)).
The zero-table captures above that show no pager and no Found line parse `ok`
with no row under 1.2.0; the unclassified-table captures stay refused. In
production (2026-10-05) 1.2.0 read 20 of the 22 `ok` with no row and still
refuses 2
([above](#global-pass-empty-months-are-read-as-no-rows-activity-parser-120)).

## My Digital Connect inquiries

[ADR 0148](adr/0148-mufg-card.md) binds both projections to an opaque
card alias. The billing overview records two labelled amounts, each
with a due day, and one exchangeable point display. A card whose page names no
points has none (since 1.0.2). The confirmed
detail is scoped to a payment month and preserves separate usage days.
Neither dataset states full account history or an actual bank withdrawal.
An empty or unrecognized shape cannot retire a prior snapshot. Since 1.0.1 a
usage line counts the full-width `１` payment and has a month note such as
`１月分`, which is not interpreted. Since 1.0.2 a day or a note's month is read
with or without its leading zero, and the note is given without it. Since 1.0.3
the note can be blank (`null`), and a usage line or the confirmed amount can be
negative, as the page shows it. The status of such a line stays
`reported-usage`, because the page does not say why it lowers the bill. Since
1.0.4 a table without the payment count is read too; its lines have
`paymentCount` `null`.

Since 1.0.5 the parser `mufg-card-unconfirmed-usage` reads the month whose bill
is not confirmed yet, which has the same tables. Its lines have the status
`reported-unconfirmed-usage` and can still change or go. They are the same
purchases as the confirmed lines of that payment month, so Transactions lists
one of the two ([read model](read-model.md)), and nothing adds them to a bill.
