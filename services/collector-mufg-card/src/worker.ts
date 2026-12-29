import { recordProviderLogin } from "../../../packages/collection/src/provider-login";
import {
  LoginReadFailure,
  readLogins,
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
import { collect, type Captured, type Failure } from "./collection";
import { CARDS, connectionOf, toConnections, type Connection } from "./connections";
import { persistMufgCardRun } from "./storage";

interface Dependencies {
  launch: typeof openSession;
  persist: typeof persistMufgCardRun;
  cards: typeof CARDS;
}

/** Reads the logins before anything contacts the provider (ADR 0160) and
 * returns the one of this job, or why there is none. */
async function readConnection(
  env: Env,
  cards: typeof CARDS,
  cron: string,
  trace: ReturnType<typeof createTrace>,
  signal: AbortSignal,
): Promise<Connection | Failure> {
  try {
    const connections = toConnections(
      await readLogins({
        // The generated type knows the binding, not the other repository's entrypoint.
        vault: env.LOGIN as unknown as RecludatVault,
        identity: env.IDENTITY,
        trace,
        signal,
      }),
    );
    return connections ? await connectionOf(connections, cards, cron) : "configuration-invalid";
  } catch (error) {
    if (!(error instanceof LoginReadFailure)) throw error;
    return error.code;
  }
}

async function execute(
  env: Env,
  cron: string,
  everyMonth: boolean,
  overrides: Partial<Dependencies>,
): Promise<ScheduledResult> {
  const { launch, persist, cards } = {
    launch: openSession,
    persist: persistMufgCardRun,
    cards: CARDS,
    ...overrides,
  };
  const body = await withCollectionLease(env, "mufg-card", async (signal) => {
    const runId = crypto.randomUUID();
    const trace = createTrace("mufg-card", runId);
    const startedAt = new Date().toISOString();
    const connection = await readConnection(env, cards, cron, trace, signal);
    // The time limit counts from the start of the run: with the wait for the
    // vault on top of it, the lease could end first.
    const outcome =
      typeof connection === "string"
        ? { error: connection }
        : await collect(
            startedAt,
            connection,
            () =>
              launch(
                env.BROWSER,
                connection,
                trace,
                async () => {
                  signal.throwIfAborted();
                  await recordProviderLogin(env.SCHEDULE_DB, "mufg-card", "my-digital-connect");
                  signal.throwIfAborted();
                },
                // Beside the shared emitter, whose containers would be rebuilt for a new kind.
                (line) =>
                  console.log(
                    JSON.stringify({
                      event: "collector-trace",
                      source: "mufg-card",
                      runId,
                      kind: "structure",
                      ...line,
                    }),
                  ),
              ),
            everyMonth,
            Date.now,
            signal,
          );
    signal.throwIfAborted();
    const read = "card" in outcome ? outcome : null;
    const results: Captured[] =
      "card" in outcome
        ? [
            outcome.card.overview,
            ...(outcome.card.listError ? [{ error: outcome.card.listError }] : []),
            ...[...outcome.card.months, ...outcome.card.unconfirmed].map((month) => month.result),
          ]
        : [outcome];
    const errors = results.flatMap((result) => ("error" in result ? [result.error] : []));
    const artifactCount = results.filter((result) => "body" in result).length;
    const summary = {
      runId,
      // Which job it was, without the alias.
      cron,
      status: artifactCount === 0 ? "failed" : errors.length ? "partial" : "success",
      everyMonth,
      artifactCount,
      errors,
      checks: read?.card.checks ?? null,
      closeFailed: read?.closeFailed ?? false,
    };
    try {
      const saved = await persist(env.DATA, {
        runId,
        startedAt,
        completedAt: new Date().toISOString(),
        version: env.COLLECTOR_SCHEMA_VERSION,
        outcome,
      });
      return { ...summary, persistence: saved.outcome };
    } catch {
      return { ...summary, persistence: "failed" };
    }
  });
  console.log(JSON.stringify({ event: "mufg-card-scheduled-collection", ...body }));
  return scheduledResult(body);
}

/** Reads the one card of the job with this trigger. With `everyMonth` the run reads every confirmed month the provider offers. */
export async function alarmCollection(
  env: Env,
  cron: string,
  _scheduledTime: number,
  everyMonth = false,
  overrides: Partial<Dependencies> = {},
): Promise<ScheduledResult> {
  try {
    return await execute(env, cron, everyMonth, overrides);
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
