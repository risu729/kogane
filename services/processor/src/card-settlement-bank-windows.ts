// Read several due dates from one ranking of the same current provider rows
// as CARD_SETTLEMENT_BANK_DEBITS_SQL. Resolve ownership for the union of the
// bounded windows. A debit that matches two dates is returned for each.
import { cardSettlementOwnershipCtes } from "../../../packages/read-model/src/card-settlement-ownership.ts";
import {
  CARD_SETTLEMENT_BANK_DEBITS_LIMIT,
  type CardSettlementSweepRow,
} from "../../../packages/read-model/src/card-settlement-bank-debits.ts";

/**
 * ?1: unique dates in demand order. ?2: the normal per-date limit. ?3: a
 * total row bound plus one. Rank captures in card_bank_debit_facts before
 * testing dates: a newer capture can move a debit out of a window. Keep
 * the adapters on the left so neither repeats its ranking per date.
 */
export const SETTLEMENT_BANK_WINDOWS_SQL = `WITH requested AS MATERIALIZED (
 SELECT key AS slot,date(value,'-3 days') AS low,date(value,'+3 days') AS high
 FROM json_each(?1)
), windowed AS (
 SELECT requested.slot,b.*,
  row_number() OVER (PARTITION BY requested.slot ORDER BY b.id) AS slot_row
 FROM card_bank_debit_facts b CROSS JOIN requested
 WHERE b.debit_date BETWEEN requested.low AND requested.high
), debits AS MATERIALIZED (
 SELECT * FROM windowed WHERE slot_row <= ?2 ORDER BY slot,id LIMIT ?3
), observed AS (SELECT DISTINCT id AS observation_id FROM debits),
${cardSettlementOwnershipCtes("transaction")}
SELECT debits.*,ownership.account_id,ownership.owner_ref,ownership.evidence_refs_json FROM debits
 LEFT JOIN ownership ON ownership.observation_id=debits.id ORDER BY debits.slot,debits.id`;

/** Return only entire windows. If the extra row is in slot n, retain none
 * of that slot and none after it, even empty ones. Slot zero always fits. */
export async function readSettlementWindows<T extends CardSettlementSweepRow>(
  db: D1Database,
  dates: readonly string[],
  maxRows: number,
): Promise<ReadonlyMap<string, readonly T[]>> {
  const { results } = await db
    .prepare(SETTLEMENT_BANK_WINDOWS_SQL)
    .bind(JSON.stringify(dates), CARD_SETTLEMENT_BANK_DEBITS_LIMIT, maxRows + 1)
    .all<T & { slot: number; slot_row: number }>();
  const end = results[maxRows]?.slot ?? dates.length;
  const groups = dates.slice(0, end).map(() => [] as T[]);
  for (const row of results) {
    if (row.slot === end) break;
    const group = groups[row.slot];
    if (!group || group.length + 1 !== row.slot_row)
      throw new Error("card_settlement_window_order");
    group.push(row);
  }
  return new Map(groups.map((rows, index) => [dates[index]!, rows]));
}
