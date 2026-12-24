// Rule `own-transfer-auto-v1` (ADR 0154): the Processor records a transfer
// between two of the owner's accounts as one economic event when the banks' own
// rows name each other: two SBI Shinsei accounts by account number (below), or
// an SMBC and an SBI Shinsei account by their holder (`own-transfer-holder.ts`).
//
// What it adopts by account number (`OWN_TRANSFER_AUTO_POLICY`, decided by the
// engine `proposeOwnTransfers`): a debit and a credit row the direct collector
// published, each naming the other's 15-digit account in the bank's fixed
// text, the credit's reference being the debit's plus one
// (`statedCounterpart`), on one posting day, in one currency, of one amount,
// both accounts recorded as the same owner's. A person's name, a nearby date
// or an equal amount alone never makes a pair. Everything else is counted by
// a closed reason (`OWN_TRANSFER_AUTO_SKIPS`) and left alone.
//
// Each adoption is its own batch through the own-transfer writer
// (`own-transfer-commands.ts`), as a `rule` decision under
// `rule:own-transfer-auto-v1` with no operation and no receipt. The batch
// writes only while, at that moment, both rows are still published, no
// cash-movement event ever claimed either row (by key or by alias class), the
// identity epoch is current, and no ownership or account mapping was added
// since the run read them. Because a claim is never deleted, a transfer a
// person withdrew is not adopted again.
//
// What a run reads is in proportion to what changed (AGENTS.md): it keeps the
// highest `identity_run_seals`, `beneficial_owner` relation and account mapping
// rowids it has read (`own_transfer_auto_cursor`, migration 0168). With nothing
// new it reads only those marks. New seals make it read the transfer rows of
// those parse runs; a new ownership relation or account mapping (rare) makes it
// look at each transaction of the source once, one index seek per provider
// reference, never per capture. A stated pair is then judged on each row's
// newest capture; only a pair about to be adopted has all its captures read.
import { d1CommandStore } from "../../../packages/application/src/index.ts";
import type { CommandStore } from "../../../packages/application/src/command/contract.ts";
import {
  aliasClassText,
  consumptionKeyText,
  parseConsumptionKey,
} from "../../../packages/domain/src/economic-contract.ts";
import {
  OWN_TRANSFER_AUTO_POLICY,
  OWN_TRANSFER_HOLDER_POLICY,
  proposeOwnTransfers,
  type OwnTransferPolicy,
  type OwnTransferRowInput,
} from "../../../packages/domain/src/own-transfer-proposals.ts";
import {
  SMBC_TRANSFER_PARSER,
  SMBC_TRANSFER_SOURCE,
  STATED_COUNTERPART_PARSER,
  STATED_COUNTERPART_SOURCE,
  statedCounterpart,
  statedHolder,
} from "../../../packages/domain/src/stated-counterpart.ts";
import type { TemporalValue } from "../../../packages/domain/src/time.ts";
import { decimalFromString } from "../../../packages/domain/src/values.ts";
import { cardSettlementOwnershipCtes } from "../../../packages/read-model/src/card-settlement-ownership.ts";
import { CURRENT_IDENTITY_EPOCH_SQL } from "../../../packages/storage-d1/src/atomic/card-purchase-recognition.ts";
import { ownTransferAdoptionWrites } from "./own-transfer-commands.ts";
import { HOLDER_WALKED_ROWS, holderPairs, postingDay } from "./own-transfer-holder.ts";

/**
 * The banks whose rows are read. `producer` is the one whose rows count:
 * another producer's rows map to other account entities. A bank's source
 * accounts are an index range (`:` is followed by `;`).
 */
const SHINSEI = {
  source: STATED_COUNTERPART_SOURCE,
  from: "sbi-shinsei:",
  before: "sbi-shinsei;",
  parser: STATED_COUNTERPART_PARSER,
  producer: "collector-sbi-shinsei",
  accountDataset: "savings-activity",
};
const SMBC = {
  source: SMBC_TRANSFER_SOURCE,
  from: "smbc-bank:",
  before: "smbc-bank;",
  parser: SMBC_TRANSFER_PARSER,
  producer: "collector-smbc-direct",
  accountDataset: null,
};
export const OWN_TRANSFER_AUTO_PRODUCER = SHINSEI.producer;
const BANKS = [SHINSEI, SMBC] as const;
/** Adoptions one run writes at most; the rest wait for the next run. */
export const OWN_TRANSFER_AUTO_PER_RUN = 10;
/** Identity seals one run reads at most; a longer backlog is read over several runs. */
export const OWN_TRANSFER_AUTO_SEALS_PER_RUN = 5000;
/**
 * What this release looks for, stored with the cursor. Change it with every
 * change that admits rows an earlier release left alone: the first run then
 * reads every row again.
 */
export const OWN_TRANSFER_AUTO_READS = "own-transfer-holder-v1";
/** The same, with a holder pair left waiting for its day to be over: the next new seal looks again. */
export const OWN_TRANSFER_AUTO_READS_WAITING = `${OWN_TRANSFER_AUTO_READS}:waiting`;
/** Pairs whose rows one statement reads. */
const PAIRS_PER_READ = 50;
/** The ownership read's version, pinned in every proposal's manifest. */
const OWNERSHIP_VERSION = "beneficial-owner-relations-v1";

/** Why a stated pair was not adopted; what no code explains is `other`. */
export const OWN_TRANSFER_AUTO_SKIPS = [
  /** The row the other one names is not stored, or not published. */
  "counterpart_missing",
  /** The counterpart does not name this row back, or its reference does not follow. */
  "counterpart_not_stated",
  /** Captures of one row disagree, or carry two keys. */
  "duplicate_unresolved",
  /** A cash-movement event claims, or once claimed, one of the rows. */
  "economic_claim_held",
  "ownership_unresolved",
  "owner_not_self",
  "same_account",
  "currency_differs",
  "date_outside_window",
  "amount_outside_policy",
  /** Two banks' rows name one holder, but more than one debit or credit of the day fits. */
  "candidate_not_unique",
  /** They do, but a row of that day may still appear: not every account was captured on a later day yet. */
  "day_not_complete",
  /** They are the only ones, but the holder is not known to be the owner: seen in one direction only. */
  "holder_not_established",
  "other",
] as const;
type OwnTransferAutoSkip = (typeof OWN_TRANSFER_AUTO_SKIPS)[number];

export const OWN_TRANSFER_AUTO_MARKS_SQL = `SELECT
 (SELECT coalesce(max(rowid),0) FROM identity_run_seals) AS seals,
 (SELECT coalesce(max(rowid),0) FROM entity_relations WHERE kind='beneficial_owner') AS owners,
 (SELECT coalesce(max(rowid),0) FROM account_mappings) AS mappings`;
export const OWN_TRANSFER_AUTO_CURSOR_SQL =
  "SELECT seals,owners,mappings,reads FROM own_transfer_auto_cursor WHERE singleton=1";
const ADVANCE_SQL =
  "UPDATE own_transfer_auto_cursor SET seals=?,owners=?,mappings=?,reads=? WHERE singleton=1";

interface Marks {
  seals: number;
  owners: number;
  mappings: number;
}

/** The 5-tuple of a row, as CORE 0070's claim trigger derives it. */
const ROW_KEY =
  "json_array(a.source_id,fr.producer_id,ses.external_id_namespace,t.source_account,t.external_id)";
/** From rows `picked(id)`: the transfer rows no cash-movement event ever claimed. */
const UNCLAIMED_TRANSFERS = `SELECT DISTINCT t.source_account,t.external_id,t.description,t.amount_text,
 json_extract(t.extra_json,'$.tradeTypeCode') AS code
FROM picked CROSS JOIN transaction_observations t ON t.id=picked.id
 CROSS JOIN parse_runs p ON p.id=t.parse_run_id
 CROSS JOIN fetch_artifacts a ON a.id=p.fetch_artifact_id
 CROSS JOIN fetch_runs fr ON fr.id=a.fetch_run_id
 CROSS JOIN acquisition_sessions ses ON ses.id=fr.acquisition_session_id
WHERE json_extract(t.extra_json,'$.tradeTypeCode') IN ('RAF','RCM')
 AND NOT EXISTS(SELECT 1 FROM economic_claims x WHERE x.book='cash-movement' AND x.consumption_key=${ROW_KEY})
ORDER BY t.source_account,t.external_id`;

/** Transfer rows of the parses whose identity was sealed in the rowid range (`?1`,`?2`]; `?3` the parser. */
export const OWN_TRANSFER_AUTO_TOUCHED_SQL = `WITH parses AS MATERIALIZED (
 SELECT DISTINCT p.id FROM identity_run_seals s
  CROSS JOIN identity_runs r ON r.id=s.identity_run_id
  CROSS JOIN parse_runs p ON p.id=r.parse_run_id
 WHERE s.rowid>?1 AND s.rowid<=?2 AND p.parser_name=?3
), picked(id) AS MATERIALIZED (
 SELECT t.id FROM parses CROSS JOIN transaction_observations t ON t.parse_run_id=parses.id
)
${UNCLAIMED_TRANSFERS}`;

/**
 * One row of every transaction in the accounts of the range [`?1`,`?2`): one row per
 * (source account, provider reference), each found by one seek past the last,
 * so the read grows with the bank's transactions and not with their captures.
 * The next reference of one account and the next account are two seeks: SQLite
 * seeks a row value `(a,b)>(x,y)` on its first column only.
 */
const OWN_TRANSFER_WALK = `WITH RECURSIVE picked(id) AS (
 SELECT * FROM (SELECT id FROM transaction_observations
  WHERE source_account>=?1 AND source_account<?2 AND external_id>''
  ORDER BY source_account,external_id LIMIT 1)
 UNION ALL
 SELECT coalesce(
  (SELECT n.id FROM transaction_observations n
   WHERE n.source_account=l.source_account AND n.external_id>l.external_id
   ORDER BY n.external_id LIMIT 1),
  (SELECT n.id FROM transaction_observations n
   WHERE n.source_account>l.source_account AND n.source_account<?2 AND n.external_id>''
   ORDER BY n.source_account,n.external_id LIMIT 1))
 FROM picked CROSS JOIN transaction_observations l ON l.id=picked.id
 WHERE picked.id IS NOT NULL
)`;
export const OWN_TRANSFER_AUTO_ALL_SQL = `${OWN_TRANSFER_WALK}
${UNCLAIMED_TRANSFERS}`;
/** Every holder row of the accounts in the range, one capture of each. */
export const OWN_TRANSFER_HOLDER_WALK_SQL = `${OWN_TRANSFER_WALK}
${HOLDER_WALKED_ROWS}`;

/** The published captures of one asked row by parser `?2` and producer `?3`. */
const CAPTURES = `transaction_observations t INDEXED BY transaction_observations_provider_row
 CROSS JOIN parse_runs p ON p.id=t.parse_run_id AND p.parser_name=?2 AND p.status='ok'
 CROSS JOIN published_parse_runs pub ON pub.parse_run_id=p.id
 CROSS JOIN fetch_artifacts a ON a.id=p.fetch_artifact_id
 CROSS JOIN fetch_runs fr ON fr.id=a.fetch_run_id AND fr.producer_id=?3
 CROSS JOIN acquisition_sessions ses ON ses.id=fr.acquisition_session_id
WHERE t.source_account=asked.source_account AND t.external_id=asked.external_id`;
const ASKED = `asked AS MATERIALIZED (
 SELECT DISTINCT json_extract(value,'$[0]') AS source_account,json_extract(value,'$[1]') AS external_id FROM json_each(?1)
)`;

/**
 * The rows named by `?1` (a JSON array of `[source account, reference]`), each
 * at its newest published capture, with whether a cash-movement event ever
 * claimed it, and its account and owner. It reads back from the newest
 * capture and stops at the first published one, so a pair the rule never
 * adopts costs the same however often it was captured.
 */
export const OWN_TRANSFER_AUTO_ROWS_SQL = `WITH ${ASKED}, observed(observation_id) AS MATERIALIZED (
 SELECT (SELECT t.id FROM ${CAPTURES} ORDER BY t.id DESC LIMIT 1) FROM asked
),
${cardSettlementOwnershipCtes("transaction")}
SELECT t.id,t.parse_run_id,t.source_account,t.external_id,t.description,t.amount_text,t.currency,t.as_of,t.extra_json,
 coalesce((SELECT rr.started_at_ms FROM fetch_run_reports rr WHERE rr.fetch_run_id=fr.id AND rr.report_kind='terminal'),
  a.fetched_at_ms,a.recorded_at_ms) AS captured_at_ms,a.source_id,p.parser_name,${ROW_KEY} AS consumption_key,o.account_id,o.owner_ref,o.evidence_refs_json,
 EXISTS(SELECT 1 FROM economic_claims x WHERE x.book='cash-movement' AND x.consumption_key=${ROW_KEY}) AS claimed,
 EXISTS(SELECT 1 FROM economic_claims x CROSS JOIN economic_event_revisions r ON r.event_id=x.event_id AND r.revision=x.revision
  WHERE x.book='cash-movement' AND x.consumption_key=${ROW_KEY} AND r.superseded_by IS NULL) AS live
FROM observed
 CROSS JOIN transaction_observations t ON t.id=observed.observation_id
 CROSS JOIN parse_runs p ON p.id=t.parse_run_id
 CROSS JOIN fetch_artifacts a ON a.id=p.fetch_artifact_id
 CROSS JOIN fetch_runs fr ON fr.id=a.fetch_run_id
 CROSS JOIN acquisition_sessions ses ON ses.id=fr.acquisition_session_id
 LEFT JOIN ownership o ON o.kind='transaction' AND o.observation_id=t.id
ORDER BY t.source_account,t.external_id`;

/**
 * Whether every published capture of each row named by `?1` says the same,
 * under one key. Read only for a pair everything else admits, so once per
 * adoption.
 */
export const OWN_TRANSFER_AUTO_AGREEMENT_SQL = `WITH ${ASKED}
SELECT coalesce(min((SELECT count(DISTINCT json_array(t.amount_text,t.currency,t.as_of,t.description,
  json_extract(t.extra_json,'$.tradeTypeCode'),${ROW_KEY}))=1 FROM ${CAPTURES})),0) AS agree
FROM asked`;

/** True only while everything the run read about a pair still holds; see the binds beside it. */
export const OWN_TRANSFER_AUTO_GUARD_SQL = `(SELECT e.identity_epoch FROM economic_identity_epochs e ORDER BY e.ordinal DESC LIMIT 1)=?
 AND (SELECT coalesce(max(rowid),0) FROM entity_relations WHERE kind='beneficial_owner')=?
 AND (SELECT coalesce(max(rowid),0) FROM account_mappings)=?
 AND (SELECT count(*) FROM published_parse_runs WHERE parse_run_id IN (?,?))=?
 AND NOT EXISTS(SELECT 1 FROM economic_claims WHERE book='cash-movement' AND consumption_key IN (?,?))
 AND NOT EXISTS(SELECT 1 FROM economic_claims WHERE book='cash-movement' AND alias_class IN (?,?))`;

interface TransferRow {
  id: number;
  parse_run_id: number;
  source_account: string;
  external_id: string;
  description: string | null;
  amount_text: string | null;
  currency: string | null;
  as_of: string | null;
  extra_json: string;
  captured_at_ms: number;
  source_id: string;
  parser_name: string;
  consumption_key: string;
  account_id: string | null;
  owner_ref: string | null;
  evidence_refs_json: string | null;
  claimed: number;
  live: number;
}

/** A pair as one of its rows states it. */
interface StatedPair {
  debit: readonly [account: string, reference: string];
  credit: readonly [account: string, reference: string];
  /** The evidence that ties them. */
  policy: OwnTransferPolicy;
}

export interface OwnTransferAutoResult {
  /** Transfer rows no cash-movement event ever claimed, among what the run read. */
  read: number;
  /** The pairs those rows state. */
  pairs: number;
  adopted: number;
  /** Adoptions whose batch wrote nothing: something the run read had changed, or a trigger refused it. */
  refused: number;
  /** Pairs left alone, by closed reason. */
  skipped: Partial<Record<OwnTransferAutoSkip, number>>;
}

/** What the decision says ties the pair, by the policy's link. */
const ADOPTION_EVIDENCE: Partial<Record<OwnTransferPolicy["link"]["rule"], string>> = {
  "mutual-account-next-reference":
    "each row names the other's account, their provider references follow each other, and day, currency and amount are equal",
  "mutual-holder-other-bank":
    "the two banks' rows name the same account holder, and they are the only debit and credit of that day, currency, amount and holder",
};

const refOf = (row: readonly [string, string]) => JSON.stringify(row);

export async function ownTransferAutoLane(
  db: D1Database,
  now: string = new Date().toISOString(),
): Promise<OwnTransferAutoResult> {
  const result: OwnTransferAutoResult = { read: 0, pairs: 0, adopted: 0, refused: 0, skipped: {} };
  const store = d1CommandStore(db);
  const marks = await store.first<Marks>(OWN_TRANSFER_AUTO_MARKS_SQL);
  const cursor = await store.first<Marks & { reads: string }>(OWN_TRANSFER_AUTO_CURSOR_SQL);
  if (marks === null || cursor === null) return result;
  const all =
    ![OWN_TRANSFER_AUTO_READS, OWN_TRANSFER_AUTO_READS_WAITING].includes(cursor.reads) ||
    marks.owners !== cursor.owners ||
    marks.mappings !== cursor.mappings;
  if (marks.seals === cursor.seals && !all) return result;
  const next: Marks = {
    seals: all
      ? marks.seals
      : Math.min(marks.seals, cursor.seals + OWN_TRANSFER_AUTO_SEALS_PER_RUN),
    owners: marks.owners,
    mappings: marks.mappings,
  };
  const range = all ? null : ([cursor.seals, next.seals] as const);
  const pairs = await statedPairs(store, range, result);
  const named = await holderPairs({
    store,
    banks: BANKS,
    range: cursor.reads === OWN_TRANSFER_AUTO_READS_WAITING ? null : range,
    walkSql: OWN_TRANSFER_HOLDER_WALK_SQL,
    readRows: (refs) => readRows(store, refs),
    agree: (refs) => capturesAgree(store, refs),
    now,
  });
  pairs.push(...named.pairs.map((pair) => ({ ...pair, policy: OWN_TRANSFER_HOLDER_POLICY })));
  result.pairs = pairs.length;
  Object.assign(result.skipped, named.skipped);
  const complete = await adoptPairs(store, pairs, marks, now, result);
  // With more to adopt the cursor stays: the next run reads the same rows, the
  // adopted ones now claimed. A pair skipped is read again when one of its rows
  // is captured again, or an ownership or an account mapping is recorded.
  if (complete)
    await store.batch([
      {
        sql: ADVANCE_SQL,
        binds: [
          next.seals,
          next.owners,
          next.mappings,
          named.skipped.day_not_complete === undefined
            ? OWN_TRANSFER_AUTO_READS
            : OWN_TRANSFER_AUTO_READS_WAITING,
        ],
      },
    ]);
  return result;
}

/** The distinct pairs the unclaimed transfer rows state; `range` of seals, or null for every row. */
async function statedPairs(
  store: CommandStore,
  range: readonly [number, number] | null,
  result: OwnTransferAutoResult,
): Promise<StatedPair[]> {
  const rows = await store.all<{
    source_account: string;
    external_id: string;
    description: string | null;
    amount_text: string | null;
    code: string;
  }>(
    range === null ? OWN_TRANSFER_AUTO_ALL_SQL : OWN_TRANSFER_AUTO_TOUCHED_SQL,
    range === null ? [SHINSEI.from, SHINSEI.before] : [...range, SHINSEI.parser],
  );
  result.read = rows.length;
  const pairs = new Map<string, StatedPair>();
  for (const row of rows) {
    // Read again whole, from the direct collector's captures only, before
    // anything is decided; this only finds which rows to read.
    const stated = statedCounterpart({
      sourceId: STATED_COUNTERPART_SOURCE,
      parserName: STATED_COUNTERPART_PARSER,
      externalId: row.external_id,
      description: row.description,
      amount: row.amount_text,
      extra: { tradeTypeCode: row.code },
    });
    if (stated === null) continue;
    const self = [row.source_account, row.external_id] as const;
    const other = [stated.link.counterpartAccount, stated.link.counterpartReference] as const;
    const pair = {
      ...(stated.side === "debit"
        ? { debit: self, credit: other }
        : { debit: other, credit: self }),
      policy: OWN_TRANSFER_AUTO_POLICY,
    };
    pairs.set(refOf(pair.debit) + refOf(pair.credit), pair);
  }
  return [...pairs.values()];
}

/** The asked rows at their newest published capture, each bank by its own parser and producer. */
async function readRows(
  store: CommandStore,
  refs: readonly (readonly [string, string])[],
): Promise<TransferRow[]> {
  const rows: TransferRow[] = [];
  for (const bank of BANKS) {
    const own = refs.filter(([account]) => account.startsWith(bank.from));
    if (own.length > 0)
      rows.push(
        ...(await store.all<TransferRow>(OWN_TRANSFER_AUTO_ROWS_SQL, [
          JSON.stringify(own),
          bank.parser,
          bank.producer,
        ])),
      );
  }
  return rows;
}

/** Whether all published captures of each asked row say the same, under one key. */
async function capturesAgree(
  store: CommandStore,
  refs: readonly (readonly [string, string])[],
): Promise<boolean> {
  for (const bank of BANKS) {
    const own = refs.filter(([account]) => account.startsWith(bank.from));
    if (own.length === 0) continue;
    const captures = await store.first<{ agree: number }>(OWN_TRANSFER_AUTO_AGREEMENT_SQL, [
      JSON.stringify(own),
      bank.parser,
      bank.producer,
    ]);
    if (captures?.agree !== 1) return false;
  }
  return true;
}

/**
 * Adopts what the policy admits. False when the next run must read these pairs
 * again: the cap was reached with pairs left, or the identity epoch moved under
 * a refused one (a moved ownership or mapping moves its own mark).
 */
async function adoptPairs(
  store: CommandStore,
  pairs: readonly StatedPair[],
  marks: Marks,
  now: string,
  result: OwnTransferAutoResult,
): Promise<boolean> {
  if (pairs.length === 0) return true;
  const epoch = await store.first<{ identity_epoch: string }>(CURRENT_IDENTITY_EPOCH_SQL, []);
  if (epoch === null) throw new Error("own_transfer_auto_epoch_unavailable");
  const pins = { ...marks, identityEpoch: epoch.identity_epoch };
  // One pair's unexpected failure must not keep the others from being adopted.
  const failures: unknown[] = [];
  let capped = false;
  reading: for (let start = 0; start < pairs.length; start += PAIRS_PER_READ) {
    const slice = pairs.slice(start, start + PAIRS_PER_READ);
    const rows = new Map(
      (
        await readRows(
          store,
          slice.flatMap((pair) => [pair.debit, pair.credit]),
        )
      ).map((row) => [refOf([row.source_account, row.external_id]), row]),
    );
    for (const pair of slice) {
      if (result.adopted === OWN_TRANSFER_AUTO_PER_RUN) {
        capped = true;
        break reading;
      }
      let outcome: Awaited<ReturnType<typeof adoptPair>>;
      try {
        outcome = await adoptPair(
          store,
          rows.get(refOf(pair.debit)),
          rows.get(refOf(pair.credit)),
          pair.policy,
          pins,
          now,
        );
      } catch (error) {
        failures.push(error);
        continue;
      }
      if (outcome === "adopted" || outcome === "refused") result[outcome] += 1;
      else result.skipped[outcome] = (result.skipped[outcome] ?? 0) + 1;
    }
  }
  // The tick fails and the cursor stays, so the failed pair is tried again.
  if (failures.length > 0) throw failures[0];
  if (capped) return false;
  if (result.refused === 0) return true;
  const after = await store.first<{ identity_epoch: string }>(CURRENT_IDENTITY_EPOCH_SQL, []);
  return after?.identity_epoch === pins.identityEpoch;
}

function closedSkip(code: string | undefined): OwnTransferAutoSkip {
  return OWN_TRANSFER_AUTO_SKIPS.find((skip) => skip === code) ?? "other";
}

function engineRow(row: TransferRow, policy: OwnTransferPolicy): OwnTransferRowInput | null {
  const key = parseConsumptionKey(row.consumption_key);
  if (key === null) return null;
  const extra: unknown = JSON.parse(row.extra_json);
  const read = policy.link.rule === "mutual-holder-other-bank" ? statedHolder : statedCounterpart;
  return {
    observationId: row.id,
    parseRunId: row.parse_run_id,
    key,
    parserName: row.parser_name,
    extra,
    amount: row.amount_text ?? "",
    currency: row.currency ?? "",
    postingDate: postingDay(row.as_of),
    link:
      read({
        sourceId: row.source_id,
        parserName: row.parser_name,
        externalId: row.external_id,
        description: row.description,
        amount: row.amount_text,
        extra,
      })?.link ?? null,
  };
}

async function adoptPair(
  store: CommandStore,
  debit: TransferRow | undefined,
  credit: TransferRow | undefined,
  policy: OwnTransferPolicy,
  pins: Marks & { identityEpoch: string },
  now: string,
): Promise<"adopted" | "refused" | OwnTransferAutoSkip> {
  if (debit === undefined || credit === undefined) return "counterpart_missing";
  const sides = [debit, credit];
  if (sides.some((row) => row.claimed === 1)) return "economic_claim_held";
  const rows = sides.map((row) => engineRow(row, policy)).filter((row) => row !== null);
  if (rows.length !== 2) return "other";
  const owner = debit.owner_ref;
  const run = await proposeOwnTransfers({
    rows,
    ownership: {
      version: OWNERSHIP_VERSION,
      ownershipOf: (_sourceId, sourceAccount) => {
        const row = sides.find((side) => side.source_account === sourceAccount);
        if (
          row === undefined ||
          row.account_id === null ||
          row.owner_ref === null ||
          owner === null
        )
          return { state: "unresolved" };
        return row.owner_ref === owner
          ? { state: "self", accountId: row.account_id }
          : { state: "other" };
      },
    },
    policy,
    identityEpoch: pins.identityEpoch,
    held: { keys: [], aliasClasses: [] },
  });
  if (!run.ok) return "other";
  const proposal = run.proposals[0];
  if (proposal === undefined || proposal.status !== "proposed")
    return closedSkip(run.rowRefusals[0]?.code ?? run.pairRefusals[0]?.code);
  if (
    !(await capturesAgree(
      store,
      sides.map((row) => [row.source_account, row.external_id]),
    ))
  )
    return "duplicate_unresolved";
  const day = postingDay(credit.as_of);
  const magnitude = decimalFromString(credit.amount_text ?? "");
  if (!magnitude.ok || credit.currency === null || day === null) return "other";
  // The provider's own posting day (ADR 0018), the same on both rows.
  const posting: TemporalValue = {
    kind: "local-date",
    value: day,
    zone: "Asia/Tokyo",
    basis: "provider",
  };
  const writes = await ownTransferAdoptionWrites({
    proposal,
    manifest: run.manifest,
    amount: { unitRef: credit.currency, value: magnitude.value },
    posting,
    evidence: ADOPTION_EVIDENCE[policy.link.rule] ?? policy.policyVersion,
    ownershipRefs: [
      ...new Set(
        sides.flatMap((row) =>
          (JSON.parse(row.evidence_refs_json ?? "[]") as (string | null)[]).filter(
            (ref) => ref !== null,
          ),
        ),
      ),
    ],
    precondition: {
      sql: OWN_TRANSFER_AUTO_GUARD_SQL,
      binds: [
        pins.identityEpoch,
        pins.owners,
        pins.mappings,
        debit.parse_run_id,
        credit.parse_run_id,
        new Set([debit.parse_run_id, credit.parse_run_id]).size,
        consumptionKeyText(proposal.debit.key),
        consumptionKeyText(proposal.credit.key),
        aliasClassText(proposal.debit.aliasClass),
        aliasClassText(proposal.credit.aliasClass),
      ],
    },
    now,
  });
  try {
    const outcomes = await store.batch(writes);
    // The decision row is the first statement and every later one names it.
    return (outcomes[0]?.changes ?? 0) > 0 ? "adopted" : "refused";
  } catch (error) {
    // A trigger refused the batch and D1 rolled it back whole (a card
    // settlement holds the row, an epoch moved). Anything else is a failure of
    // the lane, which keeps its cursor and is tried again.
    if (error instanceof Error && GUARD_REFUSAL.test(error.message)) return "refused";
    throw error;
  }
}

/** CORE 0070's codes for a row or an epoch another writer took since the run read it. */
const GUARD_REFUSAL = /\b(?:economic_claim_held|alias_conflict|identity_epoch_changed)\b/u;
