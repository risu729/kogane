-- Identity reads the artifacts the parse gate admits
-- (docs/identity-operations.md#which-captures-identity-reads).
--
-- Since migration 0037 a dataset whose `dataset_snapshot_policies` row names
-- `unit_scope = 'unit'` is parsed and published from a partial fetch run when
-- the artifact's own fetch unit succeeded (`unit-independent-v1`,
-- `unitScopedEligibilitySql` in packages/parsers/src/snapshot-query.ts). The
-- identity sweep, the organization read and this view kept the older
-- whole-run rule, so such a published row was never organized: an SMBC yen
-- balance from a run whose AUD unit failed stayed `unresolved` in the balance
-- projection and, with it, every other bank's JPY deposit (overlap unknown).
--
-- The view keeps 0026's plan shape (candidates and latest materialised once)
-- and replaces only the run condition with the parse gate's own predicate.
DROP VIEW current_identity_observations;
CREATE VIEW current_identity_observations AS
WITH candidates AS MATERIALIZED (
 SELECT r.id,r.parse_run_id,r.policy_version
 FROM published_parse_runs pub
 CROSS JOIN parse_runs p ON p.id=pub.parse_run_id
 CROSS JOIN eligible_identity_runs r ON r.parse_run_id=p.id
 CROSS JOIN identity_run_seals seal ON seal.identity_run_id=r.id
 CROSS JOIN observation_fetch_artifacts a ON a.id=p.fetch_artifact_id
 CROSS JOIN observation_fetch_runs f ON f.id=a.fetch_run_id
 WHERE p.status='ok' AND (f.status = 'success' AND f.failure_count = 0 OR (EXISTS (SELECT 1 FROM dataset_snapshot_policies unit_policy
        WHERE unit_policy.source_id = a.source_id
          AND unit_policy.dataset = a.dataset
          AND unit_policy.unit_scope = 'unit')
      AND EXISTS (SELECT 1 FROM observation_fetch_artifact_units artifact_unit
        WHERE artifact_unit.fetch_artifact_id = a.id
          AND artifact_unit.unit_status = 'success')))
), latest AS MATERIALIZED (
 SELECT parse_run_id,max(policy_version) AS policy_version
 FROM candidates GROUP BY parse_run_id
)
SELECT o.*,r.policy_version,r.parse_run_id
FROM latest l
JOIN candidates r ON r.parse_run_id=l.parse_run_id AND r.policy_version=l.policy_version
JOIN identity_observations o ON o.identity_run_id=r.id;
