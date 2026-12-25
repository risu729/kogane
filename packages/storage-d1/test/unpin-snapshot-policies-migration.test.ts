import { beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { coreDatabase } from "./sqlite.ts";

const sql = readFileSync(
  new URL("../migrations/core/0187_unpin_snapshot_policies.sql", import.meta.url),
  "utf8",
);
let image: Uint8Array;
beforeAll(() => {
  const db = coreDatabase("0017", "0187");
  image = db.serialize();
  db.close();
}, 60_000);

const KEPT = "sbi-foreign-cash-positions";
type Row = Record<string, unknown>;
const policies = (db: Database) =>
  db
    .query("SELECT * FROM dataset_snapshot_policies ORDER BY source_id,parser_name,dataset")
    .all() as Row[];
const pinned = (rows: Row[]) => rows.filter((row) => row["required_parser_version"] !== null);

test("every shipped pin but that of the foreign positions goes, and nothing else changes", () => {
  const db = Database.deserialize(image);
  const before = policies(db);
  expect(pinned(before)).toHaveLength(35);
  db.exec(sql);
  const after = policies(db);
  expect(pinned(after)).toEqual(pinned(before).filter((row) => row["parser_name"] === KEPT));
  expect(after).toEqual(
    before.map((row) =>
      row["required_parser_version"] === null || row["parser_name"] === KEPT
        ? row
        : { ...row, required_parser_version: null, updated_at_ms: 1798156800000 },
    ),
  );
  // Idempotent.
  db.exec(sql);
  expect(policies(db)).toEqual(after);
  db.close();
});

test("a version or a policy an operator set is left alone", () => {
  const db = Database.deserialize(image);
  db.exec(
    `UPDATE dataset_snapshot_policies SET required_parser_version='9.0.0' WHERE parser_name='st-george-balances';
     UPDATE dataset_snapshot_policies SET policy_id='legacy-warning-compat-v1' WHERE parser_name='moppy-balance'`,
  );
  const chosen = (rows: Row[]) =>
    rows.filter((row) =>
      ["st-george-balances", "moppy-balance"].includes(String(row["parser_name"])),
    );
  const before = chosen(policies(db));
  db.exec(sql);
  expect(chosen(policies(db))).toEqual(before);
  db.close();
});
