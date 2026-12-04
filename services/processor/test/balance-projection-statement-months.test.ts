// Differential test of the MyJCB statement months (ADR 0001's amendment of
// 2026-12-01): the balance projection built by the Processor's own job
// answers the same rows as the request-time latest-balance read, in the
// summaries view and the unfiltered list, and no month reads as `conflict`
// because another month exists. Synthetic evidence only: no real account,
// card or amount appears here.
import { afterAll, expect } from "bun:test";
import type { Miniflare } from "miniflare";
import { resolveIdentity } from "../../../packages/identity/src/index.ts";
import { d1Executor } from "../../../packages/read-model/src/d1.ts";
import {
  createD1ObservationReader,
  PAGE_LIMIT,
  type MeasureView,
} from "../../../packages/read-model/src/index.ts";
import { createReadProjectionReader } from "../../../packages/storage-d1/src/read/reader.ts";
import { runBalanceProjection } from "../src/balance-projection-job.ts";
import { identitySweep } from "../src/identity-store.ts";
import { publishParse, seedArtifact, startPipeline } from "./harness.ts";
import { settledTest } from "./support/settle.ts";

let mf: Miniflare;
let env: Env;
// Started while the module loads, never in a hook (test/support/settle.ts).
({ mf, env } = await startPipeline());
const test = settledTest();
afterAll(async () => {
  await mf?.dispose();
});

const on = (): Env => ({ ...env, BALANCE_PROJECTION_ENABLED: "1" }) as unknown as Env;

const PARSER = "myjcb-credit-past-month-balances";
const METRIC = "credit_statement_payment_amount";

async function parse(artifactId: number, parser: string, version: string): Promise<number> {
  const row = await env.DB.prepare(
    `INSERT INTO parse_runs (fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json)
     VALUES (?,?,?,'2026-11-01T00:00:00Z','ok','[]') RETURNING id`,
  )
    .bind(artifactId, parser, version)
    .first<{ id: number }>();
  await publishParse(env.DB, row!.id);
  return row!.id;
}

/** One past-months item: its payment total, settlement month and position. */
async function month(
  parseRunId: number,
  connection: string,
  amount: number,
  asOf: string | null,
  detailMonth: number,
): Promise<number> {
  const row = await env.DB.prepare(
    `INSERT INTO balance_observations
       (parse_run_id,source_account,metric,instrument,amount_minor,amount_text,as_of,observed_at,
        raw_locator,extra_json)
     VALUES (?,?,?,'JPY',?,?,?,'2026-11-01T00:00:00Z',?,?) RETURNING id`,
  )
    .bind(
      parseRunId,
      `myjcb:${connection}:root`,
      METRIC,
      amount,
      String(amount),
      asOf,
      `json:$.result.detailPastJsonInfo[${String(detailMonth)}].payAmount`,
      JSON.stringify({
        _kogane: {
          canonicalDataset: "credit-past-months",
          sourceAccountScope: "root-statement-aggregate",
          detailMonth,
          amountSign: "provider-statement-total",
        },
      }),
    )
    .first<{ id: number }>();
  return row!.id;
}

/** A sealed past-months capture of one connection at `fetchedAtMs`. */
async function capture(id: number, connection: string, fetchedAtMs: number): Promise<number> {
  await seedArtifact(
    env,
    id,
    "myjcb",
    "credit-past-months",
    `${connection}/credit-past-months.json`,
    { synthetic: id },
    true,
    fetchedAtMs,
  );
  return await parse(id, PARSER, "1.0.0");
}

/**
 * Organizes every published observation, as the identity lane does before a
 * build, so each connection root is the subject production builds from.
 */
async function organize(): Promise<void> {
  for (let pass = 0; pass < 20; pass++)
    if ((await identitySweep(env.DB, resolveIdentity, 40)).processedRuns === 0) return;
  throw new Error("identity sweep did not settle");
}

const views: (MeasureView | undefined)[] = ["summaries", undefined];

/** The request-time read and the projection's v1 window, as observation ids. */
async function bothPaths(measureView: MeasureView | undefined) {
  const scope = { source: "myjcb", ...(measureView === undefined ? {} : { measureView }) };
  const requestTime = await createD1ObservationReader(env.DB).listLatestBalances({
    ...scope,
    offset: 0,
    limit: PAGE_LIMIT,
  });
  const reader = createReadProjectionReader(d1Executor(env.DB), d1Executor(env.READ));
  const snapshot = await reader.currentSnapshot();
  expect(snapshot).not.toBeNull();
  const projected = await reader.latestPage(snapshot!.snapshot_id, scope, 500, -1);
  const legacy = await reader.legacyLatestPage(snapshot!.snapshot_id, scope, 0, 501);
  return { requestTime, projected, legacy };
}

test("three MyJCB statement months answer three months from the projection and the request-time read", async () => {
  const day = 86_400_000;
  const now = Date.parse("2026-11-01T00:00:00Z");
  // An older capture of the same card, no longer current on either path.
  const older = await capture(901, "c1", now - 30 * day);
  await month(older, "c1", 11000, "2026-07", 10);
  await month(older, "c1", 12000, "2026-08", 9);
  // The current capture reports three statement months side by side.
  const current = await capture(902, "c1", now);
  const ids = [
    await month(current, "c1", 41000, "2026-08", 11),
    await month(current, "c1", 52000, "2026-09", 10),
    await month(current, "c1", 63000, "2026-10", 9),
  ];
  // A second card with a month the first card also reports: its own
  // statement, which is not a witness of the first card's month.
  const other = await capture(903, "c2", now);
  const otherIds = [await month(other, "c2", 70000, "2026-10", 9)];
  // A third card whose capture names one month at two positions and leaves
  // a third position without an absolute month.
  const third = await capture(905, "c3", now);
  const repeated = [
    await month(third, "c3", 80000, "2026-10", 9),
    await month(third, "c3", 81000, "2026-10", 10),
  ];
  const unplaced = await month(third, "c3", 82000, null, 11);
  // Another source in the same build keeps its own key and state.
  await seedArtifact(env, 904, "smbc-bank", "balance-normalized", "balances.json", {
    synthetic: true,
  });
  await env.DB.prepare(
    `INSERT INTO balance_observations
       (parse_run_id,source_account,metric,instrument,amount_minor,as_of,observed_at,raw_locator,extra_json)
     VALUES (?,'smbc:ordinary','account_balance','JPY',60000,'2026-10-31','2026-11-01T00:00:00Z','$','{}')`,
  )
    .bind(await parse(904, "smbc-direct-balance", "1"))
    .run();

  await organize();
  const result = await runBalanceProjection(on());
  expect(result).toMatchObject({ status: "complete" });

  for (const measureView of views) {
    const { requestTime, projected, legacy } = await bothPaths(measureView);
    const requestIds = requestTime.map((row) => row.id).sort((a, b) => a - b);
    // The v1 window served from the projection is the request-time list:
    // the same rows in the same order.
    expect(legacy.map((row) => row.observation_id)).toEqual(requestTime.map((row) => row.id));
    expect(projected.map((row) => row.observation_id).sort((a, b) => a - b)).toEqual(requestIds);
    if (measureView === "summaries")
      // Every month of the current captures, and none of the older one.
      expect(requestIds).toEqual(
        [...ids, ...otherIds, ...repeated, unplaced].sort((a, b) => a - b),
      );
    // Unfiltered, each card's group keeps its ranked latest (the lowest position).
    else expect(requestIds).toEqual([ids[2]!, otherIds[0]!, repeated[0]!].sort((a, b) => a - b));
  }

  const { projected } = await bothPaths("summaries");
  const c1 = projected.filter((row) => row.source_account === "myjcb:c1:root");
  expect(c1.map((row) => [row.as_of, row.quantity_coefficient])).toEqual([
    ["2026-10", "63000"],
    ["2026-09", "52000"],
    ["2026-08", "41000"],
  ]);
  // No month is a conflict because another month of its card exists, and
  // the second card's month is not a witness of the first card's. Each
  // organized connection root is an aggregate, which no disjointness policy
  // lists apart from another root of its source, so the one month both cards
  // report is a possible overlap; the other months are adopted.
  expect(c1.map((row) => row.state)).toEqual(["unresolved", "adopted", "adopted"]);
  expect(c1[0]!.reason_code).toBe("overlap_unknown");
  const c2 = projected.filter((row) => row.source_account === "myjcb:c2:root");
  expect(c2.map((row) => row.state)).toEqual(["unresolved"]);
  // Two items of one capture naming one month are two witnesses of that
  // month: both are kept, and their disagreement is a conflict. The item
  // with no absolute month contends with neither.
  const stateOf = (id: number) => projected.find((row) => row.observation_id === id)?.state;
  expect(repeated.map(stateOf)).toEqual(["conflict", "conflict"]);
  expect(stateOf(unplaced)).toBe("adopted");
  expect(new Set(projected.map((row) => row.metric_id))).toEqual(
    new Set(["card.statement-payment-amount"]),
  );

  const keys = await env.READ.prepare(
    `SELECT source_id, scope_key, state FROM current_balance_projection
     WHERE snapshot_id=?1 ORDER BY scope_key`,
  )
    .bind(result.snapshotId)
    .all<{ source_id: string; scope_key: string; state: string }>();
  // The month (and the observation) is part of each MyJCB key and of no
  // other source's key.
  expect(
    keys.results
      .filter((row) => row.source_id === "myjcb")
      .map((row) => row.scope_key.split("\u0001").slice(7).join(" "))
      .sort(),
  ).toEqual(
    [
      ["month:2026-08", `observation:${String(ids[0])}`],
      ["month:2026-09", `observation:${String(ids[1])}`],
      ["month:2026-10", `observation:${String(ids[2])}`],
      ["month:2026-10", `observation:${String(otherIds[0])}`],
      ["month:2026-10", `observation:${String(repeated[0])}`],
      ["month:2026-10", `observation:${String(repeated[1])}`],
      [`observation:${String(unplaced)}`],
    ]
      .map((parts) => parts.join(" "))
      .sort(),
  );
  expect(keys.results.filter((row) => row.source_id === "smbc-bank")).toEqual([
    {
      source_id: "smbc-bank",
      scope_key: [
        "bal",
        "smbc-bank",
        "balance-normalized",
        "smbc-direct-balance",
        "smbc:ordinary",
        "account_balance",
        "JPY",
      ].join("\u0001"),
      state: "adopted",
    },
  ]);
}, 60000);
