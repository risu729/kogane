// ADR 0085: a run that loses its lease ends its container at once. Its
// coordinator lives on in a Durable Object, so nothing else would stop the
// browser before the container's own time limit.
import { expect, mock, spyOn, test } from "bun:test";
import { leaseLostBy } from "../../../packages/collection/test/fake-container";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket";
import { loginBindings, vaultBindings } from "../../../packages/collection/test/login-fixture";

const calls: string[] = [];
let lose: () => void = () => undefined;
let loseAt = "";
let sent: { credential?: unknown } = {};
let drop: (error: Error) => void = () => undefined;
mock.module("cloudflare:workers", () => ({ DurableObject: class {} }));
mock.module("@cloudflare/containers", () => ({
  Container: class {},
  getContainer: () => ({
    startAndWaitForPorts: async () => {
      calls.push("start");
      if (loseAt === "start") lose();
      await new Promise((resolve) => setImmediate(resolve));
    },
    fetch: async (request: Request) => {
      calls.push("fetch");
      sent = (await request.json()) as typeof sent;
      const answer = new Promise<Response>((_, reject) => (drop = reject));
      if (loseAt === "fetch") lose();
      return answer;
    },
    destroy: async () => {
      calls.push("destroy");
      drop(new Error("synthetic connection loss"));
    },
  }),
}));
const { StGeorgeCollectionState } = await import("../src/worker");

const saved = {
  username: "synthetic-id",
  password: "synthetic",
  fields: { "Security number": "0" },
};
/** One alarm's collection of an object with these login bindings. */
async function trigger(database: unknown, bindings: object) {
  const stored = new Map<string, unknown>();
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
    ...bindings,
  } as unknown as Env;
  const object = new StGeorgeCollectionState({ storage } as never, env);
  return (await object.fetch(new Request("https://state/trigger", { method: "POST" }))).json();
}

test.each([
  ["start", ["start", "destroy", "destroy"]],
  ["fetch", ["start", "fetch", "destroy", "destroy"]],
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
