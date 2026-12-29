// The usage checks each source's scheduled run makes (ADR 0152): for data the
// provider offers and Kogane does not collect, does the owner hold or use it
// now? `PROVIDER_DATA_TYPE_CATALOGUE` says what is not collected; this table
// says how a scheduled run would notice that it started to matter. Every
// `partial` or `not_collected` entry there has a check here, a reason in
// `WITHOUT_USAGE_CHECK`, or both when the checks watch only a part of it
// (`test/usage-checks.test.ts`).
//
// A collector reports a check's answer with `usageCheckReport`
// (packages/collection/src/usage-check.ts) under the same `check` name
// (`tests/usage-checks.test.ts` holds the two together). The
// status view reads the checks named here only, and one no run answers makes
// the job `degraded`: name a check in the PR that reports it, and remove it in
// the PR that starts collecting its data.
import type { ProviderDataType } from "../../../observation-shared/src/collection-quality-contract.ts";

export interface UsageCheck {
  /** Lower-case name, unique in the source: `term-deposit`, `card-loan`. */
  readonly check: string;
  /** The catalogue entry it watches. */
  readonly type: ProviderDataType;
  /** The issue to take up when the answer is `in_use`. */
  readonly issue: number;
}

/** CORE source id → its checks, by name. */
export const USAGE_CHECKS: Readonly<Record<string, readonly UsageCheck[]>> = {
  // services/collector-sbi-securities/src/usage-checks.ts
  "sbi-securities": [
    { check: "bond", type: "position", issue: 1237 },
    { check: "foreign-mmf", type: "position", issue: 1237 },
    { check: "fund", type: "position", issue: 1237 },
    { check: "margin-position", type: "position", issue: 1237 },
    { check: "other-foreign-cash", type: "settlement_cash", issue: 446 },
    // Any other category of My資産, such as wrap, iDeCo or a child NISA.
    { check: "other-holding", type: "position", issue: 1237 },
    { check: "other-income", type: "income", issue: 1236 },
    { check: "other-realised-gain", type: "valuation_history", issue: 1236 },
    { check: "other-yen-cash", type: "settlement_cash", issue: 446 },
    // FX, CFDs, futures, options and metals: each account is funded by a transfer.
    { check: "product-account-transfer", type: "settlement_cash", issue: 446 },
  ],
  // services/collector-sbi-vc-trade/src/usage-checks.ts
  "sbi-vc-trade": [
    { check: "lending", type: "income", issue: 1227 },
    { check: "leverage-execution", type: "execution", issue: 1228 },
    // Crypto sent or received, and any type of cash flow never seen.
    { check: "other-cash-flow", type: "asset_transfer", issue: 1227 },
    { check: "staking-reward", type: "income", issue: 1227 },
    { check: "wrap", type: "income", issue: 1227 },
  ],
  "sbi-shinsei-bank": [
    { check: "foreign-term-deposit", type: "term_deposit", issue: 1242 },
    { check: "yen-term-deposit", type: "term_deposit", issue: 1242 },
  ],
  // A month with a kind of row or a further page the parser does not read.
  "smart-ex": [{ check: "unread-points-history", type: "reward_activity", issue: 460 }],
  jal: [{ check: "expiring-miles", type: "reward_expiry", issue: 497 }],
  "st-george": [
    // An account of another kind; how the bank shows a term deposit was never seen.
    { check: "term-deposit", type: "term_deposit", issue: 1244 },
    // The files are kept unchanged and not parsed: `in_use` is one not stored yet.
    { check: "unstored-statement", type: "document", issue: 1254 },
  ],
  // Lists of the balance page, statement rows of the debit card, and the points
  // page: no parser reads them as such.
  "sumishin-sbi-bank": [
    { check: "debit-card", type: "card_usage", issue: 456 },
    { check: "other-balance", type: "balance", issue: 456 },
    { check: "point-balance", type: "reward_balance", issue: 456 },
    { check: "point-expiry", type: "reward_expiry", issue: 456 },
    { check: "point-history", type: "reward_activity", issue: 456 },
    { check: "term-deposit", type: "term_deposit", issue: 456 },
  ],
  // The reader takes only a zero here, so a first point also fails the balance.
  wester: [{ check: "limited-points", type: "reward_balance", issue: 498 }],
  yodobashi: [{ check: "point-history", type: "reward_activity", issue: 508 }],
  // The kinds of product each shown bank lists. It is also the only daily sight
  // of a new product at SMBC, whose own collector is run by hand: a term deposit
  // there is #442's.
  "moneyforward-me": [{ check: "bank-product", type: "balance", issue: 452 }],
  "mufg-card": [
    { check: "other-payment-method", type: "card_statement", issue: 458 },
    { check: "revolving-plan", type: "card_statement", issue: 458 },
    // A month with a line or a total the reader refuses, so nothing of it is stored.
    { check: "unread-usage", type: "card_usage", issue: 458 },
  ],
  // An account of another kind on the registered account list.
  "mizuho-bank": [{ check: "other-accounts", type: "term_deposit", issue: 1241 }],
  // Rows on a card's ボーナス払い page.
  myjcb: [{ check: "bonus-payment", type: "card_statement", issue: 444 }],
  // Any product row of the overall balance but the ordinary deposits: time,
  // installment and structured deposits, funds, FX and loans.
  "sony-bank": [{ check: "other-products", type: "term_deposit", issue: 1243 }],
  // Per card. Installment debt is stated in steps of 1,000 JPY only; cashback is
  // the balance carried over to the next bills.
  vpass: [
    { check: "cashback-balance", type: "balance", issue: 445 },
    { check: "cashing-balance", type: "balance", issue: 1256 },
    { check: "installment-balance", type: "balance", issue: 1256 },
  ],
};

/**
 * Why an uncollected data type, or a part of it, has no check. `to_build`: none is written yet.
 * `in_use`: the owner already uses it, so the open issue is the work.
 * `no_page`: no page or answer a scheduled run could read is known.
 */
export type NoUsageCheckReason = "to_build" | "in_use" | "no_page";

/** CORE source id → uncollected data types not, or not wholly, watched. */
export const WITHOUT_USAGE_CHECK: Readonly<
  Record<string, Readonly<Partial<Record<ProviderDataType, NoUsageCheckReason>>>>
> = {
  "card-use-notice": {
    card_usage: "in_use",
  },
  epos: {
    card_usage: "to_build",
    card_statement: "to_build",
    reward_balance: "to_build",
    reward_activity: "to_build",
    reward_expiry: "to_build",
  },
  "mizuho-bank": {
    // The statement files are kept but not parsed (owner, ADR 0136).
    document: "in_use",
    // みずほポイント is shown in the app only (docs/sources/mizuho-bank.md).
    reward_balance: "no_page",
    reward_activity: "no_page",
    reward_expiry: "no_page",
  },
  "moneyforward-me": {
    balance: "in_use",
    cash_movement: "in_use",
    position: "in_use",
    reward_balance: "in_use",
  },
  // Files exist for every bill, and the owner holds points.
  "mufg-card": {
    document: "in_use",
    reward_balance: "in_use",
    reward_activity: "in_use",
    reward_expiry: "in_use",
  },
  myjcb: {
    // A row, status or file of an unread shape already leaves its unit
    // partial, which the status view shows; the issues hold what is left.
    card_usage: "in_use",
    card_statement: "in_use",
  },
  ponta: {
    reward_activity: "in_use",
    reward_expiry: "in_use",
  },
  prestia: {
    term_deposit: "in_use",
    document: "in_use",
  },
  "recruit-point": {
    reward_activity: "in_use",
    reward_expiry: "in_use",
  },
  // My資産, which the checks read, has no category for stocks of countries other
  // than the US, US margin or security tokens (docs/sources/sbi-securities.md).
  "sbi-securities": {
    position: "no_page",
  },
  // Only the P&L CSV's prices are left of the valuation history (the month-end
  // values are read), and daily reports exist.
  "sbi-vc-trade": {
    valuation_history: "in_use",
    document: "in_use",
  },
  // The receipts are issued from the usage history, one press for each.
  "smart-ex": {
    document: "in_use",
  },
  // No page of SMBC's own: no scheduled run signs in, because each sign-in needs
  // the owner's phone. Money Forward's `bank-product` check watches it instead.
  "smbc-bank": {
    balance: "no_page",
    cash_movement: "no_page",
    term_deposit: "no_page",
  },
  "v-point-pay": {
    balance: "in_use",
    cash_movement: "in_use",
  },
  // Uncollected parts: top-up-only points and the dates of limited points, of
  // which no page was ever seen. Either fails the balance.
  wester: {
    reward_balance: "no_page",
    reward_expiry: "no_page",
  },
};

/** A source's checks, in name order; none for a source that declares none. */
export function usageChecks(sourceId: string): readonly UsageCheck[] {
  return Object.hasOwn(USAGE_CHECKS, sourceId) ? USAGE_CHECKS[sourceId]! : [];
}
