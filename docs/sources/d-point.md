# d POINT CLUB

## 2026-12-21 UTC — member web inquiries

The owner authorized official read-only visits and implementation on feasible
routes at 14:27 UTC. This record covers the
[member checks](https://github.com/risu729/kogane/issues/463#issuecomment-7917518863)
at 15:35–15:37 UTC and a
[second check](https://github.com/risu729/kogane/issues/463#issuecomment-7917680685)
at 15:41–15:43 UTC. Both visits used an established Chrome profile. The
member could see a balance, history and upcoming expiry. The checks used
the site's links, month selector and filters. They did not test a fresh
sign-in or request any change to an account or its points.

### Which account to observe

One d POINT CLUB membership is the initial scope of
[the dedicated source](https://github.com/risu729/kogane/issues/463).
The [bank's linked display](https://github.com/risu729/kogane/issues/456)
and [Recruit's linked display](https://github.com/risu729/kogane/issues/461)
must not add accounts or balances. No rule for resolving several d ACCOUNT
identities, merged memberships or shared cards was verified. Do not infer
identity from equal amounts. Exclude investments, ranks, future awards,
email notifications and point-use settings.

### Read surfaces observed

- [Point details](https://dpoint.docomo.ne.jp/member/point_info/index.html)
  displayed `ポイント合計` and `うち期間・用途限定`. Under
  `section.pointinfo_details > div.inner > dl.datablock.border_bottom`
  select the direct `.dpoint_total` and `.dpoint_limited` children.
  Each has a `dt.datablock_title` and a `dd.datablock_data` with integer
  `span.point` and separate `span.datablock_unit` reading `P`. Other
  blocks reuse table styling. The limited amount is included in the total.
  A regular remainder can only be derived from the two figures in the same
  view. Reject a negative remainder, preserve the derivation and keep all
  three out of additive totals.
- [Activity](https://dpoint.docomo.ne.jp/member/point_history/index.html)
  had one `select#monthsPoint` with 13 choices, each labelled `YYYY年MM月分`
  and valued `YYYYMM`. The `.selectBtnWrap` choices were `すべて`, `獲得`,
  `利用` and `失効`. The first remained active across three month changes.
  Three months had entries. A fourth showed
  `表示可能な履歴情報がありません。` in
  `.pointInfoError > p.error_title`. Selecting the expired filter on a
  populated month produced the same text. Require the selected month and
  active all filter. An empty message alone proves nothing about a month.
- [One-year expiry](https://dpoint.docomo.ne.jp/member/point_expire/index.html)
  showed a `.expire_limit_wrap > dl.expire_limit` with a
  `dt.expire_limit_date` in `YYYY/MM/DDまで` form and
  `dd.expire_limit_data` containing a negative integer in
  `span.expire_limit_point` and `P` in `span.expire_limit_unit`.
  The visible date and negative sign describe a scheduled loss. No
  category was established on the row. Do not book a debit, infer a
  category or match a past award by quantity.

### Activity detail and limits

Visible `ul.pointInfoWrap > li.moreitem` entries had a
`.reflectedDate .dateWrap` with a slash date `YYYY/MM/DD` and
`(反映日)`. Those dates matched the selected month. In
`.pointInfo_inner > .point_detail` the store or description is separate
from `p.point`. Its `span.pointNum` held an explicitly signed integer,
with `P` and a type on the next line. The observed pairs were
`point_get`, `+`, `獲得` and `point_use`, `-`, `利用`.
Only accept well-formed unsigned digits after the sign and valid grouping.

In the same entry, `.date_detail > p.usedDate` can give
`利用日：YYYY/MM/DD`, even on an award. Some limited awards also had
`.date_detail > p.expirationDate` with `有効期限：YYYY/MM/DD`. The
`.icon_list > li` marker `期間・用途限定` appeared on both earned and
used rows. A missing marker alone does not establish regular status.
A dated award does not establish its remaining quantity. Keep duplicate
rows. An immutable activity key, posting finality, corrections,
cancellations, migration, nonempty expiry activity, page size, pagination
and exports were not verified.

The
[documented history limit](https://dpoint.docomo.ne.jp/static/guide/faq/PointHyouji/PointHyouji16/)
is 13 months including the current one. The
[expiry display limits](https://dpoint.docomo.ne.jp/static/guide/faq/PointHyouji/PointHyouji02/)
are three nearest entries in the 60-day view and up to 48 regular and
99 limited entries in the one-year view. Neither a short list nor hitting
a cap establishes completeness or authorizes clearing a previous balance.

### Expiry policy checked on 2026-12-21

The [current guide](https://dpoint.docomo.ne.jp/guide/about_dpoint/) dates the
change to **2025-12-01** and says
`最後にdポイントをご利用（ためる・つかう）した日から12か月後まで`. Regular
points last through the corresponding date 12 months after eligible activity.
The guide uses the reflected date, which can follow the usage date. The
[membership terms](https://dpoint.docomo.ne.jp/dpc/d_account/kiyaku.html) also
address transfers, receipt and exceptions. For limited points the
[official FAQ](https://dpoint.docomo.ne.jp/static/guide/faq/Point/Dpoint89/)
says `「dポイント（期間・用途限定）」の有効期限は延長されません。`
Their expiry varies by award and does not extend.
[The validity day is inclusive](https://dpoint.docomo.ne.jp/static/guide/faq/Point/Dpoint59/).
Preserve the displayed day. Do not use the former 48-month rule or
calculate a deadline until eligibility, exceptions and the necessary
activity evidence are verified.

### Authentication, runtime and next check

No interactive login or CAPTCHA appeared on either visit. The
[site notice](https://dpoint.docomo.ne.jp/guide/attention/index.html)
describes continuity across compatible services. The
[d ACCOUNT terms](https://id.smt.docomo.ne.jp/src/utility/rules1.html)
say validity varies by site and prohibit third-party use of authentication
information and excessive load.
[Interactive sign-in](https://id.smt.docomo.ne.jp/src/utility/detail_08_04.html)
can involve a passkey or two-step verification. A clean profile, renewal,
session lifetime, HTTP-only access, WAF behavior and the underlying
requests remain unverified. The
[d ACCOUNT maintenance page](https://id.smt.docomo.ne.jp/src/dlogin/maintenance.html)
covers authentication services. No recurring point inquiry window was
established.

The [official app](https://dpoint.docomo.ne.jp/guide/howto_dpoint/app/)
exists. Native access, third-party clients and their licenses were not
evaluated. No external client or dependency is proposed. On the
[source scale](../source-research.md), the web route is a **D candidate,
cost 4**. A browser is the only observed way to render these views.
A scheduled Worker cannot count on access from an existing desktop
profile. No documented export, authenticated HTTP reader or unattended
sign-in has been established.

[ADR 0143](../adr/0143-d-point-observations.md) limits parser support
to the observed views and tests them with synthetic screen data.
Before [collector registration](../new-collectors.md), verify a normal
fresh sign-in and renewal and the read-only boundaries in an approved
environment. Stop at an interactive requirement, access restriction,
unexpected account choice or unresolved read/write ambiguity. Do not
transfer browser state, change authentication, apply, exchange or invest
points, link accounts or change settings.
