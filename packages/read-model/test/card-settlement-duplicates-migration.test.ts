// CORE migration 0123 (ADR 0138, amendment 2026-12-11): the undecided card
// settlement candidates that only repeat a later or decided candidate of the
// same pair are deleted once; every pair keeps a candidate, and nothing decided
// or cited is touched. The random settlement stores hold candidates on the
// complete schema; each test copies some of them the way the sweep did before
// ADR 0138 (a re-capture proposed the same pair again) and runs the migration's
// statements again on that store.
import type { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import {
  CORE_MIGRATIONS_URL,
  migrationSql,
  splitSqlStatements,
} from "../../storage-d1/src/migrations.ts";
import { fromTemplate } from "./schema-template.ts";
import { randomSettlementStore } from "./card-settlement-random-store.ts";

const MIGRATION = "0123_card_settlement_duplicate_candidates.sql";
const SEEDS = [1, 2, 3, 4, 5, 6];

interface Row {
  id: string;
  statement_key: string;
  bank_key: string;
  statement_observation_id: number;
  statement_parse_run_id: number;
  bank_observation_id: number;
  bank_parse_run_id: number;
  policy_release: string;
  facts_json: string;
  created_at: string;
}

function migrate(db: Database): void {
  db.transaction(() => {
    for (const sql of splitSqlStatements(migrationSql(CORE_MIGRATIONS_URL, MIGRATION))) db.run(sql);
  })();
}

const ids = (db: Database): string[] =>
  db
    .query<{ id: string }, []>("SELECT id FROM card_settlement_candidates ORDER BY rowid")
    .all()
    .map((row) => row.id);

function undecided(db: Database): Row[] {
  return db
    .query<Row, []>(
      `SELECT c.* FROM card_settlement_candidates c
       WHERE NOT EXISTS(SELECT 1 FROM card_settlement_decisions d WHERE d.proposal_id=c.id) ORDER BY c.rowid`,
    )
    .all();
}

function decided(db: Database, status: string): Row[] {
  return db
    .query<Row, [string]>(
      `SELECT c.* FROM card_settlement_candidates c
       WHERE (SELECT d.status FROM card_settlement_decisions d WHERE d.proposal_id=c.id
        ORDER BY d.revision DESC LIMIT 1)=? ORDER BY c.rowid`,
    )
    .all(status);
}

let sequence = 0;
/**
 * Inserts a copy of `row` with its own id and digest, and `facts` changed by
 * `change`; `rowid` places it (a negative one comes before every stored row;
 * not -1, which a BEFORE INSERT trigger sees as the rowid of any automatic insert),
 * `policy` gives it another policy release.
 */
function copy(
  db: Database,
  row: Row,
  change: (facts: Record<string, unknown>) => void = () => {},
  options: { rowid?: number; policy?: string } = {},
): string {
  sequence += 1;
  const id = `cs_copy_${sequence}`;
  const facts = JSON.parse(row.facts_json) as Record<string, unknown>;
  change(facts);
  db.query(
    `INSERT INTO card_settlement_candidates(rowid,id,statement_key,bank_key,statement_observation_id,statement_parse_run_id,
      bank_observation_id,bank_parse_run_id,policy_release,facts_json,proposal_digest,created_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    options.rowid ?? null,
    id,
    row.statement_key,
    row.bank_key,
    row.statement_observation_id,
    row.statement_parse_run_id,
    row.bank_observation_id,
    row.bank_parse_run_id,
    options.policy ?? row.policy_release,
    JSON.stringify(facts),
    sequence.toString(16).padStart(64, "e"),
    "2026-12-01T00:00:00Z",
  );
  return id;
}

/** Every case gets fresh bytes including all the migrated tables, triggers
 * and that seed's candidates. Foreign key enforcement is per connection. */
function settlementCopy(seed: number): Database {
  const db = fromTemplate(
    `migration-0123-settlements-${seed}`,
    () => randomSettlementStore(seed, new Set()).db,
  );
  db.exec("PRAGMA foreign_keys=ON");
  return db;
}

/** A store and one undecided candidate of it whose facts are an object, or null. */
function storeWith(seed: number): { db: Database; first: Row } | null {
  const db = settlementCopy(seed);
  const first = undecided(db).find((row) => {
    const facts = JSON.parse(row.facts_json) as unknown;
    return typeof facts === "object" && facts !== null && "statement" in facts;
  });
  if (first !== undefined) return { db, first };
  db.close();
  return null;
}

describe("migration 0123 deletes repeated undecided settlement candidates", () => {
  // Each migration case starts from one of six deterministic stores. The
  // migration itself still runs on the copies inside each case.
  beforeAll(() => {
    for (const seed of SEEDS) settlementCopy(seed).close();
  }, 60_000);

  test("a copy retains foreign keys and cannot change another case's starting candidates", () => {
    const { db, first } = storeWith(SEEDS[0]!)!;
    const original = ids(db);
    expect(db.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
    const added = copy(db, first);
    expect(ids(db)).toContain(added);
    db.close();
    const fresh = settlementCopy(SEEDS[0]!);
    expect(ids(fresh)).toEqual(original);
    fresh.close();
  });

  test("an older equal candidate goes, the newest of the pair stays", () => {
    let checked = 0;
    for (const seed of SEEDS) {
      const store = storeWith(seed);
      if (store === null) continue;
      const { db, first } = store;
      const newer = copy(db, first);
      const newest = copy(db, first);
      // The table's newest row is never deleted, so one unrelated row comes last.
      const last = copy(db, first, (facts) => {
        (facts["statement"] as Record<string, unknown>)["period"] = "2099-01";
      });
      migrate(db);
      const after = ids(db);
      expect(after).not.toContain(first.id);
      expect(after).not.toContain(newer);
      expect(after).toContain(newest);
      expect(after).toContain(last);
      checked += 1;
      db.close();
    }
    expect(checked).toBeGreaterThan(0);
  });

  test("ownership resolved later does not keep the stale proposal", () => {
    const store = storeWith(SEEDS[0]!);
    expect(store).not.toBeNull();
    const { db, first } = store!;
    const established = copy(db, first, (facts) => {
      facts["ownership"] = "established-same";
      facts["ownershipEvidenceRefs"] = ["account_mapping:synthetic"];
    });
    copy(db, first, (facts) => {
      (facts["statement"] as Record<string, unknown>)["period"] = "2099-01";
    });
    migrate(db);
    expect(ids(db)).not.toContain(first.id);
    expect(ids(db)).toContain(established);
    db.close();
  });

  test("a changed amount, date or key is another pair and stays", () => {
    const store = storeWith(SEEDS[0]!);
    expect(store).not.toBeNull();
    const { db, first } = store!;
    const changed = copy(db, first, (facts) => {
      (facts["statement"] as Record<string, unknown>)["paymentDate"] = {
        kind: "local-date",
        value: "2099-01-01",
        zone: "Asia/Tokyo",
        basis: "provider",
      };
    });
    copy(db, first, (facts) => {
      (facts["statement"] as Record<string, unknown>)["period"] = "2099-01";
    });
    migrate(db);
    expect(ids(db)).toContain(first.id);
    expect(ids(db)).toContain(changed);
    db.close();
  });

  test("decided candidates stay; an accepted or rejected one stands for its undecided copies", () => {
    let checked = 0;
    for (const seed of SEEDS) {
      const db = settlementCopy(seed);
      const settled = [...decided(db, "accepted"), ...decided(db, "rejected")].find(
        (row) => JSON.parse(row.facts_json)?.statement !== undefined,
      );
      if (settled === undefined) {
        db.close();
        continue;
      }
      const decidedBefore = db
        .query<{ id: string }, []>(
          "SELECT DISTINCT proposal_id AS id FROM card_settlement_decisions",
        )
        .all()
        .map((row) => row.id);
      const repeat = copy(db, settled);
      copy(db, settled, (facts) => {
        (facts["statement"] as Record<string, unknown>)["period"] = "2099-01";
      });
      migrate(db);
      const after = ids(db);
      expect(after).not.toContain(repeat);
      for (const id of decidedBefore) expect(after).toContain(id);
      checked += 1;
      db.close();
    }
    expect(checked).toBeGreaterThan(0);
  });

  test("a candidate an ownership decision or a plan cites stays", () => {
    const store = storeWith(SEEDS[0]!);
    expect(store).not.toBeNull();
    const { db, first } = store!;
    const planned = copy(db, first);
    copy(db, first);
    copy(db, first, (facts) => {
      (facts["statement"] as Record<string, unknown>)["period"] = "2099-01";
    });
    db.query(
      `INSERT INTO decision_revisions(id,subject_kind,subject_ref,revision,decision_kind,method,actor_id,operation_id,reason,evidence_refs_json,previous_revision,superseded_by,created_at)
       VALUES('dr-cites','relation','relation:synthetic',1,'accept','manual','synthetic-operator',NULL,'synthetic',?,NULL,NULL,'2026-12-01')`,
    ).run(JSON.stringify([`card-settlement:${first.id}`]));
    db.query(
      "INSERT INTO change_plans(plan_id,kind,payload_json,base_context_id,expected_revisions_json,simulation_json,created_by,created_at,expires_at,status) VALUES(?,'card-settlement.accept',?,'context','{}','{}','human','created','expires','planned')",
    ).run("f".repeat(64), JSON.stringify({ proposalId: planned }));
    migrate(db);
    expect(ids(db)).toContain(first.id);
    expect(ids(db)).toContain(planned);
    db.close();
  });

  test("the table's newest row stays even when an accepted candidate stands for it", () => {
    let checked = 0;
    for (const seed of SEEDS) {
      const db = settlementCopy(seed);
      const accepted = decided(db, "accepted").find(
        (row) => JSON.parse(row.facts_json)?.statement !== undefined,
      );
      if (accepted === undefined) {
        db.close();
        continue;
      }
      const repeat = copy(db, accepted);
      const newest = copy(db, accepted);
      migrate(db);
      expect(ids(db)).not.toContain(repeat);
      expect(ids(db).at(-1)).toBe(newest);
      expect(ids(db)).toContain(accepted.id);
      expect(() => db.run("DELETE FROM card_settlement_candidates WHERE id=?", [newest])).toThrow(
        "card settlement candidates are append-only",
      );
      const triggers = db
        .query<{ name: string; sql: string }, []>(
          "SELECT name,sql FROM sqlite_master WHERE type='trigger' AND name LIKE 'card_settlement_%_no_delete'",
        )
        .all();
      const names = triggers.map((trigger) => trigger.name);
      expect(names).toContain("card_settlement_candidates_no_delete");
      expect(names).toContain("card_settlement_debit_account_evidence_no_delete");
      for (const trigger of triggers) expect(trigger.sql).toContain("RAISE(ABORT");
      checked += 1;
      db.close();
    }
    expect(checked).toBeGreaterThan(0);
  });

  test("debit-account evidence of a deleted candidate goes with it", () => {
    const store = storeWith(SEEDS[0]!);
    expect(store).not.toBeNull();
    const { db, first } = store!;
    const older = copy(db, first, onCard);
    const kept = copy(db, first, onCard);
    copy(db, first, laterPeriod);
    reading(db, first);
    evidence(db, older, "b");
    evidence(db, kept, "c");
    migrate(db);
    expect(ids(db)).not.toContain(older);
    expect(ids(db)).toContain(kept);
    expect(evidenceCount(db, older)).toBe(0);
    expect(evidenceCount(db, kept)).toBe(1);
    db.close();
  });

  test("a candidate whose evidence names an account no kept candidate names stays", () => {
    const store = storeWith(SEEDS[0]!);
    expect(store).not.toBeNull();
    const { db, first } = store!;
    const older = copy(db, first, onCard);
    const kept = copy(db, first, onCard);
    copy(db, first, laterPeriod);
    reading(db, first);
    evidence(db, older, "b", { bankSourceId: "smbc-bank", bankSourceAccount: "synthetic-account" });
    evidence(db, kept, "c");
    migrate(db);
    expect(ids(db)).toContain(older);
    expect(ids(db)).toContain(kept);
    expect(evidenceCount(db, older)).toBe(1);
    db.close();
  });

  test("a candidate whose evidence gives a reason no kept candidate gives stays", () => {
    const store = storeWith(SEEDS[0]!);
    expect(store).not.toBeNull();
    const { db, first } = store!;
    const older = copy(db, first, onCard);
    const kept = copy(db, first, onCard);
    copy(db, first, laterPeriod);
    reading(db, first);
    evidence(db, older, "b", undefined, "no_comparable_bank_account");
    evidence(db, kept, "c");
    migrate(db);
    expect(ids(db)).toContain(older);
    expect(evidenceCount(db, older)).toBe(1);
    db.close();
  });

  test("a rejected candidate does not stand for a newer one that resolved another owner", () => {
    let checked = 0;
    for (const seed of SEEDS) {
      const db = settlementCopy(seed);
      const rejected = decided(db, "rejected").find(
        (row) => JSON.parse(row.facts_json)?.statement !== undefined,
      );
      if (rejected === undefined) {
        db.close();
        continue;
      }
      const owned = copy(db, rejected, (facts) => {
        facts["ownership"] = "established-same";
        facts["ownershipEvidenceRefs"] = ["account_mapping:synthetic"];
      });
      copy(db, rejected, laterPeriod);
      migrate(db);
      expect(ids(db)).toContain(owned);
      checked += 1;
      db.close();
    }
    expect(checked).toBeGreaterThan(0);
  });

  test("a rejected candidate does not stand, through a newer equal copy, for an older one of another owner", () => {
    let checked = 0;
    for (const seed of SEEDS) {
      const db = settlementCopy(seed);
      const rejected = decided(db, "rejected").find(
        (row) => JSON.parse(row.facts_json)?.statement !== undefined,
      );
      if (rejected === undefined) {
        db.close();
        continue;
      }
      const owned = copy(
        db,
        rejected,
        (facts) => {
          facts["ownership"] = "established-same";
          facts["ownershipEvidenceRefs"] = ["account_mapping:synthetic"];
        },
        { rowid: -1000 },
      );
      const repeat = copy(db, rejected);
      copy(db, rejected, laterPeriod);
      migrate(db);
      expect(ids(db)).toContain(owned);
      expect(ids(db)).not.toContain(repeat);
      checked += 1;
      db.close();
    }
    expect(checked).toBeGreaterThan(0);
  });

  test("an undecided candidate older than a withdrawn copy stays", () => {
    let checked = 0;
    for (const seed of SEEDS) {
      const db = settlementCopy(seed);
      // A pair whose other candidates are all decided, so only the withdrawn one is newer.
      const open = undecided(db);
      const withdrawn = decided(db, "withdrawn").find(
        (row) =>
          JSON.parse(row.facts_json)?.statement !== undefined &&
          !open.some(
            (other) => other.statement_key === row.statement_key && other.bank_key === row.bank_key,
          ),
      );
      if (withdrawn === undefined) {
        db.close();
        continue;
      }
      const older = copy(db, withdrawn, () => {}, { rowid: -1000 });
      migrate(db);
      expect(ids(db)).toContain(older);
      checked += 1;
      db.close();
    }
    expect(checked).toBeGreaterThan(0);
  });

  test("a candidate a relation cites stays", () => {
    const store = storeWith(SEEDS[0]!);
    expect(store).not.toBeNull();
    const { db, first } = store!;
    copy(db, first);
    copy(db, first, laterPeriod);
    db.query(
      `INSERT INTO decision_revisions(id,subject_kind,subject_ref,revision,decision_kind,method,actor_id,operation_id,reason,evidence_refs_json,previous_revision,superseded_by,created_at)
       VALUES('dr-relation','relation','rel-cites',1,'accept','manual','synthetic-operator',NULL,'synthetic','[]',NULL,NULL,'2026-12-01')`,
    ).run();
    db.query(
      `INSERT INTO entity_relations(id,kind,from_ref,to_ref,valid_from,valid_to,status,decision_revision_id,evidence_refs_json,created_at)
       VALUES('rel-cites','liable_party','account:synthetic','party:synthetic',NULL,NULL,'accepted','dr-relation',?,'2026-12-01')`,
    ).run(JSON.stringify([`card-settlement:${first.id}`]));
    migrate(db);
    expect(ids(db)).toContain(first.id);
    db.close();
  });

  test("a candidate of another policy release stays", () => {
    const store = storeWith(SEEDS[0]!);
    expect(store).not.toBeNull();
    const { db, first } = store!;
    const other = copy(db, first, () => {}, { policy: "synthetic-release" });
    copy(db, first, laterPeriod);
    migrate(db);
    expect(ids(db)).toContain(first.id);
    expect(ids(db)).toContain(other);
    db.close();
  });

  test("the card settlement sweep's pass gate is reopened and its pass under way dropped", () => {
    const store = storeWith(SEEDS[0]!);
    expect(store).not.toBeNull();
    const { db } = store!;
    db.run(
      `UPDATE processor_sweep_passes SET clean_source_revision=1,clean_visibility_revision=1,clean_core_epoch='epoch',
        clean_policy='policy',pass_source_revision=2,pass_visibility_revision=2,pass_core_epoch='epoch',
        pass_policy='policy',pass_token='token' WHERE sweep IN ('card_settlement','reward_claims')`,
    );
    migrate(db);
    const clean = (sweep: string) =>
      db
        .query<{ clean_source_revision: number | null; pass_token: string | null }, [string]>(
          "SELECT clean_source_revision,pass_token FROM processor_sweep_passes WHERE sweep=?",
        )
        .get(sweep)!;
    expect(clean("card_settlement")).toEqual({ clean_source_revision: null, pass_token: null });
    expect(clean("reward_claims")).toEqual({ clean_source_revision: 1, pass_token: "token" });
    db.close();
  });
});

const CARD = "myjcb:conn-a:root";

function onCard(facts: Record<string, unknown>): void {
  (facts["statement"] as Record<string, unknown>)["sourceAccount"] = CARD;
}

/** Another pair, so the table's newest row is not one a test watches. */
function laterPeriod(facts: Record<string, unknown>): void {
  (facts["statement"] as Record<string, unknown>)["period"] = "2099-01";
}

/** Debit-account reading 1 of the card, from `row`'s statement capture. */
function reading(db: Database, row: Row): void {
  const artifact = db
    .query<{ id: number }, [number]>("SELECT fetch_artifact_id AS id FROM parse_runs WHERE id=?")
    .get(row.statement_parse_run_id)!.id;
  db.query(
    `INSERT INTO card_debit_account_statement(id,source_id,card_source_account,fetch_artifact_id,statement_parse_run_id,
      raw_sha256,source_object_key,observed_at,reader_version,outcome,refusal_code,bank_name,branch_name,account_type,
      leading_digits,masked_digit_count,created_at)
     VALUES(1,'myjcb',?,?,?,?,'synthetic/object','2026-12-01T00:00:00Z','myjcb-card-information-v1','read',NULL,
      '合成銀行','合成支店','普通','1234',3,'2026-12-01T00:00:00Z')`,
  ).run(CARD, artifact, row.statement_parse_run_id, "a".repeat(64));
}

/** Evidence of reading 1 on `candidate`: naming `named` when given, else not proposed for `reason`. */
function evidence(
  db: Database,
  candidate: string,
  digest: string,
  named?: { bankSourceId: string; bankSourceAccount: string },
  reason = "uncomparable_account_at_bank",
): void {
  db.query(
    `INSERT INTO card_settlement_debit_account_evidence(candidate_id,statement_id,policy,outcome,reason,proposal_json,evidence_digest,created_at)
     VALUES(?,1,'card-debit-account-statement-v3',?,?,?,?,'2026-12-01T00:00:00Z')`,
  ).run(
    candidate,
    named === undefined ? "not_proposed" : "supports",
    named === undefined ? reason : null,
    named === undefined ? null : JSON.stringify(named),
    digest.repeat(64),
  );
}

function evidenceCount(db: Database, id: string): number {
  return (
    db
      .query<{ n: number }, [string]>(
        "SELECT count(*) AS n FROM card_settlement_debit_account_evidence WHERE candidate_id=?",
      )
      .get(id) as { n: number }
  ).n;
}
