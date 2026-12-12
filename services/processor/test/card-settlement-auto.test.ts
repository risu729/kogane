// Rule `card-settlement-auto-v1` (services/processor/src/card-settlement-auto.ts,
// ADR 0139's rule amendment, docs/card-settlements.md, Automatic acceptance) on
// the complete CORE schema: with nothing new it reads only its marks; it waits
// for a clean sweep pass; it accepts what the owner's setting covers as a
// `rule` decision with no operation, through the guarded settlement writer;
// a later run reads only the statements something touched; a decision refused
// because an input moved after the read is tried again; it accepts at most
// ten statements a run; when the setting is withdrawn it withdraws its own
// acceptances and never a person's. Every value is synthetic.
import { afterAll, beforeAll, expect } from "bun:test";
import {
  approve,
  commit,
  createPlan,
  d1CommandStore,
  type ChangeKind,
  type Grant,
  type Principal,
} from "../../../packages/application/src/index.ts";
import {
  assessCardSettingAutomation,
  CARD_SETTING_AUTOMATION_CANDIDATES_SQL,
  CARD_SETTING_AUTOMATION_READINESS_SQL,
  CARD_SETTING_AUTOMATION_SCOPED_CANDIDATES_SQL,
} from "../../../packages/application/src/query/card-setting-automation.ts";
import { d1Executor } from "../../../packages/read-model/src/d1.ts";
import {
  CARD_SETTLEMENT_AUTO_ACTOR,
  CARD_SETTLEMENT_AUTO_POLICY,
} from "../../../packages/domain/src/card-setting-automation.ts";
import { fullCoreDatabase } from "../../../packages/storage-d1/test/sqlite.ts";
import { planOf, tableScans } from "../../../packages/storage-d1/test/plan-check.ts";
import {
  CARD_SETTLEMENT_AUTO_ACCEPTS_PER_RUN,
  CARD_SETTLEMENT_AUTO_CURSOR_SQL,
  CARD_SETTLEMENT_AUTO_MARKS_SQL,
  CARD_SETTLEMENT_AUTO_OWN_SQL,
  CARD_SETTLEMENT_AUTO_TOUCHED_SQL,
  CARD_SETTLEMENT_AUTO_WITHDRAWALS_PER_RUN,
  cardSettlementAutoLane,
  type CardSettlementAutoResult,
} from "../src/card-settlement-auto.ts";
import { cardSettlementSweep } from "../src/card-settlement-job.ts";
import { changeMutationPlanners } from "../src/change-commands.ts";
import { identifyParse, type IdentityResolver } from "../src/identity-store.ts";
import { publishParse, seedArtifact, startPipeline } from "./harness.ts";
import { settledTest } from "./support/settle.ts";

// The cases share one store and build on each other's writes
// (docs/ci.md, Miniflare under Bun; test/support/settle.ts).
const { mf, env } = await startPipeline();
const db = env.DB;
const test = settledTest();
beforeAll(seed, 60000);
afterAll(async () => {
  await mf.dispose();
});

const actor: Principal = {
  id: "synthetic-human",
  kind: "human",
  verification: "server",
  capabilities: ["interpretation.propose", "interpretation.accept"],
};
const now = "2098-06-01T00:00:00.000Z";
let sequence = 0;
const resolver: IdentityResolver = (input) => ({
  account: {
    key: [input.sourceAccount],
    label: "synthetic",
    role: input.sourceId === "smbc-bank" ? "deposit" : "card-statement",
    status: "provider-local",
    reason: "test",
  },
  instruments: [],
  issues: [],
});

/** Reads as the rule does: the whole store. */
const GRANT: Grant = {
  principal: CARD_SETTLEMENT_AUTO_ACTOR,
  scopes: { sources: "*", accounts: "*" },
  capabilities: ["records.read"],
  budget: { maxRows: 1000, maxProposalTargets: 1, maxExplainDepth: 6 },
};
const CARD = "vpass:card-001";
/** A card whose statement competes with one of `CARD`'s for the same debit. */
const OTHER = "vpass:card-002";
/** A card with a dozen statements, for the per-run cap. */
const MANY = "vpass:card-004";
/** A reference that names one account (unrecognised, so taken as it is). */
const BANK = "smbc-bank:synthetic";
const MONTHS = ["01", "02", "03", "04", "05", "06", "07", "08"] as const;

/** One card statement, under parse id `id`. */
async function seedStatement(
  id: number,
  card: string,
  period: string,
  total: number,
  due: string,
  namespace?: string,
) {
  await seedArtifact(
    env,
    id,
    "vpass",
    "synthetic",
    "synthetic-" + id,
    { id },
    true,
    undefined,
    namespace,
  );
  await db
    .prepare(
      "INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json) VALUES(?,?,'vpass-statement-page','1','2098-02-12','ok','[]')",
    )
    .bind(id, id)
    .run();
  await db
    .prepare(`INSERT INTO balance_observations(parse_run_id,source_account,metric,amount_minor,amount_text,amount_scale,instrument,as_of,raw_locator,extra_json)
 VALUES(?,?,'credit_statement_payment_amount',?,?,0,'JPY',?,?,?)`)
    .bind(
      id,
      card,
      total,
      String(total),
      period + "-01",
      "synthetic-" + period,
      JSON.stringify({
        _kogane: {
          period,
          paymentDate: due,
          snapshotSemantics: "provider-reported-monthly-payment-amount",
        },
      }),
    )
    .run();
  await identify(id, "vpass");
}

async function identify(parse: number, source: string) {
  await publishParse(db, parse);
  await identifyParse(
    db,
    {
      id: parse,
      artifact_id: parse,
      source_id: source,
      producer_id: "collector-r2-importer",
      fetch_run_id: parse,
    },
    resolver,
  );
}

/** One card statement and the debit that pays it, under parse ids `id` and `id + 100`. */
async function seedPair(
  id: number,
  card: string,
  period: string,
  total: number,
  due: string,
  namespace?: string,
) {
  await seedStatement(id, card, period, total, due, namespace);
  const debit = id + 100;
  await seedArtifact(env, debit, "smbc-bank", "synthetic", "synthetic-" + debit, { id: debit });
  await db
    .prepare(
      "INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json) VALUES(?,?,'smbc-direct-transactions','1','2098-02-12','ok','[]')",
    )
    .bind(debit, debit)
    .run();
  await db
    .prepare(`INSERT INTO transaction_observations(parse_run_id,source_account,external_id,status,amount_minor,amount_text,amount_scale,currency,counterparty,as_of,raw_locator,extra_json)
  VALUES(?,?,?,'posted',?,?,0,'JPY','synthetic',?,?,?)`)
    .bind(
      debit,
      BANK,
      "dd-" + id,
      -total,
      "-" + total,
      due + "T00:00:00+09:00",
      "synthetic-dd-" + id,
      JSON.stringify({
        id: "dd-" + id,
        _kogane: {
          direction: "outflow",
          amountSignSource: "direction",
          identityOrigin: "provider-id",
        },
      }),
    )
    .run();
  await identify(debit, "smbc-bank");
}

/** `CARD`'s statement of 2098-`month`, its total and due date distinct per month. */
const seedMonth = (month: (typeof MONTHS)[number]) =>
  seedPair(900 + Number(month), CARD, `2098-${month}`, 5000 + Number(month), `2098-${month}-26`);

async function seed() {
  // January and February exist before any setting.
  await seedMonth("01");
  await seedMonth("02");
}

async function command(kind: ChangeKind, payload: unknown) {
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
  const result = await commit(store, {
    operationId: "settlement-auto-op-" + ++sequence,
    principal: actor,
    planId: planned.plan.planId,
    approvalId: approval.approval.approvalId,
    planners: changeMutationPlanners(db),
    now,
  });
  if (!result.ok) throw new Error(kind + " " + JSON.stringify(result));
}

async function accountOf(sourceAccount: string): Promise<string> {
  const row = await db
    .prepare(
      "SELECT m.account_id FROM current_account_mappings m JOIN source_accounts s ON s.id=m.source_account_id WHERE json_extract(s.reference_json,'$[0]')=? LIMIT 1",
    )
    .bind(sourceAccount)
    .first<{ account_id: string }>();
  if (!row) throw new Error("no mapping for " + sourceAccount);
  return row.account_id;
}

/** Sweeps until a pass ends (a sweep tick reads one page of statements). */
async function sweep() {
  for (let tick = 0; tick < 5; tick++) await cardSettlementSweep(db);
}

/** The newest candidate of `card`'s statement of `period`. */
async function candidateOf(card: string, period: string): Promise<string> {
  const row = await db
    .prepare(
      "SELECT id FROM card_settlement_candidates WHERE json_extract(facts_json,'$.statement.sourceAccount')=? AND json_extract(facts_json,'$.statement.period')=? ORDER BY created_at DESC,id DESC LIMIT 1",
    )
    .bind(card, period)
    .first<{ id: string }>();
  return row!.id;
}

/** Each statement of `card` by period, with the status and decider of its newest decision. */
async function decided(card: string) {
  const rows = await db
    .prepare(`SELECT json_extract(c.facts_json,'$.statement.period') AS period,c.status,r.actor_id,r.method
 FROM card_settlement_reviews c LEFT JOIN decision_revisions r ON r.id=c.decision_revision_id
 WHERE json_extract(c.facts_json,'$.statement.sourceAccount')=? AND c.status<>'proposed'
 ORDER BY period`)
    .bind(card)
    .all<{ period: string; status: string; actor_id: string; method: string }>();
  return rows.results.map((row) => [row.period, row.status, row.method] as const);
}

const lane = (database: D1Database = db) => cardSettlementAutoLane(database, now);
const zero: CardSettlementAutoResult = {
  assessed: 0,
  wouldAccept: 0,
  accepted: 0,
  withdrawn: 0,
  refused: 0,
  truncated: 0,
};
const cursorRow = () => db.prepare(CARD_SETTLEMENT_AUTO_CURSOR_SQL).first();
const marksRow = () => db.prepare(CARD_SETTLEMENT_AUTO_MARKS_SQL).first();

let settingId = "";

test("before a setting it accepts nothing, and with nothing new it reads only its marks", async () => {
  await sweep();
  expect(await lane()).toEqual(zero);
  // The first run read everything and moved the cursor to the marks.
  expect(await cursorRow()).toEqual(await marksRow());
  expect(await lane()).toEqual(zero);
}, 60000);

test("it waits for a clean sweep pass, then accepts each covered statement as a rule decision with no operation", async () => {
  await command("card-debit-account.record", {
    cardAccountId: await accountOf(CARD),
    bankAccountId: await accountOf(BANK),
    validFrom: "2098-01-01",
    validTo: null,
    reason: "synthetic",
  });
  settingId = (await db
    .prepare("SELECT setting_id FROM card_debit_account_settings")
    .first<{ setting_id: string }>())!.setting_id;
  // The record moved the CORE revision: the sweep has not passed since.
  const cursor = await cursorRow();
  expect(await lane()).toEqual(zero);
  expect(await cursorRow()).toEqual(cursor);
  await sweep();
  const result = await lane();
  expect(result).toMatchObject({ assessed: 2, wouldAccept: 2, accepted: 2, refused: 0 });
  expect(await decided(CARD)).toEqual([
    ["2098-01", "accepted", "rule"],
    ["2098-02", "accepted", "rule"],
  ]);
  const january = await candidateOf(CARD, "2098-01");
  const row = await db
    .prepare(`SELECT r.actor_id,r.method,r.reason,d.settlement_id,r.operation_id
 FROM card_settlement_reviews d JOIN decision_revisions r ON r.id=d.decision_revision_id WHERE d.id=?`)
    .bind(january)
    .first<{
      actor_id: string;
      method: string;
      reason: string;
      settlement_id: string;
      operation_id: string | null;
    }>();
  expect(row).toMatchObject({
    actor_id: CARD_SETTLEMENT_AUTO_ACTOR,
    method: "rule",
    operation_id: null,
  });
  expect(row!.reason).toContain(settingId);
  expect(row!.reason.startsWith(CARD_SETTLEMENT_AUTO_POLICY + ":")).toBe(true);
  // The allocation is current, and its commit row is the rule's own, with no operation.
  expect(
    await db
      .prepare("SELECT count(*) AS n FROM current_card_settlement_allocations WHERE id=?")
      .bind(row!.settlement_id)
      .first(),
  ).toEqual({ n: 1 });
  const commits = await db
    .prepare(
      "SELECT kind,operation_id,length(payload_digest) AS digest FROM economic_commit_log WHERE principal=? ORDER BY commit_seq",
    )
    .bind(CARD_SETTLEMENT_AUTO_ACTOR)
    .all();
  expect(commits.results).toEqual([
    { kind: "card-settlement.accept", operation_id: null, digest: 64 },
    { kind: "card-settlement.accept", operation_id: null, digest: 64 },
  ]);
}, 60000);

test("a later run reads only the statements something touched", async () => {
  // Its own decisions moved the CORE revision: it waits for the sweep's next pass.
  expect(await lane()).toEqual(zero);
  await sweep();
  // Its own decisions touched January and February: both settled now.
  expect(await lane()).toMatchObject({ assessed: 2, accepted: 0 });
  expect(await lane()).toEqual(zero);
  await seedMonth("03");
  await seedMonth("04");
  await sweep();
  // A person accepts April before the rule runs (a `manual` decision).
  await command("card-settlement.accept", {
    proposalId: await candidateOf(CARD, "2098-04"),
    reason: "synthetic",
  });
  await sweep();
  // March and April only: the settled January and February are not read again.
  expect(await lane()).toMatchObject({ assessed: 2, wouldAccept: 1, accepted: 1 });
  expect(await decided(CARD)).toEqual([
    ["2098-01", "accepted", "rule"],
    ["2098-02", "accepted", "rule"],
    ["2098-03", "accepted", "rule"],
    ["2098-04", "accepted", "manual"],
  ]);
}, 60000);

test("a decision refused because an input moved after the read is tried again on the next run", async () => {
  await sweep();
  await lane();
  await seedMonth("05");
  await sweep();
  // June is captured and proposed between the read and the write.
  let interleaved = false;
  const racing = new Proxy(db, {
    get(target, property) {
      if (property === "batch")
        return async (statements: D1PreparedStatement[]) => {
          if (!interleaved) {
            interleaved = true;
            await seedMonth("06");
            await sweep();
          }
          return target.batch(statements);
        };
      const value = Reflect.get(target, property) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const cursor = await cursorRow();
  expect(await lane(racing)).toMatchObject({ wouldAccept: 1, accepted: 0, refused: 1 });
  expect(interleaved).toBe(true);
  // The cursor stayed: the next run reads May again, with June.
  expect(await cursorRow()).toEqual(cursor);
  await sweep();
  expect(await lane()).toMatchObject({ assessed: 2, accepted: 2, refused: 0 });
  expect((await decided(CARD)).map(([period, status]) => [period, status])).toContainEqual([
    "2098-06",
    "accepted",
  ]);
}, 60000);

test(`it accepts at most ${CARD_SETTLEMENT_AUTO_ACCEPTS_PER_RUN} statements a run and keeps its cursor for the rest`, async () => {
  for (let month = 1; month <= 12; month++) {
    const period = `2098-${String(month).padStart(2, "0")}`;
    await seedPair(2000 + month, MANY, period, 7000 + month, `${period}-27`);
  }
  await command("card-debit-account.record", {
    cardAccountId: await accountOf(MANY),
    bankAccountId: await accountOf(BANK),
    validFrom: "2098-01-01",
    validTo: null,
    reason: "synthetic",
  });
  await sweep();
  const cursor = await cursorRow();
  const first = await lane();
  expect(first).toMatchObject({ wouldAccept: 12, accepted: CARD_SETTLEMENT_AUTO_ACCEPTS_PER_RUN });
  expect(await cursorRow()).toEqual(cursor);
  await sweep();
  expect(await lane()).toMatchObject({ wouldAccept: 2, accepted: 2 });
  expect((await decided(MANY)).length).toBe(12);
}, 60000);

test("withdrawing the setting withdraws the rule's own acceptances of that card, never a person's", async () => {
  await command("card-debit-account.withdraw", { settingId, reason: "synthetic: wrong account" });
  await sweep();
  const result = await lane();
  // January, February, March, May and June were the rule's; April is a person's.
  expect(result).toMatchObject({ withdrawn: 5, accepted: 0, refused: 0 });
  expect(await decided(CARD)).toEqual([
    ["2098-01", "withdrawn", "rule"],
    ["2098-02", "withdrawn", "rule"],
    ["2098-03", "withdrawn", "rule"],
    ["2098-04", "accepted", "manual"],
    ["2098-05", "withdrawn", "rule"],
    ["2098-06", "withdrawn", "rule"],
  ]);
  // The other card's setting is live: its acceptances stand.
  expect((await decided(MANY)).every(([, status]) => status === "accepted")).toBe(true);
  // No acceptance of the rule is left uncovered, the other card's included
  // (every setting's card read).
  const own = await db
    .prepare(CARD_SETTLEMENT_AUTO_OWN_SQL)
    .bind(0, Number.MAX_SAFE_INTEGER, CARD_SETTLEMENT_AUTO_ACTOR)
    .all();
  expect(own.results).toEqual([]);
  // A withdrawn candidate is never accepted again, even once a setting covers it again.
  await command("card-debit-account.record", {
    cardAccountId: await accountOf(CARD),
    bankAccountId: await accountOf(BANK),
    validFrom: "2098-01-01",
    validTo: null,
    reason: "synthetic",
  });
  await sweep();
  await lane();
  const january = await db
    .prepare("SELECT status FROM card_settlement_reviews WHERE id=?")
    .bind(await candidateOf(CARD, "2098-01"))
    .first();
  expect(january).toEqual({ status: "withdrawn" });
}, 60000);

test("a competitor's rejection reaches the statement through their shared debit", async () => {
  settingId = (await db
    .prepare(
      "SELECT setting_id FROM card_debit_account_settings WHERE action='record' ORDER BY rowid DESC LIMIT 1",
    )
    .first<{ setting_id: string }>())!.setting_id;
  // July of CARD, and OTHER's July of the same total and due date: one debit, two statements.
  await seedMonth("07");
  await seedStatement(3007, OTHER, "2098-07", 5007, "2098-07-26");
  await command("card-debit-account.record", {
    cardAccountId: await accountOf(OTHER),
    bankAccountId: await accountOf(BANK),
    validFrom: "2098-01-01",
    validTo: null,
    reason: "synthetic",
  });
  await sweep();
  expect(await lane()).toMatchObject({ wouldAccept: 0, accepted: 0 });
  await command("card-settlement.reject", {
    proposalId: await candidateOf(OTHER, "2098-07"),
    reason: "synthetic: another card's debit",
  });
  await sweep();
  // A read given only OTHER's key reads CARD's July through the debit and
  // counts it, but never accepts it: its own key was not read whole.
  const keyOf = async (card: string) =>
    (await db
      .prepare("SELECT statement_key FROM card_settlement_candidates WHERE id=?")
      .bind(await candidateOf(card, "2098-07"))
      .first<{ statement_key: string }>())!.statement_key;
  const partial = await assessCardSettingAutomation({
    grant: GRANT,
    sql: d1Executor(db),
    statementKeys: [await keyOf(OTHER)],
  });
  expect(partial).toMatchObject({ ok: true, acceptances: [] });
  if (!partial.ok) throw new Error("unreachable");
  expect(partial.review.totals.wouldAccept).toBe(1);
  // The rejection was a decision on OTHER's July: CARD's July shares its bank key.
  expect(await lane()).toMatchObject({ accepted: 1, refused: 0 });
  expect(await decided(CARD)).toContainEqual(["2098-07", "accepted", "rule"]);
}, 60000);

test("a setting ended between the read and the write stops the acceptance", async () => {
  await seedMonth("08");
  await sweep();
  let interleaved = false;
  const racing = new Proxy(db, {
    get(target, property) {
      if (property === "batch")
        return async (statements: D1PreparedStatement[]) => {
          if (!interleaved) {
            interleaved = true;
            // August is due 2098-08-26: the setting now ends before it.
            await command("card-debit-account.end", {
              settingId,
              validTo: "2098-07-31",
              reason: "synthetic: changed banks",
            });
          }
          return target.batch(statements);
        };
      const value = Reflect.get(target, property) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  expect(await lane(racing)).toMatchObject({ wouldAccept: 1, accepted: 0, refused: 1 });
  expect(interleaved).toBe(true);
  await sweep();
  // July is still covered and stays accepted; August is not covered.
  expect(await lane()).toMatchObject({ accepted: 0, withdrawn: 0 });
  const periods = (await decided(CARD)).map(([period]) => period);
  expect(periods).toContain("2098-07");
  expect(periods).not.toContain("2098-08");
}, 60000);

test("a statement captured under two keys is assessed whole: a touched key brings in the other keys of its source, card and month", async () => {
  // MANY's statement of 2099-01 under another session namespace (another
  // statement key), paired with its debit and rejected by a person.
  await seedPair(4001, MANY, "2099-01", 9100, "2099-01-27", "other-capture");
  await sweep();
  await command("card-settlement.reject", {
    proposalId: await candidateOf(MANY, "2099-01"),
    reason: "synthetic",
  });
  await sweep();
  expect(await lane()).toMatchObject({ accepted: 0 });
  // The same statement under the first key, revised, with its own debit.
  await seedPair(4002, MANY, "2099-01", 9200, "2099-01-27");
  await sweep();
  const rows = (
    await db
      .prepare(
        "SELECT rowid,statement_key,bank_key FROM card_settlement_candidates WHERE json_extract(facts_json,'$.statement.period')='2099-01' ORDER BY rowid",
      )
      .all<{ rowid: number; statement_key: string; bank_key: string }>()
  ).results;
  const keys = [...new Set(rows.map((row) => row.statement_key))].sort();
  expect(keys.length).toBe(2);
  // No debit links the two keys: the revised total pairs with its own debit only.
  const [older, newer] = [rows[0]!, rows.at(-1)!];
  expect(
    rows.filter((row) => row.bank_key === newer.bank_key).map((row) => row.statement_key),
  ).toEqual([newer.statement_key]);
  expect(newer.statement_key).not.toBe(older.statement_key);
  // Only the new key's candidate was added; the same source, card and month
  // bring the other key in, so the read groups the statement as a full read does.
  const touched = await db
    .prepare(CARD_SETTLEMENT_AUTO_TOUCHED_SQL)
    .bind(newer.rowid - 1, newer.rowid, 0, 0, 0, 0)
    .all<{ statement_key: string }>();
  expect(touched.results.map((row) => row.statement_key).sort()).toEqual(keys);
  // The older capture states another total, so it is stale and does not
  // compete: the rule accepts the revised statement's pair, as a full read would.
  const full = await assessCardSettingAutomation({ grant: GRANT, sql: d1Executor(db) });
  if (!full.ok) throw new Error(JSON.stringify(full));
  const expected = full.acceptances.filter((acceptance) => acceptance.dueDate === "2099-01-27");
  expect(expected.map((acceptance) => acceptance.proposalId)).toEqual([
    await candidateOf(MANY, "2099-01"),
  ]);
  expect(await lane()).toMatchObject({ accepted: 1, refused: 0 });
  expect(
    (await decided(MANY))
      .filter(([period]) => period === "2099-01")
      .map(([, status, method]) => `${status}:${method}`)
      .sort(),
  ).toEqual(["accepted:rule", "rejected:manual"]);
}, 60000);

test(`withdrawing a setting writes at most ${CARD_SETTLEMENT_AUTO_WITHDRAWALS_PER_RUN} withdrawals a run and keeps its cursor for the rest`, async () => {
  const many = await db
    .prepare(
      "SELECT setting_id FROM card_debit_account_settings WHERE card_account_id=? AND action='record'",
    )
    .bind(await accountOf(MANY))
    .first<{ setting_id: string }>();
  // The first two of the card's rule acceptances (the order the run reads
  // them in) are refused by a trigger: refused withdrawals do not count
  // toward the cap.
  const blocked = (
    await db
      .prepare(`SELECT c.id FROM card_settlement_reviews c JOIN decision_revisions r ON r.id=c.decision_revision_id
 WHERE json_extract(c.facts_json,'$.statement.sourceAccount')=? AND c.status='accepted' AND r.method='rule'
 ORDER BY c.id LIMIT 2`)
      .bind(MANY)
      .all<{ id: string }>()
  ).results.map((row) => row.id);
  expect(blocked.length).toBe(2);
  await db
    .prepare(`CREATE TRIGGER test_block_withdrawal BEFORE INSERT ON card_settlement_decisions
 WHEN NEW.status='withdrawn' AND NEW.proposal_id IN ('${blocked[0]}','${blocked[1]}')
 BEGIN SELECT RAISE(ABORT,'synthetic refusal'); END`)
    .run();
  try {
    await command("card-debit-account.withdraw", {
      settingId: many!.setting_id,
      reason: "synthetic: wrong account",
    });
    await sweep();
    const cursor = await cursorRow();
    expect(await lane()).toMatchObject({
      withdrawn: CARD_SETTLEMENT_AUTO_WITHDRAWALS_PER_RUN,
      refused: 2,
    });
    expect(await cursorRow()).toEqual(cursor);
    await sweep();
    // The last one is withdrawn; the refused two are read again and refused
    // again, and with nothing left to write the cursor moves.
    expect(await lane()).toMatchObject({ withdrawn: 1, refused: 2 });
    expect(await cursorRow()).not.toEqual(cursor);
  } finally {
    await db.prepare("DROP TRIGGER test_block_withdrawal").run();
  }
  // A person's rejection of the card stands; the refused two stay accepted
  // until something changes the card's settings again.
  const statuses = (await decided(MANY)).map(([, status, method]) => `${status}:${method}`);
  expect(statuses.filter((status) => status === "withdrawn:rule").length).toBe(11);
  expect(statuses.filter((status) => status === "accepted:rule").length).toBe(2);
  expect(statuses).toContain("rejected:manual");
}, 60000);

test("what a run reads is a keyed search: never a scan of the candidates, their decisions or the statement totals", () => {
  const sqlite = fullCoreDatabase();
  for (const sql of [
    CARD_SETTLEMENT_AUTO_TOUCHED_SQL,
    CARD_SETTLEMENT_AUTO_OWN_SQL,
    CARD_SETTING_AUTOMATION_SCOPED_CANDIDATES_SQL,
    CARD_SETTING_AUTOMATION_CANDIDATES_SQL,
    CARD_SETTING_AUTOMATION_READINESS_SQL,
  ]) {
    const plan = planOf(sqlite, sql);
    expect(tableScans(sqlite, sql, plan)).toEqual([]);
    // Nor a walk of one of their indexes: each is reached by a key.
    expect(plan.filter((step) => /^SCAN (b|c|d|e|n|r)\b(?! VIRTUAL)/u.test(step))).toEqual([]);
    // Every candidate seek uses more than the source column of the (source,
    // card account, month) index: a seek on the source alone reads them all.
    expect(
      plan.filter((step) =>
        /card_settlement_candidates_statement_period \(<expr>=\?\)/u.test(step),
      ),
    ).toEqual([]);
  }
}, 60000);
