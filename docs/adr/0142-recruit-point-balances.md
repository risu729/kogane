# ADR 0142 — Keep Recruit Point balances separate by spending scope

- Status: accepted (merged 2026-12-23 in
  [#2149](https://github.com/risu729/kogane/pull/2149))
- Date 2026-12-21 UTC
- [Issue 461](https://github.com/risu729/kogane/issues/461)
- The owner requested implementation where collection is feasible. The
  account slots, promotion rules and eligibility checks below are an agent's
  design. The [source record](../sources/recruit-point.md) describes the
  approved member inquiry and its limits.

## Context

The desktop balance page shows Recruit points and site-limited points
alongside linked reward programs and overlapping usable totals. The member
inquiry reconciled to five site rows. Their shortest validity dates do not
identify the size of each expiring lot. A separate identity check prevented
inspection of the transaction history.

## Options

1. Store a single usable total. This loses the spending restrictions and can
   overlap another program.
2. Store every amount and treat each date as a binding expiry. This repeats
   balances and assigns whole site quantities to a date with no lot size.
3. Keep one Recruit balance and each of the five restricted amounts. Use
   totals as checks. Retain the provider's date with the scope it describes.

## Decision

Choose option 3. The parser accepts one successful current inquiry with two
known summary labels, the overall total, all five site labels and their
exact column headings. The subtotal must equal the site amounts and the
overall total must equal Recruit plus the subtotal. A zero site amount needs
its empty-balance marker and a blank expiry. Missing, unknown or repeated
sites, unrecognized fields, incomplete views and mismatched totals produce
no observations. The Recruit row needs its displayed date even at zero: a
zero without a date was never observed, so it refuses the whole page. A later
campaign or new site needs new evidence.

CORE 0135 registers the source and pins the complete container to
`recruit-point-balances` 1.0.0. Only run-level success qualifies. The six
provider-local references use stable program and site keys. Display order
is evidence of the cell location only. All are non-additive reward stocks,
with no cash valuation, card linkage or inferred ownership across sources.
The authority policy ranks this inquiry as direct.

Each slot becomes a distinct reward holding in `program:recruit-point`.
The [official guide](https://point.recruit.co.jp/sp/doc/info/point_details.html)
distinguishes ordinary common points from time-limited common campaigns.
The displayed Recruit row alone does not identify the terms, so retain its
displayed local date and classify the holding as unclassified. The five
restricted holdings carry site references. Their earliest dates and the
unknown quantities expiring on those dates remain on the balance facts.
No lot expiry, renewal, priority or conversion is computed.

## Consequences

The release adds a source and promotion matches with no previous inputs.
It changes no existing parser, promotion or registration rule for another
source. No producer, access grant or schedule accompanies this migration.
A valid parser result covers only the displayed balance components. History,
scheduled additions, a fresh hosted sign-in and production ingestion remain
open on [issue 461](https://github.com/risu729/kogane/issues/461).
