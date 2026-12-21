import {
  CORE_REVISION_SQL,
  type CoreRevisionRow,
} from "../../../packages/read-model/src/source-revision.ts";
import { readSettlementWindows } from "./card-settlement-bank-windows.ts";
import { createSettlementBankReader } from "./card-settlement-bank-cache.ts";
import { finishSweepPass, openSweepTick } from "./sweep-pass.ts";
import { CARD_INFORMATION_READER_VERSION } from "../../../packages/domain/src/myjcb-card-information.ts";
import { canonicalDigest } from "../../../packages/domain/src/context.ts";
import {
  cardSettlementCandidate,
  CARD_SETTLEMENT_POLICY,
} from "../../../packages/domain/src/card-settlement.ts";
import { parseLocalDate } from "../../../packages/domain/src/time.ts";
import {
  CARD_DEBIT_ACCOUNT_POLICY,
  candidateDebitAccountEvidence,
  type BankAccountReference,
  type CardDebitAccountStatement,
} from "../../../packages/domain/src/card-debit-account.ts";
import { debitAccountStatementForParse, knownBankAccounts } from "./card-debit-account-job.ts";
import { cardSettlementOwnershipCtes } from "../../../packages/read-model/src/card-settlement-ownership.ts";
import {
  sameDebit,
  sameStatement,
} from "../../../packages/read-model/src/card-settlement-readiness.ts";
import {
  bankDebitFactOf,
  CARD_SETTLEMENT_BANK_DEBITS_LIMIT,
  CARD_SETTLEMENT_BANK_DEBITS_SQL,
  statementFactOf,
  sweepRowAmount,
  sweepRowEvidence,
  type CardSettlementSweepRow,
} from "../../../packages/read-model/src/card-settlement-bank-debits.ts";
import {
  CARD_SETTLEMENT_UNMATCHED_CODES,
  unmatchedStatementCode,
  type CardSettlementUnmatchedCode,
} from "../../../packages/domain/src/card-settlement-unmatched.ts";

type Row = CardSettlementSweepRow & {
  payment_date: string | null;
  period: string | null;
  statement_key: string;
  bank_key: string;
};
const LIMIT = CARD_SETTLEMENT_BANK_DEBITS_LIMIT;
/** Statements a tick reads. */
const STATEMENT_PAGE = 100;
/**
 * The definitions of the views the sweep reads, as a digest that
 * `test/sweep-pass.test.ts` checks against the migrated schema: a migration
 * that redefines one moves no revision, so it changes this value, and with it
 * the sweep's policy, to run a pass again.
 */
export const CARD_SETTLEMENT_SWEEP_VIEWS = "14ffed348ed912b2";
/**
 * What a complete pass of the sweep decides, for its gate (src/sweep-pass.ts):
 * the matching and debit-account policies, the card information reader, the
 * views it reads and the sweep's own version. A change to any of them runs a
 * pass again although no input moved.
 */
export const CARD_SETTLEMENT_SWEEP_POLICY = `${CARD_SETTLEMENT_POLICY}+${CARD_DEBIT_ACCOUNT_POLICY}+${CARD_INFORMATION_READER_VERSION}+views:${CARD_SETTLEMENT_SWEEP_VIEWS}+sweep-v1`;
/**
 * The newest card information reading. The debit-account lane writes those
 * readings in its own time and they are not on the CORE ledger, so the
 * sweep's gate policy carries this high-water mark: a new reading runs a
 * pass again.
 */
export const CARD_DEBIT_READING_MARK_SQL =
  "SELECT coalesce(max(id),0) AS id FROM card_debit_account_statement";
/**
 * The next page of current provider statements after the cursor, with their
 * owners. The page is chosen first and only its statements are owned, through
 * the keyed form of `card_settlement_fact_ownership`
 * (packages/read-model/src/card-settlement-ownership.ts): joined whole, the view
 * read every published parse and every balance identity of the store on each
 * tick (docs/card-settlements.md, Cost). `?1` is the cursor, `?2` the page size.
 */
export const CARD_SETTLEMENT_STATEMENTS_SQL = `WITH page AS MATERIALIZED (
 SELECT * FROM card_statement_facts WHERE id>?1 ORDER BY id LIMIT ?2
), observed AS (SELECT id AS observation_id FROM page),
${cardSettlementOwnershipCtes("balance")}
SELECT page.*,ownership.account_id,ownership.owner_ref,ownership.evidence_refs_json FROM page
 LEFT JOIN ownership ON ownership.observation_id=page.id ORDER BY page.id`;
/**
 * An earlier candidate that already stands for a pair the sweep is about to
 * propose (ADR 0138): the same statement key, bank key and policy, the same
 * facts but for the two observation refs, still proposed, accepted or rejected,
 * and its own statement and debit rows still published, of the same parser
 * releases as the new pair's (`?5` the swept statement total, `?6` the swept
 * debit row), and stating the same facts as they do (`sameStatement`,
 * `sameDebit`, the readiness comparisons). The swept rows are the newest
 * captures of their keys (`card_statement_facts`, `card_bank_debit_facts`), so
 * such a candidate's `statement_current` and `bank_current` are those a new
 * candidate on the swept pair would have, and the read needs no ranking: every
 * row is found by its key. The facts carry the owners and their evidence as
 * the new capture resolves them, so an owner recorded since adds a candidate.
 * A re-capture that states the same facts then adds no candidate; a changed
 * fact, owner or parser release, or a withdrawn earlier candidate, still lets
 * the new one in. An accepted candidate stands before a proposed one, and a
 * proposed one before a rejected one. `?4` is the new facts as stored.
 */
export const CARD_SETTLEMENT_EQUIVALENT_SQL = `WITH chosen AS MATERIALIZED (
 SELECT c.id,c.statement_observation_id,c.statement_parse_run_id,c.bank_observation_id,c.bank_parse_run_id,
 c.created_at,review.status
 FROM card_settlement_candidates c
 JOIN card_settlement_reviews review ON review.id=c.id
 WHERE c.statement_key=?1 AND c.bank_key=?2 AND c.policy_release=?3
 AND review.status IN ('proposed','accepted','rejected')
 AND json_remove(c.facts_json,'$.statement.ref','$.bankDebit.ref')=json_remove(?4,'$.statement.ref','$.bankDebit.ref')
), statement_row AS MATERIALIZED (
 SELECT b.id,b.parse_run_id,p.parser_name,p.parser_version,b.instrument AS unit_ref,d.status AS value_status,
 d.coefficient,d.scale,CASE WHEN json_valid(b.extra_json) THEN json_extract(b.extra_json,'$._kogane.paymentDate') END AS payment_date
 FROM (SELECT ?5 AS id UNION SELECT statement_observation_id FROM chosen) named
 CROSS JOIN balance_observations b ON b.id=named.id
 JOIN published_parse_runs pub ON pub.parse_run_id=b.parse_run_id
 JOIN parse_runs p ON p.id=b.parse_run_id
 LEFT JOIN observation_decimal_values d ON d.kind='balance' AND d.observation_id=b.id AND d.policy_version='decimal-v1'
), debit_row AS MATERIALIZED (
 SELECT t.id,t.parse_run_id,p.parser_name,p.parser_version,t.currency AS unit_ref,d.status AS value_status,
 d.coefficient,d.scale,t.status,t.as_of,
 CASE WHEN json_valid(t.extra_json) THEN json_extract(t.extra_json,'$._kogane.identityOrigin') END AS identity_origin
 FROM (SELECT ?6 AS id UNION SELECT bank_observation_id FROM chosen) named
 CROSS JOIN transaction_observations t ON t.id=named.id
 JOIN published_parse_runs pub ON pub.parse_run_id=t.parse_run_id
 JOIN parse_runs p ON p.id=t.parse_run_id
 LEFT JOIN observation_decimal_values d ON d.kind='transaction' AND d.observation_id=t.id AND d.policy_version='decimal-v1'
)
SELECT chosen.id FROM chosen
 JOIN statement_row own_statement ON own_statement.id=chosen.statement_observation_id
  AND own_statement.parse_run_id=chosen.statement_parse_run_id
 JOIN debit_row own_debit ON own_debit.id=chosen.bank_observation_id AND own_debit.parse_run_id=chosen.bank_parse_run_id
 JOIN statement_row swept_statement ON swept_statement.id=?5
 JOIN debit_row swept_debit ON swept_debit.id=?6
 WHERE (own_statement.parser_name,own_statement.parser_version,own_debit.parser_name,own_debit.parser_version)
  IS (swept_statement.parser_name,swept_statement.parser_version,swept_debit.parser_name,swept_debit.parser_version)
 AND ${sameStatement("own_statement", "swept_statement")}
 AND ${sameDebit("own_debit", "swept_debit")}
 ORDER BY CASE chosen.status WHEN 'accepted' THEN 0 WHEN 'proposed' THEN 1 ELSE 2 END,chosen.created_at DESC,chosen.id DESC
 LIMIT 1`;
const amount = sweepRowAmount;
const evidence = sweepRowEvidence;
/**
 * Appends what the card's own debit-account statement says about one
 * candidate (ADR 0032, `card_settlement_debit_account_evidence`, migration
 * 0060) when it differs from the candidate's latest row for that statement
 * and policy. Evidence only: the candidate's facts and digest were fixed
 * before this runs, and nothing here reads or writes ownership.
 */
const DEBIT_ACCOUNT_EVIDENCE_SQL = `INSERT INTO card_settlement_debit_account_evidence
 (candidate_id,statement_id,policy,outcome,reason,proposal_json,evidence_digest,created_at)
 SELECT ?1,?2,?3,?4,?5,?6,?7,?8
 WHERE coalesce((SELECT evidence_digest FROM card_settlement_debit_account_evidence
  WHERE candidate_id=?1 AND statement_id=?2 AND policy=?3 ORDER BY id DESC LIMIT 1),'')<>?7`;
async function recordDebitAccountEvidence(
  db: D1Database,
  candidateId: string,
  statement: CardDebitAccountStatement,
  bankAccounts: readonly BankAccountReference[],
  facts: NonNullable<ReturnType<typeof cardSettlementCandidate>>,
): Promise<number> {
  const evidence = candidateDebitAccountEvidence(statement, bankAccounts, facts);
  const digest = await canonicalDigest({ policy: CARD_DEBIT_ACCOUNT_POLICY, evidence });
  const result = await db
    .prepare(DEBIT_ACCOUNT_EVIDENCE_SQL)
    .bind(
      candidateId,
      Number(statement.ref.id.slice(statement.ref.id.indexOf(":") + 1)),
      CARD_DEBIT_ACCOUNT_POLICY,
      evidence.outcome,
      evidence.reason,
      evidence.proposal === null ? null : JSON.stringify(evidence.proposal),
      digest,
      new Date().toISOString(),
    )
    .run();
  return result.meta.changes;
}

/**
 * Why a statement the sweep examined this tick yielded no candidate, as a
 * closed code (docs/card-settlements.md, Unmatched statements; ADR 0009):
 * `unmatchedStatementCode` (packages/domain/src/card-settlement-unmatched.ts),
 * the same function the review read of statements without a candidate uses.
 * Only the rows the sweep already read decide the code. A statement paid by
 * two debits, partly paid, or paid by a debit outside the window or the
 * adapters is one of the last two; the codes never say which.
 */
export { CARD_SETTLEMENT_UNMATCHED_CODES };
export { CARD_SETTLEMENT_BANK_DEBITS_SQL };

export interface CardSettlementSweepResult {
  scanned: number;
  proposed: number;
  written: number;
  /**
   * Pairs not written because an earlier current candidate already states
   * the same facts (`CARD_SETTLEMENT_EQUIVALENT_SQL`, ADR 0138).
   */
  unchanged: number;
  /** Debit-account evidence rows this tick newly appended. */
  debitAccountEvidence: number;
  /** Statements examined this tick that yielded no candidate, per closed code. */
  unmatched: Record<CardSettlementUnmatchedCode, number>;
}

/** Published source facts only; heuristic candidates always remain unaccepted. */
export async function cardSettlementSweep(db: D1Database): Promise<CardSettlementSweepResult> {
  // Cache only numberless baseline references. Observed context stays debit-local.
  const bankAccountsBySource = new Map<string, BankAccountReference[] | null>();
  const unmatched: Record<CardSettlementUnmatchedCode, number> = {
    statement_total_refund_or_zero: 0,
    statement_not_comparable: 0,
    no_debit_in_window: 0,
    no_equal_amount_debit: 0,
  };
  // A pass starts from the first statement only when something it reads
  // moved since the last pass that read them all (src/sweep-pass.ts).
  const mark = (await db.prepare(CARD_DEBIT_READING_MARK_SQL).first<{ id: number }>())?.id ?? 0;
  const tick = await openSweepTick(
    db,
    "card_settlement",
    `${CARD_SETTLEMENT_SWEEP_POLICY}@${mark}`,
    "SELECT last_statement_id FROM card_settlement_scan_cursor WHERE singleton=1",
  );
  if (tick.skip)
    return {
      scanned: 0,
      proposed: 0,
      written: 0,
      unchanged: 0,
      debitAccountEvidence: 0,
      unmatched,
    };
  const cursor = tick.cursor;
  const statements = await db
    .prepare(CARD_SETTLEMENT_STATEMENTS_SQL)
    .bind(cursor, STATEMENT_PAGE)
    .all<Row>();
  let proposed = 0,
    written = 0,
    unchanged = 0,
    debitAccountEvidence = 0,
    scanned = statements.results.length;
  const readBanks = createSettlementBankReader<Row>(
    () => db.prepare(CORE_REVISION_SQL).first<CoreRevisionRow>(),
    async (date) =>
      (await db.prepare(CARD_SETTLEMENT_BANK_DEBITS_SQL).bind(date, date, LIMIT).all<Row>())
        .results,
    {
      dates: statements.results.flatMap((row) =>
        row.value_status === "exact" &&
        row.coefficient !== null &&
        row.scale !== null &&
        row.period &&
        row.payment_date &&
        parseLocalDate(row.payment_date)
          ? [row.payment_date]
          : [],
      ),
      read: (dates, maxRows) => readSettlementWindows<Row>(db, dates, maxRows),
    },
  );
  // Account context is pinned to each debit; never reuse it across captures.
  for (const statement of statements.results) {
    // Read once per statement, and only for a MyJCB statement: no Vpass
    // statement API carries a debit account (observed absent).
    let debitStatement: CardDebitAccountStatement | null | undefined;
    const total = amount(statement);
    if (
      !total ||
      !statement.payment_date ||
      !parseLocalDate(statement.payment_date) ||
      !statement.period
    ) {
      unmatched[unmatchedStatementCode(total, false, null)]++;
      await db
        .prepare("UPDATE card_settlement_scan_cursor SET last_statement_id=? WHERE singleton=1")
        .bind(statement.id)
        .run();
      continue;
    }
    const banks = await readBanks(statement.payment_date);
    // Preserve the existing logical scan count, including shared rows.
    scanned += banks.length;
    let matched = false;
    for (const bank of banks) {
      const bankDebit = bankDebitFactOf(bank);
      if (!bankDebit) continue;
      const facts = cardSettlementCandidate(
        statementFactOf(statement, total, statement.payment_date),
        bankDebit,
        [...new Set([...evidence(statement), ...evidence(bank)])],
      );
      if (!facts) continue;
      matched = true;
      proposed++;
      const digest = await canonicalDigest({
        policy: CARD_SETTLEMENT_POLICY,
        statementKey: statement.statement_key,
        bankKey: bank.bank_key,
        facts,
      });
      const factsJson = JSON.stringify(facts);
      const equivalent = await db
        .prepare(CARD_SETTLEMENT_EQUIVALENT_SQL)
        .bind(
          statement.statement_key,
          bank.bank_key,
          CARD_SETTLEMENT_POLICY,
          factsJson,
          statement.id,
          bank.id,
        )
        .first<{ id: string }>();
      // The evidence below goes to the candidate that stands for the pair.
      let candidateId = "cs_" + digest;
      if (equivalent !== null && equivalent.id !== candidateId) {
        candidateId = equivalent.id;
        unchanged++;
      } else {
        const result = await db
          .prepare(`INSERT INTO card_settlement_candidates
    (id,statement_key,bank_key,statement_observation_id,statement_parse_run_id,bank_observation_id,bank_parse_run_id,policy_release,facts_json,proposal_digest,created_at)
    SELECT ?,?,?,?,?,?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM card_settlement_candidates WHERE proposal_digest=?)`)
          .bind(
            candidateId,
            statement.statement_key,
            bank.bank_key,
            statement.id,
            statement.parse_run_id,
            bank.id,
            bank.parse_run_id,
            CARD_SETTLEMENT_POLICY,
            factsJson,
            digest,
            new Date().toISOString(),
            digest,
          )
          .run();
        written += result.meta.changes;
      }
      if (statement.source_id === "myjcb") {
        if (debitStatement === undefined)
          debitStatement = await debitAccountStatementForParse(
            db,
            statement.parse_run_id,
            statement.source_account,
          );
        if (debitStatement) {
          const bankSourceId = debitStatement.bankSourceId;
          let bankAccounts: BankAccountReference[] | null = [];
          if (bankSourceId !== null) {
            if (!bankAccountsBySource.has(bankSourceId))
              bankAccountsBySource.set(bankSourceId, await knownBankAccounts(db, bankSourceId));
            bankAccounts = await knownBankAccounts(
              db,
              bankSourceId,
              {
                sourceId: facts.bankDebit.sourceId,
                sourceAccount: facts.bankDebit.sourceAccount,
                ref: facts.bankDebit.ref,
              },
              bankAccountsBySource.get(bankSourceId),
            );
          }
          // More known accounts than the rule is given: uniqueness is not
          // judged and nothing is recorded.
          if (bankAccounts !== null)
            debitAccountEvidence += await recordDebitAccountEvidence(
              db,
              candidateId,
              debitStatement,
              bankAccounts,
              facts,
            );
        }
      }
      if (written >= 500)
        return { scanned, proposed, written, unchanged, debitAccountEvidence, unmatched };
    }
    // Classified from the rows read above only: no further read. A total that
    // is not a valid positive quantity never matches (`cardSettlementCandidate`),
    // whatever the window holds.
    if (!matched) unmatched[unmatchedStatementCode(total, true, banks.length)]++;
    await db
      .prepare("UPDATE card_settlement_scan_cursor SET last_statement_id=? WHERE singleton=1")
      .bind(statement.id)
      .run();
  }
  // The last page ends the pass: the cursor goes back to the first statement,
  // and the next pass waits for a change instead of starting on the next tick.
  if (statements.results.length < STATEMENT_PAGE) {
    await db
      .prepare("UPDATE card_settlement_scan_cursor SET last_statement_id=0 WHERE singleton=1")
      .run();
    await finishSweepPass(db, "card_settlement", tick.token);
  }
  return { scanned, proposed, written, unchanged, debitAccountEvidence, unmatched };
}
