// The parser boundary starts at the sealed run. No collector, dispatch,
// credential, ingest client or provider connection is registered by this test.
import { afterAll, expect, test } from "bun:test";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket.ts";
import { resolveIdentity } from "../../../packages/identity/src/index.ts";
import { mercariFixture } from "../../../packages/parsers/test/mercari-fixture.ts";
import { createD1ObservationReader, PAGE_LIMIT } from "../../../packages/read-model/src/index.ts";
import { coreDatabase, sqliteD1 } from "../../../packages/storage-d1/test/sqlite.ts";
import { createSqliteReadDatabase } from "../../../packages/storage-d1/test/sqlite-read-database.ts";
import { identitySweep } from "../src/identity-store.ts";
import { sweep } from "../src/worker.ts";
import { seedUnitRun } from "./harness.ts";

const db = coreDatabase();
const read = createSqliteReadDatabase();
const objects = new FakeR2Bucket();
const env = {
  DB: sqliteD1(db),
  READ: read.d1,
  EVIDENCE: objects,
  DATA: objects,
} as unknown as Env;
afterAll(() => {
  db.close();
  read.sqlite.close();
});

test("a partial family run publishes only the successful sales page window, without wallet assets", async () => {
  const source = "mercari-family";
  const payload = mercariFixture();
  const fetchedAtMs = Date.parse("2096-03-01T00:00:00.000Z");
  await seedUnitRun(env, {
    id: 871,
    source,
    dataset: "sales-history",
    runOutcome: "partial",
    fetchedAtMs,
    units: [
      {
        id: 8710,
        key: "sales-history",
        outcome: "success",
        artifacts: [{ id: 871, key: "sales-history.json", payload }],
      },
      {
        id: 8711,
        key: "other-inquiry",
        outcome: "failed",
        failureCode: "unavailable",
        artifacts: [{ id: 872, key: "other.json", payload }],
      },
    ],
  });
  expect(await sweep(env)).toMatchObject({ parsed: 1, error: 0 });
  await identitySweep(env.DB, resolveIdentity, 40);
  expect(
    db.query("SELECT count(*) AS n FROM source_accounts WHERE source_id='mercari-family'").get(),
  ).toEqual({ n: 1 });
  expect(
    db
      .query(
        "SELECT mode,completeness,membership_complete,observed_count FROM parse_coverage_claims WHERE parent_run_status='partial'",
      )
      .all(),
  ).toEqual([
    { mode: "window", completeness: "unknown", membership_complete: 0, observed_count: 20 },
  ]);
  expect(
    db
      .query(
        "SELECT status,count(*) AS n,count(DISTINCT external_id) AS ids FROM transaction_observations GROUP BY status",
      )
      .all(),
  ).toEqual([{ status: "reported-sale", n: 20, ids: 20 }]);
  expect(
    db
      .query(
        "SELECT amount_text, amount_minor,json_extract(extra_json,'$._kogane.salesFeeYen') AS fee,json_extract(extra_json,'$._kogane.shippingYen') AS shipping FROM transaction_observations LIMIT 1",
      )
      .get(),
  ).toEqual({
    amount_text: "1140",
    amount_minor: 1140,
    fee: "150",
    shipping: "210",
  });
  const reader = createD1ObservationReader(env.DB);
  const latest = () => reader.listTransactions({ source, offset: 0 });
  const published = await latest();
  expect(published).toHaveLength(20);
  expect(await reader.listLatestBalances({ source, offset: 0, limit: PAGE_LIMIT })).toHaveLength(0);

  // Repeating an item across page boundaries invalidates the new inquiry.
  const repeated = mercariFixture(2);
  repeated.pages[1]!.rows[7]![0] = repeated.pages[0]!.rows[8]![0]!;
  await seedUnitRun(env, {
    id: 873,
    source,
    dataset: "sales-history",
    runOutcome: "success",
    fetchedAtMs: fetchedAtMs + 1000,
    units: [
      {
        id: 8730,
        key: "sales-history",
        outcome: "success",
        artifacts: [{ id: 873, key: "sales-history.json", payload: repeated }],
      },
    ],
  });
  expect(await sweep(env)).toMatchObject({ parsed: 0, error: 1 });
  expect(
    db
      .query(
        "SELECT fetch_artifact_id,parser_name FROM published_parse_runs ORDER BY fetch_artifact_id",
      )
      .all(),
  ).toEqual([{ fetch_artifact_id: 871, parser_name: "mercari-sales-history" }]);
  expect(await latest()).toEqual(published);

  // A later window that overlaps the first lists each sale once, in its newest
  // form, and keeps a sale that moved out of the window.
  const overlapping = mercariFixture();
  const [corrected] = overlapping.pages[0]!.rows;
  corrected!.splice(1, 6, "¥1600", "¥160", "¥210", "---", "10%", "¥1230");
  overlapping.pages[0]!.rows[19]![0] = "mercari-sale-v1-" + "f".repeat(64);
  await seedUnitRun(env, {
    id: 874,
    source,
    dataset: "sales-history",
    runOutcome: "success",
    fetchedAtMs: fetchedAtMs + 2000,
    units: [
      {
        id: 8740,
        key: "sales-history",
        outcome: "success",
        artifacts: [{ id: 874, key: "sales-history.json", payload: overlapping }],
      },
    ],
  });
  expect(await sweep(env)).toMatchObject({ parsed: 1, error: 0 });
  const merged = await latest();
  expect(merged).toHaveLength(21);
  expect(new Set(merged.map((row) => row.external_id)).size).toBe(21);
  expect(merged.filter((row) => row.external_id === corrected![0])).toMatchObject([
    { amount_minor: "1230" },
  ]);
});
