// Migration 0182: `card_use_notice_observations` (ADR 0159). Every row and
// value here is synthetic.
import { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { CORE_MIGRATIONS_URL, migrationFiles, migrationSql } from "../src/migrations.ts";
import { seedPilotRows } from "./core-fixture.ts";

const MIGRATION = "0182_card_use_notice_observations.sql";
const row = {
  parse_run_id: 1,
  mail_ref: "b".repeat(64),
  issuer_source_id: "vpass",
  notice_kind: "purchase",
  card_name: "合成カード",
  usage_date: "2099-03-04",
  used_at: "2099-03-04T05:05:00.000Z",
  amount_text: "1234",
  amount_scale: 0,
  currency: "JPY",
  merchant: null as string | null,
  delivered_to: "cards@example.invalid",
  observed_at: "2099-03-04T05:08:00.000Z",
  raw_locator: "json:$.input.text",
};
const COLUMNS = Object.keys(row);

let image: Uint8Array;
beforeAll(() => {
  const db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys=ON");
  const files = migrationFiles(CORE_MIGRATIONS_URL);
  for (const file of files.slice(0, files.indexOf(MIGRATION) + 1))
    db.exec(migrationSql(CORE_MIGRATIONS_URL, file));
  seedPilotRows(db);
  image = db.serialize();
  db.close();
});
function store(): Database {
  const copy = Database.deserialize(image);
  copy.exec("PRAGMA foreign_keys=ON");
  return copy;
}
const insert = (db: Database, changes: Record<string, unknown> = {}, verb = "INSERT") =>
  db
    .query(
      `${verb} INTO card_use_notice_observations(${COLUMNS.join(",")}) VALUES(${COLUMNS.map(() => "?").join(",")})`,
    )
    .run(...(Object.values({ ...row, ...changes }) as string[]));

describe("card_use_notice_observations", () => {
  test("is append-only and refuses replacement", () => {
    const db = store();
    insert(db);
    expect(() => db.run("UPDATE card_use_notice_observations SET amount_text='1'")).toThrow(
      "append-only",
    );
    expect(() => db.run("DELETE FROM card_use_notice_observations")).toThrow("append-only");
    expect(() => insert(db, { amount_text: "1" }, "INSERT OR REPLACE")).toThrow(
      "replacement is forbidden",
    );
  });

  test("holds only the declared shapes", () => {
    const db = store();
    for (const changes of [
      { parse_run_id: 999 },
      { mail_ref: "B".repeat(64) },
      { issuer_source_id: "card-use-notice" },
      { notice_kind: "買物" },
      { card_name: "" },
      { usage_date: "2099-02-30" },
      { used_at: "2099-03-04 05:05" },
      { amount_text: "-1234" },
      { amount_scale: -1 },
      { currency: "円" },
      { merchant: "" },
      { delivered_to: "" },
      { observed_at: "2099-03-04T05:08:00Z" },
    ])
      expect(() => insert(db, changes), JSON.stringify(changes)).toThrow();
    insert(db, { notice_kind: "cancellation", amount_text: "-1234", merchant: "TEST SHOP" });
  });
});
