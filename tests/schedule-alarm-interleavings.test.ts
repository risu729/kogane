// Every order in which one job's alarm, the processor tick's repair of it and
// the collector it calls can meet (ADR 0039, ADR 0085), run on the shipped
// `ScheduleAlarm` and the real migrations. The explorer decides when each D1
// call answers and whether it is lost, fails or lands after its caller gave
// up, when the object stops, and when the collector answers.
import { Database } from "bun:sqlite";
import { expect, mock, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { markAbandonedOccurrences } from "../services/processor/src/schedule-store";
import { explore, World, type Fate, type Scenario, type Step } from "./support/interleavings";

mock.module("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
}));
const { ScheduleAlarm } = await import("../services/processor/src/schedule-alarm");

const migration = (name: string) =>
  readFileSync(new URL(`../packages/storage-d1/migrations/core/${name}`, import.meta.url), "utf8");
const sqlite = new Database(":memory:");
for (const name of [
  "0065_alarm_schedules.sql",
  "0075_audit_records.sql",
  "0085_schedule_dispatch_marker.sql",
])
  sqlite.exec(migration(name));

const JOB = "mizuho-bank";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** The longest a D1 call is taken to go unanswered. */
const ANSWER_LIMIT = 2 * MINUTE;
/** How long the object itself waits for its reads and claims (`TURN_LIMIT_MS`). */
const TURN_LIMIT = 30_000;
/** 06:25 in Tokyo, the job's daily time. */
const NOMINAL = Date.UTC(2026, 0, 1, 21, 25);
sqlite.exec("DROP TRIGGER maintenance_no_delete");
sqlite.exec("DELETE FROM provider_maintenance_rules");
sqlite.exec(`UPDATE collection_schedules SET next_nominal_at='${new Date(NOMINAL).toISOString()}',
  next_run_at='${new Date(NOMINAL).toISOString()}' WHERE id='${JOB}'`);

const label = (sql: string) =>
  sql.startsWith("SELECT * FROM collection_schedules")
    ? "job read"
    : sql.includes("provider_maintenance_rules")
      ? "rules read"
      : sql.startsWith("SELECT o.id")
        ? "retry read"
        : sql.startsWith("INSERT INTO collection_schedule_occurrences")
          ? "claim"
          : sql.includes("SET dispatched_at=?")
            ? "marker"
            : sql.includes("SET status='started'")
              ? "retry claim"
              : sql.includes("SET next_run_at=?")
                ? "run time"
                : sql.includes("status=CASE")
                  ? "abandonment"
                  : "result";

interface Occurrence {
  id: string;
  nominal_at: string;
  started_at: string;
  status: string;
  dispatched_at: string | null;
  attempt_ref: string | null;
  retry_claimed_at: string | null;
}
/** One call into the object, or the tick's abandonment of old attempts. */
interface Work {
  owner: string;
  kind: "alarm" | "repair" | "tick";
  /** Every answer it got and when: with its code, all that it remembers. */
  learned: unknown[];
  /** It runs in a second object beside the first one. */
  second: boolean;
  /** It ended, but a D1 call it gave up on can still answer. */
  returned: boolean;
}
/** Which call the running code belongs to, across its awaits. */
const running = new AsyncLocalStorage<Work>();
/** What some order led to, beyond the names of its steps. */
const outcomes = new Set<string>();

/** `retry`: the first occurrence was already abandoned before its collector was called. */
async function scenario(retry: boolean): Promise<Scenario> {
  sqlite.exec("BEGIN");
  const startMs = retry ? NOMINAL + 2 * HOUR : NOMINAL;
  const world = new World(sqlite, startMs);
  if (retry) {
    const [first, next] = [NOMINAL, NOMINAL + DAY].map((ms) => new Date(ms).toISOString());
    sqlite.exec(`INSERT INTO collection_schedule_occurrences
      (id,schedule_id,nominal_at,started_at,status,failure_code,dispatch_protocol,attempt_ref)
      VALUES('scheduled:${JOB}:${NOMINAL}','${JOB}','${first}','${first}','not_dispatched',
        'not_dispatched',1,'first-attempt')`);
    sqlite.exec(`UPDATE collection_schedules SET next_nominal_at='${next}',next_run_at='${next}'
      WHERE id='${JOB}'`);
  }
  world.install();
  let rows: Occurrence[] | null = null;
  const occurrences = () =>
    (rows ??= sqlite
      .query<Occurrence, []>(
        `SELECT id,nominal_at,started_at,status,dispatched_at,attempt_ref,retry_claimed_at
          FROM collection_schedule_occurrences ORDER BY nominal_at`,
      )
      .all());
  const job = () =>
    sqlite
      .query<{ next_nominal_at: string; next_run_at: string }, [string]>(
        "SELECT next_nominal_at,next_run_at FROM collection_schedules WHERE id=?",
      )
      .get(JOB)!;
  const audited = () =>
    sqlite.query<{ n: number }, []>("SELECT count(*) AS n FROM audit_records").get()!.n;
  let alarm: number | null = startMs;
  let works: Work[] = [];
  let count = 0;
  /** Two objects ran at once: they share no queue, so only the next repair counts. */
  let doubled = false;
  let broken: string | null = null;
  /** Nominal times whose collector was called, and each occurrence's recorded end. */
  const contacted = new Set<number>();
  const ended = new Map<string, string>();
  let object = boot();

  const active = (kind?: Work["kind"]) =>
    works.some((work) => !work.returned && (kind === undefined || work.kind === kind));
  const collecting = () => world.calls.some((call) => call.label === "collector");
  /** The object stops: its calls never hear anything again. */
  const stop = () => {
    // The platform delivers the alarm again when its handler died, unless the
    // handler had already set the next one.
    if (active("alarm")) alarm ??= world.nowMs;
    for (const work of works) if (work.kind !== "tick") world.kill(work.owner);
    world.zombies = world.zombies.filter(
      (zombie) => zombie.label !== "collector" && !zombie.label.endsWith(" read"),
    );
    works = works.filter((work) => work.kind === "tick");
    // Only the object sets timers.
    world.timers = [];
    object = boot();
  };
  function boot(): InstanceType<typeof ScheduleAlarm> {
    const stored = new Map<string, unknown>([["job", JOB]]);
    const database = () => world.database(running.getStore()!.owner, label);
    let turn: Promise<unknown> = Promise.resolve();
    return new ScheduleAlarm(
      {
        storage: {
          get: async (key: string) => stored.get(key),
          put: async (key: string, value: unknown) => void stored.set(key, value),
          getAlarm: async () => alarm,
          setAlarm: async (value: number) => void (alarm = value),
          deleteAlarm: async () => void (alarm = null),
        },
        // As the platform does: one at a time, and a callback that throws
        // resets the object with everything it was doing.
        blockConcurrencyWhile: (action: () => Promise<unknown>) => {
          const next = turn.then(action);
          turn = next.catch(() => {
            if (collecting()) broken = "a failed D1 call stopped a running collection";
            stop();
            return new Promise(() => undefined);
          });
          return next;
        },
      } as never,
      {
        DB: {
          prepare: (sql: string) => database().prepare(sql),
          batch: (statements: D1PreparedStatement[]) => database().batch(statements),
        },
        SCHEDULE_MIZUHO: {
          runScheduled: (_cron: string, nominal: number) => {
            rows = null;
            const row = occurrences().find((entry) => Date.parse(entry.nominal_at) === nominal);
            if (contacted.has(nominal)) broken = "an occurrence called its collector twice";
            else if (row?.status !== "started" || row.dispatched_at === null)
              broken = "a collector was called without its marker";
            contacted.add(nominal);
            return world.event(running.getStore()!.owner, "collector", () => ({
              status: "completed",
              runIds: ["synthetic-run"],
              failureCode: null,
            }));
          },
        },
      } as never,
    );
  }

  const start = (kind: Work["kind"], action: () => Promise<unknown>, second = false) => {
    const work: Work = {
      owner: `${kind} ${++count}`,
      kind,
      learned: [world.nowMs],
      second,
      returned: false,
    };
    works.push(work);
    const done = (failed: boolean) => {
      if (!works.includes(work)) return;
      work.returned = true;
      if (kind === "alarm" && failed) alarm ??= world.nowMs;
      if (kind === "repair" && !failed && !active() && !doubled) {
        // A minute later when the alarm itself retries a failed write.
        const due = Math.max(Date.parse(job().next_nominal_at), world.nowMs + MINUTE);
        if (alarm === null || alarm > due) broken = "a repaired job would run late";
      }
      if (!active()) doubled = false;
    };
    return world.as(work.owner, () =>
      running.run(work, () => {
        action().then(
          () => done(false),
          () => done(true),
        );
      }),
    );
  };
  /** The rules never change here, so when they are read cannot matter. */
  const settleRules = async () => {
    for (;;) {
      const call = world.calls.find((entry) => entry.label === "rules read");
      if (!call) return;
      await world.settle(call, "ok");
    }
  };
  /** What must hold after every event. */
  const check = () => {
    const current = occurrences();
    for (const row of current) {
      const reached = contacted.has(Date.parse(row.nominal_at));
      if (row.status === "not_dispatched" && reached)
        broken = "a contacted provider is recorded as not contacted";
      if (row.status === "completed" && !reached) broken = "a run that never was is completed";
      const end = ended.get(row.id);
      if (end !== undefined && end !== row.status) broken = "a recorded end changed";
      if (["completed", "uncertain", "failed"].includes(row.status)) ended.set(row.id, row.status);
      outcomes.add(`${row.status}${row.retry_claimed_at ? " after its retry" : ""}`);
    }
    if (audited() + Number(retry) !== current.length)
      broken = "a claim without exactly one audit record";
    const waiting = works.filter((work) => work.kind !== "tick" && !work.returned);
    const pending = world.calls.filter((call) => waiting.some((work) => work.owner === call.owner));
    if (waiting.length > 0 && pending.length === 0)
      broken = "a call into the object waits for nothing";
    for (const call of pending)
      if (
        !["marker", "collector", "result"].includes(call.label) &&
        !world.timers.some((timer) => timer.dueMs <= call.sentMs + TURN_LIMIT)
      )
        broken = "a call into the object waits for D1 without limit";
    if (!active() && alarm === null) broken = "an enabled job has no alarm";
  };
  const step = (name: string, run: () => Promise<void> | void, fault = false): Step => ({
    name,
    fault,
    run: async () => {
      await run();
      await settleRules();
      rows = null;
      works = works.filter(
        (work) => !work.returned || world.calls.some((call) => call.owner === work.owner),
      );
      check();
    },
  });
  /** What the rest of a call still uses: near its end, only what it will write. */
  const remembered = (work: Work) => {
    const call = world.calls.find((entry) => entry.owner === work.owner);
    if (call?.label === "marker") return (call.binds as unknown[]).slice(1);
    if (call?.label === "result") return call.binds;
    if (call?.label === "run time" || call?.label === "abandonment") return call.binds;
    return work.learned;
  };
  const abandonable = () =>
    occurrences()
      .filter((row) => row.status === "started")
      .map((row) => Date.parse(row.retry_claimed_at ?? row.started_at) + HOUR + 1);
  return {
    steps() {
      const steps: Step[] = [];
      if (alarm !== null && alarm <= world.nowMs && !active("alarm"))
        steps.push(
          step("alarm fires", () => {
            alarm = null;
            return start("alarm", () => object.alarm());
          }),
        );
      // The platform delivers an alarm at least once: here to a second object
      // while the first one, which it lost sight of, still runs.
      if (active("alarm") && !doubled)
        steps.push(
          step(
            "alarm fires twice",
            () => {
              doubled = true;
              return start("alarm", () => boot().alarm(), true);
            },
            true,
          ),
        );
      // The tick repairs every job every five minutes. A repair of an idle job
      // whose reservation is right and that has nothing to retry changes nothing.
      if (
        !active("repair") &&
        (active("alarm") ||
          alarm === null ||
          alarm > Date.parse(job().next_nominal_at) ||
          occurrences().some((row) => row.status === "not_dispatched" && !row.retry_claimed_at))
      )
        steps.push(step("repair starts", () => start("repair", () => object.reconcile(JOB))));
      if (!active("tick") && abandonable().some((ms) => ms <= world.nowMs))
        steps.push(
          step("tick starts", () =>
            start("tick", () =>
              markAbandonedOccurrences(
                world.database(running.getStore()!.owner, label),
                new Date(world.nowMs - HOUR).toISOString(),
              ),
            ),
          ),
        );
      if (active("alarm") || active("repair")) steps.push(step("object stops", stop, true));
      for (const call of world.calls)
        for (const fate of ["ok", "lost", "late"] as Fate[]) {
          // Only a write can land after its caller gave up. An answer that only
          // takes long is "time passes without an answer" below.
          if (fate === "late" && (call.label.endsWith(" read") || call.label === "collector"))
            continue;
          steps.push(
            step(
              `${call.owner.split(" ")[0]} ${call.label} ${fate}`,
              async () => {
                const work = works.find((entry) => entry.owner === call.owner)!;
                const execute = call.execute;
                call.execute = () => {
                  const value = execute();
                  work.learned.push(value);
                  return value;
                };
                if (call.label === "marker") work.learned = (call.binds as unknown[]).slice(1);
                else work.learned.push(world.nowMs);
                work.learned.push(call.label, fate);
                await world.settle(call, fate);
              },
              fate !== "ok",
            ),
          );
        }
      for (const zombie of world.zombies)
        steps.push(
          step(`${zombie.owner.split(" ")[0]} ${zombie.label} lands late`, () => {
            world.zombies = world.zombies.filter((entry) => entry !== zombie);
            zombie.execute();
          }),
        );
      const waiting = world.calls.filter((call) => call.label !== "collector");
      const until = Math.min(
        ...[
          ...world.timers.map((timer) => timer.dueMs),
          ...(alarm === null ? [] : [alarm]),
          ...abandonable(),
        ].filter((ms) => ms > world.nowMs),
      );
      // The alarm handler is ended after 15 minutes and the tick runs every
      // five, so neither a collector call nor an old attempt is left for a day.
      const left = [
        ...world.calls.filter((call) => call.label === "collector").map((call) => call.sentMs),
        ...abandonable(),
      ];
      if (
        until <= NOMINAL + DAY &&
        !(until - Math.min(...left) > 2 * HOUR) &&
        !(until - Math.min(...waiting.map((call) => call.sentMs)) > ANSWER_LIMIT)
      )
        steps.push(
          step(
            waiting.length > 0 ? "time passes without an answer" : "time passes",
            () => world.advanceTo(until),
            waiting.length > 0,
          ),
        );
      return steps;
    },
    fingerprint() {
      const state = JSON.stringify([
        world.nowMs - NOMINAL,
        occurrences().map((row) => ({ ...row, dispatched_at: row.dispatched_at !== null })),
        job(),
        alarm,
        doubled,
        [...contacted],
        works
          .map((work) => [
            work.kind,
            work.second,
            work.returned,
            remembered(work),
            world.calls
              .filter((call) => call.owner === work.owner)
              .map((call) => [call.label, call.sentMs - NOMINAL]),
          ])
          // The tick is not in the object's queue: only the others' order matters.
          .sort((left, right) => Number(left[0] === "tick") - Number(right[0] === "tick")),
        world.timers.map((timer) => timer.dueMs - NOMINAL),
        world.zombies.map((zombie) => JSON.stringify([zombie.label, zombie.binds])).sort(),
      ]);
      // References differ by a counter only: number them by first appearance.
      const seen: string[] = [];
      return state.replace(/[0-9a-f]{8}-0000-4000-8000-\d{12}/gu, (ref) => {
        if (!seen.includes(ref)) seen.push(ref);
        return `ref${seen.indexOf(ref)}`;
      });
    },
    violation: () => broken,
    dispose() {
      World.uninstall();
      sqlite.exec("ROLLBACK");
    },
  };
}

// Two faults hold as well; one is searched here for time (ADR 0085, third
// amendment of 2026-12-24).
const CASES: [string, boolean, string[]][] = [
  [
    "an occurrence",
    false,
    [
      "object stops",
      "alarm fires twice",
      "alarm claim lost",
      "alarm claim lands late",
      "alarm marker lands late",
      "alarm retry claim ok",
      "alarm collector lost",
      "alarm result lands late",
      "repair job read lost",
      "tick abandonment ok",
      "time passes without an answer",
      "not_dispatched",
      "uncertain",
      "completed after its retry",
    ],
  ],
  [
    "a retried occurrence",
    true,
    [
      "object stops",
      "alarm fires twice",
      "alarm retry claim lost",
      "alarm retry claim lands late",
      "completed after its retry",
      "not_dispatched after its retry",
      "uncertain after its retry",
    ],
  ],
];
for (const [name, retry, reached] of CASES)
  test(`${name} calls its collector at most once, up to one fault`, async () => {
    outcomes.clear();
    const found = await explore(() => scenario(retry), {
      faults: 1,
      states: 60_000,
      stopAtViolation: true,
    });
    expect([...found.violations]).toEqual([]);
    expect(reached.filter((step) => !found.taken.has(step) && !outcomes.has(step))).toEqual([]);
  }, 60_000);
