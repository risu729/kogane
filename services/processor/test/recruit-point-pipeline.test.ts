// Start with a sealed synthetic unit. This exercises the standard Processor
// after registration without inventing a provider login or a live collector.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket.ts";
import { recruitBalancesFixture } from "../../../packages/parsers/test/recruit-point-fixture.ts";
import { resolveIdentity } from "../../../packages/identity/src/index.ts";
import { PAGE_LIMIT } from "../../../packages/read-model/src/index.ts";
import { createD1ObservationReader, d1Executor } from "../../../packages/read-model/src/d1.ts";
import { createRewardReader } from "../../../packages/read-model/src/rewards.ts";
import { coreDatabase, sqliteD1 } from "../../../packages/storage-d1/test/sqlite.ts";
import { createSqliteReadDatabase } from "../../../packages/storage-d1/test/sqlite-read-database.ts";
import { identitySweep } from "../src/identity-store.ts";
import { promoteRewardClaims, rewardPromotionPending } from "../src/reward-claims-job.ts";
import { captureRewardInput } from "../src/reward-read-projection.ts";
import { sweep } from "../src/worker.ts";
import { seedUnitRun } from "./harness.ts";

// Both databases include the production migrations. Keep the entire replay
// local so the three snapshots do not depend on a proxy process or network.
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

async function seed(id: number, payload: unknown, runOutcome: "success" | "partial" = "success") {
  await seedUnitRun(env, {
    id,
    source: "recruit-point",
    dataset: "balances",
    runOutcome,
    fetchedAtMs: Date.UTC(2099, 6, id),
    units: [
      {
        id,
        key: "balances",
        outcome: "success",
        artifacts: [{ id, key: "balances.json", payload }],
      },
    ],
  });
}

async function buckets() {
  const page = await createRewardReader(d1Executor(env.DB)).holdings({
    programId: "program:recruit-point",
    offset: 0,
  });
  if ("refused" in page) throw new Error(page.refused);
  expect(page.rows).toHaveLength(6);
  expect(page.rows.every((row) => row.holding.buckets.length === 1)).toBe(true);
  return page.rows.map((row) => row.holding.buckets[0]!);
}

const reader = createD1ObservationReader(env.DB);
const latest = () =>
  reader.listLatestBalances({ source: "recruit-point", offset: 0, limit: PAGE_LIMIT });

beforeAll(async () => {
  await seed(1, recruitBalancesFixture());
  expect(await sweep(env)).toMatchObject({ parsed: 1, error: 0 });
  await identitySweep(env.DB, resolveIdentity, 40);
  expect(await promoteRewardClaims(env.DB)).toMatchObject({ scanned: 6, promoted: 6, skipped: 0 });
  expect(await rewardPromotionPending(env.DB)).toBe(false);
});

test("one inquiry publishes six holdings and the earliest site date never becomes a lot deadline", async () => {
  expect(await latest()).toHaveLength(6);
  const first = await buckets();
  expect(first.find((bucket) => bucket.kind === "unclassified")).toMatchObject({
    holdingRef: "program:recruit-point:member:common",
    quantity: {
      unitRef: "points:recruit-point",
      value: { status: "exact", value: { coefficient: "1000", scale: 0 } },
    },
    observedExpiry: {
      kind: "local-date",
      value: "2099-12-31",
      zone: "Asia/Tokyo",
      basis: "provider",
    },
    restrictionRefs: [],
  });
  const limited = first.filter((bucket) => bucket.kind === "restricted");
  expect(limited).toHaveLength(5);
  for (const site of limited) {
    expect(site.observedExpiry).toBeNull();
    expect(site.restrictionRefs).toEqual([
      "restriction:recruit-point:site:" + site.holdingRef.split(":").at(-1),
    ]);
  }
  const jalan = limited.find((bucket) => bucket.holdingRef.endsWith(":jalan"))!;
  const id = Number(jalan.sourceFactRefs[0]!.split(":").at(-1));
  const detail = await reader.getObservation({ kind: "balance", id });
  expect(detail?.extra).toEqual({
    _kogane: { site: "jalan", earliestExpiry: "2099-08-24", expiringPoints: null },
  });
});

test("the expiry list gets each held site's earliest day without a quantity", async () => {
  const captured = await captureRewardInput(env.DB, { now: () => "2099-08-01T00:00:00.000Z" });
  if (!captured.ok) throw new Error(captured.code);
  const sections = captured.captured.input.content.providerSections!;
  const display = (value: string, index: number) => [
    {
      displayRef: "earliest",
      scope: "holding-subset",
      quantity: {
        unitRef: "points:recruit-point",
        value: { status: "missing", reasonCode: "expiring_quantity_not_displayed" },
      },
      expires: { kind: "local-date", value, zone: "Asia/Tokyo", basis: "provider" },
      rawLocator: `json:$.sites[${index}].earliestExpiry`,
    },
  ];
  // The two sites with zero points hold nothing that could expire.
  expect(
    Object.fromEntries(
      sections.map((section) => [section.holdingRef.split(":").at(-1), section.displays]),
    ) as unknown,
  ).toEqual({
    jalan: display("2099-08-24", 0),
    "hot-pepper-gourmet": display("2099-08-31", 1),
    oisix: display("2099-10-01", 3),
  });
  expect(sections.every((section) => section.coverage === "observed")).toBe(true);
});

test("a missing zero or partial run does not clear or replace the last published balances", async () => {
  const current = await latest();
  const first = await buckets();
  // A missing explicit zero would leave the same subtotal. It still invalidates
  // this whole view. A clean unit within a partial run cannot replace it either.
  const next = recruitBalancesFixture();
  next.common.points = "1,001";
  next.total.points = "1,381";
  await seed(2, { ...next, sites: next.sites.slice(0, 4) });
  await seed(3, next, "partial");
  const result = await sweep(env);
  expect(result.error).toBeGreaterThan(0);
  expect(result.parsed).toBe(0);
  expect(await latest()).toEqual(current);
  expect((await promoteRewardClaims(env.DB)).promoted).toBe(0);
  expect(await buckets()).toEqual(first);
});

test("a complete update replaces each site once even in a different order", async () => {
  const jalan = (await buckets()).find((bucket) => bucket.holdingRef.endsWith(":jalan"))!;
  const next = recruitBalancesFixture();
  next.common.points = "1,001";
  next.total.points = "1,381";
  next.sites.reverse();
  await seed(4, next);
  expect(await sweep(env)).toMatchObject({ parsed: 1 });
  await identitySweep(env.DB, resolveIdentity, 40);
  expect((await promoteRewardClaims(env.DB)).promoted).toBe(6);
  const updated = await buckets();
  expect(updated.find((bucket) => bucket.kind === "unclassified")?.quantity.value).toMatchObject({
    status: "exact",
    value: { coefficient: "1001", scale: 0 },
  });
  expect(updated.find((bucket) => bucket.holdingRef === jalan.holdingRef)?.quantity).toEqual(
    jalan.quantity,
  );
  expect((await latest()).length).toBe(6);
  expect((await promoteRewardClaims(env.DB)).promoted).toBe(0);
  expect(
    await env.DB.prepare(
      "SELECT count(*) AS n FROM reward_bucket_claims_v2 WHERE program_id='program:recruit-point'",
    ).first<number>("n"),
  ).toBe(12);
});
