# Layer C source identity boundaries

Identity plans classify existing Layer B observations. They do not assert
holdings, sum balances, deduplicate transactions, identify people, or create
cross-provider account aliases. The enclosing identity engine scopes account
keys by source and producer. Exact provider references stay in key material;
labels are not identity. The planning snapshot in `data/account-inventory.csv`
cannot prove a product is held.

| Source       | Accepted source account                            | Meaning and boundary                                                                                                                                                         |
| ------------ | -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Vpass        | `vpass:card-NNN`                                   | One verified trusted card binding (importer or collector, v1 or v2 token; ADR 0023, ADR 0029) gives provider-local card identity; absent/ambiguous evidence stays run-scoped |
| GLOBAL PASS  | `global-pass:card`                                 | Debit activity, separate from PRESTIA bank deposits                                                                                                                          |
| PRESTIA      | `prestia-bank:account:{no}:{CCY}[:deposit:{no}]`   | Provider account number and native currency, plus a term deposit's number: `deposit`, provider-local; each currency and each deposit is its own account                      |
| PRESTIA      | `prestia-bank:group:{group}`                       | Provider group total (the parser's seven groups, below), not a holding: `valuation-aggregate`, `aggregate`; any other group stays unresolved                                 |
| PRESTIA      | `prestia-bank:relationship`                        | Monthly average relationship balance, a qualification measure: `qualification-aggregate`, `aggregate`                                                                        |
| MyJCB        | `myjcb:{connection}:root`                          | Statement aggregate without physical/subcard assignment                                                                                                                      |
| MyJCB        | `myjcb:{connection}:j-point:total`                 | Displayed J-POINT total of the connection's login: `reward-account`, provider-local, label `MyJCB J-POINT`, or `MyJCB J-POINT（京銀JCBデビット）` for the Kyoto debit card's connection (policy 2)                                                        |
| MyJCB        | `myjcb:{connection}:j-point:acquired:{YYYY-MM-DD}` | J-POINT history acquisition bucket (ADR 0107): keyed as the connection's `j-point:total`, so it is that source account (`provider-jpoint-acquisition-bucket`)                |
| SMBC         | `smbc-bank:ordinary-yen`                           | Audited ordinary JPY deposit only; not Olive credit liability or AUD deposit                                                                                                 |
| SMBC         | `smbc-bank:ordinary-foreign-aud`                   | AUD balance of the login's one foreign ordinary account: `deposit`, provider-local, own label (policy 2, ADR 0118)                                                           |
| Mizuho       | `mizuho-bank:ordinary:{branch 3}:{account 7}`      | Provider branch and account number of an ordinary JPY deposit; balance and history rows share it (policy 2)                                                                  |
| Sony         | `sony-bank:deposit:{currency}`                     | Currency-specific deposit scope                                                                                                                                              |
| Sony         | `sony-bank:wallet`                                 | Debit-card activity; not another stored-value deposit                                                                                                                        |
| Sony         | `sony-bank:gross`, asset 001–011, loan 012–015     | Provider totals/categories, not established product holdings                                                                                                                 |
| SBI Shinsei  | `sbi-shinsei:{accountNo}`                          | Provider account reference and native unit; source ID is `sbi-shinsei-bank`                                                                                                  |
| SBI Shinsei  | `sbi-shinsei:fx-board`                             | Exchange-rate board, not an account: `valuation-aggregate`, `aggregate` (policy 2, ADR 0076)                                                                                 |
| SBI Shinsei  | `sbi-shinsei:customer`                             | Customer stage category, not an account: `qualification-aggregate`, `aggregate` (policy 2, ADR 0076)                                                                         |
| SBI VC Trade | `sbi-vc-trade:main`                                | Exchange account; separate from SBI Securities and Shinsei                                                                                                                   |
| V Point      | common bucket indices                              | Provider-local semantic bucket from explicit point type and expiration; missing/conflicting evidence falls back to fetch run                                                 |
| V Point      | store-limited group-item indices                   | Fetch-run-scoped reward buckets, unresolved durable binding                                                                                                                  |
| V Point      | `v-point:smfg:smbc`, `v-point:smfg:smcc`           | Display aggregates potentially overlapping common points                                                                                                                     |
| V Point      | `v-point:member`                                   | Member history scope                                                                                                                                                         |
| V Point Pay  | notification-events / prepaid-yen                  | Separate notification and historical event-balance roles, denominated in yen                                                                                                 |
| Mobile Suica | `mobile-suica:sf`                                  | SF scope, no physical card binding inferred                                                                                                                                  |
| MoneyForward | `moneyforward-me:moneyforward-account-v1-{64 hex}` | Verified account/service HMAC (retired importer), aggregator mirror, never mapped by name                                                                                    |
| MoneyForward | `moneyforward-me:moneyforward-account-v2-{64 hex}` | Verified account/service unkeyed digest (ADR 0029), aggregator mirror, a different account from its v1 identity                                                              |
| Recruit      | `recruit-point:member:common`                      | Displayed Recruit points: `reward-account`, provider-local (ADR 0142)                                                                                                        |
| Recruit      | `recruit-point:member:limited:{site}`              | One of the five site-limited balances, each its own `reward-account`; any other slot or a unit other than `RECRUIT_POINT` stays unresolved                                   |
| d POINT CLUB | `d-point:member[:total\|regular\|limited]`         | The member and its three balance slots, in `D_POINT`, share one `reward-account`, provider-local (ADR 0143)                                                                  |
| Yodobashi    | `yodobashi:member:points`                          | The online membership in `YODOBASHI_GOLD_POINT`: `reward-account`, provider-local; linked store cards stay unresolved (ADR 0144)                                             |
| WESTER       | `wester:member:points[:total\|basic\|limited]`     | The three displayed amounts and the history in `WESTER_POINT` share one `reward-account`, provider-local; no Wesmo! wallet or card link (ADR 0145, ADR 0163)                                           |
| Smart EX     | `smart-ex:member:points[:total\|basic\|limited]` | The EX point member and its three displayed amounts in `EX_POINT` share one `reward-account`, provider-local; no trip or card link (ADR 0153) |
| Smart EX     | `smart-ex:member:usage` | The member's purchases, cancellations and refund fees in JPY: `merchant-purchases`, provider-local; no link to the card that paid (ADR 0155) |
| Ponta        | `ponta:member:points`                              | The PontaWeb passbook total in `PONTA_POINT`: `reward-account`, provider-local; no Recruit, au ID or card link (ADR 0146)                                                    |
| Moppy        | `moppy:member:{held\|pending}`                     | Held and pending amounts in `MOPPY_POINT` share one `reward-account`, provider-local (ADR 0147)                                                                              |
| MUFG Card    | `mufg-card:card-{16 letters}[:exchangeable]`       | Operator-bound card alias (ADR 0148): JPY bills and usage are `card-statement-aggregate`, exchangeable points are `reward-display-aggregate`, both `aggregate`               |
| Mercari      | `mercari:member:sales`                             | JPY sales reports of the member: `marketplace-sales`, provider-local; no Merpay wallet link (ADR 0149)                                                                       |
| Merpay       | `merpay:member:points`                             | The displayed points in `MERPAY_POINT` (source `mercari-family`): `reward-account`, provider-local, separate from sales (ADR 0150)                                           |
| ドコモSMTBネット銀行 | `sumishin-sbi-bank:main:ordinary:JPY` | The yen ordinary deposit of the login's main account: `deposit`, provider-local; no account number, no other product (ADR 0161) |
| JAL          | `jal-mileage-bank:member:miles`                    | Valid miles and their activity in `JMB_MILE`: `reward-account`, provider-local; no JAL Pay or status link (ADR 0151, ADR 0156)                                                                            |
| PayPay CSV   | `paypay`                                           | Export scope; does not distinguish money, money-lite or reward buckets                                                                                                       |

The classifier accepts exact patterns from the checked-in parser registry.
Unknown source/pattern combinations remain unresolved. Vpass ordinals without
trusted sidecars and reward buckets without complete semantic evidence include
fetch-run ID because enumeration is not durable identity. Common V Point buckets
use the exact provider point type and expiration tuple, independent of index.
Provider enum meanings are not inferred. The parser's duplicated metadata must
agree if present. Empty expiry is preserved as a provider value; it does not
assert that points never expire. This groups source observations without merging
rows or adding balances. MoneyForward HMAC identity is stable across ordinal
changes; changing an alias secret does not authorize a merge. Coarse
single-account source scopes remain provider-local, not globally identified
accounts.

PRESTIA's groups are exactly the parser's seven: `yen-deposits`,
`foreign-deposits`, `premium-deposit`, `mutual-funds`, `money-trust`,
`borrowing` and `yen-current`. An account reference's currency must be three
upper-case letters; the account and deposit numbers are any provider value
without a colon.

SBI Shinsei's `{accountNo}` is any non-empty provider account id (its layout is
not observed, so the rule does not narrow it); the two exact parser constants
`fx-board` and `customer` are the only references the rule reads as
non-account statements, and only from identity policy 2. Every SBI Shinsei key
is `[reference, "unit", native unit]` under both versions, so the policy-2
classification is a new mapping revision of the same source account, and an
account reference keeps the same source account and account entity
([ADR 0076](adr/0076-sbi-shinsei-non-account-identity.md),
[identity operations](identity-operations.md#policy-2-sbi-shinsei-non-account-references)).

Money uses an explicit currency catalog. `CNH` is an offshore-renminbi variant,
not an ISO 4217 synonym for `CNY`. `V_POINT` is its own reward program. Unknown
codes are unresolved and scoped by source: the rules on this page use the source
ID as the scope, and the SBI Securities rule uses the scope `provider`, which no
other source's rule uses. SBI VC explicit asset codes are provider-local crypto
identities; provider products such as `BTCJPY` remain products. Product suffixes
never imply base/quote, spot holdings, networks or global token identity. Only
parser-preserved explicit execution currency pairs produce trade-unit and
quote-unit identities. Sony's usage currency is separate from settlement
currency. Shinsei's provider yen equivalent stays a JPY valuation of the native
currency account, not additional yen cash.

Provider-local classification is not authorization to add every metric together.
Sony category totals, MyJCB statement payments, SBI VC margin/withdrawal limits,
overlapping reward displays and post-transaction historical balances retain
their existing measurement semantics. Notification evidence does not establish
settlement. Existing current-snapshot selection and provenance remain unchanged.

Evidence: `packages/parsers/src/parsers/registry.ts` and each source parser;
`docs/sources/moneyforward.md` documents HMAC verification. Synthetic boundary
tests in `packages/identity/test/identity-other.test.ts` cover accepted and
rejected scopes, changing ordinals, currency roles and product separation;
`packages/identity/test/identity-sbi-shinsei.test.ts` holds the SBI Shinsei
policy-1 and policy-2 golden plans.
