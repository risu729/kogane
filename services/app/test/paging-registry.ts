// Which published tools follow the one paging contract (ADR 0128), and where
// each is walked by following only `next.arguments`; and which still page
// their own way, with the slice of docs/plans/2026-11-mcp-consistency.md that
// converts them. `ui-mcp-parity.test.ts` checks that every published tool
// taking a continuation argument is in exactly one of the two lists, so a new
// paged tool cannot ship outside the contract unnoticed. The waiting list is
// empty once slice S9 lands.

/** Converted tools, each with the test file whose walk follows only `next.arguments`. */
export const PAGING_WALKED = {
  "kogane.identity.read": "paging-conformance.test.ts",
  "kogane.events.read": "paging-conformance.test.ts",
  "kogane.reports.read": "paging-conformance.test.ts",
  "kogane.evidence.read": "paging-conformance.test.ts",
  "kogane.audit.search": "paging-conformance.test.ts",
  "kogane.ops.operation.list": "paging-conformance.test.ts",
  "kogane.card-settlements.read": "paging-conformance-cards.test.ts",
  "kogane.card-settlements.statements": "paging-conformance-cards.test.ts",
  "kogane.card-settlements.unmatched": "paging-conformance-cards.test.ts",
  "kogane.reported-holdings-change.read": "page-read-holdings-change.test.ts",
  "kogane.purchases.explain": "purchases-explain.test.ts",
  // Walked over the pure summary (`packages/collection/test/maintenance-summary.test.ts`):
  // the tool answers that function's page as it is.
  "kogane.schedules.maintenance.read": "packages/collection/test/maintenance-summary.test.ts",
  // Slice S6: the candidate reviews, with the budget stop their nextOffset hid.
  "kogane.accounts.candidates": "paging-conformance-candidates.test.ts",
  "kogane.instruments.candidates": "paging-conformance-candidates.test.ts",
  // Slice S7: `next` and `paging` beside `result`, the budget stop, and
  // financial-error-v1's paging refusals (ADR 0128, amendment of 2026-11-22).
  "kogane.financial.query": "paging-conformance-query.test.ts",
  // Slice S1b: holdings counted in whole holdings (ADR 0128, amendment of 2026-11-22) and expiry.
  "kogane.rewards.read": "paging-conformance-rewards.test.ts",
  // ADR 0098, amendment of 2026-12-09: the weekly points' `full` pages.
  "kogane.portfolio-valuations.read": "page-read-portfolio-valuations.test.ts",
  // ADR 0051, amendment of 2026-12-25: the days and the trades, 100 a page.
  "kogane.bitcoin-gains.read": "page-read-bitcoin-gains.test.ts",
  // The holdings, or the days of one stock, 100 a page.
  "kogane.holding-gains.read": "page-read-holding-gains.test.ts",
  // ADR 0106, amendment of 2026-12-25: the payments and sales, 100 a page.
  "kogane.investment-income.read": "page-read-investment-income.test.ts",
} as const;

/** Tools that still page their own way, and the slice that converts each. */
export const PAGING_WAITING = {
  "kogane.observations.list": "S3",
  "kogane.balances.read": "S3",
  "kogane.collection-quality.read": "S4",
  "kogane.changes.since": "S5",
} as const;

/** The arguments that continue a read, under any of their current names. */
export const CONTINUATION_INPUTS = ["cursor", "offset", "latestOffset", "after"] as const;
