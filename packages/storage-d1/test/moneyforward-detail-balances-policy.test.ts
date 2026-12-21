import { beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { coreDatabase } from "./sqlite.ts";

const select =
  "SELECT * FROM dataset_snapshot_policies WHERE source_id='moneyforward-me' AND dataset='account-detail' AND parser_name='moneyforward-detail-balances'";
const others =
  "SELECT * FROM dataset_snapshot_policies WHERE NOT (source_id='moneyforward-me' AND dataset='account-detail') ORDER BY source_id,dataset,parser_name";

for (const [filename, previous, version, oldTime, newTime] of [
  [
    "0111_moneyforward_detail_balances_policy_1_0_2.sql",
    "1.0.1",
    "1.0.2",
    1794268800000,
    1795910400000,
  ],
  [
    "0131_moneyforward_detail_balances_policy_1_0_3.sql",
    "1.0.2",
    "1.0.3",
    1795910400000,
    1797811200000,
  ],
] as const) {
  describe("MoneyForward detail policy " + version, () => {
    const sql = readFileSync(new URL("../migrations/core/" + filename, import.meta.url), "utf8");
    let image: Uint8Array;
    beforeAll(() => {
      const db = coreDatabase("0017", filename.slice(0, 4));
      image = db.serialize();
      db.close();
    }, 60_000);

    test("only the shipped default advances to the new reader", () => {
      const db = Database.deserialize(image);
      const before = db.query<Record<string, unknown>, []>(select).get();
      expect(before).toMatchObject({
        required_parser_version: previous,
        updated_at_ms: oldTime,
      });
      const siblings = db.query(others).all();
      db.exec(sql);
      expect(db.query(select).get()).toEqual({
        ...before,
        required_parser_version: version,
        updated_at_ms: newTime,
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
  });
}
