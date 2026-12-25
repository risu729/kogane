// The batch of one securities trade revision (ADR 0157, CORE 0180 and 0181),
// as a writer of the common consumption guard (ADR 0054):
//
//   decision (carries every precondition) → revision → leg → supersede pointer
//     → claim in book `security-quantity` → trade and settlement times → seal
//     → commit row.
//
// A withdrawal is the same batch without the leg, the claim and the times: the
// revision is `unknown`, and its commit row releases the claim. The rule
// withdraws before it recognises, so a claim carries no alias class (CORE 0070).
import type { BookClaim, EventTimeRecord } from "../../../domain/src/economic-contract.ts";
import type { SourceFactRef } from "../../../domain/src/events.ts";
import {
  SECURITIES_TRADE_ACTOR,
  SECURITIES_TRADE_RULE,
  SECURITIES_TRADE_WRITER_RELEASE,
  securitiesTradeDigest,
  type SecuritiesTradeContent,
} from "../../../domain/src/securities-trade.ts";
import { canonicalDigest } from "../../../domain/src/context.ts";
import type { SqlWrite } from "../core/operations.ts";
import { canonicalKnownAt, decisionEntry, economicFinalizationWrites } from "./economic-commit.ts";

export interface SecuritiesTradeInput {
  content: SecuritiesTradeContent;
  /** The live revision the content supersedes, with the claim it holds; null for a first one. */
  head: {
    revision: number;
    effectiveTime: unknown;
    evidence: readonly SourceFactRef[];
    claim: BookClaim | null;
  } | null;
  /** The row the content was read from; null for a withdrawal. */
  row: { observationId: number; parseRunId: number } | null;
  /** True only while everything the rule read still holds. */
  precondition: SqlWrite;
  now: string;
}

const REASONS = {
  recognize: "the newest listing that covers the trade date lists the execution",
  revise: "the execution is still listed, and the account or security it is recorded under changed",
  withdraw: "the newest listing that covers the trade date lists another row in its place",
} as const;

export async function securitiesTradeWrites(input: SecuritiesTradeInput): Promise<SqlWrite[]> {
  const { content, head, row, now, precondition } = input;
  const { eventId, revision, executed, identityEpoch } = content;
  if (
    revision !== (head?.revision ?? 0) + 1 ||
    (executed === null) !== (row === null) ||
    (executed === null && head === null)
  )
    throw new RangeError("securities trade does not follow its head");
  const action = executed === null ? "withdraw" : head?.claim ? "revise" : "recognize";
  const contentDigest = await securitiesTradeDigest(content);
  // A key no earlier batch used: the content, and the clock of the run.
  const payloadDigest = await canonicalDigest([SECURITIES_TRADE_RULE, action, contentDigest, now]);
  const decisionId = `dr_${payloadDigest}`;
  const entry = decisionEntry(decisionId);
  // A withdrawal cites what the withdrawn revision did: the row is what is gone.
  const evidence: readonly SourceFactRef[] =
    row === null
      ? head!.evidence
      : [
          {
            kind: "transaction",
            id: `transaction:${row.observationId}`,
            revision: `parse_run:${row.parseRunId}`,
          },
        ];
  const claim: BookClaim | null =
    executed === null ? null : { book: "security-quantity", key: executed.key };
  const times: EventTimeRecord[] =
    executed === null
      ? []
      : [
          { eventId, revision, role: "trade", time: executed.tradeDate },
          { eventId, revision, role: "settlement", time: executed.settlementDate },
        ];
  const add = (sql: string, binds: unknown[]): SqlWrite => ({
    sql: `${sql} AND ${entry.sql}`,
    binds: [...binds, ...entry.binds],
  });
  const headHolds: SqlWrite =
    head === null
      ? {
          sql: "NOT EXISTS(SELECT 1 FROM economic_event_revisions WHERE event_id=?)",
          binds: [eventId],
        }
      : {
          sql: `EXISTS(SELECT 1 FROM economic_event_revisions WHERE event_id=? AND revision=? AND superseded_by IS NULL)
 AND NOT EXISTS(SELECT 1 FROM economic_event_revisions WHERE event_id=? AND revision>?)`,
          binds: [eventId, head.revision, eventId, head.revision],
        };
  const released = head?.claim && claim === null ? [head.claim] : [];
  return [
    {
      sql: `INSERT INTO decision_revisions(id,subject_kind,subject_ref,revision,decision_kind,method,actor_id,operation_id,reason,evidence_refs_json,previous_revision,created_at)
 SELECT ?,'relation',?,?,?,'rule',?,NULL,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM decision_revisions WHERE id=?)
 AND ${headHolds.sql} AND ${precondition.sql}`,
      binds: [
        decisionId,
        `event:${eventId}`,
        revision,
        head === null ? "accept" : "supersede",
        SECURITIES_TRADE_ACTOR,
        `${SECURITIES_TRADE_RULE}: ${REASONS[action]} (ADR 0157)`,
        JSON.stringify(evidence.map((ref) => ref.id)),
        head?.revision ?? null,
        now,
        decisionId,
        ...headHolds.binds,
        ...precondition.binds,
      ],
    },
    add(
      `INSERT INTO economic_event_revisions(event_id,revision,kind,state,unknown_reason,effective_time_json,basis,evidence_support_json,decision_revision_id,created_at)
 SELECT ?,?,'trade',?,?,?,'trade-date',?,?,? WHERE NOT EXISTS(SELECT 1 FROM economic_event_revisions WHERE event_id=? AND revision=?)`,
      [
        eventId,
        revision,
        executed === null ? "unknown" : "executed",
        executed === null ? "conflicting_evidence" : null,
        JSON.stringify(executed === null ? head!.effectiveTime : executed.tradeDate),
        JSON.stringify(evidence),
        decisionId,
        now,
        eventId,
        revision,
      ],
    ),
    ...(executed === null
      ? []
      : [
          add(
            `INSERT INTO economic_legs(event_id,revision,leg_index,subject_ref,unit_ref,value_status,coefficient,scale,role,basis)
 SELECT ?,?,0,?,?,'exact',?,?,?,'trade-date' WHERE NOT EXISTS(SELECT 1 FROM economic_legs WHERE event_id=? AND revision=? AND leg_index=0)`,
            [
              eventId,
              revision,
              executed.subjectRef,
              executed.unitRef,
              executed.quantity.coefficient,
              executed.quantity.scale,
              executed.side,
              eventId,
              revision,
            ],
          ),
        ]),
    ...(head === null
      ? []
      : [
          add(
            "UPDATE economic_event_revisions SET superseded_by=? WHERE event_id=? AND revision=? AND superseded_by IS NULL",
            [`${eventId}@${revision}`, eventId, head.revision],
          ),
        ]),
    ...economicFinalizationWrites({
      entry,
      claims:
        claim === null || row === null
          ? []
          : [{ eventId, revision, ...claim, aliasClass: null, identityEpoch, ...row }],
      times,
      effects: [],
      seals: [
        {
          eventId,
          revision,
          writerRelease: SECURITIES_TRADE_WRITER_RELEASE,
          legCount: executed === null ? 0 : 1,
          claimCount: claim === null ? 0 : 1,
          timeCount: times.length,
          effectCount: 0,
          contentDigest,
          identityPins: executed?.pins ?? {},
          identityEpoch,
          now,
        },
      ],
      commit: {
        decisionRevisionId: decisionId,
        operationId: null,
        principal: SECURITIES_TRADE_ACTOR,
        payloadDigest,
        kind: `securities-trade.${action}`,
        members: [
          {
            eventId,
            revision,
            supersedes: head === null ? [] : [{ eventId, revision: head.revision }],
          },
        ],
        claims: claim === null ? [] : [claim],
        released,
        now: canonicalKnownAt(now),
      },
    }),
  ];
}
