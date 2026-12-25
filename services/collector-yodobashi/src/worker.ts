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
import { persistYodobashiRun } from "./storage";

interface Dependencies {
  launch: typeof openSession;
  persist: typeof persistYodobashiRun;
}

function createExecutor(overrides: Partial<Dependencies>) {
  const { launch, persist } = { launch: openSession, persist: persistYodobashiRun, ...overrides };
  /** Reads the login before anything contacts the provider (ADR 0160). */
  async function signInAndCollect(
    env: Env,
    signal: AbortSignal,
    trace: ReturnType<typeof createTrace>,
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
      return { balance: { error: error.code }, history: "not-attempted", closeFailed: false };
    }
    const { username: memberId, password } = login;
    const beforeLogin = async () => {
      signal.throwIfAborted();
      await recordProviderLogin(env.SCHEDULE_DB, "yodobashi", "yodobashi-com");
      signal.throwIfAborted();
    };
    // The time limit of the collection starts here: waiting for the vault uses none of it.
    return collect(
      new Date().toISOString(),
      () => launch(env.BROWSER, { memberId, password, beforeLogin }, trace),
      Date.now,
      signal,
    );
  }
  return async function execute(env: Env): Promise<ScheduledResult> {
    const body = await withCollectionLease(env, "yodobashi", async (signal) => {
      const runId = crypto.randomUUID();
      const trace = createTrace("yodobashi", runId);
      const startedAt = new Date().toISOString();
      const data = await signInAndCollect(env, signal, trace);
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
