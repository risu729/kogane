// What waits for the owner's decision (issue #1414, gap G9 of
// docs/plans/2026-11-mcp-everyday-questions.md, ADR 0126): one compact line
// per kind of open proposal, each with how many there are, the first few ids,
// the oldest proposal time where one is recorded, and the page and tool that
// handle it. The ホーム page (`GET /api/v2/decisions/pending`) and an agent
// (`kogane.decisions.pending`) both call `readPendingDecisions` and nothing
// else, so a page and an agent read one answer (ADR 0081 point 2).
//
// It reads, and nothing else. It decides nothing, proposes nothing and
// changes no state (INV07): every line points at the read that shows the
// items and at the path that decides them.
//
// - The grant decides. `records.read` over the whole store, as the candidate
//   reads it counts: a narrowed grant is refused before anything is read.
//   Each line also needs the capability its own read tool needs
//   (`PENDING_DECISION_CAPABILITIES`, the catalogue's capability for the
//   handler's tool), so the summary shows no id the grant could not read
//   through that tool: the survey line needs `schedules.read` and counts only
//   the grant's `scheduleSources`, as the survey read does; the plans line
//   needs `interpretation.propose`, as `kogane.command.simulate` does.
// - Each line counts its own list's items. The account and instrument lines
//   run their reviews' own bounded reads and view filters
//   (`accountCandidateView`, `instrumentCandidateView`); the others are the
//   SQL below, each reaching rows by key or by one bounded index range, and
//   the card settlement lines one pass over the candidates, as the カード照合
//   list's statement page makes (docs/card-settlements.md, Cost).
// - Bounded. A line whose own read is refused past its bounds says so
//   (`unavailable`, `budget_exceeded`); the other lines still answer. The
//   index-range lines count at most `PENDING_DECISIONS_COUNT_BOUND` rows and
//   say when more exist (`complete: false`). At most
//   `PENDING_DECISIONS_IDS_SHOWN` ids and `PENDING_DECISIONS_ID_BYTES` bytes
//   of ids per line, so the answer stays under `PENDING_DECISIONS_MAX_BYTES`.
// - A busy store costs one line, not the answer. A line whose read D1
//   refuses as overloaded is `unavailable` with `store_overloaded`; the other
//   lines still answer. The instrument lines' read walks every current
//   identity observation (seconds, millions of rows on production), enough
//   on its own to trip D1's ten-second resource limit, so it runs last: the
//   light reads never run in the window it opens (ADR 0126 amendment
//   2026-12-12).
import type { FinancialError } from "../../../domain/src/result.ts";
import {
  PENDING_DECISION_HANDLERS,
  PENDING_DECISIONS_COUNT_BOUND,
  PENDING_DECISIONS_ID_BYTES,
  PENDING_DECISIONS_IDS_SHOWN,
  PENDING_DECISIONS_MAX_BYTES,
  PENDING_DECISIONS_NOT_COVERED,
  type PendingDecisionKind,
  type PendingDecisionLine,
  type PendingDecisions,
  type PendingDecisionUnavailable,
} from "../../../domain/src/pending-decisions.ts";
import { AccountCandidateLimitError } from "../../../domain/src/account-candidates.ts";
import type { SqlExecutor } from "../../../read-model/src/reader.ts";
import { errorKind } from "../../../collection/src/error-kind.ts";
import { type AgentCapability, type Grant, grantAllows, wholeStoreReadRefusal } from "../grants.ts";
import { accountCandidateView, queryAccountCandidates } from "./account-candidates.ts";
import { CARD_SETTLEMENT_REVIEWS_OF_SQL } from "./card-settlements.ts";
import {
  boundedInstrumentResolution,
  instrumentCandidateView,
} from "./instrument-candidates-review.ts";

export {
  PENDING_DECISIONS_COUNT_BOUND,
  PENDING_DECISIONS_ID_BYTES,
  PENDING_DECISIONS_IDS_SHOWN,
  PENDING_DECISIONS_MAX_BYTES,
};

const REQUEST_ID = "decisions.pending";

/**
 * The capability each line's own read tool needs: the catalogue capability
 * of `PENDING_DECISION_HANDLERS[kind].tool` (a test holds the two equal). A
 * grant without it gets the line `unavailable` with `unauthorized`, and its
 * store is not read for that line.
 */
export const PENDING_DECISION_CAPABILITIES: Record<PendingDecisionKind, AgentCapability> = {
  "card-settlement.statement": "records.read",
  "card-ownership.account": "records.read",
  "account-candidate.open": "records.read",
  "account-candidate.held": "records.read",
  "instrument-candidate.open": "records.read",
  "instrument-candidate.held": "records.read",
  "pending-posted.link": "records.read",
  "maintenance-survey.proposal": "schedules.read",
  "change-plan.open": "interpretation.propose",
};

/** How long a plan may live (plan.ts `PLAN_TTL_SECONDS_MAX`): older plans are expired. */
const PLAN_LIFETIME_MAX_MS = 24 * 60 * 60 * 1000;

export type PendingDecisionsOutcome =
  | { ok: true; answer: PendingDecisions }
  | { ok: false; error: FinancialError };

/** What this deployment serves: a line whose page and tool are absent is `not_served`. */
export interface PendingDecisionsServed {
  /** The カード照合 views (`cardSettlementsAvailable`). */
  cardSettlements: boolean;
  /** Card purchase recognition (`cardPurchasesAvailable`). */
  cardPurchases: boolean;
  /** The schedule settings routes (`SCHEDULES_ENABLED`). */
  schedules: boolean;
  /** The change lifecycle routes (`COMMANDS_ENABLED`). */
  commands: boolean;
}

/**
 * One waiting row of a SQL line: an id, its time and the line's count and
 * oldest time; `scanned` the rows a grouped line read, when it counts groups
 * of them.
 */
interface WaitingRow {
  id: string;
  total: number;
  oldest: string | null;
  scanned?: number;
}

/**
 * The candidates no decision names (migration 0044 allows no other way to be
 * proposed), each with its statement; the statements among them with no live
 * acceptance (their newest decision `accepted`, by the decision key), and
 * none of `excluded` (a JSON array of statement keys, or NULL). One pass over
 * the candidates, each decision by `(proposal_id, revision)`, and each
 * statement's candidates by `card_settlement_candidates_statement`.
 */
const waitingStatementsCtes = (excluded: string): string => `undecided AS MATERIALIZED (
 SELECT c.id,c.statement_key,c.created_at FROM card_settlement_candidates c
 WHERE NOT EXISTS(SELECT 1 FROM card_settlement_decisions d WHERE d.proposal_id=c.id)
), undecided_statements AS MATERIALIZED (
 SELECT statement_key,min(created_at) AS oldest FROM undecided GROUP BY statement_key
), waiting_statements AS MATERIALIZED (
 SELECT s.statement_key,s.oldest FROM undecided_statements s
 WHERE NOT EXISTS(SELECT 1 FROM card_settlement_candidates a WHERE a.statement_key=s.statement_key
  AND (SELECT d.status FROM card_settlement_decisions d WHERE d.proposal_id=a.id
   ORDER BY d.revision DESC LIMIT 1)='accepted')
  AND s.statement_key NOT IN (SELECT value FROM json_each(coalesce(${excluded},'[]')))
)`;

/**
 * A candidate's bank debit by its provider identity: the bank key's source,
 * account and provider row id (`json_array(source, producer, namespace,
 * source_account, external_id)`), so a capture of the same debit through
 * another producer or namespace is the same debit; a key that is not such an
 * array is compared whole.
 */
const debitOf = (alias: string): string =>
  `CASE WHEN json_valid(${alias}.bank_key) AND json_type(${alias}.bank_key)='array'
  THEN json_array(json_extract(${alias}.bank_key,'$[0]'),json_extract(${alias}.bank_key,'$[3]'),json_extract(${alias}.bank_key,'$[4]'))
  ELSE ${alias}.bank_key END`;

/**
 * `card-settlement.statement`, read whole: each statement with an undecided
 * candidate and no live acceptance, with its newest undecided candidate
 * (`id`, the statement's lead), the oldest undecided candidate's time, the
 * card month the lead states (`month`: its statement's source, resolved
 * account and period, when all three are stated; one month can have two
 * statement keys, read through two producers or namespaces), and `twin`: the
 * newest accepted candidate of another statement key of that month whose
 * statement total and due date equal the lead's and that holds the lead's own
 * bank debit (`debitOf`; found by `card_settlement_candidates_statement_period`).
 * Total and due date are compared as stored JSON text, so the same value
 * written otherwise, or a missing one, is no twin: the statement stays
 * counted. The acceptance
 * guard refuses such a lead (`allocation_already_used`, docs/card-settlements.md);
 * `readPendingDecisions` leaves the statement out when its twin is still
 * current. The rows are few: one per waiting statement.
 */
export const PENDING_CARD_SETTLEMENTS_SQL = `WITH ${waitingStatementsCtes("NULL")}, leads AS MATERIALIZED (
 SELECT id,statement_key,created_at FROM (
  SELECT u.id,u.statement_key,u.created_at,row_number() OVER (PARTITION BY u.statement_key ORDER BY u.created_at DESC,u.id DESC) AS position
  FROM undecided u JOIN waiting_statements w ON w.statement_key=u.statement_key
 ) WHERE position=1
), described AS MATERIALIZED (
 SELECT lead_row.id,lead_row.statement_key,lead_row.created_at,w.oldest,${debitOf("c")} AS debit,
  json_extract(c.facts_json,'$.statement.sourceId') AS source_id,
  json_extract(c.facts_json,'$.statement.accountId') AS account_id,
  json_extract(c.facts_json,'$.statement.period') AS period,
  json_extract(c.facts_json,'$.statement.amount') AS amount,
  json_extract(c.facts_json,'$.statement.paymentDate') AS payment_date
 FROM leads lead_row JOIN waiting_statements w ON w.statement_key=lead_row.statement_key
 JOIN card_settlement_candidates c ON c.id=lead_row.id
)
SELECT described_row.id,described_row.statement_key,described_row.created_at,described_row.oldest,
 CASE WHEN typeof(described_row.source_id)='text' AND typeof(described_row.account_id)='text' AND typeof(described_row.period)='text'
  THEN json_array(described_row.source_id,described_row.account_id,described_row.period) END AS month,
 (SELECT a.id FROM card_settlement_candidates a
  WHERE a.statement_key<>described_row.statement_key AND ${debitOf("a")}=described_row.debit
  AND json_extract(a.facts_json,'$.statement.sourceId')=described_row.source_id
  AND json_extract(a.facts_json,'$.statement.accountId')=described_row.account_id
  AND json_extract(a.facts_json,'$.statement.period')=described_row.period
  AND json_extract(a.facts_json,'$.statement.amount')=described_row.amount
  AND json_extract(a.facts_json,'$.statement.paymentDate')=described_row.payment_date
  AND (SELECT x.status FROM card_settlement_decisions x WHERE x.proposal_id=a.id ORDER BY x.revision DESC LIMIT 1)='accepted'
  ORDER BY a.created_at DESC,a.id DESC LIMIT 1) AS twin
FROM described described_row ORDER BY described_row.created_at DESC,described_row.id DESC`;

/**
 * `card-ownership.account`: each account an undecided candidate of a
 * waiting statement resolved (the card's for `liable_party`, the bank's for
 * `beneficial_owner`; an account id the facts state as text, as a valid
 * candidate's facts do) that holds no current accepted ownership claim in that
 * role: an accepted relation whose decision is live and that no later
 * decision of the same owner, through either alias of the account, replaced
 * (as the ownership review reads claims, card-ownership.ts). Claims are found
 * by `entity_relations_from (kind, from_ref)`. Its id is the newest undecided
 * candidate naming it, whose ownership review shows the account; ids repeat
 * no candidate. `?1` the ids shown, `?2` the statement keys the settlement
 * line left out for a current twin (a JSON array).
 */
export const PENDING_CARD_OWNERSHIP_SQL = `WITH ${waitingStatementsCtes("?2")}, sides AS MATERIALIZED (
 SELECT 'liable_party' AS role,json_extract(c.facts_json,'$.statement.accountId') AS account_id,u.id,u.created_at
 FROM undecided u JOIN waiting_statements w ON w.statement_key=u.statement_key JOIN card_settlement_candidates c ON c.id=u.id
 UNION ALL
 SELECT 'beneficial_owner',json_extract(c.facts_json,'$.bankDebit.accountId'),u.id,u.created_at
 FROM undecided u JOIN waiting_statements w ON w.statement_key=u.statement_key JOIN card_settlement_candidates c ON c.id=u.id
), owned AS MATERIALIZED (
 SELECT DISTINCT a.role,a.account_id FROM (SELECT DISTINCT role,account_id FROM sides WHERE typeof(account_id)='text') a
 WHERE EXISTS(SELECT 1 FROM entity_relations r JOIN decision_revisions d ON d.id=r.decision_revision_id AND d.superseded_by IS NULL
  WHERE r.kind=a.role AND r.from_ref IN(a.account_id,'account:'||a.account_id) AND r.status='accepted'
  AND NOT EXISTS(SELECT 1 FROM entity_relations n WHERE n.kind=r.kind AND n.from_ref IN(a.account_id,'account:'||a.account_id)
   AND n.to_ref=r.to_ref AND n.rowid>r.rowid AND n.status<>'proposed'))
), waiting AS MATERIALIZED (
 SELECT s.role,s.account_id,min(s.created_at) AS oldest FROM sides s
 WHERE typeof(s.account_id)='text' AND NOT EXISTS(SELECT 1 FROM owned o WHERE o.role=s.role AND o.account_id=s.account_id)
 GROUP BY s.role,s.account_id
), ranked AS MATERIALIZED (
 SELECT s.id,s.created_at,row_number() OVER (PARTITION BY s.role,s.account_id ORDER BY s.created_at DESC,s.id DESC) AS position
 FROM sides s JOIN waiting w ON w.role=s.role AND w.account_id=s.account_id
), leads AS MATERIALIZED (
 SELECT id,max(created_at) AS newest FROM ranked WHERE position=1 GROUP BY id
)
SELECT id,(SELECT count(*) FROM waiting) AS total,(SELECT min(oldest) FROM waiting) AS oldest
FROM leads ORDER BY newest DESC,id DESC LIMIT ?1`;

/**
 * `pending-posted.link`: card purchases with a stage-B `pending_to_posted`
 * proposal not yet decided (a decision resolves the row, migration 0032),
 * one per purchase. A purchase is its pending row's recognition key (source,
 * producer, namespace, card account and provider row id, as the purchase
 * page's candidate reader keys it), else the pending ref itself; stage B
 * proposes one candidate per posted row of the card near the purchase, so one
 * purchase can wait on many rows and is still one question. Each purchase's
 * id is its oldest waiting row, oldest first by insertion. The rows are read
 * through `reconciliation_proposals_status (status, kind, stage)` up to `?1`
 * (the count bound plus one), each pending row's key by key; the purchases
 * are counted among the first `?3` (the count bound) of them, and `scanned`
 * says whether more rows wait. `?2` the ids shown.
 */
export const PENDING_POSTED_LINKS_SQL = `WITH scanned AS MATERIALIZED (
 SELECT id,created_at,rowid AS position,json_extract(target_refs_json,'$[0].kind') AS ref_kind,
  json_extract(target_refs_json,'$[0].id') AS ref_id,json_extract(target_refs_json,'$[0].revision') AS ref_revision
 FROM reconciliation_proposals
 WHERE status='proposed' AND kind='pending_to_posted' AND stage='B' ORDER BY rowid LIMIT ?1
), counted AS MATERIALIZED (
 SELECT * FROM scanned ORDER BY position LIMIT ?3
), keyed AS MATERIALIZED (
 SELECT c.id,c.created_at,c.position,coalesce(CASE WHEN o.external_id IS NOT NULL THEN
  json_array(a.source_id,fr.producer_id,ses.external_id_namespace,o.source_account,o.external_id) END,
  json_array(c.ref_kind,c.ref_id)) AS purchase
 FROM counted c
 LEFT JOIN transaction_observations o ON c.ref_kind='transaction' AND o.id=CAST(substr(c.ref_id,13) AS INTEGER)
  AND c.ref_id='transaction:'||o.id AND c.ref_revision='parse_run:'||o.parse_run_id
 LEFT JOIN parse_runs pr ON pr.id=o.parse_run_id
 LEFT JOIN fetch_artifacts a ON a.id=pr.fetch_artifact_id
 LEFT JOIN fetch_runs fr ON fr.id=a.fetch_run_id
 LEFT JOIN acquisition_sessions ses ON ses.id=fr.acquisition_session_id
), ranked AS MATERIALIZED (
 SELECT id,created_at,position,row_number() OVER (PARTITION BY purchase ORDER BY position) AS rank FROM keyed
)
SELECT id,(SELECT count(*) FROM ranked WHERE rank=1) AS total,(SELECT min(created_at) FROM ranked) AS oldest,
 (SELECT count(*) FROM scanned) AS scanned
FROM ranked WHERE rank=1 ORDER BY position LIMIT ?2`;

/**
 * `maintenance-survey.proposal`: survey proposals no decision names, of the
 * sources in `?3` (a JSON array, or NULL for every source), in id order as the
 * survey read lists them (services/processor maintenance-survey/decisions.ts);
 * each decision by its key. `?1` the count bound plus one, `?2` the ids shown.
 */
export const PENDING_SURVEY_PROPOSALS_SQL = `WITH waiting AS MATERIALIZED (
 SELECT p.id,p.created_at FROM maintenance_survey_proposals p
 WHERE NOT EXISTS(SELECT 1 FROM maintenance_survey_decisions d WHERE d.proposal_id=p.id)
  AND (?3 IS NULL OR p.source IN (SELECT value FROM json_each(?3)))
 ORDER BY p.id LIMIT ?1
)
SELECT CAST(id AS TEXT) AS id,(SELECT count(*) FROM waiting) AS total,
 (SELECT min(created_at) FROM waiting) AS oldest
FROM waiting ORDER BY waiting.id LIMIT ?2`;

/**
 * `change-plan.open`: plans `planned` or `approved` that have not expired at
 * `?4`, oldest first, through `change_plans_status (status, created_at)`
 * from `?3` (a plan lives at most 24 hours, so an older one has expired).
 * `?1` the count bound plus one, `?2` the ids shown.
 */
export const PENDING_CHANGE_PLANS_SQL = `WITH waiting AS MATERIALIZED (
 SELECT plan_id AS id,created_at FROM change_plans
 WHERE status IN ('planned','approved') AND created_at>=?3 AND expires_at>?4
 ORDER BY created_at,plan_id LIMIT ?1
)
SELECT id,(SELECT count(*) FROM waiting) AS total,(SELECT min(created_at) FROM waiting) AS oldest
FROM waiting ORDER BY created_at,id LIMIT ?2`;

/** The ids a line lists: at most `PENDING_DECISIONS_IDS_SHOWN`, within `PENDING_DECISIONS_ID_BYTES`. */
export function shownIds(ids: readonly string[]): string[] {
  const shown: string[] = [];
  let bytes = 0;
  for (const id of ids.slice(0, PENDING_DECISIONS_IDS_SHOWN)) {
    bytes += new TextEncoder().encode(id).length;
    if (bytes > PENDING_DECISIONS_ID_BYTES) break;
    shown.push(id);
  }
  return shown;
}

function counted(
  kind: PendingDecisionKind,
  count: number,
  complete: boolean,
  ids: readonly string[],
  oldestAt: string | null,
  timed: boolean,
): PendingDecisionLine {
  return {
    kind,
    state: "counted",
    reason: null,
    count,
    complete,
    ids: shownIds(ids),
    oldestAt: count === 0 ? null : oldestAt,
    timeBasis: timed ? "created" : "not_recorded",
    handler: PENDING_DECISION_HANDLERS[kind],
  };
}

function unavailable(
  kind: PendingDecisionKind,
  reason: PendingDecisionUnavailable,
  timed: boolean,
): PendingDecisionLine {
  return {
    kind,
    state: "unavailable",
    reason,
    count: null,
    complete: false,
    ids: [],
    oldestAt: null,
    timeBasis: timed ? "created" : "not_recorded",
    handler: PENDING_DECISION_HANDLERS[kind],
  };
}

/** A line read by one of the SQL texts above: rows of ids, each with the line's total. */
async function sqlLine(
  sql: SqlExecutor,
  kind: PendingDecisionKind,
  text: string,
  binds: readonly unknown[],
  bounded: boolean,
): Promise<PendingDecisionLine> {
  const rows = await sql.all<WaitingRow>(text, binds);
  const total = rows[0]?.total ?? 0;
  const scanned = rows[0]?.scanned ?? total;
  const over = bounded && scanned > PENDING_DECISIONS_COUNT_BOUND;
  return counted(
    kind,
    bounded ? Math.min(total, PENDING_DECISIONS_COUNT_BOUND) : total,
    !over,
    rows.map((row) => row.id),
    rows[0]?.oldest ?? null,
    true,
  );
}

interface WaitingStatementRow {
  id: string;
  statement_key: string;
  created_at: string;
  oldest: string;
  month: string | null;
  twin: string | null;
}

interface TwinReviewRow {
  id: string;
  statement_current: number | null;
  bank_current: number | null;
  ownership_current: number | null;
}

/**
 * The card settlement and ownership lines. A statement whose accepted twin
 * (`PENDING_CARD_SETTLEMENTS_SQL`) is still current (its statement total, bank
 * debit and owners as when it was accepted, judged by the readiness flags the
 * candidate's own review shows) waits for nothing the guard would let anyone
 * do, and is left out of both lines. The others are counted per card month,
 * so two statement keys of one month are one question; a statement whose
 * lead states no month is its own. Each month's id is its newest lead.
 */
async function cardSettlementLines(
  sql: SqlExecutor,
  shown: number,
): Promise<PendingDecisionLine[]> {
  const rows = await sql.all<WaitingStatementRow>(PENDING_CARD_SETTLEMENTS_SQL, []);
  const twins = [...new Set(rows.flatMap((row) => (row.twin === null ? [] : [row.twin])))];
  const current = new Set(
    twins.length === 0
      ? []
      : (await sql.all<TwinReviewRow>(CARD_SETTLEMENT_REVIEWS_OF_SQL, [JSON.stringify(twins)]))
          .filter(
            (review) =>
              review.statement_current === 1 &&
              review.bank_current === 1 &&
              review.ownership_current === 1,
          )
          .map((review) => review.id),
  );
  const covered = rows.filter((row) => row.twin !== null && current.has(row.twin));
  const months = new Map<string, WaitingStatementRow[]>();
  for (const row of rows) {
    if (covered.includes(row)) continue;
    const month = row.month ?? JSON.stringify(["statement", row.statement_key]);
    months.set(month, [...(months.get(month) ?? []), row]);
  }
  // Byte order, as SQLite orders text.
  const newestFirst = (left: WaitingStatementRow, right: WaitingStatementRow): number =>
    left.created_at === right.created_at
      ? left.id < right.id
        ? 1
        : -1
      : left.created_at < right.created_at
        ? 1
        : -1;
  const leads = [...months.values()].map((group) => [...group].sort(newestFirst)[0]!);
  leads.sort(newestFirst);
  const oldest =
    [...months.values()]
      .flat()
      .map((row) => row.oldest)
      .sort()[0] ?? null;
  return [
    counted(
      "card-settlement.statement",
      months.size,
      true,
      leads.map((row) => row.id),
      oldest,
      true,
    ),
    await sqlLine(
      sql,
      "card-ownership.account",
      PENDING_CARD_OWNERSHIP_SQL,
      [shown, JSON.stringify(covered.map((row) => row.statement_key))],
      false,
    ),
  ];
}

/**
 * A group of lines from one read, or each of its kinds `unavailable` with
 * `store_overloaded` when the store refused that read as overloaded (D1's
 * "D1 DB is overloaded", class `overloaded` of `errorKind`). Any other failure
 * is the whole read's failure, as before. The read is not repeated here: an
 * overload from too many resources in D1's ten-second window would refuse a
 * repeat inside that window too, and the caller can read again.
 */
async function contained(
  kinds: readonly PendingDecisionKind[],
  timed: boolean,
  read: () => Promise<PendingDecisionLine[]>,
): Promise<PendingDecisionLine[]> {
  try {
    return await read();
  } catch (error) {
    if (errorKind(error) !== "overloaded") throw error;
    return kinds.map((kind) => unavailable(kind, "store_overloaded", timed));
  }
}

/** The two account candidate lines, from one read of the candidate set. */
async function accountLines(sql: SqlExecutor): Promise<PendingDecisionLine[]> {
  const kinds = ["account-candidate.open", "account-candidate.held"] as const;
  try {
    const set = await queryAccountCandidates(sql);
    return kinds.map((kind) => {
      const items = accountCandidateView(set, kind === "account-candidate.open" ? "open" : "held");
      return counted(
        kind,
        items.length,
        true,
        items.map((item) => ("candidateId" in item ? item.candidateId : "")),
        null,
        false,
      );
    });
  } catch (error) {
    if (error instanceof AccountCandidateLimitError)
      return kinds.map((kind) => unavailable(kind, "budget_exceeded", false));
    throw error;
  }
}

/** The two instrument candidate lines, from one read of the resolution. */
async function instrumentLines(sql: SqlExecutor): Promise<PendingDecisionLine[]> {
  const kinds = ["instrument-candidate.open", "instrument-candidate.held"] as const;
  const read = await boundedInstrumentResolution(sql);
  if (!read.ok) return kinds.map((kind) => unavailable(kind, "budget_exceeded", false));
  return kinds.map((kind) => {
    const items = instrumentCandidateView(
      read.resolution,
      kind === "instrument-candidate.open" ? "open" : "held",
    );
    return counted(
      kind,
      items.length,
      true,
      items.map((item) => ("candidateId" in item ? item.candidateId : "")),
      null,
      false,
    );
  });
}

/**
 * The summary for one grant, or the typed refusal. The capability and
 * perimeter refusals are decided before the store is read.
 */
export async function readPendingDecisions(input: {
  grant: Grant;
  sql: SqlExecutor;
  served: PendingDecisionsServed;
  /** An ISO instant; the plans line counts plans unexpired at it. */
  now: string;
}): Promise<PendingDecisionsOutcome> {
  const { grant, sql, served, now } = input;
  const refused = wholeStoreReadRefusal(grant, "records.read", REQUEST_ID);
  if (refused) return { ok: false, error: refused };
  const instant = Date.parse(now);
  if (!Number.isFinite(instant)) throw new RangeError("now is not an instant");
  const shown = PENDING_DECISIONS_IDS_SHOWN;
  const bound = PENDING_DECISIONS_COUNT_BOUND + 1;

  const one = async (
    kind: PendingDecisionKind,
    read: () => Promise<PendingDecisionLine>,
  ): Promise<PendingDecisionLine> =>
    (await contained([kind], true, async () => [await read()]))[0]!;
  // The light lines first and the instrument lines last, whose read can open
  // D1's ten-second resource window; the answer keeps the closed kind order.
  const settlement = served.cardSettlements
    ? await contained(["card-settlement.statement", "card-ownership.account"], true, () =>
        cardSettlementLines(sql, shown),
      )
    : [
        unavailable("card-settlement.statement", "not_served", true),
        unavailable("card-ownership.account", "not_served", true),
      ];
  const accounts = await contained(
    ["account-candidate.open", "account-candidate.held"],
    false,
    () => accountLines(sql),
  );
  const posted = served.cardPurchases
    ? await one("pending-posted.link", () =>
        sqlLine(
          sql,
          "pending-posted.link",
          PENDING_POSTED_LINKS_SQL,
          [bound, shown, PENDING_DECISIONS_COUNT_BOUND],
          true,
        ),
      )
    : unavailable("pending-posted.link", "not_served", true);
  const scheduleSources = grant.scopes.scheduleSources ?? [];
  const survey = !served.schedules
    ? unavailable("maintenance-survey.proposal", "not_served", true)
    : !grantAllows(grant, PENDING_DECISION_CAPABILITIES["maintenance-survey.proposal"])
      ? unavailable("maintenance-survey.proposal", "unauthorized", true)
      : await one("maintenance-survey.proposal", () =>
          sqlLine(
            sql,
            "maintenance-survey.proposal",
            PENDING_SURVEY_PROPOSALS_SQL,
            [bound, shown, scheduleSources === "*" ? null : JSON.stringify([...scheduleSources])],
            true,
          ),
        );
  const plans = !served.commands
    ? unavailable("change-plan.open", "not_served", true)
    : !grantAllows(grant, PENDING_DECISION_CAPABILITIES["change-plan.open"])
      ? unavailable("change-plan.open", "unauthorized", true)
      : await one("change-plan.open", () =>
          sqlLine(
            sql,
            "change-plan.open",
            PENDING_CHANGE_PLANS_SQL,
            [
              bound,
              shown,
              new Date(instant - PLAN_LIFETIME_MAX_MS).toISOString(),
              new Date(instant).toISOString(),
            ],
            true,
          ),
        );
  const instruments = await contained(
    ["instrument-candidate.open", "instrument-candidate.held"],
    false,
    () => instrumentLines(sql),
  );
  const lines = [...settlement, ...accounts, ...instruments, posted, survey, plans];
  return {
    ok: true,
    answer: {
      schemaVersion: "kogane-pending-decisions-v1",
      asOf: new Date(instant).toISOString(),
      bounds: {
        idsShown: PENDING_DECISIONS_IDS_SHOWN,
        idBytes: PENDING_DECISIONS_ID_BYTES,
        countBound: PENDING_DECISIONS_COUNT_BOUND,
        maxBytes: PENDING_DECISIONS_MAX_BYTES,
      },
      kinds: lines,
      notCovered: PENDING_DECISIONS_NOT_COVERED,
      decisions: "elsewhere",
    },
  };
}
