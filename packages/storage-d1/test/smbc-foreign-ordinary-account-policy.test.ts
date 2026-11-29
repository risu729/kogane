import { beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { coreDatabase } from "./sqlite.ts";

// ADR 0034 amendment 2026-11-29: the AUD balance policy advances from parser
// 0.1.2 to 0.2.0 only where it is still the shipped default 0096 left.
const sql = readFileSync(
  new URL("../migrations/core/0112_smbc_foreign_ordinary_account_context.sql", import.meta.url),
  "utf8",
);
const select =
  "SELECT * FROM dataset_snapshot_policies WHERE source_id='smbc-bank' AND dataset='foreign-ordinary-aud-balance' AND parser_name='smbc-foreign-ordinary-balance'";
const others =
  "SELECT * FROM dataset_snapshot_policies WHERE NOT (source_id='smbc-bank' AND dataset='foreign-ordinary-aud-balance') ORDER BY source_id,dataset,parser_name";
let image: Uint8Array;
beforeAll(() => {
  const db = coreDatabase("0017", "0111");
  image = db.serialize();
  db.close();
}, 60_000);

test("only the shipped AUD balance policy advances to the account-keeping parser", () => {
  const db = Database.deserialize(image);
  const before = db.query<Record<string, unknown>, []>(select).get();
  expect(before).toMatchObject({
    policy_id: "coverage-v1",
    required_parser_version: "0.1.2",
    unit_scope: "unit",
    updated_at_ms: 1794268800000,
  });
  const siblings = db.query(others).all();
  db.exec(sql);
  expect(db.query(select).get()).toEqual({
    ...before,
    required_parser_version: "0.2.0",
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
    ["unit_scope", "run"],
    ["snapshot_selection", 0],
    ["updated_at_ms", 42],
  ] as const) {
    const db = Database.deserialize(image);
    db.query(
      `UPDATE dataset_snapshot_policies SET ${field}=? WHERE source_id='smbc-bank' AND dataset='foreign-ordinary-aud-balance'`,
    ).run(value);
    const before = db.query<Record<string, unknown>, []>(select).get();
    db.exec(sql);
    expect(db.query(select).get()).toEqual(before);
    db.close();
  }
});
