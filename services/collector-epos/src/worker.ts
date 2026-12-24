import { withCollectionLease } from "../../../packages/collection/src/schedule-lease";
import {
  scheduledFailure,
  scheduledResult,
  type ScheduledResult,
} from "../../../packages/collection/src/schedule-result";
import { recordProviderLogin } from "../../../packages/collection/src/provider-login";
import { createTrace } from "../../../packages/collector-diagnostics/src/trace";
import { openSession } from "./browser";
import { collect, EposFailure } from "./collection";
import { persistEposRun } from "./storage";

interface Dependencies {
  launch: typeof openSession;
  persist: typeof persistEposRun;
}

function createExecutor(overrides: Partial<Dependencies>) {
  const { launch, persist } = { launch: openSession, persist: persistEposRun, ...overrides };
  return async function execute(env: Env): Promise<ScheduledResult> {
    const body = await withCollectionLease(env, "epos", async (signal) => {
      const runId = crypto.randomUUID();
      const trace = createTrace("epos", runId);
      const startedAt = new Date().toISOString();
      const data = await collect(
        startedAt,
        () => {
          // A new Worker is deployed disabled before the owner provisions either secret.
          const { EPOS_USER_ID: userId, EPOS_PASSWORD: password } = env;
          if (!userId || !password) throw new EposFailure("not-configured");
          return launch(
            env.BROWSER,
            {
              userId,
              password,
              beforeLogin: async () => {
                signal.throwIfAborted();
                await recordProviderLogin(env.SCHEDULE_DB, "epos", "epos-net");
                signal.throwIfAborted();
              },
            },
            trace,
          );
        },
        Date.now,
        signal,
      );
      signal.throwIfAborted();
      const errors = data.results.flatMap((result) => ("error" in result ? [result.error] : []));
      const artifactCount = data.results.length - errors.length;
      const status = artifactCount === 0 ? "failed" : errors.length ? "partial" : "success";
      try {
        const saved = await persist(env.DATA, {
          runId,
          startedAt,
          completedAt: new Date().toISOString(),
          version: env.COLLECTOR_SCHEMA_VERSION,
          ...data,
        });
        return {
          runId,
          status,
          artifactCount,
          errors,
          closeFailed: data.closeFailed,
          persistence: saved.outcome,
        };
      } catch {
        return {
          runId,
          status,
          artifactCount,
          errors,
          closeFailed: data.closeFailed,
          persistence: "failed",
        };
      }
    });
    console.log(JSON.stringify({ event: "epos-scheduled-collection", ...body }));
    return scheduledResult(body);
  };
}
export async function alarmCollection(
  env: Env,
  _cron: string,
  _scheduledTime: number,
  overrides: Partial<Dependencies> = {},
) {
  try {
    return await createExecutor(overrides)(env);
  } catch (error) {
    return scheduledFailure(error);
  }
}

export function createHandler(overrides: Partial<Dependencies> = {}) {
  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname === "/health" && !url.search)
        return Response.json({
          ok: true,
          source: "epos",
          schemaVersion: env.COLLECTOR_SCHEMA_VERSION,
          releaseSha: env.RELEASE_SHA,
        });
      return Response.json({ error: "Not found" }, { status: 404 });
    },
    async alarmCollection(env: Env): Promise<ScheduledResult> {
      return alarmCollection(env, "", 0, overrides);
    },
    async scheduled(controller: ScheduledController, env: Env): Promise<void> {
      controller.noRetry();
      if ((await createExecutor(overrides)(env)).status !== "completed")
        throw new Error("epos-scheduled-collection-failed");
    },
  } satisfies ExportedHandler<Env> & { alarmCollection(env: Env): Promise<ScheduledResult> };
}
export default createHandler();
