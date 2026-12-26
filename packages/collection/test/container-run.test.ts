// The container's owner on its own. Every order of two runs' calls is explored
// in `tests/container-run-interleavings.test.ts`.
import { describe, expect, spyOn, test } from "bun:test";
import { ContainerRunOwner, endOnAbort } from "../src/container-run";

const at = (second: number) => `2026-01-01T00:00:${String(second).padStart(2, "0")}.000Z`;

function container() {
  const stored = new Map<string, unknown>();
  const events: string[] = [];
  let running = false;
  const state = {
    destroyFails: false,
    resets: 0,
    /** Holds a start open until the container is destroyed. */
    startHangs: false,
    destroyHangs: false,
  };
  let interrupt: () => void = () => undefined;
  const create = () =>
    new ContainerRunOwner(
      {
        get: async <T>(key: string) => stored.get(key) as T | undefined,
        put: async (key, value) => void stored.set(key, value),
      },
      {
        running: () => running,
        start: async () => {
          events.push("start");
          running = true;
          if (state.startHangs)
            await new Promise<void>((_, reject) => {
              interrupt = () => reject(new Error("synthetic container exit"));
            });
        },
        destroy: async () => {
          events.push("destroy");
          if (state.destroyFails) throw new Error("synthetic destroy failure");
          if (state.destroyHangs) await new Promise(() => undefined);
          running = false;
          interrupt();
        },
        reset: () => void (state.resets += 1),
      },
    );
  return { create, owner: create(), events, state };
}

describe("a collector container belongs to one run", () => {
  test("a run starts, owns and ends its container", async () => {
    const { owner, events } = container();
    expect(await owner.owns("a")).toBe(false);
    expect(await owner.begin({ runId: "a", startedAt: at(1) })).toEqual({ replaced: false });
    expect(await owner.owns("a")).toBe(true);
    expect(await owner.owns("b")).toBe(false);
    expect(await owner.owns(null)).toBe(false);
    expect(await owner.end("a")).toEqual({ destroyed: true });
    expect(await owner.owns("a")).toBe(false);
    expect(events).toEqual(["start", "destroy"]);
  });

  test("a run replaces what an interrupted one left, also after the object restarted", async () => {
    const { owner, create, events } = container();
    await owner.begin({ runId: "a", startedAt: at(1) });
    const restarted = create();
    expect(await restarted.begin({ runId: "b", startedAt: at(2) })).toEqual({ replaced: true });
    expect(events).toEqual(["start", "destroy", "start"]);
    expect(await restarted.owns("a")).toBe(false);
    // The late cleanup of the run that was replaced.
    expect(await restarted.end("a")).toEqual({ destroyed: false });
    expect(await restarted.owns("b")).toBe(true);
    expect(events).toHaveLength(3);
  });

  test("a delayed start of an older run is refused, during and after the newer run", async () => {
    const { owner, events } = container();
    await owner.begin({ runId: "b", startedAt: at(2) });
    const late = () => owner.begin({ runId: "a", startedAt: at(1) });
    await expect(late()).rejects.toThrow("container_run_superseded");
    await owner.end("b");
    await expect(late()).rejects.toThrow("container_run_superseded");
    expect(events).toEqual(["start", "destroy"]);
  });

  test("ending or replacing a run whose container is still starting does not wait", async () => {
    const { owner, events, state } = container();
    state.startHangs = true;
    const first = owner.begin({ runId: "a", startedAt: at(1) });
    first.catch(() => undefined);
    while (!events.includes("start")) await Promise.resolve();
    expect(await owner.end("a")).toEqual({ destroyed: true });
    await expect(first).rejects.toThrow("synthetic container exit");
    const second = owner.begin({ runId: "b", startedAt: at(2) });
    second.catch(() => undefined);
    while (events.filter((event) => event === "start").length < 2) await Promise.resolve();
    state.startHangs = false;
    await owner.begin({ runId: "c", startedAt: at(3) });
    await expect(second).rejects.toThrow("synthetic container exit");
    expect(await owner.owns("c")).toBe(true);
    expect(events.at(-1)).toBe("start");
  });

  test("a destroy that never ends resets the object after a minute", async () => {
    const { owner, state } = container();
    await owner.begin({ runId: "a", startedAt: at(1) });
    const timers = spyOn(globalThis, "setTimeout").mockImplementation(((
      run: () => void,
      ms: number,
    ) => {
      expect(ms).toBe(60_000);
      queueMicrotask(run);
      return 0;
    }) as never);
    try {
      state.destroyHangs = true;
      void owner.end("a");
      while (state.resets === 0) await Promise.resolve();
      expect(state.resets).toBe(1);
    } finally {
      timers.mockRestore();
    }
  });

  test("a destroy that ended leaves no limit behind to reset the object", async () => {
    const { owner } = container();
    const set = spyOn(globalThis, "setTimeout");
    const cleared = spyOn(globalThis, "clearTimeout");
    try {
      await owner.begin({ runId: "a", startedAt: at(1) });
      await owner.end("a");
      expect(set).toHaveBeenCalledTimes(1);
      expect(cleared.mock.calls.map(([timer]) => timer)).toContain(
        set.mock.results[0]!.value as ReturnType<typeof setTimeout>,
      );
    } finally {
      set.mockRestore();
      cleared.mockRestore();
    }
  });

  test("a run replaced while it destroys a leftover starts nothing", async () => {
    const { owner, create, events } = container();
    await owner.begin({ runId: "a", startedAt: at(1) });
    const restarted = create();
    const second = restarted.begin({ runId: "b", startedAt: at(2) });
    second.catch(() => undefined);
    while (!events.includes("destroy")) await Promise.resolve();
    await restarted.begin({ runId: "c", startedAt: at(3) });
    await expect(second).rejects.toThrow("container_run_superseded");
    expect(events).toEqual(["start", "destroy", "start"]);
  });

  test("standing aside stops a run, and refuses its late start and its requests", async () => {
    const { owner, events, state } = container();
    expect(await owner.standAside({ runId: "x", startedAt: at(1) })).toEqual({ replaced: false });
    expect(await owner.owns("x")).toBe(false);
    await owner.begin({ runId: "a", startedAt: at(2) });
    expect(await owner.standAside({ runId: "b", startedAt: at(3) })).toEqual({ replaced: true });
    expect(await owner.owns("a")).toBe(false);
    expect(events).toEqual(["start", "destroy"]);
    await expect(owner.begin({ runId: "a", startedAt: at(2) })).rejects.toThrow("superseded");
    // A run that was itself overtaken stops nothing.
    await owner.begin({ runId: "c", startedAt: at(4) });
    await expect(owner.standAside({ runId: "b", startedAt: at(3) })).rejects.toThrow("superseded");
    expect(await owner.owns("c")).toBe(true);
    state.destroyFails = true;
    await expect(owner.standAside({ runId: "d", startedAt: at(5) })).rejects.toThrow(
      "synthetic destroy failure",
    );
  });

  test("standing aside does not wait for a container that is still starting", async () => {
    const { owner, events, state } = container();
    state.startHangs = true;
    const starting = owner.begin({ runId: "a", startedAt: at(1) });
    starting.catch(() => undefined);
    while (!events.includes("start")) await Promise.resolve();
    await owner.standAside({ runId: "b", startedAt: at(2) });
    await expect(starting).rejects.toThrow();
    expect(await owner.owns("a")).toBe(false);
  });

  test("a failed destroy keeps the owner, so the run's cleanup can repeat it", async () => {
    const { owner, state } = container();
    await owner.begin({ runId: "a", startedAt: at(1) });
    state.destroyFails = true;
    await expect(owner.end("a")).rejects.toThrow("synthetic destroy failure");
    state.destroyFails = false;
    expect(await owner.end("a")).toEqual({ destroyed: true });
    expect(await owner.end("a")).toEqual({ destroyed: false });
  });
});

describe("endOnAbort", () => {
  test("ends once, when the lease tells the run to stop", async () => {
    const abort = new AbortController();
    let ended = 0;
    endOnAbort(abort.signal, async () => void (ended += 1));
    expect(ended).toBe(0);
    abort.abort();
    abort.abort();
    expect(ended).toBe(1);
  });
  test("ends at once for a signal that already fired, and keeps a failure to itself", async () => {
    const abort = new AbortController();
    abort.abort();
    let ended = 0;
    endOnAbort(abort.signal, async () => {
      ended += 1;
      throw new Error("synthetic teardown failure");
    });
    await Promise.resolve();
    expect(ended).toBe(1);
  });
});
