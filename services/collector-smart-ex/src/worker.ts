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
import { collect, SmartExFailure, type Collection } from "./collection";
import { persistSmartExRun, SMART_EX_SOURCE } from "./storage";
import { requestedTargets, type Target } from "./targets";

interface Dependencies {
  launch: typeof openSession;
  persist: typeof persistSmartExRun;
}

/** Reads the login before anything contacts the provider (ADR 0160). */
async function signInAndCollect(
  env: Env,
  targets: readonly Target[],
  signal: AbortSignal,
  trace: ReturnType<typeof createTrace>,
  launch: typeof openSession,
): Promise<Collection> {
  const login = await readPasswordLogin({
    // The generated type knows the binding, not the other repository's entrypoint.
    vault: env.LOGIN as unknown as RecludatVault,
    identity: env.IDENTITY,
    trace,
    signal,
  }).catch((error: unknown) => {
    if (error instanceof LoginReadFailure) return error;
    throw error;
  });
  const beforeLogin = async () => {
    signal.throwIfAborted();
    await recordProviderLogin(env.SCHEDULE_DB, SMART_EX_SOURCE, "smart-ex-web");
    signal.throwIfAborted();
  };
  // The time limit of the collection starts here: waiting for the vault uses none of it.
  return collect(
    new Date().toISOString(),
    targets,
    async () => {
      if (login instanceof LoginReadFailure) throw new SmartExFailure(login.code);
      const { username: memberId, password } = login;
      return launch(env.BROWSER, { memberId, password, beforeLogin }, trace);
    },
    Date.now,
    signal,
  );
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
    const targets = requestedTargets(startedAt, everyMonth);
    const data = await signInAndCollect(env, targets, signal, trace, launch);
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
