# Moppy

## 2026-12-21 UTC — held and pending points

The owner approved official read-only checks and implementation of feasible
routes at 14:27 UTC. A
[desktop check](https://github.com/risu729/kogane/issues/506#issuecomment-7919642391)
from 16:46 to 16:48 UTC used the existing authenticated Chrome view.
[The help page](https://pc.moppy.jp/help/detail/?dcv=1&id=22) led to
[My Page](https://pc.moppy.jp/mypage/). Only the passbook display filters were
changed. The check used no fresh sign-in, ad, exchange, claim, profile or
account change.

### Two different quantities

The summary, `div.m-mypage__user-status`, contained one
`a.m-mypage__point__point`. Its first block showed the held amount in
`p.a-mypage__point__point`. The second paired
`dt.a-mypage__user-status__label` containing `判定中ポイント` with
`dd.a-mypage__user-status__value`. Each rendered an integer and the
unit `P`. Both grouped and ungrouped digits were visible. Do not include
a nested unit span twice. The first number has no separate text label
in the observed widget. The ordering and meaning come from the
provider's illustrated help for `所有ポイント` and `判定中ポイント`.
An extra or reordered amount needs new evidence.

The first is a current point balance. The second is a pending amount
whose outcome can change. Keep it separate from held assets and approved
credits. Never promote the pending quantity into assets. An adjacent
exchange action is outside scope.
In a separate `div.o-mypage__bankbook`, the `ポイント通帳` heading
included `p.a-point__time` showing `YYYY/MM/DD HH:MM 時点`. That minute
belongs to the passbook. It does not timestamp either summary quantity.

### Activity

The `ポイント明細` panel offered `判定中`, `承認`, `否認` and `コイン明細`.
Each of the first three was viewed. A selector per status had `すべて`
and twelve month buttons. The official guide specifies 12 months for
pending entries by usage month. These options give no independent
guarantee of complete approved or rejected history.

The pending table used `利用日`, `サービス名` and `その他`.
Approved entries used `判定日`, `サービス名` and `その他`. Rejected
entries used `判定日` and `サービス名`. A separate usage day could
appear inside a decision row. All observed row dates lacked a year.
An approved preview had four rows before `もっとみる`. The approved
and rejected layouts both displayed point amounts. Neither an unsigned
quantity nor a decision day establishes a spend. Do not turn a rejected
entry into a debit or a pending and approved row into two credits.
Full dates, original associations, export, pagination, exchange
statuses, cancellation and expiry rows were not established.

### Authentication and expiry

[Article 16 of the terms](https://pc.moppy.jp/rule/index.php) distinguishes
`最終のログイン日から180日が経過した場合` and
`180日間ポイント獲得がない場合`. For the latter, qualifying credits
are recorded on the approved ledger. Pending entries, coins, failed
exchange reversals and certain member transfers are excluded. The terms
also describe a separate rule for Moppy Pay. Do not infer enrollment,
a last qualifying date, an exact cancellation day or an extension from
a visit to My Page.

[The face verification guide](https://pc.moppy.jp/face_authentication/guide.php)
covers access from another device. No challenge or CAPTCHA appeared on
this established session. Session lifetime, renewal, WAF behavior,
standalone HTTP reads, native app collection, external clients and
their licenses were not evaluated. There was no confirmed public API
or download route in the checked views.

An offline parser for just the two reported quantities is feasible.
Keep the [browser route](../new-collectors.md#2-routes) holder-assisted
at E, cost 2. A fresh login could change the inactivity clock. Before
scheduling any access, establish whether a recurring read changes that
clock. Stop if sign-in or additional verification is required.

On 2026-12-24 at 14:06 UTC the owner decided that a sign-in that extends the
expiry is fine, so the clock no longer blocks scheduled access. Sign-in
challenges still do
([route check](../new-collector-feasibility.md#member-sign-ins-2026-12-24-utc)).

### My Page summary projection

[ADR 0147](../adr/0147-moppy-balance.md) accepts a single UTF-8
`application/json` projection up to 8 KiB in a successful run. Use a
null artifact URL, dataset and unit `balance` and key `balance.json`.
Require the exact public route. Keep the two children of the observed
summary in order and join each count with its single `P` suffix.
The strict shape below uses synthetic values.

```json
{
  "page": "https://pc.moppy.jp/mypage/",
  "summary": ["1,200P", { "label": "判定中ポイント", "amount": "300P" }]
}
```

Accept integers with either no grouping or three-digit comma groups. The held
amount must be positive. The pending amount may be an explicit `0P`. Never
append a second unit from a nested span. Additional or missing quantities, the
wrong order, a different label or passbook details invalidate this projection.
Only the first figure is held.
