import {
  CollectionLeaseAbort,
  withCollectionLease,
} from "../../../packages/collection/src/schedule-lease";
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
import {
  LoginReadFailure,
  readAssertion,
  type RecludatVault,
} from "../../../packages/collection/src/recludat-login";
import type { SignPasskey } from "../../../packages/collection/src/passkey";
import { recordProviderLogin } from "../../../packages/collection/src/provider-login";
import {
  oldestRecentMonth,
  readRange,
  type ReadRange,
} from "../../../packages/collection/src/read-range";
import type { Transport } from "./transport";
import { parseHandshakeKey } from "./crypto";
import { collectMainSiteArtifacts } from "./main-site";
import { collectDomesticArtifacts, collectForeignArtifacts } from "./sbi";
import { safeFailureCode, type SharedFailure } from "./shared-run";
import { persistSbiAcquisition } from "./acquisition";
import type {
  Artifact,
  ArtifactManifest,
  CollectionFailure,
  CollectionManifest,
  CollectionScope,
  SbiEndpoints,
} from "./types";
import { sbiArtifactKey, type SbiHistoryError } from "./history-windows";
import { MAILBOX_INDEX_UNIT, type MailboxUnit } from "./mailbox";
import { MailboxError } from "./mailbox-bootstrap";
import { readMailboxProgress, writeMailboxProgress } from "./mailbox-progress";
const SBI_ENDPOINTS: SbiEndpoints = {
  authEntryUrl: "https://login.sbisec.co.jp/login/entry",
  mtsBaseUrl: "https://apli.sbisec.co.jp",
  foreignStockBaseUrl: "https://fstockapp.sbisec.co.jp",
  mainSiteBaseUrl: "https://www.sbisec.co.jp",
};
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
} & CollectionManifest & {
    terminal: SharedTerminalSummary;
    runIds: string[];
    mailboxTerminal?: SharedTerminalSummary;
  };
export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json({
        ok: true,
        source: "sbi-securities",
        schemaVersion: env.COLLECTOR_SCHEMA_VERSION,
      });
    }
    return Response.json({ error: "Not found" }, { status: 404 });
  },
} satisfies ExportedHandler<Env>;
/**
 * How many months of delivered documents a daily run downloads. A document
 * appeared at most 6 days after its base date, and none of 81 changed in 22
 * days (ADR 0158).
 */
const RECENT_DOCUMENT_MONTHS = 2;

async function runCollection(
  env: Env,
  scope: CollectionScope,
  window?: {
    from: string;
    to: string;
  },
  onRunPersisted?: (runId: string) => void,
  /** Which delivered documents to download (ADR 0158). */
  range: ReadRange = readRange(new Date(), false),
): Promise<CollectionOutcome> {
  return withCollectionLease(env, "sbi-securities", async (leaseSignal) => {
    const started = new Date();
    const startedAt = started.toISOString();
    let mailboxRange = range;
    const runId = crypto.randomUUID();
    // Every provider request writes a `collector-trace` line (ADR 0135).
    // A normal run writes about 400 lines, two more per mailbox document, so
    // the cap is raised from 600 to keep the mailbox's lines as the list grows.
    const trace = createTrace("sbi-securities", runId, { maxLines: 1500 });
    const diagnostic = createDiagnostics("sbi-securities", runId, { onStage: trace.setStage });
    const transport: Transport = {
      fetch: trace.fetch((input, init) => fetch(input, init)),
      op: (name, task) => trace.op(name, task),
      secret: (value) => trace.secret(value),
    };
    try {
      const endpoints = SBI_ENDPOINTS;
      const handshakeKey = await diagnostic.step("configuration", () =>
        parseHandshakeKey(requiredSecret(env.SBI_HANDSHAKE_KEY_JSON, "SBI_HANDSHAKE_KEY_JSON")),
      );
      for (const value of [handshakeKey.publicKeyParam, handshakeKey.privateKeyPem])
        trace.secret(value);
      // Each app login has its own signature. Two of them fit into the Worker
      // invocations of a run, so neither is asked for again (ADR 0160).
      const vault = {
        // The generated type knows the binding, not the other repository's entrypoint.
        vault: env.LOGIN as unknown as RecludatVault,
        identity: env.IDENTITY,
        trace,
        signal: leaseSignal,
      };
      const sign: SignPasskey = ({ request }) => readAssertion(vault, request);
      const recordLogin = (channel: "kabu-app" | "foreign-kabu-app") =>
        recordProviderLogin(env.SCHEDULE_DB, "sbi-securities", channel);
      const artifacts: Artifact[] = [];
      const failures: CollectionFailure[] = [];
      const safeFailures: SharedFailure[] = [];
      const mailboxUnits: MailboxUnit[] = [];
      const mailboxArtifacts: Artifact[] = [];
      const mailboxFailures: CollectionFailure[] = [];
      const mailboxSafeFailures: SharedFailure[] = [];
      let mailboxProgress = {
        nextIdentity: null as string | null,
        persistedRunId: null as string | null,
      };
      let everyForeignCurrency: unknown;
      /** Why the vault did not sign the first login: then the second is not tried. */
      let unsigned: LoginReadFailure | undefined;
      let pendingMailbox: (() => Promise<void>) | undefined;
      let mailboxNextIdentity: string | null | undefined;
      const historyFailure = (scope: "domestic" | "foreign", error: SbiHistoryError) => {
        failures.push(failure(scope, "trade-history", error));
        safeFailures.push({ scope, code: safeFailureCode(error) });
      };
      if (scope === "all" || scope === "domestic") {
        try {
          const domestic = await diagnostic.step("domestic-collection", () =>
            collectDomesticArtifacts({
              endpoints,
              sign,
              handshakeKey,
              transport,
              recordLogin,
            }),
          );
          artifacts.push(...domestic.artifacts);
          const mainSiteBaseUrl = endpoints.mainSiteBaseUrl;
          if (mainSiteBaseUrl) {
            try {
              await diagnostic.step("main-site-collection", () =>
                collectMainSiteArtifacts({
                  session: domestic.session,
                  mainSiteBaseUrl,
                  ...(window ?? {}),
                  onArtifact: (artifact) => artifacts.push(artifact),
                  onMailboxUnit: (unit) => mailboxUnits.push(unit),
                  onMailboxArtifact: (artifact) => mailboxArtifacts.push(artifact),
                  mailboxDeadline: Date.parse(startedAt) + 11 * 60 * 1000,
                  mailboxSignal: leaseSignal,
                  deferMailbox: (collect) => {
                    pendingMailbox = async () => {
                      try {
                        if (leaseSignal.aborted) throw new MailboxError("sbi_mailbox_lease_lost");
                        mailboxProgress = await readMailboxProgress(env.SCHEDULE_DB);
                        const startIdentity = mailboxProgress.nextIdentity;
                        // A walk that stopped at its bound is finished first,
                        // whatever the day.
                        if (startIdentity !== null) mailboxRange = "all";
                        await collect({
                          since:
                            mailboxRange === "all"
                              ? null
                              : oldestRecentMonth(started, RECENT_DOCUMENT_MONTHS),
                          startIdentity,
                        });
                      } catch (cause) {
                        const error =
                          cause instanceof MailboxError
                            ? cause
                            : new MailboxError("sbi_mailbox_transport_failed");
                        mailboxUnits.push({
                          unitKey: MAILBOX_INDEX_UNIT,
                          coverageStatus: "partial",
                          safeErrorCode: error.code,
                        });
                        mailboxFailures.push(failure("domestic", "mailbox", error));
                        mailboxSafeFailures.push({ scope: "mailbox", code: error.code });
                      }
                    };
                  },
                  onMailboxProgress: (next) => {
                    mailboxNextIdentity = next;
                  },
                  onMailboxError: (error) => {
                    mailboxFailures.push(failure("domestic", "mailbox", error));
                    mailboxSafeFailures.push({ scope: "mailbox", code: safeFailureCode(error) });
                  },
                  onHistoryError: (error) => historyFailure("domestic", error),
                  onCashHistoryError: (error, kind) => {
                    failures.push(failure("domestic", "cash-history", error));
                    safeFailures.push({
                      scope: "domestic",
                      unitKey: `cash-history-${kind}`,
                      code: safeFailureCode(error),
                    });
                  },
                  onEveryForeignCurrency: (firstPage) => {
                    everyForeignCurrency = firstPage;
                  },
                  onIncomeHistoryError: (error, kind) => {
                    failures.push(failure("domestic", "income-history", error));
                    safeFailures.push({
                      scope: "domestic",
                      unitKey: `income-history-${kind}`,
                      code: safeFailureCode(error),
                    });
                  },
                  onAssetHistoryError: (error) => {
                    failures.push(failure("domestic", "asset-history", error));
                    safeFailures.push({
                      scope: "domestic",
                      unitKey: "weekly-assets",
                      code: safeFailureCode(error),
                    });
                  },
                }),
              );
            } catch (error) {
              failures.push(failure("domestic", "main-site", error));
              safeFailures.push({ scope: "domestic", code: safeFailureCode(error) });
            }
          }
        } catch (error) {
          // The lease ended while the vault signed. The site got no signature.
          if (error instanceof CollectionLeaseAbort) throw error;
          if (error instanceof LoginReadFailure) unsigned = error;
          failures.push(failure("domestic", "passkey-mts", error));
          safeFailures.push({ scope: "domestic", code: safeFailureCode(error) });
        }
      }
      if (scope === "all" || scope === "foreign") {
        try {
          if (unsigned) throw unsigned;
          artifacts.push(
            ...(await diagnostic.step("foreign-collection", () =>
              collectForeignArtifacts({
                endpoints,
                sign,
                handshakeKey,
                transport,
                recordLogin,
                ...(window ?? {}),
                onHistoryError: (error) => historyFailure("foreign", error),
              }),
            )),
          );
        } catch (error) {
          if (error instanceof CollectionLeaseAbort) throw error;
          failures.push(failure("foreign", "passkey-graphql", error));
          safeFailures.push({ scope: "foreign", code: safeFailureCode(error) });
        }
      }
      const artifactManifests: ArtifactManifest[] = [];
      const completedAt = new Date().toISOString();
      // The shared target stores every collected artifact in one terminal-last
      // run, so what it collected is what it will store.
      const storedCount = artifacts.length;
      const status = failures.length === 0 ? "success" : storedCount === 0 ? "failed" : "partial";
      const manifest: CollectionManifest = {
        schemaVersion: env.COLLECTOR_SCHEMA_VERSION,
        source: "sbi-securities",
        runId,
        scope,
        startedAt,
        completedAt,
        status,
        artifacts: artifactManifests,
        failures,
      };
      {
        const acquisition = await diagnostic.step("terminal-write", () =>
          persistSbiAcquisition({
            bucket: env.DATA,
            signal: leaseSignal,
            ...(onRunPersisted === undefined ? {} : { onRunPersisted }),
            core: {
              runId,
              producerVersion: manifest.schemaVersion,
              attemptId: `attempt-${runId}`,
              startedAt,
              completedAt,
              status,
              scope,
              acquisitionSessionRef: runId,
              ...(window === undefined ? {} : { window }),
              artifacts,
              failures: safeFailures,
              everyForeignCurrency,
            },
            ...(pendingMailbox === undefined
              ? {}
              : {
                  mailbox: async () => {
                    await pendingMailbox!();
                    return {
                      runId: `${runId}-mailbox`,
                      producerVersion: manifest.schemaVersion,
                      attemptId: `attempt-${runId}-mailbox`,
                      acquisitionSessionRef: runId,
                      startedAt,
                      completedAt: new Date().toISOString(),
                      scope: "domestic" as const,
                      status:
                        mailboxFailures.length === 0
                          ? ("success" as const)
                          : mailboxArtifacts.length === 0
                            ? ("failed" as const)
                            : ("partial" as const),
                      artifacts: mailboxArtifacts,
                      failures: mailboxSafeFailures,
                      mailboxUnits,
                      mailboxRange,
                    };
                  },
                }),
            onMailboxPersisted: async (mailboxRunId) => {
              if (mailboxNextIdentity !== undefined)
                await writeMailboxProgress(
                  env.SCHEDULE_DB,
                  mailboxNextIdentity,
                  mailboxRunId,
                  mailboxProgress.persistedRunId,
                  leaseSignal,
                );
            },
          }),
        );
        const persisted = acquisition.core;
        const succeeded =
          persisted.outcome === "persisted" || persisted.outcome === "already_persisted";
        const objects = persisted.outcome === "conflict" ? [] : persisted.objects;
        const described = new Map<string, Artifact>(
          artifacts.map((artifact) => [sbiArtifactKey(artifact), artifact]),
        );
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
            event: "sbi-collection-persisted",
            runId,
            mailboxRange,
            scope,
            status: acquisition.status,
            runCount: acquisition.runIds.length,
            artifactCount: artifacts.length,
            failureCount: failures.length,
            mailboxFailureCount: mailboxFailures.length,
            mailboxArtifactCount: mailboxArtifacts.length,
            ...(acquisition.failureCode === undefined
              ? {}
              : { failureCode: acquisition.failureCode }),
            terminalOutcome: terminal.outcome,
            terminalKey: terminal.terminalKey,
            terminalDigest: terminal.terminalDigest,
            objectCount: terminal.objectCount,
            ...(terminal.reasonCode === undefined ? {} : { reasonCode: terminal.reasonCode }),
            // The collector's own artifact key (dataset and window), so a stopped
            // persist names the object it stopped at.
            ...(persisted.outcome === "incomplete" && persisted.failedArtifactKey !== null
              ? { failedArtifactKey: persisted.failedArtifactKey }
              : {}),
          }),
        );
        diagnostic.finish(acquisition.status);
        return {
          target: "shared",
          ...manifest,
          status: acquisition.status,
          failures: [...failures, ...mailboxFailures],
          runIds: acquisition.runIds,
          ...(acquisition.mailbox === undefined
            ? {}
            : {
                mailboxTerminal: {
                  outcome: acquisition.mailbox.outcome,
                  persisted:
                    acquisition.mailbox.outcome === "persisted" ||
                    acquisition.mailbox.outcome === "already_persisted",
                  terminalKey: acquisition.mailbox.terminalKey,
                  terminalDigest: acquisition.mailbox.terminalDigest,
                  objectCount:
                    acquisition.mailbox.outcome === "conflict"
                      ? 0
                      : acquisition.mailbox.objects.length,
                },
              }),
          artifacts: succeeded
            ? objects.map((object) => {
                const source = described.get(object.artifactKey);
                return {
                  dataset: source?.dataset ?? object.artifactKey,
                  key: object.key,
                  sha256: object.sha256,
                  bytes: object.byteSize,
                  ...(source?.window ? { window: source.window } : {}),
                };
              })
            : [],
          terminal,
        };
      }
    } catch (error) {
      diagnostic.finish("failed");
      throw error;
    }
  });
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
function failure(
  scope: "domestic" | "foreign",
  operation: string,
  error: unknown,
): CollectionFailure {
  return {
    scope,
    operation,
    errorType: safeErrorDetails(error).errorType,
    message: JSON.stringify(safeErrorDetails(error)),
  };
}

/** Private service-binding collection; public HTTP cannot invoke collection. */
export async function alarmCollection(
  env: Env,
  _cron: string,
  scheduledTime: number,
  /** An operator asked for this run, so it reads every document (ADR 0158). */
  requested = false,
): Promise<ScheduledResult> {
  const durableRunIds: string[] = [];
  try {
    return scheduledResult(
      await runCollection(
        env,
        "all",
        undefined,
        (runId) => durableRunIds.push(runId),
        readRange(new Date(scheduledTime), requested),
      ),
    );
  } catch (error) {
    return scheduledFailure(error, durableRunIds);
  }
}
