// The rows of a bank's transaction list read by the collection run that read a
// balance (docs/reconstructed-state.md, "The change by the bank's list"; ADR
// 0052, amendment of 2026-12-26). Read-only, computed per request; the split
// itself is packages/domain/src/listed-rows.ts.
import { unitParseable } from "./concepts";

/** Which list belongs to which balance: one entry per bank whose rows were seen to add up. */
export interface ListedRowsRule {
  sourceId: string;
  /** The container and metric of the balance. */
  balanceParser: string;
  balanceMetric: string;
  /** The dataset and parser of the list, read by the same run. */
  listDataset: string;
  listParser: string;
  /** The bank states the balance after each row. */
  balanceAfterRow: boolean;
}

/**
 * SBI Shinsei's top page also lists rows, but only the newest ten whatever
 * period it states, so its period list is the one read. Every other bank
 * waits until its lists were compared with its balances in production.
 */
export const LISTED_ROWS_RULES: readonly ListedRowsRule[] = [
  {
    sourceId: "sbi-shinsei-bank",
    balanceParser: "sbi-shinsei-top-balances-and-activity",
    balanceMetric: "account_balance",
    listDataset: "savings-activity",
    listParser: "sbi-shinsei-savings-activity",
    balanceAfterRow: false,
  },
  {
    sourceId: "smbc-bank",
    balanceParser: "smbc-direct-balance",
    balanceMetric: "account_balance",
    listDataset: "transactions-normalized",
    listParser: "smbc-direct-transactions",
    balanceAfterRow: true,
  },
];

/** Past this many list rows in one read, no change is split; nothing is cut. */
export const LISTED_ROWS_BOUND = 20_000;

/** One asked list, bound as `?1`: a JSON array of these. */
export interface ListedRowsAsk {
  /** The snapshot artifact of the balance. */
  artifact: number;
  /** The source account the balance is stored under. */
  account: string;
  source: string;
  dataset: string;
  parser: string;
}

/** One row of an asked list, or one page of it without a row of the account (`id` null). */
export interface ListedRowsRow {
  /** The index in `?1` of the list asked. */
  ask: number;
  artifact_key: string;
  parse_run_id: number;
  id: number | null;
  external_id: string | null;
  as_of: string | null;
  currency: string | null;
  description: string | null;
  raw_locator: string | null;
  value_status: string | null;
  coefficient: string | null;
  scale: number | null;
  /** The parser's own fields: where the id came from, the bank's id field, the balance after the row, the period. */
  identity_origin: string | null;
  meisai_id: string | null;
  reference_no: string | null;
  balance_after: number | string | null;
  period_from: string | null;
  period_to: string | null;
  /** The row's consumption key, as CORE 0070 derives it. */
  consumption_key: string | null;
}

/**
 * From each balance's artifact to its fetch run, the run's published pages of
 * the list, and the account's rows on them: every step by key. A page without
 * a row of the account still says which days it covers.
 */
export const LISTED_ROWS_SQL = `SELECT asked.key AS ask,fa.artifact_key,p.id AS parse_run_id,
 t.id,t.external_id,t.as_of,t.currency,t.description,t.raw_locator,
 d.status AS value_status,d.coefficient,d.scale,
 json_extract(t.extra_json,'$._kogane.identityOrigin') AS identity_origin,
 json_extract(t.extra_json,'$.id') AS meisai_id,
 json_extract(t.extra_json,'$.txnReferenceNo') AS reference_no,
 json_extract(t.extra_json,'$.balanceAfter') AS balance_after,
 json_extract(t.extra_json,'$._kogane.providerContext.fromDate') AS period_from,
 json_extract(t.extra_json,'$._kogane.providerContext.toDate') AS period_to,
 CASE WHEN t.id IS NULL THEN NULL ELSE
  json_array(fa.source_id,fr.producer_id,ses.external_id_namespace,t.source_account,t.external_id) END AS consumption_key
FROM json_each(?1) asked
CROSS JOIN fetch_artifacts balance ON balance.id=json_extract(asked.value,'$.artifact')
CROSS JOIN fetch_artifacts page ON page.fetch_run_id=balance.fetch_run_id
 AND page.source_id=json_extract(asked.value,'$.source') AND page.dataset=json_extract(asked.value,'$.dataset')
CROSS JOIN observation_fetch_artifacts fa ON fa.id=page.id
CROSS JOIN observation_fetch_runs f ON f.id=fa.fetch_run_id
CROSS JOIN fetch_runs fr ON fr.id=fa.fetch_run_id
CROSS JOIN acquisition_sessions ses ON ses.id=fr.acquisition_session_id
CROSS JOIN published_parse_runs pub ON pub.fetch_artifact_id=fa.id AND pub.parser_name=json_extract(asked.value,'$.parser')
CROSS JOIN parse_runs p ON p.id=pub.parse_run_id AND ${unitParseable.policyPredicate("f", "fa")}
LEFT JOIN transaction_observations t ON t.parse_run_id=p.id AND t.source_account=json_extract(asked.value,'$.account')
LEFT JOIN observation_decimal_values d ON d.kind='transaction' AND d.observation_id=t.id AND d.policy_version='decimal-v1'
ORDER BY asked.key,fa.artifact_key,t.id
LIMIT ${LISTED_ROWS_BOUND + 1}`;
