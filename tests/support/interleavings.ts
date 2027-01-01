// A small exhaustive explorer for code that waits on timers and D1.
//
// It runs the shipped functions themselves, not a model of them. `World` gives
// them a virtual clock and a D1 whose every call is an event the explorer
// resolves: the statement runs on a real SQLite database and answers, runs and
// loses its answer, or reports a failure and runs later or never. `explore`
// then tries every order of those events, replaying the prefix each time
// because a running async function cannot be copied.
//
// Two prefixes that reach the same `fingerprint` have the same futures, so the
// second is not explored. The scenario owns that claim: its fingerprint must
// hold everything the code under test still remembers.
import type { Database } from "bun:sqlite";

/**
 * What happens to one D1 call. `lost`: the write lands, the caller sees an
 * error. `late`: the caller sees an error, the write lands afterwards or, in
 * the orders that end before it, never. `stalled`: the write lands now and its
 * answer comes later.
 */
export type Fate = "ok" | "lost" | "late" | "stalled";

interface Call {
  id: number;
  owner: string;
  label: string;
  sentMs: number;
  /** What a D1 call binds, statement by statement. */
  binds: unknown;
  stalled?: boolean;
  execute: () => unknown;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
}
interface Timer {
  id: number;
  owner: string;
  dueMs: number;
  everyMs: number | null;
  run: () => void;
}

const REAL = {
  setTimeout: globalThis.setTimeout,
  clearTimeout: globalThis.clearTimeout,
  setInterval: globalThis.setInterval,
  clearInterval: globalThis.clearInterval,
  Date: globalThis.Date,
  log: console.log,
  error: console.error,
  randomUUID: crypto.randomUUID,
};

/** Lets every promise chain that can run without a timer or a D1 answer run. */
async function drain(): Promise<void> {
  for (let turn = 0; turn < 24; turn += 1) await Promise.resolve();
}

export class World {
  nowMs: number;
  calls: Call[] = [];
  timers: Timer[] = [];
  /** Writes whose caller already saw an error and which have not landed yet. */
  zombies: { label: string; owner: string; binds: unknown; execute: () => unknown }[] = [];
  /** Isolates that stopped: their timers and answers are gone. */
  readonly dead = new Set<string>();
  #owner = "main";
  #ids = 0;

  constructor(
    readonly sqlite: Database,
    readonly startMs: number,
    /** How far the isolates' clock is ahead of D1's. */
    readonly aheadMs = 0,
  ) {
    this.nowMs = startMs;
  }

  /** Replaces the timers, the clock and the console until `uninstall`. */
  install(): void {
    const now = () => this.nowMs + this.aheadMs;
    const add = (run: () => void, ms: number, everyMs: number | null) => {
      const timer = {
        id: ++this.#ids,
        owner: this.#owner,
        dueMs: this.nowMs + ms,
        everyMs,
        run,
      };
      this.timers.push(timer);
      return timer.id;
    };
    const clear = (id: unknown) => {
      this.timers = this.timers.filter((timer) => timer.id !== id);
    };
    Object.assign(globalThis, {
      setTimeout: (run: () => void, ms = 0) => add(run, ms, null),
      setInterval: (run: () => void, ms = 0) => add(run, ms, ms),
      clearTimeout: clear,
      clearInterval: clear,
      Date: class extends REAL.Date {
        constructor(value?: number | string) {
          super(value ?? now());
        }
        static override now() {
          return now();
        }
      },
    });
    // The owner's name and a counter, so a reference says who made it.
    crypto.randomUUID = () => {
      const owner = [...this.#owner.slice(0, 4)]
        .map((letter) => letter.charCodeAt(0).toString(16).padStart(2, "0"))
        .join("")
        .padEnd(8, "0");
      return `${owner}-0000-4000-8000-${String(++this.#ids).padStart(12, "0")}`;
    };
    console.log = () => undefined;
    console.error = () => undefined;
  }
  static uninstall(): void {
    const { log, error, randomUUID, ...globals } = REAL;
    Object.assign(globalThis, globals);
    crypto.randomUUID = randomUUID;
    console.log = log;
    console.error = error;
  }

  /** Runs `action` so that its timers and D1 calls belong to `owner`'s isolate. */
  async as(owner: string, action: () => void): Promise<void> {
    this.#owner = owner;
    action();
    await drain();
  }

  /** The isolate stops: nothing it waits for ever arrives. Statements already sent may still run. */
  kill(owner: string): void {
    this.dead.add(owner);
    this.timers = this.timers.filter((timer) => timer.owner !== owner);
    for (const call of this.calls.filter((entry) => entry.owner === owner && !entry.stalled))
      this.zombies.push(call);
    this.calls = this.calls.filter((call) => call.owner !== owner);
  }

  async settle(call: Call, fate: Fate): Promise<void> {
    if (fate === "stalled") {
      const value = call.execute();
      Object.assign(call, { stalled: true, execute: () => value });
      return;
    }
    this.calls = this.calls.filter((entry) => entry !== call);
    if (fate === "late") this.zombies.push(call);
    let value: unknown;
    let error: unknown = fate === "ok" ? undefined : new Error(`synthetic d1 ${fate}`);
    if (fate === "ok" || fate === "lost") {
      try {
        value = call.execute();
      } catch (refused) {
        fate = "lost";
        error = refused;
      }
    }
    await this.as(call.owner, () => (fate === "ok" ? call.resolve(value) : call.reject(error)));
  }

  /** Moves the clock to `ms` and runs what is due, earliest first. */
  async advanceTo(ms: number): Promise<void> {
    for (;;) {
      const next = this.timers
        .filter((timer) => timer.dueMs <= ms)
        .sort((left, right) => left.dueMs - right.dueMs || left.id - right.id)[0];
      if (!next) break;
      this.nowMs = Math.max(this.nowMs, next.dueMs);
      if (next.everyMs === null) this.timers = this.timers.filter((timer) => timer !== next);
      else next.dueMs += next.everyMs;
      await this.as(next.owner, next.run);
    }
    this.nowMs = ms;
  }

  /** Something `owner` waits for. It happens when the explorer settles it. */
  event(
    owner: string,
    label: string,
    execute: () => unknown,
    binds: unknown = null,
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (this.dead.has(owner)) return;
      this.calls.push({
        id: ++this.#ids,
        owner,
        label,
        sentMs: this.nowMs,
        binds,
        execute,
        resolve,
        reject,
      });
    });
  }

  /** A D1 binding for `owner`. SQLite's `now` is the virtual clock. */
  database(owner: string, label: (sql: string) => string): D1Database {
    const send = (name: string, binds: unknown, execute: () => unknown) =>
      this.event(owner, name, execute, binds);
    const one = (sql: string, values: unknown[]) => {
      // Replays revisit the same instants. Use the connection's bounded cache
      // after substituting D1's clock at execution, even for a late write.
      let query = sql;
      if (sql.includes("'now'")) {
        const now = new REAL.Date(this.nowMs).toISOString().replace("T", " ").replace("Z", "");
        query = sql.replaceAll("'now'", `'${now}'`);
      }
      const statement = this.sqlite.query(query);
      // Bun keeps the previous bindings when called without arguments. Give
      // every unbound parameter SQLite's initial NULL on a fresh D1 call.
      const args =
        values.length === 0 && statement.paramsCount > 0
          ? Array<null>(statement.paramsCount).fill(null)
          : values;
      if (/^\s*SELECT/iu.test(sql))
        return { results: statement.all(...(args as never[])), meta: { changes: 0 } };
      return { results: [], meta: { changes: statement.run(...(args as never[])).changes } };
    };
    const prepare = (sql: string, values: unknown[] = []): Record<string, unknown> => ({
      sql,
      values,
      bind: (...next: unknown[]) => prepare(sql, next),
      run: () => send(label(sql), values, () => one(sql, values)),
      all: () => send(label(sql), values, () => one(sql, values)),
      first: () => send(label(sql), values, () => one(sql, values).results[0] ?? null),
    });
    return {
      prepare,
      batch: (statements: { sql: string; values: unknown[] }[]) =>
        send(
          label(statements.map((entry) => entry.sql).join(";\n")),
          statements.map((entry) => entry.values),
          () =>
            this.sqlite.transaction(() =>
              statements.map((entry) => one(entry.sql, entry.values)),
            )(),
        ),
    } as unknown as D1Database;
  }
}

export interface Step {
  name: string;
  /** Counts against the exploration's fault budget. */
  fault?: boolean;
  run: () => Promise<void>;
}
export interface Scenario {
  /** Every event possible now. Empty ends the path. */
  steps(): Step[];
  /** Everything that decides the future. */
  fingerprint(): string;
  /** A broken property's name, or null. */
  violation(): string | null;
  dispose(): void;
}
export interface Exploration {
  states: number;
  paths: number;
  /** The first (shortest) event sequence that breaks each property. */
  violations: Map<string, string[]>;
  /** How many times each step name was taken, to prove it was reachable. */
  taken: Map<string, number>;
}

/** Breadth first, so the trace kept for a violation is a shortest one. */
export async function explore(
  start: () => Promise<Scenario>,
  limits: { faults: number; states: number; stopAtViolation?: boolean },
): Promise<Exploration> {
  const seen = new Set<string>();
  const violations = new Map<string, string[]>();
  const taken = new Map<string, number>();
  let paths = 0;
  let frontier: { choices: number[]; faults: number }[] = [{ choices: [], faults: 0 }];
  while (frontier.length > 0) {
    const next: typeof frontier = [];
    for (const { choices, faults } of frontier) {
      paths += 1;
      const scenario = await start();
      try {
        const trace: string[] = [];
        for (const choice of choices) {
          const step = scenario.steps()[choice]!;
          trace.push(step.name);
          await step.run();
        }
        const last = trace.at(-1);
        if (last) taken.set(last, (taken.get(last) ?? 0) + 1);
        const broken = scenario.violation();
        if (broken !== null) {
          if (!violations.has(broken)) violations.set(broken, trace);
          if (limits.stopAtViolation) return { states: seen.size, paths, violations, taken };
          continue;
        }
        const key = `${faults}|${scenario.fingerprint()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (seen.size > limits.states) throw new Error("exploration_state_limit_exceeded");
        scenario.steps().forEach((step, index) => {
          const spent = faults + (step.fault ? 1 : 0);
          if (spent <= limits.faults) next.push({ choices: [...choices, index], faults: spent });
        });
      } finally {
        scenario.dispose();
      }
    }
    frontier = next;
  }
  return { states: seen.size, paths, violations, taken };
}
