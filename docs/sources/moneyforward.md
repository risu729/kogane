# MoneyForward ME collector source record

> Dated source research and implementation notes. Earlier runtime/schedule
> claims may be superseded by later changes. See the
> [research scope](README.md), [current status](../current-status.md) and
> [schedules](../schedules.md) before using these notes as operational
> instructions.

- Research dates: 2026-08-31, 2026-09-07 (Asia/Tokyo)
- Canonical source: `moneyforward-me`
- Collector: `services/collector-moneyforward`
- Scope: linked institution lists, account details, latest 12 months of monthly
  statement fragments in authenticated MoneyForward ME screens
- Out of scope: adding/deleting links, transfers/payments/transactions,
  MoneyForward settings changes, claims of completeness equivalent to official
  provider statements

## Conclusion

Use MoneyForward ME as supplementary snapshots while official financial
institution sources are inaccessible. This is data MoneyForward
retrieved/normalized/displayed, not a guarantee of each institution's official
raw responses, complete periods, pending/posted states, transaction IDs, or
completeness immediately after refresh. Retain canonical source
`moneyforward-me` centrally; do not relabel it as SMBC, Vpass, or other official
sources.

Existing collectors create new sessions every run using stored MoneyForward ID
passkeys, retrieving only read-only routes.

The collector writes the collected bytes to the shared `DATA` bucket as
content-addressed objects and the `terminal-v1` manifest last; the Processor
registers that terminal ([U09 below](#switch-to-shared-data-r2-u09)). The
private bucket and the Layer A importer that validated and forwarded it,
described in the sections below, were retired on 2026-09-13
([legacy retirement](../legacy-retirement.md)). The daily run is the Processor's
alarm job `moneyforward-me` (06:15 JST, `15 21 * * *` in
`config/alarm-jobs.json`); the Worker has no Cron trigger.

## Research method and confidentiality boundaries

Collector verification on 2026-08-31 performed local/Cloudflare Workers
read-only collection using the owner's existing account/Bitwarden-stored
passkey. The 2026-09-07 importer audit used a localhost-only temporary Worker
and production R2 read-only binding to scan all available objects.

Audit results/Git records retain only counts, schemas, fixed failure codes. Do
not output/store object keys, individual hashes, bodies, balances, transactions,
account identifiers, CSRF, sessions, cookies, passkey material, secrets. No
source R2 writes/deletes before or after the audit.

## Collection surfaces and run boundaries

Only five collector read surfaces are allowed.

1. One complete linked-institutions index HTML
2. One detail HTML for each account enumerated from that index
3. Monthly statement HTML fragments for the latest 12 months including current
   month, per account; a daily run reads the latest 3 of them
   ([ADR 0158](../adr/0158-recent-months-daily.md))
4. The [asset history script](#daily-asset-history-observed-2026-12-24) of each
   account, since 2026-12-24
5. The [list of every link](#every-link-listed-and-refreshed-on-2026-12-24),
   since 2026-12-25

The months are JST calendar months, computed once per run from the run's
start instant (the terminal's `startedAt`), so every account is asked for the
same months even when a run crosses a JST month boundary between accounts. Until
2026-11-21 each account read the clock again, so such a run could ask a later
account for a window one month later. Verified with a mocked clock and a
synthetic provider in
`services/collector-moneyforward/test/moneyforward.test.ts`.

Manifest `moneyforward-worker-poc-v1` declares dates, run UUID, start/completion
times, status, artifact order, dataset, media type, byte size, SHA-256, failure
stage. Saving it last prevents incomplete runs being treated as successes based
only on prefixes.

Complete order: accounts index, then each account's detail, its asset history
(if read) and its monthly fragments, and last the list of links (if read). On
R2 write failure, saved artifacts must be a subsequence of that order and
failures the exact complement of missing items. Distinguish provider read
failures from R2 write failures, cross-checking status, failure stages/codes,
and saved artifact counts.

Pin accepted saved-manifest failure contracts to collector generation sites.

| Operation      | failureCode                         | Allowed stages                                                                                                                                                | Required detail                                                      |
| -------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `collect`      | `credential_configuration_required` | `credential-load`                                                                                                                                             | `errorType: Error`, no HTTP/reason                                   |
| `collect`      | `operation_failed`                  | `login-entry`, `passkey-options`, `passkey-sign`, `passkey-assert`, `auth-redirect`, `accounts-index`, `account-selector`, `account-detail`, `monthly-detail` | Allowlisted generic `errorType`, no HTTP/reason                      |
| `collect`      | `provider_http_failed`              | `passkey-options`, `passkey-assert`, `account-detail`, `monthly-detail`                                                                                       | Required `MoneyForwardHttpError` and `httpStatus`, no reason         |
| `collect`      | `provider_protocol_failed`          | `login-entry`, `passkey-options`, `passkey-assert`, `auth-redirect`, `accounts-index`, `account-selector`, `account-detail`                                   | Required `MoneyForwardProtocolError` and stage-specific `reasonCode` |
| `r2:{dataset}` | `operation_failed`                  | `artifact-store`                                                                                                                                              | Allowlisted generic `errorType`, no HTTP/reason                      |

Likewise constrain protocol reasons to generation sites.

| reasonCode                  | Allowed stages                                                       | Protocol `httpStatus`                                                                                 |
| --------------------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `unexpected-redirect`       | `login-entry`, `auth-redirect`, `accounts-index`, `account-selector` | Optional only for `login-entry`, `auth-redirect`, `account-selector`; prohibited for `accounts-index` |
| `redirect-limit`            | `login-entry`, `auth-redirect`, `accounts-index`, `account-selector` | Prohibited                                                                                            |
| `missing-location`          | `login-entry`, `auth-redirect`, `accounts-index`, `account-selector` | Prohibited                                                                                            |
| `invalid-response`          | `passkey-options`, `passkey-assert`, `account-selector`              | Prohibited                                                                                            |
| `missing-csrf`              | `login-entry`, `account-detail`                                      | Prohibited                                                                                            |
| `missing-account-context`   | `account-detail`                                                     | Prohibited                                                                                            |
| `session-not-authenticated` | `accounts-index`                                                     | Prohibited                                                                                            |

`manifest-store` failures cannot save the manifest itself, so are not accepted
as failures within manifests.

## Layer A strict validation

Before creating central state, the Importer validates all of:

- Manifest key date/run UUID agreement with body, exact field set, fixed schema
- Manifest object content type, size, exact custom metadata, native checksum (if
  present), recomputed SHA-256
- Cursor-based full same-prefix object inventory, exactly matching the manifest
- Each artifact's filename, dataset, media type, size, metadata,
  native/recomputed SHA-256
- UTF-8 HTML, unique accounts index detail-link count, detail
  CSRF/account/service markers
- Monthly artifacts are fragments, not full documents; declared year/month
  matches filenames
- Exact relationships among status, failures, expected datasets, saved
  artifacts, order, counts

Fail closed on unknown fields/datasets, duplicate keys, excessive accounts, 13
or more months, huge objects, stalled cursors, out-of-prefix keys, undeclared
objects. Implementation limits: 64 accounts, 12 months each, 833 data artifacts
maximum, 8 MiB per artifact, 64 MiB total run including manifest.

## Central raw-evidence contract

Central route allows only dedicated client `collector-r2-moneyforward`, producer
`collector-r2-importer`, source `moneyforward-me` defined by migration
`0014_moneyforward_collector_r2.sql`. Fixed storage origin template
`raw/moneyforward/{date}/{run-id}/{artifact}`; convert specific source keys to
HMAC fingerprints.

Catalogue data artifacts as `provider_response / exact / not_applicable` without
reserializing source R2 bytes. Central manifests are newly generated, replacing
free-form failure messages with fixed codes; do not treat them as byte-identical
to source manifests.

Central runs use fixed `sourceRunKey` and contract
`producerVersion: moneyforward-r2-v2`. Do not include per-deployment Importer
revisions in terminal reports; record only for failed/interrupted attempt
diagnostics. This lets replay of the same source run from different deployments
converge on immutable descriptors, terminal reports, seals.

## Bounded replay

After fixing complete inventories, transfer five data artifacts per request into
staged inventory. Versioned AES-256-GCM continuations encrypt/authenticate
manifests, central runs/units, inventory digests, offsets. Reread artifacts per
chunk; stop on size/hash differences from fixed inventories. Only the final
chunk appends unit/run terminal reports and seals.

Backfill scan cursors also use versioned AES-256-GCM with keys derived from
dedicated client tokens. Bound R2 cursor length, outer cursor length, maximum
pages, transfer token length, offset progress. Do not advance source scan
cursors until the current manifest is sealed. Save only encrypted cursors in
collector state with mode 0600; direct/backfill responses return no source
object keys. After dedicated client token or fingerprint key rotation, reject
old cursors, delete saved cursors, rescan idempotently from the start.

## Production R2 aggregate audit

Read-only full scan on 2026-09-07 examined 10 manifests/530 data artifacts:
success 10 / partial 0 / failed 0; 10 accounts indexes, 40 account details, 480
monthly fragments. All 10 manifests/referenced artifacts passed strict
validation.

This is a snapshot of objects available then, not a fixed future run count.
Rerun the same audit during rollout, confirming zero strict failures. Compare
source object counts/aggregate checksums before/after backfill; exclude object
keys, individual hashes, bodies, financial values from operational output.

## Layer B semantic boundary

Only `monthly-transactions` is the canonical transaction route. `account-detail`
also shows recent transactions, but is a bounded recent view containing the same
transactions. Its recent transactions stay evidence-only; the observed
detail-measure parser below reads only aggregate/point values. The frozen
evidence boundary still validates `accounts-index` and detail surface markers
without financial observations. Do not relabel sources as underlying
banks/cards. Separate source accounts by account units HMAC-ing verified detail
account/service JSON tuples with a dedicated key. Verify agreement with the same
ordinal in sorted accounts index and uniqueness within runs; retain ordinals
only as provenance. Ordinal changes from link additions/deletions do not change
identity. Keep raw identifiers out of unit metadata/logs; do not promote legacy
ordinal-only artifacts to Layer B.

Monthly fragments require a unique provider `YYYY-MM-DD` within 100 bytes
preceding each tooltip table, with table count equal to ISO date token count.
Calendar edges include previous/next-month days. Validate their row shapes,
descriptions, explicit signed JPY integers, then promote only days matching
artifact filename's declared year/month to observations, avoiding overlap
between adjacent monthly fragments. Do not infer provider IDs, pending/posted
states, or underlying financial institution transaction identities.

Current views select latest successful/failure-free parsed artifacts per source,
HMAC account unit, year/month. New complete empty fragments also become
snapshots, removing old rows for that month. Partial/failed runs remain raw
evidence only, not Layer B. All fragments require one calendar marker.
Additional structure audit: 407 nonempty, 73 empty; all 480 had zero
scripts/tables other than tooltips. Pin tag/attribute-name structures of
dialog/calendar/select shared by the 73 empty fragments; arbitrary divs, lone
calendars, or truncated tables must not erase old snapshots.

Same-day Layer B read-only full canary rescanned 540 objects: 10 successful
manifests/530 data artifacts. Validated all 8,603 tooltip body rows from 480
monthly artifacts, generating only 6,880 in-month observations (inflow 1,883 /
outflow 4,997). Validated shapes/amount representations of 1,723 adjacent-month
rows without emitting; accepted 50 accounts index/detail artifacts as
evidence-only. Zero Layer A/Layer B failures. Output contained only aggregate
counts/fixed failure codes, no bodies, keys, hashes, individual financial
values.

## Detail measures observed on 2026-11-09 and verified on 2026-11-10

The owner's authenticated Chrome session exposed four linked details: three bank
and one card. Every accessible detail was observed read-only using
`GET /accounts/show/{accountId}`; private identifiers were not recorded. Other
group selection and securities details were unavailable. No refresh, settings,
payment or premium action was used.

- Bank table: `section.accounts-form > table.table-bordered`, direct
  `thead > tr > th` / `tbody > tr > td`; headers exactly
  `名称 / 種類 / 番号 / 残高`, four cells per row. The observed bank TDs
  contain plain text without child elements. Observed row counts: 4, 2, 2;
  missing amount counts: 2, 1, 0, displayed as `-`.
  Root `section.accounts-form > h1.heading-small` reports
  `資産総額：<integer>円`. In all three details, the exact sum of the
  available numeric rows matched that aggregate. Missing rows are unavailable,
  not zero. Foreign product labels do not change the explicit JPY amount unit.
  No stable subrow identifier or native foreign amount/rate was observed.
- Deposit table: `section#portfolio_det_depo.bs-detail ... table.table-depo`,
  headers `種類・名称 / 残高`. It repeats the known main-table values and
  never becomes another published balance.
- Card main table has headers `名称 / 種類 / 番号 / 引き落とし予定額`,
  but five body cells, the last unlabeled. Fifteen rows had `-` amounts and
  trailing cells; the heading reported `引き落とし予定額：未定`.
  The 2026-11-28 capture showed three root `h1.heading-small` lines in
  order: `資産総額：<integer>円` (equal to the point table's current JPY value),
  `負債総額：` followed by one `a.restrict-premium-text` premium link, and
  `引き落とし予定額：未定` (whitespace around the text). Its main table had
  15 rows, again all `-`.
  On 2026-12-15 through 2026-12-21 UTC seven consecutive stored pages
  showed a different third heading, `引き落とし予定額合計： <integer>円`.
  The fourth cell, `td.number`, was either `-` or
  `-<integer>円 (YYYY/MM/DD)` in plain text. The fifth remained `-`.
  Only heading matches, structural patterns and counts were checked.
- Two `section#portfolio_det_po.margin-top` sections share an ID and
  `table.table-bordered.table-pns`. Debt headers are
  `名称 / 残高 / 取得日`: seven rows, balance TD
  `.restrict-premium-text` containing a premium link, date TD `.entry-date`.
  Those gated amounts remain unavailable. The other full header is
  `名称 / 種類 / ポイント・マイル数 / 換算レート / 現在の価値`.
  Its single row has five TDs; the last three have class `number` with plain
  text: integer plus `ポイント`, ASCII rate with two fractional digits,
  and integer plus `円`. Exact quantity times rate matched the reported
  JPY value; the parser requires that equality. Header and column shape
  distinguish it from debt.
- No independent provider balance/reward as-of was observed on the detail
  pages. The accounts index does show MoneyForward's last fetch per linked
  institution ([below](#link-status-observed-on-2026-11-28)); it is not a
  balance's `asOf`.
  `input#updated-at[name="user_asset_act[updated_at]"]` belongs to manual
  transaction entry. Debt acquisition dates also do not timestamp balances.

`moneyforward-detail-balances@1.0.3` parses stored matching pages under
[ADR 0103](../adr/0103-moneyforward-detail-measures.md). A card page may carry
either the single payment heading or the three-line summary; the asset total is
checked against the published point values and is not a measure of its own. It
publishes the bank's reported JPY aggregate and the observed single point
quantity/current JPY value, with capture time as `observedAt` and no invented
`asOf`. All are non-additive MoneyForward measures, outside the direct-deposit
allow list. The existing descriptor already registers detail HTML; no new
request or registration-contract version is needed.

Closed diagnostics name `product_balance_missing`, `card_payment_undetermined`,
`card_payment_schedule_excluded`, `card_debt_premium_gated` and
`securities_holdings_unobserved`, prefixed `moneyforward_detail_`. The scheduled
payment heading requires at least one dated withdrawal. Payment dates and
amounts are excluded from balance data. A schedule under an undetermined heading
or an unexpected payment cell fails as `card_payment_shape_unobserved`. Card
summaries with another heading count, order or wording fail as
`card_summary_unobserved` (an asset amount that is not an integer yen value as
`quantity_unparsed`); an asset total that differs from the point values fails as
`card_asset_total_mismatch`. Unknown page kinds/headers, malformed units/amounts
and disagreeing bank totals are rejected with closed parser errors. Document
HTML/body and selected section closing tags must be present, so a truncated
capture cannot replace complete membership through DOM repair. Securities
positions remain unimplemented; their schema was first observed on 2026-12-24
([below](#a-securities-account-has-no-ledger-observed-2026-12-24)). The
catalogue is partial; production replay/publication and live-reader validation
remain outstanding.

## Link status observed on 2026-11-28

The stored accounts index (`accounts.html`, `table#account-table`) has a
header row of seven `th` cells (`金融機関`, `資産`, `登録日（最終取得日）`,
`更新状態`, `更新`, `編集`, `削除`) written straight into the table, and one
`<tr id="{account[id_hash]}">` per linked institution. Every
`/accounts/show/` link of the page is in the table, one per row, equal to the
row id.

- `td.created` holds `<p>YYYY/MM/DD</p><p>(MM/DD HH:MM)</p>`: the registration
  date and MoneyForward's last successful fetch, Asia/Tokyo, without a year.
- `更新状態` OK: `td.normal.account-status` whose visible
  `span#js-status-sentence-span-…` (wrapping a second span with the same id)
  reads `正常`; a hidden `更新中` span and loading image are for
  MoneyForward's script.
- `更新状態` error: a plain `td` holding one
  `div[data-popover-title][data-popover-content]` whose visible text is the
  title. Observed: title `設定エラー`, content
  `アクセス許可が失効したため連携を再設定していただく必要があります。 失敗日時：MM/DD HH:MM`.
- The `更新` button posts `/faggregation_queue2/{id}` (a refresh request,
  [observed once below](#one-link-refreshed-on-2026-12-24)). The collector does
  not send it, nor `金融機関からのデータ一括更新`.

The 2026-11-20 and 2026-11-28 captures show one link in `設定エラー` since
11-01 02:31 JST with its last fetch on 09-22 02:45 JST, and three `正常`.
`moneyforward-link-status@1.0.0` reads this into closed codes and instants
([ADR 0132](../adr/0132-moneyforward-link-status.md)); other titles and
sentences are classified without being copied, and an unobserved status cell
is `unrecognized`.

## One link refreshed on 2026-12-24

With the owner's approval for one press, `更新` was pressed once on one healthy
bank link in the owner's signed-in Chrome, on 2026-12-24 at about 13:14 UTC
(22:14 JST). Only the structure was recorded.

- **Request:** the row's first form, `POST /faggregation_queue2/{id}`, where
  `{id}` equals the row id (`account[id_hash]`). The form is `data-remote` and
  has one field, `commit` = `更新`; it has no `authenticity_token` field, and
  the page has a `csrf-token` meta tag. The one link in `設定エラー` has no such
  form, only a disabled button. Edit and delete are separate forms in the same
  row, so select the form by its action, never by position.
- **Acceptance:** HTTP 200. The row changed to `更新中` and its three buttons
  were disabled. No confirmation, second factor or limit message appeared.
- **Progress:** the page read `GET /accounts/loading_statuses` three times and
  then reloaded. The answer is a JSON array of
  `{ id: number, loading: boolean }`. By the page's public script, it polls
  every 3 seconds for the first 20 polls and then more slowly, and reloads when
  the array changes or no entry is loading. The array had 39 entries for four
  rows, and none of its `id` values appears in the index, so it was not possible
  to tell which entry is which link.
- **Completion:** three polls and one reload later, less than 30 seconds after
  the press, the row read `正常` again and its last fetch in `td.created` had
  moved from four days earlier to the minute of the press. An advanced last
  fetch is the only observed proof that this link was fetched; `正常` alone is
  not, because an idle row shows it too.
- **Not observed:** the body of the POST answer, a refused or failed refresh, a
  limit on how often one link may be refreshed, and a link that asks for a
  second factor. An unclear outcome must not be sent again.

The browser index listed the same four links as the collector's. The owner
reports that MoneyForward opened from the SMBC app shows more; that view is the
next section.

## Every link listed and refreshed on 2026-12-24

The free plan shows four links in full on `/accounts`. A second MoneyForward
page lists all of them and can refresh each one. Only the structure was
recorded, in the owner's signed-in Chrome.

- **Page:** `https://moneyforward.com/vault?return_url=vpass://`, opened with a
  MoneyForward ME session, ends on
  `https://account.moneyforward.com/yushan/accounts`. The owner has nothing to
  enter, but the page's script signs in on the way (next section).
- **List:** the page reads `GET https://api.account.moneyforward.com/accounts`,
  an event stream that stays open. Its first `account-list-update` event holds
  `{ account_list: [...] }`, 37 links in 16 KB. Each has `id`, `service_name`,
  `service_category_name`, `last_succeeded_at`, `last_aggregated_at`,
  `next_aggregated_at`, `is_suspended`, `status_code`, `status_message` and
  `error_code`, besides display fields. The times are RFC 3339 with an offset;
  `next_aggregated_at` is absent when no automatic update is planned.
- **States:** `status_code` 0 is normal. A link that needs the owner to
  authenticate again has code 2 and still a next time. Three links with code 0
  had no update since August and are not updated automatically.
- **Refresh:**
  `POST https://api.account.moneyforward.com/accounts/aggregate/{id}` without a
  body. `last_aggregated_at` moves when the update ends, also after a temporary
  error; `last_succeeded_at` only after a success.
- **Next automatic update:** a press recomputes `next_aggregated_at`. Pressing
  one link a second time gave it another, earlier time, so it is counted from
  the last update with a part that varies. After the presses
  every normal link was next due 35 hours or more later; one with a temporary
  error, 16 hours later.
- **Result:** 28 links were pressed one after another. 26 ended normally and two
  with a temporary error. No limit, confirmation or second factor appeared.
- **Not observed:** a limit on presses per day.

A run stores the event's JSON unchanged as `link-list.json` (dataset
`link-list`). The runs of 2026-12-25 before that name have it as
`link-list-before.json`. No parser reads it, so it has no Processor dataset.
Compare it with the run before to see what MoneyForward updated by itself. The
Processor's login notice owner reads the planned times from it
([ADR 0140](../adr/0140-login-notice-correlation.md#amendment-2026-12-26--moneyforwards-planned-update-explains-an-epos-notice)).

**Automatic updates keep to the plan** (lists of 2026-12-25 and 2026-12-26). Two
healthy links finished 5 and 7 seconds after their planned times, and an EPOS
login notice stated the planned minute of its link. Two links whose last update
had failed only got a new planned time about a day later: neither
`last_aggregated_at` nor `last_succeeded_at` moved, unlike after a press that
ended with a temporary error.

### Presses from the collector are refused (2026-12-25)

The run of 2026-12-25 09:51 UTC pressed 20 links from the collector's Worker.
Every `POST /accounts/aggregate/{id}` was answered with 403 and HTML within a
few milliseconds, while the sign-in and the list on the same host worked in the
same run. One such request
without a session, sent from elsewhere, got Cloudflare's block page ("Sorry, you
have been blocked"). So the refusal most likely comes from a security service in
front of MoneyForward's API. No press was accepted.

Kogane does not try to get around it. The collector no longer sends presses
([ADR 0132](../adr/0132-moneyforward-link-status.md#only-the-list-of-every-link-is-read-2026-12-25-utc)).
The 28 presses of 2026-12-24 were made in the owner's Chrome.

### The account site signs in with a script (read 2026-12-24)

The first run in production, at 22:04 UTC, was accepted by `/vault` and then
stopped at a page that only a script goes on from. The steps below were read
from that page's public script, and the collector's run of 2026-12-25 02:53 UTC
took all of them: 36 links listed three seconds after `/vault`, none due.

1. `/vault` answers 302 to
   `https://account.moneyforward.com/yushan/auth/me?token&return_url`, a page
   that is the same HTML for everyone.
2. The script asks
   `GET https://api.account.moneyforward.com/mfid/login?return_url` with the
   token as `Authorization: Bearer`. The answer is `{ redirect_url }`, the
   address of an ID sign-in. A malformed token gets 401.
3. That sign-in returns to
   `https://account.moneyforward.com/yushan/mfid/callback?code&state`.
4. The script asks
   `GET https://api.account.moneyforward.com/mfid/callback?code&state`. The
   answer is `{ redirect_url }`, or `{ email }` when the ID is another
   account's.

The script skips steps 2 to 4 when `GET /users/info` already answers 200;
without a session it answers 401.

In that run the ID sign-in accepted the passkey session at once, without the
account selector or any question. Not observed: which answer sets the site's
session cookie.

## A securities account has no ledger (observed 2026-12-24)

A securities account was put into a free display slot on 2026-12-24, and its
detail page was read in the owner's signed-in Chrome. Only the structure was
recorded.

- **Present:** the `csrf-token` meta tag, `section.accounts-form`, the usual
  `table.table-bordered` (`名称 / 種類 / 番号 / 残高`), one row per kind of
  securities account, `section#portfolio_det_depo` with a cash row, and
  `section#portfolio_det_eq` with `table.table-eq`: `銘柄コード / 銘柄名 /
  保有数 / 平均取得単価 / 現在値 / 評価額 / 前日比 / 評価損益 / 評価損益率 /
  取得日`. Domestic and foreign shares are in the same table. The acquisition
  date was empty in every row, and there was no section for funds.
- **Absent:** `section#in_out`, `table#cf-detail-table`, and the inputs
  `account[id_hash]` and `service[id]`. The three bank details read at the same
  time had each of them once.
- **Collector:** the run of 14:40 UTC stopped at this page
  (`missing-account-context`) and kept nothing. The collector now stores the
  page and asks for no months
  ([ADR 0027, amendment 2026-12-24](../adr/0027-moneyforward-collector-account-identity.md#amendment-2026-12-24-an-account-without-a-transaction-ledger)).
  No parser reads the holdings.

### Daily asset history (observed 2026-12-24)

Every detail page has a chart `資産の時系列推移` with the ranges 1, 3 and 6
months, 1 year and `全期間`. The buttons load
`GET /update_chart/{30|90|180|365|all}` with the query `account_id_hash` (the id
in the page's own path), `include_lia=true` and `type=account`, and the header
`x-requested-with: XMLHttpRequest`. No CSRF token is needed. The page itself
holds only the last month.

- The answer is `text/javascript`, about 10 KB: `categoriesData` is an array of
  days (`'YYYY-MM-DD'`) and each series has a `name` and one number per day. The
  three bank accounts had one series, the securities account two.
- `all` held about 290 days up to the current day, the same number for each of
  the four accounts in the display slots.
- MoneyForward erases the history when the link is deleted. For an account
  Kogane collects directly, the days before its first direct run may be nowhere
  else: SBI Securities' daily total before its first direct run is not in the
  direct evidence. A bank's can be rebuilt from its transactions.

The collector stores the `all` answer unchanged for every account in each run
(dataset `asset-history`, `account-NN-asset-history.js`). The answer is an
addition to the page: if it fails, takes over 30 seconds or names no day, the
run logs `moneyforward-asset-history-unavailable` with the account's ordinal and
a reason and goes on without it, and a refused answer's cookies are ignored so
that it can't end the run's session. No parser reads it, so it has no Processor
dataset. Before a link is deleted, check that its last run stored this file.

## Which accounts stay linked (owner, 2026-12-24 and 2026-12-25)

The free plan shows four accounts at a time, and the collector reads the
transactions, balances and asset history of those only. MoneyForward's pages
offer no way to swap them: they say that adding another account needs a premium
plan or the deletion of a link, and that a deletion erases the account's stored
transactions, balances and asset history and can't be undone (read 2026-12-25).
The owner decided (2026-12-24 14:35 UTC, 2026-12-25 06:21 UTC):

- An account Kogane collects directly is unlinked once the conditions below
  hold. An account whose only source is MoneyForward stays linked.
- A free slot goes first to an account that is already collected directly, to
  compare the two before its link is deleted. An account without a direct
  collector comes last, because it would hold the slot until its link is
  deleted.
- An agent may delete a link without asking the owner once both hold: the direct
  collector has been checked to collect everything of the account, without gaps
  and on a schedule that goes on; and the last run before the deletion is sealed
  and holds the account's `asset-history` file. The owner is told afterwards. If
  either is unclear, or MoneyForward holds something Kogane does not, ask first.
  The owner gave this as an exception to the read-only rule for provider pages
  in [AGENTS.md](../../AGENTS.md).

## A bank's new product is noticed by its kind (2026-12-24)

A bank's table names each product's kind in `種類`. Kogane publishes only the
bank's total, so a term deposit or a loan there would change one number and
nothing else. Each successful run therefore reports the usage check
`bank-product` ([ADR 0152](../adr/0152-usage-checks.md),
`services/collector-moneyforward/src/usage-check.ts`), read from the detail
pages it already holds, once per bank under the account's opaque identity:

- `unused`: every row is an ordinary deposit (`普通`, `…普通預金`, `外貨`) that
  is not overdrawn, or shows `0円`.
- `in_use`: a row has another kind, with an amount or `-`, or the page has a
  `portfolio_det_…` section other than the deposits.
- `unreadable`: the page has another shape or is cut short.

PRESTIA's `外貨定期預金` is known on PRESTIA's page only. Securities and card
pages get no answer; those providers' own collectors watch them. A failed run
keeps no page and answers nothing, and so does a run without account identities.
The kinds come from the newest stored page of each account, counted on
2026-12-24.

This matters for SMBC, whose own collector has no scheduled run: this check is
the only daily sight of a new product there. Its limits:

- The collector reads the accounts shown on `/accounts`, which on the free
  membership are only some of the linked ones. A bank that loses its place stops
  answering, so the check reads `overdue` from 35 days after its last answer, or
  stays `in_use`, until 70 days. That is also what a deliberate swap looks like.
- A link in error keeps showing its last fetched page, so `unused` is then as
  old as that fetch. `providerLinkErrors` in the status view names such a link.
- The label MoneyForward gives an SMBC term deposit has not been seen. A deposit
  folded into the `外貨` row would not show.

## The MCP connector is a separate, narrower surface (2026-12-23)

A read-only MoneyForward ME connector offered in the Muse assistant
([official help](https://support.me.moneyforward.com/hc/ja/articles/63466971525785))
was inventoried by calling it on 2026-12-23 JST
([#2140](https://github.com/risu729/kogane/issues/2140)). Kogane does not use
it: the collector above signs in with its own passkey and reads the web pages.
The error metadata names the server `money-forward-me-mcp` version `1.0.0`. The
account was on the free plan, and every window below is that plan's.

| Tool                                   | Input                                | Answer                                                                                                                                    | Observed window                                                |
| -------------------------------------- | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `list_asset_balances`                  | 1 to 12 dates                        | per date and category, each account's `name` and `amount`                                                                                 | six months back                                                |
| `list_asset_holdings`                  | none                                 | `name`, `asset_category`, `institution_name`, `account_name`, `current_value`; at most 10,000                                             | the latest stored values only                                  |
| `list_household_summaries_by_category` | 1 to 24 months                       | per month, `income` and `expenses` by top-level category name                                                                             | about 12 months, from the tool's text; no refusal was observed |
| `list_transactions`                    | an inclusive range of up to 184 days | `date`, `type`, `amount`, `description`, `category`, `subcategory`, account and institution name; over 500 matches is an error, no paging | one year back                                                  |

Every amount is integer JPY, converted where the original was points or a
foreign currency; the original currency, amount and rate are not returned.
`list_transactions` leaves transfers out. No tool returns an ID or a time of
last fetch. Kogane's collection compares like this:

| Gap in the connector | What Kogane has                                                                                                                                                                                       | Improvement for Kogane                                                                         |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Identity             | A stable hashed key per account (an unkeyed SHA-256 of the account and service IDs); no transaction or holding ID either, because the pages show none                                                                                                      | None                                                                                           |
| Freshness            | The last fetch and link status of each institution the accounts index shows in full ([above](#link-status-observed-on-2026-11-28)), and in each run the stored [list of every link](#every-link-listed-and-refreshed-on-2026-12-24); no `asOf` per balance                                                     | None                                                                                           |
| Currency             | JPY too, except that points keep their quantity, and the stored page has the rate ([detail measures](#detail-measures-observed-on-2026-11-09-and-verified-on-2026-11-10)). Original currencies come from the direct collectors | None                                                                                           |
| Transfers            | Every row a calendar fragment shows, as a signed amount. The parser does not mark transfers, and whether the fragments leave any out was not checked                                                  | None                                                                                           |
| History              | Transactions of 12 calendar months in each run for an account with a ledger, and every earlier capture kept. Published balances start at the first capture, but each run also stores every account's daily totals ([above](#daily-asset-history-observed-2026-12-24)), about 290 days when observed, which no parser reads yet | None from the connector, whose six months are shorter. Reading the stored totals would be one ([#2282](https://github.com/risu729/kogane/issues/2282)) |
| Volume caps          | Requests are per account and month, and no cap on the rows of a fragment has been observed                                                                                                            | None                                                                                           |
| Categories           | None: a calendar row has only a description and an amount, and the household summaries are not read                                                                                                   | None now: no page or roadmap unit uses a spending category                                     |

`list_asset_holdings` returns a value per holding, while the collector publishes
an institution's totals and no securities positions (the stored detail page of a
securities account has a table of them that no parser reads). The direct
collectors are the source for holdings, so this adds nothing where one reads the
institution.

So the connector shows no value that the collector should start reading now. If
spending by category becomes a goal, look first for a web page the collector can
read it from: a connector row cannot be matched to a stored one by ID. History
beyond 12 months and accounts that are entered by hand stay with
[#452](https://github.com/risu729/kogane/issues/452).

## Runtime feasibility and recommendation

| Route                                     | Assessment          | Purpose                                                   |
| ----------------------------------------- | ------------------- | --------------------------------------------------------- |
| MoneyForward ME collector                 | C / cost 3          | Supplementary read-only snapshots after passkey bootstrap |
| Private R2 Layer A replay                 | A / cost 1          | Bounded central ingestion of manifest-finalized runs      |
| Official financial institution collectors | Assessed per source | Prefer as authoritative when accessible                   |

Private collector HTML routes/fragment structures may change. Do not loosen
validators by guessing; verify new shapes with fixtures keeping bodies private
and aggregate audits, then raise contract versions. Do not overwrite existing
central runs; replay under new fixed contract namespaces.

## Implementation and related records

- `services/collector-moneyforward/README.md`: authentication, read-only
  collection, source limitations
- `services/collector-r2-importer/README.md` (removed with the importer on
  2026-09-13): strict validator, chunking, cursors, rollout order
- `docs/sources/smbc-bank.md`: SMBC/Vpass-specific information weakened/missing
  through MoneyForward
- `packages/storage-d1/migrations/core/0014_moneyforward_collector_r2.sql`:
  central route/policy

## Unverified items

- MoneyForward HTML revision/private route change frequency in long-term
  operation
- Any limit on how often one link may be refreshed by request; the free plan has
  [no bulk refresh or increased frequency](smbc-bank.md)
- Safe official export routes for off-screen data older than 12 months
- Per-linked-source pending/posted semantics and reconciliation with official
  transaction IDs

Do not fill these gaps by guessing. Retain MoneyForward snapshot
provenance/retrieval times; do not claim completeness equivalent to official
financial institution sources.

## Switch to shared DATA R2 (U09)

Collector does not read `COLLECTION_TARGET`. Its only destination is shared
bucket `kogane-raw-evidence` (binding `DATA`). Switching and the importer were
retired on 2026-09-13 (`docs/collection.md`). Runs are stored through
`packages/collection`, writing terminal manifests last. Saved HTML is
byte-identical to what was sent centrally before retirement; terminals contain
per-account units and ranges for retrieved months. See the relevant section of
`docs/collection.md` for artifact/role mappings.

Account unit keys are unkeyed, domain-separated SHA-256 of account/service
tuples: `moneyforward-account-v2-<64 hex>`
([ADR 0027](../adr/0027-moneyforward-collector-account-identity.md),
[ADR 0029](../adr/0029-data-classification-and-unkeyed-identity.md)). Collector
reads tuples from account detail HTML before saving, using the same validation
as the old importer, and hashes
`["moneyforward-account-v2", account[id_hash], service[id]]`. No secret used.
Missing/invalid tuples leave the entire run stored as positional units
(`account-NN`); parsers mark account-naming artifacts `parser_rejected`. Logs
carry only fixed code `identity`, no identifiers. Parsers also accept old
importer HMAC identities (`moneyforward-account-v1-`), but their key was lost,
so v1/v2 for the same account become separate accounts (ADR 0030's amendment
maps owner-confirmed v1→v2 pairs through a one-time stored-value overwrite
rewrite. Migration 0062 stages pairs; 0063 overwrites importer-side stored
values to v2, aligning with importer-era account entities.
[Identity operations](../identity-operations.md#one-time-identity-value-rewrite)).
