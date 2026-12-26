// Which bank account each credit card is debited from (#1357, ADR 0114,
// docs/card-settlements.md, Debit account per card). One answer per card
// that has a current statement total, a stated debit-account reading or a
// settlement candidate: the owner's live setting covering the latest
// statement's due date (ADR 0139), else the provider-stated account when the
// card provider names one, else the account of the newest accepted
// settlement, else unknown with a closed reason; beside it, the card's
// settings, the evidence on each side and the accounts undecided candidates
// name, which never answer (INV07).
//
// The `カード照合` page (`GET /api/v2/reconciliation/card-debit-accounts`)
// and an agent (`kogane.card-settlements.debit-accounts`) both call
// `reviewCardDebitAccounts` and nothing else, so a page and an agent read one
// answer.
//
// It reads, and nothing else: no lane, table, writer or command uses the
// answer, and it changes no candidate's eligibility.
//
// - The grant decides. `records.read` over the whole store: a card is
//   compared with accounts of any bank, so a grant listed on either axis is
//   refused before anything is read.
// - Bounded. At most `CARD_DEBIT_ACCOUNTS_CARDS_MAX` cards are listed (more
//   are said, `cardsTruncated`). Only the statement read has that bound: the
//   stated side returns, for every card, the evidence rows of at most two
//   readings; the candidate side one row per card, bank account and decision
//   state; cards past the bound are dropped after reading. Those two reads
//   grow with the cards the store holds, not with `maxRows`. The grant's
//   `maxRows` below the card bound is `budget_exceeded`, before any read.
//   At most `CARD_DEBIT_ACCOUNT_SETTINGS_MAX` settings are read; past that
//   none is listed or answers (`settingsTruncated`).
import {
  CARD_DEBIT_ACCOUNT_POLICY,
  CARD_DEBIT_ACCOUNT_REASONS,
  type CardDebitAccountReason,
} from "../../../domain/src/card-debit-account.ts";
import {
  answerCardDebitAccount,
  CARD_DEBIT_ACCOUNT_ANSWER_RULE,
  CARD_DEBIT_ACCOUNT_BASES,
  compareDebitBankAccounts,
  compareMatchedDebitAccounts,
  statedDebitAccount,
  type CardDebitAccountAnswer,
  type CardDebitAccountSetting,
  type DebitBankAccount,
  type MatchedDebitAccount,
  type StatedDebitAccount,
  type StatedReading,
} from "../../../domain/src/card-debit-account-answer.ts";
import {
  settlementDebitDate,
  statementDueDate,
  type StatementDueDateReason,
} from "../../../domain/src/card-settlement.ts";
import type { SourceFactRef } from "../../../domain/src/events.ts";
import { CARD_INFORMATION_READER_VERSION } from "../../../domain/src/myjcb-card-information.ts";
import type { FinancialError } from "../../../domain/src/result.ts";
import type { TemporalValue } from "../../../domain/src/time.ts";
import type { Quantity } from "../../../domain/src/values.ts";
import { CARD_BILL_FACTS_SQL } from "../../../read-model/src/card-bill-facts.ts";
import { cardSettlementOwnershipCtes } from "../../../read-model/src/card-settlement-ownership.ts";
import type { SqlExecutor } from "../../../read-model/src/reader.ts";
import { financialError } from "../errors.ts";
import { type Grant, wholeStoreReadRefusal } from "../grants.ts";
import { readAccountLabels } from "./account-labels.ts";
import { statementTotal, type StatementTotalRow } from "./card-statement-total.ts";
import { pageBeyondBudget } from "./page-budget.ts";

const REQUEST_ID = "card-settlements.debit-accounts";
/** The most cards one answer lists. */
export const CARD_DEBIT_ACCOUNTS_CARDS_MAX = 100;

export {
  type CardDebitAccountSetting,
  type DebitBankAccount,
  type MatchedDebitAccount,
  type StatedReading,
};
/** The most setting revisions (live and withdrawn settings) one answer lists. */
export const CARD_DEBIT_ACCOUNT_SETTINGS_MAX = 500;
/** At most this many bank account references are listed as a setting's choices. */
export const CARD_DEBIT_BANK_REFERENCES_MAX = 500;

/**
 * The card sources whose bills are read. The settlement review reads the
 * statements of the first two only, so a My Digital Connect card has no
 * settlement and its answer is the owner's setting or unknown.
 */
type CardDebitAccountSource = "vpass" | "myjcb" | "mufg-card";
/** Sources with a reader of a provider-stated debit account (ADR 0032). */
const STATED_READER_SOURCES: readonly CardDebitAccountSource[] = ["myjcb"];

export interface CardDebitAccountCard {
  card: {
    sourceId: CardDebitAccountSource;
    sourceAccount: string;
    accountId: string | null;
    /**
     * The account's name by the account list's rule (`readAccountLabels`, ADR
     * 0120); null when the card has no account, or `answersOnly` skipped it.
     */
    label: string | null;
  };
  /**
   * The card's newest current statement total (by period, then due date), so
   * a reader sees how old the answer is beside it; null when the card has
   * none current.
   */
  latestStatement: {
    ref: SourceFactRef;
    period: string | null;
    /** The provider's due date; null when absent or not a civil date. */
    paymentDate: TemporalValue | null;
    /**
     * Why `paymentDate` is null, present exactly then (INV05):
     * `payment_date_absent` or `payment_date_invalid`
     * (`STATEMENT_DUE_DATE_REASONS`).
     */
    paymentDateReason?: StatementDueDateReason;
    /**
     * The provider's total. One that is not exact keeps its status and a
     * closed reason (`stored:<status>`, or `decimal_not_projected` when no
     * decimal-v1 value was recorded), never zero and never dropped (INV05).
     */
    amount: Quantity;
  } | null;
  stated: StatedDebitAccount;
  /** Accepted settlements per bank account, newest debit first. */
  settled: MatchedDebitAccount[];
  /**
   * Undecided candidates per bank account, of statements no accepted
   * settlement covers by statement key or card month (the acceptance
   * guard's reservation), newest debit first. A proposal only: never an
   * answer.
   */
  proposed: MatchedDebitAccount[];
  /**
   * The owner's settings for the card's account (ADR 0139), live and
   * withdrawn, by first due date; empty when the card's account is unknown
   * or has none.
   */
  settings: CardDebitAccountSetting[];
  answer: CardDebitAccountAnswer;
}

export interface CardDebitAccountsReview {
  schemaVersion: "kogane-card-debit-accounts-v2";
  manifest: {
    rule: typeof CARD_DEBIT_ACCOUNT_ANSWER_RULE;
    /** The stated side: the rule policy and reader version its evidence was made under. */
    statedPolicy: typeof CARD_DEBIT_ACCOUNT_POLICY;
    readerVersion: typeof CARD_INFORMATION_READER_VERSION;
    /** The bases an answer rests on, strongest first; undecided candidates are none. */
    bases: typeof CARD_DEBIT_ACCOUNT_BASES;
    cardsMax: number;
    settingsMax: number;
    bankReferencesMax: number;
  };
  /** Cards by source, then source account. */
  items: CardDebitAccountCard[];
  /** True when more cards exist than `cardsMax`. */
  cardsTruncated: boolean;
  /**
   * Settings whose card account no listed card resolves to (a card with no
   * current statement, or one past `cardsMax`), with that account's id, so
   * a setting is never hidden.
   */
  otherSettings: (CardDebitAccountSetting & { cardAccountId: string })[];
  /** True when more settings exist than `settingsMax`; none of them is then listed. */
  settingsTruncated: boolean;
  /**
   * The deposit accounts a setting can name (ADR 0139): resolved deposit
   * entities with their label and CORE source references, by id. A choice
   * list only: the record plan checks the account again, its currency
   * included.
   */
  bankAccounts: CardDebitBankAccount[];
  /** True when more references exist than `bankReferencesMax`; none is then listed. */
  bankAccountsTruncated: boolean;
}

/** A deposit account a setting can name. */
export interface CardDebitBankAccount {
  accountId: string;
  /** Its name by the account list's rule (`readAccountLabels`, ADR 0120). */
  label: string;
  references: DebitBankAccount[];
}

export type CardDebitAccountsOutcome =
  | { ok: true; review: CardDebitAccountsReview }
  | { ok: false; error: FinancialError };

/** A statement row (./card-statement-total.ts) with its due date and period. */
type CardRow = StatementTotalRow & {
  payment_date: string | null;
  period: string | null;
};

/**
 * Each card's newest current statement total (`?1` the card bound plus one),
 * by source and source account, with its resolved account. The card is the
 * statement's source and source account; the ranking is over
 * `CARD_BILL_FACTS_SQL` (packages/read-model/src/card-bill-facts.ts).
 */
export const CARD_DEBIT_ACCOUNT_CARDS_SQL = `WITH latest AS MATERIALIZED (
 SELECT * FROM (SELECT f.*,row_number() OVER(PARTITION BY f.source_id,f.source_account
   ORDER BY f.period IS NULL,f.period DESC,f.payment_date IS NULL,f.payment_date DESC,f.id DESC) AS card_position
  FROM ${CARD_BILL_FACTS_SQL} f)
 WHERE card_position=1 ORDER BY source_id,source_account LIMIT ?1
), observed AS (SELECT id AS observation_id FROM latest),
${cardSettlementOwnershipCtes("balance")}
SELECT latest.*,ownership.account_id,ownership.owner_ref,ownership.evidence_refs_json FROM latest
 LEFT JOIN ownership ON ownership.observation_id=latest.id ORDER BY latest.source_id,latest.source_account`;

interface ReadingRow {
  reading_id: number;
  source_id: string;
  card_source_account: string;
  observed_at: string;
  reader_version: string;
  evidence_id: number;
  outcome: string;
  reason: string | null;
  proposal_json: string | null;
}

/**
 * The stated side (`?1` the rule policy, `?2` the reader version): the
 * current `card_settlement_debit_account_evidence` row under the policy for
 * each candidate and reading (the sweep appends a row whenever the outcome
 * changes, so only the newest one per candidate, reading and policy counts),
 * whose cited `card_debit_account_statement` reading was made under the reader version,
 * for at most two readings per card: the newest one with evidence, and the
 * newest one whose rows name exactly one account. Readings are ordered by
 * the page's capture time, then id. The evidence is reached by a scan of its
 * table (one row per candidate and changed outcome), each reading by key, and
 * a newer row for the same candidate, reading and policy by the
 * `(candidate_id,statement_id,policy,id)` index.
 */
export const CARD_DEBIT_ACCOUNT_READINGS_SQL = `WITH cited AS MATERIALIZED (
 SELECT s.id AS reading_id,s.source_id,s.card_source_account,s.observed_at,s.reader_version,
  e.id AS evidence_id,e.outcome,e.reason,e.proposal_json,
  CASE WHEN e.outcome<>'not_proposed' THEN json_extract(e.proposal_json,'$.bankSourceId')||char(10)||json_extract(e.proposal_json,'$.bankSourceAccount') END AS named
 FROM card_settlement_debit_account_evidence e
 JOIN card_debit_account_statement s ON s.id=e.statement_id AND s.reader_version=?2
 WHERE e.policy=?1 AND NOT EXISTS (SELECT 1 FROM card_settlement_debit_account_evidence n
  WHERE n.candidate_id=e.candidate_id AND n.statement_id=e.statement_id AND n.policy=e.policy AND n.id>e.id)
), readings AS (
 SELECT reading_id,card_source_account,observed_at,count(DISTINCT named) AS named_accounts
 FROM cited GROUP BY reading_id,card_source_account,observed_at
), ranked AS (
 SELECT reading_id,named_accounts,
  row_number() OVER(PARTITION BY card_source_account ORDER BY observed_at DESC,reading_id DESC) AS latest_position,
  row_number() OVER(PARTITION BY card_source_account,named_accounts=1 ORDER BY observed_at DESC,reading_id DESC) AS named_position
 FROM readings
)
SELECT cited.reading_id,cited.source_id,cited.card_source_account,cited.observed_at,cited.reader_version,
 cited.evidence_id,cited.outcome,cited.reason,cited.proposal_json
FROM ranked JOIN cited ON cited.reading_id=ranked.reading_id
WHERE ranked.latest_position=1 OR (ranked.named_accounts=1 AND ranked.named_position=1)
ORDER BY cited.card_source_account,cited.reading_id,cited.evidence_id`;

interface CandidateRow {
  status: string;
  card_source_id: string | null;
  card_source_account: string | null;
  bank_source_id: string | null;
  bank_source_account: string | null;
  statements: number;
  latest_key: string;
  latest_period: string | null;
}

/**
 * The candidate side: per card, bank account and decision state, the
 * candidates whose latest decision is `accepted`, and those still `proposed`
 * whose statement no accepted candidate covers: how many distinct statements
 * they cover, and the one with the latest debit date (then the greatest id),
 * as `<debit date>\n<id>` with its period. SQLite takes a bare column from the
 * row of the one `max()` aggregate. Every candidate is read once, its latest
 * decision by key.
 *
 * A statement is covered as the acceptance guard reserves it
 * (`card_settlement_readiness.allocation_available`, migration 0044): an
 * accepted candidate with the same `statement_key`, or with the same
 * `$.statement.sourceId`, `$.statement.accountId` and `$.statement.period`,
 * compared with `=` as the guard compares them, so a fact that is null on
 * either side reserves nothing beyond its key. One card month read through
 * two producers, namespaces or card ordinals has two statement keys; once
 * one of them is accepted, a candidate on the other can never be accepted,
 * and is not listed as `proposed`. The covered months are read once
 * (`settled_month`) and probed per proposed candidate.
 */
export const CARD_DEBIT_ACCOUNT_CANDIDATES_SQL = `WITH live AS MATERIALIZED (
 SELECT r.id,r.status,r.statement_key,
  json_extract(r.facts_json,'$.statement.sourceId') AS card_source_id,
  json_extract(r.facts_json,'$.statement.sourceAccount') AS card_source_account,
  json_extract(r.facts_json,'$.statement.accountId') AS card_account_id,
  json_extract(r.facts_json,'$.statement.period') AS period,
  json_extract(r.facts_json,'$.bankDebit.sourceId') AS bank_source_id,
  json_extract(r.facts_json,'$.bankDebit.sourceAccount') AS bank_source_account,
  CASE WHEN json_extract(r.facts_json,'$.bankDebit.occurred.kind')='local-date'
   THEN json_extract(r.facts_json,'$.bankDebit.occurred.value') END AS debit_date
 FROM card_settlement_reviews r WHERE r.status IN ('accepted','proposed')
), settled AS (SELECT DISTINCT statement_key FROM live WHERE status='accepted'),
settled_month AS MATERIALIZED (SELECT DISTINCT card_source_id,card_account_id,period FROM live
 WHERE status='accepted' AND card_source_id IS NOT NULL AND card_account_id IS NOT NULL AND period IS NOT NULL)
SELECT status,card_source_id,card_source_account,bank_source_id,bank_source_account,
 count(DISTINCT statement_key) AS statements,
 max(coalesce(debit_date,'')||char(10)||id) AS latest_key,period AS latest_period
FROM live WHERE status='accepted' OR (statement_key NOT IN (SELECT statement_key FROM settled)
 AND NOT EXISTS(SELECT 1 FROM settled_month m WHERE m.card_source_id=live.card_source_id
  AND m.card_account_id=live.card_account_id AND m.period=live.period))
GROUP BY status,card_source_id,card_source_account,bank_source_id,bank_source_account
ORDER BY card_source_id,card_source_account,status,bank_source_id,bank_source_account`;

interface SettingRow {
  setting_id: string;
  revision: number;
  action: string;
  card_account_id: string;
  bank_account_id: string;
  valid_from: string;
  valid_to: string | null;
  decision_revision_id: string;
  recorded_at: string;
  changed_at: string;
}

/**
 * Every setting's newest revision (ADR 0139, CORE 0126), `?1` the bound plus
 * one. On demand only, bounded: a setting is written by hand, a few per card.
 */
export const CARD_DEBIT_ACCOUNT_SETTINGS_SQL = `SELECT h.setting_id,h.revision,h.action,h.card_account_id,
 h.bank_account_id,h.valid_from,h.valid_to,h.decision_revision_id,h.created_at AS changed_at,
 (SELECT r.created_at FROM card_debit_account_settings r WHERE r.setting_id=h.setting_id AND r.revision=1) AS recorded_at
FROM card_debit_account_settings h
WHERE NOT EXISTS(SELECT 1 FROM card_debit_account_settings n WHERE n.setting_id=h.setting_id AND n.revision>h.revision)
ORDER BY h.card_account_id,h.valid_from,h.setting_id LIMIT ?1`;

/**
 * The CORE source references of the bank accounts (`?1`, a JSON array of
 * account ids): one row per account, source and reference, through each
 * reference's current mapping.
 */
export const CARD_DEBIT_ACCOUNT_SETTING_BANKS_SQL = `SELECT DISTINCT m.account_id,sa.source_id,
 json_extract(sa.reference_json,'$[0]') AS reference
FROM current_account_mappings m JOIN source_accounts sa ON sa.id=m.source_account_id
WHERE m.account_id IN (SELECT value FROM json_each(?1)) AND json_array_length(sa.reference_json)=1
ORDER BY m.account_id,sa.source_id,reference`;

/**
 * The references of every resolved deposit account (`?1` the bound plus
 * one), through each reference's current mapping: the choices of a setting's
 * bank account. On demand only; `accounts` holds a few hundred entities.
 */
export const CARD_DEBIT_BANK_ACCOUNTS_SQL = `SELECT a.id AS account_id,a.label,sa.source_id,
 json_extract(sa.reference_json,'$[0]') AS reference
FROM accounts a JOIN current_account_mappings m ON m.account_id=a.id
JOIN source_accounts sa ON sa.id=m.source_account_id
WHERE a.role='deposit' AND a.status IN ('identified','provider-local')
 AND json_array_length(sa.reference_json)=1
GROUP BY a.id,sa.source_id,reference
ORDER BY a.id,sa.source_id,reference LIMIT ?1`;

const invalid = () => new Error("card_debit_accounts_row_invalid");
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const cardSource = (value: unknown): value is CardDebitAccountSource =>
  value === "vpass" || value === "myjcb" || value === "mufg-card";
const reasonCode = (value: unknown): value is CardDebitAccountReason =>
  (CARD_DEBIT_ACCOUNT_REASONS as readonly unknown[]).includes(value);
const cardKey = (sourceId: string, sourceAccount: string) => sourceId + "\n" + sourceAccount;

/**
 * The statement's total (./card-statement-total.ts). A row CORE 0024's CHECK
 * refuses to store fails the read.
 */
function totalOf(row: CardRow): Quantity {
  const total = statementTotal(row);
  if (total === null) throw invalid();
  return total;
}

/** The account a `supports` or `names_other_account` row's proposal names. */
function namedAccount(json: string | null): { account: DebitBankAccount; digits: number } {
  if (json === null) throw invalid();
  let proposal: unknown;
  try {
    proposal = JSON.parse(json);
  } catch {
    throw invalid();
  }
  if (proposal === null || typeof proposal !== "object") throw invalid();
  const { bankSourceId, bankSourceAccount, visibleDigitCount } = proposal as Record<
    string,
    unknown
  >;
  if (
    !text(bankSourceId) ||
    !text(bankSourceAccount) ||
    typeof visibleDigitCount !== "number" ||
    !Number.isSafeInteger(visibleDigitCount) ||
    visibleDigitCount < 1
  )
    throw invalid();
  return { account: { bankSourceId, bankSourceAccount }, digits: visibleDigitCount };
}

/** One card's readings from its evidence rows. A malformed row fails the read. */
function readingsOf(rows: readonly ReadingRow[]): StatedReading[] {
  const byId = new Map<number, ReadingRow[]>();
  for (const row of rows) {
    const group = byId.get(row.reading_id);
    if (group) group.push(row);
    else byId.set(row.reading_id, [row]);
  }
  return [...byId.values()].map((group) => {
    const first = group[0]!;
    if (!text(first.observed_at) || !text(first.reader_version)) throw invalid();
    const accounts = new Map<string, DebitBankAccount>();
    const reasons = new Set<CardDebitAccountReason>();
    let digits: number | null = null;
    for (const row of group) {
      if (row.outcome === "not_proposed") {
        if (!reasonCode(row.reason) || row.proposal_json !== null) throw invalid();
        reasons.add(row.reason);
        continue;
      }
      if (row.outcome !== "supports" && row.outcome !== "names_other_account") throw invalid();
      if (row.reason !== null) throw invalid();
      const named = namedAccount(row.proposal_json);
      // One reading shows one number of leading digits, whatever it is compared with.
      if (digits !== null && digits !== named.digits) throw invalid();
      digits = named.digits;
      accounts.set(
        cardKey(named.account.bankSourceId, named.account.bankSourceAccount),
        named.account,
      );
    }
    return {
      readingRef: {
        kind: "typed-claim",
        id: `card_debit_account_statement:${first.reading_id}`,
        revision: `reader:${first.reader_version}`,
      },
      observedAt: first.observed_at,
      accounts: [...accounts.values()].sort(compareDebitBankAccounts),
      visibleDigitCount: digits,
      reasons: CARD_DEBIT_ACCOUNT_REASONS.filter((reason) => reasons.has(reason)),
    };
  });
}

/** One candidate group as the domain reads it. A malformed row fails the read. */
function matchedOf(row: CandidateRow): MatchedDebitAccount {
  if (
    !text(row.bank_source_id) ||
    !text(row.bank_source_account) ||
    !Number.isSafeInteger(row.statements) ||
    row.statements < 1 ||
    typeof row.latest_key !== "string"
  )
    throw invalid();
  const split = row.latest_key.indexOf("\n");
  const proposalId = row.latest_key.slice(split + 1);
  if (split < 0 || !text(proposalId)) throw invalid();
  // The read's `debit_date` is null unless `bankDebit.occurred` is a
  // `local-date`, and `max()` joins null as empty text: either way the stored
  // date is not a civil local date (`debit_date_invalid`).
  return {
    bankSourceId: row.bank_source_id,
    bankSourceAccount: row.bank_source_account,
    statements: row.statements,
    latest: {
      proposalId,
      ...settlementDebitDate(row.latest_key.slice(0, split) || null),
      period: typeof row.latest_period === "string" ? row.latest_period : null,
    },
  };
}

/** One setting's newest revision as the domain reads it. A malformed row fails the read. */
function settingOf(
  row: SettingRow,
  accounts: readonly DebitBankAccount[],
): CardDebitAccountSetting {
  if (
    !text(row.setting_id) ||
    !text(row.card_account_id) ||
    !Number.isSafeInteger(row.revision) ||
    row.revision < 1 ||
    !["record", "end", "withdraw"].includes(row.action) ||
    !text(row.bank_account_id) ||
    !text(row.valid_from) ||
    !(row.valid_to === null || text(row.valid_to)) ||
    !text(row.decision_revision_id) ||
    !text(row.recorded_at) ||
    !text(row.changed_at)
  )
    throw invalid();
  return {
    settingId: row.setting_id,
    revision: row.revision,
    status: row.action === "withdraw" ? "withdrawn" : "live",
    bankAccountId: row.bank_account_id,
    accounts: [...accounts].sort(compareDebitBankAccounts),
    validFrom: row.valid_from,
    validTo: row.valid_to,
    decisionRevisionId: row.decision_revision_id,
    recordedAt: row.recorded_at,
    changedAt: row.changed_at,
  };
}

interface CardEntry {
  sourceId: CardDebitAccountSource;
  sourceAccount: string;
  statement: CardRow | null;
  readings: ReadingRow[];
  settled: MatchedDebitAccount[];
  proposed: MatchedDebitAccount[];
}

/**
 * Which bank account each card is debited from, for whoever the grant
 * allows. Reads only.
 */
export async function reviewCardDebitAccounts(input: {
  grant: Grant;
  sql: SqlExecutor;
  /**
   * True skips what only the full review shows, the bank choices
   * (`bankAccounts` empty, not truncated) and the card labels (null), for a
   * caller that only uses the answers (the upcoming-bills view, which names
   * the accounts it shows itself).
   */
  answersOnly?: boolean;
}): Promise<CardDebitAccountsOutcome> {
  const { grant, sql, answersOnly = false } = input;
  const refused = wholeStoreReadRefusal(grant, "records.read", REQUEST_ID);
  if (refused) return { ok: false, error: refused };
  if (pageBeyondBudget(0, CARD_DEBIT_ACCOUNTS_CARDS_MAX, grant))
    return {
      ok: false,
      error: financialError("budget_exceeded", REQUEST_ID, [
        `budget:maxRows=${String(grant.budget.maxRows)}`,
      ]),
    };
  const cards = new Map<string, CardEntry>();
  const entry = (sourceId: CardDebitAccountSource, sourceAccount: string): CardEntry => {
    const key = cardKey(sourceId, sourceAccount);
    let found = cards.get(key);
    if (!found) {
      found = { sourceId, sourceAccount, statement: null, readings: [], settled: [], proposed: [] };
      cards.set(key, found);
    }
    return found;
  };
  const statements = await sql.all<CardRow>(CARD_DEBIT_ACCOUNT_CARDS_SQL, [
    CARD_DEBIT_ACCOUNTS_CARDS_MAX + 1,
  ]);
  for (const row of statements) {
    if (!cardSource(row.source_id) || !text(row.source_account)) throw invalid();
    entry(row.source_id, row.source_account).statement = row;
  }
  for (const row of await sql.all<ReadingRow>(CARD_DEBIT_ACCOUNT_READINGS_SQL, [
    CARD_DEBIT_ACCOUNT_POLICY,
    CARD_INFORMATION_READER_VERSION,
  ])) {
    if (!cardSource(row.source_id) || !text(row.card_source_account)) throw invalid();
    entry(row.source_id, row.card_source_account).readings.push(row);
  }
  for (const row of await sql.all<CandidateRow>(CARD_DEBIT_ACCOUNT_CANDIDATES_SQL, [])) {
    if (!cardSource(row.card_source_id) || !text(row.card_source_account)) throw invalid();
    const card = entry(row.card_source_id, row.card_source_account);
    if (row.status === "accepted") card.settled.push(matchedOf(row));
    else if (row.status === "proposed") card.proposed.push(matchedOf(row));
    else throw invalid();
  }
  const settingRows = await sql.all<SettingRow>(CARD_DEBIT_ACCOUNT_SETTINGS_SQL, [
    CARD_DEBIT_ACCOUNT_SETTINGS_MAX + 1,
  ]);
  const settingsTruncated = settingRows.length > CARD_DEBIT_ACCOUNT_SETTINGS_MAX;
  const settingsByCard = new Map<string, CardDebitAccountSetting[]>();
  if (!settingsTruncated && settingRows.length > 0) {
    const banks = new Map<string, DebitBankAccount[]>();
    for (const row of await sql.all<{ account_id: string; source_id: string; reference: unknown }>(
      CARD_DEBIT_ACCOUNT_SETTING_BANKS_SQL,
      [JSON.stringify([...new Set(settingRows.map((row) => row.bank_account_id))].sort())],
    )) {
      if (!text(row.account_id) || !text(row.source_id) || !text(row.reference)) throw invalid();
      const list = banks.get(row.account_id) ?? [];
      list.push({ bankSourceId: row.source_id, bankSourceAccount: row.reference });
      banks.set(row.account_id, list);
    }
    for (const row of settingRows) {
      const setting = settingOf(row, banks.get(row.bank_account_id) ?? []);
      const list = settingsByCard.get(row.card_account_id) ?? [];
      list.push(setting);
      settingsByCard.set(row.card_account_id, list);
    }
  }
  // The statement read is complete only up to its last card when it was cut,
  // so a card after that one is not listed: its newest statement is unknown.
  const cut =
    statements.length > CARD_DEBIT_ACCOUNTS_CARDS_MAX
      ? cardKey(
          statements[CARD_DEBIT_ACCOUNTS_CARDS_MAX - 1]!.source_id,
          statements[CARD_DEBIT_ACCOUNTS_CARDS_MAX - 1]!.source_account,
        )
      : null;
  const sorted = [...cards.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, card]) => card);
  const listed = sorted
    .filter((card) => cut === null || cardKey(card.sourceId, card.sourceAccount) <= cut)
    .slice(0, CARD_DEBIT_ACCOUNTS_CARDS_MAX);
  const items = listed.map((card): CardDebitAccountCard => {
    const settled = [...card.settled].sort(compareMatchedDebitAccounts);
    const proposed = [...card.proposed].sort(compareMatchedDebitAccounts);
    const stated = statedDebitAccount(
      STATED_READER_SOURCES.includes(card.sourceId),
      readingsOf(card.readings),
    );
    const row = card.statement;
    const due = row === null ? null : statementDueDate(row.payment_date);
    const accountId = row?.account_id ?? null;
    const settings = accountId === null ? [] : (settingsByCard.get(accountId) ?? []);
    return {
      card: {
        sourceId: card.sourceId,
        sourceAccount: card.sourceAccount,
        accountId,
        label: null,
      },
      latestStatement:
        row === null || due === null
          ? null
          : {
              ref: {
                kind: "balance" as const,
                id: "balance:" + row.id,
                revision: "parse_run:" + row.parse_run_id,
              },
              period: row.period ?? null,
              ...(due.paymentDate === null
                ? { paymentDate: null, paymentDateReason: due.paymentDateReason }
                : {
                    paymentDate: {
                      kind: "local-date" as const,
                      value: due.paymentDate,
                      zone: "Asia/Tokyo",
                      basis: "provider" as const,
                    },
                  }),
              amount: totalOf(row),
            },
      stated,
      settled,
      proposed,
      settings,
      answer: answerCardDebitAccount(stated, settled, proposed, settings, due?.paymentDate ?? null),
    };
  });
  const answered = new Set(
    items.flatMap((item) => (item.card.accountId === null ? [] : [item.card.accountId])),
  );
  const bankRows = answersOnly
    ? []
    : await sql.all<{
        account_id: unknown;
        label: unknown;
        source_id: unknown;
        reference: unknown;
      }>(CARD_DEBIT_BANK_ACCOUNTS_SQL, [CARD_DEBIT_BANK_REFERENCES_MAX + 1]);
  const bankAccountsTruncated = bankRows.length > CARD_DEBIT_BANK_REFERENCES_MAX;
  const bankAccounts: CardDebitBankAccount[] = [];
  if (!bankAccountsTruncated)
    for (const row of bankRows) {
      if (
        !text(row.account_id) ||
        typeof row.label !== "string" ||
        !text(row.source_id) ||
        !text(row.reference)
      )
        throw invalid();
      const reference = { bankSourceId: row.source_id, bankSourceAccount: row.reference };
      const last = bankAccounts.at(-1);
      if (last?.accountId === row.account_id) last.references.push(reference);
      else
        bankAccounts.push({ accountId: row.account_id, label: row.label, references: [reference] });
    }
  if (!answersOnly) {
    const labels = await readAccountLabels(sql, [
      ...answered,
      ...bankAccounts.map((bank) => bank.accountId),
    ]);
    for (const { card } of items)
      card.label = card.accountId === null ? null : (labels.get(card.accountId) ?? null);
    for (const bank of bankAccounts) bank.label = labels.get(bank.accountId) ?? bank.label;
  }
  const otherSettings = [...settingsByCard.entries()]
    .filter(([cardAccountId]) => !answered.has(cardAccountId))
    .flatMap(([cardAccountId, settings]) =>
      settings.map((setting) => ({ ...setting, cardAccountId })),
    );
  return {
    ok: true,
    review: {
      schemaVersion: "kogane-card-debit-accounts-v2",
      manifest: {
        rule: CARD_DEBIT_ACCOUNT_ANSWER_RULE,
        statedPolicy: CARD_DEBIT_ACCOUNT_POLICY,
        readerVersion: CARD_INFORMATION_READER_VERSION,
        bases: CARD_DEBIT_ACCOUNT_BASES,
        cardsMax: CARD_DEBIT_ACCOUNTS_CARDS_MAX,
        settingsMax: CARD_DEBIT_ACCOUNT_SETTINGS_MAX,
        bankReferencesMax: CARD_DEBIT_BANK_REFERENCES_MAX,
      },
      items,
      cardsTruncated: listed.length < sorted.length,
      otherSettings,
      settingsTruncated,
      bankAccounts,
      bankAccountsTruncated,
    },
  };
}
