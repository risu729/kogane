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

// ADR 0129's amendment of 2026-12-24 gives the Vpass ranking a start: the pages
// of the captures that can be current (CORE 0160). Written out here like the
// rest, so a change to it fails the frozen comparisons; that it never drops a
// current capture is vpass-statement-slots.test.ts's to prove.
const VPASS_START = `vpass_slot_heads AS MATERIALIZED (
         SELECT slot.source_id, slot.unit_key, slot.statement_month, (
           SELECT coalesce(page.fetched_at_ms, page.recorded_at_ms)
           FROM fetch_artifacts page INDEXED BY idx_fetch_artifacts_statement_month
           WHERE coalesce(page.fetched_at_ms, page.recorded_at_ms) IS NOT NULL
             AND page.dataset = 'statement-page'
             AND page.source_id = slot.source_id
             AND CASE WHEN substr(page.artifact_key, 1, 7) = 'months/'
                   THEN substr(page.artifact_key, 8, 6)
                   ELSE substr(page.artifact_key, 23, 6)
                 END = +slot.statement_month
             AND EXISTS (SELECT 1 FROM fetch_units page_unit
                         WHERE page_unit.id = page.fetch_unit_id
                           AND page_unit.unit_key = slot.unit_key)
             AND EXISTS (SELECT 1 FROM observation_fetch_runs page_run
                         WHERE page_run.id = page.fetch_run_id)
             AND NOT EXISTS (
               SELECT 1 FROM fetch_units sibling_unit
               CROSS JOIN fetch_artifacts sibling ON sibling.fetch_unit_id = sibling_unit.id
               CROSS JOIN observation_fetch_artifacts sibling_fa ON sibling_fa.id = sibling.id
               CROSS JOIN observation_fetch_runs sibling_f ON sibling_f.id = sibling_fa.fetch_run_id
               WHERE sibling_unit.fetch_run_id = page.fetch_run_id
                 AND sibling_unit.unit_key = slot.unit_key
                 AND +sibling.fetch_run_id = page.fetch_run_id
                 AND +sibling.source_id = slot.source_id
                 AND +sibling.dataset = 'statement-page'
                 AND CASE WHEN substr(sibling.artifact_key, 1, 7) = 'months/'
                   THEN substr(sibling.artifact_key, 8, 6)
                   ELSE substr(sibling.artifact_key, 23, 6)
                 END = slot.statement_month
                 AND ((sibling_f.status = 'success' AND sibling_f.failure_count = 0 OR (EXISTS (SELECT 1 FROM dataset_snapshot_policies unit_policy
        WHERE unit_policy.source_id = sibling_fa.source_id
          AND unit_policy.dataset = sibling_fa.dataset
          AND unit_policy.unit_scope = 'unit')
      AND EXISTS (SELECT 1 FROM observation_fetch_artifact_units artifact_unit
        WHERE artifact_unit.fetch_artifact_id = sibling_fa.id
          AND artifact_unit.unit_status = 'success')))
                      AND EXISTS (SELECT 1 FROM published_parse_runs sibling_p
                                  WHERE sibling_p.fetch_artifact_id = sibling_fa.id
                                    AND sibling_p.parser_name = 'vpass-statement-page')) IS NOT TRUE
             )
           ORDER BY coalesce(page.fetched_at_ms, page.recorded_at_ms) DESC, page.id DESC
           LIMIT 1
         ) AS head_ms
         FROM vpass_statement_slots slot
       ), vpass_candidate_pages AS MATERIALIZED (
         SELECT run_page.id
         FROM (
           SELECT DISTINCT page.fetch_run_id
           FROM vpass_slot_heads slot
           CROSS JOIN fetch_artifacts page INDEXED BY idx_fetch_artifacts_statement_month
             ON coalesce(page.fetched_at_ms, page.recorded_at_ms) IS NOT NULL
             AND page.dataset = 'statement-page'
             AND page.source_id = slot.source_id
             AND CASE WHEN substr(page.artifact_key, 1, 7) = 'months/'
                   THEN substr(page.artifact_key, 8, 6)
                   ELSE substr(page.artifact_key, 23, 6)
                 END = +slot.statement_month
             AND EXISTS (SELECT 1 FROM fetch_units page_unit
                         WHERE page_unit.id = page.fetch_unit_id
                           AND page_unit.unit_key = slot.unit_key)
             AND coalesce(page.fetched_at_ms, page.recorded_at_ms) = slot.head_ms
         ) head_run
         CROSS JOIN fetch_artifacts run_page
           ON run_page.fetch_run_id = head_run.fetch_run_id
          AND +run_page.dataset = 'statement-page'
       ), `;
const VPASS_PUBLISHED_CAPTURE = PUBLISHED_CAPTURE.replace(
  "FROM published_parse_runs p",
  `FROM vpass_candidate_pages candidate
         CROSS JOIN published_parse_runs p ON p.fetch_artifact_id = candidate.id`,
);

/** The text with the Vpass ranking reading every published statement page again. */
export function beforeVpassSlotStart(sql: string): string {
  if (!sql.includes("vpass_slot_heads")) return sql;
  let text = sql;
  for (const [fragment, before] of [
    [VPASS_START, ""],
    [VPASS_PUBLISHED_CAPTURE, PUBLISHED_CAPTURE],
  ] as const) {
    if (text.split(fragment).length !== 2) throw new Error("Vpass statement start changed");
    text = text.replace(fragment, () => before);
  }
  return text;
}

/** The text without the key and rank derived for `prestia-bank-activity` 1.0.0 rows. */
export function beforePrestiaDerivedKey(sql: string): string {
  const fragments = [
    [
      /                    WHEN p\.parser_name = 'prestia-bank-activity' AND p\.parser_version = '1\.0\.0'\n[\s\S]*?ELSE t\.amount_text END\)\)\)\n/gu,
      "",
    ],
    [
      /CASE coalesce\((json_extract\(t\.extra_json, '\$\._kogane\.sourceView'\)),\n *CASE WHEN p\.parser_name = 'prestia-bank-activity' THEN 'recent' END\)/gu,
      "CASE $1",
    ],
  ] as const;
  return fragments.reduce((text, [fragment, before]) => {
    if (text.match(fragment)?.length !== 1) throw new Error("PRESTIA derived key changed");
    return text.replace(fragment, before);
  }, sql);
}

/** The text with the St.George rows known by their external id again. */
export function beforeStGeorgeRowKey(sql: string): string {
  const occurrences =
    /st_george_occurrences AS \(\n[\s\S]*?AND published\.parser_name = 'st-george-transactions'\n       \), /gu;
  const join = "         LEFT JOIN st_george_occurrences sg ON sg.id = t.id\n";
  const key =
    /                    WHEN p\.parser_name = 'st-george-transactions'\n[\s\S]*?sg\.occurrence\)\n/gu;
  const listed = "                           'smbc-direct-transactions',\n";
  if (
    sql.match(occurrences)?.length !== 1 ||
    sql.split(join).length !== 2 ||
    sql.match(key)?.length !== 1 ||
    sql.split(listed).length !== 2
  )
    throw new Error("St.George row key changed");
  return sql
    .replace(occurrences, "")
    .replace(join, "")
    .replace(key, "")
    .replace(listed, `${listed}                           'st-george-transactions',\n`);
}

export function beforePublishedCaptureIndex(sql: string, selections: number): string {
  const parts = beforeVpassSlotStart(sql).split(PUBLISHED_CAPTURE);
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
// frozen query knew. ADR 0148 gives My Digital Connect's two units of a month
// one slot in it. Both fragments are written out here, so a change to the
// rule fails the frozen comparisons. unit-captures.test.ts proves the delta.
const UNIT_PARSERS = "'[a-z0-9-]+'(?:, '[a-z0-9-]+')*";
const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const UNIT_CAPTURES = new RegExp(
  escaped(`, ranked_unit_captures AS (
         SELECT p.fetch_artifact_id,
                ROW_NUMBER() OVER (
                  PARTITION BY fa.source_id,
                    CASE WHEN p.parser_name = 'mufg-card-unconfirmed-usage' THEN 'mufg-card-confirmed-usage' ELSE p.parser_name END,
                    CASE WHEN p.parser_name = 'mufg-card-unconfirmed-usage' THEN substr(fa.fetch_unit_key, length('un') + 1)
                         ELSE fa.fetch_unit_key END
                  ORDER BY p.parser_name = 'mufg-card-unconfirmed-usage', fa.fetched_at DESC, fa.id DESC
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

// ADR 0129's amendment of 2027-01-01 gives Transactions a start: the captures
// whose rows it shows, decided before any row is read. The rules about a
// capture move there unchanged. Both sides are written out here, so a change to
// the start fails the frozen comparisons; transaction-captures.test.ts proves
// that the text rebuilt here is the one that shipped and that both return the
// same rows.
const TRANSACTION_ELIGIBLE = PUBLISHED_CAPTURE.slice(PUBLISHED_CAPTURE.indexOf("(f.status"));
const TRANSACTION_START = `, transaction_parses AS MATERIALIZED (
         SELECT published.parse_run_id
         FROM published_parse_runs published
         WHERE EXISTS (SELECT 1 FROM transaction_observations parse_row
                       WHERE parse_row.parse_run_id = published.parse_run_id)
       ), transaction_captures AS MATERIALIZED (
         SELECT p.id AS parse_run_id, p.parser_name, p.parser_version, fa.source_id, fa.fetched_at
         FROM transaction_parses published
         CROSS JOIN parse_runs p ON p.id = published.parse_run_id
         CROSS JOIN observation_fetch_artifacts fa ON fa.id = p.fetch_artifact_id
         CROSS JOIN observation_fetch_runs f ON f.id = fa.fetch_run_id
         WHERE ${TRANSACTION_ELIGIBLE}`;
const TRANSACTION_SOURCE = "\n           AND fa.source_id = ?";
const TRANSACTION_START_END = "       )\n       SELECT id, source_id, source_account, as_of,";
const TRANSACTION_ROWS = `         FROM transaction_captures capture
         CROSS JOIN transaction_observations t ON t.parse_run_id = capture.parse_run_id
         LEFT JOIN st_george_occurrences sg ON sg.id = t.id
`;
const TRANSACTION_ROWS_BEFORE = `         FROM transaction_observations t
    JOIN parse_runs p ON p.id = t.parse_run_id
    JOIN observation_fetch_artifacts fa ON fa.id = p.fetch_artifact_id
    JOIN observation_fetch_runs f ON f.id = fa.fetch_run_id
         LEFT JOIN st_george_occurrences sg ON sg.id = t.id
         WHERE EXISTS (SELECT 1 FROM published_parse_runs published WHERE published.parse_run_id = p.id) AND ${TRANSACTION_ELIGIBLE}`;

/** The Transactions text that reads every stored observation, with the source filter outside. */
export function beforeTransactionCaptures(sql: string): string {
  const only = (text: string, fragment: string): [string, string] => {
    const parts = text.split(fragment);
    if (parts.length !== 2) throw new Error("Transactions start changed");
    return parts as [string, string];
  };
  const [ctes, started] = only(sql, TRANSACTION_START);
  const scoped = started.startsWith(TRANSACTION_SOURCE);
  const [rules, listed] = only(
    scoped ? started.slice(TRANSACTION_SOURCE.length) : started,
    TRANSACTION_START_END,
  );
  const [ranked, rest] = only(listed, TRANSACTION_ROWS);
  const columns = ranked
    .replaceAll(/\bcapture\.(source_id|fetched_at)\b/gu, "fa.$1")
    .replaceAll(/\bcapture\.(parser_name|parser_version)\b/gu, "p.$1");
  const text = `${ctes}\n       SELECT id, source_id, source_account, as_of,${columns}${TRANSACTION_ROWS_BEFORE}${rules}${rest}`;
  if (!scoped) return text;
  const [inner, outer] = only(text, "WHERE rank_in_identity = 1)\n      WHERE ");
  return `${inner}WHERE rank_in_identity = 1)\n      WHERE source_id = ?${
    outer.startsWith("1") ? outer.slice(1) : ` AND ${outer}`
  }`;
}
