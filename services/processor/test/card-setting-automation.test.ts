// What automatic settlement would do under the owner's debit-account settings
// (packages/application/src/query/card-setting-automation.ts, ADR 0139's
// shadow amendment, docs/card-settlements.md, Shadow counts) on the complete
// CORE schema: nothing is counted before a setting; a card statement outside
// every live setting is not covered; a covered one is blocked while its card
// and bank account have no recorded owner, while its debit also matches
// another card's statement, and while its debit's reference names a scope no
// connection review lists; once the competitor is rejected the statement would
// be accepted, by the newest candidate of its pair; the candidate set is
// complete only after a clean sweep pass at the newest card information
// reading; the read writes nothing and is graded before it reads. Every value
// is synthetic.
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
  CARD_SETTING_AUTOMATION_READINESS_SLICE,
  CARD_SETTING_AUTOMATION_READINESS_SQL,
  reviewCardSettingAutomation,
  type SettingAutomationCard,
} from "../../../packages/application/src/query/card-setting-automation.ts";
import { validCardSettingAutomation } from "../../../packages/observation-shared/src/card-setting-automation-contract.ts";
import { d1Executor } from "../../../packages/read-model/src/d1.ts";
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

const WHOLE: Grant = {
  principal: "synthetic-reader",
  scopes: { sources: "*", accounts: "*" },
  capabilities: ["records.read"],
  budget: { maxRows: 1000, maxProposalTargets: 1, maxExplainDepth: 6 },
};
const actor: Principal = {
  id: "synthetic-human",
  kind: "human",
  verification: "server",
  capabilities: ["interpretation.propose", "interpretation.accept"],
};
const now = "2098-03-01T00:00:00.000Z";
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

const MYJCB = "myjcb:synthetic:root";
/** A reference that names one account (unrecognised, so taken as it is). */
const BANK = "smbc-bank:synthetic";
/** SMBC's scope reference: which account it means needs the login's review. */
const YEN = "smbc-bank:ordinary-yen";
/** Statement parses: [parse id, source, parser, card, period, total, due date]. */
const STATEMENTS: [number, string, string, string, string, string, string][] = [
  [901, "vpass", "vpass-statement-page", "vpass:card-001", "2098-01", "5000", "2098-01-27"],
  [902, "vpass", "vpass-statement-page", "vpass:card-001", "2098-02", "6000", "2098-02-26"],
  // Another card's statement of the same total and due date: it competes for the debit.
  [903, "vpass", "vpass-statement-page", "vpass:card-002", "2098-01", "5000", "2098-01-27"],
  [904, "myjcb", "myjcb-credit-statement-total", MYJCB, "2098-01", "3000", "2098-01-10"],
];
/** SMBC debits: [source account, provider id, magnitude, debit date]. */
const DEBITS: [string, string, string, string][] = [
  [BANK, "dd-1", "5000", "2098-01-27"],
  [BANK, "dd-2", "6000", "2098-02-26"],
  [YEN, "dd-3", "3000", "2098-01-10"],
];

async function seedStatement([
  id,
  source,
  parser,
  card,
  period,
  total,
  due,
]: (typeof STATEMENTS)[number]) {
  await seedArtifact(env, id, source, "synthetic", "synthetic-" + id, { id });
  await db
    .prepare(
      "INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json) VALUES(?,?,?,'1','2098-02-12','ok','[]')",
    )
    .bind(id, id, parser)
    .run();
  await db
    .prepare(`INSERT INTO balance_observations(parse_run_id,source_account,metric,amount_minor,amount_text,amount_scale,instrument,as_of,raw_locator,extra_json)
 VALUES(?,?,'credit_statement_payment_amount',?,?,0,'JPY',?,?,?)`)
    .bind(
      id,
      card,
      Number(total),
      total,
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
}

async function seed() {
  for (const statement of STATEMENTS) await seedStatement(statement);
  await seedArtifact(env, 920, "smbc-bank", "synthetic", "synthetic-920", { id: 920 });
  await db
    .prepare(
      "INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json) VALUES(920,920,'smbc-direct-transactions','1','2098-02-12','ok','[]')",
    )
    .run();
  for (const [account, providerId, amount, date] of DEBITS)
    await db
      .prepare(`INSERT INTO transaction_observations(parse_run_id,source_account,external_id,status,amount_minor,amount_text,amount_scale,currency,counterparty,as_of,raw_locator,extra_json)
  VALUES(920,?,?,'posted',?,?,0,'JPY','synthetic',?,?,?)`)
      .bind(
        account,
        providerId,
        -Number(amount),
        "-" + amount,
        date + "T00:00:00+09:00",
        "synthetic-" + providerId,
        JSON.stringify({
          id: providerId,
          _kogane: {
            direction: "outflow",
            amountSignSource: "direction",
            identityOrigin: "provider-id",
          },
        }),
      )
      .run();
  for (const [id, source] of [
    ...STATEMENTS.map(([parse, statementSource]) => [parse, statementSource] as const),
    [920, "smbc-bank"] as const,
  ]) {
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
    operationId: "setting-automation-op-" + ++sequence,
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

/** The newest candidate of `card`'s January statement and a debit of `bank`. */
async function newestCandidate(card: string, bank: string): Promise<string> {
  const row = await db
    .prepare(
      "SELECT id FROM card_settlement_candidates WHERE json_extract(facts_json,'$.statement.sourceAccount')=? AND json_extract(facts_json,'$.statement.period')='2098-01' AND json_extract(facts_json,'$.bankDebit.sourceAccount')=? ORDER BY created_at DESC,id DESC LIMIT 1",
    )
    .bind(card, bank)
    .first<{ id: string }>();
  return row!.id;
}

/** The candidates each readiness read of the last `shadow()` named. */
let readinessReads: string[][] = [];

async function shadow(grant: Grant = WHOLE) {
  const store = d1Executor(db);
  readinessReads = [];
  const sql = {
    all: <T>(text: string, args: readonly unknown[]) => {
      if (text === CARD_SETTING_AUTOMATION_READINESS_SQL)
        readinessReads.push(JSON.parse(args[0] as string) as string[]);
      return store.all<T>(text, args);
    },
    first: <T>(text: string, args: readonly unknown[]) => store.first<T>(text, args),
  };
  const outcome = await reviewCardSettingAutomation({ grant, sql });
  if (!outcome.ok) throw new Error(JSON.stringify(outcome.error));
  // Readiness is read in slices, each candidate at most once.
  const read = readinessReads.flat();
  expect(readinessReads.every((ids) => ids.length <= CARD_SETTING_AUTOMATION_READINESS_SLICE)).toBe(
    true,
  );
  expect(new Set(read).size).toBe(read.length);
  // The same answer as reading every candidate's readiness.
  const every = await reviewCardSettingAutomation({ grant, sql: store, readiness: "every" });
  expect(every).toEqual(outcome);
  // Every answer is in the page's wire shape, its counts adding up.
  expect(validCardSettingAutomation(JSON.parse(JSON.stringify(outcome.review)))).toBe(true);
  return outcome.review;
}
const bySource = (cards: readonly SettingAutomationCard[]) =>
  new Map(cards.map((card) => [card.sourceAccount, card]));
const blockers = (card: SettingAutomationCard) =>
  Object.entries(card.blockers)
    .filter(([, count]) => count > 0)
    .map(([code]) => code);

/** Rows of every table, a column per table (a sum of 100 terms is too deep for SQLite). */
async function tableRowCount(): Promise<number> {
  const tables = (
    await db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
      )
      .all<{ name: string }>()
  ).results;
  let total = 0;
  for (let n = 0; n < tables.length; n += 100) {
    const row = await db
      .prepare(
        "SELECT " +
          tables
            .slice(n, n + 100)
            .map(({ name }, column) => `(SELECT count(*) FROM "${name}") AS c${column}`)
            .join(),
      )
      .first<Record<string, number>>();
    for (const count of Object.values(row!)) total += count;
  }
  return total;
}

test("nothing is counted before the owner records a setting", async () => {
  await sweep();
  const read = await shadow();
  expect(read.schemaVersion).toBe("kogane-card-setting-automation-shadow-v1");
  expect(read.manifest).toMatchObject({
    policy: "card-setting-automation-shadow-v2",
    mode: "shadow",
  });
  expect(read.cards).toEqual([]);
  expect(read.totals).toMatchObject({ statements: 0, assessed: 0, wouldAccept: 0 });
});

test("a covered statement is blocked without owners before the next sweep, with a competing statement and with an unreviewed scope reference", async () => {
  // card-001's setting covers January only: February is not covered.
  await command("card-debit-account.record", {
    cardAccountId: await accountOf("vpass:card-001"),
    bankAccountId: await accountOf(BANK),
    validFrom: "2098-01-01",
    validTo: "2098-01-31",
    reason: "synthetic",
  });
  await command("card-debit-account.record", {
    cardAccountId: await accountOf(MYJCB),
    bankAccountId: await accountOf(YEN),
    validFrom: "2098-01-01",
    validTo: null,
    reason: "synthetic",
  });
  const before = await tableRowCount();
  const read = await shadow();
  expect(await tableRowCount()).toBe(before);
  expect(read.candidatesTruncated).toBe(false);
  expect(read.settingsTruncated).toBe(false);
  const cards = bySource(read.cards);
  const vpass = cards.get("vpass:card-001")!;
  expect(vpass).toMatchObject({
    sourceId: "vpass",
    liveSettings: 1,
    statements: 2,
    settled: 0,
    notCovered: 1,
    assessed: 1,
    wouldAccept: 0,
    blocked: 1,
    wouldAcceptProposalIds: [],
  });
  expect(blockers(vpass)).toEqual(["ownership_not_established", "debit_has_multiple_statements"]);
  const myjcb = cards.get(MYJCB)!;
  expect(myjcb).toMatchObject({ assessed: 1, blocked: 1 });
  expect(blockers(myjcb)).toEqual(["ownership_not_established", "bank_account_review_missing"]);
  expect(read.totals).toMatchObject({ statements: 3, notCovered: 1, assessed: 2, blocked: 2 });
  expect(read.totals.blockers.ownership_not_established).toBe(2);
});

test("after the next sweep the settings' owner defaults hold, and with the competitor rejected the statement would be accepted by its newest candidate", async () => {
  // Each record applied the owner default (ADR 0082) to its card and bank
  // account; the candidates proposed before it carry no owner until the sweep.
  const defaults = await db
    .prepare(
      "SELECT kind,to_ref,json_extract(evidence_refs_json,'$[0]') AS setting FROM entity_relations WHERE kind IN ('liable_party','beneficial_owner') ORDER BY kind,from_ref",
    )
    .all<{ kind: string; to_ref: string; setting: string }>();
  expect(defaults.results.map((row) => row.kind)).toEqual([
    "beneficial_owner",
    "beneficial_owner",
    "liable_party",
    "liable_party",
  ]);
  expect(defaults.results.every((row) => row.to_ref === "party:owner")).toBe(true);
  expect(
    defaults.results.every((row) => row.setting.startsWith("card-debit-account-setting:")),
  ).toBe(true);
  await sweep();
  let cards = bySource((await shadow()).cards);
  // card-002 still matches the same debit.
  expect(blockers(cards.get("vpass:card-001")!)).toEqual(["debit_has_multiple_statements"]);
  expect(blockers(cards.get(MYJCB)!)).toEqual(["bank_account_review_missing"]);
  await command("card-settlement.reject", {
    proposalId: await newestCandidate("vpass:card-002", BANK),
    reason: "synthetic: another card's debit",
  });
  cards = bySource((await shadow()).cards);
  const vpass = cards.get("vpass:card-001")!;
  expect(vpass).toMatchObject({ assessed: 1, wouldAccept: 1, blocked: 0 });
  expect(vpass.wouldAcceptProposalIds).toEqual([await newestCandidate("vpass:card-001", BANK)]);
});

test("a rejected pair blocks its own statement as a prior decision", async () => {
  await command("card-settlement.reject", {
    proposalId: await newestCandidate("vpass:card-001", BANK),
    reason: "synthetic: not this payment",
  });
  const vpass = bySource((await shadow()).cards).get("vpass:card-001")!;
  // The older candidate of the same pair stands, and the pair's rejection blocks it.
  expect(vpass).toMatchObject({ wouldAccept: 0, blocked: 1 });
  expect(blockers(vpass)).toContain("prior_decision");
});

test("readiness is read for each pair's newest undecided candidate, not for every capture of it", async () => {
  const candidates = await db
    .prepare("SELECT count(*) AS n FROM card_settlement_candidates")
    .first<{ n: number }>();
  const read = await shadow();
  const named = new Set(readinessReads.flat());
  // card-001's January pair has two candidates (captures of the same facts):
  // only the newest undecided one, the older one the rejection left, is read.
  expect(named.has(await newestCandidate("vpass:card-001", BANK))).toBe(false);
  expect(named.size).toBeLessThan(candidates!.n);
  expect(read.totals.assessed).toBeGreaterThan(0);
});

test("the candidate set is complete only after a clean pass at the current revision and the newest card information reading", async () => {
  await sweep();
  expect((await shadow()).candidateSetComplete).toBe(true);
  const gate = "SELECT clean_policy FROM processor_sweep_passes WHERE sweep='card_settlement'";
  const pass = await db.prepare(gate).first<{ clean_policy: string }>();
  expect(pass!.clean_policy).toMatch(/@\d+$/u);
  // A pass that ended before the newest card information reading (an older mark).
  await db
    .prepare("UPDATE processor_sweep_passes SET clean_policy=? WHERE sweep='card_settlement'")
    .bind(pass!.clean_policy.replace(/@\d+$/u, "@-1"))
    .run();
  expect((await shadow()).candidateSetComplete).toBe(false);
  await sweep();
  expect((await shadow()).candidateSetComplete).toBe(true);
});

test("a grant without records.read or the whole store is refused before anything is read", async () => {
  const listed = await reviewCardSettingAutomation({
    grant: { ...WHOLE, scopes: { sources: ["vpass"], accounts: "*" } },
    sql: d1Executor(db),
  });
  expect(listed.ok).toBe(false);
  const small = await reviewCardSettingAutomation({
    grant: { ...WHOLE, budget: { ...WHOLE.budget, maxRows: 10 } },
    sql: d1Executor(db),
  });
  expect(small).toMatchObject({ ok: false, error: { code: "budget_exceeded" } });
});
