import { Database } from "bun:sqlite";
import { beforeAll, afterAll, expect, test } from "bun:test";
import { STALE_CARD_PURCHASE_KEYS_SQL } from "../../../packages/read-model/src/card-purchase-keys";
import { scaledStore, CI_SCALE } from "../../../packages/read-model/test/card-usage-scale-fixture";
import { cardPurchaseSweep } from "../src/card-purchase-job";
import { sweepDb } from "./sweep-cost-d1";

let base: Database;
beforeAll(async () => {
  base = (
    await scaledStore({
      ...CI_SCALE,
      dailyDays: 3,
      monthlyMonths: 1,
      cards: 1,
      postedMonths: 1,
      pages: [1, 1],
      rowsPerPage: [3, 5],
      bankRows: 3,
    })
  ).store.db;
}, 60000);
afterAll(() => base.close());
const copy = () => {
  const db = Database.deserialize(base.serialize());
  db.exec("PRAGMA foreign_keys=ON");
  return db;
};
const NOW = "2026-10-04T00:00:00.000Z";
const staleSql = (sql: string) => sql === STALE_CARD_PURCHASE_KEYS_SQL;
type Check = { revision: number; clean_revision: number | null; checking_revision: number | null };
const check = (db: Database) =>
  db
    .query("SELECT revision,clean_revision,checking_revision FROM card_purchase_retirement_check")
    .get() as Check;
async function settle(db: Database) {
  for (let tick = 0; tick < 20; tick++) {
    await cardPurchaseSweep(sweepDb(db), { now: NOW });
    if (check(db).revision === check(db).clean_revision) return;
  }
  throw new Error("retirement proof did not settle");
}

/** Accept only the exact unconditional bridge or the proven marker latch. */
function invalidates(sql: string, table: string, action: string): boolean {
  const normalized = sql.replace(/\s+/g, " ").trim();
  const header = new RegExp(`^CREATE TRIGGER \\S+ AFTER ${action} ON ${table} BEGIN (.+) END;?$`);
  const body = normalized.match(header)?.[1];
  return (
    body ===
      "UPDATE card_purchase_retirement_check SET revision=revision+1 WHERE singleton=1 AND (clean_revision=revision OR checking_revision=revision);" ||
    body === "UPDATE core_source_revision SET source_revision=source_revision+1 WHERE id=1;" ||
    body ===
      "UPDATE core_source_revision SET source_revision=source_revision+1,visibility_revision=visibility_revision+1 WHERE id=1;"
  );
}

test("the no-statistics bytecode dependency closure is covered by direct triggers or the existing source revision ledger", () => {
  const db = copy();
  try {
    const pages = new Map(
      (
        db.query("SELECT rootpage,tbl_name FROM sqlite_master WHERE rootpage>0").all() as {
          rootpage: number;
          tbl_name: string;
        }[]
      ).map((row) => [row.rootpage, row.tbl_name]),
    );
    const dependencies = new Set(
      (
        db.query("EXPLAIN " + STALE_CARD_PURCHASE_KEYS_SQL).all(0, -1, 100) as {
          opcode: string;
          p2: number;
        }[]
      )
        .filter((row) => row.opcode === "OpenRead")
        .map((row) => pages.get(row.p2)),
    );
    expect(dependencies.size).toBeGreaterThan(20);
    const triggers = db
      .query("SELECT tbl_name,sql FROM sqlite_master WHERE type='trigger'")
      .all() as { tbl_name: string; sql: string }[];
    // The Vpass card-months (CORE 0160) are written by the publication triggers
    // alone, in the transaction that moves the revision for the publication.
    expect(dependencies.delete("vpass_statement_slots")).toBe(true);
    expect(dependencies).toContain("published_parse_runs");
    expect(
      triggers
        .filter((row) => /\b(?:INTO|UPDATE|FROM) vpass_statement_slots\b/u.test(row.sql))
        .map((row) => row.tbl_name),
    ).toEqual(["published_parse_runs", "published_parse_runs"]);
    for (const dependency of dependencies)
      for (const action of ["INSERT", "UPDATE", "DELETE"])
        expect(
          triggers.some(
            (row) => row.tbl_name === dependency && invalidates(row.sql, dependency!, action),
          ),
        ).toBe(true);
    expect(
      triggers.some(
        (row) =>
          row.tbl_name === "core_source_revision" &&
          invalidates(row.sql, "core_source_revision", "UPDATE"),
      ),
    ).toBe(true);
    expect(
      db.query("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE 'sqlite_stat%'").get(),
    ).toEqual({ n: 0 });
  } finally {
    db.close();
  }
});

test("unchanged ticks skip the full retirement set and the recognition pass; low-id publication and epoch changes invalidate", async () => {
  const db = copy();
  try {
    await settle(db);
    const sqls: string[] = [];
    const count = sweepDb(db, (sql) => {
      sqls.push(sql);
      return sql;
    });
    const before = check(db);
    const recognitionPage = (sql: string) =>
      sql.includes("FROM keyed") && sql.includes("observation_id > ?1");
    for (let tick = 0; tick < 3; tick++) await cardPurchaseSweep(count, { now: NOW });
    expect(sqls.filter(staleSql)).toHaveLength(0);
    // The recognition pass that settled the store read every row at this CORE
    // revision, so it waits for a change too (ADR 0129, slice 3).
    expect(sqls.some(recognitionPage)).toBe(false);
    expect(check(db)).toEqual(before);
    // Same count, same maximum id; a low-id adopted pointer UPDATE still invalidates.
    db.run(
      "UPDATE published_parse_runs SET published_at=published_at WHERE parse_run_id=(SELECT min(parse_run_id) FROM published_parse_runs)",
    );
    expect(check(db).revision).toBeGreaterThan(before.revision);
    sqls.length = 0;
    await cardPurchaseSweep(count, { now: NOW });
    expect(sqls.filter(staleSql)).toHaveLength(1);
    expect(sqls.some(recognitionPage)).toBe(true);
    await settle(db);
    db.run("UPDATE card_purchase_retirement_check SET clean_policy='old-contract'");
    sqls.length = 0;
    await cardPurchaseSweep(count, { now: NOW });
    expect(sqls.filter(staleSql)).toHaveLength(1);
    expect(
      (
        db.query("SELECT clean_policy FROM card_purchase_retirement_check").get() as {
          clean_policy: string;
        }
      ).clean_policy,
    ).toBe("card-purchase-retirement-v2");
    await settle(db);
    db.run("UPDATE core_source_revision SET core_epoch='synthetic-restored' WHERE id=1");
    expect(check(db).revision).not.toBe(check(db).clean_revision);
  } finally {
    db.close();
  }
});

test("overlapping empty reads cannot certify clean after a mutation; dirty intervals latch writes", async () => {
  const db = copy();
  try {
    await settle(db);
    db.run("UPDATE core_source_revision SET source_revision=source_revision+1");
    const dirty = check(db).revision;
    for (let i = 0; i < 5; i++)
      db.run("UPDATE core_source_revision SET source_revision=source_revision+1");
    expect(check(db).revision).toBe(dirty);
    let reads = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let arrived!: () => void;
    const both = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    const raced = sweepDb(
      db,
      (sql) => sql,
      async (sql) => {
        if (!staleSql(sql)) return;
        reads++;
        if (reads === 2) arrived();
        await gate;
      },
    );
    const first = cardPurchaseSweep(raced, { now: NOW }),
      second = cardPurchaseSweep(raced, { now: NOW });
    await both;
    expect(check(db).checking_revision).toBe(dirty);
    db.run("UPDATE core_source_revision SET source_revision=source_revision+1");
    expect(check(db).revision).toBe(dirty + 1);
    release();
    await Promise.all([first, second]);
    expect(check(db).clean_revision).not.toBe(check(db).revision);
    await settle(db);
    expect(check(db).clean_revision).toBe(check(db).revision);
  } finally {
    db.close();
  }
});

test("nonempty retirement pages never mark clean, including full deferred pages and rejected batches", async () => {
  const db = copy();
  try {
    const result = await cardPurchaseSweep(sweepDb(db), { now: NOW, retireLimit: 1 });
    expect(result.retired).toBe(1);
    expect(result.deferred).toBe(true);
    expect(check(db).revision).not.toBe(check(db).clean_revision);
    const good = sweepDb(db);
    const failing = {
      prepare: good.prepare.bind(good),
      async batch() {
        throw new Error("synthetic failure");
      },
    } as unknown as D1Database;
    for (let tick = 0; tick < 2; tick++) {
      const failed = await cardPurchaseSweep(failing, { now: NOW, retireLimit: 1 });
      expect(failed.failed).toBeGreaterThan(0);
      expect(failed.deferred).toBe(false);
      expect(check(db).revision).not.toBe(check(db).clean_revision);
    }
    await settle(db);
  } finally {
    db.close();
  }
});

test("the unchanged retirement guard costs a primary-key read instead of the scaled current-set recomputation", async () => {
  const built = await scaledStore(CI_SCALE);
  const db = built.store.db;
  try {
    await settle(db);
    const sql =
      "SELECT revision,clean_revision,clean_policy FROM card_purchase_retirement_check WHERE singleton=1";
    const plan = db.query("EXPLAIN QUERY PLAN " + sql).all() as { detail: string }[];
    expect(plan).toHaveLength(1);
    expect(plan[0]!.detail).toContain("USING INTEGER PRIMARY KEY");
    const measure = (query: string, args: (number | string)[]) => {
      const start = performance.now();
      for (let i = 0; i < 10; i++) db.query(query).all(...args);
      return performance.now() - start;
    };
    expect(db.query(STALE_CARD_PURCHASE_KEYS_SQL).all(0, -1, 100)).toEqual([]);
    console.log("synthetic unchanged retirement cost", {
      observations: built.counts.transactionObservations,
      shippedMs: measure(STALE_CARD_PURCHASE_KEYS_SQL, [0, -1, 100]),
      guardMs: measure(sql, []),
    });
  } finally {
    db.close();
  }
}, 60000);

test("dependency coverage rejects conditional, narrowed and no-op revision triggers", () => {
  const table = "published_parse_runs";
  const header = `CREATE TRIGGER synthetic AFTER UPDATE ON ${table}`;
  const bump = "UPDATE core_source_revision SET source_revision=source_revision+1 WHERE id=1;";
  expect(invalidates(`${header} BEGIN ${bump} END`, table, "UPDATE")).toBe(true);
  for (const trigger of [
    `${header} WHEN NEW.parse_run_id>100 BEGIN ${bump} END`,
    `${header} BEGIN ${bump.replace("WHERE id=1", "WHERE id=1 AND source_revision<10")} END`,
    `${header} BEGIN ${bump.replace("source_revision+1", "source_revision")} END`,
    `${header} BEGIN UPDATE card_purchase_retirement_check SET revision=revision+1 WHERE singleton=1 AND clean_revision=revision; END`,
  ])
    expect(invalidates(trigger, table, "UPDATE")).toBe(false);
});
