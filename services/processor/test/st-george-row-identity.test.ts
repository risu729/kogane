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
  const capture = (descriptions: readonly string[], changed = {}, accountKey?: string) => {
    const value = snapshot();
    const [account] = value.accounts;
    if (accountKey) account!.accountKey = accountKey;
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
  // Two equal rows of one capture are two transactions, and so are rows that
  // differ in anything else.
  await seed(3, capture(["Purchase 01 Synthetic shop", "Purchase 01 Synthetic shop"]));
  expect(listed()).toHaveLength(2);
  for (const [index, changed] of [
    { description: "Purchase 02 Synthetic shop" },
    { category: "Food" },
    { balanceText: "$121.00" },
    { dateText: "11/09/2026" },
    { debitText: "$6.00" },
    { debitText: "", creditText: "$5.00" },
  ].entries()) {
    await seed(4 + index, capture(["Purchase 01 Synthetic shop"], changed));
    expect(listed()).toHaveLength(3 + index);
  }
  await seed(10, capture(["Purchase 01 Synthetic shop"], {}, "b".repeat(64)));
  expect(listed()).toHaveLength(9);
});

test("a credit restores the balance between two purchases with differently spaced descriptions", async () => {
  const store = coreDatabase();
  try {
    const objects = new FakeR2Bucket();
    const env = { DB: sqliteD1(store), EVIDENCE: objects, DATA: objects } as unknown as Env;
    const { sql, args } = transactionsSql({}, 0);
    const listed = store.query<{ description: string; amount_minor: string }, string[]>(sql);
    const spaced = "Synthetic shop";
    const joined = "Syntheticshop";
    // From AUD 125 to 120, back to 125, then to 120 again. Both purchases
    // have the same date, category, amount and balance after the debit.
    const spellings = [
      [spaced, joined],
      [joined, joined],
      [spaced, spaced],
      [joined, spaced],
    ] as const;
    for (const [index, [first, last]] of spellings.entries()) {
      const value = snapshot();
      const account = value.accounts[0]!;
      const debit = account.transactions[0]!;
      account.historyFrom = "2019-09-12";
      account.historyTo = "2026-09-12";
      account.transactions = [
        { ...debit, description: first },
        {
          ...debit,
          description: "Refund",
          debitText: "",
          creditText: "$5.00",
          balanceText: "$125.00",
        },
        { ...debit, description: last },
      ];
      await seedArtifact(
        env,
        index + 1,
        "st-george",
        "account-snapshot",
        "account-snapshot.json",
        value,
        true,
        Date.parse(value.observedAt) + index,
      );
      expect(await sweep(env)).toMatchObject({ parsed: 2, error: 0 });
      const rows = listed.all(...(args as string[]));
      expect(rows.reduce((balance, row) => balance + BigInt(row.amount_minor), 12500n)).toBe(
        12000n,
      );
      expect(rows.map((row) => row.description).sort()).toEqual([first, last, "Refund"].sort());
    }
  } finally {
    store.close();
  }
});
