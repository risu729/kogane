// Every order in which an interrupted run and the run after it can reach the
// one container of their source (`packages/collection/src/container-run.ts`).
// The second run starts at any moment after the first was told to stop, died
// or ended, so its calls meet calls the first one sent before or after that.
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { ContainerRunOwner, endOnAbort } from "../packages/collection/src/container-run";
import { explore, World, type Scenario, type Step } from "./support/interleavings";

afterEach(() => World.uninstall());

interface Process {
  startedBy: string;
  collectingFor: string | null;
}
interface Run {
  name: string;
  started: boolean;
  outcome: string | null;
  abort: AbortController;
}
/** What the object does with the three calls a run makes. */
interface Calls {
  begin(run: { runId: string; startedAt: string }): Promise<unknown>;
  admits(runId: string): Promise<boolean>;
  end(runId: string): Promise<unknown>;
  /** For a run that collects through the source's other container. */
  standAside(run: { runId: string; startedAt: string }): Promise<unknown>;
  /** What it remembers between calls. */
  remembers(): unknown;
}
type Platform = ConstructorParameters<typeof ContainerRunOwner>[1];

const owned = (container: Platform): Calls => {
  const stored = new Map<string, unknown>();
  const owner = new ContainerRunOwner(
    {
      get: async <T>(key: string) => stored.get(key) as T | undefined,
      put: async (key, value) => void stored.set(key, value),
    },
    container,
  );
  return {
    begin: (run) => owner.begin(run),
    admits: (runId) => owner.owns(runId),
    end: (runId) => owner.end(runId),
    standAside: (run) => owner.standAside(run),
    remembers: () => [...stored.values()],
  };
};
/** What the collectors did before: any run starts, uses and destroys the shared container. */
const unowned = (container: Platform): Calls => ({
  begin: (run) => container.start(run),
  admits: async () => true,
  end: () => container.destroy(),
  standAside: async () => undefined,
  remembers: () => null,
});

const sqlite = new Database(":memory:");
/** `elsewhere`: the second run collects through the source's other container. */
async function scenario(
  calls: (container: Platform) => Calls,
  elsewhere = false,
): Promise<Scenario> {
  const world = new World(sqlite, Date.UTC(2026, 0, 1));
  world.install();
  let process: Process | null = null;
  /** Whose call the object is working on, across its awaits. */
  const caller = new AsyncLocalStorage<string>();
  let broken: string | null = null;
  let collectingElsewhere = false;
  const stop = (by: string) => {
    if (process && process.startedBy === "B" && by === "A") broken = "A destroyed B's container";
    process = null;
  };
  let begins = 0;
  const object = calls({
    running: () => process !== null,
    reset: () => undefined,
    destroy: () => {
      const by = caller.getStore()!;
      return world.event("object", `${by} destroy`, () => stop(by)) as Promise<void>;
    },
    start: () => {
      const by = caller.getStore()!;
      return world.event("object", `${by} start`, () => {
        // The library attaches to a container that already runs.
        process ??= { startedBy: by, collectingFor: null };
      }) as Promise<void>;
    },
  });
  const runs: Run[] = ["A", "B"].map((name) => ({
    name,
    started: false,
    outcome: null,
    abort: new AbortController(),
  }));
  /** Calls that arrived at the object and that it has not finished. */
  const working: string[] = [];
  /** A call to the object: it arrives later, and answers nobody once its caller died. */
  const rpc = <T>(run: Run, name: string, action: () => Promise<T>) =>
    new Promise<T>((resolve, reject) => {
      const answer = (deliver: () => void) => {
        if (!world.dead.has(run.name)) deliver();
      };
      world
        .event("object", `${run.name} ${name} arrives`, () => undefined)
        .then(() => {
          working.push(`${run.name} ${name}`);
          return caller.run(run.name, action);
        })
        .finally(() => working.splice(working.indexOf(`${run.name} ${name}`), 1))
        .then(
          (value) => answer(() => resolve(value)),
          (error: unknown) => answer(() => reject(error as Error)),
        );
    });
  const collect = async (run: Run) => {
    if (!(await object.admits(run.name))) throw new Error("superseded");
    if (process === null) throw new Error("not running");
    if (process.collectingFor !== null) throw new Error("already collecting");
    if (process.startedBy !== run.name) broken = `${run.name} collected in another run's browser`;
    process.collectingFor = run.name;
    const mine = process;
    await world.event("object", `${run.name} collected`, () => {
      if (process !== mine) throw new Error("connection lost");
      mine.collectingFor = null;
    });
  };
  // The part of `runCollection` the collectors share.
  const start = (run: Run) => {
    run.started = true;
    const end = () => rpc(run, "end", () => object.end(run.name));
    const startedAt = new Date(world.nowMs + ++begins).toISOString();
    endOnAbort(run.abort.signal, end);
    return (async () => {
      try {
        if (elsewhere && run.name === "B") {
          await rpc(run, "stand-aside", () => object.standAside({ runId: "B", startedAt }));
          collectingElsewhere = true;
          return "collected";
        }
        await rpc(run, "begin", () => object.begin({ runId: run.name, startedAt }));
        await rpc(run, "collect", () => collect(run));
        return "collected";
      } finally {
        await end().catch(() => undefined);
      }
    })().then(
      (value) => (run.outcome = value),
      (error: Error) => (run.outcome = error.message),
    );
  };
  const [first, second] = runs as [Run, Run];
  const quiet = () => world.calls.length === 0;
  return {
    steps() {
      const steps: Step[] = [];
      if (!first.started)
        return [{ name: "A starts", run: () => world.as("A", () => void start(first)) }];
      const stopped = first.outcome !== null || first.abort.signal.aborted || world.dead.has("A");
      if (!stopped) {
        steps.push({ name: "A aborted", run: () => world.as("A", () => first.abort.abort()) });
        steps.push({ name: "A dies", run: async () => world.kill("A") });
      }
      if (stopped && !second.started)
        steps.push({ name: "B starts", run: () => world.as("B", () => void start(second)) });
      for (const call of world.calls) {
        // One caller's calls arrive in the order it sent them.
        const caller = call.label.slice(0, 1);
        const arrival = (entry: { label: string }) =>
          entry.label.startsWith(caller) && entry.label.endsWith("arrives");
        if (arrival(call) && world.calls.find(arrival) !== call) continue;
        steps.push({ name: call.label, run: () => world.settle(call, "ok") });
      }
      return steps;
    },
    fingerprint: () =>
      JSON.stringify([
        process,
        runs.map((run) => [run.started, run.outcome, run.abort.signal.aborted]),
        [...world.dead],
        world.calls.map((call) => call.label),
        working,
        object.remembers(),
      ]),
    violation() {
      if (broken !== null) return broken;
      if (collectingElsewhere && process !== null) return "a browser in both containers";
      if (second.outcome !== null && second.outcome !== "collected")
        return "B failed because of what A left";
      if (quiet() && second.outcome !== null && process !== null)
        return "a container was left running";
      return null;
    },
    dispose: () => World.uninstall(),
  };
}

/** The steps that make the exploration worth running: without them it proves nothing. */
const REACHED = [
  "A aborted",
  "A dies",
  "A begin arrives",
  "A collected",
  "A end arrives",
  "A destroy",
  "B start",
  "B destroy",
  "B collected",
];

test("no order of two runs lets one touch the other's container or leave its own behind", async () => {
  const found = await explore(() => scenario(owned), { faults: 0, states: 5_000 });
  expect([...found.violations]).toEqual([]);
  expect(REACHED.filter((step) => !found.taken.has(step))).toEqual([]);
}, 20_000);

test("a run that collects elsewhere leaves no browser here, in any order", async () => {
  const found = await explore(() => scenario(owned, true), { faults: 0, states: 5_000 });
  expect([...found.violations]).toEqual([]);
  const reached = ["A start", "A begin arrives", "B stand-aside arrives", "B destroy"];
  expect(reached.filter((step) => !found.taken.has(step))).toEqual([]);
  const unguarded = await explore(() => scenario(unowned, true), { faults: 0, states: 5_000 });
  expect([...unguarded.violations.keys()]).toContain("a browser in both containers");
}, 20_000);

test("the same exploration finds what a shared container without an owner allows", async () => {
  const found = await explore(() => scenario(unowned), { faults: 0, states: 5_000 });
  expect([...found.violations.keys()].sort()).toEqual([
    "A collected in another run's browser",
    "A destroyed B's container",
    "B collected in another run's browser",
    "B failed because of what A left",
    "a container was left running",
  ]);
}, 20_000);
