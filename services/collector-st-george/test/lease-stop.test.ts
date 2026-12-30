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
let sent: { credential?: unknown; egress?: string; relayUrl?: string } = {};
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
let startFails = false;
let refuse = false;
let stubs = 0;
let begun: unknown[] = [];
let ended: string[] = [];
mock.module("@cloudflare/containers", () => ({
  Container: FakeContainer,
  // The container that collected before only stands aside.
  getContainer: (_binding: unknown, name: string) => ({
    standAside: async (run: object) => {
      calls.push("stand-aside");
      begun.push(name, run);
      if (standAsideFails) throw new Error("Bearer synthetic-secret");
    },
  }),
}));
const managed = (name: string, options: unknown) => {
  stubs++;
  return {
    beginRun: async (run: object) => {
      calls.push("start");
      begun.push(name, options, run);
      if (startFails) throw new Error("container_not_ready");
      if (loseAt === "start") lose();
      await new Promise((resolve) => setImmediate(resolve));
    },
    fetch: async (request: Request) => {
      calls.push("fetch");
      begun.push(request.headers.get(CONTAINER_RUN_HEADER));
      sent = (await request.json()) as typeof sent;
      if (refuse)
        return Response.json({ status: "failed", reason: "login-rejected" }, { status: 503 });
      const answer = new Promise<Response>((_, reject) => (drop = reject));
      if (loseAt === "fetch") lose();
      return answer;
    },
    endRun: async (runId: string) => {
      calls.push("destroy");
      ended.push(runId);
      drop(new Error("synthetic connection loss"));
    },
  };
};
const { COLLECTION_HOSTS, StGeorgeCollectionState, StGeorgeCollectorContainer } =
  await import("../src/worker");

const saved = {
  username: "synthetic-id",
  password: "synthetic",
  fields: { "Security number": "0" },
};
/** One alarm's collection of an object with these login bindings. */
async function trigger(database: unknown, bindings: object, stored = new Map<string, unknown>()) {
  const storage = {
    get: async (key: string) => stored.get(key),
    put: async (key: string, value: unknown) => {
      // The marker that ends a login pause: written right before the login.
      if (key === "state" && (value as { kind: string }).kind === "running") calls.push("begin");
      stored.set(key, value);
    },
    delete: async (key: string) => stored.delete(key),
    transaction: (closure: (tx: unknown) => unknown) => closure(storage),
  };
  const env = {
    SCHEDULE_DB: database,
    DATA: new FakeR2Bucket(),
    COLLECTOR: { getByName: managed },
    ...bindings,
  } as unknown as Env;
  const object = new StGeorgeCollectionState({ storage } as never, env);
  return (await object.fetch(new Request("https://state/trigger", { method: "POST" }))).json();
}

test.each([
  ["start", ["stand-aside", "begin", "start", "destroy", "destroy"]],
  ["fetch", ["stand-aside", "begin", "start", "fetch", "destroy", "destroy"]],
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

test("one container belongs to the run, and starts once the earlier one stands aside", async () => {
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
  stubs = 0;
  loseAt = "fetch";
  lose = lease.beat;
  try {
    const { runId } = (await trigger(lease.database, loginBindings(saved))) as { runId: string };
    const run = { runId, startedAt: expect.any(String) };
    expect(begun).toEqual([
      "st-george-collection",
      run,
      "st-george",
      { locationHint: "apac-ne" },
      run,
      runId,
    ]);
    expect(begun[4]).toEqual(begun[1]);
    // The run and each of its two ends take a stub of their own.
    expect(stubs).toBe(3);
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
    expect(lines.join("\n")).toContain("st-george-container-stand-aside-failed");
    expect(lines.join("\n")).not.toContain("synthetic-secret");
  } finally {
    standAsideFails = false;
    for (const spy of spies) spy.mockRestore();
  }
});

test("a login that was refused and has not changed starts no container", async () => {
  const lease = leaseLostBy();
  const spies = [
    lease.spy,
    ...(["log", "warn", "error"] as const).map((level) =>
      spyOn(console, level).mockImplementation(() => undefined),
    ),
  ];
  loseAt = "";
  refuse = true;
  try {
    // The first run is refused and leaves the pause; the second finds it.
    const stored = new Map<string, unknown>();
    await trigger(lease.database, loginBindings(saved), stored);
    expect(stored.get("state")).toMatchObject({ kind: "paused", reason: "login-rejected" });
    calls.length = 0;
    expect(await trigger(lease.database, loginBindings(saved), stored)).toMatchObject({
      status: "paused",
    });
    expect(calls).toEqual(["stand-aside"]);
  } finally {
    refuse = false;
    for (const spy of spies) spy.mockRestore();
  }
});

test("a container that does not start fails the run before any login, and says why", async () => {
  const lease = leaseLostBy();
  const lines: string[] = [];
  const spies = [
    lease.spy,
    ...(["log", "warn", "error"] as const).map((level) =>
      spyOn(console, level).mockImplementation((line) => void lines.push(String(line))),
    ),
  ];
  calls.length = 0;
  loseAt = "";
  startFails = true;
  try {
    expect(await trigger(lease.database, loginBindings(saved))).toMatchObject({
      status: "failed",
      reason: "container-failed",
    });
    expect(calls).toEqual(["stand-aside", "begin", "start", "destroy"]);
    expect(lines.join("\n")).toContain('"code":"container_not_ready"');
  } finally {
    startFails = false;
    for (const spy of spies) spy.mockRestore();
  }
});

test("the relay and the container's own proxy admit the same hosts", async () => {
  const browser = await Bun.file(`${import.meta.dir}/../container/browser.mjs`).text();
  const list = /const PROXY_HOSTS = new Set\(\[([^\]]*)\]\)/u.exec(browser)![1]!;
  const hosts = [...list.matchAll(/"([^"]+)"/gu)].map((match) => match[1]!);
  expect(hosts.sort()).toEqual([...COLLECTION_HOSTS].sort());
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
    // The internal relay: nothing outside the container reaches it, so no token.
    expect(sent).toMatchObject({ egress: "tamia", relayUrl: "ws://relay.internal/tcp" });
    expect(sent).not.toHaveProperty("relayToken");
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
