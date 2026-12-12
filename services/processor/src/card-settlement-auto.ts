// Rule `card-settlement-auto-v1` (ADR 0139, rule amendment 2026-12-12): the
// Processor accepts what the owner's debit-account settings would settle and
// withdraws its own acceptances that no live setting covers any more.
//
// What it accepts is exactly what the shadow counts call `would_accept`
// (`assessCardSettingAutomation`, docs/card-settlements.md, Shadow counts):
// a statement a live setting covers by its due date whose one in-scope pair
// passes every check, and only while the settlement sweep's candidate set is
// complete (its last pass ended clean at the current revision). Each
// acceptance is its own batch through the guarded settlement writer
// (`cardSettlementWrites`, ADR 0054), as a `rule` decision under
// `rule:card-settlement-auto-v1` with no operation and no receipt: no human
// approval is stood in for (ADR 0034). The batch writes only while, at that
// moment,
//   * the candidate is still proposed at the revision read and every
//     readiness flag holds (`cardSettlementCommitGuardSql`, the reservation's
//     own condition: current statement and debit, owners, no allocation, no
//     claim, no accepted candidate of the statement key or bank key);
//   * the setting that covered it is still live, of the same card and bank
//     account, and still covers its due date;
//   * no candidate, debit-account evidence or connection review was added
//     since the assessment read them (high-water marks).
// A person's decision on a competitor reaches the candidate through the
// readiness flags (an allocated debit, an accepted statement key).
//
// The rule withdraws its own acceptance when no live setting of its card and
// bank account covers its due date any more (a setting ended early,
// withdrawn, or corrected to another account), unless anyone decided the
// candidate since: only an acceptance whose latest decision is the rule's is
// withdrawn, and a withdrawn candidate is never accepted again (0044's
// decision chain), so a person decides it.
//
// What a run reads is in proportion to what changed (AGENTS.md): it keeps the
// highest rowid it has read of each input table (`card_settlement_auto_cursor`,
// migration 0129). With nothing new it reads only those marks. Otherwise it
// assesses the statements something touched: a new candidate, a decision on
// one, new debit-account evidence of one (rowid ranges), each with every
// statement that shares a bank key with it and every key of the same
// statement (`CARD_SETTLEMENT_AUTO_TOUCHED_SQL`), and accepts only statements
// read whole. A setting or a connection review that changed (owner and review
// events, rare) touches every statement of the settings' cards: the whole
// assessment, bounded by its 1,000 candidates, and the withdrawal check of the
// changed settings' cards, which reads only the rule's acceptances of those
// cards that no live setting covers. A run writes at most 10 acceptances and
// 10 withdrawals; with more left its cursor stays. A refused withdrawal does
// not count, so a run tries every uncovered acceptance of the changed cards
// until 10 are written (what changed bounds it). The touched, own, scoped,
// full and readiness reads seek indexes (test/card-settlement-auto.test.ts
// checks their plans; the commit guard's is in card-settlement-scale.test.ts).
import {
  assessCardSettingAutomation,
  CARD_SETTING_AUTOMATION_SWEEP_SQL,
  CARD_STATEMENT_SOURCE_TERM,
  type SettingAutomationAcceptance,
} from "../../../packages/application/src/query/card-setting-automation.ts";
import { commandKey, d1CommandStore, type Grant } from "../../../packages/application/src/index.ts";
import type {
  CommandStore,
  CommitGuard,
} from "../../../packages/application/src/command/contract.ts";
import { validCardSettlementFacts } from "../../../packages/domain/src/card-settlement.ts";
import {
  CARD_SETTLEMENT_AUTO_ACTOR,
  CARD_SETTLEMENT_AUTO_POLICY,
} from "../../../packages/domain/src/card-setting-automation.ts";
import { d1Executor } from "../../../packages/read-model/src/d1.ts";
import {
  cardSettlementCommitGuardSql,
  cardSettlementWrites,
  type CardSettlementAction,
  type CardSettlementReviewRow,
} from "./card-settlement-commands.ts";

/** Acceptances one run writes at most; the rest wait for the next run. */
export const CARD_SETTLEMENT_AUTO_ACCEPTS_PER_RUN = 10;

/** The grant the rule reads under: the whole store, the shadow read's bound. */
const RULE_GRANT: Grant = {
  principal: CARD_SETTLEMENT_AUTO_ACTOR,
  scopes: { sources: "*", accounts: "*" },
  capabilities: ["records.read"],
  budget: { maxRows: 1000, maxProposalTargets: 1, maxExplainDepth: 6 },
};

/** The highest rowid of every input table, and where the rule has read up to. */
export const CARD_SETTLEMENT_AUTO_MARKS_SQL = `SELECT
 (SELECT coalesce(max(rowid),0) FROM card_settlement_candidates) AS candidates,
 (SELECT coalesce(max(rowid),0) FROM card_settlement_decisions) AS decisions,
 (SELECT coalesce(max(rowid),0) FROM card_settlement_debit_account_evidence) AS evidence,
 (SELECT coalesce(max(rowid),0) FROM card_debit_account_settings) AS settings,
 (SELECT coalesce(max(rowid),0) FROM account_connection_reviews) AS reviews,
 (SELECT coalesce(max(rowid),0) FROM account_connection_reviews_v2) AS reviews_v2`;

export const CARD_SETTLEMENT_AUTO_CURSOR_SQL =
  "SELECT candidates,decisions,evidence,settings,reviews,reviews_v2 FROM card_settlement_auto_cursor WHERE singleton=1";

const ADVANCE_SQL = `UPDATE card_settlement_auto_cursor SET candidates=?,decisions=?,evidence=?,settings=?,
 reviews=?,reviews_v2=? WHERE singleton=1`;

interface Marks {
  candidates: number;
  decisions: number;
  evidence: number;
  settings: number;
  reviews: number;
  reviews_v2: number;
}

/**
 * The statement keys something touched in the rowid ranges (`?1`,`?2`]
 * of candidates, (`?3`,`?4`] of decisions and (`?5`,`?6`] of debit-account
 * evidence; every statement key sharing a bank key with one of them (a
 * competitor's decision changes what a statement competes with); and every key
 * of the same statement source, card account and month as one of those (one
 * statement captured under two keys, by another producer or namespace), so
 * each statement is assessed whole. Each step seeks an index.
 */
export const CARD_SETTLEMENT_AUTO_TOUCHED_SQL = `WITH touched AS MATERIALIZED (
 SELECT statement_key,bank_key FROM card_settlement_candidates WHERE rowid>?1 AND rowid<=?2
 UNION SELECT c.statement_key,c.bank_key FROM card_settlement_decisions d
  CROSS JOIN card_settlement_candidates c ON c.id=d.proposal_id WHERE d.rowid>?3 AND d.rowid<=?4
 UNION SELECT c.statement_key,c.bank_key FROM card_settlement_debit_account_evidence e
  CROSS JOIN card_settlement_candidates c ON c.id=e.candidate_id WHERE e.rowid>?5 AND e.rowid<=?6
), keyed AS MATERIALIZED (
 SELECT statement_key FROM touched
 UNION SELECT c.statement_key FROM (SELECT DISTINCT bank_key FROM touched) banks
  CROSS JOIN card_settlement_candidates c ON c.bank_key=banks.bank_key
), statements AS MATERIALIZED (
 SELECT DISTINCT json_extract(c.facts_json,'$.statement.sourceId') AS source_id,
  json_extract(c.facts_json,'$.statement.accountId') AS account_id,
  json_extract(c.facts_json,'$.statement.period') AS period
 FROM keyed CROSS JOIN card_settlement_candidates c ON c.statement_key=keyed.statement_key
 WHERE json_extract(c.facts_json,'$.statement.accountId') IS NOT NULL
)
SELECT statement_key FROM keyed
UNION SELECT c.statement_key FROM statements s
 CROSS JOIN card_settlement_candidates c INDEXED BY card_settlement_candidates_statement_period
 ON json_extract(c.facts_json,'$.statement.sourceId')=s.source_id
 AND json_extract(c.facts_json,'$.statement.accountId')=s.account_id
 AND json_extract(c.facts_json,'$.statement.period')=s.period
ORDER BY statement_key`;

/** True while no candidate, evidence or review was added; binds the four marks in order. */
const MARKS_UNCHANGED_SQL = `(SELECT coalesce(max(rowid),0) FROM card_settlement_candidates)=?
 AND (SELECT coalesce(max(rowid),0) FROM card_settlement_debit_account_evidence)=?
 AND (SELECT coalesce(max(rowid),0) FROM account_connection_reviews)=?
 AND (SELECT coalesce(max(rowid),0) FROM account_connection_reviews_v2)=?`;

/** The live revision of every setting: its newest, unless that withdrew it. */
const LIVE_SETTINGS = `SELECT h.* FROM card_debit_account_settings h
 WHERE h.action<>'withdraw'
 AND NOT EXISTS(SELECT 1 FROM card_debit_account_settings n WHERE n.setting_id=h.setting_id AND n.revision>h.revision)`;

/**
 * True while the setting `?1` is live, names card `?2` and bank account `?3`,
 * and covers the due date `?4` (bound twice: `?4`, `?5`).
 */
export const CARD_SETTLEMENT_AUTO_SETTING_SQL = `EXISTS(SELECT 1 FROM (${LIVE_SETTINGS}) s
 WHERE s.setting_id=? AND s.card_account_id=? AND s.bank_account_id=? AND s.valid_from<=? AND (s.valid_to IS NULL OR ?<=s.valid_to))`;

/**
 * True while no live setting of card `?1` and bank account `?2` covers the
 * due date `?3` (bound twice: `?3`, `?4`).
 */
const NOT_COVERED_SQL = `NOT EXISTS(SELECT 1 FROM (${LIVE_SETTINGS}) s
 WHERE s.card_account_id=? AND s.bank_account_id=? AND s.valid_from<=? AND (s.valid_to IS NULL OR ?<=s.valid_to))`;

/**
 * The rule's own acceptances of the cards whose settings changed in the rowid
 * range (`?1`,`?2`] of settings that no live setting of their card and bank
 * account covers any more: their candidates (the source, card account and
 * month index) accepted with the rule's decision (actor `?3`) as their latest,
 * whose stated due date falls in no live setting.
 */
export const CARD_SETTLEMENT_AUTO_OWN_SQL = `WITH cards AS MATERIALIZED (
 SELECT DISTINCT +card_account_id AS card_account_id FROM card_debit_account_settings WHERE rowid>?1 AND rowid<=?2
)
SELECT c.id AS proposal_id FROM cards
 CROSS JOIN card_settlement_candidates c INDEXED BY card_settlement_candidates_statement_period
 ON ${CARD_STATEMENT_SOURCE_TERM}
 AND json_extract(c.facts_json,'$.statement.accountId')=cards.card_account_id
 CROSS JOIN card_settlement_decisions d ON d.proposal_id=c.id AND d.status='accepted'
 CROSS JOIN decision_revisions r ON r.id=d.decision_revision_id
 WHERE r.actor_id=?3 AND r.method='rule'
 AND NOT EXISTS(SELECT 1 FROM card_settlement_decisions n WHERE n.proposal_id=d.proposal_id AND n.revision>d.revision)
 AND json_extract(c.facts_json,'$.statement.paymentDate.kind')='local-date'
 AND NOT EXISTS(SELECT 1 FROM (${LIVE_SETTINGS}) s
  WHERE s.card_account_id=cards.card_account_id
  AND s.bank_account_id=json_extract(c.facts_json,'$.bankDebit.accountId')
  AND s.valid_from<=json_extract(c.facts_json,'$.statement.paymentDate.value')
  AND (s.valid_to IS NULL OR json_extract(c.facts_json,'$.statement.paymentDate.value')<=s.valid_to))
 ORDER BY c.id`;

/** Withdrawals one run writes at most; the rest wait (the cursor stays). */
export const CARD_SETTLEMENT_AUTO_WITHDRAWALS_PER_RUN = 10;

export interface CardSettlementAutoResult {
  /** Statements the run assessed (its scope; every statement of the settings' cards on a full run). */
  assessed: number;
  /** Statements the run's assessment would accept. */
  wouldAccept: number;
  accepted: number;
  withdrawn: number;
  /** Decisions the run planned whose batch wrote nothing or failed. */
  refused: number;
  /** 1 when the assessment's read passed its bound and assessed nothing. */
  truncated: number;
}

const all = (...guards: CommitGuard[]): CommitGuard => ({
  sql: guards.map((guard) => `(${guard.sql})`).join(" AND "),
  binds: guards.flatMap((guard) => guard.binds),
});

export async function cardSettlementAutoLane(
  db: D1Database,
  now: string = new Date().toISOString(),
): Promise<CardSettlementAutoResult> {
  const result: CardSettlementAutoResult = {
    assessed: 0,
    wouldAccept: 0,
    accepted: 0,
    withdrawn: 0,
    refused: 0,
    truncated: 0,
  };
  const store = d1CommandStore(db);
  const marks = await store.first<Marks>(CARD_SETTLEMENT_AUTO_MARKS_SQL);
  const cursor = await store.first<Marks>(CARD_SETTLEMENT_AUTO_CURSOR_SQL);
  if (marks === null || cursor === null) return result;
  const keys = [
    "candidates",
    "decisions",
    "evidence",
    "settings",
    "reviews",
    "reviews_v2",
  ] as const;
  if (keys.every((key) => marks[key] === cursor[key])) return result;
  // A candidate not proposed yet could be a competitor: wait for a clean pass.
  if ((await store.first<{ clean: number }>(CARD_SETTING_AUTOMATION_SWEEP_SQL))?.clean !== 1)
    return result;
  const full =
    cursor.candidates === 0 ||
    marks.settings !== cursor.settings ||
    marks.reviews !== cursor.reviews ||
    marks.reviews_v2 !== cursor.reviews_v2;

  let complete = true;
  if (marks.settings !== cursor.settings)
    complete = await withdrawUncovered(store, cursor.settings, marks.settings, now, result);

  let statementKeys: string[] | undefined;
  if (!full) {
    statementKeys = (
      await store.all<{ statement_key: string }>(CARD_SETTLEMENT_AUTO_TOUCHED_SQL, [
        cursor.candidates,
        marks.candidates,
        cursor.decisions,
        marks.decisions,
        cursor.evidence,
        marks.evidence,
      ])
    ).map((row) => row.statement_key);
  }
  if (statementKeys === undefined || statementKeys.length > 0) {
    const assessment = await assessCardSettingAutomation({
      grant: RULE_GRANT,
      sql: d1Executor(db),
      ...(statementKeys === undefined ? {} : { statementKeys }),
    });
    if (!assessment.ok) throw new Error(`card_settlement_auto_${assessment.error.code}`);
    const { review, acceptances } = assessment;
    result.assessed = review.totals.statements;
    result.wouldAccept = acceptances.length;
    // A truncated read assesses nothing (past 1,000 candidates or 500
    // settings); the cursor still moves, so it is read again only once a mark
    // moves, not on every tick.
    result.truncated = review.candidatesTruncated || review.settingsTruncated ? 1 : 0;
    const marksGuard: CommitGuard = {
      sql: MARKS_UNCHANGED_SQL,
      binds: [marks.candidates, marks.evidence, marks.reviews, marks.reviews_v2],
    };
    for (const acceptance of acceptances.slice(0, CARD_SETTLEMENT_AUTO_ACCEPTS_PER_RUN)) {
      if (await accept(store, acceptance, marksGuard, now)) result.accepted += 1;
      else result.refused += 1;
    }
    // The rest wait: the cursor stays, so the next run reads the same scope.
    if (acceptances.length > CARD_SETTLEMENT_AUTO_ACCEPTS_PER_RUN) complete = false;
  }
  // A decision refused because an input moved after the read (a new
  // candidate, evidence, setting or review) is tried again: the cursor stays,
  // so the next run reads the same scope with what moved. One refused with no
  // input moved is not retried until something touches its statement again,
  // so a refusal the assessment cannot see is not read again every tick.
  if (result.refused > 0) {
    const after = await store.first<Marks>(CARD_SETTLEMENT_AUTO_MARKS_SQL);
    if (after === null || keys.some((key) => key !== "decisions" && after[key] !== marks[key]))
      complete = false;
  }
  if (complete) await store.batch([{ sql: ADVANCE_SQL, binds: keys.map((key) => marks[key]) }]);
  return result;
}

/**
 * Withdraws the rule's own acceptances of the cards whose settings changed in
 * (`from`,`to`] that no live setting covers any more; false when
 * `CARD_SETTLEMENT_AUTO_WITHDRAWALS_PER_RUN` were written and more may remain.
 *
 * A refused withdrawal does not count toward that cap and does not hold the
 * cursor: a run that keeps its cursor for the rest reads it again, but once
 * the cursor moves it is not read again until the card's settings change. Its
 * guard holds the candidate at the revision read (the rule's acceptance, its
 * latest decision), still uncovered, so it was refused only because a later
 * decision or setting made it no withdrawal of this rule's (nothing left to
 * do), or because a trigger refused the batch, which a retry would meet again.
 */
async function withdrawUncovered(
  store: CommandStore,
  from: number,
  to: number,
  now: string,
  result: CardSettlementAutoResult,
): Promise<boolean> {
  let written = 0;
  for (const { proposal_id: id } of await store.all<{ proposal_id: string }>(
    CARD_SETTLEMENT_AUTO_OWN_SQL,
    [from, to, CARD_SETTLEMENT_AUTO_ACTOR],
  )) {
    if (written === CARD_SETTLEMENT_AUTO_WITHDRAWALS_PER_RUN) return false;
    const row = await reviewRow(store, id);
    if (row === null) continue;
    const facts: unknown = JSON.parse(row.facts_json);
    if (!validCardSettlementFacts(facts) || facts.statement.paymentDate.kind !== "local-date")
      continue;
    const due = facts.statement.paymentDate.value;
    const withdrawn = await decide(store, row, "withdraw", now, {
      reason: `${CARD_SETTLEMENT_AUTO_POLICY}: no live debit-account setting of this card and bank account covers the statement's due date any more; this rule's acceptance is withdrawn`,
      // The revision read is the rule's acceptance, its latest decision: any
      // later decision (a person's withdrawal) moves it, and the guard holds no row.
      precondition: all(
        { sql: cardSettlementCommitGuardSql(false), binds: [row.id, row.revision, "accepted"] },
        {
          sql: NOT_COVERED_SQL,
          binds: [facts.statement.accountId, facts.bankDebit.accountId, due, due],
        },
      ),
    });
    if (withdrawn) {
      written += 1;
      result.withdrawn += 1;
    } else result.refused += 1;
  }
  return true;
}

function reviewRow(store: CommandStore, id: string): Promise<CardSettlementReviewRow | null> {
  return store.first<CardSettlementReviewRow>("SELECT * FROM card_settlement_reviews WHERE id=?", [
    id,
  ]);
}

async function accept(
  store: CommandStore,
  acceptance: SettingAutomationAcceptance,
  marksGuard: CommitGuard,
  now: string,
): Promise<boolean> {
  const row = await reviewRow(store, acceptance.proposalId);
  if (row === null || row.status !== "proposed") return false;
  const facts: unknown = JSON.parse(row.facts_json);
  if (!validCardSettlementFacts(facts) || facts.statement.paymentDate.kind !== "local-date")
    return false;
  const due = facts.statement.paymentDate.value;
  // The setting was found to cover the statement's newest candidate's due
  // date; a pair whose own facts state another one is not what was assessed.
  if (due !== acceptance.dueDate) return false;
  return decide(store, row, "accept", now, {
    reason: `${CARD_SETTLEMENT_AUTO_POLICY}: the owner's debit-account setting ${acceptance.settingId} covers this card statement's due date, and its one in-scope pair passed every check (ADR 0139)`,
    precondition: all(
      { sql: cardSettlementCommitGuardSql(true), binds: [row.id, row.revision, "proposed"] },
      {
        sql: CARD_SETTLEMENT_AUTO_SETTING_SQL,
        binds: [
          acceptance.settingId,
          facts.statement.accountId,
          facts.bankDebit.accountId,
          due,
          due,
        ],
      },
      marksGuard,
    ),
  });
}

/** Writes one rule decision as its own batch; true when it was written. */
async function decide(
  store: CommandStore,
  row: CardSettlementReviewRow,
  action: CardSettlementAction,
  now: string,
  decision: { reason: string; precondition: CommitGuard },
): Promise<boolean> {
  const facts: unknown = JSON.parse(row.facts_json);
  if (!validCardSettlementFacts(facts)) return false;
  // A key no earlier batch used: the candidate's revision moves with every
  // decision, and the run's clock separates two runs on one revision.
  const decisionId = await commandKey("dr", [
    CARD_SETTLEMENT_AUTO_POLICY,
    row.id,
    row.revision,
    action,
    now,
  ]);
  const planned = await cardSettlementWrites({
    store,
    row,
    facts,
    action,
    author: {
      method: "rule",
      actorId: CARD_SETTLEMENT_AUTO_ACTOR,
      decisionId,
      precondition: decision.precondition,
    },
    reason: decision.reason,
    now,
  });
  if (planned === null) return false;
  try {
    const outcomes = await store.batch(planned.writes);
    // The decision row is the first statement and every later one names it:
    // nothing was written when it inserted no row (its triggers' rows count too).
    return (outcomes[0]?.changes ?? 0) > 0;
  } catch {
    // A trigger refused the batch (a claim held since, an epoch moved): D1
    // rolled it back whole. Its statement is assessed again when touched.
    return false;
  }
}
