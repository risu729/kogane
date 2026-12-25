// The balances the asset value of a date adds to a reported state
// (packages/domain/src/portfolio-value.ts, ADR 0056 amendment "Asset value on
// a date"): three reads for what the dated state leaves out on purpose.
// Read-only; nothing is summed or converted here, and amounts leave as stored
// text and decimal-v1 coefficients.
import { snapshotCtes } from "../../parsers/src/snapshot-query";
import { SNAPSHOT_RELATIONS } from "./concepts";

/** The Sony Bank ordinary-deposit histories, one dataset per currency. */
export const SONY_HISTORY_PARSER = "sony-bank-history-csv";
export const SONY_HISTORY_DATASETS: readonly string[] = [
  "yen-history-csv",
  ...["aud", "cad", "chf", "eur", "gbp", "hkd", "nzd", "sek", "usd", "zar"].map(
    (currency) => `foreign-history-${currency}-csv`,
  ),
];

/**
 * The SBI Securities asset summary and the yen deposit lines read from it. The
 * second is the SBI Hyper deposit at SBI Shinsei Bank under SBI Securities'
 * own code (docs/sources/sbi-securities.md): it is read to say it is not used.
 */
export const SBI_ASSETS_PARSER = "sbi-account-assets-current";
export const SBI_ASSETS_DATASET = "account-assets-current";
export const SBI_YEN_DEPOSIT_SUBJECTS = [
  "portfolio:summaryDetails:DOMESTIC_DEPOSIT",
  "portfolio:summaryDetails:SBI_HYBRID_DEPOSIT",
] as const;

/** One balance outside the dated state's list, or a null `id` where a capture did not state it. */
export interface PortfolioBalanceRow {
  dataset: string;
  artifact_id: number;
  fetched_at: string;
  id: number | null;
  source_account: string | null;
  metric: string;
  instrument: string | null;
  value_status: string | null;
  coefficient: string | null;
  scale: number | null;
}

/**
 * The balance after the last transaction of each Sony Bank history as of the
 * cutoff (`?1`). The dated state counts such balances instead of listing them,
 * because a history states one per transaction. The official CSV is the whole
 * history of one currency up to the day before its capture, stored oldest
 * first (docs/sources/sony-bank.md), so the last row of the newest published
 * capture is the balance then. A capture is one fetch run; a history without
 * a transaction is one row with a null `id`.
 */
export const SONY_LAST_BALANCES_SQL = `WITH portfolio_captures AS MATERIALIZED (
 SELECT a.id AS artifact_id,a.dataset,a.fetch_run_id,a.fetched_at,pub.parse_run_id
 FROM published_parse_runs pub
 CROSS JOIN observation_fetch_artifacts a ON a.id=pub.fetch_artifact_id
 WHERE pub.parser_name='${SONY_HISTORY_PARSER}' AND a.source_id='sony-bank' AND a.fetched_at<?1
), portfolio_runs AS MATERIALIZED (
 SELECT dataset,fetch_run_id,
  row_number() OVER(PARTITION BY dataset ORDER BY max(fetched_at) DESC,fetch_run_id DESC) AS position
 FROM portfolio_captures GROUP BY dataset,fetch_run_id
), portfolio_ranked AS (
 SELECT c.dataset,c.artifact_id,c.fetched_at,b.id,b.source_account,b.instrument,
  row_number() OVER(PARTITION BY c.dataset,b.source_account,b.instrument ORDER BY b.as_of DESC,b.id DESC) AS position
 FROM portfolio_runs r
 CROSS JOIN portfolio_captures c ON c.dataset=r.dataset AND c.fetch_run_id=r.fetch_run_id
 LEFT JOIN balance_observations b ON b.parse_run_id=c.parse_run_id AND b.metric='available_after_transaction'
 WHERE r.position=1
)
SELECT r.dataset,r.artifact_id,r.fetched_at,r.id,r.source_account,'available_after_transaction' AS metric,r.instrument,
 d.status AS value_status,d.coefficient,d.scale
FROM portfolio_ranked r
LEFT JOIN observation_decimal_values d ON d.kind='balance' AND d.observation_id=r.id AND d.policy_version='decimal-v1'
WHERE r.position=1
ORDER BY r.dataset,r.source_account,r.instrument,r.id`;

/** The snapshot rules for the summary's own policy row only, so no other container is scanned. */
const SBI_ASSETS_RELATIONS = {
  ...SNAPSHOT_RELATIONS,
  snapshotPolicies: `(SELECT * FROM dataset_snapshot_policies WHERE parser_name='${SBI_ASSETS_PARSER}' AND dataset='${SBI_ASSETS_DATASET}')`,
};

/**
 * The yen deposit lines of the SBI Securities asset summary current at the
 * cutoff (`?1`), chosen by the same snapshot rules as every container. The
 * dated state leaves the summary out because its lines restate what other
 * reads state directly; the broker's own yen cash is stated nowhere else. One
 * row per line, with a null `id` where the summary does not state it.
 */
export const SBI_YEN_DEPOSITS_SQL = `WITH ${snapshotCtes(SBI_ASSETS_RELATIONS, { prefix: "portfolio_", cutoffParam: "?1" })}, portfolio_assets AS MATERIALIZED (
 SELECT s.dataset,s.artifact_id,s.fetched_at,pub.parse_run_id
 FROM portfolio_current_snapshots s
 CROSS JOIN observation_fetch_artifacts fa ON fa.fetch_run_id=s.fetch_run_id AND fa.source_id=s.source_id
  AND fa.dataset=s.dataset AND fa.fetch_unit_key IS s.fetch_unit_key
 CROSS JOIN published_parse_runs pub ON pub.fetch_artifact_id=fa.id AND pub.parser_name=s.parser_name
 WHERE s.source_id='sbi-securities' AND s.parser_name='${SBI_ASSETS_PARSER}'
  AND (s.required_version IS NULL OR pub.parser_version=s.required_version)
)
SELECT p.dataset,p.artifact_id,p.fetched_at,v.id,v.source_account,w.subject AS metric,v.currency AS instrument,
 d.status AS value_status,d.coefficient,d.scale
FROM portfolio_assets p
CROSS JOIN (${SBI_YEN_DEPOSIT_SUBJECTS.map((subject) => `SELECT '${subject}' AS subject`).join(" UNION ALL ")}) w
LEFT JOIN valuation_observations v ON v.parse_run_id=p.parse_run_id AND v.metric='valuation' AND v.subject=w.subject
LEFT JOIN observation_decimal_values d ON d.kind='valuation' AND d.observation_id=v.id AND d.policy_version='decimal-v1'
ORDER BY p.artifact_id,w.subject,v.id`;

/** The yen amount an exchange stated beside a balance, as it sent it. */
export interface ProviderYenRow {
  id: number;
  yen_text: string | null;
}

/**
 * The provider's own yen amount of each named exchange balance (`?1`, a JSON
 * array of balance ids the caller bounds); null when the row has none as text.
 */
export const EXCHANGE_PROVIDER_YEN_SQL = `SELECT b.id,
 CASE WHEN json_valid(b.extra_json) AND json_type(b.extra_json,'$.baseCurrencyAmount')='text'
  THEN json_extract(b.extra_json,'$.baseCurrencyAmount') END AS yen_text
FROM json_each(?1) w
CROSS JOIN balance_observations b ON b.id=w.value
ORDER BY b.id`;
