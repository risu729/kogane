import { expect, test } from "bun:test";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import {
  CORE_MIGRATIONS_URL,
  READ_MIGRATIONS_URL,
  migrationFiles,
  migrationSql,
  splitSqlStatements,
} from "../../../packages/storage-d1/src/migrations.ts";
import {
  LAYER_A_SQL,
  applyMigration,
  harnessScripts,
  layerBMigrations,
  startPipeline,
} from "./harness.ts";
import { coreScripts, readScripts, startMigratedMiniflare } from "./migrated-miniflare.ts";
import { applyTestReadMigrations, applyTestSql } from "./migration-setup.ts";

type SchemaObject = { type: string; name: string; tbl_name: string; sql: string | null };

test("an extra CORE cannot replace another D1, R2 or Worker binding", async () => {
  const vars = { LABEL: "synthetic" };
  for (const name of ["LABEL", "EVIDENCE", "DATA", "DB", "READ", "OTHER", "__proto__"]) {
    const attempt = startPipeline([], vars, ["OTHER", name]);
    await expect(attempt.then(({ mf }) => mf.dispose())).rejects.toThrow(
      "duplicate pipeline binding: " + name,
    );
  }
});

async function snapshot(db: D1Database) {
  const schema = (
    await db
      .prepare(`SELECT type,name,tbl_name,sql FROM sqlite_master
      WHERE name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*'
      ORDER BY type,name`)
      .all<SchemaObject>()
  ).results;
  const tables = schema.filter((row) => row.type === "table").map((row) => row.name);
  const rows = await db.batch(
    tables.map((name) => db.prepare('SELECT * FROM "' + name.replaceAll('"', '""') + '"')),
  );
  return {
    schema,
    rows: tables.map((name, index) => ({
      name,
      rows: rows[index]!.results.map((row) => JSON.stringify(row)).sort(),
    })),
  };
}

test("per-file test setup preserves the complete production schema, seeded data and constraints", async () => {
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: "export default {};",
      compatibilityDate: "2026-09-07",
      d1Databases: ["CORE_SERIAL", "CORE_BATCH", "READ_SERIAL", "READ_BATCH"],
    }),
  );
  try {
    const serial = await mf.getD1Database("CORE_SERIAL");
    const batched = await mf.getD1Database("CORE_BATCH");
    const readSerial = await mf.getD1Database("READ_SERIAL");
    const readBatched = await mf.getD1Database("READ_BATCH");
    // Frozen algorithm, not the new helper: one native call per statement.
    for (const name of migrationFiles(CORE_MIGRATIONS_URL))
      for (const sql of splitSqlStatements(migrationSql(CORE_MIGRATIONS_URL, name)))
        await serial.prepare(sql).run();
    for (const name of migrationFiles(CORE_MIGRATIONS_URL))
      await applyTestSql(batched, migrationSql(CORE_MIGRATIONS_URL, name));
    for (const name of migrationFiles(READ_MIGRATIONS_URL))
      for (const sql of splitSqlStatements(migrationSql(READ_MIGRATIONS_URL, name)))
        await readSerial.prepare(sql).run();
    await applyTestReadMigrations(readBatched);

    expect(await snapshot(batched)).toEqual(await snapshot(serial));
    expect(await snapshot(readBatched)).toEqual(await snapshot(readSerial));
    for (const db of [serial, batched, readSerial, readBatched])
      expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);

    // Exercise actual production constraints, beyond equality on empty tables.
    for (const db of [serial, batched]) {
      await db
        .prepare(`INSERT INTO raw_objects(sha256,byte_size,blob_key,first_stored_at_ms)
        VALUES('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',1,'synthetic/schema',1)`)
        .run();
      await expect(
        db
          .prepare(`UPDATE raw_objects SET byte_size=2
        WHERE sha256='aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'`)
          .run(),
      ).rejects.toThrow(/append.only|immutable/i);
      await expect(
        db
          .prepare(`INSERT INTO ingest_client_producers(ingest_client_id,producer_id)
        VALUES('missing-client','missing-producer')`)
          .run(),
      ).rejects.toThrow(/FOREIGN KEY/i);
    }
    expect(await snapshot(batched)).toEqual(await snapshot(serial));
  } finally {
    await mf.dispose();
  }
}, 120_000);

test("a failed test migration rolls back that file without undoing its predecessor", async () => {
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: "export default {};",
      compatibilityDate: "2026-09-07",
      d1Databases: ["DB"],
    }),
  );
  try {
    const db = await mf.getD1Database("DB");
    await applyTestSql(
      db,
      "CREATE TABLE earlier(id INTEGER PRIMARY KEY); INSERT INTO earlier VALUES(1);",
    );
    await expect(
      applyTestSql(
        db,
        `CREATE TABLE later(id INTEGER PRIMARY KEY);
      INSERT INTO later VALUES(1); INSERT INTO earlier VALUES(1);`,
      ),
    ).rejects.toThrow();
    expect((await db.prepare("SELECT * FROM earlier").all()).results).toEqual([{ id: 1 }]);
    expect(
      await db.prepare("SELECT name FROM sqlite_master WHERE name='later'").first(),
    ).toBeNull();
    await applyTestSql(db, "-- an empty migration has no work\n");
  } finally {
    await mf.dispose();
  }
});

test("a store started from a template equals one migrated in place, and stores share nothing", async () => {
  // Migrated through the binding, as every test did before the templates.
  const inPlace = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: "export default {};",
      compatibilityDate: "2026-09-07",
      d1Databases: ["CORE", "HARNESS", "READ"],
    }),
  );
  const options = {
    modules: true as const,
    script: "export default {};",
    compatibilityDate: "2026-09-07",
    d1Databases: ["CORE", "HARNESS", "READ", "EMPTY"],
  };
  const schemas = { CORE: coreScripts(), HARNESS: harnessScripts(), READ: readScripts() };
  const first = await startMigratedMiniflare(options, schemas);
  const second = await startMigratedMiniflare(options, schemas);
  try {
    const core = await inPlace.getD1Database("CORE");
    for (const name of migrationFiles(CORE_MIGRATIONS_URL))
      await applyTestSql(core, migrationSql(CORE_MIGRATIONS_URL, name));
    const harness = await inPlace.getD1Database("HARNESS");
    await harness.exec(LAYER_A_SQL);
    for (const name of layerBMigrations()) await applyMigration(harness, name);
    await applyTestReadMigrations(await inPlace.getD1Database("READ"));
    for (const name of ["CORE", "HARNESS", "READ"]) {
      const expected = await snapshot(await inPlace.getD1Database(name));
      expect(expected.schema.length).toBeGreaterThan(50);
      for (const copy of [first, second]) {
        const db = await copy.getD1Database(name);
        expect(await snapshot(db)).toEqual(expected);
        expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
      }
    }
    expect(
      await (
        await first.getD1Database("EMPTY")
      )
        .prepare("SELECT count(*) AS n FROM sqlite_master WHERE name NOT GLOB '_cf_*'")
        .first<{ n: number }>(),
    ).toEqual({ n: 0 });

    // The copies enforce the production constraints, and a write to one
    // reaches neither the other nor the template a third store starts from.
    const insert = `INSERT INTO raw_objects(sha256,byte_size,blob_key,first_stored_at_ms)
      VALUES('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',1,'synthetic/copy',1)`;
    const written = await first.getD1Database("CORE");
    await written.prepare(insert).run();
    await expect(written.prepare("UPDATE raw_objects SET byte_size=2").run()).rejects.toThrow(
      /append.only|immutable/i,
    );
    await expect(
      written
        .prepare(`INSERT INTO ingest_client_producers(ingest_client_id,producer_id)
          VALUES('missing-client','missing-producer')`)
        .run(),
    ).rejects.toThrow(/FOREIGN KEY/i);
    const third = await startMigratedMiniflare(options, schemas);
    try {
      for (const copy of [second, third])
        expect(
          await (
            await copy.getD1Database("CORE")
          )
            .prepare("SELECT count(*) AS n FROM raw_objects")
            .first<{ n: number }>(),
        ).toEqual({ n: 0 });
    } finally {
      await third.dispose();
    }
  } finally {
    await Promise.all([inPlace.dispose(), first.dispose(), second.dispose()]);
  }
}, 120_000);
