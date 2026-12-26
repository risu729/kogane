# ADR 0161 – Read the main yen deposit of ドコモSMTBネット銀行 from the JSON of its own pages

- Status: proposed until the PR merges
- Date: 2026-12-25 UTC
- Scope: the balance and the statement of the main account's yen ordinary
  deposit at
  [ドコモSMTBネット銀行](https://github.com/risu729/kogane/issues/456), formerly
  住信SBIネット銀行. Purpose accounts, SBI Hybrid, time and structured deposits,
  foreign currency, loans, points and the debit card are outside it.

## Context

The [route check](../sources/sumishin-sbi-bank.md#route-check-2026-12-25-utc)
found that the balance page and the statement page load their data as JSON. The
statement comes one month at a time. Each row has a 24-digit `irideDetailNo`
(noted as 20 digits until 2026-12-26) and the balance after it. Every answer
also has the customer number.

The balance answer has a list for each kind of product. The fields that their
rows need, the codes of other currencies and the paging of a statement are not
recorded yet, so they are left to later changes.

## Options considered

- The official CSV. It needs a file download and was not compared with the JSON.
- Parse every product list by analogy with the yen row. A guessed field would
  publish a wrong balance.
- Start with the main yen deposit, and name the place of the other products.
  Chosen.

## Decision

CORE 0184 registers the datasets `balance` and `activity` of the existing source
`sumishin-sbi-bank`, which enters `source-authority-v15` as a direct witness.
Both parsers started at version 1.0.0 and accept an independently successful
unit of a partial run.

- A capture is `{ schema, params }`, or `{ schema, request, params }` for a
  statement month. `params` is what the page received, without `customerNumber`.
  A capture that still has the customer number is refused. The statement answer
  does not name its month, so `request` keeps the account, currency and month
  the page asked for, and the parser compares them with the unit.
- `sumishin-sbi-bank-balance` reads `balance.json`. It emits one
  `account_balance` in JPY from the row of `mainAccountData` with the currency
  code `01`, account type `01`, business code `01` and product type `001`.
  `yenOrdinaryBalData` repeats this deposit and is not read. Another row of
  `mainAccountData`, or a row in one of the seven lists of the bank's other
  products, becomes an informational issue that holds only its place in the
  JSON, never a name or an amount. The securities lists are left to the
  [SBI Securities](../sources/sbi-securities.md) source.
- `sumishin-sbi-bank-activity` reads `activity/JPY/YYYY-MM.json` from
  `activity:JPY:YYYY-MM`. `irideDetailNo` is the external id
  (`identityOrigin: provider-id`). The amount is positive in the deposit column
  and negative in the withdrawal column. Transactions therefore shows a row once
  however often its month is read.
- The month is refused when the row count differs from `ttlNumOfTransDtl`, an id
  repeats, a day lies outside the month, the rows are not newest first, or the
  balances after the rows do not follow from the amounts. It is also refused
  when `scStartKey` is not empty, because that looks like a further page.
- The balance and the statement share one source account,
  `sumishin-sbi-bank:main:ordinary:JPY`, a deposit. No account or branch number
  is part of it.
- The family is `bank-movement`, which has no event writer. The balance enters
  the portfolio value as a stated deposit.

## Consequences

Until a collector runs, the portfolio value and the reported state name this
balance among the readings they lack. Afterwards the balance is part of the
portfolio value. The known net keeps its own list of three banks and does not
add this one; that needs a new policy.

An informational issue reaches nobody by itself, so the collector also answers
two [usage checks](0152-usage-checks.md) about rows of other products. If one of
the seven lists is missing or is no longer a list, the balance is refused. A
list with a new name is not noticed.

The points page is not parsed yet. The fields of its expiry and history lists
are not recorded, and the bank can show d POINT instead of its own points, which
[d POINT CLUB](0143-d-point-observations.md) also reports.

## Verification

Synthetic tests cover the sign, the ids, rows with the same day, text and
amount, an empty month and refusals of lost, repeated, reordered and foreign
rows. A sealed run through the Processor reads a growing month twice and lists
each row once beside one deposit balance. The rules were also checked on the
live pages in the owner's browser, with yes or no answers only. There no
`irideDetailNo` stood in two months. The first
stored captures were read on 2026-12-26. The reader then required 20
digits for `irideDetailNo`. The numbers have 24, so version 1.0.1 requires 24.
The collector uses the same reader and does not store a month it refuses, so
such a month has to be collected again; reading the stored captures again does
not bring it back.
