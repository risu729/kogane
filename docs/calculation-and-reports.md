# Prices, calculation policies and fixed report artifacts

Architecture-addendum plan item A12, for findings AR03 (no boundary between a
disposable calculation and a report that must be preserved), AR12 (a policy
version does not fix the input set), AR17 (immutable evidence read as
unconditional permanent storage) and AR18 (protecting the record of truth
treated as forbidding a fast derived read model).

Nothing here concludes anything about tax, and nothing fetches a price from
outside. The verification section records synthetic component tests. The
committed Processor enables `REPORTS_ENABLED`, but that does not establish a
complete portfolio/P&L/tax product or fresh real-data coverage. See
[current status](current-status.md).

## Product implementation boundary

This document specifies calculation and retention components, not a complete
portfolio, cost-basis or tax product. In
[`packages/domain/src/calculation.ts`](../packages/domain/src/calculation.ts),
`costBasis()` returns `needs-policy` on every path, including when a caller
supplies a verified-policy marker. It does not allocate lots or calculate cost.
Likewise, `pnlDecomposition()` does not reconstruct a transaction history or
supply missing acquisition costs. A separate pure lot engine,
`computeLots()` in [`lots.ts`](../packages/domain/src/lots.ts), allocates
disposals to lots for investment analysis over a provisional input contract
([lots](#lots-over-a-provisional-input-contract),
[ADR 0051](adr/0051-provisional-lot-engine.md)). An adapter from the knowledge
selector's adopted revisions exists
([ADR 0059](adr/0059-lot-adapter-from-selected-revisions.md)), but it holds the
recorded securities trades ([ADR 0157](adr/0157-trade-events.md)), whose
instrument class and amount are not recorded, so none of them reaches the
engine. The BTC at SBI VC Trade is the one real input the engine gets, from a
caller of its own ([gains over time](#gains-over-time)). There is no transfer
handling, no persistence, and no realized or unrealized P&L of securities
calculated by Kogane.

As-of valuation and [gains over time](#gains-over-time) are served. Lots and
disposal allocation for securities are not planned, by the owner's decision of
2026-12-26 ([roadmap, Phase 6](roadmap.md#phase-6--lots-cost-basis-and-pl)).

### No tax calculation

The owner decided on 2026-12-25 that Kogane does not calculate tax
([#558](https://github.com/risu729/kogane/issues/558), closed). A tax result
depends on premises that Kogane cannot fix once for every question: where the
owner lives, which cost method was notified, other income, and what is held
elsewhere. An agent works such a result out when it is needed, over MCP, and
states its premises.

Kogane provides what does not depend on them, so that an agent does not have to
work it out each time: what a provider states about a holding, a sale, a
dividend or an execution, and exact sums of those. So:

- no page, route, tool or report gives a taxable amount, a tax due or a
  tax-method comparison, and none is planned;
- the tax a provider states it withheld is shown as that provider's figure;
- the refusals of a `tax` purpose in the components below stay as they are.

### Gains over time

For the stocks at SBI Securities, the page 損益の推移 (`/profit-loss`) draws
three things and never adds them into one number:

- **the gain not yet taken**, week by week, for Japanese stocks, US stocks and
  their sum, with their value and cost, exactly as SBI Securities states them
  ([ADR 0098](adr/0098-sbi-weekly-asset-history.md),
  `GET /api/v2/portfolio-valuations`). A week without a record breaks the line;
- **the gain of each sale**, before tax, as a running total by contract date;
- **the dividends received**, after tax, as a running total by the provider's
  `dispositionDate`, one for each currency.

The last two come from SBI Securities' own history
([ADR 0106, amendment of 2026-12-25](adr/0106-sbi-reported-income-and-gains.md#amendment-2026-12-25-an-http-route-and-an-mcp-read)),
`GET /api/v2/investment-income` and `kogane.investment-income.read`. A running
total is not drawn when one of its rows does not state the amount. Every amount
drawn is also in a table on the page, the running totals too. The page names the
capture the record was read from; any sale other than of Japanese stock, any
payment other than a stock dividend and an unknown account code are refused by
the parser (ADR 0106) and stop newer rows of that list from appearing.

In the stored weeks (checked on 2026-12-25) the stated gain of US stock always
equals value minus cost; for Japanese stock it differs by a small amount in
some weeks. The page shows the three stated amounts and derives none. Funds,
foreign currency and sales of US stock are not included yet.

For each stock held, SBI Securities states the acquisition price, the value and
the gain in every capture. The page lists them for the newest capture and draws
one chosen stock by day (`GET /api/v2/holding-gains`,
`kogane.holding-gains.read`: `view=latest`, or `view=history` with a `code`):

- a day is represented by its last complete capture in Tokyo time, and a day on
  which the stock was not held or not captured is not listed;
- a stock held in two account classes, under two deposit types
  (`sourceAccount`) or on two markets (`market`) is two items and is not added
  up;
- the cost is the value minus the gain. In every stored row (checked on
  2026-12-25) that equals quantity × acquisition price, and for Japanese stocks
  the provider's own purchase amount (`kaitsuke_price`);
- a US stock has the amounts in yen and in dollars as stated;
- its gain in yen is split in two (`gainParts`), the owner's choice of
  2026-12-26. `price` is the stated gain in dollars at the rate of the capture,
  which is the stated yen value over the stated dollar value, rounded to the
  yen; this is `policy-b` of
  [section 3](#3-rounding-and-pl-attribution-are-versioned-inputs), and
  `policy-a` would give other parts. `exchange` is the rest, so the two always
  add up to the stated gain. It is the change of the exchange rate since the
  purchase on the dollars paid, and holds any currency cost that SBI Securities
  put into its yen acquisition price. No other source's rate is used. There is
  no split when one of the four amounts is not stated or one of the two values
  is zero.

For the BTC at SBI VC Trade Kogane computes the gain itself, because the
exchange states none
([ADR 0051, amendment of 2026-12-25](adr/0051-provisional-lot-engine.md#amendment-2026-12-25-the-first-caller-the-btc-at-sbi-vc-trade),
`GET /api/v2/bitcoin-gains` and `kogane.bitcoin-gains.read`): the cost of what
is held under the moving average, the gain of each sale, and for each day the
exchange's own yen amount beside the balance minus that cost. When a balance is
not explained by the trades, no trade and no day has a cost or a gain from the
last explained balance until an explained balance of zero, and each says why.
Another cost method gives other gains.

## 1. A price is an observation with a basis

`price = 8,000` does not say whether it prices one share, one unit, 10,000 fund
units or one contract. `price_observations` therefore stores the amount **and**
the base quantity it is quoted for, plus the claim that asserted it:

| Column                                              | Meaning                                                                    |
| --------------------------------------------------- | -------------------------------------------------------------------------- |
| `base_instrument_ref`                               | What is priced. A price for another instrument is not a rate for this one. |
| `base_quantity_coefficient` / `base_quantity_scale` | 1 share, 1 unit, 10,000 fund units. Must be positive and non-zero.         |
| `quote_unit_ref`, `quote_amount_*`                  | What it is priced in, and how much.                                        |
| `price_kind`                                        | `execution` / `bid` / `ask` / `reference` / `nav` / `provider-value`.      |
| `effective_time`                                    | A serialized `TemporalValue`; a provider date stays a date.                |
| `source_claim_ref`                                  | Which claim said so. Prices are never fetched at read time.                |
| `market_ref`, `adjustment_policy_ref`               | Optional; keep two markets and two adjustment policies apart.              |

The table is append-only: a corrected price is a new row, which is what makes a
price correction produce a new context instead of changing an old answer
(UC36/AT36).

`valueHolding(quantity, price)` in `packages/domain/src/calculation.ts` applies
the basis: 12,500 fund units at 8,000 JPY per 10,000 units is **10,000 JPY**,
never 12,500 × 8,000 (SYN22). Derivative notional, margin requirements and
contract nominals are different metrics; the default instrument policy marks
them `unsupported`, so they show a quantity and whatever the provider reported
rather than an invented value.

### Price sources: provider claims promoted by rule

Nothing fetches a price. Every row in `price_observations` is a provider claim
that the Processor's `price_promotion` lane promoted by one rule of the closed
list in `packages/domain/src/price-sources.ts`
([ADR 0020](adr/0020-price-promotion-by-rule.md)), and
`price_observation_claims` (migration 0053) records which rule read which
observation, of which parse run, at which JSON path:

| Rule                              | Claim                                                                        | Price                                                                                              | Basis check                                                                                                                                                                                                                                                                                                                                                                                                               |
| --------------------------------- | ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fx-sbi-shinsei-board-v1`         | an `sbi-shinsei-exchange-rate` valuation (`bank_mid/buy/sell_rate`)          | base the currency, quote JPY, per 1 unit; mid → `reference`, buy → `bid`, sell → `ask`             | the currency is one of the 13 the provider's public pages quote per 1 unit (`SBI_SHINSEI_FX_PER_UNIT_CURRENCIES`; never CHF or JPY) and the row's `customerCategory` is strictly equal to the one stage category the same collection run's balance summary states ([ADR 0031](adr/0031-sbi-shinsei-stage-category-fx-tier.md)); or the manual table `SBI_SHINSEI_FX_QUOTE_BASIS` admits the currency in that tier (empty) |
| `sbi-domestic-current-price-v1`   | an `sbi-domestic-cash-positions` `current_price` valuation                   | base `instrument:sbi-securities:<market>:<code>`, quote JPY, per 1 share, `reference`              | exactly one position and one `market_value` in the same MTS record (the `POSITION_VALUATIONS_SQL` locator rule), and quantity × price = market value exactly                                                                                                                                                                                                                                                              |
| `sbi-foreign-stock-price-last-v1` | an `sbi-foreign-cash-positions` position, `$.stockPrice.last` in its element | base `instrument:sbi-securities:<market>:<code>`, quote the position's `currencyCode`, per 1 share | quantity × `stockPrice.last` = `evaluationProfitLoss.frnEvaluationAmount` of the same element exactly                                                                                                                                                                                                                                                                                                                     |

The base instrument reference is the report job's
(`instrument:<source>:<market>:<code>`). A claim whose check fails is counted as
`basis_unverified`; a currency a rule does not admit, as `unsupported_currency`;
a board row of a per-1-unit currency of another code than the stage its run
states, as `tier_unmatched`, and one whose run states no stage or more than one,
as `stage_unstated`. None writes anything and none is retried under the same
rules. A board row whose run still has its balance summary to parse (a job of
the deployed stage parser that can still run, and no published parse of that
page) is not judged yet: the tick stops before it, counts the rest of its page
as `stage_pending`, and the cursor waits there until that job publishes, fails
or runs out of attempts; a price is never rescaled, rounded or defaulted.
Execution prices are never valuation prices, so no rule reads one. The effective
time is the provider's own instant when the claim states one (the board's
`transactionTime`, basis `provider`), otherwise the artifact's fetch instant
with basis `collector`. The price id is `price_<sha256(rule, claimRef)>`, where
the claim reference (`source_claim_ref`) is
`<kind>_observations/<id>#<json path>`, so a re-parse, which writes new
observations, yields new price rows, and replaying the lane over the same claims
writes nothing.

Survey (2026-09-26, read-only aggregates over the currently published parses,
no values): of 936 domestic positions, 666 carry a `current_price` and 635 of
those reconcile with their `market_value`; of 290 foreign positions, all carry
`stockPrice.last` and 276 reconcile with `frnEvaluationAmount`. The counts were
taken with floating-point arithmetic in SQL to size the lane; the lane itself
decides each row with exact decimals.

**Selection** (`packages/read-model/src/price-selection.ts`, `selectPrices`):
for each (base, quote, kind) asked for, the latest price whose effective
instant is at or before the cutoff and whose claim's parse run is currently
named by `published_parse_runs`. Instants are compared as instants, not as
text; ties go to the later `recorded_at`, then the higher id. A re-parse moves
selection to its own prices once it is published, and the old rows stay for
the contexts that used them. A price with a date-only effective time is never
selected against an instant cutoff, and an instrument without a selectable
price is absent from the result, never zero. `selectPrices` has no production
caller; its text is frozen by a digest test.

**As-of selection under a policy**
([ADR 0056](adr/0056-as-of-price-fx-selection.md)). `selectMarketData`
(`packages/application/src/query/market-data.ts`) takes a bound, the price and
FX policies and any calendars, with no defaults, and refuses a proposed
policy (`proposal:` id), two policies sharing an id with different content, a
malformed key or more than 500 keys. The bound is `effectiveBefore`, an
exclusive instant that must be exactly the end of the as-of date in the
policies' zone (for a date D in Asia/Tokyo, `(D + 1) 00:00 +09:00`, as the
dated state's capture bound), the as-of date that ages are counted to, and a
knowledge mode: `current` reads the parses `published_parse_runs` names now;
`known-at` K reads prices recorded at or before K, of the parse run the newest
`publication_events` row of the claim's artifact and parser at or before K
adopted, so a later re-parse or a rollback is seen as it stood at K. K may
carry at most three fractional digits, the precision SQLite compares at, and
an offset a zone uses, -12:00 to +14:00, and must not be after
9999-12-31T23:59:59.999Z; any other K is refused as an invalid request
(SQLite's `julianday` reads no offset of 15 hours or more and no later
instant, so a K at `+15:00` would match no row and every key would read
`missing`), and the domain re-checks each price's `recorded_at` against K
exactly. One read
(`selectPriceCandidates`, two SQL texts `PRICE_CANDIDATES_SQL` and
`PRICE_CANDIDATES_KNOWN_AT_SQL`) returns per key every row in a coarse window
around the freshness span, the rows of the newest instant before it and every
row SQL cannot place, and refuses more than 500 keys or 2,000 rows rather than
cutting. A key may be narrowed to one parse run (`same-snapshot`). The
domain's `selectPrice` (`packages/domain/src/market-data.ts`) then filters,
counting each removed row by a closed code (`recorded_after_known_at`,
`rule_not_admitted`, `kind_not_admitted`, `price_not_positive`,
`invalid_effective_time`, `basis_not_admitted`, `date_only_excluded`,
`effective_at_or_after_bound`, `outside_capture_window` when the policy names
the hours a rule's captures count in), and selects one price or refuses with
`missing`, `sources_overlap` (two admitted rules with prices that could still
be fresh), `time_incomparable`, `calendar_missing`, `stale` (ids and age
reported, the price never used) or `disagree` (two prices at the top instant
that differ per unit of base). Agreeing prices at one instant corroborate the
later recorded one. A currency the FX policy cannot quote is
`unsupported_pair` without a read. The result carries a manifest (policies and
calendars by digest, the bound, the knowledge mode, the newest `recorded_at`
used, the selected ids and each refusal) whose digest is the context id; it
identifies the outcome, not the request.

**What the report job reads.** The report job (§4) values a holding only with
a price claimed from the holding's own snapshot: a price whose claim names an
observation of the same parse run as the position, under a rule of the closed
list, whose parse run is currently published, quoted in the report's base unit
and effective and recorded at or before the knowledge cutoff
(`SNAPSHOT_PRICE_SQL` in `services/processor/src/report-job.ts`). A holding
whose own row was refused by the basis check (the survey counted 31 domestic and
14 foreign such rows) is therefore `missing-price`; it is never
valued at an approximate price or at the price of an older snapshot, and a
price row with no claim values nothing. Foreign holdings are quoted in their
own currency, so a JPY report still leaves them `missing-price`: nothing is
converted 1:1.

**Limits.** No selection policy is adopted: the freshness windows, accepted
bases, overlap rule and FX pivot in `PROPOSED_*` constants are recommendations,
and ADR 0056 lists the fourteen questions the owner has not decided. Nothing in
a service calls `selectMarketData` or the valuation on a date built on it (§2),
so no valuation cell, route or page uses them yet. No market calendar is
shipped, so a business-day rule refuses with `calendar_missing`. A price is
keyed by the provider-scoped base reference, so another source's price for the
same instrument is never used. Exclusion counts cover only the rows the read
returns. Before the window the read returns only the rows of the newest instant
(`before-window`), whatever their rule, kind, amount, basis or effective-time
shape (a date-only row, or one the domain cannot read). When every one of them
is excluded (by the policy, a non-positive amount, an unreadable effective time
or, in `known-at` mode, a `recorded_at` after K) and no other row read is
eligible, no older row is read, so a key whose older price would have been
usable reads `missing` rather than `stale`, and the age of that price is not
reported; no amount is taken as zero. In `known-at` mode a row whose
`recorded_at` SQLite cannot read as a time is not read. Nothing fetches a price
or rate from an external source. The candidate read reaches each key by index
but reads that key's whole history (the window bounds what it returns, not what
it reads): 13 currencies four times a day took about 90 ms over 1,000 boards and
360–500 ms over 4,380 boards (three years), against 70–300 ms for `selectPrices`
(ADR 0056; `price-candidates-scale.test.ts`). SBI Shinsei's board is a customer
rate tiered by `customerCategory` (5 tiers for most currencies on the stored
boards, [ADR 0028](adr/0028-sbi-shinsei-observed-capture-shapes.md)), not a
market reference. The rule reads the tier the same run's balance summary names
as the owner's stage (ADR 0031); the two were observed on 2026-09-27 to use one
scheme, and the matching row is the one the logged-in FX page shows.
`price_observations` and `price_observation_claims` are outside the
source-revision ledger: valuation reads CORE per request, and a READ projection
over prices would need bump triggers first.

## 2. The valuation order and typed unvalued reasons

Addendum 09 section 3 fixes the order, and the order matters: a scope overlap
is decided before a price is looked for, so an overlapping holding is reported
as an overlap, not as "unpriced".

```text
permitted perimeter
  -> claim adoption
  -> identity / ownership / scope
  -> quantity by unit
  -> instrument valuation method
  -> FX conversion into the base unit
  -> rounding and aggregation
  -> coverage, uncertainty and explanation
```

A cell is either exact or explicitly unvalued with one of
`missing-quantity`, `unresolved-identity`, `overlap`, `stale-price`,
`missing-price`, `unsupported-instrument`, `incomplete-liabilities`. There is no
third shape: `calculation_results` has a CHECK that an `exact` row has a
coefficient and no reason, and an `unvalued` row has a reason and no
coefficient. A missing FX price never becomes a 1:1 conversion and never
becomes zero (AT24, INV05).

**FX path** (`fxPath`, `convertToBase`, `valueInBase` in
`packages/domain/src/market-data.ts`). Every rate is selected against one
pivot, the quote of the FX rule (JPY). The same unit needs no rate. A currency
into the pivot is one exact hop through `valueAtPrice`, so 12 shares at
130.70 USD at a 146.25 mid is exactly 229,378.5 JPY, both legs reported with
price ids, effective times and ages. Out of the pivot, or between two other
currencies, is one exact ratio rounded once under the conversion policy's
inverse rounding at the target unit's scale, with the operands and the exact
value kept as `RoundingInputs`; a policy without one refuses with
`rounding_policy_missing`, before any rate is read. A pair outside the
policy's currencies (CHF, an instrument code) is `unsupported_pair`, and a
missing, stale or disagreeing rate is that refusal for the FX leg. A holding
of another instrument than the price's is `instrument_mismatch`, a quantity
that is not exact is `quantity_not_exact`, and a selection holding a zero or
negative price (the table's CHECK allows one; selection never picks it)
converts nothing (`price_not_positive`). An FX selection of another key, or
made under another selection policy than the conversion policy's, throws
(`fx_selection_policy_mismatch`).

**Refusal mapping.** ADR 0056 maps these codes onto the seven reasons above
for the change that writes valuation cells: `stale` → `stale-price`,
`instrument_mismatch` → `unresolved-identity`, `quantity_not_exact` →
`missing-quantity`, every other selection or conversion refusal →
`missing-price` with the closed code beside it. No code writes that mapping
yet, and the `calculation_results` CHECK is not widened.

Results are partitioned into `complete`, `partial-verified-scope` and
`not-computable`. A partial result is never labelled as a whole-portfolio
total, and it is not a lower bound either. `netWorth` returns a net worth only
when liability coverage is `complete`; otherwise it returns a
`known-assets-subtotal` with the reason `incomplete-liabilities`.

### Valuation on a date

`queryValuationOnDate` (`packages/application/src/query/valuation-on-date.ts`)
values the positions the [reported state](reported-state.md) lists on a date D,
in a base unit, at prices and rates selected for the end of D under the caller's
policies
([ADR 0056, amendment of 2026-10-09](adr/0056-as-of-price-fx-selection.md#amendment-2026-10-09-valuation-on-a-date-as-implemented)).
Only the asset value below calls it. It has no default policy and no clock:
the caller states today's date, and D after it is `date_in_future`.

What is computed, per holding (`valueHoldingsOnDate` in
`packages/domain/src/valuation-on-date.ts`): the decimal-v1 quantity × the
selected price, exactly, in the price's unit; that amount in the base unit
through the FX path above; and every leg's price id, effective time, age and
policy. The price key is the provider-scoped instrument reference, the
position's currency and the policy's one price kind, narrowed to the
position's own parse run under `same-snapshot`. With the synthetic store of
the tests, 100 shares at 1,500 JPY and 12 shares at 130.70 USD at a 146.25
mid are 150,000 and 229,378.5 JPY, total 379,378.5 JPY.

What is absent, and why: each holding that is not valued names one closed
outcome in the valuation order, never a zero. The order's first step, claim
adoption, is not applied (see below):

| Outcome                 | When                                                                                                                                                              |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `instrument_unresolved` | no current instrument mapping with status `identified` or `provider-local` (the status is kept)                                                                   |
| `snapshot_stale`        | the reported state classifies its snapshot `stale` (`dated-state-freshness-v1`, more than 3 days before D): its quantity on D is not known; ref and age are kept  |
| `quantity_unknown`      | the decimal-v1 quantity is not exact (its status and reason are kept)                                                                                             |
| `policy_mismatch`       | a selection handed in under another policy, from another snapshot or of another key                                                                               |
| `unpriced`              | the price selection's refusal (`missing`, `stale` with ids and age, `disagree`, …), `unsupported_pair` without a currency, `price_not_positive`, an inexact basis |
| `unconverted`           | the FX leg's refusal (`missing`, `stale`, `unsupported_pair`, `rounding_policy_missing`, …); the value in the price's unit is kept                                |

The total is stated only when every holding is valued and all come from one
source; otherwise it is absent with `holding_not_valued`,
`adoption_not_applied` or `no_holdings`, beside the counts per outcome. When
every listed holding is valued but a container that holds positions
(`DATED_POSITION_CONTAINER_PARSERS`) has no snapshot on D, the total is
`partial-verified-scope` with the number of such containers, never `exact`:
as above, a partial result is never a whole total and not a lower bound. A
position container whose snapshot the reported state lists as `stale` and
that listed no holding makes the total `partial-verified-scope` too, counted
as `stalePositionContainersWithoutHoldings`: what it holds on D is unknown.
There is no subtotal over some valued holdings, no gain, cost basis or tax,
and a provider's own valuation is never the value.

Claim adoption is not applied: no relation claims exist for positions and
the adoption rule is the owner's to decide (ADR 0056 amendment, open items).
A holding two sources report is therefore valued once per listing, and only
the total is withheld (`adoption_not_applied`) whenever the holdings come
from more than one source. Today only SBI Securities and SBI VC Trade report
positions, which cannot list one holding, but without a source filter the
total is withheld whenever both report positions. A null policy is refused
`policy_missing` before anything is read (the domain function answers
`needs-policy`, as `costBasis()` does), a proposal or a policy with two price
kinds `invalid_policy`, a source or an account that does not exist
`unknown_source` or `unknown_account`, and
more than 500 holdings or 500 price keys and currencies is refused, never cut.
The manifest (engine, as-of, base unit, policies by digest, the reported
state's date, cutoff, filters, quantity policy, context id (of the dated read
without the count of statements before the payable window, so not the `/state`
answer's; [reported state](reported-state.md#the-answer)) and position
containers without a snapshot, snapshots and holdings by id with outcomes,
and the selection manifest) holds no amount; its digest is the context id, so
a corrected price, or a different reported-state answer on D (other than in
its count of statements before the window), gives a new
context.

This is not the report job: the report job values only at a price claimed
from the holding's own snapshot, without FX, and writes fixed reports; this
query values at a policy-selected as-of price and says so in its manifest.
Neither replaces the other today. Limits: the knowledge mode bounds prices and
rates, not the positions and identities, which are read as they are now; the
total covers the listed holdings and values no cash balance; a holding of a
`recent` snapshot (1–3 days old) is valued at prices for D; values rounded
out of the pivot are rounded per holding before they are added; the whole
query is not measured at scale.

### Asset value on a date

`queryPortfolioValue` (`packages/application/src/query/portfolio-value.ts`)
answers what the direct sources listed on a date D is worth in yen, under the
policies the owner approved
([ADR 0056, amendment of 2026-12-24](adr/0056-as-of-price-fx-selection.md#amendment-2026-12-24-asset-value-on-a-date),
which has the table of prices and periods). It takes a date and nothing else.

Items are securities (valued by `valueHoldingsOnDate` above) and balances
(`BALANCE_VALUE_RULES` in `packages/domain/src/portfolio-value.ts`). A deposit
or cash is worth its stated balance, converted at SBI Shinsei's mid rate when
it is not in yen; BTC is worth the yen amount SBI VC Trade states beside it. A
valued item lists each price and rate with its amount, capture time and age. A
balance of exactly zero is counted in `zeroBalances` and not listed.

| Reason of an unvalued item | When                                                                                  |
| -------------------------- | ------------------------------------------------------------------------------------- |
| `snapshot_stale`           | its capture is more than 3 days before D                                              |
| `quantity_unknown`         | the stored amount is not exact                                                        |
| `instrument_unresolved`    | the security has no current instrument mapping                                        |
| `price_unavailable`        | no price to use; `detail` is the selection's code (`missing`, `stale`, `disagree`, …) |
| `rate_unavailable`         | no rate to use; `detail` is the code (`missing`, `stale`, `unsupported_pair`, …)      |
| `provider_value_missing`   | the exchange stated no yen amount above zero beside the balance                       |
| `unit_not_supported`       | a coin other than BTC                                                                 |
| `balance_negative`         | a balance below zero is a debt, and debts are not part of this answer                 |
| `balance_repeated`         | one account states the same metric and unit twice                                     |
| `policy_mismatch`          | a selection of another policy was handed in; never expected                           |

`total` adds the valued items of all sources and its status is always
`partial`; it is null, not zero, when nothing is valued. `coverage` names what
is never in it (`excluded`), the containers without a capture on D, the captures
too old to use that listed nothing, the balances a usable capture did not state,
and the balances no rule reads. Between a trade and its settlement a purchase is
in the total as shares and as cash, and a sale as neither (the ADR has the
reason). More than
500 items is refused, never cut.

It is served by `GET /api/v2/asset-value?date=YYYY-MM-DD[&detail=summary|full]`
(`services/app/src/asset-value-api.ts`), the agent read
`kogane.asset-value.read` ([agent API](agent-api.md#ui-read-pages)) and the page
資産評価額 at `/asset-value`, each where `reportedStateOnDate` is. `summary`,
the default, is `summarizeAssetValue`; the page asks for `full`. Both shapes
have a strict contract
(`packages/observation-shared/src/asset-value-contract.ts`) that refuses a total
not called partial, a value on an item without one and any figure it does not
name.

## 3. Rounding and P&L attribution are versioned inputs

`calculation_policies` stores `rounding`, `pnl-decomposition`, `cost-basis` and
`fx` policies with a version, a definition, a `verified` / `unverified` flag and
evidence references. It is append-only: a revision is a new policy id.

A rounding policy names **where** it rounds (`leg` / `execution` / `statement` /
`aggregate`), the mode, the precision and what happens to the residual
(`carry` / `largest-remainder` / `leave` / `refuse`). Three amounts of 0.5
rounded half-even per leg total 0; rounded once at the aggregate they total 2.
Both are legitimate; which one you get is the policy, so the pre-rounding
operands and the policy are kept in `calculation_results.rounding_inputs_json`
and another policy can recompute from them.

P&L decomposition is not an observation. With `ΔV = q(P₁R₁ − P₀R₀)`:

| Policy   | market       | fx           | q=10, P 100→110, R 100→105 |
| -------- | ------------ | ------------ | -------------------------- |
| policy-a | `q(P₁−P₀)R₀` | `qP₁(R₁−R₀)` | market 10,000 / fx 5,500   |
| policy-b | `q(P₁−P₀)R₁` | `qP₀(R₁−R₀)` | market 10,500 / fx 5,000   |

Both total 15,500 (SYN23). `pnlDecomposition` returns `factual: false` on every
result: only the total is derived from observations; the split of the cross term
is a choice.

`costBasis()` is a contract and a gate, not a calculation. This repository holds
no verified JP or AU rule package, so every request returns `needs-policy` with
`taxConclusion: null` and the list of inputs it does not have (AT59). The
provider's reported cost is stored beside our own numbers as
`provider.<metric>` rows and is never promoted to the single truth (UC30/AT30).
The report job writes one such row per `calculation_results` key (subject,
scope, metric): an instrument held in two scopes (one security in two source
accounts, such as a taxable and a tax-exempt account) keeps each scope's row,
and only a second valuation of the same metric for the same holding is
skipped. An earlier build kept only the first scope's row of an instrument;
the runs it wrote are not rewritten. The report body holds no provider row,
so report ids and bodies do not change with this (`REPORT_BUILD_RELEASE`
names what can change a body), and nothing reads `calculation_results` today.
Limit: the result insert skips any key conflict (`ON CONFLICT DO NOTHING`, so
a retried run adds nothing), so two positions of one instrument in one scope
in one report would share a key and the second holding's rows would be
skipped without an error, while the body still lists both.

### Lots over a provisional input contract

`computeLots(inputs, policy)` in
[`packages/domain/src/lots.ts`](../packages/domain/src/lots.ts) is a pure,
synchronous allocation engine ([ADR 0051](adr/0051-provisional-lot-engine.md)).
What it does today:

- Inputs carry `contract: "provisional-lot-input-v0"` and a pinned ref
  (`event:<id>@<revision>`, `<factKind>:<observation id>@parse_run:<n>`). Kinds
  are `acquisition`, `disposal`, `split`, `snapshot` and `transfer`; a book is
  holder × instrument × a caller-supplied, opaque wrapper key.
- The policy pins the method (FIFO, moving average, specific
  identification), the time basis (trade or settlement date), the only
  ordering rule (`temporal-then-indeterminate`), fee treatment on acquisition
  (`capitalize | exclude`) and disposal (`reduce-proceeds | separate`), FX
  (`lot-currency`, or `convert-at-input-rate` into `costUnitRef` with the
  input's own rate and its ref) with an FX policy ref, and rounding. None of
  them has a default; no policy is `policy_missing`, a rounding policy other
  than `leg` with `carry` is `policy_unsupported` (checked before the tax
  gate), and a `tax` purpose is refused `tax_rules_unverified` through
  `costBasis()`.
- Partial allocation takes `cost × q / Q` exactly; without rounding an
  inexact share is `inexact_allocation`, with a `leg`/`carry` rounding policy
  each share keeps its rounding inputs and the last consumption takes the
  exact remainder; a rounded share that would exceed what is left is
  `inexact_allocation`. Moving average keeps exact totals, never a unit
  price.
- Inputs the economic time does not order are `order_tie` (same-time
  acquisitions, and same-time unrounded disposals, commute under moving
  average); an unknown time is `unknown_time`. Ids and recorded-at times
  never order anything. Beside dates, an instant is placed by its own
  calendar day, as `compareTemporal` places it against a date.
- A snapshot with no history seeds a lot of unknown cost (`snapshot_only`);
  a later snapshot is a check (`snapshot_mismatch`). A provider-stated
  acquisition cost never becomes a lot cost. A disposal beyond the holding is
  `negative_holding`, never a short; a stale specific-identification
  selection is `lot_selection_mismatch`, never reassigned.
- Transfers refuse their book (`transfer_contract_pending`); classes other
  than listed equity, fund units and crypto assets refuse theirs
  (`unsupported_instrument`).
- Results carry allocations, allocated cost, proceeds and disposal fees side
  by side with closed reason codes, moving-average pools listed once, remaining
  lots with a reserved `lineage`, and a manifest holding the policy and the
  validated inputs, which the caller digests with `canonicalDigest`. A
  `limited` disposal's reasons are only `unknown_cost`,
  `unknown_acquisition_fee`, `unknown_proceeds`, `unknown_disposal_fee`,
  `fx_rate_missing` and `unit_mismatch`. The manifest holds amounts, so a
  future writer stores it only as a report body, never in a log or tick
  record. `LOT_ENGINE_VERSION` is bumped on every allocation-rule change.
  There is no gain and no tax conclusion.

The C adapter (`packages/domain/src/lot-adapter.ts`,
[ADR 0059](adr/0059-lot-adapter-from-selected-revisions.md)) maps the
knowledge selector's selected revisions to these inputs: a `trade` (a
reserved kind no migration admits yet) whose one security movement is the
acquisition or disposal, its cash movement's fee breakdowns as fees (101 out
= 100 + 1 fee; 100 in = 101 gross − 1 fee), trade and settlement times from
their own role rows with no fallback, the book from the resolved account, a
caller-supplied wrapper key and the caller's instrument mapping pinned by the
seal. A book any held revision touches (a selector disposition, a shape it
cannot place, an unresolved or aggregate instrument, a transfer, a corporate
action) is not fed. `lotsOnSelection` runs the engine under the caller's
policy and pins an outer manifest (cut and its standing, set version,
identity pins, alias rules, coverage producer, policy, FX policy, engine
manifest digest); a provisional cut is never `complete`.
`queryLotsOnSelection` answers one holder at one cut without a route, over
every identifier currently mapped to the asked instruments, so a book is its
instrument's whole history. A recorded trade is held (`instrument_unresolved`,
since no instrument class is recorded) and the answer is `needs_review`; without
one it is `limited` (`no_trade_recorded`). The manifest is produced in both.

Limits: the recorded trades state no amount and no class, so the engine computes
real lots nowhere; no FX rate, corporate-action or transfer evidence reaches it;
the wrapper key's source is not decided; a security instrument's class is not
recorded; the input contract is provisional; own-account transfers, other
corporate actions and short or margin positions are not handled; a re-parse that
pins the same row under a different JSON path is not detected as a duplicate;
results are not stored (`calculation_results` cannot hold the lot reason codes);
calculated P&L is absent.

## 4. Reports are not projections

| Kind                   | May be discarded and rebuilt?     | Where it lives                                |
| ---------------------- | --------------------------------- | --------------------------------------------- |
| Rebuildable projection | Yes                               | Read models, caches (retention class `cache`) |
| Calculation run        | Re-runnable if the inputs survive | `calculation_runs`, `calculation_results`     |
| Report artifact        | **No**                            | `report_artifacts` + R2 body (class `report`) |

`report_artifacts` is append-only and its `storage_ref` is
`reports/<content_digest>`: the stored bytes are the canonical form the digest
was taken over, so a reader can verify `sha256(bytes) == content_digest` without
re-serializing. Generated, confirmed, shared, submitted, corrected and
superseded are separate rows in `report_events`; a correction names the report
it corrects. A later rule, price or classification change produces a new report,
never an edit of an old one (AT60).

Three operations are deliberately distinct:

| Operation                       | What it does                        | Where                                         |
| ------------------------------- | ----------------------------------- | --------------------------------------------- |
| `re-display`                    | Return this exact stored body       | `GET /api/v2/reports/{id}` (this change)      |
| `recompute-under-current-rules` | New run, new context, new report    | Authenticated command (A09); not a route here |
| `share-corrected-version`       | New report plus a `corrected` event | Authenticated command (A09); not a route here |

An agent therefore cannot rewrite a submission through one ambiguous
"regenerate".

The report job writes in this order: the `building` run, its results in one
batch, the body and explanation node in R2, then one batch that marks the run
`complete` and inserts the `report_artifacts` row and its `generated` event.
A run is therefore never marked `complete` by this job before its artifact
exists: a failure at any earlier step (an R2 write, a refused batch, an
interrupted invocation) leaves the run `building` with no artifact, and the
next sweep over the same inputs, whose run id is the same manifest digest,
offers the same results again (`ON CONFLICT DO NOTHING`), rewrites the same
content-addressed bytes and finishes it. If the inputs change first, that run
stays `building` with its results and no artifact; no report names it, and
nothing removes it. Before this order, the run was marked
`complete` ahead of the R2 writes, so a failure between the two left a
complete run no report named, and every later sweep over that manifest was
refused by `calculation_results_run_building`, which fires before the conflict
clause is considered. A run in that state is finished too: the job reads the
run's status first and, when it is already `complete`, offers no results (the
run already holds them, since they were written before it was marked) and
writes only the artifact and its event; the run's status, `completed_at` and
results are left as they are. The `generated` event is inserted only when
the report has none, so two jobs that both found the same run unfinished
write one artifact and one event. The Processor's tick is dispatched by the
single `processor-tick` alarm, so two report jobs do not normally overlap;
the status read and the results batch are separate statements, and a job
whose results batch meets a run another job has just finished fails that
tick and reuses the report on the next.

### Listing and the 評価レポート pages

[ADR 0072](adr/0072-report-artifact-pages.md) adds the catalogue and the
operator's pages.

| Layer      | Where                                                                                                                               |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| HTTP       | `GET /api/v2/reports?offset=N` (`REPORT_LIST_SQL` in `packages/application/src/query/report-artifacts.ts`), beside the routes above |
| Capability | `reportArtifacts` on `/api/meta`, true where the store has `report_artifacts`                                                       |
| Contract   | `validReportResponse` in `packages/observation-shared/src/report-artifact-contract.ts` (list, detail and explanation)               |
| Pages      | 評価レポート at `/reports` and `/reports/{id}` (`apps/web/src/pages/Reports.tsx`)                                                   |

The list returns catalogue columns only (id, context, purpose, schema,
digest, creator, creation time), newest first by `created_at` then id, 50 per
page with `nextCursor` and no total. It reads no body and derives no
replayability; those come from re-displaying one report. Only one `offset`
is accepted. Where `report_artifacts` is absent, every report path (the list,
a report, its explanation and its export) answers 404 before it reads a
parameter, as `reportArtifacts` on `/api/meta` is then false; it never queries
the missing table (`readReportRoute` in `services/app/src/reports-api.ts`).

The report job stores a report whose positions it cut at `maxRows` (500 by
default; `coverage.truncated`) as `partial-verified-scope` even when every
row it kept is valued: the positions past the bound are not in its subtotal
([ADR 0072, amendment of 2026-11-18](adr/0072-report-artifact-pages.md#amendment-a-report-cut-at-its-row-bound-is-not-complete-2026-11-18)).
The detail answer (`GET /api/v2/reports/{id}`, `/export` and
`kogane.reports.read`) carries `partition` beside the stored `body`: the
same rule (`reportPartition`) over that body, so a body stored `complete`
with `truncated: true` before that amendment is answered
`partial-verified-scope` while `body` stays as stored.

The detail page shows the stored body as fixed: the stated figure (a
`complete` report's total, or a partial report's subtotal of the valued
holdings, named as neither a whole total nor a lower bound), the counts of
valued and unvalued rows, each row with its exact amount or its unvalued
reason (never zero), the truncation notice, the run, the `report_events` and
the replayability. The page states the answer's `partition`, not the
body's, so a body stored `complete` with `truncated: true`, as the job
wrote one before that amendment, is shown as a partial subtotal, as the
MCP read states it. The explanation (perimeter, effective knowledge boundary,
policies, the position and valuation observations it read linked to their
observation pages, and each price with its source claim) is requested only
when the report says it may be explained; a restricted or unavailable report
says why it is not, and a missing cached node is shown as missing. A body
whose digest no longer matches, or that is gone, is never shown as the
report. The reader refuses a stored body it cannot serve with a closed
`503`: `report_digest_mismatch`, `report_body_invalid` (not JSON, or not a
report body) or `report_body_too_large`. It refuses a cached explanation
node that is not JSON with `503 report_explanation_invalid`; the node is
served as cached otherwise, without a shape check of its own (the web
client's contract checks it), and one over the size bound is refused with
`report_body_too_large`. No stored text reaches the answer or the log
([ADR 0072, amendment of 2026-11-21](adr/0072-report-artifact-pages.md#amendment-a-cached-explanation-that-is-not-json-is-refused-as-such-2026-11-21)).
The page has no recompute or share control. Amounts are formatted by the shared
exact formatter; a decimal with more places than its unit's minor unit, or in a
unit with no known minor unit, is shown with every place through `formatDecimal`
(integer digits grouped in threes), never rounded. While the report's
`capabilities.export` is true the page links to `/api/v2/reports/{id}/export`
(the id encoded as one path segment) as a download; a restricted or unavailable
report, which the reader would refuse, gets no link and a sentence saying why
([ADR 0072, amendment](adr/0072-report-artifact-pages.md#amendment-the-export-link-and-no-agent-report-read-yet-2026-11-06)).

Limits: the list has no index on `created_at` and sorts the table per page;
paging is by offset, so a report stored between two page loads shifts the
older rows by one and the next page can repeat a row (rows are never
updated or deleted, so none is skipped); activity and obligations have no
page. `kogane.reports.read` lists reports and reads one report's body or
explanation for an agent, refusing a restricted or unavailable report on every
view and never offering `/export`
([ADR 0072, amendment of 2026-11-07](adr/0072-report-artifact-pages.md#amendment-the-agent-report-read-2026-11-07),
[agent API](agent-api.md#ui-read-pages)).

## 5. The context is the input set, not a timestamp

`services/processor/src/report-job.ts` builds a
`ReportInputManifest` — the perimeter, the base unit, the effective knowledge
boundary, the decimal and instrument-valuation policy ids, the release of the
code that turns those inputs into the body, whether positions past the row
bound were left out (`truncated`), and the sorted ids of every position
observation, valuation observation and price observation it used.
The releases (`report-inputs-v2`,
[ADR 0072, amendment of 2026-11-19](adr/0072-report-artifact-pages.md#amendment-a-report-id-names-the-code-that-computed-its-body-2026-11-19))
are `priceSelectionRelease` (`SNAPSHOT_PRICE_RELEASE`, the snapshot price
query), `priceRuleIds` (ADR 0020's closed rule list the query admits, sorted),
`valuationRelease` (`HOLDING_VALUATION_RELEASE`: `valueHolding` and
`summarizeValuation`) and `reportBuildRelease` (`REPORT_BUILD_RELEASE`: the
job's rows, `reportPartition` and the body schema). They are kept by hand;
only the query text is pinned to its release by a frozen digest. The context
id is the digest of that manifest, so:

- a skip gate (`report_job_gates`, migration 0107,
  [ADR 0129](adr/0129-d1-rows-read-latest-state.md)) answers an unchanged
  store without reading it: per set of options and releases it keeps the
  report last stored and the input key read before that build (the CORE
  revision row and the newest `price_observation_claims` rowid, since prices
  sit outside the revision ledger). While the key is the same and the cutoff
  is at or after the stored build's and before `valid_until_ms`, when the
  earliest price claimed for a held position becomes admissible by the clock
  alone, the job returns that report (`reused: 1`, `gated: true`) after one
  read of a few rows. A report cut at `maxRows`, or one whose cutoff dropped a
  position recorded later, is never gated;
- re-running with unchanged inputs reuses the stored report, including at a
  later clock: the manifest records the newest moment any _included_ evidence
  was recorded, not the instant the sweep asked for, so a five-minute cron does
  not mint a new context every time the clock moves;
- one corrected price changes the manifest, so the run gets a new context id and
  a new report, and the old one is untouched;
- evidence recorded after the requested knowledge cutoff is excluded, decided by
  `recorded_at_ms` (when Kogane learned it) rather than `fetched_at_ms`, so a
  late import of an old file is not back-dated into an old context (UC63/AT63).
  Excluding a row changes the id set, so it changes the context too;
- a bumped release changes the manifest, so the next sweep writes one new
  report for the inputs it sees, even when no evidence changed, and never
  serves a body the earlier code computed (INV09). Reports already stored keep
  their ids and bodies; nothing is recomputed. A manifest stored before the
  releases were recorded stays `report-inputs-v1`, and the report contract
  reads both versions;
- a report cut at `maxRows` and one that read every position over the same
  kept positions differ in `truncated`, so they are two reports: a body
  stored `complete` is never reused once the scope has grown past the bound
  (this closes the limit the
  [amendment of 2026-11-18](adr/0072-report-artifact-pages.md#amendment-a-report-cut-at-its-row-bound-is-not-complete-2026-11-18)
  recorded).
- the positions come from one cut of the current positions. The job reads
  them in reader pages of 500, and a re-parse or a newer capture published
  between two page reads brings holdings back under new ids, so one holding
  could be read twice (INV06) or one skipped. After the last page,
  `POSITION_CUT_SQL` checks that every id read is still current and that the
  ids read are exactly the current rows up to the last one (and all of them
  when the pages reached the end); when they are not, the job reads every
  page again, and when the second read moved too it stores nothing and
  returns `skipped: "snapshot_changed"`
  ([ADR 0072, amendment of 2026-11-21](adr/0072-report-artifact-pages.md#amendment-the-report-job-reads-its-positions-from-one-cut-2026-11-21)).
  A passing read is sorted back into the page order before `maxRows` applies,
  so a truncated report keeps the cut's first rows even when a row arrived on
  a later page than rows that sort behind it.
  A read that was one cut names the same ids as before, so no release
  changes. Decimals, prices and the knowledge boundary are read after the
  check, as before.

## 6. Replayability and evidence-use restrictions

`replayabilityFor` derives, it does not assert:

| State                | Meaning                                                             |
| -------------------- | ------------------------------------------------------------------- |
| `replayable`         | Inputs, implementation and rules are present; it can be recomputed. |
| `artifact-preserved` | The body survives; a full re-run from the inputs does not.          |
| `restricted`         | Evidence use or authorization forbids re-running or explaining.     |
| `unavailable`        | Required inputs are gone.                                           |

A restriction always wins. `evidence_use_restrictions` records `no-reuse`,
`deleted` and `key-destroyed` with the manifests they affect, the actor and the
reason, append-only. When one names a report's context:

- the reader refuses `/explanation` and `/export` with `evidence_restricted`,
  while `re-display` still returns the preserved body and reports
  `replayability: "restricted"`;
- `purgeRestrictedExplanations()` in the pipeline deletes the cached explanation
  node (retention class `cache`) and downgrades the calculation run's
  replayability. The report body itself is never deleted here: a fixed
  deliverable stays fixed, and deleting stored bytes is a privileged operation
  outside this job (UC66/AT66).

Holding a digest of deleted bytes is not reproducibility, and current
authorization outranks a past context: returning a stored report already
requires the Access gate the Worker applies before any of this runs.

## 7. Deploy order and rollback

The migration/first-activation sequence below is historical. Current releases
follow [rollout controls](rollout.md#4-deployment-order), and rollback targets
must satisfy its current schema/resource/alarm floor. An old component-level
compatibility test does not authorize a pre-alarm production rollback.

1. Apply migration `0034_reports.sql` (additive; no existing table, view,
   trigger or row is touched).
2. Deploy `services/processor` with `REPORTS_ENABLED` unset or
   `"false"`. The scheduled handler then behaves exactly as before: the report
   stage is not even added to the stage list, so no extra log line and no write.
3. Deploy `services/app`. `/api/v2/reports/{id}` returns 404 until
   a report exists (the list is empty); every other route is unchanged.
4. Turn the flag on (`REPORTS_ENABLED="true"`) when the report job should start
   writing.

Rollback: set `REPORTS_ENABLED` back to `"false"` (or redeploy the previous
Worker). The tables stay; they are additive and a Worker that predates them
never touches them. Do not restore the whole database to roll this back — that
would discard later collection and later decisions (docs/operations.md).

## 8. Verified locally

- `packages/domain/test/calculation.test.ts` — price basis (SYN22), each
  unvalued reason and their order, unsupported instruments, result partitions,
  net worth versus known-assets subtotal, rounding points and residual rules,
  both P&L policies (SYN23), the cost-basis gate (AT59), SYN11-SYN15.
- `packages/domain/test/lots.test.ts` — the lot engine on synthetic inputs:
  each method with exact conservation, inexact allocation refused or
  carried, fee and FX modes, splits, snapshots, ordering ties, the gates and
  determinism under input permutation.
- `packages/domain/test/lot-adapter.test.ts` — the C adapter on hand-built
  selections and on today's selector: typed effects (101 = 100 + 1), no
  time-role fallback, B7–B11, the C side of B3, B12 and B13, every adapter
  code and dispositions holding only the touched book;
  `packages/application/test/lots-on-selection-query.test.ts` — the query on a
  migrated CORE store, answering `unsupported`.
- `packages/domain/test/market-data.test.ts` — each exclusion code, the six
  checks in order, date-only and zone rules, freshness at and past the limit,
  business days over a synthetic calendar (a century counted exactly, with
  closed-date reads counted and bounded linearly in the calendar size),
  disagreement and corroboration, overlap among possibly fresh candidates and
  priority, FX paths, exact two-hop values, inverse rounding once with its
  inputs, policy mismatches, non-positive prices, validators, digests, the
  manifest, and a guard that no production source, script or task names a
  proposal; `civil-date.test.ts` — `civilDateOfInstant`, `canonicalZone`.
- `packages/read-model/test/price-candidates.test.ts` — both candidate texts
  on migrated CORE: re-parse and rollback in current and known-at modes, ties
  and sub-millisecond times at the knowledge instant, same-snapshot scope,
  overlap independent of the read margin, stale told from missing, unreadable
  effective times counted, bounds refused, plans without statistics, a
  differential against `selectPrices` on random tie-free stores (unbounded and
  0–4 day freshness), a known-at differential against an oracle over random
  publication histories, and the frozen digest of the shipped selection text;
  `price-candidates-scale.test.ts` — the plans and answers on a scaled store.
- `packages/application/test/market-data-query.test.ts` — `selectMarketData`
  end to end; the same inputs give the same context id, a new price a new one;
  unquotable currencies, malformed requests, misaligned bounds, ambiguous ids
  and proposals.
- `packages/domain/test/valuation-on-date.test.ts` — every holding outcome (a
  stale snapshot's holding `snapshot_stale`), stale and non-positive prices,
  inexact bases, missing and unquotable rates, policy mismatches, totals absent
  for an unvalued holding, two sources or none and `partial-verified-scope` for
  a lacking position container or a stale one that listed no holding, a USD
  holding into AUD rounded once, the `needs-policy` gate, and a context id
  stable across equal inputs and new for a corrected price;
  `packages/application/test/valuation-on-date-query.test.ts` — the query on
  migrated CORE with synthetic snapshots, prices and a board, known-at before a
  correction, a 40-day-old snapshot under `latest-in-window`, a lacking VC
  container, `unknown_source`, refusals, the 500-holding and 500-selection
  bounds, and plans without statistics for its account and source checks
  (`packages/read-model/test/dated-state.test.ts` for its quantity read).
- `packages/domain/test/reports.test.ts` — body validation and digest
  stability, storage key, event shapes, replayability and capabilities (AT66).
- `services/processor/test/report-job-retry.test.ts` — a failed R2 write
  and a refused artifact batch each leave the run `building` with no
  artifact, and the next run finishes it and is then reused; a batch D1
  itself refuses part-way rolls the completion back; a complete run with its
  results and no artifact, as the earlier order could leave, is finished
  without a new result; two concurrent jobs over the same run write one
  artifact and one `generated` event.
- `services/processor/test/reports.test.ts` — migration 0034 on
  0017-0037, append-only triggers, retention-class seed, the flag, provider
  value beside own valuation (AT30), reuse, a corrected price giving a new
  context while the submitted report keeps its digest (AT36/AT60), the
  knowledge cutoff (AT63), the restriction purge (AT66), and that the stored
  body and explanation node pass the report page's contract;
  `services/processor/test/report-job-releases.test.ts` — the manifest's
  releases, the snapshot price query pinned to its release, and each release
  changed in turn giving a new report with no reuse while the earlier one
  keeps its id and body; `services/processor/test/report-job-truncated.test.ts`
  — a truncated report is `partial-verified-scope`, and the same kept
  positions with and without positions past the bound give two reports;
  `services/processor/test/report-job-page.test.ts` — positions past the
  first reader page, a row shifted onto the next page read once, a snapshot
  republished between two page reads read again as one cut, a cut that
  keeps moving refused as `snapshot_changed`, and a row read out of page
  order kept in page order under the bound;
  `services/processor/test/report-job-order.test.ts` — that sort against
  SQLite's `ORDER BY` on 1000 seeded random sets of ASCII, Japanese,
  combining-mark and astral-plane text with small and 52-bit ids, shuffled
  and already in order;
  `packages/read-model/test/position-cut.test.ts` — `POSITION_CUT_SQL`
  against an oracle on seeded random stores, and its plan without
  statistics.
- `services/app/test/reports-api.test.ts` — re-display, Access and
  method gates, refusal of explanation and export under a restriction, the
  decimal policy selection contract, the list's order, paging and query
  refusals, and the real answers checked against the client contract.
- `services/app/test/page-read-reports.test.ts` — `kogane.reports.read`
  answers as the routes do, including `503 report_explanation_invalid` for
  a cached explanation that is not JSON, with that code in the request log
  and the audit record and none of the stored text.
- `apps/web/test/report-artifacts-contract.test.ts` — refusals of the list,
  detail and explanation contract, the capability, the routes and the exact
  amount formatting; `apps/web/test/reports.browser.test.ts` — both pages in
  Chromium on synthetic answers (navigation gate, paging, reasons instead of
  zeros, restriction, missing body, digest mismatch, malformed answer, phone
  width).
- `services/app/test/load.test.ts` — opt-in D1 budgets
  (docs/operations.md).
