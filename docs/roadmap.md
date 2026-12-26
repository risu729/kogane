# Roadmap

**The infrastructure migration is complete; the financial product roadmap is
not.** The next objective is to turn collected provider displays into connected
transactions, explainable assets and liabilities, valuations, and gains
over time.

The code status was reviewed on 2026-11-06 against main `46246f3`. It
distinguishes implemented contracts and calculation components from a feature
that works with real inputs through its user interface. This is a repository
assessment, not a new production acceptance run. Dated production observations
in the linked history describe those observations, not a fresh measurement of
the deployed system. Historical infrastructure completion evidence belongs in
[legacy retirement](legacy-retirement.md) and the relevant rollout records.

## Work order

The owner-requested
[V Point mail owner adapter](adr/0111-fumi-vpoint-owner-offers.md) is
in production since 2026-12-11, separately from financial interpretation. Fumi
receives every V Point authentication email and durably offers requested OTPs
to Kogane through private RPC; unrelated messages retain normal fallback.

This section is the work order. Agents continue with the next unit of the
current phase after each merged PR, until the phase's done-when holds; then the
next phase. Issues track the individual items
([product backlog #541](https://github.com/risu729/kogane/issues/541),
[collector backlog #440](https://github.com/risu729/kogane/issues/440) and their
children); this section names which issues belong to which phase, and the issue
holds the progress. Plans in [plans/](plans/README.md) hold proposed slices.

The owner adopted these phases on 2026-11-06 (13:25 UTC) and said their order
matters little: a thread may take a unit from a later phase when it does not
depend on unfinished work.

### Phase 1 — Land or close the open work and re-baseline

On 2026-11-06 at 12:45 UTC, 45 pull requests were open: 32 agent PRs opened that
day (#922–#957), all with a green `CI Check`; 9 older PRs from other agent
sessions from 2026-10-04 to 2026-11-04 (8 of them drafts); and 4 Renovate PRs.
74 branches existed. The [status page](current-status.md) was last reviewed on
2026-10-05.

Every merge to `main` releases to production through
[deploy.yml](../.github/workflows/deploy.yml), so landing this backlog is a
sequence of production releases, not only a review exercise.

**Done when:** every PR open on 2026-11-06 is merged after an independent
review, or closed with a comment giving the reason, or listed here as waiting
on a named owner decision; branches without an open PR (counting stacked base
branches as in use) are deleted; and [current status](current-status.md) and
this roadmap are re-reviewed against a stated `main` SHA.

The owner decided on 2026-11-06 (12:49 UTC) that this project's threads fix and
merge the `claude/adoring-faraday-…` PRs. That session keeps working on other
accounts but does not merge, and marks the PRs it is still changing as drafts. A
unit skips a PR while it is a draft. The owner also assigned the older PRs in
unit 1i to this project's threads.

The units run in five threads: 1a with 1c; 1b with 1d; 1e with 1g; 1f; and 1h
with 1i. Unit 1j follows them. Reviews run in parallel, but merges go through
one queue: 16 of these PRs touch `docs/current-status.md` and 14 touch
`docs/adr/README.md`, so after each merge the next PR is checked against the new
`main` by [merging rule 4](../AGENTS.md#merging): when `main` no longer merges
into it cleanly or the latest `main`'s CI is red, `main` is merged into
the branch and CI runs again (owner, 2026-11-08 04:21 UTC; before that
every PR was brought up to the latest `main` and re-run).

| Unit                           | PRs                                                                     | Stacks and notes                                                                                                                         |
| ------------------------------ | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| 1a Card flow                   | #935, #957, #924, #951                                                  | #935 adds ADR 0074; #957 changes the READ balance projection                                                                             |
| 1b Dated state                 | #944, #950, #953                                                        | #950 is stacked on #944 (ADR 0075); #953 adds an MCP read (owner list in AGENTS.md)                                                      |
| 1c Rewards                     | #937, #940                                                              | #940 is stacked on #937                                                                                                                  |
| 1d Identity and instruments    | #936, #946, #948, #949                                                  | #946 is stacked on #936; #946 and #949 add MCP reads; ADRs 0073, 0076, 0077                                                              |
| 1e App and Processor hardening | #933, #939, #934, #945, #947, #954                                      | #939 is stacked on #933                                                                                                                  |
| 1f Web, audit and reports      | #923, #925, #926, #927, #928, #942, #929                                | #942 is stacked on #928 (ADR 0072 and its amendment)                                                                                     |
| 1g Tests and tooling           | #938, #943, #952, #956                                                  |                                                                                                                                          |
| 1h Renovate                    | #822, #856, #932, #960                                                  | #856 and #932 change `.github/workflows/` and need the owner; #960 has native auto-merge on                                              |
| 1i Older PRs                   | #436, #580, #639, #648, #714, #729, #887, #914, #915                    | Decide per PR: finish, supersede or close. #436 (Container runtime) needs owner approval for a hosted run; #887 has a failing `CI Check` |
| 1j Status re-baseline          | #922, #955, then a fresh review of `current-status.md` and this roadmap | Runs last, after the other units                                                                                                         |

**Outcome (2026-11-06, 23:10 UTC, main `46246f3`):** of the 45 PRs, 37 were
merged after an independent review and a green `CI Check`, and 8 were closed
with a comment giving the reason:

- [#639](https://github.com/risu729/kogane/pull/639),
  [#729](https://github.com/risu729/kogane/pull/729),
  [#856](https://github.com/risu729/kogane/pull/856) and
  [#914](https://github.com/risu729/kogane/pull/914) were superseded by
  [#968](https://github.com/risu729/kogane/pull/968),
  [#966](https://github.com/risu729/kogane/pull/966),
  [#976](https://github.com/risu729/kogane/pull/976) and
  [#995](https://github.com/risu729/kogane/pull/995), which re-landed them on
  the current `main`.
- [#580](https://github.com/risu729/kogane/pull/580),
  [#648](https://github.com/risu729/kogane/pull/648) and
  [#887](https://github.com/risu729/kogane/pull/887) were stale snapshots. Most
  of their still-true content is in
  [#922](https://github.com/risu729/kogane/pull/922). The three items still
  missing from `main` landed after this outcome, on 2026-11-06 and 2026-11-07:
  the MCP recovery runbook from #887 in
  [#998](https://github.com/risu729/kogane/pull/998); and, from #580, the
  synthetic preview's empty state (表示対象の記録がありません) on financial
  routes in [#999](https://github.com/risu729/kogane/pull/999) and the Docker
  daemon that Container identity checks need as an AGENTS.md rule in
  [#1000](https://github.com/risu729/kogane/pull/1000).
- [#436](https://github.com/risu729/kogane/pull/436) (Container runtime) is
  closed at the owner's request and tracked in
  [#988](https://github.com/risu729/kogane/issues/988); the owner decides near
  2026-12-31 whether to resume it.

[Current status](current-status.md) was re-reviewed against `main` in #922 and
in this re-baseline. Phase 1 is done except branch cleanup: cloud sessions
cannot delete branches, so 28 branches without an open PR remain for the daily
cleanup or the owner. The 29th, `refactor/container-direct-api` (#436), is kept
on purpose. PRs opened after 12:45 UTC, including the re-landed ones above, are
ordinary work in the phase they belong to, not Phase 1.

### Phase 2 — Card usage → statement → bank debit

**Status:** done on 2026-11-08 ([outcome](#phase-2-outcome)).

Issues: [#543](https://github.com/risu729/kogane/issues/543),
[#547](https://github.com/risu729/kogane/issues/547),
[#548](https://github.com/risu729/kogane/issues/548); sources
[#445 Vpass](https://github.com/risu729/kogane/issues/445),
[#444 MyJCB](https://github.com/risu729/kogane/issues/444).

This puts the card flow before the rest of coverage and identity (Phase 3),
unlike the order in [#541](https://github.com/risu729/kogane/issues/541) and
the delivery-order diagram below. It followed Phase 1. Phase 2
includes the parts of [#542](https://github.com/risu729/kogane/issues/542) and
[#545](https://github.com/risu729/kogane/issues/545) the card flow needs: the
card and its debit bank account resolved to the owner's accounts, and coverage
of the card's statements and the bank's debits.

**Done when:** for one Vpass card and one MyJCB card in production, each with a
debit from SMBC or SBI Shinsei, a user can
open its statement and bank debit, inspect the original evidence and correct a
wrong match without erasing the earlier decision, and the purchase and
cash-movement views count the case once. Installments, revolving, bonus
payments, partial payments and refund allocation are either supported or shown
as unsupported with a closed reason
([acceptance criteria, layers 6–7](#layers-67--reconciliation-and-economic-event-generation)).

The [Phase 2 plan](plans/2026-11-phase2-card-flow.md) (accepted 2026-11-07,
03:58 UTC) holds the units and the production baseline of 2026-11-06: candidates
exist for Vpass → SMBC, Vpass → SBI Shinsei and MyJCB → SMBC statements, none
was ever decided, and recorded ownership was the only blocker. On 2026-11-07 the
owner decided that an account with no recorded owner is assumed to be the
owner's, and that settlement decisions are delegated to agents through MCP over
the same API as the screens
([plan, section 4](plans/2026-11-phase2-card-flow.md#4-owner-decisions-2026-11-07)).
The ownership default is recorded per account as an ownership decision
([ADR 0082](adr/0082-owner-default-ownership.md)). Settlement accept, withdraw
and reject and the ownership review work over MCP through the change lifecycle's
`kogane.command.*` tools, the catalogue's `command.*` operations the
confirmation page also uses (plan unit 2g.2,
[card settlements](card-settlements.md#candidate-and-decision-lifecycle)).
Since [ADR 0084](adr/0084-mcp-operator-authority-without-delegation.md)
(2026-11-07) no delegation entry or grant is needed: an MCP client the MCP
Access application admits acts with the UI's authority, as itself. Both
decisions were first exercised in production on 2026-11-07: an MCP client
recorded the owner default on the ten accounts the candidates name and accepted
one MyJCB and one Vpass settlement (both SMBC debits), withdrawing one Vpass
acceptance on the way; purchase totals did not change and only the accepted
debits hold a cash-movement claim
([verification](card-settlements.md#first-production-decisions-2026-11-07)). On
2026-11-08 the cash-movement view itself was read through `kogane.events.read`
(#1094): it lists each accepted settlement's debit once and the withdrawn one
not at all.

<a id="phase-2-outcome"></a>**Outcome (2026-11-08, main `76a01e1`):** the
done-when holds, so Phase 3 is the current milestone. The settlement half is the
production run above. For the second sentence, none of the five shapes is
supported, and none is detected by name: each is kept out of the figures under a
closed reason for the condition the code cannot handle, on the screens and over
MCP. [#547](https://github.com/risu729/kogane/issues/547) and
[#548](https://github.com/risu729/kogane/issues/548) stay open for supporting
them.

- **Installments, revolving and bonus payments** (purchase side): `/purchases`
  and `kogane.purchases.explain` count the current rows no event holds per
  source and closed reason (`unrecognizedReasons`,
  [#1020](https://github.com/risu729/kogane/pull/1020)). A row whose payment
  type is not the observed single payment is `payment_type_unsupported`: on
  Vpass any code other than the single-payment one (blank and unknown codes
  included), on MyJCB a cell such as 分割, リボ, ボーナス or N回払 with N≠1
  ([ADR 0004](adr/0004-payment-type-shapes-from-evidence.md)). A MyJCB row that
  reads as 1回払 but whose usage and payment amounts differ or do not parse is
  `installment_amount_differs` or `payment_split_unknown`. A row reports the
  first check it fails, so an earlier reason (for example `amount_not_exact`)
  can hide its payment type.
- **Partial payments** (statement side): a statement no single equal debit pays
  is listed under `照合候補のない請求` on `カード照合` and by
  `kogane.card-settlements.unmatched`, as `no_equal_amount_debit` with the ADR
  0074 planner's `unsupported` / `no_exact_allocation` (with
  `in_window_debits_below_total` or `debit_above_total` when the window's sum is
  below the total or one debit exceeds it), or as `no_debit_in_window` when no
  debit falls within three days of the due date. A multi-debit allocation is
  listed but not acceptable.
- **Refund allocation**: a statement with a zero or negative total is
  `statement_total_refund_or_zero` on the same list; on `/purchases` a refund is
  summed apart with `refundsAllocated: false`, and planning
  `card-refund.allocate` is refused `unsupported_semantics`.

Production on 2026-11-08 (01:50 UTC), read through the MCP Portal:
`kogane.card-settlements.unmatched` lists eight statements without a candidate:
five Vpass statements with a zero total (`statement_total_refund_or_zero`), one
Vpass statement whose four window debits have no exact combination of up to
three (`no_equal_amount_debit`, planner `unsupported` / `no_exact_allocation`
alone) and two MyJCB statements whose due-date window holds no bank debit
(`no_debit_in_window`). `kogane.purchases.explain` reports 6 current provider
rows no event holds, all Vpass `amount_not_exact`, with `complete: true`; no
current row's first failing check is the payment type, so the installment,
revolving and bonus codes are exercised by the synthetic tests only.

The `カード照合` page's grouped read
(`/api/v2/reconciliation/card-settlements/statements`), outside the done-when,
has its MCP read since [#1088](https://github.com/risu729/kogane/pull/1088):
`kogane.card-settlements.statements` and the route call one service,
`readCardSettlementStatementsForGrant`, so the route left the parity guard's
`READ_ROUTE_GAPS`
([ADR 0081 amendment](adr/0081-ui-parity-through-mcp.md#amendment-the-grouped-card-settlement-list-over-mcp-2026-11-07)).

Left open, outside the done-when: the production run corrected a wrong match by
withdrawing it and accepting another statement's candidate; the withdrawn
statement's next candidate is still undecided.

### Phase 3 — Coverage, collection requests and cross-source identity

**Status:** done on 2026-11-09 ([outcome](#phase-3-outcome)).

Issues: [#542](https://github.com/risu729/kogane/issues/542),
[#545](https://github.com/risu729/kogane/issues/545), the per-source issues
under [#440](https://github.com/risu729/kogane/issues/440) for sources already
collected (#441–#454).

**Done when:** the layers 0–5 criteria hold for the owner's accounts in scope:
collection can be requested and followed to published observations in
production, coverage is visible per account and data type, and resolved and
unresolved accounts and instruments are distinguished. New collectors
(#455–#510) are not part of this phase.

The [Phase 3 plan](plans/2026-11-phase3-coverage-identity.md) (accepted
2026-11-08, 03:19 UTC) holds the units 3a–3i and the production baseline of
2026-11-08. The owner decided on 2026-11-08 that the done-when needs every
source visible and request → published verified on the healthy connections, not
every failing collector fixed; that agents may request collections without a
limit after reading the source's history; that an almost certain match (such as
an SBI listing and SBI's own code for the same Japanese securities code) is
adopted automatically and the rest decided by an agent over MCP; and that
requested windows and replay tracing stay out of this phase
([plan, section 6](plans/2026-11-phase3-coverage-identity.md#6-owner-decisions-2026-11-08)).

<a id="phase-3-outcome"></a>**Outcome (2026-11-09, main `d3c7514`):** the
done-when holds, so Phase 4 is the current milestone. Production was read
through the MCP Portal between 11:18 and 11:40 UTC (plan unit 3i,
[#1148](https://github.com/risu729/kogane/issues/1148)); counts and closed codes
only.

- **Request → published.** Two collections were requested with
  `kogane.ops.collection.request` after reading each source's collection
  quality, schedule, held leases, maintenance windows and earlier requests:
  `sbi-securities` and `mobile-suica`, both healthy, dispatch `enabled`, no
  alarm due and no window on. Both reached `published` with every stage
  `completed` through `projected` against a READ snapshot
  (`kogane.ops.operation.get`). The owner chose on 2026-11-09 (11:27 UTC) to
  make the second request over MCP instead of from the `スケジュール` page, so
  the page path was not exercised for this close-out; its **収集を依頼** posts
  to the same service (3b,
  [schedules](schedules.md#収集を依頼-collection-request)). Seven connections
  dispatched (`enabled`) then; since 2026-12-11 every connection does.
- **Coverage per account and data type** (`kogane.collection-quality.read`,
  `view: accounts`, `collection-freshness-v1`) for the Phase 2 accounts: the
  MyJCB root reads `aggregate`, `same-day`, with card statements and card usage,
  and its J-POINT reward account `provider-local`, `same-day`; a second, older
  MyJCB `aggregate` account reads `stale`. SMBC's two deposit accounts read
  `human-required` (the manual path,
  [#442](https://github.com/risu729/kogane/issues/442)). The seven Vpass card
  accounts and SBI Shinsei's 62 accounts read `stale`: their newest captures are
  not parse-eligible (Vpass `run_not_successful` / `unit_failed`: only a
  successful card run is parsed,
  [ADR 0083](adr/0083-release-vpass-collector-statement-pages.md),
  [#445](https://github.com/risu729/kogane/issues/445),
  [#1142](https://github.com/risu729/kogane/issues/1142); SBI Shinsei's daily
  runs end `partial`, so its `container-snapshot` cells keep an older capture,
  [#1215](https://github.com/risu729/kogane/issues/1215)). Every collected
  source's summary lists its provider data types as `collected`, `partial` or
  `not_collected` with the issue that tracks the rest. A later read-only
  follow-up placed Vpass's second silent stop inside its open scheduled RPC:
  lease heartbeats continued for 120.606 s, and deployments overlapped, but the
  terminating outcome was not retained.
  [The log evidence and remaining discriminator](schedules.md#a-second-silent-vpass-stop)
  keep [issue 1142](https://github.com/risu729/kogane/issues/1142) open for a
  demonstrated fix and three consecutive post-fix scheduled days; this does not
  remeasure the account-coverage baseline above.
- **Accounts** (`kogane.identity.read`, `kogane.accounts.candidates`):
  `unresolved` is 0 on every source (the baseline's one MyJCB J-POINT reference
  is now a `provider-local` reward account,
  [ADR 0089](adr/0089-myjcb-jpoint-identity.md)) and `identified` is 0
  everywhere. The MoneyForward connections are unchanged: one `confirmed` with
  16 accepted `connection_contains` relations, three `unresolved` with their
  stored reasons, no `same_account` proposed or recorded. Unlike the baseline,
  where every eligible observation but five Sony Bank ones was organized, nine
  sources show observations not yet organized (about 21,000 in all, 未処理 on
  `/identities`); the identity projection's per-tick budget was draining them
  during the read.
- **Instruments** (`kogane.instruments.coverage`): `sbi-securities` 40
  identifiers, 32 `resolved-by-rule` (`instrument-auto-v1`, 3g) and 8
  `no-candidate`; `sbi-vc-trade` 46 `no-candidate`. The baseline had 32 in 16
  proposed candidates and none decided.

[#542](https://github.com/risu729/kogane/issues/542) (collection quality for
every source) is closed with this outcome;
[#545](https://github.com/risu729/kogane/issues/545) stays open for resolving
accounts across direct providers and MoneyForward.

Limits carried forward: the done-when asks that resolved and unresolved accounts
are told apart, not that accounts are resolved across sources, and none is:
`identified` is 0, three MoneyForward connections stay `unresolved` and no
`same_account` exists
([#545](https://github.com/risu729/kogane/issues/545),
[#1150](https://github.com/risu729/kogane/issues/1150)). `unresolved` 0 covers
the organized observations only, so it is read again once the organizing backlog
is drained. Vpass and SBI Shinsei need parse-eligible captures before their
accounts read fresh; SMBC stays manual; the page path of a collection request
was not exercised in this run; failing collectors stay under
[#440](https://github.com/risu729/kogane/issues/440) and do not gate the phase;
requested windows and replay tracing stay out of scope.

### Phase 4 — Non-card events and dated state

**Status:** current milestone since 2026-11-09.

The settlement writer preserves the admitted SBI Shinsei top-activity parser's
provider posting date on future acceptances, so the existing cash reconstruction
can apply that movement between snapshots; capture-day dates remain boundary
candidates
([ADR 0058 amendment](adr/0058-knowledge-selector-and-reconstruction-adapter.md#amendment-2026-11-12-sbi-shinsei-settlement-posting-dates)).
This is an implemented input slice of
[#550](https://github.com/risu729/kogane/issues/550), with synthetic validation,
not production acceptance or Phase 4 completion. Old sealed correct matches stay
unchanged, SMBC dates are not assigned an unobserved posting role, and
family/history coverage remains unknown.

The reported state on a date lists the payments MyJCB's skip-payment page
still scheduled as of the date, per captured page, beside the card statements
and never added, matched or counted as a liability
([ADR 0019 amendment](adr/0019-dated-reported-state.md#scheduled-payments-amendment--2026-11-21)).
This is a slice of [#551](https://github.com/risu729/kogane/issues/551)'s
liabilities, with synthetic validation; production has stored only pages that
listed none, and unbilled usage, installment remainders and loans stay missing.

Transfers between two of the owner's SBI Shinsei accounts are adopted by rule
when both rows name each other, and the reconstructed state applies each side
([ADR 0154](adr/0154-own-transfer-auto-rule.md)). Transfers between SMBC and SBI
Shinsei are adopted when both rows name one holder, seen in both directions, and
nothing else of that day fits. Transfers between currencies are not adopted yet.

Another slice of the same phase is the
[known net](reported-state.md#known-net) on the reported state: the yen deposits
of the three banks whose accounts no other source restates, minus the card bills
still to be debited, with every row it leaves out counted by a reason. It is not
a net worth
([ADR 0019 amendment](adr/0019-dated-reported-state.md#known-net-amendment--2026-12-24)).

The executions SBI Securities lists become `trade` events by rule, with
quantity, trade date and settlement date and no cost
([ADR 0157](adr/0157-trade-events.md#the-writer)). The reconstructed state folds
them into the quantity of each holding by trade date. The page 振替・売買の記録
(`/activity`) lists both kinds and takes a wrong transfer back
([ADR 0081 amendment](adr/0081-ui-parity-through-mcp.md#amendment-one-event-kind-the-trade-date-basis-and-a-page-2026-12-24)).
Still open: transfers between currencies, and a posting time for SMBC's card
settlements.

Issues: [#549](https://github.com/risu729/kogane/issues/549),
[#550](https://github.com/risu729/kogane/issues/550),
[#551](https://github.com/risu729/kogane/issues/551).

**Done when:** the layers 8 + 11 criteria hold: bank transfers between owned
accounts and securities executions produce events from adopted observations,
and balances and quantities on a date are reconstructed with discrepancies
traced or left explicitly unresolved.

### Phase 5 — Market data and valuation

Issues: [#552](https://github.com/risu729/kogane/issues/552),
[#553](https://github.com/risu729/kogane/issues/553).

**Done when:** the layers 9 + 13 criteria hold for supported holdings, under the
price/FX selection policy the owner decided on 2026-12-24
([ADR 0056](adr/0056-as-of-price-fx-selection.md#amendment-2026-12-24-asset-value-on-a-date)).

### Phase 6 — Lots, cost basis and P&L

Issues: [#556](https://github.com/risu729/kogane/issues/556),
[#557](https://github.com/risu729/kogane/issues/557). The owner asked on
2026-12-25 for gains as a graph over time rather than a table per year. The page
損益の推移 draws what SBI Securities itself reports
([gains over time](calculation-and-reports.md#gains-over-time)); for BTC at SBI
VC Trade Kogane computes the cost and the gain. Each stock's cost and gain are
SBI Securities' own, and the gain of a US stock is split into price and exchange
rate.

**Done when:** those numbers are on the page and over MCP. On 2026-12-26 the
owner ended the phase there: Kogane does not match a sale of a share to its
purchases, and gives no return over a period. SBI Securities itself states the
cost and the gain of each sale of a Japanese stock; sales of US stock are not
read yet.

### Phase 7 — Tax (dropped)

Kogane does not calculate tax: the owner decided so on 2026-12-25
([no tax calculation](calculation-and-reports.md#no-tax-calculation)), and
[#558](https://github.com/risu729/kogane/issues/558) is closed as not planned.

### Parallel track R — Rewards

Issues: [#554](https://github.com/risu729/kogane/issues/554),
[#555](https://github.com/risu729/kogane/issues/555) and reward-program
collectors. Runs alongside Phases 2–7 when a thread is free; done when the
layer 10 criteria hold.

### Parallel track A — AI/MCP, maintenance windows and UI

Issues: [#559](https://github.com/risu729/kogane/issues/559),
[#560](https://github.com/risu729/kogane/issues/560),
[#561](https://github.com/risu729/kogane/issues/561). Each phase's feature is
done only when it also works from the UI and MCP (layer 16 criteria). Grants
(`AGENT_GRANTS`, `OPERATOR_SUBJECTS`), Access policies and secrets are owner
decisions and never part of an agent PR; there is no delegation table and no
agent read grant table since
[ADR 0084](adr/0084-mcp-operator-authority-without-delegation.md). Every screen
operation also exists as an MCP operation over the same application service
([ADR 0081](adr/0081-ui-parity-through-mcp.md)). The inventory and its guard
tests landed on 2026-11-07 with allow-lists of the known gaps
([agent API: parity guards](agent-api.md#ui-and-mcp-parity-guards-adr-0081-2026-11-07));
each later unit of this track closes gaps and shrinks those lists.

### New sources

SBI VC's 2026-11-10 document/API comparison confirms that its existing spot
execution filter covers both retail and exchange venues: five CSV rows joined
one-to-one by the composite execution ID, including one retail and four exchange
rows. The
[spot parser](observations.md#sbi-vc-trade-spot-venue-and-commission-executions-030)
publishes the venue and stated commission. Leverage filters have been observed
on trader Socket.IO. Their HTTP behavior and populated rows remain unverified
under [#1228](https://github.com/risu729/kogane/issues/1228).
[#1249](https://github.com/risu729/kogane/issues/1249)
adds monthly PDF/P&L ZIP evidence and the annual index with its files. Of these
only the month-end yen values in the monthly PDFs are published, as valuations
beside the existing balances. No annual report has been offered yet; daily
reports are
[not collected](sources/sbi-vc-trade.md#2026-12-24-reports-lending-and-wrap-in-the-simple-mode).
This records implementation/observation scope, not deployed acceptance; see
[the dated source evidence](sources/sbi-vc-trade.md#18-simple-mode-documents-and-spot-execution-correspondence-2026-11-10).

New collectors
([#455](https://github.com/risu729/kogane/issues/455)–[#510](https://github.com/risu729/kogane/issues/510)
under [#440](https://github.com/risu729/kogane/issues/440)) start when the owner
asks. On 2026-12-21 UTC the owner requested
[feasibility checks](new-collector-feasibility.md) and implementation alongside
existing repairs. The owner prioritized EPOS and providers sending login or
usage notices to Fumi at 14:30 UTC. This updates the 2026-11-09 sequencing
decision. On 2026-12-24 seven collectors were chosen to start, Amazon was
dropped, and several others wait
([route checks and decisions](new-collector-feasibility.md#member-sign-ins-2026-12-24-utc)).
One of the seven, JP BANK Card, was put on hold on 2026-12-25. Continue work on
the `partial` and `not_collected` entries of the provider data-type catalogue
([ADR 0087](adr/0087-provider-data-type-catalogue.md)), tracked under the
per-source issues
[#441](https://github.com/risu729/kogane/issues/441)–[#454](https://github.com/risu729/kogane/issues/454).
The [existing-collector gaps plan](plans/2026-11-existing-collector-gaps.md)
(accepted 2026-11-09, 20:21 UTC) orders that work P0 → P3 and names one issue
per item. Each new-source issue holds its target data, the questions to answer
before any code, and its acceptance criteria;
[adding a new collector](new-collectors.md) holds the order of work, the files a
new source touches and the checks common to all of them.

## Current position

| Original phases                         | Implemented foundation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Work still needed for product completion                                                                                                                                                                                                                     |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0–3: collection, evidence, observations | Source collectors, shared raw evidence, versioned parsing and publication; operations-API collection requests executed through the named collector RPC and traced to publication, listed on the 依頼の一覧 page and each trail shown on the 依頼の経過 page, both read-only; coverage per account and data type with freshness ([ADR 0088](adr/0088-collection-quality-per-account.md))                                                                                                                          | Parse-eligible captures for Vpass ([#445](https://github.com/risu729/kogane/issues/445)) and SBI Shinsei ([#1215](https://github.com/risu729/kogane/issues/1215)); request dispatch for the remaining connections (those with open fixes), requested windows |
| 4–5: accounts and instruments           | Provider-local identities, mappings and append-only corrections; instrument candidates on a page and an agent read, decided through the change lifecycle except SBI's bare domestic code onto its listing, adopted by rule `instrument-auto-v1`; per-source counts of their states ([ADR 0055](adr/0055-instrument-candidates.md), [0073](adr/0073-instrument-coverage-per-source.md)); aggregator-to-direct account containment candidates the same way ([ADR 0077](adr/0077-account-connection-candidates.md)) | Evidence-backed resolution across direct providers, aggregators and brokers; review of unresolved identities                                                                                                                                                 |
| 6–7: reconciliation and economic events | Candidate matching, decisions, event/leg/allocation/obligation/settlement contracts; own-transfer proposals ([ADR 0057](adr/0057-own-transfer-proposals.md)), and a rule that adopts the transfers between SBI Shinsei accounts whose rows name each other ([ADR 0154](adr/0154-own-transfer-auto-rule.md))                                                                                                                                                                                                      | More transaction families and continuous event production from adopted observations                                                                                                                                                                          |
| 8: reported state snapshots             | Adopted balance measurements, overlap handling and READ snapshots; reported state on a date (positions, provider valuations, balances, card payables, and MyJCB's scheduled skip payments listed beside them, never added); reported holdings changes between two dates, served by a route, an agent read and a panel of the `/state` page ([ADR 0075](adr/0075-reported-holdings-change-between-dates.md))                                                                                                      | Adoption across sources on a date, dated identity, liabilities beyond provider statements                                                                                                                                                                    |
| 9 + 13: prices and valuation            | Price contracts, pure valuation functions, fixed report artifacts with a list route and a read-only page ([ADR 0072](adr/0072-report-artifact-pages.md)); as-of price/FX selection under the owner's approved policies; the yen value of securities, deposits and BTC on a date, with a route, a page and an agent read                                                                                                                                                                                          | Debts; products without a reading                                                                                                                                                                                                                            |
| 10: rewards                             | Bucket claims, expiry and conversion functions, READ projections with displayed and computed expiry apart and their basis                                                                                                                                                                                                                                                                                                                                                                                        | Classified activity history, verified applicable rules, membership                                                                                                                                                                                           |
| 11: derived balances and positions      | Difference contracts and reconciliation readers; a pure fold from a start snapshot and adopted events, a commit-log knowledge selector, a query of up to 20 accounts at one cut, its route, agent tool, page ([ADR 0052](adr/0052-reconstructed-state-fold.md), [ADR 0058](adr/0058-knowledge-selector-and-reconstruction-adapter.md), [ADR 0116](adr/0116-reconstructed-state-account-scope.md))                                                                                                                | Events for salary, cash withdrawals and fees; lists of banks other than SBI Shinsei and SMBC                                                                                                                                                                      |
| 12 + 14: cost basis and P&L             | Input gates, some P&L decomposition functions, a pure lot/disposal-allocation engine over provisional inputs, and an adapter from selected revisions that holds the recorded securities trades, which state no class or amount ([ADR 0059](adr/0059-lot-adapter-from-selected-revisions.md))                                                                                                                                                                                                                                     | Nothing is planned ([Phase 6](#phase-6--lots-cost-basis-and-pl) ended). Not built: instrument class and trade amounts, transfers with carried cost, fee and FX evidence, persisted results, realized and unrealized P&L                                                                                                                                        |
| 15: tax                                 | Dropped: Kogane does not calculate tax. The policy gate still refuses a tax purpose                                                                                                                                                                                                                                                                                                                                                                                                                              | None                                                                                                                                                                                                                                                         |
| 16: AI / MCP                            | Shared query/explanation/proposal service and transports; scoped audit, instrument-history, instrument-coverage, account-candidate, economic-readiness and dated reported-state reads; MCP operations applied by any MCP client Access admits, as itself ([ADR 0063](adr/0063-delegated-ai-operation-path.md), [ADR 0084](adr/0084-mcp-operator-authority-without-delegation.md))                                                                                                                                | Complete analysis and correction flows using the same services as the UI                                                                                                                                                                                     |

Current implementation and limits are maintained in
[current status](current-status.md). The detailed source-by-source fixes and
dated rollout observations previously listed here are preserved in
[implementation notes through 2026-10-04](history/2026-10-04-implementation-notes.md).
Do not use those historical counts as a current production measurement.

## Delivery order and the next milestone

The main sequence is:

```text
account/instrument identity and data coverage
  → cross-source reconciliation and economic events
  → dated balances, holdings and liabilities
  → price/FX acquisition and valuation
  → cost basis and gains over time (ended, see Phase 6)
```

Rewards are a parallel workstream. UI and AI/MCP work accompany every stage.
Valuation of provider-reported holdings can proceed before all transaction
history has been reconstructed. Adding every source is not a prerequisite for
finishing a representative bank, card, broker or rewards flow.

**The current milestone is [Phase 4](#phase-4--non-card-events-and-dated-state):
non-card events and dated state.**
[Phase 3](#phase-3--coverage-collection-requests-and-cross-source-identity),
coverage, collection requests and cross-source identity, was done on 2026-11-09
([outcome](#phase-3-outcome)).
[Phase 2](#phase-2--card-usage--statement--bank-debit), card usage → statement →
bank debit without counting an expense twice, was done on 2026-11-08 for the
representative cases. The first statement/debit review slice is implemented, and
so is the first purchase-event writer for supported single-payment card usage
(on in production since 2026-09-24), and so is the pending-to-posted link
review: the purchases page lists the open candidates and reviews each purchase's
link (accept, reject, withdraw) through the change lifecycle. Statements without
a settlement candidate are listed on `カード照合` (and to agents through
`kogane.card-settlements.unmatched`) with a closed reason, refund and zero
totals under their own code, and the ADR 0074 planner's read-only answer for
statements whose window holds no equal debit
([card settlements](card-settlements.md#statements-without-a-candidate)); a
multi-debit allocation is shown but cannot be accepted. Each statement/debit
candidate has its own page listing the candidates it competes with, which the
purchase chain links, so a wrong match is corrected there by a withdrawal and
another candidate's acceptance
([correcting a match](card-settlements.md#correcting-a-match)); agents read the
same list through `kogane.card-settlements.read` (`relatedTo`). Each card's
debit account is answered on `カード照合` (and to agents through
`kogane.card-settlements.debit-accounts`): the provider-stated account first,
else an accepted settlement's, never an undecided candidate's
([ADR 0114](adr/0114-card-debit-account-answer.md)). Source ownership is
recorded by the owner default (ADR 0082) for the accounts the candidates name.
Installments, revolving and bonus payments, partial payments and refund
allocation are shown as unsupported with closed reasons and still need support
([#547](https://github.com/risu729/kogane/issues/547),
[#548](https://github.com/risu729/kogane/issues/548)); bank coverage beyond the
current adapters still needs completion. Securities executions, settlement,
holdings and valuation follow that flow.

The [2026-09 next-milestone plan](plans/2026-09-next-milestone.md) is a
partially superseded proposal. Its remaining suggestions require a decision; its
migration numbers and in-flight PR list are historical, not current work
instructions. This roadmap records the current delivery order. The design
decisions of 2026-09-24..26 behind the card slice and the processor and identity
work around it are recorded as architecture decision records,
[ADR 0002](adr/0002-card-purchase-recognition.md) to
[ADR 0013](adr/0013-agent-card-purchase-read.md).

## Acceptance criteria by layer

The sections below keep the original layer identifiers (0–16), which are not
the roadmap phases above. They describe the remaining work and its acceptance
criteria per layer, not a requirement to finish each layer everywhere before
starting the next.

### Layers 0–5 — Coverage and cross-source identity

Track coverage per owned account and data type: balances, bank movements, card
usage, statements, security positions, executions, settlement cash, and reward
balances/activity/expiry. A deployed collector or a balance response does not
prove the trade history needed for P&L is available. Use the
[account inventory](account-inventory.md), [source research](source-research.md)
and [parser coverage contract](parser-coverage.md) for this inventory.

Connect collection and replay requests to execution, terminal status and
published observations. Resolve the same account seen directly and through
MoneyForward, and the same instrument held at different brokers, with explicit
evidence. Preserve different products with similar names and unresolved
references. Expose the existing correction history in the review flow.

Collection timing depends on provider maintenance windows. An agent re-reads the
official pages on the 1st and the 15th of each month and records the windows
that affect collection
([schedules](schedules.md#re-reading-the-official-pages)).

Source expansion remains part of this work: the inventory includes further
payments, banks, overseas accounts and reward programs. Complete representative
flows first, then extend them under the same contracts.

**Done when:** a user can request collection, follow it to published
observations, and distinguish resolved accounts/instruments from unresolved
ones for the selected scope. Missing data types remain visible.

Today `/identities` shows, per source (or for the selected source), the
account mapping status of eligible observations and how many security, crypto
and product identifiers are resolved by a person's decision or by rule
`instrument-auto-v1`, wait on a candidate, share an instrument without a
recorded decision, were kept apart
or have no candidate
([ADR 0073](adr/0073-instrument-coverage-per-source.md)). These are counts of
identifiers, not a match rate; money and reward units have no resolution
state, and a candidate across providers needs a second source whose identity
rule records comparable identifiers.

Per source, `/collection-quality?source=<id>&view=accounts` (and
`kogane.collection-quality.read` with `view: "accounts"`) regroups the
collection quality cells by the accounts their newest or current capture's
observations map to: per account and data type (dataset, parser, observation
kind) the periods that are current, held back by a newer capture that is not
current, or only in a capture that is not current, each with the cell's closed
reasons, and apart from them the cells no observation attributes to an account
([ADR 0088](adr/0088-collection-quality-per-account.md); the tool's default is a
summary of one line per account, paged within 8 KB, and `detail: "full"` lists
the periods,
[ADR 0123, amendment of 2026-11-20](adr/0123-summary-detail-for-large-reads.md#amendment-the-collection-quality-account-view-answers-a-paged-summary-by-default-2026-11-20)).
A period no capture has is not listed and not claimed missing; an account two
sources name is shown under each; whether an account is the owner's is not
decided there. It was read in production on 2026-11-09
([Phase 3 outcome](#phase-3-outcome)).

The review flows show the existing correction history on request: an
instrument candidate its identifier's (`kogane.instruments.history`,
[ADR 0055](adr/0055-instrument-candidates.md)), and an account candidate its
direct source account's mapping revisions, mapping decisions and relation
rows (`kogane.accounts.history`,
[ADR 0077, amendment 2026-11-08](adr/0077-account-connection-candidates.md#amendment-2026-11-08-the-correction-history-of-a-source-account)),
in knowledge order, not by effective date.

Contracts: [collection](collection.md), [observations](observations.md),
[identity](identity.md), [source identities](identity-sources.md).

### Layers 6–7 — Reconciliation and economic event generation

Build on Vpass and MyJCB pending/posted matching, then add card
statement/payment matching, bank transfers and securities transactions.
Continuously generate corrigible events from adopted source observations; event
tables and matching functions alone do not complete this stage.

| Transaction family                                 | Meaning to establish                                                    |
| -------------------------------------------------- | ----------------------------------------------------------------------- |
| Pending → posted, cancellation, partial refund     | Revision of one purchase versus a separate transaction                  |
| Card purchase → statement → bank debit             | Purchase recognition versus settlement, without double counting         |
| Transfers between owned accounts                   | Internal movement versus external spending                              |
| FX and overseas transfers                          | Changes per currency, explicit fees and unexplained differences         |
| Securities orders, executions, settlement and cash | Quantity changes linked to the relevant cash movement                   |
| Reward exchanges and stored-value funding          | Request, deduction, arrival, cancellation and return as separate stages |

Limit: only the card purchase and card settlement rows have an event writer
today. No event is written for bank or stored-value movements, transfers, FX,
remittances, securities, crypto, reward exchanges or stored-value funding; the
transaction-family registry states, per parser, which family its rows belong to
and the closed reasons no event is written
([economic events](economic-events.md#non-card-families-unsupported-today),
[ADR 0053](adr/0053-transaction-family-registry.md)).

Connect candidate review, acceptance, rejection and correction to guarded
commands and the UI. Amount/date proximity stays a proposal; provider evidence
or an explicit recorded decision establishes adoption. Preserve explanation
links through events, allocations and source facts to original statements.

**Done when:** for a card purchase, a user can identify its statement and bank
payment, inspect the original evidence, and correct a mistaken match without
erasing the earlier decision. The resulting purchase and cash-movement views
must account for the same case without treating settlement as another expense.

Contracts: [economic events](economic-events.md),
[decision log](decision-log.md), [change lifecycle](change-lifecycle.md).

### Layers 8 + 11 — Dated reported and reconstructed state

Maintain two distinct views: what a provider reported at a point in time, and
what adopted events imply from a starting snapshot. Extend reported state to
security/crypto quantities, provider valuations, card payables and other
liabilities.

Apply events to reconstruct balances and positions. Preserve transaction and
settlement dates, pending and posted states, late-arriving evidence and missing
history. Differences against provider snapshots are explained discrepancies,
never invented adjustment transactions. Show historical holdings and changes
between dates; incomplete account or liability coverage must remain a scoped
result rather than a whole-portfolio net worth.

**First slice (P2-1, [ADR 0019](adr/0019-dated-reported-state.md)):**
[reported state on a date](reported-state.md) lists, per account, the latest
complete capture before the end of the date (positions with provider valuations,
balances with their registry metric, freshness), and the Vpass/MyJCB statements
due around it with their settlement status, naming containers without a capture
and the liabilities it does not cover. Nothing was added or converted in this
slice. Not yet: adoption across sources, identity as of the date, unbilled
usage, installments and loans, and reconstruction from events.

**Since then:** [reconstructed state](reconstructed-state.md)
([ADR 0052](adr/0052-reconstructed-state-fold.md),
[ADR 0058](adr/0058-knowledge-selector-and-reconstruction-adapter.md)) folds the
adopted events of one account, or of a scope of up to 20 accounts at one cut
([ADR 0116](adr/0116-reconstructed-state-account-scope.md)), from a start
snapshot and sets each account's difference against its provider's end figure
beside it: the balances by posting date, or the holdings by trade date
([ADR 0157](adr/0157-trade-events.md#holdings-by-trade-date)), explained or
`difference_unexplained`, never an adjustment and never totalled; it is served
by a route, an agent read and a page. For SBI Shinsei and SMBC the answer also
says what a balance's change is made of by the bank's own list: the rows an
event records, those none does, and what they leave
([the change by the bank's list](reconstructed-state.md#the-change-by-the-banks-list)).
[Holdings changes between two dates](reported-state.md#holdings-changes-between-two-dates)
([ADR 0075](adr/0075-reported-holdings-change-between-dates.md)) compare the
reported holdings of two dates per provider holding key, with the exact change
where both dates list a holding and a reason where a capture is missing or
ambiguous; nothing is totalled, and it is served by a route, the agent read
`kogane.reported-holdings-change.read` and a panel of the `/state` page, each
optionally narrowed to one source and one account. Still open: widening the
[known net](reported-state.md#known-net) beyond yen deposits and card bills.

**Done when:** for a requested date, quantities and liabilities in the supported
scope are available, with discrepancies traced to transactions, timing or
missing evidence. Unknown causes remain explicitly unresolved.

Contracts: [balance READ](balance-read-model.md),
[economic events](economic-events.md),
[fixed projection inputs](projection-input.md).

### Layers 9 + 13 — Market data and portfolio valuation

Acquire and retain price/FX history, link it to instruments, and choose prices
under explicit as-of, freshness, holiday and missing-data policies. Distinguish
provider-reported valuations from Kogane calculations.

Start with supported cash, deposits, equities, funds and crypto.
Product-specific valuation needs must not be forced through quantity × price.
Fix the holdings, prices, FX, policies and calculation version used by each
retained result. Reported holding snapshots allow this stage to progress even
where complete transaction history is unavailable.

**Done when:** a user can value the supported holdings on a specified date in a
chosen base currency, inspect the prices/FX used, reproduce the result, and see
the unvalued portion and its reasons.

Contract: [calculation policies and reports](calculation-and-reports.md).

### Layer 10 — Usable reward expiry forecasts

Run this alongside the main financial sequence. Collect regular, promotional,
restricted-use and pending buckets, qualifying activity and membership state.
Version the applicable terms with evidence and effective dates. Keep
provider-displayed expiry separate from calculated expiry, and preserve unknown
activity classification or rules.

Exchange offers are not part of this work: the owner decided on 2026-12-25 03:44
UTC that an agent looks a rate up when one is needed
([rewards](rewards.md#seeded-exchange-offers)).

**Done when:** actual holdings show near-term expiry and unknown expiry
separately, on the page and to an agent.

Contract: [rewards](rewards.md).

### Layers 12 + 14 — Lots, cost basis and P&L

[Phase 6](#phase-6--lots-cost-basis-and-pl) ended on 2026-12-26 with less than
this section describes, by the owner's decision. What it leaves out stays here
as the contract of a later step, if the owner asks for one.

Implement acquisition and disposal history, additional purchases, partial
sales, transfers, fees and supported corporate actions such as splits. Carry
cost across owned accounts; an absent acquisition history is unknown cost,
never zero.

Allocate cost to disposals under a selected method, calculate realized and
remaining unrealized P&L, then separate market change, FX, income and fees.
Investment-analysis cost/P&L and tax recognition use shared events but distinct,
explicit purposes and policies.

**Done when:** a disposal can be traced to its acquisitions, quantity, allocated
cost, fees, FX and gain/loss; period results distinguish external cash flows
from investment performance. Missing cost history prevents an exact result.

Contract: [calculation policies and reports](calculation-and-reports.md).

### Layer 15 — Tax outputs (dropped)

Kogane does not calculate tax
([no tax calculation](calculation-and-reports.md#no-tax-calculation)). It
provides the numbers that do not depend on a taxpayer's premises, and an agent
reads them over MCP.

### Layer 16 and product UI — Deliver with every stage

Use the same application services and results for UI and AI/MCP. Match review
comes with reconciliation; valuation explanation comes with valuation; expiry
comes with rewards. Do not build separate AI arithmetic.
AI mappings/classifications remain proposals with evidence and model/version
information, and humans can correct them.

Before granting a real agent access, verify authorization across queries,
evidence, explanations, proposals and their human confirmation paths, including
scope restrictions. This is the entry gate to agent use, not a substitute for
the financial work above.

**Done for each feature when:** the supported flow can begin in UI or MCP and
reach its result, evidence, missing-input explanation and applicable correction
or confirmation. A stored row or HTTP 200 alone is insufficient.

Contracts: [agent API](agent-api.md), [operations API](ops-api.md),
[frontend](frontend.md), [website data boundaries](website-data-boundaries.md).

## Completed infrastructure guard — Rollback compatibility

The trusted [deployment workflow](../.github/workflows/_deploy-workers.yml)
checks the production compatibility floor, introduced by #207 and now at #2335,
before target code is checked out, production credentials are used or a Worker
is uploaded. It applies both to releases and to every rollback subset. An
ancestor predating the CORE/ingestion, public-demo or release-candidate
retirement cannot pass by carrying its own older workflow;
[guard tests](../mise-tasks/_lib/rollback-floor.test.ts) cover the floor,
compatible descendants and incompatible targets.

This guard is implemented. Future incompatible resource retirements must
advance the floor and its tests. A code rollback still does not undo database
migrations, stored evidence or recorded decisions
([rollout](rollout.md), [legacy retirement](legacy-retirement.md)).

## Historical MVP boundary

The original MVP was capture → raw evidence → typed observations, with an
operator evidence browser. It intentionally excluded financial analysis and
product UI. That boundary describes the initial delivery, not the remaining
scope of Kogane. The evidence-before-schema principle still applies when
onboarding a new source, but repeating the initial infrastructure build is not
the next roadmap objective.
