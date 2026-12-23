// Frozen-query differential and seal lifecycle for CORE 0147 to 0151. All fixtures
// use synthetic accounts and the production identity writer.
import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { coreDatabase } from "../../storage-d1/test/sqlite.ts";
import { INSTRUMENT_FACTS_SQL } from "../../read-model/src/instrument-resolution.ts";
import { LEGACY_INSTRUMENT_FACTS_SQL } from "./instrument-facts-legacy-sql.ts";
import { World, BROKER_B, stubDatabase, type Position } from "./instrument-resolution-world.ts";

const migrations = [
  "0147_sealed_instrument_uses",
  ...[1, 2, 3, 4].map((part) => `0${147 + part}_sealed_instrument_uses_backfill_${part}`),
].map((name) =>
  readFileSync(new URL(`../../storage-d1/migrations/core/${name}.sql`, import.meta.url), "utf8"),
);
const migration = migrations.join("\n");
/** References of sealed runs the table lacks, and references it should not hold. */
const difference = (w: World) => {
  const expected = `SELECT i.* FROM instrument_use_inputs i
    JOIN identity_run_seals s ON s.identity_run_id=i.identity_run_id`;
  const stored =
    "SELECT identifier_id,identity_run_id,is_security,trade_unit_id,unit_id,witness_id FROM sealed_instrument_uses";
  return [
    ...w.db.query(`${expected} EXCEPT ${stored}`).all(),
    ...w.db.query(`${stored} EXCEPT ${expected}`).all(),
  ];
};
const current = (w: World) => w.db.query(INSTRUMENT_FACTS_SQL).all();
const legacy = (w: World) => w.db.query(LEGACY_INSTRUMENT_FACTS_SQL).all();
const position = (code: string, currency: string | null = "JPY"): Position => ({
  account: "sbi-securities:domestic",
  code,
  name: "Synthetic holding",
  market: "TKY",
  currency,
});
beforeAll(() => {
  stubDatabase().close();
}, 60_000);

describe("instrument references at the identity seal", () => {
  test("backfill and later seals agree, repeated uses collapse and a newer empty policy suppresses an old use", async () => {
    const w = new World(coreDatabase("0017", "0147"));
    try {
      const pos = position("SYN0123");
      await w.capture("sbi-securities", [pos, pos]);
      const expected = legacy(w);
      expect(expected).toHaveLength(1);
      w.db.exec(migration);
      expect(current(w)).toEqual(expected);
      expect(
        w.db.query("SELECT COUNT(*) AS n FROM sealed_instrument_uses WHERE is_security=1").get(),
      ).toEqual({ n: 1 });
      // The newer run accounts for the same observations but supplies no
      // instrument use. Its unsealed rows do not change the result.
      w.db.exec(`INSERT INTO identity_runs
      SELECT 'newer',parse_run_id,policy_version+1,created_at FROM identity_runs;
      INSERT INTO identity_observations
      SELECT 'newer-'||id,'newer',kind,observation_id,source_account_id,account_mapping_id,issues_json FROM identity_observations;`);
      expect(current(w)).toEqual(expected);
      w.db.run("INSERT INTO identity_run_seals VALUES('newer',2,'2099-01-01T00:00:00Z')");
      expect(current(w)).toEqual([]);
      expect(current(w)).toEqual(legacy(w));
      await w.capture("sbi-securities", [pos]);
      expect(current(w)).toEqual(expected);
      expect(current(w)).toEqual(legacy(w));
    } finally {
      w.db.close();
    }
  }, 60_000);

  test("the four backfill parts cover every older seal, and a seal made between them is stored once", async () => {
    const w = new World(coreDatabase("0017", "0147"));
    try {
      const capture = (index: number) =>
        w.capture("sbi-securities", [position(`SYN${3000 + index}`)]);
      for (let index = 0; index < 24; index += 1) await capture(index);
      const parts = () =>
        w.db
          .query("SELECT DISTINCT substr(identity_run_id,1,4) AS part FROM identity_run_seals")
          .all()
          .map((row) => Math.floor(parseInt((row as { part: string }).part.at(-1)!, 16) / 4));
      expect(new Set(parts()).size).toBe(4);
      for (const [index, sql] of migrations.entries()) {
        w.db.exec(sql);
        // Each lands in some part's range, whether that part has run or not.
        for (let extra = 0; extra < 3; extra += 1) await capture(100 + 10 * index + extra);
      }
      expect(difference(w)).toEqual([]);
      expect(current(w)).toEqual(legacy(w));
    } finally {
      w.db.close();
    }
  }, 60_000);

  test("a usage unit is a use that states no currency", async () => {
    const w = new World();
    try {
      await w.capture("sbi-securities", [position("SYN0123")]);
      w.db.exec(`INSERT INTO identity_runs
      SELECT 'usage',parse_run_id,policy_version+1,created_at FROM identity_runs;
      INSERT INTO identity_observations
      SELECT 'usage-'||id,'usage',kind,observation_id,source_account_id,account_mapping_id,issues_json FROM identity_observations;
      INSERT INTO identity_instrument_uses
      SELECT 'usage-'||identity_observation_id,CASE role WHEN 'security' THEN 'usage-unit' ELSE role END,identifier_id,instrument_mapping_id FROM identity_instrument_uses;
      INSERT INTO identity_run_seals VALUES('usage',1,'2099-01-01T00:00:00Z');`);
      expect(current(w)).toHaveLength(1);
      expect(current(w)).toMatchObject([{ currency: null, currencyUnconfirmed: 0 }]);
      expect(current(w)).toEqual(legacy(w));
    } finally {
      w.db.close();
    }
  }, 60_000);

  test("a partial run's uses at migration appear only once, at seal", async () => {
    const w = new World(coreDatabase("0017", "0147"));
    try {
      await w.capture("sbi-securities", [position("SYN0123")]);
      w.db.exec(`INSERT INTO identity_runs
      SELECT 'pending',parse_run_id,policy_version+1,created_at FROM identity_runs;
      INSERT INTO identity_observations
      SELECT 'pending-'||id,'pending',kind,observation_id,source_account_id,account_mapping_id,issues_json FROM identity_observations;
      INSERT INTO identity_instrument_uses
      SELECT 'pending-'||identity_observation_id,role,identifier_id,instrument_mapping_id FROM identity_instrument_uses WHERE role='security';`);
      w.db.exec(migration);
      const count = () =>
        w.db
          .query("SELECT COUNT(*) AS n FROM sealed_instrument_uses WHERE identity_run_id='pending'")
          .get();
      expect(count()).toEqual({ n: 0 });
      expect(() =>
        w.db.run(
          "INSERT INTO sealed_instrument_uses SELECT * FROM instrument_use_inputs WHERE identity_run_id='pending'",
        ),
      ).toThrow("sealed_instrument_use_invalid");
      const before = current(w);
      expect(before).toEqual(legacy(w));
      w.db.run("INSERT INTO identity_run_seals VALUES('pending',1,'2099-01-01T00:00:00Z')");
      expect(count()).toEqual({ n: 1 });
      expect(current(w)).not.toEqual(before);
      expect(current(w)).toEqual(legacy(w));
    } finally {
      w.db.close();
    }
  }, 60_000);

  test("sealed references reject edits, replacement, duplicate witnesses and invented uses", async () => {
    const w = new World();
    try {
      const pos = position("SYN0123");
      await w.capture("sbi-securities", [pos, pos, position("SYN0124", "USD")]);
      const before = current(w);
      expect(before).toEqual(legacy(w));
      const refs = () =>
        w.db.query("SELECT * FROM sealed_instrument_uses ORDER BY identifier_id,witness_id").all();
      const original = refs();
      expect(original.length).toBeGreaterThan(1);
      for (const sql of [
        "UPDATE sealed_instrument_uses SET unit_id=NULL",
        "DELETE FROM sealed_instrument_uses",
      ])
        expect(() => w.db.run(sql)).toThrow("sealed_instrument_use_immutable");
      for (const sql of [
        "INSERT OR REPLACE INTO sealed_instrument_uses SELECT * FROM sealed_instrument_uses",
        "INSERT OR REPLACE INTO sealed_instrument_uses SELECT identifier_id,identity_run_id,is_security,trade_unit_id,NULL,witness_id FROM sealed_instrument_uses WHERE is_security=1",
        // The other observation is a valid witness for an already indexed use.
        "INSERT INTO sealed_instrument_uses SELECT * FROM instrument_use_references WHERE is_security=1 EXCEPT SELECT * FROM sealed_instrument_uses",
        "INSERT INTO sealed_instrument_uses SELECT 'invented',identity_run_id,is_security,trade_unit_id,unit_id,witness_id FROM sealed_instrument_uses",
        "INSERT INTO sealed_instrument_uses SELECT identifier_id,identity_run_id,is_security,trade_unit_id,'wrong',witness_id FROM sealed_instrument_uses WHERE is_security=1",
      ])
        expect(() => w.db.run(sql)).toThrow("sealed_instrument_use_invalid");
      expect(() =>
        w.db.run("INSERT OR REPLACE INTO sealed_instrument_uses(rowid) VALUES(1)"),
      ).toThrow(/rowid/u);
      expect(refs()).toEqual(original);
      expect(current(w)).toEqual(before);
    } finally {
      w.db.close();
    }
  });

  test("unit scope changes after sealing are evaluated at read time", async () => {
    const w = new World();
    try {
      await w.capture("sbi-securities", [position("SYN1234")], [], { partialUnit: "success" });
      await w.capture("sbi-securities", [position("SYN1235")], [], { partialUnit: "failed" });
      const scope = (kind: string) =>
        w.db.run(
          "UPDATE dataset_snapshot_policies SET unit_scope=? WHERE source_id='sbi-securities' AND dataset='domestic-cash-positions'",
          [kind],
        );
      scope("run");
      expect(current(w)).toEqual([]);
      scope("unit");
      expect(current(w)).toHaveLength(1);
      expect(current(w)).toEqual(legacy(w));
      scope("run");
      expect(current(w)).toEqual(legacy(w));
      expect(current(w)).toEqual([]);
    } finally {
      w.db.close();
    }
  });

  for (const seed of [1, 2, 3, 4, 5, 6]) {
    test(
      "frozen facts over mixed publication and policy histories, seed " + String(seed),
      async () => {
        const w = new World();
        // Break a run's card pin after its seal, the only way a sealed run
        // stops being eligible. The writer's guards refuse to create one.
        w.db.exec("DROP TRIGGER identity_vpass_binding_provenance");
        const unpin = (policy: "min" | "max") =>
          w.db.run(`INSERT OR IGNORE INTO identity_vpass_bindings
            SELECT id,999999,999999,'vpass-card-v1-'||printf('%064d',0) FROM identity_runs
             WHERE parse_run_id=(SELECT max(parse_run_id) FROM identity_runs)
             ORDER BY policy_version ${policy === "min" ? "ASC" : "DESC"} LIMIT 1`);
        let unpinned = 0;
        try {
          let state = seed;
          const draw = (n: number) => {
            state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
            return Math.floor((state / 4294967296) * n);
          };
          for (let iteration = 0; iteration < 8; iteration++) {
            const source = draw(3) === 0 ? BROKER_B : "sbi-securities";
            const positions = Array.from({ length: 1 + draw(4) }, () => ({
              ...position("SYN" + String(2000 + draw(6)), ["JPY", "USD", null][draw(3)]!),
              ...(source === BROKER_B
                ? { account: "synthetic-broker-b:custody", market: null, extra: { country: "JP" } }
                : {}),
            }));
            const publish = iteration === 0 || draw(4) !== 0;
            const capture = await w.capture(source, positions, [], { publish });
            if (publish && draw(3) === 0) await w.reidentify(capture, 90);
            if (publish && draw(3) === 0)
              await w.capture(source, positions.slice(1), [], { reparseOf: capture });
            if (iteration > 0 && draw(4) === 0)
              w.db.run(
                "INSERT INTO fetch_run_annotations VALUES(?,'exclude_from_financial_views')",
                [capture.run],
              );
            expect(current(w)).toEqual(legacy(w));
            if (iteration > 0 && draw(3) === 0) {
              unpin(draw(2) === 0 ? "min" : "max");
              unpinned += 1;
              expect(current(w)).toEqual(legacy(w));
            }
          }
          expect(difference(w)).toEqual([]);
          expect(unpinned).toBeGreaterThan(0);
          expect(current(w).length).toBeGreaterThan(0);
        } finally {
          w.db.close();
        }
      },
      60_000,
    );
  }
});
