# Architecture decision records

ADRs preserve the context, options, decision and consequences at adoption time.
Their original status/date and wording remain history; they are not current
release instructions. A changed choice needs an amendment or superseding ADR
and an update to the maintained reference. Conditional "accepted upon merge"
status means acceptance follows that record's merge, not that all later
verification/open risks are complete.

A merge date in a status line ("merged DATE in #N", "accepted DATE") is the UTC
date of the merge. Dates written up to about 2026-10-10 may instead be the JST
date, one day after the UTC date; those status lines stay as written (owner
decision in [#1631](https://github.com/risu729/kogane/issues/1631)).

Use [current status](../current-status.md), [design](../design.md),
[rollout controls](../rollout.md) and the [documentation index](../README.md)
for current behavior.

- [ADR 0001: Keep A/B/C/D as provenance, add independent domain axes](0001-domain-axes.md)
  — amendments 2026-11-18 (accepted, #1420): `same` bundles candidates as an
  equivalence, in any input order; 2026-11-20 (accepted 2026-12-04, #1497): two
  references of one account entity are not declared disjoint
  (`distinct-identified-accounts-v3`); 2026-12-01 (accepted, #1599): a
  release-override removes the manual decision and writes no mapping; the next
  identity run that plans the subject applies the rule, and no UI or MCP text
  says the release re-applies it; 2026-12-11 (accepted, owner, #1929): a
  recorded rule may link a pending purchase to its posted twin on equal facts
  (INV07); 2026-12-12 (accepted, #1965): rule
  `card-settlement-auto-v1` accepts card settlements an owner setting covers
- [ADR 0002: Recognise card purchases per provider row, one live holder per key](0002-card-purchase-recognition.md)
  — accepted; amendment 2026-11-21 (accepted, #1559): a merged event is retired
  by its posted row; amendment 2026-12-11 (accepted, owner, #1929): rule
  `card-purchase-pending-link-v1` links a retired pending purchase to its one
  posted twin (same card, usage date, exact amount and folded merchant)
- [ADR 0003: Relative period labels are evidence; the month is derived afterwards](0003-relative-period-labels.md)
- [ADR 0004: Accept only the payment-type shapes production evidence shows](0004-payment-type-shapes-from-evidence.md)
  — accepted; amendment 2026-11-07 (accepted): closed reasons for unrecognised
  rows and `refundsAllocated: false` on the purchases read and
  `kogane.purchases.explain`
- [ADR 0005: Decide the MyJCB statement state from the page, not export links](0005-myjcb-statement-state-from-page.md)
- [ADR 0006: Keep the reconciliation lane to provider identifiers and the matching window](0006-reconciliation-lane-scope.md)
- [ADR 0007: Key MyJCB confirmed statements by the payment month the page names](0007-myjcb-statement-identity.md)
- [ADR 0008: Run 28 repair jobs and 40 identity runs a tick, with the D1 call risk documented](0008-repair-lane-throughput.md)
- [ADR 0009: Lane tick records are bounded operational state](0009-lane-tick-records.md)
  — accepted; amended 2026-11-06 (#947): the settlement sweep counts its
  unmatched statements; amended 2026-11-07 (accepted, #1029): refund and zero
  totals get their own code
- [ADR 0010: Bound terminal registration by a per-invocation operation budget](0010-terminal-registration-budget.md)
- [ADR 0011: Resolve settlement ownership through keyed CTEs, keep the 0044 views as the contract](0011-keyed-ownership-ctes.md)
- [ADR 0012: Map Mizuho ordinary deposits under identity policy version 2](0012-mizuho-identity-policy-v2.md)
  — amendment 2026-12-01 (accepted, #1599): each rule mapping revision records
  its plan's role (`account_mapping_roles`, migration 0117), and the
  ownership-declaration check reads the current mapping's role and status
  instead of the entity's
- [ADR 0013: Give agents card purchases through a separate read-only tool](0013-agent-card-purchase-read.md)
  — accepted; amended by ADR 0063; next-page amendment 2026-11-08 accepted
  (#1173)
- [ADR 0014: A shared-R2 collector's producer is `collector-<collector id>`](0014-collector-producer-ids.md)
- [ADR 0015: Source authority v2 names CORE source ids](0015-source-authority-v2.md)
- [ADR 0016: Key MyJCB pending statements by payment month, current while their position shows them](0016-myjcb-pending-statement-slots.md)
- [ADR 0017: Add card purchase review command kinds with one rebuild, not relation markers](0017-card-purchase-review-commands.md)
- [ADR 0018: SBI Shinsei as the second bank debit adapter of card settlement review](0018-sbi-shinsei-bank-debit-adapter.md)
- [ADR 0019: Reported state on a date from the latest complete capture before it](0019-dated-reported-state.md)
  — accepted; agent read `kogane.reported-state.read` (amendment
  2026-11-06, #953); request rules amendment 2026-11-08 accepted (#1173);
  account entries per resolved account amendment 2026-11-18 accepted (#1399);
  statements-before-window amendment 2026-11-18 accepted (#1404): the statements
  the payable window leaves out are counted per source and reason, and per
  source, resolved account and reason in the manifest; the reads built on the
  dated state skip the count; released as `reported-state-v3`, after v2; context
  amendment 2026-11-19 accepted (#1445; `reported-state-v2`: the manifest pins
  filters, row identities and review decisions); scheduled payments amendment
  2026-11-21 accepted (#1495; `reported-state-v4`: the newest published MyJCB
  skip-payment page before the cutoff is listed beside the payables, never
  added); known net amendment 2026-12-24 (`reported-state-v5`: yen deposits
  minus the card bills still to be debited, with what it leaves out by reason;
  not a net worth)
- [ADR 0020: Prices are provider observations promoted by a closed rule list](0020-price-promotion-by-rule.md)
- [ADR 0021: Collectors state the registration contract; the Processor's refusals stay](0021-collector-registration-contract.md)
- [ADR 0022: Give registered shared-R2 artifacts their parser dataset](0022-registration-artifact-datasets.md)
- [ADR 0023: Do not trust a card binding for collector-vpass runs until the collector writes one](0023-vpass-collector-card-binding.md)
- [ADR 0024: The collection scan does not spend registrations on terminals already judged](0024-collection-scan-judged-terminals.md)
  — amendment 2026-12-24 (accepted): an oversized terminal is hashed once
  per stored object, and over 64 MiB it is recorded under a digest of its size
  and etag
- [ADR 0025: The MyJCB metadata extractor reads both manifest shapes](0025-myjcb-shared-manifest-metadata.md)
- [ADR 0026: A collector's unit coverage is a claim about what the run set out to collect](0026-collector-unit-coverage.md)
- [ADR 0027: The MoneyForward collector derives the account identity the parser requires](0027-moneyforward-collector-account-identity.md)
- [ADR 0028: The SBI Shinsei parsers accept the shapes the stored captures carry, with the unknowns kept as reasons](0028-sbi-shinsei-observed-capture-shapes.md)
- [ADR 0029: Data classification for central storage; Vpass and MoneyForward identities derived without a secret](0029-data-classification-and-unkeyed-identity.md)
- [ADR 0030: A one-time identity-value rewrite from importer-era to collector-era account identities (first decided as a crosswalk)](0030-identity-crosswalk.md)
- [ADR 0031: The owner's SBI Shinsei stage category, as the same run states it, selects the FX board tier](0031-sbi-shinsei-stage-category-fx-tier.md)
- [ADR 0032: The card provider's stated debit account is settlement evidence, proposed and never accepted by rule](0032-provider-stated-debit-accounts.md)
  — amendment 2026-12-11 (accepted, owner, #1932): only accounts in the card's
  issuing currency are compared (policy v4)
- [ADR 0033: Avoid repeated historical reads in processor maintenance](0033-processor-unchanged-read-cost.md)
- [ADR 0034: Account evidence before automatic card settlement](0034-card-settlement-automation-prerequisites.md)
  — amendment 2026-12-12 (accepted, #1965): the acceptance lane
  is `card_settlement_auto`, rule `card-settlement-auto-v1` (ADR 0139)
- [ADR 0035: Bound identity view expansion and skip unchanged reward capture](0035-identity-reward-read-cost.md)
- [ADR 0036: Observe covered D1 costs and failures per Processor lane](0036-lane-cost-observability.md)
- [ADR 0037: Admit reconciliation pages by evidence and reuse clean purchase retirement checks](0037-reconciliation-purchase-cost.md)
- [ADR 0038: Isolate complete hosted verification while sharing preparation](0038-shared-verification-preparation.md)
- [ADR 0039: Alarm scheduling and public maintenance rules](0039-alarm-schedule-management.md)
  — accepted; amended by ADR 0063 and ADR 0085; amendment 2026-12-24
  (proposed): a daily job may have further runs
- [ADR 0040: Deploy compatible Workers through prebuilt cf versions](0040-compatible-cf-version-deployment.md)
  — accepted; amendment 2026-11-13 (accepted, #1341): every non-Container cf
  Worker moves to `cf deploy` in three phases, with script-settings readback;
  all three phases shipped (#1371, #1378, #1381)
- [ADR 0041: Separate maintained documentation from historical records](0041-documentation-scope.md)
- [ADR 0042: PRESTIA bank snapshots and non-additive provider measures](0042-prestia-bank-worker.md)
  — accepted; production verification pending; amendment 2026-12-10 (accepted,
  #1883): each savings account's last 180 days of activity, one unit per account
- [ADR 0043: Deploy the remaining Container Workers through cf](0043-cf-container-deployment.md)
  — accepted; amendment 2026-12-24 (proposed, owner, #1977): each collector
  moves to a Durable Object-managed application
- [ADR 0044: SMBC backfill continuation publication](0044-smbc-resume-publication.md)
  — accepted
- [ADR 0045: Collection quality is a per-request read of stored stage states, in closed codes](0045-collection-quality-read.md)
  — accepted; amended 2026-11-07: `kogane.collection-quality.read` under
  `evidence.read`; the per-account view is ADR 0088; amendment 2026-11-08:
  `collection-freshness-v1` ages and states per source and cell; amendment
  2026-11-19 (accepted, #1451): `view: status`, one line per configured job with
  the recovered rule; amendment 2026-12-25 (accepted, #2266): its default answer
  is a summary in pages of at most 8 KB, `detail: full` the whole
- [ADR 0046: Maintenance windows as a separately granted agent capability](0046-agent-maintenance-windows.md)
  — accepted; amended 2026-10-09 by ADR 0063 (the revision is a delegated
  operation, executable since #660; since ADR 0084 by any MCP client Access
  admits, over every schedule)
- [ADR 0047: Connect MCP clients through Cloudflare Access Managed OAuth, as an agent-only principal](0047-mcp-client-connection.md)
  — accepted; the grant table removed by ADR 0084 (any MCP client the MCP Access
  application admits reads the whole store); a client connection is not asserted
- [ADR 0048: Run an accepted collection or session refresh once through the named collector RPC](0048-operation-collector-dispatch.md)
  — accepted; production dispatch verified 2026-11-08; amended 2026-11-07
  (`projected` derived from the READ pointer, accepted); 2026-11-07 amendment
  (依頼の経過 page) accepted; amended 2026-11-08 (a collection past 100 runs
  answers `run_ids_over_limit`, accepted); amended 2026-11-08 (five connections
  enabled and verified in production, accepted); amended 2026-11-08 (St George
  and SBI VC enabled, accepted); amendment 2026-12-11 (accepted): the
  per-connection list is removed and every connection dispatches
- [ADR 0049: Keep the displayed and the computed reward expiry apart, each with its basis](0049-reward-expiry-basis.md)
  — accepted; offer simulation amended 2026-11-06 (#937): offer-set bound,
  caller-named version, reported search stops; goal-search clock on the
  Asia/Tokyo day amended 2026-11-18 (accepted, #1418); expiry read deadline
  window (`from`, `before`) and `detail: summary` amended 2026-11-19
  (accepted, #1460); an unreadable deadline calendar computes no expiry, amended
  2026-11-21 (accepted, #1520); an instant counts on the rule's deadline
  calendar, amended 2026-11-23 (accepted, #1654); the READ projection evaluates
  on the rule's calendar day (the Tokyo day), withholds offers whose terms
  cannot be read and bounds the membership capture, amended 2026-12-01
  (accepted, #1763)
- [ADR 0050: Re-survey official maintenance pages as proposals an operator accepts](0050-maintenance-survey-proposals.md)
  — superseded by its amendment 2026-12-24 (accepted, owner, #561): the lane is
  removed, and an agent re-reads the pages on the 1st and the 15th of each month
- [ADR 0051: A pure lot engine over a provisional input contract](0051-provisional-lot-engine.md)
  — accepted; its adapter is ADR 0059
- [ADR 0052: Reconstructed state is a pure fold over a provisional adopted-event input, compared with reported snapshots](0052-reconstructed-state-fold.md)
  — accepted; amended by ADR 0058
- [ADR 0053: A closed transaction-family registry states which families have an event writer and why the others do not](0053-transaction-family-registry.md)
  — accepted
- [ADR 0054: One consumption guard for every economic writer: claims, seals and a commit log](0054-economic-consumption-guard.md)
  — accepted
- [ADR 0055: Propose cross-identifier instrument candidates from stored identifier facts; adopt only through a person's mapping](0055-instrument-candidates.md)
  — accepted; route, page and agent read amended 2026-10-09
- [ADR 0056: Price and FX selection at an as-of under an explicit, versioned policy](0056-as-of-price-fx-selection.md)
  — accepted; policy values are open questions
- [ADR 0057: Own-transfer proposals under an explicit policy, and planners that stay unregistered behind the production gate](0057-own-transfer-proposals.md)
  — accepted; no policy, no lane, planners unregistered
- [ADR 0058: A knowledge selector reads adopted events at a commit-log cut, and a B adapter feeds the reconstruction fold](0058-knowledge-selector-and-reconstruction-adapter.md)
  — accepted; served by `GET /api/v2/reconstructed-state`,
  `kogane.reconstructed-state.read` and `/reconstruction` (amendment 2026-10-09)
- [ADR 0059: A C adapter maps selected revisions to lot inputs, and answers unsupported until a securities writer exists](0059-lot-adapter-from-selected-revisions.md)
  — accepted; holds the trades of ADR 0157, no route
- [ADR 0060: Resume verification of an exact published Container](0060-container-publication-checkpoint.md)
  — accepted (merged in #602)
- [ADR 0063: The AI is a delegated operation path: a verified MCP principal the owner names may apply operations within capability, scope, confirmation and audit](0063-delegated-ai-operation-path.md)
  — accepted; delegated execution implemented (#660); the `MCP_DELEGATIONS`
  declaration, roles, the delegation-status page and `AGENT_API_GRANTS`
  superseded by ADR 0084; a requested replay publishes (amendment 2026-12-25)
- [ADR 0064: One append-only audit record per operation, for the human UI and the AI alike, referencing the existing logs](0064-common-audit-log.md)
  — accepted; CORE 0075; `alarm` and `lane` writers (S7) and the operator's
  `監査ログ` page (S8) amended 2026-11-06
- [ADR 0065: Collect native coverage by runtime, without a fabricated repository total](0065-native-test-coverage.md)
  — accepted; native measurements, no numerical threshold
- [ADR 0067: Current economic-row evidence readiness before event writers](0067-economic-row-readiness.md)
  — accepted; read-only diagnostic, served over HTTP and MCP to a whole-store
  `records.read` grant (S0b amendment, #995); no writer activation
- [ADR 0068: Preserve provider expiry subsets apart from reward holdings](0068-provider-reward-expiry-subsets.md)
  — accepted. The 2026-12-21 amendment (proposed) lists observed J-POINT
  acquisition lot months separately in the expiry read.
- [ADR 0069: Retire collector-local public admin bearer entrypoints in bounded slices](0069-collector-admin-retirement.md)
  — accepted
- [ADR 0070: Validate observed SBI Shinsei history offline before enabling acquisition](0070-sbi-shinsei-observed-history-boundary.md)
  — accepted; offline-only request and capture inspection, no history
  acquisition or publication
- [ADR 0071: Let Renovate own dependency auto-merge](0071-remove-custom-automerge.md)
  — accepted; the custom merge workflow is removed
- [ADR 0072: List and re-display fixed report artifacts in the web UI](0072-report-artifact-pages.md)
  — accepted; catalogue route, `reportArtifacts` capability and read-only
  評価レポート pages; amended 2026-11-06 (#942): export link, no agent report
  read yet; amended 2026-11-07: `kogane.reports.read` (list, detail,
  explanation; restricted and unavailable reports refused; no export); amendment
  2026-11-18 (accepted, #1422): a report cut at its row bound is not complete;
  amendment 2026-11-19 (accepted, #1453): the input manifest
  (`report-inputs-v2`) names the price selection, rule list, valuation and build
  releases and the row-bound cut, so a later build or a grown scope never reuses
  a stored body; amendment 2026-11-21 (accepted, #1519): a decimal with more
  places than its unit holds is shown with its integer digits grouped, not
  verbatim; amendment 2026-11-21 (accepted, #1541): the report job checks its
  position pages are one cut, reads again once when not, and otherwise refuses
  `snapshot_changed`; amendment 2026-11-21 (accepted, #1513): a cached
  explanation that is not JSON is `503 report_explanation_invalid`, not the
  store's `catalogue_read_failed`
- [ADR 0073: Count each source's instrument identifiers by their candidate state, in a read beside the account coverage](0073-instrument-coverage-per-source.md)
  — accepted; `GET /api/identity/instrument-coverage`, the `銘柄の整理状況`
  panel and (amendment 2026-11-06) the agent read `kogane.instruments.coverage`
- [ADR 0074: A pure planner states multi-debit allocations of a card statement and answers unsupported for partial payments and excesses](0074-card-statement-allocation-planner.md)
  — accepted; no writer; amended 2026-11-07: one read-only caller on the
  `カード照合` page and `kogane.card-settlements.unmatched` under a display
  policy; amended 2026-11-07 (accepted): each statement lists at most the first
  50 allocations with `allocationCount` and `allocationsTruncated` (release
  `card-statement-allocation-v2`); amendment 2026-11-19 (accepted, #1434): a
  statement total that is not exact is a quantity with its status and reason,
  never `null`; amendment 2026-11-21 (accepted, #1534): a null due date carries
  `paymentDateReason`, recorded in ADR 0114; amendment 2026-12-01 (accepted): a
  refused debit competes across statements, so a statement whose candidate
  shares a debit with another statement's sum that a dateless or duplicate debit
  completes is `needs_review` (`debit_in_other_statement_allocation`), and
  allocations of one size are ordered by member ref ids one by one (release
  `card-statement-allocation-v3`)
- [ADR 0075: Reported holdings change between two dates, per provider holding key, never totalled](0075-reported-holdings-change-between-dates.md)
  — accepted; an application query, served by a route, a wire contract and a
  panel of the `/state` page (2026-11-06 amendment); amended 2026-11-07:
  `kogane.reported-holdings-change.read`; amendment 2026-11-18
  (accepted, #1388): the page's source and account filters; amendment 2026-11-19
  (accepted, #1459): `detail` (`summary` by default: changed lines only,
  unchanged ones counted, paged by a cursor bound to the comparison; `full`
  unchanged and asked for by the page)
- [ADR 0076: Classify SBI Shinsei's FX board and stage references as non-account statements under identity policy version 2](0076-sbi-shinsei-non-account-identity.md)
  — accepted; the sweep re-identifies SBI Shinsei parses append-only after
  deployment
- [ADR 0077: Propose aggregator-to-direct account containment from confirmed connection reviews; never propose the same account without leaf evidence](0077-account-connection-candidates.md)
  — accepted; read, route, agent tool and page; decisions through
  `relation.accept` / `relation.reject`; amendments 2026-11-08: a later proposal
  never replaces a pair's decision (accepted), a pair plan pins every reference
  of the pair (accepted), and (accepted) one source account's correction history
  on the page and as `kogane.accounts.history`
- [ADR 0078: Refuse another site's Origin on the command and operations routes](0078-own-origin-state-changing-routes.md)
  — accepted; the agent paths' own-origin rule on every command and operations
  POST
- [ADR 0079: Index pending parse runs so the sweep's maintenance reads only them](0079-pending-parse-run-index.md)
  — accepted; additive partial index, migration 0083
- [ADR 0080: A change planned again after its plan expired is a renewal with its own id](0080-renew-expired-change-plans.md)
  — accepted; `createPlan` renews by lifetime-long window, `simulate` re-derives
  the id
- [ADR 0081: Every operation the web UI offers is also an MCP operation, served by the same application service](0081-ui-parity-through-mcp.md)
  — accepted; two screen-only `ui` entries and some read pages still lack MCP
  tools (the six `ops.*` tools are served to every MCP client since ADR 0084),
  all MCP-path SQL is in packages (import-graph guard test); catalogue and
  read-route guard tests with allow-listed gaps (`ui-mcp-parity.test.ts`); point
  3 amended by ADR 0084; amended 2026-11-07: raw evidence bytes over MCP
  (`kogane.evidence.raw.read`, `evidence.read`, up to 1 MiB); amended
  2026-11-08: no card settlement page offers a next page its row budget refuses
  (`nextPage`); amended 2026-11-18 (accepted, #1402): a store failure inside a
  read tool's read is its route's `503 catalogue_read_failed`, answered as the
  tool's result (`catalogueTool`); amendment 2026-11-20 (accepted, #1493):
  `kogane.events.read`'s activity list takes `since`, `before`, `account` and
  `source`, a filtered page walks at most 5,000 live revisions from a keyset
  cursor bound to the filters, and the unfiltered list is the shipped one byte
  for byte; amended 2026-11-21 (accepted, #1505): `kogane.explain` reads the
  observation detail route's organization (`organizedExplainReader`), so a
  served graph has its adopted-claim and identity-decision levels; its
  `contextId` pins no mapping revision, and each mapping ref names the revision
  it read; amendment 2026-12-05: `catalogue` asks an overloaded store again and
  logs each failed read as one closed line (`errorName`, `errorKind`,
  `attempts`); amendment 2026-12-25 (accepted): it asks once more, after 2 to
  3 s, not twice
- [ADR 0082: An account with no recorded owner is the owner's, recorded per account as an owner-default ownership decision](0082-owner-default-ownership.md)
  — accepted; a closed marker on the existing ownership review, no read-time
  default; amendment 2026-11-18 (accepted, #1398): the card-ownership page plans
  the default
- [ADR 0083: Release the Vpass collector's statement pages under `terminal-registration-v3`; only a successful card run is parsed](0083-release-vpass-collector-statement-pages.md)
  — accepted; ends ADR 0022's Vpass withholding
- [ADR 0084: Every MCP client Access verifies acts with the UI's authority; MCP_DELEGATIONS and AGENT_API_GRANTS are removed](0084-mcp-operator-authority-without-delegation.md)
  — accepted; supersedes ADR 0063's declaration, roles and delegation-status
  page, and ADR 0047's grant table
- [ADR 0085: A collection execution lease proves its holder alive; the Processor frees a lease whose holder went silent](0085-collection-lease-heartbeat.md)
  — accepted; heartbeat (CORE 0082), 13-minute self-stop, `alarm.lease.expire`
  on every `processor-tick`; amendments 2026-12-24: (accepted, #2178) the
  operator's release is refused while the heartbeat is fresh; (accepted, #2179)
  a container belongs to one run; (accepted, #2181) a reservation repair cannot
  stop a running collection
- [ADR 0086: Operations requests are read and listed whole-store, newest first, through the indexes of migration 0040, on the route and over MCP](0086-operator-operations-list.md)
  — accepted; `GET /api/ops/v1/operations` and `kogane.ops.operation.list` over
  `listOperations`, the single-operation read whole-store too (owner, 2026-11-08
  04:21 UTC), no migration; the 2026-11-18 amendment (accepted, #1409) adds the
  read-only 依頼の一覧 page at `/operations` over the same route, and a second
  2026-11-18 amendment (accepted, #1417) lists each request with the status its
  record reads, beside `storedStatus`, which the `status` filter matches
- [ADR 0087: A checked-in catalogue of the data types each provider offers makes uncollected data visible](0087-provider-data-type-catalogue.md)
  — accepted; `provider-data-types-v1` per collected source in the
  collection-quality summary, page and MCP read
- [ADR 0088: Regroup one source's collection quality cells by the accounts their captures' observations name](0088-collection-quality-per-account.md)
  — accepted; `GET /api/collection-quality/<sourceId>/accounts`, the `口座ごと`
  view and `view: "accounts"` on `kogane.collection-quality.read`, through the
  routes' one reader (ADR 0081); the cell page's SQL is unchanged byte for byte;
  no migration; amendment 2026-11-08 (accepted): `collection-freshness-v1` per
  account, data type and period
- [ADR 0089: Classify the MyJCB J-POINT total under identity policy 2, for J-POINT captures only](0089-myjcb-jpoint-identity.md)
  — accepted; `reward-account` / `provider-local`, re-identifies J-POINT
  captures only so the statement root's mapping id stays
- [ADR 0090: A statement's ready candidate leads the grouped card settlement list however old it is](0090-ready-lead-beyond-newest-candidates.md)
  — accepted; the five newest stay judged, a statement they do not decide
  searches up to 200 older candidates for the newest ready one and says when it
  stopped short (`leadSearch`)
- [ADR 0091: A query cursor is bound to its context's pinned inputs, not to the request's clock](0091-query-cursor-paging-basis.md)
  — accepted; `financial.query`'s next page is read on a later request
  (`basisRef` in place of `contextId`), and `no_rows_in_scope` is named only for
  a source read to its end; amendment 2026-11-21 (accepted, #1555): an empty
  `holdings` or `coverage` scope is `partial` with `no_measures_in_scope` or
  `no_artifacts_collected`, never a complete empty answer; amendment 2026-11-21
  (accepted, #1556): an `activity` window names each source with rows whose
  `as_of` starts with no calendar date as `undated_rows_excluded`; publication
  marker amendment 2026-11-21 accepted (#1502; `financial-context-v2`: the
  marker also moves with an activation, a rollback, a run exclusion or a dataset
  policy update)
- [ADR 0092: Sony Bank deposit history uses only the official CSV in current transactions](0092-sony-history-csv-only.md)
  — accepted; JSON remains evidence and balances, collector CSV row count must
  match JSON `countCnt`, missing or incomplete CSV fails with a closed terminal
  code; amendment 2026-11-18 (accepted, #1425): a refused window ends the core
  run `partial`, keeping the balance (and the month window when the retained
  range was refused), still unparsed
- [ADR 0093: Treat listed direct deposit readings at different banks as disjoint](0093-direct-bank-deposit-disjointness.md)
  — accepted; registry-backed deposit allow-list for SBI Shinsei, SMBC and
  Mizuho, no identity re-run; amendment 2026-12-04 (accepted, #1801 and the part
  B PR): a subject identity has not organized is not listed apart within its
  source (`distinct-identified-accounts-v4`); the balance projection waits up to
  six hours, from the oldest unorganized publication, for identity before it
  builds (`input_identity_pending`)
- [ADR 0094: Keep observed SBI foreign unit-price precision as an exact decimal](0094-sbi-foreign-unit-price-precision.md)
  — accepted; exact unit prices, unchanged settlement minor-unit checks and
  transaction identity, closed replay diagnostics; amendment 2026-12-01
  (accepted, #1603): the external id is built from the trade's own fields, not
  the security's name, RIC or listing status; amendment 2026-12-24 (accepted):
  the USD cash balance is the current business day's row, and the two metrics
  SBI leaves blank are field gaps, not a partial capture
- [ADR 0095: SBI Shinsei selected-period savings history](0095-sbi-shinsei-selected-period-history.md)
  — accepted; whole-retention account units, request-bound empty claims and
  shared transaction identity
- [ADR 0096: Walk SBI's retained execution history in every normal collection](0096-sbi-scheduled-execution-history.md)
  — accepted; disjoint windows, provider-based foreign cutoff, per-window
  evidence and registration v4, no persisted progress
- [ADR 0097: SBI Shinsei monthly reports are immutable documents with metadata-only coverage](0097-sbi-shinsei-monthly-report-evidence.md)
  — accepted; every offered month not yet registered plus the newest one,
  validated PDF bytes kept private, one document unit per month
- [ADR 0098: Preserve SBI weekly asset history and select one revision per point](0098-sbi-weekly-asset-history.md)
  — accepted; observed all-period GET, exact raw capture and bounded year
  shards, conditional category membership, registration v5, production per-point
  revision selection
- [ADR 0099: Sony Bank scheduled collection includes all retained deposit history](0099-sony-retained-history.md)
  — accepted; omitted start, explicit end, CSV-only publication and monthly
  evidence retained; amendment 2026-11-18 (accepted, #1425): a mid-core failure
  keeps the finished steps' artifacts as an unparsed `partial` run with
  `coreSteps` in its manifest and a step code
- [ADR 0100: Sony annual realised gains and delivered PDF evidence](0100-sony-realised-gains-documents.md)
  — accepted; year-scoped annual summaries and private PDF evidence, separate
  terminal runs
- [ADR 0101: Read observed MyJCB debit statement rows separately from credit payments](0101-myjcb-debit-statements.md)
  — accepted; desktop ordinary/difference rows and separate known-empty other
  statements, all offered periods daily, registration v6 and independent unit
  eligibility, card switching deferred; amended 2026-12-10: a period's
  original CSV and PDF are kept unparsed with no dataset
- [ADR 0102: Preserve retained SBI cash history with checked page coverage](0102-sbi-retained-cash-history.md)
  — accepted; observed retained yen paging and USD statement, exact raw pages
  and exhaustive lineage, control totals, occurrence identities, registration
  v7, unobserved foreign continuation fails closed
- [ADR 0103: MoneyForward detail-page reported measures](0103-moneyforward-detail-measures.md)
  — accepted; a parser over the stored detail pages, the bank's root aggregate
  and one point quantity and value, all non-additive, unavailable amounts stay
  diagnostics
- [ADR 0104: Walk retained Mobile Suica history with inclusive date overlap](0104-mobile-suica-retained-history.md)
  — accepted; capped pages re-request their oldest date and prove the overlap,
  bounded whole-history runs, unchanged transaction identity
- [ADR 0105: Preserve Vpass credit snapshots as overlapping provider reports](0105-vpass-reported-credit-snapshots.md)
  — accepted; independent daily card snapshots, explicit thousand-yen precision
  and exact revolving yen, shared non-additive metrics, registration v8
- [ADR 0106: Preserve reported SBI payments and sales as complete retained containers](0106-sbi-reported-income-and-gains.md)
  — accepted; observed JPY/USD payments and domestic sales, exact raw numeric
  tokens, checked full-retention counts, complete-container current membership
  and registration v9; amendment 2026-12-24 (accepted): a history over 30
  rows is read page by page and checked against the stated totals
- [ADR 0107: MyJCB acquisition-month points and statement document boundary](0107-myjcb-point-history-and-document-boundary.md)
  — accepted; J-POINT history from the observed history pages, checked across
  its three tabs and the run's total, non-additive measures; amended 2026-11-12
  (#1320): observed credit statement CSV, PDF and OFX files are kept as original
  evidence, debit files stay unverified
- [ADR 0108: SBI delivered-document evidence and bounded continuation](0108-sbi-delivered-documents.md)
  — accepted; exact observed DOM/AST handoff, original single-PDF evidence,
  independent document units, round-robin progress and registration v11
- [ADR 0109: Isolate SBI supplementary completeness from core publication](0109-sbi-supplemental-unit-eligibility.md)
  — accepted; independent retained cash, income/gains and weekly units,
  preserved core refusal and legacy snapshot partition compatibility
- [ADR 0110: Keep the coherent Workers stack while the upstream CTE expansion regression is unresolved](0110-workers-cte-regression.md)
  — accepted; retired 2026-11-16: the fixed Workers stack (Wrangler 4.162.0,
  workerd 1.20261113.1) is on main; the release exclusions and the probe task
  are removed
- [ADR 0111: Accept requested V Point OTPs through a private durable owner offer](0111-fumi-vpoint-owner-offers.md)
  — accepted; private owner manifest/RPC, atomic challenge claims, durable
  receipts and legacy exclusion; production adoption remains separate;
  amendment 2026-12-11 (accepted, #1900): OTP mail reaches Kogane only through
  Fumi's offer and the acceptance window is four minutes (the email states
  five); amendment 2026-12-11 (accepted, #1922): the legacy `email()` OTP
  path is removed after the verified cutover; amendment 2027-01-02: all three
  Fumi receivers accept offers without digests, an attempt or a manifest pin
- [ADR 0112: Pin the branded Stable Chrome payload in collector images](0112-pinned-chrome-collector-builds.md)
  — accepted; signed official package provenance, bounded extraction, retained
  wrapper/channel paths and offline image validation without APT
- [ADR 0113: Map an SBI Securities code with no RIC, MIC or country as unresolved under identity policy 2, for foreign positions captures only](0113-sbi-scopeless-security-identity.md)
  — accepted; no shared `unknown-country` placeholder, a fetch-run-scoped
  `unresolved` identifier, re-identifies foreign positions captures only
- [ADR 0114: Answer each card's debit account from stated evidence first, then accepted settlements](0114-card-debit-account-answer.md)
  — accepted; per-card read over ADR 0032 evidence and accepted settlements,
  undecided candidates listed but never answering, one service for the
  カード照合 section and `kogane.card-settlements.debit-accounts`; amendment
  2026-11-18 (accepted, #1424): a statement total that is not exact is a
  quantity with its status and reason, never `null`; amendment 2026-11-19
  (accepted, #1456): the `upcoming` view answers each card's next bill, its
  debit account and whether the account's reported balance covers it; amendment
  2026-11-19 (accepted, #1438): a statement counts as settled by the acceptance
  guard's identity (statement key, or source, account and period), so a proposal
  of a card month already settled under another statement key is not listed;
  amendment 2026-11-21 (accepted, #1526): a line whose bills are in two units
  says `unit_mismatch`, not `bill_not_exact`; amendment 2026-11-21
  (accepted, #1534): a null due date or settlement debit date carries a closed
  reason (`paymentDateReason` `payment_date_absent` or `payment_date_invalid`,
  `debitDateReason` `debit_date_invalid`) on the card debit accounts and the
  statements without a candidate; amendment 2026-11-21 (accepted, #1522): a
  balance captured on a bill's own due date is not compared with it; amendment
  2026-11-23 (accepted, #1652): a card's earlier unsettled statement counts as a
  previous debit, so the `upcoming` view reads `unknown` with
  `balance_before_previous_debit` where it read `yes` or `no`; amendment
  2026-12-01 (accepted): a balance with no capture time or capture date is
  `balance_not_exact` instead of skipping the previous-debit check or failing
  the read, and each line compares the account's balance in its own unit;
  amendment 2026-12-24 (accepted, #1414): beside a balance too old to compare,
  the line shows the bank's total from MoneyForward (`institutionTotal`), which
  never decides `covers`; amendment 2026-12-26 (accepted, #2406): My
  Digital Connect cards have a next bill, the confirmed amount of the newest
  overview
- [ADR 0115: V Point Pay notification provenance: the parser checks the sender, the collector checks the recipient](0115-v-point-pay-email-sender-and-recipient-checks.md)
  — accepted; recipient compared only by the collector at receipt, recorded as a
  mailbox by the parser; provenance v2 records the stored message's From so the
  parser checks the sender in both delivery forms; amendment 2026-12-23
  (accepted, #2143): the notices come from Fumi's owner offer; amendment
  2026-12-25 (accepted): the `email()` handler and its Gmail forwarding are
  removed without waiting for the first offered notice
- [ADR 0116: Reconstruct a scope of up to 20 accounts in one answer, at one cut, never totalled](0116-reconstructed-state-account-scope.md)
  — accepted (#1392); `account` or `accounts` on the route, tool and page, one
  cut, one selector load, one dated read per date and one fold, the status and
  reasons of the scope, `reconstructed-state-query-v2`; changes ADR 0058's
  one-account request; amendment 2026-11-21 (accepted, #1498): the context id
  pins each account's mapped sources (`accountSources`,
  `reconstructed-state-query-v3`, INV09)
- [ADR 0117: Scope an SBI Securities foreign row with no account discriminator to its fetch run under identity policy 3, keeping the foreign cash history's reference](0117-sbi-foreign-account-discriminator-identity.md)
  — accepted (#1416); no custody or cash-balance row on the cash ledger's bare
  `sbi-securities:foreign` account, a fetch-run-scoped `unresolved` account,
  re-identifies foreign trade, positions and cash balances captures only
- [ADR 0118: Classify the SMBC AUD foreign ordinary deposit under identity policy 2, for AUD balance captures only; SBI income and gains stay unresolved](0118-smbc-aud-deposit-identity.md)
  — accepted; `deposit` / `provider-local` with its own label, keyed as before,
  AUD balance captures re-identified only; SBI `accountType` maps to no
  established scope
- [ADR 0119: A snapshot read's cursor continues at another offered page size](0119-cursor-page-size.md)
  — accepted (#1446); the balance and reward READ routes (and
  `kogane.balances.read`, `kogane.rewards.read`) accept a cursor issued at
  another offered `limit`, so a client may change the page size mid-walk;
  another route, filter or read mode is still `cursor_mismatch`
- [ADR 0120: One readable label per account, and a per-account identity list](0120-readable-account-labels.md)
  — accepted (#1473); read-time entity label from a reviewed aggregator
  connection or the newest Vpass credit capture's card name, manual labels kept,
  `kogane.identity.read` `account-list`, credit-snapshot reader 1.1.0
- [ADR 0123: The balance, schedule and collection quality reads answer a summary by default, and a refused cursor names what must repeat](0123-summary-detail-for-large-reads.md)
  — accepted (#1458); `detail: summary | full` on `kogane.balances.read`,
  `kogane.schedules.read`, `kogane.collection-quality.read` and their routes,
  `summary` the default and the web UI asking for `full`; each summary shaped
  from its full answer by one shared function; balance page sizes 10–500
  (summary default 10); `cursor_mismatch` carries `mustMatch`; amendment
  2026-11-19 (accepted, #1471): `kogane.store.read` `{page: overview}`
  (`GET /api/overview`) and `kogane.schedules.maintenance.read` take `detail`
  too, the overview summary collapsing its run windows by status and the
  maintenance summary paged 16 lines a page; amendment 2026-11-20
  (accepted, #1483): the overview summary's tool answer is held to 8,192 bytes
  by trimming sources, then per-line codes, then lines into their counts
  (`sourcesOmitted`, `budget.trimmed`), and refused with
  `413 result_limit_exceeded` and `retryWith: {detail: "full"}` when its counts
  and status lines alone pass it; amendment 2026-11-20 (accepted, #1486): the
  collection quality account view (`view: "accounts"`) takes `detail` too, its
  summary one line per account and per unit of unattributed cells, paged by
  `offset`, each page held to 8 KB by measuring the tool's answer; amendment
  2026-11-20 (accepted, #1487): `kogane.balances.read` `collection: cash`
  (`GET /api/v2/balances/cash`), cash per account and per bank in one call: one
  line per account entity with its ADR 0120 label, exact subtotals per unit and
  per source, the known-assets metrics as the closed cash list and everything
  else under a closed reason, two adopted amounts of one account never added;
  amendment 2026-11-20 (accepted, #1488): `kogane.observations.list`
  `{kind: balances}` (`GET /api/balances`) takes `detail` too, its summary the
  first latest and history lines in turn, up to 10 of each, with refs into
  page-local accounts and metrics, each page's `data` held to 7,680 bytes,
  `coverage.next` the one next-page hint, and a first line over the budget
  refused with `413 result_limit_exceeded` and `retryWith: {detail: "full"}`;
  amendment 2026-11-21 (accepted, #1524): the collection quality summary without
  a source takes `offset` and pages its source lines, and every page of it and
  of a source's cell summary is held to 8,192 bytes by the account view's rule
  (up to 20 lines, ending before the line that would pass the bytes,
  `413 result_limit_exceeded` for a line that cannot fit); amendment 2026-12-01
  (accepted): the latest summary lines' `adoption:`/`freshness:` reasons, the
  full latest rows' reason codes and the `dataCoverage` reasons of the latest,
  history and cash pages are closed lists in `api-contract.ts`, pinned to the
  projection's producers, and the validator refuses any other code
- [ADR 0125: Answer card spending per card in one compact read (`view: cards`)](0125-card-purchases-per-card-view.md)
  — accepted (#1449); a view of `kogane.purchases.explain` and its operator
  route over the page's own selection, per card figures, statements and
  settlement status for one statement period or usage month, under 8 KB for ten
  cards; amended by `view: lines` (accepted, #1455: one month's purchases as
  compact lines, optionally of one account, by date or by exact amount, keyset
  pages under 8 KB)
- [ADR 0126: One compact list of what waits for the owner's decision, as `kogane.decisions.pending` and on ホーム](0126-pending-decisions-summary.md)
  — accepted (#1457; a new published tool); `kogane.decisions.pending` and the
  ホーム page's 判断待ち panel over one service, one line per kind with count,
  first ids, oldest time and handler, bounded reads, closed codes only;
  amendment 2026-12-11 (accepted, owner, #1930): purchases and card months are
  counted, not proposal rows and statement keys, and a statement whose accepted
  twin of the same month is current is left out
- [ADR 0127: What was recorded since a time, per source, as `kogane.changes.since`](0127-changes-since-digest.md)
  — accepted (#1469; a new published tool and catalogue operation);
  `kogane.changes.since` and `GET /api/v2/changes` over one service: per source
  the runs, captures, parse runs and observation rows recorded since an instant
  by closed state, event revisions per kind, handlers to the existing reads,
  fixed walks newest first, cut counts named, 8 KB with an `after` continuation;
  amendment 2026-11-20 (accepted, #1493): the events handler names
  `sinceArgument: "since"`, so following it lists the current revisions recorded
  since; amendment 2026-11-20 (accepted, #1492; a UI addition): the ホーム
  page's 最近の変化 panel reads the route, so the parity guard maps it to the
  tool; amendment 2026-11-21 (accepted, #1501; a published refusal ref changes):
  a `since` written in the years 0000 to 0099 is `since:too_old`, not
  `since:format`, through one parser shared with the activity filters
  (`parseQueryInstant`); amendment 2026-12-01 (accepted; a published answer
  narrows): the events line is `unavailable` only as `not_served`, and the
  contract refuses `unauthorized` there, a code nothing wrote
- [ADR 0128: One paging contract for every paged tool result: `next.arguments`, `paging` and one refusal family](0128-one-paging-contract.md)
  — accepted 2026-11-22 (#1494, #1496, #1500; asked for by the owner
  2026-11-20); every paged answer carries `next: {arguments} | null` (the
  arguments to merge into the same call) and
  `paging: {limit, returned, hasMore, stoppedBy}`; `cursor` is the one token
  argument, `offset` stays a position; `400 invalid_cursor`,
  `400 cursor_mismatch` + `mustMatch`, `410 context_expired`,
  `413 result_limit_exceeded` + `retryWith: {arguments}`; old result fields kept
  for one release, renamed inputs replaced outright; slices in
  [the MCP consistency plan](../plans/2026-11-mcp-consistency.md); amendment
  2026-11-22 (accepted, owner decisions): selectors (`collection`, `page`)
  become `view` and the measure view `measure`, `audit.search` filters top-level
  with Asia/Tokyo days, `rewards.read` holdings paged by holding,
  `financial-error-v1` grows the paging refusals in place and the query
  withholds past `maxRows`
- [ADR 0129: Make the tick's latest-state reads cost what changed, not the history](0129-d1-rows-read-latest-state.md)
  — accepted 2026-11-23 (issue #1491, follow-up of #1464); a snapshot-input
  revision and a Processor-written memo of the current snapshot set computed by
  a per-container newest-first walk, readers start from its members; the Vpass
  binding insert starts from its candidate; the report job skips on an unchanged
  key (prices and clock included); one capture read; rule, plan lint, growth
  test and a 300M rows/day production guard
- [ADR 0130: Every 405 names what its route serves, and HEAD is GET without its body everywhere](0130-http-method-contract.md)
  — accepted (#1518); one `MethodNotAllowed` error and formatter put `Allow` on
  every App 405 (`GET, HEAD` on reads and the GET-only boundary, `POST` on
  writes and `/mcp`); the health route, the operations reads and the schedules
  page serve `HEAD`; statuses, codes and check order unchanged
- [ADR 0131: Every App answer tells the browser to use only HTTPS for its host](0131-strict-transport-security.md)
  — accepted (#1558; response header policy); `secureResponse` adds
  `Strict-Transport-Security: max-age=31536000` to every App answer, this host
  only and not preloaded
- [ADR 0132: Read MoneyForward's per-link update state and last fetch from the stored accounts index](0132-moneyforward-link-status.md)
  — accepted; `moneyforward-link-status` emits closed `aggregator_link_status`
  rows (migration 0113), joined to the account within the same fetch run only;
  owner decision 2026-11-29: a link error is listed on the status view without
  changing the job state; MoneyForward refused the
  daily presses of 更新 that the 2026-12-24 amendment added, so since the
  2026-12-25 amendment a run only reads the list of every link
- [ADR 0133: The Processor reviews every MoneyForward connection against the direct captures by account number](0133-processor-account-connection-reviews.md)
  — accepted (part of #545; owner-chosen 2026-11-29); lane
  `account_connection_review` gated once per complete MoneyForward run, SBI
  Shinsei, SMBC (login-selected account) and PRESTIA verified by account number
  in memory, revisions in `account_connection_reviews_v2` (CORE 0114) continuing
  the 0023 chains, a revision only on a changed claim, unreadable evidence never
  unconfirms; the device script is gone; rule acceptance of the candidates
  follows as an amendment; the 2026-12-07 amendment (accepted) also pins SMBC's
  AUD account from its AUD capture (CORE 0120); a 2026-12-21 amendment
  recognizes EPOS as an institution without adopting a card (gate `.4`)
- [ADR 0134: A collector gives a copied object with no digest its digest when its bytes are proven](0134-digest-for-legacy-copied-objects.md)
  — proposed (owner-chosen 2026-12-09); `persistRun` streams and hashes an
  existing object that has no native checksum and no `sha256` metadata, and only
  when the bytes are this run's puts them again with the digest, content type
  and metadata on the same etag; other bytes stay and stop the run; SBI
  Securities stopped on such a 2026-09-13 retirement copy from 2026-12-07
- [ADR 0135: Collectors log each request and wait as `collector-trace` lines, with redacted provider text and never a secret](0135-collector-trace-logs.md)
  — proposed (owner-chosen 2026-12-09); `createTrace` writes one line per
  request (method, host, path, status, timing, redirect), operation and wait
  (outcome, timeout, page title and notice) and count; provider text is redacted
  (held secrets by exact match, query values, tokens, 4+ digit runs, e-mail,
  names before 様/さん) and never holds a secret; amends ADR 0029's logs rule
  for these lines only; SMBC Direct first
- [ADR 0136: Mizuho keeps the recent-statement CSV and PDF unchanged, without parsing](0136-mizuho-statement-files-as-originals.md)
  — accepted (owner decision 2026-12-09; merged in #1881); each daily run
  downloads the history page's observed CSV and PDF and stores them byte for
  byte as `provider_export` with no parser, dataset or migration; a failed
  download is a logged closed code, never a failed unit
- [ADR 0137: One MyJCB login collects the other cards it may show by switching its display](0137-myjcb-in-run-card-switch.md)
  — proposed (owner-chosen 2026-12-10); `MYJCB_CARD_SWITCH` names, per login,
  the cards to switch to by closed product-hint key; each switched card is its
  own connection `<root>--<key>`, its failures stay on its own unit, a session
  stop or the nine-minute deadline fails the cards left, and
  `<root>:card-switch` records whether every card was reached; amends ADR 0101's
  deferral
- [ADR 0138: A re-capture that states the same facts keeps a card settlement current and proposes no new candidate](0138-recapture-keeps-settlement-current.md)
  — accepted (agent on merit at the owner's request to fix #1715, 2026-12-11);
  `statement_current` and `bank_current` hold while the newest capture states
  the candidate's facts (unit, value, due date; for a debit also status and
  `as_of` and identity origin), not only while the candidate cites it (migration
  0122); the sweep writes no candidate an earlier one already states on equal
  newest rows, and the list of statements without a candidate leaves such a
  re-capture out; amendment 2026-12-11 (accepted, owner, #1928): migration 0123
  deletes the undecided candidates another candidate of the same pair stands
  for, keeping every decided or cited one; amendment 2026-12-11 (accepted,
  agent on merit, #1934): migration 0125 ranks a provider debit row's captures
  whichever producer or namespace made them, so the importer's copy of an SMBC
  row is no longer a second current debit
- [ADR 0139: The owner records each card's debit account, with a due-date period, and the record authorizes automatic settlement](0139-card-debit-account-settings.md)
  — accepted (owner-chosen design, 2026-12-11 16:39 and 16:40 UTC; merged in
  #1939); CORE 0126 stores append-only settings per card (record, end,
  withdraw; due-date periods that never overlap), written through three
  `card-debit-account.*` change kinds and a fourth decision family;
  amendments 2026-12-11 (agent on merit): the debit account read lists each
  card's settings and answers from the live one covering the latest due date
  first (rule v2; accepted, #1940); the page plans record, end and withdraw
  with the deposit accounts as choices and MyJCB's stated account as a
  suggestion (accepted, #1941); shadow counts of what the settings would
  settle (accepted, #1946); 2026-12-12: a record applies the owner default
  (accepted, #1948), a candidate stands for its statement key's statement
  (accepted, #1963), and rule `card-settlement-auto-v1` accepts what a live
  setting covers and withdraws its own acceptances no setting covers any
  more, reading only what changed (CORE 0129 cursor, CORE 0130 statement-total
  index; accepted, #1965)
- [ADR 0140: Claim a provider's login notice only with evidence of its cause](0140-login-notice-correlation.md)
  — accepted in #1944. The Processor's Fumi owner `kogane-login-notice` requires
  verified DKIM and a matching login. The 2026-12-12 amendment covers PRESTIA's
  app sign-on (manifest 1.1.0). The 2026-12-21 amendment (proposed) also
  recognizes MoneyForward when SBI Securities explicitly names it. A second
  2026-12-21 amendment adds EPOS Net (manifest 1.2.0), explained by Kogane's own
  login. The 2026-12-26 amendments explain an EPOS notice by the update that
  MoneyForward had planned for those minutes, which replaces the earlier rules
  for MoneyForward's refreshes, and add WESTER, リクルートID and
  ドコモSMTBネット銀行 (manifest 1.3.0). All other notices go to Fumi's rules.
- [ADR 0141 – Separate EPOS Net inquiries from economic events](0141-epos-inquiry-observations.md)
  — proposed until the PR merges. Keep usage months, scheduled amounts,
  reported payments, points and prepaid balances distinct. A proposed amendment
  adds bounded EPOS Net collection and independent reward holdings.
- [ADR 0142 – Keep Recruit Point balances separate by spending scope](0142-recruit-point-balances.md)
  — accepted. Require both displayed totals to reconcile and keep the five
  sites' earliest expiries separate from lots. Amendment 2026-12-24 (accepted):
  one Worker collects this page and Ponta's. Amendment 2026-12-25 (accepted):
  the expiry list shows each site's earliest day without a quantity.
- [ADR 0143 – Keep d POINT member observations separate from reward claims](0143-d-point-observations.md)
  — proposed until the PR merges. Preserve one member's split, activity
  and upcoming loss dates without automatic reward claims.
- [ADR 0144 – Preserve the dated Yodobashi Gold Point balance](0144-yodobashi-gold-point.md)
  — proposed until the PR merges. Keep the online member total with the
  date shown on the same page and leave renewal unverified. A proposed amendment
  adds the collector, one submit per run, and the reward holding.
- [ADR 0145 – Keep the WESTER Points split with its displayed total](0145-wester-points-balance.md)
  — accepted. Reconcile the two through-day rows
  with the basic subtotal and both subtotals with the member total. Amendments
  add the collector and list each dated row in the expiry list.
- [ADR 0146 – Reconcile the two PontaWeb displays as one balance](0146-ponta-balance.md)
  — accepted. Require both Ponta blocks to agree
  and exclude the other programs shown on the same host. Amendment 2026-12-25
  (accepted): one reward claim with the displayed through-day.
- [ADR 0147 – Keep pending Moppy points outside member assets](0147-moppy-balance.md)
  — proposed until the PR merges. Record held points and the pending
  decision separately without inferring a credit or renewal.
- [ADR 0148 – Keep My Digital Connect payment states and item rows apart](0148-mufg-card.md)
  — accepted; amendment 2026-12-24: usage lines count a full-width `１` and note
  a month. Each comparison stays within an independently bound card.
  Exchangeable points remain unclassified.
- [ADR 0149 – Preserve Mercari sale profit without inferring a payout](0149-mercari-sales-history.md)
  — proposed until the PR merges. Keep the seller report and its costs
  separate from wallet postings, receipts and balance snapshots.
- [ADR 0150 – Keep dated Merpay points separate from sales and wallet cash](0150-merpay-points-balance.md)
  — proposed until the PR merges. Reconcile the displayed date rows
  to a single points amount in its own member scope.
- [ADR 0151 – Preserve the JMB valid-mile summary without projecting expiry](0151-jmb-mileage-balance.md)
  — accepted. Keep the displayed valid miles distinct from qualification scores
  and wallet holdings. A proposed amendment reads the detail page and adds the
  collector.
- [ADR 0152 – Scheduled runs report when the owner starts to use something Kogane does not collect](0152-usage-checks.md)
  — a terminal report per check, a table of the newest answers, and a `degraded`
  job when one reads `in_use` or can no longer tell.
- [ADR 0153 – Read EX points as one membership with dated parts](0153-smart-ex-points.md)
  — proposed until the PR merges. Reconcile the total, its two parts and
  their dated rows, and refuse a month with an action not seen before.
- [ADR 0154 – A rule adopts a transfer between the owner's own accounts when both banks' rows name each other](0154-own-transfer-auto-rule.md)
  — accepted. The bank's text names the other account on
  both sides; the withdrawal is a reviewed command, and the reconstructed state
  applies each side to its own account.
- [ADR 0155 – Read the Smart EX usage history as the merchant's own list](0155-smart-ex-usage-history.md)
  — proposed until the PR merges. Purchases, cancellations and refund fees get a
  stable id and no event, because the card statement records the charge.
- [ADR 0156 – Read the JMB mileage activity by month](0156-jmb-mileage-activity.md)
  — proposed until the PR merges. A month captured again replaces its rows,
  because JAL can revise a row, and the running balance shows a lost one.
- [ADR 0157 – A securities trade is an event of its own kind, `trade`](0157-trade-events.md)
  — accepted. Migration 0180 adds the kind by rebuilding the event table under
  its own name; 0185 admits its writer, rule `securities-trade-auto-v1`.
- [ADR 0158 – Read recent months daily and everything twice a month](0158-recent-months-daily.md)
  — accepted. Scheduled runs read recent months, and
  everything on the 1st, the 15th and on request.
- [ADR 0159 – Show a card use from the issuer's mail before the statement lists it](0159-card-use-notice-mails.md)
  — accepted. A notice is stored apart from transactions, so
  the statement row stays the only one that counts. Amendment 2026-12-28: JCB is
  shown too.
- [ADR 0160 – Collectors read their login from Recludat at sign-in](0160-collector-logins-from-recludat.md)
  — accepted; the owner chose the connection form on 2026-12-25. A Worker
  binding carries the sign-in address, and Recludat checks which Worker calls;
  Kogane will keep no password and no passkey key. Yodobashi moves first.
  Amendment 2026-12-25 (accepted): the vault item names the collector, and
  several accounts of one site are all returned. Amendment 2026-12-27
  (accepted): the old logins of the collectors that moved are deleted
- [ADR 0161 – Read the main yen deposit of ドコモSMTBネット銀行 from the JSON of its own pages](0161-sumishin-sbi-bank-deposit.md)
  — proposed until the PR merges. One deposit balance and its rows by month with
  the bank's own row number; other products are named by place, not guessed.
- [ADR 0162 – Remove the unpublished parse results kept for comparison](0162-remove-release-candidates.md)
  — accepted. Every successful parse is published; the comparison, activation
  and rollback of a parser release go, and their four tables in a later
  migration
- [ADR 0163 – Read the WESTER point history by month](0163-wester-point-history.md)
  — accepted. The page's own search is pressed for each
  month, a month captured again replaces its rows, and the sign alone says
  whether points came or went.
- [ADR 0164 – Keep a collector's browser cookies encrypted in CORE](0164-encrypted-browser-cookies.md)
  — proposed until the PR merges. A bank that asks unknown browsers for a call
  knows this one again; a scheduled run without the cookies does not sign in.
- [ADR 0165 – One run signs in to one account](0165-one-account-per-run.md)
  — proposed until the PR merges. A source with several logins has one job for
  each, with its own time, and a collection request names the job.
