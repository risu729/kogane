// The first test starts at a sealed run. The second registers a run written by
// the collector under the real ingest bootstrap. No provider is contacted.
import type { SQLQueryBindings } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { cardSettingAccounts } from "../../../packages/application/src/operations/card-debit-account-target.ts";
import { reviewUpcomingCardBills } from "../../../packages/application/src/query/card-upcoming-bills.ts";
import { sqliteCommandStore } from "../../../packages/application/test/sqlite-store.ts";
import { persistRun } from "../../../packages/collection/src/writer.ts";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket.ts";
import { cardDebitAccountSettingDecisionSubject } from "../../../packages/domain/src/card-debit-account-setting.ts";
import { resolveIdentity } from "../../../packages/identity/src/index.ts";
import {
  cardOverview,
  confirmedUsage,
  testCard,
  unconfirmedUsage,
} from "../../../packages/parsers/test/mufg-card-fixture.ts";
import { createD1ObservationReader, PAGE_LIMIT } from "../../../packages/read-model/src/index.ts";
import {
  coreDatabase,
  fullCoreDatabase,
  sqliteD1,
} from "../../../packages/storage-d1/test/sqlite.ts";
import { createSqliteReadDatabase } from "../../../packages/storage-d1/test/sqlite-read-database.ts";
import {
  captureMonth,
  captureOverview,
  type CardResult,
} from "../../collector-mufg-card/src/collection.ts";
import { mufgCardRunPlan } from "../../collector-mufg-card/src/storage.ts";
import { registerCollectionRun } from "../src/collection/index.ts";
import { identitySweep } from "../src/identity-store.ts";
import { promoteRewardClaims } from "../src/reward-claims-job.ts";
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

/** The confirmed amount is the card's next bill, and the owner's setting names
 * the account it is debited from (ADR 0114, ADR 0139). */
async function expectUpcomingBill() {
  const upcoming = async () => {
    const outcome = await reviewUpcomingCardBills({
      grant: {
        principal: "synthetic-reader",
        scopes: { sources: "*", accounts: "*" },
        capabilities: ["records.read"],
        budget: { maxRows: 1000, maxProposalTargets: 1, maxExplainDepth: 6 },
      },
      sql: {
        all: async <T>(sql: string, args: readonly unknown[]) =>
          db.query(sql).all(...(args as SQLQueryBindings[])) as T[],
        first: async <T>(sql: string, args: readonly unknown[]) =>
          (db.query(sql).get(...(args as SQLQueryBindings[])) as T | null) ?? null,
      },
      date: "2096-02-05",
    });
    if (!outcome.ok) throw new Error(JSON.stringify(outcome.error));
    return outcome.review.bills;
  };
  const bill = {
    card: { source: "mufg-card", sourceAccount: "mufg-card:" + testCard },
    statementPeriod: "2096-02",
    debitDate: "2096-02-09",
    amount: { value: "2400", unit: "JPY", status: "exact" },
  };
  expect(await upcoming()).toMatchObject([{ ...bill, debitAccount: { answer: "unknown" } }]);
  db.run("INSERT INTO accounts VALUES('acct-bank','Synthetic','deposit','identified')");
  db.run(
    `INSERT INTO source_accounts VALUES('sa-bank','smbc-bank','collector-r2-importer','["smbc-bank:ordinary-yen"]')`,
  );
  db.run(
    "INSERT INTO account_mappings VALUES('m-bank','sa-bank',1,'acct-bank','rule','synthetic',1,'2026-01-01','Synthetic','identified')",
  );
  const { id } = db
    .query(
      `SELECT m.account_id AS id FROM current_account_mappings m JOIN source_accounts s ON s.id=m.source_account_id
       WHERE s.source_id='mufg-card' AND s.reference_json NOT LIKE '%exchangeable%'`,
    )
    .get() as { id: string };
  const store = sqliteCommandStore(db);
  expect(await cardSettingAccounts(store, id, "acct-bank")).toEqual({ ok: true });
  const setting = "cdas_" + "1".repeat(64);
  db.run(
    `INSERT INTO decision_revisions(id,subject_kind,subject_ref,revision,decision_kind,method,actor_id,operation_id,reason,evidence_refs_json,previous_revision,superseded_by,created_at)
     VALUES('dr-setting','relation',?,1,'accept','manual','synthetic-operator',NULL,'synthetic','[]',NULL,NULL,'2096-01-01T00:00:00Z')`,
    [cardDebitAccountSettingDecisionSubject(setting)],
  );
  db.run(
    "INSERT INTO card_debit_account_settings VALUES(?,1,'record',?,'acct-bank','2096-01-01',NULL,'dr-setting','2096-01-01T00:00:00Z')",
    [setting, id],
  );
  expect(await upcoming()).toMatchObject([
    { ...bill, debitAccount: { answer: "owner-setting", sourceAccount: "smbc-bank:ordinary-yen" } },
  ]);
}

test("MDC publishes a bound card's payment and point displays and only the confirmed item rows", async () => {
  const source = "mufg-card";
  async function seed(
    id: number,
    details: boolean,
    payload: ReturnType<typeof cardOverview> | ReturnType<typeof confirmedUsage>,
  ) {
    await seedUnitRun(env, {
      id,
      source,
      dataset: details ? "confirmed-usage" : "billing-overview",
      runOutcome: "success",
      fetchedAtMs: Date.parse("2096-02-04T00:00:00.000Z") + id * 1000,
      units: [
        {
          id: id * 10,
          key: details ? "confirmed:" + testCard + ":2096-02" : "overview:" + testCard,
          outcome: "success",
          artifacts: [
            {
              id,
              key: details
                ? "confirmed/" + testCard + "/2096-02.json"
                : "overview/" + testCard + ".json",
              payload,
            },
          ],
        },
      ],
    });
  }
  await seed(901, false, cardOverview());
  await seed(902, true, confirmedUsage());
  expect(await sweep(env)).toMatchObject({ parsed: 2, error: 0 });
  await identitySweep(env.DB, resolveIdentity, 40);
  const reader = createD1ObservationReader(env.DB);
  const latest = () => reader.listLatestBalances({ source, offset: 0, limit: PAGE_LIMIT });
  const tx = () => reader.listTransactions({ source, offset: 0 });
  const balances = await latest();
  expect(balances.map((row) => row.metric).sort()).toEqual([
    "displayed_confirmed_payment_yen",
    "displayed_exchangeable_points",
    "displayed_provisional_payment_yen",
  ]);
  const events = await tx();
  expect(events).toHaveLength(2);
  expect(
    db.query("SELECT count(*) AS n FROM source_accounts WHERE source_id='mufg-card'").get(),
  ).toEqual({ n: 2 });
  expect(await promoteRewardClaims(env.DB)).toMatchObject({ promoted: 0 });
  await expectUpcomingBill();
  await seed(903, false, { ...cardOverview(), card: "card-othercardfixture" });
  await seed(904, true, { ...confirmedUsage(), rows: [] });
  expect(await sweep(env)).toMatchObject({ parsed: 0, error: 2 });
  expect(await latest()).toEqual(balances);
  expect(await tx()).toEqual(events);
  expect(
    db.query("SELECT fetch_artifact_id FROM published_parse_runs ORDER BY fetch_artifact_id").all(),
  ).toEqual([{ fetch_artifact_id: 901 }, { fetch_artifact_id: 902 }]);
  // The same month again, with one line corrected: nothing is listed twice and
  // the old form of the corrected line is gone from the list.
  const [kept, corrected] = confirmedUsage().rows;
  await seed(905, true, {
    ...confirmedUsage(),
    rows: [kept!, corrected!.map((cell, index) => (index === 4 ? "1,300" : cell))],
  });
  expect(await sweep(env)).toMatchObject({ parsed: 1, error: 0 });
  expect((await tx()).map((row) => row.amount_minor).sort()).toEqual(["1200", "1300"]);
});

test("a confirmed bill replaces its open month, and a run of another card leaves the first card's values", async () => {
  const db = fullCoreDatabase();
  const read = createSqliteReadDatabase();
  try {
    db.exec(
      readFileSync(new URL("../../../infra/bootstrap/ingest-clients.sql", import.meta.url), "utf8"),
    );
    const bucket = new FakeR2Bucket();
    const env = {
      DB: sqliteD1(db),
      READ: read.d1,
      EVIDENCE: bucket,
      DATA: bucket,
      SHARED_R2_INGEST_ENABLED: "true",
      COLLECTION_INGEST_CLIENT: "processor-shared-r2",
    } as unknown as Env;
    const run = (runId: string, minute: string, card: CardResult) =>
      mufgCardRunPlan({
        runId,
        version: "mufg-card-collector-v1",
        startedAt: `2023-12-31T15:${minute}:00.000Z`,
        completedAt: `2023-12-31T15:${minute}:40.000Z`,
        outcome: { card, closeFailed: false },
      });
    const unread = {
      otherMethods: "unreadable",
      revolving: "unreadable",
      unread: "unreadable",
    } as const;
    const open = unconfirmedUsage();
    const closed = { ...open, heading: confirmedUsage().heading, rows: open.rows.slice(1) };
    const plans = [
      await run("mufg-first", "00", {
        card: testCard,
        overview: { body: captureOverview(testCard, cardOverview()) },
        months: [
          {
            month: "2096-02",
            result: {
              body: captureMonth("confirmed", testCard, "2096-02", confirmedUsage(), "2400"),
            },
          },
          { month: "2096-01", result: { error: "total-mismatch" } },
        ],
        unconfirmed: [
          {
            month: "2096-03",
            result: { body: captureMonth("unconfirmed", testCard, "2096-03", open, "2400") },
          },
        ],
        checks: { otherMethods: "in_use", revolving: "unused", unread: "in_use" },
      }),
      await run("mufg-second", "45", {
        card: "card-syntheticseconds",
        overview: { body: captureOverview("card-syntheticseconds", cardOverview()) },
        months: [],
        unconfirmed: [],
        checks: unread,
      }),
      await run("mufg-third", "50", {
        card: testCard,
        overview: { body: captureOverview(testCard, cardOverview()) },
        months: [
          {
            month: "2096-03",
            result: { body: captureMonth("confirmed", testCard, "2096-03", closed, "1200") },
          },
        ],
        unconfirmed: [],
        checks: { otherMethods: "in_use", revolving: "unused", unread: "in_use" },
      }),
    ];
    for (const plan of plans.slice(0, 2))
      expect((await persistRun(env.EVIDENCE, plan)).outcome).not.toBe("conflict");
    expect(
      await registerCollectionRun(env, { source: "mufg-card", runId: "mufg-first" }),
    ).toMatchObject({ outcome: "registered", artifacts: 3 });
    expect(await sweep(env)).toMatchObject({ parsed: 3, error: 0 });
    expect(
      await registerCollectionRun(env, { source: "mufg-card", runId: "mufg-second" }),
    ).toMatchObject({ outcome: "registered", artifacts: 1 });
    expect(await sweep(env)).toMatchObject({ parsed: 1, error: 0 });
    const reader = createD1ObservationReader(env.DB);
    expect(
      await reader.listLatestBalances({ source: "mufg-card", offset: 0, limit: PAGE_LIMIT }),
    ).toHaveLength(6);
    const statuses = async () =>
      (await reader.listTransactions({ source: "mufg-card", offset: 0 }))
        .map((row) => row.status)
        .sort();
    const [billed, pending] = ["reported-usage", "reported-unconfirmed-usage"];
    expect(await statuses()).toEqual([pending, pending, billed, billed]);
    // The bill of the open month is confirmed, with one line less.
    expect((await persistRun(env.EVIDENCE, plans[2]!)).outcome).not.toBe("conflict");
    await registerCollectionRun(env, { source: "mufg-card", runId: "mufg-third" });
    expect(await sweep(env)).toMatchObject({ parsed: 2, error: 0 });
    expect(await statuses()).toEqual([billed, billed, billed]);
    expect(
      db
        .query(
          `SELECT scope,answer FROM usage_check_state
           WHERE source_id='mufg-card' AND check_name='unread-usage' ORDER BY scope`,
        )
        .all(),
    ).toEqual([
      { scope: "card-syntheticfixture", answer: "in_use" },
      { scope: "card-syntheticseconds", answer: "unreadable" },
    ]);
  } finally {
    db.close();
    read.sqlite.close();
  }
}, 60_000);
