// The reads behind cross-identifier instrument resolution (ADR 0055,
// docs/identity.md). Three bounded reads, none of which writes:
//
// - `INSTRUMENT_FACTS_SQL`: every identifier whose current mapping targets a
//   security, crypto or product instrument and that a currently published,
//   sealed identity observation uses, one row per (identifier, source,
//   stated currency, unconfirmed). A use as `security` is denominated by the unit
//   the same identity observation names as its `trade-unit`; by its `unit`
//   only when it names no trade unit or the trade unit is a crypto asset
//   code (`provider-asset-code`, an exchange product's base). A denominating
//   unit that is a resolved currency (`iso4217`, `currency-variant`) is
//   stated; any other (an unresolved provider code, say), or none at all (a
//   provider row with no currency), makes the use's currency unconfirmed,
//   never dropped and never replaced by the other unit. A use in another
//   role states none.
//   The current mapping is also marked when a `rule` assign decision made it
//   (`ruleAdopted`): the identity writer records no decision for its own
//   mappings, so only an automatic adoption has one.
// - `LISTED_AS_SQL`: the current `listed_as` relation per (instrument,
//   identifier): its newest decision, ordered as the change lifecycle orders
//   a relation's history, or its newest proposal when it has no decision.
// - `INSTRUMENT_HISTORY_SQL`: the mapping revisions, mapping decisions and
//   `listed_as` relations of up to `INSTRUMENT_HISTORY_BOUND` identifiers, in
//   the order they were written. The bound is on identifiers, not rows: every
//   entry of each named identifier is returned.
//
// CORE 0146 retains the distinct identifier references of each sealed
// identity run. Look up uses through the current eligible identifiers,
// then apply CORE 0118's publication and policy gates. The bounds and
// denomination decisions remain in the reader (ADR 0055).
import { unitParseable, visibleEvidence } from "./concepts";
import type { SqlExecutor } from "./reader";
import type { DecisionOrigin } from "../../domain/src/decision-origin.ts";
import { decisionOriginSql, mappingDecisionOriginSql } from "./decision-origin.ts";

/** Rows of `INSTRUMENT_FACTS_SQL` one read may return; more is refused, never cut. */
export const INSTRUMENT_FACTS_ROW_BOUND = 10_000;
/** `listed_as` relations one read may return; more is refused, never cut. */
export const LISTED_AS_ROW_BOUND = 10_000;
/** Identifiers one history read may name. A bound on identifiers, not on rows. */
export const INSTRUMENT_HISTORY_BOUND = 100;

export const INSTRUMENT_FACTS_SQL = `WITH eligible AS MATERIALIZED (
 SELECT m.identifier_id,m.instrument_id,m.method,m.status,m.revision,m.label,i.kind,
  CASE WHEN m.method='rule' AND EXISTS(SELECT 1 FROM decision_revisions d
   WHERE d.subject_kind='instrument_mapping' AND d.subject_ref=m.identifier_id
    AND d.revision=m.revision AND d.decision_kind='assign' AND d.method='rule') THEN 1 ELSE 0 END AS rule_adopted
 FROM current_instrument_mappings m JOIN instruments i ON i.id=m.instrument_id
 WHERE i.kind IN ('security','crypto','product')
), uses AS NOT MATERIALIZED (
 -- Both probes use the primary key. The wanted set needs just run
 -- ids, so avoid copying all denomination references into a temp table.
 SELECT u.identifier_id,u.identity_run_id,u.is_security,u.trade_unit_id,u.unit_id
 FROM eligible e CROSS JOIN sealed_instrument_uses u ON u.identifier_id=e.identifier_id
), wanted AS MATERIALIZED (
 SELECT DISTINCT identity_run_id FROM uses
), current_runs AS MATERIALIZED (
 -- CORE 0118's publication, visibility and unit gates. Test newer policies
 -- against every eligible seal, including runs with no matching uses.
 -- CORE 0026 permits publication only for a successful parse of this
 -- artifact. The observation provenance trigger pins the account source.
 SELECT r.id,a.source_id
 FROM wanted w
 CROSS JOIN eligible_identity_runs r ON r.id=w.identity_run_id
 CROSS JOIN identity_run_seals seal ON seal.identity_run_id=r.id
 CROSS JOIN published_parse_runs pub ON pub.parse_run_id=r.parse_run_id
 CROSS JOIN parse_runs p ON p.id=pub.parse_run_id
 CROSS JOIN ${visibleEvidence.fetchArtifacts} a ON a.id=p.fetch_artifact_id
 CROSS JOIN ${visibleEvidence.fetchRuns} f ON f.id=a.fetch_run_id
 WHERE ${unitParseable.policyPredicate("f", "a")}
   AND NOT EXISTS (
     SELECT 1 FROM eligible_identity_runs newer
     CROSS JOIN identity_run_seals ns ON ns.identity_run_id=newer.id
     WHERE newer.parse_run_id=r.parse_run_id AND newer.policy_version>r.policy_version
   )
), distinct_refs AS MATERIALIZED (
 -- Index the smaller current-run set for the second probe. Collapse
 -- repeated references across captures before resolving their units.
 SELECT DISTINCT x.identifier_id,r.source_id,x.is_security,x.trade_unit_id,x.unit_id
 FROM uses x CROSS JOIN current_runs r ON r.id=x.identity_run_id
), denominated AS (
 SELECT x.identifier_id,x.source_id,x.is_security,
  CASE WHEN x.is_security=0 THEN NULL
   WHEN x.trade_unit_id IS NOT NULL AND td.namespace<>'provider-asset-code' THEN x.trade_unit_id
   ELSE x.unit_id END AS unit_id
 FROM distinct_refs x
 LEFT JOIN instrument_identifiers td ON td.id=x.trade_unit_id
), stated AS (
 SELECT DISTINCT y.identifier_id,y.source_id,
  CASE WHEN c.namespace IN ('iso4217','currency-variant') THEN c.value END AS currency,
  CASE WHEN y.is_security=1 AND (c.id IS NULL OR c.namespace NOT IN ('iso4217','currency-variant'))
   THEN 1 ELSE 0 END AS unconfirmed
 FROM denominated y LEFT JOIN instrument_identifiers c ON c.id=y.unit_id
)
SELECT e.identifier_id AS identifierId,e.instrument_id AS instrumentId,e.method,e.status,
 e.revision,e.kind,e.label,e.rule_adopted AS ruleAdopted,d.namespace,d.scope,d.value,d.details_json AS details,
 s.source_id AS sourceId,s.currency,s.unconfirmed AS currencyUnconfirmed
FROM stated s JOIN eligible e ON e.identifier_id=s.identifier_id
JOIN instrument_identifiers d ON d.id=s.identifier_id
ORDER BY e.identifier_id,s.source_id,s.currency,s.unconfirmed
LIMIT ${INSTRUMENT_FACTS_ROW_BOUND + 1}`;

/**
 * The candidate review's existing observation budget. For every
 * published parse, read the observation count of its sealed identity
 * runs (`identity_seal_complete` makes that count equal
 * to the parse's observations, so every sealed run of one parse states the
 * same number). It reads one row per published parse, never an observation.
 * It is exact when every such run is eligible and an upper bound otherwise
 * (a failed fetch run or an unbound Vpass run is counted, not walked), so a
 * bound checked against it fails closed.
 */
export const IDENTITY_OBSERVATION_COUNT_SQL = `SELECT coalesce(sum(n),0) AS n FROM (
 SELECT max(s.observation_count) AS n
 FROM published_parse_runs pub
 JOIN identity_runs r ON r.parse_run_id=pub.parse_run_id
 JOIN identity_run_seals s ON s.identity_run_id=r.id
 GROUP BY pub.parse_run_id
)`;

export interface InstrumentFactsRow {
  identifierId: string;
  instrumentId: string;
  method: "rule" | "manual";
  status: "identified" | "provider-local" | "aggregate" | "unresolved";
  revision: number;
  kind: string;
  label: string;
  /**
   * 1 when the current mapping is a `rule` mapping with a `rule` assign
   * decision at its revision: an automatic adoption (`instrument-auto-v1`),
   * not the identity rule's own mapping, which has no decision.
   */
  ruleAdopted: 0 | 1;
  namespace: string;
  scope: string;
  value: string;
  /** `instrument_identifiers.details_json`, as the identity rule stored it. */
  details: string;
  sourceId: string;
  /** A resolved currency the use is denominated in, or null. */
  currency: string | null;
  /** 1 when a use as `security` has no denominating unit, or one that is not a resolved currency. */
  currencyUnconfirmed: 0 | 1;
}

/**
 * The current `listed_as` row per (instrument, identifier): the newest
 * decision (`accepted`, `rejected` or `released`) by `created_at` and then
 * `id`, or the newest proposal when the pair has no decision. A proposal
 * recorded after a rejection changes nothing (INV07), so it must not re-open a
 * candidate a person kept apart (ADR 0017's amendment of 2026-11-06). Read
 * through an `entity_relations` index on the kind and a ref prefix range.
 */
export const LISTED_AS_SQL = `SELECT fromRef,toRef,status FROM (
 SELECT r.from_ref AS fromRef,r.to_ref AS toRef,r.status,
  row_number() OVER (PARTITION BY r.from_ref,r.to_ref
   ORDER BY r.status<>'proposed' DESC,r.created_at DESC,r.id DESC) AS rank
 FROM entity_relations r
 WHERE r.kind='listed_as' AND r.to_ref>='identifier:' AND r.to_ref<'identifier;'
  AND r.from_ref>='instrument:' AND r.from_ref<'instrument;'
) WHERE rank=1 ORDER BY fromRef,toRef LIMIT ${LISTED_AS_ROW_BOUND + 1}`;

export interface ListedAsRow {
  fromRef: string;
  toRef: string;
  status: "proposed" | "accepted" | "rejected" | "released";
}

/**
 * ?1 a JSON array of identifier ids. Mapping revisions, mapping decisions and
 * `listed_as` relations naming them, each through its own index: `CROSS JOIN`
 * keeps the requested ids the outer loop, so each branch is a keyed lookup.
 */
export const INSTRUMENT_HISTORY_SQL = `WITH wanted AS (SELECT DISTINCT value AS identifier_id FROM json_each(?1))
SELECT 'mapping' AS entry,m.identifier_id AS identifierId,m.revision,m.created_at AS createdAt,
 m.method,NULL AS decisionKind,m.reason,m.instrument_id AS instrumentId,m.status,m.label,
 m.policy_version AS policyVersion,m.id AS recordId,NULL AS supersededBy,NULL AS relationStatus,
 NULL AS fromRef,
 ${mappingDecisionOriginSql("instrument_mapping", "m.identifier_id", "m.revision", "m.method")} AS decisionOrigin
FROM wanted w CROSS JOIN instrument_mappings m ON m.identifier_id=w.identifier_id
UNION ALL
SELECT 'decision',d.subject_ref,d.revision,d.created_at,d.method,d.decision_kind,d.reason,NULL,NULL,
 NULL,NULL,d.id,d.superseded_by,NULL,NULL,${decisionOriginSql("d")}
FROM wanted w CROSS JOIN decision_revisions d
 ON d.subject_kind='instrument_mapping' AND d.subject_ref=w.identifier_id
UNION ALL
SELECT 'relation',substr(r.to_ref,12),d.revision,r.created_at,d.method,d.decision_kind,d.reason,NULL,
 NULL,NULL,NULL,r.id,NULL,r.status,r.from_ref,${decisionOriginSql("d")}
FROM wanted w CROSS JOIN entity_relations r
 ON r.kind='listed_as' AND r.to_ref='identifier:'||w.identifier_id
JOIN decision_revisions d ON d.id=r.decision_revision_id
ORDER BY identifierId,createdAt,entry,revision,recordId`;

export interface InstrumentHistoryRow {
  entry: "mapping" | "decision" | "relation";
  identifierId: string;
  revision: number;
  createdAt: string;
  method: string;
  decisionOrigin: DecisionOrigin;
  decisionKind: string | null;
  reason: string;
  instrumentId: string | null;
  status: string | null;
  label: string | null;
  policyVersion: number | null;
  recordId: string;
  supersededBy: string | null;
  relationStatus: string | null;
  fromRef: string | null;
}

export async function readInstrumentFacts(sql: SqlExecutor): Promise<InstrumentFactsRow[]> {
  return sql.all<InstrumentFactsRow>(INSTRUMENT_FACTS_SQL, []);
}

export async function readIdentityObservationCount(sql: SqlExecutor): Promise<number> {
  return (await sql.first<{ n: number }>(IDENTITY_OBSERVATION_COUNT_SQL, []))?.n ?? 0;
}

export async function readListedAs(sql: SqlExecutor): Promise<ListedAsRow[]> {
  return sql.all<ListedAsRow>(LISTED_AS_SQL, []);
}

export async function readInstrumentHistory(
  sql: SqlExecutor,
  identifierIds: readonly string[],
): Promise<InstrumentHistoryRow[]> {
  return sql.all<InstrumentHistoryRow>(INSTRUMENT_HISTORY_SQL, [JSON.stringify(identifierIds)]);
}
