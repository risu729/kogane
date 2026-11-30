import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { CARD_OWNERSHIP_CANDIDATE_SQL, queryCardOwnership } from "../src/query/card-ownership.ts";
import { LEGACY_CARD_OWNERSHIP_CANDIDATE_SQL } from "./card-settlement-readiness-legacy-sql.ts";
import { settlementFacts } from "./card-settlement-fixture.ts";
import type { SqlExecutor } from "../../read-model/src/reader.ts";
const databases: Database[] = [];
function fixture() {
  const db = new Database(":memory:");
  databases.push(db);
  db.exec(`CREATE TABLE card_settlement_reviews(id TEXT,facts_json TEXT,revision INTEGER,status TEXT);
 CREATE TABLE card_settlement_readiness(id TEXT,statement_current INTEGER,bank_current INTEGER);
 CREATE TABLE current_identity_observations(kind TEXT,observation_id INTEGER,parse_run_id INTEGER,source_account_id TEXT);
 CREATE TABLE current_account_mappings(id TEXT,source_account_id TEXT,account_id TEXT,revision INTEGER,status TEXT);
 CREATE TABLE accounts(id TEXT,role TEXT,status TEXT);
 CREATE TABLE account_mapping_roles(account_mapping_id TEXT PRIMARY KEY,role TEXT);
 CREATE VIEW account_mappings AS SELECT id,source_account_id,account_id,revision,method FROM current_account_mappings;
 CREATE TABLE entity_relations(id TEXT,kind TEXT,from_ref TEXT,to_ref TEXT,status TEXT,valid_from TEXT,valid_to TEXT,evidence_refs_json TEXT,decision_revision_id TEXT);
 CREATE TABLE decision_revisions(id TEXT,superseded_by TEXT);
 INSERT INTO card_settlement_readiness VALUES('one',1,1);
 INSERT INTO current_identity_observations VALUES('balance',11,1,'sa-card'),('transaction',12,2,'sa-bank');
 INSERT INTO current_account_mappings VALUES('mapping-card','sa-card','acct-card',1,'provider-local'),('mapping-bank','sa-bank','acct-bank',2,'provider-local');
 INSERT INTO accounts VALUES('acct-card','card-statement','provider-local'),('acct-bank','deposit','provider-local');
 ALTER TABLE current_account_mappings ADD COLUMN method TEXT NOT NULL DEFAULT 'rule';`);
  db.prepare("INSERT INTO card_settlement_reviews VALUES('one',?,0,'proposed')").run(
    JSON.stringify(settlementFacts(true)),
  );
  // The stub table stands in for the readiness view, so the keyed candidate
  // read runs as the shipped text over it; card-settlement-review-differential.test.ts
  // proves the two equal on the complete schema.
  const text = (query: string): string =>
    query === CARD_OWNERSHIP_CANDIDATE_SQL ? LEGACY_CARD_OWNERSHIP_CANDIDATE_SQL : query;
  const sql: SqlExecutor = {
    async all<T>(query: string, args: readonly unknown[]): Promise<T[]> {
      expect(query.trimStart()).toMatch(/^(?:SELECT|WITH)\b/);
      return db.prepare(text(query)).all(...(args as (string | number | null)[])) as T[];
    },
    async first<T>(query: string, args: readonly unknown[]): Promise<T | null> {
      return db.prepare(text(query)).get(...(args as (string | number | null)[])) as T | null;
    },
  };
  return { db, sql };
}
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});
test("unknown ownership exposes current accounts and exact evidence without a default owner", async () => {
  const { db, sql } = fixture();
  const result = await queryCardOwnership(sql, "one");
  expect(result?.sides[0]).toMatchObject({
    accountId: "acct-card",
    mappingRevision: 1,
    ownershipRevision: 0,
    claims: [],
    blockers: [],
    selfDeclarationBlockers: [],
    ownerDefaultBlockers: [],
    evidenceRefs: [
      "card-settlement:one",
      "balance:11",
      "parse_run:1",
      "account_mapping:mapping-card",
    ],
  });
  expect(result?.sides[1]?.mappingRevision).toBe(2);
  expect(db.query("SELECT count(*) AS n FROM entity_relations").get()).toEqual({ n: 0 });
  expect(await queryCardOwnership(sql, "missing")).toBeNull();
});
test("changed account mapping and either stale source block an ownership decision", async () => {
  const { db, sql } = fixture();
  db.exec(
    "UPDATE current_account_mappings SET account_id='changed' WHERE source_account_id='sa-card'; UPDATE card_settlement_readiness SET bank_current=0;",
  );
  const result = await queryCardOwnership(sql, "one");
  expect(result?.sides[0]?.blockers).toContain("account_context_changed");
  expect(result?.sides.every((side) => side.blockers.includes("source_changed"))).toBe(true);
});
test("all alias and rejected history counts pin freshness while only latest party claims are displayed", async () => {
  const { db, sql } = fixture();
  db.exec(`INSERT INTO decision_revisions VALUES('d1',NULL),('d2',NULL),('d3',NULL);
 INSERT INTO entity_relations VALUES('r1','liable_party','acct-card','party:本人A','accepted',NULL,NULL,'[]','d1');
 INSERT INTO entity_relations VALUES('r2','liable_party','account:acct-card','party:本人A','rejected',NULL,NULL,'[]','d2');
 INSERT INTO entity_relations VALUES('r3','liable_party','account:acct-card','party:本人B','accepted','2026-01-01',NULL,'[]','d3');`);
  const side = (await queryCardOwnership(sql, "one"))!.sides[0]!;
  expect(side.ownershipRevision).toBe(3);
  expect(side.claims).toHaveLength(2);
  expect(side.claims.map((c) => c.id)).toEqual(["r3", "r2"]);
  expect(side.claims[0]?.validFrom).toBe("2026-01-01");
  expect(side.blockers).toEqual([]);
  expect(side.selfDeclarationBlockers).toEqual(["ownership_claims_require_review"]);
});
test("a proposal recorded after a decision leaves the decision displayed (ADR 0017's amendment of 2026-11-06)", async () => {
  const { db, sql } = fixture();
  db.exec(`INSERT INTO decision_revisions VALUES('d1',NULL),('d2',NULL),('d3',NULL),('d4',NULL);
 INSERT INTO entity_relations VALUES('r1','liable_party','acct-card','party:本人A','accepted',NULL,NULL,'[]','d1');
 INSERT INTO entity_relations VALUES('r2','liable_party','account:acct-card','party:本人A','proposed',NULL,NULL,'[]','d2');
 INSERT INTO entity_relations VALUES('r3','liable_party','account:acct-card','party:本人B','proposed',NULL,NULL,'[]','d3');
 INSERT INTO entity_relations VALUES('r4','liable_party','account:acct-card','party:本人B','proposed',NULL,NULL,'[]','d4');`);
  const side = (await queryCardOwnership(sql, "one"))!.sides[0]!;
  // Every row still moves the pin.
  expect(side.ownershipRevision).toBe(4);
  // The accepted owner the readers adopt stays shown, so it can be rejected;
  // an owner with only proposals shows its newest one.
  expect(side.claims.map((c) => [c.id, c.status])).toEqual([
    ["r4", "proposed"],
    ["r1", "accepted"],
  ]);
});
test("a recorded contradiction prevents only the self-declared fallback", async () => {
  const { db, sql } = fixture();
  db.exec(
    `INSERT INTO entity_relations VALUES('conflict','contradicts','parse_run:1','other','accepted',NULL,NULL,'[]',NULL)`,
  );
  const result = await queryCardOwnership(sql, "one");
  expect(result!.sides[0]!.blockers).toEqual([]);
  expect(result!.sides[0]!.selfDeclarationBlockers).toEqual(["contrary_evidence_recorded"]);
  expect(result!.sides[1]!.selfDeclarationBlockers).toEqual([]);
});
test("ambiguous mappings and terminal candidates remain read-only", async () => {
  const { db, sql } = fixture();
  db.exec(
    "INSERT INTO current_account_mappings(id,source_account_id,account_id,revision,status) VALUES('other','sa-card','other',3,'provider-local'); UPDATE card_settlement_reviews SET status='rejected',revision=1;",
  );
  const side = (await queryCardOwnership(sql, "one"))!.sides[0]!;
  expect(side.accountId).toBeNull();
  expect(side.evidenceRefs).toEqual([]);
  expect(side.blockers).toEqual(["candidate_not_proposed", "account_mapping_unresolved"]);
});

test("duplicate current identity rows do not become a falsely unique mapping", async () => {
  const { db, sql } = fixture();
  db.exec("INSERT INTO current_identity_observations VALUES('balance',11,1,'sa-card')");
  const side = (await queryCardOwnership(sql, "one"))!.sides[0]!;
  expect(side.accountId).toBeNull();
  expect(side.blockers).toContain("account_mapping_unresolved");
  expect(side.evidenceRefs).toEqual([]);
});

test("aggregate, unresolved and wrong-role accounts cannot use self-declaration", async () => {
  for (const change of [
    "UPDATE accounts SET role='card-statement-aggregate' WHERE id='acct-card'",
    "UPDATE current_account_mappings SET status='aggregate' WHERE account_id='acct-card'",
    "UPDATE accounts SET role='deposit' WHERE id='acct-card'",
    "UPDATE current_account_mappings SET status='unresolved' WHERE account_id='acct-card'",
    // The current revision's recorded role decides over the entity's.
    "INSERT INTO account_mapping_roles VALUES('mapping-card','deposit')",
  ]) {
    const { db, sql } = fixture();
    db.exec(change);
    const result = await queryCardOwnership(sql, "one");
    expect(result!.sides[0]!.blockers).toEqual([]);
    expect(result!.sides[0]!.selfDeclarationBlockers).toEqual(["single_account_scope_unconfirmed"]);
    expect(result!.sides[1]!.selfDeclarationBlockers).toEqual([]);
  }
});

test("a reclassified account is admitted by its current mapping, whatever the first run wrote on the entity (#1599)", async () => {
  const { db, sql } = fixture();
  // The entity keeps the first run's placeholder; the current rule revision
  // says provider-local and recorded its plan's role.
  db.exec("UPDATE accounts SET role='source-account',status='unresolved' WHERE id='acct-card'");
  expect((await queryCardOwnership(sql, "one"))!.sides[0]!.selfDeclarationBlockers).toEqual([
    "single_account_scope_unconfirmed",
  ]);
  db.exec("INSERT INTO account_mapping_roles VALUES('mapping-card','card-statement')");
  const side = (await queryCardOwnership(sql, "one"))!.sides[0]!;
  expect(side.blockers).toEqual([]);
  expect(side.selfDeclarationBlockers).toEqual([]);
});
