// Every order in which two runs of one source, the processor's tick and the
// operator can meet on the collection lease (ADR 0085), run on the shipped
// functions and the real migrations. The explorer decides when each D1 call
// answers and whether it is lost, fails or lands after its caller gave up, and
// when an isolate stops. Two properties must hold in every order: at most one
// run contacts the provider, and no run clears a lease another run holds.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  LEASE_TIMING,
  withCollectionLease,
  type LeaseTiming,
} from "../packages/collection/src/schedule-lease";
import {
  expireStaleLeases,
  LEASE_RELEASE_SILENT_MINUTES,
  LEASE_STALE_MINUTES,
  releaseCollectionLease,
} from "../services/processor/src/schedule-store";
import { testCall } from "../services/processor/test/audit-envelope";
import { explore, World, type Fate, type Scenario, type Step } from "./support/interleavings";

const migration = (name: string) =>
  readFileSync(new URL(`../packages/storage-d1/migrations/core/${name}`, import.meta.url), "utf8");
const sqlite = new Database(":memory:");
sqlite.exec(migration("0065_alarm_schedules.sql"));
sqlite.exec(migration("0082_collection_lease_heartbeat.sql"));
sqlite.exec(migration("0075_audit_records.sql"));

const SOURCE = "mizuho-bank";
const MINUTE = 60_000;
const STALE = LEASE_STALE_MINUTES * MINUTE + 1;
const RELEASABLE = LEASE_RELEASE_SILENT_MINUTES * MINUTE + 1;
const label = (sql: string) =>
  sql.startsWith("INSERT INTO collection_execution_leases")
    ? "row"
    : sql.includes("SET lease_ref=?")
      ? "claim"
      : sql.includes("SET heartbeat_at=")
        ? "heartbeat"
        : sql.startsWith("SELECT lease_ref")
          ? "busy-read"
          : sql.startsWith("SELECT source")
            ? "stale-read"
            : sql.startsWith("SELECT 1 AS live")
              ? "live-read"
              : "release";

interface Options {
  /**
   * What stops a run that lost its lease. `worker`: its invocation ends when
   * the lease call rejects. `reset`: `forceStop` resets the Durable Object.
   * `object`: a Durable Object lives on, so its action must settle within the
   * grace period of the abort. Not all do yet (ADR 0085, open limits).
   */
  mode: "worker" | "object" | "reset";
  timing: LeaseTiming;
  /** The operator releases the lease the page shows, at any moment. */
  operator?: boolean;
  /** How far the runs' clock is ahead of D1's. */
  aheadMs?: number;
}
interface Run {
  name: string;
  started: boolean;
  alive: boolean;
  aborted: string | null;
  outcome: string | null;
  finish: (() => void) | null;
  lastBeatMs: number;
  releases: number;
}
type Row = { lease_ref: string | null; started_at: string | null; heartbeat_at: string | null };

/** What some order led to, beyond the names of its steps. */
const outcomes = new Set<string>();
async function scenario(options: Options): Promise<Scenario> {
  sqlite.exec("BEGIN");
  const world = new World(sqlite, Date.UTC(2026, 0, 1), options.aheadMs);
  world.install();
  const row = () =>
    sqlite
      .query<Row, []>("SELECT lease_ref,started_at,heartbeat_at FROM collection_execution_leases")
      .get();
  const holder = () => {
    const ref = row()?.lease_ref;
    return ref ? String.fromCharCode(Number.parseInt(ref.slice(0, 2), 16)) : null;
  };
  const runs: Run[] = ["A", "B"].map((name) => ({
    name,
    started: false,
    alive: false,
    aborted: null,
    outcome: null,
    finish: null,
    lastBeatMs: 0,
    releases: 0,
  }));
  let tick = false;
  /** Whose lease the tick and the operator set out to free. */
  const targets = new Map<string, string>();
  let operator = 0;
  let abortedMs = Infinity;
  let broken: string | null = null;
  /** Answers the reads and the row insert, which commute with every other event. */
  const settleCommuting = async () => {
    // References are never reused, so a write that names one nobody holds, and
    // nobody can still claim, changes nothing whenever it lands. The operator's
    // is kept: that its reference is compared is part of what is searched.
    const claimable = (name: string) =>
      [...world.calls, ...world.zombies].some(
        (entry) => entry.owner === name && entry.label === "claim" && !("stalled" in entry),
      );
    world.zombies = world.zombies.filter((zombie) => {
      if (zombie.label === "claim" || zombie.owner === "operator") return true;
      const target = targets.get(zombie.owner) ?? zombie.owner;
      return holder() === target || claimable(target);
    });
    for (;;) {
      const call = world.calls.find((entry) =>
        ["row", "busy-read", "live-read"].includes(entry.label),
      );
      if (!call) return;
      await world.settle(call, "ok");
    }
  };
  const start = (run: Run) =>
    world.as(run.name, () => {
      run.started = true;
      withCollectionLease(
        { SCHEDULE_DB: world.database(run.name, label) as never },
        SOURCE,
        (signal) => {
          run.alive = true;
          signal.addEventListener("abort", () => {
            run.aborted = String(signal.reason.code);
            outcomes.add(`${run.name} ${run.aborted}`);
            abortedMs = world.nowMs;
          });
          return new Promise<void>((resolve) => {
            run.finish = () => {
              run.alive = false;
              resolve();
            };
          });
        },
        {
          timing: options.timing,
          ...(options.mode === "reset" ? { forceStop: () => stop(run) } : {}),
        },
      )
        .then(
          () => (run.outcome = "ok"),
          (error: { code?: string; message: string }) =>
            (run.outcome = error.code ?? error.message),
        )
        // A plain Worker invocation ends with its call.
        .then(() => options.mode === "worker" && stop(run));
    });
  const stop = (run: Run) => {
    run.alive = false;
    world.kill(run.name);
  };
  const nextTime = () => {
    const beat = row()?.heartbeat_at;
    const silent = [STALE, ...(options.operator ? [RELEASABLE] : [])];
    return Math.min(
      ...world.timers.map((timer) => timer.dueMs),
      ...(row()?.lease_ref && beat ? silent : [])
        .map((ms) => Date.parse(beat!) + ms)
        .filter((ms) => ms > world.nowMs),
    );
  };
  /** Runs an event of `owner` and refuses it freeing a lease it must not touch. */
  const guarded = (owner: string, event: () => Promise<void> | void) => async () => {
    const before = holder();
    const beat = row()?.heartbeat_at;
    const silentMs = beat ? world.nowMs - Date.parse(beat) : Infinity;
    await event();
    await settleCommuting();
    if (before === null || holder() === before) return;
    const least = { tick: STALE, operator: RELEASABLE }[owner];
    if (least === undefined ? owner !== before : targets.get(owner) !== before)
      broken = `${least === undefined ? "a run" : `the ${owner}`} cleared another run's lease`;
    else if (least !== undefined && silentMs < least)
      broken = `the ${owner} freed a lease with a recent heartbeat`;
    else outcomes.add(`${owner} freed a lease`);
  };
  /** Nothing of this run can happen any more, however it ended. */
  const over = (run: Run) =>
    !run.alive &&
    (run.outcome !== null || world.dead.has(run.name)) &&
    ![...world.calls, ...world.zombies, ...world.timers].some((entry) => entry.owner === run.name);
  return {
    steps() {
      const steps: Step[] = [];
      for (const run of runs) {
        // Runs that have not started are alike: only the next one starts.
        if (!run.started && run === runs.find((entry) => !entry.started))
          steps.push({
            name: `${run.name} starts`,
            run: async () => {
              await start(run);
              await settleCommuting();
            },
          });
        if (run.alive)
          steps.push({
            name: `${run.name} finishes`,
            run: guarded(run.name, () => world.as(run.name, () => run.finish!())),
          });
        if (run.started && !world.dead.has(run.name) && run.outcome === null)
          steps.push({
            name: `${run.name} crashes`,
            fault: true,
            run: async () => stop(run),
          });
      }
      for (const call of world.calls)
        for (const fate of ["ok", "lost", "late", "stalled"] as Fate[]) {
          if (fate !== "ok" && (call.label === "stale-read" || call.stalled)) continue;
          // The holder counts a heartbeat from its sending and a release waits
          // for its answer: only a claim's answer means something new later.
          if (fate === "stalled" && call.label !== "claim") continue;
          steps.push({
            name: `${call.owner} ${call.label} ${call.stalled ? "answered at last" : fate}`,
            fault: fate !== "ok",
            run: guarded(call.owner, async () => {
              const run = runs.find((entry) => entry.name === call.owner);
              if (run && call.label === "claim") run.lastBeatMs = call.sentMs;
              if (run && call.label === "heartbeat" && fate === "ok" && holder() === run.name)
                run.lastBeatMs = Math.max(run.lastBeatMs, call.sentMs);
              if (run && call.label === "release") run.releases += 1;
              if (call.label === "stale-read") targets.set("tick", holder() ?? "");
              await world.settle(call, fate);
            }),
          });
        }
      for (const zombie of world.zombies)
        steps.push({
          name: `${zombie.owner} ${zombie.label} lands late`,
          run: guarded(zombie.owner, async () => {
            world.zombies = world.zombies.filter((entry) => entry !== zombie);
            zombie.execute();
          }),
        });
      const current = row();
      const silentMs = current?.heartbeat_at ? world.nowMs - Date.parse(current.heartbeat_at) : 0;
      // The operator acts on the reference the page shows, at any moment.
      if (options.operator && current?.lease_ref && operator === 0)
        steps.push({
          name: "operator releases",
          run: () =>
            world.as("operator", () => {
              operator = 1;
              targets.set("operator", holder()!);
              releaseCollectionLease(
                { DB: world.database("operator", label) } as unknown as Env,
                SOURCE,
                { leaseRef: current.lease_ref, confirmedStopped: true },
                testCall("schedules.lease.release"),
              ).then(
                () => (operator = 2),
                () => (operator = 2),
              );
            }),
        });
      // A tick that finds nothing stale only reads.
      if (!tick && current?.lease_ref && silentMs >= STALE)
        steps.push({
          name: "tick starts",
          run: () =>
            world.as("tick", () => {
              tick = true;
              void expireStaleLeases(world.database("tick", label)).then(
                () => (tick = false),
                () => (tick = false),
              );
            }),
        });
      const oldest = Math.min(
        ...world.calls.filter((call) => !call.stalled).map((call) => call.sentMs),
      );
      const until = nextTime();
      const mustSettle =
        options.mode === "object" && runs.some((run) => run.alive && run.aborted !== null);
      if (mustSettle && until > abortedMs + options.timing.graceMs) return steps;
      if (until < Infinity && !(until - oldest > options.timing.heartbeatLossMs))
        steps.push({ name: "time passes", run: () => world.advanceTo(until) });
      return steps;
    },
    fingerprint() {
      const since = (ms: number, cap: number) => Math.min(world.nowMs - ms, cap);
      const current = row();
      return JSON.stringify([
        holder(),
        current?.heartbeat_at ? since(Date.parse(current.heartbeat_at), STALE) : null,
        current === null,
        runs.map((run) =>
          over(run)
            ? "over"
            : [
                run.started,
                run.alive,
                run.aborted,
                run.outcome,
                run.outcome === null ? since(run.lastBeatMs, options.timing.heartbeatLossMs) : 0,
                run.releases,
                world.dead.has(run.name),
              ],
        ),
        world.timers.map((timer) => [timer.owner, timer.dueMs - world.nowMs, timer.everyMs]),
        world.calls.map((call) => [
          call.owner,
          call.label,
          call.stalled,
          since(call.sentMs, options.timing.heartbeatLossMs),
        ]),
        world.zombies.map((zombie) => zombie.owner + zombie.label).sort(),
        tick && targets.get("tick"),
        operator && targets.get("operator"),
        operator,
      ]);
    },
    violation() {
      if (runs.filter((run) => run.alive).length > 1)
        return "two runs contact the provider at once";
      return broken;
    },
    dispose() {
      World.uninstall();
      sqlite.exec("ROLLBACK");
    },
  };
}
/**
 * The shipped limits with fewer heartbeats in between, which only multiply the
 * orders of the same events. A run still lives through written heartbeats and
 * still meets its deadline. Time stops only at timers and at the two silence
 * limits, so a run that stops itself is ended 4.5 minutes after its last
 * heartbeat here too; in between it could take 5.5, which is why the shipped
 * interval is what the last test adds up.
 */
const COARSE: LeaseTiming = { ...LEASE_TIMING, heartbeatMs: 2 * MINUTE, deadlineMs: 5 * MINUTE };
/** `faults`: how many crashes and lost, late or stalled D1 answers one order may contain. */
const search = async (options: Omit<Options, "timing">, faults: number, timing = COARSE) => {
  outcomes.clear();
  return explore(() => scenario({ ...options, timing }), {
    faults,
    states: 60_000,
    stopAtViolation: true,
  });
};
const FAULTS = [
  "A crashes",
  "A claim lost",
  "A claim lands late",
  "A claim answered at last",
  "A heartbeat lost",
  "A heartbeat lands late",
  "A release lands late",
  "A collection_lease_lost",
  "tick freed a lease",
];
const HEALTHY = ["A heartbeat ok", "A collection_deadline_exceeded", "B claim ok", "B finishes"];

// Two faults hold for the two objects as well; they are searched with one here
// for time (ADR 0085, amendment of 2026-12-24).
const CASES: [string, Omit<Options, "timing">, number, LeaseTiming, string[]][] = [
  ["a Worker", { mode: "worker" }, 2, COARSE, FAULTS],
  ["a Durable Object that resets", { mode: "reset" }, 1, COARSE, FAULTS],
  ["a Durable Object whose action settles", { mode: "object" }, 1, COARSE, FAULTS],
  ["the operator", { mode: "worker", operator: true }, 1, COARSE, ["operator freed a lease"]],
  [
    "the operator and a clock ahead of D1's",
    { mode: "worker", operator: true, aheadMs: 500 },
    0,
    COARSE,
    [],
  ],
  ["the shipped heartbeat", { mode: "worker" }, 0, LEASE_TIMING, []],
];
for (const [name, options, faults, timing, reached] of CASES)
  test(`${name}: at most one run at the provider, up to ${faults} faults`, async () => {
    const found = await search(options, faults, timing);
    expect([...found.violations]).toEqual([]);
    expect(
      [...HEALTHY, ...reached].filter((step) => !found.taken.has(step) && !outcomes.has(step)),
    ).toEqual([]);
  }, 60_000);

test("the same exploration finds a lease that stops its run later than the tick frees it", async () => {
  const late = { ...COARSE, heartbeatLossMs: 12 * MINUTE, deadlineMs: 20 * MINUTE };
  const found = await search({ mode: "worker" }, 0, late);
  expect([...found.violations.keys()]).toEqual(["two runs contact the provider at once"]);
}, 60_000);

test("a slow answer counts from when its heartbeat was sent", async () => {
  sqlite.exec("BEGIN");
  const world = new World(sqlite, Date.UTC(2026, 0, 1));
  world.install();
  try {
    const abortedAt: number[] = [];
    const answer = async (name: string) =>
      world.settle(
        world.calls.find((call) => call.label === name)!,
        "ok",
      );
    await world.as("A", () => {
      withCollectionLease(
        { SCHEDULE_DB: world.database("A", label) as never },
        SOURCE,
        (signal) => {
          signal.addEventListener("abort", () => abortedAt.push(world.nowMs - world.startMs));
          return new Promise<void>(() => undefined);
        },
      ).catch(() => undefined);
    });
    await answer("row");
    await answer("claim");
    // Sent after one minute, answered just before the loss limit; then nothing.
    await world.advanceTo(world.startMs + 3 * MINUTE - 1);
    await answer("heartbeat");
    await world.advanceTo(world.startMs + 8 * MINUTE);
    expect(abortedAt).toEqual([4 * MINUTE]);
  } finally {
    World.uninstall();
    sqlite.exec("ROLLBACK");
  }
});

test("a run stops itself before anyone may free its lease", () => {
  const longest = LEASE_TIMING.heartbeatLossMs + LEASE_TIMING.heartbeatMs + LEASE_TIMING.graceMs;
  expect(LEASE_RELEASE_SILENT_MINUTES * MINUTE).toBeGreaterThan(longest);
  expect(LEASE_STALE_MINUTES * MINUTE).toBeGreaterThan(longest);
});
