import { beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { coreDatabase } from "./sqlite.ts";

const sql = readFileSync(
  new URL("../migrations/core/0189_drop_release_candidates.sql", import.meta.url),
  "utf8",
);
let image: Uint8Array;
beforeAll(() => {
  const db = coreDatabase("0017", "0189");
  image = db.serialize();
  db.close();
}, 60_000);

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
});

/** Synthetic runs: `[id, artifact, version, published, candidateState]`. */
type Run = [number, number, string, boolean, string | null];
function store(runs: Run[]): Database {
  const db = Database.deserialize(image);
  for (const [id, artifact, version, published, candidate] of runs) {
    db.run(
      `INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json)
       VALUES(?,?,'synthetic',?,'2000-01-01T00:00:00.000Z','ok','[]')`,
      [id, artifact, version],
    );
    if (published)
      db.run(
        `INSERT INTO published_parse_runs(fetch_artifact_id,parser_name,parse_run_id,parser_version,published_at,publication_kind)
         VALUES(?,'synthetic',?,?,'2000-01-01T00:00:00.000Z','normal')`,
        [artifact, id, version],
      );
    if (candidate !== null)
      db.run(
        "INSERT INTO parse_run_candidates VALUES(?,'synthetic','synthetic',?,'2000-01-01T00:00:00.000Z')",
        [id, candidate],
      );
  }
  return db;
}

test("what an older Worker left unpublished is settled, then the tables go", () => {
  const db = store([
    // Stored unpublished after 0188 ran.
    [1, 1, "1.0.0", true, null],
    [2, 1, "1.10.0", false, "candidate"],
    // Adopted by 0188, then a newer version published without superseding it.
    [3, 2, "1.9.0", false, "adopted"],
    [4, 2, "1.10.0", true, null],
    // The only result of its capture.
    [5, 3, "1.0.0", false, "candidate"],
    // Nothing to settle.
    [6, 4, "1.0.0", true, "adopted"],
  ]);
  db.exec(sql);
  expect(state(db)).toEqual({
    superseded: [
      [1, 2],
      [3, 4],
    ],
    published: [
      [1, 2, "1.10.0"],
      [2, 4, "1.10.0"],
      [3, 5, "1.0.0"],
      [4, 6, "1.0.0"],
    ],
    events: [
      [1, 2, "repair", "migration:0189"],
      [null, 5, "repair", "migration:0189"],
    ],
  });
  expect(all(db, "SELECT * FROM publication_gate_gaps")).toEqual([]);
  expect(
    all(
      db,
      `SELECT name FROM sqlite_master WHERE sql LIKE '%parse_run_candidates%' OR sql LIKE '%active_releases%'
       OR sql LIKE '%release_comparisons%' OR sql LIKE '%release_activation_events%'`,
    ),
  ).toEqual([]);
  db.close();
});

test("another parser, a failed run and an old release name do not mislead it", () => {
  const db = store([
    [1, 1, "1.0.0", true, null],
    [2, 1, "1.1.0", false, "candidate"],
  ]);
  // Another parser of the same capture, with a higher version.
  db.run(
    `INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json)
     VALUES(3,1,'another','2.0.0','2000-01-01T00:00:00.000Z','ok','[]')`,
  );
  db.run(
    `INSERT INTO published_parse_runs(fetch_artifact_id,parser_name,parse_run_id,parser_version,published_at,publication_kind)
     VALUES(1,'another',3,'2.0.0','2000-01-01T00:00:00.000Z','normal')`,
  );
  // A failed run of a still higher version.
  db.run(
    `INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json)
     VALUES(4,1,'synthetic','3.0.0','2000-01-01T00:00:00.000Z','error','[]')`,
  );
  db.run(
    "UPDATE published_parse_runs SET publication_kind='activation',release_id='synthetic' WHERE parse_run_id=1",
  );
  db.exec(sql);
  expect(
    all(
      db,
      "SELECT parser_name,parse_run_id,publication_kind,release_id FROM published_parse_runs ORDER BY 1",
    ),
  ).toEqual([
    ["another", 3, "normal", null],
    ["synthetic", 2, "normal", null],
  ]);
  expect(state(db).superseded).toEqual([[1, 2]]);
  expect(state(db).events).toEqual([[1, 2, "repair", "migration:0189"]]);
  db.close();
});

test("a settled store keeps its runs, and a later gap still shows", () => {
  const db = store([
    [1, 1, "1.0.0", true, "adopted"],
    [2, 2, "1.0.0", true, null],
  ]);
  const before = state(db);
  db.exec(sql);
  expect(state(db)).toEqual(before);
  db.run(
    `INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json)
     VALUES(3,3,'synthetic','1.0.0','2000-01-01T00:00:00.000Z','ok','[]')`,
  );
  expect(all(db, "SELECT parse_run_id,mismatch FROM publication_gate_gaps")).toEqual([
    [3, "legacy_only"],
  ]);
  db.close();
});
