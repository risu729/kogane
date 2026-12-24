import { recordProviderLogin } from "../../../packages/collection/src/provider-login";
import { withCollectionLease } from "../../../packages/collection/src/schedule-lease";
import {
  scheduledFailure,
  scheduledResult,
  type ScheduledResult,
} from "../../../packages/collection/src/schedule-result";
import { createTrace } from "../../../packages/collector-diagnostics/src/trace";
import { openSession } from "./browser";
import { collect, JmbFailure } from "./collection";
import { readPasskey } from "./passkey";
import { persistJalMileageBankRun } from "./storage";

interface Dependencies {
  launch: typeof openSession;
  persist: typeof persistJalMileageBankRun;
}

async function execute(env: Env, overrides: Partial<Dependencies>): Promise<ScheduledResult> {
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
    const data = await collect(
      startedAt,
      () => {
        // The Worker is deployed before the owner sets the secret.
        const passkey = readPasskey(env.JMB_PASSKEY_JSON ?? "");
        if (!passkey) throw new JmbFailure("not-configured");
        return launch(
          env.BROWSER,
          passkey,
          async () => {
            signal.throwIfAborted();
            await recordProviderLogin(env.SCHEDULE_DB, "jal", "jmb-web");
            signal.throwIfAborted();
          },
          trace,
          (code) => void answers.push(code),
        );
      },
      Date.now,
      signal,
    );
    signal.throwIfAborted();
    const outcome = {
      runId,
      status: "error" in data.result ? "failed" : "success",
      ...("error" in data.result
        ? { error: data.result.error }
        : { expiryDisplay: data.result.expiryDisplay }),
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

export async function alarmCollection(
  env: Env,
  _cron: string,
  _scheduledTime: number,
  overrides: Partial<Dependencies> = {},
): Promise<ScheduledResult> {
  try {
    return await execute(env, overrides);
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
