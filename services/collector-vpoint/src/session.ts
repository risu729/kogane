import { DurableObject } from "cloudflare:workers";
import {
  beginVPointEmailLogin,
  completeVPointEmailLogin,
  type VPointEmailChallengeState,
  type VPointLoginResult,
} from "./auth";
import { logAuthTrace, logEvent, logFailure } from "./diagnostics";
import { tracedFetch, vPointTrace, type VPointTrace } from "./trace";
import { extractVPointTextCode, isCollectorRecipient } from "./email";
import { runCollection } from "./collection-runtime";
import { recordProviderLogin } from "../../../packages/collection/src/provider-login";
import { emailSessionRef, persistVPointPayOfferRun } from "./shared-run";
import { offeredVPointPayNotice, prepareVPointPayOffer } from "./vpoint-pay-offer";
import type { OfferedNoticeType } from "./vpoint-pay-notice";
import {
  acceptedManifest,
  freshAttempt,
  parseFumiOffer,
  parseFumiReceiptRequest,
  receipt,
  validTime,
  type FumiReceipt,
  type FumiReceiptRequest,
  type ParsedFumiOffer,
} from "./fumi-offer";

const SESSION_KEY = "session-cookie";
const PENDING_KEY = "email-challenge";
const REQUESTING_KEY = "email-requesting";
const JOB_KEY = "fumi:job";
// Every archived provider email states a five-minute code validity. Four minutes
// leaves a margin for the submission that follows the accepted email.
const CHALLENGE_TTL_MS = 4 * 60_000;
const WATCHDOG_MS = 2 * 60_000;
const COLLECTION_WATCHDOG_MS = 15 * 60_000;
const receiptKey = (operationId: string) => `fumi:receipt:${operationId}`;
const sourceKey = (rawSha256: string) => `fumi:source:${rawSha256}`;
type JobStage = "queued" | "authenticating" | "collection_queued" | "collecting";
/** What is stored names the offer by its body's digest, whether Fumi sent one or not. */
type StoredIdentity = Required<FumiReceiptRequest>;
interface JobBase extends StoredIdentity {
  sourceSha256: string;
  requestedAt: string;
  runId: string;
}
type Job =
  | (JobBase & { stage: "queued"; code: string; challenge: VPointEmailChallengeState })
  | (JobBase & { stage: Exclude<JobStage, "queued"> });
interface StoredReceipt {
  value: StoredIdentity & Pick<FumiReceipt, "result">;
  state: JobStage | "complete" | "failed" | "uncertain" | "no_claim" | "accepted_alias" | "stored";
}
export interface EmailChallengeResult {
  status: "created" | "pending";
  requestedAt: string;
}

function identity({ operationId, requestSha256 }: StoredIdentity): StoredIdentity {
  return { schemaVersion: 1, operationId, requestSha256 };
}
function storedValue(offer: ParsedFumiOffer, result: FumiReceipt["result"]) {
  const { schemaVersion, operationId, bodySha256 } = offer;
  return { schemaVersion, operationId, requestSha256: bodySha256, result };
}
function jobStage(job: JobBase, stage: Exclude<JobStage, "queued">): Job {
  // Never retain the code or provider challenge after the external attempt begins.
  return {
    ...identity(job),
    sourceSha256: job.sourceSha256,
    requestedAt: job.requestedAt,
    runId: job.runId,
    stage,
  };
}
function fresh(requestedAt: string, now = Date.now()): boolean {
  const timestamp = Date.parse(requestedAt);
  return Number.isFinite(timestamp) && timestamp <= now && now - timestamp < CHALLENGE_TTL_MS;
}
function inRequestWindow(receivedAt: string, requestedAt: string, now: number): boolean {
  const received = Date.parse(receivedAt),
    requested = Date.parse(requestedAt);
  return (
    validTime(receivedAt) &&
    received >= requested &&
    received <= now &&
    received - requested < CHALLENGE_TTL_MS
  );
}

export class VPointSession extends DurableObject<Env> {
  private authInFlight: Promise<EmailChallengeResult> | null = null;
  private readonly state: DurableObjectState;
  private readonly environment: Env;
  constructor(state: DurableObjectState, env: Env) {
    super(state, env);
    this.state = state;
    this.environment = env;
  }
  async getSession(): Promise<string | null> {
    return (await this.state.storage.get<string>(SESSION_KEY)) ?? null;
  }
  async invalidateSession(): Promise<void> {
    await this.state.storage.delete(SESSION_KEY);
  }
  async ensureEmailChallenge(runId = crypto.randomUUID()): Promise<EmailChallengeResult> {
    const job = await this.state.storage.get<Job>(JOB_KEY);
    if (job) return { status: "pending", requestedAt: job.requestedAt };
    const pending = await this.state.storage.get<VPointEmailChallengeState>(PENDING_KEY);
    if (pending && fresh(pending.requestedAt))
      return { status: "pending", requestedAt: pending.requestedAt };
    if (this.authInFlight) return this.authInFlight;
    this.authInFlight = this.createEmailChallenge(runId);
    try {
      return await this.authInFlight;
    } finally {
      this.authInFlight = null;
    }
  }
  async fumiReceipt(value: unknown): Promise<FumiReceipt> {
    const input = parseFumiReceiptRequest(value);
    const found = await this.state.storage.get<StoredReceipt>(receiptKey(input.operationId));
    return found ? this.previous(found, input) : receipt(input, "not_found");
  }
  async fumiOffer(value: unknown): Promise<FumiReceipt> {
    const input = await parseFumiOffer(value);
    const accepted = await acceptedManifest(input);
    const notice = accepted ? offeredVPointPayNotice(input.input) : null;
    if (notice) return this.fumiPayNotice(input, notice);
    return this.state.storage.transaction(async (txn) => {
      const previous = await txn.get<StoredReceipt>(receiptKey(input.operationId));
      if (previous) return this.previous(previous, input);
      // Recheck after parsing/hashing and within the atomic claim transaction.
      if (!freshAttempt(input, Date.now())) return receipt(input, "retryable_error");
      if (
        !accepted ||
        input.input.subject === undefined ||
        input.input.text === undefined ||
        input.input.envelope === undefined
      )
        return this.recordNoClaim(txn, input, "rejected");
      const recipient = this.environment.VPOINT_EMAIL_RECIPIENT;
      const code = extractVPointTextCode(input.input.subject, input.input.text);
      if (!recipient) return this.recordNoClaim(txn, input, "rejected");
      if (!isCollectorRecipient(input.input.envelope.to, [recipient]) || !code)
        return this.recordNoClaim(txn, input, "not_applicable");
      return this.claim(
        txn,
        input,
        input.source.rawSha256,
        input.source.receivedAt,
        code,
        crypto.randomUUID(),
      );
    });
  }
  /**
   * Stores one V Point Pay notice Fumi offered (ADR 0115, amendment
   * 2026-12-23). `handled` is answered only once the run's terminal is in DATA.
   * The run id is the message digest, so an attempt that lost its answer writes
   * the same terminal again and `retryable_error` is always safe to repeat.
   */
  private async fumiPayNotice(
    input: ParsedFumiOffer,
    eventType: OfferedNoticeType,
  ): Promise<FumiReceipt> {
    const previous = await this.state.storage.get<StoredReceipt>(receiptKey(input.operationId));
    if (previous) return this.previous(previous, input);
    const report = (result: FumiReceipt["result"], detail: Record<string, unknown>) =>
      logEvent({ event: "vpoint-pay-notice-offer", eventType, result, ...detail });
    if (!freshAttempt(input, Date.now())) {
      report("retryable_error", { reason: "attempt_expired" });
      return receipt(input, "retryable_error");
    }
    const prepared = await prepareVPointPayOffer(
      input,
      eventType,
      this.environment.VPOINT_PAY_EMAIL_RECIPIENT,
    );
    if ("declined" in prepared) {
      report("not_applicable", { reason: prepared.declined });
      return this.recordResult(input, "not_applicable", "no_claim");
    }
    let persisted;
    let storeReason: string | undefined;
    try {
      persisted = await persistVPointPayOfferRun(
        this.environment.DATA,
        prepared,
        this.environment.COLLECTOR_SCHEMA_VERSION,
      );
      if ("reasonCode" in persisted) storeReason = persisted.reasonCode;
      if (persisted.outcome === "incomplete") throw new Error("vpoint_pay_offer_incomplete");
      // A conflict is this message already stored under another terminal, by an
      // offer with another pin or by the former Email route: the notice is kept.
      // A terminal that cannot be read is not evidence of that.
      if (persisted.outcome === "conflict" && persisted.reasonCode !== "terminal_digest_mismatch")
        throw new Error("vpoint_pay_offer_terminal_unreadable");
    } catch (error) {
      const runId = crypto.randomUUID();
      const envelope = input.input.envelope;
      const trace = vPointTrace(runId, [
        envelope?.from,
        envelope?.to,
        this.environment.VPOINT_EMAIL_RECIPIENT,
        this.environment.VPOINT_PAY_EMAIL_RECIPIENT,
        this.environment.VPOINT_MEMBER_NUMBER,
      ]);
      trace.setStage("email-store");
      trace.failure("email-store", error);
      logFailure(runId, "email-store", error);
      report("retryable_error", { reason: "store_failed", storeReason, runId });
      return receipt(input, "retryable_error");
    }
    report("handled", {
      terminalOutcome: persisted.outcome,
      terminalKey: persisted.terminalKey,
      terminalDigest: persisted.terminalDigest,
    });
    return this.recordResult(input, "handled", "stored");
  }
  private async recordResult(
    input: ParsedFumiOffer,
    result: "handled" | "not_applicable",
    state: StoredReceipt["state"],
  ): Promise<FumiReceipt> {
    return this.state.storage.transaction(async (txn) => {
      const previous = await txn.get<StoredReceipt>(receiptKey(input.operationId));
      if (previous) return this.previous(previous, input);
      const value = storedValue(input, result);
      await txn.put(receiptKey(input.operationId), { value, state } satisfies StoredReceipt);
      return receipt(input, result);
    });
  }
  override async alarm(): Promise<void> {
    const job = await this.state.storage.get<Job>(JOB_KEY);
    if (!job) {
      await this.state.storage.transaction(async (txn) => {
        const pending = await txn.get<VPointEmailChallengeState>(PENDING_KEY);
        if (pending && !fresh(pending.requestedAt)) await txn.delete(PENDING_KEY);
      });
      return;
    }
    if (job.stage === "queued") {
      if (!fresh(job.requestedAt)) {
        await this.finishJob(job, "failed");
        return;
      }
      if (!(await this.startJob(job, "authenticating"))) return;
      try {
        const authenticated = await this.completeLogin(job, job.runId);
        await this.state.storage.transaction(async (txn) => {
          const current = await txn.get<Job>(JOB_KEY);
          if (
            !current ||
            current.operationId !== job.operationId ||
            current.stage !== "authenticating"
          )
            return;
          await txn.put(SESSION_KEY, authenticated.sessionCookie);
          await txn.put(JOB_KEY, jobStage(job, "collection_queued"));
          await this.state.storage.setAlarm(Date.now() + 1);
        });
      } catch {
        await this.finishJob(job, "failed");
      }
      return;
    }
    if (job.stage === "collection_queued") {
      if (!(await this.startJob(job, "collecting"))) return;
      try {
        const result = await runCollection(
          this.environment,
          { parentRunId: job.runId, acquisitionSessionRef: emailSessionRef(job.sourceSha256) },
          this,
        );
        await this.finishJob(
          job,
          result.manifest.status !== "failed" && result.terminal.persisted ? "complete" : "failed",
        );
      } catch {
        await this.finishJob(job, "failed");
      }
      return;
    }
    // A restart after an external attempt may have lost its response. Never replay it.
    await this.finishJob(job, "uncertain");
  }
  private previous(stored: StoredReceipt, input: FumiReceiptRequest): FumiReceipt {
    // Without a digest the operation id alone says that it is the same offer.
    const same =
      input.requestSha256 === undefined || input.requestSha256 === stored.value.requestSha256;
    return receipt(input, same ? stored.value.result : "rejected");
  }
  private async recordNoClaim(
    txn: DurableObjectTransaction,
    input: ParsedFumiOffer,
    result: "not_applicable" | "rejected",
  ): Promise<FumiReceipt> {
    await txn.put(receiptKey(input.operationId), {
      value: storedValue(input, result),
      state: "no_claim",
    } satisfies StoredReceipt);
    return receipt(input, result);
  }
  private async claim(
    txn: DurableObjectTransaction,
    input: ParsedFumiOffer,
    sourceSha256: string,
    receivedAt: string,
    code: string,
    runId: string,
  ): Promise<FumiReceipt> {
    if (await txn.get<string>(sourceKey(sourceSha256))) {
      if (!freshAttempt(input, Date.now())) return receipt(input, "retryable_error");
      await txn.put(receiptKey(input.operationId), {
        value: storedValue(input, "handled"),
        state: "accepted_alias",
      } satisfies StoredReceipt);
      return receipt(input, "handled");
    }
    if (await txn.get(JOB_KEY)) return receipt(input, "retryable_error");
    const requesting = await txn.get<{ requestedAt: string }>(REQUESTING_KEY);
    if (requesting && Date.now() - Date.parse(requesting.requestedAt) < WATCHDOG_MS)
      return receipt(input, "retryable_error");
    const pending = await txn.get<VPointEmailChallengeState>(PENDING_KEY),
      now = Date.now();
    if (
      !pending ||
      !fresh(pending.requestedAt, now) ||
      !inRequestWindow(receivedAt, pending.requestedAt, now)
    )
      return this.recordNoClaim(txn, input, "not_applicable");
    if (!freshAttempt(input, Date.now())) return receipt(input, "retryable_error");
    const job: Job = {
      schemaVersion: 1,
      operationId: input.operationId,
      requestSha256: input.bodySha256,
      sourceSha256,
      requestedAt: pending.requestedAt,
      runId,
      stage: "queued",
      challenge: pending,
      code,
    };
    await txn.put({
      [JOB_KEY]: job,
      [receiptKey(input.operationId)]: {
        value: storedValue(input, "handled"),
        state: "queued",
      } satisfies StoredReceipt,
      [sourceKey(sourceSha256)]: input.operationId,
    });
    await txn.delete(PENDING_KEY);
    // SQLite alarm writes participate in the surrounding storage transaction.
    await this.state.storage.setAlarm(Date.now() + 1000);
    return receipt(input, "handled");
  }
  private async startJob(job: Job, stage: "authenticating" | "collecting"): Promise<boolean> {
    return this.state.storage.transaction(async (txn) => {
      const current = await txn.get<Job>(JOB_KEY);
      if (!current || current.operationId !== job.operationId || current.stage !== job.stage)
        return false;
      await txn.put(JOB_KEY, jobStage(job, stage));
      await txn.put(receiptKey(job.operationId), {
        value: { ...identity(job), result: "handled" },
        state: stage,
      } satisfies StoredReceipt);
      await this.state.storage.setAlarm(
        Date.now() + (stage === "collecting" ? COLLECTION_WATCHDOG_MS : WATCHDOG_MS),
      );
      return true;
    });
  }
  private async finishJob(job: JobBase, state: "complete" | "failed" | "uncertain"): Promise<void> {
    await this.state.storage.transaction(async (txn) => {
      const current = await txn.get<Job>(JOB_KEY);
      if (!current || current.operationId !== job.operationId) return;
      await txn.put(receiptKey(job.operationId), {
        value: { ...identity(job), result: "handled" },
        state,
      } satisfies StoredReceipt);
      await txn.delete(JOB_KEY);
      await this.state.storage.deleteAlarm();
    });
    logEvent({ event: "vpoint-owner-job", runId: job.runId, status: state });
  }
  /**
   * A `collector-trace` emitter for one login step (ADR 0135), with the member
   * number, the e-mail addresses and the given values registered first.
   */
  private authTrace(runId: string, stage: string, secrets: unknown[] = []): VPointTrace {
    const trace = vPointTrace(runId, [
      this.environment.VPOINT_MEMBER_NUMBER,
      this.environment.VPOINT_EMAIL_RECIPIENT,
      ...secrets,
    ]);
    trace.setStage(stage);
    return trace;
  }
  /** Submits the e-mailed code of a claimed job; every request is traced. */
  private async completeLogin(
    job: Extract<Job, { stage: "queued" }>,
    runId: string,
  ): Promise<VPointLoginResult> {
    const trace = this.authTrace(runId, "email-auth-complete", [
      job.code,
      ...job.challenge.cookies.map((cookie) => cookie.value),
    ]);
    // The code submission is the login V Point notifies (ADR 0140).
    await recordProviderLogin(this.environment.SCHEDULE_DB, "vpoint", "email-code");
    return trace.op("email-auth-complete", () =>
      completeVPointEmailLogin({
        state: job.challenge,
        code: job.code,
        fetcher: tracedFetch(trace),
        onTrace: (step) => logAuthTrace(runId, step),
      }),
    );
  }
  private async createEmailChallenge(runId: string): Promise<EmailChallengeResult> {
    const token = crypto.randomUUID(),
      requestedAt = new Date().toISOString();
    const canStart = await this.state.storage.transaction(async (txn) => {
      if (await txn.get(JOB_KEY)) return false;
      const existing = await txn.get<{ token: string; requestedAt: string }>(REQUESTING_KEY);
      if (existing && Date.now() - Date.parse(existing.requestedAt) < WATCHDOG_MS) return false;
      await txn.put(REQUESTING_KEY, { token, requestedAt });
      await txn.delete(PENDING_KEY);
      return true;
    });
    if (!canStart) return { status: "pending", requestedAt };
    try {
      const memberNumber = this.environment.VPOINT_MEMBER_NUMBER;
      if (!memberNumber) throw new Error("Missing Worker secret: VPOINT_MEMBER_NUMBER");
      const trace = this.authTrace(runId, "email-challenge-request");
      const challenge = await trace.op("email-challenge-request", () =>
        beginVPointEmailLogin({
          memberNumber,
          fetcher: tracedFetch(trace),
          onTrace: (step) => logAuthTrace(runId, step),
        }),
      );
      const committed = await this.state.storage.transaction(async (txn) => {
        const requesting = await txn.get<{ token: string }>(REQUESTING_KEY);
        if (requesting?.token !== token || (await txn.get(JOB_KEY))) return false;
        await txn.put(PENDING_KEY, challenge.state);
        await txn.delete(REQUESTING_KEY);
        await this.state.storage.setAlarm(
          Math.max(Date.now() + 1, Date.parse(challenge.requestedAt) + CHALLENGE_TTL_MS),
        );
        return true;
      });
      if (!committed) throw new Error("V Point email challenge superseded");
      return { status: "created", requestedAt: challenge.requestedAt };
    } finally {
      await this.state.storage.transaction(async (txn) => {
        const requesting = await txn.get<{ token: string }>(REQUESTING_KEY);
        if (requesting?.token === token) await txn.delete(REQUESTING_KEY);
      });
    }
  }
}
