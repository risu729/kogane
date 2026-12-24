// A store that is expensive to build is built once per test file and every test
// gets a fresh copy of its bytes. A deserialized copy is the same schema, views,
// triggers and rows, never analyzed; connection settings such as
// `PRAGMA foreign_keys` are not part of the bytes, so a caller that needs one
// sets it on the copy. The bare CORE schema comes from an image that all test
// workers share; a suite whose template adds rows to it builds that template in
// `beforeAll` with its own timeout rather than inside its first test.
import { Database } from "bun:sqlite";
import { coreScripts, migratedImage } from "../../storage-d1/test/migrated-sqlite.ts";

const templates = new Map<string, Uint8Array>();

/**
 * A fresh database holding what `build` produces. `key` names the build: two
 * builds that differ need two keys. `build` runs once per test file.
 */
export function fromTemplate(key: string, build: () => Database): Database {
  let bytes = templates.get(key);
  if (bytes === undefined) {
    const db = build();
    bytes = db.serialize();
    db.close();
    templates.set(key, bytes);
  }
  return Database.deserialize(bytes);
}

// Read while the module loads: the first worker on a machine still runs the
// migrations (packages/storage-d1/test/migrated-sqlite.ts).
const coreImage = migratedImage(coreScripts(), false);

/** The production schema, views included, on an in-memory SQLite: every CORE migration in file order. */
export function migratedDatabase(): Database {
  return Database.deserialize(coreImage);
}
