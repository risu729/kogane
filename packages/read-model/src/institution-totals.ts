// The total MoneyForward shows for each bank it is connected to, with the bank
// accounts the connection is confirmed to hold (ADR 0114, 2026-12-24
// amendment; docs/card-settlements.md, Upcoming bills).
//
// The total is the page's own `資産総額` (ADR 0103): every product listed at
// that bank, so never one account's balance. A row joins it to accounts only
// through the current connection reviews (ADR 0133), which matched the account
// numbers; nothing is matched by name.
import { PROVIDER_LINK_CTES } from "./collection-quality.ts";
import { visibleEvidence } from "./index.ts";

/** The parser that reads a detail page's own total, and the metric it writes. */
export const INSTITUTION_TOTAL_PARSER = "moneyforward-detail-balances";
export const INSTITUTION_TOTAL_METRIC = "reported_account_value_jpy";
/** Where that parser records that a listed product had no amount. */
export const PRODUCT_MISSING_LOCATOR = "html:account-detail:product_balance_missing";

/** One confirmed connection of the newest accounts index, and its page's total. */
export interface InstitutionTotalRow {
  link_state: string;
  provider_last_fetched_at: string | null;
  /** The bank every current review of the connection names. */
  related_source_id: string;
  /** JSON array: that bank's source accounts the reviews pin. */
  accounts_json: string;
  /** Null when the page's total has no published parse. */
  instrument: string | null;
  value_status: string | null;
  coefficient: string | null;
  scale: number | null;
  /** 1 when a product on the page had no amount. */
  product_missing: number;
}

/**
 * Every connection of the newest accounts index of CORE source `?1` whose
 * current reviews are all eligible, confirmed and name one bank, with the total
 * of the same run's detail page. The page is the one the link's ordinal names
 * (`PROVIDER_LINK_CTES`), never an older run's. The links are at most 64 (their
 * table's bound); two rows for one link (two pages of its unit in one run)
 * are left to the caller, which uses neither.
 */
export const INSTITUTION_TOTALS_SQL = `WITH ${PROVIDER_LINK_CTES}
SELECT r.link_state, r.provider_last_fetched_at,
       json_extract(r.review, '$[0]') AS related_source_id,
       (SELECT json_group_array(DISTINCT json_extract(sa.reference_json, '$[0]'))
          FROM current_account_connection_reviews c
          JOIN json_each(c.direct_reference_ids_json) pin
          JOIN source_accounts sa ON sa.id = pin.value
         WHERE c.connection_key = r.unit_key
           AND sa.source_id = json_extract(r.review, '$[0]')) AS accounts_json,
       b.instrument, v.status AS value_status, v.coefficient, v.scale,
       EXISTS(SELECT 1 FROM parse_issues i
               WHERE i.parse_run_id = pub.parse_run_id
                 AND i.locator = '${PRODUCT_MISSING_LOCATOR}') AS product_missing
  -- CROSS JOIN fixes the order, so each page is reached by its run and key: left
  -- to choose, SQLite indexes every artifact of the store by its key first.
  FROM newest
  CROSS JOIN reviewed r
  CROSS JOIN ${visibleEvidence.fetchArtifacts} d
    ON d.fetch_run_id = newest.fetch_run_id
   AND d.artifact_key = printf('account-detail-%02d.html', r.ordinal)
   AND d.dataset = 'account-detail'
   AND d.fetch_unit_key = r.unit_key
  LEFT JOIN published_parse_runs pub
    ON pub.fetch_artifact_id = d.id AND pub.parser_name = '${INSTITUTION_TOTAL_PARSER}'
  LEFT JOIN balance_observations b
    ON b.parse_run_id = pub.parse_run_id AND b.metric = '${INSTITUTION_TOTAL_METRIC}'
  LEFT JOIN observation_decimal_values v
    ON v.kind = 'balance' AND v.observation_id = b.id AND v.policy_version = 'decimal-v1'
 WHERE json_extract(r.review, '$[1]') = 1
 ORDER BY r.ordinal`;
