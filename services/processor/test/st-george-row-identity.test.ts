// The bank's first view and its history search write one description with and
// without a space between its parts. Both captures stay published, and the
// transaction list shows each row once.
import { afterAll, expect, test } from "bun:test";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket.ts";
import { transactionsSql } from "../../../packages/read-model/src/sql.ts";
import { coreDatabase, sqliteD1 } from "../../../packages/storage-d1/test/sqlite.ts";
import { snapshot } from "../../collector-st-george/test/fixture.ts";
import { sweep } from "../src/worker.ts";
import { seedArtifact } from "./harness.ts";

const db = coreDatabase();
afterAll(() => db.close());

test("a row whose description differs by a space only is listed once", async () => {
  const objects = new FakeR2Bucket();
  const env = { DB: sqliteD1(db), EVIDENCE: objects, DATA: objects } as unknown as Env;
  const capture = (descriptions: readonly string[], changed = {}) => {
    const value = snapshot();
    const [account] = value.accounts;
    const [row] = account!.transactions;
    account!.transactions = descriptions.map((description) => ({
      ...row!,
      description,
      ...changed,
    }));
    return value;
  };
  const listed = () => {
    const { sql, args } = transactionsSql({}, 0);
    return db
      .query(sql)
      .all(...(args as string[]))
      .map((row) => (row as { description: string }).description)
      .sort();
  };
  const seed = async (id: number, value: object) => {
    await seedArtifact(env, id, "st-george", "account-snapshot", "account-snapshot.json", value);
    expect(await sweep(env)).toMatchObject({ parsed: 2, error: 0 });
  };
  await seed(1, capture(["Purchase 01 Synthetic shop"]));
  await seed(2, capture(["Purchase 01Synthetic shop"]));
  expect(
    db
      .query("SELECT count(DISTINCT external_id) ids, count(*) n FROM transaction_observations")
      .get(),
  ).toEqual({ ids: 2, n: 2 });
  expect(listed()).toEqual(["Purchase 01Synthetic shop"]);
  // Two equal rows of one capture are two transactions, and so are rows with
  // another category or balance.
  await seed(3, capture(["Purchase 01 Synthetic shop", "Purchase 01 Synthetic shop"]));
  expect(listed()).toHaveLength(2);
  await seed(4, capture(["Purchase 01 Synthetic shop"], { category: "Food" }));
  expect(listed()).toHaveLength(3);
  await seed(5, capture(["Purchase 01 Synthetic shop"], { balanceText: "$121.00" }));
  expect(listed()).toHaveLength(4);
});
