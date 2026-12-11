import { withCollectionLease } from "../../../packages/collection/src/schedule-lease";
import {
  scheduledFailure,
  scheduledResult,
  type ScheduledResult,
} from "../../../packages/collection/src/schedule-result";
import type { PersistRunResult } from "../../../packages/collection/src/index";
import {
  createDiagnostics,
  safeErrorDetails,
} from "../../../packages/collector-diagnostics/src/index";
import { createTrace } from "../../../packages/collector-diagnostics/src/trace";
import { bootstrapMobileSuicaSessionWithBrowser } from "./browser-bootstrap";
import { recordProviderLogin } from "../../../packages/collection/src/provider-login";
import { MANUAL_AGREEMENT_REQUIRED, TermsAgreementRequiredError } from "./login-return";
import { collectMobileSuica, HistoryCollectionError, parseSessionEnvelope } from "./mobile-suica";
import { persistMobileSuicaRun } from "./shared-run";
import type { CollectionFailure, CollectionManifest, RawArtifact, StoredArtifact } from "./types";
import { parseStoredJreCredential } from "./webauthn";
/** What the shared target recorded about the run's terminal (03 §2). */
interface SharedTerminalSummary {
  outcome: PersistRunResult["outcome"];
  /** True only for `persisted` and `already_persisted`; nothing else is a finished run. */
  persisted: boolean;
  terminalKey: string;
  terminalDigest: string;
  objectCount: number;
  reasonCode?: string;
}
/**
 * A finished run, in the shape its storage target produced: the legacy path
 * ends at the collector manifest plus the central import, the shared path at
 * the terminal in the DATA bucket.
 */
type CollectionOutcome = {
  target: "shared";
  manifest: CollectionManifest;
  terminal: SharedTerminalSummary;
};
export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json({
        ok: true,
        source: "mobile-suica",
        schemaVersion: env.COLLECTOR_SCHEMA_VERSION,
      });
    }
    return Response.json({ error: "Not found" }, { status: 404 });
  },
  async scheduled(_controller, env): Promise<void> {
    const outcome = await runCollection(env, tokyoDate(new Date()));
    const manifest = outcomeManifest(outcome);
    if (manifest.status !== "success") {
      throw new Error(`Mobile Suica collection incomplete; ${runReference(outcome)}`);
    }
    // A run whose terminal was not written is not a stored run (G1-01).
    if (!outcome.terminal.persisted) {
      throw new Error(`Mobile Suica run was not persisted; ${runReference(outcome)}`);
    }
  },
} satisfies ExportedHandler<Env>;
async function runCollection(env: Env, asOfDateJst: string): Promise<CollectionOutcome> {
  return withCollectionLease(env, "mobile-suica", async () => {
    const startedAt = new Date().toISOString();
    const runId = crypto.randomUUID();
    // Every request and wait writes a `collector-trace` line (ADR 0135).
    const trace = createTrace("mobile-suica", runId);
    const diagnostic = createDiagnostics("mobile-suica", runId, { onStage: trace.setStage });
    try {
      const artifacts: StoredArtifact[] = [];
      const collected: RawArtifact[] = [];
      const failures: CollectionFailure[] = [];
      // Unknown until the history walk returns: a run that stops earlier
      // reports no counts rather than zeros (INV05).
      let counts: { transactionCount: number; pageCount: number } | undefined;
      let complete = false;
      let capturedSessionAt: string | undefined;
      try {
        const credential = await diagnostic.step("configuration", () =>
          parseStoredJreCredential(
            requiredSecret(secretBinding(env, "JRE_ID_CREDENTIAL_JSON"), "JRE_ID_CREDENTIAL_JSON"),
          ),
        );
        for (const value of [
          credential.username,
          credential.credentialId,
          credential.privateKeyPkcs8Base64Url,
          credential.userHandle,
        ])
          trace.secret(value);
        const session = await diagnostic.step("browser-bootstrap", async () =>
          parseSessionEnvelope(
            JSON.stringify(
              await bootstrapMobileSuicaSessionWithBrowser(
                env.BROWSER,
                credential,
                (stage, op) => diagnostic.step(stage, op),
                trace,
                () => recordProviderLogin(env.SCHEDULE_DB, "mobile-suica", "jre-passkey"),
              ),
            ),
          ),
        );
        capturedSessionAt = session.capturedAt;
        const collection = await diagnostic.step("history-collection", () =>
          collectMobileSuica({
            session,
            asOfDateJst,
            // A cookie a response sets is registered before its line is written.
            fetcher: trace.fetch(async (input, init) => {
              const response = await fetch(input, init);
              for (const cookie of response.headers.getSetCookie()) {
                const pair = cookie.split(";", 1)[0] ?? "";
                trace.secret(pair.slice(pair.indexOf("=") + 1).trim());
              }
              return response;
            }),
          }),
        );
        counts = { transactionCount: collection.rows.length, pageCount: collection.pageCount };
        complete = collection.complete;
        if (!collection.complete) {
          diagnostic.failure("pagination", new Error("history_boundary_unproven"));
          failures.push({
            operation: "pagination",
            errorType: "HistoryBoundaryError",
            errorCode: "history_boundary_unproven",
          });
        }
        {
          // One terminal-last run replaces the per-artifact writes below.
          collected.push(...collection.artifacts);
        }
      } catch (error) {
        // The pages a stopped walk kept are stored and counted as artifacts;
        // the walk's own page and transaction counts stay unknown.
        const keptPages = error instanceof HistoryCollectionError ? error.artifacts.length : 0;
        if (error instanceof HistoryCollectionError) collected.push(...error.artifacts);
        failures.push(
          failure(
            keptPages > 0 ? "pagination" : "collect",
            error,
            keptPages > 0
              ? "history_boundary_unproven"
              : error instanceof TermsAgreementRequiredError
                ? MANUAL_AGREEMENT_REQUIRED
                : "collection_failed",
          ),
        );
      }
      const completedAt = new Date().toISOString();
      const storedCount = collected.length;
      const status = failures.length === 0 ? "success" : storedCount === 0 ? "failed" : "partial";
      const manifest: CollectionManifest = {
        schemaVersion: env.COLLECTOR_SCHEMA_VERSION,
        source: "mobile-suica",
        runId,
        startedAt,
        completedAt,
        status,
        asOfDateJst,
        ...(capturedSessionAt ? { capturedSessionAt } : {}),
        ...counts,
        complete,
        artifacts,
        failures,
      };
      {
        const persisted = await diagnostic.step("terminal-write", () =>
          persistMobileSuicaRun(env.DATA, {
            runId,
            producerVersion: manifest.schemaVersion,
            attemptId: `attempt-${runId}`,
            startedAt,
            completedAt,
            status,
            asOfDateJst,
            complete,
            artifacts: collected,
            failureCodes: failures.map((entry) => entry.errorCode),
          }),
        );
        const succeeded =
          persisted.outcome === "persisted" || persisted.outcome === "already_persisted";
        const objects = persisted.outcome === "conflict" ? [] : persisted.objects;
        const described = new Map(collected.map((artifact) => [artifact.filename, artifact]));
        const terminal: SharedTerminalSummary = {
          outcome: persisted.outcome,
          persisted: succeeded,
          terminalKey: persisted.terminalKey,
          terminalDigest: persisted.terminalDigest,
          objectCount: objects.length,
          ...(succeeded ? {} : { reasonCode: reasonCodeOf(persisted) }),
        };
        console.log(
          JSON.stringify({
            event: "mobile-suica-collection-persisted",
            runId,
            status,
            // An unknown count is undefined, so the JSON line leaves it out
            // instead of writing 0 (INV05).
            transactionCount: counts?.transactionCount,
            pageCount: counts?.pageCount,
            artifactCount: collected.length,
            failureCount: failures.length,
            terminalOutcome: terminal.outcome,
            terminalKey: terminal.terminalKey,
            terminalDigest: terminal.terminalDigest,
            objectCount: terminal.objectCount,
            ...(terminal.reasonCode === undefined ? {} : { reasonCode: terminal.reasonCode }),
          }),
        );
        diagnostic.finish(succeeded ? status : "failed");
        return {
          target: "shared",
          manifest: {
            ...manifest,
            artifacts: succeeded
              ? objects.map((object) => ({
                  dataset: described.get(object.artifactKey)?.dataset ?? object.artifactKey,
                  key: object.key,
                  mediaType: described.get(object.artifactKey)?.mediaType ?? "application/json",
                  sha256: object.sha256,
                  bytes: object.byteSize,
                }))
              : [],
          },
          terminal,
        };
      }
    } catch (error) {
      diagnostic.finish("failed");
      throw error;
    }
  });
}
function outcomeManifest(outcome: CollectionOutcome): CollectionManifest {
  return outcome.manifest;
}
/** How a message names the run without quoting anything a provider sent. */
function runReference(outcome: CollectionOutcome): string {
  return `terminal=${outcome.terminal.terminalKey}; outcome=${outcome.terminal.outcome}`;
}
function reasonCodeOf(result: PersistRunResult): string {
  return result.outcome === "conflict" || result.outcome === "incomplete"
    ? result.reasonCode
    : "persisted";
}
function requiredSecret(value: string | undefined, name: string): string {
  if (!value) throw new Error(`Missing Worker secret: ${name}`);
  return value;
}
function secretBinding(env: Env, name: string): string | undefined {
  const value = Reflect.get(env, name);
  return typeof value === "string" ? value : undefined;
}
function tokyoDate(now: Date): string {
  return new Date(now.getTime() + 9 * 3600000).toISOString().slice(0, 10);
}
function failure(
  operation: CollectionFailure["operation"],
  error: unknown,
  errorCode: CollectionFailure["errorCode"],
  artifactKey?: string,
): CollectionFailure {
  return {
    operation,
    errorType: safeErrorDetails(error).errorType,
    errorCode,
    ...(artifactKey ? { artifactKey } : {}),
  };
}

/** Private service-binding collection; public HTTP cannot invoke collection. */
export async function alarmCollection(
  env: Env,
  _cron: string,
  _scheduledTime: number,
): Promise<ScheduledResult> {
  try {
    const outcome = await runCollection(env, tokyoDate(new Date()));
    const result = scheduledResult({ ...outcomeManifest(outcome), terminal: outcome.terminal });
    // The owner's pending terms agreement is the failure's own reading, so the
    // status shows `needs-owner` instead of a plain failure.
    return result.status === "failed" &&
      result.failureCode === "collection_failed" &&
      outcome.manifest.failures.some((entry) => entry.errorCode === MANUAL_AGREEMENT_REQUIRED)
      ? { ...result, failureCode: MANUAL_AGREEMENT_REQUIRED }
      : result;
  } catch (error) {
    return scheduledFailure(error);
  }
}
