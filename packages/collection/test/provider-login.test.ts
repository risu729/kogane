// A provider login's record on the real CORE table (0127, ADR 0140): written
// before the login, never in the way of it, and claimed at most once. Every
// value is synthetic.
import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { recordProviderLogin, type ProviderLoginDatabase } from "../src/provider-login";

const migration = readFileSync(
  new URL("../../storage-d1/migrations/core/0127_provider_logins.sql", import.meta.url),
  "utf8",
);
function database(): Database {
  const sqlite = new Database(":memory:");
  sqlite.exec(migration);
  return sqlite;
}
const d1 = (sqlite: Database): ProviderLoginDatabase => ({
  prepare: (sql) => ({
    bind: (...values) => ({ run: async () => sqlite.query(sql).run(...(values as never[])) }),
  }),
});
afterEach(() => {
  for (const level of ["warn", "error"] as const)
    (console[level] as unknown as { mockRestore?: () => void }).mockRestore?.();
});

test("a login is recorded with its source, channel and instant", async () => {
  const sqlite = database();
  await recordProviderLogin(
    d1(sqlite),
    "sbi-securities",
    "foreign-kabu-app",
    () => new Date("2026-12-10T21:00:49.000Z"),
  );
  expect(
    sqlite.query("SELECT source,channel,attempted_at,claimed_by FROM provider_logins").all(),
  ).toEqual([
    {
      source: "sbi-securities",
      channel: "foreign-kabu-app",
      attempted_at: "2026-12-10T21:00:49.000Z",
      claimed_by: null,
    },
  ]);
});

test("a failed write is logged with a closed code and the login goes ahead", async () => {
  const logged = spyOn(console, "error").mockImplementation(() => undefined);
  const failing: ProviderLoginDatabase = {
    prepare: () => ({
      bind: () => ({
        run: async () => {
          throw new TypeError("synthetic provider detail");
        },
      }),
    }),
  };
  await expect(recordProviderLogin(failing, "moneyforward-me", "passkey")).resolves.toBeUndefined();
  const line = JSON.parse(String(logged.mock.calls[0]?.[0]));
  expect(line).toEqual({
    event: "provider-login-unrecorded",
    source: "moneyforward-me",
    channel: "passkey",
    reason: "write_failed",
    errorName: "TypeError",
  });
  expect(JSON.stringify(logged.mock.calls)).not.toContain("synthetic provider detail");
});

test("a Worker without the database logs and goes ahead", async () => {
  const logged = spyOn(console, "warn").mockImplementation(() => undefined);
  await recordProviderLogin(undefined, "sbi-vc-trade", "passkey");
  expect(JSON.parse(String(logged.mock.calls[0]?.[0]))).toMatchObject({ reason: "no_database" });
});

test("codes outside the closed shape are refused before any write", async () => {
  const sqlite = database();
  await expect(recordProviderLogin(d1(sqlite), "SBI Securities", "passkey")).rejects.toThrow();
  await expect(recordProviderLogin(d1(sqlite), "sbi-vc-trade", "")).rejects.toThrow();
  expect(sqlite.query("SELECT count(*) AS n FROM provider_logins").get()).toEqual({ n: 0 });
});

test("a record is claimed once and its facts never change", () => {
  const sqlite = database();
  sqlite.exec(
    "INSERT INTO provider_logins(id,source,channel,attempted_at) VALUES ('l1','sbi-vc-trade','passkey','2026-12-11T09:15:00.000Z')",
  );
  const claim = (by: string) =>
    sqlite
      .query("UPDATE provider_logins SET claimed_by=? WHERE id='l1' AND claimed_by IS NULL")
      .run(by).changes;
  expect(claim("op-1")).toBe(1);
  expect(claim("op-2")).toBe(0);
  expect(() => sqlite.exec("UPDATE provider_logins SET claimed_by='op-2' WHERE id='l1'")).toThrow(
    "claimed once",
  );
  expect(() =>
    sqlite.exec("UPDATE provider_logins SET attempted_at='2026-12-11T09:20:00.000Z' WHERE id='l1'"),
  ).toThrow("claimed once");
  expect(() => sqlite.exec("DELETE FROM provider_logins")).toThrow("never deleted");
});

test("an offer row is append-only and one login explains one handled notice", () => {
  const sqlite = database();
  sqlite.exec(
    "INSERT INTO provider_logins(id,source,channel,attempted_at) VALUES ('l1','sbi-vc-trade','passkey','2026-12-11T09:15:00.000Z')",
  );
  const offer = (id: string, result: string, login: string | null, reason: string | null) =>
    sqlite
      .query(
        "INSERT INTO login_notice_offers(operation_id,request_sha256,source,result,login_at,login_id,reason_code,decided_at) VALUES (?,?,?,?,?,?,?,?)",
      )
      .run(
        id,
        "a".repeat(64),
        "sbi-vc-trade",
        result,
        "2026-12-11T09:15:03.000Z",
        login,
        reason,
        "2026-12-11T09:15:05.000Z",
      );
  offer("op-1", "handled", "l1", null);
  expect(() => offer("op-2", "handled", "l1", null)).toThrow();
  expect(() => offer("op-3", "handled", null, null)).toThrow();
  expect(() => offer("op-4", "not_applicable", null, null)).toThrow();
  offer("op-5", "not_applicable", null, "claimed_elsewhere");
  expect(() => sqlite.exec("UPDATE login_notice_offers SET result='handled'")).toThrow(
    "append-only",
  );
  expect(() => sqlite.exec("DELETE FROM login_notice_offers")).toThrow("append-only");
});

test("a replacing insert never removes a stored login or offer", () => {
  const sqlite = database();
  sqlite.exec(
    "INSERT INTO provider_logins(id,source,channel,attempted_at) VALUES ('l1','vpoint','email-code','2026-12-11T21:15:18.000Z')",
  );
  expect(() =>
    sqlite.exec(
      "INSERT OR REPLACE INTO provider_logins(id,source,channel,attempted_at) VALUES ('l1','vpoint','email-code','2026-12-11T21:20:00.000Z')",
    ),
  ).toThrow("replacement is forbidden");
  expect(() =>
    sqlite.exec(
      "INSERT OR REPLACE INTO provider_logins(rowid,id,source,channel,attempted_at) VALUES (1,'l2','vpoint','email-code','2026-12-11T21:20:00.000Z')",
    ),
  ).toThrow("replacement is forbidden");
  sqlite.exec(
    "INSERT INTO login_notice_offers(operation_id,request_sha256,source,result,login_at,login_id,reason_code,decided_at) VALUES ('op-1','" +
      "a".repeat(64) +
      "','vpoint','handled','2026-12-11T21:15:18.000Z','l1',NULL,'2026-12-11T21:15:20.000Z')",
  );
  expect(() =>
    sqlite.exec(
      "INSERT OR REPLACE INTO login_notice_offers(operation_id,request_sha256,source,result,login_at,login_id,reason_code,decided_at) VALUES ('op-2','" +
        "b".repeat(64) +
        "','vpoint','handled','2026-12-11T21:15:18.000Z','l1',NULL,'2026-12-11T21:15:21.000Z')",
    ),
  ).toThrow("replacement is forbidden");
  expect(sqlite.query("SELECT attempted_at FROM provider_logins").all()).toEqual([
    { attempted_at: "2026-12-11T21:15:18.000Z" },
  ]);
  expect(sqlite.query("SELECT operation_id FROM login_notice_offers").all()).toEqual([
    { operation_id: "op-1" },
  ]);
});
