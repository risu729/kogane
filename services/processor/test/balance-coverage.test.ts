import { beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import {
  coreDatabase,
  fullCoreDatabase,
  sqliteD1,
} from "../../../packages/storage-d1/test/sqlite.ts";
import { planOf, tableScans } from "../../../packages/storage-d1/test/plan-check.ts";
import { BALANCE_COVERAGE_SQL, readBalanceCoverage } from "../src/balance-projection-job.ts";

// Frozen at the parent of CORE 0132. Below its budget the prior reverse
// index walk decides both equal-parse ties and the newest attempt per unit.
const LEGACY = `SELECT c.parse_run_id, c.claim_id, c.scope_key, c.mode, c.completeness,
    c.membership_complete, c.observed_count, c.expected_count, c.evidence_refs_json,
    c.policy_version, c.failure_cause, c.absence_meaning,
    fa.source_id, coalesce(fa.dataset,'') AS dataset, coalesce(fa.fetch_unit_key,'') AS unit
  FROM parse_coverage_claims c
  JOIN published_parse_runs pub ON pub.parse_run_id = c.parse_run_id
  JOIN parse_runs p ON p.id = c.parse_run_id
  JOIN observation_fetch_artifacts fa ON fa.id = p.fetch_artifact_id
  ORDER BY c.parse_run_id DESC LIMIT 5001`;
const migration = readFileSync(
  new URL(
    "../../../packages/storage-d1/migrations/core/0132_balance_coverage_scopes.sql",
    import.meta.url,
  ),
  "utf8",
);
let before: Uint8Array;
let after: Uint8Array;
beforeAll(() => {
  const db = coreDatabase("0017", "0132");
  before = db.serialize();
  db.exec(migration);
  after = db.serialize();
  db.close();
  fullCoreDatabase().close();
}, 60_000);

function run(
  db: Database,
  id: number,
  unit: string | null = "a",
  source = "synthetic",
  dataset = "balances",
  seal = true,
) {
  db.run("INSERT INTO acquisition_sessions VALUES(?,'fixture','fixture','fixture')", [id]);
  db.run(
    "INSERT INTO fetch_runs(id,source_id,acquisition_session_id,producer_id,first_recorded_at_ms) VALUES(?,?,?,'fixture',0)",
    [id, source, id],
  );
  db.run("INSERT INTO fetch_run_reports VALUES(?,'terminal','success',0,0)", [id]);
  if (unit !== null) db.run("INSERT INTO fetch_units VALUES(?,?,?,'account')", [id, id, unit]);
  db.run(
    "INSERT INTO fetch_artifacts(id,fetch_run_id,source_id,dataset,artifact_key,fetch_unit_id,fetched_at_ms,recorded_at_ms,sha256,artifact_role) VALUES(?,?,?,?,'fixture',?,0,0,'fixture','provider_response')",
    [id, id, source, dataset, unit === null ? null : id],
  );
  if (seal) db.run("INSERT INTO fetch_run_seals(fetch_run_id) VALUES(?)", [id]);
}
function parse(db: Database, id: number, artifact = id, parser = "fixture") {
  db.run(
    "INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json) VALUES(?,?,?,?,'2099','ok','[]')",
    [id, artifact, parser, String(id)],
  );
}
function publish(db: Database, id: number) {
  db.run(
    `INSERT INTO published_parse_runs(fetch_artifact_id,parser_name,parse_run_id,parser_version,published_at,publication_kind)
    SELECT fetch_artifact_id,parser_name,id,parser_version,'2099','normal' FROM parse_runs WHERE id=?
    ON CONFLICT(fetch_artifact_id,parser_name) DO UPDATE SET parse_run_id=excluded.parse_run_id,
      parser_version=excluded.parser_version,publication_kind='activation'`,
    [id],
  );
}
function claim(
  db: Database,
  id: number,
  partial = false,
  name = "claim",
  scope = "synthetic-scope",
) {
  db.run(
    `INSERT INTO parse_coverage_claims(parse_run_id,claim_id,scope_key,mode,completeness,membership_complete,observed_count,expected_count,evidence_refs_json,policy_version,failure_cause,absence_meaning,parent_run_status,parent_run_failure_count)
    VALUES(?,?,?,'complete-container',?,?,1,NULL,'[]','coverage-v1',?,'not-applicable','success',0)`,
    [
      id,
      name,
      scope,
      partial ? "partial" : "complete",
      partial ? 0 : 1,
      partial ? "row_unreadable" : null,
    ],
  );
}
function balance(db: Database, id: number) {
  db.run(
    "INSERT INTO balance_observations(id,parse_run_id,source_account,metric,instrument,raw_locator,extra_json) VALUES(?,?,'synthetic','balance','JPY','fixture','{}')",
    [id, id],
  );
}
function exclude(db: Database, id: number) {
  db.run("INSERT INTO fetch_run_annotations VALUES(?, 'exclude_from_financial_views')", [id]);
}
function indexed(db: Database) {
  return db
    .query("SELECT parse_run_id id FROM balance_coverage_scopes ORDER BY parse_run_id")
    .all()
    .map((row) => (row as { id: number }).id);
}
type Row = {
  source_id: string;
  dataset: string;
  unit: string;
  parse_run_id: number;
  claim_id: string;
};
const query = (db: Database, ids: number[]) =>
  db.query<Row, [string]>(BALANCE_COVERAGE_SQL).all(JSON.stringify(ids));
const key = (r: Row) => JSON.stringify([r.source_id, r.dataset, r.unit]);

describe("coverage support for a balance projection", () => {
  test("backfill, claim after publication, late publication, activation, rollback, seal and exclusion", () => {
    const db = Database.deserialize(before);
    for (const id of [1, 2, 3, 4, 5]) {
      run(db, id, "a", "synthetic", "balances", id !== 5);
      parse(db, id);
      if (id !== 2) claim(db, id);
      if (id !== 3) publish(db, id);
    }
    exclude(db, 4);
    db.exec(migration);
    expect(indexed(db)).toEqual([1]);
    claim(db, 2);
    claim(db, 2, true, "extra");
    publish(db, 3);
    db.run("INSERT INTO fetch_run_seals(fetch_run_id) VALUES(5)");
    expect(indexed(db)).toEqual([1, 2, 3, 5]);
    parse(db, 6, 3);
    claim(db, 6, true);
    expect(indexed(db)).toEqual([1, 2, 3, 5]);
    publish(db, 6);
    expect(indexed(db)).toEqual([1, 2, 5, 6]);
    publish(db, 3);
    expect(indexed(db)).toEqual([1, 2, 3, 5]);
    parse(db, 7, 3);
    publish(db, 7);
    expect(indexed(db)).toEqual([1, 2, 5]);
    claim(db, 7);
    exclude(db, 3);
    publish(db, 6);
    expect(indexed(db)).toEqual([1, 2, 5]);
    db.close();
  });

  test("candidate and failed attempts use their own group, including missing units and mixed claims", async () => {
    const db = Database.deserialize(after);
    for (const [id, unit] of [
      [1, "a"],
      [2, "a"],
      [3, "b"],
      [4, null],
      [5, null],
      [6, "a"],
    ] as const) {
      run(db, id, unit);
      parse(db, id, id, id === 2 ? "different-parser" : "fixture");
      publish(db, id);
      if (id === 1 || id === 4) balance(db, id);
      if (id !== 4) claim(db, id, id !== 1);
    }
    claim(db, 1, true, "other", "zzz");
    exclude(db, 6);
    const facts = await readBalanceCoverage(sqliteD1(db), [1, 4]);
    expect(facts.byParseRun.get(1)?.completeness).toBe("partial");
    expect(facts.byParseRun.has(4)).toBe(false);
    expect(facts.groups.get(JSON.stringify(["synthetic", "balances", "a"]))).toMatchObject({
      parseRunId: 2,
      replacesPrevious: false,
    });
    expect(facts.groups.get(JSON.stringify(["synthetic", "balances", ""]))).toMatchObject({
      parseRunId: 5,
      replacesPrevious: false,
    });
    expect(facts.groups.size).toBe(2);
    expect(query(db, [])).toEqual([]);
    db.close();
  });

  test("a St.George history parse is no balance attempt when its snapshot's balances parse is indexed", async () => {
    const db = Database.deserialize(after);
    // One snapshot artifact per run; parse ids give the attempt order.
    const snapshot = (artifact: number) => run(db, artifact, null, "st-george", "account-snapshot");
    const attempt = (id: number, artifact: number, parser: string, failure: boolean) => {
      parse(db, id, artifact, parser);
      claim(db, id, failure);
      publish(db, id);
    };
    const newest = async () =>
      (await readBalanceCoverage(sqliteD1(db), [1])).groups.get(
        JSON.stringify(["st-george", "account-snapshot", ""]),
      );
    const complete = (parseRunId: number) =>
      expect.objectContaining({ parseRunId, replacesPrevious: true });
    const stale = (parseRunId: number) =>
      expect.objectContaining({ parseRunId, replacesPrevious: false });

    snapshot(1);
    attempt(1, 1, "st-george-balances", false);
    balance(db, 1);
    // Any history outcome of the same snapshot, a failed one included.
    attempt(2, 1, "st-george-transactions", true);
    expect(db.query<Row, []>(LEGACY).all()[0]?.parse_run_id).toBe(2);
    expect(await newest()).toEqual(complete(1));

    // A later failed balances parse counts, also after a history parser
    // release parses both snapshots again.
    snapshot(3);
    attempt(3, 3, "st-george-balances", true);
    attempt(4, 3, "st-george-transactions", false);
    expect(await newest()).toEqual(stale(3));
    attempt(5, 1, "st-george-transactions", true);
    attempt(6, 3, "st-george-transactions", true);
    expect(await newest()).toEqual(stale(3));

    // A snapshot whose balances parse is missing or claims nothing has only its
    // history to say that a newer attempt exists.
    snapshot(7);
    attempt(7, 7, "st-george-transactions", true);
    expect(await newest()).toEqual(stale(7));
    parse(db, 8, 7, "st-george-balances");
    publish(db, 8);
    expect(await newest()).toEqual(stale(7));
    claim(db, 8);
    expect(await newest()).toEqual(complete(8));

    // Any other parser in the scope still counts.
    attempt(9, 7, "synthetic-parser", true);
    expect(await newest()).toEqual(stale(9));
    db.close();
  });

  for (const seed of [1, 2, 3, 4])
    test("selected rows match the frozen history walk for synthetic seed " + String(seed), () => {
      const db = Database.deserialize(after);
      let state = seed;
      const random = (n: number) => {
        state = (Math.imul(1664525, state) + 1013904223) >>> 0;
        return Math.floor((state / 4294967296) * n);
      };
      const ids: number[] = [];
      for (let id = 1; id <= 125; id++) {
        run(
          db,
          id,
          [null, "a", "b", "c"][random(4)]!,
          "source-" + String(random(2)),
          "dataset-" + String(random(2)),
        );
        parse(db, id, id, "parser-" + String(random(3)));
        if (random(3) === 0) {
          balance(db, id);
          ids.push(id);
        }
        if (random(5) !== 0) publish(db, id);
        for (let n = 0, count = 1 + random(3); n < count; n++)
          claim(db, id, random(2) === 1, "claim-" + String(n), "scope-" + String(random(2)));
        if (random(7) === 0) exclude(db, id);
      }
      const legacy = db.query<Row, []>(LEGACY).all();
      // The fetch group of a candidate comes from its artifact, including
      // candidates whose own claims were never published.
      const wanted = new Set(
        db
          .query<
            Row,
            [string]
          >(`SELECT fa.source_id,coalesce(fa.dataset,'') dataset,coalesce(fa.fetch_unit_key,'') unit
        FROM observation_fetch_artifacts fa WHERE fa.id IN (SELECT value FROM json_each(?))`)
          .all(JSON.stringify(ids))
          .map(key),
      );
      const keep = new Set(ids);
      for (const row of legacy) if (wanted.delete(key(row))) keep.add(row.parse_run_id);
      expect(query(db, [...ids, ...ids])).toEqual(
        legacy.filter((row) => keep.has(row.parse_run_id)),
      );
      db.close();
    });

  test("5,001 unrelated historical claims no longer block a complete read, required overflow still refuses", async () => {
    const db = Database.deserialize(after);
    for (const id of [1, 2, 3]) {
      run(db, id);
      parse(db, id);
      claim(db, id, id === 3);
      publish(db, id);
    }
    balance(db, 1);
    const many = (id: number) =>
      db.run(
        `WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<5001)
      INSERT INTO parse_coverage_claims(parse_run_id,claim_id,scope_key,mode,completeness,membership_complete,observed_count,expected_count,evidence_refs_json,policy_version,failure_cause,absence_meaning,parent_run_status,parent_run_failure_count)
      SELECT ?,'history-'||i,'history','complete-container','complete',1,1,NULL,'[]','coverage-v1',NULL,'not-applicable','success',0 FROM seq`,
        [id],
      );
    many(2);
    expect(db.query(LEGACY).all()).toHaveLength(5001);
    expect(query(db, [1]).map((row) => row.parse_run_id)).toEqual([3, 1]);
    expect((await readBalanceCoverage(sqliteD1(db), [1])).byParseRun.size).toBe(2);
    many(1);
    await expect(readBalanceCoverage(sqliteD1(db), [1])).rejects.toThrow(
      "coverage_claim_budget_exceeded",
    );
    db.close();
  });

  test("coverage maintenance reaches existing publications only by changed parse or run", () => {
    const db = fullCoreDatabase();
    for (const sql of [
      "SELECT * FROM balance_coverage_scope_inputs WHERE parse_run_id=?",
      `SELECT i.* FROM fetch_artifacts a CROSS JOIN balance_coverage_scope_inputs i
      ON i.fetch_artifact_id=a.id WHERE a.fetch_run_id=?
      AND NOT EXISTS (SELECT 1 FROM balance_coverage_scopes s WHERE
        s.fetch_artifact_id=i.fetch_artifact_id AND s.parser_name=i.parser_name)`,
      "DELETE FROM balance_coverage_scopes WHERE fetch_artifact_id IN (SELECT id FROM fetch_artifacts WHERE fetch_run_id=?)",
    ]) {
      const plan = planOf(db, sql, [1]);
      expect(tableScans(db, sql, plan)).toEqual([]);
      expect(plan.filter((step) => step.startsWith("SCAN "))).toEqual([]);
    }
    db.close();
  });

  test("the current query reaches every growing table by key without statistics", () => {
    const db = fullCoreDatabase();
    const plan = planOf(db, BALANCE_COVERAGE_SQL, ["[1]"]);
    expect(tableScans(db, BALANCE_COVERAGE_SQL, plan)).toEqual([]);
    expect(
      plan.some((step) =>
        step.includes("SEARCH s USING COVERING INDEX balance_coverage_scopes_newest"),
      ),
    ).toBe(true);
    expect(
      plan.some((step) => step.includes("SEARCH c USING INDEX") && step.includes("parse_run_id=?")),
    ).toBe(true);
    db.close();
  });
});
