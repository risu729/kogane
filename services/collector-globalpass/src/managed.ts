// The Durable Object-managed container that will take over the collection
// (ADR 0043, amendment of 2026-12-24). Until then it only proves, after a
// collection ran, that a container started this way reaches the relay. Its relay
// leads to this Worker alone, so it cannot contact the provider.
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import {
  ManagedContainer,
  type ManagedContext,
} from "../../../packages/collection/src/managed-container";
import type { ContainerRun } from "../../../packages/collection/src/container-run";
import type { ScheduledResult } from "../../../packages/collection/src/schedule-result";
import { safeErrorDetails } from "../../../packages/collector-diagnostics/src/index";
import { logEvent, withRunId } from "./log-context";
import { managedContainer, openRelay, PROBE_EGRESS_HOST } from "./worker";

const RELAY_HOST = "relay.internal";
/** Over four times the longest collection seen (151 s, 2026-12-20 to 12-24). */
const HARD_LIMIT_MS = 15 * 60_000;
const CHECK_LIMIT_MS = 90_000;

interface RelayProps {
  hosts: string[];
}

/** The container's only way out. Nothing outside this Worker's own container is given it. */
export class GlobalPassRelay extends WorkerEntrypoint<Env, RelayProps> {
  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (
      request.headers.get("upgrade")?.toLowerCase() !== "websocket" ||
      url.hostname !== RELAY_HOST ||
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
    relayHost: RELAY_HOST,
    relay: () => this.ctx.exports.GlobalPassRelay({ props: { hosts: [PROBE_EGRESS_HOST] } }),
    hardLimitMs: HARD_LIMIT_MS,
    version: this.env.CF_VERSION_METADATA.id,
    log: (level, record) =>
      logEvent(level, JSON.stringify({ event: "globalpass-managed-container", ...record })),
  });

  /** Stops this container for a run that collects through the other one. */
  async standAside(run: ContainerRun): Promise<void> {
    await this.#container.standAside(run);
  }

  async requestCheck(workerVersion: string): Promise<boolean> {
    return this.#container.requestCheck(workerVersion);
  }

  override async alarm(): Promise<void> {
    await this.#container.alarm((workerVersion) => this.#check(workerVersion));
  }

  /** Starts the container, lets its browser open this Worker's `/health`, stops it. */
  async #check(workerVersion: string): Promise<void> {
    const run = await this.#container.subordinateRun();
    const record: Record<string, unknown> = {
      event: "globalpass-managed-check",
      runId: run.runId,
      workerVersion,
      durableObjectVersion: this.env.CF_VERSION_METADATA.id,
    };
    let stage = "start";
    let ok = false;
    try {
      Object.assign(record, await this.#container.beginRun(run));
      stage = "relay";
      const response = await this.#container.fetch(run.runId, "/relay-check", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ relayUrl: withRunId(`ws://${RELAY_HOST}/tcp`, run.runId) }),
        signal: AbortSignal.timeout(CHECK_LIMIT_MS),
      });
      const answer: Record<string, unknown> = response.ok ? await response.json() : {};
      ok = answer["ok"] === true;
      for (const key of ["httpStatus", "browserMs", "pageMs"])
        if (typeof answer[key] === "number") record[key] = answer[key];
      record["containerStatus"] = response.status;
    } catch (error) {
      Object.assign(record, safeErrorDetails(error));
    }
    const failedStage = ok ? undefined : stage;
    const stopping = Date.now();
    try {
      record["destroyed"] = (await this.#container.endRun(run.runId)).destroyed;
      record["stopMs"] = Date.now() - stopping;
    } catch {
      // The stored alarm stops it instead.
      ok = false;
      stage = "stop";
    }
    logEvent(
      ok ? "log" : "error",
      JSON.stringify({
        ...record,
        outcome: ok ? "ok" : "failed",
        ...(ok ? {} : { stage: failedStage ?? stage }),
      }),
    );
  }
}

/**
 * Asks for the check after a collection that ran. Not after a refused lease or
 * a deferral: another run may be collecting then.
 */
export function checkRelayAfter(
  result: ScheduledResult,
  env: Env,
  ctx: Pick<ExecutionContext, "waitUntil">,
): void {
  if (result.runIds.length > 0) ctx.waitUntil(requestRelayCheck(env));
}

/** It never changes a collection's result. */
export async function requestRelayCheck(env: Env): Promise<void> {
  try {
    const requested = await managedContainer(env).requestCheck(env.CF_VERSION_METADATA.id);
    if (!requested)
      logEvent("warn", JSON.stringify({ event: "globalpass-managed-check", outcome: "skipped" }));
  } catch (error) {
    logEvent(
      "error",
      JSON.stringify({
        event: "globalpass-managed-check",
        outcome: "failed",
        stage: "request",
        ...safeErrorDetails(error),
      }),
    );
  }
}
