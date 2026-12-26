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
import { openSession, type Cookies, type Visit } from "./browser";
import { collect, requestedMonths, SbiBankFailure, type MemberSession } from "./collection";
import { persistSumishinSbiBankRun } from "./storage";

interface Dependencies {
  launch: typeof openSession;
  persist: typeof persistSumishinSbiBankRun;
}

const coded = (error: unknown): never => {
  throw error instanceof LoginReadFailure ? new SbiBankFailure(error.code) : error;
};

/** A second sign-in can take three minutes, and the lease ends after 13. */
const AGAIN_BEFORE_MS = 9.5 * 60_000;

/** Signs in and reads nothing. The answer is where it ended. */
async function signInAgain(
  open: (proceed: () => void) => Promise<MemberSession>,
  signal: AbortSignal,
): Promise<string> {
  let session: MemberSession | undefined;
  try {
    session = await open(() => signal.throwIfAborted());
    await session.signIn();
    return "home";
  } catch (error) {
    return error instanceof SbiBankFailure ? error.code : "run-failed";
  } finally {
    await session?.close().catch(() => {});
  }
}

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
    const visit = (proceed: () => void, how: Visit) =>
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
        how,
      );
    let kept: Cookies | "unread" | undefined;
    const keep = (cookies: Cookies | "unread") => void (kept = cookies);
    const data = await collect(
      startedAt,
      requestedMonths(startedAt, requested),
      (proceed) => visit(proceed, requested ? { owner: { signal, keep } } : {}),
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
    let persistence: string;
    try {
      const saved = await persist(env.DATA, {
        runId,
        startedAt,
        completedAt: new Date().toISOString(),
        version: env.COLLECTOR_SCHEMA_VERSION,
        ...data,
      });
      persistence = saved.outcome;
    } catch {
      persistence = "failed";
    }
    // The owner passed the check once. Does the bank ask a new browser again
    // that has the first one's cookies? They are only in this run's memory.
    const again = async (cookies: Cookies | "unread") => {
      if (cookies === "unread") return "cookies-unread";
      if (!cookies.length) return "no-cookies";
      if (Date.now() - Date.parse(startedAt) >= AGAIN_BEFORE_MS) return "skipped-late";
      return signInAgain((proceed) => visit(proceed, { cookies }), signal);
    };
    return { ...outcome, persistence, ...(kept && { again: await again(kept) }) };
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
