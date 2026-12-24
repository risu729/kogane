// The complete inline bucket page rendered at 58fee39c before selecting
// V Point claims by current run (ADR 0129). Keep it independent of all
// current query builders, including the memo and J-POINT cohort reads.
export const BEFORE_RUN_LOOKUP = `WITH eligible_vpoint_runs AS (
         SELECT DISTINCT f.id AS fetch_run_id, fa.source_id, f.completed_at
         FROM published_parse_runs p
         CROSS JOIN observation_fetch_artifacts fa ON fa.id = p.fetch_artifact_id
         CROSS JOIN observation_fetch_runs f ON f.id = fa.fetch_run_id
         WHERE coalesce(p.parser_name, p.parse_run_id) IS NOT NULL
           AND (f.status = 'success' AND f.failure_count = 0 OR (EXISTS (SELECT 1 FROM dataset_snapshot_policies unit_policy
        WHERE unit_policy.source_id = fa.source_id
          AND unit_policy.dataset = fa.dataset
          AND unit_policy.unit_scope = 'unit')
      AND EXISTS (SELECT 1 FROM observation_fetch_artifact_units artifact_unit
        WHERE artifact_unit.fetch_artifact_id = fa.id
          AND artifact_unit.unit_status = 'success')))
           AND p.parser_name IN (
             'v-point-balance-info', 'v-point-smfg-point', 'v-point-history-page'
           )
         GROUP BY f.id, fa.source_id, f.completed_at
         HAVING COUNT(DISTINCT p.parser_name) = 3
            AND COUNT(DISTINCT p.fetch_artifact_id) = (
              SELECT COUNT(*)
              FROM observation_fetch_artifacts expected_fa
              WHERE expected_fa.fetch_run_id = f.id
                AND (
                  expected_fa.dataset IN ('balance-info', 'smfg-point')
                  OR expected_fa.dataset LIKE 'history-page-%'
                )
            )
       ), ranked_vpoint_runs AS (
         SELECT fetch_run_id,
                ROW_NUMBER() OVER (
                  PARTITION BY source_id
                  ORDER BY completed_at DESC, fetch_run_id DESC
                ) AS snapshot_rank
         FROM eligible_vpoint_runs
       ), current_vpoint_runs AS (
         SELECT fetch_run_id
         FROM ranked_vpoint_runs
         WHERE snapshot_rank = 1
       ),\x20
jpoint_totals AS (
 SELECT b.id AS total_fact_id,b.source_account AS holding_account,b.amount_text AS reported_total,
   fa.fetch_run_id,fa.fetched_at,
   row_number() OVER(PARTITION BY b.source_account ORDER BY fa.fetched_at DESC,fa.id DESC,p.id DESC) AS total_rank
 FROM balance_observations b
 JOIN published_parse_runs pub ON pub.parse_run_id=b.parse_run_id
 JOIN parse_runs p ON p.id=b.parse_run_id
 JOIN observation_fetch_artifacts fa ON fa.id=p.fetch_artifact_id
 JOIN observation_fetch_runs fr ON fr.id=fa.fetch_run_id
 WHERE fa.source_id='myjcb' AND fa.dataset='jpoint-balance'
   AND p.parser_name='myjcb-jpoint-balance' AND b.metric='displayed_jpoint_total'
   AND b.instrument='J_POINT' AND (fr.status = 'success' AND fr.failure_count = 0 OR (EXISTS (SELECT 1 FROM dataset_snapshot_policies unit_policy
        WHERE unit_policy.source_id = fa.source_id
          AND unit_policy.dataset = fa.dataset
          AND unit_policy.unit_scope = 'unit')
      AND EXISTS (SELECT 1 FROM observation_fetch_artifact_units artifact_unit
        WHERE artifact_unit.fetch_artifact_id = fa.id
          AND artifact_unit.unit_status = 'success')))
), jpoint_history_distinct AS (
 SELECT DISTINCT p.id AS parse_run_id,fa.id AS artifact_id,fa.fetch_run_id,fa.fetched_at,
   json_extract(b.extra_json,'$._kogane.jpointHoldingSourceAccount') AS holding_account,
   json_extract(b.extra_json,'$._kogane.reportedHistoryTotal') AS reported_total,
   json_extract(b.extra_json,'$._kogane.historyBucketCount') AS bucket_count,
   min(b.id) OVER(PARTITION BY p.id) AS history_fact_id
 FROM balance_observations b
 JOIN published_parse_runs pub ON pub.parse_run_id=b.parse_run_id
 JOIN parse_runs p ON p.id=b.parse_run_id
 JOIN observation_fetch_artifacts fa ON fa.id=p.fetch_artifact_id
 JOIN observation_fetch_runs fr ON fr.id=fa.fetch_run_id
 WHERE fa.source_id='myjcb' AND fa.dataset='jpoint-history'
   AND p.parser_name='myjcb-jpoint-history' AND b.metric='jpoint_acquisition_remaining'
   AND b.instrument='J_POINT' AND (fr.status = 'success' AND fr.failure_count = 0 OR (EXISTS (SELECT 1 FROM dataset_snapshot_policies unit_policy
        WHERE unit_policy.source_id = fa.source_id
          AND unit_policy.dataset = fa.dataset
          AND unit_policy.unit_scope = 'unit')
      AND EXISTS (SELECT 1 FROM observation_fetch_artifact_units artifact_unit
        WHERE artifact_unit.fetch_artifact_id = fa.id
          AND artifact_unit.unit_status = 'success')))
   AND EXISTS (SELECT 1 FROM parse_coverage_claims hc WHERE hc.parse_run_id=p.id
     AND hc.mode='complete-container' AND hc.completeness='complete'
     AND hc.membership_complete=1 AND hc.failure_cause IS NULL)
), jpoint_histories AS (
 SELECT h.*,row_number() OVER(PARTITION BY h.holding_account
   ORDER BY h.fetched_at DESC,h.artifact_id DESC,h.parse_run_id DESC) AS history_rank
 FROM jpoint_history_distinct h
),
jpoint_current_history AS (
 SELECT h.* FROM jpoint_histories h JOIN jpoint_totals t ON h.history_rank=1 AND t.total_rank=1
 AND h.holding_account=t.holding_account AND h.fetch_run_id=t.fetch_run_id
 AND h.reported_total=t.reported_total
 WHERE h.bucket_count BETWEEN 1 AND 500
 AND (SELECT COUNT(*) FROM reward_bucket_claims_v2 promoted
   JOIN balance_observations fact ON fact.id=promoted.source_fact_id AND promoted.source_fact_kind='balance'
   WHERE promoted.parse_run_id=h.parse_run_id AND promoted.promotion_release=?1
     AND fact.metric='jpoint_acquisition_remaining')=h.bucket_count
), ranked AS (
  SELECT c.id,c.program_id,c.holding_ref,c.bucket_ref,c.bucket_kind,c.restriction_refs_json,
    c.unit_ref,c.quantity_coefficient,c.quantity_scale,c.quantity_status,c.observed_expiry_json,
    c.observed_at,c.parse_run_id,c.source_fact_kind,c.source_fact_id,
    row_number() OVER(PARTITION BY c.program_id,c.holding_ref,c.bucket_ref
      ORDER BY c.observed_at DESC,c.id DESC) AS rank
  FROM reward_bucket_claims_v2 c
  JOIN published_parse_runs pub ON pub.parse_run_id=c.parse_run_id
  WHERE c.promotion_release=?1 AND (?2 IS NULL OR c.program_id=?2)
    AND (c.program_id<>'program:j-point' OR (
 c.source_fact_kind='balance' AND (
 EXISTS (SELECT 1 FROM jpoint_current_history h
   WHERE h.parse_run_id=c.parse_run_id AND c.holding_ref='program:j-point:'||h.holding_account)
 OR EXISTS (SELECT 1 FROM jpoint_totals t WHERE t.total_rank=1 AND t.total_fact_id=c.source_fact_id
   AND NOT EXISTS (SELECT 1 FROM jpoint_current_history h WHERE h.holding_account=t.holding_account))
 )))
    AND (c.program_id <> 'program:v-point' OR EXISTS (
      SELECT 1 FROM parse_runs p
    JOIN observation_fetch_artifacts fa ON fa.id = p.fetch_artifact_id
    JOIN observation_fetch_runs f ON f.id = fa.fetch_run_id
      WHERE p.id=c.parse_run_id AND fa.source_id='v-point' AND f.id IN (SELECT fetch_run_id FROM current_vpoint_runs)
    ))
)
SELECT r.id,r.program_id,r.holding_ref,r.bucket_ref,r.bucket_kind,r.restriction_refs_json,
  r.unit_ref,r.quantity_coefficient,r.quantity_scale,r.quantity_status,r.observed_expiry_json,
  r.observed_at,r.parse_run_id,r.source_fact_kind,r.source_fact_id,
  p.institution_ref,p.program_ref,p.source_id,p.unit_ref AS program_unit_ref,p.holding_kind,
  p.terms_evidence_refs_json,p.release_id,
 CASE WHEN r.program_id<>'program:j-point' THEN NULL
   WHEN EXISTS (SELECT 1 FROM jpoint_current_history h WHERE 'program:j-point:'||h.holding_account=r.holding_ref) THEN 'current'
   WHEN EXISTS (SELECT 1 FROM jpoint_histories h WHERE h.history_rank=1 AND 'program:j-point:'||h.holding_account=r.holding_ref) THEN 'stale'
   ELSE 'unavailable' END AS jpoint_history_state,
 (SELECT h.fetched_at FROM jpoint_histories h WHERE h.history_rank=1 AND 'program:j-point:'||h.holding_account=r.holding_ref) AS jpoint_history_observed_at,
 (SELECT h.history_fact_id FROM jpoint_histories h WHERE h.history_rank=1 AND 'program:j-point:'||h.holding_account=r.holding_ref) AS jpoint_history_fact_id
FROM ranked r JOIN reward_programs p ON p.program_id=r.program_id
WHERE r.rank=1
ORDER BY r.program_id,r.holding_ref,r.bucket_ref
LIMIT 201 OFFSET ?3
`;
