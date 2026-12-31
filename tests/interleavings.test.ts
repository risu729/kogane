import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { World } from "./support/interleavings";

test("a replayed D1 statement gets its own bindings and the clock at execution", async () => {
  const sqlite = new Database(":memory:");
  try {
    sqlite.exec("CREATE TABLE events (name TEXT, at TEXT)");
    const world = new World(sqlite, Date.UTC(2026, 0, 1), 60_000);
    const db = world.database("actor", () => "write");
    const insert = db.prepare(
      "INSERT INTO events VALUES (?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))",
    );
    const first = insert.bind("first").run();
    await world.advanceTo(world.startMs + 123);
    await world.settle(world.calls[0]!, "ok");
    await first;

    // The second write lands at the same instant, but its answer waits.
    const stalled = insert.bind("stalled").run();
    await world.settle(world.calls[0]!, "stalled");
    const late = insert
      .bind("late")
      .run()
      .catch((error: Error) => error.message);
    await world.settle(world.calls[1]!, "late");
    expect(await late).toBe("synthetic d1 late");

    await world.advanceTo(world.startMs + 456);
    world.zombies[0]!.execute();
    await world.settle(world.calls[0]!, "ok");
    await stalled;
    expect(sqlite.query("SELECT name, at FROM events ORDER BY rowid").values()).toEqual([
      ["first", "2026-01-01T00:00:00.123Z"],
      ["stalled", "2026-01-01T00:00:00.123Z"],
      ["late", "2026-01-01T00:00:00.456Z"],
    ]);
  } finally {
    sqlite.close();
  }
});

test("a replay with no bindings cannot inherit the last replay's SQLite parameters", async () => {
  const sqlite = new Database(":memory:");
  try {
    sqlite.exec("CREATE TABLE writes (a, b, year)");
    const replay = async (bind: boolean) => {
      const world = new World(sqlite, Date.UTC(2026, 0, 1));
      const db = world.database("actor", () => "batch");
      const statements = [
        "SELECT ? AS a, ? AS b",
        "INSERT INTO writes VALUES (?, ?, strftime('%Y', 'now'))",
      ].map((sql) => {
        const statement = db.prepare(sql);
        return bind ? statement.bind("first", 2) : statement;
      });
      const result = db.batch(statements);
      await world.settle(world.calls[0]!, "ok");
      const [read] = await result;
      return [read!.results, sqlite.query("SELECT a, b, year FROM writes").all()];
    };
    sqlite.exec("BEGIN");
    expect(await replay(true)).toEqual([
      [{ a: "first", b: 2 }],
      [{ a: "first", b: 2, year: "2026" }],
    ]);
    sqlite.exec("ROLLBACK");
    expect(await replay(false)).toEqual([
      [{ a: null, b: null }],
      [{ a: null, b: null, year: "2026" }],
    ]);
  } finally {
    sqlite.close();
  }
});
