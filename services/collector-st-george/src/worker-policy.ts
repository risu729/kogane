import { createHash, timingSafeEqual } from "node:crypto";
import {
  parseStGeorgeSnapshot,
  type StGeorgeSnapshot,
} from "../../../packages/parsers/src/st-george-contract";
import { LoginReadFailure } from "../../../packages/collection/src/recludat-login";
import { sharedRunPersisted, type SharedRunInput } from "./shared-collection";
import type { PersistRunResult, UsageCheckResult } from "../../../packages/collection/src/index";

import { safeFailureCode, thrownFailureCode, type FailureCode } from "./result";
import { parseRunDiagnostic, type RunDiagnostic } from "./run-diagnostic";
import {
  archiveWith,
  EMPTY_ARCHIVE,
  MAX_STATEMENT_BYTES,
  parseStatementReport,
  type StatementArchive,
  type StatementReport,
} from "./statements";

export function authorized(request: Request, expected: string | undefined): boolean {
  if (!expected || expected.length < 32) return false;
  const provided = request.headers.get("authorization")?.match(/^Bearer ([^\s]+)$/u)?.[1];
  if (!provided) return false;
  return timingSafeEqual(
    createHash("sha256").update(provided).digest(),
    createHash("sha256").update(expected).digest(),
  );
}

export interface Credential {
  userId: string;
  securityNumber: string;
  password: string;
}
/** The saved login, with the item's released field that holds the third value the form asks for. */
export const SECURITY_NUMBER_FIELD = "Security number";
export function loginCredential(login: {
  username: string;
  password: string;
  fields: Record<string, string>;
}): Credential {
  const securityNumber = login.fields[SECURITY_NUMBER_FIELD];
  if (!securityNumber) throw new LoginReadFailure("login-missing");
  const credential = { userId: login.username, securityNumber, password: login.password };
  if (Object.values(credential).some((text) => text.length > 256 || /[\r\n\0]/u.test(text)))
    throw new Error("invalid-credentials");
  return credential;
}

export type CollectionOutput =
  | {
      status: "success";
      snapshot: StGeorgeSnapshot;
      termDeposit?: UsageCheckResult;
      statements?: StatementReport;
    }
  | { status: "failed"; reason: FailureCode; diagnostic?: RunDiagnostic };
function checkSnapshot(value: unknown): StGeorgeSnapshot {
  try {
    return parseStGeorgeSnapshot(value);
  } catch {
    throw new Error("invalid-snapshot");
  }
}
export function parseCollectionOutput(value: unknown): CollectionOutput {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("invalid-snapshot");
  const input = value as Record<string, unknown>;
  if (input.status === "failed") {
    const diagnostic = parseRunDiagnostic(input.diagnostic);
    return {
      status: "failed",
      reason: safeFailureCode(input.reason),
      ...(diagnostic ? { diagnostic } : {}),
    };
  }
  // A container image from before one of the last two sends none.
  const known = ["status", "snapshot", "termDeposit", "statements"];
  if (
    input.status !== "success" ||
    input.snapshot === undefined ||
    Object.keys(input).some((key) => !known.includes(key))
  )
    throw new Error("invalid-snapshot");
  // A rejected payload is an invalid snapshot, including when only a
  // history field is malformed. Never salvage part of a refused account.
  const snapshot = checkSnapshot(input.snapshot);
  // Bound the complete projection; durable storage splits it into 64 KiB chunks.
  if (new TextEncoder().encode(JSON.stringify(snapshot)).byteLength > 2 * 1024 * 1024)
    throw new Error("invalid-snapshot");
  const termDeposit =
    input.termDeposit === "unused" || input.termDeposit === "in_use"
      ? input.termDeposit
      : "unreadable";
  return {
    status: "success",
    snapshot,
    termDeposit,
    statements: parseStatementReport(
      input.statements,
      snapshot.accounts.map(({ accountKey }) => accountKey),
    ),
  };
}

export interface StateStorage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<unknown>;
  transaction<T>(closure: (storage: StateStorage) => Promise<T>): Promise<T>;
}
/**
 * A login refusal pauses later logins. The pause records which run caused it,
 * since when, and a salted PBKDF2 digest of the credential that run sent, so a
 * changed credential lifts it by itself. The credential itself is never kept.
 */
interface PausedState {
  kind: "paused";
  reason: FailureCode;
  runId?: string;
  since?: string;
  credential?: CredentialDigest;
}
type PauseState =
  | PausedState
  /** Written before 2026-11-08; read as a pause without a credential digest. */
  | { kind: "blocked"; reason: FailureCode; runId?: string; since?: string };
type StoredState =
  | { kind: "running" }
  | PauseState
  | {
      kind: "pending";
      run: Omit<SharedRunInput, "snapshot">;
      snapshotChunks: number;
      /** The statement files whose bytes follow the snapshot in the chunks, in order. */
      files?: { accountKey: string; date: string; byteSize: number }[];
      /** The digest of the credential this run sent, taken when its login was refused. */
      credential?: CredentialDigest;
    };
export interface PublicRunResult {
  status: "stored" | "blocked" | "paused" | "busy" | "failed";
  reason?: FailureCode | "persistence-incomplete" | "persistence-pending";
  runId?: string;
  terminalKey?: string;
}

export interface CredentialDigest {
  salt: string;
  hash: string;
}
/**
 * Called by a collection once it has read the login and before it contacts the
 * bank. During a pause it throws when the login may not be tried.
 */
export type BeginLogin = (credential: Credential) => Promise<void>;

/** A requested collection lifts a pause for one login at most this often. */
export const REQUESTED_LOGIN_SPACING_MS = 24 * 60 * 60 * 1000;

/**
 * Failures after which another unattended login could make things worse: the
 * bank refused the credentials, or it asked for a person (challenge, OTP,
 * locked account). An HTTP 401/403/429 from the bank, its "Request error" page
 * and an unknown page also block unless a validated diagnostic says the run
 * failed before the login click with no login POST observed. Otherwise each
 * may be how the bank answers a wrong password, so retrying daily could lock
 * the account. These pause later
 * logins until the credential changes or an operator requests a collection.
 * Every other failure (a container or browser crash, a network error, a
 * deadline) is recorded as a failed run and the next scheduled run tries again.
 */
const LOGIN_BLOCKING_CODES: ReadonlySet<FailureCode> = new Set([
  "login-rejected",
  "authentication-challenge",
  "human-required",
  "http-denied",
  "bank-request-error",
  "unexpected-route",
]);
const PRE_SUBMIT_RETRY_CODES: ReadonlySet<FailureCode> = new Set([
  "http-denied",
  "bank-request-error",
  "unexpected-route",
]);
/**
 * Container stages that end before the login button is clicked. The POST count
 * matches one exact URL, so after the click a zero count does not prove that no
 * credential left the browser; only a failure in one of these stages does.
 */
const PRE_SUBMIT_STAGES: ReadonlySet<string> = new Set([
  "request-validation",
  "profile-create",
  "relay-start",
  "display-start",
  "browser-start",
  "browser-ready",
  "browser-connect",
  "extractor-load",
  "login-navigate",
  "login-state",
  "login-form",
  "credential-user-id",
  "credential-security-number",
  "credential-password",
  "login-pre-submit-state",
]);
export function blocksLaterLogins(reason: FailureCode, diagnostic?: RunDiagnostic): boolean {
  if (!LOGIN_BLOCKING_CODES.has(reason)) return false;
  return !(
    PRE_SUBMIT_RETRY_CODES.has(reason) &&
    diagnostic?.loginPostCount === 0 &&
    PRE_SUBMIT_STAGES.has(diagnostic.stage)
  );
}

/** What `withCollectionLease` throws when another execution holds the source. */
const LEASE_REFUSAL = "collection_busy_or_uncertain";
/** What `BeginLogin` throws during a pause that nothing has ended. */
const LOGIN_PAUSED = "login-paused";

export interface TriggerOptions {
  /** An accepted operations-API collection request; the alarm never sets it. */
  operatorRequested?: boolean;
}

/**
 * Serializes attempts in one object. The durable attempt marker is written
 * once the login is read and before any provider request; one left by a reset
 * object is logged and cleared, because the collection lease, not the marker,
 * keeps a second login from overlapping the interrupted one. Nothing here
 * waits for a resume: a pause ends when the credential changes or an operator
 * requests a collection. It ends only right before that login, so an attempt
 * that stops earlier (a busy source, a login that cannot be read) keeps it.
 */
export class CollectionCoordinator {
  private active = false;
  constructor(
    private readonly storage: StateStorage,
    private readonly collect: (
      runId: string,
      archive: StatementArchive,
      begin: BeginLogin,
    ) => Promise<CollectionOutput>,
    private readonly persist: (run: SharedRunInput) => Promise<PersistRunResult>,
    private readonly now: () => number = Date.now,
  ) {}
  async trigger(options: TriggerOptions = {}): Promise<PublicRunResult> {
    if (this.active) return { status: "busy" };
    this.active = true;
    try {
      let state = await this.storage.get<StoredState>("state");
      if (state?.kind === "running") {
        // The object was reset during an attempt. Its lease outlived it, so no
        // other attempt can still be running once this one holds the lease.
        logBlockEvent({ event: "st-george-interrupted-attempt-cleared" });
        await this.storage.delete("state");
        state = undefined;
      }
      let pause: PauseState | undefined;
      if (state?.kind === "paused" || state?.kind === "blocked") {
        if (blocksLaterLogins(state.reason)) pause = state;
        else {
          logPauseLifted(state, "not-a-login-refusal");
          await this.storage.delete("state");
        }
        state = undefined;
      }
      const requested = pause !== undefined && (await this.requestedLogin(options));
      // Without a digest nothing can show a changed login, so none is read.
      if (pause && !requested && !digestOf(pause)) return skipped(pause, "no-credential-digest");
      let run: SharedRunInput;
      let pending: Extract<StoredState, { kind: "pending" }>;
      if (state?.kind === "pending") {
        pending = state;
        run = await this.readPending(pending);
      } else {
        const startedAt = new Date(this.now()).toISOString();
        const runId = crypto.randomUUID();
        const attemptId = `attempt-${crypto.randomUUID()}`;
        let sent: Credential | undefined;
        // This must finish before any container or provider request starts.
        const begin: BeginLogin = async (credential) => {
          if (pause) {
            const cause = (await credentialChanged(pause, credential))
              ? "credential-changed"
              : requested
                ? "requested-collection"
                : null;
            if (cause === null) throw new Error(LOGIN_PAUSED);
            if (cause === "requested-collection")
              await this.storage.put("requestedLoginAt", this.now());
            logPauseLifted(pause, cause);
          }
          await this.storage.put("state", { kind: "running" });
          sent = credential;
        };
        let output: CollectionOutput;
        try {
          output = await this.collect(runId, await this.archive(), begin);
          if (output.status === "success") checkSnapshot(output.snapshot);
        } catch (error) {
          const message = error instanceof Error ? error.message : null;
          // Another execution holds the source; nothing was contacted.
          if (message === LEASE_REFUSAL) return { status: "busy" };
          // The pause stands: the bank was not asked, and there is no run to store.
          if (pause && !sent) {
            if (message === LOGIN_PAUSED) return skipped(pause, "credential-unchanged");
            const reason = thrownFailureCode(error);
            logSkipped(pause, reason);
            return { status: "failed", reason };
          }
          output = {
            status: "failed",
            reason: thrownFailureCode(error),
          };
        }
        run = {
          runId,
          attemptId,
          startedAt,
          completedAt: new Date(this.now()).toISOString(),
          ...(output.status === "success"
            ? {
                snapshot: output.snapshot,
                termDeposit: output.termDeposit ?? "unreadable",
                ...(output.statements ? { statements: output.statements } : {}),
              }
            : {
                reason: output.reason,
                ...(output.diagnostic ? { diagnostic: output.diagnostic } : {}),
              }),
        };
        // The digest is of the login that this attempt sent, so one changed
        // before a late persist cannot be mistaken for it.
        const credential =
          sent && run.reason !== undefined && blocksLaterLogins(run.reason, run.diagnostic)
            ? await newDigest(sent)
            : undefined;
        // Save validated financial evidence, never the credential or browser session.
        pending = await this.writePending(run, credential);
      }
      let result: PersistRunResult;
      try {
        result = await this.persist(run);
      } catch {
        return { status: "failed", reason: "persistence-incomplete", runId: run.runId };
      }
      if (!sharedRunPersisted(result))
        return { status: "failed", reason: "persistence-incomplete", runId: run.runId };
      if (run.reason !== undefined) {
        const paused = blocksLaterLogins(run.reason, run.diagnostic);
        const credential = pending.credential;
        await this.finishPending(
          pending,
          paused
            ? {
                kind: "paused",
                reason: run.reason,
                runId: run.runId,
                since: run.completedAt,
                ...(credential ? { credential } : {}),
              }
            : undefined,
        );
        if (paused)
          logBlockEvent({
            event: "st-george-collection-paused",
            reason: run.reason,
            pausedRunId: run.runId,
            pausedSince: run.completedAt,
            liftedBy: "credential-change-or-requested-collection",
          });
        return {
          status: paused ? "blocked" : "failed",
          reason: run.reason,
          runId: run.runId,
          terminalKey: result.terminalKey,
        };
      }
      const stored = run.statements && archiveWith(await this.archive(), run.statements);
      await this.finishPending(pending, undefined, stored);
      return { status: "stored", runId: run.runId, terminalKey: result.terminalKey };
    } finally {
      this.active = false;
    }
  }
  /**
   * Whether an operator's request may try one login during a pause: at most
   * once per `REQUESTED_LOGIN_SPACING_MS`, whoever sends the request.
   */
  private async requestedLogin(options: TriggerOptions): Promise<boolean> {
    if (options.operatorRequested !== true) return false;
    const last = await this.storage.get<number>("requestedLoginAt");
    return typeof last !== "number" || this.now() - last >= REQUESTED_LOGIN_SPACING_MS;
  }
  private async archive(): Promise<StatementArchive> {
    return (await this.storage.get<StatementArchive>("statements")) ?? EMPTY_ARCHIVE;
  }
  private chunkKey(runId: string, index: number): string {
    return `pending:${runId}:${index}`;
  }
  private async writePending(
    run: SharedRunInput,
    credential?: CredentialDigest,
  ): Promise<Extract<StoredState, { kind: "pending" }>> {
    const { snapshot, statements, ...metadata } = run;
    const files = statements?.files ?? [];
    const bytes =
      snapshot === undefined
        ? new Uint8Array()
        : joined([
            new TextEncoder().encode(JSON.stringify(snapshot)),
            ...files.map((file) => file.bytes),
          ]);
    const chunkSize = 64 * 1024;
    const pending = {
      kind: "pending" as const,
      run: { ...metadata, ...(statements ? { statements: { ...statements, files: [] } } : {}) },
      snapshotChunks: Math.ceil(bytes.length / chunkSize),
      files: files.map(({ accountKey, date, bytes: { byteLength: byteSize } }) => ({
        accountKey,
        date,
        byteSize,
      })),
      ...(credential ? { credential } : {}),
    };
    // Metadata and all chunks commit atomically; no network request occurs in this transaction.
    await this.storage.transaction(async (storage) => {
      for (let index = 0; index < pending.snapshotChunks; index++) {
        await storage.put(
          this.chunkKey(run.runId, index),
          bytes.slice(index * chunkSize, (index + 1) * chunkSize),
        );
      }
      await storage.put("state", pending);
    });
    return pending;
  }
  private async readPending(
    pending: Extract<StoredState, { kind: "pending" }>,
  ): Promise<SharedRunInput> {
    if (pending.snapshotChunks === 0) return pending.run;
    if (
      !Number.isInteger(pending.snapshotChunks) ||
      pending.snapshotChunks < 0 ||
      // 2 MiB of snapshot and the statement files of one run.
      pending.snapshotChunks > 33 + MAX_STATEMENT_BYTES / (64 * 1024)
    )
      throw new Error("invalid-snapshot");
    const chunks: Uint8Array[] = [];
    for (let index = 0; index < pending.snapshotChunks; index++) {
      const chunk = await this.storage.get<Uint8Array>(this.chunkKey(pending.run.runId, index));
      if (!(chunk instanceof Uint8Array) || chunk.length > 64 * 1024)
        throw new Error("invalid-snapshot");
      chunks.push(chunk);
    }
    const bytes = joined(chunks);
    // Absent in a run stored before the statements were collected.
    const files = pending.files ?? [];
    let offset = bytes.length - files.reduce((size, { byteSize }) => size + byteSize, 0);
    const snapshot = parseStGeorgeSnapshot(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, offset))),
    );
    const { statements } = pending.run;
    if (!statements) return { ...pending.run, snapshot };
    const read = files.map(({ byteSize, ...file }) => ({
      ...file,
      bytes: bytes.slice(offset, (offset += byteSize)),
    }));
    return { ...pending.run, snapshot, statements: { ...statements, files: read } };
  }
  private async finishPending(
    pending: Extract<StoredState, { kind: "pending" }>,
    state?: StoredState,
    archive?: StatementArchive,
  ): Promise<void> {
    await this.storage.transaction(async (storage) => {
      if (archive !== undefined) await storage.put("statements", archive);
      if (state === undefined) await storage.delete("state");
      else await storage.put("state", state);
      for (let index = 0; index < pending.snapshotChunks; index++)
        await storage.delete(this.chunkKey(pending.run.runId, index));
    });
  }
}

function joined(parts: readonly Uint8Array[]): Uint8Array {
  const bytes = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

/** Fixed event names, closed codes, run UUIDs and timestamps only. */
function logBlockEvent(
  fields: { event: string; reason?: FailureCode } & Record<string, string | null>,
): void {
  try {
    console.warn(JSON.stringify(fields));
  } catch {
    /* A diagnostic must not change the run. */
  }
}

function logPauseLifted(pause: PauseState, cause: string): void {
  logBlockEvent({
    event: "st-george-pause-lifted",
    reason: pause.reason,
    pausedRunId: pause.runId ?? null,
    cause,
  });
}

function logSkipped(pause: PauseState, cause: string): void {
  logBlockEvent({
    event: "st-george-collection-skipped-paused",
    reason: pause.reason,
    pausedRunId: pause.runId ?? null,
    pausedSince: pause.since ?? null,
    liftedBy: "credential-change-or-requested-collection",
    cause,
  });
}

/** The answer of a trigger that a pause stopped, and its log line. */
function skipped(pause: PauseState, cause: string): PublicRunResult {
  logSkipped(pause, cause);
  return {
    status: "paused",
    reason: pause.reason,
    ...(pause.runId ? { runId: pause.runId } : {}),
  };
}

const digestOf = (pause: PauseState) => (pause.kind === "paused" ? pause.credential : undefined);
async function credentialChanged(pause: PauseState, credential: Credential): Promise<boolean> {
  const refused = digestOf(pause);
  return (
    refused !== undefined && (await credentialDigest(credential, refused.salt)) !== refused.hash
  );
}
async function newDigest(credential: Credential): Promise<CredentialDigest> {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const salt = btoa(String.fromCharCode(...bytes));
  return { salt, hash: await credentialDigest(credential, salt) };
}

const PBKDF2_ITERATIONS = 100_000;
/** A salted PBKDF2-SHA-256 digest of the login's three values. */
export async function credentialDigest(credential: Credential, salt: string): Promise<string> {
  const material = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(
      JSON.stringify([credential.userId, credential.securityNumber, credential.password]),
    ),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt: Uint8Array.from(atob(salt), (c) => c.charCodeAt(0)),
      iterations: PBKDF2_ITERATIONS,
    },
    material,
    256,
  );
  return btoa(String.fromCharCode(...new Uint8Array(bits)));
}
