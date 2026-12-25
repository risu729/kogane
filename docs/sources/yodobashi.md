# Yodobashi Gold Point

## 2026-12-21 UTC — online membership

The owner approved official read-only checks and implementation of feasible
routes at 14:27 UTC. This entry covers
[the dedicated Gold Point issue](https://github.com/risu729/kogane/issues/508)
and
[the member check](https://github.com/risu729/kogane/issues/508#issuecomment-7918702523)
at 16:13–16:14 UTC. Only inquiry links were followed in an existing desktop
Chrome profile. No purchase, exchange, linkage, password reset, profile change
or selection of another account was attempted.

### One online balance

[The official balance guide](https://www.yodobashi.com/ec/support/member/function/mypage/yap/index.html)
explains that store points can be absent if the accounts have not been
linked. Even an available
[linkage option](https://www.yodobashi.com/ec/support/member/pointservice/gold/common/)
does not prove that a particular card belongs to this account. Treat the
online membership as one witness and leave its store coverage unresolved.
The member header, the history page and the account page can repeat one
total. Do not add them, count a purchase as points or infer a balance from
a scheduled award.

[Account information](https://order.yodobashi.com/yc/mypage/index.html)
had a single visible `th` labelled `ゴールドポイント` inside
`.pointInfoWidget .gpDetailBox > .gpUnit > table`. The adjacent
`td.txtArea` had two direct blocks.

- `.gPoint` had a `span.num` with integer digits and a `span.unit`
  labelled `ゴールドポイント`. No split into regular or limited points
  was visible. Thousands grouping and the zero-balance layout were
  not observed.
- `.expiration` contained two spans, a date of the form `YYYY年M月DD日`
  and `まで有効`. The month was a single digit in this observation.
  Preserve the displayed calendar day as evidence for the total. No
  per-award quantity, expiry time of day or time zone was shown.

### Activity window

The `ゴールドポイント利用履歴を見る` link led through sign-in to
[the history page](https://order.yodobashi.com/yc/mypage/pointhistory/index.html).
The heading read `ゴールドポイントご利用履歴一覧`. The same labelled
point widget repeated the total without the expiry block. A separate
`div.nb` in `form#js_i_form` read
`ゴールドポイントご利用履歴はございません。`. The on-page notice
limits the view to the three months preceding the login date and
mentions that cancellations can affect visibility. This is an empty
visible window. It says nothing about earlier activity or the balance.

[The status guide](https://www.yodobashi.com/ec/support/service/status_gp/index.html)
distinguishes point additions and uses, their reversals, other adjustments
and expiry. No populated row, stable key, original association, timestamp,
pagination or export was confirmed. An unfamiliar view or an absent widget
must not produce an empty history or a zero balance.

### Expiry terms

[Article 4(7) of the online membership terms](https://www.yodobashi.com/ec/sitepolicy/agreement/002/index.html)
says `ポイントの有効期限は、最終加算日より2年間とします。` The term starts on
the last point addition. Article 4 also distinguishes the provider's point
addition day from placing an order and allows for adjustments on returns. The
[customer guide](https://www.yodobashi.com/ec/support/member/pointservice/gold/index.html)
describes the latest purchase using the point card, while the balance guide
refers to the last use. Do not treat a login, spend, reversal or a linked store
event as a known renewal. A three-month view cannot establish the last
qualifying event over two years. Use the actual expiry display and leave
calculation unsupported.

### Authentication and runtime

The
[sign-in instructions](https://www.yodobashi.com/ec/support/member/function/login/index.html)
describe a member ID and password. Account information opened directly.
Following the inquiry link reached `/yc/login/index.html` on
`order.yodobashi.com`, then returned to the history page. Pateat completed this
sign-in without a manual step. Its operational record also shows an earlier stop
at the retry limit. Returning to account information exposed the same display
structure. No visible CAPTCHA or interactive verification was encountered on
this successful visit. Renewal, WAF behavior, session duration, unattended
sign-in in a fresh browser and HTTP-only access remain unverified.

The
[website terms](https://www.yodobashi.com/ec/sitepolicy/agreement/001/index.html)
describe personal use and domestic access. Articles 2 and 3 of the membership
terms restrict sharing credentials. Avoid transferring browser state. The
[mobile terms](https://www.yodobashi.com/ec/sitepolicy/agreement/003/index.html)
cover a separate service. Mobile clients, third-party integrations and their
licenses were not evaluated. No provider API or fixed maintenance window was
established.

The [research scale](../source-research.md) suggests a **D candidate,
cost 4** because the demonstrated read used a browser. Start with a
narrow synthetic parser for the labelled balance and its expiry. Verify
a fresh supported sign-in, an unambiguous member landing page and the
ordinary inquiry link before [collector registration](../new-collectors.md).
Stop at an unexpected challenge, account choice or write requirement.
A working desktop visit gives no evidence of a deployed collection.

A 16:31 UTC follow-up checked the scope of the assisted visit. Only a
password re-entry in an established profile was confirmed. The public
[sign-in page](https://order.yodobashi.com/yc/login/index.html) also has
a member ID field and a new-registration option. Two anonymous page
reads timed out before the form structure could be verified. Keep the
Worker unregistered until an initial sign-in and return to the member
page are independently verified.

### Sign-in form, 2026-12-24 UTC

At 14:16 UTC an agent opened public pages through Cloudflare's Browser Rendering
API without signing in or submitting anything. Both the account page and the
history page redirected to `/yc/login/index.html`.

- One `form#js_i_form` posts to `/yc/login/action.html`. It holds a one-time
  `postToken` and other hidden values that differ per page.
- `#memberId` (text, `メールアドレス`) and `#password` were visible.
- The radio `loginType` selects an existing member (`002`, preselected) or
  `新規会員登録` (`003`), which has its own `#mailAddress` input.
- The button is the link `#js_i_login0`, labelled `ログイン`. The site's script
  adds a hidden `login` value and submits the form.
- A second script path uses `#js_i_login2` and the value `loginLv2`. It was not
  on this page. It may be the password re-entry seen on 2026-12-21, which is
  unconfirmed.

No CAPTCHA was visible before a submit. The page loads a script whose path
(`/akam/`) belongs to Akamai, so a refusal after a submit is possible. The page
after a fresh sign-in, a rejected sign-in and any challenge remain unobserved.

### Browser Run visits, 2026-12-25 UTC

Two requested collections, at 09:29 and 09:38 UTC, opened the account page and
got no response within 30 seconds, not even the redirect to the sign-in page. No
login was submitted, and no value was typed.

The likely cause is the browser's user agent. These visits to public pages
through Cloudflare's Browser Rendering API used no login:

| User agent | Account page |
| --- | --- |
| `HeadlessChrome`, which the `BROWSER` binding sends | No response within 12 seconds, two of two visits (one on the sign-in page) |
| Ordinary Chrome on Windows or Linux | Sign-in form within two seconds, every visit |

The provider therefore seems to hold back a browser that says it is automated.
Naming another browser would hide that, which
[the collector guide](../new-collectors.md#1-order-of-work) leaves to the owner.
The owner chose the ordinary name on 2026-12-25 at 12:06 UTC, with one sign-in
attempt
([ADR 0144](../adr/0144-yodobashi-gold-point.md#amendment-2026-12-25-utc--the-browsers-name)).

That attempt ran at 13:42 UTC. The account page redirected to the sign-in page
and the form opened, in under two seconds. The login was read from Recludat and
the form was sent once. The provider sent no response for 32 seconds, neither a
refusal nor a page, and the run ended as `login-unconfirmed`. No mail from the
provider had arrived three minutes later. Whether it took the sign-in is
unknown. The likely cause is again that it holds back automated visits: only the
name was changed, and `navigator.webdriver` still says that the browser is
automated. Hiding more is not tried. The schedule stays disabled, no further
sign-in is made, and the owner decides whether the source goes on hold.

### Account inquiry projection

[ADR 0144](../adr/0144-yodobashi-gold-point.md) defines a single
`application/json` projection of the visible account widget. Require
UTF-8, at most 8 KiB, a null URL, dataset and unit `balance`, and key
`balance.json`. Use only the five strings shown by this synthetic example.

```json
{
  "label": "ゴールドポイント",
  "amount": "1200",
  "unit": "ゴールドポイント",
  "through": "2096年4月30日",
  "validity": "まで有効"
}
```

The reader accepts only a positive ungrouped integer and a valid
Japanese calendar date with one or two digits for month and day.
Retain the original text and its civil date without a time of day.
Refuse an unrecognized layout, extra fields, a missing date and a partial
or failed run. No history row is ingested. The
[collector](../../services/collector-yodobashi/README.md) writes this
projection.
