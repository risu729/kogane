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

// ADR 0143 adds one more capture selection to Transactions, for parsers no
// frozen query knew. Both fragments are written out here, so a change to the
// rule fails the frozen comparisons. unit-captures.test.ts proves the delta.
const UNIT_PARSERS = "'[a-z0-9-]+'(?:, '[a-z0-9-]+')*";
const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const UNIT_CAPTURES = new RegExp(
  escaped(`, ranked_unit_captures AS (
         SELECT p.fetch_artifact_id,
                ROW_NUMBER() OVER (
                  PARTITION BY fa.source_id, p.parser_name, fa.fetch_unit_key
                  ORDER BY fa.fetched_at DESC, fa.id DESC
                ) AS capture_rank
         ${PUBLISHED_CAPTURE}
           AND p.parser_name IN (<parsers>)
           AND EXISTS (SELECT 1 FROM transaction_observations unit_row
                       WHERE unit_row.parse_run_id = p.parse_run_id)
       ), current_unit_captures AS (
         SELECT fetch_artifact_id
         FROM ranked_unit_captures
         WHERE capture_rank = 1
       )`).replace("<parsers>", UNIT_PARSERS),
  "u",
);
const UNIT_GUARD = new RegExp(
  escaped(`           AND (
             p.parser_name NOT IN (<parsers>)
             OR fa.id IN (SELECT fetch_artifact_id FROM current_unit_captures)
           )
`).replace("<parsers>", UNIT_PARSERS),
  "u",
);

/** The Transactions text without the unit-capture rule. */
export function beforeUnitCaptures(sql: string): string {
  let text = sql;
  for (const fragment of [UNIT_CAPTURES, UNIT_GUARD]) {
    if (text.split(fragment).length !== 2) throw new Error("unit capture rule changed");
    text = text.replace(fragment, "");
  }
  return text;
}
