import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { sqliteD1 } from "./sqlite.ts";

// Processor tests use the Worker's first(column) overload on the local
// adapter. The smaller production D1Like interface only needs first().
function statement(db: Database, sql: string, ...binds: unknown[]) {
  const query: { first<T>(column?: string): Promise<T | null> } = sqliteD1(db)
    .prepare(sql)
    .bind(...binds);
  return query;
}

test("first returns the row or its selected value, including zero and SQL null", async () => {
  const db = new Database(":memory:");
  try {
    const query = statement(db, "SELECT ? AS id, 0 AS pending, NULL AS optional", 17);
    expect(await query.first()).toEqual({ id: 17, pending: 0, optional: null });
    expect(await query.first<number>("id")).toBe(17);
    expect(await query.first<number>("pending")).toBe(0);
    expect(await query.first<number>("optional")).toBeNull();
  } finally {
    db.close();
  }
});

test("a missing column raises only when first has a row", async () => {
  const db = new Database(":memory:");
  try {
    const empty = statement(db, "SELECT 7 AS n WHERE 0");
    expect(await empty.first()).toBeNull();
    expect(await empty.first<number>("n")).toBeNull();
    expect(await empty.first<number>("missing")).toBeNull();
    const present = statement(db, "SELECT 7 AS n");
    await expect(present.first<number>("missing")).rejects.toThrow("D1_COLUMN_NOTFOUND");
  } finally {
    db.close();
  }
});
