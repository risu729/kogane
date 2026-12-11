import { transactionsSql } from "../../../packages/read-model/src/sql.ts";
// SBI Shinsei as the second bank adapter of card settlement review (migration
// 0052, ADR 0018). Every bank capture is the synthetic parser-boundary fixture
// (tests/fixtures/observation-pipeline/sbi-shinsei-parser-boundaries), or a
// variant of it, stored and parsed by the processor's incremental lane through
// the deployed `sbi-shinsei-top-balances-and-activity` parser. The statement is
// a synthetic MyJCB total, as in card-settlement.test.ts. Every value is
// synthetic.
import { afterAll, expect } from "bun:test";
import { readFileSync } from "node:fs";
import type { Miniflare } from "miniflare";
import { publishParse, seedArtifact, startPipeline } from "./harness.ts";
import { sweep } from "../src/worker.ts";
import { cardSettlementSweep } from "../src/card-settlement-job.ts";
import { cardSettlementReadinessCtes } from "../../../packages/read-model/src/card-settlement-readiness.ts";
import { identifyParse, type IdentityResolver } from "../src/identity-store.ts";
import {
  approve,
  commit,
  createPlan,
  d1CommandStore,
  type ChangeKind,
  type Principal,
} from "../../../packages/application/src/index.ts";
import { cardSettlementDebitIdentity } from "../../../packages/application/src/operations/card-settlement-target.ts";
import type { CardSettlementFacts } from "../../../packages/domain/src/card-settlement.ts";
import { changeMutationPlanners } from "../src/change-commands.ts";
import { settledTest } from "./support/settle.ts";

const FIXTURE = new URL(
  "../../../tests/fixtures/observation-pipeline/sbi-shinsei-parser-boundaries/top-accounts-balance-and-activity.json",
  import.meta.url,
);
const DATASET = "top-accounts-balance-and-activity";
const PARSER = "sbi-shinsei-top-balances-and-activity";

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

interface Activity {
  accountNo: string;
  currency: string;
  currentBalance: string;
  activityDetails: Record<string, string>[];
}
interface Fixture {
  responseParam: { activity: { responseParam: Activity } };
}
const fixture = (): Fixture => JSON.parse(readFileSync(FIXTURE, "utf8")) as Fixture;

/**
 * The fixture's JPY activity with the rows the adapter must refuse beside its
 * one debit: a credit of the same amount on the same day, and a zero debit.
 */
function jpyActivity(): Fixture {
  const payload = fixture();
  const rows = payload.responseParam.activity.responseParam.activityDetails;
  expect(rows.map((row) => [row["txnReferenceNo"], "debit" in row ? "debit" : "credit"])).toEqual([
    ["SYNTHETIC-TXN-001", "debit"],
    ["SYNTHETIC-TXN-002", "credit"],
  ]);
  rows.push(
    {
      txnReferenceNo: "SYNTHETIC-TXN-003",
      description: "Synthetic credit of the bill amount",
      credit: "1200",
      postingDate: "20260906",
      balance: "125956",
      tradeTypeCode: "SYNTHETIC",
    },
    {
      txnReferenceNo: "SYNTHETIC-TXN-004",
      description: "Synthetic zero debit",
      debit: "0",
      postingDate: "20260906",
      balance: "125956",
      tradeTypeCode: "SYNTHETIC",
    },
  );
  return payload;
}

/** The fixture's second (USD) account's activity: a debit of the bill's number, in dollars. */
function foreignActivity(): Fixture {
  const payload = fixture();
  const activity = payload.responseParam.activity.responseParam;
  activity.accountNo = "SYNTHETIC-002";
  activity.currency = "USD";
  activity.currentBalance = "12.34";
  activity.activityDetails = [
    {
      txnReferenceNo: "SYNTHETIC-TXN-USD-001",
      description: "Synthetic foreign debit",
      debit: "1200",
      postingDate: "20260906",
      balance: "12.34",
      tradeTypeCode: "SYNTHETIC",
    },
  ];
  return payload;
}

/** Store one capture and parse it through the processor's incremental lane; returns the parse run. */
async function capture(
  id: number,
  payload: unknown,
  fetchedAtMs: number,
  dataset = DATASET,
  parser = PARSER,
): Promise<number> {
  await seedArtifact(
    env,
    id,
    "sbi-shinsei-bank",
    dataset,
    `${dataset}.json`,
    payload,
    true,
    fetchedAtMs,
  );
  const result = await sweep(env, { lane: "incremental" });
  expect(result.lanes.incremental?.error).toBe(0);
  const parse = await db
    .prepare(
      `SELECT p.id,p.parser_name FROM parse_runs p JOIN published_parse_runs pub ON pub.parse_run_id=p.id
       WHERE p.fetch_artifact_id=? AND p.status='ok'`,
    )
    .bind(id)
    .first<{ id: number; parser_name: string }>();
  expect(parse?.parser_name).toBe(parser);
  await identifyParse(
    db,
    {
      id: parse!.id,
      artifact_id: id,
      source_id: "sbi-shinsei-bank",
      producer_id: "collector-r2-importer",
      fetch_run_id: id,
    },
    resolver,
  );
  return parse!.id;
}

/** A synthetic MyJCB statement total, published and identified. */
async function statement(id: number, amount: number, paymentDate: string): Promise<void> {
  await seedArtifact(env, id, "myjcb", "synthetic", `synthetic-${id}`, {});
  await db
    .prepare(
      "INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json) VALUES(?,?,'myjcb-credit-statement-total','1','2026-09-08','ok','[]')",
    )
    .bind(id, id)
    .run();
  await db
    .prepare(`INSERT INTO balance_observations(parse_run_id,source_account,metric,amount_minor,amount_text,amount_scale,instrument,as_of,raw_locator,extra_json)
     VALUES(?,'myjcb:synthetic-sbi:root','credit_statement_payment_amount',?,?,0,'JPY','2026-09-01','synthetic-total',?)`)
    .bind(
      id,
      amount,
      String(amount),
      JSON.stringify({
        _kogane: {
          period: paymentDate.slice(0, 7),
          paymentDate,
          snapshotSemantics: "provider-reported-monthly-payment-amount",
        },
      }),
    )
    .run();
  await publishParse(db, id);
  await identifyParse(
    db,
    {
      id,
      artifact_id: id,
      source_id: "myjcb",
      producer_id: "collector-r2-importer",
      fetch_run_id: id,
    },
    resolver,
  );
}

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
  return () =>
    commit(store, {
      operationId: "sbi-op-" + ++sequence,
      principal: actor,
      planId: planned.plan.planId,
      approvalId: approval.approval.approvalId,
      planners: changeMutationPlanners(db),
      now,
    });
}
const command = async (kind: ChangeKind, payload: unknown) =>
  (await preparedCommand(kind, payload))();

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
}

const count = async (sql: string, ...binds: (string | number)[]): Promise<number> =>
  (await db
    .prepare(sql)
    .bind(...binds)
    .first<{ n: number }>())!.n;

interface Candidate {
  id: string;
  facts_json: string;
}
const candidates = async (where = "1=1"): Promise<Candidate[]> =>
  (
    await db
      .prepare(
        `SELECT id,facts_json FROM card_settlement_candidates WHERE ${where} ORDER BY created_at,id`,
      )
      .all<Candidate>()
  ).results;
const bankSource = (candidate: Candidate): string =>
  (JSON.parse(candidate.facts_json) as { bankDebit: { sourceId: string } }).bankDebit.sourceId;

const readiness = async (id: string) =>
  db
    .prepare(
      "SELECT statement_current,bank_current,ownership_current,allocation_available FROM card_settlement_readiness WHERE id=?",
    )
    .bind(id)
    .first<Record<string, number>>();

const STATEMENT_PARSE = 1103;
let jpyParse = 0;

test("only the provider's own JPY debit is an adapter row; credits, zero and foreign-currency rows are not", async () => {
  const at = Date.parse("2026-09-07T00:10:00Z");
  jpyParse = await capture(1101, jpyActivity(), at);
  await capture(1102, foreignActivity(), at + 60_000);
  // Every row the parser read is stored, whatever the adapter admits.
  expect(
    await count(
      "SELECT count(*) AS n FROM transaction_observations WHERE source_account LIKE 'sbi-shinsei:%'",
    ),
  ).toBe(5);
  const rows = (
    await db
      .prepare(
        "SELECT external_id,unit_ref,coefficient,scale,value_status,status,debit_date,adapter FROM card_bank_debit_facts",
      )
      .all()
  ).results;
  expect(rows).toEqual([
    {
      external_id: "SYNTHETIC-TXN-001",
      unit_ref: "JPY",
      coefficient: "-1200",
      scale: 0,
      value_status: "exact",
      status: null,
      debit_date: "2026-09-06",
      adapter: "sbi-shinsei-bank",
    },
  ]);
}, 60000);

test("an equal-amount statement within three days produces a candidate, which unknown ownership cannot accept", async () => {
  await statement(STATEMENT_PARSE, 1200, "2026-09-07");
  expect(await cardSettlementSweep(db)).toMatchObject({ proposed: 1, written: 1 });
  const [candidate] = await candidates();
  const facts = JSON.parse(candidate!.facts_json);
  expect(facts.bankDebit).toMatchObject({
    sourceId: "sbi-shinsei-bank",
    sourceAccount: "sbi-shinsei:SYNTHETIC-001",
    amount: {
      unitRef: "JPY",
      value: { status: "exact", value: { coefficient: "1200", scale: 0 } },
    },
    occurred: { kind: "local-date", value: "2026-09-06", zone: "Asia/Tokyo", basis: "provider" },
  });
  expect(facts.ownership).toBe("unknown");
  expect(await readiness(candidate!.id)).toMatchObject({ bank_current: 1, ownership_current: 0 });
  await expect(
    command("card-settlement.accept", { proposalId: candidate!.id, reason: "test" }),
  ).rejects.toThrow();
  expect(await count("SELECT count(*) AS n FROM current_allocations")).toBe(0);
}, 60000);

test("re-observing the same txnReferenceNo is one payment, not a second one, and keeps its candidate current", async () => {
  const before = await candidates();
  const reobserved = await capture(1104, jpyActivity(), Date.parse("2026-09-08T00:10:00Z"));
  expect(
    await count(
      "SELECT count(*) AS n FROM transaction_observations WHERE external_id='SYNTHETIC-TXN-001'",
    ),
  ).toBe(2);
  // The view keeps the newest capture of the provider id only.
  const current = await db
    .prepare("SELECT parse_run_id FROM card_bank_debit_facts WHERE external_id='SYNTHETIC-TXN-001'")
    .all<{ parse_run_id: number }>();
  expect(current.results.map((row) => row.parse_run_id)).toEqual([reobserved]);
  // The re-capture states the same facts: the earlier observation's
  // candidate stays current and the sweep proposes no second one (ADR 0138).
  expect((await cardSettlementSweep(db)).unchanged).toBeGreaterThanOrEqual(1);
  const after = await candidates();
  expect(after).toHaveLength(before.length);
  expect(await readiness(before[0]!.id)).toMatchObject({ bank_current: 1 });
  expect(await count("SELECT count(DISTINCT bank_key) AS n FROM card_settlement_candidates")).toBe(
    1,
  );
}, 60000);

test("ownership is still required; the SBI Shinsei debit's identity is admitted (0.1.3), and an accepted SMBC debit reserves the statement", async () => {
  await ownership(STATEMENT_PARSE, "liable_party");
  await ownership(jpyParse, "beneficial_owner");
  // An SMBC debit of the same bill, as the SMBC parser stores it: its
  // provider id kept in the row, with the origin the parser records.
  await seedArtifact(env, 1105, "smbc-bank", "transactions-normalized", "smbc-synthetic", {});
  await db
    .prepare(
      "INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json) VALUES(1105,1105,'smbc-direct-transactions','1','2026-09-08','ok','[]')",
    )
    .run();
  await db
    .prepare(`INSERT INTO transaction_observations(parse_run_id,source_account,external_id,status,amount_minor,amount_text,amount_scale,currency,as_of,raw_locator,extra_json)
     VALUES(1105,'smbc-bank:synthetic-sbi-test','synthetic-smbc-debit','posted',-1200,'-1200',0,'JPY','2026-09-07T00:00:00+09:00','synthetic',?)`)
    .bind(
      JSON.stringify({
        id: "synthetic-smbc-debit",
        _kogane: {
          direction: "outflow",
          amountSignSource: "direction",
          identityOrigin: "provider-id",
        },
      }),
    )
    .run();
  await publishParse(db, 1105);
  await identifyParse(
    db,
    {
      id: 1105,
      artifact_id: 1105,
      source_id: "smbc-bank",
      producer_id: "collector-r2-importer",
      fetch_run_id: 1105,
    },
    resolver,
  );
  await ownership(1105, "beneficial_owner");
  await cardSettlementSweep(db);
  const owned = await candidates("json_extract(facts_json,'$.ownership')='established-same'");
  const sbi = owned.filter((row) => bankSource(row) === "sbi-shinsei-bank");
  const smbc = owned.filter((row) => bankSource(row) === "smbc-bank");
  expect(sbi).toHaveLength(1);
  expect(smbc).toHaveLength(1);
  // The owned SBI Shinsei candidate cites the newest observation of the provider id.
  expect(await readiness(sbi[0]!.id)).toEqual({
    statement_current: 1,
    bank_current: 1,
    ownership_current: 1,
    allocation_available: 1,
  });
  // ADR 0054 rule 2: parser 0.1.3 records the origin of txnReferenceNo, so the
  // human-adopted writer admits the debit under the declared function (a row a
  // 0.1.2 run stored is refused: card-settlement-sbi-shinsei-origin.test.ts).
  // It is not accepted here; the next tests reserve it the pre-G1b way.
  const bankDebit = (JSON.parse(sbi[0]!.facts_json) as CardSettlementFacts).bankDebit;
  expect(
    await cardSettlementDebitIdentity(
      d1CommandStore(db),
      sbi[0]!.id,
      JSON.parse(sbi[0]!.facts_json) as CardSettlementFacts,
    ),
  ).toEqual({
    admitted: true,
    aliasClass: {
      sourceId: "sbi-shinsei-bank",
      components: ["SYNTHETIC-TXN-001"],
      accountId: bankDebit.accountId!,
      ruleVersion: "sbi-shinsei-txn-reference-no-v1",
    },
  });
  const accepted = await command("card-settlement.accept", {
    proposalId: smbc[0]!.id,
    reason: "verified total and SMBC debit",
  });
  if (!accepted.ok) throw new Error(JSON.stringify(accepted));
  expect(await count("SELECT count(*) AS n FROM current_allocations")).toBe(1);
  // Across adapters: the statement is reserved, so the SBI Shinsei debit is not available to it.
  expect(await readiness(sbi[0]!.id)).toMatchObject({ allocation_available: 0 });
  // Withdrawal frees the statement; the SBI Shinsei row stays as it was.
  const withdrawn = await command("card-settlement.withdraw", {
    proposalId: smbc[0]!.id,
    reason: "correspondence judgement corrected",
  });
  if (!withdrawn.ok) throw new Error(JSON.stringify(withdrawn));
  expect(await readiness(sbi[0]!.id)).toMatchObject({ allocation_available: 1 });
  expect(
    await count("SELECT count(*) AS n FROM card_bank_debit_facts WHERE adapter='sbi-shinsei-bank'"),
  ).toBe(1);
}, 60000);

test("an SBI Shinsei acceptance made before G1b still reserves every candidate of its provider id; the G1b withdrawal releases it", async () => {
  const [sbi] = (
    await candidates("json_extract(facts_json,'$.ownership')='established-same'")
  ).filter((row) => bankSource(row) === "sbi-shinsei-bank");
  const others = (await candidates()).filter(
    (row) => row.id !== sbi!.id && bankSource(row) === "sbi-shinsei-bank",
  );
  expect(others.length).toBeGreaterThan(0);
  // The acceptance as a build before G1b wrote it: no claim row, no seal, no
  // commit row; its settlement allocation cites the debit's observation.
  const decision = (id: string, subject: string) =>
    db
      .prepare(
        `INSERT INTO decision_revisions(id,subject_kind,subject_ref,revision,decision_kind,method,actor_id,operation_id,reason,evidence_refs_json,previous_revision,created_at)
 VALUES(?,'relation',?,1,'accept','manual','synthetic-human',NULL,'synthetic pre-guard acceptance','[]',NULL,?)`,
      )
      .bind(id, subject, now);
  await db.batch([
    decision("dr-legacy-sbi", `card-settlement:${sbi!.id}`),
    decision("dr-legacy-sbi-event", "event:legacy-sbi-event"),
    decision("dr-legacy-sbi-allocation", "allocation:legacy-sbi-allocation"),
    db
      .prepare(
        `INSERT INTO economic_event_revisions(event_id,revision,kind,state,unknown_reason,effective_time_json,basis,evidence_support_json,decision_revision_id,created_at)
 VALUES('legacy-sbi-event',1,'card_settlement','debited',NULL,'{}','cash-movement','["synthetic-evidence"]','dr-legacy-sbi-event',?)`,
      )
      .bind(now),
    db
      .prepare(
        `INSERT INTO allocations(id,source_component_ref,target_effect_ref,role,unit_ref,coefficient,scale,decision_revision_id,created_at)
 SELECT 'legacy-sbi-allocation','transaction:'||bank_observation_id,'event:legacy-sbi-event','settlement','JPY','1200',0,'dr-legacy-sbi-allocation',?
 FROM card_settlement_candidates WHERE id=?`,
      )
      .bind(now, sbi!.id),
    db
      .prepare(
        `INSERT INTO card_settlement_decisions(proposal_id,revision,status,decision_revision_id,event_id,obligation_id,settlement_id,created_at)
 VALUES(?,1,'accepted','dr-legacy-sbi','legacy-sbi-event',NULL,'legacy-sbi-allocation',?)`,
      )
      .bind(sbi!.id, now),
  ]);
  // Every other candidate of the provider id is reserved, by the 0044 view
  // and by the legacy holder claim_available reads.
  const claim = async (id: string) =>
    (await db
      .prepare(
        `WITH chosen AS (SELECT ?1 AS id), ${cardSettlementReadinessCtes()} SELECT claim_available FROM readiness`,
      )
      .bind(id)
      .first<{ claim_available: number }>())!.claim_available;
  for (const other of others) {
    expect(await readiness(other.id)).toMatchObject({ allocation_available: 0 });
    expect(await claim(other.id)).toBe(0);
  }
  // Withdrawn through the G1b writer: sealed, logged, the key released.
  const withdrawn = await command("card-settlement.withdraw", {
    proposalId: sbi!.id,
    reason: "correspondence judgement corrected",
  });
  if (!withdrawn.ok) throw new Error(JSON.stringify(withdrawn));
  const bankKey = (await db
    .prepare("SELECT bank_key FROM card_settlement_candidates WHERE id=?")
    .bind(sbi!.id)
    .first<{ bank_key: string }>())!.bank_key;
  expect(
    await db
      .prepare(
        "SELECT kind,released_json FROM economic_commit_log ORDER BY commit_seq DESC LIMIT 1",
      )
      .first<Record<string, unknown>>(),
  ).toEqual({
    kind: "card-settlement.withdraw",
    released_json: JSON.stringify([["cash-movement", bankKey]]),
  });
  for (const other of others) {
    expect(await readiness(other.id)).toMatchObject({ allocation_available: 1 });
    expect(await claim(other.id)).toBe(1);
  }
}, 60000);

test("another allocation of the SBI Shinsei provider id blocks its review", async () => {
  // This test needs the earlier tests, in file order, and asserts what it takes
  // from them: the statement and both owners (the fourth test), and no live
  // holder of the provider id (the fifth test withdrew its acceptance). That
  // withdrawn review can no longer be accepted, so a refusal of it would say
  // nothing about allocations. A fresh capture of the same provider id gives a
  // proposed review whose only possible blocker is the allocation added below.
  const before = new Set((await candidates()).map((row) => row.id));
  const reobserved = await capture(1106, jpyActivity(), Date.parse("2026-09-09T00:10:00Z"));
  await cardSettlementSweep(db);
  const fresh = (await candidates()).filter(
    (row) => !before.has(row.id) && bankSource(row) === "sbi-shinsei-bank",
  );
  expect(fresh).toHaveLength(1);
  const sbi = fresh[0]!;
  const subjectRef = `card-settlement:${sbi.id}`;
  expect(JSON.parse(sbi.facts_json)).toMatchObject({ ownership: "established-same" });
  const review = () =>
    db
      .prepare("SELECT status,revision,bank_parse_run_id FROM card_settlement_reviews WHERE id=?")
      .bind(sbi.id)
      .first<Record<string, unknown>>();
  expect(await review()).toEqual({
    status: "proposed",
    revision: 0,
    bank_parse_run_id: reobserved,
  });
  // claim_available, which the commit guard reads beside the four view flags.
  const claim = async () =>
    (await db
      .prepare(
        `WITH chosen AS (SELECT ?1 AS id), ${cardSettlementReadinessCtes()} SELECT claim_available FROM readiness`,
      )
      .bind(sbi.id)
      .first<{ claim_available: number }>())!.claim_available;
  expect(await readiness(sbi.id)).toEqual({
    statement_current: 1,
    bank_current: 1,
    ownership_current: 1,
    allocation_available: 1,
  });
  expect(await claim()).toBe(1);
  // Planned and approved while every flag holds; the allocation lands before
  // the commit, so the commit guard is what meets it.
  const accept = await preparedCommand("card-settlement.accept", {
    proposalId: sbi.id,
    reason: "already allocated",
  });
  const allocations = await count("SELECT count(*) AS n FROM current_allocations");
  await db
    .prepare(`INSERT INTO decision_revisions(id,subject_kind,subject_ref,revision,decision_kind,method,actor_id,reason,evidence_refs_json,created_at)
     VALUES('sbi-generic-decision','relation','allocation:sbi-generic-allocation',1,'accept','manual','synthetic-human','Existing separate allocation','[]','2098')`)
    .run();
  // Against the oldest observation of the same provider id: the key, not the row, is reserved.
  await db
    .prepare(`INSERT INTO allocations(id,source_component_ref,target_effect_ref,role,unit_ref,coefficient,scale,decision_revision_id,created_at)
     SELECT 'sbi-generic-allocation','transaction:'||id,'event:other-effect','transfer','JPY','1',0,'sbi-generic-decision','2098'
     FROM transaction_observations WHERE parse_run_id=? AND external_id='SYNTHETIC-TXN-001'`)
    .bind(jpyParse)
    .run();
  expect(await count("SELECT count(*) AS n FROM current_allocations")).toBe(allocations + 1);
  // Only the allocation flag moved.
  expect(await readiness(sbi.id)).toEqual({
    statement_current: 1,
    bank_current: 1,
    ownership_current: 1,
    allocation_available: 0,
  });
  expect(await claim()).toBe(1);
  // The commit guard refuses the batch; the commit names the blocker by
  // planning again, which refuses the review as not ready.
  expect(await accept()).toEqual({ ok: false, error: "stale_context", refs: [subjectRef] });
  expect(await review()).toEqual({
    status: "proposed",
    revision: 0,
    bank_parse_run_id: reobserved,
  });
  expect(await count("SELECT count(*) AS n FROM current_allocations")).toBe(allocations + 1);
  // A new plan is refused with the same answer.
  expect(
    await createPlan(
      "card-settlement.accept",
      { proposalId: sbi.id, reason: "already allocated" },
      { actor, baseContextId: "identity-current-v1", now, ttlSeconds: 600 },
      d1CommandStore(db),
    ),
  ).toEqual({ ok: false, error: "stale_context", refs: [subjectRef] });
}, 60000);

test("period history and latest-ten publish one current transaction per provider reference and preserve bank-debit eligibility", async () => {
  const history = JSON.parse(
    readFileSync(
      new URL(
        "../../../tests/fixtures/observation-pipeline/sbi-shinsei-parser-boundaries/savings-activity.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  const top = fixture();
  Object.assign(
    top.responseParam.activity.responseParam,
    history.response.responseParam.activity.responseParam,
  );
  top.responseParam.activity.responseParam.activityDetails =
    history.response.responseParam.activity.responseParam.activityDetails.slice(0, 2);
  const ids = [8901, 8902];
  await capture(ids[0]!, top, Date.parse("2099-01-15T03:00:00Z"));
  await capture(
    ids[1]!,
    history,
    Date.parse("2099-01-15T03:01:00Z"),
    "savings-activity",
    "sbi-shinsei-savings-activity",
  );
  const query = transactionsSql(
    { source: "sbi-shinsei-bank", account: "sbi-shinsei:" + history.scope.accountNo },
    0,
  );
  const rows = await db
    .prepare(query.sql)
    .bind(...query.args)
    .all<{ external_id: string; parser: string }>();
  expect(rows.results).toHaveLength(31);
  expect(new Set(rows.results.map((row) => row.external_id)).size).toBe(31);
  expect(rows.results.every((row) => row.parser.startsWith("sbi-shinsei-savings-activity@"))).toBe(
    true,
  );
  const debit = await db
    .prepare("SELECT bank_key,adapter FROM card_bank_debit_facts WHERE source_account=?")
    .bind("sbi-shinsei:" + history.scope.accountNo)
    .all<{ bank_key: string; adapter: string }>();
  expect(debit.results).toHaveLength(15);
  expect(new Set(debit.results.map((row) => row.bank_key)).size).toBe(15);
  expect(debit.results.every((row) => row.adapter === "sbi-shinsei-bank")).toBe(true);
  // A later successful top capture remains a fallback when that day's history fails.
  await capture(8903, top, Date.parse("2099-01-16T03:00:00Z"));
  const fallback = await db
    .prepare(query.sql)
    .bind(...query.args)
    .all<{ external_id: string; parser: string }>();
  expect(fallback.results).toHaveLength(31);
  expect(
    fallback.results.filter((row) =>
      row.parser.startsWith("sbi-shinsei-top-balances-and-activity@"),
    ),
  ).toHaveLength(2);
  const fallbackDebits = await db
    .prepare("SELECT bank_key FROM card_bank_debit_facts WHERE source_account=?")
    .bind("sbi-shinsei:" + history.scope.accountNo)
    .all<{ bank_key: string }>();
  expect(fallbackDebits.results).toHaveLength(15);
  expect(new Set(fallbackDebits.results.map((row) => row.bank_key)).size).toBe(15);
});
