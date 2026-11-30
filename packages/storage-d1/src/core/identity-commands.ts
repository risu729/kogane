// Identity commands (review 04 section 3, addendum A06). A manual decision is
// a durable, corrigible record: every command carries an operation id for
// idempotent resend, a server-verified actor, and the revision it expects.
// `assign` appends a manual mapping revision and its decision (or, for the
// automatic instrument adoption rule only, a `rule` revision and decision); `release-override`
// appends a decision that removes the manual decision's protection from the
// current revision on; it writes no mapping, and the rule's revision comes
// when a later identity run plans the reference (ADR 0001 amendment
// 2026-12-01). Neither deletes or updates a mapping row. All writes of one
// command form one D1 batch (one transaction) whose statements are guarded on
// the ledger row, so a failed guard writes nothing and a trigger failure
// aborts everything.
import type { D1Like } from "../d1.ts";
import { canonicalDigest } from "../../../domain/src/context.ts";
import { identityKey } from "./identity-keys.ts";

const IDENTITY_COMMAND_ACTIONS = ["assign", "release-override"] as const;
type IdentityCommandAction = (typeof IDENTITY_COMMAND_ACTIONS)[number];
type IdentityCommandKind = "account" | "instrument";
type ActorVerification = "server" | "legacy-unknown";

export interface IdentityCommand {
  /** Caller-chosen idempotency key. A resend with the same payload replays the stored result. */
  operationId: string;
  /** The principal the server verified; never copied from a request body. */
  actorId: string;
  actorVerification: ActorVerification;
  action: IdentityCommandAction;
  kind: IdentityCommandKind;
  referenceId: string;
  /** Current mapping revision the caller saw; anything else is a conflict. */
  expectedRevision: number;
  /** Required for `assign`; must be null for `release-override`. */
  targetId: string | null;
  reason: string;
}

interface IdentityCommandReceipt {
  operationId: string;
  action: IdentityCommandAction;
  kind: IdentityCommandKind;
  referenceId: string;
  /** Mapping revision after the command: `expectedRevision + 1` for assign, unchanged for release. */
  revision: number;
  mappingId: string | null;
  decisionRevisionId: string;
  payloadDigest: string;
}

export type IdentityCommandError =
  | "invalid_command"
  | "idempotency_conflict"
  | "revision_conflict"
  | "target_missing"
  | "target_metadata_ambiguous"
  | "no_active_override";

export type IdentityCommandResult =
  | { ok: true; replayed: boolean; receipt: IdentityCommandReceipt }
  | { ok: false; error: IdentityCommandError };

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,255}$/u;
const REF_PATTERN = /^[^\u0000-\u001f]{1,512}$/u;

function validIdentityCommand(value: unknown): value is IdentityCommand {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const c = value as Record<string, unknown>;
  return (
    typeof c.operationId === "string" &&
    ID_PATTERN.test(c.operationId) &&
    typeof c.actorId === "string" &&
    ID_PATTERN.test(c.actorId) &&
    (c.actorVerification === "server" || c.actorVerification === "legacy-unknown") &&
    (c.action === "assign" || c.action === "release-override") &&
    (c.kind === "account" || c.kind === "instrument") &&
    typeof c.referenceId === "string" &&
    REF_PATTERN.test(c.referenceId) &&
    typeof c.expectedRevision === "number" &&
    Number.isSafeInteger(c.expectedRevision) &&
    c.expectedRevision >= 1 &&
    (c.action === "assign"
      ? typeof c.targetId === "string" && REF_PATTERN.test(c.targetId)
      : c.targetId === null) &&
    typeof c.reason === "string" &&
    c.reason.trim() !== "" &&
    c.reason.length <= 1000
  );
}

/** The digest that makes a resend comparable; the actor and operation id are outside it. */
async function identityCommandDigest(command: IdentityCommand): Promise<string> {
  return canonicalDigest({
    action: command.action,
    kind: command.kind,
    referenceId: command.referenceId,
    expectedRevision: command.expectedRevision,
    targetId: command.targetId,
    reason: command.reason,
  });
}

interface OperationRow {
  actor_id: string;
  payload_digest: string;
  result_json: string;
}

function tables(kind: IdentityCommandKind) {
  const account = kind === "account";
  return {
    table: account ? "account_mappings" : "instrument_mappings",
    reference: account ? "source_account_id" : "identifier_id",
    target: account ? "account_id" : "instrument_id",
    entities: account ? "accounts" : "instruments",
    currentView: account ? "current_account_mappings" : "current_instrument_mappings",
    subjectKind: account ? "account_mapping" : "instrument_mapping",
  };
}

/** Target label/status come from its current claims, or the entity when it has none. */
async function targetMetadata(
  db: D1Like,
  command: IdentityCommand,
): Promise<{ label: string; status: string } | IdentityCommandError> {
  const { currentView, reference, target, entities } = tables(command.kind);
  const same = await db
    .prepare(`SELECT label,status FROM ${currentView} WHERE ${reference}=? AND ${target}=?`)
    .bind(command.referenceId, command.targetId)
    .first<{ label: string; status: string }>();
  const claims = same
    ? [same]
    : (
        await db
          .prepare(`SELECT DISTINCT label,status FROM ${currentView} WHERE ${target}=? LIMIT 2`)
          .bind(command.targetId)
          .all<{ label: string; status: string }>()
      ).results;
  if (claims.length > 1) return "target_metadata_ambiguous";
  const metadata =
    claims[0] ??
    (await db
      .prepare(`SELECT label,status FROM ${entities} WHERE id=?`)
      .bind(command.targetId)
      .first<{ label: string; status: string }>());
  return metadata ?? "target_missing";
}

function replayOrConflict(
  command: IdentityCommand,
  digest: string,
  stored: OperationRow,
): IdentityCommandResult {
  if (stored.payload_digest !== digest || stored.actor_id !== command.actorId)
    return { ok: false, error: "idempotency_conflict" };
  return { ok: true, replayed: true, receipt: JSON.parse(stored.result_json) };
}

/** One statement of the command's batch, as SQL plus its bindings. */
interface IdentityCommandWrite {
  sql: string;
  binds: readonly unknown[];
}

/**
 * An extra condition on the ledger insert, for a caller that reserves its own
 * idempotency row in the same transaction first (the A09 change commit). Every
 * later statement is already joined to the ledger row, so guarding that one
 * statement guards the whole command.
 */
export interface IdentityCommandGuard {
  sql: string;
  binds: readonly unknown[];
}

/**
 * How an `assign` is recorded. `manual` (the default) is a person's or an
 * agent's command: a protected manual revision. `rule` is an automatic
 * adoption (`instrument-auto-v1`, ADR 0055 amendment 2026-11-08): a `rule`
 * mapping revision with a `rule` assign decision, which protects nothing, so
 * a person's later command or release-override is never blocked by it.
 * `evidenceRefs` are added to the decision after its own mapping reference.
 */
export interface IdentityAssignRecording {
  method?: "manual" | "rule";
  evidenceRefs?: readonly string[];
}

const EVIDENCE_REF = /^[a-z][a-z_-]{0,63}:[^\u0000-\u001f]{1,512}$/u;

function validRecording(command: IdentityCommand, recording: IdentityAssignRecording): boolean {
  const method = recording.method ?? "manual";
  if (method !== "manual" && method !== "rule") return false;
  if (method === "rule" && (command.action !== "assign" || !command.actorId.startsWith("rule:")))
    return false;
  const refs = recording.evidenceRefs ?? [];
  return (
    refs.length <= 16 && refs.every((ref) => typeof ref === "string" && EVIDENCE_REF.test(ref))
  );
}

export interface PreparedIdentityCommand {
  receipt: IdentityCommandReceipt;
  digest: string;
  writes: IdentityCommandWrite[];
  /**
   * What the ledger statement requires of the stored subject: the mapping is
   * still at the expected revision, and an assignment's target exists or a
   * release still has a protection to release. A caller that reserves its own
   * idempotency row first (the A09 commit) puts this on that reservation too:
   * a release keeps the mapping revision, so a plan's expected revision still
   * holds after another release ended the override, and a reservation without
   * this condition would accept a command whose ledger row, decision and
   * supersession all wrote nothing.
   */
  precondition: IdentityCommandWrite;
}

/**
 * Builds the writes of one identity command without running them, so a larger
 * transaction can put them in its own batch next to its own guards. This is
 * the single definition of what an identity command writes;
 * `executeIdentityCommand` is this plus the batch and the idempotency ledger
 * read, and the A09 commit is this plus its receipt reservation.
 */
export async function prepareIdentityCommand(
  db: D1Like,
  command: IdentityCommand,
  policyVersion: number,
  options: { guard?: IdentityCommandGuard; now?: string } & IdentityAssignRecording = {},
): Promise<PreparedIdentityCommand | { error: IdentityCommandError }> {
  if (
    !validIdentityCommand(command) ||
    !Number.isSafeInteger(policyVersion) ||
    policyVersion < 1 ||
    !validRecording(command, options)
  )
    return { error: "invalid_command" };
  const method = options.method ?? "manual";
  const digest = await identityCommandDigest(command);
  const { table, reference, target, entities, subjectKind } = tables(command.kind);
  const assign = command.action === "assign";
  const metadata = assign ? await targetMetadata(db, command) : null;
  if (typeof metadata === "string") return { error: metadata };
  const decisionId = await identityKey("dr", ["command", command.operationId]);
  const mappingId = assign
    ? await identityKey(command.kind === "account" ? "am" : "im", ["command", command.operationId])
    : null;
  const receipt: IdentityCommandReceipt = {
    operationId: command.operationId,
    action: command.action,
    kind: command.kind,
    referenceId: command.referenceId,
    revision: assign ? command.expectedRevision + 1 : command.expectedRevision,
    mappingId,
    decisionRevisionId: decisionId,
    payloadDigest: digest,
  };
  const now = options.now ?? new Date().toISOString();
  const guard = options.guard;
  const revisionGuard = `(SELECT max(revision) FROM ${table} WHERE ${reference}=?)=?`;
  // Every statement after the ledger insert is joined to the ledger row of THIS
  // command: the same key, payload digest and actor. A command that took the
  // key in between (an idempotency conflict) wrote a row under that key too,
  // and none of this command's mapping, decision or supersession may ride on it.
  const ownLedger = "op.operation_id=? AND op.payload_digest=? AND op.actor_id=?";
  const ownLedgerBinds = [command.operationId, digest, command.actorId] as const;
  const precondition: IdentityCommandWrite = {
    sql: `${revisionGuard} AND ${
      assign
        ? `EXISTS(SELECT 1 FROM ${entities} WHERE id=?)`
        : "EXISTS(SELECT 1 FROM protected_mapping_subjects WHERE subject_kind=? AND subject_ref=?)"
    }`,
    binds: [
      command.referenceId,
      command.expectedRevision,
      ...(assign ? [command.targetId] : [subjectKind, command.referenceId]),
    ],
  };
  const writes: IdentityCommandWrite[] = [
    // The ledger row carries every precondition; later statements exist only if it was written.
    {
      sql: `INSERT INTO decision_operations(operation_id,actor_id,actor_verification,action,payload_digest,result_json,created_at)
      SELECT ?,?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM decision_operations WHERE operation_id=?)
      AND ${precondition.sql}${guard ? ` AND ${guard.sql}` : ""}`,
      binds: [
        command.operationId,
        command.actorId,
        command.actorVerification,
        command.action,
        digest,
        JSON.stringify(receipt),
        now,
        command.operationId,
        ...precondition.binds,
        ...(guard ? guard.binds : []),
      ],
    },
  ];
  if (assign && metadata)
    writes.push({
      sql: `INSERT INTO ${table}(id,${reference},revision,${target},method,reason,policy_version,created_at,label,status)
        SELECT ?,?,?,?,?,?,?,?,?,? FROM decision_operations op WHERE ${ownLedger}
        AND NOT EXISTS(SELECT 1 FROM ${table} WHERE id=?) AND ${revisionGuard}`,
      binds: [
        mappingId,
        command.referenceId,
        command.expectedRevision + 1,
        command.targetId,
        method,
        command.reason,
        policyVersion,
        now,
        metadata.label,
        metadata.status,
        ...ownLedgerBinds,
        mappingId,
        command.referenceId,
        command.expectedRevision,
      ],
    });
  writes.push(
    assign
      ? {
          sql: `INSERT INTO decision_revisions(id,subject_kind,subject_ref,revision,decision_kind,method,actor_id,operation_id,reason,evidence_refs_json,previous_revision,superseded_by,created_at)
          SELECT ?,?,?,?,'assign',?,?,?,?,?,?,NULL,? FROM decision_operations op
          WHERE ${ownLedger} AND NOT EXISTS(SELECT 1 FROM decision_revisions WHERE id=?)
          AND EXISTS(SELECT 1 FROM ${table} WHERE id=?)`,
          binds: [
            decisionId,
            subjectKind,
            command.referenceId,
            command.expectedRevision + 1,
            method,
            command.actorId,
            command.operationId,
            command.reason,
            JSON.stringify([`${subjectKind}:${mappingId}`, ...(options.evidenceRefs ?? [])]),
            command.expectedRevision,
            now,
            ...ownLedgerBinds,
            decisionId,
            mappingId,
          ],
        }
      : {
          sql: `INSERT INTO decision_revisions(id,subject_kind,subject_ref,revision,decision_kind,method,actor_id,operation_id,reason,evidence_refs_json,previous_revision,superseded_by,created_at)
          SELECT ?,?,?,?,'release-override','manual',?,?,?,
          (SELECT json_group_array('decision_revision:'||o.id) FROM active_manual_overrides o WHERE o.subject_kind=? AND o.subject_ref=?),
          (SELECT max(o.revision) FROM active_manual_overrides o WHERE o.subject_kind=? AND o.subject_ref=?),NULL,?
          FROM decision_operations op WHERE ${ownLedger} AND NOT EXISTS(SELECT 1 FROM decision_revisions WHERE id=?)`,
          binds: [
            decisionId,
            subjectKind,
            command.referenceId,
            command.expectedRevision,
            command.actorId,
            command.operationId,
            command.reason,
            subjectKind,
            command.referenceId,
            subjectKind,
            command.referenceId,
            now,
            ...ownLedgerBinds,
            decisionId,
          ],
        },
  );
  if (!assign)
    // The one permitted update: each override the release cites is superseded
    // exactly once, by this release, and only by this command's own batch.
    // A second delivery (an identical resend whose batch runs after a later
    // assign, or a change-lifecycle commit replayed under its receipt guard)
    // finds the decision too and must not release an override made after it.
    // Either bound below stops both on its own: the later override is not
    // cited, and its revision is above the one the release saw. Both are kept,
    // with the own-ledger-row check, as defense in depth.
    writes.push({
      sql: `UPDATE decision_revisions SET superseded_by=? WHERE subject_kind=? AND subject_ref=?
        AND decision_kind='assign' AND method IN ('manual','legacy-migration') AND superseded_by IS NULL
        AND revision<=?
        AND 'decision_revision:'||id IN (SELECT cited.value FROM decision_revisions released,
          json_each(released.evidence_refs_json) cited WHERE released.id=?)
        AND EXISTS(SELECT 1 FROM decision_operations op WHERE ${ownLedger})`,
      binds: [
        decisionId,
        subjectKind,
        command.referenceId,
        command.expectedRevision,
        decisionId,
        ...ownLedgerBinds,
      ],
    });
  return { receipt, digest, writes, precondition };
}

/** Never accepts amounts or edits Layer B. Entity creation is not part of this command. */
export async function executeIdentityCommand(
  db: D1Like,
  command: IdentityCommand,
  policyVersion: number,
  recording: IdentityAssignRecording & { guard?: IdentityCommandGuard } = {},
): Promise<IdentityCommandResult> {
  if (
    !validIdentityCommand(command) ||
    !Number.isSafeInteger(policyVersion) ||
    policyVersion < 1 ||
    !validRecording(command, recording)
  )
    return { ok: false, error: "invalid_command" };
  const digest = await identityCommandDigest(command);
  const readOperation = () =>
    db
      .prepare(
        "SELECT actor_id,payload_digest,result_json FROM decision_operations WHERE operation_id=?",
      )
      .bind(command.operationId)
      .first<OperationRow>();
  const stored = await readOperation();
  if (stored) return replayOrConflict(command, digest, stored);
  const prepared = await prepareIdentityCommand(db, command, policyVersion, recording);
  if ("error" in prepared) return { ok: false, error: prepared.error };
  const { table, reference } = tables(command.kind);
  const assign = command.action === "assign";
  const results = await db.batch(
    prepared.writes.map((write) => db.prepare(write.sql).bind(...write.binds)),
  );
  if (results[0]!.meta.changes === 1)
    return { ok: true, replayed: false, receipt: prepared.receipt };
  // Nothing was written. Name the precondition that failed without guessing.
  const concurrent = await readOperation();
  if (concurrent) return replayOrConflict(command, digest, concurrent);
  const current = await db
    .prepare(`SELECT max(revision) revision FROM ${table} WHERE ${reference}=?`)
    .bind(command.referenceId)
    .first<{ revision: number | null }>();
  if (current?.revision !== command.expectedRevision)
    return { ok: false, error: "revision_conflict" };
  if (assign) return { ok: false, error: "target_missing" };
  return { ok: false, error: "no_active_override" };
}
