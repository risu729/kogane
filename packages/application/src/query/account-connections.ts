// The account connection reviews (migration 0023, docs/account-connections.md):
// the inventory the identity page lists, and the connection each account row
// of the identity and organization reads shows. Moved here from
// `services/app/src/account-connections.ts` (ADR 0081 point 2), so the screens
// and `kogane.identity.read` read the reviews through one function and no
// adapter holds this SQL.
import type { AccountConnection } from "../../../observation-shared/src/account-connection-contract.ts";
import type { SqlExecutor } from "../../../read-model/src/reader.ts";
export type { AccountConnection };
/** Every current connection review, bounded; the account labels read it (ADR 0120). */
export const CONNECTION_REVIEWS_SQL =
  "SELECT * FROM current_account_connection_reviews ORDER BY producer_id,connection_key LIMIT 65";
interface ReviewRow {
  producer_id: string;
  connection_key: string;
  label: string;
  status: "confirmed" | "unresolved";
  related_source_id: string | null;
  direct_producer_id: string | null;
  reason: string;
  detail_artifact_id: number;
  direct_artifact_id: number | null;
  branch_artifact_id: number | null;
  /** The SMBC AUD balance capture a review pinned (CORE 0120; absent before it). */
  foreign_artifact_id?: number | null;
  direct_reference_ids_json: string;
  evidence_eligible: number;
  revision: number;
}
export function connectionReferenceSet(json: string): Set<string> {
  if (json.length > 26001) throw new Error("connection_direct_reference_limit");
  let values: unknown;
  try {
    values = JSON.parse(json);
  } catch {
    throw new Error("connection_direct_reference_invalid");
  }
  if (
    !Array.isArray(values) ||
    values.length > 100 ||
    values.some((v) => typeof v !== "string" || v.length < 1 || v.length > 256) ||
    new Set(values).size !== values.length
  )
    throw new Error("connection_direct_reference_invalid");
  return new Set(values as string[]);
}
function presentation(row: ReviewRow): AccountConnection {
  return {
    label: row.label,
    status: row.evidence_eligible ? row.status : "evidence-ineligible",
    relation: row.status === "confirmed" ? "same-provider-connection" : "candidate",
    relatedSource: row.related_source_id,
    reason: row.evidence_eligible
      ? row.reason
      : "対応根拠の原本が現在の集計対象外です。過去の確認記録のみを表示しています。",
    leafBinding: "unresolved",
    evidenceArtifactIds: [
      row.detail_artifact_id,
      row.direct_artifact_id,
      row.branch_artifact_id,
      row.foreign_artifact_id ?? null,
    ].filter((id): id is number => id !== null),
    revision: row.revision,
  };
}
/** Every current review; more than the inventory bound is refused, not cut. */
async function reviews(sql: SqlExecutor): Promise<ReviewRow[]> {
  const rows = await sql.all<ReviewRow>(CONNECTION_REVIEWS_SQL, []);
  if (rows.length > 64) throw new Error("connection_inventory_limit");
  return rows;
}
/** Invoke only behind the existing Access gate. No raw identifiers are returned. */
export async function listAccountConnections(sql: SqlExecutor): Promise<AccountConnection[]> {
  const rows = await reviews(sql);
  return rows.map((row) => {
    connectionReferenceSet(row.direct_reference_ids_json);
    return presentation(row);
  });
}

// The source id and the reviewed producer's complete, single-element tuple
// are indexed. Both rule mappings must still name the caller's mirror entity.
// No observations or decisions take part in the lookup.
const MIRRORS_SQL = `SELECT i.key candidate
 FROM json_each(?1) i
 CROSS JOIN source_accounts s ON s.id=json_extract(i.value,'$.referenceId')
 CROSS JOIN source_accounts reviewed ON reviewed.source_id=s.source_id
  AND reviewed.producer_id=json_extract(i.value,'$.reviewProducer')
  AND reviewed.reference_json=s.reference_json
 CROSS JOIN current_account_mappings m ON m.source_account_id=s.id
 CROSS JOIN current_account_mappings proof ON proof.source_account_id=reviewed.id
 CROSS JOIN accounts a ON a.id=m.account_id
 WHERE s.source_id='moneyforward-me' AND s.producer_id=json_extract(i.value,'$.producer')
  AND s.reference_json=json_array(json_extract(i.value,'$.sourceAccount'))
  AND m.account_id=json_extract(i.value,'$.currentTargetId') AND proof.account_id=m.account_id
  AND m.method='rule' AND proof.method='rule'
  AND m.status='provider-local' AND proof.status='provider-local'
  AND a.role='aggregator-mirror' AND a.status='provider-local'`;

export interface ConnectionReference {
  referenceId: string;
  source: string;
  producer: string;
  sourceAccount: string;
  /** Only current per-reference displays opt into the verified mirror lookup. */
  currentTargetId?: string | undefined;
}

/** Exact reference IDs determine which direct accounts a retained proof covers. */
export async function readAccountConnections(
  sql: SqlExecutor,
  refs: ConnectionReference[],
): Promise<Map<string, AccountConnection>> {
  if (refs.length > 5501) throw new Error("connection_reference_limit");
  const parsed = (await reviews(sql)).map((row) => ({
    ...row,
    directReferences: connectionReferenceSet(row.direct_reference_ids_json),
  }));
  const result = new Map<string, AccountConnection>();
  const candidates: { ref: ConnectionReference; review: ReviewRow }[] = [];
  for (const ref of refs) {
    const matches = parsed.filter(
      (row) =>
        (ref.source === "moneyforward-me" &&
          ref.producer === row.producer_id &&
          ref.sourceAccount === `moneyforward-me:${row.connection_key}`) ||
        (row.status === "confirmed" &&
          ref.source === row.related_source_id &&
          ref.producer === row.direct_producer_id &&
          row.directReferences.has(ref.referenceId)),
    );
    // A producer's own chain always wins, including excluded evidence.
    // Never choose between chains or use labels to infer correspondence.
    if (
      matches.length === 0 &&
      ref.currentTargetId &&
      ref.source === "moneyforward-me" &&
      /^moneyforward-me:moneyforward-account-v2-[0-9a-f]{64}$/u.test(ref.sourceAccount)
    ) {
      const sameKey = parsed.filter(
        (row) => ref.sourceAccount === "moneyforward-me:" + row.connection_key,
      );
      if (sameKey.length === 1 && sameKey[0]!.evidence_eligible === 1)
        candidates.push({ ref, review: sameKey[0]! });
    }
    if (matches.length === 1) result.set(ref.referenceId, presentation(matches[0]!));
    if (matches.length > 1)
      result.set(ref.referenceId, {
        label: "取得経路間の対応を要確認",
        status: "unresolved",
        relation: "candidate",
        relatedSource: null,
        reason: "複数の連携が同じ取得元の参照に対応しています。個別口座の対応は確定していません。",
        leafBinding: "unresolved",
        evidenceArtifactIds: [
          ...new Set(matches.flatMap((row) => presentation(row).evidenceArtifactIds)),
        ],
        revision: Math.max(...matches.map((row) => row.revision)),
      });
  }
  if (candidates.length) {
    const mirrors = await sql.all<{ candidate: number }>(MIRRORS_SQL, [
      JSON.stringify(
        candidates.map(({ ref, review }) => ({
          referenceId: ref.referenceId,
          producer: ref.producer,
          sourceAccount: ref.sourceAccount,
          currentTargetId: ref.currentTargetId,
          reviewProducer: review.producer_id,
        })),
      ),
    ]);
    for (const { candidate } of mirrors) {
      const { ref, review } = candidates[candidate]!;
      if (!result.has(ref.referenceId)) result.set(ref.referenceId, presentation(review));
    }
  }
  return result;
}

/**
 * A reviewed provider name describes an MF connection, never a leaf account.
 * A connection confirmed against the direct captures (ADR 0133) says so; the
 * leaf account stays unknown either way.
 */
export function connectionAccountLabel(
  currentLabel: string,
  method: "rule" | "manual",
  source: string,
  connection: AccountConnection | undefined,
): string {
  if (
    source !== "moneyforward-me" ||
    method === "manual" ||
    !connection ||
    connection.status === "evidence-ineligible"
  )
    return currentLabel;
  return connection.status === "confirmed"
    ? `${connection.label}（直接取得と同じ接続先・個別口座未確定）`
    : `${connection.label}（個別口座未確定）`;
}
