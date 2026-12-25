// Metadata extraction as a versioned transform (design review D02, A04).
//
// The values a parser sees beyond the raw bytes - a statement state, a
// statement period, a manifest-corrected media type - are interpretation
// results, not a cache. Each extraction therefore names the release that
// produced it and the evidence it read, and is stored as an append-only
// `metadata_projections` row (migration 0027). Reading the same evidence with
// a new extractor adds a row; the parse runs that used the old one keep
// pointing at it.

/** The one extractor release of this build. Every projection and every parser
 * release names it, so a later extractor is told apart from it. */
export const LEGACY_METADATA_RELEASE = "legacy-metadata-v1";

/** Safe failure codes only; never provider text, values or URLs. */
export class MetadataError extends Error {}

/** The parser-visible metadata one extraction produced. `mime` is null when
 * the extractor makes no claim and Layer A's declared media type stands. */
export interface MetadataOutput {
  mime: string | null;
  period: string | null;
  statementState: string | null;
}
export const EMPTY_METADATA_OUTPUT: MetadataOutput = {
  mime: null,
  period: null,
  statementState: null,
};

interface MetadataInput {
  artifactId: number;
  role: string;
  rawSha256: string;
}

export interface MetadataExtraction {
  /** 'ok' produced a value, 'absent' read the inputs and there is none. The
   * row exists in both cases, which is what distinguishes "no value" from
   * "never extracted". */
  status: "ok" | "absent";
  output: MetadataOutput;
  inputs: MetadataInput[];
  /** Manifest artifact recorded by `observation_artifact_metadata`, if any. */
  manifestArtifactId: number | null;
}

/** The artifact fields every extractor may read. */
export interface MetadataArtifact {
  id: number;
  fetch_run_id: number;
  source_id: string;
  dataset: string | null;
  artifact_key: string;
  mime: string;
  sha256: string;
}

export interface ManifestArtifactRow {
  id: number;
  blob_key: string;
  byte_size: number;
  sha256: string;
}

/** Everything an extractor needs from the runtime, so extractors stay free of
 * the Worker's `Env` and can be exercised directly by tests. */
export interface ExtractorContext {
  db: D1Database;
  /** Raw bytes of an artifact, checksum-verified by the caller. */
  read(row: ManifestArtifactRow): Promise<Uint8Array>;
}

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new MetadataError("manifest_shape_invalid");
  return value as Record<string, unknown>;
}

/** The run's collector manifest, with the columns needed to verify its bytes. */
export async function collectorManifest(
  context: ExtractorContext,
  row: MetadataArtifact,
): Promise<{ manifest: ManifestArtifactRow; root: Record<string, unknown> }> {
  const manifest = await context.db
    .prepare(
      "SELECT a.id,o.blob_key,o.byte_size,o.sha256 FROM fetch_artifacts a JOIN raw_objects o ON o.sha256=a.sha256 WHERE a.fetch_run_id=? AND a.artifact_role='collector_manifest' AND a.artifact_key='manifest.json'",
    )
    .bind(row.fetch_run_id)
    .first<ManifestArtifactRow>();
  if (!manifest) throw new MetadataError("metadata_manifest_missing");
  const root = record(JSON.parse(new TextDecoder().decode(await context.read(manifest))));
  if (!Array.isArray(root.artifacts)) throw new MetadataError("manifest_shape_invalid");
  return { manifest, root };
}
