// Migration 0113: `aggregator_link_status_observations` (ADR 0132). Every
// row and value here is synthetic.
import { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { CORE_MIGRATIONS_URL, migrationFiles, migrationSql } from "../src/migrations.ts";
import { seedPilotRows } from "./core-fixture.ts";

const MIGRATION = "0113_aggregator_link_status_observations.sql";
const COLUMNS =
  "parse_run_id,ordinal,link_state,reason,provider_last_fetched_at,provider_failed_at,observed_at,raw_locator";

let image: Uint8Array;
beforeAll(() => {
  const db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys=ON");
  const files = migrationFiles(CORE_MIGRATIONS_URL);
  for (const file of files.slice(0, files.indexOf(MIGRATION) + 1))
    db.exec(migrationSql(CORE_MIGRATIONS_URL, file));
  seedPilotRows(db);
  db.run(
    `INSERT INTO aggregator_link_status_observations(id,${COLUMNS}) VALUES
      (1,1,1,'ok',NULL,'2099-11-28T06:37:00.000Z',NULL,'2099-11-28T21:15:32.611Z','html:accounts-index:row-1'),
      (2,1,2,'error','setting_error_access_expired','2099-09-21T17:45:00.000Z','2099-10-31T17:31:00.000Z','2099-11-28T21:15:32.611Z','html:accounts-index:row-2')`,
  );
  image = db.serialize();
  db.close();
});
function db(): Database {
  const copy = Database.deserialize(image);
  copy.exec("PRAGMA foreign_keys=ON");
  return copy;
}
const insert = (values: string) =>
  `INSERT INTO aggregator_link_status_observations(${COLUMNS}) VALUES(${values})`;

describe("aggregator_link_status_observations", () => {
  test("is append-only and refuses replacement on the id and on (parse run, ordinal)", () => {
    const d = db();
    expect(() =>
      d.run("UPDATE aggregator_link_status_observations SET link_state='ok' WHERE id=2"),
    ).toThrow("append-only");
    expect(() => d.run("DELETE FROM aggregator_link_status_observations WHERE id=1")).toThrow(
      "append-only",
    );
    expect(() =>
      d.run(
        `INSERT OR REPLACE INTO aggregator_link_status_observations(id,${COLUMNS}) VALUES(1,1,9,'ok',NULL,'2099-11-28T06:37:00.000Z',NULL,'x','y')`,
      ),
    ).toThrow("replacement is forbidden");
    expect(() =>
      d.run(
        `INSERT OR REPLACE INTO aggregator_link_status_observations(${COLUMNS}) VALUES(1,2,'ok',NULL,'2099-11-28T06:37:00.000Z',NULL,'x','y')`,
      ),
    ).toThrow("replacement is forbidden");
    expect(
      d
        .query("SELECT ordinal,link_state FROM aggregator_link_status_observations ORDER BY id")
        .all(),
    ).toEqual([
      { ordinal: 1, link_state: "ok" },
      { ordinal: 2, link_state: "error" },
    ]);
  });

  test("holds only closed codes and UTC instants", () => {
    const d = db();
    const at = "'2099-11-28T06:37:00.000Z'";
    for (const values of [
      `1,3,'broken',NULL,${at},NULL,'x','y'`, // state outside the closed list
      `1,3,'error',NULL,${at},NULL,'x','y'`, // an error with no reason
      `1,3,'ok','error_other',${at},NULL,'x','y'`, // a reason without an error
      `1,3,'error','設定エラー',${at},NULL,'x','y'`, // provider text as a reason
      `1,3,'ok',NULL,'11/28 15:37',NULL,'x','y'`, // not an instant
      `1,3,'ok',NULL,${at},${at},'x','y'`, // a failure time on a link that is not in error
      `1,3,'error','error_other',${at},'2099-01-01T00:00:00.000Z','x','y'`, // failed before the last fetch
      `1,0,'ok',NULL,${at},NULL,'x','y'`, // ordinal out of range
      `999,3,'ok',NULL,${at},NULL,'x','y'`, // no such parse run
    ])
      expect(() => d.run(insert(values))).toThrow();
    d.run(insert(`1,3,'unrecognized',NULL,${at},NULL,'x','y'`));
    d.run(insert(`1,4,'error','error_other',${at},NULL,'x','y'`));
    // A last-fetch line that did not read: no instant, and no ordering check.
    d.run(insert(`1,5,'error','error_other',NULL,${at},'x','y'`));
    d.run(insert(`1,6,'ok',NULL,NULL,NULL,'x','y'`));
  });
});
