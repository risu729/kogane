// What waits for the owner's decision (packages/application/src/query/
// pending-decisions.ts, ADR 0126) on the complete CORE schema under workerd's
// SQLite: every line's query is planned by key or by one index range without
// table statistics, and the read writes nothing. Every value is synthetic.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Miniflare } from "miniflare";
import type { Grant } from "../../../packages/application/src/index.ts";
import {
  PENDING_CARD_OWNERSHIP_SQL,
  PENDING_CARD_SETTLEMENTS_SQL,
  PENDING_CHANGE_PLANS_SQL,
  PENDING_POSTED_LINKS_SQL,
  readPendingDecisions,
} from "../../../packages/application/src/query/pending-decisions.ts";
import { PENDING_DECISION_KINDS } from "../../../packages/domain/src/pending-decisions.ts";
import { d1Executor } from "../../../packages/read-model/src/d1.ts";
import { startPipeline } from "./harness.ts";

let mf: Miniflare, env: Env, db: D1Database;
beforeAll(async () => {
  ({ mf, env } = await startPipeline());
  db = env.DB;
}, 60000);
afterAll(async () => {
  await mf?.dispose();
});

const WHOLE: Grant = {
  principal: "synthetic-owner",
  scopes: { sources: "*", accounts: "*" },
  capabilities: ["records.read", "interpretation.propose"],
  budget: { maxRows: 1000, maxProposalTargets: 1, maxExplainDepth: 6 },
};
const SERVED = { cardSettlements: true, cardPurchases: true, commands: true };
/** Rows per table of the store, so a read that writes anything is seen. Each
 * table is a column of one statement (D1 returns at most 100 columns), all in
 * one batch: a statement per table cost a synchronous round trip to workerd
 * per `prepare`, most of the first case's time on the CORE schema (as in
 * card-debit-accounts.test.ts). */
async function tableCounts(): Promise<Record<string, number>> {
  const names = await db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' ORDER BY name",
    )
    .all<{ name: string }>();
  const chunks = Array.from({ length: Math.ceil(names.results.length / 100) }, (_, n) =>
    names.results.slice(n * 100, n * 100 + 100),
  );
  const results = await db.batch<Record<string, number>>(
    chunks.map((chunk) =>
      db.prepare(
        "SELECT " +
          chunk.map(({ name }, column) => `(SELECT count(*) FROM "${name}") AS c${column}`).join(),
      ),
    ),
  );
  const counts: Record<string, number> = {};
  chunks.forEach((chunk, n) =>
    chunk.forEach(({ name }, column) => {
      const count = results[n]!.results[0]![`c${column}`];
      // A count read under the wrong column would compare equal before and
      // after any write, so it fails here instead.
      if (typeof count !== "number") throw new Error(`no row count for ${name}`);
      counts[name] = count;
    }),
  );
  return counts;
}

test("every line is counted on the complete schema, and the read writes nothing", async () => {
  const before = await tableCounts();
  const outcome = await readPendingDecisions({
    grant: WHOLE,
    sql: d1Executor(db),
    served: SERVED,
    now: "2098-03-01T00:00:00.000Z",
  });
  if (!outcome.ok) throw new Error(outcome.error.code);
  expect(outcome.answer.kinds.map((line) => [line.kind, line.state, line.count])).toEqual(
    PENDING_DECISION_KINDS.map((kind) => [kind, "counted", 0]),
  );
  expect(await tableCounts()).toEqual(before);
});

test("every line's query reaches rows by key or by one index range, without table statistics", async () => {
  expect(
    await db
      .prepare("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE 'sqlite_stat%'")
      .first("n"),
  ).toBe(0);
  // The one base table a plan may scan whole: the candidates, once (as the
  // カード照合 statement page does).
  const scannedTables =
    /^SCAN (card_settlement_decisions|entity_relations|decision_revisions|reconciliation_proposals|change_plans|n|r|d)\b/u;
  for (const [name, sql, binds] of [
    ["statements", PENDING_CARD_SETTLEMENTS_SQL, []],
    ["ownership", PENDING_CARD_OWNERSHIP_SQL, [5, "[]"]],
    ["links", PENDING_POSTED_LINKS_SQL, [1001, 5, 1000]],
    ["plans", PENDING_CHANGE_PLANS_SQL, [1001, 5, "2098", "2098"]],
  ] as const) {
    const plan = (
      await db
        .prepare("EXPLAIN QUERY PLAN " + sql)
        .bind(...binds)
        .all<{ detail: string }>()
    ).results.map((row) => row.detail);
    expect({ name, scans: plan.filter((detail) => scannedTables.test(detail)) }).toEqual({
      name,
      scans: [],
    });
  }
});
