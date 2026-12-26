// Reward bucket promotion (A11): migration 0033 plus the promotion job.
// Every value here is synthetic. The job promotes rows that are already
// published; no parser is invoked and no observation is rewritten.
import { afterAll, expect } from "bun:test";
import type { Miniflare } from "miniflare";
import { runScheduled, type ScheduledStages } from "../src/worker.ts";
import {
  observedExpiry,
  promoteRewardClaims,
  rewardCandidateQuery,
  rewardClaimsEnabled,
  rewardPromotionPending,
  REWARD_CLAIM_INSERT_SQL,
  REWARD_PROMOTION_RELEASE,
  RewardClaimWriteRefused,
} from "../src/reward-claims-job.ts";
import {
  applyMigration,
  layerBMigrations,
  publishParse,
  seedArtifact,
  startPipeline,
} from "./harness.ts";
import { settledTest } from "./support/settle.ts";

let mf: Miniflare;
let env: Env;
// Started while the module loads, never in a hook (test/support/settle.ts).
({ mf, env } = await startPipeline());
const test = settledTest();
afterAll(async () => {
  await mf?.dispose();
});

interface ClaimRow {
  bucket_ref: string;
  bucket_kind: string;
  program_id: string;
  holding_ref: string;
  unit_ref: string;
  quantity_coefficient: string | null;
  quantity_status: string;
  restriction_refs_json: string;
  observed_expiry_json: string | null;
}

async function seedParse(
  id: number,
  source: string,
  parser: string,
  dataset: string,
): Promise<number> {
  await seedArtifact(env, id, source, dataset, `${dataset}.json`, { synthetic: true });
  const run = await env.DB.prepare(
    `INSERT INTO parse_runs(fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json)
     VALUES(?,?,'1.0.0','2026-09-08T00:00:00.000Z','ok','[]') RETURNING id`,
  )
    .bind(id, parser)
    .first<{ id: number }>();
  return run!.id;
}

async function seedBalance(
  parseRunId: number,
  sourceAccount: string,
  metric: string,
  amount: number,
  instrument: string,
  extra: Record<string, unknown>,
): Promise<number> {
  const row = await env.DB.prepare(
    `INSERT INTO balance_observations
     (parse_run_id,source_account,metric,amount_minor,amount_text,amount_scale,instrument,as_of,observed_at,raw_locator,extra_json)
     VALUES(?,?,?,?,?,0,?,'2026-09-08','2026-09-08T00:00:00.000Z','$',?) RETURNING id`,
  )
    .bind(
      parseRunId,
      sourceAccount,
      metric,
      amount,
      String(amount),
      instrument,
      JSON.stringify(extra),
    )
    .first<{ id: number }>();
  return row!.id;
}

const claims = async (programId: string): Promise<ClaimRow[]> =>
  (
    await env.DB.prepare(
      `SELECT bucket_ref,bucket_kind,program_id,holding_ref,unit_ref,quantity_coefficient,
       quantity_status,restriction_refs_json,observed_expiry_json
       FROM reward_bucket_claims_v2 WHERE program_id=? ORDER BY id`,
    )
      .bind(programId)
      .all<ClaimRow>()
  ).results;

test("migrations seed only programmes with a documented unit and refuses an unverified computable rule", async () => {
  const programs = (
    await env.DB.prepare(
      "SELECT program_id,unit_ref,holding_kind FROM reward_programs ORDER BY program_id",
    ).all<{ program_id: string; unit_ref: string; holding_kind: string }>()
  ).results;
  expect(programs).toEqual([
    { program_id: "program:d-point", unit_ref: "points:d-point", holding_kind: "reward-points" },
    { program_id: "program:epos", unit_ref: "points:epos", holding_kind: "reward-points" },
    { program_id: "program:epos-prepaid", unit_ref: "JPY", holding_kind: "prepaid-balance" },
    { program_id: "program:ex-point", unit_ref: "points:ex-point", holding_kind: "reward-points" },
    { program_id: "program:j-point", unit_ref: "points:j-point", holding_kind: "reward-points" },
    {
      program_id: "program:jal-mileage-bank",
      unit_ref: "miles:jal-mileage-bank",
      holding_kind: "reward-points",
    },
    {
      program_id: "program:merpay-points",
      unit_ref: "points:merpay",
      holding_kind: "reward-points",
    },
    {
      program_id: "program:mobile-suica-sf",
      unit_ref: "JPY",
      holding_kind: "prepaid-balance",
    },
    { program_id: "program:moppy", unit_ref: "points:moppy", holding_kind: "reward-points" },
    {
      program_id: "program:mufg-card-exchangeable",
      unit_ref: "points:mdc-exchangeable",
      holding_kind: "reward-points",
    },
    { program_id: "program:ponta", unit_ref: "points:ponta", holding_kind: "reward-points" },
    {
      program_id: "program:recruit-point",
      unit_ref: "points:recruit-point",
      holding_kind: "reward-points",
    },
    { program_id: "program:v-point", unit_ref: "points:v-point", holding_kind: "reward-points" },
    {
      program_id: "program:v-point-pay",
      unit_ref: "JPY",
      holding_kind: "prepaid-balance",
    },
    { program_id: "program:wester", unit_ref: "points:wester", holding_kind: "reward-points" },
    {
      program_id: "program:yodobashi",
      unit_ref: "points:yodobashi",
      holding_kind: "reward-points",
    },
  ]);
  const rules = (
    await env.DB.prepare(
      "SELECT rule_id,family,verification,deadline_calendar_ref FROM expiry_rules ORDER BY rule_id",
    ).all<{
      rule_id: string;
      family: string;
      verification: string;
      deadline_calendar_ref: string;
    }>()
  ).results;
  expect(rules).toEqual([
    {
      rule_id: "rule:d-point:validity",
      family: "unsupported",
      verification: "needs-rule-verification",
      deadline_calendar_ref: "Asia/Tokyo:end-of-day:assumed",
    },
    {
      rule_id: "rule:epos-prepaid:validity",
      family: "unsupported",
      verification: "needs-rule-verification",
      deadline_calendar_ref: "Asia/Tokyo:end-of-day:assumed",
    },
    {
      rule_id: "rule:epos:validity",
      family: "unsupported",
      verification: "needs-rule-verification",
      deadline_calendar_ref: "Asia/Tokyo:end-of-day:assumed",
    },
    {
      rule_id: "rule:ex-point:validity",
      family: "unsupported",
      verification: "needs-rule-verification",
      deadline_calendar_ref: "Asia/Tokyo:end-of-day:assumed",
    },
    {
      rule_id: "rule:jal-mileage-bank:validity",
      family: "unsupported",
      verification: "needs-rule-verification",
      deadline_calendar_ref: "Asia/Tokyo:end-of-day:assumed",
    },
    {
      rule_id: "rule:merpay-points:validity",
      family: "unsupported",
      verification: "needs-rule-verification",
      deadline_calendar_ref: "Asia/Tokyo:end-of-day:assumed",
    },
    {
      rule_id: "rule:mobile-suica-sf:validity",
      family: "unsupported",
      verification: "needs-rule-verification",
      deadline_calendar_ref: "Asia/Tokyo:end-of-day:assumed",
    },
    {
      rule_id: "rule:moppy:validity",
      family: "unsupported",
      verification: "needs-rule-verification",
      deadline_calendar_ref: "Asia/Tokyo:end-of-day:assumed",
    },
    {
      rule_id: "rule:mufg-card-exchangeable:validity",
      family: "unsupported",
      verification: "needs-rule-verification",
      deadline_calendar_ref: "Asia/Tokyo:end-of-day:assumed",
    },
    {
      rule_id: "rule:ponta:validity",
      family: "unsupported",
      verification: "needs-rule-verification",
      deadline_calendar_ref: "Asia/Tokyo:end-of-day:assumed",
    },
    {
      rule_id: "rule:recruit-point:validity",
      family: "unsupported",
      verification: "needs-rule-verification",
      deadline_calendar_ref: "Asia/Tokyo:end-of-day:assumed",
    },
    {
      rule_id: "rule:v-point-pay:prepaid-validity",
      family: "unsupported",
      verification: "needs-rule-verification",
      deadline_calendar_ref: "Asia/Tokyo:end-of-day:assumed",
    },
    {
      rule_id: "rule:v-point:fixed-expiry-lot",
      family: "fixed-lot",
      verification: "verified",
      deadline_calendar_ref: "Asia/Tokyo:end-of-day:assumed",
    },
    {
      rule_id: "rule:v-point:regular-inactivity",
      family: "inactivity",
      verification: "verified",
      deadline_calendar_ref: "Asia/Tokyo:end-of-day:assumed",
    },
    {
      rule_id: "rule:wester:validity",
      family: "unsupported",
      verification: "needs-rule-verification",
      deadline_calendar_ref: "Asia/Tokyo:end-of-day:assumed",
    },
    {
      rule_id: "rule:yodobashi:validity",
      family: "unsupported",
      verification: "needs-rule-verification",
      deadline_calendar_ref: "Asia/Tokyo:end-of-day:assumed",
    },
  ]);
  // Only offers whose terms docs/sources quotes are seeded (CORE 0176).
  expect(
    await env.DB.prepare(
      `SELECT count(*) AS n,sum(verification='verified') AS verified FROM conversion_offers`,
    ).first(),
  ).toEqual({ n: 12, verified: 12 });
  // The CHECK forbids an unverified rule that would still compute a deadline.
  await expect(
    env.DB.prepare(
      `INSERT INTO expiry_rules(rule_id,version,family,program_id,applicability_json,
       qualifying_activity_policy_ref,deadline_calendar_ref,priority_policy_ref,evidence_refs_json,verification,recorded_at)
       VALUES('rule:bad','v1','inactivity','program:v-point','{}','policy:x','Asia/Tokyo:end-of-day:assumed',NULL,'[]','needs-rule-verification','2026-09-09')`,
    ).run(),
  ).rejects.toThrow();
  // An inactivity rule without a qualifying-activity policy is refused too.
  await expect(
    env.DB.prepare(
      `INSERT INTO expiry_rules(rule_id,version,family,program_id,applicability_json,
       qualifying_activity_policy_ref,deadline_calendar_ref,priority_policy_ref,evidence_refs_json,verification,recorded_at)
       VALUES('rule:bad2','v1','inactivity','program:v-point','{}',NULL,'Asia/Tokyo:end-of-day:assumed',NULL,'[]','verified','2026-09-09')`,
    ).run(),
  ).rejects.toThrow();
});

test("reference and claim tables are append-only; retired CORE projections are absent", async () => {
  for (const sql of [
    "UPDATE reward_programs SET unit_ref='x' WHERE program_id='program:v-point'",
    "DELETE FROM reward_programs WHERE program_id='program:v-point'",
    "UPDATE expiry_rules SET family='none' WHERE rule_id='rule:v-point:regular-inactivity'",
    "DELETE FROM expiry_rules WHERE rule_id='rule:v-point:regular-inactivity'",
  ])
    await expect(env.DB.prepare(sql).run()).rejects.toThrow();
  expect(
    await env.DB.prepare(
      "SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='expiry_estimates'",
    ).first<number>("n"),
  ).toBe(0);
});

test("a V Point common bucket is regular under point_type 0 and unclassified under any other number", async () => {
  const parse = await seedParse(900, "v-point", "v-point-balance-info", "balance-info");
  await seedBalance(parse, "v-point:common:bucket-0", "available_point_bucket", 300, "V_POINT", {
    _kogane: { asset: "v_point", expiration: "", pointType: 2 },
  });
  await seedBalance(parse, "v-point:common:bucket-1", "available_point_bucket", 500, "V_POINT", {
    _kogane: { asset: "v_point", expiration: "20261231", pointType: 0 },
  });
  await seedBalance(
    parse,
    "v-point:store-limited:group-0:item-0",
    "available_point_bucket",
    120,
    "V_POINT",
    { _kogane: { asset: "v_point", expiration: "2026/11/30" } },
  );
  // Not a holding: last month's earnings become a qualification bucket.
  const smfg = await seedParse(901, "v-point", "v-point-smfg-point", "smfg-point");
  await seedBalance(smfg, "v-point:smfg:smbc", "displayed_point_balance", 42, "V_POINT", {
    _kogane: { asset: "v_point", providerBreakdownMeaning: "not-inferred" },
  });
  await publishParse(env.DB, parse);
  await publishParse(env.DB, smfg);

  const result = await promoteRewardClaims(env.DB, { now: "2026-09-09T00:00:00.000Z" });
  expect(result.promoted).toBe(4);
  const rows = await claims("program:v-point");
  expect(
    rows.map((row) => [
      row.bucket_kind,
      row.quantity_coefficient,
      row.unit_ref,
      JSON.parse(row.restriction_refs_json),
      row.observed_expiry_json === null ? null : JSON.parse(row.observed_expiry_json),
    ]),
  ).toEqual([
    ["unclassified", "300", "points:v-point", [], null],
    [
      "regular",
      "500",
      "points:v-point",
      [],
      { kind: "local-date", value: "2026-12-31", zone: "Asia/Tokyo", basis: "provider" },
    ],
    [
      "restricted",
      "120",
      "points:v-point",
      ["restriction:v-point:store-limited"],
      { kind: "local-date", value: "2026-11-30", zone: "Asia/Tokyo", basis: "provider" },
    ],
    ["qualification", "42", "points:v-point", ["measure:v-point:previous-month-earned"], null],
  ]);
  expect(rows.every((row) => row.quantity_status === "exact")).toBe(true);
});

test("prepaid balances promote under their own programme and keep the JPY unit", async () => {
  const pay = await seedParse(902, "v-point-pay", "v-point-pay-notification-event", "notification");
  await seedBalance(pay, "v-point-pay:prepaid-yen", "prepaid_balance_after_event", 3000, "JPY", {
    _kogane: { balanceScope: "v-point-pay-prepaid-yen" },
  });
  const suica = await seedParse(903, "mobile-suica", "mobile-suica-sf-history", "sf-history");
  await seedBalance(suica, "mobile-suica:sf", "sf_balance_after_transaction", 1500, "JPY", {
    _kogane: { canonicalDataset: "sf-history" },
  });
  await publishParse(env.DB, pay);
  await publishParse(env.DB, suica);
  await promoteRewardClaims(env.DB, { now: "2026-09-09T00:00:00.000Z" });
  expect(
    (await claims("program:v-point-pay")).map((row) => [row.bucket_kind, row.quantity_coefficient]),
  ).toEqual([["regular", "3000"]]);
  expect(
    (await claims("program:mobile-suica-sf")).map((row) => [
      row.bucket_kind,
      row.quantity_coefficient,
      row.holding_ref,
      row.bucket_ref,
    ]),
  ).toEqual([
    ["regular", "1500", "program:mobile-suica-sf:sf", "program:mobile-suica-sf:mobile-suica:sf"],
  ]);
});

test("promotion is idempotent: re-running adds nothing and a release bump promotes afresh", async () => {
  const before =
    (await env.DB.prepare("SELECT count(*) AS n FROM reward_bucket_claims_v2").first<number>(
      "n",
    )) ?? 0;
  const again = await promoteRewardClaims(env.DB, { now: "2026-09-09T00:00:00.000Z" });
  expect(again.promoted).toBe(0);
  expect(
    await env.DB.prepare("SELECT count(*) AS n FROM reward_bucket_claims_v2").first<number>("n"),
  ).toBe(before);
  // Running the same batch twice concurrently must also be a no-op the second time.
  await Promise.all([
    promoteRewardClaims(env.DB, { now: "2026-09-09T00:00:00.000Z" }),
    promoteRewardClaims(env.DB, { now: "2026-09-09T00:00:00.000Z" }),
  ]);
  expect(
    await env.DB.prepare("SELECT count(*) AS n FROM reward_bucket_claims_v2").first<number>("n"),
  ).toBe(before);
  const bumped = await promoteRewardClaims(env.DB, {
    release: "reward-promotion-v2-test",
    now: "2026-09-09T00:00:00.000Z",
  });
  expect(bumped.promoted).toBe(before);
  expect(REWARD_PROMOTION_RELEASE).toBe("reward-promotion-v3");
});

test("an unpublished parse run is never promoted, at the job and at the trigger", async () => {
  const parse = await seedParse(904, "v-point", "v-point-balance-info", "balance-info");
  const observation = await seedBalance(
    parse,
    "v-point:common:bucket-0",
    "available_point_bucket",
    999,
    "V_POINT",
    { _kogane: { expiration: "" } },
  );
  const result = await promoteRewardClaims(env.DB, { now: "2026-09-09T00:00:00.000Z" });
  expect(result.promoted).toBe(0);
  await expect(
    env.DB.prepare(
      `INSERT INTO reward_bucket_claims_v2(claim_digest,parse_run_id,source_fact_kind,source_fact_id,
       program_id,holding_ref,bucket_ref,bucket_kind,restriction_refs_json,unit_ref,
       quantity_coefficient,quantity_scale,quantity_status,observed_expiry_json,observed_at,promotion_release,recorded_at)
       VALUES('digest-unpublished',?,'balance',?,'program:v-point','h','b','regular','[]','points:v-point','1',0,'exact',NULL,'2026-09-09','x','2026-09-09')`,
    )
      .bind(parse, observation)
      .run(),
  ).rejects.toThrow();
});

test("an unreadable provider expiry stays listed as unknown and is never invented", () => {
  expect(observedExpiry("20261231", "Asia/Tokyo")).toEqual({
    kind: "local-date",
    value: "2026-12-31",
    zone: "Asia/Tokyo",
    basis: "provider",
  });
  expect(observedExpiry("2026年3月1日", "Asia/Tokyo")).toEqual({
    kind: "local-date",
    value: "2026-03-01",
    zone: "Asia/Tokyo",
    basis: "provider",
  });
  expect(observedExpiry("当月末まで", "Asia/Tokyo")).toEqual({
    kind: "unknown",
    reasonCode: "provider_expiry_unparsed",
  });
  expect(observedExpiry("", "Asia/Tokyo")).toBeNull();
  expect(observedExpiry(undefined, "Asia/Tokyo")).toBeNull();
});

test("the scheduled lane never runs while the flag is off", async () => {
  // Anything but an explicit "1"/"true" is off, including an absent binding.
  expect(rewardClaimsEnabled(env.REWARD_CLAIMS_ENABLED)).toBe(false);
  expect(rewardClaimsEnabled(undefined)).toBe(false);
  expect(rewardClaimsEnabled("false")).toBe(false);
  expect(rewardClaimsEnabled("1")).toBe(true);
  const lines: Record<string, unknown>[] = [];
  await runScheduled(env, undefined, (line) => lines.push(JSON.parse(line)));
  // The lane set every other deployment already had: the reward lane is absent,
  // not present-and-empty. The balance projection, collection scan and
  // operation dispatch lanes always report themselves (each is `skipped`
  // while its own flag is off), so they are present here.
  expect(lines.map((line) => line.event)).toEqual([
    "observation_sweep",
    "collection_scan",
    "identity_sweep",
    "instrument_auto_adoption",
    "account_connection_review",
    "balance_projection",
    // Unflagged (ADR 0020).
    "price_promotion",
    "operation_dispatch",
    "decision_outbox",
    // Unflagged (ADR 0064): the audit log's daily overflow aggregate.
    "audit_overflow",
  ]);

  const enabled = { ...env, REWARD_CLAIMS_ENABLED: "true" } as unknown as Env;
  expect(rewardClaimsEnabled(enabled.REWARD_CLAIMS_ENABLED)).toBe(true);
  lines.length = 0;
  await runScheduled(enabled, undefined, (line) => lines.push(JSON.parse(line)));
  // The reward lane runs before the decision outbox, which only the audit
  // overflow aggregate follows.
  expect(lines.map((line) => line.event)).toEqual([
    "observation_sweep",
    "collection_scan",
    "identity_sweep",
    "instrument_auto_adoption",
    "account_connection_review",
    "balance_projection",
    "reward_claims_sweep",
    "price_promotion",
    "operation_dispatch",
    "decision_outbox",
    "audit_overflow",
  ]);
  // Counts and identifiers only: no amount, account label or provider text.
  expect(Object.keys(lines[6]!).sort()).toEqual([
    "cursor",
    "enabled",
    "event",
    "known",
    "promoted",
    "quantity_incomplete",
    "release",
    "scanned",
    "skipped",
  ]);
}, 60000);

test("migration 0033 applies on the earlier Layer B schema with rows already present", async () => {
  // 0041 adds the revision triggers of these very tables (U16), so it cannot
  // be applied before 0033 creates them; the upgrade applies the pair in
  // order below.
  const earlier = layerBMigrations().filter(
    (name) => name < "0042" && !name.startsWith("0033_") && !name.startsWith("0041_"),
  );
  const upgrade = await startPipeline(earlier);
  try {
    await seedArtifact(upgrade.env, 10, "v-point", "balance-info", "balance-info.json", {
      synthetic: true,
    });
    const parse = await upgrade.env.DB.prepare(
      `INSERT INTO parse_runs(fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json)
       VALUES(10,'v-point-balance-info','1.0.0','2026-09-08','ok','[]') RETURNING id`,
    ).first<{ id: number }>();
    await upgrade.env.DB.prepare(
      `INSERT INTO balance_observations
       (parse_run_id,source_account,metric,amount_minor,amount_text,amount_scale,instrument,as_of,observed_at,raw_locator,extra_json)
       VALUES(?,'v-point:common:bucket-0','available_point_bucket',700,'700',0,'V_POINT','2026-09-08','2026-09-08','$','{"_kogane":{"expiration":""}}')`,
    )
      .bind(parse!.id)
      .run();
    await publishParse(upgrade.env.DB, parse!.id);
    const observationsBefore = await upgrade.env.DB.prepare(
      "SELECT count(*) AS n FROM balance_observations",
    ).first<number>("n");

    await applyMigration(upgrade.env.DB, "0033_reward_buckets.sql");
    await applyMigration(upgrade.env.DB, "0041_reward_revision_triggers.sql");
    await applyMigration(upgrade.env.DB, "0077_reward_bucket_claims_v2.sql");

    // Existing evidence is untouched and the new tables start empty.
    expect(
      await upgrade.env.DB.prepare("SELECT count(*) AS n FROM balance_observations").first<number>(
        "n",
      ),
    ).toBe(observationsBefore);
    expect(
      await upgrade.env.DB.prepare(
        "SELECT count(*) AS n FROM reward_bucket_claims_v2",
      ).first<number>("n"),
    ).toBe(0);
    const promoted = await promoteRewardClaims(upgrade.env.DB, {
      now: "2026-09-09T00:00:00.000Z",
    });
    expect(promoted.promoted).toBe(1);
  } finally {
    await upgrade.mf.dispose();
  }
}, 60000);

test("migration 0077 preserves legacy claims and re-promotes their original evidence under the current release", async () => {
  // 0145 indexes the table 0077 creates, so it is applied after it below.
  const upgrade = await startPipeline(
    layerBMigrations().filter((name) => !name.startsWith("0077_") && !name.startsWith("0145_")),
  );
  try {
    await seedArtifact(upgrade.env, 11, "v-point", "balance-info", "balance-info.json", {
      synthetic: true,
    });
    const parse = await upgrade.env.DB.prepare(
      `INSERT INTO parse_runs(fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json)
       VALUES(11,'v-point-balance-info','1.0.0','2026-09-08','ok','[]') RETURNING id`,
    ).first<{ id: number }>();
    const originalExtra = JSON.stringify({
      _kogane: { expiration: "20261231", pointTypeMeaning: "unmapped-provider-enum" },
      point_type: "synthetic-unverified-code",
    });
    const observation = await upgrade.env.DB.prepare(
      `INSERT INTO balance_observations
       (parse_run_id,source_account,metric,amount_minor,amount_text,amount_scale,instrument,as_of,observed_at,raw_locator,extra_json)
       VALUES(?,'v-point:common:bucket-0','available_point_bucket',7,'7',0,'V_POINT','2026-09-08','2026-09-08','$.result.common[0]',?) RETURNING id`,
    )
      .bind(parse!.id, originalExtra)
      .first<{ id: number }>();
    await publishParse(upgrade.env.DB, parse!.id);
    const claimSql = (table: string, kind: string, digest: string) =>
      upgrade.env.DB.prepare(
        `INSERT INTO ${table}(claim_digest,parse_run_id,source_fact_kind,source_fact_id,
         program_id,holding_ref,bucket_ref,bucket_kind,restriction_refs_json,unit_ref,
         quantity_coefficient,quantity_scale,quantity_status,observed_expiry_json,observed_at,promotion_release,recorded_at)
         VALUES(?,?,'balance',?,'program:v-point','program:v-point:member','program:v-point:v-point:common:bucket-0',?,'[]','points:v-point','7',0,'exact',NULL,'2026-09-08','reward-promotion-v1','2026-09-09')`,
      ).bind(digest, parse!.id, observation!.id, kind);
    await claimSql("reward_bucket_claims", "time-limited", "legacy-claim").run();
    const legacyBefore = await upgrade.env.DB.prepare("SELECT * FROM reward_bucket_claims").all();
    const evidenceBefore = await upgrade.env.DB.prepare("SELECT * FROM balance_observations").all();
    const revisionBefore = await upgrade.env.DB.prepare(
      "SELECT source_revision FROM core_source_revision WHERE id=1",
    ).first<number>("source_revision");
    await applyMigration(upgrade.env.DB, "0077_reward_bucket_claims_v2.sql");
    await applyMigration(upgrade.env.DB, "0145_reward_claim_slots.sql");
    expect(
      (await upgrade.env.DB.prepare("SELECT * FROM reward_bucket_claims").all()).results,
    ).toEqual(legacyBefore.results);
    expect(
      (await upgrade.env.DB.prepare("SELECT * FROM balance_observations").all()).results,
    ).toEqual(evidenceBefore.results);
    expect(
      await upgrade.env.DB.prepare(
        "SELECT count(*) AS n FROM reward_bucket_claims_v2",
      ).first<number>("n"),
    ).toBe(0);
    expect(await promoteRewardClaims(upgrade.env.DB)).toMatchObject({
      promoted: 1,
      release: "reward-promotion-v3",
    });
    const promoted = await upgrade.env.DB.prepare(
      `SELECT c.source_fact_kind,c.source_fact_id,c.bucket_kind,c.quantity_coefficient,c.quantity_scale,
       c.observed_expiry_json,c.promotion_release,b.raw_locator,b.extra_json
       FROM reward_bucket_claims_v2 c JOIN balance_observations b ON b.id=c.source_fact_id`,
    ).first();
    expect(promoted).toEqual({
      source_fact_kind: "balance",
      source_fact_id: observation!.id,
      bucket_kind: "unclassified",
      quantity_coefficient: "7",
      quantity_scale: 0,
      observed_expiry_json: JSON.stringify({
        kind: "local-date",
        value: "2026-12-31",
        zone: "Asia/Tokyo",
        basis: "provider",
      }),
      promotion_release: "reward-promotion-v3",
      raw_locator: "$.result.common[0]",
      extra_json: originalExtra,
    });
    expect(
      await upgrade.env.DB.prepare(
        "SELECT source_revision FROM core_source_revision WHERE id=1",
      ).first<number>("source_revision"),
    ).toBe(revisionBefore! + 1);
    expect(await promoteRewardClaims(upgrade.env.DB)).toMatchObject({ promoted: 0 });
    expect(
      await promoteRewardClaims(upgrade.env.DB, { release: "reward-promotion-v2-test" }),
    ).toMatchObject({ promoted: 1 });
    expect(
      (await upgrade.env.DB.prepare("SELECT * FROM reward_bucket_claims").all()).results,
    ).toEqual(legacyBefore.results);
    for (const table of ["reward_bucket_claims", "reward_bucket_claims_v2"]) {
      await expect(
        upgrade.env.DB.prepare(`UPDATE ${table} SET bucket_kind='regular'`).run(),
      ).rejects.toThrow("append-only");
      await expect(upgrade.env.DB.prepare(`DELETE FROM ${table}`).run()).rejects.toThrow(
        "append-only",
      );
    }
    await expect(
      claimSql("reward_bucket_claims_v2", "invented-kind", "wrong-kind").run(),
    ).rejects.toThrow();
    await expect(
      claimSql("reward_bucket_claims", "unclassified", "legacy-unknown").run(),
    ).rejects.toThrow();
  } finally {
    await upgrade.mf.dispose();
  }
}, 60000);

test("an ineligible page cannot starve later reward claims and each batch stays bounded", async () => {
  const parse = await seedParse(950, "mobile-suica", "mobile-suica-sf-history", "sf-history");
  for (let index = 0; index < 3; index++) {
    await seedBalance(parse, "mobile-suica:other", "sf_balance_after_transaction", 1, "JPY", {});
    await seedBalance(parse, "mobile-suica:sf", "sf_balance_after_transaction", 1, "USD", {});
    await seedBalance(parse, "mobile-suica:sf", "unrelated_measure", 1, "JPY", {});
  }
  const first = await seedBalance(
    parse,
    "mobile-suica:sf",
    "sf_balance_after_transaction",
    2,
    "JPY",
    {},
  );
  const second = await seedBalance(
    parse,
    "mobile-suica:sf",
    "sf_balance_after_transaction",
    3,
    "JPY",
    {},
  );
  await publishParse(env.DB, parse);
  const one = await promoteRewardClaims(env.DB, { limit: 1 });
  expect(one).toMatchObject({ scanned: 1, promoted: 1, skipped: 0, cursor: first });
  const two = await promoteRewardClaims(env.DB, { limit: 1 });
  expect(two).toMatchObject({ scanned: 1, promoted: 1, skipped: 0, cursor: second });
  expect(await promoteRewardClaims(env.DB, { limit: 1 })).toMatchObject({
    scanned: 0,
    promoted: 0,
  });
});

test("unsupported Recruit slots and units cannot block the first eligible claim", async () => {
  const parse = await seedParse(971, "recruit-point", "recruit-point-balances", "balances");
  const metric = "displayed_site_limited_points";
  const slot = "recruit-point:member:limited:jalan";
  await seedBalance(parse, slot, metric, 1, "JPY", {});
  await seedBalance(parse, slot, "displayed_recruit_points", 2, "RECRUIT_POINT", {});
  await seedBalance(parse, slot + ":other", metric, 3, "RECRUIT_POINT", {});
  await seedBalance(parse, "recruit-point:member:limited:ponta", metric, 4, "RECRUIT_POINT", {});
  const eligible = await seedBalance(parse, slot, metric, 5, "RECRUIT_POINT", {
    _kogane: { earliestExpiry: "2099-12-31", displayedExpiry: "2099-12-31" },
  });
  await publishParse(env.DB, parse);
  expect(await promoteRewardClaims(env.DB, { limit: 1 })).toMatchObject({
    scanned: 1,
    promoted: 1,
    skipped: 0,
    cursor: eligible,
  });
  expect(await rewardPromotionPending(env.DB)).toBe(false);
  const rows = await claims("program:recruit-point");
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    bucket_kind: "restricted",
    quantity_coefficient: "5",
    observed_expiry_json: null,
  });
});

test("unsupported Ponta accounts, measures and units cannot block the eligible claim", async () => {
  const parse = await seedParse(972, "ponta", "ponta-balance", "balance");
  const metric = "displayed_ponta_points";
  const account = "ponta:member:points";
  await seedBalance(parse, account, metric, 1, "JPY", {});
  await seedBalance(parse, account, "displayed_recruit_points", 2, "PONTA_POINT", {});
  await seedBalance(parse, account + ":other", metric, 3, "PONTA_POINT", {});
  const eligible = await seedBalance(parse, account, metric, 5, "PONTA_POINT", {
    _kogane: { validThrough: "2099-12-31" },
  });
  await publishParse(env.DB, parse);
  expect(await promoteRewardClaims(env.DB, { limit: 1 })).toMatchObject({
    scanned: 1,
    promoted: 1,
    skipped: 0,
    cursor: eligible,
  });
  expect(await rewardPromotionPending(env.DB)).toBe(false);
  const rows = await claims("program:ponta");
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ bucket_kind: "unclassified", quantity_coefficient: "5" });
});

test("a J-POINT account of another letter case neither stalls promotion nor holds the READ capture", async () => {
  const parse = await seedParse(954, "myjcb", "myjcb-jpoint-balance", "jpoint-balance");
  // The rule's account shape is lowercase (`matches`). A case variant of its
  // suffix is no J-POINT total, and the candidate read must agree: a row it
  // selects but the rule skips is never claimed, so it would head every page
  // and keep `rewardPromotionPending` true for good.
  await seedBalance(
    parse,
    "myjcb:synthetic:J-POINT:TOTAL",
    "displayed_jpoint_total",
    1,
    "J_POINT",
    {},
  );
  const total = await seedBalance(
    parse,
    "myjcb:synthetic:j-point:total",
    "displayed_jpoint_total",
    2,
    "J_POINT",
    {},
  );
  await publishParse(env.DB, parse);
  expect(await promoteRewardClaims(env.DB, { limit: 1 })).toMatchObject({
    scanned: 1,
    promoted: 1,
    skipped: 0,
    cursor: total,
  });
  expect(await promoteRewardClaims(env.DB, { limit: 1 })).toMatchObject({
    scanned: 0,
    promoted: 0,
  });
  expect(await rewardPromotionPending(env.DB)).toBe(false);
});

test("a lower-id observation published later is promoted without replaying completed claims", async () => {
  const delayed = await seedParse(951, "v-point", "v-point-balance-info", "balance-info");
  const low = await seedBalance(
    delayed,
    "v-point:common:delayed",
    "available_point_bucket",
    2,
    "V_POINT",
    {},
  );
  const current = await seedParse(952, "v-point", "v-point-balance-info", "balance-info");
  const high = await seedBalance(
    current,
    "v-point:common:current",
    "available_point_bucket",
    3,
    "V_POINT",
    {},
  );
  await publishParse(env.DB, current);
  expect(await promoteRewardClaims(env.DB)).toMatchObject({ promoted: 1, cursor: high });
  await publishParse(env.DB, delayed);
  expect(await promoteRewardClaims(env.DB)).toMatchObject({ scanned: 1, promoted: 1 });
  expect(
    await env.DB.prepare(
      "SELECT count(*) AS n FROM reward_bucket_claims_v2 WHERE source_fact_kind='balance' AND source_fact_id IN (?,?) AND promotion_release=?",
    )
      .bind(low, high, REWARD_PROMOTION_RELEASE)
      .first<number>("n"),
  ).toBe(2);
  expect(await promoteRewardClaims(env.DB)).toMatchObject({ scanned: 0, promoted: 0 });
});

/**
 * `env.DB` with the candidate read's rows passed through `rewrite`, and every
 * write through `batch`: the promoter's view of a store this test cannot
 * build, or of a race this test cannot time.
 */
function candidatesRewritten(
  rewrite: (row: Record<string, unknown>) => Record<string, unknown>,
  batch: (statements: D1PreparedStatement[]) => Promise<D1Result[]> = (statements) =>
    env.DB.batch(statements),
): D1Database {
  const candidateSql = rewardCandidateQuery(REWARD_PROMOTION_RELEASE, 1).sql;
  return {
    prepare: (sql: string) => {
      const statement = env.DB.prepare(sql);
      if (sql !== candidateSql) return statement;
      return {
        bind: (...values: unknown[]) => {
          const bound = statement.bind(...values);
          return {
            all: async () => {
              const read = await bound.all<Record<string, unknown>>();
              return { ...read, results: read.results.map(rewrite) };
            },
          };
        },
      };
    },
    batch,
  } as unknown as D1Database;
}

const claimCount = async (release: string, ...ids: number[]): Promise<number | null> =>
  await env.DB.prepare(
    `SELECT count(*) AS n FROM reward_bucket_claims_v2 WHERE source_fact_kind='balance'
     AND promotion_release=?1 AND source_fact_id IN (SELECT value FROM json_each(?2))`,
  )
    .bind(release, JSON.stringify(ids))
    .first<number>("n");

test("the claim insert skips only a claim_digest conflict; a CHECK or NOT NULL refusal raises", async () => {
  const parse = await seedParse(960, "mobile-suica", "mobile-suica-sf-history", "sf-history");
  const observation = await seedBalance(
    parse,
    "mobile-suica:sf",
    "sf_balance_after_transaction",
    4,
    "JPY",
    {},
  );
  await publishParse(env.DB, parse);
  const release = "reward-promotion-insert-test";
  const claim = (digest: string, coefficient: string | null, observedAt: string | null) =>
    env.DB.prepare(REWARD_CLAIM_INSERT_SQL).bind(
      digest,
      parse,
      observation,
      "program:mobile-suica-sf",
      "program:mobile-suica-sf:sf",
      "program:mobile-suica-sf:mobile-suica:sf",
      "regular",
      "[]",
      "JPY",
      coefficient,
      coefficient === null ? null : 0,
      "exact",
      null,
      observedAt,
      release,
      "2026-09-09T00:00:00.000Z",
    );
  // D1's `changes` also counts the revision trigger's update, hence not `1`.
  expect((await claim("insert-test-claim", "4", "2026-09-08").run()).meta.changes).toBeGreaterThan(
    0,
  );
  // A retry or a concurrent sweep hits the conflict target and writes nothing.
  expect((await claim("insert-test-claim", "4", "2026-09-08").run()).meta.changes).toBe(0);
  // `exact` without a coefficient, and a claim without its time: `OR IGNORE`
  // skipped both with `changes=0`.
  await expect(claim("insert-test-check", null, "2026-09-08").run()).rejects.toThrow(
    /CHECK constraint failed/u,
  );
  await expect(claim("insert-test-not-null", "4", null).run()).rejects.toThrow(
    /NOT NULL constraint failed/u,
  );
  expect(await claimCount(release, observation)).toBe(1);
  // The current release has not claimed it yet.
  expect(await promoteRewardClaims(env.DB)).toMatchObject({ scanned: 1, promoted: 1 });
});

test("a candidate the quantity CHECK would refuse is counted by name and holds up no other claim", async () => {
  const parse = await seedParse(961, "mobile-suica", "mobile-suica-sf-history", "sf-history");
  const refused = await seedBalance(
    parse,
    "mobile-suica:sf",
    "sf_balance_after_transaction",
    5,
    "JPY",
    {},
  );
  const accepted = await seedBalance(
    parse,
    "mobile-suica:sf",
    "sf_balance_after_transaction",
    6,
    "JPY",
    {},
  );
  await publishParse(env.DB, parse);
  // CORE's decimal CHECK forbids `exact` without a coefficient, so the row is
  // changed at the read. Before, the sweep counted it as promoted while the
  // insert skipped it, and the anti-join re-read it on every tick.
  const db = candidatesRewritten((row) =>
    row.id === refused ? { ...row, decimal_status: "exact", coefficient: null, scale: null } : row,
  );
  expect(await promoteRewardClaims(db)).toMatchObject({
    scanned: 2,
    promoted: 1,
    known: 0,
    skipped: 0,
    quantity_incomplete: 1,
  });
  expect(await claimCount(REWARD_PROMOTION_RELEASE, accepted)).toBe(1);
  expect(await claimCount(REWARD_PROMOTION_RELEASE, refused)).toBe(0);
  // It stays a candidate, is counted again on the next sweep, and holds the
  // READ capture at `reward_promotion_incomplete` while it does.
  expect(await promoteRewardClaims(db)).toMatchObject({
    scanned: 1,
    promoted: 0,
    known: 0,
    quantity_incomplete: 1,
  });
  expect(await rewardPromotionPending(env.DB)).toBe(true);
  // Read as stored, it is promoted.
  expect(await promoteRewardClaims(env.DB)).toMatchObject({
    scanned: 1,
    promoted: 1,
    quantity_incomplete: 0,
  });
  expect(await rewardPromotionPending(env.DB)).toBe(false);
});

test("promoted counts the claims written, not the inserts attempted", async () => {
  const parse = await seedParse(962, "mobile-suica", "mobile-suica-sf-history", "sf-history");
  const ids = [
    await seedBalance(parse, "mobile-suica:sf", "sf_balance_after_transaction", 7, "JPY", {}),
    await seedBalance(parse, "mobile-suica:sf", "sf_balance_after_transaction", 8, "JPY", {}),
  ];
  await publishParse(env.DB, parse);
  // Another sweep commits the same claims between this sweep's read and its
  // write. Before, this sweep still reported both as promoted.
  const raced = candidatesRewritten(
    (row) => row,
    async (statements) => {
      await env.DB.batch(statements);
      return await env.DB.batch(statements);
    },
  );
  expect(await promoteRewardClaims(raced)).toMatchObject({
    scanned: 2,
    promoted: 0,
    known: 2,
    quantity_incomplete: 0,
  });
  expect(await claimCount(REWARD_PROMOTION_RELEASE, ...ids)).toBe(2);
  expect(await promoteRewardClaims(env.DB)).toMatchObject({ scanned: 0, promoted: 0 });
});

test("a claim the schema refuses at the write fails the tick under a closed code", async () => {
  const parse = await seedParse(963, "mobile-suica", "mobile-suica-sf-history", "sf-history");
  const unpublished = await seedParse(964, "mobile-suica", "mobile-suica-sf-history", "sf-history");
  const observation = await seedBalance(
    parse,
    "mobile-suica:sf",
    "sf_balance_after_transaction",
    9,
    "JPY",
    {},
  );
  await publishParse(env.DB, parse);
  // The publication moved between the read and the write: the claim's
  // trigger refuses a parse run that is not published.
  const db = candidatesRewritten((row) => ({ ...row, parse_run_id: unpublished }));
  await expect(promoteRewardClaims(db)).rejects.toBeInstanceOf(RewardClaimWriteRefused);
  await env.DB.prepare("DELETE FROM processor_lane_ticks WHERE lane='reward_claims_sweep'").run();
  const lines: Record<string, unknown>[] = [];
  await runScheduled(
    { ...env, REWARD_CLAIMS_ENABLED: "true" } as unknown as Env,
    { rewards: () => promoteRewardClaims(db) } as unknown as ScheduledStages,
    (line) => lines.push(JSON.parse(line)),
  );
  // The code is the class name; the SQLite text is never logged or stored.
  expect(lines).toEqual([{ event: "reward_claims_sweep_failed", code: "RewardClaimWriteRefused" }]);
  expect(
    await env.DB.prepare(
      "SELECT outcome,error_code,counts_json FROM processor_lane_ticks WHERE lane='reward_claims_sweep'",
    ).first(),
  ).toEqual({ outcome: "failed", error_code: "RewardClaimWriteRefused", counts_json: "{}" });
  expect(await claimCount(REWARD_PROMOTION_RELEASE, observation)).toBe(0);
  expect(await promoteRewardClaims(env.DB)).toMatchObject({ scanned: 1, promoted: 1 });
});

test("a partly promoted release has claimed the newest amount of a slot, never an older one alone", async () => {
  for (const [artifact, day, amount] of [
    [985, "2026-09-03", 30],
    [986, "2026-09-01", 10],
    [987, "2026-09-02", 20],
  ] as const) {
    const parse = await seedParse(artifact, "v-point", "v-point-balance-info", "balance-info");
    await env.DB.prepare(
      `INSERT INTO balance_observations
       (parse_run_id,source_account,metric,amount_minor,amount_text,amount_scale,instrument,as_of,
        observed_at,raw_locator,extra_json)
       VALUES(?,'v-point:common:bucket-7','available_point_bucket',?,?,0,'V_POINT',?,?,'$',
        '{"_kogane":{"expiration":"","pointType":0}}')`,
    )
      .bind(parse, amount, String(amount), day, `${day}T00:00:00.000Z`)
      .run();
    await publishParse(env.DB, parse);
  }
  const claimed = async () =>
    (
      await env.DB.prepare(
        `SELECT quantity_coefficient FROM reward_bucket_claims_v2
         WHERE bucket_ref='program:v-point:v-point:common:bucket-7'
           AND promotion_release='reward-promotion-order-test' ORDER BY id`,
      ).all<{ quantity_coefficient: string }>()
    ).results.map((row) => row.quantity_coefficient);
  const seen: string[] = [];
  for (let sweep = 0; sweep < 40 && (await claimed()).length < 3; sweep += 1) {
    await promoteRewardClaims(env.DB, { release: "reward-promotion-order-test", limit: 1 });
    seen.push((await claimed()).join(","));
  }
  expect([...new Set(seen)].filter((state) => state !== "")).toEqual(["30", "30,20", "30,20,10"]);
});
