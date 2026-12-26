// Stand-ins for `@cloudflare/containers` and for a lease its run loses.
import { spyOn } from "bun:test";

/** The part of a Durable Object's context the container classes use. */
export function fakeContainerState() {
  const stored = new Map<string, unknown>();
  return {
    container: { running: false },
    storage: {
      get: async (key: string) => stored.get(key),
      put: async (key: string, value: unknown) => void stored.set(key, value),
    },
  };
}

/** The library's base class, with a container that starts and stops at once. */
export class FakeContainer {
  constructor(readonly ctx: ReturnType<typeof fakeContainerState>) {}
  async startAndWaitForPorts(): Promise<void> {
    // The library would attach to it: the browser of an earlier run.
    if (this.ctx.container.running) throw new Error("synthetic container already running");
    this.ctx.container.running = true;
  }
  async destroy(): Promise<void> {
    this.ctx.container.running = false;
  }
  async fetch(): Promise<Response> {
    return new Response(null, { status: this.ctx.container.running ? 200 : 503 });
  }
}

/** A Durable Object's context with a managed container whose server is `answer`. */
export function fakeManagedContext(
  answer: (path: string) => Response,
  exported: Record<string, unknown>,
) {
  const stored = new Map<string, unknown>();
  const requests: { path: string; body: unknown }[] = [];
  let running = false;
  const ctx = {
    container: {
      get running() {
        return running;
      },
      images: { collector: `registry.invalid/x@sha256:${"a".repeat(64)}` },
      start: () => void (running = true),
      monitor: () => new Promise<void>(() => undefined),
      destroy: async () => void (running = false),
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
    exports: exported,
  };
  return { ctx, requests, stored, running: () => running };
}

/** A schedule database that grants the claim and then finds the lease gone. */
export function leaseLostBy() {
  let beat: () => void = () => undefined;
  const statement = (sql: string) => ({
    bind: () => statement(sql),
    run: async () => ({ meta: { changes: sql.includes("SET heartbeat_at=") ? 0 : 1 } }),
    first: async () => null,
    all: async () => ({ success: true, results: [] }),
  });
  return {
    database: { prepare: statement },
    /** Restore it: it keeps the lease's heartbeat from running on real time. */
    spy: spyOn(globalThis, "setInterval").mockImplementation(((run: () => void) => {
      beat = run;
      return 0;
    }) as never),
    beat: () => beat(),
  };
}
