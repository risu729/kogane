// A collector's container started by its Durable Object itself (ADR 0043,
// amendment of 2026-12-24), without the `@cloudflare/containers` SDK.
//
// The container has no Internet access. One internal host name leads to the
// collector's own relay, which decides where it may connect.
//
// Three things stop it: the run that ends, the next run of the source, and an
// alarm. The alarm is stored, so it also stops a container whose Durable Object
// restarted and forgot it; the platform's inactivity timeout is lost then.
import { ContainerRunOwner, type ContainerRun } from "./container-run";

const ALARM_KEY = "managed-check";
/** The first starts, on 2026-12-25 and 12-26, took 12, 31 and 43 s. */
const READY_LIMIT_MS = 120_000;
const READY_POLL_MS = 200;
/** How long the platform keeps the container after its Durable Object goes idle. */
const INACTIVITY_MS = 60_000;

/** What this module uses of a Durable Object's `ctx`. */
export interface ManagedContext {
  container?: {
    readonly running: boolean;
    readonly images: Record<string, string>;
    start(options: {
      image: string;
      instance: "basic";
      enableInternet: false;
      env: Record<string, string>;
    }): void;
    monitor(): Promise<void>;
    destroy(): Promise<void>;
    getTcpPort(port: number): { fetch(url: string, init?: RequestInit): Promise<Response> };
    setInactivityTimeout(durationMs: number): Promise<void>;
    interceptOutboundHttp(address: string, binding: never): Promise<void>;
  };
  storage: {
    get<T>(key: string): Promise<T | undefined>;
    put<T>(key: string, value: T): Promise<void>;
    delete(key: string): Promise<boolean>;
    setAlarm(time: number): Promise<void>;
  };
  abort(reason?: string): void;
}

export interface ManagedContainerOptions {
  port: number;
  env: Record<string, string>;
  /** The host name under which the container reaches its relay. */
  relayHost: string;
  /** The Worker entrypoint behind `relayHost`, for one run. */
  relay(run: ContainerRun): unknown;
  /** No run of the source takes this long. */
  hardLimitMs: number;
  /** The version of the Durable Object's code, which can trail the Worker's. */
  version: string;
  /** Closed values only: ids, codes, counts and durations. */
  log(level: "log" | "warn" | "error", record: Record<string, unknown>): void;
}

export interface StartedContainer {
  startMs: number;
  /** The image digest, without the registry and repository. */
  image: string;
  /** Where the platform placed the container. */
  location: string | null;
  region: string | null;
  country: string | null;
}

export class ManagedContainer {
  readonly #owner: ContainerRunOwner;
  #started: StartedContainer | null = null;

  constructor(
    private readonly ctx: ManagedContext,
    private readonly options: ManagedContainerOptions,
  ) {
    this.#owner = new ContainerRunOwner(ctx.storage, {
      running: () => this.#running,
      destroy: () => this.#container.destroy(),
      start: (run) => this.#start(run),
      reset: () => ctx.abort("container_destroy_stuck"),
    });
  }

  get #running(): boolean {
    return this.ctx.container?.running === true;
  }

  get #container(): NonNullable<ManagedContext["container"]> {
    if (this.ctx.container === undefined) throw new Error("container_unavailable");
    return this.ctx.container;
  }

  /** A run that is no collection, and that any collection may stop. */
  async subordinateRun(): Promise<ContainerRun> {
    return { runId: crypto.randomUUID(), startedAt: await this.#owner.latestStart() };
  }

  /** Starts a fresh container for `run`, ending one that another run left. */
  async beginRun(run: ContainerRun): Promise<StartedContainer> {
    const { replaced } = await this.#owner.begin(run);
    if (replaced) this.options.log("warn", { phase: "replaced", runId: run.runId });
    // Cleared only by a later run's start.
    if (this.#started === null) throw new Error("container_run_superseded");
    return this.#started;
  }

  /** Destroys the container unless another run has taken it over. */
  endRun(runId: string): Promise<{ destroyed: boolean }> {
    return this.#owner.end(runId);
  }

  /** Stops the container for a run that collects through the source's other one. */
  async standAside(run: ContainerRun): Promise<void> {
    const { replaced } = await this.#owner.standAside(run);
    if (replaced) this.options.log("warn", { phase: "stood-aside", runId: run.runId });
  }

  /** A request of the run that owns the container. */
  async fetch(runId: string, path: string, init: RequestInit): Promise<Response> {
    if (!(await this.#owner.owns(runId)))
      return Response.json({ error: "container run superseded" }, { status: 409 });
    return this.#container.getTcpPort(this.options.port).fetch(`http://container${path}`, init);
  }

  /**
   * Runs `alarm`'s check soon, outside the caller's lifetime. Not while the
   * container works: its alarm is the one that stops it.
   */
  async requestCheck(workerVersion: string): Promise<boolean> {
    if (this.#running) return false;
    await this.ctx.storage.put(ALARM_KEY, workerVersion);
    await this.ctx.storage.setAlarm(Date.now() + 1000);
    return true;
  }

  /** The Durable Object's alarm: a requested check, or the hard limit. */
  async alarm(check: (workerVersion: string) => Promise<void>): Promise<void> {
    const requested = await this.ctx.storage.get<string>(ALARM_KEY);
    if (requested !== undefined) {
      // First, so a retried alarm stops a container instead of repeating the check.
      await this.ctx.storage.delete(ALARM_KEY);
      return check(requested);
    }
    if (!this.#running) return;
    const run = await this.subordinateRun();
    try {
      await this.#owner.standAside(run);
    } catch (error) {
      // A collection began meanwhile: it has stopped the container, and set
      // the alarm of its own.
      if ((await this.#owner.latestStart()) !== run.startedAt) return;
      throw error;
    }
    // Past its limit, or left by a check that was interrupted.
    this.options.log("error", { phase: "stopped-by-alarm" });
  }

  async #start(run: ContainerRun): Promise<void> {
    this.#started = null;
    const container = this.#container;
    const image = container.images["collector"];
    if (image === undefined) throw new Error("container_image_missing");
    const began = Date.now();
    // Before the start, so nothing can leave a container without its limit. A
    // check still waiting for its alarm would use that alarm up.
    await this.ctx.storage.delete(ALARM_KEY);
    await this.ctx.storage.setAlarm(began + this.options.hardLimitMs);
    await container.interceptOutboundHttp(this.options.relayHost, this.options.relay(run) as never);
    // Another run may have taken over during the two calls above.
    if (!(await this.#owner.owns(run.runId))) throw new Error("container_run_superseded");
    container.start({
      image,
      instance: "basic",
      enableInternet: false,
      env: this.options.env,
    });
    let exited = false;
    const stopped = (outcome: "stopped" | "failed", error?: unknown) => {
      exited = true;
      const exitCode = (error as { exitCode?: unknown } | undefined)?.exitCode;
      this.options.log("log", {
        phase: "exited",
        runId: run.runId,
        outcome,
        ...(Number.isSafeInteger(exitCode) ? { exitCode } : {}),
      });
    };
    void container.monitor().then(
      () => stopped("stopped"),
      (error: unknown) => stopped("failed", error),
    );
    await container.setInactivityTimeout(INACTIVITY_MS);
    const health = await this.#ready(began, () => exited);
    this.#started = {
      startMs: Date.now() - began,
      image: /@(sha256:[a-f0-9]{64})$/u.exec(image)?.[1] ?? "unknown",
      location: placement(health["location"]),
      region: placement(health["region"]),
      country: placement(health["country"]),
    };
    this.options.log("log", {
      phase: "started",
      runId: run.runId,
      version: this.options.version,
      ...this.#started,
    });
  }

  /** Waits until the server in the container answers, and returns its answer. */
  async #ready(began: number, exited: () => boolean): Promise<Record<string, unknown>> {
    const port = this.#container.getTcpPort(this.options.port);
    while (Date.now() - began < READY_LIMIT_MS) {
      if (exited()) throw new Error("container_exited");
      try {
        const response = await port.fetch("http://container/health", {
          signal: AbortSignal.timeout(5000),
        });
        if (response.ok) return (await response.json()) as Record<string, unknown>;
        await response.body?.cancel();
      } catch {
        // Not listening yet.
      }
      await new Promise((resolve) => setTimeout(resolve, READY_POLL_MS));
    }
    throw new Error("container_not_ready");
  }
}

/** A platform location code, or null for anything that does not look like one. */
function placement(value: unknown): string | null {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,16}$/u.test(value) ? value : null;
}
