import { withCollectionLease } from "../../../packages/collection/src/schedule-lease";
import {
  scheduledFailure,
  scheduledResult,
  type ScheduledResult,
} from "../../../packages/collection/src/schedule-result";
import { recordProviderLogin } from "../../../packages/collection/src/provider-login";
import {
  LoginReadFailure,
  readPasswordLogin,
  type RecludatVault,
} from "../../../packages/collection/src/recludat-login";
import { createTrace } from "../../../packages/collector-diagnostics/src/trace";
import { openSession } from "./browser";
import { collect, type Collection } from "./collection";
import { sourceForCron, type Source } from "./inquiry";
import { persistRecruitRun } from "./storage";

interface Dependencies {
  launch: typeof openSession;
  persist: typeof persistRecruitRun;
}

/** Reads the login before anything contacts the provider (ADR 0160). */
async function signInAndCollect(
  env: Env,
  source: Source,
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
    return { error: error.code, closeFailed: false };
  }
  const { username: email, password } = login;
  const beforeLogin = async () => {
    signal.throwIfAborted();
    await recordProviderLogin(env.SCHEDULE_DB, source, "recruit-id");
    signal.throwIfAborted();
  };
  // The time limit of the collection starts here: waiting for the vault uses none of it.
  return collect(
    source,
    new Date().toISOString(),
    () => launch(env.BROWSER, source, { email, password, beforeLogin }, trace),
    Date.now,
    signal,
  );
}

async function execute(
  env: Env,
  source: Source,
  overrides: Partial<Dependencies>,
): Promise<ScheduledResult> {
  const { launch, persist } = { launch: openSession, persist: persistRecruitRun, ...overrides };
  const body = await withCollectionLease(env, source, async (signal) => {
    const runId = crypto.randomUUID();
    const trace = createTrace(source, runId);
    const startedAt = new Date().toISOString();
    const data = await signInAndCollect(env, source, signal, trace, launch);
    signal.throwIfAborted();
    const outcome = {
      runId,
      source,
      status: "error" in data ? "failed" : "success",
      ...("error" in data ? { error: data.error } : {}),
      closeFailed: data.closeFailed,
    };
    try {
      const saved = await persist(env.DATA, {
        ...data,
        source,
        runId,
        startedAt,
        completedAt: new Date().toISOString(),
        version: env.COLLECTOR_SCHEMA_VERSION,
      });
      return { ...outcome, persistence: saved.outcome };
    } catch {
      return { ...outcome, persistence: "failed" };
    }
  });
  console.log(JSON.stringify({ event: "recruit-scheduled-collection", ...body }));
  return scheduledResult(body);
}

export async function alarmCollection(
  env: Env,
  cron: string,
  _scheduledTime: number,
  overrides: Partial<Dependencies> = {},
): Promise<ScheduledResult> {
  const source = sourceForCron(cron);
  if (source === null) return { status: "failed", runIds: [], failureCode: "invalid_schedule" };
  try {
    return await execute(env, source, overrides);
  } catch (error) {
    return scheduledFailure(error);
  }
}

/** The Worker has no trigger of its own: only `GET /health` is public, and a
 * collection starts through the private `ScheduledCollection` entrypoint. */
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health" && !url.search)
      return Response.json({
        ok: true,
        source: "recruit",
        schemaVersion: env.COLLECTOR_SCHEMA_VERSION,
        releaseSha: env.RELEASE_SHA,
      });
    return Response.json({ error: "Not found" }, { status: 404 });
  },
} satisfies ExportedHandler<Env>;
