import {
  LoginReadFailure,
  type LoginReadCode,
  readPasswordLogin,
  type RecludatVault,
} from "../../../packages/collection/src/recludat-login";
import {
  CollectionLeaseAbort,
  withCollectionLease,
} from "../../../packages/collection/src/schedule-lease";
import {
  scheduledFailure,
  scheduledResult,
  type ScheduledResult,
} from "../../../packages/collection/src/schedule-result";
import { collectMizuho, safeMizuhoErrorCode, type MizuhoCollection } from "./client";
import { loginMizuho } from "./login";
import {
  logMizuhoPhase,
  logMizuhoRecord,
  mizuhoCoverageDiagnostic,
  mizuhoLoginDiagnostic,
  type MizuhoPhase,
} from "./diagnostics";
import { persistMizuhoRun } from "./storage";
import { createTrace } from "../../../packages/collector-diagnostics/src/trace";

type Dependencies = {
  login: typeof loginMizuho;
  collect: typeof collectMizuho;
  persist: typeof persistMizuhoRun;
  monotonicNow: () => number;
};

/** Module-only executor factory; passwords/sessions never enter DATA or operational results. */
export function createCollection(overrides: Partial<Dependencies> = {}) {
  const deps: Dependencies = {
    login: loginMizuho,
    collect: collectMizuho,
    persist: persistMizuhoRun,
    monotonicNow: () => performance.now(),
    ...overrides,
  };
  async function execute(env: Env) {
    return withCollectionLease(env, "mizuho-bank", async (signal) => {
      const runId = crypto.randomUUID(),
        startedAt = new Date().toISOString();
      let collection: MizuhoCollection | undefined;
      let errorCode: string | undefined;
      let loginError: LoginReadCode | undefined;
      let phase: MizuhoPhase = "configuration";
      let failurePhase: MizuhoPhase | undefined;
      let loginDiagnostic: ReturnType<typeof mizuhoLoginDiagnostic> = {};
      const phaseDurationsMs = {
        login: 0,
        "account-list": 0,
        history: 0,
        statement: 0,
        persistence: 0,
      };
      let phaseStarted = deps.monotonicNow();
      // Every provider request and the login write `collector-trace` lines
      // (ADR 0135); the phase names their stage.
      const trace = createTrace("mizuho", runId);
      const fetcher = trace.fetch((input, init) => fetch(input, init));
      const finishPhase = () => {
        const now = deps.monotonicNow();
        if (
          phase === "login" ||
          phase === "account-list" ||
          phase === "history" ||
          phase === "statement" ||
          phase === "persistence"
        )
          phaseDurationsMs[phase] += Math.max(0, Math.round(now - phaseStarted));
        phaseStarted = now;
      };
      const beginPhase = (next: MizuhoPhase) => {
        finishPhase();
        phase = next;
        trace.setStage(phase);
        logMizuhoPhase(runId, phase);
      };
      trace.setStage(phase);
      logMizuhoPhase(runId, phase);
      try {
        // Read before anything contacts the bank (ADR 0160).
        const { username, password } = await readPasswordLogin({
          // The generated type knows the binding, not the other repository's entrypoint.
          vault: env.LOGIN as unknown as RecludatVault,
          identity: env.IDENTITY,
          trace,
          signal,
        });
        beginPhase("login");
        const session = await trace.op("login", () =>
          deps.login({
            customerNumber: username,
            password,
            fetcher,
            // A refused login page's title and heading, redacted (ADR 0135).
            onRefusedPage: (page) => trace.page(page),
          }),
        );
        beginPhase("collection");
        collection = await trace.op("collect", () =>
          deps.collect({ session, onPhase: beginPhase, fetcher }),
        );
        trace.count("accounts", collection.accounts.length);
        trace.count("histories", collection.histories.length);
      } catch (error) {
        // The lease ended while the vault was read. Nothing was asked of the bank.
        if (error instanceof CollectionLeaseAbort) throw error;
        if (error instanceof LoginReadFailure) loginError = error.code;
        errorCode = loginError ?? safeMizuhoErrorCode(error);
        failurePhase = phase;
        loginDiagnostic = mizuhoLoginDiagnostic(error);
      }
      const status =
        collection === undefined ? "failed" : collection.partial ? "partial" : "success";
      const artifactCount = collection?.artifacts.length ?? 0;
      const diagnostic = {
        event: "mizuho-collection-result",
        runId,
        status,
        artifactCount,
        ...mizuhoCoverageDiagnostic(collection),
        ...loginDiagnostic,
        ...(errorCode ? { errorCode, failurePhase } : {}),
      };
      beginPhase("persistence");
      try {
        const persisted = await deps.persist(env.DATA, {
          runId,
          startedAt,
          completedAt: new Date().toISOString(),
          version: env.COLLECTOR_SCHEMA_VERSION,
          artifacts: collection?.artifacts ?? [],
          failedUnits: collection?.failedUnits ?? ["account-list"],
          failedUnitCodes: collection?.failedUnitCodes ?? {},
          ...(errorCode ? { failureCode: errorCode } : {}),
          ...(loginError ? { loginError } : {}),
          failed: collection === undefined,
          partial: collection?.partial ?? false,
          ...(collection === undefined ? {} : { otherAccountCount: collection.otherAccountCount }),
        });
        const complete =
          persisted.outcome === "persisted" || persisted.outcome === "already_persisted";
        finishPhase();
        logMizuhoRecord({
          ...diagnostic,
          phaseDurationsMs,
          persistence: persisted.outcome,
          ...(!complete ? { persistenceErrorCode: "persistence-incomplete" } : {}),
        });
        return {
          httpStatus: !complete || status === "failed" ? 502 : status === "partial" ? 207 : 200,
          body: {
            runId,
            status,
            persistence: persisted.outcome,
            artifactCount,
            ...(errorCode ? { error: errorCode } : {}),
          },
        };
      } catch {
        finishPhase();
        logMizuhoRecord({
          ...diagnostic,
          phaseDurationsMs,
          persistence: "failed",
          persistenceErrorCode: "persistence-failed",
        });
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
  }
  return execute;
}
export function createHandler(overrides: Partial<Dependencies> = {}) {
  const execute = createCollection(overrides);
  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname === "/health")
        return Response.json({
          ok: true,
          source: "mizuho-bank",
          schemaVersion: env.COLLECTOR_SCHEMA_VERSION,
        });
      return Response.json({ error: "Not found" }, { status: 404 });
    },
    async alarmCollection(env: Env): Promise<ScheduledResult> {
      const result = await execute(env);
      return scheduledResult(result.body);
    },
  } satisfies ExportedHandler<Env> & { alarmCollection(env: Env): Promise<ScheduledResult> };
}

export default createHandler();

/** Private service-binding collection; public HTTP cannot invoke collection. */
export async function alarmCollection(
  env: Env,
  _cron: string,
  _scheduledTime: number,
): Promise<ScheduledResult> {
  try {
    return await createHandler().alarmCollection(env);
  } catch (error) {
    return scheduledFailure(error);
  }
}
