// What automatic settlement would do under the owner's debit-account settings
// (ADR 0139, slice 2: shadow counts). A verdict is never an acceptance: no
// lane, writer or command reads it, and the acceptance lane of the next slice
// must check every condition again inside its own atomic write.
//
// One assessment per card statement (the card, by its resolved account, and
// the statement's month) whose due date a live setting of that card covers.
// Its candidates are the current settlement candidates of that statement; the
// ones whose bank debit lies in the setting's bank account are in scope, the
// others are not the card's debit by the owner's own statement and neither
// compete nor block (the peer rule decided here on merit). The statement
// would be accepted when exactly one in-scope pair passes every check below.
import { cardSettlementEligible, type CardSettlementFacts } from "./card-settlement.ts";

export const CARD_SETTING_AUTOMATION_POLICY = "card-setting-automation-shadow-v2";

/**
 * The rule that accepts what the shadow counts would accept (ADR 0139's rule
 * amendment, 2026-12-12): each statement a live setting covers whose verdict
 * is `would_accept`, through the guarded settlement writer, and the withdrawal
 * of its own acceptances no live setting covers any more.
 */
export const CARD_SETTLEMENT_AUTO_POLICY = "card-settlement-auto-v1";

/** `decision_revisions.actor_id` of the rule's decisions. */
export const CARD_SETTLEMENT_AUTO_ACTOR = `rule:${CARD_SETTLEMENT_AUTO_POLICY}`;

/**
 * Closed blocker codes, in the order they are listed.
 *
 * - `bank_account_not_set`: no current candidate of the statement debits the
 *   setting's bank account.
 * - `statement_changed`, `bank_debit_changed`: the candidate's statement total
 *   or bank debit is no longer the newest capture's (`card_settlement_readiness`).
 * - `ownership_not_established`: the candidate's card and bank account are not
 *   recorded as one owner's (ADR 0034's ownership condition; ADR 0082's owner
 *   default is applied by the rule's slice, not here).
 * - `allocation_unavailable`: the debit is already allocated elsewhere, or
 *   another writer holds it (`claim_available`, ADR 0054), which the
 *   acceptance writer refuses alike.
 * - `debit_identity_not_admitted`: the debit row's identity is not one the
 *   acceptance writer admits (ADR 0054), so it would refuse the candidate.
 * - `bank_account_review_missing`: the debit's source account names a scope,
 *   not one account (SMBC's `smbc-bank:ordinary-yen`), and no current
 *   confirmed connection review (ADR 0133) of its login lists it.
 * - `bank_account_not_single`: that review lists more than one account of the
 *   debit's currency, so the setting cannot stand in for the number check
 *   (the owner, 2026-12-11 16:40 UTC).
 * - `statement_has_multiple_debits`: more than one in-scope debit matches the
 *   statement.
 * - `debit_has_multiple_statements`: the debit also matches another card's or
 *   month's current candidate.
 * - `prior_decision`: a person or the rule rejected or withdrew this pair.
 * - `provider_account_conflict`: the card provider's statement (MyJCB) names
 *   another bank account than the debit's.
 */
export const SETTING_AUTOMATION_BLOCKERS = [
  "bank_account_not_set",
  "statement_changed",
  "bank_debit_changed",
  "ownership_not_established",
  "allocation_unavailable",
  "debit_identity_not_admitted",
  "bank_account_review_missing",
  "bank_account_not_single",
  "statement_has_multiple_debits",
  "debit_has_multiple_statements",
  "prior_decision",
  "provider_account_conflict",
] as const;
export type SettingAutomationBlocker = (typeof SETTING_AUTOMATION_BLOCKERS)[number];

/** How many accounts the debit's source account can mean, read from its login's review. */
export type DebitAccountMeaning = "one" | "several" | "unreviewed";

/** One settlement pair: a statement and a bank debit, with what was read about it. */
export interface SettingAutomationPair {
  /** The newest candidate standing for the pair (duplicates never make a second pair). */
  proposalId: string;
  bankKey: string;
  facts: CardSettlementFacts;
  statementCurrent: boolean;
  bankCurrent: boolean;
  ownershipCurrent: boolean;
  allocationAvailable: boolean;
  /** A rejected or withdrawn decision on any candidate of this pair. */
  priorDecision: boolean;
  /** Whether the debit row's identity is one the acceptance writer admits (ADR 0054). */
  debitIdentityAdmitted: boolean;
  /** What the card provider's statement says about this debit's account. */
  providerAccount: "supports" | "names_other_account" | "none";
  debitAccountMeans: DebitAccountMeaning;
  /** Other current statements (another card or month) this debit's bank key matches. */
  otherStatements: number;
}

export interface SettingAutomationScope {
  settingId: string;
  bankAccountId: string;
}

export type SettingAutomationOutcome =
  | { outcome: "would_accept"; proposalId: string }
  | { outcome: "blocked"; blockers: SettingAutomationBlocker[] };

function pairBlockers(pair: SettingAutomationPair, inScope: number): SettingAutomationBlocker[] {
  const blockers = new Set<SettingAutomationBlocker>();
  if (!pair.statementCurrent) blockers.add("statement_changed");
  if (!pair.bankCurrent) blockers.add("bank_debit_changed");
  if (!pair.ownershipCurrent || !cardSettlementEligible(pair.facts))
    blockers.add("ownership_not_established");
  if (!pair.allocationAvailable) blockers.add("allocation_unavailable");
  if (!pair.debitIdentityAdmitted) blockers.add("debit_identity_not_admitted");
  if (pair.debitAccountMeans === "unreviewed") blockers.add("bank_account_review_missing");
  if (pair.debitAccountMeans === "several") blockers.add("bank_account_not_single");
  if (inScope > 1) blockers.add("statement_has_multiple_debits");
  if (pair.otherStatements > 0) blockers.add("debit_has_multiple_statements");
  if (pair.priorDecision) blockers.add("prior_decision");
  if (pair.providerAccount === "names_other_account") blockers.add("provider_account_conflict");
  return SETTING_AUTOMATION_BLOCKERS.filter((code) => blockers.has(code));
}

/**
 * The verdict for one card statement under the setting covering its due date.
 * `pairs` are the statement's pairs whose statement and debit are current
 * (a pair with a stale side is listed too, and blocks only itself).
 */
export function assessSettingAutomation(
  scope: SettingAutomationScope,
  pairs: readonly SettingAutomationPair[],
): SettingAutomationOutcome {
  const inScope = pairs.filter((pair) => pair.facts.bankDebit.accountId === scope.bankAccountId);
  if (inScope.length === 0) return { outcome: "blocked", blockers: ["bank_account_not_set"] };
  // Only current pairs compete: a stale capture is not a second debit.
  const competing = inScope.filter((pair) => pair.statementCurrent && pair.bankCurrent).length;
  const verdicts = inScope.map((pair) => ({ pair, blockers: pairBlockers(pair, competing) }));
  const passing = verdicts.filter((verdict) => verdict.blockers.length === 0);
  if (passing.length === 1)
    return { outcome: "would_accept", proposalId: passing[0]!.pair.proposalId };
  const union = new Set(verdicts.flatMap((verdict) => verdict.blockers));
  return {
    outcome: "blocked",
    blockers: SETTING_AUTOMATION_BLOCKERS.filter((code) => union.has(code)),
  };
}
