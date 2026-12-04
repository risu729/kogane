/** Aggregate-only audit: no identifiers, labels, references, amounts, or raw issues leave SQL. */
import { unitScopedEligibilitySql } from "../../../parsers/src/snapshot-query.ts";
import { requiredIdentityPolicySql } from "./identity-policies/index.ts";
const BASE = `WITH b AS (
 SELECT 'transaction' kind,id,parse_run_id FROM transaction_observations UNION ALL
 SELECT 'balance',id,parse_run_id FROM balance_observations UNION ALL
 SELECT 'position',id,parse_run_id FROM position_observations UNION ALL
 SELECT 'valuation',id,parse_run_id FROM valuation_observations
), eligible AS MATERIALIZED (
 SELECT b.*,a.source_id FROM b JOIN published_parse_runs pub ON pub.parse_run_id=b.parse_run_id
 JOIN parse_runs p ON p.id=pub.parse_run_id
 JOIN observation_fetch_artifacts a ON a.id=p.fetch_artifact_id JOIN observation_fetch_runs f ON f.id=a.fetch_run_id
 WHERE ${unitScopedEligibilitySql("f", "a")}
), c AS MATERIALIZED (SELECT * FROM current_identity_observations)`;
// Lineage follows the publication projection: a run is current when it is
// the published run of its (artifact, parser), historical otherwise.
const LINEAGE = `CASE WHEN EXISTS(SELECT 1 FROM published_parse_runs pub WHERE pub.parse_run_id=p.id) THEN 'current' ELSE 'historical' END lineage`;
const ISSUES = [
  "missing-accountKind",
  "missing-specificAccountCode",
  "missing-accountLabel",
  "conflicting-depositTypeCode",
  "missing-monetary-unit",
  "missing-trade-currency",
  "conflicting-settlement-currency",
  "security-without-global-crosswalk",
  "missing-security-identifier",
  "missing-security-scope",
  "unknown-sbi-account-scope",
  "unrecognized-source-account",
  "execution-quote-unit-conflict",
  "card-ordinal-needs-durable-provider-binding",
  "reward-bucket-semantic-evidence-missing-or-conflicting",
  "reward-bucket-index-not-durable-identity",
  // Appended by the store itself (`identifyParse`), not by the resolver.
  "manual-run-scoped-account-mapping-preserved",
] as const;
export const IDENTITY_AUDIT_QUERIES = [
  {
    name: "coverage",
    sql: `${BASE}, current_keys AS MATERIALIZED (SELECT kind,observation_id,parse_run_id FROM c GROUP BY 1,2,3)
    SELECT s.id source,k.kind,count(e.id) eligible,
    count(current_keys.observation_id) organized
    FROM observation_sources s CROSS JOIN (SELECT 'transaction' kind UNION ALL SELECT 'balance' UNION ALL SELECT 'position' UNION ALL SELECT 'valuation') k
    LEFT JOIN eligible e ON e.source_id=s.id AND e.kind=k.kind
    LEFT JOIN current_keys ON current_keys.kind=e.kind AND current_keys.observation_id=e.id AND current_keys.parse_run_id=e.parse_run_id GROUP BY s.id,k.kind ORDER BY 1,2 LIMIT 1001`,
  },
  {
    name: "integrity",
    sql: `${BASE} SELECT
    (SELECT count(*) FROM (SELECT kind,observation_id,parse_run_id FROM c GROUP BY 1,2,3 HAVING count(*)>1)) duplicate_current_observation,
    (SELECT count(*) FROM c WHERE NOT EXISTS(SELECT 1 FROM eligible e WHERE e.kind=c.kind AND e.id=c.observation_id AND e.parse_run_id=c.parse_run_id)) ineligible_current_observation,
    (SELECT count(*) FROM c WHERE NOT EXISTS(SELECT 1 FROM identity_run_seals s WHERE s.identity_run_id=c.identity_run_id)) unsealed_current_identity,
    (SELECT count(*) FROM identity_observations o LEFT JOIN identity_runs r ON r.id=o.identity_run_id LEFT JOIN parse_runs p ON p.id=r.parse_run_id LEFT JOIN fetch_artifacts a ON a.id=p.fetch_artifact_id LEFT JOIN fetch_runs f ON f.id=a.fetch_run_id WHERE r.id IS NULL OR p.id IS NULL OR a.id IS NULL OR f.id IS NULL OR NOT EXISTS(SELECT 1 FROM b WHERE b.kind=o.kind AND b.id=o.observation_id AND b.parse_run_id=r.parse_run_id)) orphan_observation_evidence,
    (SELECT count(*) FROM identity_observations o LEFT JOIN source_accounts s ON s.id=o.source_account_id LEFT JOIN account_mappings m ON m.id=o.account_mapping_id LEFT JOIN accounts a ON a.id=m.account_id WHERE s.id IS NULL OR m.id IS NULL OR a.id IS NULL OR m.source_account_id<>o.source_account_id) orphan_account_mapping,
    (SELECT count(*) FROM identity_instrument_uses u LEFT JOIN identity_observations o ON o.id=u.identity_observation_id LEFT JOIN instrument_identifiers d ON d.id=u.identifier_id LEFT JOIN instrument_mappings m ON m.id=u.instrument_mapping_id LEFT JOIN instruments i ON i.id=m.instrument_id WHERE o.id IS NULL OR d.id IS NULL OR m.id IS NULL OR i.id IS NULL OR m.identifier_id<>u.identifier_id) orphan_instrument_mapping,
    (SELECT count(*) FROM identity_run_seals s WHERE s.observation_count<>(SELECT count(*) FROM identity_observations o WHERE o.identity_run_id=s.identity_run_id)) sealed_count_mismatch,
    (SELECT count(*) FROM identity_run_seals s JOIN identity_runs r ON r.id=s.identity_run_id WHERE s.observation_count<>(SELECT count(*) FROM b WHERE b.parse_run_id=r.parse_run_id)) sealed_evidence_count_mismatch`,
  },
  {
    name: "account_status",
    sql: `${BASE} SELECT e.source_id source,m.status,count(*) count FROM c JOIN eligible e ON e.kind=c.kind AND e.id=c.observation_id AND e.parse_run_id=c.parse_run_id JOIN current_account_mappings m ON m.source_account_id=c.source_account_id GROUP BY 1,2 ORDER BY 1,2 LIMIT 1001`,
  },
  {
    name: "instrument_status",
    sql: `${BASE}, uses AS MATERIALIZED (SELECT e.source_id,u.identifier_id,count(*) n FROM c JOIN eligible e ON e.kind=c.kind AND e.id=c.observation_id AND e.parse_run_id=c.parse_run_id JOIN identity_instrument_uses u ON u.identity_observation_id=c.id GROUP BY 1,2)
    SELECT uses.source_id source,m.status,i.kind,sum(uses.n) count FROM uses JOIN current_instrument_mappings m ON m.identifier_id=uses.identifier_id JOIN instruments i ON i.id=m.instrument_id GROUP BY 1,2,3 ORDER BY 1,2,3 LIMIT 1001`,
  },
  {
    name: "issues",
    sql: `${BASE} SELECT e.source_id source,CASE WHEN j.type='text' AND j.value IN (${ISSUES.map((v) => `'${v}'`).join(",")}) THEN j.value ELSE 'other' END issue,count(*) count FROM c JOIN eligible e ON e.kind=c.kind AND e.id=c.observation_id AND e.parse_run_id=c.parse_run_id JOIN json_each(c.issues_json) j GROUP BY 1,2 ORDER BY 1,2 LIMIT 1001`,
  },
  {
    name: "pending_parses",
    sql: `SELECT a.source_id source,${LINEAGE},count(*) eligible_parses,
    sum(CASE WHEN EXISTS(SELECT 1 FROM eligible_identity_runs r JOIN identity_run_seals s ON s.identity_run_id=r.id WHERE r.parse_run_id=p.id AND r.policy_version>=(${requiredIdentityPolicySql("a")})) THEN 0 ELSE 1 END) pending_parses
    FROM parse_runs p JOIN observation_fetch_artifacts a ON a.id=p.fetch_artifact_id JOIN observation_fetch_runs f ON f.id=a.fetch_run_id
    WHERE p.status='ok' AND ${unitScopedEligibilitySql("f", "a")} GROUP BY 1,2 ORDER BY 1,2 LIMIT 1001`,
  },
  {
    name: "vpass_coverage",
    sql: `SELECT ${LINEAGE},
    count(*) trusted_eligible_parses,count(DISTINCT a.id) trusted_eligible_artifacts,
    sum(CASE WHEN EXISTS(SELECT 1 FROM eligible_identity_runs r JOIN identity_run_seals s ON s.identity_run_id=r.id JOIN identity_vpass_bindings pin ON pin.identity_run_id=r.id WHERE r.parse_run_id=p.id AND r.policy_version>=2 AND pin.financial_unit_id=b.financial_unit_id AND pin.binding_artifact_id=b.binding_artifact_id AND pin.card_token=b.card_token) THEN 1 ELSE 0 END) sealed_pinned_parses
    FROM parse_runs p JOIN observation_fetch_artifacts a ON a.id=p.fetch_artifact_id JOIN observation_fetch_runs f ON f.id=a.fetch_run_id JOIN trusted_vpass_card_bindings b ON b.financial_artifact_id=a.id
    WHERE p.status='ok' AND a.source_id='vpass' AND f.status='success' AND f.failure_count=0 GROUP BY 1`,
  },
  {
    name: "vpass_pins",
    sql: `WITH valid_pins AS MATERIALIZED (SELECT pin.* FROM identity_vpass_bindings pin JOIN identity_runs r ON r.id=pin.identity_run_id JOIN parse_runs p ON p.id=r.parse_run_id JOIN trusted_vpass_card_bindings b ON b.financial_artifact_id=p.fetch_artifact_id AND b.financial_unit_id=pin.financial_unit_id AND b.binding_artifact_id=pin.binding_artifact_id AND b.card_token=pin.card_token), c AS MATERIALIZED (SELECT o.* FROM current_identity_observations o JOIN parse_runs p ON p.id=o.parse_run_id JOIN fetch_artifacts a ON a.id=p.fetch_artifact_id WHERE a.source_id='vpass')
    SELECT
    (SELECT count(*) FROM trusted_vpass_card_bindings b JOIN observation_fetch_artifacts a ON a.id=b.financial_artifact_id JOIN observation_fetch_runs f ON f.id=a.fetch_run_id WHERE f.status='success' AND f.failure_count=0) trusted_eligible_artifacts,
    (SELECT count(*) FROM identity_vpass_bindings) retained_pins,
    (SELECT count(*) FROM identity_vpass_bindings pin WHERE NOT EXISTS(SELECT 1 FROM valid_pins v WHERE v.identity_run_id=pin.identity_run_id)) revoked_pins,
    (SELECT count(*) FROM c JOIN parse_runs p ON p.id=c.parse_run_id WHERE EXISTS(SELECT 1 FROM trusted_vpass_card_bindings b WHERE b.financial_artifact_id=p.fetch_artifact_id)) trusted_current_observations,
    (SELECT count(*) FROM c WHERE EXISTS(SELECT 1 FROM valid_pins pin WHERE pin.identity_run_id=c.identity_run_id)) pinned_current_observations,
    (SELECT count(DISTINCT pin.card_token) FROM valid_pins pin WHERE EXISTS(SELECT 1 FROM c WHERE c.identity_run_id=pin.identity_run_id)) distinct_current_card_tokens,
    (SELECT count(*) FROM c JOIN identity_vpass_bindings pin ON pin.identity_run_id=c.identity_run_id WHERE NOT EXISTS(SELECT 1 FROM valid_pins v WHERE v.identity_run_id=pin.identity_run_id)) invalid_current_pin_exposures,
    (SELECT count(*) FROM c JOIN source_accounts a ON a.id=c.source_account_id WHERE json_extract(a.reference_json,'$[0]')='vpass:card' AND NOT EXISTS(SELECT 1 FROM valid_pins pin WHERE pin.identity_run_id=c.identity_run_id AND pin.card_token=json_extract(a.reference_json,'$[1]'))) unpinned_durable_account_exposures`,
  },
] as const;

const COUNTS = new Set([
  "count",
  "eligible",
  "organized",
  "eligible_parses",
  "pending_parses",
  "duplicate_current_observation",
  "ineligible_current_observation",
  "unsealed_current_identity",
  "orphan_observation_evidence",
  "orphan_account_mapping",
  "orphan_instrument_mapping",
  "sealed_count_mismatch",
  "sealed_evidence_count_mismatch",
  "trusted_eligible_parses",
  "trusted_eligible_artifacts",
  "sealed_pinned_parses",
  "retained_pins",
  "revoked_pins",
  "trusted_current_observations",
  "pinned_current_observations",
  "distinct_current_card_tokens",
  "invalid_current_pin_exposures",
  "unpinned_durable_account_exposures",
]);
const DIMENSIONS = new Set(["source", "kind", "status", "issue", "lineage", "check_name"]);
export function validateIdentityAudit(rows: unknown[][]) {
  if (rows.length !== IDENTITY_AUDIT_QUERIES.length) throw new Error("identity_audit_shape");
  return rows.map((entries, index) => {
    if (entries.length > 1000) throw new Error("identity_audit_cardinality");
    for (const entry of entries) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry))
        throw new Error("identity_audit_shape");
      for (const [key, value] of Object.entries(entry)) {
        if (COUNTS.has(key)) {
          if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
            throw new Error("identity_audit_count");
        } else if (
          !DIMENSIONS.has(key) ||
          typeof value !== "string" ||
          value.length > 128 ||
          !/^[a-zA-Z0-9_-]+$/u.test(value)
        )
          throw new Error("identity_audit_dimension");
      }
    }
    return { name: IDENTITY_AUDIT_QUERIES[index]!.name, rows: entries };
  });
}
