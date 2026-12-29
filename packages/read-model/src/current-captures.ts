// The shipped Transactions/Balances capture selections (ADR 0045 amendment).
// Compose these texts, never copy their rules into a second reader. They
// select published eligible captures, not full provider-history coverage.
import { publishedParses, unitParseable, visibleEvidence } from "./concepts";

/**
 * Each capture selection below and in sql.ts asks for named parsers. The
 * published pointer supplies the parser and artifact directly (CORE 0026
 * checks both on every publication and 0017 preserves the parse's identity).
 * Start at that parser in CORE 0108's covering index, then look up visible
 * artifacts and runs by key even without table statistics. The coalesce
 * predicate matches the partial index. Keep activeStateProjection's same
 * eligibility check for a successful run or independent successful unit.
 */
export const PUBLISHED_CAPTURES = publishedCapturesFrom(`${publishedParses.relation} p`);

/** The same chain and eligibility from `start`, which yields publications as `p`. */
export function publishedCapturesFrom(start: string): string {
  return `FROM ${start}
         CROSS JOIN ${visibleEvidence.fetchArtifacts} fa ON fa.id = p.fetch_artifact_id
         CROSS JOIN ${visibleEvidence.fetchRuns} f ON f.id = fa.fetch_run_id
         WHERE coalesce(p.parser_name, p.parse_run_id) IS NOT NULL
           AND ${unitParseable.policyPredicate("f", "fa")}`;
}

/** The existing partition expression, not a new date parser. */
export const MONEYFORWARD_MONTH = (fa: string): string => `substr(${fa}.artifact_key, -12, 7)`;
/** The existing connection partition, not an account identity resolution. */
export const MYJCB_PAST_MONTHS_CONNECTION = (fa: string): string =>
  `substr(${fa}.artifact_key, 1, instr(${fa}.artifact_key, '/') - 1)`;

export const SMBC_DIRECT_SNAPSHOT_CTES = `ranked_smbc_direct_snapshots AS (
         SELECT p.fetch_artifact_id,
                ROW_NUMBER() OVER (
                  PARTITION BY fa.source_id, fa.artifact_key
                  ORDER BY fa.fetched_at DESC, fa.id DESC
                ) AS snapshot_rank
         ${PUBLISHED_CAPTURES}
           AND p.parser_name = 'smbc-direct-transactions'
           AND fa.dataset = 'transactions-normalized'
       ), current_smbc_direct_snapshots AS (
         SELECT fetch_artifact_id
         FROM ranked_smbc_direct_snapshots
         WHERE snapshot_rank = 1
       )`;

/**
 * Parsers whose artifact restates one whole fetch unit (such as one month) and
 * whose rows carry no provider id that is stable between two captures. The
 * same row in a later capture can't be recognised, so Transactions shows the
 * rows of one capture per unit: the newest published one that has rows. An
 * empty capture never hides rows, because none of these providers' empty
 * views proves that an earlier row was withdrawn (docs/read-model.md).
 *
 * My Digital Connect reads a card's month under two units: `unconfirmed:…`
 * until its bill is confirmed, then `confirmed:…`. Both are one slot here, and
 * the confirmed rows win however old they are, so no purchase shows twice.
 */
export const UNIT_CAPTURE_PARSERS: readonly string[] = [
  "d-point-history",
  "epos-monthly-usage",
  "jal-mileage-bank-miles-activity",
  "mufg-card-confirmed-usage",
  "mufg-card-unconfirmed-usage",
  "smart-ex-points-history",
  "wester-points-history",
];

export const UNIT_CAPTURE_PARSER_LIST = UNIT_CAPTURE_PARSERS.map((name) => `'${name}'`).join(", ");

const UNCONFIRMED = "p.parser_name = 'mufg-card-unconfirmed-usage'";

export const UNIT_CAPTURE_CTES = `ranked_unit_captures AS (
         SELECT p.fetch_artifact_id,
                ROW_NUMBER() OVER (
                  PARTITION BY fa.source_id,
                    CASE WHEN ${UNCONFIRMED} THEN 'mufg-card-confirmed-usage' ELSE p.parser_name END,
                    CASE WHEN ${UNCONFIRMED} THEN substr(fa.fetch_unit_key, length('un') + 1)
                         ELSE fa.fetch_unit_key END
                  ORDER BY ${UNCONFIRMED}, fa.fetched_at DESC, fa.id DESC
                ) AS capture_rank
         ${PUBLISHED_CAPTURES}
           AND p.parser_name IN (${UNIT_CAPTURE_PARSER_LIST})
           AND EXISTS (SELECT 1 FROM transaction_observations unit_row
                       WHERE unit_row.parse_run_id = p.parse_run_id)
       ), current_unit_captures AS (
         SELECT fetch_artifact_id
         FROM ranked_unit_captures
         WHERE capture_rank = 1
       )`;

export const UNIT_CAPTURE_MEMBER = "fa.id IN (SELECT fetch_artifact_id FROM current_unit_captures)";

export const MONEYFORWARD_SNAPSHOT_CTES = `ranked_moneyforward_snapshots AS (
         SELECT p.fetch_artifact_id,
                ROW_NUMBER() OVER (
                  PARTITION BY fa.source_id, fa.fetch_unit_key, ${MONEYFORWARD_MONTH("fa")}
                  ORDER BY fa.fetched_at DESC, fa.id DESC
                ) AS snapshot_rank
         ${PUBLISHED_CAPTURES}
           AND p.parser_name = 'moneyforward-monthly-transactions'
           AND fa.dataset = 'monthly-transactions'
           AND (fa.fetch_unit_key LIKE 'moneyforward-account-v1-%'
             OR fa.fetch_unit_key LIKE 'moneyforward-account-v2-%')
       ), current_moneyforward_snapshots AS (
         SELECT fetch_artifact_id
         FROM ranked_moneyforward_snapshots
         WHERE snapshot_rank = 1
       )`;

// V Point publishes one balance across three page datasets; a run is complete
// only when all three parsed and every expected artifact of the run parsed.
export const ELIGIBLE_VPOINT_RUNS = `eligible_vpoint_runs AS (
         SELECT DISTINCT f.id AS fetch_run_id, fa.source_id, f.completed_at
         ${PUBLISHED_CAPTURES}
           AND p.parser_name IN (
             'v-point-balance-info', 'v-point-smfg-point', 'v-point-history-page'
           )
         GROUP BY f.id, fa.source_id, f.completed_at
         HAVING COUNT(DISTINCT p.parser_name) = 3
            AND COUNT(DISTINCT p.fetch_artifact_id) = (
              SELECT COUNT(*)
              FROM ${visibleEvidence.fetchArtifacts} expected_fa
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
       )`;

/**
 * Balances' legacy MyJCB name collides with the credit-ledger CTE. Only the
 * quality composition uses cq_.
 */
export function myjcbPastMonthsSnapshotCtes(prefix: "" | "cq_" = ""): string {
  return `${prefix}ranked_myjcb_snapshots AS (
         SELECT p.fetch_artifact_id,
                ROW_NUMBER() OVER (
                  PARTITION BY
                    fa.source_id,
                    ${MYJCB_PAST_MONTHS_CONNECTION("fa")}
                  ORDER BY fa.fetched_at DESC, fa.id DESC
                ) AS snapshot_rank
         ${PUBLISHED_CAPTURES}
           AND p.parser_name = 'myjcb-credit-past-month-balances'
           AND fa.dataset = 'credit-past-months'
       ), ${prefix}current_myjcb_snapshots AS (
         SELECT fetch_artifact_id
         FROM ${prefix}ranked_myjcb_snapshots
         WHERE snapshot_rank = 1
       )`;
}

export const SMBC_DIRECT_MEMBER =
  "fa.id IN (SELECT fetch_artifact_id FROM current_smbc_direct_snapshots)";
export const MONEYFORWARD_MEMBER =
  "fa.id IN (SELECT fetch_artifact_id FROM current_moneyforward_snapshots)";
export const VPOINT_MEMBER = "f.id IN (SELECT fetch_run_id FROM current_vpoint_runs)";
export const MYJCB_PAST_MONTHS_MEMBER =
  "fa.id IN (SELECT fetch_artifact_id FROM cq_current_myjcb_snapshots)";
