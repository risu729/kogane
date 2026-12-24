// Rule `own-transfer-auto-v1` (services/processor/src/own-transfer-auto.ts,
// ADR 0154) and the reviewed withdrawal, on the complete CORE schema: with
// nothing new it reads only its marks; it adopts a pair only when both rows
// name each other and both accounts have one recorded owner; every other pair
// is left alone and counted by its reason; a row a cash event ever claimed is
// never read again; it adopts at most ten pairs a run; an adoption whose
// inputs moved after the read writes nothing; and a withdrawn transfer stays
// withdrawn. Every value is synthetic.
import { afterAll, beforeAll, expect } from "bun:test";
import {
  approve,
  commit,
  createPlan,
  d1CommandStore,
  type ChangeKind,
  type Principal,
} from "../../../packages/application/src/index.ts";
import {
  OWN_TRANSFER_AUTO_ACTOR,
  OWN_TRANSFER_WRITER_RELEASE,
} from "../../../packages/domain/src/own-transfer-proposals.ts";
import { SBI_SHINSEI_TRANSFER_PREFIX } from "../../../packages/domain/src/stated-counterpart.ts";
import { fullCoreDatabase } from "../../../packages/storage-d1/test/sqlite.ts";
import { planOf, tableScans } from "../../../packages/storage-d1/test/plan-check.ts";
import { changeMutationPlanners } from "../src/change-commands.ts";
import { identifyParse, type IdentityResolver } from "../src/identity-store.ts";
import {
  OWN_TRANSFER_AUTO_AGREEMENT_SQL,
  OWN_TRANSFER_AUTO_ALL_SQL,
  OWN_TRANSFER_AUTO_CURSOR_SQL,
  OWN_TRANSFER_AUTO_GUARD_SQL,
  OWN_TRANSFER_AUTO_MARKS_SQL,
  OWN_TRANSFER_AUTO_PER_RUN,
  OWN_TRANSFER_AUTO_PRODUCER,
  OWN_TRANSFER_AUTO_READS,
  OWN_TRANSFER_AUTO_ROWS_SQL,
  OWN_TRANSFER_AUTO_TOUCHED_SQL,
  ownTransferAutoLane,
  type OwnTransferAutoResult,
} from "../src/own-transfer-auto.ts";
import { publishParse, seedArtifact, startPipeline } from "./harness.ts";
import { settledTest } from "./support/settle.ts";

// The cases share one store and build on each other's writes
// (docs/ci.md, Miniflare under Bun; test/support/settle.ts).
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

const A = "000000000000001";
const B = "000000000000002";
/** An account nobody recorded an owner for. */
const C = "000000000000003";
/** A US dollar account. */
const U = "000000000000004";

interface Row {
  ref: number;
  code: "RAF" | "RCM" | "RAH";
  /** The account the description names. */
  names: string;
  amount: string;
  currency?: string;
  date?: string;
}
const reference = (value: number) => String(value).padStart(10, "0");
let parse = 1000;

/** One identified capture of an account's rows, published unless `published` is false. */
async function capture(
  account: string,
  rows: readonly Row[],
  producer = OWN_TRANSFER_AUTO_PRODUCER,
  published = true,
) {
  const id = ++parse;
  await seedArtifact(
    env,
    id,
    "sbi-shinsei-bank",
    "savings-activity",
    `synthetic-${id}`,
    { id },
    true,
    undefined,
    undefined,
    producer,
  );
  await db.batch([
    db
      .prepare(
        "INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json) VALUES(?,?,'sbi-shinsei-savings-activity','0.1.0','2098-02-12','ok','[]')",
      )
      .bind(id, id),
    ...rows.map((row, index) =>
      db
        .prepare(
          `INSERT INTO transaction_observations(parse_run_id,source_account,external_id,amount_text,amount_scale,currency,description,as_of,raw_locator,extra_json)
 VALUES(?,?,?,?,0,?,?,?,?,?)`,
        )
        .bind(
          id,
          `sbi-shinsei:${account}`,
          reference(row.ref),
          row.amount,
          row.currency ?? "JPY",
          SBI_SHINSEI_TRANSFER_PREFIX + row.names,
          row.date ?? "2098-02-10",
          `synthetic-${index}`,
          JSON.stringify({
            txnReferenceNo: reference(row.ref),
            tradeTypeCode: row.code,
            _kogane: { identityOrigin: "provider-id" },
          }),
        ),
    ),
  ]);
  if (published) await publishParse(db, id);
  await identifyParse(
    db,
    {
      id,
      artifact_id: id,
      source_id: "sbi-shinsei-bank",
      producer_id: producer,
      fetch_run_id: id,
    },
    resolver,
  );
  return id;
}

const debit = (ref: number, to: string, amount = "1000", more: Partial<Row> = {}): Row => ({
  ref,
  code: "RAF",
  names: to,
  amount: `-${amount}`,
  ...more,
});
const credit = (ref: number, from: string, amount = "1000", more: Partial<Row> = {}): Row => ({
  ref,
  code: "RCM",
  names: from,
  amount,
  ...more,
});

let sequence = 0;
async function command(kind: ChangeKind, payload: unknown) {
  const store = d1CommandStore(db);
  const planned = await createPlan(
    kind,
    payload,
    { actor, baseContextId: "identity-current-v1", now, ttlSeconds: 600 },
    store,
  );
  if (!planned.ok) return planned;
  const approval = await approve(store, {
    planId: planned.plan.planId,
    planDigest: planned.plan.planDigest,
    actor,
    scope: [],
    ttlSeconds: 600,
    now,
  });
  if (!approval.ok) return approval;
  return commit(store, {
    operationId: `own-transfer-op-${++sequence}`,
    principal: actor,
    planId: planned.plan.planId,
    approvalId: approval.approval.approvalId,
    planners: changeMutationPlanners(db),
    now,
  });
}

async function own(account: string, party = "party:owner") {
  const row = await db
    .prepare(
      "SELECT m.account_id FROM current_account_mappings m JOIN source_accounts s ON s.id=m.source_account_id WHERE json_extract(s.reference_json,'$[0]')=? LIMIT 1",
    )
    .bind(`sbi-shinsei:${account}`)
    .first<{ account_id: string }>();
  const result = await command("relation.accept", {
    relationKind: "beneficial_owner",
    fromRef: `account:${row!.account_id}`,
    toRef: party,
    validFrom: null,
    validTo: null,
    evidenceRefs: ["synthetic-proof"],
    reason: "synthetic",
  });
  if (!result.ok) throw new Error(JSON.stringify(result));
  return row!.account_id;
}

/** The live revision of the event that holds the debit `ref`. */
async function headOf(ref: number) {
  return (await db
    .prepare(
      "SELECT event_id,revision,state,decision_revision_id FROM economic_event_revisions r WHERE superseded_by IS NULL AND EXISTS(SELECT 1 FROM economic_claims c WHERE c.event_id=r.event_id AND json_extract(c.consumption_key,'$[4]')=?)",
    )
    .bind(reference(ref))
    .first<{ event_id: string; revision: number; state: string; decision_revision_id: string }>())!;
}

const lane = (database: D1Database = db) => ownTransferAutoLane(database, now);
const zero: OwnTransferAutoResult = { read: 0, pairs: 0, adopted: 0, refused: 0, skipped: {} };
const count = async (sql: string) => (await db.prepare(sql).first<{ n: number }>())!.n;
const events = () => count("SELECT count(DISTINCT event_id) AS n FROM economic_event_revisions");
const cursorRow = () => db.prepare(OWN_TRANSFER_AUTO_CURSOR_SQL).first();
/** The cursor once this release has read everything stored. */
const readAll = async () => ({
  ...(await db.prepare(OWN_TRANSFER_AUTO_MARKS_SQL).first()),
  reads: OWN_TRANSFER_AUTO_READS,
});

let accountA = "";
let accountB = "";

beforeAll(async () => {
  await capture(A, [
    debit(11, B),
    // No transfer: another code, though its text looks like one.
    { ref: 50, code: "RAH", names: B, amount: "-7" },
  ]);
  await capture(B, [credit(12, A)]);
}, 60000);

test("without a recorded owner it adopts nothing, and with nothing new it reads only its marks", async () => {
  expect(await lane()).toEqual({
    ...zero,
    read: 2,
    pairs: 1,
    skipped: { ownership_unresolved: 1 },
  });
  expect(await cursorRow()).toEqual(await readAll());
  expect(await lane()).toEqual(zero);
  expect(await events()).toBe(0);
  // Another release wrote the cursor last: every row is read once more.
  await db.prepare("UPDATE own_transfer_auto_cursor SET reads='another release'").run();
  expect(await lane()).toMatchObject({ read: 2, pairs: 1, adopted: 0 });
  expect(await cursorRow()).toEqual(await readAll());
}, 60000);

test("one owner on both sides: the pair becomes one sealed and logged transfer by rule decision", async () => {
  accountA = await own(A);
  // One side's owner is not enough.
  expect((await lane()).skipped).toEqual({ ownership_unresolved: 1 });
  accountB = await own(B);
  expect(await lane()).toEqual({ ...zero, read: 2, pairs: 1, adopted: 1 });
  const event = await db
    .prepare(`SELECT r.event_id,r.revision,r.kind,r.state,r.basis,r.superseded_by,d.method,d.actor_id,d.operation_id,d.subject_ref,
 s.writer_release,s.leg_count,s.claim_count,s.time_count,l.kind AS commit_kind,l.principal,l.operation_id AS commit_operation
 FROM economic_event_revisions r JOIN decision_revisions d ON d.id=r.decision_revision_id
 JOIN economic_revision_seals s ON s.event_id=r.event_id AND s.revision=r.revision
 JOIN economic_commit_log l ON l.core_epoch=s.core_epoch AND l.commit_seq=s.commit_seq`)
    .first<Record<string, unknown>>();
  expect(event).toMatchObject({
    revision: 1,
    kind: "transfer",
    state: "credited",
    basis: "cash-movement",
    superseded_by: null,
    method: "rule",
    actor_id: OWN_TRANSFER_AUTO_ACTOR,
    operation_id: null,
    subject_ref: `event:${String(event!["event_id"])}`,
    writer_release: OWN_TRANSFER_WRITER_RELEASE,
    leg_count: 2,
    claim_count: 2,
    time_count: 1,
    commit_kind: "economic-event.adopt",
    principal: OWN_TRANSFER_AUTO_ACTOR,
    commit_operation: null,
  });
  expect(
    (
      await db
        .prepare(
          "SELECT subject_ref,unit_ref,coefficient,scale,role FROM economic_legs ORDER BY leg_index",
        )
        .all()
    ).results,
  ).toEqual([
    {
      subject_ref: `account:${accountA}`,
      unit_ref: "JPY",
      coefficient: "1000",
      scale: 0,
      role: "decrease",
    },
    {
      subject_ref: `account:${accountB}`,
      unit_ref: "JPY",
      coefficient: "1000",
      scale: 0,
      role: "increase",
    },
  ]);
  const time = await db
    .prepare("SELECT role,temporal_json FROM economic_event_times")
    .first<{ role: string; temporal_json: string }>();
  expect([time!.role, JSON.parse(time!.temporal_json)]).toEqual([
    "posting",
    { kind: "local-date", value: "2098-02-10", zone: "Asia/Tokyo", basis: "provider" },
  ]);
  const proposal = await db
    .prepare("SELECT status,codes_json,policy_version,proposal_id FROM own_transfer_proposals")
    .first<Record<string, string>>();
  expect(proposal).toMatchObject({ status: "proposed", policy_version: "own-transfer-auto-v1" });
  expect(JSON.parse(proposal!["codes_json"]!)).toContain("counterpart_stated");
  expect(event!["event_id"]).toBe(`own-transfer-${proposal!["proposal_id"]}`);
  expect(await count("SELECT count(*) AS n FROM unlogged_economic_revisions")).toBe(0);
}, 60000);

test("a row it adopted is not read again when it is captured again", async () => {
  await capture(A, [debit(11, B)]);
  await capture(B, [credit(12, A)]);
  expect(await lane()).toEqual(zero);
  expect(await cursorRow()).toEqual(await readAll());
  expect(await events()).toBe(1);
}, 60000);

test("a pair that is not certain is left alone, by its reason", async () => {
  await capture(U, [credit(22, A, "10", { currency: "USD" }), credit(24, A, "1000")]);
  await own(U, "party:someone-else");
  await capture(C, [credit(26, A)]);
  await capture(A, [
    // Another currency, to an account with another owner; the owner is checked first.
    debit(21, U),
    // Another owner.
    debit(23, U),
    // No owner.
    debit(25, C),
    // The credit is not stored.
    debit(31, B),
    // The credit names another account.
    debit(33, B),
    // The amounts differ.
    debit(35, B),
    // The days differ.
    debit(37, B),
    // The credit's captures disagree.
    debit(39, B),
    // The credit was stored by another producer only.
    debit(41, B),
    // The currencies differ.
    debit(43, B),
  ]);
  await capture(B, [
    credit(34, C),
    credit(36, A, "999"),
    credit(38, A, "1000", { date: "2098-02-11" }),
    credit(40, A, "1001"),
    credit(44, A, "1000", { currency: "USD" }),
  ]);
  await capture(B, [credit(40, A)]);
  await capture(B, [credit(42, A)], "collector-r2-importer");
  const result = await lane();
  expect(result.adopted).toBe(0);
  expect(result.refused).toBe(0);
  expect(result.skipped).toEqual({
    owner_not_self: 2,
    ownership_unresolved: 1,
    // 31 and 41, and the pair the credit 34 states with account C.
    counterpart_missing: 3,
    counterpart_not_stated: 1,
    amount_outside_policy: 1,
    date_outside_window: 1,
    duplicate_unresolved: 1,
    currency_differs: 1,
  });
  expect(await events()).toBe(1);
}, 60000);

/** `db`, running `before` once, ahead of the first batch: between the run's reads and its write. */
function racing(before: () => Promise<unknown>): D1Database {
  let moved = false;
  return new Proxy(db, {
    get(target, property) {
      if (property !== "batch") {
        const value: unknown = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      }
      return async (statements: D1PreparedStatement[]) => {
        if (!moved) {
          moved = true;
          await before();
        }
        return target.batch(statements);
      };
    },
  });
}
/** One new certain pair, captured on both sides. */
async function pair(ref: number) {
  const debited = await capture(A, [debit(ref, B)]);
  const credited = await capture(B, [credit(ref + 1, A)]);
  return { debited, credited };
}
const proposals = () => count("SELECT count(*) AS n FROM own_transfer_proposals");

test("an ownership recorded after the read: nothing is written, and the next run adopts it", async () => {
  await pair(61);
  const before = await proposals();
  expect(await lane(racing(() => own(C)))).toMatchObject({ adopted: 0, refused: 1 });
  expect(await proposals()).toBe(before);
  expect(await events()).toBe(1);
  // The ownership moved its mark, so the next run reads every row again; it
  // also makes 25/26 certain.
  expect(await lane()).toMatchObject({ adopted: 2, refused: 0 });
  expect(await events()).toBe(3);
}, 60000);

test("an account mapped after the read: nothing is written, and the next run adopts it", async () => {
  await pair(63);
  const elsewhere = () => capture("000000000000009", [{ ...debit(71, B), code: "RAH" }]);
  expect(await lane(racing(elsewhere))).toMatchObject({ adopted: 0, refused: 1 });
  expect(await events()).toBe(3);
  expect(await lane()).toMatchObject({ adopted: 1, refused: 0 });
  expect(await events()).toBe(4);
}, 60000);

test("a row unpublished after the read, or never published, is not adopted", async () => {
  const { credited } = await pair(65);
  // A newer parse of the same artifact takes the publication over.
  const replace = async () => {
    await db
      .prepare(
        "INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json) VALUES(?,?,'sbi-shinsei-savings-activity','0.2.0','2098-02-13','ok','[]')",
      )
      .bind(credited + 5000, credited)
      .run();
    await publishParse(db, credited + 5000);
  };
  expect(await lane(racing(replace))).toMatchObject({ adopted: 0, refused: 1 });
  expect(await events()).toBe(4);

  await capture(A, [debit(67, B)]);
  await capture(B, [credit(68, A)], undefined, false);
  expect(await lane()).toMatchObject({ adopted: 0, skipped: { counterpart_missing: 1 } });
  expect(await events()).toBe(4);
}, 60000);

test("a pair another run adopted after the read, even if withdrawn since, is not adopted twice", async () => {
  await pair(69);
  const other = async () => {
    expect(await ownTransferAutoLane(db, "2098-06-01T00:00:01.000Z")).toMatchObject({ adopted: 1 });
    const { event_id, decision_revision_id } = await headOf(69);
    const result = await command("economic-event.withdraw", {
      family: "bank-movement",
      eventId: event_id,
      revision: 1,
      decisionRevisionId: decision_revision_id,
      reason: "synthetic",
    });
    expect(result).toMatchObject({ ok: true });
  };
  expect(await lane(racing(other))).toMatchObject({ adopted: 0, refused: 1 });
  expect(await events()).toBe(5);
  expect((await headOf(69)).state).toBe("unknown");
}, 60000);

test("a pair whose batch fails does not keep the next one from being adopted, and the tick fails", async () => {
  await pair(81);
  await pair(83);
  const cursor = await cursorRow();
  const failing = racing(() => Promise.reject(new Error("synthetic failure")));
  await expect(ownTransferAutoLane(failing, now)).rejects.toThrow("synthetic failure");
  expect(await events()).toBe(6);
  expect(await cursorRow()).toEqual(cursor);
  expect(await lane()).toMatchObject({ adopted: 1 });
  expect(await events()).toBe(7);
}, 60000);

test("at most ten pairs a run; the rest at the next", async () => {
  const refs = Array.from({ length: OWN_TRANSFER_AUTO_PER_RUN + 2 }, (_, index) => 101 + index * 2);
  await capture(
    A,
    refs.map((ref) => debit(ref, B)),
  );
  await capture(
    B,
    refs.map((ref) => credit(ref + 1, A)),
  );
  const cursor = await cursorRow();
  expect(await lane()).toMatchObject({ pairs: 12, adopted: OWN_TRANSFER_AUTO_PER_RUN });
  expect(await cursorRow()).toEqual(cursor);
  expect(await lane()).toMatchObject({ pairs: 2, adopted: 2 });
  expect(await cursorRow()).toEqual(await readAll());
  expect(await lane()).toEqual(zero);
}, 60000);

test("a run that fails a pair and then reaches the cap still fails its tick", async () => {
  const refs = Array.from({ length: OWN_TRANSFER_AUTO_PER_RUN + 2 }, (_, index) => 141 + index * 2);
  await capture(
    A,
    refs.map((ref) => debit(ref, B)),
  );
  await capture(
    B,
    refs.map((ref) => credit(ref + 1, A)),
  );
  const cursor = await cursorRow();
  const before = await events();
  const failing = racing(() => Promise.reject(new Error("synthetic failure")));
  await expect(ownTransferAutoLane(failing, now)).rejects.toThrow("synthetic failure");
  expect(await events()).toBe(before + OWN_TRANSFER_AUTO_PER_RUN);
  expect(await cursorRow()).toEqual(cursor);
  expect(await lane()).toMatchObject({ adopted: 2 });
}, 60000);

test("a reviewed withdrawal takes the transfer back, and the rule never adopts it again", async () => {
  const head = await headOf(11);
  const payload = {
    family: "bank-movement",
    eventId: head.event_id,
    revision: 1,
    decisionRevisionId: head.decision_revision_id,
    reason: "synthetic: not a transfer",
  };
  expect(
    await command("economic-event.withdraw", { ...payload, decisionRevisionId: "dr_x" }),
  ).toMatchObject({
    ok: false,
    refs: [`economic-event:${head.event_id}`, "decision_epoch_mismatch"],
  });
  const withdrawn = await command("economic-event.withdraw", payload);
  expect(withdrawn).toMatchObject({ ok: true });
  const revisions = await db
    .prepare(
      "SELECT r.revision,r.state,r.unknown_reason,r.superseded_by,d.method,d.decision_kind,d.previous_revision FROM economic_event_revisions r JOIN decision_revisions d ON d.id=r.decision_revision_id WHERE r.event_id=? ORDER BY r.revision",
    )
    .bind(head.event_id)
    .all();
  expect(revisions.results).toEqual([
    {
      revision: 1,
      state: "credited",
      unknown_reason: null,
      superseded_by: `${head.event_id}@2`,
      method: "rule",
      decision_kind: "accept",
      previous_revision: null,
    },
    {
      revision: 2,
      state: "unknown",
      unknown_reason: "conflicting_evidence",
      superseded_by: null,
      method: "manual",
      decision_kind: "supersede",
      previous_revision: 1,
    },
  ]);
  const log = await db
    .prepare(
      "SELECT kind,released_json,claims_json FROM economic_commit_log ORDER BY commit_seq DESC LIMIT 1",
    )
    .first<{ kind: string; released_json: string; claims_json: string }>();
  expect(log!.kind).toBe("economic-event.withdraw");
  expect(JSON.parse(log!.released_json)).toHaveLength(2);
  expect(JSON.parse(log!.claims_json)).toEqual([]);
  expect(await count("SELECT count(*) AS n FROM unlogged_economic_revisions")).toBe(0);
  expect(await command("economic-event.withdraw", { ...payload, revision: 2 })).toMatchObject({
    ok: false,
    refs: [`economic-event:${head.event_id}`, "already_withdrawn"],
  });

  // Captured again, and every row read again after a new ownership.
  await capture(A, [debit(11, B)]);
  await capture(B, [credit(12, A)]);
  expect(await lane()).toEqual(zero);
  const live = await count(
    "SELECT count(*) AS n FROM economic_event_revisions WHERE superseded_by IS NULL AND state='credited'",
  );
  await db.prepare("UPDATE own_transfer_auto_cursor SET reads=''").run();
  expect((await lane()).adopted).toBe(0);
  expect(
    await count(
      "SELECT count(*) AS n FROM economic_event_revisions WHERE superseded_by IS NULL AND state='credited'",
    ),
  ).toBe(live);
}, 60000);

test("the read of every row grows with the transactions, not with their captures", async () => {
  const read = async () =>
    (await db.prepare(OWN_TRANSFER_AUTO_ALL_SQL).bind("sbi-shinsei:", "sbi-shinsei;").all()).meta
      .rows_read;
  const before = await read();
  for (let index = 0; index < 5; index++)
    await capture(A, [debit(11, B), debit(31, B), debit(33, B), debit(35, B)]);
  expect(await read()).toBe(before);
}, 60000);

test("a pair the rule never adopts costs the same however often it was captured", async () => {
  // 43/44: yen to US dollar. Only the step that finds each row's newest capture
  // is measured: this harness's raw tables have no indexes, so the ownership
  // read after it grows here with every run and not on D1, where
  // the plan check below holds it to one seek per row.
  const newest = `${OWN_TRANSFER_AUTO_ROWS_SQL.slice(0, OWN_TRANSFER_AUTO_ROWS_SQL.indexOf(",\nowned_runs"))}
SELECT * FROM observed`;
  const read = async () =>
    (
      await db
        .prepare(newest)
        .bind(
          JSON.stringify([
            [`sbi-shinsei:${A}`, reference(43)],
            [`sbi-shinsei:${B}`, reference(44)],
          ]),
          "sbi-shinsei-savings-activity",
          OWN_TRANSFER_AUTO_PRODUCER,
        )
        .all()
    ).meta.rows_read;
  const again = async () => {
    await capture(A, [debit(43, B)]);
    await capture(B, [credit(44, A, "1000", { currency: "USD" })]);
  };
  // From captures of the same shape: the first ones held other rows too.
  await again();
  const before = await read();
  for (let index = 0; index < 5; index++) await again();
  expect(await lane()).toMatchObject({ adopted: 0, skipped: { currency_differs: 1 } });
  expect(await read()).toBe(before);
}, 60000);

test("every read seeks an index", () => {
  const core = fullCoreDatabase();
  try {
    for (const sql of [
      OWN_TRANSFER_AUTO_MARKS_SQL,
      OWN_TRANSFER_AUTO_CURSOR_SQL,
      OWN_TRANSFER_AUTO_TOUCHED_SQL,
      OWN_TRANSFER_AUTO_ALL_SQL,
      OWN_TRANSFER_AUTO_ROWS_SQL,
      OWN_TRANSFER_AUTO_AGREEMENT_SQL,
    ])
      expect(tableScans(core, sql, planOf(core, sql))).toEqual([]);
    // The newest identity epoch is the first row of its ordinal index.
    const guard = `SELECT 1 WHERE ${OWN_TRANSFER_AUTO_GUARD_SQL}`;
    expect(tableScans(core, guard, planOf(core, guard)).map((scan) => scan.tables)).toEqual([
      ["economic_identity_epochs"],
    ]);
    // The walk over every transaction seeks past the last reference, not only the last account.
    expect(planOf(core, OWN_TRANSFER_AUTO_ALL_SQL)).toContain(
      "SEARCH n USING COVERING INDEX transaction_observations_provider_row (source_account=? AND external_id>?)",
    );
  } finally {
    core.close();
  }
});
