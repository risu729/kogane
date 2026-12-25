// The second evidence of rule `own-transfer-auto-v1`
// (services/processor/src/own-transfer-holder.ts, ADR 0154 amendment): an SMBC
// row and an SBI Shinsei row that name one account holder, on the complete CORE
// schema. A pair is adopted only when it is the only debit and credit of its
// day, amount, holder and route, only once every account was captured on a
// later day, and only for a holder seen in both directions. Every value is
// synthetic.
import { afterAll, beforeAll, expect } from "bun:test";
import {
  approve,
  commit,
  createPlan,
  d1CommandStore,
  type ChangeKind,
  type Principal,
} from "../../../packages/application/src/index.ts";
import { OWN_TRANSFER_AUTO_ACTOR } from "../../../packages/domain/src/own-transfer-proposals.ts";
import { fullCoreDatabase } from "../../../packages/storage-d1/test/sqlite.ts";
import { planOf, tableScans } from "../../../packages/storage-d1/test/plan-check.ts";
import { changeMutationPlanners } from "../src/change-commands.ts";
import { identifyParse, type IdentityResolver } from "../src/identity-store.ts";
import {
  OWN_TRANSFER_HOLDER_WALK_SQL,
  ownTransferAutoLane,
  type OwnTransferAutoResult,
} from "../src/own-transfer-auto.ts";
import {
  HOLDER_COMPLETE_RUN_SQL,
  HOLDER_RECENT_DAYS,
  HOLDER_TOUCHED_SQL,
} from "../src/own-transfer-holder.ts";
import { publishParse, seedArtifact, startPipeline } from "./harness.ts";
import { settledTest } from "./support/settle.ts";

const { mf, env } = await startPipeline();
const db = env.DB;
const test = settledTest();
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

/** Synthetic holders, as banks print them: halfwidth kana, one space. */
const HOLDER = "\uff83\uff7d\uff84 \uff80\uff9b\uff73";
const OTHER = "\uff83\uff7d\uff84 \uff8a\uff85\uff7a";
const TEXT = {
  REB: "\u632f\u8fbc\u30fb\u632f\u66ff:",
  RCE: "\u3053\u3068\u3089 ",
  RAH: "\u3053\u3068\u3089 ",
  PC: "\u30d1\u30bd\u30b3\u30f3\u632f\u8fbc ",
  CT: "CT ",
  IN: "\u632f\u8fbc\u3000",
} as const;

interface Row {
  ref: number;
  text: keyof typeof TEXT;
  amount: string;
  day: string;
  holder?: string;
  currency?: string;
  /** The whole text, in place of the bank's and the holder's. */
  description?: string;
}
/** How a capture differs from a published one of the bank's own collector. */
interface Capture {
  at?: string;
  account?: string;
  producer?: string;
  unpublished?: boolean;
  /** The run also failed to read something, for example another account. */
  partial?: boolean;
}
const BANKS = {
  shinsei: {
    source: "sbi-shinsei-bank",
    account: "sbi-shinsei:000000000000001",
    dataset: "savings-activity",
    parser: "sbi-shinsei-savings-activity",
    producer: "collector-sbi-shinsei",
  },
  smbc: {
    source: "smbc-bank",
    account: "smbc-bank:synthetic-1",
    dataset: "transactions-normalized",
    parser: "smbc-direct-transactions",
    producer: "collector-smbc-direct",
  },
} as const;
const reference = (value: number) => String(value).padStart(10, "0");
let parse = 1000;
const SECOND = "sbi-shinsei:000000000000002";

/** One identified capture of a bank's rows; by default published and by its own collector. */
async function capture(
  bank: keyof typeof BANKS,
  rows: readonly Row[],
  { at = "2098-05-31T00:00:00.000Z", ...other }: Capture = {},
) {
  const id = ++parse;
  const { source, dataset, parser } = BANKS[bank];
  const { account, producer } = { ...BANKS[bank], ...other };
  await seedArtifact(
    env,
    id,
    source,
    dataset,
    `synthetic-${id}`,
    { id },
    true,
    Date.parse(at),
    undefined,
    producer,
  );
  await db.batch([
    db
      .prepare(
        "INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json) VALUES(?,?,?,'0.1.0','2098-05-31','ok','[]')",
      )
      .bind(id, id, parser),
    ...rows.map((row, index) =>
      db
        .prepare(
          `INSERT INTO transaction_observations(parse_run_id,source_account,external_id,amount_text,amount_scale,currency,description,as_of,raw_locator,extra_json)
 VALUES(?,?,?,?,0,?,?,?,?,?)`,
        )
        .bind(
          id,
          account,
          reference(row.ref),
          row.amount,
          row.currency ?? "JPY",
          row.description ?? TEXT[row.text] + (row.holder ?? HOLDER),
          bank === "smbc" ? `${row.day}T00:00:00+09:00` : row.day,
          `synthetic-${index}`,
          JSON.stringify(
            bank === "smbc"
              ? { id: reference(row.ref), _kogane: { identityOrigin: "provider-id" } }
              : {
                  txnReferenceNo: reference(row.ref),
                  tradeTypeCode: row.text,
                  _kogane: { identityOrigin: "provider-id" },
                },
          ),
        ),
    ),
  ]);
  if (other.partial === true)
    await db
      .prepare("UPDATE fetch_run_reports SET normalized_outcome='partial' WHERE fetch_run_id=?")
      .bind(id)
      .run();
  if (other.unpublished !== true) await publishParse(db, id);
  await identifyParse(
    db,
    { id, artifact_id: id, source_id: source, producer_id: producer, fetch_run_id: id },
    resolver,
  );
}

let sequence = 0;
/** Plans, approves and commits one reviewed command. */
async function command(kind: ChangeKind, payload: unknown): Promise<void> {
  const store = d1CommandStore(db);
  const planned = await createPlan(
    kind,
    payload,
    { actor, baseContextId: "identity-current-v1", now, ttlSeconds: 600 },
    store,
  );
  if (!planned.ok) throw new Error(JSON.stringify(planned));
  const { planId, planDigest } = planned.plan;
  const approval = await approve(store, {
    planId,
    planDigest,
    actor,
    scope: [],
    ttlSeconds: 600,
    now,
  });
  if (!approval.ok) throw new Error(JSON.stringify(approval));
  const result = await commit(store, {
    operationId: `own-transfer-holder-op-${++sequence}`,
    principal: actor,
    planId,
    approvalId: approval.approval.approvalId,
    planners: changeMutationPlanners(db),
    now,
  });
  if (!result.ok) throw new Error(JSON.stringify(result));
}

async function own(account: string): Promise<string> {
  const { account_id } = (await db
    .prepare(
      "SELECT m.account_id FROM current_account_mappings m JOIN source_accounts s ON s.id=m.source_account_id WHERE json_extract(s.reference_json,'$[0]')=? LIMIT 1",
    )
    .bind(account)
    .first<{ account_id: string }>())!;
  await command("relation.accept", {
    relationKind: "beneficial_owner",
    fromRef: `account:${account_id}`,
    toRef: "party:owner",
    validFrom: null,
    validTo: null,
    evidenceRefs: ["synthetic-proof"],
    reason: "synthetic",
  });
  return account_id;
}

/** Takes back the transfer whose debit has this reference. */
async function withdraw(debit: number): Promise<void> {
  const { event_id, decision_revision_id } = (await db
    .prepare(
      "SELECT r.event_id,r.decision_revision_id FROM economic_claims c JOIN economic_event_revisions r ON r.event_id=c.event_id WHERE json_extract(c.consumption_key,'$[4]')=?",
    )
    .bind(reference(debit))
    .first<{ event_id: string; decision_revision_id: string }>())!;
  await command("economic-event.withdraw", {
    family: "bank-movement",
    eventId: event_id,
    revision: 1,
    decisionRevisionId: decision_revision_id,
    reason: "synthetic: not a transfer",
  });
}

const lane = (at = now) => ownTransferAutoLane(db, at);
const zero: OwnTransferAutoResult = { read: 0, pairs: 0, adopted: 0, refused: 0, skipped: {} };
/** The transfers still in force, as `debit reference > credit reference`. */
async function transfers(): Promise<string[]> {
  const { results } = await db
    .prepare(
      `SELECT (SELECT json_extract(c.consumption_key,'$[4]') FROM economic_claims c JOIN transaction_observations t ON t.id=c.observation_id WHERE c.event_id=r.event_id AND t.amount_text LIKE '-%') AS debit,
 (SELECT json_extract(c.consumption_key,'$[4]') FROM economic_claims c JOIN transaction_observations t ON t.id=c.observation_id WHERE c.event_id=r.event_id AND t.amount_text NOT LIKE '-%') AS credit
 FROM economic_event_revisions r WHERE r.superseded_by IS NULL AND r.state='credited' ORDER BY debit`,
    )
    .all<{ debit: string; credit: string }>();
  return results.map((row) => `${Number(row.debit)} > ${Number(row.credit)}`);
}
/** Reads every stored row again, as a new release does, and takes only the new skips. */
const again = async () => {
  await db.prepare("UPDATE own_transfer_auto_cursor SET reads=''").run();
  return lane();
};

const OLD = "2098-02-10";
const RECENT = "2098-05-20";
let accounts: Record<keyof typeof BANKS, string>;

beforeAll(async () => {
  await capture("smbc", [{ ref: 1, text: "CT", amount: "-1000", day: OLD }]);
  await capture("shinsei", [{ ref: 2, text: "RCE", amount: "1000.00", day: OLD }]);
  accounts = { smbc: await own(BANKS.smbc.account), shinsei: await own(BANKS.shinsei.account) };
}, 60000);

test("a holder seen in one direction only may be another person: nothing is adopted", async () => {
  expect(await lane()).toEqual({ ...zero, skipped: { holder_not_established: 1 } });
  // Another holder the other way does not establish this one.
  await capture("shinsei", [
    { ref: 5, text: "RAH", amount: "-1500", day: OLD, holder: OTHER },
    { ref: 6, text: "RAH", amount: "-1600", day: OLD },
  ]);
  await capture("smbc", [{ ref: 7, text: "CT", amount: "1500", day: OLD, holder: OTHER }]);
  expect(await lane()).toEqual({ ...zero, skipped: { holder_not_established: 2 } });
  expect(await transfers()).toEqual([]);
}, 60000);

test("seen in both directions, each unique pair becomes one transfer, dated by both rows' day", async () => {
  await capture("smbc", [{ ref: 8, text: "CT", amount: "1600", day: OLD }]);
  expect(await lane()).toEqual({
    ...zero,
    pairs: 2,
    adopted: 2,
    skipped: { holder_not_established: 1 },
  });
  expect(await transfers()).toEqual(["1 > 2", "6 > 8"]);
  const legs = await db
    .prepare(
      `SELECT l.subject_ref,l.unit_ref,l.coefficient,l.role FROM economic_legs l
 JOIN economic_claims c ON c.event_id=l.event_id WHERE json_extract(c.consumption_key,'$[4]')=? ORDER BY l.leg_index`,
    )
    .bind(reference(1))
    .all();
  expect(legs.results).toEqual([
    {
      subject_ref: `account:${accounts.smbc}`,
      unit_ref: "JPY",
      coefficient: "1000",
      role: "decrease",
    },
    {
      subject_ref: `account:${accounts.shinsei}`,
      unit_ref: "JPY",
      coefficient: "1000",
      role: "increase",
    },
  ]);
  const time = (await db
    .prepare("SELECT role,temporal_json FROM economic_event_times LIMIT 1")
    .first<{ role: string; temporal_json: string }>())!;
  expect([time.role, (JSON.parse(time.temporal_json) as { value: string }).value]).toEqual([
    "posting",
    OLD,
  ]);
  const proposal = (await db
    .prepare("SELECT policy_version,codes_json FROM own_transfer_proposals LIMIT 1")
    .first<{ policy_version: string; codes_json: string }>())!;
  expect(proposal.policy_version).toBe("own-transfer-holder-v1");
  expect(JSON.parse(proposal.codes_json)).toContain("counterpart_holder_equal");
  const decision = (await db
    .prepare("SELECT method,reason FROM decision_revisions WHERE actor_id=? LIMIT 1")
    .bind(OWN_TRANSFER_AUTO_ACTOR)
    .first<{ method: string; reason: string }>())!;
  expect(decision.method).toBe("rule");
  expect(decision.reason).toContain("name the same account holder");
  expect(decision.reason).not.toContain(HOLDER);
}, 60000);

test("another holder, amount, day, currency or route, or one bank alone, is no pair", async () => {
  await capture("smbc", [
    { ref: 11, text: "PC", amount: "-2000", day: RECENT, holder: OTHER },
    { ref: 13, text: "PC", amount: "-3000", day: RECENT },
    { ref: 15, text: "PC", amount: "-4000", day: RECENT },
    { ref: 17, text: "PC", amount: "-4500", day: RECENT },
    { ref: 23, text: "PC", amount: "-4700", day: RECENT },
    // Both sides at one bank.
    { ref: 19, text: "CT", amount: "-6000", day: RECENT },
    { ref: 20, text: "CT", amount: "6000", day: RECENT },
  ]);
  await capture("shinsei", [
    { ref: 12, text: "REB", amount: "2000", day: RECENT },
    { ref: 14, text: "REB", amount: "3001", day: RECENT },
    { ref: 16, text: "REB", amount: "4000", day: "2098-05-21" },
    { ref: 18, text: "REB", amount: "4500", day: RECENT, currency: "USD" },
    { ref: 24, text: "RCE", amount: "4700", day: RECENT },
  ]);
  expect(await lane()).toEqual({ ...zero, skipped: { holder_not_established: 1 } });
}, 60000);

test("more than one debit or credit that fits is left alone, a claimed one included", async () => {
  await capture("smbc", [
    // One debit, two credits.
    { ref: 25, text: "PC", amount: "-5000", day: RECENT },
    // Two debits, one credit.
    { ref: 28, text: "PC", amount: "-5100", day: RECENT },
    { ref: 29, text: "PC", amount: "-5100", day: RECENT },
    // The second credit is the bank's own.
    { ref: 35, text: "PC", amount: "-5200", day: RECENT },
    { ref: 36, text: "IN", amount: "5200", day: RECENT },
    // The pair 1 > 2 is already recorded.
    { ref: 38, text: "CT", amount: "-1000", day: OLD },
  ]);
  await capture("shinsei", [
    { ref: 26, text: "REB", amount: "5000", day: RECENT },
    { ref: 27, text: "REB", amount: "5000", day: RECENT },
    { ref: 30, text: "REB", amount: "5100", day: RECENT },
    { ref: 37, text: "REB", amount: "5200", day: RECENT },
  ]);
  expect(await lane()).toMatchObject({
    pairs: 0,
    adopted: 0,
    skipped: { candidate_not_unique: 4 },
  });
  expect(await transfers()).toEqual(["1 > 2", "6 > 8"]);
}, 60000);

test("a pair waits until every account of both banks was read on a later day", async () => {
  const day = "2098-05-31";
  const debit: Row = { ref: 41, text: "RAH", amount: "-700", day };
  const credit: Row = { ref: 42, text: "CT", amount: "700", day };
  const waits = { pairs: 0, skipped: { day_not_complete: 1 } };
  // 23:00 in Japan on the day itself, and 00:30 on the next, the same day in UTC.
  const during = { at: "2098-05-31T14:00:00.000Z" };
  const after = { at: "2098-05-31T15:30:00.000Z" };
  await capture("shinsei", [debit], during);
  await capture("smbc", [credit], after);
  expect(await lane()).toMatchObject(waits);
  // A later run that could not read every account may have missed a second debit.
  await capture("shinsei", [debit], { ...after, partial: true });
  expect(await lane()).toMatchObject(waits);
  // So may one with an artifact no parse published yet.
  await capture("shinsei", [], { ...after, account: SECOND, unpublished: true });
  expect(await lane()).toMatchObject(waits);
  await capture("shinsei", [debit], after);
  expect(await lane()).toMatchObject({ pairs: 1, adopted: 1 });
  expect(await transfers()).toContain("41 > 42");
}, 60000);

test("SMBC's day is over once its own row was captured later", async () => {
  const day = "2098-05-30";
  const during = { at: "2098-05-30T14:00:00.000Z" };
  await capture("smbc", [{ ref: 43, text: "CT", amount: "-710", day }], during);
  await capture("shinsei", [{ ref: 44, text: "RCE", amount: "710", day }]);
  expect(await lane()).toMatchObject({ pairs: 0, skipped: { day_not_complete: 1 } });
  await capture("smbc", [{ ref: 43, text: "CT", amount: "-710", day }]);
  expect(await lane()).toMatchObject({ pairs: 1, adopted: 1 });
}, 60000);

test("a fitting row no capture of its collector published yet keeps the pair waiting", async () => {
  await capture("shinsei", [{ ref: 53, text: "REB", amount: "900", day: RECENT }], {
    account: SECOND,
    unpublished: true,
  });
  await capture("smbc", [{ ref: 51, text: "PC", amount: "-900", day: RECENT }]);
  await capture("shinsei", [{ ref: 52, text: "REB", amount: "900", day: RECENT }]);
  expect(await lane()).toMatchObject({ adopted: 0, skipped: { day_not_complete: 1 } });
  await capture("shinsei", [{ ref: 53, text: "REB", amount: "900", day: RECENT }], {
    account: SECOND,
  });
  const read = await lane();
  expect(read.adopted).toBe(0);
  expect(read.skipped.day_not_complete).toBeUndefined();
}, 60000);

test("a waiting pair is looked at again at any later seal, however old it is", async () => {
  const day = "2098-01-20";
  const during = { at: `${day}T14:00:00.000Z` };
  await capture("smbc", [{ ref: 91, text: "CT", amount: "-720", day }], during);
  await capture("shinsei", [{ ref: 92, text: "RCE", amount: "720", day }]);
  expect(await lane()).toMatchObject({ pairs: 0, skipped: { day_not_complete: 1 } });
  // Captured before, older than the window, and now captured whole.
  await capture("smbc", [{ ref: 91, text: "CT", amount: "-720", day }]);
  expect(await lane()).toMatchObject({ pairs: 1, adopted: 1 });
}, 60000);

test("a row that prints the holder only in its newest capture is a candidate", async () => {
  const day = "2098-04-04";
  await capture("shinsei", [
    { ref: 48, text: "REB", amount: "905", day, description: "synthetic" },
  ]);
  await capture("shinsei", [
    { ref: 47, text: "REB", amount: "905", day },
    { ref: 48, text: "REB", amount: "905", day },
  ]);
  const before = (await again()).skipped.candidate_not_unique ?? 0;
  await capture("smbc", [{ ref: 46, text: "PC", amount: "-905", day }]);
  expect(await lane()).toMatchObject({
    adopted: 0,
    skipped: { candidate_not_unique: before + 1 },
  });
}, 60000);

test("captures of a row that disagree are never adopted, and establish no holder", async () => {
  const FOURTH = "\uff83\uff7d\uff84 \uff7c\uff9e\uff9b\uff73";
  // The only pair from SBI Shinsei to SMBC of this holder first named another.
  await capture("shinsei", [{ ref: 55, text: "RAH", amount: "-950", day: RECENT, holder: OTHER }]);
  await capture("shinsei", [{ ref: 55, text: "RAH", amount: "-950", day: RECENT, holder: FOURTH }]);
  await capture("smbc", [
    { ref: 56, text: "CT", amount: "950", day: RECENT, holder: FOURTH },
    { ref: 57, text: "PC", amount: "-960", day: RECENT, holder: FOURTH },
  ]);
  await capture("shinsei", [{ ref: 58, text: "REB", amount: "960", day: RECENT, holder: FOURTH }]);
  const disagreeing = await lane();
  expect(disagreeing).toMatchObject({ adopted: 0, skipped: { duplicate_unresolved: 1 } });
  // At SMBC as well.
  await capture("smbc", [{ ref: 59, text: "PC", amount: "-971", day: RECENT }]);
  await capture("smbc", [{ ref: 59, text: "PC", amount: "-970", day: RECENT }]);
  await capture("shinsei", [{ ref: 60, text: "REB", amount: "970", day: RECENT }]);
  expect(await lane()).toMatchObject({ adopted: 0, skipped: { duplicate_unresolved: 2 } });
}, 60000);

test("an old row is judged when its own collector first publishes it, and not at each later capture", async () => {
  const old: Row = { ref: 61, text: "PC", amount: "-800", day: "2098-01-15" };
  const other: Row = { ref: 62, text: "REB", amount: "800", day: "2098-01-15" };
  await capture("smbc", [old]);
  await lane();
  // The importer's row, and an unpublished one, are no earlier capture.
  await capture("shinsei", [other], { producer: "importer-synthetic" });
  await capture("shinsei", [other], { unpublished: true });
  expect(await lane()).toMatchObject({ adopted: 0 });
  await capture("shinsei", [other]);
  expect(await lane()).toMatchObject({ pairs: 1, adopted: 1 });
  expect(await transfers()).toContain("61 > 62");
  // Claimed, or seen before and older than the window: nothing more is read.
  const alone: Row = { ref: 63, text: "PC", amount: "-810", day: "2098-01-15" };
  await capture("smbc", [old, alone]);
  await lane();
  await capture("smbc", [old, alone]);
  expect(await lane()).toEqual(zero);
  // Inside the window an unclaimed row is looked at again.
  const day = new Date(Date.parse(now) - (HOLDER_RECENT_DAYS - 1) * 86_400_000);
  const recent: Row = { ...alone, ref: 64, day: day.toISOString().slice(0, 10) };
  await capture("smbc", [recent]);
  await lane();
  await capture("smbc", [recent]);
  expect(await lane()).not.toEqual(zero);
}, 60000);

test("a pair a person withdrew is not adopted again, and establishes no holder", async () => {
  const THIRD = "\uff83\uff7d\uff84 \uff7b\uff8c\uff9e\uff9b\uff73";
  const after = { at: "2098-05-31T15:30:00.000Z" };
  const day = "2098-03-03";
  const row = (ref: number, text: keyof typeof TEXT, amount: string): Row => ({
    ref,
    text,
    amount,
    day,
    holder: THIRD,
  });
  await capture("smbc", [row(71, "CT", "-10"), row(74, "CT", "20")], after);
  await capture("shinsei", [row(72, "RCE", "10"), row(73, "RAH", "-20")], after);
  expect(await lane()).toMatchObject({ adopted: 2 });
  await withdraw(73);
  expect(await transfers()).not.toContain("73 > 74");
  // The other direction is gone, so a further pair of this holder waits.
  await capture("smbc", [row(75, "CT", "-30")], after);
  await capture("shinsei", [row(76, "RCE", "30")], after);
  const before = await transfers();
  await again();
  expect(await transfers()).toEqual(before);
  expect(before).toContain("71 > 72");
}, 60000);

test("the walk reads each reference's newest capture, however often it was captured", async () => {
  const read = async () => {
    let rows = 0;
    for (const bank of Object.values(BANKS)) {
      const from = bank.account.slice(0, bank.account.indexOf(":") + 1);
      const { meta } = await db
        .prepare(OWN_TRANSFER_HOLDER_WALK_SQL)
        .bind(from, from.replace(":", ";"), bank.parser)
        .run();
      rows += meta.rows_read;
    }
    return rows;
  };
  const before = await read();
  for (let index = 0; index < 5; index += 1) {
    await capture("smbc", [{ ref: 1, text: "CT", amount: "-1000", day: OLD }]);
    await capture("shinsei", [{ ref: 2, text: "RCE", amount: "1000.00", day: OLD }]);
  }
  expect(await read()).toBe(before);
}, 60000);

test("every read of the holder step seeks an index", () => {
  const core = fullCoreDatabase();
  try {
    for (const sql of [HOLDER_TOUCHED_SQL, HOLDER_COMPLETE_RUN_SQL, OWN_TRANSFER_HOLDER_WALK_SQL])
      expect(tableScans(core, sql, planOf(core, sql))).toEqual([]);
  } finally {
    core.close();
  }
});
