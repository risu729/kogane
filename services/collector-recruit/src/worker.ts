import { withCollectionLease } from "../../../packages/collection/src/schedule-lease";
import {
  scheduledFailure,
  scheduledResult,
  type ScheduledResult,
} from "../../../packages/collection/src/schedule-result";
import type { SignPasskey } from "../../../packages/collection/src/passkey";
import { recordProviderLogin } from "../../../packages/collection/src/provider-login";
import {
  LoginReadFailure,
  readAssertion,
  type RecludatVault,
} from "../../../packages/collection/src/recludat-login";
import { createTrace } from "../../../packages/collector-diagnostics/src/trace";
import { openSession } from "./browser";
import { collect, RecruitFailure, type Collection } from "./collection";
import { sourceForCron, type Source } from "./inquiry";
import { persistRecruitRun } from "./storage";

interface Dependencies {
  launch: typeof openSession;
  persist: typeof persistRecruitRun;
}

/** The login page asks for the passkey by itself, and the vault signs that
 * request (ADR 0160). No username or password is read. */
function signInAndCollect(
  env: Env,
  source: Source,
  startedAt: string,
  signal: AbortSignal,
  trace: ReturnType<typeof createTrace>,
  launch: typeof openSession,
): Promise<Collection> {
  const vault = {
    // The generated type knows the binding, not the other repository's entrypoint.
    vault: env.LOGIN as unknown as RecludatVault,
    identity: env.IDENTITY,
    trace,
    signal,
  };
  const sign: SignPasskey = async ({ request }) => {
    try {
      return await readAssertion(vault, request);
    } catch (error) {
      throw error instanceof LoginReadFailure ? new RecruitFailure(error.code) : error;
    }
  };
  const beforeLogin = async () => {
    signal.throwIfAborted();
    await recordProviderLogin(env.SCHEDULE_DB, source, "recruit-id");
    signal.throwIfAborted();
  };
  return collect(
    source,
    startedAt,
    () => launch(env.BROWSER, source, { sign, beforeLogin }, trace),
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
    const data = await signInAndCollect(env, source, startedAt, signal, trace, launch);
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
