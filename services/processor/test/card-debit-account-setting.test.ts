// The per-card debit account setting commands (ADR 0139, CORE 0126) through
// the whole change lifecycle on a migrated store: plan → approve → commit,
// the checks the planner makes, the card's expected revision, and the
// table's own triggers. Synthetic accounts only; no amounts, no provider text.
import type { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import {
  approve,
  commit,
  createPlan,
  type ChangeKind,
  type CommandStore,
  type Principal,
} from "../../../packages/application/src/index.ts";
import { validPayload } from "../../../packages/application/src/command/contract.ts";
import {
  migratedDatabase,
  sqliteCommandStore,
} from "../../../packages/application/test/sqlite-store.ts";
import { cardDebitAccountSettingMutation } from "../src/card-debit-account-commands.ts";
import { changeMutationPlanners } from "../src/change-commands.ts";

const operator: Principal = {
  id: "operator@synthetic.test",
  kind: "human",
  verification: "server",
  capabilities: ["interpretation.propose", "interpretation.accept"],
};
const NOW = "2098-01-01T00:00:00.000Z";
const PRODUCER = "collector-r2-importer";
const planners = {
  "card-debit-account.record": cardDebitAccountSettingMutation,
  "card-debit-account.end": cardDebitAccountSettingMutation,
  "card-debit-account.withdraw": cardDebitAccountSettingMutation,
};

/** account id, role, status, source, reference */
const ACCOUNTS = [
  ["acct-card", "card-statement", "identified", "vpass", "vpass:card:synthetic-1"],
  ["acct-card-2", "card-statement", "identified", "vpass", "vpass:card:synthetic-2"],
  ["acct-jcb-root", "card-statement-aggregate", "aggregate", "myjcb", "myjcb:synthetic:root"],
  ["acct-yen", "deposit", "identified", "smbc-bank", "smbc-bank:ordinary-yen"],
  ["acct-aud", "deposit", "identified", "smbc-bank", "smbc-bank:ordinary-foreign-aud"],
  ["acct-shinsei", "deposit", "provider-local", "sbi-shinsei-bank", "sbi-shinsei:synthetic"],
  ["acct-unresolved", "deposit", "unresolved", "smbc-bank", "smbc-bank:synthetic-unresolved"],
] as const;

beforeAll(() => {
  migratedDatabase();
}, 60_000);

function seeded(): { db: Database; store: CommandStore } {
  const db = migratedDatabase();
  for (const [id, role, status, source, reference] of ACCOUNTS) {
    db.run("INSERT INTO accounts VALUES(?,'Synthetic',?,?)", [id, role, status]);
    db.run("INSERT INTO source_accounts VALUES(?,?,?,?)", [
      `sa-${id}`,
      source,
      PRODUCER,
      JSON.stringify([reference]),
    ]);
    db.run(
      "INSERT INTO account_mappings VALUES(?,?,1,?,'rule','synthetic',1,'2026-01-01','Synthetic',?)",
      [`m-${id}`, `sa-${id}`, id, status],
    );
  }
  return { db, store: sqliteCommandStore(db) };
}

let operations = 0;
async function run(store: CommandStore, kind: ChangeKind, payload: unknown, now = NOW) {
  const planned = await createPlan(
    kind,
    payload,
    { actor: operator, baseContextId: "identity-current-v1", now, ttlSeconds: 900 },
    store,
  );
  if (!planned.ok) return planned;
  const approved = await approve(store, {
    planId: planned.plan.planId,
    planDigest: planned.plan.planDigest,
    actor: operator,
    scope: [],
    ttlSeconds: 900,
    now,
  });
  if (!approved.ok) return approved;
  const committed = await commit(store, {
    operationId: `op-${++operations}`,
    principal: operator,
    planId: planned.plan.planId,
    approvalId: approved.approval.approvalId,
    planners,
    now,
  });
  return committed.ok ? { ...committed, plan: planned.plan } : committed;
}

const record = (over: Record<string, unknown> = {}) => ({
  cardAccountId: "acct-card",
  bankAccountId: "acct-yen",
  validFrom: "2025-04-10",
  validTo: null,
  reason: "From the owner's notes",
  ...over,
});
function settings(db: Database) {
  return db
    .query(
      "SELECT setting_id,revision,action,card_account_id,bank_account_id,valid_from,valid_to FROM card_debit_account_settings ORDER BY created_at,setting_id,revision",
    )
    .all() as {
    setting_id: string;
    revision: number;
    action: string;
    valid_from: string;
    valid_to: string | null;
  }[];
}
function live(db: Database) {
  return db
    .query(
      "SELECT setting_id,revision,bank_account_id,valid_from,valid_to FROM current_card_debit_account_settings ORDER BY valid_from",
    )
    .all();
}

describe("payload contract", () => {
  test("exact keys, civil dates and an ordered period", () => {
    expect(validPayload("card-debit-account.record", record())).toBe(true);
    expect(validPayload("card-debit-account.record", record({ validTo: "2025-04-10" }))).toBe(true);
    for (const bad of [
      record({ validTo: "2025-04-09" }),
      record({ validFrom: "2025-02-30" }),
      record({ validFrom: "2025-4-10" }),
      record({ bankAccountId: "acct-card" }),
      record({ reason: "  " }),
      record({ extra: 1 }),
      { ...record(), validTo: undefined },
    ])
      expect(validPayload("card-debit-account.record", bad)).toBe(false);
    const settingId = `cdas_${"a".repeat(64)}`;
    expect(
      validPayload("card-debit-account.end", { settingId, validTo: "2026-01-10", reason: "x" }),
    ).toBe(true);
    expect(validPayload("card-debit-account.end", { settingId, validTo: null, reason: "x" })).toBe(
      false,
    );
    expect(validPayload("card-debit-account.withdraw", { settingId, reason: "x" })).toBe(true);
    expect(validPayload("card-debit-account.withdraw", { settingId: "cdas_1", reason: "x" })).toBe(
      false,
    );
  });

  test("the processor route registers the writer for every setting kind", () => {
    const registered = changeMutationPlanners({} as D1Database);
    for (const kind of Object.keys(planners) as (keyof typeof planners)[])
      expect(registered[kind]).toBe(cardDebitAccountSettingMutation);
  });
});

describe("record, end and withdraw through the lifecycle", () => {
  test("a record stores revision 1 with its decision, receipt and plan pin", async () => {
    const { db, store } = seeded();
    const result = await run(store, "card-debit-account.record", record());
    if (!("receipt" in result)) throw new Error(JSON.stringify(result));
    expect(result.plan.expectedRevisions).toEqual({
      "card-debit-account:acct-card": 0,
      "ownership:liable_party|acct-card": 0,
      "ownership:beneficial_owner|acct-yen": 0,
    });
    expect(result.plan.simulation).toMatchObject({
      before: { relations: 0 },
      after: { relations: 1 },
      affectedScopes: ["smbc-bank", "vpass"],
      outboxTargets: ["identity-projection"],
      invalidations: [
        "read-model:card-debit-accounts",
        "read-model:relations",
        "read-model:card-settlements",
        "review:card-ownership",
      ],
    });
    const [row] = settings(db);
    expect(row).toMatchObject({
      revision: 1,
      action: "record",
      card_account_id: "acct-card",
      bank_account_id: "acct-yen",
      valid_from: "2025-04-10",
      valid_to: null,
    });
    expect(row!.setting_id).toMatch(/^cdas_[0-9a-f]{64}$/u);
    expect(result.receipt.result).toMatchObject({ settingId: row!.setting_id, revision: 1 });
    expect(
      db
        .query(
          "SELECT subject_kind,subject_ref,revision,decision_kind,method FROM decision_revisions WHERE id=?",
        )
        .get(result.receipt.decisionRevisionId),
    ).toEqual({
      subject_kind: "relation",
      subject_ref: `card-debit-account-setting:${row!.setting_id}`,
      revision: 1,
      decision_kind: "accept",
      method: "manual",
    });
    expect(live(db)).toHaveLength(1);
    expect(db.query("SELECT target FROM decision_outbox").all()).toEqual([
      { target: "identity-projection" },
    ]);
  });

  test("end moves the last due date, withdraw takes the setting back, and nothing follows a withdrawal", async () => {
    const { db, store } = seeded();
    const first = await run(store, "card-debit-account.record", record());
    if (!("receipt" in first)) throw new Error(JSON.stringify(first));
    const settingId = first.receipt.result.settingId as string;
    const ended = await run(store, "card-debit-account.end", {
      settingId,
      validTo: "2026-03-10",
      reason: "Changed bank in April",
    });
    if (!("receipt" in ended)) throw new Error(JSON.stringify(ended));
    expect(ended.plan.expectedRevisions).toEqual({ "card-debit-account:acct-card": 1 });
    expect(live(db)).toEqual([
      {
        setting_id: settingId,
        revision: 2,
        bank_account_id: "acct-yen",
        valid_from: "2025-04-10",
        valid_to: "2026-03-10",
      },
    ]);
    // The next bank account from the next due date: no overlap.
    const next = await run(
      store,
      "card-debit-account.record",
      record({ bankAccountId: "acct-shinsei", validFrom: "2026-04-10" }),
    );
    expect("receipt" in next).toBe(true);
    // The same end date again changes nothing, so it is not a plan.
    expect(
      await run(store, "card-debit-account.end", { settingId, validTo: "2026-03-10", reason: "x" }),
    ).toMatchObject({ ok: false, error: "invalid_command" });
    // An end that would reach into the next setting's period is an overlap.
    expect(
      await run(store, "card-debit-account.end", { settingId, validTo: "2026-04-10", reason: "x" }),
    ).toMatchObject({
      ok: false,
      error: "needs_scope_resolution",
      refs: expect.arrayContaining(["setting_overlaps"]),
    });
    const withdrawn = await run(store, "card-debit-account.withdraw", {
      settingId,
      reason: "Recorded on the wrong card",
    });
    if (!("receipt" in withdrawn)) throw new Error(JSON.stringify(withdrawn));
    expect(
      settings(db)
        .filter((row) => row.setting_id === settingId)
        .map((row) => row.action),
    ).toEqual(["record", "end", "withdraw"]);
    expect(live(db)).toEqual([expect.objectContaining({ bank_account_id: "acct-shinsei" })]);
    for (const [kind, payload] of [
      ["card-debit-account.withdraw", { settingId, reason: "again" }],
      ["card-debit-account.end", { settingId, validTo: "2026-02-10", reason: "again" }],
    ] as const)
      expect(await run(store, kind, payload)).toMatchObject({ ok: false, error: "stale_context" });
    expect(
      await run(store, "card-debit-account.withdraw", {
        settingId: `cdas_${"0".repeat(64)}`,
        reason: "unknown",
      }),
    ).toMatchObject({ ok: false, error: "target_missing" });
    // A withdrawn period is free again.
    expect(
      "receipt" in
        (await run(store, "card-debit-account.record", record({ validTo: "2026-03-10" }))),
    ).toBe(true);
  });

  test("the planner refuses an overlap, a non-card, a non-deposit and a foreign-currency account", async () => {
    const { db, store } = seeded();
    expect("receipt" in (await run(store, "card-debit-account.record", record()))).toBe(true);
    const refused = async (payload: Record<string, unknown>, reason: string) =>
      expect(await run(store, "card-debit-account.record", payload)).toMatchObject({
        ok: false,
        error: "needs_scope_resolution",
        refs: expect.arrayContaining([reason]),
      });
    await refused(
      record({ validFrom: "2030-01-10", bankAccountId: "acct-shinsei" }),
      "setting_overlaps",
    );
    await refused(record({ validFrom: "2020-01-10", validTo: "2025-04-10" }), "setting_overlaps");
    await refused(
      record({ cardAccountId: "acct-yen", bankAccountId: "acct-shinsei" }),
      "card_account_not_card",
    );
    await refused(
      record({ cardAccountId: "acct-card-2", bankAccountId: "acct-card" }),
      "bank_account_not_deposit",
    );
    await refused(
      record({ cardAccountId: "acct-card-2", bankAccountId: "acct-aud" }),
      "bank_account_currency_differs",
    );
    await refused(
      record({ cardAccountId: "acct-card-2", bankAccountId: "acct-unresolved" }),
      "bank_account_not_deposit",
    );
    await refused(
      record({ cardAccountId: "acct-card-2", bankAccountId: "acct-missing" }),
      "bank_account_not_deposit",
    );
    // A period before the first one, and another card's, are fine; so is a
    // MyJCB root (a card-statement-aggregate) and a reference with no currency.
    expect(
      "receipt" in
        (await run(
          store,
          "card-debit-account.record",
          record({ validFrom: "2020-01-10", validTo: "2025-04-09" }),
        )),
    ).toBe(true);
    expect(
      "receipt" in
        (await run(
          store,
          "card-debit-account.record",
          record({ cardAccountId: "acct-card-2", bankAccountId: "acct-shinsei" }),
        )),
    ).toBe(true);
    expect(
      "receipt" in
        (await run(store, "card-debit-account.record", record({ cardAccountId: "acct-jcb-root" }))),
    ).toBe(true);
    expect(live(db)).toHaveLength(4);
  });

  test("two plans read at one card revision: the second commit writes nothing", async () => {
    const { db, store } = seeded();
    const plan = async (payload: unknown) => {
      const planned = await createPlan(
        "card-debit-account.record",
        payload,
        { actor: operator, baseContextId: "identity-current-v1", now: NOW, ttlSeconds: 900 },
        store,
      );
      if (!planned.ok) throw new Error(planned.error);
      const approved = await approve(store, {
        planId: planned.plan.planId,
        planDigest: planned.plan.planDigest,
        actor: operator,
        scope: [],
        ttlSeconds: 900,
        now: NOW,
      });
      if (!approved.ok) throw new Error(approved.error);
      return { planId: planned.plan.planId, approvalId: approved.approval.approvalId };
    };
    // Both read revision 0. They do not overlap, so only the card's
    // expected revision stops the second: it must judge what the first wrote.
    const a = await plan(record());
    const b = await plan(record({ validFrom: "2020-01-10", validTo: "2020-12-10" }));
    const commitOne = (p: { planId: string; approvalId: string }, id: string) =>
      commit(store, { operationId: id, principal: operator, ...p, planners, now: NOW });
    expect((await commitOne(a, "race-a")).ok).toBe(true);
    const second = await commitOne(b, "race-b");
    expect(second).toMatchObject({ ok: false, error: "stale_context" });
    expect(live(db)).toHaveLength(1);
    // Planned again over what the first wrote, it goes through.
    expect(
      "receipt" in
        (await run(
          store,
          "card-debit-account.record",
          record({ validFrom: "2020-01-10", validTo: "2020-12-10" }),
        )),
    ).toBe(true);
    expect(
      db.query("SELECT count(*) AS n FROM operation_receipts WHERE operation_id='race-b'").get(),
    ).toEqual({ n: 0 });
  });

  test("a bank account remapped between plan and commit is judged again and nothing is written", async () => {
    const { db, store } = seeded();
    const planned = await createPlan(
      "card-debit-account.record",
      record(),
      { actor: operator, baseContextId: "identity-current-v1", now: NOW, ttlSeconds: 900 },
      store,
    );
    if (!planned.ok) throw new Error(planned.error);
    const approved = await approve(store, {
      planId: planned.plan.planId,
      planDigest: planned.plan.planDigest,
      actor: operator,
      scope: [],
      ttlSeconds: 900,
      now: NOW,
    });
    if (!approved.ok) throw new Error(approved.error);
    // The card's expected revision does not move; only the bank account's
    // mapping does: its reference now maps onto another entity.
    db.run(
      "INSERT INTO account_mappings VALUES('m-acct-yen-2','sa-acct-yen',2,'acct-aud','rule','synthetic',1,'2026-01-02','Synthetic','identified')",
    );
    expect(
      await commit(store, {
        operationId: "remapped",
        principal: operator,
        planId: planned.plan.planId,
        approvalId: approved.approval.approvalId,
        planners,
        now: NOW,
      }),
    ).toMatchObject({
      ok: false,
      error: "needs_scope_resolution",
      refs: expect.arrayContaining(["bank_account_not_deposit"]),
    });
    expect(settings(db)).toEqual([]);
    expect(
      db.query("SELECT count(*) AS n FROM operation_receipts WHERE operation_id='remapped'").get(),
    ).toEqual({ n: 0 });
  });

  test("the production route's planners commit a setting", async () => {
    const { db, store } = seeded();
    const planned = await createPlan(
      "card-debit-account.record",
      record(),
      { actor: operator, baseContextId: "identity-current-v1", now: NOW, ttlSeconds: 900 },
      store,
    );
    if (!planned.ok) throw new Error(planned.error);
    const approved = await approve(store, {
      planId: planned.plan.planId,
      planDigest: planned.plan.planDigest,
      actor: operator,
      scope: [],
      ttlSeconds: 900,
      now: NOW,
    });
    if (!approved.ok) throw new Error(approved.error);
    const result = await commit(store, {
      operationId: "route-planners",
      principal: operator,
      planId: planned.plan.planId,
      approvalId: approved.approval.approvalId,
      planners: changeMutationPlanners({} as D1Database),
      now: NOW,
    });
    expect(result.ok).toBe(true);
    expect(live(db)).toHaveLength(1);
  });
});

/** A recorded relation and its decision, written as an earlier build would. */
function relation(db: Database, id: string, kind: string, from: string, to: string) {
  db.run(
    "INSERT INTO decision_revisions(id,subject_kind,subject_ref,revision,decision_kind,method,actor_id,operation_id,reason,evidence_refs_json,previous_revision,superseded_by,created_at) VALUES(?,'relation',?,1,'accept','manual','operator@synthetic.test',NULL,'synthetic','[]',NULL,NULL,?)",
    [`dr-${id}`, id, NOW],
  );
  db.run(
    "INSERT INTO entity_relations(id,kind,from_ref,to_ref,valid_from,valid_to,status,decision_revision_id,evidence_refs_json,created_at) VALUES(?,?,?,?,NULL,NULL,'accepted',?,'[]',?)",
    [id, kind, from, to, `dr-${id}`, NOW],
  );
}
function owners(db: Database) {
  return db
    .query(
      "SELECT r.kind,r.from_ref,r.to_ref,r.status,r.evidence_refs_json,d.decision_kind,d.method,d.operation_id FROM entity_relations r JOIN decision_revisions d ON d.id=r.decision_revision_id WHERE r.kind IN ('liable_party','beneficial_owner') AND r.to_ref='party:owner' ORDER BY r.kind,r.from_ref",
    )
    .all() as {
    kind: string;
    from_ref: string;
    to_ref: string;
    status: string;
    evidence_refs_json: string;
    decision_kind: string;
    method: string;
    operation_id: string | null;
  }[];
}
async function plannedAndApproved(store: CommandStore) {
  const planned = await createPlan(
    "card-debit-account.record",
    record(),
    { actor: operator, baseContextId: "identity-current-v1", now: NOW, ttlSeconds: 900 },
    store,
  );
  if (!planned.ok) throw new Error(planned.error);
  const approved = await approve(store, {
    planId: planned.plan.planId,
    planDigest: planned.plan.planDigest,
    actor: operator,
    scope: [],
    ttlSeconds: 900,
    now: NOW,
  });
  if (!approved.ok) throw new Error(approved.error);
  return { plan: planned.plan, approvalId: approved.approval.approvalId };
}

describe("the owner default a record applies (ADR 0082)", () => {
  test("a record applies it to the card and the bank account, and the next record only to what has none", async () => {
    const { db, store } = seeded();
    const first = await run(store, "card-debit-account.record", record());
    if (!("receipt" in first)) throw new Error(JSON.stringify(first));
    const settingId = first.receipt.result.settingId as string;
    const side = (kind: string, account: string) => ({
      kind,
      from_ref: `account:${account}`,
      to_ref: "party:owner",
      status: "accepted",
      evidence_refs_json: JSON.stringify([
        `card-debit-account-setting:${settingId}`,
        `ownership-declaration:owner-default-v1:${kind}:2098-01-01`,
      ]),
      decision_kind: "accept",
      method: "manual",
      operation_id: first.receipt.operationId,
    });
    expect(owners(db)).toEqual([
      side("beneficial_owner", "acct-yen"),
      side("liable_party", "acct-card"),
    ]);
    expect(first.receipt.result.ownerDefaults).toEqual([
      expect.objectContaining({ role: "liable_party", accountId: "acct-card" }),
      expect.objectContaining({ role: "beneficial_owner", accountId: "acct-yen" }),
    ]);
    // Another card on the same bank account: the bank account has its owner.
    const second = await run(
      store,
      "card-debit-account.record",
      record({ cardAccountId: "acct-card-2" }),
    );
    if (!("receipt" in second)) throw new Error(JSON.stringify(second));
    expect(second.plan.expectedRevisions).toEqual({
      "card-debit-account:acct-card-2": 0,
      "ownership:liable_party|acct-card-2": 0,
    });
    expect(owners(db).map((row) => row.from_ref)).toEqual([
      "account:acct-yen",
      "account:acct-card",
      "account:acct-card-2",
    ]);
    // A withdrawal takes no owner back (relation.reject does).
    const withdrawn = await run(store, "card-debit-account.withdraw", {
      settingId,
      reason: "Recorded on the wrong card",
    });
    if (!("receipt" in withdrawn)) throw new Error(JSON.stringify(withdrawn));
    expect(withdrawn.plan.expectedRevisions).toEqual({ "card-debit-account:acct-card": 1 });
    expect(owners(db)).toHaveLength(3);
  });

  test("a recorded claim of either role or a contradiction wins; a card root and a provider-local deposit are admitted", async () => {
    const { db, store } = seeded();
    relation(db, "rel-claim", "beneficial_owner", "account:acct-card", "party:someone");
    relation(db, "rel-contrary", "contradicts", "account:acct-yen", "synthetic-proof");
    const blocked = await run(store, "card-debit-account.record", record());
    if (!("receipt" in blocked)) throw new Error(JSON.stringify(blocked));
    expect(blocked.plan.expectedRevisions).toEqual({ "card-debit-account:acct-card": 0 });
    expect(blocked.plan.simulation.outboxTargets).toEqual(["agent-notify"]);
    expect(blocked.receipt.result.ownerDefaults).toEqual([]);
    expect(owners(db)).toEqual([]);
    const root = await run(
      store,
      "card-debit-account.record",
      record({ cardAccountId: "acct-jcb-root", bankAccountId: "acct-shinsei" }),
    );
    if (!("receipt" in root)) throw new Error(JSON.stringify(root));
    expect(owners(db).map((row) => [row.kind, row.from_ref])).toEqual([
      ["beneficial_owner", "account:acct-shinsei"],
      ["liable_party", "account:acct-jcb-root"],
    ]);
  });

  test("a contradiction recorded between plan and commit writes nothing", async () => {
    const { db, store } = seeded();
    const { plan, approvalId } = await plannedAndApproved(store);
    // Neither pinned revision moves: only the commit's own judgement sees it.
    relation(db, "rel-late", "contradicts", "synthetic-proof", "account:acct-yen");
    const committed = await commit(store, {
      operationId: "late-contradiction",
      principal: operator,
      planId: plan.planId,
      approvalId,
      planners,
      now: NOW,
    });
    // A fresh plan no longer pins the bank account's side: the plan is stale.
    expect(committed).toEqual({
      ok: false,
      error: "stale_context",
      refs: [plan.planId, "ownership:beneficial_owner|acct-yen"],
    });
    expect(db.query("SELECT status FROM change_plans WHERE plan_id=?").get(plan.planId)).toEqual({
      status: "stale",
    });
    expect(settings(db)).toEqual([]);
    expect(owners(db)).toEqual([]);
    expect(
      db
        .query(
          "SELECT count(*) AS n FROM operation_receipts WHERE operation_id='late-contradiction'",
        )
        .get(),
    ).toEqual({ n: 0 });
  });

  test("a claim recorded after the writer judged and before its batch is refused by the reservation", async () => {
    const { db, store } = seeded();
    const { plan, approvalId } = await plannedAndApproved(store);
    // The claim lands between the writer's own judgement and the batch, so
    // only the reservation's term can see it.
    let raced = false;
    let racedWrites = 0;
    const racing: CommandStore = {
      ...store,
      batch: async (writes) => {
        if (!raced) {
          raced = true;
          racedWrites = writes.length;
          relation(db, "rel-race", "liable_party", "account:acct-yen", "party:someone");
        }
        return store.batch(writes);
      },
    };
    const committed = await commit(racing, {
      operationId: "raced-claim",
      principal: operator,
      planId: plan.planId,
      approvalId,
      planners,
      now: NOW,
    });
    // The first batch is the commit's own (reservation, setting, sides), not
    // a stale mark written before the writer ran.
    expect(raced).toBe(true);
    expect(racedWrites).toBeGreaterThan(1);
    expect(committed).toEqual({
      ok: false,
      error: "stale_context",
      refs: [plan.planId, "ownership:beneficial_owner|acct-yen"],
    });
    expect(db.query("SELECT status FROM change_plans WHERE plan_id=?").get(plan.planId)).toEqual({
      status: "stale",
    });
    expect(settings(db)).toEqual([]);
    expect(owners(db)).toEqual([]);
    expect(
      db
        .query("SELECT count(*) AS n FROM operation_receipts WHERE operation_id='raced-claim'")
        .get(),
    ).toEqual({ n: 0 });
  });

  test("the writer's reservation term turns false when a side stops passing", async () => {
    const { db, store } = seeded();
    const { plan } = await plannedAndApproved(store);
    const writes = await cardDebitAccountSettingMutation({
      store,
      plan,
      principal: operator,
      operationId: "direct",
      payloadDigest: "0".repeat(64),
      now: NOW,
      guard: { sql: "1", binds: [] },
    } as unknown as Parameters<typeof cardDebitAccountSettingMutation>[0]);
    if (!writes?.precondition) throw new Error("no precondition");
    const { sql, binds } = writes.precondition;
    const holds = () =>
      (db.query(`SELECT (${sql}) AS ok`).get(...(binds as never[])) as { ok: number }).ok;
    expect(holds()).toBe(1);
    // A claim of the other role on the bank account: no pinned revision moves.
    relation(db, "rel-other-role", "liable_party", "account:acct-yen", "party:someone");
    expect(holds()).toBe(0);
  });
});

describe("the table's own guards", () => {
  const id = (n: number) => `cdas_${n.toString(16).padStart(64, "0")}`;
  let decisions = 0;
  function decision(db: Database, decisionId: string, settingId: string, revision: number) {
    db.run(
      `INSERT INTO decision_revisions(id,subject_kind,subject_ref,revision,decision_kind,method,actor_id,reason,evidence_refs_json,created_at)
       VALUES(?,'relation',?,?,'accept','manual','operator','synthetic','[]',?)`,
      [decisionId, `card-debit-account-setting:${settingId}`, revision, NOW],
    );
  }
  function insert(
    db: Database,
    values: {
      setting: string;
      revision: number;
      action: string;
      card?: string;
      bank?: string;
      from?: string;
      to?: string | null;
      decision?: string;
    },
  ) {
    const decisionId = values.decision ?? `dr-${++decisions}`;
    if (values.decision === undefined) decision(db, decisionId, values.setting, values.revision);
    db.run("INSERT INTO card_debit_account_settings VALUES(?,?,?,?,?,?,?,?,?)", [
      values.setting,
      values.revision,
      values.action,
      values.card ?? "acct-card",
      values.bank ?? "acct-yen",
      values.from ?? "2025-04-10",
      values.to ?? null,
      decisionId,
      NOW,
    ]);
  }

  test("refuses updates, deletes, replacement, broken chains, foreign decisions and overlaps", () => {
    const { db } = seeded();
    insert(db, { setting: id(1), revision: 1, action: "record", to: "2025-12-10" });
    expect(() => db.run("UPDATE card_debit_account_settings SET valid_to=NULL")).toThrow(
      "append-only",
    );
    expect(() => db.run("DELETE FROM card_debit_account_settings")).toThrow("append-only");
    expect(() =>
      db.run(
        "INSERT OR REPLACE INTO card_debit_account_settings SELECT * FROM card_debit_account_settings",
      ),
    ).toThrow("replacement is forbidden");
    // Revision 2 must follow revision 1 about the same card, bank and start.
    expect(() =>
      insert(db, { setting: id(1), revision: 3, action: "end", to: "2026-01-10" }),
    ).toThrow("card_debit_account_setting_revision_invalid");
    expect(() =>
      insert(db, {
        setting: id(1),
        revision: 2,
        action: "end",
        bank: "acct-shinsei",
        to: "2026-01-10",
      }),
    ).toThrow("card_debit_account_setting_revision_invalid");
    expect(() =>
      insert(db, { setting: id(1), revision: 2, action: "withdraw", to: "2026-01-10" }),
    ).toThrow("card_debit_account_setting_revision_invalid");
    // An end needs an end date; revision 1 is always a record.
    expect(() => insert(db, { setting: id(1), revision: 2, action: "end" })).toThrow("CHECK");
    expect(() =>
      insert(db, {
        setting: id(2),
        revision: 1,
        action: "end",
        from: "2040-01-10",
        to: "2040-02-10",
      }),
    ).toThrow("CHECK");
    // Another setting's decision, or this setting's at another revision.
    decision(db, "dr-foreign", id(9), 1);
    expect(() =>
      insert(db, {
        setting: id(3),
        revision: 1,
        action: "record",
        from: "2030-01-10",
        decision: "dr-foreign",
      }),
    ).toThrow("card_debit_account_setting_decision_invalid");
    // An overlap with the live setting, from either side.
    expect(() =>
      insert(db, { setting: id(4), revision: 1, action: "record", from: "2025-12-10" }),
    ).toThrow("card_debit_account_setting_overlap");
    insert(db, { setting: id(5), revision: 1, action: "record", from: "2025-12-11" });
    expect(() =>
      insert(db, { setting: id(1), revision: 2, action: "end", to: "2026-01-10" }),
    ).toThrow("card_debit_account_setting_overlap");
    // Withdrawing the later one frees its days; the end then goes through.
    insert(db, { setting: id(5), revision: 2, action: "withdraw", from: "2025-12-11" });
    // Nothing follows a withdrawal.
    expect(() =>
      insert(db, {
        setting: id(5),
        revision: 3,
        action: "end",
        from: "2025-12-11",
        to: "2025-12-31",
      }),
    ).toThrow("card_debit_account_setting_revision_invalid");
    insert(db, { setting: id(1), revision: 2, action: "end", to: "2026-01-10" });
    // Dates are calendar days; a period is ordered; card and bank differ.
    for (const bad of [
      { setting: id(6), revision: 1, action: "record", from: "2031-02-30" },
      { setting: id(7), revision: 1, action: "record", from: "2031-01-10", to: "2031-01-09" },
      { setting: id(8), revision: 1, action: "record", from: "2032-01-10", bank: "acct-card" },
    ])
      expect(() => insert(db, bad)).toThrow("CHECK");
    expect(live(db)).toEqual([
      expect.objectContaining({ setting_id: id(1), revision: 2, valid_to: "2026-01-10" }),
    ]);
  });
});
