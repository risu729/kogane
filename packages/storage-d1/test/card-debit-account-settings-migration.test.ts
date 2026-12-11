// 0126 adds the per-card debit account setting table (ADR 0139) and rebuilds
// the four command tables to add its three change kinds, statement by
// statement as 0071 did. These tests seed a store migrated through 0125 with
// synthetic history of every earlier kind and status, apply 0126 statement by
// statement with foreign keys on, and prove that nothing but the kind CHECK
// changed on those tables: every index and trigger, 0106's rowid guards
// included, comes back byte for byte, no other object changes, and the one
// outside reference to them (instrument_temporal_acceptances, 0079) still
// names the rebuilt operation_receipts. The setting table's own guards are
// tested with the commands (services/processor/test/card-debit-account-setting.test.ts).
// Every row is synthetic.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  CORE_MIGRATIONS_URL,
  migrationFiles,
  migrationSql,
  splitSqlStatements,
} from "../src/migrations.ts";

const MIGRATION = "0126_card_debit_account_settings.sql";
const PREVIOUS = "0125_card_bank_debit_producer_blind.sql";
const TABLES = ["change_plans", "approvals", "operation_receipts", "decision_outbox"];
/** Every kind the 0071 CHECK admits, in its order. */
const OLD_KINDS = [
  "identity.assign",
  "identity.release-override",
  "relation.accept",
  "relation.reject",
  "card-settlement.accept",
  "card-settlement.reject",
  "card-settlement.withdraw",
  "card-purchase.exclude",
  "card-purchase.restore",
  "card-refund.allocate",
  "card-refund.withdraw",
  "card-installment.link",
  "card-installment.unlink",
  "identity.crosswalk.accept",
  "economic-event.adopt",
  "economic-event.correct",
  "economic-event.withdraw",
  "economic-event.move",
];
const NEW_KINDS = [
  "card-debit-account.record",
  "card-debit-account.end",
  "card-debit-account.withdraw",
];
/** The objects 0126 adds; everything else outside the four tables is unchanged. */
const ADDED =
  /^(card_debit_account_settings|current_card_debit_account_settings|sqlite_autoindex_card_debit_account_settings_)/u;
const planId = (id: number) => id.toString(16).padStart(64, "0");
function insertPlan(db: Database, id: number, kind: string) {
  db.run(
    "INSERT INTO change_plans VALUES(?,?,?,?,'{}','{}','human','created','expires','planned')",
    [planId(id), kind, JSON.stringify({ target: `synthetic-${id}` }), "context"],
  );
}
function insertReceipt(db: Database, id: number, kind: string) {
  db.run("INSERT INTO operation_receipts VALUES(?,'human',?,?,?,'accepted','{}','created',NULL)", [
    `operation-${id}`,
    kind,
    planId(id),
    planId(id),
  ]);
}
function apply(db: Database, file: string, afterStatement?: (sql: string) => void) {
  db.transaction(() => {
    for (const sql of splitSqlStatements(migrationSql(CORE_MIGRATIONS_URL, file))) {
      db.run(sql);
      afterStatement?.(sql);
    }
  })();
}
/** Every CORE migration before 0126, then synthetic history of every kind. */
function fixture() {
  const db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys=ON");
  const earlier = migrationFiles(CORE_MIGRATIONS_URL).filter((f) => f < MIGRATION);
  expect(earlier.at(-1)).toBe(PREVIOUS);
  for (const file of earlier) apply(db, file);
  for (let index = 0; index < OLD_KINDS.length; index++) {
    const id = index + 1;
    const kind = OLD_KINDS[index]!;
    insertPlan(db, id, kind);
    insertReceipt(db, id, kind);
    db.run("INSERT INTO approvals VALUES(?,?,?,'human','server','[]','expires',2,'created')", [
      `approval-${id}`,
      planId(id),
      planId(id),
    ]);
    db.run("UPDATE approvals SET uses_remaining=uses_remaining-1 WHERE approval_id=?", [
      `approval-${id}`,
    ]);
    db.run(
      `INSERT INTO decision_revisions VALUES(?,'relation',?,1,'accept','manual','human',NULL,
      'synthetic migration history','[]',NULL,NULL,'created')`,
      [`decision-${id}`, `relation-${id}`],
    );
    db.run(
      `INSERT INTO decision_outbox(id,decision_revision_id,principal,operation_id,target,enqueued_at)
      VALUES(?,?,'human',?,'identity-projection','created')`,
      [id, `decision-${id}`, `operation-${id}`],
    );
    db.run(
      `UPDATE decision_outbox SET progress_code='pending',pending_polls=3,blocked_code='fixture',
      required_source_revision=5,evidence_ref='synthetic-snapshot',applied_source_revision=6,
      attempts=2,last_error_code='fixture',outcome='retry',available_at_ms=42,
      lease_token='synthetic-lease',lease_until_ms=100 WHERE id=?`,
      [id],
    );
    // Plan 1 stays open; the others reach every closed plan and receipt state.
    if (id === 1) continue;
    if (id % 2 === 0)
      db.run("UPDATE change_plans SET status='approved' WHERE plan_id=?", [planId(id)]);
    db.run("UPDATE change_plans SET status=? WHERE plan_id=?", [
      ["committed", "rejected", "stale"][id % 3]!,
      planId(id),
    ]);
    const published = id % 2 === 0;
    db.run("UPDATE operation_receipts SET status=?,published_at=? WHERE operation_id=?", [
      published ? "published" : "failed",
      published ? "published" : null,
      `operation-${id}`,
    ]);
    if (published) db.run("UPDATE decision_outbox SET processed_at='completed' WHERE id=?", [id]);
  }
  return db;
}
/** Every row of every table of the store. */
function allRows(db: Database) {
  const tables = (
    db
      .query(
        "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as { name: string }[]
  ).map((row) => row.name);
  return Object.fromEntries(
    tables
      .filter((table) => !ADDED.test(table))
      .map((table) => [table, db.query(`SELECT * FROM "${table}" ORDER BY 1`).all()]),
  );
}
function guards(db: Database) {
  return (
    db
      .query(
        "SELECT name,type,tbl_name,sql FROM sqlite_schema WHERE type IN ('trigger','index') ORDER BY name",
      )
      .all() as { name: string }[]
  ).filter((row) => !ADDED.test(row.name));
}
/** Every schema object outside the four rebuilt tables and the added ones (their indexes and triggers are in `guards`). */
function untouched(db: Database) {
  return (
    db
      .query(
        `SELECT type,name,tbl_name,sql FROM sqlite_schema
       WHERE tbl_name NOT IN (${TABLES.map((t) => `'${t}'`).join(",")}) ORDER BY type,name`,
      )
      .all() as { name: string }[]
  ).filter((row) => !ADDED.test(row.name));
}
function shape(db: Database) {
  return TABLES.map((table) => ({
    table,
    columns: db.query(`PRAGMA table_info(${table})`).all(),
    foreignKeys: db.query(`PRAGMA foreign_key_list(${table})`).all(),
    indexes: db.query(`PRAGMA index_list(${table})`).all(),
  }));
}
const kindList = (kinds: readonly string[]) => kinds.map((kind) => `'${kind}'`).join(",");
/** Table SQL, normalised (whitespace, rename quoting), with the widened kind list put back. */
function tableSql(db: Database, widened: boolean) {
  return TABLES.map((table) => {
    const row = db
      .query("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?")
      .get(table) as { sql: string };
    let sql = row.sql.replace(/\s+/gu, " ").replace(/"/gu, "");
    if (widened) {
      const narrowed = sql.replaceAll(kindList([...OLD_KINDS, ...NEW_KINDS]), kindList(OLD_KINDS));
      expect(narrowed !== sql).toBe(table === "change_plans" || table === "operation_receipts");
      sql = narrowed;
    }
    return { table, sql };
  });
}
test("0126 preserves every historical row, guard and FK with enforcement on at every statement", () => {
  const db = fixture();
  try {
    const before = { rows: allRows(db), guards: guards(db), shape: shape(db) };
    const beforeSql = tableSql(db, false);
    expect(before.guards.length).toBeGreaterThan(0);
    for (const table of TABLES)
      expect((before.rows[table] as unknown[]).length).toBe(OLD_KINDS.length);
    apply(db, MIGRATION, () => {
      expect(db.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
      expect(db.query("PRAGMA defer_foreign_keys").get()).toEqual({ defer_foreign_keys: 0 });
      expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    });
    // Rows of every table, every index and trigger (byte-identical SQL) and the column/FK shape.
    expect({ rows: allRows(db), guards: guards(db), shape: shape(db) }).toEqual(before);
    // The table definitions differ in the widened kind CHECK and nothing else.
    expect(tableSql(db, true)).toEqual(beforeSql);
    expect(db.query("SELECT name FROM sqlite_schema WHERE name LIKE '%_expanded%'").all()).toEqual(
      [],
    );
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
  } finally {
    db.close();
  }
}, 30_000);

test("0126 drops only the four old command tables and changes no other object", () => {
  const db = fixture();
  try {
    const outside = untouched(db);
    const references = db.query("PRAGMA foreign_key_list(instrument_temporal_acceptances)").all();
    expect(references).toContainEqual(expect.objectContaining({ table: "operation_receipts" }));
    const dropped: string[] = [];
    apply(db, MIGRATION, (sql) => {
      const match = /^\s*DROP\s+(?:TABLE|INDEX|TRIGGER|VIEW)\s+(?:IF\s+EXISTS\s+)?"?(\w+)/iu.exec(
        sql,
      );
      if (match) dropped.push(match[1]!);
    });
    expect(dropped.sort()).toEqual([...TABLES].sort());
    expect(untouched(db)).toEqual(outside);
    // 0079's reference names the table, so it now reads the rebuilt one.
    expect(db.query("PRAGMA foreign_key_list(instrument_temporal_acceptances)").all()).toEqual(
      references,
    );
    // 0106's rowid guards are back on all four tables.
    for (const table of TABLES)
      expect(
        db
          .query("SELECT 1 AS found FROM sqlite_schema WHERE type='trigger' AND name=?")
          .get(`${table}_no_replace_rowid`),
      ).toEqual({ found: 1 });
  } finally {
    db.close();
  }
}, 30_000);

test("0126 refuses, and rolls back, a store whose temporal journal cites a receipt", () => {
  const db = fixture();
  try {
    // A row that cites a receipt is all this needs; the journal's sequence,
    // member and decision guards (0079) are not under test here.
    db.run("DROP TRIGGER instrument_temporal_acceptances_guard");
    db.run(
      `INSERT INTO instrument_temporal_acceptances(core_epoch,commit_seq,known_at,operation_id,decision_revision_id,member_count)
       VALUES('synthetic-epoch',1,'2098-01-01T00:00:00.000Z','operation-1','decision-1',1)`,
    );
    const before = {
      rows: allRows(db),
      schema: db.query("SELECT * FROM sqlite_schema ORDER BY name").all(),
    };
    expect(() => apply(db, MIGRATION)).toThrow("FOREIGN KEY");
    expect({
      rows: allRows(db),
      schema: db.query("SELECT * FROM sqlite_schema ORDER BY name").all(),
    }).toEqual(before);
  } finally {
    db.close();
  }
}, 30_000);

test("0126 accepts exactly the three setting kinds", () => {
  const db = fixture();
  try {
    for (const [index, kind] of NEW_KINDS.entries()) {
      expect(() => insertPlan(db, 50 + index, kind)).toThrow("CHECK");
      insertPlan(db, 60 + index, "identity.assign");
      expect(() => insertReceipt(db, 60 + index, kind)).toThrow("CHECK");
    }
    apply(db, MIGRATION);
    for (const [index, kind] of [...OLD_KINDS, ...NEW_KINDS].entries()) {
      insertPlan(db, index + 100, kind);
      insertReceipt(db, index + 100, kind);
    }
    insertPlan(db, 201, "identity.assign");
    for (const kind of [
      "economic-event.resolve-identity",
      "card-debit-account",
      "card-debit-account.delete",
      "card-debit-account.record ",
      "Card-debit-account.record",
      "card_debit_account.record",
      "transfer.send",
      "other",
    ]) {
      expect(() => insertPlan(db, 200, kind)).toThrow("CHECK");
      expect(() => insertReceipt(db, 201, kind)).toThrow("CHECK");
    }
    expect(() => insertReceipt(db, 300, "card-debit-account.record")).toThrow("FOREIGN KEY");
  } finally {
    db.close();
  }
}, 30_000);

test("0126 keeps append-only history and forward-only approval/publication/progress guards", () => {
  const db = fixture();
  try {
    apply(db, MIGRATION);
    for (const table of TABLES) {
      expect(() => db.run(`DELETE FROM ${table}`)).toThrow();
      expect(() => db.run(`INSERT OR REPLACE INTO ${table} SELECT * FROM ${table}`)).toThrow();
    }
    expect(() =>
      db.run("UPDATE change_plans SET kind='card-debit-account.record' WHERE plan_id=?", [
        planId(1),
      ]),
    ).toThrow("change plan is immutable except its status");
    expect(() => db.run("UPDATE approvals SET uses_remaining=uses_remaining+1")).toThrow(
      "approval is immutable except spending one use",
    );
    expect(() =>
      db.run(
        "UPDATE operation_receipts SET operation_kind='card-debit-account.end' WHERE operation_id='operation-1'",
      ),
    ).toThrow("operation receipt is immutable except its publication state");
    expect(() =>
      db.run("UPDATE decision_outbox SET processed_at='done',evidence_ref=NULL WHERE id=1"),
    ).toThrow("an outbox row is processed only with its completion evidence");
    // A plan of a new kind is guarded like every other one.
    insertPlan(db, 400, "card-debit-account.withdraw");
    expect(() => insertPlan(db, 400, "card-debit-account.withdraw")).toThrow(
      "change plan replacement is forbidden",
    );
  } finally {
    db.close();
  }
}, 30_000);

test("an interrupted 0126 rolls back the entire schema and historical graph", () => {
  const db = fixture();
  try {
    const before = {
      rows: allRows(db),
      schema: db.query("SELECT * FROM sqlite_schema ORDER BY name").all(),
    };
    expect(() =>
      apply(db, MIGRATION, (sql) => {
        if (sql.includes("RENAME TO operation_receipts"))
          throw new Error("synthetic interrupted migration");
      }),
    ).toThrow("synthetic interrupted migration");
    expect({
      rows: allRows(db),
      schema: db.query("SELECT * FROM sqlite_schema ORDER BY name").all(),
    }).toEqual(before);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    db.close();
  }
}, 30_000);
