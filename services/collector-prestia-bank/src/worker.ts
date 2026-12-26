import {
  CollectionLeaseAbort,
  withCollectionLease,
} from "../../../packages/collection/src/schedule-lease";
import {
  scheduledFailure,
  scheduledResult,
  type ScheduledResult,
} from "../../../packages/collection/src/schedule-result";
import {
  LoginReadFailure,
  type LoginReadCode,
  readPasswordLogin,
  type RecludatVault,
} from "../../../packages/collection/src/recludat-login";
import { collectPrestiaBank, safePrestiaBankError, type PrestiaBankCollection } from "./client";
import { persistPrestiaBankRun } from "./storage";
import { createTrace } from "../../../packages/collector-diagnostics/src/trace";
import { recordProviderLogin } from "../../../packages/collection/src/provider-login";
type Dependencies = { collect: typeof collectPrestiaBank; persist: typeof persistPrestiaBankRun };
/** Module-only executor factory, shared by scheduled/RPC collection and synthetic tests. */
export function createCollection(overrides: Partial<Dependencies> = {}) {
  const deps: Dependencies = {
    collect: collectPrestiaBank,
    persist: persistPrestiaBankRun,
    ...overrides,
  };
  async function execute(env: Env, options: { everyStatement?: boolean } = {}) {
    const result = await withCollectionLease(env, "prestia-bank", async (signal) => {
      const runId = crypto.randomUUID(),
        startedAt = new Date().toISOString();
      let collection: PrestiaBankCollection | undefined, errorCode: string | undefined;
      let loginError: LoginReadCode | undefined;
      // Every provider request writes a `collector-trace` line (ADR 0135).
      const trace = createTrace("prestia-bank", runId);
      try {
        // Read before anything contacts the bank (ADR 0160).
        const { username, password } = await readPasswordLogin({
          // The generated type knows the binding, not the other repository's entrypoint.
          vault: env.LOGIN as unknown as RecludatVault,
          identity: env.IDENTITY,
          trace,
          signal,
        });
        collection = await trace.op("collect", () =>
          deps.collect(
            {
              userId: username,
              password,
              userAgent: env.PRESTIA_BANK_USER_AGENT,
              beforeLogin: () => recordProviderLogin(env.SCHEDULE_DB, "prestia-bank", "mobile-app"),
              everyStatement: options.everyStatement ?? false,
            },
            trace.fetch((input, init) => fetch(input, init)),
          ),
        );
      } catch (error) {
        // The lease ended while the vault was read. Nothing was asked of the bank.
        if (error instanceof CollectionLeaseAbort) throw error;
        if (error instanceof LoginReadFailure) loginError = error.code;
        errorCode = loginError ?? safePrestiaBankError(error);
      }
      const unitFailures = collection
        ? collection.activity.filter((entry) => entry.body === undefined).length +
          (collection.activityError ? 1 : 0) +
          (collection.statementError ? 1 : 0)
        : 0;
      const status = !collection ? "failed" : unitFailures ? "partial" : "success",
        artifactCount = collection
          ? 1 +
            collection.activity.filter((entry) => entry.body !== undefined).length +
            collection.statements.length
          : 0;
      try {
        const persisted = await deps.persist(env.DATA, {
          runId,
          startedAt,
          completedAt: new Date().toISOString(),
          version: env.COLLECTOR_SCHEMA_VERSION,
          ...(loginError ? { loginError } : {}),
          ...(collection
            ? {
                body: collection.body,
                signoffFailed: collection.signoffFailed,
                activity: collection.activity,
                ...(collection.activityError ? { activityError: collection.activityError } : {}),
                statements: collection.statements,
                ...(collection.statementError ? { statementError: collection.statementError } : {}),
              }
            : {}),
        });
        const complete = ["persisted", "already_persisted"].includes(persisted.outcome);
        return {
          httpStatus: !complete || !collection ? 502 : 200,
          body: {
            runId,
            status,
            persistence: persisted.outcome,
            artifactCount,
            ...(collection
              ? {
                  accountCount: collection.accountCount,
                  foreignCurrencyCount: collection.foreignCurrencyCount,
                  aggregateCount: collection.aggregateCount,
                  monthlyAverageCount: collection.monthlyAverageCount,
                  activityAccountCount: collection.activity.length,
                  activityRowCount: collection.activity.reduce(
                    (sum, entry) => sum + (entry.rowCount ?? 0),
                    0,
                  ),
                  activitySkippedCount: collection.activitySkippedCount,
                  // Closed codes only, one per failed account, never an account number.
                  activityErrors: [
                    ...(collection.activityError ? [collection.activityError] : []),
                    ...collection.activity.flatMap((entry) =>
                      entry.errorCode ? [entry.errorCode] : [],
                    ),
                  ],
                  statementCount: collection.statements.length,
                  statementListedCount: collection.statementListedCount,
                  statementFullWalk: collection.statementFullWalk,
                  statementMessageCodes: collection.statementMessageCodes,
                  ...(collection.statementError
                    ? { statementError: collection.statementError }
                    : {}),
                  signoffFailed: collection.signoffFailed,
                }
              : {}),
            ...(errorCode ? { error: errorCode } : {}),
          },
        };
      } catch {
        return {
          httpStatus: 502,
          body: {
            runId,
            status,
            artifactCount,
            persistence: "failed",
            error: "persistence-failed",
          },
        };
      }
    });
    // One closed result line per run, whichever entrypoint started it: the
    // Processor alarm's `alarmCollection` returns only `collection_failed`, so
    // the run's closed `error` code reaches a log only here.
    console.log(JSON.stringify({ event: "prestia-bank-scheduled-collection", ...result.body }));
    return result;
  }
  return execute;
}
export function createHandler(overrides: Partial<Dependencies> = {}) {
  const execute = createCollection(overrides);
  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname === "/health" && !url.search)
        return Response.json({
          ok: true,
          source: "prestia-bank",
          schemaVersion: env.COLLECTOR_SCHEMA_VERSION,
          releaseSha: env.RELEASE_SHA,
        });
      return Response.json({ error: "Not found" }, { status: 404 });
    },
    async alarmCollection(env: Env, everyStatement = false): Promise<ScheduledResult> {
      const result = await execute(env, { everyStatement });
      return scheduledResult(result.body);
    },
  } satisfies ExportedHandler<Env> & {
    alarmCollection(env: Env, everyStatement?: boolean): Promise<ScheduledResult>;
  };
}
export default createHandler();
export async function alarmCollection(
  env: Env,
  _cron: string,
  _scheduledTime: number,
  everyStatement = false,
): Promise<ScheduledResult> {
  try {
    return await createHandler().alarmCollection(env, everyStatement);
  } catch (error) {
    return scheduledFailure(error);
  }
}
