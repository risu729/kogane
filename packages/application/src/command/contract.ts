// The change lifecycle contract: what a plan is, who may act on one, and the
// ports the application layer needs from a store and from the domain writers.
//
// Nothing here reaches for Cloudflare types, a database driver or HTTP. The
// store is structural (`{ sql, binds }` in, row objects out) so the same code
// runs against D1 in a Worker and against a test double.
import { isOneOf, isRecord, isText } from "../../../domain/src/guards.ts";
import type { OwnershipSelfDeclaration } from "../../../domain/src/ownership-declaration.ts";
import { RELATION_KINDS, type RelationKind } from "../../../domain/src/decisions.ts";
import { validLocalDateText } from "../../../domain/src/time.ts";
import {
  CARD_PURCHASE_EXCLUSION_REASONS,
  type CardPurchaseExclusionReason,
  isCardEventIdOfKind,
  isCardInstallmentObligationId,
  isCardInstallmentPortionKey,
  isCardInstallmentPortionRef,
  isCardPurchaseEventId,
  isCardRefundAllocationId,
  isPortionList,
} from "../../../domain/src/card-purchase-review.ts";
import {
  ECONOMIC_EVENT_COMMAND_KINDS,
  type EconomicEventCommandKind,
  type EconomicEventCommandPayload,
  isEconomicEventCommandKind,
  validEconomicEventCommandPayload,
} from "../../../domain/src/economic-event-commands.ts";
import {
  CARD_DEBIT_ACCOUNT_SETTING_KINDS,
  type CardDebitAccountSettingKind,
  type CardDebitAccountSettingPayload,
  isCardDebitAccountSettingKind,
  validCardDebitAccountSettingPayload,
} from "../../../domain/src/card-debit-account-setting.ts";

/**
 * The closed list of change kinds. There is no external money action here and
 * none is added by configuration: a new kind is a reviewed code change.
 */
export const CHANGE_KINDS = [
  "identity.assign",
  "identity.release-override",
  "relation.accept",
  "relation.reject",
  "card-settlement.accept",
  "card-settlement.reject",
  "card-settlement.withdraw",
  "card-purchase.exclude",
  "card-purchase.restore",
  "card-refund.allocate",
  "card-refund.withdraw",
  "card-installment.link",
  "card-installment.unlink",
  ...ECONOMIC_EVENT_COMMAND_KINDS,
  ...CARD_DEBIT_ACCOUNT_SETTING_KINDS,
] as const;
export type ChangeKind = (typeof CHANGE_KINDS)[number];

/**
 * The card purchase review kinds (ADR 0017, CORE 0051). The schema and the
 * payload contract exist; a kind is plannable only once its planner is
 * registered in `REVIEW_PLANNERS`, and until then planning it is refused with
 * `unsupported_semantics` before any row is written.
 */
export const CARD_REVIEW_KINDS = [
  "card-purchase.exclude",
  "card-purchase.restore",
  "card-refund.allocate",
  "card-refund.withdraw",
  "card-installment.link",
  "card-installment.unlink",
] as const satisfies readonly ChangeKind[];
export type CardReviewKind = (typeof CARD_REVIEW_KINDS)[number];

export function isCardReviewKind(kind: unknown): kind is CardReviewKind {
  return isOneOf(CARD_REVIEW_KINDS)(kind);
}

/**
 * The economic-event command kinds (ADR 0054, G2; CORE 0071); only the
 * withdrawal has a planner and a writer (ADR 0152). A kind is plannable only once its planner is registered in
 * `ECONOMIC_EVENT_PLANNERS`; until then planning, simulating, approving and
 * committing one are refused with `unsupported_semantics` for every
 * principal, before any row is written. The reserved
 * `economic-event.resolve-identity` is not a change kind.
 */
export { ECONOMIC_EVENT_COMMAND_KINDS };
export type { EconomicEventCommandKind, EconomicEventCommandPayload };
export function isEconomicEventKind(kind: unknown): kind is EconomicEventCommandKind {
  return isEconomicEventCommandKind(kind);
}

/**
 * The per-card debit account setting kinds (ADR 0139, CORE 0126): the
 * owner's record of which bank account pays a card's bills in a due-date
 * period, its end, and its withdrawal.
 */
export { CARD_DEBIT_ACCOUNT_SETTING_KINDS };
export type { CardDebitAccountSettingKind, CardDebitAccountSettingPayload };
export function isCardDebitAccountKind(kind: unknown): kind is CardDebitAccountSettingKind {
  return isCardDebitAccountSettingKind(kind);
}

export const IDENTITY_SUBJECTS = ["account", "instrument"] as const;
export type IdentitySubject = (typeof IDENTITY_SUBJECTS)[number];

export interface IdentityAssignPayload {
  subject: IdentitySubject;
  referenceId: string;
  targetId: string;
  reason: string;
  /** Candidate provenance; direct manual assignments omit it. */
  candidate?: {
    candidateId: string;
    anchorIdentifierId: string;
    anchorMappingRevision: number;
    subjectMappingRevision: number;
  };
}
export interface IdentityReleasePayload {
  subject: IdentitySubject;
  referenceId: string;
  reason: string;
}
export interface RelationPayload {
  relationKind: RelationKind;
  fromRef: string;
  toRef: string;
  validFrom: string | null;
  validTo: string | null;
  evidenceRefs: string[];
  reason: string;
}
export interface CardSettlementPayload {
  proposalId: string;
  reason: string;
}
/** `card-purchase.exclude`: this row is not a purchase, for a closed reason. */
export interface CardPurchaseExcludePayload {
  eventId: string;
  reasonCode: CardPurchaseExclusionReason;
  reason: string;
}
/** `card-purchase.restore`: undo a live exclusion. */
export interface CardPurchaseRestorePayload {
  eventId: string;
  reason: string;
}
/** `card-refund.allocate`: this refund belongs to that purchase. */
export interface CardRefundAllocatePayload {
  refundEventId: string;
  purchaseEventId: string;
  reason: string;
}
/** `card-refund.withdraw`: withdraw one live refund allocation. */
export interface CardRefundWithdrawPayload {
  allocationId: string;
  reason: string;
}
/** `card-installment.link`: these later portion rows belong to that obligation. */
export interface CardInstallmentLinkPayload {
  obligationId: string;
  portionRefs: string[];
  reason: string;
}
/** `card-installment.unlink`: release these linked portion keys from that obligation. */
export interface CardInstallmentUnlinkPayload {
  obligationId: string;
  portionKeys: string[];
  reason: string;
}
export type CardReviewPayload =
  | CardPurchaseExcludePayload
  | CardPurchaseRestorePayload
  | CardRefundAllocatePayload
  | CardRefundWithdrawPayload
  | CardInstallmentLinkPayload
  | CardInstallmentUnlinkPayload;
export type ChangePayload =
  | IdentityAssignPayload
  | IdentityReleasePayload
  | RelationPayload
  | CardSettlementPayload
  | CardReviewPayload
  | EconomicEventCommandPayload
  | CardDebitAccountSettingPayload;

const REASON_MAX = 1000;

/**
 * Payload validators reject unknown keys, so a caller cannot smuggle a field
 * the server would later read — in particular no caller-supplied "impact",
 * "approved" or "expectedRevisions": those are server facts (addendum 10 §5).
 */
export function validPayload(kind: ChangeKind, value: unknown): value is ChangePayload {
  if (!isRecord(value)) return false;
  const reason = isText(value.reason, REASON_MAX) && value.reason.trim() !== "";
  if (kind.startsWith("card-settlement.")) {
    return exactKeys(value, ["proposalId", "reason"]) && isText(value.proposalId, 512) && reason;
  }
  if (isCardReviewKind(kind)) return reason && validCardReviewPayload(kind, value);
  // Exact keys, a closed family and the same reason rule (economic-event-commands.ts).
  if (isEconomicEventKind(kind)) return validEconomicEventCommandPayload(kind, value);
  if (isCardDebitAccountKind(kind)) return validCardDebitAccountSettingPayload(kind, value);
  if (kind === "identity.assign" || kind === "identity.release-override") {
    const assign = kind === "identity.assign";
    const candidate = assign && Object.hasOwn(value, "candidate");
    const keys = assign
      ? ["subject", "referenceId", "targetId", "reason", ...(candidate ? ["candidate"] : [])]
      : ["subject", "referenceId", "reason"];
    return (
      exactKeys(value, keys) &&
      isOneOf(IDENTITY_SUBJECTS)(value.subject) &&
      isText(value.referenceId, 512) &&
      (!assign || isText(value.targetId, 512)) &&
      (!candidate ||
        (value.subject === "instrument" &&
          isRecord(value.candidate) &&
          exactKeys(value.candidate, [
            "candidateId",
            "anchorIdentifierId",
            "anchorMappingRevision",
            "subjectMappingRevision",
          ]) &&
          isText(value.candidate.candidateId, 512) &&
          isText(value.candidate.anchorIdentifierId, 128) &&
          value.candidate.anchorIdentifierId !== value.referenceId &&
          Number.isSafeInteger(value.candidate.anchorMappingRevision) &&
          (value.candidate.anchorMappingRevision as number) > 0 &&
          Number.isSafeInteger(value.candidate.subjectMappingRevision) &&
          (value.candidate.subjectMappingRevision as number) > 0)) &&
      reason
    );
  }
  return (
    exactKeys(value, [
      "relationKind",
      "fromRef",
      "toRef",
      "validFrom",
      "validTo",
      "evidenceRefs",
      "reason",
    ]) &&
    isOneOf(RELATION_KINDS)(value.relationKind) &&
    isText(value.fromRef, 512) &&
    isText(value.toRef, 512) &&
    value.fromRef !== value.toRef &&
    optionalDate(value.validFrom) &&
    optionalDate(value.validTo) &&
    (value.validFrom === null || value.validTo === null || value.validFrom <= value.validTo) &&
    Array.isArray(value.evidenceRefs) &&
    value.evidenceRefs.length <= 100 &&
    value.evidenceRefs.every((ref) => isText(ref, 512)) &&
    new Set(value.evidenceRefs).size === value.evidenceRefs.length &&
    reason
  );
}

/** Exact keys and closed id shapes per review kind; the reason is checked by the caller. */
function validCardReviewPayload(kind: CardReviewKind, value: Record<string, unknown>): boolean {
  switch (kind) {
    case "card-purchase.exclude":
      return (
        exactKeys(value, ["eventId", "reasonCode", "reason"]) &&
        isCardPurchaseEventId(value.eventId) &&
        isOneOf(CARD_PURCHASE_EXCLUSION_REASONS)(value.reasonCode)
      );
    case "card-purchase.restore":
      return exactKeys(value, ["eventId", "reason"]) && isCardPurchaseEventId(value.eventId);
    case "card-refund.allocate":
      return (
        exactKeys(value, ["refundEventId", "purchaseEventId", "reason"]) &&
        isCardEventIdOfKind(value.refundEventId, "refund") &&
        isCardEventIdOfKind(value.purchaseEventId, "purchase")
      );
    case "card-refund.withdraw":
      return (
        exactKeys(value, ["allocationId", "reason"]) && isCardRefundAllocationId(value.allocationId)
      );
    case "card-installment.link":
      return (
        exactKeys(value, ["obligationId", "portionRefs", "reason"]) &&
        isCardInstallmentObligationId(value.obligationId) &&
        isPortionList(value.portionRefs, isCardInstallmentPortionRef)
      );
    case "card-installment.unlink":
      return (
        exactKeys(value, ["obligationId", "portionKeys", "reason"]) &&
        isCardInstallmentObligationId(value.obligationId) &&
        isPortionList(value.portionKeys, isCardInstallmentPortionKey)
      );
  }
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => own.includes(key));
}

/** Null, or a calendar day `YYYY-MM-DD` (`2026-02-30` and `2026-13-01` are not days). */
function optionalDate(value: unknown): value is string | null {
  return value === null || validLocalDateText(value);
}

export function isChangeKind(value: unknown): value is ChangeKind {
  return isOneOf(CHANGE_KINDS)(value);
}

// ── principals and grants ───────────────────────────────────────────────

/**
 * The minimum-privilege set of addendum 10 §2 that this change lifecycle
 * needs. `interpretation.accept` is what an approval requires; agents get
 * `interpretation.propose` only, so they can plan and simulate but never
 * approve or commit.
 */
export const COMMAND_CAPABILITIES = ["interpretation.propose", "interpretation.accept"] as const;
export type CommandCapability = (typeof COMMAND_CAPABILITIES)[number];

const PRINCIPAL_KINDS = ["human", "agent", "delegated"] as const;
export type PrincipalKind = (typeof PRINCIPAL_KINDS)[number];

/** Always built from a server-verified identity, never from a request body. */
export interface Principal {
  id: string;
  kind: PrincipalKind;
  verification: "server";
  capabilities: readonly CommandCapability[];
}

export function principalCan(principal: Principal, capability: CommandCapability): boolean {
  return principal.capabilities.includes(capability);
}

/**
 * How a verified subject is refused. `subject_not_granted` is the caller's
 * answer — the deployment is configured and its allow-lists do not name this
 * subject. `grants_misconfigured` is the deployment's own: the grant
 * configuration cannot be read, so it grades nobody. Both are
 * `CommandErrorCode`s, so one status table serves every adapter.
 */
export const SUBJECT_DENIAL_CODES = ["subject_not_granted", "grants_misconfigured"] as const;
export type SubjectDenialCode = (typeof SUBJECT_DENIAL_CODES)[number];

export interface PrincipalGranted {
  ok: true;
  principal: Principal;
}
export interface PrincipalDenied {
  ok: false;
  code: SubjectDenialCode;
  /** Set only for `grants_misconfigured`; a code, never a configured value. */
  problem?: GrantConfigProblem;
}
export type PrincipalResolution = PrincipalGranted | PrincipalDenied;

/**
 * Why a deployment's grant configuration cannot be used. A code only: no
 * variable value, no subject and no parser message ever leaves the resolver,
 * because these codes are logged and the caller-facing one is returned.
 */
export const GRANT_CONFIG_PROBLEMS = [
  /** `OPERATOR_SUBJECTS` is not a JSON array of non-empty bounded strings. */
  "operator_subjects_invalid",
  /** `AGENT_GRANTS` is not a JSON array of non-empty bounded strings. */
  "agent_grants_invalid",
  /** A subject appears in both lists, so its role is undefined. */
  "subject_in_both_lists",
] as const;
export type GrantConfigProblem = (typeof GRANT_CONFIG_PROBLEMS)[number];

/**
 * Where grants come from. A08 replaces the configured loader with its grant
 * registry; the contract it must satisfy is this one function.
 *
 * It answers a *resolution*, not a principal: a subject the deployment does
 * not grant, and a deployment whose grant configuration cannot be read, both
 * have to be refusals. A loader that had to return a `Principal` would have to
 * invent a default role for them, which is the widening `grants.ts` describes.
 */
export interface GrantLoader {
  principalFor(subject: string): PrincipalResolution;
}

// ── store port ──────────────────────────────────────────────────────────

/** One statement of a batch. The application layer never runs raw caller text. */
// Statement execution lives with the driver (packages/storage-d1, U05); the
// lifecycle only names it. One definition, so a write list this package builds
// and a batch that package runs cannot drift apart.
import type { SqlWrite } from "../../../storage-d1/src/core/operations.ts";
import type { BatchOutcome, CommandStore } from "../../../storage-d1/src/core/command-store.ts";

export type PreparedWrite = SqlWrite;
export type { BatchOutcome, CommandStore };

// ── plans, simulations, approvals, receipts ─────────────────────────────

/** `{ subjectRef: revision }`; the revision every commit re-verifies in-batch. */
export type ExpectedRevisions = Record<string, number>;

export interface PlanTarget {
  /** `account_mapping:<ref>`, `instrument_mapping:<ref>` or `relation:<kind>|<from>|<to>`. */
  subjectRef: string;
  currentRevision: number;
  /** What the subject resolves to today; null when it resolves to nothing yet. */
  currentTargetRef: string | null;
  /** What the plan would make it resolve to. */
  proposedTargetRef: string | null;
}

/**
 * Server-computed impact. Counts, identifiers and reason codes only: no
 * amounts, no provider text (addendum 10 §4, addendum 12 §5).
 */
export interface Simulation {
  kind: ChangeKind;
  targets: PlanTarget[];
  before: { attributedObservations: number; relations: number };
  after: { attributedObservations: number; relations: number };
  /** Read models and snapshots this change makes stale. */
  invalidations: string[];
  /** Source ids whose scope the change touches; never a hidden scope. */
  affectedScopes: string[];
  /** Sealed identity runs whose attribution the change moves. */
  affectedParseRuns: number;
  /** Outbox targets a commit of this plan would enqueue. */
  outboxTargets: OutboxTarget[];
  /** Explicit provenance of a card-ownership review; never a provider proof. */
  ownershipDeclaration?: OwnershipSelfDeclaration;
}

export const OUTBOX_TARGETS = [
  "identity-projection",
  "balance-projection",
  "agent-notify",
] as const;
export type OutboxTarget = (typeof OUTBOX_TARGETS)[number];

const PLAN_STATUSES = ["planned", "approved", "committed", "stale", "rejected"] as const;
export type PlanStatus = (typeof PLAN_STATUSES)[number];

export interface ChangePlan {
  planId: string;
  planDigest: string;
  kind: ChangeKind;
  payload: ChangePayload;
  baseContextId: string;
  expectedRevisions: ExpectedRevisions;
  simulation: Simulation;
  createdBy: string;
  createdAt: string;
  expiresAt: string;
  status: PlanStatus;
}

export interface ApprovalReceipt {
  approvalId: string;
  planId: string;
  planDigest: string;
  approverActor: string;
  approverVerification: "server";
  scope: string[];
  expiresAt: string;
  usesRemaining: number;
  createdAt: string;
}

const OPERATION_RECEIPT_STATUSES = ["accepted", "published", "failed"] as const;
export type OperationReceiptStatus = (typeof OPERATION_RECEIPT_STATUSES)[number];

/**
 * The stable receipt. `accepted` says the judgement is durable; `published`
 * says every outbox target of that judgement has been processed. A UI or an
 * agent must not read `accepted` as "every screen is up to date".
 */
export interface CommandReceipt {
  operationId: string;
  principal: string;
  operationKind: ChangeKind;
  planId: string;
  planDigest: string;
  payloadDigest: string;
  status: OperationReceiptStatus;
  acceptedAt: string;
  publishedAt: string | null;
  decisionRevisionId: string;
  expectedRevisions: ExpectedRevisions;
  outboxTargets: OutboxTarget[];
  /** Identifiers of what the mutation wrote; never amounts. */
  result: Record<string, unknown>;
}

// ── mutation planner port ───────────────────────────────────────────────

/** A SQL fragment every write of the commit batch is joined to. */
export interface CommitGuard {
  sql: string;
  binds: readonly unknown[];
}

export interface MutationInput {
  store: CommandStore;
  plan: ChangePlan;
  principal: Principal;
  operationId: string;
  /**
   * The digest the receipt reservation records for this operation: with the
   * plan id it names this payload's receipt, so an economic writer's entry
   * (`receiptEntry`, ADR 0054) is true only for the batch that reserved it.
   */
  payloadDigest: string;
  now: string;
  guard: CommitGuard;
}

export interface MutationWrites {
  /** Trusted domain eligibility predicate, checked atomically before reserving any receipt. */
  precondition?: CommitGuard;
  /** Appended to the commit batch in order; each is guarded. */
  writes: PreparedWrite[];
  decisionRevisionId: string;
  result: Record<string, unknown>;
}

/**
 * How one change kind is written. The identity kinds are supplied by the
 * observation pipeline so the commit reuses `executeIdentityCommand`'s
 * statements rather than a second copy of them.
 */
export type MutationPlanner = (input: MutationInput) => Promise<MutationWrites | null>;
export type MutationPlanners = Partial<Record<ChangeKind, MutationPlanner>>;

/** Deterministic row key: a prefix and a SHA-256 over the JSON of the parts. */
export async function commandKey(prefix: string, parts: unknown[]): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(parts)),
  );
  return `${prefix}_${Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("")}`;
}
