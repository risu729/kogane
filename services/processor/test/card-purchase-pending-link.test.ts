// The pending-link rule `card-purchase-pending-link-v1` in the purchase
// recognition lane (src/card-purchase-job.ts, ADR 0002's amendment of
// 2026-12-11): a retired pending purchase is merged into the one captured
// purchase of its card with the same usage date, exact amount and folded
// merchant, only when that pair is unique on both sides among the live
// events of the card account that day, only once a recognition pass that
// started after the retirement has completed, and never against a review.
// Vpass rows produced by the deployed parser on the real CORE schema in
// Miniflare; every card, amount, merchant and token is synthetic.
import { afterEach, expect, test } from "bun:test";
import { CARD_PURCHASE_ACTOR } from "../../../packages/domain/src/card-purchase.ts";
import { PENDING_LINK_REASON } from "../../../packages/domain/src/card-purchase-pending-link.ts";
import {
  cardPurchaseSweep,
  PENDING_LINK_LIMIT,
  REVIEWED_PAIR_SQL,
  REVIEWED_ROWS_SQL,
  SAME_DAY_EVENTS_SQL,
  type CardPurchaseSweepResult,
} from "../src/card-purchase-job.ts";
import { decideProposal } from "../src/reconciliation-commands.ts";
import { disposeWorlds, world, type UsageRow, type World } from "./card-purchase-world.ts";

afterEach(disposeWorlds);

/** A pending (customized) row: two half-width spaces, as the Vpass pending display shows a merchant. */
const PENDING: UsageRow = {
  date: "26/05/03",
  merchant: "架空店舗  本店／ＮＦＣ",
  amount: "1,160",
  paymentType: "0",
};
/** The same purchase posted: one full-width space. */
const POSTED: UsageRow = {
  date: "26/05/03",
  merchant: "架空店舗　本店／ＮＦＣ",
  amount: "1,160",
  paymentType: "1",
};
const OTHER: UsageRow = {
  date: "26/05/03",
  merchant: "架空店舗C",
  amount: "700",
  paymentType: "1",
};

/** Tick clocks an hour apart: a pass is complete for the rule only after it. */
const at = (hour: number) => `2026-09-24T${String(hour).padStart(2, "0")}:00:00.000Z`;
let hour = 0;
const tick = (w: World, options: Parameters<typeof cardPurchaseSweep>[1] = {}) =>
  cardPurchaseSweep(w.db, { now: at((hour += 1)), ...options });
afterEach(() => {
  hour = 0;
});

/** Per live event: its state and the roles of the keys it holds. */
async function events(w: World) {
  return w.all<{ event_id: string; state: string; roles: string }>(
    `SELECT r.event_id,r.state,
      (SELECT group_concat(k.role,',') FROM (SELECT role FROM card_purchase_recognition_keys k
        WHERE k.event_id=r.event_id AND k.revision=r.revision ORDER BY role DESC) k) AS roles
     FROM current_economic_events r WHERE r.kind IN ('purchase','refund') ORDER BY r.event_id`,
  );
}

/** A pending row recognised, then the month's posted capture; nothing swept after it yet. */
async function pendingThenPosted(w: World, posted: readonly UsageRow[], pending = [PENDING]) {
  const first = await w.vpass({
    family: "customized",
    fetchedAt: "2026-05-10T00:00:00.000Z",
    rows: pending,
  });
  expect(await tick(w)).toMatchObject({ recognized: pending.length, linked: 0 });
  const capture = await w.vpass({
    family: "web",
    fetchedAt: "2026-06-10T00:00:00.000Z",
    rows: posted,
  });
  return { first, capture };
}

/** Every reason the rule refused a pair for, over several ticks. */
function refusals(results: readonly CardPurchaseSweepResult[]): string[] {
  return [...new Set(results.flatMap((result) => Object.keys(result.linkRefused)))].sort();
}

/** `limit` ticks, an hour apart. */
async function settle(w: World, limit = 4): Promise<CardPurchaseSweepResult[]> {
  const results: CardPurchaseSweepResult[] = [];
  for (let i = 0; i < limit; i += 1) results.push(await tick(w));
  return results;
}

test("a retired pending purchase is linked to its one posted twin once a later recognition pass completes", async () => {
  const w = await world();
  await pendingThenPosted(w, [POSTED, OTHER]);
  // The tick that retires the pending event and recognises the posted rows
  // pairs them, but no pass has started after the retirement yet.
  const flipped = await tick(w);
  expect(flipped).toMatchObject({ retired: 1, recognized: 2, linked: 0 });
  expect(flipped.linkRefused).toEqual({ recognition_pass_pending: 1 });
  // The next pass starts after the retirement; the one after it reads its end.
  const [second, third, fourth] = await settle(w, 3);
  expect(second).toMatchObject({ linked: 0, linkRefused: { recognition_pass_pending: 1 } });
  expect(third).toMatchObject({ linked: 1, conflicts: 0, failed: 0 });
  expect(fourth).toMatchObject({ linked: 0, linkRefused: {} });
  // One merged purchase (posted key first) beside the other posted purchase.
  expect((await events(w)).map((event) => `${event.state}:${event.roles}`).sort()).toEqual([
    "captured:posted",
    "captured:posted,pending",
  ]);
  // Both posted purchases stay captured once, and nothing is left unresolved.
  expect(await w.totals()).toMatchObject({ captured: "1860", authorized: "0", unresolved: 0 });
  // Recorded as the lane's rule decisions; the link names the rule.
  const decisions = await w.all<{
    subject_ref: string;
    method: string;
    actor_id: string;
    reason: string;
  }>(
    "SELECT subject_ref,method,actor_id,reason FROM decision_revisions WHERE subject_ref LIKE 'proposal:%' OR subject_ref LIKE 'rel_link_%' ORDER BY subject_ref",
  );
  expect(decisions).toHaveLength(2);
  for (const decision of decisions)
    expect(decision).toMatchObject({
      method: "rule",
      actor_id: CARD_PURCHASE_ACTOR,
      reason: PENDING_LINK_REASON,
    });
  expect(
    await w.all("SELECT kind,status FROM entity_relations WHERE kind='pending_to_posted'"),
  ).toEqual([{ kind: "pending_to_posted", status: "accepted" }]);
  // A rule decision is no review: nothing is recorded as reviewed.
  expect(await w.count("SELECT count(*) AS n FROM pending_posted_reviewed_rows")).toBe(0);
  expect(PENDING_LINK_LIMIT).toBe(20);
}, 120_000);

test("two posted purchases of one amount at one shop on one day are never linked by the rule (SC03)", async () => {
  const w = await world();
  await pendingThenPosted(w, [POSTED, POSTED]);
  const results = [await tick(w), ...(await settle(w))];
  expect(results.every((result) => result.linked === 0)).toBe(true);
  // Refused before it waits for a pass, so the pass ends clean and the gate
  // holds: later ticks read nothing.
  expect(refusals(results)).toEqual(["not_unique"]);
  expect(results.at(-1)).toMatchObject({ scanned: 0, linkRefused: {} });
  expect((await events(w)).map((event) => event.state).sort()).toEqual([
    "captured",
    "captured",
    "unknown",
  ]);
}, 120_000);

test("two pending purchases for one posted twin are never linked by the rule", async () => {
  const w = await world();
  await pendingThenPosted(w, [POSTED], [PENDING, PENDING]);
  const results = [await tick(w), ...(await settle(w))];
  expect(results.every((result) => result.linked === 0)).toBe(true);
  expect(refusals(results)).toEqual(["not_unique"]);
}, 120_000);

test("a pending purchase with another amount or merchant is left to review", async () => {
  const w = await world();
  await pendingThenPosted(w, [
    { ...POSTED, amount: "1,161" },
    { ...POSTED, merchant: "架空店舗　支店" },
  ]);
  const results = [await tick(w), ...(await settle(w))];
  expect(results.every((result) => result.linked === 0)).toBe(true);
  // Neither pair reaches the rule's read at all.
  expect(results.every((result) => Object.keys(result.linkRefused).length === 0)).toBe(true);
  expect(await w.count("SELECT count(*) AS n FROM reconciliation_proposals")).toBe(2);
}, 120_000);

test("the rule never links a pair a reviewer rejected through another capture of its rows", async () => {
  const w = await world();
  // The pending row captured twice: its event cites the first capture only.
  const { first } = await pendingThenPosted(w, [POSTED]);
  const again = await w.vpass({
    family: "customized",
    fetchedAt: "2026-05-11T00:00:00.000Z",
    rows: [PENDING],
  });
  expect(again.observations[0]).not.toBe(first.observations[0]);
  await tick(w);
  const [posted] = await w.all<{ observation_id: number }>(
    "SELECT observation_id FROM card_purchase_recognition_keys WHERE role='posted'",
  );
  // A reviewer's rejection of the old reconciliation lane's proposal, over
  // the second capture nobody's key cites.
  const decision = "dr_synthetic_review";
  const relation = "rel_synthetic_review";
  await w.db.batch([
    w.db
      .prepare(
        `INSERT INTO decision_revisions(id,subject_kind,subject_ref,revision,decision_kind,method,actor_id,operation_id,reason,evidence_refs_json,previous_revision,superseded_by,created_at)
 VALUES(?,'relation',?,1,'reject','manual','synthetic-human',NULL,'not this charge','[]',NULL,NULL,?)`,
      )
      .bind(decision, relation, at(50)),
    w.db
      .prepare(
        `INSERT INTO entity_relations(id,kind,from_ref,to_ref,valid_from,valid_to,status,decision_revision_id,evidence_refs_json,created_at)
 VALUES(?,'pending_to_posted',?,?,NULL,NULL,'rejected',?,'[]',?)`,
      )
      .bind(
        relation,
        `transaction:${again.observations[0]}`,
        `transaction:${posted!.observation_id}`,
        decision,
        at(50),
      ),
  ]);
  const [pendingEvent] = await w.all<{ event_id: string }>(
    "SELECT event_id FROM card_purchase_recognition_keys WHERE role='pending'",
  );
  const [postedEvent] = await w.all<{ event_id: string }>(
    "SELECT event_id FROM card_purchase_recognition_keys WHERE role='posted'",
  );
  const pair = [pendingEvent!.event_id, postedEvent!.event_id];
  // The observation walk does not see it; the reviewed rows do.
  expect(await w.all(REVIEWED_PAIR_SQL, ...pair)).toEqual([]);
  expect(await w.all(REVIEWED_ROWS_SQL, ...pair)).toEqual([{ id: decision }]);
  const results = await settle(w);
  expect(results.every((result) => result.linked === 0)).toBe(true);
  expect(refusals(results)).toEqual(["recognition_pass_pending", "reviewed"]);
}, 120_000);

test("a rejection decideProposal records only on the proposal is a reviewed row too", async () => {
  const w = await world();
  await pendingThenPosted(w, [POSTED]);
  await tick(w);
  const [proposal] = await w.all<{ id: string }>("SELECT id FROM reconciliation_proposals");
  const rejected = await decideProposal(w.db, {
    operationId: "synthetic-reject-1",
    actorId: "synthetic-human",
    actorVerification: "server",
    action: "reject",
    proposalId: proposal!.id,
    expectedStatus: "proposed",
    method: "manual",
    reason: "not this charge",
  });
  expect(rejected.ok).toBe(true);
  // No triple row: the observation walk cannot see this rejection.
  expect(await w.count("SELECT count(*) AS n FROM entity_relations")).toBe(0);
  expect(await w.count("SELECT count(*) AS n FROM pending_posted_reviewed_rows")).toBe(1);
  const results = await settle(w);
  expect(results.every((result) => result.linked === 0)).toBe(true);
}, 120_000);

test("refused pairs past the merge limit never keep a unique pair from being linked", async () => {
  const w = await world();
  // 21 days with two posted twins each (42 refused pairs), then one unique
  // day the stage B order puts after them. Amounts and merchants differ per
  // day, so each pending event is proposed only against its own day.
  const day = (d: number) => `26/05/${String(d).padStart(2, "0")}`;
  const row = (d: number, paymentType: string, space: string): UsageRow => ({
    date: day(d),
    merchant: `架空店舗${space}第${d}店`,
    amount: `1,${String(d).padStart(3, "0")}`,
    paymentType,
  });
  const days = Array.from({ length: PENDING_LINK_LIMIT + 1 }, (_, i) => i + 1);
  const unique = 28;
  await pendingThenPosted(
    w,
    [...days.flatMap((d) => [row(d, "1", "　"), row(d, "1", "　")]), row(unique, "1", "　")],
    [...days, unique].map((d) => row(d, "0", "  ")),
  );
  const results = [await tick(w), ...(await settle(w, 5))];
  expect(results.reduce((sum, result) => sum + result.linked, 0)).toBe(1);
  expect(results.every((result) => result.failed === 0)).toBe(true);
  expect(results[0]!.linkRefused).toEqual({
    not_unique: 2 * days.length,
    recognition_pass_pending: 1,
  });
  // Every pair was checked, so the gate closes once the unique one is linked.
  expect(results.at(-1)).toMatchObject({ scanned: 0, linkRefused: {} });
  expect(
    await w.count("SELECT count(*) AS n FROM entity_relations WHERE kind='pending_to_posted'"),
  ).toBe(1);
}, 180_000);

test("pairs past the merge limit are linked on a later tick before the gate closes", async () => {
  const w = await world();
  const day = (d: number) => `26/05/${String(d).padStart(2, "0")}`;
  const row = (d: number, paymentType: string, space: string): UsageRow => ({
    date: day(d),
    merchant: `架空店舗${space}第${d}店`,
    amount: `1,${String(d).padStart(3, "0")}`,
    paymentType,
  });
  const days = Array.from({ length: PENDING_LINK_LIMIT + 1 }, (_, i) => i + 1);
  await pendingThenPosted(
    w,
    days.map((d) => row(d, "1", "　")),
    days.map((d) => row(d, "0", "  ")),
  );
  const results = [await tick(w), ...(await settle(w, 5))];
  expect(results.map((result) => result.linked).filter((n) => n > 0)).toEqual([
    PENDING_LINK_LIMIT,
    1,
  ]);
  expect(results.every((result) => result.failed === 0 && result.linkUnchecked === 0)).toBe(true);
  expect(results.at(-1)).toMatchObject({ scanned: 0, linkRefused: {} });
  expect(await w.totals()).toMatchObject({ authorized: "0", unresolved: 0 });
}, 180_000);

test("a failed recognition batch clears the pass's start, and a clean pass records it", async () => {
  const w = await world();
  await w.vpass({ family: "customized", fetchedAt: "2026-05-10T00:00:00.000Z", rows: [PENDING] });
  const cursor = () =>
    w.all<{ cycle_started_at: string | null; completed_cycle_started_at: string | null }>(
      "SELECT cycle_started_at,completed_cycle_started_at FROM card_purchase_scan_cursor",
    );
  await w.db
    .prepare(
      "CREATE TRIGGER synthetic_refuse BEFORE INSERT ON card_purchase_recognitions BEGIN SELECT RAISE(ABORT,'synthetic'); END",
    )
    .run();
  const refused = await tick(w);
  expect(refused.failed).toBeGreaterThan(0);
  expect(await cursor()).toEqual([{ cycle_started_at: null, completed_cycle_started_at: null }]);
  await w.db.prepare("DROP TRIGGER synthetic_refuse").run();
  expect(await tick(w)).toMatchObject({ recognized: 1, failed: 0 });
  expect(await cursor()).toEqual([
    { cycle_started_at: null, completed_cycle_started_at: at(hour) },
  ]);
}, 120_000);

test("the rule's reads of one day use the usage-day index", async () => {
  const w = await world();
  const plan = await w.all<{ detail: string }>(
    `EXPLAIN QUERY PLAN ${SAME_DAY_EVENTS_SQL}`,
    "account",
    "2026-05-03",
    201,
  );
  expect(plan.map((row) => row.detail).join("\n")).toContain(
    "card_purchase_recognitions_usage_day",
  );
  const reviewed = await w.all<{ detail: string }>(
    `EXPLAIN QUERY PLAN ${REVIEWED_ROWS_SQL}`,
    "purchase_a",
    "purchase_b",
  );
  expect(reviewed.map((row) => row.detail).join("\n")).toContain(
    "pending_posted_reviewed_rows_pair",
  );
}, 60_000);
