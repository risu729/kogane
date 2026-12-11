import { afterAll, expect } from "bun:test";
import { type Miniflare } from "miniflare";
import { startPipeline, seedArtifact, publishParse, racedBeforeBatch } from "./harness.ts";
import { smbcDirectTransactions } from "../../../packages/parsers/src/parsers/smbc-direct.ts";
import { cardSettlementSweep } from "../src/card-settlement-job.ts";
import { identifyParse, type IdentityResolver } from "../src/identity-store.ts";
import {
  createPlan,
  approve,
  commit,
  d1CommandStore,
  type ChangeKind,
  type Principal,
} from "../../../packages/application/src/index.ts";
import { PENDING_CARD_SETTLEMENTS_SQL } from "../../../packages/application/src/query/pending-decisions.ts";
import { cardSettlementReadinessCtes } from "../../../packages/read-model/src/card-settlement-readiness.ts";
import { UNMATCHED_STATEMENTS_SQL } from "../../../packages/application/src/query/card-statements-unmatched.ts";
import { changeMutationPlanners } from "../src/change-commands.ts";
import { settledTest } from "./support/settle.ts";

let mf: Miniflare, env: Env, db: D1Database;
const actor: Principal = {
  id: "synthetic-human",
  kind: "human",
  verification: "server",
  capabilities: ["interpretation.propose", "interpretation.accept"],
};
const now = "2098-01-01T00:00:00.000Z";
let sequence = 0;
// Started while the module loads, never in a hook (test/support/settle.ts).
({ mf, env } = await startPipeline());
db = env.DB;
const test = settledTest();
afterAll(async () => {
  await mf?.dispose();
});
const resolver: IdentityResolver = (input) => ({
  account: {
    key: [input.sourceAccount],
    label: "synthetic",
    role: "deposit",
    status: "provider-local",
    reason: "test",
  },
  instruments: [],
  issues: [],
});
async function preparedCommand(kind: ChangeKind, payload: unknown) {
  const store = d1CommandStore(db);
  const planned = await createPlan(
    kind,
    payload,
    { actor, baseContextId: "identity-current-v1", now, ttlSeconds: 600 },
    store,
  );
  if (!planned.ok) throw new Error("plan " + JSON.stringify(planned));
  const approval = await approve(store, {
    planId: planned.plan.planId,
    planDigest: planned.plan.planDigest,
    actor,
    scope: [],
    ttlSeconds: 600,
    now,
  });
  if (!approval.ok) throw new Error("approval " + JSON.stringify(approval));
  const planId = planned.plan.planId;
  const approvalId = approval.approval.approvalId;
  // By default a fresh key over this file's database; a race passes its own.
  const run = (operationId = "test-op-" + ++sequence, via: D1Database = db) =>
    commit(d1CommandStore(via), {
      operationId,
      principal: actor,
      planId,
      approvalId,
      planners: changeMutationPlanners(via),
      now,
    });
  return Object.assign(run, { planId, approvalId });
}
/**
 * An SMBC debit's `extra` as the SMBC parser stores it: the provider id beside
 * the external id, and the origin the parser records, which the settlement
 * writer's identity admission reads (ADR 0054).
 */
function smbcExtra(providerId: string): string {
  return JSON.stringify({
    id: providerId,
    _kogane: { direction: "outflow", amountSignSource: "direction", identityOrigin: "provider-id" },
  });
}
async function command(kind: ChangeKind, payload: unknown) {
  return (await preparedCommand(kind, payload))();
}
async function ownership(parse: number, kind: "liable_party" | "beneficial_owner") {
  const mapping = await db
    .prepare(
      "SELECT m.account_id FROM current_account_mappings m JOIN current_identity_observations o ON o.source_account_id=m.source_account_id WHERE o.parse_run_id=? LIMIT 1",
    )
    .bind(parse)
    .first<{ account_id: string }>();
  if (!mapping) throw new Error("no mapping");
  const result = await command("relation.accept", {
    relationKind: kind,
    fromRef: "account:" + mapping.account_id,
    toRef: "party:synthetic-owner",
    validFrom: null,
    validTo: null,
    evidenceRefs: ["synthetic-proof"],
    reason: "Synthetic explicit ownership evidence",
  });
  if (!result.ok) throw new Error(JSON.stringify(result));
  expect(result.ok).toBe(true);
}
async function seed() {
  for (const [id, source] of [
    [701, "myjcb"],
    [702, "smbc-bank"],
  ] as const) {
    await seedArtifact(env, id, source, "synthetic", "synthetic-" + id, {});
    await db
      .prepare(
        "INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json) VALUES(?,?,?,'1','2026-09-12','ok','[]')",
      )
      .bind(
        id,
        id,
        source === "myjcb" ? "myjcb-credit-statement-total" : "smbc-direct-transactions",
      )
      .run();
  }
  await db
    .prepare(`INSERT INTO balance_observations(parse_run_id,source_account,metric,amount_minor,amount_text,amount_scale,instrument,as_of,raw_locator,extra_json)
 VALUES(701,'myjcb:synthetic:root','credit_statement_payment_amount',3000,'3000',0,'JPY','2026-09-01','synthetic-total',?)`)
    .bind(
      JSON.stringify({
        _kogane: {
          period: "2026-09",
          paymentDate: "2026-09-10",
          snapshotSemantics: "provider-reported-monthly-payment-amount",
        },
      }),
    )
    .run();
  const parsed = await smbcDirectTransactions.parse(
    new TextEncoder().encode(
      JSON.stringify({
        range: { start: "2026-09-01", end: "2026-09-30" },
        depositsTotal: 0,
        withdrawalsTotal: 3000,
        transactions: [
          {
            id: "synthetic-provider-debit",
            date: "2026-09-10T00:00:00+09:00",
            amount: 3000,
            balanceAfter: 7000,
            description: "synthetic",
            direction: "debit",
          },
        ],
      }),
    ),
    {
      id: 702,
      sourceId: "smbc-bank",
      runStatus: "success",
      runFailureCount: 0,
      dataset: "transactions-normalized",
      artifactKey: "transactions/20260901-20260930.normalized.json",
      url: null,
      mime: "application/json",
      fetchedAt: "2026-09-12T00:00:00.000Z",
      sha256: "0".repeat(64),
    },
  );
  for (const row of parsed.observations) {
    if (row.kind !== "transaction") continue;
    await db
      .prepare(`INSERT INTO transaction_observations(parse_run_id,source_account,external_id,status,amount_minor,amount_text,amount_scale,currency,counterparty,as_of,raw_locator,extra_json)
  VALUES(702,?,?,?,?,?,?,?,?,?,?,?)`)
      .bind(
        row.sourceAccount,
        row.externalId ?? null,
        row.status ?? null,
        row.amountMinor ?? null,
        row.amountText ?? null,
        row.amountScale ?? null,
        row.currency ?? null,
        row.counterparty ?? null,
        row.asOf ?? null,
        row.rawLocator,
        JSON.stringify(row.extra),
      )
      .run();
  }
  for (const [id, source] of [
    [701, "myjcb"],
    [702, "smbc-bank"],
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
      resolver,
    );
  }
}
test("real SMBC parser shape yields a review but unknown ownership cannot be accepted", async () => {
  await seed();
  expect(await cardSettlementSweep(db)).toMatchObject({
    proposed: 1,
    written: 1,
    unmatched: {
      statement_total_refund_or_zero: 0,
      statement_not_comparable: 0,
      no_debit_in_window: 0,
      no_equal_amount_debit: 0,
    },
  });
  const row = await db
    .prepare("SELECT id,facts_json FROM card_settlement_reviews")
    .first<{ id: string; facts_json: string }>();
  expect(JSON.parse(row!.facts_json).bankDebit.occurred.value).toBe("2026-09-10");
  await expect(
    command("card-settlement.accept", { proposalId: row!.id, reason: "test" }),
  ).rejects.toThrow();
  expect(
    (await db.prepare("SELECT count(*) AS n FROM economic_event_revisions").first<{ n: number }>())!
      .n,
  ).toBe(0);
}, 60000);
test("explicit approval allocates existing cash once; withdrawal preserves facts and historical decisions", async () => {
  await ownership(701, "liable_party");
  await ownership(702, "beneficial_owner");
  expect(await cardSettlementSweep(db)).toMatchObject({ written: 1 });
  const row = await db
    .prepare(
      "SELECT id FROM card_settlement_candidates WHERE json_extract(facts_json,'$.ownership')='established-same'",
    )
    .first<{ id: string }>();
  const accepted = await command("card-settlement.accept", {
    proposalId: row!.id,
    reason: "verified total and bank debit",
  });
  if (!accepted.ok) throw new Error(JSON.stringify(accepted));
  expect(accepted.ok).toBe(true);
  expect(
    (await db.prepare("SELECT count(*) AS n FROM current_allocations").first<{ n: number }>())!.n,
  ).toBe(1);
  expect(
    (await db.prepare("SELECT count(*) AS n FROM obligation_revisions").first<{ n: number }>())!.n,
  ).toBe(0);
  expect(
    (await db
      .prepare("SELECT count(*) AS n FROM economic_legs WHERE basis='purchase-recognition'")
      .first<{ n: number }>())!.n,
  ).toBe(0);
  const withdrawn = await command("card-settlement.withdraw", {
    proposalId: row!.id,
    reason: "correspondence judgement corrected",
  });
  if (!withdrawn.ok) throw new Error(JSON.stringify(withdrawn));
  expect(withdrawn.ok).toBe(true);
  expect(
    (await db.prepare("SELECT count(*) AS n FROM current_allocations").first<{ n: number }>())!.n,
  ).toBe(0);
  expect(
    (await db.prepare("SELECT count(*) AS n FROM allocations").first<{ n: number }>())!.n,
  ).toBe(1);
  expect(
    (await db.prepare("SELECT count(*) AS n FROM economic_event_revisions").first<{ n: number }>())!
      .n,
  ).toBe(2);
  expect(
    (await db.prepare("SELECT count(*) AS n FROM transaction_observations").first<{ n: number }>())!
      .n,
  ).toBe(1);
}, 60000);

async function cloneCandidate(label: string): Promise<string> {
  const id = "synthetic-candidate-" + label;
  const digest = Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(id))),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
  await db
    .prepare(`INSERT INTO card_settlement_candidates
 (id,statement_key,bank_key,statement_observation_id,statement_parse_run_id,bank_observation_id,bank_parse_run_id,policy_release,facts_json,proposal_digest,created_at)
 SELECT ?,statement_key,bank_key,statement_observation_id,statement_parse_run_id,bank_observation_id,bank_parse_run_id,policy_release,facts_json,?,created_at
 FROM card_settlement_candidates WHERE json_extract(facts_json,'$.ownership')='established-same' ORDER BY id LIMIT 1`)
    .bind(id, digest)
    .run();
  return id;
}
test("rejection appends a judgement without allocating or rewriting the immutable candidate", async () => {
  const proposalId = await cloneCandidate("rejected");
  expect(
    (await command("card-settlement.reject", { proposalId, reason: "not this payment" })).ok,
  ).toBe(true);
  expect(
    (await db
      .prepare("SELECT status FROM card_settlement_reviews WHERE id=?")
      .bind(proposalId)
      .first<{ status: string }>())!.status,
  ).toBe("rejected");
  expect(
    (await db.prepare("SELECT count(*) AS n FROM current_allocations").first<{ n: number }>())!.n,
  ).toBe(0);
  await expect(
    db
      .prepare("UPDATE card_settlement_candidates SET facts_json='{}' WHERE id=?")
      .bind(proposalId)
      .run(),
  ).rejects.toThrow();
});
test("two approved alternatives cannot consume the same provider debit twice; correction needs withdrawal", async () => {
  const a = await cloneCandidate("alternative-a"),
    b = await cloneCandidate("alternative-b");
  const first = await preparedCommand("card-settlement.accept", {
    proposalId: a,
    reason: "first reviewed alternative",
  });
  const competing = await preparedCommand("card-settlement.accept", {
    proposalId: b,
    reason: "competing alternative",
  });
  expect((await first()).ok).toBe(true);
  const receiptCount = (await db
    .prepare("SELECT count(*) AS n FROM operation_receipts")
    .first<{ n: number }>())!.n;
  expect((await competing()).ok).toBe(false);
  expect(
    (await db.prepare("SELECT count(*) AS n FROM operation_receipts").first<{ n: number }>())!.n,
  ).toBe(receiptCount);
  expect(
    (await db
      .prepare("SELECT allocation_available FROM card_settlement_readiness WHERE id=?")
      .bind(b)
      .first<{ allocation_available: number }>())!.allocation_available,
  ).toBe(0);
  expect(
    (
      await command("card-settlement.withdraw", {
        proposalId: a,
        reason: "correct prior matching judgement",
      })
    ).ok,
  ).toBe(true);
  expect(
    (
      await command("card-settlement.accept", {
        proposalId: b,
        reason: "now approve corrected match",
      })
    ).ok,
  ).toBe(true);
  expect(
    (await db.prepare("SELECT count(*) AS n FROM current_allocations").first<{ n: number }>())!.n,
  ).toBe(1);
}, 60000);

test("a published debit revision with another date invalidates approval; a generic allocation against the old representation blocks reuse", async () => {
  expect(
    (
      await command("card-settlement.withdraw", {
        proposalId: "synthetic-candidate-alternative-b",
        reason: "prepare correction review",
      })
    ).ok,
  ).toBe(true);
  const staleId = await cloneCandidate("stale-source");
  const staleCommit = await preparedCommand("card-settlement.accept", {
    proposalId: staleId,
    reason: "review before changed source",
  });
  const receipts = (await db
    .prepare("SELECT count(*) AS n FROM operation_receipts")
    .first<{ n: number }>())!.n;
  await seedArtifact(
    env,
    703,
    "smbc-bank",
    "transactions-normalized",
    "refreshed-provider-debit",
    {},
  );
  await db
    .prepare(
      "INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json) VALUES(703,703,'smbc-direct-transactions','1','2026-09-13','ok','[]')",
    )
    .run();
  // The bank restates the row one day later: a changed fact (ADR 0138). A
  // capture that stated the same facts would keep the review current.
  await db
    .prepare(`INSERT INTO transaction_observations(parse_run_id,source_account,external_id,status,amount_minor,amount_text,amount_scale,currency,counterparty,as_of,raw_locator,extra_json)
 SELECT 703,source_account,external_id,status,amount_minor,amount_text,amount_scale,currency,counterparty,
  date(substr(as_of,1,10),'+1 day')||substr(as_of,11),raw_locator,extra_json FROM transaction_observations WHERE parse_run_id=702`)
    .run();
  await publishParse(db, 703);
  await identifyParse(
    db,
    {
      id: 703,
      artifact_id: 703,
      source_id: "smbc-bank",
      producer_id: "collector-r2-importer",
      fetch_run_id: 703,
    },
    resolver,
  );
  const staleResult = await staleCommit();
  expect(staleResult.ok).toBe(false);
  expect(
    (await db.prepare("SELECT count(*) AS n FROM operation_receipts").first<{ n: number }>())!.n,
  ).toBe(receipts);
  expect(
    (await db
      .prepare("SELECT bank_current FROM card_settlement_readiness WHERE id=?")
      .bind(staleId)
      .first<{ bank_current: number }>())!.bank_current,
  ).toBe(0);
  await db
    .prepare(`INSERT INTO decision_revisions(id,subject_kind,subject_ref,revision,decision_kind,method,actor_id,reason,evidence_refs_json,created_at)
 VALUES('generic-decision','relation','allocation:generic-allocation',1,'accept','manual','synthetic-human','Existing separate allocation','[]','2098')`)
    .run();
  await db
    .prepare(`INSERT INTO allocations(id,source_component_ref,target_effect_ref,role,unit_ref,coefficient,scale,decision_revision_id,created_at)
 SELECT 'generic-allocation','transaction:'||id,'event:other-effect','transfer','JPY','1',0,'generic-decision','2098'
 FROM transaction_observations WHERE parse_run_id=702`)
    .run();
  expect((await cardSettlementSweep(db)).written).toBe(1);
  const fresh = await db
    .prepare(
      `SELECT c.id,r.ownership_current,r.allocation_available FROM card_settlement_candidates c JOIN card_settlement_readiness r ON r.id=c.id WHERE c.bank_parse_run_id=703`,
    )
    .first<{ id: string; ownership_current: number; allocation_available: number }>();
  expect(fresh).toMatchObject({ ownership_current: 1, allocation_available: 0 });
  expect(
    (await db.prepare("SELECT count(*) AS n FROM transaction_observations").first<{ n: number }>())!
      .n,
  ).toBe(2);
}, 60000);

test("one resolved card month cannot be allocated twice after raw ordinal changes", async () => {
  const stableCard: IdentityResolver = (input) => ({
    ...resolver(input),
    account: {
      key: ["synthetic-stable-card-token"],
      label: "synthetic card",
      role: "credit",
      status: "provider-local",
      reason: "synthetic verified stable card identity",
    },
  });
  for (const [id, source, parser] of [
    [801, "vpass", "vpass-statement-page"],
    [802, "vpass", "vpass-statement-page"],
    [803, "smbc-bank", "smbc-direct-transactions"],
  ] as const) {
    await seedArtifact(env, id, source, "synthetic", "ordinal-refresh-" + id, {});
    await db
      .prepare(`INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json)
      VALUES(?,?,?,'1','2026-10-12','ok','[]')`)
      .bind(id, id, parser)
      .run();
  }
  for (const [id, ordinal] of [
    [801, "card-001"],
    [802, "card-002"],
  ] as const) {
    await db
      .prepare(`INSERT INTO balance_observations(parse_run_id,source_account,metric,amount_minor,amount_text,amount_scale,instrument,as_of,raw_locator,extra_json)
      VALUES(?,?,'credit_statement_payment_amount',5000,'5000',0,'JPY','2026-10-01','synthetic-ordinal-total',?)`)
      .bind(
        id,
        "vpass:" + ordinal,
        JSON.stringify({
          _kogane: {
            period: "2026-10",
            paymentDate: "2026-10-10",
            snapshotSemantics: "provider-reported-monthly-payment-amount",
          },
        }),
      )
      .run();
  }
  for (const externalId of ["ordinal-first-debit", "ordinal-second-debit"]) {
    await db
      .prepare(`INSERT INTO transaction_observations(parse_run_id,source_account,external_id,status,amount_minor,amount_text,amount_scale,currency,as_of,raw_locator,extra_json)
      VALUES(803,'smbc-bank:synthetic-ordinal-test',?,'posted',-5000,'-5000',0,'JPY','2026-10-10T00:00:00+09:00','synthetic-ordinal-debit',?)`)
      .bind(externalId, smbcExtra(externalId))
      .run();
  }
  for (const [id, source] of [
    [801, "vpass"],
    [803, "smbc-bank"],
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
      source === "vpass" ? stableCard : resolver,
    );
  }
  await ownership(801, "liable_party");
  await ownership(803, "beneficial_owner");
  await cardSettlementSweep(db);
  const candidate = async (parse: number, externalId: string) => {
    const row = await db
      .prepare(`SELECT c.id,c.statement_key,c.bank_key FROM card_settlement_candidates c
      JOIN transaction_observations t ON t.id=c.bank_observation_id
      WHERE c.statement_parse_run_id=? AND t.external_id=?
      AND json_extract(c.facts_json,'$.ownership')='established-same'`)
      .bind(parse, externalId)
      .first<{ id: string; statement_key: string; bank_key: string }>();
    if (!row) throw new Error("synthetic ordinal candidate missing");
    return row;
  };
  const first = await candidate(801, "ordinal-first-debit");
  const acceptFirst = await preparedCommand("card-settlement.accept", {
    proposalId: first.id,
    reason: "first ordinal reviewed",
  });
  expect((await acceptFirst()).ok).toBe(true);
  await publishParse(db, 802);
  await identifyParse(
    db,
    {
      id: 802,
      artifact_id: 802,
      source_id: "vpass",
      producer_id: "collector-r2-importer",
      fetch_run_id: 802,
    },
    stableCard,
  );
  const resolved = await db
    .prepare(`SELECT DISTINCT m.account_id FROM current_account_mappings m
    JOIN current_identity_observations o ON o.source_account_id=m.source_account_id
    WHERE o.parse_run_id IN(801,802)`)
    .all<{ account_id: string }>();
  expect(resolved.results).toHaveLength(1);
  await cardSettlementSweep(db);
  const refreshed = await candidate(802, "ordinal-second-debit");
  expect(first.statement_key).not.toBe(refreshed.statement_key);
  expect(first.bank_key).not.toBe(refreshed.bank_key);
  const receipts = (await db
    .prepare("SELECT count(*) AS n FROM operation_receipts")
    .first<{ n: number }>())!.n;
  expect(
    (await db
      .prepare("SELECT allocation_available FROM card_settlement_readiness WHERE id=?")
      .bind(refreshed.id)
      .first<{ allocation_available: number }>())!.allocation_available,
  ).toBe(0);
  await expect(
    command("card-settlement.accept", {
      proposalId: refreshed.id,
      reason: "refreshed ordinal reviewed",
    }),
  ).rejects.toThrow("stale_context");
  expect(
    (await db.prepare("SELECT count(*) AS n FROM operation_receipts").first<{ n: number }>())!.n,
  ).toBe(receipts);
  expect(
    (
      await command("card-settlement.withdraw", {
        proposalId: first.id,
        reason: "correct the same resolved card month",
      })
    ).ok,
  ).toBe(true);
  expect(
    (
      await command("card-settlement.accept", {
        proposalId: refreshed.id,
        reason: "corrected ordinal reviewed after withdrawal",
      })
    ).ok,
  ).toBe(true);
}, 60000);

test("a newer resolved card ordinal with another due date invalidates an earlier approval without consuming it", async () => {
  const stableCard: IdentityResolver = (input) => ({
    ...resolver(input),
    account: {
      key: ["synthetic-freshness-card"],
      label: "synthetic",
      role: "credit",
      status: "provider-local",
      reason: "verified synthetic identity",
    },
  });
  for (const [id, source, parser] of [
    [901, "vpass", "vpass-statement-page"],
    [902, "vpass", "vpass-statement-page"],
    [903, "smbc-bank", "smbc-direct-transactions"],
  ] as const) {
    await seedArtifact(env, id, source, "synthetic", "freshness-" + id, {});
    await db
      .prepare(`INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json)
      VALUES(?,?,?,'1','2026-11-12','ok','[]')`)
      .bind(id, id, parser)
      .run();
  }
  // The refreshed ordinal's capture moves the due date by a day: a changed
  // fact (ADR 0138); the same facts under it would keep the approval current.
  for (const [id, ordinal, due] of [
    [901, "card-003", "2026-11-10"],
    [902, "card-004", "2026-11-11"],
  ] as const) {
    await db
      .prepare(`INSERT INTO balance_observations(parse_run_id,source_account,metric,amount_minor,amount_text,amount_scale,instrument,as_of,raw_locator,extra_json)
      VALUES(?,?,'credit_statement_payment_amount',6000,'6000',0,'JPY','2026-11-01','synthetic-freshness',?)`)
      .bind(
        id,
        "vpass:" + ordinal,
        JSON.stringify({
          _kogane: {
            period: "2026-11",
            paymentDate: due,
            snapshotSemantics: "provider-reported-monthly-payment-amount",
          },
        }),
      )
      .run();
  }
  await db
    .prepare(`INSERT INTO transaction_observations(parse_run_id,source_account,external_id,status,amount_minor,amount_text,amount_scale,currency,as_of,raw_locator,extra_json)
    VALUES(903,'smbc-bank:synthetic-freshness','synthetic-freshness-debit','posted',-6000,'-6000',0,'JPY','2026-11-10T00:00:00+09:00','synthetic-freshness',?)`)
    .bind(smbcExtra("synthetic-freshness-debit"))
    .run();
  for (const [id, source] of [
    [901, "vpass"],
    [903, "smbc-bank"],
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
      source === "vpass" ? stableCard : resolver,
    );
  }
  await ownership(901, "liable_party");
  await ownership(903, "beneficial_owner");
  await cardSettlementSweep(db);
  const old = (await db
    .prepare("SELECT id FROM card_settlement_candidates WHERE statement_parse_run_id=901")
    .first<{ id: string }>())!;
  const acceptOld = await preparedCommand("card-settlement.accept", {
    proposalId: old.id,
    reason: "reviewed before refresh",
  });
  const receipts = (await db
    .prepare("SELECT count(*) AS n FROM operation_receipts")
    .first<{ n: number }>())!.n;
  const approvals = await db
    .prepare("SELECT approval_id,uses_remaining FROM approvals ORDER BY approval_id")
    .all();
  await publishParse(db, 902);
  await identifyParse(
    db,
    {
      id: 902,
      artifact_id: 902,
      source_id: "vpass",
      producer_id: "collector-r2-importer",
      fetch_run_id: 902,
    },
    stableCard,
  );
  expect(
    (await db
      .prepare("SELECT statement_current FROM card_settlement_readiness WHERE id=?")
      .bind(old.id)
      .first<{ statement_current: number }>())!.statement_current,
  ).toBe(0);
  expect((await acceptOld()).ok).toBe(false);
  expect(
    (await db.prepare("SELECT count(*) AS n FROM operation_receipts").first<{ n: number }>())!.n,
  ).toBe(receipts);
  expect(
    (
      await db
        .prepare("SELECT approval_id,uses_remaining FROM approvals ORDER BY approval_id")
        .all()
    ).results,
  ).toEqual(approvals.results);
  await cardSettlementSweep(db);
  const fresh = (await db
    .prepare("SELECT id FROM card_settlement_candidates WHERE statement_parse_run_id=902")
    .first<{ id: string }>())!;
  expect(
    (await db
      .prepare("SELECT statement_current FROM card_settlement_readiness WHERE id=?")
      .bind(fresh.id)
      .first<{ statement_current: number }>())!.statement_current,
  ).toBe(1);
  expect(
    (
      await command("card-settlement.accept", {
        proposalId: fresh.id,
        reason: "reviewed the current ordinal",
      })
    ).ok,
  ).toBe(true);
}, 60000);

/** A fresh owned statement and debit of `period` and their one candidate. */
async function ownedPair(base: number, period: string): Promise<string> {
  const due = `${period}-10`;
  for (const [id, source, parser] of [
    [base, "vpass", "vpass-statement-page"],
    [base + 1, "smbc-bank", "smbc-direct-transactions"],
  ] as const) {
    await seedArtifact(env, id, source, "synthetic", "guard-" + id, {});
    await db
      .prepare(`INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json)
      VALUES(?,?,?,'1',?,'ok','[]')`)
      .bind(id, id, parser, `${period}-12`)
      .run();
  }
  await db
    .prepare(`INSERT INTO balance_observations(parse_run_id,source_account,metric,amount_minor,amount_text,amount_scale,instrument,as_of,raw_locator,extra_json)
    VALUES(?,?,'credit_statement_payment_amount',7000,'7000',0,'JPY',?,'synthetic-guard',?)`)
    .bind(
      base,
      `vpass:guard-${base}`,
      `${period}-01`,
      JSON.stringify({
        _kogane: {
          period,
          paymentDate: due,
          snapshotSemantics: "provider-reported-monthly-payment-amount",
        },
      }),
    )
    .run();
  await db
    .prepare(`INSERT INTO transaction_observations(parse_run_id,source_account,external_id,status,amount_minor,amount_text,amount_scale,currency,as_of,raw_locator,extra_json)
    VALUES(?,?,?,'posted',-7000,'-7000',0,'JPY',?,'synthetic-guard',?)`)
    .bind(
      base + 1,
      `smbc-bank:guard-${base}`,
      `synthetic-guard-debit-${base}`,
      `${due}T00:00:00+09:00`,
      smbcExtra(`synthetic-guard-debit-${base}`),
    )
    .run();
  for (const [id, source] of [
    [base, "vpass"],
    [base + 1, "smbc-bank"],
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
      resolver,
    );
  }
  await ownership(base, "liable_party");
  await ownership(base + 1, "beneficial_owner");
  await cardSettlementSweep(db);
  const candidate = await db
    .prepare("SELECT id FROM card_settlement_candidates WHERE statement_parse_run_id=?")
    .bind(base)
    .first<{ id: string }>();
  if (!candidate) throw new Error("no candidate for " + period);
  return candidate.id;
}
const receiptCount = async (): Promise<number> =>
  (await db.prepare("SELECT count(*) AS n FROM operation_receipts").first<{ n: number }>())!.n;

test("an acceptance planned before its owner changed or its review moved writes nothing", async () => {
  // A competing owner claim for the statement's account after the plan: the
  // owner is no longer known, so the commit guard refuses.
  const contested = await ownedPair(1001, "2027-01");
  const acceptContested = await preparedCommand("card-settlement.accept", {
    proposalId: contested,
    reason: "reviewed before the owner changed",
  });
  const mapping = (await db
    .prepare(
      "SELECT m.account_id FROM current_account_mappings m JOIN current_identity_observations o ON o.source_account_id=m.source_account_id WHERE o.parse_run_id=1001 LIMIT 1",
    )
    .first<{ account_id: string }>())!;
  const claim = await command("relation.accept", {
    relationKind: "liable_party",
    fromRef: "account:" + mapping.account_id,
    toRef: "party:synthetic-competing-owner",
    validFrom: null,
    validTo: null,
    evidenceRefs: ["synthetic-competing-proof"],
    reason: "Synthetic competing ownership evidence",
  });
  expect(claim.ok).toBe(true);
  expect(
    (await db
      .prepare("SELECT ownership_current FROM card_settlement_readiness WHERE id=?")
      .bind(contested)
      .first<{ ownership_current: number }>())!.ownership_current,
  ).toBe(0);
  let receipts = await receiptCount();
  expect((await acceptContested()).ok).toBe(false);
  expect(await receiptCount()).toBe(receipts);

  // Two plans of one acceptance: once the first commits, the review is no
  // longer proposed at the planned revision. Its own settlement does not make
  // the allocation unavailable to it, so only the revision refuses the second:
  // commit's expected revisions and the guard's `c.revision=? AND c.status=?`.
  const twice = await ownedPair(1011, "2027-02");
  const acceptFirst = await preparedCommand("card-settlement.accept", {
    proposalId: twice,
    reason: "first plan",
  });
  const acceptSecond = await preparedCommand("card-settlement.accept", {
    proposalId: twice,
    reason: "second plan",
  });
  expect((await acceptFirst()).ok).toBe(true);
  receipts = await receiptCount();
  expect((await acceptSecond()).ok).toBe(false);
  expect(await receiptCount()).toBe(receipts);
  expect(
    (await db
      .prepare("SELECT count(*) AS n FROM card_settlement_decisions WHERE proposal_id=?")
      .bind(twice)
      .first<{ n: number }>())!.n,
  ).toBe(1);
}, 60000);

/** A relation plan no settlement review reads, approved and ready to commit. */
const raceRelation = (toRef: string) =>
  preparedCommand("relation.accept", {
    relationKind: "connection_contains",
    fromRef: "connection:collector-r2-importer/synthetic-race",
    toRef,
    validFrom: null,
    validTo: null,
    evidenceRefs: ["synthetic-race-proof"],
    reason: "synthetic race",
  });

/** The plan and approval rows a commit closes and spends. */
async function planState(prepared: { planId: string; approvalId: string }) {
  return db
    .prepare(`SELECT (SELECT status FROM change_plans WHERE plan_id=?1) AS plan,
      (SELECT uses_remaining FROM approvals WHERE approval_id=?2) AS uses`)
    .bind(prepared.planId, prepared.approvalId)
    .first<{ plan: string; uses: number }>();
}

/** The decision and outbox rows written under one operation key. */
async function keyRows(operationId: string) {
  return db
    .prepare(`SELECT (SELECT json_group_array(subject_ref) FROM decision_revisions WHERE operation_id=?1) AS subjects,
      (SELECT count(*) FROM decision_outbox WHERE operation_id=?1) AS outbox,
      (SELECT count(*) FROM decision_outbox o WHERE o.operation_id=?1
        AND o.decision_revision_id<>(SELECT json_extract(result_json,'$.decisionRevisionId') FROM operation_receipts WHERE operation_id=?1)) AS foreign_outbox`)
    .bind(operationId)
    .first<{ subjects: string; outbox: number; foreign_outbox: number }>();
}

test("a relation commit that loses its key to a settlement rejection writes no decision or relation", async () => {
  const proposalId = await cloneCandidate("race-winner");
  const reject = await preparedCommand("card-settlement.reject", {
    proposalId,
    reason: "raced rejection",
  });
  const relation = await raceRelation("party:synthetic-race-loser");
  const before = await planState(relation);
  expect(before).toEqual({ plan: "approved", uses: 1 });
  const raced = racedBeforeBatch(db, async () => {
    expect(await reject("op-race-settlement-wins")).toMatchObject({ ok: true, replayed: false });
  });
  expect(await relation("op-race-settlement-wins", raced)).toEqual({
    ok: false,
    error: "idempotency_conflict",
    refs: ["op-race-settlement-wins"],
  });
  // The relation's own decision id derives from the key under another prefix
  // than the rejection's, so nothing but the receipt guard stood in its way.
  expect(await planState(relation)).toEqual(before);
  expect(
    (await db
      .prepare(
        "SELECT count(*) AS n FROM entity_relations WHERE to_ref='party:synthetic-race-loser'",
      )
      .first<{ n: number }>())!.n,
  ).toBe(0);
  const rows = await keyRows("op-race-settlement-wins");
  expect(JSON.parse(rows!.subjects)).toEqual([`card-settlement:${proposalId}`]);
  expect(rows!.foreign_outbox).toBe(0);
  expect(await planState(reject)).toEqual({ plan: "committed", uses: 0 });
}, 60000);

test("a settlement rejection that loses its key to a relation commit answers a conflict and writes nothing", async () => {
  const proposalId = await cloneCandidate("race-loser");
  const reject = await preparedCommand("card-settlement.reject", {
    proposalId,
    reason: "raced rejection",
  });
  const relation = await raceRelation("party:synthetic-race-winner");
  const before = await planState(reject);
  expect(before).toEqual({ plan: "approved", uses: 1 });
  const raced = racedBeforeBatch(db, async () => {
    expect(await relation("op-race-relation-wins")).toMatchObject({ ok: true, replayed: false });
  });
  // Not a constraint error on the shared ledger row: a conflict, and nothing written.
  expect(await reject("op-race-relation-wins", raced)).toEqual({
    ok: false,
    error: "idempotency_conflict",
    refs: ["op-race-relation-wins"],
  });
  expect(await planState(reject)).toEqual(before);
  expect(
    (await db
      .prepare("SELECT status FROM card_settlement_reviews WHERE id=?")
      .bind(proposalId)
      .first<{ status: string }>())!.status,
  ).toBe("proposed");
  expect(
    (await db
      .prepare("SELECT count(*) AS n FROM card_settlement_decisions WHERE proposal_id=?")
      .bind(proposalId)
      .first<{ n: number }>())!.n,
  ).toBe(0);
  const rows = await keyRows("op-race-relation-wins");
  expect(JSON.parse(rows!.subjects)).toHaveLength(1);
  expect(rows!.foreign_outbox).toBe(0);
  expect(await planState(relation)).toEqual({ plan: "committed", uses: 0 });
}, 60000);

test("an identical settlement rejection that loses the race returns the stored receipt", async () => {
  const proposalId = await cloneCandidate("race-replay");
  const reject = await preparedCommand("card-settlement.reject", {
    proposalId,
    reason: "raced rejection",
  });
  let first: Awaited<ReturnType<typeof reject>> | undefined;
  const raced = racedBeforeBatch(db, async () => {
    first = await reject("op-race-settlement-replay");
  });
  const replay = await reject("op-race-settlement-replay", raced);
  expect(first).toMatchObject({ ok: true, replayed: false });
  expect(replay).toMatchObject({ ok: true, replayed: true });
  if (!first?.ok || !replay.ok) throw new Error("unreachable");
  expect(replay.receipt).toEqual(first.receipt);
  expect(
    (await db
      .prepare("SELECT count(*) AS n FROM card_settlement_decisions WHERE proposal_id=?")
      .bind(proposalId)
      .first<{ n: number }>())!.n,
  ).toBe(1);
}, 60000);

test("an identical settlement acceptance that loses the race returns the stored receipt", async () => {
  const proposalId = await ownedPair(1021, "2027-03");
  const accept = await preparedCommand("card-settlement.accept", {
    proposalId,
    reason: "raced acceptance",
  });
  let first: Awaited<ReturnType<typeof accept>> | undefined;
  const raced = racedBeforeBatch(db, async () => {
    first = await accept("op-race-settlement-accept");
  });
  const replay = await accept("op-race-settlement-accept", raced);
  expect(first).toMatchObject({ ok: true, replayed: false });
  expect(replay).toMatchObject({ ok: true, replayed: true });
  if (!first?.ok || !replay.ok) throw new Error("unreachable");
  expect(replay.receipt).toEqual(first.receipt);
  expect(await planState(accept)).toEqual({ plan: "committed", uses: 0 });
  expect(
    (await db
      .prepare("SELECT count(*) AS n FROM card_settlement_decisions WHERE proposal_id=?")
      .bind(proposalId)
      .first<{ n: number }>())!.n,
  ).toBe(1);
}, 60000);

/**
 * One later capture of a parse's statement total or bank debit, as the next
 * daily run stores it: the same rows under a new artifact and parse, with the
 * total changed to `amount` or the debit moved a day later when asked.
 */
async function recapture(
  id: number,
  source: "vpass" | "smbc-bank",
  from: number,
  change: { amount?: number; dayLater?: boolean } = {},
): Promise<void> {
  await seedArtifact(env, id, source, "synthetic", "recapture-" + id, {});
  await db
    .prepare(`INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json)
    VALUES(?,?,?,'1','2027-05-12','ok','[]')`)
    .bind(id, id, source === "vpass" ? "vpass-statement-page" : "smbc-direct-transactions")
    .run();
  if (source === "vpass")
    await db
      .prepare(`INSERT INTO balance_observations(parse_run_id,source_account,metric,amount_minor,amount_text,amount_scale,instrument,as_of,raw_locator,extra_json)
      SELECT ?1,source_account,metric,coalesce(?2,amount_minor),coalesce(CAST(?2 AS TEXT),amount_text),amount_scale,instrument,as_of,raw_locator,extra_json
      FROM balance_observations WHERE parse_run_id=?3`)
      .bind(id, change.amount ?? null, from)
      .run();
  else
    await db
      .prepare(`INSERT INTO transaction_observations(parse_run_id,source_account,external_id,status,amount_minor,amount_text,amount_scale,currency,as_of,raw_locator,extra_json)
      SELECT ?1,source_account,external_id,status,amount_minor,amount_text,amount_scale,currency,
       CASE WHEN ?2 THEN date(substr(as_of,1,10),'+1 day')||substr(as_of,11) ELSE as_of END,raw_locator,extra_json
      FROM transaction_observations WHERE parse_run_id=?3`)
      .bind(id, change.dayLater === true ? 1 : 0, from)
      .run();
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
    resolver,
  );
}

test("a re-capture that states the same facts keeps an accepted settlement current and proposes nothing (ADR 0138, #1715)", async () => {
  const proposalId = await ownedPair(1101, "2027-05");
  expect((await command("card-settlement.accept", { proposalId, reason: "reviewed" })).ok).toBe(
    true,
  );
  const flags = () =>
    db
      .prepare(
        "SELECT statement_current,bank_current,ownership_current FROM card_settlement_readiness WHERE id=?",
      )
      .bind(proposalId)
      .first();
  const keyed = await db
    .prepare("SELECT statement_key FROM card_settlement_candidates WHERE id=?")
    .bind(proposalId)
    .first<{ statement_key: string }>();
  const onStatement = async (): Promise<number> =>
    (await db
      .prepare("SELECT count(*) AS n FROM card_settlement_candidates WHERE statement_key=?")
      .bind(keyed!.statement_key)
      .first<{ n: number }>())!.n;

  // The next daily run states the month's total, due date and debit again.
  await recapture(1103, "vpass", 1101);
  await recapture(1104, "smbc-bank", 1102);
  expect(await flags()).toEqual({ statement_current: 1, bank_current: 1, ownership_current: 1 });
  const swept = await cardSettlementSweep(db);
  expect(swept.unchanged).toBeGreaterThanOrEqual(1);
  expect(await onStatement()).toBe(1);
  expect(
    (await db
      .prepare(
        "SELECT count(*) AS n FROM card_settlement_candidates WHERE statement_parse_run_id=1103 OR bank_parse_run_id=1104",
      )
      .first<{ n: number }>())!.n,
  ).toBe(0);
  // decisions.pending's statement line does not list the month.
  const pending = await db.prepare(PENDING_CARD_SETTLEMENTS_SQL).bind(100).all<{ id: string }>();
  const listed = await Promise.all(
    pending.results.map(
      async ({ id }) =>
        (await db
          .prepare("SELECT statement_key FROM card_settlement_candidates WHERE id=?")
          .bind(id)
          .first<{ statement_key: string }>())!.statement_key,
    ),
  );
  expect(listed).not.toContain(keyed!.statement_key);

  // A changed total still makes it stale; the debit stays current.
  await recapture(1105, "vpass", 1101, { amount: 8000 });
  expect(await flags()).toEqual({ statement_current: 0, bank_current: 1, ownership_current: 1 });
  // So does a debit the bank restates a day later.
  await recapture(1106, "smbc-bank", 1102, { dayLater: true });
  expect(await flags()).toEqual({ statement_current: 0, bank_current: 0, ownership_current: 1 });
}, 60000);

test("a newer statement of another card ordinal counts from the newest capture and only when it states other facts (ADR 0138)", async () => {
  // Two raw card ordinals of one card account, as after a card reissue.
  const stableCard: IdentityResolver = (input) => ({
    ...resolver(input),
    account: {
      key: ["synthetic-reissued-card-token"],
      label: "synthetic card",
      role: "credit",
      status: "provider-local",
      reason: "synthetic verified stable card identity",
    },
  });
  const start = Date.now();
  const capture = async (
    id: number,
    source: "vpass" | "smbc-bank",
    at: number,
    insert: string,
  ): Promise<void> => {
    await seedArtifact(env, id, source, "synthetic", "reissue-" + id, {}, true, start + at);
    await db
      .prepare(`INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json)
      VALUES(?,?,?,'1','2027-07-12','ok','[]')`)
      .bind(id, id, source === "vpass" ? "vpass-statement-page" : "smbc-direct-transactions")
      .run();
    await db.prepare(insert).bind(id).run();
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
      source === "vpass" ? stableCard : resolver,
    );
  };
  const statement = (ordinal: string, total: number): string =>
    `INSERT INTO balance_observations(parse_run_id,source_account,metric,amount_minor,amount_text,amount_scale,instrument,as_of,raw_locator,extra_json)
    VALUES(?,'vpass:${ordinal}','credit_statement_payment_amount',${total},'${total}',0,'JPY','2027-07-01','synthetic-reissue',
     '{"_kogane":{"period":"2027-07","paymentDate":"2027-07-10","snapshotSemantics":"provider-reported-monthly-payment-amount"}}')`;
  await capture(1121, "vpass", 0, statement("reissue-card-001", 5000));
  await capture(
    1122,
    "smbc-bank",
    0,
    `INSERT INTO transaction_observations(parse_run_id,source_account,external_id,status,amount_minor,amount_text,amount_scale,currency,as_of,raw_locator,extra_json)
    VALUES(?,'smbc-bank:synthetic-reissue','reissue-debit','posted',-5000,'-5000',0,'JPY','2027-07-10T00:00:00+09:00','synthetic-reissue',
     '${smbcExtra("reissue-debit")}')`,
  );
  await ownership(1121, "liable_party");
  await ownership(1122, "beneficial_owner");
  await cardSettlementSweep(db);
  const proposal = await db
    .prepare("SELECT id FROM card_settlement_candidates WHERE statement_parse_run_id=1121")
    .first<{ id: string }>();
  if (!proposal) throw new Error("no candidate for the first ordinal");
  const flags = async () => {
    const view = await db
      .prepare("SELECT statement_current,bank_current FROM card_settlement_readiness WHERE id=?")
      .bind(proposal.id)
      .first();
    const keyed = await db
      .prepare(
        `WITH chosen AS (SELECT ?1 AS id), ${cardSettlementReadinessCtes()} SELECT statement_current,bank_current FROM readiness`,
      )
      .bind(proposal.id)
      .first();
    expect(keyed).toEqual(view);
    return view;
  };
  expect(await flags()).toEqual({ statement_current: 1, bank_current: 1 });
  // The reissued ordinal states another total for the month: it is newer, so
  // it stands for the month (the 0044 rule).
  await capture(1123, "vpass", 1000, statement("reissue-card-002", 6000));
  expect(await flags()).toEqual({ statement_current: 0, bank_current: 1 });
  // The first ordinal's next capture states its facts again and is newer
  // still: the candidate is judged as one on that capture would be, current,
  // and the sweep adds no candidate for the re-capture.
  await capture(1124, "vpass", 2000, statement("reissue-card-001", 5000));
  expect(await flags()).toEqual({ statement_current: 1, bank_current: 1 });
  const swept = await cardSettlementSweep(db);
  expect(swept.unchanged).toBeGreaterThanOrEqual(1);
  expect(swept.written).toBe(0);
  expect(
    (await db
      .prepare(
        "SELECT count(*) AS n FROM card_settlement_candidates WHERE statement_parse_run_id=1124",
      )
      .first<{ n: number }>())!.n,
  ).toBe(0);
  // The reissued ordinal then states the same total and due date: a newer
  // statement of the same facts leaves the candidate current.
  await capture(1125, "vpass", 3000, statement("reissue-card-002", 5000));
  expect(await flags()).toEqual({ statement_current: 1, bank_current: 1 });
  // A still newer one with another total makes it stale again; the sweep
  // still writes nothing for the first ordinal's re-capture, so the list of
  // statements without a candidate does not show that re-capture either.
  await capture(1126, "vpass", 4000, statement("reissue-card-002", 7000));
  expect(await flags()).toEqual({ statement_current: 0, bank_current: 1 });
  await cardSettlementSweep(db);
  const recaptured = await db
    .prepare("SELECT id FROM balance_observations WHERE parse_run_id=1124")
    .first<{ id: number }>();
  const unmatched = await db.prepare(UNMATCHED_STATEMENTS_SQL).bind(1000, 0).all<{ id: number }>();
  expect(unmatched.results.map((row) => row.id)).not.toContain(recaptured!.id);
}, 60000);

test("a changed due date makes an accepted settlement stale and lets the sweep propose the new pair (ADR 0138)", async () => {
  const proposalId = await ownedPair(1111, "2027-06");
  expect((await command("card-settlement.accept", { proposalId, reason: "reviewed" })).ok).toBe(
    true,
  );
  await seedArtifact(env, 1113, "vpass", "synthetic", "recapture-1113", {});
  await db
    .prepare(`INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json)
    VALUES(1113,1113,'vpass-statement-page','1','2027-06-12','ok','[]')`)
    .run();
  await db
    .prepare(`INSERT INTO balance_observations(parse_run_id,source_account,metric,amount_minor,amount_text,amount_scale,instrument,as_of,raw_locator,extra_json)
    SELECT 1113,source_account,metric,amount_minor,amount_text,amount_scale,instrument,as_of,raw_locator,
     json_set(extra_json,'$._kogane.paymentDate','2027-06-11') FROM balance_observations WHERE parse_run_id=1111`)
    .run();
  await publishParse(db, 1113);
  await identifyParse(
    db,
    {
      id: 1113,
      artifact_id: 1113,
      source_id: "vpass",
      producer_id: "collector-r2-importer",
      fetch_run_id: 1113,
    },
    resolver,
  );
  expect(
    await db
      .prepare("SELECT statement_current,bank_current FROM card_settlement_readiness WHERE id=?")
      .bind(proposalId)
      .first(),
  ).toEqual({ statement_current: 0, bank_current: 1 });
  expect((await cardSettlementSweep(db)).written).toBeGreaterThanOrEqual(1);
  const fresh = await db
    .prepare(
      "SELECT r.statement_current,r.bank_current,r.allocation_available FROM card_settlement_candidates c JOIN card_settlement_readiness r ON r.id=c.id WHERE c.statement_parse_run_id=1113",
    )
    .first();
  // The new pair is current and waits for the old acceptance's withdrawal.
  expect(fresh).toEqual({ statement_current: 1, bank_current: 1, allocation_available: 0 });
}, 60000);
