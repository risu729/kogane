import { recordProviderLogin } from "../../../packages/collection/src/provider-login";
import {
  LoginReadFailure,
  readAssertion,
  readPasskeyUsername,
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
import { requestedMonths } from "./activity";
import { collect, JmbFailure, type Collection } from "./collection";
import { persistJalMileageBankRun } from "./storage";

interface Dependencies {
  launch: typeof openSession;
  persist: typeof persistJalMileageBankRun;
}

const coded = (error: unknown): never => {
  throw error instanceof LoginReadFailure ? new JmbFailure(error.code) : error;
};

/**
 * Reads the member number before anything contacts the provider, and has the
 * vault sign when the page asks for the passkey (ADR 0160).
 */
async function signInAndCollect(
  env: Env,
  everyMonth: boolean,
  signal: AbortSignal,
  trace: ReturnType<typeof createTrace>,
  launch: typeof openSession,
  onAnswer: (code: string) => void,
): Promise<Collection> {
  const options = {
    // The generated type knows the binding, not the other repository's entrypoint.
    vault: env.LOGIN as unknown as RecludatVault,
    identity: env.IDENTITY,
    trace,
    signal,
  };
  const memberNumber = await readPasskeyUsername(options).catch((error: unknown) => {
    if (error instanceof LoginReadFailure) return error;
    throw error;
  });
  // The time limit of the collection starts here: waiting for the member number uses none of it.
  const startedAt = new Date().toISOString();
  return collect(
    startedAt,
    { months: requestedMonths(startedAt, everyMonth), whole: everyMonth },
    async (proceed) => {
      if (memberNumber instanceof LoginReadFailure) throw new JmbFailure(memberNumber.code);
      return launch(
        env.BROWSER,
        {
          memberNumber,
          sign: ({ request }) => readAssertion(options, request).catch(coded),
          beforeLogin: async () => {
            proceed();
            await recordProviderLogin(env.SCHEDULE_DB, "jal", "jmb-web");
            proceed();
          },
        },
        trace,
        onAnswer,
      );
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
  const { launch, persist } = {
    launch: openSession,
    persist: persistJalMileageBankRun,
    ...overrides,
  };
  const body = await withCollectionLease(env, "jal-mileage-bank", async (signal) => {
    const runId = crypto.randomUUID();
    const trace = createTrace("jal-mileage-bank", runId);
    const startedAt = new Date().toISOString();
    const answers: string[] = [];
    const data = await signInAndCollect(
      env,
      everyMonth,
      signal,
      trace,
      launch,
      (code) => void answers.push(code),
    );
    signal.throwIfAborted();
    const activityErrors = data.activity.flatMap((row) => ("error" in row ? [row.error] : []));
    const outcome = {
      runId,
      status:
        "body" in data.result && !activityErrors.length
          ? "success"
          : "error" in data.result && activityErrors.length === data.activity.length
            ? "failed"
            : "partial",
      ...("error" in data.result
        ? { error: data.result.error }
        : { expiryDisplay: data.result.expiryDisplay }),
      activityCount: data.activity.length - activityErrors.length,
      activityErrors: [...new Set(activityErrors)],
      loginAnswers: answers,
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
  console.log(JSON.stringify({ event: "jal-mileage-bank-scheduled-collection", ...body }));
  return scheduledResult(body);
}

/** `everyMonth` reads all months the activity offers instead of the recent ones. */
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
        source: "jal-mileage-bank",
        schemaVersion: env.COLLECTOR_SCHEMA_VERSION,
        releaseSha: env.RELEASE_SHA,
      });
    return Response.json({ error: "Not found" }, { status: 404 });
  },
} satisfies ExportedHandler<Env>;
