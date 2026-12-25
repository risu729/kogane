// What SBI証券 states for each stock it holds: quantity, acquisition price, value
// and gain, per capture (issue #557; docs/calculation-and-reports.md, "Gains
// over time"). Read-only; amounts leave as the provider's exact text.
import { unitParseable } from "./concepts";
import { POSITION_VALUATION_LOCATOR } from "./sql";
import type { SqlExecutor } from "./reader.ts";
import type { PageSql } from "./scope";

export const HOLDING_LISTS = {
  domestic: "sbi-domestic-cash-positions",
  foreign: "sbi-foreign-cash-positions",
} as const;
export type HoldingList = keyof typeof HOLDING_LISTS;

/** Rows of one page, and the one behind it that says more follow. */
export const HOLDING_GAINS_PAGE = 100;

export interface HoldingCaptureRow {
  parser_name: string;
  captured_at: string;
}
export interface HoldingGainRow {
  id: number;
  day: string;
  captured_at: string;
  parser_name: string;
  /** The list, and for a Japanese stock its deposit type. */
  source_account: string;
  market: string | null;
  code: string;
  name: string | null;
  account: unknown;
  quantity: string;
  /** The currency the stock is quoted in; yen for a Japanese one. */
  currency: string | null;
  unit_cost: string | null;
  value: string | null;
  gain: string | null;
  own_unit_cost: string | null;
  own_value: string | null;
  own_gain: string | null;
}

const PARSERS = Object.values(HOLDING_LISTS)
  .map((name) => `'${name}'`)
  .join(",");
/**
 * Every complete capture of either list, found by the publication index (one
 * read of each list's parses, not of every parse: about 26 rows a capture,
 * 7,300 for the 279 captures of 2026-12-25, some 10,000 more a year for each
 * daily run); the last one of a Tokyo day has `of_day` 1.
 */
const CAPTURES = `captures AS MATERIALIZED (
 SELECT p.id AS parse_run_id,p.parser_name,fa.fetched_at,date(fa.fetched_at,'+9 hours') AS day,
  row_number() OVER(PARTITION BY p.parser_name,date(fa.fetched_at,'+9 hours') ORDER BY fa.fetched_at DESC,p.id DESC) AS of_day,
  row_number() OVER(PARTITION BY p.parser_name ORDER BY fa.fetched_at DESC,p.id DESC) AS newest
 FROM published_parse_runs pub
 CROSS JOIN parse_runs p ON p.id=pub.parse_run_id
 CROSS JOIN observation_fetch_artifacts fa ON fa.id=p.fetch_artifact_id
 CROSS JOIN observation_fetch_runs f ON f.id=fa.fetch_run_id
 WHERE pub.parser_name IN (${PARSERS}) AND coalesce(pub.parser_name,pub.parse_run_id) IS NOT NULL
  AND fa.source_id='sbi-securities' AND ${unitParseable.policyPredicate("f", "fa")}
  AND EXISTS(SELECT 1 FROM parse_coverage_claims c WHERE c.parse_run_id=p.id AND c.completeness='complete' AND c.membership_complete=1)
)`;

/** The newest complete capture of each list, a list without holdings included. */
const HOLDING_CAPTURES_SQL = `WITH ${CAPTURES}
SELECT parser_name,fetched_at AS captured_at FROM captures WHERE newest=1 ORDER BY parser_name`;

const metric = (names: readonly string[]) =>
  `max(CASE WHEN v.metric IN (${names.map((name) => `'${name}'`).join(",")}) THEN v.amount_text END)`;
const DOMESTIC = `p.parser_name='${HOLDING_LISTS.domestic}'`;

/**
 * The holdings of the newest captures (`code` null), or one stock's holding at
 * the last capture of each Tokyo day, newest first.
 */
function holdingGainsSql(code: string | null, offset: number): PageSql {
  return {
    sql: `WITH ${CAPTURES}
SELECT po.id,p.day,p.fetched_at AS captured_at,p.parser_name,po.source_account,po.market,po.security_code AS code,po.security_name AS name,
 CASE WHEN ${DOMESTIC} THEN json_extract(po.extra_json,'$._kogane.accountType') ELSE json_extract(po.extra_json,'$.specificAccountCode') END AS account,
 po.quantity_text AS quantity,po.currency,
 CASE WHEN ${DOMESTIC} THEN ${metric(["acquisition_unit_price"])} ELSE json_extract(po.extra_json,'$.acquisitionPrice') END AS unit_cost,
 ${metric(["market_value", "evaluation_amount"])} AS value,
 ${metric(["profit_loss", "evaluation_profit_loss"])} AS gain,
 json_extract(po.extra_json,'$.frnAcquisitionPrice') AS own_unit_cost,
 ${metric(["frn_evaluation_amount"])} AS own_value,
 ${metric(["frn_evaluation_profit_loss"])} AS own_gain
FROM captures p
CROSS JOIN position_observations po ON po.parse_run_id=p.parse_run_id
LEFT JOIN valuation_observations v ON v.parse_run_id=po.parse_run_id AND v.source_account=po.source_account AND v.subject=po.security_code
 AND ${POSITION_VALUATION_LOCATOR}
WHERE po.security_code<>'' AND CASE WHEN ?1 IS NULL THEN p.newest=1 ELSE p.of_day=1 AND po.security_code=?1 END
GROUP BY po.id
ORDER BY CASE WHEN ?1 IS NULL THEN '' ELSE p.day END DESC,p.parser_name,po.security_code,po.source_account,po.id
LIMIT ${HOLDING_GAINS_PAGE + 1} OFFSET ?2`,
    args: [code, offset],
  };
}

/** The newest capture of each list, and one page of holdings with one row more when there is a next. */
export async function readHoldingRows(
  sql: SqlExecutor,
  code: string | null,
  offset: number,
): Promise<{ captures: HoldingCaptureRow[]; rows: HoldingGainRow[] }> {
  const page = holdingGainsSql(code, offset);
  const [captures, rows] = await Promise.all([
    sql.all<HoldingCaptureRow>(HOLDING_CAPTURES_SQL, []),
    sql.all<HoldingGainRow>(page.sql, page.args),
  ]);
  return { captures, rows };
}
