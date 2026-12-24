// Starts a test's Miniflare on D1 databases that already hold their schema.
//
// Running the CORE migrations through D1 takes about 3 seconds, and nearly
// every file here (and every case of some) starts from the same migrated,
// otherwise empty store. Each distinct list of SQL scripts is therefore
// applied once, by the real D1 of a Miniflare of its own, and every runtime
// that asks for the same list starts on a copy of the database file that run
// left behind. `migration-setup.test.ts` proves the copy equal to a store
// migrated in place.
//
// The files live in this workspace's `node_modules/.cache`, so the parallel
// test workers (`bun test --parallel`, one global object per file) share them.
// A template is named by the digest of its scripts' text and the Miniflare
// version, so an edited migration never meets an old file. No migration writes
// the current time or a random value into an empty store, so a template does
// not age.
import { createHash, createHmac, randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import {
  CORE_MIGRATIONS_URL,
  READ_MIGRATIONS_URL,
  migrationFiles,
  migrationSql,
} from "../../../packages/storage-d1/src/migrations.ts";
import "./miniflare-sync-proxy.ts";
import { applyTestSql } from "./migration-setup.ts";

type Options = Parameters<typeof convertV4MiniflareOptions>[0];

/** Every CORE migration, in order: the schema production runs. */
export const coreScripts = (): string[] =>
  migrationFiles(CORE_MIGRATIONS_URL).map((name) => migrationSql(CORE_MIGRATIONS_URL, name));

/** Every READ migration, in order. */
export const readScripts = (): string[] =>
  migrationFiles(READ_MIGRATIONS_URL).map((name) => migrationSql(READ_MIGRATIONS_URL, name));

/** Where Miniflare keeps its D1 databases below `resourcePersistencePath`. */
const D1_DIRECTORY = join("d1", "miniflare-D1DatabaseObject");
/** SQLite's own files of one database: a killed workerd leaves its commits in the log. */
const PARTS = ["", "-wal"] as const;

/**
 * The file of the database `id`: workerd names a Durable Object's file after
 * the id it derives from the object's name. If a Miniflare update changes
 * this, `build` finds no file under the name and fails.
 */
function databaseFile(id: string): string {
  const key = createHash("sha256").update("miniflare-D1DatabaseObject").digest();
  const name = createHmac("sha256", key).update(id).digest().subarray(0, 16);
  const check = createHmac("sha256", key).update(name).digest().subarray(0, 16);
  return `${Buffer.concat([name, check]).toString("hex")}.sqlite`;
}

const CACHE = fileURLToPath(new URL("../node_modules/.cache/migrated-miniflare/", import.meta.url));
const MINIFLARE = readFileSync(
  join(dirname(createRequire(import.meta.url).resolve("miniflare")), "../../package.json"),
  "utf8",
);

/** Runs the scripts in a new D1 database and leaves its files in `target`. */
async function build(scripts: readonly string[], target: string): Promise<void> {
  // Beside the target, so that the rename below stays on one file system.
  const directory = `${target}.${randomUUID()}`;
  try {
    const mf = new Miniflare(
      convertV4MiniflareOptions({
        modules: true,
        script: "export default {};",
        compatibilityDate: "2026-09-07",
        d1Databases: ["TEMPLATE"],
        resourcePersistencePath: directory,
      }),
    );
    try {
      const db = await mf.getD1Database("TEMPLATE");
      for (const sql of scripts) await applyTestSql(db, sql);
    } finally {
      await mf.dispose();
    }
    if (!existsSync(join(directory, D1_DIRECTORY, databaseFile("TEMPLATE"))))
      throw new Error("Miniflare no longer keeps a D1 database where this helper looks for it");
    try {
      renameSync(directory, target);
    } catch (error) {
      // Another worker finished the same template first; its files are equal.
      if (!existsSync(target)) throw error;
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** By digest: the builds this file has started or found done. */
const templates = new Map<string, Promise<void>>();

/** The database file the scripts leave in an empty D1 database. */
async function template(scripts: readonly string[]): Promise<string> {
  const digest = createHash("sha256")
    .update(JSON.stringify([MINIFLARE, scripts]))
    .digest("hex");
  const target = join(CACHE, digest);
  let ready = templates.get(digest);
  if (ready === undefined) {
    ready = existsSync(target) ? Promise.resolve() : build(scripts, target);
    templates.set(digest, ready);
    // A failed build is retried by the next caller rather than remembered.
    ready.catch(() => templates.delete(digest));
  }
  await ready;
  return join(target, D1_DIRECTORY, databaseFile("TEMPLATE"));
}

/** A Miniflare whose storage directory goes when it is disposed. */
class MigratedMiniflare extends Miniflare {
  readonly #directory: string;
  constructor(options: Options, directory: string) {
    super(convertV4MiniflareOptions({ ...options, resourcePersistencePath: directory }));
    this.#directory = directory;
  }
  override async dispose(): Promise<void> {
    await super.dispose();
    rmSync(this.#directory, { recursive: true, force: true });
  }
}

/**
 * A Miniflare of `options` in which each D1 database named in `databases` has
 * already run its scripts, one batch per script. A database not named there
 * starts empty, as always.
 */
export async function startMigratedMiniflare(
  options: Options,
  databases: Readonly<Record<string, readonly string[]>>,
): Promise<Miniflare> {
  const directory = mkdtempSync(join(tmpdir(), "kogane-migrated-"));
  try {
    mkdirSync(join(directory, D1_DIRECTORY), { recursive: true });
    for (const [id, scripts] of Object.entries(databases)) {
      const source = await template(scripts);
      for (const part of PARTS)
        if (existsSync(source + part))
          copyFileSync(source + part, join(directory, D1_DIRECTORY, databaseFile(id) + part));
    }
    return new MigratedMiniflare(options, directory);
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}
