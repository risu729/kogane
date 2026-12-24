// In-memory SQLite databases that already ran their migrations.
//
// Running every CORE migration takes a few hundred milliseconds alone and
// several times that beside other test workers, and most suites start each case
// from the same migrated, otherwise empty store. `bun test --parallel` gives
// every file a fresh global object, so an image kept in memory would still be
// rebuilt by each file. The image of each distinct list of scripts is therefore
// kept in this workspace's `node_modules/.cache`, where every worker of every
// workspace reads it, and each caller deserializes its own copy.
//
// An image is named by the digest of the scripts' text, the foreign key setting
// they ran under and the Bun version (its SQLite), so an edited migration never
// meets an old image. No migration writes the current time or a random value
// into an empty store, so an image does not age.
import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CORE_MIGRATIONS_URL, migrationFiles, migrationSql } from "../src/migrations.ts";

const CACHE = fileURLToPath(new URL("../node_modules/.cache/migrated-sqlite/", import.meta.url));

/** Every CORE migration, in order: the schema production runs. */
export const coreScripts = (): string[] =>
  migrationFiles(CORE_MIGRATIONS_URL).map((name) => migrationSql(CORE_MIGRATIONS_URL, name));

/**
 * The CORE migrations from `from` up to, not including, `before`, for a schema
 * that stands on a minimal Layer A stub instead of 0001-0016.
 */
export const stubCoreScripts = (from = "0017", before = "9999"): string[] =>
  migrationFiles(CORE_MIGRATIONS_URL)
    // 0043 only cleans bootstrap rows in the full Layer A schema; a stub has
    // neither those rows nor the registry/immutability tables it touches.
    .filter(
      (name) => name >= from && name < before && name !== "0043_remove_synthetic_bootstrap.sql",
    )
    .map((name) => migrationSql(CORE_MIGRATIONS_URL, name));

/** Runs the scripts in order in a new in-memory database, as the images are built. */
export function migrateInPlace(scripts: readonly string[], foreignKeys: boolean): Database {
  const db = new Database(":memory:");
  if (foreignKeys) db.exec("PRAGMA foreign_keys=ON");
  for (const sql of scripts) db.exec(sql);
  return db;
}

/**
 * The database file the scripts leave in an empty database. `foreignKeys` is
 * the connection setting they run under; it is not part of the bytes, so a
 * caller sets it on its copy. A suite that needs the image inside a case with
 * the default deadline should ask for it while its module loads: the first
 * caller on a machine still runs the migrations.
 */
export function migratedImage(scripts: readonly string[], foreignKeys: boolean): Uint8Array {
  const digest = createHash("sha256")
    .update(JSON.stringify([Bun.version, foreignKeys, scripts]))
    .digest("hex");
  const target = join(CACHE, `${digest}.sqlite`);
  if (existsSync(target)) return readFileSync(target);
  const db = migrateInPlace(scripts, foreignKeys);
  const image = db.serialize();
  db.close();
  mkdirSync(CACHE, { recursive: true });
  // Complete before it has its name; another worker's rename leaves equal bytes.
  const partial = `${target}.${randomUUID()}`;
  writeFileSync(partial, image);
  renameSync(partial, target);
  return image;
}
