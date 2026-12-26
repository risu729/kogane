import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { ManagedContainer, type ManagedContext } from "../src/managed-container";

const digest = `sha256:${"a".repeat(64)}`;
const MINUTE = 60_000;
let clock = 0;
let restore: (() => void)[] = [];
beforeEach(() => {
  clock = Date.UTC(2026, 0, 1);
  const now = spyOn(Date, "now").mockImplementation(() => clock);
  // A wait passes at once and moves the clock.
  const wait = spyOn(globalThis, "setTimeout").mockImplementation(((
    done: () => void,
    ms: number,
  ) => {
    if (ms <= 1000) {
      clock += ms;
      queueMicrotask(done);
    }
    return 0;
  }) as never);
  restore = [() => now.mockRestore(), () => wait.mockRestore()];
});
afterEach(() => {
  for (const undo of restore) undo();
});

function platform(
  options: {
    answers?: () => Response;
    exits?: boolean;
    images?: Record<string, string>;
    absent?: boolean;
  } = {},
) {
  const events: string[] = [];
  const logs: Record<string, unknown>[] = [];
  const stored = new Map<string, unknown>();
  const requests: { url: string; init?: RequestInit | undefined }[] = [];
  const state = { running: false, alarm: null as number | null, started: undefined as unknown };
  let exit: (error?: Error) => void = () => undefined;
  let relayed: () => Promise<unknown> = async () => undefined;
  const ctx: ManagedContext = {
    container: {
      get running() {
        return state.running;
      },
      images: options.images ?? { collector: `registry.invalid/a/b@${digest}` },
      start(value) {
        events.push("start");
        state.started = value;
        state.running = true;
      },
      monitor: () =>
        options.exits
          ? Promise.reject(new Error("synthetic exit"))
          : new Promise((resolve, reject) => {
              exit = (error) => (error ? reject(error) : resolve());
            }),
      async destroy() {
        events.push("destroy");
        state.running = false;
        exit(new Error("synthetic kill"));
      },
      getTcpPort: (port) => ({
        fetch: async (url, init) => {
          requests.push({ url: `${port} ${url}`, init });
          return (
            options.answers?.() ??
            Response.json({ location: "nrt01", region: "APAC", country: "private place name!" })
          );
        },
      }),
      setInactivityTimeout: async (ms) => void events.push(`inactivity ${ms}`),
      interceptOutboundHttp: async (host, binding) => {
        events.push(`relay ${host} ${binding}`);
        void relayed();
        for (let turn = 0; turn < 20; turn++) await Promise.resolve();
      },
    },
    storage: {
      get: async <T>(key: string) => stored.get(key) as T | undefined,
      put: async (key, value) => void stored.set(key, value),
      delete: async (key) => stored.delete(key),
      setAlarm: async (time) => {
        events.push("alarm");
        state.alarm = time;
      },
    },
    abort: () => undefined,
  };
  if (options.absent) delete ctx.container;
  const create = () =>
    new ManagedContainer(ctx, {
      port: 8080,
      env: { TZ: "Asia/Tokyo" },
      relayHost: "relay.internal",
      relay: (run) => `for ${run.runId}`,
      hardLimitMs: 15 * MINUTE,
      version: "version-1",
      log: (level, record) => void logs.push({ level, ...record }),
    });
  return {
    create,
    container: create(),
    events,
    logs,
    requests,
    state,
    exit: (error?: Error) => exit(error),
    onRelay: (action: () => Promise<unknown>) => void (relayed = action),
  };
}
const run = (runId: string, second = 0) => ({
  runId,
  startedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString(),
});

test("a start sets its limit and its only way out first, and says where it runs", async () => {
  const { container, events, state, logs } = platform();
  const started = await container.beginRun(run("a"));
  expect(events).toEqual(["alarm", "relay relay.internal for a", "start", "inactivity 60000"]);
  expect(state.started).toEqual({
    image: `registry.invalid/a/b@${digest}`,
    instance: "basic",
    enableInternet: false,
    env: { TZ: "Asia/Tokyo" },
  });
  expect(state.alarm).toBe(Date.UTC(2026, 0, 1, 0, 15));
  // A value that is not a location code never reaches a log line.
  expect(started).toEqual({
    startMs: 0,
    image: digest,
    location: "nrt01",
    region: "APAC",
    country: null,
  });
  expect(logs).toEqual([
    { level: "log", phase: "started", runId: "a", version: "version-1", ...started },
  ]);
});

test("a start waits for the server, and gives up on one that exited or never answers", async () => {
  let refusals = 3;
  const slow = platform({
    answers: () => {
      if (refusals-- > 0) throw new Error("synthetic connection refused");
      return Response.json({});
    },
  });
  expect((await slow.container.beginRun(run("a"))).startMs).toBe(600);
  const silent = platform({ answers: () => new Response(null, { status: 503 }) });
  const began = clock;
  await expect(silent.container.beginRun(run("a"))).rejects.toThrow("container_not_ready");
  expect(clock - began).toBe(2 * MINUTE);
  expect(await silent.container.endRun("a")).toEqual({ destroyed: true });
  const dead = platform({ exits: true, answers: () => new Response(null, { status: 503 }) });
  await expect(dead.container.beginRun(run("a"))).rejects.toThrow("container_exited");
  const unbuilt = platform({ images: {} });
  await expect(unbuilt.container.beginRun(run("a"))).rejects.toThrow("container_image_missing");
});

test("only the run that owns the container reaches it", async () => {
  const { container, requests } = platform();
  await container.beginRun(run("a"));
  requests.length = 0;
  expect((await container.fetch("a", "/collect", { method: "POST" })).status).toBe(200);
  expect(requests).toEqual([{ url: "8080 http://container/collect", init: { method: "POST" } }]);
  expect((await container.fetch("b", "/collect", {})).status).toBe(409);
  await container.standAside(run("b", 1));
  expect((await container.fetch("a", "/collect", {})).status).toBe(409);
  expect(requests).toHaveLength(1);
});

test("a requested check runs once from the alarm, not beside a working container", async () => {
  const { container, state } = platform();
  const checks: string[] = [];
  const check = async (version: string) => {
    checks.push(version);
    throw new Error("synthetic interruption");
  };
  expect(await container.requestCheck("worker-1")).toBe(true);
  expect(state.alarm).toBe(clock + 1000);
  await expect(container.alarm(check)).rejects.toThrow("synthetic interruption");
  await container.alarm(check);
  expect(checks).toEqual(["worker-1"]);

  await container.beginRun(run("a"));
  const limit = state.alarm;
  expect(await container.requestCheck("worker-2")).toBe(false);
  expect(state.alarm).toBe(limit);
});

test("a collection stops the check and is never outranked by it", async () => {
  const { container, events, state } = platform();
  await container.standAside(run("collected", 5));
  const check = await container.subordinateRun();
  expect(check.startedAt).toBe(run("collected", 5).startedAt);
  await container.beginRun(check);
  // The collection took its time before the check began, and asks after it.
  await container.standAside(run("next", 6));
  expect(state.running).toBe(false);
  expect(events.at(-1)).toBe("destroy");
  await expect(container.beginRun(check)).rejects.toThrow("container_run_superseded");
});

test("a run that is superseded while it prepares starts nothing", async () => {
  const setup = platform();
  setup.onRelay(() => setup.container.standAside(run("b", 1)));
  await expect(setup.container.beginRun(run("a"))).rejects.toThrow("container_run_superseded");
  expect(setup.events).not.toContain("start");
  expect(setup.state.running).toBe(false);
});

test("an alarm that meets a new collection leaves its container alone", async () => {
  const { container, state } = platform();
  await container.beginRun(run("a"));
  const asked = spyOn(container, "subordinateRun").mockResolvedValue(run("old", -1));
  await container.alarm(async () => undefined);
  asked.mockRestore();
  expect(state.running).toBe(true);
});

test("an object without a container has nothing to stop", async () => {
  const setup = platform({ absent: true });
  await setup.container.standAside(run("a"));
  await setup.container.alarm(async () => undefined);
  await expect(setup.container.beginRun(run("b", 1))).rejects.toThrow("container_unavailable");
});

test("an exit is logged with its code only", async () => {
  const setup = platform();
  await setup.container.beginRun(run("a"));
  setup.exit(Object.assign(new Error("private text"), { exitCode: 137 }));
  await Promise.resolve();
  await Promise.resolve();
  expect(setup.logs.at(-1)).toEqual({
    level: "log",
    phase: "exited",
    runId: "a",
    outcome: "failed",
    exitCode: 137,
  });
});

test("the stored alarm stops a container its restarted object forgot", async () => {
  const { create, container, events, logs, state } = platform();
  await container.beginRun(run("a"));
  clock = state.alarm!;
  const restarted = create();
  await restarted.alarm(async () => {
    throw new Error("no check was requested");
  });
  expect(state.running).toBe(false);
  expect(events.at(-1)).toBe("destroy");
  expect(logs.at(-1)).toEqual({ level: "error", phase: "stopped-by-alarm" });
  expect((await restarted.fetch("a", "/collect", {})).status).toBe(409);
  // Nothing runs any more: a late alarm does nothing.
  const count = events.length;
  await restarted.alarm(async () => undefined);
  expect(events).toHaveLength(count);
});
