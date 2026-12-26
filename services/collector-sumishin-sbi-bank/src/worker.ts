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
import { openSession, type Cookies } from "./browser";
import { collect, requestedMonths, SbiBankFailure } from "./collection";
import { loadCookies, saveCookies } from "./cookies";
import { persistSumishinSbiBankRun } from "./storage";

interface Dependencies {
  launch: typeof openSession;
  persist: typeof persistSumishinSbiBankRun;
}

const coded = (error: unknown): never => {
  throw error instanceof LoginReadFailure ? new SbiBankFailure(error.code) : error;
};

async function execute(
  env: Env,
  requested: boolean,
  overrides: Partial<Dependencies>,
): Promise<ScheduledResult> {
  const { launch, persist } = {
    launch: openSession,
    persist: persistSumishinSbiBankRun,
    ...overrides,
  };
  const body = await withCollectionLease(env, "sumishin-sbi-bank", async (signal) => {
    const runId = crypto.randomUUID();
    const trace = createTrace("sumishin-sbi-bank", runId);
    const startedAt = new Date().toISOString();
    const options = {
      // The generated type knows the binding, not the other repository's entrypoint.
      vault: env.LOGIN as unknown as RecludatVault,
      identity: env.IDENTITY,
      trace,
      signal,
    };
    const stored = await loadCookies(env);
    let saved = false;
    const keep = async (cookies: Cookies | "unread") => {
      if (cookies === "unread" || !cookies.length || signal.aborted) return;
      saved = (await saveCookies(env, cookies)) || saved;
    };
    const data = await collect(
      startedAt,
      requestedMonths(startedAt, requested),
      async (proceed) => {
        // The bank asks a browser it does not know for a call, which only the
        // owner can take. So nothing is signed for a run that has no cookies.
        if (!requested && typeof stored === "string") throw new SbiBankFailure(`cookies-${stored}`);
        return launch(
          env.BROWSER,
          ({ request }) => {
            proceed();
            return readAssertion(options, request).catch(coded);
          },
          async () => {
            proceed();
            await recordProviderLogin(env.SCHEDULE_DB, "sumishin-sbi-bank", "netbk-web");
            proceed();
          },
          trace,
          {
            ...(typeof stored !== "string" && { cookies: stored }),
            keep,
            ...(requested && { owner: signal }),
          },
        );
      },
      Date.now,
      signal,
    );
    signal.throwIfAborted();
    const results = [data.balance, ...data.activity, data.points];
    const errors = results.flatMap((result) => ("error" in result ? [result.error] : []));
    const activityErrors = data.activity.filter((result) => "error" in result).length;
    const outcome = {
      runId,
      status: !errors.length ? "success" : errors.length === results.length ? "failed" : "partial",
      errors: [...new Set(errors)],
      activityCount: data.activity.length - activityErrors,
      closeFailed: data.closeFailed,
      cookiesLoaded: typeof stored === "string" ? stored : "loaded",
      cookiesSaved: saved,
    };
    let persistence: string;
    try {
      const written = await persist(env.DATA, {
        runId,
        startedAt,
        completedAt: new Date().toISOString(),
        version: env.COLLECTOR_SCHEMA_VERSION,
        ...data,
      });
      persistence = written.outcome;
    } catch {
      persistence = "failed";
    }
    return { ...outcome, persistence };
  });
  console.log(JSON.stringify({ event: "sumishin-sbi-bank-scheduled-collection", ...body }));
  return scheduledResult(body);
}

/** A `requested` run reads all months the statement page offers instead of the
 * recent ones, and waits for the owner when the bank asks for a further check. */
export async function alarmCollection(
  env: Env,
  requested: boolean,
  overrides: Partial<Dependencies> = {},
): Promise<ScheduledResult> {
  try {
    return await execute(env, requested, overrides);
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
        source: "sumishin-sbi-bank",
        schemaVersion: env.COLLECTOR_SCHEMA_VERSION,
        releaseSha: env.RELEASE_SHA,
      });
    return Response.json({ error: "Not found" }, { status: 404 });
  },
} satisfies ExportedHandler<Env>;
