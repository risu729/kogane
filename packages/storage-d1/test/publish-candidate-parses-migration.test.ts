import { beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { coreDatabase } from "./sqlite.ts";

const sql = readFileSync(
  new URL("../migrations/core/0188_publish_candidate_parses.sql", import.meta.url),
  "utf8",
);
let image: Uint8Array;
beforeAll(() => {
  const db = coreDatabase("0017", "0188");
  image = db.serialize();
  db.close();
}, 60_000);

/** Synthetic runs: `[id, artifact, version, supersededBy, published, candidate]`. */
type Run = [number, number, string, number | null, boolean, boolean];
function store(runs: Run[]): Database {
  const db = Database.deserialize(image);
  db.exec("PRAGMA foreign_keys=OFF");
  for (const [id, artifact, version] of runs)
    db.run(
      `INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json)
       VALUES(?,?,'synthetic',?,'2000-01-01T00:00:00.000Z','ok','[]')`,
      [id, artifact, version],
    );
  for (const [id, artifact, version, supersededBy, published, candidate] of runs) {
    if (supersededBy !== null)
      db.run("UPDATE parse_runs SET superseded_by_parse_run_id=? WHERE id=?", [supersededBy, id]);
    if (published)
      db.run(
        `INSERT INTO published_parse_runs(fetch_artifact_id,parser_name,parse_run_id,parser_version,published_at,publication_kind)
         VALUES(?,'synthetic',?,?,'2000-01-01T00:00:00.000Z','normal')`,
        [artifact, id, version],
      );
    if (candidate)
      db.run(
        "INSERT INTO parse_run_candidates VALUES(?,'synthetic','synthetic','candidate','2000-01-01T00:00:00.000Z')",
        [id],
      );
  }
  return db;
}
const all = (db: Database, query: string) => db.query(query).values();
const state = (db: Database) => ({
  superseded: all(
    db,
    "SELECT id,superseded_by_parse_run_id FROM parse_runs WHERE superseded_by_parse_run_id IS NOT NULL ORDER BY id",
  ),
  published: all(
    db,
    "SELECT fetch_artifact_id,parse_run_id,parser_version FROM published_parse_runs ORDER BY 1",
  ),
  events: all(
    db,
    "SELECT previous_parse_run_id,new_parse_run_id,kind,actor FROM publication_events ORDER BY id",
  ),
  // The raw comparison of migration 0026, which excludes no candidate.
  mismatches: all(db, "SELECT parse_run_id FROM publication_gate_mismatches"),
});

test("each candidate gets the decision the publish batch would have made", () => {
  const db = store([
    // Newer than the published run: it replaces it.
    [1, 1, "1.0.0", null, true, false],
    [2, 1, "1.10.0", null, false, true],
    // A newer version was published since: it is superseded by that run.
    [3, 2, "1.0.0", 5, false, false],
    [4, 2, "1.9.0", null, false, true],
    [5, 2, "1.10.0", null, true, false],
    // The only result of its capture.
    [6, 3, "1.0.0", null, false, true],
    // No candidate: untouched.
    [7, 4, "1.0.0", null, true, false],
    // Newer than the published run although it was stored first.
    [8, 5, "1.1.0", null, false, true],
    [9, 5, "1.0.0", null, true, false],
    // Two candidates: the higher version wins, not the later one.
    [10, 6, "1.0.0", null, true, false],
    [11, 6, "1.10.0", null, false, true],
    [12, 6, "1.9.0", null, false, true],
  ]);
  db.exec(sql);
  const after = state(db);
  expect(after).toEqual({
    superseded: [
      [1, 2],
      [3, 5],
      [4, 5],
      [9, 8],
      [10, 11],
      [12, 11],
    ],
    published: [
      [1, 2, "1.10.0"],
      [2, 5, "1.10.0"],
      [3, 6, "1.0.0"],
      [4, 7, "1.0.0"],
      [5, 8, "1.1.0"],
      [6, 11, "1.10.0"],
    ],
    events: [
      [1, 2, "repair", "migration:0188"],
      [null, 6, "repair", "migration:0188"],
      [9, 8, "repair", "migration:0188"],
      [10, 11, "repair", "migration:0188"],
    ],
    mismatches: [],
  });
  expect(all(db, "SELECT DISTINCT state FROM parse_run_candidates")).toEqual([["adopted"]]);
  // Idempotent.
  db.exec(sql);
  expect(state(db)).toEqual(after);
  db.close();
});

test("a store without candidates is not written", () => {
  const db = store([
    [1, 1, "1.0.0", 2, false, false],
    [2, 1, "1.1.0", null, true, false],
  ]);
  const revision = () => all(db, "SELECT source_revision FROM core_source_revision");
  const before = [state(db), revision()];
  db.exec(sql);
  expect([state(db), revision()]).toEqual(before);
  db.close();
});
