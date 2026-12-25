import { recordProviderLogin } from "../../../packages/collection/src/provider-login";
import {
  LoginReadFailure,
  readPasswordLogin,
  type RecludatVault,
} from "../../../packages/collection/src/recludat-login";
import { withCollectionLease } from "../../../packages/collection/src/schedule-lease";
import {
  scheduledFailure,
  scheduledResult,
  type ScheduledResult,
} from "../../../packages/collection/src/schedule-result";
import { createTrace } from "../../../packages/collector-diagnostics/src/trace";
import { openSession } from "./browser";
import { collect, type Collection } from "./collection";
import { persistWesterPointsRun } from "./storage";

interface Dependencies {
  launch: typeof openSession;
  persist: typeof persistWesterPointsRun;
}

/** Reads the login before anything contacts the provider (ADR 0160). */
async function signInAndCollect(
  env: Env,
  signal: AbortSignal,
  trace: ReturnType<typeof createTrace>,
  launch: typeof openSession,
): Promise<Collection> {
  let login: Awaited<ReturnType<typeof readPasswordLogin>>;
  try {
    login = await readPasswordLogin({
      // The generated type knows the binding, not the other repository's entrypoint.
      vault: env.LOGIN as unknown as RecludatVault,
      identity: env.IDENTITY,
      trace,
      signal,
    });
  } catch (error) {
    if (!(error instanceof LoginReadFailure)) throw error;
    return { result: { error: error.code }, closeFailed: false };
  }
  const { username: westerId, password } = login;
  const beforeLogin = async () => {
    signal.throwIfAborted();
    await recordProviderLogin(env.SCHEDULE_DB, "wester", "wester-web");
    signal.throwIfAborted();
  };
  // The time limit of the collection starts here: waiting for the vault uses none of it.
  return collect(
    new Date().toISOString(),
    () => launch(env.BROWSER, { westerId, password, beforeLogin }, trace),
    Date.now,
    signal,
  );
}

async function execute(env: Env, overrides: Partial<Dependencies>): Promise<ScheduledResult> {
  const { launch, persist } = {
    launch: openSession,
    persist: persistWesterPointsRun,
    ...overrides,
  };
  const body = await withCollectionLease(env, "wester-points", async (signal) => {
    const runId = crypto.randomUUID();
    const trace = createTrace("wester-points", runId);
    const startedAt = new Date().toISOString();
    const data = await signInAndCollect(env, signal, trace, launch);
    signal.throwIfAborted();
    const outcome = {
      runId,
      status: "error" in data.result ? "failed" : "success",
      ...("error" in data.result ? { error: data.result.error } : {}),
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
  console.log(JSON.stringify({ event: "wester-points-scheduled-collection", ...body }));
  return scheduledResult(body);
}

export async function alarmCollection(
  env: Env,
  _cron: string,
  _scheduledTime: number,
  overrides: Partial<Dependencies> = {},
): Promise<ScheduledResult> {
  try {
    return await execute(env, overrides);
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
        source: "wester-points",
        schemaVersion: env.COLLECTOR_SCHEMA_VERSION,
        releaseSha: env.RELEASE_SHA,
      });
    return Response.json({ error: "Not found" }, { status: 404 });
  },
} satisfies ExportedHandler<Env>;
