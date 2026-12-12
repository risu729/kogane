// What automatic settlement would do under the owner's debit-account settings
// (ADR 0139, slice 2: shadow counts; docs/card-settlements.md, Shadow counts).
// For every card with a setting, each card statement (card account and month)
// that has settlement candidates is counted once: already settled, not covered
// by a live setting, or assessed (`assessSettingAutomation`): would be
// accepted, or blocked with closed codes.
//
// The `カード照合` page's route (`?view=automation`) and an agent
// (`kogane.card-settlements.debit-accounts`, `view: "automation"`) both call
// `reviewCardSettingAutomation`, so both read one answer.
//
// It reads, and nothing else: no lane, writer or command uses a verdict, and
// it changes no candidate. The acceptance lane of the rule's slice checks
// every condition again inside its own write.
//
// - The grant decides: `records.read` over the whole store (a card is compared
//   with any bank's debits), and a `maxRows` below the candidate bound is
//   `budget_exceeded`, before any read.
// - Bounded, on demand. The candidates of the settings' cards are found by a
//   scan of `card_settlement_candidates` (a few thousand rows, a JSON key per
//   row); with those that share a statement key or a bank key with them, at
//   most `CARD_SETTING_AUTOMATION_CANDIDATES_MAX` are read. Past that nothing
//   is assessed (`candidatesTruncated`). Their readiness flags, which cost a
//   few thousand rows a candidate, are read only for the candidates a verdict
//   can depend on (`readNeededReadiness`), at most
//   `CARD_SETTING_AUTOMATION_READINESS_SLICE` a read. At most
//   `CARD_DEBIT_ACCOUNT_SETTINGS_MAX` settings are read; past that nothing is
//   assessed either (`settingsTruncated`).
// - Whether the candidate set is complete is said, never assumed:
//   `candidateSetComplete` is true only while the settlement sweep's last pass
//   ended clean at the current CORE revision and the newest card information
//   reading (services/processor/src/sweep-pass.ts). The verdicts
//   are given either way.
import {
  CARD_DEBIT_ACCOUNT_POLICY,
  bankAccountReference,
  referenceCurrency,
} from "../../../domain/src/card-debit-account.ts";
import {
  assessSettingAutomation,
  CARD_SETTING_AUTOMATION_POLICY,
  SETTING_AUTOMATION_BLOCKERS,
  type DebitAccountMeaning,
  type SettingAutomationBlocker,
  type SettingAutomationPair,
} from "../../../domain/src/card-setting-automation.ts";
import {
  CARD_STATEMENT_SOURCES,
  validCardSettlementFacts,
  type CardSettlementFacts,
} from "../../../domain/src/card-settlement.ts";
import { CARD_INFORMATION_READER_VERSION } from "../../../domain/src/myjcb-card-information.ts";
import type { FinancialError } from "../../../domain/src/result.ts";
import { cardSettlementReadinessCtes } from "../../../read-model/src/card-settlement-readiness.ts";
import type { SqlExecutor } from "../../../read-model/src/reader.ts";
import { financialError } from "../errors.ts";
import { type Grant, wholeStoreReadRefusal } from "../grants.ts";
import {
  CARD_DEBIT_ACCOUNT_SETTINGS_MAX,
  CARD_DEBIT_ACCOUNT_SETTINGS_SQL,
} from "./card-debit-accounts.ts";
import {
  CARD_SETTLEMENT_BANK_ROWS_SQL,
  cardSettlementDebitIdentity,
  type BankRow,
} from "../operations/card-settlement-target.ts";
import { CARD_SETTLEMENT_DEBIT_ACCOUNT_SQL } from "./card-settlements.ts";
import { pageBeyondBudget } from "./page-budget.ts";

const REQUEST_ID = "card-settlements.debit-accounts";

/**
 * Every candidate's statement source is one of these (the sweep proposes only
 * from `card_statement_facts`, and `validCardSettlementFacts` refuses any
 * other), so this term keeps every valid row and lets a read seek the cards'
 * candidates on the (source, card account, period) index (CORE 0050). A
 * malformed row of another source is left out of a card's own candidates
 * here; reached as a competitor it still fails the read.
 */
export const CARD_STATEMENT_SOURCE_TERM = `json_extract(c.facts_json,'$.statement.sourceId') IN (${CARD_STATEMENT_SOURCES.map(
  (source) => `'${source}'`,
).join(",")})`;

/** Candidates one read assesses: the settings' cards' and their competitors. */
export const CARD_SETTING_AUTOMATION_CANDIDATES_MAX = 1000;

export const CARD_SETTING_AUTOMATION_SCHEMA = "kogane-card-setting-automation-shadow-v1";

/**
 * The candidates of the cards `?1` (a JSON array of card account ids), and
 * every candidate that shares a statement key or a bank key with one of them
 * (its competitors), at most `?2` (the bound plus one), with their latest
 * decision. No readiness: `CARD_SETTING_AUTOMATION_READINESS_SQL` reads it
 * for the candidates that can change a verdict.
 */
export const CARD_SETTING_AUTOMATION_CANDIDATES_SQL =
  candidatesSql(`SELECT c.id,c.statement_key,c.bank_key FROM card_settlement_candidates c
 INDEXED BY card_settlement_candidates_statement_period
 WHERE ${CARD_STATEMENT_SOURCE_TERM}
 AND json_extract(c.facts_json,'$.statement.accountId') IN (SELECT value FROM json_each(?1))`);

/**
 * `CARD_SETTING_AUTOMATION_CANDIDATES_SQL` for the statement keys `?3` (a
 * JSON array) only: their candidates of the cards `?1`, found by the statement
 * key index, and those candidates' competitors. What the acceptance rule reads
 * for the statements something touched since its last run; not a page's
 * answer (its counts cover only those statements).
 */
export const CARD_SETTING_AUTOMATION_SCOPED_CANDIDATES_SQL =
  candidatesSql(`SELECT c.id,c.statement_key,c.bank_key
 FROM (SELECT value AS statement_key FROM json_each(?3)) k
 CROSS JOIN card_settlement_candidates c ON c.statement_key=k.statement_key
 WHERE json_extract(c.facts_json,'$.statement.accountId') IN (SELECT value FROM json_each(?1))`);

function candidatesSql(own: string): string {
  return `WITH own AS MATERIALIZED (
 ${own}
), chosen AS MATERIALIZED (
 SELECT id FROM own
 UNION SELECT c.id FROM own o CROSS JOIN card_settlement_candidates c ON c.statement_key=o.statement_key
 UNION SELECT c.id FROM own o CROSS JOIN card_settlement_candidates c ON c.bank_key=o.bank_key
 LIMIT ?2
)
SELECT c.id,c.statement_key,c.bank_key,c.facts_json,c.status,c.created_at,
 c.statement_observation_id,c.statement_parse_run_id,c.bank_observation_id,c.bank_parse_run_id
FROM chosen CROSS JOIN card_settlement_reviews c ON c.id=chosen.id
ORDER BY c.created_at DESC,c.id DESC`;
}

/**
 * The `card_settlement_readiness` flags (the keyed CTEs) of the candidates
 * `?1` (a JSON array of ids).
 */
export const CARD_SETTING_AUTOMATION_READINESS_SQL = `WITH chosen AS (SELECT value AS id FROM json_each(?1)),
${cardSettlementReadinessCtes()}
SELECT r.id,r.statement_current,r.bank_current,r.ownership_current,r.allocation_available,r.claim_available
FROM readiness r`;

/**
 * Candidates one readiness read names. The flags cost a few thousand rows per
 * candidate (the statement and debit partitions it reaches, its owners and
 * holders); a thousand in one statement used up D1's resources for the rest
 * of the request (2026-12-12), so they are read in slices.
 */
export const CARD_SETTING_AUTOMATION_READINESS_SLICE = 100;

/**
 * The accounts each current, evidence-eligible confirmed connection review
 * (ADR 0133) of the bank sources `?1` (a JSON array) pins: one row per review
 * and pinned source account reference.
 */
export const CARD_SETTING_AUTOMATION_REVIEWS_SQL = `SELECT c.related_source_id AS source_id,
 c.producer_id,c.connection_key,json_extract(sa.reference_json,'$[0]') AS reference
FROM current_account_connection_reviews c JOIN json_each(c.direct_reference_ids_json) j
JOIN source_accounts sa ON sa.id=j.value
WHERE c.status='confirmed' AND c.evidence_eligible=1
 AND c.related_source_id IN (SELECT value FROM json_each(?1))
ORDER BY c.related_source_id,c.producer_id,c.connection_key,reference`;

/**
 * Whether the settlement sweep's last pass ended clean at the current CORE
 * revision and at the newest card information reading: the sweep's gate
 * policy ends in `@` and that reading's id (`CARD_DEBIT_READING_MARK_SQL` in
 * services/processor/src/card-settlement-job.ts), since the readings are not
 * on the CORE ledger and a new one runs a pass again.
 */
export const CARD_SETTING_AUTOMATION_SWEEP_SQL = `SELECT coalesce(
 pass.clean_source_revision=revision.source_revision
 AND pass.clean_visibility_revision=revision.visibility_revision
 AND pass.clean_core_epoch=revision.core_epoch
 AND substr(pass.clean_policy,-length(mark.suffix))=mark.suffix,0) AS clean
FROM (SELECT '@'||(SELECT coalesce(max(id),0) FROM card_debit_account_statement) AS suffix) mark
LEFT JOIN core_source_revision revision ON revision.id=1
LEFT JOIN processor_sweep_passes pass ON pass.sweep='card_settlement'`;

interface CandidateRow {
  id: string;
  statement_key: string;
  bank_key: string;
  facts_json: string;
  status: string;
  created_at: string;
  statement_observation_id: number;
  statement_parse_run_id: number;
  bank_observation_id: number;
  bank_parse_run_id: number;
}

interface ReadinessRow {
  id: string;
  statement_current: number | null;
  bank_current: number | null;
  ownership_current: number | null;
  allocation_available: number | null;
  claim_available: number | null;
}

interface SettingRow {
  setting_id: string;
  action: string;
  card_account_id: string;
  bank_account_id: string;
  valid_from: string;
  valid_to: string | null;
}

export type SettingAutomationBlockerCounts = Record<SettingAutomationBlocker, number>;

export interface SettingAutomationCounts {
  /** Card statements (card account and month) with any settlement candidate. */
  statements: number;
  /** Statements one of whose candidates is accepted already. */
  settled: number;
  /** Statements whose due date no live setting of the card covers (or that have none). */
  notCovered: number;
  /** Statements assessed under the setting covering their due date. */
  assessed: number;
  wouldAccept: number;
  blocked: number;
  /** Each code counted once per blocked statement. */
  blockers: SettingAutomationBlockerCounts;
}

export interface SettingAutomationCard extends SettingAutomationCounts {
  cardAccountId: string;
  /** The card's statement source and reference, as its candidates name them; null without one. */
  sourceId: string | null;
  sourceAccount: string | null;
  liveSettings: number;
  /** The candidate each would-accept statement would be settled by. */
  wouldAcceptProposalIds: string[];
}

export interface CardSettingAutomationReview {
  schemaVersion: typeof CARD_SETTING_AUTOMATION_SCHEMA;
  view: "automation";
  manifest: {
    policy: typeof CARD_SETTING_AUTOMATION_POLICY;
    mode: "shadow";
    candidatesMax: number;
    settingsMax: number;
    blockers: readonly SettingAutomationBlocker[];
  };
  candidateSetComplete: boolean;
  candidatesTruncated: boolean;
  settingsTruncated: boolean;
  cards: SettingAutomationCard[];
  totals: SettingAutomationCounts;
}

export type CardSettingAutomationOutcome =
  | { ok: true; review: CardSettingAutomationReview }
  | { ok: false; error: FinancialError };

/** A statement the settings would settle: its accepting candidate and the setting that covers it. */
export interface SettingAutomationAcceptance {
  proposalId: string;
  settingId: string;
  /** The due date the setting was found to cover: the statement's newest candidate's. */
  dueDate: string;
}

/**
 * The review and, not on the wire, each statement it would accept with the
 * setting that covers it: what the acceptance rule acts on
 * (`rule:card-settlement-auto-v1`, ADR 0139's rule amendment).
 */
export type CardSettingAutomationAssessment =
  | { ok: true; review: CardSettingAutomationReview; acceptances: SettingAutomationAcceptance[] }
  | { ok: false; error: FinancialError };

const invalid = () => new Error("card_setting_automation_row_invalid");
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const flag = (value: number | null) => value === 1;

const zeroBlockers = (): SettingAutomationBlockerCounts =>
  Object.fromEntries(
    SETTING_AUTOMATION_BLOCKERS.map((code) => [code, 0]),
  ) as SettingAutomationBlockerCounts;
const zeroCounts = (): SettingAutomationCounts => ({
  statements: 0,
  settled: 0,
  notCovered: 0,
  assessed: 0,
  wouldAccept: 0,
  blocked: 0,
  blockers: zeroBlockers(),
});

/** The card statement facts name: their source, resolved card account and month. */
const statementOf = (facts: CardSettlementFacts) =>
  [
    facts.statement.sourceId,
    facts.statement.accountId ?? facts.statement.sourceAccount,
    facts.statement.period,
  ].join("\n");

/**
 * The card statement each candidate stands for. A statement key is one
 * provider account's statement of one month, so every candidate on it stands
 * for the same statement: the one its newest candidate with a resolved card
 * account names (`statementOf`), else the one its newest candidate names.
 * Facts fix the card account as the sweep resolved it when it proposed them,
 * so a statement proposed before its account was resolved, and again after,
 * has candidates naming its source account and candidates naming its card
 * account; read from the facts alone, the first kind stood for a second
 * statement of every debit both matched (`debit_has_multiple_statements`).
 * `candidates` is in the read's order, newest first.
 */
function statementsOfCandidates(candidates: readonly Candidate[]): Map<Candidate, string> {
  const ofKey = new Map<string, string>();
  for (const candidate of candidates)
    if (candidate.facts.statement.accountId !== null && !ofKey.has(candidate.statementKey))
      ofKey.set(candidate.statementKey, statementOf(candidate.facts));
  for (const candidate of candidates)
    if (!ofKey.has(candidate.statementKey))
      ofKey.set(candidate.statementKey, statementOf(candidate.facts));
  return new Map(candidates.map((candidate) => [candidate, ofKey.get(candidate.statementKey)!]));
}

const dueDateOf = (facts: CardSettlementFacts): string | null =>
  facts.statement.paymentDate.kind === "local-date" ? facts.statement.paymentDate.value : null;

interface Candidate {
  id: string;
  /** The sweep's key of the provider statement (`card_statement_facts.statement_key`). */
  statementKey: string;
  bankKey: string;
  facts: CardSettlementFacts;
  status: "proposed" | "accepted" | "rejected" | "withdrawn";
  /**
   * What `statement_current` is a function of: the statement capture (row and
   * parse run) and the card account whose newer statements it compares.
   */
  statementCapture: string;
  /** What `bank_current` is a function of: the debit capture (row and parse run). */
  debitCapture: string;
  /** Its readiness flags, once read; a candidate whose flags were not read is not current. */
  readiness: ReadinessRow | null;
}

const currentOf = (candidate: Candidate): boolean =>
  candidate.readiness !== null &&
  flag(candidate.readiness.statement_current) &&
  flag(candidate.readiness.bank_current);

function candidateOf(row: CandidateRow): Candidate {
  if (!text(row.id) || !text(row.statement_key) || !text(row.bank_key) || !text(row.facts_json))
    throw invalid();
  const captures = [
    row.statement_observation_id,
    row.statement_parse_run_id,
    row.bank_observation_id,
    row.bank_parse_run_id,
  ];
  if (!captures.every((value) => Number.isSafeInteger(value))) throw invalid();
  if (!["proposed", "accepted", "rejected", "withdrawn"].includes(row.status)) throw invalid();
  const facts: unknown = JSON.parse(row.facts_json);
  if (!validCardSettlementFacts(facts)) throw invalid();
  return {
    id: row.id,
    statementKey: row.statement_key,
    bankKey: row.bank_key,
    facts,
    status: row.status as Candidate["status"],
    statementCapture: JSON.stringify([
      row.statement_observation_id,
      row.statement_parse_run_id,
      facts.statement.accountId,
    ]),
    debitCapture: JSON.stringify([row.bank_observation_id, row.bank_parse_run_id]),
    readiness: null,
  };
}

/** Reads the readiness flags of `candidates` into them, a slice at a time. */
async function readReadiness(sql: SqlExecutor, candidates: readonly Candidate[]): Promise<void> {
  const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]));
  const ids = [...byId.keys()].sort();
  for (let start = 0; start < ids.length; start += CARD_SETTING_AUTOMATION_READINESS_SLICE) {
    const slice = ids.slice(start, start + CARD_SETTING_AUTOMATION_READINESS_SLICE);
    for (const row of await sql.all<ReadinessRow>(CARD_SETTING_AUTOMATION_READINESS_SQL, [
      JSON.stringify(slice),
    ])) {
      const candidate = byId.get(row.id);
      if (candidate === undefined) throw invalid();
      candidate.readiness = row;
    }
  }
}

/**
 * The readiness every verdict depends on, without reading it for every
 * candidate. The candidates of one pair (the statement they stand for,
 * `statementOfCandidate`; the card account their own facts name, if any; and
 * bank key) are captures of the same two facts, often hundreds of them, and
 * the read uses a pair only through its newest current undecided candidate
 * (else its newest undecided one, else its newest one), and through whether
 * any of its proposed or accepted candidates is current. So it reads first
 * each pair's newest
 * proposed candidate (else its newest one) and its accepted ones; then, for
 * the pairs none of those is current in, their other proposed candidates,
 * except those known not to be current: `statement_current` depends only on
 * the statement capture and card account, `bank_current` only on the debit
 * capture, so a candidate citing a capture a read candidate was not current
 * on is not current either (a stale capture of a debit typically stands in
 * every one of its pair's candidates). A pair none of whose proposed
 * candidates is read further because an accepted one is current is settled
 * (its statement is not assessed), and stands among a debit's statements
 * either way. Every answer is the one reading them all would give
 * (`readiness: "every"` reads them all, for the comparison in the tests).
 */
async function readNeededReadiness(
  sql: SqlExecutor,
  candidates: readonly Candidate[],
  statementOfCandidate: ReadonlyMap<Candidate, string>,
): Promise<void> {
  const pairs = new Map<string, Candidate[]>();
  for (const candidate of candidates) {
    // Apart by their own card account: a statement's pairs are assessed from
    // its candidates of the settings' cards only (a candidate without a
    // resolved account never stands for one), and a debit's statements read
    // the currency of every group, so each verdict reads a union of groups.
    const key = JSON.stringify([
      statementOfCandidate.get(candidate)!,
      candidate.facts.statement.accountId,
      candidate.bankKey,
    ]);
    const group = pairs.get(key) ?? [];
    group.push(candidate);
    pairs.set(key, group);
  }
  const first: Candidate[] = [];
  for (const group of pairs.values()) {
    // The newest proposed candidate, else the newest one (a pair all of whose candidates are decided).
    first.push(group.find((candidate) => candidate.status === "proposed") ?? group[0]!);
    first.push(...group.filter((candidate) => candidate.status === "accepted"));
  }
  await readReadiness(sql, first);
  const staleStatements = new Set<string>();
  const staleDebits = new Set<string>();
  for (const candidate of first) {
    if (!flag(candidate.readiness?.statement_current ?? null))
      staleStatements.add(candidate.statementCapture);
    if (!flag(candidate.readiness?.bank_current ?? null)) staleDebits.add(candidate.debitCapture);
  }
  const second = [...pairs.values()].flatMap((group) =>
    group.some(
      (candidate) =>
        (candidate.status === "proposed" || candidate.status === "accepted") &&
        currentOf(candidate),
    )
      ? []
      : group.filter(
          (candidate) =>
            candidate.status === "proposed" &&
            candidate.readiness === null &&
            !staleStatements.has(candidate.statementCapture) &&
            !staleDebits.has(candidate.debitCapture),
        ),
  );
  await readReadiness(sql, second);
}

/**
 * How many accounts a debit's source account can mean (ADR 0139's rule,
 * slice 3, read here): one when its reference names one account (a number,
 * or a provider's own account id); for a reference that names a scope
 * (SMBC's `smbc-bank:ordinary-yen`), what the current confirmed connection
 * reviews that pin it list in the debit's currency or in none that is read
 * (`several` past one), `unreviewed` with none.
 */
export function debitAccountMeaning(
  sourceId: string,
  sourceAccount: string,
  reviews: ReadonlyMap<string, { sourceId: string; references: Set<string> }>,
): DebitAccountMeaning {
  const reference = bankAccountReference(sourceId, sourceAccount);
  if (reference.comparable || reference.reason !== "reference_without_account_number") return "one";
  const pinning = [...reviews.values()].filter(
    (review) => review.sourceId === sourceId && review.references.has(sourceAccount),
  );
  if (pinning.length === 0) return "unreviewed";
  const currency = referenceCurrency(sourceId, sourceAccount);
  const same = new Set(
    pinning.flatMap((review) =>
      // A reference whose currency nobody reads could be another account of it.
      [...review.references].filter((other) => {
        const otherCurrency = referenceCurrency(sourceId, other);
        return otherCurrency === currency || otherCurrency === null;
      }),
    ),
  );
  return same.size === 1 ? "one" : "several";
}

function add(counts: SettingAutomationCounts, other: SettingAutomationCounts): void {
  counts.statements += other.statements;
  counts.settled += other.settled;
  counts.notCovered += other.notCovered;
  counts.assessed += other.assessed;
  counts.wouldAccept += other.wouldAccept;
  counts.blocked += other.blocked;
  for (const code of SETTING_AUTOMATION_BLOCKERS) counts.blockers[code] += other.blockers[code];
}

/** What automatic settlement would do under the live settings, for whoever the grant allows. Reads only. */
export async function reviewCardSettingAutomation(input: {
  grant: Grant;
  sql: SqlExecutor;
  /** `every` reads every candidate's readiness: the same answer, at full cost (tests compare them). */
  readiness?: "needed" | "every";
}): Promise<CardSettingAutomationOutcome> {
  const outcome = await assessCardSettingAutomation(input);
  return outcome.ok ? { ok: true, review: outcome.review } : outcome;
}

/**
 * `reviewCardSettingAutomation` with the acceptances it counts. Reads only.
 * With `statementKeys`, only those statements' candidates of the settings'
 * cards and their competitors are read (`CARD_SETTING_AUTOMATION_SCOPED_CANDIDATES_SQL`),
 * and a statement is accepted only when every candidate of it that was read is
 * on one of those keys. The caller gives every key of each statement it wants
 * assessed whole (the acceptance rule adds the keys of the same source, card
 * account and month): a key it leaves out is not read, so it cannot refuse.
 */
export async function assessCardSettingAutomation(input: {
  grant: Grant;
  sql: SqlExecutor;
  readiness?: "needed" | "every";
  statementKeys?: readonly string[];
}): Promise<CardSettingAutomationAssessment> {
  const { grant, sql } = input;
  const acceptances: SettingAutomationAcceptance[] = [];
  const refused = wholeStoreReadRefusal(grant, "records.read", REQUEST_ID);
  if (refused) return { ok: false, error: refused };
  if (pageBeyondBudget(0, CARD_SETTING_AUTOMATION_CANDIDATES_MAX, grant))
    return {
      ok: false,
      error: financialError("budget_exceeded", REQUEST_ID, [
        `budget:maxRows=${String(grant.budget.maxRows)}`,
      ]),
    };
  const review: CardSettingAutomationReview = {
    schemaVersion: CARD_SETTING_AUTOMATION_SCHEMA,
    view: "automation",
    manifest: {
      policy: CARD_SETTING_AUTOMATION_POLICY,
      mode: "shadow",
      candidatesMax: CARD_SETTING_AUTOMATION_CANDIDATES_MAX,
      settingsMax: CARD_DEBIT_ACCOUNT_SETTINGS_MAX,
      blockers: SETTING_AUTOMATION_BLOCKERS,
    },
    candidateSetComplete: false,
    candidatesTruncated: false,
    settingsTruncated: false,
    cards: [],
    totals: zeroCounts(),
  };
  const settingRows = await sql.all<SettingRow>(CARD_DEBIT_ACCOUNT_SETTINGS_SQL, [
    CARD_DEBIT_ACCOUNT_SETTINGS_MAX + 1,
  ]);
  if (settingRows.length > CARD_DEBIT_ACCOUNT_SETTINGS_MAX) {
    review.settingsTruncated = true;
    return { ok: true, review, acceptances };
  }
  const settingsByCard = new Map<string, SettingRow[]>();
  for (const row of settingRows) {
    if (
      !text(row.setting_id) ||
      !text(row.card_account_id) ||
      !text(row.bank_account_id) ||
      !text(row.valid_from) ||
      !(row.valid_to === null || text(row.valid_to)) ||
      !["record", "end", "withdraw"].includes(row.action)
    )
      throw invalid();
    const list = settingsByCard.get(row.card_account_id) ?? [];
    list.push(row);
    settingsByCard.set(row.card_account_id, list);
  }
  if (settingsByCard.size === 0) return { ok: true, review, acceptances };
  const clean = await sql.all<{ clean: number }>(CARD_SETTING_AUTOMATION_SWEEP_SQL, []);
  review.candidateSetComplete = clean[0]?.clean === 1;
  const cardIds = JSON.stringify([...settingsByCard.keys()].sort());
  const rows =
    input.statementKeys === undefined
      ? await sql.all<CandidateRow>(CARD_SETTING_AUTOMATION_CANDIDATES_SQL, [
          cardIds,
          CARD_SETTING_AUTOMATION_CANDIDATES_MAX + 1,
        ])
      : await sql.all<CandidateRow>(CARD_SETTING_AUTOMATION_SCOPED_CANDIDATES_SQL, [
          cardIds,
          CARD_SETTING_AUTOMATION_CANDIDATES_MAX + 1,
          JSON.stringify([...new Set(input.statementKeys)].sort()),
        ]);
  if (rows.length > CARD_SETTING_AUTOMATION_CANDIDATES_MAX) {
    review.candidatesTruncated = true;
    return { ok: true, review, acceptances };
  }
  const candidates = rows.map(candidateOf);
  const statementOfCandidate = statementsOfCandidates(candidates);
  if (input.readiness === "every") await readReadiness(sql, candidates);
  else await readNeededReadiness(sql, candidates, statementOfCandidate);

  // The statements each bank key's current candidates stand for. A pair a
  // decision rejected or withdrew no longer competes: a decision on a
  // candidate naming a card account retires the statement's candidates on the
  // bank key that name that account or none, and a decision on a candidate
  // naming none (proposed before the account was resolved) retires only those
  // naming none. So it never retires candidates proposed after the account was
  // resolved, whose own pair it is not counted against either (`priorDecision`
  // below reads the settings' cards' candidates only); and an unresolved twin,
  // never acceptable, does not keep a rejected statement competing.
  const decidedKey = (candidate: Candidate, accountId = candidate.facts.statement.accountId) =>
    JSON.stringify([statementOfCandidate.get(candidate)!, accountId, candidate.bankKey]);
  const decided = new Set(
    candidates
      .filter((candidate) => candidate.status === "rejected" || candidate.status === "withdrawn")
      .flatMap((candidate) =>
        candidate.facts.statement.accountId === null
          ? [decidedKey(candidate)]
          : [decidedKey(candidate), decidedKey(candidate, null)],
      ),
  );
  const statementsOfDebit = new Map<string, Set<string>>();
  for (const candidate of candidates) {
    const statement = statementOfCandidate.get(candidate)!;
    if (
      !currentOf(candidate) ||
      (candidate.status !== "proposed" && candidate.status !== "accepted") ||
      decided.has(decidedKey(candidate))
    )
      continue;
    const set = statementsOfDebit.get(candidate.bankKey) ?? new Set<string>();
    set.add(statement);
    statementsOfDebit.set(candidate.bankKey, set);
  }

  // The settings' cards' statements, newest candidate first (the read's order).
  const byStatement = new Map<string, Candidate[]>();
  for (const candidate of candidates) {
    const card = candidate.facts.statement.accountId;
    if (card === null || !settingsByCard.has(card)) continue;
    const key = statementOfCandidate.get(candidate)!;
    const list = byStatement.get(key) ?? [];
    list.push(candidate);
    byStatement.set(key, list);
  }

  // The login reviews of the bank sources whose references name a scope.
  const scopeSources = new Set<string>();
  for (const list of byStatement.values())
    for (const candidate of list) {
      const { sourceId, sourceAccount } = candidate.facts.bankDebit;
      const reference = bankAccountReference(sourceId, sourceAccount);
      if (!reference.comparable && reference.reason === "reference_without_account_number")
        scopeSources.add(sourceId);
    }
  const reviews = new Map<string, { sourceId: string; references: Set<string> }>();
  if (scopeSources.size > 0)
    for (const row of await sql.all<{
      source_id: string;
      producer_id: string;
      connection_key: string;
      reference: unknown;
    }>(CARD_SETTING_AUTOMATION_REVIEWS_SQL, [JSON.stringify([...scopeSources].sort())])) {
      if (
        !text(row.source_id) ||
        !text(row.producer_id) ||
        !text(row.connection_key) ||
        !text(row.reference)
      )
        throw invalid();
      const key = row.producer_id + "\n" + row.connection_key;
      const found = reviews.get(key) ?? { sourceId: row.source_id, references: new Set<string>() };
      found.references.add(row.reference);
      reviews.set(key, found);
    }

  // What the card provider's statement says about each MyJCB candidate.
  const provider = new Map<string, SettingAutomationPair["providerAccount"]>();
  const stated = [...byStatement.values()]
    .flat()
    .filter(
      (candidate) =>
        candidate.status === "proposed" && candidate.facts.statement.sourceId === "myjcb",
    )
    .map((candidate) => candidate.id);
  if (stated.length > 0)
    for (const row of await sql.all<{ candidate_id: string; outcome: string | null }>(
      CARD_SETTLEMENT_DEBIT_ACCOUNT_SQL,
      [JSON.stringify(stated.sort()), CARD_DEBIT_ACCOUNT_POLICY, CARD_INFORMATION_READER_VERSION],
    ))
      provider.set(
        row.candidate_id,
        row.outcome === "supports"
          ? "supports"
          : row.outcome === "names_other_account"
            ? "names_other_account"
            : "none",
      );

  const cards = new Map<string, SettingAutomationCard>();
  for (const [cardAccountId, settings] of settingsByCard)
    cards.set(cardAccountId, {
      cardAccountId,
      sourceId: null,
      sourceAccount: null,
      liveSettings: settings.filter((setting) => setting.action !== "withdraw").length,
      wouldAcceptProposalIds: [],
      ...zeroCounts(),
    });
  const statements: {
    key: string;
    due: string;
    card: SettingAutomationCard;
    setting: SettingRow;
    assessed: SettingAutomationPair[];
  }[] = [];
  for (const [key, list] of byStatement) {
    const newest = list[0]!;
    const card = cards.get(newest.facts.statement.accountId!)!;
    card.sourceId ??= newest.facts.statement.sourceId;
    card.sourceAccount ??= newest.facts.statement.sourceAccount;
    card.statements += 1;
    if (list.some((candidate) => candidate.status === "accepted")) {
      card.settled += 1;
      continue;
    }
    const due = dueDateOf(newest.facts);
    const setting =
      due === null
        ? undefined
        : settingsByCard
            .get(card.cardAccountId)!
            .find(
              (row) =>
                row.action !== "withdraw" &&
                row.valid_from <= due &&
                (row.valid_to === null || due <= row.valid_to),
            );
    if (setting === undefined) {
      card.notCovered += 1;
      continue;
    }
    // One pair per bank key: its newest current undecided candidate, else its newest undecided one.
    const pairs = new Map<string, Candidate[]>();
    for (const candidate of list) {
      const group = pairs.get(candidate.bankKey) ?? [];
      group.push(candidate);
      pairs.set(candidate.bankKey, group);
    }
    const assessed: SettingAutomationPair[] = [];
    for (const [bankKey, group] of pairs) {
      const open = group.filter((candidate) => candidate.status === "proposed");
      // Every candidate of a pair rejected or withdrawn: the newest stands, blocked by that decision.
      const chosen = open.find(currentOf) ?? open[0] ?? group[0]!;
      // Read by readNeededReadiness: the pair's newest current proposed
      // candidate (a later read when the newest is not current), else its
      // newest proposed one, else its newest one.
      const readiness = chosen.readiness;
      const { sourceId, sourceAccount } = chosen.facts.bankDebit;
      assessed.push({
        proposalId: chosen.id,
        bankKey,
        facts: chosen.facts,
        statementCurrent: flag(readiness?.statement_current ?? null),
        bankCurrent: flag(readiness?.bank_current ?? null),
        ownershipCurrent: flag(readiness?.ownership_current ?? null),
        // The acceptance writer refuses a debit another writer holds (ADR 0054,
        // `claim_available`) as it refuses an allocated one.
        allocationAvailable:
          flag(readiness?.allocation_available ?? null) && flag(readiness?.claim_available ?? null),
        priorDecision: group.some(
          (candidate) => candidate.status === "rejected" || candidate.status === "withdrawn",
        ),
        // Any undecided candidate of the pair whose evidence names another account conflicts.
        providerAccount: open.some(
          (candidate) => provider.get(candidate.id) === "names_other_account",
        )
          ? "names_other_account"
          : (provider.get(chosen.id) ?? "none"),
        // Judged below for the pairs in the setting's bank account only.
        debitIdentityAdmitted: true,
        debitAccountMeans: debitAccountMeaning(sourceId, sourceAccount, reviews),
        otherStatements: [...(statementsOfDebit.get(bankKey) ?? [])].filter(
          (other) => other !== key,
        ).length,
      });
    }
    card.assessed += 1;
    statements.push({ key, due: due!, card, setting, assessed });
  }

  // Whether the acceptance writer admits each in-scope pair's debit row (ADR
  // 0054): the cited rows of every such pair in one read, not one read per
  // pair, so up to the candidate bound stays within D1's queries per invocation.
  const inScope = statements.flatMap(({ setting, assessed }) =>
    assessed.filter((pair) => pair.facts.bankDebit.accountId === setting.bank_account_id),
  );
  const bankRows = new Map<string, BankRow>();
  if (inScope.length > 0)
    for (const row of await sql.all<BankRow & { candidate_id: string }>(
      CARD_SETTLEMENT_BANK_ROWS_SQL,
      [JSON.stringify(inScope.map((pair) => pair.proposalId).sort())],
    ))
      bankRows.set(row.candidate_id, row);
  for (const pair of inScope) {
    const row = bankRows.get(pair.proposalId) ?? null;
    const identity = await cardSettlementDebitIdentity(
      { first: <T>() => Promise.resolve(row as T | null) },
      pair.proposalId,
      pair.facts,
    );
    pair.debitIdentityAdmitted = identity?.admitted === true;
  }

  // A scoped read is complete only for the statements all of whose statement
  // keys it was given: another statement (a competitor reached through a bank
  // key) may have pairs on keys it did not read, so it is counted but never
  // accepted from that read.
  const given = input.statementKeys === undefined ? null : new Set(input.statementKeys);
  const complete = (key: string) =>
    given === null ||
    (byStatement.get(key) ?? []).every((candidate) => given.has(candidate.statementKey));
  for (const { key, due, card, setting, assessed } of statements) {
    const verdict = assessSettingAutomation(
      { settingId: setting.setting_id, bankAccountId: setting.bank_account_id },
      assessed,
    );
    if (verdict.outcome === "would_accept") {
      card.wouldAccept += 1;
      card.wouldAcceptProposalIds.push(verdict.proposalId);
      if (complete(key))
        acceptances.push({
          proposalId: verdict.proposalId,
          settingId: setting.setting_id,
          dueDate: due,
        });
    } else {
      card.blocked += 1;
      for (const code of verdict.blockers) card.blockers[code] += 1;
    }
  }
  review.cards = [...cards.values()].sort((a, b) => (a.cardAccountId < b.cardAccountId ? -1 : 1));
  for (const card of review.cards) {
    card.wouldAcceptProposalIds.sort();
    add(review.totals, card);
  }
  return { ok: true, review, acceptances };
}
