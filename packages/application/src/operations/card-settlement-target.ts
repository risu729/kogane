// The plan pins the current candidate decision and the settlement event's head
// (`economic-event:<id>`, ADR 0054). Financial amounts stay in the separate
// operator review; its digest-pinned source refs identify the evidence.
import {
  cardSettlementEligible,
  validCardSettlementFacts,
  type CardSettlementFacts,
  type CardSettlementStatus,
} from "../../../domain/src/card-settlement.ts";
import { economicEventSubject } from "../../../domain/src/economic-contract.ts";
import { parseLocalDate, type TemporalValue } from "../../../domain/src/time.ts";
import {
  humanAdoptedRowIdentity,
  type HumanAdoptedRowIdentity,
} from "../../../domain/src/row-identity.ts";
import {
  CARD_SETTLEMENT_KEY_AVAILABLE_SQL,
  cardSettlementReadinessCtes,
} from "../../../read-model/src/card-settlement-readiness.ts";
import {
  commandKey,
  type CardSettlementPayload,
  type ChangeKind,
  type ChangePayload,
  type CommandStore,
  type PlanTarget,
} from "../command/contract.ts";
import { commandError, type CommandResult } from "../command/errors.ts";
import type { ResolvedPlan } from "./targets.ts";

interface CandidateRow {
  id: string;
  facts_json: string;
  status: CardSettlementStatus;
  revision: number;
  statement_current: number;
  bank_current: number;
  ownership_current: number;
  allocation_available: number;
  claim_available: number;
  event_id: string | null;
}

/**
 * The candidate `?1` and its `card_settlement_readiness` flags, judged for that
 * candidate alone through the keyed form of the view
 * (packages/read-model/src/card-settlement-readiness.ts): the whole view cost
 * seconds per plan on a two-year store (docs/card-settlements.md, Cost).
 */
export const CARD_SETTLEMENT_PLAN_SQL = `WITH chosen AS (SELECT ?1 AS id), ${cardSettlementReadinessCtes()}
SELECT c.id,c.facts_json,c.status,c.revision,
 r.statement_current,r.bank_current,r.ownership_current,r.allocation_available,
 r.claim_available,c.event_id
FROM chosen JOIN card_settlement_reviews c ON c.id=chosen.id JOIN readiness r ON r.id=c.id`;

const BANK_ROW_COLUMNS = `a.source_id,p.parser_name,t.source_account,t.external_id,t.extra_json,t.as_of`;
const BANK_ROW_FROM = `FROM card_settlement_candidates c JOIN transaction_observations t ON t.id=c.bank_observation_id AND t.parse_run_id=c.bank_parse_run_id
JOIN parse_runs p ON p.id=t.parse_run_id JOIN fetch_artifacts a ON a.id=p.fetch_artifact_id`;

/** The candidate's cited bank row, as `humanAdoptedRowIdentity` reads it; ?1 the candidate id. */
export const CARD_SETTLEMENT_BANK_ROW_SQL = `SELECT ${BANK_ROW_COLUMNS}
${BANK_ROW_FROM} WHERE c.id=?1`;

/**
 * `CARD_SETTLEMENT_BANK_ROW_SQL` for many candidates in one statement, each row
 * with its `candidate_id`; ?1 a JSON array of candidate ids. For a read that
 * judges many candidates within D1's queries per invocation.
 */
export const CARD_SETTLEMENT_BANK_ROWS_SQL = `SELECT c.id AS candidate_id,${BANK_ROW_COLUMNS}
${BANK_ROW_FROM} WHERE c.id IN (SELECT value FROM json_each(?1))`;

export interface BankRow {
  source_id: string;
  parser_name: string;
  source_account: string;
  external_id: string | null;
  extra_json: string;
  as_of: string | null;
}

/**
 * May the human-adopted settlement writer consume the candidate's bank debit
 * (ADR 0054, identity rules), and under which alias class? The cited row and
 * its parse run are immutable, so the planner's answer at commit is this one.
 * Null when the row cannot be read or the facts name no resolved account.
 */
export async function cardSettlementDebitIdentity(
  store: Pick<CommandStore, "first">,
  proposalId: string,
  facts: CardSettlementFacts,
): Promise<HumanAdoptedRowIdentity | null> {
  return (await cardSettlementDebitEvidence(store, proposalId, facts))?.identity ?? null;
}

/** The admitted cited row, with only the posting date its exact adapter establishes. */
export async function cardSettlementDebitEvidence(
  store: Pick<CommandStore, "first">,
  proposalId: string,
  facts: CardSettlementFacts,
): Promise<{ identity: HumanAdoptedRowIdentity; posting: TemporalValue | null } | null> {
  const row = await store.first<BankRow>(CARD_SETTLEMENT_BANK_ROW_SQL, [proposalId]);
  if (!row || typeof facts.bankDebit.accountId !== "string") return null;
  let extra: unknown = null;
  try {
    extra = JSON.parse(row.extra_json);
  } catch {
    extra = null;
  }
  const identity = humanAdoptedRowIdentity({
    sourceId: row.source_id,
    parserName: row.parser_name,
    sourceAccount: row.source_account,
    externalId: row.external_id,
    extra,
    accountId: facts.bankDebit.accountId,
  });
  const occurred = facts.bankDebit.occurred;
  // ADR 0018: this parser stores the provider's postingDate as a civil date.
  // Other adapters' dates have no declared posting role. Never invent midnight.
  const posting =
    identity.admitted &&
    row.source_id === "sbi-shinsei-bank" &&
    row.parser_name === "sbi-shinsei-top-balances-and-activity" &&
    facts.bankDebit.sourceId === row.source_id &&
    occurred.kind === "local-date" &&
    occurred.zone === "Asia/Tokyo" &&
    occurred.basis === "provider" &&
    parseLocalDate(occurred.value) !== null &&
    occurred.value === row.as_of
      ? { ...occurred }
      : null;
  return { identity, posting };
}

/** The settlement event an acceptance creates, or the one a withdrawal supersedes. */
async function cardSettlementEventId(
  proposalId: string,
  withdraw: boolean,
  acceptedEventId: string | null,
): Promise<string | null> {
  return withdraw ? acceptedEventId : await commandKey("event", [proposalId]);
}

export async function cardSettlementPlan(
  store: CommandStore,
  kind: ChangeKind,
  payload: ChangePayload,
): Promise<CommandResult<{ resolved: ResolvedPlan }>> {
  const { proposalId } = payload as CardSettlementPayload;
  const subjectRef = `card-settlement:${proposalId}`;
  const row = await store.first<CandidateRow>(CARD_SETTLEMENT_PLAN_SQL, [proposalId]);
  if (!row) return commandError("target_missing", [subjectRef]);
  const withdraw = kind === "card-settlement.withdraw";
  if ((withdraw && row.status !== "accepted") || (!withdraw && row.status !== "proposed"))
    return commandError("stale_context", [subjectRef]);
  let facts: unknown;
  try {
    facts = JSON.parse(row.facts_json);
  } catch {
    return commandError("incomplete_evidence", [subjectRef]);
  }
  if (!validCardSettlementFacts(facts)) return commandError("incomplete_evidence", [subjectRef]);
  if (kind === "card-settlement.accept" && !cardSettlementEligible(facts))
    return commandError("needs_scope_resolution", [subjectRef]);
  if (kind === "card-settlement.accept") {
    // ADR 0054: the debit's identity is admitted, or the closed refusal is the answer.
    const identity = await cardSettlementDebitIdentity(store, proposalId, facts);
    if (identity === null) return commandError("incomplete_evidence", [subjectRef]);
    if (!identity.admitted)
      return commandError("unsupported_semantics", [subjectRef, identity.refusal]);
  }
  if (
    kind === "card-settlement.accept" &&
    [row.statement_current, row.bank_current, row.ownership_current, row.allocation_available].some(
      (ready) => ready !== 1,
    )
  )
    return commandError("stale_context", [subjectRef]);
  if (kind === "card-settlement.accept" && row.claim_available !== 1) {
    // Another writer consumes the debit (CORE 0070): its key, or the same
    // fact under another key.
    const key = await store.first<{ key_available: number }>(CARD_SETTLEMENT_KEY_AVAILABLE_SQL, [
      proposalId,
    ]);
    return commandError("stale_context", [
      subjectRef,
      key?.key_available === 1 ? "alias_conflict" : "economic_claim_held",
    ]);
  }
  if (withdraw) {
    // A withdrawal releases the debit's key (CORE 0070). Another live holder
    // of it is a double holder the release would wash, which the commit row
    // refuses (economic_claim_conflict_unresolved) and only a reviewed
    // resolution naming every holder may settle: refuse it here already. The
    // same key half of claim_available, by the candidate's id and its key.
    const key = await store.first<{ key_available: number }>(CARD_SETTLEMENT_KEY_AVAILABLE_SQL, [
      proposalId,
    ]);
    if (key?.key_available !== 1)
      return commandError("needs_scope_resolution", [
        subjectRef,
        "economic_claim_conflict_unresolved",
      ]);
  }
  const eventId = await cardSettlementEventId(proposalId, withdraw, row.event_id);
  const target: PlanTarget = {
    subjectRef,
    currentRevision: row.revision,
    currentTargetRef: row.status,
    proposedTargetRef: withdraw
      ? "withdrawn"
      : kind === "card-settlement.accept"
        ? "accepted"
        : "rejected",
  };
  const acceptedBefore = row.status === "accepted" ? 1 : 0;
  const acceptedAfter = kind === "card-settlement.accept" ? 1 : 0;
  return {
    ok: true,
    resolved: {
      targets: [target],
      // The event's head: none for an acceptance, the accepted revision for
      // a withdrawal. A rejection writes no event.
      expectedRevisions: {
        [subjectRef]: row.revision,
        ...(eventId === null || kind === "card-settlement.reject"
          ? {}
          : { [economicEventSubject(eventId)]: withdraw ? row.revision : 0 }),
      },
      simulation: {
        kind,
        targets: [target],
        before: { attributedObservations: 2, relations: acceptedBefore },
        after: { attributedObservations: 2, relations: acceptedAfter },
        invalidations: ["read-model:card-settlements", "read-model:economic-events"],
        affectedScopes: [...new Set([facts.statement.sourceId, facts.bankDebit.sourceId])].sort(),
        affectedParseRuns: new Set([facts.statement.ref.revision, facts.bankDebit.ref.revision])
          .size,
        outboxTargets: ["identity-projection"],
      },
    },
  };
}
