// The shared images must be indistinguishable from running the migrations.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { coreScripts, migratedImage, migrateInPlace } from "./migrated-sqlite.ts";

/** Every schema object, and every row in the order a scan returns it. */
function contents(db: Database): unknown {
  const schema = db
    .query<{ type: string; name: string }, []>(
      "SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name",
    )
    .all();
  const rows = schema
    .filter(({ type }) => type === "table")
    .map(({ name }) => [name, db.query(`SELECT * FROM "${name}"`).all()]);
  return { schema, rows, integrity: db.query("PRAGMA integrity_check").all() };
}

test("a copy of the CORE image equals a database migrated in place, and copies are separate", () => {
  const scripts = coreScripts();
  const inPlace = migrateInPlace(scripts, true);
  // Once from a build or an earlier run's file, and once certainly from the file.
  migratedImage(scripts, true);
  const image = migratedImage(scripts, true);
  const copy = Database.deserialize(image);
  const expected = contents(inPlace);
  expect(contents(copy)).toEqual(expected);

  copy.exec("INSERT INTO sources(id,provider,display_name) VALUES('image-copy','synthetic','x')");
  copy.exec("CREATE TABLE only_here(id INTEGER)");
  expect(contents(Database.deserialize(image))).toEqual(expected);
  expect(contents(Database.deserialize(migratedImage(scripts, true)))).toEqual(expected);
}, 30_000);

test("an edited script never meets the image of the text before the edit", () => {
  const first = Database.deserialize(migratedImage(["CREATE TABLE a(id INTEGER)"], false));
  const second = Database.deserialize(migratedImage(["CREATE TABLE a(id TEXT)"], false));
  const type = (db: Database) => db.query("SELECT type FROM pragma_table_info('a')").get();
  expect([type(first), type(second)]).toEqual([{ type: "INTEGER" }, { type: "TEXT" }]);
});

test("scripts that fail leave no image behind", () => {
  for (let attempt = 0; attempt < 2; attempt += 1)
    expect(() =>
      migratedImage(["CREATE TABLE b(id INTEGER)", "INSERT INTO c VALUES(1)"], false),
    ).toThrow("no such table: c");
});
