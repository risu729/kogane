import { beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { coreDatabase } from "./sqlite.ts";

// The MoneyForward detail policy advances from reader 1.0.1 to 1.0.2 only
// where it is still the shipped default 0091 wrote.
const sql = readFileSync(
  new URL("../migrations/core/0111_moneyforward_detail_balances_policy_1_0_2.sql", import.meta.url),
  "utf8",
);
const select =
  "SELECT * FROM dataset_snapshot_policies WHERE source_id='moneyforward-me' AND dataset='account-detail' AND parser_name='moneyforward-detail-balances'";
const others =
  "SELECT * FROM dataset_snapshot_policies WHERE NOT (source_id='moneyforward-me' AND dataset='account-detail') ORDER BY source_id,dataset,parser_name";
let image: Uint8Array;
beforeAll(() => {
  const db = coreDatabase("0017", "0111");
  image = db.serialize();
  db.close();
}, 60_000);

test("only the shipped MoneyForward detail policy advances to reader 1.0.2", () => {
  const db = Database.deserialize(image);
  const before = db.query<Record<string, unknown>, []>(select).get();
  expect(before).toMatchObject({
    required_parser_version: "1.0.1",
    updated_at_ms: 1794268800000,
  });
  const siblings = db.query(others).all();
  db.exec(sql);
  expect(db.query(select).get()).toEqual({
    ...before,
    required_parser_version: "1.0.2",
    updated_at_ms: 1795910400000,
  });
  expect(db.query(others).all()).toEqual(siblings);
  const advanced = db.query(select).get();
  db.exec(sql);
  expect(db.query(select).get()).toEqual(advanced);
  db.close();
});

test("every operator-selected policy field survives the advancement", () => {
  for (const [field, value] of [
    ["policy_id", "legacy-warning-compat-v1"],
    ["policy_version", 2],
    ["required_parser_version", "9.0.0"],
    ["required_parser_version", null],
    ["replaces_previous_on_complete_empty", 1],
    ["unit_scope", "unit"],
    ["snapshot_selection", 0],
    ["updated_at_ms", 42],
  ] as const) {
    const db = Database.deserialize(image);
    db.query(
      `UPDATE dataset_snapshot_policies SET ${field}=? WHERE source_id='moneyforward-me' AND dataset='account-detail'`,
    ).run(value);
    const before = db.query<Record<string, unknown>, []>(select).get();
    db.exec(sql);
    expect(db.query(select).get()).toEqual(before);
    db.close();
  }
});
