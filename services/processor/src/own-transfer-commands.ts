// The own-transfer writer (ADR 0154, ADR 0057's G3-b): the statements of an
// adoption by rule `own-transfer-auto-v1`, and of the reviewed withdrawal
// (`economic-event.withdraw`). Both are writers of the common consumption guard
// (CORE 0070, ADR 0054):
//
//   adopt    decision (carries the precondition) → proposal → revision 1
//            (`transfer`, `credited`) → two legs → two claims in book
//            `cash-movement` → posting time → seal → commit row;
//   withdraw operation → decision → next revision (`unknown`,
//            `conflicting_evidence`, no legs) → supersede pointer → seal →
//            commit row releasing the claims the adoption held.
//
// The proposal names the two rows and never an amount; the legs take their
// amounts from the rows the caller read. A withdrawn transfer is not adopted
// again by the rule: its claims stay in `economic_claims`, and the rule leaves
// any row a cash-movement event ever claimed.
import {
  commandKey,
  type CommandStore,
  type CommitGuard,
  type MutationInput,
  type MutationWrites,
  type PreparedWrite,
} from "../../../packages/application/src/command/contract.ts";
import { canonicalDigest } from "../../../packages/domain/src/context.ts";
import {
  aliasClassText,
  parseConsumptionKey,
  type BookClaim,
  type EconomicClaimRecord,
  type EventTimeRecord,
} from "../../../packages/domain/src/economic-contract.ts";
import type { EconomicEventWithdrawPayload } from "../../../packages/domain/src/economic-event-commands.ts";
import type { SourceFactRef } from "../../../packages/domain/src/events.ts";
import {
  OWN_TRANSFER_AUTO_ACTOR,
  OWN_TRANSFER_AUTO_RULE,
  OWN_TRANSFER_WRITER_RELEASE,
  ownTransferEventId,
  type OwnTransferManifest,
  type OwnTransferProposal,
} from "../../../packages/domain/src/own-transfer-proposals.ts";
import type { TemporalValue } from "../../../packages/domain/src/time.ts";
import type { ExactDecimal } from "../../../packages/domain/src/values.ts";
import { CURRENT_IDENTITY_EPOCH_SQL } from "../../../packages/storage-d1/src/atomic/card-purchase-recognition.ts";
import {
  canonicalKnownAt,
  decisionEntry,
  economicFinalizationWrites,
  receiptEntry,
} from "../../../packages/storage-d1/src/atomic/economic-commit.ts";
import { ownTransferProposalWrite } from "../../../packages/storage-d1/src/atomic/own-transfer-proposals.ts";

const DECISION_ID = /^dr_([0-9a-f]{64})$/u;
/** The kind an adoption's commit row records. */
export const OWN_TRANSFER_ADOPT_KIND = "economic-event.adopt";

interface OwnTransferContent {
  eventId: string;
  revision: number;
  state: "credited" | "unknown";
  effectiveTime: unknown;
  evidence: unknown;
  /** Unit and exact magnitude; null for a withdrawal, which has no legs. */
  amount: { unitRef: string; value: ExactDecimal } | null;
  legs: readonly { subjectRef: string; role: "decrease" | "increase" }[];
  claims: readonly BookClaim[];
  aliasClasses: readonly string[];
  times: readonly EventTimeRecord[];
}

/** The digest of an own-transfer revision's content, as its seal states it. */
function contentDigest(content: OwnTransferContent): Promise<string> {
  return canonicalDigest({
    eventId: content.eventId,
    revision: content.revision,
    kind: "transfer",
    state: content.state,
    unknownReason: content.state === "unknown" ? "conflicting_evidence" : null,
    effectiveTime: content.effectiveTime,
    basis: "cash-movement",
    evidence: content.evidence,
    legs: content.legs.map((leg, legIndex) => ({
      legIndex,
      ...leg,
      unitRef: content.amount?.unitRef,
      quantity: content.amount?.value,
      basis: "cash-movement",
    })),
    claims: content.claims.map((claim) => [claim.book, claim.key]),
    aliasClasses: content.aliasClasses,
    times: content.times,
  });
}

/** An adoption's inputs, as the rule read them. */
export interface OwnTransferAdoption {
  proposal: OwnTransferProposal;
  manifest: OwnTransferManifest;
  /** The magnitude both sides moved, positive, and its unit. */
  amount: { unitRef: string; value: ExactDecimal };
  /** The posting day both rows state. */
  posting: TemporalValue;
  /** The ownership evidence the pair rests on (`relation:`, `decision:` refs). */
  ownershipRefs: readonly string[];
  /** True only while everything the rule read still holds. */
  precondition: CommitGuard;
  now: string;
}

/**
 * The batch of one adoption. Its first statement is the decision, which carries
 * the precondition; a batch sent twice writes nothing the second time.
 */
export async function ownTransferAdoptionWrites(
  input: OwnTransferAdoption,
): Promise<PreparedWrite[]> {
  const { proposal, amount, now } = input;
  const { debit, credit } = proposal;
  const eventId = ownTransferEventId(proposal.proposalId);
  // A key no earlier batch used: one event per proposal, and the run's clock
  // separates two runs that tried the same one.
  const decisionId = await commandKey("dr", [OWN_TRANSFER_AUTO_RULE, proposal.proposalId, now]);
  const digest = DECISION_ID.exec(decisionId)?.[1];
  if (digest === undefined) throw new RangeError("own-transfer decision id is not the contract");
  const entry = decisionEntry(decisionId);
  const evidence: SourceFactRef[] = [debit.evidenceRef, credit.evidenceRef];
  const legs = [
    { subjectRef: `account:${debit.accountId}`, role: "decrease" as const },
    { subjectRef: `account:${credit.accountId}`, role: "increase" as const },
  ];
  const claims: EconomicClaimRecord[] = [debit, credit].map((side) => ({
    eventId,
    revision: 1,
    book: "cash-movement",
    key: side.key,
    aliasClass: side.aliasClass,
    identityEpoch: proposal.identityEpoch,
    observationId: side.observationId,
    parseRunId: side.parseRunId,
  }));
  const times: EventTimeRecord[] = [{ eventId, revision: 1, role: "posting", time: input.posting }];
  const bookClaims: BookClaim[] = claims.map(({ book, key }) => ({ book, key }));
  const guarded = (sql: string, binds: unknown[]): PreparedWrite => ({
    sql: `${sql} AND ${entry.sql}`,
    binds: [...binds, ...entry.binds],
  });
  return [
    {
      sql: `INSERT INTO decision_revisions(id,subject_kind,subject_ref,revision,decision_kind,method,actor_id,operation_id,reason,evidence_refs_json,previous_revision,created_at)
 SELECT ?,'relation',?,1,'accept','rule',?,NULL,?,?,NULL,? WHERE ${input.precondition.sql}`,
      binds: [
        decisionId,
        "event:" + eventId,
        OWN_TRANSFER_AUTO_ACTOR,
        `${OWN_TRANSFER_AUTO_RULE}: each row names the other's account, their provider references follow each other, and day, currency and amount are equal (ADR 0154)`,
        JSON.stringify([...evidence.map((ref) => ref.id), ...input.ownershipRefs]),
        now,
        ...input.precondition.binds,
      ],
    },
    ownTransferProposalWrite({ proposal, manifest: input.manifest, now, entry }),
    guarded(
      `INSERT INTO economic_event_revisions(event_id,revision,kind,state,unknown_reason,effective_time_json,basis,evidence_support_json,decision_revision_id,created_at)
 SELECT ?,1,'transfer','credited',NULL,?,'cash-movement',?,?,?
 WHERE NOT EXISTS(SELECT 1 FROM economic_event_revisions WHERE event_id=? AND revision=1)`,
      [eventId, JSON.stringify(input.posting), JSON.stringify(evidence), decisionId, now, eventId],
    ),
    ...legs.map((leg, index) =>
      guarded(
        `INSERT INTO economic_legs(event_id,revision,leg_index,subject_ref,unit_ref,value_status,coefficient,scale,role,basis)
 SELECT ?,1,?,?,?,'exact',?,?,?,'cash-movement'
 WHERE NOT EXISTS(SELECT 1 FROM economic_legs WHERE event_id=? AND revision=1 AND leg_index=?)`,
        [
          eventId,
          index,
          leg.subjectRef,
          amount.unitRef,
          amount.value.coefficient,
          amount.value.scale,
          leg.role,
          eventId,
          index,
        ],
      ),
    ),
    ...economicFinalizationWrites({
      entry,
      claims,
      times,
      effects: [],
      seals: [
        {
          eventId,
          revision: 1,
          writerRelease: OWN_TRANSFER_WRITER_RELEASE,
          legCount: legs.length,
          claimCount: claims.length,
          timeCount: times.length,
          effectCount: 0,
          contentDigest: await contentDigest({
            eventId,
            revision: 1,
            state: "credited",
            effectiveTime: input.posting,
            evidence,
            amount,
            legs,
            claims: bookClaims,
            aliasClasses: [debit, credit].map((side) => aliasClassText(side.aliasClass)),
            times,
          }),
          identityPins: {},
          identityEpoch: proposal.identityEpoch,
          now,
        },
      ],
      commit: {
        decisionRevisionId: decisionId,
        operationId: null,
        principal: OWN_TRANSFER_AUTO_ACTOR,
        // The rule's payload is what its decision id digests.
        payloadDigest: digest,
        kind: OWN_TRANSFER_ADOPT_KIND,
        members: [{ eventId, revision: 1, supersedes: [] }],
        claims: bookClaims,
        released: [],
        now: canonicalKnownAt(now),
      },
    }),
  ];
}

/** The live head a withdrawal supersedes, with the decision's own revision. */
const HEAD_SQL = `SELECT r.effective_time_json,r.evidence_support_json,d.subject_ref,d.revision AS decision_revision
 FROM economic_event_revisions r
 JOIN decision_revisions d ON d.id=r.decision_revision_id
 JOIN economic_revision_seals s ON s.event_id=r.event_id AND s.revision=r.revision
 WHERE r.event_id=?1 AND r.revision=?2 AND r.kind='transfer' AND r.state<>'unknown' AND r.superseded_by IS NULL
 AND r.decision_revision_id=?3 AND s.writer_release=?4`;
const CLAIMS_SQL = `SELECT consumption_key FROM economic_claims
 WHERE event_id=?1 AND revision=?2 AND book='cash-movement' ORDER BY consumption_key`;

/**
 * The writes of one reviewed `economic-event.withdraw` of an own transfer,
 * planned by `planOwnTransferWithdraw`. Null when the event is no longer what
 * the plan names; the commit then reports why through the plan's re-simulation.
 */
export async function ownTransferWithdrawMutation(
  input: MutationInput,
): Promise<MutationWrites | null> {
  const { store, plan, principal, operationId, now, guard, payloadDigest } = input;
  const payload = plan.payload as EconomicEventWithdrawPayload;
  const { eventId } = payload;
  const head = await store.first<{
    effective_time_json: string;
    evidence_support_json: string;
    subject_ref: string;
    decision_revision: number;
  }>(HEAD_SQL, [
    eventId,
    payload.revision,
    payload.decisionRevisionId,
    OWN_TRANSFER_WRITER_RELEASE,
  ]);
  if (head === null) return null;
  const released = await releasedClaims(store, eventId, payload.revision);
  const identityEpoch = (
    await store.first<{ identity_epoch: string }>(CURRENT_IDENTITY_EPOCH_SQL, [])
  )?.identity_epoch;
  if (released === null || identityEpoch === undefined) return null;
  const revision = payload.revision + 1;
  const decisionId = await commandKey("dr", [plan.kind, operationId]);
  const result = { eventId, revision, status: "withdrawn", decisionRevisionId: decisionId };
  const evidence = JSON.parse(head.evidence_support_json) as SourceFactRef[];
  const add = (sql: string, binds: unknown[]): PreparedWrite => ({
    sql: `${sql} AND ${guard.sql}`,
    binds: [...binds, ...guard.binds],
  });
  const writes: PreparedWrite[] = [
    add(
      `INSERT INTO decision_operations(operation_id,actor_id,actor_verification,action,payload_digest,result_json,created_at)
 SELECT ?,?,'server',?,?,?,? WHERE 1`,
      [operationId, principal.id, plan.kind, plan.planId, JSON.stringify(result), now],
    ),
    add(
      `INSERT INTO decision_revisions(id,subject_kind,subject_ref,revision,decision_kind,method,actor_id,operation_id,reason,evidence_refs_json,previous_revision,created_at)
 SELECT ?,'relation',?,?,'supersede','manual',?,?,?,?,?,? WHERE 1`,
      [
        decisionId,
        head.subject_ref,
        head.decision_revision + 1,
        principal.id,
        operationId,
        payload.reason,
        JSON.stringify(evidence.map((ref) => ref.id)),
        head.decision_revision,
        now,
      ],
    ),
    add(
      `INSERT INTO economic_event_revisions(event_id,revision,kind,state,unknown_reason,effective_time_json,basis,evidence_support_json,decision_revision_id,created_at)
 SELECT ?,?,'transfer','unknown','conflicting_evidence',?,'cash-movement',?,?,? WHERE 1`,
      [eventId, revision, head.effective_time_json, head.evidence_support_json, decisionId, now],
    ),
    add("UPDATE economic_event_revisions SET superseded_by=? WHERE event_id=? AND revision=?", [
      `${eventId}@${revision}`,
      eventId,
      payload.revision,
    ]),
    ...economicFinalizationWrites({
      entry: receiptEntry({
        operationId,
        principal: principal.id,
        payloadDigest,
        planId: plan.planId,
      }),
      claims: [],
      times: [],
      effects: [],
      seals: [
        {
          eventId,
          revision,
          writerRelease: OWN_TRANSFER_WRITER_RELEASE,
          legCount: 0,
          claimCount: 0,
          timeCount: 0,
          effectCount: 0,
          contentDigest: await contentDigest({
            eventId,
            revision,
            state: "unknown",
            effectiveTime: JSON.parse(head.effective_time_json),
            evidence,
            amount: null,
            legs: [],
            claims: [],
            aliasClasses: [],
            times: [],
          }),
          identityPins: {},
          identityEpoch,
          now,
        },
      ],
      commit: {
        decisionRevisionId: decisionId,
        operationId,
        principal: principal.id,
        payloadDigest,
        kind: plan.kind,
        members: [{ eventId, revision, supersedes: [{ eventId, revision: payload.revision }] }],
        claims: [],
        released,
        now: canonicalKnownAt(now),
      },
    }),
  ];
  return { writes, decisionRevisionId: decisionId, result };
}

async function releasedClaims(
  store: Pick<CommandStore, "all">,
  eventId: string,
  revision: number,
): Promise<BookClaim[] | null> {
  const claims: BookClaim[] = [];
  for (const row of await store.all<{ consumption_key: string }>(CLAIMS_SQL, [eventId, revision])) {
    const key = parseConsumptionKey(row.consumption_key);
    if (key === null) return null;
    claims.push({ book: "cash-movement", key });
  }
  return claims.length === 0 ? null : claims;
}
