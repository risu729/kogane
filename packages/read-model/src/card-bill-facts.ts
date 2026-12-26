// Each card's bills as the debit-account and upcoming-bills reads take them: the
// statement totals of `card_statement_facts` (migration 0044; Vpass and MyJCB)
// and the confirmed amount of My Digital Connect's `請求額一覧` (ADR 0114,
// amendment of 2026-12-26; ADR 0148).
//
// My Digital Connect states a payment day and an amount, and names no statement
// month, so its bill is keyed by the month of the payment day. Only the row
// `確定分` is a bill: the `未確定分` amount can still change, and it never stands
// in for one (INV05). Every collection reads the same bill again, so the newest
// published capture of a month is the bill. Were a payment day moved to an earlier month,
// the bill of the later month would stand until its day; that is not handled.
//
// It is not part of `card_statement_facts` because that view also feeds the
// settlement candidates and purchase links, which know two sources. The two arms
// have the same columns in the same order.
//
// SQLite pushes a term on the source account into both arms, where
// `idx_bal_obs_account (source_account, metric)` finds the card's rows. Read for
// every card, My Digital Connect's arm starts from that source's artifacts.
export const CARD_BILL_FACTS_SQL = `(
 SELECT id,parse_run_id,source_account,unit_ref,source_id,fetched_at,value_status,coefficient,scale,
  payment_date,period,statement_key,position FROM card_statement_facts
 UNION ALL
 SELECT * FROM (
  SELECT b.id,b.parse_run_id,b.source_account,b.instrument AS unit_ref,a.source_id,a.fetched_at,
   d.status AS value_status,d.coefficient,d.scale,
   json_extract(b.extra_json,'$._kogane.scheduledOn') AS payment_date,
   substr(json_extract(b.extra_json,'$._kogane.scheduledOn'),1,7) AS period,
   json_array(a.source_id,fr.producer_id,ses.external_id_namespace,b.source_account,
    substr(json_extract(b.extra_json,'$._kogane.scheduledOn'),1,7)) AS statement_key,
   row_number() OVER(PARTITION BY a.source_id,fr.producer_id,ses.external_id_namespace,b.source_account,
    substr(json_extract(b.extra_json,'$._kogane.scheduledOn'),1,7)
    ORDER BY a.fetched_at DESC,b.id DESC) AS position
  FROM balance_observations b
  JOIN published_parse_runs pub ON pub.parse_run_id=b.parse_run_id
  JOIN parse_runs p ON p.id=b.parse_run_id
  JOIN observation_fetch_artifacts a ON a.id=p.fetch_artifact_id
  JOIN financial_fetch_runs fr ON fr.id=a.fetch_run_id
  JOIN acquisition_sessions ses ON ses.id=fr.acquisition_session_id
  LEFT JOIN observation_decimal_values d ON d.kind='balance' AND d.observation_id=b.id AND d.policy_version='decimal-v1'
  WHERE b.source_account>='mufg-card:' AND b.source_account<'mufg-card;'
   AND b.metric='displayed_confirmed_payment_yen' AND json_valid(b.extra_json)
   AND a.source_id='mufg-card' AND p.parser_name='mufg-card-billing-overview'
 ) WHERE position=1
)`;
