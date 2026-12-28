// The Durable Object-managed container that will take over the collection
// (ADR 0043, amendment of 2026-12-24). Until then it only proves, after a
// collection ran, that a container started this way reaches the relay. Its relay
// leads to this Worker alone, so it cannot contact the provider.
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import {
  ManagedContainer,
  type ManagedContext,
} from "../../../packages/collection/src/managed-container";
import {
  checkAfterCollection,
  checkManagedContainer,
  MANAGED_RELAY_HOST,
} from "../../../packages/collection/src/managed-check";
import type { ContainerRun } from "../../../packages/collection/src/container-run";
import type { ScheduledResult } from "../../../packages/collection/src/schedule-result";
import { emitDiagnostic as log } from "./log";
import { managedContainer, openRelay, OWN_HOST } from "./worker";

/** Over three times the run limit of 230 s (container/browser.mjs). */
const HARD_LIMIT_MS = 15 * 60_000;
const CHECK_EVENT = "st-george-managed-check";

interface RelayProps {
  hosts: string[];
}

/** The container's only way out. Nothing outside this Worker's own container is given it. */
export class StGeorgeRelay extends WorkerEntrypoint<Env, RelayProps> {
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

export class StGeorgeCollector extends DurableObject<Env> {
  readonly #container = new ManagedContainer(this.ctx as unknown as ManagedContext, {
    port: 8080,
    env: { TZ: "Australia/Sydney" },
    relayHost: MANAGED_RELAY_HOST,
    relay: () => this.ctx.exports.StGeorgeRelay({ props: { hosts: [OWN_HOST] } }),
    hardLimitMs: HARD_LIMIT_MS,
    version: this.env.CF_VERSION_METADATA.id,
    log: (level, record) => log(level, { event: "st-george-managed-container", ...record }),
  });

  /** Stops this container for a run that collects through the other one. */
  async standAside(run: ContainerRun): Promise<void> {
    await this.#container.standAside(run);
  }

  async requestCheck(workerVersion: string): Promise<boolean> {
    return this.#container.requestCheck(workerVersion);
  }

  override async alarm(): Promise<void> {
    await this.#container.alarm((workerVersion) =>
      checkManagedContainer({
        container: this.#container,
        event: CHECK_EVENT,
        workerVersion,
        durableObjectVersion: this.env.CF_VERSION_METADATA.id,
        log,
      }),
    );
  }
}

/** Asks for the check of the managed container after a collection that ran. */
export function checkRelayAfter(
  result: ScheduledResult,
  env: Env,
  ctx: Pick<ExecutionContext, "waitUntil">,
): void {
  checkAfterCollection(result, ctx, {
    event: CHECK_EVENT,
    request: () => managedContainer(env).requestCheck(env.CF_VERSION_METADATA.id),
    log,
  });
}
