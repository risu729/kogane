// 0178 rebuilds economic_event_revisions for the kind `trade` (ADR 0157) by
// dropping and creating it under its own name with the foreign keys deferred.
// These tests migrate a store to the migration before it, fill the table and
// every kind of child row that references it, apply 0178 statement by
// statement, and prove that only the kind and state lists changed: every row,
// rowid, index, trigger, view and foreign key stays, and a copy that loses a
// row cannot commit. Every row is synthetic.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  cardPurchaseEventId,
  cardPurchaseRevision,
  classifyCardUsage,
  recognitionKey,
} from "../../domain/src/card-purchase.ts";
import { INITIAL_IDENTITY_EPOCH } from "../../domain/src/economic-contract.ts";
import { EVENT_STATE_FAMILIES, EVENT_STATES } from "../../domain/src/events.ts";
import { cardPurchaseRecognitionWrites } from "../src/atomic/card-purchase-recognition.ts";
import {
  CORE_MIGRATIONS_URL,
  migrationFiles,
  migrationSql,
  splitSqlStatements,
} from "../src/migrations.ts";
import { applyMigration, factOf, seedCardRows } from "./card-purchase-fixture.ts";
import { sqliteD1 } from "./sqlite.ts";

const MIGRATION = "0178_trade_event_kind.sql";
const TABLE = "economic_event_revisions";
const NOW = "2098-01-01T00:00:00.000Z";
/** Every table whose rows name an event revision. */
const CHILDREN = [
  "card_purchase_recognitions",
  "economic_claims",
  "economic_event_times",
  "economic_legs",
  "economic_revision_seals",
];

function insertEvent(
  db: Database,
  eventId: string,
  revision: number,
  kind: string,
  state: string,
  rowid: number | null = null,
) {
  const decision = `decision-${eventId}-${revision}`;
  db.run(
    `INSERT INTO decision_revisions(id,subject_kind,subject_ref,revision,decision_kind,method,actor_id,operation_id,reason,evidence_refs_json,previous_revision,superseded_by,created_at)
     VALUES(?,'relation',?,?,'accept','rule','rule',NULL,'synthetic','[]',NULL,NULL,?)`,
    [decision, `event:${eventId}`, revision, NOW],
  );
  db.run(
    `INSERT INTO ${TABLE}(rowid,event_id,revision,kind,state,unknown_reason,effective_time_json,basis,evidence_support_json,decision_revision_id,superseded_by,created_at)
     VALUES(?,?,?,?,?,?,'{"kind":"unknown"}','unknown','["synthetic"]',?,NULL,?)`,
    [
      rowid,
      eventId,
      revision,
      kind,
      state,
      state === "unknown" ? "kind_undecided" : null,
      decision,
      NOW,
    ],
  );
}

/** CORE before 0178 with rows in the table and in every child of it. */
async function fixture(): Promise<Database> {
  const db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys=ON");
  for (const file of migrationFiles(CORE_MIGRATIONS_URL))
    if (file < MIGRATION) applyMigration(db, file);
  seedCardRows(db);
  // A recognised purchase: revision, legs, recognition, seal and commit row.
  const fact = factOf(1);
  const classified = classifyCardUsage(fact);
  const key = recognitionKey(fact);
  if (!classified.ok || !key) throw new Error("fixture row is not recognisable");
  const draft = await cardPurchaseRevision({
    action: "recognize",
    eventId: await cardPurchaseEventId(classified.kind, key),
    revision: 1,
    fact,
  });
  const d1 = sqliteD1(db);
  await d1.batch(
    cardPurchaseRecognitionWrites({ draft: draft!, expectedRevision: null, now: NOW }).map(
      ({ sql, binds }) => d1.prepare(sql).bind(...binds),
    ),
  );
  // Every other kind, and a superseded revision.
  for (const kind of Object.keys(EVENT_STATE_FAMILIES))
    if (kind !== "trade") insertEvent(db, `event-${kind}`, 1, kind, "unknown");
  insertEvent(db, "event-transfer", 2, "transfer", "debited");
  // A gap in the rowids, so that a copy that numbers its rows anew shows.
  insertEvent(db, "event-gap", 1, "fee", "confirmed", 1000);
  db.run(
    `UPDATE ${TABLE} SET superseded_by='event-transfer@2' WHERE event_id='event-transfer' AND revision=1`,
  );
  db.run(
    `INSERT INTO economic_event_times VALUES('event-transfer',2,'posting','{"kind":"unknown"}')`,
  );
  db.run(
    `INSERT INTO economic_claims
     SELECT 'event-transfer',2,'cash-movement',json_array(a.source_id,fr.producer_id,ses.external_id_namespace,t.source_account,t.external_id),
      NULL,?,t.id,t.parse_run_id
     FROM transaction_observations t JOIN parse_runs p ON p.id=t.parse_run_id
     JOIN fetch_artifacts a ON a.id=p.fetch_artifact_id JOIN fetch_runs fr ON fr.id=a.fetch_run_id
     JOIN acquisition_sessions ses ON ses.id=fr.acquisition_session_id WHERE t.id=2`,
    [INITIAL_IDENTITY_EPOCH],
  );
  return db;
}

const names = (db: Database): string[] =>
  (
    db
      .query(
        "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as { name: string }[]
  ).map((row) => row.name);
/** Every row of every table, and this table's rowids. */
function rows(db: Database) {
  return {
    tables: Object.fromEntries(
      names(db).map((table) => [
        table,
        db
          .query(`SELECT * FROM "${table}"`)
          .all()
          .map((row) => JSON.stringify(row))
          .sort(),
      ]),
    ),
    rowids: db.query(`SELECT rowid,event_id,revision FROM ${TABLE} ORDER BY rowid`).all(),
  };
}
/** Every schema object but the rebuilt table's own text. */
const objects = (db: Database) =>
  db
    .query(
      `SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE NOT(type='table' AND name='${TABLE}') ORDER BY type,name`,
    )
    .all();
const tableSql = (db: Database): string =>
  (db.query("SELECT sql FROM sqlite_schema WHERE name=?").get(TABLE) as { sql: string }).sql;
const foreignKeys = (db: Database) =>
  names(db).map((table) => [table, db.query(`PRAGMA foreign_key_list("${table}")`).all()]);

test("0178 changes the kind and state lists and nothing else", async () => {
  const db = await fixture();
  const before = { rows: rows(db), objects: objects(db), keys: foreignKeys(db), sql: tableSql(db) };
  const referencing = before.keys
    .filter(([, keys]) => (keys as { table: string }[]).some((key) => key.table === TABLE))
    .map(([table]) => table);
  expect(referencing).toEqual(CHILDREN);
  for (const table of [TABLE, ...CHILDREN])
    expect(before.rows.tables[table]!.length).toBeGreaterThan(0);

  applyMigration(db, MIGRATION);

  expect(rows(db)).toEqual(before.rows);
  expect(objects(db)).toEqual(before.objects);
  expect(foreignKeys(db)).toEqual(before.keys);
  expect(
    tableSql(db)
      .replace("'platform_payout','trade','unknown'", "'platform_payout','unknown'")
      .replace("'confirmed','executed','unknown'", "'confirmed','unknown'")
      .replace("  WHEN 'trade' THEN state IN ('executed','unknown')\n", ""),
  ).toBe(before.sql);
  expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  expect(db.query("PRAGMA defer_foreign_keys").get()).toEqual({ defer_foreign_keys: 0 });
  // The guards act again: a child of nothing, a parent with children, a second copy.
  expect(() => db.run(`INSERT INTO economic_event_times VALUES('nobody',1,'trade','{}')`)).toThrow(
    "economic_event_time_invalid",
  );
  expect(() => db.run(`DELETE FROM ${TABLE}`)).toThrow("append-only");
  db.close();
});

test("a trade is executed or unknown, as the domain says", async () => {
  const db = await fixture();
  expect(() => insertEvent(db, "early", 1, "trade", "executed")).toThrow("CHECK");
  applyMigration(db, MIGRATION);
  const accepted = EVENT_STATES.filter((state) => {
    try {
      insertEvent(db, `trade-${state}`, 1, "trade", state);
      return true;
    } catch {
      return false;
    }
  });
  expect(accepted).toEqual([...EVENT_STATE_FAMILIES.trade]);
  expect(() => insertEvent(db, "purchase", 1, "purchase", "executed")).toThrow("CHECK");
  // The book of holding quantities stays closed until its writer lands.
  expect(() =>
    db.run(
      `INSERT INTO economic_claims SELECT 'trade-executed',1,'security-quantity',consumption_key,alias_class,identity_epoch,observation_id,parse_run_id FROM economic_claims LIMIT 1`,
    ),
  ).toThrow("economic_claim_book_unsupported");
  db.close();
});

test("a copy that loses a referenced row cannot commit", async () => {
  const db = await fixture();
  const before = rows(db);
  const statements = splitSqlStatements(migrationSql(CORE_MIGRATIONS_URL, MIGRATION));
  const copy = statements.findIndex((sql) => sql.includes(`INSERT INTO ${TABLE}(`));
  expect(copy).toBeGreaterThan(0);
  for (const child of CHILDREN) {
    const lossy = [...statements];
    lossy[copy] = statements[copy]!.replace(
      "ORDER BY",
      `WHERE (event_id,revision)<>(SELECT event_id,revision FROM ${child} LIMIT 1) ORDER BY`,
    );
    expect(() =>
      db.transaction(() => {
        for (const sql of lossy) db.run(sql);
      })(),
    ).toThrow("FOREIGN KEY");
    expect(rows(db)).toEqual(before);
  }
  db.close();
});
