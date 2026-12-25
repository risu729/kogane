// The container that collects, started by its Durable Object itself (ADR 0043,
// amendment of 2026-12-24). It has no Internet access: its relay leads to the
// hosts of a collection alone.
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import {
  ManagedContainer,
  type ManagedContext,
} from "../../../packages/collection/src/managed-container";
import { MANAGED_RELAY_HOST } from "../../../packages/collection/src/managed-check";
import {
  CONTAINER_RUN_HEADER,
  type ContainerRun,
} from "../../../packages/collection/src/container-run";
import { logEvent } from "./log-context";
import { COLLECTION_HOSTS, openRelay } from "./worker";

/** Over four times the longest collection seen (151 s, 2026-12-20 to 12-24). */
const HARD_LIMIT_MS = 15 * 60_000;

interface RelayProps {
  hosts: string[];
}

/** The container's only way out. Nothing outside this Worker's own container is given it. */
export class GlobalPassRelay extends WorkerEntrypoint<Env, RelayProps> {
  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (
      request.headers.get("upgrade")?.toLowerCase() !== "websocket" ||
      url.hostname !== MANAGED_RELAY_HOST ||
      url.pathname !== "/tcp"
    )
      return Response.json({ error: "Not found" }, { status: 404 });
    return openRelay(this.env, this.ctx, url, new Set(this.ctx.props?.hosts));
  }
}

export class GlobalPassCollector extends DurableObject<Env> {
  readonly #container = new ManagedContainer(this.ctx as unknown as ManagedContext, {
    port: 8080,
    env: { TZ: "Asia/Tokyo" },
    relayHost: MANAGED_RELAY_HOST,
    relay: () => this.ctx.exports.GlobalPassRelay({ props: { hosts: COLLECTION_HOSTS } }),
    hardLimitMs: HARD_LIMIT_MS,
    version: this.env.CF_VERSION_METADATA.id,
    log: (level, record) =>
      logEvent(level, JSON.stringify({ event: "globalpass-managed-container", ...record })),
  });

  /** Stops this container for a run that collects through the other one. */
  async standAside(run: ContainerRun): Promise<void> {
    await this.#container.standAside(run);
  }

  /** Starts a fresh container for `run`, ending one an interrupted run left. */
  async beginRun(run: ContainerRun): Promise<void> {
    await this.#container.beginRun(run);
  }

  /** Destroys the container unless another run has taken it over. */
  async endRun(runId: string): Promise<{ destroyed: boolean }> {
    return this.#container.endRun(runId);
  }

  /** A request of the run that owns the container; its answer is a stream. */
  override async fetch(request: Request): Promise<Response> {
    return this.#container.fetch(
      request.headers.get(CONTAINER_RUN_HEADER) ?? "",
      new URL(request.url).pathname,
      { method: request.method, headers: request.headers, body: await request.text() },
    );
  }

  /** Stops a container past its limit. */
  override async alarm(): Promise<void> {
    // Only the release before this one asked for a check; one left is dropped.
    await this.#container.alarm(async () => undefined);
  }
}
