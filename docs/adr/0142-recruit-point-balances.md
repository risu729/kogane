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
No lot expiry, renewal, priority or conversion is computed. The
[amendment of 2026-12-25](#amendment-2026-12-25-utc--earliest-days-in-the-expiry-list)
shows the earliest dates in the expiry list.

## Consequences

The release adds a source and promotion matches with no previous inputs.
It changes no existing parser, promotion or registration rule for another
source. No producer, access grant or schedule accompanies this migration.
A valid parser result covers only the displayed balance components. History,
scheduled additions, a fresh hosted sign-in and production ingestion remain
open on [issue 461](https://github.com/risu729/kogane/issues/461).

## Amendment 2026-12-24 UTC — one Worker for both Recruit ID pages

- Status: accepted (merged 2026-12-24 in
  [#2210](https://github.com/risu729/kogane/pull/2210))
- Scope: [Recruit Point](https://github.com/risu729/kogane/issues/461) and
  [Ponta](https://github.com/risu729/kogane/issues/501). The owner asked on
  2026-12-24 to move the open issues forward. The design below is an agent's.

The two balance pages share a host, an ID and a
[login form](../sources/recruit-point.md#2026-12-24-utc--the-login-form-and-the-workers-route).
Options:

1. Two Workers. This doubles the Worker, its secrets and its code for one login.
2. One run that signs in once and reads both pages. The two pages start separate
   login requests, so one sign-in is not known to serve both. Both parsers also
   need a run with no failure, so one page's failure would hide the other's
   balance.
3. One Worker with two connections, each with its own job, sign-in, run and
   terminal source.

Choose option 3, with Browser Run and one ordinary submit per run. The price is
a second daily sign-in. CORE 0170 seeds both jobs disabled. The terminal sources
are the CORE ids `recruit-point` and `ponta`, and registration keeps its current
version because no earlier terminal of either exists. The parsers and policies
keep their semantics.

One submit is not one POST: when the page that answers a login POST reloads
itself, Chromium repeats the POST with the password. A synthetic page caused
about 2,000 POSTs before the run gave up. The Worker therefore intercepts
requests, lets one login POST through at the guarded submit and stops any other,
before it or after it.

Since 2026-12-25 the Worker submits no form: it signs in with a passkey
signature
([ADR 0160](0160-collector-logins-from-recludat.md#amendment-2026-12-25-utc--the-field-also-says-what-a-worker-gets)),
and one request with the signature may leave the browser.

The Worker does not hide that its browser is automated. If the provider answers
the sign-in with a check, the run ends and the jobs stay disabled.

A row for an unknown site that holds points, or a third kind of point, fails the
run with `unlisted-balance`. The parser refuses such a page anyway, because the
totals would no longer reconcile with the known cells. An unknown site that
shows an explicit zero is left out, as nothing is held there. The separate code
tells the owner that a new balance is in use, which a changed page would not.

Offline Chromium tests exercise the form guards, the single submit and both page
readers. A synthetic test takes both connections from the terminal to READ. A
production sign-in, the first collection and READ need separate verification.

## Amendment 2026-12-25 UTC — earliest days in the expiry list

- Status: accepted (merged 2026-12-26 in
  [#2372](https://github.com/risu729/kogane/pull/2372))
- Scope: showing the earliest expiry of each site-limited balance. Lot sizes,
  history and scheduled additions stay out.

**Context.** The owner wants to see when points expire. The earliest date of a
site is stored only in the metadata of its balance observation, so the expiry
list shows these balances without a date, also when a part expires within days.

**Options considered.**

- The date as the observed expiry of the whole site balance. The page does not
  say that all of it expires that day.
- A new kind of row for a date without a quantity. This needs a new contract
  through READ, the API and the page.
- A provider display section
  ([ADR 0068](0068-provider-reward-expiry-subsets.md)) for the balance, with the
  date and a missing quantity.

**Decision.** The third option. The section is taken from the stored metadata of
the same observation, so no parser version, migration or new capture is needed.
Its one display has the date and a quantity with the status `missing` and the
reason `expiring_quantity_not_displayed`. A site with zero points gets no
section, because nothing there can expire. A balance above zero without a
readable date gets a section with the coverage `unknown`. The projection release
becomes `reward-projection-v7`, which rebuilds the list from the claims that
already exist. The claims and the promotion release do not change.

**Consequences.** The date is a display and not the deadline of a bucket: the
summary counts it under `providerDisplays` and adds it to no total. The display
may cover the whole balance or a part of it; the page does not tell. The site's
bucket also stays in the list without a date, because it has none for its whole
quantity. The summary prints the three earliest displays of all programmes, so
Recruit days can leave no line for a later J-POINT day; `counts` includes it,
and the full page or a request for one programme shows it. From the deployment
until the first `v7` snapshot is published, and again after a rollback, the
expiry read answers 503 and a cursor of an older snapshot 410, as with every
projection release. The holdings are not affected.

**Verification.** A sealed-run test checks the three dated sites and the two
empty ones of the synthetic page, and another reads them from a published READ
snapshot. A read-model test checks the missing and the
impossible date. A page test checks that the date is shown with the reason in
place of an amount.
