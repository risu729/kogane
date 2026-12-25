import { recordProviderLogin } from "../../../packages/collection/src/provider-login";
import { withCollectionLease } from "../../../packages/collection/src/schedule-lease";
import {
  scheduledFailure,
  scheduledResult,
  type ScheduledResult,
} from "../../../packages/collection/src/schedule-result";
import { createTrace } from "../../../packages/collector-diagnostics/src/trace";
import { openSession } from "./browser";
import { collect, requestedMonths, SbiBankFailure } from "./collection";
import type { SignPasskey } from "../../../packages/collection/src/passkey-bridge";
import { persistSumishinSbiBankRun } from "./storage";

interface Dependencies {
  /** Signs with the owner's passkey. Nothing supplies it yet (README), and until
   * then a run ends as `not-configured`. */
  sign: SignPasskey | null;
  launch: typeof openSession;
  persist: typeof persistSumishinSbiBankRun;
}

async function execute(
  env: Env,
  everyMonth: boolean,
  overrides: Partial<Dependencies>,
): Promise<ScheduledResult> {
  const { sign, launch, persist } = {
    sign: null,
    launch: openSession,
    persist: persistSumishinSbiBankRun,
    ...overrides,
  };
  const body = await withCollectionLease(env, "sumishin-sbi-bank", async (signal) => {
    const runId = crypto.randomUUID();
    const trace = createTrace("sumishin-sbi-bank", runId);
    const startedAt = new Date().toISOString();
    const data = await collect(
      startedAt,
      requestedMonths(startedAt, everyMonth),
      async (proceed) => {
        if (!sign) throw new SbiBankFailure("not-configured");
        return launch(
          env.BROWSER,
          sign,
          async () => {
            proceed();
            await recordProviderLogin(env.SCHEDULE_DB, "sumishin-sbi-bank", "netbk-web");
            proceed();
          },
          trace,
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
