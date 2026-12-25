// Metadata extraction as a versioned transform (design review D02, A04;
// docs/release-adoption.md), plus the 0027/0028 upgrade on an existing store.
import { afterAll, expect } from "bun:test";
import { readFileSync } from "node:fs";
import type { Miniflare } from "miniflare";
import { sweep } from "../src/worker.ts";
import { inputFingerprint, releaseIdentity } from "../src/releases.ts";
import { LEGACY_METADATA_RELEASE } from "../src/metadata-extractors/index.ts";
import { applyMigration, layerBMigrations, seedArtifact, startPipeline } from "./harness.ts";
import { settledTest } from "./support/settle.ts";

let mf: Miniflare;
let env: Env;
// Started while the module loads, never in a hook (test/support/settle.ts).
({ mf, env } = await startPipeline());
const test = settledTest();
afterAll(async () => {
  await mf?.dispose();
});

const LEDGER = JSON.parse(
  readFileSync(
    new URL(
      "../../../tests/fixtures/observation-pipeline/myjcb/2026-09-07/run-synthetic/connection-a/credit-ledger-00.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as { state: string; period: string };

const projections = (artifactId: number) =>
  env.DB.prepare(
    "SELECT id,extractor_release,input_digest,output_json,status FROM metadata_projections WHERE fetch_artifact_id=? ORDER BY id",
  )
    .bind(artifactId)
    .all<{
      id: number;
      extractor_release: string;
      input_digest: string;
      output_json: string;
      status: string;
    }>()
    .then((rows) => rows.results);

/** The MyJCB fixture plus its sanitized central manifest, as pipeline.test.ts
 * seeds it: the artifact carries the statement state only through the run's
 * manifest. */
async function seedMyJcb(artifactId: number, manifestId: number) {
  await seedArtifact(
    env,
    artifactId,
    "myjcb",
    "credit-ledger",
    "connection-a/credit-ledger-00.json",
    LEDGER,
  );
  await env.DB.prepare(
    "INSERT INTO fetch_units(id,fetch_run_id,unit_key) VALUES(?,?,'connection-a')",
  )
    .bind(artifactId, artifactId)
    .run();
  await env.DB.prepare("UPDATE fetch_artifacts SET fetch_unit_id=? WHERE id=?")
    .bind(artifactId, artifactId)
    .run();
  const manifest = {
    artifacts: [
      {
        connectionId: "connection-a",
        filename: "credit-ledger-00.json",
        dataset: "credit-ledger",
        statementState: LEDGER.state,
        period: LEDGER.period,
      },
    ],
  };
  const bytes = new TextEncoder().encode(JSON.stringify(manifest));
  const sha = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  await env.EVIDENCE.put(sha, bytes);
  await env.DB.prepare("INSERT OR IGNORE INTO raw_objects VALUES(?,?,?)")
    .bind(sha, bytes.length, sha)
    .run();
  await env.DB.prepare(
    "INSERT INTO fetch_artifacts(id,fetch_run_id,source_id,dataset,artifact_key,fetch_unit_id,declared_media_type,fetched_at_ms,recorded_at_ms,sha256,artifact_role) VALUES(?,?,'myjcb',NULL,'manifest.json',NULL,'application/json',0,0,?,'collector_manifest')",
  )
    .bind(manifestId, artifactId, sha)
    .run();
  return manifestId;
}

test("a stored value wins over the manifest, and a parse records the inputs it read", async () => {
  const manifestId = await seedMyJcb(50, 51);
  await seedMyJcb(52, 53);
  // The state the review describes for artifact 52: a wrong value was stored
  // once by an earlier extraction, and the append-only table cannot be
  // corrected. The MyJCB parser requires its metadata to agree with the
  // document, so the stale value does not just mislead the result - it makes
  // the parse fail until a new extractor release reads the manifest again.
  await env.DB.prepare(
    "INSERT INTO observation_artifact_metadata(fetch_artifact_id,statement_state,period,metadata_manifest_artifact_id) VALUES(52,'stale-state','stale-period',NULL)",
  ).run();
  await env.DB.prepare("UPDATE observation_scan_state SET cursor=0").run();
  await sweep(env);
  const parsed = (await env.DB.prepare(
    "SELECT id FROM parse_runs WHERE fetch_artifact_id=50 AND status='ok' ORDER BY id LIMIT 1",
  ).first<number>("id"))!;
  expect(parsed).toBeGreaterThan(0);
  expect(
    await env.DB.prepare(
      "SELECT error FROM parse_runs WHERE fetch_artifact_id=52 ORDER BY id LIMIT 1",
    ).first<string>("error"),
  ).toBe("parser_rejected");
  // The legacy release reproduces the pre-A04 behaviour exactly: the stored
  // value wins for 52, and 50 takes its values from the manifest.
  expect(
    await env.DB.prepare(
      "SELECT statement_state FROM observation_fetch_artifacts WHERE id=52",
    ).first<string>("statement_state"),
  ).toBe("stale-state");
  const legacy = (await projections(50)).filter(
    (row) => row.extractor_release === LEGACY_METADATA_RELEASE,
  );
  expect(legacy).toHaveLength(1);
  expect(legacy[0]).toMatchObject({ input_digest: "unknown", status: "ok" });
  expect(JSON.parse(legacy[0]!.output_json)).toEqual({
    period: LEDGER.period,
    statementState: LEDGER.state,
  });
  expect(
    (
      await env.DB.prepare(
        "SELECT input_artifact_id,role FROM metadata_projection_inputs WHERE projection_id=?",
      )
        .bind(legacy[0]!.id)
        .all<{ input_artifact_id: number; role: string }>()
    ).results,
  ).toEqual([{ input_artifact_id: manifestId, role: "collector_manifest" }]);
  const reference = await env.DB.prepare(
    "SELECT metadata_projection_id,input_fingerprint FROM parse_input_references WHERE parse_run_id=?",
  )
    .bind(parsed)
    .first<{ metadata_projection_id: number; input_fingerprint: string }>();
  expect(reference?.metadata_projection_id).toBe(legacy[0]!.id);

  // The fingerprint names the manifest and the evidence.
  const row = (await env.DB.prepare(
    "SELECT sha256,fetched_at,dataset,artifact_key,fetch_unit_key,mime FROM observation_fetch_artifacts WHERE id=50",
  ).first<{
    sha256: string;
    fetched_at: string;
    dataset: string;
    artifact_key: string;
    fetch_unit_key: string;
    mime: string;
  }>())!;
  const parser = (await env.DB.prepare(
    "SELECT parser_name,parser_version FROM parse_runs WHERE id=?",
  )
    .bind(parsed)
    .first<{ parser_name: string; parser_version: string }>())!;
  const meta = {
    id: 50,
    sourceId: "myjcb",
    runStatus: "success" as const,
    runFailureCount: 0,
    dataset: row.dataset,
    artifactKey: row.artifact_key,
    fetchUnitKey: row.fetch_unit_key,
    url: null,
    mime: row.mime,
    fetchedAt: row.fetched_at,
    sha256: row.sha256,
    statementState: LEDGER.state,
    period: LEDGER.period,
  };
  const identity = await releaseIdentity({
    name: parser.parser_name,
    version: parser.parser_version,
  });
  const fingerprint = await inputFingerprint({
    rawSha256: row.sha256,
    meta,
    manifestDigest: identity.manifestDigest,
  });
  expect(fingerprint).toBe(reference!.input_fingerprint);
  expect(
    await inputFingerprint({
      rawSha256: row.sha256,
      meta,
      manifestDigest: "0".repeat(64),
    }),
  ).not.toBe(fingerprint);
  // Different metadata under the same manifest is a different input too.
  expect(
    await inputFingerprint({
      rawSha256: row.sha256,
      meta: { ...meta, statementState: "stale-state", period: "stale-period" },
      manifestDigest: identity.manifestDigest,
    }),
  ).not.toBe(fingerprint);
}, 60000);

test("0027 and 0028 apply to a store that already has metadata and parses, and backfill exactly", async () => {
  // 0105 guards `parse_input_references`, which 0027 creates, and 0188 reads
  // `parse_run_candidates`, which 0028 creates, so both are held back with the
  // two and applied after them, in migration order.
  const upgrade = await startPipeline(
    layerBMigrations().filter(
      (name) =>
        !name.startsWith("0027_") &&
        !name.startsWith("0028_") &&
        !name.startsWith("0105_") &&
        !name.startsWith("0188_"),
    ),
  );
  try {
    const db = upgrade.env.DB;
    for (const id of [1, 2, 3])
      await seedArtifact(
        upgrade.env,
        id,
        "smbc-bank",
        "balance-normalized",
        "balance.normalized.json",
        {
          amount: 1,
          currency: "JPY",
          observedAt: "2026-09-07T00:00:00.000Z",
        },
      );
    // A manifest artifact one metadata row points at, one row with values and
    // no manifest, and one row that recorded "no value at all".
    await db
      .prepare(
        "INSERT INTO fetch_artifacts(id,fetch_run_id,source_id,dataset,artifact_key,declared_media_type,fetched_at_ms,recorded_at_ms,sha256,artifact_role) SELECT 9,1,'smbc-bank',NULL,'manifest.json','application/json',0,0,sha256,'collector_manifest' FROM fetch_artifacts WHERE id=1",
      )
      .run();
    await db.batch([
      db.prepare("INSERT INTO observation_artifact_metadata VALUES(1,'confirmed','2026-09',9)"),
      db.prepare("INSERT INTO observation_artifact_metadata VALUES(2,NULL,'2026-08',NULL)"),
      db.prepare("INSERT INTO observation_artifact_metadata VALUES(3,NULL,NULL,NULL)"),
    ]);
    const before = (
      await db
        .prepare("SELECT * FROM observation_artifact_metadata ORDER BY fetch_artifact_id")
        .all<Record<string, unknown>>()
    ).results;

    await applyMigration(db, "0027_metadata_projections.sql");
    await applyMigration(db, "0028_parse_releases.sql");
    await applyMigration(db, "0105_observation_no_replace.sql");
    await applyMigration(db, "0188_publish_candidate_parses.sql");

    // The legacy table is untouched, and every row became a projection of the
    // compatibility extractor with an honest 'unknown' digest.
    expect(
      (
        await db
          .prepare("SELECT * FROM observation_artifact_metadata ORDER BY fetch_artifact_id")
          .all<Record<string, unknown>>()
      ).results,
    ).toEqual(before);
    expect(
      (
        await db
          .prepare(
            "SELECT fetch_artifact_id,extractor_release,input_digest,output_digest,output_json,status FROM metadata_projections ORDER BY fetch_artifact_id",
          )
          .all<Record<string, unknown>>()
      ).results,
    ).toEqual([
      {
        fetch_artifact_id: 1,
        extractor_release: "legacy-metadata-v1",
        input_digest: "unknown",
        output_digest: "unknown",
        output_json: '{"period":"2026-09","statementState":"confirmed"}',
        status: "ok",
      },
      {
        fetch_artifact_id: 2,
        extractor_release: "legacy-metadata-v1",
        input_digest: "unknown",
        output_digest: "unknown",
        output_json: '{"period":"2026-08","statementState":null}',
        status: "ok",
      },
      {
        fetch_artifact_id: 3,
        extractor_release: "legacy-metadata-v1",
        input_digest: "unknown",
        output_digest: "unknown",
        output_json: '{"period":null,"statementState":null}',
        status: "absent",
      },
    ]);
    // Only the recorded manifest reference becomes an input; nothing else.
    expect(
      (
        await db
          .prepare(
            "SELECT p.fetch_artifact_id,i.input_artifact_id,i.role FROM metadata_projection_inputs i JOIN metadata_projections p ON p.id=i.projection_id",
          )
          .all<Record<string, unknown>>()
      ).results,
    ).toEqual([{ fetch_artifact_id: 1, input_artifact_id: 9, role: "collector_manifest" }]);
    // Idempotent: the backfill statements add nothing the second time.
    await applyMigration(db, "0027_metadata_projections.sql").catch(() => undefined);
    expect(
      await db.prepare("SELECT count(*) AS n FROM metadata_projections").first<number>("n"),
    ).toBe(3);
    // The new tables are empty and the gaps view agrees with the old one.
    for (const table of [
      "parser_releases",
      "parse_run_candidates",
      "release_comparisons",
      "active_releases",
      "release_activation_events",
      "parse_input_references",
    ])
      expect(await db.prepare(`SELECT count(*) AS n FROM ${table}`).first<number>("n"), table).toBe(
        0,
      );
    expect(
      await db.prepare("SELECT count(*) AS n FROM publication_gate_gaps").first<number>("n"),
    ).toBe(0);
    // The Worker keeps working on the upgraded store.
    await upgrade.env.DB.prepare("UPDATE observation_scan_state SET cursor=0").run();
    const swept = await sweep(upgrade.env);
    expect(swept.parsed).toBeGreaterThan(0);
    expect(
      await db.prepare("SELECT count(*) AS n FROM parser_releases").first<number>("n"),
    ).toBeGreaterThan(0);
  } finally {
    await upgrade.mf.dispose();
  }
}, 60000);
