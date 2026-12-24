import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { FakeContainer } from "../../../packages/collection/test/fake-container";

mock.module("@cloudflare/containers", () => ({
  Container: FakeContainer,
  getContainer: () => {
    throw new Error("the provider's container must stay untouched");
  },
}));
class Base {
  constructor(
    readonly ctx: unknown,
    readonly env: unknown,
  ) {}
}
mock.module("cloudflare:workers", () => ({ DurableObject: Base, WorkerEntrypoint: Base }));
const { checkRelayAfter, GlobalPassCollector, GlobalPassRelay } = await import("../src/managed");

const spies: ReturnType<typeof spyOn>[] = [];
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});
const capture = () => {
  const logs: Record<string, unknown>[] = [];
  for (const level of ["log", "warn", "error"] as const)
    spies.push(
      spyOn(console, level).mockImplementation((line) => {
        logs.push({ level, ...JSON.parse(String(line)) });
      }),
    );
  return logs;
};

function collector(answer: (path: string) => Response) {
  const stored = new Map<string, unknown>();
  const requests: { path: string; body: unknown }[] = [];
  let running = false;
  const relayProps: unknown[] = [];
  const ctx = {
    container: {
      get running() {
        return running;
      },
      images: { collector: `registry.invalid/x@sha256:${"a".repeat(64)}` },
      start: () => void (running = true),
      monitor: () => new Promise<void>(() => undefined),
      destroy: async () => {
        running = false;
      },
      getTcpPort: () => ({
        fetch: async (url: string, init?: RequestInit) => {
          const path = new URL(url).pathname;
          if (init?.body) requests.push({ path, body: JSON.parse(String(init.body)) });
          return answer(path);
        },
      }),
      setInactivityTimeout: async () => undefined,
      interceptOutboundHttp: async () => undefined,
    },
    storage: {
      get: async (key: string) => stored.get(key),
      put: async (key: string, value: unknown) => void stored.set(key, value),
      delete: async (key: string) => stored.delete(key),
      setAlarm: async () => undefined,
    },
    abort: () => undefined,
    exports: {
      GlobalPassRelay: (options: { props: unknown }) => {
        relayProps.push(options.props);
        return {};
      },
    },
  };
  const object = new GlobalPassCollector(
    ctx as never,
    { CF_VERSION_METADATA: { id: "object-version" } } as never,
  );
  return { object, requests, relayProps, running: () => running };
}
const checked = async (setup: ReturnType<typeof collector>) => {
  const logs = capture();
  expect(await setup.object.requestCheck("worker-version")).toBe(true);
  await setup.object.alarm();
  return logs.filter((entry) => entry["event"] === "globalpass-managed-check");
};
const healthy = (path: string) =>
  path === "/health"
    ? Response.json({ location: "nrt01" })
    : Response.json({ ok: true, httpStatus: 200, browserMs: 5, pageMs: 7 });

test("a check starts the container, opens only this Worker's page and stops it", async () => {
  const setup = collector(healthy);
  const [entry, ...others] = await checked(setup);
  expect(others).toEqual([]);
  expect(entry).toMatchObject({
    level: "log",
    outcome: "ok",
    workerVersion: "worker-version",
    durableObjectVersion: "object-version",
    location: "nrt01",
    httpStatus: 200,
    destroyed: true,
  });
  expect(setup.running()).toBe(false);
  // Neither a token nor a provider host is within its reach.
  expect(setup.requests).toEqual([
    {
      path: "/relay-check",
      body: { relayUrl: `ws://relay.internal/tcp?runId=${entry!["runId"]}` },
    },
  ]);
  expect(setup.relayProps).toEqual([
    { hosts: ["kogane-globalpass-collector-poc.takuanimal.workers.dev"] },
  ]);
});

test("only a collection that ran asks for a check, outside its own answer", async () => {
  const asked: string[] = [];
  const env = {
    COLLECTOR: {
      getByName: () => ({
        requestCheck: async (version: string) => {
          asked.push(version);
          return true;
        },
      }),
    },
    CF_VERSION_METADATA: { id: "worker-version" },
  } as never;
  const waiting: Promise<unknown>[] = [];
  const ctx = { waitUntil: (task: Promise<unknown>) => void waiting.push(task) };
  checkRelayAfter({ status: "failed", runIds: [], failureCode: "collection_busy" }, env, ctx);
  expect(waiting).toHaveLength(0);
  checkRelayAfter({ status: "failed", runIds: ["r"], failureCode: "collection_failed" }, env, ctx);
  checkRelayAfter({ status: "completed", runIds: ["r"], failureCode: null }, env, ctx);
  expect(waiting).toHaveLength(2);
  await Promise.all(waiting);
  expect(asked).toEqual(["worker-version", "worker-version"]);
});

test("the internal relay opens nothing but the hosts it was given", async () => {
  const relay = (hosts: string[] | undefined) =>
    new GlobalPassRelay(
      { props: hosts === undefined ? undefined : { hosts } } as never,
      new Proxy(
        {},
        {
          get() {
            throw new Error("no network may be opened");
          },
        },
      ) as never,
    );
  const ask = (hosts: string[] | undefined, url: string, upgrade = "websocket") =>
    relay(hosts).fetch(new Request(url, { headers: { upgrade } }));
  const own = "kogane-globalpass-collector-poc.takuanimal.workers.dev";
  const provider = "http://relay.internal/tcp?host=www.debit.vpass.ne.jp&port=443";
  expect((await ask([own], provider)).status).toBe(403);
  expect((await ask(undefined, provider)).status).toBe(403);
  expect((await ask([own], `http://relay.internal/tcp?host=${own}&port=80`)).status).toBe(403);
  expect((await ask([own], `http://relay.internal/other?host=${own}&port=443`)).status).toBe(404);
  expect((await ask([own], `http://elsewhere.invalid/tcp?host=${own}&port=443`)).status).toBe(404);
  expect((await ask([own], `http://relay.internal/tcp?host=${own}&port=443`, "h2c")).status).toBe(
    404,
  );
});
