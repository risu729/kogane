// Minimal D1 calls for sweep and lease handoff tests, over the real SQLite schema.
import type { Database, SQLQueryBindings } from "bun:sqlite";
export function sweepDb(
  store: Database,
  mapSql: (sql: string) => string = (sql) => sql,
  afterAll: (sql: string) => Promise<void> | void = () => {},
  afterRun?: (sql: string) => Promise<void> | void,
): D1Database {
  const prepare = (original: string) => {
    const sql = mapSql(original);
    const statement = {
      sql,
      args: [] as SQLQueryBindings[],
      bind(...args: SQLQueryBindings[]) {
        statement.args = args;
        return statement;
      },
      async first() {
        return store.query(sql).get(...statement.args) ?? null;
      },
      async all() {
        const results = store.query(sql).all(...statement.args);
        await afterAll(sql);
        return { results };
      },
      async run() {
        const meta = store.query(sql).run(...statement.args);
        if (afterRun) await afterRun(sql);
        return { meta };
      },
    };
    return statement;
  };
  return {
    prepare,
    async batch(statements: ReturnType<typeof prepare>[]) {
      return store.transaction(() =>
        statements.map((statement) => ({
          meta: store.query(statement.sql).run(...statement.args),
        })),
      )();
    },
  } as unknown as D1Database;
}
