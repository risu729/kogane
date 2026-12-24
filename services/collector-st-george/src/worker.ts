import { endOnAbort } from "../../../packages/collection/src/container-run";
import { withCollectionLease } from "../../../packages/collection/src/schedule-lease";
import {
  scheduledFailure,
  type ScheduledResult,
} from "../../../packages/collection/src/schedule-result";
import { Container, getContainer } from "@cloudflare/containers";
import { DurableObject } from "cloudflare:workers";
import { createDiagnostics } from "../../../packages/collector-diagnostics/src/index";
import { logStGeorgeResult, stGeorgeScheduledResult } from "./result";
import type { R2BucketLike } from "../../../packages/collection/src/index";
import { persistSharedRun } from "./shared-collection";
import { startTcpRelay } from "./tcp-relay";
import {
  authorized,
  CollectionCoordinator,
  credentialDigest,
  parseCollectionOutput,
  parseCredential,
  type CollectionOutput,
  type StateStorage,
} from "./worker-policy";

const RELAY_HOSTS = new Set([
  "ibanking.stgeorge.com.au",
  "www.stgeorge.com.au",
  "webapps.stgeorge.com.au",
  "digital-api.stgeorge.com.au",
]);
export class StGeorgeCollectorContainer extends Container<Env> {
  override defaultPort = 8080;
  override requiredPorts = [8080];
  override sleepAfter = "30s";
  override enableInternet = true;
  override envVars = { TZ: "Australia/Sydney" };
}

/** One named object serializes every trigger and persists uncertainty across eviction. */
export class StGeorgeCollectionState extends DurableObject<Env> {
  private readonly coordinator: CollectionCoordinator;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.coordinator = new CollectionCoordinator(
      ctx.storage as unknown as StateStorage,
      (runId) => withCollectionLease(env, "st-george", (signal) => collect(env, runId, signal)),
      (run) => persistSharedRun(env.DATA as unknown as R2BucketLike, run),
      async (salt) => {
        try {
          return await credentialDigest(parseCredential(env.ST_GEORGE_CREDENTIAL_JSON), salt);
        } catch {
          // An unreadable credential is no evidence that it changed.
          return null;
        }
      },
    );
  }
  override async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (request.method !== "POST" || !["/trigger", "/operator-trigger"].includes(path))
      return Response.json({ error: "not-found" }, { status: 404 });
    try {
      const result = await this.coordinator.trigger({
        operatorRequested: path === "/operator-trigger",
      });
      logStGeorgeResult(result);
      return Response.json(result, {
        status:
          result.status === "busy" || result.status === "blocked" || result.status === "paused"
            ? 409
            : result.status === "failed"
              ? 503
              : 200,
      });
    } catch {
      // Never forward provider text, exception details, or credentials to the caller.
      logStGeorgeResult({ status: "failed", reason: "state-unavailable" });
      return Response.json({ status: "failed", reason: "state-unavailable" }, { status: 503 });
    }
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health")
      return Response.json({
        ok: true,
        source: "st-george",
        schemaVersion: env.COLLECTOR_SCHEMA_VERSION,
      });
    if (request.headers.get("upgrade")?.toLowerCase() === "websocket" && url.pathname === "/tcp") {
      return relayTcp(request, env, ctx, url);
    }
    // Collection is requested through the operations API (ADR 0069,
    // 2026-11-08 amendment), which reaches this Worker only over the private
    // `ScheduledCollection` binding. There is no public trigger.
    return Response.json({ error: "not-found" }, { status: 404 });
  },
  async scheduled(controller, env): Promise<void> {
    // A platform retry must not create a second bank login attempt.
    controller.noRetry();
    const state = env.SESSION_STATE.get(env.SESSION_STATE.idFromName("st-george"));
    const response = await state.fetch(new Request("https://state/trigger", { method: "POST" }));
    if (!response.ok) throw new Error("st-george-collection-not-completed");
  },
} satisfies ExportedHandler<Env>;

function collectionConfiguration(env: Env) {
  const credential = parseCredential(env.ST_GEORGE_CREDENTIAL_JSON);
  const egress: string = env.EGRESS_MODE;
  if (egress !== "direct" && egress !== "tamia") throw new Error("invalid-configuration");
  let relay: { relayUrl: string; relayToken: string } | undefined;
  if (egress === "tamia") {
    let url: URL;
    try {
      url = new URL(env.RELAY_PUBLIC_URL);
    } catch {
      throw new Error("invalid-configuration");
    }
    if (
      url.protocol !== "wss:" ||
      url.hostname !== "kogane-st-george-collector.takuanimal.workers.dev" ||
      url.pathname !== "/tcp" ||
      url.port ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !env.RELAY_TOKEN ||
      env.RELAY_TOKEN.length < 32
    )
      throw new Error("invalid-configuration");
    relay = { relayUrl: url.href, relayToken: env.RELAY_TOKEN };
  }
  return { credential, egress, relay };
}

async function collect(env: Env, runId: string, signal: AbortSignal): Promise<CollectionOutput> {
  const diagnostic = createDiagnostics("st-george", runId);
  const { credential, egress, relay } = await diagnostic.step("configuration", () =>
    collectionConfiguration(env),
  );
  const container = getContainer(env.COLLECTOR_CONTAINER, `run-${crypto.randomUUID()}`);
  endOnAbort(signal, () => container.destroy());
  try {
    signal.throwIfAborted();
    await diagnostic.step("container-start", () => container.startAndWaitForPorts());
    signal.throwIfAborted();
    const response = await diagnostic.step("container-request", () =>
      container.fetch(
        new Request("http://container/collect", {
          method: "POST",
          headers: { "content-type": "application/json" },
          // The container's `collector-trace` lines carry this run's id
          // (ADR 0135); its relay URL takes no query.
          body: JSON.stringify({ credential, egress, ...relay, runId }),
        }),
      ),
    );
    const output = await diagnostic.step("browser-collection", async () =>
      parseCollectionOutput(await readBoundedJson(response)),
    );
    if (!response.ok && output.status === "success") throw new Error("container-failed");
    if (output.status === "failed")
      diagnostic.failure("browser-collection", new Error(output.reason));
    diagnostic.finish(output.status);
    return output;
  } catch (error) {
    diagnostic.finish("failed");
    throw error;
  } finally {
    // The process owns the credentials and ephemeral browser; tear it down on every path.
    try {
      await diagnostic.step("container-destroy", () => container.destroy());
    } catch {
      try {
        console.warn(JSON.stringify({ event: "st-george-container-destroy-failed" }));
      } catch {
        /* Logging cannot replace a collected result or original error. */
      }
    }
  }
}

async function readBoundedJson(response: Response): Promise<unknown> {
  const maximumBytes = 2 * 1024 * 1024 + 1024;
  if (!response.body) throw new Error("invalid-snapshot");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maximumBytes) {
        await reader.cancel();
        throw new Error("invalid-snapshot");
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally {
    reader.releaseLock();
  }
}

interface VpcNetworkBinding extends Fetcher {
  connect(address: SocketAddress | string, options?: SocketOptions): Socket;
}
function relayTcp(request: Request, env: Env, ctx: ExecutionContext, url: URL): Response {
  if (!authorized(request, env.RELAY_TOKEN))
    return Response.json({ error: "unauthorized" }, { status: 401 });
  const hostname = url.searchParams.get("host") ?? "";
  const port = url.searchParams.get("port");
  if (!RELAY_HOSTS.has(hostname) || port !== "443")
    return Response.json({ error: "target-denied" }, { status: 403 });
  const pair = new WebSocketPair();
  pair[1].accept();
  startTcpRelay({
    connect: () => (env.TAMIA as VpcNetworkBinding).connect({ hostname, port: 443 }),
    server: pair[1],
    waitUntil: (promise) => ctx.waitUntil(promise),
  });
  return new Response(null, { status: 101, webSocket: pair[0] });
}

/**
 * Private service-binding collection. `operatorRequested` is an accepted
 * operations-API request: the operator's explicit decision to try one login
 * again after a refused or challenged one. The alarm never sets it.
 */
export async function alarmCollection(
  env: Env,
  _cron: string,
  _scheduledTime: number,
  options: { operatorRequested?: boolean } = {},
): Promise<ScheduledResult> {
  try {
    const state = env.SESSION_STATE.get(env.SESSION_STATE.idFromName("st-george"));
    const path = options.operatorRequested ? "/operator-trigger" : "/trigger";
    const response = await state.fetch(new Request(`https://state${path}`, { method: "POST" }));
    return stGeorgeScheduledResult(await response.json());
  } catch (error) {
    return scheduledFailure(error);
  }
}
