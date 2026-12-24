// Every order in which overlapping processor ticks can execute one accepted
// operation (ADR 0048, ADR 0085), run on the shipped `dispatchOperations` and
// the real migrations. The explorer decides when each D1 call answers and
// whether it is lost, fails or lands after its caller gave up, when a tick
// stops, and when the collector answers or is lost.
import { expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import type { OperationConnection } from "../packages/collection/src/operation-rpc";
import { fullCoreDatabase } from "../packages/storage-d1/test/sqlite";
import { dispatchOperations } from "../services/processor/src/operations/dispatch";
import { explore, World, type Fate, type Scenario, type Step } from "./support/interleavings";

const sqlite = fullCoreDatabase();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** The longest a D1 call is taken to go unanswered. */
const ANSWER_LIMIT = 2 * MINUTE;
const ACCEPTED = Date.UTC(2026, 0, 1);
const SOURCE = "kogane-synthetic";
const OPERATION = `op_${"0".repeat(64)}`;

/** Reads that meet no write of these ticks: when they run cannot matter. */
const COMMUTING = ["rules read", "target read", "kind read", "trail read"];
const label = (sql: string) => {
  const names: [string, string][] = [
    ["provider_maintenance_rules", "rules read"],
    ["SELECT 1 AS held", "lease read"],
    ["WHERE dispatch_state='dispatch_pending'", "queue read"],
    ["SELECT target_ref", "target read"],
    ["SELECT kind", "kind read"],
    ["ORDER BY started_at", "old starts read"],
    ["ORDER BY next_check_at_ms", "due read"],
    ["SET state='started'", "claim"],
    ["waits=waits+1", "wait"],
    ["DO UPDATE SET state=excluded.state,\n          reason_code", "decline"],
    ["SET dispatch_state=?2", "queue write"],
    ["SET state='uncertain'", "abandonment"],
    ["SET state='collected'", "outcome"],
    ["SET state='refreshed'", "outcome"],
    ["SET state=?2", "outcome"],
    ["INTO ops_request_stages", "stage write"],
    ["SET next_check_at_ms", "check write"],
    ["FROM ops_collector_dispatches WHERE operation_id", "state read"],
  ];
  const name = names.find(([part]) => sql.includes(part))?.[1];
  if (name) return name;
  if (/^\s*SELECT/u.test(sql)) return "trail read";
  throw new Error(`unnamed_statement: ${sql}`);
};

interface Tick {
  owner: string;
  /** Every answer it got and when: with its code, all that it remembers. */
  learned: unknown[];
}
const running = new AsyncLocalStorage<Tick>();
const outcomes = new Set<string>();

async function scenario(action: OperationConnection["action"], held: boolean): Promise<Scenario> {
  sqlite.exec("BEGIN");
  const world = new World(sqlite, ACCEPTED);
  world.install();
  const accepted = new Date(ACCEPTED).toISOString();
  sqlite.exec(`INSERT INTO sources(id,provider,display_name)
    VALUES('${SOURCE}','Synthetic','Synthetic source') ON CONFLICT DO NOTHING`);
  sqlite
    .query(
      `INSERT INTO ops_requests VALUES(?1,?2,'operator','key-1','${"0".repeat(64)}','${SOURCE}',
        '{}','accepted','dispatch_pending',0,0,NULL,NULL,?3,?3)`,
    )
    .run(OPERATION, action === "collect" ? "collection" : "session-refresh", accepted);
  if (held)
    sqlite.exec(`INSERT INTO collection_execution_leases(source,lease_ref,started_at)
      VALUES('${SOURCE}','other','${accepted}')`);
  const request = () =>
    sqlite
      .query<{ status: string; dispatch_state: string; available_at_ms: number }, []>(
        "SELECT status,dispatch_state,available_at_ms,failure_code FROM ops_requests",
      )
      .get()!;
  const dispatch = () =>
    sqlite
      .query<{ state: string; started_at: string | null }, []>(
        "SELECT state,reason_code,starts,started_at,next_check_at_ms FROM ops_collector_dispatches",
      )
      .get();
  let ticks: Tick[] = [];
  let count = 0;
  let calls = 0;
  let broken: string | null = null;

  const env = {
    OPS_DISPATCH_ENABLED: "true",
    DB: {
      prepare: (sql: string) => world.database(running.getStore()!.owner, label).prepare(sql),
      batch: (statements: D1PreparedStatement[]) =>
        world.database(running.getStore()!.owner, label).batch(statements),
    },
  };
  const connection: OperationConnection = {
    connectionId: "synthetic",
    workspace: "collector-synthetic",
    source: SOURCE as OperationConnection["source"],
    terminalSource: SOURCE,
    action,
    cron: "0 0 * * *",
  };
  const collector = {
    runOperation: () => {
      calls += 1;
      if (calls > 1) broken = "one operation called its collector twice";
      if (dispatch()?.state !== "started") broken = "a collector was called without its claim";
      return world.event(running.getStore()!.owner, "collector", () => ({
        status: "completed",
        runIds: action === "collect" ? ["synthetic-run"] : [],
        failureCode: null,
      }));
    },
  };
  const start = () => {
    const tick: Tick = { owner: `tick ${++count}`, learned: [world.nowMs] };
    ticks.push(tick);
    const done = () => {
      ticks = ticks.filter((entry) => entry !== tick);
    };
    return world.as(tick.owner, () =>
      running.run(tick, () => {
        dispatchOperations(env as never, {
          connections: [connection],
          collectors: () => collector,
        }).then(done, done);
      }),
    );
  };
  const settleCommuting = async () => {
    for (;;) {
      const call = world.calls.find((entry) => COMMUTING.includes(entry.label));
      if (!call) return;
      await world.settle(call, "ok");
    }
  };
  const check = () => {
    const { status, dispatch_state: queued } = request();
    const state = dispatch()?.state ?? "none";
    outcomes.add(state);
    const over = ["completed", "failed", "blocked"].includes(status);
    if (["collected", "refreshed"].includes(state) && ["failed", "blocked"].includes(status))
      broken = "a collected operation is recorded as failed";
    if (["failed", "uncertain"].includes(state) && status !== "failed")
      broken = "a failed operation is not recorded as failed";
    if (["none", "waiting", "started"].includes(state) && over)
      broken = "an operation ended before its execution did";
    if (ticks.length === 0 && ["none", "waiting", "expired"].includes(state) && !over)
      if (queued !== "dispatch_pending") broken = "a waiting operation left the queue";
  };
  const step = (name: string, run: () => Promise<void> | void, fault = false): Step => ({
    name,
    fault,
    run: async () => {
      await run();
      await settleCommuting();
      check();
    },
  });
  const abandonableAt = () => {
    const row = dispatch();
    return row?.state === "started" ? Date.parse(row.started_at!) + HOUR + 1 : Infinity;
  };
  const queuedAt = () => {
    const row = request();
    return row.dispatch_state === "dispatch_pending" ? row.available_at_ms : Infinity;
  };
  const leaseHeld = () =>
    sqlite
      .query("SELECT 1 FROM collection_execution_leases WHERE source=? AND lease_ref='other'")
      .get(SOURCE) !== null;
  return {
    steps() {
      const steps: Step[] = [];
      // Two ticks can overlap: one is delivered again while the first still runs.
      if (ticks.length < 2 && Math.min(queuedAt(), abandonableAt()) <= world.nowMs)
        steps.push(step("tick starts", start));
      if (leaseHeld())
        steps.push(
          step("the other run ends", () =>
            sqlite.exec(
              `UPDATE collection_execution_leases SET lease_ref=NULL,started_at=NULL WHERE source='${SOURCE}'`,
            ),
          ),
        );
      for (const tick of ticks)
        steps.push(
          step(
            "tick stops",
            () => {
              world.kill(tick.owner);
              world.zombies = world.zombies.filter(
                (zombie) => zombie.label !== "collector" && !zombie.label.endsWith(" read"),
              );
              ticks = ticks.filter((entry) => entry !== tick);
            },
            true,
          ),
        );
      for (const call of world.calls)
        for (const fate of ["ok", "lost", "late"] as Fate[]) {
          if (fate === "late" && (call.label.endsWith(" read") || call.label === "collector"))
            continue;
          steps.push(
            step(
              `${call.label} ${fate}`,
              async () => {
                const tick = ticks.find((entry) => entry.owner === call.owner)!;
                const execute = call.execute;
                call.execute = () => {
                  const value = execute();
                  tick.learned.push(value);
                  return value;
                };
                // Past its claim and past its last request a tick uses nothing older.
                if (["claim", "collector", "old starts read"].includes(call.label))
                  tick.learned = [];
                tick.learned.push(call.label, fate);
                await world.settle(call, fate);
              },
              fate !== "ok",
            ),
          );
        }
      for (const zombie of world.zombies)
        steps.push(
          step(`${zombie.label} lands late`, () => {
            world.zombies = world.zombies.filter((entry) => entry !== zombie);
            zombie.execute();
          }),
        );
      const waiting = world.calls.filter((call) => call.label !== "collector");
      const until = Math.min(
        ...[queuedAt(), abandonableAt(), ACCEPTED + DAY].filter((ms) => ms > world.nowMs),
      );
      if (
        until < Infinity &&
        // The other run ends within its deadline, or its lease is freed.
        !(leaseHeld() && until > ACCEPTED + 6 * MINUTE) &&
        !(until - Math.min(...waiting.map((call) => call.sentMs)) > ANSWER_LIMIT)
      )
        steps.push(step("time passes", () => world.advanceTo(until)));
      return steps;
    },
    fingerprint: () =>
      JSON.stringify([
        world.nowMs - ACCEPTED,
        request(),
        dispatch(),
        calls,
        sqlite.query("SELECT lease_ref FROM collection_execution_leases").all(),
        ticks
          .map((tick) =>
            JSON.stringify([
              tick.learned,
              world.calls
                .filter((call) => call.owner === tick.owner)
                .map((call) => [call.label, call.sentMs - ACCEPTED]),
            ]),
          )
          .sort(),
        world.zombies.map((zombie) => JSON.stringify([zombie.label, zombie.binds])).sort(),
      ]),
    violation: () => broken,
    dispose() {
      World.uninstall();
      sqlite.exec("ROLLBACK");
    },
  };
}

const FAULTS = [
  "tick stops",
  "claim lost",
  "claim lands late",
  "collector lost",
  "outcome lands late",
  "abandonment ok",
  "started",
  "uncertain",
  "expired",
];
// One order may contain up to this many stops and lost or late D1 answers.
// Two hold for a free lease and one for a held one as well; they are searched
// with fewer here for time (ADR 0085, third amendment of 2026-12-24).
const CASES: [OperationConnection["action"], boolean, number, string[]][] = [
  ["collect", false, 1, [...FAULTS, "collected"]],
  ["refresh-session", false, 1, [...FAULTS, "refreshed"]],
  ["refresh-session", true, 0, ["the other run ends", "waiting", "refreshed"]],
];
for (const [action, held, faults, reached] of CASES)
  test(`${action} with the lease ${held ? "held" : "free"}: one call at most, up to ${faults} faults`, async () => {
    outcomes.clear();
    const found = await explore(() => scenario(action, held), {
      faults,
      states: 60_000,
      stopAtViolation: true,
    });
    expect([...found.violations]).toEqual([]);
    expect(reached.filter((step) => !found.taken.has(step) && !outcomes.has(step))).toEqual([]);
  }, 60_000);
