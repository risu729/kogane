// Rule `securities-trade-auto-v1` (ADR 0157): the Processor keeps one `trade`
// event per execution SBI Securities lists. Which listing decides a trade date,
// and what a row says, is `packages/domain/src/securities-trade.ts`; the batch
// of one revision is `packages/storage-d1/src/atomic/securities-trade.ts`.
//
// A run compares two sets and writes the difference:
//
//   listed   the rows of the runs that decide some trade date;
//   live     the rule's events, one per row ever recognised.
//
// An event whose row is no longer listed is withdrawn when the same date lists
// a new row in its place; otherwise it stays, is counted (`unlisted`), and its
// date takes no new event. Withdrawals go first, and nothing is recognised in a
// run that could not write one of them: a changed row replaces the old one's
// event and never stands beside it (INV06). A listed row that cannot be read is
// counted by a closed reason, and its event, if it has one, stays.
//
// What a run reads: only its marks while no execution listing was identified or
// published and no account, instrument or identity epoch was added since the
// last run (`securities_trade_cursor`, migration 0185). Otherwise the newest
// `SECURITIES_TRADE_WINDOWS` listings of each market by index, the rows of the
// ones that decide a date, and the rule's events. An older listing is not read:
// its dates are then not judged, so nothing changes there.
import type { CommandStore } from "../../../packages/application/src/command/contract.ts";
import { d1CommandStore } from "../../../packages/application/src/index.ts";
import {
  parseConsumptionKey,
  type ConsumptionKey,
} from "../../../packages/domain/src/economic-contract.ts";
import type { SourceFactRef } from "../../../packages/domain/src/events.ts";
import {
  judgedDates,
  judgingRun,
  readSecuritiesTrade,
  replacedDates,
  SECURITIES_TRADE_LISTINGS,
  SECURITIES_TRADE_MARKETS,
  SECURITIES_TRADE_SOURCE,
  securitiesTradeDay,
  securitiesTradeDigest,
  securitiesTradeEventId,
  type SecuritiesTradeContent,
  type SecuritiesTradeMarket,
  type SecuritiesTradeSkip,
} from "../../../packages/domain/src/securities-trade.ts";
import { securitiesTradeWrites } from "../../../packages/storage-d1/src/atomic/securities-trade.ts";

/** The producer whose rows count; another one's captures give the same execution another key. */
export const SECURITIES_TRADE_PRODUCER = "collector-sbi-securities";
/** Revisions one run writes at most; the rest wait for the next run. */
export const SECURITIES_TRADE_PER_RUN = 10;
/**
 * The newest listings read per market. A run of the whole period stores about
 * 13, and the collector reads the whole period at least twice a month.
 */
const SECURITIES_TRADE_WINDOWS = 300;
/**
 * What this release reads, stored with the cursor. Change it with every change
 * that reads more rows or reads them differently: the next run then judges
 * every listed row again.
 */
export const SECURITIES_TRADE_READS = "securities-trade-auto-v1";

export const SECURITIES_TRADE_MARKS_SQL = `SELECT
 (SELECT coalesce(max(rowid),0) FROM identity_run_seals) AS seals,
 (SELECT coalesce(max(id),0) FROM publication_events) AS publications,
 (SELECT coalesce(max(rowid),0) FROM account_mappings) AS accounts,
 (SELECT coalesce(max(rowid),0) FROM instrument_mappings) AS instruments,
 (SELECT coalesce(max(ordinal),0) FROM economic_identity_epochs) AS epoch,
 (SELECT identity_epoch FROM economic_identity_epochs WHERE ordinal=(SELECT max(ordinal) FROM economic_identity_epochs)) AS identity_epoch`;
export const SECURITIES_TRADE_CURSOR_SQL =
  "SELECT seals,publications,accounts,instruments,epoch,reads FROM securities_trade_cursor WHERE singleton=1";
const ADVANCE_SQL =
  "UPDATE securities_trade_cursor SET seals=?,publications=?,accounts=?,instruments=?,epoch=?,reads=? WHERE singleton=1";

/**
 * Whether a listing of the parsers `?3` was identified in the seal rowid range
 * (`?1`,`?2`], or published in the publication id range (`?4`,`?5`]: a release
 * change publishes parses that were identified before.
 */
export const SECURITIES_TRADE_TOUCHED_SQL = `SELECT EXISTS(SELECT 1 FROM identity_run_seals s
 CROSS JOIN identity_runs r ON r.id=s.identity_run_id
 CROSS JOIN parse_runs p ON p.id=r.parse_run_id
 WHERE s.rowid>?1 AND s.rowid<=?2 AND p.parser_name IN (SELECT value FROM json_each(?3)))
 OR EXISTS(SELECT 1 FROM publication_events e WHERE e.id>?4 AND e.id<=?5
  AND e.parser_name IN (SELECT value FROM json_each(?3))) AS touched`;

/**
 * The newest `?4` listings of dataset `?1` for producer `?3` that state the
 * period they asked for, with the parse by parser `?2` to read: null unless it
 * is published, has no warning (a cut page is one) and was identified.
 */
export const SECURITIES_TRADE_WINDOWS_SQL = `WITH recent AS MATERIALIZED (
 SELECT a.id,a.fetch_run_id,a.artifact_key,coalesce(a.fetched_at_ms,a.recorded_at_ms) AS captured_at_ms
 FROM fetch_artifacts a
 WHERE a.source_id='${SECURITIES_TRADE_SOURCE}' AND a.dataset=?1 AND coalesce(a.fetched_at_ms,a.recorded_at_ms) IS NOT NULL
 ORDER BY coalesce(a.fetched_at_ms,a.recorded_at_ms) DESC,a.id DESC LIMIT ?4
)
SELECT recent.fetch_run_id,recent.captured_at_ms,g.start_value,g.end_value,
 (SELECT p.id FROM published_parse_runs pub CROSS JOIN parse_runs p ON p.id=pub.parse_run_id
  WHERE pub.fetch_artifact_id=recent.id AND pub.parser_name=?2 AND p.warnings_json='[]'
  AND EXISTS(SELECT 1 FROM identity_runs r CROSS JOIN identity_run_seals s ON s.identity_run_id=r.id WHERE r.parse_run_id=p.id)) AS parse_run_id
FROM recent
 CROSS JOIN fetch_runs fr ON fr.id=recent.fetch_run_id AND fr.producer_id=?3
 CROSS JOIN fetch_run_ranges g ON g.fetch_run_id=recent.fetch_run_id AND g.range_key=recent.artifact_key||':requested'
WHERE g.range_kind='requested' AND g.precision='date' AND g.start_inclusive=1 AND g.end_inclusive=1
 AND g.start_value IS NOT NULL AND g.end_value IS NOT NULL
ORDER BY recent.captured_at_ms DESC,recent.id DESC`;

/** Every row of the parses `?1`, with its key and the current mapping of its security. */
export const SECURITIES_TRADE_ROWS_SQL = `WITH parses AS MATERIALIZED (
 SELECT w.value AS parse_run_id,(SELECT r.id FROM identity_runs r CROSS JOIN identity_run_seals s ON s.identity_run_id=r.id
  WHERE r.parse_run_id=w.value ORDER BY r.policy_version DESC LIMIT 1) AS identity_run_id
 FROM json_each(?1) w
)
SELECT t.id,t.parse_run_id,fr.id AS fetch_run_id,t.as_of,t.extra_json,
 json_array(a.source_id,fr.producer_id,ses.external_id_namespace,t.source_account,t.external_id) AS consumption_key,
 u.identifier_id,m.revision AS mapping_revision,m.status AS mapping_status
FROM parses
 CROSS JOIN transaction_observations t ON t.parse_run_id=parses.parse_run_id
 CROSS JOIN parse_runs p ON p.id=t.parse_run_id
 CROSS JOIN fetch_artifacts a ON a.id=p.fetch_artifact_id
 CROSS JOIN fetch_runs fr ON fr.id=a.fetch_run_id
 CROSS JOIN acquisition_sessions ses ON ses.id=fr.acquisition_session_id
 LEFT JOIN identity_observations o ON o.identity_run_id=parses.identity_run_id AND o.kind='transaction' AND o.observation_id=t.id
 LEFT JOIN identity_instrument_uses u ON u.identity_observation_id=o.id AND u.role='security'
 LEFT JOIN instrument_mappings m ON m.identifier_id=u.identifier_id
  AND m.revision=(SELECT max(n.revision) FROM instrument_mappings n WHERE n.identifier_id=u.identifier_id)
WHERE t.external_id<>'' AND t.as_of IS NOT NULL
ORDER BY t.id`;

/** The account each source account reference of `?2` (JSON texts) is mapped to, for producer `?1`. */
export const SECURITIES_TRADE_ACCOUNTS_SQL = `SELECT s.id,s.reference_json,m.account_id,m.revision,m.status
FROM json_each(?2) w
 CROSS JOIN source_accounts s ON s.source_id='${SECURITIES_TRADE_SOURCE}' AND s.producer_id=?1 AND s.reference_json=w.value
 CROSS JOIN account_mappings m ON m.source_account_id=s.id
  AND m.revision=(SELECT max(n.revision) FROM account_mappings n WHERE n.source_account_id=s.id)`;

/** The live revision of every trade event, withdrawn ones included, with the claim it holds. */
export const SECURITIES_TRADE_HEADS_SQL = `SELECT r.event_id,r.revision,r.effective_time_json,r.evidence_support_json,s.content_digest,c.consumption_key
FROM economic_event_revisions r
 CROSS JOIN economic_revision_seals s ON s.event_id=r.event_id AND s.revision=r.revision
 LEFT JOIN economic_claims c ON c.event_id=r.event_id AND c.revision=r.revision AND c.book='security-quantity'
WHERE r.kind='trade' AND r.superseded_by IS NULL`;

/**
 * True only while the listing that decided is still the published one and no
 * account, instrument or identity epoch was added since the run read them.
 */
export const SECURITIES_TRADE_GUARD_SQL = `(SELECT coalesce(max(rowid),0) FROM account_mappings)=?
 AND (SELECT coalesce(max(rowid),0) FROM instrument_mappings)=?
 AND (SELECT coalesce(max(ordinal),0) FROM economic_identity_epochs)=?
 AND NOT EXISTS(SELECT 1 FROM json_each(?) w WHERE NOT EXISTS(SELECT 1 FROM published_parse_runs pub WHERE pub.parse_run_id=w.value))`;

interface Marks {
  seals: number;
  publications: number;
  accounts: number;
  instruments: number;
  epoch: number;
}
interface WindowRow {
  fetch_run_id: number;
  captured_at_ms: number;
  parse_run_id: number | null;
  start_value: string;
  end_value: string;
}
interface ListedRow {
  id: number;
  parse_run_id: number;
  fetch_run_id: number;
  as_of: string;
  extra_json: string;
  consumption_key: string;
  identifier_id: string | null;
  mapping_revision: number | null;
  mapping_status: string | null;
}
interface AccountRow {
  id: string;
  reference_json: string;
  account_id: string;
  revision: number;
  status: string;
}
interface HeadRow {
  event_id: string;
  revision: number;
  effective_time_json: string;
  evidence_support_json: string;
  content_digest: string;
  consumption_key: string | null;
}

export interface SecuritiesTradeAutoResult {
  /** Rows of the listings that decide their own trade date. */
  listed: number;
  recognized: number;
  /** An event whose account, security or identity epoch moved, written again. */
  revised: number;
  withdrawn: number;
  /** Events kept although the listing that decides their date no longer lists their row. */
  unlisted: number;
  /** Batches that wrote nothing: something the run read had changed, or a trigger refused it. */
  refused: number;
  /** Listed rows that are no event, by closed reason. */
  skipped: Partial<Record<SecuritiesTradeSkip, number>>;
}

/** A row that is decided, with the listing that decided it. */
interface DecidedRow {
  market: SecuritiesTradeMarket;
  row: ListedRow;
  key: ConsumptionKey;
  /** The parses of the run that decided. */
  parses: readonly number[];
}
interface Listing {
  judged: Map<number, number | null>;
  /** The deciding runs' parses, by run. */
  parses: Map<number, number[]>;
}
type Outcome = "recognized" | "revised" | "withdrawn";
interface Write {
  outcome: Outcome;
  market: SecuritiesTradeMarket;
  /** The trade date. */
  date: string;
  content: SecuritiesTradeContent;
  head: HeadRow | null;
  row: ListedRow | null;
  parses: readonly number[];
}

const RESOLVED = new Set(["identified", "provider-local"]);

export async function securitiesTradeAutoLane(
  db: D1Database,
  now: string = new Date().toISOString(),
): Promise<SecuritiesTradeAutoResult> {
  const result: SecuritiesTradeAutoResult = {
    listed: 0,
    recognized: 0,
    revised: 0,
    withdrawn: 0,
    unlisted: 0,
    refused: 0,
    skipped: {},
  };
  const store = d1CommandStore(db);
  const marks = await store.first<Marks & { identity_epoch: string }>(SECURITIES_TRADE_MARKS_SQL);
  const cursor = await store.first<Marks & { reads: string }>(SECURITIES_TRADE_CURSOR_SQL);
  if (marks === null || cursor === null) return result;
  const all =
    cursor.reads !== SECURITIES_TRADE_READS ||
    marks.accounts !== cursor.accounts ||
    marks.instruments !== cursor.instruments ||
    marks.epoch !== cursor.epoch;
  if (marks.seals === cursor.seals && marks.publications === cursor.publications && !all)
    return result;
  const touched =
    all ||
    (
      await store.first<{ touched: number }>(SECURITIES_TRADE_TOUCHED_SQL, [
        cursor.seals,
        marks.seals,
        JSON.stringify(SECURITIES_TRADE_MARKETS.map((at) => SECURITIES_TRADE_LISTINGS[at].parser)),
        cursor.publications,
        marks.publications,
      ])
    )?.touched === 1;
  if (touched && !(await reconcile(store, marks, now, result))) return result;
  await store.batch([
    {
      sql: ADVANCE_SQL,
      binds: [
        marks.seals,
        marks.publications,
        marks.accounts,
        marks.instruments,
        marks.epoch,
        SECURITIES_TRADE_READS,
      ],
    },
  ]);
  return result;
}

/** Writes the difference. False when the next run must read again. */
async function reconcile(
  store: CommandStore,
  marks: Marks & { identity_epoch: string },
  now: string,
  result: SecuritiesTradeAutoResult,
): Promise<boolean> {
  const listings = new Map<SecuritiesTradeMarket, Listing>();
  const decided: DecidedRow[] = [];
  for (const market of SECURITIES_TRADE_MARKETS) {
    const listing = await readListing(store, market);
    listings.set(market, listing);
    decided.push(...(await decidedRows(store, market, listing)));
  }
  result.listed = decided.length;
  const heads = new Map(
    (await store.all<HeadRow>(SECURITIES_TRADE_HEADS_SQL)).map((head) => [head.event_id, head]),
  );
  const { writes, listed } = await wantedWrites(
    store,
    decided,
    heads,
    marks.identity_epoch,
    result,
  );
  const { withdrawals, held } = withdrawnWrites(
    heads,
    listed,
    listings,
    writes,
    marks.identity_epoch,
  );
  result.unlisted = held.length;
  // A date that keeps an unlisted event takes no new one: it may be the same execution.
  const kept = new Set(held);
  const allowed = writes.filter(
    (write) => write.outcome !== "recognized" || !kept.has(`${write.market}:${write.date}`),
  );
  return apply(store, withdrawals, allowed, marks, now, result);
}

async function readListing(store: CommandStore, market: SecuritiesTradeMarket): Promise<Listing> {
  const { dataset, parser } = SECURITIES_TRADE_LISTINGS[market];
  const windows = await store.all<WindowRow>(SECURITIES_TRADE_WINDOWS_SQL, [
    dataset,
    parser,
    SECURITIES_TRADE_PRODUCER,
    SECURITIES_TRADE_WINDOWS,
  ]);
  const judged = judgedDates(
    windows.map((window) => ({
      fetchRunId: window.fetch_run_id,
      capturedAtMs: window.captured_at_ms,
      from: window.start_value,
      to: window.end_value,
      usable: window.parse_run_id !== null,
    })),
  );
  const deciding = new Set(judged.values());
  const parses = new Map<number, number[]>();
  for (const window of windows)
    if (window.parse_run_id !== null && deciding.has(window.fetch_run_id))
      parses.set(window.fetch_run_id, [
        ...(parses.get(window.fetch_run_id) ?? []),
        window.parse_run_id,
      ]);
  return { judged, parses };
}

/** The rows of the deciding runs, each only where its own run decides its date; one per key. */
async function decidedRows(
  store: CommandStore,
  market: SecuritiesTradeMarket,
  listing: Listing,
): Promise<DecidedRow[]> {
  const parses = [...listing.parses.values()].flat();
  if (parses.length === 0) return [];
  const rows = new Map<string, DecidedRow>();
  for (const row of await store.all<ListedRow>(SECURITIES_TRADE_ROWS_SQL, [
    JSON.stringify(parses),
  ])) {
    const key = parseConsumptionKey(row.consumption_key);
    if (key !== null && judgingRun(listing.judged, row.as_of) === row.fetch_run_id)
      rows.set(row.consumption_key, {
        market,
        row,
        key,
        parses: listing.parses.get(row.fetch_run_id) ?? [],
      });
  }
  return [...rows.values()];
}

/** The writes that make every listed row's event say what the row says, and the ids of those events. */
async function wantedWrites(
  store: CommandStore,
  decided: readonly DecidedRow[],
  heads: ReadonlyMap<string, HeadRow>,
  identityEpoch: string,
  result: SecuritiesTradeAutoResult,
): Promise<{ writes: Write[]; listed: Set<string> }> {
  const listed = new Set<string>();
  const readings = decided.map((entry) => ({
    ...entry,
    reading: readSecuritiesTrade(entry.market, entry.row.as_of, JSON.parse(entry.row.extra_json)),
  }));
  const references = new Set(
    readings.flatMap(({ reading }) => (reading.ok ? [JSON.stringify(reading.trade.custody)] : [])),
  );
  const accounts = new Map(
    (
      await store.all<AccountRow>(SECURITIES_TRADE_ACCOUNTS_SQL, [
        SECURITIES_TRADE_PRODUCER,
        JSON.stringify([...references]),
      ])
    ).map((account) => [account.reference_json, account]),
  );
  const writes: Write[] = [];
  const skip = (code: SecuritiesTradeSkip) => {
    result.skipped[code] = (result.skipped[code] ?? 0) + 1;
  };
  for (const { market, row, key, parses, reading } of readings) {
    const eventId = await securitiesTradeEventId(key);
    listed.add(eventId);
    if (!reading.ok) {
      skip(reading.skip);
      continue;
    }
    const { trade } = reading;
    const account = accounts.get(JSON.stringify(trade.custody));
    if (account === undefined || !RESOLVED.has(account.status)) {
      skip("account_unresolved");
      continue;
    }
    if (
      row.identifier_id === null ||
      row.mapping_revision === null ||
      !RESOLVED.has(row.mapping_status ?? "")
    ) {
      skip("instrument_unresolved");
      continue;
    }
    const head = heads.get(eventId) ?? null;
    const content = (revision: number): SecuritiesTradeContent => ({
      eventId,
      revision,
      identityEpoch,
      executed: {
        subjectRef: `account:${account.account_id}`,
        unitRef: row.identifier_id!,
        quantity: trade.quantity,
        side: trade.side,
        tradeDate: securitiesTradeDay(trade.tradeDate),
        settlementDate: securitiesTradeDay(trade.settlementDate),
        key,
        pins: {
          [`account_mapping:${account.id}`]: account.revision,
          [`instrument_mapping:${row.identifier_id!}`]: row.mapping_revision!,
        },
      },
    });
    if (
      head !== null &&
      head.content_digest === (await securitiesTradeDigest(content(head.revision)))
    )
      continue;
    writes.push({
      outcome: head?.consumption_key ? "revised" : "recognized",
      market,
      date: row.as_of,
      content: content((head?.revision ?? 0) + 1),
      head,
      row,
      parses,
    });
  }
  return { writes, listed };
}

/**
 * Of the live events whose trade date is decided by a run that does not list
 * their row: the withdrawals, and the `market:date` of every one that is kept.
 */
function withdrawnWrites(
  heads: ReadonlyMap<string, HeadRow>,
  listed: ReadonlySet<string>,
  listings: ReadonlyMap<SecuritiesTradeMarket, Listing>,
  writes: readonly Write[],
  identityEpoch: string,
): { withdrawals: Write[]; held: string[] } {
  const missing: Write[] = [];
  for (const head of heads.values()) {
    if (head.consumption_key === null || listed.has(head.event_id)) continue;
    const key = parseConsumptionKey(head.consumption_key);
    const market = SECURITIES_TRADE_MARKETS.find(
      (at) => key !== null && key[3] === `${SECURITIES_TRADE_SOURCE}:${at}`,
    );
    const listing = market === undefined ? undefined : listings.get(market);
    const date = (JSON.parse(head.effective_time_json) as { value?: unknown }).value;
    if (market === undefined || listing === undefined || typeof date !== "string") continue;
    const run = judgingRun(listing.judged, date);
    if (run === null) continue;
    missing.push({
      outcome: "withdrawn",
      market,
      date,
      content: {
        eventId: head.event_id,
        revision: head.revision + 1,
        identityEpoch,
        executed: null,
      },
      head,
      row: null,
      parses: listing.parses.get(run) ?? [],
    });
  }
  const withdrawals: Write[] = [];
  const held: string[] = [];
  for (const market of SECURITIES_TRADE_MARKETS) {
    const gone = missing.filter((write) => write.market === market);
    const fresh = writes.filter(
      (write) => write.market === market && write.outcome === "recognized",
    );
    const replaced = replacedDates(
      gone.map((write) => write.date),
      fresh.map((write) => write.date),
    );
    for (const write of gone)
      if (replaced.has(write.date)) withdrawals.push(write);
      else held.push(`${market}:${write.date}`);
  }
  return { withdrawals, held };
}

/**
 * Withdrawals, then the rest. False when the next run must read again: the cap
 * was reached with writes left, or a batch was refused. A batch that fails does
 * not keep the others from being written; the lane fails after them.
 */
async function apply(
  store: CommandStore,
  withdrawals: readonly Write[],
  writes: readonly Write[],
  marks: Marks,
  now: string,
  result: SecuritiesTradeAutoResult,
): Promise<boolean> {
  const failures: unknown[] = [];
  let written = 0;
  let complete = true;
  for (const group of [withdrawals, writes]) {
    // Nothing is recognised beside an event that should be gone.
    if (!complete || failures.length > 0) break;
    for (const write of group) {
      if (written === SECURITIES_TRADE_PER_RUN) {
        complete = false;
        break;
      }
      try {
        if (await writeOne(store, write, marks, now)) {
          result[write.outcome] += 1;
          written += 1;
        } else {
          result.refused += 1;
          complete = false;
        }
      } catch (error) {
        failures.push(error);
      }
    }
  }
  if (failures.length > 0) throw failures[0];
  return complete;
}

async function writeOne(
  store: CommandStore,
  write: Write,
  marks: Marks,
  now: string,
): Promise<boolean> {
  const { head, row, content } = write;
  const held = head?.consumption_key ? parseConsumptionKey(head.consumption_key) : null;
  const writes = await securitiesTradeWrites({
    content,
    head:
      head === null
        ? null
        : {
            revision: head.revision,
            effectiveTime: JSON.parse(head.effective_time_json),
            evidence: JSON.parse(head.evidence_support_json) as SourceFactRef[],
            claim: held === null ? null : { book: "security-quantity", key: held },
          },
    row: row === null ? null : { observationId: row.id, parseRunId: row.parse_run_id },
    precondition: {
      sql: SECURITIES_TRADE_GUARD_SQL,
      binds: [marks.accounts, marks.instruments, marks.epoch, JSON.stringify(write.parses)],
    },
    now,
  });
  try {
    // The decision row is the first statement and every later one names it.
    return ((await store.batch(writes))[0]?.changes ?? 0) > 0;
  } catch (error) {
    // CORE 0070 refused the batch and D1 rolled it back whole: another writer
    // took the row, or an identity epoch began. Anything else fails the lane.
    if (error instanceof Error && GUARD_REFUSAL.test(error.message)) return false;
    throw error;
  }
}
const GUARD_REFUSAL = /\b(?:economic_claim_held|identity_epoch_changed)\b/u;
