// The preferred display name of each instrument identifier
// (docs/instrument-display-names.md), shared by the identity page, the
// organization read and `kogane.identity.read`. Moved here from
// `services/app/src/preferred-instrument-names.ts` (ADR 0081 point 2), so no
// adapter holds this SQL.
import type { DecisionOrigin } from "../../../domain/src/decision-origin.ts";
import { mappingDecisionOriginSql } from "../../../read-model/src/decision-origin.ts";
import type { SqlExecutor } from "../../../read-model/src/reader.ts";
export interface PreferredInstrumentName {
  label: string;
  reason: "manual" | "provider-current" | "observed-japanese-script";
  decisionOrigin: DecisionOrigin;
  origin: { kind: "transaction" | "position" | "valuation"; id: number } | null;
}

/** Names are display claims, never evidence that two identifiers are equivalent.
 * The current sealed C use supplies the exact identifier; B supplies its name.
 * SBI is a Japanese-language source, so Han-only names are eligible there too.
 * Names from unknown language contexts are not classified as Japanese.
 */
const REQUESTED_CTE = `requested AS MATERIALIZED (
  SELECT m.identifier_id,m.label,m.method,
    ${mappingDecisionOriginSql("instrument_mapping", "m.identifier_id", "m.revision", "m.method")} decisionOrigin
  FROM json_each(?1) requested
  JOIN current_instrument_mappings m ON m.identifier_id=requested.value
)`;

/**
 * Each requested identifier with its current mapping's label, as the name
 * read answers an identifier that has no observed name, and whether it can
 * have one: a rule mapping that some SBI Securities identity observation, of
 * any run, uses as a `security` (`nameEvidence`). It reads no observation and
 * no published-run state: the uses by `identity_instrument_uses_identifier`
 * (CORE 0119), each observation and its source account by their keys. An
 * identifier without such a use never gets a name from
 * `PREFERRED_INSTRUMENT_NAMES_SQL`, whose evidence is a subset of these uses,
 * so this answer is already that read's answer for it.
 */
export const NAME_EVIDENCE_GATE_SQL = `WITH ${REQUESTED_CTE}
SELECT r.identifier_id referenceId,r.label,
  CASE WHEN r.method='manual' THEN 'manual' ELSE 'provider-current' END reason,
  r.decisionOrigin,
  CASE WHEN r.method<>'manual' AND EXISTS(SELECT 1 FROM identity_instrument_uses u
    JOIN identity_observations o ON o.id=u.identity_observation_id
    JOIN source_accounts s ON s.id=o.source_account_id
    WHERE u.identifier_id=r.identifier_id AND u.role='security' AND s.source_id='sbi-securities')
    THEN 1 ELSE 0 END nameEvidence
FROM requested r`;

/**
 * The name read proper. It walks `current_identity_observations`, which
 * materializes the current identity run of every published parse (about a
 * million rows read on production D1 in 2026-12, 1-2 s), so it runs only for
 * the identifiers `NAME_EVIDENCE_GATE_SQL` marks.
 */
export const PREFERRED_INSTRUMENT_NAMES_SQL = `WITH ${REQUESTED_CTE}, eligible AS MATERIALIZED (
  SELECT o.id,o.kind,o.observation_id,o.parse_run_id,u.identifier_id
  FROM current_identity_observations o
  JOIN source_accounts s ON s.id=o.source_account_id AND s.source_id='sbi-securities'
  JOIN identity_instrument_uses u ON u.identity_observation_id=o.id AND u.role='security'
  JOIN requested r ON r.identifier_id=u.identifier_id AND r.method<>'manual'
), named AS (
  SELECT e.identifier_id,e.kind,e.observation_id,
    coalesce(nullif(trim(b.security_name),''),
      CASE WHEN json_type(b.extra_json,'$.securities.securitiesName')='text'
        THEN nullif(trim(json_extract(b.extra_json,'$.securities.securitiesName')),'') END,
      CASE WHEN json_type(b.extra_json,'$.issueName')='text'
        THEN nullif(trim(json_extract(b.extra_json,'$.issueName')),'') END) label
  FROM eligible e JOIN position_observations b
    ON e.kind='position' AND b.id=e.observation_id AND b.parse_run_id=e.parse_run_id
  UNION ALL
  SELECT e.identifier_id,e.kind,e.observation_id,
    coalesce(CASE WHEN json_type(b.extra_json,'$.securities.securitiesName')='text'
        THEN nullif(trim(json_extract(b.extra_json,'$.securities.securitiesName')),'') END,
      CASE WHEN json_type(b.extra_json,'$.issueName')='text'
        THEN nullif(trim(json_extract(b.extra_json,'$.issueName')),'') END) label
  FROM eligible e JOIN transaction_observations b
    ON e.kind='transaction' AND b.id=e.observation_id AND b.parse_run_id=e.parse_run_id
  UNION ALL
  SELECT e.identifier_id,e.kind,e.observation_id,
    coalesce(CASE WHEN json_type(b.extra_json,'$.securities.securitiesName')='text'
        THEN nullif(trim(json_extract(b.extra_json,'$.securities.securitiesName')),'') END,
      CASE WHEN json_type(b.extra_json,'$.issueName')='text'
        THEN nullif(trim(json_extract(b.extra_json,'$.issueName')),'') END) label
  FROM eligible e JOIN valuation_observations b
    ON e.kind='valuation' AND b.id=e.observation_id AND b.parse_run_id=e.parse_run_id
), ranked AS (
  SELECT *,row_number() OVER (PARTITION BY identifier_id ORDER BY
    CASE WHEN label GLOB '*[ぁ-ゖァ-ヺｦ-ﾟ]*' THEN 0 ELSE 1 END,
    label COLLATE BINARY,kind,observation_id) priority
  FROM named WHERE length(label) BETWEEN 1 AND 512
    AND (label GLOB '*[ぁ-ゖァ-ヺｦ-ﾟ]*' OR label GLOB '*[一-龯]*')
) SELECT r.identifier_id referenceId,coalesce(n.label,r.label) label,
  CASE WHEN r.method='manual' THEN 'manual' WHEN n.label IS NOT NULL
    THEN 'observed-japanese-script' ELSE 'provider-current' END reason,
  n.kind,n.observation_id observationId,r.decisionOrigin
  FROM requested r LEFT JOIN ranked n ON n.identifier_id=r.identifier_id AND n.priority=1`;

type NameRow = {
  referenceId: string;
  label: string;
  reason: PreferredInstrumentName["reason"];
  decisionOrigin: DecisionOrigin;
  kind: "transaction" | "position" | "valuation" | null;
  observationId: number | null;
};

function nameOf(row: NameRow): PreferredInstrumentName {
  return {
    label: row.label,
    reason: row.reason,
    decisionOrigin: row.decisionOrigin,
    origin:
      row.kind !== null && row.observationId !== null
        ? { kind: row.kind, id: row.observationId }
        : null,
  };
}

/**
 * At most two set-oriented queries per bounded response page; no
 * process-global cache. The gate answers every identifier; the name read
 * runs only when some identifier can have an observed name, and only for
 * those, so a page of deposits or coins never walks the identity runs.
 */
export async function preferredInstrumentNames(
  sql: SqlExecutor,
  referenceIds: readonly string[],
): Promise<Map<string, PreferredInstrumentName>> {
  const ids = [...new Set(referenceIds)];
  if (ids.length > 500) throw new Error("preferred_instrument_name_budget_invalid");
  if (!ids.length) return new Map();
  const gated = await sql.all<Omit<NameRow, "kind" | "observationId"> & { nameEvidence: 0 | 1 }>(
    NAME_EVIDENCE_GATE_SQL,
    [JSON.stringify(ids)],
  );
  const names = new Map(
    gated.map((row) => [row.referenceId, nameOf({ ...row, kind: null, observationId: null })]),
  );
  const evidenced = gated.filter((row) => row.nameEvidence === 1).map((row) => row.referenceId);
  if (!evidenced.length) return names;
  const rows = await sql.all<NameRow>(PREFERRED_INSTRUMENT_NAMES_SQL, [JSON.stringify(evidenced)]);
  for (const row of rows) names.set(row.referenceId, nameOf(row));
  return names;
}
