// Extraction and persistence of parser metadata (D02).
//
// One release exists, `legacy-metadata-v1`: the rules `hydrateMeta` applied
// before A04, plus the MyJCB shared-manifest lookup for inputs those rules
// refused (ADR 0025). A stored `observation_artifact_metadata` row wins over
// the manifest for MyJCB; the Sony Bank media type is read every time. Its
// `input_digest` is `unknown`, because the inputs of the historical extraction
// are not recorded, and today's code digest is never substituted for them.
//
// To correct a value, write a new extractor release here and bump the version
// of the parsers that read it (docs/release-adoption.md).
import { canonicalJson, sha256Hex } from "../../../../packages/domain/src/context.ts";
import { acceptsMyJcb, extractMyJcb } from "./myjcb.ts";
import { acceptsSonyBank, extractSonyBank } from "./sony-bank.ts";
import {
  EMPTY_METADATA_OUTPUT,
  LEGACY_METADATA_RELEASE,
  MetadataError,
  type ExtractorContext,
  type MetadataArtifact,
  type MetadataExtraction,
  type MetadataOutput,
} from "./types.ts";

export * from "./types.ts";

/**
 * The metadata of one artifact, by the rules of the pre-A04 `hydrateMeta`: a
 * stored MyJCB value wins over the manifest, the Sony Bank media type is
 * verified on every run, and `observation_artifact_metadata` receives the same
 * row, kept only the first time: a later run skips the existing artifact key (`ON CONFLICT(fetch_artifact_id) DO NOTHING`). The
 * table has no CHECK or NOT NULL, so that is the pre-A04 `INSERT OR IGNORE`'s
 * behaviour for every row the table accepts; a constraint added later raises.
 */
export async function extractMetadata(
  context: ExtractorContext,
  row: MetadataArtifact,
): Promise<MetadataExtraction> {
  const previous = await context.db
    .prepare(
      "SELECT statement_state,period FROM observation_artifact_metadata WHERE fetch_artifact_id=?",
    )
    .bind(row.id)
    .first<{ statement_state: string | null; period: string | null }>();
  const output: MetadataOutput = {
    ...EMPTY_METADATA_OUTPUT,
    period: previous?.period ?? null,
    statementState: previous?.statement_state ?? null,
  };
  const inputs: MetadataExtraction["inputs"] = [];
  let manifestArtifactId: number | null = null;
  if (acceptsMyJcb(row) && !previous) {
    const extracted = await extractMyJcb(context, row);
    output.period = extracted.output.period;
    output.statementState = extracted.output.statementState;
    manifestArtifactId = extracted.manifestArtifactId;
    inputs.push(...extracted.inputs);
  }
  if (acceptsSonyBank(row)) {
    const extracted = await extractSonyBank(context, row);
    output.mime = extracted.output.mime;
    manifestArtifactId = extracted.manifestArtifactId;
    inputs.push(...extracted.inputs);
  }
  await context.db
    .prepare(
      "INSERT INTO observation_artifact_metadata(fetch_artifact_id,statement_state,period,metadata_manifest_artifact_id) VALUES(?,?,?,?) ON CONFLICT(fetch_artifact_id) DO NOTHING",
    )
    .bind(row.id, output.statementState, output.period, manifestArtifactId)
    .run();
  return {
    // Mirrors the legacy table: the media type correction is applied to the
    // parser's metadata but is not part of what `legacy-metadata-v1` records,
    // so a Worker-written projection and a 0027-backfilled one are identical.
    status: output.period === null && output.statementState === null ? "absent" : "ok",
    output,
    inputs,
    manifestArtifactId,
  };
}

/** Never a digest of today's code standing in as evidence of a past run. */
const UNKNOWN_INPUT_DIGEST = "unknown";

/** One input of the projection the same batch wrote or skipped, found by its
 * unique key. The `WHERE` also keeps SQLite from reading `ON CONFLICT` as a
 * join constraint of the `SELECT`. */
const PROJECTION_INPUT_INSERT_SQL = `INSERT INTO metadata_projection_inputs
    (projection_id,input_artifact_id,role,raw_sha256)
  SELECT id,?4,?5,?6 FROM metadata_projections
  WHERE fetch_artifact_id=?1 AND extractor_release=?2 AND input_digest=?3
  ON CONFLICT(projection_id,input_artifact_id,role) DO NOTHING`;

/**
 * Appends the projection and its inputs, and returns its id. Idempotent: the
 * unique key (artifact, release, input digest) means the same evidence read
 * by the same extractor is one row, however often it is recomputed, and an
 * input is one row per (projection, artifact, role). Only those keys are
 * skipped (`ON CONFLICT(<key>) DO NOTHING`; the projection's `id` is never
 * supplied): a projection or an input the schema refuses (a CHECK or NOT NULL
 * failure) raises. `OR IGNORE` skipped a refused input without an error, so
 * the projection was kept without that input and read as complete.
 *
 * The projection and its inputs are one D1 batch, and each input finds its
 * projection by that unique key inside the batch, so a refused input rolls
 * back the projection it belongs to: no projection is written without its
 * inputs. A projection an earlier call already wrote is the key the batch
 * skips, so a refused input then adds nothing to it either.
 */
export async function persistProjection(
  db: D1Database,
  row: MetadataArtifact,
  extraction: MetadataExtraction,
  now: string,
): Promise<number> {
  // Exactly the two fields `observation_artifact_metadata` holds, which is what
  // migration 0027 backfilled.
  const json = canonicalJson({
    period: extraction.output.period,
    statementState: extraction.output.statementState,
  });
  const outputDigest = await sha256Hex(json);
  await db.batch([
    db
      .prepare(
        `INSERT INTO metadata_projections
          (fetch_artifact_id,extractor_release,input_digest,output_json,output_digest,status,created_at)
          VALUES(?1,?2,?3,?4,?5,?6,?7)
          ON CONFLICT(fetch_artifact_id,extractor_release,input_digest) DO NOTHING`,
      )
      .bind(
        row.id,
        LEGACY_METADATA_RELEASE,
        UNKNOWN_INPUT_DIGEST,
        json,
        outputDigest,
        extraction.status,
        now,
      ),
    ...extraction.inputs.map((input) =>
      db
        .prepare(PROJECTION_INPUT_INSERT_SQL)
        .bind(
          row.id,
          LEGACY_METADATA_RELEASE,
          UNKNOWN_INPUT_DIGEST,
          input.artifactId,
          input.role,
          input.rawSha256,
        ),
    ),
  ]);
  const id = await db
    .prepare(
      "SELECT id FROM metadata_projections WHERE fetch_artifact_id=? AND extractor_release=? AND input_digest=?",
    )
    .bind(row.id, LEGACY_METADATA_RELEASE, UNKNOWN_INPUT_DIGEST)
    .first<number>("id");
  if (id === null || id === undefined) throw new MetadataError("metadata_projection_missing");
  return id;
}
