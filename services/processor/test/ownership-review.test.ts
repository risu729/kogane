import { afterAll, expect } from "bun:test";
import { assertBindings, startPipeline, seedArtifact, publishParse } from "./harness.ts";
import {
  IDENTITY_POLICY_VERSION,
  identifyParse,
  type IdentityResolver,
} from "../src/identity-store.ts";
import { executeIdentityCommand } from "../src/identity-commands.ts";
import { cardSettlementSweep } from "../src/card-settlement-job.ts";
import { changeMutationPlanners } from "../src/change-commands.ts";
import {
  createPlan,
  approve,
  commit,
  d1CommandStore,
  type Principal,
  type RelationPayload,
  type CommandStore,
} from "../../../packages/application/src/index.ts";
import {
  ownershipReviewEvidenceRefs,
  ownershipReviewPartyRef,
} from "../../../packages/domain/src/ownership-review.ts";
import type { CardSettlementFacts } from "../../../packages/domain/src/card-settlement.ts";
import {
  OWNER_DEFAULT_PARTY,
  ownershipDeclarationRef,
} from "../../../packages/domain/src/ownership-declaration.ts";
import type { CardOwnershipSide } from "../../../packages/domain/src/card-ownership-review.ts";
import { queryCardOwnership } from "../../../packages/application/src/query/card-ownership.ts";
import { settledTest } from "./support/settle.ts";

const now = "2098-01-01T00:00:00.000Z";
const human: Principal = {
  id: "synthetic-human",
  kind: "human",
  verification: "server",
  capabilities: ["interpretation.propose", "interpretation.accept"],
};
const agent: Principal = {
  ...human,
  id: "synthetic-agent",
  kind: "agent",
  capabilities: ["interpretation.propose"],
};
const resolver: IdentityResolver = (input) => ({
  account: {
    key: [input.sourceAccount],
    label: "synthetic",
    role: input.sourceId === "myjcb" ? "card-statement" : "deposit",
    status: "provider-local",
    reason: "test",
  },
  instruments: [],
  issues: [],
});

// A new statement used to make the sweep revisit all the preceding cases.
// Collect the cases first so the runtime can give each its own migrated CORE.
type ReviewCase = (fixture: ReturnType<typeof reviewFixture>) => Promise<void>;
const cases: { name: string; body: ReviewCase; store: string }[] = [];
function test(name: string, body: ReviewCase) {
  const store = cases.length === 0 ? "DB" : "REVIEW_" + cases.length;
  cases.push({ name, body, store });
}

function reviewFixture(env: Env) {
  const db = env.DB;
  let next = 900,
    operation = 0;
  const nextId = () => ++next;
  async function candidate(accountResolver: IdentityResolver = resolver) {
    const statement = nextId(),
      bank = nextId(),
      amount = statement * 10;
    for (const [id, source] of [
      [statement, "myjcb"],
      [bank, "smbc-bank"],
    ] as const) {
      await seedArtifact(env, id, source, "synthetic", "ownership-command-" + id, {});
      await db
        .prepare(
          "INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json) VALUES(?,?,?,'1','2026-09-13','ok','[]')",
        )
        .bind(
          id,
          id,
          source === "myjcb" ? "myjcb-credit-statement-total" : "smbc-direct-transactions",
        )
        .run();
    }
    await db
      .prepare(`INSERT INTO balance_observations(parse_run_id,source_account,metric,amount_minor,amount_text,amount_scale,instrument,raw_locator,extra_json)
   VALUES(?,?,'credit_statement_payment_amount',?,?,0,'JPY','synthetic-total',?)`)
      .bind(
        statement,
        "myjcb:ownership-" + statement,
        amount,
        String(amount),
        JSON.stringify({
          _kogane: {
            period: "2026-09",
            paymentDate: "2026-09-10",
            snapshotSemantics: "provider-reported-monthly-payment-amount",
          },
        }),
      )
      .run();
    await db
      .prepare(`INSERT INTO transaction_observations(parse_run_id,source_account,external_id,status,amount_minor,amount_text,amount_scale,currency,as_of,raw_locator,extra_json)
   VALUES(?,?,?,'posted',?,?,0,'JPY','2026-09-10T00:00:00+09:00','synthetic-debit',?)`)
      .bind(
        bank,
        "smbc-bank:ownership-" + bank,
        "provider-" + bank,
        -amount,
        String(-amount),
        JSON.stringify({ _kogane: { direction: "outflow", amountSignSource: "direction" } }),
      )
      .run();
    for (const [id, source] of [
      [statement, "myjcb"],
      [bank, "smbc-bank"],
    ] as const) {
      await publishParse(db, id);
      await identifyParse(
        db,
        {
          id,
          artifact_id: id,
          source_id: source,
          producer_id: "collector-r2-importer",
          fetch_run_id: id,
        },
        accountResolver,
      );
    }
    await cardSettlementSweep(db);
    const c = await db
      .prepare(
        "SELECT id,facts_json FROM card_settlement_candidates WHERE statement_parse_run_id=?",
      )
      .bind(statement)
      .first<{ id: string; facts_json: string }>();
    if (!c) throw new Error("synthetic candidate missing");
    const facts = JSON.parse(c.facts_json) as CardSettlementFacts;
    const fact = facts.statement.ref,
      observation = Number(fact.id.split(":")[1]);
    const mapping = await db
      .prepare(
        "SELECT m.id,m.source_account_id,m.account_id FROM current_identity_observations o JOIN current_account_mappings m ON m.source_account_id=o.source_account_id WHERE o.kind='balance' AND o.observation_id=?",
      )
      .bind(observation)
      .first<{ id: string; source_account_id: string; account_id: string }>();
    if (!mapping) throw new Error("synthetic mapping missing");
    const payload: RelationPayload = {
      relationKind: "liable_party",
      fromRef: "account:" + mapping.account_id,
      toRef: "party:本人A",
      validFrom: null,
      validTo: null,
      evidenceRefs: ownershipReviewEvidenceRefs(c.id, fact, mapping.id),
      reason: "Statement evidence and account ownership verified by operator",
    };
    return { proposalId: c.id, payload, statement, bank, mapping, facts };
  }
  async function planned(
    payload: RelationPayload,
    actor = human,
    kind: "relation.accept" | "relation.reject" = "relation.accept",
  ) {
    const store = d1CommandStore(db);
    const p = await createPlan(
      kind,
      payload,
      { actor, baseContextId: "identity-current-v1", now, ttlSeconds: 600 },
      store,
    );
    if (!p.ok) throw new Error(JSON.stringify(p));
    return p.plan;
  }
  async function prepared(
    payload: RelationPayload,
    kind: "relation.accept" | "relation.reject" = "relation.accept",
  ) {
    const store = d1CommandStore(db),
      plan = await planned(payload, human, kind);
    const a = await approve(store, {
      planId: plan.planId,
      planDigest: plan.planDigest,
      actor: human,
      scope: [],
      ttlSeconds: 600,
      now,
    });
    if (!a.ok) throw new Error(JSON.stringify(a));
    const operationId = "ownership-review-" + ++operation;
    return {
      plan,
      approvalId: a.approval.approvalId,
      run: (alternate: CommandStore = store) =>
        commit(alternate, {
          operationId,
          principal: human,
          planId: plan.planId,
          approvalId: a.approval.approvalId,
          now,
          planners: changeMutationPlanners(db),
        }),
    };
  }
  return { db, candidate, planned, prepared, nextId };
}

test("explicit Unicode party and evidence pass human lifecycle without accepting any financial match", async ({
  db,
  candidate,
  prepared,
}) => {
  expect(ownershipReviewPartyRef("party:本人A")).toBe(true);
  expect(ownershipReviewPartyRef("party:")).toBe(false);
  expect(ownershipReviewPartyRef("party:A|B")).toBe(false);
  const c = await candidate(),
    p = await prepared(c.payload);
  expect(p.plan.simulation.targets).toHaveLength(4);
  expect(p.plan.simulation.invalidations).toContain("review:card-ownership");
  expect((await p.run()).ok).toBe(true);
  const status = await db
    .prepare("SELECT status FROM card_settlement_reviews WHERE id=?")
    .bind(c.proposalId)
    .first<{ status: string }>();
  expect(status?.status).toBe("proposed");
  expect(
    (await db.prepare("SELECT count(*) AS n FROM allocations").first<{ n: number }>())!.n,
  ).toBe(0);

  const bankMapping = await db
    .prepare(
      "SELECT m.id,m.account_id FROM current_identity_observations o JOIN current_account_mappings m ON m.source_account_id=o.source_account_id WHERE o.kind='transaction' AND o.parse_run_id=?",
    )
    .bind(c.bank)
    .first<{ id: string; account_id: string }>();
  if (!bankMapping) throw new Error("bank mapping missing");
  const bankPayload: RelationPayload = {
    ...c.payload,
    relationKind: "beneficial_owner",
    fromRef: "account:" + bankMapping.account_id,
    evidenceRefs: ownershipReviewEvidenceRefs(c.proposalId, c.facts.bankDebit.ref, bankMapping.id),
  };
  expect((await (await prepared(bankPayload)).run()).ok).toBe(true);
  await cardSettlementSweep(db);
  const refreshed = await db
    .prepare(
      "SELECT id FROM card_settlement_reviews WHERE statement_parse_run_id=? AND json_extract(facts_json,'$.ownership')='established-same' AND status='proposed'",
    )
    .bind(c.statement)
    .first<{ id: string }>();
  expect(refreshed?.id).toBeDefined();
  expect(refreshed?.id).not.toBe(c.proposalId);
  expect(
    (await db.prepare("SELECT count(*) AS n FROM allocations").first<{ n: number }>())!.n,
  ).toBe(0);
});

test("sole-personal declarations retain provenance for each role, replay safely and withdraw append-only", async ({
  db,
  candidate,
  prepared,
}) => {
  const c = await candidate(),
    store = d1CommandStore(db);
  const review = (await queryCardOwnership(store, c.proposalId))!;
  for (const side of review.sides) {
    const marker = ownershipDeclarationRef(side.role, "2026-10-10")!;
    const payload: RelationPayload = {
      ...c.payload,
      relationKind: side.role,
      fromRef: "account:" + side.accountId,
      evidenceRefs: [...side.evidenceRefs, marker],
      reason: "Synthetic sole-personal declaration; provider name unverified",
    };
    const p = await prepared(payload);
    expect(p.plan.simulation.ownershipDeclaration).toEqual({
      kind: "self-declared",
      scope: "sole-personal",
      role: side.role,
      declaredOn: "2026-10-10",
      providerNameVerified: false,
    });
    const first = await p.run();
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error("synthetic declaration commit failed");
    expect(await p.run()).toEqual({ ...first, replayed: true });
    const saved = (await queryCardOwnership(store, c.proposalId))!.sides.find(
      (s) => s.role === side.role,
    )!;
    expect(saved.claims[0]!.evidenceRefs).toContain(marker);
    expect(saved.selfDeclarationBlockers).toContain("ownership_claims_require_review");
    const corrected = await prepared(
      {
        ...payload,
        evidenceRefs: side.evidenceRefs,
        reason: "Withdraw synthetic declaration after review",
      },
      "relation.reject",
    );
    expect((await corrected.run()).ok).toBe(true);
    const history = await db
      .prepare(
        "SELECT status,evidence_refs_json FROM entity_relations WHERE kind=? AND from_ref=? ORDER BY rowid",
      )
      .bind(side.role, payload.fromRef)
      .all<{ status: string; evidence_refs_json: string }>();
    expect(history.results.map((r) => r.status)).toEqual(["accepted", "rejected"]);
    expect(JSON.parse(history.results[0]!.evidence_refs_json)).toContain(marker);
    expect(
      (await queryCardOwnership(store, c.proposalId))!.sides.find((s) => s.role === side.role)!
        .selfDeclarationBlockers,
    ).toContain("ownership_claims_require_review");
  }
  expect(
    (await db
      .prepare("SELECT status FROM card_settlement_reviews WHERE id=?")
      .bind(c.proposalId)
      .first<{ status: string }>())!.status,
  ).toBe("proposed");
  expect(
    (await db.prepare("SELECT count(*) AS n FROM allocations").first<{ n: number }>())!.n,
  ).toBe(0);
});

test("declarations require exact candidate context and role, and do not grant agents approval", async ({
  db,
  candidate,
  planned,
}) => {
  const c = await candidate(),
    store = d1CommandStore(db);
  const marker = ownershipDeclarationRef("liable_party", "2026-10-10")!;
  const payload = { ...c.payload, evidenceRefs: [...c.payload.evidenceRefs, marker] };
  const plan = await planned(payload, agent);
  expect(
    (
      await createPlan(
        "relation.reject",
        payload,
        { actor: human, baseContextId: "synthetic", now, ttlSeconds: 600 },
        store,
      )
    ).ok,
  ).toBe(false);
  expect(
    (
      await approve(store, {
        planId: plan.planId,
        planDigest: plan.planDigest,
        actor: agent,
        scope: [],
        ttlSeconds: 600,
        now,
      })
    ).ok,
  ).toBe(false);
  for (const refs of [
    [marker],
    [...c.payload.evidenceRefs, marker.replace("liable_party", "beneficial_owner")],
    [...c.payload.evidenceRefs, marker.replace("sole-personal-v1", "joint-v1")],
    [...c.payload.evidenceRefs, marker, ownershipDeclarationRef("liable_party", "2026-10-11")!],
    [...c.payload.evidenceRefs, marker, "provider:invented"],
  ]) {
    expect(
      (
        await createPlan(
          "relation.accept",
          { ...payload, evidenceRefs: refs },
          { actor: human, baseContextId: "synthetic", now, ttlSeconds: 600 },
          store,
        )
      ).ok,
    ).toBe(false);
  }
});

test("an aggregate or unresolved connection root requires explicit scope review, not a declaration", async ({
  db,
  candidate,
  planned,
}) => {
  for (const status of ["aggregate", "unresolved"] as const) {
    const c = await candidate((input) => ({
      account: {
        key: [input.sourceAccount],
        label: "synthetic",
        reason: "synthetic-root-scope",
        role: input.sourceId === "myjcb" ? "card-statement-aggregate" : "deposit",
        status: input.sourceId === "myjcb" ? status : "provider-local",
      },
      instruments: [],
      issues: [],
    }));
    const store = d1CommandStore(db);
    const side = (await queryCardOwnership(store, c.proposalId))!.sides[0]!;
    expect(side.blockers).toEqual([]);
    expect(side.selfDeclarationBlockers).toContain("single_account_scope_unconfirmed");
    const declaration = {
      ...c.payload,
      evidenceRefs: [
        ...c.payload.evidenceRefs,
        ownershipDeclarationRef("liable_party", "2026-10-10")!,
      ],
    };
    expect(
      (
        await createPlan(
          "relation.accept",
          declaration,
          { actor: human, baseContextId: "synthetic", now, ttlSeconds: 600 },
          store,
        )
      ).ok,
    ).toBe(false);
    // The existing, explicit evidence review remains available; this test
    // plans it but never represents its aggregate as an individual card.
    expect((await planned(c.payload)).simulation.ownershipDeclaration).toBeUndefined();
    expect(
      (await db
        .prepare("SELECT count(*) AS n FROM entity_relations WHERE from_ref=?")
        .bind(c.payload.fromRef)
        .first<{ n: number }>())!.n,
    ).toBe(0);
  }
});

test("a declaration on an account its current mapping reclassified is accepted, whatever the first run wrote (#1599)", async ({
  db,
  candidate,
  prepared,
}) => {
  // The first identity run wrote the bank account's entity as an unresolved
  // placeholder (`accounts` keeps that, the ADR 0012 limit).
  const c = await candidate((input) => ({
    account: {
      key: [input.sourceAccount],
      label: "synthetic",
      reason: "synthetic-first-run",
      role: input.sourceId === "myjcb" ? "card-statement" : "source-account",
      status: input.sourceId === "myjcb" ? "provider-local" : "unresolved",
    },
    instruments: [],
    issues: [],
  }));
  const store = d1CommandStore(db);
  const bankSide = async () =>
    (await queryCardOwnership(store, c.proposalId))!.sides.find(
      (side) => side.role === "beneficial_owner",
    )!;
  const first = await bankSide();
  expect(first.selfDeclarationBlockers).toContain("single_account_scope_unconfirmed");
  // A later policy reclassifies it: a rule revision of the same source account
  // onto the same entity, its status on the revision and its plan's role in
  // `account_mapping_roles`, as the identity store writes them
  // (identity-store.test.ts, the SMBC AUD case of ADR 0118).
  const current = (await db
    .prepare(
      "SELECT id,source_account_id,account_id,revision FROM current_account_mappings WHERE source_account_id=?",
    )
    .bind(first.sourceAccountId)
    .first<{ id: string; source_account_id: string; account_id: string; revision: number }>())!;
  const reclassified = current.id + "-r" + String(current.revision + 1);
  await db.batch([
    db
      .prepare(
        `INSERT INTO account_mappings(id,source_account_id,revision,account_id,method,reason,policy_version,created_at,label,status)
         VALUES(?,?,?,?,'rule','synthetic-reclassified',2,?,'synthetic deposit','provider-local')`,
      )
      .bind(reclassified, current.source_account_id, current.revision + 1, current.account_id, now),
    db.prepare("INSERT INTO account_mapping_roles VALUES(?,'deposit')").bind(reclassified),
  ]);
  expect(
    await db
      .prepare("SELECT role,status FROM accounts WHERE id=?")
      .bind(current.account_id)
      .first(),
  ).toEqual({ role: "source-account", status: "unresolved" });
  expect((await bankSide()).selfDeclarationBlockers).toEqual([]);
  // The operator confirms the reclassified mapping by hand: the manual
  // revision records no role of its own and keeps the one the reference's
  // rule revision recorded, as it keeps that revision's label and status.
  expect(
    (
      await executeIdentityCommand(
        db,
        {
          operationId: "op-ownership-reclassified-confirm",
          actorId: "synthetic-human",
          actorVerification: "server",
          action: "assign",
          kind: "account",
          referenceId: current.source_account_id,
          expectedRevision: current.revision + 1,
          targetId: current.account_id,
          reason: "Synthetic manual confirmation of the reclassified deposit",
        },
        IDENTITY_POLICY_VERSION,
      )
    ).ok,
  ).toBe(true);
  const side = await bankSide();
  expect(side.mappingRevision).toBe(current.revision + 2);
  expect(side.blockers).toEqual([]);
  expect(side.selfDeclarationBlockers).toEqual([]);
  const marker = ownershipDeclarationRef("beneficial_owner", "2026-10-10")!;
  const p = await prepared({
    ...c.payload,
    relationKind: "beneficial_owner",
    fromRef: "account:" + side.accountId,
    evidenceRefs: [...side.evidenceRefs, marker],
    reason: "Synthetic sole-personal declaration on a reclassified deposit",
  });
  expect(p.plan.simulation.ownershipDeclaration).toMatchObject({
    kind: "self-declared",
    scope: "sole-personal",
    role: "beneficial_owner",
  });
  expect((await p.run()).ok).toBe(true);
});

test("the owner default (ADR 0082) names the owner on both sides, admits a card root and never an unresolved one", async ({
  db,
  candidate,
  prepared,
}) => {
  for (const status of ["aggregate", "unresolved"] as const) {
    const c = await candidate((input) => ({
      account: {
        key: [input.sourceAccount],
        label: "synthetic",
        reason: "synthetic-owner-default",
        role: input.sourceId === "myjcb" ? "card-statement-aggregate" : "deposit",
        status: input.sourceId === "myjcb" ? status : "provider-local",
      },
      instruments: [],
      issues: [],
    }));
    const store = d1CommandStore(db);
    const review = (await queryCardOwnership(store, c.proposalId))!;
    const [card, bank] = review.sides as [CardOwnershipSide, CardOwnershipSide];
    expect(card.selfDeclarationBlockers).toContain("single_account_scope_unconfirmed");
    expect(bank.ownerDefaultBlockers).toEqual([]);
    const defaultPayload = (side: CardOwnershipSide, toRef = OWNER_DEFAULT_PARTY) => ({
      ...c.payload,
      relationKind: side.role,
      fromRef: "account:" + side.accountId,
      toRef,
      evidenceRefs: [
        ...side.evidenceRefs,
        ownershipDeclarationRef(side.role, "2026-11-07", "owner-default")!,
      ],
      reason: "Owner default: an account with no recorded owner is the owner's",
    });
    // Another party name is not the owner default.
    expect(
      (
        await createPlan(
          "relation.accept",
          defaultPayload(bank, "party:someone-else"),
          { actor: human, baseContextId: "synthetic", now, ttlSeconds: 600 },
          store,
        )
      ).ok,
    ).toBe(false);
    if (status === "unresolved") {
      expect(card.ownerDefaultBlockers).toContain("single_account_scope_unconfirmed");
      expect(
        (
          await createPlan(
            "relation.accept",
            defaultPayload(card),
            { actor: human, baseContextId: "synthetic", now, ttlSeconds: 600 },
            store,
          )
        ).ok,
      ).toBe(false);
      continue;
    }
    expect(card.ownerDefaultBlockers).toEqual([]);
    for (const side of [card, bank]) {
      const p = await prepared(defaultPayload(side));
      expect(p.plan.simulation.ownershipDeclaration).toEqual({
        kind: "self-declared",
        scope: "owner-default",
        role: side.role,
        declaredOn: "2026-11-07",
        providerNameVerified: false,
      });
      expect((await p.run()).ok).toBe(true);
    }
    const after = (await queryCardOwnership(store, c.proposalId))!;
    for (const side of after.sides) {
      expect(side.claims[0]!.partyRef).toBe(OWNER_DEFAULT_PARTY);
      // A recorded claim now wins over another default.
      expect(side.ownerDefaultBlockers).toContain("ownership_claims_require_review");
    }
    // The next sweep proposes the same match with the owner established.
    await cardSettlementSweep(db);
    const owned = await db
      .prepare(
        "SELECT facts_json FROM card_settlement_candidates WHERE statement_parse_run_id=? ORDER BY created_at DESC,id DESC LIMIT 1",
      )
      .bind(c.statement)
      .first<{ facts_json: string }>();
    expect(JSON.parse(owned!.facts_json)).toMatchObject({
      ownership: "established-same",
      statement: { ownerRef: OWNER_DEFAULT_PARTY },
      bankDebit: { ownerRef: OWNER_DEFAULT_PARTY },
    });
  }
});

const aggregateRootResolver: IdentityResolver = (input) => ({
  account: {
    key: [input.sourceAccount],
    label: "synthetic",
    reason: "synthetic-owner-default",
    role: input.sourceId === "myjcb" ? "card-statement-aggregate" : "deposit",
    status: input.sourceId === "myjcb" ? "aggregate" : "provider-local",
  },
  instruments: [],
  issues: [],
});
for (const [conflictKind, scope] of [
  ["beneficial_owner", "sole-personal"],
  ["contradicts", "sole-personal"],
  // The owner default on a MyJCB root (ADR 0082): the receipt guard re-checks
  // the default's own account scope, not the sole-personal one.
  ["beneficial_owner", "owner-default"],
  ["contradicts", "owner-default"],
] as const) {
  test(`a ${conflictKind} judgement arriving inside commit blocks a ${scope} declaration atomically`, async ({
    db,
    candidate,
    prepared,
  }) => {
    const c = await candidate(scope === "owner-default" ? aggregateRootResolver : resolver),
      store = d1CommandStore(db);
    const payload = {
      ...c.payload,
      ...(scope === "owner-default" ? { toRef: OWNER_DEFAULT_PARTY } : {}),
      evidenceRefs: [
        ...c.payload.evidenceRefs,
        ownershipDeclarationRef("liable_party", "2026-10-10", scope)!,
      ],
    };
    const p = await prepared(payload);
    // Neither a different role nor a contradiction advances the old role-specific
    // ownership pin; the new in-batch context guard must catch both.
    const other = await prepared({
      ...c.payload,
      relationKind: conflictKind,
      evidenceRefs: ["synthetic:reviewed-third-party"],
      toRef: "party:third-party",
    });
    const receipts = (await db
      .prepare("SELECT count(*) AS n FROM operation_receipts")
      .first<{ n: number }>())!.n;
    let injected = false;
    const racing: CommandStore = {
      ...store,
      batch: async (writes) => {
        if (!injected) {
          injected = true;
          expect((await other.run()).ok).toBe(true);
        }
        return store.batch(writes);
      },
    };
    expect((await p.run(racing)).ok).toBe(false);
    expect(
      (await db.prepare("SELECT count(*) AS n FROM operation_receipts").first<{ n: number }>())!.n,
    ).toBe(receipts + 1);
    expect(
      (await db
        .prepare("SELECT uses_remaining FROM approvals WHERE approval_id=?")
        .bind(p.approvalId)
        .first<{ uses_remaining: number }>())!.uses_remaining,
    ).toBe(1);
    expect(
      (await db
        .prepare(
          "SELECT count(*) AS n FROM entity_relations WHERE kind='liable_party' AND from_ref=?",
        )
        .bind(c.payload.fromRef)
        .first<{ n: number }>())!.n,
    ).toBe(0);
    expect(
      (
        await createPlan(
          "relation.accept",
          payload,
          { actor: human, baseContextId: "synthetic", now, ttlSeconds: 600 },
          store,
        )
      ).ok,
    ).toBe(false);
  });
}
test("agent may propose but cannot approve ownership; missing/spoofed proof or account is rejected", async ({
  db,
  candidate,
  planned,
}) => {
  const c = await candidate(),
    plan = await planned(c.payload, agent),
    store = d1CommandStore(db);
  expect(
    (
      await approve(store, {
        planId: plan.planId,
        planDigest: plan.planDigest,
        actor: agent,
        scope: [],
        ttlSeconds: 600,
        now,
      })
    ).ok,
  ).toBe(false);
  for (const payload of [
    { ...c.payload, evidenceRefs: c.payload.evidenceRefs.slice(0, 3) },
    {
      ...c.payload,
      evidenceRefs: [...c.payload.evidenceRefs.slice(0, 3), "account_mapping:invented"],
    },
    { ...c.payload, toRef: "party:bad|identifier" },
    { ...c.payload, fromRef: "account:invented" },
    { ...c.payload, validFrom: "2026-09-01" },
  ]) {
    expect(
      (
        await createPlan(
          "relation.accept",
          payload,
          { actor: human, baseContextId: "identity-current-v1", now, ttlSeconds: 600 },
          store,
        )
      ).ok,
    ).toBe(false);
  }
});
test("a competing owner claim arriving at batch time invalidates the approved plan atomically", async ({
  db,
  candidate,
  prepared,
}) => {
  const c = await candidate(),
    first = await prepared(c.payload),
    other = await prepared({ ...c.payload, toRef: "party:本人B" });
  const store = d1CommandStore(db);
  let injected = false;
  const racing: CommandStore = {
    ...store,
    batch: async (writes) => {
      if (!injected) {
        injected = true;
        expect((await other.run()).ok).toBe(true);
      }
      return store.batch(writes);
    },
  };
  expect((await first.run(racing)).ok).toBe(false);
  expect(
    (await db
      .prepare("SELECT uses_remaining FROM approvals WHERE approval_id=?")
      .bind(first.approvalId)
      .first<{ uses_remaining: number }>())!.uses_remaining,
  ).toBe(1);
  const rows = await db
    .prepare("SELECT to_ref FROM entity_relations WHERE kind='liable_party' AND from_ref=?")
    .bind(c.payload.fromRef)
    .all<{ to_ref: string }>();
  expect(rows.results.map((row) => row.to_ref)).toEqual(["party:本人B"]);
});
test("changed publication at batch time writes no ownership, receipt, or spent approval", async ({
  db,
  candidate,
  prepared,
  nextId,
}) => {
  const c = await candidate(),
    p = await prepared(c.payload),
    store = d1CommandStore(db);
  const before = (await db
    .prepare("SELECT count(*) AS n FROM operation_receipts")
    .first<{ n: number }>())!.n;
  let injected = false;
  const racing: CommandStore = {
    ...store,
    batch: async (writes) => {
      if (!injected) {
        injected = true;
        // A successful replacement parse publishes no old statement observation.
        const newer = nextId();
        await db
          .prepare(
            "INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json) VALUES(?,?,'myjcb-credit-statement-total','2','2026-09-14','ok','[]')",
          )
          .bind(newer, c.statement)
          .run();
        await publishParse(db, newer);
      }
      return store.batch(writes);
    },
  };
  expect((await p.run(racing)).ok).toBe(false);
  expect(
    (await db.prepare("SELECT count(*) AS n FROM operation_receipts").first<{ n: number }>())!.n,
  ).toBe(before);
  expect(
    (await db
      .prepare("SELECT uses_remaining FROM approvals WHERE approval_id=?")
      .bind(p.approvalId)
      .first<{ uses_remaining: number }>())!.uses_remaining,
  ).toBe(1);
  expect(
    (await db
      .prepare("SELECT count(*) AS n FROM entity_relations WHERE from_ref=?")
      .bind(c.payload.fromRef)
      .first<{ n: number }>())!.n,
  ).toBe(0);
});

test("account remapping at batch time cannot attach the approved ownership proof to a different account", async ({
  db,
  candidate,
  prepared,
}) => {
  const c = await candidate(),
    p = await prepared(c.payload),
    store = d1CommandStore(db);
  await db
    .prepare(
      "INSERT INTO accounts(id,label,role,status) VALUES('synthetic-remapped-account','synthetic remapping','deposit','identified')",
    )
    .run();
  let injected = false;
  const racing: CommandStore = {
    ...store,
    batch: async (writes) => {
      if (!injected) {
        injected = true;
        await db
          .prepare(`INSERT INTO account_mappings(id,source_account_id,revision,account_id,method,reason,policy_version,created_at,label,status)
    SELECT 'synthetic-remapping-proof',source_account_id,revision+1,'synthetic-remapped-account','manual','Explicit identity correction',policy_version,'2098','synthetic','identified'
    FROM account_mappings WHERE id=?`)
          .bind(c.mapping.id)
          .run();
      }
      return store.batch(writes);
    },
  };
  expect((await p.run(racing)).ok).toBe(false);
  expect(
    (await db
      .prepare("SELECT uses_remaining FROM approvals WHERE approval_id=?")
      .bind(p.approvalId)
      .first<{ uses_remaining: number }>())!.uses_remaining,
  ).toBe(1);
  expect(
    (await db
      .prepare("SELECT count(*) AS n FROM entity_relations WHERE from_ref=?")
      .bind(c.payload.fromRef)
      .first<{ n: number }>())!.n,
  ).toBe(0);
});

// Start workerd and obtain its bindings at module load (test/support/settle.ts).
// All cases use the same runtime and content-addressed evidence bucket.
// Seeding, identity, sweeps and commands still run inside the individual tests.
const extraCores = cases.slice(1).map(({ store }) => store);
const { mf, env } = await startPipeline(undefined, {}, extraCores);
afterAll(() => mf.dispose());
const run = settledTest();
for (const { name, body, store } of cases) {
  const bindings: unknown = store === "DB" ? env : { ...env, DB: await mf.getD1Database(store) };
  assertBindings(bindings);
  run(name, () => body(reviewFixture(bindings)));
}
