// What SBI証券 states for each stock it holds: quantity, acquisition price, value
// and gain, per capture (issue #557; docs/calculation-and-reports.md, "Gains
// over time"). Read-only; amounts leave as the provider's exact text.
import { unitParseable } from "./concepts";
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
  code: string;
  name: string | null;
  account: string | null;
  quantity: string;
  /** The currency the stock is quoted in; yen for a Japanese one. */
  currency: string | null;
  unit_cost: string | null;
  value: string | null;
  gain: string | null;
  own_unit_cost: string | null;
  own_value: string | null;
  own_gain: string | null;
  /** 0 when a metric is there twice, so that no amount is sure to be this holding's. */
  one_each: number;
}

const PARSERS = Object.values(HOLDING_LISTS)
  .map((name) => `'${name}'`)
  .join(",");
/**
 * Every complete capture of either list, found by the publication index (one
 * read of each list's parses, not of every parse); the last one of a Tokyo day has `of_day` 1.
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
export const HOLDING_CAPTURES_SQL = `WITH ${CAPTURES}
SELECT parser_name,fetched_at AS captured_at FROM captures WHERE newest=1 ORDER BY parser_name`;

const metric = (names: readonly string[]) =>
  `max(CASE WHEN v.metric IN (${names.map((name) => `'${name}'`).join(",")}) THEN v.amount_text END)`;
const DOMESTIC = `x.parser_name='${HOLDING_LISTS.domestic}'`;

/**
 * The holdings of the newest captures (`code` null), or one stock's holding at
 * the last capture of each Tokyo day, newest first.
 */
export function holdingGainsSql(code: string | null, offset: number): PageSql {
  return {
    sql: `WITH ${CAPTURES}
SELECT b.id,x.day,x.fetched_at AS captured_at,x.parser_name,b.security_code AS code,b.security_name AS name,
 CASE WHEN ${DOMESTIC} THEN json_extract(b.extra_json,'$._kogane.accountType') ELSE json_extract(b.extra_json,'$.specificAccountCode') END AS account,
 b.quantity_text AS quantity,b.currency,
 CASE WHEN ${DOMESTIC} THEN ${metric(["acquisition_unit_price"])} ELSE json_extract(b.extra_json,'$.acquisitionPrice') END AS unit_cost,
 ${metric(["market_value", "evaluation_amount"])} AS value,
 ${metric(["profit_loss", "evaluation_profit_loss"])} AS gain,
 json_extract(b.extra_json,'$.frnAcquisitionPrice') AS own_unit_cost,
 ${metric(["frn_evaluation_amount"])} AS own_value,
 ${metric(["frn_evaluation_profit_loss"])} AS own_gain,
 count(v.id)=count(DISTINCT v.metric) AS one_each
FROM captures x
CROSS JOIN position_observations b ON b.parse_run_id=x.parse_run_id
LEFT JOIN valuation_observations v ON v.parse_run_id=b.parse_run_id AND v.source_account=b.source_account AND v.subject=b.security_code
 AND (${DOMESTIC} OR v.raw_locator=b.raw_locator||'.evaluationProfitLoss')
WHERE b.security_code<>'' AND CASE WHEN ?1 IS NULL THEN x.newest=1 ELSE x.of_day=1 AND b.security_code=?1 END
GROUP BY b.id
ORDER BY x.day DESC,x.parser_name,b.security_code,b.source_account,b.id
LIMIT ${HOLDING_GAINS_PAGE + 1} OFFSET ?2`,
    args: [code, offset],
  };
}
