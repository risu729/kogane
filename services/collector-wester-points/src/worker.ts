import type { SignPasskey } from "../../../packages/collection/src/passkey";
import { recordProviderLogin } from "../../../packages/collection/src/provider-login";
import {
  LoginReadFailure,
  readAssertion,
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
import { collect, WesterFailure, type Collection } from "./collection";
import { requestedMonths } from "./history";
import { persistWesterPointsRun } from "./storage";

interface Dependencies {
  launch: typeof openSession;
  persist: typeof persistWesterPointsRun;
}

/** The sign-in form asks for the passkey by itself, and the vault signs that
 * request (ADR 0160). No WESTER ID or password is read. */
function signInAndCollect(
  env: Env,
  startedAt: string,
  everyMonth: boolean,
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
      throw error instanceof LoginReadFailure ? new WesterFailure(error.code) : error;
    }
  };
  const beforeLogin = async () => {
    signal.throwIfAborted();
    await recordProviderLogin(env.SCHEDULE_DB, "wester", "wester-web");
    signal.throwIfAborted();
  };
  return collect(
    startedAt,
    requestedMonths(startedAt, everyMonth),
    () => launch(env.BROWSER, { sign, beforeLogin }, trace),
    Date.now,
    signal,
  );
}

async function execute(
  env: Env,
  everyMonth: boolean,
  overrides: Partial<Dependencies>,
): Promise<ScheduledResult> {
  const { launch, persist } = {
    launch: openSession,
    persist: persistWesterPointsRun,
    ...overrides,
  };
  const body = await withCollectionLease(env, "wester-points", async (signal) => {
    const runId = crypto.randomUUID();
    const trace = createTrace("wester-points", runId);
    const startedAt = new Date().toISOString();
    const data = await signInAndCollect(env, startedAt, everyMonth, signal, trace, launch);
    signal.throwIfAborted();
    const historyErrors = data.history.flatMap((row) => ("error" in row ? [row.error] : []));
    const outcome = {
      runId,
      // Without the balance the job counts as failed, also when months were
      // stored: that is how a new kind of point gets noticed.
      status: "error" in data.result ? "failed" : historyErrors.length ? "partial" : "success",
      ...("error" in data.result ? { error: data.result.error } : {}),
      historyCount: data.history.length - historyErrors.length,
      historyErrors: [...new Set(historyErrors)],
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

/** `everyMonth` reads all months the history offers instead of the recent ones. */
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
        source: "wester-points",
        schemaVersion: env.COLLECTOR_SCHEMA_VERSION,
        releaseSha: env.RELEASE_SHA,
      });
    return Response.json({ error: "Not found" }, { status: 404 });
  },
} satisfies ExportedHandler<Env>;
