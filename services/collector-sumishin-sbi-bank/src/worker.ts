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
import { collect, requestedMonths, SbiBankFailure } from "./collection";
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
  everyMonth: boolean,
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
    const data = await collect(
      startedAt,
      requestedMonths(startedAt, everyMonth),
      (proceed) =>
        launch(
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
        ),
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
  console.log(JSON.stringify({ event: "sumishin-sbi-bank-scheduled-collection", ...body }));
  return scheduledResult(body);
}

/** `everyMonth` reads all months the statement page offers instead of the recent ones. */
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
        source: "sumishin-sbi-bank",
        schemaVersion: env.COLLECTOR_SCHEMA_VERSION,
        releaseSha: env.RELEASE_SHA,
      });
    return Response.json({ error: "Not found" }, { status: 404 });
  },
} satisfies ExportedHandler<Env>;
