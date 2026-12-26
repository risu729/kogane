# ADR 0132: Read MoneyForward's per-link update state and last fetch from the stored accounts index

- Status: accepted (design approved by the owner 2026-11-29 17:22 UTC)
- Date: 2026-11-29

## Context

The owner asked to see MoneyForward ME's own update errors and when
MoneyForward last updated each linked institution (2026-11-29 16:04 UTC;
issue #452 "show MF-side data freshness"). The collector already stores the
accounts index `GET /accounts` every run as `accounts.html` (dataset
`accounts-index`), and until now only the frozen evidence boundary read it,
as a surface-marker check with no output.

Its `table#account-table` has one `<tr id="{account[id_hash]}">` per linked
institution. The `登録日（最終取得日）` cell holds the registration date
`YYYY/MM/DD` and MoneyForward's last successful fetch `(MM/DD HH:MM)`, in
Asia/Tokyo and without a year. The `更新状態` cell is either
`td.normal.account-status` with a visible `正常` sentence (and a hidden `更新中`
span MoneyForward's script swaps in), or a plain cell with
`div[data-popover-title][data-popover-content]` whose title is the visible text,
such as `設定エラー` with the sentence
`アクセス許可が失効したため連携を再設定していただく必要があります。 失敗日時：MM/DD HH:MM`.
Account-detail pages carry neither a status nor a last-fetch time.

The captures of 2026-11-20 and 2026-11-28 show one link in `設定エラー` since
11-01 02:31 JST, last fetched 09-22 02:45 JST: every MoneyForward figure for
it since then is September data labelled with each capture's time.

A row's id is `account[id_hash]`, but the account unit key is
`moneyforward-account-v2-SHA-256(["moneyforward-account-v2", account[id_hash], service[id]])`
(ADR 0027, ADR 0029), and `service[id]` is only on the detail page. A parser
reads one artifact, so it cannot name the unit itself.

## Options considered

1. Collector-side: the collector writes per-unit status metadata into its
   terminal. It changes the collector contract, cannot cover stored history,
   and derives data outside a parser.
2. A metadata projection (migration 0027) that copies the index row onto each
   detail and monthly artifact. It changes the metadata extractor release and
   every MoneyForward parser's input for the same result.
3. A parser on the stored index, a new observation kind and table, and a join
   to the account within the same fetch run at read time.

## Decision

Choose option 3.

- `moneyforward-link-status@1.0.0` reads `accounts-index` after the frozen
  boundary's run, metadata and document checks. It emits one
  `aggregator_link_status` row per table row: `ordinal`, `linkState`
  (`ok`, `error`, `unrecognized`), `reason` (only for `error`:
  `setting_error_access_expired`, `setting_error_other`, `error_other`),
  `providerLastFetchedAt`, `providerFailedAt` (the error's 失敗日時),
  `observedAt` (the capture) and `rawLocator`. Closed codes and instants
  only: names, numbers, amounts and the provider's sentence stay in R2.
- Page structure is fail-closed (closed parser errors): the table, its seven
  headers, one detail link per row equal to the row id, no detail link outside
  the table, the two-line date cell and its registration date, explicit end
  tags inside the table. A status cell of an unobserved shape does not refuse
  the page: its row is `unrecognized` with a `row_unreadable` issue, so a new
  state shows as "not OK" without hiding the other rows. A last-fetch line
  that does not read as a minute is the same: the row keeps its status, its
  `providerLastFetchedAt` is null, and it carries the issue.
- Year: a printed minute takes the latest year whose instant is not after its
  bound and whose date is not before the registration date; a date that does
  not exist in a year (02/29) skips that year, never rolls over. The failure
  time's bound is the capture plus 10 minutes. The last fetch's bound is the
  failure time when the row has one, since a link fetches before it fails,
  else the capture plus 10 minutes; no fitting year leaves it null. Limit: a
  minute more than a year before its bound reads one year late, as the page
  prints nothing that tells them apart.
- `ordinal` is the collector's: the 1-based position of the row's id among the
  page's sorted distinct `/accounts/show/` ids. One function,
  `packages/domain/src/moneyforward-account-index.ts`, serves both. The
  collector already requires the `NN`th id to be `account-detail-NN.html`'s
  `account[id_hash]` on the same stored bytes, or the run keeps positional
  units (`identity_index_mismatch`). So a reader names a row's account only
  through its own fetch run: row `ordinal` → that run's
  `account-detail-NN.html` → its unit key. Never across runs, so adding or
  removing a link cannot move a status onto another account, and at read time,
  because stored unit keys can be rewritten (0063). A run without v2 units, or
  a row whose detail page is missing, is unattributed and never falls back to
  an older run's status.
- The kind is declared in `packages/parsers/src/aggregator-link-status.ts`,
  outside the `Observation` union, as `scheduled_payment` is (ADR 0005
  amendment e), so no deployed parser's digest changes. Migration 0113 adds
  the append-only `aggregator_link_status_observations` (no update, delete or
  replacing insert; CHECK constraints on every code, the instants' stored
  form and the error/reason/failure-time pairing). The processor writes it in
  the same pending parse run and refuses the kind from any other parser or
  with any other shape (`linkStatusRows`, `parse_contract_invalid`).
- No request is added: MoneyForward's 更新 buttons are never used (changed by
  the
  [amendment of 2026-12-24](#every-healthy-link-updated-before-the-collection-2026-12-24-utc)
  and back by the
  [one of 2026-12-25](#only-the-list-of-every-link-is-read-2026-12-25-utc)), and
  fixing a link stays the owner's action in MoneyForward.

Owner decision (2026-11-29 16:20 UTC): a MoneyForward link error is listed on
the `moneyforward-me` line of the collection status view, without changing
the job's state. The job keeps `ok` or `failing` from its own runs, so a
collector failure is never hidden behind a link error, and a link the owner
does not re-link (one also collected directly) does not stay on the owner's
list. `collection-freshness-v1` keeps counting from capture time; the
provider's age is a separate field.

Read surface (follow-up change): the status view's `providerLinkErrors`
lists the links that are not `ok` in the newest accounts index with a
published parse (`PROVIDER_LINKS_SQL`), with that index's capture as
`providerLinksCapturedAt`; each is named by the same run's
`account-detail-NN.html` unit when that is a v2 identity, else unattributed.
The collection quality page shows them beside the job's state. The job's
`state` rules are unchanged. The cell page SQL, frozen at its pre-ADR 0088
text, still counts only the four economic observation tables, so a published
read's cell in `view: cells` carries `published_without_observations`; the
status view omits that reason. Counting the table there changes that frozen
text, so it is left to its own change.

### Amendment 2026-12-21 · Healthy institution updates

The owner requested the last institution update for every link. The status
view now also emits `providerLinkUpdates` for `ok` links. Each carries its
own last fetch and Tokyo-day age. Missing dates stay unknown. The frontend
shows them on demand below any errors. The two lists share the 64-row limit.
Older responses without this optional list are still accepted.

A same-run detail must name one v2 digest. Across importer changes that
connection can have more than one review chain. Use the related source only
when every current chain is eligible and they unanimously name one provider.
A recognized heading may identify a provider while account proof is unresolved.
This is neither permission to merge balances nor sufficient evidence to
suppress login notices. The status view can still show an old index while a
newer one is pending, so it cannot establish the cause of a login.

### Direct collection beside a link (2026-12-23 UTC)

- Status: accepted (merged 2026-12-23 in
  [#2156](https://github.com/risu729/kogane/pull/2156))

The owner wants to compare each link with Kogane's own collection of the same
institution. `directJob` names the job that collects it. That job is a row of
the same status answer, so its state and last success are read there and are not
copied into the link.

The provider label alone is not enough. `directJob` is present only when:

- every current review of the link's v2 key is eligible, confirmed, and names
  the same provider,
- the key occurs once in the accounts index,
- exactly one job collects that CORE source,
- that job is a supported scheduled collection, or a manual job that is stopped.

Reviews can confirm only SBI Shinsei Bank, SMBC and PRESTIA today (CORE 0114),
so a link to any other institution names no job even when Kogane collects it.
Keepalives and email receivers are never named. A stopped job is named with its
`disabled` state, because its earlier success still shows how old the direct
data is.

One job can cover several accounts, so the two times do not say which account is
fresher. `lastSuccessAt` counts only runs in which every unit succeeded, so a
partial run with a good balance does not move it. The link's own state, last
fetch and capture time do not change, and nothing is ranked, suppressed or
adopted from the comparison.

### Every healthy link updated before the collection (2026-12-24 UTC)

- Status: superseded by the
  [next amendment](#only-the-list-of-every-link-is-read-2026-12-25-utc):
  MoneyForward refuses the presses (merged 2026-12-24 in
  [#2198](https://github.com/risu729/kogane/pull/2198))

MoneyForward logs in to each linked institution by itself, at a time that
varies, and the institution then sends the owner a login notice. The owner
asked Kogane to press 更新 for every link once a day, so that the logins happen
at a time Kogane records (2026-12-24 13:40 UTC). Until then the pages held
whatever MoneyForward had last fetched. On the three links Kogane has a history
for, its own updates were never less than 41.8 hours apart.

The daily `moneyforward-me` run now presses 更新 through the list of every link
([shape](../sources/moneyforward.md#every-link-listed-and-refreshed-on-2026-12-24)),
which the `/accounts` page does not show in full:

- **Sign-in:** the page of that list belongs to another MoneyForward site. The
  collector signs in there with the ME session it has, by
  [the steps the page's own script takes](../sources/moneyforward.md#the-account-site-signs-in-with-a-script-read-2026-12-24).
- **When:** after the sign-in is proven and before any stored page is read. The
  index is read again afterwards, so the saved pages are the updated ones.
- **Which links:** those MoneyForward reports as normal, not suspended, with a
  next automatic update, whose last attempt is more than 20 hours old. A link
  that needs the owner, or that MoneyForward never updates by itself, is not
  pressed: it causes no login notice, and a press could ask the institution for
  a second factor.
- **Once:** each link is pressed at most once in a run, two seconds apart. A
  refused or unanswered press is not sent again. A second run within 20 hours
  presses nothing that was updated since.
- **Limits:** no press later than three minutes into the refresh, no wait later
  than five, 20 seconds for each request, and six minutes for all of it. A link
  that ends later is saved as updated on the next run; until then its row may
  still read `更新中`, which the status view lists as unrecognized.
- **Failure:** a refresh that fails is logged with a closed code and never fails
  the collection. The run then goes on with the index and the session it had
  before the refresh, also when only the index could not be read again.
- **Off switch:** `LINK_REFRESH_ENABLED` other than `"1"`.

The run logs one `moneyforward-link-refresh` line with counts only: links
listed, due, pressed, refused and finished, and no link id or institution name.
It stores the list itself as evidence, before the presses and after them, so
that an automatic update between two runs, and one planned before the next, can
be seen later. Which notices a press explains is decided in
[ADR 0140](0140-login-notice-correlation.md#amendment-2026-12-24--a-recorded-press-explains-the-notice).

A press recomputes the next automatic update. All pressed links that ended
normally on 2026-12-24 were next due 35 hours or more later, so a daily press
should leave no automatic update in between. A link whose update ended with a
temporary error is due again about 16 hours later, before the next press, so its
login notice stays unexplained. If automatic updates of other links still come
between two presses, the owner's fallback is to compare each notice with the
link's last fetch at that time instead.

### Only the list of every link is read (2026-12-25 UTC)

- Status: accepted (merged 2026-12-25 in
  [#2318](https://github.com/risu729/kogane/pull/2318); the owner named the way
  back when asking for the presses, 2026-12-24 13:40 UTC)

The first run with links to press, on 2026-12-25 at 09:53 UTC, found 20 of 25
due. All 20 presses were answered with status 403,
[most likely by a security service](../sources/moneyforward.md#presses-from-the-collector-are-refused-2026-12-25)
in front of MoneyForward's API.
Kogane does not work around such a block, with another request shape, network or
browser either. So:

- The collector no longer presses 更新, waits for updates, reads the index a
  second time or records a press. `LINK_REFRESH_ENABLED` is gone.
- It still signs in to the account site and reads the list of every link once,
  and stores it as `link-list.json`. That request is answered normally. The list
  has the last update of every link, which `/accounts` shows for only four, and
  the next planned one, which it does not show.
- The list is read after every page, so that this second sign-in can't disturb
  the session the pages need.
- A list that can't be read, within 60 seconds in all, is logged as
  `moneyforward-link-list-unavailable` with a closed code and never fails the
  collection.
- The saved pages hold whatever MoneyForward last fetched, as before 2026-12-24.

Since 2026-12-26 a login notice is compared with the update that the stored list
had planned
([ADR 0140](0140-login-notice-correlation.md#amendment-2026-12-26--moneyforwards-planned-update-explains-an-epos-notice)).

## Consequences

- Stored history is replayable: every successful run's `accounts.html` parses
  under the new parser as the processor's sweep reaches it.
- No balance, purchase, settlement, identity, release-comparison or freshness
  path reads the table in this change; nothing adopted or counted changes.
  Release adoption's observation-row comparison does not list the table.
- MoneyForward balances keep `observedAt` as capture time (ADR 0103); a reader
  that needs the provider's freshness reads this table beside them.
