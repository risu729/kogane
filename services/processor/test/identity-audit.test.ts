import { beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { IDENTITY_AUDIT_QUERIES, validateIdentityAudit } from "../src/identity-audit.ts";
import { fullCoreDatabase } from "../../../packages/storage-d1/test/sqlite.ts";

// The first build of the migrated CORE image runs every migration; pay it
// here under its own budget, not inside whichever test first asks for a copy
// (see packages/storage-d1/test/sqlite.ts).
beforeAll(() => {
  fullCoreDatabase().close();
}, 60_000);

function fixture() {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE sources(id TEXT PRIMARY KEY); CREATE TABLE producers(id TEXT PRIMARY KEY);
    CREATE TABLE fetch_runs(id INTEGER PRIMARY KEY,producer_id TEXT,status TEXT,failure_count INTEGER,sealed INTEGER);
    CREATE TABLE fetch_artifacts(id INTEGER PRIMARY KEY,source_id TEXT,fetch_run_id INTEGER,dataset TEXT NOT NULL DEFAULT 'synthetic');
    CREATE TABLE parse_runs(id INTEGER PRIMARY KEY,fetch_artifact_id INTEGER,status TEXT,superseded_by_parse_run_id INTEGER);
    CREATE TABLE published_parse_runs(fetch_artifact_id INTEGER,parser_name TEXT,parse_run_id INTEGER UNIQUE,PRIMARY KEY(fetch_artifact_id,parser_name));
    CREATE VIEW observation_sources AS SELECT * FROM sources;
    CREATE VIEW observation_fetch_runs AS SELECT * FROM fetch_runs WHERE sealed=1;
    CREATE VIEW observation_fetch_artifacts AS SELECT a.* FROM fetch_artifacts a JOIN observation_fetch_runs f ON f.id=a.fetch_run_id;
    CREATE TABLE transaction_observations(id INTEGER PRIMARY KEY,parse_run_id INTEGER);
    CREATE TABLE balance_observations(id INTEGER PRIMARY KEY,parse_run_id INTEGER);
    CREATE TABLE position_observations(id INTEGER PRIMARY KEY,parse_run_id INTEGER);
    CREATE TABLE valuation_observations(id INTEGER PRIMARY KEY,parse_run_id INTEGER);
    CREATE TABLE trusted_vpass_card_bindings(financial_artifact_id INTEGER,financial_unit_id INTEGER,binding_artifact_id INTEGER,card_token TEXT);
    CREATE TABLE identity_vpass_bindings(identity_run_id TEXT PRIMARY KEY,financial_unit_id INTEGER,binding_artifact_id INTEGER,card_token TEXT);
    CREATE TABLE dataset_snapshot_policies(source_id TEXT,dataset TEXT,unit_scope TEXT NOT NULL DEFAULT 'run');
    CREATE TABLE observation_fetch_artifact_units(fetch_artifact_id INTEGER,unit_status TEXT);`);
  db.exec(
    readFileSync(
      new URL("../../../packages/storage-d1/migrations/core/0018_identity.sql", import.meta.url),
      "utf8",
    ),
  );
  db.exec(
    `CREATE VIEW eligible_identity_runs AS SELECT r.* FROM identity_runs r WHERE NOT EXISTS(SELECT 1 FROM identity_vpass_bindings pin WHERE pin.identity_run_id=r.id AND NOT EXISTS(SELECT 1 FROM parse_runs p JOIN trusted_vpass_card_bindings b ON b.financial_artifact_id=p.fetch_artifact_id WHERE p.id=r.parse_run_id AND b.binding_artifact_id=pin.binding_artifact_id AND b.financial_unit_id=pin.financial_unit_id AND b.card_token=pin.card_token));`,
  );
  db.exec(`INSERT INTO sources VALUES ('synthetic'),('empty-source'); INSERT INTO producers VALUES ('synthetic');
    INSERT INTO fetch_runs VALUES (1,'synthetic','success',0,1),(2,'synthetic','success',0,0),(3,'synthetic','partial',1,1);
    INSERT INTO fetch_artifacts(id,source_id,fetch_run_id) VALUES (1,'synthetic',1),(2,'synthetic',2),(3,'synthetic',3);
    INSERT INTO parse_runs VALUES (1,1,'ok',NULL),(2,1,'ok',1),(3,1,'error',NULL),(4,2,'ok',NULL),(5,3,'ok',NULL),(6,1,'ok',NULL);
    INSERT INTO published_parse_runs SELECT fetch_artifact_id,'parser-'||id,id FROM parse_runs WHERE status='ok' AND superseded_by_parse_run_id IS NULL;
    INSERT INTO transaction_observations VALUES (1,1),(2,2),(3,3),(4,4),(5,5),(6,6);
    INSERT INTO balance_observations VALUES (1,1); INSERT INTO position_observations VALUES (1,1); INSERT INTO valuation_observations VALUES (1,1);
    INSERT INTO source_accounts VALUES ('ref','synthetic','synthetic','["PRIVATE_ACCOUNT"]');
    INSERT INTO accounts VALUES ('account','PRIVATE_NAME','cash','provider-local');
    INSERT INTO account_mappings VALUES ('am1','ref',1,'account','rule','PRIVATE_REASON',1,'2099','PRIVATE_NAME','provider-local');
    INSERT INTO account_mappings VALUES ('am2','ref',2,'account','manual','PRIVATE_REASON',1,'2099','PRIVATE_NAME','identified');
    INSERT INTO instruments VALUES ('inst','money','PRIVATE_UNIT','identified');
    INSERT INTO instrument_identifiers VALUES ('ii','PRIVATE_NAMESPACE','PRIVATE_SCOPE','PRIVATE_VALUE','{}');
    INSERT INTO instrument_mappings VALUES ('im','ii',1,'inst','rule','PRIVATE_REASON',1,'2099','PRIVATE_UNIT','identified');
    INSERT INTO identity_runs VALUES ('run1',1,1,'2099'),('run2',2,1,'2099'),('run4',4,1,'2099'),('run5',5,1,'2099');
    INSERT INTO identity_observations VALUES ('t','run1','transaction',1,'ref','am1','["missing-security-identifier","PRIVATE_ISSUE"]'),('b','run1','balance',1,'ref','am1','[]'),('p','run1','position',1,'ref','am1','[]'),('v','run1','valuation',1,'ref','am1','[]'),('old','run2','transaction',2,'ref','am1','[]'),('unsealed','run4','transaction',4,'ref','am1','[]'),('partial','run5','transaction',5,'ref','am1','[]');
    INSERT INTO identity_instrument_uses VALUES ('t','unit','ii','im');
    INSERT INTO identity_run_seals VALUES ('run1',4,'2099'),('run2',1,'2099'),('run4',1,'2099'),('run5',1,'2099');`);
  return db;
}
test("aggregate audit covers all forms, pending history, current claims, and hides raw values", () => {
  const db = fixture();
  try {
    const report = validateIdentityAudit(IDENTITY_AUDIT_QUERIES.map((q) => db.query(q.sql).all()));
    const coverage = report.find((s) => s.name === "coverage")!.rows;
    expect(coverage).toHaveLength(8);
    expect(coverage).toContainEqual({
      source: "synthetic",
      kind: "transaction",
      eligible: 2,
      organized: 1,
    });
    expect(coverage).toContainEqual({
      source: "empty-source",
      kind: "valuation",
      eligible: 0,
      organized: 0,
    });
    expect(
      report
        .find((s) => s.name === "integrity")!
        .rows.every((row) =>
          Object.values(row as Record<string, number>).every((count) => count === 0),
        ),
    ).toBe(true);
    expect(report.find((s) => s.name === "account_status")!.rows).toEqual([
      { source: "synthetic", status: "identified", count: 4 },
    ]);
    expect(report.find((s) => s.name === "issues")!.rows).toContainEqual({
      source: "synthetic",
      issue: "other",
      count: 1,
    });
    expect(report.find((s) => s.name === "pending_parses")!.rows).toContainEqual({
      source: "synthetic",
      lineage: "current",
      eligible_parses: 2,
      pending_parses: 1,
    });
    expect(report.find((s) => s.name === "pending_parses")!.rows).toContainEqual({
      source: "synthetic",
      lineage: "historical",
      eligible_parses: 1,
      pending_parses: 0,
    });
    expect(JSON.stringify(report)).not.toContain("PRIVATE_");
  } finally {
    db.close();
  }
});
test("issues the identity store itself records are named, not folded into other", () => {
  const db = fixture();
  try {
    // `identifyParse` appends this closed code when a still-effective manual
    // decision on a run-scoped Vpass reference outranks the token mapping.
    db.exec(`INSERT INTO identity_runs VALUES ('run6',6,1,'2099');
      INSERT INTO identity_observations VALUES ('t6','run6','transaction',6,'ref','am1','["manual-run-scoped-account-mapping-preserved"]');
      INSERT INTO identity_run_seals VALUES ('run6',1,'2099');`);
    const report = validateIdentityAudit(IDENTITY_AUDIT_QUERIES.map((q) => db.query(q.sql).all()));
    expect(report.find((s) => s.name === "issues")!.rows).toContainEqual({
      source: "synthetic",
      issue: "manual-run-scoped-account-mapping-preserved",
      count: 1,
    });
  } finally {
    db.close();
  }
});
test("audit refuses unknown output fields, unsafe counts and excess cardinality", () => {
  const empty = () => IDENTITY_AUDIT_QUERIES.map(() => [] as unknown[]);
  for (const entry of [
    { amount: 123 },
    { count: -1 },
    { count: Number.MAX_SAFE_INTEGER + 1 },
    { source: "private/account" },
  ]) {
    const rows = empty();
    rows[0] = [entry];
    expect(() => validateIdentityAudit(rows)).toThrow();
  }
  const rows = empty();
  rows[0] = Array(1001).fill({ count: 0 });
  expect(() => validateIdentityAudit(rows)).toThrow();
  expect(IDENTITY_AUDIT_QUERIES.every((q) => /^(WITH|SELECT)/.test(q.sql))).toBe(true);
});
test("pending policy matches projection: only trusted Vpass bindings require policy two", () => {
  const db = fixture();
  try {
    db.exec(`INSERT INTO sources VALUES ('vpass');
      INSERT INTO fetch_artifacts(id,source_id,fetch_run_id) VALUES (7,'vpass',1),(8,'vpass',1);
      INSERT INTO parse_runs VALUES (7,7,'ok',NULL),(8,8,'ok',NULL);
      INSERT INTO published_parse_runs VALUES (7,'parser-7',7),(8,'parser-8',8);
      INSERT INTO trusted_vpass_card_bindings VALUES (7,7,17,'PRIVATE_CARD');
      INSERT INTO identity_runs VALUES ('vp7',7,1,'2099'),('vp8',8,1,'2099');
      INSERT INTO identity_run_seals VALUES ('vp7',0,'2099'),('vp8',0,'2099');`);
    const query = IDENTITY_AUDIT_QUERIES.find((q) => q.name === "pending_parses")!;
    expect(db.query(query.sql).all()).toContainEqual({
      source: "vpass",
      lineage: "current",
      eligible_parses: 2,
      pending_parses: 1,
    });
    db.exec(
      `INSERT INTO identity_runs VALUES ('vp7v2',7,2,'2099'); INSERT INTO identity_run_seals VALUES ('vp7v2',0,'2099');`,
    );
    expect(db.query(query.sql).all()).toContainEqual({
      source: "vpass",
      lineage: "current",
      eligible_parses: 2,
      pending_parses: 0,
    });
    // Other sources retain baseline one even though the latest Vpass policy is two.
    expect(db.query(query.sql).all()).toContainEqual({
      source: "synthetic",
      lineage: "historical",
      eligible_parses: 1,
      pending_parses: 0,
    });
  } finally {
    db.close();
  }
});
test("SBI Shinsei policy-1 runs count as pending until policy 2 reclassifies the board (ADR 0076)", () => {
  const db = fixture();
  const rows = (name: string) =>
    db
      .query<Record<string, unknown>, []>(IDENTITY_AUDIT_QUERIES.find((q) => q.name === name)!.sql)
      .all();
  try {
    // One published parse with an account balance and a board valuation,
    // mapped by a sealed policy-1 run exactly as policy 1 recorded them.
    db.exec(`INSERT INTO sources VALUES ('sbi-shinsei-bank');
      INSERT INTO fetch_artifacts(id,source_id,fetch_run_id) VALUES (9,'sbi-shinsei-bank',1);
      INSERT INTO parse_runs VALUES (9,9,'ok',NULL);
      INSERT INTO published_parse_runs VALUES (9,'parser-9',9);
      INSERT INTO balance_observations VALUES (9,9); INSERT INTO valuation_observations VALUES (9,9);
      INSERT INTO source_accounts VALUES ('shacct','sbi-shinsei-bank','synthetic','["PRIVATE_ACCOUNT","unit","JPY"]'),('shboard','sbi-shinsei-bank','synthetic','["sbi-shinsei:fx-board","unit","USD"]');
      INSERT INTO accounts VALUES ('shacct-e','PRIVATE_NAME','deposit','provider-local'),('shboard-e','PRIVATE_NAME','deposit','provider-local');
      INSERT INTO account_mappings VALUES ('sham1','shacct',1,'shacct-e','rule','provider-account-reference-with-native-unit',1,'2099','PRIVATE_NAME','provider-local'),('shbm1','shboard',1,'shboard-e','rule','provider-account-reference-with-native-unit',1,'2099','PRIVATE_NAME','provider-local');
      INSERT INTO identity_runs VALUES ('sh1',9,1,'2099');
      INSERT INTO identity_observations VALUES ('sh1b','sh1','balance',9,'shacct','sham1','[]'),('sh1v','sh1','valuation',9,'shboard','shbm1','[]');
      INSERT INTO identity_run_seals VALUES ('sh1',2,'2099');`);
    expect(rows("pending_parses")).toContainEqual({
      source: "sbi-shinsei-bank",
      lineage: "current",
      eligible_parses: 1,
      pending_parses: 1,
    });
    expect(rows("account_status").filter((r) => r.source === "sbi-shinsei-bank")).toEqual([
      { source: "sbi-shinsei-bank", status: "provider-local", count: 2 },
    ]);
    // The policy-2 run appends revisions of the same source accounts; the
    // policy-1 rows stay as recorded.
    db.exec(`INSERT INTO account_mappings VALUES ('sham2','shacct',2,'shacct-e','rule','provider-account-reference-with-native-unit',2,'2099','PRIVATE_NAME','provider-local'),('shbm2','shboard',2,'shboard-e','rule','provider-fx-board-quotes-not-an-account',2,'2099','PRIVATE_NAME','aggregate');
      INSERT INTO identity_runs VALUES ('sh2',9,2,'2099');
      INSERT INTO identity_observations VALUES ('sh2b','sh2','balance',9,'shacct','sham2','[]'),('sh2v','sh2','valuation',9,'shboard','shbm2','[]');
      INSERT INTO identity_run_seals VALUES ('sh2',2,'2099');`);
    expect(rows("pending_parses")).toContainEqual({
      source: "sbi-shinsei-bank",
      lineage: "current",
      eligible_parses: 1,
      pending_parses: 0,
    });
    expect(rows("account_status").filter((r) => r.source === "sbi-shinsei-bank")).toEqual([
      { source: "sbi-shinsei-bank", status: "aggregate", count: 1 },
      { source: "sbi-shinsei-bank", status: "provider-local", count: 1 },
    ]);
    const report = validateIdentityAudit(IDENTITY_AUDIT_QUERIES.map((q) => db.query(q.sql).all()));
    expect(
      report
        .find((s) => s.name === "integrity")!
        .rows.every((row) =>
          Object.values(row as Record<string, number>).every((count) => count === 0),
        ),
    ).toBe(true);
    expect(JSON.stringify(report)).not.toContain("PRIVATE_");
  } finally {
    db.close();
  }
});
test("only MyJCB J-POINT captures sealed at policy 1 count as pending (ADR 0089)", () => {
  const db = fixture();
  try {
    db.exec(`INSERT INTO sources VALUES ('myjcb');
      INSERT INTO fetch_artifacts(id,source_id,fetch_run_id,dataset) VALUES (10,'myjcb',1,'jpoint-balance'),(11,'myjcb',1,'statement-history');
      INSERT INTO parse_runs VALUES (10,10,'ok',NULL),(11,11,'ok',NULL);
      INSERT INTO published_parse_runs VALUES (10,'parser-10',10),(11,'parser-11',11);
      INSERT INTO identity_runs VALUES ('mj10',10,1,'2099'),('mj11',11,1,'2099');
      INSERT INTO identity_run_seals VALUES ('mj10',0,'2099'),('mj11',0,'2099');`);
    const query = IDENTITY_AUDIT_QUERIES.find((q) => q.name === "pending_parses")!;
    expect(db.query(query.sql).all()).toContainEqual({
      source: "myjcb",
      lineage: "current",
      eligible_parses: 2,
      pending_parses: 1,
    });
  } finally {
    db.close();
  }
});
test("only SBI foreign trade, positions and cash balances captures sealed below policy 3 count as pending (ADR 0117)", () => {
  const db = fixture();
  try {
    // Pending: trades and balances sealed at 1, positions sealed at 2 (ADR 0113)
    // and positions sealed at 1. Not pending: a positions parse sealed at 3, the
    // foreign cash history and a domestic capture sealed at 1.
    db.exec(`INSERT INTO sources VALUES ('sbi-securities');
      INSERT INTO fetch_artifacts(id,source_id,fetch_run_id,dataset) VALUES (20,'sbi-securities',1,'foreign-cash-positions'),(21,'sbi-securities',1,'foreign-trade-records'),(22,'sbi-securities',1,'domestic-cash-positions'),(23,'sbi-securities',1,'foreign-cash-balances'),(24,'sbi-securities',1,'foreign-cash-history'),(25,'sbi-securities',1,'foreign-cash-positions'),(26,'sbi-securities',1,'foreign-cash-positions');
      INSERT INTO parse_runs VALUES (20,20,'ok',NULL),(21,21,'ok',NULL),(22,22,'ok',NULL),(23,23,'ok',NULL),(24,24,'ok',NULL),(25,25,'ok',NULL),(26,26,'ok',NULL);
      INSERT INTO published_parse_runs VALUES (20,'parser-20',20),(21,'parser-21',21),(22,'parser-22',22),(23,'parser-23',23),(24,'parser-24',24),(25,'parser-25',25),(26,'parser-26',26);
      INSERT INTO identity_runs VALUES ('sb20',20,1,'2099'),('sb21',21,1,'2099'),('sb22',22,1,'2099'),('sb23',23,1,'2099'),('sb24',24,1,'2099'),('sb25',25,2,'2099'),('sb26',26,3,'2099');
      INSERT INTO identity_run_seals VALUES ('sb20',0,'2099'),('sb21',0,'2099'),('sb22',0,'2099'),('sb23',0,'2099'),('sb24',0,'2099'),('sb25',0,'2099'),('sb26',0,'2099');`);
    const query = IDENTITY_AUDIT_QUERIES.find((q) => q.name === "pending_parses")!;
    expect(db.query(query.sql).all()).toContainEqual({
      source: "sbi-securities",
      lineage: "current",
      eligible_parses: 7,
      pending_parses: 4,
    });
  } finally {
    db.close();
  }
});
test("only SMBC AUD balance captures sealed at policy 1 count as pending (ADR 0118)", () => {
  const db = fixture();
  try {
    db.exec(`INSERT INTO sources VALUES ('smbc-bank');
      INSERT INTO fetch_artifacts(id,source_id,fetch_run_id,dataset) VALUES (30,'smbc-bank',1,'foreign-ordinary-aud-balance'),(31,'smbc-bank',1,'foreign-ordinary-aud-history'),(32,'smbc-bank',1,'balance-normalized');
      INSERT INTO parse_runs VALUES (30,30,'ok',NULL),(31,31,'ok',NULL),(32,32,'ok',NULL);
      INSERT INTO published_parse_runs VALUES (30,'parser-30',30),(31,'parser-31',31),(32,'parser-32',32);
      INSERT INTO identity_runs VALUES ('sm30',30,1,'2099'),('sm31',31,1,'2099'),('sm32',32,1,'2099');
      INSERT INTO identity_run_seals VALUES ('sm30',0,'2099'),('sm31',0,'2099'),('sm32',0,'2099');`);
    const query = IDENTITY_AUDIT_QUERIES.find((q) => q.name === "pending_parses")!;
    expect(db.query(query.sql).all()).toContainEqual({
      source: "smbc-bank",
      lineage: "current",
      eligible_parses: 3,
      pending_parses: 1,
    });
  } finally {
    db.close();
  }
});
test("the scopeless security issue is an audited code, not `other`", () => {
  const db = fixture();
  try {
    db.exec(`INSERT INTO identity_runs VALUES ('run6',6,1,'2099');
      INSERT INTO identity_observations VALUES ('t6','run6','transaction',6,'ref','am1','["missing-security-scope"]');
      INSERT INTO identity_run_seals VALUES ('run6',1,'2099');`);
    const query = IDENTITY_AUDIT_QUERIES.find((q) => q.name === "issues")!;
    expect(db.query(query.sql).all()).toContainEqual({
      source: "synthetic",
      issue: "missing-security-scope",
      count: 1,
    });
  } finally {
    db.close();
  }
});
test("audit detects duplicate and ineligible exposure if a current view regresses", () => {
  const db = fixture();
  try {
    db.exec(`DROP VIEW current_identity_observations;
      CREATE VIEW current_identity_observations AS
      SELECT o.*,r.parse_run_id FROM identity_observations o JOIN identity_runs r ON r.id=o.identity_run_id
      UNION ALL SELECT o.*,r.parse_run_id FROM identity_observations o JOIN identity_runs r ON r.id=o.identity_run_id;`);
    const report = validateIdentityAudit(IDENTITY_AUDIT_QUERIES.map((q) => db.query(q.sql).all()));
    expect(report.find((s) => s.name === "integrity")!.rows[0]).toMatchObject({
      duplicate_current_observation: 7,
      ineligible_current_observation: 6,
    });
    expect(JSON.stringify(report)).not.toContain("PRIVATE_");
  } finally {
    db.close();
  }
});
test("all queries compile against the complete production schema without compound-select expansion limits", () => {
  const db = fullCoreDatabase();
  try {
    const report = validateIdentityAudit(IDENTITY_AUDIT_QUERIES.map((q) => db.query(q.sql).all()));
    const plan = db
      .query<{ detail: string }, []>(
        `EXPLAIN QUERY PLAN ${IDENTITY_AUDIT_QUERIES.find((q) => q.name === "instrument_status")!.sql}`,
      )
      .all()
      .map((r) => r.detail);
    expect(plan).toContain("MATERIALIZE c");
    expect(plan).toContain("MATERIALIZE eligible");
    expect(plan).toContain("MATERIALIZE uses");
    const coveragePlan = db
      .query<{ detail: string }, []>(
        `EXPLAIN QUERY PLAN ${IDENTITY_AUDIT_QUERIES.find((q) => q.name === "coverage")!.sql}`,
      )
      .all()
      .map((r) => r.detail);
    expect(
      coveragePlan.some((s) => s.startsWith("SEARCH current_keys ") && s.includes("AUTOMATIC")),
    ).toBe(true);
    expect(coveragePlan.some((s) => s === "SCAN current_keys")).toBe(false);
    const pinPlan = db
      .query<{ detail: string }, []>(
        `EXPLAIN QUERY PLAN ${IDENTITY_AUDIT_QUERIES.find((q) => q.name === "vpass_pins")!.sql}`,
      )
      .all()
      .map((r) => r.detail);
    for (const alias of ["v", "pin", "c"])
      expect(
        pinPlan.some((s) =>
          s.startsWith(`SEARCH ${alias} USING AUTOMATIC COVERING INDEX (identity_run_id=?`),
        ),
      ).toBe(true);
    expect(
      pinPlan.some((s) =>
        s.includes(
          "SEARCH pin USING AUTOMATIC COVERING INDEX (identity_run_id=? AND card_token=?)",
        ),
      ),
    ).toBe(true);
    expect(
      report
        .find((s) => s.name === "integrity")!
        .rows.every((row) =>
          Object.values(row as Record<string, number>).every((count) => count === 0),
        ),
    ).toBe(true);
  } finally {
    db.close();
  }
});

test("Vpass audit separates revoked retained evidence from invalid current exposure", () => {
  const db = fixture();
  const rows = (name: string) =>
    db.query(IDENTITY_AUDIT_QUERIES.find((q) => q.name === name)!.sql).all();
  try {
    db.exec(`INSERT INTO sources VALUES ('vpass');
      INSERT INTO fetch_artifacts(id,source_id,fetch_run_id) VALUES (7,'vpass',1),(8,'vpass',1);
      INSERT INTO parse_runs VALUES (7,7,'ok',NULL),(8,8,'ok',7);
      INSERT INTO published_parse_runs VALUES (7,'parser-7',7);
      INSERT INTO transaction_observations VALUES (7,7),(8,8);
      INSERT INTO trusted_vpass_card_bindings VALUES (7,7,17,'PRIVATE_CARD'),(8,8,18,'PRIVATE_CARD');
      INSERT INTO source_accounts VALUES ('vpref','vpass','synthetic','["vpass:card","PRIVATE_CARD"]');
      INSERT INTO account_mappings VALUES ('vpam','vpref',1,'account','rule','PRIVATE_REASON',1,'2099','PRIVATE_NAME','provider-local');
      INSERT INTO identity_runs VALUES ('vp7',7,1,'2099'),('vp7v2',7,2,'2099'),('vp8',8,1,'2099'),('vp8v2',8,2,'2099');
      INSERT INTO identity_vpass_bindings VALUES ('vp7v2',7,17,'PRIVATE_CARD'),('vp8v2',8,18,'PRIVATE_CARD');
      INSERT INTO identity_observations VALUES ('vp7o','vp7','transaction',7,'vpref','vpam','[]'),('vp7v2o','vp7v2','transaction',7,'vpref','vpam','[]'),('vp8o','vp8','transaction',8,'vpref','vpam','[]'),('vp8v2o','vp8v2','transaction',8,'vpref','vpam','[]');
      INSERT INTO identity_run_seals VALUES ('vp7',1,'2099'),('vp7v2',1,'2099'),('vp8',1,'2099'),('vp8v2',1,'2099');
      DROP VIEW current_identity_observations;
      CREATE VIEW current_identity_observations AS SELECT o.*,r.parse_run_id FROM identity_observations o JOIN eligible_identity_runs r ON r.id=o.identity_run_id JOIN published_parse_runs pub ON pub.parse_run_id=r.parse_run_id WHERE NOT EXISTS(SELECT 1 FROM eligible_identity_runs newer JOIN identity_run_seals s ON s.identity_run_id=newer.id WHERE newer.parse_run_id=r.parse_run_id AND newer.policy_version>r.policy_version);`);
    expect(rows("vpass_coverage")).toEqual([
      {
        lineage: "current",
        trusted_eligible_parses: 1,
        trusted_eligible_artifacts: 1,
        sealed_pinned_parses: 1,
      },
      {
        lineage: "historical",
        trusted_eligible_parses: 1,
        trusted_eligible_artifacts: 1,
        sealed_pinned_parses: 1,
      },
    ]);
    expect(rows("vpass_pins")[0]).toMatchObject({
      retained_pins: 2,
      revoked_pins: 0,
      trusted_current_observations: 1,
      pinned_current_observations: 1,
      distinct_current_card_tokens: 1,
      invalid_current_pin_exposures: 0,
    });
    db.exec("DELETE FROM trusted_vpass_card_bindings WHERE financial_artifact_id=8");
    expect(rows("vpass_pins")[0]).toMatchObject({
      revoked_pins: 1,
      invalid_current_pin_exposures: 0,
    });
    expect(rows("pending_parses")).toContainEqual({
      source: "vpass",
      lineage: "historical",
      eligible_parses: 1,
      pending_parses: 0,
    });
    // Same-version pin invalidated by different trusted evidence must not hide pending work.
    db.exec(
      "UPDATE trusted_vpass_card_bindings SET card_token='PRIVATE_REPLACEMENT' WHERE financial_artifact_id=7",
    );
    expect(rows("pending_parses")).toContainEqual({
      source: "vpass",
      lineage: "current",
      eligible_parses: 1,
      pending_parses: 1,
    });
    expect(rows("vpass_pins")[0]).toMatchObject({
      revoked_pins: 2,
      invalid_current_pin_exposures: 0,
    });
    db.exec(
      `DROP VIEW current_identity_observations; CREATE VIEW current_identity_observations AS SELECT o.*,r.parse_run_id FROM identity_observations o JOIN identity_runs r ON r.id=o.identity_run_id WHERE r.id='vp7v2';`,
    );
    expect(rows("vpass_pins")[0]).toMatchObject({ invalid_current_pin_exposures: 1 });
    expect(JSON.stringify(rows("vpass_pins"))).not.toContain("PRIVATE_");
  } finally {
    db.close();
  }
});
