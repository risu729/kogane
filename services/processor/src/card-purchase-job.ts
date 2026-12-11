// Card purchase recognition (card purchase plan §1, PR2 and PR4): the bounded
// writer that turns adopted Vpass and MyJCB usage rows into `purchase` and
// `refund` events on the `purchase-recognition` basis.
//
// Why this is automatic. Recognising one posted usage row as a purchase
// asserts no correspondence between two claims (INV07): the provider itself
// states that the charge was posted to that card, inside one verified
// namespace (source + producer + external id namespace + source account). The
// row is adopted when its parse run is published and it belongs to the latest
// complete snapshot (`currentCardUsageSql`, the one definition of "current").
// Every revision is still recorded as a `rule` decision under
// `rule:card-purchase-recognition-v1`, and the scope is deliberately narrow:
// only single-payment rows with an exact amount and a stable card identity are
// recognised (`classifyCardUsage`); every other row is skipped with a reason
// code and never guessed (INV05). Linking a pending row to its posted row as
// one purchase is a reviewed decision (the change lifecycle's
// `relation.accept`, packages/application/src/operations/pending-posted-review.ts),
// except for a pair the provider itself linked; refund allocation and "this
// row is not a purchase" stay reviewed decisions.
//
// One tick:
//   1. the retire pass: every live recognised event none of whose deciding
//      provider rows is current any more (its posted rows when it holds one,
//      else its rows: a merged event follows its posted row, ADR 0002's
//      2026-11-21 amendment) gets a revision in state `unknown` with no leg
//      (`provider_status_absent`), a merged event (several keys) included. It
//      runs first so that a key change (a card ordinal change, a parser
//      fingerprint change, a month's customized capture replaced by its web
//      capture) retires the old event before the new row is recognised, never
//      after it. While it fills its page and retires every event on it,
//      recognition waits a tick (bounded: see `cardPurchaseSweep`);
//   2. the recognition pass: one page of current usage after the scan cursor.
//      Each row is classified; its key's live holder is the event it revises,
//      otherwise it names a new event; the content digest decides between
//      nothing, `revise` and `reanchor` (`nextCardPurchaseAction`). A merged
//      event's content follows its posted row, still holding its pending key;
//      its pending row has nothing to add;
//   3. each event is written by the guarded 0047 batch
//      (`cardPurchaseRecognitionWrites`) as its own `db.batch`, ending with its
//      revision seal and commit row (CORE 0070, ADR 0054), under the identity
//      epoch the tick read. A replay, a stale plan or a key another live event
//      holds writes nothing in any table and counts as a conflict; a batch the
//      commit row refuses (a key an economic claim holds, a stale epoch)
//      raises, is rolled back whole and counts as failed;
//   4. the cursor moves to the last row handled, and back to 0 after the last
//      page: a row below the cursor can become current again later. It moves
//      only from the value this tick read, so an overlapping tick never pulls
//      it back;
//   5. the candidate pass: `stageBProposals` over the recognised pending and
//      captured events of every group the page touched — (resolved account,
//      source, statement period) for Vpass, or the usage month where Vpass
//      gave no recognised period; (resolved account, source, usage month) for
//      MyJCB, whose confirmed rows can sit at a relative position no rule
//      places (`groupOf`) — written as `reconciliation_proposals` under the
//      matcher's own digest (idempotent). The recognition cursor cycles
//      through every current row, so a pair is reached however many rows a
//      source has. A pair the provider itself linked (`autoAcceptable`) is
//      accepted and merged in one batch as a rule decision; every other pair
//      stays a proposal for review, except a pair the pending-link rule
//      takes (`card-purchase-pending-link-v1`, ADR 0002's amendment of
//      2026-12-11): a retired pending event and the one captured event of
//      its card that states the same usage date, exact amount and folded
//      merchant, unique on both sides among every live event of the card
//      account that day, once a recognition pass that started after the
//      retirement has completed (`pendingLinkVerdict`). It is accepted and
//      merged in one batch as a rule decision too, under the same guards.
//
// The log line carries counts only: no amount, merchant, account or key.
import {
  cardPurchaseEventId,
  cardPurchaseLinkedRevision,
  cardPurchaseRetirement,
  cardPurchaseRevision,
  cardStatementPeriod,
  classifyCardUsage,
  CARD_PURCHASE_ACTOR,
  CARD_PURCHASE_POLICY,
  CARD_PURCHASE_WRITER_RELEASE,
  nextCardPurchaseAction,
  recognitionKey,
  validCardPurchaseFacts,
  type CardPurchaseDraft,
  type CardPurchaseKey,
  type CardUsageExclusion,
  type CardUsageFact,
} from "../../../packages/domain/src/card-purchase.ts";
import {
  PENDING_LINK_POLICY,
  PENDING_LINK_REASON,
  pendingLinkVerdict,
  type PendingLinkRefusal,
  type SameDayEvent,
} from "../../../packages/domain/src/card-purchase-pending-link.ts";
import { canonicalDigest } from "../../../packages/domain/src/context.ts";
import {
  PENDING_POSTED_RELATION_KIND,
  proposalSubjectRef,
} from "../../../packages/domain/src/pending-posted-review.ts";
import {
  DEFAULT_MATCH_OPTIONS,
  RECONCILIATION_POLICY_RELEASE,
  counterpartiesEqual,
  proposalIdentity,
  stageBProposals,
  type MatchFact,
  type ReconciliationProposal,
} from "../../../packages/domain/src/reconcile.ts";
import {
  candidateMerge,
  loadLiveCardPurchases,
  type LiveCardPurchase,
} from "../../../packages/application/src/operations/card-purchase-links.ts";
import {
  loadPendingPostedCandidates,
  type CandidateReader,
} from "../../../packages/application/src/query/card-purchase-candidates.ts";
import {
  STALE_CARD_PURCHASE_KEY_LIMIT,
  staleCardPurchaseKeysSql,
  type StaleCardPurchaseKeyRow,
} from "../../../packages/read-model/src/card-purchase-keys.ts";
import {
  CARD_USAGE_PAGE_LIMIT,
  currentCardUsageSql,
  type CurrentCardUsageRow,
} from "../../../packages/read-model/src/card-usage.ts";
import {
  CURRENT_IDENTITY_EPOCH_SQL,
  cardPurchaseMergeWrites,
  cardPurchaseRecognitionWrites,
} from "../../../packages/storage-d1/src/atomic/card-purchase-recognition.ts";
import type { SqlWrite } from "../../../packages/storage-d1/src/core/operations.ts";
import { cardUsageFactOf } from "../../../packages/application/src/card-usage-fact.ts";
import { abandonSweepPass, finishSweepPass, openSweepTick } from "./sweep-pass.ts";

/** Current usage rows one tick reads after the cursor. */
export const SCAN_LIMIT = 500;
/** Recognition batches (recognize, revise, reanchor) one tick may commit. */
export const WRITE_LIMIT = 200;
/** Stale keys one tick reads for the retire pass, and so at most the events it retires. */
export const RETIRE_LIMIT = 100;
/** Recognised events one candidate group may hold; a larger group is counted and skipped. */
export const CANDIDATE_GROUP_LIMIT = 200;
/** Recognised events the candidate pass reads in one tick, over every group of the page. */
export const CANDIDATE_READ_LIMIT = 2_000;
/** New proposals one tick writes, in one batch. */
export const CANDIDATE_WRITE_LIMIT = 100;
/**
 * Proposal digests one stored-proposal lookup binds. Stage B pairs a pending
 * event with every posted event of its group inside its matching window (a
 * group of 200 events all inside one window is up to 10,000 pairs, and a tick
 * reads up to 2,000 events), so one lookup of
 * every pair could bind a JSON array of megabytes, past D1's 2 MB value
 * limit; chunked, each lookup binds at most about 67 KB.
 */
export const CANDIDATE_LOOKUP_CHUNK = 1_000;
/** Provider-linked merges one tick commits, each its own batch. */
export const LINK_MERGE_LIMIT = 20;
/** Pairs the pending-link rule merges in one tick, each its own batch. */
export const PENDING_LINK_LIMIT = 20;
/**
 * Pairs the pending-link rule checks in one tick. Most checks are refusals
 * that hold until something about the pair changes (a twin that day, a
 * review), so the merge limit alone must never stop the checks: a page with
 * more refused pairs than merges would otherwise check the same ones on
 * every pass and never reach the rest.
 */
export const PENDING_LINK_CHECK_LIMIT = 100;
/**
 * Key rows the pending-link rule reads for one card account and usage date.
 * A day past it is not read whole, so its pairs stay with review
 * (`not_unique`): a person's card shows far fewer purchases a day.
 */
export const SAME_DAY_ROW_LIMIT = 200;

/** Off unless explicitly enabled; the default deploy writes nothing. */
export function purchaseRecognitionEnabled(value: string | undefined): boolean {
  return value === "1" || value === "true";
}

/** Counts only: nothing a provider displayed and no identifier is logged. */
export interface CardPurchaseSweepResult {
  /** Current usage rows read after the cursor this tick. */
  scanned: number;
  recognized: number;
  revised: number;
  reanchored: number;
  retired: number;
  /** Rows not recognised, per closed exclusion code (`CARD_USAGE_EXCLUSIONS`). */
  skipped: Partial<Record<CardUsageExclusion, number>>;
  /**
   * Rows or events left alone because the stored state disagrees with the
   * plan: a guarded batch that wrote nothing (stale, replayed or key held), a
   * transition `eventTransition` refuses (a different kind), or a holder this
   * writer cannot read. Nothing is written for them.
   */
  conflicts: number;
  /** Batches D1 rejected with an error; nothing of them was written. */
  failed: number;
  /** True when recognition waited because the retire pass retired a whole full page. */
  deferred: boolean;
  /** New pending-to-posted proposals written by the candidate pass. */
  proposed: number;
  /** Provider-linked pairs accepted and merged as rule decisions. */
  merged: number;
  /** Pairs the pending-link rule accepted and merged as rule decisions. */
  linked: number;
  /** Pairs the pending-link rule left to review this tick, per closed reason. */
  linkRefused: Partial<Record<PendingLinkRefusal, number>>;
  /** Open equal-facts pairs past the rule's check limit, left unread this tick. */
  linkUnchecked: number;
  /** Candidate groups too large to pair (or read), skipped this tick. */
  groupsSkipped: number;
}

export interface CardPurchaseSweepOptions {
  now?: string;
  scanLimit?: number;
  writeLimit?: number;
  retireLimit?: number;
  /** New proposals the candidate pass may write this tick. */
  candidateWriteLimit?: number;
  /** Proposal digests one stored-proposal lookup binds, at most `CANDIDATE_LOOKUP_CHUNK`. */
  candidateLookupChunk?: number;
}

/** The structural reader the shared application loaders take, over a D1 binding. */
function readerOf(db: D1Database): CandidateReader {
  return {
    all: async <T>(sql: string, args: readonly unknown[]) =>
      (
        await db
          .prepare(sql)
          .bind(...args)
          .all<T>()
      ).results,
  };
}

// `cardUsageFactOf` lives beside the purchases page's read, which classifies
// the same rows (packages/application/src/card-usage-fact.ts).
export { cardUsageFactOf };

// Bump when the retirement read's selection semantics change. A deployment
// must not reuse an empty-result proof produced under a different contract.
// v2: a revision is decided by its posted keys when it holds one (ADR 0002,
// amendment 2026-11-21). A v1 proof was certified while a merged event whose
// posted row had left still counted as held by its current pending key, so
// reusing it would keep that event captured beside its replacement until an
// unrelated input mutation dirtied the proof.
const RETIREMENT_CHECK_POLICY = "card-purchase-retirement-v2";
/**
 * The definitions of the views the recognition pass and its candidate pass
 * read, as a digest that `test/sweep-pass.test.ts` checks against the
 * migrated schema: a migration that redefines one moves no revision, so it
 * changes this value, and with it the pass's policy, to run a pass again.
 */
export const CARD_PURCHASE_SWEEP_VIEWS = "ec0dc7547e198094";
/**
 * What a complete recognition pass decides, for its gate (src/sweep-pass.ts):
 * the recognition writer release, the matcher's release and options, the
 * views it reads and the pass's own version. A change to any of them runs a
 * pass again although no input moved.
 */
export const CARD_PURCHASE_SWEEP_POLICY = `${CARD_PURCHASE_WRITER_RELEASE}+${RECONCILIATION_POLICY_RELEASE}+match:${JSON.stringify(DEFAULT_MATCH_OPTIONS)}+stage-b-v2+${PENDING_LINK_POLICY}+views:${CARD_PURCHASE_SWEEP_VIEWS}+recognition-pass-v1`;

type Outcome = "written" | "conflict" | "failed";

/** One guarded batch; the first statement carries every guard. */
async function run(db: D1Database, writes: readonly SqlWrite[]): Promise<Outcome> {
  try {
    const results = await db.batch(
      writes.map((write) => db.prepare(write.sql).bind(...write.binds)),
    );
    return (results[0]?.meta.changes ?? 0) > 0 ? "written" : "conflict";
  } catch {
    // D1 rolled the whole batch back. The error text may carry values, so
    // only the count leaves this function.
    return "failed";
  }
}

/** What every batch of one tick is written under: the clock and the current identity epoch. */
interface WriteAt {
  now: string;
  identityEpoch: string;
}

/** One event, one guarded batch. */
async function commit(
  db: D1Database,
  draft: CardPurchaseDraft,
  expectedRevision: number | null,
  at: WriteAt,
): Promise<Outcome> {
  let writes: SqlWrite[];
  try {
    writes = cardPurchaseRecognitionWrites({ draft, expectedRevision, ...at });
  } catch {
    return "failed";
  }
  return run(db, writes);
}

async function page<T>(db: D1Database, query: { sql: string; args: unknown[] }): Promise<T[]> {
  return (
    await db
      .prepare(query.sql)
      .bind(...query.args)
      .all<T>()
  ).results;
}

/** A positive integer option, at most `max` (the page its query accepts), else the default. */
function bounded(value: number | undefined, fallback: number, max: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0
    ? Math.min(value, max)
    : fallback;
}

/**
 * Retire every live recognised event none of whose deciding provider rows is
 * current any more, a merged event holding a pending and a posted key
 * included: the stale read reports a revision only when none of its posted
 * keys is current, or, holding no posted key, none of its keys. A merged
 * event whose posted row is gone is retired even while its pending row is
 * still current, so it never stays captured beside the event of the row that
 * replaced its posted row (ADR 0002, amendment 2026-11-21). True
 * when the page was full and every event on it was retired: more stale keys
 * may be waiting, and nothing on the page was one this pass cannot act on.
 */
async function retirePass(
  db: D1Database,
  result: CardPurchaseSweepResult,
  limit: number,
  at: WriteAt,
): Promise<boolean> {
  const check = await db
    .prepare(
      "SELECT revision,clean_revision,clean_policy FROM card_purchase_retirement_check WHERE singleton=1",
    )
    .first<{ revision: number; clean_revision: number | null; clean_policy: string | null }>();
  if (
    check &&
    check.revision === check.clean_revision &&
    check.clean_policy === RETIREMENT_CHECK_POLICY
  )
    return false;
  // Arm a fresh proof before the read. A concurrent input mutation bumps this
  // revision once; marking the old revision clean then writes nothing. A dirty
  // interval's later mutations are latched, avoiding a write for every row.
  const checking = await db
    .prepare(
      "UPDATE card_purchase_retirement_check SET checking_revision=revision WHERE singleton=1 RETURNING revision",
    )
    .first<{ revision: number }>();
  const stale = await page<StaleCardPurchaseKeyRow>(db, staleCardPurchaseKeysSql(limit));
  if (stale.length === 0 && checking) {
    await db
      .prepare(
        "UPDATE card_purchase_retirement_check SET clean_revision=?1,clean_policy=?2 WHERE singleton=1 AND revision=?1",
      )
      .bind(checking.revision, RETIREMENT_CHECK_POLICY)
      .run();
  }
  // A nonempty page never establishes a clean proof: deferred, failed and
  // conflicting retirements keep their next attempt, including partial keys.
  const byEvent = new Map<string, StaleCardPurchaseKeyRow[]>();
  for (const row of stale) byEvent.set(row.event_id, [...(byEvent.get(row.event_id) ?? []), row]);
  const live = await loadLiveCardPurchases(readerOf(db), [...byEvent.keys()]);
  let retired = 0;
  for (const [eventId, rows] of byEvent) {
    const current = live.get(eventId);
    // The live revision read now must be the one the stale read reported,
    // holding as many keys; the page may cut an event's keys, but the read
    // reports a revision only when none of its deciding keys is current, so
    // the whole revision is stale (a merged event's pending key may still be
    // current: it follows its posted row).
    if (
      !current ||
      current.revision.revision !== rows[0]!.revision ||
      current.keys.length !== rows[0]!.key_count
    ) {
      result.conflicts += 1;
      continue;
    }
    const draft = await cardPurchaseRetirement({
      live: current.revision,
      keys: current.keys,
      sidecar: current.sidecar,
    });
    if (!draft) {
      result.conflicts += 1;
      continue;
    }
    const outcome = await commit(db, draft, current.revision.revision, at);
    if (outcome === "written") retired += 1;
    else if (outcome === "conflict") result.conflicts += 1;
    else result.failed += 1;
  }
  result.retired += retired;
  return stale.length === limit && byEvent.size > 0 && retired === byEvent.size;
}

/**
 * One page of current usage after the cursor, each row recognised, revised or
 * left alone. Returns the rows read, which the candidate pass pairs.
 */
async function recognitionPass(
  db: D1Database,
  result: CardPurchaseSweepResult,
  limits: { scan: number; write: number },
  at: WriteAt,
): Promise<{
  rows: CurrentCardUsageRow[];
  cursor: number;
  next: number;
  finished: boolean;
  token: string | null;
}> {
  // A pass starts from the first row only when something it reads moved
  // since the last pass that read them all (src/sweep-pass.ts).
  const tick = await openSweepTick(
    db,
    "card_purchase_recognition",
    CARD_PURCHASE_SWEEP_POLICY,
    "SELECT last_observation_id FROM card_purchase_scan_cursor WHERE singleton=1",
  );
  if (tick.skip) return { rows: [], cursor: 0, next: 0, finished: false, token: null };
  const cursor = tick.cursor;
  // A tick at the first row starts a recognition cycle (CORE 0123).
  if (cursor === 0)
    await db
      .prepare(
        "UPDATE card_purchase_scan_cursor SET cycle_started_at=?1 WHERE singleton=1 AND last_observation_id=0",
      )
      .bind(at.now)
      .run();
  const rows = await page<CurrentCardUsageRow>(
    db,
    currentCardUsageSql({ afterId: cursor, limit: limits.scan }),
  );
  result.scanned = rows.length;
  const pageKeys = rows.flatMap((row) =>
    row.recognition_key === null ? [] : [row.recognition_key],
  );
  const holders = new Map(
    (
      await page<{ recognition_key: string; event_id: string }>(db, {
        sql: `SELECT recognition_key,event_id FROM current_card_purchase_keys
WHERE recognition_key IN (SELECT value FROM json_each(?1))`,
        args: [JSON.stringify(pageKeys)],
      })
    ).map((row) => [row.recognition_key, row.event_id]),
  );
  const live = await loadLiveCardPurchases(readerOf(db), [...holders.values()]);
  let writes = 0;
  let handled = cursor;
  let budgetReached = false;
  for (const row of rows) {
    const fact = cardUsageFactOf(row);
    const classified = classifyCardUsage(fact);
    if (!classified.ok) {
      result.skipped[classified.reasonCode] = (result.skipped[classified.reasonCode] ?? 0) + 1;
      handled = row.observation_id;
      continue;
    }
    const key = recognitionKey(fact);
    const holderId = row.recognition_key === null ? undefined : holders.get(row.recognition_key);
    let planned: { draft: CardPurchaseDraft; expected: number | null } | "none" | "conflict";
    if (key === null || JSON.stringify(key) !== row.recognition_key) {
      // The key the 0047 guard re-derives must be the one the domain names.
      planned = "conflict";
    } else if (holderId === undefined) {
      const draft = await cardPurchaseRevision({
        action: "recognize",
        eventId: await cardPurchaseEventId(classified.kind, key),
        revision: 1,
        fact,
      });
      planned = draft ? { draft, expected: null } : "conflict";
    } else {
      planned = await plannedRevision(
        live.get(holderId),
        fact,
        classified.kind,
        row.recognition_key!,
      );
    }
    if (planned === "none" || planned === "conflict") {
      if (planned === "conflict") result.conflicts += 1;
      handled = row.observation_id;
      continue;
    }
    if (writes >= limits.write) {
      budgetReached = true;
      break;
    }
    writes += 1;
    const outcome = await commit(db, planned.draft, planned.expected, at);
    if (outcome === "written") {
      if (planned.draft.action === "recognize") result.recognized += 1;
      else if (planned.draft.action === "reanchor") result.reanchored += 1;
      else result.revised += 1;
    } else if (outcome === "conflict") result.conflicts += 1;
    else result.failed += 1;
    handled = row.observation_id;
  }
  // The last page ends the pass and goes back to the start: a row below the
  // cursor can become current again (a reappearing row, a newly resolved
  // identity), and every such change moves the CORE revision, which starts
  // the next pass. The sweep moves the cursor once the page's candidates and
  // merges are done.
  const finished = !budgetReached && rows.length < limits.scan;
  return { rows, cursor, next: finished ? 0 : handled, finished, token: tick.token };
}

/**
 * What to write for a row whose key a live event already holds. A merged
 * event (one posted key and its pending key(s), the shape a reviewed or
 * provider-linked merge leaves) follows its posted row and keeps its pending
 * key(s); the pending row adds nothing to it. Only the posted row's parse run
 * decides a re-anchor: the pending row is not re-anchored, so a merged event
 * whose pending parse is no longer published is still up to date.
 */
async function plannedRevision(
  current: LiveCardPurchase | undefined,
  fact: CardUsageFact,
  kind: "purchase" | "refund",
  rowKey: string,
): Promise<{ draft: CardPurchaseDraft; expected: number } | "none" | "conflict"> {
  const own = current?.keys.find((entry) => entry.key === rowKey);
  if (!current || !own) return "conflict";
  const { revision } = current;
  const posted = current.keys.filter((entry) => entry.role === "posted");
  const pending = current.keys.filter((entry) => entry.role === "pending");
  const merged = current.keys.length > 1;
  if (merged) {
    if (posted.length !== 1 || pending.length === 0) return "conflict";
    if (own.role === "pending") return "none";
  }
  // A different kind is never a revision of the same event (`nextCardPurchaseAction`).
  if (revision.kind !== kind) return "conflict";
  const input = { eventId: revision.eventId, revision: revision.revision + 1, fact };
  const build = (action: "revise" | "reanchor") =>
    merged
      ? cardPurchaseLinkedRevision({ action, ...input, pendingKeys: pending })
      : cardPurchaseRevision({ action, ...input });
  const next = await build("revise");
  if (!next) return "conflict";
  const decisive: readonly CardPurchaseKey[] = merged ? posted : current.keys;
  const action = nextCardPurchaseAction({
    live: {
      kind: revision.kind,
      state: revision.state,
      contentDigest: current.contentDigest,
      evidenceAdopted: decisive.every((entry) => current.published.get(entry.key) === true),
      statementPeriod: current.sidecar.statementPeriod,
    },
    next: {
      kind,
      state: next.revision.state,
      contentDigest: next.contentDigest,
      statementPeriod: next.sidecar.statementPeriod,
    },
  });
  if (action === "none") return "none";
  if (action === "revise") return { draft: next, expected: revision.revision };
  if (action === "reanchor") {
    const draft = await build("reanchor");
    return draft ? { draft, expected: revision.revision } : "conflict";
  }
  return "conflict";
}

// ---------------------------------------------------------------------------
// The candidate pass
// ---------------------------------------------------------------------------

interface GroupFactRow {
  event_id: string;
  revision: number;
  account_id: string;
  source_id: string;
  statement_period: string | null;
  facts_json: string;
  kind: string;
  state: string;
  recognition_key: string;
  role: string;
  observation_id: number;
  parse_run_id: number;
  counterparty: string | null;
  provider_link_id: string | null;
}

/**
 * The single-key live recognised events of the given groups that can be one
 * side of a link: a pending row's event while it is authorized or retired
 * (`unknown`: a Vpass pending row leaves the display when the month's posted
 * capture arrives), a posted row's event while it is captured. A group is
 * `[account, source, statement period, usage month]` (`groupOf`): the
 * statement period when it names one, otherwise the usage month, which for
 * MyJCB matches every event of that month whatever its sidecar period. The
 * counterparty and a provider link id are read from the cited row to compare,
 * never stored.
 */
const GROUP_FACTS_SQL = `SELECT c.event_id,c.revision,c.account_id,c.source_id,c.statement_period,c.facts_json,
 r.kind,r.state,
 k.recognition_key,k.role,k.observation_id,k.parse_run_id,t.counterparty,
 CASE WHEN json_valid(t.extra_json) AND json_type(t.extra_json,'$._kogane.providerLinkId')='text'
   AND length(json_extract(t.extra_json,'$._kogane.providerLinkId')) BETWEEN 1 AND 256
  THEN json_extract(t.extra_json,'$._kogane.providerLinkId') END AS provider_link_id
FROM json_each(?1) g
JOIN card_purchase_recognitions c ON c.account_id=json_extract(g.value,'$[0]')
 AND c.source_id=json_extract(g.value,'$[1]')
 AND CASE WHEN json_extract(g.value,'$[2]') IS NOT NULL THEN c.statement_period=json_extract(g.value,'$[2]')
  ELSE (c.statement_period IS NULL OR c.source_id='myjcb')
   AND substr(json_extract(c.facts_json,'$.usageDate'),1,7)=json_extract(g.value,'$[3]') END
JOIN economic_event_revisions r ON r.event_id=c.event_id AND r.revision=c.revision AND r.superseded_by IS NULL
JOIN card_purchase_recognition_keys k ON k.event_id=c.event_id AND k.revision=c.revision
JOIN transaction_observations t ON t.id=k.observation_id
WHERE (SELECT count(*) FROM card_purchase_recognition_keys n WHERE n.event_id=c.event_id AND n.revision=c.revision)=1
 AND ((k.role='pending' AND r.state IN ('authorized','unknown')) OR (k.role='posted' AND r.state='captured'))
ORDER BY c.account_id,c.source_id,c.statement_period,c.event_id
LIMIT ?2`;

/** One recognised event as the matcher compares it, or null when its stored key or facts are unreadable. */
function matchFactOf(row: GroupFactRow): MatchFact | null {
  let key: unknown;
  let facts: unknown;
  try {
    key = JSON.parse(row.recognition_key);
    facts = JSON.parse(row.facts_json);
  } catch {
    return null;
  }
  if (
    !Array.isArray(key) ||
    key.length !== 5 ||
    typeof key[0] !== "string" ||
    typeof key[1] !== "string" ||
    typeof key[3] !== "string" ||
    !validCardPurchaseFacts(facts)
  )
    return null;
  const [sourceId, producerId, namespace, sourceAccount, externalId] = key as [
    string,
    string,
    string | null,
    string,
    string | null,
  ];
  return {
    ref: {
      kind: "transaction",
      id: `transaction:${row.observation_id}`,
      revision: `parse_run:${row.parse_run_id}`,
    },
    // The namespace of the reconciliation job (reconciliation-job.ts `factOf`).
    scope: {
      sourceId,
      credentialEpoch: `${producerId}/${namespace ?? "-"}`,
      accountNamespace: sourceAccount,
    },
    sourceAccount,
    externalId,
    identifierOrigin: "collector-fingerprint",
    providerLinkId: row.provider_link_id,
    settlementState: row.role === "pending" ? "pending" : "posted",
    quantity: facts.amount,
    occurred: { kind: "local-date", value: facts.usageDate, zone: null, basis: "provider" },
    counterparty: row.counterparty,
    statementPeriod: row.statement_period,
    ownerRef: null,
  };
}

/** `[account, source, statement period, usage month]`: the month only when there is no period. */
type Group = [string, string, string | null, string | null];

/**
 * The group a recognised event is paired in. Vpass: its statement period, or
 * its usage month when it has none. MyJCB: always its usage month. A MyJCB
 * pending row's label resolves to a payment month from its capture time
 * (`cardStatementPeriod`: `detailMonth-0` and `detailMonth-1`), and the
 * confirmed row of the same purchase carries the month its page names, but a
 * month the rule resolves wrongly (its day-16 switch is unverified,
 * docs/observations.md) would keep the two apart if they were grouped by
 * period. The usage date is the one
 * key both displays of a purchase share; the resolved periods still reach the
 * matcher, which admits a pair only when the posted usage day is inside its
 * matching window after the pending one, and claims `same_statement_period`
 * only when both sides have the same period.
 */
function groupOf(
  accountId: string,
  sourceId: string,
  period: string | null,
  usageDate: string,
): Group {
  const month = usageDate.slice(0, 7);
  if (sourceId === "myjcb") return [accountId, sourceId, null, month];
  return [accountId, sourceId, period, period === null ? month : null];
}

/** The idempotent proposal insert of the reconciliation job, as a statement. */
async function proposalWrite(
  proposal: ReconciliationProposal,
  now: string,
): Promise<{ id: string; digest: string; write: SqlWrite }> {
  const digest = await canonicalDigest(proposalIdentity(proposal));
  return {
    id: `rp_${digest}`,
    digest,
    write: {
      sql: `INSERT INTO reconciliation_proposals(id,kind,stage,target_refs_json,method,policy_release,
 rationale_codes_json,rejection_conditions_json,evidence_refs_json,status,decision_revision_id,proposal_digest,created_at)
 SELECT ?,?,?,?,?,?,?,?,?,'proposed',NULL,?,? WHERE NOT EXISTS(SELECT 1 FROM reconciliation_proposals WHERE proposal_digest=?)`,
      binds: [
        `rp_${digest}`,
        proposal.kind,
        proposal.stage,
        JSON.stringify(proposal.targetRefs),
        proposal.method,
        proposal.policyRelease,
        JSON.stringify(proposal.rationaleCodes),
        JSON.stringify(proposal.rejectionConditions),
        JSON.stringify(proposal.evidenceRefs),
        digest,
        now,
        digest,
      ],
    },
  };
}

/** A proposal the pending-link rule may take, with the card account and day it reads. */
interface EqualFactsPair {
  proposalId: string;
  accountId: string;
  usageDate: string;
}

/**
 * Pair the recognised pending and captured events of every group this
 * tick's page touched (`groupOf`), and write the candidates. Returns the
 * provider-linked proposals and the pairs the pending-link rule may take (a
 * retired pending event and a captured one with the same usage date, an
 * equal amount and an equal folded merchant), for the merge steps.
 */
async function candidatePass(
  db: D1Database,
  result: CardPurchaseSweepResult,
  rows: readonly CurrentCardUsageRow[],
  limits: { write: number; lookup: number },
  now: string,
): Promise<{ linked: string[]; equal: EqualFactsPair[]; limited: boolean }> {
  const limit = limits.write;
  const groups = new Map<string, Group>();
  for (const row of rows) {
    const fact = cardUsageFactOf(row);
    if (fact.accountId === null || fact.usageDate === null || !classifyCardUsage(fact).ok) continue;
    const entry = groupOf(fact.accountId, fact.sourceId, cardStatementPeriod(fact), fact.usageDate);
    groups.set(JSON.stringify(entry), entry);
  }
  if (groups.size === 0) return { linked: [], equal: [], limited: false };
  const facts = await page<GroupFactRow>(db, {
    sql: GROUP_FACTS_SQL,
    args: [JSON.stringify([...groups.values()]), CANDIDATE_READ_LIMIT + 1],
  });
  // A truncated read would pair a partial group; every group waits instead.
  if (facts.length > CANDIDATE_READ_LIMIT) {
    result.groupsSkipped += groups.size;
    return { linked: [], equal: [], limited: false };
  }
  const rowOf = new Map<string, GroupFactRow>();
  const byGroup = new Map<string, { size: number; kinds: Map<string, MatchFact[]> }>();
  for (const row of facts) {
    const fact = matchFactOf(row);
    if (fact === null || fact.occurred.kind !== "local-date") continue;
    rowOf.set(fact.ref.id, row);
    const key = JSON.stringify(
      groupOf(row.account_id, row.source_id, row.statement_period, fact.occurred.value),
    );
    const group = byGroup.get(key) ?? { size: 0, kinds: new Map<string, MatchFact[]>() };
    group.size += 1;
    // A purchase and a refund are never one event, so they are never paired.
    group.kinds.set(row.kind, [...(group.kinds.get(row.kind) ?? []), fact]);
    byGroup.set(key, group);
  }
  const proposals: ReconciliationProposal[] = [];
  for (const group of byGroup.values()) {
    if (group.size > CANDIDATE_GROUP_LIMIT) {
      result.groupsSkipped += 1;
      continue;
    }
    for (const members of group.kinds.values())
      for (const proposal of stageBProposals(members, DEFAULT_MATCH_OPTIONS))
        proposals.push(proposal);
  }
  const linked: string[] = [];
  const equal: EqualFactsPair[] = [];
  for (const proposal of proposals) {
    if (proposal.autoAcceptable) {
      linked.push((await proposalWrite(proposal, now)).id);
      continue;
    }
    // The rule's own checks (`pendingLinkVerdict`) decide; this only skips
    // the pairs it could never take, so most pairs cost it no read.
    const [left, right] = proposal.targetRefs;
    const pending = left === undefined ? undefined : rowOf.get(left.id);
    const posted = right === undefined ? undefined : rowOf.get(right.id);
    if (
      pending === undefined ||
      posted === undefined ||
      pending.state !== "unknown" ||
      posted.state !== "captured" ||
      !proposal.rationaleCodes.includes("amount_equal") ||
      !counterpartiesEqual(pending.counterparty, posted.counterparty)
    )
      continue;
    const usageDate = usageDateOf(pending);
    if (usageDate === null || usageDate !== usageDateOf(posted)) continue;
    equal.push({
      proposalId: (await proposalWrite(proposal, now)).id,
      accountId: pending.account_id,
      usageDate,
    });
  }
  // Only proposals not stored yet take the write budget, so the pairs a
  // group already proposed never starve its new ones. The stored ones are
  // looked up a bounded chunk at a time, until the budget is full.
  const writes: SqlWrite[] = [];
  for (let start = 0; start < proposals.length && writes.length < limit; start += limits.lookup) {
    const chunk = await Promise.all(
      proposals.slice(start, start + limits.lookup).map((proposal) => proposalWrite(proposal, now)),
    );
    const stored = new Set(
      (
        await page<{ proposal_digest: string }>(db, {
          sql: `SELECT proposal_digest FROM reconciliation_proposals
WHERE proposal_digest IN (SELECT value FROM json_each(?1))`,
          args: [JSON.stringify(chunk.map((candidate) => candidate.digest))],
        })
      ).map((row) => row.proposal_digest),
    );
    for (const candidate of chunk)
      if (writes.length < limit && !stored.has(candidate.digest)) writes.push(candidate.write);
  }
  if (writes.length > 0) {
    try {
      const results = await db.batch(
        writes.map((write) => db.prepare(write.sql).bind(...write.binds)),
      );
      result.proposed += results.filter((entry) => entry.meta.changes > 0).length;
    } catch {
      result.failed += 1;
    }
  }
  // A full budget may have left proposals of this page unwritten.
  return { linked, equal, limited: writes.length >= limit };
}

/** The usage date a recognised event's sidecar states, or null when unreadable. */
function usageDateOf(row: { facts_json: string }): string | null {
  try {
    const facts: unknown = JSON.parse(row.facts_json);
    return validCardPurchaseFacts(facts) ? facts.usageDate : null;
  } catch {
    return null;
  }
}

/**
 * The in-batch state of a pair the reconciliation lane accepted by rule and
 * nobody merged: ?1 the proposal, ?2 the relation kind, ?3 and ?4 its ends.
 * The triple's current status is read as the candidates read it
 * (`CANDIDATE_RELATIONS_SQL`): its newest decision by creation time and then
 * insertion order, so a proposal recorded after the acceptance does not hold
 * the merge back (ADR 0017's amendment of 2026-11-06).
 */
export const ACCEPTED_APART_GUARD_SQL = `EXISTS(SELECT 1 FROM reconciliation_proposals p JOIN decision_revisions d ON d.id=p.decision_revision_id
  WHERE p.id=? AND p.status='accepted' AND d.method='rule')
 AND (SELECT r.status FROM entity_relations r WHERE r.kind=? AND r.from_ref=? AND r.to_ref=?
  ORDER BY r.status<>'proposed' DESC,r.created_at DESC,r.rowid DESC LIMIT 1)='accepted'`;

/** A decision someone other than a rule recorded about either of two events (`event:<id>`). */
const REVIEWED_EVENT_SQL = `SELECT d.id FROM decision_revisions d
 WHERE d.subject_kind='relation' AND d.subject_ref IN (?,?) AND d.method<>'rule' LIMIT 1`;

/**
 * A decision someone other than a rule recorded about an earlier
 * pending-to-posted link of the same two events, bound as the pending
 * event's id and then the posted event's. A proposal and its triple name the
 * rows as `transaction:<observation id>`, and a re-anchored or revised event
 * cites a new observation, so the proposal of the same pair after a re-anchor
 * is a new proposal with a new triple; the earlier triples are found through
 * every observation either event's keys have cited, in any revision. A
 * rejection (or a withdrawal of a link no merge followed) is recorded on
 * `proposal:<id>` and, in the same batch, as a `rejected` row of the triple
 * with its own `manual` decision (`relationMutation`), never on either event,
 * so `REVIEWED_EVENT_SQL` alone does not see it. A `proposed` row of a triple
 * is a proposal, not a decision about it, and is not counted (ADR 0017's
 * amendment of 2026-11-06).
 *
 * Read from the pending event's keys by the primary key's event prefix, each
 * observation's triples by `entity_relations_from` and each triple's decision
 * by its key; the `CROSS JOIN`s keep that order (D1's planner has no
 * statistics), so the read is bounded by the two events' own history, never
 * by the store's. The binds are plain `?`, as the merge guard appends them
 * after its own.
 */
export const REVIEWED_PAIR_SQL = `SELECT d.id FROM card_purchase_recognition_keys a
 CROSS JOIN entity_relations r ON r.kind='${PENDING_POSTED_RELATION_KIND}' AND r.from_ref='transaction:'||a.observation_id
 CROSS JOIN decision_revisions d ON d.id=r.decision_revision_id
 WHERE a.event_id=? AND r.status<>'proposed' AND d.method<>'rule'
  AND r.to_ref IN (SELECT 'transaction:'||k.observation_id FROM card_purchase_recognition_keys k WHERE k.event_id=?)
 LIMIT 1`;

/**
 * A decision someone other than a rule recorded about a pending-to-posted link
 * of the same two provider rows, through any capture of them (CORE 0123,
 * `pending_posted_reviewed_rows`), bound as the pending event's id and then
 * the posted event's. A row there is `[source account, external id]` of each
 * end, the last two elements of a recognition key, so this finds what
 * `REVIEWED_PAIR_SQL` cannot: a review of a capture no key of either event
 * ever cited (a reconciliation-lane proposal of stage B before that lane
 * stopped pairing card rows) and a rejection recorded only on `proposal:`
 * (`decideProposal`), which writes no triple. Read from the pending event's
 * keys (all its revisions) by the pair index, so it is bounded by the
 * reviews of those rows.
 */
export const REVIEWED_ROWS_SQL = `SELECT x.decision_revision_id AS id FROM card_purchase_recognition_keys a
 CROSS JOIN pending_posted_reviewed_rows x
  ON x.pending_row=json_array(json_extract(a.recognition_key,'$[3]'),json_extract(a.recognition_key,'$[4]'))
 WHERE a.event_id=?
  AND x.posted_row IN (SELECT json_array(json_extract(k.recognition_key,'$[3]'),json_extract(k.recognition_key,'$[4]'))
   FROM card_purchase_recognition_keys k WHERE k.event_id=?)
 LIMIT 1`;

/** Whether a person or an MCP client has decided about either event or a link of their rows. */
async function reviewed(db: D1Database, pendingId: string, postedId: string): Promise<boolean> {
  const events = [`event:${pendingId}`, `event:${postedId}`];
  const pair = [pendingId, postedId];
  for (const query of [
    { sql: REVIEWED_EVENT_SQL, args: events },
    { sql: REVIEWED_PAIR_SQL, args: pair },
    { sql: REVIEWED_ROWS_SQL, args: pair },
  ])
    if ((await page<{ id: string }>(db, query)).length > 0) return true;
  return false;
}

/** The same three checks, for a batch's first statement: true while nobody has decided. */
function unreviewedGuard(pendingId: string, postedId: string): SqlWrite {
  return {
    sql: `NOT EXISTS(${REVIEWED_EVENT_SQL})\n AND NOT EXISTS(${REVIEWED_PAIR_SQL})\n AND NOT EXISTS(${REVIEWED_ROWS_SQL})`,
    binds: [`event:${pendingId}`, `event:${postedId}`, pendingId, postedId, pendingId, postedId],
  };
}

/**
 * The rule's `proposal:` decision, its relation decision and accepted triple
 * row, and the proposal's resolution, each written only once the merge's
 * decision exists.
 */
async function linkAcceptanceWrites(input: {
  proposalId: string;
  relation: { fromRef: string; toRef: string; evidenceRefs: readonly string[] };
  mergeDecision: string;
  reason: string;
  now: string;
}): Promise<SqlWrite[]> {
  const { proposalId, relation, mergeDecision, reason, now } = input;
  const proposalDecision = `dr_link_${await canonicalDigest({ proposalId, mergeDecision, kind: "proposal" })}`;
  const relationDecision = `dr_link_${await canonicalDigest({ proposalId, mergeDecision, kind: "relation" })}`;
  const relationId = `rel_link_${await canonicalDigest({ proposalId, mergeDecision })}`;
  const evidence = JSON.stringify(relation.evidenceRefs);
  const decision = (id: string, subject: string, after: string): SqlWrite => ({
    sql: `INSERT INTO decision_revisions(id,subject_kind,subject_ref,revision,decision_kind,method,actor_id,operation_id,reason,evidence_refs_json,previous_revision,superseded_by,created_at)
 SELECT ?,'relation',?,1,'accept','rule',?,NULL,?,?,NULL,NULL,?
 WHERE EXISTS(SELECT 1 FROM decision_revisions WHERE id=?) AND NOT EXISTS(SELECT 1 FROM decision_revisions WHERE id=?)`,
    binds: [id, subject, CARD_PURCHASE_ACTOR, reason, evidence, now, after, id],
  });
  return [
    decision(proposalDecision, proposalSubjectRef(proposalId), mergeDecision),
    decision(relationDecision, relationId, proposalDecision),
    {
      sql: `INSERT INTO entity_relations(id,kind,from_ref,to_ref,valid_from,valid_to,status,decision_revision_id,evidence_refs_json,created_at)
 SELECT ?,?,?,?,NULL,NULL,'accepted',?,?,? WHERE EXISTS(SELECT 1 FROM decision_revisions WHERE id=?)
 AND NOT EXISTS(SELECT 1 FROM entity_relations WHERE id=?)`,
      binds: [
        relationId,
        PENDING_POSTED_RELATION_KIND,
        relation.fromRef,
        relation.toRef,
        relationDecision,
        evidence,
        now,
        relationDecision,
        relationId,
      ],
    },
    {
      // The one permitted update on a proposal: name the decision that resolved it.
      sql: `UPDATE reconciliation_proposals SET status='accepted',decision_revision_id=?
 WHERE id=? AND status='proposed' AND EXISTS(SELECT 1 FROM decision_revisions WHERE id=?)`,
      binds: [proposalDecision, proposalId, proposalDecision],
    },
  ];
}

/**
 * Accept and merge a pair the provider itself linked, as one batch of rule
 * decisions (card purchase plan §1.1): the merge (statement 1 carries the
 * merge guard and the proposal's state), the `proposal:` decision, the
 * relation decision and row, and the proposal's resolution. A pair the
 * reconciliation lane already accepted by rule is merged without a second
 * acceptance. A heuristic pair is never merged here, whatever else agrees.
 *
 * The rule never overrides a reviewer: once a human decision is recorded
 * about either event (a reviewed merge or a withdrawal's split), or about an
 * earlier link of the same two events (a rejection, or the withdrawal of a
 * link no merge followed, `REVIEWED_PAIR_SQL`), the pair is left to review. Without this, a
 * rejected or withdrawn link would be merged as soon as either row is
 * re-anchored, because the re-anchored pair is a new proposal the provider
 * link makes `autoAcceptable` again.
 */
async function mergeLinked(
  db: D1Database,
  result: CardPurchaseSweepResult,
  proposalIds: readonly string[],
  at: WriteAt,
): Promise<void> {
  const { now } = at;
  const reader = readerOf(db);
  // A merged pair holds several keys and is no longer paired, so every id
  // here is a pair still apart.
  for (const proposalId of [...new Set(proposalIds)].slice(0, LINK_MERGE_LIMIT)) {
    const [candidate] = await loadPendingPostedCandidates(reader, { proposalId });
    if (candidate === undefined || !candidate.view.providerLinked) continue;
    const { view, pending, posted } = candidate;
    const open = view.actions.includes("accept");
    // Accepted by the reconciliation lane's rule and not merged yet.
    const acceptedApart =
      view.proposalStatus === "accepted" &&
      view.relationStatus === "accepted" &&
      !candidate.merged &&
      pending.holder !== null &&
      posted.holder !== null &&
      pending.holder.eventId !== posted.holder.eventId;
    if (!open && !acceptedApart) continue;
    const pendingId = pending.holder?.eventId ?? "";
    const postedId = posted.holder?.eventId ?? "";
    if (await reviewed(db, pendingId, postedId)) continue;
    const merge = await candidateMerge(reader, pending, posted, null);
    if (merge === null) {
      result.conflicts += 1;
      continue;
    }
    const relation = view.relation;
    const proposalState: SqlWrite = open
      ? {
          sql: "EXISTS(SELECT 1 FROM reconciliation_proposals WHERE id=? AND status='proposed')",
          binds: [proposalId],
        }
      : {
          sql: ACCEPTED_APART_GUARD_SQL,
          binds: [proposalId, PENDING_POSTED_RELATION_KIND, relation.fromRef, relation.toRef],
        };
    // Re-checked inside the batch: a review committed since the read above
    // leaves this merge unwritten.
    const unreviewed = unreviewedGuard(pendingId, postedId);
    const state: SqlWrite = {
      sql: `${proposalState.sql}\n AND ${unreviewed.sql}`,
      binds: [...proposalState.binds, ...unreviewed.binds],
    };
    // The seal and commit row end the merge's economic statements; the link's
    // proposal, relation and resolution rows below are not economic rows.
    const writes = cardPurchaseMergeWrites({
      merge,
      now,
      guard: state,
      identityEpoch: at.identityEpoch,
    });
    if (open)
      writes.push(
        ...(await linkAcceptanceWrites({
          proposalId,
          relation,
          mergeDecision: merge.draft.decisionRevisionId,
          reason: `${CARD_PURCHASE_POLICY}:provider-link`,
          now,
        })),
      );
    const outcome = await run(db, writes);
    if (outcome === "written") result.merged += 1;
    else if (outcome === "conflict") result.conflicts += 1;
    else result.failed += 1;
  }
}

/** The live recognised events of one card account on one usage date (`card_purchase_recognitions_usage_day`). */
const SAME_DAY_LIVE_SQL = `FROM card_purchase_recognitions c
 CROSS JOIN economic_event_revisions r ON r.event_id=c.event_id AND r.revision=c.revision AND r.superseded_by IS NULL
 WHERE c.account_id=? AND json_extract(c.facts_json,'$.usageDate')=?`;

/**
 * Every key row of the live recognised events of one card account on one
 * usage date, with the merchant of the row it cites: the input of the
 * pending-link rule's uniqueness check. Bounded by that day's events, through
 * the usage-day index; `?3` is the row limit plus one.
 */
export const SAME_DAY_EVENTS_SQL = `SELECT c.event_id,c.revision,c.facts_json,r.kind,r.state,r.unknown_reason,r.created_at,
 k.role,t.counterparty
FROM card_purchase_recognitions c
 CROSS JOIN economic_event_revisions r ON r.event_id=c.event_id AND r.revision=c.revision AND r.superseded_by IS NULL
 CROSS JOIN card_purchase_recognition_keys k ON k.event_id=c.event_id AND k.revision=c.revision
 CROSS JOIN transaction_observations t ON t.id=k.observation_id
 WHERE c.account_id=?1 AND json_extract(c.facts_json,'$.usageDate')=?2
 ORDER BY c.event_id,k.role
 LIMIT ?3`;

interface SameDayRow {
  event_id: string;
  revision: number;
  facts_json: string;
  kind: string;
  state: string;
  unknown_reason: string | null;
  created_at: string;
  role: string;
  counterparty: string | null;
}

/** The rows of one day grouped per event, or null when the read was cut or a sidecar is unreadable. */
function sameDayEvents(rows: readonly SameDayRow[]): SameDayEvent[] | null {
  if (rows.length > SAME_DAY_ROW_LIMIT) return null;
  const events = new Map<
    string,
    SameDayEvent & { roles: string[]; counterparties: (string | null)[] }
  >();
  for (const row of rows) {
    let facts: unknown;
    try {
      facts = JSON.parse(row.facts_json);
    } catch {
      return null;
    }
    if (!validCardPurchaseFacts(facts)) return null;
    const event = events.get(row.event_id) ?? {
      eventId: row.event_id,
      revision: row.revision,
      kind: row.kind,
      state: row.state,
      unknownReason: row.unknown_reason,
      createdAt: row.created_at,
      usageDate: facts.usageDate,
      amount: facts.amount,
      roles: [],
      counterparties: [],
    };
    event.roles.push(row.role);
    event.counterparties.push(row.counterparty);
    events.set(row.event_id, event);
  }
  return [...events.values()];
}

/**
 * The pending-link rule (`card-purchase-pending-link-v1`): accept and merge
 * each open equal-facts pair `pendingLinkVerdict` takes, as one batch of rule
 * decisions, exactly as a provider-linked pair is merged. Its first statement
 * also requires that nobody decided about either event or a link of their
 * rows (`unreviewedGuard`) and that the live events of the card account that
 * day are still the ones the verdict read, so an event recognised or merged
 * since leaves the merge unwritten.
 *
 * Only pairs whose proposal is still open are read, at most
 * `PENDING_LINK_CHECK_LIMIT` of them (by proposal id), and at most
 * `PENDING_LINK_LIMIT` merged. Returns whether work is left that a later pass
 * must come back for: a pair waiting for a complete recognition pass, a pair
 * the verdict took past the merge limit, or open pairs past the check limit on
 * a tick that merged something. The pass must not then end clean, or the gate
 * would hold before they are taken. Pairs refused for good never keep a pass
 * open, so the gate closes once nothing but them is left. Open pairs past the
 * check limit on a tick that merged nothing are counted (`linkUnchecked`) and
 * wait while the pairs ahead of them stay refused.
 */
async function mergeEqualFacts(
  db: D1Database,
  result: CardPurchaseSweepResult,
  pairs: readonly EqualFactsPair[],
  at: WriteAt,
  completedCycleStartedAt: string | null,
): Promise<boolean> {
  const { now } = at;
  const reader = readerOf(db);
  // Only open proposals take a check: a pair a reviewer closed stays on the
  // page's list every pass, and must not crowd out the ones behind it.
  const byId = new Map(pairs.map((pair) => [pair.proposalId, pair]));
  const open =
    byId.size === 0
      ? []
      : await page<{ id: string }>(db, {
          sql: `SELECT id FROM reconciliation_proposals
WHERE id IN (SELECT value FROM json_each(?1)) AND status='proposed' ORDER BY id`,
          args: [JSON.stringify([...byId.keys()])],
        });
  const unique = open.map((row) => byId.get(row.id)!);
  result.linkUnchecked += Math.max(0, unique.length - PENDING_LINK_CHECK_LIMIT);
  let left = false;
  let merged = 0;
  const refuse = (reason: PendingLinkRefusal) => {
    result.linkRefused[reason] = (result.linkRefused[reason] ?? 0) + 1;
  };
  for (const pair of unique.slice(0, PENDING_LINK_CHECK_LIMIT)) {
    const [candidate] = await loadPendingPostedCandidates(reader, { proposalId: pair.proposalId });
    // Open, still apart and shaped for a merge; a provider-linked pair is the other step's.
    if (
      candidate === undefined ||
      candidate.view.providerLinked ||
      !candidate.view.actions.includes("accept") ||
      candidate.pending.holder === null ||
      candidate.posted.holder === null
    )
      continue;
    const { view, pending, posted } = candidate;
    const pendingId = pending.holder!.eventId;
    const postedId = posted.holder!.eventId;
    const rows = await page<SameDayRow>(db, {
      sql: SAME_DAY_EVENTS_SQL,
      args: [pair.accountId, pair.usageDate, SAME_DAY_ROW_LIMIT + 1],
    });
    const events = sameDayEvents(rows);
    const verdict = pendingLinkVerdict({
      pendingEventId: pendingId,
      postedEventId: postedId,
      events,
      completedCycleStartedAt,
    });
    if (!verdict.ok) {
      refuse(verdict.reason);
      if (verdict.reason === "recognition_pass_pending") left = true;
      continue;
    }
    if (await reviewed(db, pendingId, postedId)) {
      refuse("reviewed");
      continue;
    }
    if (merged >= PENDING_LINK_LIMIT) {
      left = true;
      continue;
    }
    merged += 1;
    const merge = await candidateMerge(reader, pending, posted, null);
    if (merge === null) {
      result.conflicts += 1;
      continue;
    }
    const live = (events ?? []).map((event) => `${event.eventId}@${event.revision}`);
    const unreviewed = unreviewedGuard(pendingId, postedId);
    const state: SqlWrite = {
      sql: `EXISTS(SELECT 1 FROM reconciliation_proposals WHERE id=? AND status='proposed')
 AND ${unreviewed.sql}
 AND (SELECT count(*) ${SAME_DAY_LIVE_SQL})=?
 AND NOT EXISTS(SELECT 1 ${SAME_DAY_LIVE_SQL} AND c.event_id||'@'||c.revision NOT IN (SELECT value FROM json_each(?)))`,
      binds: [
        pair.proposalId,
        ...unreviewed.binds,
        pair.accountId,
        pair.usageDate,
        live.length,
        pair.accountId,
        pair.usageDate,
        JSON.stringify(live),
      ],
    };
    const writes = cardPurchaseMergeWrites({
      merge,
      now,
      guard: state,
      identityEpoch: at.identityEpoch,
    });
    writes.push(
      ...(await linkAcceptanceWrites({
        proposalId: pair.proposalId,
        relation: view.relation,
        mergeDecision: merge.draft.decisionRevisionId,
        reason: PENDING_LINK_REASON,
        now,
      })),
    );
    const outcome = await run(db, writes);
    if (outcome === "written") result.linked += 1;
    else if (outcome === "conflict") result.conflicts += 1;
    else result.failed += 1;
  }
  return left || (unique.length > PENDING_LINK_CHECK_LIMIT && result.linked > 0);
}

/**
 * One bounded tick: at most `RETIRE_LIMIT` stale keys retired, then at most
 * `SCAN_LIMIT` current rows read and `WRITE_LIMIT` events written, then the
 * candidates of the groups those rows belong to (at most
 * `CANDIDATE_WRITE_LIMIT` new proposals in one batch, the stored ones looked
 * up `CANDIDATE_LOOKUP_CHUNK` digests at a time, and `LINK_MERGE_LIMIT`
 * provider-linked merges). Re-running it over unchanged rows writes nothing:
 * every revision's decision id is a digest of its event, revision, content and
 * action, the live content digest already matches, and a proposal is keyed by
 * the matcher's own digest.
 *
 * Recognition waits a tick only when the retire pass filled its page and
 * retired every event on it, so a key change (a card ordinal, a parser
 * fingerprint) retires the old events before their replacements are
 * recognised and the captured total never counts one purchase twice. The wait
 * is bounded: every deferred tick takes `retireLimit` keys out of the live
 * authorized and captured set, and nothing refills that set while recognition,
 * its only writer, waits, so recognition runs again after at most
 * ceil(K / retireLimit) consecutive ticks, K being the keys that set held when
 * the wait began. A page with any conflict or failed batch never defers, so
 * keys this pass cannot retire never hold recognition back. A deferred tick
 * pairs nothing either: the candidate pass follows the page.
 */
export async function cardPurchaseSweep(
  db: D1Database,
  options: CardPurchaseSweepOptions = {},
): Promise<CardPurchaseSweepResult> {
  const now = options.now ?? new Date().toISOString();
  // Read once a tick. A rewrite declared after this read makes every batch of
  // the tick fail closed (identity_epoch_changed) until the next tick.
  const epoch = await db.prepare(CURRENT_IDENTITY_EPOCH_SQL).first<{ identity_epoch: string }>();
  if (!epoch) throw new Error("no identity epoch is declared");
  const at: WriteAt = { now, identityEpoch: epoch.identity_epoch };
  const retireLimit = bounded(options.retireLimit, RETIRE_LIMIT, STALE_CARD_PURCHASE_KEY_LIMIT);
  const result: CardPurchaseSweepResult = {
    scanned: 0,
    recognized: 0,
    revised: 0,
    reanchored: 0,
    retired: 0,
    skipped: {},
    conflicts: 0,
    failed: 0,
    deferred: false,
    proposed: 0,
    merged: 0,
    linked: 0,
    linkRefused: {},
    linkUnchecked: 0,
    groupsSkipped: 0,
  };
  if (await retirePass(db, result, retireLimit, at)) {
    result.deferred = true;
    return result;
  }
  const failedBeforeRecognition = result.failed;
  const { rows, cursor, next, finished, token } = await recognitionPass(
    db,
    result,
    {
      scan: bounded(options.scanLimit, SCAN_LIMIT, CARD_USAGE_PAGE_LIMIT),
      write: bounded(options.writeLimit, WRITE_LIMIT, Number.MAX_SAFE_INTEGER),
    },
    at,
  );
  const recognitionFailed = result.failed > failedBeforeRecognition;
  // The recognition cycle this tick belongs to and the last complete one
  // (CORE 0123), read before this tick can end a cycle, so a cycle is
  // complete for the rule only once a later tick reads it.
  const cycle = await db
    .prepare(
      "SELECT cycle_started_at,completed_cycle_started_at FROM card_purchase_scan_cursor WHERE singleton=?1",
    )
    .bind(1)
    .first<{ cycle_started_at: string | null; completed_cycle_started_at: string | null }>();
  // A step that throws is counted like a failed write rather than holding
  // the cursor on the page, so one page that keeps failing cannot stop
  // recognition of the rows after it.
  let linked: string[] = [];
  let equal: EqualFactsPair[] = [];
  let limited = false;
  let linksLeft = false;
  try {
    ({ linked, equal, limited } = await candidatePass(
      db,
      result,
      rows,
      {
        write: bounded(options.candidateWriteLimit, CANDIDATE_WRITE_LIMIT, CANDIDATE_WRITE_LIMIT),
        lookup: bounded(
          options.candidateLookupChunk,
          CANDIDATE_LOOKUP_CHUNK,
          CANDIDATE_LOOKUP_CHUNK,
        ),
      },
      now,
    ));
    await mergeLinked(db, result, linked, at);
    linksLeft = await mergeEqualFacts(
      db,
      result,
      equal,
      at,
      cycle?.completed_cycle_started_at ?? null,
    );
  } catch {
    result.failed += 1;
  }
  // Work left for later: a full candidate budget, links past the merge
  // limit, pending-link pairs waiting for a complete pass or past their
  // limit, or a failure (a retirement's included, conservatively). Those
  // rows are only reached again by a pass from the first row, so the pass
  // marks nothing clean (src/sweep-pass.ts).
  if (limited || new Set(linked).size > LINK_MERGE_LIMIT || linksLeft || result.failed > 0)
    await abandonSweepPass(db, "card_purchase_recognition", token);
  // The recognition cycle the pending-link rule waits for (CORE 0123). A
  // recognition batch that failed may have left a row unrecognised, so the
  // cycle this tick belongs to does not count. The rule's own merge batches
  // and the candidate step recognise nothing and leave the cycle alone.
  const seen = cycle?.cycle_started_at ?? null;
  if (recognitionFailed && seen !== null)
    await db
      .prepare(
        "UPDATE card_purchase_scan_cursor SET cycle_started_at=NULL WHERE singleton=1 AND cycle_started_at=?1",
      )
      .bind(seen)
      .run();
  // The tick that ends a cycle records its start in the same statement that
  // moves the cursor back to the first row, and only while the cursor and
  // the cycle are the ones it read: an overlapping tick that already ended
  // the cycle, or started the next one, is never taken for its end.
  let moved = false;
  if (finished && !recognitionFailed && seen !== null)
    moved =
      (
        await db
          .prepare(
            `UPDATE card_purchase_scan_cursor SET last_observation_id=?1,completed_cycle_started_at=cycle_started_at,
 cycle_started_at=NULL WHERE singleton=1 AND last_observation_id=?2 AND cycle_started_at=?3`,
          )
          .bind(next, cursor, seen)
          .run()
      ).meta.changes > 0;
  // Only now does the cursor leave the page: a tick cut off before here (or
  // one whose abandonment failed) reads the page again (recognition writes
  // nothing twice), so no page's candidates and merges are skipped by a pass
  // that then ends clean. The update is conditional on the value this tick read, so a tick
  // that overlapped this one and already moved the cursor is never pulled
  // back.
  if (!moved && next !== cursor)
    await db
      .prepare(
        "UPDATE card_purchase_scan_cursor SET last_observation_id=?1 WHERE singleton=1 AND last_observation_id=?2",
      )
      .bind(next, cursor)
      .run();
  if (finished) await finishSweepPass(db, "card_purchase_recognition", token);
  return result;
}
