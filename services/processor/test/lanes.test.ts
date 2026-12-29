import { afterAll, expect } from "bun:test";
import { readFileSync } from "node:fs";
import type { Miniflare } from "miniflare";
import { runScheduled, sweep } from "../src/worker.ts";
import { runBalanceProjection } from "../src/balance-projection-job.ts";
import { dispatchDecisionOutbox } from "../src/decision-outbox.ts";
import { identitySweep } from "../src/identity-store.ts";
import { resolveIdentity } from "../../../packages/identity/src/index.ts";
import { layerBMigrations, publishParse, seedArtifact, startPipeline } from "./harness.ts";
import { settledTest } from "./support/settle.ts";

let mf: Miniflare;
let env: Env;
// Started while the module loads, never in a hook (test/support/settle.ts).
({ mf, env } = await startPipeline());
const test = settledTest();
afterAll(async () => {
  await mf?.dispose();
});

const balance = { amount: 1, currency: "JPY", observedAt: "2026-09-07T00:00:00.000Z" };
const transactions = {
  range: { start: "2026-09-01", end: "2026-09-07" },
  transactions: [],
  depositsTotal: 0,
  withdrawalsTotal: 0,
};
async function post(path: string, body?: unknown) {
  const response = await mf.dispatchFetch(`https://pipeline.internal${path}`, {
    method: "POST",
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, json: (await response.json()) as Record<string, unknown> };
}
async function count(sql: string, ...bind: unknown[]): Promise<number> {
  return (await env.DB.prepare(sql)
    .bind(...bind)
    .first<number>("n"))!;
}
const setCursor = (cursor: number) =>
  env.DB.prepare("UPDATE observation_scan_state SET cursor=? WHERE id=1").bind(cursor).run();
const job = (id: number) =>
  env.DB.prepare(
    "SELECT lane,status,replay_plan_id FROM observation_parse_jobs WHERE fetch_artifact_id=?",
  )
    .bind(id)
    .first<{ lane: string; status: string; replay_plan_id: number | null }>();

test("harness applies every Layer B migration in order through 0196", () => {
  const names = layerBMigrations();
  expect(names[0]).toBe("0017_observation_pipeline.sql");
  expect(names.at(-1)).toBe("0196_mufg_card_unconfirmed_usage.sql");
  expect(names).toEqual([
    "0017_observation_pipeline.sql",
    "0018_identity.sql",
    "0019_identity_seal_provenance.sql",
    "0020_vpass_identity_binding.sql",
    "0021_vpass_binding_lookup_plan.sql",
    "0022_identity_current_run_plan.sql",
    "0023_account_connections.sql",
    "0024_observation_decimals.sql",
    "0025_parse_coverage.sql",
    "0026_publication_gate.sql",
    "0027_metadata_projections.sql",
    "0028_parse_releases.sql",
    "0029_decision_log.sql",
    "0030_balance_read_model.sql",
    "0031_operations.sql",
    "0032_economic_events.sql",
    "0033_reward_buckets.sql",
    "0034_reports.sql",
    "0035_observation_job_lanes.sql",
    "0036_publication_event_guard.sql",
    "0037_unit_scope_eligibility.sql",
    "0038_source_revision.sql",
    "0039_collection_runs.sql",
    "0040_operations_api.sql",
    "0041_reward_revision_triggers.sql",
    "0042_retire_legacy_projections.sql",
    "0044_card_statement_settlements.sql",
    "0045_expand_card_settlement_commands.sql",
    "0046_st_george_balance_snapshot.sql",
    "0047_card_purchase_recognition.sql",
    "0048_reconciliation_scan_cursor.sql",
    "0049_processor_lane_ticks.sql",
    "0050_statement_fact_indexes.sql",
    "0051_card_purchase_review_commands.sql",
    "0052_sbi_shinsei_bank_debits.sql",
    "0053_price_promotion.sql",
    "0055_vpass_collector_card_binding.sql",
    "0056_sbi_shinsei_exchange_rate_policy_version.sql",
    "0057_vpass_card_token_v2.sql",
    "0058_identity_crosswalk.sql",
    "0059_sbi_shinsei_exchange_rate_policy_version_1_0_2.sql",
    "0060_card_debit_account_statements.sql",
    "0061_scheduled_payment_observations.sql",
    "0062_identity_value_rewrite_staging.sql",
    "0063_identity_value_rewrite_apply.sql",
    "0064_purchase_retirement_and_reconciliation_cost.sql",
    "0065_alarm_schedules.sql",
    "0066_prestia_bank_snapshot_schedule.sql",
    "0068_ops_collector_dispatches.sql",
    "0069_maintenance_survey.sql",
    "0070_economic_commit_guard.sql",
    "0071_economic_event_command_kinds.sql",
    "0072_own_transfer_proposals.sql",
    "0075_audit_records.sql",
    "0077_reward_bucket_claims_v2.sql",
    "0078_maintenance_change_provenance.sql",
    "0079_instrument_temporal_journal.sql",
    "0080_jpoint_program.sql",
    "0082_collection_lease_heartbeat.sql",
    "0083_parse_runs_pending_index.sql",
    "0084_csv_reader_release_snapshot_policies.sql",
    "0085_schedule_dispatch_marker.sql",
    "0086_collection_provider_failure_code.sql",
    "0088_sbi_shinsei_monthly_report_units.sql",
    "0089_sony_realised_gains_snapshot.sql",
    "0090_myjcb_debit_unit_eligibility.sql",
    "0091_moneyforward_detail_balance_snapshots.sql",
    "0092_vpass_credit_snapshots.sql",
    "0093_sbi_income_complete_containers.sql",
    "0094_myjcb_jpoint_history.sql",
    "0095_sbi_vc_classic_unit_eligibility.sql",
    "0096_smbc_foreign_ordinary_unit_eligibility.sql",
    "0097_sbi_vc_document_unit_eligibility.sql",
    "0098_sbi_shinsei_savings_activity.sql",
    "0099_sbi_document_unit_eligibility.sql",
    "0100_sbi_supplemental_unit_eligibility.sql",
    "0101_myjcb_document_unit_eligibility.sql",
    "0102_vpass_authori_transition_policy.sql",
    "0103_sbi_income_policy_version_0_1_3.sql",
    "0104_vpass_credit_card_name_policy.sql",
    "0105_observation_no_replace.sql",
    "0106_no_replace_rowid.sql",
    "0107_scheduled_read_guards.sql",
    "0108_snapshot_selection_memo.sql",
    "0109_processor_sweep_passes.sql",
    "0110_processor_sweep_passes_one_page.sql",
    "0111_moneyforward_detail_balances_policy_1_0_2.sql",
    "0112_smbc_foreign_ordinary_account_context.sql",
    "0113_aggregator_link_status_observations.sql",
    "0114_account_connection_reviews_v2.sql",
    "0117_account_mapping_roles.sql",
    "0118_identity_unit_scope_eligibility.sql",
    "0119_identity_instrument_uses_identifier.sql",
    "0120_account_connection_foreign_evidence.sql",
    "0121_prestia_bank_activity.sql",
    "0122_card_settlement_recapture_currency.sql",
    "0123_card_settlement_duplicate_candidates.sql",
    "0124_card_purchase_pending_link.sql",
    "0125_card_bank_debit_producer_blind.sql",
    "0126_card_debit_account_settings.sql",
    "0127_provider_logins.sql",
    "0128_transaction_provider_row_index.sql",
    "0129_card_settlement_auto_cursor.sql",
    "0130_balance_statement_period_index.sql",
    "0131_moneyforward_detail_balances_policy_1_0_3.sql",
    "0132_balance_coverage_scopes.sql",
    "0133_epos_snapshot_policies.sql",
    "0134_epos_schedule.sql",
    "0135_recruit_point_balances.sql",
    "0145_reward_claim_slots.sql",
    "0146_d_point_observations.sql",
    "0147_sealed_instrument_uses.sql",
    "0148_sealed_instrument_uses_backfill_1.sql",
    "0149_sealed_instrument_uses_backfill_2.sql",
    "0150_sealed_instrument_uses_backfill_3.sql",
    "0151_sealed_instrument_uses_backfill_4.sql",
    "0152_yodobashi_balance.sql",
    "0153_wester_points_balance.sql",
    "0154_ponta_balance.sql",
    "0155_moppy_balance.sql",
    "0156_mufg_card_observations.sql",
    "0157_mercari_sales_history.sql",
    "0158_merpay_points_balance.sql",
    "0159_jmb_mileage_balance.sql",
    "0160_vpass_statement_slots.sql",
    "0161_balance_history_slots.sql",
    "0163_smart_ex_points.sql",
    "0164_usage_check_state.sql",
    "0165_myjcb_history_and_document_policies.sql",
    "0166_prestia_bank_statement.sql",
    "0167_sbi_income_policy_version_0_1_4.sql",
    "0168_own_transfer_auto.sql",
    "0169_wester_points_schedule.sql",
    "0170_recruit_schedules.sql",
    "0171_own_transfer_holder.sql",
    "0172_yodobashi_schedule.sql",
    "0173_jmb_mileage_detail.sql",
    "0174_smart_ex_schedule.sql",
    "0175_smart_ex_usage.sql",
    "0176_point_exchange_offers.sql",
    "0177_mufg_card_policy_1_0_1.sql",
    "0178_mufg_card_schedule.sql",
    "0179_jmb_miles_activity.sql",
    "0180_trade_event_kind.sql",
    "0181_myjcb_jpoint_history_policy_1_0_3.sql",
    "0182_card_use_notice_observations.sql",
    "0183_st_george_balances_policy_1_1_0.sql",
    "0184_sumishin_sbi_bank.sql",
    "0185_securities_trades.sql",
    "0186_sumishin_sbi_bank_schedule.sql",
    "0187_unpin_snapshot_policies.sql",
    "0188_publish_candidate_parses.sql",
    "0189_maintenance_references.sql",
    "0190_vpass_benefit_progress.sql",
    "0191_drop_release_candidates.sql",
    "0192_drop_maintenance_survey.sql",
    "0193_wester_points_history.sql",
    "0194_collector_browser_cookies.sql",
    "0195_mufg_card_schedules.sql",
    "0196_mufg_card_unconfirmed_usage.sql",
  ]);
  expect([...names].sort()).toEqual(names);
});

test("a newly sealed run gets its job on the next sweep without waiting for a cursor cycle", async () => {
  await seedArtifact(
    env,
    300,
    "smbc-bank",
    "balance-normalized",
    "balance.normalized.json",
    balance,
  );
  // The seal trigger enqueued the notification atomically with the seal.
  expect(
    await env.DB.prepare(
      "SELECT fetch_run_id,kind,processed_at_ms FROM observation_work_items WHERE fetch_run_id=300",
    ).first<{ fetch_run_id: number; kind: string; processed_at_ms: number | null }>(),
  ).toEqual({ fetch_run_id: 300, kind: "sealed_run", processed_at_ms: null });
  // Park the cyclic cursor past the artifact so only the work item can find it.
  await setCursor(300);
  const result = await sweep(env);
  expect(result.lanes.incremental).toMatchObject({ created: 1, parsed: 1, workItems: 1 });
  expect(result.lanes.repair).toMatchObject({ created: 0, parsed: 0 });
  expect(await job(300)).toEqual({ lane: "incremental", status: "done", replay_plan_id: null });
  expect(
    await env.DB.prepare(
      "SELECT outcome,jobs_created FROM observation_work_items WHERE fetch_run_id=300",
    ).first<{ outcome: string; jobs_created: number }>(),
  ).toEqual({ outcome: "jobs_created", jobs_created: 1 });
  expect(
    await count("SELECT count(*) AS n FROM parse_runs WHERE fetch_artifact_id=300 AND status='ok'"),
  ).toBe(1);
  // A lane-scoped sweep never touches the repair cursor.
  await seedArtifact(
    env,
    301,
    "smbc-bank",
    "balance-normalized",
    "balance.normalized.json",
    balance,
  );
  await setCursor(301);
  const incremental = await sweep(env, { lane: "incremental" });
  expect(incremental.lanes.incremental?.parsed).toBe(1);
  expect(incremental.lanes.repair).toBeUndefined();
  expect(
    await env.DB.prepare("SELECT cursor FROM observation_scan_state WHERE id=1").first<number>(
      "cursor",
    ),
  ).toBe(301);
  const status = (await (await mf.dispatchFetch("https://pipeline.internal/status")).json()) as {
    lanes: Record<string, { done: number; oldestPendingAgeMs: number | null }>;
    workItems: { unprocessed: number };
    freshness: { latestSealedAtMs: number; latestParsedAt: string };
    laneState: { lane: string; last_executed: number }[];
  };
  expect(status.lanes.incremental?.done).toBe(2);
  expect(status.workItems.unprocessed).toBe(0);
  expect(status.freshness.latestSealedAtMs).toBeGreaterThan(0);
  expect(status.freshness.latestParsedAt).toMatch(/^\d{4}-/);
  expect(status.laneState.find((s) => s.lane === "incremental")?.last_executed).toBe(1);
}, 30000);

test("a replay of 200 artifacts does not block incremental jobs in the same sweep", async () => {
  for (let id = 1000; id < 1200; id++)
    await seedArtifact(
      env,
      id,
      "smbc-bank",
      "balance-normalized",
      "balance.normalized.json",
      balance,
    );
  // Runs sealed before the outbox existed have no notification.
  await env.DB.prepare(
    "DELETE FROM observation_work_items WHERE fetch_run_id BETWEEN 1000 AND 1199",
  ).run();
  const planned = await post("/replay/plan", {
    source: "smbc-bank",
    dataset: "balance-normalized",
    parser: "smbc-direct-balance",
    version: "1.1.1",
    artifactIdFrom: 999,
    reason: "synthetic backlog",
  });
  expect(planned.status).toBe(200);
  const plan = planned.json.plan as { id: number; status: string; estimated_artifacts: number };
  expect(plan).toMatchObject({ status: "planned", estimated_artifacts: 200 });
  expect(
    await count("SELECT count(*) AS n FROM observation_parse_jobs WHERE replay_plan_id=?", plan.id),
  ).toBe(0);
  const started = await post("/replay/start", { planId: plan.id });
  expect(started.status).toBe(200);
  expect(started.json.jobs).toEqual({ pending: 200, running: 0, done: 0, failed: 0 });
  await seedArtifact(
    env,
    1300,
    "smbc-bank",
    "balance-normalized",
    "balance.normalized.json",
    balance,
  );
  await setCursor(1300);
  const result = await sweep(env);
  expect(result.lanes.incremental).toMatchObject({ parsed: 1, error: 0 });
  expect(result.lanes.replay).toMatchObject({ parsed: 8, error: 0 });
  expect(await job(1300)).toEqual({ lane: "incremental", status: "done", replay_plan_id: null });
  expect(
    await count(
      "SELECT count(*) AS n FROM observation_parse_jobs WHERE lane='replay' AND status='pending' AND replay_plan_id=?",
      plan.id,
    ),
  ).toBe(192);
  // Leave the backlog paused: later lanes must not be fed by this plan.
  expect((await post("/replay/pause", { planId: plan.id })).json.plan).toMatchObject({
    status: "paused",
  });
  expect((await sweep(env, { lane: "replay" })).lanes.replay).toMatchObject({ parsed: 0 });
}, 120000);

test("a dropped notification is recovered by the repair lane", async () => {
  await seedArtifact(
    env,
    400,
    "smbc-bank",
    "balance-normalized",
    "balance.normalized.json",
    balance,
  );
  await env.DB.prepare("DELETE FROM observation_work_items WHERE fetch_run_id=400").run();
  await setCursor(399);
  const result = await sweep(env, { lane: "repair" });
  expect(result.lanes.repair).toMatchObject({ created: 1, parsed: 1 });
  expect(await job(400)).toEqual({ lane: "repair", status: "done", replay_plan_id: null });
}, 30000);

test("a stored board a retired version rejected gets a 1.0.3 job from the repair lane, with no operator step", async () => {
  // The stored SBI Shinsei boards (ADR 0028, amended for 1.0.2) each hold a
  // failed 1.0.1 job. Jobs are keyed by (artifact, parser, version), so the
  // cyclic repair scan creates the deployed version's job by itself, and the
  // board's coverage-v1 row pins that version (0059).
  const board = new Uint8Array(
    readFileSync(
      new URL(
        "../../../tests/fixtures/observation-pipeline/sbi-shinsei-parser-boundaries/exchange-rate-observed-board.json",
        import.meta.url,
      ),
    ),
  );
  await seedArtifact(
    env,
    410,
    "sbi-shinsei-bank",
    "exchange-rate",
    "raw-exchange-rate.json",
    board,
  );
  await env.DB.prepare("DELETE FROM observation_work_items WHERE fetch_run_id=410").run();
  await env.DB.prepare(
    "INSERT INTO observation_parse_jobs(fetch_artifact_id,parser_name,parser_version,status,attempts,last_error_code) VALUES(410,'sbi-shinsei-exchange-rate','1.0.1','failed',1,'parser_rejected')",
  ).run();
  await setCursor(409);
  const result = await sweep(env, { lane: "repair" });
  // Scoped to this board: the page after the cursor may also hold artifacts
  // an earlier test left without a job, which this test does not own.
  expect(result.lanes.repair?.created).toBeGreaterThanOrEqual(1);
  expect(result.lanes.repair?.error).toBe(0);
  const jobs = (
    await env.DB.prepare(
      "SELECT parser_version,lane,status FROM observation_parse_jobs WHERE fetch_artifact_id=410 ORDER BY parser_version",
    ).all<{ parser_version: string; lane: string; status: string }>()
  ).results;
  expect(jobs).toEqual([
    { parser_version: "1.0.1", lane: "incremental", status: "failed" },
    { parser_version: "1.0.3", lane: "repair", status: "done" },
  ]);
  expect(
    await count(
      "SELECT count(*) AS n FROM parse_runs WHERE fetch_artifact_id=410 AND parser_name='sbi-shinsei-exchange-rate' AND parser_version='1.0.3' AND status='ok'",
    ),
  ).toBe(1);
  expect(
    await env.DB.prepare(
      "SELECT policy_id,required_parser_version FROM dataset_snapshot_policies WHERE parser_name='sbi-shinsei-exchange-rate' AND dataset='exchange-rate'",
    ).first<{ policy_id: string; required_parser_version: string | null }>(),
  ).toEqual({ policy_id: "coverage-v1", required_parser_version: null });
}, 30000);

test("pause/resume is idempotent, leases are fenced, and nothing publishes twice", async () => {
  for (const id of [500, 501, 502])
    await seedArtifact(
      env,
      id,
      "smbc-bank",
      "transactions-normalized",
      "transactions/20260901-20260907.normalized.json",
      transactions,
    );
  await env.DB.prepare(
    "DELETE FROM observation_work_items WHERE fetch_run_id BETWEEN 500 AND 502",
  ).run();
  const plan = (
    await post("/replay/plan", {
      source: "smbc-bank",
      dataset: "transactions-normalized",
      parser: "smbc-direct-transactions",
      version: "1.1.1",
      reason: "synthetic pause test",
    })
  ).json.plan as { id: number };
  expect((await post("/replay/start", { planId: plan.id })).json.jobs).toMatchObject({
    pending: 3,
  });
  // Another writer holds a live lease on artifact 500.
  await env.DB.prepare(
    "UPDATE observation_parse_jobs SET status='running',attempts=1,lease_token='stale-writer',lease_until_ms=? WHERE fetch_artifact_id=500",
  )
    .bind(Date.now() + 60_000)
    .run();
  expect((await sweep(env, { lane: "replay", maxJobs: 1 })).lanes.replay).toMatchObject({
    parsed: 1,
  });
  expect((await job(501))?.status).toBe("done");
  expect((await post("/replay/pause", { planId: plan.id })).json.plan).toMatchObject({
    status: "paused",
  });
  expect((await post("/replay/pause", { planId: plan.id })).status).toBe(200);
  expect((await sweep(env, { lane: "replay" })).lanes.replay).toMatchObject({
    parsed: 0,
    skipped: 0,
  });
  expect((await job(502))?.status).toBe("pending");
  expect((await post("/replay/resume", { planId: plan.id })).json.plan).toMatchObject({
    status: "running",
  });
  expect((await post("/replay/resume", { planId: plan.id })).status).toBe(200);
  expect((await post("/replay/start", { planId: plan.id })).status).toBe(200);
  // The stale writer's lease expires; the reclaim replaces its token so its
  // fenced publish can no longer match.
  await env.DB.prepare(
    "UPDATE observation_parse_jobs SET lease_until_ms=0 WHERE fetch_artifact_id=500 AND lease_token='stale-writer'",
  ).run();
  expect((await sweep(env, { lane: "replay" })).lanes.replay).toMatchObject({
    parsed: 2,
    error: 0,
  });
  expect(
    await count(
      "SELECT count(*) AS n FROM observation_parse_jobs WHERE lease_token='stale-writer'",
    ),
  ).toBe(0);
  for (const id of [500, 501, 502]) {
    expect(
      await count(
        "SELECT count(*) AS n FROM parse_runs WHERE fetch_artifact_id=? AND status='ok'",
        id,
      ),
    ).toBe(1);
    await expect(
      env.DB.prepare(
        "INSERT INTO parse_runs(fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json) VALUES(?,'smbc-direct-transactions','1.1.1','2026-09-08T00:00:00.000Z','ok','[]')",
      )
        .bind(id)
        .run(),
    ).rejects.toThrow(/UNIQUE/);
  }
  const inspected = await post("/replay/inspect", { planId: plan.id });
  expect(inspected.json.plan).toMatchObject({ status: "completed", jobs_created: 3 });
  expect(inspected.json.jobs).toEqual({ pending: 0, running: 0, done: 3, failed: 0 });
  expect((await post("/replay/start", { planId: plan.id })).status).toBe(409);
  expect((await post("/replay/cancel", { planId: plan.id })).status).toBe(409);
}, 60000);

test("the replay high-water is fixed at plan time and later evidence never grows the plan", async () => {
  const before = (
    await post("/replay/plan", {
      source: "smbc-bank",
      dataset: "balance-normalized",
      parser: "smbc-direct-balance",
      version: "1.1.1",
      artifactIdFrom: 999,
      reason: "synthetic high-water",
    })
  ).json.plan as {
    id: number;
    artifact_id_high_water: number;
    estimated_artifacts: number;
    already_parsed: number;
  };
  const highWater = (await env.DB.prepare("SELECT max(id) AS n FROM fetch_artifacts").first<number>(
    "n",
  ))!;
  expect(before.artifact_id_high_water).toBe(highWater);
  expect(before.estimated_artifacts).toBe(201);
  expect(before.already_parsed).toBe(9);
  await seedArtifact(
    env,
    1400,
    "smbc-bank",
    "balance-normalized",
    "balance.normalized.json",
    balance,
  );
  for (let step = 0; step < 3; step++)
    expect((await post("/replay/start", { planId: before.id })).status).toBe(200);
  const after = (await post("/replay/inspect", { planId: before.id })).json.plan as {
    artifact_id_high_water: number;
    estimated_artifacts: number;
    creation_complete: number;
  };
  expect(after).toMatchObject({
    artifact_id_high_water: highWater,
    estimated_artifacts: 201,
    creation_complete: 1,
  });
  expect(
    await count(
      "SELECT count(*) AS n FROM observation_parse_jobs WHERE fetch_artifact_id=1400 AND replay_plan_id IS NOT NULL",
    ),
  ).toBe(0);
  expect(
    await count(
      "SELECT count(*) AS n FROM observation_parse_jobs WHERE replay_plan_id=? AND fetch_artifact_id>?",
      before.id,
      highWater,
    ),
  ).toBe(0);
  // Cancel stops unclaimed work only and leaves every published result alone.
  const published = await count("SELECT count(*) AS n FROM parse_runs WHERE status='ok'");
  expect((await post("/replay/cancel", { planId: before.id })).json.plan).toMatchObject({
    status: "cancelled",
  });
  expect(await count("SELECT count(*) AS n FROM parse_runs WHERE status='ok'")).toBe(published);
  expect((await sweep(env, { lane: "replay" })).lanes.replay).toMatchObject({ parsed: 0 });
}, 60000);

test("identity sweep still runs and is logged separately when the parse sweep fails", async () => {
  const lines: Record<string, unknown>[] = [];
  const log = (line: string) => lines.push(JSON.parse(line));
  await runScheduled(
    env,
    {
      parse: () => Promise.reject(new Error("synthetic D1 outage: amount=999999")),
      identity: (env) => identitySweep(env.DB, resolveIdentity),
      balanceProjection: (env) => runBalanceProjection(env),
      decisions: (env) => dispatchDecisionOutbox(env.DB),
    },
    log,
  );
  expect(lines).toEqual([
    { event: "observation_sweep_failed", code: "Error" },
    expect.objectContaining({ event: "identity_sweep", processedRuns: expect.any(Number) }),
    // The projection stage is isolated like the others and is off by default.
    expect.objectContaining({ event: "balance_projection", enabled: false, status: "skipped" }),
    expect.objectContaining({ event: "decision_outbox", claimed: 0 }),
  ]);
  expect(JSON.stringify(lines)).not.toContain("999999");
  lines.length = 0;
  await runScheduled(env, undefined, log);
  expect(lines.map((line) => line.event)).toEqual([
    "observation_sweep",
    "collection_scan",
    "identity_sweep",
    // Unflagged (ADR 0055 amendment 2026-11-08): a gate ends the tick when
    // no pair of the rule's shape waits.
    "instrument_auto_adoption",
    // Unflagged (ADR 0133): a gate ends the tick until a MoneyForward run.
    "account_connection_review",
    "balance_projection",
    // Unflagged: it writes append-only prices only (ADR 0020).
    "price_promotion",
    "operation_dispatch",
    "decision_outbox",
    // Unflagged (ADR 0064): writes only once a capped day has ended.
    "audit_overflow",
  ]);
  expect(lines[3]).toEqual({
    event: "instrument_auto_adoption",
    pairs: 0,
    evaluated: false,
    eligible: 0,
    adopted: 0,
    conflicts: 0,
    refused: 0,
  });
  expect(lines[4]).toEqual({
    event: "account_connection_review",
    evaluated: false,
    connections: 0,
    confirmed: 0,
    unresolved: 0,
    unrecognized: 0,
    written: 0,
    kept: 0,
    accepted: 0,
    withdrawn: 0,
    refused: 0,
  });
  expect(lines[6]).toEqual({
    event: "price_promotion",
    scanned: expect.any(Number),
    promoted: expect.any(Number),
    basis_unverified: expect.any(Number),
    unsupported_currency: expect.any(Number),
    tier_unmatched: expect.any(Number),
    stage_unstated: expect.any(Number),
    stage_pending: expect.any(Number),
    written: expect.any(Number),
  });
  expect(lines[0]).toHaveProperty("lanes");
  // The two U08 lanes are wired by default and, with their flags off, say so
  // and do nothing: no R2 list, no CORE write, no cursor movement
  // (docs/processor.md §6).
  expect(lines[1]).toMatchObject({ event: "collection_scan", enabled: false, status: "skipped" });
  expect(lines[7]).toMatchObject({
    event: "operation_dispatch",
    enabled: false,
    status: "skipped",
    claimed: 0,
  });
}, 60000);

test("U08 lanes report skipped by default and sit in their stated order", async () => {
  const lines: Record<string, unknown>[] = [];
  const log = (line: string) => lines.push(JSON.parse(line));
  // The stage functions receive the environment the lane was run with, so
  // the test can see that the same lane is called whether the flag is on or
  // off: the flag decides what the stage does, not whether it is logged.
  const stages = {
    parse: () => Promise.resolve({ ok: true }),
    identity: () => Promise.resolve({ ok: true }),
    balanceProjection: () => Promise.resolve({ ok: true }),
    collection: (env: Env) => Promise.resolve({ flag: env.SHARED_R2_INGEST_ENABLED ?? null }),
    decisions: () => Promise.resolve({ ok: true }),
    operations: (env: Env) => Promise.resolve({ flag: env.OPS_DISPATCH_ENABLED ?? null }),
  };
  // The order is fixed and does not depend on the flags: the terminal scan
  // runs after the parse sweep and before identity, so a run found this tick
  // can reach identity on the same tick; the operations dispatch runs before
  // the decision outbox, which stays last (docs/processor.md,
  // docs/observation-lanes.md).
  const order = [
    "observation_sweep",
    "collection_scan",
    "identity_sweep",
    "balance_projection",
    "operation_dispatch",
    "decision_outbox",
  ];
  await runScheduled(env, stages, log);
  expect(lines.map((line) => line.event)).toEqual(order);
  expect(lines[1]).toEqual({ event: "collection_scan", flag: null });
  expect(lines[4]).toEqual({ event: "operation_dispatch", flag: null });

  lines.length = 0;
  await runScheduled(
    { ...env, SHARED_R2_INGEST_ENABLED: "true", OPS_DISPATCH_ENABLED: "true" } as unknown as Env,
    stages,
    log,
  );
  expect(lines.map((line) => line.event)).toEqual(order);
  expect(lines[1]).toEqual({ event: "collection_scan", flag: "true" });
  expect(lines[4]).toEqual({ event: "operation_dispatch", flag: "true" });
}, 60000);

test("with its flag on, purchase_recognition sits right after the two reconciliation lanes", async () => {
  const lines: Record<string, unknown>[] = [];
  const log = (line: string) => lines.push(JSON.parse(line));
  const stages = {
    parse: () => Promise.resolve({ ok: true }),
    identity: () => Promise.resolve({ ok: true }),
    balanceProjection: () => Promise.resolve({ ok: true }),
    reconcile: () => Promise.resolve({ ok: true }),
    settlements: () => Promise.resolve({ ok: true }),
    purchases: () => Promise.resolve({ ok: true }),
    rewards: () => Promise.resolve({ ok: true }),
    decisions: () => Promise.resolve({ ok: true }),
  };
  const flags = { RECONCILIATION_ENABLED: "true", REWARD_CLAIMS_ENABLED: "true" };
  // Off (absent, as in a configuration that predates the flag, or "0" as shipped).
  for (const value of [undefined, "0"]) {
    lines.length = 0;
    await runScheduled(
      { ...env, ...flags, PURCHASE_RECOGNITION_ENABLED: value } as unknown as Env,
      stages,
      log,
    );
    expect(lines.map((line) => line.event)).not.toContain("purchase_recognition");
  }
  lines.length = 0;
  await runScheduled(
    { ...env, ...flags, PURCHASE_RECOGNITION_ENABLED: "1" } as unknown as Env,
    stages,
    log,
  );
  expect(lines.map((line) => line.event)).toEqual([
    "observation_sweep",
    "identity_sweep",
    "balance_projection",
    "reconciliation_sweep",
    // Split out of `reconcile` under the same flag, and still before the
    // purchase lane, as when it ran inside it (docs/processor.md §6).
    "card_settlement_sweep",
    "purchase_recognition",
    "reward_claims_sweep",
    "decision_outbox",
  ]);
}, 60000);

test("price_promotion runs after identity_sweep and right before report_job, whatever the flags", async () => {
  const lines: Record<string, unknown>[] = [];
  const log = (line: string) => lines.push(JSON.parse(line));
  const ok = () => Promise.resolve({ ok: true });
  const stages = {
    parse: ok,
    identity: ok,
    balanceProjection: ok,
    reconcile: ok,
    settlements: ok,
    purchases: ok,
    rewards: ok,
    rewardReadProjection: ok,
    prices: ok,
    reports: ok,
    decisions: ok,
  };
  const on = {
    RECONCILIATION_ENABLED: "true",
    PURCHASE_RECOGNITION_ENABLED: "true",
    REWARD_CLAIMS_ENABLED: "true",
    REWARD_READ_PROJECTION_ENABLED: "true",
    REPORTS_ENABLED: "true",
  };
  await runScheduled({ ...env, ...on } as unknown as Env, stages, log);
  const events = lines.map((line) => line.event);
  expect(events).toEqual([
    "observation_sweep",
    "identity_sweep",
    "balance_projection",
    "reconciliation_sweep",
    "card_settlement_sweep",
    "purchase_recognition",
    "reward_claims_sweep",
    "reward_read_projection",
    "price_promotion",
    "report_job",
    "decision_outbox",
  ]);
  lines.length = 0;
  const off = Object.fromEntries(Object.keys(on).map((flag) => [flag, "0"]));
  await runScheduled({ ...env, ...off } as unknown as Env, stages, log);
  expect(lines.map((line) => line.event)).toEqual([
    "observation_sweep",
    "identity_sweep",
    "balance_projection",
    "price_promotion",
    "decision_outbox",
  ]);
}, 60000);

test("replay and sweep commands validate their input and stay off unknown routes", async () => {
  expect(
    (
      await post("/replay/plan", {
        source: "smbc-bank",
        parser: "smbc-direct-balance",
        version: "9.9.9",
        reason: "x",
      })
    ).json,
  ).toEqual({ error: "parser_not_deployed" });
  expect(
    (
      await post("/replay/plan", {
        source: "SMBC",
        parser: "smbc-direct-balance",
        version: "1.1.1",
        reason: "x",
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await post("/replay/plan", {
        source: "smbc-bank",
        parser: "smbc-direct-balance",
        version: "1.1.1",
        reason: "x",
        fetchedFrom: "yesterday",
      })
    ).json,
  ).toEqual({ error: "window_invalid" });
  expect((await post("/replay/start", { planId: "1" })).status).toBe(400);
  expect((await post("/replay/inspect", { planId: 987654 })).status).toBe(404);
  expect((await post("/replay/resume", { planId: 987654 })).status).toBe(404);
  expect((await post("/sweep?lane=bogus")).status).toBe(400);
  expect((await mf.dispatchFetch("https://pipeline.internal/replay/plan")).status).toBe(404);
});

test("operator signals count published parses, not unadopted successes", async () => {
  await seedArtifact(
    env,
    1500,
    "smbc-bank",
    "balance-normalized",
    "balance.normalized.json",
    balance,
  );
  const freshness = async () =>
    (
      (await (await mf.dispatchFetch("https://pipeline.internal/status")).json()) as {
        freshness: { latestParsedAt: string };
      }
    ).freshness.latestParsedAt;
  const plan = async () =>
    (
      await post("/replay/plan", {
        source: "smbc-bank",
        dataset: "balance-normalized",
        parser: "smbc-direct-balance",
        version: "1.1.1",
        artifactIdFrom: 1499,
        reason: "synthetic publication signal",
      })
    ).json.plan as { estimated_artifacts: number; already_parsed: number };
  const beforeParsedAt = await freshness();
  expect(await plan()).toMatchObject({ estimated_artifacts: 1, already_parsed: 0 });
  // What a candidate looks like: a successful run the gate never adopted. It
  // is an execution attempt, not work an operator may consider done.
  const unadopted = await env.DB.prepare(
    "INSERT INTO parse_runs(fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json) VALUES(1500,'smbc-direct-balance','1.1.1','2099-01-01T00:00:00.000Z','ok','[]') RETURNING id",
  ).first<{ id: number }>();
  expect(await freshness()).toBe(beforeParsedAt);
  expect(await plan()).toMatchObject({ estimated_artifacts: 1, already_parsed: 0 });
  // Adopting it through the pointer flips both signals, and nothing else.
  await publishParse(env.DB, unadopted!.id, "2099-01-01T00:00:00.000Z");
  expect(await freshness()).toBe("2099-01-01T00:00:00.000Z");
  expect(await plan()).toMatchObject({ estimated_artifacts: 1, already_parsed: 1 });
}, 30000);
