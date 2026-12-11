// Matching candidates (addendum 07 section 3). This module only ever produces
// *proposals*: a candidate set with the reasons it was proposed and the
// conditions that would reject it. It never returns an accepted relation, and
// it never merges two claims — acceptance is a decision recorded in the
// decision log (INV07).
//
// Stage A is duplicate evidence of the same provider row, stage B is a revision
// or a second display inside one provider, stage C is an economic
// correspondence across sources. Provider-identifier equality is only ever
// evaluated inside one identifier namespace: source, credential epoch and
// account namespace must all agree, because provider ids are reused and some
// are run-scoped. Stage A pairs only identifiers the provider issued; a
// collector fingerprint pairs nothing (`stageAProposals`).
import type { RelationKind } from "./decisions.ts";
import { hasExactKeys, isOneOf, isRecord, isRefList, isText } from "./guards.ts";
import { validSourceFactRef, type SourceFactRef } from "./events.ts";
import { daysBetween, parseLocalDate, type TemporalValue } from "./time.ts";
import { compareQuantities, type Quantity } from "./values.ts";

/**
 * The relation kinds a reconciliation proposal may ask for. Deliberately a
 * subset of `RelationKind`, so an accepted proposal can always become an
 * `entity_relations` row without widening that table's closed kind list.
 * Settlement is not here: it is a first-class `settlement_relations` row with
 * its own allocated amount, not a bare edge between two claims.
 */
export const RECONCILIATION_KINDS = [
  "provider_same",
  "pending_to_posted",
  "supersedes",
  "supports",
  "contradicts",
  "funded_by",
  "statement_covers",
] as const satisfies readonly RelationKind[];
export type ReconciliationKind = (typeof RECONCILIATION_KINDS)[number];

export const PROPOSAL_STAGES = ["A", "B", "C"] as const;
export type ProposalStage = (typeof PROPOSAL_STAGES)[number];
export const PROPOSAL_METHODS = ["rule", "manual", "ai"] as const;
export type ProposalMethod = (typeof PROPOSAL_METHODS)[number];
export const PROPOSAL_STATUSES = ["proposed", "accepted", "rejected", "withdrawn"] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];

/**
 * Why a candidate was proposed. These are codes, not a score: a confidence
 * number is at most an ordering aid and is never evidence or authority
 * (addendum 07 section 3), so this module produces none.
 */
export const RATIONALE_CODES = [
  "provider_link_id_equal",
  "provider_identifier_equal",
  // Carried by the stage A rows written before stage A stopped pairing
  // collector fingerprints; no rule produces it any more (`stageAProposals`).
  "collector_fingerprint_identifier",
  "same_identifier_namespace",
  "same_source_account",
  "same_statement_period",
  "amount_equal",
  "amount_opposite_sign",
  "date_within_window",
  "status_pending_to_posted",
  "counterparty_equal",
  "owner_established_self",
  "multiple_candidates",
  "no_provider_link_id",
] as const;
export type RationaleCode = (typeof RATIONALE_CODES)[number];

/** What must be re-checked before acceptance, and what would reject the candidate. */
export const REJECTION_CONDITION_CODES = [
  "identifier_namespace_differs",
  "credential_epoch_differs",
  "counterparty_differs",
  "amount_differs",
  "unit_differs",
  "owner_not_established",
  "date_outside_window",
  "provider_link_absent",
  "candidate_not_unique",
] as const;
export type RejectionConditionCode = (typeof REJECTION_CONDITION_CODES)[number];

export interface ReconciliationProposal {
  proposalId: string;
  kind: ReconciliationKind;
  stage: ProposalStage;
  /** The claims the proposal is about, in a stable order. */
  targetRefs: SourceFactRef[];
  method: ProposalMethod;
  /** Version of the matcher that produced it, so the same input reproduces it. */
  policyRelease: string;
  rationaleCodes: RationaleCode[];
  rejectionConditions: RejectionConditionCode[];
  evidenceRefs: string[];
  status: ProposalStatus;
  /** Set when a decision accepted or rejected it; null while it is only a candidate. */
  decisionRevisionRef: string | null;
  /**
   * True only when the provider itself linked the two claims inside one
   * verified namespace. Heuristics and AI are never auto-acceptable, whatever
   * else agrees (addendum 07 section 3 stage D).
   */
  autoAcceptable: boolean;
}

export const RECONCILIATION_POLICY_RELEASE = "reconciliation-rules-v1";

/** Where a provider identifier came from; a collector fingerprint is not a provider id. */
export const IDENTIFIER_ORIGINS = ["provider", "collector-fingerprint", "unknown"] as const;
export type IdentifierOrigin = (typeof IDENTIFIER_ORIGINS)[number];

/** The namespace a provider identifier is valid in. Equality outside it means nothing. */
export interface IdentifierScope {
  sourceId: string;
  /** Credential/connection epoch: a re-authenticated connection is a new epoch. */
  credentialEpoch: string;
  accountNamespace: string;
}

export const SETTLEMENT_STATES = ["pending", "posted", "unknown"] as const;
export type SettlementState = (typeof SETTLEMENT_STATES)[number];

/** One normalized claim the matcher compares. Nothing here is provider text a rule keys on. */
export interface MatchFact {
  ref: SourceFactRef;
  scope: IdentifierScope;
  sourceAccount: string;
  /** An identifier the provider itself issued for the row. */
  externalId: string | null;
  identifierOrigin: IdentifierOrigin;
  /** An identifier the provider states links this row to another one. */
  providerLinkId: string | null;
  settlementState: SettlementState;
  quantity: Quantity;
  occurred: TemporalValue;
  counterparty: string | null;
  /** Statement or billing period the provider grouped the row under. */
  statementPeriod: string | null;
  /**
   * The owning party identity has established for the account, or null when it
   * has not. Null is never read as "mine" (UC23).
   */
  ownerRef: string | null;
}

export interface MatchOptions {
  /**
   * The matching window, in civil days. Stage B: the most days a posted row's
   * day may follow its pending row's day (`postedInWindow`). Stage C: the most
   * days apart the two sides' days may be.
   */
  dayWindow: number;
  policyRelease: string;
}
export const DEFAULT_MATCH_OPTIONS: MatchOptions = {
  dayWindow: 5,
  policyRelease: RECONCILIATION_POLICY_RELEASE,
};

export function sameScope(a: IdentifierScope, b: IdentifierScope): boolean {
  return (
    a.sourceId === b.sourceId &&
    a.credentialEpoch === b.credentialEpoch &&
    a.accountNamespace === b.accountNamespace
  );
}

function scopeMismatch(a: IdentifierScope, b: IdentifierScope): RejectionConditionCode[] {
  const codes: RejectionConditionCode[] = [];
  if (a.sourceId !== b.sourceId || a.accountNamespace !== b.accountNamespace)
    codes.push("identifier_namespace_differs");
  if (a.credentialEpoch !== b.credentialEpoch) codes.push("credential_epoch_differs");
  return codes;
}

function localDay(value: TemporalValue): string | null {
  if (value.kind === "local-date") return value.value;
  if (value.kind === "instant") return value.value.slice(0, 10);
  return null;
}

/** Civil days from `from` to `to` (negative when `to` is earlier), or null without a day on both sides. */
function daysAfter(from: TemporalValue, to: TemporalValue): number | null {
  const left = localDay(from);
  const right = localDay(to);
  if (left === null || right === null) return null;
  const x = parseLocalDate(left);
  const y = parseLocalDate(right);
  if (!x || !y) return null;
  return daysBetween(x, y);
}

/**
 * Civil-day distance, or null when either side is not anchored to a day. A
 * period or an unknown time yields null rather than a guessed day, so a rule
 * that needs closeness simply does not fire.
 */
export function dayDistance(a: TemporalValue, b: TemporalValue): number | null {
  const days = daysAfter(a, b);
  return days === null ? null : Math.abs(days);
}

/**
 * Stage B's matching window: the posted row's day is the pending row's day or
 * at most `dayWindow` days after it. A posted charge always follows its
 * authorisation, so a posted row dated before its pending row is not its
 * posting. Both Vpass displays and both MyJCB ledgers date a row by the
 * provider's usage day (`riyouDate`, `ご利用日`), not by the day it posted, so
 * the posting lag of up to about 60 days does not widen the gap between the
 * two days; a later merchant sales day can, by a few days. A side without a
 * day is never in the window: the rule does not guess one.
 */
export function postedInWindow(
  pending: TemporalValue,
  posted: TemporalValue,
  dayWindow: number,
): boolean {
  const days = daysAfter(pending, posted);
  return days !== null && days >= 0 && days <= dayWindow;
}

/**
 * A merchant as stage B and the pending-link rule compare it: NFKC, every run
 * of whitespace folded to one space, trimmed; null when nothing is left. Vpass
 * shows one merchant with two half-width spaces on its pending display and
 * with one full-width space on its posted one, and full-width Latin letters on
 * both; folding makes the two one text and leaves two different merchants
 * apart. It is a comparison key only and is never stored.
 */
export function foldCounterparty(text: string | null): string | null {
  if (text === null) return null;
  const folded = text.normalize("NFKC").replace(/\s+/gu, " ").trim();
  return folded === "" ? null : folded;
}

/** True when both merchants are known and fold to the same text (`foldCounterparty`). */
export function counterpartiesEqual(a: string | null, b: string | null): boolean {
  const left = foldCounterparty(a);
  return left !== null && left === foldCounterparty(b);
}

export function amountsEqual(a: Quantity, b: Quantity): boolean {
  const order = compareQuantities(a, b);
  return order.ok && order.order === 0;
}

function amountsOpposite(a: Quantity, b: Quantity): boolean {
  if (a.unitRef !== b.unitRef) return false;
  if (a.value.status !== "exact" || b.value.status !== "exact") return false;
  const left = a.value.value;
  const right = b.value.value;
  if (left.coefficient === "0" || right.coefficient === "0") return false;
  return (
    left.coefficient.startsWith("-") !== right.coefficient.startsWith("-") &&
    left.coefficient.replace("-", "") === right.coefficient.replace("-", "") &&
    left.scale === right.scale
  );
}

function pairId(kind: ReconciliationKind, left: SourceFactRef, right: SourceFactRef): string {
  return `${kind}:${left.kind}/${left.id}@${left.revision}:${right.kind}/${right.id}@${right.revision}`;
}

function proposal(input: {
  kind: ReconciliationKind;
  stage: ProposalStage;
  left: MatchFact;
  right: MatchFact;
  rationaleCodes: RationaleCode[];
  rejectionConditions: RejectionConditionCode[];
  autoAcceptable: boolean;
  policyRelease: string;
}): ReconciliationProposal {
  return {
    proposalId: pairId(input.kind, input.left.ref, input.right.ref),
    kind: input.kind,
    stage: input.stage,
    targetRefs: [input.left.ref, input.right.ref],
    method: "rule",
    policyRelease: input.policyRelease,
    rationaleCodes: input.rationaleCodes,
    rejectionConditions: input.rejectionConditions,
    // A SourceFactRef id already carries its kind (`transaction:<id>`); it is
    // cited as it is, never prefixed a second time.
    evidenceRefs: [input.left.ref.id, input.right.ref.id],
    // A rule never writes an acceptance; the job records the decision.
    status: "proposed",
    decisionRevisionRef: null,
    autoAcceptable: input.autoAcceptable,
  };
}

/**
 * Stage A — the same provider row observed twice. Only an identifier the
 * provider issued, on both sides and inside one namespace, pairs two rows,
 * and such a pair is strong enough to accept automatically.
 *
 * A collector fingerprint, or an identifier whose origin was not recorded,
 * pairs nothing. Two captures of one displayed row share a fingerprint by
 * construction (Vpass and MyJCB derive every external id from the row's
 * content and its occurrence), so each daily re-capture would be one more
 * candidate that can never be accepted automatically and that no reviewer
 * needs: which capture a reader sees is already decided by snapshot
 * currentness (docs/publication-gate.md), not by a relation.
 */
export function stageAProposals(
  facts: readonly MatchFact[],
  options: MatchOptions = DEFAULT_MATCH_OPTIONS,
): ReconciliationProposal[] {
  const out: ReconciliationProposal[] = [];
  for (let i = 0; i < facts.length; i++) {
    for (let j = i + 1; j < facts.length; j++) {
      const left = facts[i]!;
      const right = facts[j]!;
      if (left.externalId === null || left.externalId !== right.externalId) continue;
      if (left.identifierOrigin !== "provider" || right.identifierOrigin !== "provider") continue;
      const mismatch = scopeMismatch(left.scope, right.scope);
      if (mismatch.length > 0) continue; // Outside its namespace the id proves nothing.
      const rationale: RationaleCode[] = ["provider_identifier_equal", "same_identifier_namespace"];
      if (amountsEqual(left.quantity, right.quantity)) rationale.push("amount_equal");
      out.push(
        proposal({
          kind: "provider_same",
          stage: "A",
          left,
          right,
          rationaleCodes: rationale,
          rejectionConditions: ["identifier_namespace_differs", "credential_epoch_differs"],
          autoAcceptable: true,
          policyRelease: options.policyRelease,
        }),
      );
    }
  }
  return out;
}

/**
 * Stage B — a pending row and the posted row that replaced it inside one
 * provider. Amount and date closeness alone can only produce a candidate: two
 * purchases of the same amount on the same day must not be collapsed (SC03,
 * UC13). Only an explicit provider link id makes the pair auto-acceptable;
 * the purchase lane's pending-link rule (`card-purchase-pending-link.ts`)
 * decides a narrower set of equal-fact pairs itself, after its own checks.
 *
 * Without a provider link, a pair is a candidate only inside the matching
 * window (`postedInWindow`): a posted row dated before its pending row or more
 * than `dayWindow` days after it is not proposed at all, whatever else agrees,
 * and a shared statement period alone never pairs two rows. Inside the window
 * the amounts need not agree: a posted amount can legitimately differ from
 * its authorisation (a foreign-currency charge converted at posting, a fuel or
 * hotel hold), so `amount_equal` stays a rationale and `amount_differs` a
 * rejection condition for the reviewer, and equal-amount pairs come first.
 * But once a pending row has a candidate with an equal amount and an equal
 * merchant (`counterpartiesEqual`), its candidates that share neither are not
 * proposed: such a pair is another purchase of the same card in the same
 * days, not a converted or held amount. A candidate that shares one of the
 * two stays. Ambiguity is judged among the pairs proposed. A pair the
 * provider itself linked is proposed whatever its days: the link is the
 * provider's own statement, not a heuristic.
 */
export function stageBProposals(
  facts: readonly MatchFact[],
  options: MatchOptions = DEFAULT_MATCH_OPTIONS,
): ReconciliationProposal[] {
  const pending = facts.filter((fact) => fact.settlementState === "pending");
  const posted = facts.filter((fact) => fact.settlementState === "posted");
  const out: ReconciliationProposal[] = [];
  const candidatesPerPending = new Map<string, number>();
  const candidatesPerPosted = new Map<string, number>();
  const found: {
    left: MatchFact;
    right: MatchFact;
    rationale: RationaleCode[];
    rejections: RejectionConditionCode[];
    linked: boolean;
  }[] = [];
  for (const left of pending) {
    for (const right of posted) {
      if (!sameScope(left.scope, right.scope) || left.sourceAccount !== right.sourceAccount)
        continue;
      const linked = left.providerLinkId !== null && left.providerLinkId === right.providerLinkId;
      const inWindow = postedInWindow(left.occurred, right.occurred, options.dayWindow);
      if (!linked && !inWindow) continue;
      const samePeriod =
        left.statementPeriod !== null && left.statementPeriod === right.statementPeriod;
      const rationale: RationaleCode[] = [
        "status_pending_to_posted",
        "same_identifier_namespace",
        "same_source_account",
      ];
      if (linked) rationale.push("provider_link_id_equal");
      else rationale.push("no_provider_link_id");
      if (samePeriod) rationale.push("same_statement_period");
      if (inWindow) rationale.push("date_within_window");
      if (amountsEqual(left.quantity, right.quantity)) rationale.push("amount_equal");
      if (counterpartiesEqual(left.counterparty, right.counterparty))
        rationale.push("counterparty_equal");
      const rejections: RejectionConditionCode[] = linked
        ? ["identifier_namespace_differs", "credential_epoch_differs"]
        : [
            "provider_link_absent",
            "counterparty_differs",
            "amount_differs",
            "candidate_not_unique",
          ];
      found.push({ left, right, rationale, rejections, linked });
    }
  }
  // A pending row with an equal-amount, equal-merchant candidate keeps only
  // the candidates that share at least one of the two with it.
  const exact = new Set(
    found
      .filter(
        (draft) =>
          !draft.linked &&
          draft.rationale.includes("amount_equal") &&
          draft.rationale.includes("counterparty_equal"),
      )
      .map((draft) => draft.left.ref.id),
  );
  const drafts = found.filter(
    (draft) =>
      draft.linked ||
      !exact.has(draft.left.ref.id) ||
      draft.rationale.includes("amount_equal") ||
      draft.rationale.includes("counterparty_equal"),
  );
  // Ambiguity is counted among heuristic candidates only, from both ends: a
  // pending row with more than one posted candidate, and a posted row more
  // than one pending row could have become (two same-amount purchases on one
  // day, one of them posted so far: SC03). A pair the provider itself linked
  // is not weakened by a look-alike row.
  for (const { left, right, linked } of drafts)
    if (!linked) {
      candidatesPerPending.set(left.ref.id, (candidatesPerPending.get(left.ref.id) ?? 0) + 1);
      candidatesPerPosted.set(right.ref.id, (candidatesPerPosted.get(right.ref.id) ?? 0) + 1);
    }
  // Equal amounts first, each part in pending-then-posted order, so a bounded
  // writer spends its budget on the likeliest pairs first.
  const equalFirst = [
    ...drafts.filter((draft) => draft.rationale.includes("amount_equal")),
    ...drafts.filter((draft) => !draft.rationale.includes("amount_equal")),
  ];
  for (const draft of equalFirst) {
    const ambiguous =
      !draft.linked &&
      ((candidatesPerPending.get(draft.left.ref.id) ?? 0) > 1 ||
        (candidatesPerPosted.get(draft.right.ref.id) ?? 0) > 1);
    out.push(
      proposal({
        kind: "pending_to_posted",
        stage: "B",
        left: draft.left,
        right: draft.right,
        rationaleCodes: ambiguous ? [...draft.rationale, "multiple_candidates"] : draft.rationale,
        rejectionConditions: ambiguous
          ? [...new Set<RejectionConditionCode>([...draft.rejections, "candidate_not_unique"])]
          : draft.rejections,
        // Only a provider-stated link is ever automatic here; a look-alike row
        // is its own candidate and never becomes one.
        autoAcceptable: draft.linked,
        policyRelease: options.policyRelease,
      }),
    );
  }
  return out;
}

/**
 * Stage C — an economic correspondence across sources (a bank debit funding a
 * card statement, a payout and the bank credit that carries it). Equal amounts
 * on nearby dates never establish ownership: without an established owner on
 * both sides the pair stays a candidate with `owner_not_established` (UC23,
 * SC05).
 */
export function stageCProposals(
  facts: readonly MatchFact[],
  options: MatchOptions = DEFAULT_MATCH_OPTIONS,
): ReconciliationProposal[] {
  const out: ReconciliationProposal[] = [];
  for (let i = 0; i < facts.length; i++) {
    for (let j = i + 1; j < facts.length; j++) {
      const left = facts[i]!;
      const right = facts[j]!;
      if (left.scope.sourceId === right.scope.sourceId) continue;
      if (left.quantity.unitRef !== right.quantity.unitRef) continue;
      if (!amountsOpposite(left.quantity, right.quantity)) continue;
      const distance = dayDistance(left.occurred, right.occurred);
      if (distance === null || distance > options.dayWindow) continue;
      const bothOwned =
        left.ownerRef !== null && right.ownerRef !== null && left.ownerRef === right.ownerRef;
      const rationale: RationaleCode[] = ["amount_opposite_sign", "date_within_window"];
      if (bothOwned) rationale.push("owner_established_self");
      const rejections: RejectionConditionCode[] = ["amount_differs", "date_outside_window"];
      if (!bothOwned) rejections.push("owner_not_established");
      rejections.push("provider_link_absent");
      out.push(
        proposal({
          kind: "funded_by",
          stage: "C",
          left,
          right,
          rationaleCodes: rationale,
          rejectionConditions: rejections,
          // Cross-source correspondences are always reviewed at this stage.
          autoAcceptable: false,
          policyRelease: options.policyRelease,
        }),
      );
    }
  }
  return out;
}

/** All three stages over one bounded fact set, in a deterministic order. */
export function matchProposals(
  facts: readonly MatchFact[],
  options: MatchOptions = DEFAULT_MATCH_OPTIONS,
): ReconciliationProposal[] {
  return [
    ...stageAProposals(facts, options),
    ...stageBProposals(facts, options),
    ...stageCProposals(facts, options),
  ].sort((a, b) => (a.proposalId < b.proposalId ? -1 : a.proposalId > b.proposalId ? 1 : 0));
}

/** Canonical identity of a proposal, for the idempotency digest a writer stores. */
export function proposalIdentity(proposal: ReconciliationProposal): Record<string, unknown> {
  return {
    kind: proposal.kind,
    stage: proposal.stage,
    method: proposal.method,
    policyRelease: proposal.policyRelease,
    targetRefs: proposal.targetRefs.map((ref) => `${ref.kind}/${ref.id}@${ref.revision}`),
  };
}

export function validReconciliationProposal(value: unknown): value is ReconciliationProposal {
  return (
    isRecord(value) &&
    hasExactKeys(value, [
      "proposalId",
      "kind",
      "stage",
      "targetRefs",
      "method",
      "policyRelease",
      "rationaleCodes",
      "rejectionConditions",
      "evidenceRefs",
      "status",
      "decisionRevisionRef",
      "autoAcceptable",
    ]) &&
    isText(value.proposalId, 512) &&
    isOneOf(RECONCILIATION_KINDS)(value.kind) &&
    isOneOf(PROPOSAL_STAGES)(value.stage) &&
    Array.isArray(value.targetRefs) &&
    value.targetRefs.length >= 2 &&
    value.targetRefs.every(validSourceFactRef) &&
    isOneOf(PROPOSAL_METHODS)(value.method) &&
    isText(value.policyRelease, 128) &&
    Array.isArray(value.rationaleCodes) &&
    value.rationaleCodes.every(isOneOf(RATIONALE_CODES)) &&
    Array.isArray(value.rejectionConditions) &&
    value.rejectionConditions.every(isOneOf(REJECTION_CONDITION_CODES)) &&
    isRefList(value.evidenceRefs) &&
    isOneOf(PROPOSAL_STATUSES)(value.status) &&
    (value.decisionRevisionRef === null || isText(value.decisionRevisionRef, 256)) &&
    typeof value.autoAcceptable === "boolean" &&
    // A rule proposal is auto-acceptable only with a provider-issued link.
    (!value.autoAcceptable ||
      value.rationaleCodes.includes("provider_link_id_equal") ||
      value.rationaleCodes.includes("provider_identifier_equal"))
  );
}
