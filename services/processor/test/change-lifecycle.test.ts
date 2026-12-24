// The change lifecycle (migration 0031, architecture addendum A09): plan →
// simulate → approve → commit, idempotency receipts, expected revisions
// verified inside the write transaction, and the decision outbox that turns an
// accepted judgement into a published one. Synthetic rows only; no amounts.
//
// Acceptance: SC17 (a plan pinned to rev7 cannot be approved or committed once
// a concurrent change made it rev8, and re-simulating yields a new digest),
// AT69 (a changed plan is refused), AT70 (parallel commits, lost responses,
// resends, and an expired approval on an already committed operation).
import { afterAll, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import type { IdentityInput, IdentityPlan } from "../../../packages/identity/src/types.ts";
import {
  approve,
  assertDelegatedReversal,
  prepareDelegatedOperation,
  confirmDelegatedOperation,
  OperationCall as Call,
  type DelegatedPrincipal,
  type OperationName,
  CARD_REVIEW_KINDS,
  CHANGE_KINDS,
  commit,
  ECONOMIC_EVENT_COMMAND_KINDS,
  createPlan,
  d1CommandStore,
  getReceipt,
  loadPlan,
  simulate,
  type ChangePlan,
  type CommandStore,
  type MutationInput,
  type OperationCall,
  type Principal,
} from "../../../packages/application/src/index.ts";
import { balanceProjectionOutboxProcessor } from "../src/balance-projection-job.ts";
import {
  cardReviewMutation,
  changeMutationPlanners,
  economicEventMutation,
} from "../src/change-commands.ts";
import { completedOutcome, dispatchDecisionOutbox } from "../src/decision-outbox.ts";
import { executeIdentityCommand } from "../src/identity-commands.ts";
import { acceptProposal } from "../src/reconciliation-commands.ts";
import {
  IDENTITY_POLICY_VERSION,
  identifyParse,
  type IdentityResolver,
} from "../src/identity-store.ts";
import {
  LAYER_A_SQL,
  layerBMigrations,
  migrationDir,
  publishParse,
  racedBeforeBatch,
  seedArtifact,
  splitSql,
  startPipeline,
} from "./harness.ts";
import { canonicalDigest } from "../../../packages/domain/src/context.ts";
import { envelopeHeaders, testCall } from "./audit-envelope.ts";
import { maskRandomTokens } from "../../../packages/application/test/random-tokens.ts";
import { settledTest } from "./support/settle.ts";

let mf: Miniflare;
let env: Env;
let db: D1Database;
let store: CommandStore;
// Started while the module loads, never in a hook (test/support/settle.ts).
({ mf, env } = await startPipeline());
db = env.DB;
store = d1CommandStore(db);
const test = settledTest();
afterAll(async () => {
  await mf?.dispose();
});

const PRODUCER = "collector-r2-importer";
const operator: Principal = {
  id: "operator@synthetic.test",
  kind: "human",
  verification: "server",
  capabilities: ["interpretation.propose", "interpretation.accept"],
};
const agent: Principal = {
  id: "agent-proposer",
  kind: "agent",
  verification: "server",
  capabilities: ["interpretation.propose"],
};
const NOW = "2098-01-01T00:00:00.000Z";
const later = (seconds: number) => new Date(Date.parse(NOW) + seconds * 1000).toISOString();

const resolver: IdentityResolver = (input: IdentityInput): IdentityPlan => ({
  account: {
    key: [input.sourceAccount],
    label: "rule label",
    role: "deposit",
    status: "provider-local",
    reason: "synthetic-test-policy",
  },
  instruments: [
    {
      role: "unit",
      kind: "money",
      namespace: "iso4217",
      scope: "global",
      value: "JPY",
      label: "JPY",
      status: "identified",
      reason: "synthetic-test-policy",
      details: {},
    },
  ],
  issues: [],
});

async function seedParse(id: number, sourceAccount: string, observations = 2, publish = true) {
  await seedArtifact(env, id, "smbc-bank", "synthetic", `synthetic-${id}.json`, { id });
  await db.batch([
    db
      .prepare(
        "INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json) VALUES(?,?,'synthetic','1','2098-01-01','pending','[]')",
      )
      .bind(id, id),
    db
      .prepare(
        "INSERT INTO balance_observations(parse_run_id,source_account,metric,instrument,raw_locator,extra_json) SELECT ?,?,'synthetic_balance','JPY','synthetic:'||?||':'||value,'{}' FROM json_each(?)",
      )
      .bind(
        id,
        sourceAccount,
        id,
        JSON.stringify(Array.from({ length: observations }, (_, i) => i)),
      ),
    db.prepare("UPDATE parse_runs SET status='ok' WHERE id=?").bind(id),
  ]);
  if (publish) await publishParse(db, id);
  await identifyParse(
    db,
    { id, artifact_id: id, source_id: "smbc-bank", producer_id: PRODUCER, fetch_run_id: id },
    resolver,
  );
  const mapping = (await db
    .prepare(
      "SELECT m.source_account_id AS ref, m.account_id, m.revision FROM current_account_mappings m JOIN current_identity_observations o ON o.source_account_id=m.source_account_id WHERE o.parse_run_id=? LIMIT 1",
    )
    .bind(id)
    .first<{ ref: string; account_id: string; revision: number }>())!;
  return mapping;
}

async function target(id: string, label = "operator target") {
  await db
    .prepare("INSERT OR IGNORE INTO accounts VALUES(?,?,'deposit','identified')")
    .bind(id, label)
    .run();
  return id;
}

interface Counts {
  plans: number;
  approvals: number;
  receipts: number;
  outbox: number;
  decisions: number;
  operations: number;
  mappings: number;
  relations: number;
}

async function counts(): Promise<Counts> {
  const row = await db
    .prepare(`SELECT
      (SELECT count(*) FROM change_plans) AS plans,
      (SELECT count(*) FROM approvals) AS approvals,
      (SELECT count(*) FROM operation_receipts) AS receipts,
      (SELECT count(*) FROM decision_outbox) AS outbox,
      (SELECT count(*) FROM decision_revisions) AS decisions,
      (SELECT count(*) FROM decision_operations) AS operations,
      (SELECT count(*) FROM account_mappings) AS mappings,
      (SELECT count(*) FROM entity_relations) AS relations`)
    .first<Counts>();
  return row!;
}

async function planFor(
  ref: string,
  targetId: string,
  actor: Principal = operator,
  now = NOW,
): Promise<ChangePlan> {
  const result = await createPlan(
    "identity.assign",
    { subject: "account", referenceId: ref, targetId, reason: "operator corrected the mapping" },
    { actor, baseContextId: "identity-current-v1", now, ttlSeconds: 900 },
    store,
  );
  if (!result.ok) throw new Error(`plan failed: ${result.error}`);
  return result.plan;
}

async function approveFor(plan: ChangePlan, now = NOW) {
  const result = await approve(store, {
    planId: plan.planId,
    planDigest: plan.planDigest,
    actor: operator,
    scope: [],
    ttlSeconds: 600,
    now,
  });
  if (!result.ok) throw new Error(`approve failed: ${result.error}`);
  return result.approval;
}

const commitWith = (
  operationId: string,
  plan: ChangePlan,
  approvalId: string,
  now = NOW,
  principal: Principal = operator,
) =>
  commit(store, {
    operationId,
    principal,
    planId: plan.planId,
    approvalId,
    planners: changeMutationPlanners(db),
    now,
  });

test("a plan records the revisions it was read at and a server-computed impact, never the caller's", async () => {
  const mapping = await seedParse(200, "smbc-bank:plan-1", 3);
  const plan = await planFor(mapping.ref, await target("target-plan-1"));
  expect(plan.planId).toMatch(/^[0-9a-f]{64}$/u);
  expect(plan.status).toBe("planned");
  expect(plan.expectedRevisions).toEqual({ [`account_mapping:${mapping.ref}`]: 1 });
  expect(plan.simulation.before.attributedObservations).toBe(3);
  expect(plan.simulation.after.attributedObservations).toBe(3);
  expect(plan.simulation.affectedParseRuns).toBe(1);
  expect(plan.simulation.affectedScopes).toEqual(["smbc-bank"]);
  expect(plan.simulation.targets).toEqual([
    {
      subjectRef: `account_mapping:${mapping.ref}`,
      currentRevision: 1,
      currentTargetRef: mapping.account_id,
      proposedTargetRef: "target-plan-1",
    },
  ]);
  expect(plan.simulation.outboxTargets).toEqual(["identity-projection", "balance-projection"]);
  // Counts and identifiers only: nothing in a simulation carries an amount.
  expect(JSON.stringify(plan.simulation)).not.toMatch(/amount|currency|JPY/iu);
  // Planning the same change twice over unchanged data is the same plan.
  const again = await planFor(mapping.ref, "target-plan-1");
  expect(again.planId).toBe(plan.planId);
  const report = await simulate(plan, store);
  expect(report.ok && report.report.stale).toBe(false);
  expect(report.ok && report.report.resimulatedPlanId).toBe(plan.planId);
});

test("an unadopted successful parse is not part of the difference an operator approves", async () => {
  const mapping = await seedParse(220, "smbc-bank:gate", 2);
  const before = await planFor(mapping.ref, await target("target-gate"));
  expect(before.simulation.before.attributedObservations).toBe(2);
  // A second successful run over the same reference that the publication gate
  // has not adopted. It is a future candidate: no normal reader sees it, so it
  // must not appear in the count a human approves (docs/publication-gate.md).
  await seedParse(221, "smbc-bank:gate", 5, false);
  const unadopted = await simulate(before, store);
  expect(unadopted.ok && unadopted.report.simulation.before.attributedObservations).toBe(2);
  expect(unadopted.ok && unadopted.report.stale).toBe(false);
  // Adopting it is what brings its rows into the difference, and that is a
  // fresh simulation: the stored plan is immutable and keeps its own numbers.
  await publishParse(db, 221);
  const adopted = await simulate(before, store);
  expect(adopted.ok && adopted.report.simulation.before.attributedObservations).toBe(7);
  expect((await loadPlan(store, before.planId))!.simulation.before.attributedObservations).toBe(2);
});

test("SC17/AT69: a plan pinned to rev7 is refused once a concurrent change made it rev8, and re-simulation is a different plan", async () => {
  const mapping = await seedParse(201, "smbc-bank:sc17");
  const first = await target("target-sc17-a");
  const second = await target("target-sc17-b");
  const plan = await planFor(mapping.ref, first);
  expect(plan.expectedRevisions[`account_mapping:${mapping.ref}`]).toBe(1);

  // A concurrent correction from another path moves the subject to revision 2.
  const concurrent = await executeIdentityCommand(
    db,
    {
      operationId: "op-sc17-concurrent",
      actorId: "other-operator",
      actorVerification: "server",
      action: "assign",
      kind: "account",
      referenceId: mapping.ref,
      expectedRevision: 1,
      targetId: second,
      reason: "another operator got there first",
    },
    IDENTITY_POLICY_VERSION,
  );
  expect(concurrent.ok).toBe(true);

  const stale = await approve(store, {
    planId: plan.planId,
    planDigest: plan.planDigest,
    actor: operator,
    scope: [],
    ttlSeconds: 600,
    now: NOW,
  });
  expect(stale).toMatchObject({ ok: false, error: "stale_context" });
  // The plan is marked stale rather than deleted; its record survives.
  expect((await loadPlan(store, plan.planId))!.status).toBe("stale");

  const report = await simulate(plan, store);
  expect(report.ok && report.report.stale).toBe(true);
  expect(report.ok && report.report.currentRevisions).toEqual({
    [`account_mapping:${mapping.ref}`]: 2,
  });
  // Re-simulating the same change produces a different plan id, so no approval
  // of the old digest can ever apply to it.
  const resimulated = await planFor(mapping.ref, first);
  expect(resimulated.planId).not.toBe(plan.planId);
  expect(report.ok && report.report.resimulatedPlanId).toBe(resimulated.planId);
});

test("an approval whose pin moves between its reads and its batch is refused as stale, not as a closed plan", async () => {
  const mapping = await seedParse(298, "smbc-bank:approve-race");
  const plan = await planFor(mapping.ref, await target("target-approve-race-a"));
  const before = await counts();
  // Another path moves the pinned mapping after `approve` read it and before
  // its batch runs.
  const raced = racedBeforeBatch(db, async () => {
    const concurrent = await executeIdentityCommand(
      db,
      {
        operationId: "op-approve-race-concurrent",
        actorId: "other-operator",
        actorVerification: "server",
        action: "assign",
        kind: "account",
        referenceId: mapping.ref,
        expectedRevision: 1,
        targetId: await target("target-approve-race-b"),
        reason: "another operator got there first",
      },
      IDENTITY_POLICY_VERSION,
    );
    expect(concurrent.ok).toBe(true);
  });
  const result = await approve(d1CommandStore(raced), {
    planId: plan.planId,
    planDigest: plan.planDigest,
    actor: operator,
    scope: [],
    ttlSeconds: 600,
    now: NOW,
  });
  expect(result).toEqual({
    ok: false,
    error: "stale_context",
    refs: [plan.planId, `account_mapping:${mapping.ref}`],
  });
  // No approval was written, and the plan says why: it is stale, as an
  // approval that read the moved pin marks it.
  expect((await counts()).approvals).toBe(before.approvals);
  expect((await loadPlan(store, plan.planId))!.status).toBe("stale");
});

test("an approval whose plan is committed between its reads and its batch is refused plan_not_open and the plan stays committed", async () => {
  const mapping = await seedParse(300, "smbc-bank:approve-race-commit");
  const plan = await planFor(mapping.ref, await target("target-approve-race-commit"));
  const before = await counts();
  // Another approval of the same plan commits it after this `approve` read it
  // and before its batch runs. The commit moves the pin too, so the re-check
  // must name the closed plan before the moved pin, and mark nothing stale.
  const raced = racedBeforeBatch(db, async () => {
    const other = await approveFor(plan, later(1));
    const committed = await commitWith("op-approve-race-commit", plan, other.approvalId, later(1));
    expect(committed.ok).toBe(true);
  });
  const result = await approve(d1CommandStore(raced), {
    planId: plan.planId,
    planDigest: plan.planDigest,
    actor: operator,
    scope: [],
    ttlSeconds: 600,
    now: NOW,
  });
  expect(result).toEqual({ ok: false, error: "plan_not_open", refs: [plan.planId] });
  // Only the concurrent approval was written, and the plan never moves back.
  expect((await counts()).approvals).toBe(before.approvals + 1);
  expect((await loadPlan(store, plan.planId))!.status).toBe("committed");
});

test("a stale plan is refused at commit too, and the failed guard writes nothing at all", async () => {
  const mapping = await seedParse(202, "smbc-bank:guard");
  const plan = await planFor(mapping.ref, await target("target-guard"));
  const approval = await approveFor(plan);
  // Move the subject after the approval was issued.
  expect(
    (
      await executeIdentityCommand(
        db,
        {
          operationId: "op-guard-concurrent",
          actorId: "other-operator",
          actorVerification: "server",
          action: "assign",
          kind: "account",
          referenceId: mapping.ref,
          expectedRevision: 1,
          targetId: await target("target-guard-other"),
          reason: "concurrent",
        },
        IDENTITY_POLICY_VERSION,
      )
    ).ok,
  ).toBe(true);
  const before = await counts();
  const result = await commitWith("op-guard", plan, approval.approvalId);
  expect(result).toMatchObject({ ok: false, error: "stale_context" });
  // Nothing of the commit was written: not the receipt, not the decision, not
  // the outbox row, not a mapping revision.
  expect(await counts()).toEqual(before);
  expect(
    await db
      .prepare("SELECT uses_remaining FROM approvals WHERE approval_id=?")
      .bind(approval.approvalId)
      .first<number>("uses_remaining"),
  ).toBe(1);
});

test("commit accepts once, replays the same receipt, and refuses a different payload under the same key", async () => {
  const mapping = await seedParse(203, "smbc-bank:idempotent");
  const targetId = await target("target-idempotent");
  const plan = await planFor(mapping.ref, targetId);
  const approval = await approveFor(plan);
  const first = await commitWith("op-idempotent", plan, approval.approvalId);
  expect(first).toMatchObject({ ok: true, replayed: false });
  if (!first.ok) throw new Error("unreachable");
  expect(first.receipt).toMatchObject({
    operationId: "op-idempotent",
    principal: operator.id,
    operationKind: "identity.assign",
    planId: plan.planId,
    status: "accepted",
    publishedAt: null,
  });
  expect(first.receipt.result).toMatchObject({ action: "assign", revision: 2 });
  const mappingRow = await db
    .prepare(
      "SELECT account_id,revision,method FROM current_account_mappings WHERE source_account_id=?",
    )
    .bind(mapping.ref)
    .first<{ account_id: string; revision: number; method: string }>();
  expect(mappingRow).toEqual({ account_id: targetId, revision: 2, method: "manual" });

  const after = await counts();
  // Same principal, same operation id, same payload: the same receipt and no
  // second mutation (AT70).
  const replay = await commitWith("op-idempotent", plan, approval.approvalId);
  expect(replay).toMatchObject({ ok: true, replayed: true });
  if (!replay.ok) throw new Error("unreachable");
  expect(replay.receipt).toEqual(first.receipt);
  expect(await counts()).toEqual(after);

  // The same key with a different payload is refused, not silently accepted.
  // Planning and approving are their own rows; the refused commit writes none.
  const other = await planFor(mapping.ref, await target("target-idempotent-other"));
  const otherApproval = await approveFor(other);
  const afterOther = await counts();
  expect(await commitWith("op-idempotent", other, otherApproval.approvalId)).toMatchObject({
    ok: false,
    error: "idempotency_conflict",
  });
  expect(await counts()).toEqual(afterOther);
});

test("an expired approval still returns the receipt of an already committed operation", async () => {
  const mapping = await seedParse(204, "smbc-bank:expired");
  const plan = await planFor(mapping.ref, await target("target-expired"));
  const approval = await approveFor(plan);
  expect((await commitWith("op-expired", plan, approval.approvalId)).ok).toBe(true);
  // Long after the approval expired: the completed operation answers with its
  // receipt rather than demanding a new approval for a change already made.
  const replay = await commitWith("op-expired", plan, approval.approvalId, later(86_400));
  expect(replay).toMatchObject({ ok: true, replayed: true });
  const looked = await getReceipt(store, operator.id, "op-expired");
  expect(looked).toMatchObject({ ok: true });
  if (!looked.ok || !replay.ok) throw new Error("unreachable");
  expect(looked.receipt).toEqual(replay.receipt);
  // A receipt is only visible in its own principal's namespace.
  expect(await getReceipt(store, "someone-else", "op-expired")).toMatchObject({
    ok: false,
    error: "receipt_not_found",
  });
});

test("two commits of one approved plan interleave: exactly one succeeds", async () => {
  const mapping = await seedParse(205, "smbc-bank:parallel");
  const plan = await planFor(mapping.ref, await target("target-parallel"));
  const approval = await approveFor(plan);
  const before = await counts();
  const [a, b] = await Promise.all([
    commitWith("op-parallel-a", plan, approval.approvalId),
    commitWith("op-parallel-b", plan, approval.approvalId),
  ]);
  expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
  const failed = a.ok ? b : a;
  expect(failed.ok).toBe(false);
  if (failed.ok) throw new Error("unreachable");
  // The loser is told why: the revision moved, or the single-use approval is
  // spent. Never "committed" and never a second mapping revision.
  expect(["stale_context", "approval_exhausted", "plan_not_open"]).toContain(failed.error);
  const after = await counts();
  expect(after.receipts).toBe(before.receipts + 1);
  expect(after.mappings).toBe(before.mappings + 1);
  expect(after.decisions).toBe(before.decisions + 1);
});

test("a resent identical commit races itself and still yields one receipt and one mutation", async () => {
  const mapping = await seedParse(206, "smbc-bank:resend");
  const plan = await planFor(mapping.ref, await target("target-resend"));
  const approval = await approveFor(plan);
  const before = await counts();
  const results = await Promise.all([
    commitWith("op-resend", plan, approval.approvalId),
    commitWith("op-resend", plan, approval.approvalId),
  ]);
  const accepted = results.filter((result) => result.ok);
  expect(accepted).toHaveLength(2);
  const receipts = accepted.map((result) => (result.ok ? result.receipt : null));
  expect(receipts[0]).toEqual(receipts[1]!);
  const after = await counts();
  expect(after.receipts).toBe(before.receipts + 1);
  expect(after.mappings).toBe(before.mappings + 1);
  expect(after.outbox).toBe(before.outbox + 2);
});

/** A relation.accept plan for `toRef`, approved by the operator. */
async function approvedRelation(toRef: string) {
  const planned = await createPlan(
    "relation.accept",
    {
      relationKind: "connection_contains" as const,
      fromRef: "connection:collector-r2-importer/synthetic-race",
      toRef,
      validFrom: null,
      validTo: null,
      evidenceRefs: ["synthetic-race-proof"],
      reason: "synthetic race",
    },
    { actor: operator, baseContextId: "identity-current-v1", now: NOW, ttlSeconds: 900 },
    store,
  );
  if (!planned.ok) throw new Error(`plan failed: ${planned.error}`);
  return { plan: planned.plan, approval: await approveFor(planned.plan) };
}

/** What a commit may change of its own plan, approval and relation. */
async function commitState(planId: string, approvalId: string, toRef: string) {
  return db
    .prepare(`SELECT
      (SELECT status FROM change_plans WHERE plan_id=?1) AS plan,
      (SELECT uses_remaining FROM approvals WHERE approval_id=?2) AS uses,
      (SELECT count(*) FROM entity_relations WHERE to_ref=?3) AS relations`)
    .bind(planId, approvalId, toRef)
    .first<{ plan: string; uses: number; relations: number }>();
}

test("a commit that loses its key to another payload between its reads and its batch writes nothing", async () => {
  // Two relation plans of one kind, approved by one principal, committed under
  // one key. The winner commits after the loser has read that the key is free
  // and before the loser's batch runs.
  const winnerRef = `source_account:${(await seedParse(260, "smbc-bank:race-winner")).ref}`;
  const loserRef = `source_account:${(await seedParse(261, "smbc-bank:race-loser")).ref}`;
  const winner = await approvedRelation(winnerRef);
  const loser = await approvedRelation(loserRef);
  const before = await counts();
  const loserBefore = await commitState(loser.plan.planId, loser.approval.approvalId, loserRef);
  expect(loserBefore).toEqual({ plan: "approved", uses: 1, relations: 0 });

  const raced = racedBeforeBatch(db, async () => {
    expect(
      await commitWith("op-race-same-kind", winner.plan, winner.approval.approvalId),
    ).toMatchObject({ ok: true, replayed: false });
  });
  const result = await commit(d1CommandStore(raced), {
    operationId: "op-race-same-kind",
    principal: operator,
    planId: loser.plan.planId,
    approvalId: loser.approval.approvalId,
    planners: changeMutationPlanners(raced),
    now: NOW,
  });
  expect(result).toEqual({
    ok: false,
    error: "idempotency_conflict",
    refs: ["op-race-same-kind"],
  });
  // The loser's plan stays open, its approval unspent, its relation unwritten:
  // only the winner's receipt, decision, relation and outbox rows exist.
  expect(await commitState(loser.plan.planId, loser.approval.approvalId, loserRef)).toEqual(
    loserBefore,
  );
  expect(await commitState(winner.plan.planId, winner.approval.approvalId, winnerRef)).toEqual({
    plan: "committed",
    uses: 0,
    relations: 1,
  });
  const after = await counts();
  expect(after.receipts).toBe(before.receipts + 1);
  expect(after.decisions).toBe(before.decisions + 1);
  expect(after.relations).toBe(before.relations + 1);
  expect(after.operations).toBe(before.operations + 1);
  expect(after.outbox - before.outbox).toBe(winner.plan.simulation.outboxTargets?.length ?? 1);
});

test("an identity assignment that loses its key to a relation writes no mapping", async () => {
  // The identity statements after its ledger row require a ledger row under
  // the key; the relation that took the key wrote one. The receipt guard on
  // each of them keeps the loser from adding a manual mapping no decision
  // describes.
  const winnerRef = `source_account:${(await seedParse(264, "smbc-bank:race-relation")).ref}`;
  const winner = await approvedRelation(winnerRef);
  const mapping = await seedParse(265, "smbc-bank:race-identity");
  const loserPlan = await planFor(mapping.ref, await target("target-race-identity"));
  const loserApproval = await approveFor(loserPlan);
  const before = await counts();
  const raced = racedBeforeBatch(db, async () => {
    expect(
      await commitWith("op-race-identity", winner.plan, winner.approval.approvalId),
    ).toMatchObject({ ok: true, replayed: false });
  });
  const result = await commit(d1CommandStore(raced), {
    operationId: "op-race-identity",
    principal: operator,
    planId: loserPlan.planId,
    approvalId: loserApproval.approvalId,
    planners: changeMutationPlanners(raced),
    now: NOW,
  });
  expect(result).toEqual({
    ok: false,
    error: "idempotency_conflict",
    refs: ["op-race-identity"],
  });
  const after = await counts();
  expect(after.mappings).toBe(before.mappings);
  expect(after.receipts).toBe(before.receipts + 1);
  expect(after.decisions).toBe(before.decisions + 1);
  expect(after.relations).toBe(before.relations + 1);
  const loser = await db
    .prepare(
      `SELECT (SELECT status FROM change_plans WHERE plan_id=?1) AS plan,
        (SELECT uses_remaining FROM approvals WHERE approval_id=?2) AS uses`,
    )
    .bind(loserPlan.planId, loserApproval.approvalId)
    .first<{ plan: string; uses: number }>();
  expect(loser).toEqual({ plan: "approved", uses: 1 });
});

test("an override release that loses its key to a relation writes no decision and supersedes nothing", async () => {
  // The release's decision and supersession statements require a ledger row
  // under the key, not its own; without the receipt guard on each, they ran
  // on the relation's row and the decision log's append-only trigger refused
  // the loser's batch with an SQL error instead of the conflict.
  const winnerRef = `source_account:${(await seedParse(266, "smbc-bank:race-relation-2")).ref}`;
  const winner = await approvedRelation(winnerRef);
  const mapping = await seedParse(267, "smbc-bank:race-release");
  const assignPlan = await planFor(mapping.ref, await target("target-race-release"));
  expect(
    await commitWith(
      "op-race-release-assign",
      assignPlan,
      (await approveFor(assignPlan)).approvalId,
    ),
  ).toMatchObject({ ok: true, replayed: false });
  const released = await createPlan(
    "identity.release-override",
    { subject: "account", referenceId: mapping.ref, reason: "synthetic raced release" },
    { actor: operator, baseContextId: "identity-current-v1", now: NOW, ttlSeconds: 900 },
    store,
  );
  if (!released.ok) throw new Error(`plan failed: ${released.error}`);
  const releaseApproval = await approveFor(released.plan);
  const activeOverrides = () =>
    db
      .prepare(
        "SELECT count(*) AS n FROM decision_revisions WHERE subject_ref=? AND decision_kind='assign' AND superseded_by IS NULL",
      )
      .bind(mapping.ref)
      .first<{ n: number }>();
  expect(await activeOverrides()).toEqual({ n: 1 });
  const before = await counts();
  const raced = racedBeforeBatch(db, async () => {
    expect(
      await commitWith("op-race-release", winner.plan, winner.approval.approvalId),
    ).toMatchObject({ ok: true, replayed: false });
  });
  const result = await commit(d1CommandStore(raced), {
    operationId: "op-race-release",
    principal: operator,
    planId: released.plan.planId,
    approvalId: releaseApproval.approvalId,
    planners: changeMutationPlanners(raced),
    now: NOW,
  });
  expect(result).toEqual({ ok: false, error: "idempotency_conflict", refs: ["op-race-release"] });
  const after = await counts();
  expect(after.decisions).toBe(before.decisions + 1);
  expect(after.relations).toBe(before.relations + 1);
  expect(await activeOverrides()).toEqual({ n: 1 });
});

test("an identical commit that loses the same race returns the stored receipt and writes nothing", async () => {
  const ref = `source_account:${(await seedParse(262, "smbc-bank:race-replay")).ref}`;
  const { plan, approval } = await approvedRelation(ref);
  let first: Awaited<ReturnType<typeof commit>> | undefined;
  const raced = racedBeforeBatch(db, async () => {
    first = await commitWith("op-race-replay", plan, approval.approvalId);
  });
  const before = await counts();
  const replay = await commit(d1CommandStore(raced), {
    operationId: "op-race-replay",
    principal: operator,
    planId: plan.planId,
    approvalId: approval.approvalId,
    planners: changeMutationPlanners(raced),
    now: NOW,
  });
  expect(first).toMatchObject({ ok: true, replayed: false });
  expect(replay).toMatchObject({ ok: true, replayed: true });
  if (!first?.ok || !replay.ok) throw new Error("unreachable");
  expect(replay.receipt).toEqual(first.receipt);
  const after = await counts();
  expect(after.receipts).toBe(before.receipts + 1);
  expect(after.decisions).toBe(before.decisions + 1);
  expect(after.relations).toBe(before.relations + 1);
  expect(await commitState(plan.planId, approval.approvalId, ref)).toEqual({
    plan: "committed",
    uses: 0,
    relations: 1,
  });
});

test("an identical commit that loses the race spends no second use of a multi-use approval", async () => {
  const ref = `source_account:${(await seedParse(263, "smbc-bank:race-uses")).ref}`;
  const { plan } = await approvedRelation(ref);
  const approved = await approve(store, {
    planId: plan.planId,
    planDigest: plan.planDigest,
    actor: operator,
    scope: [],
    ttlSeconds: 600,
    now: NOW,
    uses: 3,
  });
  if (!approved.ok) throw new Error(`approve failed: ${approved.error}`);
  const approvalId = approved.approval.approvalId;
  const raced = racedBeforeBatch(db, async () => {
    expect(await commitWith("op-race-uses", plan, approvalId)).toMatchObject({
      ok: true,
      replayed: false,
    });
  });
  expect(
    await commit(d1CommandStore(raced), {
      operationId: "op-race-uses",
      principal: operator,
      planId: plan.planId,
      approvalId,
      planners: changeMutationPlanners(raced),
      now: NOW,
    }),
  ).toMatchObject({ ok: true, replayed: true });
  // One commit, one use: the replay found the plan already committed.
  expect(await commitState(plan.planId, approvalId, ref)).toEqual({
    plan: "committed",
    uses: 2,
    relations: 1,
  });
});

/** An identity assignment written by the direct `/identity-revise` route, which keeps no receipt. */
async function directAssign(operationId: string, ref: string, targetId: string) {
  const direct = await executeIdentityCommand(
    db,
    {
      operationId,
      actorId: operator.id,
      actorVerification: "server",
      action: "assign",
      kind: "account",
      referenceId: ref,
      expectedRevision: 1,
      targetId,
      reason: "synthetic direct correction",
    },
    IDENTITY_POLICY_VERSION,
  );
  if (!direct.ok) throw new Error(`direct assign failed: ${direct.error}`);
  return direct.receipt;
}

test("a relation commit refuses an operation id the direct identity route already used", async () => {
  // Both routes derive the decision id from the operation id alone. The
  // direct route writes a decision ledger row but no receipt, so the
  // receipt guard alone let the relation commit find the identity decision
  // under its own decision id and try to link it, which the 0029
  // provenance trigger refused with an uncaught SQL error.
  const direct = await seedParse(290, "smbc-bank:collide-direct");
  const identity = await directAssign(
    "op-collide-relation",
    direct.ref,
    await target("target-collide-relation"),
  );
  const ref = `source_account:${(await seedParse(291, "smbc-bank:collide-relation")).ref}`;
  const { plan, approval } = await approvedRelation(ref);
  const before = await counts();
  expect(await commitWith("op-collide-relation", plan, approval.approvalId)).toEqual({
    ok: false,
    error: "idempotency_conflict",
    refs: ["op-collide-relation"],
  });
  expect(await counts()).toEqual(before);
  expect(await commitState(plan.planId, approval.approvalId, ref)).toEqual({
    plan: "approved",
    uses: 1,
    relations: 0,
  });
  expect(
    await db
      .prepare("SELECT count(*) AS n FROM entity_relations WHERE decision_revision_id=?")
      .bind(identity.decisionRevisionId)
      .first<{ n: number }>(),
  ).toEqual({ n: 0 });
  // A fresh operation id commits the same plan.
  expect(await commitWith("op-collide-relation-fresh", plan, approval.approvalId)).toMatchObject({
    ok: true,
    replayed: false,
  });
});

test("an identity commit refuses an operation id the direct identity route already used", async () => {
  // Without the refusal the commit found the direct route's ledger row,
  // wrote no mapping and still returned an accepted receipt.
  const direct = await seedParse(292, "smbc-bank:collide-direct-identity");
  await directAssign(
    "op-collide-identity",
    direct.ref,
    await target("target-collide-identity-direct"),
  );
  const mapping = await seedParse(293, "smbc-bank:collide-identity");
  const plan = await planFor(mapping.ref, await target("target-collide-identity"));
  const approval = await approveFor(plan);
  const before = await counts();
  expect(await commitWith("op-collide-identity", plan, approval.approvalId)).toEqual({
    ok: false,
    error: "idempotency_conflict",
    refs: ["op-collide-identity"],
  });
  expect(await counts()).toEqual(before);
  expect((await loadPlan(store, plan.planId))!.status).toBe("approved");
});

/** An account mapping a person assigned, and a planner of its override releases. */
async function protectedRelease(id: number, sourceAccount: string) {
  const mapping = await seedParse(id, sourceAccount);
  const assignPlan = await planFor(mapping.ref, await target(`target-${id}`));
  expect(
    await commitWith(`op-${id}-assign`, assignPlan, (await approveFor(assignPlan)).approvalId),
  ).toMatchObject({ ok: true, replayed: false });
  const releasePlan = async (reason: string) => {
    const result = await createPlan(
      "identity.release-override",
      { subject: "account", referenceId: mapping.ref, reason },
      { actor: operator, baseContextId: "identity-current-v1", now: NOW, ttlSeconds: 900 },
      store,
    );
    if (!result.ok) throw new Error(`plan failed: ${result.error}`);
    return result.plan;
  };
  return { mapping, releasePlan };
}

test("a release of an override another release already ended is refused at approve and commit, and spends nothing", async () => {
  // A release keeps the mapping revision, so the plan's expected revision
  // still holds after another release ended the override. Before 2026-11-08
  // the commit wrote an accepted receipt, spent the approval and closed the
  // plan while its decision statement found nothing to release. Approve and
  // commit now ask the planner, as the MCP decision tools do, and answer its
  // `target_missing`.
  const { mapping, releasePlan } = await protectedRelease(295, "smbc-bank:double-release");
  const subjectRef = `account_mapping:${mapping.ref}`;
  const first = await releasePlan("synthetic first release");
  const second = await releasePlan("synthetic second release");
  const late = await releasePlan("synthetic late release");
  expect(new Set([first.planId, second.planId, late.planId]).size).toBe(3);
  const firstApproval = await approveFor(first);
  const secondApproval = await approveFor(second);
  expect(await commitWith("op-double-release-1", first, firstApproval.approvalId)).toMatchObject({
    ok: true,
    replayed: false,
  });
  const before = await counts();
  expect(await commitWith("op-double-release-2", second, secondApproval.approvalId)).toEqual({
    ok: false,
    error: "target_missing",
    refs: [subjectRef],
  });
  expect(
    await approve(store, {
      planId: late.planId,
      planDigest: late.planDigest,
      actor: operator,
      scope: [],
      ttlSeconds: 600,
      now: NOW,
    }),
  ).toEqual({ ok: false, error: "target_missing", refs: [subjectRef] });
  expect(await counts()).toEqual(before);
  expect(
    await db
      .prepare("SELECT uses_remaining FROM approvals WHERE approval_id=?")
      .bind(secondApproval.approvalId)
      .first<number>("uses_remaining"),
  ).toBe(1);
  expect((await loadPlan(store, second.planId))!.status).toBe("approved");
  expect((await loadPlan(store, late.planId))!.status).toBe("planned");
  // The completed release still replays its receipt.
  expect(await commitWith("op-double-release-1", first, firstApproval.approvalId)).toMatchObject({
    ok: true,
    replayed: true,
  });
  // Nothing is left to release: a new plan is refused, so a caller is not
  // handed the same dead plan.
  expect(
    await createPlan(
      "identity.release-override",
      { subject: "account", referenceId: mapping.ref, reason: "synthetic third release" },
      { actor: operator, baseContextId: "identity-current-v1", now: NOW, ttlSeconds: 900 },
      store,
    ),
  ).toEqual({ ok: false, error: "target_missing", refs: [subjectRef] });
});

test("a release whose override another release ends between its reads and its batch writes no receipt", async () => {
  // The planner found a protection when the commit read the store; the other
  // release commits before the batch. The reservation carries the identity
  // command's ledger condition, so it writes nothing and the commit answers
  // `stale_context` with the plan id, its plan open and its approval unspent.
  const { releasePlan } = await protectedRelease(297, "smbc-bank:raced-release");
  const first = await releasePlan("synthetic first release");
  const second = await releasePlan("synthetic second release");
  const firstApproval = await approveFor(first);
  const secondApproval = await approveFor(second);
  const before = await counts();
  const raced = racedBeforeBatch(db, async () => {
    expect(await commitWith("op-raced-release-1", first, firstApproval.approvalId)).toMatchObject({
      ok: true,
      replayed: false,
    });
  });
  const result = await commit(d1CommandStore(raced), {
    operationId: "op-raced-release-2",
    principal: operator,
    planId: second.planId,
    approvalId: secondApproval.approvalId,
    planners: changeMutationPlanners(raced),
    now: NOW,
  });
  expect(result).toEqual({ ok: false, error: "stale_context", refs: [second.planId] });
  const after = await counts();
  // Only the first release's receipt, ledger row and decision exist.
  expect(after.receipts).toBe(before.receipts + 1);
  expect(after.operations).toBe(before.operations + 1);
  expect(after.decisions).toBe(before.decisions + 1);
  expect(
    await db
      .prepare("SELECT uses_remaining FROM approvals WHERE approval_id=?")
      .bind(secondApproval.approvalId)
      .first<number>("uses_remaining"),
  ).toBe(1);
  expect((await loadPlan(store, second.planId))!.status).toBe("approved");
});

test("a release of a subject no override protects is refused at planning", async () => {
  // A rule mapping protects nothing, and its revision is the one a release
  // would keep. Planning it answered a plan that approval accepted and the
  // commit could only refuse.
  const mapping = await seedParse(296, "smbc-bank:release-unprotected");
  const before = await counts();
  expect(
    await createPlan(
      "identity.release-override",
      { subject: "account", referenceId: mapping.ref, reason: "synthetic unprotected release" },
      { actor: operator, baseContextId: "identity-current-v1", now: NOW, ttlSeconds: 900 },
      store,
    ),
  ).toEqual({ ok: false, error: "target_missing", refs: [`account_mapping:${mapping.ref}`] });
  expect(await counts()).toEqual(before);
});

test("a relation commit refuses an operation id the reconciliation rule acceptance already used", async () => {
  // The rule acceptance keeps a ledger row and no receipt. Without the
  // refusal the commit skipped its own ledger insert and wrote its decision
  // and relation against the rule's ledger row, an operation it is not.
  await db
    .prepare(
      `INSERT INTO reconciliation_proposals(id,kind,stage,target_refs_json,method,policy_release,
      rationale_codes_json,rejection_conditions_json,evidence_refs_json,status,decision_revision_id,proposal_digest,created_at)
     VALUES('rp_collide','pending_to_posted','B',?,'rule','synthetic-policy','[]','[]','[]','proposed',NULL,?,?)`,
    )
    .bind(
      JSON.stringify([
        { kind: "transaction", id: "transaction:collide-a", revision: "1" },
        { kind: "transaction", id: "transaction:collide-b", revision: "1" },
      ]),
      "e".repeat(64),
      NOW,
    )
    .run();
  const accepted = await acceptProposal(db, {
    operationId: "reconciliation-collide",
    actorId: "rule:reconciliation-v1",
    actorVerification: "server",
    proposalId: "rp_collide",
    expectedStatus: "proposed",
    method: "rule",
    reason: "synthetic provider link evidence",
  });
  expect(accepted).toMatchObject({ ok: true, replayed: false });
  const ref = `source_account:${(await seedParse(294, "smbc-bank:collide-rule")).ref}`;
  const { plan, approval } = await approvedRelation(ref);
  const before = await counts();
  expect(await commitWith("reconciliation-collide", plan, approval.approvalId)).toEqual({
    ok: false,
    error: "idempotency_conflict",
    refs: ["reconciliation-collide"],
  });
  expect(await counts()).toEqual(before);
  expect(await commitState(plan.planId, approval.approvalId, ref)).toEqual({
    plan: "approved",
    uses: 1,
    relations: 0,
  });
  expect(await commitWith("reconciliation-collide-fresh", plan, approval.approvalId)).toMatchObject(
    { ok: true, replayed: false },
  );
});

test("relations are accepted as typed claims with their own decision; rejecting appends a new revision", async () => {
  const mapping = await seedParse(207, "smbc-bank:relation");
  const payload = {
    relationKind: "connection_contains" as const,
    fromRef: "connection:collector-r2-importer/synthetic",
    toRef: `source_account:${mapping.ref}`,
    validFrom: null,
    validTo: null,
    evidenceRefs: ["fetch_artifact:207"],
    reason: "the connection detail names this leaf",
  };
  const planned = await createPlan(
    "relation.accept",
    payload,
    { actor: operator, baseContextId: "identity-current-v1", now: NOW, ttlSeconds: 900 },
    store,
  );
  expect(planned.ok).toBe(true);
  if (!planned.ok) throw new Error("unreachable");
  expect(planned.plan.simulation.before.relations).toBe(0);
  expect(planned.plan.simulation.after.relations).toBe(1);
  const approval = await approveFor(planned.plan);
  const committed = await commitWith("op-relation-accept", planned.plan, approval.approvalId);
  expect(committed).toMatchObject({ ok: true });
  if (!committed.ok) throw new Error("unreachable");
  const relation = await db
    .prepare("SELECT * FROM entity_relations WHERE id=?")
    .bind(String(committed.receipt.result.relationId))
    .first<Record<string, unknown>>();
  expect(relation).toMatchObject({
    kind: "connection_contains",
    from_ref: payload.fromRef,
    to_ref: payload.toRef,
    status: "accepted",
    decision_revision_id: committed.receipt.decisionRevisionId,
  });
  // No transitive closure: accepting connection_contains creates nothing else
  // and never a same_account claim (SC06).
  expect(
    await db
      .prepare("SELECT count(*) n FROM entity_relations WHERE kind='same_account'")
      .first<number>("n"),
  ).toBe(0);

  // Rejecting the same triple is a second revision, not a delete.
  const rejected = await createPlan(
    "relation.reject",
    { ...payload, reason: "the branch artifact contradicts it" },
    { actor: operator, baseContextId: "identity-current-v1", now: NOW, ttlSeconds: 900 },
    store,
  );
  expect(rejected.ok).toBe(true);
  if (!rejected.ok) throw new Error("unreachable");
  expect(rejected.plan.expectedRevisions).toEqual({
    [`relation:connection_contains|${payload.fromRef}|${payload.toRef}`]: 1,
  });
  const rejectApproval = await approveFor(rejected.plan);
  const rejectResult = await commitWith(
    "op-relation-reject",
    rejected.plan,
    rejectApproval.approvalId,
  );
  expect(rejectResult).toMatchObject({ ok: true });
  expect(
    await db
      .prepare("SELECT count(*) n FROM entity_relations WHERE kind=? AND from_ref=? AND to_ref=?")
      .bind(payload.relationKind, payload.fromRef, payload.toRef)
      .first<number>("n"),
  ).toBe(2);
});

test("an agent may plan and simulate but never approve or commit", async () => {
  const mapping = await seedParse(208, "smbc-bank:agent");
  const plan = await planFor(mapping.ref, await target("target-agent"), agent);
  expect(plan.createdBy).toBe(agent.id);
  const report = await simulate(plan, store);
  expect(report.ok).toBe(true);
  expect(
    await approve(store, {
      planId: plan.planId,
      planDigest: plan.planDigest,
      actor: agent,
      scope: [],
      ttlSeconds: 600,
      now: NOW,
    }),
  ).toMatchObject({ ok: false, error: "approval_required" });
  const approval = await approveFor(plan);
  // Even with a human's approval in hand, an agent cannot commit it.
  expect(await commitWith("op-agent", plan, approval.approvalId, NOW, agent)).toMatchObject({
    ok: false,
    error: "approval_required",
  });
  expect(
    await db
      .prepare("SELECT count(*) n FROM operation_receipts WHERE principal=?")
      .bind(agent.id)
      .first<number>("n"),
  ).toBe(0);
});

test("an approval is bound to its plan digest, its expiry and its uses", async () => {
  const mapping = await seedParse(209, "smbc-bank:approval");
  const plan = await planFor(mapping.ref, await target("target-approval"));
  expect(
    await approve(store, {
      planId: plan.planId,
      planDigest: `${"0".repeat(63)}1`,
      actor: operator,
      scope: [],
      ttlSeconds: 600,
      now: NOW,
    }),
  ).toMatchObject({ ok: false, error: "stale_context" });
  const approval = await approveFor(plan);
  expect(approval.planDigest).toBe(plan.planId);
  expect(await commitWith("op-approval-late", plan, approval.approvalId, later(700))).toMatchObject(
    { ok: false, error: "approval_expired" },
  );
  expect(await commitWith("op-approval-missing", plan, "ap_nothing")).toMatchObject({
    ok: false,
    error: "approval_not_found",
  });
  // A scope that does not cover the plan's subject refuses the commit.
  const scoped = await approve(store, {
    planId: plan.planId,
    planDigest: plan.planDigest,
    actor: operator,
    scope: ["account_mapping:something-else"],
    ttlSeconds: 600,
    now: NOW,
  });
  expect(scoped.ok).toBe(true);
  if (!scoped.ok) throw new Error("unreachable");
  expect(await commitWith("op-approval-scope", plan, scoped.approval.approvalId)).toMatchObject({
    ok: false,
    error: "approval_scope_mismatch",
  });
});

// Earlier scenarios intentionally leave accepted operations in this shared DB.
// Keep their evidence intact while dispatching only this scenario's due rows.
async function isolateDueOutbox(operationId: string) {
  await db
    .prepare(
      "UPDATE decision_outbox SET available_at_ms=? WHERE operation_id<>? AND processed_at IS NULL",
    )
    .bind(Date.parse("9999-01-01T00:00:00.000Z"), operationId)
    .run();
}

test("the outbox publishes an accepted receipt once, and a duplicate delivery changes nothing", async () => {
  // A07 owns the balance-projection target; the dispatcher is handed the real
  // processor exactly as the scheduled run does. Without it the row is blocked
  // and the receipt stays accepted, which the assertions below prove first.
  const projection = {
    "balance-projection": balanceProjectionOutboxProcessor({
      ...env,
      BALANCE_PROJECTION_ENABLED: "1",
    } as unknown as Env),
  };
  const mapping = await seedParse(210, "smbc-bank:outbox");
  const plan = await planFor(mapping.ref, await target("target-outbox"));
  const approval = await approveFor(plan);
  const committed = await commitWith("op-outbox", plan, approval.approvalId);
  expect(committed).toMatchObject({ ok: true });
  const rows = await db
    .prepare(
      "SELECT target,processed_at,attempts FROM decision_outbox WHERE operation_id='op-outbox' ORDER BY target",
    )
    .all<{ target: string; processed_at: string | null; attempts: number }>();
  expect(rows.results.map((row) => row.target)).toEqual([
    "balance-projection",
    "identity-projection",
  ]);
  expect(rows.results.every((row) => row.processed_at === null)).toBe(true);
  // Accepted is not published (addendum 10 section 5).
  expect(
    (await getReceipt(store, operator.id, "op-outbox")) as { receipt: { status: string } },
  ).toMatchObject({ receipt: { status: "accepted", publishedAt: null } });

  // No processor for balance-projection: that row is blocked, so the read
  // model was not updated and the receipt is not published (05 section 6).
  await isolateDueOutbox("op-outbox");
  const unowned = await dispatchDecisionOutbox(db, { limit: 50 });
  expect(unowned).toMatchObject({ claimed: 2, processed: 1, blocked: 1, published: 0 });
  expect(
    await db
      .prepare(
        "SELECT count(*) n FROM decision_outbox WHERE operation_id='op-outbox' AND target='balance-projection' AND processed_at IS NULL AND blocked_code='no_processor'",
      )
      .first<number>("n"),
  ).toBe(1);
  expect(
    (await getReceipt(store, operator.id, "op-outbox")) as { receipt: { status: string } },
  ).toMatchObject({ receipt: { status: "accepted", publishedAt: null } });
  // An operator clears the block once the target is deployed; the row is then
  // claimable again and the projection really runs.
  await db
    .prepare(
      `UPDATE decision_outbox SET blocked_code=NULL,available_at_ms=0
       WHERE operation_id='op-outbox' AND processed_at IS NULL AND blocked_code IS NOT NULL`,
    )
    .run();
  // The identity row completed in the pass above; what is left is the
  // projection row, and only its completion publishes the receipt.
  const first = await dispatchDecisionOutbox(db, { limit: 50, processors: projection });
  expect(first).toMatchObject({ claimed: 1, processed: 1, published: 1 });
  const published = await getReceipt(store, operator.id, "op-outbox");
  expect(published).toMatchObject({ ok: true });
  if (!published.ok) throw new Error("unreachable");
  expect(published.receipt.status).toBe("published");
  expect(published.receipt.publishedAt).not.toBeNull();
  // The immutable part of the receipt is unchanged by publication.
  expect(published.receipt.decisionRevisionId).toBe(
    committed.ok ? committed.receipt.decisionRevisionId : "",
  );

  // A duplicate or out-of-order delivery is a no-op: processed rows are never
  // reopened and the receipt is not published twice.
  const snapshot = await db
    .prepare(
      "SELECT id,processed_at,outcome,attempts FROM decision_outbox WHERE operation_id='op-outbox' ORDER BY id",
    )
    .all();
  const second = await dispatchDecisionOutbox(db, { limit: 50, processors: projection });
  expect(second.claimed).toBe(0);
  expect(second.published).toBe(0);
  expect(
    (
      await db
        .prepare(
          "SELECT id,processed_at,outcome,attempts FROM decision_outbox WHERE operation_id='op-outbox' ORDER BY id",
        )
        .all()
    ).results,
  ).toEqual(snapshot.results);
  expect(
    await db
      .prepare(
        "SELECT count(*) n FROM operation_receipts WHERE status='published' AND published_at IS NULL",
      )
      .first<number>("n"),
  ).toBe(0);
});

test("an outbox target that throws is retried with backoff and never marked processed", async () => {
  const mapping = await seedParse(211, "smbc-bank:retry");
  const plan = await planFor(mapping.ref, await target("target-retry"));
  const approval = await approveFor(plan);
  expect((await commitWith("op-retry", plan, approval.approvalId)).ok).toBe(true);
  await isolateDueOutbox("op-retry");
  const failing = await dispatchDecisionOutbox(db, {
    limit: 50,
    processors: {
      "identity-projection": () => Promise.reject(new Error("synthetic outage amount=999999")),
    },
  });
  expect(failing).toMatchObject({ claimed: 2, failed: 1, blocked: 1, published: 0 });
  const row = await db
    .prepare(
      "SELECT processed_at,attempts,last_error_code,available_at_ms,lease_token FROM decision_outbox WHERE operation_id='op-retry' AND target='identity-projection'",
    )
    .first<{
      processed_at: string | null;
      attempts: number;
      last_error_code: string | null;
      available_at_ms: number;
      lease_token: string | null;
    }>();
  expect(row).toMatchObject({ processed_at: null, attempts: 1, last_error_code: "Error" });
  expect(row!.available_at_ms).toBeGreaterThan(Date.now());
  expect(row!.lease_token).toBeNull();
  // Nothing of the provider or the amount reaches the stored error code.
  expect(row!.last_error_code).not.toContain("999999");
  // The receipt stays accepted while any target is unprocessed.
  const receipt = await getReceipt(store, operator.id, "op-retry");
  expect(receipt).toMatchObject({ ok: true });
  if (!receipt.ok) throw new Error("unreachable");
  expect(receipt.receipt.status).toBe("accepted");
});

/**
 * `db` as one invocation sees it until `ends()` turns true after a call: every
 * D1 call after that one throws, as calls do once a Worker reached a platform
 * limit or was evicted mid-pass.
 */
function endsAfter(target: D1Database, ends: () => Promise<boolean>) {
  let ended = false;
  const raw = new WeakMap<object, D1PreparedStatement>();
  const call = async <T>(work: () => Promise<T>): Promise<T> => {
    if (ended) throw new Error("synthetic invocation end");
    const result = await work();
    if (await ends()) ended = true;
    return result;
  };
  const forward = (owner: object, property: string | symbol) => {
    const value = Reflect.get(owner, property) as unknown;
    return typeof value === "function"
      ? (value as (...args: unknown[]) => unknown).bind(owner)
      : value;
  };
  const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
    const wrapped = new Proxy(statement, {
      get(owner, property) {
        if (property === "bind") return (...values: unknown[]) => wrap(owner.bind(...values));
        if (property === "run" || property === "first" || property === "all" || property === "raw")
          return (...args: unknown[]) =>
            call(() =>
              (Reflect.get(owner, property) as (...a: unknown[]) => Promise<unknown>).apply(
                owner,
                args,
              ),
            );
        return forward(owner, property);
      },
    });
    raw.set(wrapped, statement);
    return wrapped;
  };
  const database = new Proxy(target, {
    get(owner, property) {
      if (property === "prepare") return (sql: string) => wrap(owner.prepare(sql));
      if (property === "batch")
        return (statements: D1PreparedStatement[]) =>
          call(() => owner.batch(statements.map((statement) => raw.get(statement) ?? statement)));
      return forward(owner, property);
    },
  });
  return { database, ended: () => ended };
}

test("an invocation that ends right after an operation's last outbox row completes still publishes its receipt", async () => {
  // Every target completes; the fault is the invocation, not a processor: it
  // ends right after the statement that closes the operation's last row.
  const mapping = await seedParse(299, "smbc-bank:publish-interrupted");
  const plan = await planFor(mapping.ref, await target("target-publish-interrupted"));
  const approval = await approveFor(plan);
  expect((await commitWith("op-publish-interrupted", plan, approval.approvalId)).ok).toBe(true);
  await isolateDueOutbox("op-publish-interrupted");
  const completing = {
    "identity-projection": () => Promise.resolve(completedOutcome("identity_swept", "synthetic")),
    "balance-projection": () =>
      Promise.resolve(completedOutcome("balance_projection_active", "synthetic")),
  };
  const open = () =>
    db
      .prepare(
        "SELECT count(*) n FROM decision_outbox WHERE operation_id='op-publish-interrupted' AND processed_at IS NULL",
      )
      .first<number>("n");
  const invocation = endsAfter(db, async () => (await open()) === 0);
  await dispatchDecisionOutbox(invocation.database, { limit: 50, processors: completing }).catch(
    () => undefined,
  );
  expect(invocation.ended()).toBe(true);
  expect(await open()).toBe(0);
  // The next invocation, past any lease the ended one held, finds nothing
  // left to claim; the receipt must already say what the rows say.
  await dispatchDecisionOutbox(db, {
    limit: 50,
    processors: completing,
    now: Date.now() + 2 * 60_000,
  });
  const receipt = await getReceipt(store, operator.id, "op-publish-interrupted");
  expect(receipt).toMatchObject({ ok: true });
  if (!receipt.ok) throw new Error("unreachable");
  expect(receipt.receipt.status).toBe("published");
  expect(receipt.receipt.publishedAt).not.toBeNull();
});

test("the internal command routes require a verified actor and refuse an agent's approval", async () => {
  const mapping = await seedParse(212, "smbc-bank:route");
  const targetId = await target("target-route");
  const post = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
    const response = await mf.dispatchFetch(`https://pipeline.internal${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    return { status: response.status, json: (await response.json()) as Record<string, unknown> };
  };
  const human = {
    "x-kogane-verified-actor": operator.id,
    "x-kogane-actor-kind": "human",
    ...envelopeHeaders(),
  };
  const asAgent = {
    "x-kogane-verified-actor": agent.id,
    "x-kogane-actor-kind": "agent",
    ...envelopeHeaders(),
  };
  const payload = {
    subject: "account",
    referenceId: mapping.ref,
    targetId,
    reason: "route test",
  };
  expect((await post("/command/v1/plan", { kind: "identity.assign", payload })).status).toBe(400);
  const countBefore = (await db
    .prepare("SELECT count(*) AS n FROM change_plans")
    .first<number>("n"))!;
  for (const baseContextId of [null, 1, {}, "", `instrument-temporal:${"a".repeat(300)}`])
    expect(
      await post("/command/v1/plan", { kind: "identity.assign", payload, baseContextId }, asAgent),
    ).toMatchObject({ json: { error: "invalid_command" } });
  for (const baseContextId of [
    "instrument-temporal:",
    "instrument-temporal:unknown",
    `instrument-temporal:${"a".repeat(64)}`,
  ])
    expect(
      await post("/command/v1/plan", { kind: "identity.assign", payload, baseContextId }, asAgent),
    ).toMatchObject({ json: { error: "unsupported_semantics" } });
  expect((await db.prepare("SELECT count(*) AS n FROM change_plans").first<number>("n"))!).toBe(
    countBefore,
  );
  const planned = await post("/command/v1/plan", { kind: "identity.assign", payload }, asAgent);
  expect(planned.status).toBe(200);
  const plan = planned.json.plan as ChangePlan;
  expect(plan.createdBy).toBe(agent.id);
  expect(
    await post("/command/v1/approve", { planId: plan.planId, planDigest: plan.planId }, asAgent),
  ).toMatchObject({ status: 403, json: { error: "approval_required" } });
  const approved = await post(
    "/command/v1/approve",
    { planId: plan.planId, planDigest: plan.planId },
    human,
  );
  expect(approved.status).toBe(200);
  const approvalId = (approved.json.approval as { approvalId: string }).approvalId;
  expect(
    await post(
      "/command/v1/commit",
      { operationId: "op-route", planId: plan.planId, approvalId },
      asAgent,
    ),
  ).toMatchObject({ status: 403, json: { error: "approval_required" } });
  const committed = await post(
    "/command/v1/commit",
    { operationId: "op-route", planId: plan.planId, approvalId },
    human,
  );
  expect(committed.status).toBe(200);
  expect(committed.json.receipt).toMatchObject({ status: "accepted", operationId: "op-route" });
  const looked = await post("/command/v1/operation", { operationId: "op-route" }, human);
  expect(looked.json.receipt).toMatchObject({ operationId: "op-route" });
  // The operation namespace is per principal.
  expect(await post("/command/v1/operation", { operationId: "op-route" }, asAgent)).toMatchObject({
    status: 404,
    json: { error: "receipt_not_found" },
  });
  // Unknown command paths and non-POST methods are not this route's.
  expect(
    (await mf.dispatchFetch("https://pipeline.internal/command/v1/plan", { method: "GET" })).status,
  ).toBe(405);
  expect(
    (await mf.dispatchFetch("https://pipeline.internal/command/v1/delete", { method: "POST" }))
      .status,
  ).toBe(404);
});

test("the card purchase review kinds have a writer slot but are refused at plan with no row written", async () => {
  // Every change kind has a slot, so a later planner never meets a missing writer.
  expect(Object.keys(changeMutationPlanners(db)).sort()).toEqual([...CHANGE_KINDS].sort());
  for (const kind of CARD_REVIEW_KINDS)
    expect(changeMutationPlanners(db)[kind]).toBe(cardReviewMutation);
  expect(await cardReviewMutation({} as MutationInput)).toBeNull();
  const count = async () =>
    (await db.prepare("SELECT count(*) AS n FROM change_plans").first<{ n: number }>())!.n;
  const before = await count();
  const human = {
    "x-kogane-verified-actor": operator.id,
    "x-kogane-actor-kind": "human",
    ...envelopeHeaders(),
  };
  const hex = (digit: string) => digit.repeat(64);
  const payload = { eventId: `purchase_${hex("a")}`, reasonCode: "card_fee", reason: "route test" };
  const response = await mf.dispatchFetch("https://pipeline.internal/command/v1/plan", {
    method: "POST",
    headers: { "content-type": "application/json", ...human },
    body: JSON.stringify({ kind: "card-purchase.exclude", payload }),
  });
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({
    error: "unsupported_semantics",
    refs: ["card-purchase.exclude"],
  });
  expect(await count()).toBe(before);
});

test("the economic-event kinds but the withdrawal are refused at every command route for every principal, writing nothing", async () => {
  // ADR 0054, G2 (CORE 0071): vocabulary only, except the withdrawal of an own
  // transfer (ADR 0154, own-transfer-auto.test.ts). Each kind has a writer slot
  // that answers null and no planner, so the processor's command API refuses
  // it at plan, simulate, approve and commit for a human and for an agent.
  const refusedKinds = ECONOMIC_EVENT_COMMAND_KINDS.filter(
    (kind) => kind !== "economic-event.withdraw",
  );
  for (const kind of refusedKinds)
    expect(changeMutationPlanners(db)[kind]).toBe(economicEventMutation);
  expect(changeMutationPlanners(db)["economic-event.withdraw"]).not.toBe(economicEventMutation);
  expect(await economicEventMutation({} as MutationInput)).toBeNull();
  const reason = "route test";
  const key = (row: string) => [
    "synthetic-bank",
    "synthetic-producer",
    null,
    "synthetic-account",
    row,
  ];
  const claim = (row: string) => ({ book: "cash-movement", key: key(row) });
  const revision = (row: string) => ({
    kind: "transfer",
    state: "debited",
    unknownReason: null,
    legs: [
      {
        legIndex: 0,
        subjectRef: "account:acct_synthetic",
        role: "decrease",
        basis: "cash-movement",
        source: { kind: "transaction", id: "1", revision: "parse_run:1" },
      },
    ],
    claims: [claim(row)],
  });
  const payloads: Record<(typeof ECONOMIC_EVENT_COMMAND_KINDS)[number], Record<string, unknown>> = {
    "economic-event.adopt": { family: "bank-movement", proposalId: "proposal-synthetic", reason },
    "economic-event.correct": {
      family: "bank-movement",
      eventId: "transfer-synthetic-1",
      priorRevision: 1,
      revision: revision("row-1"),
      releasedClaims: [],
      reason,
    },
    "economic-event.withdraw": {
      family: "bank-movement",
      eventId: "transfer-synthetic-1",
      revision: 1,
      decisionRevisionId: "decision-synthetic",
      reason,
    },
    "economic-event.move": {
      family: "bank-movement",
      claim: claim("row-2"),
      from: { eventId: "transfer-synthetic-1", priorRevision: 1, revision: revision("row-1") },
      to: { eventId: "transfer-synthetic-2", priorRevision: 1, revision: revision("row-2") },
      reason,
    },
  };
  const human = {
    "x-kogane-verified-actor": operator.id,
    "x-kogane-actor-kind": "human",
    ...envelopeHeaders(),
  };
  const asAgent = {
    "x-kogane-verified-actor": agent.id,
    "x-kogane-actor-kind": "agent",
    ...envelopeHeaders(),
  };
  const post = async (path: string, body: unknown, headers: Record<string, string>) => {
    const response = await mf.dispatchFetch(`https://pipeline.internal${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    return { status: response.status, json: (await response.json()) as Record<string, unknown> };
  };
  // Every table's count is a column of one statement: a statement per table
  // cost a round trip to workerd each, 144 in this case and most of its time.
  const tables = [
    "change_plans",
    "approvals",
    "operation_receipts",
    "decision_outbox",
    "decision_revisions",
    "economic_commit_log",
  ];
  const counting = db.prepare(
    "SELECT " + tables.map((table) => `(SELECT count(*) FROM ${table}) AS ${table}`).join(),
  );
  const counts = async () => {
    const row = (await counting.first<Record<string, number>>())!;
    return Object.fromEntries(
      tables.map((table) => {
        // A count read under the wrong column would compare equal before and
        // after any write, so it fails here instead.
        if (typeof row[table] !== "number") throw new Error(`no row count for ${table}`);
        return [table, row[table]];
      }),
    );
  };
  for (const [index, kind] of refusedKinds.entries()) {
    const refused = { status: 400, json: { error: "unsupported_semantics", refs: [kind] } };
    const before = await counts();
    for (const headers of [human, asAgent])
      expect(await post("/command/v1/plan", { kind, payload: payloads[kind] }, headers)).toEqual(
        refused,
      );
    expect(await counts()).toEqual(before);
    // A plan row of the kind, and an approval beside it, planted by hand: the
    // schema admits the kind, the lifecycle still refuses every step.
    const planId = `${index + 1}`.padStart(64, "e");
    await db
      .prepare(
        "INSERT INTO change_plans VALUES(?,?,?,'context','{}',?,'operator',?,'2099-01-01T00:00:00.000Z','planned')",
      )
      .bind(
        planId,
        kind,
        JSON.stringify(payloads[kind]),
        JSON.stringify({ kind, targets: [] }),
        NOW,
      )
      .run();
    const planted = await counts();
    for (const headers of [human, asAgent])
      expect(await post("/command/v1/simulate", { planId }, headers)).toEqual(refused);
    expect(await post("/command/v1/approve", { planId, planDigest: planId }, human)).toEqual(
      refused,
    );
    expect(
      await post("/command/v1/approve", { planId, planDigest: planId }, asAgent),
    ).toMatchObject({ status: 403, json: { error: "approval_required" } });
    expect(await counts()).toEqual(planted);
    const approvalId = `approval-economic-${index}`;
    await db
      .prepare("INSERT INTO approvals VALUES(?,?,?,?,'server','[]','2099-01-01T00:00:00.000Z',1,?)")
      .bind(approvalId, planId, planId, operator.id, NOW)
      .run();
    const approved = await counts();
    expect(
      await post(
        "/command/v1/commit",
        { operationId: `op-economic-${index}`, planId, approvalId },
        human,
      ),
    ).toEqual(refused);
    expect(
      await post(
        "/command/v1/commit",
        { operationId: `op-economic-${index}-agent`, planId, approvalId },
        asAgent,
      ),
    ).toMatchObject({ status: 403, json: { error: "approval_required" } });
    expect(await counts()).toEqual(approved);
    const uses = await db
      .prepare("SELECT uses_remaining FROM approvals WHERE approval_id=?")
      .bind(approvalId)
      .first<{ uses_remaining: number }>();
    expect(uses?.uses_remaining).toBe(1);
  }
});

test("plans, approvals, receipts and outbox rows are append-only except their own state columns", async () => {
  const receipt = await db
    .prepare("SELECT operation_id,plan_id FROM operation_receipts LIMIT 1")
    .first<{ operation_id: string; plan_id: string }>();
  expect(receipt).not.toBeNull();
  const rejected = async (sql: string, ...binds: unknown[]) => {
    let failed = false;
    try {
      await db
        .prepare(sql)
        .bind(...binds)
        .run();
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);
  };
  await rejected("DELETE FROM operation_receipts WHERE operation_id=?", receipt!.operation_id);
  await rejected("DELETE FROM decision_outbox WHERE 1=1");
  await rejected("DELETE FROM change_plans WHERE plan_id=?", receipt!.plan_id);
  await rejected("DELETE FROM approvals WHERE 1=1");
  await rejected(
    "UPDATE operation_receipts SET payload_digest=? WHERE operation_id=?",
    "0".repeat(64),
    receipt!.operation_id,
  );
  await rejected("UPDATE change_plans SET payload_json='{}' WHERE plan_id=?", receipt!.plan_id);
  await rejected("UPDATE approvals SET uses_remaining=uses_remaining+1 WHERE 1=1");
  await rejected("UPDATE decision_outbox SET target='agent-notify' WHERE 1=1");
});

test("migration 0031 applies on a seeded 0017-0035 schema and touches no existing row", async () => {
  const local = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: "export default { fetch() { return new Response('test'); } };",
      compatibilityDate: "2026-09-07",
      d1Databases: ["DB"],
      r2Buckets: ["EVIDENCE"],
    }),
  );
  try {
    const local1 = (await local.getD1Database("DB")) as unknown as D1Database;
    await local1.exec(LAYER_A_SQL);
    // One batch per migration file, its statements in file order: a
    // statement at a time cost a round trip to workerd each, about 500 here
    // and most of this case's time.
    const apply = async (names: string[]) => {
      for (const name of names)
        await local1.batch(
          splitSql(readFileSync(new URL(name, migrationDir), "utf8")).map((sql) =>
            local1.prepare(sql),
          ),
        );
    };
    const migrations = layerBMigrations();
    expect(migrations).toContain("0031_operations.sql");
    expect(migrations).toContain("0029_decision_log.sql");
    // 0038 alters decision_outbox, so it follows 0031 rather than preceding it.
    await apply(
      migrations.filter(
        (name) =>
          name < "0042" && name !== "0031_operations.sql" && name !== "0038_source_revision.sql",
      ),
    );
    await local1.batch([
      local1.prepare("INSERT INTO sources (id,provider) VALUES('smbc-bank','synthetic')"),
      local1.prepare(`INSERT INTO producers VALUES('${PRODUCER}')`),
      local1.prepare(
        `INSERT INTO source_accounts VALUES('ref-x','smbc-bank','${PRODUCER}','["x"]')`,
      ),
      local1.prepare("INSERT INTO accounts VALUES('acct-x','X','deposit','provider-local')"),
      local1.prepare(
        "INSERT INTO account_mappings VALUES('am-x-1','ref-x',1,'acct-x','rule','policy',1,'2098-01-01','X','provider-local')",
      ),
    ]);
    const snapshot = async () => [
      (await local1.prepare("SELECT * FROM account_mappings ORDER BY id").all()).results,
      (await local1.prepare("SELECT * FROM decision_revisions ORDER BY id").all()).results,
      (await local1.prepare("SELECT * FROM entity_relations ORDER BY id").all()).results,
    ];
    const before = await snapshot();
    await apply(["0031_operations.sql", "0038_source_revision.sql"]);
    expect(await snapshot()).toEqual(before);
    for (const table of ["change_plans", "approvals", "operation_receipts", "decision_outbox"])
      expect(await local1.prepare(`SELECT count(*) n FROM ${table}`).first<number>("n")).toBe(0);
  } finally {
    await local.dispose();
  }
}, 120_000);

// ── the common audit record (ADR 0064, plan S1) ──────────────────────────

/** A provider-shaped string with a token-shaped value and an amount: never to be recorded. */
const PROVIDER_TEXT = "架空商店 eyJhbGciOiJIUzI1NiJ9.c3ludGhldGlj.dG9rZW4 ¥123,456 98765.43";

async function auditRows(where = "1=1", ...binds: unknown[]) {
  return (
    await db
      .prepare(`SELECT * FROM audit_records WHERE ${where} ORDER BY recorded_at,audit_id`)
      .bind(...binds)
      .all<Record<string, unknown>>()
  ).results;
}

test("each command route writes its effect's record in its own batch; a replay or a read writes none here", async () => {
  const mapping = await seedParse(240, "smbc-bank:audit");
  const targetId = await target("target-audit");
  const route = async (path: string, body: unknown, correlationId: string) => {
    const response = await mf.dispatchFetch(`https://pipeline.internal${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-kogane-verified-actor": operator.id,
        "x-kogane-actor-kind": "human",
        ...envelopeHeaders(correlationId),
      },
      body: JSON.stringify(body),
    });
    return {
      status: response.status,
      recorded: response.headers.get("x-kogane-audit-recorded"),
      json: (await response.json()) as Record<string, unknown>,
    };
  };
  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  // The caller's free-text reason is stored with the plan, never in the record.
  const payload = { subject: "account", referenceId: mapping.ref, targetId, reason: PROVIDER_TEXT };
  const planned = await route("/command/v1/plan", { kind: "identity.assign", payload }, id(1));
  expect([planned.status, planned.recorded]).toEqual([200, "1"]);
  const plan = planned.json.plan as ChangePlan;
  const replanned = await route("/command/v1/plan", { kind: "identity.assign", payload }, id(2));
  expect([replanned.status, replanned.recorded, replanned.json.created]).toEqual([
    200,
    null,
    false,
  ]);
  const simulated = await route("/command/v1/simulate", { planId: plan.planId }, id(3));
  expect([simulated.status, simulated.recorded]).toEqual([200, null]);
  const approved = await route(
    "/command/v1/approve",
    { planId: plan.planId, planDigest: plan.planId },
    id(4),
  );
  expect([approved.status, approved.recorded]).toEqual([200, "1"]);
  const approvalId = (approved.json.approval as { approvalId: string }).approvalId;
  const committed = await route(
    "/command/v1/commit",
    { operationId: "op-audit-route", planId: plan.planId, approvalId },
    id(5),
  );
  expect([committed.status, committed.recorded]).toEqual([200, "1"]);
  const recommitted = await route(
    "/command/v1/commit",
    { operationId: "op-audit-route", planId: plan.planId, approvalId },
    id(6),
  );
  expect([recommitted.status, recommitted.recorded, recommitted.json.replayed]).toEqual([
    200,
    null,
    true,
  ]);
  const read = await route("/command/v1/operation", { operationId: "op-audit-route" }, id(7));
  expect([read.status, read.recorded]).toEqual([200, null]);
  // Exactly one record per applied effect, under the correlation id of the
  // request that applied it.
  const rows = await auditRows("correlation_id LIKE '00000000-0000-4000-8000-%'");
  const receipt = committed.json.receipt as { decisionRevisionId: string };
  expect(
    rows.map((row) => [
      row["correlation_id"],
      row["operation"],
      row["result"],
      row["path"],
      row["subject"],
      row["principal"],
      row["principal_kind"],
      row["risk_class"],
      row["target_ref"],
      JSON.parse(row["refs_json"] as string),
      row["idempotency_key"],
    ]),
  ).toEqual([
    [
      id(1),
      "command.plan",
      "applied",
      "ui",
      operator.id,
      operator.id,
      "human",
      "R1",
      `plan:${plan.planId}`,
      [],
      null,
    ],
    [
      id(4),
      "command.approve",
      "applied",
      "ui",
      operator.id,
      operator.id,
      "human",
      "R2",
      `plan:${plan.planId}`,
      [`approval:${approvalId}`],
      null,
    ],
    [
      id(5),
      "command.commit",
      "applied",
      "ui",
      operator.id,
      operator.id,
      "human",
      "R2",
      `plan:${plan.planId}`,
      ["operation:op-audit-route", `decision:${receipt.decisionRevisionId}`],
      "op-audit-route",
    ],
  ]);
  expect(JSON.parse(rows[2]!["diff_json"] as string)).toMatchObject({
    kind: "decision",
    decisionRevisions: 1,
    commitSeq: null,
  });
  // Deep scan: no column of any record carries the provider text, its token
  // or its amount. Audit ids, correlation ids and digests are random hex:
  // masked, so the amount's digits are found only where a record carries them.
  const stored = maskRandomTokens(JSON.stringify(await auditRows()));
  for (const needle of ["架空", "eyJ", "c3ludGhldGlj", "123,456", "98765", PROVIDER_TEXT])
    expect(stored).not.toContain(needle);
});

test("a command without the audit envelope is refused like one without an actor, and writes nothing", async () => {
  const mapping = await seedParse(241, "smbc-bank:envelope");
  const targetId = await target("target-envelope");
  const before = await counts();
  const records = (await auditRows()).length;
  for (const headers of [
    {},
    { "x-kogane-audit-path": "ui" },
    { "x-kogane-correlation-id": "00000000-0000-4000-8000-000000000099" },
    { ...envelopeHeaders(), "x-kogane-audit-path": "alarm" },
    { ...envelopeHeaders(), "x-kogane-correlation-id": "not-a-uuid" },
    // No delegation exists yet (ADR 0063): a reference is refused, not ignored.
    { ...envelopeHeaders(), "x-kogane-delegation-ref": `dlg_${"a".repeat(64)}` },
  ]) {
    const response = await mf.dispatchFetch("https://pipeline.internal/command/v1/plan", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-kogane-verified-actor": operator.id,
        "x-kogane-actor-kind": "human",
        ...headers,
      },
      body: JSON.stringify({
        kind: "identity.assign",
        payload: { subject: "account", referenceId: mapping.ref, targetId, reason: "envelope" },
      }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_command" });
  }
  expect(await counts()).toEqual(before);
  expect((await auditRows()).length).toBe(records);
});

test("a commit whose guard fails writes neither the effect nor its record", async () => {
  const mapping = await seedParse(242, "smbc-bank:audit-guard");
  const plan = await planFor(mapping.ref, await target("target-audit-guard"));
  const approval = await approveFor(plan);
  expect(
    (
      await executeIdentityCommand(
        db,
        {
          operationId: "op-audit-guard-concurrent",
          actorId: "other-operator",
          actorVerification: "server",
          action: "assign",
          kind: "account",
          referenceId: mapping.ref,
          expectedRevision: 1,
          targetId: await target("target-audit-guard-other"),
          reason: "concurrent",
        },
        IDENTITY_POLICY_VERSION,
      )
    ).ok,
  ).toBe(true);
  const before = await counts();
  const audit = testCall("command.commit", operator.id);
  const stale = await commit(store, {
    operationId: "op-audit-guard",
    principal: operator,
    planId: plan.planId,
    approvalId: approval.approvalId,
    planners: changeMutationPlanners(db),
    now: NOW,
    audit,
  });
  expect(stale).toMatchObject({ ok: false, error: "stale_context" });
  expect(audit.recorded).toBe(false);
  expect(await counts()).toEqual(before);
  expect(await auditRows("idempotency_key='op-audit-guard'")).toEqual([]);
});

test("two different commits raced on one approved plan leave one effect and one record", async () => {
  const raced = await seedParse(243, "smbc-bank:audit-race");
  const racedPlan = await planFor(raced.ref, await target("target-audit-race"));
  const racedApproval = await approveFor(racedPlan);
  const calls = [testCall("command.commit", operator.id), testCall("command.commit", operator.id)];
  const results = await Promise.all(
    ["op-audit-race-a", "op-audit-race-b"].map((operationId, index) =>
      commit(store, {
        operationId,
        principal: operator,
        planId: racedPlan.planId,
        approvalId: racedApproval.approvalId,
        planners: changeMutationPlanners(db),
        now: NOW,
        audit: calls[index]!,
      }),
    ),
  );
  expect(results.filter((result) => result.ok)).toHaveLength(1);
  expect(calls.filter((call) => call.recorded)).toHaveLength(1);
  expect(
    await auditRows("operation='command.commit' AND target_ref=?", `plan:${racedPlan.planId}`),
  ).toHaveLength(1);
});

test("a commit resent and raced with itself leaves one receipt and one record", async () => {
  const resent = await seedParse(244, "smbc-bank:audit-resend");
  const resentPlan = await planFor(resent.ref, await target("target-audit-resend"));
  const resentApproval = await approveFor(resentPlan);
  const twins = [testCall("command.commit", operator.id), testCall("command.commit", operator.id)];
  const both = await Promise.all(
    twins.map((audit) =>
      commit(store, {
        operationId: "op-audit-resend",
        principal: operator,
        planId: resentPlan.planId,
        approvalId: resentApproval.approvalId,
        planners: changeMutationPlanners(db),
        now: NOW,
        audit,
      }),
    ),
  );
  expect(both.every((result) => result.ok)).toBe(true);
  expect(twins.filter((call) => call.recorded)).toHaveLength(1);
  expect(await auditRows("idempotency_key='op-audit-resend'")).toHaveLength(1);
});

test("an audit record that cannot be written rolls back the plan, approval or commit it records", async () => {
  const mapping = await seedParse(245, "smbc-bank:audit-refused");
  const targetId = await target("target-audit-refused");
  // A synthetic trigger makes every audit insert raise, as a record the table
  // refused would: the writer's whole batch must go with it.
  const failing = async <T>(work: () => Promise<T>): Promise<T> => {
    await db
      .prepare(
        "CREATE TRIGGER review_audit_write_fails BEFORE INSERT ON audit_records BEGIN SELECT RAISE(ABORT,'synthetic_audit_failure'); END",
      )
      .run();
    try {
      return await work();
    } finally {
      await db.prepare("DROP TRIGGER review_audit_write_fails").run();
    }
  };
  const records = (await auditRows()).length;
  const before = await counts();
  const payload = {
    subject: "account",
    referenceId: mapping.ref,
    targetId,
    reason: "operator corrected the mapping",
  };
  await expect(
    failing(() =>
      createPlan(
        "identity.assign",
        payload,
        {
          actor: operator,
          baseContextId: "identity-current-v1",
          now: NOW,
          ttlSeconds: 900,
          audit: testCall("command.plan", operator.id),
        },
        store,
      ),
    ),
  ).rejects.toThrow();
  expect(await counts()).toEqual(before);
  const plan = await planFor(mapping.ref, targetId);
  const planned = await counts();
  await expect(
    failing(() =>
      approve(store, {
        planId: plan.planId,
        planDigest: plan.planDigest,
        actor: operator,
        scope: [],
        ttlSeconds: 600,
        now: NOW,
        audit: testCall("command.approve", operator.id),
      }),
    ),
  ).rejects.toThrow();
  expect(await counts()).toEqual(planned);
  const approval = await approveFor(plan);
  const approved = await counts();
  const commitOnce = (audit: OperationCall) =>
    commit(store, {
      operationId: "op-audit-refused",
      principal: operator,
      planId: plan.planId,
      approvalId: approval.approvalId,
      planners: changeMutationPlanners(db),
      now: NOW,
      audit,
    });
  await expect(
    failing(() => commitOnce(testCall("command.commit", operator.id))),
  ).rejects.toThrow();
  expect(await counts()).toEqual(approved);
  expect((await auditRows()).length).toBe(records);
  // Once the record can be written, the same commit applies with its record.
  const audit = testCall("command.commit", operator.id);
  expect((await commitOnce(audit)).ok).toBe(true);
  expect(audit.recorded).toBe(true);
  expect(await auditRows("idempotency_key='op-audit-refused'")).toHaveLength(1);
}, 60_000);

test("delegated private binding admits a bounded plan but no financial adoption or forged family", async () => {
  const mapping = await seedParse(249, "smbc-bank:delegated");
  const targetId = await target("target-delegated");
  const body = {
    kind: "identity.assign",
    payload: {
      subject: "account",
      referenceId: mapping.ref,
      targetId,
      reason: "synthetic delegated plan",
    },
    idempotencyKey: "delegated-plan-1",
  };
  const owner = "delegated-owner-synthetic";
  const principal = `mcp-client:${owner}`;
  const authority = {
    delegationRef: `dlg_${"d".repeat(64)}`,
    writesPerDay: 1,
    notAfter: new Date(Date.now() + 600_000).toISOString(),
    commandFamilies: ["plan"],
    idempotencyKey: body.idempotencyKey,
    payloadDigest: await canonicalDigest({
      v: "kogane-delegated-payload-v1",
      operation: "command.plan",
      payload: body,
    }),
  };
  const headers = {
    "content-type": "application/json",
    "x-kogane-verified-actor": principal,
    "x-kogane-actor-kind": "delegated",
    "x-kogane-audit-path": "mcp",
    "x-kogane-correlation-id": crypto.randomUUID(),
    "x-kogane-delegation-ref": authority.delegationRef,
    "x-kogane-delegated-execution": JSON.stringify(authority),
  };
  const before = await counts();
  const planned = await mf.dispatchFetch("https://pipeline.internal/command/v1/plan", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  expect(planned.status).toBe(200);
  expect(planned.headers.get("x-kogane-audit-recorded")).toBe("1");
  const result = (await planned.json()) as { plan: ChangePlan; created: boolean };
  expect(result.created).toBe(true);
  const records = await auditRows("principal=?", principal);
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({
    principal_kind: "delegated",
    subject: owner,
    delegation_ref: authority.delegationRef,
    idempotency_key: body.idempotencyKey,
    operation: "command.plan",
    result: "applied",
  });
  const approved = await mf.dispatchFetch("https://pipeline.internal/command/v1/approve", {
    method: "POST",
    headers,
    body: JSON.stringify({ planId: result.plan.planId, planDigest: result.plan.planId }),
  });
  expect(approved.status).toBe(403);
  expect(await approved.json()).toEqual({ error: "confirmation_required" });
  const denied = await mf.dispatchFetch("https://pipeline.internal/command/v1/plan", {
    method: "POST",
    headers: {
      ...headers,
      "x-kogane-delegated-execution": JSON.stringify({ ...authority, commandFamilies: [] }),
    },
    body: JSON.stringify(body),
  });
  expect(denied.status).toBe(403);
  const forged = await mf.dispatchFetch("https://pipeline.internal/command/v1/plan", {
    method: "POST",
    headers: { ...headers, "x-kogane-actor-kind": "human" },
    body: JSON.stringify(body),
  });
  expect(forged.status).toBe(400);
  const changed = {
    ...body,
    idempotencyKey: "delegated-plan-2",
    payload: { ...body.payload, reason: "another synthetic plan" },
  };
  const changedAuth = {
    ...authority,
    idempotencyKey: changed.idempotencyKey,
    payloadDigest: await canonicalDigest({
      v: "kogane-delegated-payload-v1",
      operation: "command.plan",
      payload: changed,
    }),
  };
  const spent = await mf.dispatchFetch("https://pipeline.internal/command/v1/plan", {
    method: "POST",
    headers: { ...headers, "x-kogane-delegated-execution": JSON.stringify(changedAuth) },
    body: JSON.stringify(changed),
  });
  expect(spent.status).toBe(429);
  expect(await spent.json()).toEqual({ error: "delegation_budget_exceeded" });
  expect(await auditRows("principal=?", principal)).toHaveLength(1);
  const after = await counts();
  expect(after).toEqual({ ...before, plans: before.plans + 1 });
});

test("delegated R2 prepares without effects, binds family and revision, and commits once with audit", async () => {
  const mapping = await seedParse(250, "smbc-bank:delegated-r2");
  const targetId = await target("target-delegated-r2");
  const now = new Date().toISOString();
  const plan = await planFor(mapping.ref, targetId, operator, now);
  const p: DelegatedPrincipal = {
    kind: "delegated",
    id: "mcp-client:synthetic-r2-owner",
    delegator: "synthetic-r2-owner",
    capabilities: ["commands.decide.identity"],
    scopes: { sources: "*", accounts: "*", scheduleSources: [] },
    notAfter: new Date(Date.now() + 3_600_000).toISOString(),
    delegationRef: `dlg_${"e".repeat(64)}`,
    budget: { writesPerDay: 2 },
  };
  const call = (operation: OperationName) =>
    new Call(operation, {
      path: "mcp",
      subject: p.delegator,
      principal: p.id,
      principalKind: "agent",
      correlationId: crypto.randomUUID(),
    });
  const send = async (c: OperationCall, payload: unknown) =>
    mf.dispatchFetch(
      `https://pipeline.internal/command/v1/${c.operation.slice("command.".length)}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-kogane-verified-actor": p.id,
          "x-kogane-actor-kind": "delegated",
          ...c.envelopeHeaders(),
        },
        body: JSON.stringify(payload),
      },
    );
  const payload = {
    planId: plan.planId,
    planDigest: plan.planDigest,
    scope: [],
    idempotencyKey: "r2-approve",
  };
  const intent = {
    idempotencyKey: payload.idempotencyKey,
    payload,
    targetRef: `plan:${plan.planId}`,
    scope: null,
  };
  const before = await counts();
  const prep = await prepareDelegatedOperation(
    store,
    call("command.approve"),
    p,
    "commands.decide.identity",
    intent,
    undefined,
  );
  expect(Date.parse(prep.confirmation.expiresAt) - Date.now()).toBeLessThanOrEqual(600_000);
  expect(await counts()).toEqual(before);
  const c = call("command.approve");
  await confirmDelegatedOperation(
    store,
    c,
    p,
    "commands.decide.identity",
    intent,
    prep.confirmation.digest,
  );
  const changed = await send(c, { ...payload, scope: ["other"] });
  expect(changed.status).toBe(409);
  expect(await counts()).toEqual(before);
  const wrongFamily = await mf.dispatchFetch("https://pipeline.internal/command/v1/approve", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-kogane-verified-actor": p.id,
      "x-kogane-actor-kind": "delegated",
      ...c.envelopeHeaders(),
      "x-kogane-delegated-execution": JSON.stringify({
        ...c.delegatedExecution,
        commandFamilies: ["relation"],
      }),
    },
    body: JSON.stringify(payload),
  });
  expect(wrongFamily.status).toBe(403);
  const approved = await send(c, payload);
  expect(approved.status).toBe(200);
  expect(approved.headers.get("x-kogane-audit-recorded")).toBe("1");
  const result = (await approved.json()) as { approval: { approvalId: string } };
  expect((await counts()).approvals).toBe(before.approvals + 1);
  const repeated = await send(c, payload);
  expect(repeated.status).toBe(403);
  expect(await repeated.json()).toEqual({ error: "confirmation_used" });
  const commitPayload = {
    planId: plan.planId,
    approvalId: result.approval.approvalId,
    operationId: "r2-commit",
  };
  const commitIntent = {
    idempotencyKey: commitPayload.operationId,
    payload: commitPayload,
    targetRef: `plan:${plan.planId}`,
    scope: null,
  };
  const preview = await prepareDelegatedOperation(
    store,
    call("command.commit"),
    p,
    "commands.decide.identity",
    commitIntent,
    undefined,
  );
  const commitCall = call("command.commit");
  await confirmDelegatedOperation(
    store,
    commitCall,
    p,
    "commands.decide.identity",
    commitIntent,
    preview.confirmation.digest,
  );
  const committed = await send(commitCall, commitPayload);
  expect(committed.status).toBe(200);
  expect(committed.headers.get("x-kogane-audit-recorded")).toBe("1");
  const receipt = (await committed.json()) as {
    receipt: { principal: string; operationKind: string };
  };
  expect(receipt.receipt.principal).toBe(p.id);
  expect(receipt.receipt.operationKind).toBe("identity.assign");
  const rows = await auditRows("principal=?", p.id);
  expect(rows.filter((r) => r.result === "prepared")).toHaveLength(2);
  expect(rows.filter((r) => r.result === "applied")).toHaveLength(2);
  expect(rows.filter((r) => r.step === "confirm").every((r) => r.confirms_audit_id)).toBe(true);
  expect((await counts()).receipts).toBe(before.receipts + 1);
  expect((await getReceipt(store, p.id, "r2-commit")).ok).toBe(true);
}, 60_000);

test("R2 approval checks the pinned revision inside its insert and rolls back an exhausted delegated budget", async () => {
  const mapping = await seedParse(251, "smbc-bank:r2-raced-approval");
  const targetId = await target("target-r2-raced-approval");
  const now = new Date().toISOString();
  const plan = await planFor(mapping.ref, targetId, operator, now);
  const p: DelegatedPrincipal = {
    kind: "delegated",
    id: "mcp-client:synthetic-r2-race",
    delegator: "synthetic-r2-race",
    capabilities: ["commands.decide.identity"],
    scopes: { sources: "*", accounts: "*", scheduleSources: [] },
    notAfter: new Date(Date.now() + 3_600_000).toISOString(),
    delegationRef: `dlg_${"f".repeat(64)}`,
    budget: { writesPerDay: 1 },
  };
  const actor: Principal = {
    id: p.id,
    kind: "delegated",
    verification: "server",
    capabilities: ["interpretation.accept"],
  };
  const call = () =>
    new Call("command.approve", {
      path: "mcp",
      subject: p.delegator,
      principal: p.id,
      principalKind: "agent",
      correlationId: crypto.randomUUID(),
    });
  const payload = {
    planId: plan.planId,
    planDigest: plan.planDigest,
    scope: [],
    idempotencyKey: "r2-raced-approve",
  };
  const intent = {
    idempotencyKey: payload.idempotencyKey,
    payload,
    targetRef: `plan:${plan.planId}`,
    scope: null,
  };
  const prep = await prepareDelegatedOperation(
    store,
    call(),
    p,
    "commands.decide.identity",
    intent,
    undefined,
  );
  const audit = call();
  await confirmDelegatedOperation(
    store,
    audit,
    p,
    "commands.decide.identity",
    intent,
    prep.confirmation.digest,
  );
  let moved = false;
  const race: CommandStore = {
    first: store.first.bind(store),
    all: store.all.bind(store),
    batch: async (writes) => {
      if (!moved && writes.some((w) => w.sql.includes("INSERT INTO approvals"))) {
        moved = true;
        const result = await executeIdentityCommand(
          db,
          {
            operationId: "r2-race-human",
            actorId: operator.id,
            actorVerification: "server",
            action: "assign",
            kind: "account",
            referenceId: mapping.ref,
            expectedRevision: mapping.revision,
            targetId: await target("target-r2-race-other"),
            reason: "synthetic intervening operator change",
          },
          IDENTITY_POLICY_VERSION,
        );
        if ("error" in result) throw new Error(result.error);
      }
      return store.batch(writes);
    },
  };
  const countBefore = (await counts()).approvals;
  const result = await approve(race, { ...payload, actor, ttlSeconds: 600, now, audit });
  expect(result.ok).toBe(false);
  expect(moved).toBe(true);
  expect((await counts()).approvals).toBe(countBefore);
  expect(await auditRows("principal=? AND result='applied'", p.id)).toHaveLength(0);
  expect(await auditRows("principal=? AND result='prepared'", p.id)).toHaveLength(1);
  // An unbound delegated principal still cannot use the shared writer directly.
  const fresh = await planFor(mapping.ref, targetId, operator, new Date().toISOString());
  expect(
    await approve(store, {
      planId: fresh.planId,
      planDigest: fresh.planDigest,
      actor,
      scope: [],
      ttlSeconds: 600,
      now,
    }),
  ).toMatchObject({ ok: false, error: "approval_required" });
  expect(
    await commit(store, {
      operationId: "r2-unbound",
      planId: fresh.planId,
      approvalId: "ap_" + "0".repeat(64),
      principal: actor,
      planners: changeMutationPlanners(db),
      now,
    }),
  ).toMatchObject({ ok: false, error: "approval_required" });
  const boundPayload = {
    planId: fresh.planId,
    planDigest: fresh.planDigest,
    scope: [],
    idempotencyKey: "r2-bounded-first",
  };
  const boundIntent = {
    ...intent,
    idempotencyKey: boundPayload.idempotencyKey,
    payload: boundPayload,
    targetRef: `plan:${fresh.planId}`,
  };
  const first = await prepareDelegatedOperation(
    store,
    call(),
    p,
    "commands.decide.identity",
    boundIntent,
    undefined,
  );
  const firstAudit = call();
  await confirmDelegatedOperation(
    store,
    firstAudit,
    p,
    "commands.decide.identity",
    boundIntent,
    first.confirmation.digest,
  );
  expect(
    (await approve(store, { ...boundPayload, actor, ttlSeconds: 600, now, audit: firstAudit })).ok,
  ).toBe(true);
  const secondPayload = { ...boundPayload, idempotencyKey: "r2-bounded-second" };
  const secondIntent = {
    ...boundIntent,
    idempotencyKey: secondPayload.idempotencyKey,
    payload: secondPayload,
  };
  const second = await prepareDelegatedOperation(
    store,
    call(),
    p,
    "commands.decide.identity",
    secondIntent,
    undefined,
  );
  const secondAudit = call();
  await confirmDelegatedOperation(
    store,
    secondAudit,
    p,
    "commands.decide.identity",
    secondIntent,
    second.confirmation.digest,
  );
  const afterFirst = await counts();
  await expect(
    approve(store, {
      ...secondPayload,
      actor,
      ttlSeconds: 600,
      now: new Date().toISOString(),
      audit: secondAudit,
    }),
  ).rejects.toThrow();
  expect(await counts()).toEqual(afterFirst);
  expect(await auditRows("principal=? AND result='applied'", p.id)).toHaveLength(1);
}, 60_000);

test("audit-linked reversal refuses A after reassignment to B and guards original decision inside the native batch", async () => {
  const mapping = await seedParse(252, "smbc-bank:r2-linked-current");
  const now = new Date().toISOString();
  async function assign(operationId: string, targetId: string) {
    const plan = await planFor(mapping.ref, await target(targetId), operator, now);
    const approval = await approveFor(plan, now);
    const audit = testCall("command.commit");
    const result = await commit(store, {
      operationId,
      principal: operator,
      planId: plan.planId,
      approvalId: approval.approvalId,
      planners: changeMutationPlanners(db),
      now,
      audit,
    });
    if (!result.ok || !audit.recordedAuditId) throw new Error("synthetic assignment failed");
    return { plan, receipt: result.receipt, auditId: audit.recordedAuditId };
  }
  async function releasePlan() {
    const result = await createPlan(
      "identity.release-override",
      {
        subject: "account",
        referenceId: mapping.ref,
        reason: "synthetic linked release",
      },
      { actor: operator, baseContextId: "identity-current-v1", now, ttlSeconds: 900 },
      store,
    );
    if (!result.ok) throw new Error(result.error);
    return result.plan;
  }
  const a = await assign("r2-original-a", "target-r2-original-a");
  const firstRelease = await releasePlan();
  const principalId = `mcp-client:${operator.id}`;
  await expect(
    assertDelegatedReversal(store, operator.id, principalId, firstRelease, a.auditId),
  ).resolves.toMatchObject({ sql: expect.stringContaining("superseded_by IS NULL") });
  const b = await assign("r2-original-b", "target-r2-original-b");
  const secondRelease = await releasePlan();
  await expect(
    assertDelegatedReversal(store, operator.id, principalId, secondRelease, a.auditId),
  ).rejects.toMatchObject({ code: "revert_invalid" });
  const currentGuard = await assertDelegatedReversal(
    store,
    operator.id,
    principalId,
    secondRelease,
    b.auditId,
  );
  expect(currentGuard.binds).toContain(b.receipt.decisionRevisionId);
  expect((await getReceipt(store, operator.id, "r2-original-a")).ok).toBe(true);
  const currentMapping = await db
    .prepare("SELECT account_id,revision FROM current_account_mappings WHERE source_account_id=?")
    .bind(mapping.ref)
    .first<{ account_id: string; revision: number }>();
  expect(currentMapping).toEqual({
    account_id: "target-r2-original-b",
    revision: Number(b.receipt.result.revision),
  });

  const p: DelegatedPrincipal = {
    kind: "delegated",
    id: principalId,
    delegator: operator.id,
    capabilities: ["commands.decide.identity"],
    scopes: { sources: "*", accounts: "*", scheduleSources: [] },
    notAfter: new Date(Date.now() + 3_600_000).toISOString(),
    delegationRef: `dlg_${"c".repeat(64)}`,
    budget: { writesPerDay: 10 },
  };
  const actor: Principal = {
    id: p.id,
    kind: "delegated",
    verification: "server",
    capabilities: ["interpretation.accept"],
  };
  const call = (operation: "command.approve" | "command.commit") =>
    new Call(operation, {
      path: "mcp",
      subject: p.delegator,
      principal: p.id,
      principalKind: "agent",
      correlationId: crypto.randomUUID(),
    });
  async function bound(
    operation: "command.approve" | "command.commit",
    payload: Record<string, unknown>,
    key: string,
    revertsAuditId?: string,
  ) {
    const intent = {
      idempotencyKey: key,
      payload,
      targetRef: `plan:${secondRelease.planId}`,
      scope: null,
      ...(revertsAuditId ? { revertsAuditId } : {}),
    };
    const prepared = await prepareDelegatedOperation(
      store,
      call(operation),
      p,
      "commands.decide.identity",
      intent,
      undefined,
    );
    const audit = call(operation);
    await confirmDelegatedOperation(
      store,
      audit,
      p,
      "commands.decide.identity",
      intent,
      prepared.confirmation.digest,
    );
    return audit;
  }
  const approvalInput = {
    planId: secondRelease.planId,
    planDigest: secondRelease.planDigest,
    scope: [],
    idempotencyKey: "r2-linked-approval",
  };
  const approved = await approve(store, {
    ...approvalInput,
    actor,
    ttlSeconds: 600,
    now,
    audit: await bound("command.approve", approvalInput, approvalInput.idempotencyKey),
  });
  if (!approved.ok) throw new Error(approved.error);
  const payload = {
    planId: secondRelease.planId,
    approvalId: approved.approval.approvalId,
    operationId: "r2-linked-raced-release",
    revertsAuditId: b.auditId,
  };
  const audit = await bound("command.commit", payload, payload.operationId, b.auditId);
  let interposed = false;
  const raced: CommandStore = {
    first: store.first.bind(store),
    all: store.all.bind(store),
    batch: async (writes) => {
      if (!interposed && writes.some((w) => w.sql.includes("INSERT INTO operation_receipts"))) {
        interposed = true;
        // A release changes the original decision's active state, not the mapping revision.
        const external = await executeIdentityCommand(
          db,
          {
            operationId: "r2-linked-intervening-release",
            actorId: operator.id,
            actorVerification: "server",
            action: "release-override",
            kind: "account",
            referenceId: mapping.ref,
            expectedRevision: Number(b.receipt.result.revision),
            targetId: null,
            reason: "synthetic intervening release",
          },
          IDENTITY_POLICY_VERSION,
        );
        if (!external.ok) throw new Error(external.error);
      }
      return store.batch(writes);
    },
  };
  const before = await counts();
  const result = await commit(raced, {
    operationId: payload.operationId,
    principal: actor,
    planId: secondRelease.planId,
    approvalId: approved.approval.approvalId,
    planners: changeMutationPlanners(db),
    now,
    audit,
  });
  expect(interposed).toBe(true);
  expect(result).toMatchObject({ ok: false, error: "stale_context" });
  expect((await counts()).receipts).toBe(before.receipts);
  expect(
    await auditRows(
      "principal=? AND idempotency_key=? AND result='applied'",
      p.id,
      payload.operationId,
    ),
  ).toHaveLength(0);
  expect(
    await db
      .prepare("SELECT account_id,revision FROM current_account_mappings WHERE source_account_id=?")
      .bind(mapping.ref)
      .first<{ account_id: string; revision: number }>(),
  ).toEqual({ account_id: "target-r2-original-b", revision: Number(b.receipt.result.revision) });
  await expect(
    assertDelegatedReversal(store, operator.id, principalId, secondRelease, b.auditId),
  ).rejects.toMatchObject({ code: "revert_invalid" });
}, 60_000);
