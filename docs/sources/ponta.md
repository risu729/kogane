# PontaWeb points

## 2026-12-21 UTC — the member passbook

The owner approved official read-only checks and implementation of feasible
routes at 14:27 UTC. The
[member check](https://github.com/risu729/kogane/issues/501#issuecomment-7919648110)
used an established Chrome profile from 16:42 to 16:44 UTC. It reached the
[balance view](https://point.recruit.co.jp/point/pwbBalanceRef/) and
[history](https://point.recruit.co.jp/point/pwbUsehist/) identified in the
[official FAQ](https://faq.ponta.jp/answer/6417c9e9196b84c19082a947/). No ID
linkage, loyalty registration, email preference, exchange or payment operation
was attempted.

### Balance and scope

The `ポイント通帳` heading introduced an HTML passbook. The primary
`li.messageBalanceref01` for Ponta contained two blocks. The first
had a `strong.pontaPoint01` label of `Pontaポイント`, and the second a
`strong.pontaPoint01` with a digit count followed by `ポイント` and a
`span` with `（YYYY/M/Dまで）`. The duplicate in `div.pointDetailPonta`
showed the same label, amount and slash date in `p.pointType`,
`p.usablePoint` and `p.limitday`. The last omitted the parentheses.
These are two witnesses to the same aggregate, recorded once. The
display establishes a civil day for the aggregate. It establishes no
expiry time, activity clock or remaining quantity per grant.

The page also showed `リクルートポイント`, `期間限定ポイント` and a table of
site-limited points with expiry and service totals. Exclude all of those from
Ponta. The [Recruit Point balance](https://github.com/risu729/kogane/issues/461)
has a different route, `/point/balanceRef/`, on the same host. Shared sign-in
should be evaluated before registering a second collector. Nothing here
establishes an au ID linkage, one-to-one identity with an au PAY display or how
linked accounts should be consolidated.

### Expiry and history

[Recruit's terms](https://point.recruit.co.jp/doc/terms/pointlist1_1.html)
distinguish `最終のポイント加算日から12ヶ月後月末まで` before Ponta
membership registration from
`最終ご利用日（最終のポイント加算日または、ポイント利用日）から1年間`
after it. [Ponta's linkage matrix](https://www.ponta.jp/c/point-detail/)
also distinguishes the au and card cases. The passbook alone cannot
establish which services share a clock. Preserve the observed date
without inferring an extension.

The [provider FAQ](https://faq.ponta.jp/answer/6416f5ddbb8a5cfdb069ae8a/)
states a one-year window. `ポイント履歴` showed one
`select.historyTerm01` with `もっと前を見る` and ten month choices.
This count is a property of the observed view. It gives no pagination
or completeness guarantee. A `table.tableHistoryRecord01` had the
headers `日付`, `場所`, `ご利用内容`, `ポイント`. Rows showed a calendar
day, free text and an unsigned point count. Some had explicit
`pointRecruit` or `pointRecruitLimited` text. Other rows had no
category marker. A supplemental code could appear in the description.
Never capture these codes or infer that an unmarked activity belongs to
Ponta. A stable row identity, movement sign, cancellation handling,
active pagination and an export remain unverified.

### Authentication and next step

The balance view opened directly. History first reached the Recruit
identity screen and then the requested view without manual intervention.
No visible CAPTCHA appeared. There was no matching Pateat timing for
this visit, so the redirect does not prove a new authentication. Earlier
password sign-ins on this host included human verification. The
[security guide](https://img.point.recruit.co.jp/doc/security/security.html)
documents one-time passwords. This check establishes neither a fresh
sign-in path nor session renewal. No standalone HTTP client, API, WAF
behavior, app flow or third-party implementation was evaluated. The
native app and au portal are separate options in the provider FAQ.

Start with an offline parser for the matching Ponta-labelled balances
and dates. The [browser route](../new-collectors.md#2-routes) is a D
candidate at cost 4. A new login, extra check or registration prompt
stops the read. Before scheduling, verify supported authentication,
the capture boundary with Recruit and new layouts, including a zero
or missing expiry. No account data or cookies are needed for tests.

### Ponta balance projection

[ADR 0146](../adr/0146-ponta-balance.md) accepts one UTF-8
`application/json` projection up to 8 KiB in a successful run. Use a
null artifact URL, dataset and unit `balance` and key `balance.json`.
Only the exact public page constant below can identify the inquiry.
Never include an actual redirect, query, member reference or other service.
Use the labelled blocks in their original order, removing surrounding
whitespace and joining each positive ungrouped count to its unit.

```json
{
  "page": "https://point.recruit.co.jp/point/pwbBalanceRef/",
  "heading": "ポイント通帳",
  "summary": { "label": "Pontaポイント", "amount": "1200ポイント", "through": "（2096/4/30まで）" },
  "detail": { "label": "Pontaポイント", "amount": "1200ポイント", "through": "2096/4/30まで" }
}
```

These synthetic witnesses have the same amount and civil day. The parser
accepts one or two month and day digits. Refuse unverified zero, missing
or conflicting values, a changed layout or another route.

### 2026-12-24 UTC — one collector with Recruit Point

The passbook and the Recruit balance page use the same host, Recruit ID and
[login form](recruit-point.md#2026-12-24-utc--the-login-form-and-the-workers-route),
so one [Worker](../../services/collector-recruit/README.md) reads both, as two
connections with their own sign-in and run. The passbook's exact heading tag and
the nesting inside the two Ponta blocks were not recorded in the member check.
The reader therefore compares the blocks' text without white space, and a page
it cannot read leaves counts of the known elements in the trace. The history
stays uncollected: its rows do not say which are Ponta's.
