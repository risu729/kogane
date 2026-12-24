// The per-tick records of the lanes that otherwise leave only a log line
// (migration 0049, docs/processor.md §6). Before them, whether
// `purchase_recognition` had run at all could only be read from Workers Logs.
//
// Synthetic stage results only: every count below is invented, and the
// "provider text" in the failing stage is a made-up string that must never
// reach a row.
import { afterAll, beforeEach, expect } from "bun:test";
import type { Miniflare } from "miniflare";
import {
  LANE_TICK_RETENTION,
  recordLaneTick,
} from "../../../packages/storage-d1/src/core/lane-ticks.ts";
import { IdentityObservationBoundExceeded } from "../src/instrument-auto-adoption.ts";
import { LANE_TICK_COUNTS, laneTick, recordTick } from "../src/lane-ticks.ts";
import { runScheduled, type ScheduledStages } from "../src/worker.ts";
import { startPipeline } from "./harness.ts";
import { maskRandomTokens } from "../../../packages/application/test/random-tokens.ts";
import { settledTest } from "./support/settle.ts";

let mf: Miniflare;
let env: Env;
// Started while the module loads, never in a hook (test/support/settle.ts).
({ mf, env } = await startPipeline());
const test = settledTest();
afterAll(async () => {
  await mf?.dispose();
});
beforeEach(async () => {
  await env.DB.prepare("DELETE FROM processor_lane_ticks").run();
});

interface TickRow {
  id: number;
  lane: string;
  started_at_ms: number;
  finished_at_ms: number;
  outcome: string;
  error_code: string | null;
  counts_json: string;
}

async function ticks(): Promise<TickRow[]> {
  return (await env.DB.prepare("SELECT * FROM processor_lane_ticks ORDER BY id").all<TickRow>())
    .results;
}

const ALL_FLAGS = {
  RECONCILIATION_ENABLED: "true",
  PURCHASE_RECOGNITION_ENABLED: "true",
  REWARD_CLAIMS_ENABLED: "true",
  REWARD_READ_PROJECTION_ENABLED: "true",
  REPORTS_ENABLED: "true",
  OPS_DISPATCH_ENABLED: "true",
  MAINTENANCE_SURVEY_ENABLED: "true",
};
const withFlags = (flags: Record<string, string | undefined>) =>
  ({ ...env, ...flags }) as unknown as Env;

// What each stage returns, shaped like the real lane results.
const PURCHASES = {
  scanned: 7,
  recognized: 3,
  revised: 1,
  reanchored: 0,
  retired: 2,
  skipped: { payment_type_unsupported: 1, amount_not_exact: 2 },
  conflicts: 0,
  failed: 0,
  deferred: false,
  proposed: 4,
  merged: 1,
  groupsSkipped: 0,
};
const RESULTS = {
  parse: { lanes: { incremental: { parsed: 1 } } },
  collection: { enabled: true, status: "scanned", seen: 2 },
  identity: { processedRuns: 2, identifiedRuns: 1, identifiedObservations: 9 },
  instrumentAutoAdoption: {
    pairs: 2,
    evaluated: true,
    eligible: 2,
    adopted: 1,
    conflicts: 1,
    refused: 0,
  },
  accountConnectionReview: {
    evaluated: true,
    connections: 4,
    confirmed: 2,
    unresolved: 2,
    unrecognized: 0,
    written: 1,
    kept: 1,
    accepted: 1,
    withdrawn: 0,
    refused: 0,
  },
  balanceProjection: { enabled: true, status: "unchanged", snapshotId: "a".repeat(64) },
  reconcile: {
    slices: 2,
    scanned: 11,
    groups: 3,
    groupsSkipped: 0,
    groupsDeferred: 1,
    proposed: 2,
    known: 1,
    written: 1,
    failed: 0,
    autoAccepted: 0,
  },
  debitAccounts: { scanned: 3, read: 2, refused: 1, written: 3 },
  settlements: {
    scanned: 5,
    proposed: 1,
    written: 1,
    debitAccountEvidence: 1,
    unmatched: {
      statement_total_refund_or_zero: 4,
      statement_not_comparable: 1,
      no_debit_in_window: 2,
      no_equal_amount_debit: 0,
      not_a_code: 3,
    },
  },
  purchases: PURCHASES,
  rewards: {
    enabled: true,
    scanned: 4,
    promoted: 2,
    known: 1,
    skipped: 1,
    quantity_incomplete: 0,
    cursor: 812,
    release: "reward-promotion-v1",
  },
  rewardReadProjection: { enabled: true, status: "unchanged" },
  prices: {
    scanned: 8,
    promoted: 3,
    basis_unverified: 2,
    unsupported_currency: 1,
    tier_unmatched: 1,
    stage_unstated: 1,
    stage_pending: 1,
    written: 3,
  },
  reports: { generated: 0, reused: 1, reportId: "report-synthetic" },
  operations: {
    enabled: true,
    status: "dispatched",
    claimed: 1,
    dispatched: 1,
    retried: 0,
    failed: 0,
    awaiting: 0,
    started: 0,
    declined: 0,
    tracked: 0,
    published: 0,
    unpublished: 0,
    abandoned: 0,
  },
  decisions: {
    claimed: 2,
    processed: 2,
    failed: 0,
    waiting: 0,
    blocked: 0,
    published: 1,
    outcomes: { "blocked:synthetic_code": 0 },
  },
  maintenanceSurvey: {
    targets: 2,
    due: 2,
    extracted: 1,
    failed: 1,
    windows: 3,
    unchanged: 2,
    proposed: 0,
    reviewPending: 1,
    known: 0,
    failures: { timeout: 1, not_a_code: 4 },
  },
  auditOverflow: { counters: 2, written: 2 },
  settlementAuto: {
    assessed: 3,
    wouldAccept: 2,
    accepted: 1,
    withdrawn: 0,
    refused: 1,
    truncated: 0,
  },
  ownTransferAuto: {
    read: 6,
    pairs: 4,
    adopted: 2,
    refused: 1,
    skipped: { ownership_unresolved: 1 },
  },
} satisfies Record<keyof ScheduledStages, object>;

/** The settlement sweep's synthetic result as its tick keeps it: closed codes only. */
const SETTLEMENT_COUNTS = {
  ...RESULTS.settlements,
  unmatched: {
    statement_total_refund_or_zero: 4,
    statement_not_comparable: 1,
    no_debit_in_window: 2,
    no_equal_amount_debit: 0,
  },
};

/** Every stage wired, each resolving to its synthetic result and counting its calls. */
function stagesFor(
  overrides: Partial<ScheduledStages> = {},
  calls: Record<string, number> = {},
): ScheduledStages {
  const stages = Object.fromEntries(
    Object.entries(RESULTS).map(([name, result]) => [
      name,
      () => {
        calls[name] = (calls[name] ?? 0) + 1;
        return Promise.resolve(result);
      },
    ]),
  ) as unknown as ScheduledStages;
  return { ...stages, ...overrides };
}

const RECORDED = [
  "identity_sweep",
  "instrument_auto_adoption",
  "account_connection_review",
  "reconciliation_sweep",
  "card_debit_account_sweep",
  "card_settlement_sweep",
  "card_settlement_auto",
  "own_transfer_auto",
  "purchase_recognition",
  "reward_claims_sweep",
  "price_promotion",
  "maintenance_survey",
  "operation_dispatch",
  "decision_outbox",
  "audit_overflow",
];

test("the recorded lanes are exactly the ones whose own records do not say a tick ran", () => {
  expect(Object.keys(LANE_TICK_COUNTS)).toEqual(RECORDED);
  // A lane with its own bookkeeping is not recorded twice.
  for (const lane of [
    "observation_sweep",
    "collection_scan",
    "balance_projection",
    "reward_read_projection",
    "report_job",
  ])
    expect(laneTick(lane, 0, 0, { outcome: "skipped-by-flag" })).toBeNull();
  expect(laneTick("constructor", 0, 0, { outcome: "skipped-by-flag" })).toBeNull();
  // One day of the five-minute cron.
  expect(LANE_TICK_RETENTION).toBe(288);
});

test("a tick records one row per recorded lane with exactly the counts its log line carries", async () => {
  const lines: Record<string, unknown>[] = [];
  const before = Date.now();
  await runScheduled(withFlags(ALL_FLAGS), stagesFor(), (line) => lines.push(JSON.parse(line)));
  const after = Date.now();
  // The log is what it was: one line per lane, the settlement sweep now its own.
  expect(lines.map((line) => line.event)).toEqual([
    "observation_sweep",
    "collection_scan",
    "identity_sweep",
    "instrument_auto_adoption",
    "account_connection_review",
    "balance_projection",
    "reconciliation_sweep",
    "card_debit_account_sweep",
    "card_settlement_sweep",
    "card_settlement_auto",
    "own_transfer_auto",
    "purchase_recognition",
    "reward_claims_sweep",
    "reward_read_projection",
    "price_promotion",
    "report_job",
    "maintenance_survey",
    "operation_dispatch",
    "decision_outbox",
    "audit_overflow",
  ]);
  const rows = await ticks();
  expect(rows.map((row) => row.lane)).toEqual(RECORDED);
  for (const row of rows) {
    expect(row.outcome).toBe("ran");
    expect(row.error_code).toBeNull();
    expect(row.started_at_ms).toBeGreaterThanOrEqual(before);
    expect(row.finished_at_ms).toBeGreaterThanOrEqual(row.started_at_ms);
    expect(row.finished_at_ms).toBeLessThanOrEqual(after);
  }
  const counts = Object.fromEntries(rows.map((row) => [row.lane, JSON.parse(row.counts_json)]));
  // The operator's line, persisted field for field.
  const { event: _event, ...logged } = lines.find((line) => line.event === "purchase_recognition")!;
  expect(counts["purchase_recognition"]).toEqual(logged);
  expect(counts["purchase_recognition"]).toEqual(PURCHASES);
  expect(counts["reconciliation_sweep"]).toEqual(RESULTS.reconcile);
  // Only the closed unmatched codes of the settlement sweep are kept.
  expect(counts["card_settlement_sweep"]).toEqual(SETTLEMENT_COUNTS);
  expect(counts["card_settlement_auto"]).toEqual(RESULTS.settlementAuto);
  expect(counts["own_transfer_auto"]).toEqual(RESULTS.ownTransferAuto);
  expect(counts["card_debit_account_sweep"]).toEqual(RESULTS.debitAccounts);
  expect(counts["identity_sweep"]).toEqual(RESULTS.identity);
  expect(counts["instrument_auto_adoption"]).toEqual(RESULTS.instrumentAutoAdoption);
  expect(counts["account_connection_review"]).toEqual(RESULTS.accountConnectionReview);
  // Identifiers, cursors, release names and open-ended outcome keys stay in
  // the log line only.
  expect(counts["reward_claims_sweep"]).toEqual({
    scanned: 4,
    promoted: 2,
    known: 1,
    skipped: 1,
    quantity_incomplete: 0,
  });
  expect(counts["price_promotion"]).toEqual(RESULTS.prices);
  expect(counts["operation_dispatch"]).toEqual({
    claimed: 1,
    dispatched: 1,
    retried: 0,
    failed: 0,
    awaiting: 0,
    started: 0,
    declined: 0,
    tracked: 0,
    published: 0,
    unpublished: 0,
    abandoned: 0,
  });
  expect(counts["decision_outbox"]).toEqual({
    claimed: 2,
    processed: 2,
    failed: 0,
    waiting: 0,
    blocked: 0,
    published: 1,
  });
  expect(counts["audit_overflow"]).toEqual({ counters: 2, written: 2 });
  // Only the closed failure codes of the survey are kept (ADR 0050).
  expect(counts["maintenance_survey"]).toEqual({
    ...RESULTS.maintenanceSurvey,
    failures: { timeout: 1 },
  });
  const stored = rows.map((row) => row.counts_json).join("\n");
  for (const text of ["reward-promotion-v1", "812", "synthetic_code", "report-synthetic"])
    expect(stored).not.toContain(text);
}, 60000);

test("a failed lane records `failed` with its safe code, never the message, and stops nothing", async () => {
  const lines: Record<string, unknown>[] = [];
  await runScheduled(
    withFlags(ALL_FLAGS),
    stagesFor({
      purchases: () => Promise.reject(new TypeError("synthetic amount=98765 merchant=架空店舗")),
      settlements: () => Promise.reject("not an Error at all"),
    }),
    (line) => lines.push(JSON.parse(line)),
  );
  expect(lines).toContainEqual({ event: "purchase_recognition_failed", code: "TypeError" });
  expect(lines).toContainEqual({ event: "card_settlement_sweep_failed", code: "unknown" });
  const rows = await ticks();
  const byLane = Object.fromEntries(rows.map((row) => [row.lane, row]));
  expect(byLane["purchase_recognition"]).toMatchObject({
    outcome: "failed",
    error_code: "TypeError",
    counts_json: "{}",
  });
  expect(byLane["card_settlement_sweep"]).toMatchObject({
    outcome: "failed",
    error_code: "unknown",
    counts_json: "{}",
  });
  // The reconciliation sweep's counts survive its sibling's failure, and the
  // lanes after the failure still ran and recorded.
  expect(JSON.parse(byLane["reconciliation_sweep"]!.counts_json)).toEqual(RESULTS.reconcile);
  expect(byLane["reward_claims_sweep"]).toMatchObject({ outcome: "ran" });
  expect(byLane["decision_outbox"]).toMatchObject({ outcome: "ran" });
  // started_at_ms and finished_at_ms are the clock's milliseconds: masked, so
  // the amount's digits are found only where a row really carries them.
  expect(maskRandomTokens(JSON.stringify(rows))).not.toMatch(/98765|架空|merchant|not an Error/u);
  // A code that is not a code is reported as `unknown`, as the 0049 check demands.
  expect(laneTick("purchase_recognition", 1, 2, { outcome: "failed", code: "a message" })).toEqual({
    lane: "purchase_recognition",
    startedAtMs: 1,
    finishedAtMs: 2,
    outcome: "failed",
    errorCode: "unknown",
    counts: {},
  });
}, 60000);

// A class name is free text the throwing code chose; only built-in classes
// are named (docs/processor.md §6.1).
class Synthetic_private_account_label extends Error {}
const ImpostorRewardClaimWriteRefused = class RewardClaimWriteRefused extends Error {};
/** A value every inspection of which throws, `instanceof` included. */
function hostileProxy(): object {
  const refuse = () => {
    throw new Error("synthetic private trap");
  };
  return new Proxy({}, { get: refuse, getPrototypeOf: refuse, has: refuse, ownKeys: refuse });
}

test("a failed lane names only a built-in error class, never a custom class name", async () => {
  const lines: Record<string, unknown>[] = [];
  await runScheduled(
    withFlags(ALL_FLAGS),
    stagesFor({
      purchases: () => Promise.reject(new Synthetic_private_account_label("synthetic")),
      settlements: () => Promise.reject({ name: "Synthetic_private_name", message: "synthetic" }),
      rewards: () => Promise.reject(hostileProxy()),
      prices: () => Promise.reject(new RangeError("synthetic")),
      // A class that only shares a documented code's name is not that code.
      debitAccounts: () => Promise.reject(new ImpostorRewardClaimWriteRefused("synthetic")),
      instrumentAutoAdoption: () => Promise.reject(new IdentityObservationBoundExceeded()),
    }),
    (line) => lines.push(JSON.parse(line)),
  );
  expect(lines).toContainEqual({ event: "purchase_recognition_failed", code: "Error" });
  expect(lines).toContainEqual({ event: "card_debit_account_sweep_failed", code: "Error" });
  expect(lines).toContainEqual({
    event: "instrument_auto_adoption_failed",
    code: "IdentityObservationBoundExceeded",
  });
  expect(lines).toContainEqual({ event: "card_settlement_sweep_failed", code: "unknown" });
  expect(lines).toContainEqual({ event: "reward_claims_sweep_failed", code: "unknown" });
  expect(lines).toContainEqual({ event: "price_promotion_failed", code: "RangeError" });
  const byLane = Object.fromEntries((await ticks()).map((row) => [row.lane, row]));
  expect(byLane["purchase_recognition"]).toMatchObject({ outcome: "failed", error_code: "Error" });
  expect(byLane["card_settlement_sweep"]).toMatchObject({
    outcome: "failed",
    error_code: "unknown",
  });
  expect(byLane["reward_claims_sweep"]).toMatchObject({ outcome: "failed", error_code: "unknown" });
  expect(byLane["price_promotion"]).toMatchObject({ outcome: "failed", error_code: "RangeError" });
  expect(byLane["card_debit_account_sweep"]).toMatchObject({ error_code: "Error" });
  expect(byLane["instrument_auto_adoption"]).toMatchObject({
    error_code: "IdentityObservationBoundExceeded",
  });
  // The hostile value stopped no later lane.
  expect(byLane["decision_outbox"]).toMatchObject({ outcome: "ran" });
  expect(JSON.stringify(lines)).not.toMatch(/Synthetic_private|synthetic private/u);
}, 60000);

test("a lane whose flag is off records `skipped-by-flag`, is not run and still logs nothing", async () => {
  const lines: Record<string, unknown>[] = [];
  const calls: Record<string, number> = {};
  const off = Object.fromEntries(Object.keys(ALL_FLAGS).map((flag) => [flag, "0"]));
  await runScheduled(
    withFlags(off),
    stagesFor(
      {
        // Always wired: the stage runs and reports its own flag as off.
        operations: () =>
          Promise.resolve({
            enabled: false,
            status: "skipped",
            claimed: 0,
            dispatched: 0,
            retried: 0,
            failed: 0,
            awaiting: 0,
            started: 0,
            declined: 0,
            tracked: 0,
            published: 0,
            unpublished: 0,
            abandoned: 0,
          }),
      },
      calls,
    ),
    (line) => lines.push(JSON.parse(line)),
  );
  expect(lines.map((line) => line.event)).toEqual([
    "observation_sweep",
    "collection_scan",
    "identity_sweep",
    // No flag: the rule's gate decides whether anything is read.
    "instrument_auto_adoption",
    "account_connection_review",
    "balance_projection",
    // No flag: price promotion runs whatever the other flags say.
    "price_promotion",
    "operation_dispatch",
    "decision_outbox",
    "audit_overflow",
  ]);
  for (const stage of [
    "reconcile",
    "debitAccounts",
    "settlements",
    "settlementAuto",
    "purchases",
    "rewards",
    "maintenanceSurvey",
  ])
    expect(calls[stage]).toBeUndefined();
  const rows = await ticks();
  expect(rows.map((row) => [row.lane, row.outcome])).toEqual([
    ["identity_sweep", "ran"],
    ["instrument_auto_adoption", "ran"],
    ["account_connection_review", "ran"],
    ["reconciliation_sweep", "skipped-by-flag"],
    ["card_debit_account_sweep", "skipped-by-flag"],
    ["card_settlement_sweep", "skipped-by-flag"],
    ["card_settlement_auto", "skipped-by-flag"],
    ["own_transfer_auto", "skipped-by-flag"],
    ["purchase_recognition", "skipped-by-flag"],
    ["reward_claims_sweep", "skipped-by-flag"],
    ["price_promotion", "ran"],
    ["maintenance_survey", "skipped-by-flag"],
    ["operation_dispatch", "skipped-by-flag"],
    ["decision_outbox", "ran"],
    ["audit_overflow", "ran"],
  ]);
  for (const row of rows.filter((row) => row.outcome === "skipped-by-flag")) {
    expect(row.counts_json).toBe("{}");
    expect(row.error_code).toBeNull();
    expect(row.finished_at_ms).toBeGreaterThanOrEqual(row.started_at_ms);
  }
}, 60000);

test("a lane that is not wired records nothing", async () => {
  await runScheduled(
    withFlags(ALL_FLAGS),
    {
      parse: () => Promise.resolve({}),
      identity: () => Promise.resolve(RESULTS.identity),
      balanceProjection: () => Promise.resolve({}),
    },
    () => {},
  );
  expect((await ticks()).map((row) => row.lane)).toEqual(["identity_sweep"]);
}, 60000);

test("retention prunes each lane beyond its bound in the same write, never another lane", async () => {
  const tick = (lane: string, at: number) =>
    laneTick(lane, at, at + 5, { outcome: "ran", result: RESULTS.settlements })!;
  for (let at = 1; at <= 5; at++)
    await recordLaneTick(env.DB, tick("card_settlement_sweep", at), 3);
  for (let at = 1; at <= 2; at++) await recordLaneTick(env.DB, tick("reconciliation_sweep", at), 3);
  const rows = await ticks();
  expect(
    rows.filter((row) => row.lane === "card_settlement_sweep").map((row) => row.started_at_ms),
  ).toEqual([3, 4, 5]);
  expect(
    rows.filter((row) => row.lane === "reconciliation_sweep").map((row) => row.started_at_ms),
  ).toEqual([1, 2]);
  // Ids only grow, so "newest" is never ambiguous after a prune.
  const ids = rows.map((row) => row.id);
  expect([...ids].sort((a, b) => a - b)).toEqual(ids);
  // The scheduled path uses the default bound.
  await env.DB.prepare("DELETE FROM processor_lane_ticks").run();
  for (let at = 1; at <= LANE_TICK_RETENTION + 2; at++)
    await recordLaneTick(env.DB, tick("purchase_recognition", at));
  const kept = (await ticks()).map((row) => row.started_at_ms);
  expect(kept).toHaveLength(LANE_TICK_RETENTION);
  expect(kept[0]).toBe(3);
  expect(kept.at(-1)).toBe(LANE_TICK_RETENTION + 2);
}, 120000);

test("a tick that cannot be recorded is logged as a code and stops no lane", async () => {
  const lines: Record<string, unknown>[] = [];
  const failing = {
    ...withFlags(ALL_FLAGS),
    DB: {
      prepare: (sql: string) => env.DB.prepare(sql),
      batch: () => Promise.reject(new RangeError("synthetic D1 outage")),
    },
  } as unknown as Env;
  await runScheduled(failing, stagesFor(), (line) => lines.push(JSON.parse(line)));
  expect(lines.filter((line) => line.event === "lane_tick_record_failed")).toEqual(
    RECORDED.map((lane) => ({ event: "lane_tick_record_failed", lane, code: "RangeError" })),
  );
  expect(lines.at(-2)).toMatchObject({ event: "audit_overflow" });
  expect(await ticks()).toEqual([]);
}, 60000);

test("a tick record failure names only a built-in error class", async () => {
  for (const [thrown, code] of [
    [new Synthetic_private_account_label("synthetic"), "Error"],
    ["synthetic private text", "unknown"],
    [hostileProxy(), "unknown"],
  ] as const) {
    const lines: Record<string, unknown>[] = [];
    await recordTick(
      {
        prepare: (sql: string) => env.DB.prepare(sql),
        batch: () => Promise.reject(thrown),
      } as unknown as D1Database,
      "purchase_recognition",
      1,
      { outcome: "ran", result: PURCHASES },
      (line) => lines.push(JSON.parse(line)),
    );
    expect(lines).toEqual([
      { event: "lane_tick_record_failed", lane: "purchase_recognition", code },
    ]);
  }
  expect(await ticks()).toEqual([]);
}, 60000);

test("/status reports the latest tick of every recorded lane", async () => {
  await runScheduled(withFlags(ALL_FLAGS), stagesFor(), () => {});
  await runScheduled(
    withFlags(ALL_FLAGS),
    stagesFor({ purchases: () => Promise.reject(new Error("synthetic")) }),
    () => {},
  );
  const status = (await (await mf.dispatchFetch("https://pipeline.internal/status")).json()) as {
    laneTicks: Record<string, unknown>[];
  };
  expect(status.laneTicks.map((tick) => tick["lane"])).toEqual([...RECORDED].sort());
  const purchase = status.laneTicks.find((tick) => tick["lane"] === "purchase_recognition")!;
  expect(purchase).toMatchObject({ outcome: "failed", errorCode: "Error", counts: {} });
  expect(Object.keys(purchase).sort()).toEqual([
    "ageMs",
    "counts",
    "durationMs",
    "errorCode",
    "lane",
    "outcome",
    "startedAt",
  ]);
  const settlement = status.laneTicks.find((tick) => tick["lane"] === "card_settlement_sweep")!;
  expect(settlement).toMatchObject({
    outcome: "ran",
    errorCode: null,
    counts: SETTLEMENT_COUNTS,
  });
}, 60000);
