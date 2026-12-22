// Freeze both sides of ADR 0129's parser-keyed capture lookup. The old
// SQL is from 6d0cae34. Neither side imports a production CTE builder.
// The rankings and completeness checks surrounding these reads must stay
// byte-identical to the frozen full queries in the differential suites.
const LEGACY_CAPTURE = `FROM parse_runs p
    JOIN observation_fetch_artifacts fa ON fa.id = p.fetch_artifact_id
    JOIN observation_fetch_runs f ON f.id = fa.fetch_run_id
         WHERE EXISTS (SELECT 1 FROM published_parse_runs published WHERE published.parse_run_id = p.id) AND (f.status = 'success' AND f.failure_count = 0 OR (EXISTS (SELECT 1 FROM dataset_snapshot_policies unit_policy
        WHERE unit_policy.source_id = fa.source_id
          AND unit_policy.dataset = fa.dataset
          AND unit_policy.unit_scope = 'unit')
      AND EXISTS (SELECT 1 FROM observation_fetch_artifact_units artifact_unit
        WHERE artifact_unit.fetch_artifact_id = fa.id
          AND artifact_unit.unit_status = 'success')))`;
const PUBLISHED_CAPTURE = `FROM published_parse_runs p
         CROSS JOIN observation_fetch_artifacts fa ON fa.id = p.fetch_artifact_id
         CROSS JOIN observation_fetch_runs f ON f.id = fa.fetch_run_id
         WHERE coalesce(p.parser_name, p.parse_run_id) IS NOT NULL
           AND (f.status = 'success' AND f.failure_count = 0 OR (EXISTS (SELECT 1 FROM dataset_snapshot_policies unit_policy
        WHERE unit_policy.source_id = fa.source_id
          AND unit_policy.dataset = fa.dataset
          AND unit_policy.unit_scope = 'unit')
      AND EXISTS (SELECT 1 FROM observation_fetch_artifact_units artifact_unit
        WHERE artifact_unit.fetch_artifact_id = fa.id
          AND artifact_unit.unit_status = 'success')))`;

// MyJCB's nested ledger ranking indents the older WHERE two spaces further.
const NESTED_LEGACY = LEGACY_CAPTURE.replace("\n         WHERE", "\n           WHERE");
const NESTED = "\n           ";

export function beforePublishedCaptureIndex(sql: string, selections: number): string {
  const parts = sql.split(PUBLISHED_CAPTURE);
  if (parts.length !== selections + 1) throw new Error("capture selection count changed");
  return parts
    .map((part, i) =>
      i === selections ? part : part + (part.endsWith(NESTED) ? NESTED_LEGACY : LEGACY_CAPTURE),
    )
    .join("");
}

// Compare a current plan with the same index access on the frozen Sony SQL.
// The result comparison must still use the unmodified, shipped query.
export function withPublishedCaptureIndex(sql: string, selections: number): string {
  const indexed = sql
    .replaceAll(NESTED_LEGACY, PUBLISHED_CAPTURE)
    .replaceAll(LEGACY_CAPTURE, PUBLISHED_CAPTURE);
  if (beforePublishedCaptureIndex(indexed, selections) !== sql)
    throw new Error("capture selection replacement changed other SQL");
  return indexed;
}
