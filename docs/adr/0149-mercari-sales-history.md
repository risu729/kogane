# ADR 0149 – Preserve Mercari sale profit without inferring a payout

- Status: accepted (merged 2026-12-23 in
  [#2170](https://github.com/risu729/kogane/pull/2170))
- Date: 2026-12-21 UTC
- Scope: [Mercari sales](https://github.com/risu729/kogane/issues/459).
  The owner approved official read-only checks and implementation of
  feasible routes at 14:27 UTC.

## Context

The [sales table](../sources/mercari-family.md#sales-table-and-pagination)
presents completed sales with separate price, fee, shipping, profit and purchase
completion day. One sampled transaction link matched the item ID text in the
detail. The full value cell included a button. The
[year check](../sources/mercari-family.md#year-selection) confirmed a short
first page without controls. It established no history completeness. The
[provider](https://help.jp.mercari.com/guide/articles/95/) also describes an
early receipt option. The displayed sale alone cannot establish the posting
date, wallet amount or timing of a bank transfer.

## Options considered

- Infer a wallet credit from each completed sale. This would confuse a
  sale with the balance history and could double count a future credit.
- Open every transaction detail to get a separate purchase time. This
  exposes unrelated names, messages and delivery information. A purchase
  timestamp still gives no wallet posting time.
- Record a bounded window of seller reports from the table alone. Check
  the price and stated costs against the displayed profit. Retain the
  purchase completion day and leave the cash effect unclassified.

## Decision

Use the third option. CORE 0157 registers `mercari-sales-history` version
`1.0.0` on the existing `mercari-family` source under
`source-authority-v12`. Its `coverage-v1` policy admits a successful
sales unit even if a separate inquiry failed. The history has no snapshot
selection or deletion semantics.

Require the first page and a confirmed active sales period. Accept up
to three full all-period pages or two full year-filtered pages. Each
full page must contain twenty rows and still offer forward navigation.
A year may also have a single short nonempty page with neither control.
The active year, exact route and all displayed days must agree. Check
the nine columns, completion notice and lower bound on every page.
Keep the two literal placeholders as text, never as invented costs.
Reject unknown layouts, duplicate references and unreconciled amounts
for the entire window.

One observed sale is one non-additive transaction in the member's
`mercari:member:sales` scope. The observation carries the provider's profit with
separate price and cost details. The external ID is a source-scoped collector
fingerprint of the transaction link, kept distinct from a raw provider
identifier. It locates repeated references within the captured window. It also
names the same sale in a later window, so the Transactions read lists each sale
once, from its newest capture, and keeps a sale that a later window no longer
shows. A completion day later than the capture's day in Japan refuses the
window. A matching amount and date cannot identify a sale. Register the
`marketplace-sale` family in transaction registry v8 with no event writer. It
supplies no transfer, income, spending, wallet posting or settlement leg.

## Consequences

The parser accepts no item titles, personal identifiers, messages or
detail URLs. A future collector must privately bind the item link before
sealing. It needs independent review of that boundary, fresh sign-in,
multi-page endings, refunds and correction behavior. A forward button on the
last captured page means additional history may exist. This change
registers no collector, producer, access, balance or schedule.

## Verification

Synthetic tests cover all observed navigation states, malformed filters,
duplicate references within and across pages, unknown placeholders,
exact arithmetic above the safe integer range and invalid dates. The
sealed-run test checks one successful history unit in a partial run,
the published transaction count and stored components, one seller
scope, no wallet balance and rejection of a later inconsistent window.
