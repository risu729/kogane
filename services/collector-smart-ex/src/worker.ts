import { recordProviderLogin } from "../../../packages/collection/src/provider-login";
import { withCollectionLease } from "../../../packages/collection/src/schedule-lease";
import {
  scheduledFailure,
  scheduledResult,
  type ScheduledResult,
} from "../../../packages/collection/src/schedule-result";
import { createTrace } from "../../../packages/collector-diagnostics/src/trace";
import { openSession } from "./browser";
import { collect, SmartExFailure } from "./collection";
import { persistSmartExRun, SMART_EX_SOURCE } from "./storage";
import { requestedTargets } from "./targets";

interface Dependencies {
  launch: typeof openSession;
  persist: typeof persistSmartExRun;
}

async function execute(
  env: Env,
  everyMonth: boolean,
  overrides: Partial<Dependencies>,
): Promise<ScheduledResult> {
  const { launch, persist } = { launch: openSession, persist: persistSmartExRun, ...overrides };
  const body = await withCollectionLease(env, SMART_EX_SOURCE, async (signal) => {
    const runId = crypto.randomUUID();
    const trace = createTrace(SMART_EX_SOURCE, runId);
    const startedAt = new Date().toISOString();
    const data = await collect(
      startedAt,
      requestedTargets(startedAt, everyMonth),
      () => {
        // The Worker is deployed before the owner sets either secret.
        const { SMART_EX_ID: memberId, SMART_EX_PASSWORD: password } = env;
        if (!memberId || !password) throw new SmartExFailure("not-configured");
        return launch(
          env.BROWSER,
          {
            memberId,
            password,
            beforeLogin: async () => {
              signal.throwIfAborted();
              await recordProviderLogin(env.SCHEDULE_DB, SMART_EX_SOURCE, "smart-ex-web");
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
    const outcome = {
      runId,
      status: artifactCount === 0 ? "failed" : errors.length ? "partial" : "success",
      artifactCount,
      errors,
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
      return { ...outcome, persistence: saved.outcome };
    } catch {
      return { ...outcome, persistence: "failed" };
    }
  });
  console.log(JSON.stringify({ event: "smart-ex-scheduled-collection", ...body }));
  return scheduledResult(body);
}

/** `everyMonth` reads all months the history page offers instead of the recent ones. */
export async function alarmCollection(
  env: Env,
  everyMonth: boolean,
  overrides: Partial<Dependencies> = {},
): Promise<ScheduledResult> {
  try {
    return await execute(env, everyMonth, overrides);
  } catch (error) {
    return scheduledFailure(error);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health" && !url.search)
      return Response.json({
        ok: true,
        source: SMART_EX_SOURCE,
        schemaVersion: env.COLLECTOR_SCHEMA_VERSION,
        releaseSha: env.RELEASE_SHA,
      });
    return Response.json({ error: "Not found" }, { status: 404 });
  },
} satisfies ExportedHandler<Env>;
