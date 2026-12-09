# SBI securities identity interpretation

Layer C consumes every SBI Securities parser's observations without changing
Layer B; three parsers' references are not classified yet (below). The caller
scopes every account by source and producer. A producer identifies the collector
implementation, not a verified login identity; this currently assumes one login
per producer/source. Provider account references alone do not establish equality
across separate logins.

These references stay `unresolved` with a closed issue; no rule classifies them
yet, and no account is guessed:

- Foreign cash history (`sbi-foreign-cash-history`) rows are
  `sbi-securities:foreign` transactions whose schema states neither
  `specificAccountCode` nor `accountKind`. Each row of every capture maps to the
  bare reference `sbi-securities:foreign` (`missing-specificAccountCode`, with
  `missing-trade-currency` and `missing-security-identifier`, since a cash
  movement names neither), labelled as foreign securities custody with an
  unconfirmed category. Any other foreign row whose discriminator is missing
  joined that bare reference only under policies 1 and 2; from policy 3 it is
  scoped to its fetch run (below,
  [ADR 0117](adr/0117-sbi-foreign-account-discriminator-identity.md)).
- Reported income (`sbi-income-payments`) and realised gains
  (`sbi-realised-gains`) are valuations on `sbi-securities:income:<accountType>`
  and `sbi-securities:gains:<accountType>`
  ([ADR 0106](adr/0106-sbi-reported-income-and-gains.md)). The rule knows
  neither scope: `unknown-sbi-account-scope`, role `unknown`, label
  `SBI証券（口座区分未確定）`, and no security identifier (the provider product
  code stays in `extra`).

Display labels distinguish domestic custody categories (retaining the exact
code), foreign securities custody, foreign cash account kind, yen cash, and
aggregate assets. Security names reported by the provider are display-only;
renaming a security does not change its identifier or account mapping key.

Domestic deposit-type references retain their exact codes; domestic transaction
account labels remain a separate discriminator. Foreign securities use
`specificAccountCode`, while foreign cash uses `accountKind`. Matching text
across these fields does not prove the same subaccount. Missing discriminators
remain unresolved. The foreign cash history's rows (`sbi-foreign-cash-history`)
state no discriminator by schema and stay on the bare `sbi-securities:foreign`
reference in every capture. A foreign trade, position or valuation with no
usable `specificAccountCode`, or a foreign cash balance with no usable
`accountKind` (the trade parser accepts `""`, the positions and balances parsers
do not require the field), would otherwise land on that same reference and
entity: from identity policy 3 it is `unresolved` (reason
`missing-specificAccountCode` or `missing-accountKind`) on a source account
scoped to its fetch run,
`["sbi-securities:foreign", "missing-<field>", "fetch-run", "<id>"]`, so it
never shares an account with the cash ledger and custody and cash stay apart;
policy-1 and policy-2 runs left it on the bare reference and keep it as
recorded. A foreign transaction that does not state `specificAccountCode` at all
is read as a cash history row. No observed capture omits a discriminator
([ADR 0117](adr/0117-sbi-foreign-account-discriminator-identity.md)). Portfolio
summaries use an aggregate account role, and portfolio categories never become
instruments.

Domestic positions and valuations use the provider code and existing parser MIC
mapping. Trades use the exact issue code and recognized market label.
Four-character alphanumeric and five-digit codes remain intact. Unknown venues
retain provider-local code identity. Foreign RICs are provider-reported
identifiers; absent RICs use country-scoped provider codes. A code with no RIC,
no MIC and no country has nothing that scopes it: from identity policy 2 it is
`unresolved` (`missing-security-scope`) on an identifier scoped to its fetch run
(`sbi-security-code/fetch-run:<id>/<code>`), so two securities stating one code
in different captures never share an identifier; policy-1 runs gave it the
shared placeholder scope `unknown-country` and keep it as recorded. Only the
foreign positions parser can emit that shape, and no observed capture does
([ADR 0113](adr/0113-sbi-scopeless-security-identity.md)). No ISIN, exchange,
security-master match, tax-account equivalence, or current listing validity is
invented. Identity does not imply that reported valuations are additive or
holdings are complete.

Monetary units retain their role: a foreign transaction can have a JPY
settlement unit and USD trade unit. Foreign cash uses the balance instrument.
Position and valuation currencies retain their original denomination. A security
reference remains independent of these monetary units.

Synthetic identifier example: foreign `specificAccountCode=SPECIFIC`,
`securitiesCode=SYN`, `countryCode=US`, `ric=SYN.O` produces the exact provider
account discriminator and provider-reported RIC `SYN.O`; global instrument
matching remains unconfirmed. Foreign cash `accountKind=SPECIFIC` produces a
different account key.

Remaining evidence needed for stronger reconciliation: a verified foreign
account codebook, foreign cash account-kind semantics, the page labels of the
income and realised-gains `accountType` codes (`SPECIFIC_NORMAL`, `NISA_GROWTH`)
and how they relate to custody codes (without them those references stay
`unknown-sbi-account-scope`, [ADR 0118](adr/0118-smbc-aud-deposit-identity.md)),
venue aliases, cross-provider instrument identifiers with validity dates, and
explicit connection identity. Raw amounts and personal account values are not
required in this documentation or test assertions.
