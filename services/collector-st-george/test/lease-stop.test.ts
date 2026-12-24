// ADR 0085: a run that loses its lease ends its container at once. Its
// coordinator lives on in a Durable Object, so nothing else would stop the
// browser before the container's own time limit.
import { expect, mock, spyOn, test } from "bun:test";
import { leaseLostBy } from "../../../packages/collection/test/fake-container";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket";

const calls: string[] = [];
let lose: () => void = () => undefined;
let loseAt = "";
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
    fetch: () => {
      calls.push("fetch");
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
    const stored = new Map<string, unknown>();
    const storage = {
      get: async (key: string) => stored.get(key),
      put: async (key: string, value: unknown) => void stored.set(key, value),
      delete: async (key: string) => stored.delete(key),
      transaction: (closure: (tx: unknown) => unknown) => closure(storage),
    };
    const object = new StGeorgeCollectionState(
      { storage } as never,
      {
        SCHEDULE_DB: lease.database,
        DATA: new FakeR2Bucket(),
        EGRESS_MODE: "direct",
        ST_GEORGE_CREDENTIAL_JSON: JSON.stringify({
          userId: "synthetic",
          securityNumber: "0000",
          password: "synthetic",
        }),
      } as unknown as Env,
    );
    const response = await object.fetch(new Request("https://state/trigger", { method: "POST" }));
    expect(await response.json()).toMatchObject({
      status: "failed",
      reason: "collection-interrupted",
    });
    expect(calls).toEqual(expected);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
});
