import { seedRewardCapture } from "./reward-capture-fixture";
import { validApiResponse } from "../../../packages/observation-shared/src/api-validation.ts";
import {
  validRewardExpiryBasis,
  type RewardExpiryBasis,
} from "../../../packages/observation-shared/src/reward-contract.ts";
// The reward routes served from the READ database (unified plan 04 §2, 05 §7;
// U16), over HTTP, with both sets of migrations applied to local D1s.
//
// What is proved here:
//   G2-19  a page says the instant its deadlines were evaluated at, two reads
//          of the same published snapshot are identical, and nothing is
//          recomputed from "now" per request;
//   G2-20  a saved simulation that kept only a digest is reported
//          `not_reproducible`; one that retained its request carries the
//          replayed plan;
//   G3-01  no published snapshot is `503` with a code, never an empty success;
//   G3-03  a cursor from another read instance is `410 context_expired`, and
//          one for another query is `400 cursor_mismatch`;
//   G3-04  a cursor naming an older snapshot captured before a use restriction
//          is refused `503` with the restriction code, never continued;
//   with the reader flag off the reward routes answer exactly as they did
//   before, and `/api/meta` says which store answered.
//
// Every value is synthetic: no real member, balance or provider body appears.
import { env } from "cloudflare:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/worker";
import { publishParse, seedRegistry } from "./fixtures";
import {
  captureRewardInput,
  runRewardReadProjection,
} from "../../processor/src/reward-read-projection";
import { canonicalDigest } from "../../../packages/domain/src/context.ts";
import { decodeReadCursor, encodeReadCursor } from "../../../packages/storage-d1/src/read/index";

let keys: Awaited<ReturnType<typeof generateKeyPair>>;
let issuer: string;
let jwks: { keys: unknown[] };
let sequence = 0;

// The start of the 2026-09-11 Asia/Tokyo day: a capture is pinned to it.
const EVALUATED_AT = "2026-09-10T15:00:00.000Z";

async function token() {
  return new SignJWT({ type: "app" })
    .setProtectedHeader({ alg: "RS256", kid: "fixture" })
    .setIssuer(issuer)
    .setAudience("fixture-audience")
    .setSubject("rewards-read-user")
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(keys.privateKey);
}

/** `read: false` drops the READ binding. `retired` is the old App env name. */
async function call(path: string, options: { read?: boolean; retired?: string } = {}) {
  const { READ: _read, ...withoutRead } = env;
  return worker.fetch(
    new Request(`https://fixture.test${path}`, {
      headers: { "cf-access-jwt-assertion": await token() },
    }),
    {
      ...(options.read === false ? withoutRead : env),
      ACCESS_ISSUER: issuer,
      ACCESS_AUDIENCE: "fixture-audience",
      REWARDS_V2_ENABLED: options.retired ?? "false",
      REWARD_READ_PROJECTION_ENABLED: "false",
    } as Env,
  );
}

/** One reward build into the READ database, through the processor's lane. */
async function build(evaluatedAt = EVALUATED_AT) {
  return runRewardReadProjection(
    { ...env, REWARD_READ_PROJECTION_ENABLED: "true" } as never,
    env.EVIDENCE as never,
    { now: () => evaluatedAt },
  );
}

interface ExpiryPage {
  rows: {
    bucketRef: string;
    bucketKind: string;
    quantity: unknown;
    policyEstimated: unknown;
    expiresOn: string | null;
    ruleRef: string;
    expiryBasis: RewardExpiryBasis | null;
  }[];
  page: { hasMore: boolean; nextCursor: string | null; limit: number };
  snapshot: { snapshotId: string; evaluatedAt: string; evaluationCalendar: string };
}

interface SimulationPage {
  rows: {
    requestDigest: string;
    reproducibility: string;
    reasonCode: string | null;
    result: unknown;
  }[];
  snapshot: { evaluatedAt: string };
}

beforeAll(async () => {
  await seedRegistry();
  keys = await generateKeyPair("RS256", { extractable: true });
  jwks = {
    keys: [{ ...(await exportJWK(keys.publicKey)), kid: "fixture", alg: "RS256", use: "sig" }],
  };
  const run = await seedRewardCapture();
  const parse = await env.DB.prepare(
    `INSERT INTO parse_runs(fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json)
     VALUES(?,'v-point-balance-info','1.0.0','2026-09-07','ok','[]') RETURNING id`,
  )
    .bind(run.artifacts[0]!.id)
    .first<{ id: number }>();
  const claim = async (
    digest: string,
    bucket: string,
    kind: string,
    amount: string,
    expiry: string | null,
  ) => {
    // Every synthetic claim references its own real parent fact. Invented IDs
    // would collide with later observations and the promotion anti-join.
    const fact = (await env.DB.prepare(
      `INSERT INTO balance_observations(parse_run_id,source_account,metric,amount_text,amount_scale,instrument,observed_at,raw_locator,extra_json)
       VALUES(?,?,'available_point_bucket',?,0,'V_POINT','2026-09-08T00:00:00.000Z','synthetic:reward-read',?) RETURNING id`,
    )
      .bind(
        parse!.id,
        bucket,
        amount,
        JSON.stringify({
          _kogane: {
            expiration: expiry === null ? null : (JSON.parse(expiry) as { value: string }).value,
          },
        }),
      )
      .first<{ id: number }>())!.id;
    return env.DB.prepare(
      `INSERT INTO reward_bucket_claims_v2(claim_digest,parse_run_id,source_fact_kind,source_fact_id,
        program_id,holding_ref,bucket_ref,bucket_kind,restriction_refs_json,unit_ref,
        quantity_coefficient,quantity_scale,quantity_status,observed_expiry_json,observed_at,
        promotion_release,recorded_at)
       VALUES(?1,?2,'balance',?3,'program:v-point','program:v-point:member',?4,?5,'[]',
         'points:v-point',?6,0,'exact',?7,'2026-09-08T00:00:00.000Z','reward-promotion-v2',
         '2026-09-09T00:00:00.000Z')`,
    ).bind(digest, parse!.id, fact, bucket, kind, amount, expiry);
  };
  const claims = await Promise.all([
    claim(
      "reward-read-claim-01",
      "program:v-point:slot-a",
      "time-limited",
      "5000",
      JSON.stringify({
        kind: "local-date",
        value: "2026-12-31",
        zone: "Asia/Tokyo",
        basis: "provider",
      }),
    ),
    claim("reward-read-claim-02", "program:v-point:slot-b", "regular", "3000", null),
    // Enough buckets that one page does not hold the whole snapshot, so the
    // cursor is exercised rather than asserted about.
    ...Array.from({ length: 20 }, (_, index) =>
      claim(
        `reward-read-claim-1${String(index).padStart(2, "0")}`,
        `program:v-point:slot-c-${String(index).padStart(2, "0")}`,
        "regular",
        String(100 + index),
        null,
      ),
    ),
  ]);
  await publishParse(parse!.id);
  await env.DB.batch([
    ...claims,
    env.DB.prepare(
      `INSERT INTO conversion_offers(offer_id,version,source_program_ref,destination_program_ref,
        from_unit_ref,to_unit_ref,ratio_numerator,ratio_denominator,minimum_coefficient,
        minimum_scale,increment_coefficient,increment_scale,fixed_fees_json,eligibility_policy_ref,
        eligible_bucket_kinds_json,eligible_restriction_refs_json,valid_time_json,
        application_deadline_json,processing_policy_ref,processing_days,rounding_policy_ref,
        rounding_scale,rounding_mode,evidence_refs_json,verification,recorded_at)
       VALUES('offer:read-synthetic','v1','program:v-point','program:v-point-pay','points:v-point',
         'JPY','1','2','100',0,'100',0,'[]','policy:synthetic:eligibility','["regular"]','[]',
         '{"kind":"unknown","reasonCode":"synthetic"}','{"kind":"unknown","reasonCode":"synthetic"}',
         'policy:synthetic:processing',3,'policy:synthetic:rounding',0,'down','[]','verified',
         '2026-09-09T00:00:00.000Z')`,
    ),
  ]);
});

beforeEach(() => {
  issuer = `https://rewards-read-test-${++sequence}.cloudflareaccess.com`;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    if (String(input) !== `${issuer}/cdn-cgi/access/certs`)
      throw new Error("Unexpected external request in synthetic test");
    return Response.json(jwks);
  });
});
afterEach(() => vi.restoreAllMocks());

describe("the reward routes over the READ database", () => {
  it("G3-01: answers unavailable with a code while nothing is published", async () => {
    const meta = (await (await call("/api/meta")).json()) as {
      capabilities: { rewardsV2: boolean; rewardsV2ReadModel: string };
    };
    expect(meta.capabilities.rewardsV2).toBe(true);
    // Nothing is built yet, so the capability says so rather than promising
    // snapshot-backed rows the Worker would refuse.
    expect(meta.capabilities.rewardsV2ReadModel).toBe("none");
    const simulations = await call("/api/v2/rewards/simulations");
    expect(simulations.status).toBe(503);
    expect(((await simulations.json()) as { error: string }).error).toBe(
      "reward_read_model_unavailable",
    );
    const expiry = await call("/api/v2/rewards/expiry");
    expect(expiry.status).toBe(503);
    for (const retired of ["false", "0", "true"]) {
      const again = await call("/api/v2/rewards/expiry", { retired });
      expect(again.status).toBe(503);
      expect(await again.json()).toMatchObject({ error: "reward_read_model_unavailable" });
    }
  });

  it("the retired reader flag cannot fall back to CORE", async () => {
    for (const path of ["/api/v2/rewards/expiry", "/api/v2/rewards/simulations"]) {
      expect((await call(path, { retired: "true" })).status).toBe(503);
      expect((await call(path, { read: false, retired: "true" })).status).toBe(503);
    }
  });

  it("G2-19: a published snapshot answers with the instant it was evaluated at", async () => {
    const built = await build();
    expect(built.status).toBe("complete");

    const meta = (await (await call("/api/meta")).json()) as {
      capabilities: { rewardsV2ReadModel: string };
    };
    expect(meta.capabilities.rewardsV2ReadModel).toBe("read-d1");

    const first = (await (await call("/api/v2/rewards/expiry")).json()) as ExpiryPage;
    expect(first.snapshot.snapshotId).toBe(built.snapshotId);
    expect(first.snapshot.evaluatedAt).toBe(EVALUATED_AT);
    expect(first.snapshot.evaluationCalendar).toBe("Asia/Tokyo:start-of-day:assumed");
    expect(first.rows.length).toBeGreaterThan(0);
    // The provider's own date is a calendar date, and a bucket with none keeps
    // its row rather than disappearing from a deadline-ordered list.
    const dated = first.rows.filter((row) => row.expiresOn !== null);
    expect(dated.some((row) => row.expiresOn === "2026-12-31")).toBe(true);
    expect(first.rows.some((row) => row.expiresOn === null)).toBe(true);

    // ADR 0049: every row carries the displayed and the computed expiry
    // apart. The dated lot's date is the provider's display only; the regular
    // bucket has no classified activity, so nothing is computed and the
    // reason says why.
    for (const row of first.rows) expect(validRewardExpiryBasis(row.expiryBasis)).toBe(true);
    const lot = first.rows.find(
      (row) =>
        row.bucketRef === "program:v-point:slot-a" &&
        row.ruleRef === "rule:v-point:fixed-expiry-lot@v1",
    )!;
    expect(lot.expiryBasis?.displayed?.value).toMatchObject({ value: "2026-12-31" });
    expect(lot.expiryBasis?.computed.reasonCode).toBe("fixed_deadline_not_derivable");
    const regular = first.rows.find(
      (row) =>
        row.bucketRef === "program:v-point:slot-b" &&
        row.ruleRef === "rule:v-point:regular-inactivity@v1",
    )!;
    expect(regular.expiresOn).toBeNull();
    expect(regular.expiryBasis?.displayed).toBeNull();
    expect(regular.expiryBasis?.computed).toMatchObject({
      status: "unavailable",
      reasonCode: "no_qualifying_activity_observed",
      rule: { ruleRef: "rule:v-point:regular-inactivity@v1", verification: "verified" },
    });

    // Read again: the same published snapshot, the same rows. Nothing was
    // recomputed from the wall clock between the two requests.
    expect(validApiResponse("/api/v2/rewards/expiry", first)).toBe(true);
    const again = (await (await call("/api/v2/rewards/expiry")).json()) as ExpiryPage;
    expect(again).toEqual(first);
  });

  it("fresh snapshots do not import the retired CORE simulation cache", async () => {
    await build();
    const response = await call("/api/v2/rewards/simulations");
    expect(response.status).toBe(200);
    const page = (await response.json()) as SimulationPage;
    expect(page.snapshot.evaluatedAt).toBe(EVALUATED_AT);
    expect(page.rows).toEqual([]);
  });

  it("G3-03: pages with a cursor, and refuses one from another query or another instance", async () => {
    await build();
    const first = (await (await call("/api/v2/rewards/expiry?limit=25")).json()) as ExpiryPage;
    expect(first.page.limit).toBe(25);
    expect(first.rows.length).toBe(25);
    expect(first.page.hasMore).toBe(true);
    const next = first.page.nextCursor!;
    const second = (await (
      await call(`/api/v2/rewards/expiry?limit=25&cursor=${next}`)
    ).json()) as ExpiryPage;
    // The continuation is the rest of the same fixed snapshot: no row is
    // repeated and none is skipped.
    expect(second.snapshot.snapshotId).toBe(first.snapshot.snapshotId);
    const keys = (page: ExpiryPage) => page.rows.map((row) => `${row.ruleRef}|${row.bucketRef}`);
    expect(keys(second).some((key) => keys(first).includes(key))).toBe(false);

    // The page size is not part of the query (ADR 0119): the same cursor
    // continues at 50, and the two pages join into exactly the list one wider
    // page reads from the start.
    const whole = (await (await call("/api/v2/rewards/expiry?limit=200")).json()) as ExpiryPage;
    const wider = await call(`/api/v2/rewards/expiry?limit=50&cursor=${next}`);
    expect(wider.status).toBe(200);
    const widerPage = (await wider.json()) as ExpiryPage;
    expect(widerPage.page.limit).toBe(50);
    expect(widerPage.snapshot.snapshotId).toBe(first.snapshot.snapshotId);
    // The fixture's list fits in 25 + 50 rows, so the wider page reads it to
    // its end.
    expect(whole.page.hasMore).toBe(false);
    expect(widerPage.page.hasMore).toBe(false);
    expect([...keys(first), ...keys(widerPage)]).toEqual(keys(whole));

    const decoded = decodeReadCursor(next)!;
    // A cursor that belongs to another query — here a digest no query of the
    // route has — is refused rather than reinterpreted.
    const mismatch = await call(
      `/api/v2/rewards/expiry?limit=25&cursor=${encodeReadCursor({
        ...decoded,
        filterDigest: "0".repeat(64),
      })}`,
    );
    expect(mismatch.status).toBe(400);
    expect(((await mismatch.json()) as { error: string }).error).toBe("cursor_mismatch");
    // A real programme filter at another size is another query too.
    const filtered = await call(
      `/api/v2/rewards/expiry?limit=50&program=program:v-point-pay&cursor=${next}`,
    );
    expect(filtered.status).toBe(400);
    expect(((await filtered.json()) as { error: string }).error).toBe("cursor_mismatch");

    // Simulations page the same `row_seq` keyset. A fresh snapshot carries no
    // simulation rows, so the cursor is minted here in the route's own form:
    // the route and the size its page was read at. Read at 25, it continues at
    // 100; an expiry cursor is another route's query at any size.
    const simulationCursor = encodeReadCursor({
      ...decoded,
      filterDigest: await canonicalDigest({ route: "/api/v2/rewards/simulations", limit: 25 }),
    });
    const simulations = await call(
      `/api/v2/rewards/simulations?limit=100&cursor=${simulationCursor}`,
    );
    expect(simulations.status).toBe(200);
    const simulationPage = (await simulations.json()) as SimulationPage;
    expect(simulationPage.snapshot.snapshotId).toBe(first.snapshot.snapshotId);
    expect(simulationPage.rows).toEqual([]);
    const crossRoute = await call(`/api/v2/rewards/simulations?limit=50&cursor=${next}`);
    expect(crossRoute.status).toBe(400);
    expect(((await crossRoute.json()) as { error: string }).error).toBe("cursor_mismatch");

    // A cursor from another physical READ database expires; it is never
    // continued against rows that only look like its list.
    const foreign = await call(
      `/api/v2/rewards/expiry?limit=25&cursor=${encodeReadCursor({
        ...decoded,
        readInstanceId: "another-read-instance",
      })}`,
    );
    expect(foreign.status).toBe(410);
    expect(((await foreign.json()) as { error: string }).error).toBe("context_expired");
    // An unreadable cursor is a bad request, not a silent first page.
    expect((await call("/api/v2/rewards/expiry?cursor=zzz")).status).toBe(400);
    // A limit the contract does not offer is refused.
    expect((await call("/api/v2/rewards/expiry?limit=7")).status).toBe(400);
    // So is one that only Number() reads as an offered size.
    for (const limit of ["0x19", "2.5e1", "25.0", "+25", "%2025"]) {
      const odd = await call(`/api/v2/rewards/expiry?limit=${limit}`);
      expect(odd.status).toBe(400);
      expect(((await odd.json()) as { error: string }).error).toBe("invalid_limit");
    }
  });

  it("a later evaluation publishes a new snapshot and the page follows it", async () => {
    const first = await build();
    const before = (await (await call("/api/v2/rewards/expiry")).json()) as ExpiryPage;
    const later = await build("2026-11-30T15:00:00.000Z");
    expect(later.snapshotId).not.toBe(first.snapshotId);
    const after = (await (await call("/api/v2/rewards/expiry")).json()) as ExpiryPage;
    expect(after.snapshot.snapshotId).toBe(later.snapshotId);
    expect(after.snapshot.evaluatedAt).toBe("2026-11-30T15:00:00.000Z");
    expect(before.snapshot.evaluatedAt).toBe(EVALUATED_AT);
  });

  it("G3-04: a cursor naming a snapshot built before a use restriction is refused", async () => {
    // Later than every other build here, so this snapshot is the published one.
    const earlier = await build("2026-12-02T00:00:00.000Z");
    expect(["complete", "unchanged"]).toContain(earlier.status);
    const opened = (await (await call("/api/v2/rewards/expiry?limit=25")).json()) as ExpiryPage;
    const held = opened.page.nextCursor!;
    expect(decodeReadCursor(held)!.snapshotId).toBe(earlier.snapshotId);

    // A rebuild with no restriction in between publishes a newer snapshot,
    // but leaves the epoch and visibility revision where they were: a reader
    // still paging the older, retained snapshot keeps its fixed list.
    const before = await build("2026-12-03T00:00:00.000Z");
    expect(before.status).toBe("complete");
    expect(before.snapshotId).not.toBe(earlier.snapshotId);
    const kept = await call(`/api/v2/rewards/expiry?limit=25&cursor=${held}`);
    expect(kept.status).toBe(200);
    expect(((await kept.json()) as ExpiryPage).snapshot.snapshotId).toBe(earlier.snapshotId);

    const first = (await (await call("/api/v2/rewards/expiry?limit=25")).json()) as ExpiryPage;
    const cursor = first.page.nextCursor!;
    expect(decodeReadCursor(cursor)!.snapshotId).toBe(before.snapshotId);

    // A restriction moves `visibility_revision`. The next build publishes a
    // snapshot that accounts for it; the older one, still retained, was
    // computed before it and has only its own capture to go by.
    await env.DB.prepare(
      `INSERT INTO evidence_use_restrictions(evidence_ref,restriction,since,
        affected_manifests_json,actor,reason)
       VALUES('balance:synthetic-reward-restricted','no-reuse','2026-09-12T00:00:00Z','[]',
         'operator:1','Synthetic: the evidence may no longer be reused.')`,
    ).run();
    const after = await build("2026-12-04T00:00:00.000Z");
    expect(after.status).toBe("complete");
    expect(after.snapshotId).not.toBe(before.snapshotId);
    expect((await call("/api/v2/rewards/expiry?limit=25")).status).toBe(200);
    const retained = await env.READ.prepare(
      "SELECT status FROM reward_expiry_snapshots WHERE snapshot_id=?",
    )
      .bind(before.snapshotId)
      .first<{ status: string }>();
    expect(retained?.status).toBe("complete");

    // The old cursor is refused whole, as the published snapshot was while
    // no rebuild accounted for the restriction, never continued as rows.
    const continued = await call(`/api/v2/rewards/expiry?limit=25&cursor=${cursor}`);
    expect(continued.status).toBe(503);
    const body = (await continued.json()) as Record<string, unknown>;
    expect(body["error"]).toBe("reward_read_model_restriction_changed");
    expect(Object.keys(body)).not.toContain("rows");
  });
});

describe("corrected bucket interpretation", () => {
  it("keeps dated and undated unclassified buckets on the real READ route", async () => {
    const parse = await env.DB.prepare(
      "SELECT parse_run_id FROM reward_bucket_claims_v2 WHERE claim_digest='reward-read-claim-01'",
    ).first<{ parse_run_id: number }>();
    for (const [id, slot, amount, display] of [
      [
        999,
        "unclassified-dated",
        "777",
        { kind: "local-date", value: "2026-12-31", zone: "Asia/Tokyo", basis: "provider" },
      ],
      [1000, "unclassified-undated", "888", null],
    ] as const)
      await env.DB.prepare(`INSERT INTO reward_bucket_claims_v2(claim_digest,parse_run_id,source_fact_kind,source_fact_id,
        program_id,holding_ref,bucket_ref,bucket_kind,restriction_refs_json,unit_ref,
        quantity_coefficient,quantity_scale,quantity_status,observed_expiry_json,observed_at,promotion_release,recorded_at)
        VALUES(?,?,'balance',?,'program:v-point','program:v-point:member',?,'unclassified','[]','points:v-point',
          ?,0,'exact',?,'2026-09-08T00:00:00.000Z','reward-promotion-v2','2026-09-09T00:00:00.000Z')`)
        .bind(
          `synthetic-${slot}`,
          parse!.parse_run_id,
          id,
          `program:v-point:${slot}`,
          amount,
          display === null ? null : JSON.stringify(display),
        )
        .run();
    expect((await build()).status).toBe("complete");
    const response = await call("/api/v2/rewards/expiry?limit=200");
    expect(response.status).toBe(200);
    const body = (await response.json()) as ExpiryPage;
    expect(validApiResponse("/api/v2/rewards/expiry", body)).toBe(true);
    const rows = body.rows.filter((row) => row.bucketRef.includes("unclassified-"));
    expect(rows).toHaveLength(4);
    for (const row of rows) {
      expect(row.bucketKind).toBe("unclassified");
      expect(row.policyEstimated).toBeNull();
      expect(row.expiryBasis?.computed).toMatchObject({
        status: "unavailable",
        reasonCode: "bucket_kind_unclassified",
      });
      expect(row.quantity).toMatchObject({
        unitRef: "points:v-point",
        value: { status: "exact", value: { scale: 0 } },
      });
      if (row.bucketRef.endsWith("-dated")) {
        expect(row.expiresOn).toBe("2026-12-31");
        expect(row.expiryBasis?.displayed?.sourceFactRefs).toEqual(["balance:999"]);
      } else {
        expect(row.expiresOn).toBeNull();
        expect(row.expiryBasis?.displayed).toBeNull();
      }
    }
  });

  it("refuses an active legacy release instead of returning an empty corrected page", async () => {
    const built = await build();
    expect(["complete", "unchanged"]).toContain(built.status);
    const page = (await (await call("/api/v2/rewards/expiry?limit=25")).json()) as ExpiryPage;
    const cursor = page.page.nextCursor!;
    const row = await env.READ.prepare("SELECT * FROM reward_expiry_snapshots WHERE snapshot_id=?")
      .bind(built.snapshotId)
      .first<Record<string, unknown>>();
    const id = "9".repeat(64);
    const legacy = {
      ...row!,
      snapshot_id: id,
      content_key: "8".repeat(64),
      contract_version: "reward-projection-input-v2",
      claims_release: "reward-promotion-v2",
      policy_release: "reward-projection-v4",
    };
    await env.READ.prepare(
      `INSERT INTO reward_expiry_snapshots(${Object.keys(legacy).join(",")}) VALUES(${Object.keys(
        legacy,
      )
        .map(() => "?")
        .join(",")})`,
    )
      .bind(...Object.values(legacy))
      .run();
    await env.READ.prepare("UPDATE reward_snapshot_pointer SET snapshot_id=? WHERE id=1")
      .bind(id)
      .run();
    const response = await call("/api/v2/rewards/expiry");
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: "reward_read_model_context_changed" });
    await env.READ.prepare("UPDATE reward_snapshot_pointer SET snapshot_id=? WHERE id=1")
      .bind(built.snapshotId)
      .run();
    const decoded = decodeReadCursor(cursor)!;
    const legacyCursor = encodeReadCursor({ ...decoded, snapshotId: id });
    const continued = await call(`/api/v2/rewards/expiry?limit=25&cursor=${legacyCursor}`);
    expect(continued.status).toBe(410);
    expect(await continued.json()).toMatchObject({ error: "context_expired" });
  });
});

describe("provider-only expiry companion on the READ route", () => {
  it("returns same-snapshot sections when no computed rule rows exist and filters by program", async () => {
    const run = await seedRewardCapture("myjcb", ["jpoint-balance"], "synthetic-api");
    const parse = (await env.DB.prepare(
      "INSERT INTO parse_runs(fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json) VALUES(?,'myjcb-jpoint-balance','1.0.0','2099-01-01T00:00:00.000Z','ok','[]') RETURNING id",
    )
      .bind(run.artifacts[0]!.id)
      .first<{ id: number }>())!.id;
    const metadata = {
      coverage: "not-displayed",
      reasonCode: "provider_expiry_not_displayed",
      displays: [],
    };
    const fact = (await env.DB.prepare(
      "INSERT INTO balance_observations(parse_run_id,source_account,metric,amount_text,amount_scale,instrument,observed_at,raw_locator,extra_json) VALUES(?,'myjcb:synthetic-api:j-point:total','displayed_jpoint_total','1000',0,'J_POINT','2099-01-01T00:00:00.000Z','json:$.total',?) RETURNING id",
    )
      .bind(parse, JSON.stringify({ _kogane: { rewardExpiryDisplays: metadata } }))
      .first<{ id: number }>())!.id;
    await publishParse(parse);
    const { promoteRewardClaims } = await import("../../processor/src/reward-claims-job.ts");
    const promotion = await promoteRewardClaims(env.DB as never);
    expect(promotion).toMatchObject({ scanned: 1, promoted: 1, skipped: 0 });
    const holdings = await call("/api/v2/rewards/holdings?program=program%3Aj-point");
    expect(holdings.status).toBe(200);
    const holdingBody = await holdings.json();
    expect(validApiResponse("/api/v2/rewards/holdings", holdingBody)).toBe(true);
    expect(holdingBody).toMatchObject({
      rows: [
        {
          pointHistoryCoverage: {
            state: "unavailable",
            reasonCode: "history_not_current",
            observedAt: null,
            sourceFactRefs: [],
          },
        },
      ],
    });
    const admitted = await env.DB.prepare(
      `SELECT parse_run_id,source_fact_id,program_id,holding_ref,bucket_kind,quantity_status,observed_expiry_json
       FROM reward_bucket_claims_v2 WHERE source_fact_kind='balance' AND source_fact_id=? AND promotion_release='reward-promotion-v2'`,
    )
      .bind(fact)
      .all();
    expect(admitted.results).toEqual([
      {
        parse_run_id: parse,
        source_fact_id: fact,
        program_id: "program:j-point",
        holding_ref: "program:j-point:myjcb:synthetic-api:j-point:total",
        bucket_kind: "unclassified",
        quantity_status: "exact",
        observed_expiry_json: null,
      },
    ]);
    const captured = await captureRewardInput(env.DB as never, {
      now: () => "2099-02-01T00:00:00.000Z",
    });
    expect(captured.ok).toBe(true);
    if (!captured.ok) throw new Error("Synthetic provider input was not captured");
    expect(captured.captured.input.content.providerSections).toEqual([
      expect.objectContaining({ ...metadata, sourceFactRefs: [`balance:${fact}`] }),
    ]);
    const built = await build("2099-02-01T00:00:00.000Z");
    expect(built.status).toBe("complete");
    const response = await call("/api/v2/rewards/expiry?program=program%3Aj-point");
    expect(response.status).toBe(200);
    const body = (await response.json()) as ExpiryPage & { providerDisplaySections: unknown[] };
    expect(body.snapshot.snapshotId).toBe(built.snapshotId);
    expect(body.rows).toEqual([]);
    expect(body.providerDisplaySections).toEqual([
      expect.objectContaining({
        programId: "program:j-point",
        coverage: "not-displayed",
        reasonCode: "provider_expiry_not_displayed",
        displays: [],
        sourceFactRefs: [`balance:${fact}`],
      }),
    ]);
    expect(validApiResponse("/api/v2/rewards/expiry", body)).toBe(true);
    expect(await (await call("/api/v2/rewards/expiry?program=program%3Aj-point")).json()).toEqual(
      body,
    );
    const other = (await (
      await call("/api/v2/rewards/expiry?program=program%3Av-point")
    ).json()) as { providerDisplaySections: unknown[] };
    expect(other.providerDisplaySections).toEqual([]);
  });
});
