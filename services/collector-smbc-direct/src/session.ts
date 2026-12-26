import { DurableObject } from "cloudflare:workers";
import { createDiagnostics } from "../../../packages/collector-diagnostics/src/index";
import { createTrace } from "../../../packages/collector-diagnostics/src/trace";
import type { RecludatVault } from "../../../packages/collection/src/recludat-login";
import { decryptJson, encryptJson } from "./crypto";
import {
  foreignOrdinaryRange,
  lastFinishedJapanDay,
  monthRanges,
  nextJapanMidnight,
  validateDate,
} from "./dates";
import { readCredentials } from "./login";
import { isResumable } from "./progress";
import { foreignFailureCodes } from "./foreign-ordinary";
import {
  dataBucket,
  manifestBytes,
  persistBackfillRun,
  readStagedArtifacts,
  sharedRunPersisted,
  sharedOutcome,
} from "./shared-collection";
import {
  ApprovalNotCompletedError,
  DirectProfile,
  finishLogin,
  qrDataUrl,
  startLogin,
  type DirectOrigins,
  type FetchTransport,
} from "./smbc";
import { runPrefix, storeBytes, storeJson, storeManifest } from "./storage";
import type {
  Account,
  AuthenticatedSession,
  BackfillManifest,
  BackfillProgress,
  ChallengeState,
  EncryptedPayload,
  FinishChallengeResult,
  StartChallengeResult,
  StoredArtifact,
  ForeignOrdinaryProgress,
} from "./types";
const INITIAL_PROGRESS: BackfillProgress = {
  phase: "idle",
  createdAt: null,
  challengeExpiresAt: null,
  runId: null,
  startedAt: null,
  completedAt: null,
  from: null,
  to: null,
  nextRange: null,
  completedChunks: 0,
  totalChunks: 0,
  transactionCount: 0,
  artifactCount: 0,
  retryCount: 0,
  lastErrorCode: null,
  logoutSucceeded: null,
  manifestKey: null,
  coverageStatus: "unknown",
  coverageErrorCode: null,
};
const CHUNKS_PER_ALARM = 3;
const MAX_RETRIES = 3;
export class SmbcBackfillSession extends DurableObject<Env> {
  #operationTail: Promise<void> = Promise.resolve();
  async getStatus(): Promise<BackfillProgress> {
    return { ...INITIAL_PROGRESS, ...(await this.ctx.storage.get<BackfillProgress>("progress")) };
  }
  async publishStoredRun(): Promise<BackfillProgress> {
    return this.#exclusive(async () => {
      const progress = await this.getStatus();
      if (!["success", "partial", "failed"].includes(progress.phase)) {
        throw new Error("backfill_not_finished");
      }
      const artifacts = (await this.ctx.storage.get<StoredArtifact[]>("artifacts")) ?? [];
      const failureCodes = (await this.ctx.storage.get<string[]>("failureCodes")) ?? [];
      await this.#finishRun(progress, artifacts, failureCodes);
      return this.getStatus();
    });
  }
  async startChallenge(): Promise<StartChallengeResult> {
    return this.#exclusive(async () => {
      const progress = await this.getStatus();
      if (progress.phase === "running") throw new Error("backfill_already_running");
      const existing = await this.#loadChallenge();
      if (existing && Date.parse(existing.expiresAt) > Date.now()) {
        return {
          phase: "waiting_for_approval",
          qrSvgDataUrl: qrDataUrl(existing.appUrl),
          appUrl: existing.appUrl,
          expiresAt: existing.expiresAt,
        };
      }
      // The run id is chosen when the approval finishes; until then the
      // trace's invocation id ties the login's lines together.
      const { trace, transport } = this.#traced("unknown");
      // The only read of the login: the approval and its alarms keep the
      // account number, encrypted, and never the password.
      const credentials = await readCredentials({
        // The generated type knows the binding, not the other repository's entrypoint.
        vault: this.env.LOGIN as unknown as RecludatVault,
        identity: this.env.IDENTITY,
        trace,
      });
      const { state, qrSvgDataUrl } = await trace.op("login-start", () =>
        startLogin(this.#origins(), credentials, transport),
      );
      const encrypted = await encryptJson(state, this.env.SESSION_ENCRYPTION_KEY);
      const resumable = isResumable(progress);
      const next: BackfillProgress = resumable
        ? {
            ...progress,
            phase: "waiting_for_approval",
            createdAt: state.createdAt,
            challengeExpiresAt: state.expiresAt,
            completedAt: null,
            nextRange:
              progress.from && progress.to
                ? (monthRanges(progress.from, progress.to)[progress.completedChunks] ?? null)
                : null,
            retryCount: 0,
            lastErrorCode: null,
            logoutSucceeded: null,
          }
        : {
            ...INITIAL_PROGRESS,
            phase: "waiting_for_approval",
            createdAt: state.createdAt,
            challengeExpiresAt: state.expiresAt,
          };
      await this.ctx.storage.put({ challenge: encrypted, progress: next });
      return {
        phase: "waiting_for_approval",
        qrSvgDataUrl,
        appUrl: state.appUrl,
        expiresAt: state.expiresAt,
      };
    });
  }
  async finishAndStart(): Promise<FinishChallengeResult> {
    return this.#exclusive(async () => {
      const current = await this.getStatus();
      if (current.phase === "running") return { phase: current.phase, progress: current };
      // A run keeps its original window across approvals, including legacy
      // windows ending on their approval day. Only a fresh run advances it.
      const resume = isResumable(current);
      const from = validateDate(resume ? current.from! : this.env.DEFAULT_BACKFILL_FROM, "from");
      const to = resume ? validateDate(current.to!, "to") : lastFinishedJapanDay();
      const ranges = monthRanges(from, to);
      const challenge = await this.#loadChallenge();
      if (!challenge) throw new Error("challenge_missing");
      // A fresh run's id is chosen here, before the login, so the login's
      // trace lines carry it; a resumed run keeps its own.
      const freshRunId = crypto.randomUUID();
      const { trace, transport } = this.#traced(
        resume ? (current.runId ?? "unknown") : freshRunId,
        challenge.account,
      );
      let profile: DirectProfile;
      try {
        profile = await trace.op("login-finish", () =>
          finishLogin(this.#origins(), challenge, transport),
        );
      } catch (error) {
        if (error instanceof ApprovalNotCompletedError) {
          const waiting: BackfillProgress = {
            ...current,
            phase: "idle",
            challengeExpiresAt: null,
            lastErrorCode: "approval_not_completed_generate_new_qr",
          };
          await this.ctx.storage.put("progress", waiting);
          await this.ctx.storage.delete("challenge");
          return { phase: waiting.phase, progress: waiting };
        }
        throw error;
      }
      if (resume) {
        const artifacts = (await this.ctx.storage.get<StoredArtifact[]>("artifacts")) ?? [];
        const retainedForeignFailures = foreignFailureCodes(current.foreignOrdinary);
        const resumed: BackfillProgress = {
          ...current,
          phase: "running",
          completedAt: null,
          challengeExpiresAt: null,
          nextRange: ranges[current.completedChunks] ?? null,
          artifactCount: artifacts.length,
          retryCount: 0,
          lastErrorCode: null,
          logoutSucceeded: null,
          publicationStatus: "pending",
          publicationErrorCode: null,
          coverageStatus: "unknown",
          coverageErrorCode: null,
        };
        await this.ctx.storage.put({
          progress: resumed,
          session: await encryptJson(profile.export(), this.env.SESSION_ENCRYPTION_KEY),
          artifacts,
          failureCodes: retainedForeignFailures,
          // A resume is a new authenticated session, so it opens a new
          // generation. `runSessionRef` is not touched: the run keeps the
          // generation that opened it (12 §4).
          sessionRef: `session-${crypto.randomUUID()}`,
        });
        await this.ctx.storage.delete("challenge");
        try {
          const prefix = runPrefix(current.startedAt!, current.runId!);
          const diagnostic = createDiagnostics("smbc-direct", current.runId!, {
            onStage: trace.setStage,
          });
          await this.#ensureYenBalance(
            profile,
            prefix,
            resumed,
            artifacts,
            retainedForeignFailures,
            diagnostic,
          );
          await this.ctx.storage.setAlarm(Date.now());
          return { phase: resumed.phase, progress: resumed };
        } catch (error) {
          await this.#fail(
            resumed,
            artifacts,
            [...retainedForeignFailures, classifyError(error)],
            profile,
          );
          throw error;
        }
      }
      const startedAt = new Date().toISOString();
      const runId = freshRunId;
      const diagnostic = createDiagnostics("smbc-direct", runId, { onStage: trace.setStage });
      const prefix = runPrefix(startedAt, runId);
      const artifacts: StoredArtifact[] = [];
      const session = await encryptJson(profile.export(), this.env.SESSION_ENCRYPTION_KEY);
      const progress: BackfillProgress = {
        ...INITIAL_PROGRESS,
        phase: "running",
        publicationStatus: "pending",
        publicationErrorCode: null,
        runId,
        startedAt,
        from,
        to,
        nextRange: ranges[0] ?? null,
        totalChunks: ranges.length,
        artifactCount: 0,
      };
      // A fresh run opens a new session generation and pins it to the run, so
      // the terminal names the acquisition session the backfill started with
      // even if a later resume authenticates again (12 §4).
      const sessionRef = `session-${crypto.randomUUID()}`;
      await this.ctx.storage.put({
        progress,
        session,
        artifacts,
        failureCodes: [],
        sessionRef,
        runSessionRef: sessionRef,
      });
      await this.ctx.storage.delete("challenge");
      try {
        progress.foreignOrdinary = await this.#collectForeign(
          profile,
          prefix,
          startedAt,
          artifacts,
          diagnostic,
        );
        const foreignFailures = foreignFailureCodes(progress.foreignOrdinary);
        await this.#ensureYenBalance(
          profile,
          prefix,
          progress,
          artifacts,
          foreignFailures,
          diagnostic,
        );
        await this.ctx.storage.setAlarm(Date.now());
        return { phase: progress.phase, progress };
      } catch (error) {
        await this.#fail(
          progress,
          artifacts,
          [...foreignFailureCodes(progress.foreignOrdinary), classifyError(error)],
          profile,
        );
        throw error;
      }
    });
  }
  async #ensureYenBalance(
    profile: DirectProfile,
    prefix: string,
    progress: BackfillProgress,
    artifacts: StoredArtifact[],
    foreignFailures: string[],
    diagnostic: ReturnType<typeof createDiagnostics>,
  ): Promise<void> {
    if (hasYenBalance(artifacts, prefix)) return;
    await profile.continueSession();
    const observedAt = new Date().toISOString();
    const balance = await diagnostic.step("balance-collection", () => profile.getBalance());
    upsertArtifact(
      artifacts,
      await storeBytes({
        bucket: this.env.DATA,
        key: `${prefix}/balance.raw.json.sjis`,
        bytes: balance.rawBytes,
        mediaType: balance.rawContentType,
        artifact: { dataset: "balance-raw", collectedAt: observedAt },
      }),
    );
    upsertArtifact(
      artifacts,
      await storeJson({
        bucket: this.env.DATA,
        key: `${prefix}/balance.normalized.json`,
        value: {
          observedAt,
          ...(balance.account === null || balance.account === undefined
            ? {}
            : { account: balance.account }),
          currency: balance.currency,
          amount: balance.amount,
        },
        artifact: { dataset: "balance-normalized", collectedAt: observedAt },
      }),
    );
    progress.artifactCount = artifacts.length;
    progress.manifestKey = await storeManifest(
      this.env.DATA,
      prefix,
      this.#manifest(progress, artifacts, foreignFailures),
    );
    await this.ctx.storage.put({
      progress,
      artifacts,
      failureCodes: foreignFailures,
      session: await encryptJson(profile.export(), this.env.SESSION_ENCRYPTION_KEY),
    });
  }

  async #collectForeign(
    profile: DirectProfile,
    prefix: string,
    startedAt: string,
    artifacts: StoredArtifact[],
    diagnostic: ReturnType<typeof createDiagnostics>,
  ): Promise<ForeignOrdinaryProgress> {
    const range = foreignOrdinaryRange(new Date(startedAt));
    const result: ForeignOrdinaryProgress = {
      range,
      history: { status: "partial", failureCode: "foreign_history_not_collected" },
    };
    const code = (error: unknown): string => {
      const classified = classifyError(error);
      return classified.startsWith("foreign_") ? classified : "foreign_collection_failed";
    };
    try {
      const balance = await diagnostic.step("balance-collection", () =>
        profile.getForeignBalance(),
      );
      upsertArtifact(
        artifacts,
        await storeJson({
          bucket: this.env.DATA,
          key: `${prefix}/foreign-ordinary-aud/balance.json`,
          value: { ...balance, observedAt: new Date().toISOString() },
          artifact: { dataset: "foreign-ordinary-aud-balance" },
        }),
      );
      result.balance = { status: "success" };
    } catch (error) {
      result.balance = { status: "partial", failureCode: code(error) };
      return result;
    }
    try {
      for (const month of monthRanges(range.start, range.end)) {
        const collectedAt = new Date().toISOString();
        const history = await diagnostic.step("transactions-collection", () =>
          profile.getForeignHistory(month),
        );
        const name = `${month.start.replaceAll("-", "")}-${month.end.replaceAll("-", "")}`;
        upsertArtifact(
          artifacts,
          await storeJson({
            bucket: this.env.DATA,
            key: `${prefix}/foreign-ordinary-aud/history/${name}.json`,
            value: history,
            artifact: {
              dataset: "foreign-ordinary-aud-history",
              range: month,
              collectedAt,
              transactionCount: 0,
            },
          }),
        );
      }
      result.history = { status: "success" };
    } catch (error) {
      result.history = { status: "partial", failureCode: code(error) };
    }
    return result;
  }
  override async alarm(): Promise<void> {
    await this.#exclusive(async () => {
      let progress = await this.getStatus();
      if (
        progress.phase !== "running" ||
        !progress.from ||
        !progress.to ||
        !progress.startedAt ||
        !progress.runId
      ) {
        return;
      }
      const ranges = monthRanges(progress.from, progress.to);
      const artifacts = (await this.ctx.storage.get<StoredArtifact[]>("artifacts")) ?? [];
      const failureCodes = (await this.ctx.storage.get<string[]>("failureCodes")) ?? [];
      const session = await this.#loadSession();
      if (!session) {
        await this.#fail(progress, artifacts, [...failureCodes, "session_missing"]);
        return;
      }
      const { trace, transport } = this.#traced(progress.runId, session.account);
      const profile = DirectProfile.import(this.#origins(), session, transport);
      const diagnostic = createDiagnostics("smbc-direct", progress.runId, {
        onStage: trace.setStage,
      });
      const prefix = runPrefix(progress.startedAt, progress.runId);
      let stage = "transactions-collection";
      try {
        for (let index = 0; index < CHUNKS_PER_ALARM; index += 1) {
          const range = ranges[progress.completedChunks];
          if (!range) break;
          // Legacy progress may end on the current JST day. Keep that window
          // and its evidence, but fetch the last chunk only once its day ends.
          if (range.end > lastFinishedJapanDay()) {
            await this.ctx.storage.setAlarm(nextJapanMidnight());
            return;
          }
          stage = "transactions-collection";
          const collectedAt = new Date().toISOString();
          const result = await diagnostic.step(stage, () =>
            trace.op("transactions-month", () => profile.getTransactions(range)),
          );
          trace.count("transactions", result.transactions.length);
          const rangeName = `${range.start.replaceAll("-", "")}-${range.end.replaceAll("-", "")}`;
          stage = "artifact-write";
          const rawArtifact = await storeBytes({
            bucket: this.env.DATA,
            key: `${prefix}/transactions/${rangeName}.raw.json.sjis`,
            bytes: result.rawBytes,
            mediaType: result.rawContentType,
            artifact: {
              dataset: "transactions-raw",
              range,
              collectedAt,
              transactionCount: result.transactions.length,
            },
          });
          // Preserve a successfully stored provider response even when writing
          // its normalized counterpart fails. A terminal partial manifest can
          // then describe the exact R2 prefix instead of leaving an unlisted
          // raw object that no strict importer can accept.
          upsertArtifact(artifacts, rawArtifact);
          const normalizedArtifact = await storeJson({
            bucket: this.env.DATA,
            key: `${prefix}/transactions/${rangeName}.normalized.json`,
            value: {
              range,
              ...(result.account === null || result.account === undefined
                ? {}
                : { account: result.account }),
              depositsTotal: result.depositsTotal,
              withdrawalsTotal: result.withdrawalsTotal,
              transactions: result.transactions,
            },
            artifact: {
              dataset: "transactions-normalized",
              range,
              collectedAt,
              transactionCount: result.transactions.length,
            },
          });
          upsertArtifact(artifacts, normalizedArtifact);
          progress = {
            ...progress,
            completedChunks: progress.completedChunks + 1,
            nextRange: ranges[progress.completedChunks + 1] ?? null,
            transactionCount: progress.transactionCount + result.transactions.length,
            artifactCount: artifacts.length,
            retryCount: 0,
            lastErrorCode: null,
          };
          stage = "progress-persist";
          await this.ctx.storage.put({
            progress,
            artifacts,
            session: await encryptJson(profile.export(), this.env.SESSION_ENCRYPTION_KEY),
          });
          stage = "manifest-write";
          progress.manifestKey = await storeManifest(
            this.env.DATA,
            prefix,
            this.#manifest(progress, artifacts, failureCodes),
          );
          await this.ctx.storage.put("progress", progress);
        }
        if (progress.completedChunks >= ranges.length) {
          // A completion retried after a later step failed has already logged
          // out: it keeps that outcome rather than logging out a second time.
          let logoutSucceeded = progress.logoutSucceeded;
          if (typeof logoutSucceeded !== "boolean") {
            logoutSucceeded = false;
            try {
              await diagnostic.step("logout", () => profile.logout());
              logoutSucceeded = true;
            } catch {
              // Recorded below.
            }
            progress = { ...progress, logoutSucceeded };
          }
          // Sign-off is cleanup: all planned chunks are already stored. Its
          // outcome stays in progress and the terminal's auxiliary report.
          const completed: BackfillProgress = {
            ...progress,
            phase: failureCodes.length === 0 ? "success" : "partial",
            completedAt: new Date().toISOString(),
            nextRange: null,
            logoutSucceeded,
            lastErrorCode: failureCodes.at(-1) ?? null,
          };
          // The completion's own steps name their stage: a failure here is
          // not one of the last chunk's, and the retry log says which failed.
          stage = "manifest-write";
          completed.manifestKey = await storeManifest(
            this.env.DATA,
            prefix,
            this.#manifest(completed, artifacts, failureCodes),
          );
          stage = "progress-persist";
          await this.ctx.storage.put({ progress: completed, artifacts, failureCodes });
          await this.ctx.storage.delete("session");
          await this.ctx.storage.deleteAlarm();
          stage = "terminal-write";
          await this.#finishRun(completed, artifacts, failureCodes);
          diagnostic.finish(completed.phase === "success" ? "success" : "partial");
          console.log(
            JSON.stringify({
              message: "smbc_backfill_complete",
              runId: completed.runId,
              status: completed.phase,
              completedChunks: completed.completedChunks,
              transactionCount: completed.transactionCount,
              artifactCount: completed.artifactCount,
              logoutFailed: !logoutSucceeded,
            }),
          );
          return;
        }
        await this.ctx.storage.setAlarm(Date.now());
      } catch (error) {
        if (stage !== "transactions-collection") diagnostic.failure(stage, error);
        const errorCode = classifyError(error);
        const retryCount = progress.retryCount + 1;
        const retrying: BackfillProgress = { ...progress, retryCount, lastErrorCode: errorCode };
        await this.ctx.storage.put({
          progress: retrying,
          artifacts,
          session: await encryptJson(profile.export(), this.env.SESSION_ENCRYPTION_KEY),
        });
        diagnostic.retry(stage, retryCount, retryCount <= MAX_RETRIES);
        if (retryCount <= MAX_RETRIES) {
          await this.ctx.storage.setAlarm(Date.now() + 2 ** retryCount * 2000);
          return;
        }
        await this.#fail(retrying, artifacts, [...failureCodes, errorCode], profile);
      }
    });
  }
  async #fail(
    progress: BackfillProgress,
    artifacts: StoredArtifact[],
    failureCodes: string[],
    profile?: DirectProfile,
  ): Promise<void> {
    // Keep the acquisition failure in progress. Sign-off is recorded
    // separately and may append its own failure to the manifest below.
    const acquisitionError = failureCodes.at(-1) ?? "unexpected_error";
    // A completion that logged out and then exhausted its retries keeps that
    // logout's outcome: logging out a second time cannot succeed.
    let logoutSucceeded = progress.logoutSucceeded === true;
    if (typeof progress.logoutSucceeded === "boolean") {
      if (!logoutSucceeded && !failureCodes.includes("logout_failed"))
        failureCodes.push("logout_failed");
    } else if (profile) {
      try {
        await profile.logout();
        logoutSucceeded = true;
      } catch {
        if (!failureCodes.includes("logout_failed")) failureCodes.push("logout_failed");
      }
    }
    const failed: BackfillProgress = {
      ...progress,
      phase:
        artifacts.length > 2 ||
        artifacts.some((artifact) => artifact.dataset === "foreign-ordinary-aud-balance")
          ? "partial"
          : "failed",
      completedAt: new Date().toISOString(),
      nextRange: null,
      artifactCount: artifacts.length,
      lastErrorCode: acquisitionError,
      logoutSucceeded,
    };
    if (failed.startedAt && failed.runId) {
      const prefix = runPrefix(failed.startedAt, failed.runId);
      failed.manifestKey = await storeManifest(
        this.env.DATA,
        prefix,
        this.#manifest(failed, artifacts, failureCodes),
      );
    }
    await this.ctx.storage.put({ progress: failed, artifacts, failureCodes });
    await this.ctx.storage.delete("session");
    await this.ctx.storage.deleteAlarm();
    if (failed.manifestKey && failed.runId) {
      await this.#finishRun(failed, artifacts, failureCodes);
    }
    if (failed.runId)
      createDiagnostics("smbc-direct", failed.runId).finish(
        failed.phase === "partial" ? "partial" : "failed",
      );
    console.error(
      JSON.stringify({
        message: "smbc_backfill_failed",
        runId: failed.runId,
        status: failed.phase,
        errorCode: failed.lastErrorCode,
      }),
    );
  }
  #manifest(
    progress: BackfillProgress,
    artifacts: StoredArtifact[],
    failureCodes: string[],
  ): BackfillManifest {
    if (!progress.runId || !progress.startedAt || !progress.from || !progress.to) {
      throw new Error("manifest_progress_invalid");
    }
    const status: BackfillManifest["status"] =
      progress.phase === "success"
        ? "success"
        : progress.phase === "partial"
          ? "partial"
          : progress.phase === "failed"
            ? "failed"
            : "running";
    return {
      schemaVersion: this.env.COLLECTOR_SCHEMA_VERSION,
      ...(progress.foreignOrdinary === undefined
        ? {}
        : { foreignOrdinary: progress.foreignOrdinary }),
      source: "smbc-direct",
      runId: progress.runId,
      startedAt: progress.startedAt,
      completedAt: progress.completedAt,
      status,
      requestedRange: { start: progress.from, end: progress.to },
      completedChunks: progress.completedChunks,
      totalChunks: progress.totalChunks,
      transactionCount: progress.transactionCount,
      artifacts,
      failureCodes,
      logoutSucceeded: progress.logoutSucceeded,
    };
  }
  #loadChallenge(): Promise<ChallengeState | null> {
    return this.#loadEncrypted<ChallengeState>("challenge");
  }
  #loadSession(): Promise<AuthenticatedSession | null> {
    return this.#loadEncrypted<AuthenticatedSession>("session");
  }
  /** One stored without its account, before ADR 0160, counts as missing. */
  async #loadEncrypted<T extends { account: Account }>(key: string): Promise<T | null> {
    const encrypted = await this.ctx.storage.get<EncryptedPayload>(key);
    if (!encrypted) return null;
    const value = await decryptJson<T | Omit<T, "account">>(
      encrypted,
      this.env.SESSION_ENCRYPTION_KEY,
    );
    return "account" in value ? value : null;
  }
  #origins(): DirectOrigins {
    return {
      baseURL: this.env.SMBC_DIRECT_BASE_URL,
      loginURL: this.env.SMBC_DIRECT_LOGIN_BASE_URL,
    };
  }
  /**
   * One invocation's `collector-trace` emitter, with the account it reads
   * registered as a secret, and the provider transport wrapped so that every
   * request writes a line (ADR 0135).
   */
  #traced(
    runId: string,
    account?: Account,
  ): {
    trace: ReturnType<typeof createTrace>;
    transport: FetchTransport;
  } {
    const trace = createTrace("smbc-direct", runId);
    trace.secret(account?.accountNo);
    trace.secret(account?.branchNo);
    const tamia = this.env.TAMIA;
    return {
      trace,
      transport: { fetch: trace.fetch((input, init) => tamia.fetch(input, init)) },
    };
  }
  /**
   * U09: finish the run where `COLLECTION_TARGET` says. In legacy mode this is
   * the central importer call, unchanged. In shared mode the run's own bytes
   * are re-read from the staging bucket, verified against the manifest and
   * written into DATA with immutable terminals for each published segment.
   * A final success includes earlier ineligible partial evidence, and the
   * importer is not called (G1-15).
   */
  async #finishRun(
    progress: BackfillProgress,
    artifacts: StoredArtifact[],
    failureCodes: string[],
  ): Promise<void> {
    if (!progress.manifestKey || !progress.runId || !progress.startedAt) return;
    const manifest = this.#manifest(progress, artifacts, failureCodes);
    const prefix = runPrefix(progress.startedAt, progress.runId);
    const acquisitionSessionRef = await this.ctx.storage.get<string>("runSessionRef");
    const continuationSessionRef = await this.ctx.storage.get<string>("sessionRef");
    try {
      const staging = dataBucket(this.env.DATA);
      const coverage = sharedOutcome(manifest);
      progress.coverageStatus = coverage.coverageStatus;
      progress.coverageErrorCode =
        coverage.safeErrorCode === "coverage_day_not_finished" ? coverage.safeErrorCode : null;
      const summary = await persistBackfillRun(dataBucket(this.env.DATA), {
        manifest,
        manifestBytes: manifestBytes(manifest),
        prefix,
        bytesByKey: await readStagedArtifacts(staging, manifest),
        identity: {
          attemptId: `attempt-${crypto.randomUUID()}`,
          ...(acquisitionSessionRef === undefined ? {} : { acquisitionSessionRef }),
          ...(continuationSessionRef === undefined ? {} : { continuationSessionRef }),
        },
      });
      progress.publicationStatus = sharedRunPersisted(summary) ? "persisted" : "failed";
      progress.publicationErrorCode = summary.reasonCode ?? null;
      await this.ctx.storage.put("progress", progress);
      console[sharedRunPersisted(summary) ? "log" : "error"](
        JSON.stringify({
          message: "smbc_shared_persist",
          runId: progress.runId,
          status: manifest.status,
          collectionTarget: "shared",
          sharedOutcome: summary.outcome,
          terminalKey: summary.terminalKey,
          terminalDigest: summary.terminalDigest,
          objectCount: summary.objectCount,
          waitingForHuman: summary.waitingForHuman,
          ...(summary.reasonCode ? { errorCode: summary.reasonCode } : {}),
        }),
      );
    } catch (error) {
      // No new terminal is confirmed, so publication is not reported complete (G1-01). The
      // staging bucket still holds every byte, so a repeat finishes it.
      progress.publicationStatus = "failed";
      progress.publicationErrorCode = safeSharedErrorCode(error);
      await this.ctx.storage.put("progress", progress);
      console.error(
        JSON.stringify({
          message: "smbc_shared_persist_failed",
          runId: progress.runId,
          errorCode: safeSharedErrorCode(error),
        }),
      );
    }
  }
  async #exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.#operationTail;
    let release!: () => void;
    this.#operationTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }
}
// A continuation may start after the very first balance request failed.
// Keep a complete stored pair byte-for-byte. Never join a later response to
// one half of an earlier capture or overwrite an inconsistent inventory.
function hasYenBalance(artifacts: StoredArtifact[], prefix: string): boolean {
  const rawKey = `${prefix}/balance.raw.json.sjis`;
  const normalizedKey = `${prefix}/balance.normalized.json`;
  const raw = artifacts.filter((a) => a.dataset === "balance-raw" || a.key === rawKey);
  const normalized = artifacts.filter(
    (a) => a.dataset === "balance-normalized" || a.key === normalizedKey,
  );
  if (raw.length === 0 && normalized.length === 0) return false;
  if (
    raw.length !== 1 ||
    normalized.length !== 1 ||
    raw[0]?.dataset !== "balance-raw" ||
    raw[0].key !== rawKey ||
    normalized[0]?.dataset !== "balance-normalized" ||
    normalized[0].key !== normalizedKey ||
    raw[0].collectedAt !== normalized[0].collectedAt
  )
    throw new Error("balance_inventory_incomplete");
  return true;
}

const FIXED_COLLECTION_FAILURE_CODES = new Set([
  "foreign_account_selection_unreviewed",
  "foreign_collection_failed",
  "foreign_history_not_collected",
  "foreign_history_entry_heading_count",
  "foreign_history_entry_title_count",
  "foreign_history_entry_title_not_first",
  "foreign_history_entry_title_shape",
  "foreign_history_entry_account_digits",
  "foreign_history_entry_currency_mismatch",
  "foreign_history_result_heading_count",
  "foreign_history_result_title_count",
  "foreign_history_result_title_not_first",
  "foreign_history_result_title_shape",
  "foreign_history_result_account_digits",
  "foreign_history_result_currency_mismatch",
  "foreign_currency_unreviewed",
  "foreign_decimal_invalid",
  "foreign_html_shape_unreviewed",
  "foreign_history_response_unreviewed",
  "foreign_history_range_mismatch",
  "foreign_nonempty_unreviewed",
  "foreign_form_unreviewed",
  "foreign_date_selector_missing",
  "foreign_detail_body_missing",
  "foreign_detail_body_too_large",
  "foreign_history_body_missing",
  "foreign_history_body_too_large",
  "aifddtl_form_missing",
  "aifddt1_form_missing",
  "_formid_field_missing",
  "_token_field_missing",
  "account_detail_body_missing",
  "account_detail_body_too_large",
  "aifcdt3_form_missing",
  "aifcdtl_form_missing",
  "balance_body_missing",
  "balance_body_too_large",
  "balance_invalid",
  "balance_inventory_incomplete",
  "balance_rejected",
  "balance_value_missing",
  "continue_session_body_missing",
  "continue_session_body_too_large",
  "deposits_total_invalid",
  "directheaderform_form_missing",
  "tpaltop_form_missing",
  "transaction_amount_invalid",
  "transaction_balance_invalid",
  "transaction_count_invalid",
  "transaction_date_invalid",
  "transaction_direction_invalid",
  "transactions_body_missing",
  "transactions_body_too_large",
  "transactions_json_invalid",
  "transactions_rejected",
  "transactions_service_time_unavailable",
  "transactions_stop_flag_invalid",
  "withdrawals_total_invalid",
]);
const COLLECTION_HTTP_FAILURE_CODE =
  /^(?:account_detail|balance|continue_session|transactions|foreign_detail|foreign_history)_http_[1-5][0-9]{2}$/u;
export function classifyError(error: unknown): string {
  if (error instanceof DOMException) return "crypto_error";
  if (error instanceof SyntaxError) return "json_parse_failed";
  if (error instanceof TypeError) return "type_error";
  if (error instanceof Error) {
    const code = error.message.toLowerCase();
    if (FIXED_COLLECTION_FAILURE_CODES.has(code) || COLLECTION_HTTP_FAILURE_CODE.test(code)) {
      return code;
    }
  }
  return "unexpected_error";
}
/** Only an allowlisted machine code ever reaches a log line. */
function safeSharedErrorCode(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  return /^[a-z0-9_]{1,64}$/u.test(message) ? message : "shared_persist_failed";
}
function upsertArtifact(artifacts: StoredArtifact[], artifact: StoredArtifact): void {
  const index = artifacts.findIndex((candidate) => candidate.key === artifact.key);
  if (index === -1) artifacts.push(artifact);
  else artifacts[index] = artifact;
}
