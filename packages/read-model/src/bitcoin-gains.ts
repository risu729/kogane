// The SBI VC Trade rows behind the BTC cost and gain (packages/domain/src/
// bitcoin-gains.ts, ADR 0051 amendment of 2026-12-25). Read-only; amounts
// leave as the provider's own text and nothing is added here.
import { activeStateProjection } from "./concepts";
import type { SqlExecutor } from "./reader.ts";

/** The most trades or days one answer is computed from; a longer list is refused, never cut. */
export const BITCOIN_ROWS_MAX = 5_000;

export interface SpotTradeRow {
  id: number;
  parse_run_id: number;
  source_account: string;
  /** The exchange's own account id, when the row has one; never shown. */
  fx_account: string | null;
  captured_at: string;
  executed_at: string;
  direction: string | null;
  quantity: string | null;
  price: string | null;
  commission: string | null;
  /** 0 unless the exchange marks the execution corrected, a case not seen yet. */
  corrected: unknown;
}

/**
 * Every spot execution of BTC against yen, once. An execution is final and
 * each capture repeats it, in the recent and in the historical view, so the
 * newest capture's row of its id stands for all of them. The list is the union
 * of every capture: a capture may hold recent executions only.
 */
const BITCOIN_TRADES_SQL = `WITH ranked AS (
 SELECT t.id,t.parse_run_id,t.as_of AS executed_at,t.extra_json,fa.fetched_at AS captured_at,
  t.source_account,json_extract(t.extra_json,'$.fxAccountId') AS fx_account,
  row_number() OVER(PARTITION BY t.source_account,t.external_id ORDER BY fa.fetched_at DESC,t.id DESC) AS position
 FROM ${activeStateProjection.observationChain("transaction_observations", "t")}
 WHERE ${activeStateProjection.predicate} AND fa.source_id='sbi-vc-trade' AND p.parser_name='sbi-vc-executions'
)
SELECT id,parse_run_id,source_account,fx_account,captured_at,executed_at,
 json_extract(extra_json,'$._kogane.direction') AS direction,
 json_extract(extra_json,'$._kogane.quantity.text') AS quantity,
 json_extract(extra_json,'$._kogane.price.text') AS price,
 json_extract(extra_json,'$._kogane.commission.text') AS commission,
 json_extract(extra_json,'$.isCorrectedOrderExec') AS corrected
FROM ranked
WHERE position=1 AND json_extract(extra_json,'$._kogane.currencyPair.base')='BTC'
 AND json_extract(extra_json,'$._kogane.currencyPair.quote')='JPY'
ORDER BY executed_at,id LIMIT ${BITCOIN_ROWS_MAX + 1}`;

export interface BitcoinBalanceRow {
  id: number;
  source_account: string;
  fx_account: string | null;
  day: string;
  /** The end of the run, which reads the trades after the balance. */
  captured_at: string;
  /** The exchange's own time of the balance: a trade after it is not in it. */
  stated_at: string;
  quantity: string | null;
  /** The yen amount the exchange states beside the balance, as it sent it. */
  yen_text: string | null;
}

/**
 * The last BTC balance captured on each Tokyo day, oldest first. The exchange
 * lists a coin it holds none of as zero, so a day without BTC is a day not read.
 */
const BITCOIN_DAYS_SQL = `WITH listed AS (
 SELECT b.id,date(fa.fetched_at,'+9 hours') AS day,fa.fetched_at AS captured_at,b.amount_text AS quantity,b.extra_json,
  b.source_account,json_extract(b.extra_json,'$.fxAccountId') AS fx_account,coalesce(b.observed_at,fa.fetched_at) AS stated_at
 FROM ${activeStateProjection.observationChain("balance_observations", "b")}
 WHERE ${activeStateProjection.predicate} AND fa.source_id='sbi-vc-trade' AND p.parser_name='sbi-vc-cash-balances'
  AND b.metric='cash_balance' AND b.instrument='BTC'
), latest AS (
 SELECT *,row_number() OVER(PARTITION BY source_account,fx_account,day ORDER BY captured_at DESC,id DESC) AS position FROM listed
)
SELECT id,source_account,fx_account,day,captured_at,stated_at,quantity,
 CASE WHEN json_type(extra_json,'$.baseCurrencyAmount')='text' THEN json_extract(extra_json,'$.baseCurrencyAmount') END AS yen_text
FROM latest WHERE position=1 ORDER BY captured_at,id LIMIT ${BITCOIN_ROWS_MAX + 1}`;

/** Both lists; one longer than `BITCOIN_ROWS_MAX` was cut at one more row. */
export async function readBitcoinRows(
  sql: SqlExecutor,
): Promise<{ trades: SpotTradeRow[]; balances: BitcoinBalanceRow[] }> {
  const [trades, balances] = await Promise.all([
    sql.all<SpotTradeRow>(BITCOIN_TRADES_SQL, []),
    sql.all<BitcoinBalanceRow>(BITCOIN_DAYS_SQL, []),
  ]);
  return { trades, balances };
}
