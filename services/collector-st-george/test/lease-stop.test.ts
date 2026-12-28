// ADR 0085: a run that loses its lease ends its container at once. Its
// coordinator lives on in a Durable Object, so nothing else would stop the
// browser before the container's own time limit.
import { expect, mock, spyOn, test } from "bun:test";
import { CONTAINER_RUN_HEADER } from "../../../packages/collection/src/container-run";
import {
  FakeContainer,
  fakeContainerState,
  leaseLostBy,
} from "../../../packages/collection/test/fake-container";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket";
import { loginBindings, vaultBindings } from "../../../packages/collection/test/login-fixture";

const calls: string[] = [];
let lose: () => void = () => undefined;
let loseAt = "";
let sent: { credential?: unknown } = {};
let drop: (error: Error) => void = () => undefined;
class Base {
  constructor(
    readonly ctx: unknown,
    readonly env: unknown,
  ) {}
}
// The whole module `managed.ts` imports, as the files of one run share mocks.
mock.module("cloudflare:workers", () => ({ DurableObject: Base, WorkerEntrypoint: Base }));
let standAsideFails = false;
let begun: unknown[] = [];
let ended: string[] = [];
mock.module("@cloudflare/containers", () => ({
  Container: FakeContainer,
  getContainer: (_binding: unknown, name: string) => ({
    beginRun: async (run: { runId: string }) => {
      calls.push("start");
      begun.push(name, run.runId);
      if (loseAt === "start") lose();
      await new Promise((resolve) => setImmediate(resolve));
    },
    fetch: async (request: Request) => {
      calls.push("fetch");
      begun.push(request.headers.get(CONTAINER_RUN_HEADER));
      sent = (await request.json()) as typeof sent;
      const answer = new Promise<Response>((_, reject) => (drop = reject));
      if (loseAt === "fetch") lose();
      return answer;
    },
    endRun: async (runId: string) => {
      calls.push("destroy");
      ended.push(runId);
      drop(new Error("synthetic connection loss"));
    },
  }),
}));
const { StGeorgeCollectionState, StGeorgeCollectorContainer } = await import("../src/worker");

const saved = {
  username: "synthetic-id",
  password: "synthetic",
  fields: { "Security number": "0" },
};
/** One alarm's collection of an object with these login bindings. */
async function trigger(database: unknown, bindings: object, stored = new Map<string, unknown>()) {
  const storage = {
    get: async (key: string) => stored.get(key),
    put: async (key: string, value: unknown) => void stored.set(key, value),
    delete: async (key: string) => stored.delete(key),
    transaction: (closure: (tx: unknown) => unknown) => closure(storage),
  };
  const env = {
    SCHEDULE_DB: database,
    DATA: new FakeR2Bucket(),
    EGRESS_MODE: "direct",
    COLLECTOR: {
      getByName: () => ({
        standAside: async () => {
          calls.push("stand-aside");
          if (standAsideFails) throw new Error("Bearer synthetic-secret");
        },
      }),
    },
    ...bindings,
  } as unknown as Env;
  const object = new StGeorgeCollectionState({ storage } as never, env);
  return (await object.fetch(new Request("https://state/trigger", { method: "POST" }))).json();
}

test.each([
  ["start", ["stand-aside", "start", "destroy", "destroy"]],
  ["fetch", ["stand-aside", "start", "fetch", "destroy", "destroy"]],
])("a lease lost during the container's %s ends the container", async (at, expected) => {
  const lease = leaseLostBy();
  const spies = [
    lease.spy,
    ...(["log", "warn", "error"] as const).map((level) =>
      spyOn(console, level).mockImplementation(() => undefined),
    ),
  ];
  calls.length = 0;
  loseAt = at;
  lose = lease.beat;
  try {
    expect(await trigger(lease.database, loginBindings(saved))).toMatchObject({
      status: "failed",
      reason: "collection-interrupted",
    });
    expect(calls).toEqual(expected);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
});

test("one container belongs to the run, and starts once the managed one stands aside", async () => {
  const lease = leaseLostBy();
  const lines: string[] = [];
  const spies = [
    lease.spy,
    ...(["log", "warn", "error"] as const).map((level) =>
      spyOn(console, level).mockImplementation((line) => void lines.push(String(line))),
    ),
  ];
  calls.length = 0;
  begun = [];
  ended = [];
  loseAt = "fetch";
  lose = lease.beat;
  try {
    const { runId } = (await trigger(lease.database, loginBindings(saved))) as { runId: string };
    expect(begun).toEqual(["st-george-collection", runId, runId]);
    expect(new Set(ended)).toEqual(new Set([runId]));
    calls.length = 0;
    standAsideFails = true;
    loseAt = "";
    // No login was sent, so a pause stays as it is.
    const pause = {
      kind: "paused",
      reason: "login-rejected",
      runId: "synthetic-run",
      since: "2026-01-01T00:00:00.000Z",
      credential: { salt: "0".repeat(32), hash: "0".repeat(64) },
    };
    const stored = new Map<string, unknown>([["state", pause]]);
    expect(await trigger(lease.database, loginBindings(saved), stored)).toMatchObject({
      status: "failed",
    });
    expect(stored.get("state")).toEqual(pause);
    expect(calls).toEqual(["stand-aside"]);
    expect(lines.join("\n")).toContain("stand-aside-failed");
    expect(lines.join("\n")).not.toContain("synthetic-secret");
  } finally {
    standAsideFails = false;
    for (const spy of spies) spy.mockRestore();
  }
});

test("the object refuses a run that another one replaced and keeps its container", async () => {
  const spies = (["log", "warn"] as const).map((level) =>
    spyOn(console, level).mockImplementation(() => undefined),
  );
  try {
    const state = fakeContainerState();
    const object = new StGeorgeCollectorContainer(state as never, {} as never);
    const request = (runId: string) =>
      object.fetch(
        new Request("http://container/collect", { headers: { [CONTAINER_RUN_HEADER]: runId } }),
      );
    await object.beginRun({ runId: "a", startedAt: "2026-01-01T00:00:01.000Z" });
    expect((await request("a")).status).toBe(200);
    await object.beginRun({ runId: "b", startedAt: "2026-01-01T00:00:02.000Z" });
    expect((await request("a")).status).toBe(409);
    expect(await object.endRun("a")).toEqual({ destroyed: false });
    expect((await request("b")).status).toBe(200);
    expect(await object.endRun("b")).toEqual({ destroyed: true });
    expect(state.container.running).toBe(false);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
});

test("the container gets the login that Recludat has saved, and no log line shows it", async () => {
  const lease = leaseLostBy();
  const lines: string[] = [];
  const spies = [
    lease.spy,
    ...(["log", "warn", "error"] as const).map((level) =>
      spyOn(console, level).mockImplementation((line) => void lines.push(String(line))),
    ),
  ];
  calls.length = 0;
  loseAt = "fetch";
  lose = lease.beat;
  try {
    await trigger(lease.database, loginBindings(saved));
    expect(sent.credential).toEqual({
      userId: "synthetic-id",
      securityNumber: "0",
      password: "synthetic",
    });
    expect(lines.join("\n")).toContain('"op":"recludat-login"');
    for (const value of ["synthetic-id", '"synthetic"', "synthetic-token"])
      expect(lines.join("\n")).not.toContain(value);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
});

test.each<[string, unknown, string]>([
  ["no saved login", { status: "none" }, "login-none"],
  [
    "a login without its security number",
    { status: "ok", logins: [{ ...saved, fields: {} }] },
    "login-missing",
  ],
])("%s ends the run before a container starts", async (_name, answer, reason) => {
  const lease = leaseLostBy();
  const spies = [
    lease.spy,
    ...(["log", "warn", "error"] as const).map((level) =>
      spyOn(console, level).mockImplementation(() => undefined),
    ),
  ];
  calls.length = 0;
  try {
    expect(await trigger(lease.database, vaultBindings(answer))).toMatchObject({
      status: "failed",
      reason,
    });
    expect(calls).toEqual([]);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
});
