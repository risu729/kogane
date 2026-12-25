import { recordProviderLogin } from "../../../packages/collection/src/provider-login";
import { withCollectionLease } from "../../../packages/collection/src/schedule-lease";
import {
  scheduledFailure,
  scheduledResult,
  type ScheduledResult,
} from "../../../packages/collection/src/schedule-result";
import { createTrace } from "../../../packages/collector-diagnostics/src/trace";
import { openSession } from "./browser";
import { collect, type Failure } from "./collection";
import { parseConnections } from "./connections";
import { persistMufgCardRun } from "./storage";

interface Dependencies {
  launch: typeof openSession;
  persist: typeof persistMufgCardRun;
}

async function execute(
  env: Env,
  everyMonth: boolean,
  overrides: Partial<Dependencies>,
): Promise<ScheduledResult> {
  const { launch, persist } = { launch: openSession, persist: persistMufgCardRun, ...overrides };
  const body = await withCollectionLease(env, "mufg-card", async (signal) => {
    const runId = crypto.randomUUID();
    const trace = createTrace("mufg-card", runId);
    const startedAt = new Date().toISOString();
    // The Worker is deployed before the owner sets the secret.
    const secret = env.MUFG_CARD_CONNECTIONS_JSON;
    const connections = secret ? parseConnections(secret) : [];
    const configurationError: Failure | undefined =
      connections === null
        ? "configuration-invalid"
        : connections.length === 0
          ? "not-configured"
          : undefined;
    const data = await collect(
      startedAt,
      connections ?? [],
      (connection) =>
        launch(env.BROWSER, connection, trace, async () => {
          signal.throwIfAborted();
          await recordProviderLogin(env.SCHEDULE_DB, "mufg-card", "my-digital-connect");
          signal.throwIfAborted();
        }),
      everyMonth,
      Date.now,
      signal,
    );
    signal.throwIfAborted();
    const results = data.cards.flatMap((card) => [
      card.overview,
      ...(card.listError ? [{ error: card.listError }] : []),
      ...card.months.map((month) => month.result),
    ]);
    const errors = results.flatMap((result) => ("error" in result ? [result.error] : []));
    if (configurationError) errors.push(configurationError);
    const artifactCount = results.filter((result) => "body" in result).length;
    const outcome = {
      runId,
      status: artifactCount === 0 ? "failed" : errors.length ? "partial" : "success",
      everyMonth,
      cardCount: data.cards.length,
      artifactCount,
      errors,
      // In the order of the secret, without the alias.
      checks: data.cards.map((card) => card.checks),
      closeFailed: data.closeFailed,
    };
    try {
      const saved = await persist(env.DATA, {
        runId,
        startedAt,
        completedAt: new Date().toISOString(),
        version: env.COLLECTOR_SCHEMA_VERSION,
        ...(configurationError ? { configurationError } : {}),
        ...data,
      });
      return { ...outcome, persistence: saved.outcome };
    } catch {
      return { ...outcome, persistence: "failed" };
    }
  });
  console.log(JSON.stringify({ event: "mufg-card-scheduled-collection", ...body }));
  return scheduledResult(body);
}

/** With `everyMonth` the run reads every confirmed month the provider offers. */
export async function alarmCollection(
  env: Env,
  _cron: string,
  _scheduledTime: number,
  everyMonth = false,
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
        source: "mufg-card",
        schemaVersion: env.COLLECTOR_SCHEMA_VERSION,
        releaseSha: env.RELEASE_SHA,
      });
    return Response.json({ error: "Not found" }, { status: 404 });
  },
} satisfies ExportedHandler<Env>;
