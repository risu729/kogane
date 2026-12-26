# Vpass

## 2026-12-25: Card-use notice mail

SMBC Card's ご利用通知サービス mails each use within one to three minutes, from
`statement@vpass.ne.jp` with the subject `ご利用のお知らせ【三井住友カード】`.
The 40 mails of the five weeks before 2026-12-25 pass DKIM and DMARC for
`vpass.ne.jp`. The text part has one line each:

- `ご利用カード：` the card's product name
- `◇利用日：YYYY/MM/DD HH:MM`
- `◇利用先：` the shop, sometimes with the payment method after `／`
- `◇利用取引：` `買物`, `取消` or `返品`
- `◇利用金額：` `N円`, or `N.NNJPY` for some foreign shops

The mail says that it reports an authorization and settles neither the use nor
the bill, and that recurring payments and some electronic money (ETC, PiTaPa)
are not notified. A 取消 prints the time of the cancellation, not of the use,
and its amount has been seen with either sign. The one 返品 seen came under
another subject, `ご利用明細のお知らせ`, which is not read.

The same uses appeared in Kogane 51 to 136 hours after the mail, all 28 with an
equal amount and a date at most one day apart. Three statement rows had no mail.
The mail and the site print the card name differently (character width, spaces,
a `／` suffix, `VISA` for `V`). [ADR 0159](../adr/0159-card-use-notice-mails.md)
decides what Kogane does with the mails.

## 2026-11-19: Card product names in the stored credit captures

A counts-only read of the stored `credit/authori.json` and `credit/revo.json`
of one daily credit run (inside the Cloudflare API sandbox, returning only
counts and shape flags) found `cardName` on every card in both files: the two
files agree on seven of seven cards, the seven names are distinct, and no
name contains a digit or a masked card number. No name, identifier or
financial value left the sandbox or is recorded here. Reader 1.1.0 keeps the
name for the account label
([ADR 0120](../adr/0120-readable-account-labels.md)).

## 2026-11-19: Finalized header rows are not in `allCnt`

Read by the owner, counts only, from one natural collector run (2026-11-18
21:00 UTC, all seven cards): the counts-only diagnostic lines and a bounded
projection over the run's stored pages that returned only per-month count
differences and row-kind counts. No login, collector run, amount, text,
month or identifier was involved or retained.

Every finalized statement page (`WebMeisaiTopDisplayServiceBean`; 30 months
across the seven cards, each month one page) carried exactly one `45` row
(5 data cells) and one `4C` row (4 data cells, empty `data[1]`). In every
month `webMeisaiTopK3Vo.allCnt` equalled the `4K/002`, `4K/005` and `4K/007`
rows and did not count the two header rows; it was stable across pages.
Customized pages already met their `total`.

The collector's month check therefore leaves the two header kinds out of a
finalized page's count, on the owner's decision D1
([ADR 0023's 2026-11-19 amendment](../adr/0023-vpass-collector-card-binding.md#amendment-2026-11-19-a-finalized-pages-45-and-4c-header-rows-are-not-counted));
the parser's accepted row kinds are unchanged. What the header rows mean, and
whether a later page of a multi-page month repeats them, was not observed.

## 2026-11-10: Daily per-card credit and revolving snapshots

Observed on the owner's machine in the existing authenticated Chrome session,
using only normal card selection and read views. All seven offered cards
returned the same authori (51 fields) and revolving (19 fields) shapes.
No credentials, identifiers, account labels or financial values are recorded
here. This observation did not invoke a collector, deployment or replay.

The existing dropdown `select#vp-view-VC0205-001_RS0051_cardIdentifyKey`
has seven real choices. The member request envelope is
`header{requestHash:number,requestTimestamp:number,corpCode:string}`,
`body{content:object}`. Normal selection POSTs
`/memapi/jaxrs/multicard/operation_card_update/v1` with
`content{cardIdentifyKey:string}`. Reuse the existing selection and stable
card tuple binding; the ordinal or display name is not a new identity.

The available-credit view is `/memx/authori/shokai/index.html`.
Its observed POST sequence, each with `content{}`, is:

1. `/memapi/jaxrs/authori/xt_authori_shokai/v1`.
2. `/memapi/jaxrs/authori/authori_shokai_cvv2_input/v1`.
3. `/memapi/jaxrs/authori/authori_shokai/v1`.

No security code was entered. A response requiring a new interaction remains
unsupported. Successful response headers carry `resultCode`, `resultMessage`,
`transitTo`, `loginFlg` and private `vpSessionBean` material. The latter
must be removed before storage. All seven revolving headers also contain
`siteCatalystSessionBean`; their `vpSessionBean` has
`userName,cardName,corpName,scbcKbn,globalid,externalId,cardCode,preLoginDate`.
Both card name and code are strings and can be checked against the selected
card before redaction. No values are recorded.

`body.content` contains only `AuthoriShokaiDisplayServiceBean`, whose
keys are `authoriShokaiVo` and `authoriShokaiDisplayVo`.
The former has `dataNotFindFlag:boolean`, `shokaiDate:number`
(13-digit epoch milliseconds), and these string fields:

```text
allBalance,allLimit,allLimitInExpansion,allPossible,allReply,allReservation,
authoriEntryFlg,authoriReservationFlg,balanceCodeCs,balanceCodeShopping,
cardBalance,cardLimit,cardLimitInExpansion,cardName,cardPossible,cardReply,
cardReservation,cashingBalance,cashingLimit,cashingOnceBalance,cashingOnceLimit,
cashingOncePossible,cashingOnceReply,cashingPossible,cashingReply,
cashingRevoBalance,cashingRevoBalanceFlg,cashingRevoLimit,cashingRevoPossible,
cashingRevoReply,crevoLimitCode,csLimitCode,customerCsCode,divisionBalance,
divisionLimit,divisionPossible,divisionReply,edificeCode,overseasCashingBalance,
overseasCashingLimit,overseasCashingPossible,overseasCashingReply,
overseasCashingLimitCode,divisionLimitCode,revoBalance,revoLimit,revoPossible,
revoReply,revoLimitCode
```

Monetary strings are integers in **thousands of JPY**, not yen.
For the observed all/card/revo/division triples, raw / 10 equals the displayed
decimal in 万円. Preserve the reported 1,000 JPY precision; multiplying by
1,000 converts the displayed quantity, without establishing exact-yen debt.

The display is one recursive tree with `autoriShokaiDisplayList` arrays.
Nodes carry `mobileTitle,title,balance,limit,possible,hyoujiFlg` strings.
The root, card and cashing nodes additionally have `rowControlCnt` and
`colControlCnt`; other observed nodes omit both.
Both title fields equal one of the following codes:

| Suffix after `00.authori.` | Meaning                               |
| -------------------------- | ------------------------------------- |
| I0010023                   | Overall shared credit (root)          |
| I0010024                   | Selected card                         |
| I0010025                   | Revolving                             |
| I0010027                   | Installment, twice and bonus payments |
| I0010030                   | Cashing                               |
| I0010031                   | Cashing revolving                     |
| I0010028                   | Overseas cashing                      |

Every observed display amount matches `^-?\d+(\.\d+)?$`, with no
commas, units or empty strings. `hyoujiFlg="0"` is visible;
`"1"` is hidden. Hidden numeric zero is unavailable, never a balance
of zero. Desktop/mobile HTML tables duplicate the same data and must not
produce separate publications. Unobserved cashing semantics are not published.

The page says residual balances can include merchant slips not yet received
(except iD), and can differ from statements. Revolving/installment availability
and the overall multiple-card credit are shared. The linked
[official multiple-card FAQ](https://faq-mem.smbc-card.com/--69969baf721b58bfcb274e79)
explains that the highest limit is the overall limit and another card's usage
reduces availability. These metrics are overlapping provider reports:
never sum overall/card/component/available values or derive availability by
subtraction.

The separate exact-yen view is `/memx/revo/index.html#info`, POST
`/memapi/jaxrs/revo/xt_revo_shokai/v1`, `content{}`.
`body.content` contains `CustomizedRevoShokaiAnsPcDisplayServiceBean`,
`Condition.RiyouHouhouMsg.value:string` and
`ContextRootServiceBean.contextRootInfo:{}`. The 19 bean fields are:

- Numbers: `revoLimit,revoMonthlyKingaku,revoBonusMonth1,revoBonusKingaku1,
  revoBonusMonth2,revoBonusKingaku2,revoMonthlyKinFlag,totalLimit`.
- Strings: `chengeCourseExplanation,revoZan,revoFeeRate,courseName,userName,
  cardName,revoAnnaiCode,hensaiAmount,courseExplanation,revoPayCoursePtn,
  revoPaymentCode`.

`revoZan` and `hensaiAmount` are signed ASCII integer strings
(`+` was observed); the UI explicitly labels their values 円.
Only these two fields establish exact reported yen values. `revoLimit`
is displayed in 万円; its raw scale is not inferred or published here.

The existing `web_meisai_top/v1` statement response lacks these available
credit/outstanding fields, but does contain credit-limit/revolving advisory
fields in `webMeisaiTopK3Vo`:
`revoOvly,limitOvly,limitWord:string[8], limitIncreaseMsg,revoFl:number,limitCnt:number,limitList:string[2][9],revoWaku, callLimitMsgFlg:number`.
Its masked limit advisory is retained; this work does not claim that statements
contain no limit information. It does not duplicate V Point collection.

Exact installment debt finer than 1,000 JPY was not observed. The catalogue
therefore keeps Vpass balance coverage partial under #1256. No bank balance,
canonical liability, asset total or financial action is established by these
snapshots.

## 2026-11-12: The normal Authori module transition

A normal reload of the existing authenticated Authori read view rendered its
available-credit heading, logout control and table. No login, credential,
security-code or financial action was entered. The final Authori API response
was HTTP 200 JSON, with a successful result code, true `loginFlg` and the
expected `AuthoriShokaiDisplayServiceBean` content. Its `transitTo` was the
normal public module identity, not an empty string.

The view's loaded public `/memx/authori/shokai/js/widget/info.js` declares
`vp.member.pages.info` and initializes with `WebApiConst.API.VC0403001_RS0003`.
The loaded `/app/memx/js/widget/WebApiConst.js` maps that constant to
`/memapi/jaxrs/authori/authori_shokai/v1`. The view's `js/main.js` accepts the
`info` hash and initially loads the dummy widget, whose initial calls match
the sequence above. An in-memory comparison of the final successful response's
transition against that exact public module returned true. No raw transition,
body, session value, identifier or financial value was retained.

Read-only operational metadata found Authori parser rejections alongside
successful revolving publication from the first scheduled credit captures.
A bounded server-side projection of one previously failed stored Authori
artifact returned only closed codes, booleans, known key names/types and
counts. It matched the same public module, successful result code and true
login flag. The 1.0.1 parser's first failure was its empty-only transition
guard. Excluding that guard only for diagnosis left that artifact's existing
content/type/display comparisons satisfied. This identifies one actual stored
failure; it does not prove the inner reason of every other failed artifact.

Reader 1.0.2 accepts exactly the empty transition or `vp.member.pages.info`
for `credit/authori.json`. The empty transition remains supported for prior
accepted captures. `credit/revo.json` remains empty-only. Unknown transitions,
false login flags, unsuccessful result codes and malformed financial content
remain rejected. This compatibility correction adds no new financial meaning,
precision or provider-data catalogue coverage. Production publication after
release remains a separate verification step.

## Installment and cashing debt (2026-12-24)

No card has an installment or cashing debt: in the captures of 2026-12-23 all
seven cards state zero for `divisionBalance` and for the four cashing balances,
whose rows are hidden. The exact amount of an installment debt, stated here in
steps of 1,000 JPY, can't be observed until there is one. Each card's daily
credit run answers two usage checks ([ADR 0152](../adr/0152-usage-checks.md))
from the same answer: `installment-balance` and `cashing-balance`, `in_use` when
a balance is not zero. A debt under 1,000 JPY may read as zero there.

## Cashback balance (2026-12-24)

Observed on the member site, signed in, with read calls only. The call takes the
request envelope above with `content{}` and answers for the selected card.

The cashback carried over (キャッシュバック繰越残高,
`/memx/vmvalue/index.html`): a balance that lowers the card's next bills and
expires after three months. POST `/memapi/jaxrs/vmvalue/vmvalue_shokai/v1`
answers `VmValueShokaiDisplayServiceBean` with `balanceAllKingaku`,
`balanceVpKingaku` (exchanged V Points), `balanceOtherKingaku` (campaigns and
other points), four slots `limit1` to `limit4` with their balances, all
strings. It is zero on all seven cards, so it is not collected; the daily
credit run answers the usage check `cashback-balance` from it and stores
nothing.

## Yearly benefit progress (2026-12-24)

Observed on the member site, signed in, with read calls only; no value is
recorded here. The card settings page (`/memx/myset/index.html`) shows
特典達成状況: 現在の累計金額, the spending counted toward the selected card's
yearly benefit.

POST `/memapi/jaxrs/myset/v1` with `content{}` answers for the selected card,
with the header of the other member calls and an empty `transitTo`.
`MysetInfoDisplayServiceBean.useMeterInfoAreaDisplayFlag` is `1` on three of the
seven cards, with `useMeterInfoAreaDataStatus` `00` and 18 string fields in
`UseMeterAreaDisplayVo`. On the other four the flag is `0`, the object has no
field and the stored captures of 2026-12-26 have no status field. The collector
refuses a status that is not text, so a stored answer without one had none.

| Field                            | Meaning                                                           |
| -------------------------------- | ----------------------------------------------------------------- |
| `usageAmount`                    | The amount so far in yen, digits only                             |
| `totalStartDate`, `totalEndDate` | The period counted (利用対象期間), `YYYYMMDD`                     |
| `pointGrantDate`                 | When the points are due if the goal is met                        |
| `displayPattern`                 | The card programme |
| `annualCode`, `annual`           | Whether the yearly fee is waived for good       |
| `createDate`                     | `YYYYMMDDhhmmss`; the page prints two days earlier as its 更新 date |

The page has a block for the patterns `1` to `8` and `A` to `D`, and each prints
`usageAmount` as the amount so far. The goal is not in the answer: the page
reads it from the public
`/common/dynamic/memx/js/view/MysetData_<pattern>.json`.

The same object holds a contract number, the join and contract dates and the
yearly fee, and the rest of the answer the card's notice and limit settings. The
collector stores only the fields in the table, the two flags, `inquiryDate` and
the header's result, login and transition fields.
