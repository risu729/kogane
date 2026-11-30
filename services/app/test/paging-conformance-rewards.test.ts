// The paging conformance walk (ADR 0128, slice S1b) of `kogane.rewards.read`:
// holdings and expiry are walked over `/mcp` and on their routes by merging
// `next.arguments` into the last call until `next` is null. A holdings page
// counts holdings (ADR 0128, amendment of 2026-11-22): the walk lists every
// holding once with every one of its buckets, on a store whose holdings at the
// page edge have several buckets each, so a bucket-row page would split one.
// Every programme, holding, bucket and quantity is invented.
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { walkPages } from "../../../packages/observation-shared/test-support/paging-walk";
import { validApiResponse } from "../../../packages/observation-shared/src/api-validation";
import {
  REWARD_HOLDINGS_BUCKET_BOUND,
  REWARD_HOLDINGS_PAGE_LIMIT,
} from "../../../packages/read-model/src/rewards";
import { runRewardReadProjection } from "../../processor/src/reward-read-projection";
import { publishParse, seedRegistry } from "./fixtures";
import { pageReadHarness } from "./page-read-harness";
import { seedRewardCapture } from "./reward-capture-fixture";

const REWARDS = "kogane.rewards.read";
// The tool's page selector, named once.
const HOLDINGS = { collection: "holdings" } as const;
const EXPIRY = { collection: "expiry" } as const;
const page = pageReadHarness("paging-conformance-rewards");

// Two holdings more than a page; the four around the page edge have three
// buckets each, the others one.
const V_POINT_HOLDINGS = REWARD_HOLDINGS_PAGE_LIMIT + 2;
const bucketsOf = (index: number) =>
  index >= REWARD_HOLDINGS_PAGE_LIMIT - 2 && index < REWARD_HOLDINGS_PAGE_LIMIT + 2 ? 3 : 1;
const holdingRef = (index: number) => `program:v-point:holding-${String(index).padStart(3, "0")}`;
const SYNTHETIC = "program:synthetic-walk";
let parseRunId = 0;
let factId = 0;

/** One current bucket claim of `holding`, with its balance fact. */
async function claim(program: string, holding: string, slot: number, kind = "regular") {
  factId += 1;
  const fact = (await env.DB.prepare(
    `INSERT INTO balance_observations(parse_run_id,source_account,metric,amount_text,amount_scale,instrument,observed_at,raw_locator,extra_json)
     VALUES(?,?,'available_point_bucket',?,0,'V_POINT','2026-09-08T00:00:00.000Z','synthetic:reward-walk','{"_kogane":{"expiration":null}}') RETURNING id`,
  )
    .bind(parseRunId, `${holding}:slot-${slot}`, String(100 + slot))
    .first<{ id: number }>())!.id;
  return env.DB.prepare(
    `INSERT INTO reward_bucket_claims_v2(claim_digest,parse_run_id,source_fact_kind,source_fact_id,
      program_id,holding_ref,bucket_ref,bucket_kind,restriction_refs_json,unit_ref,
      quantity_coefficient,quantity_scale,quantity_status,observed_expiry_json,observed_at,
      promotion_release,recorded_at)
     VALUES(?1,?2,'balance',?3,?4,?5,?6,?7,'[]',?8,?9,0,'exact',NULL,'2026-09-08T00:00:00.000Z',
       'reward-promotion-v2','2026-09-09T00:00:00.000Z')`,
  ).bind(
    `reward-walk-claim-${factId}`,
    parseRunId,
    fact,
    program,
    holding,
    `${holding}:slot-${String(slot).padStart(3, "0")}`,
    kind,
    program === SYNTHETIC ? "points:synthetic-walk" : "points:v-point",
    String(100 + slot),
  );
}

/** The tool's `data` over `/mcp`, failing the walk on any refusal. */
async function overMcp(args: Record<string, unknown>) {
  const answer = await page.mcp(REWARDS, args);
  expect({ args, isError: answer.isError }).toEqual({ args, isError: false });
  return answer.body.data as Record<string, any>;
}

/** The route's answer for the tool's arguments, as the UI reads it. */
async function onRoute(args: Record<string, unknown>) {
  const { collection, ...rest } = args;
  const query = new URLSearchParams(
    Object.entries(rest).map(([key, value]) => [key, String(value)]),
  );
  const path = `/api/v2/rewards/${String(collection)}`;
  const answer = await page.route(`${path}?${query}`);
  expect({ args, status: answer.status }).toEqual({ args, status: 200 });
  expect(validApiResponse(path, answer.body), JSON.stringify(args)).toBe(true);
  return answer.body as Record<string, any>;
}

type Holding = { programId: string; holdingRef: string; buckets: { bucketRef: string }[] };

beforeAll(async () => {
  await seedRegistry();
  const run = await seedRewardCapture();
  parseRunId = (await env.DB.prepare(
    `INSERT INTO parse_runs(fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json)
     VALUES(?,'v-point-balance-info','1.0.0','2026-09-07','ok','[]') RETURNING id`,
  )
    .bind(run.artifacts[0]!.id)
    .first<{ id: number }>())!.id;
  await publishParse(parseRunId);
  const claims = [];
  for (let index = 0; index < V_POINT_HOLDINGS; index++)
    for (let slot = 0; slot < bucketsOf(index); slot++)
      claims.push(await claim("program:v-point", holdingRef(index), slot));
  await env.DB.batch(claims);
  const built = await runRewardReadProjection(
    { ...env, REWARD_READ_PROJECTION_ENABLED: "true" } as never,
    env.EVIDENCE as never,
    { now: () => "2026-09-11T00:00:00.000Z" },
  );
  expect(built).toMatchObject({ status: "complete" });
});

describe("kogane.rewards.read walks by next.arguments (ADR 0128, S1b)", () => {
  for (const [where, call] of [
    ["/mcp", overMcp],
    ["the route", onRoute],
  ] as const)
    it(`lists every holding once and whole, never split across pages (${where})`, async () => {
      const walk = await walkPages<Holding>({
        first: { ...HOLDINGS, program: "program:v-point" },
        call,
        items: (answer) => answer["rows"] as Holding[],
        id: (holding) => `${holding.programId} ${holding.holdingRef}`,
      });
      // The first page is full and continues at the next holding.
      expect(walk.calls.map((args) => args["offset"])).toEqual([
        undefined,
        REWARD_HOLDINGS_PAGE_LIMIT,
      ]);
      expect(walk.items.map((holding) => holding.holdingRef)).toEqual(
        Array.from({ length: V_POINT_HOLDINGS }, (_, index) => holdingRef(index)),
      );
      for (const [index, holding] of walk.items.entries())
        expect(holding.buckets.map((bucket) => bucket.bucketRef)).toEqual(
          Array.from(
            { length: bucketsOf(index) },
            (_, slot) => `${holdingRef(index)}:slot-${String(slot).padStart(3, "0")}`,
          ),
        );
      // Each page counts holdings, and agrees with the deprecated coverage.
      const first = await call({ ...HOLDINGS, program: "program:v-point" });
      expect(first["paging"]).toEqual({
        limit: REWARD_HOLDINGS_PAGE_LIMIT,
        returned: REWARD_HOLDINGS_PAGE_LIMIT,
        hasMore: true,
        stoppedBy: "limit",
      });
      expect(first["next"]).toEqual({ arguments: { offset: REWARD_HOLDINGS_PAGE_LIMIT } });
      expect(first["coverage"]).toEqual({
        limit: REWARD_HOLDINGS_PAGE_LIMIT,
        truncated: true,
        nextOffset: REWARD_HOLDINGS_PAGE_LIMIT,
      });
      // A holding's totals are over every one of its buckets.
      const edge = (first["rows"] as { holdingRef: string; consumable: unknown }[]).find(
        (holding) => holding.holdingRef === holdingRef(REWARD_HOLDINGS_PAGE_LIMIT - 1),
      )!;
      expect(edge.consumable).toMatchObject({
        unitRef: "points:v-point",
        value: { status: "exact", value: { coefficient: "303" } },
      });
    });

  for (const [where, call] of [
    ["/mcp", overMcp],
    ["the route", onRoute],
  ] as const)
    it(`lists every expiry row once (${where})`, async () => {
      // One page of the largest size holds the whole snapshot to compare with.
      const whole = await call({ ...EXPIRY, limit: 200 });
      expect(whole["next"]).toBeNull();
      const rows = whole["rows"] as unknown[];
      expect(rows.length).toBeGreaterThan(25);
      const walk = await walkPages<unknown>({
        first: { ...EXPIRY, limit: 25 },
        call,
        items: (answer) => answer["rows"] as unknown[],
        id: (row) => JSON.stringify(row),
      });
      expect(walk.items).toEqual(rows);
      expect(walk.calls.length).toBe(Math.ceil(rows.length / 25));
      for (const args of walk.calls.slice(1)) expect(typeof args["cursor"]).toBe("string");
    });

  it("ends a page before a holding the bucket bound would cut, and refuses one no page holds", async () => {
    // Synthetic holdings of another programme, inserted after the walks above:
    // `a` has more buckets than a page holds; `b` and `c` together pass the
    // bound, so the page that lists `b` ends before `c`.
    await env.DB.prepare(
      `INSERT INTO reward_programs(program_id,institution_ref,program_ref,source_id,unit_ref,holding_kind,terms_evidence_refs_json,release_id,recorded_at)
       VALUES(?1,'institution:synthetic','synthetic-walk','v-point','points:synthetic-walk','reward-points','[]','reward-model-v1','2026-09-01T00:00:00.000Z')`,
    )
      .bind(SYNTHETIC)
      .run();
    const claims = [];
    const sizes = { a: REWARD_HOLDINGS_BUCKET_BOUND + 1, b: 150, c: 60 } as const;
    for (const [name, size] of Object.entries(sizes))
      for (let slot = 0; slot < size; slot++)
        claims.push(await claim(SYNTHETIC, `${SYNTHETIC}:${name}`, slot));
    await env.DB.batch(claims);
    // The first holding alone passes the bound: refused, never cut.
    expect(
      (await page.route(`/api/v2/rewards/holdings?program=${SYNTHETIC}&offset=0`)).status,
    ).toBe(413);
    const refused = await page.mcp(REWARDS, { ...HOLDINGS, program: SYNTHETIC });
    expect(refused.isError).toBe(true);
    expect(refused.body).toMatchObject({ error: "result_limit_exceeded" });
    // Past it, the page lists `b` whole and stops before `c`.
    const edge = await overMcp({ ...HOLDINGS, program: SYNTHETIC, offset: 1 });
    expect((edge["rows"] as Holding[]).map((holding) => holding.buckets.length)).toEqual([150]);
    expect(edge["paging"]).toEqual({
      limit: REWARD_HOLDINGS_PAGE_LIMIT,
      returned: 1,
      hasMore: true,
      stoppedBy: "walk",
    });
    expect(edge["next"]).toEqual({ arguments: { offset: 2 } });
    const last = await overMcp({ ...HOLDINGS, program: SYNTHETIC, offset: 2 });
    expect((last["rows"] as Holding[]).map((holding) => holding.buckets.length)).toEqual([60]);
    expect(last["next"]).toBeNull();
    expect(validApiResponse("/api/v2/rewards/holdings", edge)).toBe(true);
  });
});
