# Yu-yu Point source research

> Dated source research. No collector or parser exists for this source. See the
> [research scope](README.md), [current status](../current-status.md) and
> [schedules](../schedules.md) before using these notes as operational
> instructions.

Tracking issue: [#468](https://github.com/risu729/kogane/issues/468), priority
P3 by the owner's choice.

## 1. Scope and non-goals

ゆうゆうポイント (Yu-yu Point) is Japan Post's point program, signed in to with
ゆうID (Yu ID). The target is the balance, its displayed expiry and the award
and use history.

- Japan Post Bank ([#475](https://github.com/risu729/kogane/issues/475)) and
  JP BANK Card ([#481](https://github.com/risu729/kogane/issues/481)) are
  separate services with their own sign-in and data.
- Each Yu ID is a separate account. Never add or merge two that look alike.
- Never exchange points, order a product, request a delivery, merge IDs or
  change a setting.

## 2. Methods and dates checked

- 2026-12-21, 14:43 UTC: public pages only
  ([record](https://github.com/risu729/kogane/issues/468#issuecomment-7915882217)).
- 2026-12-21, 17:51 to 17:54 UTC: member pages in the owner's Chrome profile,
  read only
  ([record](https://github.com/risu729/kogane/issues/468#issuecomment-7921522656)).
  It keeps labels and shapes, not amounts or identifiers.
- 2026-12-23 UTC: the public expiry and two-step pages below, read again.

## 3. Official surfaces and available data

All member pages are on `site.jppt.pf.japanpost.jp`.

| Page                                                                     | Seen on 2026-12-21                                   |
| ------------------------------------------------------------------------ | ---------------------------------------------------- |
| [My Page](https://site.jppt.pf.japanpost.jp/my)                          | Total and its two parts                              |
| [Scheduled expiry](https://site.jppt.pf.japanpost.jp/my/expiring-points) | An explicit empty message. No populated row was seen |
| [History](https://site.jppt.pf.japanpost.jp/my/point-history)            | A year filter and an explicit empty message          |

On `マイページトップ`, `ご利用可能ポイント` equalled `通常ポイント` plus
`期間限定ポイント`. Each label and its `pt` value were consecutive cells of a
definition list. A shorter pair, labelled `通常` and `期間限定`, repeated the
same two quantities. Use the shorter pair only as a check. Provisional points,
advertising and exchange products also appear on the site and are not balances.

## 4. Granularity, retention and expiry

The empty messages establish no zero balance, no retention period and no
exemption from expiry. The shape of a history or expiry row, paging and any
export are unknown.

The
[official expiry page](https://faq-jppt.pf.japanpost.jp/hc/ja/articles/10944963210383)
states these rules from 2026-11-13:

- Ordinary points:
  「付与した日から2年後の同月末日（23時59分59秒）まで有効です。」
- Limited points: a deadline per grant, at most two years after it. A change of
  the balance does not extend it.
- Points received from family: 「受け取った日から5か月間有効です。」
- Points held on 2026-11-13, ordinary or limited, all became limited points
  valid until 2028-11-30 23:59:59.
- Earning, using or transferring points no longer extends a deadline.

The displayed split alone gives no grant date, so none of these rules can turn
the balance into dated lots.

## 5. Authentication and session lifecycle

The [entry page](https://site.jppt.pf.japanpost.jp/about) leads to a separate
Yu ID sign-in. Japan Post
[requires two-step authentication](https://www.post.japanpost.jp/newsrelease/pressrelease/4481904267.html)
for every Yu ID sign-in from 2026-10-20 and asks users to consider a passkey. On
2026-12-21 the screen offered a passkey and held a frame labelled as a CAPTCHA.
A passkey sign-in assisted by the browser succeeded without a prompt to the
holder and returned to the points site. The frame alone does not show that a
challenge was presented. Session length, renewal and a sign-in on a new
browser profile were not checked.

## 6. CDN, WAF and anti-automation

Not checked. Stop when verification needs a person, and never bypass a
challenge.

## 7. Native client and third-party implementations

Not checked.

## 8. Feasibility and next step

Web pages expose the balance in a signed-in browser. An unattended sign-in,
plain HTTP access and access from a cloud network are unverified, so no route,
cost score or automation level is proposed yet. The route is the owner's
decision ([order of work](../new-collectors.md#1-order-of-work)).

The next step without a sign-in is an offline reader of a closed projection of
My Page: the total, its two parts and the shorter pair, which must agree. It
needs an owner-approved binding for each Yu ID. Expiry and history wait until a
populated row has been seen.

## 9. Confirmed, inferred and unknown

- Confirmed: the three member pages, the balance split, the published expiry
  rules and the two-step requirement.
- Inferred: nothing is recorded as an inference.
- Unknown: row shapes, paging, retention, export, session length, automatic
  renewal, bot protection and cloud access.

## 10. Sources

- [Point site](https://site.jppt.pf.japanpost.jp/about)
- [Expiry rules](https://faq-jppt.pf.japanpost.jp/hc/ja/articles/10944963210383),
  read on 2026-12-23
- [Two-step authentication notice](https://www.post.japanpost.jp/newsrelease/pressrelease/4481904267.html)
- [Issue #468](https://github.com/risu729/kogane/issues/468) with the public and
  member checks of 2026-12-21
