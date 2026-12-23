// Frozen before CORE 0136. Keep independent from the current query.
export const LEGACY_INSTRUMENT_FACTS_SQL = `WITH eligible AS MATERIALIZED (
 SELECT m.identifier_id,m.instrument_id,m.method,m.status,m.revision,m.label,i.kind,
  CASE WHEN m.method='rule' AND EXISTS(SELECT 1 FROM decision_revisions d
   WHERE d.subject_kind='instrument_mapping' AND d.subject_ref=m.identifier_id
    AND d.revision=m.revision AND d.decision_kind='assign' AND d.method='rule') THEN 1 ELSE 0 END AS rule_adopted
 FROM current_instrument_mappings m JOIN instruments i ON i.id=m.instrument_id
 WHERE i.kind IN ('security','crypto','product')
), used AS MATERIALIZED (
 SELECT u.identifier_id,u.role,u.identity_observation_id,s.source_id
 FROM identity_instrument_uses u
 JOIN current_identity_observations o ON o.id=u.identity_observation_id
 JOIN source_accounts s ON s.id=o.source_account_id
 WHERE +u.identifier_id IN (SELECT identifier_id FROM eligible)
), denominated AS (
 SELECT x.identifier_id,x.source_id,x.role,
  CASE WHEN x.role<>'security' THEN NULL
   WHEN t.identifier_id IS NOT NULL AND td.namespace<>'provider-asset-code' THEN t.identifier_id
   ELSE n.identifier_id END AS unit_id
 FROM used x
 LEFT JOIN identity_instrument_uses t ON t.identity_observation_id=x.identity_observation_id AND t.role='trade-unit'
 LEFT JOIN instrument_identifiers td ON td.id=t.identifier_id
 LEFT JOIN identity_instrument_uses n ON n.identity_observation_id=x.identity_observation_id AND n.role='unit'
), stated AS (
 SELECT DISTINCT y.identifier_id,y.source_id,
  CASE WHEN c.namespace IN ('iso4217','currency-variant') THEN c.value END AS currency,
  CASE WHEN y.role='security' AND (c.id IS NULL OR c.namespace NOT IN ('iso4217','currency-variant'))
   THEN 1 ELSE 0 END AS unconfirmed
 FROM denominated y LEFT JOIN instrument_identifiers c ON c.id=y.unit_id
)
SELECT e.identifier_id AS identifierId,e.instrument_id AS instrumentId,e.method,e.status,
 e.revision,e.kind,e.label,e.rule_adopted AS ruleAdopted,d.namespace,d.scope,d.value,d.details_json AS details,
 s.source_id AS sourceId,s.currency,s.unconfirmed AS currencyUnconfirmed
FROM stated s JOIN eligible e ON e.identifier_id=s.identifier_id
JOIN instrument_identifiers d ON d.id=s.identifier_id
ORDER BY e.identifier_id,s.source_id,s.currency,s.unconfirmed
LIMIT 10001`;
