import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { CONTAINER_RUN_HEADER } from "../../../packages/collection/src/container-run";
import { FakeContainer } from "../../../packages/collection/test/fake-container";

mock.module("@cloudflare/containers", () => ({
  Container: FakeContainer,
  getContainer: () => {
    throw new Error("the container that collected before must stay untouched");
  },
}));
class Base {
  constructor(
    readonly ctx: unknown,
    readonly env: unknown,
  ) {}
}
mock.module("cloudflare:workers", () => ({ DurableObject: Base, WorkerEntrypoint: Base }));
const { GlobalPassCollector, GlobalPassRelay } = await import("../src/managed");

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
  return { object, requests, relayProps, stored, running: () => running };
}
const start = { runId: "run-1", startedAt: "2026-01-01T00:00:01.000Z" };
const collectRequest = (runId: string) =>
  new Request("http://container/collect", {
    method: "POST",
    headers: { "content-type": "application/json", [CONTAINER_RUN_HEADER]: runId },
    body: JSON.stringify({ mode: "daily" }),
  });

test("the run that began reaches the container, through a relay to the provider's hosts", async () => {
  capture();
  const setup = collector((path) =>
    path === "/health" ? Response.json({}) : new Response('{"type":"metadata"}\n'),
  );
  await setup.object.beginRun(start);
  expect(setup.relayProps).toEqual([
    {
      hosts: [
        "www.debit.vpass.ne.jp",
        "challenges.cloudflare.com",
        "brunhild.challenges.cloudflare.com",
      ],
    },
  ]);
  expect((await setup.object.fetch(collectRequest("run-2"))).status).toBe(409);
  expect((await setup.object.fetch(new Request("http://container/collect"))).status).toBe(409);
  const answer = await setup.object.fetch(collectRequest("run-1"));
  expect(await answer.text()).toBe('{"type":"metadata"}\n');
  expect(setup.requests).toEqual([{ path: "/collect", body: { mode: "daily" } }]);
  expect(await setup.object.endRun("run-1")).toEqual({ destroyed: true });
  expect(setup.running()).toBe(false);
});

test("the alarm stops a container past its limit, and skips the check of the release before", async () => {
  capture();
  const setup = collector(() => Response.json({}));
  await setup.object.beginRun(start);
  setup.stored.set("managed-check", "worker-version");
  await setup.object.alarm();
  expect(setup.requests).toEqual([]);
  expect(setup.running()).toBe(true);
  await setup.object.alarm();
  expect(setup.running()).toBe(false);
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
