// The second evidence of rule `own-transfer-auto-v1` (ADR 0154, amendment on
// transfers between two banks): an SMBC row and an SBI Shinsei row that name
// the same account holder on the other side (`statedHolder`), on one day, of
// one amount, over one route.
//
// A name says who, not which transfer, nor whose name it is. So a pair is given
// to the engine only when
// - it is the one debit and the one credit of its day, amount, holder and route
//   over both banks, rows an event already claimed included;
// - every account of the two banks was captured on a later day, so no further
//   row of that day can still appear;
// - the holder is established as the owner: such pairs exist in both directions,
//   from SMBC to SBI Shinsei and back. Paying another person and being paid back
//   the same amount on the same day looks like a pair in one direction only.
//   A pair a person withdrew is no evidence.
//
// What a run reads: of newly sealed parses, whether a holder row no event
// claimed was captured for the first time or posted in the last
// `HOLDER_RECENT_DAYS` days. Only then, or while a pair waits, it reads every holder row of both banks,
// one index seek per provider reference and never per capture.
import type { CommandStore } from "../../../packages/application/src/command/contract.ts";
import { HOLDER_TEXTS, statedHolder } from "../../../packages/domain/src/stated-counterpart.ts";
import { decimalFromString } from "../../../packages/domain/src/values.ts";

/** Days an unclaimed holder row is looked at again after its first capture. */
export const HOLDER_RECENT_DAYS = 45;
/** Source rows one statement asks for. */
const REFS_PER_READ = 100;
const DAY_MS = 86_400_000;

/** `t.description` starts with one of the known texts (closed constants, no input). */
const HOLDER_ROW = `t.external_id>'' AND (${[...new Set(HOLDER_TEXTS.map((text) => text.prefix))]
  .map((prefix) => `substr(t.description,1,${[...prefix].length})='${prefix}'`)
  .join(" OR ")})`;

/**
 * Whether the parses of parser `?3` and producer `?4` whose identity was sealed
 * in the rowid range (`?1`,`?2`] hold a holder row no cash-movement event ever
 * claimed that was posted on `?5` or later, or that no earlier published
 * capture of that parser and producer holds.
 */
export const HOLDER_TOUCHED_SQL = `WITH parses AS MATERIALIZED (
 SELECT DISTINCT p.id,a.source_id,ses.external_id_namespace FROM identity_run_seals s
  CROSS JOIN identity_runs r ON r.id=s.identity_run_id
  CROSS JOIN parse_runs p ON p.id=r.parse_run_id
  CROSS JOIN fetch_artifacts a ON a.id=p.fetch_artifact_id
  CROSS JOIN fetch_runs fr ON fr.id=a.fetch_run_id
  CROSS JOIN acquisition_sessions ses ON ses.id=fr.acquisition_session_id
 WHERE s.rowid>?1 AND s.rowid<=?2 AND p.parser_name=?3 AND fr.producer_id=?4
)
SELECT EXISTS(SELECT 1 FROM parses CROSS JOIN transaction_observations t ON t.parse_run_id=parses.id
 WHERE ${HOLDER_ROW}
  AND NOT EXISTS(SELECT 1 FROM economic_claims x WHERE x.book='cash-movement'
   AND x.consumption_key=json_array(parses.source_id,?4,parses.external_id_namespace,t.source_account,t.external_id))
  AND (t.as_of>=?5 OR NOT EXISTS(
   SELECT 1 FROM transaction_observations e INDEXED BY transaction_observations_provider_row
    CROSS JOIN parse_runs ep ON ep.id=e.parse_run_id AND ep.parser_name=?3 AND ep.status='ok'
    CROSS JOIN published_parse_runs pub ON pub.parse_run_id=ep.id
    CROSS JOIN fetch_artifacts ea ON ea.id=ep.fetch_artifact_id
    CROSS JOIN fetch_runs efr ON efr.id=ea.fetch_run_id AND efr.producer_id=?4
   WHERE e.source_account=t.source_account AND e.external_id=t.external_id AND e.id<t.id))) AS touched`;

/**
 * The holder rows among the references `picked(id)` of a walk over parser `?3`'s
 * accounts (`OWN_TRANSFER_HOLDER_WALK_SQL`), each at its newest capture. A
 * reference counts when that capture or the one the walk found prints a holder.
 */
export const HOLDER_WALKED_ROWS = `SELECT n.source_account,n.external_id,n.description,n.amount_text,n.currency,n.as_of,n.extra_json
FROM picked CROSS JOIN transaction_observations t ON t.id=picked.id
 CROSS JOIN transaction_observations n ON n.id=(
  SELECT e.id FROM transaction_observations e INDEXED BY transaction_observations_provider_row
   CROSS JOIN parse_runs p ON p.id=e.parse_run_id AND p.parser_name=?3
  WHERE e.source_account=t.source_account AND e.external_id=t.external_id ORDER BY e.id DESC LIMIT 1)
WHERE (${HOLDER_ROW}) OR (${HOLDER_ROW.replaceAll("t.", "n.")})
ORDER BY n.source_account,n.external_id`;

/**
 * When the newest complete run of source `?1` and producer `?2` started: it
 * ended without any failure, so it read every account, and every artifact of
 * dataset `?3` it stored has a published parse by `?4`.
 */
export const HOLDER_COMPLETE_RUN_SQL = `SELECT rr.started_at_ms AS started_at_ms
FROM fetch_runs fr CROSS JOIN fetch_run_reports rr ON rr.fetch_run_id=fr.id
WHERE fr.source_id=?1 AND fr.producer_id=?2 AND rr.report_kind='terminal' AND rr.normalized_outcome='success'
 AND EXISTS(SELECT 1 FROM fetch_artifacts a WHERE a.fetch_run_id=fr.id AND a.dataset=?3)
 AND NOT EXISTS(SELECT 1 FROM fetch_artifacts a WHERE a.fetch_run_id=fr.id AND a.dataset=?3
  AND NOT EXISTS(SELECT 1 FROM parse_runs p CROSS JOIN published_parse_runs pub ON pub.parse_run_id=p.id
   WHERE p.fetch_artifact_id=a.id AND p.parser_name=?4 AND p.status='ok'))
ORDER BY fr.id DESC LIMIT 1`;

/** What the holder step reads of a stored row. */
interface HolderText {
  source_account: string;
  external_id: string;
  description: string | null;
  amount_text: string | null;
  currency: string | null;
  as_of: string | null;
  extra_json: string;
}
/** A row at its newest published capture (`OWN_TRANSFER_AUTO_ROWS_SQL`). */
export interface HolderRow extends HolderText {
  captured_at_ms: number;
  /** A cash-movement event ever claimed it, and still does. */
  claimed: number;
  live: number;
}

export type RowRef = readonly [account: string, reference: string];

/** One bank's rows, as the lane names them. */
export interface HolderBank {
  source: string;
  from: string;
  before: string;
  parser: string;
  producer: string;
  /**
   * The dataset with one artifact per account, where one run reads several: a
   * day is over once a complete run started later. Null where the collector
   * reads a single yen account, so that a row's own capture shows its day whole.
   */
  accountDataset: string | null;
}

/**
 * The posting day a row states: a date, or midnight of it in Japan (the SMBC
 * parser's form). Anything else states none.
 */
export function postingDay(asOf: string | null): string | null {
  return /^(\d{4}-\d{2}-\d{2})(?:T00:00:00\+09:00)?$/u.exec(asOf ?? "")?.[1] ?? null;
}

const dayInJapan = (ms: number) => new Date(ms + 9 * 3_600_000).toISOString().slice(0, 10);

type HolderSkip =
  | "day_not_complete"
  | "candidate_not_unique"
  | "duplicate_unresolved"
  | "economic_claim_held"
  | "holder_not_established";
export interface HolderCandidates {
  pairs: { debit: RowRef; credit: RowRef }[];
  /** Groups with both banks, both sides and an unclaimed row that are no pair, by reason. */
  skipped: Partial<Record<HolderSkip, number>>;
}

interface Member {
  ref: RowRef;
  source: string;
  side: "debit" | "credit";
  holder: string;
  day: string;
  key: string;
  /** Null when no published capture of the bank's own collector holds the row. */
  row: HolderRow | null;
}

/** A stored JSON text, or null when it is none: such a row states no holder. */
function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function memberOf(bank: HolderBank, text: HolderText, row: HolderRow | null): Member | null {
  const stated = statedHolder({
    sourceId: bank.source,
    parserName: bank.parser,
    description: text.description,
    amount: text.amount_text,
    extra: parsed(text.extra_json),
  });
  const day = postingDay(text.as_of);
  const amount = decimalFromString((text.amount_text ?? "").replace(/^-/u, ""));
  if (stated === null || day === null || !amount.ok) return null;
  const { counterpartHolder: holder, route } = stated.link;
  const { coefficient, scale } = amount.value;
  return {
    ref: [text.source_account, text.external_id],
    source: bank.source,
    side: stated.side,
    holder,
    day,
    // `decimalFromString` normalises, so 1000 and 1000.00 are one group.
    key: JSON.stringify([day, text.currency, holder, route, coefficient, scale]),
    row,
  };
}

/** The pairs both banks' rows name uniquely, of a holder established as the owner. */
export async function holderPairs(input: {
  store: CommandStore;
  banks: readonly HolderBank[];
  /** The newly sealed rowids, or null to look whatever was sealed. */
  range: readonly [number, number] | null;
  /** The holder rows of parser `?3` in the accounts `[?1,?2)`, one capture of each. */
  walkSql: string;
  readRows(refs: readonly RowRef[]): Promise<HolderRow[]>;
  /** Whether every published capture of each row says the same. */
  agree(refs: readonly RowRef[]): Promise<boolean>;
  now: string;
}): Promise<HolderCandidates> {
  const { store, banks, range } = input;
  const result: HolderCandidates = { pairs: [], skipped: {} };
  if (range !== null && !(await touched(store, banks, range, input.now))) return result;

  const groups = new Map<string, Member[]>();
  /** By source, the day of the newest complete run, where one run reads several accounts. */
  const completeRun = new Map<string, string>();
  for (const bank of banks) {
    if (bank.accountDataset !== null) {
      const run = await store.first<{ started_at_ms: number | null }>(HOLDER_COMPLETE_RUN_SQL, [
        bank.source,
        bank.producer,
        bank.accountDataset,
        bank.parser,
      ]);
      completeRun.set(bank.source, dayInJapan(run?.started_at_ms ?? 0));
    }
    const walked = await store.all<HolderText>(input.walkSql, [
      bank.from,
      bank.before,
      bank.parser,
    ]);
    for (let start = 0; start < walked.length; start += REFS_PER_READ) {
      const slice = walked.slice(start, start + REFS_PER_READ);
      const rows = new Map(
        (await input.readRows(slice.map((row) => [row.source_account, row.external_id]))).map(
          (row) => [JSON.stringify([row.source_account, row.external_id]), row],
        ),
      );
      for (const text of slice) {
        const row = rows.get(JSON.stringify([text.source_account, text.external_id])) ?? null;
        // Without a published capture that prints a holder, the row still counts as a candidate.
        const member =
          (row === null ? null : memberOf(bank, row, row)) ?? memberOf(bank, text, null);
        if (member !== null) groups.set(member.key, [...(groups.get(member.key) ?? []), member]);
      }
    }
  }

  const skip = (code: HolderSkip) => {
    result.skipped[code] = (result.skipped[code] ?? 0) + 1;
  };
  const unique: { debit: Member; credit: Member }[] = [];
  // The holders seen on a pair from each bank to the other.
  const from = new Map<string, Set<string>>();
  const seen = ({ holder, source }: Member) =>
    from.set(holder, (from.get(holder) ?? new Set()).add(source));
  for (const members of groups.values()) {
    const debit = members.find((member) => member.side === "debit");
    const credit = members.find((member) => member.side === "credit");
    // One bank's own rows alone are no transfer between the two.
    if (
      debit === undefined ||
      credit === undefined ||
      new Set(members.map((member) => member.source)).size < 2
    )
      continue;
    // A recorded transfer stays evidence whatever else appears that day.
    const recorded = members.filter((member) => member.row?.live === 1);
    const [paid, received] = (["debit", "credit"] as const).map((side) =>
      recorded.find((member) => member.side === side),
    );
    if (paid !== undefined && received !== undefined && paid.source !== received.source) seen(paid);
    const open = members.some((member) => member.row?.claimed !== 1);
    const complete = members.every(
      ({ row, source, day }) =>
        row !== null && (completeRun.get(source) ?? dayInJapan(row.captured_at_ms)) > day,
    );
    if (members.length === 2 && complete) {
      if (!open) continue;
      if (members.some((member) => member.row?.claimed === 1)) skip("economic_claim_held");
      else if (!(await input.agree([debit.ref, credit.ref]))) skip("duplicate_unresolved");
      else {
        unique.push({ debit, credit });
        seen(debit);
      }
    } else if (open) skip(complete ? "candidate_not_unique" : "day_not_complete");
  }

  for (const { debit, credit } of unique) {
    if ((from.get(debit.holder)?.size ?? 0) < banks.length) skip("holder_not_established");
    else result.pairs.push({ debit: debit.ref, credit: credit.ref });
  }
  return result;
}

async function touched(
  store: CommandStore,
  banks: readonly HolderBank[],
  range: readonly [number, number],
  now: string,
): Promise<boolean> {
  const recent = dayInJapan(Date.parse(now) - HOLDER_RECENT_DAYS * DAY_MS);
  for (const bank of banks) {
    const row = await store.first<{ touched: number }>(HOLDER_TOUCHED_SQL, [
      ...range,
      bank.parser,
      bank.producer,
      recent,
    ]);
    if (row?.touched === 1) return true;
  }
  return false;
}
