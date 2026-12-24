// Which run a collector's container belongs to (ADR 0085, amendment of 2026-12-24).
//
// The collection lease keeps two Workers from collecting one source at once,
// but the browser that contacts the provider is in a container, which can
// outlive the Worker that started it. A collector therefore names one
// container per source and tags it with the run that uses it:
//
//   * a new run destroys whatever container an earlier run left behind before
//     it starts its own, so an interrupted run's browser stops there;
//   * a run ends only its own container. A cleanup that arrives after another
//     run took over does nothing;
//   * a request of a run that was taken over is refused.
//
// Run ids and timestamps only.

/** The header a Worker's container request names its run with. */
export const CONTAINER_RUN_HEADER = "x-kogane-run-id";
const OWNER_KEY = "collection-run";

export interface ContainerRun {
  runId: string;
  /** ISO 8601, taken after the lease was claimed: of two runs, the later holds the lease. */
  startedAt: string;
}
interface Owner extends ContainerRun {
  ended: boolean;
}
interface OwnerStorage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
}
export interface OwnedContainer {
  running(): boolean;
  /** Kills the container and resolves once it has stopped. */
  destroy(): Promise<void>;
  start(run: ContainerRun): Promise<void>;
  /** Restarts the Durable Object: every call it is working on fails. */
  reset(): void;
}
/** A kill takes seconds. One that takes this long is not coming back. */
const DESTROY_LIMIT_MS = 60_000;

/** The Durable Object's side: every start, request and destroy goes through it. */
export class ContainerRunOwner {
  #last: Promise<unknown> = Promise.resolve();
  #starting = false;
  constructor(
    private readonly storage: OwnerStorage,
    private readonly container: OwnedContainer,
  ) {}

  /** Whether `runId` is the run this container belongs to. */
  async owns(runId: string | null): Promise<boolean> {
    const owner = await this.storage.get<Owner>(OWNER_KEY);
    return owner !== undefined && !owner.ended && owner.runId === runId;
  }

  /**
   * The start of the latest run known here. Work that is no collection takes
   * this time for its own, so that it never outranks one: a collection that
   * took its time before the work began can still stop it.
   */
  async latestStart(): Promise<string> {
    const owner = await this.storage.get<Owner>(OWNER_KEY);
    return owner?.startedAt ?? new Date(0).toISOString();
  }

  /** Takes the container over for `run` and starts it fresh. */
  async begin(run: ContainerRun): Promise<{ replaced: boolean }> {
    const owner = await this.storage.get<Owner>(OWNER_KEY);
    // A later run already had the container, so this start was delayed past
    // the end of its own lease.
    if (owner !== undefined && Date.parse(owner.startedAt) > Date.parse(run.startedAt))
      throw new Error("container_run_superseded");
    // Written before waiting for the turn below, so the earlier run stops
    // owning the container now, not when its own start or destroy finishes.
    await this.#write({ runId: run.runId, startedAt: run.startedAt, ended: false });
    this.#interruptStart();
    return this.#inTurn(async () => {
      if (!(await this.owns(run.runId))) throw new Error("container_run_superseded");
      const replaced = this.container.running();
      if (replaced) {
        await this.#destroy();
        // Another run may have taken over meanwhile.
        if (!(await this.owns(run.runId))) throw new Error("container_run_superseded");
      }
      this.#starting = true;
      try {
        await this.container.start(run);
      } finally {
        this.#starting = false;
      }
      return { replaced };
    });
  }

  /**
   * Stops whatever this container is doing for a run that uses another one: a
   * source with two containers must never have a browser in both. Afterwards no
   * run owns it, and a start delayed from before `run` is refused.
   */
  async standAside(run: ContainerRun): Promise<{ replaced: boolean }> {
    const owner = await this.storage.get<Owner>(OWNER_KEY);
    if (owner !== undefined && Date.parse(owner.startedAt) > Date.parse(run.startedAt))
      throw new Error("container_run_superseded");
    await this.#write({ runId: run.runId, startedAt: run.startedAt, ended: true });
    this.#interruptStart();
    return this.#inTurn(async () => {
      const replaced = this.container.running();
      if (replaced) await this.#destroy();
      return { replaced };
    });
  }

  /** Destroys the container if `runId` still owns it. */
  async end(runId: string): Promise<{ destroyed: boolean }> {
    if (await this.owns(runId)) this.#interruptStart();
    return this.#inTurn(async () => {
      const owner = await this.storage.get<Owner>(OWNER_KEY);
      if (owner === undefined || owner.ended || owner.runId !== runId) return { destroyed: false };
      await this.#destroy();
      // Ended only once the container stopped, so a failed destroy can be
      // repeated, and never deleted: an older start must still find it.
      if (await this.owns(runId)) await this.#write({ ...owner, ended: true });
      return { destroyed: true };
    });
  }

  #write(owner: Owner): Promise<void> {
    return this.storage.put(OWNER_KEY, owner);
  }

  /**
   * Kills the container that is starting, whose run is over, so that nobody
   * waits for a start that may take minutes. The next turn waits for the kill.
   */
  #interruptStart(): void {
    if (!this.#starting) return;
    const killed = this.#destroy().catch(() => undefined);
    this.#last = Promise.all([this.#last, killed]);
  }

  /** A destroy that never ends would hold up every later run of the source. */
  async #destroy(): Promise<void> {
    const limit = setTimeout(() => this.container.reset(), DESTROY_LIMIT_MS);
    try {
      await this.container.destroy();
    } finally {
      clearTimeout(limit);
    }
  }

  /**
   * One start or destroy at a time. Both take seconds, and a destroy that
   * overlaps another run's start would stop the container it just started.
   */
  #inTurn<T>(action: () => Promise<T>): Promise<T> {
    const turn = this.#last.then(action);
    this.#last = turn.catch(() => undefined);
    return turn;
  }
}

/**
 * Ends the run's container as soon as its lease tells it to stop, so the
 * browser stops with the run instead of at its next answer. The run's own
 * cleanup still follows; ending twice is harmless.
 */
export function endOnAbort(signal: AbortSignal, end: () => Promise<unknown>): void {
  const stop = () => void end().catch(() => undefined);
  if (signal.aborted) stop();
  else signal.addEventListener("abort", stop, { once: true });
}
