// Step 4: commit. This is the whole of addendum 10 §5's pseudo-procedure:
//
//   authorize(actor, requestedOperation, plan.scope)
//   load immutable plan and verify request digest
//   lookup idempotency receipt in principal + operation namespace
//   if completed with identical payload: return existing receipt
//   if same key has a different payload: reject
//   verify approval bound to actor, digest, expiry and scope
//   transaction:
//     conditionally reserve operation key and verify ALL expected revisions
//     append decision revision only when that atomic guard succeeds
//     append stable audit receipt and outbox task under the same guard
//   return stable operation receipt
//
// The reservation is the FIRST statement of one D1 batch and carries every
// precondition. Every later statement is joined to it, so a failed guard
// writes nothing at all — not the receipt, not the decision, not the outbox.
// Expected revisions are therefore a condition of the write, never a preceding
// SELECT that a concurrent commit could invalidate.
import { delegatedCommandFamilyAllowed, DelegatedOperationError } from "../delegation/execution.ts";
import { assertDelegatedReversal } from "../delegation/reversal.ts";
import { ownershipReviewRequested } from "../../../domain/src/ownership-review.ts";
import {
  PENDING_POSTED_RELATION_KIND,
  pendingPostedReviewRequested,
} from "../../../domain/src/pending-posted-review.ts";
import {
  isCardDebitAccountKind,
  isCardReviewKind,
  isEconomicEventKind,
  type RelationPayload,
} from "./contract.ts";
import { canonicalDigest } from "../../../domain/src/context.ts";
import {
  economicGuardCode,
  type EconomicGuardCode,
} from "../../../domain/src/economic-contract.ts";
import {
  type ChangePlan,
  type CommandReceipt,
  type CommandStore,
  type CommitGuard,
  type MutationPlanners,
  type OperationReceiptStatus,
  type PreparedWrite,
  type Principal,
  principalCan,
} from "./contract.ts";
import { commandError, type CommandResult } from "./errors.ts";
import { loadPlan } from "./plan.ts";
import { currentRevisions } from "./simulate.ts";
import { expectedRevisionsJson } from "../operations/sql.ts";
import { resolveAndSimulate } from "../operations/targets.ts";
import type { OperationCall } from "../audit/call.ts";
import { AUDIT_IDEMPOTENCY_KEY } from "../audit/vocabulary.ts";
import { simulationCounts } from "./plan.ts";
import { instrumentCandidatePlanIsPinned } from "../operations/instrument-candidate-context.ts";
import { pairStaleRefs } from "../operations/pair-references.ts";
import { instrumentTemporalContextRequested } from "../../../domain/src/instrument-temporal.ts";
import {
  approvalConsumptionWrite,
  outboxWrite,
  planCommittedWrite,
  planStaleWrite,
  receiptExistsGuard,
  receiptReservationWrite,
} from "../../../storage-d1/src/atomic/decision-commit.ts";

const OPERATION_ID = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/u;

/**
 * The economic guard refusals (ADR 0054) a fresh plan can see: the row is
 * consumed, the fact is held under another key, the identity epoch moved, or
 * a revision the plan read moved. Any other guard code is a writer's own
 * inconsistency (`commit_failed`). Either way the code is the second ref.
 */
const GUARD_CONFLICTS: ReadonlySet<EconomicGuardCode> = new Set([
  "economic_claim_held",
  "alias_conflict",
  "identity_epoch_changed",
  "economic_commit_prior_not_superseded",
  "economic_event_live_conflict",
  "economic_revision_sealed",
]);

export interface CommitInput {
  operationId: unknown;
  principal: Principal;
  planId: unknown;
  approvalId: unknown;
  /** What the caller believes it is committing; a mismatch is a key reuse. */
  idempotencyPayloadDigest?: unknown;
  planners: MutationPlanners;
  now: string;
  /**
   * The route's audit call (ADR 0064). The commit's `applied` record is the
   * last statement of the commit batch, joined to the receipt this batch
   * reserved: a guard that fails writes neither, and a replay records nothing
   * here.
   */
  audit?: OperationCall;
}

export interface CommitOutput {
  receipt: CommandReceipt;
  /** True when this call returned a receipt an earlier call had already made. */
  replayed: boolean;
}

interface ReceiptRow {
  operation_id: string;
  principal: string;
  payload_digest: string;
  status: string;
  result_json: string;
  created_at: string;
  published_at: string | null;
}
interface ApprovalRow {
  approval_id: string;
  plan_id: string;
  plan_digest: string;
  approver_actor: string;
  scope_json: string;
  expires_at: string;
  uses_remaining: number;
}

const RECEIPT_SQL = `SELECT operation_id,principal,payload_digest,status,result_json,created_at,published_at
 FROM operation_receipts WHERE principal=?1 AND operation_id=?2`;

/** The receipt a completed operation returns, whatever else has since expired. */
export async function getReceipt(
  store: CommandStore,
  principal: string,
  operationId: unknown,
): Promise<CommandResult<{ receipt: CommandReceipt }>> {
  if (typeof operationId !== "string" || !OPERATION_ID.test(operationId))
    return commandError("invalid_command");
  const row = await store.first<ReceiptRow>(RECEIPT_SQL, [principal, operationId]);
  if (!row) return commandError("receipt_not_found");
  return { ok: true, receipt: receiptFromRow(row) };
}

function receiptFromRow(row: ReceiptRow): CommandReceipt {
  // The immutable part is stored once; the publication state is read from the
  // columns the outbox dispatcher moves, so a replay never shows a stale one.
  const stored = JSON.parse(row.result_json) as CommandReceipt;
  return {
    ...stored,
    status: row.status as OperationReceiptStatus,
    acceptedAt: row.created_at,
    publishedAt: row.published_at,
  };
}

/** What `commitPrecheck` found: the replay a completed operation answers with, or the approval to spend. */
export type CommitPrecheck = CommandResult<
  { replay: CommandReceipt } | { replay: null; approval: ApprovalRow; payloadDigest: string }
>;

/**
 * Every check `commit` makes of a loaded plan before its planner runs, in
 * its order, as pure reads. `commit` runs it after the caller's authority;
 * the MCP decision tools run the same function at `prepare` (ADR 0081), so
 * both paths give one code, one set of refs and one order for every input.
 */
export async function commitPrecheck(
  store: CommandStore,
  plan: ChangePlan,
  input: {
    operationId: string;
    principal: string;
    approvalId: unknown;
    idempotencyPayloadDigest?: unknown;
    now: string;
  },
): Promise<CommitPrecheck> {
  const { operationId } = input;
  if (!instrumentCandidatePlanIsPinned(plan)) return commandError("stale_context", [plan.planId]);
  const payloadDigest = await canonicalDigest({
    planId: plan.planId,
    approvalId: typeof input.approvalId === "string" ? input.approvalId : null,
    kind: plan.kind,
    payload: plan.payload as unknown as Record<string, unknown>,
  });
  if (
    input.idempotencyPayloadDigest !== undefined &&
    input.idempotencyPayloadDigest !== payloadDigest
  )
    return commandError("idempotency_conflict", [operationId]);

  // Before anything else: a completed operation answers with its receipt. A
  // reconnecting client must not be told to redo an accepted judgement because
  // the approval it used has since expired (addendum 10 §5).
  const existing = await store.first<ReceiptRow>(RECEIPT_SQL, [input.principal, operationId]);
  if (existing)
    return existing.payload_digest === payloadDigest
      ? { ok: true, replay: receiptFromRow(existing) }
      : commandError("idempotency_conflict", [operationId]);

  // A labelled temporal selection is not a current-only mutation. Keep exact
  // completed receipts replayable, but never create a new effect from this context.
  if (instrumentTemporalContextRequested(plan.baseContextId))
    return commandError("unsupported_semantics");

  if (Date.parse(plan.expiresAt) <= Date.parse(input.now))
    return commandError("plan_expired", [plan.planId]);
  if (plan.status !== "planned" && plan.status !== "approved")
    return commandError("plan_not_open", [plan.planId]);

  const approval = await store.first<ApprovalRow>(
    `SELECT approval_id,plan_id,plan_digest,approver_actor,scope_json,expires_at,uses_remaining
      FROM approvals WHERE approval_id=?1`,
    [typeof input.approvalId === "string" ? input.approvalId : ""],
  );
  if (!approval) return commandError("approval_not_found");
  if (approval.plan_id !== plan.planId || approval.plan_digest !== plan.planDigest)
    return commandError("stale_context", [plan.planId]);
  // The same principal must approve and commit, including delegated callers.
  if (approval.approver_actor !== input.principal) return commandError("approval_required");
  if (Date.parse(approval.expires_at) <= Date.parse(input.now))
    return commandError("approval_expired", [approval.approval_id]);
  if (approval.uses_remaining < 1)
    return commandError("approval_exhausted", [approval.approval_id]);
  const scope = JSON.parse(approval.scope_json) as string[];
  if (scope.length > 0 && !Object.keys(plan.expectedRevisions).every((ref) => scope.includes(ref)))
    return commandError("approval_scope_mismatch", [approval.approval_id]);

  // An economic-event kind commits only while its planner accepts it, checked
  // before its writer runs: a writer slot alone never opens a kind whose
  // planner is not registered (ADR 0054, G2), as `approve` checks too. An
  // override release likewise commits only while its planner finds a
  // protection to release, as `approve` checks; a release that loses it
  // between this read and the batch is refused by the reservation's
  // precondition instead (`stale_context`, in `failureReason`).
  if (isEconomicEventKind(plan.kind) || plan.kind === "identity.release-override") {
    const eligibility = await resolveAndSimulate(store, plan.kind, plan.payload);
    if (!eligibility.ok) return eligibility;
  }
  return { ok: true, replay: null, approval, payloadDigest };
}

/**
 * A delegated reversal (ADR 0063) names the still-current effect of an
 * immutable prior commit, or the commit is refused `stale_context` with
 * `revert_invalid`. `commit` checks it after `commitPrecheck`, and the MCP
 * commit tool at `prepare` in the same place.
 */
export async function reversalCheck(
  store: CommandStore,
  subject: string,
  principal: string,
  plan: ChangePlan,
  revertsAuditId: string,
): Promise<CommandResult<{ guard: CommitGuard }>> {
  try {
    return {
      ok: true,
      guard: await assertDelegatedReversal(store, subject, principal, plan, revertsAuditId),
    };
  } catch (error) {
    if (error instanceof DelegatedOperationError)
      return commandError("stale_context", [plan.planId, "revert_invalid"]);
    throw error;
  }
}

export async function commit(
  store: CommandStore,
  input: CommitInput,
): Promise<CommandResult<CommitOutput>> {
  if (typeof input.operationId !== "string" || !OPERATION_ID.test(input.operationId))
    return commandError("invalid_command");
  const operationId = input.operationId;
  const principal = input.principal;
  // Committing is `interpretation.accept`, the same capability approving needs.
  // An agent holding only `interpretation.propose` is told to hand the plan to
  // an authenticated approval path instead.
  if (
    (principal.kind !== "human" &&
      !(
        principal.kind === "delegated" &&
        input.audit?.actor.principal === principal.id &&
        input.audit.delegatedExecution?.confirmsAuditId
      )) ||
    !principalCan(principal, "interpretation.accept")
  )
    return commandError("approval_required");

  const plan = await loadPlan(store, input.planId);
  if (!plan) return commandError("plan_not_found");
  if (principal.kind === "delegated" && !delegatedCommandFamilyAllowed(input.audit, plan.kind))
    return commandError("approval_required");
  const check = await commitPrecheck(store, plan, {
    operationId,
    principal: principal.id,
    approvalId: input.approvalId,
    idempotencyPayloadDigest: input.idempotencyPayloadDigest,
    now: input.now,
  });
  if (!check.ok) return check;
  if (check.replay) return { ok: true, replayed: true, receipt: check.replay };
  const { approval, payloadDigest } = check;
  const planner = input.planners[plan.kind];
  if (!planner) return commandError("unsupported_semantics", [plan.kind]);
  // A pair reference the plan did not pin is refused before the batch; the
  // pinned ones are the batch's own guard, and an account pair's batch also
  // refuses a reference that appears in between (`connectionPairGuard`).
  const pair = await pairStaleRefs(store, plan);
  if (pair.length > 0) {
    await store.batch([planStaleWrite(plan.planId)]);
    return commandError("stale_context", [plan.planId, ...pair]);
  }

  let reversal: CommitGuard | undefined;
  const revertsAuditId = input.audit?.delegatedExecution?.revertsAuditId;
  if (revertsAuditId) {
    const reverted = await reversalCheck(
      store,
      input.audit!.actor.subject!,
      principal.id,
      plan,
      revertsAuditId,
    );
    if (!reverted.ok) return reverted;
    reversal = reverted.guard;
  }

  const expectedJson = expectedRevisionsJson(plan.expectedRevisions);
  // This command's own receipt: the same key with another payload's receipt
  // (a command that took the key since the lookup above) admits none of the
  // batch's statements.
  const receiptKey = { operationId, principal: principal.id, payloadDigest };
  const guard: CommitGuard = receiptExistsGuard(receiptKey);
  const mutation = await planner({
    store,
    plan,
    principal,
    operationId,
    payloadDigest,
    now: input.now,
    guard,
  });
  if (!mutation)
    return failureReason(
      store,
      plan,
      approval.approval_id,
      principal.id,
      operationId,
      payloadDigest,
      input.now,
    );

  const precondition =
    reversal && mutation.precondition
      ? {
          sql: `(${mutation.precondition.sql}) AND (${reversal.sql})`,
          binds: [...mutation.precondition.binds, ...reversal.binds],
        }
      : (reversal ?? mutation.precondition);

  const outboxTargets = plan.simulation.outboxTargets ?? ["identity-projection"];
  const receipt: CommandReceipt = {
    operationId,
    principal: principal.id,
    operationKind: plan.kind,
    planId: plan.planId,
    planDigest: plan.planDigest,
    payloadDigest,
    status: "accepted",
    acceptedAt: input.now,
    publishedAt: null,
    decisionRevisionId: mutation.decisionRevisionId,
    expectedRevisions: plan.expectedRevisions,
    outboxTargets,
    result: mutation.result,
  };

  const writes: PreparedWrite[] = [
    receiptReservationWrite({
      operationId,
      principal: principal.id,
      operationKind: plan.kind,
      payloadDigest,
      planId: plan.planId,
      receiptJson: JSON.stringify(receipt),
      now: input.now,
      approvalId: approval.approval_id,
      expectedRevisionsJson: expectedJson,
      ...(precondition ? { precondition } : {}),
    }),
    ...mutation.writes,
    approvalConsumptionWrite(approval.approval_id, receiptKey),
    planCommittedWrite(plan.planId, receiptKey),
    ...outboxTargets.map((target) =>
      outboxWrite(mutation.decisionRevisionId, receiptKey, target, input.now),
    ),
  ];
  if (input.audit)
    writes.push(
      input.audit.effect(
        {
          targetRef: `plan:${plan.planId}`,
          refs: [`operation:${operationId}`, `decision:${mutation.decisionRevisionId}`],
          // The caller's key names the commit; one the audit key pattern does
          // not admit is kept only as the `operation:` reference.
          idempotencyKey: AUDIT_IDEMPOTENCY_KEY.test(operationId) ? operationId : null,
          payloadDigest,
          diff: {
            kind: "decision",
            decisionRevisions: 1,
            commitSeq: null,
            counts: simulationCounts(plan.simulation),
          },
        },
        {
          sql: `EXISTS(SELECT 1 FROM operation_receipts
            WHERE operation_id=? AND principal=? AND created_at=? AND payload_digest=?)`,
          binds: [operationId, principal.id, input.now, payloadDigest],
        },
        { kind: "target-ref", ref: `operation:${operationId}` },
      ),
    );

  let results: Awaited<ReturnType<CommandStore["batch"]>>;
  try {
    results = await store.batch(writes);
  } catch (error) {
    // D1 rolled the batch back whole. An identical command that committed
    // since the lookup above left this command's own receipt, and a writer
    // whose statements are not idempotent on their own rows (the settlement
    // writer's ledger row, an economic claim) fails on what that command
    // wrote: the answer is its receipt, as for any replay.
    const raced = await store.first<ReceiptRow>(RECEIPT_SQL, [principal.id, operationId]);
    if (raced?.payload_digest === payloadDigest)
      return { ok: true, replayed: true, receipt: receiptFromRow(raced) };
    // A CORE 0070 trigger refused the batch. Its closed code is the answer;
    // the message itself never leaves here. Any other error is not this
    // commit's to explain.
    const code = economicGuardCode(error instanceof Error ? error.message : String(error));
    if (code === null) throw error;
    return commandError(GUARD_CONFLICTS.has(code) ? "stale_context" : "commit_failed", [
      plan.planId,
      code,
    ]);
  }
  if (input.audit) input.audit.settle(results.at(-1)?.changes);
  if (results[0]?.changes === 1) return { ok: true, replayed: false, receipt };
  const failure = await failureReason(
    store,
    plan,
    approval.approval_id,
    principal.id,
    operationId,
    payloadDigest,
    input.now,
    mutation.precondition,
  );
  // A raced exact receipt is still a replay; a changed original effect is stale.
  if (
    !failure.ok &&
    reversal &&
    !(await store.first("SELECT 1 AS valid WHERE " + reversal.sql, reversal.binds))
  )
    return commandError("stale_context", [plan.planId, "revert_invalid"]);
  return failure;
}

/** Nothing was written. Name the precondition that failed without guessing. */
async function failureReason(
  store: CommandStore,
  plan: ChangePlan,
  approvalId: string,
  principal: string,
  operationId: string,
  payloadDigest: string,
  now: string,
  precondition?: CommitGuard,
): Promise<CommandResult<CommitOutput>> {
  const concurrent = await store.first<ReceiptRow>(RECEIPT_SQL, [principal, operationId]);
  if (concurrent)
    return concurrent.payload_digest === payloadDigest
      ? { ok: true, replayed: true, receipt: receiptFromRow(concurrent) }
      : commandError("idempotency_conflict", [operationId]);
  const current = await currentRevisions(store, plan.expectedRevisions);
  const moved = Object.entries(plan.expectedRevisions).filter(
    ([ref, revision]) => current[ref] !== revision,
  );
  if (moved.length > 0) {
    await store.batch([planStaleWrite(plan.planId)]);
    return commandError("stale_context", [plan.planId, ...moved.map(([ref]) => ref)]);
  }
  const pair = await pairStaleRefs(store, plan);
  if (pair.length > 0) {
    await store.batch([planStaleWrite(plan.planId)]);
    return commandError("stale_context", [plan.planId, ...pair]);
  }
  const approval = await store.first<ApprovalRow>(
    "SELECT approval_id,plan_id,plan_digest,approver_actor,scope_json,expires_at,uses_remaining FROM approvals WHERE approval_id=?1",
    [approvalId],
  );
  if (!approval) return commandError("approval_not_found");
  if (Date.parse(approval.expires_at) <= Date.parse(now))
    return commandError("approval_expired", [approvalId]);
  if (approval.uses_remaining < 1) return commandError("approval_exhausted", [approvalId]);
  const stored = await store.first<{ status: string }>(
    "SELECT status FROM change_plans WHERE plan_id=?1",
    [plan.planId],
  );
  if (stored && stored.status !== "planned" && stored.status !== "approved")
    return commandError("plan_not_open", [plan.planId]);
  // A review kind's eligibility is its planner's: re-simulating names the
  // blocker (or `unsupported_semantics` while no planner is registered).
  if (
    plan.kind === "card-settlement.accept" ||
    isCardReviewKind(plan.kind) ||
    isCardDebitAccountKind(plan.kind) ||
    isEconomicEventKind(plan.kind) ||
    ((plan.kind === "relation.accept" || plan.kind === "relation.reject") &&
      (ownershipReviewRequested((plan.payload as RelationPayload).evidenceRefs) ||
        pendingPostedReviewRequested((plan.payload as RelationPayload).evidenceRefs) ||
        (plan.payload as RelationPayload).relationKind === PENDING_POSTED_RELATION_KIND))
  ) {
    const eligibility = await resolveAndSimulate(store, plan.kind, plan.payload);
    if (!eligibility.ok) return eligibility;
    // A setting record still plans, but no longer with the owner-default
    // sides it pinned (ADR 0139, amendment 2026-12-12): a claim of the other
    // role, a contradiction or a remapping moved no pinned revision, yet the
    // plan is no longer the one a fresh plan makes.
    if (isCardDebitAccountKind(plan.kind)) {
      const fresh = eligibility.resolved.expectedRevisions;
      const changed = [
        ...Object.keys(plan.expectedRevisions).filter((ref) => !(ref in fresh)),
        ...Object.keys(fresh).filter((ref) => !(ref in plan.expectedRevisions)),
      ].sort();
      if (changed.length > 0) {
        await store.batch([planStaleWrite(plan.planId)]);
        return commandError("stale_context", [plan.planId, ...changed]);
      }
    }
  }
  // The operation id is taken by another principal: the key namespace is
  // global, so the caller must choose a new one rather than reuse this.
  const taken = await store.first<{ operation_id: string }>(
    "SELECT operation_id FROM operation_receipts WHERE operation_id=?1",
    [operationId],
  );
  if (taken) return commandError("idempotency_conflict", [operationId]);
  // The operation id is taken in the decision ledger by a route that keeps
  // no receipt (the direct identity command or the rule acceptance of a
  // reconciliation proposal): its decision ids derive from the same key, so
  // the reservation refuses it.
  const ledger = await store.first<{ operation_id: string }>(
    "SELECT operation_id FROM decision_operations WHERE operation_id=?1",
    [operationId],
  );
  if (ledger) return commandError("idempotency_conflict", [operationId]);
  // The planner's own condition on the reservation no longer holds: the
  // subject moved in a way the expected revisions do not count (an override
  // release that another release already ended keeps its mapping revision).
  if (
    precondition &&
    !(await store.first("SELECT 1 AS valid WHERE " + precondition.sql, precondition.binds))
  )
    return commandError("stale_context", [plan.planId]);
  return commandError("commit_failed", [plan.planId]);
}
