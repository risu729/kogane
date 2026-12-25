import { withCollectionLease } from "../../../packages/collection/src/schedule-lease";
import {
  scheduledFailure,
  scheduledResult,
  type ScheduledResult,
} from "../../../packages/collection/src/schedule-result";
import { recordProviderLogin } from "../../../packages/collection/src/provider-login";
import { createTrace } from "../../../packages/collector-diagnostics/src/trace";
import { openSession } from "./browser";
import { collect, YodobashiFailure } from "./collection";
import { persistYodobashiRun } from "./storage";

interface Dependencies {
  launch: typeof openSession;
  persist: typeof persistYodobashiRun;
}

function createExecutor(overrides: Partial<Dependencies>) {
  const { launch, persist } = { launch: openSession, persist: persistYodobashiRun, ...overrides };
  return async function execute(env: Env): Promise<ScheduledResult> {
    const body = await withCollectionLease(env, "yodobashi", async (signal) => {
      const runId = crypto.randomUUID();
      const trace = createTrace("yodobashi", runId);
      const startedAt = new Date().toISOString();
      const data = await collect(
        startedAt,
        () => {
          // A new Worker is deployed disabled before the owner provisions either secret.
          const { YODOBASHI_MEMBER_ID: memberId, YODOBASHI_PASSWORD: password } = env;
          if (!memberId || !password) throw new YodobashiFailure("not-configured");
          return launch(
            env.BROWSER,
            {
              memberId,
              password,
              beforeLogin: async () => {
                signal.throwIfAborted();
                await recordProviderLogin(env.SCHEDULE_DB, "yodobashi", "yodobashi-com");
                signal.throwIfAborted();
              },
            },
            trace,
          );
        },
        Date.now,
        signal,
      );
      const summary = {
        runId,
        status: "body" in data.balance ? "success" : "failed",
        error: "error" in data.balance ? data.balance.error : null,
        history: data.history,
        closeFailed: data.closeFailed,
      };
      try {
        const saved = await persist(env.DATA, {
          runId,
          startedAt,
          completedAt: new Date().toISOString(),
          version: env.COLLECTOR_SCHEMA_VERSION,
          ...data,
        });
        return { ...summary, persistence: saved.outcome };
      } catch {
        return { ...summary, persistence: "failed" };
      }
    });
    console.log(JSON.stringify({ event: "yodobashi-scheduled-collection", ...body }));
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
          source: "yodobashi",
          schemaVersion: env.COLLECTOR_SCHEMA_VERSION,
          releaseSha: env.RELEASE_SHA,
        });
      return Response.json({ error: "Not found" }, { status: 404 });
    },
    async alarmCollection(env: Env): Promise<ScheduledResult> {
      return alarmCollection(env, "", 0, overrides);
    },
  } satisfies ExportedHandler<Env> & { alarmCollection(env: Env): Promise<ScheduledResult> };
}
export default createHandler();
